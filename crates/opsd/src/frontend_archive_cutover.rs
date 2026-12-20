//! Pure-Rust Offline Legacy ZIP -> `.tar.zst` Frontend Archive Cutover Planner & Preparer
//! (`supacloud-opsd frontend-archive-cutover`).
//!
//! Replaces legacy `packages/management-api/scripts/frontend-archive-cutover.ts`,
//! `packages/management-api/scripts/lib/frontend-archive-cutover.ts`, and
//! `packages/management-api/scripts/lib/frontend-cutover-file.ts`.

use crate::tar_zst::{
    assert_frontend_archive_path, build_deterministic_tar_zst_from_memory, is_lower_hex_sha256,
    FRONTEND_ARCHIVE_FORMAT, FRONTEND_ARCHIVE_MAX_BYTES, FRONTEND_ARCHIVE_MAX_FILES,
    FRONTEND_ARCHIVE_MAX_SOURCE_BYTES,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use flate2::read::DeflateDecoder;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

static PROJECT_REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,20}$").expect("project_ref regex"));
static DEPLOYMENT_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,128}$").expect("deployment_id regex"));
static MUTATION_ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        .expect("mutation_id regex")
});
static TIMESTAMP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$").expect("timestamp regex")
});

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn stable_stringify_value(val: &Value) -> String {
    match val {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(val).expect("primitive json")
        }
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(stable_stringify_value).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).expect("key json"),
                        stable_stringify_value(&map[k])
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

pub fn stable_sha256_value(val: &Value) -> String {
    sha256_hex(stable_stringify_value(val).as_bytes())
}

fn is_canonical_timestamp(candidate: &str) -> bool {
    TIMESTAMP_RE.is_match(candidate) && candidate.parse::<jiff::Timestamp>().is_ok()
}

