use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use thiserror::Error;

pub const MAX_PUBLIC_PAYLOAD_BYTES: usize = 65_536;
pub const MAX_JSON_DEPTH: usize = 32;

const SENSITIVE_PROJECTION_KEYS: &[&str] = &[
    "authorization",
    "cookie",
    "body",
    "headers",
    "password",
    "secret",
    "secrets",
    "token",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "apikey",
    "servicerolekey",
    "privatekey",
    "code",
    "sourcecode",
    "codebytes",
    "bundle",
    "requestbody",
    "requestheaders",
    "credential",
    "credentials",
    "credentialvalue",
    "jwt",
    "session",
    "signingkey",
];

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ContractError {
    #[error("validation failed: {0}")]
    Validation(String),
    #[error("public mutation projection cannot contain sensitive key '{0}'")]
    SensitiveKey(String),
    #[error("public mutation projection exceeds 64 KiB ({0} bytes)")]
    PayloadTooLarge(usize),
    #[error("JSON nesting depth exceeds maximum of {MAX_JSON_DEPTH}")]
    MaxDepthExceeded,
    #[error("invalid release receipt phase transition: {from} -> {to}")]
    InvalidPhaseTransition { from: String, to: String },
    #[error("snapshot signature verification failed: {0}")]
    SignatureInvalid(String),
}

pub fn is_lower_hex_len(value: &str, expected_len: usize) -> bool {
    value.len() == expected_len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn is_uuid_v4(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        match idx {
            8 | 13 | 18 | 23 => {
                if b != b'-' {
                    return false;
                }
            }
            14 => {
                if b != b'4' {
                    return false;
                }
            }
            19 => {
                if !matches!(b, b'8' | b'9' | b'a' | b'b') {
                    return false;
                }
            }
            _ => {
                if !(b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
                    return false;
                }
            }
        }
    }
    true
}

pub fn is_strict_project_ref(value: &str) -> bool {
    value.len() == 20
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

pub fn is_operational_project_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 20
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
/// Extract a project reference only from a SupaCloud platform API hostname
/// (`{ref}.api.{base}` or local `{ref}.localhost`).
///
/// A custom hostname such as `sapi.seagoo.top` is intentionally not a project
/// reference even though its first label passes `is_operational_project_ref`.
pub fn project_ref_from_api_host(host_header: &str) -> Option<String> {
    let first_host = host_header.split(',').next().unwrap_or(host_header).trim();
    if first_host.is_empty() {
        return None;
    }
    let hostname = first_host
        .strip_prefix('[')
        .and_then(|s| s.split_once(']').map(|(ip, _)| ip))
        .unwrap_or_else(|| first_host.split(':').next().unwrap_or(first_host))
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if hostname.is_empty() || hostname.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    let mut labels = hostname.split('.');
    let candidate = labels.next()?;
    let second = labels.next()?;
    if !is_operational_project_ref(candidate) {
        return None;
    }
    let platform_api = second.eq_ignore_ascii_case("api") && labels.next().is_some();
    let local_dev = second.eq_ignore_ascii_case("localhost") && labels.next().is_none();
    (platform_api || local_dev).then(|| candidate.to_owned())
}

/// Normalize and validate a single custom API hostname.
///
/// Rejects wildcards, IP literals, schemes, ports, paths, comma-separated
/// host lists, and single-label names. Returns the lowercase hostname without
/// a trailing dot.
pub fn normalize_custom_hostname(raw: &str) -> Option<String> {
    let hostname = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if hostname.is_empty()
        || hostname.len() > 253
        || hostname.starts_with('.')
        || hostname.parse::<std::net::IpAddr>().is_ok()
    {
        return None;
    }
    let labels: Vec<&str> = hostname.split('.').collect();
    if labels.len() < 2 {
        return None;
    }
    if !labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    }) {
        return None;
    }
    Some(hostname)
}

