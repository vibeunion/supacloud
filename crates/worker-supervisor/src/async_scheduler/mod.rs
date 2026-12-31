#![allow(unused_imports)]
mod bg_claim;
mod bg_exec;
mod cron_exec;
mod cron_schedule;
mod webhook_worker;

pub use webhook_worker::redact_and_bound_preview;

use crate::cluster_sync::WorkerClusterSync;
use crate::cron::{
    classify_scheduled_run_error, cron_matches_at, next_scheduled_function_run_at, parse_cron,
    resolve_misfire_occurrences, validate_outbound_webhook_url,
};
use crate::crypto::{
    sign_background_invocation, sign_webhook_payload, EnvelopeContext, SecretDecryptor,
};
use crate::pool::WorkerPoolSupervisor;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::future::poll_fn;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use supacloud_runtime_core::cluster_mesh::{
    normalize_region_tag, resolve_local_region_from_env, MeshChannel, PeerMeshNode,
};
use tokio::sync::{watch, Notify};
use tokio_postgres::{AsyncMessage, Client, NoTls};
use tracing::{debug, info, warn};
use uuid::Uuid;

const FOREGROUND_LANE_BUDGET_MS: u64 = 60_000;
const BACKGROUND_ENVELOPE_GRACE_MS: u64 = 5_000;
const BACKGROUND_ENVELOPE_PREFIX_BYTES: usize = 64 * 1024;
const RUN_LEASE_GRACE_SECONDS: i32 = 30;
const SCHEDULED_RETRY_DELAYS_SEC: [i64; 3] = [60, 300, 1_800];
const WEBHOOK_RETRY_DELAYS_SEC: [i64; 4] = [60, 300, 1_800, 7_200];
const WEBHOOK_RESPONSE_PREVIEW_LIMIT: usize = 4_096;

pub const DEFAULT_BG_REGION_AFFINITY_GRACE_MS: u64 = 1_500;
pub const DEFAULT_CRON_REGION_AFFINITY_GRACE_MS: u64 = 5_000;
pub const DEFAULT_WEBHOOK_REGION_AFFINITY_GRACE_MS: u64 = 2_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskClaimLocality {
    SameRegion,
    Unpinned,
    FailoverNoPeer,
    CrossRegionSteal,
}

impl TaskClaimLocality {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SameRegion => "same_region",
            Self::Unpinned => "unpinned",
            Self::FailoverNoPeer => "failover_no_peer",
            Self::CrossRegionSteal => "cross_region_steal",
        }
    }

    pub fn from_wire(raw: &str) -> Self {
        match raw.trim() {
            "same_region" => Self::SameRegion,
            "failover_no_peer" => Self::FailoverNoPeer,
            "cross_region_steal" => Self::CrossRegionSteal,
            _ => Self::Unpinned,
        }
    }
}

/// Pure deterministic regional claim classifier mirrored 1:1 by the PostgreSQL
/// `FOR UPDATE SKIP LOCKED` claim CTE:
/// - `Unpinned`: task has no `preferred_region` (or `'local'`).
/// - `SameRegion`: `worker_region` matches `preferred_region` (`0ms` priority `0`).
/// - `None` (blocked): `strict_pinning == true` and `worker_region != preferred_region`.
/// - `FailoverNoPeer`: `strict_pinning == false` and zero live `worker-supervisor` nodes
///   exist in `preferred_region` (`0ms` instant takeover).
/// - `CrossRegionSteal`: `strict_pinning == false`, target region has live workers, and
///   `age_ms >= grace_ms` (anti-starvation work stealing).
pub fn classify_task_region_claim(
    worker_region: Option<&str>,
    preferred_region: Option<&str>,
    active_worker_regions: &[String],
    strict_pinning: bool,
    age_ms: u64,
    grace_ms: u64,
) -> Option<TaskClaimLocality> {
    let pref_norm = preferred_region
        .and_then(normalize_region_tag)
        .filter(|r| r != "local");
    let Some(pref) = pref_norm else {
        return Some(TaskClaimLocality::Unpinned);
    };
    let worker_norm = worker_region.and_then(normalize_region_tag);
    if worker_norm.as_deref() == Some(pref.as_str()) {
        return Some(TaskClaimLocality::SameRegion);
    }
    if strict_pinning {
        return None;
    }
    if worker_norm.is_none() {
        return Some(TaskClaimLocality::Unpinned);
    }
    let peer_alive_in_pref = active_worker_regions.iter().any(|r| r == &pref);
    if !peer_alive_in_pref {
        return Some(TaskClaimLocality::FailoverNoPeer);
    }
    if age_ms >= grace_ms {
        return Some(TaskClaimLocality::CrossRegionSteal);
    }
    None
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis() as u64
}

