//! Tencent Cloud SMS OTP provider, configuration persistence, test dispatch,
//! and GoTrue Standard Webhooks `send_sms_hook` runtime receiver.
//!
//! Supports domestic (`+86`) and international/HK/Macau/Taiwan templates with
//! automatic routing, Korean `+82` leading-zero normalization, TC3-HMAC-SHA256
//! signing, Standard Webhooks v1 verification, and replay protection.

use crate::state::{authorize_project_route, json_error, ControlBffState};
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
use std::sync::Arc;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;
use supacloud_meta_db::crypto::{decrypt_secret_if_needed, encrypt_secret_if_needed};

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
const SMS_PROVIDER_NONE: &str = "none";
const SMS_PROVIDER_TENCENT_CLOUD: &str = "tencent_cloud";
pub const SMS_PROVIDER_SCOPE: &str = "sms-provider";
pub const AUTH_HOOK_SCOPE: &str = "auth-hook";
pub const TENCENT_SECRET_ID_NAME: &str = "tencent_secret_id";
pub const TENCENT_SECRET_KEY_NAME: &str = "tencent_secret_key";
pub const SEND_SMS_HOOK_SECRET_NAME: &str = "send_sms_hook";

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TencentSmsError {
    Config(String),
    InvalidPhone(String),
    InvalidCode(String),
    Provider(String),
    Transport(String),
}

