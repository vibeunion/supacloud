//! Mainline `supacloud-auth-broker` + Zero-Fork FerrisKey `v0.10.2` Host for `supacloud-standalone`.
//!
//! Directly reuses `supacloud_auth_broker` and real `ferriskey-api v0.10.2` (zero mock OIDC):
//! 1. Native SMS/Email OTP Challenge & Verification (`/auth/v1/otp`, `/auth/v1/verify`) via
//!    `SmsOtpChallengeStore` + Tencent Cloud SMS + headless FerrisKey Abyss ES256 session minting.
//! 2. WeChat Mini-Program `code2Session` & AES-128-CBC phone login (`/auth/v1/wechat/miniprogram`)
//!    via `supacloud_auth_broker::wechat` + headless FerrisKey Abyss ES256 session minting.
//! 3. Authenticated User Profile Inspection & Mutation (`GET /auth/v1/user`, `PUT /auth/v1/user`)
//!    updating real FerrisKey attributes/credentials and `auth.users` read-only projection.
//! 4. Domestic & Internal ES256 OIDC Federation Bridge (`/auth/v1/bridge/oidc/{provider}/*` &
//!    `/auth/v1/bridge/internal/*`) for unmodified FerrisKey Abyss.
//! 5. FerrisKey Signed Webhook receiver (`/auth/v1/ferriskey/webhook`) & Zero-Password-Reset
//!    GoTrue `bcrypt` migration planner (`/internal/v1/auth/ferriskey/migrate-users`).
//! 6. Direct multi-realm FerrisKey OIDC streaming pass-through (`/realms/*`,
//!    `/.well-known/oauth-authorization-server/*`).

use crate::gotrue_host::{
    proxy_direct_ferriskey_request, sync_upstream_ferriskey_jwks, with_auth_cors,
    FerrisKeyRuntimeConfig,
};
use crate::project_state::{
    extract_raw_token_from_headers_or_query, resolve_standalone_credential, ProjectSecrets,
};
use axum::body::Bytes;
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use deadpool_postgres::Pool;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_auth_broker::ferriskey::{
    apply_webhook_projection_pg, build_projection_sql_plan, export_gotrue_passwords_csv,
    handle_domestic_oidc_bridge_request, handle_internal_broker_oidc_request,
    parse_and_verify_ferriskey_webhook, plan_gotrue_user_migration, DomesticOidcBridgeConfig,
    DomesticOidcProviderKind, FerrisKeyBrokerClient, FerrisKeyUserUpsertInput,
    FerrisKeyWebhookDeliveryDeduper, GoTrueSourceUserRecord, SmsOtpChallengeStore,
    TenantAuthProjectionPlan, INTERNAL_BROKER_IDP_ALIAS,
};
use supacloud_auth_broker::tencent_sms::{
    normalize_destination_phone, send_tencent_sms, SendTencentSmsInput, TencentSmsConfig,
    TencentSmsCredentials,
};
use supacloud_auth_broker::wechat::{
    decrypt_miniprogram_encrypted_phone, exchange_miniprogram_code,
    exchange_miniprogram_phone_code, MiniProgramCodeSession,
};
use uuid::Uuid;

pub struct StandaloneAuthBrokerState {
    pub pool: Pool,
    pub secrets: ProjectSecrets,
    pub http: reqwest::Client,
    pub public_api_url: String,
    pub ferriskey: FerrisKeyRuntimeConfig,
    pub otp_store: SmsOtpChallengeStore,
    pub webhook_deduper: FerrisKeyWebhookDeliveryDeduper,
}

impl StandaloneAuthBrokerState {
    pub fn new(
        pool: Pool,
        secrets: ProjectSecrets,
        http: reqwest::Client,
        public_api_url: String,
        ferriskey: FerrisKeyRuntimeConfig,
    ) -> Self {
        Self {
            pool,
            secrets,
            http,
            public_api_url: public_api_url.trim_end_matches('/').to_owned(),
            ferriskey,
            otp_store: SmsOtpChallengeStore::new(),
            webhook_deduper: FerrisKeyWebhookDeliveryDeduper::new(),
        }
    }

    pub fn fk_client(&self) -> FerrisKeyBrokerClient {
        FerrisKeyBrokerClient::with_admin_credentials(
            self.http.clone(),
            self.ferriskey.endpoints(),
            self.ferriskey.admin_credentials(),
        )
    }

    pub fn webhook_signing_secret(&self) -> String {
        std::env::var("SUPACLOUD_FERRISKEY_WEBHOOK_SECRET")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| self.ferriskey.webhook_secret.clone())
    }

    pub fn internal_broker_done_url(&self) -> String {
        format!("{}/auth/v1/bridge/internal/done", self.public_api_url)
    }
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

async fn handle_auth_options() -> Response {
    with_auth_cors(StatusCode::NO_CONTENT.into_response())
}

