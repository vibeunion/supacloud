//! GoTrue-compatible `/auth/v1/*` local identity & HS256 JWT engine for `supacloud-lite`.
//!
//! Replaces `packages/supacloud-lite/src/runtime/auth/handler.ts` & `auth-cli.ts`.

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::num::NonZeroU32;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::snapshot_server::LiteFullStackState;

const PBKDF2_ITERATIONS: u32 = 100_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteUserRecord {
    pub id: String,
    pub email: String,
    pub password_salt_hex: String,
    pub password_hash_hex: String,
    pub role: String,
    pub user_metadata: Value,
    pub created_at_unix: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteAuthState {
    pub users_by_id: BTreeMap<String, LiteUserRecord>,
    pub user_id_by_email: BTreeMap<String, String>,
    pub refresh_tokens: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LiteJwtClaims {
    sub: String,
    email: String,
    role: String,
    aud: String,
    iss: String,
    iat: u64,
    exp: u64,
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1_766_000_000)
}

fn hash_password(password: &str, salt: &[u8]) -> String {
    let mut out = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        NonZeroU32::new(PBKDF2_ITERATIONS).expect("non-zero iterations"),
        salt,
        password.as_bytes(),
        &mut out,
    );
    hex::encode(out)
}

fn verify_password(password: &str, salt_hex: &str, expected_hex: &str) -> bool {
    let Ok(salt) = hex::decode(salt_hex) else {
        return false;
    };
    let Ok(expected) = hex::decode(expected_hex) else {
        return false;
    };
    pbkdf2::verify(
        pbkdf2::PBKDF2_HMAC_SHA256,
        NonZeroU32::new(PBKDF2_ITERATIONS).expect("non-zero iterations"),
        &salt,
        password.as_bytes(),
        &expected,
    )
    .is_ok()
}

impl LiteAuthState {
    pub fn register_user(
        &mut self,
        email: &str,
        password: &str,
        user_metadata: Value,
    ) -> Result<LiteUserRecord, String> {
        let normalized = email.trim().to_ascii_lowercase();
        if !normalized.contains('@') || normalized.len() < 5 {
            return Err("invalid email address".to_owned());
        }
        if password.len() < 6 {
            return Err("password must be at least 6 characters".to_owned());
        }
        if self.user_id_by_email.contains_key(&normalized) {
            return Err("user already registered".to_owned());
        }

        let rng = SystemRandom::new();
        let mut salt = [0u8; 16];
        rng.fill(&mut salt)
            .map_err(|_| "CSPRNG entropy error".to_owned())?;
        let hash_hex = hash_password(password, &salt);
        let user_id = uuid::Uuid::new_v4().to_string();

        let rec = LiteUserRecord {
            id: user_id.clone(),
            email: normalized.clone(),
            password_salt_hex: hex::encode(salt),
            password_hash_hex: hash_hex,
            role: "authenticated".to_owned(),
            user_metadata,
            created_at_unix: now_unix_secs(),
        };
        self.user_id_by_email.insert(normalized, user_id.clone());
        self.users_by_id.insert(user_id, rec.clone());
        Ok(rec)
    }

    pub fn issue_session(
        &mut self,
        user: &LiteUserRecord,
        jwt_secret: &str,
    ) -> Result<Value, String> {
        let now = now_unix_secs();
        let exp = now + 3600;
        let key = EncodingKey::from_secret(jwt_secret.as_bytes())
            .map_err(|e| format!("invalid JWT secret: {e}"))?;
        let access_token = encode(
            &Header::new(Algorithm::HS256),
            &LiteJwtClaims {
                sub: user.id.clone(),
                email: user.email.clone(),
                role: user.role.clone(),
                aud: "authenticated".to_owned(),
                iss: "supacloud-lite".to_owned(),
                iat: now,
                exp,
            },
            &key,
        )
        .map_err(|e| format!("JWT encode failed: {e}"))?;

        let refresh_token = format!("rt_{}", uuid::Uuid::new_v4().simple());
        self.refresh_tokens
            .insert(refresh_token.clone(), user.id.clone());

        Ok(json!({
            "access_token": access_token,
            "token_type": "bearer",
            "expires_in": 3600,
            "expires_at": exp,
            "refresh_token": refresh_token,
            "user": public_user_json(user),
        }))
    }
}

pub fn public_user_json(u: &LiteUserRecord) -> Value {
    json!({
        "id": u.id,
        "aud": "authenticated",
        "role": u.role,
        "email": u.email,
        "user_metadata": u.user_metadata,
        "created_at": u.created_at_unix,
    })
}

