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
