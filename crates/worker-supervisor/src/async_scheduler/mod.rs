#![allow(unused_imports)]
mod bg_claim;
mod bg_exec;
mod cron_exec;
mod cron_schedule;
mod webhook_worker;

pub use webhook_worker::redact_and_bound_preview;

use crate::cron::{
    classify_scheduled_run_error, cron_matches_at, next_scheduled_function_run_at, parse_cron,
    resolve_misfire_occurrences, validate_outbound_webhook_url,
};
use crate::crypto::{
    sign_background_invocation, sign_webhook_payload, EnvelopeContext, SecretDecryptor,
};
use crate::pool::WorkerPoolSupervisor;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::future::poll_fn;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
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
    pub background_tasks: BackgroundMetricsView,
    pub scheduled_functions: CronMetricsView,
    pub webhooks: WebhookMetricsView,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackgroundMetricsView {
    pub claimed: u64,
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
            background_tasks: BackgroundMetricsView {
                claimed: self.bg_tasks_claimed.load(Ordering::Relaxed),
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

#[derive(Clone)]
pub struct AsyncSchedulerConfig {
    pub database_url: String,
    pub master_token: String,
    pub bun_worker_url: String,
    pub edge_runtime_url: String,
    pub worker_id: String,
    pub bg_concurrency_per_project: i32,
    pub bg_poll_ms: u64,
    pub cron_poll_ms: u64,
    pub webhook_poll_ms: u64,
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
        // Foreground cron sends the project's legacy service_role JWT; target the
        // local edge runtime by default (matching the background lane) instead of
        // the data-gateway, which cannot verify per-project HS256 JWT secrets.
        // EDGE_RUNTIME_URL and DATA_GATEWAY_INTERNAL_URL remain explicit overrides.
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

        Some(Self {
            database_url,
            master_token,
            bun_worker_url: bun_worker_url.trim_end_matches('/').to_owned(),
            edge_runtime_url,
            worker_id: format!(
                "rust-sup-{}-{}",
                std::process::id(),
                Uuid::new_v4().simple()
            ),
            bg_concurrency_per_project,
            bg_poll_ms,
            cron_poll_ms,
            webhook_poll_ms,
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
            stop_flag: Arc::new(AtomicBool::new(false)),
            lifecycle: supacloud_runtime_core::lifecycle::DaemonLifecycle::new(),
        })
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
            bg_poll_ms = self.cfg.bg_poll_ms,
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
    use super::{parse_async_scheduler_engine_enabled, resolve_edge_runtime_url};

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
}
