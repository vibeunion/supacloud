use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use jiff::Timestamp;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::digest::{digest, SHA256};
use ring::hkdf::{KeyType, Salt, HKDF_SHA256};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;
use thiserror::Error;

pub const ENC_V1_PREFIX: &str = "enc:v1:";
pub const ENC_V2_PREFIX: &str = "enc:v2:";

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
        let candidate = raw
            .strip_prefix("Bearer ")
            .or_else(|| raw.strip_prefix("bearer "))
            .unwrap_or(raw)
            .trim();
        if constant_time_str_eq(candidate, expected_token) {
            return true;
        }
    }
    if let Some(auth) = authorization_header {
        if let Some(candidate) = auth
            .strip_prefix("Bearer ")
            .or_else(|| auth.strip_prefix("bearer "))
        {
            if constant_time_str_eq(candidate.trim(), expected_token) {
                return true;
            }
        }
    }
    false
}

/// Strictly fail-closed `Authorization: Bearer <token>` check using constant-time comparison.
/// Returns `false` whenever `expected_token` is `None` or empty/whitespace.
pub fn verify_required_bearer_token(
    headers: &axum::http::HeaderMap,
    expected_token: Option<&str>,
) -> bool {
    let Some(expected) = expected_token.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(auth) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let Some(candidate) = auth
        .strip_prefix("Bearer ")
        .or_else(|| auth.strip_prefix("bearer "))
    else {
        return false;
    };
    constant_time_str_eq(candidate.trim(), expected)
}

/// Strictly fail-closed internal daemon request check accepting either
/// `x-supacloud-internal-auth` or `Authorization: Bearer <token>` in constant time.
/// Returns `false` whenever `expected_token` is `None` or empty/whitespace.
pub fn verify_required_internal_request(
    headers: &axum::http::HeaderMap,
    expected_token: Option<&str>,
) -> bool {
    let Some(expected) = expected_token.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let internal = headers
        .get("x-supacloud-internal-auth")
        .and_then(|v| v.to_str().ok());
    let authz = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    verify_internal_auth_header(internal, authz, expected)
}

pub fn generate_ephemeral_secret_bytes(len: usize) -> Vec<u8> {
    let mut out = vec![0u8; len.max(32)];
    SystemRandom::new()
        .fill(&mut out)
        .expect("OS CSPRNG must be available");
    out
}

pub fn is_strict_production_env() -> bool {
    if std::env::var("SUPACLOUD_ALLOW_EPHEMERAL_SECRETS")
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
    {
        return false;
    }
    for key in ["SUPACLOUD_ENV", "RUST_ENV", "NODE_ENV"] {
        if std::env::var(key)
            .ok()
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("production"))
        {
            return true;
        }
    }
    false
}

/// Resolves a signing/control secret from `primary_env` or `fallback_envs`.
/// Never falls back to a static hardcoded string: panics in strict production if unset,
/// or generates a 32-byte random hex ephemeral secret per process in local/dev/test runs.
pub fn resolve_required_or_ephemeral_secret(primary_env: &str, fallback_envs: &[&str]) -> Vec<u8> {
    for key in std::iter::once(&primary_env).chain(fallback_envs.iter()) {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.as_bytes().to_vec();
            }
        }
    }
    assert!(
        !is_strict_production_env(),
        "Refusing to start in production without required secret environment variable {primary_env}"
    );
    hex::encode(generate_ephemeral_secret_bytes(32)).into_bytes()
}

pub fn decode_b64url_opt(input: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD
        .decode(input)
        .or_else(|_| URL_SAFE.decode(input))
        .ok()
}

