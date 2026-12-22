use super::release::parse_multipart_upload;
use super::state::{
    decode_history_cursor, encode_active_for_checkpoint, encode_history_cursor,
    valid_history_timestamp, version_cmp,
};
use super::*;
use axum::extract::State as AxumState;
use axum::routing::post;
use std::sync::atomic::{AtomicUsize, Ordering};
use supacloud_meta_db::{
    ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
    MemoryAuditSink, StudioSessionManager,
};

type Captured = Arc<parking_lot::Mutex<Vec<(String, Value)>>>;

struct MockOpsd {
    base_url: String,
    captured: Captured,
    handle: tokio::task::JoinHandle<()>,
}

async fn mock_opsd_handler(
    AxumState((captured, active_reads, changes)): AxumState<(Captured, Arc<AtomicUsize>, bool)>,
    Path(action): Path<String>,
    Json(payload): Json<Value>,
) -> Response {
    captured.lock().push((action.clone(), payload));
    match action.as_str() {
        "application.active_read" => {
            let count = active_reads.fetch_add(1, Ordering::SeqCst);
            let activation_id = if changes && count > 0 {
                "22222222-2222-4222-8222-222222222222"
            } else {
                "11111111-1111-4111-8111-111111111111"
            };
            Json(json!({
                "ok": true,
                "result": {
                    "schema": "supacloud.application-active.v1",
                    "configurationId": "33333333-3333-4333-8333-333333333333",
                    "configurationDigest": "a".repeat(64),
                    "hosts": {"api": ["cq.example.test"]},
                    "runtime": {
                        "activationId": activation_id,
                        "bunVersion": "1.4.5",
                        "environmentId": "production",
                        "ports": {"api": 24964},
                        "release": {
                            "application_id": "qualification",
                            "created_at": "2026-12-22T14:30:40.757Z",
                            "manifest_sha256": "b".repeat(64),
                            "project_ref": "demo",
                            "release_id": "c".repeat(64),
                            "schema": "supacloud.application-release.v1",
                            "targets": [{"entrypoint": "bundle/index.js", "kind": "http", "name": "api", "object_id": "d".repeat(64)}]
                        }
                    }
                }
            }))
            .into_response()
        }
        "application.readiness_inspect" => Json(json!({
            "ok": true,
            "result": {
                "project_ref": "demo",
                "application_id": "qualification",
                "environment_id": "production",
                "release_id": "c".repeat(64),
                "activation_id": "11111111-1111-4111-8111-111111111111",
                "ready": true,
                "targets": [{"target": "api", "kind": "http", "unit": "app-api.service", "pid": 42, "invocation_id": null, "ready": true, "code": "ready"}]
            }
        }))
        .into_response(),
        "application.list_releases" => Json(json!({
            "ok": true,
            "result": {
                "project_ref": "demo",
                "application_id": "qualification",
                "releases": [],
                "next_cursor": null
            }
        }))
        .into_response(),
        "application.import_release" => Json(json!({
            "ok": true,
            "result": {
                "schema": "supacloud.application-release.v1",
                "project_ref": "demo",
                "application_id": "qualification",
                "release_id": "e".repeat(64),
                "manifest_sha256": "f".repeat(64),
                "created_at": "2026-12-22T14:30:40.757Z",
                "targets": [{
                    "name": "api",
                    "object_id": "d".repeat(64),
                    "kind": "http",
                    "entrypoint": "index.js"
                }]
            }
        }))
        .into_response(),
        _ => (
            StatusCode::NOT_FOUND,
            Json(json!({
                "ok": false,
                "code": "UNKNOWN_RELEASE_RPC_ACTION",
                "error_code": "UNKNOWN_RELEASE_RPC_ACTION",
                "error": "unknown",
                "message": "unknown"
            })),
        )
            .into_response(),
    }
}

async fn spawn_mock_opsd(changes: bool) -> MockOpsd {
    let captured: Captured = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let active_reads = Arc::new(AtomicUsize::new(0));
    let app = axum::Router::new()
        .route("/v1/ops/release-rpc/{action}", post(mock_opsd_handler))
        .with_state((Arc::clone(&captured), Arc::clone(&active_reads), changes));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock opsd");
    let addr = listener.local_addr().expect("mock addr");
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    MockOpsd {
        base_url: format!("http://{addr}"),
        captured,
        handle,
    }
}

fn test_state(opsd_url: &str) -> Arc<ControlBffState> {
    let sessions = StudioSessionManager::new(
        Arc::new(InMemoryStudioSessionStore::new()),
        "admin",
        "test-password",
    );
    let auth = ControlPlaneAuthResolver::new(
        Some("master-token".to_owned()),
        sessions,
        Arc::new(InMemoryProjectCatalogStore::default()),
    );
    Arc::new(ControlBffState::new(
        auth,
        None,
        Arc::new(MemoryAuditSink::new()),
        "0123456789abcdef0123456789abcdef",
        "edge-runtime",
        "http://127.0.0.1:9091",
        opsd_url,
    ))
}

