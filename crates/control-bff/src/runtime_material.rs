//! Unified `/auth/v1` GoTrue proxy, `GET /v1/projects/{project_ref}/internal/runtime-env`
//! attested materializer, and Tenant-Scoped Shared GoTrue Admin Broker.
//!
//! Bridges opaque `sb_publishable_*` / `sb_secret_*`, aligned HS256 `anon` / `service_role`
//! JWTs, and ES256 service JWTs across `local`, `owner`, and `shared` auth runtime modes.

use crate::state::{json_error, ControlBffState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use p256::elliptic_curve::sec1::ToSec1Point;
use p256::pkcs8::EncodePrivateKey;
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::SystemTime;
use supacloud_fs_authority::tenant_env::{legacy_api_keys_enabled, read_tenant_env};
use supacloud_meta_db::crypto::{
    decrypt_secret_if_needed, encrypt_secret_if_needed, hash_secret_api_key, sha256_hex,
};
use supacloud_meta_db::AuthPrincipal;
use supacloud_runtime_core::security::{decode_b64url_opt, system_time_to_ms};
use url::Url;

type HmacSha256 = Hmac<Sha256>;

const MASKED_SECRET_VALUE: &str = "********";
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthRuntimeMode {
    Local,
    Owner,
    Shared,
}

impl AuthRuntimeMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Owner => "owner",
            Self::Shared => "shared",
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct LoadedProjectMaterial {
    pub(crate) project_ref: String,
    pub(crate) status: String,
    pub(crate) jwt_secret: String,
    pub(crate) anon_key: String,
    pub(crate) anon_key_hash: Option<String>,
    pub(crate) service_role_key: String,
    pub(crate) service_role_key_hash: Option<String>,
    pub(crate) publishable_key: String,
    pub(crate) secret_key: String,
    pub(crate) secret_key_hash: Option<String>,
    pub(crate) gotrue_url: Option<String>,
    pub(crate) postrust_port: Option<u16>,
    pub(crate) gotrue_port: Option<u16>,
    pub(crate) site_url: Option<String>,
    pub(crate) uri_allow_list: Option<String>,
    pub(crate) api_url: Option<String>,
    pub(crate) config: Value,
    pub(crate) from_meta_db: bool,
    pub(crate) legacy_api_keys_enabled: bool,
    pub(crate) legacy_jwt_ref: Option<String>,
    pub(crate) tenant_env: BTreeMap<String, String>,
}

fn now_epoch_secs() -> i64 {
    (system_time_to_ms(SystemTime::now()) / 1000) as i64
}

fn previous_secrets_key() -> Option<String> {
    std::env::var("SECRETS_ENCRYPTION_KEY_PREVIOUS")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| s.len() >= 32)
}

fn decrypt_opt(raw: Option<String>, active_key: &str, legacy_key: Option<&str>) -> Option<String> {
    let val = raw.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())?;
    decrypt_secret_if_needed(&val, active_key, legacy_key)
        .ok()
        .filter(|s| !s.trim().is_empty())
}

pub fn resolve_auth_runtime_mode(
    state: &ControlBffState,
    project_ref: &str,
) -> (AuthRuntimeMode, String) {
    if let Some(owner) = state.auth_runtime_owner_ref.as_deref() {
        return if owner == project_ref {
            (AuthRuntimeMode::Owner, project_ref.to_owned())
        } else {
            (AuthRuntimeMode::Shared, owner.to_owned())
        };
    }

    // Per-tenant shared GoTrue mode via `<ref>_gotrue.shared` marker or `<ref>.env`
    let shared_marker = state
        .tenants_dir
        .join(format!("{project_ref}_gotrue.shared"));
    if shared_marker.try_exists().unwrap_or(false) {
        if let Ok(raw_owner) = std::fs::read_to_string(&shared_marker) {
            let owner = raw_owner.trim();
            if !owner.is_empty()
                && owner != project_ref
                && supacloud_runtime_core::security::is_valid_project_ref(owner)
            {
                return (AuthRuntimeMode::Shared, owner.to_owned());
            }
        }
    }
    if let Ok(env) = read_tenant_env(&state.tenants_dir, project_ref) {
        let env_owner = env
            .get("SUPACLOUD_AUTH_AUTHORITY_REF")
            .map(|s| s.trim())
            .filter(|s| {
                !s.is_empty()
                    && *s != project_ref
                    && supacloud_runtime_core::security::is_valid_project_ref(s)
            });
        let env_shared = env
            .get("SUPACLOUD_AUTH_RUNTIME_MODE")
            .is_some_and(|m| m.trim().eq_ignore_ascii_case("shared"));
        if let Some(owner) = env_owner {
            return (AuthRuntimeMode::Shared, owner.to_owned());
        }
        if env_shared {
            return (AuthRuntimeMode::Shared, project_ref.to_owned());
        }
    }

    let guard = state.mem.lock();
    if let Some(mat) = guard.project_runtime_materials.get(project_ref) {
        if let Some(obj) = mat.config.as_object() {
            let cfg_owner = obj
                .get("auth_authority_ref")
                .or_else(|| obj.get("auth_owner_ref"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty()
                        && *s != project_ref
                        && supacloud_runtime_core::security::is_valid_project_ref(s)
                });
            let cfg_shared = obj
                .get("auth_runtime_mode")
                .or_else(|| obj.get("auth_mode"))
                .and_then(Value::as_str)
                .is_some_and(|m| m.trim().eq_ignore_ascii_case("shared"));
            if let Some(owner) = cfg_owner {
                return (AuthRuntimeMode::Shared, owner.to_owned());
            }
            if cfg_shared {
                return (AuthRuntimeMode::Shared, project_ref.to_owned());
            }
        }
    }

    (AuthRuntimeMode::Local, project_ref.to_owned())
}

