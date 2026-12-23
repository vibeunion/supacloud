//! Full-compatibility Local Auth Plane (`/auth/v1/*`):
//! - Instant built-in Rust GoTrue-compatible Auth (`signup`, `token`, `user` GET/PUT,
//!   `logout`, `otp` + `verify` for SMS/Email Magic Link, `authorize` + `sso` dev OAuth/OIDC,
//!   and `admin/users` GET/POST/PUT/DELETE with `sb_secret_*` / `service_role` support).
//! - Seamless delegation to embedded GoTrue (`--full-auth`) or external `--auth-upstream`
//!   when active!

use crate::gotrue_host::{proxy_auth_to_upstream, with_auth_cors, ManagedGotrueChild};
use crate::project_state::{
    extract_raw_token_from_headers_or_query, mint_user_jwt, resolve_standalone_credential,
    verify_project_jwt, ProjectSecrets,
};
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use dashmap::DashMap;
use deadpool_postgres::Pool;
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::num::NonZeroU32;
use std::sync::Arc;
use uuid::Uuid;

const PBKDF2_ITERS: u32 = 100_000;

pub struct DevAuthState {
    pub pool: Pool,
    pub jwt_secret: String,
    pub secrets: ProjectSecrets,
    pub external_auth_upstream: Option<String>,
    pub gotrue: Option<ManagedGotrueChild>,
    pub pending_otps: DashMap<String, String>,
    pub http: reqwest::Client,
}

impl DevAuthState {
    pub fn new(
        pool: Pool,
        secrets: ProjectSecrets,
        external_auth_upstream: Option<String>,
        gotrue: Option<ManagedGotrueChild>,
        http: reqwest::Client,
    ) -> Self {
        let upgraded = secrets.with_derived_opaque_keys();
        Self {
            pool,
            jwt_secret: upgraded.jwt_secret.clone(),
            secrets: upgraded,
            external_auth_upstream,
            gotrue,
            pending_otps: DashMap::new(),
            http,
        }
    }

    pub fn active_upstream_url(&self) -> Option<&str> {
        self.gotrue
            .as_ref()
            .map(|g| g.upstream_url.as_str())
            .or(self.external_auth_upstream.as_deref())
    }