fn admin_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        axum::http::HeaderValue::from_static("Bearer master-token"),
    );
    headers
}

fn uri(path_and_query: &str) -> Uri {
    Uri::builder()
        .scheme("http")
        .authority("localhost")
        .path_and_query(path_and_query)
        .build()
        .expect("uri")
}

async fn response_json(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("response body");
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

#[test]
fn canonical_json_and_application_resource_key_match_delivery_contract() {
    assert_eq!(
        canonical_json(&json!({"b": 1, "a": [true, null, "x"]})),
        r#"{"a":[true,null,"x"],"b":1}"#
    );
    let id = stable_sha256(&json!({
        "applicationId": "qualification",
        "environmentId": "production",
    }));
    let key = application_resource_key("qualification", "production");
    let encoded = key
        .strip_prefix("v1/application_release/")
        .expect("resource key prefix");
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(encoded.as_bytes())
        .expect("base64url resource id");
    assert_eq!(String::from_utf8(decoded).expect("hex id"), id);
}

#[test]
fn history_cursor_round_trip_and_scope_binding() {
    let completed_at = "2026-12-22T14:30:40.123456Z";
    let activation_id = "11111111-1111-4111-8111-111111111111";
    let cursor = encode_history_cursor(
        "demo",
        "qualification",
        "production",
        completed_at,
        activation_id,
    );
    let decoded = decode_history_cursor(&cursor, "demo", "qualification", "production")
        .expect("decode cursor");
    assert_eq!(decoded, (completed_at.to_owned(), activation_id.to_owned()));
    assert!(decode_history_cursor(&cursor, "other", "qualification", "production").is_err());
    assert!(decode_history_cursor("not-base64!", "demo", "qualification", "production").is_err());
}

#[test]
fn multipart_upload_parser_preserves_fields_and_files() {
    let boundary = "----supacloud-test-boundary";
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"manifest\"\r\n\r\n{{\"a\":1}}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"objects/abc/index.js\"; filename=\"index.js\"\r\nContent-Type: application/octet-stream\r\n\r\nabc\r\n--{boundary}--\r\n"
    );
    let parts = parse_multipart_upload(
        &format!("multipart/form-data; boundary={boundary}"),
        body.as_bytes(),
    )
    .expect("parse multipart");
    assert_eq!(parts.len(), 2);
    assert_eq!(parts["manifest"].filename, None);
    assert_eq!(parts["manifest"].content, b"{\"a\":1}");
    assert_eq!(
        parts["objects/abc/index.js"].filename.as_deref(),
        Some("index.js")
    );
    assert_eq!(parts["objects/abc/index.js"].content, b"abc");
    assert!(parse_multipart_upload("application/json", body.as_bytes()).is_err());
}

#[tokio::test]
async fn runtime_route_reads_active_and_reports_readiness() {
    let mock = spawn_mock_opsd(false).await;
    let state = test_state(&mock.base_url);
    let request_uri =
        uri("/v1/projects/demo/applications/qualification/environments/production/runtime");
    let response = try_dispatch_application_route(
        &state,
        "demo",
        "/qualification/environments/production/runtime",
        &Method::GET,
        &request_uri,
        &admin_headers(),
        Bytes::new(),
    )
    .await
    .expect("route matched");
    let (status, value) = response_json(response).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value["project_ref"], "demo");
    assert_eq!(
        value["configuration_id"],
        "33333333-3333-4333-8333-333333333333"
    );
    assert_eq!(value["readiness"]["ready"], true);
    let actions: Vec<String> = mock
        .captured
        .lock()
        .iter()
        .map(|(action, _)| action.clone())
        .collect();
    assert_eq!(
        actions,
        vec![
            "application.active_read",
            "application.readiness_inspect",
            "application.active_read"
        ]
    );
    mock.handle.abort();
}

#[tokio::test]
async fn runtime_route_detects_concurrent_activation_change() {
    let mock = spawn_mock_opsd(true).await;
    let state = test_state(&mock.base_url);
    let request_uri =
        uri("/v1/projects/demo/applications/qualification/environments/production/runtime");
    let response = try_dispatch_application_route(
        &state,
        "demo",
        "/qualification/environments/production/runtime",
        &Method::GET,
        &request_uri,
        &admin_headers(),
        Bytes::new(),
    )
    .await
    .expect("route matched");
    let (status, value) = response_json(response).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(value["code"], "APPLICATION_RUNTIME_CHANGED");
    mock.handle.abort();
}

