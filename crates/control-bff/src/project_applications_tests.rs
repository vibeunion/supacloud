use super::allocation::allocation_request_fingerprint;
use super::evidence::*;
use super::release::parse_multipart_upload;
use super::state::{
    decode_active_from_checkpoint, decode_history_cursor, encode_active_for_checkpoint,
    encode_history_cursor, valid_history_timestamp, version_cmp,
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
    captured.lock().push((action.clone(), payload.clone()));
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
        "application.import_release" | "application.import_tar_zst" => Json(json!({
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
                    "entrypoint": "bundle/index.js"
                }]
            }
        }))
        .into_response(),
        "application.export_tar_zst" => {
            let payload_bytes = b"fake-zstd-tar-payload";
            let sha = sha256_hex(payload_bytes);
            Json(json!({
                "ok": true,
                "result": {
                    "release": {
                        "schema": "supacloud.application-release.v1",
                        "project_ref": "demo",
                        "application_id": "qualification",
                        "release_id": "e".repeat(64),
                        "manifest_sha256": "f".repeat(64),
                        "created_at": "2026-12-22T14:30:40.757Z",
                        "targets": []
                    },
                    "archiveSha256": sha,
                    "archiveBytes": payload_bytes.len(),
                    "archiveBase64": base64::engine::general_purpose::STANDARD.encode(payload_bytes),
                }
            }))
            .into_response()
        }
        "application.read_release" => {
            let p = payload.get("projectRef").and_then(Value::as_str).unwrap_or("");
            let a = payload.get("applicationId").and_then(Value::as_str).unwrap_or("");
            let r = payload.get("releaseId").and_then(Value::as_str).unwrap_or("");
            if p == "prod" {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({
                        "ok": false,
                        "code": "APPLICATION_RELEASE_NOT_FOUND",
                        "error": "not found",
                        "message": "not found"
                    })),
                )
                    .into_response();
            }
            Json(json!({
                "ok": true,
                "result": {
                    "schema": "supacloud.application-release.v1",
                    "project_ref": p,
                    "application_id": a,
                    "release_id": r,
                    "manifest_sha256": "f".repeat(64),
                    "created_at": "2026-12-22T14:30:40.757Z",
                    "targets": []
                }
            }))
            .into_response()
        }
        "application.transfer_release" => {
            let src_p = payload.get("sourceProjectRef").and_then(Value::as_str).unwrap_or("demo");
            let dst_p = payload.get("projectRef").and_then(Value::as_str).unwrap_or("prod");
            let a = payload.get("applicationId").and_then(Value::as_str).unwrap_or("qualification");
            let src_r = payload.get("releaseId").and_then(Value::as_str).unwrap_or("");
            let manifest_sha = "f".repeat(64);
            let cand_id = stable_sha256(&json!({
                "application_id": a,
                "manifest_sha256": manifest_sha,
                "project_ref": dst_p,
                "schema": "supacloud.application-release.v1",
            }));
            Json(json!({
                "ok": true,
                "result": {
                    "schema": "supacloud.application-release-transfer-result.v1",
                    "project_ref": dst_p,
                    "application_id": a,
                    "source": {
                        "project_ref": src_p,
                        "release_id": src_r,
                        "manifest_sha256": manifest_sha,
                    },
                    "candidate_release_id": cand_id,
                    "release": {
                        "schema": "supacloud.application-release.v1",
                        "project_ref": dst_p,
                        "application_id": a,
                        "release_id": cand_id,
                        "manifest_sha256": manifest_sha,
                        "created_at": "2026-12-22T14:30:40.757Z",
                        "targets": []
                    },
                    "activation_performed": false,
                }
            }))
            .into_response()
        }
        "application.run_pre_cutover_hook" => Json(json!({
            "ok": true,
            "result": {
                "executed": false,
                "skipped": true,
                "phase": "pre_activation",
                "project_ref": "demo",
                "snapshot_id": null,
                "snapshots": []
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

#[test]
fn checkpoint_encode_and_decode_round_trip_and_block_pg_env_vars() {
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
            "release": {
                "project_ref": "demo",
                "application_id": "qualification",
                "release_id": "c".repeat(64)
            }
        }
    });
    let encoded = encode_active_for_checkpoint(&active).expect("encode active");
    let decoded = decode_active_from_checkpoint(&encoded, "demo", "qualification", "production")
        .expect("decode active");
    assert_eq!(canonical_json(&decoded), canonical_json(&active));
    assert!(
        decode_active_from_checkpoint(&encoded, "other", "qualification", "production").is_none()
    );

    for blocked in [
        "PGDATABASE",
        "PGUSER",
        "PGHOST",
        "PGPORT",
        "PGPASSFILE",
        "PGSERVICE",
        "PGSSLMODE",
    ] {
        assert!(RESERVED_ENVIRONMENT_NAMES.contains(&blocked));
        let bad_cfg = json!({
            "configuration_id": "33333333-3333-4333-8333-333333333333",
            "expected_configuration_id": null,
            "configuration": {
                "bun_version": "1.5.0",
                "targets": [{
                    "name": "api",
                    "kind": "http",
                    "hosts": ["api.example.test"],
                    "environment": { blocked: "hijack" }
                }]
            }
        });
        assert!(
            parse_configuration_write("demo", "qualification", "production", &bad_cfg).is_err()
        );
    }
}

#[tokio::test]
async fn inherit_project_runtime_env_materializes_tenant_keys_and_respects_overrides() {
    let mock = spawn_mock_opsd(false).await;
    let state = test_state(&mock.base_url);
    {
        let mut mem = state.mem.lock();
        mem.projects.insert(
            "demo".to_owned(),
            supacloud_meta_db::ProjectCatalogEntry {
                id: "11111111-1111-4111-8111-111111111111".to_owned(),
                project_ref: "demo".to_owned(),
                name: "Demo".to_owned(),
                status: "active".to_owned(),
                region: "local".to_owned(),
                db_name: "supa_demo".to_owned(),
                db_user: "role_demo".to_owned(),
                secret_key_hash: None,
                created_at_iso: "2026-12-22T00:00:00.000Z".to_owned(),
                updated_at_iso: None,
            },
        );
        mem.project_runtime_materials.insert(
            "demo".to_owned(),
            crate::state::ProjectRuntimeMaterialRecord {
                jwt_secret: "test-jwt-secret-0123456789abcdef".to_owned(),
                publishable_key: "sb_publishable_demo".to_owned(),
                secret_key: "sb_secret_demo".to_owned(),
                api_url: Some("api.demo.test".to_owned()),
                ..Default::default()
            },
        );
        let mut secrets = BTreeMap::new();
        let enc_custom = supacloud_meta_db::crypto::encrypt_secret_if_needed(
            "secret-value-1",
            &state.secrets_encryption_key,
        )
        .expect("encrypt secret");
        let enc_pg = supacloud_meta_db::crypto::encrypt_secret_if_needed(
            "wrong_db",
            &state.secrets_encryption_key,
        )
        .expect("encrypt pg secret");
        secrets.insert(
            "CUSTOM_API_TOKEN".to_owned(),
            (enc_custom, "2026-12-22T00:00:00Z".to_owned()),
        );
        secrets.insert(
            "PGDATABASE".to_owned(),
            (enc_pg, "2026-12-22T00:00:00Z".to_owned()),
        );
        mem.project_secrets.insert("demo".to_owned(), secrets);
    }

    let write_req = json!({
        "configuration_id": "33333333-3333-4333-8333-333333333333",
        "expected_configuration_id": null,
        "inherit_project_runtime_env": true,
        "configuration": {
            "bun_version": "1.5.0",
            "targets": [{
                "name": "api",
                "kind": "http",
                "hosts": ["api.demo.test"],
                "environment": {
                    "CUSTOM_API_TOKEN": "explicit-override",
                    "EXPLICIT_ONLY": "yes"
                }
            }]
        }
    });

    let parsed =
        materialize_and_parse_configuration_write(&state, "demo", "nocr", "staging", &write_req)
            .await
            .expect("materialize configuration");
    let env = parsed.configuration["targets"][0]["environment"]
        .as_object()
        .expect("target env");
    assert_eq!(
        env.get("CUSTOM_API_TOKEN").and_then(Value::as_str),
        Some("explicit-override")
    );
    assert_eq!(
        env.get("EXPLICIT_ONLY").and_then(Value::as_str),
        Some("yes")
    );
    assert!(env.get("SUPABASE_URL").and_then(Value::as_str).is_some());
    assert!(env
        .get("SUPABASE_ANON_KEY")
        .and_then(Value::as_str)
        .is_some());
    assert!(env
        .get("SUPABASE_SERVICE_ROLE_KEY")
        .and_then(Value::as_str)
        .is_some());
    assert!(
        !env.contains_key("PGDATABASE"),
        "reserved PGDATABASE must be scrubbed"
    );
    assert!(
        !env.contains_key("SUPACLOUD_PROJECT_REF"),
        "systemd-owned var must be scrubbed"
    );
    mock.handle.abort();
}

#[tokio::test]
async fn gateway_admin_proxy_strips_caller_bearer_and_maps_rebuild_all_to_reconcile() {
    let captured: Captured = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let cap_clone = Arc::clone(&captured);
    let gw_app = axum::Router::new().fallback(
        move |method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
            let cap = Arc::clone(&cap_clone);
            async move {
                let auth_hdr = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let parsed_body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                cap.lock().push((
                    format!(
                        "{method} {}",
                        uri.path_and_query()
                            .map(|p| p.as_str())
                            .unwrap_or(uri.path())
                    ),
                    json!({ "auth": auth_hdr, "body": parsed_body }),
                ));
                Json(json!({ "ok": true, "routes": [] })).into_response()
            }
        },
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock gw");
    let gw_addr = listener.local_addr().expect("gw addr");
    let gw_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, gw_app).await;
    });

    let mock = spawn_mock_opsd(false).await;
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
    let gw_url = format!("{}://{gw_addr}", "http");
    let state = Arc::new(
        ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef",
            "edge-runtime",
            &gw_url,
            &mock.base_url,
        )
        .with_gateway_admin_url(&gw_url)
        .with_gateway_admin_token(Some("pingap-internal-secret".to_owned())),
    );

    let resp1 = crate::project_gateway::proxy_project_gateway(
        AxumState(Arc::clone(&state)),
        Path(("demo".to_owned(), "routes".to_owned())),
        Method::GET,
        uri("/v1/projects/demo/gateway/routes"),
        admin_headers(),
        Bytes::new(),
    )
    .await;
    assert_eq!(resp1.status(), StatusCode::OK);

    let resp2 = crate::project_gateway::proxy_project_gateway(
        AxumState(Arc::clone(&state)),
        Path(("demo".to_owned(), "rebuild-all".to_owned())),
        Method::POST,
        uri("/v1/projects/demo/gateway/rebuild-all?clean=true"),
        admin_headers(),
        Bytes::new(),
    )
    .await;
    assert_eq!(resp2.status(), StatusCode::OK);

    let calls = captured.lock().clone();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "GET /api/v1/projects/demo/gateway/routes");
    assert_eq!(calls[0].1["auth"], "Bearer pingap-internal-secret");
    assert_eq!(calls[1].0, "POST /api/v1/reconcile");
    assert_eq!(calls[1].1["body"]["project_ref"], "demo");
    assert_eq!(calls[1].1["body"]["clean"], true);

    gw_handle.abort();
    mock.handle.abort();
}

