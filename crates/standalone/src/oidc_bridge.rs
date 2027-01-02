//! Single-track FerrisKey OIDC 2.1 Multi-Realm Router, Asymmetric JWKS Verifier Bridge
//! (`ES256`/`RS256`/`EdDSA`), WeChat Mini Program Login, `--strict-oidc` `410` guard,
//! and upstream FerrisKey realm/PKCE client bootstrap.

use crate::dev_auth::{
    auth_options, parse_oauth_token_params, request_public_origin, resolve_oidc_loopback_user,
    row_to_user_view, validate_oauth_redirect_uri, verify_pkce_challenge, with_no_store,
    AuthUserView, DevAuthState, PendingOAuthCode, OAUTH_CODE_TTL_SECS,
};
use crate::gotrue_host::{proxy_auth_to_upstream, with_auth_cors};
use crate::project_state::{mint_user_jwt, ResolvedStandaloneCredential};
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use jsonwebtoken::jwk::JwkSet;
use parking_lot::RwLock;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use supacloud_runtime_core::ferriskey_guard::{
    build_ferriskey_410_upgrade_response, is_retired_gotrue_endpoint_in_ferriskey_mode,
};
use supacloud_runtime_core::jwt::{
    claims_match_project_ref_or_alias, ferriskey_realm_from_issuer,
    normalize_verified_jwt_payload_for_rls, resolve_effective_postgres_role, UnifiedJwtVerifier,
    VerifiedJwtClaims,
};
use uuid::Uuid;

const JWKS_REFRESH_COOLDOWN: Duration = Duration::from_secs(5);
const ACCESS_TOKEN_TTL_SECS: u64 = 3600;
const REFRESH_TOKEN_TTL_SECS: u64 = 86_400 * 30;

/// Thread-safe asymmetric JWKS store bridging FerrisKey / built-in `OidcEs256Signer`
/// tokens (`ES256`, `RS256`, `EdDSA`) into RLS claims + HS256 translated JWTs for Postrust.
pub struct RuntimeJwksStore {
    verifier: UnifiedJwtVerifier,
    expected_project_ref: String,
    local_jwks_json: Value,
    cached_remote_jwks: RwLock<Option<JwkSet>>,
    jwks_url: RwLock<Option<String>>,
    last_refresh: RwLock<Option<Instant>>,
    http: reqwest::Client,
}

impl std::fmt::Debug for RuntimeJwksStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RuntimeJwksStore")
            .field("expected_project_ref", &self.expected_project_ref)
            .finish()
    }
}

impl RuntimeJwksStore {
    pub fn new(
        expected_project_ref: String,
        hs256_secret: String,
        local_jwks_json: Value,
        http: reqwest::Client,
    ) -> Self {
        Self {
            verifier: UnifiedJwtVerifier::new(Some(hs256_secret)),
            expected_project_ref,
            local_jwks_json,
            cached_remote_jwks: RwLock::new(None),
            jwks_url: RwLock::new(None),
            last_refresh: RwLock::new(None),
            http,
        }
    }

    pub fn combined_jwks_json(&self) -> Value {
        let mut keys: Vec<Value> = self
            .local_jwks_json
            .get("keys")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(ref remote) = *self.cached_remote_jwks.read() {
            if let Ok(Value::Object(map)) = serde_json::to_value(remote) {
                if let Some(Value::Array(rkeys)) = map.get("keys") {
                    for k in rkeys {
                        if !keys.contains(k) {
                            keys.push(k.clone());
                        }
                    }
                }
            }
        }
        json!({ "keys": keys })
    }

    pub fn set_remote_jwks_url(&self, url: String) {
        *self.jwks_url.write() = Some(url);
    }

    pub fn ingest_jwks_value(&self, val: &Value) -> Result<usize, String> {
        let parsed: JwkSet = serde_json::from_value(val.clone())
            .map_err(|e| format!("invalid JWKS document: {e}"))?;
        let count = parsed.keys.len();
        *self.cached_remote_jwks.write() = Some(parsed);
        *self.last_refresh.write() = Some(Instant::now());
        Ok(count)
    }