#[tokio::test]
async fn release_list_validates_pagination_and_forwards_to_opsd() {
    let mock = spawn_mock_opsd(false).await;
    let state = test_state(&mock.base_url);
    let request_uri = uri(
        "/v1/projects/demo/applications/qualification/releases?limit=25&cursor=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    let response = try_dispatch_application_route(
        &state,
        "demo",
        "/qualification/releases",
        &Method::GET,
        &request_uri,
        &admin_headers(),
        Bytes::new(),
    )
    .await
    .expect("route matched");
    let (status, value) = response_json(response).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value["project_ref"], "demo");
    let captured = mock.captured.lock().clone();
    assert_eq!(captured.len(), 1);
    assert_eq!(captured[0].0, "application.list_releases");
    assert_eq!(captured[0].1["limit"], 25);
    assert_eq!(captured[0].1["cursor"], "a".repeat(64));
    let bad_uri = uri("/v1/projects/demo/applications/qualification/releases?cursor=short");
    let response = try_dispatch_application_route(
        &state,
        "demo",
        "/qualification/releases",
        &Method::GET,
        &bad_uri,
        &admin_headers(),
        Bytes::new(),
    )
    .await
    .expect("route matched");
    let (status, value) = response_json(response).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(value["code"], "APPLICATION_REQUEST_INVALID");
    mock.handle.abort();
}

#[tokio::test]
async fn upload_release_stages_in_shared_directory_and_imports_via_opsd() {
    static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = ENV_LOCK.lock().await;
    let root = tempfile::tempdir().expect("staging root");
    std::env::set_var("SUPACLOUD_CONTROL_BFF_UPLOAD_DIR", root.path());
    let mock = spawn_mock_opsd(false).await;
    let state = test_state(&mock.base_url);
    let object_id = "d".repeat(64);
    let manifest = json!({
        "schemaVersion": 1,
        "plan": { "targets": [{ "name": "api", "kind": "http" }] },
        "objects": [{
            "name": "api",
            "objectId": object_id,
            "entryKind": "executable",
            "files": [{ "path": "index.js", "bytes": 3 }]
        }]
    });
    let expected = json!({ "api": object_id });
    let boundary = "----supacloud-upload-test";
    let file_path = format!("objects/{object_id}/index.js");
    let body = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"manifest\"\r\n\r\n{}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"expected_objects\"\r\n\r\n{}\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"{file_path}\"; filename=\"index.js\"\r\nContent-Type: application/octet-stream\r\n\r\nabc\r\n--{boundary}--\r\n",
        manifest,
        expected
    );
    let mut headers = admin_headers();
    headers.insert(
        "content-type",
        axum::http::HeaderValue::from_str(&format!("multipart/form-data; boundary={boundary}"))
            .expect("content type"),
    );
    let request_uri = uri("/v1/projects/demo/applications/qualification/releases");
    let response = try_dispatch_application_route(
        &state,
        "demo",
        "/qualification/releases",
        &Method::POST,
        &request_uri,
        &headers,
        Bytes::from(body),
    )
    .await
    .expect("route matched");
    let (status, value) = response_json(response).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(value["release"]["release_id"], "e".repeat(64));
    let captured = mock.captured.lock().clone();
    assert_eq!(captured.len(), 1);
    assert_eq!(captured[0].0, "application.import_release");
    let manifest_path = captured[0].1["manifestPath"]
        .as_str()
        .expect("manifest path");
    assert!(manifest_path.starts_with(root.path().to_string_lossy().as_ref()));
    assert_eq!(captured[0].1["expectedObjects"]["api"], object_id);
    std::env::remove_var("SUPACLOUD_CONTROL_BFF_UPLOAD_DIR");
    mock.handle.abort();
}

