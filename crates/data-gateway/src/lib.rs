#![forbid(unsafe_code)]

pub mod ai_gateway;
pub mod auth_admin;
pub mod capability;
pub mod cluster_sync;
pub mod data_kernels;
pub mod frontend_plane;
pub mod function_auth;
pub mod gateway;
pub mod legacy_storage_compat_routes;
pub mod locks;
pub mod pgredis;
pub mod sdk_proxy;
pub mod server;
pub mod storage_compat;
pub mod storage_engine;
pub mod storage_plane;
pub mod storage_security;
pub mod storage_security_routes;
pub mod storage_transform_routes;
pub mod tus_cluster_store;

fn build_worker_supervisor_uds_http_client() -> Option<reqwest::Client> {
    #[cfg(unix)]
    {
        let raw_uds = std::env::var("WORKER_SUPERVISOR_UDS_PATH").ok();
        let candidate = match raw_uds.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(v)
                if matches!(
                    v.to_ascii_lowercase().as_str(),
                    "off" | "none" | "disabled" | "false" | "0"
                ) =>
            {
                return None;
            }
            Some(v) => std::path::PathBuf::from(v),
            None => {
                let default_sock =
                    std::path::PathBuf::from("/run/supacloud/worker-supervisor.sock");
                if !default_sock.exists() {
                    return None;
                }
                default_sock
            }
        };
        reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(15))
            .unix_socket(candidate)
            .build()
            .ok()
    }
    #[cfg(not(unix))]
    {
        None
    }
}

