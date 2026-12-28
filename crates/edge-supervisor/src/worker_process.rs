//! Demand-spawned thin Bun worker supervisor (`packages/edge-runtime/thin-worker.ts`).

use crate::egress_policy::EdgeProjectEgressPolicy;
use base64::{engine::general_purpose::STANDARD as BASE64_STD, Engine};
use reqwest::Client;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinWorkerDispatchSpec {
    pub project_ref: String,
    pub slug: String,
    pub function_path: String,
    pub project_root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub function_version: Option<String>,
    pub is_background: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub egress_policy: Option<EdgeProjectEgressPolicy>,
    pub env: BTreeMap<String, String>,
}

struct RunningThinWorker {
    child: Child,
    base_url: String,
    token: String,
}

impl RunningThinWorker {
    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}

pub struct ThinWorkerSupervisor {
    inner: Mutex<Option<RunningThinWorker>>,
    client: Client,
}

impl Default for ThinWorkerSupervisor {
    fn default() -> Self {
        Self::new()
    }
}

impl ThinWorkerSupervisor {
    pub fn new() -> Self {
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(300))
            .build()
            .expect("thin worker HTTP client");
        Self {
            inner: Mutex::new(None),
            client,
        }
    }

    pub fn resolve_bun_binary() -> Option<PathBuf> {
        if let Ok(explicit) = std::env::var("SUPACLOUD_BUN_BIN") {
            let p = PathBuf::from(explicit.trim());
            if p.is_file() {
                return Some(p);
            }
        }
        let standard = PathBuf::from("/usr/local/bun/bin/bun");
        if standard.is_file() {
            return Some(standard);
        }
        if let Ok(path_var) = std::env::var("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let cand = dir.join("bun");
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
        None
    }

    pub fn resolve_worker_entry() -> Option<PathBuf> {
        if let Ok(explicit) = std::env::var("SUPACLOUD_EDGE_THIN_WORKER_ENTRY") {
            let p = PathBuf::from(explicit.trim());
            if p.is_file() {
                return Some(p);
            }
        }
        let candidates = [
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../packages/edge-runtime/thin-worker.ts"),
            PathBuf::from("/opt/supacloud/current/packages/edge-runtime/thin-worker.ts"),
            PathBuf::from("packages/edge-runtime/thin-worker.ts"),
        ];
        candidates.into_iter().find(|p| p.is_file())
    }

    pub fn can_spawn() -> bool {
        if matches!(
            std::env::var("SUPACLOUD_EDGE_ZERO_IDLE_MOCK").as_deref(),
            Ok("1") | Ok("true")
        ) {
            return false;
        }
        Self::resolve_bun_binary().is_some() && Self::resolve_worker_entry().is_some()
    }

    pub async fn ensure_started(&self) -> Result<(String, String), String> {
        let mut guard = self.inner.lock().await;
        if let Some(ref mut running) = *guard {
            if running.is_alive() {
                return Ok((running.base_url.clone(), running.token.clone()));
            }
            let _ = running.child.kill().await;
            *guard = None;
        }

        let bun_bin = Self::resolve_bun_binary()
            .ok_or_else(|| "bun binary not found for thin worker".to_owned())?;
        let entry = Self::resolve_worker_entry()
            .ok_or_else(|| "packages/edge-runtime/thin-worker.ts not found".to_owned())?;

        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("failed to reserve ephemeral thin-worker port: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("failed to read ephemeral thin-worker port: {e}"))?
            .port();
        drop(listener);

        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let base_url = format!("http://127.0.0.1:{port}");

        let mut cmd = Command::new(bun_bin);
        cmd.arg("run")
            .arg(entry)
            .env("SUPACLOUD_WORKER_HOST", "127.0.0.1")
            .env("SUPACLOUD_WORKER_PORT", port.to_string())
            .env("SUPACLOUD_WORKER_TOKEN", &token)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn thin Bun worker: {e}"))?;

        let health_url = format!("{base_url}/health");
        let mut healthy = false;
        for _ in 0..100 {
            if !matches!(child.try_wait(), Ok(None)) {
                return Err("thin Bun worker exited before becoming healthy".to_owned());
            }
            if let Ok(resp) = self
                .client
                .get(&health_url)
                .timeout(Duration::from_millis(250))
                .send()
                .await
            {
                if resp.status().is_success() {
                    healthy = true;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if !healthy {
            let _ = child.kill().await;
            return Err("thin Bun worker failed health probe within 5s".to_owned());
        }

        *guard = Some(RunningThinWorker {
            child,
            base_url: base_url.clone(),
            token: token.clone(),
        });
        Ok((base_url, token))
    }

    pub async fn is_running(&self) -> bool {
        let mut guard = self.inner.lock().await;
        if let Some(ref mut w) = *guard {
            if w.is_alive() {
                return true;
            }
            *guard = None;
        }
        false
    }

    pub async fn encode_spec_header(spec: &ThinWorkerDispatchSpec) -> Result<String, String> {
        let bytes = serde_json::to_vec(spec).map_err(|e| e.to_string())?;
        Ok(BASE64_STD.encode(bytes))
    }

    pub async fn cancel_task(&self, task_id: &str) -> bool {
        let target = {
            let mut guard = self.inner.lock().await;
            match guard.as_mut() {
                Some(w) => {
                    if w.is_alive() {
                        Some((w.base_url.clone(), w.token.clone()))
                    } else {
                        None
                    }
                }
                None => None,
            }
        };
        let Some((base, token)) = target else {
            return false;
        };
        self.client
            .post(format!("{base}/_worker/cancel/{task_id}"))
            .header("x-supacloud-worker-token", token)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    }

    pub async fn preheat(
        &self,
        project_ref: &str,
        slug: &str,
        function_path: &Path,
        project_root: &Path,
        module_version: Option<&str>,
        env: &BTreeMap<String, String>,
    ) -> Result<bool, String> {
        let (base, token) = self.ensure_started().await?;
        let resp = self
            .client
            .post(format!("{base}/_worker/preheat"))
            .header("x-supacloud-worker-token", token)
            .json(&json!({
                "projectRef": project_ref,
                "slug": slug,
                "functionPath": function_path.to_string_lossy(),
                "projectRoot": project_root.to_string_lossy(),
                "moduleVersion": module_version,
                "env": env,
            }))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let val: Value = resp.json().await.unwrap_or_default();
        Ok(val
            .get("preheated")
            .and_then(Value::as_bool)
            .unwrap_or(false))
    }

    pub async fn invalidate(&self, project_ref: &str, slug: Option<&str>) {
        let target = {
            let mut guard = self.inner.lock().await;
            match guard.as_mut() {
                Some(w) => {
                    if w.is_alive() {
                        Some((w.base_url.clone(), w.token.clone()))
                    } else {
                        None
                    }
                }
                None => None,
            }
        };
        let Some((base, token)) = target else {
            return;
        };
        let mut body = json!({ "projectRef": project_ref });
        if let Some(s) = slug {
            body["slug"] = Value::String(s.to_owned());
        }
        let _ = self
            .client
            .post(format!("{base}/_worker/invalidate"))
            .header("x-supacloud-worker-token", token)
            .json(&body)
            .send()
            .await;
    }

    pub async fn quarantine_and_kill(&self) {
        let mut guard = self.inner.lock().await;
        if let Some(mut w) = guard.take() {
            let _ = w.child.kill().await;
        }
    }
}
