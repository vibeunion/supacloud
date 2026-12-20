//! Embedded privileged helper lifecycle (`systemd-unit` & `postrust-launcher`).
//!
//! Replaces `packages/management-api/src/{embedded-privileged-helper,embedded-systemd-unit-broker,embedded-postrust-launcher}.ts`
//! and `packages/management-api/src/services/systemd-unit-broker-maintenance.ts`
//! using 100% safe `#![forbid(unsafe_code)]` Rust and fd-pinned `rustix::fs` operations.

use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::LazyLock;
use tokio::process::Command;
use uuid::Uuid;

pub const SYSTEMD_UNIT_BROKER_TARGET: &str = "/usr/local/libexec/supacloud/systemd-unit";
pub const POSTRUST_LAUNCHER_TARGET: &str = "/usr/local/libexec/supacloud/postrust-launcher";

pub const EMBEDDED_SYSTEMD_UNIT_BROKER_SOURCE: &str =
    include_str!("../../../scripts/lib/systemd_unit_broker.sh");
pub const EMBEDDED_POSTRUST_LAUNCHER_SOURCE: &str =
    include_str!("../../../scripts/lib/postrust_launcher.sh");

static SYSTEMD_UNIT_BROKER_SHA256: LazyLock<String> =
    LazyLock::new(|| sha256_hex(EMBEDDED_SYSTEMD_UNIT_BROKER_SOURCE.as_bytes()));
static POSTRUST_LAUNCHER_SHA256: LazyLock<String> =
    LazyLock::new(|| sha256_hex(EMBEDDED_POSTRUST_LAUNCHER_SOURCE.as_bytes()));
static MANAGED_FAILED_UNIT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^supacloud-systemd-unit@[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.service$")
        .expect("managed failed unit regex")
});

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn embedded_systemd_unit_broker_sha256() -> &'static str {
    SYSTEMD_UNIT_BROKER_SHA256.as_str()
}