impl std::fmt::Display for TencentSmsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Config(m)
            | Self::InvalidPhone(m)
            | Self::InvalidCode(m)
            | Self::Provider(m)
            | Self::Transport(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for TencentSmsError {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TencentSmsConfig {
    pub provider: String,
    pub region: String,
    pub sms_sdk_app_id: String,
    pub sign_name: String,
    pub template_id: String,
    #[serde(default)]
    pub international_template_id: String,
    #[serde(default)]
    pub international_sign_name: String,
    #[serde(default)]
    pub international_sender_id: String,
    pub otp_validity_minutes: Option<u32>,
}

impl Default for TencentSmsConfig {
    fn default() -> Self {
        Self {
            provider: SMS_PROVIDER_NONE.to_owned(),
            region: DEFAULT_REGION.to_owned(),
            sms_sdk_app_id: String::new(),
            sign_name: String::new(),
            template_id: String::new(),
            international_template_id: String::new(),
            international_sign_name: String::new(),
            international_sender_id: String::new(),
            otp_validity_minutes: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TencentSmsCredentials {
    pub secret_id: String,
    pub secret_key: String,
}

#[derive(Debug, Clone)]
pub struct SendTencentSmsInput {
    pub config: TencentSmsConfig,
    pub credentials: TencentSmsCredentials,
    pub phone: String,
    pub code: String,
    pub endpoint: Option<String>,
    pub now: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SendTencentSmsResult {
    pub request_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TencentSmsHookPayload {
    pub phone: String,
    pub code: String,
}

#[derive(Debug, Clone)]
pub struct TencentSmsHookPayloadError(pub String);

impl std::fmt::Display for TencentSmsHookPayloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TencentSmsHookPayloadError {}

fn record(value: &Value) -> &Map<String, Value> {
    static EMPTY: LazyLock<Map<String, Value>> = LazyLock::new(Map::new);
    value.as_object().unwrap_or(&EMPTY)
}

fn string_value(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_owned()
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Normalizes legacy `"tencent"` to `"tencent_cloud"` when reading persisted configs.
pub fn normalize_provider_read(value: Option<&Value>) -> String {
    match value.and_then(Value::as_str).map(str::trim) {
        Some(SMS_PROVIDER_TENCENT_CLOUD) => SMS_PROVIDER_TENCENT_CLOUD.to_owned(),
        Some("tencent") => SMS_PROVIDER_TENCENT_CLOUD.to_owned(),
        Some(SMS_PROVIDER_NONE) => SMS_PROVIDER_NONE.to_owned(),
        _ => SMS_PROVIDER_NONE.to_owned(),
    }
}

pub fn parse_provider_strict(value: &str) -> Result<String, String> {
    match value.trim() {
        SMS_PROVIDER_TENCENT_CLOUD => Ok(SMS_PROVIDER_TENCENT_CLOUD.to_owned()),
        "tencent" => Ok(SMS_PROVIDER_TENCENT_CLOUD.to_owned()),
        SMS_PROVIDER_NONE | "" => Ok(SMS_PROVIDER_NONE.to_owned()),
        _ => Err("Unsupported SMS provider".to_owned()),
    }
}

fn otp_validity_from_value(value: Option<&Value>) -> Option<u32> {
    match value? {
        Value::Null => None,
        Value::Number(n) => n.as_u64().and_then(|v| u32::try_from(v).ok()),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.bytes().all(|b| b.is_ascii_digit()) {
                trimmed.parse::<u32>().ok()
            } else {
                Some(u32::MAX)
            }
        }
        _ => Some(u32::MAX),
    }
}

/// Reads the SMS config from a project's `auth` object, preserving legacy shapes.
pub fn read_sms_config(auth: &Value) -> TencentSmsConfig {
    let auth_map = record(auth);
    let sms = auth_map.get("sms").map(record);
    let provider = normalize_provider_read(
        sms.and_then(|m| m.get("provider"))
            .or_else(|| auth_map.get("sms_provider")),
    );
    let region = sms
        .map(|m| string_value(m.get("region")))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_REGION.to_owned());
    let otp_validity_minutes =
        sms.and_then(|m| otp_validity_from_value(m.get("otp_validity_minutes")));
    TencentSmsConfig {
        provider,
        region,
        sms_sdk_app_id: sms
            .map(|m| string_value(m.get("sms_sdk_app_id")))
            .unwrap_or_default(),
        sign_name: sms
            .map(|m| string_value(m.get("sign_name")))
            .unwrap_or_default(),
        template_id: sms
            .map(|m| string_value(m.get("template_id")))
            .unwrap_or_default(),
        international_template_id: sms
            .map(|m| string_value(m.get("international_template_id")))
            .unwrap_or_default(),
        international_sign_name: sms
            .map(|m| string_value(m.get("international_sign_name")))
            .unwrap_or_default(),
        international_sender_id: sms
            .map(|m| string_value(m.get("international_sender_id")))
            .unwrap_or_default(),
        otp_validity_minutes,
    }
}

/// Validates metadata for a `tencent_cloud` SMS configuration.
pub fn validate_tencent_sms_config(config: &TencentSmsConfig) -> Result<TencentSmsConfig, String> {
    let config = TencentSmsConfig {
        provider: parse_provider_strict(&config.provider)?,
        region: config.region.trim().to_owned(),
        sms_sdk_app_id: config.sms_sdk_app_id.trim().to_owned(),
        sign_name: config.sign_name.trim().to_owned(),
        template_id: config.template_id.trim().to_owned(),
        international_template_id: config.international_template_id.trim().to_owned(),
        international_sign_name: config.international_sign_name.trim().to_owned(),
        international_sender_id: config.international_sender_id.trim().to_owned(),
        otp_validity_minutes: config.otp_validity_minutes,
    };
    if config.provider != SMS_PROVIDER_TENCENT_CLOUD {
        return Ok(config);
    }
    if config.region.is_empty() {
        return Err("Tencent SMS requires region".to_owned());
    }
    if config.sms_sdk_app_id.is_empty() {
        return Err("Tencent SMS requires SMS SDK App ID".to_owned());
    }
    if !config.template_id.is_empty() && config.sign_name.is_empty() {
        return Err(
            "Tencent SMS domestic routing requires sign_name when template_id is configured"
                .to_owned(),
        );
    }
    let domestic_configured = !config.sign_name.is_empty() && !config.template_id.is_empty();
    let international_configured = !config.international_template_id.is_empty();
    if !domestic_configured && !international_configured {
        return Err(
            "Tencent SMS requires either domestic (sign_name + template_id) or international_template_id routing"
                .to_owned(),
        );
    }
    if let Some(minutes) = config.otp_validity_minutes {
        if !(OTP_VALIDITY_MINUTES_MIN..=OTP_VALIDITY_MINUTES_MAX).contains(&minutes) {
            return Err(format!(
                "Tencent SMS validity minutes must be an integer from {OTP_VALIDITY_MINUTES_MIN} to {OTP_VALIDITY_MINUTES_MAX}"
            ));
        }
    }
    Ok(config)
}

/// Strips a single domestic trunk prefix `0` only when the remainder exactly
/// matches the region's valid mobile prefix and length, so `00` double zeros
/// and countries that keep `0` (for example Italy `+390...`) are untouched.
pub fn normalize_international_trunk_zero(phone: &str) -> String {
    for (pattern, country_prefix) in TRUNK_ZERO_PATTERNS.iter() {
        if let Some(captures) = pattern.captures(phone) {
            if let Some(national) = captures.get(1) {
                return format!("{country_prefix}{}", national.as_str());
            }
        }
    }
    phone.to_owned()
}

/// Compatibility wrapper for the Korean `+82` trunk-prefix normalization.
pub fn normalize_korean_phone(phone: &str) -> String {
    normalize_international_trunk_zero(phone)
}

/// Normalizes a GoTrue/Tencent phone number to E.164, stripping separators and
/// regional domestic trunk `0` prefixes (TW/KR/JP/MY/AU/GB/DE/FR), e.g.
/// `8201012345678` -> `+821012345678` and `+8109012345678` -> `+819012345678`.
pub fn normalize_sms_phone(raw: &str) -> Result<String, String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '(' | ')' | '-'))
        .collect();
    if cleaned.is_empty() {
        return Err("Phone number must use E.164 format".to_owned());
    }
    let with_plus = if let Some(rest) = cleaned.strip_prefix('+') {
        if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
            return Err("Phone number must use E.164 format".to_owned());
        }
        format!("+{rest}")
    } else {
        if !GOTRUE_PHONE_DIGITS_PATTERN.is_match(&cleaned) {
            return Err("Phone number must use E.164 format".to_owned());
        }
        format!("+{cleaned}")
    };
    let normalized = normalize_international_trunk_zero(&with_plus);
    if RESIDUAL_TRUNK_ZERO_PATTERN.is_match(&normalized) {
        return Err(
            "Phone number must not contain a duplicate trunk prefix 0 after the country code"
                .to_owned(),
        );
    }
    if normalized.starts_with("+82") {
        if !KR_PHONE_PATTERN.is_match(&normalized) {
            return Err(
                "Korean mobile phone number must match +8210XXXXXXXX or +821[1,6-9]XXXXXXX"
                    .to_owned(),
            );
        }
        return Ok(normalized);
    }
    if normalized.starts_with("+86") {
        if !CN_PHONE_PATTERN.is_match(&normalized) {
            return Err("Chinese mainland phone number must match +861[3-9]XXXXXXXXX".to_owned());
        }
        return Ok(normalized);
    }
    if !E164_PHONE_PATTERN.is_match(&normalized) {
        return Err("Phone number must use E.164 format".to_owned());
    }
    Ok(normalized)
}

/// Restores E.164, applies Korean trunk normalization, and validates `+86` mobile rules.
pub fn normalize_destination_phone(raw: &str) -> Result<String, TencentSmsError> {
    normalize_sms_phone(raw).map_err(TencentSmsError::InvalidPhone)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SmsRoute {
    pub template_id: String,
    pub sign_name: Option<String>,
    pub sender_id: Option<String>,
}

fn non_empty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Selects the domestic (`+86`) or international/HK/Macau/Taiwan template route.
pub fn resolve_route_for_phone(
    config: &TencentSmsConfig,
    e164_phone: &str,
) -> Result<SmsRoute, String> {
    if e164_phone.starts_with("+86") {
        let template_id = non_empty(&config.template_id)
            .ok_or_else(|| "Chinese mainland (+86) SMS requires domestic template_id".to_owned())?;
        let sign_name = non_empty(&config.sign_name)
            .ok_or_else(|| "Chinese mainland (+86) SMS requires domestic sign_name".to_owned())?;
        Ok(SmsRoute {
            template_id,
            sign_name: Some(sign_name),
            sender_id: None,
        })
    } else {
        let template_id = non_empty(&config.international_template_id).ok_or_else(|| {
            "Non-+86 international SMS requires international_template_id; Tencent Cloud domestic template_id cannot send to international numbers"
                .to_owned()
        })?;
        Ok(SmsRoute {
            template_id,
            sign_name: non_empty(&config.international_sign_name),
            sender_id: non_empty(&config.international_sender_id),
        })
    }
}

fn normalize_gotrue_phone(raw: &str) -> Result<String, TencentSmsHookPayloadError> {
    normalize_destination_phone(raw).map_err(|_| {
        TencentSmsHookPayloadError(
            "Tencent SMS hook payload must contain an E.164 phone number".to_owned(),
        )
    })
}

fn extract_code(value: Option<&Value>) -> Option<String> {
    let text = string_value(value);
    if !text.is_empty() && OTP_PATTERN.is_match(&text) {
        Some(text)
    } else {
        None
    }
}

fn code_from_content(value: Option<&Value>) -> Option<String> {
    let content = string_value(value);
    if content.is_empty() {
        return None;
    }
    if let Some(caps) = LABELLED_OTP_PATTERN.captures(&content) {
        if let Some(m) = caps.get(1) {
            if OTP_PATTERN.is_match(m.as_str()) {
                return Some(m.as_str().to_owned());
            }
        }
    }
    let candidates: Vec<&str> = STANDALONE_OTP_PATTERN
        .find_iter(&content)
        .map(|m| m.as_str())
        .collect();
    if candidates.len() == 1 && OTP_PATTERN.is_match(candidates[0]) {
        return Some(candidates[0].to_owned());
    }
    None
}

/// Parses a GoTrue `send_sms_hook` payload including phone-change destinations.
pub fn parse_tencent_sms_hook_payload(
    payload: &Value,
) -> Result<TencentSmsHookPayload, TencentSmsHookPayloadError> {
    let root = record(payload);
    let user = root.get("user").map(record);
    let sms = root.get("sms").map(record);
    let explicit_destination = sms
        .map(|m| string_value(m.get("phone")))
        .unwrap_or_default();
    let phone = if !explicit_destination.is_empty() {
        normalize_gotrue_phone(&explicit_destination)?
    } else {
        let candidates = [
            user.map(|m| string_value(m.get("new_phone")))
                .unwrap_or_default(),
            user.map(|m| string_value(m.get("phone")))
                .unwrap_or_default(),
            string_value(root.get("phone")),
        ];
        let candidate = candidates
            .into_iter()
            .find(|c| !c.is_empty())
            .ok_or_else(|| {
                TencentSmsHookPayloadError(
                    "Tencent SMS hook payload must contain an E.164 phone number".to_owned(),
                )
            })?;
        normalize_gotrue_phone(&candidate)?
    };
    let code = extract_code(sms.and_then(|m| m.get("otp")))
        .or_else(|| extract_code(sms.and_then(|m| m.get("code"))))
        .or_else(|| extract_code(root.get("otp")))
        .or_else(|| extract_code(root.get("code")))
        .or_else(|| code_from_content(sms.and_then(|m| m.get("content"))))
        .or_else(|| code_from_content(sms.and_then(|m| m.get("message"))))
        .or_else(|| code_from_content(root.get("content")))
        .ok_or_else(|| {
            TencentSmsHookPayloadError(
                "Tencent SMS hook payload must contain a numeric OTP".to_owned(),
            )
        })?;
    Ok(TencentSmsHookPayload { phone, code })
}

/// Alias matching the GoTrue `send_sms_hook` payload contract.
pub fn parse_gotrue_sms_hook_payload(
    payload: &Value,
) -> Result<TencentSmsHookPayload, TencentSmsHookPayloadError> {
    parse_tencent_sms_hook_payload(payload)
}

pub fn sha256_hex(value: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(value.as_bytes());
    hex::encode(hasher.finalize())
}

fn hmac_sha256(key: &[u8], value: &str) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac key accepts any bytes");
    mac.update(value.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

fn hmac_sha256_hex(key: &[u8], value: &str) -> String {
    hex::encode(hmac_sha256(key, value))
}

fn utc_date_from_unix(timestamp: i64) -> String {
    let days = timestamp.div_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    format!("{year:04}-{month:02}-{day:02}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TencentSmsAuthorization {
    pub authorization: String,
    pub headers: BTreeMap<String, String>,
}

fn endpoint_host_and_path(endpoint: &str) -> Result<(String, String), TencentSmsError> {
    let url = url::Url::parse(endpoint)
        .map_err(|e| TencentSmsError::Config(format!("Invalid Tencent SMS endpoint: {e}")))?;
    let host = url.host_str().filter(|h| !h.is_empty()).ok_or_else(|| {
        TencentSmsError::Config("Tencent SMS endpoint requires a host".to_owned())
    })?;
    let host_header = match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    let path = url.path();
    let canonical_uri = if path.is_empty() { "/" } else { path };
    Ok((host_header, canonical_uri.to_owned()))
}

pub fn build_tencent_sms_authorization(
    secret_id: &str,
    secret_key: &str,
    payload: &str,
    timestamp: i64,
    endpoint: &str,
) -> Result<TencentSmsAuthorization, TencentSmsError> {
    let (host, canonical_uri) = endpoint_host_and_path(endpoint)?;
    let content_type = "application/json; charset=utf-8";
    let date = utc_date_from_unix(timestamp);
    let canonical_headers = format!("content-type:{content_type}\nhost:{host}\n");
    let signed_headers = "content-type;host";
    let canonical = [
        "POST".to_owned(),
        canonical_uri,
        String::new(),
        canonical_headers,
        signed_headers.to_owned(),
        sha256_hex(payload),
    ]
    .join("\n");
    let credential_scope = format!("{date}/{TENCENT_SMS_SERVICE}/tc3_request");
    let string_to_sign = [
        "TC3-HMAC-SHA256".to_owned(),
        timestamp.to_string(),
        credential_scope.clone(),
        sha256_hex(&canonical),
    ]
    .join("\n");
    let secret_date = hmac_sha256(format!("TC3{secret_key}").as_bytes(), &date);
    let secret_service = hmac_sha256(&secret_date, TENCENT_SMS_SERVICE);
    let secret_signing = hmac_sha256(&secret_service, "tc3_request");
    let signature = hmac_sha256_hex(&secret_signing, &string_to_sign);
    let authorization = format!(
        "TC3-HMAC-SHA256 Credential={secret_id}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );
    let mut headers = BTreeMap::new();
    headers.insert("Content-Type".to_owned(), content_type.to_owned());
    headers.insert("Host".to_owned(), host);
    headers.insert("X-TC-Action".to_owned(), TENCENT_SMS_ACTION.to_owned());
    headers.insert("X-TC-Version".to_owned(), TENCENT_SMS_VERSION.to_owned());
    headers.insert("X-TC-Timestamp".to_owned(), timestamp.to_string());
    headers.insert("X-TC-Region".to_owned(), String::new());
    Ok(TencentSmsAuthorization {
        authorization,
        headers,
    })
}

pub fn create_tencent_sms_hook_secret() -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut bytes = [0u8; 32];
    rng.fill(&mut bytes)
        .map_err(|_| "Failed to generate SMS hook signing secret".to_owned())?;
    Ok(format!("v1,whsec_{}", BASE64_STANDARD.encode(bytes)))
}

pub fn tencent_sms_endpoint() -> String {
    std::env::var(TENCENT_SMS_ENDPOINT_ENV)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| TENCENT_SMS_ENDPOINT.to_owned())
}

pub async fn send_tencent_sms(
    input: SendTencentSmsInput,
) -> Result<SendTencentSmsResult, TencentSmsError> {
    let phone = normalize_destination_phone(&input.phone)?;
    if !OTP_PATTERN.is_match(&input.code) {
        return Err(TencentSmsError::InvalidCode(
            "OTP must contain 4 to 8 digits".to_owned(),
        ));
    }
    if input.credentials.secret_id.trim().is_empty()
        || input.credentials.secret_key.trim().is_empty()
    {
        return Err(TencentSmsError::Config(
            "Tencent SMS credentials are missing".to_owned(),
        ));
    }
    if input.config.sms_sdk_app_id.trim().is_empty() {
        return Err(TencentSmsError::Config(
            "Tencent SMS requires SMS SDK App ID".to_owned(),
        ));
    }
    let template_param_set = match input.config.otp_validity_minutes {
        None => vec![input.code.clone()],
        Some(minutes) => vec![input.code.clone(), minutes.to_string()],
    };
    let route = resolve_route_for_phone(&input.config, &phone).map_err(TencentSmsError::Config)?;
    let mut payload_map = Map::new();
    payload_map.insert(
        "SmsSdkAppId".to_owned(),
        Value::String(input.config.sms_sdk_app_id.trim().to_owned()),
    );
    payload_map.insert("TemplateId".to_owned(), Value::String(route.template_id));
    if let Some(sign_name) = route.sign_name {
        payload_map.insert("SignName".to_owned(), Value::String(sign_name));
    }
    if let Some(sender_id) = route.sender_id {
        payload_map.insert("SenderId".to_owned(), Value::String(sender_id));
    }
    payload_map.insert(
        "TemplateParamSet".to_owned(),
        Value::Array(template_param_set.into_iter().map(Value::String).collect()),
    );
    payload_map.insert(
        "PhoneNumberSet".to_owned(),
        Value::Array(vec![Value::String(phone)]),
    );
    let payload = Value::Object(payload_map).to_string();
    let timestamp = input.now.unwrap_or_else(now_secs);
    let endpoint = input
        .endpoint
        .filter(|e| !e.trim().is_empty())
        .unwrap_or_else(tencent_sms_endpoint);
    let mut signed = build_tencent_sms_authorization(
        input.credentials.secret_id.trim(),
        input.credentials.secret_key.trim(),
        &payload,
        timestamp,
        &endpoint,
    )?;
    signed.headers.insert(
        "X-TC-Region".to_owned(),
        input.config.region.trim().to_owned(),
    );
    signed
        .headers
        .insert("Authorization".to_owned(), signed.authorization.clone());

    static HTTP_CLIENT: LazyLock<Result<reqwest::Client, String>> = LazyLock::new(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(TENCENT_SMS_TIMEOUT_SECONDS))
            .build()
            .map_err(|e| format!("Tencent SMS HTTP client error: {e}"))
    });
    let client = HTTP_CLIENT
        .as_ref()
        .map_err(|message| TencentSmsError::Transport(message.clone()))?;
    let mut builder = client.post(&endpoint).body(payload);
    for (name, value) in &signed.headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    let response = builder
        .send()
        .await
        .map_err(|e| TencentSmsError::Transport(format!("Tencent SMS request failed: {e}")))?;
    let http_ok = response.status().is_success();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    let response_map = record(&body)
        .get("Response")
        .map(record)
        .cloned()
        .unwrap_or_default();
    let has_response = record(&body).contains_key("Response");
    let error_present = match response_map.get("Error") {
        Some(Value::Object(map)) => !map.is_empty(),
        Some(Value::Null) | None => false,
        Some(_) => true,
    };
    let send_status_set = response_map
        .get("SendStatusSet")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !http_ok || !has_response || error_present || send_status_set.is_empty() {
        return Err(TencentSmsError::Provider(
            "Tencent SMS provider rejected the request".to_owned(),
        ));
    }
    let status_code = record(&send_status_set[0])
        .get("Code")
        .and_then(Value::as_str)
        .unwrap_or("");
    if status_code != "Ok" {
        return Err(TencentSmsError::Provider(
            "Tencent SMS provider rejected the request".to_owned(),
        ));
    }
    let request_id = response_map
        .get("RequestId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Ok(SendTencentSmsResult { request_id })
}

fn hmac_sha256_bytes(key: &[u8], value: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac key accepts any bytes");
    mac.update(value);
    mac.finalize().into_bytes().to_vec()
}

fn percent_encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

pub fn build_send_sms_hook_uri(api_base_url: &str, project_ref: &str) -> String {
    let base = api_base_url.trim().trim_end_matches('/');
    format!(
        "{base}/v1/projects/{}/auth/sms/tencent",
        percent_encode_component(project_ref)
    )
}

fn api_base_url() -> String {
    std::env::var("SUPACLOUD_API_URL")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_owned())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "http://localhost:8000".to_owned())
}

async fn load_auth_object(state: &ControlBffState, project_ref: &str) -> Value {
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT config->'auth' FROM projects WHERE ref = $1",
                    &[&project_ref],
                )
                .await
            {
                let value: Option<Value> = row.get(0);
                if let Some(value) = value.filter(Value::is_object) {
                    return value;
                }
            }
        }
    }
    let mem = state.mem.lock();
    let mut auth = Map::new();
    if let Some(sms) = mem.auth_sms_configs.get(project_ref) {
        auth.insert("sms".to_owned(), sms.clone());
    }
    if let Some(hooks) = mem.auth_hooks.get(project_ref) {
        let mut hook_map = Map::new();
        for (key, value) in hooks {
            hook_map.insert(key.clone(), value.clone());
        }
        auth.insert("hooks".to_owned(), Value::Object(hook_map));
    }
    Value::Object(auth)
}

