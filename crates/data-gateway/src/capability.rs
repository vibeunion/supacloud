use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use ring::hmac;
use serde::{Deserialize, Serialize};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

pub fn is_valid_project_ref(project_ref: &str) -> bool {
    !project_ref.is_empty()
        && project_ref.len() <= 64
        && project_ref
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn constant_time_str_eq(actual: &str, expected: &str) -> bool {
    if expected.is_empty() || actual.len() != expected.len() {
        return false;
    }
    actual.as_bytes().ct_eq(expected.as_bytes()).into()
}

pub fn verify_internal_auth_header(
    internal_header: Option<&str>,
    authorization_header: Option<&str>,
    expected_token: &str,
) -> bool {
    if expected_token.is_empty() {
        return false;
    }
    if let Some(raw) = internal_header {
        let candidate = raw.strip_prefix("Bearer ").unwrap_or(raw).trim();
        if constant_time_str_eq(candidate, expected_token) {
            return true;
        }
    }
    if let Some(auth) = authorization_header {
        if let Some(candidate) = auth.strip_prefix("Bearer ") {
            if constant_time_str_eq(candidate.trim(), expected_token) {
                return true;
            }
        }
    }
    false
}

fn decode_b64url(input: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD
        .decode(input)
        .or_else(|_| URL_SAFE.decode(input))
        .ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PgredisCapabilityScope {
    Cache,
    Ratelimit,
    All,
}

impl PgredisCapabilityScope {
    pub fn allows(self, required: PgredisCapabilityScope) -> bool {
        self == Self::All || self == required
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PgredisCapabilityClaims {
    pub v: u8,
    pub aud: String,
    pub scope: PgredisCapabilityScope,
    #[serde(rename = "projectRef")]
    pub project_ref: String,
    pub sub: String,
    pub iat: u64,
    pub exp: u64,
}

pub fn mint_pgredis_capability(
    signing_secret: &str,
    project_ref: &str,
    subject: &str,
    scope: PgredisCapabilityScope,
    now_ms: u64,
    ttl_ms: u64,
) -> String {
    let claims = PgredisCapabilityClaims {
        v: 1,
        aud: "pgredis-runtime".to_owned(),
        scope,
        project_ref: project_ref.to_owned(),
        sub: subject.to_owned(),
        iat: now_ms,
        exp: now_ms.saturating_add(ttl_ms),
    };
    let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap_or_default());
    let key = hmac::Key::new(hmac::HMAC_SHA256, signing_secret.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(hmac::sign(&key, payload.as_bytes()).as_ref());
    format!("{payload}.{sig}")
}

pub fn verify_pgredis_capability(
    token: &str,
    signing_secret: &str,
    now_ms: u64,
    max_ttl_ms: u64,
) -> Result<PgredisCapabilityClaims, &'static str> {
    if signing_secret.is_empty() {
        return Err("signing secret not configured");
    }
    let mut parts = token.trim().split('.');
    let payload_b64 = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or("malformed token")?;
    let sig_b64 = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or("malformed token")?;
    if parts.next().is_some() {
        return Err("malformed token");
    }

    let provided_sig = decode_b64url(sig_b64).ok_or("invalid signature encoding")?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, signing_secret.as_bytes());
    let expected_sig = hmac::sign(&key, payload_b64.as_bytes());
    if provided_sig.len() != expected_sig.as_ref().len()
        || !bool::from(provided_sig.ct_eq(expected_sig.as_ref()))
    {
        return Err("invalid signature");
    }

    let payload_bytes = decode_b64url(payload_b64).ok_or("invalid payload encoding")?;
    let claims: PgredisCapabilityClaims =
        serde_json::from_slice(&payload_bytes).map_err(|_| "invalid payload json")?;

    if claims.v != 1 || claims.aud != "pgredis-runtime" {
        return Err("unsupported capability version or audience");
    }
    if !is_valid_project_ref(&claims.project_ref) {
        return Err("invalid projectRef");
    }
    if claims.sub.is_empty() || claims.sub.len() > 256 {
        return Err("invalid sub");
    }
    if claims.iat > now_ms.saturating_add(30_000) {
        return Err("token issued in the future");
    }
    if claims.exp <= now_ms {
        return Err("token expired");
    }
    if claims.exp.saturating_sub(claims.iat) > max_ttl_ms {
        return Err("token ttl exceeds maximum");
    }
    Ok(claims)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlatformCapabilityClaims {
    pub v: u8,
    pub aud: String,
    pub scopes: Vec<String>,
    #[serde(rename = "projectRef")]
    pub project_ref: String,
    pub sub: String,
    pub iat: u64,
    pub exp: u64,
}

pub fn mint_platform_capability(
    signing_secret: &str,
    project_ref: &str,
    subject: &str,
    scopes: Vec<String>,
    now_ms: u64,
    ttl_ms: u64,
) -> String {
    let claims = PlatformCapabilityClaims {
        v: 1,
        aud: "supacloud-platform".to_owned(),
        scopes,
        project_ref: project_ref.to_owned(),
        sub: subject.to_owned(),
        iat: now_ms,
        exp: now_ms.saturating_add(ttl_ms),
    };
    let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap_or_default());
    let key = hmac::Key::new(hmac::HMAC_SHA256, signing_secret.trim().as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(hmac::sign(&key, payload.as_bytes()).as_ref());
    format!("{payload}.{sig}")
}

pub fn verify_platform_capability(
    token: &str,
    signing_secret: &str,
    expected_project_ref: Option<&str>,
    required_scope: &str,
    now_ms: u64,
) -> Result<PlatformCapabilityClaims, String> {
    let secret = signing_secret.trim();
    if secret.is_empty() {
        return Err("Platform capability signing secret is not configured".to_owned());
    }
    let mut parts = token.trim().split('.');
    let payload_b64 = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Malformed platform capability token".to_owned())?;
    let sig_b64 = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Malformed platform capability token".to_owned())?;
    if parts.next().is_some() {
        return Err("Malformed platform capability token".to_owned());
    }

    let provided_sig = decode_b64url(sig_b64)
        .ok_or_else(|| "Invalid platform capability signature encoding".to_owned())?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let expected_sig = hmac::sign(&key, payload_b64.as_bytes());
    if provided_sig.len() != expected_sig.as_ref().len()
        || !bool::from(provided_sig.ct_eq(expected_sig.as_ref()))
    {
        return Err("Invalid platform capability signature".to_owned());
    }

    let payload_bytes = decode_b64url(payload_b64)
        .ok_or_else(|| "Malformed platform capability payload".to_owned())?;
    let claims: PlatformCapabilityClaims = serde_json::from_slice(&payload_bytes)
        .map_err(|_| "Malformed platform capability payload".to_owned())?;

    if claims.v != 1 || claims.aud != "supacloud-platform" {
        return Err("Unsupported platform capability token version or audience".to_owned());
    }
    if claims.project_ref.trim().is_empty() {
        return Err("Platform capability token missing projectRef".to_owned());
    }
    if let Some(expected_ref) = expected_project_ref {
        if claims.project_ref != expected_ref {
            return Err("Platform capability token projectRef mismatch".to_owned());
        }
    }
    if claims.sub.trim().is_empty() {
        return Err("Platform capability token missing subject".to_owned());
    }
    if !claims.scopes.iter().any(|s| s == required_scope) {
        return Err(format!(
            "Platform capability token lacks '{required_scope}' scope"
        ));
    }
    if claims.exp <= now_ms {
        return Err("Platform capability token expired".to_owned());
    }
    if claims.iat > now_ms.saturating_add(30_000) {
        return Err("Platform capability token issued in the future".to_owned());
    }
    Ok(claims)
}

/// Format epoch milliseconds as ISO-8601 UTC string (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn format_iso8601_utc_ms(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1_000) as i64;
    let millis = epoch_ms % 1_000;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil_from_days algorithm (exact proleptic Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

pub fn system_time_to_ms(ts: SystemTime) -> u64 {
    ts.duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis() as u64
}

pub fn ms_to_system_time(epoch_ms: u64) -> SystemTime {
    UNIX_EPOCH + Duration::from_millis(epoch_ms)
}