fn assert_frontend_identity(project_ref: &str, deployment_id: &str) -> Result<(), String> {
    if !PROJECT_REF_RE.is_match(project_ref) || !DEPLOYMENT_ID_RE.is_match(deployment_id) {
        return Err("Invalid frontend project or deployment identity".to_owned());
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CutoverReleaseRecordV2 {
    pub schema: String,
    pub project_ref: String,
    pub deployment_id: String,
    pub release_id: String,
    pub sha256: String,
    pub tree_sha256: String,
    pub size_bytes: u64,
    pub file_count: usize,
    pub created_at: String,
    pub kind: String,
    pub archive_format: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LegacyReleaseRecordV1 {
    project_ref: String,
    deployment_id: String,
    release_id: String,
    sha256: String,
    tree_sha256: String,
    size_bytes: u64,
    file_count: usize,
    created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CutoverActiveReleaseRecord {
    pub schema: String,
    pub project_ref: String,
    pub deployment_id: String,
    pub release_id: String,
    pub sha256: String,
    pub tree_sha256: String,
    pub activation_id: String,
    pub activated_at: String,
    pub mutation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CutoverActivationCheckpoint {
    phase: String,
    deployment_id: String,
    release_id: String,
    expected_active_release_id: String,
    activation_id: String,
    expected_activation_id: String,
    activated_at: String,
    previous_authority: Option<CutoverActiveReleaseRecord>,
    previous_route: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CutoverMapping {
    pub old_release_id: String,
    pub release_id: String,
    pub tree_sha256: String,
    pub file_count: usize,
    pub size_bytes: u64,
    pub archive_format: String,
    pub release_metadata: CutoverReleaseRecordV2,
    pub archive_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendCutoverPlan {
    pub schema: String,
    pub project_ref: String,
    pub deployment_id: String,
    pub source_digest: String,
    pub plan_digest: String,
    pub current: CutoverActiveReleaseRecord,
    pub previous: Option<CutoverActiveReleaseRecord>,
    pub mappings: Vec<CutoverMapping>,
    pub activation_order: Vec<String>,
    pub cutover_completed: bool,
    pub live_routing_verified: bool,
    pub old_platform_recovery_verified: bool,
}

#[derive(Debug, Clone)]
pub struct CutoverInput {
    pub project_ref: String,
    pub deployment_id: String,
    pub source_directory: PathBuf,
}

fn parse_legacy_v1_record(val: &Value) -> Result<LegacyReleaseRecordV1, String> {
    let obj = val
        .as_object()
        .ok_or_else(|| "Invalid cutover evidence".to_owned())?;
    if obj.get("schema").and_then(Value::as_str) != Some("supacloud.frontend-release.v1")
        || obj.len() != 10
    {
        return Err("Cutover source requires exact v1 release metadata".to_owned());
    }
    let project_ref = obj
        .get("project_ref")
        .and_then(Value::as_str)
        .filter(|s| PROJECT_REF_RE.is_match(s))
        .ok_or_else(|| "Invalid frontend release metadata".to_owned())?;
    let deployment_id = obj
        .get("deployment_id")
        .and_then(Value::as_str)
        .filter(|s| DEPLOYMENT_ID_RE.is_match(s))
        .ok_or_else(|| "Invalid frontend release metadata".to_owned())?;
    let release_id = obj
        .get("release_id")
        .and_then(Value::as_str)
        .filter(|s| is_lower_hex_sha256(s))
        .ok_or_else(|| "Invalid frontend release metadata".to_owned())?;
    let sha256 = obj
        .get("sha256")
        .and_then(Value::as_str)
        .filter(|&s| s == release_id)
        .ok_or_else(|| "Invalid frontend release metadata".to_owned())?;
    let tree_sha256 = obj
        .get("tree_sha256")
        .and_then(Value::as_str)
        .filter(|s| is_lower_hex_sha256(s))
        .ok_or_else(|| "Invalid frontend release metadata".to_owned())?;
    let size_bytes = obj
        .get("size_bytes")
        .and_then(Value::as_u64)
        .filter(|&v| (1..=FRONTEND_ARCHIVE_MAX_BYTES).contains(&v))
        .ok_or_else(|| "Invalid frontend release metadata".to_owned())?;
    let file_count = obj
        .get("file_count")
        .and_then(Value::as_u64)
        .map(|v| v as usize)
        .filter(|&v| (1..=FRONTEND_ARCHIVE_MAX_FILES).contains(&v))
        .ok_or_else(|| "Invalid frontend release metadata".to_owned())?;
    let created_at = obj
        .get("created_at")
        .and_then(Value::as_str)
        .filter(|s| is_canonical_timestamp(s))
        .ok_or_else(|| "Invalid frontend release metadata".to_owned())?;
    if obj.get("kind").and_then(Value::as_str) != Some("prebuilt_static") {
        return Err("Invalid frontend release metadata".to_owned());
    }
    Ok(LegacyReleaseRecordV1 {
        project_ref: project_ref.to_owned(),
        deployment_id: deployment_id.to_owned(),
        release_id: release_id.to_owned(),
        sha256: sha256.to_owned(),
        tree_sha256: tree_sha256.to_owned(),
        size_bytes,
        file_count,
        created_at: created_at.to_owned(),
    })
}

fn parse_active_release_record(val: &Value) -> Result<CutoverActiveReleaseRecord, String> {
    let obj = val
        .as_object()
        .filter(|o| o.len() == 9)
        .ok_or_else(|| "Invalid active frontend release".to_owned())?;
    if obj.get("schema").and_then(Value::as_str) != Some("supacloud.frontend-active-release.v1") {
        return Err("Invalid active frontend release".to_owned());
    }
    let project_ref = obj
        .get("project_ref")
        .and_then(Value::as_str)
        .filter(|s| PROJECT_REF_RE.is_match(s))
        .ok_or_else(|| "Invalid active frontend release".to_owned())?;
    let deployment_id = obj
        .get("deployment_id")
        .and_then(Value::as_str)
        .filter(|s| DEPLOYMENT_ID_RE.is_match(s))
        .ok_or_else(|| "Invalid active frontend release".to_owned())?;
    let release_id = obj
        .get("release_id")
        .and_then(Value::as_str)
        .filter(|s| is_lower_hex_sha256(s))
        .ok_or_else(|| "Invalid active frontend release".to_owned())?;
    let sha256 = obj
        .get("sha256")
        .and_then(Value::as_str)
        .filter(|&s| s == release_id)
        .ok_or_else(|| "Invalid active frontend release".to_owned())?;
    let tree_sha256 = obj
        .get("tree_sha256")
        .and_then(Value::as_str)
        .filter(|s| is_lower_hex_sha256(s))
        .ok_or_else(|| "Invalid active frontend release".to_owned())?;
    let activation_id = obj
        .get("activation_id")
        .and_then(Value::as_str)
        .filter(|s| MUTATION_ID_RE.is_match(s))
        .ok_or_else(|| "Invalid active frontend release".to_owned())?;
    let activated_at = obj
        .get("activated_at")
        .and_then(Value::as_str)
        .filter(|s| is_canonical_timestamp(s))
        .ok_or_else(|| "Invalid active frontend release".to_owned())?;
    let mutation_id = obj
        .get("mutation_id")
        .and_then(Value::as_str)
        .filter(|&s| s == activation_id)
        .ok_or_else(|| "Invalid active frontend release".to_owned())?;
    Ok(CutoverActiveReleaseRecord {
        schema: "supacloud.frontend-active-release.v1".to_owned(),
        project_ref: project_ref.to_owned(),
        deployment_id: deployment_id.to_owned(),
        release_id: release_id.to_owned(),
        sha256: sha256.to_owned(),
        tree_sha256: tree_sha256.to_owned(),
        activation_id: activation_id.to_owned(),
        activated_at: activated_at.to_owned(),
        mutation_id: mutation_id.to_owned(),
    })
}

fn parse_activation_checkpoint(val: &Value) -> Result<Option<CutoverActivationCheckpoint>, String> {
    let Some(obj) = val.as_object() else {
        return Ok(None);
    };
    if obj.is_empty() {
        return Ok(None);
    }
    if obj.len() != 10
        || obj.get("schema").and_then(Value::as_str)
            != Some("supacloud.frontend-release-activation.v1")
    {
        return Err("Invalid activation checkpoint".to_owned());
    }
    let phase = obj
        .get("phase")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "prepared" | "authority_applied" | "route_applied"))
        .ok_or_else(|| "Invalid activation checkpoint".to_owned())?;
    let deployment_id = obj
        .get("deployment_id")
        .and_then(Value::as_str)
        .filter(|s| DEPLOYMENT_ID_RE.is_match(s))
        .ok_or_else(|| "Invalid activation checkpoint".to_owned())?;
    let release_id = obj
        .get("release_id")
        .and_then(Value::as_str)
        .filter(|s| is_lower_hex_sha256(s))
        .ok_or_else(|| "Invalid activation checkpoint".to_owned())?;
    let activation_id = obj
        .get("activation_id")
        .and_then(Value::as_str)
        .filter(|s| MUTATION_ID_RE.is_match(s))
        .ok_or_else(|| "Invalid activation checkpoint".to_owned())?;
    let activated_at = obj
        .get("activated_at")
        .and_then(Value::as_str)
        .filter(|s| is_canonical_timestamp(s))
        .ok_or_else(|| "Invalid activation checkpoint".to_owned())?;
    let previous_route = obj
        .get("previous_route")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "absent" | "legacy" | "release"))
        .ok_or_else(|| "Invalid activation checkpoint".to_owned())?;
    let exp_rel = obj
        .get("expected_active_release_id")
        .and_then(Value::as_str)
        .filter(|s| *s == "absent" || is_lower_hex_sha256(s))
        .ok_or_else(|| "Invalid activation checkpoint CAS".to_owned())?;
    let exp_act = obj
        .get("expected_activation_id")
        .and_then(Value::as_str)
        .filter(|s| *s == "absent" || MUTATION_ID_RE.is_match(s))
        .ok_or_else(|| "Invalid activation checkpoint CAS".to_owned())?;
    if (exp_rel == "absent") != (exp_act == "absent") {
        return Err("Invalid activation checkpoint CAS".to_owned());
    }
    let prev_val = obj
        .get("previous_authority")
        .ok_or_else(|| "Invalid activation checkpoint".to_owned())?;
    let previous_authority = if prev_val.is_null() {
        None
    } else {
        let parsed_prev = parse_active_release_record(prev_val)?;
        if parsed_prev.deployment_id != deployment_id {
            return Err("Invalid checkpoint previous authority".to_owned());
        }
        Some(parsed_prev)
    };

    Ok(Some(CutoverActivationCheckpoint {
        phase: phase.to_owned(),
        deployment_id: deployment_id.to_owned(),
        release_id: release_id.to_owned(),
        expected_active_release_id: exp_rel.to_owned(),
        activation_id: activation_id.to_owned(),
        expected_activation_id: exp_act.to_owned(),
        activated_at: activated_at.to_owned(),
        previous_authority,
        previous_route: previous_route.to_owned(),
    }))
}

fn read_u16_le(bytes: &[u8], offset: usize) -> Result<u16, String> {
    let slice = bytes
        .get(offset..offset + 2)
        .ok_or_else(|| "Malformed legacy ZIP header".to_owned())?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Result<u32, String> {
    let slice = bytes
        .get(offset..offset + 4)
        .ok_or_else(|| "Malformed legacy ZIP header".to_owned())?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// Pure-Rust `#![forbid(unsafe_code)]` offline legacy ZIP decoder (Stored 0 & Deflate 8).
pub fn decode_legacy_frontend_zip(bytes: &[u8]) -> Result<BTreeMap<String, Vec<u8>>, String> {
    if bytes.len() < 22 || (bytes.len() as u64) > FRONTEND_ARCHIVE_MAX_BYTES {
        return Err("Legacy ZIP exceeds archive limits".to_owned());
    }
    let min_eocd = bytes.len().saturating_sub(22 + 65_535);
    let mut eocd_pos = None;
    let mut idx = bytes.len() - 22;
    loop {
        if read_u32_le(bytes, idx)? == 0x0605_4b50 {
            let comment_len = usize::from(read_u16_le(bytes, idx + 20)?);
            if idx + 22 + comment_len == bytes.len() {
                eocd_pos = Some(idx);
                break;
            }
        }
        if idx <= min_eocd {
            break;
        }
        idx -= 1;
    }
    let eocd = eocd_pos.ok_or_else(|| "Invalid legacy ZIP End of Central Directory".to_owned())?;
    let disk_no = read_u16_le(bytes, eocd + 4)?;
    let cd_disk = read_u16_le(bytes, eocd + 6)?;
    let disk_entries = usize::from(read_u16_le(bytes, eocd + 8)?);
    let total_entries = usize::from(read_u16_le(bytes, eocd + 10)?);
    let cd_size = read_u32_le(bytes, eocd + 12)? as usize;
    let cd_offset = read_u32_le(bytes, eocd + 16)? as usize;

    if disk_no != 0 || cd_disk != 0 || disk_entries != total_entries {
        return Err("Multi-disk or ZIP64 legacy ZIP archives are unsupported".to_owned());
    }
    if total_entries > FRONTEND_ARCHIVE_MAX_FILES {
        return Err("Legacy ZIP exceeds entry limits".to_owned());
    }
    let cd_end = cd_offset
        .checked_add(cd_size)
        .filter(|&end| end <= eocd)
        .ok_or_else(|| "Invalid legacy ZIP central directory bounds".to_owned())?;

    let mut files = BTreeMap::new();
    let mut seen_paths = BTreeSet::new();
    let mut total_uncomp: u64 = 0;
    let mut cursor = cd_offset;

    for _ in 0..total_entries {
        if cursor + 46 > cd_end || read_u32_le(bytes, cursor)? != 0x0201_4b50 {
            return Err("Invalid legacy ZIP central directory record".to_owned());
        }
        let flags = read_u16_le(bytes, cursor + 8)?;
        let method = read_u16_le(bytes, cursor + 10)?;
        let expected_crc = read_u32_le(bytes, cursor + 16)?;
        let comp_size = read_u32_le(bytes, cursor + 20)? as usize;
        let uncomp_size = read_u32_le(bytes, cursor + 24)? as usize;
        let name_len = usize::from(read_u16_le(bytes, cursor + 28)?);
        let extra_len = usize::from(read_u16_le(bytes, cursor + 30)?);
        let comment_len = usize::from(read_u16_le(bytes, cursor + 32)?);
        let ext_attr = read_u32_le(bytes, cursor + 38)?;
        let local_offset = read_u32_le(bytes, cursor + 42)? as usize;

        let rec_end = cursor
            .checked_add(46 + name_len + extra_len + comment_len)
            .filter(|&e| e <= cd_end)
            .ok_or_else(|| "Truncated legacy ZIP central directory record".to_owned())?;
        let raw_name = std::str::from_utf8(&bytes[cursor + 46..cursor + 46 + name_len])
            .map_err(|_| "Legacy ZIP entry filename is not valid UTF-8".to_owned())?;
        cursor = rec_end;

        let is_dir = raw_name.ends_with('/');
        let path = if is_dir {
            &raw_name[..raw_name.len() - 1]
        } else {
            raw_name
        };
        assert_frontend_archive_path(path)?;

        let file_type = (ext_attr >> 16) & 0o170000;
        let expected_mode_type = if is_dir { 0o040000 } else { 0o100000 };
        if (flags & 0x0001) != 0
            || !matches!(method, 0 | 8)
            || (file_type != 0 && file_type != expected_mode_type)
            || !seen_paths.insert(path.to_owned())
            || (is_dir && uncomp_size != 0)
        {
            return Err("Legacy ZIP contains unsupported entries".to_owned());
        }
        if is_dir {
            continue;
        }
        total_uncomp = total_uncomp
            .checked_add(uncomp_size as u64)
            .filter(|&t| t <= FRONTEND_ARCHIVE_MAX_SOURCE_BYTES)
            .ok_or_else(|| "Legacy ZIP exceeds source limits".to_owned())?;

        if local_offset + 30 > cd_offset || read_u32_le(bytes, local_offset)? != 0x0403_4b50 {
            return Err("Invalid legacy ZIP local file header".to_owned());
        }
        let local_name_len = usize::from(read_u16_le(bytes, local_offset + 26)?);
        let local_extra_len = usize::from(read_u16_le(bytes, local_offset + 28)?);
        let data_start = local_offset
            .checked_add(30 + local_name_len + local_extra_len)
            .ok_or_else(|| "Legacy ZIP local header overflow".to_owned())?;
        let data_end = data_start
            .checked_add(comp_size)
            .filter(|&e| e <= cd_offset)
            .ok_or_else(|| "Legacy ZIP compressed entry out of bounds".to_owned())?;
        let comp_slice = &bytes[data_start..data_end];

        let content = if method == 0 {
            if comp_size != uncomp_size {
                return Err("Legacy ZIP stored entry size mismatch".to_owned());
            }
            comp_slice.to_vec()
        } else {
            let decoder = DeflateDecoder::new(comp_slice);
            let max_read = (uncomp_size as u64).saturating_add(1);
            let mut bounded = decoder.take(max_read);
            let mut out = Vec::with_capacity(uncomp_size.min(1024 * 1024));
            bounded
                .read_to_end(&mut out)
                .map_err(|_| "Legacy ZIP deflate stream corrupted".to_owned())?;
            if out.len() > uncomp_size {
                return Err("Legacy ZIP entry exceeds declared size".to_owned());
            }
            if out.len() != uncomp_size {
                return Err("Legacy ZIP entry is truncated".to_owned());
            }
            out
        };

        if crc32fast::hash(&content) != expected_crc {
            return Err("Legacy ZIP CRC mismatch".to_owned());
        }
        files.insert(path.to_owned(), content);
    }

    if cursor != cd_end {
        return Err("Legacy ZIP central directory trailing bytes".to_owned());
    }
    if !files.contains_key("index.html") {
        return Err("Legacy ZIP requires index.html".to_owned());
    }
    Ok(files)
}

fn compute_tree_digest(files: &BTreeMap<String, Vec<u8>>) -> Result<String, String> {
    let mut hasher = Sha256::new();
    for (path, bytes) in files {
        let name_bytes = path.as_bytes();
        let name_len = u32::try_from(name_bytes.len())
            .map_err(|_| "Frontend path exceeds u32 length".to_owned())?;
        hasher.update(name_len.to_be_bytes());
        hasher.update((bytes.len() as u64).to_be_bytes());
        hasher.update(name_bytes);
        hasher.update(Sha256::digest(bytes));
    }
    Ok(hex::encode(hasher.finalize()))
}

#[derive(Debug, Clone)]
struct DirEntrySnapshot {
    name: String,
    is_dir: bool,
    is_file: bool,
}

struct SnapshotReader {
    root: PathBuf,
    observations: BTreeMap<String, String>,
}

impl SnapshotReader {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            observations: BTreeMap::new(),
        }
    }

    fn bytes(&mut self, rel_path: &str, maximum: u64) -> Result<Vec<u8>, String> {
        let absolute = self.root.join(rel_path);
        let parent = absolute
            .parent()
            .ok_or_else(|| "Snapshot path is not bound".to_owned())?;
        let real_parent =
            fs::canonicalize(parent).map_err(|_| "Snapshot path is not bound".to_owned())?;
        if real_parent != parent {
            return Err("Snapshot path is not bound".to_owned());
        }
        #[cfg(unix)]
        let mut file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&absolute)
            .map_err(|_| "Snapshot path is not a direct regular file".to_owned())?;
        #[cfg(not(unix))]
        let mut file = OpenOptions::new()
            .read(true)
            .open(&absolute)
            .map_err(|_| "Snapshot path is not a direct regular file".to_owned())?;

        let before = file.metadata().map_err(|e| e.to_string())?;
        if !before.is_file() || before.len() > maximum {
            return Err("Snapshot file exceeds limits".to_owned());
        }
        let expected_len = before.len() as usize;
        let mut buf = vec![0u8; expected_len];
        let mut offset = 0usize;
        while offset < expected_len {
            let n = file
                .read(&mut buf[offset..])
                .map_err(|e| format!("Snapshot file read failed: {e}"))?;
            if n == 0 {
                return Err("Snapshot file changed".to_owned());
            }
            offset += n;
        }
        let mut extra = [0u8; 1];
        if file.read(&mut extra).map_err(|e| e.to_string())? > 0 {
            return Err("Snapshot file changed".to_owned());
        }
        let after = file.metadata().map_err(|e| e.to_string())?;
        #[cfg(unix)]
        let same_stat = before.dev() == after.dev()
            && before.ino() == after.ino()
            && before.len() == after.len()
            && before.mtime() == after.mtime()
            && before.mtime_nsec() == after.mtime_nsec()
            && before.ctime() == after.ctime()
            && before.ctime_nsec() == after.ctime_nsec();
        #[cfg(not(unix))]
        let same_stat = before.len() == after.len();
        if !same_stat {
            return Err("Snapshot file changed".to_owned());
        }
        self.observations
            .insert(format!("file:{rel_path}"), sha256_hex(&buf));
        Ok(buf)
    }

    fn json(&mut self, rel_path: &str) -> Result<Value, String> {
        let raw = self.bytes(rel_path, 8 * 1024 * 1024)?;
        serde_json::from_slice(&raw).map_err(|_| "Invalid cutover JSON document".to_owned())
    }

    fn entries(&mut self, rel_path: &str) -> Result<Vec<DirEntrySnapshot>, String> {
        let absolute = if rel_path == "." {
            self.root.clone()
        } else {
            self.root.join(rel_path)
        };
        let meta = fs::symlink_metadata(&absolute)
            .map_err(|_| "Snapshot contains an unsafe directory".to_owned())?;
        let real = fs::canonicalize(&absolute)
            .map_err(|_| "Snapshot contains an unsafe directory".to_owned())?;
        if !meta.is_dir() || meta.file_type().is_symlink() || real != absolute {
            return Err("Snapshot contains an unsafe directory".to_owned());
        }
        let rd = fs::read_dir(&absolute).map_err(|e| e.to_string())?;
        let mut list = Vec::new();
        for entry in rd {
            let entry = entry.map_err(|e| e.to_string())?;
            let ft = entry.file_type().map_err(|e| e.to_string())?;
            let is_symlink = ft.is_symlink();
            list.push(DirEntrySnapshot {
                name: entry.file_name().to_string_lossy().into_owned(),
                is_dir: !is_symlink && ft.is_dir(),
                is_file: !is_symlink && ft.is_file(),
            });
            if list.len() > FRONTEND_ARCHIVE_MAX_FILES {
                return Err("Snapshot directory exceeds entry limits".to_owned());
            }
        }
        list.sort_by(|a, b| a.name.cmp(&b.name));
        let summary_json = Value::Array(
            list.iter()
                .map(|item| {
                    let kind = if item.is_dir {
                        "directory"
                    } else if item.is_file {
                        "file"
                    } else {
                        "unsafe"
                    };
                    json!({ "name": item.name, "kind": kind })
                })
                .collect(),
        );
        self.observations.insert(
            format!("directory:{rel_path}"),
            stable_sha256_value(&summary_json),
        );
        Ok(list)
    }

    fn verify_unchanged(&mut self) -> Result<(), String> {
        let expected = self.observations.clone();
        for key in expected.keys() {
            let (_, path) = key
                .split_once(':')
                .ok_or_else(|| "Invalid observation key".to_owned())?;
            if key.starts_with("directory:") {
                self.entries(path)?;
            } else {
                self.bytes(path, FRONTEND_ARCHIVE_MAX_SOURCE_BYTES)?;
            }
        }
        if self.observations != expected {
            return Err("Snapshot changed during preparation".to_owned());
        }
        Ok(())
    }

    fn source_digest(&self) -> String {
        let pairs: Vec<Value> = self
            .observations
            .iter()
            .map(|(k, v)| json!([k, v]))
            .collect();
        stable_sha256_value(&Value::Array(pairs))
    }
}

fn verify_tree(
    reader: &mut SnapshotReader,
    base_rel: &str,
    files: &BTreeMap<String, Vec<u8>>,
) -> Result<(), String> {
    let mut found = BTreeSet::new();
    fn walk(
        reader: &mut SnapshotReader,
        base_rel: &str,
        cur_rel: &str,
        files: &BTreeMap<String, Vec<u8>>,
        found: &mut BTreeSet<String>,
    ) -> Result<(), String> {
        for entry in reader.entries(cur_rel)? {
            let child_rel = format!("{cur_rel}/{}", entry.name);
            if entry.is_dir {
                walk(reader, base_rel, &child_rel, files, found)?;
            } else if entry.is_file {
                let rel_in_build = child_rel
                    .strip_prefix(&format!("{base_rel}/"))
                    .unwrap_or(&child_rel);
                let Some(expected) = files.get(rel_in_build) else {
                    return Err("Legacy ZIP content does not match the retained tree".to_owned());
                };
                if found.len() >= FRONTEND_ARCHIVE_MAX_FILES {
                    return Err("Legacy ZIP content does not match the retained tree".to_owned());
                }
                let actual = reader.bytes(&child_rel, expected.len() as u64)?;
                if &actual != expected {
                    return Err("Legacy ZIP content does not match the retained tree".to_owned());
                }
                found.insert(rel_in_build.to_owned());
            } else {
                return Err("Snapshot tree contains non-regular entries".to_owned());
            }
        }
        Ok(())
    }

    walk(reader, base_rel, base_rel, files, &mut found)?;
    if found.len() != files.len() {
        return Err("Legacy ZIP content does not match the retained tree".to_owned());
    }
    Ok(())
}

fn verify_successful_checkpoint(
    project_ref: &str,
    deployment_id: &str,
    authority: &CutoverActiveReleaseRecord,
    mutations: &[serde_json::Map<String, Value>],
) -> Result<CutoverActivationCheckpoint, String> {
    let state = mutations
        .iter()
        .find(|m| m.get("mutationId").and_then(Value::as_str) == Some(&authority.mutation_id))
        .ok_or_else(|| "Successful legacy activation cannot be verified".to_owned())?;
    let ck_val = state
        .get("checkpoint")
        .ok_or_else(|| "Successful legacy activation cannot be verified".to_owned())?;
    let checkpoint = parse_activation_checkpoint(ck_val)
        .map_err(|_| "Successful legacy activation cannot be verified".to_owned())?
        .ok_or_else(|| "Successful legacy activation cannot be verified".to_owned())?;

    let expected_resource_key = format!(
        "v1/frontend_release/{}",
        URL_SAFE_NO_PAD.encode(deployment_id.as_bytes())
    );
    let expected_fp = stable_sha256_value(&json!({
        "project_ref": project_ref,
        "deployment_id": deployment_id,
        "release_id": authority.release_id,
        "expected_active_release_id": checkpoint.expected_active_release_id,
        "activation_id": authority.mutation_id,
        "expected_activation_id": checkpoint.expected_activation_id,
    }));
    let expected_receipt = stable_stringify_value(&json!({
        "project_ref": project_ref,
        "deployment_id": deployment_id,
        "active_release_id": authority.release_id,
        "release_id": authority.release_id,
        "sha256": authority.sha256,
        "tree_sha256": authority.tree_sha256,
        "activation_id": authority.activation_id,
    }));
    let actual_receipt = state
        .get("receipt")
        .map(stable_stringify_value)
        .unwrap_or_default();

    let _ = &checkpoint.previous_route;
    if state.get("projectRef").and_then(Value::as_str) != Some(project_ref)
        || state.get("operation").and_then(Value::as_str) != Some("frontend.release.activate")
        || state.get("resourceKey").and_then(Value::as_str) != Some(expected_resource_key.as_str())
        || state.get("status").and_then(Value::as_str) != Some("succeeded")
        || state.get("responseStatus").and_then(Value::as_u64) != Some(200)
        || checkpoint.phase != "route_applied"
        || checkpoint
            .previous_authority
            .as_ref()
            .is_some_and(|p| p.activation_id == authority.activation_id)
        || checkpoint.activation_id != authority.activation_id
        || checkpoint.release_id != authority.release_id
        || checkpoint.deployment_id != deployment_id
        || checkpoint.activated_at != authority.activated_at
        || authority.project_ref != project_ref
        || authority.deployment_id != deployment_id
        || state.get("requestFingerprint").and_then(Value::as_str) != Some(expected_fp.as_str())
        || actual_receipt != expected_receipt
    {
        return Err("Successful legacy activation cannot be verified".to_owned());
    }
    Ok(checkpoint)
}

fn absolutize(path: &Path) -> Result<PathBuf, String> {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(path)
    };
    let mut out = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::RootDir => out.push("/"),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(s) => out.push(s),
            Component::Prefix(p) => out.push(p.as_os_str()),
        }
    }
    Ok(out)
}

