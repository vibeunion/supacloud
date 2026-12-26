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
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use dashmap::DashMap;
use deadpool_postgres::Pool;
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{EcdsaKeyPair, KeyPair as _, ECDSA_P256_SHA256_FIXED_SIGNING};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::num::NonZeroU32;
use std::sync::Arc;
use uuid::Uuid;

const PBKDF2_ITERS: u32 = 100_000;
const OAUTH_CODE_TTL_SECS: u64 = 300;
const LITE_OIDC_KEY_ID: &str = "lite-oidc-es256-1";

#[derive(Debug, Clone)]
pub struct PendingOAuthCode {
    pub client_id: String,
    pub redirect_uri: String,
    pub code_challenge: Option<String>,
    pub code_challenge_method: String,
    pub nonce: Option<String>,
    pub scope: String,
    pub issuer_origin: String,
    pub user: AuthUserView,
    pub expires_at_unix: u64,
}

pub struct OidcEs256Signer {
    key_pair: EcdsaKeyPair,
    jwks: Value,
}

impl OidcEs256Signer {
    pub fn generate() -> Result<Self, String> {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
            .map_err(|_| "failed to generate P-256 OIDC signing key".to_owned())?;
        let key_pair =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
                .map_err(|_| "failed to parse P-256 PKCS#8 OIDC signing key".to_owned())?;
        let pub_bytes = key_pair.public_key().as_ref();
        if pub_bytes.len() != 65 || pub_bytes[0] != 0x04 {
            return Err("unexpected P-256 public key encoding".to_owned());
        }
        let x = URL_SAFE_NO_PAD.encode(&pub_bytes[1..33]);
        let y = URL_SAFE_NO_PAD.encode(&pub_bytes[33..65]);
        let jwks = json!({
            "keys": [
                {
                    "kty": "EC",
                    "crv": "P-256",
                    "alg": "ES256",
                    "use": "sig",
                    "kid": LITE_OIDC_KEY_ID,
                    "x": x,
                    "y": y,
                }
            ]
        });
        Ok(Self { key_pair, jwks })
    }

    pub fn sign_id_token(&self, claims: &Value) -> Result<String, String> {
        let header = json!({
            "alg": "ES256",
            "typ": "JWT",
            "kid": LITE_OIDC_KEY_ID,
        });
        let header_b64 = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&header).map_err(|e| format!("failed to encode JWT header: {e}"))?,
        );
        let claims_b64 = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(claims).map_err(|e| format!("failed to encode JWT claims: {e}"))?,
        );
        let signing_input = format!("{header_b64}.{claims_b64}");
        let rng = SystemRandom::new();
        let sig = self
            .key_pair
            .sign(&rng, signing_input.as_bytes())
            .map_err(|_| "failed to sign ES256 id_token".to_owned())?;
        let sig_b64 = URL_SAFE_NO_PAD.encode(sig.as_ref());
        Ok(format!("{signing_input}.{sig_b64}"))
    }
}

pub struct DevAuthState {
    pub pool: Pool,
    pub jwt_secret: String,
    pub secrets: ProjectSecrets,
    pub external_auth_upstream: Option<String>,
    pub gotrue: Option<ManagedGotrueChild>,
    pub pending_otps: DashMap<String, String>,
    pub pending_oauth_codes: DashMap<String, PendingOAuthCode>,
    pub registered_oauth_clients: DashMap<String, Value>,
    pub oidc_signer: OidcEs256Signer,
    pub http: reqwest::Client,
    #[cfg(test)]
    pub test_in_memory_users: bool,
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
        let oidc_signer =
            OidcEs256Signer::generate().expect("P-256 OIDC key generation must succeed");
        Self {
            pool,
            jwt_secret: upgraded.jwt_secret.clone(),
            secrets: upgraded,
            external_auth_upstream,
            gotrue,
            pending_otps: DashMap::new(),
            pending_oauth_codes: DashMap::new(),
            registered_oauth_clients: DashMap::new(),
            oidc_signer,
            http,
            #[cfg(test)]
            test_in_memory_users: false,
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

fn current_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1_700_000_000)
}

