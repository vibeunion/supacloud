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

#[derive(Debug, Clone, Default)]
pub struct GlobalCliFlags {
    pub env: Option<String>,
    pub env_file: Option<PathBuf>,
    pub project_ref: Option<String>,
    pub json: bool,
    pub confirm_production: Option<String>,
    pub yes: bool,
}

pub fn extract_global_cli_flags(raw_args: &[String]) -> (GlobalCliFlags, Vec<String>) {
    let mut flags = GlobalCliFlags::default();
    let mut rest = Vec::new();
    let mut i = 0;
    while i < raw_args.len() {
        let arg = raw_args[i].as_str();
        if arg == "--json" || arg == "--format=json" {
            flags.json = true;
            if rest.first().map(String::as_str) == Some("app") {
                rest.push(arg.to_owned());
            }
        } else if arg == "--format" {
            if let Some(v) = raw_args.get(i + 1) {
                if v == "json" {
                    flags.json = true;
                }
                if rest.first().map(String::as_str) == Some("app") {
                    rest.push(arg.to_owned());
                    rest.push(v.clone());
                }
                i += 2;
                continue;
            }
        } else if arg == "--yes" || arg == "-y" {
            flags.yes = true;
        } else if arg == "--env" || arg == "-e" {
            if let Some(v) = raw_args.get(i + 1) {
                flags.env = Some(v.clone());
                i += 2;
                continue;
            }
        } else if let Some(v) = arg.strip_prefix("--env=") {
            flags.env = Some(v.to_owned());
        } else if arg == "--env-file" {
            if let Some(v) = raw_args.get(i + 1) {
                flags.env_file = Some(PathBuf::from(v));
                i += 2;
                continue;
            }
        } else if let Some(v) = arg.strip_prefix("--env-file=") {
            flags.env_file = Some(PathBuf::from(v));
        } else if arg == "--ref" || arg == "--project-ref" {
            if let Some(v) = raw_args.get(i + 1) {
                flags.project_ref = Some(v.clone());
                i += 2;
                continue;
            }
        } else if let Some(v) = arg
            .strip_prefix("--ref=")
            .or_else(|| arg.strip_prefix("--project-ref="))
        {
            flags.project_ref = Some(v.to_owned());
        } else if arg == "--confirm-production" {
            if let Some(v) = raw_args.get(i + 1) {
                flags.confirm_production = Some(v.clone());
                i += 2;
                continue;
            }
        } else if let Some(v) = arg.strip_prefix("--confirm-production=") {
            flags.confirm_production = Some(v.to_owned());
        } else {
            rest.push(arg.to_owned());
        }
        i += 1;
    }
    (flags, rest)
}

pub fn encode_path_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

pub fn has_flag(args: &[String], names: &[&str]) -> bool {
    args.iter().any(|cur| names.contains(&cur.as_str()))
}

pub fn find_flag_value(args: &[String], names: &[&str]) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        let cur = args[i].as_str();
        for name in names {
            if cur == *name {
                return args.get(i + 1).cloned();
            }
            if let Some(rest) = cur.strip_prefix(&format!("{name}=")) {
                return Some(rest.to_owned());
            }
        }
        i += 1;
    }
    None
}

