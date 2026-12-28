use super::*;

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
                "project": headers.get("x-supacloud-project-ref").and_then(|v| v.to_str().ok()).unwrap_or(""),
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

#[tokio::test]
async fn security_regression_s3_sigv4_fail_closed_db_dev_sessions_tail_and_signed_transform() {
    let tmp = TempDir::new().unwrap();
    let mut state = test_gateway_state(&tmp, String::new());
    {
        let st = Arc::get_mut(&mut state).unwrap();
        st.storage_upstream_url.clear();
        st.storage_cfg.storage_type = "file".to_owned();
        st.storage_cfg.mount_point = tmp.path().join("native-storage");
    }
    let gw = serve_test_router(build_data_gateway_router(state.clone())).await;
    let client = reqwest::Client::new();

    // 1. C1: Forged AWS4-HMAC-SHA256 prefix without valid signature is rejected with 403
    let forged_s3 = client
        .put(format!(
            "{gw}/v1/storage/{PROJECT}/s3/object/avatars/pwn.txt"
        ))
        .header(
            "authorization",
            "AWS4-HMAC-SHA256 Credential=FAKE/20261223/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=0000000000000000000000000000000000000000000000000000000000000000",
        )
        .body("forged")
        .send()
        .await
        .unwrap();
    assert_eq!(forged_s3.status(), StatusCode::FORBIDDEN);

    // 2. C4: Unauthenticated /tail and /dev-sessions and /internal/snapshot/reload are rejected with 401
    let unauth_tail = client
        .get(format!("{gw}/v1/projects/{PROJECT}/tail"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_tail.status(), StatusCode::UNAUTHORIZED);

    let unauth_dev = client
        .post(format!("{gw}/v1/projects/{PROJECT}/dev-sessions"))
        .json(&json!({
            "environment_id": "dev",
            "upstream_origin": format!("{}://127.0.0.1:54321", "http"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_dev.status(), StatusCode::UNAUTHORIZED);

    // Authenticated with service_role key, loopback SSRF upstream_origin is rejected with 400
    let ssrf_dev = client
        .post(format!("{gw}/v1/projects/{PROJECT}/dev-sessions"))
        .header("apikey", "sb_secret_demo_admin")
        .json(&json!({
            "environment_id": "dev",
            "upstream_origin": format!("{}://127.0.0.1:54321", "http"),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ssrf_dev.status(), StatusCode::BAD_REQUEST);

    // 3. H7: Signed transform URL rejects parameter tampering and raw /object/sign replay
    let upload_ok = client
        .post(format!("{gw}/storage/v1/object/avatars/pic.png"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_secret_demo_admin")
        .header("content-type", "image/png")
        .body("png-placeholder")
        .send()
        .await
        .unwrap();
    assert_eq!(upload_ok.status(), StatusCode::OK);

    let signed_tr: Value = client
        .post(format!("{gw}/storage/v1/object/sign/avatars/pic.png"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_secret_demo_admin")
        .json(&json!({
            "expiresIn": 120,
            "transform": { "width": 100, "quality": 80 }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tr_rel = signed_tr["signedURL"].as_str().unwrap();
    let tampered_rel = tr_rel.replace("width=100", "width=9999");
    let tampered_resp = client
        .get(format!("{gw}/storage/v1{tampered_rel}"))
        .header("x-supacloud-project-ref", PROJECT)
        .send()
        .await
        .unwrap();
    assert_eq!(tampered_resp.status(), StatusCode::UNAUTHORIZED);

    let qs_only = tr_rel.split_once('?').unwrap().1;
    let tok_only: String = url::form_urlencoded::parse(qs_only.as_bytes())
        .find(|(k, _)| k == "token")
        .map(|(_, v)| v.into_owned())
        .unwrap();
    let raw_replay = client
        .get(format!(
            "{gw}/storage/v1/object/sign/avatars/pic.png?token={tok_only}"
        ))
        .header("x-supacloud-project-ref", PROJECT)
        .send()
        .await
        .unwrap();
    assert_eq!(raw_replay.status(), StatusCode::UNAUTHORIZED);

    // 4. H8: GeoIP MMDB path traversal is rejected with 400
    let geoip_traversal = client
        .post(format!("{gw}/internal/v1/geoip/mmdb-lookup"))
        .header("x-supacloud-internal-auth", TEST_PGREDIS_SECRET)
        .json(&json!({
            "mmdb_path": "../../etc/passwd",
            "ip": "8.8.8.8"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(geoip_traversal.status(), StatusCode::BAD_REQUEST);

    // 5. C3: Production non-DBless mode OR broken tenant DATABASE_URL fails closed with 503
    let tmp_prod = TempDir::new().unwrap();
    let mut prod_state = test_gateway_state(&tmp_prod, String::new());
    {
        let mut_state = Arc::get_mut(&mut prod_state).unwrap();
        mut_state.storage_upstream_url.clear();
        mut_state.storage_cfg.allow_dbless_test_mode = false;
    }
    let prod_gw = serve_test_router(build_data_gateway_router(prod_state)).await;
    let fail_closed = client
        .post(format!("{prod_gw}/storage/v1/object/avatars/blocked.txt"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_secret_demo_admin")
        .body("must-not-write")
        .send()
        .await
        .unwrap();
    assert_eq!(fail_closed.status(), StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn legacy_supa_prefix_fallback_and_shared_s3_bucket_cross_tenant_isolation_work() {
    use dashmap::DashMap;

    // Part A: Retired `supa-<ref>` filesystem prefix is ignored; only `supacloud-<ref>` is served
    let tmp_fs = TempDir::new().unwrap();
    let mount = tmp_fs.path().join("fs-storage");
    let legacy_dir = mount.join(format!("supa-{PROJECT}/avatars/legacy"));
    std::fs::create_dir_all(&legacy_dir).unwrap();
    std::fs::write(legacy_dir.join("old-avatar.txt"), b"from-legacy-supa").unwrap();

    let mut fs_state = test_gateway_state(&tmp_fs, String::new());
    {
        let st = Arc::get_mut(&mut fs_state).unwrap();
        st.storage_cfg.storage_type = "local".to_owned();
        st.storage_cfg.mount_point = mount.clone();
    }
    let fs_gw = serve_test_router(build_data_gateway_router(fs_state)).await;
    let client = reqwest::Client::new();

    let legacy_dl = client
        .get(format!(
            "{fs_gw}/storage/v1/object/avatars/legacy/old-avatar.txt"
        ))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(legacy_dl.status(), StatusCode::NOT_FOUND);

    // and (2) JuiceFS S3 Gateway per-tenant `supacloud-<ref>` bucket creation without `supa-<ref>` fallback.
    let s3_buckets: Arc<DashMap<String, ()>> = Arc::new(DashMap::new());
    let s3_objects: Arc<DashMap<String, axum::body::Bytes>> = Arc::new(DashMap::new());
    s3_buckets.insert("aorist".to_owned(), ());
    s3_buckets.insert(format!("supa-{PROJECT}"), ());
    s3_objects.insert(
        format!("supa-{PROJECT}/avatars/pre-upgrade.txt"),
        axum::body::Bytes::from_static(b"juicefs-legacy-s3-object"),
    );

    let b_map = Arc::clone(&s3_buckets);
    let o_map = Arc::clone(&s3_objects);
    let mock_s3 = Router::new().route(
        "/{*s3_path}",
        any(
            move |method: Method, headers: HeaderMap, Path(s3_path): Path<String>, body: Body| {
                let b_map = Arc::clone(&b_map);
                let o_map = Arc::clone(&o_map);
                async move {
                    let trimmed = s3_path.trim_matches('/').to_owned();
                    if !trimmed.contains('/') {
                        if method == Method::PUT {
                            b_map.insert(trimmed, ());
                            return StatusCode::OK.into_response();
                        }
                        return if b_map.contains_key(&trimmed) {
                            StatusCode::OK.into_response()
                        } else {
                            StatusCode::NOT_FOUND.into_response()
                        };
                    }
                    let (bkt, _) = trimmed.split_once('/').unwrap();
                    if !b_map.contains_key(bkt) {
                        return StatusCode::NOT_FOUND.into_response();
                    }
                    match method {
                        Method::PUT => {
                            if let Some(copy_src) = headers
                                .get("x-amz-copy-source")
                                .and_then(|v| v.to_str().ok())
                            {
                                let clean_src = copy_src.trim_start_matches('/');
                                if let Some(existing) = o_map.get(clean_src).map(|v| v.clone()) {
                                    o_map.insert(trimmed, existing);
                                    return (
                                    StatusCode::OK,
                                    "<CopyObjectResult><ETag>\"copied\"</ETag></CopyObjectResult>",
                                )
                                    .into_response();
                                }
                                return StatusCode::NOT_FOUND.into_response();
                            }
                            let bytes = axum::body::to_bytes(body, 16 * 1024 * 1024).await.unwrap();
                            o_map.insert(trimmed, bytes);
                            (
                                StatusCode::OK,
                                [(axum::http::header::ETAG, "\"mock-etag\"")],
                                "",
                            )
                                .into_response()
                        }
                        Method::HEAD => {
                            if let Some(bytes) = o_map.get(&trimmed) {
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header(
                                        axum::http::header::CONTENT_LENGTH,
                                        bytes.len().to_string(),
                                    )
                                    .header(axum::http::header::ETAG, "\"mock-etag\"")
                                    .header(
                                        axum::http::header::LAST_MODIFIED,
                                        "Wed, 23 Dec 2026 00:00:00 GMT",
                                    )
                                    .body(Body::empty())
                                    .unwrap()
                            } else {
                                StatusCode::NOT_FOUND.into_response()
                            }
                        }
                        Method::GET => {
                            if let Some(bytes) = o_map.get(&trimmed).map(|v| v.clone()) {
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header(
                                        axum::http::header::CONTENT_LENGTH,
                                        bytes.len().to_string(),
                                    )
                                    .header(axum::http::header::ETAG, "\"mock-etag\"")
                                    .header(
                                        axum::http::header::LAST_MODIFIED,
                                        "Wed, 23 Dec 2026 00:00:00 GMT",
                                    )
                                    .body(Body::from(bytes))
                                    .unwrap()
                            } else {
                                StatusCode::NOT_FOUND.into_response()
                            }
                        }
                        Method::DELETE => {
                            o_map.remove(&trimmed);
                            StatusCode::NO_CONTENT.into_response()
                        }
                        _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
                    }
                }
            },
        ),
    );
    let mock_s3_url = serve_test_router(mock_s3).await;

    // 1) Shared external S3 bucket (`aorist`) with two active tenants
    let tenant_b = "otherproject12345678";
    let tmp_shared = TempDir::new().unwrap();
    let mut shared_state = test_gateway_state(&tmp_shared, String::new());
    {
        let mut snap = shared_state.snapshots.current().as_ref().clone();
        let mut proj_b = snap.tenants.get(PROJECT).unwrap().clone();
        proj_b.project_ref = tenant_b.to_owned();
        snap.tenants.insert(tenant_b.to_owned(), proj_b);
        snap.generation += 1;
        SnapshotFileStore::new(tmp_shared.path())
            .publish_signed(&mut snap, SNAPSHOT_KEY)
            .unwrap();
        shared_state.snapshots.reload_from_disk().unwrap();

        let st = Arc::get_mut(&mut shared_state).unwrap();
        st.storage_cfg.storage_type = "external".to_owned();
        st.storage_cfg.s3_endpoint = mock_s3_url.clone();
        st.storage_cfg.s3_bucket = Some("aorist".to_owned());
    }
    let shared_gw = serve_test_router(build_data_gateway_router(shared_state)).await;

    let up_a = client
        .post(format!(
            "{shared_gw}/storage/v1/object/avatars/shared-name.txt"
        ))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .body("tenant-A-payload")
        .send()
        .await
        .unwrap();
    assert_eq!(up_a.status(), StatusCode::OK);

    let up_b = client
        .post(format!(
            "{shared_gw}/storage/v1/object/avatars/shared-name.txt"
        ))
        .header("x-supacloud-project-ref", tenant_b)
        .header("apikey", "sb_publishable_demo")
        .body("tenant-B-payload")
        .send()
        .await
        .unwrap();
    assert_eq!(up_b.status(), StatusCode::OK);

    assert!(s3_objects.contains_key(&format!("aorist/{PROJECT}/avatars/shared-name.txt")));
    assert!(s3_objects.contains_key(&format!("aorist/{tenant_b}/avatars/shared-name.txt")));

    let get_a = client
        .get(format!(
            "{shared_gw}/storage/v1/object/avatars/shared-name.txt"
        ))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(get_a.text().await.unwrap(), "tenant-A-payload");

    let get_b = client
        .get(format!(
            "{shared_gw}/storage/v1/object/avatars/shared-name.txt"
        ))
        .header("x-supacloud-project-ref", tenant_b)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(get_b.text().await.unwrap(), "tenant-B-payload");

    // 2) JuiceFS S3 Gateway per-tenant mode (`storage_type = "juicefs"`, `s3_bucket = None`)
    let tmp_jfs = TempDir::new().unwrap();
    let mut jfs_state = test_gateway_state(&tmp_jfs, String::new());
    {
        let st = Arc::get_mut(&mut jfs_state).unwrap();
        st.storage_cfg.storage_type = "juicefs".to_owned();
        st.storage_cfg.s3_endpoint = mock_s3_url;
        st.storage_cfg.s3_bucket = None;
    }
    let jfs_gw = serve_test_router(build_data_gateway_router(jfs_state)).await;

    let jfs_legacy = client
        .get(format!(
            "{jfs_gw}/storage/v1/object/avatars/pre-upgrade.txt"
        ))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(jfs_legacy.status(), StatusCode::NOT_FOUND);

    let jfs_new = client
        .post(format!(
            "{jfs_gw}/storage/v1/object/avatars/post-upgrade.txt"
        ))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .body("juicefs-new-s3-object")
        .send()
        .await
        .unwrap();
    assert_eq!(jfs_new.status(), StatusCode::OK);
    assert!(s3_buckets.contains_key(&format!("supacloud-{PROJECT}")));
    assert!(s3_objects.contains_key(&format!("supacloud-{PROJECT}/avatars/post-upgrade.txt")));
}

#[tokio::test]
async fn tus_resumable_upload_persists_across_gateway_restart_and_streams_chunks_with_overflow_rollback(
) {
    let tmp = TempDir::new().unwrap();
    let mount = tmp.path().join("native-storage");
    let durable_spool = tmp.path().join("durable-tus-spool");

    // Instance 1: Create TUS session and stream first chunk
    let mut state1 = test_gateway_state(&tmp, String::new());
    {
        let st = Arc::get_mut(&mut state1).unwrap();
        st.storage_cfg.storage_type = "file".to_owned();
        st.storage_cfg.mount_point = mount.clone();
        Arc::get_mut(&mut st.storage_compat).unwrap().tus_spool_dir = durable_spool.clone();
    }
    let gw1 = serve_test_router(build_data_gateway_router(state1)).await;
    let client = reqwest::Client::new();

    let created = client
        .post(format!("{gw1}/storage/v1/upload/resumable"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("upload-length", "11")
        .header(
            "upload-metadata",
            "bucketName YXZhdGFycw==,objectName cmVzdW1lZC9oZWxsby50eHQ=,contentType dGV4dC9wbGFpbg==",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(created.status(), StatusCode::CREATED);
    let tus_loc = created.headers()["location"].to_str().unwrap().to_owned();
    let upload_id = tus_loc.rsplit('/').next().unwrap().to_owned();
    let part_path = durable_spool.join(format!("{upload_id}.part"));
    let meta_path = durable_spool.join(format!("{upload_id}.meta.json"));
    assert!(part_path.exists());
    assert!(meta_path.exists());

    // Stream chunk 1 ("hello ", 6 bytes) as multi-frame chunked HTTP stream (no Content-Length)
    let stream_chunk_1 = futures_util::stream::iter(vec![
        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"hel")),
        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"lo ")),
    ]);
    let patch1 = client
        .patch(format!("{gw1}{tus_loc}"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("upload-offset", "0")
        .body(reqwest::Body::wrap_stream(stream_chunk_1))
        .send()
        .await
        .unwrap();
    assert_eq!(patch1.status(), StatusCode::NO_CONTENT);
    assert_eq!(patch1.headers()["upload-offset"], "6");
    assert_eq!(std::fs::metadata(&part_path).unwrap().len(), 6);

    // Mid-stream overflow without Content-Length header: first 3 bytes fit (6+3=9<=11),
    // second 5 bytes overflow (6+8=14>11). Must reject with 413 and roll back .part to 6 bytes!
    let overflow_stream = futures_util::stream::iter(vec![
        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"wor")),
        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"ld!!!")),
    ]);
    let overflow_resp = client
        .patch(format!("{gw1}{tus_loc}"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("upload-offset", "6")
        .body(reqwest::Body::wrap_stream(overflow_stream))
        .send()
        .await
        .unwrap();
    assert_eq!(overflow_resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(
        std::fs::metadata(&part_path).unwrap().len(),
        6,
        "partial bytes from overflowing stream must roll back cleanly to prior offset"
    );

    // Instance 2: Simulate supacloud-data-gateway restart with empty in-memory DashMap
    let mut state2 = test_gateway_state(&tmp, String::new());
    {
        let st = Arc::get_mut(&mut state2).unwrap();
        st.storage_cfg.storage_type = "file".to_owned();
        st.storage_cfg.mount_point = mount.clone();
        Arc::get_mut(&mut st.storage_compat).unwrap().tus_spool_dir = durable_spool.clone();
        assert!(st.storage_compat.tus_uploads.is_empty());
        let hydrated = st
            .storage_compat
            .hydrate_persisted_uploads_sync(false, current_epoch_ms() / 1000);
        assert_eq!(hydrated, 1);
    }
    let gw2 = serve_test_router(build_data_gateway_router(state2)).await;

    let head_after_restart = client
        .head(format!("{gw2}{tus_loc}"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(head_after_restart.status(), StatusCode::OK);
    assert_eq!(head_after_restart.headers()["upload-offset"], "6");
    assert_eq!(head_after_restart.headers()["upload-length"], "11");

    // Stream remaining 5 bytes ("world") on restarted Instance 2 to finalize object
    let stream_chunk_2 = futures_util::stream::iter(vec![
        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"wo")),
        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"rld")),
    ]);
    let patch2 = client
        .patch(format!("{gw2}{tus_loc}"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("upload-offset", "6")
        .body(reqwest::Body::wrap_stream(stream_chunk_2))
        .send()
        .await
        .unwrap();
    assert_eq!(patch2.status(), StatusCode::NO_CONTENT);
    assert_eq!(patch2.headers()["upload-offset"], "11");
    assert!(!part_path.exists(), "completed TUS .part must be removed");
    assert!(
        !meta_path.exists(),
        "completed TUS .meta.json must be removed"
    );

    let downloaded = client
        .get(format!("{gw2}/storage/v1/object/avatars/resumed/hello.txt"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(downloaded.status(), StatusCode::OK);
    assert_eq!(downloaded.text().await.unwrap(), "hello world");
}

#[tokio::test]
async fn storage_auth_verifies_hs256_user_jwt_with_tenant_env_secret() {
    let tmp = TempDir::new().unwrap();
    let state = test_gateway_state(&tmp, String::new());
    let tenant_secret = b"tenant-hs256-signing-secret-for-tests!!";
    std::fs::write(
        tmp.path().join(format!("{PROJECT}.env")),
        format!("JWT_SECRET={}\n", String::from_utf8_lossy(tenant_secret)),
    )
    .unwrap();
    let tenant = state.snapshots.resolve_active_tenant(PROJECT).unwrap();
    let now = current_epoch_ms() / 1000;
    let token_for = |secret: &[u8]| {
        jsonwebtoken::encode(
            &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256),
            &json!({
                "aud": "authenticated",
                "role": "authenticated",
                "sub": "00000000-0000-4000-8000-000000000001",
                "exp": now + 600,
            }),
            &jsonwebtoken::EncodingKey::from_secret(secret).unwrap(),
        )
        .unwrap()
    };
    let headers_with = |token: &str| {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            "apikey",
            axum::http::HeaderValue::from_static("sb_publishable_demo"),
        );
        headers.insert(
            axum::http::header::AUTHORIZATION,
            axum::http::HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        headers
    };
    let role =
        crate::server::storage_principal(&state, &tenant, &headers_with(&token_for(tenant_secret)))
            .expect("tenant env HS256 user JWT should authenticate");
    assert_eq!(role, ApiPrincipalRole::Authenticated);

    let wrong = headers_with(&token_for(b"another-tenant-hs256-secret-for-tests!!"));
    assert!(matches!(
        crate::server::storage_principal(&state, &tenant, &wrong),
        Err(crate::gateway::DataGatewayError::Unauthorized(_))
    ));
}

#[tokio::test]
async fn sdk_proxy_auth_v1_converges_case_insensitive_admin_es256_fallback_shared_guard_and_client_ip(
) {
    let tmp = TempDir::new().unwrap();
    let x = "MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4";
    let y = "4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM";
    let d = "870MB6gfuTJ4HtUnUvYMyJpr5eUZNP4Bk43bVdj3eAE";
    let jwt_keys = serde_json::to_string(&vec![json!({
        "kty": "EC",
        "crv": "P-256",
        "alg": "ES256",
        "use": "sig",
        "key_ops": ["sign"],
        "kid": "dg-ec-1",
        "x": x,
        "y": y,
        "d": d,
    })])
    .unwrap();

    let gotrue_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gotrue_port = gotrue_listener.local_addr().unwrap().port();
    let gotrue_app = Router::new()
        .route(
            "/admin/users",
            get(|headers: HeaderMap| async move {
                Json(json!({
                    "surface": "admin_users",
                    "auth": headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or(""),
                    "xff": headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()).unwrap_or(""),
                }))
            }),
        )
        .route(
            "/settings",
            get(|headers: HeaderMap| async move {
                Json(json!({
                    "surface": "settings",
                    "apikey": headers.get("apikey").and_then(|v| v.to_str().ok()).unwrap_or(""),
                    "auth": headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or(""),
                    "xff": headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()).unwrap_or(""),
                    "real_ip": headers.get("x-real-ip").and_then(|v| v.to_str().ok()).unwrap_or(""),
                    "proto": headers.get("x-forwarded-proto").and_then(|v| v.to_str().ok()).unwrap_or(""),
                }))
            }),
        );
    let gotrue_handle = tokio::spawn(async move {
        let _ = axum::serve(gotrue_listener, gotrue_app).await;
    });

    // Legacy HS256 keys are retired and omitted; only asymmetric ES256 JWT_KEYS is present.
    std::fs::write(
        tmp.path().join(format!("{PROJECT}.env")),
        format!(
            "SUPACLOUD_AUTH_RUNTIME_MODE=local\nSUPACLOUD_AUTH_AUTHORITY_REF={PROJECT}\nSUPACLOUD_LEGACY_API_KEYS_ENABLED=false\nSUPABASE_PUBLISHABLE_KEY=sb_publishable_demo\nSUPABASE_SECRET_KEY=sb_secret_demo_admin\nSUPACLOUD_INTERNAL_GOTRUE_PORT={gotrue_port}\nJWT_KEYS='{jwt_keys}'\n"
        ),
    )
    .unwrap();

    let state = test_gateway_state(&tmp, String::new());
    let gw = serve_test_router(build_data_gateway_router(state.clone())).await;
    let client = reqwest::Client::new();

    // 1. Mixed-case `/auth/v1/Admin/users` cannot bypass AuthAdmin with a publishable key
    let bypass_attempt = client
        .get(format!("{gw}/auth/v1/Admin/users"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(bypass_attempt.status(), StatusCode::UNAUTHORIZED);

    // Valid secret key on `/auth/v1/Admin/users` normalizes to `/admin/users` and exchanges ES256 service_role
    let admin_ok: Value = client
        .get(format!("{gw}/auth/v1/Admin/users"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_secret_demo_admin")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(admin_ok["surface"], "admin_users");
    let admin_jwt = admin_ok["auth"]
        .as_str()
        .unwrap()
        .strip_prefix("Bearer ")
        .expect("ES256 admin bearer");
    let decoded_admin = jsonwebtoken::decode::<Value>(
        admin_jwt,
        &jsonwebtoken::DecodingKey::from_ec_components(x, y).unwrap(),
        &jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::ES256),
    )
    .unwrap();
    assert_eq!(decoded_admin.claims["role"], "service_role");
    assert_eq!(decoded_admin.claims["ref"], PROJECT);

    // 2. Non-admin `/auth/v1/settings` with retired legacy keys falls back to ES256 `anon` token
    let settings_ok: Value = client
        .get(format!("{gw}/auth/v1/settings"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let anon_jwt = settings_ok["apikey"].as_str().expect("minted ES256 anon");
    let decoded_anon = jsonwebtoken::decode::<Value>(
        anon_jwt,
        &jsonwebtoken::DecodingKey::from_ec_components(x, y).unwrap(),
        &jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::ES256),
    )
    .unwrap();
    assert_eq!(decoded_anon.claims["role"], "anon");
    assert_eq!(decoded_anon.claims["ref"], PROJECT);

    // 3. Unregistered/forged HS256 role JWT (`role: "service_role"`) is rejected with 401
    let forged_role_jwt = legacy_key("service_role", current_epoch_ms() / 1000 + 600);
    let forged_resp = client
        .get(format!("{gw}/auth/v1/settings"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("authorization", format!("Bearer {forged_role_jwt}"))
        .send()
        .await
        .unwrap();
    assert_eq!(forged_resp.status(), StatusCode::UNAUTHORIZED);

    // 4. Trusted loopback proxy forwards client IP/proto while untrusted remote peer cannot spoof XFF
    let mut trusted_req = axum::http::Request::builder()
        .method(Method::GET)
        .uri("/auth/v1/settings")
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("x-forwarded-for", "203.0.113.55, 127.0.0.1")
        .header("x-forwarded-proto", "https")
        .body(Body::empty())
        .unwrap();
    trusted_req
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(
            "127.0.0.1:52000".parse::<std::net::SocketAddr>().unwrap(),
        ));
    let trusted_res =
        crate::sdk_proxy::proxy_auth_root(axum::extract::State(state.clone()), trusted_req).await;
    assert_eq!(trusted_res.status(), StatusCode::OK);
    let trusted_body: Value = serde_json::from_slice(
        &axum::body::to_bytes(trusted_res.into_body(), 64 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(trusted_body["xff"], "203.0.113.55");
    assert_eq!(trusted_body["real_ip"], "203.0.113.55");
    assert_eq!(trusted_body["proto"], "https");

    let mut untrusted_req = axum::http::Request::builder()
        .method(Method::GET)
        .uri("/auth/v1/settings")
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .header("x-forwarded-for", "203.0.113.55")
        .header("x-forwarded-proto", "https")
        .body(Body::empty())
        .unwrap();
    untrusted_req
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(
            "198.51.100.44:53000"
                .parse::<std::net::SocketAddr>()
                .unwrap(),
        ));
    let untrusted_res =
        crate::sdk_proxy::proxy_auth_root(axum::extract::State(state.clone()), untrusted_req).await;
    assert_eq!(untrusted_res.status(), StatusCode::OK);
    let untrusted_body: Value = serde_json::from_slice(
        &axum::body::to_bytes(untrusted_res.into_body(), 64 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(untrusted_body["xff"], "198.51.100.44");
    assert_eq!(untrusted_body["real_ip"], "198.51.100.44");
    assert_eq!(untrusted_body["proto"], "");

    // 5. Shared-mode marker (`{PROJECT}_gotrue.shared`) fails closed on non-admin `/auth/v1/*` with 403
    std::fs::write(tmp.path().join(format!("{PROJECT}_gotrue.shared")), b"1").unwrap();
    let shared_blocked = client
        .get(format!("{gw}/auth/v1/settings"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(shared_blocked.status(), StatusCode::FORBIDDEN);
    let shared_json: Value = shared_blocked.json().await.unwrap();
    assert_eq!(shared_json["code"], "SHARED_AUTH_BROKER_REQUIRED");
    std::fs::remove_file(tmp.path().join(format!("{PROJECT}_gotrue.shared"))).unwrap();

    // 6. Dual-end key rotation reload (`/internal/snapshot/reload`) accepts both new & grace-window
    //    publishable keys while immediately cutting over secret keys and honoring grace expiry.
    let grace_sha = hash_opaque_api_key("sb_publishable_demo");
    let future_exp = current_epoch_ms() + 120_000;
    std::fs::write(
        tmp.path().join(format!("{PROJECT}.env")),
        format!(
            "SUPACLOUD_AUTH_RUNTIME_MODE=local\nSUPACLOUD_AUTH_AUTHORITY_REF={PROJECT}\nSUPACLOUD_LEGACY_API_KEYS_ENABLED=false\nSUPABASE_PUBLISHABLE_KEY=sb_publishable_rotated_v2\nSUPABASE_SECRET_KEY=sb_secret_rotated_v2\nSUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256={grace_sha}\nSUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_EXPIRES_AT_MS={future_exp}\nSUPACLOUD_INTERNAL_GOTRUE_PORT={gotrue_port}\nJWT_KEYS='{jwt_keys}'\n"
        ),
    )
    .unwrap();
    let reload_res = client
        .post(format!("{gw}/internal/snapshot/reload"))
        .header(
            "x-supacloud-internal-auth",
            format!("Bearer {TEST_PGREDIS_SECRET}"),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(reload_res.status(), StatusCode::OK);

    // New publishable key works immediately
    let new_pub_ok = client
        .get(format!("{gw}/auth/v1/settings"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_rotated_v2")
        .send()
        .await
        .unwrap();
    assert_eq!(new_pub_ok.status(), StatusCode::OK);

    // Previous publishable key ALSO works during grace window
    let grace_pub_ok = client
        .get(format!("{gw}/auth/v1/settings"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(grace_pub_ok.status(), StatusCode::OK);

    // Old secret key is revoked immediately while rotated secret key succeeds
    let old_sec_denied = client
        .get(format!("{gw}/auth/v1/admin/users"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_secret_demo_admin")
        .send()
        .await
        .unwrap();
    assert_eq!(old_sec_denied.status(), StatusCode::UNAUTHORIZED);

    let new_sec_ok = client
        .get(format!("{gw}/auth/v1/admin/users"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_secret_rotated_v2")
        .send()
        .await
        .unwrap();
    assert_eq!(new_sec_ok.status(), StatusCode::OK);

    // Once the grace timestamp expires, the previous publishable key is rejected with 401
    let past_exp = current_epoch_ms().saturating_sub(1);
    std::fs::write(
        tmp.path().join(format!("{PROJECT}.env")),
        format!(
            "SUPACLOUD_AUTH_RUNTIME_MODE=local\nSUPACLOUD_AUTH_AUTHORITY_REF={PROJECT}\nSUPACLOUD_LEGACY_API_KEYS_ENABLED=false\nSUPABASE_PUBLISHABLE_KEY=sb_publishable_rotated_v2\nSUPABASE_SECRET_KEY=sb_secret_rotated_v2\nSUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256={grace_sha}\nSUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_EXPIRES_AT_MS={past_exp}\nSUPACLOUD_INTERNAL_GOTRUE_PORT={gotrue_port}\nJWT_KEYS='{jwt_keys}'\n"
        ),
    )
    .unwrap();
    let reload_expired = client
        .post(format!("{gw}/internal/snapshot/reload"))
        .header(
            "x-supacloud-internal-auth",
            format!("Bearer {TEST_PGREDIS_SECRET}"),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(reload_expired.status(), StatusCode::OK);

    let expired_pub_denied = client
        .get(format!("{gw}/auth/v1/settings"))
        .header("x-supacloud-project-ref", PROJECT)
        .header("apikey", "sb_publishable_demo")
        .send()
        .await
        .unwrap();
    assert_eq!(expired_pub_denied.status(), StatusCode::UNAUTHORIZED);

    gotrue_handle.abort();
}
