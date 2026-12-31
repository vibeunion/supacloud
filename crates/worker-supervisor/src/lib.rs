#![forbid(unsafe_code)]

pub mod async_scheduler;
pub mod cluster_sync;
pub mod cron;
pub mod crypto;
pub mod egress_policy;
pub mod hotpath_admission;
pub mod log_pipeline;
pub mod notification_batch;
pub mod outbox_relay;
pub mod platform_workers;
pub mod poller_wakeup;
pub mod pool;
pub mod server;

/// Canonical host UNIX Domain Socket path shared between `supacloud-worker-supervisor.service`
/// (`RuntimeDirectory=supacloud`) and isolated project/application Worker units.
pub const DEFAULT_WORKER_SUPERVISOR_UDS_PATH: &str = "/run/supacloud/worker-supervisor.sock";

pub fn resolve_worker_supervisor_uds_path_from_env(
    raw_env: Option<&str>,
    default_runtime_dir_exists: bool,
) -> Option<std::path::PathBuf> {
    if let Some(trimmed) = raw_env.map(str::trim).filter(|s| !s.is_empty()) {
        if matches!(
            trimmed.to_ascii_lowercase().as_str(),
            "off" | "none" | "disabled" | "false" | "0"
        ) {
            return None;
        }
        return Some(std::path::PathBuf::from(trimmed));
    }
    if default_runtime_dir_exists {
        Some(std::path::PathBuf::from(DEFAULT_WORKER_SUPERVISOR_UDS_PATH))
    } else {
        None
    }
}

pub fn resolve_worker_supervisor_uds_mode(
    raw_mode_env: Option<&str>,
    has_internal_token: bool,
) -> u32 {
    if let Some(trimmed) = raw_mode_env.map(str::trim).filter(|s| !s.is_empty()) {
        let stripped = trimmed.strip_prefix("0o").unwrap_or(trimmed);
        if let Ok(parsed) = u32::from_str_radix(stripped, 8) {
            if parsed > 0 && parsed <= 0o777 {
                return parsed;
            }
        }
    }
    if has_internal_token {
        0o666
    } else {
        0o660
    }
}

pub fn is_worker_supervisor_tcp_disabled(raw_env: Option<&str>) -> bool {
    raw_env
        .map(str::trim)
        .is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

pub async fn run_worker_supervisor_from_env() {
    use std::sync::Arc;
    use std::time::Duration;
    use supacloud_runtime_core::lifecycle::DaemonLifecycle;
    use supacloud_runtime_core::{init_tracing, resolve_socket_addr, shutdown_signal};

    init_tracing("info,supacloud_worker_supervisor=debug");
    let _ = supacloud_runtime_core::observability::global_prometheus_handle();
    let lifecycle = DaemonLifecycle::new();

    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .expect("http client");

    let compat_window = pool::RuntimeCompatWindow::from_env()
        .expect("invalid EDGE_RUNTIME_*_COMPAT_EPOCH configuration");
    let pool = Arc::new(
        pool::WorkerPoolSupervisor::new(
            8,
            32,
            256 * 1024 * 1024,
            Duration::from_secs(5),
            Arc::new(pool::OsSignalWorkerDriver { http: http.clone() }),
        )
        .with_compat_window(compat_window),
    );

    let bun_worker_url = std::env::var("BUN_EDGE_WORKER_INTERNAL_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:9005".to_owned());
    let bun_worker_tcp_fallback_url = if std::env::var("BUN_EDGE_WORKER_TCP_FALLBACK")
        .ok()
        .is_some_and(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes"
            )
        }) {
        std::env::var("BUN_EDGE_WORKER_TCP_URL")
            .ok()
            .filter(|value| !value.trim().is_empty())
    } else {
        None
    };
    let secret_bytes = supacloud_runtime_core::security::resolve_required_or_ephemeral_secret(
        "WORKER_SUPERVISOR_INTERNAL_TOKEN",
        &["SUPACLOUD_INTERNAL_AUTH_TOKEN", "MASTER_TOKEN"],
    );
    let internal_token = Some(String::from_utf8_lossy(&secret_bytes).into_owned());

    let addr = resolve_socket_addr(
        "WORKER_SUPERVISOR_BIND_HOST",
        &["WORKER_SUPERVISOR_PORT"],
        "127.0.0.1",
        9114,
    )
    .expect("invalid WORKER_SUPERVISOR bind address");

    let maybe_mesh_pair =
        supacloud_runtime_core::cluster_mesh::PeerMeshNode::from_env_optional("worker-supervisor");
    let active_mesh = maybe_mesh_pair.as_ref().map(|(m, _)| Arc::clone(m));
    let cas_explicitly_enabled = std::env::var("SUPACLOUD_CLUSTER_CAS_ENABLED")
        .ok()
        .is_some_and(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        });
    let cluster_sync = if maybe_mesh_pair.is_some() || cas_explicitly_enabled {
        let cluster_write_pool = std::env::var("SUPACLOUD_CLUSTER_DATABASE_URL")
            .or_else(|_| std::env::var("META_DATABASE_URL"))
            .or_else(|_| std::env::var("DATABASE_URL"))
            .ok()
            .filter(|s| !s.trim().is_empty())
            .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(&u, 2).ok());
        let cluster_read_pool = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(&u, 2).ok());
        let (mesh_opt, bind_opt) = match maybe_mesh_pair {
            Some((m, b)) => (Some(m), Some(b)),
            None => (None, None),
        };
        if let (Some(ref mesh), Some(ref mesh_bind)) = (&mesh_opt, &bind_opt) {
            if let Ok(mesh_listener) = tokio::net::TcpListener::bind(mesh_bind).await {
                tracing::info!(
                    node_id = %mesh.node_id(),
                    region = ?mesh.region(),
                    bind = %mesh_bind,
                    advertise = %mesh.advertise_addr(),
                    "supacloud-worker-supervisor cluster peer mesh active"
                );
                let cancel = lifecycle.child_token();
                let mesh_srv = Arc::clone(mesh);
                lifecycle.spawn(async move {
                    mesh_srv.serve_tcp_listener(mesh_listener, cancel).await;
                });
                if let Some(ref wp) = cluster_write_pool {
                    let discovery = Arc::new(
                        supacloud_runtime_core::cluster_mesh::PostgresClusterDiscovery::new(
                            wp.clone(),
                            cluster_read_pool.clone(),
                            15_000,
                        ),
                    );
                    mesh.spawn_discovery_loop(
                        discovery,
                        Duration::from_secs(3),
                        lifecycle.child_token(),
                    );
                }
            }
        }
        cluster_write_pool.map(|wp| {
            let cas = supacloud_runtime_core::cluster_cas::LocalCasMaterializer::new(Arc::new(
                supacloud_runtime_core::cluster_cas::PostgresClusterCasStore::new(
                    wp,
                    cluster_read_pool,
                ),
            ));
            let functions_root = std::path::PathBuf::from(
                std::env::var("SUPACLOUD_FUNCTIONS_DIR")
                    .or_else(|_| std::env::var("EDGE_FUNCTIONS_DIR"))
                    .unwrap_or_else(|_| "/opt/supacloud/functions".to_owned()),
            );
            cluster_sync::WorkerClusterSync::new(functions_root, mesh_opt, cas)
        })
    } else {
        None
    };

    let scheduler_metrics = Arc::new(async_scheduler::AsyncSchedulerMetrics::default());
    let task_aborts = Arc::new(async_scheduler::ActiveTaskAbortRegistry::default());
    let poller_coordinator = Arc::new(poller_wakeup::AdaptivePollerCoordinator::new());
    let scheduler_runtime =
        async_scheduler::AsyncSchedulerConfig::from_env(&bun_worker_url).map(|cfg| {
            let rt = async_scheduler::AsyncSchedulerRuntime::new(
                cfg,
                pool.clone(),
                scheduler_metrics.clone(),
                task_aborts.clone(),
            );
            rt.attach_cluster_sync(cluster_sync.clone());
            rt
        });

    let _platform_workers =
        platform_workers::spawn_platform_heavy_workers_from_env(lifecycle.token());
    let log_pipeline_runtime = log_pipeline::LogPipelineConfig::from_env().map(|cfg| {
        let rt = log_pipeline::LogPipelineRuntime::new(cfg, lifecycle.clone());
        rt.spawn();
        rt
    });

    let has_auth_token = internal_token.is_some();
    let http_state = Arc::new(server::SupervisorHttpState {
        pool,
        bun_worker_url,
        bun_worker_tcp_fallback_url,
        http,
        scheduler_metrics,
        task_aborts,
        scheduler_runtime: scheduler_runtime.clone(),
        log_pipeline_metrics: log_pipeline_runtime.as_ref().map(|r| r.metrics.clone()),
        poller_coordinator,
        bounded_admission: Arc::new(hotpath_admission::BoundedAdmissionController::default()),
        internal_token,
    });
    if let Some(mesh) = active_mesh {
        http_state.attach_cluster_mesh(mesh);
    }
    if let Some(ref rt) = scheduler_runtime {
        rt.spawn();
    }
    let app = server::build_supervisor_router_with_cluster_sync(http_state, cluster_sync);

    let disable_tcp = is_worker_supervisor_tcp_disabled(
        std::env::var("WORKER_SUPERVISOR_DISABLE_TCP")
            .ok()
            .as_deref(),
    );

    #[cfg(unix)]
    let uds_task = {
        let env_uds = std::env::var("WORKER_SUPERVISOR_UDS_PATH").ok();
        let default_dir_ready = std::path::Path::new("/run/supacloud").is_dir() || disable_tcp;
        let uds_mode = resolve_worker_supervisor_uds_mode(
            std::env::var("WORKER_SUPERVISOR_UDS_MODE").ok().as_deref(),
            has_auth_token,
        );
        resolve_worker_supervisor_uds_path_from_env(env_uds.as_deref(), default_dir_ready).map(
            |sock| {
                let uds_listener =
                    supacloud_runtime_core::uds::bind_unix_socket_with_mode(&sock, uds_mode)
                        .expect("failed to bind WORKER_SUPERVISOR_UDS_PATH");
                tracing::info!(
                    "supacloud-worker-supervisor UDS listener bound at {} (mode {:04o})",
                    sock.display(),
                    uds_mode
                );
                let app_uds = app.clone();
                let tok = lifecycle.token();
                tokio::spawn(async move {
                    let _ = axum::serve(uds_listener, app_uds)
                        .with_graceful_shutdown(async move {
                            tok.cancelled().await;
                        })
                        .await;
                    let _ = std::fs::remove_file(&sock);
                })
            },
        )
    };

    #[cfg(unix)]
    let has_uds = uds_task.is_some();
    #[cfg(not(unix))]
    let has_uds = false;

    if disable_tcp {
        assert!(
            has_uds,
            "WORKER_SUPERVISOR_DISABLE_TCP=1 requires an active UDS socket listener"
        );
        tracing::info!("SupaCloud Rust Worker Pool Supervisor running in UDS-only zero-TCP mode");
        shutdown_signal().await;
    } else {
        let proto = "http";
        tracing::info!("SupaCloud Rust Worker Pool Supervisor listening on {proto}://{addr}");
        let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();
        axum::serve(listener, app)
            .with_graceful_shutdown(shutdown_signal())
            .await
            .unwrap();
    }
    lifecycle.cancel();
    #[cfg(unix)]
    if let Some(t) = uds_task {
        let _ = t.await;
    }

    if let Some(rt) = scheduler_runtime {
        let _ = rt.shutdown_and_drain(Duration::from_secs(5)).await;
    }
    let _ = lifecycle.shutdown_and_drain(Duration::from_secs(5)).await;
}