pub fn first_positional_after(args: &[String], start: usize) -> Option<String> {
    let mut i = start;
    while i < args.len() {
        let cur = args[i].as_str();
        if cur.starts_with('-') {
            if !cur.contains('=') && i + 1 < args.len() {
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        return Some(cur.to_owned());
    }
    None
}

pub fn parse_csv_flag(args: &[String], names: &[&str]) -> Vec<String> {
    find_flag_value(args, names)
        .map(|s| {
            s.split(',')
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

pub fn parse_dotenv_file(path: &Path) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let Ok(raw) = fs::read_to_string(path) else {
        return map;
    };
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let body = trimmed.strip_prefix("export ").unwrap_or(trimmed);
        if let Some((k, v)) = body.split_once('=') {
            let key = k.trim();
            if !key.is_empty() {
                let val = v.trim().trim_matches('"').trim_matches('\'');
                map.insert(key.to_owned(), val.to_owned());
            }
        }
    }
    map
}

pub fn parse_json_payload_arg(args: &[String]) -> Result<Value, String> {
    if let Some(raw) = find_flag_value(args, &["--payload", "--body", "--json-body"]) {
        return serde_json::from_str(&raw).map_err(|e| format!("invalid JSON payload: {e}"));
    }
    if let Some(file) = find_flag_value(args, &["--file", "--payload_file", "--payload-file"]) {
        let raw = fs::read_to_string(&file).map_err(|e| format!("failed to read '{file}': {e}"))?;
        return serde_json::from_str(&raw).map_err(|e| format!("invalid JSON in '{file}': {e}"));
    }
    Ok(serde_json::json!({}))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkedProjectContext {
    pub project_root: PathBuf,
    pub project_ref: Option<String>,
    pub api_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    pub read_only: bool,
    #[serde(skip_serializing)]
    pub api_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supabase_url: Option<String>,
    #[serde(skip_serializing)]
    pub supabase_service_role_key: Option<String>,
    #[serde(skip_serializing, default)]
    pub resolved_env_vars: BTreeMap<String, String>,
}

pub fn default_cli_home_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("SUPACLOUD_CONFIG_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("supacloud");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join(".config").join("supacloud");
        }
    }
    if let Ok(explicit) = std::env::var("SUPACLOUD_CLI_HOME") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    PathBuf::from(".config").join("supacloud")
}

fn read_bool_flag(val: Option<&str>) -> bool {
    val.map(|v| {
        matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
    .unwrap_or(false)
}

pub fn discover_project_context(start_dir: &Path) -> LinkedProjectContext {
    discover_project_context_with_flags(
        start_dir,
        &default_cli_home_dir(),
        &GlobalCliFlags::default(),
    )
}

fn is_protected_platform_config_key(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    for prefix in ["SUPACLOUD_", "SUPABASE_"] {
        if let Some(rest) = upper.strip_prefix(prefix) {
            for token in [
                "API",
                "PROJECT",
                "ENV",
                "HOST",
                "SSH",
                "APPLICATION",
                "SERVICE_ROLE",
                "ACCESS",
                "URL",
                "READ_ONLY",
                "TLS",
                "ANON",
                "PUBLISHABLE",
                "SECRET",
            ] {
                if rest == token || rest.starts_with(&format!("{token}_")) {
                    return true;
                }
            }
        }
    }
    false
}

fn is_secret_config_key_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    [
        "PASSWORD",
        "PASS",
        "SECRET",
        "TOKEN",
        "PRIVATE",
        "CREDENTIAL",
        "AUTHORIZATION",
        "COOKIE",
        "SESSION",
        "DATABASE_URL",
        "CONNECTION_STRING",
        "DSN",
    ]
    .iter()
    .any(|tok| upper.contains(tok))
}

pub fn collect_safe_config_public_vars(candidate: Option<&Value>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Some(obj) = candidate.and_then(Value::as_object) else {
        return out;
    };
    for (raw_key, raw_val) in obj {
        let Some(val) = raw_val.as_str() else {
            continue;
        };
        let key = raw_key.trim();
        if key.is_empty()
            || !key
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
            || key.bytes().next().is_some_and(|b| b.is_ascii_digit())
        {
            continue;
        }
        if is_protected_platform_config_key(key) || is_secret_config_key_name(key) {
            continue;
        }
        out.insert(key.to_owned(), val.to_owned());
    }
    out
}

fn lookup_case_insensitive_object_entry<'a>(
    map: &'a serde_json::Map<String, Value>,
    target: &str,
) -> Option<&'a Value> {
    map.get(target).or_else(|| {
        let lower = target.to_ascii_lowercase();
        map.iter()
            .find(|(k, _)| k.to_ascii_lowercase() == lower)
            .map(|(_, v)| v)
    })
}

fn extract_str_field(obj: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(s) = obj
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_owned());
        }
    }
    None
}

fn infer_config_default_env(val: &Value) -> Option<String> {
    let ctx_obj = val.get("context");
    if let Some(explicit) = extract_str_field(
        val,
        &[
            "default_environment",
            "defaultEnvironment",
            "environment",
            "env",
        ],
    )
    .or_else(|| {
        ctx_obj.and_then(|c| extract_str_field(c, &["default_environment", "defaultEnvironment"]))
    }) {
        return Some(explicit);
    }

    let envs_map = ctx_obj
        .and_then(|c| c.get("environments"))
        .or_else(|| val.get("environments"))
        .and_then(Value::as_object)?;
    if envs_map.len() == 1 {
        let only = envs_map.keys().next()?.trim();
        if !only.is_empty() && !matches!(only.to_ascii_lowercase().as_str(), "production" | "prod")
        {
            return Some(only.to_owned());
        }
    }
    None
}

