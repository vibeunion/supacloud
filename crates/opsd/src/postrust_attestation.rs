//! Immutable Postrust generation store and 4D runtime process attestation.
//!
//! Replaces `packages/management-api/src/services/{postrust-generation,postrust-runtime-attestation}.ts`
//! using 100% safe `#![forbid(unsafe_code)]` Rust.

use crate::mutation_store::BoxFuture;
use crate::privileged_helpers::fsync_directory;
use crate::process_identity::{
    parse_linux_runtime_id, parse_systemd_main_pid, probe_postrust_process_identity_live,
    PostrustProcessIdentity, PostrustRuntimeIdentity,
};
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, UNIX_EPOCH};
use tokio::process::Command;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

const POSTRUST_CONFIG_REVISION_DOMAIN: &str = "postgrest-config";
const INTERIM_POSTRUST_CONFIG_REVISION_DOMAIN: &str = "postrust-config";
const POSTRUST_RUNTIME_SPEC_DOMAIN: &str = "postrust-runtime-spec";
const MANAGED_POSTRUST_CONFIG_PREFIX: &str = "# Managed by SupaCloud Management API.";
const BINARY_HASH_CACHE_LIMIT: usize = 16;

static PROJECT_REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9-]{1,64}$").expect("project ref regex"));
static GENERATION_TARGET_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([a-z0-9-]{1,64})_postrust\.d/([a-f0-9]{64})\.conf$")
        .expect("generation target regex")
});
static SHA256_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-f0-9]{64}$").expect("sha256 regex"));
static INVOCATION_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-f0-9]{32}$").expect("invocation id regex"));
static MONOTONIC_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d+$").expect("monotonic regex"));
static BINARY_SHA256_CACHE: LazyLock<Mutex<BTreeMap<String, String>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

pub fn canonical_postrust_config(content: &str) -> String {
    let trimmed = content.trim_end_matches('\n');
    format!("{trimmed}\n")
}

fn attested_revision(secret_key: &[u8], domain: &str, project_ref: &str, payload: &str) -> String {
    let mut mac = HmacSha256::new_from_slice(secret_key).expect("HMAC accepts any key size");
    mac.update(format!("supacloud:{domain}:v1\0").as_bytes());
    mac.update(project_ref.as_bytes());
    mac.update(b"\0");
    mac.update(payload.as_bytes());
    let hex_digest = hex::encode(mac.finalize().into_bytes());
    format!("hmac-sha256:{hex_digest}")
}

pub fn postrust_config_revision(secret_key: &[u8], project_ref: &str, content: &str) -> String {
    attested_revision(
        secret_key,
        POSTRUST_CONFIG_REVISION_DOMAIN,
        project_ref,
        &canonical_postrust_config(content),
    )
}

pub fn interim_postrust_config_revision(
    secret_key: &[u8],
    project_ref: &str,
    content: &str,
) -> String {
    attested_revision(
        secret_key,
        INTERIM_POSTRUST_CONFIG_REVISION_DOMAIN,
        project_ref,
        &canonical_postrust_config(content),
    )
}

pub fn postrust_runtime_spec_revision(
    secret_key: &[u8],
    project_ref: &str,
    config_revision: &str,
    unit_template_sha256: &str,
    launcher_sha256: &str,
    binary_sha256: &str,
) -> Result<String, String> {
    let _ = revision_hex(config_revision)?;
    for (label, digest) in [
        ("unitTemplateSha256", unit_template_sha256),
        ("launcherSha256", launcher_sha256),
        ("binarySha256", binary_sha256),
    ] {
        if !SHA256_RE.is_match(digest) {
            return Err(format!("Invalid Postrust {label} in runtime spec"));
        }
    }
    let canonical = serde_json::to_string(&[
        ["binary_sha256", binary_sha256],
        ["config_revision", config_revision],
        ["launcher_sha256", launcher_sha256],
        ["unit_template_sha256", unit_template_sha256],
    ])
    .map_err(|e| e.to_string())?;
    Ok(attested_revision(
        secret_key,
        POSTRUST_RUNTIME_SPEC_DOMAIN,
        project_ref,
        &canonical,
    ))
}

pub fn revision_hex(revision: &str) -> Result<&str, String> {
    let Some(hex_part) = revision.strip_prefix("hmac-sha256:") else {
        return Err("Invalid attested revision".to_owned());
    };
    if !SHA256_RE.is_match(hex_part) {
        return Err("Invalid attested revision".to_owned());
    }
    Ok(hex_part)
}

pub fn resolve_secrets_encryption_key_from_env() -> Vec<u8> {
    std::env::var("SECRETS_ENCRYPTION_KEY")
        .or_else(|_| std::env::var("MASTER_TOKEN"))
        .unwrap_or_else(|_| "supacloud-default-dev-secrets-key".to_owned())
        .into_bytes()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostrustGenerationLayout {
    pub generation_directory: String,
    pub generation_path: String,
    pub pointer_path: String,
    pub pointer_target: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostrustControlOwnership {
    pub control_owner_uid: u32,
    pub runtime_group_gid: u32,
}

pub fn postrust_generation_layout(
    tenant_directory: &str,
    project_ref: &str,
    revision: &str,
) -> Result<PostrustGenerationLayout, String> {
    if !PROJECT_REF_RE.is_match(project_ref) {
        return Err("Invalid Postrust project reference".to_owned());
    }
    let digest = revision_hex(revision)?;
    let base = Path::new(tenant_directory);
    let gen_dir = base.join(format!("{project_ref}_postrust.d"));
    let pointer_target = format!("{project_ref}_postrust.d/{digest}.conf");
    Ok(PostrustGenerationLayout {
        generation_directory: gen_dir.to_string_lossy().into_owned(),
        generation_path: gen_dir
            .join(format!("{digest}.conf"))
            .to_string_lossy()
            .into_owned(),
        pointer_path: base
            .join(format!("{project_ref}_postrust.current"))
            .to_string_lossy()
            .into_owned(),
        pointer_target,
    })
}

pub fn validated_postrust_pointer_target(
    project_ref: &str,
    pointer_content: &str,
) -> Option<String> {
    if !pointer_content.ends_with('\n') || pointer_content.ends_with("\n\n") {
        return None;
    }
    let target = &pointer_content[..pointer_content.len() - 1];
    let caps = GENERATION_TARGET_RE.captures(target)?;
    if caps.get(1)?.as_str() == project_ref {
        Some(target.to_owned())
    } else {
        None
    }
}

#[cfg(unix)]
fn assert_control_file_metadata(
    meta: &fs::Metadata,
    mode: u32,
    ownership: PostrustControlOwnership,
    label: &str,
) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    if !meta.file_type().is_file()
        || meta.file_type().is_symlink()
        || meta.nlink() != 1
        || meta.uid() != ownership.control_owner_uid
        || meta.gid() != ownership.runtime_group_gid
        || (meta.mode() & 0o7777) != mode
    {
        return Err(format!("{label} has unsafe metadata"));
    }
    Ok(())
}

#[cfg(unix)]
fn assert_control_dir_metadata(
    meta: &fs::Metadata,
    ownership: PostrustControlOwnership,
) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    if !meta.file_type().is_dir()
        || meta.file_type().is_symlink()
        || meta.uid() != ownership.control_owner_uid
        || meta.gid() != ownership.runtime_group_gid
        || (meta.mode() & 0o7777) != 0o750
    {
        return Err("Postrust generation directory has unsafe metadata".to_owned());
    }
    Ok(())
}

