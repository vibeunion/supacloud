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
