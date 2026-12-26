//! Deterministic application compatibility verifier sandbox (`Command::env_clear()`),
//! systemd boot persistence (`enable` / `disable` / `retire`), legacy frontend archival
//! for cross-topology cutovers, and historical release/runtime garbage collection.

use crate::application_release::{
    is_valid_application_id, is_valid_lower_project_ref, ApplicationReleaseRecord,
    ApplicationReleaseStorage,
};
use crate::application_runtime::{
    application_runtime_plan_with_root, require_stopped_application_systemd_units,
    ApplicationRuntimeInput, APPLICATION_RUNTIME_ROOT,
};
use crate::frontend_release::{canonical_json, is_uuid_v4, sha256_hex};
use crate::stage2_derivation::prune_stage2_derived_cache;
use crate::systemd_broker::{remove_managed_systemd_unit, run_systemctl_async};
use crate::tar_zst::is_lower_hex_sha256;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;

pub const DEFAULT_APPLICATION_VERIFIERS_ROOT: &str = "/etc/supacloud/application-verifiers";
pub const DEFAULT_FRONTENDS_DIR: &str = "/var/supacloud/frontends";
pub const DEFAULT_FRONTENDS_ARCHIVE_DIR: &str = "/var/supacloud/frontends-archived";
pub const APPLICATION_COMPATIBILITY_REQUEST_SCHEMA: &str =
    "supacloud.application-compatibility-request.v1";
pub const APPLICATION_COMPATIBILITY_RESULT_SCHEMA: &str =
    "supacloud.application-compatibility-result.v1";
