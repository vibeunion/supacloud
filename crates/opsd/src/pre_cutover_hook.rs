//! Zero-trust `pre-cutover` storage snapshot hook sandbox (`Command::env_clear()`).
//!
//! Invoked prior to destructive or state-transitioning cutovers (`pre_activation` before
//! switching `systemd` runtime units and `pre_migration` before executing pending tenant SQL
//! migrations). Keeps SupaCloud core vendor-neutral while allowing production hosts (such as
//! TrueNAS ZFS storage appliances) to take atomic block/dataset snapshots and return a bound
//! `snapshot_id` for deployment receipts.

use crate::application_release::{is_valid_application_id, is_valid_lower_project_ref};
use crate::frontend_release::{canonical_json, is_uuid_v4, sha256_hex};
use crate::tar_zst::is_lower_hex_sha256;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;

pub const DEFAULT_PRE_CUTOVER_HOOKS_ROOT: &str = "/etc/supacloud/hooks";
pub const PRE_CUTOVER_HOOK_REQUEST_SCHEMA: &str = "supacloud.pre-cutover-hook-request.v1";
pub const PRE_CUTOVER_HOOK_RESULT_SCHEMA: &str = "supacloud.pre-cutover-hook-result.v1";

const HOOK_MAX_STDOUT_BYTES: usize = 16_384;
const HOOK_MAX_STDERR_BYTES: usize = 4_096;
const HOOK_DEFAULT_TIMEOUT_MS: u64 = 30_000;
const HOOK_MIN_TIMEOUT_MS: u64 = 100;
const HOOK_MAX_TIMEOUT_MS: u64 = 120_000;
const HOOK_MAX_SNAPSHOT_ID_LEN: usize = 256;
const HOOK_MAX_SNAPSHOTS: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreCutoverHookError {
    pub code: &'static str,
    pub status_code: u16,
    pub message: String,
}

impl PreCutoverHookError {
    pub fn new(code: &'static str, status_code: u16, message: impl Into<String>) -> Self {
        Self {
            code,
            status_code,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PreCutoverHookInput {
    pub phase: String,
    #[serde(alias = "projectRef")]
    pub project_ref: String,
    #[serde(
        default,
        alias = "applicationId",
        skip_serializing_if = "Option::is_none"
    )]
    pub application_id: Option<String>,
    #[serde(
        default,
        alias = "environmentId",
        skip_serializing_if = "Option::is_none"
    )]
    pub environment_id: Option<String>,
    #[serde(default, alias = "releaseId", skip_serializing_if = "Option::is_none")]
    pub release_id: Option<String>,
    #[serde(
        default,
        alias = "manifestSha256",
        skip_serializing_if = "Option::is_none"
    )]
    pub manifest_sha256: Option<String>,
    #[serde(default, alias = "mutationId", skip_serializing_if = "Option::is_none")]
    pub mutation_id: Option<String>,
    #[serde(
        default,
        alias = "ledgerDigest",
        skip_serializing_if = "Option::is_none"
    )]
    pub ledger_digest: Option<String>,
    #[serde(
        default,
        alias = "migrationVersion",
        skip_serializing_if = "Option::is_none"
    )]
    pub migration_version: Option<String>,
    #[serde(
        default,
        alias = "migrationChecksum",
        skip_serializing_if = "Option::is_none"
    )]
    pub migration_checksum: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreCutoverHookRequest {
    pub input: PreCutoverHookInput,
    #[serde(
        default,
        alias = "requireHook",
        skip_serializing_if = "Option::is_none"
    )]
    pub require_hook: Option<bool>,
    #[serde(default, alias = "hooksRoot", skip_serializing_if = "Option::is_none")]
    pub hooks_root: Option<String>,
    #[serde(default, alias = "timeoutMs", skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PreCutoverHookReceipt {
    pub executed: bool,
    pub skipped: bool,
    pub phase: String,
    pub project_ref: String,
    pub snapshot_id: Option<String>,
    #[serde(default)]
    pub snapshots: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook_scope: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nonce: Option<String>,
}

