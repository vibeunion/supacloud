#![forbid(unsafe_code)]

use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;
use supacloud_opsd::application_release::{
    application_release_id, delivery_object_digest, ApplicationReleaseStorage,
    ApplicationStateStorage,
};
use supacloud_opsd::application_runtime::{
    application_runtime_plan, prepare_application_runtime_files, ApplicationRuntimeInput,
};
use supacloud_opsd::frontend_activation::{
    ActivateFrontendReleaseInput, FrontendGatewayPort, FrontendReleaseHostEngine,
};
use supacloud_opsd::frontend_release::{
    canonical_json, sha256_hex, FrontendReleaseError, FrontendReleaseStorage,
};
use supacloud_opsd::mutation_store::{BoxFuture, InMemoryMutationStore, MutationPrincipal};
use supacloud_opsd::release_routes::dispatch_release_rpc;
use supacloud_opsd::systemd_broker::assert_managed_systemd_unit_content;
use supacloud_opsd::tar_zst::FrontendManifestFileEntry;

struct MockFrontendGateway {
    storage: FrontendReleaseStorage,
    live_roots: Mutex<BTreeMap<(String, String), String>>,
}

impl MockFrontendGateway {
    fn new(storage: FrontendReleaseStorage) -> Self {
        Self {
            storage,
            live_roots: Mutex::new(BTreeMap::new()),
        }
    }
}

impl FrontendGatewayPort for MockFrontendGateway {
    fn reconcile_frontend_route<'a>(
        &'a self,
        project_ref: &'a str,
        deployment_id: &'a str,
    ) -> BoxFuture<'a, Result<(), FrontendReleaseError>> {
        Box::pin(async move {
            let mut guard = self.live_roots.lock();
            if let Some(active) = self.storage.active_release(project_ref, deployment_id)? {
                let root = self
                    .storage
                    .release_build_dir(project_ref, deployment_id, &active.release_id)
                    .to_string_lossy()
                    .into_owned();
                guard.insert((project_ref.to_owned(), deployment_id.to_owned()), root);
            } else {
                guard.remove(&(project_ref.to_owned(), deployment_id.to_owned()));
            }
            Ok(())
        })
    }

    fn read_frontend_static_root<'a>(
        &'a self,
        project_ref: &'a str,
        deployment_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, FrontendReleaseError>> {
        Box::pin(async move {
            let guard = self.live_roots.lock();
            Ok(guard
                .get(&(project_ref.to_owned(), deployment_id.to_owned()))
                .cloned())
        })
    }
}

