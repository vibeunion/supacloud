//! 不可变函数版本历史的保留与清理。
//!
//! 只删除能够通过激活记录（`.activation-generations/<slug>` 或
//! `.activation-generations/_project-release`）证明曾经激活、且严格旧于当前活跃版本的目录。
//! 暂存版本、无法证明来源的目录以及活跃版本始终保留；清理失败只记录警告，不中断发布。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub const FUNCTION_VERSION_RETENTION_ENV: &str = "SUPACLOUD_EDGE_FUNCTION_VERSION_RETENTION";
pub const DEFAULT_FUNCTION_VERSION_RETENTION: usize = 20;
pub const FUNCTION_PENDING_MAX_AGE_ENV: &str = "SUPACLOUD_FUNCTION_PENDING_MAX_AGE_SECS";
pub const DEFAULT_FUNCTION_PENDING_MAX_AGE_SECS: u64 = 86_400;

const PROJECT_RELEASE_FILE: &str = ".project-release.json";
const ACTIVATION_SCHEMA: &str = "supacloud.edge-function-activation.v1";
const VERSION_METADATA_FILE: &str = ".supacloud-version.json";
const MAX_JOURNAL_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FunctionRetentionPolicy {
    pub keep_versions: usize,
    pub pending_max_age_secs: u64,
}

impl Default for FunctionRetentionPolicy {
    fn default() -> Self {
        Self {
            keep_versions: DEFAULT_FUNCTION_VERSION_RETENTION,
            pending_max_age_secs: DEFAULT_FUNCTION_PENDING_MAX_AGE_SECS,
        }
    }
}

impl FunctionRetentionPolicy {
    pub fn from_env() -> Self {
        let mut policy = Self::default();
        if let Ok(raw) = std::env::var(FUNCTION_VERSION_RETENTION_ENV) {
            if let Ok(parsed) = raw.trim().parse::<usize>() {
                if parsed > 0 {
                    policy.keep_versions = parsed;
                }
            }
        }
        if let Ok(raw) = std::env::var(FUNCTION_PENDING_MAX_AGE_ENV) {
            if let Ok(parsed) = raw.trim().parse::<u64>() {
                policy.pending_max_age_secs = parsed;
            }
        }
        policy
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RemovedFunctionVersion {
    pub project_ref: String,
    pub slug: String,
    pub version: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct FunctionRetentionReport {
    pub projects_scanned: usize,
    pub functions_scanned: usize,
    pub functions_with_active_version: usize,
    pub removed_versions: Vec<RemovedFunctionVersion>,
    pub removed_pending_dirs: Vec<String>,
    pub warnings: Vec<String>,
}

impl FunctionRetentionReport {
    pub fn removed_version_count(&self) -> usize {
        self.removed_versions.len()
    }

    pub fn removed_pending_count(&self) -> usize {
        self.removed_pending_dirs.len()
    }
}

fn valid_project_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 19
        && value.bytes().all(|b| b.is_ascii_digit())
        && !value.starts_with('0')
        && value.parse::<u64>().is_ok()
}

fn version_text(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if valid_version(s) => Some(s.clone()),
        Value::Number(n) => {
            let s = n.to_string();
            valid_version(&s).then_some(s)
        }
        _ => None,
    }
}

fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_dir())
        .unwrap_or(false)
}

fn is_real_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_file())
        .unwrap_or(false)
}

