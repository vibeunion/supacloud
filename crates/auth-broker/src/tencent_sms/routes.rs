use super::provider::*;
use super::state::*;
use super::webhook::*;
use super::*;

pub(super) fn merge_string_field(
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

pub(super) fn merge_otp_validity_field(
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

pub(super) fn new_secret_from_body(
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

pub async fn get_auth_sms<S: AuthBrokerState>(
    State(state): State<Arc<S>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = state
        .authorize_project_route(&method, &uri, &headers, &project_ref)
        .await
    {
        return resp;
    }
    Json(read_config_response(&state, &project_ref).await).into_response()
}

pub async fn put_auth_sms<S: AuthBrokerState>(
    State(state): State<Arc<S>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = state
        .authorize_project_route(&method, &uri, &headers, &project_ref)
        .await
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
        let otp_exp_secs = validated
            .otp_validity_minutes
            .unwrap_or(DEFAULT_OTP_VALIDITY_MINUTES)
            .clamp(OTP_VALIDITY_MINUTES_MIN, OTP_VALIDITY_MINUTES_MAX)
            .saturating_mul(60);
        let mut hook = existing_hook;
        hook.insert("enabled".to_owned(), Value::Bool(true));
        hook.insert("uri".to_owned(), Value::String(hook_uri));
        persist_auth_sms(
            &state,
            &project_ref,
            &sms_value,
            &Value::Object(hook),
            true,
            Some(otp_exp_secs),
        )
        .await;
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
            None,
        )
        .await;
    }
    Json(read_config_response(&state, &project_ref).await).into_response()
}

pub async fn post_auth_sms_test<S: AuthBrokerState>(
    State(state): State<Arc<S>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = state
        .authorize_project_route(&method, &uri, &headers, &project_ref)
        .await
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
        endpoint: Some(state.tencent_sms_endpoint().to_owned()),
        now: None,
    })
    .await;
    let masked_phone = mask_sms_phone(&normalized_phone);
    match result {
        Ok(result) => {
            tracing::info!(
                project_ref = %project_ref,
                phone = %masked_phone,
                request_id = ?result.request_id,
                serial_no = ?result.serial_no,
                "Tencent Cloud SMS test delivered"
            );
            Json(json!({
                "ok": true,
                "project_ref": project_ref,
                "phone": normalized_phone,
                "request_id": result.request_id,
            }))
            .into_response()
        }
        Err(TencentSmsError::Config(message))
        | Err(TencentSmsError::InvalidPhone(message))
        | Err(TencentSmsError::InvalidCode(message)) => {
            json_error(StatusCode::BAD_REQUEST, "INVALID_SMS_CONFIG", message)
        }
        Err(TencentSmsError::ProviderRejected(rej)) => {
            tracing::warn!(
                project_ref = %project_ref,
                phone = %masked_phone,
                provider_http_status = rej.http_status,
                provider_code = ?rej.provider_code,
                provider_message = ?rej.provider_message,
                request_id = ?rej.request_id,
                serial_no = ?rej.serial_no,
                "Tencent Cloud SMS test rejected by provider"
            );
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({
                    "error": "Tencent Cloud SMS test failed",
                    "message": "Tencent Cloud SMS test failed",
                    "code": "SMS_PROVIDER_FAILED",
                    "provider_code": rej.provider_code,
                    "request_id": rej.request_id,
                })),
            )
                .into_response()
        }
        Err(TencentSmsError::Provider(reason)) | Err(TencentSmsError::Transport(reason)) => {
            tracing::warn!(
                project_ref = %project_ref,
                phone = %masked_phone,
                reason = %reason,
                "Tencent Cloud SMS test transport failure"
            );
            json_error(
                StatusCode::BAD_GATEWAY,
                "SMS_PROVIDER_FAILED",
                "Tencent Cloud SMS test failed",
            )
        }
    }
}

/// Builds GoTrue's HTTP Auth Hook `200 OK` JSON error envelope
/// (`{ "error": { "http_code": <code>, "message": "<msg>" } }`).
///
/// GoTrue (`supabase/auth` v2.x) parses structured HTTP hook errors only when
/// the hook endpoint responds with HTTP `200 OK` and `Content-Type: application/json`;
/// non-2xx responses (such as `502`) are converted by GoTrue into opaque
/// `500: Unexpected status code returned from hook` failures.
pub fn gotrue_hook_error_response(http_code: u16, message: impl Into<String>) -> Response {
    (
        StatusCode::OK,
        Json(json!({
            "error": {
                "http_code": http_code,
                "message": message.into(),
            }
        })),
    )
        .into_response()
}

