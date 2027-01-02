//! Tencent Cloud SMS OTP provider, configuration persistence, test dispatch,
//! and GoTrue Standard Webhooks `send_sms_hook` runtime receiver.
//!
//! Supports domestic (`+86`) and international/HK/Macau/Taiwan templates with
//! automatic routing, Korean `+82` leading-zero normalization, TC3-HMAC-SHA256
//! signing, Standard Webhooks v1 verification, and replay protection.

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use hmac::{Hmac, Mac};
use regex::Regex;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::future::Future;
use std::sync::Arc;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;
use supacloud_meta_db::crypto::{
    decrypt_secret_with_context_if_needed, encrypt_secret_with_context_if_needed, EnvelopeContext,
};
use supacloud_meta_db::MetaDbPool;

pub const TENCENT_SMS_ENDPOINT: &str = "https://sms.tencentcloudapi.com/";
pub const TENCENT_SMS_SERVICE: &str = "sms";
pub const TENCENT_SMS_ACTION: &str = "SendSms";
pub const TENCENT_SMS_VERSION: &str = "2021-01-11";
pub const TENCENT_SMS_ENDPOINT_ENV: &str = "SUPACLOUD_TENCENT_SMS_ENDPOINT";
const TENCENT_SMS_TIMEOUT_SECONDS: u64 = 5;
const DEFAULT_REGION: &str = "ap-guangzhou";
const MAX_HOOK_BODY_BYTES: usize = 512 * 1024;
const MAX_TIMESTAMP_SKEW_SECONDS: i64 = 300;
const OTP_VALIDITY_MINUTES_MIN: u32 = 1;
const OTP_VALIDITY_MINUTES_MAX: u32 = 60;
pub const DEFAULT_OTP_VALIDITY_MINUTES: u32 = 5;
const SMS_PROVIDER_NONE: &str = "none";
const SMS_PROVIDER_TENCENT_CLOUD: &str = "tencent_cloud";
pub const SMS_PROVIDER_SCOPE: &str = "sms-provider";
pub const AUTH_HOOK_SCOPE: &str = "auth-hook";
pub const TENCENT_SECRET_ID_NAME: &str = "tencent_secret_id";
pub const TENCENT_SECRET_KEY_NAME: &str = "tencent_secret_key";
pub const SEND_SMS_HOOK_SECRET_NAME: &str = "send_sms_hook";

/// Builds the uniform control-plane JSON error body used by SMS routes.
pub fn json_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    let msg = message.into();
    (
        status,
        Json(json!({
            "error": msg,
            "message": msg,
            "code": code,
        })),
    )
        .into_response()
}

/// Minimal state contract required by the auth-broker SMS handlers.
///
/// `supacloud-control-bff` implements this for its concrete `ControlBffState`;
/// unit tests use a deterministic in-memory implementation.
pub trait AuthBrokerState: Send + Sync + 'static {
    fn authorize_project_route<'a>(
        &'a self,
        method: &'a Method,
        uri: &'a Uri,
        headers: &'a HeaderMap,
        project_ref: &'a str,
    ) -> impl Future<Output = Result<(), Response>> + Send + 'a;

    fn meta_pool(&self) -> Option<&MetaDbPool>;
    fn secrets_encryption_key(&self) -> &str;
    fn tencent_sms_endpoint(&self) -> &str;
    fn load_auth_sms_memory(
        &self,
        project_ref: &str,
    ) -> (Option<Value>, Option<Map<String, Value>>);
    fn persist_auth_sms_memory(&self, project_ref: &str, sms: &Value, hook: &Value);
    fn read_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
    ) -> Option<String>;
    fn write_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
        value_encrypted: String,
    );
    fn with_sms_hook_replays<R>(
        &self,
        f: impl FnOnce(&mut BTreeMap<(String, String), u64>) -> R,
    ) -> R;
}