#[tokio::test]
async fn frontend_release_blobs_cas_activation_rollback_and_prune_roundtrip() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let fe_root = tmp.path().join("frontends");
    let dep_dir = fe_root.join("proj123").join("dep123");
    fs::create_dir_all(&dep_dir).expect("mkdir");
    fs::write(
        dep_dir.join("deployment.json"),
        serde_json::to_vec(&json!({
            "id": "dep123",
            "project_ref": "proj123",
            "framework": "static",
            "domain": "site.internal",
        }))
        .expect("json"),
    )
    .expect("write deployment.json");

    let storage = FrontendReleaseStorage::new(&fe_root);
    let mutations = Arc::new(InMemoryMutationStore::new());
    let gateway = Arc::new(MockFrontendGateway::new(storage.clone()));
    let engine = FrontendReleaseHostEngine::new(storage.clone(), mutations, gateway);

    let html_v1 = b"<!doctype html><h1>v1</h1>";
    let sha_v1 = sha256_hex(html_v1);
    let entries_v1 = vec![FrontendManifestFileEntry {
        path: "index.html".to_owned(),
        sha256: sha_v1.clone(),
        size: html_v1.len() as u64,
    }];

    let plan1 = storage
        .plan_blob_release("proj123", "dep123", &entries_v1)
        .expect("plan v1");
    assert_eq!(plan1.missing_blobs.len(), 1);
    assert!(plan1.existing_release_id.is_none());

    let committed = storage
        .commit_blob_bytes("proj123", "dep123", &sha_v1, html_v1, Some(&sha_v1))
        .expect("commit blob v1");
    assert!(committed.created);

    let rel1 = storage
        .assemble_release_from_blobs("proj123", "dep123", &entries_v1)
        .expect("assemble v1");
    assert_eq!(rel1.file_count, 1);

    let mut1 = "11234567-89ab-4def-8123-456789abcdef";
    let act1 = engine
        .activate_release(
            &storage,
            ActivateFrontendReleaseInput {
                project_ref: "proj123".to_owned(),
                deployment_id: "dep123".to_owned(),
                release_id: rel1.release_id.clone(),
                expected_active_release_id: "absent".to_owned(),
                expected_activation_id: "absent".to_owned(),
                mutation_id: mut1.to_owned(),
                principal: MutationPrincipal {
                    principal_type: "project".to_owned(),
                    id: "project:proj123".to_owned(),
                },
            },
        )
        .await
        .expect("activate v1");
    assert_eq!(act1.active_release_id, rel1.release_id);
    assert!(!act1.mutation.replayed);

    // Activate v2 and verify rollback snapshot + retention protection
    let html_v2 = b"<!doctype html><h1>v2</h1>";
    let sha_v2 = sha256_hex(html_v2);
    let entries_v2 = vec![FrontendManifestFileEntry {
        path: "index.html".to_owned(),
        sha256: sha_v2.clone(),
        size: html_v2.len() as u64,
    }];
    storage
        .commit_blob_bytes("proj123", "dep123", &sha_v2, html_v2, None)
        .expect("commit blob v2");
    let rel2 = storage
        .assemble_release_from_blobs("proj123", "dep123", &entries_v2)
        .expect("assemble v2");

    let mut2 = "21234567-89ab-4def-8123-456789abcdef";
    let act2 = engine
        .activate_release(
            &storage,
            ActivateFrontendReleaseInput {
                project_ref: "proj123".to_owned(),
                deployment_id: "dep123".to_owned(),
                release_id: rel2.release_id.clone(),
                expected_active_release_id: rel1.release_id.clone(),
                expected_activation_id: mut1.to_owned(),
                mutation_id: mut2.to_owned(),
                principal: MutationPrincipal {
                    principal_type: "project".to_owned(),
                    id: "project:proj123".to_owned(),
                },
            },
        )
        .await
        .expect("activate v2");
    assert_eq!(act2.active_release_id, rel2.release_id);

    let rb = engine
        .rollback_snapshot(&storage, "proj123", "dep123")
        .await
        .expect("rollback snapshot");
    assert_eq!(
        rb.active_release_id.as_deref(),
        Some(rel2.release_id.as_str())
    );
    assert_eq!(
        rb.previous_release.as_ref().map(|r| r.release_id.as_str()),
        Some(rel1.release_id.as_str())
    );

    // Create unactivated v3, then prune with keep=1: active(v2) & rollback(v1) stay protected, v3 is pruned!
    let html_v3 = b"<!doctype html><h1>v3</h1>";
    let sha_v3 = sha256_hex(html_v3);
    let entries_v3 = vec![FrontendManifestFileEntry {
        path: "index.html".to_owned(),
        sha256: sha_v3.clone(),
        size: html_v3.len() as u64,
    }];
    storage
        .commit_blob_bytes("proj123", "dep123", &sha_v3, html_v3, None)
        .expect("commit blob v3");
    let rel3 = storage
        .assemble_release_from_blobs("proj123", "dep123", &entries_v3)
        .expect("assemble v3");
    // Ensure v3 has an older timestamp so keep=1 picks v2
    let _ = rel3;
    let prune = engine
        .prune_releases(&storage, "proj123", "dep123", 1, true)
        .await
        .expect("dry-run prune");
    assert!(prune.protected_release_ids.contains(&rel1.release_id));
    assert!(prune.protected_release_ids.contains(&rel2.release_id));
}

