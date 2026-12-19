use std::sync::Arc;
use std::time::Duration;
use supacloud_runtime_core::{init_tracing, resolve_socket_addr, shutdown_signal};
use supacloud_worker_supervisor::{
    pool::{OsSignalWorkerDriver, WorkerPoolSupervisor},
    server::{build_supervisor_router, SupervisorHttpState},
};
use tracing::info;

#[tokio::main]
async fn main() {
    init_tracing("info,supacloud_worker_supervisor=debug");

    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .expect("http client");

    let pool = Arc::new(WorkerPoolSupervisor::new(
        8,
        32,
        256 * 1024 * 1024,
        Duration::from_secs(5),
        Arc::new(OsSignalWorkerDriver { http: http.clone() }),
    ));

    let addr = resolve_socket_addr(
        "WORKER_SUPERVISOR_BIND_HOST",
        &["WORKER_SUPERVISOR_PORT"],
        "127.0.0.1",
        9114,
    )
    .expect("invalid WORKER_SUPERVISOR bind address");

    let app = build_supervisor_router(Arc::new(SupervisorHttpState {
        pool,
        bun_worker_url: std::env::var("BUN_EDGE_WORKER_INTERNAL_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:9105".to_owned()),
        http,
    }));

    info!("SupaCloud Rust Worker Pool Supervisor listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .unwrap();
}
