//! Per-function `verify_jwt` policy read from the authoritative on-disk
//! function activation metadata:
//! 1. `<functions_root>/<ref>/.project-release.json` (project release layout,
//!    matching Edge Runtime's primary source of truth)
//! 2. `<functions_root>/<ref>/<slug>.config.json` (legacy single-function config)
//!
//! The cache is invalidated by file metadata on both files so release
//! publications and config patches become effective immediately without
//! restarting or republishing the data-plane snapshot.

use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::SystemTime;

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileFingerprint {
    modified: Option<SystemTime>,
    len: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CachedPolicy {
    release_fp: Option<FileFingerprint>,
    single_fp: Option<FileFingerprint>,
    requires_jwt: bool,
}

#[derive(Debug)]
pub struct FunctionAuthPolicy {
    functions_dir: PathBuf,
    cache: RwLock<HashMap<String, CachedPolicy>>,
}

impl FunctionAuthPolicy {
    pub fn from_env() -> Self {
        let functions_dir = std::env::var_os("SUPACLOUD_FUNCTIONS_DIR")
            .or_else(|| std::env::var_os("FUNCTIONS_ROOT"))
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/opt/supacloud/functions"));
        Self::new(functions_dir)
    }

    pub fn new(functions_dir: impl Into<PathBuf>) -> Self {
        Self {
            functions_dir: functions_dir.into(),
            cache: RwLock::new(HashMap::new()),
        }
    }

    /// Returns `true` unless the active project release member or single-function
    /// config explicitly sets `"verify_jwt": false`. Missing or malformed config
    /// fails closed.
    pub fn requires_jwt(&self, project_ref: &str, slug: &str) -> bool {
        if !is_safe_segment(project_ref) || !is_safe_segment(slug) {
            return true;
        }
        let key = format!("{project_ref}/{slug}");
        let release_path = self.release_path(project_ref);
        let single_path = self.config_path(project_ref, slug);

        let release_fp = file_fingerprint(&release_path);
        let single_fp = file_fingerprint(&single_path);

        if release_fp.is_none() && single_fp.is_none() {
            self.cache
                .write()
                .unwrap_or_else(|err| err.into_inner())
                .remove(&key);
            return true;
        }

        if let Some(cached) = self
            .cache
            .read()
            .unwrap_or_else(|err| err.into_inner())
            .get(&key)
            .filter(|cached| cached.release_fp == release_fp && cached.single_fp == single_fp)
        {
            return cached.requires_jwt;
        }

        let requires_jwt = match read_release_requires_jwt(&release_path, slug) {
            Some(v) => v,
            None => read_single_requires_jwt(&single_path),
        };

        self.cache
            .write()
            .unwrap_or_else(|err| err.into_inner())
            .insert(
                key,
                CachedPolicy {
                    release_fp,
                    single_fp,
                    requires_jwt,
                },
            );
        requires_jwt
    }

    fn release_path(&self, project_ref: &str) -> PathBuf {
        self.functions_dir
            .join(project_ref)
            .join(".project-release.json")
    }

    fn config_path(&self, project_ref: &str, slug: &str) -> PathBuf {
        self.functions_dir
            .join(project_ref)
            .join(format!("{slug}.config.json"))
    }
}

fn file_fingerprint(path: &Path) -> Option<FileFingerprint> {
    let metadata = fs::metadata(path).ok()?;
    Some(FileFingerprint {
        modified: metadata.modified().ok(),
        len: metadata.len(),
    })
}

fn is_safe_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Resolves `verify_jwt` from `.project-release.json` if the release file exists
/// and contains an entry for `slug`. Returns `None` when the release file is
/// absent or does not list `slug`, allowing fallback to legacy `<slug>.config.json`.
fn read_release_requires_jwt(path: &Path, slug: &str) -> Option<bool> {
    let bytes = fs::read(path).ok()?;
    let document = serde_json::from_slice::<Value>(&bytes).ok()?;
    let members = document.get("members").and_then(Value::as_object)?;
    let member = members.get(slug)?;
    let target_state = member
        .get("authority")
        .and_then(|a| a.get("target_state"))
        .and_then(Value::as_str);
    if matches!(target_state, Some("absent")) {
        return Some(true);
    }
    let verify_jwt = member
        .get("config")
        .and_then(|c| c.get("verify_jwt"))
        .or_else(|| member.get("verify_jwt"));
    Some(!matches!(verify_jwt, Some(Value::Bool(false))))
}

fn read_single_requires_jwt(path: &Path) -> bool {
    let Ok(bytes) = fs::read(path) else {
        return true;
    };
    let Ok(document) = serde_json::from_slice::<Value>(&bytes) else {
        return true;
    };
    !matches!(document.get("verify_jwt"), Some(Value::Bool(false)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_verify_jwt_false_and_defaults_closed() {
        let tmp = tempfile::TempDir::new().unwrap();
        let project_dir = tmp.path().join("dglewlzugrtygzysqrce");
        fs::create_dir_all(&project_dir).unwrap();
        let policy = FunctionAuthPolicy::new(tmp.path());

        // Missing config requires authentication.
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        let config = project_dir.join("data-organization.config.json");
        fs::write(&config, r#"{"verify_jwt":false,"version":"72"}"#).unwrap();
        assert!(!policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        // Config changes are picked up through metadata invalidation.
        fs::write(&config, r#"{"verify_jwt":true,"version":"73-longer"}"#).unwrap();
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        fs::write(&config, r#"{"verify_jwt":false}"#).unwrap();
        assert!(!policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        // Non-boolean or malformed policy values fail closed.
        fs::write(&config, r#"{"verify_jwt":"false"}"#).unwrap();
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));
        fs::write(&config, "not-json").unwrap();
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "data-organization"));

        // Unsafe path segments never escape the functions root.
        assert!(policy.requires_jwt("../etc", "passwd"));
        assert!(policy.requires_jwt("dglewlzugrtygzysqrce", "../data-organization"));
    }

    #[test]
    fn prioritizes_project_release_manifest_over_legacy_single_config() {
        let tmp = tempfile::TempDir::new().unwrap();
        let project_dir = tmp.path().join("projrelease1234567890");
        fs::create_dir_all(&project_dir).unwrap();
        let policy = FunctionAuthPolicy::new(tmp.path());

        // Legacy single config says verify_jwt=true, but .project-release.json says false -> false wins.
        fs::write(
            project_dir.join("public-hook.config.json"),
            r#"{"verify_jwt":true}"#,
        )
        .unwrap();
        let release_path = project_dir.join(".project-release.json");
        fs::write(
            &release_path,
            r#"{
                "schema": "supacloud.project-function-release.v1",
                "project_ref": "projrelease1234567890",
                "members": {
                    "public-hook": {
                        "config": { "verify_jwt": false },
                        "authority": { "target_state": "active" }
                    },
                    "private-fn": {
                        "config": { "verify_jwt": true },
                        "authority": { "target_state": "active" }
                    }
                }
            }"#,
        )
        .unwrap();
        assert!(!policy.requires_jwt("projrelease1234567890", "public-hook"));
        assert!(policy.requires_jwt("projrelease1234567890", "private-fn"));

        // Legacy config says false, release says true -> release wins (fail closed).
        fs::write(
            project_dir.join("private-fn.config.json"),
            r#"{"verify_jwt":false}"#,
        )
        .unwrap();
        assert!(policy.requires_jwt("projrelease1234567890", "private-fn"));

        // Absent member in release fails closed even if legacy config says false.
        fs::write(
            &release_path,
            r#"{
                "schema": "supacloud.project-function-release.v1",
                "members": {
                    "public-hook": {
                        "config": { "verify_jwt": false },
                        "authority": { "target_state": "absent" }
                    }
                }
            }"#,
        )
        .unwrap();
        assert!(policy.requires_jwt("projrelease1234567890", "public-hook"));
    }
}