fn request_public_origin(headers: &HeaderMap) -> String {
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|p| *p == "http" || *p == "https")
        .unwrap_or("http");
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(axum::http::header::HOST))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|h| !h.is_empty() && !h.contains('/') && !h.contains('@'))
        .unwrap_or("127.0.0.1:54321");
    format!("{proto}://{host}")
}

fn with_no_store(mut resp: Response) -> Response {
    resp.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    with_auth_cors(resp)
}

fn validate_oauth_redirect_uri(raw: &str) -> Result<url::Url, &'static str> {
    let parsed =
        url::Url::parse(raw.trim()).map_err(|_| "redirect_uri must be a valid absolute URL")?;
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
        return Err("redirect_uri must not contain credentials or URL fragments");
    }
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" => {
            let host = parsed.host_str().unwrap_or("");
            if host == "127.0.0.1" || host == "localhost" || host == "[::1]" || host == "::1" {
                Ok(parsed)
            } else {
                Err("plain HTTP redirect_uri is restricted to loopback hosts (127.0.0.1, localhost, [::1])")
            }
        }
        _ => Err("redirect_uri scheme must be https or loopback http"),
    }
}

fn verify_pkce_challenge(method: &str, challenge: &str, verifier: &str) -> bool {
    if verifier.len() < 43 || verifier.len() > 128 {
        return false;
    }
    match method {
        "S256" => {
            let digest = Sha256::digest(verifier.as_bytes());
            let computed = URL_SAFE_NO_PAD.encode(digest);
            computed == challenge
        }
        "plain" => verifier == challenge,
        _ => false,
    }
}

async fn resolve_oidc_loopback_user(
    state: &DevAuthState,
    requested_email: Option<&str>,
) -> Result<AuthUserView, String> {
    let normalized_hint = requested_email
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.contains('@'))
        .map(str::to_ascii_lowercase);

    #[cfg(test)]
    if state.test_in_memory_users {
        let email = normalized_hint.unwrap_or_else(|| "dev-oidc@example.invalid".to_owned());
        return Ok(AuthUserView {
            id: Uuid::new_v4().to_string(),
            aud: "authenticated".to_owned(),
            role: "authenticated".to_owned(),
            email,
            phone: String::new(),
            app_metadata: json!({ "provider": "oidc" }),
            user_metadata: json!({}),
            created_at: "2026-12-25T00:00:00Z".to_owned(),
        });
    }

    if let Some(ref email) = normalized_hint {
        return upsert_phone_or_email_otp_user(&state.pool, Some(email), None).await;
    }

    if let Ok(client) = state.pool.get().await {
        if let Ok(Some(row)) = client
            .query_opt(
                "SELECT id::text, aud, role, COALESCE(email, ''), COALESCE(phone, ''), raw_app_meta_data, raw_user_meta_data, created_at::text
                 FROM auth.users ORDER BY created_at ASC LIMIT 1",
                &[],
            )
            .await
        {
            return Ok(row_to_user_view(&row));
        }
    }

    upsert_phone_or_email_otp_user(&state.pool, Some("dev-oidc@example.invalid"), None).await
}

async fn oidc_discovery(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let origin = request_public_origin(req.headers());
    let issuer = format!("{origin}/auth/v1");
    with_no_store(
        Json(json!({
            "issuer": issuer,
            "authorization_endpoint": format!("{origin}/auth/v1/oauth/authorize"),
            "token_endpoint": format!("{origin}/auth/v1/oauth/token"),
            "userinfo_endpoint": format!("{origin}/auth/v1/oauth/userinfo"),
            "jwks_uri": format!("{origin}/auth/v1/.well-known/jwks.json"),
            "registration_endpoint": format!("{origin}/auth/v1/oauth/clients/register"),
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "subject_types_supported": ["public"],
            "id_token_signing_alg_values_supported": ["ES256"],
            "token_endpoint_auth_methods_supported": ["none", "client_secret_post"],
            "code_challenge_methods_supported": ["S256", "plain"],
            "scopes_supported": ["openid", "profile", "email"],
        }))
        .into_response(),
    )
}

