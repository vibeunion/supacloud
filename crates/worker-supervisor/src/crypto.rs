use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::hkdf::{KeyType, Salt, HKDF_SHA256};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use subtle::ConstantTimeEq;
use thiserror::Error;

pub const ENC_V1_PREFIX: &str = "enc:v1:";
pub const ENC_V2_PREFIX: &str = "enc:v2:";

#[derive(Debug, Error)]
pub enum SecretCryptoError {
    #[error("Secret encryption key must contain at least 32 characters")]
    KeyTooShort,
    #[error("Secret encryption key is not configured")]
    KeyNotConfigured,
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

fn decode_b64url(input: &str) -> Result<Vec<u8>, SecretCryptoError> {
    URL_SAFE_NO_PAD
        .decode(input)
        .or_else(|_| URL_SAFE.decode(input))
        .map_err(|_| SecretCryptoError::MalformedPayload("invalid base64url"))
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
    let mut salt_hasher = Sha256::new();
    salt_hasher.update(format!("supacloud:kms:salt:{key_id}").as_bytes());
    let salt_bytes = salt_hasher.finalize();

    let salt = Salt::new(HKDF_SHA256, &salt_bytes);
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
    let mut hasher = Sha256::new();
    hasher.update(encryption_key.as_bytes());
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    Ok(out)
}

/// Decrypts Node/Bun `[iv (12B) | tag (16B) | ciphertext (N B)]` layout via `ring::aead::AES_256_GCM`.
fn aes256_gcm_open_iv_tag_ct(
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

/// Encrypts into Node/Bun `[iv (12B) | tag (16B) | ciphertext (N B)]` layout.
fn aes256_gcm_seal_iv_tag_ct(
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
    let raw = decode_b64url(rest)?;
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

    let aad = canonical_envelope_aad(ctx);
    let kek = derive_kek(master_material, key_id, key_version)?;
    let wrapped_dek = aes256_gcm_seal_iv_tag_ct(&kek, &dek, aad.as_deref())?;
    let payload = aes256_gcm_seal_iv_tag_ct(&dek, plaintext.as_bytes(), aad.as_deref())?;
    let header = KmsEnvelopeHeader {
        v: 2,
        alg: "aes-256-gcm".to_owned(),
        kid: key_id.to_owned(),
        ver: key_version,
        provider: "local".to_owned(),
        edek: URL_SAFE_NO_PAD.encode(wrapped_dek),
        aad,
    };
    let header_b64 = URL_SAFE_NO_PAD
        .encode(serde_json::to_vec(&header).map_err(|_| SecretCryptoError::DecryptFailed)?);
    let payload_b64 = URL_SAFE_NO_PAD.encode(payload);
    Ok(format!("{ENC_V2_PREFIX}{header_b64}.{payload_b64}"))
}

#[derive(Clone)]
pub struct SecretDecryptor {
    v1_key: Option<String>,
    local_kms_default_material: Option<String>,
    local_keyring: HashMap<(String, u32), String>,
    external_kms_endpoint: Option<String>,
    external_kms_token: Option<String>,
    http: reqwest::Client,
}

impl SecretDecryptor {
    pub fn from_env(http: reqwest::Client) -> Self {
        let v1_key = std::env::var("SECRETS_ENCRYPTION_KEY")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| s.len() >= 32);
        let kms_master = std::env::var("SUPACLOUD_KMS_MASTER_KEY")
            .or_else(|_| std::env::var("KMS_MASTER_KEY"))
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| s.len() >= 32)
            .or_else(|| v1_key.clone());

        let active_kid = std::env::var("SUPACLOUD_KMS_KEY_ID")
            .or_else(|_| std::env::var("KMS_KEY_ID"))
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "local-primary".to_owned());
        let active_ver: u32 = std::env::var("SUPACLOUD_KMS_KEY_VERSION")
            .or_else(|_| std::env::var("KMS_KEY_VERSION"))
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(1);

