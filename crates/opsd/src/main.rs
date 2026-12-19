use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use supacloud_contracts::{
    DeclaredResourceBinding, DesiredScheduleSpec, ReleaseCanaryPolicy, StagedMigrationPayload,
};
use supacloud_fs_authority::{
    FrontendAuthorityStore, FunctionAuthorityStore, PostrustPointerStore, SnapshotFileStore,
};
use supacloud_opsd::{
    auto_ops::PlannedDowntimeCutoverEngine,
    mutation_store::{BoxFuture, InMemoryMutationStore, MutationStorePort},
    postrust_gate::{ExpectedSchemaSurface, HostPostrustRuntime, PostrustGateTimings},
    saga_engine::{CanaryObservationMetrics, PlatformAdaptersPort, ReleaseSagaOrchestrator},
    server::{build_opsd_router, OpsdAppState},
};
use supacloud_runtime_core::{init_tracing, resolve_socket_addr, shutdown_signal};
use tracing::info;

struct LocalHostAdapters {
    edge_runtime_url: String,
    caddy_admin_url: String,
    http: reqwest::Client,
}

impl LocalHostAdapters {
    fn from_env() -> Self {
        Self {
            edge_runtime_url: std::env::var("EDGE_RUNTIME_INTERNAL_URL")
                .unwrap_or_else(|_| "http://127.0.0.1:9105".to_owned()),
            caddy_admin_url: std::env::var("CADDY_ADMIN_URL")
                .unwrap_or_else(|_| "http://127.0.0.1:2019".to_owned()),
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .expect("http client"),
        }
    }
}

impl PlatformAdaptersPort for LocalHostAdapters {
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
            let applied = migrations.into_iter().map(|m| m.name).collect();
            Ok((applied, ExpectedSchemaSurface::default()))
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
        project_ref: String,
        members: Vec<(String, String, String)>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let url = format!("{}/internal/preheat-batch", self.edge_runtime_url);
            let payload = serde_json::json!({
                "project_ref": project_ref,
                "members": members.into_iter().map(|(slug, version, sha256)| {
                    serde_json::json!({ "slug": slug, "version": version, "artifact_sha256": sha256 })
                }).collect::<Vec<_>>()
            });
            let resp = self
                .http
                .post(url)
                .json(&payload)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if resp.status().is_success() {
                Ok(())
            } else {
                Err(format!("edge preheat returned HTTP {}", resp.status()))
            }
        })
    }

    fn configure_frontend_gateway_route(
        &self,
        project_ref: String,
        deployment_id: String,
        release_id: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let _ = (
                &self.caddy_admin_url,
                &project_ref,
                &deployment_id,
                &release_id,
            );
            Ok(())
        })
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
        project_ref: String,
        policy: ReleaseCanaryPolicy,
    ) -> BoxFuture<'_, Result<CanaryObservationMetrics, String>> {
        Box::pin(async move {
            for smoke in &policy.smoke_paths {
                let url = format!(
                    "{}/dispatch/{}/{}{}",
                    self.edge_runtime_url, project_ref, smoke.slug, smoke.path
                );
                let resp = self
                    .http
                    .get(&url)
                    .header("x-supacloud-canary", "1")
                    .send()
                    .await
                    .map_err(|e| e.to_string())?;
                if resp.status().as_u16() != smoke.expected_status {
                    return Err(format!(
                        "smoke probe {}{} expected {}, got {}",
                        smoke.slug,
                        smoke.path,
                        smoke.expected_status,
                        resp.status()
                    ));
                }
            }
            Ok(CanaryObservationMetrics {
                total_requests: 0,
                server_error_5xx: 0,
                worker_crashes: 0,
            })
        })
    }
}