pub fn hmac_sha256_bytes(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts arbitrary key len");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// Mints a durable HS256 Supabase project role JWT (`anon` or `service_role`).
pub fn mint_hs256_project_role_jwt(project_ref: &str, role: &str, jwt_secret: &str) -> String {
    let now = now_epoch_secs();
    let payload = json!({
        "iss": "supabase",
        "ref": project_ref,
        "role": role,
        "iat": now,
        "exp": now + 315_360_000,
    });
    let key = EncodingKey::from_secret(jwt_secret.as_bytes()).expect("HS256 secret encoding key");
    encode(&Header::new(Algorithm::HS256), &payload, &key).expect("encode HS256 project role JWT")
}

pub(crate) fn parse_jwt_parts(token: &str) -> Option<(&str, &str, &str, Value, Value)> {
    let mut iter = token.split('.');
    let h = iter.next()?;
    let p = iter.next()?;
    let s = iter.next()?;
    if iter.next().is_some() || h.is_empty() || p.is_empty() || s.is_empty() {
        return None;
    }
    let header_bytes = decode_b64url_opt(h)?;
    let payload_bytes = decode_b64url_opt(p)?;
    let header: Value = serde_json::from_slice(&header_bytes).ok()?;
    let payload: Value = serde_json::from_slice(&payload_bytes).ok()?;
    Some((h, p, s, header, payload))
}

fn jwt_not_expired(payload: &Value) -> bool {
    let now = now_epoch_secs();
    if payload
        .get("nbf")
        .and_then(Value::as_i64)
        .is_some_and(|nbf| nbf > now)
    {
        return false;
    }
    payload
        .get("exp")
        .and_then(Value::as_i64)
        .is_some_and(|exp| exp > now)
}

pub fn verify_hs256_project_jwt(token: &str, jwt_secret: &str) -> Option<Value> {
    if jwt_secret.is_empty() || token.rsplit_once('.')?.1.is_empty() {
        return None;
    }
    let header = jsonwebtoken::decode_header(token).ok()?;
    if header.alg != Algorithm::HS256 {
        return None;
    }
    let key = jsonwebtoken::DecodingKey::from_secret(jwt_secret.as_bytes()).ok()?;
    let mut validation = jsonwebtoken::Validation::new(Algorithm::HS256);
    validation.required_spec_claims.clear();
    validation.validate_aud = false;
    validation.validate_exp = false;
    validation.validate_nbf = false;
    let decoded = jsonwebtoken::decode::<Value>(token, &key, &validation).ok()?;
    if !jwt_not_expired(&decoded.claims) {
        return None;
    }
    Some(decoded.claims)
}

pub(crate) fn is_aligned_role_jwt_with_alias(
    candidate: &str,
    project_ref: &str,
    legacy_jwt_ref_alias: Option<&str>,
    expected_role: &str,
    jwt_secret: &str,
) -> bool {
    let Some(payload) = verify_hs256_project_jwt(candidate, jwt_secret) else {
        return false;
    };
    if payload.get("role").and_then(Value::as_str) != Some(expected_role) {
        return false;
    }
    if payload.get("sub").is_some_and(|v| !v.is_null()) {
        return false;
    }
    let alias = legacy_jwt_ref_alias
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(claim_ref) = payload
        .get("ref")
        .or_else(|| payload.get("project_ref"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if claim_ref != project_ref && alias != Some(claim_ref) {
            return false;
        }
    }
    true
}

#[allow(dead_code)]
pub(crate) fn is_aligned_role_jwt(
    candidate: &str,
    project_ref: &str,
    expected_role: &str,
    jwt_secret: &str,
) -> bool {
    is_aligned_role_jwt_with_alias(candidate, project_ref, None, expected_role, jwt_secret)
}

fn parse_jwt_keys_array(value: &Value) -> Option<Vec<Value>> {
    match value {
        Value::Array(items) => Some(items.clone()),
        Value::String(raw) => serde_json::from_str::<Value>(raw)
            .ok()
            .and_then(|parsed| parsed.as_array().cloned()),
        _ => None,
    }
}

/// Signs a short-lived ES256 GoTrue admin token for managed local/owner Auth,
/// mirroring the data-gateway admin adapter. Shared dependents never receive
/// this signer; the broker uses it only to call the owner's loopback GoTrue.
pub(crate) fn sign_es256_gotrue_service_token(
    authority: &LoadedProjectMaterial,
    now_secs: u64,
) -> Option<String> {
    let keys = match authority.tenant_env.get("JWT_KEYS") {
        Some(raw) => serde_json::from_str::<Value>(raw)
            .ok()
            .and_then(|v| v.as_array().cloned())?,
        None => authority
            .config
            .pointer("/auth/oauth_server/jwt_keys")
            .and_then(parse_jwt_keys_array)?,
    };
    let jwk = keys.iter().find(|j| {
        j["kty"] == "EC"
            && j["alg"] == "ES256"
            && j["crv"] == "P-256"
            && j["d"].is_string()
            && j.get("use").is_none_or(|v| v == "sig")
            && j.get("key_ops").is_none_or(|ops| {
                ops.as_array()
                    .is_some_and(|a| a.iter().any(|op| op == "sign"))
            })
    })?;
    let mut header = Header::new(Algorithm::ES256);
    header.kid = Some(jwk["kid"].as_str().filter(|s| !s.is_empty())?.to_owned());
    let secret =
        p256::SecretKey::from_slice(&URL_SAFE_NO_PAD.decode(jwk["d"].as_str()?).ok()?).ok()?;
    let point = secret.public_key().to_sec1_point(false);
    if jwk["x"] != URL_SAFE_NO_PAD.encode(point.x()?)
        || jwk["y"] != URL_SAFE_NO_PAD.encode(point.y()?)
    {
        return None;
    }
    let issuer = authority
        .tenant_env
        .get("SUPACLOUD_AUTH_ISSUER")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            authority
                .config
                .pointer("/auth/oauth_server/issuer")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(|s| s.trim_end_matches('/').to_owned())
        .unwrap_or_else(|| format!("supacloud-{}", authority.project_ref));
    let now = now_secs as i64;
    let claims = json!({
        "role": "service_role",
        "ref": &authority.project_ref,
        "iss": issuer,
        "iat": now,
        "exp": now + 300,
    });
    let der = secret.to_pkcs8_der().ok()?;
    encode(&header, &claims, &EncodingKey::from_ec_der(der.as_bytes())).ok()
}

fn sanitize_public_jwk(jwk: &Value) -> Option<Value> {
    let obj = jwk.as_object()?;
    let kty = obj.get("kty")?.as_str()?;
    let mut clean = Map::new();
    for field in [
        "kty", "crv", "alg", "use", "kid", "x", "y", "n", "e", "key_ops",
    ] {
        if let Some(val) = obj.get(field) {
            if !val.is_null() {
                clean.insert(field.to_owned(), val.clone());
            }
        }
    }
    if kty == "oct" {
        return None;
    }
    Some(Value::Object(clean))
}

fn extract_public_jwks_keys(config: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let mut seen_kids = BTreeSet::new();
    let oauth = config
        .get("auth")
        .and_then(|a| a.get("oauth_server"))
        .unwrap_or(&Value::Null);
    let mut candidates: Vec<&Value> = Vec::new();
    if let Some(arr) = oauth
        .get("jwt_jwks")
        .and_then(|j| j.get("keys"))
        .and_then(Value::as_array)
    {
        candidates.extend(arr.iter());
    }
    if let Some(arr) = oauth.get("jwt_keys").and_then(Value::as_array) {
        candidates.extend(arr.iter());
    }
    if let Some(arr) = config
        .get("service_jwt_jwks")
        .and_then(|j| j.get("keys"))
        .and_then(Value::as_array)
    {
        candidates.extend(arr.iter());
    }
    for item in candidates {
        let Some(pub_jwk) = sanitize_public_jwk(item) else {
            continue;
        };
        let dedup_key = pub_jwk
            .get("kid")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| pub_jwk.to_string());
        if seen_kids.insert(dedup_key) {
            out.push(pub_jwk);
        }
    }
    out
}

fn build_service_jwt_verifier(project_ref: &str, config: &Value) -> Option<Value> {
    let ec_keys: Vec<Value> = extract_public_jwks_keys(config)
        .into_iter()
        .filter(|k| {
            k.get("kty").and_then(Value::as_str) == Some("EC")
                && k.get("crv").and_then(Value::as_str) == Some("P-256")
                && k.get("x").and_then(Value::as_str).is_some()
                && k.get("y").and_then(Value::as_str).is_some()
        })
        .collect();
    if ec_keys.is_empty() {
        return None;
    }
    let issuer = config
        .get("service_jwt_issuer")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("supacloud:service:{project_ref}"));
    Some(json!({
        "schema": "supacloud.service-jwt-verifier.v1",
        "project_ref": project_ref,
        "issuer": issuer,
        "algorithm": "ES256",
        "jwks": { "keys": ec_keys },
    }))
}

