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
fn delivery_tier_configuration_checkpoint_and_allocation_fingerprint_preserve_stage1_compat_and_block_elysia() {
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
            "delivery_tier": "l1-balanced",
            "targets": [
                {
                    "name": "api",
                    "kind": "http",
                    "hosts": ["api.demo.test"],
                    "delivery_tier": "l2-strict",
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
    assert_eq!(parsed_tiered.summary["delivery_tier"], "l1-balanced");
    assert_eq!(
        parsed_tiered.summary["targets"][0]["delivery_tier"],
        "l2-strict"
    );
    assert!(parsed_tiered.summary["targets"][1]
        .get("delivery_tier")
        .is_none());
    assert!(valid_configuration_public(
        parsed_tiered.summary.as_object().expect("summary obj")
    ));

    // 3. Invalid or forbidden (`elysia`) delivery_tier values fail closed
    for forbidden_tier in ["elysia", "elysia-aot", "aot", "jit", ""] {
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
                "api": "l3-native-aot",
                "jobs": "l1-balanced"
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
            {"target": "api", "tier": "l3-native-aot"},
            {"target": "jobs", "tier": "l1-balanced"}
        ])
    );
    let decoded =
        decode_active_from_checkpoint(&encoded, "demo", "qualification", "production")
            .expect("decode tiered active");
    assert_eq!(canonical_json(&decoded), canonical_json(&active_tiered));

    // Non-canonical `js-bundle` or `elysia` inside checkpoint `deliveryTiers` must fail closed
    let mut bad_cp = encoded.clone();
    bad_cp["runtime"]["deliveryTiers"] = json!([{"target": "api", "tier": "js-bundle"}]);
    assert!(
        decode_active_from_checkpoint(&bad_cp, "demo", "qualification", "production").is_none()
    );

    // 5. Allocation fingerprint preserves exact Stage-1 digest when empty and differentiates tiers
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

    let l1_tiers = BTreeMap::from([("api".to_owned(), "l1-balanced".to_owned())]);
    let l2_tiers = BTreeMap::from([("api".to_owned(), "l2-strict".to_owned())]);
    let fp_l1 = allocation_request_fingerprint(
        "33333333-3333-4333-8333-333333333333",
        "11111111-1111-4111-8111-111111111111",
        "production",
        "1.5.0",
        &rel,
        &l1_tiers,
    );
    let fp_l2 = allocation_request_fingerprint(
        "33333333-3333-4333-8333-333333333333",
        "11111111-1111-4111-8111-111111111111",
        "production",
        "1.5.0",
        &rel,
        &l2_tiers,
    );
    assert_ne!(fp_stage1, fp_l1);
    assert_ne!(fp_l1, fp_l2);
}

#[derive(Clone)]
struct EvidenceMockConfig {
    active_present: bool,
    changes_during_read: bool,
    ready: bool,
}