/// Formats epoch milliseconds as `YYYY-MM-DDTHH:MM:SS.mmmZ` via `jiff::Timestamp`.
pub fn format_iso8601_utc_ms(epoch_ms: u64) -> String {
    let clamped = i64::try_from(epoch_ms).unwrap_or(i64::MAX);
    match Timestamp::from_millisecond(clamped) {
        Ok(ts) => {
            let z = jiff::ZonedDateTime::new(ts, jiff::tz::TimeZone::UTC);
            format!(
                "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
                z.year(),
                z.month(),
                z.day(),
                z.hour(),
                z.minute(),
                z.second(),
                epoch_ms % 1_000
            )
        }
        Err(_) => "1970-01-01T00:00:00.000Z".to_owned(),
    }
}

pub fn system_time_to_ms(ts: SystemTime) -> u64 {
    ts.duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis() as u64
}

pub fn ms_to_system_time(epoch_ms: u64) -> SystemTime {
    UNIX_EPOCH + Duration::from_millis(epoch_ms)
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

    let provided_sig = decode_b64url_opt(sig_b64).ok_or("invalid signature encoding")?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, signing_secret.as_bytes());
    let expected_sig = hmac::sign(&key, payload_b64.as_bytes());
    if provided_sig.len() != expected_sig.as_ref().len()
        || !bool::from(provided_sig.ct_eq(expected_sig.as_ref()))
    {
        return Err("invalid signature");
    }

    let payload_bytes = decode_b64url_opt(payload_b64).ok_or("invalid payload encoding")?;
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

    let provided_sig = decode_b64url_opt(sig_b64)
        .ok_or_else(|| "Invalid platform capability signature encoding".to_owned())?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let expected_sig = hmac::sign(&key, payload_b64.as_bytes());
    if provided_sig.len() != expected_sig.as_ref().len()
        || !bool::from(provided_sig.ct_eq(expected_sig.as_ref()))
    {
        return Err("Invalid platform capability signature".to_owned());
    }

    let payload_bytes = decode_b64url_opt(payload_b64)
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

#[derive(Debug, Error)]
pub enum SecretCryptoError {
    #[error("Secret encryption key must contain at least 32 characters")]
    KeyTooShort,
    #[error("Secret encryption key is not configured")]
    KeyNotConfigured,
    #[error("Legacy enc:v1 secret envelope decryption is retired (SUPACLOUD_LEGACY_SECRET_ENVELOPE_V1_ENABLED=false)")]
    LegacyV1Retired,
    #[error("Malformed encrypted secret payload: {0}")]
    MalformedPayload(&'static str),
    #[error("KMS key {kid} version {ver} is not available in keyring")]
    KmsKeyNotFound { kid: String, ver: u32 },
    #[error("KMS envelope context mismatch")]
    ContextMismatch,
    #[error("AES-256-GCM authentication / decryption failed")]
    DecryptFailed,
    #[error("External KMS unwrap failed: {0}")]
    ExternalKmsFailed(String),
}

static SECRET_ENVELOPE_V1_DECRYPTS_TOTAL: AtomicU64 = AtomicU64::new(0);

pub fn secret_envelope_v1_decrypts_total() -> u64 {
    SECRET_ENVELOPE_V1_DECRYPTS_TOTAL.load(Ordering::Relaxed)
}

pub fn record_secret_envelope_v1_decrypt(component: &'static str) {
    SECRET_ENVELOPE_V1_DECRYPTS_TOTAL.fetch_add(1, Ordering::Relaxed);
    metrics::counter!(
        "supacloud_secret_envelope_v1_decrypts_total",
        "component" => component
    )
    .increment(1);
}

pub fn parse_legacy_secret_envelope_v1_enabled(raw: Option<&str>) -> bool {
    match raw.map(str::trim) {
        Some(v)
            if matches!(
                v.to_ascii_lowercase().as_str(),
                "0" | "false" | "no" | "off"
            ) =>
        {
            false
        }
        _ => true,
    }
}

pub fn legacy_secret_envelope_v1_enabled() -> bool {
    let raw = std::env::var("SUPACLOUD_LEGACY_SECRET_ENVELOPE_V1_ENABLED").ok();
    parse_legacy_secret_envelope_v1_enabled(raw.as_deref())
}

pub fn previous_secrets_encryption_key_from_env() -> Option<String> {
    std::env::var("SECRETS_ENCRYPTION_KEY_PREVIOUS")
        .or_else(|_| std::env::var("PREVIOUS_SECRETS_ENCRYPTION_KEY"))
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| s.len() >= 32)
}