async fn persist_auth_sms(
    state: &ControlBffState,
    project_ref: &str,
    sms: &Value,
    hook: &Value,
    external_phone_enabled: bool,
) {
    {
        let mut mem = state.mem.lock();
        mem.auth_sms_configs
            .insert(project_ref.to_owned(), sms.clone());
        mem.auth_hooks
            .entry(project_ref.to_owned())
            .or_default()
            .insert("send_sms_hook".to_owned(), hook.clone());
    }
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            let _ = client
                .execute(
                    "UPDATE projects SET config = jsonb_set(
                       jsonb_set(
                         jsonb_set(
                           jsonb_set(COALESCE(config, '{}'::jsonb), '{auth}', COALESCE(config->'auth', '{}'::jsonb), true),
                           '{auth,sms}', $2::jsonb, true),
                         '{auth,hooks,send_sms_hook}', $3::jsonb, true),
                       '{auth,external_phone_enabled}', to_jsonb($4::boolean), true),
                       updated_at = NOW()
                     WHERE ref = $1",
                    &[&project_ref, sms, hook, &external_phone_enabled],
                )
                .await;
        }
    }
}

fn effective_secrets_key(state: &ControlBffState) -> String {
    let key = state.secrets_encryption_key.as_str();
    if key.len() >= 32 {
        key.to_owned()
    } else {
        // Tests and lightweight deployments may pass a short key; derive a
        // deterministic 64-char key so encrypt/decrypt always round-trips.
        sha256_hex(key)
    }
}

