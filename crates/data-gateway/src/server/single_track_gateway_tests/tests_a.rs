use super::*;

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

#[tokio::test]
async fn ferriskey_multi_realm_oidc_jwks_and_realm_admin_routing_work_without_gotrue_port() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use p256::{elliptic_curve::sec1::ToSec1Point, pkcs8::EncodePrivateKey};

    let secret = p256::SecretKey::from_slice(&[11; 32]).unwrap();
    let public = secret.public_key().to_sec1_point(false);
    let x = URL_SAFE_NO_PAD.encode(public.x().unwrap());
    let y = URL_SAFE_NO_PAD.encode(public.y().unwrap());
    let d = URL_SAFE_NO_PAD.encode(secret.to_bytes());
    let der = secret.to_pkcs8_der().unwrap();
    let jwk = json!({"kty":"EC","crv":"P-256","alg":"ES256","kid":"fk-realm-1","x":x,"y":y});
    let mut signer = jwk.clone();
    signer["d"] = json!(d);

    let mock_fk = serve_test_router(
        Router::new()
            .route(
                "/realms/{realm}/users",
                get(
                    |Path(realm): Path<String>, headers: HeaderMap| async move {
                        Json(json!({
                            "engine": "ferriskey",
                            "realm": realm,
                            "auth": headers["authorization"].to_str().unwrap(),
                        }))
                    },
                ),
            )
            .route(
                "/realms/{realm}/protocol/openid-connect/token",
                post(|Path(realm): Path<String>| async move {
                    Json(json!({
                        "realm": realm,
                        "token_type": "Bearer",
                        "access_token": "fk-issued-token",
                    }))
                }),
            ),
    )
    .await;

    let tmp = TempDir::new().unwrap();
    let state = test_gateway_state(&tmp, String::new());
    let env = format!(
        r#"SUPACLOUD_AUTH_ENGINE=ferriskey
SUPACLOUD_AUTH_RUNTIME_MODE=ferriskey
SUPACLOUD_AUTH_AUTHORITY_REF={PROJECT}
SUPACLOUD_FERRISKEY_URL={mock_fk}
SUPACLOUD_FERRISKEY_REALM={PROJECT}
SUPACLOUD_LEGACY_API_KEYS_ENABLED=false
SUPABASE_PUBLISHABLE_KEY=sb_publishable_fk
SUPABASE_SECRET_KEY=sb_secret_fk
JWT_KEYS='[{signer}]'
JWT_JWKS='{{"keys":[{jwk}]}}'
"#
    );
    apply_tenant_env(&tmp, &state, &env).await;
    let tenant = state.snapshots.resolve_active_tenant(PROJECT).unwrap();

    let mut header = jsonwebtoken::Header::new(jsonwebtoken::Algorithm::ES256);
    header.kid = Some("fk-realm-1".to_owned());
    let exp = current_epoch_ms() / 1000 + 600;
    let user_oidc_jwt = jsonwebtoken::encode(
        &header,
        &json!({
            "iss": format!("{mock_fk}/realms/{PROJECT}"),
            "sub": "00000000-0000-4000-8000-000000000088",
            "aud": format!("{PROJECT}-web"),
            "exp": exp,
        }),
        &jsonwebtoken::EncodingKey::from_ec_der(der.as_bytes()),
    )
    .unwrap();
    assert_eq!(
        crate::gateway::authenticate_credential(&tenant, &user_oidc_jwt, None, current_epoch_ms())
            .unwrap(),
        supacloud_contracts::ApiPrincipalRole::Authenticated
    );

    let cross_realm_jwt = jsonwebtoken::encode(
        &header,
        &json!({
            "iss": format!("{mock_fk}/realms/other_project_realm"),
            "sub": "00000000-0000-4000-8000-000000000088",
            "exp": exp,
        }),
        &jsonwebtoken::EncodingKey::from_ec_der(der.as_bytes()),
    )
    .unwrap();
    assert!(crate::gateway::authenticate_credential(
        &tenant,
        &cross_realm_jwt,
        None,
        current_epoch_ms()
    )
    .is_err());

    let gw = serve_test_router(build_data_gateway_router(state)).await;
    let client = reqwest::Client::new();

    let admin_res: Value = client
        .get(format!("{gw}/auth/v1/admin/users"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_secret_fk")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(admin_res["engine"], "ferriskey");
    assert_eq!(admin_res["realm"], PROJECT);

    let tok_res: Value = client
        .post(format!("{gw}/auth/v1/token"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_fk")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tok_res["realm"], PROJECT);
    assert_eq!(tok_res["access_token"], "fk-issued-token");
}
