use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use supacloud_contracts::{
    DeclaredResourceBinding, DesiredScheduleSpec, ReleaseCanaryPolicy, ReleaseComponentV2,
    ReleaseScopeV2, ScheduleHttpMethod, StagedFunctionBinding, StagedMigrationPayload,
    SubmitProjectReleaseInput, PROJECT_RELEASE_APPLY_SCHEMA, RELEASE_CONTRACT_SCHEMA,
};
use supacloud_fs_authority::{
    FrontendAuthorityStore, FunctionAuthorityStore, StoredFunctionMemberEntry,
    StoredFunctionReleaseAuthority,
};
use supacloud_opsd::{
    mutation_store::{
        BoxFuture, InMemoryMutationStore, MutationPrincipal, MutationStatus, MutationStorePort,
    },
    postrust_gate::{ExpectedSchemaSurface, PostrustGateTimings, PostrustRuntimePort},
    saga_engine::{
        CanaryObservationMetrics, PlatformAdaptersPort, ReleaseSagaOrchestrator, SagaError,
    },
};
use tempfile::tempdir;

struct HealthyPostrust;

impl PostrustRuntimePort for HealthyPostrust {
    fn emit_pg_notify(&self, _project_ref: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn probe_ready(&self, _project_ref: String) -> BoxFuture<'_, Result<bool, String>> {
        Box::pin(async { Ok(true) })
    }

    fn fetch_openapi(&self, _project_ref: String) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async { Ok(json!({ "paths": {}, "definitions": {} })) })
    }

    fn send_sigusr1(&self, _project_ref: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn restart_unit(&self, _project_ref: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

type CanaryHook = Box<dyn Fn(&str) + Send + Sync>;

struct FaultDrillAdapters {
    schedules: Mutex<Vec<DesiredScheduleSpec>>,
    fail_canary: bool,
    on_canary: Option<CanaryHook>,
}

impl PlatformAdaptersPort for FaultDrillAdapters {
    fn reconcile_resource_bindings(
        &self,
        _project_ref: String,
        bindings: Vec<DeclaredResourceBinding>,
    ) -> BoxFuture<'_, Result<Vec<String>, String>> {
        Box::pin(async move { Ok(bindings.into_iter().map(|b| b.logical_name).collect()) })
    }

    fn apply_migrations(
        &self,
        _project_ref: String,
        migrations: Vec<StagedMigrationPayload>,
    ) -> BoxFuture<'_, Result<(Vec<String>, ExpectedSchemaSurface), String>> {
        Box::pin(async move {
            let names = migrations.into_iter().map(|m| m.name).collect();
            Ok((names, ExpectedSchemaSurface::default()))
        })
    }

    fn read_max_migration_version(
        &self,
        _project_ref: String,
    ) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async { Ok(None) })
    }

    fn preheat_functions(
        &self,
        _project_ref: String,
        _members: Vec<(String, String, String)>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn configure_frontend_gateway_route(
        &self,
        _project_ref: String,
        _deployment_id: String,
        _release_id: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn read_frontend_gateway_route(
        &self,
        _project_ref: String,
        _deployment_id: String,
    ) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async { Ok(None) })
    }

    fn read_schedules(
        &self,
        _project_ref: String,
    ) -> BoxFuture<'_, Result<Vec<DesiredScheduleSpec>, String>> {
        Box::pin(async move { Ok(self.schedules.lock().clone()) })
    }

    fn converge_schedules(
        &self,
        _project_ref: String,
        desired: Vec<DesiredScheduleSpec>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            *self.schedules.lock() = desired;
            Ok(())
        })
    }

    fn verify_canary(
        &self,
        project_ref: String,
        _policy: ReleaseCanaryPolicy,
    ) -> BoxFuture<'_, Result<CanaryObservationMetrics, String>> {
        Box::pin(async move {
            if let Some(hook) = &self.on_canary {
                hook(&project_ref);
            }
            if self.fail_canary {
                Ok(CanaryObservationMetrics {
                    total_requests: 50,
                    server_error_5xx: 15,
                    worker_crashes: 1,
                })
            } else {
                Ok(CanaryObservationMetrics {
                    total_requests: 50,
                    server_error_5xx: 0,
                    worker_crashes: 0,
                })
            }
        })
    }
}

