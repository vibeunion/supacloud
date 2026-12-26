//! Immutable application release storage, migration archive verification, active pointer CAS storage,
//! and deployment evidence storage in Rust.

use crate::frontend_release::{canonical_json, is_uuid_v4, now_iso_millis, sha256_hex};
use crate::stage2_derivation::ApplicationDeliveryTier;
use crate::tar_zst::is_lower_hex_sha256;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const APPLICATION_RELEASES_BASE_DIR: &str = "/var/supacloud/applications";
pub const APPLICATION_STATE_BASE_DIR: &str = "/var/supacloud/application-state";
pub const DELIVERY_ARTIFACT_MAX_FILE_BYTES: u64 = 500 * 1024 * 1024;
pub const DELIVERY_ARTIFACT_MAX_TOTAL_BYTES: u64 = 500 * 1024 * 1024;
const JSON_LIMIT: u64 = 1_048_576;

#[derive(Debug, Clone)]
pub struct ApplicationReleaseError {
    pub code: String,
    pub status_code: u16,
}

impl ApplicationReleaseError {
    pub fn new(code: impl Into<String>, status_code: u16) -> Self {
        Self {
            code: code.into(),
            status_code,
        }
    }

    pub fn invalid() -> Self {
        Self::new("APPLICATION_RELEASE_INVALID", 400)
    }
}

impl std::fmt::Display for ApplicationReleaseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.code)
    }
}

