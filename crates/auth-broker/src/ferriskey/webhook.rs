//! FerrisKey `v0.10.x` Signed Webhook receiver (`x-ferriskey-signature`,
//! `x-ferriskey-timestamp`, `x-ferriskey-delivery-id`) and read-only
//! `supa_<ref>.auth.users` PostgreSQL projection synchronizer.

use axum::http::{HeaderMap, StatusCode};
use hmac::{Hmac, Mac};
use moka::sync::Cache;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use std::time::Duration;
use subtle::ConstantTimeEq;
use uuid::Uuid;

pub const HEADER_FERRISKEY_SIGNATURE: &str = "x-ferriskey-signature";
pub const HEADER_FERRISKEY_TIMESTAMP: &str = "x-ferriskey-timestamp";
pub const HEADER_FERRISKEY_DELIVERY_ID: &str = "x-ferriskey-delivery-id";
pub const DEFAULT_WEBHOOK_CLOCK_TOLERANCE_SECS: i64 = 300;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FerrisKeyWebhookError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

impl FerrisKeyWebhookError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FerrisKeyWebhookEventKind {
    #[serde(rename = "user.created")]
    UserCreated,
    #[serde(rename = "user.updated")]
    UserUpdated,
    #[serde(rename = "user.email_verified")]
    UserEmailVerified,
    #[serde(rename = "user.deleted")]
    UserDeleted,
    #[serde(rename = "user.bulk_deleted")]
    UserBulkDeleted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FerrisKeyWebhookUserPayload {
    pub id: Uuid,
    #[serde(default)]
    pub realm_id: Option<Uuid>,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub firstname: Option<String>,
    #[serde(default)]
    pub lastname: Option<String>,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub email_verified: bool,
    #[serde(default)]
    pub phone: Option<String>,
    #[serde(default)]
    pub phone_verified: bool,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub user_metadata: Option<Value>,
    #[serde(default)]
    pub app_metadata: Option<Value>,
}

const fn default_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FerrisKeyWebhookEnvelope {
    pub event: FerrisKeyWebhookEventKind,
    #[serde(default)]
    pub timestamp: Option<String>,
    #[serde(default)]
    pub resource_id: Option<String>,
    pub data: Value,
    #[serde(skip)]
    pub delivery_id: Option<String>,
}

/// Bounded in-memory idempotency cache keyed by `(project_ref, x-ferriskey-delivery-id)`
/// across upstream webhook retry attempts.
#[derive(Clone)]
pub struct FerrisKeyWebhookDeliveryDeduper {
    seen: Cache<(String, String), ()>,
}

impl Default for FerrisKeyWebhookDeliveryDeduper {
    fn default() -> Self {
        Self::new()
    }
}

impl FerrisKeyWebhookDeliveryDeduper {
    pub fn new() -> Self {
        Self {
            seen: Cache::builder()
                .max_capacity(16_384)
                .time_to_live(Duration::from_secs(3_600))
                .build(),
        }
    }

