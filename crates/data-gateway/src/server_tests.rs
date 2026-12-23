use super::*;
use crate::capability::{mint_pgredis_capability, mint_platform_capability};
use crate::locks::InMemoryLockStore;
use crate::pgredis::{PgredisConfig, TenantL1Options};
use std::collections::BTreeMap;
use supacloud_contracts::{
    hash_opaque_api_key, DataPlaneSnapshot, JwksRsaOrEcPublicKey, OpaqueKeyDigestEntry,
    TenantDataPlaneProjection, TenantServingStatus,
};
use supacloud_fs_authority::SnapshotFileStore;
use supacloud_opsd::auto_ops::PlannedDowntimeCutoverEngine;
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

const TEST_PGREDIS_SECRET: &str = "pgredis-test-signing-secret-32-chars!!";
const TEST_CAPABILITY_SECRET: &str = "platform-capability-secret-32-chars!!";
const SNAPSHOT_KEY: &[u8] = b"test-signing-key-32-bytes-minimum!";
const PROJECT: &str = "vxmnblbzsxzutzrjntyu";

fn test_gateway_state(tmp: &TempDir, storage_upstream_url: String) -> Arc<DataGatewayState> {
    let key = SNAPSHOT_KEY.to_vec();
    let mut tenants = BTreeMap::new();
    tenants.insert(
        "vxmnblbzsxzutzrjntyu".to_owned(),
        TenantDataPlaneProjection {
            project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
            status: TenantServingStatus::Active,
            postrust_port: 3101,
            rate_limit_rps: 200,
            storage_max_object_bytes: 1024 * 1024 * 1024,
            opaque_keys: vec![
                OpaqueKeyDigestEntry {
                    key_id: "k1".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_publishable_demo"),
                    role: ApiPrincipalRole::Anon,
                    expires_at_ms: None,
                },
                OpaqueKeyDigestEntry {
                    key_id: "k2".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_secret_demo_admin"),
                    role: ApiPrincipalRole::ServiceRole,
                    expires_at_ms: None,
                },
            ],
            jwks_public_keys: Vec::new(),
            background_routes: BTreeMap::new(),
            active_function_release_id: None,
            active_frontend_release_id: None,
            ai_gateway_config: None,
        },
    );
    let mut snap = DataPlaneSnapshot::unsigned(1, "2026-12-19T00:00:00Z", false, tenants);
    let store = SnapshotFileStore::new(tmp.path());
    store.publish_signed(&mut snap, &key).unwrap();

    let tenants_dir = tmp.path().join("pgredis-tenants");
    std::fs::create_dir_all(&tenants_dir).unwrap();
    std::fs::write(
            tenants_dir.join("vxmnblbzsxzutzrjntyu_pgredis.env"),
            "PGREDIS_DATABASE_URL=postgresql://role_vxmnblbzsxzutzrjntyu:pass@127.0.0.1:5432/supa_vxmnblbzsxzutzrjntyu\n",
        )
        .unwrap();

    let pgredis_cfg = PgredisConfig {
        tenants_dir,
        signing_secret: TEST_PGREDIS_SECRET.to_owned(),
        admin_token: TEST_PGREDIS_SECRET.to_owned(),
        capability_max_ttl_ms: 600_000,
        max_value_bytes: 1_048_576,
        max_ttl_ms: 86_400_000,
        max_keys_per_request: 100,
        max_tenants: 64,
        connections_per_tenant: 2,
        tenant_idle_ms: 300_000,
        cross_instance_invalidation: true,
        max_total_connections: Some(16),
        l1: TenantL1Options {
            max_entries: 1_000,
            ttl_ms: 30_000,
            negative_ttl_ms: 5_000,
            max_bytes: 8 * 1024 * 1024,
            max_entry_bytes: 256 * 1024,
        },
    };
    let pgredis = Arc::new(TenantCacheRegistry::in_memory_for_test(pgredis_cfg));
    let locks: Arc<dyn DistributedLockPort> = Arc::new(InMemoryLockStore::default());

    let closed_loopback = format!("{}://127.0.0.1:9", "http");
    let ai_engine = Arc::new(AiGatewayEngine::default());
    let ai_gateway = Arc::clone(&ai_engine.registry);
    Arc::new(DataGatewayState {
        snapshots: Arc::new(SnapshotRegistry::new(store, key, snap)),
        queue: Arc::new(NoopQueue),
        telemetry: Arc::new(TelemetryHub::new(64)),
        dev_sessions: Arc::new(DevSessionRegistry::default()),
        pgredis,
        locks,
        rate_limiter: Arc::new(TenantGcraRateLimiter::new()),
        jwt_verifier: Arc::new(UnifiedJwtVerifier::default()),
        ai_gateway,
        ai_engine,
        frontend_plane: Arc::new(FrontendReleaseServer::new(
            tmp.path().join("frontend-deployments"),
        )),
        worker_supervisor_url: closed_loopback,
        storage_upstream_url,
        storage_cfg: crate::storage_plane::StorageDataPlaneConfig {
            storage_type: "s3".to_owned(),
            mount_point: tmp.path().join("storage"),
            s3_endpoint: "http://127.0.0.1:9".to_owned(),
            compat_bind_port: None,
            compat_bind_host: "127.0.0.1".to_owned(),
        },
        auth_upstream_url: format!("{}://127.0.0.1:9", "http"),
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
        internal_token: Some(TEST_PGREDIS_SECRET.to_owned()),
        platform_capability_secret: Some(TEST_CAPABILITY_SECRET.to_owned()),
        function_auth: crate::function_auth::FunctionAuthPolicy::new(tmp.path().join("functions")),
        http: reqwest::Client::new(),
        worker_supervisor_http: None,
    })
}

