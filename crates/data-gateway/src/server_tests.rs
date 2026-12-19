use super::*;
use crate::capability::{mint_pgredis_capability, mint_platform_capability};
use crate::locks::InMemoryLockStore;
use crate::pgredis::{PgredisConfig, TenantL1Options};
use std::collections::BTreeMap;
use supacloud_contracts::{
    hash_opaque_api_key, DataPlaneSnapshot, OpaqueKeyDigestEntry, TenantDataPlaneProjection,
    TenantServingStatus,
};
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

const TEST_PGREDIS_SECRET: &str = "pgredis-test-signing-secret-32-chars!!";
const TEST_CAPABILITY_SECRET: &str = "platform-capability-secret-32-chars!!";

fn test_gateway_state(tmp: &TempDir, storage_upstream_url: String) -> Arc<DataGatewayState> {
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
    Arc::new(DataGatewayState {
        snapshots: Arc::new(SnapshotRegistry::new(store, key, snap)),
        queue: Arc::new(NoopQueue),
        telemetry: Arc::new(TelemetryHub::new(64)),
        dev_sessions: Arc::new(DevSessionRegistry::default()),
        pgredis,
        locks,
        worker_supervisor_url: closed_loopback,
        storage_upstream_url,
        storage_cfg: crate::storage_plane::StorageDataPlaneConfig {
            storage_type: "s3".to_owned(),
            mount_point: tmp.path().join("storage"),
            s3_endpoint: "http://127.0.0.1:9".to_owned(),
            compat_bind_port: None,
            compat_bind_host: "127.0.0.1".to_owned(),
        },
        jwt_secret_fallback: None,
        internal_token: Some(TEST_PGREDIS_SECRET.to_owned()),
        platform_capability_secret: Some(TEST_CAPABILITY_SECRET.to_owned()),
        http: reqwest::Client::new(),
    })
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
