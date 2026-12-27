use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::rand::{SecureRandom, SystemRandom};
use sha2::{Digest, Sha256};
use supacloud_runtime_core::security::{
    decrypt_secret_envelope_v2_only, decrypt_secret_v1, encrypt_secret_envelope_v2,
    SecretCryptoError, ENC_V1_PREFIX, ENC_V2_PREFIX,
};
pub use supacloud_runtime_core::security::{
    previous_secrets_encryption_key_from_env, EnvelopeContext,
};

pub const PUBLISHABLE_API_KEY_PREFIX: &str = "sb_publishable_";
pub const SECRET_API_KEY_PREFIX: &str = "sb_secret_";

fn random_base64url(byte_len: usize) -> Result<String, SecretCryptoError> {
    let rng = SystemRandom::new();
    let mut buf = vec![0u8; byte_len];
    rng.fill(&mut buf)
        .map_err(|_| SecretCryptoError::DecryptFailed)?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

/// Generates a `sb_publishable_<32-char-b64url>` opaque publishable API key (24 random bytes).
pub fn generate_publishable_api_key() -> Result<String, SecretCryptoError> {
    Ok(format!(
        "{PUBLISHABLE_API_KEY_PREFIX}{}",
        random_base64url(24)?
    ))
}

/// Generates a `sb_secret_<43-char-b64url>` opaque secret API key (32 random bytes).
pub fn generate_secret_api_key() -> Result<String, SecretCryptoError> {
    Ok(format!("{SECRET_API_KEY_PREFIX}{}", random_base64url(32)?))
}

/// Computes the lowercase hex SHA-256 digest of a secret API key or session token.
pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

/// Alias matching `hashSecretApiKey` in TypeScript.
pub fn hash_secret_api_key(key: &str) -> String {
    sha256_hex(key)
}

/// Checks whether a key carries the `sb_publishable_` or `sb_secret_` prefix.
pub fn is_opaque_api_key(key: &str) -> bool {
    key.starts_with(PUBLISHABLE_API_KEY_PREFIX) || key.starts_with(SECRET_API_KEY_PREFIX)
}

/// Computes the stable secret encryption key fingerprint (`SHA256("supacloud:enc:v1:\0" || encryption_key)`).
/// The domain separator is intentionally preserved across `enc:v2:` envelope migrations so existing
/// `secret_encryption_checkpoints` and host `.env` identity locks remain backwards-compatible.
pub fn secret_encryption_key_fingerprint(
    encryption_key: &str,
) -> Result<String, SecretCryptoError> {
    if encryption_key.len() < 32 {
        return Err(SecretCryptoError::KeyTooShort);
    }
    let mut hasher = Sha256::new();
    hasher.update(b"supacloud:enc:v1:\0");
    hasher.update(encryption_key.as_bytes());
    Ok(hex::encode(hasher.finalize()))
}

/// Ensures `SECRETS_ENCRYPTION_KEY` has >= 32 bytes and is distinct from `MASTER_TOKEN`.
pub fn validate_secrets_encryption_key<'a>(
    secrets_key: &'a str,
    master_token: Option<&str>,
) -> Result<&'a str, String> {
    if secrets_key.len() < 32 {
        return Err("SECRETS_ENCRYPTION_KEY must contain at least 32 characters".to_owned());
    }
    if let Some(master) = master_token {
        if !master.is_empty() && secrets_key == master {
            return Err("SECRETS_ENCRYPTION_KEY must be independent from MASTER_TOKEN".to_owned());
        }
    }
    Ok(secrets_key)
}

/// Encrypts `value` as an `enc:v2:` KMS envelope bound to `ctx` unless already `enc:v2:`.
/// Rejects retired `enc:v1:` strings so callers never silently persist unmigrated `v1` ciphertexts.
pub fn encrypt_secret_with_context_if_needed(
    value: &str,
    encryption_key: &str,
    ctx: Option<&EnvelopeContext>,
) -> Result<String, SecretCryptoError> {
    if value.starts_with(ENC_V2_PREFIX) {
        return Ok(value.to_owned());
    }
    if value.starts_with(ENC_V1_PREFIX) {
        return Err(SecretCryptoError::LegacyV1Retired);
    }
    encrypt_secret_envelope_v2(value, encryption_key, ctx)
}

/// Encrypts `value` as an `enc:v2:` KMS envelope unless already `enc:v2:`.
pub fn encrypt_secret_if_needed(
    value: &str,
    encryption_key: &str,
) -> Result<String, SecretCryptoError> {
    encrypt_secret_with_context_if_needed(value, encryption_key, None)
}

/// Decrypts an `enc:v2:` secret with optional AAD `expected_ctx` and `legacy_key` fallback.
/// Retired `enc:v1:` ciphertexts fail closed with [`SecretCryptoError::LegacyV1Retired`].
pub fn decrypt_secret_with_context_if_needed(
    value: &str,
    active_key: &str,
    legacy_key: Option<&str>,
    expected_ctx: Option<&EnvelopeContext>,
) -> Result<String, SecretCryptoError> {
    decrypt_secret_envelope_v2_only(value, active_key, legacy_key, expected_ctx)
}

/// Decrypts an `enc:v2:` secret using `active_key` with optional `legacy_key` fallback.
/// Retired `enc:v1:` ciphertexts fail closed with [`SecretCryptoError::LegacyV1Retired`].
pub fn decrypt_secret_if_needed(
    value: &str,
    active_key: &str,
    legacy_key: Option<&str>,
) -> Result<String, SecretCryptoError> {
    decrypt_secret_with_context_if_needed(value, active_key, legacy_key, None)
}

