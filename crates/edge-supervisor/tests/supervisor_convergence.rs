use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::fs;
use std::sync::Arc;
use supacloud_edge_supervisor::server::{build_edge_supervisor_router, EdgeSupervisorState};

#[tokio::test]
async fn control_routes_activation_fences_metrics_auth_and_env_observation() {
    let tmp = tempfile::tempdir().unwrap();
    let functions_root = tmp.path().join("functions");
    let tenants_dir = tmp.path().join("tenants");
    let project_ref = "proj123456";
    let fn_dir = functions_root.join(project_ref).join("hello");
    fs::create_dir_all(&fn_dir).unwrap();
    fs::create_dir_all(&tenants_dir).unwrap();
    fs::write(
        fn_dir.join("index.ts"),
        "export default { fetch(req) { return new Response(JSON.stringify({ ok: true, method: req.method }), { headers: { 'content-type': 'application/json' } }); } };\n",
    )
    .unwrap();
    fs::write(
        functions_root.join(project_ref).join("hello.config.json"),
        serde_json::to_string(&json!({ "verify_jwt": false })).unwrap(),
    )
    .unwrap();
    fs::write(tenants_dir.join(format!("{project_ref}.env")), "FOO=bar\n").unwrap();

    let token = "test-supervisor-internal-token-32b";
    let mut state = EdgeSupervisorState::new(functions_root, None)
        .with_tenants_dir(tenants_dir)
        .with_internal_token(Some(token.to_owned()));
    state.cgroup_dirs.clear();
    let state = Arc::new(state);
    let app = build_edge_supervisor_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let client = Client::builder().no_proxy().build().unwrap();
    let base = format!("http://{addr}");

    // /metrics requires internal auth when token is configured
    let metrics_unauth = client.get(format!("{base}/metrics")).send().await.unwrap();
    assert_eq!(metrics_unauth.status(), StatusCode::UNAUTHORIZED);
    let metrics_auth = client
        .get(format!("{base}/metrics"))
        .header("x-supacloud-internal-token", token)
        .send()
        .await
        .unwrap();
    assert_eq!(metrics_auth.status(), StatusCode::OK);

    // /internal/runtime-compat returns schema
    let compat: Value = client
        .get(format!("{base}/internal/runtime-compat"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(compat["schema"], "supacloud.edge-runtime-compat.v1");

    // /internal/runtime-activation-epoch and /internal/runtime-env-observation
    let epoch1: Value = client
        .get(format!("{base}/internal/runtime-activation-epoch"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(epoch1["ok"], true);
    let initial_epoch = epoch1["moduleEpoch"].as_u64().unwrap();

    let env_obs: Value = client
        .get(format!(
            "{base}/internal/runtime-env-observation/{project_ref}"
        ))
        .bearer_auth(token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(env_obs["ok"], true);

    // Activation fence begin -> /functions/v1/hello returns 503 FUNCTION_ACTIVATION_FENCED
    let begin_resp = client
        .post(format!(
            "{base}/internal/function-activation/{project_ref}/hello/begin"
        ))
        .header("x-supacloud-internal-auth", token)
        .json(&json!({ "activation_id": "act-1", "version": "1", "ttl_ms": 60000 }))
        .send()
        .await
        .unwrap();
    assert_eq!(begin_resp.status(), StatusCode::OK);

    let fenced_status: Value = client
        .get(format!(
            "{base}/internal/function-activation/{project_ref}/hello/status"
        ))
        .header("x-supacloud-internal-auth", token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(fenced_status["fenced"], true);

    let fenced_invoke = client
        .get(format!("{base}/functions/v1/hello"))
        .header("x-supacloud-project-ref", project_ref)
        .send()
        .await
        .unwrap();
    assert_eq!(fenced_invoke.status(), StatusCode::SERVICE_UNAVAILABLE);

    // Commit fence -> clears fence and bumps module_epoch
    let commit_resp = client
        .post(format!(
            "{base}/internal/function-activation/{project_ref}/hello/commit"
        ))
        .header("x-supacloud-internal-auth", token)
        .send()
        .await
        .unwrap();
    assert_eq!(commit_resp.status(), StatusCode::OK);

    // Invalidate env bumps epoch
    let inv_env: Value = client
        .post(format!("{base}/invalidate-env/{project_ref}"))
        .header("x-supacloud-internal-auth", token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(inv_env["module_epoch"].as_u64().unwrap() > initial_epoch);

    // OPTIONS CORS preflight on /functions/v1/hello
    let opts = client
        .request(
            reqwest::Method::OPTIONS,
            format!("{base}/functions/v1/hello"),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(opts.status(), StatusCode::NO_CONTENT);

    // Background envelope works in zero-idle mock mode too
    let prev_mock = std::env::var("SUPACLOUD_EDGE_ZERO_IDLE_MOCK").ok();
    std::env::set_var("SUPACLOUD_EDGE_ZERO_IDLE_MOCK", "1");
    let bg_resp = client
        .post(format!("{base}/internal/background/{project_ref}/hello"))
        .header("x-supacloud-internal-auth", token)
        .send()
        .await
        .unwrap();
    if let Some(val) = prev_mock {
        std::env::set_var("SUPACLOUD_EDGE_ZERO_IDLE_MOCK", val);
    } else {
        std::env::remove_var("SUPACLOUD_EDGE_ZERO_IDLE_MOCK");
    }
    assert_eq!(bg_resp.status(), StatusCode::OK);
    assert_eq!(
        bg_resp
            .headers()
            .get("x-supacloud-background-envelope")
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );
    let bg_json: Value = bg_resp.json().await.unwrap();
    assert_eq!(bg_json["status"], 200);
}