#[cfg(unix)]
fn apply_control_ownership_and_mode(
    path: &str,
    mode: u32,
    ownership: PostrustControlOwnership,
) -> Result<(), String> {
    use rustix::fs::{chmod, chown, Gid, Mode, Uid};
    chmod(path, Mode::from_raw_mode(mode as rustix::fs::RawMode)).map_err(|e| e.to_string())?;
    let cur_uid = rustix::process::getuid().as_raw();
    let cur_gid = rustix::process::getgid().as_raw();
    if cur_uid != ownership.control_owner_uid || cur_gid != ownership.runtime_group_gid {
        chown(
            path,
            Some(Uid::from_raw(ownership.control_owner_uid)),
            Some(Gid::from_raw(ownership.runtime_group_gid)),
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct ValidatedGeneration {
    pub path: String,
    pub revision: String,
    pub modified_at_ms: i64,
}

pub fn validate_postrust_generation_target(
    secret_key: &[u8],
    tenant_directory: &str,
    project_ref: &str,
    pointer_target: &str,
    ownership: PostrustControlOwnership,
) -> Result<ValidatedGeneration, String> {
    if validated_postrust_pointer_target(project_ref, &format!("{pointer_target}\n")).as_deref()
        != Some(pointer_target)
    {
        return Err("Invalid Postrust generation pointer target".to_owned());
    }
    let tenant_abs = fs::canonicalize(tenant_directory).map_err(|e| e.to_string())?;
    let gen_dir = tenant_abs.join(format!("{project_ref}_postrust.d"));
    let gen_path = tenant_abs.join(pointer_target);

    let dir_meta = fs::symlink_metadata(&gen_dir).map_err(|e| e.to_string())?;
    let file_meta = fs::symlink_metadata(&gen_path).map_err(|e| e.to_string())?;
    assert_control_dir_metadata(&dir_meta, ownership)?;
    assert_control_file_metadata(&file_meta, 0o440, ownership, "Postrust generation")?;

    let resolved_dir = fs::canonicalize(&gen_dir).map_err(|e| e.to_string())?;
    let resolved_path = fs::canonicalize(&gen_path).map_err(|e| e.to_string())?;
    if resolved_dir != gen_dir
        || resolved_path != gen_path
        || resolved_path.parent() != Some(resolved_dir.as_path())
    {
        return Err("Postrust generation escapes its trusted directory".to_owned());
    }

    let file_name = resolved_path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "Postrust generation filename is invalid".to_owned())?;
    let Some(digest) = file_name.strip_suffix(".conf") else {
        return Err("Postrust generation filename is invalid".to_owned());
    };
    if !SHA256_RE.is_match(digest) {
        return Err("Postrust generation filename is invalid".to_owned());
    }
    let content = fs::read_to_string(&resolved_path).map_err(|e| e.to_string())?;
    let expected = format!("hmac-sha256:{digest}");
    let rev = postrust_config_revision(secret_key, project_ref, &content);
    let matched_rev = if rev == expected {
        rev
    } else {
        let interim = interim_postrust_config_revision(secret_key, project_ref, &content);
        if interim == expected {
            interim
        } else {
            return Err("Postrust generation content does not match its filename".to_owned());
        }
    };

    let modified_at_ms = file_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    Ok(ValidatedGeneration {
        path: resolved_path.to_string_lossy().into_owned(),
        revision: matched_rev,
        modified_at_ms,
    })
}

pub fn read_postrust_pointer_target(
    pointer_path: &str,
    project_ref: &str,
    ownership: PostrustControlOwnership,
) -> Result<Option<String>, String> {
    let meta = match fs::symlink_metadata(pointer_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    assert_control_file_metadata(&meta, 0o440, ownership, "Postrust generation pointer")?;
    let raw = fs::read_to_string(pointer_path).map_err(|e| e.to_string())?;
    let target = validated_postrust_pointer_target(project_ref, &raw)
        .ok_or_else(|| "Postrust generation pointer has invalid content".to_owned())?;
    Ok(Some(target))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivatedPostrustGeneration {
    pub revision: String,
    pub layout: PostrustGenerationLayout,
    pub previous_pointer_target: Option<String>,
    pub ownership: PostrustControlOwnership,
}

pub fn activate_postrust_generation(
    secret_key: &[u8],
    tenant_directory: &str,
    project_ref: &str,
    content: &str,
    expected_previous_pointer_target: Option<Option<&str>>,
    ownership: PostrustControlOwnership,
) -> Result<ActivatedPostrustGeneration, String> {
    use rustix::fs::{fsync, openat, Mode, OFlags, CWD};

    let canonical_content = canonical_postrust_config(content);
    let revision = postrust_config_revision(secret_key, project_ref, &canonical_content);
    let layout = postrust_generation_layout(tenant_directory, project_ref, &revision)?;

    let dir_meta = match fs::symlink_metadata(&layout.generation_directory) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(&layout.generation_directory).map_err(|e| e.to_string())?;
            apply_control_ownership_and_mode(&layout.generation_directory, 0o750, ownership)?;
            if let Some(parent) = Path::new(&layout.generation_directory).parent() {
                let _ = fsync_directory(&parent.to_string_lossy());
            }
            fs::symlink_metadata(&layout.generation_directory).map_err(|e| e.to_string())?
        }
        Err(e) => return Err(e.to_string()),
    };
    assert_control_dir_metadata(&dir_meta, ownership)?;

    let previous_pointer_target =
        read_postrust_pointer_target(&layout.pointer_path, project_ref, ownership)?;
    if let Some(expected) = expected_previous_pointer_target {
        if previous_pointer_target.as_deref() != expected {
            return Err("Postrust generation changed before activation".to_owned());
        }
    }

    let gen_basename = Path::new(&layout.generation_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("generation.conf");
    let temp_gen = Path::new(&layout.generation_directory)
        .join(format!(".{gen_basename}.{}.tmp", Uuid::new_v4()))
        .to_string_lossy()
        .into_owned();
    {
        let fd = openat(
            CWD,
            &temp_gen,
            OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY | OFlags::NOFOLLOW,
            Mode::from_raw_mode(0o440),
        )
        .map_err(|e| e.to_string())?;
        let mut f = File::from(fd);
        if let Err(e) = f.write_all(canonical_content.as_bytes()) {
            let _ = fs::remove_file(&temp_gen);
            return Err(e.to_string());
        }
        if let Err(e) = apply_control_ownership_and_mode(&temp_gen, 0o440, ownership) {
            let _ = fs::remove_file(&temp_gen);
            return Err(e);
        }
        let _ = fsync(&f);
    }

    let link_res = fs::hard_link(&temp_gen, &layout.generation_path);
    let _ = fs::remove_file(&temp_gen);
    match link_res {
        Ok(()) => {
            let _ = fsync_directory(&layout.generation_directory);
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.to_string()),
    }

    let gen_meta = fs::symlink_metadata(&layout.generation_path).map_err(|e| e.to_string())?;
    assert_control_file_metadata(&gen_meta, 0o440, ownership, "Existing Postrust generation")?;
    let on_disk = fs::read_to_string(&layout.generation_path).map_err(|e| e.to_string())?;
    if on_disk != canonical_content {
        return Err("Existing Postrust generation does not match its revision".to_owned());
    }

    replace_postrust_pointer(&layout, &layout.pointer_target, ownership)?;

    Ok(ActivatedPostrustGeneration {
        revision,
        layout,
        previous_pointer_target,
        ownership,
    })
}

pub fn replace_postrust_pointer(
    layout: &PostrustGenerationLayout,
    pointer_target: &str,
    ownership: PostrustControlOwnership,
) -> Result<(), String> {
    use rustix::fs::{fsync, openat, Mode, OFlags, CWD};

    let project_ref = Path::new(&layout.pointer_path)
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_suffix("_postrust.current"))
        .unwrap_or("");
    if validated_postrust_pointer_target(project_ref, &format!("{pointer_target}\n")).as_deref()
        != Some(pointer_target)
    {
        return Err("Invalid Postrust generation pointer target".to_owned());
    }
    let tmp_ptr = format!("{}.{}.tmp", layout.pointer_path, Uuid::new_v4());
    let res = (|| -> Result<(), String> {
        let fd = openat(
            CWD,
            &tmp_ptr,
            OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY | OFlags::NOFOLLOW,
            Mode::from_raw_mode(0o440),
        )
        .map_err(|e| e.to_string())?;
        let mut f = File::from(fd);
        f.write_all(format!("{pointer_target}\n").as_bytes())
            .map_err(|e| e.to_string())?;
        apply_control_ownership_and_mode(&tmp_ptr, 0o440, ownership)?;
        let tmp_meta = fs::symlink_metadata(&tmp_ptr).map_err(|e| e.to_string())?;
        assert_control_file_metadata(&tmp_meta, 0o440, ownership, "Postrust generation pointer")?;
        fsync(&f).map_err(|e| e.to_string())?;
        fs::rename(&tmp_ptr, &layout.pointer_path).map_err(|e| e.to_string())?;
        if let Some(parent) = Path::new(&layout.pointer_path).parent() {
            let _ = fsync_directory(&parent.to_string_lossy());
        }
        Ok(())
    })();
    let _ = fs::remove_file(&tmp_ptr);
    res
}

pub fn read_current_postrust_generation(
    secret_key: &[u8],
    tenant_directory: &str,
    project_ref: &str,
    control_owner_uid: u32,
    runtime_owner_uid: u32,
    runtime_group_gid: u32,
) -> Result<(String, String, String), String> {
    use std::os::unix::fs::MetadataExt;

    let pointer_path = Path::new(tenant_directory)
        .join(format!("{project_ref}_postrust.current"))
        .to_string_lossy()
        .into_owned();
    let ownership = PostrustControlOwnership {
        control_owner_uid,
        runtime_group_gid,
    };
    if let Some(target) = read_postrust_pointer_target(&pointer_path, project_ref, ownership)? {
        let validated = validate_postrust_generation_target(
            secret_key,
            tenant_directory,
            project_ref,
            &target,
            ownership,
        )?;
        let content = fs::read_to_string(&validated.path).map_err(|e| e.to_string())?;
        let canonical_rev = postrust_config_revision(secret_key, project_ref, &content);
        if validated.revision != canonical_rev {
            let activated = activate_postrust_generation(
                secret_key,
                tenant_directory,
                project_ref,
                &content,
                Some(Some(&target)),
                ownership,
            )?;
            let next_content =
                fs::read_to_string(&activated.layout.generation_path).map_err(|e| e.to_string())?;
            return Ok((
                next_content,
                activated.layout.pointer_target,
                activated.revision,
            ));
        }
        return Ok((content, target, validated.revision));
    }

    let legacy_path = Path::new(tenant_directory).join(format!("{project_ref}.conf"));
    let legacy_meta = fs::symlink_metadata(&legacy_path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!("Postrust generation is unavailable for {project_ref}")
        } else {
            e.to_string()
        }
    })?;
    if !legacy_meta.file_type().is_file()
        || legacy_meta.file_type().is_symlink()
        || legacy_meta.nlink() != 1
        || legacy_meta.uid() != runtime_owner_uid
        || legacy_meta.gid() != runtime_group_gid
        || (legacy_meta.mode() & 0o7777) != 0o600
    {
        return Err("Legacy Postrust generation has unsafe metadata".to_owned());
    }
    let legacy_content = fs::read_to_string(&legacy_path).map_err(|e| e.to_string())?;
    if !legacy_content.starts_with(MANAGED_POSTRUST_CONFIG_PREFIX) {
        return Err(format!(
            "Postrust generation is unavailable for {project_ref}"
        ));
    }
    let activated = activate_postrust_generation(
        secret_key,
        tenant_directory,
        project_ref,
        &legacy_content,
        None,
        ownership,
    )?;
    let migrated_content =
        fs::read_to_string(&activated.layout.generation_path).map_err(|e| e.to_string())?;
    Ok((
        migrated_content,
        activated.layout.pointer_target,
        activated.revision,
    ))
}