    /// Returns `true` if this `delivery_id` is new and was recorded; `false` if already processed.
    pub fn record_if_new(&self, project_ref: &str, delivery_id: &str) -> bool {
        let trimmed = delivery_id.trim();
        if trimmed.is_empty() {
            return true;
        }
        let key = (project_ref.to_owned(), trimmed.to_owned());
        if self.seen.contains_key(&key) {
            return false;
        }
        self.seen.insert(key, ());
        true
    }
}

/// Verifies FerrisKey's upstream webhook HMAC-SHA256 contract:
/// - Message signed: `"{x-ferriskey-timestamp}.{raw_request_body}"`
/// - Key: the 64-hex-char webhook secret treated directly as raw UTF-8 text bytes
/// - Header `x-ferriskey-signature`: lowercase hex digest (optional `sha256=` prefix stripped)
pub fn verify_ferriskey_webhook_signature(
    secret_utf8: &str,
    timestamp_header: &str,
    signature_header: &str,
    raw_body: &[u8],
    now_unix_secs: i64,
    tolerance_secs: i64,
) -> Result<(), FerrisKeyWebhookError> {
    let secret = secret_utf8.trim();
    if secret.is_empty() {
        return Err(FerrisKeyWebhookError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "WEBHOOK_SECRET_NOT_CONFIGURED",
            "FerrisKey webhook signing secret is not configured for this project",
        ));
    }
    let ts: i64 = timestamp_header.trim().parse().map_err(|_| {
        FerrisKeyWebhookError::new(
            StatusCode::UNAUTHORIZED,
            "WEBHOOK_INVALID_TIMESTAMP",
            "x-ferriskey-timestamp must be Unix epoch seconds",
        )
    })?;
    let skew = (now_unix_secs - ts).abs();
    if skew > tolerance_secs.max(1) {
        return Err(FerrisKeyWebhookError::new(
            StatusCode::UNAUTHORIZED,
            "WEBHOOK_TIMESTAMP_EXPIRED",
            format!("x-ferriskey-timestamp skew {skew}s exceeds {tolerance_secs}s tolerance"),
        ));
    }

    let sig_hex = signature_header
        .trim()
        .strip_prefix("sha256=")
        .unwrap_or_else(|| signature_header.trim());
    let provided_bytes = hex::decode(sig_hex).map_err(|_| {
        FerrisKeyWebhookError::new(
            StatusCode::UNAUTHORIZED,
            "WEBHOOK_INVALID_SIGNATURE_FORMAT",
            "x-ferriskey-signature must be lowercase hex HMAC-SHA256",
        )
    })?;

    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).map_err(|_| {
        FerrisKeyWebhookError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "WEBHOOK_HMAC_INIT_FAILED",
            "Failed to initialize webhook HMAC verifier",
        )
    })?;
    mac.update(timestamp_header.trim().as_bytes());
    mac.update(b".");
    mac.update(raw_body);
    let expected = mac.finalize().into_bytes();

    if provided_bytes.len() != expected.len()
        || provided_bytes.ct_eq(&expected[..]).unwrap_u8() != 1
    {
        return Err(FerrisKeyWebhookError::new(
            StatusCode::UNAUTHORIZED,
            "WEBHOOK_SIGNATURE_MISMATCH",
            "x-ferriskey-signature verification failed",
        ));
    }
    Ok(())
}

pub fn parse_and_verify_ferriskey_webhook(
    headers: &HeaderMap,
    raw_body: &[u8],
    secret_utf8: &str,
    now_unix_secs: i64,
) -> Result<FerrisKeyWebhookEnvelope, FerrisKeyWebhookError> {
    let ts_hdr = headers
        .get(HEADER_FERRISKEY_TIMESTAMP)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| {
            FerrisKeyWebhookError::new(
                StatusCode::UNAUTHORIZED,
                "WEBHOOK_MISSING_TIMESTAMP",
                "Missing x-ferriskey-timestamp header",
            )
        })?;
    let sig_hdr = headers
        .get(HEADER_FERRISKEY_SIGNATURE)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| {
            FerrisKeyWebhookError::new(
                StatusCode::UNAUTHORIZED,
                "WEBHOOK_MISSING_SIGNATURE",
                "Missing x-ferriskey-signature header",
            )
        })?;
    verify_ferriskey_webhook_signature(
        secret_utf8,
        ts_hdr,
        sig_hdr,
        raw_body,
        now_unix_secs,
        DEFAULT_WEBHOOK_CLOCK_TOLERANCE_SECS,
    )?;

    let mut env: FerrisKeyWebhookEnvelope = serde_json::from_slice(raw_body).map_err(|e| {
        FerrisKeyWebhookError::new(
            StatusCode::BAD_REQUEST,
            "WEBHOOK_INVALID_JSON",
            format!("Invalid FerrisKey webhook JSON envelope: {e}"),
        )
    })?;
    env.delivery_id = headers
        .get(HEADER_FERRISKEY_DELIVERY_ID)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Ok(env)
}