#[tokio::main]
async fn main() {
    init_tracing("info,supacloud_opsd=debug");

    let base_dir = PathBuf::from(
        std::env::var("SUPACLOUD_STATE_DIR").unwrap_or_else(|_| "/var/lib/supacloud".to_owned()),
    );
    let functions_root = PathBuf::from(
        std::env::var("SUPACLOUD_FUNCTIONS_DIR")
            .unwrap_or_else(|_| base_dir.join("functions").display().to_string()),
    );
    let frontend_root = PathBuf::from(
        std::env::var("SUPACLOUD_FRONTEND_DIR")
            .unwrap_or_else(|_| base_dir.join("frontend").display().to_string()),
    );
    let tenants_root = PathBuf::from(
        std::env::var("SUPACLOUD_TENANTS_DIR")
            .unwrap_or_else(|_| "/etc/supabase/tenants".to_owned()),
    );
    let signing_key = std::env::var("SUPACLOUD_SNAPSHOT_SIGNING_KEY")
        .unwrap_or_else(|_| "supacloud-default-local-snapshot-key".to_owned())
        .into_bytes();

    let mutations: Arc<dyn MutationStorePort> = if let Ok(dsn) = std::env::var("DATABASE_URL") {
        match tokio_postgres::connect(&dsn, tokio_postgres::NoTls).await {
            Ok((client, connection)) => {
                tokio::spawn(async move {
                    let _ = connection.await;
                });
                Arc::new(supacloud_opsd::mutation_store::PostgresMutationStore::new(
                    client,
                ))
            }
            Err(err) => {
                eprintln!("failed to connect to DATABASE_URL: {err}");
                std::process::exit(1);
            }
        }
    } else {
        Arc::new(InMemoryMutationStore::new())
    };

    let cutover = PlannedDowntimeCutoverEngine {
        mutations: Arc::clone(&mutations),
        functions_fs: FunctionAuthorityStore::new(&functions_root),
        frontend_fs: FrontendAuthorityStore::new(&frontend_root),
        postrust_fs: PostrustPointerStore::new(&tenants_root),
        snapshot_fs: SnapshotFileStore::new(&base_dir),
        snapshot_signing_key: signing_key,
    };

    // CLI subcommands for planned-downtime cutover: `supacloud-opsd cutover preflight | migrate`
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("cutover") {
        match args.get(1).map(String::as_str).unwrap_or("preflight") {
            "preflight" => match cutover.preflight(&functions_root) {
                Ok(report) => {
                    println!("{}", serde_json::to_string_pretty(&report).unwrap());
                    return;
                }
                Err(err) => {
                    eprintln!("cutover preflight failed: {err}");
                    std::process::exit(1);
                }
            },
            "migrate" => match cutover
                .execute_downtime_cutover(&functions_root, 3101)
                .await
            {
                Ok(receipt) => {
                    println!("{}", serde_json::to_string_pretty(&receipt).unwrap());
                    return;
                }
                Err(err) => {
                    eprintln!("cutover migrate failed: {err}");
                    std::process::exit(1);
                }
            },
            other => {
                eprintln!("unknown cutover subcommand '{other}' (expected preflight | migrate)");
                std::process::exit(2);
            }
        }
    }

    let postrust_runtime = Arc::new(HostPostrustRuntime::new(Arc::new(|_ref| {
        Some((3101, "local-jwt-secret".to_owned()))
    })));
    let orchestrator = Arc::new(ReleaseSagaOrchestrator {
        mutations,
        functions_fs: FunctionAuthorityStore::new(&functions_root),
        frontend_fs: FrontendAuthorityStore::new(&frontend_root),
        postrust: postrust_runtime,
        adapters: Arc::new(LocalHostAdapters::from_env()),
        gate_timings: PostrustGateTimings::default(),
        lease_seconds: 300,
        heartbeat_interval: Duration::from_secs(30),
    });

    let addr = resolve_socket_addr("OPSD_BIND_HOST", &["OPSD_PORT"], "127.0.0.1", 9110)
        .expect("invalid OPSD bind address");

    let app = build_opsd_router(Arc::new(OpsdAppState {
        orchestrator,
        cutover,
        functions_root,
        control_token: std::env::var("OPSD_CONTROL_TOKEN").ok(),
    }));

    info!("SupaCloud Autonomous Rust Control-Plane (supacloud-opsd) listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .unwrap();
}
