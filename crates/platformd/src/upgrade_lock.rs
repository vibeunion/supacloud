//! Host-wide exclusive upgrade `flock` file lock and SSH lock script builder.
//!
//! Replaces `packages/management-api/src/upgrade-lock.ts` using 100% safe `#![forbid(unsafe_code)]`
//! Rust and `rustix::fs::{openat, fstat, fchmod, flock, FlockOperation}`.

use std::fs::{self, File};
use std::process::Command;

pub const SUPACLOUD_UPGRADE_LOCK_PATH: &str = "/run/lock/supacloud-upgrade.lock";
const INHERITED_UPGRADE_LOCK_FD: i32 = 9;
const UPGRADE_LOCK_FD_ENV: &str = "SUPACLOUD_UPGRADE_LOCK_FD";

fn quote_shell(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

pub fn build_upgrade_lock_script(lock_path: &str) -> String {
    let quoted = quote_shell(lock_path);
    [
        format!("UPGRADE_LOCK={quoted}"),
        "test ! -L \"$UPGRADE_LOCK\" || { echo 'SupaCloud upgrade lock must not be a symlink' >&2; exit 1; }".to_owned(),
        "if [ ! -e \"$UPGRADE_LOCK\" ]; then (umask 077; : >> \"$UPGRADE_LOCK\"); fi".to_owned(),
        "test -f \"$UPGRADE_LOCK\" && test ! -L \"$UPGRADE_LOCK\" || { echo 'SupaCloud upgrade lock must be a regular file' >&2; exit 1; }".to_owned(),
        "test \"$(stat -c '%u:%g' \"$UPGRADE_LOCK\")\" = \"$(id -u):$(id -g)\" || { echo 'SupaCloud upgrade lock has an unexpected owner' >&2; exit 1; }".to_owned(),
        "LOCK_MODE=$(stat -c '%a' \"$UPGRADE_LOCK\")".to_owned(),
        "case \"$LOCK_MODE\" in [0-7]|[0-7][0-7]|[0-7][0-7][0-7]) ;; *) echo 'SupaCloud upgrade lock has special permission bits' >&2; exit 1 ;; esac".to_owned(),
        "(( (8#$LOCK_MODE & 0022) == 0 )) || { echo 'SupaCloud upgrade lock is group/other writable' >&2; exit 1; }".to_owned(),
        format!("exec {INHERITED_UPGRADE_LOCK_FD}<>\"$UPGRADE_LOCK\""),
        format!("flock -E 75 -n {INHERITED_UPGRADE_LOCK_FD} || {{ echo 'Another SupaCloud upgrade is already running' >&2; exit 75; }}"),
        format!("export {UPGRADE_LOCK_FD_ENV}={INHERITED_UPGRADE_LOCK_FD}"),
    ]
    .join("\n")
}

pub struct SupaCloudUpgradeLock {
    _file: Option<File>,
}

impl SupaCloudUpgradeLock {
    pub fn release(mut self) {
        self._file.take();
    }
}

pub fn acquire_supacloud_upgrade_lock(lock_path: &str) -> Result<SupaCloudUpgradeLock, String> {
    use rustix::fs::{fchmod, flock, fstat, openat, FileType, FlockOperation, Mode, OFlags, CWD};
    use std::os::unix::fs::MetadataExt;

    if std::env::var(UPGRADE_LOCK_FD_ENV).ok().as_deref()
        == Some(&INHERITED_UPGRADE_LOCK_FD.to_string())
    {
        if let (Ok(fd_meta), Ok(path_meta)) = (
            fs::metadata(format!("/proc/self/fd/{INHERITED_UPGRADE_LOCK_FD}")),
            fs::symlink_metadata(lock_path),
        ) {
            if fd_meta.is_file()
                && path_meta.is_file()
                && !path_meta.file_type().is_symlink()
                && fd_meta.dev() == path_meta.dev()
                && fd_meta.ino() == path_meta.ino()
            {
                return Ok(SupaCloudUpgradeLock { _file: None });
            }
        }
    }

    if let Ok(existing) = fs::symlink_metadata(lock_path) {
        if existing.file_type().is_symlink() {
            return Err("SupaCloud upgrade lock must not be a symlink".to_owned());
        }
    }

    let fd = openat(
        CWD,
        lock_path,
        OFlags::CREATE | OFlags::RDWR | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::from_raw_mode(0o600),
    )
    .map_err(|e| format!("Unable to open the SupaCloud upgrade lock: {e}"))?;

    let stat = fstat(&fd).map_err(|e| e.to_string())?;
    let ftype = FileType::from_raw_mode(stat.st_mode);
    if !ftype.is_file() {
        return Err("SupaCloud upgrade lock is not a regular file".to_owned());
    }
    let euid = rustix::process::geteuid().as_raw();
    if stat.st_uid != euid {
        return Err("SupaCloud upgrade lock is owned by another user".to_owned());
    }
    fchmod(&fd, Mode::from_raw_mode(0o600)).map_err(|e| e.to_string())?;

    flock(&fd, FlockOperation::NonBlockingLockExclusive).map_err(|err| {
        if err == rustix::io::Errno::WOULDBLOCK || err == rustix::io::Errno::AGAIN {
            "Another SupaCloud upgrade is already running".to_owned()
        } else {
            format!("Unable to acquire the SupaCloud upgrade lock: {err}")
        }
    })?;

    Ok(SupaCloudUpgradeLock {
        _file: Some(File::from(fd)),
    })
}

pub fn run_upgrade_lock_cli(args: &[String]) -> Result<(), (i32, String)> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    match sub {
        "render-script" => {
            let lock_path = args
                .get(1)
                .map(String::as_str)
                .unwrap_or(SUPACLOUD_UPGRADE_LOCK_PATH);
            println!("{}", build_upgrade_lock_script(lock_path));
            Ok(())
        }
        "probe" => {
            let lock_path = args
                .get(1)
                .map(String::as_str)
                .unwrap_or(SUPACLOUD_UPGRADE_LOCK_PATH);
            match acquire_supacloud_upgrade_lock(lock_path) {
                Ok(guard) => {
                    guard.release();
                    println!("{{\"acquired\":true}}");
                    Ok(())
                }
                Err(msg) if msg.contains("already running") => Err((75, msg)),
                Err(msg) => Err((1, msg)),
            }
        }
        "with-lock" => {
            let lock_path = args
                .get(1)
                .map(String::as_str)
                .unwrap_or(SUPACLOUD_UPGRADE_LOCK_PATH);
            let sep_pos = args.iter().position(|a| a == "--");
            let Some(pos) = sep_pos else {
                return Err((
                    2,
                    "usage: supacloud-platformd upgrade-lock with-lock <lock_path> -- <cmd> [args...]".to_owned(),
                ));
            };
            let cmd_slice = &args[pos + 1..];
            let Some((program, cmd_args)) = cmd_slice.split_first() else {
                return Err((2, "missing command after --".to_owned()));
            };
            let _guard = acquire_supacloud_upgrade_lock(lock_path).map_err(|msg| {
                let code = if msg.contains("already running") { 75 } else { 1 };
                (code, msg)
            })?;
            let status = Command::new(program)
                .args(cmd_args)
                .status()
                .map_err(|e| (1, format!("failed to execute {program}: {e}")))?;
            if status.success() {
                Ok(())
            } else {
                Err((
                    status.code().unwrap_or(1),
                    format!("{program} exited with non-zero status"),
                ))
            }
        }
        other => Err((
            2,
            format!(
                "usage: supacloud-platformd upgrade-lock <render-script|probe|with-lock> (got '{other}')"
            ),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use tempfile::tempdir;

    #[test]
    fn acquires_exclusive_flock_rejects_contention_and_blocks_symlinks() {
        let dir = tempdir().expect("tempdir");
        let lock_file = dir.path().join("supacloud-upgrade.lock");
        let lock_str = lock_file.to_string_lossy().into_owned();

        let guard1 = acquire_supacloud_upgrade_lock(&lock_str).expect("first lock should succeed");
        let err = acquire_supacloud_upgrade_lock(&lock_str)
            .err()
            .expect("second concurrent lock must fail");
        assert_eq!(err, "Another SupaCloud upgrade is already running");
        guard1.release();

        let guard2 =
            acquire_supacloud_upgrade_lock(&lock_str).expect("lock after release should succeed");
        guard2.release();

        let sym_path = dir.path().join("symlink.lock");
        symlink(&lock_file, &sym_path).unwrap();
        let sym_err = acquire_supacloud_upgrade_lock(&sym_path.to_string_lossy())
            .err()
            .expect("symlink lock path must fail closed");
        assert!(sym_err.contains("symlink") || sym_err.contains("Unable to open"));

        let script = build_upgrade_lock_script("/run/lock/supacloud-upgrade.lock");
        assert!(script.contains("flock -E 75 -n 9"));
        assert!(script.contains("SUPACLOUD_UPGRADE_LOCK_FD=9"));
    }
}
