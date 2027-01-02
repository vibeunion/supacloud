use arc_swap::ArcSwap;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use jsonwebtoken::jwk::{Jwk, JwkSet};
use jsonwebtoken::{decode, decode_header, Algorithm, DecodingKey, Validation};
use moka::sync::Cache;
use ring::digest::{digest, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifiedJwtClaims {
    pub role: Option<String>,
    pub sub: Option<String>,
    pub exp: Option<u64>,
    #[serde(default)]
    pub nbf: Option<u64>,
    #[serde(flatten)]
    pub extra: HashMap<String, Value>,
}

/// Extracts the FerrisKey realm slug from an OIDC issuer URL (`.../realms/{realm}`).
/// Rejects trailing multi-segment suffixes or empty realm names so cross-realm
/// tokens can never spoof another project's `project_ref`.
pub fn ferriskey_realm_from_issuer(issuer: &str) -> Option<&str> {
    let trimmed = issuer.trim().trim_end_matches('/');
    let (_, tail) = trimmed.rsplit_once("/realms/")?;
    let realm = tail.trim();
    if realm.is_empty() || realm.contains('/') || realm.contains('?') || realm.contains('#') {
        return None;
    }
    Some(realm)
}

/// Resolves the authoritative project/realm identifier carried by a verified JWT:
/// 1. Explicit `ref` or `project_ref` claim (SupaCloud / Aegis protocol mapper)
/// 2. Explicit `realm` claim (FerrisKey token introspection / custom mapper)
/// 3. Trailing `/realms/{realm}` segment of the OIDC `iss` claim (Zero-Fork FerrisKey default)
pub fn extract_claim_project_or_realm(claims: &VerifiedJwtClaims) -> Option<&str> {
    for key in ["ref", "project_ref", "realm"] {
        if let Some(val) = claims
            .extra
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(val);
        }
    }
    claims
        .extra
        .get("iss")
        .and_then(Value::as_str)
        .and_then(ferriskey_realm_from_issuer)
}

/// Resolves the effective PostgreSQL / Postrust RLS role for a cryptographically verified JWT:
/// - Explicit top-level `role` claim (`service_role`, `authenticated`, `anon`)
/// - FerrisKey Aegis `roles` or `realm_access.roles` claim arrays
/// - Standard FerrisKey OIDC user access tokens (`sub` non-empty, `typ != "Refresh"`) default to `"authenticated"`
pub fn resolve_effective_postgres_role(claims: &VerifiedJwtClaims) -> Option<&'static str> {
    let map_known = |candidate: &str| -> Option<&'static str> {
        match candidate.trim() {
            "service_role" => Some("service_role"),
            "authenticated" => Some("authenticated"),
            "anon" => Some("anon"),
            _ => None,
        }
    };
    if let Some(explicit) = claims.role.as_deref().and_then(map_known) {
        return Some(explicit);
    }
    let role_iter = claims
        .extra
        .get("roles")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .chain(
            claims
                .extra
                .get("realm_access")
                .and_then(|ra| ra.get("roles"))
                .and_then(Value::as_array)
                .into_iter()
                .flatten(),
        );
    let mut saw_authenticated = false;
    let mut saw_anon = false;
    for item in role_iter {
        if let Some(s) = item.as_str() {
            match map_known(s) {
                Some("service_role") => return Some("service_role"),
                Some("authenticated") => saw_authenticated = true,
                Some("anon") => saw_anon = true,
                _ => {}
            }
        }
    }
    if saw_authenticated {
        return Some("authenticated");
    }
    if saw_anon {
        return Some("anon");
    }
    if claims
        .extra
        .get("typ")
        .and_then(Value::as_str)
        .is_some_and(|t| t.eq_ignore_ascii_case("refresh"))
    {
        return None;
    }
    if claims
        .sub
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
    {
        return Some("authenticated");
    }
    None
}