pub fn parse_truthy_env_flag(raw: Option<&str>) -> bool {
    raw.map(str::trim)
        .is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

pub fn env_requires_pre_cutover_hook() -> bool {
    let val = std::env::var("SUPACLOUD_REQUIRE_PRE_CUTOVER_HOOK").ok();
    parse_truthy_env_flag(val.as_deref())
}

fn env_hook_timeout_ms() -> Option<u64> {
    std::env::var("SUPACLOUD_PRE_CUTOVER_HOOK_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
}

fn is_clean_absolute_path(path: &Path) -> bool {
    path.is_absolute()
        && path.components().all(|c| {
            matches!(
                c,
                Component::RootDir | Component::Normal(_) | Component::Prefix(_)
            )
        })
}

fn is_valid_migration_version(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 64
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_snapshot_id(id: &str) -> bool {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > HOOK_MAX_SNAPSHOT_ID_LEN
        || trimmed != id
        || id.starts_with('/')
        || id.ends_with('/')
        || id.contains("..")
        || id.contains("//")
    {
        return false;
    }
    id.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'@' | b'/' | b'-' | b'_' | b'.' | b':'))
}

fn validate_hook_input(input: &PreCutoverHookInput) -> Result<(), PreCutoverHookError> {
    let bad = |msg: &str| {
        PreCutoverHookError::new("APPLICATION_PRE_CUTOVER_HOOK_INPUT_INVALID", 400, msg)
    };
    if !matches!(input.phase.as_str(), "pre_activation" | "pre_migration") {
        return Err(bad(
            "Pre-cutover hook phase must be 'pre_activation' or 'pre_migration'",
        ));
    }
    if !is_valid_lower_project_ref(&input.project_ref) {
        return Err(bad("Invalid project_ref for pre-cutover hook"));
    }
    if let Some(ref app_id) = input.application_id {
        if !is_valid_application_id(app_id) {
            return Err(bad("Invalid application_id for pre-cutover hook"));
        }
    }
    if let Some(ref env_id) = input.environment_id {
        if !is_valid_application_id(env_id) {
            return Err(bad("Invalid environment_id for pre-cutover hook"));
        }
    }
    for (label, digest_opt) in [
        ("release_id", &input.release_id),
        ("manifest_sha256", &input.manifest_sha256),
        ("ledger_digest", &input.ledger_digest),
        ("migration_checksum", &input.migration_checksum),
    ] {
        if let Some(ref d) = digest_opt {
            if !d.is_empty() && !is_lower_hex_sha256(d) {
                return Err(bad(&format!("Invalid {label} SHA-256 digest")));
            }
        }
    }
    if let Some(ref mut_id) = input.mutation_id {
        if !mut_id.is_empty() && !is_uuid_v4(mut_id) {
            return Err(bad("Invalid mutation_id UUIDv4"));
        }
    }
    if let Some(ref ver) = input.migration_version {
        if !ver.is_empty() && !is_valid_migration_version(ver) {
            return Err(bad("Invalid migration_version"));
        }
    }
    Ok(())
}

fn verify_candidate_hook_path(
    base_root: &Path,
    enforce_root_uid_only: bool,
    euid: u32,
    rel_segments: &[&str],
) -> Result<Option<PathBuf>, PreCutoverHookError> {
    let untrusted = |detail: &str| {
        PreCutoverHookError::new(
            "APPLICATION_PRE_CUTOVER_HOOK_UNTRUSTED",
            503,
            format!("Untrusted pre-cutover hook path: {detail}"),
        )
    };
    let check_uid = |uid: u32| -> bool {
        if enforce_root_uid_only {
            uid == 0
        } else {
            uid == 0 || uid == euid
        }
    };

    let (mut cursor, full_segments): (PathBuf, Vec<&str>) = if enforce_root_uid_only {
        let mut segs = vec!["etc", "supacloud", "hooks"];
        segs.extend_from_slice(rel_segments);
        (PathBuf::from("/"), segs)
    } else {
        match fs::symlink_metadata(base_root) {
            Ok(root_meta) => {
                if root_meta.file_type().is_symlink()
                    || !root_meta.is_dir()
                    || !check_uid(root_meta.uid())
                    || (root_meta.permissions().mode() & 0o022) != 0
                {
                    return Err(untrusted(
                        "hooks root must be a non-symlink directory without group/world write bits",
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(untrusted("unable to stat hooks root")),
        }
        (base_root.to_path_buf(), rel_segments.to_vec())
    };

    for (idx, seg) in full_segments.iter().enumerate() {
        cursor.push(seg);
        let is_last = idx + 1 == full_segments.len();
        let meta = match fs::symlink_metadata(&cursor) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(untrusted("unable to stat hook path component")),
        };
        if meta.file_type().is_symlink() {
            return Err(untrusted("symlinks are forbidden in hook path"));
        }
        if !check_uid(meta.uid()) {
            return Err(untrusted("hook path component owned by untrusted uid"));
        }
        let mode = meta.permissions().mode();
        if (mode & 0o022) != 0 {
            return Err(untrusted("hook path component is group- or world-writable"));
        }
        if is_last {
            if !meta.is_file() || (mode & 0o111) == 0 {
                return Err(untrusted("hook target must be an executable regular file"));
            }
        } else if !meta.is_dir() {
            return Err(untrusted(
                "intermediate hook path component is not a directory",
            ));
        }
    }

    let real = fs::canonicalize(&cursor).map_err(|_| untrusted("canonicalize failed"))?;
    let expected_real = if enforce_root_uid_only {
        cursor
    } else {
        let real_base =
            fs::canonicalize(base_root).map_err(|_| untrusted("base canonicalize failed"))?;
        let mut built = real_base;
        for seg in rel_segments {
            built.push(seg);
        }
        built
    };
    if real != expected_real {
        return Err(untrusted(
            "canonicalized hook path diverged from lstat walk",
        ));
    }
    Ok(Some(real))
}

/// Resolves a trusted pre-cutover hook executable using two-level precedence:
/// 1. `<hooks_root>/pre-cutover.d/<project_ref>` (project-specific override)
/// 2. `<hooks_root>/pre-cutover` (global host hook, e.g. TrueNAS ZFS VM-wide snapshotter)
pub fn resolve_pre_cutover_hook_executable(
    project_ref: &str,
    custom_root: Option<&str>,
) -> Result<Option<(PathBuf, &'static str)>, PreCutoverHookError> {
    if !is_valid_lower_project_ref(project_ref) {
        return Err(PreCutoverHookError::new(
            "APPLICATION_PRE_CUTOVER_HOOK_INPUT_INVALID",
            400,
            "Invalid project_ref for pre-cutover hook",
        ));
    }

    let euid = rustix::process::geteuid().as_raw();
    let env_override = std::env::var("SUPACLOUD_PRE_CUTOVER_HOOKS_DIR")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let chosen_override = custom_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or(env_override);

    let (base_root, enforce_root_uid_only) = match chosen_override {
        Some(ov) if euid != 0 => (PathBuf::from(ov), false),
        Some(ov) if ov == DEFAULT_PRE_CUTOVER_HOOKS_ROOT => {
            (PathBuf::from(DEFAULT_PRE_CUTOVER_HOOKS_ROOT), true)
        }
        Some(_) => (PathBuf::from(DEFAULT_PRE_CUTOVER_HOOKS_ROOT), true),
        None => (PathBuf::from(DEFAULT_PRE_CUTOVER_HOOKS_ROOT), true),
    };

    if !is_clean_absolute_path(&base_root) {
        return Err(PreCutoverHookError::new(
            "APPLICATION_PRE_CUTOVER_HOOK_UNTRUSTED",
            503,
            "Pre-cutover hooks root must be a normalized absolute path",
        ));
    }

    if let Some(project_hook) = verify_candidate_hook_path(
        &base_root,
        enforce_root_uid_only,
        euid,
        &["pre-cutover.d", project_ref],
    )? {
        return Ok(Some((project_hook, "project")));
    }

    if let Some(global_hook) =
        verify_candidate_hook_path(&base_root, enforce_root_uid_only, euid, &["pre-cutover"])?
    {
        return Ok(Some((global_hook, "global")));
    }

    Ok(None)
}

fn sanitize_stderr_diagnostic(stderr_bytes: &[u8]) -> String {
    let raw = String::from_utf8_lossy(stderr_bytes);
    let collapsed: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.is_empty() {
        return String::new();
    }
    let lower = collapsed.to_ascii_lowercase();
    if lower.contains("api_key")
        || lower.contains("apikey")
        || lower.contains("bearer ")
        || lower.contains("password")
        || lower.contains("secret")
    {
        return "[stderr redacted due to credential keyword]".to_owned();
    }
    if collapsed.chars().count() > 240 {
        let truncated: String = collapsed.chars().take(240).collect();
        format!("{truncated}...")
    } else {
        collapsed
    }
}

pub async fn run_pre_cutover_hook(
    req: &PreCutoverHookRequest,
) -> Result<PreCutoverHookReceipt, PreCutoverHookError> {
    validate_hook_input(&req.input)?;

    let effective_require = req.require_hook.unwrap_or(false) || env_requires_pre_cutover_hook();
    let resolved =
        resolve_pre_cutover_hook_executable(&req.input.project_ref, req.hooks_root.as_deref())?;

    let Some((executable, scope)) = resolved else {
        if effective_require {
            return Err(PreCutoverHookError::new(
                "APPLICATION_PRE_CUTOVER_HOOK_REQUIRED",
                503,
                format!(
                    "Pre-cutover storage snapshot hook is required for project '{}' ({}), but no trusted hook executable was found",
                    req.input.project_ref, req.input.phase
                ),
            ));
        }
        return Ok(PreCutoverHookReceipt {
            executed: false,
            skipped: true,
            phase: req.input.phase.clone(),
            project_ref: req.input.project_ref.clone(),
            snapshot_id: None,
            snapshots: Vec::new(),
            hook_scope: None,
            input_sha256: None,
            nonce: None,
        });
    };

    let nonce = Uuid::new_v4().to_string();
    let input_val = serde_json::to_value(&req.input).map_err(|e| {
        PreCutoverHookError::new(
            "APPLICATION_PRE_CUTOVER_HOOK_INPUT_INVALID",
            400,
            e.to_string(),
        )
    })?;
    let input_canon = canonical_json(&input_val);
    let input_sha256 = sha256_hex(input_canon.as_bytes());
    let envelope = json!({
        "schema": PRE_CUTOVER_HOOK_REQUEST_SCHEMA,
        "nonce": nonce,
        "input_sha256": input_sha256,
        "input": input_val,
    });
    let stdin_bytes = serde_json::to_vec(&envelope).map_err(|e| {
        PreCutoverHookError::new(
            "APPLICATION_PRE_CUTOVER_HOOK_INPUT_INVALID",
            400,
            e.to_string(),
        )
    })?;

    let timeout_ms = req
        .timeout_ms
        .or_else(env_hook_timeout_ms)
        .unwrap_or(HOOK_DEFAULT_TIMEOUT_MS)
        .clamp(HOOK_MIN_TIMEOUT_MS, HOOK_MAX_TIMEOUT_MS);

    let mut child = tokio::process::Command::new(&executable)
        .env_clear()
        .env(
            "PATH",
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bun/bin",
        )
        .env("LANG", "C")
        .env("LC_ALL", "C")
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| {
            PreCutoverHookError::new(
                "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
                502,
                format!("Failed to spawn pre-cutover hook: {e}"),
            )
        })?;

    let io_future = async {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(&stdin_bytes).await;
            let _ = stdin.shutdown().await;
        }
        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();

        let stdout_fut = async {
            let mut buf = Vec::new();
            if let Some(out) = stdout_pipe {
                let mut limited = out.take((HOOK_MAX_STDOUT_BYTES + 1) as u64);
                limited.read_to_end(&mut buf).await.map_err(|e| {
                    PreCutoverHookError::new(
                        "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
                        502,
                        format!("Failed reading pre-cutover hook stdout: {e}"),
                    )
                })?;
                if buf.len() > HOOK_MAX_STDOUT_BYTES {
                    return Err(PreCutoverHookError::new(
                        "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
                        502,
                        "Pre-cutover hook stdout exceeded 16 KiB limit",
                    ));
                }
            }
            Ok::<Vec<u8>, PreCutoverHookError>(buf)
        };

        let stderr_fut = async {
            let mut buf = Vec::new();
            if let Some(err_stream) = stderr_pipe {
                let mut limited = err_stream.take(HOOK_MAX_STDERR_BYTES as u64);
                let _ = limited.read_to_end(&mut buf).await;
            }
            buf
        };

        let (stdout_res, stderr_buf) = tokio::join!(stdout_fut, stderr_fut);
        let stdout_buf = stdout_res?;
        let status = child.wait().await.map_err(|e| {
            PreCutoverHookError::new(
                "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
                502,
                format!("Failed waiting on pre-cutover hook: {e}"),
            )
        })?;
        if !status.success() {
            let diag = sanitize_stderr_diagnostic(&stderr_buf);
            let suffix = if diag.is_empty() {
                String::new()
            } else {
                format!(" ({diag})")
            };
            return Err(PreCutoverHookError::new(
                "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
                502,
                format!(
                    "Pre-cutover hook exited with non-zero status {:?}{suffix}",
                    status.code()
                ),
            ));
        }
        Ok(stdout_buf)
    };

    let stdout_bytes = tokio::time::timeout(Duration::from_millis(timeout_ms), io_future)
        .await
        .map_err(|_| {
            PreCutoverHookError::new(
                "APPLICATION_PRE_CUTOVER_HOOK_TIMEOUT",
                504,
                format!("Pre-cutover hook timed out after {timeout_ms} ms"),
            )
        })??;

    let parsed: Value = serde_json::from_slice(&stdout_bytes).map_err(|_| {
        PreCutoverHookError::new(
            "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
            502,
            "Pre-cutover hook did not emit valid JSON on stdout",
        )
    })?;
    let obj = parsed.as_object().ok_or_else(|| {
        PreCutoverHookError::new(
            "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
            502,
            "Pre-cutover hook result must be a JSON object",
        )
    })?;

    if obj.get("schema").and_then(Value::as_str) != Some(PRE_CUTOVER_HOOK_RESULT_SCHEMA)
        || obj.get("ok").and_then(Value::as_bool) != Some(true)
        || obj.get("nonce").and_then(Value::as_str) != Some(nonce.as_str())
        || obj.get("input_sha256").and_then(Value::as_str) != Some(input_sha256.as_str())
    {
        return Err(PreCutoverHookError::new(
            "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
            502,
            "Pre-cutover hook result failed schema, ok, nonce, or input_sha256 attestation",
        ));
    }

    let snapshot_id = obj
        .get("snapshot_id")
        .and_then(Value::as_str)
        .filter(|s| is_valid_snapshot_id(s))
        .map(str::to_owned)
        .ok_or_else(|| {
            PreCutoverHookError::new(
                "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
                502,
                "Pre-cutover hook result is missing a valid snapshot_id",
            )
        })?;

    let snapshots = match obj.get("snapshots") {
        None | Some(Value::Null) => vec![snapshot_id.clone()],
        Some(Value::Array(arr)) if !arr.is_empty() && arr.len() <= HOOK_MAX_SNAPSHOTS => {
            let mut list = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str().filter(|s| is_valid_snapshot_id(s)) else {
                    return Err(PreCutoverHookError::new(
                        "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
                        502,
                        "Pre-cutover hook snapshots array contains an invalid snapshot identifier",
                    ));
                };
                if !list.iter().any(|existing| existing == s) {
                    list.push(s.to_owned());
                }
            }
            list
        }
        _ => {
            return Err(PreCutoverHookError::new(
                "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
                502,
                "Pre-cutover hook snapshots field must be a non-empty array of at most 32 valid snapshot IDs",
            ));
        }
    };

    Ok(PreCutoverHookReceipt {
        executed: true,
        skipped: false,
        phase: req.input.phase.clone(),
        project_ref: req.input.project_ref.clone(),
        snapshot_id: Some(snapshot_id),
        snapshots,
        hook_scope: Some(scope.to_owned()),
        input_sha256: Some(input_sha256),
        nonce: Some(nonce),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_activation_input() -> PreCutoverHookInput {
        PreCutoverHookInput {
            phase: "pre_activation".to_owned(),
            project_ref: "demo".to_owned(),
            application_id: Some("qualification".to_owned()),
            environment_id: Some("production".to_owned()),
            release_id: Some("a".repeat(64)),
            manifest_sha256: Some("b".repeat(64)),
            mutation_id: Some("11111111-1111-4111-8111-111111111111".to_owned()),
            ledger_digest: Some("c".repeat(64)),
            migration_version: None,
            migration_checksum: None,
        }
    }

    fn write_hook_script(path: &Path, body: &str, mode: u32) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create hook dir");
            fs::set_permissions(parent, fs::Permissions::from_mode(0o755)).expect("chmod dir");
        }
        fs::write(path, body).expect("write hook script");
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod hook");
    }

    #[tokio::test]
    async fn skips_cleanly_when_absent_and_optional_but_blocks_when_required() {
        let dir = tempdir().expect("tempdir");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).expect("chmod root");
        let root_str = dir.path().to_str().expect("utf8 path").to_owned();

        let optional_req = PreCutoverHookRequest {
            input: sample_activation_input(),
            require_hook: Some(false),
            hooks_root: Some(root_str.clone()),
            timeout_ms: Some(5_000),
        };
        let skipped = run_pre_cutover_hook(&optional_req)
            .await
            .expect("optional hook should skip");
        assert!(!skipped.executed);
        assert!(skipped.skipped);
        assert_eq!(skipped.snapshot_id, None);

        let required_req = PreCutoverHookRequest {
            input: sample_activation_input(),
            require_hook: Some(true),
            hooks_root: Some(root_str),
            timeout_ms: Some(5_000),
        };
        let err = run_pre_cutover_hook(&required_req)
            .await
            .expect_err("required hook must block when missing");
        assert_eq!(err.code, "APPLICATION_PRE_CUTOVER_HOOK_REQUIRED");
        assert_eq!(err.status_code, 503);
    }

    #[tokio::test]
    async fn executes_global_hook_and_prefers_project_override_with_clean_env() {
        let dir = tempdir().expect("tempdir");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).expect("chmod root");
        let root_str = dir.path().to_str().expect("utf8 path").to_owned();

        let python_snippet = r#"#!/usr/bin/env python3
import json, os, sys
req = json.loads(sys.stdin.read())
assert "SECRET_SHOULD_NOT_LEAK" not in os.environ
phase = req["input"]["phase"]
proj = req["input"]["project_ref"]
snap = f"nvme-pool/supacloud-pg16k@GLOBAL-{phase}-{proj}"
sys.stdout.write(json.dumps({
    "schema": "supacloud.pre-cutover-hook-result.v1",
    "ok": True,
    "nonce": req["nonce"],
    "input_sha256": req["input_sha256"],
    "snapshot_id": snap,
    "snapshots": [snap, f"nvme-pool/supacloud-root@GLOBAL-{phase}-{proj}"],
}))
"#;
        let global_path = dir.path().join("pre-cutover");
        write_hook_script(&global_path, python_snippet, 0o755);

        let req = PreCutoverHookRequest {
            input: sample_activation_input(),
            require_hook: Some(true),
            hooks_root: Some(root_str.clone()),
            timeout_ms: Some(5_000),
        };
        let global_receipt = run_pre_cutover_hook(&req)
            .await
            .expect("global hook should succeed");
        assert!(global_receipt.executed);
        assert!(!global_receipt.skipped);
        assert_eq!(global_receipt.hook_scope.as_deref(), Some("global"));
        assert_eq!(
            global_receipt.snapshot_id.as_deref(),
            Some("nvme-pool/supacloud-pg16k@GLOBAL-pre_activation-demo")
        );
        assert_eq!(global_receipt.snapshots.len(), 2);

        // Project-specific hook overrides global hook
        let proj_snippet = python_snippet.replace("GLOBAL-", "PROJECT-");
        let proj_path = dir.path().join("pre-cutover.d").join("demo");
        write_hook_script(&proj_path, &proj_snippet, 0o755);

        let proj_receipt = run_pre_cutover_hook(&req)
            .await
            .expect("project hook should override global");
        assert_eq!(proj_receipt.hook_scope.as_deref(), Some("project"));
        assert_eq!(
            proj_receipt.snapshot_id.as_deref(),
            Some("nvme-pool/supacloud-pg16k@PROJECT-pre_activation-demo")
        );
    }

    #[tokio::test]
    async fn rejects_group_writable_symlink_nonce_mismatch_and_nonzero_exit() {
        let dir = tempdir().expect("tempdir");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).expect("chmod root");
        let root_str = dir.path().to_str().expect("utf8 path").to_owned();
        let global_path = dir.path().join("pre-cutover");

        // 1. Group-writable executable must be rejected as untrusted
        write_hook_script(&global_path, "#!/bin/sh\nexit 0\n", 0o775);
        let req = PreCutoverHookRequest {
            input: sample_activation_input(),
            require_hook: Some(false),
            hooks_root: Some(root_str.clone()),
            timeout_ms: Some(5_000),
        };
        let err_perm = run_pre_cutover_hook(&req)
            .await
            .expect_err("group-writable hook must fail closed");
        assert_eq!(err_perm.code, "APPLICATION_PRE_CUTOVER_HOOK_UNTRUSTED");

        // 2. Symlink hook must be rejected even if target is 0755
        fs::remove_file(&global_path).expect("rm group-writable");
        let real_script = dir.path().join("real-script.sh");
        write_hook_script(&real_script, "#!/bin/sh\nexit 0\n", 0o755);
        std::os::unix::fs::symlink(&real_script, &global_path).expect("create symlink");
        let err_sym = run_pre_cutover_hook(&req)
            .await
            .expect_err("symlink hook must fail closed");
        assert_eq!(err_sym.code, "APPLICATION_PRE_CUTOVER_HOOK_UNTRUSTED");
        fs::remove_file(&global_path).expect("rm symlink");

        // 3. Nonce mismatch fails closed
        let bad_nonce_script = r#"#!/usr/bin/env python3