    pub async fn refresh_remote_jwks(&self, force: bool) -> Result<bool, String> {
        let Some(url) = self.jwks_url.read().clone() else {
            return Ok(false);
        };
        if !force {
            if let Some(last) = *self.last_refresh.read() {
                if last.elapsed() < JWKS_REFRESH_COOLDOWN {
                    return Ok(false);
                }
            }
        }
        *self.last_refresh.write() = Some(Instant::now());
        let resp = self
            .http
            .get(&url)
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .map_err(|e| format!("JWKS fetch failed ({url}): {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("JWKS endpoint returned HTTP {}", resp.status()));
        }
        let body: Value = resp
            .json()
            .await
            .map_err(|e| format!("invalid JWKS JSON: {e}"))?;
        let _ = self.ingest_jwks_value(&body)?;
        Ok(true)
    }

    fn verify_against_local_and_cached(&self, token: &str) -> Option<VerifiedJwtClaims> {
        if let Ok(local_set) = serde_json::from_value::<JwkSet>(self.local_jwks_json.clone()) {
            if let Some(claims) = self.verifier.verify_jwk_set(token, &local_set) {
                return Some(claims);
            }
        }
        let remote = self.cached_remote_jwks.read().clone();
        if let Some(ref set) = remote {
            if let Some(claims) = self.verifier.verify_jwk_set(token, set) {
                return Some(claims);
            }
        }
        None
    }

    fn finalize_verified_asymmetric(
        &self,
        token: &str,
        claims: VerifiedJwtClaims,
        hs256_secret: &str,
    ) -> Result<ResolvedStandaloneCredential, String> {
        if is_refresh_token_claims(&claims) {
            return Err("refresh tokens cannot authenticate data-plane requests".to_owned());
        }
        if !realm_matches_project(&claims, &self.expected_project_ref) {
            return Err("OIDC token realm does not match project_ref".to_owned());
        }
        let role = resolve_effective_postgres_role(&claims)
            .ok_or_else(|| "OIDC token missing valid PostgreSQL role claim".to_owned())?
            .to_owned();
        let raw_payload = UnifiedJwtVerifier::extract_raw_payload_json(token)
            .unwrap_or_else(|| json!({ "sub": claims.sub, "role": role }));
        let normalized = normalize_verified_jwt_payload_for_rls(
            raw_payload,
            &claims,
            &self.expected_project_ref,
        );
        let sub = claims
            .sub
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let email = normalized
            .get("email")
            .and_then(Value::as_str)
            .unwrap_or("");
        let app_meta = normalized
            .get("app_metadata")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let user_meta = normalized
            .get("user_metadata")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let now = current_unix_secs();
        let exp = claims
            .exp
            .unwrap_or(now + ACCESS_TOKEN_TTL_SECS)
            .min(now + ACCESS_TOKEN_TTL_SECS);
        let translated_jwt = if role == "service_role" || role == "anon" {
            crate::project_state::mint_role_jwt(hs256_secret, &role, exp)?
        } else {
            mint_user_jwt(
                hs256_secret,
                sub.as_deref().unwrap_or(""),
                email,
                exp,
                app_meta,
                user_meta,
            )?
        };
        let is_service_role = role == "service_role";
        Ok(ResolvedStandaloneCredential {
            role,
            sub,
            claims_json: serde_json::to_string(&normalized).unwrap_or_else(|_| "{}".to_owned()),
            translated_jwt,
            is_service_role,
            apikey_kind: "oidc-jwks",
        })
    }

    pub fn verify_asymmetric_sync(
        &self,
        token: &str,
        hs256_secret: &str,
    ) -> Result<ResolvedStandaloneCredential, String> {
        let claims = self
            .verify_against_local_and_cached(token)
            .ok_or_else(|| "asymmetric OIDC JWT verification failed".to_owned())?;
        self.finalize_verified_asymmetric(token, claims, hs256_secret)
    }

    pub async fn verify_asymmetric_with_refresh(
        &self,
        token: &str,
        hs256_secret: &str,
    ) -> Result<ResolvedStandaloneCredential, String> {
        if let Some(claims) = self.verify_against_local_and_cached(token) {
            return self.finalize_verified_asymmetric(token, claims, hs256_secret);
        }
        let _ = self.refresh_remote_jwks(false).await;
        let claims = self
            .verify_against_local_and_cached(token)
            .ok_or_else(|| "asymmetric OIDC JWT verification failed".to_owned())?;
        self.finalize_verified_asymmetric(token, claims, hs256_secret)
    }
}

pub fn is_refresh_token_json(claims: &Value) -> bool {
    if claims
        .get("typ")
        .and_then(Value::as_str)
        .is_some_and(|t| t.eq_ignore_ascii_case("refresh"))
    {
        return true;
    }
    if claims
        .get("token_use")
        .and_then(Value::as_str)
        .is_some_and(|t| t.eq_ignore_ascii_case("refresh"))
    {
        return true;
    }
    claims
        .pointer("/app_metadata/token_use")
        .and_then(Value::as_str)
        .is_some_and(|t| t.eq_ignore_ascii_case("refresh"))
}

pub fn is_refresh_token_claims(claims: &VerifiedJwtClaims) -> bool {
    if claims
        .extra
        .get("typ")
        .and_then(Value::as_str)
        .is_some_and(|t| t.eq_ignore_ascii_case("refresh"))
    {
        return true;
    }
    if claims
        .extra
        .get("token_use")
        .and_then(Value::as_str)
        .is_some_and(|t| t.eq_ignore_ascii_case("refresh"))
    {
        return true;
    }
    claims
        .extra
        .get("app_metadata")
        .and_then(|m| m.get("token_use"))
        .and_then(Value::as_str)
        .is_some_and(|t| t.eq_ignore_ascii_case("refresh"))
}

pub fn is_asymmetric_jwt(token: &str) -> bool {
    let Ok(header) = jsonwebtoken::decode_header(token) else {
        return false;
    };
    matches!(
        header.alg,
        jsonwebtoken::Algorithm::ES256
            | jsonwebtoken::Algorithm::RS256
            | jsonwebtoken::Algorithm::EdDSA
    )
}

pub fn realm_matches_project(claims: &VerifiedJwtClaims, expected_project_ref: &str) -> bool {
    if let Some(iss) = claims.extra.get("iss").and_then(Value::as_str) {
        if let Some(realm) = ferriskey_realm_from_issuer(iss) {
            return realm == expected_project_ref || realm == "local" || realm == "default";
        }
    }
    if claims_match_project_ref_or_alias(claims, expected_project_ref, Some("local"), false) {
        return true;
    }
    claims_match_project_ref_or_alias(claims, expected_project_ref, Some("default"), false)
}

fn is_allowed_builtin_realm(realm: &str, project_ref: &str) -> bool {
    let r = realm.trim();
    !r.is_empty() && (r == project_ref || r == "local" || r == "default")
}

fn current_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1_700_000_000)
}

