use super::*;

#[tokio::test]
async fn function_verify_jwt_false_skips_gateway_auth_and_forwards_x_ai_token() {
    let http = reqwest::Client::new();
    let upstream = Router::new().fallback(
        |uri: axum::http::Uri, headers: HeaderMap, body: String| async move {
            assert_eq!(headers["x-supacloud-project-ref"], PROJECT);
            assert_eq!(headers["x-supacloud-role"], "anon");
            assert_eq!(headers["x-ai-token"], "lims-secret-token");
            Json(json!({ "uri": uri.to_string(), "body": body }))
        },
    );
    let tmp = TempDir::new().unwrap();
    let functions_dir = tmp.path().join("functions").join(PROJECT);
    std::fs::create_dir_all(&functions_dir).unwrap();
    let config = functions_dir.join("data-organization.config.json");
    std::fs::write(&config, r#"{"verify_jwt":false,"version":"72"}"#).unwrap();
    let mut state = test_gateway_state(&tmp, String::new());
    Arc::get_mut(&mut state).unwrap().worker_supervisor_url = serve_test_router(upstream).await;
    let gateway = serve_test_router(build_data_gateway_router(state)).await;

    let response = http
        .post(format!("{gateway}/functions/v1/data-organization"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("x-ai-token", "lims-secret-token")
        .body("payload")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value = response.json().await.unwrap();
    assert_eq!(
        body["uri"],
        "/dispatch/vxmnblbzsxzutzrjntyu/data-organization"
    );
    assert_eq!(body["body"], "payload");

    // Flipping the authoritative function config back to verify_jwt=true
    // restores gateway authentication without a restart or snapshot publish.
    std::fs::write(&config, r#"{"verify_jwt":true,"version":"730"}"#).unwrap();
    let denied = http
        .post(format!("{gateway}/functions/v1/data-organization"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("x-ai-token", "lims-secret-token")
        .body("payload")
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
}

#[test]
fn root_function_dispatch_forwards_without_trailing_slash() {
    assert_eq!(forwarded_subpath_with_query("/", ""), "");
    assert_eq!(forwarded_subpath_with_query("/", "?limit=1"), "?limit=1");
    assert_eq!(
        forwarded_subpath_with_query("/access-context", ""),
        "/access-context"
    );
    assert_eq!(
        forwarded_subpath_with_query("/access-context", "?limit=1"),
        "/access-context?limit=1"
    );
}