#[test]
fn delivery_tier_configuration_checkpoint_and_allocation_fingerprint_preserve_stage1_compat_and_block_elysia(
) {
    // 1. Omitting `delivery_tier` produces byte-for-byte legacy `public_configuration` summary
    let legacy_req = json!({
        "configuration_id": "33333333-3333-4333-8333-333333333333",
        "expected_configuration_id": null,
        "configuration": {
            "bun_version": "1.5.0",
            "targets": [{
                "name": "api",
                "kind": "http",
                "hosts": ["api.demo.test"],
                "environment": { "MODE": "prod" }
            }]
        }
    });
    let parsed_legacy =
        parse_configuration_write("demo", "qualification", "production", &legacy_req)
            .expect("parse legacy configuration");
    assert!(parsed_legacy.summary.get("delivery_tier").is_none());
    assert!(parsed_legacy.summary["targets"][0]
        .get("delivery_tier")
        .is_none());
    assert!(valid_configuration_public(
        parsed_legacy.summary.as_object().expect("summary obj")
    ));

    // 2. Top-level + per-target `delivery_tier` parse, summarize, and pass public validation
    let tiered_req = json!({
        "configuration_id": "44444444-4444-4444-8444-444444444444",
        "expected_configuration_id": "33333333-3333-4333-8333-333333333333",
        "configuration": {
            "bun_version": "1.5.0",
            "delivery_tier": "native-aot",
            "targets": [
                {
                    "name": "api",
                    "kind": "http",
                    "hosts": ["api.demo.test"],
                    "delivery_tier": "js-bundle",
                    "environment": { "MODE": "prod" }
                },
                {
                    "name": "jobs",
                    "kind": "worker",
                    "hosts": [],
                    "environment": {}
                }
            ]
        }
    });
    let parsed_tiered =
        parse_configuration_write("demo", "qualification", "production", &tiered_req)
            .expect("parse tiered configuration");
    assert_eq!(parsed_tiered.summary["delivery_tier"], "native-aot");
    assert_eq!(
        parsed_tiered.summary["targets"][0]["delivery_tier"],
        "js-bundle"
    );
    assert!(parsed_tiered.summary["targets"][1]
        .get("delivery_tier")
        .is_none());
    assert!(valid_configuration_public(
        parsed_tiered.summary.as_object().expect("summary obj")
    ));

    // 3. Invalid, legacy, or forbidden (`elysia`) delivery_tier values fail closed
    for forbidden_tier in [
        "elysia",
        "elysia-aot",
        "l1-balanced",
        "l2-strict",
        "l3-native-aot",
        "aot",
        "jit",
        "",
    ] {
        let bad_top = json!({
            "configuration_id": "55555555-5555-4555-8555-555555555555",
            "expected_configuration_id": null,
            "configuration": {
                "bun_version": "1.5.0",
                "delivery_tier": forbidden_tier,
                "targets": [{
                    "name": "api",
                    "kind": "http",
                    "hosts": ["api.demo.test"],
                    "environment": {}
                }]
            }
        });
        assert!(
            parse_configuration_write("demo", "qualification", "production", &bad_top).is_err()
        );

        let bad_target = json!({
            "configuration_id": "55555555-5555-4555-8555-555555555555",
            "expected_configuration_id": null,
            "configuration": {
                "bun_version": "1.5.0",
                "targets": [{
                    "name": "api",
                    "kind": "http",
                    "hosts": ["api.demo.test"],
                    "delivery_tier": forbidden_tier,
                    "environment": {}
                }]
            }
        });
        assert!(
            parse_configuration_write("demo", "qualification", "production", &bad_target).is_err()
        );
    }

    // 4. Checkpoint encode/decode round-trip with `deliveryTiers`
    let active_tiered = json!({
        "schema": "supacloud.application-active.v1",
        "configurationId": "44444444-4444-4444-8444-444444444444",
        "configurationDigest": "a".repeat(64),
        "hosts": {"api": ["api.demo.test"]},
        "runtime": {
            "activationId": "11111111-1111-4111-8111-111111111111",
            "bunVersion": "1.5.0",
            "deliveryTiers": {
                "api": "native-aot"
            },
            "environmentId": "production",
            "ports": {"api": 24964},
            "release": {
                "project_ref": "demo",
                "application_id": "qualification",
                "release_id": "c".repeat(64)
            }
        }
    });
    let encoded = encode_active_for_checkpoint(&active_tiered).expect("encode tiered active");
    assert_eq!(
        encoded["runtime"]["deliveryTiers"],
        json!([
            {"target": "api", "tier": "native-aot"}
        ])
    );
    let decoded = decode_active_from_checkpoint(&encoded, "demo", "qualification", "production")
        .expect("decode tiered active");
    assert_eq!(canonical_json(&decoded), canonical_json(&active_tiered));

    // Non-canonical `js-bundle` or legacy `l1-balanced` inside checkpoint `deliveryTiers` must fail closed
    for non_canonical in ["js-bundle", "l1-balanced", "l2-strict", "l3-native-aot"] {
        let mut bad_cp = encoded.clone();
        bad_cp["runtime"]["deliveryTiers"] = json!([{"target": "api", "tier": non_canonical}]);
        assert!(
            decode_active_from_checkpoint(&bad_cp, "demo", "qualification", "production").is_none()
        );
    }

    // 5. Allocation fingerprint preserves exact Stage-1 digest when empty and differentiates `native-aot`
    let rel = json!({ "project_ref": "demo", "release_id": "c".repeat(64) });
    let empty_tiers = BTreeMap::new();
    let fp_stage1 = allocation_request_fingerprint(
        "33333333-3333-4333-8333-333333333333",
        "11111111-1111-4111-8111-111111111111",
        "production",
        "1.5.0",
        &rel,
        &empty_tiers,
    );
    let expected_legacy_fp = stable_sha256(&json!({
        "configurationId": "33333333-3333-4333-8333-333333333333",
        "runtime": {
            "activationId": "11111111-1111-4111-8111-111111111111",
            "bunVersion": "1.5.0",
            "environmentId": "production",
            "release": rel,
        }
    }));
    assert_eq!(fp_stage1, expected_legacy_fp);

    let native_tiers = BTreeMap::from([("api".to_owned(), "native-aot".to_owned())]);
    let jobs_native_tiers = BTreeMap::from([("jobs".to_owned(), "native-aot".to_owned())]);
    let fp_native = allocation_request_fingerprint(
        "33333333-3333-4333-8333-333333333333",
        "11111111-1111-4111-8111-111111111111",
        "production",
        "1.5.0",
        &rel,
        &native_tiers,
    );
    let fp_jobs_native = allocation_request_fingerprint(
        "33333333-3333-4333-8333-333333333333",
        "11111111-1111-4111-8111-111111111111",
        "production",
        "1.5.0",
        &rel,
        &jobs_native_tiers,
    );
    assert_ne!(fp_stage1, fp_native);
    assert_ne!(fp_native, fp_jobs_native);
}

