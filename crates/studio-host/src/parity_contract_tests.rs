use crate::cli_auth_flows::base64url_no_pad_encode;
use crate::config::StudioHostConfig;
use crate::server::{build_studio_host_router, StudioHostState};
use axum::body::Body;
use axum::http::{header, Method, StatusCode};
use axum::routing::post;
use axum::Router;
use ring::digest::{digest, SHA256};
use serde_json::{json, Value};
use std::sync::Arc;
use supacloud_meta_db::{
    InMemoryProjectCatalogStore, InMemoryStudioSessionStore, MemoryAuditSink, ProjectCatalogEntry,
};
use tokio::net::TcpListener;

const TEST_MASTER: &str = "master-parity-secret-token";
const PROJECT_REF: &str = "abcdefghijklmnopqrst";

fn make_app(data_gateway_url: String) -> Router {
    let session_store = Arc::new(InMemoryStudioSessionStore::new());
    let project_store = Arc::new(InMemoryProjectCatalogStore::new(vec![
        ProjectCatalogEntry {
            id: "proj-uuid-parity".to_owned(),
            project_ref: PROJECT_REF.to_owned(),
            name: "Parity Tenant".to_owned(),
            status: "active_healthy".to_owned(),
            region: "ap-southeast-1".to_owned(),
            db_name: format!("supa_{PROJECT_REF}"),
            db_user: format!("role_{PROJECT_REF}"),
            secret_key_hash: None,
            created_at_iso: "2026-12-24T00:00:00.000Z".to_owned(),
            updated_at_iso: None,
        },
    ]));
    let audit = Arc::new(MemoryAuditSink::new());
    let config = StudioHostConfig {
        bind_addr: "127.0.0.1:0".to_owned(),
        web_console_dir: None,
        acme_http_webroot: std::env::temp_dir(),
        database_url: None,
        master_token: Some(TEST_MASTER.to_owned()),
        studio_admin_username: "admin".to_owned(),
        studio_admin_password: "parity-password-123".to_owned(),
        secrets_encryption_key: "parity-secrets-master-key-32bytes!!".to_owned(),
        metrics_token: Some("metrics-token".to_owned()),
        grafana_upstream_url: None,
        data_gateway_url,
        opsd_url: "http://127.0.0.1:9".to_owned(),
        realtime_upstream_url: "http://127.0.0.1:9".to_owned(),
        realtime_control_token: None,
        base_domain: "supacloud.test".to_owned(),
        edge_runtime_bin: "supacloud-edge-runtime".to_owned(),
        bootstrap_setup_completed: true,
        rate_limit_max: 600,
    };
    let state =
        StudioHostState::with_stores(config, None, session_store, project_store, audit).unwrap();
    build_studio_host_router(state)
}

async fn spawn_app(data_gateway_url: String) -> (String, tokio::task::JoinHandle<()>) {
    let app = make_app(data_gateway_url);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), handle)
}

async fn send_json(
    base_url: &str,
    method: &str,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, Value) {
    let client = reqwest::Client::new();
    let parsed_method = method.parse::<Method>().unwrap();
    let mut req = client.request(parsed_method, format!("{base_url}{uri}"));
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.unwrap();
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap();
    let raw = resp.bytes().await.unwrap();
    let val = serde_json::from_slice(&raw).unwrap_or_else(|_| json!({}));
    (status, val)
}

#[tokio::test]
async fn system_info_matches_web_console_dashboard_contract() {
    let (base_url, handle) = spawn_app("http://127.0.0.1:9".to_owned()).await;
    let auth = [("authorization", "Bearer master-parity-secret-token")];
    let (status, info) = send_json(&base_url, "GET", "/v1/system/info", &auth, None).await;
    assert_eq!(status, StatusCode::OK);
    let cpu = info["cpu"].as_str().unwrap();
    assert!(cpu.ends_with('%'));
    let memory = info["memory"].as_str().unwrap();
    assert!(memory.ends_with(" MB") && memory.contains(" / "));
    let uptime = info["uptime"].as_str().unwrap();
    assert!(uptime.ends_with('m'));
    assert!(info["version"].as_str().unwrap().contains('.'));
    handle.abort();
}

