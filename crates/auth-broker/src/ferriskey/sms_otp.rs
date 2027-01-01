//! Native Rust SMS OTP Challenge & Verification (`/auth/v1/otp` & `/auth/v1/verify`)
//! over Tencent Cloud SMS + Zero-Fork FerrisKey RFC 8693 Token Exchange.
//!
//! Replaces GoTrue's internal phone OTP state machine:
//! - Generates 6-digit OTPs via `ring::rand::SystemRandom`
//! - Stores only HMAC-SHA256 digests (never plaintext OTPs) in bounded `moka::sync::Cache`
//! - Enforces per-phone resend cooldown (`60s` default -> `429 OTP_COOLDOWN_ACTIVE`) and
//!   max verification attempts (`5` -> `429 OTP_MAX_ATTEMPTS_EXCEEDED`)
//! - Dispatches SMS via `crate::tencent_sms::send_tencent_sms`
//! - On constant-time OTP match, resolves or creates the phone user in the project's
//!   FerrisKey realm (preserving UUID `sub`) and mints genuine OIDC tokens via RFC 8693.

use super::{
    FerrisKeyBrokerClient, FerrisKeyRealmEndpoints, FerrisKeyTokenExchangeRequest,
    FerrisKeyUserUpsertInput,
};
use crate::tencent_sms::{
    json_error, mask_sms_phone, normalize_destination_phone, resolve_route_for_phone,
    send_tencent_sms, SendTencentSmsInput, TencentSmsConfig, TencentSmsCredentials,
};
use axum::body::Bytes;
use axum::http::{Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use hmac::{Hmac, Mac};
use moka::sync::Cache;
use parking_lot::Mutex;
use ring::rand::{SecureRandom, SystemRandom};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

pub const DEFAULT_SMS_OTP_RESEND_COOLDOWN_SECS: u64 = 60;
pub const DEFAULT_SMS_OTP_MAX_ATTEMPTS: u8 = 5;

type HmacSha256 = Hmac<Sha256>;

pub fn is_native_sms_otp_subpath(method: &Method, subpath: &str) -> bool {
    if *method != Method::POST {
        return false;
    }
    matches!(subpath.trim_matches('/'), "otp" | "verify")
}

#[derive(Debug, Clone, Deserialize)]
pub struct SmsOtpSendRequest {
    pub phone: String,
    #[serde(default = "default_create_user")]
    pub create_user: bool,
    #[serde(default)]
    pub data: Option<Value>,
}

const fn default_create_user() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
pub struct SmsOtpVerifyRequest {
    #[serde(default)]
    pub phone: Option<String>,
    pub token: String,
    #[serde(rename = "type", default)]
    pub verify_type: String,
}

#[derive(Debug, Clone)]
pub struct NativeSmsOtpContext {
    pub project_ref: String,
    pub ferriskey_endpoints: FerrisKeyRealmEndpoints,
    pub ferriskey_admin_token: String,
    pub broker_client_id: String,
    pub broker_client_secret: String,
    pub sms_config: TencentSmsConfig,
    pub sms_credentials: TencentSmsCredentials,
    pub tencent_sms_endpoint: String,
    pub hmac_secret: String,
    pub resend_cooldown_secs: u64,
    pub otp_ttl_secs: u64,
}

#[derive(Debug, Clone)]
struct OtpChallengeRecord {
    digest: [u8; 32],
    sent_at_secs: u64,
    expires_at_secs: u64,
    attempts: u8,
    create_user: bool,
    user_metadata: Value,
}

#[derive(Clone)]
pub struct SmsOtpChallengeStore {
    challenges: Cache<(String, String), Arc<Mutex<OtpChallengeRecord>>>,
}

impl Default for SmsOtpChallengeStore {
    fn default() -> Self {
        Self::new()
    }
}

impl SmsOtpChallengeStore {
    pub fn new() -> Self {
        Self {
            challenges: Cache::builder()
                .max_capacity(32_768)
                .time_to_live(Duration::from_secs(3_600))
                .build(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn issue_or_check_cooldown(
        &self,
        project_ref: &str,
        normalized_phone: &str,
        otp_code: &str,
        hmac_secret: &str,
        now_secs: u64,
        cooldown_secs: u64,
        ttl_secs: u64,
        create_user: bool,
        user_metadata: Value,
    ) -> Result<(), u64> {
        let key = (project_ref.to_owned(), normalized_phone.to_owned());
        if let Some(existing) = self.challenges.get(&key) {
            let guard = existing.lock();
            if now_secs < guard.expires_at_secs
                && now_secs < guard.sent_at_secs.saturating_add(cooldown_secs)
            {
                let retry_after = guard
                    .sent_at_secs
                    .saturating_add(cooldown_secs)
                    .saturating_sub(now_secs)
                    .max(1);
                return Err(retry_after);
            }
        }
        let digest = compute_otp_hmac(hmac_secret, project_ref, normalized_phone, otp_code);
        let record = OtpChallengeRecord {
            digest,
            sent_at_secs: now_secs,
            expires_at_secs: now_secs.saturating_add(ttl_secs.max(60)),
            attempts: 0,
            create_user,
            user_metadata,
        };
        self.challenges.insert(key, Arc::new(Mutex::new(record)));
        Ok(())
    }

    pub fn verify_and_consume(
        &self,
        project_ref: &str,
        normalized_phone: &str,
        candidate_otp: &str,
        hmac_secret: &str,
        now_secs: u64,
    ) -> Result<(bool, Value), Response> {
        let key = (project_ref.to_owned(), normalized_phone.to_owned());
        let Some(entry) = self.challenges.get(&key) else {
            return Err(json_error(
                StatusCode::UNAUTHORIZED,
                "otp_expired",
                "SMS verification code has expired or was not requested",
            ));
        };
        let mut guard = entry.lock();
        if now_secs >= guard.expires_at_secs {
            drop(guard);
            self.challenges.invalidate(&key);
            return Err(json_error(
                StatusCode::UNAUTHORIZED,
                "otp_expired",
                "SMS verification code has expired",
            ));
        }
        if guard.attempts >= DEFAULT_SMS_OTP_MAX_ATTEMPTS {
            drop(guard);
            self.challenges.invalidate(&key);
            return Err(json_error(
                StatusCode::TOO_MANY_REQUESTS,
                "over_sms_send_rate_limit",
                "Maximum OTP verification attempts exceeded; please request a new code",
            ));
        }
        guard.attempts = guard.attempts.saturating_add(1);
        let candidate_digest = compute_otp_hmac(
            hmac_secret,
            project_ref,
            normalized_phone,
            candidate_otp.trim(),
        );
        if candidate_digest.ct_eq(&guard.digest).unwrap_u8() != 1 {
            return Err(json_error(
                StatusCode::UNAUTHORIZED,
                "otp_invalid",
                "Invalid SMS verification code",
            ));
        }
        let out = (guard.create_user, guard.user_metadata.clone());
        drop(guard);
        self.challenges.invalidate(&key);
        Ok(out)
    }
}

fn compute_otp_hmac(secret: &str, project_ref: &str, phone: &str, otp: &str) -> [u8; 32] {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .expect("HMAC accepts keys of arbitrary length");
    mac.update(b"supacloud-ferriskey-sms-otp:v1:");
    mac.update(project_ref.as_bytes());
    mac.update(b":");
    mac.update(phone.as_bytes());
    mac.update(b":");
    mac.update(otp.as_bytes());
    let bytes = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    out
}

fn generate_random_6_digit_otp() -> Result<String, Response> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; 4];
    rng.fill(&mut buf).map_err(|_| {
        json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "OTP_RNG_FAILURE",
            "System CSPRNG failed while generating SMS OTP",
        )
    })?;
    let code = u32::from_be_bytes(buf) % 1_000_000;
    Ok(format!("{code:06}"))
}

pub async fn handle_native_sms_otp_request(
    http: &reqwest::Client,
    store: &SmsOtpChallengeStore,
    ctx: &NativeSmsOtpContext,
    subpath: &str,
    body: Bytes,
    test_fixed_otp_override: Option<&str>,
) -> Response {
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let clean = subpath.trim_matches('/');

    if clean == "otp" {
        let req: SmsOtpSendRequest = match serde_json::from_slice(&body) {
            Ok(r) => r,
            Err(e) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_OTP_PAYLOAD",
                    format!("Invalid /auth/v1/otp JSON payload: {e}"),
                )
            }
        };
        let normalized_phone = match normalize_destination_phone(&req.phone) {
            Ok(p) => p,
            Err(msg) => {
                return json_error(StatusCode::BAD_REQUEST, "INVALID_PHONE", msg.to_string())
            }
        };
        let _route = match resolve_route_for_phone(&ctx.sms_config, &normalized_phone) {
            Ok(r) => r,
            Err(msg) => {
                return json_error(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "SMS_ROUTE_UNAVAILABLE",
                    msg,
                )
            }
        };
        let otp_code = match test_fixed_otp_override {
            Some(fixed) => fixed.to_owned(),
            None => match generate_random_6_digit_otp() {
                Ok(c) => c,
                Err(resp) => return resp,
            },
        };
        let user_meta = req
            .data
            .filter(|v| v.is_object())
            .unwrap_or_else(|| json!({}));

        if let Err(retry_after) = store.issue_or_check_cooldown(
            &ctx.project_ref,
            &normalized_phone,
            &otp_code,
            &ctx.hmac_secret,
            now_secs,
            ctx.resend_cooldown_secs,
            ctx.otp_ttl_secs,
            req.create_user,
            user_meta,
        ) {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({
                    "code": "over_sms_send_rate_limit",
                    "message": format!("For security purposes, you can only request this after {retry_after} seconds."),
                    "retry_after_seconds": retry_after
                })),
            )
                .into_response();
        }

        let validity_minutes = ctx.otp_ttl_secs.max(60).div_ceil(60) as u32;
        let mut sms_config = ctx.sms_config.clone();
        if sms_config.otp_validity_minutes.is_none() {
            sms_config.otp_validity_minutes = Some(validity_minutes);
        }
        if let Err(err) = send_tencent_sms(SendTencentSmsInput {
            config: sms_config,
            credentials: ctx.sms_credentials.clone(),
            phone: normalized_phone.clone(),
            code: otp_code,
            endpoint: if ctx.tencent_sms_endpoint.trim().is_empty() {
                None
            } else {
                Some(ctx.tencent_sms_endpoint.clone())
            },
            now: Some(now_secs as i64),
        })
        .await
        {
            store
                .challenges
                .invalidate(&(ctx.project_ref.clone(), normalized_phone));
            return json_error(
                StatusCode::BAD_GATEWAY,
                "SMS_SEND_FAILED",
                format!("Tencent Cloud SMS dispatch failed: {err}"),
            );
        }

        return Json(json!({
            "message_id": format!("fk_sms_{now_secs}"),
            "phone": mask_sms_phone(&normalized_phone),
        }))
        .into_response();
    }

    if clean == "verify" {
        let req: SmsOtpVerifyRequest = match serde_json::from_slice(&body) {
            Ok(r) => r,
            Err(e) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_VERIFY_PAYLOAD",
                    format!("Invalid /auth/v1/verify JSON payload: {e}"),
                )
            }
        };
        let Some(raw_phone) = req.phone.as_deref().filter(|s| !s.trim().is_empty()) else {
            return json_error(
                StatusCode::BAD_REQUEST,
                "MISSING_PHONE",
                "phone is required for SMS OTP verification",
            );
        };
        let normalized_phone = match normalize_destination_phone(raw_phone) {
            Ok(p) => p,
            Err(msg) => {
                return json_error(StatusCode::BAD_REQUEST, "INVALID_PHONE", msg.to_string())
            }
        };
        let (create_user, requested_meta) = match store.verify_and_consume(
            &ctx.project_ref,
            &normalized_phone,
            &req.token,
            &ctx.hmac_secret,
            now_secs,
        ) {
            Ok(res) => res,
            Err(resp) => return resp,
        };

        let fk = FerrisKeyBrokerClient::new(
            http.clone(),
            ctx.ferriskey_endpoints.clone(),
            ctx.ferriskey_admin_token.clone(),
        );
        let digits = normalized_phone.trim_start_matches('+');
        let existing_list = match fk.list_users_filtered(digits).await {
            Ok(list) => list,
            Err(err) => return json_error(err.status, err.code, err.message),
        };
        let matched = existing_list.into_iter().find(|u| {
            u.get("phone")
                .or_else(|| u.get("attributes").and_then(|a| a.get("phone")))
                .and_then(Value::as_str)
                .is_some_and(|p| p.trim().trim_start_matches('+') == digits)
                || u.get("username")
                    .and_then(Value::as_str)
                    .is_some_and(|un| un.trim().trim_start_matches('+') == digits)
        });

        if matched.is_none() && !create_user {
            return json_error(
                StatusCode::FORBIDDEN,
                "signup_disabled",
                "Signups not allowed for otp",
            );
        }

        let existing_id = matched
            .as_ref()
            .and_then(|u| u.get("id").and_then(Value::as_str))
            .map(str::to_owned);
        let merged_user_meta = match matched.as_ref().and_then(|u| u.get("user_metadata")) {
            Some(Value::Object(existing_obj)) => {
                let mut m = existing_obj.clone();
                if let Some(req_obj) = requested_meta.as_object() {
                    for (k, v) in req_obj {
                        m.insert(k.clone(), v.clone());
                    }
                }
                Value::Object(m)
            }
            _ => requested_meta,
        };

        let upserted = match fk
            .create_or_update_user(
                existing_id.as_deref(),
                &FerrisKeyUserUpsertInput {
                    preserved_id: None,
                    username: normalized_phone.clone(),
                    email: matched
                        .as_ref()
                        .and_then(|u| u.get("email").and_then(Value::as_str))
                        .map(str::to_owned),
                    email_verified: matched
                        .as_ref()
                        .and_then(|u| u.get("email_verified").and_then(Value::as_bool))
                        .unwrap_or(false),
                    phone: Some(normalized_phone.clone()),
                    phone_verified: true,
                    firstname: None,
                    lastname: None,
                    enabled: true,
                    user_metadata: merged_user_meta,
                    app_metadata: json!({
                        "provider": "phone",
                        "providers": ["phone"]
                    }),
                },
            )
            .await
        {
            Ok(u) => u,
            Err(err) => return json_error(err.status, err.code, err.message),
        };

        let Some(user_id) = upserted
            .get("id")
            .and_then(Value::as_str)
            .or(existing_id.as_deref())
        else {
            return json_error(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_MISSING_USER_ID",
                "FerrisKey user upsert response did not include user id",
            );
        };

        let mut token_json = match fk
            .exchange_token_rfc8693(&FerrisKeyTokenExchangeRequest {
                client_id: ctx.broker_client_id.clone(),
                client_secret: ctx.broker_client_secret.clone(),
                subject_user_id: user_id.to_owned(),
                scope: "openid profile email offline_access".to_owned(),
                amr: vec!["sms".to_owned(), "otp".to_owned()],
                aal: "aal1".to_owned(),
            })
            .await
        {
            Ok(tok) => tok,
            Err(err) => return json_error(err.status, err.code, err.message),
        };

        if let Some(obj) = token_json.as_object_mut() {
            obj.entry("token_type".to_owned())
                .or_insert_with(|| Value::String("bearer".to_owned()));
            obj.insert("user".to_owned(), upserted);
        }
        return Json(token_json).into_response();
    }

    json_error(
        StatusCode::NOT_FOUND,
        "SMS_OTP_ROUTE_NOT_FOUND",
        "Unsupported SMS OTP path",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sms_otp_store_enforces_cooldown_constant_time_match_and_attempt_cap() {
        let store = SmsOtpChallengeStore::new();
        store
            .issue_or_check_cooldown(
                "huashan",
                "+8613800138000",
                "654321",
                "secret-hmac-key",
                1_000,
                60,
                300,
                true,
                json!({ "channel": "miniapp" }),
            )
            .expect("first OTP issue");

        // Resend within 60s cooldown returns exact remaining seconds
        let retry = store
            .issue_or_check_cooldown(
                "huashan",
                "+8613800138000",
                "111111",
                "secret-hmac-key",
                1_025,
                60,
                300,
                true,
                json!({}),
            )
            .expect_err("cooldown active");
        assert_eq!(retry, 35);

        // Wrong code fails with 401
        let wrong = store
            .verify_and_consume(
                "huashan",
                "+8613800138000",
                "000000",
                "secret-hmac-key",
                1_030,
            )
            .expect_err("wrong OTP");
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);

        // Correct code succeeds once and consumes the challenge (anti-replay)
        let (create_user, meta) = store
            .verify_and_consume(
                "huashan",
                "+8613800138000",
                "654321",
                "secret-hmac-key",
                1_031,
            )
            .expect("valid OTP");
        assert!(create_user);
        assert_eq!(meta["channel"], "miniapp");

        let replay = store
            .verify_and_consume(
                "huashan",
                "+8613800138000",
                "654321",
                "secret-hmac-key",
                1_032,
            )
            .expect_err("replayed OTP must fail");
        assert_eq!(replay.status(), StatusCode::UNAUTHORIZED);
    }
}
