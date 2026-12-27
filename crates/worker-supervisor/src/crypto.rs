use ring::hmac;
use serde_json::{json, Value};
use std::collections::HashMap;
pub use supacloud_runtime_core::security::{
    aes256_gcm_open_iv_tag_ct, aes256_gcm_seal_iv_tag_ct, canonical_envelope_aad,
    constant_time_str_eq as constant_time_token_eq, decode_b64url_opt, decrypt_secret_v1,
    derive_kek, encrypt_envelope_v2_local, encrypt_secret_v1, is_encrypted_secret,
    legacy_secret_envelope_v1_enabled, previous_secrets_encryption_key_from_env,
    record_secret_envelope_v1_decrypt, EnvelopeContext, KmsEnvelopeHeader, SecretCryptoError,
    ENC_V1_PREFIX, ENC_V2_PREFIX,
};

#[derive(Clone)]
pub struct SecretDecryptor {
    v1_key: Option<String>,
    v1_previous_key: Option<String>,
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
        let v1_previous_key = previous_secrets_encryption_key_from_env();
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
            v1_previous_key,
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
            v1_previous_key: None,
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
        self.decrypt_if_needed_with_v1_flag(
            raw_value,
            expected_ctx,
            legacy_secret_envelope_v1_enabled(),
        )
        .await
    }

    pub async fn decrypt_if_needed_with_v1_flag(
        &self,
        raw_value: &str,
        expected_ctx: Option<&EnvelopeContext>,
        v1_enabled: bool,
    ) -> Result<String, SecretCryptoError> {
        if raw_value.starts_with(ENC_V1_PREFIX) {
            if !v1_enabled {
                return Err(SecretCryptoError::LegacyV1Retired);
            }
            let key = self
                .v1_key
                .as_deref()
                .ok_or(SecretCryptoError::KeyNotConfigured)?;
            match decrypt_secret_v1(raw_value, key) {
                Ok(plain) => {
                    record_secret_envelope_v1_decrypt("worker_supervisor");
                    return Ok(plain);
                }
                Err(primary_err) => {
                    if let Some(prev) = self.v1_previous_key.as_deref().filter(|k| k.len() >= 32) {
                        if let Ok(plain) = decrypt_secret_v1(raw_value, prev) {
                            record_secret_envelope_v1_decrypt("worker_supervisor");
                            return Ok(plain);
                        }
                    }
                    return Err(primary_err);
                }
            }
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

        let hdr_bytes = decode_b64url_opt(hdr_b64)
            .ok_or(SecretCryptoError::MalformedPayload("invalid base64url"))?;
        let header: KmsEnvelopeHeader = serde_json::from_slice(&hdr_bytes)
            .map_err(|_| SecretCryptoError::MalformedPayload("invalid enc:v2 header"))?;
        if header.v != 2 || (header.alg != "aes-256-gcm" && header.alg != "A256GCM") {
            return Err(SecretCryptoError::MalformedPayload(
                "unsupported enc:v2 alg",
            ));
        }
        let payload_bytes = decode_b64url_opt(payload_b64)
            .ok_or(SecretCryptoError::MalformedPayload("invalid base64url"))?;
        if payload_bytes.len() < 28 {
            return Err(SecretCryptoError::MalformedPayload(
                "enc:v2 payload too short",
            ));
        }

        let expected_aad = canonical_envelope_aad(expected_ctx);
        if expected_aad.is_some() && header.aad != expected_aad {
            return Err(SecretCryptoError::ContextMismatch);
        }
        let effective_aad = expected_aad.as_deref().or(header.aad.as_deref());

        let dek: [u8; 32] = match header.provider.as_str() {
            "local" | "local-keyring" => {
                let material = self
                    .local_keyring
                    .get(&(header.kid.clone(), header.ver))
                    .or(self.local_kms_default_material.as_ref())
                    .ok_or_else(|| SecretCryptoError::KmsKeyNotFound {
                        kid: header.kid.clone(),
                        ver: header.ver,
                    })?;
                let kek = derive_kek(material, &header.kid, header.ver)?;
                let edek_raw = decode_b64url_opt(&header.edek)
                    .ok_or(SecretCryptoError::MalformedPayload("invalid base64url"))?;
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
                let raw = decode_b64url_opt(b64)
                    .ok_or(SecretCryptoError::MalformedPayload("invalid base64url"))?;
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