async fn spawn_evidence_mock_opsd(
    cfg: EvidenceMockConfig,
) -> (
    String,
    Arc<parking_lot::Mutex<Option<Value>>>,
    tokio::task::JoinHandle<()>,
) {
    let stored_evidence: Arc<parking_lot::Mutex<Option<Value>>> =
        Arc::new(parking_lot::Mutex::new(None));
    let active_reads = Arc::new(AtomicUsize::new(0));
    let stored_clone = Arc::clone(&stored_evidence);
    let app = axum::Router::new().route(
        "/v1/ops/release-rpc/{action}",
        post(
            move |Path(action): Path<String>, Json(payload): Json<Value>| {
                let cfg = cfg.clone();
                let stored = Arc::clone(&stored_clone);
                let active_reads = Arc::clone(&active_reads);
                async move {
                    let release = json!({
                        "application_id": "qualification",
                        "created_at": "2026-12-22T14:30:40.757Z",
                        "manifest_sha256": "b".repeat(64),
                        "project_ref": "demo",
                        "release_id": "c".repeat(64),
                        "schema": "supacloud.application-release.v1",
                        "targets": [
                            {
                                "entrypoint": "bundle/index.js",
                                "kind": "http",
                                "name": "api",
                                "object_id": "d".repeat(64)
                            },
                            {
                                "entrypoint": "bundle/index.js",
                                "kind": "worker",
                                "name": "jobs",
                                "object_id": "e".repeat(64)
                            }
                        ]
                    });
                    match action.as_str() {
                        "application.active_read" => {
                            if !cfg.active_present {
                                return Json(json!({ "ok": true, "result": Value::Null }))
                                    .into_response();
                            }
                            let count = active_reads.fetch_add(1, Ordering::SeqCst);
                            let activation_id = if cfg.changes_during_read && count > 0 {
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
                                        "bunVersion": "1.5.0",
                                        "environmentId": "production",
                                        "ports": {"api": 24964},
                                        "release": release
                                    }
                                }
                            }))
                            .into_response()
                        }
                        "application.read_release" => {
                            Json(json!({ "ok": true, "result": release })).into_response()
                        }
                        "application.read_migrations" => Json(json!({
                            "ok": true,
                            "result": {
                                "record": release,
                                "archives": [
                                    {
                                        "target": "api",
                                        "objectId": "d".repeat(64),
                                        "artifactVerified": true,
                                        "migrations": []
                                    },
                                    {
                                        "target": "jobs",
                                        "objectId": "e".repeat(64),
                                        "artifactVerified": true,
                                        "migrations": []
                                    }
                                ]
                            }
                        }))
                        .into_response(),
                        "application.readiness_inspect" => Json(json!({
                            "ok": true,
                            "result": {
                                "project_ref": "demo",
                                "application_id": "qualification",
                                "environment_id": "production",
                                "release_id": "c".repeat(64),
                                "activation_id": "11111111-1111-4111-8111-111111111111",
                                "ready": cfg.ready,
                                "targets": [
                                    {"target": "api", "kind": "http", "unit": "app-api.service", "pid": 42, "invocation_id": null, "ready": cfg.ready, "code": if cfg.ready { "ready" } else { "not_ready" }},
                                    {"target": "jobs", "kind": "worker", "unit": "app-jobs.service", "pid": 43, "invocation_id": null, "ready": cfg.ready, "code": if cfg.ready { "ready" } else { "not_ready" }}
                                ]
                            }
                        }))
                        .into_response(),
                        "application.evidence_write" => {
                            let ev = payload.get("evidence").cloned().unwrap_or(Value::Null);
                            *stored.lock() = Some(ev.clone());
                            Json(json!({ "ok": true, "result": ev })).into_response()
                        }
                        "application.evidence_read" => {
                            let ev = stored.lock().clone().unwrap_or(Value::Null);
                            Json(json!({ "ok": true, "result": ev })).into_response()
                        }
                        _ => (
                            StatusCode::NOT_FOUND,
                            Json(json!({ "ok": false, "code": "UNKNOWN_RELEASE_RPC_ACTION" })),
                        )
                            .into_response(),
                    }
                }
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind evidence mock opsd");
    let addr = listener.local_addr().expect("addr");
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), stored_evidence, handle)
}

#[tokio::test]
async fn deployment_evidence_refresh_observes_runtime_persists_and_reads_back() {
    let (base_url, stored, handle) = spawn_evidence_mock_opsd(EvidenceMockConfig {
        active_present: true,
        changes_during_read: false,
        ready: true,
    })
    .await;
    let state = test_state(&base_url);
    let refresh_uri = uri(
        "/v1/projects/demo/applications/qualification/environments/production/deployment-evidence/refresh",
    );
    let response = try_dispatch_application_route(
        &state,
        "demo",
        "/qualification/environments/production/deployment-evidence/refresh",
        &Method::POST,
        &refresh_uri,
        &admin_headers(),
        Bytes::new(),
    )
    .await
    .expect("refresh route matched");
    let (status, value) = response_json(response).await;
    assert_eq!(status, StatusCode::OK);
    let ev = &value["evidence"];
    assert!(valid_deployment_evidence(ev));
    assert_eq!(ev["schema"], "supacloud.deployment-evidence.v1");
    assert_eq!(ev["status"], "unknown");
    assert_eq!(ev["health"]["status"], "confirmed");
    assert_eq!(ev["health"]["authenticated_smoke"], "unknown");
    assert_eq!(ev["source"]["manifest_sha256"], "b".repeat(64));
    assert_eq!(ev["source"]["environment_binding_version"], "a".repeat(64));
    assert_eq!(ev["activation"]["release_id"], "c".repeat(64));
    assert_eq!(
        ev["activation"]["configuration_id"],
        "33333333-3333-4333-8333-333333333333"
    );
    assert_eq!(
        ev["activation"]["activation_id"],
        "11111111-1111-4111-8111-111111111111"
    );
    let comps = ev["components"].as_array().expect("components");
    assert_eq!(comps.len(), 2);
    assert_eq!(comps[0]["name"], "edge-runtime");
    assert_eq!(comps[0]["status"], "confirmed");
    assert_eq!(comps[1]["name"], "worker");
    assert_eq!(comps[1]["status"], "confirmed");
    assert!(stored.lock().is_some());

    // Readback via GET .../deployment-evidence returns persisted snapshot
    let read_uri = uri(
        "/v1/projects/demo/applications/qualification/environments/production/deployment-evidence",
    );
    let read_resp = try_dispatch_application_route(
        &state,
        "demo",
        "/qualification/environments/production/deployment-evidence",
        &Method::GET,
        &read_uri,
        &admin_headers(),
        Bytes::new(),
    )
    .await
    .expect("evidence read route matched");
    let (read_status, read_val) = response_json(read_resp).await;
    assert_eq!(read_status, StatusCode::OK);
    assert_eq!(read_val["evidence"], *ev);

    // Rejects non-empty invalid JSON body
    let bad_body_resp = try_dispatch_application_route(
        &state,
        "demo",
        "/qualification/environments/production/deployment-evidence/refresh",
        &Method::POST,
        &refresh_uri,
        &admin_headers(),
        Bytes::from_static(b"{\"unexpected\":true}"),
    )
    .await
    .expect("refresh route matched");
    let (bad_status, bad_val) = response_json(bad_body_resp).await;
    assert_eq!(bad_status, StatusCode::BAD_REQUEST);
    assert_eq!(bad_val["code"], "APPLICATION_REQUEST_INVALID");
    handle.abort();
}