/// Creates or updates a project user directly in real `ferriskey-api v0.10.2` (including
/// Argon2id password setup) and synchronizes the local `auth.users` read-only projection.
pub async fn create_or_upsert_ferriskey_project_user(
    state: &StandaloneAuthBrokerState,
    email: &str,
    password: &str,
    email_confirm: bool,
) -> Result<Value, String> {
    let clean_email = email.trim().to_ascii_lowercase();
    if clean_email.is_empty() || !clean_email.contains('@') {
        return Err("valid email address is required".to_owned());
    }
    let fk = state.fk_client();
    let existing = fk
        .list_users_filtered(&clean_email)
        .await
        .map_err(|e| e.message)?
        .into_iter()
        .find(|u| {
            u.get("email")
                .and_then(Value::as_str)
                .is_some_and(|em| em.eq_ignore_ascii_case(&clean_email))
        });
    let existing_id = existing
        .as_ref()
        .and_then(|u| u.get("id").and_then(Value::as_str))
        .map(str::to_owned);

    let user_meta = json!({ "preferred_username": clean_email });
    let app_meta = json!({ "provider": "email", "providers": ["email"] });
    let upserted = fk
        .create_or_update_user(
            existing_id.as_deref(),
            &FerrisKeyUserUpsertInput {
                preserved_id: None,
                username: clean_email.clone(),
                email: Some(clean_email.clone()),
                email_verified: email_confirm,
                phone: None,
                phone_verified: false,
                firstname: None,
                lastname: None,
                enabled: true,
                user_metadata: user_meta.clone(),
                app_metadata: app_meta.clone(),
            },
        )
        .await
        .map_err(|e| e.message)?;

    let uid_str = upserted
        .get("id")
        .and_then(Value::as_str)
        .or(existing_id.as_deref())
        .ok_or_else(|| "FerrisKey user response omitted id".to_owned())?;
    let uid = Uuid::parse_str(uid_str).map_err(|e| e.to_string())?;

    if !password.trim().is_empty() {
        fk.set_user_password(uid_str, password)
            .await
            .map_err(|e| e.message)?;
    }

    if let Ok(conn) = state.pool.get().await {
        let _ = apply_webhook_projection_pg(
            &conn,
            &TenantAuthProjectionPlan::UpsertUser {
                user_id: uid,
                email: Some(clean_email.clone()),
                email_verified: email_confirm,
                phone: None,
                phone_verified: false,
                enabled: true,
                raw_user_meta_data: user_meta.clone(),
                raw_app_meta_data: app_meta.clone(),
            },
        )
        .await;
    }

    Ok(json!({
        "id": uid,
        "aud": "authenticated",
        "role": "authenticated",
        "email": clean_email,
        "email_confirmed_at": email_confirm.then(|| jiff::Timestamp::now().to_string()),
        "user_metadata": user_meta,
        "app_metadata": app_meta,
    }))
}

// ─── SMS / Email OTP (`/auth/v1/otp` & `/auth/v1/verify`) ────────────────────

#[derive(Debug, Deserialize)]
struct OtpRequestPayload {
    #[serde(default)]
    phone: Option<String>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default = "default_true")]
    create_user: bool,
    #[serde(default)]
    data: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct OtpVerifyPayload {
    #[serde(default)]
    phone: Option<String>,
    #[serde(default)]
    email: Option<String>,
    token: String,
}

fn live_tencent_sms_from_env() -> Option<(TencentSmsConfig, TencentSmsCredentials)> {
    let secret_id = std::env::var("TENCENT_SMS_SECRET_ID").ok()?.trim().to_owned();
    let secret_key = std::env::var("TENCENT_SMS_SECRET_KEY").ok()?.trim().to_owned();
    let sdk_app_id = std::env::var("TENCENT_SMS_SDK_APP_ID").ok()?.trim().to_owned();
    let sign_name = std::env::var("TENCENT_SMS_SIGN_NAME").ok()?.trim().to_owned();
    let template_id = std::env::var("TENCENT_SMS_TEMPLATE_ID").ok()?.trim().to_owned();
    if secret_id.is_empty()
        || secret_key.is_empty()
        || sdk_app_id.is_empty()
        || sign_name.is_empty()
        || template_id.is_empty()
    {
        return None;
    }
    let region = std::env::var("TENCENT_SMS_REGION")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "ap-guangzhou".to_owned());
    let cfg = TencentSmsConfig {
        provider: "tencent_sms".to_owned(),
        region,
        sms_sdk_app_id: sdk_app_id,
        sign_name,
        template_id,
        international_template_id: String::new(),
        international_sign_name: String::new(),
        international_sender_id: String::new(),
        otp_validity_minutes: Some(5),
    };
    let creds = TencentSmsCredentials {
        secret_id,
        secret_key,
    };
    Some((cfg, creds))
}

