#[cfg(all(target_os = "linux", target_env = "musl"))]
#[global_allocator]
static GLOBAL_ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

use std::env;
use std::net::SocketAddr;
use supacloud_realtime_gateway::{
    create_router, AppState, ChannelHub, CrdtRoomHub, PostgresListenerManager, ShapeStreamHub,
    TenantRegistry,
};
use supacloud_runtime_core::{init_tracing, resolve_socket_addr, shutdown_signal};
use tracing::info;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    if env::args().skip(1).any(|arg| arg == "--version") {
        println!("SupaCloud Version: {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    init_tracing("info,supacloud_realtime_gateway=debug,tower_http=info");

    let addr = resolve_socket_addr(
        "REALTIME_BIND_HOST",
        &["REALTIME_PORT", "PORT"],
        "0.0.0.0",
        4000,
    )?;

    let global_jwt_secret = env::var("API_JWT_SECRET")
        .or_else(|_| env::var("JWT_SECRET"))
        .or_else(|_| env::var("SUPACLOUD_JWT_SECRET"))
        .ok();

    info!(
        version = env!("CARGO_PKG_VERSION"),
        "Starting SupaCloud native Realtime Gateway"
    );

    let hub = ChannelHub::new();
    let mesh_cancel = tokio_util::sync::CancellationToken::new();
    let mut active_mesh_and_lease_pool = None;
    if let Some((mesh, mesh_bind_addr)) =
        supacloud_runtime_core::cluster_mesh::PeerMeshNode::from_env_optional("realtime-gateway")
    {
        hub.attach_cluster_mesh(mesh.clone());
        let mesh_listener = tokio::net::TcpListener::bind(&mesh_bind_addr).await?;
        info!(
            node_id = %mesh.node_id(),
            bind = %mesh_bind_addr,
            advertise = %mesh.advertise_addr(),
            "Realtime Gateway cluster peer mesh enabled"
        );
        tokio::spawn(
            mesh.clone()
                .serve_tcp_listener(mesh_listener, mesh_cancel.clone()),
        );
        let mut lease_write_pool = None;
        if let Some(cluster_db_url) = env::var("SUPACLOUD_CLUSTER_DATABASE_URL")
            .or_else(|_| env::var("META_DATABASE_URL"))
            .or_else(|_| env::var("DATABASE_URL"))
            .ok()
            .filter(|s| !s.trim().is_empty())
        {
            if let Ok(write_pool) =
                supacloud_runtime_core::pg_pool::build_pg_pool(&cluster_db_url, 2)
            {
                lease_write_pool = Some(write_pool.clone());
                let read_pool = env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(&u, 2).ok());
                let discovery = std::sync::Arc::new(
                    supacloud_runtime_core::cluster_mesh::PostgresClusterDiscovery::new(
                        write_pool, read_pool, 15_000,
                    ),
                );
                mesh.spawn_discovery_loop(
                    discovery,
                    std::time::Duration::from_secs(3),
                    mesh_cancel.clone(),
                );
            }
        }
        active_mesh_and_lease_pool = Some((mesh, lease_write_pool));
    }
    let registry = TenantRegistry::new(global_jwt_secret);

    let crdt_hub = CrdtRoomHub::with_tenant_registry(registry.clone());
    let crdt_retention_worker = crdt_hub.start_retention_worker(registry.clone());
    let crdt_hub_shutdown = crdt_hub.clone();

    let shape_hub = ShapeStreamHub::with_tenant_registry(registry.clone());
    let shape_retention_worker = shape_hub.start_retention_worker(registry.clone());
    let shape_hub_shutdown = shape_hub.clone();

    let pg_manager = PostgresListenerManager::with_shape_hub(hub.clone(), shape_hub.clone());
    if let Some((mesh, maybe_write_pool)) = active_mesh_and_lease_pool {
        let lease_store: std::sync::Arc<dyn supacloud_realtime_gateway::SlotLeaseStore> =
            match maybe_write_pool {
                Some(wp) => supacloud_realtime_gateway::PostgresSlotLeaseStore::new(wp),
                None => supacloud_realtime_gateway::InMemorySlotLeaseStore::new(),
            };
        let coord = supacloud_realtime_gateway::RealtimeClusterCoordinator::attach(
            mesh,
            lease_store,
            hub.clone(),
            Some(shape_hub.clone()),
            Some(crdt_hub.clone()),
        );
        pg_manager.attach_cluster_coordinator(coord);
    }

    let control_token = env::var("REALTIME_CONTROL_TOKEN").unwrap_or_default();
    if control_token.is_empty() {
        return Err(
            "REALTIME_CONTROL_TOKEN is required before the realtime control API can start".into(),
        );
    }

    let pg_manager_shutdown = pg_manager.clone();
    let state = AppState {
        registry,
        hub,
        pg_manager,
        crdt_hub,
        shape_hub,
        control_token,
    };

    let app = create_router(state);

    info!("Realtime Gateway listening on http://{}", addr);

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown_signal().await;
        let handed_off = pg_manager_shutdown.shutdown_and_drain().await;
        if !handed_off.is_empty() {
            info!(
                tenants = handed_off.len(),
                "Handed off WAL replication slot leases before graceful shutdown"
            );
        }
    })
    .await?;

    mesh_cancel.cancel();
    crdt_retention_worker.shutdown().await;
    shape_retention_worker.shutdown().await;
    crdt_hub_shutdown.flush_all().await;
    shape_hub_shutdown.flush_all().await;
    info!("Realtime Gateway stopped cleanly");
    Ok(())
}
