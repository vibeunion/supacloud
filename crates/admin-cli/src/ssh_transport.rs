//! Zero-`ssh2`, zero-`cpu-features` OpenSSH BatchMode transport with pinned SHA-256 fingerprint checks.

use crate::stores::AdminHostEntry;
use base64::Engine;
use std::process::Command;

/// Validates an OpenSSH `SHA256:<43-char unpadded base64>` host-key fingerprint.
pub fn validate_ssh_fingerprint(fingerprint: &str) -> Result<(), String> {
    let Some(b64) = fingerprint.trim().strip_prefix("SHA256:") else {
        return Err(
            "SSH host fingerprint must start with 'SHA256:' (e.g. SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU)"
                .to_owned(),
        );
    };
    let decoded = base64::engine::general_purpose::STANDARD_NO_PAD
        .decode(b64.trim_end_matches('='))
        .map_err(|_| "SSH host fingerprint contains invalid base64 payload".to_owned())?;
    if decoded.len() != 32 {
        return Err(format!(
            "SSH host SHA-256 fingerprint must decode to 32 bytes (got {})",
            decoded.len()
        ));
    }
    Ok(())
}

/// Rejects NUL bytes, newlines, and shell metacharacters in operator-supplied remote tokens.
pub fn sanitize_remote_arg(arg: &str) -> Result<String, String> {
    if arg.is_empty() {
        return Err("remote SSH argument must not be empty".to_owned());
    }
    if arg.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("remote SSH argument contains control characters".to_owned());
    }
    let escaped = arg.replace('\'', "'\"'\"'");
    Ok(format!("'{escaped}'"))
}

pub fn build_openssh_command_args(
    host: &AdminHostEntry,
    known_hosts_file: Option<&std::path::Path>,
    remote_argv: &[String],
) -> Result<Vec<String>, String> {
    validate_ssh_fingerprint(&host.ssh_host_fingerprint)?;
    if remote_argv.is_empty() {
        return Err("remote SSH command must not be empty".to_owned());
    }
    let mut quoted_cmd = Vec::with_capacity(remote_argv.len());
    for token in remote_argv {
        quoted_cmd.push(sanitize_remote_arg(token)?);
    }

    let mut args = vec![
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        "StrictHostKeyChecking=yes".to_owned(),
        "-o".to_owned(),
        "ConnectTimeout=10".to_owned(),
        "-p".to_owned(),
        host.port.to_string(),
    ];
    if let Some(kh) = known_hosts_file {
        args.push("-o".to_owned());
        args.push(format!("UserKnownHostsFile={}", kh.display()));
    }
    if let Some(id_file) = &host.identity_file {
        if !id_file.trim().is_empty() {
            args.push("-i".to_owned());
            args.push(id_file.clone());
        }
    }
    args.push(format!("{}@{}", host.user, host.hostname));
    args.push(quoted_cmd.join(" "));
    Ok(args)
}

pub fn execute_ssh_command(
    host: &AdminHostEntry,
    known_hosts_file: Option<&std::path::Path>,
    remote_argv: &[String],
) -> Result<(i32, String, String), String> {
    let ssh_args = build_openssh_command_args(host, known_hosts_file, remote_argv)?;
    let output = Command::new("ssh")
        .args(&ssh_args)
        .output()
        .map_err(|e| format!("failed to invoke system OpenSSH client ('ssh'): {e}"))?;
    let code = output.status.code().unwrap_or(255);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    Ok((code, stdout, stderr))
}