fn extract_realm_origin_base(upstream_url: &str) -> String {
    let trimmed = upstream_url.trim().trim_end_matches('/');
    if let Some((prefix, _)) = trimmed.split_once("/realms/") {
        prefix.to_owned()
    } else {
        trimmed.to_owned()
    }
}

pub fn maybe_strict_oidc_410_guard(
    state: &DevAuthState,
    subpath: &str,
    query: Option<&str>,
) -> Option<Response> {
    if !state.strict_oidc {
        return None;
    }
    let reason = is_retired_gotrue_endpoint_in_ferriskey_mode(subpath, query)?;
    Some(with_auth_cors(build_ferriskey_410_upgrade_response(
        &state.secrets.project_ref,
        subpath,
        reason,
    )))
}

fn mint_oidc_es256_session(
    state: &DevAuthState,
    user: &AuthUserView,
    issuer: &str,
    client_id: &str,
    nonce: Option<&str>,
    scope: &str,
) -> Result<Value, String> {
    let now = current_unix_secs();
    let access_exp = now + ACCESS_TOKEN_TTL_SECS;
    let refresh_exp = now + REFRESH_TOKEN_TTL_SECS;
    let effective_email = if user.email.is_empty() {
        format!("user-{}@example.invalid", user.id)
    } else {
        user.email.clone()
    };
    let access_claims = json!({
        "iss": issuer,
        "sub": user.id,
        "aud": ["authenticated", client_id],
        "azp": client_id,
        "typ": "Bearer",
        "role": user.role,
        "ref": state.secrets.project_ref,
        "email": effective_email,
        "email_verified": !user.email.is_empty(),
        "scope": scope,
        "app_metadata": user.app_metadata,
        "user_metadata": user.user_metadata,
        "iat": now,
        "exp": access_exp,
    });
    let access_token = state.oidc_signer.sign_es256_token(&access_claims)?;

    let mut id_claims = json!({
        "iss": issuer,
        "sub": user.id,
        "aud": client_id,
        "email": effective_email,
        "email_verified": !user.email.is_empty(),
        "role": user.role,
        "ref": state.secrets.project_ref,
        "iat": now,
        "exp": access_exp,
    });
    if let Some(n) = nonce.filter(|s| !s.is_empty()) {
        id_claims["nonce"] = Value::String(n.to_owned());
    }
    let id_token = state.oidc_signer.sign_es256_token(&id_claims)?;

    let refresh_claims = json!({
        "iss": issuer,
        "sub": user.id,
        "aud": client_id,
        "typ": "Refresh",
        "token_use": "refresh",
        "ref": state.secrets.project_ref,
        "email": effective_email,
        "app_metadata": user.app_metadata,
        "user_metadata": user.user_metadata,
        "iat": now,
        "exp": refresh_exp,
    });
    let refresh_token = state.oidc_signer.sign_es256_token(&refresh_claims)?;

    Ok(json!({
        "access_token": access_token,
        "token_type": "Bearer",
        "expires_in": ACCESS_TOKEN_TTL_SECS,
        "expires_at": access_exp,
        "refresh_token": refresh_token,
        "id_token": id_token,
        "scope": scope,
        "user": user,
    }))
}