async fn read_control_secret_plain(
    state: &ControlBffState,
    project_ref: &str,
    scope: &str,
    name: &str,
) -> Option<String> {
    let key = effective_secrets_key(state);
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT value_encrypted FROM project_control_secrets
                     WHERE project_ref = $1 AND scope = $2 AND name = $3",
                    &[&project_ref, &scope, &name],
                )
                .await
            {
                let encrypted: String = row.get(0);
                if let Ok(plain) = decrypt_secret_if_needed(&encrypted, &key, None) {
                    return Some(plain);
                }
            }
        }
    }
    let encrypted = state
        .mem
        .lock()
        .control_secrets
        .get(project_ref)
        .and_then(|m| m.get(&(scope.to_owned(), name.to_owned())))
        .cloned();
    encrypted.and_then(|enc| decrypt_secret_if_needed(&enc, &key, None).ok())
}

async fn write_control_secret(
    state: &ControlBffState,
    project_ref: &str,
    scope: &str,
    name: &str,
    plain: &str,
) -> Result<(), String> {
    let key = effective_secrets_key(state);
    let encrypted = encrypt_secret_if_needed(plain, &key).map_err(|e| e.to_string())?;
    state
        .mem
        .lock()
        .control_secrets
        .entry(project_ref.to_owned())
        .or_default()
        .insert((scope.to_owned(), name.to_owned()), encrypted.clone());
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            let _ = client
                .execute(
                    "INSERT INTO project_control_secrets (project_ref, scope, name, value_encrypted, updated_at)
                     VALUES ($1, $2, $3, $4, NOW())
                     ON CONFLICT (project_ref, scope, name)
                     DO UPDATE SET value_encrypted = EXCLUDED.value_encrypted, updated_at = NOW()",
                    &[&project_ref, &scope, &name, &encrypted],
                )
                .await;
        }
    }
    Ok(())
}

