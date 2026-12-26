use dashmap::DashMap;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use supacloud_contracts::is_operational_project_ref;
use thiserror::Error;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Matches `docs/edge-function-lifecycle-proposal.md` exact lifecycle states.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkerInstanceState {
    Loading,
    Initializing,
    Ready,
    Draining,
    Destroying,
    Closed,
    Quarantined,
}

pub const MIN_EDGE_RUNTIME_COMPAT_EPOCH: u32 = 2;
pub const CURRENT_EDGE_RUNTIME_COMPAT_EPOCH: u32 = 2;
pub const MAX_EDGE_RUNTIME_COMPAT_EPOCH: u32 = 1_000_000;
pub const EDGE_RUNTIME_SUPPORTED_COMPAT_FLAGS: &[&str] = &[
    "allow_shared_fetch_cache",
    "strict_fetch_cache_mode",
    "strict_fetch_redirect_error",
    "strict_response_type",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeCompatWindow {
    pub min_supported_epoch: u32,
    pub max_supported_epoch: u32,
    pub deprecated_below_epoch: u32,
}

impl Default for RuntimeCompatWindow {
    fn default() -> Self {
        Self {
            min_supported_epoch: MIN_EDGE_RUNTIME_COMPAT_EPOCH,
            max_supported_epoch: CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
            deprecated_below_epoch: CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
        }
    }
}

fn parse_optional_epoch_value(raw: Option<&str>, env_name: &str) -> Result<Option<u32>, String> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let parsed = trimmed.parse::<u32>().map_err(|_| {
        format!("{env_name} must be a positive integer compatibility epoch (got '{trimmed}')")
    })?;
    if parsed == 0 || parsed > MAX_EDGE_RUNTIME_COMPAT_EPOCH {
        return Err(format!(
            "{env_name} must be between 1 and {MAX_EDGE_RUNTIME_COMPAT_EPOCH} (got {parsed})"
        ));
    }
    Ok(Some(parsed))
}

impl RuntimeCompatWindow {
    pub fn new(
        min_supported_epoch: u32,
        max_supported_epoch: u32,
        deprecated_below_epoch: u32,
    ) -> Result<Self, String> {
        if min_supported_epoch < MIN_EDGE_RUNTIME_COMPAT_EPOCH {
            return Err(format!(
                "min_supported_epoch ({min_supported_epoch}) cannot be below retired epoch floor ({MIN_EDGE_RUNTIME_COMPAT_EPOCH})"
            ));
        }
        if max_supported_epoch > MAX_EDGE_RUNTIME_COMPAT_EPOCH {
            return Err(format!(
                "max_supported_epoch ({max_supported_epoch}) exceeds maximum ({MAX_EDGE_RUNTIME_COMPAT_EPOCH})"
            ));
        }
        if min_supported_epoch > max_supported_epoch {
            return Err(format!(
                "min_supported_epoch ({min_supported_epoch}) cannot exceed max_supported_epoch ({max_supported_epoch})"
            ));
        }
        if deprecated_below_epoch != 0
            && (deprecated_below_epoch < min_supported_epoch
                || deprecated_below_epoch > max_supported_epoch.saturating_add(1))
        {
            return Err(format!(
                "deprecated_below_epoch ({deprecated_below_epoch}) must be 0 ('none') or lie within [{min_supported_epoch}, {}]",
                max_supported_epoch.saturating_add(1)
            ));
        }
        Ok(Self {
            min_supported_epoch,
            max_supported_epoch,
            deprecated_below_epoch,
        })
    }

    pub fn from_lookup<'a, F>(mut lookup: F) -> Result<Self, String>
    where
        F: FnMut(&str) -> Option<&'a str>,
    {
        let min_supported_epoch = parse_optional_epoch_value(
            lookup("EDGE_RUNTIME_MIN_COMPAT_EPOCH"),
            "EDGE_RUNTIME_MIN_COMPAT_EPOCH",
        )?
        .unwrap_or(MIN_EDGE_RUNTIME_COMPAT_EPOCH);
        let max_supported_epoch = parse_optional_epoch_value(
            lookup("EDGE_RUNTIME_MAX_COMPAT_EPOCH"),
            "EDGE_RUNTIME_MAX_COMPAT_EPOCH",
        )?
        .unwrap_or(CURRENT_EDGE_RUNTIME_COMPAT_EPOCH);
        let deprecated_below_epoch = match lookup("EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) if raw.eq_ignore_ascii_case("none") => 0,
            raw => parse_optional_epoch_value(raw, "EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH")?
                .unwrap_or_else(|| {
                    CURRENT_EDGE_RUNTIME_COMPAT_EPOCH
                        .max(min_supported_epoch)
                        .min(max_supported_epoch)
                }),
        };
        Self::new(
            min_supported_epoch,
            max_supported_epoch,
            deprecated_below_epoch,
        )
    }