async fn oidc_jwks(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    with_no_store(Json(state.oidc_signer.jwks.clone()).into_response())
}

async fn oauth_register_client(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 128 * 1024).await else {
        return with_no_store(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_client_metadata" })),
            )
                .into_response(),
        );
    };
    let Some(uris) = body.get("redirect_uris").and_then(Value::as_array) else {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_redirect_uri", "error_description": "redirect_uris array is required" })),
            )
                .into_response(),
        );
    };
    if uris.is_empty() {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_redirect_uri", "error_description": "redirect_uris must not be empty" })),
            )
                .into_response(),
        );
    }
    let mut validated_uris = Vec::with_capacity(uris.len());
    for u in uris {
        let Some(raw_u) = u.as_str() else {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_redirect_uri" })),
                )
                    .into_response(),
            );
        };
        if let Err(reason) = validate_oauth_redirect_uri(raw_u) {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_redirect_uri", "error_description": reason })),
                )
                    .into_response(),
            );
        }
        validated_uris.push(raw_u.trim().to_owned());
    }
    let client_id = body
        .get("client_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let client_name = body
        .get("client_name")
        .and_then(Value::as_str)
        .unwrap_or("lite-oauth-client")
        .to_owned();
    let doc = json!({
        "client_id": client_id,
        "client_name": client_name,
        "client_type": "public",
        "token_endpoint_auth_method": "none",
        "redirect_uris": validated_uris,
        "grant_types": ["authorization_code"],
        "response_types": ["code"],
    });
    state
        .registered_oauth_clients
        .insert(client_id, doc.clone());
    with_no_store((StatusCode::CREATED, Json(doc)).into_response())
}

async fn oauth_authorize(
    State(state): State<Arc<DevAuthState>>,
    Query(query): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let response_type = query
        .get("response_type")
        .map(String::as_str)
        .unwrap_or("code");
    if response_type != "code" {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "unsupported_response_type", "error_description": "Only response_type=code is supported" })),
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

    if let Some(registered) = state.registered_oauth_clients.get(&client_id) {
        if let Some(allowed_list) = registered.get("redirect_uris").and_then(Value::as_array) {
            let allowed = allowed_list
                .iter()
                .filter_map(Value::as_str)
                .any(|u| u == raw_redirect);
            if !allowed {
                return with_no_store(
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": "invalid_request", "error_description": "redirect_uri does not match registered OAuth client" })),
                    )
                        .into_response(),
                );
            }
        }
    }

    let code_challenge = query
        .get("code_challenge")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let code_challenge_method = query
        .get("code_challenge_method")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "plain".to_owned());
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

    let code = format!("sc_code_{}", Uuid::new_v4().simple());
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

    let now = current_unix_secs();
    state
        .pending_oauth_codes
        .retain(|_, v| v.expires_at_unix > now);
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
            expires_at_unix: now + OAUTH_CODE_TTL_SECS,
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
    if req.method() == axum::http::Method::POST {
        return with_no_store(Json(json!({ "url": location, "code": code })).into_response());
    }
    let mut resp = StatusCode::FOUND.into_response();
    if let Ok(hv) = HeaderValue::from_str(&location) {
        resp.headers_mut().insert(axum::http::header::LOCATION, hv);
    }
    with_no_store(resp)
}

fn parse_oauth_token_params(
    content_type: &str,
    bytes: &[u8],
) -> Result<HashMap<String, String>, &'static str> {
    if content_type
        .to_ascii_lowercase()
        .contains("application/json")
    {
        let val: Value = serde_json::from_slice(bytes).map_err(|_| "Malformed JSON body")?;
        let Some(obj) = val.as_object() else {
            return Err("Expected JSON object");
        };
        let mut map = HashMap::with_capacity(obj.len());
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                map.insert(k.clone(), s.to_owned());
            }
        }
        return Ok(map);
    }
    let mut map = HashMap::new();
    for (k, v) in url::form_urlencoded::parse(bytes) {
        map.insert(k.into_owned(), v.into_owned());
    }
    Ok(map)
}

