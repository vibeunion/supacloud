//! Thin Local Dev Auth (`/auth/v1/*`) + SupAuth OIDC/HS256 verification.
//!
//! Replaces 6,375 lines of incompatible TS GoTrue emulation with a focused ~300-line
//! dev identity surface backed by `auth.users` (`ring::pbkdf2` PBKDF2-HMAC-SHA256)
//! and direct JWT verification so `auth.uid()` / `auth.jwt()` RLS works cleanly.

use crate::project_state::{mint_user_jwt, verify_project_jwt};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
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

#[derive(Clone)]
pub struct DevAuthState {
    pub pool: Pool,
    pub jwt_secret: String,
    pub external_auth_upstream: Option<String>,
    pub http: reqwest::Client,
}

#[derive(Debug, Deserialize)]
pub struct CredentialsInput {
    pub email: Option<String>,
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
    let Ok(iters) = parts[1]
        .parse::<u32>()
        .ok()
        .and_then(NonZeroU32::new)
        .ok_or(())
    else {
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
             RETURNING id::text, aud, role, email, raw_app_meta_data, raw_user_meta_data, created_at::text",
            &[&normalized, &hashed, &confirmed, &app_meta, &user_meta],
        )
        .await
        .map_err(|e| format!("failed to persist user: {e}"))?;

    Ok(AuthUserView {
        id: row.get(0),
        aud: row.get(1),
        role: row.get(2),
        email: row.get(3),
        app_metadata: row.get(4),
        user_metadata: row.get(5),
        created_at: row.get(6),
    })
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

fn require_service_role(headers: &HeaderMap, jwt_secret: &str) -> Result<(), Response> {
    let token = extract_bearer(headers)
        .or_else(|| {
            headers
                .get("apikey")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
        })
        .ok_or_else(|| {
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "unauthorized", "msg": "Missing service_role token" })),
            )
                .into_response()
        })?;
    let claims = verify_project_jwt(token, jwt_secret).map_err(|msg| {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized", "msg": msg })),
        )
            .into_response()
    })?;
    if claims.get("role").and_then(Value::as_str) != Some("service_role") {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "forbidden", "msg": "Admin auth requires service_role" })),
        )
            .into_response());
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
    let access_token = mint_user_jwt(
        jwt_secret,
        &user.id,
        &user.email,
        exp,
        user.app_metadata.clone(),
        user.user_metadata.clone(),
    )?;
    let refresh_token = mint_user_jwt(
        jwt_secret,
        &user.id,
        &user.email,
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

async fn auth_health() -> impl IntoResponse {
    Json(json!({
        "status": "ok",
        "name": "SupaCloud Standalone Dev Auth",
        "version": "v1-rust-thin",
    }))
}

async fn auth_settings() -> impl IntoResponse {
    Json(json!({
        "external": { "email": true },
        "disable_signup": false,
        "autoconfirm": true,
    }))
}

async fn auth_signup(
    State(state): State<Arc<DevAuthState>>,
    Json(input): Json<CredentialsInput>,
) -> Response {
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
            Ok(env) => (StatusCode::OK, Json(env)).into_response(),
            Err(e) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": e })),
            )
                .into_response(),
        },
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_request", "msg": msg })),
        )
            .into_response(),
    }
}