fn fast_gate_timings() -> PostrustGateTimings {
    PostrustGateTimings {
        poll_delays: vec![Duration::from_millis(1)],
        sigusr1_polls: 1,
        restart_polls: 1,
        post_action_delay: Duration::from_millis(1),
    }
}

fn admin_principal() -> MutationPrincipal {
    MutationPrincipal {
        principal_type: "admin".to_owned(),
        id: "drill-operator".to_owned(),
    }
}

#[tokio::test]
async fn drill_stale_authority_superseded_blocks_clobbering_newer_release() {
    let dir = tempdir().expect("tempdir");
    let fn_dir = dir.path().join("functions");
    let web_dir = dir.path().join("web");
    let project_ref = "vxmnblbzsxzutzrjntyu";
    let sha_v1 = "1".repeat(64);
    let sha_v2 = "2".repeat(64);
    let sha_v3 = "3".repeat(64);

    let fn_store = FunctionAuthorityStore::new(&fn_dir);
    let store = Arc::new(InMemoryMutationStore::new());

    // 1. Apply baseline v1
    let orch_v1 = ReleaseSagaOrchestrator {
        mutations: store.clone(),
        functions_fs: FunctionAuthorityStore::new(&fn_dir),
        frontend_fs: FrontendAuthorityStore::new(&web_dir),
        postrust: Arc::new(HealthyPostrust),
        adapters: Arc::new(FaultDrillAdapters {
            schedules: Mutex::new(Vec::new()),
            fail_canary: false,
            on_canary: None,
        }),
        gate_timings: fast_gate_timings(),
        lease_seconds: 60,
        heartbeat_interval: Duration::from_secs(15),
    };

    let mut_v1 = "11111111-1111-4111-8111-111111111111";
    orch_v1
        .execute(
            SubmitProjectReleaseInput {
                schema: PROJECT_RELEASE_APPLY_SCHEMA.to_owned(),
                mutation_id: mut_v1.to_owned(),
                scope: ReleaseScopeV2 {
                    schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
                    release_id: "rel-v1".to_owned(),
                    source_commit: "a".repeat(40),
                    target_project_ref: project_ref.to_owned(),
                    target_environment_id: "staging".to_owned(),
                    components: vec![ReleaseComponentV2::Function {
                        slug: "orders".to_owned(),
                        artifact_sha256: sha_v1.clone(),
                    }],
                },
                expected_function_release_id: None,
                resource_bindings: Vec::new(),
                staged_migrations: Vec::new(),
                staged_functions: vec![StagedFunctionBinding {
                    slug: "orders".to_owned(),
                    version: "1".to_owned(),
                    artifact_sha256: sha_v1.clone(),
                    expected_activation_id: "absent".to_owned(),
                }],
                staged_frontend: None,
                desired_schedules: Some(vec![DesiredScheduleSpec {
                    name: "orders-cron".to_owned(),
                    slug: "orders".to_owned(),
                    cron: "*/5 * * * *".to_owned(),
                    method: ScheduleHttpMethod::Post,
                    overlap_policy: None,
                    max_attempts: None,
                    timeout_seconds: None,
                }]),
                allow_removed_functions: false,
                allow_destructive_migrations: false,
                canary: ReleaseCanaryPolicy::default(),
            },
            admin_principal(),
        )
        .await
        .expect("v1 baseline succeeds");

    let active_v1 = fn_store
        .read_active(project_ref)
        .expect("read v1")
        .expect("v1 active");

    // 2. Execute v2 where an emergency hotfix v3 supersedes the authority pointer during Canary window!
    let fn_dir_hook = fn_dir.clone();
    let hotfix_mut_id = "33333333-3333-4333-8333-333333333333";
    let v3_sha_for_hook = sha_v3.clone();
    let orch_v2 = ReleaseSagaOrchestrator {
        mutations: store.clone(),
        functions_fs: FunctionAuthorityStore::new(&fn_dir),
        frontend_fs: FrontendAuthorityStore::new(&web_dir),
        postrust: Arc::new(HealthyPostrust),
        adapters: Arc::new(FaultDrillAdapters {
            schedules: Mutex::new(Vec::new()),
            fail_canary: true,
            on_canary: Some(Box::new(move |pref| {
                let fs = FunctionAuthorityStore::new(&fn_dir_hook);
                let current = fs.read_active(pref).unwrap().unwrap();
                let mut map = BTreeMap::new();
                map.insert(
                    "orders".to_owned(),
                    StoredFunctionMemberEntry {
                        slug: "orders".to_owned(),
                        version: "3".to_owned(),
                        activation_id: hotfix_mut_id.to_owned(),
                        artifact_sha256: v3_sha_for_hook.clone(),
                    },
                );
                let v3_auth = StoredFunctionReleaseAuthority::build(
                    pref,
                    hotfix_mut_id,
                    Some(&current),
                    &"f".repeat(64),
                    map,
                )
                .unwrap();
                fs.compare_and_swap_active(Some(&current.mutation_id), &v3_auth)
                    .unwrap();
            })),
        }),
        gate_timings: fast_gate_timings(),
        lease_seconds: 60,
        heartbeat_interval: Duration::from_secs(15),
    };

    let mut_v2 = "22222222-2222-4222-8222-222222222222";
    let err = orch_v2
        .execute(
            SubmitProjectReleaseInput {
                schema: PROJECT_RELEASE_APPLY_SCHEMA.to_owned(),
                mutation_id: mut_v2.to_owned(),
                scope: ReleaseScopeV2 {
                    schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
                    release_id: "rel-v2".to_owned(),
                    source_commit: "b".repeat(40),
                    target_project_ref: project_ref.to_owned(),
                    target_environment_id: "staging".to_owned(),
                    components: vec![ReleaseComponentV2::Function {
                        slug: "orders".to_owned(),
                        artifact_sha256: sha_v2.clone(),
                    }],
                },
                expected_function_release_id: Some(active_v1.mutation_id.clone()),
                resource_bindings: Vec::new(),
                staged_migrations: Vec::new(),
                staged_functions: vec![StagedFunctionBinding {
                    slug: "orders".to_owned(),
                    version: "2".to_owned(),
                    artifact_sha256: sha_v2,
                    expected_activation_id: active_v1.members["orders"].activation_id.clone(),
                }],
                staged_frontend: None,
                desired_schedules: None,
                allow_removed_functions: false,
                allow_destructive_migrations: false,
                canary: ReleaseCanaryPolicy::default(),
            },
            admin_principal(),
        )
        .await
        .expect_err("v2 must detect superseding hotfix v3 and halt rollback");

    match err {
        SagaError::OutcomeUnknown { reason_code, .. } => {
            assert_eq!(reason_code, "STALE_AUTHORITY_SUPERSEDED");
        }
        other => panic!("expected STALE_AUTHORITY_SUPERSEDED, got {other:?}"),
    }

    // Verify hotfix v3 remains active on disk and was NEVER clobbered back to v1!
    let final_active = fn_store.read_active(project_ref).unwrap().unwrap();
    assert_eq!(final_active.mutation_id, hotfix_mut_id);
    assert_eq!(final_active.members["orders"].version, "3");
}