#[derive(Debug, Clone, Default)]
pub struct EnvelopeContext {
    pub project_ref: Option<String>,
    pub scope: Option<String>,
    pub name: Option<String>,
    pub purpose: Option<String>,
}

pub fn canonical_envelope_aad(ctx: Option<&EnvelopeContext>) -> Option<String> {
    let ctx = ctx?;
    let mut map = BTreeMap::new();
    if let Some(v) = ctx.project_ref.as_deref().filter(|s| !s.is_empty()) {
        map.insert("projectRef", v);
    }
    if let Some(v) = ctx.scope.as_deref().filter(|s| !s.is_empty()) {
        map.insert("scope", v);
    }
    if let Some(v) = ctx.name.as_deref().filter(|s| !s.is_empty()) {
        map.insert("name", v);
    }
    if let Some(v) = ctx.purpose.as_deref().filter(|s| !s.is_empty()) {
        map.insert("purpose", v);
    }
    if map.is_empty() {
        return None;
    }
    serde_json::to_string(&map).ok()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KmsEnvelopeHeader {
    pub v: u8,
    pub alg: String,
    pub kid: String,
    pub ver: u32,
    pub provider: String,
    pub edek: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aad: Option<String>,
}

struct Aes256KeyLen;
impl KeyType for Aes256KeyLen {
    fn len(&self) -> usize {
        32
    }
}

pub fn derive_kek(
    master_material: &str,
    key_id: &str,
    key_version: u32,
) -> Result<[u8; 32], SecretCryptoError> {
    if master_material.len() < 32 {
        return Err(SecretCryptoError::KeyTooShort);
    }
    let salt_digest = digest(&SHA256, format!("supacloud:kms:salt:{key_id}").as_bytes());
    let salt = Salt::new(HKDF_SHA256, salt_digest.as_ref());
    let prk = salt.extract(master_material.as_bytes());
    let info_str = format!("supacloud:kms:kek:v2:{key_id}:{key_version}");
    let info_slices = [info_str.as_bytes()];
    let okm = prk
        .expand(&info_slices, Aes256KeyLen)
        .map_err(|_| SecretCryptoError::DecryptFailed)?;
    let mut out = [0u8; 32];
    okm.fill(&mut out)
        .map_err(|_| SecretCryptoError::DecryptFailed)?;
    Ok(out)
}

fn sha256_key_material(encryption_key: &str) -> Result<[u8; 32], SecretCryptoError> {
    if encryption_key.len() < 32 {
        return Err(SecretCryptoError::KeyTooShort);
    }
    let d = digest(&SHA256, encryption_key.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(d.as_ref());
    Ok(out)
}

pub fn aes256_gcm_open_iv_tag_ct(
    key_bytes: &[u8; 32],
    raw: &[u8],
    aad_str: Option<&str>,
) -> Result<Vec<u8>, SecretCryptoError> {
    if raw.len() < 28 {
        return Err(SecretCryptoError::MalformedPayload(
            "payload shorter than 28 bytes",
        ));
    }
    let mut iv = [0u8; 12];
    iv.copy_from_slice(&raw[..12]);
    let tag = &raw[12..28];
    let ciphertext = &raw[28..];

    let mut combined = Vec::with_capacity(ciphertext.len() + 16);
    combined.extend_from_slice(ciphertext);
    combined.extend_from_slice(tag);

    let unbound =
        UnboundKey::new(&AES_256_GCM, key_bytes).map_err(|_| SecretCryptoError::DecryptFailed)?;
    let key = LessSafeKey::new(unbound);
    let nonce = Nonce::assume_unique_for_key(iv);
    let aad = Aad::from(aad_str.map_or(&[][..], str::as_bytes));
    let plain = key
        .open_in_place(nonce, aad, &mut combined)
        .map_err(|_| SecretCryptoError::DecryptFailed)?;
    Ok(plain.to_vec())
}

pub fn aes256_gcm_seal_iv_tag_ct(
    key_bytes: &[u8; 32],
    plaintext: &[u8],
    aad_str: Option<&str>,
) -> Result<Vec<u8>, SecretCryptoError> {
    let rng = SystemRandom::new();
    let mut iv = [0u8; 12];
    rng.fill(&mut iv)
        .map_err(|_| SecretCryptoError::DecryptFailed)?;

    let unbound =
        UnboundKey::new(&AES_256_GCM, key_bytes).map_err(|_| SecretCryptoError::DecryptFailed)?;
    let key = LessSafeKey::new(unbound);
    let nonce = Nonce::assume_unique_for_key(iv);
    let aad = Aad::from(aad_str.map_or(&[][..], str::as_bytes));

    let mut in_out = plaintext.to_vec();
    let tag = key
        .seal_in_place_separate_tag(nonce, aad, &mut in_out)
        .map_err(|_| SecretCryptoError::DecryptFailed)?;

    let mut out = Vec::with_capacity(12 + 16 + in_out.len());
    out.extend_from_slice(&iv);
    out.extend_from_slice(tag.as_ref());
    out.extend_from_slice(&in_out);
    Ok(out)
}

pub fn is_encrypted_secret(value: &str) -> bool {
    value.starts_with(ENC_V1_PREFIX) || value.starts_with(ENC_V2_PREFIX)
}

pub fn encrypt_secret_v1(
    plaintext: &str,
    encryption_key: &str,
) -> Result<String, SecretCryptoError> {
    let key = sha256_key_material(encryption_key)?;
    let raw = aes256_gcm_seal_iv_tag_ct(&key, plaintext.as_bytes(), None)?;
    Ok(format!("{ENC_V1_PREFIX}{}", URL_SAFE_NO_PAD.encode(raw)))
}

pub fn decrypt_secret_v1(
    ciphertext: &str,
    encryption_key: &str,
) -> Result<String, SecretCryptoError> {
    let Some(rest) = ciphertext.strip_prefix(ENC_V1_PREFIX) else {
        return Ok(ciphertext.to_owned());
    };
    let key = sha256_key_material(encryption_key)?;
    let raw =
        decode_b64url_opt(rest).ok_or(SecretCryptoError::MalformedPayload("invalid base64url"))?;
    let plain = aes256_gcm_open_iv_tag_ct(&key, &raw, None)?;
    String::from_utf8(plain).map_err(|_| SecretCryptoError::MalformedPayload("invalid utf8"))
}

pub fn encrypt_envelope_v2_local(
    plaintext: &str,
    master_material: &str,
    key_id: &str,
    key_version: u32,
    ctx: Option<&EnvelopeContext>,
) -> Result<String, SecretCryptoError> {
    let rng = SystemRandom::new();
    let mut dek = [0u8; 32];
    rng.fill(&mut dek)
        .map_err(|_| SecretCryptoError::DecryptFailed)?;
    let kek = derive_kek(master_material, key_id, key_version)?;
    let aad = canonical_envelope_aad(ctx);
    let wrapped_dek = aes256_gcm_seal_iv_tag_ct(&kek, &dek, aad.as_deref())?;
    let header = KmsEnvelopeHeader {
        v: 2,
        alg: "aes-256-gcm".to_owned(),
        kid: key_id.to_owned(),
        ver: key_version,
        provider: "local".to_owned(),
        edek: URL_SAFE_NO_PAD.encode(wrapped_dek),
        aad: aad.clone(),
    };
    let header_b64 = URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&header)
            .map_err(|_| SecretCryptoError::MalformedPayload("header encode"))?,
    );
    let body_raw = aes256_gcm_seal_iv_tag_ct(&dek, plaintext.as_bytes(), aad.as_deref())?;
    let body_b64 = URL_SAFE_NO_PAD.encode(body_raw);
    Ok(format!("{ENC_V2_PREFIX}{header_b64}.{body_b64}"))
}