fn read_json_bounded(path: &Path) -> Option<Value> {
    if !is_real_file(path) {
        return None;
    }
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.len() > MAX_JOURNAL_BYTES {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn metadata_artifact_sha(
    root: &Path,
    project_ref: &str,
    slug: &str,
    version: &str,
) -> Option<String> {
    let path = root
        .join(project_ref)
        .join(".versions")
        .join(slug)
        .join(version)
        .join(VERSION_METADATA_FILE);
    let value = read_json_bounded(&path)?;
    if window_version_matches(&value, version) {
        value
            .get("artifact_sha256")
            .and_then(Value::as_str)
            .map(str::to_owned)
    } else {
        None
    }
}

fn window_version_matches(metadata: &Value, version: &str) -> bool {
    metadata
        .get("version")
        .and_then(|v| version_text(v))
        .is_some_and(|v| v == version)
}

fn active_version_for_slug(root: &Path, project_ref: &str, slug: &str) -> Option<String> {
    // `.project-release.json` 优先（运行时权威），缺失时再回退到单函数 config。
    if let Some(release) = read_json_bounded(&root.join(project_ref).join(PROJECT_RELEASE_FILE)) {
        if let Some(member) = release
            .get("members")
            .and_then(Value::as_object)
            .and_then(|m| m.get(slug))
        {
            let state = member
                .get("authority")
                .and_then(|a| a.get("target_state"))
                .and_then(Value::as_str)
                .unwrap_or("active");
            if state == "absent" {
                return None;
            }
            if let Some(version) = member.get("version").and_then(version_text).or_else(|| {
                member
                    .get("config")
                    .and_then(|c| c.get("version"))
                    .and_then(version_text)
            }) {
                return Some(version);
            }
        }
    }
    let config = read_json_bounded(&root.join(project_ref).join(format!("{slug}.config.json")))?;
    let state = config
        .get("_supacloud_activation")
        .and_then(|a| a.get("target_state"))
        .and_then(Value::as_str)
        .unwrap_or("active");
    if state == "absent" {
        return None;
    }
    config.get("version").and_then(version_text)
}

fn record_proven_version(
    root: &Path,
    project_ref: &str,
    slug: &str,
    version: &str,
    artifact_sha: Option<&str>,
    proven: &mut BTreeSet<String>,
) {
    if !valid_version(version) {
        return;
    }
    let metadata_sha = metadata_artifact_sha(root, project_ref, slug, version);
    match (artifact_sha, metadata_sha) {
        (Some(expected), Some(actual)) if expected == actual => {
            proven.insert(version.to_owned());
        }
        (None, Some(_)) => {
            // 部分旧记录没有 artifact 摘要；有合法版本元数据才视为曾激活。
            proven.insert(version.to_owned());
        }
        _ => {}
    }
}

fn collect_proven_from_slug_journal(
    root: &Path,
    project_ref: &str,
    slug: &str,
    proven: &mut BTreeSet<String>,
) {
    let dir = root
        .join(project_ref)
        .join(".activation-generations")
        .join(slug);
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        let path = entry.path();
        let Some(doc) = read_json_bounded(&path) else {
            continue;
        };
        let Some(authority) = doc.get("authority") else {
            continue;
        };
        if authority.get("schema").and_then(Value::as_str) != Some(ACTIVATION_SCHEMA) {
            continue;
        }
        if authority.get("activation_id").and_then(Value::as_str) != Some(stem) {
            continue;
        }
        if authority.get("target_state").and_then(Value::as_str) == Some("absent") {
            continue;
        }
        let Some(version) = doc
            .get("config")
            .and_then(|c| c.get("version"))
            .and_then(version_text)
        else {
            continue;
        };
        let artifact_sha = authority.get("artifact_sha256").and_then(Value::as_str);
        record_proven_version(root, project_ref, slug, &version, artifact_sha, proven);
    }
}

fn collect_proven_from_project_release_journal(
    root: &Path,
    project_ref: &str,
    slug: &str,
    proven: &mut BTreeSet<String>,
) {
    let dir = root
        .join(project_ref)
        .join(".activation-generations")
        .join("_project-release");
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".json") {
            continue;
        }
        let Some(doc) = read_json_bounded(&entry.path()) else {
            continue;
        };
        let Some(member) = doc
            .get("members")
            .and_then(Value::as_object)
            .and_then(|m| m.get(slug))
        else {
            continue;
        };
        let state = member
            .get("authority")
            .and_then(|a| a.get("target_state"))
            .and_then(Value::as_str)
            .unwrap_or("active");
        if state == "absent" {
            continue;
        }
        let Some(version) = member.get("version").and_then(version_text).or_else(|| {
            member
                .get("config")
                .and_then(|c| c.get("version"))
                .and_then(version_text)
        }) else {
            continue;
        };
        let artifact_sha = member
            .get("artifact_sha256")
            .and_then(Value::as_str)
            .or_else(|| {
                member
                    .get("authority")
                    .and_then(|a| a.get("artifact_sha256"))
                    .and_then(Value::as_str)
            });
        record_proven_version(root, project_ref, slug, &version, artifact_sha, proven);
    }
}