#[tokio::test]
async fn drill_destructive_ddl_blocked_pre_cutover_and_halts_auto_rollback_when_explicitly_approved(
) {
    let dir = tempdir().expect("tempdir");
    let fn_dir = dir.path().join("functions");
    let web_dir = dir.path().join("web");
    let project_ref = "vxmnblbzsxzutzrjntyu";

    let fn_store = FunctionAuthorityStore::new(&fn_dir);
    let v1_sha = "5".repeat(64);

    let store = Arc::new(InMemoryMutationStore::new());
    let orch = ReleaseSagaOrchestrator {
        mutations: store.clone(),
        functions_fs: FunctionAuthorityStore::new(&fn_dir),
        frontend_fs: FrontendAuthorityStore::new(&web_dir),
        postrust: Arc::new(HealthyPostrust),
        adapters: Arc::new(FaultDrillAdapters {
            schedules: Mutex::new(Vec::new()),
            fail_canary: true,
            on_canary: None,
        }),
        gate_timings: fast_gate_timings(),
        lease_seconds: 60,
        heartbeat_interval: Duration::from_secs(15),
    };

    let make_input = |mutation_id: &str, allow_destructive: bool| SubmitProjectReleaseInput {
        schema: PROJECT_RELEASE_APPLY_SCHEMA.to_owned(),
        mutation_id: mutation_id.to_owned(),
        scope: ReleaseScopeV2 {
            schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
            release_id: "rel-contract-ddl".to_owned(),
            source_commit: "c".repeat(40),
            target_project_ref: project_ref.to_owned(),
            target_environment_id: "staging".to_owned(),
            components: vec![
                ReleaseComponentV2::Function {
                    slug: "orders".to_owned(),
                    artifact_sha256: v1_sha.clone(),
                },
                ReleaseComponentV2::Migration {
                    name: "20261219020000_drop_legacy_col".to_owned(),
                },
            ],
        },
        expected_function_release_id: None,
        resource_bindings: Vec::new(),
        staged_migrations: vec![StagedMigrationPayload {
            name: "20261219020000_drop_legacy_col".to_owned(),
            version: "20261219020000".to_owned(),
            statements: vec!["ALTER TABLE public.orders DROP COLUMN legacy_col;".to_owned()],
        }],
        staged_functions: vec![StagedFunctionBinding {
            slug: "orders".to_owned(),
            version: "1".to_owned(),
            artifact_sha256: v1_sha.clone(),
            expected_activation_id: "absent".to_owned(),
        }],
        staged_frontend: None,
        desired_schedules: None,
        allow_removed_functions: false,
        allow_destructive_migrations: allow_destructive,
        canary: ReleaseCanaryPolicy::default(),
    };

    // 1. Unapproved destructive DDL is blocked before any disk pointer mutation
    let unapproved_err = orch
        .execute(
            make_input("44444444-4444-4444-8444-444444444444", false),
            admin_principal(),
        )
        .await
        .expect_err("destructive DDL without approval must fail closed");
    assert!(matches!(
        unapproved_err,
        SagaError::DestructiveMigrationBlocked(_)
    ));
    assert!(fn_store.read_active(project_ref).unwrap().is_none());

    // 2. Approved destructive DDL disables automatic code rollback on post-commit Canary breach
    let approved_id = "55555555-5555-4555-8555-555555555555";
    let approved_err = orch
        .execute(make_input(approved_id, true), admin_principal())
        .await
        .expect_err("canary failure after destructive DDL must freeze in OutcomeUnknown");
    match approved_err {
        SagaError::OutcomeUnknown { reason_code, .. } => {
            assert_eq!(
                reason_code,
                "DESTRUCTIVE_MIGRATION_MANUAL_ROLLBACK_REQUIRED"
            );
        }
        other => panic!("expected DESTRUCTIVE_MIGRATION_MANUAL_ROLLBACK_REQUIRED, got {other:?}"),
    }

    let stored = store
        .read_mutation(project_ref.to_owned(), approved_id.to_owned())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stored.status, MutationStatus::OutcomeUnknown);
}
