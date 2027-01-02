use crate::cli_auth_flows::{
    delete_cli_session_by_id, get_cli_sessions, get_studio_auth_users_compat, get_v1_profile,
    post_cli_authorize, post_cli_complete, post_cli_device_approve, post_cli_device_poll,
    post_cli_device_start, CliLoginFlowState,
};
use crate::config::StudioHostConfig;
use crate::grafana_proxy::proxy_grafana_handler;
use crate::mcp_server::{post_mcp_developer_project, post_mcp_global, post_mcp_project};
use crate::observability::{
    studio_observability_middleware, ObservabilityLayerState, StudioMetricsCollector,
};
use crate::openapi::{get_swagger_json, get_swagger_ui};
use crate::probes::{
    get_acme_challenge, get_bootstrap_status, get_health, get_metrics, get_version,
};
use crate::static_assets::fallback_static_or_bff_handler;
use crate::studio_auth::{
    get_cli_session, get_platform_organizations, get_platform_profile, get_platform_project_detail,
    get_platform_projects, get_studio_session, post_cli_logout, post_studio_login,
    post_studio_logout, post_studio_refresh,
};
use crate::ws_bus::{
    get_realtime_v1_bridge, get_ws_tasks, proxy_realtime_v1_api, TaskBroadcastBus,
};
use axum::middleware;
use axum::routing::{any, get, post};
use axum::Router;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use supacloud_control_bff::{
    build_control_bff_router, ControlBffState, NoopPlatformOps, PlatformOps,
};
use supacloud_meta_db::{
    AuditSink, ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
    MemoryAuditSink, MetaDbPool, PostgresAuditSink, PostgresProjectCatalogStore,
    PostgresStudioSessionStore, ProjectCatalogStore, StudioSessionManager, StudioSessionStore,
};

pub struct StudioHostState {
    pub config: StudioHostConfig,
    pub auth: ControlPlaneAuthResolver,
    pub projects: Arc<dyn ProjectCatalogStore>,
    pub audit: Arc<dyn AuditSink>,
    pub bff_state: Arc<ControlBffState>,
    pub metrics: Arc<StudioMetricsCollector>,
    pub ws_bus: Arc<TaskBroadcastBus>,
    pub cli_flows: CliLoginFlowState,
    pub draining: Arc<AtomicBool>,
    pub http: reqwest::Client,
    pub cluster_mesh_bind_addr: Option<String>,
    pub cluster_discovery:
        Option<Arc<dyn supacloud_runtime_core::cluster_mesh::ClusterDiscoveryStore>>,
}

impl StudioHostState {
    pub fn from_config(config: StudioHostConfig) -> Result<Arc<Self>, String> {
        Self::from_config_with_ops(config, Arc::new(NoopPlatformOps))
    }

    pub fn from_config_with_ops(
        config: StudioHostConfig,
        ops: Arc<dyn PlatformOps>,
    ) -> Result<Arc<Self>, String> {
        let meta_pool = match config.database_url.as_deref() {
            Some(dsn) => Some(MetaDbPool::connect_lazy(dsn, 16)?),
            None => None,
        };

        let session_store: Arc<dyn StudioSessionStore> = match &meta_pool {
            Some(pool) => Arc::new(PostgresStudioSessionStore::new(pool.inner().clone())),
            None => Arc::new(InMemoryStudioSessionStore::new()),
        };
        let projects: Arc<dyn ProjectCatalogStore> = match &meta_pool {
            Some(pool) => Arc::new(PostgresProjectCatalogStore::new(pool.inner().clone())),
            None => Arc::new(InMemoryProjectCatalogStore::default()),
        };
        let audit: Arc<dyn AuditSink> = match &meta_pool {
            Some(pool) => Arc::new(PostgresAuditSink::new(pool.inner().clone())),
            None => Arc::new(MemoryAuditSink::new()),
        };

        Self::with_stores_and_ops(config, meta_pool, session_store, projects, audit, ops)
    }

    pub fn with_stores(
        config: StudioHostConfig,
        meta_pool: Option<MetaDbPool>,
        session_store: Arc<dyn StudioSessionStore>,
        projects: Arc<dyn ProjectCatalogStore>,
        audit: Arc<dyn AuditSink>,
    ) -> Result<Arc<Self>, String> {
        Self::with_stores_and_ops(
            config,
            meta_pool,
            session_store,
            projects,
            audit,
            Arc::new(NoopPlatformOps),
        )
    }