async fn proxy_realm_request(
    state: &DevAuthState,
    realm: &str,
    suffix: &str,
    req: Request,
) -> Response {
    let Some(up) = state.active_upstream_url() else {
        return with_no_store(
            (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "realm_upstream_unavailable" })),
            )
                .into_response(),
        );
    };
    let origin = extract_realm_origin_base(up);
    let target_base = format!("{origin}/realms/{realm}{suffix}");
    proxy_auth_to_upstream(&state.http, &target_base, &state.secrets, req).await
}

fn realm_not_found(realm: &str) -> Response {
    with_no_store(
        (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": "realm_not_found",
                "error_description": format!("Realm '{realm}' is not registered on this standalone instance"),
            })),
        )
            .into_response(),
    )
}

async fn realm_oidc_discovery(
    State(state): State<Arc<DevAuthState>>,
    Path(realm): Path<String>,
    req: Request,
) -> Response {
    if state
        .active_upstream_url()
        .is_some_and(|u| u.contains("/realms/"))
    {
        return proxy_realm_request(&state, &realm, "/.well-known/openid-configuration", req).await;
    }
    if !is_allowed_builtin_realm(&realm, &state.secrets.project_ref) {
        return realm_not_found(&realm);
    }
    let origin = request_public_origin(req.headers());
    let issuer = format!("{origin}/realms/{realm}");
    with_no_store(
        Json(json!({
            "issuer": issuer,
            "authorization_endpoint": format!("{issuer}/protocol/openid-connect/auth"),
            "token_endpoint": format!("{issuer}/protocol/openid-connect/token"),
            "introspection_endpoint": format!("{issuer}/protocol/openid-connect/token/introspect"),
            "userinfo_endpoint": format!("{issuer}/protocol/openid-connect/userinfo"),
            "end_session_endpoint": format!("{issuer}/protocol/openid-connect/logout"),
            "jwks_uri": format!("{issuer}/protocol/openid-connect/certs"),
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "subject_types_supported": ["public"],
            "id_token_signing_alg_values_supported": ["ES256"],
            "token_endpoint_auth_methods_supported": ["none", "client_secret_post"],
            "code_challenge_methods_supported": ["S256", "plain"],
            "scopes_supported": ["openid", "profile", "email", "offline_access"],
        }))
        .into_response(),
    )
}

async fn realm_oidc_certs(
    State(state): State<Arc<DevAuthState>>,
    Path(realm): Path<String>,
    req: Request,
) -> Response {
    if state
        .active_upstream_url()
        .is_some_and(|u| u.contains("/realms/"))
    {
        return proxy_realm_request(&state, &realm, "/protocol/openid-connect/certs", req).await;
    }
    if !is_allowed_builtin_realm(&realm, &state.secrets.project_ref) {
        return realm_not_found(&realm);
    }
    with_no_store(Json(state.oidc_signer.jwks_value()).into_response())
}