pub fn discover_project_context_with_flags(
    start_dir: &Path,
    home_dir: &Path,
    flags: &GlobalCliFlags,
) -> LinkedProjectContext {
    let mut cur = start_dir.to_path_buf();
    let mut found_root = start_dir.to_path_buf();
    let explicit_project_ref = flags
        .project_ref
        .clone()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::env::var("SUPACLOUD_PROJECT_REF")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        });
    let mut top_project_ref: Option<String> = None;
    let mut top_api_url: Option<String> = None;
    let mut file_env_name: Option<String> = None;
    let mut project_config_json: Option<Value> = None;

    loop {
        for candidate in [
            "supacloud.jsonc",
            "supacloud.json",
            ".supacloud/project.json",
        ] {
            let p = cur.join(candidate);
            if p.is_file() {
                found_root = cur.clone();
                if let Ok(raw) = fs::read_to_string(&p) {
                    if let Ok(val) = parse_jsonc_value(&raw) {
                        let ctx_obj = val.get("context");
                        if top_project_ref.is_none() {
                            top_project_ref =
                                extract_str_field(&val, &["projectRef", "project_ref"]).or_else(
                                    || {
                                        ctx_obj.and_then(|c| {
                                            extract_str_field(c, &["projectRef", "project_ref"])
                                        })
                                    },
                                );
                        }
                        if top_api_url.is_none() {
                            top_api_url =
                                extract_str_field(&val, &["apiUrl", "api_url"]).or_else(|| {
                                    ctx_obj
                                        .and_then(|c| extract_str_field(c, &["apiUrl", "api_url"]))
                                });
                        }
                        if file_env_name.is_none() {
                            file_env_name = infer_config_default_env(&val);
                        }
                        if let (Some(def_env), Some(envs_map)) = (
                            file_env_name.as_deref(),
                            ctx_obj
                                .and_then(|c| c.get("environments"))
                                .or_else(|| val.get("environments"))
                                .and_then(Value::as_object),
                        ) {
                            if let Some(def_entry) =
                                lookup_case_insensitive_object_entry(envs_map, def_env)
                            {
                                if top_project_ref.is_none() {
                                    top_project_ref = extract_str_field(
                                        def_entry,
                                        &["projectRef", "project_ref"],
                                    );
                                }
                                if top_api_url.is_none() {
                                    top_api_url =
                                        extract_str_field(def_entry, &["apiUrl", "api_url"]);
                                }
                            }
                        }
                        project_config_json = Some(val);
                    }
                }
                break;
            }
        }
        if project_config_json.is_some() {
            break;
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

    // Align with #3583: retire implicit bare `.env` fallback for control-plane resolution,
    // preserving explicit `--env-file`, `.env.supacloud.<env>`, `supacloud.json`, and auth store.
    let mut explicit_file_vars = BTreeMap::new();
    if let Some(ref ef) = flags.env_file {
        let full = if ef.is_absolute() {
            ef.clone()
        } else {
            start_dir.join(ef)
        };
        if full.is_file() {
            explicit_file_vars = parse_dotenv_file(&full);
        }
    }

    let requested_env = flags
        .env
        .clone()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            explicit_file_vars
                .get("SUPACLOUD_ENV")
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            std::env::var("SUPACLOUD_ENV")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .or(file_env_name);

    let mut env_vars = BTreeMap::new();
    if let Some(ref cfg) = project_config_json {
        env_vars.extend(collect_safe_config_public_vars(cfg.get("vars")));
    }

    let mut env_project_ref: Option<String> = None;
    let mut env_api_url: Option<String> = None;

    if let Some(ref env_name) = requested_env {
        let env_trimmed = env_name.trim();
        let env_lower = env_trimmed.to_ascii_lowercase();

        if let Some(ref cfg) = project_config_json {
            let envs_map = cfg
                .get("context")
                .and_then(|c| c.get("environments"))
                .or_else(|| cfg.get("environments"))
                .and_then(Value::as_object);
            if let Some(entry) =
                envs_map.and_then(|m| lookup_case_insensitive_object_entry(m, env_trimmed))
            {
                if env_project_ref.is_none() {
                    env_project_ref = extract_str_field(entry, &["projectRef", "project_ref"]);
                }
                if env_api_url.is_none() {
                    env_api_url = extract_str_field(entry, &["apiUrl", "api_url"]);
                }
                env_vars.extend(collect_safe_config_public_vars(entry.get("public")));
            }
        }

        let envs_json = found_root.join("supacloud.environments.json");
        if envs_json.is_file() {
            if let Ok(raw) = fs::read_to_string(&envs_json) {
                if let Ok(val) = parse_jsonc_value(&raw) {
                    let entry = val
                        .get("environments")
                        .and_then(Value::as_object)
                        .and_then(|m| lookup_case_insensitive_object_entry(m, env_trimmed))
                        .or_else(|| {
                            val.as_object()
                                .and_then(|m| lookup_case_insensitive_object_entry(m, env_trimmed))
                        });
                    if let Some(entry) = entry {
                        if env_project_ref.is_none() {
                            env_project_ref =
                                extract_str_field(entry, &["projectRef", "project_ref"]);
                        }
                        if env_api_url.is_none() {
                            env_api_url = extract_str_field(entry, &["apiUrl", "api_url"]);
                        }
                    }
                }
            }
        }

        if flags.env_file.is_none() {
            let exact_file = found_root.join(format!(".env.supacloud.{env_trimmed}"));
            let lower_file = found_root.join(format!(".env.supacloud.{env_lower}"));
            if exact_file.is_file() {
                env_vars.extend(parse_dotenv_file(&exact_file));
            } else if lower_file.is_file() {
                env_vars.extend(parse_dotenv_file(&lower_file));
            }
        }
    }

    if !explicit_file_vars.is_empty() {
        env_vars.extend(explicit_file_vars);
    }

    let final_env = requested_env
        .or_else(|| env_vars.get("SUPACLOUD_ENV").cloned())
        .map(|e| e.trim().to_ascii_lowercase())
        .filter(|e| !e.is_empty());

    let project_ref = explicit_project_ref
        .or_else(|| {
            env_vars
                .get("SUPACLOUD_PROJECT_REF")
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .or(env_project_ref)
        .or(top_project_ref);

    let stored = load_cli_token_for_env(home_dir, final_env.as_deref());
    let env_token = std::env::var("SUPACLOUD_ACCESS_TOKEN")
        .or_else(|_| std::env::var("SUPACLOUD_API_TOKEN"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            env_vars
                .get("SUPACLOUD_ACCESS_TOKEN")
                .or_else(|| env_vars.get("SUPACLOUD_API_TOKEN"))
                .cloned()
                .filter(|s| !s.trim().is_empty())
        });
    let api_token = env_token.or_else(|| stored.as_ref().map(|(_, t)| t.clone()));

    let api_url = std::env::var("SUPACLOUD_API_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            env_vars
                .get("SUPACLOUD_API_URL")
                .cloned()
                .filter(|s| !s.trim().is_empty())
        })
        .or(env_api_url)
        .or(top_api_url)
        .or_else(|| stored.as_ref().map(|(u, _)| u.clone()))
        .unwrap_or_else(|| "http://127.0.0.1:8080".to_owned());

    let supabase_url = std::env::var("SUPABASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| env_vars.get("SUPABASE_URL").cloned())
        .map(|s| s.trim_end_matches('/').to_owned());
    let supabase_service_role_key = std::env::var("SUPABASE_SERVICE_ROLE_KEY")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| env_vars.get("SUPABASE_SERVICE_ROLE_KEY").cloned());

    let read_only = read_bool_flag(
        std::env::var("SUPACLOUD_READ_ONLY")
            .ok()
            .as_deref()
            .or_else(|| env_vars.get("SUPACLOUD_READ_ONLY").map(String::as_str)),
    );

    LinkedProjectContext {
        project_root: found_root,
        project_ref,
        api_url: api_url.trim_end_matches('/').to_owned(),
        environment: final_env,
        read_only,
        api_token,
        supabase_url,
        supabase_service_role_key,
        resolved_env_vars: env_vars,
    }
}

pub fn enforce_project_write_policy(
    ctx: &LinkedProjectContext,
    is_write: bool,
    is_destructive: bool,
    target_ref: Option<&str>,
    flags: &GlobalCliFlags,
) -> Result<(), String> {
    if !is_write && !is_destructive {
        return Ok(());
    }
    if ctx.read_only {
        return Err("write blocked because SUPACLOUD_READ_ONLY is enabled".to_owned());
    }
    let is_prod = matches!(
        ctx.environment.as_deref(),
        Some("production") | Some("prod")
    );
    if is_prod {
        let Some(expected) = target_ref.or(ctx.project_ref.as_deref()) else {
            return Err("production write requires an explicit target --ref <ref>".to_owned());
        };
        if flags.confirm_production.as_deref() != Some(expected) {
            return Err(format!(
                "production write requires --confirm-production {expected}"
            ));
        }
    } else if is_destructive && !flags.yes && flags.confirm_production.is_none() {
        // Non-production destructive actions stay allowed with --yes or explicit confirm flag when caller uses guard
        // (caller passes is_destructive=true only for explicit confirmation-gated operations).
        return Err("destructive operation requires --yes".to_owned());
    }
    Ok(())
}

fn write_private_json_file(target: &Path, body_val: &Value) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("invalid credential path {}", target.display()))?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    let temp = parent.join(format!(
        ".{}.tmp-{}",
        target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("credentials.json"),
        Uuid::new_v4()
    ));
    let body = serde_json::to_vec_pretty(body_val).map_err(|e| e.to_string())?;

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut f = opts.open(&temp).map_err(|e| e.to_string())?;
    if let Err(err) = f.write_all(&body).and_then(|()| f.sync_all()) {
        let _ = fs::remove_file(&temp);
        return Err(err.to_string());
    }
    drop(f);
    #[cfg(unix)]
    let _ = fs::set_permissions(&temp, fs::Permissions::from_mode(0o600));
    fs::rename(&temp, target).map_err(|e| {
        let _ = fs::remove_file(&temp);
        e.to_string()
    })
}

