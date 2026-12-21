//! JSONC parser, project context discovery, `0600` CLI auth store, and public build-env secret-leak guard.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// Strips `//` line comments, `/* ... */` block comments, and trailing commas outside string literals,
/// then parses the resulting strict JSON document.
pub fn parse_jsonc_value(input: &str) -> Result<Value, String> {
    let bytes = input.as_bytes();
    let mut stripped = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let mut in_str = false;

    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            stripped.push(b);
            if b == b'\\' && i + 1 < bytes.len() {
                stripped.push(bytes[i + 1]);
                i += 2;
                continue;
            }
            if b == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_str = true;
            stripped.push(b);
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        stripped.push(b);
        i += 1;
    }

    // Remove trailing commas immediately preceding `}` or `]` (ignoring whitespace)
    let mut cleaned = Vec::with_capacity(stripped.len());
    let mut j = 0;
    let mut in_s2 = false;
    while j < stripped.len() {
        let b = stripped[j];
        if in_s2 {
            cleaned.push(b);
            if b == b'\\' && j + 1 < stripped.len() {
                cleaned.push(stripped[j + 1]);
                j += 2;
                continue;
            }
            if b == b'"' {
                in_s2 = false;
            }
            j += 1;
            continue;
        }
        if b == b'"' {
            in_s2 = true;
            cleaned.push(b);
            j += 1;
            continue;
        }
        if b == b',' {
            let mut k = j + 1;
            while k < stripped.len() && stripped[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < stripped.len() && (stripped[k] == b'}' || stripped[k] == b']') {
                j += 1;
                continue;
            }
        }
        cleaned.push(b);
        j += 1;
    }

    serde_json::from_slice(&cleaned).map_err(|e| format!("JSONC parse error: {e}"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BuildEnvLeakFinding {
    pub variable: String,
    pub reason: String,
}

/// Detects privileged server secrets accidentally exposed under public client bundle prefixes
/// (`VITE_*`, `PUBLIC_*`, `NEXT_PUBLIC_*`, `NUXT_PUBLIC_*`).
pub fn audit_public_build_env(vars: &BTreeMap<String, String>) -> Vec<BuildEnvLeakFinding> {
    const PUBLIC_PREFIXES: &[&str] = &["VITE_", "PUBLIC_", "NEXT_PUBLIC_", "NUXT_PUBLIC_"];
    const SENSITIVE_NAME_TOKENS: &[&str] = &[
        "SERVICE_ROLE",
        "SECRET_KEY",
        "JWT_SECRET",
        "DATABASE_URL",
        "MASTER_TOKEN",
        "PRIVATE_KEY",
    ];

    let mut findings = Vec::new();
    for (key, value) in vars {
        let upper = key.to_ascii_uppercase();
        if !PUBLIC_PREFIXES.iter().any(|p| upper.starts_with(p)) {
            continue;
        }
        for tok in SENSITIVE_NAME_TOKENS {
            if upper.contains(tok) {
                findings.push(BuildEnvLeakFinding {
                    variable: key.clone(),
                    reason: format!(
                        "Public client env variable name contains privileged token '{tok}'"
                    ),
                });
                break;
            }
        }
        let val_trimmed = value.trim();
        if val_trimmed.starts_with("sb_secret_")
            || val_trimmed.starts_with("sbp_")
            || val_trimmed.starts_with("postgres://")
            || val_trimmed.starts_with("postgresql://")
        {
            findings.push(BuildEnvLeakFinding {
                variable: key.clone(),
                reason:
                    "Public client env variable value holds a secret key or database connection URI"
                        .to_owned(),
            });
        }
    }
    findings
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkedProjectContext {
    pub project_root: PathBuf,
    pub project_ref: Option<String>,
    pub api_url: String,
}

pub fn discover_project_context(start_dir: &Path) -> LinkedProjectContext {
    let mut cur = start_dir.to_path_buf();
    let mut found_root = start_dir.to_path_buf();
    let mut project_ref = std::env::var("SUPACLOUD_PROJECT_REF")
        .ok()
        .filter(|s| !s.is_empty());

    loop {
        for candidate in [
            "supacloud.jsonc",
            "supacloud.json",
            ".supacloud/project.json",
        ] {
            let p = cur.join(candidate);
            if p.is_file() {
                found_root = cur.clone();
                if project_ref.is_none() {
                    if let Ok(raw) = fs::read_to_string(&p) {
                        if let Ok(val) = parse_jsonc_value(&raw) {
                            project_ref = val
                                .get("projectRef")
                                .or_else(|| val.get("project_ref"))
                                .and_then(Value::as_str)
                                .map(str::to_owned);
                        }
                    }
                }
                break;
            }
        }
        if cur.join("supabase").join("config.toml").is_file() {
            found_root = cur.clone();
            break;
        }
        let Some(parent) = cur.parent() else {
            break;
        };
        if parent == cur {
            break;
        }
        cur = parent.to_path_buf();
    }

    let api_url = std::env::var("SUPACLOUD_API_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:8080".to_owned());

    LinkedProjectContext {
        project_root: found_root,
        project_ref,
        api_url: api_url.trim_end_matches('/').to_owned(),
    }
}

pub fn save_cli_token(home_dir: &Path, api_url: &str, token: &str) -> Result<(), String> {
    fs::create_dir_all(home_dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    let _ = fs::set_permissions(home_dir, fs::Permissions::from_mode(0o700));
    let target = home_dir.join("cli-auth.json");
    let temp = home_dir.join(format!(".cli-auth.tmp-{}", Uuid::new_v4()));
    let body = serde_json::to_vec_pretty(&serde_json::json!({
        "apiUrl": api_url.trim_end_matches('/'),
        "token": token.trim(),
        "updatedAt": jiff::Timestamp::now().to_string(),
    }))
    .map_err(|e| e.to_string())?;

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut f = opts.open(&temp).map_err(|e| e.to_string())?;
    f.write_all(&body)
        .and_then(|()| f.sync_all())
        .map_err(|e| e.to_string())?;
    drop(f);
    fs::rename(&temp, &target).map_err(|e| e.to_string())
}

pub fn load_cli_token(home_dir: &Path) -> Option<(String, String)> {
    if let Ok(tok) =
        std::env::var("SUPACLOUD_ACCESS_TOKEN").or_else(|_| std::env::var("SUPACLOUD_API_TOKEN"))
    {
        if !tok.trim().is_empty() {
            let url = std::env::var("SUPACLOUD_API_URL")
                .unwrap_or_else(|_| "http://127.0.0.1:8080".to_owned());
            return Some((url.trim_end_matches('/').to_owned(), tok.trim().to_owned()));
        }
    }
    let raw = fs::read_to_string(home_dir.join("cli-auth.json")).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let url = val.get("apiUrl")?.as_str()?.to_owned();
    let tok = val.get("token")?.as_str()?.to_owned();
    Some((url, tok))
}