async fn realm_oidc_auth(
    State(state): State<Arc<DevAuthState>>,
    Path(realm): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    if state
        .active_upstream_url()
        .is_some_and(|u| u.contains("/realms/"))
    {
        return proxy_realm_request(&state, &realm, "/protocol/openid-connect/auth", req).await;
    }
    if !is_allowed_builtin_realm(&realm, &state.secrets.project_ref) {
        return realm_not_found(&realm);
    }
    let response_type = query
        .get("response_type")
        .map(String::as_str)
        .unwrap_or("code");
    if response_type != "code" {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "unsupported_response_type" })),
            )
                .into_response(),
        );
    }
    let Some(client_id) = query
        .get("client_id")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    else {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_request", "error_description": "client_id is required" })),
            )
                .into_response(),
        );
    };
    let Some(raw_redirect) = query
        .get("redirect_uri")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    else {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_request", "error_description": "redirect_uri is required" })),
            )
                .into_response(),
        );
    };
    let mut redirect_target = match validate_oauth_redirect_uri(&raw_redirect) {
        Ok(u) => u,
        Err(reason) => {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_request", "error_description": reason })),
                )
                    .into_response(),
            );
        }
    };
    let code_challenge = query
        .get("code_challenge")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let code_challenge_method = query
        .get("code_challenge_method")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "S256".to_owned());
    if code_challenge.is_some()
        && code_challenge_method != "S256"
        && code_challenge_method != "plain"
    {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_request", "error_description": "Unsupported code_challenge_method" })),
            )
                .into_response(),
        );
    }
    let email_hint = query
        .get("login_hint")
        .or_else(|| query.get("email"))
        .map(String::as_str);
    let user = match resolve_oidc_loopback_user(&state, email_hint).await {
        Ok(u) => u,
        Err(msg) => {
            return with_no_store(
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "server_error", "error_description": msg })),
                )
                    .into_response(),
            );
        }
    };
    let code = format!("fk_code_{}", Uuid::new_v4().simple());
    let scope = query
        .get("scope")
        .cloned()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "openid profile email".to_owned());
    let nonce = query
        .get("nonce")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let issuer_origin = request_public_origin(req.headers());
    state.pending_oauth_codes.insert(
        code.clone(),
        PendingOAuthCode {
            client_id,
            redirect_uri: raw_redirect,
            code_challenge,
            code_challenge_method,
            nonce,
            scope,
            issuer_origin,
            user,
            expires_at_unix: current_unix_secs() + OAUTH_CODE_TTL_SECS,
        },
    );
    {
        let mut pairs = redirect_target.query_pairs_mut();
        pairs.append_pair("code", &code);
        if let Some(st) = query.get("state").filter(|s| !s.is_empty()) {
            pairs.append_pair("state", st);
        }
    }
    let location = redirect_target.to_string();
    if req.method() == Method::POST {
        return with_no_store(Json(json!({ "url": location, "code": code })).into_response());
    }
    let mut resp = StatusCode::FOUND.into_response();
    if let Ok(hv) = HeaderValue::from_str(&location) {
        resp.headers_mut().insert(axum::http::header::LOCATION, hv);
    }
    with_no_store(resp)
}

async fn realm_oidc_token(
    State(state): State<Arc<DevAuthState>>,
    Path(realm): Path<String>,
    req: Request,
) -> Response {
    if state
        .active_upstream_url()
        .is_some_and(|u| u.contains("/realms/"))
    {
        return proxy_realm_request(&state, &realm, "/protocol/openid-connect/token", req).await;
    }
    if !is_allowed_builtin_realm(&realm, &state.secrets.project_ref) {
        return realm_not_found(&realm);
    }
    let content_type = req
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let req_origin = request_public_origin(req.headers());
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 128 * 1024).await else {
        return with_no_store(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    };
    let params = match parse_oauth_token_params(&content_type, &bytes) {
        Ok(p) => p,
        Err(msg) => {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_request", "error_description": msg })),
                )
                    .into_response(),
            );
        }
    };
    let issuer = format!("{req_origin}/realms/{realm}");
    let grant_type = params.get("grant_type").map(String::as_str).unwrap_or("");
    if grant_type == "refresh_token" {
        let Some(rt) = params
            .get("refresh_token")
            .map(String::as_str)
            .filter(|s| !s.is_empty())
        else {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_request", "error_description": "refresh_token is required" })),
                )
                    .into_response(),
            );
        };
        let claims = match state.oidc_signer.verify_es256_token(rt) {
            Ok(c) if is_refresh_token_json(&c) => c,
            _ => {
                return with_no_store(
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": "invalid_grant", "error_description": "Invalid refresh_token" })),
                    )
                        .into_response(),
                );
            }
        };
        let user = AuthUserView {
            id: claims
                .get("sub")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            aud: "authenticated".to_owned(),
            role: "authenticated".to_owned(),
            email: claims
                .get("email")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            phone: String::new(),
            app_metadata: claims
                .get("app_metadata")
                .cloned()
                .unwrap_or_else(|| json!({})),
            user_metadata: claims
                .get("user_metadata")
                .cloned()
                .unwrap_or_else(|| json!({})),
            created_at: String::new(),
        };
        let cid = claims
            .get("aud")
            .and_then(Value::as_str)
            .unwrap_or("supacloud-lite");
        return match mint_oidc_es256_session(
            &state,
            &user,
            &issuer,
            cid,
            None,
            "openid profile email",
        ) {
            Ok(tok) => with_no_store(Json(tok).into_response()),
            Err(_) => with_no_store(StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        };
    }

    if grant_type != "authorization_code" {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "unsupported_grant_type" })),
            )
                .into_response(),
        );
    }
    let Some(code) = params
        .get("code")
        .map(String::as_str)
        .filter(|s| !s.is_empty())
    else {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(
                    json!({ "error": "invalid_request", "error_description": "code is required" }),
                ),
            )
                .into_response(),
        );
    };
    let Some(pending) = state.pending_oauth_codes.remove(code) else {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_grant", "error_description": "Invalid or consumed authorization code" })),
            )
                .into_response(),
        );
    };
    if current_unix_secs() >= pending.expires_at_unix {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_grant", "error_description": "Authorization code expired" })),
            )
                .into_response(),
        );
    }
    if let Some(req_cid) = params
        .get("client_id")
        .map(String::as_str)
        .filter(|s| !s.is_empty())
    {
        if req_cid != pending.client_id {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant", "error_description": "client_id mismatch" })),
                )
                    .into_response(),
            );
        }
    }
    if let Some(req_redir) = params
        .get("redirect_uri")
        .map(String::as_str)
        .filter(|s| !s.is_empty())
    {
        if req_redir != pending.redirect_uri {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant", "error_description": "redirect_uri mismatch" })),
                )
                    .into_response(),
            );
        }
    }
    if let Some(ref challenge) = pending.code_challenge {
        let Some(verifier) = params
            .get("code_verifier")
            .map(String::as_str)
            .filter(|s| !s.is_empty())
        else {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant", "error_description": "PKCE code_verifier required" })),
                )
                    .into_response(),
            );
        };
        if !verify_pkce_challenge(&pending.code_challenge_method, challenge, verifier) {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant", "error_description": "PKCE verification failed" })),
                )
                    .into_response(),
            );
        }
    }
    let effective_origin = if pending.issuer_origin.is_empty() {
        req_origin
    } else {
        pending.issuer_origin
    };
    let effective_issuer = format!("{effective_origin}/realms/{realm}");
    match mint_oidc_es256_session(
        &state,
        &pending.user,
        &effective_issuer,
        &pending.client_id,
        pending.nonce.as_deref(),
        &pending.scope,
    ) {
        Ok(tok) => with_no_store(Json(tok).into_response()),
        Err(_) => with_no_store(StatusCode::INTERNAL_SERVER_ERROR.into_response()),
    }
}