    pub fn with_stores_and_ops(
        config: StudioHostConfig,
        meta_pool: Option<MetaDbPool>,
        session_store: Arc<dyn StudioSessionStore>,
        projects: Arc<dyn ProjectCatalogStore>,
        audit: Arc<dyn AuditSink>,
        ops: Arc<dyn PlatformOps>,
    ) -> Result<Arc<Self>, String> {
        let session_mgr = StudioSessionManager::new(
            session_store,
            config.studio_admin_username.clone(),
            config.studio_admin_password.clone(),
        );
        let auth = ControlPlaneAuthResolver::new(
            config.master_token.clone(),
            session_mgr,
            Arc::clone(&projects),
        );

        let maybe_mesh_pair =
            supacloud_runtime_core::cluster_mesh::PeerMeshNode::from_env_optional("control-bff");
        let cas_explicitly_enabled = std::env::var("SUPACLOUD_CLUSTER_CAS_ENABLED")
            .ok()
            .is_some_and(|v| {
                matches!(
                    v.trim().to_ascii_lowercase().as_str(),
                    "1" | "true" | "yes" | "on"
                )
            });
        let cluster_enabled = maybe_mesh_pair.is_some() || cas_explicitly_enabled;

        let cluster_write_pool = if cluster_enabled {
            std::env::var("SUPACLOUD_CLUSTER_DATABASE_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(&u, 2).ok())
                .or_else(|| meta_pool.as_ref().map(|p| p.inner().clone()))
        } else {
            None
        };
        let cluster_read_pool = if cluster_enabled {
            std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(&u, 2).ok())
        } else {
            None
        };

        let cluster_cas = cluster_write_pool.clone().map(|wp| {
            let store = Arc::new(
                supacloud_runtime_core::cluster_cas::PostgresClusterCasStore::new(
                    wp,
                    cluster_read_pool.clone(),
                ),
            );
            supacloud_runtime_core::cluster_cas::LocalCasMaterializer::new(store)
        });
        let cluster_discovery: Option<
            Arc<dyn supacloud_runtime_core::cluster_mesh::ClusterDiscoveryStore>,
        > = if maybe_mesh_pair.is_some() {
            cluster_write_pool.map(|wp| {
                Arc::new(
                    supacloud_runtime_core::cluster_mesh::PostgresClusterDiscovery::new(
                        wp,
                        cluster_read_pool,
                        15_000,
                    ),
                )
                    as Arc<dyn supacloud_runtime_core::cluster_mesh::ClusterDiscoveryStore>
            })
        } else {
            None
        };
        let (cluster_mesh, cluster_mesh_bind_addr) = match maybe_mesh_pair {
            Some((mesh, bind)) => (Some(mesh), Some(bind)),
            None => (None, None),
        };

        let bff_state = Arc::new(
            ControlBffState::new(
                auth.clone(),
                meta_pool,
                Arc::clone(&audit),
                config.secrets_encryption_key.clone(),
                config.edge_runtime_bin.clone(),
                config.data_gateway_url.clone(),
                config.opsd_url.clone(),
            )
            .with_platform_ops(ops)
            .with_database_url(config.database_url.clone())
            .with_cluster_mesh(cluster_mesh)
            .with_cluster_cas(cluster_cas),
        );

        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("failed to build studio-host http client: {e}"))?;

        Ok(Arc::new(Self {
            config,
            auth,
            projects,
            audit,
            bff_state,
            metrics: Arc::new(StudioMetricsCollector::new()),
            ws_bus: Arc::new(TaskBroadcastBus::new()),
            cli_flows: CliLoginFlowState::new(),
            draining: Arc::new(AtomicBool::new(false)),
            http,
            cluster_mesh_bind_addr,
            cluster_discovery,
        }))
    }

    pub fn set_draining(&self, draining: bool) {
        self.draining.store(draining, Ordering::Release);
    }
}