async fn oauth_token(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    let content_type = req
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let request_origin = request_public_origin(req.headers());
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

    let grant_type = params.get("grant_type").map(String::as_str).unwrap_or("");
    if grant_type == "refresh_token" {
        let Some(raw_refresh) = params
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
        let Ok(claims) = verify_project_jwt(raw_refresh, &state.jwt_secret) else {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant", "error_description": "Invalid refresh_token" })),
                )
                    .into_response(),
            );
        };
        let sub = claims
            .get("sub")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let email = claims
            .get("email")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let user = AuthUserView {
            id: sub,
            aud: "authenticated".to_owned(),
            role: "authenticated".to_owned(),
            email,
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
        let Ok(env) = session_envelope(&user, &state.jwt_secret) else {
            return with_no_store(StatusCode::INTERNAL_SERVER_ERROR.into_response());
        };
        return with_no_store(Json(env).into_response());
    }

    if grant_type != "authorization_code" {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "unsupported_grant_type", "error_description": "Supported grant_types: authorization_code, refresh_token" })),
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

    let Some((_, pending)) = state.pending_oauth_codes.remove(code) else {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_grant", "error_description": "Authorization code is invalid or already consumed" })),
            )
                .into_response(),
        );
    };

    let now = current_unix_secs();
    if now >= pending.expires_at_unix {
        return with_no_store(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_grant", "error_description": "Authorization code has expired" })),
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
                    Json(json!({ "error": "invalid_grant", "error_description": "PKCE code_verifier is required" })),
                )
                    .into_response(),
            );
        };
        if !verify_pkce_challenge(&pending.code_challenge_method, challenge, verifier) {
            return with_no_store(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_grant", "error_description": "PKCE code_verifier failed challenge verification" })),
                )
                    .into_response(),
            );
        }
    }

    let Ok(session) = session_envelope(&pending.user, &state.jwt_secret) else {
        return with_no_store(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    let issuer_base = if pending.issuer_origin.is_empty() {
        request_origin
    } else {
        pending.issuer_origin
    };
    let mut id_claims = json!({
        "iss": format!("{issuer_base}/auth/v1"),
        "sub": pending.user.id,
        "aud": pending.client_id,
        "email": pending.user.email,
        "email_verified": true,
        "role": pending.user.role,
        "iat": now,
        "exp": now + 3600,
    });
    if let Some(nonce) = pending.nonce {
        id_claims["nonce"] = Value::String(nonce);
    }
    let Ok(id_token) = state.oidc_signer.sign_id_token(&id_claims) else {
        return with_no_store(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };

    with_no_store(
        Json(json!({
            "access_token": session["access_token"],
            "token_type": "Bearer",
            "expires_in": 3600,
            "expires_at": now + 3600,
            "refresh_token": session["refresh_token"],
            "id_token": id_token,
            "scope": pending.scope,
            "user": pending.user,
        }))
        .into_response(),
    )
}

async fn oauth_userinfo(State(state): State<Arc<DevAuthState>>, req: Request) -> Response {
    if let Some(up) = state.active_upstream_url() {
        return proxy_auth_to_upstream(&state.http, up, &state.secrets, req).await;
    }
    if req.method() == axum::http::Method::OPTIONS {
        return auth_options().await;
    }
    let Some(token) = extract_bearer(req.headers()) else {
        return with_no_store(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "invalid_token", "error_description": "Missing bearer token" })),
            )
                .into_response(),
        );
    };
    let Ok(claims) = verify_project_jwt(token, &state.jwt_secret) else {
        return with_no_store(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "invalid_token", "error_description": "Invalid bearer token" })),
            )
                .into_response(),
        );
    };
    let sub = claims.get("sub").and_then(Value::as_str).unwrap_or("");
    let email = claims.get("email").and_then(Value::as_str).unwrap_or("");
    with_no_store(
        Json(json!({
            "sub": sub,
            "email": email,
            "email_verified": !email.is_empty(),
            "role": claims.get("role").and_then(Value::as_str).unwrap_or("authenticated"),
            "app_metadata": claims.get("app_metadata").cloned().unwrap_or_else(|| json!({})),
            "user_metadata": claims.get("user_metadata").cloned().unwrap_or_else(|| json!({})),
        }))
        .into_response(),
    )
}