pub fn decrypt_envelope_v2_local(
    ciphertext: &str,
    keyring_materials: &HashMap<(String, u32), String>,
    fallback_master: Option<&str>,
    expected_ctx: Option<&EnvelopeContext>,
) -> Result<String, SecretCryptoError> {
    let Some(rest) = ciphertext.strip_prefix(ENC_V2_PREFIX) else {
        return Ok(ciphertext.to_owned());
    };
    let (header_b64, body_b64) =
        rest.split_once('.')
            .ok_or(SecretCryptoError::MalformedPayload(
                "missing v2 dot separator",
            ))?;
    let header_bytes = decode_b64url_opt(header_b64)
        .ok_or(SecretCryptoError::MalformedPayload("invalid base64url"))?;
    let header: KmsEnvelopeHeader = serde_json::from_slice(&header_bytes)
        .map_err(|_| SecretCryptoError::MalformedPayload("invalid v2 header json"))?;
    if header.v != 2 || (header.alg != "aes-256-gcm" && header.alg != "A256GCM") {
        return Err(SecretCryptoError::MalformedPayload(
            "unsupported v2 envelope version or algorithm",
        ));
    }
    let expected_aad = canonical_envelope_aad(expected_ctx);
    if expected_aad.is_some() && header.aad != expected_aad {
        return Err(SecretCryptoError::ContextMismatch);
    }
    let material = keyring_materials
        .get(&(header.kid.clone(), header.ver))
        .map(String::as_str)
        .or(fallback_master)
        .ok_or_else(|| SecretCryptoError::KmsKeyNotFound {
            kid: header.kid.clone(),
            ver: header.ver,
        })?;
    let kek = derive_kek(material, &header.kid, header.ver)?;
    let edek_raw = decode_b64url_opt(&header.edek)
        .ok_or(SecretCryptoError::MalformedPayload("invalid base64url"))?;
    let dek_vec = aes256_gcm_open_iv_tag_ct(&kek, &edek_raw, header.aad.as_deref())?;
    if dek_vec.len() != 32 {
        return Err(SecretCryptoError::MalformedPayload(
            "invalid unwrapped DEK length",
        ));
    }
    let mut dek = [0u8; 32];
    dek.copy_from_slice(&dek_vec);
    let body_raw = decode_b64url_opt(body_b64)
        .ok_or(SecretCryptoError::MalformedPayload("invalid base64url"))?;
    let plain = aes256_gcm_open_iv_tag_ct(&dek, &body_raw, header.aad.as_deref())?;
    String::from_utf8(plain).map_err(|_| SecretCryptoError::MalformedPayload("invalid utf8"))
}