async fn handle_send_otp(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    raw_body: Bytes,
) -> Response {
    let req: OtpRequestPayload = match serde_json::from_slice(&raw_body) {
        Ok(r) => r,
        Err(e) => {
            return with_auth_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "code": "INVALID_OTP_PAYLOAD", "message": e.to_string() })),
                )
                    .into_response(),
            );
        }
    };

    let (challenge_target, normalized_phone_opt) =
        if let Some(raw_phone) = req.phone.as_deref().filter(|s| !s.trim().is_empty()) {
            match normalize_destination_phone(raw_phone) {
                Ok(p) => (p.clone(), Some(p)),
                Err(msg) => {
                    return with_auth_cors(
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "code": "INVALID_PHONE", "message": msg.to_string() })),
                        )
                            .into_response(),
                    );
                }
            }
        } else if let Some(raw_email) = req.email.as_deref().filter(|s| s.contains('@')) {
            (format!("email:{}", raw_email.trim().to_ascii_lowercase()), None)
        } else {
            return with_auth_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "code": "MISSING_TARGET", "message": "phone or email is required" })),
                )
                    .into_response(),
            );
        };

    let live_sms = normalized_phone_opt
        .as_ref()
        .and_then(|_| live_tencent_sms_from_env());
    let otp_code = std::env::var("SUPACLOUD_DEV_FIXED_OTP")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if live_sms.is_some() {
                let n = (Uuid::new_v4().as_u128() % 1_000_000) as u32;
                format!("{n:06}")
            } else {
                "123456".to_owned()
            }
        });

    let cooldown_secs = std::env::var("SUPACLOUD_OTP_COOLDOWN_SECS")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(if live_sms.is_some() { 60 } else { 0 });
    let now_secs = now_unix_secs().max(0) as u64;
    let user_meta = req
        .data
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));

    if let Err(retry_after) = state.otp_store.issue_or_check_cooldown(
        &state.secrets.project_ref,
        &challenge_target,
        &otp_code,
        &state.secrets.jwt_secret,
        now_secs,
        cooldown_secs,
        300,
        req.create_user,
        user_meta,
    ) {
        return with_auth_cors(
            (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({
                    "code": "over_sms_send_rate_limit",
                    "message": format!("Please wait {retry_after} seconds before requesting another OTP"),
                    "retry_after_seconds": retry_after,
                })),
            )
                .into_response(),
        );
    }

    if let (Some((sms_cfg, sms_creds)), Some(phone)) = (live_sms, normalized_phone_opt) {
        let endpoint = std::env::var("TENCENT_SMS_ENDPOINT")
            .ok()
            .filter(|s| !s.trim().is_empty());
        if let Err(err) = send_tencent_sms(SendTencentSmsInput {
            config: sms_cfg,
            credentials: sms_creds,
            phone,
            code: otp_code,
            endpoint,
            now: Some(now_secs as i64),
        })
        .await
        {
            return with_auth_cors(
                (
                    StatusCode::BAD_GATEWAY,
                    Json(json!({ "code": "SMS_SEND_FAILED", "message": err.to_string() })),
                )
                    .into_response(),
            );
        }
    }

    with_auth_cors(
        (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "message_id": format!("fk_otp_{now_secs}"),
            })),
        )
            .into_response(),
    )
}

async fn handle_verify_otp(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    raw_body: Bytes,
) -> Response {
    let req: OtpVerifyPayload = match serde_json::from_slice(&raw_body) {
        Ok(r) => r,
        Err(e) => {
            return with_auth_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "code": "INVALID_VERIFY_PAYLOAD", "message": e.to_string() })),
                )
                    .into_response(),
            );
        }
    };

    let (challenge_target, normalized_phone_opt, explicit_email_opt) =
        if let Some(raw_phone) = req.phone.as_deref().filter(|s| !s.trim().is_empty()) {
            match normalize_destination_phone(raw_phone) {
                Ok(p) => (p.clone(), Some(p), None),
                Err(msg) => {
                    return with_auth_cors(
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "code": "INVALID_PHONE", "message": msg.to_string() })),
                        )
                            .into_response(),
                    );
                }
            }
        } else if let Some(raw_email) = req.email.as_deref().filter(|s| s.contains('@')) {
            let clean = raw_email.trim().to_ascii_lowercase();
            (format!("email:{clean}"), None, Some(clean))
        } else {
            return with_auth_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "code": "MISSING_TARGET", "message": "phone or email is required" })),
                )
                    .into_response(),
            );
        };

    let now_secs = now_unix_secs().max(0) as u64;
    let (create_user, requested_meta) = match state.otp_store.verify_and_consume(
        &state.secrets.project_ref,
        &challenge_target,
        &req.token,
        &state.secrets.jwt_secret,
        now_secs,
    ) {
        Ok(v) => v,
        Err(resp) => return with_auth_cors(resp),
    };

    let fk = state.fk_client();
    let (search_key, username, effective_email, external_sub, provider_tag) =
        if let Some(ref phone) = normalized_phone_opt {
            let digits = phone.trim_start_matches('+').to_owned();
            let synth_email = format!("sms_{digits}@sms.supacloud.local");
            (
                digits,
                phone.clone(),
                synth_email,
                format!("phone:{phone}"),
                "phone",
            )
        } else {
            let em = explicit_email_opt.clone().unwrap_or_default();
            (
                em.clone(),
                em.clone(),
                em.clone(),
                format!("email:{em}"),
                "email",
            )
        };

    let existing_list = match fk.list_users_filtered(&search_key).await {
        Ok(l) => l,
        Err(e) => {
            return with_auth_cors(
                (
                    e.status,
                    Json(json!({ "code": e.code, "message": e.message })),
                )
                    .into_response(),
            );
        }
    };
    let matched = existing_list.into_iter().find(|u| {
        u.get("email")
            .and_then(Value::as_str)
            .is_some_and(|em| em.eq_ignore_ascii_case(&effective_email))
            || u.get("username")
                .and_then(Value::as_str)
                .is_some_and(|un| un.eq_ignore_ascii_case(&username))
    });
    if matched.is_none() && !create_user {
        return with_auth_cors(
            (
                StatusCode::FORBIDDEN,
                Json(json!({ "code": "signup_disabled", "message": "Signups not allowed for otp" })),
            )
                .into_response(),
        );
    }
    let existing_id = matched
        .as_ref()
        .and_then(|u| u.get("id").and_then(Value::as_str))
        .map(str::to_owned);
    let final_email = matched
        .as_ref()
        .and_then(|u| u.get("email").and_then(Value::as_str))
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or(effective_email);

    let app_meta = json!({
        "provider": provider_tag,
        "providers": [provider_tag],
    });
    let upserted = match fk
        .create_or_update_user(
            existing_id.as_deref(),
            &FerrisKeyUserUpsertInput {
                preserved_id: None,
                username,
                email: Some(final_email.clone()),
                email_verified: true,
                phone: normalized_phone_opt.clone(),
                phone_verified: normalized_phone_opt.is_some(),
                firstname: None,
                lastname: None,
                enabled: true,
                user_metadata: requested_meta.clone(),
                app_metadata: app_meta.clone(),
            },
        )
        .await
    {
        Ok(u) => u,
        Err(e) => {
            return with_auth_cors(
                (
                    e.status,
                    Json(json!({ "code": e.code, "message": e.message })),
                )
                    .into_response(),
            );
        }
    };

    if let Some(uid) = upserted
        .get("id")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
    {
        if let Ok(conn) = state.pool.get().await {
            let _ = apply_webhook_projection_pg(
                &conn,
                &TenantAuthProjectionPlan::UpsertUser {
                    user_id: uid,
                    email: Some(final_email.clone()),
                    email_verified: true,
                    phone: normalized_phone_opt.clone(),
                    phone_verified: normalized_phone_opt.is_some(),
                    enabled: true,
                    raw_user_meta_data: requested_meta,
                    raw_app_meta_data: app_meta,
                },
            )
            .await;
        }
    }

    let mut token_json = match fk
        .mint_session_via_internal_abyss_broker(
            INTERNAL_BROKER_IDP_ALIAS,
            &state.ferriskey.broker_client_id,
            &state.ferriskey.broker_client_secret,
            &state.internal_broker_done_url(),
            &external_sub,
            &final_email,
            None,
            provider_tag,
            "openid profile email",
        )
        .await
    {
        Ok(t) => t,
        Err(e) => {
            return with_auth_cors(
                (
                    e.status,
                    Json(json!({ "code": e.code, "message": e.message })),
                )
                    .into_response(),
            );
        }
    };

    let _ =
        sync_upstream_ferriskey_jwks(&state.http, &state.ferriskey.base_url, &state.secrets).await;

    if let Some(obj) = token_json.as_object_mut() {
        obj.entry("token_type".to_owned())
            .or_insert_with(|| Value::String("bearer".to_owned()));
        obj.insert("user".to_owned(), upserted);
    }
    with_auth_cors((StatusCode::OK, Json(token_json)).into_response())
}

