//! Native Rust Ops Control-Plane Fault-Injection & Cutover Contract Drill
//! (`supacloud-platformd rust-ops-fault-drill`).
//!
//! Replaces legacy `scripts/run_rust_ops_fault_drill.ts` and exercises the live
//! Rust control-plane crates (`supacloud-contracts`, `supacloud-fs-authority`, `supacloud-opsd`)
//! end-to-end without requiring an external PostgreSQL cluster.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use supacloud_contracts::{
    classify_migration_rollback_safety, hash_opaque_api_key, stable_sha256, ApiPrincipalRole,
    BeforeReadBackSnapshot, ChildMutationIds, DataPlaneSnapshot, DeclaredResourceBinding,
    DesiredScheduleSpec, OpaqueKeyDigestEntry, ReleaseCanaryPolicy, ReleaseComponentV2,
    ReleaseReceiptPhase, ReleaseReceiptV2, ReleaseSagaCheckpoint, ReleaseSagaStep, ReleaseScopeV2,
    StagedFrontendBinding, StagedFunctionBinding, StagedMigrationPayload,
    SubmitProjectReleaseInput, TenantDataPlaneProjection, TenantServingStatus,
    PROJECT_RELEASE_APPLY_SCHEMA, PROJECT_RELEASE_CHECKPOINT_SCHEMA, RELEASE_CONTRACT_SCHEMA,
};
use supacloud_fs_authority::{FrontendAuthorityStore, FunctionAuthorityStore, SnapshotFileStore};
use supacloud_opsd::{
    mutation_store::{
        BeginSagaInput, BeginSagaOutcome, BoxFuture, InMemoryMutationStore, MutationPrincipal,
        MutationStoreError, MutationStorePort,
    },
    postrust_gate::{ExpectedSchemaSurface, PostrustGateTimings, PostrustRuntimePort},
    saga_engine::{
        CanaryObservationMetrics, PlatformAdaptersPort, ReleaseSagaOrchestrator, SagaError,
    },
};
use supacloud_runtime_core::rate_limit::TenantGcraRateLimiter;

struct DrillPostrust;