#[derive(Debug, Clone, PartialEq)]
pub enum TenantAuthProjectionPlan {
    UpsertUser {
        user_id: Uuid,
        email: Option<String>,
        email_verified: bool,
        phone: Option<String>,
        phone_verified: bool,
        enabled: bool,
        raw_user_meta_data: Value,
        raw_app_meta_data: Value,
    },
    DeleteUsers {
        user_ids: Vec<Uuid>,
    },
}

pub fn build_projection_sql_plan(
    envelope: &FerrisKeyWebhookEnvelope,
) -> Result<TenantAuthProjectionPlan, FerrisKeyWebhookError> {
    match envelope.event {
        FerrisKeyWebhookEventKind::UserCreated
        | FerrisKeyWebhookEventKind::UserUpdated
        | FerrisKeyWebhookEventKind::UserEmailVerified => {
            let user: FerrisKeyWebhookUserPayload = serde_json::from_value(envelope.data.clone())
                .map_err(|e| {
                FerrisKeyWebhookError::new(
                    StatusCode::BAD_REQUEST,
                    "WEBHOOK_INVALID_USER_DATA",
                    format!("Invalid FerrisKey user webhook payload: {e}"),
                )
            })?;
            let mut raw_user_meta = user
                .user_metadata
                .and_then(|v| v.is_object().then_some(v))
                .unwrap_or_else(|| json!({}));
            if let Some(obj) = raw_user_meta.as_object_mut() {
                if !user.username.trim().is_empty() {
                    obj.entry("preferred_username".to_owned())
                        .or_insert_with(|| Value::String(user.username.trim().to_owned()));
                }
                let full_name = format!(
                    "{} {}",
                    user.firstname.as_deref().unwrap_or("").trim(),
                    user.lastname.as_deref().unwrap_or("").trim()
                )
                .trim()
                .to_owned();
                if !full_name.is_empty() {
                    obj.entry("full_name".to_owned())
                        .or_insert_with(|| Value::String(full_name));
                }
            }
            let raw_app_meta = user
                .app_metadata
                .and_then(|v| v.is_object().then_some(v))
                .unwrap_or_else(|| {
                    json!({
                        "provider": "ferriskey",
                        "providers": ["ferriskey"]
                    })
                });
            let email_verified = user.email_verified
                || envelope.event == FerrisKeyWebhookEventKind::UserEmailVerified;
            Ok(TenantAuthProjectionPlan::UpsertUser {
                user_id: user.id,
                email: user
                    .email
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty()),
                email_verified,
                phone: user
                    .phone
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty()),
                phone_verified: user.phone_verified,
                enabled: user.enabled,
                raw_user_meta_data: raw_user_meta,
                raw_app_meta_data: raw_app_meta,
            })
        }
        FerrisKeyWebhookEventKind::UserDeleted => {
            let id_val = envelope
                .data
                .get("id")
                .and_then(Value::as_str)
                .or_else(|| envelope.data.as_str())
                .ok_or_else(|| {
                    FerrisKeyWebhookError::new(
                        StatusCode::BAD_REQUEST,
                        "WEBHOOK_MISSING_DELETED_USER_ID",
                        "user.deleted payload must include user UUID id",
                    )
                })?;
            let uid = Uuid::parse_str(id_val).map_err(|_| {
                FerrisKeyWebhookError::new(
                    StatusCode::BAD_REQUEST,
                    "WEBHOOK_INVALID_DELETED_USER_ID",
                    "user.deleted id is not a valid UUID",
                )
            })?;
            Ok(TenantAuthProjectionPlan::DeleteUsers {
                user_ids: vec![uid],
            })
        }
        FerrisKeyWebhookEventKind::UserBulkDeleted => {
            let arr = envelope.data.as_array().ok_or_else(|| {
                FerrisKeyWebhookError::new(
                    StatusCode::BAD_REQUEST,
                    "WEBHOOK_INVALID_BULK_DELETED_DATA",
                    "user.bulk_deleted data must be an array of UUID strings",
                )
            })?;
            let mut user_ids = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item
                    .as_str()
                    .or_else(|| item.get("id").and_then(Value::as_str))
                    .ok_or_else(|| {
                        FerrisKeyWebhookError::new(
                            StatusCode::BAD_REQUEST,
                            "WEBHOOK_INVALID_BULK_DELETED_ENTRY",
                            "user.bulk_deleted entry must be a UUID string",
                        )
                    })?;
                let uid = Uuid::parse_str(s).map_err(|_| {
                    FerrisKeyWebhookError::new(
                        StatusCode::BAD_REQUEST,
                        "WEBHOOK_INVALID_BULK_DELETED_UUID",
                        "user.bulk_deleted entry is not a valid UUID",
                    )
                })?;
                user_ids.push(uid);
            }
            Ok(TenantAuthProjectionPlan::DeleteUsers { user_ids })
        }
    }
}