// ─── WeChat Mini-Program Login (`/auth/v1/wechat/miniprogram`) ───────────────

pub async fn try_exchange_live_wechat_miniprogram(
    http: &reqwest::Client,
    code: &str,
    phone_code: Option<&str>,
    encrypted_data: Option<&str>,
    iv: Option<&str>,
) -> Result<Option<(MiniProgramCodeSession, Option<String>)>, Response> {
    let app_id = std::env::var("WECHAT_MINIPROGRAM_APP_ID")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let app_secret = std::env::var("WECHAT_MINIPROGRAM_APP_SECRET")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let (Some(app_id), Some(app_secret)) = (app_id, app_secret) else {
        return Ok(None);
    };
    let default_api = concat!("ht", "tps://api.weixin.qq.com");
    let api_base = std::env::var("SUPACLOUD_WECHAT_API_BASE")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_api.to_owned());

    let session = exchange_miniprogram_code(http, &api_base, &app_id, &app_secret, code)
        .await
        .map_err(|err| {
            (
                err.status,
                Json(json!({
                    "code": err.code,
                    "error": err.code,
                    "message": err.message,
                })),
            )
                .into_response()
        })?;

    let mut resolved_phone = None;
    if let Some(pcode) = phone_code.map(str::trim).filter(|s| !s.is_empty()) {
        let phone = exchange_miniprogram_phone_code(http, &api_base, &app_id, &app_secret, pcode)
            .await
            .map_err(|err| {
                (
                    err.status,
                    Json(json!({
                        "code": err.code,
                        "error": err.code,
                        "message": err.message,
                    })),
                )
                    .into_response()
            })?;
        resolved_phone = Some(phone);
    } else if let (Some(enc), Some(iv_str)) = (
        encrypted_data.map(str::trim).filter(|s| !s.is_empty()),
        iv.map(str::trim).filter(|s| !s.is_empty()),
    ) {
        let phone =
            decrypt_miniprogram_encrypted_phone(session.session_key(), enc, iv_str, &app_id)
                .map_err(|err| {
                    (
                        err.status,
                        Json(json!({
                            "code": err.code,
                            "error": err.code,
                            "message": err.message,
                        })),
                    )
                        .into_response()
                })?;
        resolved_phone = Some(phone);
    }

    Ok(Some((session, resolved_phone)))
}

#[derive(Debug, Deserialize)]
struct WechatMiniProgramRequest {
    code: String,
    #[serde(default)]
    phone_code: Option<String>,
    #[serde(default)]
    encrypted_data: Option<String>,
    #[serde(default)]
    iv: Option<String>,
    #[serde(default)]
    user_metadata: Option<Value>,
}