pub fn system_time_to_ms(ts: SystemTime) -> u64 {
    ts.duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis() as u64
}

pub fn ms_to_system_time(epoch_ms: u64) -> SystemTime {
    UNIX_EPOCH + Duration::from_millis(epoch_ms)
}

pub fn format_iso8601_utc_ms(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1_000) as i64;
    let millis = epoch_ms % 1_000;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

pub const BG_QUEUE_WAIT_BUCKETS_SECS: [u64; 8] = [1, 5, 15, 30, 60, 120, 300, 600];

#[derive(Debug, Default)]
pub struct AsyncSchedulerMetrics {
    pub enabled: AtomicBool,
    pub bg_tasks_claimed: AtomicU64,
    pub bg_claimed_same_region: AtomicU64,
    pub bg_claimed_unpinned: AtomicU64,
    pub bg_claimed_failover_no_peer: AtomicU64,
    pub bg_claimed_cross_region_steal: AtomicU64,
    pub mesh_task_wakes_received: AtomicU64,
    pub mesh_task_cancels_received: AtomicU64,
    pub bg_tasks_succeeded: AtomicU64,
    pub bg_tasks_retried: AtomicU64,
    pub bg_tasks_dead_lettered: AtomicU64,
    pub bg_tasks_cancelled: AtomicU64,
    pub bg_active_attempts: AtomicUsize,
    pub bg_queue_wait_buckets: [AtomicU64; 8],
    pub bg_queue_wait_sum_ms: AtomicU64,
    pub bg_queue_wait_count: AtomicU64,
    pub cron_jobs_advanced: AtomicU64,
    pub cron_runs_claimed: AtomicU64,
    pub cron_runs_succeeded: AtomicU64,
    pub cron_runs_failed: AtomicU64,
    pub webhooks_claimed: AtomicU64,
    pub webhooks_delivered: AtomicU64,
    pub webhooks_retried: AtomicU64,
    pub webhooks_dead_lettered: AtomicU64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AsyncSchedulerMetricsSnapshot {
    pub enabled: bool,
    pub engine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    pub background_tasks: BackgroundMetricsView,
    pub scheduled_functions: CronMetricsView,
    pub webhooks: WebhookMetricsView,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackgroundMetricsView {
    pub claimed: u64,
    pub claimed_same_region: u64,
    pub claimed_unpinned: u64,
    pub claimed_failover_no_peer: u64,
    pub claimed_cross_region_steal: u64,
    pub mesh_task_wakes_received: u64,
    pub mesh_task_cancels_received: u64,
    pub succeeded: u64,
    pub retried: u64,
    pub dead_lettered: u64,
    pub cancelled: u64,
    pub active_attempts: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CronMetricsView {
    pub jobs_advanced: u64,
    pub runs_claimed: u64,
    pub runs_succeeded: u64,
    pub runs_failed: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebhookMetricsView {
    pub claimed: u64,
    pub delivered: u64,
    pub retried: u64,
    pub dead_lettered: u64,
}

impl AsyncSchedulerMetrics {
    pub fn record_claim_locality(&self, locality: TaskClaimLocality) {
        match locality {
            TaskClaimLocality::SameRegion => {
                self.bg_claimed_same_region.fetch_add(1, Ordering::Relaxed);
            }
            TaskClaimLocality::Unpinned => {
                self.bg_claimed_unpinned.fetch_add(1, Ordering::Relaxed);
            }
            TaskClaimLocality::FailoverNoPeer => {
                self.bg_claimed_failover_no_peer
                    .fetch_add(1, Ordering::Relaxed);
            }
            TaskClaimLocality::CrossRegionSteal => {
                self.bg_claimed_cross_region_steal
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    pub fn record_queue_wait_seconds(&self, wait_secs: f64) {
        let clamped = if wait_secs.is_finite() && wait_secs > 0.0 {
            wait_secs
        } else {
            0.0
        };
        let wait_ms = (clamped * 1_000.0).round() as u64;
        self.bg_queue_wait_sum_ms
            .fetch_add(wait_ms, Ordering::Relaxed);
        self.bg_queue_wait_count.fetch_add(1, Ordering::Relaxed);
        for (idx, bound) in BG_QUEUE_WAIT_BUCKETS_SECS.iter().enumerate() {
            if clamped <= *bound as f64 {
                self.bg_queue_wait_buckets[idx].fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    pub fn snapshot(&self) -> AsyncSchedulerMetricsSnapshot {
        AsyncSchedulerMetricsSnapshot {
            enabled: self.enabled.load(Ordering::Relaxed),
            engine: "supacloud-worker-supervisor/rust".to_owned(),
            region: resolve_local_region_from_env(),
            background_tasks: BackgroundMetricsView {
                claimed: self.bg_tasks_claimed.load(Ordering::Relaxed),
                claimed_same_region: self.bg_claimed_same_region.load(Ordering::Relaxed),
                claimed_unpinned: self.bg_claimed_unpinned.load(Ordering::Relaxed),
                claimed_failover_no_peer: self.bg_claimed_failover_no_peer.load(Ordering::Relaxed),
                claimed_cross_region_steal: self
                    .bg_claimed_cross_region_steal
                    .load(Ordering::Relaxed),
                mesh_task_wakes_received: self.mesh_task_wakes_received.load(Ordering::Relaxed),
                mesh_task_cancels_received: self.mesh_task_cancels_received.load(Ordering::Relaxed),
                succeeded: self.bg_tasks_succeeded.load(Ordering::Relaxed),
                retried: self.bg_tasks_retried.load(Ordering::Relaxed),
                dead_lettered: self.bg_tasks_dead_lettered.load(Ordering::Relaxed),
                cancelled: self.bg_tasks_cancelled.load(Ordering::Relaxed),
                active_attempts: self.bg_active_attempts.load(Ordering::Relaxed),
            },
            scheduled_functions: CronMetricsView {
                jobs_advanced: self.cron_jobs_advanced.load(Ordering::Relaxed),
                runs_claimed: self.cron_runs_claimed.load(Ordering::Relaxed),
                runs_succeeded: self.cron_runs_succeeded.load(Ordering::Relaxed),
                runs_failed: self.cron_runs_failed.load(Ordering::Relaxed),
            },
            webhooks: WebhookMetricsView {
                claimed: self.webhooks_claimed.load(Ordering::Relaxed),
                delivered: self.webhooks_delivered.load(Ordering::Relaxed),
                retried: self.webhooks_retried.load(Ordering::Relaxed),
                dead_lettered: self.webhooks_dead_lettered.load(Ordering::Relaxed),
            },
        }
    }
}

type ActiveAbortMap = HashMap<String, (Option<i32>, watch::Sender<bool>)>;

#[derive(Default)]
pub struct ActiveTaskAbortRegistry {
    active: Mutex<ActiveAbortMap>,
}

impl ActiveTaskAbortRegistry {
    pub fn register(&self, task_id: &str, attempt: i32) -> watch::Receiver<bool> {
        let (tx, rx) = watch::channel(false);
        self.active
            .lock()
            .insert(task_id.to_owned(), (Some(attempt), tx));
        rx
    }

    pub fn unregister(&self, task_id: &str, attempt: i32) {
        let mut guard = self.active.lock();
        if guard
            .get(task_id)
            .is_some_and(|(recorded, _)| *recorded == Some(attempt))
        {
            guard.remove(task_id);
        }
    }

    pub fn abort(&self, task_id: &str, expected_attempt: Option<i32>) -> bool {
        let guard = self.active.lock();
        if let Some((recorded, tx)) = guard.get(task_id) {
            if expected_attempt.is_none() || *recorded == expected_attempt {
                let _ = tx.send(true);
                return true;
            }
        }
        false
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskCancelMeshWire {
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<i32>,
}

#[derive(Clone)]
pub struct AsyncSchedulerConfig {
    pub database_url: String,
    pub master_token: String,
    pub bun_worker_url: String,
    pub edge_runtime_url: String,
    pub worker_id: String,
    pub local_region: Option<String>,
    pub bg_concurrency_per_project: i32,
    pub bg_poll_ms: u64,
    pub cron_poll_ms: u64,
    pub webhook_poll_ms: u64,
    pub bg_region_affinity_grace_ms: u64,
    pub cron_region_affinity_grace_ms: u64,
    pub webhook_region_affinity_grace_ms: u64,
    pub webhook_allow_insecure_http: bool,
    pub webhook_allow_private_ip: bool,
}

pub(crate) fn parse_async_scheduler_engine_enabled(raw: Option<&str>) -> Result<bool, String> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(true);
    };
    match trimmed.to_ascii_lowercase().as_str() {
        "rust" => Ok(true),
        "disabled" | "off" | "false" | "0" => Ok(false),
        "legacy-bun" => Err(
            "SUPACLOUD_ASYNC_SCHEDULER_ENGINE='legacy-bun' has been retired; use 'rust' or 'disabled'"
                .to_owned(),
        ),
        _ => Err(format!(
            "Unsupported SUPACLOUD_ASYNC_SCHEDULER_ENGINE='{trimmed}'; expected 'rust' or 'disabled'"
        )),
    }
}

impl AsyncSchedulerConfig {
    pub fn from_env(bun_worker_url: &str) -> Option<Self> {
        let raw_engine = std::env::var("SUPACLOUD_ASYNC_SCHEDULER_ENGINE").ok();
        if !parse_async_scheduler_engine_enabled(raw_engine.as_deref())
            .expect("invalid SUPACLOUD_ASYNC_SCHEDULER_ENGINE configuration")
        {
            return None;
        }
        let database_url = std::env::var("DATABASE_URL")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())?;
        let master_token = std::env::var("MASTER_TOKEN")
            .or_else(|_| std::env::var("WORKER_SUPERVISOR_INTERNAL_TOKEN"))
            .unwrap_or_default();
        let edge_runtime_url = resolve_edge_runtime_url(
            bun_worker_url,
            std::env::var("EDGE_RUNTIME_URL").ok(),
            std::env::var("DATA_GATEWAY_INTERNAL_URL").ok(),
        );
        let bg_concurrency_per_project = std::env::var("BACKGROUND_TASKS_PER_PROJECT")
            .ok()
            .and_then(|s| s.parse::<i32>().ok())
            .map(|n| n.clamp(1, 64))
            .unwrap_or(8);
        let bg_poll_ms = std::env::var("SUPACLOUD_BG_TASK_POLL_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .map(|n| n.clamp(500, 60_000))
            .unwrap_or(5_000);
        let cron_poll_ms = std::env::var("SUPACLOUD_SCHEDULER_POLL_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .map(|n| n.clamp(1_000, 60_000))
            .unwrap_or(5_000);
        let webhook_poll_ms = std::env::var("SUPACLOUD_WEBHOOK_POLL_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .map(|n| n.clamp(250, 30_000))
            .unwrap_or(1_500);
        let bg_region_affinity_grace_ms = std::env::var("SUPACLOUD_BG_REGION_AFFINITY_GRACE_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .map(|n| n.clamp(0, 300_000))
            .unwrap_or(DEFAULT_BG_REGION_AFFINITY_GRACE_MS);
        let cron_region_affinity_grace_ms =
            std::env::var("SUPACLOUD_CRON_REGION_AFFINITY_GRACE_MS")
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .map(|n| n.clamp(0, 300_000))
                .unwrap_or(DEFAULT_CRON_REGION_AFFINITY_GRACE_MS);
        let webhook_region_affinity_grace_ms =
            std::env::var("SUPACLOUD_WEBHOOK_REGION_AFFINITY_GRACE_MS")
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .map(|n| n.clamp(0, 300_000))
                .unwrap_or(DEFAULT_WEBHOOK_REGION_AFFINITY_GRACE_MS);
        let webhook_allow_insecure_http = std::env::var("WEBHOOK_ALLOW_INSECURE_HTTP")
            .ok()
            .is_some_and(|s| {
                matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
            });
        let webhook_allow_private_ip =
            std::env::var("WEBHOOK_ALLOW_PRIVATE_IP")
                .ok()
                .is_some_and(|s| {
                    matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
                });
        let node_id_override = std::env::var("SUPACLOUD_NODE_ID")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());

        Some(Self {
            database_url,
            master_token,
            bun_worker_url: bun_worker_url.trim_end_matches('/').to_owned(),
            edge_runtime_url,
            worker_id: node_id_override.unwrap_or_else(|| {
                format!(
                    "rust-sup-{}-{}",
                    std::process::id(),
                    Uuid::new_v4().simple()
                )
            }),
            local_region: resolve_local_region_from_env(),
            bg_concurrency_per_project,
            bg_poll_ms,
            cron_poll_ms,
            webhook_poll_ms,
            bg_region_affinity_grace_ms,
            cron_region_affinity_grace_ms,
            webhook_region_affinity_grace_ms,
            webhook_allow_insecure_http,
            webhook_allow_private_ip,
        })
    }
}

fn resolve_edge_runtime_url(
    bun_worker_url: &str,
    explicit_edge_runtime_url: Option<String>,
    data_gateway_internal_url: Option<String>,
) -> String {
    for candidate in [explicit_edge_runtime_url, data_gateway_internal_url]
        .into_iter()
        .flatten()
    {
        let trimmed = candidate.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    bun_worker_url.trim_end_matches('/').to_owned()
}

pub fn replace_dsn_database_name(base_dsn: &str, target_db_name: &str) -> Option<String> {
    let mut parsed = url::Url::parse(base_dsn.trim()).ok()?;
    parsed.set_path(&format!("/{target_db_name}"));
    Some(parsed.into())
}

pub fn compute_bg_retry_delay_ms(attempt: i32) -> u64 {
    let capped = attempt.clamp(1, 6) as u32;
    5_000_u64.saturating_mul(1_u64 << (capped - 1))
}

pub fn compute_bg_lease_seconds(timeout_sec: Option<i32>) -> i32 {
    let t = timeout_sec.filter(|v| *v > 0).unwrap_or(300);
    (t + 30).clamp(60, 1_800)
}

pub fn extract_envelope_status_from_prefix(prefix: &str) -> Option<u16> {
    let marker = "\"status\"";
    let pos = prefix.find(marker)?;
    let after_key = prefix[pos + marker.len()..].trim_start();
    let after_colon = after_key.strip_prefix(':')?.trim_start();
    let digits_len = after_colon
        .bytes()
        .take(3)
        .take_while(|b| b.is_ascii_digit())
        .count();
    if digits_len == 0 {
        return None;
    }
    let code: u16 = after_colon[..digits_len].parse().ok()?;
    (100..=599).contains(&code).then_some(code)
}

pub(crate) struct ManagedPgPool {
    pool: Result<deadpool_postgres::Pool, String>,
}

impl ManagedPgPool {
    fn new(dsn: String) -> Self {
        Self {
            pool: supacloud_runtime_core::pg_pool::build_pg_pool(&dsn, 8),
        }
    }

    pub(crate) async fn get(&self) -> Result<deadpool_postgres::Object, String> {
        let pool = self.pool.as_ref().map_err(Clone::clone)?;
        pool.get().await.map_err(|e| e.to_string())
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ClaimedBgTask {
    pub(crate) id: Uuid,
    pub(crate) id_str: String,
    pub(crate) project_ref: String,
    pub(crate) function_slug: Option<String>,
    pub(crate) function_version: Option<String>,
    pub(crate) payload: Value,
    pub(crate) attempt: i32,
    pub(crate) max_attempts: i32,
    pub(crate) timeout_sec: Option<i32>,
    pub(crate) trace_id: Option<String>,
    pub(crate) invoker_user_id: Option<Uuid>,
    pub(crate) auth_authority_ref: Option<String>,
    pub(crate) preferred_region: Option<String>,
    pub(crate) claim_locality: TaskClaimLocality,
}

pub struct AsyncSchedulerRuntime {
    pub cfg: AsyncSchedulerConfig,
    pub pool: Arc<WorkerPoolSupervisor>,
    pub metrics: Arc<AsyncSchedulerMetrics>,
    pub aborts: Arc<ActiveTaskAbortRegistry>,
    pub decryptor: SecretDecryptor,
    pub(crate) control_db: Arc<ManagedPgPool>,
    pub(crate) tenant_pools: supacloud_runtime_core::pg_pool::TenantPgPoolRegistry,
    pub(crate) dispatch_http: reqwest::Client,
    pub(crate) webhook_http: reqwest::Client,
    pub(crate) bg_wake: Arc<Notify>,
    pub(crate) mesh: RwLock<Option<Arc<PeerMeshNode>>>,
    pub(crate) cluster_sync: RwLock<Option<Arc<WorkerClusterSync>>>,
    pub(crate) local_region: RwLock<Option<String>>,
    pub(crate) stop_flag: Arc<AtomicBool>,
    pub(crate) lifecycle: supacloud_runtime_core::lifecycle::DaemonLifecycle,
}

impl AsyncSchedulerRuntime {
    pub fn new(
        cfg: AsyncSchedulerConfig,
        pool: Arc<WorkerPoolSupervisor>,
        metrics: Arc<AsyncSchedulerMetrics>,
        aborts: Arc<ActiveTaskAbortRegistry>,
    ) -> Arc<Self> {
        let dispatch_http = reqwest::Client::builder()
            .timeout(Duration::from_secs(960))
            .build()
            .expect("dispatch http client");
        let webhook_http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("webhook http client");
        let decryptor = SecretDecryptor::from_env(reqwest::Client::new());
        let control_db = Arc::new(ManagedPgPool::new(cfg.database_url.clone()));
        let tenant_pools = supacloud_runtime_core::pg_pool::TenantPgPoolRegistry::new(
            128,
            2,
            Duration::from_secs(90),
        );
        let initial_region = cfg.local_region.clone();

        Arc::new(Self {
            cfg,
            pool,
            metrics,
            aborts,
            decryptor,
            control_db,
            tenant_pools,
            dispatch_http,
            webhook_http,
            bg_wake: Arc::new(Notify::new()),
            mesh: RwLock::new(None),
            cluster_sync: RwLock::new(None),
            local_region: RwLock::new(initial_region),
            stop_flag: Arc::new(AtomicBool::new(false)),
            lifecycle: supacloud_runtime_core::lifecycle::DaemonLifecycle::new(),
        })
    }

    pub fn local_region(&self) -> Option<String> {
        self.local_region.read().clone()
    }

    pub fn set_local_region(&self, region: Option<&str>) {
        *self.local_region.write() = region.and_then(normalize_region_tag);
    }

    pub fn attach_cluster_sync(&self, cluster_sync: Option<Arc<WorkerClusterSync>>) {
        *self.cluster_sync.write() = cluster_sync;
    }

    /// Returns normalized regions currently hosting at least one live `worker-supervisor`
    /// daemon (including this node itself when its `local_region` is configured).
    pub fn active_worker_regions(&self) -> Vec<String> {
        let mut set = std::collections::BTreeSet::new();
        if let Some(local) = self.local_region() {
            set.insert(local);
        }
        if let Some(ref mesh) = *self.mesh.read() {
            for reg in mesh.active_regions_for_role("worker-supervisor") {
                set.insert(reg);
            }
        }
        set.into_iter().collect()
    }

    pub fn has_live_worker_in_region(&self, target_region: &str) -> bool {
        let Some(norm) = normalize_region_tag(target_region) else {
            return false;
        };
        if self.local_region().as_deref() == Some(norm.as_str()) {
            return true;
        }
        match self.mesh.read().as_ref() {
            Some(mesh) => mesh.has_role_in_region("worker-supervisor", &norm),
            None => false,
        }
    }

    /// Attaches `PeerMeshNode` listeners for 1-hop regional `MeshChannel::TaskWake`
    /// and cluster-wide real-time `MeshChannel::TaskCancel` in-flight stream aborts.
    pub fn attach_cluster_mesh(self: &Arc<Self>, mesh: Arc<PeerMeshNode>) {
        if let Some(reg) = mesh.region() {
            *self.local_region.write() = Some(reg.to_owned());
        }
        *self.mesh.write() = Some(Arc::clone(&mesh));

        let weak = Arc::downgrade(self);
        mesh.on_receive(move |env| {
            let Some(this) = weak.upgrade() else {
                return;
            };
            match env.channel {
                MeshChannel::TaskWake => {
                    this.metrics
                        .mesh_task_wakes_received
                        .fetch_add(1, Ordering::Relaxed);
                    let pref_reg = serde_json::from_slice::<Value>(&env.payload)
                        .ok()
                        .and_then(|v| {
                            v.get("preferred_region")
                                .and_then(Value::as_str)
                                .and_then(normalize_region_tag)
                        })
                        .filter(|r| r != "local");

                    let wake_immediately = match (&pref_reg, this.local_region()) {
                        (Some(pref), Some(local)) if pref != &local => {
                            !this.has_live_worker_in_region(pref)
                        }
                        _ => true,
                    };
                    if wake_immediately {
                        this.bg_wake.notify_one();
                    } else {
                        let grace = this.cfg.bg_region_affinity_grace_ms;
                        let wake = this.bg_wake.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(grace)).await;
                            wake.notify_one();
                        });
                    }
                }
                MeshChannel::TaskCancel => {
                    this.metrics
                        .mesh_task_cancels_received
                        .fetch_add(1, Ordering::Relaxed);
                    let parsed = serde_json::from_slice::<TaskCancelMeshWire>(&env.payload).ok();
                    let task_id = parsed
                        .as_ref()
                        .map(|p| p.task_id.as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(env.topic.as_str());
                    let attempt = parsed.as_ref().and_then(|p| p.attempt);
                    let _ = this.aborts.abort(task_id, attempt);
                }
                _ => {}
            }
        });
    }

    pub fn broadcast_task_cancel(&self, task_id: &str, attempt: Option<i32>) -> usize {
        let maybe_mesh = self.mesh.read().clone();
        let Some(mesh) = maybe_mesh else {
            return 0;
        };
        let wire = TaskCancelMeshWire {
            task_id: task_id.to_owned(),
            attempt,
        };
        let Ok(bytes) = serde_json::to_vec(&wire) else {
            return 0;
        };
        mesh.broadcast(MeshChannel::TaskCancel, None, task_id, bytes)
    }

    pub(crate) async fn checkout_db(
        &self,
        db_key: &str,
        dsn: &str,
    ) -> Result<deadpool_postgres::Object, String> {
        self.tenant_pools.checkout(db_key, dsn, dsn).await
    }

    pub fn spawn(self: &Arc<Self>) {
        self.metrics.enabled.store(true, Ordering::Relaxed);
        info!(
            worker_id = %self.cfg.worker_id,
            region = ?self.local_region(),
            bg_poll_ms = self.cfg.bg_poll_ms,
            bg_region_grace_ms = self.cfg.bg_region_affinity_grace_ms,
            cron_poll_ms = self.cfg.cron_poll_ms,
            webhook_poll_ms = self.cfg.webhook_poll_ms,
            "Starting pooled Rust Async Background Task, Cron & Outbound Webhook Engines"
        );

        let bg_listen_rt = self.clone();
        self.lifecycle.spawn(async move {
            bg_listen_rt.run_bg_listen_loop().await;
        });

        let bg_poll_rt = self.clone();
        self.lifecycle.spawn(async move {
            bg_poll_rt.run_bg_worker_loop().await;
        });

        let cron_rt = self.clone();
        self.lifecycle.spawn(async move {
            cron_rt.run_scheduled_cron_loop().await;
        });

        let wh_rt = self.clone();
        self.lifecycle.spawn(async move {
            wh_rt.run_webhook_delivery_loop().await;
        });
    }

    pub fn shutdown(&self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        self.lifecycle.cancel();
        self.bg_wake.notify_waiters();
    }

    pub async fn shutdown_and_drain(&self, timeout: Duration) -> bool {
        self.stop_flag.store(true, Ordering::Relaxed);
        self.bg_wake.notify_waiters();
        self.lifecycle.shutdown_and_drain(timeout).await
    }
}

#[cfg(test)]
mod tests {
    use super::{
        classify_task_region_claim, parse_async_scheduler_engine_enabled, resolve_edge_runtime_url,
        TaskClaimLocality,
    };

    #[test]
    fn async_scheduler_engine_rejects_retired_legacy_bun_and_supports_explicit_disable() {
        assert_eq!(parse_async_scheduler_engine_enabled(None), Ok(true));
        assert_eq!(parse_async_scheduler_engine_enabled(Some("  ")), Ok(true));
        assert_eq!(parse_async_scheduler_engine_enabled(Some("rust")), Ok(true));
        assert_eq!(parse_async_scheduler_engine_enabled(Some("RUST")), Ok(true));
        assert_eq!(
            parse_async_scheduler_engine_enabled(Some("disabled")),
            Ok(false)
        );
        assert_eq!(parse_async_scheduler_engine_enabled(Some("off")), Ok(false));
        assert_eq!(
            parse_async_scheduler_engine_enabled(Some("false")),
            Ok(false)
        );
        assert_eq!(parse_async_scheduler_engine_enabled(Some("0")), Ok(false));
        let retired = parse_async_scheduler_engine_enabled(Some("legacy-bun")).unwrap_err();
        assert!(retired.contains("has been retired"));
        assert!(parse_async_scheduler_engine_enabled(Some("unknown-engine")).is_err());
    }

    #[test]
    fn foreground_cron_defaults_to_local_edge_runtime() {
        assert_eq!(
            resolve_edge_runtime_url("http://127.0.0.1:9005/", None, None),
            "http://127.0.0.1:9005"
        );
        assert_eq!(
            resolve_edge_runtime_url("http://127.0.0.1:9005", Some(" ".to_owned()), None),
            "http://127.0.0.1:9005"
        );
    }

    #[test]
    fn foreground_cron_honors_explicit_overrides() {
        assert_eq!(
            resolve_edge_runtime_url(
                "http://127.0.0.1:9005",
                Some("http://127.0.0.1:9112/".to_owned()),
                Some("http://127.0.0.1:9113".to_owned()),
            ),
            "http://127.0.0.1:9112"
        );
        assert_eq!(
            resolve_edge_runtime_url(
                "http://127.0.0.1:9005",
                None,
                Some("http://127.0.0.1:9113/".to_owned()),
            ),
            "http://127.0.0.1:9113"
        );
    }

    #[test]
    fn regional_claim_classifier_enforces_same_region_priority_grace_steal_failover_and_strict_pinning(
    ) {
        let live_both = vec!["ap-southeast-1".to_owned(), "eu-central-1".to_owned()];

        // 1. Unpinned or 'local' task -> immediate Unpinned
        assert_eq!(
            classify_task_region_claim(Some("eu-central-1"), None, &live_both, false, 0, 1_500),
            Some(TaskClaimLocality::Unpinned)
        );
        assert_eq!(
            classify_task_region_claim(
                Some("eu-central-1"),
                Some("local"),
                &live_both,
                false,
                0,
                1_500
            ),
            Some(TaskClaimLocality::Unpinned)
        );

        // 2. Exact regional match -> immediate SameRegion (0ms)
        assert_eq!(
            classify_task_region_claim(
                Some("AP-Southeast-1"),
                Some("ap-southeast-1"),
                &live_both,
                true,
                0,
                1_500
            ),
            Some(TaskClaimLocality::SameRegion)
        );

        // 3. Soft affinity inside grace window while target region has live workers -> deferred (None)
        assert_eq!(
            classify_task_region_claim(
                Some("eu-central-1"),
                Some("ap-southeast-1"),
                &live_both,
                false,
                400,
                1_500
            ),
            None
        );

        // 4. Soft affinity past grace window -> CrossRegionSteal anti-starvation takeover
        assert_eq!(
            classify_task_region_claim(
                Some("eu-central-1"),
                Some("ap-southeast-1"),
                &live_both,
                false,
                1_600,
                1_500
            ),
            Some(TaskClaimLocality::CrossRegionSteal)
        );

        // 5. Target region has ZERO live workers -> 0ms instant FailoverNoPeer without waiting for grace!
        let only_eu = vec!["eu-central-1".to_owned()];
        assert_eq!(
            classify_task_region_claim(
                Some("eu-central-1"),
                Some("ap-southeast-1"),
                &only_eu,
                false,
                10,
                1_500
            ),
            Some(TaskClaimLocality::FailoverNoPeer)
        );

        // 6. Strict data residency pinning forbids cross-region execution even past grace or on outage!
        assert_eq!(
            classify_task_region_claim(
                Some("eu-central-1"),
                Some("ap-southeast-1"),
                &only_eu,
                true,
                99_999,
                1_500
            ),
            None
        );
        assert_eq!(
            classify_task_region_claim(None, Some("ap-southeast-1"), &only_eu, true, 99_999, 1_500),
            None
        );
    }
}