#[tokio::test]
async fn deployment_protocol_requires_auth_and_returns_protocol_version() {
    let mock = spawn_mock_opsd(false).await;
    let state = test_state(&mock.base_url);
    let request_uri = uri("/v1/projects/demo/environments/production/deployments/protocol");
    let unauthorized = deployment_protocol(
        AxumState(Arc::clone(&state)),
        Path(("demo".to_owned(), "production".to_owned())),
        Method::GET,
        request_uri.clone(),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
    let response = deployment_protocol(
        AxumState(Arc::clone(&state)),
        Path(("demo".to_owned(), "production".to_owned())),
        Method::GET,
        request_uri,
        admin_headers(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("cache-control")
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
    let (_, value) = response_json(response).await;
    assert_eq!(value["protocol"], "supacloud.project-deployment.v1");
    mock.handle.abort();
}

fn valid_evidence_value() -> Value {
    json!({
        "schema": "supacloud.deployment-evidence.v1",
        "status": "incomplete",
        "recorded_at": "2026-12-22T14:30:40.123Z",
        "scope": {
            "project_ref": "demo",
            "application_id": "qualification",
            "environment_id": "production"
        },
        "source": {
            "commit_sha": null,
            "manifest_sha256": "a".repeat(64),
            "contract_schema": null,
            "environment_binding_version": null
        },
        "database": {
            "provider": "postgres",
            "version": "16.4",
            "topology": "single-node",
            "migration": {
                "status": "confirmed",
                "inventory_sha256": "b".repeat(64),
                "compatibility": "verified"
            },
            "backup": {
                "status": "confirmed",
                "latest_success_at": "2026-12-22T14:00:00.000Z",
                "freshness_seconds": 600
            },
            "recovery": {
                "status": "confirmed",
                "drill_id": "drill-1",
                "rpo_seconds": 60,
                "rto_seconds": 300
            }
        },
        "components": [
            {
                "name": "management-api",
                "version": "1.0.0",
                "status": "confirmed",
                "health_check": "GET /healthz",
                "checked_at": "2026-12-22T14:30:40.123Z"
            }
        ],
        "activation": {
            "release_id": "c".repeat(64),
            "configuration_id": "33333333-3333-4333-8333-333333333333",
            "activation_id": "11111111-1111-4111-8111-111111111111"
        },
        "health": {
            "status": "confirmed",
            "checked_at": "2026-12-22T14:30:40.123Z",
            "authenticated_smoke": "confirmed"
        },
        "rollback": {
            "release_id": null,
            "configuration_id": null,
            "status": "not-ready",
            "result": null
        },
        "notes": ["initial evidence"]
    })
}

#[test]
fn deployment_evidence_validation_enforces_closed_schema_and_derived_status() {
    let valid = valid_evidence_value();
    assert!(valid_deployment_evidence(&valid));

    let mut mismatch = valid.clone();
    mismatch["status"] = json!("confirmed");
    assert!(!valid_deployment_evidence(&mismatch));

    let mut extra = valid.clone();
    extra["unexpected"] = json!(true);
    assert!(!valid_deployment_evidence(&extra));

    let mut duplicate_components = valid.clone();
    let duplicate = duplicate_components["components"][0].clone();
    duplicate_components["components"]
        .as_array_mut()
        .unwrap()
        .push(duplicate);
    assert!(!valid_deployment_evidence(&duplicate_components));

    let mut bad_date = valid.clone();
    bad_date["recorded_at"] = json!("2026-02-30T14:30:40.123Z");
    assert!(!valid_deployment_evidence(&bad_date));

    let mut ready_rollback = valid;
    ready_rollback["rollback"] = json!({
        "release_id": "d".repeat(64),
        "configuration_id": "44444444-4444-4444-8444-444444444444",
        "status": "ready",
        "result": null
    });
    ready_rollback["status"] = json!("confirmed");
    assert!(valid_deployment_evidence(&ready_rollback));
}

#[test]
fn active_record_checkpoint_encoding_matches_delivery_wire_shape() {
    let active = json!({
        "schema": "supacloud.application-active.v1",
        "configurationId": "33333333-3333-4333-8333-333333333333",
        "configurationDigest": "a".repeat(64),
        "hosts": {"api": ["cq.example.test"]},
        "runtime": {
            "activationId": "11111111-1111-4111-8111-111111111111",
            "bunVersion": "1.4.5",
            "environmentId": "production",
            "ports": {"api": 24964},
            "release": {"release_id": "c".repeat(64)}
        }
    });
    let encoded = encode_active_for_checkpoint(&active).expect("encoded active");
    assert_eq!(
        encoded["hosts"],
        json!([{"target": "api", "hosts": ["cq.example.test"]}])
    );
    assert_eq!(
        encoded["runtime"]["ports"],
        json!([{"target": "api", "port": 24964}])
    );
    assert_eq!(encoded["runtime"]["release"]["release_id"], "c".repeat(64));
    assert!(valid_history_timestamp("2026-12-22T14:30:40.123456Z"));
    assert!(!valid_history_timestamp("2026-02-30T14:30:40.123456Z"));
    assert!(is_iso_millis_date("2026-12-22T14:30:40.123Z"));
    assert!(!is_iso_millis_date("2026-12-22T14:30:40.123456Z"));
}

#[test]
fn migration_archive_version_comparison_is_numeric() {
    assert_eq!(version_cmp("9", "10"), std::cmp::Ordering::Less);
    assert_eq!(version_cmp("100", "99"), std::cmp::Ordering::Greater);
    assert_eq!(version_cmp("7", "7"), std::cmp::Ordering::Equal);
}
