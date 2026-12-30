use super::provider::*;
use super::state::*;
use super::*;
use axum::http::HeaderValue;
use axum::routing::post;
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Default)]
struct TestMemory {
    auth_sms_configs: BTreeMap<String, Value>,
    auth_hooks: BTreeMap<String, BTreeMap<String, Value>>,
    control_secrets: BTreeMap<String, BTreeMap<(String, String), String>>,
    sms_hook_replays: BTreeMap<(String, String), u64>,
}

struct TestAuthBrokerState {
    secrets_encryption_key: String,
    tencent_sms_endpoint: String,
    mem: Mutex<TestMemory>,
}

impl AuthBrokerState for TestAuthBrokerState {
    async fn authorize_project_route(
        &self,
        _method: &Method,
        _uri: &Uri,
        headers: &HeaderMap,
        _project_ref: &str,
    ) -> Result<(), Response> {
        if headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            == Some("Bearer master-token")
        {
            Ok(())
        } else {
            Err(json_error(StatusCode::UNAUTHORIZED, "401", "unauthorized"))
        }
    }

    fn meta_pool(&self) -> Option<&MetaDbPool> {
        None
    }

    fn secrets_encryption_key(&self) -> &str {
        self.secrets_encryption_key.as_str()
    }

    fn tencent_sms_endpoint(&self) -> &str {
        self.tencent_sms_endpoint.as_str()
    }

    fn load_auth_sms_memory(
        &self,
        project_ref: &str,
    ) -> (Option<Value>, Option<Map<String, Value>>) {
        let mem = self.mem.lock();
        let sms = mem.auth_sms_configs.get(project_ref).cloned();
        let hooks = mem.auth_hooks.get(project_ref).map(|hooks| {
            hooks
                .iter()
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect::<Map<String, Value>>()
        });
        (sms, hooks)
    }

    fn persist_auth_sms_memory(&self, project_ref: &str, sms: &Value, hook: &Value) {
        let mut mem = self.mem.lock();
        mem.auth_sms_configs
            .insert(project_ref.to_owned(), sms.clone());
        mem.auth_hooks
            .entry(project_ref.to_owned())
            .or_default()
            .insert("send_sms_hook".to_owned(), hook.clone());
    }

    fn read_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
    ) -> Option<String> {
        self.mem
            .lock()
            .control_secrets
            .get(project_ref)
            .and_then(|secrets| secrets.get(&(scope.to_owned(), name.to_owned())))
            .cloned()
    }

    fn write_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
        value_encrypted: String,
    ) {
        self.mem
            .lock()
            .control_secrets
            .entry(project_ref.to_owned())
            .or_default()
            .insert((scope.to_owned(), name.to_owned()), value_encrypted);
    }

    fn with_sms_hook_replays<R>(
        &self,
        f: impl FnOnce(&mut BTreeMap<(String, String), u64>) -> R,
    ) -> R {
        let mut mem = self.mem.lock();
        f(&mut mem.sms_hook_replays)
    }
}

type CapturedRequests = Arc<parking_lot::Mutex<Vec<(HeaderMap, Value)>>>;

struct MockSmsServer {
    endpoint: String,
    requests: CapturedRequests,
    reject: Arc<AtomicBool>,
    custom_response: Arc<parking_lot::Mutex<Option<(StatusCode, Value)>>>,
    handle: tokio::task::JoinHandle<()>,
}

type MockState = (
    CapturedRequests,
    Arc<AtomicBool>,
    Arc<parking_lot::Mutex<Option<(StatusCode, Value)>>>,
);

async fn mock_sms_handler(
    State((requests, reject, custom_response)): State<MockState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    requests.lock().push((headers, parsed));
    if let Some((status, payload)) = custom_response.lock().clone() {
        return (status, Json(payload)).into_response();
    }
    if reject.load(Ordering::SeqCst) {
        return Json(json!({
            "Response": {
                "RequestId": "req-err-1",
                "Error": {
                    "Code": "FailedOperation.TemplateIncorrect",
                    "Message": "rejected by mock"
                },
                "SendStatusSet": []
            }
        }))
        .into_response();
    }
    Json(json!({
        "Response": {
            "RequestId": "request-1",
            "SendStatusSet": [{ "Code": "Ok", "SerialNo": "serial-1" }]
        }
    }))
    .into_response()
}

