//! Verified Management, Web Console, Edge Runtime, and helper activation transaction.

use crate::control_plane_safety::{
    execute_control_plane_upgrade_preflight_and_backup, ControlPlaneUpgradeSafetyEvidence,
};
use crate::host_install_upgrade::verify_backup_privilege_drop_preflight;
use crate::host_upgrade_env::{
    edge_runtime_service_installed, inspect_active_systemd_binary, read_systemd_enabled_state,
    reload_systemd_units, require_root, restart_service, service_is_active, sha256_file_hex,
    wait_for_upgrade_health, ActiveSystemdBinary, UpgradeEnvironment, EDGE_RUNTIME_ALLOWED_TARGETS,
    EDGE_RUNTIME_SERVICE_UNIT, MANAGEMENT_BINARY_PATH, MANAGEMENT_SERVICE_UNIT,
    WEB_CONSOLE_CURRENT_LINK, WEB_CONSOLE_RELEASES_DIR,
};
use crate::host_upgrade_release::PreparedUpgradeBundle;
use crate::host_upgrade_web_console::{
    activate_web_console_link, cleanup_staged_web_console, prepare_web_console_layout,
    prepare_web_console_link_activation, restore_web_console_layout, restore_web_console_link,
    stage_web_console_archive, verify_activated_web_console, StagedWebConsole,
    WebConsoleLayoutMigrationState, WebConsoleLinkActivationState, WebConsoleOwner,
    WEB_CONSOLE_ASSET,
};
use regex::Regex;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;
use supacloud_opsd::privileged_helpers::{
    activate_embedded_privileged_helper, cleanup_embedded_privileged_helper_backup,
    postrust_launcher_spec, restore_embedded_privileged_helper, stage_embedded_privileged_helper,
    systemd_unit_broker_spec, verify_installed_embedded_privileged_helper,
    EmbeddedPrivilegedHelperActivationState, PrivilegedHelperOwner, StagedPrivilegedHelper,
};
use uuid::Uuid;

static HELPER_SHA_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^SupaCloud (?:systemd-unit helper|Postrust launcher) SHA-256: [0-9a-f]{64}$")
        .expect("helper digest regex")
});

#[derive(Debug, Clone)]
pub struct UpgradeOutcome {
    pub target_version: String,
    pub edge_runtime_version: Option<String>,
    pub safety_evidence: ControlPlaneUpgradeSafetyEvidence,
    pub management_sha256: String,
    pub web_console_release: PathBuf,
    pub edge_target: Option<PathBuf>,
}

#[derive(Debug, Clone)]
struct FileSnapshot {
    path: PathBuf,
    existed: bool,
    bytes: Vec<u8>,
    mode: u32,
}

fn capture_file_snapshot(path: &Path) -> Result<FileSnapshot, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.file_type().is_file() || meta.file_type().is_symlink() {
                return Err(format!("{} must be a regular file", path.display()));
            }
            let bytes = fs::read(path).map_err(|e| e.to_string())?;
            Ok(FileSnapshot {
                path: path.to_path_buf(),
                existed: true,
                bytes,
                mode: meta.permissions().mode() & 0o777,
            })
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(FileSnapshot {
            path: path.to_path_buf(),
            existed: false,
            bytes: Vec::new(),
            mode: 0o600,
        }),
        Err(error) => Err(error.to_string()),
    }
}

fn restore_file_snapshot(snapshot: &FileSnapshot) -> Result<(), String> {
    if !snapshot.existed {
        let _ = fs::remove_file(&snapshot.path);
        return Ok(());
    }
    if let Some(parent) = snapshot.path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let temp = snapshot
        .path
        .with_extension(format!("restore-{}", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| e.to_string())?;
    file.write_all(&snapshot.bytes).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    fs::set_permissions(&temp, fs::Permissions::from_mode(snapshot.mode))
        .map_err(|e| e.to_string())?;
    fs::rename(&temp, &snapshot.path).map_err(|e| {
        let _ = fs::remove_file(&temp);
        e.to_string()
    })?;
    Ok(())
}

fn upsert_env_file_value(path: &Path, key: &str, value: &str) -> Result<(), String> {
    let existing = fs::read_to_string(path).unwrap_or_default();
    let prefix = format!("{key}=");
    let exported_prefix = format!("export {prefix}");
    let replacement = format!("{key}={value}");
    let mut replaced = false;
    let mut lines = Vec::new();
    for line in existing.lines() {
        if line.starts_with(&prefix) || line.starts_with(&exported_prefix) {
            if !replaced {
                lines.push(replacement.clone());
                replaced = true;
            }
        } else {
            lines.push(line.to_owned());
        }
    }
    if !replaced {
        lines.push(replacement);
    }
    let mut content = lines.join("\n");
    content.push('\n');
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let temp = PathBuf::from(format!("{}.tmp-{}", path.display(), Uuid::new_v4()));
    let mode = fs::symlink_metadata(path)
        .map(|meta| meta.permissions().mode() & 0o777)
        .unwrap_or(0o600);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| e.to_string())?;
    file.write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    fs::set_permissions(&temp, fs::Permissions::from_mode(mode)).map_err(|e| e.to_string())?;
    fs::rename(&temp, path).map_err(|e| {
        let _ = fs::remove_file(&temp);
        e.to_string()
    })?;
    Ok(())
}

