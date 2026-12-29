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
    // `--` 终止选项解析：防止以 `-` 开头的 user/hostname 被 ssh 当作选项（如 -oProxyCommand=...）。
    args.push("--".to_owned());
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

/// 从 `ssh-keyscan` 输出中挑出 SHA-256 指纹与 pin 完全一致的主机密钥行，生成 known_hosts 内容。
///
/// OpenSSH 的 `SHA256:` 指纹就是对公钥 wire-format blob（即 keyscan 第三列的 base64 解码结果）做 SHA-256，
/// 因此无需额外依赖即可校验。没有任何密钥匹配时返回错误（主机被替换或指纹录入错误）。
pub fn pinned_known_hosts_from_keyscan(
    keyscan_output: &str,
    pinned_fingerprint: &str,
    hostname: &str,
    port: u16,
) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    validate_ssh_fingerprint(pinned_fingerprint)?;
    let expected = pinned_fingerprint
        .trim()
        .trim_start_matches("SHA256:")
        .trim_end_matches('=');
    let host_token = if port == 22 {
        hostname.to_owned()
    } else {
        format!("[{hostname}]:{port}")
    };
    let mut matched = String::new();
    for line in keyscan_output.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut fields = line.split_whitespace();
        let (Some(_host), Some(key_type), Some(blob_b64)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        let Ok(blob) = base64::engine::general_purpose::STANDARD.decode(blob_b64) else {
            continue;
        };
        let digest = base64::engine::general_purpose::STANDARD_NO_PAD.encode(Sha256::digest(&blob));
        if digest == expected {
            matched.push_str(&format!("{host_token} {key_type} {blob_b64}\n"));
        }
    }
    if matched.is_empty() {
        return Err(format!(
            "SSH host key fingerprint mismatch for {hostname}:{port}: no scanned key matches pinned {pinned_fingerprint}"
        ));
    }
    Ok(matched)
}

pub fn execute_ssh_command(
    host: &AdminHostEntry,
    known_hosts_file: Option<&std::path::Path>,
    remote_argv: &[String],
) -> Result<(i32, String, String), String> {
    // 未显式提供 known_hosts 时，先用 ssh-keyscan 取回主机密钥并强制比对 pin 指纹，
    // 再只把匹配的密钥写入临时 known_hosts，使 StrictHostKeyChecking=yes 真正落实指纹绑定。
    let pinned_file;
    let known_hosts_file = if let Some(path) = known_hosts_file {
        Some(path)
    } else {
        let scan = Command::new("ssh-keyscan")
            .args([
                "-T",
                "10",
                "-p",
                &host.port.to_string(),
                "--",
                &host.hostname,
            ])
            .output()
            .map_err(|e| format!("failed to invoke ssh-keyscan: {e}"))?;
        let content = pinned_known_hosts_from_keyscan(
            &String::from_utf8_lossy(&scan.stdout),
            &host.ssh_host_fingerprint,
            &host.hostname,
            host.port,
        )?;
        let mut file = tempfile::NamedTempFile::new()
            .map_err(|e| format!("failed to create pinned known_hosts: {e}"))?;
        std::io::Write::write_all(&mut file, content.as_bytes())
            .map_err(|e| format!("failed to write pinned known_hosts: {e}"))?;
        pinned_file = file;
        Some(pinned_file.path())
    };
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

#[cfg(test)]
mod pinning_tests {
    use super::*;
    use base64::Engine;
    use sha2::{Digest, Sha256};

    #[test]
    fn keyscan_output_is_filtered_by_pinned_fingerprint() {
        let blob = b"fake-host-key-blob";
        let b64 = base64::engine::general_purpose::STANDARD.encode(blob);
        let fp = format!(
            "SHA256:{}",
            base64::engine::general_purpose::STANDARD_NO_PAD.encode(Sha256::digest(blob))
        );
        let scan = format!("h ssh-ed25519 {b64}\nh ssh-rsa QUJD\n");
        let kh = pinned_known_hosts_from_keyscan(&scan, &fp, "h", 2222).expect("match");
        assert_eq!(kh, format!("[h]:2222 ssh-ed25519 {b64}\n"));
        let other = format!(
            "SHA256:{}",
            base64::engine::general_purpose::STANDARD_NO_PAD.encode(Sha256::digest(b"other"))
        );
        assert!(pinned_known_hosts_from_keyscan(&scan, &other, "h", 22).is_err());
    }
}
