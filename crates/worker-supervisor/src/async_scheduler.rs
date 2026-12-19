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

#[derive(Debug, Default)]
pub struct AsyncSchedulerMetrics {
    pub enabled: AtomicBool,
    pub bg_tasks_claimed: AtomicU64,
    pub bg_tasks_succeeded: AtomicU64,
    pub bg_tasks_retried: AtomicU64,
    pub bg_tasks_dead_lettered: AtomicU64,
    pub bg_tasks_cancelled: AtomicU64,
    pub bg_active_attempts: AtomicUsize,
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

impl AsyncSchedulerConfig {
    pub fn from_env(bun_worker_url: &str) -> Option<Self> {
        let engine =
            std::env::var("SUPACLOUD_ASYNC_SCHEDULER_ENGINE").unwrap_or_else(|_| "rust".to_owned());
        if engine.trim().eq_ignore_ascii_case("legacy-bun") {
            return None;
        }
        let database_url = std::env::var("DATABASE_URL")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())?;
        let master_token = std::env::var("MASTER_TOKEN")
            .or_else(|_| std::env::var("WORKER_SUPERVISOR_INTERNAL_TOKEN"))
            .unwrap_or_default();
        let edge_runtime_url = std::env::var("EDGE_RUNTIME_URL")
            .or_else(|_| std::env::var("DATA_GATEWAY_INTERNAL_URL"))
            .unwrap_or_else(|_| "http://127.0.0.1:9112".to_owned());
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
            edge_runtime_url: edge_runtime_url.trim_end_matches('/').to_owned(),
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

pub fn replace_dsn_database_name(base_dsn: &str, target_db_name: &str) -> Option<String> {
    let (scheme, rest) = base_dsn.split_once("://")?;
    let (authority, path_and_query) = rest.split_once('/')?;
    let query_suffix = match path_and_query.split_once('?') {
        Some((_, q)) => format!("?{q}"),
        None => String::new(),
    };
    Some(format!(
        "{scheme}://{authority}/{target_db_name}{query_suffix}"
    ))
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

async fn connect_pg(dsn: &str) -> Result<Client, String> {
    let (client, conn) = tokio_postgres::connect(dsn, NoTls)
        .await
        .map_err(|e| e.to_string())?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    Ok(client)
}

struct ManagedPgPool {
    dsn: String,
    slot: tokio::sync::Mutex<Option<Arc<Client>>>,
}

impl ManagedPgPool {
    fn new(dsn: String) -> Self {
        Self {
            dsn,
            slot: tokio::sync::Mutex::new(None),
        }
    }

    async fn get(&self) -> Result<Arc<Client>, String> {
        let mut guard = self.slot.lock().await;
        if let Some(existing) = guard.as_ref() {
            if !existing.is_closed() {
                return Ok(existing.clone());
            }
        }
        let client = Arc::new(connect_pg(&self.dsn).await?);
        *guard = Some(client.clone());
        Ok(client)
    }
}

#[derive(Debug, Clone)]
struct ClaimedBgTask {
    id: Uuid,
    id_str: String,
    project_ref: String,
    function_slug: Option<String>,
    function_version: Option<String>,
    payload: Value,
    attempt: i32,
    max_attempts: i32,
    timeout_sec: Option<i32>,
    trace_id: Option<String>,
    invoker_user_id: Option<Uuid>,
    auth_authority_ref: Option<String>,
}

pub struct AsyncSchedulerRuntime {
    pub cfg: AsyncSchedulerConfig,
    pub pool: Arc<WorkerPoolSupervisor>,
    pub metrics: Arc<AsyncSchedulerMetrics>,
    pub aborts: Arc<ActiveTaskAbortRegistry>,
    pub decryptor: SecretDecryptor,
    control_db: Arc<ManagedPgPool>,
    dispatch_http: reqwest::Client,
    webhook_http: reqwest::Client,
    bg_wake: Arc<Notify>,
    stop_flag: Arc<AtomicBool>,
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

        Arc::new(Self {
            cfg,
            pool,
            metrics,
            aborts,
            decryptor,
            control_db,
            dispatch_http,
            webhook_http,
            bg_wake: Arc::new(Notify::new()),
            stop_flag: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn spawn(self: &Arc<Self>) {
        self.metrics.enabled.store(true, Ordering::Relaxed);
        info!(
            worker_id = %self.cfg.worker_id,
            bg_poll_ms = self.cfg.bg_poll_ms,
            cron_poll_ms = self.cfg.cron_poll_ms,
            webhook_poll_ms = self.cfg.webhook_poll_ms,
            "Starting converged Rust Async Background Task, Cron & Outbound Webhook Engines"
        );

        let bg_listen_rt = self.clone();
        tokio::spawn(async move {
            bg_listen_rt.run_bg_listen_loop().await;
        });

        let bg_poll_rt = self.clone();
        tokio::spawn(async move {
            bg_poll_rt.run_bg_worker_loop().await;
        });

        let cron_rt = self.clone();
        tokio::spawn(async move {
            cron_rt.run_scheduled_cron_loop().await;
        });

        let wh_rt = self.clone();
        tokio::spawn(async move {
            wh_rt.run_webhook_delivery_loop().await;
        });
    }

    pub fn shutdown(&self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        self.bg_wake.notify_waiters();
    }

    // ─── Engine 1: Async Background Function Worker (`project_tasks`) ─────────

    async fn run_bg_listen_loop(self: Arc<Self>) {
        let mut backoff_ms = 500_u64;
        while !self.stop_flag.load(Ordering::Relaxed) {
            match tokio_postgres::connect(&self.cfg.database_url, NoTls).await {
                Ok((client, mut conn)) => {
                    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                    tokio::spawn(async move {
                        while let Some(msg) = poll_fn(|cx| conn.poll_message(cx)).await {
                            match msg {
                                Ok(AsyncMessage::Notification(n)) => {
                                    if tx.send(Ok(n)).is_err() {
                                        break;
                                    }
                                }
                                Ok(_) => {}
                                Err(e) => {
                                    let _ = tx.send(Err(e.to_string()));
                                    break;
                                }
                            }
                        }
                    });
                    if client
                        .batch_execute("LISTEN task_pending; LISTEN task_retry_scheduled;")
                        .await
                        .is_ok()
                    {
                        backoff_ms = 500;
                        self.bg_wake.notify_one();
                        while !self.stop_flag.load(Ordering::Relaxed) {
                            match rx.recv().await {
                                Some(Ok(note)) => {
                                    let payload = note.payload();
                                    let Ok(parsed) = serde_json::from_str::<Value>(payload) else {
                                        continue;
                                    };
                                    if parsed.get("task_type").and_then(Value::as_str)
                                        != Some("edge_function")
                                    {
                                        continue;
                                    }
                                    if note.channel() == "task_retry_scheduled" {
                                        let wake = self.bg_wake.clone();
                                        tokio::spawn(async move {
                                            tokio::time::sleep(Duration::from_millis(250)).await;
                                            wake.notify_one();
                                        });
                                    } else {
                                        self.bg_wake.notify_one();
                                    }
                                }
                                Some(Err(_)) | None => break,
                            }
                        }
                    }
                }
                Err(err) => {
                    debug!("background LISTEN connect failed (will retry): {err}");
                }
            }
            tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
            backoff_ms = (backoff_ms * 2).min(10_000);
        }
    }

    async fn run_bg_worker_loop(self: Arc<Self>) {
        let mut ticker = tokio::time::interval(Duration::from_millis(self.cfg.bg_poll_ms));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        while !self.stop_flag.load(Ordering::Relaxed) {
            tokio::select! {
                _ = ticker.tick() => {}
                _ = self.bg_wake.notified() => {}
            }
            if self.stop_flag.load(Ordering::Relaxed) {
                break;
            }
            if let Err(err) = self.poll_background_tasks_once().await {
                debug!("background task poll cycle skipped: {err}");
            }
        }
    }

    async fn poll_background_tasks_once(self: &Arc<Self>) -> Result<(), String> {
        let client = self.control_db.get().await?;
        let _ = self.recover_expired_and_cancelled_bg_tasks(&client).await;

        loop {
            if self.stop_flag.load(Ordering::Relaxed) {
                break;
            }
            let Some(task) = self.claim_next_edge_task(&client).await? else {
                break;
            };
            self.metrics
                .bg_tasks_claimed
                .fetch_add(1, Ordering::Relaxed);
            let rt = self.clone();
            tokio::spawn(async move {
                rt.execute_claimed_bg_task(task).await;
            });
        }
        Ok(())
    }

    async fn recover_expired_and_cancelled_bg_tasks(&self, client: &Client) -> Result<(), String> {
        let _ = client
            .execute(
                "UPDATE public.project_tasks
                 SET status = 'cancelled',
                     lease_until = NULL,
                     error = COALESCE(cancellation_reason, 'Cancelled by user'),
                     completed_at = clock_timestamp(),
                     updated_at = clock_timestamp()
                 WHERE task_type = 'edge_function'
                   AND status IN ('leased', 'running')
                   AND cancel_requested_at IS NOT NULL
                   AND lease_until <= clock_timestamp()",
                &[],
            )
            .await;

        let _ = client
            .execute(
                "UPDATE public.project_tasks
                 SET status = CASE
                       WHEN status = 'running' THEN 'dead_lettered'
                       WHEN COALESCE(attempt, 0) < COALESCE(max_attempts, 3) THEN 'retry_scheduled'
                       ELSE 'dead_lettered'
                     END,
                     error = CASE
                       WHEN status = 'running'
                         THEN 'Background invocation outcome is unknown after lease expiry; automatic retry is disabled'
                       ELSE COALESCE(NULLIF(error, ''), 'Lease expired before acknowledgement')
                     END,
                     lease_until = NULL,
                     next_run_at = CASE
                       WHEN status <> 'running' AND COALESCE(attempt, 0) < COALESCE(max_attempts, 3) THEN NOW()
                       ELSE next_run_at
                     END,
                     completed_at = CASE
                       WHEN status = 'running' OR COALESCE(attempt, 0) >= COALESCE(max_attempts, 3) THEN NOW()
                       ELSE completed_at
                     END,
                     updated_at = NOW()
                 WHERE task_type = 'edge_function'
                   AND status IN ('leased', 'running')
                   AND lease_until IS NOT NULL
                   AND lease_until <= NOW()
                   AND cancel_requested_at IS NULL",
                &[],
            )
            .await;
        Ok(())
    }

    async fn claim_next_edge_task(&self, client: &Client) -> Result<Option<ClaimedBgTask>, String> {
        let default_concurrency = self.cfg.bg_concurrency_per_project;
        let lease_seconds: i32 = 900;
        let rows = client
            .query(
                "WITH candidate AS (
                   SELECT pt.id
                   FROM public.project_tasks pt
                   JOIN public.projects p ON p.ref = pt.project_ref
                   WHERE pt.task_type = 'edge_function'
                     AND pt.status IN ('pending', 'retry_scheduled')
                     AND COALESCE(pt.next_run_at, pt.created_at, NOW()) <= NOW()
                     AND pt.cancel_requested_at IS NULL
                     AND (
                       SELECT COUNT(*)::int
                       FROM public.project_tasks active
                       WHERE active.project_ref = pt.project_ref
                         AND active.task_type = 'edge_function'
                         AND active.status IN ('leased', 'running')
                         AND active.lease_until IS NOT NULL
                         AND active.lease_until > NOW()
                     ) < LEAST(
                       $1::int,
                       GREATEST(
                         1,
                         COALESCE(
                           NULLIF((p.config->'background_tasks'->>'concurrency'), '')::int,
                           $1::int
                         )
                       )
                     )
                   ORDER BY COALESCE(pt.next_run_at, pt.created_at, NOW()) ASC, pt.created_at ASC
                   FOR UPDATE OF pt SKIP LOCKED
                   LIMIT 1
                 )
                 UPDATE public.project_tasks pt
                 SET status = 'leased',
                     attempt = COALESCE(pt.attempt, 0) + 1,
                     retries = GREATEST(COALESCE(pt.attempt, 0), COALESCE(pt.retries, 0)) + 1,
                     lease_until = NOW() + ($2::int * INTERVAL '1 second'),
                     started_at = COALESCE(pt.started_at, NOW()),
                     updated_at = NOW()
                 FROM candidate
                 WHERE pt.id = candidate.id
                 RETURNING pt.id, pt.project_ref, pt.function_slug, pt.function_version,
                           COALESCE(pt.payload, '{}'::jsonb), COALESCE(pt.attempt, 1),
                           COALESCE(pt.max_attempts, 3), pt.timeout_sec, pt.trace_id,
                           pt.invoker_user_id, pt.auth_authority_ref",
                &[&default_concurrency, &lease_seconds],
            )
            .await
            .map_err(|e| e.to_string())?;

        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let id: Uuid = row.get(0);
        Ok(Some(ClaimedBgTask {
            id,
            id_str: id.to_string(),
            project_ref: row.get(1),
            function_slug: row.get(2),
            function_version: row.get(3),
            payload: row.get(4),
            attempt: row.get(5),
            max_attempts: row.get(6),
            timeout_sec: row.get(7),
            trace_id: row.get(8),
            invoker_user_id: row.get(9),
            auth_authority_ref: row.get(10),
        }))
    }

    async fn lookup_project_status_and_db(
        &self,
        project_ref: &str,
    ) -> Result<Option<(String, String, String, Value)>, String> {
        let client = self.control_db.get().await?;
        let rows = client
            .query(
                "SELECT status, COALESCE(db_name, 'supa_' || ref), COALESCE(service_role_key, ''), COALESCE(config, '{}'::jsonb)
                 FROM public.projects
                 WHERE ref = $1 AND deleted_at IS NULL
                 LIMIT 1",
                &[&project_ref],
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(rows
            .first()
            .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3))))
    }

    async fn check_gotrue_invoker_and_mirror(
        &self,
        task: &ClaimedBgTask,
        project_db_name: &str,
        write_mirror: bool,
    ) -> Result<bool, (bool, Option<u16>, String)> {
        let payload_uid = task
            .payload
            .get("auth")
            .and_then(|a| a.get("invoker_user_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let effective_uid = match (task.invoker_user_id, payload_uid) {
            (Some(col_uuid), Some(p_str)) => {
                let parsed = Uuid::parse_str(p_str).map_err(|_| {
                    (
                        false,
                        Some(422),
                        "Background task invoker identity is inconsistent".to_owned(),
                    )
                })?;
                if parsed != col_uuid {
                    return Err((
                        false,
                        Some(422),
                        "Background task invoker identity is inconsistent".to_owned(),
                    ));
                }
                Some(col_uuid)
            }
            (Some(_), None) => {
                return Err((
                    false,
                    Some(422),
                    "Background task invoker identity is inconsistent".to_owned(),
                ))
            }
            (None, Some(p_str)) => Some(Uuid::parse_str(p_str).map_err(|_| {
                (
                    false,
                    Some(400),
                    "Background invoker user id is invalid".to_owned(),
                )
            })?),
            (None, None) => None,
        };

        let Some(user_uuid) = effective_uid else {
            return Ok(false);
        };

        let authority_ref = task
            .auth_authority_ref
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&task.project_ref);
        let authority_db_name = if authority_ref == task.project_ref {
            project_db_name.to_owned()
        } else {
            match self.lookup_project_status_and_db(authority_ref).await {
                Ok(Some((_, dbn, _, _))) => dbn,
                _ => format!("supa_{}", authority_ref.replace('-', "_")),
            }
        };

        let Some(authority_dsn) =
            replace_dsn_database_name(&self.cfg.database_url, &authority_db_name)
        else {
            return Err((
                true,
                None,
                "Background invoker authority DSN could not be derived".to_owned(),
            ));
        };
        let auth_client = connect_pg(&authority_dsn).await.map_err(|e| {
            (
                true,
                None,
                format!("Background invoker state is unavailable: {e}"),
            )
        })?;
        let user_rows = auth_client
            .query(
                "SELECT 1 FROM auth.users WHERE id = $1 AND deleted_at IS NULL LIMIT 1",
                &[&user_uuid],
            )
            .await
            .map_err(|e| {
                (
                    true,
                    None,
                    format!("Background invoker state is unavailable: {e}"),
                )
            })?;
        if user_rows.is_empty() {
            return Err((
                false,
                Some(410),
                "Background invoker user no longer exists".to_owned(),
            ));
        }

        if !write_mirror {
            return Ok(false);
        }

        let mut mirror_inserted = false;
        if let Some(project_dsn) =
            replace_dsn_database_name(&self.cfg.database_url, project_db_name)
        {
            if let Ok(proj_client) = connect_pg(&project_dsn).await {
                let table_exists = proj_client
                    .query_opt(
                        "SELECT to_regclass('public.background_task_mirrors') IS NOT NULL",
                        &[],
                    )
                    .await
                    .ok()
                    .flatten()
                    .is_some_and(|r| r.get::<_, bool>(0));
                if table_exists {
                    mirror_inserted = proj_client
                        .execute(
                            "INSERT INTO public.background_task_mirrors (
                               id, project_ref, task_type, function_slug, status,
                               invoker_user_id, attempt, max_attempts, trace_id, created_at
                             )
                             VALUES ($1, $2, 'edge_function', $3, 'running', $4, $5, $6, $7, NOW())
                             ON CONFLICT (id) DO UPDATE SET
                               status = EXCLUDED.status,
                               attempt = EXCLUDED.attempt,
                               max_attempts = EXCLUDED.max_attempts,
                               trace_id = EXCLUDED.trace_id,
                               updated_at = NOW()
                             WHERE background_task_mirrors.project_ref = EXCLUDED.project_ref
                               AND background_task_mirrors.attempt <= EXCLUDED.attempt",
                            &[
                                &task.id,
                                &task.project_ref,
                                &task.function_slug,
                                &user_uuid,
                                &task.attempt,
                                &task.max_attempts,
                                &task.trace_id,
                            ],
                        )
                        .await
                        .is_ok();
                }
            }
        }
        Ok(mirror_inserted)
    }