async fn auth_token(
    State(state): State<Arc<DevAuthState>>,
    Query(query): Query<HashMap<String, String>>,
    Json(body): Json<Value>,
) -> Response {
    let grant = query
        .get("grant_type")
        .map(String::as_str)
        .unwrap_or("password");
    let Ok(client) = state.pool.get().await else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "db_unavailable" })),
        )
            .into_response();
    };

    if grant == "refresh_token" {
        let Some(rt) = body.get("refresh_token").and_then(Value::as_str) else {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_grant", "error_description": "Missing refresh_token" })),
            )
                .into_response();
        };
        let Ok(claims) = verify_project_jwt(rt, &state.jwt_secret) else {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_grant", "error_description": "Invalid refresh_token" })),
            )
                .into_response();
        };
        let sub = claims.get("sub").and_then(Value::as_str).unwrap_or("");
        let Ok(uid) = Uuid::parse_str(sub) else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        let Ok(Some(row)) = client
            .query_opt(
                "SELECT id::text, aud, role, email, raw_app_meta_data, raw_user_meta_data, created_at::text
                 FROM auth.users WHERE id = $1",
                &[&uid],
            )
            .await
        else {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_grant" })),
            )
                .into_response();
        };
        let user = AuthUserView {
            id: row.get(0),
            aud: row.get(1),
            role: row.get(2),
            email: row.get(3),
            app_metadata: row.get(4),
            user_metadata: row.get(5),
            created_at: row.get(6),
        };
        return match session_envelope(&user, &state.jwt_secret) {
            Ok(env) => Json(env).into_response(),
            Err(e) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": e })),
            )
                .into_response(),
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
            "SELECT id::text, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at::text
             FROM auth.users WHERE email = $1",
            &[&email],
        )
        .await
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_grant", "error_description": "Invalid login credentials" })),
        )
            .into_response();
    };

    let stored_hash: String = row.get(4);
    if !verify_password(password, &stored_hash) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_grant", "error_description": "Invalid login credentials" })),
        )
            .into_response();
    }

    let user = AuthUserView {
        id: row.get(0),
        aud: row.get(1),
        role: row.get(2),
        email: row.get(3),
        app_metadata: row.get(5),
        user_metadata: row.get(6),
        created_at: row.get(7),
    };
    match session_envelope(&user, &state.jwt_secret) {
        Ok(env) => Json(env).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

async fn auth_get_user(State(state): State<Arc<DevAuthState>>, headers: HeaderMap) -> Response {
    let Some(token) = extract_bearer(&headers) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "msg": "Missing bearer token" })),
        )
            .into_response();
    };
    let Ok(claims) = verify_project_jwt(token, &state.jwt_secret) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "msg": "Invalid JWT" })),
        )
            .into_response();
    };
    let sub = claims.get("sub").and_then(Value::as_str).unwrap_or("");
    if let Ok(uid) = Uuid::parse_str(sub) {
        if let Ok(client) = state.pool.get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT id::text, aud, role, email, raw_app_meta_data, raw_user_meta_data, created_at::text
                     FROM auth.users WHERE id = $1",
                    &[&uid],
                )
                .await
            {
                let user = AuthUserView {
                    id: row.get(0),
                    aud: row.get(1),
                    role: row.get(2),
                    email: row.get(3),
                    app_metadata: row.get(4),
                    user_metadata: row.get(5),
                    created_at: row.get(6),
                };
                return Json(user).into_response();
            }
        }
    }
    Json(json!({
        "id": sub,
        "role": claims.get("role").and_then(Value::as_str).unwrap_or("authenticated"),
        "email": claims.get("email").and_then(Value::as_str).unwrap_or(""),
        "app_metadata": claims.get("app_metadata").cloned().unwrap_or_else(|| json!({})),
        "user_metadata": claims.get("user_metadata").cloned().unwrap_or_else(|| json!({})),
    }))
    .into_response()
}

async fn auth_logout() -> impl IntoResponse {
    StatusCode::NO_CONTENT
}

async fn admin_list_users(State(state): State<Arc<DevAuthState>>, headers: HeaderMap) -> Response {
    if let Err(resp) = require_service_role(&headers, &state.jwt_secret) {
        return resp;
    }
    let Ok(client) = state.pool.get().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let rows = client
        .query(
            "SELECT id::text, aud, role, email, raw_app_meta_data, raw_user_meta_data, created_at::text
             FROM auth.users ORDER BY created_at ASC",
            &[],
        )
        .await
        .unwrap_or_default();
    let users: Vec<AuthUserView> = rows
        .into_iter()
        .map(|r| AuthUserView {
            id: r.get(0),
            aud: r.get(1),
            role: r.get(2),
            email: r.get(3),
            app_metadata: r.get(4),
            user_metadata: r.get(5),
            created_at: r.get(6),
        })
        .collect();
    Json(json!({ "users": users })).into_response()
}

async fn admin_create_user(
    State(state): State<Arc<DevAuthState>>,
    headers: HeaderMap,
    Json(input): Json<CredentialsInput>,
) -> Response {
    if let Err(resp) = require_service_role(&headers, &state.jwt_secret) {
        return resp;
    }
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
        Ok(user) => (StatusCode::OK, Json(user)).into_response(),
        Err(msg) => (StatusCode::BAD_REQUEST, Json(json!({ "msg": msg }))).into_response(),
    }
}

async fn admin_delete_user(
    State(state): State<Arc<DevAuthState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if let Err(resp) = require_service_role(&headers, &state.jwt_secret) {
        return resp;
    }
    let Ok(uid) = Uuid::parse_str(&id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "msg": "Invalid user UUID" })),
        )
            .into_response();
    };
    let Ok(client) = state.pool.get().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let _ = client
        .execute("DELETE FROM auth.users WHERE id = $1", &[&uid])
        .await;
    Json(json!({ "id": id, "deleted": true })).into_response()
}

pub fn build_dev_auth_router(state: Arc<DevAuthState>) -> Router {
    Router::new()
        .route("/auth/v1/health", get(auth_health))
        .route("/auth/v1/settings", get(auth_settings))
        .route("/auth/v1/signup", post(auth_signup))
        .route("/auth/v1/token", post(auth_token))
        .route("/auth/v1/user", get(auth_get_user))
        .route("/auth/v1/logout", post(auth_logout))
        .route(
            "/auth/v1/admin/users",
            get(admin_list_users).post(admin_create_user),
        )
        .route("/auth/v1/admin/users/{id}", delete(admin_delete_user))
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