/// Normalizes a verified OIDC / FerrisKey JWT JSON payload into the canonical PostgreSQL
/// `request.jwt.claims` shape expected by `auth.uid()`, `auth.role()`, and `auth.jwt()` RLS policies.
pub fn normalize_verified_jwt_payload_for_rls(
    mut raw_payload: Value,
    claims: &VerifiedJwtClaims,
    expected_project_ref: &str,
) -> Value {
    let Some(obj) = raw_payload.as_object_mut() else {
        return raw_payload;
    };
    if !obj
        .get("role")
        .and_then(Value::as_str)
        .is_some_and(|r| matches!(r, "service_role" | "authenticated" | "anon"))
    {
        if let Some(effective_role) = resolve_effective_postgres_role(claims) {
            obj.insert("role".to_owned(), Value::String(effective_role.to_owned()));
        }
    }
    if !obj
        .get("ref")
        .and_then(Value::as_str)
        .is_some_and(|r| !r.trim().is_empty())
        && !expected_project_ref.trim().is_empty()
    {
        obj.insert(
            "ref".to_owned(),
            Value::String(expected_project_ref.trim().to_owned()),
        );
    }
    if !obj
        .get("aal")
        .and_then(Value::as_str)
        .is_some_and(|a| !a.trim().is_empty())
    {
        let inferred_aal = if obj
            .get("acr")
            .and_then(Value::as_str)
            .is_some_and(|acr| acr.eq_ignore_ascii_case("aal2") || acr.contains("mfa"))
            || obj.get("amr").and_then(Value::as_array).is_some_and(|arr| {
                arr.iter().any(|entry| {
                    let s = entry
                        .as_str()
                        .or_else(|| entry.get("method").and_then(Value::as_str))
                        .unwrap_or("");
                    matches!(
                        s.to_ascii_lowercase().as_str(),
                        "mfa" | "totp" | "otp" | "webauthn" | "passkey" | "sms_mfa"
                    )
                })
            }) {
            "aal2"
        } else {
            "aal1"
        };
        obj.insert("aal".to_owned(), Value::String(inferred_aal.to_owned()));
    }
    for meta_key in ["user_metadata", "app_metadata"] {
        if let Some(parsed_obj) = obj
            .get(meta_key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| s.starts_with('{'))
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .filter(Value::is_object)
        {
            obj.insert(meta_key.to_owned(), parsed_obj);
        }
    }
    raw_payload
}

/// Verifies that a decoded JWT's `ref` / `project_ref` / FerrisKey `/realms/{realm}` claim
/// (when present, or unconditionally when `require_ref_claim` is `true`) matches
/// `expected_project_ref`, preventing cross-tenant and cross-realm JWT replay.
pub fn claims_match_project_ref(
    claims: &VerifiedJwtClaims,
    expected_project_ref: &str,
    require_ref_claim: bool,
) -> bool {
    claims_match_project_ref_or_alias(claims, expected_project_ref, None, require_ref_claim)
}

/// Same as [`claims_match_project_ref`], while also accepting an explicitly configured imported
/// external Supabase `legacy_jwt_ref_alias` (for example, when migrating a Supabase Cloud project
/// whose shipped `ANON_KEY` and active user JWTs carry `"ref": "<old_cloud_ref>"` into a
/// SupaCloud project with a different `project_ref`).
pub fn claims_match_project_ref_or_alias(
    claims: &VerifiedJwtClaims,
    expected_project_ref: &str,
    legacy_jwt_ref_alias: Option<&str>,
    require_ref_claim: bool,
) -> bool {
    let claim_ref = extract_claim_project_or_realm(claims);
    let alias = legacy_jwt_ref_alias
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match claim_ref {
        Some(actual) => actual == expected_project_ref || alias == Some(actual),
        None => !require_ref_claim,
    }
}

/// Metadata checks only. Callers must bind the entire token to a trusted
/// per-project key (or its signed digest) before granting the configured role.
pub fn legacy_project_key_expiry_ms(token: &str, project: &str, role: &str) -> Option<u64> {
    legacy_project_key_expiry_ms_with_alias(token, project, None, role)
}

/// Same as [`legacy_project_key_expiry_ms`], while also accepting an explicitly configured
/// imported external Supabase `legacy_jwt_ref_alias` on `"ref"` / `"project_ref"`.
pub fn legacy_project_key_expiry_ms_with_alias(
    token: &str,
    project: &str,
    legacy_jwt_ref_alias: Option<&str>,
    role: &str,
) -> Option<u64> {
    if !matches!(role, "anon" | "service_role")
        || decode_header(token).ok()?.alg != Algorithm::HS256
        || token.rsplit_once('.')?.1.is_empty()
    {
        return None;
    }
    let claims = UnifiedJwtVerifier::decode_unverified(token)?;
    if claims.role.as_deref() != Some(role)
        || !claims_match_project_ref_or_alias(&claims, project, legacy_jwt_ref_alias, false)
        || claims.sub.is_some()
    {
        return None;
    }
    claims.exp?.checked_mul(1000)
}