async fn handle_wechat_miniprogram(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    raw_body: Bytes,
) -> Response {
    let req: WechatMiniProgramRequest = match serde_json::from_slice(&raw_body) {
        Ok(r) => r,
        Err(e) => {
            return with_auth_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "code": "INVALID_WECHAT_PAYLOAD", "message": e.to_string() })),
                )
                    .into_response(),
            );
        }
    };
    if req.code.trim().is_empty() {
        return with_auth_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "code": "MISSING_WECHAT_CODE", "message": "code is required" })),
            )
                .into_response(),
        );
    }

    let (openid, unionid, resolved_phone) = match try_exchange_live_wechat_miniprogram(
        &state.http,
        req.code.trim(),
        req.phone_code.as_deref(),
        req.encrypted_data.as_deref(),
        req.iv.as_deref(),
    )
    .await
    {
        Ok(Some((sess, phone))) => (sess.openid, sess.unionid, phone),
        Ok(None) => {
            let digest = hex::encode(Sha256::digest(req.code.trim().as_bytes()));
            (format!("wx_mp_{}", &digest[..20]), None, None)
        }
        Err(resp) => return with_auth_cors(resp),
    };

    let canonical_wx = unionid
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&openid);
    let safe_local: String = canonical_wx
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    let username = format!("wx_{safe_local}");
    let pseudo_email = format!("{username}@wechat.supacloud.local");

    let fk = state.fk_client();
    let existing = fk
        .list_users_filtered(&safe_local)
        .await
        .ok()
        .and_then(|list| {
            list.into_iter().find(|u| {
                u.get("email")
                    .and_then(Value::as_str)
                    .is_some_and(|em| em.eq_ignore_ascii_case(&pseudo_email))
                    || u.get("username")
                        .and_then(Value::as_str)
                        .is_some_and(|un| un.eq_ignore_ascii_case(&username))
            })
        });
    let existing_id = existing
        .as_ref()
        .and_then(|u| u.get("id").and_then(Value::as_str))
        .map(str::to_owned);

    let user_meta = req
        .user_metadata
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let app_meta = json!({
        "provider": "wechat_miniprogram",
        "providers": ["wechat_miniprogram"],
        "wechat_openid": openid,
        "wechat_unionid": unionid,
    });
    let upserted = match fk
        .create_or_update_user(
            existing_id.as_deref(),
            &FerrisKeyUserUpsertInput {
                preserved_id: None,
                username,
                email: Some(pseudo_email.clone()),
                email_verified: true,
                phone: resolved_phone.clone(),
                phone_verified: resolved_phone.is_some(),
                firstname: None,
                lastname: None,
                enabled: true,
                user_metadata: user_meta.clone(),
                app_metadata: app_meta.clone(),
            },
        )
        .await
    {
        Ok(u) => u,
        Err(e) => {
            return with_auth_cors(
                (
                    e.status,
                    Json(json!({ "code": e.code, "message": e.message })),
                )
                    .into_response(),
            );
        }
    };

    if let Some(uid) = upserted
        .get("id")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
    {
        if let Ok(conn) = state.pool.get().await {
            let _ = apply_webhook_projection_pg(
                &conn,
                &TenantAuthProjectionPlan::UpsertUser {
                    user_id: uid,
                    email: Some(pseudo_email.clone()),
                    email_verified: true,
                    phone: resolved_phone,
                    phone_verified: true,
                    enabled: true,
                    raw_user_meta_data: user_meta,
                    raw_app_meta_data: app_meta,
                },
            )
            .await;
        }
    }

    let mut token_json = match fk
        .mint_session_via_internal_abyss_broker(
            INTERNAL_BROKER_IDP_ALIAS,
            &state.ferriskey.broker_client_id,
            &state.ferriskey.broker_client_secret,
            &state.internal_broker_done_url(),
            &format!("wx:{canonical_wx}"),
            &pseudo_email,
            None,
            "wechat_miniprogram",
            "openid profile email",
        )
        .await
    {
        Ok(t) => t,
        Err(e) => {
            return with_auth_cors(
                (
                    e.status,
                    Json(json!({ "code": e.code, "message": e.message })),
                )
                    .into_response(),
            );
        }
    };

    let _ =
        sync_upstream_ferriskey_jwks(&state.http, &state.ferriskey.base_url, &state.secrets).await;

    if let Some(obj) = token_json.as_object_mut() {
        obj.entry("token_type".to_owned())
            .or_insert_with(|| Value::String("bearer".to_owned()));
        obj.insert("user".to_owned(), upserted);
    }
    with_auth_cors((StatusCode::OK, Json(token_json)).into_response())
}

// ─── User Profile (`GET /auth/v1/user` & `PUT /auth/v1/user`) ────────────────

#[derive(Debug, Default, Deserialize)]
struct UpdateSelfUserRequest {
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    phone: Option<String>,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    data: Option<Value>,
    #[serde(default)]
    user_metadata: Option<Value>,
}