impl<T: AuthBrokerState + ?Sized> AuthBrokerState for Arc<T> {
    fn authorize_project_route<'a>(
        &'a self,
        method: &'a Method,
        uri: &'a Uri,
        headers: &'a HeaderMap,
        project_ref: &'a str,
    ) -> impl Future<Output = Result<(), Response>> + Send + 'a {
        (**self).authorize_project_route(method, uri, headers, project_ref)
    }

    fn meta_pool(&self) -> Option<&MetaDbPool> {
        (**self).meta_pool()
    }

    fn secrets_encryption_key(&self) -> &str {
        (**self).secrets_encryption_key()
    }

    fn tencent_sms_endpoint(&self) -> &str {
        (**self).tencent_sms_endpoint()
    }

    fn load_auth_sms_memory(
        &self,
        project_ref: &str,
    ) -> (Option<Value>, Option<Map<String, Value>>) {
        (**self).load_auth_sms_memory(project_ref)
    }

    fn persist_auth_sms_memory(&self, project_ref: &str, sms: &Value, hook: &Value) {
        (**self).persist_auth_sms_memory(project_ref, sms, hook);
    }

    fn read_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
    ) -> Option<String> {
        (**self).read_control_secret_ciphertext_memory(project_ref, scope, name)
    }

    fn write_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
        value_encrypted: String,
    ) {
        (**self).write_control_secret_ciphertext_memory(project_ref, scope, name, value_encrypted);
    }

    fn with_sms_hook_replays<R>(
        &self,
        f: impl FnOnce(&mut BTreeMap<(String, String), u64>) -> R,
    ) -> R {
        (**self).with_sms_hook_replays(f)
    }
}

static WEBHOOK_ID_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._:-]{1,128}$").expect("webhook id regex"));
static OTP_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{4,8}$").expect("otp regex"));
static LABELLED_OTP_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:验证码|verification\s*code|otp|code)\D{0,12}(\d{4,8})")
        .expect("labelled otp regex")
});
static STANDALONE_OTP_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b\d{4,8}\b").expect("standalone otp regex"));
static GOTRUE_PHONE_DIGITS_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[1-9]\d{1,14}$").expect("gotrue digits regex"));
static E164_PHONE_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\+[1-9]\d{7,14}$").expect("e164 regex"));
static CN_PHONE_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\+861[3-9]\d{9}$").expect("cn mobile regex"));
static KR_PHONE_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\+82(?:10\d{8}|1[16-9]\d{7,8})$").expect("kr mobile regex"));
static TRUNK_ZERO_PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    vec![
        (
            Regex::new(r"^\+8860(9\d{8})$").expect("tw trunk regex"),
            "+886",
        ),
        (
            Regex::new(r"^\+820(10\d{8}|1[16-9]\d{7,8})$").expect("kr trunk regex"),
            "+82",
        ),
        (
            Regex::new(r"^\+810([6-9]0\d{8})$").expect("jp trunk regex"),
            "+81",
        ),
        (
            Regex::new(r"^\+600(1\d{8,9})$").expect("my trunk regex"),
            "+60",
        ),
        (
            Regex::new(r"^\+610(4\d{8})$").expect("au trunk regex"),
            "+61",
        ),
        (
            Regex::new(r"^\+440(7[1-9]\d{8})$").expect("gb trunk regex"),
            "+44",
        ),
        (
            Regex::new(r"^\+490(1[5-7]\d{8,9})$").expect("de trunk regex"),
            "+49",
        ),
        (
            Regex::new(r"^\+330([67]\d{8})$").expect("fr trunk regex"),
            "+33",
        ),
    ]
});
static RESIDUAL_TRUNK_ZERO_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\+(?:8860|820|810|600|610|440|490|330)").expect("residual trunk zero regex")
});

type HmacSha256 = Hmac<Sha256>;

mod provider;
mod routes;
mod state;
mod webhook;

pub use provider::{
    build_send_sms_hook_uri, build_tencent_sms_authorization, classify_tencent_sms_hook_error,
    create_tencent_sms_hook_secret, mask_sms_phone, normalize_destination_phone,
    normalize_international_trunk_zero, normalize_korean_phone, normalize_provider_read,
    normalize_sms_phone, parse_gotrue_sms_hook_payload, parse_provider_strict,
    parse_tencent_sms_hook_payload, read_sms_config, render_gotrue_sms_runtime_env_lines,
    resolve_gotrue_sms_otp_exp_seconds, resolve_route_for_phone, send_tencent_sms, sha256_hex,
    tencent_sms_endpoint, validate_tencent_sms_config, SendTencentSmsInput, SendTencentSmsResult,
    SmsRoute, TencentSmsAuthorization, TencentSmsConfig, TencentSmsCredentials, TencentSmsError,
    TencentSmsHookPayload, TencentSmsHookPayloadError, TencentSmsProviderRejection,
};
pub use routes::{
    get_auth_sms, gotrue_hook_error_response, post_auth_sms_tencent_hook, post_auth_sms_test,
    put_auth_sms,
};
pub use state::{read_control_secret_plain, write_control_secret};
pub use webhook::{verify_standard_webhook, TencentSmsWebhookVerifyError};

#[cfg(test)]
mod tests;