pub(crate) fn verify_es256_service_jwt(token: &str, project_ref: &str, config: &Value) -> bool {
    let Some((h, p, s, header, payload)) = parse_jwt_parts(token) else {
        return false;
    };
    if header.get("alg").and_then(Value::as_str) != Some("ES256") {
        return false;
    }
    if !jwt_not_expired(&payload) {
        return false;
    }
    if payload.get("role").and_then(Value::as_str) != Some("service_role") {
        return false;
    }
    if let Some(claim_ref) = payload
        .get("ref")
        .and_then(Value::as_str)
        .filter(|r| !r.is_empty())
    {
        if claim_ref != project_ref {
            return false;
        }
    }
    let Some(sig_bytes) = decode_b64url_opt(s).filter(|b| b.len() == 64) else {
        return false;
    };
    let kid = header.get("kid").and_then(Value::as_str);
    let signing_input = format!("{h}.{p}");
    for jwk in extract_public_jwks_keys(config) {
        if jwk.get("kty").and_then(Value::as_str) != Some("EC")
            || jwk.get("crv").and_then(Value::as_str) != Some("P-256")
        {
            continue;
        }
        if let (Some(req_kid), Some(key_kid)) = (kid, jwk.get("kid").and_then(Value::as_str)) {
            if req_kid != key_kid {
                continue;
            }
        }
        let (Some(x_b64), Some(y_b64)) = (
            jwk.get("x").and_then(Value::as_str),
            jwk.get("y").and_then(Value::as_str),
        ) else {
            continue;
        };
        let (Some(x), Some(y)) = (decode_b64url_opt(x_b64), decode_b64url_opt(y_b64)) else {
            continue;
        };
        if x.len() != 32 || y.len() != 32 {
            continue;
        }
        let mut uncompressed = Vec::with_capacity(65);
        uncompressed.push(0x04);
        uncompressed.extend_from_slice(&x);
        uncompressed.extend_from_slice(&y);
        let pub_key = UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, uncompressed);
        if pub_key.verify(signing_input.as_bytes(), &sig_bytes).is_ok() {
            return true;
        }
    }
    false
}

/// Computes `x-supacloud-runtime-env-revision` matching `runtimeEnvRevision()` in
/// `packages/management-api/src/services/runtime-revision.ts`.
pub fn compute_runtime_env_revision(
    secrets_encryption_key: &str,
    project_ref: &str,
    env: &BTreeMap<String, String>,
) -> String {
    let pairs: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let canonical = serde_json::to_string(&pairs).expect("serialize canonical runtime env");
    let mut mac =
        <HmacSha256 as Mac>::new_from_slice(secrets_encryption_key.as_bytes()).expect("HMAC key");
    mac.update(b"supacloud:runtime-env:v1\0");
    mac.update(project_ref.as_bytes());
    mac.update(b"\0");
    mac.update(canonical.as_bytes());
    format!("hmac-sha256:{}", hex::encode(mac.finalize().into_bytes()))
}

fn read_u16_value(v: Option<&Value>) -> Option<u16> {
    let v = v?;
    if let Some(n) = v.as_u64() {
        return u16::try_from(n).ok().filter(|p| *p > 0);
    }
    v.as_str()?.trim().parse::<u16>().ok().filter(|p| *p > 0)
}

fn read_nonempty_str(v: Option<&Value>) -> Option<String> {
    v?.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn normalize_origin_or_domain(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    }
}

pub(crate) fn normalize_lookup_host(raw: &str) -> Option<String> {
    let first = raw.split(',').next().unwrap_or(raw).trim();
    if first.is_empty() {
        return None;
    }
    let without_scheme = first
        .strip_prefix("https://")
        .or_else(|| first.strip_prefix("http://"))
        .unwrap_or(first);
    let authority = without_scheme
        .split('/')
        .next()
        .unwrap_or(without_scheme)
        .trim();
    let host = authority
        .strip_prefix('[')
        .and_then(|s| s.split_once(']').map(|(ip, _)| ip))
        .unwrap_or_else(|| authority.split(':').next().unwrap_or(authority))
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() || host == "localhost" || host.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    Some(host)
}

pub(crate) fn extract_configured_project_hosts_with_env(
    config: &Value,
    api_url: Option<&str>,
    tenant_env: Option<&BTreeMap<String, String>>,
) -> Vec<String> {
    let mut hosts = Vec::new();
    let mut push_host = |raw: &str| {
        for item in raw.split(',') {
            if let Some(h) = normalize_lookup_host(item) {
                if !hosts.contains(&h) {
                    hosts.push(h);
                }
            }
        }
    };
    if let Some(u) = api_url {
        push_host(u);
    }
    for key in [
        "api_url",
        "api_domain",
        "custom_hostname",
        "custom_domain",
        "auth_domain",
    ] {
        if let Some(val) = read_nonempty_str(config.get(key)) {
            if key == "custom_domain" {
                if let Some(base) = normalize_lookup_host(&val) {
                    push_host(&format!("api.{base}"));
                    push_host(&format!("auth.{base}"));
                    push_host(&base);
                }
            } else {
                push_host(&val);
            }
        }
    }
    for key in ["api_domains", "additional_api_domains"] {
        if let Some(arr) = config.get(key).and_then(Value::as_array) {
            for item in arr.iter().filter_map(Value::as_str) {
                push_host(item);
            }
        }
    }
    if let Some(env) = tenant_env {
        for key in [
            "SUPABASE_URL",
            "SUPACLOUD_PROJECT_API_HOST",
            "API_EXTERNAL_URL",
            "SUPABASE_PUBLIC_URL",
            "SUPACLOUD_API_DOMAINS",
        ] {
            if let Some(val) = env.get(key) {
                push_host(val);
            }
        }
    }
    hosts
}

pub(crate) fn extract_configured_project_hosts(
    config: &Value,
    api_url: Option<&str>,
) -> Vec<String> {
    extract_configured_project_hosts_with_env(config, api_url, None)
}

fn record_unique_host_match(
    matched: &mut Option<String>,
    project_ref: String,
) -> Result<(), &'static str> {
    if matched.as_deref().is_some_and(|m| m != project_ref) {
        return Err("AMBIGUOUS_PROJECT_HOST");
    }
    if matched.is_none() {
        *matched = Some(project_ref);
    }
    Ok(())
}