pub fn verify_bearer_user_id(headers: &HeaderMap, jwt_secret: &str) -> Result<String, String> {
    let raw_hdr = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let token = raw_hdr
        .strip_prefix("Bearer ")
        .or_else(|| raw_hdr.strip_prefix("bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing Bearer token".to_owned())?;

    let key = DecodingKey::from_secret(jwt_secret.as_bytes())
        .map_err(|e| format!("invalid JWT secret: {e}"))?;
    let mut validation = Validation::new(Algorithm::HS256);
    validation.set_audience(&["authenticated"]);
    let data = decode::<LiteJwtClaims>(token, &key, &validation)
        .map_err(|e| format!("invalid JWT: {e}"))?;
    Ok(data.claims.sub)
}

#[derive(Deserialize)]
pub struct SignupPayload {
    pub email: String,
    pub password: String,
    #[serde(default)]
    pub data: Value,
}

#[derive(Deserialize)]
pub struct TokenQuery {
    #[serde(default)]
    pub grant_type: String,
}

#[derive(Deserialize)]
pub struct TokenPayload {
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub refresh_token: String,
}

pub async fn auth_health_handler() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(json!({
            "version": "v2.158.0-supacloud-lite-rust",
            "name": "GoTrue",
            "description": "SupaCloud Lite pure-Rust Auth parity service"
        })),
    )
}

pub async fn auth_settings_handler() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(json!({
            "external": { "email": true, "phone": false },
            "disable_signup": false,
            "autoconfirm": true
        })),
    )
}

pub async fn auth_signup_handler(
    State(state): State<Arc<LiteFullStackState>>,
    Json(body): Json<SignupPayload>,
) -> impl IntoResponse {
    let mut auth = state.auth.lock();
    match auth.register_user(&body.email, &body.password, body.data) {
        Ok(user) => match auth.issue_session(&user, &state.jwt_secret) {
            Ok(session) => (StatusCode::OK, Json(session)),
            Err(e) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "session_error", "msg": e })),
            ),
        },
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "signup_failed", "msg": e })),
        ),
    }
}

pub async fn auth_token_handler(
    State(state): State<Arc<LiteFullStackState>>,
    Query(query): Query<TokenQuery>,
    Json(body): Json<TokenPayload>,
) -> impl IntoResponse {
    let mut auth = state.auth.lock();
    match query.grant_type.as_str() {
        "password" | "" => {
            let norm = body.email.trim().to_ascii_lowercase();
            let Some(uid) = auth.user_id_by_email.get(&norm).cloned() else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(
                        json!({ "error": "invalid_grant", "error_description": "Invalid login credentials" }),
                    ),
                );
            };
            let Some(user) = auth.users_by_id.get(&uid).cloned() else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(
                        json!({ "error": "invalid_grant", "error_description": "Invalid login credentials" }),
                    ),
                );
            };
            if !verify_password(
                &body.password,
                &user.password_salt_hex,
                &user.password_hash_hex,
            ) {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(
                        json!({ "error": "invalid_grant", "error_description": "Invalid login credentials" }),
                    ),
                );
            }
            match auth.issue_session(&user, &state.jwt_secret) {
                Ok(sess) => (StatusCode::OK, Json(sess)),
                Err(e) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "token_error", "msg": e })),
                ),
            }
        }
        "refresh_token" => {
            let Some(uid) = auth.refresh_tokens.remove(body.refresh_token.trim()) else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(
                        json!({ "error": "invalid_grant", "error_description": "Invalid refresh token" }),
                    ),
                );
            };
            let Some(user) = auth.users_by_id.get(&uid).cloned() else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(
                        json!({ "error": "invalid_grant", "error_description": "User not found" }),
                    ),
                );
            };
            match auth.issue_session(&user, &state.jwt_secret) {
                Ok(sess) => (StatusCode::OK, Json(sess)),
                Err(e) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "token_error", "msg": e })),
                ),
            }
        }
        other => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "unsupported_grant_type", "msg": other })),
        ),
    }
}

pub async fn auth_user_handler(
    State(state): State<Arc<LiteFullStackState>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    match verify_bearer_user_id(&headers, &state.jwt_secret) {
        Ok(uid) => {
            let auth = state.auth.lock();
            if let Some(user) = auth.users_by_id.get(&uid) {
                (StatusCode::OK, Json(public_user_json(user)))
            } else {
                (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": "user_not_found" })),
                )
            }
        }
        Err(e) => (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized", "msg": e })),
        ),
    }
}

pub async fn auth_admin_users_handler(
    State(state): State<Arc<LiteFullStackState>>,
) -> impl IntoResponse {
    let auth = state.auth.lock();
    let users: Vec<Value> = auth.users_by_id.values().map(public_user_json).collect();
    (StatusCode::OK, Json(json!({ "users": users })))
}