#[tokio::test]
async fn cli_pkce_and_device_login_flows_issue_and_revoke_sessions() {
    let (base_url, handle) = spawn_app("http://127.0.0.1:9".to_owned()).await;
    let studio_auth = [
        ("host", "studio.supacloud.test"),
        ("authorization", "Bearer master-parity-secret-token"),
    ];

    // 1. PKCE flow
    let verifier = "v".repeat(48);
    let challenge = base64url_no_pad_encode(digest(&SHA256, verifier.as_bytes()).as_ref());
    let (status, authz) = send_json(
        &base_url,
        "POST",
        "/auth/cli/authorize",
        &studio_auth,
        Some(json!({
            "state": "state_abc123",
            "code_challenge": challenge,
            "redirect_uri": "http://127.0.0.1:54321/callback",
            "scope": "admin",
            "label": "test-laptop",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(authz["ok"], true);
    let redirect_url = url::Url::parse(authz["redirect_url"].as_str().unwrap()).unwrap();
    let code = redirect_url
        .query_pairs()
        .find(|(k, _)| k == "code")
        .map(|(_, v)| v.into_owned())
        .unwrap();

    let (status, completed) = send_json(
        &base_url,
        "POST",
        "/auth/cli/complete",
        &[],
        Some(json!({
            "code": code,
            "code_verifier": verifier,
            "redirect_uri": "http://127.0.0.1:54321/callback",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let token = completed["access_token"].as_str().unwrap().to_owned();
    assert!(token.starts_with("sc_cli_"));

    // Verify /v1/profile with issued CLI token
    let cli_auth = format!("Bearer {token}");
    let (status, profile) = send_json(
        &base_url,
        "GET",
        "/v1/profile",
        &[("authorization", &cli_auth)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(profile["username"], "cli:master");

    // List and revoke session by id
    let (status, listed) =
        send_json(&base_url, "GET", "/auth/cli/sessions", &studio_auth, None).await;
    assert_eq!(status, StatusCode::OK);
    let session_id = listed["sessions"][0]["id"].as_str().unwrap();
    let (status, _) = send_json(
        &base_url,
        "DELETE",
        &format!("/auth/cli/sessions/{session_id}"),
        &studio_auth,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 2. Device flow
    let (status, started) = send_json(
        &base_url,
        "POST",
        "/auth/cli/device",
        &[],
        Some(json!({ "label": "ci-box" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let device_code = started["device_code"].as_str().unwrap().to_owned();
    let user_code = started["user_code"].as_str().unwrap().to_owned();

    let (status, pending) = send_json(
        &base_url,
        "POST",
        "/auth/cli/device/poll",
        &[],
        Some(json!({ "device_code": device_code })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pending["status"], "pending");

    let (status, approved_ack) = send_json(
        &base_url,
        "POST",
        "/auth/cli/device/approve",
        &studio_auth,
        Some(json!({
            "user_code": user_code,
            "decision": "approve",
            "scope": "project",
            "project_ref": PROJECT_REF,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(approved_ack["ok"], true);

    let (status, approved) = send_json(
        &base_url,
        "POST",
        "/auth/cli/device/poll",
        &[],
        Some(json!({ "device_code": device_code })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(approved["status"], "approved");
    assert_eq!(approved["scope"], "project");
    assert_eq!(approved["project_ref"], PROJECT_REF);
    assert!(approved["access_token"]
        .as_str()
        .unwrap()
        .starts_with("sc_cli_"));
    handle.abort();
}

#[tokio::test]
async fn restored_control_bff_routes_match_strict_client_contracts() {
    let (base_url, handle) = spawn_app("http://127.0.0.1:9".to_owned()).await;
    let auth = [("authorization", "Bearer master-parity-secret-token")];

    let (status, services) = send_json(
        &base_url,
        "GET",
        &format!("/v1/projects/{PROJECT_REF}/services/control-state"),
        &auth,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(services["project_ref"], PROJECT_REF);
    assert_eq!(services["services"].as_array().unwrap().len(), 6);
    assert_eq!(services["auth_runtime"]["mode"], "local");

    let (status, proj) = send_json(
        &base_url,
        "GET",
        &format!("/v1/projects/{PROJECT_REF}/endpoint/projection"),
        &auth,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(proj["schema"], "supacloud.project-endpoints.v1");

    let (status, pool) = send_json(
        &base_url,
        "GET",
        &format!("/v1/projects/{PROJECT_REF}/pooling-state"),
        &auth,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pool["source"], "configuration");

    let (status, jwt) = send_json(
        &base_url,
        "GET",
        &format!("/v1/projects/{PROJECT_REF}/auth/jwt-settings"),
        &auth,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(jwt["execution_mode"], "local");

    let (status, saved_tpl) = send_json(
        &base_url,
        "PUT",
        &format!("/v1/projects/{PROJECT_REF}/auth/templates"),
        &auth,
        Some(json!({
            "templates": {
                "confirmation": { "subject": "Hi", "content": "<p>Hi</p>" },
                "invite": { "subject": "Inv", "content": "<p>Inv</p>" },
                "magic_link": { "subject": "ML", "content": "<p>ML</p>" },
                "recovery": { "subject": "Rec", "content": "<p>Rec</p>" },
                "email_change": { "subject": "EC", "content": "<p>EC</p>" },
                "reauthentication": { "subject": "Re", "content": "<p>Re</p>" }
            }
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved_tpl["saved"], true);

    let (status, reset_tpl) = send_json(
        &base_url,
        "DELETE",
        &format!("/v1/projects/{PROJECT_REF}/auth/templates"),
        &auth,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reset_tpl["reset"], true);

    for (method, path, body) in [
        (
            "PUT",
            format!("/v1/projects/{PROJECT_REF}/auto-branching"),
            Some(json!({ "enabled": true })),
        ),
        (
            "POST",
            format!("/v1/projects/{PROJECT_REF}/audit-sinks/flush"),
            Some(json!({})),
        ),
        (
            "POST",
            format!("/v1/projects/{PROJECT_REF}/webhooks"),
            Some(json!({ "url": "https://example.com/hook" })),
        ),
        (
            "POST",
            format!("/v1/projects/{PROJECT_REF}/tasks/task-1/cancel"),
            Some(json!({})),
        ),
        (
            "GET",
            format!("/v1/projects/{PROJECT_REF}/tasks/queues/default/stats"),
            None,
        ),
        (
            "PATCH",
            format!("/v1/projects/{PROJECT_REF}"),
            Some(json!({ "name": "Renamed Parity" })),
        ),
        ("DELETE", format!("/v1/projects/{PROJECT_REF}"), None),
    ] {
        let (st, _) = send_json(&base_url, method, &path, &auth, body).await;
        assert!(
            st.is_success(),
            "{method} {path} returned unexpected status {st}"
        );
    }
    handle.abort();
}

#[tokio::test]
async fn chat_completions_bridge_streams_sse_and_blocks_recursive_hops() {
    let sse_app = Router::new().route(
        "/v1/chat/completions",
        post(|| async {
            axum::response::Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/event-stream")
                .body(Body::from("data: {\"ok\":true}\n\ndata: [DONE]\n\n"))
                .unwrap()
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let sse_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, sse_app).await;
    });

    let (base_url, app_handle) = spawn_app(format!("http://{addr}")).await;
    let client = reqwest::Client::new();
    let resp = client
        .post(format!("{base_url}/v1/chat/completions"))
        .header("authorization", format!("Bearer {TEST_MASTER}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(r#"{"model":"gpt-4o-mini","messages":[]}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let text = resp.text().await.unwrap();
    assert!(text.contains("[DONE]"));

    let loop_resp = client
        .post(format!("{base_url}/v1/chat/completions"))
        .header("authorization", format!("Bearer {TEST_MASTER}"))
        .header("x-supacloud-dataplane-hop", "4")
        .header(header::CONTENT_TYPE, "application/json")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(loop_resp.status(), StatusCode::LOOP_DETECTED);

    app_handle.abort();
    sse_handle.abort();
}

#[tokio::test]
async fn create_table_rejects_malicious_column_type() {
    let (base_url, handle) = spawn_app("http://127.0.0.1:9".to_owned()).await;
    let auth = [("authorization", "Bearer master-parity-secret-token")];
    let (status, body) = send_json(
        &base_url,
        "POST",
        &format!("/v1/projects/{PROJECT_REF}/database/tables"),
        &auth,
        Some(json!({
            "schema": "public",
            "name": "safe_items",
            "columns": [
                { "name": "note", "type": "text); DROP TABLE x; --" }
            ]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "INVALID_SQL_TYPE");

    let (ok_status, _) = send_json(
        &base_url,
        "POST",
        &format!("/v1/projects/{PROJECT_REF}/database/tables"),
        &auth,
        Some(json!({
            "schema": "public",
            "name": "safe_items",
            "columns": [
                { "name": "amount", "type": "numeric(10, 2)" },
                { "name": "tags", "type": "text[]" }
            ]
        })),
    )
    .await;
    assert_eq!(ok_status, StatusCode::CREATED);
    handle.abort();
}
