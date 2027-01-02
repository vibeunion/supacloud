use crate::{read_confined_regular, FsAuthorityError};
use std::{collections::BTreeMap, path::Path};

pub fn read_tenant_env(
    root: &Path,
    project: &str,
) -> Result<BTreeMap<String, String>, FsAuthorityError> {
    if !supacloud_contracts::is_operational_project_ref(project) {
        return Err(FsAuthorityError::InvalidPath(
            "invalid project reference".into(),
        ));
    }
    let Some(bytes) = read_confined_regular(root, Path::new(""), &format!("{project}.env"))? else {
        return Ok(BTreeMap::new());
    };
    let content = std::str::from_utf8(&bytes).map_err(|_| {
        FsAuthorityError::InvalidPath(format!("invalid tenant env encoding for {project}"))
    })?;
    Ok(parse_env_content(content))
}

// Applies systemd EnvironmentFile quote semantics to every key: double quoted
// values decode the standard escapes handled by systemd, while single quoted
// values are literal. Existing unquoted values are preserved as-is.
pub fn parse_env_content(content: &str) -> BTreeMap<String, String> {
    let mut values = BTreeMap::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((key, raw_value)) = trimmed.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        let raw_value = raw_value.trim();
        let value = if raw_value.len() >= 2
            && raw_value.starts_with('"')
            && raw_value.ends_with('"')
        {
            unescape_systemd_double_quoted(&raw_value[1..raw_value.len() - 1])
        } else if raw_value.len() >= 2 && raw_value.starts_with('\'') && raw_value.ends_with('\'') {
            raw_value[1..raw_value.len() - 1].to_owned()
        } else {
            raw_value.to_owned()
        };
        values.insert(key.to_owned(), value);
    }
    values
}

fn unescape_systemd_double_quoted(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            Some('"') => out.push('"'),
            Some('\\') => out.push('\\'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

pub fn legacy_api_keys_enabled(env: &BTreeMap<String, String>) -> bool {
    env.get("SUPACLOUD_LEGACY_API_KEYS_ENABLED")
        .is_none_or(|flag| matches!(flag.as_str(), "1" | "true"))
}

fn format_systemd_env_value(value: &str) -> String {
    let needs_quote = value.is_empty()
        || value
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '"' | '\'' | '\\' | '#') || c.is_control());
    if !needs_quote {
        return value.to_owned();
    }
    let mut escaped = String::with_capacity(value.len() + 2);
    escaped.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            other => escaped.push(other),
        }
    }
    escaped.push('"');
    escaped
}

pub fn upsert_tenant_env_keys(
    root: &Path,
    project: &str,
    updates: &BTreeMap<String, String>,
) -> Result<std::path::PathBuf, FsAuthorityError> {
    if !supacloud_contracts::is_operational_project_ref(project) {
        return Err(FsAuthorityError::InvalidPath(
            "invalid project reference".into(),
        ));
    }
    let filename = format!("{project}.env");
    let existing = read_confined_regular(root, Path::new(""), &filename)?;
    let existing_str = match existing {
        Some(bytes) => std::str::from_utf8(&bytes)
            .map_err(|_| {
                FsAuthorityError::InvalidPath(format!("invalid tenant env encoding for {project}"))
            })?
            .to_owned(),
        None => String::new(),
    };
    let mut remaining = updates.clone();
    let mut lines: Vec<String> = Vec::new();
    for line in existing_str.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() && !trimmed.starts_with('#') {
            if let Some((key, _)) = trimmed.split_once('=') {
                let k = key.trim();
                if let Some(new_val) = remaining.remove(k) {
                    lines.push(format!("{k}={}", format_systemd_env_value(&new_val)));
                    continue;
                }
            }
        }
        lines.push(line.to_owned());
    }
    for (k, v) in remaining {
        lines.push(format!("{k}={}", format_systemd_env_value(&v)));
    }
    let mut rendered = lines.join("\n");
    if !rendered.is_empty() {
        rendered.push('\n');
    }
    crate::atomic_write_confined(root, Path::new(""), &filename, rendered.as_bytes(), 0o640)
}