fn read_credentials_store_json(path: &Path) -> Value {
    if let Ok(raw) = fs::read_to_string(path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if val.is_object() {
                return val;
            }
        }
    }
    serde_json::json!({ "version": 1, "profiles": {} })
}

pub fn save_cli_profile(
    home_dir: &Path,
    profile_name: &str,
    api_url: &str,
    token: &str,
    project_ref: Option<&str>,
    username: Option<&str>,
    auth_kind: &str,
) -> Result<(), String> {
    let target = home_dir.join("credentials.json");
    let mut doc = read_credentials_store_json(&target);
    let obj = doc.as_object_mut().ok_or("invalid credentials store")?;
    obj.insert("version".to_owned(), Value::from(1));
    obj.insert(
        "defaultProfile".to_owned(),
        Value::String(profile_name.to_owned()),
    );
    let profiles = obj
        .entry("profiles".to_owned())
        .or_insert_with(|| serde_json::json!({}));
    let profiles_map = profiles
        .as_object_mut()
        .ok_or("credentials profiles field is not an object")?;
    let mut entry = serde_json::Map::new();
    entry.insert(
        "apiUrl".to_owned(),
        Value::String(api_url.trim_end_matches('/').to_owned()),
    );
    entry.insert(
        "apiToken".to_owned(),
        Value::String(token.trim().to_owned()),
    );
    entry.insert("scope".to_owned(), Value::String("project".to_owned()));
    entry.insert("authKind".to_owned(), Value::String(auth_kind.to_owned()));
    if let Some(pref) = project_ref.filter(|s| !s.trim().is_empty()) {
        entry.insert(
            "projectRef".to_owned(),
            Value::String(pref.trim().to_owned()),
        );
    }
    if let Some(u) = username.filter(|s| !s.trim().is_empty()) {
        entry.insert("username".to_owned(), Value::String(u.trim().to_owned()));
    }
    entry.insert(
        "updatedAt".to_owned(),
        Value::String(jiff::Timestamp::now().to_string()),
    );
    profiles_map.insert(profile_name.to_owned(), Value::Object(entry));
    write_private_json_file(&target, &doc)
}