pub fn active_kms_key_spec_from_env(
    fallback_v1_key: &str,
) -> Result<(String, String, u32), SecretCryptoError> {
    let master = std::env::var("SUPACLOUD_KMS_MASTER_KEY")
        .or_else(|_| std::env::var("KMS_MASTER_KEY"))
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| s.len() >= 32)
        .unwrap_or_else(|| fallback_v1_key.trim().to_owned());
    if master.len() < 32 {
        return Err(SecretCryptoError::KeyTooShort);
    }
    let kid = std::env::var("SUPACLOUD_KMS_KEY_ID")
        .or_else(|_| std::env::var("KMS_KEY_ID"))
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "local-primary".to_owned());
    let ver: u32 = std::env::var("SUPACLOUD_KMS_KEY_VERSION")
        .or_else(|_| std::env::var("KMS_KEY_VERSION"))
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|&v| v >= 1)
        .unwrap_or(1);
    Ok((master, kid, ver))
}

pub fn local_kms_keyring_from_env(active_master: &str) -> HashMap<(String, u32), String> {
    let mut ring = HashMap::new();
    let trimmed = active_master.trim();
    if let Ok((master, kid, ver)) = active_kms_key_spec_from_env(trimmed) {
        ring.insert((kid, ver), master);
    }
    if let Ok(raw_ring) = std::env::var("SUPACLOUD_KMS_HISTORICAL_KEYS") {
        if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&raw_ring) {
            for item in items {
                let kid = item.get("keyId").and_then(Value::as_str).map(str::trim);
                let ver = item.get("keyVersion").and_then(Value::as_u64);
                let mat = item.get("material").and_then(Value::as_str).map(str::trim);
                if let (Some(kid), Some(ver), Some(mat)) = (kid, ver, mat) {
                    if !kid.is_empty() && ver >= 1 && mat.len() >= 32 {
                        if let Ok(ver_u32) = u32::try_from(ver) {
                            ring.insert((kid.to_owned(), ver_u32), mat.to_owned());
                        }
                    }
                }
            }
        }
    }
    ring
}