pub(crate) async fn resolve_project_ref_by_host(
    state: &ControlBffState,
    headers: &HeaderMap,
    uri: Option<&Uri>,
    trust_forwarded_headers: bool,
) -> Result<Option<String>, &'static str> {
    let mut candidates = Vec::new();
    let mut push_candidate = |raw: Option<&str>| {
        if let Some(h) = raw.and_then(normalize_lookup_host) {
            if !candidates.contains(&h) {
                candidates.push(h);
            }
        }
    };
    push_candidate(headers.get("host").and_then(|v| v.to_str().ok()));
    push_candidate(uri.and_then(|u| u.authority().map(|a| a.as_str())));
    if trust_forwarded_headers {
        push_candidate(
            headers
                .get("x-forwarded-host")
                .and_then(|v| v.to_str().ok()),
        );
    }
    if candidates.is_empty() {
        return Ok(None);
    }

    // Pass 1: exact configured custom domain lookup (memory + meta DB + tenant env overlay).
    let mem_entries: Vec<(String, Value, Option<String>)> = {
        let mem = state.mem.lock();
        mem.project_runtime_materials
            .iter()
            .map(|(pref, rec)| (pref.clone(), rec.config.clone(), rec.api_url.clone()))
            .collect()
    };
    let db_entries: Vec<(String, Value)> = if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            client
                .query(
                    "SELECT ref, COALESCE(config, '{}'::jsonb) AS config
                     FROM public.projects
                     WHERE deleted_at IS NULL AND config IS NOT NULL",
                    &[],
                )
                .await
                .map(|rows| {
                    rows.into_iter()
                        .map(|row| (row.get::<_, String>("ref"), row.get::<_, Value>("config")))
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };

    for host in &candidates {
        let mut matched: Option<String> = None;
        let mut checked_refs = BTreeSet::new();

        for (pref, cfg, api_url) in &mem_entries {
            checked_refs.insert(pref.clone());
            let tenant_env = read_tenant_env(&state.tenants_dir, pref).ok();
            let configured = extract_configured_project_hosts_with_env(
                cfg,
                api_url.as_deref(),
                tenant_env.as_ref(),
            );
            if configured.iter().any(|c| c == host) {
                record_unique_host_match(&mut matched, pref.clone())?;
            }
        }
        for (pref, cfg) in &db_entries {
            if !checked_refs.insert(pref.clone()) {
                continue;
            }
            let tenant_env = read_tenant_env(&state.tenants_dir, pref).ok();
            let configured =
                extract_configured_project_hosts_with_env(cfg, None, tenant_env.as_ref());
            if configured.iter().any(|c| c == host) {
                record_unique_host_match(&mut matched, pref.clone())?;
            }
        }
        if matched.is_none() && state.tenants_dir.is_dir() {
            if let Ok(entries) = std::fs::read_dir(&state.tenants_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().and_then(|e| e.to_str()) != Some("env") {
                        continue;
                    }
                    let Some(pref) = path.file_stem().and_then(|s| s.to_str()) else {
                        continue;
                    };
                    if checked_refs.contains(pref)
                        || !supacloud_contracts::is_operational_project_ref(pref)
                    {
                        continue;
                    }
                    if let Ok(tenant_env) = read_tenant_env(&state.tenants_dir, pref) {
                        let configured = extract_configured_project_hosts_with_env(
                            &Value::Null,
                            None,
                            Some(&tenant_env),
                        );
                        if configured.iter().any(|c| c == host) {
                            record_unique_host_match(&mut matched, pref.to_owned())?;
                        }
                    }
                }
            }
        }
        if matched.is_some() {
            return Ok(matched);
        }
    }

    // Pass 2: canonical platform API hosts only (`{ref}.api.{base}` / `{ref}.localhost`).
    for host in &candidates {
        if let Some(project_ref) = supacloud_contracts::project_ref_from_api_host(host) {
            return Ok(Some(project_ref));
        }
    }
    Ok(None)
}

fn upsert_tenant_env_api_domains(
    tenants_dir: &std::path::Path,
    project_ref: &str,
    domains: &[String],
) -> Result<(), String> {
    if !supacloud_contracts::is_operational_project_ref(project_ref) {
        return Ok(());
    }
    let filename = format!("{project_ref}.env");
    let env_path = tenants_dir.join(&filename);
    if !env_path.is_file() {
        return Ok(());
    }
    let content = std::fs::read_to_string(&env_path)
        .map_err(|e| format!("failed to read tenant env {filename}: {e}"))?;
    let mut lines: Vec<String> = content
        .lines()
        .filter(|line| {
            let trimmed = line.trim_start();
            let stripped = trimmed.strip_prefix("export ").unwrap_or(trimmed);
            !stripped
                .split_once('=')
                .is_some_and(|(k, _)| k.trim() == "SUPACLOUD_API_DOMAINS")
        })
        .map(ToOwned::to_owned)
        .collect();
    if !domains.is_empty() {
        lines.push(format!("SUPACLOUD_API_DOMAINS={}", domains.join(",")));
    }
    let mut updated = lines.join("\n");
    if !updated.is_empty() {
        updated.push('\n');
    }
    supacloud_fs_authority::atomic_write_durable(tenants_dir, &filename, updated.as_bytes(), 0o600)
        .map(|_| ())
        .map_err(|e| format!("failed to update tenant env {filename}: {e}"))
}

