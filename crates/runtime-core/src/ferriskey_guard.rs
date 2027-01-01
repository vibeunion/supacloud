//! Shared Zero-Fork FerrisKey (`v0.10.x`) data-plane guards, OIDC `JWKS` public-key
//! sanitization, and `SECRETS_ENCRYPTION_KEYS` (`id:base64`) derivation.

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use ring::digest::{digest, SHA256};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

/// Detects retired GoTrue-only JSON password/signup endpoints under Zero-Fork FerrisKey mode.
///
/// Standard OIDC 2.1 + PKCE and RFC 8693 endpoints (`/authorize`, `/token` with
/// `authorization_code` / `refresh_token` / `client_credentials` / `token-exchange`,
/// `/userinfo`, `/user`, `/logout`, `/introspect`, `/certs`, `/.well-known/*`, `/settings`,
/// `/admin/*`) return `None` and pass through untouched.
pub fn is_retired_gotrue_endpoint_in_ferriskey_mode(
    subpath: &str,
    query: Option<&str>,
) -> Option<&'static str> {
    let clean = subpath.trim_matches('/');
    if clean.eq_ignore_ascii_case("signup")
        || clean.eq_ignore_ascii_case("recover")
        || clean.eq_ignore_ascii_case("magiclink")
        || clean.eq_ignore_ascii_case("invite")
        || clean.eq_ignore_ascii_case("reauthenticate")
        || clean.eq_ignore_ascii_case("sso")
    {
        return Some("retired_gotrue_json_endpoint");
    }
    if clean.eq_ignore_ascii_case("token") || clean.eq_ignore_ascii_case("oauth/token") {
        if let Some(q) = query {
            let is_password_grant = url::form_urlencoded::parse(q.as_bytes()).any(|(k, v)| {
                k.eq_ignore_ascii_case("grant_type") && v.trim().eq_ignore_ascii_case("password")
            });
            if is_password_grant {
                return Some("retired_gotrue_ropc_password_grant");
            }
        }
    }
    None
}

/// Builds the canonical `410 UPGRADE_TO_OIDC_PKCE` diagnostic payload shared across
/// `supacloud-data-gateway`, `supacloud-control-bff`, and `supacloud-standalone`.
pub fn build_ferriskey_410_upgrade_payload(
    realm: &str,
    subpath: &str,
    reason: &'static str,
) -> Value {
    json!({
        "code": "UPGRADE_TO_OIDC_PKCE",
        "error": "deprecated_gotrue_endpoint",
        "reason": reason,
        "message": "Legacy GoTrue password/signup JSON endpoints are retired under Zero-Fork FerrisKey mode. Migrate to standard OIDC 2.1 Authorization Code + PKCE.",
        "engine": "ferriskey",
        "realm": realm,
        "retired_endpoint": format!("/auth/v1/{}", subpath.trim_matches('/')),
        "sdk_client": "SupaCloudFerrisKeyOidcClient",
        "oidc_discovery_url": "/auth/v1/.well-known/openid-configuration",
        "authorization_endpoint": "/auth/v1/authorize",
        "token_endpoint": "/auth/v1/token",
    })
}

/// Builds an HTTP `410 Gone` Axum response carrying [`build_ferriskey_410_upgrade_payload`].
pub fn build_ferriskey_410_upgrade_response(
    realm: &str,
    subpath: &str,
    reason: &'static str,
) -> Response {
    (
        StatusCode::GONE,
        Json(build_ferriskey_410_upgrade_payload(realm, subpath, reason)),
    )
        .into_response()
}

/// Extracts the FerrisKey realm slug from a realm base URL (`.../realms/{realm}` or
/// `.../realms/{realm}/...`), falling back to `default_realm` when absent.
pub fn extract_realm_from_upstream_url<'a>(
    upstream_url: &'a str,
    default_realm: &'a str,
) -> &'a str {
    let trimmed = upstream_url.trim().trim_end_matches('/');
    if let Some((_, tail)) = trimmed.split_once("/realms/") {
        let seg = tail.split('/').next().unwrap_or("").trim();
        if !seg.is_empty() {
            return seg;
        }
    }
    default_realm
}