async fn secret_configured(
    state: &ControlBffState,
    project_ref: &str,
    scope: &str,
    name: &str,
) -> bool {
    read_control_secret_plain(state, project_ref, scope, name)
        .await
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

fn config_response(
    sms: &TencentSmsConfig,
    secret_id_configured: bool,
    secret_key_configured: bool,
    hook_configured: bool,
) -> Value {
    let metadata_configured = sms.provider == SMS_PROVIDER_TENCENT_CLOUD
        && !sms.region.trim().is_empty()
        && !sms.sms_sdk_app_id.trim().is_empty()
        && ((!sms.sign_name.trim().is_empty() && !sms.template_id.trim().is_empty())
            || !sms.international_template_id.trim().is_empty());
    let enabled =
        metadata_configured && secret_id_configured && secret_key_configured && hook_configured;
    json!({
        "provider": sms.provider,
        "enabled": enabled,
        "region": sms.region,
        "sms_sdk_app_id": sms.sms_sdk_app_id,
        "sign_name": sms.sign_name,
        "template_id": sms.template_id,
        "international_template_id": sms.international_template_id,
        "international_sign_name": sms.international_sign_name,
        "international_sender_id": sms.international_sender_id,
        "otp_validity_minutes": sms.otp_validity_minutes,
        "secret_id_configured": secret_id_configured,
        "secret_key_configured": secret_key_configured,
        "hook_configured": hook_configured,
    })
}

async fn read_config_response(state: &ControlBffState, project_ref: &str) -> Value {
    let auth = load_auth_object(state, project_ref).await;
    let sms = read_sms_config(&auth);
    let secret_id_configured = secret_configured(
        state,
        project_ref,
        SMS_PROVIDER_SCOPE,
        TENCENT_SECRET_ID_NAME,
    )
    .await;
    let secret_key_configured = secret_configured(
        state,
        project_ref,
        SMS_PROVIDER_SCOPE,
        TENCENT_SECRET_KEY_NAME,
    )
    .await;
    let hook_configured = secret_configured(
        state,
        project_ref,
        AUTH_HOOK_SCOPE,
        SEND_SMS_HOOK_SECRET_NAME,
    )
    .await;
    config_response(
        &sms,
        secret_id_configured,
        secret_key_configured,
        hook_configured,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TencentSmsWebhookVerifyError;

impl std::fmt::Display for TencentSmsWebhookVerifyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Invalid SMS hook signature")
    }
}

impl std::error::Error for TencentSmsWebhookVerifyError {}

fn decode_signing_keys(
    configured_secrets: &str,
) -> Result<Vec<Vec<u8>>, TencentSmsWebhookVerifyError> {
    let secrets: Vec<&str> = configured_secrets
        .split('|')
        .filter(|s| !s.is_empty())
        .collect();
    if secrets.is_empty() {
        return Err(TencentSmsWebhookVerifyError);
    }
    let mut keys = Vec::with_capacity(secrets.len());
    for secret in secrets {
        let Some(encoded) = secret.strip_prefix("v1,whsec_") else {
            return Err(TencentSmsWebhookVerifyError);
        };
        if encoded.len() < 32
            || encoded.len() > 88
            || encoded.len() % 4 != 0
            || !encoded
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
        {
            return Err(TencentSmsWebhookVerifyError);
        }
        let key = BASE64_STANDARD
            .decode(encoded)
            .map_err(|_| TencentSmsWebhookVerifyError)?;
        if key.len() < 24 || key.len() > 64 || BASE64_STANDARD.encode(&key) != encoded {
            return Err(TencentSmsWebhookVerifyError);
        }
        keys.push(key);
    }
    Ok(keys)
}

pub fn verify_standard_webhook(
    headers: &HeaderMap,
    raw_body: &[u8],
    configured_secrets: &str,
    now: i64,
) -> Result<(), TencentSmsWebhookVerifyError> {
    let header_str =
        |name: &str| -> Option<&str> { headers.get(name).and_then(|v| v.to_str().ok()) };
    let webhook_id = header_str("webhook-id").unwrap_or("");
    let timestamp_raw = header_str("webhook-timestamp").unwrap_or("");
    let signature = header_str("webhook-signature").unwrap_or("");
    if !WEBHOOK_ID_PATTERN.is_match(webhook_id) || timestamp_raw.is_empty() || signature.is_empty()
    {
        return Err(TencentSmsWebhookVerifyError);
    }
    if !timestamp_raw
        .bytes()
        .enumerate()
        .all(|(i, b)| b.is_ascii_digit() || (i == 0 && (b == b'+' || b == b'-')))
    {
        return Err(TencentSmsWebhookVerifyError);
    }
    let timestamp: i64 = timestamp_raw
        .parse()
        .map_err(|_| TencentSmsWebhookVerifyError)?;
    if now - timestamp > MAX_TIMESTAMP_SKEW_SECONDS || timestamp > now + MAX_TIMESTAMP_SKEW_SECONDS
    {
        return Err(TencentSmsWebhookVerifyError);
    }
    let candidates: Vec<&[u8]> = signature
        .split(' ')
        .flat_map(|versioned| {
            let parts: Vec<&str> = versioned.split(',').collect();
            if parts.len() >= 2 && parts[0] == "v1" {
                vec![parts[1].as_bytes()]
            } else {
                Vec::new()
            }
        })
        .collect();
    if candidates.is_empty() {
        return Err(TencentSmsWebhookVerifyError);
    }
    let mut content = format!("{webhook_id}.{timestamp}.").into_bytes();
    content.extend_from_slice(raw_body);
    let keys = decode_signing_keys(configured_secrets)?;
    let mut matched = false;
    for key in &keys {
        let expected = BASE64_STANDARD.encode(hmac_sha256_bytes(key, &content));
        for candidate in &candidates {
            if candidate.len() == expected.len() && bool::from(candidate.ct_eq(expected.as_bytes()))
            {
                matched = true;
            }
        }
    }
    if matched {
        Ok(())
    } else {
        Err(TencentSmsWebhookVerifyError)
    }
}

const REPLAY_CLEANUP_TTL_SECONDS: u64 = 600;
const MAX_REPLAY_CACHE_ENTRIES: usize = 16_384;

async fn consume_webhook_id(state: &ControlBffState, project_ref: &str, webhook_id: &str) -> bool {
    if !WEBHOOK_ID_PATTERN.is_match(webhook_id) {
        return false;
    }
    let now = now_secs().max(0) as u64;
    let mut mem = state.mem.lock();
    mem.sms_hook_replays
        .retain(|_, seen| now.saturating_sub(*seen) <= REPLAY_CLEANUP_TTL_SECONDS);
    let key = (project_ref.to_owned(), webhook_id.to_owned());
    if mem.sms_hook_replays.contains_key(&key) {
        return false;
    }
    if mem.sms_hook_replays.len() >= MAX_REPLAY_CACHE_ENTRIES {
        if let Some(oldest_key) = mem
            .sms_hook_replays
            .iter()
            .min_by_key(|(_, seen)| **seen)
            .map(|(existing_key, _)| existing_key.clone())
        {
            mem.sms_hook_replays.remove(&oldest_key);
        }
    }
    mem.sms_hook_replays.insert(key, now);
    true
}

async fn release_webhook_id(state: &ControlBffState, project_ref: &str, webhook_id: &str) {
    state
        .mem
        .lock()
        .sms_hook_replays
        .remove(&(project_ref.to_owned(), webhook_id.to_owned()));
}

fn merge_string_field(
    body: &Map<String, Value>,
    key: &str,
    current: &str,
) -> Result<String, String> {
    match body.get(key) {
        None => Ok(current.to_owned()),
        Some(Value::Null) => Ok(String::new()),
        Some(Value::String(value)) => Ok(value.trim().to_owned()),
        Some(_) => Err(format!("{key} must be a string")),
    }
}

fn merge_otp_validity_field(
    body: &Map<String, Value>,
    current: Option<u32>,
) -> Result<Option<u32>, String> {
    let parsed = match body.get("otp_validity_minutes") {
        None => return Ok(current),
        Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.bytes().all(|b| b.is_ascii_digit()) {
                Some(trimmed.parse::<u32>().map_err(|_| {
                    "Tencent SMS validity minutes must be an integer from 1 to 60".to_owned()
                })?)
            } else {
                return Err(
                    "Tencent SMS validity minutes must be an integer from 1 to 60".to_owned(),
                );
            }
        }
        Some(Value::Number(number)) => Some(
            number
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| {
                    "Tencent SMS validity minutes must be an integer from 1 to 60".to_owned()
                })?,
        ),
        Some(_) => {
            return Err("Tencent SMS validity minutes must be an integer from 1 to 60".to_owned());
        }
    };
    if let Some(minutes) = parsed {
        if !(OTP_VALIDITY_MINUTES_MIN..=OTP_VALIDITY_MINUTES_MAX).contains(&minutes) {
            return Err(format!(
                "Tencent SMS validity minutes must be an integer from {OTP_VALIDITY_MINUTES_MIN} to {OTP_VALIDITY_MINUTES_MAX}"
            ));
        }
    }
    Ok(parsed)
}

