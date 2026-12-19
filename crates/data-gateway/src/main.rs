use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use supacloud_contracts::DataPlaneSnapshot;
use supacloud_data_gateway::{
    gateway::{
        BackgroundQueuePort, DevSessionRegistry, InMemoryBackgroundQueue, PostgresPgmqQueue,
        SnapshotRegistry, TelemetryHub,
    },
    locks::{DistributedLockPort, TenantPostgresLockStore},
    pgredis::{PgredisConfig, TenantCacheRegistry},
    server::{build_data_gateway_router, DataGatewayState},
};
use supacloud_fs_authority::SnapshotFileStore;
use supacloud_runtime_core::{init_tracing, resolve_socket_addr, shutdown_signal};
use tracing::info;

#[tokio::main]
async fn main() {
    init_tracing("info,supacloud_data_gateway=debug");

    let state_dir = PathBuf::from(
        std::env::var("SUPACLOUD_STATE_DIR").unwrap_or_else(|_| "/var/lib/supacloud".to_owned()),
    );
    let signing_key = std::env::var("SUPACLOUD_SNAPSHOT_SIGNING_KEY")
        .unwrap_or_else(|_| "supacloud-default-local-snapshot-key".to_owned())
        .into_bytes();

    let snap_store = SnapshotFileStore::new(&state_dir);
    let initial_snapshot = snap_store
        .load_verified(&signing_key)
        .ok()
        .flatten()
        .unwrap_or_else(|| {
            DataPlaneSnapshot::unsigned(0, "2026-12-19T00:00:00.000Z", false, BTreeMap::new())
        });

    let snapshots = Arc::new(SnapshotRegistry::new(
        snap_store,
        signing_key,
        initial_snapshot,
    ));

    let control_db_dsn = std::env::var("DATABASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty());

    let queue: Arc<dyn BackgroundQueuePort> = if let Some(ref dsn) = control_db_dsn {
        match tokio_postgres::connect(dsn, tokio_postgres::NoTls).await {
            Ok((client, conn)) => {
                tokio::spawn(async move {
                    let _ = conn.await;
                });
                Arc::new(PostgresPgmqQueue::new(client))
            }
            Err(_) => Arc::new(InMemoryBackgroundQueue::default()),
        }
    } else {
        Arc::new(InMemoryBackgroundQueue::default())
    };

    let internal_token = std::env::var("DATA_GATEWAY_INTERNAL_TOKEN")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("MASTER_TOKEN")
                .ok()
                .filter(|s| !s.trim().is_empty())
        });

    let pgredis_cfg = PgredisConfig::from_env(internal_token.as_deref());
    let pgredis = Arc::new(TenantCacheRegistry::new(pgredis_cfg, None));
    let locks: Arc<dyn DistributedLockPort> = Arc::new(TenantPostgresLockStore::new(
        pgredis.clone(),
        control_db_dsn,
    ));

    {
        let sweeper = pgredis.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(60));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticker.tick().await;
                let _ = sweeper.sweep_expired(500).await;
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

    let app = build_data_gateway_router(Arc::new(DataGatewayState {
        snapshots,
        queue,
        telemetry: Arc::new(TelemetryHub::new(2048)),
        dev_sessions: Arc::new(DevSessionRegistry::default()),
        pgredis,
        locks,
        worker_supervisor_url: std::env::var("WORKER_SUPERVISOR_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:9114".to_owned()),
        storage_upstream_url: std::env::var("STORAGE_DATA_PLANE_INTERNAL")
            .unwrap_or_else(|_| "http://127.0.0.1:9108".to_owned()),
        jwt_secret_fallback: std::env::var("JWT_SECRET").ok().map(String::into_bytes),
        internal_token,
        platform_capability_secret,
        http: reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .expect("http client"),
    }));

    info!("SupaCloud Rust Data-Plane Gateway listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .unwrap();
}