pub fn build_dev_auth_router(state: Arc<DevAuthState>) -> Router {
    Router::new()
        .route(
            "/.well-known/oauth-authorization-server/auth/v1",
            get(oidc_discovery).options(auth_options),
        )
        .route(
            "/auth/v1/.well-known/openid-configuration",
            get(oidc_discovery).options(auth_options),
        )
        .route(
            "/auth/v1/.well-known/jwks.json",
            get(oidc_jwks).options(auth_options),
        )
        .route(
            "/auth/v1/oauth/clients/register",
            post(oauth_register_client).options(auth_options),
        )
        .route(
            "/auth/v1/oauth/authorize",
            get(oauth_authorize)
                .post(oauth_authorize)
                .options(auth_options),
        )
        .route(
            "/auth/v1/oauth/token",
            post(oauth_token).options(auth_options),
        )
        .route(
            "/auth/v1/oauth/userinfo",
            get(oauth_userinfo)
                .post(oauth_userinfo)
                .options(auth_options),
        )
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
    use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};

    fn make_test_auth_state() -> Arc<DevAuthState> {
        let mut cfg = deadpool_postgres::Config::new();
        cfg.host = Some("127.0.0.1".to_owned());
        cfg.port = Some(1);
        cfg.dbname = Some("unused_test_db".to_owned());
        cfg.user = Some("postgres".to_owned());
        let pool = cfg
            .create_pool(
                Some(deadpool_postgres::Runtime::Tokio1),
                tokio_postgres::NoTls,
            )
            .expect("lazy pool creation succeeds");
        let secrets = ProjectSecrets {
            project_ref: "local".to_owned(),
            jwt_secret: "0123456789abcdef0123456789abcdef0123456789abcdef".to_owned(),
            control_token: "ctrl_test_token".to_owned(),
            publishable_key: String::new(),
            secret_key: String::new(),
        };
        let mut state = DevAuthState::new(pool, secrets, None, None, reqwest::Client::new());
        state.test_in_memory_users = true;
        Arc::new(state)
    }

    #[test]
    fn pbkdf2_password_hash_verifies_and_rejects_wrong_password() {
        let h = hash_password("correct-horse-battery-staple").unwrap();
        assert!(verify_password("correct-horse-battery-staple", &h));
        assert!(!verify_password("wrong-password", &h));
    }

    #[tokio::test]
    async fn oidc_pkce_loopback_flow_verifies_s256_challenge_one_time_code_and_es256_jwks() {
        let state = make_test_auth_state();
        let app = build_dev_auth_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        // 1. OIDC Discovery & JWKS
        let disc_resp = client
            .get(format!("{base}/auth/v1/.well-known/openid-configuration"))
            .send()
            .await
            .unwrap();
        assert_eq!(disc_resp.status(), StatusCode::OK);
        let disc_json: Value = disc_resp.json().await.unwrap();
        assert_eq!(disc_json["issuer"], format!("{base}/auth/v1"));
        assert_eq!(
            disc_json["authorization_endpoint"],
            format!("{base}/auth/v1/oauth/authorize")
        );

        let jwks_resp = client
            .get(format!("{base}/auth/v1/.well-known/jwks.json"))
            .send()
            .await
            .unwrap();
        assert_eq!(jwks_resp.status(), StatusCode::OK);
        let jwks_json: Value = jwks_resp.json().await.unwrap();
        let jwk = &jwks_json["keys"][0];
        assert_eq!(jwk["alg"], "ES256");

        // 2. Dynamic client registration
        let reg_resp = client
            .post(format!("{base}/auth/v1/oauth/clients/register"))
            .json(&json!({
                "client_id": "fa-web-smoke-client",
                "client_name": "FA Web Built Smoke",
                "redirect_uris": ["http://127.0.0.1:4173/auth/callback"],
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(reg_resp.status(), StatusCode::CREATED);

        // 3. PKCE S256 Authorization Code Request
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_supacloud_pkce";
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let authz_url = format!(
            "{base}/auth/v1/oauth/authorize?response_type=code&client_id=fa-web-smoke-client&redirect_uri={}&code_challenge={}&code_challenge_method=S256&state=xyz123&nonce=n_456&login_hint=operator%40xigu.test",
            url::form_urlencoded::byte_serialize(b"http://127.0.0.1:4173/auth/callback").collect::<String>(),
            challenge,
        );
        let authz_resp = client.get(&authz_url).send().await.unwrap();
        assert_eq!(authz_resp.status(), StatusCode::FOUND);
        let loc = authz_resp
            .headers()
            .get(axum::http::header::LOCATION)
            .unwrap()
            .to_str()
            .unwrap();
        let loc_url = url::Url::parse(loc).unwrap();
        let qp: HashMap<String, String> = loc_url.query_pairs().into_owned().collect();
        assert_eq!(qp.get("state").map(String::as_str), Some("xyz123"));
        let code = qp.get("code").expect("authorization code present").clone();

        // 4. Token exchange with valid PKCE verifier
        let form_body = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("grant_type", "authorization_code")
            .append_pair("code", &code)
            .append_pair("client_id", "fa-web-smoke-client")
            .append_pair("redirect_uri", "http://127.0.0.1:4173/auth/callback")
            .append_pair("code_verifier", verifier)
            .finish();
        let token_resp = client
            .post(format!("{base}/auth/v1/oauth/token"))
            .header("content-type", "application/x-www-form-urlencoded")
            .body(form_body.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(token_resp.status(), StatusCode::OK);
        let token_json: Value = token_resp.json().await.unwrap();
        let access_token = token_json["access_token"].as_str().unwrap();
        let id_token = token_json["id_token"].as_str().unwrap();

        // Cryptographically verify ES256 id_token against published JWKS coordinates!
        let parts: Vec<&str> = id_token.split('.').collect();
        assert_eq!(parts.len(), 3);
        let x_bytes = URL_SAFE_NO_PAD.decode(jwk["x"].as_str().unwrap()).unwrap();
        let y_bytes = URL_SAFE_NO_PAD.decode(jwk["y"].as_str().unwrap()).unwrap();
        let mut uncompressed = Vec::with_capacity(65);
        uncompressed.push(0x04);
        uncompressed.extend_from_slice(&x_bytes);
        uncompressed.extend_from_slice(&y_bytes);
        let sig_bytes = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        let signing_input = format!("{}.{}", parts[0], parts[1]);
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &uncompressed)
            .verify(signing_input.as_bytes(), &sig_bytes)
            .expect("ES256 id_token verifies against JWKS");
        let id_claims: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
        assert_eq!(id_claims["aud"], "fa-web-smoke-client");
        assert_eq!(id_claims["nonce"], "n_456");
        assert_eq!(id_claims["email"], "operator@xigu.test");

        // 5. Replay of consumed code must fail closed with 400 invalid_grant
        let replay_resp = client
            .post(format!("{base}/auth/v1/oauth/token"))
            .header("content-type", "application/x-www-form-urlencoded")
            .body(form_body)
            .send()
            .await
            .unwrap();
        assert_eq!(replay_resp.status(), StatusCode::BAD_REQUEST);

        // 6. UserInfo endpoint succeeds with minted access_token
        let ui_resp = client
            .get(format!("{base}/auth/v1/oauth/userinfo"))
            .header("authorization", format!("Bearer {access_token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(ui_resp.status(), StatusCode::OK);
        let ui_json: Value = ui_resp.json().await.unwrap();
        assert_eq!(ui_json["email"], "operator@xigu.test");

        srv.abort();
    }
}