fn new_secret_from_body(
    body: &Map<String, Value>,
    keys: &[&str],
) -> Result<Option<String>, String> {
    for key in keys {
        if let Some(value) = body.get(*key) {
            match value {
                Value::Null => continue,
                Value::String(raw) => {
                    let trimmed = raw.trim();
                    if !trimmed.is_empty() {
                        return Ok(Some(trimmed.to_owned()));
                    }
                }
                _ => return Err(format!("{key} must be a string")),
            }
        }
    }
    Ok(None)
}

pub async fn get_auth_sms(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(read_config_response(&state, &project_ref).await).into_response()
}

pub async fn put_auth_sms(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Some(body) = payload.as_object() else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SMS_CONFIG",
            "SMS config must be a JSON object",
        );
    };
    let auth = load_auth_object(&state, &project_ref).await;
    let current = read_sms_config(&auth);
    let provider = match body.get("provider") {
        None => current.provider.clone(),
        Some(Value::Null) => SMS_PROVIDER_NONE.to_owned(),
        Some(Value::String(value)) => match parse_provider_strict(value) {
            Ok(provider) => provider,
            Err(message) => {
                return json_error(StatusCode::BAD_REQUEST, "INVALID_SMS_CONFIG", message);
            }
        },
        Some(_) => {
            return json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_SMS_CONFIG",
                "SMS provider must be a string",
            );
        }
    };
    let field = |key: &str, current_value: &str| -> Result<String, Response> {
        merge_string_field(body, key, current_value)
            .map_err(|message| json_error(StatusCode::BAD_REQUEST, "INVALID_SMS_CONFIG", message))
    };
    let region = match field("region", &current.region) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let sms_sdk_app_id = match field("sms_sdk_app_id", &current.sms_sdk_app_id) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let sign_name = match field("sign_name", &current.sign_name) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let template_id = match field("template_id", &current.template_id) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let international_template_id = match field(
        "international_template_id",
        &current.international_template_id,
    ) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let international_sign_name =
        match field("international_sign_name", &current.international_sign_name) {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let international_sender_id =
        match field("international_sender_id", &current.international_sender_id) {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let otp_validity_minutes = match merge_otp_validity_field(body, current.otp_validity_minutes) {
        Ok(v) => v,
        Err(message) => {
            return json_error(StatusCode::BAD_REQUEST, "INVALID_SMS_CONFIG", message);
        }
    };
    let next_config = TencentSmsConfig {
        provider: provider.clone(),
        region,
        sms_sdk_app_id,
        sign_name,
        template_id,
        international_template_id,
        international_sign_name,
        international_sender_id,
        otp_validity_minutes,
    };
    let hook_uri = build_send_sms_hook_uri(&api_base_url(), &project_ref);
    let existing_hook = auth
        .get("hooks")
        .and_then(Value::as_object)
        .and_then(|hooks| hooks.get("send_sms_hook"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    if provider == SMS_PROVIDER_TENCENT_CLOUD {
        let validated = match validate_tencent_sms_config(&next_config) {
            Ok(config) => config,
            Err(message) => {
                return json_error(StatusCode::BAD_REQUEST, "INVALID_SMS_CONFIG", message);
            }
        };
        let new_secret_id = match new_secret_from_body(body, &["secret_id", "tencent_secret_id"]) {
            Ok(v) => v,
            Err(message) => {
                return json_error(StatusCode::BAD_REQUEST, "INVALID_SMS_CONFIG", message);
            }
        };
        let new_secret_key = match new_secret_from_body(body, &["secret_key", "tencent_secret_key"])
        {
            Ok(v) => v,
            Err(message) => {
                return json_error(StatusCode::BAD_REQUEST, "INVALID_SMS_CONFIG", message);
            }
        };
        let existing_secret_id = read_control_secret_plain(
            &state,
            &project_ref,
            SMS_PROVIDER_SCOPE,
            TENCENT_SECRET_ID_NAME,
        )
        .await
        .unwrap_or_default();
        let existing_secret_key = read_control_secret_plain(
            &state,
            &project_ref,
            SMS_PROVIDER_SCOPE,
            TENCENT_SECRET_KEY_NAME,
        )
        .await
        .unwrap_or_default();
        let secret_id = new_secret_id.clone().unwrap_or(existing_secret_id);
        let secret_key = new_secret_key.clone().unwrap_or(existing_secret_key);
        if secret_id.trim().is_empty() || secret_key.trim().is_empty() {
            return json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_SMS_CONFIG",
                "Tencent SMS SecretId and SecretKey are required",
            );
        }
        if let Some(secret_id) = new_secret_id {
            if let Err(message) = write_control_secret(
                &state,
                &project_ref,
                SMS_PROVIDER_SCOPE,
                TENCENT_SECRET_ID_NAME,
                &secret_id,
            )
            .await
            {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", message);
            }
        }
        if let Some(secret_key) = new_secret_key {
            if let Err(message) = write_control_secret(
                &state,
                &project_ref,
                SMS_PROVIDER_SCOPE,
                TENCENT_SECRET_KEY_NAME,
                &secret_key,
            )
            .await
            {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", message);
            }
        }
        let existing_hook_secret = read_control_secret_plain(
            &state,
            &project_ref,
            AUTH_HOOK_SCOPE,
            SEND_SMS_HOOK_SECRET_NAME,
        )
        .await
        .filter(|v| !v.trim().is_empty());
        if existing_hook_secret.is_none() {
            let hook_secret = match create_tencent_sms_hook_secret() {
                Ok(secret) => secret,
                Err(message) => {
                    return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", message);
                }
            };
            if let Err(message) = write_control_secret(
                &state,
                &project_ref,
                AUTH_HOOK_SCOPE,
                SEND_SMS_HOOK_SECRET_NAME,
                &hook_secret,
            )
            .await
            {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", message);
            }
        }
        let sms_value = match serde_json::to_value(&validated) {
            Ok(value) => value,
            Err(_) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    "Failed to serialize SMS configuration",
                );
            }
        };
        let mut hook = existing_hook;
        hook.insert("enabled".to_owned(), Value::Bool(true));
        hook.insert("uri".to_owned(), Value::String(hook_uri));
        persist_auth_sms(&state, &project_ref, &sms_value, &Value::Object(hook), true).await;
    } else {
        let mut hook = existing_hook;
        hook.insert("enabled".to_owned(), Value::Bool(false));
        let sms_value = match serde_json::to_value(&next_config) {
            Ok(value) => value,
            Err(_) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    "Failed to serialize SMS configuration",
                );
            }
        };
        persist_auth_sms(
            &state,
            &project_ref,
            &sms_value,
            &Value::Object(hook),
            false,
        )
        .await;
    }
    Json(read_config_response(&state, &project_ref).await).into_response()
}