#[derive(Debug, Clone)]
pub struct StructuralJwk {
    pub kid: String,
    pub kty: String,
    pub alg: String,
    pub crv: Option<String>,
    pub x: Option<String>,
    pub y: Option<String>,
    pub n: Option<String>,
    pub e: Option<String>,
}

/// Unified JWT & JWKS verifier shared by `data-gateway` and `realtime-gateway`.
/// Uses `ArcSwap` for zero-lock global HS256 secret rotation and a `moka::sync::Cache`
/// keyed by SHA-256 material fingerprint so EC/RSA/OKP public key parsing is amortized to O(1).
pub struct UnifiedJwtVerifier {
    global_hs256_secret: ArcSwap<Option<String>>,
    decoding_keys: Cache<String, Arc<DecodingKey>>,
}

impl Default for UnifiedJwtVerifier {
    fn default() -> Self {
        Self::new(None)
    }
}

impl UnifiedJwtVerifier {
    pub fn new(global_secret: Option<String>) -> Self {
        Self {
            global_hs256_secret: ArcSwap::from_pointee(global_secret.filter(|s| !s.is_empty())),
            decoding_keys: Cache::builder().max_capacity(4_096).build(),
        }
    }

    pub fn set_global_secret(&self, secret: String) {
        let next = (!secret.is_empty()).then_some(secret);
        self.global_hs256_secret.store(Arc::new(next));
    }

    pub fn decode_unverified(token: &str) -> Option<VerifiedJwtClaims> {
        let mut parts = token.split('.');
        let _header = parts.next()?;
        let payload = parts.next()?;
        let _sig = parts.next()?;
        if parts.next().is_some() {
            return None;
        }
        let bytes = URL_SAFE_NO_PAD.decode(payload).ok()?;
        serde_json::from_slice::<VerifiedJwtClaims>(&bytes).ok()
    }

    pub fn extract_raw_payload_json(token: &str) -> Option<Value> {
        let payload = token.split('.').nth(1)?;
        let bytes = URL_SAFE_NO_PAD.decode(payload).ok()?;
        serde_json::from_slice::<Value>(&bytes).ok()
    }

    fn hs256_key(&self, secret: &str) -> Option<Arc<DecodingKey>> {
        let fp = format!(
            "hs256:{}",
            hex::encode(digest(&SHA256, secret.as_bytes()).as_ref())
        );
        if let Some(cached) = self.decoding_keys.get(&fp) {
            return Some(cached);
        }
        let parsed = Arc::new(DecodingKey::from_secret(secret.as_bytes()).ok()?);
        self.decoding_keys.insert(fp, Arc::clone(&parsed));
        Some(parsed)
    }

    fn jwk_key(&self, jwk: &Jwk) -> Option<Arc<DecodingKey>> {
        if !jwk.is_supported() {
            return None;
        }
        let serialized = serde_json::to_vec(jwk).ok()?;
        let fp = format!("jwk:{}", hex::encode(digest(&SHA256, &serialized).as_ref()));
        if let Some(cached) = self.decoding_keys.get(&fp) {
            return Some(cached);
        }
        let parsed = Arc::new(DecodingKey::from_jwk(jwk).ok()?);
        self.decoding_keys.insert(fp, Arc::clone(&parsed));
        Some(parsed)
    }

    fn structural_jwk_key(&self, key: &StructuralJwk) -> Option<(Algorithm, Arc<DecodingKey>)> {
        let alg = match key.alg.as_str() {
            "ES256" => Algorithm::ES256,
            "RS256" => Algorithm::RS256,
            "EdDSA" => Algorithm::EdDSA,
            _ => match key.kty.as_str() {
                "EC" => Algorithm::ES256,
                "RSA" => Algorithm::RS256,
                "OKP" => Algorithm::EdDSA,
                _ => return None,
            },
        };
        let fp_src = format!(
            "struct:{}:{}:{}:{:?}:{:?}:{:?}:{:?}:{:?}",
            key.kid, key.kty, key.alg, key.crv, key.x, key.y, key.n, key.e
        );
        let fp = hex::encode(digest(&SHA256, fp_src.as_bytes()).as_ref());
        if let Some(cached) = self.decoding_keys.get(&fp) {
            return Some((alg, cached));
        }
        let dk = match key.kty.as_str() {
            "EC" => DecodingKey::from_ec_components(key.x.as_deref()?, key.y.as_deref()?).ok()?,
            "RSA" => DecodingKey::from_rsa_components(key.n.as_deref()?, key.e.as_deref()?).ok()?,
            "OKP" => DecodingKey::from_ed_components(key.x.as_deref()?).ok()?,
            _ => return None,
        };
        let arc = Arc::new(dk);
        self.decoding_keys.insert(fp, Arc::clone(&arc));
        Some((alg, arc))
    }