#[test]
fn auto_delivery_tier_promotes_verified_native_aot_and_falls_back_safely() {
    let raw_auto = json!({
        "configuration_id": "44444444-4444-4444-8444-444444444444",
        "expected_configuration_id": null,
        "configuration": {
            "bun_version": "1.5.0",
            "startup_timeout_seconds": 30,
            "delivery_tier": "auto",
            "targets": [
                {
                    "name": "api",
                    "kind": "http",
                    "hosts": ["api.demo.test"],
                    "environment": {}
                },
                {
                    "name": "legacy",
                    "kind": "http",
                    "hosts": ["legacy.demo.test"],
                    "environment": {}
                }
            ]
        }
    });
    let parsed_auto = parse_configuration_write("demo", "qualification", "production", &raw_auto)
        .expect("parse auto delivery_tier");
    assert_eq!(parsed_auto.summary["delivery_tier"], "auto");
    assert!(valid_configuration_public(
        parsed_auto.summary.as_object().expect("summary obj")
    ));

    let release_mixed = json!({
        "targets": [
            {
                "name": "api",
                "aot": {
                    "pureAotCompatible": true,
                    "hasAotTsEntrypoint": true,
                    "pureAot": true,
                    "aotFallbackCount": 0,
                    "recommendedDeliveryTier": "native-aot"
                }
            },
            {
                "name": "legacy",
                "aot": {
                    "pureAotCompatible": false,
                    "hasAotTsEntrypoint": false,
                    "pureAot": false,
                    "aotFallbackCount": 2,
                    "recommendedDeliveryTier": "js-bundle"
                }
            }
        ]
    });
    let resolved =
        resolve_effective_target_delivery_tiers(&parsed_auto.configuration, &release_mixed);
    assert_eq!(resolved.get("api").map(String::as_str), Some("native-aot"));
    assert!(!resolved.contains_key("legacy"));

    // Older Bun (< 1.5.0) must keep auto on js-bundle
    let mut old_bun_cfg = parsed_auto.configuration.clone();
    old_bun_cfg["bun_version"] = json!("1.3.2");
    assert!(resolve_effective_target_delivery_tiers(&old_bun_cfg, &release_mixed).is_empty());

    // Missing `aot` metadata must keep auto on js-bundle
    assert!(resolve_effective_target_delivery_tiers(
        &parsed_auto.configuration,
        &json!({"targets": [{"name": "api"}]})
    )
    .is_empty());

    // Raw checkpoint `deliveryTiers` must reject unresolved `"auto"`
    let bad_cp = json!({
        "schema": "supacloud.application-active.v1",
        "configurationDigest": "b".repeat(64),
        "configurationId": "44444444-4444-4444-8444-444444444444",
        "hosts": {"api": ["api.demo.test"]},
        "runtime": {
            "activationId": "11111111-1111-4111-8111-111111111111",
            "bunVersion": "1.5.0",
            "deliveryTiers": [{"target": "api", "tier": "auto"}],
            "environmentId": "production",
            "ports": {"api": 24964},
            "release": {
                "project_ref": "demo",
                "application_id": "qualification",
                "release_id": "c".repeat(64)
            }
        }
    });
    assert!(
        decode_active_from_checkpoint(&bad_cp, "demo", "qualification", "production").is_none()
    );
    assert!(!bun_semver_at_least("1.5.0-alpha.1", (1, 5, 0)));
    assert!(!bun_semver_at_least("v1.5.0-rc.2", (1, 5, 0)));
    assert!(bun_semver_at_least("1.5.0", (1, 5, 0)));
    assert!(bun_semver_at_least("v1.5.0+build42", (1, 5, 0)));

    let quoted_boundary = "bound;ary";
    let quoted_body = format!(
        "--{quoted_boundary}\r\nContent-Disposition: form-data; name=\"manifest\"\r\n\r\n{{}}\r\n--{quoted_boundary}--\r\n"
    );
    let parsed_quoted = parse_multipart_upload(
        &format!("multipart/form-data; boundary=\"{quoted_boundary}\""),
        quoted_body.as_bytes(),
    )
    .expect("quoted boundary with semicolon");
    assert_eq!(parsed_quoted["manifest"].content, b"{}");
}

