//! Control-plane `all | api | worker` process role capabilities and `:9099` worker health probe server.
//!
//! Exact 1:1 Rust port of `packages/management-api/src/runtime/process-role.ts`.

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ManagementProcessRole {
    All,
    Api,
    Worker,
}

impl ManagementProcessRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Api => "api",
            Self::Worker => "worker",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "all" => Ok(Self::All),
            "api" => Ok(Self::Api),
            "worker" => Ok(Self::Worker),
            other => Err(format!(
                "Invalid SupaCloud process role '{other}'. Expected one of: all, api, worker"
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessRoleCapabilities {
    pub role: ManagementProcessRole,
    pub run_http_server: bool,
    pub run_heavy_workers: bool,
    pub run_control_reconcilers: bool,
    pub run_worker_health_server: bool,
}

pub fn get_process_role_capabilities(role: ManagementProcessRole) -> ProcessRoleCapabilities {
    ProcessRoleCapabilities {
        role,
        run_http_server: role != ManagementProcessRole::Worker,
        run_heavy_workers: role != ManagementProcessRole::Api,
        run_control_reconcilers: role != ManagementProcessRole::Worker,
        run_worker_health_server: role == ManagementProcessRole::Worker,
    }
}

pub fn resolve_management_process_role(
    args: &[String],
    env_role: Option<&str>,
) -> Result<ManagementProcessRole, String> {
    let mut raw_role: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if let Some(val) = arg.strip_prefix("--role=") {
            raw_role = Some(val.trim().to_ascii_lowercase());
            break;
        }
        if arg == "--role" {
            let Some(next) = args.get(i + 1).filter(|s| !s.starts_with('-')) else {
                return Err("Flag --role requires a value of 'all', 'api', or 'worker'".to_owned());
            };
            raw_role = Some(next.trim().to_ascii_lowercase());
            break;
        }
        i += 1;
    }

    if raw_role.is_none() {
        if let Some(er) = env_role.map(str::trim).filter(|s| !s.is_empty()) {
            raw_role = Some(er.to_ascii_lowercase());
        }
    }

    match raw_role {
        None => Ok(ManagementProcessRole::All),
        Some(r) => ManagementProcessRole::parse(&r),
    }
}

pub fn is_server_startup_invocation(args: &[String]) -> bool {
    if args.is_empty() {
        return true;
    }
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--server" || arg.starts_with("--role=") {
            i += 1;
            continue;
        }
        if arg == "--role" {
            i += 2;
            continue;
        }
        return false;
    }
    true
}

#[derive(Clone)]
struct WorkerHealthState {
    role: ManagementProcessRole,
    draining: Arc<AtomicBool>,
    active_workers: Arc<RwLock<Vec<String>>>,
}

async fn worker_health_handler(State(state): State<WorkerHealthState>) -> Response {
    let workers = state.active_workers.read().clone();
    (
        StatusCode::OK,
        Json(json!({
            "status": "ok",
            "role": state.role.as_str(),
            "workers": workers,
        })),
    )
        .into_response()
}

async fn worker_ready_handler(State(state): State<WorkerHealthState>) -> Response {
    let draining = state.draining.load(Ordering::Relaxed);
    let workers = state.active_workers.read().clone();
    let code = if draining {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::OK
    };
    (
        code,
        Json(json!({
            "status": if draining { "draining" } else { "ready" },
            "role": state.role.as_str(),
            "workers": workers,
        })),
    )
        .into_response()
}

pub struct WorkerHealthServerHandle {
    pub addr: SocketAddr,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl WorkerHealthServerHandle {
    pub fn stop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

pub async fn start_worker_health_server(
    port_override: Option<u16>,
    role: ManagementProcessRole,
    draining: Arc<AtomicBool>,
    active_workers: Arc<RwLock<Vec<String>>>,
) -> Result<Option<WorkerHealthServerHandle>, String> {
    if std::env::var("SUPACLOUD_WORKER_HEALTH_DISABLED").as_deref() == Ok("true") {
        return Ok(None);
    }
    let port = match port_override {
        Some(p) => p,
        None => {
            let parsed = std::env::var("SUPACLOUD_WORKER_HEALTH_PORT")
                .ok()
                .and_then(|s| s.parse::<u16>().ok());
            match parsed {
                Some(0) => return Ok(None),
                Some(p) => p,
                None => 9099,
            }
        }
    };

    let state = WorkerHealthState {
        role,
        draining,
        active_workers,
    };
    let app = Router::new()
        .route("/health", get(worker_health_handler))
        .route("/ready", get(worker_ready_handler))
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(json!({ "error": "Not found" }))) })
        .with_state(state);

    let listener = TcpListener::bind(("0.0.0.0", port))
        .await
        .map_err(|e| format!("Failed to bind worker health server on port {port}: {e}"))?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    let (tx, rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = rx.await;
            })
            .await;
    });

    Ok(Some(WorkerHealthServerHandle {
        addr,
        shutdown_tx: Some(tx),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_process_role_flags_and_capabilities() {
        assert_eq!(
            resolve_management_process_role(&[], None).unwrap(),
            ManagementProcessRole::All
        );
        assert_eq!(
            resolve_management_process_role(&["--role=api".to_owned()], None).unwrap(),
            ManagementProcessRole::Api
        );
        assert_eq!(
            resolve_management_process_role(
                &["--role".to_owned(), "worker".to_owned()],
                Some("api")
            )
            .unwrap(),
            ManagementProcessRole::Worker
        );
        assert!(resolve_management_process_role(&["--role".to_owned()], None).is_err());
        assert!(resolve_management_process_role(&["--role=bogus".to_owned()], None).is_err());

        let worker_caps = get_process_role_capabilities(ManagementProcessRole::Worker);
        assert!(!worker_caps.run_http_server);
        assert!(worker_caps.run_heavy_workers);
        assert!(!worker_caps.run_control_reconcilers);
        assert!(worker_caps.run_worker_health_server);
    }

    #[tokio::test]
    async fn worker_health_probe_flips_ready_to_503_when_draining() {
        let draining = Arc::new(AtomicBool::new(false));
        let workers = Arc::new(RwLock::new(vec![
            "pgflow-task".to_owned(),
            "platform-jobs".to_owned(),
        ]));
        let mut handle = start_worker_health_server(
            Some(0),
            ManagementProcessRole::Worker,
            draining.clone(),
            workers,
        )
        .await
        .unwrap()
        .expect("server started");

        let client = reqwest::Client::new();
        let base = format!("http://127.0.0.1:{}", handle.addr.port());
        let ok_ready = client.get(format!("{base}/ready")).send().await.unwrap();
        assert_eq!(ok_ready.status(), 200);
        let body: serde_json::Value = ok_ready.json().await.unwrap();
        assert_eq!(body["status"], "ready");

        draining.store(true, Ordering::Relaxed);
        let drain_ready = client.get(format!("{base}/ready")).send().await.unwrap();
        assert_eq!(drain_ready.status(), 503);
        let drain_body: serde_json::Value = drain_ready.json().await.unwrap();
        assert_eq!(drain_body["status"], "draining");

        handle.stop();
    }
}