pub fn encrypt_secret_envelope_v2(
    plaintext: &str,
    fallback_v1_or_master_key: &str,
    ctx: Option<&EnvelopeContext>,
) -> Result<String, SecretCryptoError> {
    let (master, kid, ver) = active_kms_key_spec_from_env(fallback_v1_or_master_key)?;
    encrypt_envelope_v2_local(plaintext, &master, &kid, ver, ctx)
}

pub fn decrypt_secret_dual_with_gate_and_flag(
    ciphertext: &str,
    active_key: &str,
    legacy_key: Option<&str>,
    expected_ctx: Option<&EnvelopeContext>,
    component: &'static str,
    v1_enabled: bool,
) -> Result<String, SecretCryptoError> {
    if ciphertext.starts_with(ENC_V2_PREFIX) {
        let ring = local_kms_keyring_from_env(active_key);
        match decrypt_envelope_v2_local(ciphertext, &ring, Some(active_key.trim()), expected_ctx) {
            Ok(plain) => return Ok(plain),
            Err(primary_err) => {
                if let Some(legacy) = legacy_key.map(str::trim).filter(|k| k.len() >= 32) {
                    let legacy_ring = local_kms_keyring_from_env(legacy);
                    if let Ok(plain) = decrypt_envelope_v2_local(
                        ciphertext,
                        &legacy_ring,
                        Some(legacy),
                        expected_ctx,
                    ) {
                        return Ok(plain);
                    }
                }
                return Err(primary_err);
            }
        }
    }
    if ciphertext.starts_with(ENC_V1_PREFIX) {
        if !v1_enabled {
            return Err(SecretCryptoError::LegacyV1Retired);
        }
        match decrypt_secret_v1(ciphertext, active_key.trim()) {
            Ok(plain) => {
                record_secret_envelope_v1_decrypt(component);
                return Ok(plain);
            }
            Err(primary_err) => {
                if let Some(legacy) = legacy_key.map(str::trim).filter(|k| k.len() >= 32) {
                    if let Ok(plain) = decrypt_secret_v1(ciphertext, legacy) {
                        record_secret_envelope_v1_decrypt(component);
                        return Ok(plain);
                    }
                }
                return Err(primary_err);
            }
        }
    }
    Ok(ciphertext.to_owned())
}

pub fn decrypt_secret_dual_with_gate(
    ciphertext: &str,
    active_key: &str,
    legacy_key: Option<&str>,
    expected_ctx: Option<&EnvelopeContext>,
    component: &'static str,
) -> Result<String, SecretCryptoError> {
    decrypt_secret_dual_with_gate_and_flag(
        ciphertext,
        active_key,
        legacy_key,
        expected_ctx,
        component,
        legacy_secret_envelope_v1_enabled(),
    )
}