    async fn cleanup_bg_mirror(&self, task: &ClaimedBgTask, project_db_name: &str) {
        if let Some(project_dsn) =
            replace_dsn_database_name(&self.cfg.database_url, project_db_name)
        {
            if let Ok(proj_client) = connect_pg(&project_dsn).await {
                let _ = proj_client
                    .execute(
                        "DELETE FROM public.background_task_mirrors
                         WHERE id = $1 AND project_ref = $2 AND attempt = $3",
                        &[&task.id, &task.project_ref, &task.attempt],
                    )
                    .await;
            }
        }
    }

    async fn renew_bg_attempt_lease(
        &self,
        task: &ClaimedBgTask,
        lease_seconds: i32,
    ) -> Result<bool, String> {
        let mut tx_client = connect_pg(&self.cfg.database_url).await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let row = tx
            .query_opt(
                "SELECT status, cancel_requested_at IS NOT NULL
                 FROM public.project_tasks
                 WHERE id = $1 AND project_ref = $2 AND task_type = 'edge_function' AND attempt = $3
                 FOR UPDATE",
                &[&task.id, &task.project_ref, &task.attempt],
            )
            .await
            .map_err(|e| e.to_string())?;
        let Some(row) = row else {
            return Ok(false);
        };
        let status: String = row.get(0);
        let cancel_req: bool = row.get(1);
        if !matches!(status.as_str(), "leased" | "running") || cancel_req {
            return Ok(false);
        }
        let live = tx
            .query_one(
                "SELECT COALESCE(lease_until > clock_timestamp(), false) FROM public.project_tasks WHERE id = $1",
                &[&task.id],
            )
            .await
            .map_err(|e| e.to_string())?
            .get::<_, bool>(0);
        if !live {
            return Ok(false);
        }
        tx.execute(
            "UPDATE public.project_tasks
             SET lease_until = clock_timestamp() + ($2::int * INTERVAL '1 second'),
                 updated_at = clock_timestamp()
             WHERE id = $1",
            &[&task.id, &lease_seconds],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        Ok(true)
    }

    async fn start_bg_attempt_row(
        &self,
        task: &ClaimedBgTask,
        lease_seconds: i32,
    ) -> Result<bool, String> {
        let mut tx_client = connect_pg(&self.cfg.database_url).await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let row = tx
            .query_opt(
                "SELECT status, cancel_requested_at IS NOT NULL
                 FROM public.project_tasks
                 WHERE id = $1 AND project_ref = $2 AND task_type = 'edge_function' AND attempt = $3
                 FOR UPDATE",
                &[&task.id, &task.project_ref, &task.attempt],
            )
            .await
            .map_err(|e| e.to_string())?;
        let Some(row) = row else {
            return Ok(false);
        };
        let status: String = row.get(0);
        let cancel_req: bool = row.get(1);
        if status != "leased" || cancel_req {
            return Ok(false);
        }
        let live = tx
            .query_one(
                "SELECT COALESCE(lease_until > clock_timestamp(), false) FROM public.project_tasks WHERE id = $1",
                &[&task.id],
            )
            .await
            .map_err(|e| e.to_string())?
            .get::<_, bool>(0);
        if !live {
            return Ok(false);
        }
        let inserted = tx
            .execute(
                "INSERT INTO public.project_task_attempts (task_id, project_ref, attempt_no, status, started_at)
                 VALUES ($1, $2, $3, 'running', clock_timestamp())
                 ON CONFLICT (task_id, attempt_no) DO NOTHING",
                &[&task.id, &task.project_ref, &task.attempt],
            )
            .await
            .map_err(|e| e.to_string())?;
        if inserted != 1 {
            return Err("Background attempt already started".to_owned());
        }
        tx.execute(
            "UPDATE public.project_tasks
             SET status = 'running',
                 lease_until = clock_timestamp() + ($2::int * INTERVAL '1 second'),
                 started_at = COALESCE(started_at, clock_timestamp()),
                 updated_at = clock_timestamp()
             WHERE id = $1",
            &[&task.id, &lease_seconds],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    async fn finish_bg_attempt_row(
        &self,
        task: &ClaimedBgTask,
        desired_status: &str,
        result_json: Option<String>,
        error_msg: Option<String>,
        next_run_at: Option<SystemTime>,
        response_status: Option<i32>,
        duration_ms: i32,
        logs_json: String,
    ) -> Result<Option<String>, String> {
        let mut tx_client = connect_pg(&self.cfg.database_url).await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let row = tx
            .query_opt(
                "SELECT status, cancel_requested_at IS NOT NULL, cancellation_reason
                 FROM public.project_tasks
                 WHERE id = $1 AND project_ref = $2 AND task_type = 'edge_function' AND attempt = $3
                 FOR UPDATE",
                &[&task.id, &task.project_ref, &task.attempt],
            )
            .await
            .map_err(|e| e.to_string())?;
        let Some(row) = row else {
            return Ok(None);
        };
        let cur_status: String = row.get(0);
        let cancel_req: bool = row.get(1);
        let cancel_reason: Option<String> = row.get(2);
        if !matches!(cur_status.as_str(), "leased" | "running") {
            return Ok(None);
        }
        let live = tx
            .query_one(
                "SELECT COALESCE(lease_until > clock_timestamp(), false) FROM public.project_tasks WHERE id = $1",
                &[&task.id],
            )
            .await
            .map_err(|e| e.to_string())?
            .get::<_, bool>(0);
        if !live {
            return Ok(None);
        }

        let final_status = if cancel_req {
            "cancelled"
        } else {
            desired_status
        };
        let final_error = if final_status == "succeeded" {
            None
        } else if final_status == "cancelled" {
            Some(
                cancel_reason
                    .or(error_msg)
                    .unwrap_or_else(|| "Cancelled by user".to_owned()),
            )
        } else {
            error_msg
        };
        let final_result = if final_status == "succeeded" {
            result_json
        } else {
            None
        };

        tx.execute(
            "UPDATE public.project_tasks
             SET status = $2,
                 result = $3::text::jsonb,
                 error = $4,
                 lease_until = NULL,
                 next_run_at = CASE WHEN $2 = 'retry_scheduled' THEN COALESCE($5, NOW()) ELSE next_run_at END,
                 completed_at = CASE WHEN $2 = 'retry_scheduled' THEN NULL ELSE clock_timestamp() END,
                 cancel_requested_at = CASE WHEN $2 = 'cancelled'
                   THEN COALESCE(cancel_requested_at, clock_timestamp()) ELSE NULL END,
                 cancellation_reason = CASE WHEN $2 = 'cancelled' THEN $4 ELSE NULL END,
                 updated_at = clock_timestamp()
             WHERE id = $1",
            &[
                &task.id,
                &final_status,
                &final_result,
                &final_error,
                &next_run_at,
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        tx.execute(
            "INSERT INTO public.project_task_attempts (
               task_id, project_ref, attempt_no, status, started_at, completed_at,
               duration_ms, error, response_status, logs
             )
             VALUES (
               $1, $2, $3, $4,
               clock_timestamp() - ($5::int * INTERVAL '1 millisecond'),
               clock_timestamp(),
               $5, $6, $7, $8::text::jsonb
             )
             ON CONFLICT (task_id, attempt_no) DO UPDATE SET
               status = EXCLUDED.status,
               completed_at = EXCLUDED.completed_at,
               duration_ms = EXCLUDED.duration_ms,
               error = EXCLUDED.error,
               response_status = EXCLUDED.response_status,
               logs = EXCLUDED.logs,
               updated_at = clock_timestamp()
             WHERE project_task_attempts.project_ref = EXCLUDED.project_ref
               AND project_task_attempts.status = 'running'",
            &[
                &task.id,
                &task.project_ref,
                &task.attempt,
                &final_status,
                &duration_ms,
                &final_error,
                &response_status,
                &logs_json,
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        tx.commit().await.map_err(|e| e.to_string())?;
        Ok(Some(final_status.to_owned()))
    }

    async fn execute_claimed_bg_task(self: Arc<Self>, task: ClaimedBgTask) {
        let proj_info = match self.lookup_project_status_and_db(&task.project_ref).await {
            Ok(Some(info)) => info,
            Ok(None) => {
                let _ = self
                    .finish_bg_attempt_row(
                        &task,
                        "cancelled",
                        None,
                        Some("Project not found".to_owned()),
                        None,
                        None,
                        0,
                        "[]".to_owned(),
                    )
                    .await;
                self.metrics
                    .bg_tasks_cancelled
                    .fetch_add(1, Ordering::Relaxed);
                return;
            }
            Err(_) => return,
        };

        let (proj_status, proj_db_name, _, _) = proj_info;
        if proj_status != "active" {
            let _ = self
                .finish_bg_attempt_row(
                    &task,
                    "cancelled",
                    None,
                    Some(format!("Project is {proj_status}")),
                    None,
                    None,
                    0,
                    "[]".to_owned(),
                )
                .await;
            self.metrics
                .bg_tasks_cancelled
                .fetch_add(1, Ordering::Relaxed);
            return;
        }

        let lease_seconds = compute_bg_lease_seconds(task.timeout_sec);
        if !matches!(
            self.renew_bg_attempt_lease(&task, lease_seconds).await,
            Ok(true)
        ) {
            return;
        }

        let mirror_created = match self
            .check_gotrue_invoker_and_mirror(&task, &proj_db_name, true)
            .await
        {
            Ok(created) => created,
            Err((retryable, status_opt, msg)) => {
                self.record_bg_failure(&task, retryable, status_opt, msg, 0, "[]".to_owned())
                    .await;
                return;
            }
        };

        match self.start_bg_attempt_row(&task, lease_seconds).await {
            Ok(true) => {}
            Ok(false) => {
                if mirror_created {
                    self.cleanup_bg_mirror(&task, &proj_db_name).await;
                }
                return;
            }
            Err(err) => {
                self.record_bg_failure(&task, true, None, err, 0, "[]".to_owned())
                    .await;
                if mirror_created {
                    self.cleanup_bg_mirror(&task, &proj_db_name).await;
                }
                return;
            }
        }

        // Second authoritative GoTrue check right before dispatch
        if let Err((retryable, status_opt, msg)) = self
            .check_gotrue_invoker_and_mirror(&task, &proj_db_name, false)
            .await
        {
            self.record_bg_failure(&task, retryable, status_opt, msg, 0, "[]".to_owned())
                .await;
            if mirror_created {
                self.cleanup_bg_mirror(&task, &proj_db_name).await;
            }
            return;
        }

        self.metrics
            .bg_active_attempts
            .fetch_add(1, Ordering::Relaxed);
        let mut cancel_rx = self.aborts.register(&task.id_str, task.attempt);
        let lease_lost = Arc::new(AtomicBool::new(false));
        let hb_stop = Arc::new(AtomicBool::new(false));
        {
            let hb_rt = self.clone();
            let hb_task = task.clone();
            let hb_lost = lease_lost.clone();
            let hb_stop_flag = hb_stop.clone();
            tokio::spawn(async move {
                let mut interval = tokio::time::interval(Duration::from_secs(10));
                interval.tick().await;
                while !hb_stop_flag.load(Ordering::Relaxed) {
                    interval.tick().await;
                    if hb_stop_flag.load(Ordering::Relaxed) {
                        break;
                    }
                    if !matches!(
                        hb_rt.renew_bg_attempt_lease(&hb_task, lease_seconds).await,
                        Ok(true)
                    ) {
                        hb_lost.store(true, Ordering::Relaxed);
                        hb_rt.aborts.abort(&hb_task.id_str, Some(hb_task.attempt));
                        break;
                    }
                }
            });
        }

        let started = Instant::now();
        let dispatch_outcome = tokio::select! {
            res = self.dispatch_background_http(&task) => res,
            _ = async {
                while !*cancel_rx.borrow_and_update() {
                    if cancel_rx.changed().await.is_err() {
                        std::future::pending::<()>().await;
                    }
                }
            } => {
                if lease_lost.load(Ordering::Relaxed) {
                    Err((false, None, "Background invocation outcome is unknown after lease verification failed".to_owned()))
                } else {
                    Ok((499_u16, json!({}), String::new(), "[]".to_owned()))
                }
            }
        };

        hb_stop.store(true, Ordering::Relaxed);
        self.aborts.unregister(&task.id_str, task.attempt);
        self.metrics
            .bg_active_attempts
            .fetch_sub(1, Ordering::Relaxed);
        let duration_ms = (started.elapsed().as_millis() as i32).max(0);

        let committed = match dispatch_outcome {
            Ok((499, _, _, logs_json)) => {
                let out = self
                    .finish_bg_attempt_row(
                        &task,
                        "cancelled",
                        None,
                        Some("Cancelled by user".to_owned()),
                        None,
                        Some(499),
                        duration_ms,
                        logs_json,
                    )
                    .await;
                self.metrics
                    .bg_tasks_cancelled
                    .fetch_add(1, Ordering::Relaxed);
                out.ok().flatten().is_some()
            }
            Ok((status, headers_val, body_text, logs_json)) if (200..300).contains(&status) => {
                let truncated_body: String = body_text.chars().take(16_384).collect();
                let res_json = json!({
                    "status": status,
                    "headers": headers_val,
                    "body": truncated_body,
                })
                .to_string();
                let out = self
                    .finish_bg_attempt_row(
                        &task,
                        "succeeded",
                        Some(res_json),
                        None,
                        None,
                        Some(i32::from(status)),
                        duration_ms,
                        logs_json,
                    )
                    .await;
                if let Ok(Some(ref final_st)) = out {
                    if final_st == "cancelled" {
                        self.metrics
                            .bg_tasks_cancelled
                            .fetch_add(1, Ordering::Relaxed);
                    } else {
                        self.metrics
                            .bg_tasks_succeeded
                            .fetch_add(1, Ordering::Relaxed);
                    }
                }
                out.ok().flatten().is_some()
            }
            Ok((status, _, _, logs_json)) => {
                self.record_bg_failure(
                    &task,
                    true,
                    Some(status),
                    format!("Background function returned HTTP {status}"),
                    duration_ms,
                    logs_json,
                )
                .await
            }
            Err((retryable, status_opt, err_msg)) => {
                let non_retryable_lease = lease_lost.load(Ordering::Relaxed);
                self.record_bg_failure(
                    &task,
                    retryable && !non_retryable_lease,
                    status_opt,
                    err_msg,
                    duration_ms,
                    "[]".to_owned(),
                )
                .await
            }
        };

        if committed && mirror_created {
            self.cleanup_bg_mirror(&task, &proj_db_name).await;
        }
    }

    async fn record_bg_failure(
        &self,
        task: &ClaimedBgTask,
        retryable: bool,
        response_status: Option<u16>,
        error_msg: String,
        duration_ms: i32,
        logs_json: String,
    ) -> bool {
        let dead_letter = !retryable
            || error_msg.contains("USER_DELETION_FENCED")
            || task.attempt >= task.max_attempts.max(1);
        let (desired, next_run) = if dead_letter {
            ("dead_lettered", None)
        } else {
            let next_ms = now_epoch_ms().saturating_add(compute_bg_retry_delay_ms(task.attempt));
            ("retry_scheduled", Some(ms_to_system_time(next_ms)))
        };
        let out = self
            .finish_bg_attempt_row(
                task,
                desired,
                None,
                Some(error_msg),
                next_run,
                response_status.map(i32::from),
                duration_ms,
                logs_json,
            )
            .await;
        if let Ok(Some(ref st)) = out {
            match st.as_str() {
                "cancelled" => {
                    self.metrics
                        .bg_tasks_cancelled
                        .fetch_add(1, Ordering::Relaxed);
                }
                "dead_lettered" => {
                    self.metrics
                        .bg_tasks_dead_lettered
                        .fetch_add(1, Ordering::Relaxed);
                }
                _ => {
                    self.metrics
                        .bg_tasks_retried
                        .fetch_add(1, Ordering::Relaxed);
                }
            }
            return true;
        }
        false
    }

    async fn dispatch_background_http(
        &self,
        task: &ClaimedBgTask,
    ) -> Result<(u16, Value, String, String), (bool, Option<u16>, String)> {
        let slug = task.function_slug.as_deref().unwrap_or("");
        if slug.is_empty() {
            return Err((false, Some(400), "Missing function_slug".to_owned()));
        }
        let (_permit, _) = self
            .pool
            .admit_execution(&task.project_ref, 2)
            .map_err(|e| (true, Some(429), e.to_string()))?;

        let method_str = task
            .payload
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("POST");
        let path_part = task
            .payload
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("");
        let query_part = task
            .payload
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("");
        let url = format!(
            "{}/internal/background/{}/{}{}{}",
            self.cfg.bun_worker_url, task.project_ref, slug, path_part, query_part
        );

        let method =
            reqwest::Method::from_bytes(method_str.as_bytes()).unwrap_or(reqwest::Method::POST);
        let timeout_sec = task.timeout_sec.filter(|v| *v > 0).unwrap_or(300) as u64;
        let mut req = self
            .dispatch_http
            .request(method.clone(), &url)
            .timeout(Duration::from_secs(timeout_sec + 15));

        if let Some(hdrs) = task.payload.get("headers").and_then(Value::as_object) {
            for (k, v) in hdrs {
                let lower = k.to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "tracestate" | "baggage" | "host" | "content-length"
                ) {
                    continue;
                }
                if let Some(val_str) = v.as_str() {
                    req = req.header(k.as_str(), val_str);
                }
            }
        }

        let auth_obj = task.payload.get("auth").and_then(Value::as_object);
        let auth_kind = auth_obj
            .and_then(|a| a.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("none");
        let timestamp_iso = format_iso8601_utc_ms(now_epoch_ms());
        let sig = sign_background_invocation(
            &self.cfg.master_token,
            &task.id_str,
            &task.project_ref,
            Some(slug),
            task.attempt,
            &timestamp_iso,
        );

        req = req
            .header("x-project-ref", &task.project_ref)
            .header("x-supacloud-task-id", &task.id_str)
            .header("x-supacloud-background", "true")
            .header("x-supacloud-attempt", task.attempt.to_string())
            .header(
                "x-supacloud-function-version",
                task.function_version.as_deref().unwrap_or("1"),
            )
            .header("x-supacloud-auth-kind", auth_kind)
            .header(
                "x-supacloud-internal-auth",
                format!("Bearer {}", self.cfg.master_token),
            )
            .header("x-supacloud-signature-version", "v1")
            .header("x-supacloud-signature-timestamp", &timestamp_iso)
            .header("x-supacloud-signature", sig);

        if let Some(auth) = auth_obj {
            if let Some(uid) = auth.get("invoker_user_id").and_then(Value::as_str) {
                req = req.header("x-supacloud-invoker-user-id", uid);
            }
            if let Some(role) = auth.get("invoker_role").and_then(Value::as_str) {
                req = req.header("x-supacloud-invoker-role", role);
            }
            if let Some(kind) = auth.get("apikey_kind").and_then(Value::as_str) {
                req = req.header("x-supacloud-apikey-kind", kind);
            }
            if let Some(raw_authz) = auth.get("authorization").and_then(Value::as_str) {
                let plain = self
                    .decryptor
                    .decrypt_if_needed(raw_authz, None)
                    .await
                    .map_err(|e| (false, Some(422), e.to_string()))?;
                req = req.header("x-supacloud-auth-authorization", plain);
            }
            if let Some(raw_apikey) = auth.get("apikey").and_then(Value::as_str) {
                let plain = self
                    .decryptor
                    .decrypt_if_needed(raw_apikey, None)
                    .await
                    .map_err(|e| (false, Some(422), e.to_string()))?;
                req = req.header("x-supacloud-auth-apikey", plain);
            }
        }

        if !matches!(method, reqwest::Method::GET | reqwest::Method::HEAD) {
            if let Some(body_str) = task.payload.get("body").and_then(Value::as_str) {
                req = req.body(body_str.to_owned());
            }
        }

        let resp = req
            .send()
            .await
            .map_err(|e| (true, None, format!("Background dispatch failed: {e}")))?;
        let transport_status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();

        if let Ok(env_val) = serde_json::from_str::<Value>(&text) {
            let fn_status = env_val
                .get("status")
                .and_then(Value::as_u64)
                .map(|n| n as u16)
                .unwrap_or(transport_status);
            let headers_val = env_val.get("headers").cloned().unwrap_or_else(|| json!({}));
            let body_text = env_val
                .get("bodyText")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let logs_json = env_val
                .get("logs")
                .filter(|v| v.is_array())
                .map(Value::to_string)
                .unwrap_or_else(|| "[]".to_owned());
            Ok((fn_status, headers_val, body_text, logs_json))
        } else {
            Ok((transport_status, json!({}), text, "[]".to_owned()))
        }
    }

    // ─── Engine 2: Scheduled Cron & One-Shot Function Dispatcher ──────────────

    async fn run_scheduled_cron_loop(self: Arc<Self>) {
        let mut projection_backfilled = false;
        let mut ticker = tokio::time::interval(Duration::from_millis(self.cfg.cron_poll_ms));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        while !self.stop_flag.load(Ordering::Relaxed) {
            ticker.tick().await;
            if self.stop_flag.load(Ordering::Relaxed) {
                break;
            }
            if let Ok(client) = self.control_db.get().await {
                if !projection_backfilled && self.backfill_scheduled_jobs(&client).await.is_ok() {
                    projection_backfilled = true;
                }
                let _ = self.tick_scheduled_functions(&client).await;
            }
        }
    }

    async fn backfill_scheduled_jobs(&self, client: &Client) -> Result<(), String> {
        let rows = client
            .query(
                "SELECT ref, config FROM public.projects
                 WHERE deleted_at IS NULL
                   AND jsonb_typeof(config -> 'scheduled_functions') = 'array'",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;
        let now_ms = now_epoch_ms();
        for row in rows {
            let project_ref: String = row.get(0);
            let config: Value = row.get(1);
            let Some(arr) = config.get("scheduled_functions").and_then(Value::as_array) else {
                continue;
            };
            for sched in arr {
                let enabled = sched
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if !enabled {
                    continue;
                }
                let Some(schedule_id) = sched.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let schedule_name = sched
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(schedule_id);
                let Some(slug) = sched.get("slug").and_then(Value::as_str) else {
                    continue;
                };
                let Some(cron_expr) = sched.get("cron").and_then(Value::as_str) else {
                    continue;
                };
                let tz = sched
                    .get("timezone")
                    .and_then(Value::as_str)
                    .unwrap_or("UTC");
                let Some(next_ms) = next_scheduled_function_run_at(cron_expr, now_ms, tz) else {
                    continue;
                };
                let method = sched
                    .get("method")
                    .and_then(Value::as_str)
                    .unwrap_or("POST");
                let misfire_policy = sched
                    .get("misfire_policy")
                    .and_then(Value::as_str)
                    .unwrap_or("fire_once");
                let grace_sec = sched
                    .get("misfire_grace_seconds")
                    .and_then(Value::as_i64)
                    .unwrap_or(300) as i32;
                let max_catch_up = sched
                    .get("max_catch_up")
                    .and_then(Value::as_i64)
                    .unwrap_or(1) as i32;
                let body_str = sched.get("body").map(Value::to_string);
                let headers_str = sched.get("headers").map(Value::to_string);
                let next_ts = ms_to_system_time(next_ms);

                let _ = client
                    .execute(
                        "INSERT INTO public.scheduled_jobs (
                           project_ref, schedule_id, schedule_name, kind, cron, timezone,
                           misfire_policy, misfire_grace_seconds, max_catch_up,
                           slug, method, body, headers, enabled, next_run_at, updated_at
                         ) VALUES (
                           $1, $2, $3, 'cron', $4, $5,
                           $6, $7, $8,
                           $9, $10, $11, $12::text::jsonb, TRUE, $13, NOW()
                         )
                         ON CONFLICT (project_ref, schedule_id) DO NOTHING",
                        &[
                            &project_ref,
                            &schedule_id,
                            &schedule_name,
                            &cron_expr,
                            &tz,
                            &misfire_policy,
                            &grace_sec,
                            &max_catch_up,
                            &slug,
                            &method,
                            &body_str,
                            &headers_str,
                            &next_ts,
                        ],
                    )
                    .await;
            }
        }
        Ok(())
    }

    async fn tick_scheduled_functions(self: &Arc<Self>, client: &Client) -> Result<(), String> {
        let now_ms = now_epoch_ms();
        let now_ts = ms_to_system_time(now_ms);

        // 1. Reclaim expired run leases
        let _ = client
            .execute(
                "UPDATE public.scheduled_function_runs
                 SET status = CASE WHEN attempt >= max_attempts THEN 'dead_lettered' ELSE 'retry_scheduled' END,
                     next_attempt_at = CASE WHEN attempt >= max_attempts THEN next_attempt_at ELSE NOW() + INTERVAL '5 seconds' END,
                     finished_at = CASE WHEN attempt >= max_attempts THEN NOW() ELSE NULL END,
                     error = COALESCE(error, 'worker_lease_expired'),
                     error_class = COALESCE(error_class, 'lease_expired'),
                     locked_at = NULL,
                     locked_by = NULL,
                     lease_until = NULL,
                     updated_at = NOW()
                 WHERE status = 'running'
                   AND lease_until IS NOT NULL
                   AND lease_until <= $1",
                &[&now_ts],
            )
            .await;

        // 2. Claim due scheduled_jobs via FOR UPDATE SKIP LOCKED
        if let Ok(mut tx_client) = connect_pg(&self.cfg.database_url).await {
            if let Ok(tx) = tx_client.transaction().await {
                let lease_until = ms_to_system_time(now_ms + 60_000);
                let due_rows = tx
                    .query(
                        "WITH candidates AS (
                           SELECT project_ref, schedule_id
                           FROM public.scheduled_jobs
                           WHERE enabled
                             AND next_run_at <= $1
                             AND (claim_lease_until IS NULL OR claim_lease_until <= $1)
                           ORDER BY next_run_at ASC
                           LIMIT 100
                           FOR UPDATE SKIP LOCKED
                         )
                         UPDATE public.scheduled_jobs j
                         SET claim_lease_until = $2,
                             claimed_by = $3,
                             updated_at = NOW()
                         FROM candidates c
                         WHERE j.project_ref = c.project_ref
                           AND j.schedule_id = c.schedule_id
                           AND j.enabled
                         RETURNING j.project_ref, j.schedule_id, j.schedule_name,
                                   COALESCE(j.kind, 'cron'), j.cron, COALESCE(j.timezone, 'UTC'),
                                   COALESCE(j.misfire_policy, 'fire_once'),
                                   COALESCE(j.misfire_grace_seconds, 300),
                                   COALESCE(j.max_catch_up, 1),
                                   j.slug, j.next_run_at",
                        &[&now_ts, &lease_until, &self.cfg.worker_id],
                    )
                    .await
                    .unwrap_or_default();
                let _ = tx.commit().await;

                for row in due_rows {
                    let project_ref: String = row.get(0);
                    let schedule_id: String = row.get(1);
                    let schedule_name: String = row.get(2);
                    let kind: String = row.get(3);
                    let cron_expr: String = row.get(4);
                    let timezone: String = row.get(5);
                    let misfire_policy: String = row.get(6);
                    let grace_sec: i32 = row.get(7);
                    let max_catch_up: i32 = row.get(8);
                    let slug: Option<String> = row.get(9);
                    let due_at: SystemTime = row.get(10);
                    let due_at_ms = system_time_to_ms(due_at);

                    if kind == "once" {
                        let completed = client
                            .execute(
                                "UPDATE public.scheduled_jobs
                                 SET enabled = FALSE, completed_at = NOW(),
                                     claim_lease_until = NULL, claimed_by = NULL, updated_at = NOW()
                                 WHERE project_ref = $1 AND schedule_id = $2 AND kind = 'once' AND enabled",
                                &[&project_ref, &schedule_id],
                            )
                            .await
                            .unwrap_or(0);
                        if completed > 0 && slug.is_some() {
                            self.metrics
                                .cron_jobs_advanced
                                .fetch_add(1, Ordering::Relaxed);
                            let delay = (now_ms as i64 - due_at_ms as i64).max(0);
                            let _ = self
                                .enqueue_scheduled_run(
                                    &project_ref,
                                    &schedule_id,
                                    &schedule_name,
                                    due_at,
                                    3,
                                    "allow",
                                    "once",
                                    &timezone,
                                    Some(delay),
                                )
                                .await;
                        }
                        continue;
                    }

                    // Resolve schedule config from project
                    let proj_cfg = match self.lookup_project_status_and_db(&project_ref).await {
                        Ok(Some((_, _, _, cfg))) => cfg,
                        Ok(None) => {
                            let _ = client
                                .execute(
                                    "DELETE FROM public.scheduled_jobs WHERE project_ref = $1 AND schedule_id = $2",
                                    &[&project_ref, &schedule_id],
                                )
                                .await;
                            continue;
                        }
                        Err(_) => continue,
                    };
                    let sched_cfg = proj_cfg
                        .get("scheduled_functions")
                        .and_then(Value::as_array)
                        .and_then(|arr| {
                            arr.iter().find(|item| {
                                item.get("id").and_then(Value::as_str) == Some(schedule_id.as_str())
                            })
                        });
                    let Some(next_ms) =
                        next_scheduled_function_run_at(&cron_expr, now_ms, &timezone)
                    else {
                        let _ = client
                            .execute(
                                "DELETE FROM public.scheduled_jobs WHERE project_ref = $1 AND schedule_id = $2",
                                &[&project_ref, &schedule_id],
                            )
                            .await;
                        continue;
                    };
                    let next_ts = ms_to_system_time(next_ms);
                    let advanced = client
                        .execute(
                            "UPDATE public.scheduled_jobs
                             SET next_run_at = $3, claim_lease_until = NULL, claimed_by = NULL, updated_at = NOW()
                             WHERE project_ref = $1 AND schedule_id = $2 AND enabled AND next_run_at = $4",
                            &[&project_ref, &schedule_id, &next_ts, &due_at],
                        )
                        .await
                        .unwrap_or(0);
                    if advanced == 0 {
                        continue;
                    }
                    self.metrics
                        .cron_jobs_advanced
                        .fetch_add(1, Ordering::Relaxed);

                    let Some(sched_val) = sched_cfg else {
                        continue;
                    };
                    if !sched_val
                        .get("enabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                    {
                        continue;
                    }
                    let max_attempts = sched_val
                        .get("max_attempts")
                        .and_then(Value::as_i64)
                        .map(|n| n.clamp(1, 10) as i32)
                        .unwrap_or(3);
                    let overlap_policy = sched_val
                        .get("overlap_policy")
                        .and_then(Value::as_str)
                        .unwrap_or("allow");

                    let misfire = resolve_misfire_occurrences(
                        due_at_ms,
                        now_ms,
                        &cron_expr,
                        &timezone,
                        &misfire_policy,
                        i64::from(grace_sec),
                        max_catch_up.max(1) as usize,
                    );
                    for skipped_ms in misfire.skip {
                        let skipped_ts = ms_to_system_time(skipped_ms);
                        let reason = format!("misfire_skipped_after_{grace_sec}s");
                        let _ = client
                            .execute(
                                "INSERT INTO public.scheduled_function_runs (
                                   project_ref, schedule_id, schedule_name, scheduled_for,
                                   status, attempt, max_attempts, next_attempt_at,
                                   trigger_source, timezone, misfire_delay_ms, error, finished_at
                                 ) VALUES (
                                   $1, $2::uuid, $3, $4,
                                   'skipped', 0, 1, NOW(),
                                   'schedule', $5, $6, $7, NOW()
                                 )
                                 ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING",
                                &[
                                    &project_ref,
                                    &schedule_id,
                                    &schedule_name,
                                    &skipped_ts,
                                    &timezone,
                                    &misfire.misfire_delay_ms,
                                    &reason,
                                ],
                            )
                            .await;
                    }
                    for occ_ms in misfire.enqueue {
                        let _ = self
                            .enqueue_scheduled_run(
                                &project_ref,
                                &schedule_id,
                                &schedule_name,
                                ms_to_system_time(occ_ms),
                                max_attempts,
                                overlap_policy,
                                "schedule",
                                &timezone,
                                Some(misfire.misfire_delay_ms),
                            )
                            .await;
                    }
                }
            }
        } else {
            // Fallback scan if scheduled_jobs table is absent
            let _ = self
                .fallback_scan_due_project_schedules(client, now_ms)
                .await;
        }

        // 3. Drain up to 10 due scheduled_function_runs
        for _ in 0..10 {
            let Some(claimed) = self.claim_one_scheduled_run().await else {
                break;
            };
            self.metrics
                .cron_runs_claimed
                .fetch_add(1, Ordering::Relaxed);
            let rt = self.clone();
            tokio::spawn(async move {
                rt.execute_claimed_scheduled_run(claimed).await;
            });
        }
        Ok(())
    }

    async fn fallback_scan_due_project_schedules(
        &self,
        client: &Client,
        now_ms: u64,
    ) -> Result<(), String> {
        let minute_ts = ms_to_system_time((now_ms / 60_000) * 60_000);
        let rows = client
            .query(
                "SELECT ref, config FROM public.projects WHERE deleted_at IS NULL",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;
        for row in rows {
            let project_ref: String = row.get(0);
            let cfg: Value = row.get(1);
            let Some(arr) = cfg.get("scheduled_functions").and_then(Value::as_array) else {
                continue;
            };
            for sched in arr {
                if !sched
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    continue;
                }
                let (Some(id), Some(cron_expr)) = (
                    sched.get("id").and_then(Value::as_str),
                    sched.get("cron").and_then(Value::as_str),
                ) else {
                    continue;
                };
                let tz = sched
                    .get("timezone")
                    .and_then(Value::as_str)
                    .unwrap_or("UTC");
                let Some(parsed) = parse_cron(cron_expr) else {
                    continue;
                };
                if cron_matches_at(&parsed, now_ms, tz) {
                    let name = sched.get("name").and_then(Value::as_str).unwrap_or(id);
                    let max_attempts = sched
                        .get("max_attempts")
                        .and_then(Value::as_i64)
                        .unwrap_or(3) as i32;
                    let overlap = sched
                        .get("overlap_policy")
                        .and_then(Value::as_str)
                        .unwrap_or("allow");
                    let _ = self
                        .enqueue_scheduled_run(
                            &project_ref,
                            id,
                            name,
                            minute_ts,
                            max_attempts,
                            overlap,
                            "schedule",
                            tz,
                            None,
                        )
                        .await;
                }
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn enqueue_scheduled_run(
        &self,
        project_ref: &str,
        schedule_id: &str,
        schedule_name: &str,
        scheduled_for: SystemTime,
        max_attempts: i32,
        overlap_policy: &str,
        trigger_source: &str,
        timezone: &str,
        misfire_delay_ms: Option<i64>,
    ) -> Result<(), String> {
        let Ok(schedule_uuid) = Uuid::parse_str(schedule_id) else {
            return Ok(());
        };
        let mut tx_client = connect_pg(&self.cfg.database_url).await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let inflight_limit: Option<i64> = match overlap_policy {
            "skip" => Some(1),
            "buffer_one" => Some(2),
            _ => None,
        };
        if let Some(limit) = inflight_limit {
            let lock_key = format!("scheduled-run:{project_ref}:{schedule_id}");
            tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", &[&lock_key])
                .await
                .map_err(|e| e.to_string())?;
            let inserted = tx
                .query(
                    "INSERT INTO public.scheduled_function_runs (
                       project_ref, schedule_id, schedule_name, scheduled_for,
                       status, attempt, max_attempts, next_attempt_at,
                       trigger_source, timezone, misfire_delay_ms
                     )
                     SELECT $1, $2, $3, $4, 'pending', 0, $5, NOW(), $6, $7, $8
                     WHERE (
                       SELECT COUNT(*)
                       FROM public.scheduled_function_runs
                       WHERE project_ref = $1
                         AND schedule_id = $2
                         AND status IN ('pending', 'running', 'retry_scheduled')
                     ) < $9
                     ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING
                     RETURNING id",
                    &[
                        &project_ref,
                        &schedule_uuid,
                        &schedule_name,
                        &scheduled_for,
                        &max_attempts,
                        &trigger_source,
                        &timezone,
                        &misfire_delay_ms,
                        &limit,
                    ],
                )
                .await
                .map_err(|e| e.to_string())?;
            if inserted.is_empty() {
                let exists = tx
                    .query_opt(
                        "SELECT 1 FROM public.scheduled_function_runs
                         WHERE project_ref = $1 AND schedule_id = $2 AND scheduled_for = $3",
                        &[&project_ref, &schedule_uuid, &scheduled_for],
                    )
                    .await
                    .map_err(|e| e.to_string())?
                    .is_some();
                if !exists {
                    let skip_reason = format!("overlap_skipped_({overlap_policy})");
                    let _ = tx
                        .execute(
                            "INSERT INTO public.scheduled_function_runs (
                               project_ref, schedule_id, schedule_name, scheduled_for,
                               status, attempt, max_attempts, next_attempt_at,
                               trigger_source, timezone, misfire_delay_ms, error, finished_at
                             ) VALUES (
                               $1, $2, $3, $4, 'skipped', 0, $5, NOW(), $6, $7, $8, $9, NOW()
                             )
                             ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING",
                            &[
                                &project_ref,
                                &schedule_uuid,
                                &schedule_name,
                                &scheduled_for,
                                &max_attempts,
                                &trigger_source,
                                &timezone,
                                &misfire_delay_ms,
                                &skip_reason,
                            ],
                        )
                        .await;
                }
            }
        } else {
            let _ = tx
                .execute(
                    "INSERT INTO public.scheduled_function_runs (
                       project_ref, schedule_id, schedule_name, scheduled_for,
                       status, attempt, max_attempts, next_attempt_at,
                       trigger_source, timezone, misfire_delay_ms
                     ) VALUES (
                       $1, $2, $3, $4, 'pending', 0, $5, NOW(), $6, $7, $8
                     )
                     ON CONFLICT (project_ref, schedule_id, scheduled_for) DO NOTHING",
                    &[
                        &project_ref,
                        &schedule_uuid,
                        &schedule_name,
                        &scheduled_for,
                        &max_attempts,
                        &trigger_source,
                        &timezone,
                        &misfire_delay_ms,
                    ],
                )
                .await;
        }
        tx.commit().await.map_err(|e| e.to_string())
    }

    async fn claim_one_scheduled_run(&self) -> Option<(Uuid, String, Uuid, String, i32, i32)> {
        let mut tx_client = connect_pg(&self.cfg.database_url).await.ok()?;
        let tx = tx_client.transaction().await.ok()?;
        let cand = tx
            .query_opt(
                "SELECT id FROM public.scheduled_function_runs
                 WHERE status IN ('pending', 'retry_scheduled')
                   AND next_attempt_at <= NOW()
                 ORDER BY next_attempt_at ASC, created_at ASC
                 LIMIT 1
                 FOR UPDATE SKIP LOCKED",
                &[],
            )
            .await
            .ok()??;
        let run_id: Uuid = cand.get(0);
        let lease_until = ms_to_system_time(now_epoch_ms() + 60_000);
        let updated = tx
            .query_opt(
                "UPDATE public.scheduled_function_runs
                 SET status = 'running',
                     attempt = attempt + 1,
                     locked_at = NOW(),
                     locked_by = $2,
                     lease_until = $3,
                     started_at = COALESCE(started_at, NOW()),
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING id, project_ref, schedule_id, schedule_name, attempt, max_attempts",
                &[&run_id, &self.cfg.worker_id, &lease_until],
            )
            .await
            .ok()??;
        tx.commit().await.ok()?;
        Some((
            updated.get(0),
            updated.get(1),
            updated.get(2),
            updated.get(3),
            updated.get(4),
            updated.get(5),
        ))
    }

    async fn execute_claimed_scheduled_run(
        self: Arc<Self>,
        claimed: (Uuid, String, Uuid, String, i32, i32),
    ) {
        let (run_id, project_ref, schedule_uuid, _schedule_name, attempt, max_attempts) = claimed;
        let schedule_id = schedule_uuid.to_string();
        let Ok(client) = self.control_db.get().await else {
            return;
        };

        let proj_info = match self.lookup_project_status_and_db(&project_ref).await {
            Ok(Some(info)) => info,
            Ok(None) => {
                let _ = client
                    .execute(
                        "UPDATE public.scheduled_function_runs
                         SET status = 'skipped', error = 'SCHEDULE_PROJECT_NOT_FOUND',
                             finished_at = NOW(), locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
                         WHERE id = $1 AND status = 'running'",
                        &[&run_id],
                    )
                    .await;
                return;
            }
            Err(err) => {
                self.fail_scheduled_run(&client, run_id, attempt, max_attempts, None, &err)
                    .await;
                return;
            }
        };

        let (_, _, raw_service_role_key, proj_cfg) = proj_info;
        let service_role_key = self
            .decryptor
            .decrypt_if_needed(&raw_service_role_key, None)
            .await
            .unwrap_or(raw_service_role_key);

        // Resolve schedule from project config or one-shot row in scheduled_jobs
        let mut resolved_sched: Option<Value> = proj_cfg
            .get("scheduled_functions")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .find(|s| {
                        s.get("id").and_then(Value::as_str) == Some(schedule_id.as_str())
                            && s.get("enabled").and_then(Value::as_bool) == Some(true)
                    })
                    .cloned()
            });

        if resolved_sched.is_none() {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT slug, COALESCE(method, 'POST'), body, headers
                     FROM public.scheduled_jobs
                     WHERE project_ref = $1 AND schedule_id = $2 AND kind = 'once'
                     LIMIT 1",
                    &[&project_ref, &schedule_id],
                )
                .await
            {
                let slug: Option<String> = row.get(0);
                let method: String = row.get(1);
                let body_raw: Option<String> = row.get(2);
                let headers_val: Option<Value> = row.get(3);
                if let Some(slug) = slug {
                    let parsed_body = body_raw
                        .as_deref()
                        .and_then(|s| serde_json::from_str::<Value>(s).ok());
                    resolved_sched = Some(json!({
                        "id": schedule_id,
                        "slug": slug,
                        "method": method,
                        "body": parsed_body,
                        "headers": headers_val,
                        "timeout_seconds": 60,
                    }));
                }
            }
        }

        let Some(sched) = resolved_sched else {
            let _ = client
                .execute(
                    "UPDATE public.scheduled_function_runs
                     SET status = 'skipped', error = 'SCHEDULE_CONFIG_INVALID',
                         finished_at = NOW(), locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
                     WHERE id = $1 AND status = 'running'",
                    &[&run_id],
                )
                .await;
            return;
        };

        let timeout_sec = sched
            .get("timeout_seconds")
            .and_then(Value::as_i64)
            .map(|n| n.clamp(1, 900) as i32)
            .unwrap_or(60);
        let lease_secs = (timeout_sec + RUN_LEASE_GRACE_SECONDS).clamp(1, 3_600);
        let renewed = client
            .execute(
                "UPDATE public.scheduled_function_runs
                 SET lease_until = NOW() + make_interval(secs => $2), updated_at = NOW()
                 WHERE id = $1 AND status = 'running'",
                &[&run_id, &lease_secs],
            )
            .await
            .unwrap_or(0);
        if renewed != 1 {
            return;
        }

        let slug = sched.get("slug").and_then(Value::as_str).unwrap_or("");
        let method_str = sched
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("POST");
        let timeout_ms = (timeout_sec as u64) * 1_000;
        let is_bg_lane = timeout_ms > FOREGROUND_LANE_BUDGET_MS;
        let target_url = if is_bg_lane {
            format!(
                "{}/internal/background/{}/{}",
                self.cfg.bun_worker_url, project_ref, slug
            )
        } else {
            format!("{}/functions/v1/{}", self.cfg.edge_runtime_url, slug)
        };

        let req_method =
            reqwest::Method::from_bytes(method_str.as_bytes()).unwrap_or(reqwest::Method::POST);
        let mut req = self
            .dispatch_http
            .request(req_method.clone(), &target_url)
            .timeout(Duration::from_millis(
                timeout_ms
                    + if is_bg_lane {
                        BACKGROUND_ENVELOPE_GRACE_MS
                    } else {
                        0
                    },
            ));

        if let Some(hdrs) = sched.get("headers").and_then(Value::as_object) {
            for (k, v) in hdrs {
                let lower = k.to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "tracestate" | "baggage" | "traceparent" | "x-supacloud-trace-id"
                ) {
                    continue;
                }
                if let Some(s) = v.as_str() {
                    req = req.header(k.as_str(), s);
                }
            }
        }
        if is_bg_lane {
            req = req
                .header(
                    "x-supacloud-internal-auth",
                    format!("Bearer {}", self.cfg.master_token),
                )
                .header(
                    "x-supacloud-auth-authorization",
                    format!("Bearer {service_role_key}"),
                )
                .header("x-supacloud-auth-apikey", &service_role_key)
                .header("x-supacloud-background", "true");
        } else {
            req = req
                .header("apikey", &service_role_key)
                .header("authorization", format!("Bearer {service_role_key}"));
        }
        req = req
            .header("x-project-ref", &project_ref)
            .header("x-supacloud-project-ref", &project_ref);

        if req_method == reqwest::Method::POST {
            if let Some(body_val) = sched.get("body").filter(|b| !b.is_null()) {
                req = req
                    .header("content-type", "application/json")
                    .body(body_val.to_string());
            }
        }

        match req.send().await {
            Ok(mut resp) => {
                let status_opt = if is_bg_lane {
                    let mut buf = Vec::new();
                    while buf.len() < BACKGROUND_ENVELOPE_PREFIX_BYTES {
                        match resp.chunk().await {
                            Ok(Some(chunk)) => {
                                let take = chunk
                                    .len()
                                    .min(BACKGROUND_ENVELOPE_PREFIX_BYTES - buf.len());
                                buf.extend_from_slice(&chunk[..take]);
                                if let Some(_code) = extract_envelope_status_from_prefix(
                                    &String::from_utf8_lossy(&buf),
                                ) {
                                    break;
                                }
                            }
                            _ => break,
                        }
                    }
                    extract_envelope_status_from_prefix(&String::from_utf8_lossy(&buf))
                } else {
                    Some(resp.status().as_u16())
                };

                match status_opt {
                    Some(code) if (200..300).contains(&code) => {
                        let code_i32 = i32::from(code);
                        let _ = client
                            .execute(
                                "UPDATE public.scheduled_function_runs
                                 SET status = 'succeeded', http_status = $2, error = NULL, error_class = NULL,
                                     finished_at = NOW(), locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
                                 WHERE id = $1 AND status = 'running'",
                                &[&run_id, &code_i32],
                            )
                            .await;
                        self.metrics
                            .cron_runs_succeeded
                            .fetch_add(1, Ordering::Relaxed);
                    }
                    Some(code) => {
                        self.fail_scheduled_run(
                            &client,
                            run_id,
                            attempt,
                            max_attempts,
                            Some(code),
                            "SCHEDULE_INVOKE_FAILED",
                        )
                        .await;
                    }
                    None => {
                        self.fail_scheduled_run(
                            &client,
                            run_id,
                            attempt,
                            max_attempts,
                            Some(502),
                            "SCHEDULE_BACKGROUND_ENVELOPE_INVALID",
                        )
                        .await;
                    }
                }
            }
            Err(err) => {
                self.fail_scheduled_run(
                    &client,
                    run_id,
                    attempt,
                    max_attempts,
                    None,
                    &err.to_string(),
                )
                .await;
            }
        }
    }