/// Migration-only helper used exclusively by `init_db` to unwrap and re-encrypt legacy `enc:v1:`
/// rows into `enc:v2:` KMS envelopes during schema bootstrap.
pub(crate) fn rewrap_legacy_v1_to_v2_for_init_db(
    raw: &str,
    active_key: &str,
    legacy_key: Option<&str>,
    ctx: Option<&EnvelopeContext>,
) -> Result<Option<String>, SecretCryptoError> {
    if !raw.starts_with(ENC_V1_PREFIX) {
        return Ok(None);
    }
    let plain = match decrypt_secret_v1(raw, active_key) {
        Ok(p) => p,
        Err(primary_err) => {
            if let Some(prev) = legacy_key.filter(|k| k.len() >= 32) {
                decrypt_secret_v1(raw, prev).map_err(|_| primary_err)?
            } else {
                return Err(primary_err);
            }
        }
    };
    let v2 = encrypt_secret_envelope_v2(&plain, active_key, ctx)?;
    let roundtrip = decrypt_secret_envelope_v2_only(&v2, active_key, legacy_key, ctx)?;
    if roundtrip != plain {
        return Err(SecretCryptoError::DecryptFailed);
    }
    Ok(Some(v2))
}

#[cfg(test)]
mod tests {
    use super::*;
    use supacloud_runtime_core::security::{encrypt_envelope_v2_local, encrypt_secret_v1};

    const ACTIVE_KEY: &str = "0123456789abcdef0123456789abcdef-active-key";
    const LEGACY_KEY: &str = "fedcba9876543210fedcba9876543210-legacy-key";

    #[test]
    fn generates_and_hashes_opaque_api_keys() {
        let pub_key = generate_publishable_api_key().expect("publishable key");
        let sec_key = generate_secret_api_key().expect("secret key");
        assert!(pub_key.starts_with("sb_publishable_"));
        assert!(sec_key.starts_with("sb_secret_"));
        assert!(is_opaque_api_key(&pub_key));
        assert!(is_opaque_api_key(&sec_key));
        assert!(!is_opaque_api_key("eyJhbGciOiJIUzI1NiJ9.a.b"));
        assert_eq!(hash_secret_api_key(&sec_key).len(), 64);
    }

    #[test]
    fn emits_v2_envelopes_rejects_runtime_v1_and_rewraps_for_init_db() {
        let encrypted_v2 =
            encrypt_secret_if_needed("super-secret-db-pass", ACTIVE_KEY).expect("encrypt v2");
        assert!(encrypted_v2.starts_with("enc:v2:"));
        assert_eq!(
            encrypt_secret_if_needed(&encrypted_v2, ACTIVE_KEY).unwrap(),
            encrypted_v2
        );
        assert_eq!(
            decrypt_secret_if_needed(&encrypted_v2, ACTIVE_KEY, None).unwrap(),
            "super-secret-db-pass"
        );

        let ctx = EnvelopeContext {
            project_ref: Some("proj_meta".to_owned()),
            scope: Some("sms-provider".to_owned()),
            name: Some("tencent_secret_key".to_owned()),
            purpose: None,
        };
        let bound_v2 =
            encrypt_secret_with_context_if_needed("sms-secret-123", ACTIVE_KEY, Some(&ctx))
                .expect("encrypt bound v2");
        assert!(bound_v2.starts_with("enc:v2:"));
        assert_eq!(
            decrypt_secret_with_context_if_needed(&bound_v2, ACTIVE_KEY, None, Some(&ctx)).unwrap(),
            "sms-secret-123"
        );
        let mismatched_ctx = EnvelopeContext {
            name: Some("other_secret".to_owned()),
            ..ctx.clone()
        };
        assert!(matches!(
            decrypt_secret_with_context_if_needed(
                &bound_v2,
                ACTIVE_KEY,
                None,
                Some(&mismatched_ctx)
            ),
            Err(SecretCryptoError::ContextMismatch)
        ));

        // Runtime decrypt_secret_if_needed rejects retired enc:v1:, while init_db helper rewraps it to enc:v2:
        let legacy_v1 = encrypt_secret_v1("rotated-secret", LEGACY_KEY).unwrap();
        assert!(matches!(
            decrypt_secret_if_needed(&legacy_v1, ACTIVE_KEY, Some(LEGACY_KEY)),
            Err(SecretCryptoError::LegacyV1Retired)
        ));
        let rewrapped = rewrap_legacy_v1_to_v2_for_init_db(
            &legacy_v1,
            ACTIVE_KEY,
            Some(LEGACY_KEY),
            Some(&ctx),
        )
        .unwrap()
        .expect("rewrapped");
        assert!(rewrapped.starts_with("enc:v2:"));
        assert_eq!(
            decrypt_secret_with_context_if_needed(&rewrapped, ACTIVE_KEY, None, Some(&ctx))
                .unwrap(),
            "rotated-secret"
        );

        let legacy_v2 = encrypt_envelope_v2_local(
            "envelope-secret-payload",
            LEGACY_KEY,
            "local-default",
            1,
            Some(&EnvelopeContext::default()),
        )
        .unwrap();
        assert_eq!(
            decrypt_secret_if_needed(&legacy_v2, ACTIVE_KEY, Some(LEGACY_KEY)).unwrap(),
            "envelope-secret-payload"
        );
    }

    #[test]
    fn rejects_identical_master_token_and_short_secrets_key() {
        assert!(validate_secrets_encryption_key("too-short", None).is_err());
        assert!(validate_secrets_encryption_key(ACTIVE_KEY, Some(ACTIVE_KEY)).is_err());
        assert!(validate_secrets_encryption_key(ACTIVE_KEY, Some("different-master")).is_ok());
        assert_eq!(
            secret_encryption_key_fingerprint(ACTIVE_KEY).unwrap().len(),
            64
        );
    }
}
