use super::*;
use axum::http::{header, StatusCode};
use axum::routing::any;
use axum::Router;
use tokio::net::TcpListener;

async fn spawn_router(app: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), handle)
}

async fn spawn_echo_upstream() -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .fallback(any(
            |method: axum::http::Method, headers: HeaderMap, body: Bytes| async move {
                let custom_token = headers
                    .get("x-ai-token")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let content_len = headers
                    .get(header::CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let mut resp = Response::new(Body::from(
                    serde_json::to_vec(&json!({
                        "method": method.as_str(),
                        "x_ai_token": custom_token,
                        "content_length_header": content_len,
                        "body_len": body.len(),
                    }))
                    .unwrap(),
                ));
                resp.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/json"),
                );
                resp.headers_mut().append(
                    header::SET_COOKIE,
                    HeaderValue::from_static("a=1; Path=/; HttpOnly"),
                );
                resp.headers_mut().append(
                    header::SET_COOKIE,
                    HeaderValue::from_static("b=2; Path=/; SameSite=Lax"),
                );
                resp
            },
        ))
        .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024));
    spawn_router(app).await
}

#[tokio::test]
async fn function_dispatch_allows_over_2mib_preserves_custom_headers_and_multi_set_cookie() {
    let tmp = TempDir::new().unwrap();
    let fn_dir = tmp.path().join("functions").join(PROJECT);
    std::fs::create_dir_all(&fn_dir).unwrap();
    std::fs::write(
        fn_dir.join("public-upload.config.json"),
        r#"{"verify_jwt": false}"#,
    )
    .unwrap();

    let (upstream_url, upstream_handle) = spawn_echo_upstream().await;
    let mut state_inner = Arc::try_unwrap(test_gateway_state(&tmp, upstream_url.clone()))
        .ok()
        .expect("unique Arc");
    state_inner.worker_supervisor_url = upstream_url;
    let (gw_url, gw_handle) = spawn_router(build_data_gateway_router(Arc::new(state_inner))).await;

    let client = reqwest::Client::new();
    // >2 MiB payload (exceeds Axum default 2 MiB DefaultBodyLimit)
    let payload = vec![b'x'; 2_600_000];
    let resp = client
        .post(format!("{gw_url}/functions/v1/public-upload"))
        .header("host", format!("{PROJECT}.api.supacloud.test"))
        .header("x-ai-token", "custom-edge-token-123")
        .header("content-type", "application/octet-stream")
        .body(payload.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    // Multi-value Set-Cookie must survive without folding/dropping
    let cookies: Vec<String> = resp
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .map(|v| v.to_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        cookies,
        vec!["a=1; Path=/; HttpOnly", "b=2; Path=/; SameSite=Lax"]
    );

    let json: Value = resp.json().await.unwrap();
    assert_eq!(json["x_ai_token"], "custom-edge-token-123");
    assert_eq!(json["body_len"], payload.len());
    gw_handle.abort();
    upstream_handle.abort();
}

#[tokio::test]
async fn function_verify_jwt_false_allows_anonymous_while_true_and_missing_fail_closed() {
    let tmp = TempDir::new().unwrap();
    let fn_dir = tmp.path().join("functions").join(PROJECT);
    std::fs::create_dir_all(&fn_dir).unwrap();
    std::fs::write(
        fn_dir.join("open-fn.config.json"),
        r#"{"verify_jwt": false}"#,
    )
    .unwrap();
    std::fs::write(
        fn_dir.join("closed-fn.config.json"),
        r#"{"verify_jwt": true}"#,
    )
    .unwrap();

    let (upstream_url, upstream_handle) = spawn_echo_upstream().await;
    let mut state_inner = Arc::try_unwrap(test_gateway_state(&tmp, upstream_url.clone()))
        .ok()
        .expect("unique Arc");
    state_inner.worker_supervisor_url = upstream_url;
    let (gw_url, gw_handle) = spawn_router(build_data_gateway_router(Arc::new(state_inner))).await;
    let client = reqwest::Client::new();

    // verify_jwt=false succeeds without credential
    let open_resp = client
        .get(format!("{gw_url}/functions/v1/open-fn"))
        .header("host", format!("{PROJECT}.api.supacloud.test"))
        .send()
        .await
        .unwrap();
    assert_eq!(open_resp.status(), StatusCode::OK);

    // verify_jwt=true fails closed with 401 without credential
    let closed_resp = client
        .get(format!("{gw_url}/functions/v1/closed-fn"))
        .header("host", format!("{PROJECT}.api.supacloud.test"))
        .send()
        .await
        .unwrap();
    assert_eq!(closed_resp.status(), StatusCode::UNAUTHORIZED);

    // Missing config fails closed with 401
    let missing_resp = client
        .get(format!("{gw_url}/functions/v1/unconfigured-fn"))
        .header("host", format!("{PROJECT}.api.supacloud.test"))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_resp.status(), StatusCode::UNAUTHORIZED);

    // Valid opaque publishable key and secret key succeed on verify_jwt=true
    for key in ["sb_publishable_demo", "sb_secret_demo_admin"] {
        let ok_resp = client
            .get(format!("{gw_url}/functions/v1/closed-fn"))
            .header("host", format!("{PROJECT}.api.supacloud.test"))
            .header("apikey", key)
            .send()
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), StatusCode::OK, "expected 200 for {key}");
    }

    // Wrong key fails with 401
    let bad_resp = client
        .get(format!("{gw_url}/functions/v1/closed-fn"))
        .header("host", format!("{PROJECT}.api.supacloud.test"))
        .header("apikey", "sb_publishable_wrong_project")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), StatusCode::UNAUTHORIZED);

    gw_handle.abort();
    upstream_handle.abort();
}