pub fn compute_postrust_binary_sha256(binary_path: &str) -> Result<String, String> {
    use std::os::unix::fs::MetadataExt;

    let canonical = fs::canonicalize(binary_path).map_err(|e| e.to_string())?;
    let meta = fs::metadata(&canonical).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err(format!(
            "Postrust binary is not a regular file: {}",
            canonical.display()
        ));
    }
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let cache_key = format!(
        "{}:{}:{}:{}:{mtime_ns}",
        canonical.display(),
        meta.dev(),
        meta.ino(),
        meta.len()
    );
    if let Some(cached) = BINARY_SHA256_CACHE.lock().get(&cache_key).cloned() {
        return Ok(cached);
    }

    let stamp_path = PathBuf::from(format!("{}.postrust-version", canonical.display()));
    if let Ok(stamp_meta) = fs::metadata(&stamp_path) {
        if stamp_meta.is_file() && stamp_meta.len() <= 256 {
            let stamp_ns = stamp_meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            if stamp_ns >= mtime_ns {
                if let Ok(stamp_text) = fs::read_to_string(&stamp_path) {
                    let candidate = stamp_text
                        .lines()
                        .nth(1)
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    if SHA256_RE.is_match(&candidate) {
                        let mut cache = BINARY_SHA256_CACHE.lock();
                        if cache.len() >= BINARY_HASH_CACHE_LIMIT {
                            if let Some(first_key) = cache.keys().next().cloned() {
                                cache.remove(&first_key);
                            }
                        }
                        cache.insert(cache_key, candidate.clone());
                        return Ok(candidate);
                    }
                }
            }
        }
    }

    let mut file = File::open(&canonical).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut chunk = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&chunk[..n]);
    }
    let digest = hex::encode(hasher.finalize());
    let mut cache = BINARY_SHA256_CACHE.lock();
    if cache.len() >= BINARY_HASH_CACHE_LIMIT {
        if let Some(first_key) = cache.keys().next().cloned() {
            cache.remove(&first_key);
        }
    }
    cache.insert(cache_key, digest.clone());
    Ok(digest)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PostrustAttestationState {
    Loaded,
    Stale,
    Drifted,
    UnverifiedLegacy,
    Stopped,
    Unreachable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PostrustDriftReason {
    ConfigRevisionMismatch,
    UnitTemplateMismatch,
    LauncherMismatch,
    BinaryMismatch,
    SystemdDaemonReloadRequired,
    LegacyUnattestedProcess,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostrustDesiredRuntimeSpec {
    pub spec_revision: String,
    pub unit_template_sha256: String,
    pub launcher_sha256: String,
    pub binary_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostrustAttestation {
    pub desired_revision: Option<String>,
    pub loaded_revision: Option<String>,
    pub attestation_state: PostrustAttestationState,
    pub matches_desired: Option<bool>,
    pub actual: String,
    pub health: String,
    pub loaded_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desired_spec_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loaded_spec_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loaded_config_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drift_reasons: Option<Vec<PostrustDriftReason>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemdProcessIdentity {
    pub activity: String,
    pub main_pid: i32,
    pub invocation_id: String,
    pub start_monotonic: String,
    pub loaded_at: Option<String>,
    #[serde(default)]
    pub need_daemon_reload: bool,
}

pub fn parse_postrust_systemd_show(output: &str) -> Result<SystemdProcessIdentity, String> {
    let mut props = BTreeMap::new();
    for line in output.trim().lines() {
        if let Some((k, v)) = line.split_once('=') {
            props.insert(k.to_owned(), v.to_owned());
        } else {
            props.insert(line.to_owned(), String::new());
        }
    }
    let raw_pid = props.get("MainPID").map(String::as_str).unwrap_or("");
    let main_pid =
        parse_systemd_main_pid(raw_pid).map_err(|_| "Invalid systemd MainPID".to_owned())?;
    let activity = props
        .get("ActiveState")
        .map(String::as_str)
        .unwrap_or("")
        .to_owned();
    if !matches!(
        activity.as_str(),
        "active" | "activating" | "reloading" | "deactivating" | "inactive" | "failed"
    ) {
        return Err("Invalid systemd ActiveState".to_owned());
    }
    let invocation_id = props.get("InvocationID").cloned().unwrap_or_default();
    let start_monotonic = props
        .get("ExecMainStartTimestampMonotonic")
        .cloned()
        .unwrap_or_default();
    if activity == "active"
        && (main_pid <= 0
            || !INVOCATION_ID_RE.is_match(&invocation_id)
            || !MONOTONIC_RE.is_match(&start_monotonic))
    {
        return Err("Invalid active systemd process identity".to_owned());
    }
    if activity == "inactive" && main_pid != 0 {
        return Err("Inactive systemd unit reported a main process".to_owned());
    }
    let raw_ts = props
        .get("ExecMainStartTimestamp")
        .map(String::as_str)
        .unwrap_or("")
        .trim();
    let loaded_at = if raw_ts.is_empty() || raw_ts == "n/a" {
        None
    } else {
        raw_ts
            .parse::<jiff::Timestamp>()
            .or_else(|_| jiff::fmt::rfc2822::parse(raw_ts).map(|z| z.timestamp()))
            .ok()
            .map(|ts| ts.to_string())
    };
    let need_daemon_reload = props.get("NeedDaemonReload").map(String::as_str) == Some("yes");
    Ok(SystemdProcessIdentity {
        activity,
        main_pid,
        invocation_id,
        start_monotonic,
        loaded_at,
        need_daemon_reload,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostrustAttestationRequest {
    pub project_ref: String,
    pub desired_revision: Option<String>,
    pub port: u16,
    pub unit: String,
    pub tenant_directory: String,
    pub postrust_binary: String,
    #[serde(default)]
    pub control_owner_uid: Option<u32>,
    #[serde(default)]
    pub desired_runtime_spec: Option<PostrustDesiredRuntimeSpec>,
}

pub trait PostrustAttestationOps: Send + Sync {
    fn systemd_main_process<'a>(
        &'a self,
        unit: &'a str,
    ) -> BoxFuture<'a, Result<SystemdProcessIdentity, String>>;
    fn runtime_identity<'a>(
        &'a self,
        project_ref: &'a str,
    ) -> BoxFuture<'a, Result<PostrustRuntimeIdentity, String>>;
    fn process_identity(
        &self,
        pid: i32,
        identity: PostrustRuntimeIdentity,
    ) -> BoxFuture<'_, Result<PostrustProcessIdentity, String>>;
    fn health(&self, port: u16) -> BoxFuture<'_, &'static str>;
    fn binary_sha256<'a>(
        &'a self,
        executable_path: &'a str,
    ) -> BoxFuture<'a, Result<String, String>>;
}

pub struct LiveHostPostrustAttestationOps;

impl PostrustAttestationOps for LiveHostPostrustAttestationOps {
    fn systemd_main_process<'a>(
        &'a self,
        unit: &'a str,
    ) -> BoxFuture<'a, Result<SystemdProcessIdentity, String>> {
        Box::pin(async move {
            let out = Command::new("systemctl")
                .args([
                    "show",
                    unit,
                    "--property=ActiveState",
                    "--property=MainPID",
                    "--property=InvocationID",
                    "--property=ExecMainStartTimestampMonotonic",
                    "--property=ExecMainStartTimestamp",
                    "--property=NeedDaemonReload",
                ])
                .output()
                .await
                .map_err(|e| e.to_string())?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_owned());
            }
            parse_postrust_systemd_show(&String::from_utf8_lossy(&out.stdout))
        })
    }

    fn runtime_identity<'a>(
        &'a self,
        project_ref: &'a str,
    ) -> BoxFuture<'a, Result<PostrustRuntimeIdentity, String>> {
        Box::pin(async move {
            let user = format!("supacloud-{project_ref}");
            let u_out = Command::new("/usr/bin/id")
                .args(["-u", &user])
                .output()
                .await
                .map_err(|e| e.to_string())?;
            let g_out = Command::new("/usr/bin/id")
                .args(["-g", &user])
                .output()
                .await
                .map_err(|e| e.to_string())?;
            if !u_out.status.success() || !g_out.status.success() {
                return Err("Invalid tenant runtime identity".to_owned());
            }
            let uid = parse_linux_runtime_id(String::from_utf8_lossy(&u_out.stdout).trim())
                .map_err(|_| "Invalid tenant runtime identity".to_owned())?;
            let gid = parse_linux_runtime_id(String::from_utf8_lossy(&g_out.stdout).trim())
                .map_err(|_| "Invalid tenant runtime identity".to_owned())?;
            Ok(PostrustRuntimeIdentity { uid, gid })
        })
    }

    fn process_identity(
        &self,
        pid: i32,
        identity: PostrustRuntimeIdentity,
    ) -> BoxFuture<'_, Result<PostrustProcessIdentity, String>> {
        Box::pin(async move { probe_postrust_process_identity_live(pid, identity).await })
    }

    fn health(&self, port: u16) -> BoxFuture<'_, &'static str> {
        Box::pin(async move {
            let admin_port = port.saturating_add(10_000);
            let url = format!("{}://127.0.0.1:{admin_port}/ready", "http");
            let Ok(client) = reqwest::Client::builder()
                .timeout(Duration::from_millis(1500))
                .build()
            else {
                return "unhealthy";
            };
            match client.get(url).send().await {
                Ok(resp) if resp.status().is_success() => "healthy",
                _ => "unhealthy",
            }
        })
    }

    fn binary_sha256<'a>(
        &'a self,
        executable_path: &'a str,
    ) -> BoxFuture<'a, Result<String, String>> {
        Box::pin(async move { compute_postrust_binary_sha256(executable_path) })
    }
}