impl std::error::Error for ApplicationReleaseError {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ComputeResources {
    #[serde(rename = "cpuLimit")]
    pub cpu_limit: f64,
    #[serde(rename = "memoryLimitMiB")]
    pub memory_limit_mib: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReleaseTargetAotCapability {
    #[serde(rename = "pureAotCompatible")]
    pub pure_aot_compatible: bool,
    #[serde(rename = "hasAotTsEntrypoint")]
    pub has_aot_ts_entrypoint: bool,
    #[serde(rename = "pureAot")]
    pub pure_aot: bool,
    #[serde(rename = "aotFallbackCount")]
    pub aot_fallback_count: u64,
    #[serde(rename = "recommendedDeliveryTier")]
    pub recommended_delivery_tier: ApplicationDeliveryTier,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ApplicationReleaseTarget {
    pub name: String,
    pub object_id: String,
    pub kind: String,
    pub entrypoint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compute: Option<ComputeResources>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aot: Option<ReleaseTargetAotCapability>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ApplicationReleaseRecord {
    pub schema: String,
    pub project_ref: String,
    pub application_id: String,
    pub release_id: String,
    pub manifest_sha256: String,
    pub created_at: String,
    pub targets: Vec<ApplicationReleaseTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ApplicationReleaseInventory {
    pub project_ref: String,
    pub application_id: String,
    pub releases: Vec<ApplicationReleaseRecord>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeliveryMigrationEntry {
    pub version: String,
    pub name: String,
    pub executor: String,
    pub path: String,
    pub sha256: String,
    pub bytes: u64,
    pub sql: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeliveryMigrationArchive {
    pub target: String,
    #[serde(rename = "objectId")]
    pub object_id: String,
    #[serde(rename = "artifactVerified")]
    pub artifact_verified: bool,
    pub migrations: Vec<DeliveryMigrationEntry>,
}

#[derive(Debug, Clone)]
pub struct VerifiedExecutableObject {
    pub name: String,
    pub object_id: String,
    pub entry_kind: String,
    pub entrypoint: String,
    pub files: BTreeMap<String, Vec<u8>>,
}

#[derive(Debug, Clone)]
pub struct VerifiedExecutableArchive {
    pub manifest: Value,
    pub objects: Vec<VerifiedExecutableObject>,
}

pub fn is_valid_project_ref_any(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 20
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_lower_project_ref(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 20
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

pub fn is_valid_application_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_target_name(s: &str) -> bool {
    let bytes = s.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub fn is_valid_delivery_rel_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.starts_with('/')
        && !path.contains('\\')
        && !path.bytes().any(|b| b <= 0x1f || b == 0x7f)
        && path
            .split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

pub fn application_release_id(
    project_ref: &str,
    application_id: &str,
    manifest_sha256: &str,
) -> String {
    let payload = json!({
        "application_id": application_id,
        "manifest_sha256": manifest_sha256,
        "project_ref": project_ref,
        "schema": "supacloud.application-release.v1",
    });
    sha256_hex(canonical_json(&payload).as_bytes())
}

pub fn delivery_object_digest(input_digest: &str, entry_kind: &str, files: &Value) -> String {
    let payload = if entry_kind == "compiled-module-factory" {
        json!({
            "files": files,
            "inputDigest": input_digest,
        })
    } else {
        json!({
            "entryKind": entry_kind,
            "files": files,
            "inputDigest": input_digest,
        })
    };
    sha256_hex(canonical_json(&payload).as_bytes())
}

fn sync_dir(path: &Path) {
    if let Ok(f) = File::open(path) {
        let _ = f.sync_all();
    }
}

fn sync_ancestors(start: &Path) {
    let mut cur = Some(start);
    while let Some(p) = cur {
        sync_dir(p);
        let parent = p.parent();
        if parent == Some(p) {
            break;
        }
        cur = parent;
    }
}

fn ensure_no_symlinks_under(anchor: &Path, target: &Path) -> Result<(), ApplicationReleaseError> {
    let rel = target
        .strip_prefix(anchor)
        .map_err(|_| ApplicationReleaseError::invalid())?;
    let mut current = anchor.to_path_buf();
    for comp in rel.components() {
        current.push(comp);
        if let Ok(meta) = fs::symlink_metadata(&current) {
            if meta.file_type().is_symlink() {
                return Err(ApplicationReleaseError::invalid());
            }
        }
    }
    Ok(())
}

fn read_bounded_owned(
    anchor: &Path,
    path: &Path,
    max_bytes: u64,
) -> Result<Vec<u8>, ApplicationReleaseError> {
    ensure_no_symlinks_under(anchor, path)?;
    let meta = fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            ApplicationReleaseError::new("APPLICATION_RELEASE_NOT_FOUND", 404)
        } else {
            ApplicationReleaseError::invalid()
        }
    })?;
    if !meta.file_type().is_file() || meta.len() > max_bytes {
        return Err(ApplicationReleaseError::invalid());
    }
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|_| ApplicationReleaseError::invalid())?;
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.read_to_end(&mut buf)
        .map_err(|_| ApplicationReleaseError::invalid())?;
    if buf.len() as u64 != meta.len() {
        return Err(ApplicationReleaseError::invalid());
    }
    Ok(buf)
}

fn write_durable_exclusive(
    path: &Path,
    bytes: &[u8],
    mode: u32,
) -> Result<(), ApplicationReleaseError> {
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|_| ApplicationReleaseError::invalid())?;
    f.write_all(bytes)
        .map_err(|_| ApplicationReleaseError::invalid())?;
    let _ = f.set_permissions(fs::Permissions::from_mode(mode));
    f.sync_all().map_err(|_| ApplicationReleaseError::invalid())
}

pub fn read_delivery_executable_archive(
    manifest_path: &Path,
) -> Result<VerifiedExecutableArchive, ApplicationReleaseError> {
    let parent = manifest_path
        .parent()
        .ok_or_else(ApplicationReleaseError::invalid)?;
    let root = fs::canonicalize(parent).map_err(|_| ApplicationReleaseError::invalid())?;
    let file_name = manifest_path
        .file_name()
        .ok_or_else(ApplicationReleaseError::invalid)?;
    let manifest_bytes = read_bounded_owned(&root, &root.join(file_name), JSON_LIMIT)?;
    let manifest: Value =
        serde_json::from_slice(&manifest_bytes).map_err(|_| ApplicationReleaseError::invalid())?;

    if manifest.get("schemaVersion").and_then(Value::as_i64) != Some(1)
        || manifest.get("producer").and_then(Value::as_str)
            != Some("@supacloud/compiler/delivery-build-v1")
        || manifest.get("deploymentReady").and_then(Value::as_bool) != Some(false)
    {
        return Err(ApplicationReleaseError::invalid());
    }

    let plan_targets = manifest
        .pointer("/plan/targets")
        .and_then(Value::as_array)
        .ok_or_else(ApplicationReleaseError::invalid)?;
    let objects_arr = manifest
        .get("objects")
        .and_then(Value::as_array)
        .ok_or_else(ApplicationReleaseError::invalid)?;
    if plan_targets.is_empty() || plan_targets.len() != objects_arr.len() {
        return Err(ApplicationReleaseError::invalid());
    }

    let mut planned_by_name: BTreeMap<String, &Value> = BTreeMap::new();
    for t in plan_targets {
        let name = t
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(ApplicationReleaseError::invalid)?;
        if !is_valid_target_name(name) || planned_by_name.contains_key(name) {
            return Err(ApplicationReleaseError::invalid());
        }
        planned_by_name.insert(name.to_owned(), t);
    }

    let mut verified_objects = Vec::with_capacity(objects_arr.len());
    let mut seen_obj_names = BTreeSet::new();

    for obj_val in objects_arr {
        let name = obj_val
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let object_id = obj_val
            .get("objectId")
            .and_then(Value::as_str)
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let input_digest = obj_val
            .get("inputDigest")
            .and_then(Value::as_str)
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let entrypoint = obj_val
            .get("entrypoint")
            .and_then(Value::as_str)
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let entry_kind = obj_val
            .get("entryKind")
            .and_then(Value::as_str)
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let files_val = obj_val
            .get("files")
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let files_arr = files_val
            .as_array()
            .ok_or_else(ApplicationReleaseError::invalid)?;

        if !seen_obj_names.insert(name.to_owned())
            || !is_lower_hex_sha256(object_id)
            || !is_lower_hex_sha256(input_digest)
            || entrypoint != "bundle/index.js"
            || files_arr.is_empty()
            || files_arr.len() > 1024
        {
            return Err(ApplicationReleaseError::invalid());
        }
        let Some(&planned_target) = planned_by_name.get(name) else {
            return Err(ApplicationReleaseError::invalid());
        };
        let planned_kind = planned_target
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("");
        let kind_matches = match entry_kind {
            "bun-worker-application" | "go-worker-application" | "scriptc-worker-application" => {
                planned_kind == "jobs"
            }
            "bun-http-application" => planned_kind != "jobs" && planned_kind != "function",
            "bun-function-application" => planned_kind == "function",
            _ => false,
        };
        if !kind_matches {
            return Err(ApplicationReleaseError::invalid());
        }
        if delivery_object_digest(input_digest, entry_kind, files_val) != object_id {
            return Err(ApplicationReleaseError::invalid());
        }

        let object_root = root.join("objects").join(object_id);
        ensure_no_symlinks_under(&root, &object_root)?;

        let mut expected_files = BTreeSet::new();
        let mut expected_dirs = BTreeSet::new();
        expected_dirs.insert(String::new());
        let mut total_bytes = 0u64;

        for item in files_arr {
            let f_path = item
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(ApplicationReleaseError::invalid)?;
            let f_sha = item
                .get("sha256")
                .and_then(Value::as_str)
                .ok_or_else(ApplicationReleaseError::invalid)?;
            let f_bytes = item
                .get("bytes")
                .and_then(Value::as_u64)
                .ok_or_else(ApplicationReleaseError::invalid)?;
            if !is_valid_delivery_rel_path(f_path)
                || !is_lower_hex_sha256(f_sha)
                || f_bytes > DELIVERY_ARTIFACT_MAX_FILE_BYTES
                || !expected_files.insert(f_path.to_owned())
            {
                return Err(ApplicationReleaseError::invalid());
            }
            total_bytes = total_bytes.saturating_add(f_bytes);
            if total_bytes > DELIVERY_ARTIFACT_MAX_TOTAL_BYTES {
                return Err(ApplicationReleaseError::invalid());
            }
            let parts: Vec<&str> = f_path.split('/').collect();
            for idx in 1..parts.len() {
                expected_dirs.insert(parts[..idx].join("/"));
            }
        }
        if !expected_files.contains(entrypoint) {
            return Err(ApplicationReleaseError::invalid());
        }

        for dir_rel in &expected_dirs {
            let dir_path = if dir_rel.is_empty() {
                object_root.clone()
            } else {
                object_root.join(dir_rel)
            };
            let rd = fs::read_dir(&dir_path).map_err(|_| ApplicationReleaseError::invalid())?;
            for entry in rd {
                let entry = entry.map_err(|_| ApplicationReleaseError::invalid())?;
                let ft = entry
                    .file_type()
                    .map_err(|_| ApplicationReleaseError::invalid())?;
                let ename = entry.file_name().to_string_lossy().into_owned();
                let full_rel = if dir_rel.is_empty() {
                    ename
                } else {
                    format!("{dir_rel}/{ename}")
                };
                if ft.is_symlink()
                    || (ft.is_dir() && !expected_dirs.contains(&full_rel))
                    || (!ft.is_dir() && !expected_files.contains(&full_rel))
                {
                    return Err(ApplicationReleaseError::invalid());
                }
            }
        }

        let mut file_map = BTreeMap::new();
        let mut target_meta: Option<Value> = None;
        for item in files_arr {
            let f_path = item["path"].as_str().unwrap_or("");
            let f_sha = item["sha256"].as_str().unwrap_or("");
            let f_bytes = item["bytes"].as_u64().unwrap_or(0);
            let bytes = read_bounded_owned(&object_root, &object_root.join(f_path), f_bytes)?;
            if bytes.len() as u64 != f_bytes || sha256_hex(&bytes) != f_sha {
                return Err(ApplicationReleaseError::invalid());
            }
            if f_path == "bundle/target.json" {
                if f_bytes > JSON_LIMIT {
                    return Err(ApplicationReleaseError::invalid());
                }
                target_meta = Some(
                    serde_json::from_slice(&bytes)
                        .map_err(|_| ApplicationReleaseError::invalid())?,
                );
            }
            file_map.insert(f_path.to_owned(), bytes);
        }

        let expected_target_meta = json!({
            "deploymentReady": false,
            "entryKind": entry_kind,
            "target": planned_target,
        });
        let Some(actual_meta) = target_meta else {
            return Err(ApplicationReleaseError::invalid());
        };
        if canonical_json(&actual_meta) != canonical_json(&expected_target_meta) {
            return Err(ApplicationReleaseError::invalid());
        }

        verified_objects.push(VerifiedExecutableObject {
            name: name.to_owned(),
            object_id: object_id.to_owned(),
            entry_kind: entry_kind.to_owned(),
            entrypoint: entrypoint.to_owned(),
            files: file_map,
        });
    }

    Ok(VerifiedExecutableArchive {
        manifest,
        objects: verified_objects,
    })
}

pub fn verify_migration_archive_for_object(
    obj: &VerifiedExecutableObject,
) -> Result<DeliveryMigrationArchive, ApplicationReleaseError> {
    let meta_key = "bundle/migrations.json";
    let selected: Vec<(&String, &Vec<u8>)> = obj
        .files
        .iter()
        .filter(|(p, _)| p.as_str() == meta_key || p.starts_with("bundle/migrations/"))
        .collect();

    let total_selected: u64 = selected.iter().map(|(_, b)| b.len() as u64).sum();
    if selected.iter().any(|(_, b)| b.len() as u64 > 1_048_576) || total_selected > 17 * 1_048_576 {
        return Err(ApplicationReleaseError::invalid());
    }

    let Some(meta_bytes) = obj.files.get(meta_key) else {
        if !selected.is_empty() {
            return Err(ApplicationReleaseError::invalid());
        }
        return Ok(DeliveryMigrationArchive {
            target: obj.name.clone(),
            object_id: obj.object_id.clone(),
            artifact_verified: true,
            migrations: Vec::new(),
        });
    };

    let meta_str =
        std::str::from_utf8(meta_bytes).map_err(|_| ApplicationReleaseError::invalid())?;
    let meta_val: Value =
        serde_json::from_str(meta_str).map_err(|_| ApplicationReleaseError::invalid())?;
    let meta_obj = meta_val
        .as_object()
        .ok_or_else(ApplicationReleaseError::invalid)?;
    if meta_obj.len() != 6
        || meta_obj.get("version").and_then(Value::as_i64) != Some(1)
        || meta_obj.get("digestScope").and_then(Value::as_str) != Some("raw-sql-bytes")
        || meta_obj.get("compatibility").and_then(Value::as_str) != Some("not-proven")
        || meta_obj.get("executionPerformed").and_then(Value::as_bool) != Some(false)
        || meta_obj.get("dataRecovery").and_then(Value::as_str) != Some("separate-required")
    {
        return Err(ApplicationReleaseError::invalid());
    }

    let migs_arr = meta_obj
        .get("migrations")
        .and_then(Value::as_array)
        .ok_or_else(ApplicationReleaseError::invalid)?;
    if migs_arr.is_empty() || migs_arr.len() > 128 || selected.len() != migs_arr.len() + 1 {
        return Err(ApplicationReleaseError::invalid());
    }

    let mut prev_ver: i64 = 0;
    let mut sql_total: u64 = 0;
    let mut out = Vec::with_capacity(migs_arr.len());

    for entry in migs_arr {
        let eo = entry
            .as_object()
            .ok_or_else(ApplicationReleaseError::invalid)?;
        if eo.len() != 6 {
            return Err(ApplicationReleaseError::invalid());
        }
        let version = eo
            .get("version")
            .and_then(Value::as_str)
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let name = eo
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let executor = eo
            .get("executor")
            .and_then(Value::as_str)
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let path = eo
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let sha = eo
            .get("sha256")
            .and_then(Value::as_str)
            .ok_or_else(ApplicationReleaseError::invalid)?;
        let bytes_len = eo
            .get("bytes")
            .and_then(Value::as_u64)
            .ok_or_else(ApplicationReleaseError::invalid)?;

        if version.is_empty()
            || version.len() > 19
            || version.starts_with('0')
            || !version.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(ApplicationReleaseError::invalid());
        }
        let ver_num: i64 = version
            .parse()
            .map_err(|_| ApplicationReleaseError::invalid())?;
        if ver_num <= prev_ver {
            return Err(ApplicationReleaseError::invalid());
        }
        prev_ver = ver_num;

        let valid_name = !name.is_empty()
            && name.len() <= 128
            && name.as_bytes()[0].is_ascii_alphabetic()
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        if !valid_name
            || !matches!(executor, "project-migration" | "operator-provisioning")
            || !is_lower_hex_sha256(sha)
            || bytes_len == 0
            || bytes_len > 1_048_576
        {
            return Err(ApplicationReleaseError::invalid());
        }
        let expected_rel = format!("migrations/{executor}/{version}_{name}.sql");
        if path != expected_rel {
            return Err(ApplicationReleaseError::invalid());
        }
        let bundle_key = format!("bundle/{path}");
        let Some(sql_bytes) = obj.files.get(&bundle_key) else {
            return Err(ApplicationReleaseError::invalid());
        };
        if sql_bytes.len() as u64 != bytes_len || sha256_hex(sql_bytes) != sha {
            return Err(ApplicationReleaseError::invalid());
        }
        sql_total += bytes_len;
        if sql_total > 16 * 1_048_576 {
            return Err(ApplicationReleaseError::invalid());
        }
        let sql_text =
            std::str::from_utf8(sql_bytes).map_err(|_| ApplicationReleaseError::invalid())?;
        if sql_text.trim().is_empty() {
            return Err(ApplicationReleaseError::invalid());
        }
        out.push(DeliveryMigrationEntry {
            version: version.to_owned(),
            name: name.to_owned(),
            executor: executor.to_owned(),
            path: path.to_owned(),
            sha256: sha.to_owned(),
            bytes: bytes_len,
            sql: sql_text.to_owned(),
        });
    }

    Ok(DeliveryMigrationArchive {
        target: obj.name.clone(),
        object_id: obj.object_id.clone(),
        artifact_verified: true,
        migrations: out,
    })
}

fn build_targets_from_archive(
    archive: &VerifiedExecutableArchive,
) -> Result<Vec<ApplicationReleaseTarget>, ApplicationReleaseError> {
    let plan_targets = archive
        .manifest
        .pointer("/plan/targets")
        .and_then(Value::as_array)
        .ok_or_else(ApplicationReleaseError::invalid)?;
    let mut out = Vec::with_capacity(archive.objects.len());
    for obj in &archive.objects {
        let planned = plan_targets
            .iter()
            .find(|t| t.get("name").and_then(Value::as_str) == Some(obj.name.as_str()));
        let kind = if matches!(
            obj.entry_kind.as_str(),
            "bun-worker-application" | "go-worker-application" | "scriptc-worker-application"
        ) {
            "worker"
        } else {
            "http"
        };
        let execution = planned.and_then(|t| t.get("execution")).cloned();
        let compute: Option<ComputeResources> = match planned.and_then(|t| t.get("compute")) {
            Some(c) => Some(
                serde_json::from_value(c.clone())
                    .map_err(|_| ApplicationReleaseError::invalid())?,
            ),
            None => None,
        };
        let aot = match obj.files.get("bundle/aot.json") {
            Some(aot_bytes) => {
                let aot_val: Value = serde_json::from_slice(aot_bytes)
                    .map_err(|_| ApplicationReleaseError::invalid())?;
                let declared_compatible = aot_val
                    .get("pureAotCompatible")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let pure_aot = aot_val
                    .get("pureAot")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let aot_fallback_count = aot_val
                    .get("aotFallbackCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let has_aot_ts_entrypoint = aot_val
                    .get("hasAotTsEntrypoint")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    && obj.files.contains_key("bundle/index.aot.ts");
                let scanner_ok = crate::stage2_derivation::select_stage2_bundle_source_for_tier(
                    obj,
                    ApplicationDeliveryTier::NativeAot,
                )
                .is_ok();
                let verified_compatible =
                    declared_compatible && aot_fallback_count == 0 && scanner_ok;
                let recommended_delivery_tier = if verified_compatible {
                    ApplicationDeliveryTier::NativeAot
                } else {
                    ApplicationDeliveryTier::JsBundle
                };
                Some(ReleaseTargetAotCapability {
                    pure_aot_compatible: verified_compatible,
                    has_aot_ts_entrypoint,
                    pure_aot,
                    aot_fallback_count,
                    recommended_delivery_tier,
                })
            }
            None => None,
        };
        out.push(ApplicationReleaseTarget {
            name: obj.name.clone(),
            object_id: obj.object_id.clone(),
            kind: kind.to_owned(),
            entrypoint: obj.entrypoint.clone(),
            execution,
            compute,
            aot,
        });
    }
    Ok(out)
}

#[derive(Debug, Clone)]
pub struct ApplicationReleaseStorage {
    base_dir: PathBuf,
}

impl ApplicationReleaseStorage {
    pub fn new(base_dir: impl Into<PathBuf>) -> Self {
        Self {
            base_dir: base_dir.into(),
        }
    }

    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    fn releases_directory(
        &self,
        project_ref: &str,
        application_id: &str,
        create: bool,
    ) -> Result<PathBuf, ApplicationReleaseError> {
        if !is_valid_project_ref_any(project_ref) || !is_valid_application_id(application_id) {
            return Err(ApplicationReleaseError::invalid());
        }
        if create {
            fs::create_dir_all(&self.base_dir).map_err(|_| ApplicationReleaseError::invalid())?;
            let _ = fs::set_permissions(&self.base_dir, fs::Permissions::from_mode(0o700));
        }
        let mut dir = fs::canonicalize(&self.base_dir).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                ApplicationReleaseError::new("APPLICATION_RELEASE_NOT_FOUND", 404)
            } else {
                ApplicationReleaseError::invalid()
            }
        })?;
        if create {
            sync_ancestors(&dir);
        }
        for comp in [project_ref, application_id, "releases"] {
            let parent = dir.clone();
            dir.push(comp);
            if create {
                if let Err(e) = fs::create_dir(&dir) {
                    if e.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(ApplicationReleaseError::invalid());
                    }
                }
                let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
            }
            let meta = fs::symlink_metadata(&dir).map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    ApplicationReleaseError::new("APPLICATION_RELEASE_NOT_FOUND", 404)
                } else {
                    ApplicationReleaseError::invalid()
                }
            })?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(ApplicationReleaseError::invalid());
            }
            if create {
                sync_dir(&parent);
            }
        }
        Ok(dir)
    }

    pub fn import_release(
        &self,
        project_ref: &str,
        application_id: &str,
        manifest_path: &Path,
        expected_objects: &BTreeMap<String, String>,
    ) -> Result<ApplicationReleaseRecord, ApplicationReleaseError> {
        let _ = self.releases_directory(project_ref, application_id, true)?;
        let archive = read_delivery_executable_archive(manifest_path)?;
        let actual_objects: BTreeMap<String, String> = archive
            .objects
            .iter()
            .map(|o| (o.name.clone(), o.object_id.clone()))
            .collect();
        if actual_objects != *expected_objects {
            return Err(ApplicationReleaseError::new(
                "APPLICATION_RELEASE_OBJECT_MISMATCH",
                409,
            ));
        }
        self.publish_archive(project_ref, application_id, &archive)
    }

    fn publish_archive(
        &self,
        project_ref: &str,
        application_id: &str,
        archive: &VerifiedExecutableArchive,
    ) -> Result<ApplicationReleaseRecord, ApplicationReleaseError> {
        let directory = self.releases_directory(project_ref, application_id, true)?;
        let manifest_canon = canonical_json(&archive.manifest);
        let manifest_sha256 = sha256_hex(manifest_canon.as_bytes());
        let id = application_release_id(project_ref, application_id, &manifest_sha256);
        let targets = build_targets_from_archive(archive)?;
        let record = ApplicationReleaseRecord {
            schema: "supacloud.application-release.v1".to_owned(),
            project_ref: project_ref.to_owned(),
            application_id: application_id.to_owned(),
            release_id: id.clone(),
            manifest_sha256,
            created_at: now_iso_millis(),
            targets,
        };

        let staging = tempfile::Builder::new()
            .prefix(".incoming-")
            .tempdir_in(&directory)
            .map_err(|_| ApplicationReleaseError::invalid())?;
        let staging_path = staging.path();

        write_durable_exclusive(
            &staging_path.join("delivery.manifest.json"),
            manifest_canon.as_bytes(),
            0o600,
        )?;
        for obj in &archive.objects {
            let _ = verify_migration_archive_for_object(obj).map_err(|_| {
                ApplicationReleaseError::new("Invalid delivery migration archive.", 500)
            })?;
            for (rel_path, content) in &obj.files {
                let dest = staging_path
                    .join("objects")
                    .join(&obj.object_id)
                    .join(rel_path);
                if let Some(p) = dest.parent() {
                    fs::create_dir_all(p).map_err(|_| ApplicationReleaseError::invalid())?;
                    let _ = fs::set_permissions(p, fs::Permissions::from_mode(0o700));
                }
                write_durable_exclusive(&dest, content, 0o600)?;
            }
        }
        let _ = read_delivery_executable_archive(&staging_path.join("delivery.manifest.json"))?;

        let record_val =
            serde_json::to_value(&record).map_err(|_| ApplicationReleaseError::invalid())?;
        let record_canon = canonical_json(&record_val);
        write_durable_exclusive(
            &staging_path.join("release.json"),
            record_canon.as_bytes(),
            0o600,
        )?;
        sync_dir(staging_path);

        let final_dir = directory.join(&id);
        match fs::rename(staging_path, &final_dir) {
            Ok(()) => {
                sync_dir(&directory);
                Ok(record)
            }
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::DirectoryNotEmpty
                ) || final_dir.exists() =>
            {
                let existing = self.read_release(project_ref, application_id, &id)?;
                sync_dir(&directory);
                Ok(existing)
            }
            Err(_) => Err(ApplicationReleaseError::invalid()),
        }
    }

    fn stored_record(
        &self,
        project_ref: &str,
        application_id: &str,
        release_id: &str,
    ) -> Result<(PathBuf, ApplicationReleaseRecord), ApplicationReleaseError> {
        if !is_lower_hex_sha256(release_id) {
            return Err(ApplicationReleaseError::invalid());
        }
        let releases_dir = self.releases_directory(project_ref, application_id, false)?;
        let directory = releases_dir.join(release_id);
        let stat = fs::symlink_metadata(&directory).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                ApplicationReleaseError::new("APPLICATION_RELEASE_NOT_FOUND", 404)
            } else {
                ApplicationReleaseError::invalid()
            }
        })?;
        if stat.file_type().is_symlink() || !stat.is_dir() {
            return Err(ApplicationReleaseError::invalid());
        }
        let record_path = directory.join("release.json");
        let rec_stat =
            fs::symlink_metadata(&record_path).map_err(|_| ApplicationReleaseError::invalid())?;
        if rec_stat.file_type().is_symlink() || !rec_stat.is_file() || rec_stat.len() > 65_536 {
            return Err(ApplicationReleaseError::invalid());
        }
        let bytes = fs::read(&record_path)
            .map_err(|_| ApplicationReleaseError::new("APPLICATION_RELEASE_CORRUPT", 409))?;
        let record: ApplicationReleaseRecord = serde_json::from_slice(&bytes)
            .map_err(|_| ApplicationReleaseError::new("APPLICATION_RELEASE_CORRUPT", 409))?;
        if record.schema != "supacloud.application-release.v1"
            || record.project_ref != project_ref
            || record.application_id != application_id
            || record.release_id != release_id
            || application_release_id(project_ref, application_id, &record.manifest_sha256)
                != record.release_id
        {
            return Err(ApplicationReleaseError::invalid());
        }
        Ok((directory, record))
    }

    pub fn list_releases(
        &self,
        project_ref: &str,
        application_id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<ApplicationReleaseInventory, ApplicationReleaseError> {
        if limit == 0 || limit > 100 || cursor.is_some_and(|c| !is_lower_hex_sha256(c)) {
            return Err(ApplicationReleaseError::invalid());
        }
        let directory = match self.releases_directory(project_ref, application_id, false) {
            Ok(d) => d,
            Err(e) if e.status_code == 404 => {
                return Ok(ApplicationReleaseInventory {
                    project_ref: project_ref.to_owned(),
                    application_id: application_id.to_owned(),
                    releases: Vec::new(),
                    next_cursor: None,
                })
            }
            Err(e) => return Err(e),
        };
        let mut ids = Vec::new();
        for entry in fs::read_dir(&directory).map_err(|_| ApplicationReleaseError::invalid())? {
            let entry = entry.map_err(|_| ApplicationReleaseError::invalid())?;
            let ft = entry
                .file_type()
                .map_err(|_| ApplicationReleaseError::invalid())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if ft.is_dir()
                && !ft.is_symlink()
                && is_lower_hex_sha256(&name)
                && cursor.is_none_or(|c| name.as_str() > c)
            {
                ids.push(name);
            }
        }
        ids.sort();
        let has_more = ids.len() > limit;
        let selected = &ids[..ids.len().min(limit)];
        let mut releases = Vec::with_capacity(selected.len());
        for id in selected {
            releases.push(self.stored_record(project_ref, application_id, id)?.1);
        }
        Ok(ApplicationReleaseInventory {
            project_ref: project_ref.to_owned(),
            application_id: application_id.to_owned(),
            releases,
            next_cursor: if has_more {
                selected.last().cloned()
            } else {
                None
            },
        })
    }

    pub fn read_archive(
        &self,
        project_ref: &str,
        application_id: &str,
        release_id: &str,
    ) -> Result<(ApplicationReleaseRecord, VerifiedExecutableArchive), ApplicationReleaseError>
    {
        let (directory, record) = self.stored_record(project_ref, application_id, release_id)?;
        let archive = read_delivery_executable_archive(&directory.join("delivery.manifest.json"))
            .map_err(|_| ApplicationReleaseError::new("Artifact hash mismatch.", 500))?;
        let manifest_sha = sha256_hex(canonical_json(&archive.manifest).as_bytes());
        let expected_targets = build_targets_from_archive(&archive)?;
        let rec_targets_val = serde_json::to_value(&record.targets)
            .map_err(|_| ApplicationReleaseError::invalid())?;
        let exp_targets_val = serde_json::to_value(&expected_targets)
            .map_err(|_| ApplicationReleaseError::invalid())?;
        if manifest_sha != record.manifest_sha256
            || canonical_json(&rec_targets_val) != canonical_json(&exp_targets_val)
        {
            return Err(ApplicationReleaseError::invalid());
        }
        Ok((record, archive))
    }

    pub fn read_release(
        &self,
        project_ref: &str,
        application_id: &str,
        release_id: &str,
    ) -> Result<ApplicationReleaseRecord, ApplicationReleaseError> {
        Ok(self
            .read_archive(project_ref, application_id, release_id)?
            .0)
    }

    pub fn read_migrations(
        &self,
        project_ref: &str,
        application_id: &str,
        release_id: &str,
    ) -> Result<(ApplicationReleaseRecord, Vec<DeliveryMigrationArchive>), ApplicationReleaseError>
    {
        let (record, archive) = self.read_archive(project_ref, application_id, release_id)?;
        let mut out = Vec::with_capacity(record.targets.len());
        for target in &record.targets {
            let obj = archive
                .objects
                .iter()
                .find(|o| o.name == target.name)
                .ok_or_else(|| ApplicationReleaseError::new("APPLICATION_RELEASE_CORRUPT", 409))?;
            let mig = verify_migration_archive_for_object(obj).map_err(|_| {
                ApplicationReleaseError::new("Invalid delivery migration archive.", 500)
            })?;
            if mig.object_id != target.object_id {
                return Err(ApplicationReleaseError::new(
                    "APPLICATION_RELEASE_CORRUPT",
                    409,
                ));
            }
            out.push(mig);
        }
        Ok((record, out))
    }

    pub fn materialize_release(
        &self,
        source_project_ref: &str,
        application_id: &str,
        source_release_id: &str,
        target_project_ref: &str,
        expected_manifest_sha256: Option<&str>,
    ) -> Result<ApplicationReleaseRecord, ApplicationReleaseError> {
        let (source_rec, source_archive) =
            self.read_archive(source_project_ref, application_id, source_release_id)?;
        if let Some(exp) = expected_manifest_sha256 {
            if source_rec.manifest_sha256 != exp {
                return Err(ApplicationReleaseError::new(
                    "APPLICATION_RELEASE_TRANSFER_DIGEST_MISMATCH",
                    409,
                ));
            }
        }
        let target_id = application_release_id(
            target_project_ref,
            application_id,
            &source_rec.manifest_sha256,
        );
        match self.read_release(target_project_ref, application_id, &target_id) {
            Ok(existing) => Ok(existing),
            Err(e) if e.code == "APPLICATION_RELEASE_NOT_FOUND" => {
                self.publish_archive(target_project_ref, application_id, &source_archive)
            }
            Err(e) => Err(e),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ApplicationStateStorage {
    root: PathBuf,
}

impl ApplicationStateStorage {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn scope_dir(
        &self,
        project_ref: &str,
        application_id: &str,
        environment_id: &str,
        create: bool,
        invalid_id_code: &str,
        invalid_dir_code: &str,
    ) -> Result<Option<PathBuf>, String> {
        if !is_valid_lower_project_ref(project_ref)
            || !is_valid_application_id(application_id)
            || !is_valid_application_id(environment_id)
        {
            return Err(invalid_id_code.to_owned());
        }
        if create {
            fs::create_dir_all(&self.root).map_err(|_| invalid_dir_code.to_owned())?;
            let _ = fs::set_permissions(&self.root, fs::Permissions::from_mode(0o700));
        }
        let mut dir = match fs::canonicalize(&self.root) {
            Ok(d) => d,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !create => return Ok(None),
            Err(_) => return Err(invalid_dir_code.to_owned()),
        };
        for comp in [project_ref, application_id, environment_id] {
            dir.push(comp);
            if create {
                if let Err(e) = fs::create_dir(&dir) {
                    if e.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(invalid_dir_code.to_owned());
                    }
                }
                let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
            }
            match fs::symlink_metadata(&dir) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        return Err(invalid_dir_code.to_owned());
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && !create => return Ok(None),
                Err(_) => return Err(invalid_dir_code.to_owned()),
            }
        }
        Ok(Some(dir))
    }

    pub fn read_active(
        &self,
        project_ref: &str,
        application_id: &str,
        environment_id: &str,
    ) -> Result<Option<Value>, String> {
        let Some(dir) = self.scope_dir(
            project_ref,
            application_id,
            environment_id,
            false,
            "APPLICATION_ACTIVE_IDENTITY_INVALID",
            "APPLICATION_ACTIVE_DIRECTORY_INVALID",
        )?
        else {
            return Ok(None);
        };
        let path = dir.join("active.json");
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("APPLICATION_ACTIVE_INVALID".to_owned()),
        };
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 65_536 {
            return Err("APPLICATION_ACTIVE_INVALID".to_owned());
        }
        let bytes = fs::read(&path).map_err(|_| "APPLICATION_ACTIVE_INVALID".to_owned())?;
        let val: Value =
            serde_json::from_slice(&bytes).map_err(|_| "APPLICATION_ACTIVE_INVALID".to_owned())?;
        validate_active_record_value(&val, project_ref, application_id, environment_id)?;
        Ok(Some(val))
    }

    pub fn write_active(
        &self,
        record: &Value,
        expected_activation_id: Option<&str>,
    ) -> Result<(), String> {
        let (project_ref, application_id, environment_id, _) = extract_active_scope(record)?;
        validate_active_record_value(record, &project_ref, &application_id, &environment_id)?;
        let current = self.read_active(&project_ref, &application_id, &environment_id)?;
        if let Some(ref cur) = current {
            if canonical_json(cur) == canonical_json(record) {
                if let Some(dir) = self.scope_dir(
                    &project_ref,
                    &application_id,
                    &environment_id,
                    false,
                    "APPLICATION_ACTIVE_IDENTITY_INVALID",
                    "APPLICATION_ACTIVE_DIRECTORY_INVALID",
                )? {
                    sync_ancestors(&dir);
                }
                return Ok(());
            }
        }
        let current_act = current
            .as_ref()
            .and_then(|c| c.pointer("/runtime/activationId"))
            .and_then(Value::as_str);
        if current_act != expected_activation_id {
            return Err("APPLICATION_ACTIVATION_REVISION_CONFLICT".to_owned());
        }
        let content = canonical_json(record);
        if content.len() > 65_536 {
            return Err("APPLICATION_ACTIVE_TOO_LARGE".to_owned());
        }
        let dir = self
            .scope_dir(
                &project_ref,
                &application_id,
                &environment_id,
                true,
                "APPLICATION_ACTIVE_IDENTITY_INVALID",
                "APPLICATION_ACTIVE_DIRECTORY_INVALID",
            )?
            .ok_or_else(|| "APPLICATION_ACTIVE_DIRECTORY_INVALID".to_owned())?;
        let tmp = dir.join(format!(".active-{}", Uuid::new_v4()));
        write_durable_exclusive(&tmp, content.as_bytes(), 0o600)
            .map_err(|_| "APPLICATION_ACTIVE_INVALID".to_owned())?;
        fs::rename(&tmp, dir.join("active.json")).map_err(|_| {
            let _ = fs::remove_file(&tmp);
            "APPLICATION_ACTIVE_INVALID".to_owned()
        })?;
        sync_ancestors(&dir);
        Ok(())
    }

    pub fn confirm_active(&self, record: &Value) -> Result<(), String> {
        let (project_ref, application_id, environment_id, _) = extract_active_scope(record)?;
        validate_active_record_value(record, &project_ref, &application_id, &environment_id)?;
        let cur = self
            .read_active(&project_ref, &application_id, &environment_id)?
            .ok_or_else(|| "APPLICATION_ACTIVATION_READBACK_MISMATCH".to_owned())?;
        if canonical_json(&cur) != canonical_json(record) {
            return Err("APPLICATION_ACTIVATION_READBACK_MISMATCH".to_owned());
        }
        if let Some(dir) = self.scope_dir(
            &project_ref,
            &application_id,
            &environment_id,
            false,
            "APPLICATION_ACTIVE_IDENTITY_INVALID",
            "APPLICATION_ACTIVE_DIRECTORY_INVALID",
        )? {
            sync_dir(&dir.join("active.json"));
            sync_ancestors(&dir);
        }
        let after = self
            .read_active(&project_ref, &application_id, &environment_id)?
            .ok_or_else(|| "APPLICATION_ACTIVATION_READBACK_MISMATCH".to_owned())?;
        if canonical_json(&after) != canonical_json(record) {
            return Err("APPLICATION_ACTIVATION_READBACK_MISMATCH".to_owned());
        }
        Ok(())
    }

    pub fn clear_active(
        &self,
        project_ref: &str,
        application_id: &str,
        environment_id: &str,
        expected_activation_id: &str,
    ) -> Result<(), String> {
        let current = self.read_active(project_ref, application_id, environment_id)?;
        let Some(cur) = current else {
            if let Some(dir) = self.scope_dir(
                project_ref,
                application_id,
                environment_id,
                false,
                "APPLICATION_ACTIVE_IDENTITY_INVALID",
                "APPLICATION_ACTIVE_DIRECTORY_INVALID",
            )? {
                sync_ancestors(&dir);
            }
            return Ok(());
        };
        let cur_act = cur
            .pointer("/runtime/activationId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if cur_act != expected_activation_id {
            return Err("APPLICATION_ACTIVATION_REVISION_CONFLICT".to_owned());
        }
        let dir = self
            .scope_dir(
                project_ref,
                application_id,
                environment_id,
                false,
                "APPLICATION_ACTIVE_IDENTITY_INVALID",
                "APPLICATION_ACTIVE_DIRECTORY_INVALID",
            )?
            .ok_or_else(|| "APPLICATION_ACTIVE_DIRECTORY_INVALID".to_owned())?;
        fs::rename(
            dir.join("active.json"),
            dir.join(format!("deactivated-{expected_activation_id}.json")),
        )
        .map_err(|_| "APPLICATION_ACTIVATION_READBACK_MISMATCH".to_owned())?;
        sync_ancestors(&dir);
        if self
            .read_active(project_ref, application_id, environment_id)?
            .is_some()
        {
            return Err("APPLICATION_ACTIVATION_READBACK_MISMATCH".to_owned());
        }
        Ok(())
    }

    pub fn read_evidence(
        &self,
        project_ref: &str,
        application_id: &str,
        environment_id: &str,
    ) -> Result<Option<Value>, String> {
        let Some(dir) = self.scope_dir(
            project_ref,
            application_id,
            environment_id,
            false,
            "APPLICATION_DEPLOYMENT_EVIDENCE_IDENTITY_INVALID",
            "APPLICATION_DEPLOYMENT_EVIDENCE_DIRECTORY_INVALID",
        )?
        else {
            return Ok(None);
        };
        let path = dir.join("deployment-evidence.json");
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("APPLICATION_DEPLOYMENT_EVIDENCE_INVALID".to_owned()),
        };
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 256 * 1024 {
            return Err("APPLICATION_DEPLOYMENT_EVIDENCE_INVALID".to_owned());
        }
        let bytes =
            fs::read(&path).map_err(|_| "APPLICATION_DEPLOYMENT_EVIDENCE_INVALID".to_owned())?;
        let val: Value = serde_json::from_slice(&bytes)
            .map_err(|_| "APPLICATION_DEPLOYMENT_EVIDENCE_INVALID".to_owned())?;
        if val.get("schema").and_then(Value::as_str) != Some("supacloud.deployment-evidence.v1") {
            return Err("APPLICATION_DEPLOYMENT_EVIDENCE_INVALID".to_owned());
        }
        Ok(Some(val))
    }

    pub fn write_evidence(&self, evidence: &Value) -> Result<Value, String> {
        if evidence.get("schema").and_then(Value::as_str)
            != Some("supacloud.deployment-evidence.v1")
        {
            return Err("APPLICATION_DEPLOYMENT_EVIDENCE_INVALID".to_owned());
        }
        let project_ref = evidence
            .pointer("/scope/project_ref")
            .and_then(Value::as_str)
            .ok_or_else(|| "APPLICATION_DEPLOYMENT_EVIDENCE_IDENTITY_INVALID".to_owned())?;
        let application_id = evidence
            .pointer("/scope/application_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "APPLICATION_DEPLOYMENT_EVIDENCE_IDENTITY_INVALID".to_owned())?;
        let environment_id = evidence
            .pointer("/scope/environment_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "APPLICATION_DEPLOYMENT_EVIDENCE_IDENTITY_INVALID".to_owned())?;

        let dir = self
            .scope_dir(
                project_ref,
                application_id,
                environment_id,
                true,
                "APPLICATION_DEPLOYMENT_EVIDENCE_IDENTITY_INVALID",
                "APPLICATION_DEPLOYMENT_EVIDENCE_DIRECTORY_INVALID",
            )?
            .ok_or_else(|| "APPLICATION_DEPLOYMENT_EVIDENCE_DIRECTORY_INVALID".to_owned())?;
        let tmp = dir.join(format!(".deployment-evidence-{}", Uuid::new_v4()));
        let mut bytes = serde_json::to_vec(evidence)
            .map_err(|_| "APPLICATION_DEPLOYMENT_EVIDENCE_INVALID".to_owned())?;
        bytes.push(b'\n');
        write_durable_exclusive(&tmp, &bytes, 0o600)
            .map_err(|_| "APPLICATION_DEPLOYMENT_EVIDENCE_INVALID".to_owned())?;
        fs::rename(&tmp, dir.join("deployment-evidence.json")).map_err(|_| {
            let _ = fs::remove_file(&tmp);
            "APPLICATION_DEPLOYMENT_EVIDENCE_INVALID".to_owned()
        })?;
        let read_back = self
            .read_evidence(project_ref, application_id, environment_id)?
            .ok_or_else(|| "APPLICATION_DEPLOYMENT_EVIDENCE_READBACK_MISMATCH".to_owned())?;
        if canonical_json(&read_back) != canonical_json(evidence) {
            return Err("APPLICATION_DEPLOYMENT_EVIDENCE_READBACK_MISMATCH".to_owned());
        }
        Ok(read_back)
    }

    pub fn read_preview(
        &self,
        project_ref: &str,
        application_id: &str,
        environment_id: &str,
        preview_id: &str,
    ) -> Result<Option<Value>, String> {
        if !is_valid_preview_id(preview_id) {
            return Err("APPLICATION_PREVIEW_IDENTITY_INVALID".to_owned());
        }
        let Some(dir) = self.scope_dir(
            project_ref,
            application_id,
            environment_id,
            false,
            "APPLICATION_PREVIEW_IDENTITY_INVALID",
            "APPLICATION_PREVIEW_DIRECTORY_INVALID",
        )?
        else {
            return Ok(None);
        };
        let previews_dir = dir.join("previews");
        match fs::symlink_metadata(&previews_dir) {
            Ok(m) if m.file_type().is_symlink() || !m.is_dir() => {
                return Err("APPLICATION_PREVIEW_DIRECTORY_INVALID".to_owned());
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("APPLICATION_PREVIEW_DIRECTORY_INVALID".to_owned()),
        }
        let path = previews_dir.join(format!("{preview_id}.json"));
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("APPLICATION_PREVIEW_INVALID".to_owned()),
        };
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 256 * 1024 {
            return Err("APPLICATION_PREVIEW_INVALID".to_owned());
        }
        let bytes = fs::read(&path).map_err(|_| "APPLICATION_PREVIEW_INVALID".to_owned())?;
        let val: Value =
            serde_json::from_slice(&bytes).map_err(|_| "APPLICATION_PREVIEW_INVALID".to_owned())?;
        validate_preview_identity(&val, project_ref, application_id, environment_id, preview_id)?;
        Ok(Some(val))
    }

    pub fn list_previews(
        &self,
        project_ref: &str,
        application_id: &str,
        environment_id: &str,
    ) -> Result<Vec<Value>, String> {
        let Some(dir) = self.scope_dir(
            project_ref,
            application_id,
            environment_id,
            false,
            "APPLICATION_PREVIEW_IDENTITY_INVALID",
            "APPLICATION_PREVIEW_DIRECTORY_INVALID",
        )?
        else {
            return Ok(Vec::new());
        };
        let previews_dir = dir.join("previews");
        match fs::symlink_metadata(&previews_dir) {
            Ok(m) if m.file_type().is_symlink() || !m.is_dir() => {
                return Err("APPLICATION_PREVIEW_DIRECTORY_INVALID".to_owned());
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(_) => return Err("APPLICATION_PREVIEW_DIRECTORY_INVALID".to_owned()),
        }
        let entries = fs::read_dir(&previews_dir)
            .map_err(|_| "APPLICATION_PREVIEW_DIRECTORY_INVALID".to_owned())?;
        let mut items = Vec::new();
        for entry in entries.flatten() {
            if items.len() >= 1000 {
                break;
            }
            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            let Some(preview_id) = file_name.strip_suffix(".json") else {
                continue;
            };
            if !is_valid_preview_id(preview_id) {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 256 * 1024 {
                continue;
            }
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            let Ok(val) = serde_json::from_slice::<Value>(&bytes) else {
                continue;
            };
            if validate_preview_identity(
                &val,
                project_ref,
                application_id,
                environment_id,
                preview_id,
            )
            .is_ok()
            {
                items.push(val);
            }
        }
        items.sort_by(|left, right| {
            let l_ts = left.get("created_at").and_then(Value::as_str).unwrap_or("");
            let r_ts = right.get("created_at").and_then(Value::as_str).unwrap_or("");
            let l_id = left.get("preview_id").and_then(Value::as_str).unwrap_or("");
            let r_id = right.get("preview_id").and_then(Value::as_str).unwrap_or("");
            r_ts.cmp(l_ts).then_with(|| r_id.cmp(l_id))
        });
        Ok(items)
    }

    pub fn write_preview(&self, preview: &Value) -> Result<Value, String> {
        if preview.get("schema").and_then(Value::as_str) != Some("supacloud.application-preview.v1")
        {
            return Err("APPLICATION_PREVIEW_INVALID".to_owned());
        }
        let project_ref = preview
            .get("project_ref")
            .and_then(Value::as_str)
            .ok_or_else(|| "APPLICATION_PREVIEW_IDENTITY_INVALID".to_owned())?;
        let application_id = preview
            .get("application_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "APPLICATION_PREVIEW_IDENTITY_INVALID".to_owned())?;
        let environment_id = preview
            .get("environment_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "APPLICATION_PREVIEW_IDENTITY_INVALID".to_owned())?;
        let preview_id = preview
            .get("preview_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "APPLICATION_PREVIEW_IDENTITY_INVALID".to_owned())?;
        validate_preview_identity(
            preview,
            project_ref,
            application_id,
            environment_id,
            preview_id,
        )?;
        let dir = self
            .scope_dir(
                project_ref,
                application_id,
                environment_id,
                true,
                "APPLICATION_PREVIEW_IDENTITY_INVALID",
                "APPLICATION_PREVIEW_DIRECTORY_INVALID",
            )?
            .ok_or_else(|| "APPLICATION_PREVIEW_DIRECTORY_INVALID".to_owned())?;
        let previews_dir = dir.join("previews");
        if let Err(e) = fs::create_dir(&previews_dir) {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err("APPLICATION_PREVIEW_DIRECTORY_INVALID".to_owned());
            }
        }
        let meta = fs::symlink_metadata(&previews_dir)
            .map_err(|_| "APPLICATION_PREVIEW_DIRECTORY_INVALID".to_owned())?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("APPLICATION_PREVIEW_DIRECTORY_INVALID".to_owned());
        }
        let _ = fs::set_permissions(&previews_dir, fs::Permissions::from_mode(0o700));

        let tmp = previews_dir.join(format!(".preview-{}-{}", preview_id, Uuid::new_v4()));
        let mut bytes =
            serde_json::to_vec(preview).map_err(|_| "APPLICATION_PREVIEW_INVALID".to_owned())?;
        bytes.push(b'\n');
        if bytes.len() > 256 * 1024 {
            return Err("APPLICATION_PREVIEW_INVALID".to_owned());
        }
        write_durable_exclusive(&tmp, &bytes, 0o600)
            .map_err(|_| "APPLICATION_PREVIEW_INVALID".to_owned())?;
        fs::rename(&tmp, previews_dir.join(format!("{preview_id}.json"))).map_err(|_| {
            let _ = fs::remove_file(&tmp);
            "APPLICATION_PREVIEW_INVALID".to_owned()
        })?;
        sync_ancestors(&previews_dir);
        let read_back = self
            .read_preview(project_ref, application_id, environment_id, preview_id)?
            .ok_or_else(|| "APPLICATION_PREVIEW_READBACK_MISMATCH".to_owned())?;
        if canonical_json(&read_back) != canonical_json(preview) {
            return Err("APPLICATION_PREVIEW_READBACK_MISMATCH".to_owned());
        }
        Ok(read_back)
    }
}

fn is_valid_preview_id(preview_id: &str) -> bool {
    (8..=64).contains(&preview_id.len())
        && preview_id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
}

fn validate_preview_identity(
    val: &Value,
    expected_project: &str,
    expected_app: &str,
    expected_env: &str,
    expected_preview_id: &str,
) -> Result<(), String> {
    if !is_valid_preview_id(expected_preview_id) {
        return Err("APPLICATION_PREVIEW_IDENTITY_INVALID".to_owned());
    }
    if val.get("schema").and_then(Value::as_str) != Some("supacloud.application-preview.v1") {
        return Err("APPLICATION_PREVIEW_INVALID".to_owned());
    }
    if val.get("project_ref").and_then(Value::as_str) != Some(expected_project)
        || val.get("application_id").and_then(Value::as_str) != Some(expected_app)
        || val.get("environment_id").and_then(Value::as_str) != Some(expected_env)
        || val.get("preview_id").and_then(Value::as_str) != Some(expected_preview_id)
    {
        return Err("APPLICATION_PREVIEW_IDENTITY_INVALID".to_owned());
    }
    Ok(())
}

fn extract_active_scope(record: &Value) -> Result<(String, String, String, String), String> {
    let p = record
        .pointer("/runtime/release/project_ref")
        .and_then(Value::as_str)
        .ok_or_else(|| "APPLICATION_ACTIVE_INVALID".to_owned())?;
    let a = record
        .pointer("/runtime/release/application_id")
        .and_then(Value::as_str)
        .ok_or_else(|| "APPLICATION_ACTIVE_INVALID".to_owned())?;
    let e = record
        .pointer("/runtime/environmentId")
        .and_then(Value::as_str)
        .ok_or_else(|| "APPLICATION_ACTIVE_INVALID".to_owned())?;
    let act = record
        .pointer("/runtime/activationId")
        .and_then(Value::as_str)
        .ok_or_else(|| "APPLICATION_ACTIVE_INVALID".to_owned())?;
    Ok((p.to_owned(), a.to_owned(), e.to_owned(), act.to_owned()))
}

fn validate_active_record_value(
    val: &Value,
    expected_project: &str,
    expected_app: &str,
    expected_env: &str,
) -> Result<(), String> {
    let Some(obj) = val.as_object() else {
        return Err("APPLICATION_ACTIVE_INVALID".to_owned());
    };
    if obj.get("schema").and_then(Value::as_str) != Some("supacloud.application-active.v1") {
        return Err("APPLICATION_ACTIVE_INVALID".to_owned());
    }
    let Some(digest) = obj.get("configurationDigest").and_then(Value::as_str) else {
        return Err("APPLICATION_ACTIVE_INVALID".to_owned());
    };
    if !is_lower_hex_sha256(digest) {
        return Err("APPLICATION_ACTIVE_INVALID".to_owned());
    }
    if let Some(cid) = obj.get("configurationId") {
        if cid.as_str().is_none_or(|s| !is_uuid_v4(s)) {
            return Err("APPLICATION_ACTIVE_INVALID".to_owned());
        }
    }
    if let Some(pmid) = obj.get("promotionMutationId") {
        if pmid.as_str().is_none_or(|s| !is_uuid_v4(s)) {
            return Err("APPLICATION_ACTIVE_INVALID".to_owned());
        }
    }
    let (p, a, e, act) = extract_active_scope(val)?;
    if p != expected_project || a != expected_app || e != expected_env || !is_uuid_v4(&act) {
        return Err("APPLICATION_ACTIVE_INVALID".to_owned());
    }
    if let Some(dt_val) = val.pointer("/runtime/deliveryTiers") {
        let Some(dt_obj) = dt_val.as_object() else {
            return Err("APPLICATION_ACTIVE_INVALID".to_owned());
        };
        if dt_obj.is_empty() {
            return Err("APPLICATION_ACTIVE_INVALID".to_owned());
        }
        let declared_targets: Option<BTreeSet<&str>> = val
            .pointer("/runtime/release/targets")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|t| t.get("name").and_then(Value::as_str))
                    .collect()
            });
        for (target_name, tier_val) in dt_obj {
            if !is_valid_target_name(target_name)
                || tier_val
                    .as_str()
                    .and_then(ApplicationDeliveryTier::parse)
                    .is_none_or(|t| !t.is_derived_binary())
            {
                return Err("APPLICATION_ACTIVE_INVALID".to_owned());
            }
            if let Some(ref targets_set) = declared_targets {
                if !targets_set.contains(target_name.as_str()) {
                    return Err("APPLICATION_ACTIVE_INVALID".to_owned());
                }
            }
        }
    }
    Ok(())
}
