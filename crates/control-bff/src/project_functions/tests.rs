use super::config::*;
use super::lifecycle::*;
use super::release::*;
use super::*;

#[test]
fn config_projection_overlays_release_member_identity() {
    let state = FunctionState {
        config: json!({
            "verify_jwt": false,
            "bytecode": "off",
            "framework": "fetch",
            "background_routes": ["/"],
            "version": "138",
            "limits": {"timeout_ms": 300000}
        }),
        authority: Some(ActivationAuthority {
            schema: ACTIVATION_SCHEMA.to_owned(),
            activation_id: "c76048c0-55cd-41df-bdf9-a34dd3813924".to_owned(),
            activation_generation: 99,
            previous_activation_id: None,
            target_state: "active".to_owned(),
            artifact_sha256: Some("a".repeat(64)),
        }),
        absent: false,
    };
    let projection = function_config_projection(&state);
    assert_eq!(projection["active_version"], "138");
    assert_eq!(projection["version"], "138");
    assert_eq!(
        projection["activation_id"],
        "c76048c0-55cd-41df-bdf9-a34dd3813924"
    );
    assert_eq!(projection["background_routes"], json!(["/"]));
}

static FUNCTIONS_ROOT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn test_state() -> Arc<ControlBffState> {
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };
    let sessions = StudioSessionManager::new(
        Arc::new(InMemoryStudioSessionStore::new()),
        "admin",
        "test-password",
    );
    let auth = ControlPlaneAuthResolver::new(
        Some("master-secret-token".to_owned()),
        sessions,
        Arc::new(InMemoryProjectCatalogStore::default()),
    );
    Arc::new(
        ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef-enc-key",
            "edge-runtime",
            "http://127.0.0.1:8080",
            "http://127.0.0.1:9110",
        )
        .with_master_token(Some("master-secret-token".to_owned())),
    )
}

fn auth_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        "Bearer master-secret-token".parse().unwrap(),
    );
    headers
}

fn uri(path: &str) -> Uri {
    path.parse().unwrap()
}