pub(crate) async fn sync_project_domains_to_dataplane(
    state: &ControlBffState,
    project_ref: &str,
    config: &Value,
) {
    let domains = extract_configured_project_hosts(config, None);
    let _ = upsert_tenant_env_api_domains(&state.tenants_dir, project_ref, &domains);

    let dgw_token = std::env::var("DATA_GATEWAY_INTERNAL_TOKEN")
        .ok()
        .or_else(|| std::env::var("PGREDIS_RUNTIME_INTERNAL_TOKEN").ok())
        .or_else(|| state.master_token.clone())
        .or_else(|| std::env::var("MASTER_TOKEN").ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let dgw_base = state.data_gateway_url.trim_end_matches('/');
    if !dgw_base.is_empty() {
        if let Some(ref token) = dgw_token {
            let _ = state
                .http
                .post(format!("{dgw_base}/internal/snapshot/reload"))
                .header("x-supacloud-internal-auth", format!("Bearer {token}"))
                .timeout(std::time::Duration::from_secs(2))
                .send()
                .await;
        }
    }
    state.broadcast_gateway_reload("project_domains_updated");

    let rt_token = std::env::var("REALTIME_CONTROL_TOKEN")
        .ok()
        .or_else(|| std::env::var("REALTIME_API_SECRET").ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let rt_base = std::env::var("REALTIME_ADMIN_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .filter(|s| !s.is_empty());
    if let (Some(token), Some(base)) = (rt_token, rt_base) {
        let _ = state
            .http
            .put(format!("{base}/api/tenants/{project_ref}/domains"))
            .bearer_auth(&token)
            .json(&json!({ "domains": domains }))
            .timeout(std::time::Duration::from_secs(2))
            .send()
            .await;
    }
}

fn configured_project_api_url_with_custom(
    explicit_api_url: Option<&str>,
    config: &Value,
    allow_custom_hostname: bool,
) -> Option<String> {
    if let Some(explicit) = explicit_api_url {
        return Some(normalize_origin_or_domain(explicit));
    }
    if let Some(val) = read_nonempty_str(config.get("api_url")) {
        return Some(normalize_origin_or_domain(&val));
    }
    if allow_custom_hostname {
        if let Some(hostname) = config
            .get("custom_hostname")
            .and_then(Value::as_str)
            .and_then(supacloud_contracts::normalize_custom_hostname)
        {
            let verified_for = config
                .get("custom_hostname_verified_for")
                .and_then(Value::as_str)
                .and_then(supacloud_contracts::normalize_custom_hostname);
            if verified_for.as_deref() == Some(hostname.as_str()) {
                return Some(format!("https://{hostname}"));
            }
        }
    }
    for key in ["api_domain", "custom_domain"] {
        if let Some(val) = read_nonempty_str(config.get(key)) {
            return Some(normalize_origin_or_domain(&val));
        }
    }
    None
}

#[cfg(test)]
fn configured_project_api_url(explicit_api_url: Option<&str>, config: &Value) -> Option<String> {
    configured_project_api_url_with_custom(explicit_api_url, config, true)
}

fn resolve_project_api_url_with_custom(
    mat: &LoadedProjectMaterial,
    allow_custom_hostname: bool,
) -> String {
    if let Some(api_url) = configured_project_api_url_with_custom(
        mat.api_url.as_deref(),
        &mat.config,
        allow_custom_hostname,
    ) {
        return api_url;
    }
    if let Ok(template) =
        std::env::var("SUPACLOUD_API_EXTERNAL_URL").or_else(|_| std::env::var("API_EXTERNAL_URL"))
    {
        let trimmed = template.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    let base_domain = std::env::var("SUPACLOUD_BASE_DOMAIN")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "localhost".to_owned());
    if base_domain == "localhost" || base_domain.starts_with("127.0.0.1") {
        format!("http://{}.localhost", mat.project_ref)
    } else {
        format!("https://{}.{}", mat.project_ref, base_domain)
    }
}

pub(crate) fn resolve_project_api_url(mat: &LoadedProjectMaterial) -> String {
    resolve_project_api_url_with_custom(mat, true)
}

pub(crate) fn host_from_url_str(raw: &str) -> String {
    Url::parse(raw)
        .ok()
        .and_then(|u| match (u.host_str(), u.port()) {
            (Some(h), Some(p)) => Some(format!("{h}:{p}")),
            (Some(h), None) => Some(h.to_owned()),
            _ => None,
        })
        .unwrap_or_default()
}

fn resolve_shared_auth_issuer(owner: &LoadedProjectMaterial) -> String {
    if let Some(explicit) = owner
        .config
        .get("auth")
        .and_then(|a| a.get("oauth_server"))
        .and_then(|o| read_nonempty_str(o.get("issuer")))
    {
        return explicit.trim_end_matches('/').to_owned();
    }
    if let Some(auth_dom) = read_nonempty_str(owner.config.get("auth_domain")) {
        return format!("{}/auth/v1", normalize_origin_or_domain(&auth_dom));
    }
    format!(
        "{}/auth/v1",
        resolve_project_api_url_with_custom(owner, false)
    )
}

fn resolve_effective_legacy_api_keys_enabled(
    tenant_env: &BTreeMap<String, String>,
    config: &Value,
) -> bool {
    if tenant_env.contains_key("SUPACLOUD_LEGACY_API_KEYS_ENABLED") {
        return legacy_api_keys_enabled(tenant_env);
    }
    config
        .get("legacy_api_keys_enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

fn resolve_effective_legacy_jwt_ref(
    tenant_env: &BTreeMap<String, String>,
    config: &Value,
) -> Option<String> {
    if let Some(val) = tenant_env
        .get("SUPACLOUD_IMPORTED_LEGACY_JWT_REF")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        return Some(val.to_owned());
    }
    read_nonempty_str(config.get("legacy_jwt_ref"))
}

pub(crate) async fn load_project_material(
    state: &ControlBffState,
    project_ref: &str,
) -> Option<LoadedProjectMaterial> {
    let legacy = previous_secrets_key();
    let tenant_env = read_tenant_env(&state.tenants_dir, project_ref).unwrap_or_default();
    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT ref,
                            COALESCE(status, 'active') AS status,
                            jwt_secret,
                            jwt_secret_encrypted,
                            anon_key,
                            anon_key_encrypted,
                            anon_key_hash,
                            service_role_key,
                            service_role_key_encrypted,
                            service_role_key_hash,
                            publishable_key,
                            secret_key_hash,
                            secret_key_encrypted,
                            postrust_port,
                            COALESCE(config, '{}'::jsonb) AS config
                     FROM projects
                     WHERE ref = $1 AND deleted_at IS NULL
                     LIMIT 1",
                    &[&project_ref],
                )
                .await
            {
                let config: Value = row.get("config");
                let jwt_secret = decrypt_opt(
                    row.get("jwt_secret_encrypted"),
                    &state.secrets_encryption_key,
                    legacy.as_deref(),
                )
                .or_else(|| {
                    decrypt_opt(
                        row.get("jwt_secret"),
                        &state.secrets_encryption_key,
                        legacy.as_deref(),
                    )
                })
                .unwrap_or_default();
                let anon_key = decrypt_opt(
                    row.get("anon_key_encrypted"),
                    &state.secrets_encryption_key,
                    legacy.as_deref(),
                )
                .or_else(|| {
                    decrypt_opt(
                        row.get("anon_key"),
                        &state.secrets_encryption_key,
                        legacy.as_deref(),
                    )
                })
                .unwrap_or_default();
                let service_role_key = decrypt_opt(
                    row.get("service_role_key_encrypted"),
                    &state.secrets_encryption_key,
                    legacy.as_deref(),
                )
                .or_else(|| {
                    decrypt_opt(
                        row.get("service_role_key"),
                        &state.secrets_encryption_key,
                        legacy.as_deref(),
                    )
                })
                .unwrap_or_default();
                let secret_key = decrypt_opt(
                    row.get("secret_key_encrypted"),
                    &state.secrets_encryption_key,
                    legacy.as_deref(),
                )
                .unwrap_or_default();
                let col_postrust: Option<i32> = row.get("postrust_port");
                let postrust_port = col_postrust
                    .and_then(|p| u16::try_from(p).ok())
                    .filter(|p| *p > 0)
                    .or_else(|| read_u16_value(config.get("postrust_port")))
                    .or_else(|| read_u16_value(config.get("postgrest_port")))
                    .or_else(|| read_u16_value(config.get("pgrst_port")));
                let gotrue_port = read_u16_value(config.get("gotrue_port"))
                    .or_else(|| read_u16_value(config.get("auth_port")));
                let site_url = read_nonempty_str(config.get("site_url")).or_else(|| {
                    read_nonempty_str(config.get("auth").and_then(|a| a.get("site_url")))
                });
                let uri_allow_list =
                    read_nonempty_str(config.get("uri_allow_list")).or_else(|| {
                        read_nonempty_str(config.get("auth").and_then(|a| a.get("uri_allow_list")))
                    });
                return Some(LoadedProjectMaterial {
                    project_ref: row.get("ref"),
                    status: row.get("status"),
                    jwt_secret,
                    anon_key,
                    anon_key_hash: row.get("anon_key_hash"),
                    service_role_key,
                    service_role_key_hash: row.get("service_role_key_hash"),
                    publishable_key: row
                        .get::<_, Option<String>>("publishable_key")
                        .unwrap_or_default(),
                    secret_key,
                    secret_key_hash: row.get("secret_key_hash"),
                    gotrue_url: read_nonempty_str(config.get("gotrue_url")),
                    postrust_port,
                    gotrue_port,
                    site_url,
                    uri_allow_list,
                    api_url: read_nonempty_str(config.get("api_url")),
                    legacy_api_keys_enabled: resolve_effective_legacy_api_keys_enabled(
                        &tenant_env,
                        &config,
                    ),
                    legacy_jwt_ref: resolve_effective_legacy_jwt_ref(&tenant_env, &config),
                    config,
                    from_meta_db: true,
                    tenant_env: tenant_env.clone(),
                });
            }
        }
    }

    let guard = state.mem.lock();
    let entry = guard.projects.get(project_ref)?;
    let api_keys = guard.project_api_keys.get(project_ref).cloned();
    let mat = guard
        .project_runtime_materials
        .get(project_ref)
        .cloned()
        .unwrap_or_default();
    let auth_cfg = guard.auth_configs.get(project_ref);
    let publishable_key = if !mat.publishable_key.is_empty() {
        mat.publishable_key
    } else {
        api_keys.as_ref().map(|k| k.0.clone()).unwrap_or_default()
    };
    let secret_key = if !mat.secret_key.is_empty() {
        mat.secret_key
    } else {
        api_keys.as_ref().map(|k| k.1.clone()).unwrap_or_default()
    };
    let site_url = mat
        .site_url
        .or_else(|| read_nonempty_str(mat.config.get("site_url")))
        .or_else(|| read_nonempty_str(auth_cfg.and_then(|c| c.get("SITE_URL"))));
    let uri_allow_list = mat
        .uri_allow_list
        .or_else(|| read_nonempty_str(mat.config.get("uri_allow_list")))
        .or_else(|| read_nonempty_str(auth_cfg.and_then(|c| c.get("URI_ALLOW_LIST"))));
    let postrust_port = mat
        .postrust_port
        .or_else(|| read_u16_value(mat.config.get("postrust_port")))
        .or_else(|| read_u16_value(mat.config.get("pgrst_port")));
    let gotrue_port = mat
        .gotrue_port
        .or_else(|| read_u16_value(mat.config.get("gotrue_port")));
    let gotrue_url = mat
        .gotrue_url
        .or_else(|| read_nonempty_str(mat.config.get("gotrue_url")));
    let config = if mat.config.is_object() {
        mat.config
    } else {
        json!({})
    };

    Some(LoadedProjectMaterial {
        project_ref: entry.project_ref.clone(),
        status: entry.status.clone(),
        jwt_secret: mat.jwt_secret,
        anon_key: mat.anon_key.clone(),
        anon_key_hash: (!mat.anon_key.is_empty()).then(|| sha256_hex(&mat.anon_key)),
        service_role_key: mat.service_role_key.clone(),
        service_role_key_hash: (!mat.service_role_key.is_empty())
            .then(|| sha256_hex(&mat.service_role_key)),
        publishable_key,
        secret_key: secret_key.clone(),
        secret_key_hash: entry
            .secret_key_hash
            .clone()
            .or_else(|| (!secret_key.is_empty()).then(|| hash_secret_api_key(&secret_key))),
        gotrue_url,
        postrust_port,
        gotrue_port,
        site_url,
        uri_allow_list,
        api_url: mat.api_url,
        legacy_api_keys_enabled: resolve_effective_legacy_api_keys_enabled(&tenant_env, &config),
        legacy_jwt_ref: resolve_effective_legacy_jwt_ref(&tenant_env, &config),
        config,
        from_meta_db: false,
        tenant_env,
    })
}

pub(crate) async fn ensure_aligned_project_keys(
    state: &ControlBffState,
    mat: &mut LoadedProjectMaterial,
) -> Result<(), String> {
    if mat.jwt_secret.trim().is_empty() {
        if mat.from_meta_db {
            return Err(format!(
                "Project {} has no valid jwt_secret",
                mat.project_ref
            ));
        }
        mat.jwt_secret = format!("jwt_{}_auto", mat.project_ref);
    }

    let mut changed = false;
    if !is_aligned_role_jwt_with_alias(
        &mat.anon_key,
        &mat.project_ref,
        mat.legacy_jwt_ref.as_deref(),
        "anon",
        &mat.jwt_secret,
    ) {
        let mint_ref = mat.legacy_jwt_ref.as_deref().unwrap_or(&mat.project_ref);
        mat.anon_key = mint_hs256_project_role_jwt(mint_ref, "anon", &mat.jwt_secret);
        mat.anon_key_hash = Some(sha256_hex(&mat.anon_key));
        changed = true;
    }
    if !is_aligned_role_jwt_with_alias(
        &mat.service_role_key,
        &mat.project_ref,
        mat.legacy_jwt_ref.as_deref(),
        "service_role",
        &mat.jwt_secret,
    ) {
        let mint_ref = mat.legacy_jwt_ref.as_deref().unwrap_or(&mat.project_ref);
        mat.service_role_key =
            mint_hs256_project_role_jwt(mint_ref, "service_role", &mat.jwt_secret);
        mat.service_role_key_hash = Some(sha256_hex(&mat.service_role_key));
        changed = true;
    }

    if !changed {
        return Ok(());
    }

    if mat.from_meta_db {
        if let Some(ref pool) = state.meta_pool {
            let client = pool
                .inner()
                .get()
                .await
                .map_err(|e| format!("meta_pool unavailable during key alignment: {e}"))?;
            let anon_enc = encrypt_secret_if_needed(&mat.anon_key, &state.secrets_encryption_key)
                .map_err(|e| e.to_string())?;
            let sr_enc =
                encrypt_secret_if_needed(&mat.service_role_key, &state.secrets_encryption_key)
                    .map_err(|e| e.to_string())?;
            let anon_hash = sha256_hex(&mat.anon_key);
            let sr_hash = sha256_hex(&mat.service_role_key);
            client
                .execute(
                    "UPDATE projects
                     SET anon_key = NULL,
                         anon_key_encrypted = $2,
                         anon_key_hash = $3,
                         service_role_key = NULL,
                         service_role_key_encrypted = $4,
                         service_role_key_hash = $5,
                         updated_at = NOW()
                     WHERE ref = $1 AND deleted_at IS NULL",
                    &[&mat.project_ref, &anon_enc, &anon_hash, &sr_enc, &sr_hash],
                )
                .await
                .map_err(|e| format!("failed to persist aligned project keys: {e}"))?;
        }
    } else {
        let mut guard = state.mem.lock();
        let rec = guard
            .project_runtime_materials
            .entry(mat.project_ref.clone())
            .or_default();
        rec.jwt_secret = mat.jwt_secret.clone();
        rec.anon_key = mat.anon_key.clone();
        rec.service_role_key = mat.service_role_key.clone();
        if rec.publishable_key.is_empty() {
            rec.publishable_key = mat.publishable_key.clone();
        }
        if rec.secret_key.is_empty() {
            rec.secret_key = mat.secret_key.clone();
        }
    }
    Ok(())
}

async fn load_custom_project_secrets(
    state: &ControlBffState,
    project_ref: &str,
) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let legacy = previous_secrets_key();
    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(rows) = client
                .query(
                    "SELECT name, value FROM project_secrets WHERE project_ref = $1 ORDER BY name ASC",
                    &[&project_ref],
                )
                .await
            {
                for r in rows {
                    let name: String = r.get("name");
                    let raw: String = r.get("value");
                    if let Ok(plain) =
                        decrypt_secret_if_needed(&raw, &state.secrets_encryption_key, legacy.as_deref())
                    {
                        if plain.trim() != MASKED_SECRET_VALUE {
                            out.insert(name, plain);
                        }
                    }
                }
                return out;
            }
        }
    }
    let guard = state.mem.lock();
    if let Some(map) = guard.project_secrets.get(project_ref) {
        for (name, (enc_val, _)) in map {
            if let Ok(plain) =
                decrypt_secret_if_needed(enc_val, &state.secrets_encryption_key, legacy.as_deref())
            {
                if plain.trim() != MASKED_SECRET_VALUE {
                    out.insert(name.clone(), plain);
                }
            }
        }
    }
    out
}

