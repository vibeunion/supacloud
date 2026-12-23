//! Stateless HMAC-SHA256 Storage signed-URL token protocol, relative signed
//! path builders, and the `StorageBackend` abstraction shared by data-plane
//! storage implementations.

use crate::auth_kernel::constant_time_eq_bytes;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

/// Claims carried by a stateless storage signed-URL or signed-upload token.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StorageSignedClaims {
    pub kind: String,
    pub project_ref: String,
    pub bucket: String,
    pub object_name: String,
    pub expires_at: u64,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub upsert: bool,
}

/// Stateless HMAC-SHA256 token signer/verifier.
///
/// Wire format is `<base64url-no-pad payload>.<hex hmac-sha256>` so tokens
/// survive process restarts without any in-memory state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageTokenCodec {
    secret: Vec<u8>,
}

impl StorageTokenCodec {
    pub fn new(secret: impl Into<Vec<u8>>) -> Self {
        Self {
            secret: secret.into(),
        }
    }

    /// Computes the hex HMAC-SHA256 signature for `message`.
    pub fn sign_message(&self, message: &str) -> String {
        let Ok(mut mac) = HmacSha256::new_from_slice(&self.secret) else {
            return String::new();
        };
        mac.update(message.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    /// Verifies `message` against `signature` in constant time.
    pub fn verify_signature(&self, message: &str, signature: &str) -> bool {
        let expected = self.sign_message(message);
        constant_time_eq_bytes(expected.as_bytes(), signature.as_bytes())
    }

    /// Mints a stateless token for `claims`.
    pub fn mint(&self, claims: &StorageSignedClaims) -> String {
        let Ok(payload_json) = serde_json::to_vec(claims) else {
            return String::new();
        };
        let payload_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload_json);
        let sig = self.sign_message(&payload_b64);
        format!("{payload_b64}.{sig}")
    }

    /// Verifies and decodes a stateless token.
    pub fn verify(&self, token: &str) -> Option<StorageSignedClaims> {
        let (payload_b64, sig) = token.split_once('.')?;
        if !self.verify_signature(payload_b64, sig) {
            return None;
        }
        let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(payload_b64)
            .ok()?;
        serde_json::from_slice::<StorageSignedClaims>(&decoded).ok()
    }
}

/// Builds the relative signed-download path expected by supabase-js storage.
pub fn build_signed_download_path(
    bucket: &str,
    object_path: &str,
    token: &str,
    expires_at: u64,
) -> String {
    format!("/object/sign/{bucket}/{object_path}?token={token}&expiresAt={expires_at}")
}

/// Builds the relative signed-upload path expected by supabase-js storage.
pub fn build_signed_upload_path(bucket: &str, object_path: &str, token: &str) -> String {
    format!("/object/upload/sign/{bucket}/{object_path}?token={token}")
}

/// Data-plane storage backend abstraction.
///
/// Implementations describe their backend kind and may override signed-path
/// construction while defaulting to the shared Supabase-compatible relative
/// path protocol.
pub trait StorageBackend: Send + Sync {
    type Error;

    fn backend_name(&self) -> &str;

    fn is_filesystem(&self) -> bool {
        false
    }

    fn signed_download_path(
        &self,
        bucket: &str,
        object_path: &str,
        token: &str,
        expires_at: u64,
    ) -> Result<String, Self::Error> {
        Ok(build_signed_download_path(
            bucket,
            object_path,
            token,
            expires_at,
        ))
    }

    fn signed_upload_path(
        &self,
        bucket: &str,
        object_path: &str,
        token: &str,
    ) -> Result<String, Self::Error> {
        Ok(build_signed_upload_path(bucket, object_path, token))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_claims() -> StorageSignedClaims {
        StorageSignedClaims {
            kind: "download".to_owned(),
            project_ref: "proj1234567890abcdef".to_owned(),
            bucket: "avatars".to_owned(),
            object_name: "u1/pic.png".to_owned(),
            expires_at: 1_900_000_000,
            scope: "object".to_owned(),
            upsert: false,
        }
    }

    #[test]
    fn codec_round_trips_and_survives_restart() {
        let codec = StorageTokenCodec::new(b"restart-secret".to_vec());
        let claims = sample_claims();
        let token = codec.mint(&claims);
        assert!(token.contains('.'));

        let fresh = StorageTokenCodec::new(b"restart-secret".to_vec());
        let verified = fresh.verify(&token).expect("token verifies after restart");
        assert_eq!(verified, claims);

        let mut tampered = token.clone();
        tampered.push('0');
        assert!(fresh.verify(&tampered).is_none());
        let wrong_key = StorageTokenCodec::new(b"other-secret".to_vec());
        assert!(wrong_key.verify(&token).is_none());
    }

    #[test]
    fn signature_is_hmac_sha256_and_bound_to_message() {
        let codec = StorageTokenCodec::new(b"test-secret".to_vec());
        let signature = codec.sign_message("payload");
        assert_eq!(signature.len(), 64);
        assert!(signature.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(codec.verify_signature("payload", &signature));
        assert!(!codec.verify_signature("payload2", &signature));
        assert!(!codec.verify_signature("payload", "tampered"));
        assert_ne!(
            codec.sign_message("payload"),
            codec.sign_message("payload2")
        );
    }

    #[test]
    fn relative_path_builders_match_supabase_js_shape() {
        assert_eq!(
            build_signed_download_path("avatars", "u1/pic.png", "tok", 123),
            "/object/sign/avatars/u1/pic.png?token=tok&expiresAt=123"
        );
        assert_eq!(
            build_signed_upload_path("avatars", "u1/pic.png", "tok"),
            "/object/upload/sign/avatars/u1/pic.png?token=tok"
        );
    }

    struct LocalBackend;

    impl StorageBackend for LocalBackend {
        type Error = ();

        fn backend_name(&self) -> &str {
            "local"
        }

        fn is_filesystem(&self) -> bool {
            true
        }
    }

    #[test]
    fn storage_backend_trait_provides_default_paths() {
        let backend = LocalBackend;
        assert_eq!(backend.backend_name(), "local");
        assert!(backend.is_filesystem());
        assert_eq!(
            backend
                .signed_download_path("b", "o", "t", 1)
                .expect("default download path"),
            "/object/sign/b/o?token=t&expiresAt=1"
        );
        assert_eq!(
            backend
                .signed_upload_path("b", "o", "t")
                .expect("default upload path"),
            "/object/upload/sign/b/o?token=t"
        );
    }
}