pub fn validate_elf_binary_artifact(binary_path: &Path) -> Result<(), String> {
    let bytes = fs::read(binary_path).map_err(|e| e.to_string())?;
    if bytes.len() < 4 || &bytes[..4] != b"\x7fELF" {
        return Err(format!(
            "Staged artifact {} is not a valid Linux ELF binary",
            binary_path.display()
        ));
    }
    Ok(())
}

async fn probe_binary_flag(binary: &Path, flag: &str) -> Result<String, String> {
    let mut command = tokio::process::Command::new(binary);
    command.arg(flag);
    let output = tokio::time::timeout(Duration::from_secs(5), command.output())
        .await
        .map_err(|_| format!("{} {flag} timed out", binary.display()))?
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(format!(
            "{} {flag} failed: {}",
            binary.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    if !String::from_utf8_lossy(&output.stderr).trim().is_empty() {
        return Err(format!("{} {flag} emitted stderr", binary.display()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

async fn validate_staged_management_binary(
    binary: &Path,
    expected_version: &str,
) -> Result<(), String> {
    validate_elf_binary_artifact(binary)?;
    let expected = format!("SupaCloud Version: {expected_version}");
    let version_output = probe_binary_flag(binary, "--version").await?;
    if version_output.trim() != expected {
        return Err(format!(
            "{} reports {}, expected {expected}",
            binary.display(),
            version_output.trim()
        ));
    }
    for flag in ["--systemd-unit-helper-sha256", "--postrust-launcher-sha256"] {
        let output = probe_binary_flag(binary, flag).await?;
        if !HELPER_SHA_RE.is_match(output.trim()) {
            return Err(format!(
                "{} {flag} returned an invalid helper digest",
                binary.display()
            ));
        }
    }
    Ok(())
}

async fn verify_staged_secret_envelopes(
    binary: &Path,
    env: &UpgradeEnvironment,
) -> Result<(), String> {
    // Use the target runtime's reader and persisted keys, never the invoking shell's KMS settings.
    let mut command = tokio::process::Command::new(binary);
    command
        .args(["migrate-secret-envelopes", "--verify"])
        .env_clear()
        .env("DATABASE_URL", env.database_url()?)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for key in [
        "SECRETS_ENCRYPTION_KEY",
        "SECRETS_ENCRYPTION_KEY_PREVIOUS",
        "PREVIOUS_SECRETS_ENCRYPTION_KEY",
        "SUPACLOUD_KMS_MASTER_KEY",
        "KMS_MASTER_KEY",
        "SUPACLOUD_KMS_KEY_ID",
        "KMS_KEY_ID",
        "SUPACLOUD_KMS_KEY_VERSION",
        "KMS_KEY_VERSION",
        "SUPACLOUD_KMS_HISTORICAL_KEYS",
        "AI_GATEWAY_STATE_DIR",
    ] {
        if let Some(value) = env.get(key) {
            command.env(key, value);
        }
    }
    let status = tokio::time::timeout(Duration::from_secs(120), command.status())
        .await
        .map_err(|_| "Secret envelope verification timed out before activation".to_owned())?
        .map_err(|e| format!("Cannot start staged secret envelope verification: {e}"))?;
    if !status.success() {
        return Err(
            "Upgrade blocked: run the target binary's migrate-secret-envelopes --verify with the service environment. Resolve key errors or back up and migrate legacy secrets before retrying."
                .to_owned(),
        );
    }
    Ok(())
}

fn stage_binary_copy(source: &Path, target: &Path, run_id: &str) -> Result<PathBuf, String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("{} has no parent directory", target.display()))?;
    let file_name = target
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("{} has no valid filename", target.display()))?;
    let staged = parent.join(format!(".{file_name}.new-{run_id}"));
    let _ = fs::remove_file(&staged);
    fs::copy(source, &staged).map_err(|e| e.to_string())?;
    fs::set_permissions(&staged, fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    let source_sha = sha256_file_hex(source)?;
    let staged_sha = sha256_file_hex(&staged)?;
    if source_sha != staged_sha {
        let _ = fs::remove_file(&staged);
        return Err(format!("SHA256 mismatch for staged {}", target.display()));
    }
    Ok(staged)
}

fn cleanup_staged_path(path: &Path) {
    let _ = fs::remove_file(path);
}

struct BinaryBackupState {
    target_path: PathBuf,
    backup_path: PathBuf,
    had_target: bool,
    backup_ready: bool,
    activated: bool,
    linked_paths: Vec<PathBuf>,
}

const MULTICALL_PERSONALITY_PATHS: &[&str] = &[
    "/usr/local/bin/supacloud-platformd",
    "/usr/local/bin/supacloud-opsd",
    "/usr/local/bin/supacloud-data-gateway",
    "/usr/local/bin/supacloud-worker-supervisor",
    "/usr/local/bin/supacloud-jit-gateway",
    "/usr/local/bin/supacloud-edge-gateway",
    "/usr/local/bin/supacloud-edge-supervisor",
];

fn discover_peer_hardlinks(target_path: &Path) -> Vec<PathBuf> {
    let Ok(target_meta) = fs::symlink_metadata(target_path) else {
        return Vec::new();
    };
    if !target_meta.file_type().is_file() || target_meta.file_type().is_symlink() {
        return Vec::new();
    }
    let mut peers = Vec::new();
    if target_meta.nlink() > 1 {
        if let Some(parent) = target_path.parent() {
            if let Ok(entries) = fs::read_dir(parent) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path == target_path {
                        continue;
                    }
                    let Ok(meta) = fs::symlink_metadata(&path) else {
                        continue;
                    };
                    if meta.file_type().is_file()
                        && !meta.file_type().is_symlink()
                        && meta.dev() == target_meta.dev()
                        && meta.ino() == target_meta.ino()
                    {
                        peers.push(path);
                    }
                }
            }
        }
    }
    if target_path == Path::new(MANAGEMENT_BINARY_PATH) {
        for peer in MULTICALL_PERSONALITY_PATHS {
            let path = PathBuf::from(peer);
            if path == target_path {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_file() && !meta.file_type().is_symlink() {
                peers.push(path);
            }
        }
    }
    peers.sort();
    peers.dedup();
    peers
}

fn replace_with_hardlink(primary: &Path, peer: &Path, run_id: &str) -> Result<(), String> {
    let temp = PathBuf::from(format!(
        "{}.relink-{}-{}",
        peer.display(),
        run_id,
        Uuid::new_v4()
    ));
    fs::hard_link(primary, &temp).map_err(|e| e.to_string())?;
    if let Err(error) = fs::rename(&temp, peer) {
        let _ = fs::remove_file(&temp);
        return Err(format!(
            "replace hardlinked personality {}: {error}",
            peer.display()
        ));
    }
    Ok(())
}

const DEPENDENT_MULTICALL_SERVICES: &[&str] = &[
    "supacloud-worker-supervisor.service",
    "supacloud-opsd.service",
    "supacloud-data-gateway.service",
    "supacloud-edge-gateway.service",
    "supacloud-jit-gateway.service",
];

const WORKER_SUPERVISOR_UNIT_PATH: &str =
    "/etc/systemd/system/supacloud-worker-supervisor.service";
const WORKER_SUPERVISOR_MIN_COMPAT_EPOCH_FLOOR: u32 = 2;

/// Converges legacy `Environment=EDGE_RUNTIME_MIN_COMPAT_EPOCH=<n>` values below the
/// retired epoch floor (`2`) so `supacloud-worker-supervisor.service` does not panic
/// after upgrading an existing host.
fn converge_worker_supervisor_compat_epoch(unit_path: &Path) -> Result<bool, String> {
    let meta = match fs::symlink_metadata(unit_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => {
            return Err(format!(
                "inspect {}: {err}",
                unit_path.display()
            ));
        }
    };
    if !meta.file_type().is_file() || meta.file_type().is_symlink() {
        return Ok(false);
    }
    let content = fs::read_to_string(unit_path)
        .map_err(|e| format!("read {}: {e}", unit_path.display()))?;
    let mut changed = false;
    let mut output = String::with_capacity(content.len());
    for segment in content.split_inclusive('\n') {
        let (line, newline) = match segment.strip_suffix('\n') {
            Some(stripped) => (stripped, "\n"),
            None => (segment, ""),
        };
        let trimmed = line.trim();
        let raw_val = trimmed
            .strip_prefix("Environment=EDGE_RUNTIME_MIN_COMPAT_EPOCH=")
            .or_else(|| trimmed.strip_prefix("Environment=\"EDGE_RUNTIME_MIN_COMPAT_EPOCH="))
            .map(|v| v.trim().trim_end_matches('"'));
        if let Some(val) = raw_val {
            if let Ok(parsed) = val.parse::<u32>() {
                if parsed < WORKER_SUPERVISOR_MIN_COMPAT_EPOCH_FLOOR {
                    output.push_str(&format!(
                        "Environment=EDGE_RUNTIME_MIN_COMPAT_EPOCH={WORKER_SUPERVISOR_MIN_COMPAT_EPOCH_FLOOR}"
                    ));
                    output.push_str(newline);
                    changed = true;
                    continue;
                }
            }
        }
        output.push_str(segment);
    }
    if !changed {
        return Ok(false);
    }
    let temp = PathBuf::from(format!(
        "{}.upgrade-{}",
        unit_path.display(),
        Uuid::new_v4()
    ));
    fs::write(&temp, output.as_bytes())
        .map_err(|e| format!("write {}: {e}", temp.display()))?;
    fs::set_permissions(&temp, fs::Permissions::from_mode(0o644))
        .map_err(|e| format!("chmod {}: {e}", temp.display()))?;
    if let Err(err) = fs::rename(&temp, unit_path) {
        let _ = fs::remove_file(&temp);
        return Err(format!("replace {}: {err}", unit_path.display()));
    }
    Ok(true)
}

impl BinaryBackupState {
    fn new(target_path: &Path, run_id: &str) -> Self {
        let backup_path = PathBuf::from(format!("{}.bak-{run_id}", target_path.display()));
        let linked_paths = discover_peer_hardlinks(target_path);
        Self {
            target_path: target_path.to_path_buf(),
            had_target: target_path.exists(),
            backup_path,
            backup_ready: false,
            activated: false,
            linked_paths,
        }
    }

    fn backup_current(&mut self) -> Result<(), String> {
        if !self.had_target || self.backup_ready {
            return Ok(());
        }
        fs::copy(&self.target_path, &self.backup_path).map_err(|e| e.to_string())?;
        fs::set_permissions(&self.backup_path, fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
        self.backup_ready = true;
        Ok(())
    }

    fn activate(&mut self, staged: &Path) -> Result<(), String> {
        self.backup_current()?;
        fs::rename(staged, &self.target_path).map_err(|e| e.to_string())?;
        self.activated = true;
        fs::set_permissions(&self.target_path, fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
        let run_id = self
            .backup_path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.rsplit_once(".bak-").map(|(_, id)| id.to_owned()))
            .unwrap_or_else(|| "upgrade".to_owned());
        for peer in &self.linked_paths {
            replace_with_hardlink(&self.target_path, peer, &run_id)?;
        }
        Ok(())
    }

    fn restore(&mut self) -> Result<(), String> {
        if !self.activated {
            return Ok(());
        }
        if self.backup_ready && self.backup_path.is_file() {
            let restore_path = PathBuf::from(format!(
                "{}.restore-{}",
                self.target_path.display(),
                Uuid::new_v4()
            ));
            fs::copy(&self.backup_path, &restore_path).map_err(|e| e.to_string())?;
            fs::set_permissions(&restore_path, fs::Permissions::from_mode(0o755))
                .map_err(|e| e.to_string())?;
            fs::rename(&restore_path, &self.target_path).map_err(|e| {
                let _ = fs::remove_file(&restore_path);
                e.to_string()
            })?;
            for peer in &self.linked_paths {
                replace_with_hardlink(&self.target_path, peer, "restore")?;
            }
        } else if !self.had_target {
            let _ = fs::remove_file(&self.target_path);
        }
        self.activated = false;
        Ok(())
    }

    fn cleanup_backup(&self) {
        if self.backup_ready {
            let _ = fs::remove_file(&self.backup_path);
        }
    }
}

#[derive(Clone)]
struct EdgePreflight {
    target_path: PathBuf,
    enabled_state: String,
}

async fn preflight_edge_runtime(
    env: &UpgradeEnvironment,
    require_edge: bool,
) -> Result<Option<EdgePreflight>, String> {
    if env.edge_runtime_mode()? != "external" {
        if require_edge {
            return Err(
                "Edge Runtime component upgrade supports persisted external mode only".to_owned(),
            );
        }
        return Ok(None);
    }
    if !edge_runtime_service_installed().await {
        if require_edge {
            return Err(format!(
                "{EDGE_RUNTIME_SERVICE_UNIT} is not installed for Edge Runtime upgrade"
            ));
        }
        return Ok(None);
    }
    let active = inspect_active_systemd_binary(EDGE_RUNTIME_SERVICE_UNIT).await?;
    if !EDGE_RUNTIME_ALLOWED_TARGETS.contains(&active.exec_start_path.as_str()) {
        return Err(format!(
            "Unsafe Edge Runtime upgrade target: {}",
            active.exec_start_path
        ));
    }
    if active.executable_path != active.exec_start_path {
        return Err(format!(
            "{EDGE_RUNTIME_SERVICE_UNIT} runs {}; expected {}",
            active.executable_path, active.exec_start_path
        ));
    }
    let enabled_state = read_systemd_enabled_state(EDGE_RUNTIME_SERVICE_UNIT).await?;
    Ok(Some(EdgePreflight {
        target_path: PathBuf::from(active.exec_start_path),
        enabled_state,
    }))
}

async fn preflight_management_runtime() -> Result<ActiveSystemdBinary, String> {
    let active = inspect_active_systemd_binary(MANAGEMENT_SERVICE_UNIT).await?;
    if active.exec_start_path != MANAGEMENT_BINARY_PATH
        || active.executable_path != MANAGEMENT_BINARY_PATH
    {
        return Err(format!(
            "Refusing to migrate: {MANAGEMENT_SERVICE_UNIT} ExecStart is {} and active executable is {}; upgrade target is {MANAGEMENT_BINARY_PATH}",
            active.exec_start_path, active.executable_path
        ));
    }
    Ok(active)
}

struct TransactionState {
    owner: PrivilegedHelperOwner,
    web_owner: WebConsoleOwner,
    management_env_path: PathBuf,
    target_version: String,
    expected_management_sha: String,
    expected_edge_sha: Option<String>,
    safety_evidence: ControlPlaneUpgradeSafetyEvidence,
    management_backup: BinaryBackupState,
    management_staged: Option<PathBuf>,
    edge_backup: Option<BinaryBackupState>,
    edge_preflight: Option<EdgePreflight>,
    edge_staged: Option<PathBuf>,
    broker_staged: Option<StagedPrivilegedHelper>,
    launcher_staged: Option<StagedPrivilegedHelper>,
    broker_state: Option<EmbeddedPrivilegedHelperActivationState>,
    launcher_state: Option<EmbeddedPrivilegedHelperActivationState>,
    env_snapshot: Option<FileSnapshot>,
    layout_migration: Option<WebConsoleLayoutMigrationState>,
    staged_web: Option<StagedWebConsole>,
    web_link: Option<WebConsoleLinkActivationState>,
    edge_service_installed: bool,
    edge_service_used: bool,
}

impl TransactionState {
    fn cleanup_staged(&mut self) {
        if let Some(path) = self.management_staged.take() {
            cleanup_staged_path(&path);
        }
        if let Some(path) = self.edge_staged.take() {
            cleanup_staged_path(&path);
        }
        if let Some(staged) = self.broker_staged.take() {
            cleanup_staged_path(Path::new(&staged.path));
        }
        if let Some(staged) = self.launcher_staged.take() {
            cleanup_staged_path(Path::new(&staged.path));
        }
        if let Some(link) = &self.web_link {
            let _ = fs::remove_file(&link.next_link);
        }
    }

    fn cleanup_backups(&mut self) {
        self.management_backup.cleanup_backup();
        if let Some(edge) = &self.edge_backup {
            edge.cleanup_backup();
        }
        if let Some(state) = &mut self.broker_state {
            let spec = systemd_unit_broker_spec();
            let _ = cleanup_embedded_privileged_helper_backup(&spec, state, self.owner);
        }
        if let Some(state) = &mut self.launcher_state {
            let spec = postrust_launcher_spec();
            let _ = cleanup_embedded_privileged_helper_backup(&spec, state, self.owner);
        }
        if let Some(migration) = &self.layout_migration {
            if migration.migrated {
                if let Some(legacy) = &migration.legacy_dir {
                    let _ = fs::remove_dir_all(legacy);
                }
            }
        }
    }

    async fn rollback(&mut self, env: &UpgradeEnvironment) -> Vec<String> {
        let mut failures = Vec::new();
        if let Some(link) = &mut self.web_link {
            if let Err(error) = restore_web_console_link(link) {
                failures.push(format!("restore Web Console current target: {error}"));
            }
        }
        if let Some(migration) = &mut self.layout_migration {
            if let Err(error) = restore_web_console_layout(migration) {
                failures.push(format!("restore Web Console legacy layout: {error}"));
            }
        }
        if let Err(error) = self.management_backup.restore() {
            failures.push(format!("restore Management binary: {error}"));
        }
        if let Some(edge) = &mut self.edge_backup {
            if let Err(error) = edge.restore() {
                failures.push(format!("restore Edge Runtime binary: {error}"));
            }
        }
        if let Some(state) = &mut self.broker_state {
            let spec = systemd_unit_broker_spec();
            if let Err(error) = restore_embedded_privileged_helper(&spec, state, self.owner) {
                failures.push(format!("restore systemd-unit helper: {error}"));
            }
        }
        if let Some(state) = &mut self.launcher_state {
            let spec = postrust_launcher_spec();
            if let Err(error) = restore_embedded_privileged_helper(&spec, state, self.owner) {
                failures.push(format!("restore Postrust launcher: {error}"));
            }
        }
        if let Some(snapshot) = &self.env_snapshot {
            if let Err(error) = restore_file_snapshot(snapshot) {
                failures.push(format!("restore Management environment: {error}"));
            }
        }
        self.cleanup_staged();
        if let Some(staged) = &self.staged_web {
            cleanup_staged_web_console(staged);
        }
        if self.management_backup.activated
            || self.edge_backup.as_ref().is_some_and(|edge| edge.activated)
            || self.broker_state.is_some()
            || self.launcher_state.is_some()
        {
            if let Err(error) = reload_systemd_units().await {
                failures.push(format!("reload systemd units: {error}"));
            }
            if let Err(error) = restart_service(MANAGEMENT_SERVICE_UNIT).await {
                failures.push(format!("restart restored Management service: {error}"));
            }
            if self.edge_service_used {
                if let Err(error) = restart_service(EDGE_RUNTIME_SERVICE_UNIT).await {
                    failures.push(format!("restart restored Edge Runtime service: {error}"));
                }
            }
            for unit in DEPENDENT_MULTICALL_SERVICES {
                if service_is_active(unit).await {
                    if let Err(error) = restart_service(unit).await {
                        failures.push(format!("restart restored {unit}: {error}"));
                    }
                }
            }
            if let Err(error) = wait_for_upgrade_health(env, self.edge_service_used).await {
                failures.push(format!("verify restored services: {error}"));
            }
        }
        failures
    }
}

pub async fn execute_verified_upgrade(
    env: &UpgradeEnvironment,
    bundle: &PreparedUpgradeBundle,
) -> Result<UpgradeOutcome, String> {
    require_root()?;
    verify_backup_privilege_drop_preflight()?;
    preflight_management_runtime().await?;
    let edge_requested = bundle.edge_runtime_version.is_some();
    let edge_preflight = preflight_edge_runtime(env, edge_requested).await?;
    if edge_requested && edge_preflight.is_none() {
        return Err("Edge Runtime preflight is unavailable".to_owned());
    }
    let edge_service_installed = edge_runtime_service_installed().await;

    let management_version = bundle.management_version.clone();
    let management_binary_name = bundle.management_binary_name();
    let management_asset = bundle
        .verified
        .management
        .asset_paths
        .get(&management_binary_name)
        .ok_or_else(|| "Verified management binary missing from asset map".to_owned())?;
    let expected_management_sha = sha256_file_hex(Path::new(management_asset))?;
    let edge_binary_name = bundle.edge_binary_name();
    let (edge_asset, expected_edge_sha) = match &bundle.verified.edge_runtime {
        Some(edge) => {
            let asset = edge
                .asset_paths
                .get(&edge_binary_name)
                .ok_or_else(|| "Verified Edge Runtime binary missing from asset map".to_owned())?;
            validate_elf_binary_artifact(Path::new(asset))?;
            (
                Some(asset.clone()),
                Some(sha256_file_hex(Path::new(asset))?),
            )
        }
        None => (None, None),
    };
    let database_url = env.database_url()?;
    let backup_root = env.backup_root();
    let (_fp, _snapshot, safety_evidence) =
        execute_control_plane_upgrade_preflight_and_backup(database_url, Path::new(backup_root))
            .await?;

    let run_id = Uuid::new_v4().to_string();
    let owner = PrivilegedHelperOwner::default();
    let mut state = TransactionState {
        owner,
        web_owner: WebConsoleOwner {
            uid: owner.uid,
            gid: owner.gid,
        },
        management_env_path: env.management_env_path().to_path_buf(),
        target_version: management_version.clone(),
        expected_management_sha,
        expected_edge_sha,
        safety_evidence,
        management_backup: BinaryBackupState::new(Path::new(MANAGEMENT_BINARY_PATH), &run_id),
        management_staged: None,
        edge_backup: edge_preflight
            .as_ref()
            .map(|preflight| BinaryBackupState::new(&preflight.target_path, &run_id)),
        edge_preflight,
        edge_staged: None,
        broker_staged: None,
        launcher_staged: None,
        broker_state: None,
        launcher_state: None,
        env_snapshot: None,
        layout_migration: None,
        staged_web: None,
        web_link: None,
        edge_service_installed,
        edge_service_used: false,
    };

    if let Err(error) = run_transaction(
        &mut state,
        bundle,
        env,
        &run_id,
        edge_asset,
        management_asset,
    )
    .await
    {
        state.cleanup_staged();
        let rollback_failures = state.rollback(env).await;
        state.cleanup_staged();
        if rollback_failures.is_empty() {
            return Err(error);
        }
        return Err(format!(
            "{error}; rollback incomplete: {}",
            rollback_failures.join("; ")
        ));
    }

    let web_console_release = state
        .staged_web
        .as_ref()
        .map(|staged| staged.release_dir.clone())
        .unwrap_or_default();
    let edge_target = state
        .edge_preflight
        .as_ref()
        .map(|preflight| preflight.target_path.clone());
    state.cleanup_backups();
    Ok(UpgradeOutcome {
        target_version: management_version,
        edge_runtime_version: bundle.edge_runtime_version.clone(),
        safety_evidence: state.safety_evidence.clone(),
        management_sha256: state.expected_management_sha.clone(),
        web_console_release,
        edge_target,
    })
}

async fn run_transaction(
    state: &mut TransactionState,
    bundle: &PreparedUpgradeBundle,
    env: &UpgradeEnvironment,
    run_id: &str,
    edge_asset: Option<String>,
    management_asset: &str,
) -> Result<(), String> {
    let staged_management = stage_binary_copy(
        Path::new(management_asset),
        Path::new(MANAGEMENT_BINARY_PATH),
        run_id,
    )?;
    state.management_staged = Some(staged_management.clone());
    validate_staged_management_binary(&staged_management, &state.target_version).await?;
    verify_staged_secret_envelopes(&staged_management, env).await?;

    let broker_spec = systemd_unit_broker_spec();
    let staged_broker =
        stage_embedded_privileged_helper(&broker_spec, None, Some(run_id), state.owner)?;
    state.broker_staged = Some(staged_broker.clone());
    let launcher_spec = postrust_launcher_spec();
    let staged_launcher =
        stage_embedded_privileged_helper(&launcher_spec, None, Some(run_id), state.owner)?;
    state.launcher_staged = Some(staged_launcher.clone());

    if let (Some(edge_asset), Some(preflight)) = (edge_asset, state.edge_preflight.clone()) {
        let staged_edge =
            stage_binary_copy(Path::new(&edge_asset), &preflight.target_path, run_id)?;
        state.edge_staged = Some(staged_edge);
    }

    let web_asset = bundle
        .verified
        .management
        .asset_paths
        .get(WEB_CONSOLE_ASSET)
        .ok_or_else(|| "Verified Web Console archive missing from asset map".to_owned())?;
    let current_link = Path::new(WEB_CONSOLE_CURRENT_LINK);
    let releases_dir = Path::new(WEB_CONSOLE_RELEASES_DIR);
    let layout_migration = prepare_web_console_layout(current_link, releases_dir, state.web_owner)?;
    state.layout_migration = Some(layout_migration);
    let staged_web = stage_web_console_archive(
        Path::new(web_asset),
        &format!("management-api-v{}", state.target_version),
        releases_dir,
        state.web_owner,
    )?;
    state.staged_web = Some(staged_web.clone());
    let web_link = prepare_web_console_link_activation(
        current_link,
        &staged_web.release_dir,
        state.web_owner,
    )?;
    state.web_link = Some(web_link);

    let env_snapshot = capture_file_snapshot(&state.management_env_path)?;
    upsert_env_file_value(
        &state.management_env_path,
        "WEB_CONSOLE_DIR",
        WEB_CONSOLE_CURRENT_LINK,
    )?;
    state.env_snapshot = Some(env_snapshot);

    state.broker_state = Some(activate_embedded_privileged_helper(
        &broker_spec,
        &staged_broker,
        None,
        Some(run_id),
        state.owner,
        true,
    )?);
    state.broker_staged = None;
    state.launcher_state = Some(activate_embedded_privileged_helper(
        &launcher_spec,
        &staged_launcher,
        None,
        Some(run_id),
        state.owner,
        false,
    )?);
    state.launcher_staged = None;

    let staged_management = state
        .management_staged
        .as_ref()
        .cloned()
        .ok_or_else(|| "Staged Management binary is missing".to_owned())?;
    state.management_backup.activate(&staged_management)?;
    state.management_staged = None;

    if let Some(staged_edge) = state.edge_staged.clone() {
        let edge = state
            .edge_backup
            .as_mut()
            .ok_or_else(|| "Edge Runtime backup state is unavailable".to_owned())?;
        edge.activate(&staged_edge)?;
        state.edge_staged = None;
    }

    if let Some(link) = &mut state.web_link {
        activate_web_console_link(link)?;
    } else {
        return Err("Web Console activation state is unavailable".to_owned());
    }

    let _ = converge_worker_supervisor_compat_epoch(Path::new(WORKER_SUPERVISOR_UNIT_PATH))?;
    reload_systemd_units().await?;
    restart_service(MANAGEMENT_SERVICE_UNIT).await?;
    let restart_edge = state.edge_service_installed;
    if restart_edge {
        restart_service(EDGE_RUNTIME_SERVICE_UNIT).await?;
        state.edge_service_used = true;
    }
    for unit in DEPENDENT_MULTICALL_SERVICES {
        if service_is_active(unit).await {
            restart_service(unit).await?;
        }
    }
    wait_for_upgrade_health(env, restart_edge).await?;

    let management_active = inspect_active_systemd_binary(MANAGEMENT_SERVICE_UNIT).await?;
    if management_active.exec_start_path != MANAGEMENT_BINARY_PATH
        || management_active.executable_path != MANAGEMENT_BINARY_PATH
    {
        return Err("Post-upgrade Management service executable path changed".to_owned());
    }
    if management_active.sha256 != state.expected_management_sha {
        return Err(
            "Post-upgrade Management service is running an unexpected binary SHA-256".to_owned(),
        );
    }
    verify_installed_embedded_privileged_helper(&broker_spec, None, state.owner)?;
    verify_installed_embedded_privileged_helper(&launcher_spec, None, state.owner)?;

    if let Some(preflight) = state.edge_preflight.clone() {
        if state.expected_edge_sha.is_some() {
            let active = inspect_active_systemd_binary(EDGE_RUNTIME_SERVICE_UNIT).await?;
            if active.exec_start_path != preflight.target_path.to_string_lossy()
                || active.executable_path != preflight.target_path.to_string_lossy()
            {
                return Err(
                    "Post-upgrade Edge Runtime active target changed from the verified target"
                        .to_owned(),
                );
            }
            if active.sha256 != state.expected_edge_sha.clone().unwrap_or_default() {
                return Err(
                    "Post-upgrade Edge Runtime active SHA-256 does not match the staged release"
                        .to_owned(),
                );
            }
            let enabled_state = read_systemd_enabled_state(EDGE_RUNTIME_SERVICE_UNIT).await?;
            if enabled_state != preflight.enabled_state {
                return Err(format!(
                    "Edge Runtime enabled state changed from {} to {enabled_state}",
                    preflight.enabled_state
                ));
            }
        }
    }
    if let (Some(link), Some(staged)) = (&state.web_link, &state.staged_web) {
        if link.activated {
            verify_activated_web_console(&link.current_link, staged, state.web_owner)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::MetadataExt;
    use tempfile::tempdir;

    #[test]
    fn activates_and_restores_hardlinked_multicall_personalities() {
        let tmp = tempdir().unwrap();
        let target = tmp.path().join("supacloud");
        let peer = tmp.path().join("supacloud-opsd");
        fs::write(&target, b"old-binary").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
        fs::hard_link(&target, &peer).unwrap();
        let staged = tmp.path().join("staged");
        fs::write(&staged, b"new-binary").unwrap();
        fs::set_permissions(&staged, fs::Permissions::from_mode(0o755)).unwrap();

        let mut state = BinaryBackupState::new(&target, "run1");
        assert_eq!(state.linked_paths, vec![peer.clone()]);
        state.activate(&staged).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new-binary");
        assert_eq!(fs::read(&peer).unwrap(), b"new-binary");
        assert_eq!(
            fs::symlink_metadata(&target).unwrap().ino(),
            fs::symlink_metadata(&peer).unwrap().ino()
        );

        state.restore().unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"old-binary");
        assert_eq!(fs::read(&peer).unwrap(), b"old-binary");
        assert_eq!(
            fs::symlink_metadata(&target).unwrap().ino(),
            fs::symlink_metadata(&peer).unwrap().ino()
        );
        state.cleanup_backup();
        assert!(!state.backup_path.exists());
    }

    #[test]
    fn converges_retired_worker_supervisor_compat_epoch_floor() {
        let tmp = tempdir().unwrap();
        let unit = tmp.path().join("supacloud-worker-supervisor.service");
        assert!(!converge_worker_supervisor_compat_epoch(&unit).unwrap());

        fs::write(
            &unit,
            "[Service]\nEnvironment=EDGE_RUNTIME_MIN_COMPAT_EPOCH=1\nEnvironment=EDGE_RUNTIME_MAX_COMPAT_EPOCH=2\n",
        )
        .unwrap();
        assert!(converge_worker_supervisor_compat_epoch(&unit).unwrap());
        let updated = fs::read_to_string(&unit).unwrap();
        assert!(updated.contains("Environment=EDGE_RUNTIME_MIN_COMPAT_EPOCH=2\n"));
        assert!(updated.contains("Environment=EDGE_RUNTIME_MAX_COMPAT_EPOCH=2\n"));
        assert!(!converge_worker_supervisor_compat_epoch(&unit).unwrap());
    }
}