pub fn is_environment_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_function_slug(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

pub fn is_migration_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 16 || bytes[14] != b'_' {
        return false;
    }
    bytes[..14].iter().all(u8::is_ascii_digit)
        && bytes[15..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
}

fn normalized_projection_key(key: &str) -> String {
    key.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

pub fn is_sensitive_projection_key(key: &str) -> bool {
    let normalized = normalized_projection_key(key);
    SENSITIVE_PROJECTION_KEYS.contains(&normalized.as_str())
        || normalized.ends_with("password")
        || normalized.ends_with("secret")
        || normalized.ends_with("token")
        || normalized.ends_with("apikey")
}

fn validate_json_node(value: &Value, depth: usize, check_keys: bool) -> Result<(), ContractError> {
    if depth > MAX_JSON_DEPTH {
        return Err(ContractError::MaxDepthExceeded);
    }
    match value {
        Value::Null | Value::Bool(_) | Value::String(_) => Ok(()),
        Value::Number(num) => {
            if num.as_f64().is_none_or(|f| !f.is_finite()) {
                return Err(ContractError::Validation(
                    "JSON numbers must be finite".to_owned(),
                ));
            }
            Ok(())
        }
        Value::Array(items) => {
            for item in items {
                validate_json_node(item, depth + 1, check_keys)?;
            }
            Ok(())
        }
        Value::Object(map) => {
            for (key, field) in map {
                if check_keys && is_sensitive_projection_key(key) {
                    return Err(ContractError::SensitiveKey(key.clone()));
                }
                validate_json_node(field, depth + 1, check_keys)?;
            }
            Ok(())
        }
    }
}

/// Enforces the exact same 64 KiB + sensitive key ban as `assertPublicMutationPayload`
/// in `packages/management-api/src/services/project-mutation.service.ts`.
pub fn assert_public_mutation_payload(value: &Value) -> Result<(), ContractError> {
    if !value.is_object() {
        return Err(ContractError::Validation(
            "mutation public projection must be a JSON object".to_owned(),
        ));
    }
    validate_json_node(value, 0, true)?;
    let encoded = serde_json::to_string(value)
        .map_err(|err| ContractError::Validation(format!("JSON serialization failed: {err}")))?;
    if encoded.len() > MAX_PUBLIC_PAYLOAD_BYTES {
        return Err(ContractError::PayloadTooLarge(encoded.len()));
    }
    Ok(())
}

fn sort_json_value_fallback(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(sort_json_value_fallback).collect()),
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by_key(|(left, _)| *left);
            let mut out = Map::with_capacity(entries.len());
            for (k, v) in entries {
                out.insert(k.clone(), sort_json_value_fallback(v));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Serializes a JSON [`Value`] into a strict RFC 8785 (JCS) canonical JSON string.
pub fn canonicalize_json_value(value: &Value) -> String {
    serde_json_canonicalizer::to_string(value).unwrap_or_else(|_| {
        serde_json::to_string(&sort_json_value_fallback(value)).unwrap_or_default()
    })
}

/// Normalizes a JSON [`Value`] via strict RFC 8785 (JCS) canonicalization so
/// numbers (e.g. `1.0` -> `1`, `-0.0` -> `0`) and object keys match TypeScript
/// `canonical()` / `stableSha256()`.
pub fn canonicalize_json(value: &Value) -> Value {
    serde_json_canonicalizer::to_string(value)
        .ok()
        .and_then(|canonical| serde_json::from_str(&canonical).ok())
        .unwrap_or_else(|| sort_json_value_fallback(value))
}

pub fn stable_sha256(value: &Value) -> Result<String, ContractError> {
    validate_json_node(value, 0, false)?;
    let json_bytes = serde_json_canonicalizer::to_vec(value)
        .map_err(|err| ContractError::Validation(format!("canonical JSON encode failed: {err}")))?;
    let mut hasher = Sha256::new();
    hasher.update(&json_bytes);
    Ok(hex::encode(hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::{normalize_custom_hostname, project_ref_from_api_host};

    #[test]
    fn project_ref_from_api_host_accepts_platform_hosts_only() {
        assert_eq!(
            project_ref_from_api_host("demo.api.example.test"),
            Some("demo".to_owned())
        );
        assert_eq!(
            project_ref_from_api_host("DEMO.api.example.test:443, proxy.internal"),
            Some("demo".to_owned())
        );
        assert_eq!(
            project_ref_from_api_host("demo.localhost"),
            Some("demo".to_owned())
        );
        assert_eq!(project_ref_from_api_host("sapi.seagoo.top"), None);
        assert_eq!(project_ref_from_api_host("demo.example.test"), None);
        assert_eq!(project_ref_from_api_host("127.0.0.1:9112"), None);
        assert_eq!(project_ref_from_api_host("api.example.test"), None);
    }

    #[test]
    fn normalize_custom_hostname_requires_one_valid_hostname() {
        assert_eq!(
            normalize_custom_hostname(" SAPI.Seagoo.Top. "),
            Some("sapi.seagoo.top".to_owned())
        );
        assert_eq!(normalize_custom_hostname("*.seagoo.top"), None);
        assert_eq!(normalize_custom_hostname("a.seagoo.top,b.seagoo.top"), None);
        assert_eq!(normalize_custom_hostname("https://sapi.seagoo.top"), None);
        assert_eq!(normalize_custom_hostname("sapi"), None);
        assert_eq!(normalize_custom_hostname("127.0.0.1"), None);
    }
}