#[tokio::test]
async fn publish_release_writes_runtime_compatible_hybrid_manifest_and_updates_config_overlay() {
    let _guard = FUNCTIONS_ROOT_LOCK.lock().await;
    let root = tempfile::tempdir().unwrap();
    std::env::set_var("SUPACLOUD_FUNCTIONS_DIR", root.path());
    let project = root.path().join("demo");
    let version_dir = project.join(".versions").join("worker").join("1");
    std::fs::create_dir_all(version_dir.join("src")).unwrap();
    let code = "export default function handler() { return new Response('ok'); }";
    std::fs::write(version_dir.join("index.js"), code).unwrap();
    std::fs::write(version_dir.join("src").join(".supacloud-entry.js"), code).unwrap();
    let artifact_sha = sha256_hex(code.as_bytes());
    let metadata = json!({
        "version": "1",
        "verify_jwt": false,
        "bytecode": "off",
        "artifact_sha256": artifact_sha,
        "background_routes": ["/"],
        "entrypoint": null,
        "framework": "fetch",
        "limits": {"timeout_ms": 300000}
    });
    std::fs::write(
        version_dir.join(VERSION_METADATA_FILE),
        serde_json::to_vec_pretty(&metadata).unwrap(),
    )
    .unwrap();

    let state = test_state();
    let mutation_id = "11111111-1111-4111-8111-111111111111";
    let request = PublishReleaseRequest {
        mutation_id: mutation_id.to_owned(),
        expected_release_id: None,
        allow_removed_functions: false,
        functions: vec![ReleaseFunctionInput {
            slug: "worker".to_owned(),
            version: "1".to_owned(),
            expected_activation_id: "00000000-0000-4000-8000-000000000000".to_owned(),
        }],
    };
    let response = publish_function_release(
        State(state.clone()),
        Path("demo".to_owned()),
        Method::POST,
        uri("/v1/projects/demo/function-releases"),
        auth_headers(),
        Json(request),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let status: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(status["active_release_id"], mutation_id);
    assert_eq!(status["generation"], 1);
    assert_eq!(status["functions"][0]["version"], "1");
    assert_eq!(status["mutation"]["status"], "succeeded");

    let manifest_path = project.join(RELEASE_FILE);
    let manifest: Value = serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
    let mut release_config = manifest.clone();
    let authority = release_config
        .as_object_mut()
        .unwrap()
        .remove("_supacloud_activation")
        .unwrap();
    assert_eq!(authority["activation_id"], mutation_id);
    assert_eq!(
        authority["artifact_sha256"],
        stable_sha256(&release_config).unwrap()
    );
    assert_eq!(manifest["members"]["worker"]["slug"], "worker");
    assert_eq!(manifest["members"]["worker"]["version"], "1");
    assert_eq!(manifest["members"]["worker"]["config"]["version"], "1");
    assert_eq!(
        manifest["members"]["worker"]["config"]["background_routes"],
        json!(["/"])
    );
    assert!(project
        .join(".activation-generations")
        .join("_project-release")
        .join(format!("{mutation_id}.json"))
        .exists());

    let config_response = get_function_config(
        State(state),
        Path(("demo".to_owned(), "worker".to_owned())),
        Method::GET,
        uri("/v1/projects/demo/functions/worker/config"),
        auth_headers(),
    )
    .await;
    assert_eq!(config_response.status(), StatusCode::OK);
    let config_body = axum::body::to_bytes(config_response.into_body(), usize::MAX)
        .await
        .unwrap();
    let config: Value = serde_json::from_slice(&config_body).unwrap();
    assert_eq!(config["project_ref"], "demo");
    assert_eq!(config["slug"], "worker");
    assert_eq!(config["active_version"], "1");
    assert_eq!(config["version"], "1");
    assert_eq!(config["background_routes"], json!(["/"]));
    std::env::remove_var("SUPACLOUD_FUNCTIONS_DIR");
}

#[test]
fn release_status_projects_hybrid_manifest_fields() {
    let release = StoredRelease {
        schema: RELEASE_SCHEMA.to_owned(),
        project_ref: "demo".to_owned(),
        mutation_id: "37f4ea50-df81-4850-a8cc-cf2a7fc5528e".to_owned(),
        request_fingerprint: "a".repeat(64),
        members: BTreeMap::from([(
            "worker".to_owned(),
            StoredReleaseMember {
                config: json!({"version": "138"}),
                authority: ActivationAuthority {
                    schema: ACTIVATION_SCHEMA.to_owned(),
                    activation_id: "c76048c0-55cd-41df-bdf9-a34dd3813924".to_owned(),
                    activation_generation: 99,
                    previous_activation_id: None,
                    target_state: "active".to_owned(),
                    artifact_sha256: Some("b".repeat(64)),
                },
                slug: Some("worker".to_owned()),
                version: Some("138".to_owned()),
                activation_id: Some("c76048c0-55cd-41df-bdf9-a34dd3813924".to_owned()),
                artifact_sha256: Some("b".repeat(64)),
            },
        )]),
        authority: Some(ActivationAuthority {
            schema: ACTIVATION_SCHEMA.to_owned(),
            activation_id: "37f4ea50-df81-4850-a8cc-cf2a7fc5528e".to_owned(),
            activation_generation: 112,
            previous_activation_id: None,
            target_state: "active".to_owned(),
            artifact_sha256: Some("c".repeat(64)),
        }),
        previous_release_id: None,
        activation_generation: Some(112),
        manifest_sha256: Some("d".repeat(64)),
    };
    let status = release_status_json("demo", Some(&release), None);
    assert_eq!(status["active_release_id"], release.mutation_id);
    assert_eq!(status["generation"], 112);
    assert_eq!(status["functions"][0]["version"], "138");
}

#[tokio::test]
async fn list_get_deploy_patch_and_delete_functions_on_disk_with_auto_cas() {
    let _guard = FUNCTIONS_ROOT_LOCK.lock().await;
    let root = tempfile::tempdir().unwrap();
    std::env::set_var("SUPACLOUD_FUNCTIONS_DIR", root.path());
    let state = test_state();

    // 1. Absent function returns 404 on GET /functions/{slug}
    let missing = get_project_function(
        State(state.clone()),
        Path(("demo".to_owned(), "cards".to_owned())),
        Method::GET,
        uri("/v1/projects/demo/functions/cards"),
        auth_headers(),
    )
    .await;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);

    // 2. Deploy prebundled function (>10 MiB payload support check via >10MB buffer)
    let mut big_code = String::from(
        "export default function handler() { return new Response('ok'); }
// ",
    );
    big_code.push_str(&"x".repeat(11 * 1024 * 1024));
    let expected_sha = sha256_hex(big_code.as_bytes());
    let deploy_resp = deploy_project_function(
        State(state.clone()),
        Path(("demo".to_owned(), "cards".to_owned())),
        Method::POST,
        uri("/v1/projects/demo/functions/cards"),
        auth_headers(),
        Json(DeployProjectFunctionRequest {
            code: big_code,
            prebundled: true,
            expected_sha256: Some(expected_sha.clone()),
            artifact_sha256: None,
            expected_active_version: Some("absent".to_owned()),
            expected_activation_id: Some("00000000-0000-4000-8000-000000000000".to_owned()),
            verify_jwt: Some(false),
            bytecode: None,
            compat_epoch: None,
            compat_flags: None,
            background_routes: None,
            framework: Some("fetch".to_owned()),
            capabilities: None,
            limits: None,
            minify: None,
        }),
    )
    .await;
    assert_eq!(deploy_resp.status(), StatusCode::OK);
    let deploy_body = axum::body::to_bytes(deploy_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let receipt: Value = serde_json::from_slice(&deploy_body).unwrap();
    assert_eq!(receipt["success"], true);
    assert_eq!(receipt["project_ref"], "demo");
    assert_eq!(receipt["slug"], "cards");
    assert_eq!(receipt["previous_active_version"], "absent");
    assert_eq!(
        receipt["expected_activation_id"],
        "00000000-0000-4000-8000-000000000000"
    );
    assert_eq!(receipt["active_version"], "1");
    assert_eq!(receipt["version"], "1");
    assert_eq!(receipt["config"]["version"], "1");
    assert_eq!(receipt["config"]["verify_jwt"], false);
    let act_id = receipt["activation_id"].as_str().unwrap().to_owned();
    assert!(is_uuid_v4(&act_id));
    assert_eq!(receipt["config"]["activation_id"], act_id);
    assert!(root
        .path()
        .join("demo/.activation-generations/cards")
        .join(format!("{act_id}.json"))
        .is_file());

    // 3. GET /functions lists the deployed function with integer version + activation_id
    let list_resp = list_project_functions(
        State(state.clone()),
        Path("demo".to_owned()),
        Method::GET,
        uri("/v1/projects/demo/functions"),
        auth_headers(),
    )
    .await;
    assert_eq!(list_resp.status(), StatusCode::OK);
    let list_body = axum::body::to_bytes(list_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let list: Value = serde_json::from_slice(&list_body).unwrap();
    let arr = list.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["slug"], "cards");
    assert_eq!(arr[0]["version"], 1);
    assert_eq!(arr[0]["activation_id"], act_id);
    assert_eq!(arr[0]["verify_jwt"], false);

    // 4. GET /functions/{slug} returns active identity
    let get_resp = get_project_function(
        State(state.clone()),
        Path(("demo".to_owned(), "cards".to_owned())),
        Method::GET,
        uri("/v1/projects/demo/functions/cards"),
        auth_headers(),
    )
    .await;
    assert_eq!(get_resp.status(), StatusCode::OK);
    let get_body = axum::body::to_bytes(get_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let info: Value = serde_json::from_slice(&get_body).unwrap();
    assert_eq!(info["active_version"], "1");
    assert_eq!(info["activation_id"], act_id);

    // 5. Stale CAS deploy is rejected with 409
    let conflict = deploy_project_function(
        State(state.clone()),
        Path(("demo".to_owned(), "cards".to_owned())),
        Method::POST,
        uri("/v1/projects/demo/functions/cards"),
        auth_headers(),
        Json(DeployProjectFunctionRequest {
            code: "export default () => new Response('v2');".to_owned(),
            prebundled: true,
            expected_sha256: None,
            artifact_sha256: None,
            expected_active_version: Some("absent".to_owned()),
            expected_activation_id: Some("00000000-0000-4000-8000-000000000000".to_owned()),
            verify_jwt: None,
            bytecode: None,
            compat_epoch: None,
            compat_flags: None,
            background_routes: None,
            framework: None,
            capabilities: None,
            limits: None,
            minify: None,
        }),
    )
    .await;
    assert_eq!(conflict.status(), StatusCode::CONFLICT);

    // 6. PATCH /functions/{slug}/config updates verify_jwt and rotates activation_id
    let patch_resp = patch_function_config(
        State(state.clone()),
        Path(("demo".to_owned(), "cards".to_owned())),
        Method::PATCH,
        uri("/v1/projects/demo/functions/cards/config"),
        auth_headers(),
        Json(json!({
            "expected_activation_id": act_id,
            "verify_jwt": true,
        })),
    )
    .await;
    assert_eq!(patch_resp.status(), StatusCode::OK);
    let patch_body = axum::body::to_bytes(patch_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let patch_json: Value = serde_json::from_slice(&patch_body).unwrap();
    assert_eq!(patch_json["success"], true);
    assert_eq!(patch_json["verify_jwt"], true);
    let act_id_2 = patch_json["activation_id"].as_str().unwrap().to_owned();
    assert_ne!(act_id_2, act_id);

    // 7. DELETE /functions/{slug} with CAS removes from list and returns absent receipt
    let del_resp = delete_project_function(
        State(state.clone()),
        Path(("demo".to_owned(), "cards".to_owned())),
        Method::DELETE,
        uri("/v1/projects/demo/functions/cards"),
        auth_headers(),
        Bytes::from(serde_json::to_vec(&json!({ "expected_activation_id": act_id_2 })).unwrap()),
    )
    .await;
    assert_eq!(del_resp.status(), StatusCode::OK);
    let del_body = axum::body::to_bytes(del_resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let del_json: Value = serde_json::from_slice(&del_body).unwrap();
    assert_eq!(del_json["success"], true);
    assert_eq!(del_json["previous_active_version"], "1");
    assert_eq!(del_json["active_version"], "absent");
    assert!(del_json["config"].get("version").is_none());

    let after_list = list_project_functions(
        State(state),
        Path("demo".to_owned()),
        Method::GET,
        uri("/v1/projects/demo/functions"),
        auth_headers(),
    )
    .await;
    let after_body = axum::body::to_bytes(after_list.into_body(), usize::MAX)
        .await
        .unwrap();
    let after_arr: Value = serde_json::from_slice(&after_body).unwrap();
    assert_eq!(after_arr.as_array().unwrap().len(), 0);
    std::env::remove_var("SUPACLOUD_FUNCTIONS_DIR");
}

#[test]
fn validate_config_patch_enforces_compat_epoch_floor_and_active_compat_flags() {
    assert!(validate_config_patch(&json!({ "compat_epoch": 1 }))
        .unwrap_err()
        .contains("has been retired"));
    assert!(validate_config_patch(&json!({ "compat_epoch": 0 })).is_err());

    let valid = validate_config_patch(&json!({
        "compat_epoch": 2,
        "compat_flags": ["strict_response_type", "allow_shared_fetch_cache"]
    }))
    .expect("valid epoch 2 patch");
    assert_eq!(valid["compat_epoch"], json!(2));
    assert_eq!(
        valid["compat_flags"],
        json!(["allow_shared_fetch_cache", "strict_response_type"])
    );

    assert!(validate_config_patch(&json!({
        "compat_epoch": 2,
        "compat_flags": ["legacy_json_response_coercion"]
    }))
    .unwrap_err()
    .contains("unsupported or retired"));

    assert!(validate_config_patch(&json!({
        "compat_epoch": 2,
        "compat_flags": ["legacy_follow_redirect_error"]
    }))
    .unwrap_err()
    .contains("unsupported or retired"));

    assert!(validate_config_patch(&json!({
        "compat_epoch": 2,
        "compat_flags": ["allow_shared_fetch_cache", "strict_fetch_cache_mode"]
    }))
    .unwrap_err()
    .contains("mutually exclusive"));
}

#[tokio::test]
async fn deploy_function_bundle_accepts_large_multifile_payload_and_enforces_cas_and_path_safety() {
    let _guard = FUNCTIONS_ROOT_LOCK.lock().await;
    let root = tempfile::tempdir().unwrap();
    std::env::set_var("SUPACLOUD_FUNCTIONS_DIR", root.path());

    // Minimal fake edge-runtime executable implementing `bundle-function`.
    let fake_bin = root.path().join("fake-edge-runtime.sh");
    let script = r#"#!/bin/sh
set -eu
shift # bundle-function
ENTRY=""
OUTDIR=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --entrypoint) ENTRY="$2"; shift 2 ;;
    --outdir) OUTDIR="$2"; shift 2 ;;
    --minify) shift ;;
    *) shift ;;
  esac
done
mkdir -p "$OUTDIR"
cp "$ENTRY" "$OUTDIR/index.js"
SHA=$(shasum -a 256 "$OUTDIR/index.js" 2>/dev/null | awk '{print $1}' || sha256sum "$OUTDIR/index.js" | awk '{print $1}')
SIZE=$(wc -c < "$OUTDIR/index.js" | tr -d ' ')
printf '{"ok":true,"artifactPath":"%s/index.js","sha256":"%s","sizeBytes":%s,"zeroEvalVerified":true}\n' "$OUTDIR" "$SHA" "$SIZE"
"#;
    std::fs::write(&fake_bin, script).unwrap();
    std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

    let state = {
        use supacloud_meta_db::{
            ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
            MemoryAuditSink, StudioSessionManager,
        };
        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-secret-token".to_owned()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        Arc::new(
            ControlBffState::new(
                auth,
                None,
                Arc::new(MemoryAuditSink::new()),
                "0123456789abcdef0123456789abcdef-enc-key",
                fake_bin.to_string_lossy().as_ref(),
                "http://127.0.0.1:8080",
                "http://127.0.0.1:9110",
            )
            .with_master_token(Some("master-secret-token".to_owned())),
        )
    };
    let router = crate::build_control_bff_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    let client = reqwest::Client::new();
    let url = format!("http://{addr}/v1/projects/demo/functions/supauth/bundle");

    // Payload > 2 MiB (Axum default limit) verifies DefaultBodyLimit override on /bundle.
    let large_html = format!("<html>{}</html>", "a".repeat(2_300_000));
    let entry_ts = "export default { fetch() { return new Response('supauth-ok'); } };";
    let body = json!({
        "files": {
            "index.ts": entry_ts,
            "admin-console/build/index.html": large_html,
        },
        "entrypoint": "index.ts",
        "minify": false,
        "verify_jwt": false,
        "expected_active_version": "absent",
        "expected_activation_id": "legacy",
    });

    let resp = client
        .post(&url)
        .header("authorization", "Bearer master-secret-token")
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    let resp_json: Value = resp.json().await.unwrap();
    assert_eq!(resp_json["success"], true);
    assert_eq!(resp_json["bundled"], true);
    assert_eq!(resp_json["version"], "1");
    assert_eq!(resp_json["files"], 2);
    assert_eq!(resp_json["verify_jwt"], false);
    let first_activation_id = resp_json["activation_id"].as_str().unwrap().to_owned();

    let v1_dir = root.path().join("demo/.versions/supauth/1");
    assert_eq!(
        std::fs::read_to_string(v1_dir.join("src/.supacloud-entry.js")).unwrap(),
        entry_ts
    );
    assert_eq!(
        std::fs::read_to_string(v1_dir.join("src/admin-console/build/index.html")).unwrap(),
        large_html
    );

    // Stale CAS must return 409.
    let conflict = client
        .post(&url)
        .header("authorization", "Bearer master-secret-token")
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(conflict.status(), reqwest::StatusCode::CONFLICT);

    // Path traversal must return 400.
    let bad_path = json!({
        "files": {
            "index.ts": entry_ts,
            "../escape.txt": "nope",
        },
        "entrypoint": "index.ts",
        "expected_active_version": "1",
        "expected_activation_id": first_activation_id,
    });
    let bad_resp = client
        .post(&url)
        .header("authorization", "Bearer master-secret-token")
        .json(&bad_path)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), reqwest::StatusCode::BAD_REQUEST);

    // Reserved internal entry overwrite must return 400.
    let reserved = json!({
        "files": {
            "index.ts": entry_ts,
            ".supacloud-entry.js": "evil",
        },
        "entrypoint": "index.ts",
    });
    let reserved_resp = client
        .post(&url)
        .header("authorization", "Bearer master-secret-token")
        .json(&reserved)
        .send()
        .await
        .unwrap();
    assert_eq!(reserved_resp.status(), reqwest::StatusCode::BAD_REQUEST);
    server.abort();
    std::env::remove_var("SUPACLOUD_FUNCTIONS_DIR");
}

