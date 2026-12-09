use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use subtle::ConstantTimeEq;

use crate::config::ImgproxyConfig;

type HmacSha256 = Hmac<Sha256>;

pub fn sign_path(path: &str, key: &[u8], salt: &[u8], signature_size: usize) -> String {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(salt);
    mac.update(path.as_bytes());
    let digest = mac.finalize().into_bytes();
    let len = signature_size.min(digest.len());
    URL_SAFE_NO_PAD.encode(&digest[..len])
}

pub fn verify_signature(signature: &str, path: &str, config: &ImgproxyConfig) -> bool {
    if config.keys.is_empty() {
        return true;
    }
    if config.trusted_signatures.contains(signature) {
        return true;
    }

    let trimmed = signature.trim_end_matches('=');
    let Ok(provided) = URL_SAFE_NO_PAD.decode(trimmed) else {
        return false;
    };
    if provided.is_empty() {
        return false;
    }

    for (key, salt) in config.keys.iter().zip(config.salts.iter()) {
        let Ok(mut mac) = HmacSha256::new_from_slice(key) else {
            continue;
        };
        mac.update(salt);
        mac.update(path.as_bytes());
        let digest = mac.finalize().into_bytes();
        let expected = &digest[..config.signature_size.min(digest.len())];
        if expected.len() == provided.len() && bool::from(expected.ct_eq(&provided)) {
            return true;
        }
    }

    false
}