const VERIFIER_MAX_STDOUT_BYTES: usize = 16_384;
const VERIFIER_TIMEOUT_MS: u64 = 30_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationCompatibilityVerifyRequest {
    pub input: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verifiers_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApplicationCompatibilityVerifyReceipt {
    pub verified: bool,
    pub input_sha256: String,
    pub nonce: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationSystemdEnableReceipt {
    pub enabled_units: Vec<String>,
    pub disabled_units: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationSystemdRetireReceipt {
    pub retired_units: Vec<String>,
    pub removed_directory: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveFrontendDeploymentReceipt {
    pub project_ref: String,
    pub deployment_id: String,
    pub archived: bool,
    pub already_absent: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApplicationReleasePruneReceipt {
    pub project_ref: String,
    pub application_id: String,
    pub dry_run: bool,
    pub kept_release_ids: Vec<String>,
    pub pruned_release_ids: Vec<String>,
    pub pruned_runtime_activation_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pruned_derived_cache_keys: Vec<String>,
}

fn sync_dir(path: &Path) {
    if let Ok(f) = File::open(path) {
        let _ = f.sync_all();
    }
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

fn make_tree_writable_for_removal(path: &Path) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if meta.file_type().is_symlink() {
        return;
    }
    if meta.is_dir() {
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
        if let Ok(entries) = fs::read_dir(path) {
            for ent in entries.flatten() {
                make_tree_writable_for_removal(&ent.path());
            }
        }
    } else {
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
}

pub fn remove_runtime_activation_directory(
    runtime_root: &Path,
    project_ref: &str,
    activation_id: &str,
) -> Result<bool, String> {
    if !is_valid_lower_project_ref(project_ref) || !is_uuid_v4(activation_id) {
        return Err("APPLICATION_RUNTIME_IDENTITY_INVALID".to_owned());
    }
    let real_root = match fs::canonicalize(runtime_root) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.to_string()),
    };
    let project_dir = real_root.join(project_ref);
    match fs::symlink_metadata(&project_dir) {
        Ok(m) if m.file_type().is_symlink() || !m.is_dir() => {
            return Err("APPLICATION_RUNTIME_DIRECTORY_UNSAFE".to_owned());
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.to_string()),
        Ok(_) => {}
    }
    let act_dir = project_dir.join(activation_id);
    match fs::symlink_metadata(&act_dir) {
        Ok(m) if m.file_type().is_symlink() || !m.is_dir() => {
            return Err("APPLICATION_RUNTIME_DIRECTORY_UNSAFE".to_owned());
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.to_string()),
        Ok(_) => {}
    }
    make_tree_writable_for_removal(&act_dir);
    fs::remove_dir_all(&act_dir).map_err(|e| e.to_string())?;
    sync_dir(&project_dir);
    Ok(true)
}

pub fn resolve_application_verifier_executable(
    project_ref: &str,
    application_id: &str,
    environment_id: &str,
    custom_root: Option<&str>,
) -> Result<PathBuf, String> {
    if !is_valid_lower_project_ref(project_ref)
        || !is_valid_application_id(application_id)
        || !is_valid_application_id(environment_id)
    {
        return Err("APPLICATION_COMPATIBILITY_VERIFIER_UNTRUSTED".to_owned());
    }

    let euid = rustix::process::geteuid().as_raw();
    let env_override = std::env::var("SUPACLOUD_APPLICATION_VERIFIERS_DIR")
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
        Some(_) => {
            // Root daemons never trust custom verifier root overrides unless identical to canonical /etc path.
            (PathBuf::from(DEFAULT_APPLICATION_VERIFIERS_ROOT), true)
        }
        None => (PathBuf::from(DEFAULT_APPLICATION_VERIFIERS_ROOT), true),
    };

    if !is_clean_absolute_path(&base_root) {
        return Err("APPLICATION_COMPATIBILITY_VERIFIER_UNTRUSTED".to_owned());
    }

    let check_uid = |uid: u32| -> bool {
        if enforce_root_uid_only {
            uid == 0
        } else {
            uid == 0 || uid == euid
        }
    };

    // When using the canonical /etc/supacloud/application-verifiers root, verify every
    // ancestor from /etc downward matches the historical TypeScript lstat guard.
    let mut cursor = if enforce_root_uid_only {
        PathBuf::from("/")
    } else {
        let root_meta = fs::symlink_metadata(&base_root)
            .map_err(|_| "APPLICATION_COMPATIBILITY_VERIFIER_UNTRUSTED".to_owned())?;
        if root_meta.file_type().is_symlink()
            || !root_meta.is_dir()
            || !check_uid(root_meta.uid())
            || (root_meta.permissions().mode() & 0o022) != 0
        {
            return Err("APPLICATION_COMPATIBILITY_VERIFIER_UNTRUSTED".to_owned());
        }
        base_root.clone()
    };

    let segments: Vec<&str> = if enforce_root_uid_only {
        vec![
            "etc",
            "supacloud",
            "application-verifiers",
            project_ref,
            application_id,
            environment_id,
            "verify",
        ]
    } else {
        vec![project_ref, application_id, environment_id, "verify"]
    };

    for (idx, seg) in segments.iter().enumerate() {
        cursor.push(seg);
        let is_last = idx + 1 == segments.len();
        let meta = fs::symlink_metadata(&cursor)
            .map_err(|_| "APPLICATION_COMPATIBILITY_VERIFIER_UNTRUSTED".to_owned())?;
        if meta.file_type().is_symlink()
            || !check_uid(meta.uid())
            || (meta.permissions().mode() & 0o022) != 0
        {
            return Err("APPLICATION_COMPATIBILITY_VERIFIER_UNTRUSTED".to_owned());
        }
        if is_last {
            if !meta.is_file() || (meta.permissions().mode() & 0o111) == 0 {
                return Err("APPLICATION_COMPATIBILITY_VERIFIER_UNTRUSTED".to_owned());
            }
        } else if !meta.is_dir() {
            return Err("APPLICATION_COMPATIBILITY_VERIFIER_UNTRUSTED".to_owned());
        }
    }

    let real = fs::canonicalize(&cursor)
        .map_err(|_| "APPLICATION_COMPATIBILITY_VERIFIER_UNTRUSTED".to_owned())?;
    let expected_real = if enforce_root_uid_only {
        cursor.clone()
    } else {
        let real_base = fs::canonicalize(&base_root)
            .map_err(|_| "APPLICATION_COMPATIBILITY_VERIFIER_UNTRUSTED".to_owned())?;
        real_base
            .join(project_ref)
            .join(application_id)
            .join(environment_id)
            .join("verify")
    };
    if real != expected_real {
        return Err("APPLICATION_COMPATIBILITY_VERIFIER_UNTRUSTED".to_owned());
    }
    Ok(real)
}

pub async fn verify_application_compatibility(
    req: &ApplicationCompatibilityVerifyRequest,
) -> Result<ApplicationCompatibilityVerifyReceipt, String> {
    let runtime_val = req
        .input
        .get("runtime")
        .cloned()
        .ok_or_else(|| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;
    let runtime_input: ApplicationRuntimeInput = serde_json::from_value(runtime_val)
        .map_err(|_| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;
    let plan =
        application_runtime_plan_with_root(&runtime_input, Path::new(APPLICATION_RUNTIME_ROOT))
            .map_err(|_| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;

    let executable = resolve_application_verifier_executable(
        &plan.project_ref,
        &plan.application_id,
        &plan.environment_id,
        req.verifiers_root.as_deref(),
    )
    .map_err(|_| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;

    let nonce = Uuid::new_v4().to_string();
    let input_canon = canonical_json(&req.input);
    let input_sha256 = sha256_hex(input_canon.as_bytes());
    let envelope = json!({
        "schema": APPLICATION_COMPATIBILITY_REQUEST_SCHEMA,
        "nonce": nonce,
        "input_sha256": input_sha256,
        "input": req.input,
    });
    let stdin_bytes = serde_json::to_vec(&envelope)
        .map_err(|_| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;
    let timeout_ms = req
        .timeout_ms
        .unwrap_or(VERIFIER_TIMEOUT_MS)
        .clamp(100, 120_000);

    let mut child = tokio::process::Command::new(&executable)
        .env_clear()
        .env(
            "PATH",
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        )
        .env("LANG", "C")
        .env("LC_ALL", "C")
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;

    let io_future = async {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(&stdin_bytes).await;
            let _ = stdin.shutdown().await;
        }
        let mut stdout_buf = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            let mut limited = stdout.take((VERIFIER_MAX_STDOUT_BYTES + 1) as u64);
            limited
                .read_to_end(&mut stdout_buf)
                .await
                .map_err(|_| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;
            if stdout_buf.len() > VERIFIER_MAX_STDOUT_BYTES {
                return Err("APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned());
            }
        }
        let status = child
            .wait()
            .await
            .map_err(|_| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;
        if !status.success() {
            return Err("APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned());
        }
        Ok(stdout_buf)
    };

    let stdout_bytes = tokio::time::timeout(Duration::from_millis(timeout_ms), io_future)
        .await
        .map_err(|_| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())??;

    let stdout_str = std::str::from_utf8(&stdout_bytes)
        .map_err(|_| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;
    let parsed: Value = serde_json::from_str(stdout_str)
        .map_err(|_| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;

    if obj.get("schema").and_then(Value::as_str) != Some(APPLICATION_COMPATIBILITY_RESULT_SCHEMA)
        || obj.get("nonce").and_then(Value::as_str) != Some(nonce.as_str())
        || obj.get("input_sha256").and_then(Value::as_str) != Some(input_sha256.as_str())
        || obj.get("compatible").and_then(Value::as_bool) != Some(true)
    {
        return Err("APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned());
    }
    let checks = obj
        .get("checks")
        .and_then(Value::as_object)
        .ok_or_else(|| "APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned())?;
    for req_check in ["schema", "bindings", "runtime", "operator_provisioning"] {
        if checks.get(req_check).and_then(Value::as_bool) != Some(true) {
            return Err("APPLICATION_COMPATIBILITY_NOT_VERIFIED".to_owned());
        }
    }

    Ok(ApplicationCompatibilityVerifyReceipt {
        verified: true,
        input_sha256,
        nonce,
    })
}

pub async fn enable_application_systemd_units(
    input: &ApplicationRuntimeInput,
    previous: Option<&ApplicationRuntimeInput>,
) -> Result<ApplicationSystemdEnableReceipt, String> {
    let plan = application_runtime_plan_with_root(input, Path::new(APPLICATION_RUNTIME_ROOT))?;
    let enabled_units: Vec<String> = plan.targets.iter().map(|t| t.unit.clone()).collect();
    if !enabled_units.is_empty() {
        let mut args = vec!["enable".to_owned()];
        args.extend(enabled_units.iter().cloned());
        let res = run_systemctl_async(&args).await?;
        if res.exit_code != 0 {
            return Err("APPLICATION_RUNTIME_ENABLE_FAILED".to_owned());
        }
    }

    let mut disabled_units = Vec::new();
    if let Some(prev) = previous {
        if prev.activation_id != input.activation_id {
            let prev_plan =
                application_runtime_plan_with_root(prev, Path::new(APPLICATION_RUNTIME_ROOT))?;
            disabled_units = prev_plan.targets.iter().map(|t| t.unit.clone()).collect();
            if !disabled_units.is_empty() {
                let mut args = vec!["disable".to_owned()];
                args.extend(disabled_units.iter().cloned());
                let _ = run_systemctl_async(&args).await;
            }
        }
    }

    Ok(ApplicationSystemdEnableReceipt {
        enabled_units,
        disabled_units,
    })
}

pub async fn retire_application_systemd_units(
    input: &ApplicationRuntimeInput,
    runtime_root: &Path,
) -> Result<ApplicationSystemdRetireReceipt, String> {
    let plan = application_runtime_plan_with_root(input, runtime_root)?;
    let retired_units: Vec<String> = plan.targets.iter().map(|t| t.unit.clone()).collect();
    if !retired_units.is_empty() {
        let mut stop_args = vec!["stop".to_owned()];
        stop_args.extend(retired_units.iter().cloned());
        let _ = run_systemctl_async(&stop_args).await;
        let _ = require_stopped_application_systemd_units(input).await?;

        let mut disable_args = vec!["disable".to_owned()];
        disable_args.extend(retired_units.iter().cloned());
        let _ = run_systemctl_async(&disable_args).await;

        for unit in &retired_units {
            let _ = remove_managed_systemd_unit(unit).await;
        }
        let _ = run_systemctl_async(&["daemon-reload".to_owned()]).await;
    }

    let removed_directory =
        remove_runtime_activation_directory(runtime_root, &plan.project_ref, &plan.activation_id)?;

    Ok(ApplicationSystemdRetireReceipt {
        retired_units,
        removed_directory,
    })
}

fn is_valid_frontend_deployment_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub async fn archive_frontend_deployment(
    project_ref: &str,
    deployment_id: &str,
    frontends_dir: &Path,
    archive_dir: &Path,
    stop_systemd_unit: bool,
) -> Result<ArchiveFrontendDeploymentReceipt, String> {
    if !is_valid_lower_project_ref(project_ref) || !is_valid_frontend_deployment_id(deployment_id) {
        return Err("FRONTEND_ARCHIVE_IDENTITY_INVALID".to_owned());
    }
    if !is_clean_absolute_path(frontends_dir) || !is_clean_absolute_path(archive_dir) {
        return Err("FRONTEND_ARCHIVE_PATH_INVALID".to_owned());
    }
    if frontends_dir == archive_dir
        || archive_dir.starts_with(frontends_dir)
        || frontends_dir.starts_with(archive_dir)
    {
        return Err("FRONTEND_ARCHIVE_PATH_OVERLAP".to_owned());
    }

    let source_dir = frontends_dir.join(project_ref).join(deployment_id);
    let src_meta = match fs::symlink_metadata(&source_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ArchiveFrontendDeploymentReceipt {
                project_ref: project_ref.to_owned(),
                deployment_id: deployment_id.to_owned(),
                archived: false,
                already_absent: true,
                archived_path: None,
            });
        }
        Err(e) => return Err(e.to_string()),
    };
    if src_meta.file_type().is_symlink() || !src_meta.is_dir() {
        return Err("FRONTEND_ARCHIVE_SOURCE_UNSAFE".to_owned());
    }

    if stop_systemd_unit {
        let ssr_unit = format!("supacloud-frontend-{project_ref}-{deployment_id}.service");
        let _ = run_systemctl_async(&["stop".to_owned(), ssr_unit.clone()]).await;
        let _ = run_systemctl_async(&["disable".to_owned(), ssr_unit]).await;
    }

    let dest_project_dir = archive_dir.join(project_ref);
    fs::create_dir_all(&dest_project_dir).map_err(|e| e.to_string())?;
    let _ = fs::set_permissions(&dest_project_dir, fs::Permissions::from_mode(0o700));
    let dest_proj_meta = fs::symlink_metadata(&dest_project_dir).map_err(|e| e.to_string())?;
    if dest_proj_meta.file_type().is_symlink() || !dest_proj_meta.is_dir() {
        return Err("FRONTEND_ARCHIVE_DESTINATION_UNSAFE".to_owned());
    }

    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dest_dir = dest_project_dir.join(format!("{deployment_id}-{ts_ms}"));
    fs::rename(&source_dir, &dest_dir).map_err(|e| format!("archive rename failed: {e}"))?;
    if let Some(src_parent) = source_dir.parent() {
        sync_dir(src_parent);
    }
    sync_dir(&dest_project_dir);

    Ok(ArchiveFrontendDeploymentReceipt {
        project_ref: project_ref.to_owned(),
        deployment_id: deployment_id.to_owned(),
        archived: true,
        already_absent: false,
        archived_path: Some(dest_dir.to_string_lossy().into_owned()),
    })
}

pub fn restore_archived_frontend_deployment(
    project_ref: &str,
    deployment_id: &str,
    archived_path: &Path,
    frontends_dir: &Path,
) -> Result<bool, String> {
    if !is_valid_lower_project_ref(project_ref) || !is_valid_frontend_deployment_id(deployment_id) {
        return Err("FRONTEND_ARCHIVE_IDENTITY_INVALID".to_owned());
    }
    if !is_clean_absolute_path(archived_path) || !is_clean_absolute_path(frontends_dir) {
        return Err("FRONTEND_ARCHIVE_PATH_INVALID".to_owned());
    }
    let arch_meta = match fs::symlink_metadata(archived_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.to_string()),
    };
    if arch_meta.file_type().is_symlink() || !arch_meta.is_dir() {
        return Err("FRONTEND_ARCHIVE_SOURCE_UNSAFE".to_owned());
    }
    let proj_dir = frontends_dir.join(project_ref);
    fs::create_dir_all(&proj_dir).map_err(|e| e.to_string())?;
    let target_dir = proj_dir.join(deployment_id);
    if target_dir.exists() {
        return Err("FRONTEND_RESTORE_TARGET_EXISTS".to_owned());
    }
    fs::rename(archived_path, &target_dir).map_err(|e| format!("restore rename failed: {e}"))?;
    sync_dir(&proj_dir);
    if let Some(arch_parent) = archived_path.parent() {
        sync_dir(arch_parent);
    }
    Ok(true)
}

fn collect_surviving_object_ids_across_storage(
    base_dir: &Path,
    target_project: &str,
    target_app: &str,
    pruned_in_target_scope: &BTreeSet<String>,
) -> Result<BTreeSet<String>, String> {
    let mut surviving = BTreeSet::new();
    let projects = match fs::read_dir(base_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(surviving),
        Err(e) => return Err(format!("APPLICATION_STORAGE_UNREADABLE: {e}")),
    };
    for proj_ent in projects {
        let proj_ent = proj_ent.map_err(|e| format!("APPLICATION_STORAGE_UNREADABLE: {e}"))?;
        let p_ft = proj_ent
            .file_type()
            .map_err(|e| format!("APPLICATION_STORAGE_UNREADABLE: {e}"))?;
        if p_ft.is_symlink() || !p_ft.is_dir() {
            continue;
        }
        let proj_name = proj_ent.file_name().to_string_lossy().into_owned();
        let apps = fs::read_dir(proj_ent.path())
            .map_err(|e| format!("APPLICATION_STORAGE_UNREADABLE: {e}"))?;
        for app_ent in apps {
            let app_ent = app_ent.map_err(|e| format!("APPLICATION_STORAGE_UNREADABLE: {e}"))?;
            let a_ft = app_ent
                .file_type()
                .map_err(|e| format!("APPLICATION_STORAGE_UNREADABLE: {e}"))?;
            if a_ft.is_symlink() || !a_ft.is_dir() {
                continue;
            }
            let app_name = app_ent.file_name().to_string_lossy().into_owned();
            let rels_dir = app_ent.path().join("releases");
            let rels = match fs::read_dir(&rels_dir) {
                Ok(rd) => rd,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("APPLICATION_STORAGE_UNREADABLE: {e}")),
            };
            for rel_ent in rels {
                let rel_ent =
                    rel_ent.map_err(|e| format!("APPLICATION_STORAGE_UNREADABLE: {e}"))?;
                let r_ft = rel_ent
                    .file_type()
                    .map_err(|e| format!("APPLICATION_STORAGE_UNREADABLE: {e}"))?;
                if r_ft.is_symlink() || !r_ft.is_dir() {
                    continue;
                }
                let rel_id = rel_ent.file_name().to_string_lossy().into_owned();
                if proj_name == target_project
                    && app_name == target_app
                    && pruned_in_target_scope.contains(&rel_id)
                {
                    continue;
                }
                let rec_path = rel_ent.path().join("release.json");
                let bytes = match fs::read(&rec_path) {
                    Ok(b) => b,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(format!("APPLICATION_STORAGE_UNREADABLE: {e}")),
                };
                if let Ok(rec) = serde_json::from_slice::<ApplicationReleaseRecord>(&bytes) {
                    for t in rec.targets {
                        surviving.insert(t.object_id);
                    }
                }
            }
        }
    }
    Ok(surviving)
}

#[allow(clippy::too_many_arguments)]
pub fn prune_application_releases(
    storage: &ApplicationReleaseStorage,
    runtime_root: &Path,
    project_ref: &str,
    application_id: &str,
    retain_release_ids: &[String],
    retain_activation_ids: Option<&[String]>,
    keep: usize,
    dry_run: bool,
) -> Result<ApplicationReleasePruneReceipt, String> {
    prune_application_releases_with_cache(
        storage,
        runtime_root,
        None,
        project_ref,
        application_id,
        retain_release_ids,
        retain_activation_ids,
        keep,
        dry_run,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn prune_application_releases_with_cache(
    storage: &ApplicationReleaseStorage,
    runtime_root: &Path,
    derived_cache_root: Option<&Path>,
    project_ref: &str,
    application_id: &str,
    retain_release_ids: &[String],
    retain_activation_ids: Option<&[String]>,
    keep: usize,
    dry_run: bool,
) -> Result<ApplicationReleasePruneReceipt, String> {
    if !is_valid_lower_project_ref(project_ref) || !is_valid_application_id(application_id) {
        return Err("APPLICATION_PRUNE_IDENTITY_INVALID".to_owned());
    }
    if keep == 0 || keep > 100 {
        return Err("APPLICATION_PRUNE_RETENTION_INVALID".to_owned());
    }
    for rel_id in retain_release_ids {
        if !is_lower_hex_sha256(rel_id) {
            return Err("APPLICATION_PRUNE_RELEASE_ID_INVALID".to_owned());
        }
    }
    if let Some(act_ids) = retain_activation_ids {
        for act_id in act_ids {
            if !is_uuid_v4(act_id) {
                return Err("APPLICATION_PRUNE_ACTIVATION_ID_INVALID".to_owned());
            }
        }
    }

    let mut all_releases = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let page = storage
            .list_releases(project_ref, application_id, cursor.as_deref(), 100)
            .map_err(|e| e.code)?;
        all_releases.extend(page.releases);
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }

    // Sort newest first by (created_at DESC, release_id DESC)
    all_releases
        .sort_by(|a, b| (&b.created_at, &b.release_id).cmp(&(&a.created_at, &a.release_id)));

    let mut protected: BTreeSet<String> = retain_release_ids.iter().cloned().collect();
    for rec in all_releases.iter().take(keep) {
        protected.insert(rec.release_id.clone());
    }

    let mut kept_release_ids = Vec::new();
    let mut pruned_release_ids = Vec::new();

    let releases_dir = storage
        .base_dir()
        .join(project_ref)
        .join(application_id)
        .join("releases");

    for rec in &all_releases {
        if protected.contains(&rec.release_id) {
            kept_release_ids.push(rec.release_id.clone());
        } else {
            if !dry_run {
                let rel_dir = releases_dir.join(&rec.release_id);
                if let Ok(meta) = fs::symlink_metadata(&rel_dir) {
                    if !meta.file_type().is_symlink() && meta.is_dir() {
                        make_tree_writable_for_removal(&rel_dir);
                        fs::remove_dir_all(&rel_dir).map_err(|e| e.to_string())?;
                    }
                }
            }
            pruned_release_ids.push(rec.release_id.clone());
        }
    }
    if !dry_run && releases_dir.exists() {
        sync_dir(&releases_dir);
    }

    let mut pruned_runtime_activation_ids = Vec::new();
    if let Some(keep_acts) = retain_activation_ids {
        let keep_set: BTreeSet<&str> = keep_acts.iter().map(String::as_str).collect();
        let proj_runtime_dir = runtime_root.join(project_ref);
        if let Ok(entries) = fs::read_dir(&proj_runtime_dir) {
            for ent in entries.flatten() {
                let Ok(ft) = ent.file_type() else {
                    continue;
                };
                if ft.is_symlink() || !ft.is_dir() {
                    continue;
                }
                let act_name = ent.file_name().to_string_lossy().into_owned();
                if !is_uuid_v4(&act_name) || keep_set.contains(act_name.as_str()) {
                    continue;
                }
                let runtime_json_path = ent.path().join("runtime.json");
                let Ok(raw) = fs::read(&runtime_json_path) else {
                    continue;
                };
                let Ok(val) = serde_json::from_slice::<Value>(&raw) else {
                    continue;
                };
                if val.pointer("/plan/projectRef").and_then(Value::as_str) == Some(project_ref)
                    && val.pointer("/plan/applicationId").and_then(Value::as_str)
                        == Some(application_id)
                {
                    if !dry_run {
                        let _ = remove_runtime_activation_directory(
                            runtime_root,
                            project_ref,
                            &act_name,
                        )?;
                    }
                    pruned_runtime_activation_ids.push(act_name);
                }
            }
        }
        pruned_runtime_activation_ids.sort();
    }

    let pruned_derived_cache_keys = if let Some(cache_root) = derived_cache_root {
        let pruned_set: BTreeSet<String> = pruned_release_ids.iter().cloned().collect();
        let surviving_objects = collect_surviving_object_ids_across_storage(
            storage.base_dir(),
            project_ref,
            application_id,
            &pruned_set,
        )?;
        prune_stage2_derived_cache(cache_root, &surviving_objects, dry_run)?
    } else {
        Vec::new()
    };

    kept_release_ids.sort();
    pruned_release_ids.sort();

    Ok(ApplicationReleasePruneReceipt {
        project_ref: project_ref.to_owned(),
        application_id: application_id.to_owned(),
        dry_run,
        kept_release_ids,
        pruned_release_ids,
        pruned_runtime_activation_ids,
        pruned_derived_cache_keys,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application_release::{ApplicationReleaseRecord, ApplicationReleaseTarget};
    use crate::application_runtime::{validate_application_env_var, RESERVED_ENV_NAMES};
    use std::collections::BTreeMap;
    use tempfile::tempdir;

    fn sample_runtime_input() -> ApplicationRuntimeInput {
        ApplicationRuntimeInput {
            release: ApplicationReleaseRecord {
                schema: "supacloud.application-release.v1".to_owned(),
                project_ref: "ezyhkgrygtxhchiwvpdz".to_owned(),
                application_id: "nocr".to_owned(),
                release_id: "a".repeat(64),
                manifest_sha256: "b".repeat(64),
                created_at: "2026-12-22T00:00:00.000Z".to_owned(),
                targets: vec![ApplicationReleaseTarget {
                    name: "api".to_owned(),
                    object_id: "c".repeat(64),
                    kind: "http".to_owned(),
                    entrypoint: "bundle/index.js".to_owned(),
                    execution: None,
                    compute: None,
                    aot: None,
                }],
            },
            activation_id: "11111111-1111-4111-8111-111111111111".to_owned(),
            environment_id: "staging".to_owned(),
            bun_version: Some("1.5.0".to_owned()),
            ports: BTreeMap::from([("api".to_owned(), 23488)]),
            delivery_tiers: BTreeMap::new(),
        }
    }

    #[test]
    fn reserved_env_names_block_all_libpq_and_managed_pool_variables() {
        for blocked in [
            "PGDATABASE",
            "PGUSER",
            "PGHOST",
            "PGPORT",
            "PGPASSFILE",
            "PGSERVICE",
            "PGSSLMODE",
            "SUPACLOUD_DB_POOL_MAX",
            "SUPACLOUD_DB_IDLE_TIMEOUT",
            "SUPACLOUD_DB_MAX_LIFETIME",
            "SUPACLOUD_DB_CONNECTION_TIMEOUT",
            "SUPACLOUD_DB_CLOSE_TIMEOUT",
        ] {
            assert!(RESERVED_ENV_NAMES.contains(&blocked));
            let err = validate_application_env_var(blocked, "hijacked")
                .expect_err("reserved env var must be rejected");
            assert_eq!(err, "APPLICATION_RUNTIME_ENVIRONMENT_INVALID");
        }
        assert!(validate_application_env_var("APP_FEATURE_FLAG", "enabled").is_ok());
    }

    #[tokio::test]
    async fn compatibility_verifier_scrubs_parent_environment_and_enforces_mode_and_receipt() {
        let dir = tempdir().expect("tempdir");
        let root = dir.path().join("verifiers");
        let scope_dir = root
            .join("ezyhkgrygtxhchiwvpdz")
            .join("nocr")
            .join("staging");
        fs::create_dir_all(&scope_dir).expect("mkdir");
        for d in [
            &root,
            &root.join("ezyhkgrygtxhchiwvpdz"),
            &root.join("ezyhkgrygtxhchiwvpdz").join("nocr"),
            &scope_dir,
        ] {
            fs::set_permissions(d, fs::Permissions::from_mode(0o755)).expect("chmod dir");
        }

        let verify_path = scope_dir.join("verify");
        // Verifier script inspects `env` (excluding /bin/sh startup vars PWD, SHLVL, _)
        // and asserts ONLY PATH, LANG, LC_ALL exist (no CARGO_*, HOME, USER, PG*, etc.).
        let script = r#"#!/bin/sh
set -eu
ENV_KEYS="$(env | cut -d= -f1 | grep -Ev '^(PWD|SHLVL|_)$' | LC_ALL=C sort | tr '\n' ',' | sed 's/,$//')"
if [ "$ENV_KEYS" != "LANG,LC_ALL,PATH" ]; then
  exit 42
fi
REQ="$(cat)"
NONCE="$(printf '%s' "$REQ" | sed -n 's/.*"nonce":"\([^"]*\)".*/\1/p')"
SHA="$(printf '%s' "$REQ" | sed -n 's/.*"input_sha256":"\([^"]*\)".*/\1/p')"
printf '{"schema":"supacloud.application-compatibility-result.v1","nonce":"%s","input_sha256":"%s","compatible":true,"checks":{"schema":true,"bindings":true,"runtime":true,"operator_provisioning":true}}\n' "$NONCE" "$SHA"
"#;
        fs::write(&verify_path, script.as_bytes()).expect("write script");
        fs::set_permissions(&verify_path, fs::Permissions::from_mode(0o755)).expect("chmod 0755");

        let runtime = sample_runtime_input();
        let req = ApplicationCompatibilityVerifyRequest {
            input: json!({
                "runtime": runtime,
                "previous": null,
                "environment": { "api": { "CUSTOM_KEY": "ok" } },
                "migrations": { "project_migrations_applied": true },
            }),
            verifiers_root: Some(root.to_string_lossy().into_owned()),
            timeout_ms: Some(5_000),
        };

        let receipt = verify_application_compatibility(&req)
            .await
            .expect("verifier must pass in scrubbed sandbox");
        assert!(receipt.verified);
        assert_eq!(receipt.input_sha256.len(), 64);

        // Group-writable verifier must fail closed as untrusted
        fs::set_permissions(&verify_path, fs::Permissions::from_mode(0o775)).expect("chmod 0775");
        let err = verify_application_compatibility(&req)
            .await
            .expect_err("group-writable verifier must fail closed");
        assert_eq!(err, "APPLICATION_COMPATIBILITY_NOT_VERIFIED");
    }

    #[tokio::test]
    async fn frontend_archive_and_restore_roundtrip_idempotently() {
        let dir = tempdir().expect("tempdir");
        let fe_root = dir.path().join("frontends");
        let arch_root = dir.path().join("frontends-archived");
        let dep_dir = fe_root.join("vxmnblbzsxzutzrjntyu").join("dd197688");
        fs::create_dir_all(dep_dir.join("build")).expect("mkdir");
        fs::write(dep_dir.join("deployment.json"), b"{\"id\":\"dd197688\"}").expect("write");

        let r1 = archive_frontend_deployment(
            "vxmnblbzsxzutzrjntyu",
            "dd197688",
            &fe_root,
            &arch_root,
            false,
        )
        .await
        .expect("archive");
        assert!(r1.archived);
        assert!(!r1.already_absent);
        assert!(!dep_dir.exists());
        let archived_path = PathBuf::from(r1.archived_path.expect("archived path"));
        assert!(archived_path.join("deployment.json").is_file());

        let r2 = archive_frontend_deployment(
            "vxmnblbzsxzutzrjntyu",
            "dd197688",
            &fe_root,
            &arch_root,
            false,
        )
        .await
        .expect("idempotent second archive");
        assert!(!r2.archived);
        assert!(r2.already_absent);

        let restored = restore_archived_frontend_deployment(
            "vxmnblbzsxzutzrjntyu",
            "dd197688",
            &archived_path,
            &fe_root,
        )
        .expect("restore");
        assert!(restored);
        assert!(dep_dir.join("deployment.json").is_file());
    }
}
