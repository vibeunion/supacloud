use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TencentSmsProviderRejection {
    pub http_status: u16,
    pub provider_code: Option<String>,
    pub provider_message: Option<String>,
    pub request_id: Option<String>,
    pub serial_no: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TencentSmsError {
    Config(String),
    InvalidPhone(String),
    InvalidCode(String),
    Provider(String),
    ProviderRejected(TencentSmsProviderRejection),
    Transport(String),
}

impl TencentSmsError {
    pub fn provider_rejection(&self) -> Option<&TencentSmsProviderRejection> {
        match self {
            Self::ProviderRejected(rej) => Some(rej),
            _ => None,
        }
    }

    pub fn provider_code(&self) -> Option<&str> {
        self.provider_rejection()
            .and_then(|rej| rej.provider_code.as_deref())
    }

    pub fn request_id(&self) -> Option<&str> {
        self.provider_rejection()
            .and_then(|rej| rej.request_id.as_deref())
    }
}

impl std::fmt::Display for TencentSmsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Config(m)
            | Self::InvalidPhone(m)
            | Self::InvalidCode(m)
            | Self::Provider(m)
            | Self::Transport(m) => f.write_str(m),
            Self::ProviderRejected(rej) => match rej.provider_code.as_deref() {
                Some(code) => write!(f, "Tencent SMS provider rejected the request ({code})"),
                None => f.write_str("Tencent SMS provider rejected the request"),
            },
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
    pub serial_no: Option<String>,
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

pub(super) fn record(value: &Value) -> &Map<String, Value> {
    static EMPTY: LazyLock<Map<String, Value>> = LazyLock::new(Map::new);
    value.as_object().unwrap_or(&EMPTY)
}

pub(super) fn string_value(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_owned()
}

pub(super) fn now_secs() -> i64 {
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

pub(super) fn otp_validity_from_value(value: Option<&Value>) -> Option<u32> {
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

pub(super) fn non_empty(value: &str) -> Option<String> {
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

pub(super) fn normalize_gotrue_phone(raw: &str) -> Result<String, TencentSmsHookPayloadError> {
    normalize_destination_phone(raw).map_err(|_| {
        TencentSmsHookPayloadError(
            "Tencent SMS hook payload must contain an E.164 phone number".to_owned(),
        )
    })
}

pub(super) fn extract_code(value: Option<&Value>) -> Option<String> {
    let text = string_value(value);
    if !text.is_empty() && OTP_PATTERN.is_match(&text) {
        Some(text)
    } else {
        None
    }
}

pub(super) fn code_from_content(value: Option<&Value>) -> Option<String> {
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

pub(super) fn hmac_sha256(key: &[u8], value: &str) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac key accepts any bytes");
    mac.update(value.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

pub(super) fn hmac_sha256_hex(key: &[u8], value: &str) -> String {
    hex::encode(hmac_sha256(key, value))
}

pub(super) fn utc_date_from_unix(timestamp: i64) -> String {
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

pub(super) fn endpoint_host_and_path(endpoint: &str) -> Result<(String, String), TencentSmsError> {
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
    let http_status = response.status().as_u16();
    let http_ok = response.status().is_success();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    let response_map = record(&body)
        .get("Response")
        .map(record)
        .cloned()
        .unwrap_or_default();
    let has_response = record(&body).contains_key("Response");
    let request_id = response_map
        .get("RequestId")
        .and_then(Value::as_str)
        .and_then(non_empty);
    let error_obj = response_map.get("Error").and_then(Value::as_object);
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
        let provider_code = error_obj
            .and_then(|err| err.get("Code"))
            .and_then(Value::as_str)
            .and_then(non_empty);
        let provider_message = error_obj
            .and_then(|err| err.get("Message"))
            .and_then(Value::as_str)
            .and_then(non_empty);
        return Err(TencentSmsError::ProviderRejected(
            TencentSmsProviderRejection {
                http_status,
                provider_code,
                provider_message,
                request_id,
                serial_no: None,
            },
        ));
    }
    let first_status = record(&send_status_set[0]);
    let status_code = first_status
        .get("Code")
        .and_then(Value::as_str)
        .unwrap_or("");
    let serial_no = first_status
        .get("SerialNo")
        .and_then(Value::as_str)
        .and_then(non_empty);
    if status_code != "Ok" {
        let provider_code = non_empty(status_code);
        let provider_message = first_status
            .get("Message")
            .and_then(Value::as_str)
            .and_then(non_empty);
        return Err(TencentSmsError::ProviderRejected(
            TencentSmsProviderRejection {
                http_status,
                provider_code,
                provider_message,
                request_id,
                serial_no,
            },
        ));
    }
    Ok(SendTencentSmsResult {
        request_id,
        serial_no,
    })
}

pub(super) fn hmac_sha256_bytes(key: &[u8], value: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac key accepts any bytes");
    mac.update(value);
    mac.finalize().into_bytes().to_vec()
}

pub(super) fn percent_encode_component(value: &str) -> String {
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

pub(super) fn api_base_url() -> String {
    std::env::var("SUPACLOUD_API_URL")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_owned())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "http://localhost:8000".to_owned())
}

/// Masks an E.164 or raw phone number for structured diagnostics so full
/// subscriber identities and OTP digits never appear in logs.
pub fn mask_sms_phone(phone: &str) -> String {
    let trimmed = phone.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 7 {
        return "***".to_owned();
    }
    let prefix_len = chars.len().saturating_sub(8).clamp(2, 6);
    let prefix: String = chars[..prefix_len].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}****{suffix}")
}

/// Maps a Tencent SMS runtime error onto GoTrue's `send_sms_hook` `HookError`
/// HTTP status code and a public-safe message.
pub fn classify_tencent_sms_hook_error(error: &TencentSmsError) -> (u16, &'static str) {
    match error {
        TencentSmsError::InvalidPhone(_) => {
            (422, "Unable to send verification SMS to this phone number")
        }
        TencentSmsError::ProviderRejected(rej) => {
            let code = rej.provider_code.as_deref().unwrap_or("");
            if code == "LimitExceeded"
                || code.starts_with("LimitExceeded.")
                || code == "RequestLimitExceeded"
                || code.starts_with("RequestLimitExceeded.")
            {
                (429, "SMS rate limit exceeded, please try again later")
            } else if matches!(
                code,
                "InvalidParameterValue.IncorrectPhoneNumber"
                    | "FailedOperation.PhoneNumberInBlacklist"
                    | "UnsupportedOperation"
                    | "UnsupportedOperation.ChineseMainland"
                    | "UnsupportedOperation.Global"
                    | "UnsupportedOperation.UnsupportedRegion"
            ) {
                (422, "Unable to send verification SMS to this phone number")
            } else {
                (500, "Unable to send the verification code")
            }
        }
        TencentSmsError::Config(_)
        | TencentSmsError::InvalidCode(_)
        | TencentSmsError::Provider(_)
        | TencentSmsError::Transport(_) => (500, "Unable to send the verification code"),
    }
}

/// Resolves GoTrue `GOTRUE_SMS_OTP_EXP` (in seconds) from a project's `auth`
/// configuration so GoTrue's OTP TTL matches `sms.otp_validity_minutes` rather
/// than falling back to GoTrue's 60-second upstream default.
pub fn resolve_gotrue_sms_otp_exp_seconds(auth: &Value) -> Option<u32> {
    let auth_map = record(auth);
    let sms = read_sms_config(auth);
    let explicit_exp = otp_validity_from_value(auth_map.get("sms_otp_exp"))
        .filter(|secs| (60..=3_600).contains(secs));
    if sms.provider == SMS_PROVIDER_TENCENT_CLOUD {
        if let Some(minutes) = sms
            .otp_validity_minutes
            .filter(|m| (OTP_VALIDITY_MINUTES_MIN..=OTP_VALIDITY_MINUTES_MAX).contains(m))
        {
            return Some(minutes.saturating_mul(60));
        }
        return Some(explicit_exp.unwrap_or(DEFAULT_OTP_VALIDITY_MINUTES * 60));
    }
    explicit_exp
}

fn quote_gotrue_env_value(label: &str, value: &str) -> Result<String, String> {
    if value.contains(['\r', '\n', '\0']) || value.chars().any(|c| c.is_control() && c != '\t') {
        return Err(format!("{label} contains an unsupported control character"));
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    Ok(out)
}

/// Renders systemd-safe GoTrue SMS & `send_sms_hook` runtime environment lines
/// (`GOTRUE_EXTERNAL_PHONE_ENABLED`, `GOTRUE_SMS_OTP_EXP`, and
/// `GOTRUE_HOOK_SEND_SMS_*`) from `projects.config->'auth'` and the decrypted
/// `send_sms_hook` control secret.
pub fn render_gotrue_sms_runtime_env_lines(
    auth: &Value,
    send_sms_hook_secret: Option<&str>,
) -> Result<Vec<String>, String> {
    let auth_map = record(auth);
    let sms = read_sms_config(auth);
    let hook = auth_map
        .get("hooks")
        .and_then(Value::as_object)
        .and_then(|hooks| hooks.get("send_sms_hook"))
        .and_then(Value::as_object);
    let hook_enabled = hook.and_then(|h| h.get("enabled")).and_then(Value::as_bool);
    let hook_uri = hook
        .and_then(|h| h.get("uri"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let hook_secret = send_sms_hook_secret
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut lines = Vec::new();
    let phone_enabled = auth_map
        .get("external_phone_enabled")
        .and_then(Value::as_bool)
        .or_else(|| {
            (sms.provider == SMS_PROVIDER_TENCENT_CLOUD && hook_enabled == Some(true))
                .then_some(true)
        });
    if let Some(enabled) = phone_enabled {
        lines.push(format!(
            "GOTRUE_EXTERNAL_PHONE_ENABLED={}",
            if enabled { "true" } else { "false" }
        ));
    }
    if let Some(exp_secs) = resolve_gotrue_sms_otp_exp_seconds(auth) {
        lines.push(format!("GOTRUE_SMS_OTP_EXP={exp_secs}"));
    }
    match hook_enabled {
        Some(true) => {
            if let (Some(uri), Some(secret)) = (hook_uri, hook_secret) {
                lines.push("GOTRUE_HOOK_SEND_SMS_ENABLED=true".to_owned());
                lines.push(format!(
                    "GOTRUE_HOOK_SEND_SMS_URI={}",
                    quote_gotrue_env_value("GOTRUE_HOOK_SEND_SMS_URI", uri)?
                ));
                lines.push(format!(
                    "GOTRUE_HOOK_SEND_SMS_SECRETS={}",
                    quote_gotrue_env_value("GOTRUE_HOOK_SEND_SMS_SECRETS", secret)?
                ));
            }
        }
        Some(false) => {
            lines.push("GOTRUE_HOOK_SEND_SMS_ENABLED=false".to_owned());
        }
        None => {}
    }
    Ok(lines)
}