#[tokio::test]
async fn tar_zst_upload_and_export_bundle_routes_forward_to_opsd() {
    let mock = spawn_mock_opsd(false).await;
    let state = test_state(&mock.base_url);
    let mut headers = admin_headers();
    headers.insert(
        "content-type",
        axum::http::HeaderValue::from_static(
            "application/vnd.supacloud.application-release.tar+zstd",
        ),
    );
    headers.insert(
        "x-supacloud-expected-manifest-sha256",
        axum::http::HeaderValue::from_str(&"f".repeat(64)).unwrap(),
    );
    let upload_uri = uri("/v1/projects/demo/applications/qualification/releases");
    let upload_resp = try_dispatch_application_route(
        &state,
        "demo",
        "/qualification/releases",
        &Method::POST,
        &upload_uri,
        &headers,
        Bytes::from_static(b"zstd-archive-bytes"),
    )
    .await
    .expect("upload route matched");
    let (status, val) = response_json(upload_resp).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(val["release"]["release_id"], "e".repeat(64));

    let rel_id = "e".repeat(64);
    let export_path = format!("/qualification/releases/{rel_id}/bundle.tar.zst");
    let export_uri = uri(&format!(
        "/v1/projects/demo/applications/qualification/releases/{rel_id}/bundle.tar.zst"
    ));
    let export_resp = try_dispatch_application_route(
        &state,
        "demo",
        &export_path,
        &Method::GET,
        &export_uri,
        &admin_headers(),
        Bytes::new(),
    )
    .await
    .expect("export route matched");
    assert_eq!(export_resp.status(), StatusCode::OK);
    assert_eq!(
        export_resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("application/vnd.supacloud.application-release.tar+zstd")
    );
    assert_eq!(
        export_resp
            .headers()
            .get("x-supacloud-manifest-sha256")
            .and_then(|v| v.to_str().ok()),
        Some("f".repeat(64).as_str())
    );
    let body_bytes = axum::body::to_bytes(export_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(&body_bytes[..], b"fake-zstd-tar-payload");

    let captured = mock.captured.lock().clone();
    assert_eq!(captured[0].0, "application.import_tar_zst");
    assert_eq!(captured[0].1["expectedManifestSha256"], "f".repeat(64));
    assert_eq!(captured[1].0, "application.export_tar_zst");
    mock.handle.abort();
}

#[tokio::test]
async fn release_transfer_plan_and_execute_routes_match_delivery_contract() {
    let mock = spawn_mock_opsd(false).await;
    let state = test_state(&mock.base_url);
    let manifest_sha = "f".repeat(64);
    let src_rel_id = stable_sha256(&json!({
        "application_id": "qualification",
        "manifest_sha256": manifest_sha,
        "project_ref": "demo",
        "schema": "supacloud.application-release.v1",
    }));
    let expected_prod_rel_id = stable_sha256(&json!({
        "application_id": "qualification",
        "manifest_sha256": manifest_sha,
        "project_ref": "prod",
        "schema": "supacloud.application-release.v1",
    }));

    let plan_uri = uri(&format!(
        "/v1/projects/prod/applications/qualification/release-transfer-plan?source_project_ref=demo&release_id={src_rel_id}"
    ));
    let plan_resp = try_dispatch_application_route(
        &state,
        "prod",
        "/qualification/release-transfer-plan",
        &Method::GET,
        &plan_uri,
        &admin_headers(),
        Bytes::new(),
    )
    .await
    .expect("transfer-plan matched");
    let (plan_status, plan_val) = response_json(plan_resp).await;
    assert_eq!(plan_status, StatusCode::OK);
    assert_eq!(
        plan_val["schema"],
        "supacloud.application-release-transfer-plan.v1"
    );
    assert_eq!(plan_val["action"], "materialize");
    assert_eq!(plan_val["candidate_release_id"], expected_prod_rel_id);

    let exec_uri = uri("/v1/projects/prod/applications/qualification/release-transfers");
    let exec_body = serde_json::to_vec(&json!({
        "source_project_ref": "demo",
        "release_id": src_rel_id,
    }))
    .unwrap();
    let exec_resp = try_dispatch_application_route(
        &state,
        "prod",
        "/qualification/release-transfers",
        &Method::POST,
        &exec_uri,
        &admin_headers(),
        Bytes::from(exec_body),
    )
    .await
    .expect("transfer matched");
    let (exec_status, exec_val) = response_json(exec_resp).await;
    assert_eq!(exec_status, StatusCode::OK);
    assert_eq!(
        exec_val["schema"],
        "supacloud.application-release-transfer-result.v1"
    );
    assert_eq!(exec_val["candidate_release_id"], expected_prod_rel_id);
    assert_eq!(exec_val["activation_performed"], false);
    mock.handle.abort();
}

#[tokio::test]
async fn deploy_pre_cutover_hook_returns_snapshot_id_and_aborts_on_failure() {
    let snap_app = axum::Router::new().route(
        "/v1/ops/release-rpc/{action}",
        post(
            |Path(action): Path<String>, Json(payload): Json<Value>| async move {
                assert_eq!(action, "application.run_pre_cutover_hook");
                assert_eq!(payload["input"]["phase"], "pre_activation");
                assert_eq!(payload["input"]["project_ref"], "demo");
                assert_eq!(payload["input"]["application_id"], "qualification");
                assert_eq!(payload["input"]["environment_id"], "production");
                Json(json!({
                    "ok": true,
                    "result": {
                        "executed": true,
                        "skipped": false,
                        "phase": "pre_activation",
                        "project_ref": "demo",
                        "snapshot_id": "nvme-pool/supacloud-pg16k@pre-activation-demo-rel1",
                        "snapshots": [
                            "nvme-pool/supacloud-pg16k@pre-activation-demo-rel1",
                            "nvme-pool/supacloud-root@pre-activation-demo-rel1"
                        ]
                    }
                }))
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let ok_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, snap_app).await;
    });
    let ok_state = test_state(&format!("http://{addr}"));
    let rel_id = "c".repeat(64);
    let man_sha = "b".repeat(64);
    let led_dig = "d".repeat(64);
    let snap_id = invoke_deploy_pre_cutover_hook(
        &ok_state,
        DeployPreCutoverHookInput {
            project_ref: "demo",
            application_id: "qualification",
            environment_id: "production",
            release_id: &rel_id,
            manifest_sha256: &man_sha,
            mutation_id: "11111111-1111-4111-8111-111111111111",
            ledger_digest: &led_dig,
        },
    )
    .await
    .expect("pre-cutover hook should return snapshot_id");
    assert_eq!(
        snap_id.as_deref(),
        Some("nvme-pool/supacloud-pg16k@pre-activation-demo-rel1")
    );
    ok_handle.abort();

    let fail_app = axum::Router::new().route(
        "/v1/ops/release-rpc/{action}",
        post(|Path(_action): Path<String>| async move {
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({
                    "ok": false,
                    "code": "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
                    "error_code": "APPLICATION_PRE_CUTOVER_HOOK_FAILED",
                    "error": "TrueNAS ZFS snapshot failed",
                    "message": "TrueNAS ZFS snapshot failed"
                })),
            )
        }),
    );
    let fail_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let fail_addr = fail_listener.local_addr().expect("addr");
    let fail_handle = tokio::spawn(async move {
        let _ = axum::serve(fail_listener, fail_app).await;
    });
    let fail_state = test_state(&format!("http://{fail_addr}"));
    let (status_u16, code, resp) = invoke_deploy_pre_cutover_hook(
        &fail_state,
        DeployPreCutoverHookInput {
            project_ref: "demo",
            application_id: "qualification",
            environment_id: "production",
            release_id: &rel_id,
            manifest_sha256: &man_sha,
            mutation_id: "11111111-1111-4111-8111-111111111111",
            ledger_digest: &led_dig,
        },
    )
    .await
    .expect_err("failing pre-cutover hook must abort before activation");
    assert_eq!(status_u16, 502);
    assert_eq!(code, "APPLICATION_PRE_CUTOVER_HOOK_FAILED");
    assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
    fail_handle.abort();
}