pub fn remove_cli_profile(
    home_dir: &Path,
    profile_name: Option<&str>,
    all: bool,
) -> Result<bool, String> {
    let target = home_dir.join("credentials.json");
    if !target.exists() {
        return Ok(false);
    }
    let mut doc = read_credentials_store_json(&target);
    let Some(obj) = doc.as_object_mut() else {
        return Ok(false);
    };
    if all {
        obj.insert("profiles".to_owned(), serde_json::json!({}));
        obj.remove("defaultProfile");
        write_private_json_file(&target, &doc)?;
        return Ok(true);
    }
    let default_name = obj
        .get("defaultProfile")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let key = profile_name
        .map(str::to_owned)
        .or(default_name)
        .unwrap_or_else(|| "default".to_owned());
    let removed = obj
        .get_mut("profiles")
        .and_then(Value::as_object_mut)
        .is_some_and(|m| m.remove(&key).is_some());
    if obj.get("defaultProfile").and_then(Value::as_str) == Some(key.as_str()) {
        let next = obj
            .get("profiles")
            .and_then(Value::as_object)
            .and_then(|m| m.keys().next().cloned());
        match next {
            Some(n) => {
                obj.insert("defaultProfile".to_owned(), Value::String(n));
            }
            None => {
                obj.remove("defaultProfile");
            }
        }
    }
    write_private_json_file(&target, &doc)?;
    Ok(removed)
}