    pub fn auth_mode_label(&self) -> &'static str {
        if self.gotrue.is_some() {
            "embedded-gotrue"
        } else if self.external_auth_upstream.is_some() {
            "external-upstream"
        } else {
            "builtin-rust-auth"
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct CredentialsInput {
    pub email: Option<String>,
    pub phone: Option<String>,
    pub password: Option<String>,
    #[serde(default)]
    pub data: Option<Value>,
    #[serde(default)]
    pub user_metadata: Option<Value>,
    #[serde(default)]
    pub app_metadata: Option<Value>,
    #[serde(default)]
    pub email_confirm: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthUserView {
    pub id: String,
    pub aud: String,
    pub role: String,
    pub email: String,
    #[serde(default)]
    pub phone: String,
    pub app_metadata: Value,
    pub user_metadata: Value,
    pub created_at: String,
}

pub fn hash_password(password: &str) -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut salt = [0u8; 16];
    rng.fill(&mut salt)
        .map_err(|_| "RNG unavailable".to_owned())?;
    let mut out = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        NonZeroU32::new(PBKDF2_ITERS).expect("non-zero"),
        &salt,
        password.as_bytes(),
        &mut out,
    );
    Ok(format!(
        "pbkdf2_sha256${}${}${}",
        PBKDF2_ITERS,
        hex::encode(salt),
        hex::encode(out)
    ))
}

pub fn verify_password(password: &str, encoded: &str) -> bool {
    let parts: Vec<&str> = encoded.split('$').collect();
    if parts.len() != 4 || parts[0] != "pbkdf2_sha256" {
        return false;
    }
    let Some(iters) = parts[1].parse::<u32>().ok().and_then(NonZeroU32::new) else {
        return false;
    };
    let (Ok(salt), Ok(expected)) = (hex::decode(parts[2]), hex::decode(parts[3])) else {
        return false;
    };
    pbkdf2::verify(
        pbkdf2::PBKDF2_HMAC_SHA256,
        iters,
        &salt,
        password.as_bytes(),
        &expected,
    )
    .is_ok()
}

pub async fn upsert_local_user(
    pool: &Pool,
    email: &str,
    password: &str,
    user_meta: Value,
    app_meta: Value,
    confirmed: bool,
) -> Result<AuthUserView, String> {
    let normalized = email.trim().to_ascii_lowercase();
    if normalized.is_empty() || !normalized.contains('@') {
        return Err("valid email is required".to_owned());
    }
    if password.is_empty() {
        return Err("password is required".to_owned());
    }
    let hashed = hash_password(password)?;
    let client = pool.get().await.map_err(|e| e.to_string())?;
    let row = client
        .query_one(
            "INSERT INTO auth.users (email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
             VALUES ($1, $2, CASE WHEN $3 THEN now() ELSE NULL END, $4, $5)
             ON CONFLICT (email) DO UPDATE
               SET encrypted_password = EXCLUDED.encrypted_password,
                   raw_app_meta_data = EXCLUDED.raw_app_meta_data,
                   raw_user_meta_data = EXCLUDED.raw_user_meta_data,
                   updated_at = now()
             RETURNING id::text, aud, role, COALESCE(email, ''), COALESCE(phone, ''), raw_app_meta_data, raw_user_meta_data, created_at::text",
            &[&normalized, &hashed, &confirmed, &app_meta, &user_meta],
        )
        .await
        .map_err(|e| format!("failed to persist user: {e}"))?;

    Ok(row_to_user_view(&row))
}

async fn upsert_phone_or_email_otp_user(
    pool: &Pool,
    email: Option<&str>,
    phone: Option<&str>,
) -> Result<AuthUserView, String> {
    let client = pool.get().await.map_err(|e| e.to_string())?;
    if let Some(em) = email.map(str::trim).filter(|s| !s.is_empty()) {
        let norm = em.to_ascii_lowercase();
        let row = client
            .query_one(
                "INSERT INTO auth.users (email, email_confirmed_at, raw_app_meta_data)
                 VALUES ($1, now(), '{\"provider\":\"email\"}'::jsonb)
                 ON CONFLICT (email) DO UPDATE SET email_confirmed_at = COALESCE(auth.users.email_confirmed_at, now()), updated_at = now()
                 RETURNING id::text, aud, role, COALESCE(email, ''), COALESCE(phone, ''), raw_app_meta_data, raw_user_meta_data, created_at::text",
                &[&norm],
            )
            .await
            .map_err(|e| e.to_string())?;
        return Ok(row_to_user_view(&row));
    }
    if let Some(ph) = phone.map(str::trim).filter(|s| !s.is_empty()) {
        let row = client
            .query_one(
                "INSERT INTO auth.users (phone, phone_confirmed_at, raw_app_meta_data)
                 VALUES ($1, now(), '{\"provider\":\"phone\"}'::jsonb)
                 ON CONFLICT (phone) DO UPDATE SET phone_confirmed_at = COALESCE(auth.users.phone_confirmed_at, now()), updated_at = now()
                 RETURNING id::text, aud, role, COALESCE(email, ''), COALESCE(phone, ''), raw_app_meta_data, raw_user_meta_data, created_at::text",
                &[&ph],
            )
            .await
            .map_err(|e| e.to_string())?;
        return Ok(row_to_user_view(&row));
    }
    Err("email or phone is required".to_owned())
}

fn row_to_user_view(row: &tokio_postgres::Row) -> AuthUserView {
    AuthUserView {
        id: row.get(0),
        aud: row.get(1),
        role: row.get(2),
        email: row.get(3),
        phone: row.get(4),
        app_metadata: row.get(5),
        user_metadata: row.get(6),
        created_at: row.get(7),
    }
}

fn extract_bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn require_service_role(headers: &HeaderMap, secrets: &ProjectSecrets) -> Result<(), Response> {
    let raw = extract_raw_token_from_headers_or_query(headers, None);
    let cred = resolve_standalone_credential(raw.as_deref(), secrets).map_err(|msg| {
        with_auth_cors(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "unauthorized", "msg": msg })),
            )
                .into_response(),
        )
    })?;
    if !cred.is_service_role {
        return Err(with_auth_cors(
            (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "forbidden", "msg": "Admin auth requires service_role" })),
            )
                .into_response(),
        ));
    }
    Ok(())
}

