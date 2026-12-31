use super::*;

#[tokio::test]
async fn storage_upload_routes_accept_bodies_larger_than_axum_default_limit() {
    let tmp = TempDir::new().unwrap();
    let state = test_gateway_state(&tmp, format!("{}://127.0.0.1:9", "http"));
    let gateway = serve_test_router(build_data_gateway_router(state)).await;
    let payload = vec![b'x'; 2 * 1024 * 1024 + 4096];
    let client = reqwest::Client::new();

    let tus_response = client
        .patch(format!(
            "{gateway}/storage/v1/upload/resumable/missing-upload"
        ))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("tus-resumable", "1.0.0")
        .body(payload.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(
        tus_response.status(),
        StatusCode::NOT_FOUND,
        "TUS PATCH >2 MiB must reach the handler instead of being rejected by Axum's default 2 MiB body limit"
    );

    let signed_upload_response = client
        .put(format!(
            "{gateway}/storage/v1/object/upload/sign/bucket/file.txt?token=invalid"
        ))
        .header("x-supacloud-project-ref", PROJECT)
        .body(payload)
        .send()
        .await
        .unwrap();
    assert_eq!(
        signed_upload_response.status(),
        StatusCode::UNAUTHORIZED,
        "signed direct upload >2 MiB must reach the handler instead of being rejected by Axum's default 2 MiB body limit"
    );
}

#[tokio::test]
async fn tenant_compat_storage_uses_cutover_keys_and_user_bearer() {
    use supacloud_opsd::tenant_runtime_env::render_systemd_env_line_double_quoted;

    let upstream = Router::new().route(
        "/storage/v1/object/inputs/source.jpg",
        any(
            |headers: HeaderMap, method: Method, body: Bytes| async move {
                if method == Method::POST {
                    assert_eq!(body.as_ref(), b"source");
                }
                headers["x-supacloud-role"].to_str().unwrap().to_owned()
            },
        ),
    );
    let tmp = TempDir::new().unwrap();
    let state = test_gateway_state(&tmp, serve_test_router(upstream).await);
    let exp = current_epoch_ms() / 1000 + 600;
    let anon = legacy_key("anon", exp);
    let service = legacy_key("service_role", exp);
    let (user, jwk) = es256_token(json!({"role":"authenticated", "sub":"u1"}));
    let jwks =
        json!({"keys":[jwk, {"kid":"symmetric", "kty":"oct", "alg":"HS256", "k":"private"}]});
    let env = format!(
        "SUPABASE_ANON_KEY={anon}\nSUPABASE_SERVICE_ROLE_KEY={service}\nSUPABASE_PUBLISHABLE_KEY=sb_publishable_new\n{}\n",
        render_systemd_env_line_double_quoted("JWT_JWKS", &jwks.to_string()).unwrap()
    );
    let cutover = apply_tenant_env(&tmp, &state, &env).await;
    let tenant = state.snapshots.resolve_active_tenant(PROJECT).unwrap();
    assert_eq!(
        tenant.jwks_public_keys.as_slice(),
        std::slice::from_ref(&jwk)
    );
    let snapshot = serde_json::to_string(tenant.as_ref()).unwrap();
    assert!(
        !snapshot.contains(&anon) && !snapshot.contains(&service) && !snapshot.contains("private")
    );

    // A v0.169.1 control-plane refresh has digests but no expiry or JWKS.
    let mut refresh = state.snapshots.current().as_ref().clone();
    refresh.generation += 1;
    let entry = refresh.tenants.get_mut(PROJECT).unwrap();
    entry.jwks_public_keys.clear();
    for key in &mut entry.opaque_keys {
        key.expires_at_ms = None;
    }
    cutover.publish_control_snapshot(&mut refresh).unwrap();
    state.snapshots.reload_from_disk().unwrap();
    assert_eq!(
        state
            .snapshots
            .resolve_active_tenant(PROJECT)
            .unwrap()
            .jwks_public_keys,
        [jwk]
    );

    let gateway = serve_test_router(build_data_gateway_router(state.clone())).await;
    let url = format!("{gateway}/storage/v1/object/inputs/source.jpg");
    let client = reqwest::Client::new();
    for (method, api_key, bearer, role) in [
        (Method::GET, anon.as_str(), anon.as_str(), "anon"),
        (Method::POST, &service, &service, "service_role"),
        (Method::GET, &service, &service, "service_role"),
        (Method::GET, &anon, &user, "authenticated"),
        (Method::GET, "sb_publishable_new", &user, "authenticated"),
    ] {
        let mut request = client
            .request(method.clone(), &url)
            .header("x-supacloud-project-ref", PROJECT)
            .header("apikey", api_key)
            .bearer_auth(bearer);
        if method == Method::POST {
            request = request.body("source");
        }
        let resp = request.send().await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{role}");
        assert_eq!(resp.text().await.unwrap(), role);
    }
    let get = || client.get(&url).header("x-supacloud-project-ref", PROJECT);
    for request in [get().bearer_auth(&user), get().header("apikey", &service)] {
        assert_eq!(request.send().await.unwrap().status(), StatusCode::OK);
    }
    for request in [
        get().header("apikey", &anon).header("apikey", &service),
        get()
            .header("apikey", &service)
            .bearer_auth(format!("{user}bad")),
        get()
            .header("apikey", "sb_publishable_other")
            .bearer_auth(&user),
    ] {
        assert_eq!(
            request.send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }
}

#[tokio::test]
async fn tenant_compat_cutover_preserves_missing_keys_but_honors_rotation_and_removal() {
    let tmp = TempDir::new().unwrap();
    let state = test_gateway_state(&tmp, String::new());
    let exp = current_epoch_ms() / 1000 + 600;
    let anon = legacy_key("anon", exp);
    let service = legacy_key("service_role", exp);
    let (user, jwk) = es256_token(json!({"role":"authenticated", "sub":"u1"}));
    let env = format!(
        "SUPABASE_ANON_KEY={anon}\nSUPABASE_SERVICE_ROLE_KEY={service}\nJWT_JWKS='{{\"keys\":[{}]}}'\n",
        serde_json::to_string(&jwk).unwrap()
    );
    apply_tenant_env(&tmp, &state, &env).await;
    let mut refresh = state.snapshots.current().as_ref().clone();
    let accepted = |key: &str| {
        let tenant = state.snapshots.resolve_active_tenant(PROJECT).unwrap();
        crate::gateway::authenticate_credential(&tenant, key, None, current_epoch_ms()).is_ok()
    };
    // Older installations may only have the registered hashes for legacy keys.
    apply_tenant_env(
        &tmp,
        &state,
        "SUPABASE_PUBLISHABLE_KEY=sb_publishable_new\n",
    )
    .await;
    let tenant = state.snapshots.resolve_active_tenant(PROJECT).unwrap();
    assert!(tenant
        .opaque_keys
        .iter()
        .any(|e| e.digest_sha256 == hash_opaque_api_key(&service)));
    assert_eq!(tenant.jwks_public_keys.len(), 1);
    apply_tenant_env(
        &tmp,
        &state,
        "SUPABASE_SERVICE_ROLE_KEY=\nJWT_JWKS='{\"keys\":[]}'\n",
    )
    .await;
    assert!(!accepted(&service));
    assert!(!accepted(&user));
    let rotated = legacy_key("anon", exp + 1);
    let cutover = apply_tenant_env(
        &tmp,
        &state,
        &format!("SUPABASE_ANON_KEY={rotated}\nSUPABASE_SERVICE_ROLE_KEY=\n"),
    )
    .await;
    assert!(!accepted(&anon));
    assert!(accepted(&rotated));
    let mut stale = refresh.clone();
    stale.generation = state.snapshots.current().generation + 1;
    cutover.publish_control_snapshot(&mut stale).unwrap();
    state.snapshots.reload_from_disk().unwrap();
    assert!(!accepted(&anon));
    assert!(!accepted(&service));

    let cutover = apply_tenant_env(
        &tmp,
        &state,
        &format!("{env}SUPABASE_PUBLISHABLE_KEY=sb_publishable_new\nSUPACLOUD_LEGACY_API_KEYS_ENABLED=false\n"),
    )
    .await;
    assert!(!accepted(&anon));
    assert!(!accepted(&service));
    assert!(accepted("sb_publishable_new"));
    refresh.generation = state.snapshots.current().generation + 1;
    cutover.publish_control_snapshot(&mut refresh).unwrap();
    state.snapshots.reload_from_disk().unwrap();
    assert!(!accepted(&service));
    assert!(accepted(&user));
}

#[tokio::test]
async fn tenant_compat_function_uri_survives_gateway_and_supervisor() {
    use supacloud_worker_supervisor::{
        poller_wakeup::AdaptivePollerCoordinator,
        pool::{OsSignalWorkerDriver, WorkerPoolSupervisor},
        server::{build_supervisor_router, SupervisorHttpState},
    };
    let edge = Router::new().fallback(
        |uri: axum::http::Uri, headers: HeaderMap, body: String| async move {
            assert_eq!(headers["x-supacloud-project-ref"], PROJECT);
            assert_eq!(headers["x-supacloud-role"], "anon");
            assert_eq!(headers["authorization"], "Bearer user-session");
            assert_eq!(body, "payload");
            uri.to_string()
        },
    );
    let http = reqwest::Client::new();
    let supervisor = build_supervisor_router(Arc::new(SupervisorHttpState {
        pool: Arc::new(WorkerPoolSupervisor::new(
            1,
            2,
            128 * 1024 * 1024,
            Duration::from_secs(1),
            Arc::new(OsSignalWorkerDriver { http: http.clone() }),
        )),
        bun_worker_url: serve_test_router(edge).await,
        bun_worker_tcp_fallback_url: None,
        http: http.clone(),
        scheduler_metrics: Default::default(),
        task_aborts: Default::default(),
        scheduler_runtime: None,
        log_pipeline_metrics: None,
        poller_coordinator: Arc::new(AdaptivePollerCoordinator::new()),
        bounded_admission: Default::default(),
        internal_token: Some(TEST_PGREDIS_SECRET.to_owned()),
    }));
    let tmp = TempDir::new().unwrap();
    let mut state = test_gateway_state(&tmp, String::new());
    Arc::get_mut(&mut state).unwrap().worker_supervisor_url = serve_test_router(supervisor).await;
    let anon = legacy_key("anon", current_epoch_ms() / 1000 + 600);
    apply_tenant_env(
        &tmp,
        &state,
        &format!("SUPABASE_ANON_KEY={anon}\nSUPABASE_PUBLISHABLE_KEY=sb_publishable_new\n"),
    )
    .await;
    let gateway = serve_test_router(build_data_gateway_router(state)).await;
    for (uri, key) in [
        ("/functions/v1/api/login", anon.as_str()),
        ("/functions/v1/api/login", "sb_publishable_new"),
        ("/functions/v1/api?limit=1", &anon),
        ("/functions/v1/api?limit=1", "sb_publishable_new"),
        (
            "/functions/v1/api/source/a%2Fb%3Fc%23d?name=a%2Bb&name=2",
            &anon,
        ),
    ] {
        let resp = http
            .post(format!("{gateway}{uri}"))
            .header("x-supacloud-project-ref", PROJECT)
            .header("apikey", key)
            .bearer_auth("user-session")
            .body("payload")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.text().await.unwrap(), uri);
    }
}

#[test]
fn resolve_project_ref_header_accepts_gateway_x_project_ref_before_host() {
    use crate::server::resolve_project_ref_header;
    let mut headers = HeaderMap::new();
    headers.insert("host", HeaderValue::from_static("127.0.0.1:9112"));
    headers.insert(
        "x-supacloud-project-ref",
        HeaderValue::from_static("vxmnblbzsxzutzrjntyu"),
    );
    assert_eq!(
        resolve_project_ref_header(&headers).expect("x-supacloud-project-ref should resolve"),
        "vxmnblbzsxzutzrjntyu"
    );

    headers.insert(
        "x-supacloud-project-ref",
        HeaderValue::from_static("stmiwixcxpdjuftnjxqu"),
    );
    assert_eq!(
        resolve_project_ref_header(&headers).expect("explicit project ref should win"),
        "stmiwixcxpdjuftnjxqu"
    );

    let mut host_only = HeaderMap::new();
    host_only.insert(
        "host",
        HeaderValue::from_static("vxmnblbzsxzutzrjntyu.api.example.test"),
    );
    assert_eq!(
        resolve_project_ref_header(&host_only).expect("host subdomain should still resolve"),
        "vxmnblbzsxzutzrjntyu"
    );

    let mut custom_host = HeaderMap::new();
    custom_host.insert("host", HeaderValue::from_static("sapi.seagoo.top"));
    assert!(
        resolve_project_ref_header(&custom_host).is_err(),
        "custom hostname first label must not be treated as a project ref"
    );
}

#[test]
fn resolve_project_ref_with_snapshots_resolves_custom_domain_without_extra_headers() {
    use crate::server::resolve_project_ref_with_snapshots;
    use supacloud_contracts::{DataPlaneSnapshot, TenantDataPlaneProjection, TenantServingStatus};
    use supacloud_fs_authority::SnapshotFileStore;

    let tmp = tempfile::tempdir().unwrap();
    let key = b"0123456789abcdef0123456789abcdef".to_vec();
    let mut tenants = std::collections::BTreeMap::new();
    tenants.insert(
        "dglewlzugrtygzysqrce".to_owned(),
        TenantDataPlaneProjection {
            project_ref: "dglewlzugrtygzysqrce".to_owned(),
            status: TenantServingStatus::Active,
            postrust_port: 3101,
            rate_limit_rps: 200,
            storage_max_object_bytes: 1024 * 1024,
            opaque_keys: Vec::new(),
            jwks_public_keys: Vec::new(),
            background_routes: std::collections::BTreeMap::new(),
            active_function_release_id: None,
            active_frontend_release_id: None,
            ai_gateway_config: None,
            api_hosts: vec!["sapi.seagoo.top".to_owned()],
        },
    );
    let snap = DataPlaneSnapshot::unsigned(1, "2026-12-30T00:00:00Z", false, tenants);
    let registry = SnapshotRegistry::new(SnapshotFileStore::new(tmp.path()), key, snap);

    let mut custom_host = HeaderMap::new();
    custom_host.insert("host", HeaderValue::from_static("sapi.seagoo.top:443"));
    assert_eq!(
        resolve_project_ref_with_snapshots(&registry, &custom_host)
            .expect("configured custom domain must resolve without x-supacloud-project-ref"),
        "dglewlzugrtygzysqrce"
    );

    let mut forwarded = HeaderMap::new();
    forwarded.insert("host", HeaderValue::from_static("127.0.0.1:9112"));
    forwarded.insert(
        "x-forwarded-host",
        HeaderValue::from_static("SAPI.Seagoo.Top"),
    );
    assert_eq!(
        resolve_project_ref_with_snapshots(&registry, &forwarded)
            .expect("x-forwarded-host custom domain fallback must resolve"),
        "dglewlzugrtygzysqrce"
    );

    // Untrusted direct socket peer cannot spoof x-supacloud-project-ref, x-forwarded-host, or retired x-supabase-project
    let untrusted = Some("198.51.100.44:53000".parse().unwrap());
    let mut spoofed = HeaderMap::new();
    spoofed.insert("host", HeaderValue::from_static("sapi.seagoo.top"));
    spoofed.insert(
        "x-supacloud-project-ref",
        HeaderValue::from_static("otherprojectref12345"),
    );
    spoofed.insert(
        "x-supabase-project",
        HeaderValue::from_static("otherprojectref12345"),
    );
    spoofed.insert(
        "x-forwarded-host",
        HeaderValue::from_static("aaaaaaaaaaaaaaaaaaaa.evil.test"),
    );
    assert_eq!(
        crate::server::resolve_project_ref_with_snapshots_for_peer(&registry, &spoofed, untrusted)
            .expect("untrusted peer must resolve from Host instead of spoofed internal headers"),
        "dglewlzugrtygzysqrce"
    );

    let mut spoofed_ip_host = HeaderMap::new();
    spoofed_ip_host.insert("host", HeaderValue::from_static("127.0.0.1:9112"));
    spoofed_ip_host.insert(
        "x-supacloud-project-ref",
        HeaderValue::from_static("dglewlzugrtygzysqrce"),
    );
    spoofed_ip_host.insert(
        "x-forwarded-host",
        HeaderValue::from_static("sapi.seagoo.top"),
    );
    assert!(
        crate::server::resolve_project_ref_with_snapshots_for_peer(
            &registry,
            &spoofed_ip_host,
            untrusted
        )
        .is_err(),
        "untrusted peer must not inject x-supacloud-project-ref or x-forwarded-host"
    );
}

#[test]
fn apply_forward_request_headers_preserves_valid_host_and_skips_loopback_ip() {
    let client = reqwest::Client::new();
    let mut custom_headers = HeaderMap::new();
    custom_headers.insert("host", HeaderValue::from_static("sapi.seagoo.top:443"));
    custom_headers.insert("x-supabase-project", HeaderValue::from_static("legacy-ref"));
    let req = crate::server::apply_forward_request_headers(
        client.get("http://127.0.0.1:9999/dispatch/demo/fn"),
        &custom_headers,
        "dglewlzugrtygzysqrce",
        "anon",
        "req-1",
    )
    .build()
    .expect("build outbound request");
    assert_eq!(
        req.headers()
            .get("x-forwarded-host")
            .and_then(|v| v.to_str().ok()),
        Some("sapi.seagoo.top:443")
    );
    assert!(req.headers().get("x-supabase-project").is_none());

    let mut loopback_headers = HeaderMap::new();
    loopback_headers.insert("host", HeaderValue::from_static("127.0.0.1:9112"));
    let req_ip = crate::server::apply_forward_request_headers(
        client.get("http://127.0.0.1:9999/dispatch/demo/fn"),
        &loopback_headers,
        "dglewlzugrtygzysqrce",
        "anon",
        "req-2",
    )
    .build()
    .expect("build loopback request");
    assert!(
        req_ip.headers().get("x-forwarded-host").is_none(),
        "loopback Host must not be copied to x-forwarded-host"
    );
}

#[tokio::test]
async fn signed_download_rejects_cross_tenant_custom_domain_access() {
    use crate::storage_compat::{
        mint_relative_signed_download_url, now_epoch_secs, verify_signed_download_with_snapshots,
        SignedUrlQuery, StorageCompatState,
    };
    use supacloud_contracts::{DataPlaneSnapshot, TenantDataPlaneProjection, TenantServingStatus};
    use supacloud_fs_authority::SnapshotFileStore;

    let tmp = tempfile::tempdir().unwrap();
    let mut tenants = std::collections::BTreeMap::new();
    tenants.insert(
        "tenantaaaaaaaaaaaaaaaa".to_owned(),
        TenantDataPlaneProjection {
            project_ref: "tenantaaaaaaaaaaaaaaaa".to_owned(),
            status: TenantServingStatus::Active,
            postrust_port: 3101,
            rate_limit_rps: 200,
            storage_max_object_bytes: 1024 * 1024,
            opaque_keys: Vec::new(),
            jwks_public_keys: Vec::new(),
            background_routes: std::collections::BTreeMap::new(),
            active_function_release_id: None,
            active_frontend_release_id: None,
            ai_gateway_config: None,
            api_hosts: vec!["sapi.seagoo.top".to_owned()],
        },
    );
    tenants.insert(
        "tenantbbbbbbbbbbbbbbbb".to_owned(),
        TenantDataPlaneProjection {
            project_ref: "tenantbbbbbbbbbbbbbbbb".to_owned(),
            status: TenantServingStatus::Active,
            postrust_port: 3102,
            rate_limit_rps: 200,
            storage_max_object_bytes: 1024 * 1024,
            opaque_keys: Vec::new(),
            jwks_public_keys: Vec::new(),
            background_routes: std::collections::BTreeMap::new(),
            active_function_release_id: None,
            active_frontend_release_id: None,
            ai_gateway_config: None,
            api_hosts: vec!["bapi.seagoo.top".to_owned()],
        },
    );
    let snap = DataPlaneSnapshot::unsigned(1, "2026-12-30T00:00:00Z", false, tenants);
    let registry = SnapshotRegistry::new(
        SnapshotFileStore::new(tmp.path()),
        b"0123456789abcdef0123456789abcdef".to_vec(),
        snap,
    );
    let compat = StorageCompatState::new(b"signed-url-test-secret".to_vec(), 1024);
    let url = mint_relative_signed_download_url(
        &compat,
        "tenantbbbbbbbbbbbbbbbb",
        "avatars",
        "secret.png",
        now_epoch_secs() + 300,
        "object",
        None,
    );
    let qs = url.split_once('?').unwrap().1;
    let mut token = None;
    let mut expires_at = None;
    for (k, v) in url::form_urlencoded::parse(qs.as_bytes()) {
        if k == "token" {
            token = Some(v.into_owned());
        } else if k == "expiresAt" || k == "expires_at" {
            expires_at = v.parse::<u64>().ok();
        }
    }
    let query = SignedUrlQuery {
        token,
        expires_at,
        expires_at_camel: None,
    };

    let mut wrong_host = HeaderMap::new();
    wrong_host.insert("host", HeaderValue::from_static("sapi.seagoo.top"));
    let err = verify_signed_download_with_snapshots(
        &compat,
        Some(&registry),
        &wrong_host,
        "avatars",
        "secret.png",
        &query,
    )
    .await
    .expect_err("Tenant B signed URL must be rejected on Tenant A custom domain");
    assert_eq!(err.status(), StatusCode::UNAUTHORIZED);

    let mut right_host = HeaderMap::new();
    right_host.insert("host", HeaderValue::from_static("bapi.seagoo.top"));
    assert_eq!(
        verify_signed_download_with_snapshots(
            &compat,
            Some(&registry),
            &right_host,
            "avatars",
            "secret.png",
            &query,
        )
        .await
        .expect("Tenant B signed URL must succeed on Tenant B custom domain"),
        "tenantbbbbbbbbbbbbbbbb"
    );
}

#[tokio::test]
async fn ai_gateway_virtual_key_sse_usage_tap_bun_hooks_tpm_and_shadow_mirror_work() {
    use crate::ai_gateway::{
        hash_virtual_key, AiHookConfig, AiModelRouteRule, AiProviderKind, AiUpstreamEntry,
        AiVirtualKeyConfig, ProjectAiGatewayConfig,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    let shadow_hits = Arc::new(AtomicUsize::new(0));
    let shadow_hits_c = Arc::clone(&shadow_hits);

    let mock_router = Router::new()
        .route(
            "/primary/chat/completions",
            post(|Json(body): Json<Value>| async move {
                let model = body["model"].as_str().unwrap_or("unknown").to_owned();
                let sse = format!(
                    "data: {{\"id\":\"cmpl_1\",\"object\":\"chat.completion.chunk\",\"model\":\"{model}\",\"choices\":[{{\"index\":0,\"delta\":{{\"content\":\"hi\"}}}}]}}\n\n\
                     data: {{\"id\":\"cmpl_1\",\"object\":\"chat.completion.chunk\",\"model\":\"{model}\",\"choices\":[],\"usage\":{{\"prompt_tokens\":12,\"completion_tokens\":5,\"total_tokens\":17}}}}\n\n\
                     data: [DONE]\n\n"
                );
                Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "text/event-stream")
                    .body(Body::from(sse))
                    .unwrap()
            }),
        )
        .route(
            "/shadow/chat/completions",
            post(|| async { Json(json!({ "id": "sh_1", "choices": [] })) }),
        )
        .route(
            "/hooks/pre",
            post(|Json(input): Json<Value>| async move {
                let prompt_txt = input["payload"]["messages"][0]["content"]
                    .as_str()
                    .unwrap_or("");
                if prompt_txt.contains("BLOCK_ME") {
                    return Json(json!({
                        "action": "deny",
                        "status": 403,
                        "code": "CONTENT_POLICY_DENIED",
                        "message": "Blocked by Bun governance hook"
                    }));
                }
                Json(json!({
                    "action": "mutate",
                    "overrideModel": "gpt-4o-mini-rewritten"
                }))
            }),
        )
        .route(
            "/hooks/shadow",
            post(move |Json(_report): Json<Value>| {
                let c = Arc::clone(&shadow_hits_c);
                async move {
                    c.fetch_add(1, Ordering::SeqCst);
                    StatusCode::OK
                }
            }),
        );
    let mock_base = serve_test_router(mock_router).await;

    let tmp = TempDir::new().unwrap();
    let state = test_gateway_state(&tmp, String::new());
    let raw_vk = "sk-supa-vk-live-001";
    let raw_vk_exhausted = "sk-supa-vk-exhausted-002";

    state
        .ai_gateway
        .upsert_config(
            PROJECT,
            ProjectAiGatewayConfig {
                enabled: true,
                rate_limit_rpm: 120,
                rate_limit_tpm: Some(50_000),
                request_timeout_ms: 5_000,
                allow_private_upstream: true,
                upstreams: vec![
                    AiUpstreamEntry {
                        id: "up-primary".to_owned(),
                        provider: AiProviderKind::Custom,
                        base_url: Some(format!("{mock_base}/primary")),
                        api_key: "sk-p".to_owned(),
                        default_model: Some("gpt-4o-mini".to_owned()),
                        models: vec!["gpt-*".to_owned()],
                        priority: 1,
                        ..Default::default()
                    },
                    AiUpstreamEntry {
                        id: "up-shadow".to_owned(),
                        provider: AiProviderKind::Custom,
                        base_url: Some(format!("{mock_base}/shadow")),
                        api_key: "sk-s".to_owned(),
                        default_model: Some("gpt-4o-mini".to_owned()),
                        priority: 2,
                        ..Default::default()
                    },
                ],
                routes: vec![AiModelRouteRule {
                    id: "r-gpt".to_owned(),
                    pattern: "gpt-*".to_owned(),
                    upstream_ids: vec!["up-primary".to_owned()],
                    fallback_upstream_ids: vec![],
                    rewrite_model: None,
                    shadow_upstream_id: Some("up-shadow".to_owned()),
                    shadow_sample_rate: 1.0,
                }],
                virtual_keys: vec![
                    AiVirtualKeyConfig {
                        id: "vk-main".to_owned(),
                        key_sha256: hash_virtual_key(raw_vk),
                        enabled: true,
                        owner_type: Some("user".to_owned()),
                        owner_id: Some("u_1".to_owned()),
                        rate_limit_rpm: Some(60),
                        rate_limit_tpm: Some(10_000),
                        budget_limit_usd_micros: Some(5_000_000),
                        spent_usd_micros: 0,
                        allowed_models: vec!["gpt-*".to_owned()],
                        hooks_enabled: true,
                        expires_at_ms: None,
                    },
                    AiVirtualKeyConfig {
                        id: "vk-broke".to_owned(),
                        key_sha256: hash_virtual_key(raw_vk_exhausted),
                        enabled: true,
                        owner_type: None,
                        owner_id: None,
                        rate_limit_rpm: None,
                        rate_limit_tpm: None,
                        budget_limit_usd_micros: Some(100),
                        spent_usd_micros: 100,
                        allowed_models: vec![],
                        hooks_enabled: false,
                        expires_at_ms: None,
                    },
                ],
                hooks: AiHookConfig {
                    enabled: true,
                    pre_request_url: Some(format!("{mock_base}/hooks/pre")),
                    post_response_url: None,
                    shadow_report_url: Some(format!("{mock_base}/hooks/shadow")),
                    usage_webhook_url: None,
                    internal_token: Some("hook-secret".to_owned()),
                    timeout_ms: 2_000,
                    fail_open: false,
                    ..Default::default()
                },
                ..Default::default()
            },
        )
        .unwrap();

    let gw = serve_test_router(build_data_gateway_router(state.clone())).await;
    let client = reqwest::Client::new();

    // 1. Drop-in /v1/models with Virtual Key (no x-project-ref needed)
    let models_resp: Value = client
        .get(format!("{gw}/v1/models"))
        .bearer_auth(raw_vk)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(models_resp["object"], "list");

    // 2. Budget-exhausted Virtual Key returns 402 Payment Required
    let broke_resp = client
        .post(format!("{gw}/v1/chat/completions"))
        .bearer_auth(raw_vk_exhausted)
        .json(&json!({ "model": "gpt-4o-mini", "messages": [{ "role": "user", "content": "hi" }] }))
        .send()
        .await
        .unwrap();
    assert_eq!(broke_resp.status().as_u16(), 402);

    // 3. Disallowed model for VK returns 403
    let disallowed_resp = client
        .post(format!("{gw}/v1/chat/completions"))
        .bearer_auth(raw_vk)
        .json(&json!({ "model": "claude-3-5-sonnet", "messages": [{ "role": "user", "content": "hi" }] }))
        .send()
        .await
        .unwrap();
    assert_eq!(disallowed_resp.status().as_u16(), 403);

    // 4. Bun pre_request hook denies BLOCK_ME payload
    let denied_resp = client
        .post(format!("{gw}/v1/chat/completions"))
        .bearer_auth(raw_vk)
        .json(&json!({ "model": "gpt-4o-mini", "messages": [{ "role": "user", "content": "BLOCK_ME" }] }))
        .send()
        .await
        .unwrap();
    assert_eq!(denied_resp.status().as_u16(), 403);

    // 5. SSE stream via Virtual Key + pre_request mutate + usage tap + async shadow mirror
    let ok_resp = client
        .post(format!("{gw}/v1/chat/completions"))
        .bearer_auth(raw_vk)
        .json(&json!({ "model": "gpt-4o-mini", "stream": true, "messages": [{ "role": "user", "content": "hello" }] }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_resp.status().as_u16(), 200);
    let sse_body = ok_resp.text().await.unwrap();
    assert!(sse_body.contains("gpt-4o-mini-rewritten"));
    assert!(sse_body.contains("data: [DONE]"));

    // Wait briefly for async shadow mirror & SSE tap completion
    for _ in 0..30 {
        if shadow_hits.load(Ordering::SeqCst) >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(shadow_hits.load(Ordering::SeqCst) >= 1);

    // 6. Verify usage event recorded in /internal/v1/projects/:ref/ai/usage/recent
    let usage_resp: Value = client
        .get(format!(
            "{gw}/internal/v1/projects/{PROJECT}/ai/usage/recent?limit=10"
        ))
        .header("x-supacloud-internal-auth", TEST_PGREDIS_SECRET)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let events = usage_resp["events"].as_array().unwrap();
    assert!(!events.is_empty());
    assert_eq!(events[0]["virtualKeyId"], "vk-main");
    assert_eq!(events[0]["promptTokens"], 12);
    assert_eq!(events[0]["completionTokens"], 5);
    assert_eq!(events[0]["totalTokens"], 17);
    assert_eq!(events[0]["stream"], true);
    assert_eq!(events[0]["aborted"], false);
}

#[derive(Debug, Clone)]
struct CapturedTransformCall {
    method: String,
    path: String,
    query: Option<String>,
    content_type: Option<String>,
    transform_path: Option<String>,
    body: Vec<u8>,
}

#[tokio::test]
async fn legacy_management_storage_transform_routes_proxy_to_image_gateway() {
    use std::sync::Mutex;

    let calls: Arc<Mutex<Vec<CapturedTransformCall>>> = Arc::new(Mutex::new(Vec::new()));
    let calls_for_route = Arc::clone(&calls);
    let mock = Router::new().fallback(
        move |method: Method, uri: axum::http::Uri, headers: HeaderMap, body: Bytes| {
            let calls = Arc::clone(&calls_for_route);
            async move {
                calls.lock().unwrap().push(CapturedTransformCall {
                    method: method.to_string(),
                    path: uri.path().to_owned(),
                    query: uri.query().map(str::to_owned),
                    content_type: headers
                        .get("content-type")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned),
                    transform_path: headers
                        .get("x-supacloud-transform-path")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned),
                    body: body.to_vec(),
                });
                if uri.path() == "/health" {
                    return Json(json!({
                        "status": "healthy",
                        "engine": "supacloud-image/rust",
                        "media": { "pdfium_available": true },
                    }))
                    .into_response();
                }
                if let Some(rest) = uri.path().strip_prefix("/media/pdf/page/") {
                    let page = rest.split('/').next().unwrap_or("");
                    let mut out = Response::new(Body::from(format!("page-{page}-bytes")));
                    out.headers_mut()
                        .insert("content-type", HeaderValue::from_static("image/webp"));
                    out.headers_mut()
                        .insert("x-pdf-page-count", HeaderValue::from_static("5"));
                    return out;
                }
                let mut out = Response::new(Body::from("transformed-bytes"));
                out.headers_mut()
                    .insert("content-type", HeaderValue::from_static("image/png"));
                out
            }
        },
    );
    let mock_base = serve_test_router(mock).await;
    std::env::set_var("IMAGE_TRANSFORM_URL", &mock_base);

    let tmp = TempDir::new().unwrap();
    let state = test_gateway_state(&tmp, String::new());
    let gateway = serve_test_router(build_data_gateway_router(state)).await;
    let client = reqwest::Client::new();

    let bytes_resp = client
        .post(format!(
            "{gateway}/v1/projects/{PROJECT}/storage/transform/bytes?width=4096&height=4096&resize=contain&format=png&quality=88"
        ))
        .bearer_auth("sb_secret_demo_admin")
        .header("content-type", "image/png")
        .body("raw-image")
        .send()
        .await
        .unwrap();
    assert_eq!(bytes_resp.status(), StatusCode::OK);
    assert_eq!(
        bytes_resp.headers().get("cache-control").unwrap(),
        "private, max-age=3600"
    );
    assert_eq!(bytes_resp.text().await.unwrap(), "transformed-bytes");
    {
        let recorded = calls.lock().unwrap();
        let call = recorded.last().expect("gateway call");
        assert_eq!(call.method, "POST");
        assert_eq!(
            call.path,
            "/fit-in/4096x4096/filters:format(png):quality(88)/"
        );
        assert_eq!(call.content_type.as_deref(), Some("image/png"));
        assert_eq!(call.body, b"raw-image");
    }

    let denied = client
        .post(format!(
            "{gateway}/v1/projects/{PROJECT}/storage/transform/bytes"
        ))
        .bearer_auth("sb_publishable_demo")
        .header("content-type", "image/png")
        .body("raw-image")
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);

    let unauthenticated = client
        .post(format!(
            "{gateway}/v1/projects/{PROJECT}/storage/transform/bytes"
        ))
        .header("content-type", "image/png")
        .body("raw-image")
        .send()
        .await
        .unwrap();
    assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);

    let pdf_resp = client
        .post(format!(
            "{gateway}/v1/projects/{PROJECT}/storage/transform/pdf/page/2?dpi=200&maxWidth=1200&format=webp&quality=80"
        ))
        .bearer_auth("sb_secret_demo_admin")
        .header("content-type", "application/pdf")
        .body("%PDF-1.4\n")
        .send()
        .await
        .unwrap();
    assert_eq!(pdf_resp.status(), StatusCode::OK);
    assert_eq!(pdf_resp.headers().get("x-pdf-page-count").unwrap(), "5");
    assert_eq!(pdf_resp.text().await.unwrap(), "page-2-bytes");
    {
        let recorded = calls.lock().unwrap();
        let call = recorded.last().expect("pdf gateway call");
        assert_eq!(call.path, "/media/pdf/page/2");
        assert_eq!(call.query.as_deref(), Some("dpi=200"));
        assert_eq!(
            call.transform_path.as_deref(),
            Some("/fit-in/1200x0/filters:format(webp):quality(80):no_upscale(1)/")
        );
    }

    let bad_dpi = client
        .post(format!(
            "{gateway}/v1/projects/{PROJECT}/storage/transform/pdf/page/1?dpi=10"
        ))
        .bearer_auth("sb_secret_demo_admin")
        .header("content-type", "application/pdf")
        .body("%PDF-1.4\n")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_dpi.status(), StatusCode::BAD_REQUEST);

    let health: Value = client
        .get(format!(
            "{gateway}/v1/platform/storage/image-transform/health"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["status"], "healthy");
    assert_eq!(health["engine"], "supacloud-image/rust");
    assert_eq!(health["media"]["pdfium_available"], true);

    let retired_legacy = client
        .post(format!("{gateway}/v1/storage/{PROJECT}/transform/bytes"))
        .bearer_auth("sb_secret_demo_admin")
        .header("content-type", "image/png")
        .body("raw-image")
        .send()
        .await
        .unwrap();
    assert_eq!(retired_legacy.status(), StatusCode::GONE);
    let retired_payload: Value = retired_legacy.json().await.unwrap();
    assert_eq!(retired_payload["code"], "LEGACY_STORAGE_PREFIX_RETIRED");
}