        let mut local_keyring = HashMap::new();
        if let Some(ref mat) = kms_master {
            local_keyring.insert((active_kid, active_ver), mat.clone());
        }
        // Optional JSON keyring: `[{"keyId":"local-primary","keyVersion":1,"material":"..."}]`
        if let Ok(raw_ring) = std::env::var("SUPACLOUD_KMS_HISTORICAL_KEYS") {
            if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&raw_ring) {
                for item in items {
                    let kid = item.get("keyId").and_then(Value::as_str);
                    let ver = item.get("keyVersion").and_then(Value::as_u64);
                    let mat = item.get("material").and_then(Value::as_str);
                    if let (Some(kid), Some(ver), Some(mat)) = (kid, ver, mat) {
                        if mat.len() >= 32 {
                            local_keyring.insert((kid.to_owned(), ver as u32), mat.to_owned());
                        }
                    }
                }
            }
        }

        let external_kms_endpoint = std::env::var("SUPACLOUD_KMS_HTTP_ENDPOINT")
            .or_else(|_| std::env::var("KMS_HTTP_ENDPOINT"))
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty());
        let external_kms_token = std::env::var("SUPACLOUD_KMS_HTTP_TOKEN")
            .or_else(|_| std::env::var("KMS_HTTP_TOKEN"))
            .ok()
            .filter(|s| !s.trim().is_empty());

        Self {
            v1_key,
            local_kms_default_material: kms_master,
            local_keyring,
            external_kms_endpoint,
            external_kms_token,
            http,
        }
    }

    pub fn new_for_test(v1_key: &str, kid: &str, ver: u32, kms_material: &str) -> Self {
        let mut local_keyring = HashMap::new();
        local_keyring.insert((kid.to_owned(), ver), kms_material.to_owned());
        Self {
            v1_key: Some(v1_key.to_owned()),
            local_kms_default_material: Some(kms_material.to_owned()),
            local_keyring,
            external_kms_endpoint: None,
            external_kms_token: None,
            http: reqwest::Client::new(),
        }
    }

    pub async fn decrypt_if_needed(
        &self,
        raw_value: &str,
        expected_ctx: Option<&EnvelopeContext>,
    ) -> Result<String, SecretCryptoError> {
        if raw_value.starts_with(ENC_V1_PREFIX) {
            let key = self
                .v1_key
                .as_deref()
                .ok_or(SecretCryptoError::KeyNotConfigured)?;
            return decrypt_secret_v1(raw_value, key);
        }
        if let Some(rest) = raw_value.strip_prefix(ENC_V2_PREFIX) {
            return self.decrypt_envelope_v2(rest, expected_ctx).await;
        }
        Ok(raw_value.to_owned())
    }

    async fn decrypt_envelope_v2(
        &self,
        rest: &str,
        expected_ctx: Option<&EnvelopeContext>,
    ) -> Result<String, SecretCryptoError> {
        let (hdr_b64, payload_b64) = rest
            .split_once('.')
            .filter(|(h, p)| !h.is_empty() && !p.is_empty())
            .ok_or(SecretCryptoError::MalformedPayload(
                "invalid enc:v2 structure",
            ))?;

        let hdr_bytes = decode_b64url(hdr_b64)?;
        let header: KmsEnvelopeHeader = serde_json::from_slice(&hdr_bytes)
            .map_err(|_| SecretCryptoError::MalformedPayload("invalid enc:v2 header"))?;
        if header.v != 2 || header.alg != "aes-256-gcm" {
            return Err(SecretCryptoError::MalformedPayload(
                "unsupported enc:v2 alg",
            ));
        }
        let payload_bytes = decode_b64url(payload_b64)?;
        if payload_bytes.len() < 28 {
            return Err(SecretCryptoError::MalformedPayload(
                "enc:v2 payload too short",
            ));
        }

        let expected_aad = canonical_envelope_aad(expected_ctx);
        if let (Some(exp), Some(actual)) = (&expected_aad, &header.aad) {
            if exp != actual {
                return Err(SecretCryptoError::ContextMismatch);
            }
        }
        let effective_aad = expected_aad.as_deref().or(header.aad.as_deref());

        let dek: [u8; 32] = match header.provider.as_str() {
            "local" => {
                let material = self
                    .local_keyring
                    .get(&(header.kid.clone(), header.ver))
                    .or(self.local_kms_default_material.as_ref())
                    .ok_or_else(|| SecretCryptoError::KmsKeyNotFound {
                        kid: header.kid.clone(),
                        ver: header.ver,
                    })?;
                let kek = derive_kek(material, &header.kid, header.ver)?;
                let edek_raw = decode_b64url(&header.edek)?;
                let unwrapped = aes256_gcm_open_iv_tag_ct(&kek, &edek_raw, effective_aad)?;
                if unwrapped.len() != 32 {
                    return Err(SecretCryptoError::MalformedPayload(
                        "unwrapped DEK length != 32",
                    ));
                }
                let mut arr = [0u8; 32];
                arr.copy_from_slice(&unwrapped);
                arr
            }
            "external-http" => {
                let endpoint = self.external_kms_endpoint.as_deref().ok_or_else(|| {
                    SecretCryptoError::ExternalKmsFailed(
                        "KMS HTTP endpoint not configured".to_owned(),
                    )
                })?;
                let ctx_json: Value = match effective_aad {
                    Some(aad_str) => serde_json::from_str(aad_str).unwrap_or_else(|_| json!({})),
                    None => json!({}),
                };
                let mut req = self.http.post(format!("{endpoint}/unwrap")).json(&json!({
                    "key_id": header.kid,
                    "key_version": header.ver,
                    "wrapped_dek": header.edek,
                    "context": ctx_json,
                }));
                if let Some(ref tok) = self.external_kms_token {
                    req = req.bearer_auth(tok);
                }
                let resp = req
                    .send()
                    .await
                    .map_err(|e| SecretCryptoError::ExternalKmsFailed(e.to_string()))?;
                if !resp.status().is_success() {
                    return Err(SecretCryptoError::ExternalKmsFailed(format!(
                        "HTTP {}",
                        resp.status().as_u16()
                    )));
                }
                let body: Value = resp
                    .json()
                    .await
                    .map_err(|e| SecretCryptoError::ExternalKmsFailed(e.to_string()))?;
                let b64 = body
                    .get("plaintext_dek")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        SecretCryptoError::ExternalKmsFailed("missing plaintext_dek".to_owned())
                    })?;
                let raw = decode_b64url(b64)?;
                if raw.len() != 32 {
                    return Err(SecretCryptoError::ExternalKmsFailed(
                        "invalid DEK length".to_owned(),
                    ));
                }
                let mut arr = [0u8; 32];
                arr.copy_from_slice(&raw);
                arr
            }
            _ => {
                return Err(SecretCryptoError::MalformedPayload(
                    "unsupported enc:v2 provider",
                ))
            }
        };

        let plain = aes256_gcm_open_iv_tag_ct(&dek, &payload_bytes, effective_aad)?;
        String::from_utf8(plain).map_err(|_| SecretCryptoError::MalformedPayload("invalid utf8"))
    }
}

pub fn sign_background_invocation(
    master_token: &str,
    task_id: &str,
    project_ref: &str,
    function_slug: Option<&str>,
    attempt: i32,
    timestamp_iso: &str,
) -> String {
    let canonical = format!(
        "{}\n{}\n{}\n{}\n{}",
        task_id,
        project_ref,
        function_slug.unwrap_or(""),
        attempt,
        timestamp_iso
    );
    let key = hmac::Key::new(hmac::HMAC_SHA256, master_token.as_bytes());
    hex::encode(hmac::sign(&key, canonical.as_bytes()).as_ref())
}

pub fn sign_webhook_payload(secret: &str, unix_timestamp_sec: &str, body: &str) -> String {
    let canonical = format!("{unix_timestamp_sec}.{body}");
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    format!(
        "v1={}",
        hex::encode(hmac::sign(&key, canonical.as_bytes()).as_ref())
    )
}

pub fn constant_time_token_eq(actual: &str, expected: &str) -> bool {
    if expected.is_empty() || actual.len() != expected.len() {
        return false;
    }
    actual.as_bytes().ct_eq(expected.as_bytes()).into()
}