fn session_envelope(user: &AuthUserView, jwt_secret: &str) -> Result<Value, String> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1_700_000_000);
    let expires_in = 3600_u64;
    let exp = now + expires_in;
    let effective_email = if user.email.is_empty() {
        format!("phone-{}@example.invalid", user.phone)
    } else {
        user.email.clone()
    };
    let access_token = mint_user_jwt(
        jwt_secret,
        &user.id,
        &effective_email,
        exp,
        user.app_metadata.clone(),
        user.user_metadata.clone(),
    )?;
    let refresh_token = mint_user_jwt(
        jwt_secret,
        &user.id,
        &effective_email,
        now + 86_400 * 30,
        json!({ "token_use": "refresh" }),
        json!({}),
    )?;
    Ok(json!({
        "access_token": access_token,
        "token_type": "bearer",
        "expires_in": expires_in,
        "expires_at": exp,
        "refresh_token": refresh_token,
        "user": user,
    }))
}

async fn auth_options() -> Response {
    with_auth_cors(StatusCode::NO_CONTENT.into_response())
}

async fn auth_health(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    with_auth_cors(
        Json(json!({
            "status": "ok",
            "name": "SupaCloud Standalone Auth",
            "mode": state.auth_mode_label(),
            "version": "v2-full-parity",
        }))
        .into_response(),
    )
}

async fn auth_settings(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    with_auth_cors(
        Json(json!({
            "external": {
                "email": true,
                "phone": true,
                "sso": true,
            },
            "disable_signup": false,
            "autoconfirm": true,
            "sms_autoconfirm": true,
        }))
        .into_response(),
    )
}

async fn auth_signup(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 1024 * 1024).await else {
        return with_auth_cors(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    };
    let Ok(input) = serde_json::from_slice::<CredentialsInput>(&bytes) else {
        return with_auth_cors(StatusCode::BAD_REQUEST.into_response());
    };
    let email = input.email.unwrap_or_default();
    let password = input.password.unwrap_or_default();
    let user_meta = input
        .data
        .or(input.user_metadata)
        .unwrap_or_else(|| json!({}));
    match upsert_local_user(
        &state.pool,
        &email,
        &password,
        user_meta,
        json!({ "provider": "email" }),
        true,
    )
    .await
    {
        Ok(user) => match session_envelope(&user, &state.jwt_secret) {
            Ok(env) => with_auth_cors((StatusCode::OK, Json(env)).into_response()),
            Err(e) => with_auth_cors(
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": e })),
                )
                    .into_response(),
            ),
        },
        Err(msg) => with_auth_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_request", "msg": msg })),
            )
                .into_response(),
        ),
    }
}