pub(crate) async fn build_project_runtime_env_map(
    state: &ControlBffState,
    project_ref: &str,
) -> Result<BTreeMap<String, String>, Response> {
    let Some(mut project) = load_project_material(state, project_ref).await else {
        return Err(json_error(
            StatusCode::NOT_FOUND,
            "404",
            "Project not found",
        ));
    };
    if let Err(err) = ensure_aligned_project_keys(state, &mut project).await {
        return Err(json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "RUNTIME_ENV_KEY_ALIGNMENT_FAILED",
            err,
        ));
    }

    let project_ref = project_ref.to_owned();
    let (auth_mode, authority_ref) = resolve_auth_runtime_mode(state, &project_ref);
    let mut owner_material: Option<LoadedProjectMaterial> = None;
    if auth_mode == AuthRuntimeMode::Shared {
        let Some(mut owner) = load_project_material(state, &authority_ref).await else {
            return Err(json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "AUTH_RUNTIME_OWNER_UNAVAILABLE",
                format!("Cannot find active SupAuth owner project {authority_ref}"),
            ));
        };
        if !matches!(
            owner.status.to_ascii_lowercase().as_str(),
            "active" | "creating" | "active_healthy"
        ) {
            return Err(json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "AUTH_RUNTIME_OWNER_UNAVAILABLE",
                format!("SupAuth owner project {authority_ref} is not active"),
            ));
        }
        let _ = ensure_aligned_project_keys(state, &mut owner).await;
        owner_material = Some(owner);
    }

    let mut env = load_custom_project_secrets(state, &project_ref).await;
    // Strip any reserved keys injected via user secrets before writing authoritative runtime env.
    for reserved in [
        "JWT_SECRET",
        "JWT_KEYS",
        "JWT_JWKS",
        "SUPACLOUD_THIRD_PARTY_JWT_POLICY",
        "SUPACLOUD_SERVICE_JWT_VERIFIER",
        "SUPACLOUD_AUTH_RUNTIME_MODE",
        "SUPACLOUD_AUTH_AUTHORITY_REF",
        "SUPACLOUD_AUTH_ISSUER",
        "SUPACLOUD_LEGACY_API_KEYS_ENABLED",
        "SUPACLOUD_IMPORTED_LEGACY_JWT_REF",
    ] {
        env.remove(reserved);
    }

    let supabase_url = resolve_project_api_url(&project);
    let api_host = host_from_url_str(&supabase_url);
    let internal_supabase_url = std::env::var("SUPACLOUD_INTERNAL_SUPABASE_URL")
        .or_else(|_| std::env::var("INTERNAL_SUPABASE_URL"))
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://127.0.0.1".to_owned());
    let internal_rest_url = std::env::var("SUPACLOUD_INTERNAL_REST_URL")
        .or_else(|_| std::env::var("INTERNAL_REST_URL"))
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| match project.postrust_port {
            Some(port) => format!("http://127.0.0.1:{port}"),
            None => format!("{internal_supabase_url}/rest/v1"),
        });
    let auth_gotrue_port = owner_material
        .as_ref()
        .and_then(|o| o.gotrue_port)
        .or(project.gotrue_port);
    let internal_auth_url = std::env::var("SUPACLOUD_INTERNAL_AUTH_URL")
        .or_else(|_| std::env::var("INTERNAL_AUTH_URL"))
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| match (auth_mode, auth_gotrue_port) {
            // Shared subordinate projects route /auth/v1 through the tenant-scoped broker.
            (AuthRuntimeMode::Shared, _) => format!("{internal_supabase_url}/auth/v1"),
            (_, Some(port)) => format!("http://127.0.0.1:{port}"),
            (_, None) => format!("{internal_supabase_url}/auth/v1"),
        });

    let service_verifier = build_service_jwt_verifier(&project_ref, &project.config)
        .and_then(|v| serde_json::to_string(&v).ok())
        .unwrap_or_default();

    env.insert("SUPABASE_URL".to_owned(), supabase_url);
    env.insert("SUPABASE_ANON_KEY".to_owned(), project.anon_key.clone());
    env.insert(
        "SUPABASE_SERVICE_ROLE_KEY".to_owned(),
        project.service_role_key.clone(),
    );
    env.insert(
        "SUPACLOUD_SERVICE_JWT_VERIFIER".to_owned(),
        service_verifier,
    );
    if !project.publishable_key.is_empty() {
        env.insert(
            "SUPABASE_PUBLISHABLE_KEY".to_owned(),
            project.publishable_key.clone(),
        );
    }
    if !project.secret_key.is_empty() {
        env.insert("SUPABASE_SECRET_KEY".to_owned(), project.secret_key.clone());
    }
    env.insert(
        "SUPACLOUD_LEGACY_API_KEYS_ENABLED".to_owned(),
        if project.legacy_api_keys_enabled {
            "true"
        } else {
            "false"
        }
        .to_owned(),
    );
    if let Some(ref legacy_ref) = project.legacy_jwt_ref {
        env.insert(
            "SUPACLOUD_IMPORTED_LEGACY_JWT_REF".to_owned(),
            legacy_ref.clone(),
        );
    }

    match auth_mode {
        AuthRuntimeMode::Shared => {
            if let Some(ref owner) = owner_material {
                env.insert(
                    "SUPACLOUD_AUTH_ISSUER".to_owned(),
                    resolve_shared_auth_issuer(owner),
                );
                let mut jwks_keys = extract_public_jwks_keys(&owner.config);
                for k in extract_public_jwks_keys(&project.config) {
                    if !jwks_keys.contains(&k) {
                        jwks_keys.push(k);
                    }
                }
                if !jwks_keys.is_empty() {
                    env.insert(
                        "JWT_JWKS".to_owned(),
                        json!({ "keys": jwks_keys }).to_string(),
                    );
                }
            }
        }
        AuthRuntimeMode::Local | AuthRuntimeMode::Owner => {
            env.insert("JWT_SECRET".to_owned(), project.jwt_secret.clone());
            if let Some(jwt_keys) = project
                .config
                .get("auth")
                .and_then(|a| a.get("oauth_server"))
                .and_then(|o| o.get("jwt_keys"))
                .filter(|v| v.is_array())
            {
                env.insert("JWT_KEYS".to_owned(), jwt_keys.to_string());
            }
            let jwks_keys = extract_public_jwks_keys(&project.config);
            if !jwks_keys.is_empty() {
                env.insert(
                    "JWT_JWKS".to_owned(),
                    json!({ "keys": jwks_keys }).to_string(),
                );
            }
            if let Some(third_party) = project
                .config
                .get("auth")
                .and_then(|a| a.get("third_party_auth"))
                .filter(|v| v.is_object() || v.is_array())
            {
                env.insert(
                    "SUPACLOUD_THIRD_PARTY_JWT_POLICY".to_owned(),
                    third_party.to_string(),
                );
            }
        }
    }

    env.insert(
        "SUPACLOUD_AUTH_RUNTIME_MODE".to_owned(),
        auth_mode.as_str().to_owned(),
    );
    env.insert("SUPACLOUD_AUTH_AUTHORITY_REF".to_owned(), authority_ref);
    env.insert(
        "SUPACLOUD_INTERNAL_SUPABASE_URL".to_owned(),
        internal_supabase_url,
    );
    env.insert("SUPACLOUD_INTERNAL_AUTH_URL".to_owned(), internal_auth_url);
    env.insert("SUPACLOUD_INTERNAL_REST_URL".to_owned(), internal_rest_url);
    if let Some(port) = project.postrust_port {
        env.insert(
            "SUPACLOUD_INTERNAL_POSTRUST_PORT".to_owned(),
            port.to_string(),
        );
    }
    if let Some(port) = auth_gotrue_port {
        env.insert(
            "SUPACLOUD_INTERNAL_GOTRUE_PORT".to_owned(),
            port.to_string(),
        );
    }
    if let Some(fk) = crate::ferriskey_routes::resolve_ferriskey_project_config(
        state,
        owner_material.as_ref().unwrap_or(&project),
    ) {
        env.insert("SUPACLOUD_AUTH_ENGINE".to_owned(), "ferriskey".to_owned());
        env.insert("SUPACLOUD_FERRISKEY_URL".to_owned(), fk.base_url.clone());
        env.insert("SUPACLOUD_FERRISKEY_REALM".to_owned(), fk.realm.clone());
        env.entry("SUPACLOUD_AUTH_ISSUER".to_owned())
            .or_insert_with(|| format!("{}/realms/{}", fk.base_url, fk.realm));
    }
    env.insert("SUPACLOUD_PROJECT_REF".to_owned(), project_ref.clone());
    if !api_host.is_empty() {
        env.insert("SUPACLOUD_PROJECT_API_HOST".to_owned(), api_host);
    }
    env.insert("X_PROJECT_REF".to_owned(), project_ref.clone());

    Ok(env)
}

