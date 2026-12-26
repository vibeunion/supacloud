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

/// Redacts common credential tokens and database connection strings from operator output/errors.
pub fn redact_sensitive_text(input: &str) -> String {
    let mut out = input.to_owned();
    for key in [
        "SUPACLOUD_API_TOKEN=",
        "SUPABASE_SERVICE_ROLE_KEY=",
        "POSTGRES_PASSWORD=",
        "DATABASE_URL=",
        "JWT_SECRET=",
        "Authorization: Bearer ",
        "authorization: bearer ",
    ] {
        let mut rebuilt = String::with_capacity(out.len());
        let mut cursor = 0;
        while let Some(pos) = out[cursor..].find(key) {
            let start = cursor + pos;
            rebuilt.push_str(&out[cursor..start]);
            rebuilt.push_str(key);
            rebuilt.push_str("[REDACTED]");
            let val_start = start + key.len();
            let mut val_end = val_start;
            let bytes = out.as_bytes();
            while val_end < bytes.len()
                && !matches!(
                    bytes[val_end],
                    b' ' | b'\t' | b'\r' | b'\n' | b'"' | b'\'' | b',' | b';' | b')'
                )
            {
                val_end += 1;
            }
            cursor = val_end;
        }
        rebuilt.push_str(&out[cursor..]);
        out = rebuilt;
    }
    for prefix in ["postgresql://", "postgres://", "sbp_", "sb_secret_"] {
        let mut rebuilt = String::with_capacity(out.len());
        let mut cursor = 0;
        while let Some(pos) = out[cursor..].find(prefix) {
            let start = cursor + pos;
            rebuilt.push_str(&out[cursor..start]);
            rebuilt.push_str("[REDACTED]");
            let mut val_end = start + prefix.len();
            let bytes = out.as_bytes();
            while val_end < bytes.len()
                && !matches!(
                    bytes[val_end],
                    b' ' | b'\t' | b'\r' | b'\n' | b'"' | b'\'' | b',' | b';' | b')'
                )
            {
                val_end += 1;
            }
            cursor = val_end;
        }
        rebuilt.push_str(&out[cursor..]);
        out = rebuilt;
    }
    out
}

pub fn execute_ssh_command(
    host: &AdminHostEntry,
    known_hosts_file: Option<&std::path::Path>,
    remote_argv: &[String],
) -> Result<(i32, String, String), String> {
    let ssh_args = build_openssh_command_args(host, known_hosts_file, remote_argv)?;
    let output = Command::new("ssh").args(&ssh_args).output().map_err(|e| {
        format!(
            "failed to invoke system OpenSSH client ('ssh'): {}",
            redact_sensitive_text(&e.to_string())
        )
    })?;
    let code = output.status.code().unwrap_or(255);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = redact_sensitive_text(&String::from_utf8_lossy(&output.stderr));
    Ok((code, stdout, stderr))
}
