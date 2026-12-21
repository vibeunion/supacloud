//! Constant-time project API key & HS256 JWT verifier for `:9005` Edge Supervisor.
//!
//! Strips any forged inbound `x-supacloud-jwt-sub` header and emits a verified
//! `x-supacloud-jwt-sub` header only when cryptographic JWT verification succeeds.

use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use subtle::ConstantTimeEq;

pub const VERIFIED_JWT_SUB_HEADER: &str = "x-supacloud-jwt-sub";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgeProjectAuthSecrets {
    pub project_ref: String,
    pub anon_key: Option<String>,
    pub service_role_key: Option<String>,
    pub jwt_secret: Option<String>,
    pub required_issuer: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EdgeJwtVerificationOutcome {
    Unverified,
    VerifiedApiKey {
        role: &'static str,
    },
    VerifiedJwt {
        subject: Option<String>,
        role: Option<String>,
    },
}

fn ct_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    ab.len() == bb.len() && bool::from(ab.ct_eq(bb))
}

pub fn extract_bearer_or_apikey<'a>(
    authorization_header: Option<&'a str>,
    apikey_header: Option<&'a str>,
) -> Option<&'a str> {
    if let Some(auth) = authorization_header {
        let trimmed = auth.trim();
        if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
            let tok = trimmed[7..].trim();
            if !tok.is_empty() {
                return Some(tok);
            }
        }
    }
    apikey_header.map(str::trim).filter(|s| !s.is_empty())
}

pub fn verify_edge_token(
    token: Option<&str>,
    secrets: &EdgeProjectAuthSecrets,
) -> EdgeJwtVerificationOutcome {
    let Some(raw) = token.map(str::trim).filter(|s| !s.is_empty()) else {
        return EdgeJwtVerificationOutcome::Unverified;
    };

    if let Some(srk) = secrets.service_role_key.as_deref() {
        if !srk.is_empty() && ct_eq(raw, srk) {
            return EdgeJwtVerificationOutcome::VerifiedApiKey {
                role: "service_role",
            };
        }
    }
    if let Some(anon) = secrets.anon_key.as_deref() {
        if !anon.is_empty() && ct_eq(raw, anon) {
            return EdgeJwtVerificationOutcome::VerifiedApiKey { role: "anon" };
        }
    }

    let Some(jwt_secret) = secrets.jwt_secret.as_deref().filter(|s| !s.is_empty()) else {
        return EdgeJwtVerificationOutcome::Unverified;
    };

    let mut validation = Validation::new(Algorithm::HS256);
    validation.validate_exp = true;
    validation.validate_aud = false;
    if let Some(iss) = &secrets.required_issuer {
        validation.set_issuer(std::slice::from_ref(iss));
    }

    let Ok(decoding_key) = DecodingKey::from_secret(jwt_secret.as_bytes()) else {
        return EdgeJwtVerificationOutcome::Unverified;
    };
    let Ok(token_data) = decode::<Value>(raw, &decoding_key, &validation) else {
        return EdgeJwtVerificationOutcome::Unverified;
    };

    let subject = token_data
        .claims
        .get("sub")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let role = token_data
        .claims
        .get("role")
        .and_then(Value::as_str)
        .map(str::to_owned);

    EdgeJwtVerificationOutcome::VerifiedJwt { subject, role }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{encode, EncodingKey, Header};
    use serde_json::json;

    #[test]
    fn verifies_opaque_keys_and_hs256_jwt_sub_while_rejecting_bad_signatures() {
        let secret = "super-secret-jwt-key-with-at-least-32-bytes";
        let secrets = EdgeProjectAuthSecrets {
            project_ref: "proj1".to_owned(),
            anon_key: Some("sb_publishable_abc123".to_owned()),
            service_role_key: Some("sb_secret_xyz987".to_owned()),
            jwt_secret: Some(secret.to_owned()),
            required_issuer: None,
        };

        assert_eq!(
            verify_edge_token(Some("sb_secret_xyz987"), &secrets),
            EdgeJwtVerificationOutcome::VerifiedApiKey {
                role: "service_role"
            }
        );

        let claims = json!({
            "sub": "user-uuid-42",
            "role": "authenticated",
            "exp": 4_102_444_800_u64
        });
        let jwt = encode(
            &Header::new(Algorithm::HS256),
            &claims,
            &EncodingKey::from_secret(secret.as_bytes()).unwrap(),
        )
        .unwrap();

        assert_eq!(
            verify_edge_token(Some(&jwt), &secrets),
            EdgeJwtVerificationOutcome::VerifiedJwt {
                subject: Some("user-uuid-42".to_owned()),
                role: Some("authenticated".to_owned())
            }
        );
        assert_eq!(
            verify_edge_token(Some("forged.jwt.token"), &secrets),
            EdgeJwtVerificationOutcome::Unverified
        );
    }
}
