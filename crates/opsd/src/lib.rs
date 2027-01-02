#![forbid(unsafe_code)]

pub mod application_lifecycle;
pub mod application_release;
pub mod application_runtime;
pub mod application_tar_zst;
pub mod auto_ops;
pub mod control_reconcilers;
pub mod dataplane_runtime;
pub use tokio_postgres;
pub mod entry;
pub mod frontend_activation;
pub mod frontend_archive_cutover;
pub mod frontend_release;
pub mod mutation_store;
pub mod platform_backup;
pub mod platform_backup_routes;
pub mod platform_maintenance;
pub mod postrust_attestation;
pub mod postrust_gate;
pub mod postrust_watchdog;
pub mod pre_cutover_hook;
pub mod privileged_helpers;
pub mod process_identity;
pub mod process_supervisor;
pub mod release_routes;
pub mod runtime_routes;
pub mod saga_engine;
pub mod server;
pub mod stage2_derivation;
mod stage2_derivation_scanner;
pub mod sveltekit_runtime;
pub mod systemd_broker;
pub mod systemd_templates;
pub mod tar_zst;
pub mod tenant_runtime;
pub mod tenant_runtime_env;
pub mod tenant_runtime_sql;

#[cfg(test)]
mod tests {
    use crate::auto_ops::PlannedDowntimeCutoverEngine;
    use crate::mutation_store::{
        BoxFuture, InMemoryMutationStore, MutationPrincipal, MutationStatus, MutationStorePort,
    };
    use crate::postrust_gate::{
        await_postrust_schema_convergence, parse_proc_stat_starttime, ExpectedSchemaSurface,
        PostrustGateTimings, PostrustReloadTier, PostrustRuntimePort,
    };
    use crate::saga_engine::{
        CanaryObservationMetrics, PlatformAdaptersPort, ReleaseSagaOrchestrator, SagaError,
    };
    use crate::server::OPSD_ROUTES;
    use parking_lot::Mutex;
    use serde_json::{json, Value};
    use std::collections::{BTreeMap, BTreeSet};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;
    use supacloud_contracts::{
        DeclaredResourceBinding, DesiredScheduleSpec, ReleaseCanaryPolicy, ReleaseComponentV2,
        ReleaseReceiptPhase, ReleaseScopeV2, StagedFrontendBinding, StagedFunctionBinding,
        StagedMigrationPayload, SubmitProjectReleaseInput, PROJECT_RELEASE_APPLY_SCHEMA,
        RELEASE_CONTRACT_SCHEMA,
    };
    use supacloud_fs_authority::{
        FrontendAuthorityStore, FunctionAuthorityStore, PostrustPointerStore, SnapshotFileStore,
    };
    use tempfile::tempdir;

    #[test]
    fn manifest_routes_cover_every_registered_route() {
        let source = include_str!("server.rs");
        let mut registered = Vec::new();
        for chunk in source.split(".route(").skip(1) {
            let Some(rest) = chunk.trim_start().strip_prefix('"') else {
                continue;
            };
            if let Some(end) = rest.find('"') {
                let raw = &rest[..end];
                if raw.starts_with('/') {
                    let normalized = raw
                        .replace("{ref}", ":ref")
                        .replace("{mutation_id}", ":mutation_id")
                        .replace("{action}", ":action")
                        .replace("{backup_id}", ":backup_id");
                    registered.push(normalized);
                }
            }
        }
        assert!(!registered.is_empty());
        for path in registered {
            assert!(
                OPSD_ROUTES.iter().any(|r| r.ends_with(&format!(" {path}"))),
                "missing route {path} in OPSD_ROUTES"
            );
        }
    }

    #[test]
    fn proc_stat_parser_handles_comm_with_spaces_and_parens() {
        let sample = "4242 (postrust (work)) S 1 4242 4242 0 -1 4194304 120 0 0 0 10 5 0 0 20 0 4 0 987654321 123456 500";
        assert_eq!(parse_proc_stat_starttime(sample), Some(987_654_321));
    }