fn inspect_cutover<F>(
    input: &CutoverInput,
    mut on_archive: Option<F>,
) -> Result<(FrontendCutoverPlan, SnapshotReader), String>
where
    F: FnMut(&CutoverMapping, &[u8]) -> Result<(), String>,
{
    assert_frontend_identity(&input.project_ref, &input.deployment_id)?;
    let root = absolutize(&input.source_directory)?;
    let root_meta = fs::symlink_metadata(&root)
        .map_err(|_| "Cutover source is not a bound directory".to_owned())?;
    let real_root = fs::canonicalize(&root)
        .map_err(|_| "Cutover source is not a bound directory".to_owned())?;
    if !root_meta.is_dir() || root_meta.file_type().is_symlink() || real_root != root {
        return Err("Cutover source is not a bound directory".to_owned());
    }

    let mut reader = SnapshotReader::new(root);
    reader.entries(".")?;
    let deployment_val = reader.json("deployment.json")?;
    let deployment = deployment_val
        .as_object()
        .ok_or_else(|| "Invalid cutover evidence".to_owned())?;
    if deployment.get("project_ref").and_then(Value::as_str) != Some(&input.project_ref)
        || deployment.get("id").and_then(Value::as_str) != Some(&input.deployment_id)
    {
        return Err("Snapshot deployment scope mismatch".to_owned());
    }

    let current = parse_active_release_record(&reader.json("active-release.json")?)?;
    let raw_mutations_val = reader.json("project-mutations.json")?;
    let raw_mutations = raw_mutations_val
        .as_array()
        .ok_or_else(|| "Snapshot mutation export is invalid".to_owned())?;
    let mut mutations = Vec::with_capacity(raw_mutations.len());
    let mut seen_ids = BTreeSet::new();
    for item in raw_mutations {
        let obj = item
            .as_object()
            .ok_or_else(|| "Invalid cutover evidence".to_owned())?;
        let key = format!(
            "{}:{}",
            obj.get("projectRef")
                .and_then(Value::as_str)
                .unwrap_or("undefined"),
            obj.get("mutationId")
                .and_then(Value::as_str)
                .unwrap_or("undefined")
        );
        if !seen_ids.insert(key) {
            return Err("Snapshot mutation export contains duplicate identities".to_owned());
        }
        mutations.push(obj.clone());
    }

    let expected_res_key = format!(
        "v1/frontend_release/{}",
        URL_SAFE_NO_PAD.encode(input.deployment_id.as_bytes())
    );
    for state in &mutations {
        let ck_obj = state
            .get("checkpoint")
            .and_then(Value::as_object)
            .ok_or_else(|| "Invalid cutover evidence".to_owned())?;
        let matches_dep = ck_obj.get("deployment_id").and_then(Value::as_str)
            == Some(&input.deployment_id)
            || state.get("resourceKey").and_then(Value::as_str) == Some(expected_res_key.as_str());
        if state.get("projectRef").and_then(Value::as_str) == Some(&input.project_ref)
            && state.get("operation").and_then(Value::as_str) == Some("frontend.release.activate")
            && matches_dep
            && !matches!(
                state.get("status").and_then(Value::as_str),
                Some("succeeded" | "failed_terminal")
            )
        {
            return Err("Legacy activation remains unresolved".to_owned());
        }
    }

    let previous = verify_successful_checkpoint(
        &input.project_ref,
        &input.deployment_id,
        &current,
        &mutations,
    )?
    .previous_authority;
    if let Some(ref prev) = previous {
        verify_successful_checkpoint(&input.project_ref, &input.deployment_id, prev, &mutations)?;
    }

    let mut mappings = Vec::new();
    let mut records = BTreeMap::new();
    for entry in reader.entries("releases")? {
        if entry.name == ".staging" && entry.is_dir {
            if !reader.entries("releases/.staging")?.is_empty() {
                return Err("Legacy staging is not quiescent".to_owned());
            }
            continue;
        }
        if !entry.is_dir || !is_lower_hex_sha256(&entry.name) {
            return Err("Invalid legacy inventory".to_owned());
        }
        let rel_dir = format!("releases/{}", entry.name);
        let metadata = parse_legacy_v1_record(&reader.json(&format!("{rel_dir}/release.json"))?)?;
        if metadata.project_ref != input.project_ref
            || metadata.deployment_id != input.deployment_id
            || metadata.release_id != entry.name
        {
            return Err("Legacy release scope mismatch".to_owned());
        }
        let zip_bytes = reader.bytes(
            &format!("{rel_dir}/archive.zip"),
            FRONTEND_ARCHIVE_MAX_BYTES,
        )?;
        if metadata.size_bytes != zip_bytes.len() as u64
            || metadata.sha256 != sha256_hex(&zip_bytes)
        {
            return Err("Legacy ZIP digest mismatch".to_owned());
        }
        let files = decode_legacy_frontend_zip(&zip_bytes)?;
        if files.len() != metadata.file_count
            || compute_tree_digest(&files)? != metadata.tree_sha256
        {
            return Err("Legacy release tree digest mismatch".to_owned());
        }
        verify_tree(&mut reader, &format!("{rel_dir}/build"), &files)?;
        let candidate = build_deterministic_tar_zst_from_memory(&files)?;
        let new_release_id = sha256_hex(&candidate);
        let mapping = CutoverMapping {
            old_release_id: entry.name.clone(),
            release_id: new_release_id.clone(),
            tree_sha256: metadata.tree_sha256.clone(),
            file_count: files.len(),
            size_bytes: candidate.len() as u64,
            archive_format: FRONTEND_ARCHIVE_FORMAT.to_owned(),
            release_metadata: CutoverReleaseRecordV2 {
                schema: "supacloud.frontend-release.v2".to_owned(),
                project_ref: input.project_ref.clone(),
                deployment_id: input.deployment_id.clone(),
                release_id: new_release_id.clone(),
                sha256: new_release_id.clone(),
                tree_sha256: metadata.tree_sha256.clone(),
                size_bytes: candidate.len() as u64,
                file_count: files.len(),
                created_at: metadata.created_at.clone(),
                kind: "prebuilt_static".to_owned(),
                archive_format: FRONTEND_ARCHIVE_FORMAT.to_owned(),
            },
            archive_path: format!("archives/{new_release_id}.tar.zst"),
        };
        if let Some(ref mut cb) = on_archive {
            cb(&mapping, &candidate)?;
        }
        records.insert(entry.name, metadata);
        mappings.push(mapping);
    }

    for auth in [Some(&current), previous.as_ref()].into_iter().flatten() {
        let Some(rel) = records.get(&auth.release_id) else {
            return Err("Legacy authority does not match the retained inventory".to_owned());
        };
        if rel.sha256 != auth.sha256 || rel.tree_sha256 != auth.tree_sha256 {
            return Err("Legacy authority does not match the retained inventory".to_owned());
        }
    }

    let mut canonical_candidates: BTreeMap<String, CutoverReleaseRecordV2> = BTreeMap::new();
    for m in &mappings {
        match canonical_candidates.get(&m.release_id) {
            Some(existing) if existing.created_at <= m.release_metadata.created_at => {}
            _ => {
                canonical_candidates.insert(m.release_id.clone(), m.release_metadata.clone());
            }
        }
    }
    for m in &mut mappings {
        if let Some(canon) = canonical_candidates.get(&m.release_id) {
            m.release_metadata = canon.clone();
        }
    }

    reader.verify_unchanged()?;
    let source_digest = reader.source_digest();
    let mut activation_order = Vec::new();
    for auth in [previous.as_ref(), Some(&current)].into_iter().flatten() {
        let mapped = mappings
            .iter()
            .find(|m| m.old_release_id == auth.release_id)
            .ok_or_else(|| "Legacy authority does not match the retained inventory".to_owned())?;
        activation_order.push(mapped.release_id.clone());
    }

    let content = json!({
        "schema": "supacloud.frontend-cutover-plan.v1",
        "project_ref": input.project_ref,
        "deployment_id": input.deployment_id,
        "source_digest": source_digest,
        "current": current,
        "previous": previous,
        "mappings": mappings,
        "activation_order": activation_order,
        "cutover_completed": false,
        "live_routing_verified": false,
        "old_platform_recovery_verified": false,
    });
    let plan_digest = stable_sha256_value(&content);

    let plan = FrontendCutoverPlan {
        schema: "supacloud.frontend-cutover-plan.v1".to_owned(),
        project_ref: input.project_ref.clone(),
        deployment_id: input.deployment_id.clone(),
        source_digest,
        plan_digest,
        current,
        previous,
        mappings,
        activation_order,
        cutover_completed: false,
        live_routing_verified: false,
        old_platform_recovery_verified: false,
    };
    Ok((plan, reader))
}