async fn auth_token(
    State(state): State<Arc<DevAuthState>>,
    Query(query): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 1024 * 1024).await else {
        return with_auth_cors(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return with_auth_cors(StatusCode::BAD_REQUEST.into_response());
    };
    let grant = query
        .get("grant_type")
        .map(String::as_str)
        .unwrap_or("password");
    let Ok(client) = state.pool.get().await else {
        return with_auth_cors(
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "db_unavailable" })),
            )
                .into_response(),
        );
    };

    if grant == "refresh_token" {
        let Some(rt) = body.get("refresh_token").and_then(Value::as_str) else {
            return with_auth_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant", "error_description": "Missing refresh_token" })),
                )
                    .into_response(),
            );
        };
        let Ok(claims) = verify_project_jwt(rt, &state.jwt_secret) else {
            return with_auth_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant", "error_description": "Invalid refresh_token" })),
                )
                    .into_response(),
            );
        };
        let sub = claims.get("sub").and_then(Value::as_str).unwrap_or("");
        let Ok(uid) = Uuid::parse_str(sub) else {
            return with_auth_cors(StatusCode::BAD_REQUEST.into_response());
        };
        let Ok(Some(row)) = client
            .query_opt(
                "SELECT id::text, aud, role, COALESCE(email, ''), COALESCE(phone, ''), raw_app_meta_data, raw_user_meta_data, created_at::text
                 FROM auth.users WHERE id = $1",
                &[&uid],
            )
            .await
        else {
            return with_auth_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant" })),
                )
                    .into_response(),
            );
        };
        let user = row_to_user_view(&row);
        return match session_envelope(&user, &state.jwt_secret) {
            Ok(env) => with_auth_cors(Json(env).into_response()),
            Err(e) => with_auth_cors(
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": e })),
                )
                    .into_response(),
            ),
        };
    }

    let email = body
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let password = body.get("password").and_then(Value::as_str).unwrap_or("");
    let Ok(Some(row)) = client
        .query_opt(
            "SELECT id::text, aud, role, COALESCE(email, ''), COALESCE(phone, ''), encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at::text
             FROM auth.users WHERE email = $1",
            &[&email],
        )
        .await
    else {
        return with_auth_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_grant", "error_description": "Invalid login credentials" })),
            )
                .into_response(),
        );
    };

    let stored_hash: String = row.get(5);
    if !verify_password(password, &stored_hash) {
        return with_auth_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_grant", "error_description": "Invalid login credentials" })),
            )
                .into_response(),
        );
    }

    let user = AuthUserView {
        id: row.get(0),
        aud: row.get(1),
        role: row.get(2),
        email: row.get(3),
        phone: row.get(4),
        app_metadata: row.get(6),
        user_metadata: row.get(7),
        created_at: row.get(8),
    };
    match session_envelope(&user, &state.jwt_secret) {
        Ok(env) => with_auth_cors(Json(env).into_response()),
        Err(e) => with_auth_cors(
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": e })),
            )
                .into_response(),
        ),
    }
}

async fn auth_otp(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 256 * 1024).await else {
        return with_auth_cors(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return with_auth_cors(StatusCode::BAD_REQUEST.into_response());
    };
    let target = body
        .get("email")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            body.get("phone")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        });
    let Some(key) = target else {
        return with_auth_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "msg": "email or phone is required for OTP" })),
            )
                .into_response(),
        );
    };
    let code = std::env::var("SUPACLOUD_DEV_OTP_CODE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "123456".to_owned());
    state.pending_otps.insert(key, code);
    with_auth_cors(Json(json!({ "message_id": Uuid::new_v4().to_string() })).into_response())
}

async fn auth_verify_otp(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 256 * 1024).await else {
        return with_auth_cors(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return with_auth_cors(StatusCode::BAD_REQUEST.into_response());
    };
    let email = body
        .get("email")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let phone = body
        .get("phone")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let token = body
        .get("token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let Some(lookup_key) = email.clone().or_else(|| phone.clone()) else {
        return with_auth_cors(StatusCode::BAD_REQUEST.into_response());
    };
    let default_code = std::env::var("SUPACLOUD_DEV_OTP_CODE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "123456".to_owned());
    let expected = state
        .pending_otps
        .remove(&lookup_key)
        .map(|(_, c)| c)
        .unwrap_or(default_code);
    if token.is_empty() || token != expected {
        return with_auth_cors(
            (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "otp_expired", "msg": "Token has expired or is invalid" })),
            )
                .into_response(),
        );
    }
    match upsert_phone_or_email_otp_user(&state.pool, email.as_deref(), phone.as_deref()).await {
        Ok(user) => match session_envelope(&user, &state.jwt_secret) {
            Ok(env) => with_auth_cors(Json(env).into_response()),
            Err(e) => with_auth_cors(
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": e })),
                )
                    .into_response(),
            ),
        },
        Err(msg) => {
            with_auth_cors((StatusCode::BAD_REQUEST, Json(json!({ "msg": msg }))).into_response())
        }
    }
}