    struct MockPostrust {
        pool_wedged_until_restart: bool,
        notify_converges: bool,
        sigusr1_converges: bool,
        restarted: AtomicUsize,
        sigusr1_sent: AtomicUsize,
    }

    impl PostrustRuntimePort for MockPostrust {
        fn emit_pg_notify(&self, _project_ref: String) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }

        fn probe_ready(&self, _project_ref: String) -> BoxFuture<'_, Result<bool, String>> {
            Box::pin(async move {
                Ok(!(self.pool_wedged_until_restart && self.restarted.load(Ordering::SeqCst) == 0))
            })
        }

        fn fetch_openapi(&self, _project_ref: String) -> BoxFuture<'_, Result<Value, String>> {
            Box::pin(async move {
                let converged = self.notify_converges
                    || (self.sigusr1_converges && self.sigusr1_sent.load(Ordering::SeqCst) > 0)
                    || self.restarted.load(Ordering::SeqCst) > 0;
                if converged {
                    Ok(json!({
                        "paths": {
                            "/orders": {},
                            "/rpc/accept_order": {}
                        },
                        "definitions": {
                            "orders": {
                                "properties": {
                                    "id": {},
                                    "audit_tag": {}
                                }
                            }
                        }
                    }))
                } else {
                    Ok(
                        json!({ "paths": { "/orders": {} }, "definitions": { "orders": { "properties": { "id": {} } } } }),
                    )
                }
            })
        }

        fn send_sigusr1(&self, _project_ref: String) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                self.sigusr1_sent.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        }

        fn restart_unit(&self, _project_ref: String) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                self.restarted.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
        }
    }

    #[tokio::test]
    async fn postrust_gate_escalates_from_notify_to_sigusr1_and_unit_restart() {
        let mut expected = ExpectedSchemaSurface::default();
        expected.tables.insert(
            "orders".to_owned(),
            BTreeSet::from(["id".to_owned(), "audit_tag".to_owned()]),
        );
        expected.rpcs.insert("accept_order".to_owned());

        let fast_timings = PostrustGateTimings {
            poll_delays: vec![Duration::from_millis(1), Duration::from_millis(1)],
            sigusr1_polls: 2,
            restart_polls: 2,
            post_action_delay: Duration::from_millis(1),
        };

        let mock_sig = MockPostrust {
            pool_wedged_until_restart: false,
            notify_converges: false,
            sigusr1_converges: true,
            restarted: AtomicUsize::new(0),
            sigusr1_sent: AtomicUsize::new(0),
        };
        let r1 = await_postrust_schema_convergence("proj1", &expected, &mock_sig, &fast_timings)
            .await
            .expect("SIGUSR1 should converge");
        assert_eq!(r1.tier_used, PostrustReloadTier::SigUsr1);
        assert_eq!(mock_sig.restarted.load(Ordering::SeqCst), 0);

        let mock_wedge = MockPostrust {
            pool_wedged_until_restart: true,
            notify_converges: false,
            sigusr1_converges: false,
            restarted: AtomicUsize::new(0),
            sigusr1_sent: AtomicUsize::new(0),
        };
        let r2 = await_postrust_schema_convergence("proj1", &expected, &mock_wedge, &fast_timings)
            .await
            .expect("restart should heal wedged pool");
        assert_eq!(r2.tier_used, PostrustReloadTier::UnitRestart);
        assert_eq!(mock_wedge.restarted.load(Ordering::SeqCst), 1);
    }

    #[derive(Default)]
    struct MockAdapters {
        live_routes: Mutex<BTreeMap<(String, String), Option<String>>>,
        schedules: Mutex<Vec<DesiredScheduleSpec>>,
        fail_canary: bool,
    }

    impl PlatformAdaptersPort for MockAdapters {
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
            project_ref: String,
            deployment_id: String,
            release_id: Option<String>,
        ) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                self.live_routes
                    .lock()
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
                    .live_routes
                    .lock()
                    .get(&(project_ref, deployment_id))
                    .cloned()
                    .flatten())
            })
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
            _project_ref: String,
            _policy: ReleaseCanaryPolicy,
        ) -> BoxFuture<'_, Result<CanaryObservationMetrics, String>> {
            Box::pin(async move {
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

    struct TestReleaseFixture<'a> {
        mutation_id: &'a str,
        release_id: &'a str,
        expected_fn_rel: Option<String>,
        expected_web_rel: &'a str,
        expected_web_act: &'a str,
        fn_version: &'a str,
        fn_sha: &'a str,
        web_sha: &'a str,
    }

    fn build_release_input(spec: TestReleaseFixture<'_>) -> SubmitProjectReleaseInput {
        SubmitProjectReleaseInput {
            schema: PROJECT_RELEASE_APPLY_SCHEMA.to_owned(),
            mutation_id: spec.mutation_id.to_owned(),
            scope: ReleaseScopeV2 {
                schema: RELEASE_CONTRACT_SCHEMA.to_owned(),
                release_id: spec.release_id.to_owned(),
                source_commit: "a".repeat(40),
                target_project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
                target_environment_id: "production".to_owned(),
                components: vec![
                    ReleaseComponentV2::Function {
                        slug: "api".to_owned(),
                        artifact_sha256: spec.fn_sha.to_owned(),
                    },
                    ReleaseComponentV2::Migration {
                        name: "20261219080000_add_notes".to_owned(),
                    },
                    ReleaseComponentV2::Web {
                        artifact_sha256: spec.web_sha.to_owned(),
                    },
                ],
            },
            expected_function_release_id: spec.expected_fn_rel,
            resource_bindings: Vec::new(),
            staged_migrations: vec![StagedMigrationPayload {
                name: "20261219080000_add_notes".to_owned(),
                version: "20261219080000".to_owned(),
                statements: vec![
                    "ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS notes text;".to_owned(),
                ],
            }],
            staged_functions: vec![StagedFunctionBinding {
                slug: "api".to_owned(),
                version: spec.fn_version.to_owned(),
                artifact_sha256: spec.fn_sha.to_owned(),
                expected_activation_id: "absent".to_owned(),
            }],
            staged_frontend: Some(StagedFrontendBinding {
                deployment_id: "web".to_owned(),
                release_id: spec.web_sha.to_owned(),
                tree_sha256: spec.web_sha.to_owned(),
                expected_active_release_id: spec.expected_web_rel.to_owned(),
                expected_activation_id: spec.expected_web_act.to_owned(),
            }),
            desired_schedules: Some(Vec::new()),
            allow_removed_functions: false,
            allow_destructive_migrations: false,
            canary: ReleaseCanaryPolicy::default(),
        }
    }

    #[tokio::test]
    async fn saga_executes_full_release_and_auto_rolls_back_on_canary_breach() {
        let dir = tempdir().expect("tempdir");
        let store = Arc::new(InMemoryMutationStore::new());
        let fn_fs = FunctionAuthorityStore::new(dir.path().join("functions"));
        let web_fs = FrontendAuthorityStore::new(dir.path().join("frontend"));
        let postrust = Arc::new(MockPostrust {
            pool_wedged_until_restart: false,
            notify_converges: true,
            sigusr1_converges: true,
            restarted: AtomicUsize::new(0),
            sigusr1_sent: AtomicUsize::new(0),
        });
        let adapters_v1 = Arc::new(MockAdapters::default());

        let orch_v1 = ReleaseSagaOrchestrator {
            mutations: store.clone(),
            functions_fs: fn_fs.clone(),
            frontend_fs: web_fs.clone(),
            postrust: postrust.clone(),
            adapters: adapters_v1.clone(),
            gate_timings: PostrustGateTimings::default(),
            lease_seconds: 60,
            heartbeat_interval: Duration::from_secs(10),
        };

        let principal = MutationPrincipal {
            principal_type: "project".to_owned(),
            id: "cli-user".to_owned(),
        };

        let mut_v1 = "11111111-1111-4111-8111-111111111111";
        let sha_fn1 = "1".repeat(64);
        let sha_web1 = "2".repeat(64);
        let input_v1 = build_release_input(TestReleaseFixture {
            mutation_id: mut_v1,
            release_id: "rel-v1",
            expected_fn_rel: None,
            expected_web_rel: "absent",
            expected_web_act: "absent",
            fn_version: "1",
            fn_sha: &sha_fn1,
            web_sha: &sha_web1,
        });
        let res_v1 = orch_v1
            .execute(input_v1.clone(), principal.clone())
            .await
            .expect("v1 release must succeed");
        assert_eq!(res_v1.receipt.phase, ReleaseReceiptPhase::Reconciled);
        assert!(!res_v1.replayed);

        let replay_v1 = orch_v1
            .execute(input_v1, principal.clone())
            .await
            .expect("replay v1");
        assert!(replay_v1.replayed);

        let active_fn_v1 = fn_fs
            .read_active("vxmnblbzsxzutzrjntyu")
            .unwrap()
            .expect("v1 fn active");
        let active_web_v1 = web_fs
            .read_active("vxmnblbzsxzutzrjntyu", "web")
            .unwrap()
            .expect("v1 web active");

        let adapters_v2 = Arc::new(MockAdapters {
            live_routes: Mutex::new(adapters_v1.live_routes.lock().clone()),
            schedules: Mutex::new(Vec::new()),
            fail_canary: true,
        });
        let orch_v2 = ReleaseSagaOrchestrator {
            mutations: store.clone(),
            functions_fs: fn_fs.clone(),
            frontend_fs: web_fs.clone(),
            postrust,
            adapters: adapters_v2,
            gate_timings: PostrustGateTimings::default(),
            lease_seconds: 60,
            heartbeat_interval: Duration::from_secs(10),
        };

        let mut_v2 = "22222222-2222-4222-8222-222222222222";
        let sha_fn2 = "3".repeat(64);
        let sha_web2 = "4".repeat(64);
        let input_v2 = build_release_input(TestReleaseFixture {
            mutation_id: mut_v2,
            release_id: "rel-v2",
            expected_fn_rel: Some(active_fn_v1.mutation_id.clone()),
            expected_web_rel: &active_web_v1.release_id,
            expected_web_act: &active_web_v1.activation_id,
            fn_version: "2",
            fn_sha: &sha_fn2,
            web_sha: &sha_web2,
        });

        let err_v2 = orch_v2
            .execute(input_v2, principal)
            .await
            .expect_err("v2 must trigger auto-rollback");
        assert!(matches!(err_v2, SagaError::AutoRolledBack { .. }));

        let restored_fn = fn_fs
            .read_active("vxmnblbzsxzutzrjntyu")
            .unwrap()
            .expect("restored fn");
        assert_eq!(restored_fn.members["api"].version, "1");
        assert_eq!(restored_fn.members["api"].artifact_sha256, sha_fn1);

        let restored_web = web_fs
            .read_active("vxmnblbzsxzutzrjntyu", "web")
            .unwrap()
            .expect("restored web");
        assert_eq!(restored_web.release_id, sha_web1);

        let stored_mut_v2 = store
            .read_mutation("vxmnblbzsxzutzrjntyu".to_owned(), mut_v2.to_owned())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored_mut_v2.status, MutationStatus::FailedTerminal);
        assert_eq!(
            stored_mut_v2.failure_code.as_deref(),
            Some("RELEASE_AUTO_ROLLED_BACK")
        );
    }

    #[tokio::test]
    async fn planned_downtime_cutover_fences_inflight_mutations_and_signs_snapshot() {
        let dir = tempdir().expect("tempdir");
        let store = Arc::new(InMemoryMutationStore::new());
        let fn_fs = FunctionAuthorityStore::new(dir.path().join("functions"));
        let web_fs = FrontendAuthorityStore::new(dir.path().join("frontend"));
        let pr_fs = PostrustPointerStore::new(dir.path().join("tenants"));
        let snap_fs = SnapshotFileStore::new(dir.path().join("state"));

        std::fs::create_dir_all(dir.path().join("functions/vxmnblbzsxzutzrjntyu")).unwrap();
        std::fs::create_dir_all(dir.path().join("tenants")).unwrap();
        std::fs::write(
            dir.path().join("tenants/vxmnblbzsxzutzrjntyu.env"),
            "SUPABASE_PUBLISHABLE_KEY=sb_publishable_cutover_key\nSUPABASE_SECRET_KEY=sb_secret_cutover_key\n",
        )
        .unwrap();
        let signing_key = b"cutover-hmac-signing-secret-2026-prod".to_vec();

        let cutover = PlannedDowntimeCutoverEngine {
            mutations: store,
            functions_fs: fn_fs,
            frontend_fs: web_fs,
            postrust_fs: pr_fs,
            snapshot_fs: snap_fs.clone(),
            snapshot_signing_key: signing_key.clone(),
            tenants_root: dir.path().join("tenants"),
        };

        let receipt = cutover
            .execute_downtime_cutover(&dir.path().join("functions"), 3101)
            .await
            .expect("downtime cutover should succeed");
        assert!(receipt.downtime_mode);
        assert_eq!(
            receipt.migrated_projects,
            vec!["vxmnblbzsxzutzrjntyu".to_owned()]
        );

        let loaded_snap = snap_fs
            .load_verified(&signing_key)
            .unwrap()
            .expect("signed snapshot present");
        assert!(!loaded_snap.global_maintenance_quiesced);
        let tenant = loaded_snap
            .tenants
            .get("vxmnblbzsxzutzrjntyu")
            .expect("tenant projection present");
        assert_eq!(tenant.opaque_keys.len(), 2);
    }

    #[test]
    fn renders_backup_restore_drill_and_saga_prometheus_metrics() {
        let dir = tempdir().unwrap();
        let backup_root = dir.path().join("backups");
        let snap_ts_ms: i64 = 1_766_700_000_000;
        let snap_id = crate::platform_backup::snapshot_id_for_ms(snap_ts_ms).unwrap();
        std::fs::create_dir_all(backup_root.join(&snap_id)).unwrap();
        std::fs::write(
            backup_root.join(&snap_id).join("manifest.json"),
            r#"{"schema":"supacloud.platform-backup.v1"}"#,
        )
        .unwrap();

        let receipt_path = dir.path().join("latest-restore-drill-receipt.json");
        std::fs::write(
            &receipt_path,
            r#"{"status":"confirmed","completed_at_epoch_seconds":1766700010}"#,
        )
        .unwrap();

        let rendered = crate::server::render_opsd_prometheus_metrics(
            &backup_root,
            &receipt_path,
            snap_ts_ms + 120_000,
        );
        assert!(rendered.contains("supacloud_backup_inventory_available 1"));
        assert!(rendered.contains("supacloud_backup_latest_success_age_seconds 120"));
        assert!(rendered.contains("supacloud_restore_drill_last_status{status=\"succeeded\"} 1"));
        assert!(rendered.contains("supacloud_restore_drill_last_status{status=\"failed\"} 0"));
        assert!(rendered
            .contains("supacloud_restore_drill_last_completed_timestamp_seconds 1766700010"));
        assert!(
            rendered.contains("supacloud_release_saga_executions_total{outcome=\"reconciled\"}")
        );
        assert!(rendered.contains("supacloud_release_saga_outcome_unknown_active"));
    }
}