async fn realm_oidc_introspect(
    State(state): State<Arc<DevAuthState>>,
    Path(realm): Path<String>,
    req: Request,
) -> Response {
    if state
        .active_upstream_url()
        .is_some_and(|u| u.contains("/realms/"))
    {
        return proxy_realm_request(
            &state,
            &realm,
            "/protocol/openid-connect/token/introspect",
            req,
        )
        .await;
    }
    if !is_allowed_builtin_realm(&realm, &state.secrets.project_ref) {
        return realm_not_found(&realm);
    }
    let content_type = req
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 64 * 1024).await else {
        return with_no_store(Json(json!({ "active": false })).into_response());
    };
    let Ok(params) = parse_oauth_token_params(&content_type, &bytes) else {
        return with_no_store(Json(json!({ "active": false })).into_response());
    };
    let Some(token) = params
        .get("token")
        .map(String::as_str)
        .filter(|s| !s.is_empty())
    else {
        return with_no_store(Json(json!({ "active": false })).into_response());
    };
    if let Ok(claims) = state.oidc_signer.verify_es256_token(token) {
        let mut obj = claims;
        obj["active"] = Value::Bool(true);
        return with_no_store(Json(obj).into_response());
    }
    if let Ok(claims) = crate::project_state::verify_project_jwt(token, &state.jwt_secret) {
        let mut obj = claims;
        obj["active"] = Value::Bool(true);
        return with_no_store(Json(obj).into_response());
    }
    with_no_store(Json(json!({ "active": false })).into_response())
}

async fn realm_oidc_userinfo(
    State(state): State<Arc<DevAuthState>>,
    Path(realm): Path<String>,
    req: Request,
) -> Response {
    if state
        .active_upstream_url()
        .is_some_and(|u| u.contains("/realms/"))
    {
        return proxy_realm_request(&state, &realm, "/protocol/openid-connect/userinfo", req).await;
    }
    if !is_allowed_builtin_realm(&realm, &state.secrets.project_ref) {
        return realm_not_found(&realm);
    }
    if req.method() == Method::OPTIONS {
        return auth_options().await;
    }
    handle_unified_userinfo(&state, req.headers()).await
}