async fn auth_authorize_or_sso(
    State(state): State<Arc<DevAuthState>>,
    Query(query): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let provider = query
        .get("provider")
        .cloned()
        .unwrap_or_else(|| "sso".to_owned());
    let redirect_to = query
        .get("redirect_to")
        .cloned()
        .unwrap_or_else(|| "/".to_owned());
    let dev_email = query
        .get("email")
        .cloned()
        .unwrap_or_else(|| format!("dev-{provider}@example.invalid"));
    let Ok(user) = upsert_phone_or_email_otp_user(&state.pool, Some(&dev_email), None).await else {
        return with_auth_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    let Ok(env) = session_envelope(&user, &state.jwt_secret) else {
        return with_auth_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    let access = env["access_token"].as_str().unwrap_or("");
    let refresh = env["refresh_token"].as_str().unwrap_or("");
    let redirect_url = format!(
        "{redirect_to}#access_token={access}&refresh_token={refresh}&token_type=bearer&expires_in=3600"
    );
    if req.method() == axum::http::Method::POST {
        return with_auth_cors(Json(json!({ "url": redirect_url })).into_response());
    }
    let mut resp = StatusCode::FOUND.into_response();
    if let Ok(hv) = HeaderValue::from_str(&redirect_url) {
        resp.headers_mut().insert(axum::http::header::LOCATION, hv);
    }
    with_auth_cors(resp)
}

async fn auth_get_or_update_user(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let method = req.method().clone();
    if method == axum::http::Method::OPTIONS {
        return auth_options().await;
    }
    let headers = req.headers().clone();
    let Some(token) = extract_bearer(&headers) else {
        return with_auth_cors(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "msg": "Missing bearer token" })),
            )
                .into_response(),
        );
    };
    let Ok(claims) = verify_project_jwt(token, &state.jwt_secret) else {
        return with_auth_cors(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "msg": "Invalid JWT" })),
            )
                .into_response(),
        );
    };
    let sub = claims.get("sub").and_then(Value::as_str).unwrap_or("");

    if method == axum::http::Method::PUT {
        let Ok(uid) = Uuid::parse_str(sub) else {
            return with_auth_cors(StatusCode::BAD_REQUEST.into_response());
        };
        let Ok(bytes) = axum::body::to_bytes(req.into_body(), 512 * 1024).await else {
            return with_auth_cors(StatusCode::PAYLOAD_TOO_LARGE.into_response());
        };
        let Ok(input) = serde_json::from_slice::<CredentialsInput>(&bytes) else {
            return with_auth_cors(StatusCode::BAD_REQUEST.into_response());
        };
        let Ok(client) = state.pool.get().await else {
            return with_auth_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
        };
        if let Some(ref pw) = input.password.filter(|s| !s.is_empty()) {
            if let Ok(hashed) = hash_password(pw) {
                let _ = client
                    .execute(
                        "UPDATE auth.users SET encrypted_password = $2, updated_at = now() WHERE id = $1",
                        &[&uid, &hashed],
                    )
                    .await;
            }
        }
        if let Some(meta) = input.data.or(input.user_metadata) {
            let _ = client
                .execute(
                    "UPDATE auth.users SET raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb) || $2, updated_at = now() WHERE id = $1",
                    &[&uid, &meta],
                )
                .await;
        }
        if let Some(ref em) = input.email.filter(|s| !s.trim().is_empty()) {
            let _ = client
                .execute(
                    "UPDATE auth.users SET email = $2, updated_at = now() WHERE id = $1",
                    &[&uid, &em.trim().to_ascii_lowercase()],
                )
                .await;
        }
    }

    if let Ok(uid) = Uuid::parse_str(sub) {
        if let Ok(client) = state.pool.get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT id::text, aud, role, COALESCE(email, ''), COALESCE(phone, ''), raw_app_meta_data, raw_user_meta_data, created_at::text
                     FROM auth.users WHERE id = $1",
                    &[&uid],
                )
                .await
            {
                return with_auth_cors(Json(row_to_user_view(&row)).into_response());
            }
        }
    }
    with_auth_cors(
        Json(json!({
            "id": sub,
            "role": claims.get("role").and_then(Value::as_str).unwrap_or("authenticated"),
            "email": claims.get("email").and_then(Value::as_str).unwrap_or(""),
            "app_metadata": claims.get("app_metadata").cloned().unwrap_or_else(|| json!({})),
            "user_metadata": claims.get("user_metadata").cloned().unwrap_or_else(|| json!({})),
        }))
        .into_response(),
    )
}