/// Sanitizes an upstream OIDC `JWKS` JSON document (`{"keys": [...]}` or `[...]`)
/// into a strictly public asymmetric verification keyset (`EC`/`ES256`, `RSA`/`RS256`,
/// `OKP`/`EdDSA`), stripping any private or symmetric (`oct`) key material and normalizing
/// missing `alg` fields so `Postrust`, `Data-Gateway`, `Realtime`, and `Edge Runtime`
/// verify FerrisKey realm tokens uniformly.
pub fn sanitize_public_jwks_document(raw_jwks: &Value) -> Option<Value> {
    let items = raw_jwks
        .get("keys")
        .and_then(Value::as_array)
        .or_else(|| raw_jwks.as_array())?;
    let mut clean_keys = Vec::new();
    let mut seen_kids = BTreeSet::new();

    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(kty) = obj.get("kty").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if !matches!(kty, "EC" | "RSA" | "OKP") {
            continue;
        }
        if let Some(use_val) = obj.get("use").and_then(Value::as_str) {
            if use_val.trim().eq_ignore_ascii_case("enc") {
                continue;
            }
        }
        let crv = obj.get("crv").and_then(Value::as_str).map(str::trim);
        let inferred_alg = obj
            .get("alg")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(match (kty, crv) {
                ("EC", Some("P-256") | None) => Some("ES256"),
                ("RSA", _) => Some("RS256"),
                ("OKP", Some("Ed25519") | None) => Some("EdDSA"),
                _ => None,
            });
        let Some(alg) = inferred_alg else {
            continue;
        };
        if !matches!(alg, "ES256" | "RS256" | "EdDSA") {
            continue;
        }
        // Validate required public coordinates exist before accepting the JWK.
        let coords_ok = match kty {
            "EC" => {
                obj.get("x")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                    && obj
                        .get("y")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
            }
            "RSA" => {
                obj.get("n")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                    && obj
                        .get("e")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
            }
            "OKP" => obj
                .get("x")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty()),
            _ => false,
        };
        if !coords_ok {
            continue;
        }

        let mut clean = Map::new();
        clean.insert("kty".to_owned(), Value::String(kty.to_owned()));
        clean.insert("alg".to_owned(), Value::String(alg.to_owned()));
        for field in ["crv", "use", "kid", "x", "y", "n", "e", "key_ops"] {
            if let Some(val) = obj.get(field) {
                if !val.is_null() {
                    clean.insert(field.to_owned(), val.clone());
                }
            }
        }
        if !clean.contains_key("kid") {
            let fp = hex::encode(
                digest(
                    &SHA256,
                    serde_json::to_vec(&Value::Object(clean.clone()))
                        .unwrap_or_default()
                        .as_slice(),
                )
                .as_ref(),
            );
            clean.insert("kid".to_owned(), Value::String(fp[..16].to_owned()));
        }
        let dedup_key = clean
            .get("kid")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        if seen_kids.insert(dedup_key) {
            clean_keys.push(Value::Object(clean));
        }
    }

    (!clean_keys.is_empty()).then(|| json!({ "keys": clean_keys }))
}

/// Derives an upstream FerrisKey `v0.10.x`-compliant `SECRETS_ENCRYPTION_KEYS` entry
/// (`{key_id}:{base64_32_bytes}`) from `FERRISKEY_MASTER_KEY` (64-char hex or raw secret).
///
/// Upstream FerrisKey refuses startup unless every `SECRETS_ENCRYPTION_KEYS` entry uses an
/// `[A-Za-z0-9_-]+` key ID followed by `:` and exact 32-byte standard Base64 material.
pub fn derive_ferriskey_secrets_encryption_key_spec(
    key_id: &str,
    master_key_hex_or_raw: &str,
) -> Option<String> {
    let clean_id = key_id.trim();
    let trimmed_secret = master_key_hex_or_raw.trim();
    if clean_id.is_empty()
        || !clean_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        || trimmed_secret.len() < 32
    {
        return None;
    }
    let key_bytes: [u8; 32] = if trimmed_secret.len() == 64 {
        match hex::decode(trimmed_secret) {
            Ok(decoded) if decoded.len() == 32 => {
                let mut arr = [0u8; 32];
                arr.copy_from_slice(&decoded);
                arr
            }
            _ => {
                let d = digest(&SHA256, trimmed_secret.as_bytes());
                let mut arr = [0u8; 32];
                arr.copy_from_slice(d.as_ref());
                arr
            }
        }
    } else {
        let d = digest(&SHA256, trimmed_secret.as_bytes());
        let mut arr = [0u8; 32];
        arr.copy_from_slice(d.as_ref());
        arr
    };
    Some(format!("{clean_id}:{}", BASE64_STANDARD.encode(key_bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_jwks_strips_private_and_symmetric_keys_and_infers_alg() {
        let raw = json!({
            "keys": [
                {
                    "kty": "EC",
                    "crv": "P-256",
                    "kid": "fk-realm-key-1",
                    "use": "sig",
                    "x": "hwhsUGLzMz1lbe9D90SCNUGlxhmxbt3s9qLk_qjfesU",
                    "y": "XB4LWdVUEUQe5c0SFP6gRC7gqpCo7mQ0gHUHeYJ4xHk",
                    "d": "MUST_BE_STRIPPED_PRIVATE_SCALAR"
                },
                {
                    "kty": "oct",
                    "alg": "HS256",
                    "kid": "sym-1",
                    "k": "MUST_BE_DROPPED"
                }
            ]
        });
        let sanitized = sanitize_public_jwks_document(&raw).expect("valid public jwks");
        let keys = sanitized["keys"].as_array().unwrap();
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0]["kid"], "fk-realm-key-1");
        assert_eq!(keys[0]["alg"], "ES256");
        assert!(keys[0].get("d").is_none());
    }

    #[test]
    fn derives_32_byte_ferriskey_secrets_encryption_key_spec() {
        let hex64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let spec = derive_ferriskey_secrets_encryption_key_spec("k1", hex64).unwrap();
        let (id, b64) = spec.split_once(':').unwrap();
        assert_eq!(id, "k1");
        assert_eq!(BASE64_STANDARD.decode(b64).unwrap().len(), 32);
        assert!(derive_ferriskey_secrets_encryption_key_spec("k1", "too-short").is_none());
    }

    #[test]
    fn detects_retired_gotrue_routes_and_passes_standard_oidc() {
        assert_eq!(
            is_retired_gotrue_endpoint_in_ferriskey_mode("/signup", None),
            Some("retired_gotrue_json_endpoint")
        );
        assert_eq!(
            is_retired_gotrue_endpoint_in_ferriskey_mode("token", Some("grant_type=password")),
            Some("retired_gotrue_ropc_password_grant")
        );
        assert_eq!(
            is_retired_gotrue_endpoint_in_ferriskey_mode(
                "oauth/token",
                Some("grant_type=authorization_code")
            ),
            None
        );
        assert_eq!(
            extract_realm_from_upstream_url("http://127.0.0.1:3333/realms/seagoo", "local"),
            "seagoo"
        );
    }
}