pub fn embedded_postrust_launcher_sha256() -> &'static str {
    POSTRUST_LAUNCHER_SHA256.as_str()
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrivilegedHelperOwner {
    pub uid: u32,
    pub gid: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivilegedHelperIdentity {
    #[serde(skip)]
    pub content: Vec<u8>,
    pub dev: u64,
    pub ino: u64,
    pub uid: u32,
    pub gid: u32,
    pub mode: u32,
    pub sha256: String,
}

impl PrivilegedHelperIdentity {
    pub fn same_identity(&self, other: &Self) -> bool {
        self.dev == other.dev
            && self.ino == other.ino
            && self.uid == other.uid
            && self.gid == other.gid
            && self.mode == other.mode
            && self.sha256 == other.sha256
    }
}

#[derive(Debug, Clone)]
pub struct EmbeddedPrivilegedHelperSpec {
    pub label: &'static str,
    pub source: &'static str,
    pub sha256: &'static str,
    pub staged_label: &'static str,
    pub target_path: &'static str,
}

pub fn systemd_unit_broker_spec() -> EmbeddedPrivilegedHelperSpec {
    EmbeddedPrivilegedHelperSpec {
        label: "Privileged systemd-unit helper",
        source: EMBEDDED_SYSTEMD_UNIT_BROKER_SOURCE,
        sha256: embedded_systemd_unit_broker_sha256(),
        staged_label: "Staged privileged systemd-unit helper",
        target_path: SYSTEMD_UNIT_BROKER_TARGET,
    }
}

pub fn postrust_launcher_spec() -> EmbeddedPrivilegedHelperSpec {
    EmbeddedPrivilegedHelperSpec {
        label: "Postrust launcher",
        source: EMBEDDED_POSTRUST_LAUNCHER_SOURCE,
        sha256: embedded_postrust_launcher_sha256(),
        staged_label: "Staged Postrust launcher",
        target_path: POSTRUST_LAUNCHER_TARGET,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedPrivilegedHelper {
    pub path: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedPrivilegedHelperActivationState {
    pub target_path: String,
    pub backup_path: String,
    pub previous: Option<PrivilegedHelperIdentity>,
    pub activated_identity: PrivilegedHelperIdentity,
    pub backup_ready: bool,
    pub activated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum EnsureSystemdUnitBrokerResult {
    Verified,
    Repaired,
    Skipped { reason: String },
}

#[cfg(unix)]
fn assert_owner(
    uid: u32,
    gid: u32,
    owner: PrivilegedHelperOwner,
    label: &str,
) -> Result<(), String> {
    if uid != owner.uid || gid != owner.gid {
        return Err(format!(
            "{label} must be owned by uid {} and gid {}",
            owner.uid, owner.gid
        ));
    }
    Ok(())
}

#[cfg(unix)]
pub fn read_optional_privileged_helper_identity(
    file_path: &str,
    owner: PrivilegedHelperOwner,
    expected_mode: u32,
    label: &str,
) -> Result<Option<PrivilegedHelperIdentity>, String> {
    use rustix::fs::{fstat, openat, FileType, Mode, OFlags, CWD};
    use std::os::unix::fs::MetadataExt;

    let before = match fs::symlink_metadata(file_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    if !before.file_type().is_file() || before.file_type().is_symlink() || before.nlink() != 1 {
        return Err(format!(
            "{label} must be a direct regular file with one link"
        ));
    }
    assert_owner(before.uid(), before.gid(), owner, label)?;
    if (before.mode() & 0o7777) != expected_mode {
        return Err(format!("{label} mode must be exactly 0{expected_mode:o}"));
    }

    let fd = openat(
        CWD,
        file_path,
        OFlags::RDONLY | OFlags::NOFOLLOW,
        Mode::empty(),
    )
    .map_err(|e| e.to_string())?;
    let opened = fstat(&fd).map_err(|e| e.to_string())?;
    let opened_type = FileType::from_raw_mode(opened.st_mode);
    if opened.st_dev as u64 != before.dev()
        || opened.st_ino as u64 != before.ino()
        || !opened_type.is_file()
        || opened.st_nlink as u64 != 1
    {
        return Err(format!("{label} changed during identity capture"));
    }
    assert_owner(opened.st_uid, opened.st_gid, owner, label)?;
    let opened_mode = (opened.st_mode as u32) & 0o7777;
    if opened_mode != expected_mode {
        return Err(format!("{label} mode must be exactly 0{expected_mode:o}"));
    }

    let mut file = std::fs::File::from(fd);
    let mut content = Vec::new();
    file.read_to_end(&mut content).map_err(|e| e.to_string())?;
    let after = fstat(&file).map_err(|e| e.to_string())?;
    if after.st_dev != opened.st_dev
        || after.st_ino != opened.st_ino
        || after.st_size as usize != content.len()
        || after.st_mtime != opened.st_mtime
        || after.st_mtime_nsec != opened.st_mtime_nsec
        || after.st_ctime != opened.st_ctime
        || after.st_ctime_nsec != opened.st_ctime_nsec
    {
        return Err(format!("{label} changed while it was read"));
    }

    let sha256 = sha256_hex(&content);
    Ok(Some(PrivilegedHelperIdentity {
        content,
        dev: opened.st_dev as u64,
        ino: opened.st_ino as u64,
        uid: opened.st_uid,
        gid: opened.st_gid,
        mode: opened_mode,
        sha256,
    }))
}

pub fn read_privileged_helper_identity(
    file_path: &str,
    owner: PrivilegedHelperOwner,
    expected_mode: u32,
    label: &str,
) -> Result<PrivilegedHelperIdentity, String> {
    match read_optional_privileged_helper_identity(file_path, owner, expected_mode, label)? {
        Some(id) => Ok(id),
        None => Err(format!("{label} is missing: {file_path}")),
    }
}

#[cfg(unix)]
fn assert_direct_parent_directory(
    file_path: &str,
    owner: PrivilegedHelperOwner,
    label: &str,
) -> Result<String, String> {
    use std::os::unix::fs::MetadataExt;
    let parent = Path::new(file_path)
        .parent()
        .ok_or_else(|| format!("{label} parent must be a direct directory"))?;
    let stats = fs::symlink_metadata(parent).map_err(|e| e.to_string())?;
    if !stats.file_type().is_dir() || stats.file_type().is_symlink() {
        return Err(format!("{label} parent must be a direct directory"));
    }
    assert_owner(stats.uid(), stats.gid(), owner, &format!("{label} parent"))?;
    if (stats.mode() & 0o022) != 0 {
        return Err(format!(
            "{label} parent must not be group- or world-writable"
        ));
    }
    Ok(parent.to_string_lossy().into_owned())
}

#[cfg(unix)]
fn write_exclusive_file(
    file_path: &str,
    content: &[u8],
    mode: u32,
    owner: PrivilegedHelperOwner,
    label: &str,
) -> Result<(), String> {
    use rustix::fs::{fchmod, fchown, fsync, openat, Gid, Mode, OFlags, Uid, CWD};

    let fd = openat(
        CWD,
        file_path,
        OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY | OFlags::NOFOLLOW,
        Mode::from_raw_mode(0o600),
    )
    .map_err(|e| e.to_string())?;

    let write_res = (|| -> Result<(), String> {
        let mut f = std::fs::File::from(fd);
        f.write_all(content).map_err(|e| e.to_string())?;
        fchmod(&f, Mode::from_raw_mode(mode as rustix::fs::RawMode)).map_err(|e| e.to_string())?;
        let current_uid = rustix::process::getuid().as_raw();
        let current_gid = rustix::process::getgid().as_raw();
        if current_uid != owner.uid || current_gid != owner.gid {
            fchown(
                &f,
                Some(Uid::from_raw(owner.uid)),
                Some(Gid::from_raw(owner.gid)),
            )
            .map_err(|e| e.to_string())?;
        }
        fsync(&f).map_err(|e| e.to_string())?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(file_path);
        return Err(err);
    }
    let _ = read_privileged_helper_identity(file_path, owner, mode, label)?;
    Ok(())
}

#[cfg(unix)]
pub fn fsync_directory(directory: &str) -> Result<(), String> {
    use rustix::fs::{fsync, openat, Mode, OFlags, CWD};
    let fd = openat(CWD, directory, OFlags::RDONLY, Mode::empty()).map_err(|e| e.to_string())?;
    fsync(&fd).map_err(|e| e.to_string())
}

pub fn stage_embedded_privileged_helper(
    helper: &EmbeddedPrivilegedHelperSpec,
    target_path: Option<&str>,
    run_id: Option<&str>,
    owner: PrivilegedHelperOwner,
) -> Result<StagedPrivilegedHelper, String> {
    let target = target_path.unwrap_or(helper.target_path);
    assert_direct_parent_directory(target, owner, helper.label)?;
    let generated_run_id = Uuid::new_v4().to_string();
    let rid = run_id.unwrap_or(&generated_run_id);
    let staged_path = format!("{target}.new-{rid}");
    write_exclusive_file(
        &staged_path,
        helper.source.as_bytes(),
        0o755,
        owner,
        helper.staged_label,
    )?;
    let staged =
        match read_privileged_helper_identity(&staged_path, owner, 0o755, helper.staged_label) {
            Ok(s) => s,
            Err(err) => {
                let _ = fs::remove_file(&staged_path);
                return Err(err);
            }
        };
    if staged.sha256 != helper.sha256 {
        let _ = fs::remove_file(&staged_path);
        return Err(format!(
            "{} digest does not match the embedded release artifact",
            helper.staged_label
        ));
    }
    Ok(StagedPrivilegedHelper {
        path: staged_path,
        sha256: staged.sha256,
    })
}

pub fn verify_installed_embedded_privileged_helper(
    helper: &EmbeddedPrivilegedHelperSpec,
    target_path: Option<&str>,
    owner: PrivilegedHelperOwner,
) -> Result<PrivilegedHelperIdentity, String> {
    let target = target_path.unwrap_or(helper.target_path);
    let identity = read_privileged_helper_identity(target, owner, 0o755, helper.label)?;
    if identity.sha256 != helper.sha256 {
        return Err(format!(
            "{} digest does not match the Management release",
            helper.label
        ));
    }
    Ok(identity)
}

pub fn activate_embedded_privileged_helper(
    helper: &EmbeddedPrivilegedHelperSpec,
    staged: &StagedPrivilegedHelper,
    target_path: Option<&str>,
    run_id: Option<&str>,
    owner: PrivilegedHelperOwner,
    require_existing_previous: bool,
) -> Result<EmbeddedPrivilegedHelperActivationState, String> {
    let target = target_path.unwrap_or(helper.target_path);
    let parent = assert_direct_parent_directory(target, owner, helper.label)?;
    let generated_run_id = Uuid::new_v4().to_string();
    let rid = run_id.unwrap_or(&generated_run_id);

    let previous = if require_existing_previous {
        Some(read_privileged_helper_identity(
            target,
            owner,
            0o755,
            helper.label,
        )?)
    } else {
        read_optional_privileged_helper_identity(target, owner, 0o755, helper.label)?
    };

    let staged_identity =
        read_privileged_helper_identity(&staged.path, owner, 0o755, helper.staged_label)?;
    if staged_identity.sha256 != staged.sha256 || staged_identity.sha256 != helper.sha256 {
        return Err(format!(
            "{} identity changed before activation",
            helper.staged_label
        ));
    }

    let backup_path = format!("{target}.bak-{rid}");
    let mut state = EmbeddedPrivilegedHelperActivationState {
        target_path: target.to_owned(),
        backup_path: backup_path.clone(),
        previous: previous.clone(),
        activated_identity: staged_identity.clone(),
        backup_ready: false,
        activated: false,
    };

    if let Some(ref prev) = previous {
        write_exclusive_file(
            &backup_path,
            &prev.content,
            prev.mode,
            owner,
            &format!("{} rollback backup", helper.label),
        )?;
        let backup_id = read_privileged_helper_identity(
            &backup_path,
            owner,
            prev.mode,
            &format!("{} rollback backup", helper.label),
        )?;
        if backup_id.sha256 != prev.sha256 {
            let _ = fs::remove_file(&backup_path);
            return Err(format!("{} rollback backup digest mismatch", helper.label));
        }
        state.backup_ready = true;
    }

    let current_now = read_optional_privileged_helper_identity(
        target,
        owner,
        previous.as_ref().map(|p| p.mode).unwrap_or(0o755),
        helper.label,
    )?;
    let same_prev = match (&current_now, &previous) {
        (None, None) => true,
        (Some(a), Some(b)) => a.same_identity(b),
        _ => false,
    };
    if !same_prev {
        if state.backup_ready {
            let _ = fs::remove_file(&backup_path);
        }
        return Err(format!("{} changed before atomic activation", helper.label));
    }

    fs::rename(&staged.path, target).map_err(|e| e.to_string())?;
    state.activated = true;
    if let Err(err) = (|| -> Result<(), String> {
        fsync_directory(&parent)?;
        let installed = verify_installed_embedded_privileged_helper(helper, Some(target), owner)?;
        if !installed.same_identity(&state.activated_identity) {
            return Err(format!(
                "{} identity changed during activation",
                helper.label
            ));
        }
        Ok(())
    })() {
        let _ = restore_embedded_privileged_helper(helper, &mut state, owner);
        return Err(err);
    }

    Ok(state)
}

pub fn restore_embedded_privileged_helper(
    helper: &EmbeddedPrivilegedHelperSpec,
    state: &mut EmbeddedPrivilegedHelperActivationState,
    owner: PrivilegedHelperOwner,
) -> Result<(), String> {
    if !state.activated {
        return Ok(());
    }
    let parent = assert_direct_parent_directory(&state.target_path, owner, helper.label)?;
    let activated = read_privileged_helper_identity(
        &state.target_path,
        owner,
        state.activated_identity.mode,
        helper.label,
    )?;
    if !activated.same_identity(&state.activated_identity) {
        return Err(format!("{} changed before rollback", helper.label));
    }

    let Some(ref prev) = state.previous else {
        fs::remove_file(&state.target_path).map_err(|e| e.to_string())?;
        fsync_directory(&parent)?;
        if read_optional_privileged_helper_identity(&state.target_path, owner, 0o755, helper.label)?
            .is_some()
        {
            return Err(format!(
                "{} rollback removal read-back failed",
                helper.label
            ));
        }
        state.activated = false;
        return Ok(());
    };

    if !state.backup_ready {
        return Err(format!("{} rollback backup is unavailable", helper.label));
    }
    let backup = read_privileged_helper_identity(
        &state.backup_path,
        owner,
        prev.mode,
        &format!("{} rollback backup", helper.label),
    )?;
    if backup.sha256 != prev.sha256 {
        return Err(format!("{} rollback backup changed", helper.label));
    }

    let restore_path = format!("{}.restore-{}", state.target_path, Uuid::new_v4());
    write_exclusive_file(
        &restore_path,
        &backup.content,
        prev.mode,
        owner,
        &format!("{} restore file", helper.label),
    )?;
    let res = (|| -> Result<(), String> {
        fs::rename(&restore_path, &state.target_path).map_err(|e| e.to_string())?;
        fsync_directory(&parent)?;
        let restored =
            read_privileged_helper_identity(&state.target_path, owner, prev.mode, helper.label)?;
        if restored.sha256 != prev.sha256 {
            return Err(format!("{} rollback read-back failed", helper.label));
        }
        state.activated = false;
        Ok(())
    })();
    let _ = fs::remove_file(&restore_path);
    res
}

pub fn cleanup_embedded_privileged_helper_backup(
    helper: &EmbeddedPrivilegedHelperSpec,
    state: &mut EmbeddedPrivilegedHelperActivationState,
    owner: PrivilegedHelperOwner,
) -> Result<(), String> {
    let Some(ref prev) = state.previous else {
        return Ok(());
    };
    if !state.backup_ready {
        return Ok(());
    }
    let backup = read_privileged_helper_identity(
        &state.backup_path,
        owner,
        prev.mode,
        &format!("{} rollback backup", helper.label),
    )?;
    if backup.sha256 != prev.sha256 {
        return Err(format!(
            "{} rollback backup changed before cleanup",
            helper.label
        ));
    }
    fs::remove_file(&state.backup_path).map_err(|e| e.to_string())?;
    if let Some(parent) = Path::new(&state.backup_path).parent() {
        let _ = fsync_directory(&parent.to_string_lossy());
    }
    state.backup_ready = false;
    Ok(())
}

pub fn ensure_systemd_unit_broker_for_startup(
    target_path: Option<&str>,
    owner: PrivilegedHelperOwner,
    effective_uid_override: Option<u32>,
) -> Result<EnsureSystemdUnitBrokerResult, String> {
    let spec = systemd_unit_broker_spec();
    let target = target_path.unwrap_or(spec.target_path);
    if verify_installed_embedded_privileged_helper(&spec, Some(target), owner).is_ok() {
        return Ok(EnsureSystemdUnitBrokerResult::Verified);
    }
    let current_uid = effective_uid_override.unwrap_or_else(|| rustix::process::getuid().as_raw());
    if current_uid != 0 && effective_uid_override.is_none() {
        let verify_err = verify_installed_embedded_privileged_helper(&spec, Some(target), owner)
            .err()
            .unwrap_or_else(|| "invalid helper".to_owned());
        return Ok(EnsureSystemdUnitBrokerResult::Skipped {
            reason: format!(
                "Privileged systemd-unit helper is invalid and startup repair requires root: {verify_err}"
            ),
        });
    }
    if effective_uid_override.is_some_and(|u| u != 0 && u != owner.uid) {
        return Ok(EnsureSystemdUnitBrokerResult::Skipped {
            reason: "Privileged systemd-unit helper is invalid and startup repair requires root"
                .to_owned(),
        });
    }

    let run_id = Uuid::new_v4().to_string();
    let staged = stage_embedded_privileged_helper(&spec, Some(target), Some(&run_id), owner)
        .map_err(|e| {
            format!(
                "Privileged systemd-unit helper is invalid and automatic repair failed: {e}. Re-run the SupaCloud upgrade transaction to restore {target}."
            )
        })?;

    let parent = Path::new(target)
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| Path::new("/").to_path_buf());
    let file_name = Path::new(target)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("systemd-unit");
    let backup_path = parent.join(format!(".{file_name}.bak-startup-{run_id}"));
    let mut previous_moved = false;

    let repair_res = (|| -> Result<(), String> {
        match fs::symlink_metadata(target) {
            Ok(existing) => {
                if existing.is_dir() {
                    return Err(format!(
                        "Privileged systemd-unit helper path is a directory: {target}"
                    ));
                }
                fs::rename(target, &backup_path).map_err(|e| e.to_string())?;
                previous_moved = true;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        if let Err(err) = (|| -> Result<(), String> {
            fs::rename(&staged.path, target).map_err(|e| e.to_string())?;
            let _ = verify_installed_embedded_privileged_helper(&spec, Some(target), owner)?;
            Ok(())
        })() {
            let _ = fs::remove_file(target);
            if previous_moved {
                let _ = fs::rename(&backup_path, target);
            }
            return Err(err);
        }
        if previous_moved {
            let _ = fs::remove_file(&backup_path);
        }
        Ok(())
    })();

    let _ = fs::remove_file(&staged.path);
    if !previous_moved {
        let _ = fs::remove_file(&backup_path);
    }

    repair_res.map_err(|e| {
        format!(
            "Privileged systemd-unit helper is invalid and automatic repair failed: {e}. Re-run the SupaCloud upgrade transaction to restore {target}."
        )
    })?;
    Ok(EnsureSystemdUnitBrokerResult::Repaired)
}

pub fn parse_failed_systemd_unit_broker_names(stdout: &str) -> Vec<String> {
    let mut set = BTreeSet::new();
    for line in stdout.lines() {
        if let Some(first) = line.trim_start_matches('●').split_whitespace().next() {
            if MANAGED_FAILED_UNIT_RE.is_match(first) {
                set.insert(first.to_owned());
            }
        }
    }
    set.into_iter().collect()
}

pub async fn cleanup_failed_systemd_unit_broker_jobs() -> Result<Vec<String>, String> {
    let listed = Command::new("systemctl")
        .args([
            "list-units",
            "--failed",
            "--plain",
            "--no-legend",
            "supacloud-systemd-unit@*",
        ])
        .output()
        .await
        .map_err(|e| format!("Unable to list failed systemd-unit broker jobs: {e}"))?;
    if !listed.status.success() {
        let stderr = String::from_utf8_lossy(&listed.stderr).trim().to_owned();
        return Err(format!(
            "Unable to list failed systemd-unit broker jobs: {}",
            if stderr.is_empty() {
                format!("exit {}", listed.status.code().unwrap_or(1))
            } else {
                stderr
            }
        ));
    }
    let stdout = String::from_utf8_lossy(&listed.stdout);
    let units = parse_failed_systemd_unit_broker_names(&stdout);
    if units.is_empty() {
        return Ok(Vec::new());
    }
    let reset = Command::new("systemctl")
        .arg("reset-failed")
        .args(&units)
        .output()
        .await
        .map_err(|e| format!("Unable to reset failed systemd-unit broker jobs: {e}"))?;
    if !reset.status.success() {
        let stderr = String::from_utf8_lossy(&reset.stderr).trim().to_owned();
        return Err(format!(
            "Unable to reset failed systemd-unit broker jobs: {}",
            if stderr.is_empty() {
                format!("exit {}", reset.status.code().unwrap_or(1))
            } else {
                stderr
            }
        ));
    }
    Ok(units)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use tempfile::tempdir;

    fn current_owner() -> PrivilegedHelperOwner {
        PrivilegedHelperOwner {
            uid: rustix::process::getuid().as_raw(),
            gid: rustix::process::getgid().as_raw(),
        }
    }

    #[test]
    fn stages_activates_restores_and_repairs_embedded_helpers() {
        assert_eq!(embedded_systemd_unit_broker_sha256().len(), 64);
        assert_eq!(embedded_postrust_launcher_sha256().len(), 64);

        let dir = tempdir().expect("tempdir");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
        let owner = current_owner();
        let target = dir.path().join("systemd-unit");
        let target_str = target.to_string_lossy().into_owned();

        let repaired =
            ensure_systemd_unit_broker_for_startup(Some(&target_str), owner, Some(owner.uid))
                .expect("startup repair should install missing helper");
        assert!(matches!(repaired, EnsureSystemdUnitBrokerResult::Repaired));

        let verified =
            ensure_systemd_unit_broker_for_startup(Some(&target_str), owner, Some(owner.uid))
                .expect("second startup check should verify");
        assert!(matches!(verified, EnsureSystemdUnitBrokerResult::Verified));

        // Corrupt target and perform full transactional stage -> activate -> restore -> re-activate
        fs::write(&target, b"#!/bin/sh\necho old\n").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
        let old_sha = sha256_hex(b"#!/bin/sh\necho old\n");

        let spec = systemd_unit_broker_spec();
        let staged =
            stage_embedded_privileged_helper(&spec, Some(&target_str), Some("run1"), owner)
                .expect("stage should pass");
        let mut state = activate_embedded_privileged_helper(
            &spec,
            &staged,
            Some(&target_str),
            Some("run1"),
            owner,
            true,
        )
        .expect("activate should pass");
        assert!(state.activated);
        assert!(state.backup_ready);

        restore_embedded_privileged_helper(&spec, &mut state, owner)
            .expect("rollback restore should succeed");
        let restored =
            read_privileged_helper_identity(&target_str, owner, 0o755, spec.label).unwrap();
        assert_eq!(restored.sha256, old_sha);
        cleanup_embedded_privileged_helper_backup(&spec, &mut state, owner)
            .expect("backup cleanup should succeed");
    }

    #[test]
    fn rejects_world_writable_parent_and_filters_failed_broker_units() {
        let dir = tempdir().expect("tempdir");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o777)).unwrap();
        let owner = current_owner();
        let target = dir.path().join("postrust-launcher");
        let err = stage_embedded_privileged_helper(
            &postrust_launcher_spec(),
            Some(&target.to_string_lossy()),
            Some("run-bad"),
            owner,
        )
        .expect_err("world-writable parent must fail closed");
        assert!(err.contains("group- or world-writable"));

        let sample = "● supacloud-systemd-unit@12345678-1234-1234-1234-123456789abc.service loaded failed failed\n  unrelated.service loaded failed failed\n";
        let units = parse_failed_systemd_unit_broker_names(sample);
        assert_eq!(
            units,
            vec!["supacloud-systemd-unit@12345678-1234-1234-1234-123456789abc.service"]
        );
    }
}