pub async fn post_auth_sms_test(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Some(phone) = payload
        .get("phone")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return json_error(StatusCode::BAD_REQUEST, "400", "phone is required");
    };
    let normalized_phone = match normalize_sms_phone(phone) {
        Ok(phone) => phone,
        Err(message) => {
            return json_error(StatusCode::BAD_REQUEST, "INVALID_SMS_CONFIG", message);
        }
    };
    let auth = load_auth_object(&state, &project_ref).await;
    let raw_config = read_sms_config(&auth);
    if raw_config.provider != SMS_PROVIDER_TENCENT_CLOUD {
        return json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SMS_CONFIG",
            "Tencent Cloud SMS is not configured",
        );
    }
    let config = match validate_tencent_sms_config(&raw_config) {
        Ok(config) => config,
        Err(message) => {
            return json_error(StatusCode::BAD_REQUEST, "INVALID_SMS_CONFIG", message);
        }
    };
    let secret_id = read_control_secret_plain(
        &state,
        &project_ref,
        SMS_PROVIDER_SCOPE,
        TENCENT_SECRET_ID_NAME,
    )
    .await
    .unwrap_or_default();
    let secret_key = read_control_secret_plain(
        &state,
        &project_ref,
        SMS_PROVIDER_SCOPE,
        TENCENT_SECRET_KEY_NAME,
    )
    .await
    .unwrap_or_default();
    if secret_id.trim().is_empty() || secret_key.trim().is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_SMS_CONFIG",
            "Tencent SMS SecretId and SecretKey are required",
        );
    }
    let result = send_tencent_sms(SendTencentSmsInput {
        config,
        credentials: TencentSmsCredentials {
            secret_id,
            secret_key,
        },
        phone: normalized_phone.clone(),
        code: "123456".to_owned(),
        endpoint: Some(state.tencent_sms_endpoint.clone()),
        now: None,
    })
    .await;
    match result {
        Ok(result) => Json(json!({
            "ok": true,
            "project_ref": project_ref,
            "phone": normalized_phone,
            "request_id": result.request_id,
        }))
        .into_response(),
        Err(TencentSmsError::Config(message))
        | Err(TencentSmsError::InvalidPhone(message))
        | Err(TencentSmsError::InvalidCode(message)) => {
            json_error(StatusCode::BAD_REQUEST, "INVALID_SMS_CONFIG", message)
        }
        Err(TencentSmsError::Provider(_)) | Err(TencentSmsError::Transport(_)) => json_error(
            StatusCode::BAD_GATEWAY,
            "SMS_PROVIDER_FAILED",
            "Tencent Cloud SMS test failed",
        ),
    }
}