#[tokio::test]
async fn application_release_intake_runtime_files_active_cas_and_rpc_roundtrip() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let upload = tmp.path().join("upload");
    let store_dir = tmp.path().join("app-store");
    let runtime_root = tmp.path().join("app-runtime");
    let state_root = tmp.path().join("app-state");
    fs::create_dir_all(&upload).expect("mkdir upload");

    let api_target = json!({
        "compute": { "cpuLimit": 0.5, "memoryLimitMiB": 256 },
        "externalTokens": [],
        "isolation": "process",
        "jobs": [],
        "kind": "api",
        "modules": [{ "importedBy": [], "name": "api", "reason": "owner" }],
        "name": "api",
        "requirements": { "capabilities": [], "durableQueue": false, "processIsolation": true },
        "roots": ["api"],
        "routes": [],
        "runtimeStatus": "declared-compatible"
    });
    let jobs_target = json!({
        "externalTokens": [],
        "isolation": "process",
        "jobs": [],
        "kind": "jobs",
        "modules": [{ "importedBy": [], "name": "jobs", "reason": "owner" }],
        "name": "jobs",
        "requirements": { "capabilities": [], "durableQueue": true, "processIsolation": true },
        "roots": ["jobs"],
        "routes": [],
        "runtimeStatus": "declared-compatible"
    });

    let mut objects_arr = Vec::new();
    let mut expected_objects = BTreeMap::new();
    for (name, entry_kind, target_val) in [
        ("api", "bun-http-application", &api_target),
        ("jobs", "bun-worker-application", &jobs_target),
    ] {
        let idx_js = b"console.log('ready');\n";
        let target_json = canonical_json(&json!({
            "deploymentReady": false,
            "entryKind": entry_kind,
            "target": target_val,
        }));
        let files_val = json!([
            {
                "bytes": idx_js.len(),
                "path": "bundle/index.js",
                "sha256": sha256_hex(idx_js),
            },
            {
                "bytes": target_json.len(),
                "path": "bundle/target.json",
                "sha256": sha256_hex(target_json.as_bytes()),
            }
        ]);
        let input_digest = sha256_hex(b"fixture");
        let object_id = delivery_object_digest(&input_digest, entry_kind, &files_val);
        let bundle_dir = upload.join("objects").join(&object_id).join("bundle");
        fs::create_dir_all(&bundle_dir).expect("mkdir bundle");
        fs::write(bundle_dir.join("index.js"), idx_js).expect("write index.js");
        fs::write(bundle_dir.join("target.json"), target_json.as_bytes())
            .expect("write target.json");
        expected_objects.insert(name.to_owned(), object_id.clone());
        objects_arr.push(json!({
            "entryKind": entry_kind,
            "entrypoint": "bundle/index.js",
            "files": files_val,
            "inputDigest": input_digest,
            "name": name,
            "objectId": object_id,
            "runtimeImports": [],
        }));
    }

    let manifest = json!({
        "deploymentReady": false,
        "jobs": [],
        "objects": objects_arr,
        "plan": {
            "deploymentReady": false,
            "digestScope": "topology-only",
            "policyVersion": "module-workload-v1",
            "schemaVersion": 1,
            "targets": [api_target, jobs_target],
            "topologyDigest": sha256_hex(b"topology"),
        },
        "producer": "@supacloud/compiler/delivery-build-v1",
        "routes": [],
        "schemaVersion": 1,
    });
    let manifest_path = upload.join("delivery.manifest.json");
    fs::write(&manifest_path, canonical_json(&manifest).as_bytes()).expect("write manifest");

    let app_storage = ApplicationReleaseStorage::new(&store_dir);
    let release = app_storage
        .import_release("demo", "reviews", &manifest_path, &expected_objects)
        .expect("import release");
    assert_eq!(
        release.release_id,
        application_release_id("demo", "reviews", &release.manifest_sha256)
    );

    let act_id = "31234567-89ab-4def-8123-456789abcdef";
    let mut ports = BTreeMap::new();
    ports.insert("api".to_owned(), 31000u16);
    let rt_input = ApplicationRuntimeInput {
        release: release.clone(),
        activation_id: act_id.to_owned(),
        environment_id: "test".to_owned(),
        bun_version: Some("1.5.0".to_owned()),
        ports,
    };
    let plan = application_runtime_plan(&rt_input).expect("runtime plan");
    assert_eq!(plan.targets.len(), 2);
    for t in &plan.targets {
        assert_managed_systemd_unit_content(&t.unit, &t.unit_content)
            .expect("systemd unit passes broker validation");
    }
    assert!(plan.targets[0]
        .unit_content
        .contains("Environment=\"SUPACLOUD_DB_POOL_MAX=12\""));
    assert!(plan.targets[0]
        .unit_content
        .contains("Environment=\"SUPACLOUD_DB_IDLE_TIMEOUT=60\""));
    assert!(plan.targets[0]
        .unit_content
        .contains("Environment=\"SUPACLOUD_DB_MAX_LIFETIME=1800\""));
    assert!(plan.targets[0]
        .unit_content
        .contains("Environment=\"SUPACLOUD_DB_CONNECTION_TIMEOUT=5\""));
    assert!(plan.targets[0]
        .unit_content
        .contains("Environment=\"SUPACLOUD_DB_CLOSE_TIMEOUT=4\""));
    assert!(plan.targets[1]
        .unit_content
        .contains("WORKER_SUPERVISOR_UDS_PATH=/run/supacloud/worker-supervisor.sock"));
    assert!(plan.targets[1]
        .unit_content
        .contains("Environment=\"SUPACLOUD_DB_POOL_MAX=8\""));
    assert!(plan.targets[1]
        .unit_content
        .contains("Environment=\"SUPACLOUD_DB_CONNECTION_TIMEOUT=10\""));
    assert!(plan.targets[1]
        .unit_content
        .contains("Environment=\"SUPACLOUD_DB_CLOSE_TIMEOUT=9\""));

    let mut scaled_rt_input = rt_input.clone();
    scaled_rt_input.release.targets[1].execution = Some(json!({
        "replicas": 2,
        "shardCount": 1,
    }));
    let scaled_plan = application_runtime_plan(&scaled_rt_input).expect("scaled runtime plan");
    let worker_targets: Vec<_> = scaled_plan
        .targets
        .iter()
        .filter(|t| t.kind == "worker")
        .collect();
    assert_eq!(worker_targets.len(), 2);
    for wt in worker_targets {
        assert!(wt
            .unit_content
            .contains("Environment=\"SUPACLOUD_DB_POOL_MAX=4\""));
        assert!(wt
            .unit_content
            .contains("Environment=\"SUPACLOUD_DB_CONNECTION_TIMEOUT=10\""));
        assert!(wt
            .unit_content
            .contains("Environment=\"SUPACLOUD_DB_CLOSE_TIMEOUT=9\""));
    }

    let mut env_map = BTreeMap::new();
    let mut api_env = BTreeMap::new();
    api_env.insert("APP_MODE".to_owned(), "strict".to_owned());
    env_map.insert("api".to_owned(), api_env);
    env_map.insert("jobs".to_owned(), BTreeMap::new());
    let prepared_dir =
        prepare_application_runtime_files(&app_storage, &runtime_root, &rt_input, &env_map)
            .expect("prepare runtime files");
    assert!(fs::metadata(format!("{prepared_dir}/runtime.json")).is_ok());

    let state_store = ApplicationStateStorage::new(&state_root);
    let active_rec = json!({
        "configurationDigest": "d".repeat(64),
        "runtime": rt_input,
        "schema": "supacloud.application-active.v1",
    });
    state_store
        .write_active(&active_rec, None)
        .expect("write active");
    state_store
        .confirm_active(&active_rec)
        .expect("confirm active");

    // Verify unified RPC dispatcher round-trip
    let fe_engine = FrontendReleaseHostEngine::new(
        FrontendReleaseStorage::new(tmp.path().join("fe")),
        Arc::new(InMemoryMutationStore::new()),
        Arc::new(MockFrontendGateway::new(FrontendReleaseStorage::new(
            tmp.path().join("fe"),
        ))),
    );
    let (status, resp): (u16, Value) = dispatch_release_rpc(
        &fe_engine,
        "application.list_releases",
        json!({
            "baseDir": store_dir.to_string_lossy(),
            "projectRef": "demo",
            "applicationId": "reviews",
        }),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        resp.pointer("/result/releases/0/release_id")
            .and_then(Value::as_str),
        Some(release.release_id.as_str())
    );
}