/// Applies the verified webhook projection plan to a tenant `supa_<ref>` PostgreSQL connection,
/// keeping `auth.users` in lockstep for FK constraints, `ON INSERT/UPDATE` business triggers,
/// and `auth.uid()` joins without running GoTrue against the tenant database.
pub async fn apply_webhook_projection_pg(
    pg: &tokio_postgres::Client,
    plan: &TenantAuthProjectionPlan,
) -> Result<u64, String> {
    match plan {
        TenantAuthProjectionPlan::UpsertUser {
            user_id,
            email,
            email_verified,
            phone,
            phone_verified,
            enabled,
            raw_user_meta_data,
            raw_app_meta_data,
        } => {
            let affected = pg
                .execute(
                    "INSERT INTO auth.users (
                        instance_id, id, aud, role, email, email_confirmed_at,
                        phone, phone_confirmed_at, raw_app_meta_data, raw_user_meta_data,
                        banned_until, created_at, updated_at, is_sso_user, is_anonymous
                     ) VALUES (
                        '00000000-0000-0000-0000-000000000000'::uuid,
                        $1, 'authenticated', 'authenticated', $2,
                        CASE WHEN $3 THEN NOW() ELSE NULL END,
                        $4,
                        CASE WHEN $5 THEN NOW() ELSE NULL END,
                        $6::jsonb, $7::jsonb,
                        CASE WHEN $8 THEN NULL ELSE 'infinity'::timestamptz END,
                        NOW(), NOW(), false, false
                     )
                     ON CONFLICT (id) DO UPDATE SET
                        email = COALESCE(EXCLUDED.email, auth.users.email),
                        email_confirmed_at = CASE
                            WHEN $3 THEN COALESCE(auth.users.email_confirmed_at, NOW())
                            ELSE auth.users.email_confirmed_at
                        END,
                        phone = COALESCE(EXCLUDED.phone, auth.users.phone),
                        phone_confirmed_at = CASE
                            WHEN $5 THEN COALESCE(auth.users.phone_confirmed_at, NOW())
                            ELSE auth.users.phone_confirmed_at
                        END,
                        raw_app_meta_data = COALESCE(auth.users.raw_app_meta_data, '{}'::jsonb) || EXCLUDED.raw_app_meta_data,
                        raw_user_meta_data = COALESCE(auth.users.raw_user_meta_data, '{}'::jsonb) || EXCLUDED.raw_user_meta_data,
                        banned_until = EXCLUDED.banned_until,
                        updated_at = NOW()",
                    &[
                        user_id,
                        email,
                        email_verified,
                        phone,
                        phone_verified,
                        raw_app_meta_data,
                        raw_user_meta_data,
                        enabled,
                    ],
                )
                .await
                .map_err(|e| format!("auth.users projection upsert failed: {e}"))?;
            Ok(affected)
        }
        TenantAuthProjectionPlan::DeleteUsers { user_ids } => {
            if user_ids.is_empty() {
                return Ok(0);
            }
            pg.execute("DELETE FROM auth.users WHERE id = ANY($1)", &[user_ids])
                .await
                .map_err(|e| format!("auth.users projection delete failed: {e}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn sign_body(secret: &str, ts: &str, raw_body: &[u8]) -> String {
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(ts.as_bytes());
        mac.update(b".");
        mac.update(raw_body);
        hex::encode(mac.finalize().into_bytes())
    }

    #[test]
    fn verifies_ferriskey_hmac_signature_and_builds_projection_plans() {
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let now = 1_735_600_100_i64;
        let ts = "1735600050";
        let body = serde_json::to_vec(&json!({
            "event": "user.created",
            "timestamp": "2026-12-31T00:00:50Z",
            "resource_id": "22222222-2222-4222-8222-222222222222",
            "data": {
                "id": "550e8400-e29b-41d4-a716-446655440000",
                "username": "alice",
                "firstname": "Alice",
                "lastname": "Zhang",
                "email": "alice@seagoo.cn",
                "email_verified": true,
                "enabled": true
            }
        }))
        .unwrap();
        let sig = sign_body(secret, ts, &body);

        let mut headers = HeaderMap::new();
        headers.insert(HEADER_FERRISKEY_TIMESTAMP, HeaderValue::from_static(ts));
        headers.insert(
            HEADER_FERRISKEY_SIGNATURE,
            HeaderValue::from_str(&sig).unwrap(),
        );
        headers.insert(
            HEADER_FERRISKEY_DELIVERY_ID,
            HeaderValue::from_static("dlv_001"),
        );

        let env = parse_and_verify_ferriskey_webhook(&headers, &body, secret, now)
            .expect("valid webhook");
        assert_eq!(env.delivery_id.as_deref(), Some("dlv_001"));
        let plan = build_projection_sql_plan(&env).expect("upsert plan");
        match plan {
            TenantAuthProjectionPlan::UpsertUser {
                user_id,
                email,
                email_verified,
                raw_user_meta_data,
                ..
            } => {
                assert_eq!(user_id.to_string(), "550e8400-e29b-41d4-a716-446655440000");
                assert_eq!(email.as_deref(), Some("alice@seagoo.cn"));
                assert!(email_verified);
                assert_eq!(raw_user_meta_data["full_name"], "Alice Zhang");
            }
            other => panic!("unexpected plan: {other:?}"),
        }

        // Tampered body or expired timestamp must fail closed
        assert!(
            parse_and_verify_ferriskey_webhook(&headers, b"{}", secret, now).is_err(),
            "tampered payload must fail"
        );
        assert!(
            parse_and_verify_ferriskey_webhook(&headers, &body, secret, now + 900).is_err(),
            "stale timestamp outside 300s window must fail"
        );

        // Bulk delete plan
        let bulk_body = serde_json::to_vec(&json!({
            "event": "user.bulk_deleted",
            "data": [
                "550e8400-e29b-41d4-a716-446655440000",
                "660e8400-e29b-41d4-a716-446655440001"
            ]
        }))
        .unwrap();
        let bulk_sig = sign_body(secret, ts, &bulk_body);
        headers.insert(
            HEADER_FERRISKEY_SIGNATURE,
            HeaderValue::from_str(&bulk_sig).unwrap(),
        );
        let bulk_env =
            parse_and_verify_ferriskey_webhook(&headers, &bulk_body, secret, now).unwrap();
        let bulk_plan = build_projection_sql_plan(&bulk_env).unwrap();
        assert!(matches!(
            bulk_plan,
            TenantAuthProjectionPlan::DeleteUsers { ref user_ids } if user_ids.len() == 2
        ));

        let deduper = FerrisKeyWebhookDeliveryDeduper::new();
        assert!(deduper.record_if_new("seagoo", "dlv_001"));
        assert!(!deduper.record_if_new("seagoo", "dlv_001"));
        assert!(deduper.record_if_new("other_proj", "dlv_001"));
    }
}