async fn realm_oidc_logout(
    State(state): State<Arc<DevAuthState>>,
    Path(realm): Path<String>,
    req: Request,
) -> Response {
    if state
        .active_upstream_url()
        .is_some_and(|u| u.contains("/realms/"))
    {
        return proxy_realm_request(&state, &realm, "/protocol/openid-connect/logout", req).await;
    }
    if !is_allowed_builtin_realm(&realm, &state.secrets.project_ref) {
        return realm_not_found(&realm);
    }
    with_no_store(StatusCode::NO_CONTENT.into_response())
}

async fn auth_v1_certs(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    with_no_store(Json(state.oidc_signer.jwks_value()).into_response())
}

async fn auth_v1_userinfo(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    if req.method() == Method::OPTIONS {
        return auth_options().await;
    }
    handle_unified_userinfo(&state, req.headers()).await
}

async fn handle_unified_userinfo(state: &DevAuthState, headers: &HeaderMap) -> Response {
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(token) = bearer else {
        return with_no_store(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "invalid_token", "error_description": "Missing bearer token" })),
            )
                .into_response(),
        );
    };
    let cred = if is_asymmetric_jwt(token) {
        state
            .jwks_store
            .verify_asymmetric_with_refresh(token, &state.jwt_secret)
            .await
    } else {
        crate::project_state::resolve_standalone_credential(Some(token), &state.secrets)
    };
    let Ok(cred) = cred else {
        return with_no_store(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "invalid_token", "error_description": "Invalid bearer token" })),
            )
                .into_response(),
        );
    };
    let claims: Value = serde_json::from_str(&cred.claims_json).unwrap_or_else(|_| json!({}));
    let email = claims.get("email").and_then(Value::as_str).unwrap_or("");
    with_no_store(
        Json(json!({
            "sub": cred.sub.unwrap_or_default(),
            "email": email,
            "email_verified": !email.is_empty(),
            "role": cred.role,
            "app_metadata": claims.get("app_metadata").cloned().unwrap_or_else(|| json!({})),
            "user_metadata": claims.get("user_metadata").cloned().unwrap_or_else(|| json!({})),
        }))
        .into_response(),
    )
}

async fn wechat_miniprogram_login(
    State(state): State<Arc<DevAuthState>>,
    req: Request,
) -> Response {
    if req.method() == Method::OPTIONS {
        return auth_options().await;
    }
    let origin = request_public_origin(req.headers());
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 64 * 1024).await else {
        return with_no_store(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    };
    let body: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(_) => {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_request", "error_description": "Invalid JSON body" })),
                )
                    .into_response(),
            );
        }
    };
    let Some(code) = body
        .get("code")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_request", "error_description": "WeChat login code is required" })),
            )
                .into_response(),
        );
    };
    let nickname = body
        .get("nickname")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("WeChat User");
    let openid = format!(
        "wx_openid_{}",
        &crate::embedded_runtime::sha256_hex(code.as_bytes())[..16]
    );
    let synthetic_email = format!("{openid}@wechat.local");
    let app_meta = json!({ "provider": "wechat_mp", "wechat_openid": openid });
    let user_meta = json!({ "nickname": nickname, "wechat_openid": openid });

    let user = match state.pool.get().await {
        Ok(client) => match client
            .query_one(
                "INSERT INTO auth.users (email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
                 VALUES ($1, now(), $2, $3)
                 ON CONFLICT (email) DO UPDATE
                   SET raw_app_meta_data = auth.users.raw_app_meta_data || EXCLUDED.raw_app_meta_data,
                       raw_user_meta_data = auth.users.raw_user_meta_data || EXCLUDED.raw_user_meta_data,
                       updated_at = now()
                 RETURNING id::text, aud, role, COALESCE(email, ''), COALESCE(phone, ''), raw_app_meta_data, raw_user_meta_data, created_at::text",
                &[&synthetic_email, &app_meta, &user_meta],
            )
            .await
        {
            Ok(row) => row_to_user_view(&row),
            Err(e) => {
                return with_no_store(
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": "server_error", "error_description": e.to_string() })),
                    )
                        .into_response(),
                );
            }
        },
        Err(e) => {
            return with_no_store(
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "error": "db_unavailable", "error_description": e.to_string() })),
                )
                    .into_response(),
            );
        }
    };

    let issuer = format!("{origin}/realms/{}", state.secrets.project_ref);
    let client_id = format!("{}-miniprogram", state.secrets.project_ref);
    match mint_oidc_es256_session(
        &state,
        &user,
        &issuer,
        &client_id,
        None,
        "openid profile email",
    ) {
        Ok(mut session) => {
            session["openid"] = Value::String(openid);
            session["grant_type"] =
                Value::String("urn:ietf:params:oauth:grant-type:token-exchange".to_owned());
            with_no_store(Json(session).into_response())
        }
        Err(e) => with_no_store(
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "token_mint_failed", "error_description": e })),
            )
                .into_response(),
        ),
    }
}