    async fn fail_scheduled_run(
        &self,
        client: &Client,
        run_id: Uuid,
        attempt: i32,
        max_attempts: i32,
        http_status: Option<u16>,
        raw_err: &str,
    ) {
        self.metrics
            .cron_runs_failed
            .fetch_add(1, Ordering::Relaxed);
        let bounded_err: String = raw_err.chars().take(2_048).collect();
        let error_class = classify_scheduled_run_error(http_status, &bounded_err);
        let http_i32 = http_status.map(i32::from);

        if attempt >= max_attempts.max(1) {
            let _ = client
                .execute(
                    "UPDATE public.scheduled_function_runs
                     SET status = 'dead_lettered', http_status = $2, error = $3, error_class = $4,
                         finished_at = NOW(), locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
                     WHERE id = $1 AND status = 'running'",
                    &[&run_id, &http_i32, &bounded_err, &error_class],
                )
                .await;
        } else {
            let idx =
                (attempt.saturating_sub(1) as usize).min(SCHEDULED_RETRY_DELAYS_SEC.len() - 1);
            let delay_sec = SCHEDULED_RETRY_DELAYS_SEC[idx];
            let next_ts = ms_to_system_time(now_epoch_ms() + (delay_sec as u64) * 1_000);
            let _ = client
                .execute(
                    "UPDATE public.scheduled_function_runs
                     SET status = 'retry_scheduled', http_status = $2, error = $3, error_class = $4,
                         next_attempt_at = $5, finished_at = NULL,
                         locked_at = NULL, locked_by = NULL, lease_until = NULL, updated_at = NOW()
                     WHERE id = $1 AND status = 'running'",
                    &[&run_id, &http_i32, &bounded_err, &error_class, &next_ts],
                )
                .await;
        }
    }