pub async fn post_auth_sms_tencent_hook(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if body.len() > MAX_HOOK_BODY_BYTES {
        return json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "PAYLOAD_TOO_LARGE",
            "SMS hook payload is too large",
        );
    }
    let Some(hook_secret) = read_control_secret_plain(
        &state,
        &project_ref,
        AUTH_HOOK_SCOPE,
        SEND_SMS_HOOK_SECRET_NAME,
    )
    .await
    .filter(|value| !value.trim().is_empty()) else {
        return json_error(
            StatusCode::UNAUTHORIZED,
            "INVALID_AUTH_HOOK",
            "Invalid SMS hook signature",
        );
    };
    if verify_standard_webhook(&headers, &body, &hook_secret, now_secs()).is_err() {
        return json_error(
            StatusCode::UNAUTHORIZED,
            "INVALID_AUTH_HOOK",
            "Invalid SMS hook signature",
        );
    }
    let webhook_id = headers
        .get("webhook-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !consume_webhook_id(&state, &project_ref, webhook_id).await {
        return json_error(
            StatusCode::CONFLICT,
            "WEBHOOK_REPLAY",
            "SMS hook replay detected",
        );
    }
    let outcome = process_verified_hook(&state, &project_ref, &body).await;
    match outcome {
        Ok(response) => response,
        Err((status, code, message)) => {
            release_webhook_id(&state, &project_ref, webhook_id).await;
            json_error(status, code, message)
        }
    }
}

async fn process_verified_hook(
    state: &ControlBffState,
    project_ref: &str,
    body: &[u8],
) -> Result<Response, (StatusCode, &'static str, String)> {
    let payload: Value = serde_json::from_slice(body).map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            "INVALID_SMS_HOOK_PAYLOAD",
            "SMS hook payload is invalid".to_owned(),
        )
    })?;
    if let Some(probe) = payload
        .get("supaoauth_hook_probe")
        .and_then(Value::as_object)
        .filter(|probe| !probe.is_empty())
    {
        let mut out = probe.clone();
        out.insert("verified".to_owned(), Value::Bool(true));
        out.insert(
            "protocol".to_owned(),
            Value::String("standard-webhooks-v1".to_owned()),
        );
        return Ok(Json(json!({ "supaoauth_hook_probe": Value::Object(out) })).into_response());
    }
    let auth = load_auth_object(state, project_ref).await;
    let raw_config = read_sms_config(&auth);
    if raw_config.provider != SMS_PROVIDER_TENCENT_CLOUD {
        return Err((
            StatusCode::BAD_GATEWAY,
            "SMS_PROVIDER_FAILED",
            "Tencent Cloud SMS is not configured".to_owned(),
        ));
    }
    let config = validate_tencent_sms_config(&raw_config)
        .map_err(|message| (StatusCode::BAD_GATEWAY, "SMS_PROVIDER_FAILED", message))?;
    let secret_id = read_control_secret_plain(
        state,
        project_ref,
        SMS_PROVIDER_SCOPE,
        TENCENT_SECRET_ID_NAME,
    )
    .await
    .unwrap_or_default();
    let secret_key = read_control_secret_plain(
        state,
        project_ref,
        SMS_PROVIDER_SCOPE,
        TENCENT_SECRET_KEY_NAME,
    )
    .await
    .unwrap_or_default();
    if secret_id.trim().is_empty() || secret_key.trim().is_empty() {
        return Err((
            StatusCode::BAD_GATEWAY,
            "SMS_PROVIDER_FAILED",
            "Tencent SMS credentials are missing".to_owned(),
        ));
    }
    let message = parse_tencent_sms_hook_payload(&payload).map_err(|error| {
        (
            StatusCode::BAD_REQUEST,
            "INVALID_SMS_HOOK_PAYLOAD",
            error.to_string(),
        )
    })?;
    match send_tencent_sms(SendTencentSmsInput {
        config,
        credentials: TencentSmsCredentials {
            secret_id,
            secret_key,
        },
        phone: message.phone,
        code: message.code,
        endpoint: Some(state.tencent_sms_endpoint.clone()),
        now: None,
    })
    .await
    {
        Ok(_) => Ok(Json(json!({})).into_response()),
        Err(error) => Err((
            StatusCode::BAD_GATEWAY,
            "SMS_PROVIDER_FAILED",
            format!("Unable to send the verification code: {error}"),
        )),
    }
}

#[cfg(test)]
#[path = "tencent_sms_tests.rs"]
mod tests;