async fn spawn_mock_sms_server() -> MockSmsServer {
    let requests: CapturedRequests = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let reject = Arc::new(AtomicBool::new(false));
    let custom_response = Arc::new(parking_lot::Mutex::new(None));
    let app = axum::Router::new()
        .route("/", post(mock_sms_handler))
        .with_state((
            Arc::clone(&requests),
            Arc::clone(&reject),
            Arc::clone(&custom_response),
        ));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock SMS server");
    let addr = listener.local_addr().expect("mock addr");
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    MockSmsServer {
        endpoint: format!("http://{addr}/"),
        requests,
        reject,
        custom_response,
        handle,
    }
}

fn test_state_with_endpoint(endpoint: Option<&str>) -> Arc<TestAuthBrokerState> {
    Arc::new(TestAuthBrokerState {
        secrets_encryption_key: "0123456789abcdef0123456789abcdef".to_owned(),
        tencent_sms_endpoint: endpoint
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| "https://sms.tencentcloudapi.com/".to_owned()),
        mem: Mutex::new(TestMemory::default()),
    })
}

fn test_state() -> Arc<TestAuthBrokerState> {
    test_state_with_endpoint(None)
}

fn admin_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        HeaderValue::from_static("Bearer master-token"),
    );
    headers
}

fn sms_uri(project_ref: &str) -> Uri {
    Uri::builder()
        .scheme("http")
        .authority("localhost")
        .path_and_query(format!("/v1/projects/{project_ref}/auth/sms"))
        .build()
        .expect("sms uri")
}