pub fn plan_frontend_archive_cutover(input: &CutoverInput) -> Result<FrontendCutoverPlan, String> {
    let (plan, _) =
        inspect_cutover::<fn(&CutoverMapping, &[u8]) -> Result<(), String>>(input, None)?;
    Ok(plan)
}

pub fn prepare_frontend_archive_cutover(
    input: &CutoverInput,
    approved_digest: &str,
    output_directory: &Path,
) -> Result<FrontendCutoverPlan, String> {
    let plan = plan_frontend_archive_cutover(input)?;
    if approved_digest != plan.plan_digest {
        return Err("Approved cutover plan digest mismatch".to_owned());
    }
    let source = absolutize(&input.source_directory)?;
    let output = absolutize(output_directory)?;
    if source == output || output.starts_with(&source) || source.starts_with(&output) {
        return Err("Cutover output must be separate from its source".to_owned());
    }
    let output_parent = output
        .parent()
        .ok_or_else(|| "Cutover output parent is not bound".to_owned())?;
    let real_parent = fs::canonicalize(output_parent)
        .map_err(|_| "Cutover output parent is not bound".to_owned())?;
    if real_parent != output_parent {
        return Err("Cutover output parent is not bound".to_owned());
    }
    let parent_meta = fs::symlink_metadata(output_parent)
        .map_err(|_| "Cutover output requires a trusted private parent".to_owned())?;
    #[cfg(unix)]
    {
        let euid = rustix::process::geteuid().as_raw();
        if !parent_meta.is_dir()
            || (parent_meta.mode() & 0o022) != 0
            || (parent_meta.uid() != 0 && parent_meta.uid() != euid)
        {
            return Err("Cutover output requires a trusted private parent".to_owned());
        }
        DirBuilder::new()
            .mode(0o700)
            .create(&output)
            .map_err(|e| format!("Failed to create exclusive cutover output directory: {e}"))?;
        DirBuilder::new()
            .mode(0o700)
            .create(output.join("archives"))
            .map_err(|e| format!("Failed to create cutover archives directory: {e}"))?;
    }
    #[cfg(not(unix))]
    {
        let _ = parent_meta;
        fs::create_dir(&output).map_err(|e| e.to_string())?;
        fs::create_dir(output.join("archives")).map_err(|e| e.to_string())?;
    }

    let (prepared_plan, mut prepared_reader) = inspect_cutover(
        input,
        Some(
            |mapping: &CutoverMapping, bytes: &[u8]| -> Result<(), String> {
                let dest = output.join(&mapping.archive_path);
                fs::write(&dest, bytes).map_err(|e| e.to_string())?;
                let readback = fs::read(&dest).map_err(|e| e.to_string())?;
                if sha256_hex(&readback) != mapping.release_id {
                    return Err("Cutover archive readback mismatch".to_owned());
                }
                Ok(())
            },
        ),
    )?;

    if prepared_plan.plan_digest != approved_digest {
        return Err("Snapshot changed after plan approval".to_owned());
    }

    let mut written = BTreeSet::new();
    for mapping in &prepared_plan.mappings {
        if !written.insert(mapping.release_id.clone()) {
            continue;
        }
        let rel_dir = output.join("releases").join(&mapping.release_id);
        fs::create_dir_all(&rel_dir).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            fs::set_permissions(&rel_dir, fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
        }
        fs::write(
            rel_dir.join("release.json"),
            format!(
                "{}\n",
                serde_json::to_string_pretty(&mapping.release_metadata).unwrap()
            ),
        )
        .map_err(|e| e.to_string())?;
    }
    prepared_reader.verify_unchanged()?;
    fs::write(
        output.join("cutover-plan.json"),
        format!(
            "{}\n",
            serde_json::to_string_pretty(&prepared_plan).unwrap()
        ),
    )
    .map_err(|e| e.to_string())?;
    Ok(prepared_plan)
}