    // ─── Engine 3: Outbound Webhook Delivery Worker (`webhook_outbox`) ────────

    async fn run_webhook_delivery_loop(self: Arc<Self>) {
        let mut ticker = tokio::time::interval(Duration::from_millis(self.cfg.webhook_poll_ms));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        while !self.stop_flag.load(Ordering::Relaxed) {
            ticker.tick().await;
            if self.stop_flag.load(Ordering::Relaxed) {
                break;
            }
            for _ in 0..16 {
                if self.stop_flag.load(Ordering::Relaxed) {
                    break;
                }
                match self.process_one_webhook_delivery().await {
                    Ok(true) => continue,
                    Ok(false) | Err(_) => break,
                }
            }
        }
    }

    async fn process_one_webhook_delivery(&self) -> Result<bool, String> {
        let mut tx_client = connect_pg(&self.cfg.database_url).await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let row = tx
            .query_opt(
                "SELECT o.id, o.event_id, o.event_type, COALESCE(o.payload, '{}'::jsonb),
                        COALESCE(o.attempt_count, 0), COALESCE(o.max_attempts, 5),
                        o.occurred_at, COALESCE(o.api_version, '2026-07-01'),
                        o.replay_of_delivery_id,
                        w.id, w.project_ref, w.url, COALESCE(w.secret_version, 1), w.secret_encrypted
                 FROM public.webhook_outbox o
                 JOIN public.project_webhooks w ON w.id = o.webhook_id
                 WHERE (
                   (o.status IN ('pending', 'retry_scheduled') AND o.next_attempt_at <= NOW())
                   OR (o.status = 'delivering' AND o.locked_at < NOW() - INTERVAL '5 minutes')
                 ) AND w.deleted_at IS NULL
                 ORDER BY o.next_attempt_at ASC, o.created_at ASC
                 LIMIT 1
                 FOR UPDATE OF o SKIP LOCKED",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;

        let Some(row) = row else {
            return Ok(false);
        };

        let outbox_id: Uuid = row.get(0);
        let event_id: Uuid = row.get(1);
        let event_type: String = row.get(2);
        let payload: Value = row.get(3);
        let prev_attempts: i32 = row.get(4);
        let max_attempts: i32 = row.get(5);
        let occurred_at: SystemTime = row.get(6);
        let api_version: String = row.get(7);
        let replay_of: Option<Uuid> = row.get(8);
        let webhook_id: Uuid = row.get(9);
        let project_ref: String = row.get(10);
        let target_url: String = row.get(11);
        let secret_version: i32 = row.get(12);
        let legacy_secret: Option<String> = row.get(13);

        let attempt_no = prev_attempts + 1;
        tx.execute(
            "UPDATE public.webhook_outbox
             SET status = 'delivering', locked_at = NOW(), attempt_count = $2, updated_at = NOW()
             WHERE id = $1",
            &[&outbox_id, &attempt_no],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        self.metrics
            .webhooks_claimed
            .fetch_add(1, Ordering::Relaxed);

        let delivery_id = Uuid::new_v4();
        let delivery_id_str = delivery_id.to_string();
        let timestamp_sec = (now_epoch_ms() / 1_000).to_string();
        let body_str = json!({
            "id": event_id.to_string(),
            "type": event_type,
            "occurred_at": format_iso8601_utc_ms(system_time_to_ms(occurred_at)),
            "api_version": api_version,
            "delivery_id": delivery_id_str,
            "payload": payload,
        })
        .to_string();

        let outcome = self
            .send_single_webhook(
                &project_ref,
                &webhook_id,
                &target_url,
                secret_version,
                legacy_secret.as_deref(),
                &delivery_id_str,
                &event_type,
                &timestamp_sec,
                &body_str,
                replay_of,
            )
            .await;

        let (ok, status_code, err_msg, resp_preview) = match outcome {
            Ok((code, preview)) => {
                let is_2xx = (200..300).contains(&code);
                let err = if is_2xx {
                    None
                } else {
                    Some(format!("Webhook returned HTTP {code}"))
                };
                (is_2xx, Some(i32::from(code)), err, Some(preview))
            }
            Err(err) => (false, None, Some(err), None),
        };

        let exhausted = !ok && attempt_no >= max_attempts.max(1);
        let delivery_status = if ok {
            "delivered"
        } else if exhausted {
            "dead_lettered"
        } else {
            "failed"
        };
        let outbox_status = if ok {
            "delivered"
        } else if exhausted {
            "dead_lettered"
        } else {
            "retry_scheduled"
        };
        let retry_idx =
            (attempt_no.saturating_sub(1) as usize).min(WEBHOOK_RETRY_DELAYS_SEC.len() - 1);
        let retry_delay_sec = WEBHOOK_RETRY_DELAYS_SEC[retry_idx];
        let next_attempt_ts = ms_to_system_time(now_epoch_ms() + (retry_delay_sec as u64) * 1_000);
        let request_bytes = body_str.len() as i32;

        let mut persist_client = connect_pg(&self.cfg.database_url).await?;
        let ptx = persist_client
            .transaction()
            .await
            .map_err(|e| e.to_string())?;
        ptx.execute(
            "INSERT INTO public.webhook_deliveries (
               id, outbox_id, project_ref, webhook_id, attempt, status, status_code,
               error, response_preview, request_bytes, signature_version, secret_version,
               request_body, signature_timestamp, request_api_version, completed_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8, $9, $10, 'v1', $11,
               $12, $13, $14, NOW()
             )",
            &[
                &delivery_id,
                &outbox_id,
                &project_ref,
                &webhook_id,
                &attempt_no,
                &delivery_status,
                &status_code,
                &err_msg,
                &resp_preview,
                &request_bytes,
                &secret_version,
                &body_str,
                &timestamp_sec,
                &api_version,
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

        ptx.execute(
            "UPDATE public.webhook_outbox
             SET status = $2,
                 next_attempt_at = CASE WHEN $2 = 'retry_scheduled' THEN $3 ELSE next_attempt_at END,
                 locked_at = NULL,
                 last_error = $4,
                 updated_at = NOW()
             WHERE id = $1",
            &[&outbox_id, &outbox_status, &next_attempt_ts, &err_msg],
        )
        .await
        .map_err(|e| e.to_string())?;
        ptx.commit().await.map_err(|e| e.to_string())?;

        match outbox_status {
            "delivered" => {
                self.metrics
                    .webhooks_delivered
                    .fetch_add(1, Ordering::Relaxed);
            }
            "dead_lettered" => {
                self.metrics
                    .webhooks_dead_lettered
                    .fetch_add(1, Ordering::Relaxed);
            }
            _ => {
                self.metrics
                    .webhooks_retried
                    .fetch_add(1, Ordering::Relaxed);
            }
        }
        Ok(true)
    }

    #[allow(clippy::too_many_arguments)]
    async fn send_single_webhook(
        &self,
        project_ref: &str,
        webhook_id: &Uuid,
        target_url: &str,
        secret_version: i32,
        legacy_secret: Option<&str>,
        delivery_id: &str,
        event_type: &str,
        timestamp_sec: &str,
        body_str: &str,
        replay_of: Option<Uuid>,
    ) -> Result<(u16, String), String> {
        let validated_url = validate_outbound_webhook_url(
            target_url,
            self.cfg.webhook_allow_insecure_http,
            self.cfg.webhook_allow_private_ip,
        )
        .await?;

        self.evaluate_project_egress_policy(project_ref, validated_url.host_str().unwrap_or(""))
            .await?;

        let secret = self
            .resolve_webhook_signing_secret(project_ref, webhook_id, legacy_secret)
            .await?;
        let signature = sign_webhook_payload(&secret, timestamp_sec, body_str);

        let mut req = self
            .webhook_http
            .post(validated_url)
            .header("Content-Type", "application/json")
            .header("User-Agent", "SupaCloud-Webhook/2")
            .header("X-SupaCloud-Delivery-Id", delivery_id)
            .header("X-SupaCloud-Event", event_type)
            .header("X-SupaCloud-Timestamp", timestamp_sec)
            .header("X-SupaCloud-Key-Id", format!("v{secret_version}"))
            .header("X-SupaCloud-Signature", signature)
            .body(body_str.to_owned());

        if let Some(orig) = replay_of {
            req = req.header("X-SupaCloud-Replay-Of", orig.to_string());
        }

        let resp = req.send().await.map_err(|e| e.to_string())?;
        let code = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let preview = redact_and_bound_preview(&text, WEBHOOK_RESPONSE_PREVIEW_LIMIT);
        Ok((code, preview))
    }

    async fn resolve_webhook_signing_secret(
        &self,
        project_ref: &str,
        webhook_id: &Uuid,
        legacy_secret: Option<&str>,
    ) -> Result<String, String> {
        let secret_name = format!("webhook_signing_secret_{webhook_id}");
        let client = self.control_db.get().await?;
        let managed = client
            .query_opt(
                "SELECT value_encrypted FROM public.project_control_secrets
                 WHERE project_ref = $1 AND scope = 'webhook' AND name = $2
                 LIMIT 1",
                &[&project_ref, &secret_name],
            )
            .await
            .map_err(|e| e.to_string())?;

        if let Some(row) = managed {
            let raw: String = row.get(0);
            let ctx = EnvelopeContext {
                project_ref: Some(project_ref.to_owned()),
                scope: Some("webhook".to_owned()),
                name: Some(secret_name),
                purpose: None,
            };
            return self
                .decryptor
                .decrypt_if_needed(&raw, Some(&ctx))
                .await
                .map_err(|e| e.to_string());
        }

        if let Some(legacy) = legacy_secret.filter(|s| !s.is_empty()) {
            return self
                .decryptor
                .decrypt_if_needed(legacy, None)
                .await
                .map_err(|e| e.to_string());
        }

        Err(format!(
            "Managed webhook signing secret is unavailable for {webhook_id}"
        ))
    }

    async fn evaluate_project_egress_policy(
        &self,
        project_ref: &str,
        target_host: &str,
    ) -> Result<(), String> {
        let Ok(Some((_, _, _, cfg))) = self.lookup_project_status_and_db(project_ref).await else {
            return Ok(());
        };
        let Some(policy) = cfg.get("egress_policy").and_then(Value::as_object) else {
            return Ok(());
        };
        let host_lower = target_host.to_ascii_lowercase();
        if let Some(denied) = policy.get("denied_domains").and_then(Value::as_array) {
            for item in denied {
                if let Some(pat) = item.as_str() {
                    if domain_matches_pattern(&host_lower, &pat.to_ascii_lowercase()) {
                        return Err(format!("Egress policy denies webhook host '{target_host}'"));
                    }
                }
            }
        }
        if let Some(allowed) = policy.get("allowed_domains").and_then(Value::as_array) {
            if !allowed.is_empty() {
                let matched = allowed.iter().any(|item| {
                    item.as_str().is_some_and(|pat| {
                        domain_matches_pattern(&host_lower, &pat.to_ascii_lowercase())
                    })
                });
                if !matched {
                    return Err(format!(
                        "Egress policy does not allow webhook host '{target_host}'"
                    ));
                }
            }
        }
        Ok(())
    }

    /// Cancels an active or queued `edge_function` task in PostgreSQL AND aborts its live flight on this node.
    pub async fn cancel_task(&self, task_id: &str) -> Result<bool, String> {
        let Ok(task_uuid) = Uuid::parse_str(task_id) else {
            return Ok(false);
        };
        let mut tx_client = connect_pg(&self.cfg.database_url).await?;
        let tx = tx_client.transaction().await.map_err(|e| e.to_string())?;
        let row = tx
            .query_opt(
                "SELECT status, COALESCE(attempt, 0)
                 FROM public.project_tasks
                 WHERE id = $1 AND task_type = 'edge_function'
                 FOR UPDATE",
                &[&task_uuid],
            )
            .await
            .map_err(|e| e.to_string())?;
        let Some(row) = row else {
            // Even if DB row isn't found locally, abort any matching flight in memory
            return Ok(self.aborts.abort(task_id, None));
        };
        let cur_status: String = row.get(0);
        let attempt: i32 = row.get(1);
        if !matches!(
            cur_status.as_str(),
            "pending" | "retry_scheduled" | "leased" | "running"
        ) {
            return Ok(false);
        }
        let queued = matches!(cur_status.as_str(), "pending" | "retry_scheduled");
        let next_status = if queued {
            "cancelled"
        } else {
            cur_status.as_str()
        };
        tx.execute(
            "UPDATE public.project_tasks
             SET status = $2,
                 cancel_requested_at = COALESCE(cancel_requested_at, clock_timestamp()),
                 cancellation_reason = COALESCE(cancellation_reason, 'Cancelled by user'),
                 completed_at = CASE WHEN $3 THEN clock_timestamp() ELSE completed_at END,
                 lease_until = CASE WHEN $3 THEN NULL ELSE lease_until END,
                 updated_at = clock_timestamp()
             WHERE id = $1",
            &[&task_uuid, &next_status, &queued],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        let _ = self.aborts.abort(task_id, Some(attempt));
        warn!(task_id = %task_id, attempt, "Accepted cancellation for background edge_function task");
        Ok(true)
    }
}

fn domain_matches_pattern(host: &str, pattern: &str) -> bool {
    if pattern == "*" {
        return true;
    }
    if let Some(suffix) = pattern.strip_prefix("*.") {
        return host == suffix || host.ends_with(&format!(".{suffix}"));
    }
    host == pattern
}

fn redact_sensitive_json(val: Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut clean = BTreeMap::new();
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                if lower.contains("secret")
                    || lower.contains("password")
                    || lower.contains("token")
                    || lower.contains("apikey")
                    || lower == "authorization"
                {
                    clean.insert(k, Value::String("[REDACTED]".to_owned()));
                } else {
                    clean.insert(k, redact_sensitive_json(v));
                }
            }
            serde_json::to_value(clean).unwrap_or(Value::Null)
        }
        Value::Array(arr) => Value::Array(arr.into_iter().map(redact_sensitive_json).collect()),
        other => other,
    }
}

pub fn redact_and_bound_preview(raw: &str, max_chars: usize) -> String {
    let preview_src = match serde_json::from_str::<Value>(raw) {
        Ok(parsed) => redact_sensitive_json(parsed).to_string(),
        Err(_) => raw.to_owned(),
    };
    preview_src.chars().take(max_chars).collect()
}
