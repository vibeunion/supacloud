/// Terminates an OS process with `SIGKILL` using 100% safe `rustix::process` syscalls
/// (preferring Linux `pidfd_open` + `pidfd_send_signal` to prevent PID-wraparound races,
/// with automatic fallback to `rustix::process::kill_process`).
pub fn terminate_os_pid_sigkill(os_pid: u32) -> bool {
    if os_pid <= 1 {
        return false;
    }
    #[cfg(unix)]
    {
        send_unix_signal(os_pid, rustix::process::Signal::KILL).is_ok()
    }
    #[cfg(not(unix))]
    {
        let _ = os_pid;
        false
    }
}

/// Sends `SIGUSR1` (used for Postrust zero-downtime schema reload) via safe `rustix::process`.
pub fn send_os_pid_sigusr1(os_pid: u32) -> Result<(), String> {
    if os_pid <= 1 {
        return Err("invalid PID <= 1".to_owned());
    }
    #[cfg(unix)]
    {
        send_unix_signal(os_pid, rustix::process::Signal::USR1)
    }
    #[cfg(not(unix))]
    {
        let _ = os_pid;
        Ok(())
    }
}

#[cfg(unix)]
fn send_unix_signal(os_pid: u32, sig: rustix::process::Signal) -> Result<(), String> {
    let raw_i32 = i32::try_from(os_pid).map_err(|e| e.to_string())?;
    let pid = rustix::process::Pid::from_raw(raw_i32)
        .ok_or_else(|| format!("invalid raw PID {os_pid}"))?;
    #[cfg(target_os = "linux")]
    {
        if let Ok(pidfd) = rustix::process::pidfd_open(pid, rustix::process::PidfdFlags::empty()) {
            if rustix::process::pidfd_send_signal(&pidfd, sig).is_ok() {
                return Ok(());
            }
        }
    }
    rustix::process::kill_process(pid, sig).map_err(|e| std::io::Error::from(e).to_string())
}