async fn auth_logout(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    with_auth_cors(StatusCode::NO_CONTENT.into_response())
}

async fn admin_list_or_create_users(
    State(state): State<Arc<DevAuthState>>,
    req: Request,
) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let method = req.method().clone();
    if method == axum::http::Method::OPTIONS {
        return auth_options().await;
    }
    if let Err(resp) = require_service_role(req.headers(), &state.secrets) {
        return resp;
    }
    if method == axum::http::Method::GET {
        let Ok(client) = state.pool.get().await else {
            return with_auth_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
        };
        let rows = client
            .query(
                "SELECT id::text, aud, role, COALESCE(email, ''), COALESCE(phone, ''), raw_app_meta_data, raw_user_meta_data, created_at::text
                 FROM auth.users ORDER BY created_at ASC",
                &[],
            )
            .await
            .unwrap_or_default();
        let users: Vec<AuthUserView> = rows.iter().map(row_to_user_view).collect();
        return with_auth_cors(Json(json!({ "users": users })).into_response());
    }

    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 512 * 1024).await else {
        return with_auth_cors(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    };
    let Ok(input) = serde_json::from_slice::<CredentialsInput>(&bytes) else {
        return with_auth_cors(StatusCode::BAD_REQUEST.into_response());
    };
    let email = input.email.unwrap_or_default();
    let password = input.password.unwrap_or_else(|| Uuid::new_v4().to_string());
    let user_meta = input
        .user_metadata
        .or(input.data)
        .unwrap_or_else(|| json!({}));
    let app_meta = input.app_metadata.unwrap_or_else(|| json!({}));
    let confirmed = input.email_confirm.unwrap_or(true);
    match upsert_local_user(
        &state.pool,
        &email,
        &password,
        user_meta,
        app_meta,
        confirmed,
    )
    .await
    {
        Ok(user) => with_auth_cors((StatusCode::OK, Json(user)).into_response()),
        Err(msg) => {
            with_auth_cors((StatusCode::BAD_REQUEST, Json(json!({ "msg": msg }))).into_response())
        }
    }
}

