use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::rand::{SecureRandom, SystemRandom};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use supacloud_runtime_core::security::{
    decrypt_envelope_v2_local, decrypt_secret_v1, encrypt_secret_v1, is_encrypted_secret,
    SecretCryptoError, ENC_V1_PREFIX, ENC_V2_PREFIX,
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

/// Computes the `enc:v1:` key fingerprint matching `secretEncryptionKeyFingerprint` in TypeScript:
/// `SHA256("supacloud:enc:v1:\0" || encryption_key)`.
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

/// Encrypts `value` as `enc:v1:<base64url(iv || tag || ciphertext)>` unless already `enc:v1:` or `enc:v2:`.
pub fn encrypt_secret_if_needed(
    value: &str,
    encryption_key: &str,
) -> Result<String, SecretCryptoError> {
    if is_encrypted_secret(value) {
        return Ok(value.to_owned());
    }
    encrypt_secret_v1(value, encryption_key)
}

/// Decrypts an `enc:v1:` or `enc:v2:` secret using `active_key` with optional `legacy_key` fallback.
/// Plaintext values without `enc:v1:` / `enc:v2:` prefixes are returned unchanged.
pub fn decrypt_secret_if_needed(
    value: &str,
    active_key: &str,
    legacy_key: Option<&str>,
) -> Result<String, SecretCryptoError> {
    if value.starts_with(ENC_V1_PREFIX) {
        match decrypt_secret_v1(value, active_key) {
            Ok(plain) => return Ok(plain),
            Err(primary_err) => {
                if let Some(legacy) = legacy_key.filter(|k| k.len() >= 32) {
                    if let Ok(plain) = decrypt_secret_v1(value, legacy) {
                        return Ok(plain);
                    }
                }
                return Err(primary_err);
            }
        }
    }
    if value.starts_with(ENC_V2_PREFIX) {
        let empty_ring: HashMap<(String, u32), String> = HashMap::new();
        match decrypt_envelope_v2_local(value, &empty_ring, Some(active_key), None) {
            Ok(plain) => return Ok(plain),
            Err(primary_err) => {
                if let Some(legacy) = legacy_key.filter(|k| k.len() >= 32) {
                    if let Ok(plain) =
                        decrypt_envelope_v2_local(value, &empty_ring, Some(legacy), None)
                    {
                        return Ok(plain);
                    }
                }
                return Err(primary_err);
            }
        }
    }
    Ok(value.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use supacloud_runtime_core::security::{encrypt_envelope_v2_local, EnvelopeContext};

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
    fn roundtrips_v1_and_v2_secrets_with_legacy_fallback() {
        let encrypted_v1 =
            encrypt_secret_if_needed("super-secret-db-pass", ACTIVE_KEY).expect("encrypt v1");
        assert!(encrypted_v1.starts_with("enc:v1:"));
        // Idempotent when already encrypted
        assert_eq!(
            encrypt_secret_if_needed(&encrypted_v1, ACTIVE_KEY).unwrap(),
            encrypted_v1
        );
        assert_eq!(
            decrypt_secret_if_needed(&encrypted_v1, ACTIVE_KEY, None).unwrap(),
            "super-secret-db-pass"
        );

        // Legacy v1 fallback
        let legacy_v1 = encrypt_secret_v1("rotated-secret", LEGACY_KEY).unwrap();
        assert_eq!(
            decrypt_secret_if_needed(&legacy_v1, ACTIVE_KEY, Some(LEGACY_KEY)).unwrap(),
            "rotated-secret"
        );

        // Envelope v2 local + legacy fallback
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