    pub fn from_env() -> Result<Self, String> {
        let min_raw = std::env::var("EDGE_RUNTIME_MIN_COMPAT_EPOCH").ok();
        let max_raw = std::env::var("EDGE_RUNTIME_MAX_COMPAT_EPOCH").ok();
        let dep_raw = std::env::var("EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH").ok();
        Self::from_lookup(|key| match key {
            "EDGE_RUNTIME_MIN_COMPAT_EPOCH" => min_raw.as_deref(),
            "EDGE_RUNTIME_MAX_COMPAT_EPOCH" => max_raw.as_deref(),
            "EDGE_RUNTIME_DEPRECATED_BELOW_COMPAT_EPOCH" => dep_raw.as_deref(),
            _ => None,
        })
    }

    pub fn current_epoch(&self) -> u32 {
        CURRENT_EDGE_RUNTIME_COMPAT_EPOCH
            .max(self.min_supported_epoch.max(MIN_EDGE_RUNTIME_COMPAT_EPOCH))
            .min(self.max_supported_epoch)
    }

    pub fn check_admission(&self, compat_epoch: u32) -> Result<Option<String>, SupervisorError> {
        let effective_min = self.min_supported_epoch.max(MIN_EDGE_RUNTIME_COMPAT_EPOCH);
        if compat_epoch > self.max_supported_epoch {
            return Err(SupervisorError::CompatEpochTooNew {
                requested: compat_epoch,
                max_supported: self.max_supported_epoch,
            });
        }
        if compat_epoch < effective_min {
            return Err(SupervisorError::CompatEpochRetired {
                requested: compat_epoch,
                min_supported: effective_min,
            });
        }
        if self.deprecated_below_epoch > 0 && compat_epoch < self.deprecated_below_epoch {
            Ok(Some(format!(
                "compat_epoch {compat_epoch} is deprecated below {}",
                self.deprecated_below_epoch
            )))
        } else {
            Ok(None)
        }
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum SupervisorError {
    #[error("COMPAT_EPOCH_TOO_NEW: artifact epoch {requested} exceeds host max {max_supported}")]
    CompatEpochTooNew { requested: u32, max_supported: u32 },
    #[error("COMPAT_EPOCH_RETIRED: artifact epoch {requested} is below host min {min_supported}")]
    CompatEpochRetired { requested: u32, min_supported: u32 },
    #[error("TENANT_CONCURRENCY_EXCEEDED: project '{project_ref}' reached max {limit} concurrent executions")]
    TenantConcurrencyExceeded { project_ref: String, limit: usize },
    #[error("NO_HEALTHY_WORKER: pool has no ready unquarantined worker slots")]
    NoHealthyWorker,
    #[error("WORKER_EXECUTION_FAILED: {0}")]
    ExecutionFailed(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerSlot {
    pub worker_id: String,
    pub os_pid: Option<u32>,
    pub bound_tenant: Option<String>,
    pub state: WorkerInstanceState,
    pub active_requests: usize,
    pub rss_bytes: u64,
}

pub trait WorkerLifecycleDriver: Send + Sync {
    fn invoke_destroy_hook(&self, worker_id: String) -> BoxFuture<'_, Result<(), String>>;
    fn force_kill_os_process(&self, worker_id: String, os_pid: Option<u32>);
}

pub struct OsSignalWorkerDriver {
    pub http: reqwest::Client,
}

impl WorkerLifecycleDriver for OsSignalWorkerDriver {
    fn invoke_destroy_hook(&self, _worker_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn force_kill_os_process(&self, _worker_id: String, os_pid: Option<u32>) {
        if let Some(pid) = os_pid.filter(|p| *p > 1) {
            let _ = supacloud_runtime_core::process::terminate_os_pid_sigkill(pid);
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PoolMetricsSnapshot {
    pub ready_workers: usize,
    pub draining_workers: usize,
    pub quarantined_workers: usize,
    pub closed_workers: usize,
    pub active_tenant_inflight: HashMap<String, usize>,
}

pub struct WorkerPoolSupervisor {
    slots: Mutex<HashMap<String, WorkerSlot>>,
    tenant_inflight: DashMap<String, usize>,
    pub max_concurrent_per_tenant: usize,
    pub max_worker_rss_bytes: u64,
    pub destroy_timeout: Duration,
    pub compat_window: RuntimeCompatWindow,
    driver: Arc<dyn WorkerLifecycleDriver>,
}

pub struct TenantExecutionPermit<'a> {
    supervisor: &'a WorkerPoolSupervisor,
    pub worker_id: String,
    project_ref: String,
}

impl Drop for TenantExecutionPermit<'_> {
    fn drop(&mut self) {
        self.supervisor
            .release_admission(&self.worker_id, &self.project_ref);
    }
}

impl WorkerPoolSupervisor {
    pub fn new(
        worker_count: usize,
        max_concurrent_per_tenant: usize,
        max_worker_rss_bytes: u64,
        destroy_timeout: Duration,
        driver: Arc<dyn WorkerLifecycleDriver>,
    ) -> Self {
        let mut slots = HashMap::with_capacity(worker_count);
        for idx in 0..worker_count {
            let id = format!("worker-{idx}");
            slots.insert(
                id.clone(),
                WorkerSlot {
                    worker_id: id,
                    os_pid: None,
                    bound_tenant: None,
                    state: WorkerInstanceState::Ready,
                    active_requests: 0,
                    rss_bytes: 0,
                },
            );
        }
        Self {
            slots: Mutex::new(slots),
            tenant_inflight: DashMap::new(),
            max_concurrent_per_tenant,
            max_worker_rss_bytes,
            destroy_timeout,
            compat_window: RuntimeCompatWindow::default(),
            driver,
        }
    }

    pub fn with_compat_window(mut self, compat_window: RuntimeCompatWindow) -> Self {
        self.compat_window = compat_window;
        self
    }

    pub fn admit_execution(
        &self,
        project_ref: &str,
        compat_epoch: u32,
    ) -> Result<(TenantExecutionPermit<'_>, Option<String>), SupervisorError> {
        if !is_operational_project_ref(project_ref) {
            return Err(SupervisorError::ExecutionFailed(
                "invalid project_ref".to_owned(),
            ));
        }
        let deprecation_warning = self.compat_window.check_admission(compat_epoch)?;

        {
            let mut count = self
                .tenant_inflight
                .entry(project_ref.to_owned())
                .or_insert(0);
            if *count >= self.max_concurrent_per_tenant {
                return Err(SupervisorError::TenantConcurrencyExceeded {
                    project_ref: project_ref.to_owned(),
                    limit: self.max_concurrent_per_tenant,
                });
            }
            *count += 1;
        }

        let selected_id = {
            let mut slots = self.slots.lock();
            // Prefer a Ready worker already warm for this tenant or unbound, with lowest active_requests
            let candidate = slots
                .values_mut()
                .filter(|s| s.state == WorkerInstanceState::Ready)
                .min_by_key(|s| {
                    let affinity_penalty =
                        usize::from(s.bound_tenant.as_deref().is_some_and(|t| t != project_ref));
                    (s.active_requests, affinity_penalty)
                });
            match candidate {
                Some(slot) => {
                    slot.active_requests += 1;
                    slot.bound_tenant = Some(project_ref.to_owned());
                    Some(slot.worker_id.clone())
                }
                None => None,
            }
        };

        let Some(worker_id) = selected_id else {
            if let Some(mut c) = self.tenant_inflight.get_mut(project_ref) {
                *c = c.saturating_sub(1);
            }
            return Err(SupervisorError::NoHealthyWorker);
        };

        Ok((
            TenantExecutionPermit {
                supervisor: self,
                worker_id,
                project_ref: project_ref.to_owned(),
            },
            deprecation_warning,
        ))
    }

    fn release_admission(&self, worker_id: &str, project_ref: &str) {
        {
            let mut should_remove = false;
            if let Some(mut c) = self.tenant_inflight.get_mut(project_ref) {
                *c = c.saturating_sub(1);
                should_remove = *c == 0;
            }
            if should_remove {
                self.tenant_inflight.remove_if(project_ref, |_, v| *v == 0);
            }
        }
        let mut slots = self.slots.lock();
        if let Some(slot) = slots.get_mut(worker_id) {
            slot.active_requests = slot.active_requests.saturating_sub(1);
            if slot.rss_bytes > self.max_worker_rss_bytes
                && slot.state == WorkerInstanceState::Ready
            {
                slot.state = WorkerInstanceState::Draining;
            }
        }
    }

    pub fn update_worker_rss(&self, worker_id: &str, rss_bytes: u64) {
        let mut slots = self.slots.lock();
        if let Some(slot) = slots.get_mut(worker_id) {
            slot.rss_bytes = rss_bytes;
            if rss_bytes > self.max_worker_rss_bytes && slot.state == WorkerInstanceState::Ready {
                slot.state = WorkerInstanceState::Draining;
            }
        }
    }

    /// Retires a worker cleanly if `destroy()` finishes within `destroy_timeout`;
    /// otherwise fences it as `Quarantined`, kills its OS PID, and spawns a fresh replacement!
    pub async fn retire_worker_and_replace(&self, worker_id: &str) -> WorkerInstanceState {
        let os_pid = {
            let mut slots = self.slots.lock();
            let Some(slot) = slots.get_mut(worker_id) else {
                return WorkerInstanceState::Closed;
            };
            if matches!(
                slot.state,
                WorkerInstanceState::Closed | WorkerInstanceState::Quarantined
            ) {
                return slot.state;
            }
            slot.state = WorkerInstanceState::Draining;
            slot.os_pid
        };

        // Wait briefly for in-flight requests to drain
        for _ in 0..20 {
            let drained = self
                .slots
                .lock()
                .get(worker_id)
                .is_none_or(|s| s.active_requests == 0);
            if drained {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        {
            let mut slots = self.slots.lock();
            if let Some(slot) = slots.get_mut(worker_id) {
                slot.state = WorkerInstanceState::Destroying;
            }
        }

        let destroy_res = tokio::time::timeout(
            self.destroy_timeout,
            self.driver.invoke_destroy_hook(worker_id.to_owned()),
        )
        .await;

        let terminal_state = match destroy_res {
            Ok(Ok(())) => WorkerInstanceState::Closed,
            Ok(Err(_)) | Err(_) => {
                // Quarantine immediately: never reuse this worker under another tenant!
                self.driver
                    .force_kill_os_process(worker_id.to_owned(), os_pid);
                WorkerInstanceState::Quarantined
            }
        };

        let replacement_id = format!("{worker_id}-gen-{}", uuid::Uuid::new_v4().simple());
        let mut slots = self.slots.lock();
        if let Some(slot) = slots.get_mut(worker_id) {
            slot.state = terminal_state;
            slot.active_requests = 0;
        }
        slots.insert(
            replacement_id.clone(),
            WorkerSlot {
                worker_id: replacement_id,
                os_pid: None,
                bound_tenant: None,
                state: WorkerInstanceState::Ready,
                active_requests: 0,
                rss_bytes: 0,
            },
        );
        terminal_state
    }

    pub fn metrics(&self) -> PoolMetricsSnapshot {
        let slots = self.slots.lock();
        let mut ready = 0;
        let mut draining = 0;
        let mut quarantined = 0;
        let mut closed = 0;
        for s in slots.values() {
            match s.state {
                WorkerInstanceState::Ready => ready += 1,
                WorkerInstanceState::Draining | WorkerInstanceState::Destroying => draining += 1,
                WorkerInstanceState::Quarantined => quarantined += 1,
                WorkerInstanceState::Closed => closed += 1,
                WorkerInstanceState::Loading | WorkerInstanceState::Initializing => {}
            }
        }
        PoolMetricsSnapshot {
            ready_workers: ready,
            draining_workers: draining,
            quarantined_workers: quarantined,
            closed_workers: closed,
            active_tenant_inflight: self
                .tenant_inflight
                .iter()
                .map(|e| (e.key().clone(), *e.value()))
                .collect(),
        }
    }
}