#[tokio::test]
async fn legacy_admin_exchanges_only_same_project_server_credentials() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use p256::elliptic_curve::sec1::ToSec1Point;
    let secret = p256::SecretKey::from_slice(&[7; 32]).unwrap();
    let public = secret.public_key().to_sec1_point(false);
    let x = URL_SAFE_NO_PAD.encode(public.x().unwrap());
    let y = URL_SAFE_NO_PAD.encode(public.y().unwrap());
    let d = URL_SAFE_NO_PAD.encode(secret.to_bytes());
    let jwk = json!({"kty":"EC","crv":"P-256","alg":"ES256","kid":"local","x":x,"y":y});
    let mut signer = jwk.clone();
    signer["d"] = json!(d);
    let local = serve_test_router(Router::new().route(
        "/admin/users",
        get(|headers: HeaderMap, uri: axum::http::Uri| async move {
            assert!(!headers.contains_key("apikey"));
            assert_eq!(uri.query(), Some("page=2"));
            Json(json!({"auth":headers["authorization"].to_str().unwrap()}))
        }),
    ))
    .await;
    let tmp = TempDir::new().unwrap();
    let state = test_gateway_state(&tmp, String::new());
    let exp = current_epoch_ms() / 1000 + 600;
    let service = legacy_key("service_role", exp);
    let env = format!(
        r#"SUPACLOUD_AUTH_RUNTIME_MODE=local
SUPACLOUD_AUTH_AUTHORITY_REF={PROJECT}
SUPACLOUD_INTERNAL_GOTRUE_PORT={}
SUPACLOUD_AUTH_ISSUER=https://test.invalid/auth/v1
SUPABASE_SERVICE_ROLE_KEY={service}
SUPABASE_SECRET_KEY=sb_secret_new
JWT_KEYS='[{signer}]'
JWT_JWKS='{{"keys":[{jwk},{{"kid":"hidden","kty":"oct","alg":"HS256","k":"secret"}}]}}'
"#,
        url::Url::parse(&local).unwrap().port().unwrap()
    );
    apply_tenant_env(&tmp, &state, &env).await;
    let tenant = state.snapshots.resolve_active_tenant(PROJECT).unwrap();
    assert_eq!(tenant.jwks_public_keys.len(), 1);
    let snapshot = serde_json::to_string(&*tenant).unwrap();
    assert!(!snapshot.contains(&d) && !snapshot.contains(&service));
    let gw = serve_test_router(build_data_gateway_router(state.clone())).await;
    let client = reqwest::Client::new();
    let admin = || {
        client
            .get(format!("{gw}/auth/v1/admin/users?page=2"))
            .header("x-supacloud-project-ref", PROJECT)
    };
    for request in [
        admin().bearer_auth(&service),
        admin().header("apikey", "sb_secret_new"),
        admin().header("apikey", &service).bearer_auth(&service),
    ] {
        let res = request.send().await.unwrap();
        assert_eq!(res.status(), 200);
        let body = res.json::<Value>().await.unwrap();
        let jwt = body["auth"]
            .as_str()
            .unwrap()
            .strip_prefix("Bearer ")
            .unwrap();
        let claims = jsonwebtoken::decode::<Value>(
            jwt,
            &jsonwebtoken::DecodingKey::from_ec_components(&x, &y).unwrap(),
            &jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::ES256),
        )
        .unwrap();
        assert_eq!(claims.header.kid.as_deref(), Some("local"));
        assert_eq!(claims.claims["ref"], PROJECT);
        assert_eq!(claims.claims["role"], "service_role");
        assert_eq!(claims.claims["iss"], "https://test.invalid/auth/v1");
        assert_eq!(
            claims.claims["exp"].as_u64().unwrap() - claims.claims["iat"].as_u64().unwrap(),
            300
        );
        let mut dependent = tenant.as_ref().clone();
        dependent.project_ref = "dependent".into();
        assert!(
            crate::gateway::authenticate_credential(&dependent, jwt, None, current_epoch_ms())
                .is_err()
        );
    }
    for request in [
        admin(),
        admin().bearer_auth(legacy_key("service_role", exp + 1)),
        admin()
            .header("apikey", &service)
            .header("apikey", &service),
        admin()
            .header("apikey", "sb_secret_new")
            .bearer_auth("user-session"),
    ] {
        assert_eq!(request.send().await.unwrap().status(), 401);
    }
    let encoded = client
        .get(format!("{gw}/auth/v1/%61dmin/users"))
        .send()
        .await
        .unwrap();
    assert_eq!(encoded.status(), 400);
    std::fs::write(
        tmp.path().join(format!("{PROJECT}.env")),
        env.replace("sb_secret_new", "sb_secret_rotated"),
    )
    .unwrap();
    assert_eq!(
        admin()
            .header("apikey", "sb_secret_new")
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let retired = format!("{env}SUPACLOUD_LEGACY_API_KEYS_ENABLED=false\n");
    apply_tenant_env(&tmp, &state, &retired).await;
    assert_eq!(
        admin().bearer_auth(&service).send().await.unwrap().status(),
        401
    );
    assert_eq!(
        admin()
            .bearer_auth("sb_secret_new")
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let marker = tmp.path().join(format!("{PROJECT}_gotrue.shared"));
    std::fs::write(&marker, "owner").unwrap();
    assert_eq!(
        admin()
            .bearer_auth("sb_secret_new")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    std::fs::remove_file(marker).unwrap();
    let pre_oidc = env.split_once("JWT_KEYS=").unwrap().0;
    apply_tenant_env(&tmp, &state, pre_oidc).await;
    let forwarded = admin()
        .header("apikey", "sb_secret_new")
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(forwarded["auth"], format!("Bearer {service}"));
    std::fs::write(
        tmp.path().join(format!("{PROJECT}.env")),
        format!("{pre_oidc}SUPACLOUD_LEGACY_API_KEYS_ENABLED=false\n"),
    )
    .unwrap();
    assert_eq!(
        admin()
            .bearer_auth("sb_secret_new")
            .send()
            .await
            .unwrap()
            .status(),
        503
    );
    let shared = env
        .replace("MODE=local", "MODE=shared")
        .replace(&format!("REF={PROJECT}"), "REF=owner");
    apply_tenant_env(&tmp, &state, &shared).await;
    assert_eq!(
        admin().bearer_auth(&service).send().await.unwrap().status(),
        403
    );
    assert_eq!(
        admin()
            .header("apikey", "sb_secret_new")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
}

#[tokio::test]
async fn options_preflight_public_storage_and_tus_upload_length_quota_work_single_track() {
    let storage_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let storage_addr = storage_listener.local_addr().unwrap();
    let mock_storage = Router::new().route(
        "/storage/v1/{*rest}",
        any(|headers: HeaderMap, Path(rest): Path<String>| async move {
            let role = headers
                .get("x-supacloud-role")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("missing")
                .to_owned();
            (StatusCode::OK, Json(json!({ "rest": rest, "role": role })))
        }),
    );
    tokio::spawn(async move {
        let _ = axum::serve(storage_listener, mock_storage).await;
    });

    let tmp = TempDir::new().unwrap();
    let storage_base = format!("{}://{}", "http", storage_addr);
    let router = build_data_gateway_router(test_gateway_state(&tmp, storage_base));
    let gw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_addr = gw_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(gw_listener, router).await;
    });

    let gw_base = format!("{}://{}", "http", gw_addr);
    let origin_val = format!("{}://app.local.invalid", "https");
    let client = reqwest::Client::new();

    let resp = client
        .request(
            reqwest::Method::OPTIONS,
            format!("{gw_base}/storage/v1/upload/resumable"),
        )
        .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
        .header("origin", origin_val.as_str())
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), reqwest::StatusCode::NO_CONTENT);
    assert_eq!(
        resp.headers().get("access-control-allow-origin").unwrap(),
        origin_val.as_str()
    );
    assert!(resp
        .headers()
        .get("access-control-allow-headers")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("tus-resumable"));

    let public_resp = client
        .get(format!(
            "{gw_base}/storage/v1/object/public/avatars/logo.png"
        ))
        .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
        .send()
        .await
        .unwrap();
    assert_eq!(public_resp.status(), reqwest::StatusCode::OK);
    let public_json: serde_json::Value = public_resp.json().await.unwrap();
    assert_eq!(public_json["role"], "anon");

    let quota_resp = client
        .post(format!("{gw_base}/storage/v1/upload/resumable"))
        .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
        .header("apikey", "sb_publishable_demo")
        .header("upload-length", (1024_u64 * 1024 * 1024 + 1).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(quota_resp.status(), reqwest::StatusCode::PAYLOAD_TOO_LARGE);

    let unauth_resp = client
        .get(format!(
            "{gw_base}/storage/v1/object/authenticated/private/doc.pdf"
        ))
        .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_resp.status(), reqwest::StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn pgredis_zero_copy_kv_l1_ratelimit_admin_metrics_and_fencing_locks_idempotency_work() {
    let tmp = TempDir::new().unwrap();
    let closed_storage = format!("{}://127.0.0.1:9", "http");
    let router = build_data_gateway_router(test_gateway_state(&tmp, closed_storage));
    let gw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_addr = gw_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(gw_listener, router).await;
    });

    let gw_base = format!("{}://{}", "http", gw_addr);
    let client = reqwest::Client::new();
    let now_ms = current_epoch_ms();

    // 1. Health reports both data-gateway and pgredis compatibility markers
    let health_json: Value = client
        .get(format!("{gw_base}/health"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health_json["status"], "healthy");
    assert_eq!(health_json["ok"], true);
    assert_eq!(health_json["l1"], true);
    assert_eq!(health_json["appRateLimitPrimitives"], true);

    // 2. Scoped pgredis capability enforcement + KV L1 zero-copy set/get/getset/mset/mget
    let cache_cap = mint_pgredis_capability(
        TEST_PGREDIS_SECRET,
        "vxmnblbzsxzutzrjntyu",
        "edge-fn:checkout",
        PgredisCapabilityScope::Cache,
        now_ms,
        60_000,
    );
    let rl_cap = mint_pgredis_capability(
        TEST_PGREDIS_SECRET,
        "vxmnblbzsxzutzrjntyu",
        "edge-fn:checkout",
        PgredisCapabilityScope::Ratelimit,
        now_ms,
        60_000,
    );

    // Scope mismatch must return 401
    let wrong_scope = client
        .post(format!("{gw_base}/internal/v1/cache"))
        .bearer_auth(&rl_cap)
        .json(&json!({ "op": "get", "key": "k1" }))
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_scope.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Cache miss populates negative cache, set writes and populates L1, second get hits L1
    let miss_val: Value = client
        .post(format!("{gw_base}/internal/v1/cache"))
        .bearer_auth(&cache_cap)
        .json(&json!({ "op": "get", "key": "cart:42" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(miss_val["value"], Value::Null);

    let set_val: Value = client
        .post(format!("{gw_base}/internal/v1/cache"))
        .bearer_auth(&cache_cap)
        .json(&json!({
            "op": "set",
            "key": "cart:42",
            "value": { "items": ["gpu", "ssd"], "total": 1990 },
            "ttlMs": 15000
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(set_val["written"], true);

    let hit_val: Value = client
        .post(format!("{gw_base}/internal/v1/cache"))
        .bearer_auth(&cache_cap)
        .json(&json!({ "op": "get", "key": "cart:42" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(hit_val["value"]["total"], 1990);

    let prev_val: Value = client
        .post(format!("{gw_base}/internal/v1/cache"))
        .bearer_auth(&cache_cap)
        .json(&json!({
            "op": "getset",
            "key": "cart:42",
            "value": { "items": ["gpu"], "total": 1590 }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(prev_val["value"]["total"], 1990);

    // mset + mget
    let mset_res: Value = client
        .post(format!("{gw_base}/internal/v1/cache"))
        .bearer_auth(&cache_cap)
        .json(&json!({
            "op": "mset",
            "entries": [
                { "key": "b:1", "value": "alpha" },
                { "key": "b:2", "value": 99 }
            ],
            "ttlMs": 20000
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mset_res["written"], 2);

    let mget_res: Value = client
        .post(format!("{gw_base}/internal/v1/cache"))
        .bearer_auth(&cache_cap)
        .json(&json!({ "op": "mget", "keys": ["b:1", "b:missing", "b:2"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mget_res["values"], json!(["alpha", null, 99]));

    // 3. Rate-limiters (fixed window, sliding window, token bucket, atomic counter)
    let fw1: Value = client
            .post(format!("{gw_base}/internal/v1/ratelimit"))
            .bearer_auth(&rl_cap)
            .json(&json!({ "op": "fixed_window_hit", "key": "ip:1.2.3.4", "limit": 2, "windowMs": 10000, "cost": 2 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
    assert_eq!(fw1["allowed"], true);
    assert_eq!(fw1["remaining"], 0);

    let fw2: Value = client
            .post(format!("{gw_base}/internal/v1/ratelimit"))
            .bearer_auth(&rl_cap)
            .json(&json!({ "op": "fixed_window_hit", "key": "ip:1.2.3.4", "limit": 2, "windowMs": 10000, "cost": 1 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
    assert_eq!(fw2["allowed"], false);
    assert!(fw2["retryAfterMs"].as_i64().unwrap() > 0);

    let tb1: Value = client
        .post(format!("{gw_base}/internal/v1/ratelimit"))
        .bearer_auth(&rl_cap)
        .json(&json!({
            "op": "token_bucket_consume",
            "key": "llm:user-7",
            "capacity": 10,
            "refillTokens": 5,
            "refillIntervalMs": 1000,
            "cost": 7
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tb1["allowed"], true);
    assert_eq!(tb1["remaining"], 3);

    let ctr: Value = client
        .post(format!("{gw_base}/internal/v1/ratelimit"))
        .bearer_auth(&rl_cap)
        .json(&json!({ "op": "counter_incr", "key": "inflight:ws", "amount": 4 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ctr["value"], 4);

    // 4. Admin status & Prometheus metrics
    let admin_status: Value = client
        .get(format!("{gw_base}/internal/v1/admin/status"))
        .header("x-supacloud-internal-auth", TEST_PGREDIS_SECRET)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(admin_status["activeTenants"], 1);
    assert!(admin_status["l1"]["hits"].as_u64().unwrap() >= 1);

    let prom_text = client
        .get(format!("{gw_base}/internal/v1/admin/metrics"))
        .header("x-supacloud-internal-auth", TEST_PGREDIS_SECRET)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(prom_text.contains("supacloud_pgredis_cache_operations_total"));
    assert!(prom_text.contains("supacloud_pgredis_l1_hits "));

    // 5. Distributed Locks (fencing_token) + 4-state Idempotency Barrier
    let lock_cap = mint_platform_capability(
        TEST_CAPABILITY_SECRET,
        "vxmnblbzsxzutzrjntyu",
        "edge-fn:billing",
        vec!["locks".to_owned()],
        now_ms,
        60_000,
    );

    // Anon opaque key must be rejected with 403 on locks
    let anon_lock = client
        .post(format!(
            "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/locks/acquire"
        ))
        .header("apikey", "sb_publishable_demo")
        .json(&json!({ "key": "invoice:88", "owner": "w1" }))
        .send()
        .await
        .unwrap();
    assert_eq!(anon_lock.status(), reqwest::StatusCode::FORBIDDEN);

    // Platform capability acquires fencing_token = 1
    let acq1: Value = client
        .post(format!(
            "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/locks/acquire"
        ))
        .header("x-supacloud-capability", &lock_cap)
        .json(&json!({ "key": "invoice:88", "owner": "worker-a", "ttl_ms": 15000 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(acq1["acquired"], true);
    assert_eq!(acq1["fencing_token"], 1);

    // Competing worker-b cannot steal active lease
    let acq_conflict: Value = client
        .post(format!(
            "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/locks/acquire"
        ))
        .header("x-supacloud-capability", &lock_cap)
        .json(&json!({ "key": "invoice:88", "owner": "worker-b", "ttl_ms": 15000 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(acq_conflict["acquired"], false);
    assert!(acq_conflict["retry_after_ms"].as_u64().unwrap() > 0);

    // Release by worker-a + re-acquire via service_role opaque key -> fencing_token = 2
    let rel: Value = client
        .post(format!(
            "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/locks/release"
        ))
        .header("x-supacloud-capability", &lock_cap)
        .json(&json!({ "key": "invoice:88", "owner": "worker-a" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rel["released"], true);

    let acq2: Value = client
        .post(format!(
            "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/locks/acquire"
        ))
        .header("apikey", "sb_secret_demo_admin")
        .json(&json!({ "key": "invoice:88", "owner": "worker-b", "ttl_ms": 15000 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(acq2["acquired"], true);
    assert_eq!(acq2["fencing_token"], 2);

    // 4-state Idempotency Barrier: started -> in_progress -> complete -> replay -> mismatch
    let idem_begin1: Value = client
        .post(format!(
            "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/idempotency/begin"
        ))
        .header("x-supacloud-capability", &lock_cap)
        .json(&json!({ "key": "pay:ord-900", "request_hash": "sha256:aaa111", "ttl_ms": 60000 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(idem_begin1["state"], "acquired");

    let idem_inflight: Value = client
        .post(format!(
            "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/idempotency/begin"
        ))
        .header("x-supacloud-capability", &lock_cap)
        .json(&json!({ "key": "pay:ord-900", "request_hash": "sha256:aaa111" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(idem_inflight["state"], "in_progress");

    let idem_done: Value = client
        .post(format!(
            "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/idempotency/complete"
        ))
        .header("x-supacloud-capability", &lock_cap)
        .json(&json!({
            "key": "pay:ord-900",
            "status_code": 201,
            "headers": { "x-receipt": "rcpt_900" },
            "body": { "paid": true, "amount": 9900 }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(idem_done["completed"], true);

    let idem_replay: Value = client
        .post(format!(
            "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/idempotency/begin"
        ))
        .header("x-supacloud-capability", &lock_cap)
        .json(&json!({ "key": "pay:ord-900", "request_hash": "sha256:aaa111" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(idem_replay["state"], "replayed");
    assert_eq!(idem_replay["status_code"], 201);
    assert_eq!(idem_replay["body"]["amount"], 9900);

    let idem_mismatch: Value = client
        .post(format!(
            "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/idempotency/begin"
        ))
        .header("x-supacloud-capability", &lock_cap)
        .json(&json!({ "key": "pay:ord-900", "request_hash": "sha256:different" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(idem_mismatch["state"], "mismatch");
}

fn es256_token(mut payload: Value) -> (String, JwksRsaOrEcPublicKey) {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use ring::rand::SystemRandom;
    use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};

    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
    let kp =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap();
    let pub_bytes = kp.public_key().as_ref();
    assert_eq!(pub_bytes[0], 0x04);
    let x_b64 = URL_SAFE_NO_PAD.encode(&pub_bytes[1..33]);
    let y_b64 = URL_SAFE_NO_PAD.encode(&pub_bytes[33..65]);

    let hdr = URL_SAFE_NO_PAD.encode(r#"{"alg":"ES256","typ":"JWT","kid":"ec-k1"}"#);
    payload["exp"] = json!(current_epoch_ms() / 1000 + 600);
    let claims = URL_SAFE_NO_PAD.encode(payload.to_string());
    let signing_input = format!("{hdr}.{claims}");
    let sig = kp.sign(&rng, signing_input.as_bytes()).unwrap();
    let es256_jwt = format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref()));
    let jwk = JwksRsaOrEcPublicKey {
        kid: "ec-k1".to_owned(),
        kty: "EC".to_owned(),
        alg: "ES256".to_owned(),
        crv: Some("P-256".to_owned()),
        x: Some(x_b64),
        y: Some(y_b64),
        n: None,
        e: None,
    };
    (es256_jwt, jwk)
}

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
                    assert_eq!(headers["x-project-ref"], PROJECT);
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
        .header("x-project-ref", PROJECT)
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
        .header("x-project-ref", PROJECT)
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
        .header("x-project-ref", PROJECT)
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
        .header("x-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(head.status(), 200);
    assert_eq!(head.headers()["upload-length"], "5");

    // Signed URL creation returns relative /object/sign/... path + authenticated download works
    let signed = client
        .post(format!("{base}/storage/v1/object/sign/avatars/file.txt"))
        .header("x-project-ref", PROJECT)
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
        .header("x-project-ref", PROJECT)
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

#[tokio::test]
async fn function_verify_jwt_false_skips_gateway_auth_and_forwards_x_ai_token() {
    let http = reqwest::Client::new();
    let upstream = Router::new().fallback(
        |uri: axum::http::Uri, headers: HeaderMap, body: String| async move {
            assert_eq!(headers["x-project-ref"], PROJECT);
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

async fn serve_test_router(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{addr}")
}

const LEGACY_SECRET: &[u8] = b"fixture-only-legacy-signing-key-32-bytes";

fn legacy_key(role: &str, exp: u64) -> String {
    jsonwebtoken::encode(
        &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256),
        &json!({"iss": "supabase", "role": role, "exp": exp}),
        &jsonwebtoken::EncodingKey::from_secret(LEGACY_SECRET).unwrap(),
    )
    .unwrap()
}

#[test]
fn tenant_compat_legacy_digest_cannot_bypass_expiry_or_revocation() {
    let tmp = TempDir::new().unwrap();
    let state = test_gateway_state(&tmp, String::new());
    let mut tenant = (*state.snapshots.resolve_active_tenant(PROJECT).unwrap()).clone();
    let now = current_epoch_ms();
    let key = legacy_key("service_role", now / 1000 + 60);
    let auth = |t: &TenantDataPlaneProjection, token: &str, at| {
        crate::gateway::authenticate_credential(t, token, Some(LEGACY_SECRET), at)
    };
    let mut other = tenant.clone();
    other.project_ref = "other".into();
    tenant.opaque_keys = vec![OpaqueKeyDigestEntry {
        key_id: "service_role".into(),
        digest_sha256: hash_opaque_api_key(&key),
        role: ApiPrincipalRole::ServiceRole,
        expires_at_ms: None,
    }];
    assert_eq!(
        auth(&tenant, &key, now).unwrap(),
        ApiPrincipalRole::ServiceRole
    );
    assert!(auth(&other, &key, now).is_err());
    assert!(auth(&tenant, &legacy_key("service_role", now / 1000 + 90), now).is_err());
    assert!(auth(&tenant, &key, now + 60_000).is_err());
    tenant.opaque_keys[0].key_id = "secret".into();
    assert!(auth(&tenant, &key, now).is_err());
    tenant.opaque_keys[0].key_id = "service_role".into();
    tenant.opaque_keys[0].expires_at_ms = Some(now);
    assert!(auth(&tenant, &key, now).is_err());
    tenant.opaque_keys.clear();
    assert!(auth(&tenant, &key, now).is_err());
    let (owner_key, shared_jwk) = es256_token(json!({"role":"service_role", "ref":PROJECT}));
    tenant.jwks_public_keys.push(shared_jwk.clone());
    other.jwks_public_keys.push(shared_jwk);
    assert_eq!(
        auth(&tenant, &owner_key, now).unwrap(),
        ApiPrincipalRole::ServiceRole
    );
    assert!(auth(&other, &owner_key, now).is_err());
}

async fn apply_tenant_env(
    tmp: &TempDir,
    state: &DataGatewayState,
    env: &str,
) -> PlannedDowntimeCutoverEngine {
    use supacloud_fs_authority::{
        FrontendAuthorityStore, FunctionAuthorityStore, PostrustPointerStore,
    };
    use supacloud_opsd::mutation_store::InMemoryMutationStore;

    let functions = tmp.path().join("functions");
    std::fs::create_dir_all(functions.join(PROJECT)).unwrap();
    std::fs::write(tmp.path().join(format!("{PROJECT}.env")), env).unwrap();
    let cutover = PlannedDowntimeCutoverEngine {
        mutations: Arc::new(InMemoryMutationStore::new()),
        functions_fs: FunctionAuthorityStore::new(&functions),
        frontend_fs: FrontendAuthorityStore::new(tmp.path().join("web")),
        postrust_fs: PostrustPointerStore::new(tmp.path()),
        snapshot_fs: SnapshotFileStore::new(tmp.path()),
        snapshot_signing_key: SNAPSHOT_KEY.to_vec(),
        tenants_root: tmp.path().to_owned(),
    };
    cutover
        .execute_downtime_cutover(&functions, 3101)
        .await
        .unwrap();
    state.snapshots.reload_from_disk().unwrap();
    cutover
}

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
            assert_eq!(headers["x-project-ref"], PROJECT);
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
        internal_token: None,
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
        "x-project-ref",
        HeaderValue::from_static("vxmnblbzsxzutzrjntyu"),
    );
    assert_eq!(
        resolve_project_ref_header(&headers).expect("x-project-ref should resolve"),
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

#[tokio::test]
async fn round2_native_storage_engine_tus_signed_urls_batch_and_loop_guard_work() {
    let tmp = TempDir::new().unwrap();
    let mut state = test_gateway_state(&tmp, String::new());
    {
        let st = Arc::get_mut(&mut state).unwrap();
        st.storage_cfg.storage_type = "file".to_owned();
        st.storage_cfg.mount_point = tmp.path().join("native-storage");
    }
    let gw = serve_test_router(build_data_gateway_router(state)).await;
    let client = reqwest::Client::new();

    // 1. Native object POST + GET + Range 206 + list + copy + move + delete (zero :9090 upstream!)
    let up = client
        .post(format!("{gw}/storage/v1/object/avatars/folder/hello.txt"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("content-type", "text/plain")
        .body("hello native storage")
        .send()
        .await
        .unwrap();
    assert_eq!(up.status(), StatusCode::OK);

    let dl = client
        .get(format!("{gw}/storage/v1/object/avatars/folder/hello.txt"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(dl.status(), StatusCode::OK);
    assert_eq!(dl.text().await.unwrap(), "hello native storage");

    let partial = client
        .get(format!("{gw}/storage/v1/object/avatars/folder/hello.txt"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("range", "bytes=0-4")
        .send()
        .await
        .unwrap();
    assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(partial.text().await.unwrap(), "hello");

    let listed: Vec<Value> = client
        .post(format!("{gw}/storage/v1/object/list/avatars"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .json(&json!({ "prefix": "folder" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(listed.iter().any(|item| item["name"] == "hello.txt"));

    let copied = client
        .post(format!("{gw}/storage/v1/object/copy"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .json(&json!({
            "bucketId": "avatars",
            "sourceKey": "folder/hello.txt",
            "destinationKey": "folder/copied.txt"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(copied.status(), StatusCode::OK);

    let moved = client
        .post(format!("{gw}/storage/v1/object/move"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .json(&json!({
            "bucketId": "avatars",
            "sourceKey": "folder/copied.txt",
            "destinationKey": "folder/moved.txt"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(moved.status(), StatusCode::OK);

    let del = client
        .delete(format!("{gw}/storage/v1/object/avatars/folder/moved.txt"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(del.status(), StatusCode::OK);

    // 2. Native TUS resumable upload finalizes straight to disk without HTTP loop
    let tus_created = client
        .post(format!("{gw}/storage/v1/upload/resumable"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("upload-length", "9")
        .header(
            "upload-metadata",
            "bucketName YXZhdGFycw==,objectName dHVzLWRpc2sudHh0,contentType dGV4dC9wbGFpbg==",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(tus_created.status(), StatusCode::CREATED);
    let tus_loc = tus_created.headers()["location"]
        .to_str()
        .unwrap()
        .to_owned();

    let tus_patched = client
        .patch(format!("{gw}{tus_loc}"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("upload-offset", "0")
        .body("tus-saved")
        .send()
        .await
        .unwrap();
    assert_eq!(tus_patched.status(), StatusCode::NO_CONTENT);

    let tus_dl = client
        .get(format!("{gw}/storage/v1/object/avatars/tus-disk.txt"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(tus_dl.status(), StatusCode::OK);
    assert_eq!(tus_dl.text().await.unwrap(), "tus-saved");

    // 3. Batch signed URLs + transform signed URL + signed upload PUT
    let batch_signed: Vec<Value> = client
        .post(format!("{gw}/storage/v1/object/sign/avatars"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .json(&json!({
            "expiresIn": 120,
            "paths": ["folder/hello.txt", "tus-disk.txt"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(batch_signed.len(), 2);
    let rel_signed = batch_signed[0]["signedURL"].as_str().unwrap();
    assert!(rel_signed.starts_with("/object/sign/avatars/folder/hello.txt?token="));

    let signed_dl = client
        .get(format!("{gw}/storage/v1{rel_signed}"))
        .send()
        .await
        .unwrap();
    assert_eq!(signed_dl.status(), StatusCode::OK);
    assert_eq!(signed_dl.text().await.unwrap(), "hello native storage");

    let transform_signed: Value = client
        .post(format!(
            "{gw}/storage/v1/object/sign/avatars/folder/hello.txt"
        ))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .json(&json!({
            "expiresIn": 120,
            "transform": { "width": 80, "quality": 75 }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tr_url = transform_signed["signedURL"].as_str().unwrap();
    assert!(tr_url.starts_with("/render/image/sign/avatars/folder/hello.txt?token="));
    assert!(tr_url.contains("&width=80&quality=75"));

    let signed_up_init: Value = client
        .post(format!(
            "{gw}/storage/v1/object/upload/sign/avatars/signed-direct.txt"
        ))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let up_rel = signed_up_init["url"].as_str().unwrap();
    assert!(signed_up_init["token"].as_str().is_some());

    let put_res = client
        .put(format!("{gw}/storage/v1{up_rel}"))
        .header("content-type", "text/plain")
        .body("signed-put-ok")
        .send()
        .await
        .unwrap();
    assert_eq!(put_res.status(), StatusCode::OK);

    // 4. Explicit external storage_upstream_url rejects recursive hop >= 2 with 508 Loop Detected
    let tmp_loop = TempDir::new().unwrap();
    let loop_state = test_gateway_state(&tmp_loop, format!("{}://127.0.0.1:9", "http"));
    let loop_gw = serve_test_router(build_data_gateway_router(loop_state)).await;
    let loop_resp = client
        .get(format!("{loop_gw}/storage/v1/bucket"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_secret_demo_admin")
        .header("x-supacloud-dataplane-hop", "2")
        .send()
        .await
        .unwrap();
    assert_eq!(loop_resp.status(), StatusCode::LOOP_DETECTED);
}

#[tokio::test]
async fn round2_dynamic_release_background_routes_idempotency_gotrue_port_and_replica_fallback_work(
) {
    use crate::gateway::InMemoryBackgroundQueue;
    use std::sync::atomic::{AtomicBool, Ordering};

    let tmp = TempDir::new().unwrap();
    let mem_queue = Arc::new(InMemoryBackgroundQueue::default());

    // Mock Primary Postrust, Read Replica Postrust (toggleable 503), and Tenant GoTrue
    let replica_healthy = Arc::new(AtomicBool::new(true));
    let replica_flag = Arc::clone(&replica_healthy);

    let primary_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let primary_port = primary_listener.local_addr().unwrap().port();
    let primary_app = Router::new().route(
        "/orders",
        any(move |method: Method| async move {
            let link_val = format!(
                "<{}://127.0.0.1:{primary_port}/orders?offset=10>; rel=\"next\"",
                "http"
            );
            (
                StatusCode::OK,
                [(axum::http::header::LINK, link_val)],
                Json(json!({ "source": "primary", "method": method.as_str() })),
            )
        }),
    );
    tokio::spawn(async move {
        let _ = axum::serve(primary_listener, primary_app).await;
    });

    let replica_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let replica_port = replica_listener.local_addr().unwrap().port();
    let replica_app = Router::new().route(
        "/orders",
        get(move || {
            let flag = Arc::clone(&replica_flag);
            async move {
                if flag.load(Ordering::SeqCst) {
                    (StatusCode::OK, Json(json!({ "source": "replica" }))).into_response()
                } else {
                    StatusCode::SERVICE_UNAVAILABLE.into_response()
                }
            }
        }),
    );
    tokio::spawn(async move {
        let _ = axum::serve(replica_listener, replica_app).await;
    });

    let gotrue_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gotrue_port = gotrue_listener.local_addr().unwrap().port();
    let gotrue_app = Router::new().route(
        "/user",
        get(|headers: HeaderMap| async move {
            Json(json!({
                "gotrue": "tenant-local",
                "apikey": headers.get("apikey").and_then(|v| v.to_str().ok()).unwrap_or(""),
                "project": headers.get("x-project-ref").and_then(|v| v.to_str().ok()).unwrap_or(""),
            }))
        }),
    );
    tokio::spawn(async move {
        let _ = axum::serve(gotrue_listener, gotrue_app).await;
    });

    let mut state = test_gateway_state(&tmp, String::new());
    {
        let st = Arc::get_mut(&mut state).unwrap();
        st.queue = mem_queue.clone();
    }

    // Update snapshot postrust_port to primary_port while keeping snapshot background_routes EMPTY
    let anon_jwt = legacy_key("anon", current_epoch_ms() / 1000 + 600);
    let service_jwt = legacy_key("service_role", current_epoch_ms() / 1000 + 600);
    std::fs::write(
        tmp.path().join(format!("{PROJECT}.env")),
        format!(
            "SUPABASE_ANON_KEY={anon_jwt}\nSUPABASE_SERVICE_ROLE_KEY={service_jwt}\nSUPABASE_PUBLISHABLE_KEY=sb_publishable_demo\nSUPABASE_SECRET_KEY=sb_secret_demo_admin\nSUPACLOUD_INTERNAL_GOTRUE_PORT={gotrue_port}\nREAD_REPLICA_PORTS={replica_port}\n"
        ),
    )
    .unwrap();
    {
        let mut snap = state.snapshots.current().as_ref().clone();
        snap.generation += 1;
        snap.tenants.get_mut(PROJECT).unwrap().postrust_port = primary_port;
        SnapshotFileStore::new(tmp.path())
            .publish_signed(&mut snap, SNAPSHOT_KEY)
            .unwrap();
        state.snapshots.reload_from_disk().unwrap();
    }

    // Write .project-release.json with canonical members layout + background_routes + verify_jwt=false + version="42"
    let fn_dir = tmp.path().join("functions").join(PROJECT);
    std::fs::create_dir_all(&fn_dir).unwrap();
    std::fs::write(
        fn_dir.join(".project-release.json"),
        json!({
            "schema": "supacloud.project-function-release.v1",
            "project_ref": PROJECT,
            "members": {
                "worker": {
                    "config": {
                        "verify_jwt": false,
                        "version": "42",
                        "background_routes": ["/jobs/*"]
                    },
                    "authority": { "target_state": "active" }
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    let gw = serve_test_router(build_data_gateway_router(state)).await;
    let client = reqwest::Client::new();

    // 1. Dynamic background_routes from .project-release.json + Idempotency-Key deduplication
    let bg1 = client
        .post(format!("{gw}/functions/v1/worker/jobs/nightly?dry=1"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("idempotency-key", "idem-nightly-1")
        .header("x-supacloud-correlation-id", "corr-99")
        .header("x-supacloud-task-metadata", r#"{"source":"cron"}"#)
        .body(r#"{"batch":1}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(bg1.status(), StatusCode::ACCEPTED);
    let task_hdr_1 = bg1.headers()["x-supacloud-task-id"]
        .to_str()
        .unwrap()
        .to_owned();
    let bg1_json: Value = bg1.json().await.unwrap();
    assert_eq!(bg1_json["task_id"], task_hdr_1);
    assert_eq!(bg1_json["function_version"], "42");

    let bg2 = client
        .post(format!("{gw}/functions/v1/worker/jobs/nightly?dry=1"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("idempotency-key", "idem-nightly-1")
        .body(r#"{"batch":1}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(bg2.status(), StatusCode::ACCEPTED);
    let bg2_json: Value = bg2.json().await.unwrap();
    assert_eq!(bg2_json["task_id"], task_hdr_1);
    assert_eq!(mem_queue.len(), 1);
    let queued_env: Value = serde_json::from_str(&mem_queue.entries()[0].1).unwrap();
    assert_eq!(queued_env["function_version"], "42");
    assert_eq!(queued_env["correlation_id"], "corr-99");
    assert_eq!(queued_env["metadata"]["source"], "cron");
    assert_eq!(queued_env["auth"]["apikey_kind"], "publishable");

    // Bad metadata -> 400; >256 KiB payload -> 413
    let bad_meta = client
        .post(format!("{gw}/functions/v1/worker/jobs/nightly"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("x-supacloud-task-metadata", "not-json")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_meta.status(), StatusCode::BAD_REQUEST);

    let too_big = client
        .post(format!("{gw}/functions/v1/worker/jobs/nightly"))
        .header("x-supacloud-project-ref", PROJECT)
        .body(vec![b'a'; 260 * 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(too_big.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // 2. Tenant GoTrue port routing + opaque key translation on /auth/v1/user
    let auth_user: Value = client
        .get(format!("{gw}/auth/v1/user"))
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(auth_user["gotrue"], "tenant-local");
    assert_eq!(auth_user["project"], PROJECT);
    assert_eq!(auth_user["apikey"], anon_jwt);

    // 3. Read replica routing -> 503 primary fallback -> write stickiness + Link header rewrite
    let read_rep = client
        .get(format!("{gw}/rest/v1/orders"))
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(read_rep.status(), StatusCode::OK);
    assert_eq!(read_rep.headers()["x-supacloud-db-route"], "replica");
    assert!(read_rep.headers().contains_key("x-supabase-api-version"));
    assert_eq!(read_rep.json::<Value>().await.unwrap()["source"], "replica");

    replica_healthy.store(false, Ordering::SeqCst);
    let read_fb = client
        .get(format!("{gw}/rest/v1/orders"))
        .header("apikey", "sb_publishable_demo")
        .header("x-forwarded-host", "proj.api.local.invalid")
        .header("x-forwarded-proto", "https")
        .send()
        .await
        .unwrap();
    assert_eq!(read_fb.status(), StatusCode::OK);
    assert_eq!(
        read_fb.headers()["x-supacloud-db-route"],
        "primary; reason=replica_fallback"
    );
    let expected_link = format!(
        "<{}://proj.api.local.invalid/rest/v1/orders?offset=10>; rel=\"next\"",
        "https"
    );
    assert_eq!(read_fb.headers()["link"], expected_link.as_str());

    replica_healthy.store(true, Ordering::SeqCst);
    let write_res = client
        .post(format!("{gw}/rest/v1/orders"))
        .header("apikey", "sb_publishable_demo")
        .body(r#"{"id":1}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(write_res.status(), StatusCode::OK);
    assert_eq!(write_res.headers()["x-supacloud-db-route"], "primary");

    // Immediate GET within 5s write-stickiness window stays on primary
    let sticky_read = client
        .get(format!("{gw}/rest/v1/orders"))
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(sticky_read.headers()["x-supacloud-db-route"], "primary");
}