#[derive(Clone)]
enum PointerObservation {
    Valid {
        target: String,
        generation: ValidatedGeneration,
    },
    Absent,
    Invalid,
}

impl PointerObservation {
    fn revision(&self) -> Option<&str> {
        match self {
            Self::Valid { generation, .. } => Some(&generation.revision),
            _ => None,
        }
    }
}

fn stable_pointer(before: &PointerObservation, after: &PointerObservation) -> bool {
    match (before, after) {
        (PointerObservation::Absent, PointerObservation::Absent) => true,
        (
            PointerObservation::Valid {
                target: t1,
                generation: g1,
            },
            PointerObservation::Valid {
                target: t2,
                generation: g2,
            },
        ) => t1 == t2 && g1.path == g2.path && g1.revision == g2.revision,
        _ => false,
    }
}

fn observe_control_pointer(
    secret_key: &[u8],
    request: &PostrustAttestationRequest,
    ownership: PostrustControlOwnership,
) -> PointerObservation {
    let pointer_path = Path::new(&request.tenant_directory)
        .join(format!("{}_postrust.current", request.project_ref))
        .to_string_lossy()
        .into_owned();
    match read_postrust_pointer_target(&pointer_path, &request.project_ref, ownership) {
        Ok(None) => PointerObservation::Absent,
        Ok(Some(target)) => match validate_postrust_generation_target(
            secret_key,
            &request.tenant_directory,
            &request.project_ref,
            &target,
            ownership,
        ) {
            Ok(generation) => PointerObservation::Valid { target, generation },
            Err(_) => PointerObservation::Invalid,
        },
        Err(_) => PointerObservation::Invalid,
    }
}