#[cfg(test)]
mod tests {
    use crate::async_scheduler::{
        compute_bg_lease_seconds, compute_bg_retry_delay_ms, extract_envelope_status_from_prefix,
        redact_and_bound_preview, replace_dsn_database_name, ActiveTaskAbortRegistry,
        AsyncSchedulerMetrics,
    };
    use crate::cron::{
        classify_scheduled_run_error, cron_matches_at, is_webhook_target_ip_safe,
        next_scheduled_function_run_at, parse_cron, resolve_misfire_occurrences, zoned_date_parts,
    };
    use crate::crypto::{
        encrypt_envelope_v2_local, encrypt_secret_v1, sign_background_invocation,
        sign_webhook_payload, EnvelopeContext, SecretCryptoError, SecretDecryptor,
    };
    use crate::pool::{
        BoxFuture, RuntimeCompatWindow, SupervisorCompatWindowExt, SupervisorError,
        WorkerInstanceState, WorkerLifecycleDriver, WorkerPoolSupervisor,
        EDGE_RUNTIME_SUPPORTED_COMPAT_FLAGS,
    };
    use crate::server::{build_supervisor_router, SupervisorHttpState, WORKER_SUPERVISOR_ROUTES};
    use serde_json::{json, Value};
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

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
                        .replace("{project_ref}", ":project_ref")
                        .replace("{slug}", ":slug")
                        .replace("{task_id}", ":task_id")
                        .replace("{*rest}", "*rest");
                    registered.push(normalized);
                }
            }
        }
        assert!(!registered.is_empty());
        for path in registered {
            assert!(
                WORKER_SUPERVISOR_ROUTES
                    .iter()
                    .any(|r| r.ends_with(&format!(" {path}"))),
                "missing route {path} in WORKER_SUPERVISOR_ROUTES"
            );
        }
    }

    struct MockDriver {
        hang_destroy: AtomicBool,
        kills: AtomicUsize,
    }

    impl WorkerLifecycleDriver for MockDriver {
        fn invoke_destroy_hook(&self, _worker_id: String) -> BoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                if self.hang_destroy.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
                Ok(())
            })
        }

        fn force_kill_os_process(&self, _worker_id: String, _os_pid: Option<u32>) {
            self.kills.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[tokio::test]
    async fn noisy_neighbor_backpressure_compat_epoch_and_quarantine_replacement_work() {
        let driver = Arc::new(MockDriver {
            hang_destroy: AtomicBool::new(false),
            kills: AtomicUsize::new(0),
        });
        let sup = WorkerPoolSupervisor::new(
            2,
            2, // max 2 concurrent per tenant
            128 * 1024 * 1024,
            Duration::from_millis(20),
            driver.clone(),
        );

        // Compat epoch > max_supported_epoch fails closed
        assert_eq!(
            sup.admit_execution("tenant-a", 3).err(),
            Some(SupervisorError::CompatEpochTooNew {
                requested: 3,
                max_supported: 2
            })
        );

        // Retired Epoch 1 fails closed with CompatEpochRetired
        assert_eq!(
            sup.admit_execution("tenant-a", 1).err(),
            Some(SupervisorError::CompatEpochRetired {
                requested: 1,
                min_supported: 2
            })
        );

        // Epoch 2 is admitted cleanly without deprecation warning on the default [2, 2] window
        let (p1, warn1) = sup
            .admit_execution("tenant-a", 2)
            .expect("admit epoch 2 #1");
        assert!(warn1.is_none());
        let (_p2, warn2) = sup
            .admit_execution("tenant-a", 2)
            .expect("admit epoch 2 #2");
        assert!(warn2.is_none());

        // A rolling [2, 3] window admits Epoch 2 with a deprecation warning while still retiring Epoch 1
        let rolling_window = RuntimeCompatWindow::new(2, 3, 3).expect("rolling [2, 3] window");
        assert_eq!(
            rolling_window.check_admission(1),
            Err(SupervisorError::CompatEpochRetired {
                requested: 1,
                min_supported: 2
            })
        );
        assert!(rolling_window
            .check_admission(2)
            .expect("epoch 2 in [2, 3]")
            .is_some());
        assert_eq!(
            rolling_window
                .check_admission(3)
                .expect("epoch 3 in [2, 3]"),
            None
        );

        // RuntimeCompatWindow::from_lookup enforces retired epoch floor >= 2 and supports 'none'
        assert!(RuntimeCompatWindow::from_lookup(|k| match k {
            "EDGE_RUNTIME_MIN_COMPAT_EPOCH" => Some("1"),
            _ => None,
        })
        .is_err());
        assert_eq!(
            RuntimeCompatWindow::from_lookup(|k| match k {
                "EDGE_RUNTIME_MIN_COMPAT_EPOCH" => Some("2"),
                "EDGE_RUNTIME_MAX_COMPAT_EPOCH" => Some("2"),
                "EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH" => Some("none"),
                _ => None,
            }),
            Ok(RuntimeCompatWindow {
                min_supported_epoch: 2,
                max_supported_epoch: 2,
                deprecated_below_epoch: 0,
            })
        );

        // Third concurrent request from noisy-neighbor tenant-a is rejected (429),
        // while tenant-b can still admit!
        assert_eq!(
            sup.admit_execution("tenant-a", 2).err(),
            Some(SupervisorError::TenantConcurrencyExceeded {
                project_ref: "tenant-a".to_owned(),
                limit: 2
            })
        );

        let broken_worker = p1.worker_id.clone();
        drop(p1);
        let (_pb, _) = sup
            .admit_execution("tenant-b", 2)
            .expect("tenant-b isolated from tenant-a cap");

        // Hung destroy hook triggers Quarantine + OS kill + clean replacement slot!
        driver.hang_destroy.store(true, Ordering::SeqCst);
        let state = sup.retire_worker_and_replace(&broken_worker).await;
        assert_eq!(state, WorkerInstanceState::Quarantined);
        assert_eq!(driver.kills.load(Ordering::SeqCst), 1);

        let metrics = sup.metrics();
        assert_eq!(metrics.quarantined_workers, 1);
        assert_eq!(
            metrics.ready_workers, 2,
            "replacement worker restored full capacity"
        );
    }

    #[tokio::test]
    async fn enc_v1_enc_v2_hkdf_aad_crypto_and_hmac_signatures_match_bun_contracts() {
        let v1_key = "supacloud-v1-secret-encryption-key-32b!!";
        let kms_master = "supacloud-v2-kms-master-material-32chars!!";
        let decryptor = SecretDecryptor::new_for_test(v1_key, "local-primary", 1, kms_master);

        // Plaintext passthrough
        assert_eq!(
            decryptor
                .decrypt_if_needed("Bearer plain-jwt", None)
                .await
                .unwrap(),
            "Bearer plain-jwt"
        );

        // Retired enc:v1 fails closed at runtime while decrypt_secret_v1 stays available for one-shot migration
        let ct_v1 = encrypt_secret_v1("whsec_live_test_secret_123", v1_key).unwrap();
        assert!(ct_v1.starts_with("enc:v1:"));
        assert!(matches!(
            decryptor.decrypt_if_needed(&ct_v1, None).await,
            Err(SecretCryptoError::LegacyV1Retired)
        ));

        // enc:v2 round-trip with canonical AAD binding
        let ctx = EnvelopeContext {
            project_ref: Some("vxmnblbzsxzutzrjntyu".to_owned()),
            scope: Some("webhook".to_owned()),
            name: Some("webhook_signing_secret_abc".to_owned()),
            purpose: None,
        };
        let ct_v2 = encrypt_envelope_v2_local(
            "whsec_v2_envelope_secret_999",
            kms_master,
            "local-primary",
            1,
            Some(&ctx),
        )
        .unwrap();
        assert!(ct_v2.starts_with("enc:v2:"));
        assert_eq!(
            decryptor
                .decrypt_if_needed(&ct_v2, Some(&ctx))
                .await
                .unwrap(),
            "whsec_v2_envelope_secret_999"
        );
        let ct_v2_no_aad =
            encrypt_envelope_v2_local("whsec_v2_unbound", kms_master, "local-primary", 1, None)
                .unwrap();
        assert!(matches!(
            decryptor.decrypt_if_needed(&ct_v2_no_aad, Some(&ctx)).await,
            Err(SecretCryptoError::ContextMismatch)
        ));

        // Wrong AAD context must fail with ContextMismatch
        let wrong_ctx = EnvelopeContext {
            project_ref: Some("other_project_ref_00".to_owned()),
            scope: Some("webhook".to_owned()),
            name: Some("webhook_signing_secret_abc".to_owned()),
            purpose: None,
        };
        assert!(matches!(
            decryptor.decrypt_if_needed(&ct_v2, Some(&wrong_ctx)).await,
            Err(SecretCryptoError::ContextMismatch)
        ));

        // Exact cross-language Node/Bun crypto vectors (runtime rejects retired v1; v2 envelope decrypts cleanly)
        let node_v1 = "enc:v1:AAECAwQFBgcICQoLKqzrmGQBx9IuhXpkJLqvaenesKVbJUcJPFi1_6FhSY81H5cgzB0";
        assert!(matches!(
            decryptor.decrypt_if_needed(node_v1, None).await,
            Err(SecretCryptoError::LegacyV1Retired)
        ));
        assert_eq!(
            supacloud_runtime_core::security::decrypt_secret_v1(node_v1, v1_key).unwrap(),
            "node-v1-secret-payload"
        );
        let node_v2 = "enc:v2:eyJ2IjoyLCJhbGciOiJhZXMtMjU2LWdjbSIsImtpZCI6ImxvY2FsLXByaW1hcnkiLCJ2ZXIiOjEsInByb3ZpZGVyIjoibG9jYWwiLCJlZGVrIjoiQUFFQ0F3UUZCZ2NJQ1FvTEgtcVpNTjlkdWJhNGEzQWdUV2w3S2ZwRHp6R0JQT0lscm9PMkxGNlpkeF90N0pnV1ZOTlhNc05YTmtvQ3FxZVoiLCJhYWQiOiJ7XCJuYW1lXCI6XCJ3ZWJob29rX3NpZ25pbmdfc2VjcmV0X2FiY1wiLFwicHJvamVjdFJlZlwiOlwidnhtbmJsYnpzeHp1dHpyam50eXVcIixcInNjb3BlXCI6XCJ3ZWJob29rXCJ9In0.AAECAwQFBgcICQoL3QwOX9ywdVBClSapAC9EDnbujRUwf-tkEtyT-Y43HJ_MT9PtagcD";
        assert_eq!(
            decryptor
                .decrypt_if_needed(node_v2, Some(&ctx))
                .await
                .unwrap(),
            "node-v2-envelope-secret"
        );

        // Background invocation & webhook v1= HMAC-SHA256 signatures
        let bg_sig = sign_background_invocation(
            "master-secret",
            "task-001",
            "vxmnblbzsxzutzrjntyu",
            Some("sync-orders"),
            2,
            "2026-12-19T08:00:00.000Z",
        );
        assert_eq!(bg_sig.len(), 64);

        let wh_sig = sign_webhook_payload("whsec_123", "1766131200", r#"{"id":"ev_1"}"#);
        assert!(wh_sig.starts_with("v1="));
        assert_eq!(wh_sig.len(), 67);
    }

    #[test]
    fn timezone_cron_misfire_error_classification_and_ssrf_guards_match_ts_contracts() {
        // 2026-12-19T00:30:00Z == 2026-12-19 08:30 Asia/Singapore (Saturday = 6)
        let ts_ms = 1_797_640_200_000_u64;
        let sg_parts = zoned_date_parts(ts_ms, "Asia/Singapore");
        assert_eq!(sg_parts.year, 2026);
        assert_eq!(sg_parts.month, 12);
        assert_eq!(sg_parts.day_of_month, 19);
        assert_eq!(sg_parts.hour, 8);
        assert_eq!(sg_parts.minute, 30);
        assert_eq!(sg_parts.weekday, 6);

        let cron_sg = parse_cron("30 8 * * 6").expect("valid cron");
        assert!(cron_matches_at(&cron_sg, ts_ms, "Asia/Singapore"));
        assert!(!cron_matches_at(&cron_sg, ts_ms, "UTC"));

        let next = next_scheduled_function_run_at("*/15 * * * *", ts_ms, "Asia/Singapore").unwrap();
        assert_eq!(next, ts_ms + 15 * 60_000);

        // Misfire catch_up caps queued occurrences and marks older ones as skipped
        let misfire = resolve_misfire_occurrences(
            ts_ms,
            ts_ms + 40 * 60_000,
            "*/10 * * * *",
            "UTC",
            "catch_up",
            60,
            2,
        );
        assert_eq!(misfire.enqueue.len(), 2);
        assert_eq!(misfire.skip.len(), 3);

        // Error classification parity
        assert_eq!(classify_scheduled_run_error(Some(401), ""), "auth_rejected");
        assert_eq!(
            classify_scheduled_run_error(Some(404), ""),
            "function_not_found"
        );
        assert_eq!(classify_scheduled_run_error(Some(429), ""), "rate_limited");
        assert_eq!(
            classify_scheduled_run_error(Some(503), ""),
            "function_error"
        );
        assert_eq!(
            classify_scheduled_run_error(None, "request timed out"),
            "target_timeout"
        );
        assert_eq!(
            classify_scheduled_run_error(None, "worker_lease_expired"),
            "lease_expired"
        );

        // SSRF IP guards (loopback, RFC1918, AWS/GCP metadata 169.254.169.254, CGNAT, IPv4-mapped IPv6)
        assert!(!is_webhook_target_ip_safe(
            IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
            false
        ));
        assert!(!is_webhook_target_ip_safe(
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            false
        ));
        assert!(!is_webhook_target_ip_safe(
            IpAddr::V4(Ipv4Addr::new(100, 64, 1, 2)),
            false
        ));
        assert!(!is_webhook_target_ip_safe(
            IpAddr::V6(Ipv6Addr::LOCALHOST),
            false
        ));
        assert!(is_webhook_target_ip_safe(
            IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)),
            false
        ));

        // Background helpers
        assert_eq!(compute_bg_retry_delay_ms(1), 5_000);
        assert_eq!(compute_bg_retry_delay_ms(3), 20_000);
        assert_eq!(compute_bg_lease_seconds(Some(120)), 150);
        assert_eq!(
            extract_envelope_status_from_prefix(r#"{"status": 202, "bodyText": "ok"}"#),
            Some(202)
        );
        assert_eq!(
            replace_dsn_database_name(
                "postgresql://postgres:pw@127.0.0.1:5432/supacloud?sslmode=disable",
                "supa_vxmnblbzsxzutzrjntyu"
            )
            .as_deref(),
            Some(
                "postgresql://postgres:pw@127.0.0.1:5432/supa_vxmnblbzsxzutzrjntyu?sslmode=disable"
            )
        );
        let redacted = redact_and_bound_preview(r#"{"access_token":"sec_123","ok":true}"#, 256);
        assert!(redacted.contains("[REDACTED]"));
        assert!(!redacted.contains("sec_123"));
    }

    #[tokio::test]
    async fn scheduler_metrics_and_active_task_cancel_endpoints_work() {
        let driver = Arc::new(MockDriver {
            hang_destroy: AtomicBool::new(false),
            kills: AtomicUsize::new(0),
        });
        let pool = Arc::new(WorkerPoolSupervisor::new(
            2,
            4,
            128 * 1024 * 1024,
            Duration::from_millis(50),
            driver,
        ));
        let scheduler_metrics = Arc::new(AsyncSchedulerMetrics::default());
        let task_aborts = Arc::new(ActiveTaskAbortRegistry::default());
        let mut rx = task_aborts.register("11111111-2222-3333-4444-555555555555", 1);

        let closed_bun = format!("{}://127.0.0.1:9", "http");
        let app = build_supervisor_router(Arc::new(SupervisorHttpState {
            pool,
            bun_worker_url: closed_bun,
            bun_worker_tcp_fallback_url: None,
            http: reqwest::Client::new(),
            scheduler_metrics,
            task_aborts,
            scheduler_runtime: None,
            log_pipeline_metrics: None,
            poller_coordinator: Arc::new(crate::poller_wakeup::AdaptivePollerCoordinator::new()),
            bounded_admission: Arc::new(
                crate::hotpath_admission::BoundedAdmissionController::default(),
            ),
            internal_token: Some("sup-secret-token".to_owned()),
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("{}://{}", "http", addr);
        let client = reqwest::Client::new();

        let unauth_metrics = client
            .get(format!("{base}/internal/scheduler-metrics"))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_metrics.status(), reqwest::StatusCode::UNAUTHORIZED);

        let snap: Value = client
            .get(format!("{base}/internal/scheduler-metrics"))
            .header("x-supacloud-internal-auth", "Bearer sup-secret-token")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(snap["engine"], "supacloud-worker-supervisor/rust");

        let prom_resp = client.get(format!("{base}/metrics")).send().await.unwrap();
        assert_eq!(prom_resp.status(), reqwest::StatusCode::OK);
        let prom_text = prom_resp.text().await.unwrap();
        assert!(prom_text.contains("supacloud_background_attempts_total"));
        assert!(prom_text.contains("supacloud_background_failures_total"));
        assert!(prom_text.contains("supacloud_background_queue_wait_seconds_bucket"));
        assert!(prom_text.contains("supacloud_worker_pool_workers{state=\"quarantined\"}"));
        assert!(prom_text.contains("supacloud_log_ingestion_delay_seconds"));

        let unauth = client
            .post(format!(
                "{base}/internal/tasks/11111111-2222-3333-4444-555555555555/cancel"
            ))
            .json(&json!({ "attempt": 1 }))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

        let ok_cancel: Value = client
            .post(format!(
                "{base}/internal/tasks/11111111-2222-3333-4444-555555555555/cancel"
            ))
            .header("x-supacloud-internal-auth", "Bearer sup-secret-token")
            .json(&json!({ "attempt": 1 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ok_cancel["cancelled"], true);
        assert_eq!(ok_cancel["aborted_in_flight"], true);
        assert!(*rx.borrow_and_update());
    }

    #[tokio::test]
    async fn worker_hotpath_v1_endpoints_enforce_auth_and_state_transitions() {
        let driver = Arc::new(MockDriver {
            hang_destroy: AtomicBool::new(false),
            kills: AtomicUsize::new(0),
        });
        let pool = Arc::new(WorkerPoolSupervisor::new(
            2,
            4,
            128 * 1024 * 1024,
            Duration::from_millis(50),
            driver,
        ));
        let token = "x".repeat(32);
        let closed_bun = format!("{}://127.0.0.1:9", "http");
        let app = build_supervisor_router(Arc::new(SupervisorHttpState {
            pool,
            bun_worker_url: closed_bun,
            bun_worker_tcp_fallback_url: None,
            http: reqwest::Client::new(),
            scheduler_metrics: Arc::new(AsyncSchedulerMetrics::default()),
            task_aborts: Arc::new(ActiveTaskAbortRegistry::default()),
            scheduler_runtime: None,
            log_pipeline_metrics: None,
            poller_coordinator: Arc::new(crate::poller_wakeup::AdaptivePollerCoordinator::new()),
            bounded_admission: Arc::new(crate::hotpath_admission::BoundedAdmissionController::new(
                8, 1,
            )),
            internal_token: Some(token.clone()),
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let base = format!("{}://{}", "http", addr);
        let client = reqwest::Client::new();
        let bearer = format!("Bearer {token}");

        let unauth = client
            .post(format!("{base}/v1/wakeup/channel"))
            .json(&json!({ "queueName": "scw_reports" }))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

        let acct: Value = client
            .post(format!("{base}/v1/accounting/normalize"))
            .header("authorization", &bearer)
            .json(&json!({
                "schemaVersion": 1,
                "projectRef": "tenant-a",
                "operationId": "op:acct:1",
                "records": [{
                    "sessionId": "sess-1",
                    "sequence": "1",
                    "kind": "interim",
                    "inputOctets": "18446744073709551615",
                    "outputOctets": "9007199254740993",
                    "recordedAt": "2026-10-04T08:00:00+08:00"
                }]
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(acct["records"][0]["inputOctets"], "18446744073709551615");
        assert_eq!(acct["records"][0]["recordedAt"], "2026-10-04T00:00:00Z");

        let ch: Value = client
            .post(format!("{base}/v1/wakeup/channel"))
            .header("authorization", &bearer)
            .json(&json!({ "queueName": "scw_reports" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ch["channel"].as_str().unwrap().len(), 63);

        let sig: Value = client
            .post(format!("{base}/v1/wakeup/signal"))
            .header("authorization", &bearer)
            .json(&json!({
                "projectRef": "tenant-a",
                "queueName": "scw_reports",
                "jobKey": "job:42"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sig["pendingWakeups"], 1);

        let poll: Value = client
            .post(format!("{base}/v1/polling/evaluate"))
            .header("authorization", &bearer)
            .json(&json!({
                "projectRef": "tenant-a",
                "queueName": "scw_reports",
                "policy": { "minIntervalMs": 25, "maxIntervalMs": 500, "idleBackoffFactor": 2.0 },
                "messageCount": 0
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(poll["immediateRewake"], true);
        assert_eq!(poll["recommendedSleepMs"], 0);
        assert_eq!(poll["coalescedWakeupsDrained"], 1);
        assert_eq!(poll["lastWakeupJobKey"], "job:42");

        let admit1: Value = client
            .post(format!("{base}/v1/admission/evaluate"))
            .header("authorization", &bearer)
            .json(&json!({
                "projectRef": "tenant-a",
                "group": "reports",
                "queueName": "scw_reports",
                "shardCount": 4,
                "orderingKey": "org-1",
                "operationId": "op-1",
                "fingerprint": "a".repeat(64),
                "payloadBytes": 256,
                "maxGroupInflight": 1
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(admit1["admitted"], true);
        assert_eq!(admit1["replay"], false);

        let admit_full = client
            .post(format!("{base}/v1/admission/evaluate"))
            .header("authorization", &bearer)
            .json(&json!({
                "projectRef": "tenant-a",
                "group": "reports",
                "queueName": "scw_reports",
                "shardCount": 4,
                "orderingKey": "org-2",
                "operationId": "op-2",
                "fingerprint": "b".repeat(64),
                "payloadBytes": 256,
                "maxGroupInflight": 1
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(admit_full.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);
        let full_json: Value = admit_full.json().await.unwrap();
        assert_eq!(full_json["code"], "WORKER_QUEUE_FULL");

        let rel: Value = client
            .post(format!("{base}/v1/admission/release"))
            .header("authorization", &bearer)
            .json(&json!({
                "projectRef": "tenant-a",
                "group": "reports",
                "operationId": "op-1",
                "terminalState": "succeeded"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(rel["released"], true);
        assert_eq!(rel["groupOutstanding"], 0);

        let planned: Value = client
            .post(format!("{base}/v1/outbox/plan-batch"))
            .header("authorization", &bearer)
            .json(&json!({
                "nowIso": "2026-12-19T00:00:00Z",
                "maxAttempts": 3,
                "registeredHandlers": ["order.created"],
                "hasDefaultHandler": false,
                "items": [
                    { "eventId": "10", "queueName": "orders", "eventType": "order.created", "attempts": 0 },
                    { "eventId": "11", "queueName": "orders", "eventType": "order.unknown", "attempts": 0 }
                ]
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(planned["items"][0]["routeKind"], "event_type");
        assert_eq!(planned["items"][1]["routeKind"], "unroutable");

        let eval_out: Value = client
            .post(format!("{base}/v1/outbox/evaluate-outcomes"))
            .header("authorization", &bearer)
            .json(&json!({
                "nowIso": "2026-12-19T00:00:00Z",
                "maxAttempts": 3,
                "policy": planned["policy"],
                "outcomes": [
                    { "eventId": "10", "attempt": 1, "delivered": false, "unroutable": false, "errorMessage": "timeout" },
                    { "eventId": "11", "attempt": 1, "delivered": false, "unroutable": true, "errorMessage": "No handler" }
                ]
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(eval_out["retried"], 1);
        assert_eq!(eval_out["deadLettered"], 1);

        let sla: Value = client
            .post(format!("{base}/v1/sla/evaluate"))
            .header("authorization", &bearer)
            .json(&json!({
                "nowIso": "2026-12-19T05:00:00Z",
                "workflow": {
                    "key": "expense_approval",
                    "terminal": ["approved", "rejected"],
                    "transitions": [{ "from": "pending_manager", "event": "escalate", "to": "pending_vp" }]
                },
                "slaPolicies": [{
                    "state": "pending_manager",
                    "slaHours": 4.0,
                    "escalationEvent": "escalate",
                    "escalationRole": "vp_finance"
                }],
                "alreadyEscalatedKeys": [],
                "instances": [{
                    "definitionKey": "expense_approval",
                    "tenantId": "t-1",
                    "entityId": "exp-99",
                    "state": "pending_manager",
                    "rowVersion": 2,
                    "enteredStateAtIso": "2026-12-19T00:00:00Z"
                }]
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sla["overdue"], 1);
        assert_eq!(sla["actions"][0]["targetState"], "pending_vp");
        assert_eq!(sla["actions"][0]["overdueMs"], 3_600_000);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn worker_hotpath_v1_endpoints_serve_over_unix_domain_socket() {
        let driver = Arc::new(MockDriver {
            hang_destroy: AtomicBool::new(false),
            kills: AtomicUsize::new(0),
        });
        let pool = Arc::new(WorkerPoolSupervisor::new(
            2,
            4,
            128 * 1024 * 1024,
            Duration::from_millis(50),
            driver,
        ));
        let token = "u".repeat(32);
        let closed_bun = format!("{}://127.0.0.1:9", "http");
        let app = build_supervisor_router(Arc::new(SupervisorHttpState {
            pool,
            bun_worker_url: closed_bun,
            bun_worker_tcp_fallback_url: None,
            http: reqwest::Client::new(),
            scheduler_metrics: Arc::new(AsyncSchedulerMetrics::default()),
            task_aborts: Arc::new(ActiveTaskAbortRegistry::default()),
            scheduler_runtime: None,
            log_pipeline_metrics: None,
            poller_coordinator: Arc::new(crate::poller_wakeup::AdaptivePollerCoordinator::new()),
            bounded_admission: Arc::new(crate::hotpath_admission::BoundedAdmissionController::new(
                8, 2,
            )),
            internal_token: Some(token.clone()),
        }));

        let tmp = tempfile::Builder::new()
            .prefix("scw-uds-")
            .tempdir_in("/tmp")
            .unwrap();
        let sock_path = tmp.path().join("sup.sock");
        let cancel = tokio_util::sync::CancellationToken::new();
        let sock_bg = sock_path.clone();
        let cancel_bg = cancel.clone();
        let srv_task = tokio::spawn(async move {
            let _ = supacloud_runtime_core::uds::serve_axum_over_uds(sock_bg, app, cancel_bg).await;
        });

        for _ in 0..50 {
            if sock_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(sock_path.exists(), "UDS socket was not created");

        let bearer = format!("Bearer {token}");
        let body = serde_json::to_vec(&json!({
            "projectRef": "tenant-uds",
            "queueName": "scw_uds_jobs",
            "policy": { "minIntervalMs": 20, "maxIntervalMs": 400, "idleBackoffFactor": 2.0 },
            "messageCount": 0
        }))
        .unwrap();

        let (status, resp_bytes) = supacloud_runtime_core::uds::uds_http1_exchange(
            &sock_path,
            "POST",
            "/v1/polling/evaluate",
            &[
                ("authorization", &bearer),
                ("content-type", "application/json"),
            ],
            &body,
        )
        .await
        .unwrap();
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_slice(&resp_bytes).unwrap();
        assert_eq!(parsed["recommendedSleepMs"], 40);
        assert_eq!(parsed["wakeupChannel"].as_str().unwrap().len(), 63);

        cancel.cancel();
        let _ = srv_task.await;
    }

    #[test]
    fn default_uds_path_and_mode_resolution_handles_runtime_dir_and_explicit_overrides() {
        assert_eq!(
            crate::resolve_worker_supervisor_uds_path_from_env(None, true),
            Some(std::path::PathBuf::from(
                crate::DEFAULT_WORKER_SUPERVISOR_UDS_PATH
            ))
        );
        assert_eq!(
            crate::resolve_worker_supervisor_uds_path_from_env(None, false),
            None
        );
        assert_eq!(
            crate::resolve_worker_supervisor_uds_path_from_env(Some("disabled"), true),
            None
        );
        assert_eq!(
            crate::resolve_worker_supervisor_uds_path_from_env(Some("/tmp/custom.sock"), false),
            Some(std::path::PathBuf::from("/tmp/custom.sock"))
        );
        assert_eq!(crate::resolve_worker_supervisor_uds_mode(None, true), 0o666);
        assert_eq!(
            crate::resolve_worker_supervisor_uds_mode(None, false),
            0o660
        );
        assert_eq!(
            crate::resolve_worker_supervisor_uds_mode(Some("0660"), true),
            0o660
        );
        assert!(crate::is_worker_supervisor_tcp_disabled(Some("1")));
        assert!(crate::is_worker_supervisor_tcp_disabled(Some("true")));
        assert!(crate::is_worker_supervisor_tcp_disabled(Some("ON")));
        assert!(!crate::is_worker_supervisor_tcp_disabled(Some("0")));
        assert!(!crate::is_worker_supervisor_tcp_disabled(None));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn notification_batch_endpoints_work_over_uds() {
        use crate::async_scheduler::{ActiveTaskAbortRegistry, AsyncSchedulerMetrics};
        use crate::pool::WorkerPoolSupervisor;
        use crate::server::{build_supervisor_router, SupervisorHttpState};
        use serde_json::{json, Value};
        use std::sync::Arc;
        use std::time::Duration;

        let driver = Arc::new(MockDriver {
            hang_destroy: AtomicBool::new(false),
            kills: AtomicUsize::new(0),
        });
        let pool = Arc::new(WorkerPoolSupervisor::new(
            2,
            4,
            128 * 1024 * 1024,
            Duration::from_millis(50),
            driver,
        ));
        let token = "n".repeat(32);
        let closed_bun = format!("{}://127.0.0.1:9", "http");
        let app = build_supervisor_router(Arc::new(SupervisorHttpState {
            pool,
            bun_worker_url: closed_bun,
            bun_worker_tcp_fallback_url: None,
            http: reqwest::Client::new(),
            scheduler_metrics: Arc::new(AsyncSchedulerMetrics::default()),
            task_aborts: Arc::new(ActiveTaskAbortRegistry::default()),
            scheduler_runtime: None,
            log_pipeline_metrics: None,
            poller_coordinator: Arc::new(crate::poller_wakeup::AdaptivePollerCoordinator::new()),
            bounded_admission: Arc::new(crate::hotpath_admission::BoundedAdmissionController::new(
                8, 2,
            )),
            internal_token: Some(token.clone()),
        }));

        let tmp = tempfile::Builder::new()
            .prefix("scw-notif-")
            .tempdir_in("/tmp")
            .unwrap();
        let sock_path = tmp.path().join("sup.sock");
        let cancel = tokio_util::sync::CancellationToken::new();
        let sock_bg = sock_path.clone();
        let cancel_bg = cancel.clone();
        tokio::spawn(async move {
            let _ = supacloud_runtime_core::uds::serve_axum_over_uds(sock_bg, app, cancel_bg).await;
        });
        for _ in 0..50 {
            if sock_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(sock_path.exists());

        let bearer = format!("Bearer {token}");
        let headers = [
            ("content-type", "application/json"),
            ("authorization", bearer.as_str()),
        ];

        // 1. Unauthorized check
        let plan_body = serde_json::to_vec(&json!({
            "maxBatchSize": 2,
            "candidates": [
                { "id": "n1", "channel": "email", "idempotencyKey": "k1", "priority": 1 },
                { "id": "n2", "channel": "email", "idempotencyKey": "k1", "priority": 9 },
                { "id": "n3", "channel": "email", "idempotencyKey": "k2", "priority": 5 },
                { "id": "n4", "channel": "email", "idempotencyKey": "k3", "priority": 8 }
            ]
        }))
        .unwrap();
        let (code, _) = supacloud_runtime_core::uds::uds_http1_exchange(
            &sock_path,
            "POST",
            "/v1/notifications/plan-batches",
            &[("content-type", "application/json")],
            &plan_body,
        )
        .await
        .unwrap();
        assert_eq!(code, 401);

        // 2. Plan batches over UDS
        let (code, resp) = supacloud_runtime_core::uds::uds_http1_exchange(
            &sock_path,
            "POST",
            "/v1/notifications/plan-batches",
            &headers,
            &plan_body,
        )
        .await
        .unwrap();
        assert_eq!(code, 200);
        let plan_json: Value = serde_json::from_slice(&resp).unwrap();
        assert_eq!(plan_json["duplicates"], json!(["n2"]));
        assert_eq!(plan_json["batches"][0]["ids"], json!(["n4", "n3"]));

        // 3. Evaluate outcome over UDS
        let outcome_body = serde_json::to_vec(&json!({
            "statusCode": 429,
            "attempt": 3,
            "maxAttempts": 5,
            "baseDelayMs": 1000,
            "maxDelayMs": 30000
        }))
        .unwrap();
        let (code, resp) = supacloud_runtime_core::uds::uds_http1_exchange(
            &sock_path,
            "POST",
            "/v1/notifications/evaluate-outcome",
            &headers,
            &outcome_body,
        )
        .await
        .unwrap();
        assert_eq!(code, 200);
        let outcome_json: Value = serde_json::from_slice(&resp).unwrap();
        assert_eq!(outcome_json["disposition"], "retry");
        assert_eq!(outcome_json["nextRetryDelayMs"], 4000);

        cancel.cancel();
    }

    #[tokio::test]
    async fn dispatch_preserves_functions_v1_prefix_without_spurious_root_trailing_slash() {
        use axum::{
            extract::Request,
            http::{HeaderMap, StatusCode},
            routing::any,
            Json, Router,
        };

        let edge_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let edge_addr = edge_listener.local_addr().unwrap();
        let mock_edge = Router::new()
            .route(
                "/health",
                axum::routing::get(|| async {
                    (
                        StatusCode::OK,
                        Json(json!({ "control_health_collision": true })),
                    )
                }),
            )
            .fallback(any(|headers: HeaderMap, req: Request| async move {
                let uri = req.uri().to_string();
                let proj = headers
                    .get("x-supacloud-project-ref")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let apikey = headers
                    .get("apikey")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let content_length = headers
                    .get("content-length")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                let transfer_encoding = headers
                    .get("transfer-encoding")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                let leaked_internal_auth = headers.contains_key("x-supacloud-internal-auth");
                let body_bytes = axum::body::to_bytes(req.into_body(), 1024 * 1024)
                    .await
                    .unwrap_or_default();
                let body = String::from_utf8_lossy(&body_bytes).into_owned();
                (
                    StatusCode::OK,
                    [("x-edge-custom-header", "preserved-ok")],
                    Json(json!({
                        "observed_uri": uri,
                        "project_ref": proj,
                        "apikey": apikey,
                        "content_length": content_length,
                        "transfer_encoding": transfer_encoding,
                        "leaked_internal_auth": leaked_internal_auth,
                        "body": body,
                    })),
                )
            }));
        tokio::spawn(async move {
            let _ = axum::serve(edge_listener, mock_edge).await;
        });

        let driver = Arc::new(MockDriver {
            hang_destroy: AtomicBool::new(false),
            kills: AtomicUsize::new(0),
        });
        let pool = Arc::new(WorkerPoolSupervisor::new(
            2,
            8,
            128 * 1024 * 1024,
            Duration::from_millis(50),
            driver,
        ));
        let dispatch_tok = "dispatch-internal-secret-token";
        let app = build_supervisor_router(Arc::new(SupervisorHttpState {
            pool,
            bun_worker_url: format!("{}://{edge_addr}", "http"),
            bun_worker_tcp_fallback_url: None,
            http: reqwest::Client::new(),
            scheduler_metrics: Arc::new(AsyncSchedulerMetrics::default()),
            task_aborts: Arc::new(ActiveTaskAbortRegistry::default()),
            scheduler_runtime: None,
            log_pipeline_metrics: None,
            poller_coordinator: Arc::new(crate::poller_wakeup::AdaptivePollerCoordinator::new()),
            bounded_admission: Arc::new(
                crate::hotpath_admission::BoundedAdmissionController::default(),
            ),
            internal_token: Some(dispatch_tok.to_owned()),
        }));
        let sup_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sup_addr = sup_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(sup_listener, app).await;
        });

        let client = reqwest::Client::new();
        let sup_base = format!("{}://{sup_addr}", "http");

        // 0. Unauthenticated /dispatch must fail closed with 401
        let unauth_dispatch = client
            .get(format!("{sup_base}/dispatch/pylvwssudhwghrgmdbyn/health"))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_dispatch.status(), reqwest::StatusCode::UNAUTHORIZED);

        // 0b. /internal/runtime-compat advertises floor 2 & active supported_flags, and Epoch 1 dispatch returns 503 COMPAT_EPOCH_RETIRED
        let compat_desc: Value = client
            .get(format!("{sup_base}/internal/runtime-compat"))
            .header("x-supacloud-internal-auth", dispatch_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(compat_desc["schema"], "supacloud.edge-runtime-compat.v1");
        assert_eq!(compat_desc["min_supported_epoch"], 2);
        assert_eq!(compat_desc["max_supported_epoch"], 2);
        assert_eq!(compat_desc["current_epoch"], 2);
        assert_eq!(
            compat_desc["supported_flags"],
            json!(EDGE_RUNTIME_SUPPORTED_COMPAT_FLAGS)
        );

        let retired_dispatch = client
            .get(format!("{sup_base}/dispatch/pylvwssudhwghrgmdbyn/health"))
            .header("x-supacloud-internal-auth", dispatch_tok)
            .header("x-supacloud-compat-epoch", "1")
            .send()
            .await
            .unwrap();
        assert_eq!(
            retired_dispatch.status(),
            reqwest::StatusCode::SERVICE_UNAVAILABLE
        );
        let retired_body: Value = retired_dispatch.json().await.unwrap();
        assert!(retired_body["error"]
            .as_str()
            .unwrap_or_default()
            .contains("COMPAT_EPOCH_RETIRED"));

        // 1. Subpath dispatch: /dispatch/<ref>/nocr-lims-auth/login?mode=lims -> /functions/v1/nocr-lims-auth/login?mode=lims
        let sub_http_resp = client
            .post(format!(
                "{sup_base}/dispatch/pylvwssudhwghrgmdbyn/nocr-lims-auth/login?mode=lims"
            ))
            .header("x-supacloud-internal-auth", dispatch_tok)
            .header("apikey", "sb_publishable_nocr_key")
            .body(r#"{"username":"alice"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(
            sub_http_resp
                .headers()
                .get("x-edge-custom-header")
                .and_then(|v| v.to_str().ok()),
            Some("preserved-ok")
        );
        let sub_resp: Value = sub_http_resp.json().await.unwrap();
        assert_eq!(
            sub_resp["observed_uri"],
            "/functions/v1/nocr-lims-auth/login?mode=lims"
        );
        assert_eq!(sub_resp["project_ref"], "pylvwssudhwghrgmdbyn");
        assert_eq!(sub_resp["apikey"], "sb_publishable_nocr_key");
        assert_eq!(sub_resp["leaked_internal_auth"], false);
        let expected_len = r#"{"username":"alice"}"#.len().to_string();
        assert_eq!(sub_resp["body"], r#"{"username":"alice"}"#);
        assert_eq!(
            sub_resp["content_length"].as_str(),
            Some(expected_len.as_str())
        );
        assert!(sub_resp["transfer_encoding"].is_null());

        // 2. Root dispatch on slug "health": must arrive as /functions/v1/health (no trailing slash, no /health collision!)
        let root_resp: Value = client
            .get(format!("{sup_base}/dispatch/pylvwssudhwghrgmdbyn/health"))
            .header("x-supacloud-internal-auth", dispatch_tok)
            .header("apikey", "sb_publishable_nocr_key")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(root_resp["observed_uri"], "/functions/v1/health");
        assert!(root_resp.get("control_health_collision").is_none());

        // 3. Empty POST must not become an unknown-length chunked body; production
        // edge-runtime rejects those when EDGE_MAX_BODY_SIZE_MB exceeds its buffer budget.
        let empty_resp: Value = client
            .post(format!(
                "{sup_base}/dispatch/pylvwssudhwghrgmdbyn/tasks-worker/queue/drain?limit=1"
            ))
            .header("x-supacloud-internal-auth", dispatch_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            empty_resp["observed_uri"],
            "/functions/v1/tasks-worker/queue/drain?limit=1"
        );
        assert_eq!(empty_resp["body"], "");
        assert!(empty_resp["transfer_encoding"].is_null());
        assert!(
            empty_resp["content_length"].is_null()
                || empty_resp["content_length"].as_str() == Some("0")
        );
    }

    #[tokio::test]
    async fn cluster_mesh_relays_realtime_task_cancel_and_exposes_regional_metrics() {
        use supacloud_runtime_core::cluster_mesh::PeerMeshNode;

        let secret = b"wave15-supervisor-mesh-secret-32";
        let mesh_sg = PeerMeshNode::new_with_region(
            "sup-sg-1",
            "worker-supervisor",
            "10.10.0.1:9443",
            Some("ap-southeast-1"),
            secret,
        );
        let mesh_eu = PeerMeshNode::new_with_region(
            "sup-eu-1",
            "worker-supervisor",
            "10.20.0.1:9443",
            Some("eu-central-1"),
            secret,
        );
        PeerMeshNode::connect_duplex_pair(&mesh_sg, &mesh_eu);

        let tok = "wave15-internal-secret";
        let make_state = |mesh: Arc<PeerMeshNode>| {
            let driver = Arc::new(MockDriver {
                hang_destroy: AtomicBool::new(false),
                kills: AtomicUsize::new(0),
            });
            let pool = Arc::new(WorkerPoolSupervisor::new(
                2,
                4,
                128 * 1024 * 1024,
                Duration::from_millis(50),
                driver,
            ));
            let st = Arc::new(SupervisorHttpState {
                pool,
                bun_worker_url: format!("{}://127.0.0.1:9", "http"),
                bun_worker_tcp_fallback_url: None,
                http: reqwest::Client::new(),
                scheduler_metrics: Arc::new(AsyncSchedulerMetrics::default()),
                task_aborts: Arc::new(ActiveTaskAbortRegistry::default()),
                scheduler_runtime: None,
                log_pipeline_metrics: None,
                poller_coordinator: Arc::new(crate::poller_wakeup::AdaptivePollerCoordinator::new()),
                bounded_admission: Arc::new(
                    crate::hotpath_admission::BoundedAdmissionController::default(),
                ),
                internal_token: Some(tok.to_owned()),
            });
            st.attach_cluster_mesh(mesh);
            st
        };

        let state_sg = make_state(Arc::clone(&mesh_sg));
        let state_eu = make_state(Arc::clone(&mesh_eu));

        // Register an active background task stream on SG Node A
        let task_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let mut sg_abort_rx = state_sg.task_aborts.register(task_id, 2);

        let listener_sg = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr_sg = listener_sg.local_addr().unwrap();
        let app_sg = build_supervisor_router(Arc::clone(&state_sg));
        tokio::spawn(async move {
            let _ = axum::serve(listener_sg, app_sg).await;
        });

        let listener_eu = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr_eu = listener_eu.local_addr().unwrap();
        let app_eu = build_supervisor_router(Arc::clone(&state_eu));
        tokio::spawn(async move {
            let _ = axum::serve(listener_eu, app_eu).await;
        });

        let client = reqwest::Client::new();
        let base_sg = format!("{}://{addr_sg}", "http");
        let base_eu = format!("{}://{addr_eu}", "http");

        // 1. Cancel issued on EU Node B aborts in-flight task on SG Node A over PeerMeshNode!
        let cancel_resp: Value = client
            .post(format!("{base_eu}/internal/tasks/{task_id}/cancel"))
            .header("x-supacloud-internal-auth", tok)
            .json(&json!({ "attempt": 2 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(cancel_resp["cancelled"], true);
        assert_eq!(cancel_resp["mesh_peers_notified"], 1);

        tokio::time::timeout(Duration::from_millis(500), sg_abort_rx.changed())
            .await
            .expect("SG task abort must fire within 500ms")
            .expect("watch channel alive");
        assert!(*sg_abort_rx.borrow_and_update());

        // 2. PGMQ wakeup signaled on SG Node A targeting eu-central-1 relays to EU Node B
        let wake_resp: Value = client
            .post(format!("{base_sg}/v1/wakeup/signal"))
            .header("x-supacloud-internal-auth", tok)
            .json(&json!({
                "projectRef": "proj-eu",
                "queueName": "scw_eu_ledger",
                "jobKey": "ledger:77",
                "preferredRegion": "eu-central-1"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(wake_resp["meshPeersWoken"], 1);
        assert_eq!(wake_resp["pendingWakeups"], 0);

        // SG Node A defers empty cross-region poll while EU Node B is alive
        let sg_poll: Value = client
            .post(format!("{base_sg}/v1/polling/evaluate"))
            .header("x-supacloud-internal-auth", tok)
            .json(&json!({
                "projectRef": "proj-eu",
                "queueName": "scw_eu_ledger",
                "policy": {
                    "minIntervalMs": 25,
                    "maxIntervalMs": 1000,
                    "idleBackoffFactor": 1.5,
                    "regionAffinityDeferMs": 400
                },
                "messageCount": 0,
                "preferredRegion": "eu-central-1"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sg_poll["regionAffinityDeferred"], true);
        assert_eq!(sg_poll["recommendedSleepMs"], 400);

        // 3. Scheduler JSON & Prometheus /metrics expose Wave 15 regional counters
        let sg_sched: Value = client
            .get(format!("{base_sg}/internal/scheduler-metrics"))
            .header("x-supacloud-internal-auth", tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(sg_sched["region"], "ap-southeast-1");
        assert_eq!(
            sg_sched["background_tasks"]["mesh_task_cancels_received"],
            1
        );
        assert_eq!(sg_sched["pgmq_affinity"]["wakeupsRelayed"], 1);
        assert_eq!(sg_sched["pgmq_affinity"]["crossRegionPollsDeferred"], 1);

        let sg_prom = client
            .get(format!("{base_sg}/metrics"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(sg_prom
            .contains("supacloud_background_claims_by_locality_total{locality=\"same_region\"}"));
        assert!(sg_prom.contains("supacloud_worker_mesh_events_total{kind=\"task_cancel\"} 1"));
        assert!(
            sg_prom.contains("supacloud_worker_mesh_events_total{kind=\"pgmq_wake_relayed\"} 1")
        );
        assert!(sg_prom.contains("supacloud_pgmq_cross_region_polls_deferred_total 1"));
    }
}