fn prune_slug(
    root: &Path,
    project_ref: &str,
    slug: &str,
    policy: &FunctionRetentionPolicy,
    now: SystemTime,
    cleanup_pending: bool,
) -> Result<(Vec<String>, Vec<String>), String> {
    if !valid_project_ref(project_ref) || !valid_slug(slug) {
        return Err("invalid project or function identity".to_owned());
    }
    let version_root = root.join(project_ref).join(".versions").join(slug);
    if !is_real_dir(&version_root) {
        return Ok((Vec::new(), Vec::new()));
    }
    let entries = fs::read_dir(&version_root).map_err(|e| e.to_string())?;
    let mut version_dirs: Vec<(u64, String, PathBuf)> = Vec::new();
    let mut removed_pending = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        if !is_real_dir(&path) {
            continue;
        }
        if name.starts_with(".pending-") {
            if cleanup_pending {
                let stale = fs::symlink_metadata(&path)
                    .and_then(|m| m.modified())
                    .ok()
                    .map(|modified| {
                        now.duration_since(modified).unwrap_or_default().as_secs()
                            >= policy.pending_max_age_secs
                    })
                    .unwrap_or(false);
                if stale {
                    fs::remove_dir_all(&path)
                        .map_err(|e| format!("remove stale pending dir {name} failed: {e}"))?;
                    removed_pending.push(format!("{project_ref}/{slug}/{name}"));
                }
            }
            continue;
        }
        if valid_version(&name) {
            if let Ok(num) = name.parse::<u64>() {
                version_dirs.push((num, name, path));
            }
        }
    }
    let Some(active_text) = active_version_for_slug(root, project_ref, slug) else {
        return Ok((Vec::new(), removed_pending));
    };
    let Ok(active_num) = active_text.parse::<u64>() else {
        return Ok((Vec::new(), removed_pending));
    };
    let mut proven = BTreeSet::new();
    collect_proven_from_slug_journal(root, project_ref, slug, &mut proven);
    collect_proven_from_project_release_journal(root, project_ref, slug, &mut proven);

    let keep_older = policy.keep_versions.saturating_sub(1);
    let mut candidates: Vec<(u64, String, PathBuf)> = version_dirs
        .into_iter()
        .filter(|(num, name, _)| *num < active_num && proven.contains(name))
        .collect();
    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    let mut removed = Vec::new();
    for (_, name, path) in candidates.into_iter().skip(keep_older) {
        if let Err(err) = fs::remove_dir_all(&path) {
            return Err(format!("remove obsolete version {name} failed: {err}"));
        }
        removed.push(name);
    }
    Ok((removed, removed_pending))
}

/// 清理单个函数在部署成功后的旧版本；仅删除有激活记录且严格旧于活跃版本的目录。
pub fn prune_function_slug(
    root: &Path,
    project_ref: &str,
    slug: &str,
    keep_versions: usize,
) -> Result<Vec<String>, String> {
    let policy = FunctionRetentionPolicy {
        keep_versions: keep_versions.max(1),
        pending_max_age_secs: u64::MAX,
    };
    prune_slug(root, project_ref, slug, &policy, SystemTime::now(), false)
        .map(|(removed, _)| removed)
}

pub fn prune_function_versions(
    root: &Path,
    policy: &FunctionRetentionPolicy,
) -> FunctionRetentionReport {
    prune_function_versions_at(root, policy, SystemTime::now())
}