fn effective_desired_revision(req: &PostrustAttestationRequest) -> Option<String> {
    req.desired_runtime_spec
        .as_ref()
        .map(|s| s.spec_revision.clone())
        .or_else(|| req.desired_revision.clone())
}

#[allow(clippy::too_many_arguments)]
fn failure_attestation(
    req: &PostrustAttestationRequest,
    state: PostrustAttestationState,
    health: &str,
    actual_override: Option<&str>,
    loaded_at: Option<String>,
    loaded_revision: Option<String>,
    matches_desired: Option<bool>,
    loaded_spec_revision: Option<String>,
    loaded_config_revision: Option<String>,
    drift_reasons: Vec<PostrustDriftReason>,
) -> PostrustAttestation {
    let actual = actual_override
        .unwrap_or(if health == "healthy" {
            "running"
        } else {
            "error"
        })
        .to_owned();
    let has_spec = req.desired_runtime_spec.is_some();
    PostrustAttestation {
        desired_revision: effective_desired_revision(req),
        loaded_revision,
        attestation_state: state,
        matches_desired,
        actual,
        health: health.to_owned(),
        loaded_at,
        desired_spec_revision: req
            .desired_runtime_spec
            .as_ref()
            .map(|s| s.spec_revision.clone()),
        loaded_spec_revision: if has_spec { loaded_spec_revision } else { None },
        loaded_config_revision: if has_spec {
            loaded_config_revision
        } else {
            None
        },
        drift_reasons: if has_spec { Some(drift_reasons) } else { None },
    }
}