pub(super) enum VerifiedHookFailure {
    Protocol(StatusCode, &'static str, String),
    HookError(u16, String),
}

pub async fn post_auth_sms_tencent_hook<S: AuthBrokerState>(
    State(state): State<Arc<S>>,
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
    let outcome = process_verified_hook(&state, &project_ref, webhook_id, &body).await;
    match outcome {
        Ok(response) => response,
        Err(VerifiedHookFailure::Protocol(status, code, message)) => {
            release_webhook_id(&state, &project_ref, webhook_id).await;
            json_error(status, code, message)
        }
        Err(VerifiedHookFailure::HookError(http_code, message)) => {
            release_webhook_id(&state, &project_ref, webhook_id).await;
            gotrue_hook_error_response(http_code, message)
        }
    }
}

pub(super) async fn process_verified_hook<S: AuthBrokerState>(
    state: &S,
    project_ref: &str,
    webhook_id: &str,
    body: &[u8],
) -> Result<Response, VerifiedHookFailure> {
    let payload: Value = serde_json::from_slice(body).map_err(|_| {
        VerifiedHookFailure::Protocol(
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
    let message = parse_tencent_sms_hook_payload(&payload).map_err(|error| {
        VerifiedHookFailure::Protocol(
            StatusCode::BAD_REQUEST,
            "INVALID_SMS_HOOK_PAYLOAD",
            error.to_string(),
        )
    })?;
    let masked_phone = mask_sms_phone(&message.phone);
    let auth = load_auth_object(state, project_ref).await;
    let raw_config = read_sms_config(&auth);
    if raw_config.provider != SMS_PROVIDER_TENCENT_CLOUD {
        tracing::warn!(
            project_ref = %project_ref,
            webhook_id = %webhook_id,
            phone = %masked_phone,
            hook_http_code = 500u16,
            "Tencent Cloud SMS hook invoked while provider is not configured"
        );
        return Err(VerifiedHookFailure::HookError(
            500,
            "Unable to send the verification code".to_owned(),
        ));
    }
    let config = validate_tencent_sms_config(&raw_config).map_err(|reason| {
        tracing::warn!(
            project_ref = %project_ref,
            webhook_id = %webhook_id,
            phone = %masked_phone,
            hook_http_code = 500u16,
            reason = %reason,
            "Tencent Cloud SMS hook has invalid configuration"
        );
        VerifiedHookFailure::HookError(500, "Unable to send the verification code".to_owned())
    })?;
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
        tracing::warn!(
            project_ref = %project_ref,
            webhook_id = %webhook_id,
            phone = %masked_phone,
            hook_http_code = 500u16,
            "Tencent Cloud SMS hook is missing provider credentials"
        );
        return Err(VerifiedHookFailure::HookError(
            500,
            "Unable to send the verification code".to_owned(),
        ));
    }
    match send_tencent_sms(SendTencentSmsInput {
        config,
        credentials: TencentSmsCredentials {
            secret_id,
            secret_key,
        },
        phone: message.phone,
        code: message.code,
        endpoint: Some(state.tencent_sms_endpoint().to_owned()),
        now: None,
    })
    .await
    {
        Ok(result) => {
            tracing::info!(
                project_ref = %project_ref,
                webhook_id = %webhook_id,
                phone = %masked_phone,
                request_id = ?result.request_id,
                serial_no = ?result.serial_no,
                "Tencent Cloud SMS hook delivered OTP"
            );
            Ok(Json(json!({})).into_response())
        }
        Err(error) => {
            let (hook_http_code, safe_message) = classify_tencent_sms_hook_error(&error);
            let rej = error.provider_rejection();
            tracing::warn!(
                project_ref = %project_ref,
                webhook_id = %webhook_id,
                phone = %masked_phone,
                hook_http_code,
                provider_http_status = ?rej.map(|r| r.http_status),
                provider_code = ?rej.and_then(|r| r.provider_code.as_deref()),
                provider_message = ?rej.and_then(|r| r.provider_message.as_deref()),
                request_id = ?rej.and_then(|r| r.request_id.as_deref()),
                serial_no = ?rej.and_then(|r| r.serial_no.as_deref()),
                error = %error,
                "Tencent Cloud SMS hook delivery failed"
            );
            Err(VerifiedHookFailure::HookError(
                hook_http_code,
                safe_message.to_owned(),
            ))
        }
    }
}