/// Materializes server-side tenant runtime environment variables (`SUPABASE_URL`,
/// `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `JWT_*`, `SUPACLOUD_AUTH_*`,
/// and custom `project_secrets`) eligible for `inherit_project_runtime_env: true`
/// on Application Runtime configurations, scrubbing any reserved/systemd/libpq keys.
pub(crate) async fn materialize_inheritable_application_env(
    state: &ControlBffState,
    project_ref: &str,
    reserved_names: &[&str],
) -> Result<BTreeMap<String, String>, Response> {
    let raw = build_project_runtime_env_map(state, project_ref).await?;
    let mut filtered = BTreeMap::new();
    for (k, v) in raw {
        let bytes = k.as_bytes();
        let valid_key = !bytes.is_empty()
            && bytes.len() <= 128
            && bytes[0].is_ascii_uppercase()
            && bytes
                .iter()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_');
        let valid_val = v.len() <= 16_384 && !v.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}');
        if valid_key && valid_val && !reserved_names.contains(&k.as_str()) {
            filtered.insert(k, v);
        }
    }
    Ok(filtered)
}

/// `GET /v1/projects/{project_ref}/internal/runtime-env`
///
/// Master-only endpoint consumed by `packages/edge-runtime/tenant-env.ts`.
pub async fn get_internal_runtime_env(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let principal = match state
        .auth
        .resolve_request(
            &method,
            uri.path(),
            &headers,
            uri.scheme_str(),
            uri.authority().map(|a| a.as_str()),
        )
        .await
    {
        Ok(p) => p,
        Err(f) => {
            let status = StatusCode::from_u16(f.status).unwrap_or(StatusCode::UNAUTHORIZED);
            return json_error(status, &f.status.to_string(), f.error);
        }
    };
    if principal != AuthPrincipal::Master {
        return json_error(StatusCode::FORBIDDEN, "403", "Master token required");
    }

    let env = match build_project_runtime_env_map(&state, &project_ref).await {
        Ok(env) => env,
        Err(resp) => return resp,
    };
    let revision = compute_runtime_env_revision(&state.secrets_encryption_key, &project_ref, &env);
    let mut resp = Json(env).into_response();
    if let Ok(hv) = HeaderValue::from_str(&revision) {
        resp.headers_mut().insert(
            HeaderName::from_static("x-supacloud-runtime-env-revision"),
            hv,
        );
    }
    resp
}