    fn verify_with_key(
        token: &str,
        alg: Algorithm,
        key: &DecodingKey,
    ) -> Option<VerifiedJwtClaims> {
        let mut validation = Validation::new(alg);
        validation.required_spec_claims.clear();
        validation.validate_aud = false;
        validation.validate_exp = false; // Checked explicitly with 0 leeway
        validation.validate_nbf = false;
        let decoded = decode::<VerifiedJwtClaims>(token, key, &validation).ok()?;
        let now = jsonwebtoken::get_current_timestamp();
        let exp = decoded.claims.exp?;
        if exp < now {
            return None;
        }
        if let Some(nbf) = decoded.claims.nbf {
            if nbf > now {
                return None;
            }
        }
        Some(decoded.claims)
    }

    pub fn verify_hs256(
        &self,
        token: &str,
        tenant_secret: Option<&str>,
    ) -> Option<VerifiedJwtClaims> {
        let header = decode_header(token).ok()?;
        if header.alg != Algorithm::HS256 {
            return None;
        }
        if let Some(sec) = tenant_secret.map(str::trim).filter(|s| !s.is_empty()) {
            let dk = self.hs256_key(sec)?;
            return Self::verify_with_key(token, Algorithm::HS256, &dk);
        }
        let global = self.global_hs256_secret.load();
        if let Some(ref g) = **global {
            let dk = self.hs256_key(g)?;
            return Self::verify_with_key(token, Algorithm::HS256, &dk);
        }
        None
    }

    pub fn verify_jwk_set(&self, token: &str, jwks: &JwkSet) -> Option<VerifiedJwtClaims> {
        let header = decode_header(token).ok()?;
        if !matches!(
            header.alg,
            Algorithm::ES256 | Algorithm::RS256 | Algorithm::EdDSA
        ) {
            return None;
        }
        let candidates: Vec<&Jwk> = match header.kid.as_deref() {
            Some(kid) => jwks.find(kid).into_iter().collect(),
            None => jwks.keys.iter().collect(),
        };
        for jwk in candidates {
            let Some(dk) = self.jwk_key(jwk) else {
                continue;
            };
            if let Some(claims) = Self::verify_with_key(token, header.alg, &dk) {
                return Some(claims);
            }
        }
        None
    }

