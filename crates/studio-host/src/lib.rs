#![forbid(unsafe_code)]

pub mod cli_auth_flows;
pub mod config;
pub mod grafana_proxy;
pub mod mcp_server;
pub mod observability;
pub mod openapi;
pub mod probes;
pub mod server;
pub mod static_assets;
pub mod studio_auth;
pub mod ws_bus;

#[cfg(test)]
mod parity_contract_tests;

pub use config::{
    resolve_web_console_dir, StudioHostConfig, DEFAULT_STUDIO_HOST_BIND,
    SUPABASE_COMPAT_API_VERSION,
};
pub use grafana_proxy::render_grafana_subpath_config;
pub use mcp_server::{MCP_MAX_BODY_BYTES, MCP_PROTOCOL_VERSION};
pub use openapi::build_openapi_document;
pub use server::{
    build_studio_host_router, run_studio_host_with_args, run_studio_host_with_ops, StudioHostState,
};
pub use ws_bus::{
    TaskBroadcastBus, TaskBroadcastEnvelope, MAX_BROADCAST_SIZE_BYTES, MAX_CONNECTIONS_PER_PROJECT,
};

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;
    use axum::Router;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use futures_util::{SinkExt, StreamExt};
    use std::io::Write;
    use std::net::SocketAddr;
    use std::sync::Arc;
    use supacloud_meta_db::{
        CliSessionRecord, CliSessionScope, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, ProjectCatalogEntry, STUDIO_SESSION_COOKIE,
    };
    use tempfile::TempDir;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::Message as WsMessage;

    struct TestServerHarness {
        addr: SocketAddr,
        base_url: String,
        state: Arc<StudioHostState>,
        session_store: Arc<InMemoryStudioSessionStore>,
        project_store: Arc<InMemoryProjectCatalogStore>,
        _console_dir: TempDir,
        _acme_dir: TempDir,
    }

    async fn spawn_test_harness(grafana_upstream: Option<String>) -> TestServerHarness {
        let console_dir = TempDir::new().expect("console tempdir");
        let acme_dir = TempDir::new().expect("acme tempdir");

        std::fs::write(
            console_dir.path().join("index.html"),
            b"<!doctype html><html><body>SupaCloud Studio</body></html>",
        )
        .unwrap();

        let immutable_dir = console_dir.path().join("_app/immutable/chunks");
        std::fs::create_dir_all(&immutable_dir).unwrap();
        let raw_js = b"console.log('supacloud-wave12-chunk');";
        std::fs::write(immutable_dir.join("entry.deadbeef.js"), raw_js).unwrap();
        std::fs::write(
            immutable_dir.join("entry.deadbeef.js.br"),
            b"BROTLI_PRECOMPRESSED_PAYLOAD",
        )
        .unwrap();

        let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
        gz.write_all(raw_js).unwrap();
        let gz_bytes = gz.finish().unwrap();
        std::fs::write(immutable_dir.join("entry.deadbeef.js.gz"), gz_bytes).unwrap();

        let acme_well_known = acme_dir.path().join(".well-known/acme-challenge");
        std::fs::create_dir_all(&acme_well_known).unwrap();
        std::fs::write(
            acme_well_known.join("valid_token-123"),
            b"valid_token-123.thumbprint_xyz",
        )
        .unwrap();

        let session_store = Arc::new(InMemoryStudioSessionStore::new());
        let project_store = Arc::new(InMemoryProjectCatalogStore::new(vec![
            ProjectCatalogEntry {
                id: "proj-uuid-1".to_owned(),
                project_ref: "abcdefghijklmnopqrst".to_owned(),
                name: "Alpha Tenant".to_owned(),
                status: "active_healthy".to_owned(),
                region: "ap-southeast-1".to_owned(),
                db_name: "supa_abcdefghijklmnopqrst".to_owned(),
                db_user: "role_abcdefghijklmnopqrst".to_owned(),
                secret_key_hash: None,
                created_at_iso: "2026-12-20T00:00:00.000Z".to_owned(),
                updated_at_iso: None,
            },
        ]));
        let audit = Arc::new(MemoryAuditSink::new());

        let config = StudioHostConfig {
            bind_addr: "127.0.0.1:0".to_owned(),
            web_console_dir: Some(console_dir.path().to_path_buf()),
            acme_http_webroot: acme_dir.path().to_path_buf(),
            database_url: None,
            master_token: Some("master-secret-wave12".to_owned()),
            studio_admin_username: "admin".to_owned(),
            studio_admin_password: "correct-horse-battery-staple".to_owned(),
            secrets_encryption_key: "wave12-secrets-master-key-32bytes!".to_owned(),
            metrics_token: Some("metrics-scrape-token".to_owned()),
            grafana_upstream_url: grafana_upstream,
            data_gateway_url: "http://127.0.0.1:9112".to_owned(),
            opsd_url: "http://127.0.0.1:9110".to_owned(),
            realtime_upstream_url: "http://127.0.0.1:4000".to_owned(),
            realtime_control_token: Some("rt-control-token-wave12".to_owned()),
            base_domain: "supacloud.test".to_owned(),
            edge_runtime_bin: "supacloud-edge-runtime".to_owned(),
            bootstrap_setup_completed: true,
            rate_limit_max: 600,
        };

        let state = StudioHostState::with_stores(
            config,
            None,
            session_store.clone(),
            project_store.clone(),
            audit,
        )
        .unwrap();

        let router = build_studio_host_router(Arc::clone(&state));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        TestServerHarness {
            addr,
            base_url: format!("http://{addr}"),
            state,
            session_store,
            project_store,
            _console_dir: console_dir,
            _acme_dir: acme_dir,
        }
    }

    #[tokio::test]
    async fn serves_precompressed_static_assets_etag_304_strict_immutable_404_and_spa_fallback() {
        let harness = spawn_test_harness(None).await;
        let client = reqwest::Client::builder()
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .build()
            .unwrap();

        // 1. Brotli negotiation + immutable cache-control + global trace/version headers
        let br_resp = client
            .get(format!(
                "{}/_app/immutable/chunks/entry.deadbeef.js",
                harness.base_url
            ))
            .header("Accept-Encoding", "gzip, br")
            .send()
            .await
            .unwrap();
        assert_eq!(br_resp.status(), 200);
        assert_eq!(
            br_resp
                .headers()
                .get("content-encoding")
                .unwrap()
                .to_str()
                .unwrap(),
            "br"
        );
        assert_eq!(
            br_resp
                .headers()
                .get("cache-control")
                .unwrap()
                .to_str()
                .unwrap(),
            "public, max-age=31536000, immutable"
        );
        assert_eq!(
            br_resp
                .headers()
                .get("x-supabase-api-version")
                .unwrap()
                .to_str()
                .unwrap(),
            "2024-01-01"
        );
        assert!(br_resp.headers().contains_key("traceparent"));
        let etag = br_resp
            .headers()
            .get("etag")
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        assert!(etag.starts_with("W/\""));
        assert_eq!(
            br_resp.bytes().await.unwrap().as_ref(),
            b"BROTLI_PRECOMPRESSED_PAYLOAD"
        );

        // 2. Weak ETag If-None-Match -> 304 Not Modified
        let not_mod = client
            .get(format!(
                "{}/_app/immutable/chunks/entry.deadbeef.js",
                harness.base_url
            ))
            .header("Accept-Encoding", "gzip, br")
            .header("If-None-Match", &etag)
            .send()
            .await
            .unwrap();
        assert_eq!(not_mod.status(), 304);

        // 3. Gzip negotiation when br is absent
        let gz_resp = client
            .get(format!(
                "{}/_app/immutable/chunks/entry.deadbeef.js",
                harness.base_url
            ))
            .header("Accept-Encoding", "gzip")
            .send()
            .await
            .unwrap();
        assert_eq!(gz_resp.status(), 200);
        assert_eq!(
            gz_resp
                .headers()
                .get("content-encoding")
                .unwrap()
                .to_str()
                .unwrap(),
            "gzip"
        );

        // 4. Missing /_app/immutable/* MUST strictly 404 (never index.html)
        let miss_immutable = client
            .get(format!(
                "{}/_app/immutable/chunks/missing.12345678.js",
                harness.base_url
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(miss_immutable.status(), 404);

        // 5. Unmatched /v1/* MUST return JSON 404 (never SPA index.html)
        let miss_api = client
            .get(format!("{}/v1/nonexistent-endpoint", harness.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(miss_api.status(), 404);
        let miss_json: serde_json::Value = miss_api.json().await.unwrap();
        assert_eq!(miss_json["code"], "404");

        // 6. Extensionless SPA navigation route falls back to index.html with Cache-Control: no-cache
        let spa_resp = client
            .get(format!(
                "{}/project/abcdefghijklmnopqrst/editor",
                harness.base_url
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(spa_resp.status(), 200);
        assert_eq!(
            spa_resp
                .headers()
                .get("cache-control")
                .unwrap()
                .to_str()
                .unwrap(),
            "no-cache"
        );
        let spa_html = spa_resp.text().await.unwrap();
        assert!(spa_html.contains("SupaCloud Studio"));
    }

    #[tokio::test]
    async fn probes_health_draining_metrics_acme_and_grafana_proxy_work() {
        // Mock Grafana upstream server
        let grafana_mock = Router::new()
            .route(
                "/dashboards",
                get(|| async {
                    (
                        axum::http::StatusCode::FOUND,
                        [(axum::http::header::LOCATION, "/login")],
                        "",
                    )
                }),
            )
            .route("/api/health", get(|| async { "grafana-ok" }));
        let g_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let g_addr = g_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(g_listener, grafana_mock).await;
        });

        let harness = spawn_test_harness(Some(format!("http://{g_addr}"))).await;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        // /health 200 -> draining 503 -> restore 200
        let h_ok = client
            .get(format!("{}/health", harness.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(h_ok.status(), 200);

        harness.state.set_draining(true);
        let h_drain = client
            .get(format!("{}/health", harness.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(h_drain.status(), 503);
        harness.state.set_draining(false);

        // /metrics bearer guard
        let m_unauth = client
            .get(format!("{}/metrics", harness.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(m_unauth.status(), 401);

        let v_ok: serde_json::Value = client
            .get(format!("{}/version", harness.base_url))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(v_ok["postgres_baseline"], "19");

        let m_ok = client
            .get(format!("{}/metrics", harness.base_url))
            .bearer_auth("metrics-scrape-token")
            .send()
            .await
            .unwrap();
        assert_eq!(m_ok.status(), 200);
        let metrics_text = m_ok.text().await.unwrap();
        assert!(metrics_text.contains("supacloud_studio_host_requests_total"));
        assert!(metrics_text.contains("supacloud_management_http_requests_total"));
        assert!(metrics_text.contains("supacloud_management_http_errors_total"));
        assert!(metrics_text.contains("supacloud_management_http_request_duration_ms_bucket"));

        // ACME HTTP-01 challenge
        let acme_ok = client
            .get(format!(
                "{}/.well-known/acme-challenge/valid_token-123",
                harness.base_url
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(acme_ok.status(), 200);
        assert_eq!(
            acme_ok.text().await.unwrap(),
            "valid_token-123.thumbprint_xyz"
        );

        let acme_bad = client
            .get(format!(
                "{}/.well-known/acme-challenge/bad$token",
                harness.base_url
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(acme_bad.status(), 404);

        // Grafana INI subpath config renderer
        let rendered_ini = render_grafana_subpath_config("[server]\nhttp_port = 3000\n").unwrap();
        assert!(rendered_ini.contains("serve_from_sub_path = true"));
        assert!(rendered_ini.contains("/grafana/"));
        assert!(rendered_ini.contains("cookie_samesite = strict"));

        // Grafana proxy requires auth and rewrites Location to /grafana/login
        let g_unauth = client
            .get(format!("{}/grafana/dashboards", harness.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(g_unauth.status(), 401);

        let g_redir = client
            .get(format!("{}/grafana/dashboards", harness.base_url))
            .bearer_auth("master-secret-wave12")
            .send()
            .await
            .unwrap();
        assert_eq!(g_redir.status(), 302);
        assert_eq!(
            g_redir.headers().get("location").unwrap().to_str().unwrap(),
            "/grafana/login"
        );
    }

    #[tokio::test]
    async fn studio_cookie_csrf_cli_sessions_platform_compat_and_control_bff_work() {
        let harness = spawn_test_harness(None).await;
        let client = reqwest::Client::new();

        // Cross-origin login rejected with 403
        let csrf_login = client
            .post(format!("{}/auth/login", harness.base_url))
            .header("Origin", "https://attacker.example")
            .json(&serde_json::json!({
                "username": "admin",
                "password": "correct-horse-battery-staple"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(csrf_login.status(), 403);

        // Same-origin Studio login issues __Host-supacloud_session cookie
        let host_authority = harness.addr.to_string();
        let origin = format!("http://{host_authority}");
        let login_ok = client
            .post(format!("{}/auth/login", harness.base_url))
            .header("Origin", &origin)
            .json(&serde_json::json!({
                "username": "admin",
                "password": "correct-horse-battery-staple"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(login_ok.status(), 200);
        let set_cookie = login_ok
            .headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        assert!(set_cookie.starts_with(&format!("{STUDIO_SESSION_COOKIE}=")));
        assert!(set_cookie.contains("HttpOnly; Secure; SameSite=Strict"));
        let cookie_kv = set_cookie.split(';').next().unwrap().to_owned();

        // /platform/projects returns 404 without Studio UI host header, 200 with it
        let plat_no_host = client
            .get(format!("{}/platform/projects", harness.base_url))
            .header("Cookie", &cookie_kv)
            .send()
            .await
            .unwrap();
        assert_eq!(plat_no_host.status(), 404);

        let plat_ok = client
            .get(format!("{}/platform/projects", harness.base_url))
            .header("Cookie", &cookie_kv)
            .header("x-supacloud-ui-host", "studio")
            .send()
            .await
            .unwrap();
        assert_eq!(plat_ok.status(), 200);
        let projects: Vec<serde_json::Value> = plat_ok.json().await.unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0]["ref"], "abcdefghijklmnopqrst");

        // Control-BFF create project + CSRF enforcement on cookie POST
        let bff_csrf_blocked = client
            .post(format!("{}/v1/projects", harness.base_url))
            .header("Cookie", &cookie_kv)
            .header("Origin", "https://evil.example")
            .json(&serde_json::json!({ "name": "Blocked Project" }))
            .send()
            .await
            .unwrap();
        assert_eq!(bff_csrf_blocked.status(), 403);

        let bff_create = client
            .post(format!("{}/v1/projects", harness.base_url))
            .header("Cookie", &cookie_kv)
            .header("Origin", &origin)
            .json(&serde_json::json!({
                "name": "Beta Project",
                "project_ref": "betaproject1234567890"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(bff_create.status(), 201);
        let created_json: serde_json::Value = bff_create.json().await.unwrap();
        assert!(created_json["publishable_key"]
            .as_str()
            .unwrap()
            .starts_with("sb_publishable_"));

        // Pure-Rust prebundled Edge Function deploy + two-phase GoTrue user deletion fence
        let bundle_code = "export default { fetch() { return new Response('ok'); } };";
        let fn_resp = client
            .post(format!(
                "{}/v1/projects/betaproject1234567890/functions",
                harness.base_url
            ))
            .bearer_auth("master-secret-wave12")
            .json(&serde_json::json!({
                "slug": "hello-rust",
                "code": bundle_code,
                "prebundled": true
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(fn_resp.status(), 201);

        let del_user = client
            .delete(format!(
                "{}/v1/projects/betaproject1234567890/auth/users/00000000-0000-4000-8000-000000000099",
                harness.base_url
            ))
            .bearer_auth("master-secret-wave12")
            .send()
            .await
            .unwrap();
        assert_eq!(del_user.status(), 200);
        let del_json: serde_json::Value = del_user.json().await.unwrap();
        assert_eq!(del_json["fence"]["status"], "deleted");

        // CLI session verification & revocation
        let raw_cli_tok = "sc_cli_wave12_integration_token_123456";
        harness.session_store.insert_cli_session_for_test(
            raw_cli_tok,
            CliSessionRecord {
                id: "cli-1".to_owned(),
                username: "admin".to_owned(),
                scope: CliSessionScope::Project,
                project_ref: Some("abcdefghijklmnopqrst".to_owned()),
                label: "ci-runner".to_owned(),
                expires_at_ms: u64::MAX / 2,
            },
        );
        let cli_check = client
            .get(format!("{}/auth/cli/session", harness.base_url))
            .bearer_auth(raw_cli_tok)
            .send()
            .await
            .unwrap();
        assert_eq!(cli_check.status(), 200);
        let _ = &harness.project_store;
    }

    #[tokio::test]
    async fn openapi_303_mcp_64kb_and_ws_tasks_reauth_and_broadcast_work() {
        let harness = spawn_test_harness(None).await;
        let client = reqwest::Client::new();

        // 1. OpenAPI 3.0.3 /swagger/json
        let oa_resp = client
            .get(format!("{}/swagger/json", harness.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(oa_resp.status(), 200);
        let doc: serde_json::Value = oa_resp.json().await.unwrap();
        assert_eq!(doc["openapi"], "3.0.3");
        assert!(doc["paths"]["/v1/projects/{project_ref}/database/query"].is_object());
        assert!(doc["components"]["securitySchemes"]["cookieAuth"].is_object());

        // 2. Stateless MCP JSON-RPC 2.0 initialize + tools/call + >64 KiB body rejection
        let mcp_init = client
            .post(format!("{}/mcp", harness.base_url))
            .bearer_auth("master-secret-wave12")
            .json(&serde_json::json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {}
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(mcp_init.status(), 200);
        let mcp_json: serde_json::Value = mcp_init.json().await.unwrap();
        assert_eq!(mcp_json["result"]["protocolVersion"], MCP_PROTOCOL_VERSION);

        let oversized_body = "x".repeat(MCP_MAX_BODY_BYTES + 1024);
        let mcp_413 = client
            .post(format!("{}/mcp", harness.base_url))
            .bearer_auth("master-secret-wave12")
            .header("Content-Type", "application/json")
            .body(oversized_body)
            .send()
            .await
            .unwrap();
        assert_eq!(mcp_413.status(), 413);

        // 3. /ws/tasks authenticated upgrade, dynamic re-auth, and task broadcast reception
        let ws_url = format!(
            "ws://{}/ws/tasks?project_ref=abcdefghijklmnopqrst",
            harness.addr
        );
        let mut ws_req = ws_url.into_client_request().unwrap();
        ws_req.headers_mut().insert(
            "Authorization",
            "Bearer master-secret-wave12".parse().unwrap(),
        );

        let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
        let first_msg = ws_stream.next().await.unwrap().unwrap();
        let first_val: serde_json::Value =
            serde_json::from_str(first_msg.to_text().unwrap()).unwrap();
        assert_eq!(first_val["type"], "connected");

        // Broadcast task event to matching project_ref
        harness
            .state
            .ws_bus
            .publish_task_event(&TaskBroadcastEnvelope {
                event: "task.updated".to_owned(),
                project_ref: Some("abcdefghijklmnopqrst".to_owned()),
                task_id: "task-123".to_owned(),
                status: "succeeded".to_owned(),
                payload: serde_json::json!({ "progress": 100 }),
            })
            .unwrap();

        let bcast_msg = ws_stream.next().await.unwrap().unwrap();
        let bcast_val: serde_json::Value =
            serde_json::from_str(bcast_msg.to_text().unwrap()).unwrap();
        assert_eq!(bcast_val["task_id"], "task-123");

        // Dynamic re-auth with invalid token immediately closes socket with auth_error
        ws_stream
            .send(WsMessage::Text(
                serde_json::json!({
                    "type": "auth",
                    "token": "invalid-token"
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let err_msg = ws_stream.next().await.unwrap().unwrap();
        let err_val: serde_json::Value = serde_json::from_str(err_msg.to_text().unwrap()).unwrap();
        assert_eq!(err_val["type"], "auth_error");
    }

    #[tokio::test]
    async fn wave16_vertical_domains_crud_and_platform_ops_routes_work() {
        let harness = spawn_test_harness(None).await;
        let client = reqwest::Client::new();
        let base = &harness.base_url;
        let token = "master-secret-wave12";
        let project = "betaproject1234567890";

        for domain in supacloud_meta_db::STANDARD_VERTICAL_DOMAINS {
            let resp = client
                .get(format!("{base}/v1/projects/{project}/vertical/{domain}"))
                .bearer_auth(token)
                .send()
                .await
                .unwrap();
            let status = resp.status();
            let body = resp.text().await.unwrap();
            assert_eq!(
                status, 200,
                "vertical domain {domain} must be mounted: {body}"
            );
        }

        let created = client
            .post(format!(
                "{base}/v1/projects/{project}/vertical/applications"
            ))
            .bearer_auth(token)
            .json(&serde_json::json!({"name": "web", "payload": {"runtime": "node", "port": 3000}}))
            .send()
            .await
            .unwrap();
        assert_eq!(created.status(), 201);
        let item: serde_json::Value = created.json().await.unwrap();
        let id = item["id"].as_str().unwrap().to_owned();

        let list: serde_json::Value = client
            .get(format!(
                "{base}/v1/projects/{project}/vertical/applications"
            ))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(list["items"].as_array().unwrap().len(), 1);

        let updated: serde_json::Value = client
            .put(format!(
                "{base}/v1/projects/{project}/vertical/applications/{id}"
            ))
            .bearer_auth(token)
            .json(&serde_json::json!({"payload": {"runtime": "bun", "port": 3001}}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(updated["payload"]["runtime"], "bun");

        let deleted = client
            .delete(format!(
                "{base}/v1/projects/{project}/vertical/applications/{id}"
            ))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(deleted.status(), 200);

        let branch = client
            .post(format!("{base}/v1/projects/{project}/branches"))
            .bearer_auth(token)
            .json(&serde_json::json!({"branch_name": "feature-x"}))
            .send()
            .await
            .unwrap();
        assert_eq!(branch.status(), 201);
        let branch_json: serde_json::Value = branch.json().await.unwrap();
        assert_eq!(branch_json["engine"], "supacloud-platformd/branch-clone");
        assert_eq!(branch_json["branch_name"], "feature-x");
        assert_eq!(branch_json["strategy"], "logical_template");

        let offline: serde_json::Value = client
            .get(format!("{base}/v1/offline-packages"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(offline["engine"], "supacloud-platformd");
    }

    #[tokio::test]
    async fn wave15_16_gotrue_12_surfaces_direct_vertical_routes_and_postrust_guard_work() {
        let harness = spawn_test_harness(None).await;
        let client = reqwest::Client::new();
        let base = &harness.base_url;
        let token = "master-secret-wave12";
        let project = "abcdefghijklmnopqrst";

        // 1. GoTrue 12-surface Auth BFF: create user, fetch user, SCIM 501, OAuth client secret rotation, S3 creds
        let create_u = client
            .post(format!("{base}/v1/projects/{project}/auth/users"))
            .bearer_auth(token)
            .json(&serde_json::json!({ "email": "dev@supacloud.io", "email_confirm": true }))
            .send()
            .await
            .unwrap();
        assert_eq!(create_u.status(), 201);
        let u_json: serde_json::Value = create_u.json().await.unwrap();
        let uid = u_json["id"].as_str().unwrap();

        let get_u = client
            .get(format!("{base}/v1/projects/{project}/auth/users/{uid}"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(get_u.status(), 200);

        let scim = client
            .get(format!("{base}/v1/projects/{project}/auth/scim/Users"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(scim.status(), 501);

        let oauth = client
            .post(format!(
                "{base}/v1/projects/{project}/auth/oauth-server/clients"
            ))
            .bearer_auth(token)
            .json(&serde_json::json!({ "name": "Studio OAuth" }))
            .send()
            .await
            .unwrap();
        assert_eq!(oauth.status(), 201);
        let oauth_val: serde_json::Value = oauth.json().await.unwrap();
        let cid = oauth_val["client_id"].as_str().unwrap();

        let rot = client
            .post(format!(
                "{base}/v1/projects/{project}/auth/oauth-server/clients/{cid}/rotate-secret"
            ))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(rot.status(), 200);

        let s3 = client
            .post(format!(
                "{base}/v1/projects/{project}/storage/s3/credentials"
            ))
            .bearer_auth(token)
            .json(&serde_json::json!({ "description": "s3-cli" }))
            .send()
            .await
            .unwrap();
        assert_eq!(s3.status(), 201);

        // 2. Direct canonical vertical domain URLs (/v1/projects/{ref}/flags & /v1/projects/{ref}/log-drains)
        let flag_create = client
            .post(format!("{base}/v1/projects/{project}/flags"))
            .bearer_auth(token)
            .json(&serde_json::json!({ "name": "dark-mode", "payload": { "enabled": true } }))
            .send()
            .await
            .unwrap();
        assert_eq!(flag_create.status(), 201);
        let flag_item: serde_json::Value = flag_create.json().await.unwrap();
        let flag_id = flag_item["id"].as_str().unwrap();

        let flag_list: serde_json::Value = client
            .get(format!("{base}/v1/projects/{project}/flags"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(flag_list["items"].as_array().unwrap().len(), 1);

        let flag_del = client
            .delete(format!("{base}/v1/projects/{project}/flags/{flag_id}"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(flag_del.status(), 200);

        // 3. Postrust SDK REST blocked system path guard
        let blocked = client
            .get(format!("{base}/rest/v1/rpc/pg_read_file"))
            .send()
            .await
            .unwrap();
        assert_eq!(blocked.status(), 403);
    }

    #[tokio::test]
    async fn round2_realtime_ws_apikey_discovery_host_rewrite_crdt_and_control_api_work() {
        use axum::extract::ws::WebSocketUpgrade;
        use axum::http::{HeaderMap, StatusCode, Uri};
        use axum::response::IntoResponse;
        use axum::Json;

        let rt_mock = Router::new()
            .route(
                "/socket/websocket",
                get(
                    |uri: Uri, headers: HeaderMap, ws: WebSocketUpgrade| async move {
                        let host = headers
                            .get(axum::http::header::HOST)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_owned();
                        let project_ref = headers
                            .get("x-supacloud-project-ref")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_owned();
                        let query = uri.query().unwrap_or("").to_owned();
                        ws.on_upgrade(move |mut socket| async move {
                            let hello = serde_json::json!({
                                "event": "phx_reply",
                                "host": host,
                                "project_ref": project_ref,
                                "query": query,
                            });
                            let _ = socket
                                .send(axum::extract::ws::Message::Text(hello.to_string().into()))
                                .await;
                            while let Some(Ok(msg)) = socket.recv().await {
                                if let axum::extract::ws::Message::Text(t) = msg {
                                    let _ = socket
                                        .send(axum::extract::ws::Message::Text(
                                            format!("echo:{t}").into(),
                                        ))
                                        .await;
                                }
                            }
                        })
                    },
                ),
            )
            .route(
                "/realtime/v1/crdt/{tenant}/{room}",
                get(
                    |axum::extract::Path((tenant, room)): axum::extract::Path<(String, String)>,
                     ws: WebSocketUpgrade| async move {
                        ws.on_upgrade(move |mut socket| async move {
                            let _ = socket
                                .send(axum::extract::ws::Message::Text(
                                    format!("crdt:{tenant}:{room}").into(),
                                ))
                                .await;
                        })
                    },
                ),
            )
            .route(
                "/api/tenants",
                get(|headers: HeaderMap| async move {
                    let auth = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth != "Bearer rt-control-token-wave12" {
                        return (
                            StatusCode::FORBIDDEN,
                            Json(serde_json::json!({"error": "bad_control_token"})),
                        )
                            .into_response();
                    }
                    (
                        StatusCode::OK,
                        Json(serde_json::json!({
                            "data": [{"external_id": "abcdefghijklmnopqrst"}],
                            "injected_project_ref": headers
                                .get("x-supacloud-project-ref")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                        })),
                    )
                        .into_response()
                }),
            );
        let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rt_addr = rt_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(rt_listener, rt_mock).await;
        });

        let tenants_tmp = TempDir::new().unwrap();
        std::fs::write(
            tenants_tmp.path().join("abcdefghijklmnopqrst.env"),
            concat!(
                "SUPABASE_PUBLISHABLE_KEY=sb_publishable_rt_alpha\n",
                "SUPABASE_SECRET_KEY=sb_secret_rt_alpha\n",
                "SUPABASE_ANON_KEY=anon.jwt.alpha\n",
                "SUPABASE_SERVICE_ROLE_KEY=srv.jwt.alpha\n",
            ),
        )
        .unwrap();

        let console_dir = TempDir::new().unwrap();
        let acme_dir = TempDir::new().unwrap();
        let session_store = Arc::new(InMemoryStudioSessionStore::new());
        let project_store = Arc::new(InMemoryProjectCatalogStore::default());
        let audit = Arc::new(MemoryAuditSink::new());

        let config = StudioHostConfig {
            bind_addr: "127.0.0.1:0".to_owned(),
            web_console_dir: Some(console_dir.path().to_path_buf()),
            acme_http_webroot: acme_dir.path().to_path_buf(),
            database_url: None,
            master_token: Some("master-secret-wave12".to_owned()),
            studio_admin_username: "admin".to_owned(),
            studio_admin_password: "correct-horse-battery-staple".to_owned(),
            secrets_encryption_key: "wave12-secrets-master-key-32bytes!".to_owned(),
            metrics_token: None,
            grafana_upstream_url: None,
            data_gateway_url: format!("{}://127.0.0.1:9", "http"),
            opsd_url: format!("{}://127.0.0.1:9", "http"),
            realtime_upstream_url: format!("{}://{rt_addr}", "http"),
            realtime_control_token: Some("rt-control-token-wave12".to_owned()),
            base_domain: "supacloud.test".to_owned(),
            edge_runtime_bin: "supacloud-edge-runtime".to_owned(),
            bootstrap_setup_completed: true,
            rate_limit_max: 600,
        };

        let mut state_inner =
            StudioHostState::with_stores(config, None, session_store, project_store, audit)
                .unwrap();
        {
            let st = Arc::get_mut(&mut state_inner).unwrap();
            let bff = Arc::get_mut(&mut st.bff_state).unwrap();
            bff.tenants_dir = tenants_tmp.path().to_path_buf();
        }
        let router = build_studio_host_router(state_inner);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let base_http = format!("{}://{addr}", "http");
        let base_ws = format!("{}://{addr}", "ws");
        let client = reqwest::Client::new();

        let missing_key = client
            .get(format!("{base_http}/realtime/v1/websocket"))
            .header("Connection", "Upgrade")
            .header("Upgrade", "websocket")
            .header("Sec-WebSocket-Version", "13")
            .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
            .send()
            .await
            .unwrap();
        assert_eq!(missing_key.status(), 401);

        let unknown_key = client
            .get(format!(
                "{base_http}/realtime/v1/websocket?apikey=sb_publishable_unknown"
            ))
            .header("Connection", "Upgrade")
            .header("Upgrade", "websocket")
            .header("Sec-WebSocket-Version", "13")
            .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
            .send()
            .await
            .unwrap();
        assert_eq!(unknown_key.status(), 401);

        let mismatch_ref = client
            .get(format!(
                "{base_http}/realtime/v1/websocket?apikey=sb_publishable_rt_alpha"
            ))
            .header("x-supacloud-project-ref", "betaproject1234567890")
            .header("Connection", "Upgrade")
            .header("Upgrade", "websocket")
            .header("Sec-WebSocket-Version", "13")
            .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
            .send()
            .await
            .unwrap();
        assert_eq!(mismatch_ref.status(), 403);

        let (mut ws_conn, _) = tokio_tungstenite::connect_async(format!(
            "{base_ws}/realtime/v1/websocket?apikey=sb_publishable_rt_alpha&vsn=1.0.0"
        ))
        .await
        .unwrap();

        let first = ws_conn.next().await.unwrap().unwrap();
        let meta: serde_json::Value = serde_json::from_str(first.to_text().unwrap()).unwrap();
        assert_eq!(meta["project_ref"], "abcdefghijklmnopqrst");
        assert!(meta["query"]
            .as_str()
            .unwrap()
            .contains("apikey=anon.jwt.alpha"));
        let upstream_host = meta["host"].as_str().unwrap();
        assert!(
            upstream_host == "abcdefghijklmnopqrst.api.supacloud.test"
                || upstream_host == "realtime-dev.supabase-realtime"
        );

        ws_conn
            .send(WsMessage::Text("ping-1".into()))
            .await
            .unwrap();
        let echo1 = ws_conn.next().await.unwrap().unwrap();
        assert_eq!(echo1.to_text().unwrap(), "echo:ping-1");

        ws_conn
            .send(WsMessage::Text("ping-2".into()))
            .await
            .unwrap();
        let echo2 = ws_conn.next().await.unwrap().unwrap();
        assert_eq!(echo2.to_text().unwrap(), "echo:ping-2");
        let _ = ws_conn.close(None).await;

        let (mut crdt_ws, _) = tokio_tungstenite::connect_async(format!(
            "{base_ws}/realtime/v1/crdt/abcdefghijklmnopqrst/doc-room?apikey=sb_publishable_rt_alpha"
        ))
        .await
        .unwrap();
        let crdt_msg = crdt_ws.next().await.unwrap().unwrap();
        assert_eq!(
            crdt_msg.to_text().unwrap(),
            "crdt:abcdefghijklmnopqrst:doc-room"
        );
        let _ = crdt_ws.close(None).await;

        let api_unauth = client
            .get(format!("{base_http}/realtime/v1/api/tenants"))
            .send()
            .await
            .unwrap();
        assert_eq!(api_unauth.status(), 401);

        let api_anon = client
            .get(format!("{base_http}/realtime/v1/api/tenants"))
            .header("apikey", "sb_publishable_rt_alpha")
            .send()
            .await
            .unwrap();
        assert_eq!(api_anon.status(), 401);

        let api_ok = client
            .get(format!("{base_http}/realtime/v1/api/tenants"))
            .header("apikey", "sb_secret_rt_alpha")
            .send()
            .await
            .unwrap();
        assert_eq!(api_ok.status(), 200);
        let api_json: serde_json::Value = api_ok.json().await.unwrap();
        assert_eq!(api_json["injected_project_ref"], "abcdefghijklmnopqrst");
        assert_eq!(api_json["data"][0]["external_id"], "abcdefghijklmnopqrst");

        // Cross-tenant & platform-mutating routes must fail closed (403) for tenant sb_secret_* keys.
        let cross_tenant_get = client
            .get(format!(
                "{base_http}/realtime/v1/api/tenants/zzzzzzzzzzzzzzzzzzzz"
            ))
            .header("apikey", "sb_secret_rt_alpha")
            .send()
            .await
            .unwrap();
        assert_eq!(cross_tenant_get.status(), 403);

        let self_tenant_delete = client
            .delete(format!(
                "{base_http}/realtime/v1/api/tenants/abcdefghijklmnopqrst"
            ))
            .header("apikey", "sb_secret_rt_alpha")
            .send()
            .await
            .unwrap();
        assert_eq!(self_tenant_delete.status(), 403);

        let cross_tenant_broadcast = client
            .post(format!("{base_http}/realtime/v1/api/broadcast"))
            .header("apikey", "sb_secret_rt_alpha")
            .json(&serde_json::json!({
                "tenant_id": "zzzzzzzzzzzzzzzzzzzz",
                "topic": "room-1",
                "payload": { "hello": "world" }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(cross_tenant_broadcast.status(), 403);
    }
}