pub async fn run_data_gateway_from_env() {
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::Duration;
    use supacloud_contracts::DataPlaneSnapshot;
    use supacloud_fs_authority::SnapshotFileStore;
    use supacloud_runtime_core::lifecycle::DaemonLifecycle;
    use supacloud_runtime_core::{init_tracing, resolve_socket_addr, shutdown_signal};

    init_tracing("info,supacloud_data_gateway=debug");
    let _ = supacloud_runtime_core::observability::global_prometheus_handle();
    let lifecycle = DaemonLifecycle::new();

    let state_dir = PathBuf::from(
        std::env::var("SUPACLOUD_STATE_DIR").unwrap_or_else(|_| "/var/lib/supacloud".to_owned()),
    );
    let signing_key = supacloud_runtime_core::security::resolve_required_or_ephemeral_secret(
        "SUPACLOUD_SNAPSHOT_SIGNING_KEY",
        &["SUPACLOUD_INTERNAL_TOKEN"],
    );

    let snap_store = SnapshotFileStore::new(&state_dir);
    let initial_snapshot = snap_store
        .load_verified(&signing_key)
        .ok()
        .flatten()
        .unwrap_or_else(|| {
            DataPlaneSnapshot::unsigned(0, "2026-12-19T00:00:00.000Z", false, BTreeMap::new())
        });

    let control_db_dsn = std::env::var("DATABASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let control_db = control_db_dsn
        .as_deref()
        .and_then(|dsn| supacloud_runtime_core::pg_pool::build_pg_pool(dsn, 4).ok());

    let mut ai_secret_resolver = supacloud_ai_gateway::DefaultSecretResolver::from_env();
    if let Some(dsn_for_loader) = control_db_dsn.clone() {
        type SecretLookupReq = (
            String,
            String,
            std::sync::mpsc::SyncSender<Result<Option<String>, String>>,
        );
        let (tx, rx) = std::sync::mpsc::sync_channel::<SecretLookupReq>(64);
        let _ = std::thread::Builder::new()
            .name("ai-secret-loader".to_owned())
            .spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    return;
                };
                let Ok(pool) = supacloud_runtime_core::pg_pool::build_pg_pool(&dsn_for_loader, 2)
                else {
                    return;
                };
                rt.block_on(async move {
                    while let Ok((proj, name, reply)) = rx.recv() {
                        let res = match pool.get().await {
                            Ok(client) => client
                                .query_opt(
                                    "SELECT value FROM public.project_secrets
                                     WHERE project_ref = $1 AND name = $2 LIMIT 1",
                                    &[&proj, &name],
                                )
                                .await
                                .map(|row| row.map(|r| r.get::<_, String>(0)))
                                .map_err(|e| format!("project_secrets query failed: {e}")),
                            Err(e) => Err(format!("control_db checkout failed: {e}")),
                        };
                        let _ = reply.send(res);
                    }
                });
            });
        ai_secret_resolver = ai_secret_resolver.with_fallback_loader(move |proj, name| {
            let (reply_tx, reply_rx) = std::sync::mpsc::sync_channel(1);
            tx.try_send((proj.to_owned(), name.to_owned(), reply_tx))
                .map_err(|e| format!("ai-secret-loader channel error: {e}"))?;
            reply_rx
                .recv_timeout(Duration::from_secs(3))
                .map_err(|e| format!("ai-secret-loader timeout: {e}"))?
        });
    }

    let ai_http_client = ai_gateway::build_ai_http_client();
    let ai_engine = Arc::new(
        ai_gateway::AiGatewayEngine::from_env_with_state_dir_and_resolver(
            Some(state_dir.join("ai-gateway")),
            ai_http_client,
            Arc::new(ai_secret_resolver),
        ),
    );
    let ai_gateway = Arc::clone(&ai_engine.registry);
    let tenants_config_dir = std::env::var_os("TENANT_CONFIG_DIR")
        .or_else(|| std::env::var_os("SUPACLOUD_TENANTS_DIR"))
        .map_or_else(|| PathBuf::from("/etc/supabase/tenants"), PathBuf::from);
    let snapshots = Arc::new(
        gateway::SnapshotRegistry::new(snap_store, signing_key, initial_snapshot)
            .with_tenants_dir(tenants_config_dir.clone())
            .with_ai_gateway_registry(Arc::clone(&ai_gateway)),
    );

    let pg_queue_handle = control_db_dsn
        .as_deref()
        .and_then(|dsn| gateway::PostgresPgmqQueue::from_dsn(dsn, 8).ok())
        .map(Arc::new);
    let queue: Arc<dyn gateway::BackgroundQueuePort> = match pg_queue_handle.as_ref() {
        Some(q) => Arc::clone(q) as Arc<dyn gateway::BackgroundQueuePort>,
        None => Arc::new(gateway::InMemoryBackgroundQueue::default()),
    };

    let internal_token = std::env::var("DATA_GATEWAY_INTERNAL_TOKEN")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("MASTER_TOKEN")
                .ok()
                .filter(|s| !s.trim().is_empty())
        });

    let pgredis_cfg = pgredis::PgredisConfig::from_env(internal_token.as_deref());
    let pgredis = Arc::new(pgredis::TenantCacheRegistry::new(pgredis_cfg, None));
    let locks: Arc<dyn locks::DistributedLockPort> =
        Arc::new(locks::TenantPostgresLockStore::new(pgredis.clone()));

    {
        let sweeper = pgredis.clone();
        let cancel = lifecycle.child_token();
        lifecycle.spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(60));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = ticker.tick() => {
                        let _ = sweeper.sweep_expired(500).await;
                    }
                }
            }
        });
    }

    let platform_capability_secret = std::env::var("PLATFORM_CAPABILITY_SECRET")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| internal_token.clone());

    let addr = resolve_socket_addr(
        "DATA_GATEWAY_BIND_HOST",
        &["DATA_GATEWAY_PORT"],
        "127.0.0.1",
        9112,
    )
    .expect("invalid DATA_GATEWAY bind address");

    snapshots.causal_lsn().set_primary_pool(control_db.clone());
    if let Some(read_replica_pool) = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(&u, 2).ok())
    {
        snapshots
            .causal_lsn()
            .set_replica_pool(Some(read_replica_pool));
    }
    if let Ok(raw_regional_urls) = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URLS") {
        let mut regional_pools = std::collections::BTreeMap::new();
        for entry in
            supacloud_runtime_core::cluster_lsn::parse_regional_endpoints(&raw_regional_urls)
        {
            if let Ok(pool) = supacloud_runtime_core::pg_pool::build_pg_pool(&entry.endpoint, 2) {
                if let Some(reg) = entry.region {
                    regional_pools.insert(reg, pool);
                } else if snapshots.causal_lsn().replica_replay_lsn().is_none() {
                    snapshots.causal_lsn().set_replica_pool(Some(pool));
                }
            }
        }
        if !regional_pools.is_empty() {
            snapshots
                .causal_lsn()
                .set_regional_replica_pools(regional_pools);
        }
    }
    let storage_cfg = storage_plane::StorageDataPlaneConfig::from_env();
    // Default storage_upstream_url to empty so data-gateway executes its native
    // multi-tenant storage_engine directly instead of looping back to control-bff (:9090).
    let storage_upstream_url = std::env::var("STORAGE_UPSTREAM_URL")
        .ok()
        .map(|s| s.trim().to_owned())
        .unwrap_or_default();

    let http_client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
        .expect("http client");

    let jwt_secret_str = std::env::var("JWT_SECRET").ok().filter(|s| !s.is_empty());
    let shared_state = Arc::new(server::DataGatewayState {
        snapshots,
        queue,
        telemetry: Arc::new(gateway::TelemetryHub::new(2048)),
        dev_sessions: Arc::new(gateway::DevSessionRegistry::default()),
        pgredis,
        locks,
        rate_limiter: Arc::new(supacloud_runtime_core::rate_limit::TenantGcraRateLimiter::new()),
        jwt_verifier: Arc::new(supacloud_runtime_core::jwt::UnifiedJwtVerifier::new(
            jwt_secret_str.clone(),
        )),
        ai_gateway,
        ai_engine,
        frontend_plane: Arc::new(frontend_plane::FrontendReleaseServer::from_env(&state_dir)),
        worker_supervisor_url: std::env::var("WORKER_SUPERVISOR_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:9114".to_owned()),
        storage_upstream_url,
        storage_cfg: storage_cfg.clone(),
        auth_upstream_url: std::env::var("AUTH_UPSTREAM_URL")
            .or_else(|_| std::env::var("SUPACLOUD_AUTH_BROKER_URL"))
            .or_else(|_| std::env::var("FERRISKEY_UPSTREAM_URL"))
            .or_else(|_| std::env::var("GOTRUE_UPSTREAM_URL"))
            .unwrap_or_else(|_| format!("{}://127.0.0.1:9090", "http")),
        auth_broker_url: {
            let raw = std::env::var("SUPACLOUD_AUTH_BROKER_URL")
                .or_else(|_| std::env::var("CONTROL_BFF_URL"))
                .or_else(|_| std::env::var("MANAGEMENT_API_URL"))
                .or_else(|_| std::env::var("MANAGEMENT_API_INTERNAL_URL"))
                .or_else(|_| std::env::var("MANAGEMENT_API_INTERNAL"))
                .or_else(|_| std::env::var("AUTH_UPSTREAM_URL"))
                .ok()
                .map(|s| s.trim().trim_end_matches('/').to_owned())
                .filter(|s| !s.is_empty());
            match raw {
                Some(v) if v.starts_with("http://") || v.starts_with("https://") => v,
                Some(v) => format!("http://{v}"),
                None => format!("{}://127.0.0.1:9090", "http"),
            }
        },
        auth_admin: auth_admin::AuthAdmin::new(tenants_config_dir),
        rest_upstream_url: std::env::var("REST_UPSTREAM_URL")
            .or_else(|_| std::env::var("POSTRUST_UPSTREAM_URL"))
            .unwrap_or_else(|_| "http://127.0.0.1:3001".to_owned()),
        realtime_upstream_url: std::env::var("REALTIME_UPSTREAM_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:4000".to_owned()),
        graphql_upstream_url: std::env::var("GRAPHQL_UPSTREAM_URL")
            .or_else(|_| std::env::var("POSTRUST_GRAPHQL_UPSTREAM_URL"))
            .unwrap_or_else(|_| "http://127.0.0.1:3001".to_owned()),
        storage_compat: Arc::new(storage_compat::StorageCompatState::from_env()),
        control_db,
        jwt_secret_fallback: jwt_secret_str.map(String::into_bytes),
        internal_token,
        platform_capability_secret,
        function_auth: function_auth::FunctionAuthPolicy::from_env(),
        http: http_client,
        worker_supervisor_http: build_worker_supervisor_uds_http_client(),
    });

    let distributed_tus_enabled = std::env::var("SUPACLOUD_CLUSTER_MESH_ADDR").is_ok()
        || std::env::var("CLUSTER_MESH_BIND_ADDR").is_ok()
        || std::env::var("SUPACLOUD_DISTRIBUTED_TUS")
            .ok()
            .is_some_and(|v| {
                matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
            });
    if distributed_tus_enabled {
        if let Some(ref pool) = shared_state.control_db {
            shared_state.storage_compat.set_cluster_tus_store(
                tus_cluster_store::PostgresClusterTusStore::new(pool.clone()),
            );
        }
    }

    if let Some((mesh, mesh_bind_addr)) =
        supacloud_runtime_core::cluster_mesh::PeerMeshNode::from_env_optional("data-gateway")
    {
        if let Some(ref pg_q) = pg_queue_handle {
            pg_q.attach_cluster_mesh(Arc::clone(&mesh));
        }
        let cluster_write_pool = std::env::var("SUPACLOUD_CLUSTER_DATABASE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(&u, 2).ok())
            .or_else(|| shared_state.control_db.clone());
        let cluster_read_pool = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(&u, 2).ok());
        let cas = cluster_write_pool.clone().map(|wp| {
            supacloud_runtime_core::cluster_cas::LocalCasMaterializer::new(Arc::new(
                supacloud_runtime_core::cluster_cas::PostgresClusterCasStore::new(
                    wp,
                    cluster_read_pool.clone(),
                ),
            ))
        });
        let _cluster_handle = cluster_sync::DataGatewayClusterHandle::attach_with_ai_engine(
            Arc::clone(&shared_state.snapshots),
            Arc::clone(&shared_state.pgredis),
            Some(Arc::clone(&shared_state.ai_engine)),
            Arc::clone(&mesh),
            cas,
        );
        if let Ok(mesh_listener) = tokio::net::TcpListener::bind(&mesh_bind_addr).await {
            tracing::info!(
                node_id = %mesh.node_id(),
                bind = %mesh_bind_addr,
                advertise = %mesh.advertise_addr(),
                "SupaCloud Data-Plane Gateway cluster peer mesh active"
            );
            let cancel = lifecycle.child_token();
            let mesh_srv = Arc::clone(&mesh);
            lifecycle.spawn(async move {
                mesh_srv.serve_tcp_listener(mesh_listener, cancel).await;
            });
            if let Some(wp) = cluster_write_pool {
                let discovery = Arc::new(
                    supacloud_runtime_core::cluster_mesh::PostgresClusterDiscovery::new(
                        wp,
                        cluster_read_pool,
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

    {
        let storage_compat = Arc::clone(&shared_state.storage_compat);
        let cleanup_interval = Duration::from_secs(storage_compat.tus_cleanup_interval_secs.max(1));
        let cancel = lifecycle.child_token();
        lifecycle.spawn(async move {
            let mut ticker = tokio::time::interval(cleanup_interval);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = ticker.tick() => {
                        let report = storage_compat
                            .cleanup_expired_storage_state(storage_compat::now_epoch_secs())
                            .await;
                        if report.expired_uploads > 0
                            || report.expired_signed_records > 0
                            || report.removed_spool_files > 0
                        {
                            tracing::info!(
                                expired_uploads = report.expired_uploads,
                                expired_signed_records = report.expired_signed_records,
                                removed_spool_files = report.removed_spool_files,
                                "reclaimed expired storage compatibility state"
                            );
                        }
                    }
                }
            }
        });
    }

    if let Some(compat_port) = storage_cfg.compat_bind_port {
        if compat_port != addr.port() {
            let compat_addr_str = format!("{}:{compat_port}", storage_cfg.compat_bind_host);
            if let Ok(compat_listener) = tokio::net::TcpListener::bind(&compat_addr_str).await {
                let compat_app = storage_plane::build_storage_compat_router(shared_state.clone());
                let cancel = lifecycle.child_token();
                tracing::info!("SupaCloud Rust Storage Data-Plane compat listener active on http://{compat_addr_str}");
                lifecycle.spawn(async move {
                    let _ = axum::serve(
                        compat_listener,
                        compat_app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
                    )
                    .with_graceful_shutdown(async move { cancel.cancelled().await })
                    .await;
                });
            }
        }
    }

    let app = server::build_data_gateway_router(shared_state);
    #[cfg(unix)]
    if let Ok(uds_raw) = std::env::var("DATA_GATEWAY_UDS_PATH") {
        let uds_trimmed = uds_raw.trim().to_owned();
        if !uds_trimmed.is_empty() {
            let uds_app = app.clone();
            let cancel = lifecycle.child_token();
            tracing::info!(
                "SupaCloud Rust Data-Plane Gateway UDS listener active on {uds_trimmed}"
            );
            lifecycle.spawn(async move {
                let _ = supacloud_runtime_core::uds::serve_axum_over_uds(
                    PathBuf::from(&uds_trimmed),
                    uds_app,
                    cancel,
                )
                .await;
            });
        }
    }
    tracing::info!("SupaCloud Rust Data-Plane Gateway listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .unwrap();

    let _ = lifecycle.shutdown_and_drain(Duration::from_secs(5)).await;
}

#[cfg(test)]
mod tests {
    use crate::gateway::{
        authenticate_credential, enforce_storage_object_quota, is_background_invocation,
        BackgroundQueueItem, BackgroundQueuePort, DataGatewayError, DevSessionRegistry,
        InMemoryBackgroundQueue, RegisterDevSessionInput, SnapshotRegistry, TailTelemetryEvent,
        TelemetryHub,
    };
    use crate::server::DATA_GATEWAY_ROUTES;
    use std::collections::BTreeMap;
    use supacloud_contracts::{
        hash_opaque_api_key, ApiPrincipalRole, DataPlaneSnapshot, OpaqueKeyDigestEntry,
        TenantDataPlaneProjection, TenantServingStatus,
    };
    use supacloud_fs_authority::SnapshotFileStore;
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
                        .replace("{slug}", ":slug")
                        .replace("{session_id}", ":session_id")
                        .replace("{deployment_id}", ":deployment_id")
                        .replace("{*asset_path}", "*asset_path")
                        .replace("{*rest}", "*rest");
                    registered.push(normalized);
                }
            }
        }
        assert!(!registered.is_empty());
        for path in registered {
            assert!(
                DATA_GATEWAY_ROUTES
                    .iter()
                    .any(|r| r.ends_with(&format!(" {path}"))),
                "missing route {path} in DATA_GATEWAY_ROUTES"
            );
        }
    }

    #[tokio::test]
    async fn opaque_sb_keys_background_pgmq_dev_sessions_and_storage_quota_work_offline() {
        let dir = tempdir().expect("tempdir");
        let snap_store = SnapshotFileStore::new(dir.path());
        let signing_key = b"data-gateway-hmac-secret-2026-key".to_vec();

        let mut bg = BTreeMap::new();
        bg.insert(
            "api".to_owned(),
            vec!["/kick".to_owned(), "/jobs/*".to_owned()],
        );
        let tenant = TenantDataPlaneProjection {
            project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
            status: TenantServingStatus::Active,
            postrust_port: 3101,
            rate_limit_rps: 200,
            storage_max_object_bytes: 1_073_741_824, // 1 GiB SSOT
            opaque_keys: vec![
                OpaqueKeyDigestEntry {
                    key_id: "k1".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_publishable_live_key_1"),
                    role: ApiPrincipalRole::Anon,
                    expires_at_ms: Some(2_000_000),
                },
                OpaqueKeyDigestEntry {
                    key_id: "k2".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_secret_live_key_2"),
                    role: ApiPrincipalRole::ServiceRole,
                    expires_at_ms: None,
                },
            ],
            jwks_public_keys: Vec::new(),
            background_routes: bg,
            active_function_release_id: None,
            active_frontend_release_id: None,
            ai_gateway_config: None,
            api_hosts: Vec::new(),
        };

        let mut tenants = BTreeMap::new();
        tenants.insert(tenant.project_ref.clone(), tenant);
        let mut snap = DataPlaneSnapshot::unsigned(1, "2026-12-19T04:00:00.000Z", false, tenants);
        snap_store
            .publish_signed(&mut snap, &signing_key)
            .expect("publish snapshot");

        let registry = SnapshotRegistry::new(
            snap_store,
            signing_key,
            DataPlaneSnapshot::unsigned(0, "2026-12-19T00:00:00.000Z", true, BTreeMap::new()),
        );
        // Before reload, initial snapshot is quiesced -> rejects traffic with MaintenanceQuiesced
        assert!(matches!(
            registry.resolve_active_tenant("vxmnblbzsxzutzrjntyu"),
            Err(DataGatewayError::MaintenanceQuiesced)
        ));

        // Reload signed snapshot from disk -> zero Management API needed!
        assert_eq!(registry.reload_from_disk().unwrap(), 1);
        let live_tenant = registry
            .resolve_active_tenant("vxmnblbzsxzutzrjntyu")
            .expect("active tenant");

        // Constant-time opaque key auth + expiry enforcement
        assert_eq!(
            authenticate_credential(&live_tenant, "sb_publishable_live_key_1", None, 1_500_000)
                .unwrap(),
            ApiPrincipalRole::Anon
        );
        assert!(
            authenticate_credential(&live_tenant, "sb_publishable_live_key_1", None, 2_500_000)
                .is_err(),
            "expired opaque key must fail"
        );
        assert_eq!(
            authenticate_credential(&live_tenant, "sb_secret_live_key_2", None, 9_999_999).unwrap(),
            ApiPrincipalRole::ServiceRole
        );

        // Background route matching & queue admission
        assert!(is_background_invocation(&live_tenant, "api", "/kick"));
        assert!(is_background_invocation(
            &live_tenant,
            "api",
            "/jobs/export"
        ));
        assert!(!is_background_invocation(&live_tenant, "api", "/healthz"));

        let queue = InMemoryBackgroundQueue::default();
        queue
            .enqueue_background_invocation(
                BackgroundQueueItem {
                    task_id: "t-1".to_owned(),
                    project_ref: live_tenant.project_ref.clone(),
                    function_slug: "api".to_owned(),
                    method: "POST".to_owned(),
                    path: "/kick".to_owned(),
                    role: "anon".to_owned(),
                    enqueued_at_ms: 1_500_000,
                    preferred_region: None,
                },
                r#"{"job":"sync"}"#.to_owned(),
            )
            .await
            .expect("enqueue");
        assert_eq!(queue.len(), 1);

        // 1 GiB Storage quota check (413 PAYLOAD_TOO_LARGE)
        assert!(enforce_storage_object_quota(&live_tenant, Some(1_073_741_824)).is_ok());
        assert!(matches!(
            enforce_storage_object_quota(&live_tenant, Some(1_073_741_825)),
            Err(DataGatewayError::PayloadTooLarge { .. })
        ));

        // SSH-free dev --remote session forbids production and honors TTL
        let dev_reg = DevSessionRegistry::default();
        assert!(dev_reg
            .register(
                "vxmnblbzsxzutzrjntyu",
                RegisterDevSessionInput {
                    environment_id: "production".to_owned(),
                    function_slug: Some("api".to_owned()),
                    upstream_origin: "https://dev-tunnel.example.com".to_owned(),
                    ttl_seconds: Some(300),
                },
                1_000
            )
            .is_err());

        let sess = dev_reg
            .register(
                "vxmnblbzsxzutzrjntyu",
                RegisterDevSessionInput {
                    environment_id: "staging".to_owned(),
                    function_slug: Some("api".to_owned()),
                    upstream_origin: "https://dev-tunnel.example.com".to_owned(),
                    ttl_seconds: Some(60),
                },
                1_000,
            )
            .expect("staging dev session");
        assert!(dev_reg
            .register(
                "vxmnblbzsxzutzrjntyu",
                RegisterDevSessionInput {
                    environment_id: "staging".to_owned(),
                    function_slug: Some("api".to_owned()),
                    upstream_origin: "http://169.254.169.254".to_owned(),
                    ttl_seconds: Some(60),
                },
                1_000,
            )
            .is_err());
        assert!(dev_reg
            .resolve_session("vxmnblbzsxzutzrjntyu", &sess.session_id, "api", 30_000)
            .is_some());
        assert!(dev_reg
            .resolve_session("vxmnblbzsxzutzrjntyu", &sess.session_id, "api", 70_000)
            .is_none());

        // Tail telemetry & Canary SLO counters
        let hub = TelemetryHub::new(32);
        hub.record(
            TailTelemetryEvent {
                request_id: "req-1".to_owned(),
                project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
                function_slug: "api".to_owned(),
                method: "GET".to_owned(),
                path: "/orders".to_owned(),
                status: 502,
                duration_ms: 12,
                background_queued: false,
                dev_session_routed: false,
                timestamp_ms: 1_500_000,
            },
            true,
        );
        let slo = hub.slo_snapshot("vxmnblbzsxzutzrjntyu");
        assert_eq!(slo.total_requests, 1);
        assert_eq!(slo.server_error_5xx, 1);
        assert_eq!(slo.worker_crashes, 1);
    }

    #[tokio::test]
    async fn pgredis_l1_pause_on_disconnect_notify_coherency_and_tenant_config_security_guards_work(
    ) {
        use crate::pgredis::{
            load_tenant_database_config, DatabaseBudget, L1Lookup, PgredisError, TenantL1Cache,
            TenantL1Options, PGREDIS_NAMESPACE,
        };
        use bytes::Bytes;

        let l1 = TenantL1Cache::new(
            TenantL1Options {
                max_entries: 16,
                ttl_ms: 10_000,
                negative_ttl_ms: 5_000,
                max_bytes: 65_536,
                max_entry_bytes: 4_096,
            },
            false,
        );
        l1.put("k1", Bytes::from_static(b"{\"ok\":1}"), None, 1_000, None);
        assert!(matches!(l1.get("k1", 1_500), L1Lookup::Hit(Some(_))));

        // Own instance notification is ignored
        let self_payload = serde_json::json!({
            "v": 1,
            "namespace": PGREDIS_NAMESPACE,
            "senderId": l1.instance_id(),
            "op": "delete",
            "key": "k1",
        })
        .to_string();
        assert!(!l1.handle_notification(&self_payload));
        assert!(matches!(l1.get("k1", 1_500), L1Lookup::Hit(Some(_))));

        // Remote instance notification invalidates key
        let remote_payload = serde_json::json!({
            "v": 1,
            "namespace": PGREDIS_NAMESPACE,
            "senderId": "remote-node-2",
            "op": "delete",
            "key": "k1",
        })
        .to_string();
        assert!(l1.handle_notification(&remote_payload));
        assert!(matches!(l1.get("k1", 1_500), L1Lookup::Miss { .. }));

        // Pause-on-disconnect clears and suppresses L1 until resume()
        l1.put("k2", Bytes::from_static(b"42"), None, 2_000, None);
        l1.pause();
        assert!(l1.stats(2_100).paused);
        assert!(matches!(l1.get("k2", 2_100), L1Lookup::Miss { .. }));
        l1.resume();
        assert!(!l1.stats(2_200).paused);
        assert!(matches!(l1.get("k2", 2_200), L1Lookup::Miss { .. }));

        // Tenant config security guards: role mismatch & symlink rejection
        let dir = tempdir().expect("tempdir");
        std::fs::write(
            dir.path().join("vxmnblbzsxzutzrjntyu_pgredis.env"),
            "PGREDIS_DATABASE_URL=postgresql://postgres:secret@127.0.0.1:5432/supa_vxmnblbzsxzutzrjntyu\n",
        )
        .unwrap();
        assert!(matches!(
            load_tenant_database_config(dir.path(), "vxmnblbzsxzutzrjntyu"),
            Err(PgredisError::Unavailable(_))
        ));

        #[cfg(unix)]
        {
            let target = dir.path().join("real.env");
            std::fs::write(
                &target,
                "PGREDIS_DATABASE_URL=postgresql://role_symref:secret@127.0.0.1:5432/supa_symref\n",
            )
            .unwrap();
            std::os::unix::fs::symlink(&target, dir.path().join("symref_pgredis.env")).unwrap();
            assert!(matches!(
                load_tenant_database_config(dir.path(), "symref"),
                Err(PgredisError::Unavailable(_))
            ));
        }

        // DatabaseBudget concurrency guard
        let budget = DatabaseBudget::new(1);
        let permit = budget.acquire().await.expect("first permit");
        assert_eq!(budget.in_flight(), 1);
        drop(permit);
        assert_eq!(budget.in_flight(), 0);
    }
}