#[tokio::test]
async fn deploy_project_function_automatically_publishes_scba_bundle_to_cluster_cas_and_wakes_workers(
) {
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };
    use supacloud_runtime_core::cluster_bundle::function_pointer_key;
    use supacloud_runtime_core::cluster_cas::{InMemoryClusterCasStore, LocalCasMaterializer};
    use supacloud_runtime_core::cluster_mesh::{MeshChannel, PeerMeshNode};

    let _guard = FUNCTIONS_ROOT_LOCK.lock().await;
    let ctrl_fn_dir = tempfile::tempdir().unwrap();
    let remote_worker_dir = tempfile::tempdir().unwrap();
    std::env::set_var("SUPACLOUD_FUNCTIONS_DIR", ctrl_fn_dir.path());

    let secret = b"bff-worker-e2e-mesh-secret-32b!!";
    let bff_mesh = PeerMeshNode::new("ctrl-1", "control-bff", "10.0.0.1:9440", secret);
    let worker_mesh = PeerMeshNode::new("worker-1", "worker-supervisor", "10.0.0.2:9443", secret);
    PeerMeshNode::connect_duplex_pair(&bff_mesh, &worker_mesh);
    let mut worker_rx = worker_mesh.subscribe();

    let cas_store = Arc::new(InMemoryClusterCasStore::new());
    let ctrl_cas = LocalCasMaterializer::new(cas_store.clone());
    let worker_cas = LocalCasMaterializer::new(cas_store);

    let sessions = StudioSessionManager::new(
        Arc::new(InMemoryStudioSessionStore::new()),
        "admin",
        "test-password",
    );
    let auth = ControlPlaneAuthResolver::new(
        Some("master-secret-token".to_owned()),
        sessions,
        Arc::new(InMemoryProjectCatalogStore::default()),
    );
    let state = Arc::new(
        ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef-enc-key",
            "edge-runtime",
            "http://127.0.0.1:8080",
            "http://127.0.0.1:9110",
        )
        .with_master_token(Some("master-secret-token".to_owned()))
        .with_cluster_mesh(Some(bff_mesh))
        .with_cluster_cas(Some(ctrl_cas)),
    );

    let bundled_js =
        "export default { async fetch() { return new Response('cluster-distributed-ok'); } };";
    let resp = deploy_project_function(
        State(state),
        Path(("proj_cluster".to_owned(), "payments".to_owned())),
        Method::POST,
        "/v1/projects/proj_cluster/functions/payments"
            .parse()
            .unwrap(),
        auth_headers(),
        Json(DeployProjectFunctionRequest {
            code: bundled_js.to_owned(),
            prebundled: true,
            expected_sha256: None,
            artifact_sha256: None,
            expected_active_version: None,
            expected_activation_id: None,
            verify_jwt: Some(true),
            bytecode: None,
            compat_epoch: Some(2),
            compat_flags: None,
            background_routes: None,
            framework: Some("fetch".to_owned()),
            capabilities: None,
            limits: None,
            minify: None,
        }),
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);

    let wake = tokio::time::timeout(std::time::Duration::from_secs(1), worker_rx.recv())
        .await
        .expect("worker mesh wake timeout")
        .expect("worker mesh wake frame");
    assert_eq!(wake.channel, MeshChannel::ArtifactWake);
    assert_eq!(wake.topic, "fn:proj_cluster:payments");

    let (gen, written) = worker_cas
        .materialize_archive_pointer_to_dir(
            &function_pointer_key("proj_cluster", "payments"),
            remote_worker_dir.path(),
            Some(1),
        )
        .await
        .unwrap()
        .expect("CAS pointer exists");
    assert_eq!(gen, 1);
    assert!(written >= 4);
    assert_eq!(
        std::fs::read_to_string(
            remote_worker_dir
                .path()
                .join("proj_cluster/.versions/1")
                .parent()
                .unwrap()
                .join("payments/1/src/.supacloud-entry.js")
        )
        .unwrap(),
        bundled_js
    );

    std::env::remove_var("SUPACLOUD_FUNCTIONS_DIR");
}