pub fn sign_webhook_hmac_sha256(secret: &str, timestamp_sec: i64, raw_body: &str) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let signed_payload = format!("{timestamp_sec}.{raw_body}");
    let tag = hmac::sign(&key, signed_payload.as_bytes());
    format!("v1={}", hex::encode(tag.as_ref()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACTIVE_KEY: &str = "0123456789abcdef0123456789abcdef-active";
    const LEGACY_KEY: &str = "fedcba9876543210fedcba9876543210-legacy";

    #[test]
    fn parses_legacy_v1_kill_switch_values() {
        assert!(parse_legacy_secret_envelope_v1_enabled(None));
        assert!(parse_legacy_secret_envelope_v1_enabled(Some("")));
        assert!(parse_legacy_secret_envelope_v1_enabled(Some("true")));
        assert!(parse_legacy_secret_envelope_v1_enabled(Some("1")));
        assert!(!parse_legacy_secret_envelope_v1_enabled(Some("false")));
        assert!(!parse_legacy_secret_envelope_v1_enabled(Some("FALSE")));
        assert!(!parse_legacy_secret_envelope_v1_enabled(Some("0")));
        assert!(!parse_legacy_secret_envelope_v1_enabled(Some("off")));
        assert!(!parse_legacy_secret_envelope_v1_enabled(Some("no")));
    }

    #[test]
    fn dual_read_handles_v2_aad_rotation_and_gated_v1_telemetry() {
        let ctx = EnvelopeContext {
            project_ref: Some("proj_sec2".to_owned()),
            scope: Some("webhook".to_owned()),
            name: Some("webhook-001".to_owned()),
            purpose: None,
        };
        let v2_ct = encrypt_secret_envelope_v2("whsec_v2_payload", ACTIVE_KEY, Some(&ctx))
            .expect("v2 encrypt");
        assert!(v2_ct.starts_with(ENC_V2_PREFIX));

        assert_eq!(
            decrypt_secret_dual_with_gate_and_flag(
                &v2_ct,
                ACTIVE_KEY,
                None,
                Some(&ctx),
                "runtime_core_test",
                false
            )
            .unwrap(),
            "whsec_v2_payload"
        );
        assert_eq!(
            decrypt_secret_dual_with_gate_and_flag(
                &v2_ct,
                ACTIVE_KEY,
                None,
                None,
                "runtime_core_test",
                false
            )
            .unwrap(),
            "whsec_v2_payload"
        );
        let wrong_ctx = EnvelopeContext {
            project_ref: Some("proj_other".to_owned()),
            ..ctx.clone()
        };
        assert!(matches!(
            decrypt_secret_dual_with_gate_and_flag(
                &v2_ct,
                ACTIVE_KEY,
                None,
                Some(&wrong_ctx),
                "runtime_core_test",
                true
            ),
            Err(SecretCryptoError::ContextMismatch)
        ));

        let v1_ct = encrypt_secret_v1("legacy_v1_secret", LEGACY_KEY).expect("v1 encrypt");
        let before = secret_envelope_v1_decrypts_total();
        assert_eq!(
            decrypt_secret_dual_with_gate_and_flag(
                &v1_ct,
                ACTIVE_KEY,
                Some(LEGACY_KEY),
                None,
                "runtime_core_test",
                true
            )
            .unwrap(),
            "legacy_v1_secret"
        );
        assert!(secret_envelope_v1_decrypts_total() > before);

        assert!(matches!(
            decrypt_secret_dual_with_gate_and_flag(
                &v1_ct,
                ACTIVE_KEY,
                Some(LEGACY_KEY),
                None,
                "runtime_core_test",
                false
            ),
            Err(SecretCryptoError::LegacyV1Retired)
        ));
    }
}