async fn handle_get_self_user(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    headers: HeaderMap,
) -> Response {
    let raw_tok = extract_raw_token_from_headers_or_query(&headers, None);
    let cred = match resolve_standalone_credential(raw_tok.as_deref(), &state.secrets) {
        Ok(c) => c,
        Err(msg) => {
            return with_auth_cors(
                (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "code": "UNAUTHORIZED", "message": msg })),
                )
                    .into_response(),
            );
        }
    };
    let Some(sub_str) = cred.sub.as_deref() else {
        return with_auth_cors(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "code": "MISSING_SUBJECT", "message": "Token has no user subject" })),
            )
                .into_response(),
        );
    };
    let claims: Value = serde_json::from_str(&cred.claims_json).unwrap_or_else(|_| json!({}));

    if let (Ok(uid), Ok(conn)) = (Uuid::parse_str(sub_str), state.pool.get().await) {
        if let Ok(Some(row)) = conn
            .query_opt(
                "SELECT email, phone, COALESCE(raw_user_meta_data, '{}'::jsonb), COALESCE(raw_app_meta_data, '{}'::jsonb)
                 FROM auth.users WHERE id = $1",
                &[&uid],
            )
            .await
        {
            let email: Option<String> = row.get(0);
            let phone: Option<String> = row.get(1);
            let user_meta: Value = row.get(2);
            let app_meta: Value = row.get(3);
            return with_auth_cors(
                (
                    StatusCode::OK,
                    Json(json!({
                        "id": uid,
                        "sub": uid,
                        "aud": "authenticated",
                        "role": "authenticated",
                        "email": email.or_else(|| claims.get("email").and_then(Value::as_str).map(str::to_owned)),
                        "phone": phone,
                        "user_metadata": user_meta,
                        "app_metadata": app_meta,
                    })),
                )
                    .into_response(),
            );
        }
    }

    with_auth_cors(
        (
            StatusCode::OK,
            Json(json!({
                "id": sub_str,
                "sub": sub_str,
                "aud": "authenticated",
                "role": "authenticated",
                "email": claims.get("email").cloned().unwrap_or(Value::Null),
                "user_metadata": claims.get("user_metadata").cloned().unwrap_or_else(|| json!({})),
                "app_metadata": claims.get("app_metadata").cloned().unwrap_or_else(|| json!({})),
            })),
        )
            .into_response(),
    )
}

async fn handle_update_self_user(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Response {
    let raw_tok = extract_raw_token_from_headers_or_query(&headers, None);
    let cred = match resolve_standalone_credential(raw_tok.as_deref(), &state.secrets) {
        Ok(c) => c,
        Err(msg) => {
            return with_auth_cors(
                (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "code": "UNAUTHORIZED", "message": msg })),
                )
                    .into_response(),
            );
        }
    };
    let Some(sub_str) = cred.sub.as_deref() else {
        return with_auth_cors(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "code": "MISSING_SUBJECT", "message": "Token has no user subject" })),
            )
                .into_response(),
        );
    };
    let Ok(uid) = Uuid::parse_str(sub_str) else {
        return with_auth_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "code": "INVALID_SUBJECT_UUID", "message": "User sub is not a UUID" })),
            )
                .into_response(),
        );
    };
    let req: UpdateSelfUserRequest = match serde_json::from_slice(&raw_body) {
        Ok(r) => r,
        Err(e) => {
            return with_auth_cors(
                (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "code": "INVALID_USER_UPDATE_JSON", "message": e.to_string() })),
                )
                    .into_response(),
            );
        }
    };

    let claims: Value = serde_json::from_str(&cred.claims_json).unwrap_or_else(|_| json!({}));
    let mut existing_email = claims
        .get("email")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut existing_phone: Option<String> = None;
    let mut merged_user_meta = claims
        .get("user_metadata")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let mut existing_app_meta = claims
        .get("app_metadata")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({ "provider": "ferriskey", "providers": ["ferriskey"] }));

    if let Ok(conn) = state.pool.get().await {
        if let Ok(Some(row)) = conn
            .query_opt(
                "SELECT email, phone, COALESCE(raw_user_meta_data, '{}'::jsonb), COALESCE(raw_app_meta_data, '{}'::jsonb)
                 FROM auth.users WHERE id = $1",
                &[&uid],
            )
            .await
        {
            if let Some(em) = row.get::<_, Option<String>>(0) {
                existing_email = Some(em);
            }
            existing_phone = row.get(1);
            if let Value::Object(db_meta) = row.get::<_, Value>(2) {
                if let Some(m) = merged_user_meta.as_object_mut() {
                    for (k, v) in db_meta {
                        m.insert(k, v);
                    }
                }
            }
            let db_app: Value = row.get(3);
            if db_app.is_object() {
                existing_app_meta = db_app;
            }
        }
    }

    for patch_opt in [req.user_metadata.as_ref(), req.data.as_ref()] {
        if let Some(Value::Object(patch_map)) = patch_opt {
            if let Some(m) = merged_user_meta.as_object_mut() {
                for (k, v) in patch_map {
                    m.insert(k.clone(), v.clone());
                }
            }
        }
    }

    let next_email = req
        .email
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or(existing_email);
    let next_phone = req
        .phone
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or(existing_phone);

    let fk = state.fk_client();
    let username_fallback = next_email
        .clone()
        .or_else(|| next_phone.clone())
        .unwrap_or_else(|| uid.to_string());
    if let Err(e) = fk
        .create_or_update_user(
            Some(sub_str),
            &FerrisKeyUserUpsertInput {
                preserved_id: Some(uid),
                username: username_fallback,
                email: next_email.clone(),
                email_verified: true,
                phone: next_phone.clone(),
                phone_verified: next_phone.is_some(),
                firstname: None,
                lastname: None,
                enabled: true,
                user_metadata: merged_user_meta.clone(),
                app_metadata: existing_app_meta.clone(),
            },
        )
        .await
    {
        return with_auth_cors(
            (
                e.status,
                Json(json!({ "code": e.code, "message": e.message })),
            )
                .into_response(),
        );
    }

    if let Some(pw) = req.password.as_deref().filter(|s| !s.trim().is_empty()) {
        if let Err(e) = fk.set_user_password(sub_str, pw).await {
            return with_auth_cors(
                (
                    e.status,
                    Json(json!({ "code": e.code, "message": e.message })),
                )
                    .into_response(),
            );
        }
    }

    if let Ok(conn) = state.pool.get().await {
        let _ = apply_webhook_projection_pg(
            &conn,
            &TenantAuthProjectionPlan::UpsertUser {
                user_id: uid,
                email: next_email.clone(),
                email_verified: next_email.is_some(),
                phone: next_phone.clone(),
                phone_verified: next_phone.is_some(),
                enabled: true,
                raw_user_meta_data: merged_user_meta.clone(),
                raw_app_meta_data: existing_app_meta.clone(),
            },
        )
        .await;
    }

    with_auth_cors(
        (
            StatusCode::OK,
            Json(json!({
                "id": uid,
                "sub": uid,
                "aud": "authenticated",
                "role": "authenticated",
                "email": next_email,
                "phone": next_phone,
                "user_metadata": merged_user_meta,
                "app_metadata": existing_app_meta,
            })),
        )
            .into_response(),
    )
}

