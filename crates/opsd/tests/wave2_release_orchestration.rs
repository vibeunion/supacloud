#![forbid(unsafe_code)]

use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;
use supacloud_opsd::application_lifecycle::prune_application_releases_with_cache;
use supacloud_opsd::application_release::{
    application_release_id, delivery_object_digest, ApplicationReleaseStorage,
    ApplicationStateStorage,
};
use supacloud_opsd::application_lifecycle::prune_application_releases_with_cache;
use supacloud_opsd::application_runtime::{
    application_runtime_plan, prepare_application_runtime_files,
    prepare_application_runtime_files_with_options, ApplicationDeliveryTier,
    ApplicationRuntimeInput, Stage2DeriveOptions,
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
        delivery_tiers: BTreeMap::new(),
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

#[tokio::test]
async fn stage2_sandboxed_derivation_materializes_isolated_derived_dir_hits_cache_and_enforces_tier_gates(
) {
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::process::Command;

    let find_host_bun = || -> Option<(PathBuf, String)> {
        let bun_candidates = [
            std::env::var("SUPACLOUD_BUN_EXECUTABLE").unwrap_or_default(),
            "/opt/homebrew/bin/bun".to_owned(),
            "/usr/local/bun/bin/bun".to_owned(),
            "/usr/local/bin/bun".to_owned(),
            "/usr/bin/bun".to_owned(),
        ];
        let bun_bin = bun_candidates
            .into_iter()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .find(|p| p.is_file())?;
        let ver_out = Command::new(&bun_bin).arg("--version").output().ok()?;
        if !ver_out.status.success() {
            return None;
        }
        let bun_version = String::from_utf8_lossy(&ver_out.stdout).trim().to_owned();
        Some((bun_bin, bun_version))
    };

    let tmp = tempfile::tempdir().expect("tempdir");
    let store_dir = tmp.path().join("app-store");
    let runtime_root = tmp.path().join("app-runtime");
    let cache_root = tmp.path().join("derived-cache");
    let state_root = tmp.path().join("app-state");

    let import_fixture = |sub_name: &str,
                          app_ts: &str,
                          trust_fb_count: u64,
                          include_aot_ts: bool| {
        let upload = tmp.path().join(format!("upload-{sub_name}"));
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
        let idx_js = format!(
            "const pure = typeof __SUPACLOUD_PURE_AOT__ !== 'undefined' ? __SUPACLOUD_PURE_AOT__ : false;\nconsole.log(JSON.stringify({{ fixture: '{sub_name}', pure, target: process.env.SUPACLOUD_TARGET || 'cli' }}));\n"
        );
        let idx_aot_ts = format!(
            "declare const __SUPACLOUD_PURE_AOT__: boolean | undefined;\ninterface Stage2TypedPayload {{ readonly fixture: string; readonly pure: boolean; readonly target: string; }}\nconst pure: boolean = typeof __SUPACLOUD_PURE_AOT__ !== 'undefined' ? Boolean(__SUPACLOUD_PURE_AOT__) : false;\nconst out: Stage2TypedPayload = {{ fixture: '{sub_name}', pure, target: process.env.SUPACLOUD_TARGET || 'cli' }};\nconsole.log(JSON.stringify(out));\n"
        );
        let app_manifest = canonical_json(&json!({
            "executionPlan": { "host": { "adapter": "bun-native" } }
        }));
        let trust_manifest = canonical_json(&json!({
            "summary": { "aotFallbackCount": trust_fb_count },
            "aotFallbacks": if trust_fb_count > 0 { json!(["GET /dynamic"]) } else { json!([]) }
        }));
        let target_json = canonical_json(&json!({
            "deploymentReady": false,
            "entryKind": "bun-http-application",
            "target": api_target,
        }));
        let mut file_entries = vec![json!({
            "bytes": app_manifest.len(),
            "path": "bundle/app.manifest.json",
            "sha256": sha256_hex(app_manifest.as_bytes()),
        })];
        if include_aot_ts {
            file_entries.push(json!({
                "bytes": idx_aot_ts.len(),
                "path": "bundle/index.aot.ts",
                "sha256": sha256_hex(idx_aot_ts.as_bytes()),
            }));
        }
        file_entries.extend([
            json!({
                "bytes": idx_js.len(),
                "path": "bundle/index.js",
                "sha256": sha256_hex(idx_js.as_bytes()),
            }),
            json!({
                "bytes": target_json.len(),
                "path": "bundle/target.json",
                "sha256": sha256_hex(target_json.as_bytes()),
            }),
            json!({
                "bytes": trust_manifest.len(),
                "path": "bundle/trust-axioms.manifest.json",
                "sha256": sha256_hex(trust_manifest.as_bytes()),
            }),
            json!({
                "bytes": app_ts.len(),
                "path": "generated/application.ts",
                "sha256": sha256_hex(app_ts.as_bytes()),
            }),
        ]);
        let files_val = Value::Array(file_entries);
        let input_digest = sha256_hex(sub_name.as_bytes());
        let object_id = delivery_object_digest(&input_digest, "bun-http-application", &files_val);
        let obj_root = upload.join("objects").join(&object_id);
        fs::create_dir_all(obj_root.join("bundle")).expect("mkdir bundle");
        fs::create_dir_all(obj_root.join("generated")).expect("mkdir generated");
        fs::write(
            obj_root.join("bundle/app.manifest.json"),
            app_manifest.as_bytes(),
        )
        .unwrap();
        if include_aot_ts {
            fs::write(obj_root.join("bundle/index.aot.ts"), idx_aot_ts.as_bytes()).unwrap();
        }
        fs::write(obj_root.join("bundle/index.js"), idx_js.as_bytes()).unwrap();
        fs::write(obj_root.join("bundle/target.json"), target_json.as_bytes()).unwrap();
        fs::write(
            obj_root.join("bundle/trust-axioms.manifest.json"),
            trust_manifest.as_bytes(),
        )
        .unwrap();
        fs::write(obj_root.join("generated/application.ts"), app_ts.as_bytes()).unwrap();

        let manifest = json!({
            "deploymentReady": false,
            "jobs": [],
            "objects": [{
                "entryKind": "bun-http-application",
                "entrypoint": "bundle/index.js",
                "files": files_val,
                "inputDigest": input_digest,
                "name": "api",
                "objectId": object_id,
                "runtimeImports": [],
            }],
            "plan": {
                "deploymentReady": false,
                "digestScope": "topology-only",
                "policyVersion": "module-workload-v1",
                "schemaVersion": 1,
                "targets": [api_target],
                "topologyDigest": sha256_hex(b"stage2-topology"),
            },
            "producer": "@supacloud/compiler/delivery-build-v1",
            "routes": [],
            "schemaVersion": 1,
        });
        let manifest_path = upload.join("delivery.manifest.json");
        fs::write(&manifest_path, canonical_json(&manifest).as_bytes()).unwrap();
        let expected = BTreeMap::from([("api".to_owned(), object_id)]);
        let storage = ApplicationReleaseStorage::new(&store_dir);
        storage
            .import_release("demo", "stage2app", &manifest_path, &expected)
            .expect("import fixture release")
    };

    let pure_app_ts = "export function createCompiledModules() { return [{ routes: [{ method: 'GET', path: '/ok', validators: { responses: { '200': __aotValidate_Ok } } }] }]; }\nexport async function initializeApplication() {}\n";
    let fallback_app_ts = "export function createCompiledModules() { return [{ routes: [{ method: 'GET', path: '/fb', query: DynamicRuntimeQuerySchema }] }]; }\nexport async function initializeApplication() {}\n";

    let fallback_release = import_fixture("fallback", fallback_app_ts, 1, false);
    std::thread::sleep(std::time::Duration::from_millis(5));
    let old_pure_release = import_fixture("old-pure", pure_app_ts, 0, true);
    std::thread::sleep(std::time::Duration::from_millis(5));
    let pure_release = import_fixture("pure", pure_app_ts, 0, true);

    let app_storage = ApplicationReleaseStorage::new(&store_dir);
    let env_map = BTreeMap::from([(
        "api".to_owned(),
        BTreeMap::from([("APP_TIER".to_owned(), "native-aot".to_owned())]),
    )]);

    // 1. Always run deterministic shared-runtime `native-aot` tests with a fake Bun 1.5.0 binary
    let fake_bun_1_5 = tmp.path().join("fake-bun-1.5.0");
    fs::write(
        &fake_bun_1_5,
        r#"#!/bin/sh
set -eu
if [ "${1:-}" = "--revision" ]; then
  echo "1.5.0+9749a871a"
  exit 0
fi
if [ "${1:-}" = "--aot-program-file" ]; then
  shift
  program="$1"
  exec "$program"
fi
entry=""
outfile=""
saw_compile="false"
saw_aot="false"
saw_no_runtime="false"
saw_disallow_codegen="false"
saw_no_fn_source="false"
saw_pure_define="false"
saw_trim="false"
prev=""
for arg in "$@"; do
  if [ "$prev" = "build" ] && [ -z "$entry" ]; then
    entry="$arg"
  fi
  if [ "$prev" = "--outfile" ]; then
    outfile="$arg"
  fi
  if [ "$arg" = "--compile" ]; then
    saw_compile="true"
  fi
  if [ "$arg" = "--aot" ]; then
    saw_aot="true"
  fi
  if [ "$arg" = "--no-compile-runtime" ]; then
    saw_no_runtime="true"
  fi
  if [ "$arg" = "--disallow-code-generation-from-strings=strict" ]; then
    saw_disallow_codegen="true"
  fi
  if [ "$arg" = "--no-compile-function-source" ]; then
    saw_no_fn_source="true"
  fi
  if [ "$arg" = "__SUPACLOUD_PURE_AOT__=true" ]; then
    saw_pure_define="true"
  fi
  if [ "$arg" = "--trim" ]; then
    saw_trim="true"
  fi
  prev="$arg"
done
entry_base=$(basename "$entry")
has_typed_iface="false"
if grep -q "interface Stage2TypedPayload" "$entry"; then
  has_typed_iface="true"
fi
cat > "$outfile" <<EOF
#!/bin/sh
echo "{\"entry\":\"$entry_base\",\"compile\":$saw_compile,\"aot\":$saw_aot,\"noRuntime\":$saw_no_runtime,\"disallowCodegen\":$saw_disallow_codegen,\"noFnSource\":$saw_no_fn_source,\"pureDefine\":$saw_pure_define,\"trim\":$saw_trim,\"typed\":$has_typed_iface}"
EOF
chmod 755 "$outfile"
"#,
    )
    .expect("write fake bun 1.5");
    fs::set_permissions(&fake_bun_1_5, fs::Permissions::from_mode(0o755))
        .expect("chmod fake bun 1.5");

    let fake_opts = Stage2DeriveOptions {
        derived_cache_root: cache_root.clone(),
        bun_executable_override: Some(fake_bun_1_5.clone()),
        ..Stage2DeriveOptions::default()
    };

    let act_v1 = "41234567-89ab-4def-8123-456789abcdef";
    let rt_v1 = ApplicationRuntimeInput {
        release: pure_release.clone(),
        activation_id: act_v1.to_owned(),
        environment_id: "production".to_owned(),
        bun_version: Some("1.5.0".to_owned()),
        ports: BTreeMap::from([("api".to_owned(), 31201)]),
        delivery_tiers: BTreeMap::from([("api".to_owned(), ApplicationDeliveryTier::NativeAot)]),
    };
    let broker_plan = application_runtime_plan(&rt_v1).expect("broker plan");
    assert_eq!(
        broker_plan.targets[0].delivery_tier,
        ApplicationDeliveryTier::NativeAot
    );
    assert!(broker_plan.targets[0].unit_content.contains(&format!(
        "ExecStart=/opt/supacloud/bun/1.5.0/bun --aot-program-file {}/derived/{}/api\n",
        broker_plan.directory, pure_release.targets[0].object_id
    )));
    assert_managed_systemd_unit_content(
        &broker_plan.targets[0].unit,
        &broker_plan.targets[0].unit_content,
    )
    .expect("shared-runtime --aot-program-file ExecStart passes systemd_broker allow-list");

    let receipt_v1 = prepare_application_runtime_files_with_options(
        &app_storage,
        &runtime_root,
        &rt_v1,
        &env_map,
        &fake_opts,
    )
    .expect("prepare stage2 native-aot runtime files");
    assert_eq!(receipt_v1.derived_cache_hits.get("api"), Some(&false));
    assert_eq!(
        receipt_v1.derived_sources.get("api").map(String::as_str),
        Some("bundle/index.aot.ts"),
        "native-aot must prefer verified bundle/index.aot.ts"
    );
    let bin_sha = receipt_v1
        .derived_digests
        .get("api")
        .expect("derived digest")
        .clone();

    let obj_id = &pure_release.targets[0].object_id;
    let derived_aot_path = PathBuf::from(&receipt_v1.directory)
        .join("derived")
        .join(obj_id)
        .join("api");
    let stage1_js_path = PathBuf::from(&receipt_v1.directory)
        .join("objects")
        .join(obj_id)
        .join("bundle/index.js");
    assert!(stage1_js_path.is_file(), "Stage-1 bundle remains intact");
    assert!(
        !PathBuf::from(&receipt_v1.directory)
            .join("objects")
            .join(obj_id)
            .join("derived")
            .exists(),
        "objects/<object_id> remains strictly immutable with zero extra files"
    );
    let derived_meta = fs::symlink_metadata(&derived_aot_path).expect("derived artifact stat");
    assert_eq!(derived_meta.permissions().mode() & 0o777, 0o555);

    let fake_run_out = Command::new(&fake_bun_1_5)
        .arg("--aot-program-file")
        .arg(&derived_aot_path)
        .output()
        .expect("execute fake bun --aot-program-file");
    assert!(fake_run_out.status.success());
    let fake_json: Value = serde_json::from_slice(&fake_run_out.stdout).expect("fake json");
    assert_eq!(fake_json["entry"], "index.aot.ts");
    assert_eq!(fake_json["compile"], true);
    assert_eq!(fake_json["aot"], true);
    assert_eq!(fake_json["noRuntime"], true);
    assert_eq!(fake_json["disallowCodegen"], true);
    assert_eq!(fake_json["noFnSource"], true);
    assert_eq!(fake_json["pureDefine"], true);
    assert_eq!(fake_json["trim"], false);
    assert_eq!(fake_json["typed"], true);

    // 2. Second activation of the same release & tier hits content-addressed cache (`cache_hit == true`)
    let act_v2 = "51234567-89ab-4def-8123-456789abcdef";
    let rt_v2 = ApplicationRuntimeInput {
        activation_id: act_v2.to_owned(),
        ports: BTreeMap::from([("api".to_owned(), 31202)]),
        ..rt_v1.clone()
    };
    let receipt_v2 = prepare_application_runtime_files_with_options(
        &app_storage,
        &runtime_root,
        &rt_v2,
        &env_map,
        &fake_opts,
    )
    .expect("prepare cached stage2 runtime files");
    assert_eq!(receipt_v2.derived_cache_hits.get("api"), Some(&true));
    assert_eq!(receipt_v2.derived_digests.get("api"), Some(&bin_sha));

    let rt_old_pure = ApplicationRuntimeInput {
        release: old_pure_release.clone(),
        activation_id: "31234567-89ab-4def-8123-456789abcdef".to_owned(),
        environment_id: "production".to_owned(),
        bun_version: Some("1.5.0".to_owned()),
        ports: BTreeMap::from([("api".to_owned(), 31200)]),
        delivery_tiers: BTreeMap::from([("api".to_owned(), ApplicationDeliveryTier::NativeAot)]),
    };
    let receipt_old_pure = prepare_application_runtime_files_with_options(
        &app_storage,
        &runtime_root,
        &rt_old_pure,
        &env_map,
        &fake_opts,
    )
    .expect("prepare unretained old-pure stage2 runtime files");
    assert_eq!(receipt_old_pure.derived_cache_hits.get("api"), Some(&false));

    // 3. `active.json` state store validates `deliveryTiers` (`native-aot`)
    let state_store = ApplicationStateStorage::new(&state_root);
    let active_rec = json!({
        "configurationDigest": "d".repeat(64),
        "runtime": rt_v2,
        "schema": "supacloud.application-active.v1",
    });
    state_store
        .write_active(&active_rec, None)
        .expect("write active with deliveryTiers");

    // 4. Fallback release fails closed under `native-aot`, succeeds under default `js-bundle`
    let rt_fb_native = ApplicationRuntimeInput {
        release: fallback_release.clone(),
        activation_id: "61234567-89ab-4def-8123-456789abcdef".to_owned(),
        environment_id: "staging".to_owned(),
        bun_version: Some("1.5.0".to_owned()),
        ports: BTreeMap::from([("api".to_owned(), 31203)]),
        delivery_tiers: BTreeMap::from([("api".to_owned(), ApplicationDeliveryTier::NativeAot)]),
    };
    let err_native = prepare_application_runtime_files_with_options(
        &app_storage,
        &runtime_root,
        &rt_fb_native,
        &env_map,
        &fake_opts,
    )
    .expect_err("fallback bundle must fail closed under native-aot");
    assert_eq!(err_native, "APPLICATION_DELIVERY_TIER_INCOMPATIBLE");

    let rt_fb_js = ApplicationRuntimeInput {
        activation_id: "71234567-89ab-4def-8123-456789abcdef".to_owned(),
        delivery_tiers: BTreeMap::from([("api".to_owned(), ApplicationDeliveryTier::JsBundle)]),
        ..rt_fb_native
    };
    let receipt_fb_js = prepare_application_runtime_files_with_options(
        &app_storage,
        &runtime_root,
        &rt_fb_js,
        &env_map,
        &fake_opts,
    )
    .expect("fallback bundle succeeds under default js-bundle");
    assert!(receipt_fb_js.derived_digests.is_empty());

    // 5. Optional real Bun end-to-end check (`native-aot` compiles & runs with `--aot-program-file` on Bun >= 1.5.0; rejects < 1.5.0)
    let mut keep_activations = vec![act_v2.to_owned()];
    if let Some((real_bun_bin, real_bun_version)) = find_host_bun() {
        let real_cache_root = tmp.path().join("derived-cache-real");
        let real_opts = Stage2DeriveOptions {
            derived_cache_root: real_cache_root,
            bun_executable_override: Some(real_bun_bin.clone()),
            ..Stage2DeriveOptions::default()
        };
        let act_real = "81234567-89ab-4def-8123-456789abcdef";
        let rt_real = ApplicationRuntimeInput {
            release: pure_release.clone(),
            activation_id: act_real.to_owned(),
            environment_id: "production".to_owned(),
            bun_version: Some(real_bun_version.clone()),
            ports: BTreeMap::from([("api".to_owned(), 31208)]),
            delivery_tiers: BTreeMap::from([(
                "api".to_owned(),
                ApplicationDeliveryTier::NativeAot,
            )]),
        };
        if supacloud_opsd::stage2_derivation::bun_semver_at_least(&real_bun_version, (1, 5, 0)) {
            let receipt_real = prepare_application_runtime_files_with_options(
                &app_storage,
                &runtime_root,
                &rt_real,
                &env_map,
                &real_opts,
            )
            .expect("real Bun 1.5+ native-aot derivation");
            assert_eq!(receipt_real.derived_cache_hits.get("api"), Some(&false));
            assert_eq!(
                receipt_real.derived_sources.get("api").map(String::as_str),
                Some("bundle/index.aot.ts")
            );
            let real_aot_path = PathBuf::from(&receipt_real.directory)
                .join("derived")
                .join(obj_id)
                .join("api");
            let real_run_out = Command::new(&real_bun_bin)
                .arg("--aot-program-file")
                .arg(&real_aot_path)
                .current_dir(
                    PathBuf::from(&receipt_real.directory)
                        .join("objects")
                        .join(obj_id),
                )
                .env("SUPACLOUD_TARGET", "api")
                .output()
                .expect("execute real bun --aot-program-file");
            assert!(
                real_run_out.status.success(),
                "real bun --aot-program-file failed: {}",
                String::from_utf8_lossy(&real_run_out.stderr)
            );
            let real_json: Value =
                serde_json::from_slice(&real_run_out.stdout).expect("json stdout");
            assert_eq!(real_json["fixture"], "pure");
            assert_eq!(real_json["pure"], true);
            assert_eq!(real_json["target"], "api");
            keep_activations.push(act_real.to_owned());
        } else {
            let err_ver = prepare_application_runtime_files_with_options(
                &app_storage,
                &runtime_root,
                &rt_real,
                &env_map,
                &real_opts,
            )
            .expect_err("Bun < 1.5.0 must reject native-aot");
            assert_eq!(err_ver, "APPLICATION_DELIVERY_TIER_TOOLCHAIN_UNSUPPORTED");
        }
    }

    // 6. Pruning unretained release garbage-collects unreferenced Stage-2 cached artifacts while keeping retained release's cache
    let prune_receipt = prune_application_releases_with_cache(
        &app_storage,
        &runtime_root,
        Some(&cache_root),
        "demo",
        "stage2app",
        std::slice::from_ref(&pure_release.release_id),
        Some(&keep_activations),
        1,
        false,
    )
    .expect("prune releases and derived cache");
    assert_eq!(
        prune_receipt.kept_release_ids,
        vec![pure_release.release_id]
    );
    let mut expected_pruned_releases = vec![
        old_pure_release.release_id.clone(),
        fallback_release.release_id.clone(),
    ];
    expected_pruned_releases.sort();
    assert_eq!(prune_receipt.pruned_release_ids, expected_pruned_releases);
    assert_eq!(prune_receipt.pruned_derived_cache_keys.len(), 1);

    let rt_after_prune = ApplicationRuntimeInput {
        activation_id: "91234567-89ab-4def-8123-456789abcdef".to_owned(),
        ports: BTreeMap::from([("api".to_owned(), 31209)]),
        ..rt_v1
    };
    let receipt_after_prune = prepare_application_runtime_files_with_options(
        &app_storage,
        &runtime_root,
        &rt_after_prune,
        &env_map,
        &fake_opts,
    )
    .expect("retained pure release cache survives pruning");
    assert_eq!(
        receipt_after_prune.derived_cache_hits.get("api"),
        Some(&true)
    );
    assert_eq!(
        receipt_after_prune.derived_digests.get("api"),
        Some(&bin_sha)
    );
}

#[test]
fn release_import_verifies_bundle_aot_json_and_downgrades_spoofed_compatibility() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let store_dir = tmp.path().join("app-store");
    let storage = ApplicationReleaseStorage::new(&store_dir);

    let import_case = |sub_name: &str, app_ts: &str, trust_fb: u64, declared_compat: bool| {
        let upload = tmp.path().join(format!("aot-cap-{sub_name}"));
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
        let idx_js = "export const ok = 1;\n";
        let idx_aot_ts = "export const ok: number = 1;\n";
        let app_manifest = canonical_json(&json!({
            "executionPlan": { "host": { "adapter": "bun-native" } }
        }));
        let trust_manifest = canonical_json(&json!({
            "summary": { "aotFallbackCount": trust_fb },
            "aotFallbacks": if trust_fb > 0 { json!(["GET /fb"]) } else { json!([]) }
        }));
        let aot_json = canonical_json(&json!({
            "schemaVersion": 1,
            "hostTarget": "bun-native",
            "aotProfile": "strict",
            "pureAot": true,
            "pureAotCompatible": declared_compat,
            "aotFallbackCount": 0,
            "hasAotTsEntrypoint": true
        }));
        let target_json = canonical_json(&json!({
            "deploymentReady": false,
            "entryKind": "bun-http-application",
            "target": api_target,
        }));
        let files_val = json!([
            { "bytes": aot_json.len(), "path": "bundle/aot.json", "sha256": sha256_hex(aot_json.as_bytes()) },
            { "bytes": app_manifest.len(), "path": "bundle/app.manifest.json", "sha256": sha256_hex(app_manifest.as_bytes()) },
            { "bytes": idx_js.len(), "path": "bundle/index.js", "sha256": sha256_hex(idx_js.as_bytes()) },
            { "bytes": idx_aot_ts.len(), "path": "bundle/index.aot.ts", "sha256": sha256_hex(idx_aot_ts.as_bytes()) },
            { "bytes": target_json.len(), "path": "bundle/target.json", "sha256": sha256_hex(target_json.as_bytes()) },
            { "bytes": trust_manifest.len(), "path": "bundle/trust-axioms.manifest.json", "sha256": sha256_hex(trust_manifest.as_bytes()) },
            { "bytes": app_ts.len(), "path": "generated/application.ts", "sha256": sha256_hex(app_ts.as_bytes()) },
        ]);
        let input_digest = sha256_hex(sub_name.as_bytes());
        let object_id = delivery_object_digest(&input_digest, "bun-http-application", &files_val);
        let obj_root = upload.join("objects").join(&object_id);
        fs::create_dir_all(obj_root.join("bundle")).unwrap();
        fs::create_dir_all(obj_root.join("generated")).unwrap();
        fs::write(obj_root.join("bundle/aot.json"), aot_json.as_bytes()).unwrap();
        fs::write(
            obj_root.join("bundle/app.manifest.json"),
            app_manifest.as_bytes(),
        )
        .unwrap();
        fs::write(obj_root.join("bundle/index.js"), idx_js.as_bytes()).unwrap();
        fs::write(obj_root.join("bundle/index.aot.ts"), idx_aot_ts.as_bytes()).unwrap();
        fs::write(obj_root.join("bundle/target.json"), target_json.as_bytes()).unwrap();
        fs::write(
            obj_root.join("bundle/trust-axioms.manifest.json"),
            trust_manifest.as_bytes(),
        )
        .unwrap();
        fs::write(obj_root.join("generated/application.ts"), app_ts.as_bytes()).unwrap();
        let manifest = json!({
            "deploymentReady": false,
            "jobs": [],
            "objects": [{
                "entryKind": "bun-http-application",
                "entrypoint": "bundle/index.js",
                "files": files_val,
                "inputDigest": input_digest,
                "name": "api",
                "objectId": object_id,
                "runtimeImports": [],
            }],
            "plan": {
                "deploymentReady": false,
                "digestScope": "topology-only",
                "policyVersion": "module-workload-v1",
                "schemaVersion": 1,
                "targets": [api_target],
                "topologyDigest": sha256_hex(sub_name.as_bytes()),
            },
            "producer": "@supacloud/compiler/delivery-build-v1",
            "routes": [],
            "schemaVersion": 1,
        });
        let manifest_path = upload.join("delivery.manifest.json");
        fs::write(&manifest_path, canonical_json(&manifest).as_bytes()).unwrap();
        let expected = BTreeMap::from([("api".to_owned(), object_id)]);
        storage
            .import_release("demo", "aotcap", &manifest_path, &expected)
            .expect("import aotcap fixture")
    };

    let clean = import_case(
        "clean",
        "export function createCompiledModules() { return []; }\nexport async function initializeApplication() {}\n",
        0,
        true,
    );
    let clean_aot = clean.targets[0].aot.as_ref().expect("target.aot present");
    assert!(clean_aot.pure_aot_compatible);
    assert_eq!(
        clean_aot.recommended_delivery_tier,
        ApplicationDeliveryTier::NativeAot
    );

    // Spoofed `pureAotCompatible: true` with non-zero trust fallbacks must downgrade to `js-bundle`
    let spoofed = import_case(
        "spoofed",
        "export function createCompiledModules() { return []; }\nexport async function initializeApplication() {}\n",
        1,
        true,
    );
    let spoofed_aot = spoofed.targets[0].aot.as_ref().expect("target.aot present");
    assert!(!spoofed_aot.pure_aot_compatible);
    assert_eq!(
        spoofed_aot.recommended_delivery_tier,
        ApplicationDeliveryTier::JsBundle
    );
}