#[tokio::test]
async fn deployment_evidence_refresh_handles_unhealthy_inactive_and_concurrent_change() {
    let refresh_uri = uri(
        "/v1/projects/demo/applications/qualification/environments/production/deployment-evidence/refresh",
    );

    // 1. Unhealthy runtime derives `failed` status
    let (unhealthy_url, _, h1) = spawn_evidence_mock_opsd(EvidenceMockConfig {
        active_present: true,
        changes_during_read: false,
        ready: false,
    })
    .await;
    let state1 = test_state(&unhealthy_url);
    let resp1 = try_dispatch_application_route(
        &state1,
        "demo",
        "/qualification/environments/production/deployment-evidence/refresh",
        &Method::POST,
        &refresh_uri,
        &admin_headers(),
        Bytes::from_static(b"{}"),
    )
    .await
    .expect("refresh route matched");
    let (st1, val1) = response_json(resp1).await;
    assert_eq!(st1, StatusCode::OK);
    assert!(valid_deployment_evidence(&val1["evidence"]));
    assert_eq!(val1["evidence"]["status"], "failed");
    assert_eq!(val1["evidence"]["health"]["status"], "failed");
    h1.abort();

    // 2. Inactive runtime returns 409 APPLICATION_DEPLOYMENT_EVIDENCE_RUNTIME_NOT_ACTIVE
    let (inactive_url, stored2, h2) = spawn_evidence_mock_opsd(EvidenceMockConfig {
        active_present: false,
        changes_during_read: false,
        ready: true,
    })
    .await;
    let state2 = test_state(&inactive_url);
    let resp2 = try_dispatch_application_route(
        &state2,
        "demo",
        "/qualification/environments/production/deployment-evidence/refresh",
        &Method::POST,
        &refresh_uri,
        &admin_headers(),
        Bytes::new(),
    )
    .await
    .expect("refresh route matched");
    let (st2, val2) = response_json(resp2).await;
    assert_eq!(st2, StatusCode::CONFLICT);
    assert_eq!(
        val2["code"],
        "APPLICATION_DEPLOYMENT_EVIDENCE_RUNTIME_NOT_ACTIVE"
    );
    assert!(stored2.lock().is_none());
    h2.abort();

    // 3. Concurrent activation change returns 409 APPLICATION_RUNTIME_CHANGED without writing torn evidence
    let (race_url, stored3, h3) = spawn_evidence_mock_opsd(EvidenceMockConfig {
        active_present: true,
        changes_during_read: true,
        ready: true,
    })
    .await;
    let state3 = test_state(&race_url);
    let resp3 = try_dispatch_application_route(
        &state3,
        "demo",
        "/qualification/environments/production/deployment-evidence/refresh",
        &Method::POST,
        &refresh_uri,
        &admin_headers(),
        Bytes::new(),
    )
    .await
    .expect("refresh route matched");
    let (st3, val3) = response_json(resp3).await;
    assert_eq!(st3, StatusCode::CONFLICT);
    assert_eq!(val3["code"], "APPLICATION_RUNTIME_CHANGED");
    assert!(stored3.lock().is_none());
    h3.abort();
}