async fn response_json(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("response body");
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

fn config_payload(provider: &str) -> Value {
    json!({
        "provider": provider,
        "region": "ap-guangzhou",
        "sms_sdk_app_id": "1400000000",
        "sign_name": "SupaCloud",
        "template_id": "1000001",
        "international_template_id": "2000002",
        "international_sign_name": "",
        "international_sender_id": "",
        "otp_validity_minutes": "5",
        "secret_id": "AKIDexample",
        "secret_key": "secret-key"
    })
}

fn base_config() -> TencentSmsConfig {
    TencentSmsConfig {
        provider: SMS_PROVIDER_TENCENT_CLOUD.to_owned(),
        region: "ap-guangzhou".to_owned(),
        sms_sdk_app_id: "1400000000".to_owned(),
        sign_name: "SupaCloud".to_owned(),
        template_id: "1000001".to_owned(),
        international_template_id: "2000002".to_owned(),
        international_sign_name: String::new(),
        international_sender_id: String::new(),
        otp_validity_minutes: None,
    }
}

fn credentials() -> TencentSmsCredentials {
    TencentSmsCredentials {
        secret_id: "AKIDexample".to_owned(),
        secret_key: "secret-key".to_owned(),
    }
}

fn sign_webhook_headers(secret: &str, webhook_id: &str, timestamp: i64, body: &[u8]) -> HeaderMap {
    let encoded = secret
        .strip_prefix("v1,whsec_")
        .expect("canonical hook secret");
    let key = BASE64_STANDARD.decode(encoded).expect("base64 hook key");
    let mut content = format!("{webhook_id}.{timestamp}.").into_bytes();
    content.extend_from_slice(body);
    let signature = BASE64_STANDARD.encode(hmac_sha256_bytes(&key, &content));
    let mut headers = HeaderMap::new();
    headers.insert("webhook-id", HeaderValue::from_str(webhook_id).unwrap());
    headers.insert(
        "webhook-timestamp",
        HeaderValue::from_str(&timestamp.to_string()).unwrap(),
    );
    headers.insert(
        "webhook-signature",
        HeaderValue::from_str(&format!("v1,{signature}")).unwrap(),
    );
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    headers
}

#[test]
fn reads_legacy_provider_and_validates_domestic_and_international_routes() {
    let legacy = read_sms_config(&json!({
        "sms": {
            "provider": "tencent",
            "sms_sdk_app_id": "1400000000",
            "sign_name": "SupaCloud",
            "template_id": "1000001"
        }
    }));
    assert_eq!(legacy.provider, SMS_PROVIDER_TENCENT_CLOUD);
    assert_eq!(legacy.region, "ap-guangzhou");

    let domestic_template_without_sign = TencentSmsConfig {
        sign_name: String::new(),
        template_id: "1000001".to_owned(),
        international_template_id: String::new(),
        ..base_config()
    };
    assert!(validate_tencent_sms_config(&domestic_template_without_sign)
        .unwrap_err()
        .contains("sign_name"));

    let international_only = TencentSmsConfig {
        sign_name: String::new(),
        template_id: String::new(),
        ..base_config()
    };
    let validated = validate_tencent_sms_config(&international_only).expect("intl only");
    assert_eq!(validated.international_template_id, "2000002");

    let neither_route = TencentSmsConfig {
        sign_name: String::new(),
        template_id: String::new(),
        international_template_id: String::new(),
        ..base_config()
    };
    assert!(validate_tencent_sms_config(&neither_route).is_err());
}

#[test]
fn builds_tc3_hmac_sha256_authorization_header() {
    let signed = build_tencent_sms_authorization(
        "AKIDexample",
        "secret-key",
        r#"{"test":true}"#,
        1_700_000_000,
        TENCENT_SMS_ENDPOINT,
    )
    .expect("signed");
    assert!(signed
        .authorization
        .starts_with("TC3-HMAC-SHA256 Credential=AKIDexample/2023-11-14/sms/tc3_request"));
    assert!(signed
        .authorization
        .contains("SignedHeaders=content-type;host"));
    assert_eq!(
        signed.headers.get("X-TC-Action").map(String::as_str),
        Some("SendSms")
    );
    assert_eq!(
        signed.headers.get("X-TC-Version").map(String::as_str),
        Some("2021-01-11")
    );
    assert_eq!(
        signed.headers.get("Host").map(String::as_str),
        Some("sms.tencentcloudapi.com")
    );
    assert_eq!(
        signed.headers.get("X-TC-Timestamp").map(String::as_str),
        Some("1700000000")
    );
}

#[test]
fn normalizes_korean_numbers_with_and_without_trunk_zero() {
    assert_eq!(
        normalize_destination_phone("+821012345678").unwrap(),
        "+821012345678"
    );
    assert_eq!(
        normalize_destination_phone("821012345678").unwrap(),
        "+821012345678"
    );
    assert_eq!(
        normalize_destination_phone("8201012345678").unwrap(),
        "+821012345678"
    );
    assert_eq!(
        normalize_destination_phone("+8201012345678").unwrap(),
        "+821012345678"
    );
    assert_eq!(
        normalize_destination_phone("+8613800138000").unwrap(),
        "+8613800138000"
    );
    assert!(normalize_destination_phone("+8601012345678").is_err());
    assert!(normalize_destination_phone("+82001012345678").is_err());
    assert!(normalize_destination_phone("+82212345678").is_err());
}

#[test]
fn normalizes_international_trunk_zero_for_supported_regions() {
    for (raw, expected) in [
        ("8860912345678", "+886912345678"),
        ("8201012345678", "+821012345678"),
        ("+8109012345678", "+819012345678"),
        ("600123456789", "+60123456789"),
        ("+610412345678", "+61412345678"),
        ("4407911123456", "+447911123456"),
        ("+49015112345678", "+4915112345678"),
        ("+330612345678", "+33612345678"),
    ] {
        assert_eq!(
            normalize_destination_phone(raw).unwrap(),
            expected,
            "raw={raw}"
        );
    }
    // Italy keeps its leading 0 after the +39 country code.
    assert_eq!(
        normalize_destination_phone("+390612345678").unwrap(),
        "+390612345678"
    );
    // Double zero must not be treated as a single trunk prefix.
    assert!(normalize_destination_phone("+81009012345678").is_err());
}

#[tokio::test]
async fn domestic_86_uses_domestic_sign_and_template_without_sender_id() {
    let mock = spawn_mock_sms_server().await;
    let result = send_tencent_sms(SendTencentSmsInput {
        config: base_config(),
        credentials: credentials(),
        phone: "+8613800138000".to_owned(),
        code: "123456".to_owned(),
        endpoint: Some(mock.endpoint.clone()),
        now: Some(1_700_000_000),
    })
    .await
    .expect("send domestic");
    assert_eq!(result.request_id.as_deref(), Some("request-1"));
    let requests = mock.requests.lock().clone();
    assert_eq!(requests.len(), 1);
    let (headers, body) = &requests[0];
    let body = body.as_object().expect("json body");
    assert_eq!(body.get("SmsSdkAppId"), Some(&json!("1400000000")));
    assert_eq!(body.get("SignName"), Some(&json!("SupaCloud")));
    assert_eq!(body.get("TemplateId"), Some(&json!("1000001")));
    assert_eq!(body.get("TemplateParamSet"), Some(&json!(["123456"])));
    assert_eq!(body.get("PhoneNumberSet"), Some(&json!(["+8613800138000"])));
    assert!(!body.contains_key("SenderId"));
    assert_eq!(
        headers.get("authorization").and_then(|v| v.to_str().ok()),
        headers.get("Authorization").and_then(|v| v.to_str().ok())
    );
    assert!(headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .starts_with("TC3-HMAC-SHA256 Credential=AKIDexample/2023-11-14/sms/tc3_request"));
    assert_eq!(
        headers.get("x-tc-version").and_then(|v| v.to_str().ok()),
        Some("2021-01-11")
    );
    mock.handle.abort();
}

#[tokio::test]
async fn korean_82_routes_to_international_template_without_sign_or_sender_id() {
    let mock = spawn_mock_sms_server().await;
    let config = TencentSmsConfig {
        otp_validity_minutes: Some(5),
        ..base_config()
    };
    for raw_phone in ["+821012345678", "8201012345678"] {
        let result = send_tencent_sms(SendTencentSmsInput {
            config: config.clone(),
            credentials: credentials(),
            phone: raw_phone.to_owned(),
            code: "654321".to_owned(),
            endpoint: Some(mock.endpoint.clone()),
            now: Some(1_700_000_000),
        })
        .await
        .expect("send international");
        assert_eq!(result.request_id.as_deref(), Some("request-1"));
    }
    let requests = mock.requests.lock().clone();
    assert_eq!(requests.len(), 2);
    for (_, body) in &requests {
        let body = body.as_object().expect("json body");
        assert_eq!(body.get("TemplateId"), Some(&json!("2000002")));
        assert_eq!(body.get("PhoneNumberSet"), Some(&json!(["+821012345678"])));
        assert_eq!(body.get("TemplateParamSet"), Some(&json!(["654321", "5"])));
        assert!(!body.contains_key("SignName"));
        assert!(!body.contains_key("SenderId"));
    }
    mock.handle.abort();
}

#[tokio::test]
async fn international_sign_and_sender_are_included_only_when_configured() {
    let mock = spawn_mock_sms_server().await;
    let config = TencentSmsConfig {
        international_sign_name: "SupaCloud Intl".to_owned(),
        international_sender_id: "SupaCloud".to_owned(),
        ..base_config()
    };
    send_tencent_sms(SendTencentSmsInput {
        config,
        credentials: credentials(),
        phone: "+85250123456".to_owned(),
        code: "123456".to_owned(),
        endpoint: Some(mock.endpoint.clone()),
        now: Some(1_700_000_000),
    })
    .await
    .expect("send hk");
    let requests = mock.requests.lock().clone();
    let body = requests[0].1.as_object().expect("json body");
    assert_eq!(body.get("TemplateId"), Some(&json!("2000002")));
    assert_eq!(body.get("SignName"), Some(&json!("SupaCloud Intl")));
    assert_eq!(body.get("SenderId"), Some(&json!("SupaCloud")));
    mock.handle.abort();
}

#[tokio::test]
async fn rejects_international_destination_without_international_template() {
    let mock = spawn_mock_sms_server().await;
    let config = TencentSmsConfig {
        international_template_id: String::new(),
        ..base_config()
    };
    let error = send_tencent_sms(SendTencentSmsInput {
        config,
        credentials: credentials(),
        phone: "+821012345678".to_owned(),
        code: "123456".to_owned(),
        endpoint: Some(mock.endpoint.clone()),
        now: Some(1_700_000_000),
    })
    .await
    .expect_err("must reject international without template");
    assert!(error.to_string().contains("international_template_id"));
    assert!(mock.requests.lock().is_empty());
    mock.handle.abort();
}

#[tokio::test]
async fn config_persists_dual_templates_and_disabling_preserves_secrets() {
    let state = test_state();
    let project_ref = "smsdemo";
    let uri = sms_uri(project_ref);
    let (status, saved) = response_json(
        put_auth_sms(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::PUT,
            uri.clone(),
            admin_headers(),
            Json(config_payload(SMS_PROVIDER_TENCENT_CLOUD)),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["provider"], json!("tencent_cloud"));
    assert_eq!(saved["enabled"], json!(true));
    assert_eq!(saved["international_template_id"], json!("2000002"));
    assert_eq!(saved["international_sign_name"], json!(""));
    assert_eq!(saved["international_sender_id"], json!(""));
    assert_eq!(saved["otp_validity_minutes"], json!(5));
    assert_eq!(saved["secret_id_configured"], json!(true));
    assert_eq!(saved["secret_key_configured"], json!(true));
    assert_eq!(saved["hook_configured"], json!(true));

    {
        let mem = state.mem.lock();
        let hook = mem
            .auth_hooks
            .get(project_ref)
            .and_then(|hooks| hooks.get("send_sms_hook"))
            .expect("send_sms hook persisted");
        assert_eq!(hook["enabled"], json!(true));
        assert!(hook["uri"]
            .as_str()
            .unwrap_or("")
            .ends_with(&format!("/v1/projects/{project_ref}/auth/sms/tencent")));
    }

    let (status, fetched) = response_json(
        get_auth_sms(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::GET,
            uri.clone(),
            admin_headers(),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fetched["international_template_id"], json!("2000002"));

    let (status, disabled) = response_json(
        put_auth_sms(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::PUT,
            uri,
            admin_headers(),
            Json(json!({ "provider": "none" })),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(disabled["provider"], json!("none"));
    assert_eq!(disabled["enabled"], json!(false));
    assert_eq!(disabled["secret_id_configured"], json!(true));
    assert_eq!(disabled["secret_key_configured"], json!(true));
    assert_eq!(disabled["hook_configured"], json!(true));
    let mem = state.mem.lock();
    let hook = mem
        .auth_hooks
        .get(project_ref)
        .and_then(|hooks| hooks.get("send_sms_hook"))
        .expect("hook remains stored");
    assert_eq!(hook["enabled"], json!(false));
    let secrets = mem.control_secrets.get(project_ref).expect("secrets kept");
    assert!(secrets.contains_key(&(
        SMS_PROVIDER_SCOPE.to_owned(),
        TENCENT_SECRET_ID_NAME.to_owned()
    )));
    assert!(secrets.contains_key(&(
        SMS_PROVIDER_SCOPE.to_owned(),
        TENCENT_SECRET_KEY_NAME.to_owned()
    )));
}

#[tokio::test]
async fn config_put_rejects_incomplete_routes_and_missing_credentials() {
    let state = test_state();
    let project_ref = "smsinvalid";
    let uri = sms_uri(project_ref);
    let mut payload = config_payload(SMS_PROVIDER_TENCENT_CLOUD);
    payload["international_template_id"] = json!("");
    payload["sign_name"] = json!("");
    let (status, body) = response_json(
        put_auth_sms(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::PUT,
            uri.clone(),
            admin_headers(),
            Json(payload),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], json!("INVALID_SMS_CONFIG"));

    let mut payload = config_payload(SMS_PROVIDER_TENCENT_CLOUD);
    payload["secret_id"] = json!("");
    payload["secret_key"] = json!("");
    let (status, _) = response_json(
        put_auth_sms(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::PUT,
            uri,
            admin_headers(),
            Json(payload),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn test_send_uses_saved_config_and_maps_provider_rejection_to_502() {
    let mock = spawn_mock_sms_server().await;
    let state = test_state_with_endpoint(Some(&mock.endpoint));
    let project_ref = "smstest";
    let uri = sms_uri(project_ref);
    let (status, _) = response_json(
        put_auth_sms(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::PUT,
            uri.clone(),
            admin_headers(),
            Json(config_payload(SMS_PROVIDER_TENCENT_CLOUD)),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = response_json(
        post_auth_sms_test(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::POST,
            uri.clone(),
            admin_headers(),
            Json(json!({ "phone": "+8613800138000" })),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], json!(true));
    assert_eq!(body["request_id"], json!("request-1"));
    let first_body = mock.requests.lock()[0].1.clone();
    assert_eq!(first_body["TemplateParamSet"], json!(["123456", "5"]));

    mock.reject.store(true, Ordering::SeqCst);
    let (status, body) = response_json(
        post_auth_sms_test(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::POST,
            uri.clone(),
            admin_headers(),
            Json(json!({ "phone": "+821012345678" })),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(body["code"], json!("SMS_PROVIDER_FAILED"));
    assert_eq!(
        body["provider_code"],
        json!("FailedOperation.TemplateIncorrect")
    );
    assert_eq!(body["request_id"], json!("req-err-1"));

    let (status, body) = response_json(
        post_auth_sms_test(
            State(Arc::clone(&state)),
            Path("unconfigured".to_owned()),
            Method::POST,
            sms_uri("unconfigured"),
            admin_headers(),
            Json(json!({ "phone": "+8613800138000" })),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], json!("INVALID_SMS_CONFIG"));
    mock.handle.abort();
}

async fn configured_webhook_state(
    endpoint: &str,
) -> (Arc<TestAuthBrokerState>, &'static str, String) {
    let state = test_state_with_endpoint(Some(endpoint));
    let project_ref = "smshook";
    let uri = sms_uri(project_ref);
    let (status, _) = response_json(
        put_auth_sms(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::PUT,
            uri,
            admin_headers(),
            Json(config_payload(SMS_PROVIDER_TENCENT_CLOUD)),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let hook_secret = read_control_secret_plain(
        &state,
        project_ref,
        AUTH_HOOK_SCOPE,
        SEND_SMS_HOOK_SECRET_NAME,
    )
    .await
    .expect("hook secret");
    (state, project_ref, hook_secret)
}

#[tokio::test]
async fn hook_verifies_signature_routes_korea_and_blocks_replay() {
    let mock = spawn_mock_sms_server().await;
    let (state, project_ref, hook_secret) = configured_webhook_state(&mock.endpoint).await;
    let now = now_secs();
    let payload = json!({
        "sms": { "phone": "8201012345678", "otp": "123456" },
        "user": { "phone": "8613800138000" }
    });
    let body = serde_json::to_vec(&payload).unwrap();
    let headers = sign_webhook_headers(&hook_secret, "hook-1", now, &body);

    // Wrong signature/timestamp are rejected before replay consumption or sending.
    let tampered = sign_webhook_headers(&hook_secret, "hook-1", now, b"{\"sms\":{}}");
    let (status, error) = response_json(
        post_auth_sms_tencent_hook(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            tampered,
            Bytes::from(body.clone()),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(error["code"], json!("INVALID_AUTH_HOOK"));

    let expired_headers = sign_webhook_headers(&hook_secret, "hook-expired", now - 601, &body);
    let (status, _) = response_json(
        post_auth_sms_tencent_hook(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            expired_headers,
            Bytes::from(body.clone()),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(mock.requests.lock().is_empty());

    let (status, response) = response_json(
        post_auth_sms_tencent_hook(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            headers,
            Bytes::from(body.clone()),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(response, json!({}));
    let requests = mock.requests.lock().clone();
    assert_eq!(requests.len(), 1);
    let sent = requests[0].1.as_object().expect("json body");
    assert_eq!(sent.get("TemplateId"), Some(&json!("2000002")));
    assert_eq!(sent.get("PhoneNumberSet"), Some(&json!(["+821012345678"])));
    assert!(!sent.contains_key("SignName"));

    // Replaying the same webhook id returns 409 without sending a second SMS.
    let replay_headers = sign_webhook_headers(&hook_secret, "hook-1", now, &body);
    let (status, error) = response_json(
        post_auth_sms_tencent_hook(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            replay_headers,
            Bytes::from(body.clone()),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(error["code"], json!("WEBHOOK_REPLAY"));
    assert_eq!(mock.requests.lock().len(), 1);
    mock.handle.abort();
}

#[tokio::test]
async fn hook_releases_replay_lock_when_delivery_fails() {
    let mock = spawn_mock_sms_server().await;
    let (state, project_ref, hook_secret) = configured_webhook_state(&mock.endpoint).await;
    let now = now_secs();
    let body = serde_json::to_vec(&json!({
        "sms": { "otp": "654321", "phone": "8613800138000" }
    }))
    .unwrap();
    mock.reject.store(true, Ordering::SeqCst);
    let (status, error) = response_json(
        post_auth_sms_tencent_hook(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            sign_webhook_headers(&hook_secret, "hook-retry", now, &body),
            Bytes::from(body.clone()),
        )
        .await,
    )
    .await;
    // GoTrue HTTP hooks require 200 OK with `{ "error": { "http_code", "message" } }`
    // rather than HTTP 502, while releasing the replay guard for retries.
    assert_eq!(status, StatusCode::OK);
    assert_eq!(error["error"]["http_code"], json!(500));
    assert_eq!(
        error["error"]["message"],
        json!("Unable to send the verification code")
    );

    mock.reject.store(false, Ordering::SeqCst);
    let (status, ok_body) = response_json(
        post_auth_sms_tencent_hook(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            sign_webhook_headers(&hook_secret, "hook-retry", now, &body),
            Bytes::from(body),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(ok_body, json!({}));
    assert_eq!(mock.requests.lock().len(), 2);
    mock.handle.abort();
}

#[tokio::test]
async fn hook_rejects_bad_payload_and_answers_probe_without_sending() {
    let mock = spawn_mock_sms_server().await;
    let (state, project_ref, hook_secret) = configured_webhook_state(&mock.endpoint).await;
    let now = now_secs();

    let bad_body = serde_json::to_vec(&json!({
        "sms": { "otp": "123456", "phone": "012345678901" }
    }))
    .unwrap();
    let (status, error) = response_json(
        post_auth_sms_tencent_hook(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            sign_webhook_headers(&hook_secret, "hook-bad", now, &bad_body),
            Bytes::from(bad_body),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], json!("INVALID_SMS_HOOK_PAYLOAD"));

    let probe_body = serde_json::to_vec(&json!({
            "supaoauth_hook_probe": { "version": 1, "project_ref": project_ref, "hook_name": "send-sms" }
        }))
        .unwrap();
    let (status, probe) = response_json(
        post_auth_sms_tencent_hook(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            sign_webhook_headers(&hook_secret, "hook-probe", now, &probe_body),
            Bytes::from(probe_body),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(probe["supaoauth_hook_probe"]["verified"], json!(true));
    assert_eq!(
        probe["supaoauth_hook_probe"]["protocol"],
        json!("standard-webhooks-v1")
    );
    assert!(mock.requests.lock().is_empty());
    mock.handle.abort();
}

#[test]
fn builds_hook_uri_with_percent_encoding() {
    assert_eq!(
        build_send_sms_hook_uri("https://api.example.com/", "demo"),
        "https://api.example.com/v1/projects/demo/auth/sms/tencent"
    );
    assert_eq!(
        build_send_sms_hook_uri("https://api.example.com", "a/b"),
        "https://api.example.com/v1/projects/a%2Fb/auth/sms/tencent"
    );
}

#[tokio::test]
async fn hook_maps_tencent_rate_limit_to_gotrue_200_error_429_and_invalid_phone_to_422() {
    let mock = spawn_mock_sms_server().await;
    let (state, project_ref, hook_secret) = configured_webhook_state(&mock.endpoint).await;
    let now = now_secs();
    let body = serde_json::to_vec(&json!({
        "sms": { "otp": "654321", "phone": "8613800138000" }
    }))
    .unwrap();

    *mock.custom_response.lock() = Some((
        StatusCode::OK,
        json!({
            "Response": {
                "RequestId": "req-limit-1",
                "SendStatusSet": [{
                    "SerialNo": "5000:10456",
                    "PhoneNumber": "+8613800138000",
                    "Fee": 0,
                    "Code": "LimitExceeded.PhoneNumberDailyLimit",
                    "Message": "the number of sms messages sent from a single mobile number every day exceeds the upper limit"
                }]
            }
        }),
    ));
    let (status, rate_err) = response_json(
        post_auth_sms_tencent_hook(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            sign_webhook_headers(&hook_secret, "hook-limit-1", now, &body),
            Bytes::from(body.clone()),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rate_err["error"]["http_code"], json!(429));
    assert_eq!(
        rate_err["error"]["message"],
        json!("SMS rate limit exceeded, please try again later")
    );

    *mock.custom_response.lock() = Some((
        StatusCode::OK,
        json!({
            "Response": {
                "RequestId": "req-phone-1",
                "SendStatusSet": [{
                    "Code": "InvalidParameterValue.IncorrectPhoneNumber",
                    "Message": "incorrect phone number"
                }]
            }
        }),
    ));
    let (status, phone_err) = response_json(
        post_auth_sms_tencent_hook(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            sign_webhook_headers(&hook_secret, "hook-limit-1", now, &body),
            Bytes::from(body),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(phone_err["error"]["http_code"], json!(422));
    assert_eq!(
        phone_err["error"]["message"],
        json!("Unable to send verification SMS to this phone number")
    );
    mock.handle.abort();
}

#[test]
fn masks_phone_numbers_without_exposing_full_subscriber_digits() {
    let masked_cn = mask_sms_phone("+8613800138000");
    assert_eq!(masked_cn, "+86138****8000");
    assert!(!masked_cn.contains("13800138000"));
    assert_eq!(mask_sms_phone("+821012345678"), "+8210****5678");
    assert_eq!(mask_sms_phone("+85291234567"), "+852****4567");
    assert_eq!(mask_sms_phone("12345"), "***");
}

#[test]
fn derives_gotrue_sms_otp_exp_and_hook_runtime_env_lines() {
    let uri = build_send_sms_hook_uri("http://localhost:8000", "demo");
    let auth_5m = json!({
        "external_phone_enabled": true,
        "sms": {
            "provider": "tencent_cloud",
            "otp_validity_minutes": 5
        },
        "hooks": {
            "send_sms_hook": {
                "enabled": true,
                "uri": uri
            }
        }
    });
    assert_eq!(resolve_gotrue_sms_otp_exp_seconds(&auth_5m), Some(300));
    let lines = render_gotrue_sms_runtime_env_lines(
        &auth_5m,
        Some("v1,whsec_dGVzdHNlY3JldGtleTEyMzQ1Njc4OTA="),
    )
    .expect("render sms env lines");
    assert_eq!(
        lines,
        vec![
            "GOTRUE_EXTERNAL_PHONE_ENABLED=true".to_owned(),
            "GOTRUE_SMS_OTP_EXP=300".to_owned(),
            "GOTRUE_HOOK_SEND_SMS_ENABLED=true".to_owned(),
            format!("GOTRUE_HOOK_SEND_SMS_URI=\"{uri}\""),
            r#"GOTRUE_HOOK_SEND_SMS_SECRETS="v1,whsec_dGVzdHNlY3JldGtleTEyMzQ1Njc4OTA=""#
                .to_owned(),
        ]
    );

    // Unset otp_validity_minutes under active Tencent SMS defaults to 300s (5m) rather than 60s.
    let auth_default = json!({
        "sms": { "provider": "tencent_cloud" }
    });
    assert_eq!(resolve_gotrue_sms_otp_exp_seconds(&auth_default), Some(300));

    // Disabled provider disables send_sms_hook and omits Tencent default OTP exp.
    let auth_disabled = json!({
        "external_phone_enabled": false,
        "sms": { "provider": "none", "otp_validity_minutes": 5 },
        "hooks": { "send_sms_hook": { "enabled": false } }
    });
    assert_eq!(resolve_gotrue_sms_otp_exp_seconds(&auth_disabled), None);
    assert_eq!(
        render_gotrue_sms_runtime_env_lines(&auth_disabled, None).unwrap(),
        vec![
            "GOTRUE_EXTERNAL_PHONE_ENABLED=false",
            "GOTRUE_HOOK_SEND_SMS_ENABLED=false",
        ]
    );

    // Control characters in hook secrets are rejected fail-closed.
    assert!(render_gotrue_sms_runtime_env_lines(&auth_5m, Some("v1,whsec_bad\nINJECT=1")).is_err());
}