#[cfg(test)]
mod tests {
    use super::configured_project_api_url;
    use serde_json::json;

    #[test]
    fn custom_hostname_is_used_for_project_api_url_only_after_verification() {
        assert_eq!(
            configured_project_api_url(None, &json!({ "custom_hostname": "sapi.seagoo.top" })),
            None,
            "an unverified custom hostname must not become a trusted runtime origin"
        );
        assert_eq!(
            configured_project_api_url(
                None,
                &json!({
                    "custom_hostname": "sapi.seagoo.top",
                    "custom_hostname_verified": true,
                })
            ),
            None,
            "an unbound legacy boolean must not become a trusted runtime origin"
        );
        assert_eq!(
            configured_project_api_url(
                None,
                &json!({
                    "custom_hostname": "sapi.seagoo.top",
                    "custom_hostname_verified_for": "sapi.seagoo.top",
                })
            ),
            Some("https://sapi.seagoo.top".to_owned())
        );
        assert_eq!(
            configured_project_api_url(
                None,
                &json!({
                    "custom_hostname": "new.example.test",
                    "custom_hostname_verified_for": "sapi.seagoo.top",
                })
            ),
            None,
            "verification must be bound to the exact hostname"
        );
        assert_eq!(
            configured_project_api_url(
                None,
                &json!({
                    "custom_hostname": "*.seagoo.top",
                    "custom_hostname_verified_for": "*.seagoo.top",
                })
            ),
            None,
            "invalid persisted hostnames must not become runtime origins"
        );
        assert_eq!(
            configured_project_api_url(
                Some("https://api.example.test"),
                &json!({
                    "custom_hostname": "sapi.seagoo.top",
                    "custom_hostname_verified_for": "sapi.seagoo.top",
                })
            ),
            Some("https://api.example.test".to_owned())
        );
    }
}