import json, sys
req = json.loads(sys.stdin.read())
sys.stdout.write(json.dumps({
    "schema": "supacloud.pre-cutover-hook-result.v1",
    "ok": True,
    "nonce": "00000000-0000-4000-8000-000000000000",
    "input_sha256": req["input_sha256"],
    "snapshot_id": "pool/pg@snap1",
}))
"#;
        write_hook_script(&global_path, bad_nonce_script, 0o755);
        let err_nonce = run_pre_cutover_hook(&req)
            .await
            .expect_err("nonce mismatch must fail closed");
        assert_eq!(err_nonce.code, "APPLICATION_PRE_CUTOVER_HOOK_FAILED");

        // 4. Non-zero exit redacts credential keywords from stderr diagnostic
        let fail_script = "#!/bin/sh\necho 'TrueNAS rpc failed api_key=SUPERSECRET' >&2\nexit 17\n";
        write_hook_script(&global_path, fail_script, 0o755);
        let err_exit = run_pre_cutover_hook(&req)
            .await
            .expect_err("non-zero exit must fail closed");
        assert_eq!(err_exit.code, "APPLICATION_PRE_CUTOVER_HOOK_FAILED");
        assert!(!err_exit.message.contains("SUPERSECRET"));
        assert!(err_exit.message.contains("redacted"));
    }

    #[test]
    fn snapshot_id_and_truthy_flag_validation_cover_edge_cases() {
        assert!(is_valid_snapshot_id(
            "nvme-pool/supacloud-pg16k@pre-activation-demo-20261229T020000Z"
        ));
        assert!(!is_valid_snapshot_id(""));
        assert!(!is_valid_snapshot_id("/leading-slash@snap"));
        assert!(!is_valid_snapshot_id("pool/../escape@snap"));
        assert!(!is_valid_snapshot_id("pool/pg@snap with space"));

        assert!(parse_truthy_env_flag(Some("1")));
        assert!(parse_truthy_env_flag(Some("TRUE")));
        assert!(parse_truthy_env_flag(Some(" on ")));
        assert!(!parse_truthy_env_flag(Some("0")));
        assert!(!parse_truthy_env_flag(Some("false")));
        assert!(!parse_truthy_env_flag(None));
    }
}