impl PostrustRuntimePort for DrillPostrust {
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

#[derive(Default)]
struct DrillAdapters {
    routes: Mutex<BTreeMap<(String, String), Option<String>>>,
    breach_canary: bool,
}

impl PlatformAdaptersPort for DrillAdapters {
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
            Ok((
                migrations.into_iter().map(|m| m.name).collect(),
                ExpectedSchemaSurface::default(),
            ))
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
        project_ref: String,
        deployment_id: String,
        release_id: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            self.routes
                .lock()
                .expect("routes lock")
                .insert((project_ref, deployment_id), release_id);
            Ok(())
        })
    }

    fn read_frontend_gateway_route(
        &self,
        project_ref: String,
        deployment_id: String,
    ) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async move {
            Ok(self
                .routes
                .lock()
                .expect("routes lock")
                .get(&(project_ref, deployment_id))
                .cloned()
                .flatten())
        })
    }

    fn read_schedules(
        &self,
        _project_ref: String,
    ) -> BoxFuture<'_, Result<Vec<DesiredScheduleSpec>, String>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn converge_schedules(
        &self,
        _project_ref: String,
        _desired: Vec<DesiredScheduleSpec>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn verify_canary(
        &self,
        _project_ref: String,
        _policy: ReleaseCanaryPolicy,
    ) -> BoxFuture<'_, Result<CanaryObservationMetrics, String>> {
        Box::pin(async move {
            if self.breach_canary {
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

fn require_cond(cond: bool, msg: &str) -> Result<(), String> {
    if cond {
        Ok(())
    } else {
        Err(format!("Fault drill assertion failed: {msg}"))
    }
}

pub async fn execute_rust_ops_fault_drill() -> Result<Value, String> {
    let project_ref = "vxmnblbzsxzutzrjntyu";
    let signing_key = b"supacloud-fault-drill-hmac-signing-key-32b";

    // 1. SQL Expand vs Destructive DDL rollback safety gate
    let expand = classify_migration_rollback_safety(&[
        "ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS trace_id text NULL;".to_owned(),
    ]);
    require_cond(
        expand.auto_rollback_eligible,
        "Expand DDL must be auto-rollback eligible",
    )?;
    let destructive = classify_migration_rollback_safety(&[
        "ALTER TABLE public.orders DROP COLUMN trace_id;".to_owned(),
    ]);
    require_cond(
        !destructive.auto_rollback_eligible && destructive.destructive_findings.len() == 1,
        "Destructive DROP COLUMN DDL must disable auto-rollback",
    )?;

    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let snap_store = SnapshotFileStore::new(dir.path().join("snapshots"));

    // 2. Planned-downtime quiesce fence check via signed DataPlaneSnapshot
    let mut quiesced_snap = DataPlaneSnapshot::unsigned(
        41,
        jiff::Timestamp::now().to_string(),
        true,
        BTreeMap::new(),
    );
    snap_store
        .publish_signed(&mut quiesced_snap, signing_key)
        .map_err(|e| e.to_string())?;
    let loaded_quiesced = snap_store
        .load_verified(signing_key)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "missing quiesced snapshot".to_owned())?;
    require_cond(
        loaded_quiesced.global_maintenance_quiesced,
        "Quiesced snapshot must trip maintenance quiesce fence",
    )?;

    // 3. Release Saga v2 + Canary 5xx SLO breach -> automatic CAS rollback
    let mutations: Arc<dyn MutationStorePort> = Arc::new(InMemoryMutationStore::new());
    let fn_fs = FunctionAuthorityStore::new(dir.path().join("functions"));
    let web_fs = FrontendAuthorityStore::new(dir.path().join("frontends"));
    let postrust: Arc<dyn PostrustRuntimePort> = Arc::new(DrillPostrust);
    let ok_adapters_concrete = Arc::new(DrillAdapters::default());
    let ok_adapters: Arc<dyn PlatformAdaptersPort> = ok_adapters_concrete.clone();

    let orch_v1 = ReleaseSagaOrchestrator {
        mutations: mutations.clone(),
        functions_fs: fn_fs.clone(),
        frontend_fs: web_fs.clone(),
        postrust: postrust.clone(),
        adapters: ok_adapters,
        gate_timings: PostrustGateTimings::default(),
        lease_seconds: 60,
        heartbeat_interval: Duration::from_secs(10),
    };
    let principal = MutationPrincipal {
        principal_type: "admin".to_owned(),
        id: "drill-operator".to_owned(),
    };
    let fn_v1 = "a".repeat(64);
    let web_v1 = "b".repeat(64);
    let v1_input = SubmitProjectReleaseInput {
        schema: PROJECT_RELEASE_APPLY_SCHEMA.to_owned(),
        mutation_id: "11111111-1111-4111-8111-111111111111".to_owned(),
        scope: ReleaseScopeV2 {
            schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
            release_id: "rel-drill-v1".to_owned(),
            source_commit: "0123456789abcdef0123456789abcdef01234567".to_owned(),
            target_project_ref: project_ref.to_owned(),
            target_environment_id: "staging".to_owned(),
            components: vec![
                ReleaseComponentV2::Function {
                    slug: "orders".to_owned(),
                    artifact_sha256: fn_v1.clone(),
                },
                ReleaseComponentV2::Migration {
                    name: "20261219010000_add_trace_id".to_owned(),
                },
                ReleaseComponentV2::Web {
                    artifact_sha256: web_v1.clone(),
                },
            ],
        },
        expected_function_release_id: None,
        resource_bindings: Vec::new(),
        staged_migrations: vec![StagedMigrationPayload {
            name: "20261219010000_add_trace_id".to_owned(),
            version: "20261219010000".to_owned(),
            statements: vec![
                "ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS trace_id text NULL;".to_owned(),
            ],
        }],
        staged_functions: vec![StagedFunctionBinding {
            slug: "orders".to_owned(),
            version: "1".to_owned(),
            artifact_sha256: fn_v1.clone(),
            expected_activation_id: "absent".to_owned(),
        }],
        staged_frontend: Some(StagedFrontendBinding {
            deployment_id: "web".to_owned(),
            release_id: web_v1.clone(),
            tree_sha256: web_v1.clone(),
            expected_active_release_id: "absent".to_owned(),
            expected_activation_id: "absent".to_owned(),
        }),
        desired_schedules: Some(Vec::new()),
        allow_removed_functions: false,
        allow_destructive_migrations: false,
        canary: ReleaseCanaryPolicy::default(),
    };
    let v1_out = orch_v1
        .execute(v1_input, principal.clone())
        .await
        .map_err(|e| format!("v1 release failed: {e:?}"))?;
    require_cond(
        v1_out.receipt.phase == ReleaseReceiptPhase::Reconciled,
        "Baseline v1 release must reconcile cleanly",
    )?;

    let active_fn = fn_fs
        .read_active(project_ref)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "missing v1 active function".to_owned())?;
    let active_web = web_fs
        .read_active(project_ref, "web")
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "missing v1 active web".to_owned())?;

    let breach_adapters: Arc<dyn PlatformAdaptersPort> = Arc::new(DrillAdapters {
        routes: Mutex::new(ok_adapters_concrete.routes.lock().expect("routes").clone()),
        breach_canary: true,
    });
    let orch_v2 = ReleaseSagaOrchestrator {
        mutations,
        functions_fs: fn_fs.clone(),
        frontend_fs: web_fs.clone(),
        postrust,
        adapters: breach_adapters,
        gate_timings: PostrustGateTimings::default(),
        lease_seconds: 60,
        heartbeat_interval: Duration::from_secs(10),
    };
    let fn_v2 = "c".repeat(64);
    let web_v2 = "d".repeat(64);
    let v2_input = SubmitProjectReleaseInput {
        schema: PROJECT_RELEASE_APPLY_SCHEMA.to_owned(),
        mutation_id: "22222222-2222-4222-8222-222222222222".to_owned(),
        scope: ReleaseScopeV2 {
            schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
            release_id: "rel-drill-v2".to_owned(),
            source_commit: "0123456789abcdef0123456789abcdef01234567".to_owned(),
            target_project_ref: project_ref.to_owned(),
            target_environment_id: "staging".to_owned(),
            components: vec![
                ReleaseComponentV2::Function {
                    slug: "orders".to_owned(),
                    artifact_sha256: fn_v2.clone(),
                },
                ReleaseComponentV2::Web {
                    artifact_sha256: web_v2.clone(),
                },
            ],
        },
        expected_function_release_id: Some(active_fn.mutation_id),
        resource_bindings: Vec::new(),
        staged_migrations: Vec::new(),
        staged_functions: vec![StagedFunctionBinding {
            slug: "orders".to_owned(),
            version: "2".to_owned(),
            artifact_sha256: fn_v2,
            expected_activation_id: "absent".to_owned(),
        }],
        staged_frontend: Some(StagedFrontendBinding {
            deployment_id: "web".to_owned(),
            release_id: web_v2.clone(),
            tree_sha256: web_v2,
            expected_active_release_id: active_web.release_id,
            expected_activation_id: active_web.activation_id,
        }),
        desired_schedules: Some(Vec::new()),
        allow_removed_functions: false,
        allow_destructive_migrations: false,
        canary: ReleaseCanaryPolicy::default(),
    };
    let err_v2 = orch_v2
        .execute(v2_input, principal)
        .await
        .expect_err("v2 must auto-rollback");
    require_cond(
        matches!(err_v2, SagaError::AutoRolledBack { .. }),
        "Canary breach must surface AutoRolledBack",
    )?;
    let restored_fn = fn_fs
        .read_active(project_ref)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "missing restored fn".to_owned())?;
    require_cond(
        restored_fn.members["orders"].artifact_sha256 == fn_v1,
        "CAS rollback must restore v1 function digest",
    )?;

    // 4. Signed DataPlaneSnapshot publish & verified reload
    let mut bg = BTreeMap::new();
    bg.insert("orders".to_owned(), vec!["/webhooks/*".to_owned()]);
    let mut tenants = BTreeMap::new();
    tenants.insert(
        project_ref.to_owned(),
        TenantDataPlaneProjection {
            project_ref: project_ref.to_owned(),
            status: TenantServingStatus::Active,
            postrust_port: 3101,
            rate_limit_rps: 200,
            storage_max_object_bytes: 1_073_741_824,
            opaque_keys: vec![OpaqueKeyDigestEntry {
                key_id: "k_drill".to_owned(),
                digest_sha256: hash_opaque_api_key("sb_secret_drill_token_12345"),
                role: ApiPrincipalRole::ServiceRole,
                expires_at_ms: None,
            }],
            jwks_public_keys: Vec::new(),
            background_routes: bg,
            active_function_release_id: None,
            active_frontend_release_id: Some(web_v1),
            ai_gateway_config: None,
            api_hosts: Vec::new(),
        },
    );
    let mut active_snap =
        DataPlaneSnapshot::unsigned(42, jiff::Timestamp::now().to_string(), false, tenants);
    snap_store
        .publish_signed(&mut active_snap, signing_key)
        .map_err(|e| e.to_string())?;
    let reloaded = snap_store
        .load_verified(signing_key)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "missing reloaded snapshot".to_owned())?;
    require_cond(
        reloaded.generation == 42 && !reloaded.global_maintenance_quiesced,
        "Reloaded DataPlaneSnapshot generation 42 must verify cleanly",
    )?;

    // 5. Mid-saga crash lease expiry, fencing epoch bump, stale renewal rejection, and replay
    let crash_ref = "crashmidtesttenantaa";
    let crash_store_concrete = Arc::new(InMemoryMutationStore::new());
    let crash_store: Arc<dyn MutationStorePort> = crash_store_concrete.clone();
    let crash_fn_fs = FunctionAuthorityStore::new(dir.path().join("crash-functions"));
    let crash_web_fs = FrontendAuthorityStore::new(dir.path().join("crash-frontends"));
    let crash_postrust: Arc<dyn PostrustRuntimePort> = Arc::new(DrillPostrust);
    let crash_adapters: Arc<dyn PlatformAdaptersPort> = Arc::new(DrillAdapters::default());
    let crash_principal = MutationPrincipal {
        principal_type: "admin".to_owned(),
        id: "drill-crash-operator".to_owned(),
    };
    let crash_fn_sha = "e".repeat(64);
    let crash_input = SubmitProjectReleaseInput {
        schema: PROJECT_RELEASE_APPLY_SCHEMA.to_owned(),
        mutation_id: "33333333-3333-4333-8333-333333333333".to_owned(),
        scope: ReleaseScopeV2 {
            schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
            release_id: "rel-drill-crash".to_owned(),
            source_commit: "0123456789abcdef0123456789abcdef01234567".to_owned(),
            target_project_ref: crash_ref.to_owned(),
            target_environment_id: "prod".to_owned(),
            components: vec![ReleaseComponentV2::Function {
                slug: "worker".to_owned(),
                artifact_sha256: crash_fn_sha.clone(),
            }],
        },
        expected_function_release_id: None,
        resource_bindings: Vec::new(),
        staged_migrations: Vec::new(),
        staged_functions: vec![StagedFunctionBinding {
            slug: "worker".to_owned(),
            version: "1".to_owned(),
            artifact_sha256: crash_fn_sha,
            expected_activation_id: "absent".to_owned(),
        }],
        staged_frontend: None,
        desired_schedules: Some(Vec::new()),
        allow_removed_functions: false,
        allow_destructive_migrations: false,
        canary: ReleaseCanaryPolicy::default(),
    };
    let crash_scope_sha = crash_input
        .scope
        .scope_sha256()
        .map_err(|e| e.to_string())?;
    let crash_fp = stable_sha256(&serde_json::to_value(&crash_input).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let before_snapshot = BeforeReadBackSnapshot {
        function_release_id: None,
        function_generation: 0,
        functions: Vec::new(),
        frontend: None,
        schedules: Some(Vec::new()),
        max_migration_version: None,
    };
    let before_map = serde_json::to_value(&before_snapshot)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let initial_cp = ReleaseSagaCheckpoint {
        schema: PROJECT_RELEASE_CHECKPOINT_SCHEMA.to_owned(),
        step: ReleaseSagaStep::PreflightFenced,
        scope_sha256: crash_scope_sha.clone(),
        auto_rollback_eligible: true,
        child_ids: ChildMutationIds::generate(),
        before_snapshot,
        after_snapshot: None,
        canary_deadline_iso: None,
        failure_reason_code: None,
        retained_expand_migrations: Vec::new(),
        receipt_draft: ReleaseReceiptV2 {
            schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
            release_id: crash_input.scope.release_id.clone(),
            scope_sha256: crash_scope_sha,
            phase: ReleaseReceiptPhase::Planned,
            before_read_back: Some(before_map),
            after_read_back: None,
        },
    }
    .to_verified_public_json()
    .map_err(|e| e.to_string())?;

    let initial_claim = crash_store
        .begin_and_claim_saga(BeginSagaInput {
            project_ref: crash_ref.to_owned(),
            mutation_id: crash_input.mutation_id.clone(),
            environment_id: "prod".to_owned(),
            request_fingerprint: crash_fp.clone(),
            principal: crash_principal.clone(),
            lease_owner: "crashed-opsd".to_owned(),
            lease_seconds: 60,
            initial_checkpoint: initial_cp.clone(),
        })
        .await
        .map_err(|e| format!("initial crash claim failed: {e}"))?;
    let stale_lease = match initial_claim {
        BeginSagaOutcome::Claimed { lease, .. } => lease,
        BeginSagaOutcome::ReplayTerminal(_) => {
            return Err("unexpected terminal replay on fresh crash claim".to_owned())
        }
    };
    require_cond(
        stale_lease.fencing_epoch == 1,
        "Initial saga lease must start at fencing_epoch 1",
    )?;
    let busy_err = crash_store
        .begin_and_claim_saga(BeginSagaInput {
            project_ref: crash_ref.to_owned(),
            mutation_id: "44444444-4444-4444-8444-444444444444".to_owned(),
            environment_id: "prod".to_owned(),
            request_fingerprint: crash_fp,
            principal: crash_principal.clone(),
            lease_owner: "rival-opsd".to_owned(),
            lease_seconds: 60,
            initial_checkpoint: initial_cp,
        })
        .await
        .expect_err("concurrent mutation must be fenced");
    require_cond(
        matches!(busy_err, MutationStoreError::ResourceBusy { .. }),
        "Concurrent mutation on same project must fail with ResourceBusy",
    )?;

    crash_store_concrete.force_expire_lease(crash_ref, &crash_input.mutation_id);
    let orch_crash = ReleaseSagaOrchestrator {
        mutations: crash_store.clone(),
        functions_fs: crash_fn_fs,
        frontend_fs: crash_web_fs,
        postrust: crash_postrust,
        adapters: crash_adapters,
        gate_timings: PostrustGateTimings::default(),
        lease_seconds: 60,
        heartbeat_interval: Duration::from_secs(10),
    };
    let resumed = orch_crash
        .execute(crash_input.clone(), crash_principal.clone())
        .await
        .map_err(|e| format!("resumed saga failed: {e:?}"))?;
    require_cond(
        resumed.receipt.phase == ReleaseReceiptPhase::Reconciled && !resumed.replayed,
        "Resumed post-crash saga must reach Reconciled",
    )?;
    let stale_err = crash_store
        .renew_lease_only(stale_lease, 60)
        .await
        .expect_err("stale epoch 1 lease must be rejected");
    require_cond(
        matches!(stale_err, MutationStoreError::LeaseLost(_)),
        "Stale epoch 1 lease renewal must fail with LeaseLost",
    )?;
    let crash_rec = crash_store
        .read_mutation(crash_ref.to_owned(), crash_input.mutation_id.clone())
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "missing recovered mutation record".to_owned())?;
    require_cond(
        crash_rec.fencing_epoch >= 2,
        "Recovered mutation fencing_epoch must advance >= 2",
    )?;
    let replayed = orch_crash
        .execute(crash_input, crash_principal)
        .await
        .map_err(|e| format!("idempotent replay failed: {e:?}"))?;
    require_cond(
        replayed.replayed && replayed.receipt.phase == ReleaseReceiptPhase::Reconciled,
        "Replaying completed mutation_id must return replayed=true",
    )?;

    // 6. Upstream dependency fault on tenant_faulty must not affect tenant_healthy
    let iso_healthy = "healthytenantisolata";
    let iso_faulty = "faultytenantisolatab";
    let iso_store: Arc<dyn MutationStorePort> = Arc::new(InMemoryMutationStore::new());
    let iso_fn_fs = FunctionAuthorityStore::new(dir.path().join("iso-functions"));
    let iso_web_fs = FrontendAuthorityStore::new(dir.path().join("iso-frontends"));
    let iso_postrust: Arc<dyn PostrustRuntimePort> = Arc::new(DrillPostrust);
    let iso_ok_adapters_concrete = Arc::new(DrillAdapters::default());
    let iso_ok_orch = ReleaseSagaOrchestrator {
        mutations: iso_store.clone(),
        functions_fs: iso_fn_fs.clone(),
        frontend_fs: iso_web_fs.clone(),
        postrust: iso_postrust.clone(),
        adapters: iso_ok_adapters_concrete.clone(),
        gate_timings: PostrustGateTimings::default(),
        lease_seconds: 60,
        heartbeat_interval: Duration::from_secs(10),
    };
    let iso_principal = MutationPrincipal {
        principal_type: "admin".to_owned(),
        id: "drill-iso-operator".to_owned(),
    };
    let healthy_sha = "1".repeat(64);
    let healthy_web = "2".repeat(64);
    let faulty_v1_sha = "3".repeat(64);
    let faulty_v1_web = "4".repeat(64);
    let healthy_in = SubmitProjectReleaseInput {
        schema: PROJECT_RELEASE_APPLY_SCHEMA.to_owned(),
        mutation_id: "55555555-5555-4555-8555-555555555555".to_owned(),
        scope: ReleaseScopeV2 {
            schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
            release_id: "rel-healthy-v1".to_owned(),
            source_commit: "0123456789abcdef0123456789abcdef01234567".to_owned(),
            target_project_ref: iso_healthy.to_owned(),
            target_environment_id: "prod".to_owned(),
            components: vec![
                ReleaseComponentV2::Function {
                    slug: "api".to_owned(),
                    artifact_sha256: healthy_sha.clone(),
                },
                ReleaseComponentV2::Web {
                    artifact_sha256: healthy_web.clone(),
                },
            ],
        },
        expected_function_release_id: None,
        resource_bindings: Vec::new(),
        staged_migrations: Vec::new(),
        staged_functions: vec![StagedFunctionBinding {
            slug: "api".to_owned(),
            version: "1".to_owned(),
            artifact_sha256: healthy_sha.clone(),
            expected_activation_id: "absent".to_owned(),
        }],
        staged_frontend: Some(StagedFrontendBinding {
            deployment_id: "web".to_owned(),
            release_id: healthy_web.clone(),
            tree_sha256: healthy_web.clone(),
            expected_active_release_id: "absent".to_owned(),
            expected_activation_id: "absent".to_owned(),
        }),
        desired_schedules: Some(Vec::new()),
        allow_removed_functions: false,
        allow_destructive_migrations: false,
        canary: ReleaseCanaryPolicy::default(),
    };
    let faulty_v1_in = SubmitProjectReleaseInput {
        schema: PROJECT_RELEASE_APPLY_SCHEMA.to_owned(),
        mutation_id: "66666666-6666-4666-8666-666666666666".to_owned(),
        scope: ReleaseScopeV2 {
            schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
            release_id: "rel-faulty-v1".to_owned(),
            source_commit: "0123456789abcdef0123456789abcdef01234567".to_owned(),
            target_project_ref: iso_faulty.to_owned(),
            target_environment_id: "prod".to_owned(),
            components: vec![
                ReleaseComponentV2::Function {
                    slug: "api".to_owned(),
                    artifact_sha256: faulty_v1_sha.clone(),
                },
                ReleaseComponentV2::Web {
                    artifact_sha256: faulty_v1_web.clone(),
                },
            ],
        },
        expected_function_release_id: None,
        resource_bindings: Vec::new(),
        staged_migrations: Vec::new(),
        staged_functions: vec![StagedFunctionBinding {
            slug: "api".to_owned(),
            version: "1".to_owned(),
            artifact_sha256: faulty_v1_sha.clone(),
            expected_activation_id: "absent".to_owned(),
        }],
        staged_frontend: Some(StagedFrontendBinding {
            deployment_id: "web".to_owned(),
            release_id: faulty_v1_web.clone(),
            tree_sha256: faulty_v1_web.clone(),
            expected_active_release_id: "absent".to_owned(),
            expected_activation_id: "absent".to_owned(),
        }),
        desired_schedules: Some(Vec::new()),
        allow_removed_functions: false,
        allow_destructive_migrations: false,
        canary: ReleaseCanaryPolicy::default(),
    };
    iso_ok_orch
        .execute(healthy_in, iso_principal.clone())
        .await
        .map_err(|e| format!("healthy baseline failed: {e:?}"))?;
    iso_ok_orch
        .execute(faulty_v1_in, iso_principal.clone())
        .await
        .map_err(|e| format!("faulty baseline failed: {e:?}"))?;
    let faulty_active_fn = iso_fn_fs
        .read_active(iso_faulty)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "missing faulty tenant v1 fn".to_owned())?;
    let faulty_active_web = iso_web_fs
        .read_active(iso_faulty, "web")
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "missing faulty tenant v1 web".to_owned())?;

    let iso_breach_adapters = Arc::new(DrillAdapters {
        routes: Mutex::new(
            iso_ok_adapters_concrete
                .routes
                .lock()
                .expect("iso routes")
                .clone(),
        ),
        breach_canary: true,
    });
    let iso_breach_orch = ReleaseSagaOrchestrator {
        mutations: iso_store,
        functions_fs: iso_fn_fs.clone(),
        frontend_fs: iso_web_fs.clone(),
        postrust: iso_postrust,
        adapters: iso_breach_adapters.clone(),
        gate_timings: PostrustGateTimings::default(),
        lease_seconds: 60,
        heartbeat_interval: Duration::from_secs(10),
    };
    let faulty_v2_sha = "7".repeat(64);
    let faulty_v2_web = "8".repeat(64);
    let faulty_v2_in = SubmitProjectReleaseInput {
        schema: PROJECT_RELEASE_APPLY_SCHEMA.to_owned(),
        mutation_id: "77777777-7777-4777-8777-777777777777".to_owned(),
        scope: ReleaseScopeV2 {
            schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
            release_id: "rel-faulty-v2".to_owned(),
            source_commit: "0123456789abcdef0123456789abcdef01234567".to_owned(),
            target_project_ref: iso_faulty.to_owned(),
            target_environment_id: "prod".to_owned(),
            components: vec![
                ReleaseComponentV2::Function {
                    slug: "api".to_owned(),
                    artifact_sha256: faulty_v2_sha.clone(),
                },
                ReleaseComponentV2::Web {
                    artifact_sha256: faulty_v2_web.clone(),
                },
            ],
        },
        expected_function_release_id: Some(faulty_active_fn.mutation_id),
        resource_bindings: Vec::new(),
        staged_migrations: Vec::new(),
        staged_functions: vec![StagedFunctionBinding {
            slug: "api".to_owned(),
            version: "2".to_owned(),
            artifact_sha256: faulty_v2_sha,
            expected_activation_id: "absent".to_owned(),
        }],
        staged_frontend: Some(StagedFrontendBinding {
            deployment_id: "web".to_owned(),
            release_id: faulty_v2_web.clone(),
            tree_sha256: faulty_v2_web,
            expected_active_release_id: faulty_active_web.release_id,
            expected_activation_id: faulty_active_web.activation_id,
        }),
        desired_schedules: Some(Vec::new()),
        allow_removed_functions: false,
        allow_destructive_migrations: false,
        canary: ReleaseCanaryPolicy::default(),
    };
    let faulty_err = iso_breach_orch
        .execute(faulty_v2_in, iso_principal)
        .await
        .expect_err("faulty v2 must roll back");
    require_cond(
        matches!(faulty_err, SagaError::AutoRolledBack { .. }),
        "Faulty tenant v2 canary breach must auto-rollback",
    )?;
    let faulty_after = iso_fn_fs
        .read_active(iso_faulty)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "missing restored faulty tenant fn".to_owned())?;
    let healthy_after = iso_fn_fs
        .read_active(iso_healthy)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "missing healthy tenant fn".to_owned())?;
    let healthy_web_after = iso_web_fs
        .read_active(iso_healthy, "web")
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "missing healthy tenant web".to_owned())?;
    let healthy_route = iso_breach_adapters
        .routes
        .lock()
        .expect("routes")
        .get(&(iso_healthy.to_owned(), "web".to_owned()))
        .cloned()
        .flatten();
    require_cond(
        faulty_after.members["api"].artifact_sha256 == faulty_v1_sha
            && healthy_after.members["api"].artifact_sha256 == healthy_sha
            && healthy_web_after.release_id == healthy_web
            && healthy_route.as_deref() == Some(healthy_web.as_str()),
        "Healthy tenant digests and gateway routes must remain intact during faulty tenant rollback",
    )?;

    // 7. Multi-tenant noisy-neighbor GCRA fair-share fence
    let limiter = TenantGcraRateLimiter::new();
    let mut noisy_shed = 0usize;
    let mut quiet_admitted = 0usize;
    let mut quiet_idx = 0usize;
    for i in 0..200 {
        if !limiter.check_rps("tenant-noisy", 10) {
            noisy_shed += 1;
        }
        if i % 13 == 0 && quiet_idx < 15 {
            quiet_idx += 1;
            if limiter.check_rps("tenant-quiet", 20) {
                quiet_admitted += 1;
            }
        }
    }
    while quiet_idx < 15 {
        quiet_idx += 1;
        if limiter.check_rps("tenant-quiet", 20) {
            quiet_admitted += 1;
        }
    }
    require_cond(
        noisy_shed >= 180 && quiet_admitted == 15,
        &format!(
            "Noisy-neighbor fence failed: noisy_shed={noisy_shed}, quiet_admitted={quiet_admitted}"
        ),
    )?;

    // 8. Multi-node zero-middleware cluster CAS GC & sub-100ms WAL slot handoff
    crate::cluster_fault_drill::execute_cluster_resilience_stage().await?;

    Ok(json!({
        "ok": true,
        "drill": "supacloud.rust-ops-fault-drill.v1",
        "verified_stages": [
            "sql_rollback_safety_gate",
            "downtime_quiesce_fence",
            "canary_5xx_auto_cas_rollback",
            "signed_snapshot_publish_and_gateway_reload",
            "crash_mid_saga_fencing_and_replay_recovery",
            "upstream_dependency_fault_fail_closed_isolation",
            "multi_tenant_noisy_neighbor_fair_share_fence",
            "zero_middleware_cluster_cas_gc_and_sub100ms_handoff",
        ],
    }))
}

pub async fn run_rust_ops_fault_drill_cli(_args: &[String]) -> Result<(), String> {
    let report = execute_rust_ops_fault_drill().await?;
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fault_drill_executes_all_eight_stages_cleanly() {
        let res = execute_rust_ops_fault_drill().await.unwrap();
        assert_eq!(res.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(
            res.get("verified_stages")
                .and_then(Value::as_array)
                .map(Vec::len),
            Some(8)
        );
    }
}