pub fn list_cli_profiles(home_dir: &Path) -> Vec<Value> {
    let target = home_dir.join("credentials.json");
    let doc = read_credentials_store_json(&target);
    let default_profile = doc.get("defaultProfile").and_then(Value::as_str);
    let mut out = Vec::new();
    if let Some(map) = doc.get("profiles").and_then(Value::as_object) {
        for (name, prof) in map {
            let tok = prof
                .get("apiToken")
                .or_else(|| prof.get("token"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let preview: String = tok.chars().take(4).collect();
            out.push(serde_json::json!({
                "profile": name,
                "isDefault": default_profile == Some(name.as_str()),
                "apiUrl": prof.get("apiUrl").cloned().unwrap_or(Value::Null),
                "projectRef": prof.get("projectRef").cloned().unwrap_or(Value::Null),
                "username": prof.get("username").cloned().unwrap_or(Value::Null),
                "authKind": prof.get("authKind").cloned().unwrap_or(Value::Null),
                "tokenRedacted": format!("{preview}***"),
                "updatedAt": prof.get("updatedAt").cloned().unwrap_or(Value::Null),
            }));
        }
    }
    out
}

pub fn save_cli_token(home_dir: &Path, api_url: &str, token: &str) -> Result<(), String> {
    save_cli_profile(home_dir, "default", api_url, token, None, None, "token")
}

pub fn load_cli_token(home_dir: &Path) -> Option<(String, String)> {
    load_cli_token_for_env(home_dir, None)
}

fn read_token_from_file(path: &Path, preferred_env: Option<&str>) -> Option<(String, String)> {
    let raw = fs::read_to_string(path).ok()?;
    let val = serde_json::from_str::<Value>(&raw).ok()?;
    if let (Some(url), Some(tok)) = (
        val.get("apiUrl")
            .or_else(|| val.get("api_url"))
            .and_then(Value::as_str),
        val.get("apiToken")
            .or_else(|| val.get("token"))
            .or_else(|| val.get("api_token"))
            .and_then(Value::as_str),
    ) {
        return Some((url.trim_end_matches('/').to_owned(), tok.to_owned()));
    }
    let profiles = val.get("profiles").and_then(Value::as_object)?;
    let active = val
        .get("defaultProfile")
        .or_else(|| val.get("activeEnv"))
        .or_else(|| val.get("active_env"))
        .and_then(Value::as_str);
    let chosen = preferred_env
        .and_then(|name| lookup_case_insensitive_object_entry(profiles, name))
        .or_else(|| active.and_then(|name| profiles.get(name)))
        .or_else(|| profiles.values().next())?;
    let url = chosen
        .get("apiUrl")
        .or_else(|| chosen.get("api_url"))
        .and_then(Value::as_str)?;
    let tok = chosen
        .get("apiToken")
        .or_else(|| chosen.get("token"))
        .or_else(|| chosen.get("api_token"))
        .and_then(Value::as_str)?;
    Some((url.trim_end_matches('/').to_owned(), tok.to_owned()))
}

pub fn load_cli_token_for_env(
    home_dir: &Path,
    preferred_env: Option<&str>,
) -> Option<(String, String)> {
    if let Ok(tok) =
        std::env::var("SUPACLOUD_ACCESS_TOKEN").or_else(|_| std::env::var("SUPACLOUD_API_TOKEN"))
    {
        if !tok.trim().is_empty() {
            let url = std::env::var("SUPACLOUD_API_URL")
                .unwrap_or_else(|_| "http://127.0.0.1:8080".to_owned());
            return Some((url.trim_end_matches('/').to_owned(), tok.trim().to_owned()));
        }
    }
    for rel in ["credentials.json", "cli-auth.json", "auth.json"] {
        if let Some(hit) = read_token_from_file(&home_dir.join(rel), preferred_env) {
            return Some(hit);
        }
    }
    if let Ok(legacy_home) = std::env::var("SUPACLOUD_CLI_HOME") {
        let p = PathBuf::from(legacy_home.trim()).join("cli-auth.json");
        if let Some(hit) = read_token_from_file(&p, preferred_env) {
            return Some(hit);
        }
    }
    None
}