async fn admin_single_user(
    State(state): State<Arc<DevAuthState>>,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let method = req.method().clone();
    if method == axum::http::Method::OPTIONS {
        return auth_options().await;
    }
    if let Err(resp) = require_service_role(req.headers(), &state.secrets) {
        return resp;
    }
    let Ok(uid) = Uuid::parse_str(&id) else {
        return with_auth_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "msg": "Invalid user UUID" })),
            )
                .into_response(),
        );
    };
    let Ok(client) = state.pool.get().await else {
        return with_auth_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };

    match method {
        axum::http::Method::DELETE => {
            let _ = client
                .execute("DELETE FROM auth.users WHERE id = $1", &[&uid])
                .await;
            with_auth_cors(Json(json!({ "id": id, "deleted": true })).into_response())
        }
        axum::http::Method::PUT => {
            let Ok(bytes) = axum::body::to_bytes(req.into_body(), 512 * 1024).await else {
                return with_auth_cors(StatusCode::PAYLOAD_TOO_LARGE.into_response());
            };
            let Ok(input) = serde_json::from_slice::<CredentialsInput>(&bytes) else {
                return with_auth_cors(StatusCode::BAD_REQUEST.into_response());
            };
            if let Some(ref pw) = input.password.filter(|s| !s.is_empty()) {
                if let Ok(h) = hash_password(pw) {
                    let _ = client
                        .execute(
                            "UPDATE auth.users SET encrypted_password = $2, updated_at = now() WHERE id = $1",
                            &[&uid, &h],
                        )
                        .await;
                }
            }
            if let Some(um) = input.user_metadata.or(input.data) {
                let _ = client
                    .execute(
                        "UPDATE auth.users SET raw_user_meta_data = $2, updated_at = now() WHERE id = $1",
                        &[&uid, &um],
                    )
                    .await;
            }
            if let Some(am) = input.app_metadata {
                let _ = client
                    .execute(
                        "UPDATE auth.users SET raw_app_meta_data = $2, updated_at = now() WHERE id = $1",
                        &[&uid, &am],
                    )
                    .await;
            }
            let Ok(Some(row)) = client
                .query_opt(
                    "SELECT id::text, aud, role, COALESCE(email, ''), COALESCE(phone, ''), raw_app_meta_data, raw_user_meta_data, created_at::text
                     FROM auth.users WHERE id = $1",
                    &[&uid],
                )
                .await
            else {
                return with_auth_cors(StatusCode::NOT_FOUND.into_response());
            };
            with_auth_cors(Json(row_to_user_view(&row)).into_response())
        }
        _ => {
            let Ok(Some(row)) = client
                .query_opt(
                    "SELECT id::text, aud, role, COALESCE(email, ''), COALESCE(phone, ''), raw_app_meta_data, raw_user_meta_data, created_at::text
                     FROM auth.users WHERE id = $1",
                    &[&uid],
                )
                .await
            else {
                return with_auth_cors(StatusCode::NOT_FOUND.into_response());
            };
            with_auth_cors(Json(row_to_user_view(&row)).into_response())
        }
    }
}

async fn fallback_auth_upstream(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    if req.method() == axum::http::Method::OPTIONS {
        return auth_options().await;
    }
    with_auth_cors(
        (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "not_found", "msg": "Auth route not found (pass --full-auth for full GoTrue sidecar)" })),
        )
            .into_response(),
    )
}

pub fn build_dev_auth_router(state: Arc<DevAuthState>) -> Router {
    Router::new()
        .route("/auth/v1/health", get(auth_health))
        .route("/auth/v1/settings", get(auth_settings))
        .route("/auth/v1/signup", post(auth_signup).options(auth_options))
        .route("/auth/v1/token", post(auth_token).options(auth_options))
        .route("/auth/v1/otp", post(auth_otp).options(auth_options))
        .route(
            "/auth/v1/verify",
            post(auth_verify_otp)
                .get(auth_verify_otp)
                .options(auth_options),
        )
        .route(
            "/auth/v1/authorize",
            get(auth_authorize_or_sso).options(auth_options),
        )
        .route(
            "/auth/v1/sso",
            post(auth_authorize_or_sso).options(auth_options),
        )
        .route("/auth/v1/user", any(auth_get_or_update_user))
        .route("/auth/v1/logout", post(auth_logout).options(auth_options))
        .route("/auth/v1/admin/users", any(admin_list_or_create_users))
        .route("/auth/v1/admin/users/{id}", any(admin_single_user))
        .route("/auth/v1/{*rest}", any(fallback_auth_upstream))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pbkdf2_password_hash_verifies_and_rejects_wrong_password() {
        let h = hash_password("correct-horse-battery-staple").unwrap();
        assert!(verify_password("correct-horse-battery-staple", &h));
        assert!(!verify_password("wrong-password", &h));
    }
}