fn is_postrust_launcher_process(
    identity: &PostrustProcessIdentity,
    expected_executable: &str,
) -> bool {
    identity.executable == expected_executable
        && identity.command_line.len() == 1
        && identity.command_line[0] == expected_executable
        && identity
            .environment_names
            .iter()
            .any(|n| n == "PGRST_COMPAT_MODE")
}

fn has_postrust_env_override(
    identity: &PostrustProcessIdentity,
    expected_executable: &str,
) -> bool {
    if !identity
        .environment_names
        .iter()
        .any(|n| n.starts_with("PGRST_"))
    {
        return false;
    }
    !is_postrust_launcher_process(identity, expected_executable)
}

fn managed_config_argument(command_line: &[String]) -> Option<&str> {
    let confs: Vec<&str> = command_line
        .iter()
        .filter(|a| a.ends_with(".conf"))
        .map(String::as_str)
        .collect();
    if confs.len() == 1 && command_line.get(1).map(String::as_str) == Some(confs[0]) {
        Some(confs[0])
    } else {
        None
    }
}

pub async fn attest_postrust_runtime(
    secret_key: &[u8],
    request: &PostrustAttestationRequest,
    ops: &dyn PostrustAttestationOps,
) -> PostrustAttestation {
    let Ok((runtime_identity, systemd_before)) = tokio::try_join!(
        ops.runtime_identity(&request.project_ref),
        ops.systemd_main_process(&request.unit)
    ) else {
        return failure_attestation(
            request,
            PostrustAttestationState::Unreachable,
            "unknown",
            None,
            None,
            None,
            None,
            None,
            None,
            Vec::new(),
        );
    };

    let ownership = PostrustControlOwnership {
        control_owner_uid: request
            .control_owner_uid
            .unwrap_or_else(|| rustix::process::getuid().as_raw()),
        runtime_group_gid: runtime_identity.gid,
    };
    let pointer_before = observe_control_pointer(secret_key, request, ownership);

    if systemd_before.activity != "active" {
        if systemd_before.activity == "inactive" {
            let invalid_ptr = matches!(pointer_before, PointerObservation::Invalid);
            return PostrustAttestation {
                desired_revision: effective_desired_revision(request),
                loaded_revision: None,
                attestation_state: if invalid_ptr {
                    PostrustAttestationState::Drifted
                } else {
                    PostrustAttestationState::Stopped
                },
                matches_desired: None,
                actual: "stopped".to_owned(),
                health: "unknown".to_owned(),
                loaded_at: None,
                desired_spec_revision: request
                    .desired_runtime_spec
                    .as_ref()
                    .map(|s| s.spec_revision.clone()),
                loaded_spec_revision: None,
                loaded_config_revision: None,
                drift_reasons: request.desired_runtime_spec.as_ref().map(|_| {
                    if invalid_ptr {
                        vec![PostrustDriftReason::ConfigRevisionMismatch]
                    } else {
                        Vec::new()
                    }
                }),
            };
        }
        let failed = systemd_before.activity == "failed";
        return failure_attestation(
            request,
            PostrustAttestationState::Unreachable,
            if failed { "unhealthy" } else { "unknown" },
            Some(if failed { "error" } else { "starting" }),
            None,
            None,
            None,
            None,
            None,
            Vec::new(),
        );
    }

    let Ok(before_proc) = ops
        .process_identity(systemd_before.main_pid, runtime_identity)
        .await
    else {
        return failure_attestation(
            request,
            PostrustAttestationState::Unreachable,
            "unknown",
            None,
            None,
            None,
            None,
            None,
            None,
            Vec::new(),
        );
    };

    let expected_executable = fs::canonicalize(&request.postrust_binary)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| request.postrust_binary.clone());

    let observed_binary_sha = if request.desired_runtime_spec.is_some() {
        ops.binary_sha256(&before_proc.executable).await.ok()
    } else {
        None
    };

    let health = ops.health(request.port).await;
    let pointer_after = observe_control_pointer(secret_key, request, ownership);

    let mut loaded: Option<ValidatedGeneration> = None;
    let cfg_arg = managed_config_argument(&before_proc.command_line);
    if let Some(arg) = cfg_arg {
        if let Ok(tenant_abs) = fs::canonicalize(&request.tenant_directory) {
            let arg_path = Path::new(arg);
            if let Ok(rel) = arg_path.strip_prefix(&tenant_abs) {
                loaded = validate_postrust_generation_target(
                    secret_key,
                    &tenant_abs.to_string_lossy(),
                    &request.project_ref,
                    &rel.to_string_lossy(),
                    ownership,
                )
                .ok();
            }
        }
    }

    let Ok(systemd_after) = ops.systemd_main_process(&request.unit).await else {
        return failure_attestation(
            request,
            PostrustAttestationState::Unreachable,
            health,
            None,
            None,
            None,
            None,
            None,
            None,
            Vec::new(),
        );
    };

    if systemd_after.activity != "active" || systemd_after.main_pid <= 0 {
        let failed = systemd_after.activity == "failed";
        let actual = if failed {
            "error"
        } else if systemd_after.activity == "inactive" {
            "stopped"
        } else {
            "starting"
        };
        return failure_attestation(
            request,
            PostrustAttestationState::Unreachable,
            if failed { "unhealthy" } else { health },
            Some(actual),
            None,
            None,
            None,
            None,
            None,
            Vec::new(),
        );
    }

    if loaded.is_none()
        && cfg_arg.is_none()
        && is_postrust_launcher_process(&before_proc, &expected_executable)
    {
        if let Some(cfg_digest) = before_proc
            .attested_digests
            .as_ref()
            .and_then(|d| d.config_digest.as_deref())
        {
            let target = format!("{}_postrust.d/{cfg_digest}.conf", request.project_ref);
            loaded = validate_postrust_generation_target(
                secret_key,
                &request.tenant_directory,
                &request.project_ref,
                &target,
                ownership,
            )
            .ok();
        }
    }

    let Ok(after_proc) = ops
        .process_identity(systemd_after.main_pid, runtime_identity)
        .await
    else {
        return failure_attestation(
            request,
            PostrustAttestationState::Unreachable,
            health,
            None,
            systemd_after.loaded_at,
            None,
            None,
            None,
            None,
            Vec::new(),
        );
    };

    let same_proc = systemd_before == systemd_after && before_proc == after_proc;
    if !same_proc {
        return failure_attestation(
            request,
            PostrustAttestationState::Unreachable,
            health,
            None,
            systemd_after.loaded_at,
            None,
            None,
            None,
            None,
            Vec::new(),
        );
    }

    let loaded_cfg_rev = loaded.as_ref().map(|l| l.revision.clone());
    if !stable_pointer(&pointer_before, &pointer_after) {
        return failure_attestation(
            request,
            PostrustAttestationState::Drifted,
            health,
            None,
            systemd_after.loaded_at,
            None,
            None,
            None,
            loaded_cfg_rev,
            Vec::new(),
        );
    }

    if before_proc.executable != expected_executable
        || has_postrust_env_override(&before_proc, &expected_executable)
    {
        let reasons = if before_proc.executable != expected_executable {
            vec![PostrustDriftReason::BinaryMismatch]
        } else {
            Vec::new()
        };
        return failure_attestation(
            request,
            PostrustAttestationState::Drifted,
            health,
            None,
            systemd_after.loaded_at,
            None,
            None,
            None,
            None,
            reasons,
        );
    }

    let legacy_conf = Path::new(&request.tenant_directory)
        .join(format!("{}.conf", request.project_ref))
        .to_string_lossy()
        .into_owned();
    if before_proc.command_line.iter().any(|a| a == &legacy_conf) {
        return failure_attestation(
            request,
            PostrustAttestationState::UnverifiedLegacy,
            health,
            None,
            systemd_after.loaded_at,
            None,
            None,
            None,
            None,
            vec![PostrustDriftReason::LegacyUnattestedProcess],
        );
    }

    let (PointerObservation::Valid { .. }, Some(loaded_gen)) = (&pointer_after, loaded) else {
        return failure_attestation(
            request,
            PostrustAttestationState::Drifted,
            health,
            None,
            systemd_after.loaded_at,
            None,
            None,
            None,
            loaded_cfg_rev,
            Vec::new(),
        );
    };

    if let Some(ref spec) = request.desired_runtime_spec {
        let Some(ref desired_cfg_rev) = request.desired_revision else {
            return failure_attestation(
                request,
                PostrustAttestationState::Unreachable,
                health,
                None,
                systemd_after.loaded_at,
                None,
                None,
                None,
                Some(loaded_gen.revision),
                Vec::new(),
            );
        };
        let mut drift_reasons = Vec::new();
        if &loaded_gen.revision != desired_cfg_rev {
            drift_reasons.push(PostrustDriftReason::ConfigRevisionMismatch);
        }
        if observed_binary_sha.as_deref() != Some(spec.binary_sha256.as_str()) {
            drift_reasons.push(PostrustDriftReason::BinaryMismatch);
        }
        if systemd_after.need_daemon_reload {
            drift_reasons.push(PostrustDriftReason::SystemdDaemonReloadRequired);
        }

        let digests = before_proc.attested_digests.as_ref();
        let (Some(d_cfg), Some(d_unit), Some(d_launcher)) = (
            digests.and_then(|d| d.config_digest.as_deref()),
            digests.and_then(|d| d.unit_template_sha256.as_deref()),
            digests.and_then(|d| d.launcher_sha256.as_deref()),
        ) else {
            drift_reasons.push(PostrustDriftReason::LegacyUnattestedProcess);
            return failure_attestation(
                request,
                PostrustAttestationState::UnverifiedLegacy,
                health,
                None,
                systemd_after.loaded_at,
                None,
                None,
                None,
                Some(loaded_gen.revision),
                drift_reasons,
            );
        };
        let _ = d_cfg;
        if d_unit != spec.unit_template_sha256 {
            drift_reasons.push(PostrustDriftReason::UnitTemplateMismatch);
        }
        if d_launcher != spec.launcher_sha256 {
            drift_reasons.push(PostrustDriftReason::LauncherMismatch);
        }
        let Some(obs_bin) = observed_binary_sha else {
            return failure_attestation(
                request,
                PostrustAttestationState::Unreachable,
                health,
                None,
                systemd_after.loaded_at,
                None,
                None,
                None,
                Some(loaded_gen.revision),
                drift_reasons,
            );
        };
        let Ok(loaded_spec_rev) = postrust_runtime_spec_revision(
            secret_key,
            &request.project_ref,
            &loaded_gen.revision,
            d_unit,
            d_launcher,
            &obs_bin,
        ) else {
            return failure_attestation(
                request,
                PostrustAttestationState::Unreachable,
                health,
                None,
                systemd_after.loaded_at,
                None,
                None,
                None,
                Some(loaded_gen.revision),
                drift_reasons,
            );
        };

        let matches_desired = loaded_spec_rev == spec.spec_revision;
        if pointer_after.revision() != Some(loaded_gen.revision.as_str()) && matches_desired {
            let reasons = if drift_reasons.is_empty() {
                vec![PostrustDriftReason::ConfigRevisionMismatch]
            } else {
                drift_reasons
            };
            return failure_attestation(
                request,
                PostrustAttestationState::Drifted,
                health,
                None,
                systemd_after.loaded_at,
                Some(loaded_spec_rev.clone()),
                Some(true),
                Some(loaded_spec_rev),
                Some(loaded_gen.revision),
                reasons,
            );
        }

        let state = if !matches_desired {
            PostrustAttestationState::Stale
        } else if systemd_after.need_daemon_reload || health != "healthy" {
            PostrustAttestationState::Drifted
        } else {
            PostrustAttestationState::Loaded
        };

        return PostrustAttestation {
            desired_revision: Some(spec.spec_revision.clone()),
            loaded_revision: Some(loaded_spec_rev.clone()),
            attestation_state: state,
            matches_desired: Some(matches_desired),
            actual: if health == "healthy" {
                "running"
            } else {
                "error"
            }
            .to_owned(),
            health: health.to_owned(),
            loaded_at: systemd_after.loaded_at,
            desired_spec_revision: Some(spec.spec_revision.clone()),
            loaded_spec_revision: Some(loaded_spec_rev),
            loaded_config_revision: Some(loaded_gen.revision),
            drift_reasons: Some(drift_reasons),
        };
    }

    let Some(ref desired_rev) = request.desired_revision else {
        return failure_attestation(
            request,
            PostrustAttestationState::Unreachable,
            health,
            None,
            systemd_after.loaded_at,
            Some(loaded_gen.revision),
            None,
            None,
            None,
            Vec::new(),
        );
    };
    let matches_desired = &loaded_gen.revision == desired_rev;
    if pointer_after.revision() != Some(loaded_gen.revision.as_str()) && matches_desired {
        return failure_attestation(
            request,
            PostrustAttestationState::Drifted,
            health,
            None,
            systemd_after.loaded_at,
            Some(loaded_gen.revision),
            Some(true),
            None,
            None,
            Vec::new(),
        );
    }

    PostrustAttestation {
        desired_revision: Some(desired_rev.clone()),
        loaded_revision: Some(loaded_gen.revision),
        attestation_state: if matches_desired {
            PostrustAttestationState::Loaded
        } else {
            PostrustAttestationState::Stale
        },
        matches_desired: Some(matches_desired),
        actual: if health == "healthy" {
            "running"
        } else {
            "error"
        }
        .to_owned(),
        health: health.to_owned(),
        loaded_at: systemd_after.loaded_at,
        desired_spec_revision: None,
        loaded_spec_revision: None,
        loaded_config_revision: None,
        drift_reasons: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process_identity::PostrustAttestedDigests;
    use tempfile::tempdir;

    struct MockAttestOps {
        systemd: SystemdProcessIdentity,
        proc_id: PostrustProcessIdentity,
        uid: u32,
        gid: u32,
        bin_sha: String,
    }

    impl PostrustAttestationOps for MockAttestOps {
        fn systemd_main_process<'a>(
            &'a self,
            _unit: &'a str,
        ) -> BoxFuture<'a, Result<SystemdProcessIdentity, String>> {
            let s = self.systemd.clone();
            Box::pin(async move { Ok(s) })
        }
        fn runtime_identity<'a>(
            &'a self,
            _project_ref: &'a str,
        ) -> BoxFuture<'a, Result<PostrustRuntimeIdentity, String>> {
            let id = PostrustRuntimeIdentity {
                uid: self.uid,
                gid: self.gid,
            };
            Box::pin(async move { Ok(id) })
        }
        fn process_identity(
            &self,
            _pid: i32,
            _identity: PostrustRuntimeIdentity,
        ) -> BoxFuture<'_, Result<PostrustProcessIdentity, String>> {
            let p = self.proc_id.clone();
            Box::pin(async move { Ok(p) })
        }
        fn health(&self, _port: u16) -> BoxFuture<'_, &'static str> {
            Box::pin(async { "healthy" })
        }
        fn binary_sha256<'a>(
            &'a self,
            _executable_path: &'a str,
        ) -> BoxFuture<'a, Result<String, String>> {
            let b = self.bin_sha.clone();
            Box::pin(async move { Ok(b) })
        }
    }

    #[tokio::test]
    async fn activates_immutable_generation_and_attests_4d_runtime_spec() {
        let dir = tempdir().expect("tempdir");
        let uid = rustix::process::getuid().as_raw();
        let gid = rustix::process::getgid().as_raw();
        let secret = b"test-hmac-secret";
        let project_ref = "abcdefghijklmnopqrst";
        let tenant_dir = dir.path().join("tenants");
        fs::create_dir(&tenant_dir).unwrap();
        let bin_path = dir.path().join("postrust");
        fs::write(&bin_path, b"#!/bin/sh\necho postrust\n").unwrap();
        let bin_canonical = fs::canonicalize(&bin_path)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let bin_sha = compute_postrust_binary_sha256(&bin_canonical).unwrap();

        let activated = activate_postrust_generation(
            secret,
            &tenant_dir.to_string_lossy(),
            project_ref,
            "# Managed by SupaCloud Management API.\nserver-port = 3100\n",
            None,
            PostrustControlOwnership {
                control_owner_uid: uid,
                runtime_group_gid: gid,
            },
        )
        .expect("generation activation should succeed");

        let cfg_digest = revision_hex(&activated.revision).unwrap().to_owned();
        let unit_sha = "1".repeat(64);
        let launcher_sha = "2".repeat(64);
        let spec_rev = postrust_runtime_spec_revision(
            secret,
            project_ref,
            &activated.revision,
            &unit_sha,
            &launcher_sha,
            &bin_sha,
        )
        .unwrap();

        let mock = MockAttestOps {
            systemd: parse_postrust_systemd_show(
                "ActiveState=active\nMainPID=4172\nInvocationID=0123456789abcdef0123456789abcdef\nExecMainStartTimestampMonotonic=123456\nNeedDaemonReload=no\n",
            )
            .unwrap(),
            proc_id: PostrustProcessIdentity {
                start_id: "987654".to_owned(),
                executable: bin_canonical.clone(),
                command_line: vec![bin_canonical.clone()],
                environment_names: vec!["PGRST_COMPAT_MODE".to_owned()],
                attested_digests: Some(PostrustAttestedDigests {
                    config_digest: Some(cfg_digest),
                    launcher_sha256: Some(launcher_sha.clone()),
                    unit_template_sha256: Some(unit_sha.clone()),
                }),
            },
            uid,
            gid,
            bin_sha: bin_sha.clone(),
        };

        let req = PostrustAttestationRequest {
            project_ref: project_ref.to_owned(),
            desired_revision: Some(activated.revision.clone()),
            port: 3100,
            unit: format!("supacloud-postrust@{project_ref}"),
            tenant_directory: tenant_dir.to_string_lossy().into_owned(),
            postrust_binary: bin_canonical,
            control_owner_uid: Some(uid),
            desired_runtime_spec: Some(PostrustDesiredRuntimeSpec {
                spec_revision: spec_rev.clone(),
                unit_template_sha256: unit_sha,
                launcher_sha256: launcher_sha,
                binary_sha256: bin_sha,
            }),
        };

        let att = attest_postrust_runtime(secret, &req, &mock).await;
        assert_eq!(att.attestation_state, PostrustAttestationState::Loaded);
        assert_eq!(att.matches_desired, Some(true));
        assert_eq!(att.loaded_spec_revision.as_deref(), Some(spec_rev.as_str()));
    }
}