pub fn prune_function_versions_at(
    root: &Path,
    policy: &FunctionRetentionPolicy,
    now: SystemTime,
) -> FunctionRetentionReport {
    let mut report = FunctionRetentionReport::default();
    if !is_real_dir(root) {
        return report;
    }
    let Ok(projects) = fs::read_dir(root) else {
        report
            .warnings
            .push("read functions root failed".to_owned());
        return report;
    };
    let mut project_names: Vec<String> = projects
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (valid_project_ref(&name) && is_real_dir(&entry.path())).then_some(name)
        })
        .collect();
    project_names.sort();
    for project_ref in project_names {
        report.projects_scanned += 1;
        let versions_root = root.join(&project_ref).join(".versions");
        let Ok(entries) = fs::read_dir(&versions_root) else {
            continue;
        };
        let mut slugs: Vec<String> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().into_owned();
                (valid_slug(&name) && is_real_dir(&entry.path())).then_some(name)
            })
            .collect();
        slugs.sort();
        for slug in slugs {
            report.functions_scanned += 1;
            if active_version_for_slug(root, &project_ref, &slug).is_some() {
                report.functions_with_active_version += 1;
            }
            match prune_slug(root, &project_ref, &slug, policy, now, true) {
                Ok((removed, pending)) => {
                    for version in removed {
                        report.removed_versions.push(RemovedFunctionVersion {
                            project_ref: project_ref.clone(),
                            slug: slug.clone(),
                            version,
                        });
                    }
                    report.removed_pending_dirs.extend(pending);
                }
                Err(err) => report.warnings.push(format!("{project_ref}/{slug}: {err}")),
            }
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::{Duration, SystemTime};

    fn write_json(path: &Path, value: Value) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_vec_pretty(&value).unwrap()).unwrap();
    }

    fn write_version(root: &Path, project_ref: &str, slug: &str, version: &str, sha: &str) {
        let dir = root
            .join(project_ref)
            .join(".versions")
            .join(slug)
            .join(version);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("index.js"), format!("// v{version}")).unwrap();
        write_json(
            &dir.join(VERSION_METADATA_FILE),
            json!({ "version": version, "artifact_sha256": sha }),
        );
    }

    fn setup_release(root: &Path, project_ref: &str, slug: &str, active: &str, sha: &str) {
        write_json(
            &root.join(project_ref).join(PROJECT_RELEASE_FILE),
            json!({
                "schema": "supacloud.project-function-release.v1",
                "project_ref": project_ref,
                "mutation_id": "11111111-1111-4111-8111-111111111111",
                "members": {
                    slug: {
                        "config": { "version": active },
                        "authority": {
                            "schema": ACTIVATION_SCHEMA,
                            "activation_id": "11111111-1111-4111-8111-111111111111",
                            "activation_generation": 1,
                            "previous_activation_id": null,
                            "target_state": "active",
                            "artifact_sha256": sha
                        },
                        "version": active,
                        "artifact_sha256": sha
                    }
                }
            }),
        );
    }

    fn journal(root: &Path, project_ref: &str, slug: &str, id: &str, version: &str, sha: &str) {
        write_json(
            &root
                .join(project_ref)
                .join(".activation-generations")
                .join(slug)
                .join(format!("{id}.json")),
            json!({
                "config": { "version": version },
                "authority": {
                    "schema": ACTIVATION_SCHEMA,
                    "activation_id": id,
                    "activation_generation": 1,
                    "previous_activation_id": null,
                    "target_state": "active",
                    "artifact_sha256": sha
                }
            }),
        );
    }

    #[test]
    fn prunes_only_proven_activated_versions_older_than_active_and_keep() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let proj = "projretention01";
        let sha = "a".repeat(64);
        for v in 1..=5 {
            write_version(root, proj, "api", &v.to_string(), &sha);
        }
        setup_release(root, proj, "api", "4", &sha);
        let id_prefix = "22222222-2222-4222-8222-22222222222";
        journal(root, proj, "api", &format!("{id_prefix}1"), "1", &sha);
        journal(root, proj, "api", &format!("{id_prefix}2"), "2", &sha);
        journal(root, proj, "api", &format!("{id_prefix}3"), "3", &sha);
        let policy = FunctionRetentionPolicy {
            keep_versions: 2,
            pending_max_age_secs: 86_400,
        };
        let report = prune_function_versions_at(root, &policy, SystemTime::now());
        assert_eq!(report.removed_version_count(), 2);
        let removed: BTreeSet<String> = report
            .removed_versions
            .iter()
            .map(|r| r.version.clone())
            .collect();
        assert_eq!(removed, BTreeSet::from(["1".to_owned(), "2".to_owned()]));
        assert!(root.join(proj).join(".versions/api/1").exists() == false);
        assert!(root.join(proj).join(".versions/api/2").exists() == false);
        assert!(root.join(proj).join(".versions/api/3").exists());
        assert!(root.join(proj).join(".versions/api/4").exists());
        // 5 是暂存版本（大于活跃版本）且未被激活，必须保留。
        assert!(root.join(proj).join(".versions/api/5").exists());
    }

    #[test]
    fn project_release_journal_proves_versions_without_slug_journal() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let proj = "projretention02";
        let sha = "b".repeat(64);
        for v in [1, 2, 3] {
            write_version(root, proj, "api", &v.to_string(), &sha);
        }
        setup_release(root, proj, "api", "3", &sha);
        write_json(
            &root
                .join(proj)
                .join(".activation-generations")
                .join("_project-release")
                .join("33333333-3333-4333-8333-333333333333.json"),
            json!({
                "members": {
                    "api": {
                        "version": "1",
                        "artifact_sha256": sha,
                        "authority": { "target_state": "active" }
                    }
                }
            }),
        );
        let report = prune_function_slug(root, proj, "api", 1).unwrap();
        assert_eq!(report, vec!["1".to_owned()]);
        assert!(!root.join(proj).join(".versions/api/1").exists());
        assert!(root.join(proj).join(".versions/api/2").exists());
        assert!(root.join(proj).join(".versions/api/3").exists());
    }

    #[test]
    fn forged_or_mismatched_journal_metadata_never_authorizes_deletion() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let proj = "projretention03";
        let sha = "c".repeat(64);
        let other = "d".repeat(64);
        for v in [1, 2] {
            write_version(root, proj, "api", &v.to_string(), &sha);
        }
        setup_release(root, proj, "api", "2", &sha);
        journal(
            root,
            proj,
            "api",
            "44444444-4444-4444-8444-444444444444",
            "1",
            &other,
        );
        // 文件名与 activation_id 不一致的记录也不可信任。
        journal(
            root,
            proj,
            "api",
            "55555555-5555-4555-8555-555555555555",
            "2",
            &sha,
        );
        let report = prune_function_slug(root, proj, "api", 1).unwrap();
        assert!(report.is_empty());
        assert!(root.join(proj).join(".versions/api/1").exists());
        assert!(root.join(proj).join(".versions/api/2").exists());
    }

    #[test]
    fn missing_provenance_keeps_all_versions() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let proj = "projretention04";
        let sha = "e".repeat(64);
        for v in [1, 2, 3] {
            write_version(root, proj, "api", &v.to_string(), &sha);
        }
        setup_release(root, proj, "api", "3", &sha);
        let report = prune_function_slug(root, proj, "api", 1).unwrap();
        assert!(report.is_empty());
        for v in [1, 2, 3] {
            assert!(root.join(proj).join(format!(".versions/api/{v}")).exists());
        }
    }

    #[test]
    fn cleans_stale_pending_dirs_but_keeps_fresh_ones() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let proj = "projretention05";
        let sha = "f".repeat(64);
        write_version(root, proj, "api", "1", &sha);
        setup_release(root, proj, "api", "1", &sha);
        let pending = root
            .join(proj)
            .join(".versions/api/.pending-2-66666666-6666-4666-8666-666666666666");
        fs::create_dir_all(&pending).unwrap();
        let stale_policy = FunctionRetentionPolicy {
            keep_versions: 20,
            pending_max_age_secs: 0,
        };
        let report = prune_function_versions_at(
            root,
            &stale_policy,
            SystemTime::now() + Duration::from_secs(1),
        );
        assert_eq!(report.removed_pending_count(), 1);
        assert!(!pending.exists());

        let fresh = root.join(proj).join(".versions/api/.pending-3-fresh");
        fs::create_dir_all(&fresh).unwrap();
        let keep_policy = FunctionRetentionPolicy {
            keep_versions: 20,
            pending_max_age_secs: 86_400,
        };
        let report = prune_function_versions_at(root, &keep_policy, SystemTime::now());
        assert_eq!(report.removed_pending_count(), 0);
        assert!(fresh.exists());
    }
}
