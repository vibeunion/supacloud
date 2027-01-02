use super::*;

#[tokio::test]
async fn asymmetric_jwks_jwt_governor_gcra_moka_singleflight_ai_failover_sse_frontend_and_uds_work()
{
    use crate::ai_gateway::{AiProviderKind, AiUpstreamEntry, ProjectAiGatewayConfig};
    use crate::pgredis::{TenantL1Cache, TenantL1Options};
    use supacloud_fs_authority::{
        FrontendAuthorityStore, StoredFrontendActiveAuthority, FRONTEND_ACTIVE_RELEASE_SCHEMA,
    };

    let (es256_jwt, jwk) = es256_token(json!({"role":"authenticated", "sub":"u1"}));
    let tmp = TempDir::new().unwrap();
    let state = test_gateway_state(&tmp, "http://127.0.0.1:9".to_owned());

    // Publish generation 2 snapshot with ES256 JWK and rate_limit_rps = 2
    {
        let key = b"test-signing-key-32-bytes-minimum!".to_vec();
        let mut tenants = BTreeMap::new();
        tenants.insert(
            "vxmnblbzsxzutzrjntyu".to_owned(),
            TenantDataPlaneProjection {
                project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
                status: TenantServingStatus::Active,
                postrust_port: 3101,
                rate_limit_rps: 2,
                storage_max_object_bytes: 1024 * 1024,
                opaque_keys: vec![OpaqueKeyDigestEntry {
                    key_id: "k1".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_publishable_demo"),
                    role: ApiPrincipalRole::Anon,
                    expires_at_ms: None,
                }],
                jwks_public_keys: vec![jwk],
                background_routes: BTreeMap::from([("api".to_owned(), vec!["/async".to_owned()])]),
                active_function_release_id: None,
                active_frontend_release_id: None,
                ai_gateway_config: None,
                api_hosts: Vec::new(),
            },
        );
        let mut snap = DataPlaneSnapshot::unsigned(2, "2026-12-19T01:00:00Z", false, tenants);
        SnapshotFileStore::new(tmp.path())
            .publish_signed(&mut snap, &key)
            .unwrap();
        assert_eq!(state.snapshots.reload_from_disk().unwrap(), 2);
    }

    let gw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_addr = gw_listener.local_addr().unwrap();
    let gw_app = build_data_gateway_router(state.clone());
    tokio::spawn(async move {
        let _ = axum::serve(gw_listener, gw_app).await;
    });
    let gw_base = format!("http://{gw_addr}");
    let client = reqwest::Client::new();

    // ES256 JWT succeeds on background route (1st request within burst=2)
    let r1 = client
        .post(format!("{gw_base}/functions/v1/api/async"))
        .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
        .bearer_auth(&es256_jwt)
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status().as_u16(), 202);

    // 2nd request succeeds, 3rd immediate request hits governor GCRA 429 RATE_LIMITED
    let r2 = client
        .post(format!("{gw_base}/functions/v1/api/async"))
        .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
        .bearer_auth(&es256_jwt)
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status().as_u16(), 202);

    let r3 = client
        .post(format!("{gw_base}/functions/v1/api/async"))
        .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
        .bearer_auth(&es256_jwt)
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status().as_u16(), 429);

    // 2. moka::future::Cache::try_get_with_by_ref native singleflight coalescing
    let l1 = Arc::new(TenantL1Cache::new(TenantL1Options::default(), false));
    let loader_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..8 {
        let l1_c = Arc::clone(&l1);
        let calls_c = Arc::clone(&loader_calls);
        handles.push(tokio::spawn(async move {
            l1_c.coalesce_l2_read("hot-key", |_gen| async move {
                calls_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(40)).await;
                Ok(Some(Bytes::from_static(b"{\"v\":1}")))
            })
            .await
            .unwrap()
        }));
    }
    for h in handles {
        assert_eq!(h.await.unwrap(), Some(Bytes::from_static(b"{\"v\":1}")));
    }
    assert_eq!(loader_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(l1.stats(current_epoch_ms()).coalesced_reads >= 7);

    // 3. AI Gateway multi-provider failover (503 primary -> Anthropic SSE secondary normalized to OpenAI SSE!)
    let ai_mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ai_mock_addr = ai_mock_listener.local_addr().unwrap();
    let ai_mock = Router::new()
        .route(
            "/flaky/chat/completions",
            post(|| async { (StatusCode::SERVICE_UNAVAILABLE, "overloaded") }),
        )
        .route(
            "/anthropic/messages",
            post(|| async {
                let sse = concat!(
                    "event: content_block_delta\n",
                    "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello Rust!\"}}\n\n",
                    "event: message_stop\n",
                    "data: {\"type\":\"message_stop\"}\n\n"
                );
                Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "text/event-stream")
                    .body(Body::from(sse))
                    .unwrap()
            }),
        );
    tokio::spawn(async move {
        let _ = axum::serve(ai_mock_listener, ai_mock).await;
    });

    state
        .ai_gateway
        .upsert_config(
            "vxmnblbzsxzutzrjntyu",
            ProjectAiGatewayConfig {
                enabled: true,
                rate_limit_rpm: 120,
                request_timeout_ms: 5_000,
                allow_private_upstream: true,
                upstreams: vec![
                    AiUpstreamEntry {
                        id: "primary-openai".to_owned(),
                        provider: AiProviderKind::Custom,
                        base_url: Some(format!("http://{ai_mock_addr}/flaky")),
                        api_key: "sk-primary".to_owned(),
                        default_model: Some("gpt-4o-mini".to_owned()),
                        enabled: true,
                        priority: 1,
                        ..Default::default()
                    },
                    AiUpstreamEntry {
                        id: "backup-claude".to_owned(),
                        provider: AiProviderKind::Anthropic,
                        base_url: Some(format!("http://{ai_mock_addr}/anthropic")),
                        api_key: "sk-ant".to_owned(),
                        default_model: Some("claude-sonnet".to_owned()),
                        enabled: true,
                        priority: 2,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            },
        )
        .unwrap();

    let ai_resp = client
        .post(format!(
            "{gw_base}/ai/v1/projects/vxmnblbzsxzutzrjntyu/chat/completions"
        ))
        .header("x-supacloud-internal-auth", TEST_PGREDIS_SECRET)
        .json(&json!({
            "messages": [{ "role": "user", "content": "hi" }],
            "stream": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ai_resp.status().as_u16(), 200);
    assert_eq!(
        ai_resp
            .headers()
            .get("x-supacloud-ai-provider")
            .unwrap()
            .to_str()
            .unwrap(),
        "backup-claude"
    );
    let sse_text = ai_resp.text().await.unwrap();
    assert!(sse_text.contains("Hello Rust!"));
    assert!(sse_text.contains("data: [DONE]"));

    // 4. cap-std confined Static Frontend Release Plane (.br negotiation, ETag 304, SPA fallback)
    let fe_root = tmp.path().join("frontend-deployments");
    let build_dir = fe_root.join("vxmnblbzsxzutzrjntyu/web-app/releases/rel-2026-01/build");
    std::fs::create_dir_all(build_dir.join("assets")).unwrap();
    std::fs::write(
        build_dir.join("index.html"),
        b"<!doctype html><div id=app></div>",
    )
    .unwrap();
    std::fs::write(build_dir.join("assets/app.js"), b"console.log(1)").unwrap();
    std::fs::write(build_dir.join("assets/app.js.br"), b"BR_COMPRESSED").unwrap();

    let fe_store = FrontendAuthorityStore::new(&fe_root);
    let authority = StoredFrontendActiveAuthority {
        schema: FRONTEND_ACTIVE_RELEASE_SCHEMA.to_owned(),
        project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
        deployment_id: "web-app".to_owned(),
        release_id: "rel-2026-01".to_owned(),
        sha256: "a".repeat(64),
        tree_sha256: "b".repeat(64),
        activation_id: "act-1".to_owned(),
        activated_at: "2026-12-19T01:00:00Z".to_owned(),
        mutation_id: "mut-1".to_owned(),
    };
    fe_store
        .compare_and_swap_active(
            "vxmnblbzsxzutzrjntyu",
            "web-app",
            "absent",
            "absent",
            Some(&authority),
        )
        .unwrap();

    // Wait 1s so rate_limit_rps=2 refills for frontend checks
    tokio::time::sleep(Duration::from_millis(1050)).await;

    let fe_br = client
        .get(format!(
            "{gw_base}/frontend/v1/projects/vxmnblbzsxzutzrjntyu/deployments/web-app/assets/app.js"
        ))
        .header("accept-encoding", "gzip, br")
        .send()
        .await
        .unwrap();
    assert_eq!(fe_br.status().as_u16(), 200);
    assert_eq!(
        fe_br
            .headers()
            .get("content-encoding")
            .unwrap()
            .to_str()
            .unwrap(),
        "br"
    );
    let etag = fe_br
        .headers()
        .get("etag")
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    assert_eq!(fe_br.bytes().await.unwrap().as_ref(), b"BR_COMPRESSED");

    // 304 Not Modified on matching ETag
    let fe_304 = client
        .get(format!(
            "{gw_base}/frontend/v1/projects/vxmnblbzsxzutzrjntyu/deployments/web-app/assets/app.js"
        ))
        .header("accept-encoding", "gzip, br")
        .header("if-none-match", &etag)
        .send()
        .await
        .unwrap();
    assert_eq!(fe_304.status().as_u16(), 304);

    tokio::time::sleep(Duration::from_millis(1050)).await;

    // SPA fallback on extensionless client route `/dashboard/settings` -> serves `index.html`
    let fe_spa = client
        .get(format!(
            "{gw_base}/frontend/v1/projects/vxmnblbzsxzutzrjntyu/deployments/web-app/dashboard/settings"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(fe_spa.status().as_u16(), 200);
    assert!(fe_spa.text().await.unwrap().contains("<div id=app>"));

    // 5. Unix Domain Socket (UDS) transport end-to-end
    #[cfg(unix)]
    {
        let uds_path = tmp.path().join("data-gw.sock");
        let cancel = tokio_util::sync::CancellationToken::new();
        let uds_app = build_data_gateway_router(state.clone());
        let uds_clone = uds_path.clone();
        let cancel_child = cancel.clone();
        tokio::spawn(async move {
            let _ =
                supacloud_runtime_core::uds::serve_axum_over_uds(uds_clone, uds_app, cancel_child)
                    .await;
        });
        for _ in 0..20 {
            if uds_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        let (code, body_bytes) =
            supacloud_runtime_core::uds::uds_http1_exchange(&uds_path, "GET", "/health", &[], &[])
                .await
                .unwrap();
        assert_eq!(code, 200);
        let health_json: Value = serde_json::from_slice(&body_bytes).unwrap();
        assert_eq!(health_json["ok"], true);
        cancel.cancel();
    }
}

#[cfg(all(test, unix))]
#[tokio::test]
async fn storage_security_endpoints_work_over_uds() {
    use super::*;
    use crate::locks::InMemoryLockStore;
    use crate::pgredis::{PgredisConfig, TenantL1Options};
    use crate::storage_security::compute_sigv4_signature;
    use base64::Engine;
    use std::collections::BTreeMap;
    use supacloud_contracts::{DataPlaneSnapshot, TenantDataPlaneProjection, TenantServingStatus};
    use supacloud_fs_authority::SnapshotFileStore;
    use tempfile::TempDir;

    struct NoopQueue;
    impl BackgroundQueuePort for NoopQueue {
        fn enqueue_background_invocation(
            &self,
            item: BackgroundQueueItem,
            _payload: String,
        ) -> crate::gateway::BoxFuture<'_, Result<String, DataGatewayError>> {
            Box::pin(async move { Ok(item.task_id) })
        }
    }

    let tmp = TempDir::new().unwrap();
    let key = b"test-signing-key-32-bytes-minimum!".to_vec();
    let mut tenants = BTreeMap::new();
    tenants.insert(
        "vxmnblbzsxzutzrjntyu".to_owned(),
        TenantDataPlaneProjection {
            project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
            status: TenantServingStatus::Active,
            postrust_port: 3101,
            rate_limit_rps: 200,
            storage_max_object_bytes: 1024 * 1024 * 1024,
            opaque_keys: Vec::new(),
            jwks_public_keys: Vec::new(),
            background_routes: BTreeMap::new(),
            active_function_release_id: None,
            active_frontend_release_id: None,
            ai_gateway_config: None,
            api_hosts: Vec::new(),
        },
    );
    let mut snap = DataPlaneSnapshot::unsigned(1, "2026-12-19T00:00:00Z", false, tenants);
    let store = SnapshotFileStore::new(tmp.path());
    store.publish_signed(&mut snap, &key).unwrap();

    let token = "storage-sec-uds-token-32-chars!!".to_owned();
    let state = Arc::new(DataGatewayState {
        snapshots: Arc::new(SnapshotRegistry::new(store, key, snap)),
        queue: Arc::new(NoopQueue),
        telemetry: Arc::new(TelemetryHub::new(64)),
        dev_sessions: Arc::new(DevSessionRegistry::default()),
        pgredis: Arc::new(TenantCacheRegistry::in_memory_for_test(PgredisConfig {
            tenants_dir: tmp.path().to_path_buf(),
            signing_secret: token.clone(),
            admin_token: token.clone(),
            capability_max_ttl_ms: 600_000,
            max_value_bytes: 1_048_576,
            max_ttl_ms: 86_400_000,
            max_keys_per_request: 100,
            max_tenants: 16,
            connections_per_tenant: 1,
            tenant_idle_ms: 300_000,
            cross_instance_invalidation: false,
            max_total_connections: Some(4),
            l1: TenantL1Options {
                max_entries: 64,
                ttl_ms: 30_000,
                negative_ttl_ms: 5_000,
                max_bytes: 1024 * 1024,
                max_entry_bytes: 64 * 1024,
            },
        })),
        locks: Arc::new(InMemoryLockStore::default()),
        rate_limiter: Arc::new(TenantGcraRateLimiter::new()),
        jwt_verifier: Arc::new(UnifiedJwtVerifier::new(None)),
        ai_gateway: Arc::new(AiGatewayRegistry::from_env()),
        ai_engine: Arc::new(AiGatewayEngine::default()),
        frontend_plane: Arc::new(FrontendReleaseServer::from_env(tmp.path())),
        worker_supervisor_url: format!("{}://127.0.0.1:9", "http"),
        storage_upstream_url: format!("{}://127.0.0.1:9", "http"),
        storage_cfg: crate::storage_plane::StorageDataPlaneConfig::from_env(),
        auth_upstream_url: format!("{}://127.0.0.1:9", "http"),
        auth_broker_url: String::new(),
        auth_admin: crate::auth_admin::AuthAdmin::new(tmp.path().to_owned()),
        rest_upstream_url: format!("{}://127.0.0.1:9", "http"),
        realtime_upstream_url: format!("{}://127.0.0.1:9", "http"),
        graphql_upstream_url: format!("{}://127.0.0.1:9", "http"),
        storage_compat: Arc::new(crate::storage_compat::StorageCompatState::new(
            b"test-storage-secret".to_vec(),
            1024 * 1024,
        )),
        control_db: None,
        jwt_secret_fallback: None,
        internal_token: Some(token.clone()),
        platform_capability_secret: None,
        function_auth: crate::function_auth::FunctionAuthPolicy::new(tmp.path().join("functions")),
        http: reqwest::Client::new(),
        worker_supervisor_http: None,
    });

    let uds_path = tmp.path().join("dg-sec.sock");
    let cancel = tokio_util::sync::CancellationToken::new();
    let app = build_data_gateway_router(state);
    let uds_clone = uds_path.clone();
    let cancel_bg = cancel.clone();
    let srv = tokio::spawn(async move {
        if let Err(err) =
            supacloud_runtime_core::uds::serve_axum_over_uds(uds_clone, app, cancel_bg).await
        {
            eprintln!("serve_axum_over_uds error: {err}");
        }
    });
    for _ in 0..40 {
        if uds_path.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    if !uds_path.exists() {
        cancel.cancel();
        let _ = srv.await;
    }
    assert!(
        uds_path.exists(),
        "uds socket {} missing",
        uds_path.display()
    );

    let auth_headers = [
        ("content-type", "application/json"),
        ("x-supacloud-internal-auth", token.as_str()),
    ];

    // 1. Unauthorized check
    let bad_body = serde_json::to_vec(&json!({ "bucket": "assets" })).unwrap();
    let (code, _) = supacloud_runtime_core::uds::uds_http1_exchange(
        &uds_path,
        "POST",
        "/internal/v1/storage/security/validate-key",
        &[("content-type", "application/json")],
        &bad_body,
    )
    .await
    .unwrap();
    assert_eq!(code, 401);

    // 2. Key validation (valid + traversal rejected)
    let ok_key =
        serde_json::to_vec(&json!({ "bucket": "assets-v1", "object_key": "a/b.png" })).unwrap();
    let (code, resp) = supacloud_runtime_core::uds::uds_http1_exchange(
        &uds_path,
        "POST",
        "/internal/v1/storage/security/validate-key",
        &auth_headers,
        &ok_key,
    )
    .await
    .unwrap();
    assert_eq!(code, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&resp).unwrap()["valid"],
        true
    );

    let bad_key = serde_json::to_vec(&json!({ "object_key": "a/../secret.env" })).unwrap();
    let (code, _) = supacloud_runtime_core::uds::uds_http1_exchange(
        &uds_path,
        "POST",
        "/internal/v1/storage/security/validate-key",
        &auth_headers,
        &bad_key,
    )
    .await
    .unwrap();
    assert_eq!(code, 400);

    // 3. SigV4 verification
    let secret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
    let sts = "AWS4-HMAC-SHA256\n20261220T020000Z\n20261220/us-east-1/s3/aws4_request\nabc";
    let sig = compute_sigv4_signature(secret, "20261220", "us-east-1", "s3", sts);
    let sig_body = serde_json::to_vec(&json!({
        "authorization": format!("AWS4-HMAC-SHA256 Credential=AKIA123/20261220/us-east-1/s3/aws4_request, SignedHeaders=host, Signature={sig}"),
        "secret_key": secret,
        "string_to_sign": sts
    }))
    .unwrap();
    let (code, resp) = supacloud_runtime_core::uds::uds_http1_exchange(
        &uds_path,
        "POST",
        "/internal/v1/storage/security/sigv4/verify",
        &auth_headers,
        &sig_body,
    )
    .await
    .unwrap();
    assert_eq!(code, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&resp).unwrap()["valid"],
        true
    );

    // 4. Multipart composite ETag
    let mp_body = serde_json::to_vec(&json!({
        "parts": [
            { "part_number": 1, "etag": "\"aaa111\"", "size_bytes": 5242880 },
            { "part_number": 2, "etag": "\"bbb222\"", "size_bytes": 1024 }
        ]
    }))
    .unwrap();
    let (code, resp) = supacloud_runtime_core::uds::uds_http1_exchange(
        &uds_path,
        "POST",
        "/internal/v1/storage/security/multipart/etag",
        &auth_headers,
        &mp_body,
    )
    .await
    .unwrap();
    assert_eq!(code, 200);
    let mp_json: Value = serde_json::from_slice(&resp).unwrap();
    assert_eq!(mp_json["part_count"], 2);
    assert!(mp_json["etag"].as_str().unwrap().ends_with("-2\""));

    // 5. Media magic-byte security inspection (blocks ELF disguised as PNG)
    let elf_b64 = base64::engine::general_purpose::STANDARD.encode([0x7F, b'E', b'L', b'F', 2, 1]);
    let inspect_body = serde_json::to_vec(&json!({
        "declared_mime": "image/png",
        "sample_base64": elf_b64
    }))
    .unwrap();
    let (code, resp) = supacloud_runtime_core::uds::uds_http1_exchange(
        &uds_path,
        "POST",
        "/internal/v1/storage/security/media/inspect",
        &auth_headers,
        &inspect_body,
    )
    .await
    .unwrap();
    assert_eq!(code, 200);
    let inspect_json: Value = serde_json::from_slice(&resp).unwrap();
    assert_eq!(inspect_json["risk"], "blocked");
    assert_eq!(inspect_json["detected_mime"], "application/x-elf");

    cancel.cancel();
}

#[tokio::test]
async fn wave15_storage_compat_tus_signed_url_and_sdk_proxy_work() {
    let tmp = TempDir::new().unwrap();
    let uploaded_obj: Arc<tokio::sync::Mutex<Vec<u8>>> =
        Arc::new(tokio::sync::Mutex::new(Vec::new()));
    let uploaded_for_put = Arc::clone(&uploaded_obj);
    let uploaded_for_get = Arc::clone(&uploaded_obj);
    let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();
    let upstream = Router::new()
        .route(
            "/auth/v1/settings",
            get(|| async { Json(json!({"aud": "authenticated"})) }),
        )
        .route(
            "/storage/v1/object/avatars/file.txt",
            any(move |method: Method, body: Bytes| {
                let put_buf = Arc::clone(&uploaded_for_put);
                async move {
                    if method == Method::PUT || method == Method::POST {
                        *put_buf.lock().await = body.to_vec();
                        return (StatusCode::OK, "ok").into_response();
                    }
                    StatusCode::METHOD_NOT_ALLOWED.into_response()
                }
            }),
        )
        .route(
            "/storage/v1/object/authenticated/avatars/file.txt",
            get(move |headers: HeaderMap| {
                let get_buf = Arc::clone(&uploaded_for_get);
                async move {
                    assert_eq!(headers["x-supacloud-role"], "service_role");
                    assert_eq!(headers["x-supacloud-project-ref"], PROJECT);
                    let data = get_buf.lock().await.clone();
                    (
                        StatusCode::OK,
                        [(axum::http::header::CONTENT_TYPE, "text/plain")],
                        data,
                    )
                        .into_response()
                }
            }),
        );
    tokio::spawn(async move {
        let _ = axum::serve(upstream_listener, upstream).await;
    });
    let mut state = test_gateway_state(&tmp, format!("http://{upstream_addr}"));
    Arc::get_mut(&mut state).unwrap().auth_upstream_url = format!("http://{upstream_addr}");

    let gw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_addr = gw_listener.local_addr().unwrap();
    let app = build_data_gateway_router(state);
    tokio::spawn(async move {
        let _ = axum::serve(gw_listener, app).await;
    });
    let base = format!("http://{gw_addr}");
    let client = reqwest::Client::new();

    // Unauthenticated TUS create must be rejected (401)
    let unauth_tus = client
        .post(format!("{base}/storage/v1/upload/resumable"))
        .header("upload-length", "5")
        .header("x-supacloud-project-ref", PROJECT)
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_tus.status(), 401);

    // Authenticated TUS create -> patch -> disk spool flush to storage upstream
    let created = client
        .post(format!("{base}/storage/v1/upload/resumable"))
        .header("upload-length", "5")
        .header(
            "upload-metadata",
            "bucketName YXZhdGFycw==,objectName ZmlsZS50eHQ=",
        )
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(created.status(), 201);
    assert_eq!(created.headers()["tus-resumable"], "1.0.0");
    let location = created.headers()["location"].to_str().unwrap().to_owned();

    let patched = client
        .patch(format!("{base}{location}"))
        .header("upload-offset", "0")
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .body("hello")
        .send()
        .await
        .unwrap();
    assert_eq!(patched.status(), 204);
    assert_eq!(patched.headers()["upload-offset"], "5");
    assert_eq!(uploaded_obj.lock().await.as_slice(), b"hello");

    let head = client
        .head(format!("{base}{location}"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(head.status(), 200);
    assert_eq!(head.headers()["upload-length"], "5");

    // Signed URL creation returns relative /object/sign/... path + authenticated download works
    let signed = client
        .post(format!("{base}/storage/v1/object/sign/avatars/file.txt"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .json(&json!({"expiresIn": 60}))
        .send()
        .await
        .unwrap();
    assert_eq!(signed.status(), 200);
    let signed_json: Value = signed.json().await.unwrap();
    let signed_url = signed_json["signedURL"].as_str().unwrap();
    assert!(signed_url.starts_with("/object/sign/avatars/file.txt?token="));

    let dl = client
        .get(format!("{base}/storage/v1{signed_url}"))
        .header("x-supacloud-project-ref", PROJECT)
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), 200);
    assert_eq!(dl.headers()["content-type"], "text/plain");
    assert_eq!(dl.text().await.unwrap(), "hello");

    let unauth = client
        .get(format!("{base}/storage/v1/object/sign/avatars/file.txt"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), 401);

    // sdk-proxy /auth/v1 upstream forwarding
    let proxied = client
        .get(format!("{base}/auth/v1/settings"))
        .send()
        .await
        .unwrap();
    assert_eq!(proxied.status(), 200);
    let proxied_json: Value = proxied.json().await.unwrap();
    assert_eq!(proxied_json["aud"], "authenticated");

    // S3 credentials endpoint
    let s3 = client
        .get(format!("{base}/v1/storage/{PROJECT}/s3/credentials"))
        .send()
        .await
        .unwrap();
    assert_eq!(s3.status(), 200);
}