#[tokio::test]
async fn deploy_project_function_enforces_capacity_budget_limits() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(
        ControlBffState::new(
            supacloud_meta_db::ControlPlaneAuthResolver::new(
                Some("cap-test-tok".to_owned()),
                supacloud_meta_db::StudioSessionManager::new(
                    Arc::new(supacloud_meta_db::InMemoryStudioSessionStore::new()),
                    "admin",
                    "secret-pw",
                ),
                Arc::new(supacloud_meta_db::InMemoryProjectCatalogStore::default()),
            ),
            None,
            Arc::new(supacloud_meta_db::MemoryAuditSink::default()),
            "0123456789abcdef0123456789abcdef",
            "supacloud-edge-supervisor",
            "http://127.0.0.1:8080",
            "http://127.0.0.1:8081",
        )
        .with_master_token(Some("cap-test-tok".to_owned())),
    );
    let root = dir.path();
    state.mem.lock().capacity_policies.insert(
        "proj_cap".to_owned(),
        json!({ "pressure": "exhausted" }),
    );
    let empty_patch = Map::new();
    let resp = super::lifecycle::enforce_function_capacity_budget(
        &state,
        root,
        "proj_cap",
        true,
        &empty_patch,
    )
    .await
    .expect_err("exhausted pressure should reject");
    assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);

    state.mem.lock().capacity_policies.insert(
        "proj_cap".to_owned(),
        json!({ "pressure": "normal", "max_functions": 0, "max_memory_mib": 128 }),
    );
    let resp = super::lifecycle::enforce_function_capacity_budget(
        &state,
        root,
        "proj_cap",
        true,
        &empty_patch,
    )
    .await
    .expect_err("max_functions=0 should reject new function");
    assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);

    let mem_patch = json!({ "limits": { "memory_mib": 256 } })
        .as_object()
        .cloned()
        .unwrap();
    let resp = super::lifecycle::enforce_function_capacity_budget(
        &state,
        root,
        "proj_cap",
        false,
        &mem_patch,
    )
    .await
    .expect_err("memory_mib over budget should reject");
    assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
}