pub fn build_studio_host_router(state: Arc<StudioHostState>) -> Router {
    let obs_state = ObservabilityLayerState {
        metrics: Arc::clone(&state.metrics),
        rate_limit_max: state.config.rate_limit_max,
    };

    let bff_router = build_control_bff_router(Arc::clone(&state.bff_state));

    let studio_routes = Router::new()
        .route("/health", get(get_health))
        .route("/version", get(get_version))
        .route("/v1/version", get(get_version))
        .route("/metrics", get(get_metrics))
        .route(
            "/.well-known/acme-challenge/{token}",
            get(get_acme_challenge),
        )
        .route("/api/bootstrap/status", get(get_bootstrap_status))
        .route("/grafana", any(proxy_grafana_handler))
        .route("/grafana/{*rest}", any(proxy_grafana_handler))
        .route("/auth/login", post(post_studio_login))
        .route("/auth/refresh", post(post_studio_refresh))
        .route("/auth/session", get(get_studio_session))
        .route("/auth/logout", post(post_studio_logout))
        .route("/auth/cli/session", get(get_cli_session))
        .route("/auth/cli/sessions", get(get_cli_sessions))
        .route(
            "/auth/cli/sessions/{id}",
            axum::routing::delete(delete_cli_session_by_id),
        )
        .route("/auth/cli/authorize", post(post_cli_authorize))
        .route("/auth/cli/complete", post(post_cli_complete))
        .route("/auth/cli/device", post(post_cli_device_start))
        .route("/auth/cli/device/approve", post(post_cli_device_approve))
        .route("/auth/cli/device/poll", post(post_cli_device_poll))
        .route("/auth/cli/logout", post(post_cli_logout))
        .route("/auth/users", get(get_studio_auth_users_compat))
        .route("/v1/profile", get(get_v1_profile))
        .route("/platform/projects", get(get_platform_projects))
        .route("/api/platform/projects", get(get_platform_projects))
        .route(
            "/platform/projects/{project_ref}",
            get(get_platform_project_detail),
        )
        .route(
            "/api/platform/projects/{project_ref}",
            get(get_platform_project_detail),
        )
        .route("/platform/organizations", get(get_platform_organizations))
        .route(
            "/api/platform/organizations",
            get(get_platform_organizations),
        )
        .route("/platform/profile", get(get_platform_profile))
        .route("/api/platform/profile", get(get_platform_profile))
        .route("/swagger/json", get(get_swagger_json))
        .route("/swagger", get(get_swagger_ui))
        .route("/ws/tasks", get(get_ws_tasks))
        .route("/realtime/v1/websocket", get(get_realtime_v1_bridge))
        .route(
            "/realtime/v1/crdt/{tenant}/{room}",
            get(get_realtime_v1_bridge),
        )
        .route(
            "/realtime/v1/shapes/{tenant}/{shape}",
            get(get_realtime_v1_bridge),
        )
        .route("/realtime/v1/api", any(proxy_realtime_v1_api))
        .route("/realtime/v1/api/", any(proxy_realtime_v1_api))
        .route("/realtime/v1/api/{*rest}", any(proxy_realtime_v1_api))
        .route("/mcp", post(post_mcp_global))
        .route("/mcp/projects/{project_ref}", post(post_mcp_project))
        .route(
            "/mcp/developer/projects/{project_ref}",
            post(post_mcp_developer_project),
        )
        .fallback(fallback_static_or_bff_handler)
        .with_state(state);

    studio_routes
        .merge(bff_router)
        .layer(middleware::from_fn_with_state(
            obs_state,
            studio_observability_middleware,
        ))
}

pub async fn run_studio_host_with_args(args: &[String]) -> Result<(), String> {
    run_studio_host_with_ops(args, Arc::new(NoopPlatformOps)).await
}

pub async fn run_studio_host_with_ops(
    args: &[String],
    ops: Arc<dyn PlatformOps>,
) -> Result<(), String> {
    let mut config = StudioHostConfig::from_env();
    let mut idx = 0;
    while idx < args.len() {
        match args[idx].as_str() {
            "--bind" => {
                let val = args
                    .get(idx + 1)
                    .ok_or_else(|| "--bind requires <host:port>".to_owned())?;
                config.bind_addr = val.clone();
                idx += 2;
            }
            "--web-console-dir" => {
                let val = args
                    .get(idx + 1)
                    .ok_or_else(|| "--web-console-dir requires <path>".to_owned())?;
                config.web_console_dir = Some(std::path::PathBuf::from(val));
                idx += 2;
            }
            other => {
                return Err(format!("unknown studio-host flag: {other}"));
            }
        }
    }

    let state = StudioHostState::from_config_with_ops(config.clone(), ops)?;
    let mesh_cancel = tokio_util::sync::CancellationToken::new();
    if let (Some(mesh), Some(mesh_bind)) = (
        state.bff_state.cluster_mesh.as_ref(),
        state.cluster_mesh_bind_addr.as_ref(),
    ) {
        if let Ok(mesh_listener) = tokio::net::TcpListener::bind(mesh_bind).await {
            tracing::info!(
                node_id = %mesh.node_id(),
                bind = %mesh_bind,
                advertise = %mesh.advertise_addr(),
                "supacloud-studio-host control-bff cluster peer mesh active"
            );
            tokio::spawn(Arc::clone(mesh).serve_tcp_listener(mesh_listener, mesh_cancel.clone()));
            if let Some(ref disc) = state.cluster_discovery {
                mesh.spawn_discovery_loop(
                    Arc::clone(disc),
                    Duration::from_secs(3),
                    mesh_cancel.clone(),
                );
            }
        }
    }

    if state.bff_state.meta_pool.is_some() {
        supacloud_control_bff::platform_cutover::spawn_compat_telemetry_flush_loop(Arc::clone(
            &state.bff_state,
        ));
    }

    let app = build_studio_host_router(Arc::clone(&state));
    let listener = tokio::net::TcpListener::bind(&config.bind_addr)
        .await
        .map_err(|e| format!("failed to bind studio-host on {}: {e}", config.bind_addr))?;

    tracing::info!(
        bind_addr = %config.bind_addr,
        web_console_dir = ?config.web_console_dir,
        "supacloud-studio-host listening"
    );

    let drain_state = Arc::clone(&state);
    let cancel_on_drain = mesh_cancel.clone();
    let res = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown_signal().await;
        drain_state.set_draining(true);
        cancel_on_drain.cancel();
        tracing::info!("supacloud-studio-host entering graceful drain");
    })
    .await
    .map_err(|e| format!("studio-host server error: {e}"));
    mesh_cancel.cancel();
    res
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = sigterm.recv() => {},
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