pub fn run_frontend_archive_cutover_cli(args: &[String]) -> Result<(), String> {
    let mut seen = BTreeSet::new();
    let mut source: Option<String> = None;
    let mut project_ref: Option<String> = None;
    let mut deployment_id: Option<String> = None;
    let mut output: Option<String> = None;
    let mut plan_digest: Option<String> = None;
    let mut prepare = false;
    let mut help = false;

    let mut idx = 0usize;
    while idx < args.len() {
        let raw = &args[idx];
        let Some(name_and_eq) = raw.strip_prefix("--") else {
            return Err(format!("Unexpected positional argument '{raw}'"));
        };
        let (opt_name, inline_val) = match name_and_eq.split_once('=') {
            Some((k, v)) => (k, Some(v.to_owned())),
            None => (name_and_eq, None),
        };
        if !seen.insert(opt_name.to_owned()) {
            return Err(format!("Duplicate option --{opt_name}"));
        }
        match opt_name {
            "prepare" => {
                if inline_val.is_some() {
                    return Err("--prepare does not accept a value".to_owned());
                }
                prepare = true;
                idx += 1;
            }
            "help" => {
                if inline_val.is_some() {
                    return Err("--help does not accept a value".to_owned());
                }
                help = true;
                idx += 1;
            }
            "source" | "project-ref" | "deployment-id" | "output" | "plan-digest" => {
                let val = if let Some(v) = inline_val {
                    idx += 1;
                    v
                } else {
                    let next = args
                        .get(idx + 1)
                        .filter(|s| !s.starts_with("--"))
                        .ok_or_else(|| format!("--{opt_name} is required"))?
                        .clone();
                    idx += 2;
                    next
                };
                match opt_name {
                    "source" => source = Some(val),
                    "project-ref" => project_ref = Some(val),
                    "deployment-id" => deployment_id = Some(val),
                    "output" => output = Some(val),
                    "plan-digest" => plan_digest = Some(val),
                    _ => unreachable!(),
                }
            }
            other => {
                return Err(format!("Unknown option '--{other}'"));
            }
        }
    }

    if help {
        println!(
            "frontend-archive-cutover --source <frozen-copy> --project-ref <ref> --deployment-id <id>\n  --prepare --plan-digest <reviewed-sha256> --output <new-private-directory>"
        );
        return Ok(());
    }

    let req = |opt: Option<String>, name: &str| -> Result<String, String> {
        opt.filter(|s| !s.trim().is_empty())
            .ok_or_else(|| format!("--{name} is required"))
    };
    let input = CutoverInput {
        source_directory: PathBuf::from(req(source, "source")?),
        project_ref: req(project_ref, "project-ref")?,
        deployment_id: req(deployment_id, "deployment-id")?,
    };
    if !prepare && (output.is_some() || plan_digest.is_some()) {
        return Err("--output and --plan-digest require --prepare".to_owned());
    }
    let result = if prepare {
        let out_dir = PathBuf::from(req(output, "output")?);
        let digest = req(plan_digest, "plan-digest")?;
        prepare_frontend_archive_cutover(&input, &digest, &out_dir)?
    } else {
        plan_frontend_archive_cutover(&input)?
    };
    println!("{}", serde_json::to_string_pretty(&result).unwrap());
    Ok(())
}