pub fn attach_oidc_bridge_routes(router: Router<Arc<DevAuthState>>) -> Router<Arc<DevAuthState>> {
    router
        .route(
            "/realms/{realm}/.well-known/openid-configuration",
            get(realm_oidc_discovery).options(auth_options),
        )
        .route(
            "/realms/{realm}/protocol/openid-connect/certs",
            get(realm_oidc_certs).options(auth_options),
        )
        .route(
            "/realms/{realm}/protocol/openid-connect/auth",
            get(realm_oidc_auth)
                .post(realm_oidc_auth)
                .options(auth_options),
        )
        .route(
            "/realms/{realm}/protocol/openid-connect/token",
            post(realm_oidc_token).options(auth_options),
        )
        .route(
            "/realms/{realm}/protocol/openid-connect/token/introspect",
            post(realm_oidc_introspect).options(auth_options),
        )
        .route(
            "/realms/{realm}/protocol/openid-connect/userinfo",
            get(realm_oidc_userinfo)
                .post(realm_oidc_userinfo)
                .options(auth_options),
        )
        .route(
            "/realms/{realm}/protocol/openid-connect/logout",
            get(realm_oidc_logout)
                .post(realm_oidc_logout)
                .options(auth_options),
        )
        .route("/auth/v1/certs", get(auth_v1_certs).options(auth_options))
        .route(
            "/auth/v1/userinfo",
            get(auth_v1_userinfo)
                .post(auth_v1_userinfo)
                .options(auth_options),
        )
        .route(
            "/auth/v1/wechat/miniprogram",
            post(wechat_miniprogram_login).options(auth_options),
        )
}

/// Idempotently provisions the project's default realm and public PKCE clients
/// on a running upstream FerrisKey server and warms `jwks_store`.
pub async fn bootstrap_ferriskey_realm_and_pkce_client(
    http: &reqwest::Client,
    upstream_realm_url: &str,
    realm: &str,
    admin_username: &str,
    admin_password: &str,
    jwks_store: &RuntimeJwksStore,
) -> Result<(), String> {
    let base_origin = extract_realm_origin_base(upstream_realm_url);
    let token_url = format!("{base_origin}/realms/master/protocol/openid-connect/token");
    let form = [
        ("grant_type", "password"),
        ("client_id", "admin-cli"),
        ("username", admin_username),
        ("password", admin_password),
    ];
    let token_resp = http
        .post(&token_url)
        .form(&form)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| format!("ferriskey admin token failed: {e}"))?;
    if !token_resp.status().is_success() {
        return Err(format!(
            "ferriskey admin login failed with HTTP {}",
            token_resp.status()
        ));
    }
    let token_json: Value = token_resp
        .json()
        .await
        .map_err(|e| format!("invalid ferriskey admin token response: {e}"))?;
    let Some(admin_token) = token_json.get("access_token").and_then(Value::as_str) else {
        return Err("ferriskey admin token response missing access_token".to_owned());
    };

    let realm_check_url = format!("{base_origin}/realms/{realm}");
    let exists = http
        .get(&realm_check_url)
        .bearer_auth(admin_token)
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .is_ok_and(|r| r.status().is_success());
    if !exists {
        let create_resp = http
            .post(format!("{base_origin}/realms"))
            .bearer_auth(admin_token)
            .json(&json!({ "name": realm }))
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|e| format!("ferriskey realm creation failed: {e}"))?;
        if !create_resp.status().is_success() && create_resp.status() != StatusCode::CONFLICT {
            return Err(format!(
                "ferriskey realm creation returned HTTP {}",
                create_resp.status()
            ));
        }
    }

    for client_id in [format!("{realm}-web"), "supacloud-lite".to_owned()] {
        let _ = http
            .post(format!("{base_origin}/realms/{realm}/clients"))
            .bearer_auth(admin_token)
            .json(&json!({
                "client_id": client_id,
                "name": client_id,
                "enabled": true,
                "protocol": "openid-connect",
                "public_client": true,
                "direct_access_grants_enabled": false,
                "standard_flow_enabled": true,
                "redirect_uris": ["http://127.0.0.1/*", "http://localhost/*"],
            }))
            .timeout(Duration::from_secs(5))
            .send()
            .await;
    }

    let jwks_url = format!("{base_origin}/realms/{realm}/protocol/openid-connect/certs");
    jwks_store.set_remote_jwks_url(jwks_url);
    let _ = jwks_store.refresh_remote_jwks(true).await;
    Ok(())
}