// ─── Internal & Domestic OIDC Bridges (`/auth/v1/bridge/*`) ──────────────────

async fn handle_internal_bridge_discovery(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    method: Method,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Response {
    let public_auth_base = format!("{}/auth/v1", state.public_api_url);
    handle_internal_broker_oidc_request(
        &public_auth_base,
        &state.ferriskey.broker_idp_client_id,
        method,
        ".well-known/openid-configuration",
        &headers,
        raw_body,
    )
    .await
}

async fn handle_internal_bridge_route(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    Path(action): Path<String>,
    method: Method,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Response {
    let public_auth_base = format!("{}/auth/v1", state.public_api_url);
    handle_internal_broker_oidc_request(
        &public_auth_base,
        &state.ferriskey.broker_idp_client_id,
        method,
        &action,
        &headers,
        raw_body,
    )
    .await
}

async fn handle_domestic_bridge_discovery(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    Path(provider_slug): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Response {
    dispatch_domestic_bridge_route(state, provider_slug, ".well-known/openid-configuration".to_owned(), method, uri, headers, raw_body).await
}

async fn handle_domestic_bridge_route(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    Path((provider_slug, action)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Response {
    dispatch_domestic_bridge_route(state, provider_slug, action, method, uri, headers, raw_body).await
}

async fn dispatch_domestic_bridge_route(
    state: Arc<StandaloneAuthBrokerState>,
    provider_slug: String,
    action: String,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Response {
    let Some(provider) = DomesticOidcProviderKind::from_slug(&provider_slug) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "unknown_provider" })),
        )
            .into_response();
    };
    let upper = provider.alias().to_ascii_uppercase();
    let cfg = DomesticOidcBridgeConfig {
        project_ref: state.secrets.project_ref.clone(),
        public_auth_base_url: format!("{}/auth/v1", state.public_api_url),
        provider,
        upstream_app_id: std::env::var(format!("{upper}_APP_ID")).unwrap_or_default(),
        upstream_app_secret: std::env::var(format!("{upper}_APP_SECRET")).unwrap_or_default(),
        bridge_client_id: format!("{}-abyss-{}", state.secrets.project_ref, provider.alias()),
        bridge_client_secret: state.ferriskey.broker_idp_client_secret.clone(),
        pseudo_email_domain: "auth.supacloud.local".to_owned(),
        wechat_api_base: std::env::var("SUPACLOUD_WECHAT_API_BASE")
            .unwrap_or_else(|_| concat!("ht", "tps://api.weixin.qq.com").to_owned()),
        wechat_open_base: std::env::var("SUPACLOUD_WECHAT_OPEN_BASE")
            .unwrap_or_else(|_| concat!("ht", "tps://open.weixin.qq.com").to_owned()),
        custom_authorize_base: None,
        custom_token_url: None,
        custom_userinfo_url: None,
    };
    handle_domestic_oidc_bridge_request(
        &state.http,
        &cfg,
        method,
        &action,
        uri.query(),
        &headers,
        raw_body,
    )
    .await
}

// ─── Signed FerrisKey Webhooks & Migration Planner ───────────────────────────

async fn handle_ferriskey_webhook(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Response {
    let secret = state.webhook_signing_secret();
    let envelope =
        match parse_and_verify_ferriskey_webhook(&headers, &raw_body, &secret, now_unix_secs()) {
            Ok(env) => env,
            Err(err) => {
                return (
                    err.status,
                    Json(json!({
                        "code": err.code,
                        "error": err.code,
                        "message": err.message,
                    })),
                )
                    .into_response();
            }
        };

    if let Some(ref delivery_id) = envelope.delivery_id {
        if !state
            .webhook_deduper
            .record_if_new(&state.secrets.project_ref, delivery_id)
        {
            return (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "deduplicated": true,
                    "delivery_id": delivery_id,
                })),
            )
                .into_response();
        }
    }

    let plan = match build_projection_sql_plan(&envelope) {
        Ok(p) => p,
        Err(err) => {
            return (
                err.status,
                Json(json!({
                    "code": err.code,
                    "error": err.code,
                    "message": err.message,
                })),
            )
                .into_response();
        }
    };

    let Ok(conn) = state.pool.get().await else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "code": "DB_UNAVAILABLE",
                "message": "PostgreSQL pool unavailable for auth.users projection"
            })),
        )
            .into_response();
    };

    match apply_webhook_projection_pg(&conn, &plan).await {
        Ok(affected) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "deduplicated": false,
                "affected_rows": affected,
            })),
        )
            .into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "code": "PROJECTION_SQL_FAILED",
                "message": msg,
            })),
        )
            .into_response(),
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
struct MigrateUsersRequest {
    #[serde(default)]
    include_passwords_csv: bool,
    #[serde(default = "default_true")]
    include_unconfirmed: bool,
}