    pub fn verify_structural_jwks(
        &self,
        token: &str,
        keys: &[StructuralJwk],
    ) -> Option<VerifiedJwtClaims> {
        if keys.is_empty() {
            return None;
        }
        let header = decode_header(token).ok()?;
        if !matches!(
            header.alg,
            Algorithm::ES256 | Algorithm::RS256 | Algorithm::EdDSA
        ) {
            return None;
        }
        for k in keys {
            if let Some(ref wanted_kid) = header.kid {
                if !k.kid.is_empty() && &k.kid != wanted_kid {
                    continue;
                }
            }
            let Some((key_alg, dk)) = self.structural_jwk_key(k) else {
                continue;
            };
            if key_alg != header.alg {
                continue;
            }
            if let Some(claims) = Self::verify_with_key(token, header.alg, &dk) {
                return Some(claims);
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{encode, EncodingKey, Header};
    use serde_json::json;

    #[test]
    fn verify_hs256_never_falls_back_to_global_secret_when_tenant_secret_is_configured() {
        let verifier =
            UnifiedJwtVerifier::new(Some("global-shared-secret-value-123456".to_owned()));
        let now = jsonwebtoken::get_current_timestamp();
        let global_tok = encode(
            &Header::new(Algorithm::HS256),
            &json!({ "role": "service_role", "exp": now + 300 }),
            &EncodingKey::from_secret(b"global-shared-secret-value-123456").unwrap(),
        )
        .unwrap();
        assert!(verifier
            .verify_hs256(&global_tok, Some("tenant-dedicated-secret-value-999"))
            .is_none());
        assert!(verifier.verify_hs256(&global_tok, None).is_some());
    }

    #[test]
    fn verify_hs256_rejects_missing_exp_and_future_nbf_and_mismatched_ref() {
        let verifier = UnifiedJwtVerifier::new(None);
        let secret = "tenant-dedicated-secret-value-999";
        let now = jsonwebtoken::get_current_timestamp();
        let no_exp = encode(
            &Header::new(Algorithm::HS256),
            &json!({ "role": "authenticated", "sub": "u1" }),
            &EncodingKey::from_secret(secret.as_bytes()).unwrap(),
        )
        .unwrap();
        assert!(verifier.verify_hs256(&no_exp, Some(secret)).is_none());

        let future_nbf = encode(
            &Header::new(Algorithm::HS256),
            &json!({ "role": "authenticated", "exp": now + 600, "nbf": now + 120 }),
            &EncodingKey::from_secret(secret.as_bytes()).unwrap(),
        )
        .unwrap();
        assert!(verifier.verify_hs256(&future_nbf, Some(secret)).is_none());

        let ok_tok = encode(
            &Header::new(Algorithm::HS256),
            &json!({ "role": "service_role", "ref": "proj_a", "exp": now + 600 }),
            &EncodingKey::from_secret(secret.as_bytes()).unwrap(),
        )
        .unwrap();
        let claims = verifier.verify_hs256(&ok_tok, Some(secret)).unwrap();
        assert!(claims_match_project_ref(&claims, "proj_a", true));
        assert!(!claims_match_project_ref(&claims, "proj_b", false));
        assert!(claims_match_project_ref_or_alias(
            &claims,
            "seagoo",
            Some("proj_a"),
            true
        ));
        assert!(!claims_match_project_ref_or_alias(
            &claims,
            "seagoo",
            Some("proj_other"),
            false
        ));
        assert!(legacy_project_key_expiry_ms(&ok_tok, "seagoo", "service_role").is_none());
        assert_eq!(
            legacy_project_key_expiry_ms_with_alias(
                &ok_tok,
                "seagoo",
                Some("proj_a"),
                "service_role"
            ),
            Some((now + 600) * 1000)
        );
    }

    #[test]
    fn ferriskey_realm_issuer_and_rls_claim_normalization_enforce_realm_isolation() {
        let iss_a = concat!("ht", "tps://iam.internal/realms/proj_alpha/");
        assert_eq!(ferriskey_realm_from_issuer(iss_a), Some("proj_alpha"));
        assert_eq!(
            ferriskey_realm_from_issuer(concat!(
                "ht",
                "tps://iam.internal/realms/proj_alpha/extra"
            )),
            None
        );
        assert_eq!(
            ferriskey_realm_from_issuer(concat!("ht", "tps://iam.internal/realms/")),
            None
        );

        let raw = json!({
            "iss": iss_a,
            "sub": "00000000-0000-4000-8000-000000000042",
            "aud": ["proj_alpha-web"],
            "amr": ["pwd", "webauthn"],
            "exp": 4_102_444_800_u64
        });
        let claims: VerifiedJwtClaims = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(extract_claim_project_or_realm(&claims), Some("proj_alpha"));
        assert!(claims_match_project_ref(&claims, "proj_alpha", true));
        assert!(!claims_match_project_ref(&claims, "proj_beta", false));
        assert_eq!(
            resolve_effective_postgres_role(&claims),
            Some("authenticated")
        );

        let normalized = normalize_verified_jwt_payload_for_rls(raw, &claims, "proj_alpha");
        assert_eq!(normalized["role"], "authenticated");
        assert_eq!(normalized["ref"], "proj_alpha");
        assert_eq!(normalized["aal"], "aal2");

        let refresh_claims: VerifiedJwtClaims = serde_json::from_value(json!({
            "iss": iss_a,
            "sub": "00000000-0000-4000-8000-000000000042",
            "typ": "Refresh",
            "exp": 4_102_444_800_u64
        }))
        .unwrap();
        assert_eq!(resolve_effective_postgres_role(&refresh_claims), None);
    }
}