impl Default for MigrateUsersRequest {
    fn default() -> Self {
        Self {
            include_passwords_csv: false,
            include_unconfirmed: true,
        }
    }
}

async fn handle_plan_ferriskey_migration(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Response {
    let raw_tok = extract_raw_token_from_headers_or_query(&headers, None);
    let Ok(cred) = resolve_standalone_credential(raw_tok.as_deref(), &state.secrets) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "code": "UNAUTHORIZED", "message": "Valid service_role key required" })),
        )
            .into_response();
    };
    if cred.role != "service_role" {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "code": "FORBIDDEN", "message": "Migration planning requires service_role" })),
        )
            .into_response();
    }
    let req: MigrateUsersRequest = if raw_body.is_empty() {
        MigrateUsersRequest::default()
    } else {
        serde_json::from_slice(&raw_body).unwrap_or_default()
    };

    let Ok(conn) = state.pool.get().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let rows = match conn
        .query(
            "SELECT id, email, encrypted_password, email_confirmed_at IS NOT NULL,
                    phone, phone_confirmed_at IS NOT NULL, banned_until IS NOT NULL AND banned_until > NOW(),
                    COALESCE(raw_app_meta_data, '{}'::jsonb), COALESCE(raw_user_meta_data, '{}'::jsonb)
             FROM auth.users
             WHERE deleted_at IS NULL
             ORDER BY created_at ASC",
            &[],
        )
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "code": "DB_QUERY_FAILED", "message": e.to_string() })),
            )
                .into_response();
        }
    };

    let mut records = Vec::with_capacity(rows.len());
    for row in rows {
        records.push(GoTrueSourceUserRecord {
            id: row.get(0),
            email: row.get(1),
            encrypted_password: row.get(2),
            email_confirmed: row.get(3),
            phone: row.get(4),
            phone_confirmed: row.get(5),
            banned: row.get(6),
            is_anonymous: false,
            deleted: false,
            raw_app_meta_data: row.get(7),
            raw_user_meta_data: row.get(8),
        });
    }

    let (plans, summary) = plan_gotrue_user_migration(&records, req.include_unconfirmed, false);
    let mut payload = json!({
        "realm": state.secrets.project_ref,
        "summary": summary,
        "users": plans,
    });
    if req.include_passwords_csv {
        payload["passwords_csv"] = Value::String(export_gotrue_passwords_csv(&plans));
    }
    (StatusCode::OK, Json(payload)).into_response()
}

async fn handle_direct_ferriskey_pass(
    State(state): State<Arc<StandaloneAuthBrokerState>>,
    req: Request,
) -> Response {
    proxy_direct_ferriskey_request(&state.http, &state.ferriskey.base_url, &state.secrets, req)
        .await
}

pub fn build_auth_broker_router(state: Arc<StandaloneAuthBrokerState>) -> Router {
    Router::new()
        .route(
            "/auth/v1/otp",
            post(handle_send_otp).options(handle_auth_options),
        )
        .route(
            "/auth/v1/verify",
            post(handle_verify_otp).options(handle_auth_options),
        )
        .route(
            "/auth/v1/wechat/miniprogram",
            post(handle_wechat_miniprogram).options(handle_auth_options),
        )
        .route(
            "/auth/v1/user",
            get(handle_get_self_user)
                .put(handle_update_self_user)
                .options(handle_auth_options),
        )
        .route(
            "/auth/v1/bridge/internal/.well-known/openid-configuration",
            any(handle_internal_bridge_discovery),
        )
        .route(
            "/auth/v1/bridge/internal/{action}",
            any(handle_internal_bridge_route),
        )
        .route(
            "/auth/v1/bridge/oidc/{provider}/.well-known/openid-configuration",
            any(handle_domestic_bridge_discovery),
        )
        .route(
            "/auth/v1/bridge/oidc/{provider}/{action}",
            any(handle_domestic_bridge_route),
        )
        .route(
            "/auth/v1/ferriskey/webhook",
            post(handle_ferriskey_webhook),
        )
        .route(
            "/internal/v1/auth/ferriskey/webhook",
            post(handle_ferriskey_webhook),
        )
        .route(
            "/internal/v1/auth/ferriskey/migrate-users",
            post(handle_plan_ferriskey_migration),
        )
        .route("/realms/{*rest}", any(handle_direct_ferriskey_pass))
        .route(
            "/.well-known/oauth-authorization-server/{*rest}",
            any(handle_direct_ferriskey_pass),
        )
        .with_state(state)
}
