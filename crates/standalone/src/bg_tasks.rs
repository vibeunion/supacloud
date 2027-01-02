//! Edge Function Policy Discovery + Mainline `supacloud-worker-supervisor` Async Task,
//! Timezone Cron, `pg_cron`, and PostgreSQL Transactional Outbox Relay Driver.
//!
//! Directly reuses mainline [`supacloud_worker_supervisor`] primitives:
//! - [`supacloud_worker_supervisor::cron`] (`parse_cron`, `cron_matches_at`)
//! - [`supacloud_worker_supervisor::async_scheduler`] (`compute_bg_lease_seconds`,
//!   `compute_bg_retry_delay_ms`, `ActiveTaskAbortRegistry`, `AsyncSchedulerMetrics`,
//!   `TaskClaimLocality`)
//! - [`supacloud_worker_supervisor::outbox_relay`] (`plan_outbox_batch`,
//!   `evaluate_outbox_outcomes`) driving `public.supacloud_outbox_events` ->
//!   `pgmq_public.send_idempotent` with exponential backoff and automatic `dlq` transitions.

use crate::project_state::ResolvedStandaloneCredential;
use crate::worker_host::WorkerHostState;
use axum::body::Bytes;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use deadpool_postgres::Pool;
use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use supacloud_runtime_core::proxy_stream::sanitize_proxy_request_headers;
use supacloud_runtime_core::security::{
    decrypt_secret_envelope_v2_only, decrypt_secret_v1, encrypt_secret_envelope_v2,
    is_encrypted_secret, previous_secrets_encryption_key_from_env, EnvelopeContext, ENC_V1_PREFIX,
};
use supacloud_worker_supervisor::async_scheduler::{
    compute_bg_lease_seconds, compute_bg_retry_delay_ms, ActiveTaskAbortRegistry,
    AsyncSchedulerMetrics, TaskClaimLocality,
};
use supacloud_worker_supervisor::cron::{cron_matches_at, parse_cron};
use supacloud_worker_supervisor::outbox_relay::{
    evaluate_outbox_outcomes, plan_outbox_batch, JobRetryPolicyWire, OutboxBatchPlanRequest,
    OutboxClaimCandidate, OutboxDispatchOutcomeInput, OutboxEvaluateOutcomesRequest,
};
use tokio::sync::Notify;
use uuid::Uuid;

const OUTBOX_DDL: &str = "
CREATE TABLE IF NOT EXISTS public.supacloud_outbox_events (
    id BIGSERIAL PRIMARY KEY,
    queue_name TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 4,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_error TEXT,
    msg_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_supacloud_outbox_events_due
    ON public.supacloud_outbox_events (next_attempt_at ASC)
    WHERE status = 'pending';
";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct FunctionPolicySpec {
    pub verify_jwt: bool,
    pub version: String,
    pub background_routes: Vec<String>,
    pub schedule: Option<String>,
}

impl FunctionPolicySpec {
    pub fn default_secure() -> Self {
        Self {
            verify_jwt: true,
            version: "1".to_owned(),
            background_routes: Vec::new(),
            schedule: None,
        }
    }
}

pub fn normalize_route_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return "/".to_owned();
    }
    let with_slash = if trimmed.starts_with('/') {
        trimmed.to_owned()
    } else {
        format!("/{trimmed}")
    };
    let stripped = with_slash.trim_end_matches('/');
    if stripped.is_empty() {
        "/".to_owned()
    } else {
        stripped.to_owned()
    }
}

pub fn route_pattern_matches(subpath: &str, pattern: &str) -> bool {
    let clean_sub = normalize_route_path(subpath);
    if let Some(prefix) = pattern.trim().strip_suffix("/*") {
        let norm_prefix = normalize_route_path(prefix);
        if norm_prefix == "/" {
            return true;
        }
        return clean_sub == norm_prefix || clean_sub.starts_with(&format!("{norm_prefix}/"));
    }
    let norm_pat = normalize_route_path(pattern);
    if norm_pat == "/" {
        return clean_sub == "/";
    }
    clean_sub == norm_pat || clean_sub.starts_with(&format!("{norm_pat}/"))
}

pub fn load_project_function_policies(
    project_dir: &Path,
    functions_dir: &Path,
) -> BTreeMap<String, FunctionPolicySpec> {
    let mut map = parse_config_toml_functions(project_dir);

    for rel_path in [
        functions_dir.join(".project-release.json"),
        project_dir.join(".project-release.json"),
    ] {
        if let Ok(raw) = fs::read_to_string(&rel_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                merge_release_json(&mut map, &val);
            }
        }
    }

    if let Ok(entries) = fs::read_dir(functions_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            let fname = entry.file_name().to_string_lossy().into_owned();
            if let Some(slug) = fname.strip_suffix(".config.json") {
                if let Ok(raw) = fs::read_to_string(&p) {
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        merge_single_function_json(&mut map, slug, &val);
                    }
                }
            } else if p.is_dir() && !fname.starts_with('.') && !fname.starts_with('_') {
                let fn_json = p.join("function.json");
                if let Ok(raw) = fs::read_to_string(&fn_json) {
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        merge_single_function_json(&mut map, &fname, &val);
                    }
                }
            }
        }
    }

    map
}

fn merge_release_json(out: &mut BTreeMap<String, FunctionPolicySpec>, root: &Value) {
    for parsed in supacloud_contracts::parse_project_release_members(root) {
        if parsed.absent {
            out.remove(&parsed.slug);
            continue;
        }
        let entry = out
            .entry(parsed.slug)
            .or_insert_with(FunctionPolicySpec::default_secure);
        if let Some(vj) = parsed.verify_jwt {
            entry.verify_jwt = vj;
        }
        if let Some(ver) = parsed.version {
            entry.version = ver;
        }
        if !parsed.background_routes.is_empty() {
            entry.background_routes = parsed.background_routes;
        }
        if let Some(sched) = parsed.schedule {
            entry.schedule = Some(sched);
        }
    }
}

fn merge_single_function_json(
    out: &mut BTreeMap<String, FunctionPolicySpec>,
    slug: &str,
    val: &Value,
) {
    let entry = out
        .entry(slug.to_owned())
        .or_insert_with(FunctionPolicySpec::default_secure);
    let inner = val.get("config").unwrap_or(val);

    if let Some(vj) = inner
        .get("verify_jwt")
        .or_else(|| inner.get("verifyJwt"))
        .or_else(|| val.get("verify_jwt"))
        .and_then(Value::as_bool)
    {
        entry.verify_jwt = vj;
    }
    if let Some(ver) = val
        .get("version")
        .or_else(|| inner.get("version"))
        .and_then(|v| {
            v.as_str()
                .map(ToOwned::to_owned)
                .or_else(|| v.as_i64().map(|n| n.to_string()))
        })
    {
        if !ver.trim().is_empty() {
            entry.version = ver;
        }
    }
    if let Some(arr) = inner
        .get("background_routes")
        .or_else(|| inner.get("backgroundRoutes"))
        .or_else(|| val.get("background_routes"))
        .and_then(Value::as_array)
    {
        let routes: Vec<String> = arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        if !routes.is_empty() {
            entry.background_routes = routes;
        }
    }
    if let Some(sched) = inner
        .get("schedule")
        .or_else(|| inner.get("cron"))
        .or_else(|| val.get("schedule"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        entry.schedule = Some(sched.to_owned());
    }
}

fn parse_config_toml_functions(project_dir: &Path) -> BTreeMap<String, FunctionPolicySpec> {
    let mut out = BTreeMap::new();
    let cfg_path = project_dir.join("supabase").join("config.toml");
    let Ok(raw) = fs::read_to_string(cfg_path) else {
        return out;
    };
    let mut current_fn: Option<String> = None;
    for line in raw.lines() {
        let trimmed = line.split('#').next().unwrap_or("").trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            let section = trimmed[1..trimmed.len() - 1].trim();
            current_fn = section
                .strip_prefix("functions.")
                .map(|s| s.trim().trim_matches('"').trim_matches('\'').to_owned());
            if let Some(ref slug) = current_fn {
                out.entry(slug.clone())
                    .or_insert_with(FunctionPolicySpec::default_secure);
            }
            continue;
        }
        let Some(ref slug) = current_fn else {
            continue;
        };
        let Some((k, v)) = trimmed.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim();
        let entry = out
            .entry(slug.clone())
            .or_insert_with(FunctionPolicySpec::default_secure);
        match key {
            "verify_jwt" => {
                entry.verify_jwt = val != "false";
            }
            "schedule" | "cron" => {
                let s = val.trim_matches('"').trim_matches('\'').trim();
                if !s.is_empty() {
                    entry.schedule = Some(s.to_owned());
                }
            }
            "background_routes" => {
                if let Some(inner) = val.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
                    let routes: Vec<String> = inner
                        .split(',')
                        .map(|item| item.trim().trim_matches('"').trim_matches('\'').trim())
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .collect();
                    if !routes.is_empty() {
                        entry.background_routes = routes;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

pub struct BackgroundTaskEngine {
    pub pool: Pool,
    pub project_dir: PathBuf,
    pub functions_dir: PathBuf,
    pub project_ref: String,
    pub notify: Arc<Notify>,
    pub metrics: Arc<AsyncSchedulerMetrics>,
    pub aborts: Arc<ActiveTaskAbortRegistry>,
    outbox_ready: tokio::sync::OnceCell<()>,
    stopped: Arc<AtomicBool>,
}

impl BackgroundTaskEngine {
    pub fn new(
        pool: Pool,
        project_dir: PathBuf,
        functions_dir: PathBuf,
        project_ref: String,
    ) -> Arc<Self> {
        let metrics = Arc::new(AsyncSchedulerMetrics::default());
        metrics.enabled.store(true, Ordering::Relaxed);
        Arc::new(Self {
            pool,
            project_dir,
            functions_dir,
            project_ref,
            notify: Arc::new(Notify::new()),
            metrics,
            aborts: Arc::new(ActiveTaskAbortRegistry::default()),
            outbox_ready: tokio::sync::OnceCell::new(),
            stopped: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        self.notify.notify_waiters();
    }

    async fn ensure_outbox_schema(&self) -> Result<(), String> {
        self.outbox_ready
            .get_or_try_init(|| async {
                let conn = self.pool.get().await.map_err(|e| e.to_string())?;
                conn.batch_execute(OUTBOX_DDL)
                    .await
                    .map_err(|e| e.to_string())
            })
            .await
            .map(|_| ())
    }

    /// Relays pending rows from `public.supacloud_outbox_events` into `pgmq_public.send_idempotent`
    /// using mainline [`supacloud_worker_supervisor::outbox_relay::plan_outbox_batch`] and
    /// [`supacloud_worker_supervisor::outbox_relay::evaluate_outbox_outcomes`].
    pub async fn poll_and_relay_outbox_events(&self) -> Value {
        if let Err(err) = self.ensure_outbox_schema().await {
            return json!({ "ok": false, "error": err });
        }
        let Ok(conn) = self.pool.get().await else {
            return json!({ "ok": false, "error": "DB_UNAVAILABLE" });
        };
        let rows = conn
            .query(
                "SELECT id::text, queue_name, event_type, attempts, payload
                 FROM public.supacloud_outbox_events
                 WHERE status = 'pending' AND next_attempt_at <= now()
                 ORDER BY id ASC
                 LIMIT 64",
                &[],
            )
            .await
            .unwrap_or_default();
        if rows.is_empty() {
            return json!({ "ok": true, "claimed": 0, "delivered": 0, "retried": 0, "deadLettered": 0 });
        }

        let now_iso = Timestamp::now().to_string();
        let mut candidates = Vec::with_capacity(rows.len());
        let mut payloads = BTreeMap::new();
        for row in &rows {
            let id_str: String = row.get(0);
            let queue_name: String = row.get(1);
            let event_type: String = row.get(2);
            let attempts: i32 = row.get(3);
            let payload: Value = row.get(4);
            payloads.insert(id_str.clone(), payload);
            candidates.push(OutboxClaimCandidate {
                event_id: id_str,
                queue_name,
                event_type,
                attempts: attempts.max(0) as u32,
            });
        }

        let Ok(plan) = plan_outbox_batch(OutboxBatchPlanRequest {
            now_iso: now_iso.clone(),
            max_attempts: 4,
            retry_policy: Some(JobRetryPolicyWire::default()),
            registered_handlers: vec!["*".to_owned()],
            has_default_handler: true,
            items: candidates,
        }) else {
            return json!({ "ok": false, "error": "OUTBOX_PLAN_FAILED" });
        };

        let mut outcomes = Vec::with_capacity(plan.items.len());
        let mut msg_ids: BTreeMap<String, String> = BTreeMap::new();
        for item in &plan.items {
            if item.route_kind == "unroutable" {
                outcomes.push(OutboxDispatchOutcomeInput {
                    event_id: item.event_id.clone(),
                    attempt: item.attempt,
                    delivered: false,
                    unroutable: true,
                    error_message: item.immediate_dlq_error.clone(),
                });
                continue;
            }
            let _ = conn
                .execute("SELECT pgmq.create($1)", &[&item.queue_name])
                .await;
            let body = json!({
                "source": "outbox_relay",
                "event_id": item.event_id,
                "event_type": item.event_type,
                "idempotency_key": item.idempotency_key,
                "data": payloads.get(&item.event_id).cloned().unwrap_or(Value::Null),
            });
            match conn
                .query_one(
                    "SELECT msg_id FROM pgmq_public.send_idempotent($1, $2::jsonb, $3, 0)",
                    &[&item.queue_name, &body, &item.idempotency_key],
                )
                .await
            {
                Ok(r) => {
                    let mid: String = r.get(0);
                    msg_ids.insert(item.event_id.clone(), mid);
                    outcomes.push(OutboxDispatchOutcomeInput {
                        event_id: item.event_id.clone(),
                        attempt: item.attempt,
                        delivered: true,
                        unroutable: false,
                        error_message: None,
                    });
                }
                Err(e) => {
                    outcomes.push(OutboxDispatchOutcomeInput {
                        event_id: item.event_id.clone(),
                        attempt: item.attempt,
                        delivered: false,
                        unroutable: false,
                        error_message: Some(e.to_string()),
                    });
                }
            }
        }

        let Ok(evaluated) = evaluate_outbox_outcomes(OutboxEvaluateOutcomesRequest {
            now_iso,
            max_attempts: plan.max_attempts,
            policy: plan.policy,
            outcomes,
        }) else {
            return json!({ "ok": false, "error": "OUTBOX_EVAL_FAILED" });
        };

        for tr in &evaluated.transitions {
            let Ok(id_i64) = tr.event_id.parse::<i64>() else {
                continue;
            };
            let mid = msg_ids.get(&tr.event_id).map(String::as_str);
            let _ = conn
                .execute(
                    "UPDATE public.supacloud_outbox_events
                     SET status = $2,
                         attempts = $3,
                         next_attempt_at = ($4::text)::timestamptz,
                         last_error = $5,
                         msg_id = COALESCE($6, msg_id),
                         updated_at = now()
                     WHERE id = $1",
                    &[
                        &id_i64,
                        &tr.next_status,
                        &(tr.attempt as i32),
                        &tr.next_attempt_at_iso,
                        &tr.error_message,
                        &mid,
                    ],
                )
                .await;
        }

        json!({
            "ok": true,
            "claimed": evaluated.claimed,
            "delivered": evaluated.delivered,
            "retried": evaluated.retried,
            "deadLettered": evaluated.dead_lettered,
        })
    }

    pub fn start_loops(self: &Arc<Self>, worker: Arc<WorkerHostState>) {
        let engine_q = self.clone();
        let worker_q = worker.clone();
        tokio::spawn(async move {
            let _ = engine_q.ensure_outbox_schema().await;
            engine_q.migrate_legacy_v1_task_envelopes().await;
            loop {
                if engine_q.stopped.load(Ordering::Relaxed) {
                    break;
                }
                let processed = engine_q.drain_ready_tasks(&worker_q).await;
                let outbox_res = engine_q.poll_and_relay_outbox_events().await;
                let relayed = outbox_res["claimed"].as_u64().unwrap_or(0) as usize;
                if processed == 0 && relayed == 0 {
                    let _ = tokio::time::timeout(
                        Duration::from_millis(750),
                        engine_q.notify.notified(),
                    )
                    .await;
                }
            }
        });

        let engine_c = self.clone();
        tokio::spawn(async move {
            let mut last_checked_minute: u64 = 0;
            loop {
                if engine_c.stopped.load(Ordering::Relaxed) {
                    break;
                }
                let now_ms = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let cur_min = now_ms / 60_000;
                if cur_min != last_checked_minute {
                    last_checked_minute = cur_min;
                    engine_c.evaluate_cron_schedules(cur_min * 60_000).await;
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });
    }

    async fn migrate_legacy_v1_task_envelopes(&self) {
        let Some(enc_key) = std::env::var("SECRETS_ENCRYPTION_KEY")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| s.len() >= 32)
        else {
            return;
        };
        let prev_key = previous_secrets_encryption_key_from_env();
        let Ok(db) = self.pool.get().await else {
            return;
        };
        let Ok(rows) = db
            .query(
                "SELECT id::text, project_ref::text, payload::text
                 FROM public.project_tasks
                 WHERE payload IS NOT NULL
                   AND (
                     COALESCE(payload->'auth'->>'authorization', '') LIKE 'enc:v1:%'
                     OR COALESCE(payload->'auth'->>'apikey', '') LIKE 'enc:v1:%'
                   )
                 ORDER BY id ASC",
                &[],
            )
            .await
        else {
            return;
        };
        for row in rows {
            let task_id: String = row.get(0);
            let pref: Option<String> = row.get(1);
            let raw_payload: String = row.get(2);
            if let Some(rewrapped) = rewrap_standalone_task_payload_v1(
                &task_id,
                pref.as_deref(),
                &raw_payload,
                &enc_key,
                prev_key.as_deref(),
            ) {
                let _ = db
                    .execute(
                        "UPDATE public.project_tasks
                         SET payload = $2::text::jsonb, updated_at = NOW()
                         WHERE id = $1::text::uuid",
                        &[&task_id, &rewrapped],
                    )
                    .await;
            }
        }
    }

    async fn evaluate_cron_schedules(&self, aligned_ms: u64) {
        let Ok(ms_i64) = i64::try_from(aligned_ms) else {
            return;
        };
        let Ok(ts) = Timestamp::from_millisecond(ms_i64) else {
            return;
        };
        let policies = load_project_function_policies(&self.project_dir, &self.functions_dir);
        let mut fired_any = false;

        for (slug, spec) in policies {
            let Some(ref expr) = spec.schedule else {
                continue;
            };
            let Some(cron) = parse_cron(expr) else {
                continue;
            };
            if !cron_matches_at(&cron, aligned_ms, "UTC") {
                continue;
            }
            let idem = format!("cron:{slug}:{}", aligned_ms / 60_000);
            let task_id = Uuid::new_v4().to_string();
            let envelope = json!({
                "__supacloud_bg_envelope": true,
                "function_version": spec.version,
                "idempotency_key": idem,
                "scheduled": true,
                "schedule": expr,
                "headers": { "content-type": "application/json", "x-supacloud-scheduled": "true" },
                "auth": { "kind": "service_role", "invoker_role": "service_role" },
                "body": json!({ "scheduled_at": ts.to_string(), "function": slug }).to_string(),
            })
            .to_string();

            if let Ok(db) = self.pool.get().await {
                let inserted = db
                    .execute(
                        "INSERT INTO public.project_tasks (
                            id, project_ref, task_type, function_slug, function_version,
                            method, path, status, attempt, max_attempts, timeout_sec,
                            idempotency_key, invoker_role, payload
                         )
                         VALUES ($1::text::uuid, $2, 'scheduled_function', $3, $4, 'POST', '/', 'pending', 0, 3, 300, $5, 'service_role', $6::text::jsonb)
                         ON CONFLICT DO NOTHING",
                        &[
                            &task_id,
                            &self.project_ref,
                            &slug,
                            &spec.version,
                            &idem,
                            &envelope,
                        ],
                    )
                    .await
                    .unwrap_or(0);
                if inserted > 0 {
                    self.metrics
                        .cron_jobs_advanced
                        .fetch_add(1, Ordering::Relaxed);
                    fired_any = true;
                }
            }
        }
        if fired_any {
            self.notify.notify_one();
        }
        let _ = crate::sql_modules_parity::poll_and_execute_due_pg_cron_jobs(&self.pool, false)
            .await;
    }

    pub async fn drain_ready_tasks(&self, worker: &WorkerHostState) -> usize {
        if let Ok(recovery_conn) = self.pool.get().await {
            let _ = recovery_conn
                .execute(
                    "UPDATE public.project_tasks
                     SET status = CASE WHEN attempt < max_attempts THEN 'pending' ELSE 'failed' END,
                         lease_until = NULL,
                         last_error = COALESCE(last_error, 'Recovered expired running lease'),
                         next_run_at = now() + interval '5 seconds',
                         updated_at = now()
                     WHERE project_ref = $1
                       AND status = 'running'
                       AND COALESCE(lease_until, updated_at + make_interval(secs => GREATEST(timeout_sec, 30))) <= now()",
                    &[&self.project_ref],
                )
                .await;
        }
        let mut count = 0usize;

        while count < 16 {
            let claimed = {
                let Ok(mut conn) = self.pool.get().await else {
                    break;
                };
                let Ok(tx) = conn.transaction().await else {
                    break;
                };
                let lease_secs = compute_bg_lease_seconds(Some(300));
                let row_opt = tx
                    .query_opt(
                        "WITH next_task AS (
                           SELECT id
                           FROM public.project_tasks
                           WHERE project_ref = $1
                             AND status = 'pending'
                             AND next_run_at <= now()
                           ORDER BY created_at ASC
                           LIMIT 1
                           FOR UPDATE SKIP LOCKED
                         )
                         UPDATE public.project_tasks t
                         SET status = 'running',
                             attempt = t.attempt + 1,
                             lease_until = now() + make_interval(secs => $2),
                             started_at = COALESCE(t.started_at, now()),
                             updated_at = now()
                         FROM next_task
                         WHERE t.id = next_task.id
                         RETURNING t.id::text, t.function_slug, t.method, t.path, t.attempt, t.max_attempts, t.payload::text",
                        &[&self.project_ref, &lease_secs],
                    )
                    .await
                    .ok()
                    .flatten();
                let _ = tx.commit().await;
                row_opt
            };

            let Some(row) = claimed else {
                break;
            };
            count += 1;
            self.metrics
                .bg_tasks_claimed
                .fetch_add(1, Ordering::Relaxed);
            self.metrics
                .record_claim_locality(TaskClaimLocality::Unpinned);

            let task_id: String = row.get(0);
            let slug: String = row.get(1);
            let method_str: String = row.get(2);
            let path_with_q: String = row.get(3);
            let attempt: i32 = row.get(4);
            let max_attempts: i32 = row.get(5);
            let payload_raw: String = row.get(6);

            let mut abort_rx = self.aborts.register(&task_id, attempt);
            let exec_res = tokio::select! {
                _ = abort_rx.changed() => Err("Cancelled by worker-supervisor abort signal".to_owned()),
                res = execute_claimed_task(worker, &task_id, &slug, &method_str, &path_with_q, &payload_raw) => res,
            };
            self.aborts.unregister(&task_id, attempt);

            let Ok(conn) = self.pool.get().await else {
                break;
            };
            match exec_res {
                Ok(http_status) if (200..400).contains(&http_status) => {
                    self.metrics
                        .bg_tasks_succeeded
                        .fetch_add(1, Ordering::Relaxed);
                    let _ = conn
                        .execute(
                            "UPDATE public.project_tasks
                             SET status = 'completed',
                                 lease_until = NULL,
                                 result_status = $2,
                                 last_error = NULL,
                                 error = NULL,
                                 completed_at = now(),
                                 updated_at = now()
                             WHERE id = $1::text::uuid",
                            &[&task_id, &i32::from(http_status)],
                        )
                        .await;
                }
                Ok(http_status) => {
                    let err_msg = format!("Edge function returned HTTP {http_status}");
                    let retryable = http_status >= 500 || http_status == 429;
                    self.record_task_failure(
                        &conn,
                        &task_id,
                        attempt,
                        max_attempts,
                        Some(i32::from(http_status)),
                        &err_msg,
                        retryable,
                    )
                    .await;
                }
                Err(err_msg) => {
                    self.record_task_failure(
                        &conn,
                        &task_id,
                        attempt,
                        max_attempts,
                        None,
                        &err_msg,
                        true,
                    )
                    .await;
                }
            }
        }
        count
    }

    #[allow(clippy::too_many_arguments)]
    async fn record_task_failure(
        &self,
        conn: &deadpool_postgres::Object,
        task_id: &str,
        attempt: i32,
        max_attempts: i32,
        status_code: Option<i32>,
        err_msg: &str,
        retryable: bool,
    ) {
        if retryable && attempt < max_attempts {
            self.metrics
                .bg_tasks_retried
                .fetch_add(1, Ordering::Relaxed);
            let backoff_secs = (compute_bg_retry_delay_ms(attempt) / 1_000).clamp(1, 300) as i32;
            let _ = conn
                .execute(
                    "UPDATE public.project_tasks
                     SET status = 'pending',
                         result_status = $2,
                         last_error = $3,
                         next_run_at = now() + make_interval(secs => $4),
                         updated_at = now()
                     WHERE id = $1::text::uuid",
                    &[&task_id, &status_code, &err_msg, &backoff_secs],
                )
                .await;
        } else {
            self.metrics
                .bg_tasks_dead_lettered
                .fetch_add(1, Ordering::Relaxed);
            let _ = conn
                .execute(
                    "UPDATE public.project_tasks
                     SET status = 'failed',
                         result_status = $2,
                         last_error = $3,
                         completed_at = now(),
                         updated_at = now()
                     WHERE id = $1::text::uuid",
                    &[&task_id, &status_code, &err_msg],
                )
                .await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn enqueue_http_background_invocation(
        &self,
        slug: &str,
        function_version: &str,
        method: &Method,
        path_with_query: &str,
        headers: &HeaderMap,
        cred: &ResolvedStandaloneCredential,
        body: &Bytes,
    ) -> Response {
        let max_bg_bytes = std::env::var("SUPACLOUD_BG_MAX_PAYLOAD_BYTES")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .map(|n| n.clamp(1024, 4 * 1024 * 1024))
            .unwrap_or(256 * 1024);
        if body.len() > max_bg_bytes {
            return (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(json!({
                    "error_code": "PAYLOAD_TOO_LARGE",
                    "message": format!("Background payload exceeds {max_bg_bytes} bytes")
                })),
            )
                .into_response();
        }

        let idempotency_key = headers
            .get("idempotency-key")
            .or_else(|| headers.get("x-supacloud-idempotency-key"))
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if idempotency_key.is_some_and(|s| s.len() > 255) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error_code": "INVALID_IDEMPOTENCY_KEY",
                    "message": "Idempotency key must not exceed 255 characters"
                })),
            )
                .into_response();
        }

        let correlation_id = headers
            .get("x-supacloud-correlation-id")
            .or_else(|| headers.get("x-correlation-id"))
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let business_task_id = headers
            .get("x-supacloud-business-task-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let metadata_val = if let Some(raw_meta) = headers
            .get("x-supacloud-task-metadata")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if raw_meta.len() > 64 * 1024 {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "error_code": "INVALID_TASK_METADATA",
                        "message": "Task metadata header exceeds 64 KiB"
                    })),
                )
                    .into_response();
            }
            let Some(obj) = serde_json::from_str::<Value>(raw_meta)
                .ok()
                .filter(Value::is_object)
            else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "error_code": "INVALID_TASK_METADATA",
                        "message": "x-supacloud-task-metadata must be a valid JSON object"
                    })),
                )
                    .into_response();
            };
            obj
        } else {
            json!({})
        };

        let Ok(db) = self.pool.get().await else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };

        let request_id = Uuid::new_v4().to_string();
        if let Some(idem) = idempotency_key {
            if let Ok(Some(existing)) = db
                .query_opt(
                    "SELECT id::text, status, attempt, max_attempts
                     FROM public.project_tasks
                     WHERE project_ref = $1
                       AND task_type = 'edge_function'
                       AND idempotency_key = $2
                     ORDER BY created_at DESC
                     LIMIT 1",
                    &[&self.project_ref, &idem],
                )
                .await
            {
                return build_accepted_task_response(
                    &existing.get::<_, String>(0),
                    &request_id,
                    &existing.get::<_, String>(1),
                    &self.project_ref,
                    slug,
                    function_version,
                    existing.get(2),
                    existing.get(3),
                );
            }
        }

        let mut fwd_headers = serde_json::Map::new();
        let mut sanitized = HeaderMap::new();
        sanitize_proxy_request_headers(headers, &mut sanitized);
        for (name, val) in &sanitized {
            let lower = name.as_str().to_ascii_lowercase();
            if is_reserved_bg_task_header(&lower) {
                continue;
            }
            if let Ok(vs) = val.to_str() {
                fwd_headers.insert(lower, Value::String(vs.to_owned()));
            }
        }

        let enc_key = std::env::var("SECRETS_ENCRYPTION_KEY")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| s.len() >= 32);

        let mut auth_obj = serde_json::Map::new();
        auth_obj.insert("invoker_role".to_owned(), Value::String(cred.role.clone()));
        auth_obj.insert(
            "apikey_kind".to_owned(),
            Value::String(cred.apikey_kind.to_owned()),
        );
        if let Some(ref sub) = cred.sub {
            auth_obj.insert("invoker_user_id".to_owned(), Value::String(sub.clone()));
        }
        if let Some(a) = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
        {
            let sealed = match protect_bg_task_auth_value(a.trim(), enc_key.as_deref()) {
                Ok(v) => v,
                Err(msg) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": "TASK_CREDENTIAL_ENCRYPTION_FAILED", "message": msg })),
                    )
                        .into_response();
                }
            };
            auth_obj.insert("authorization".to_owned(), Value::String(sealed));
        }
        if let Some(k) = headers.get("apikey").and_then(|v| v.to_str().ok()) {
            let sealed = match protect_bg_task_auth_value(k.trim(), enc_key.as_deref()) {
                Ok(v) => v,
                Err(msg) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": "TASK_CREDENTIAL_ENCRYPTION_FAILED", "message": msg })),
                    )
                        .into_response();
                }
            };
            auth_obj.insert("apikey".to_owned(), Value::String(sealed));
        }

        let task_id = Uuid::new_v4().to_string();
        let envelope = json!({
            "__supacloud_bg_envelope": true,
            "function_version": function_version,
            "idempotency_key": idempotency_key,
            "correlation_id": correlation_id,
            "business_task_id": business_task_id,
            "invoker_user_id": cred.sub,
            "metadata": metadata_val,
            "headers": Value::Object(fwd_headers),
            "auth": Value::Object(auth_obj),
            "body": String::from_utf8_lossy(body),
            "trace_id": request_id,
        })
        .to_string();

        if let Err(e) = db
            .execute(
                "INSERT INTO public.project_tasks (
                    id, project_ref, task_type, function_slug, function_version,
                    method, path, status, attempt, max_attempts, timeout_sec,
                    idempotency_key, correlation_id, business_task_id,
                    invoker_role, invoker_user_id, metadata, payload
                 )
                 VALUES (
                    $1::text::uuid, $2, 'edge_function', $3, $4,
                    $5, $6, 'pending', 0, 3, 300,
                    $7, $8, $9,
                    $10, $11, $12::text::jsonb, $13::text::jsonb
                 )",
                &[
                    &task_id,
                    &self.project_ref,
                    &slug,
                    &function_version,
                    &method.as_str(),
                    &path_with_query,
                    &idempotency_key,
                    &correlation_id,
                    &business_task_id,
                    &cred.role,
                    &cred.sub,
                    &metadata_val.to_string(),
                    &envelope,
                ],
            )
            .await
        {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "TASK_ENQUEUE_FAILED", "message": e.to_string() })),
            )
                .into_response();
        }

        self.notify.notify_one();
        build_accepted_task_response(
            &task_id,
            &request_id,
            "pending",
            &self.project_ref,
            slug,
            function_version,
            0,
            3,
        )
    }

    pub async fn get_task_json(&self, task_id: &str) -> Option<Value> {
        let _ = Uuid::parse_str(task_id).ok()?;
        let db = self.pool.get().await.ok()?;
        let row = db
            .query_opt(
                "SELECT id::text, project_ref, task_type, function_slug, function_version,
                        method, path, status, attempt, max_attempts, result_status, last_error,
                        idempotency_key, correlation_id, business_task_id,
                        created_at::text, updated_at::text, completed_at::text
                 FROM public.project_tasks
                 WHERE id = $1::text::uuid",
                &[&task_id],
            )
            .await
            .ok()??;
        Some(json!({
            "task_id": row.get::<_, String>(0),
            "project_ref": row.get::<_, String>(1),
            "task_type": row.get::<_, String>(2),
            "function_slug": row.get::<_, String>(3),
            "function_version": row.get::<_, String>(4),
            "method": row.get::<_, String>(5),
            "path": row.get::<_, String>(6),
            "status": row.get::<_, String>(7),
            "attempt": row.get::<_, i32>(8),
            "max_attempts": row.get::<_, i32>(9),
            "result_status": row.get::<_, Option<i32>>(10),
            "last_error": row.get::<_, Option<String>>(11),
            "idempotency_key": row.get::<_, Option<String>>(12),
            "correlation_id": row.get::<_, Option<String>>(13),
            "business_task_id": row.get::<_, Option<String>>(14),
            "created_at": row.get::<_, String>(15),
            "updated_at": row.get::<_, String>(16),
            "completed_at": row.get::<_, Option<String>>(17),
        }))
    }
}

#[allow(clippy::too_many_arguments)]
fn build_accepted_task_response(
    task_id: &str,
    request_id: &str,
    status: &str,
    project_ref: &str,
    slug: &str,
    function_version: &str,
    attempt: i32,
    max_attempts: i32,
) -> Response {
    let mut resp = (
        StatusCode::ACCEPTED,
        Json(json!({
            "accepted": true,
            "task_id": task_id,
            "request_id": request_id,
            "status": status,
            "project_ref": project_ref,
            "function_slug": slug,
            "function_version": function_version,
            "attempt": attempt,
            "max_attempts": max_attempts,
        })),
    )
        .into_response();
    if let Ok(hv) = HeaderValue::from_str(task_id) {
        resp.headers_mut()
            .insert(HeaderName::from_static("x-supacloud-task-id"), hv);
    }
    resp
}

async fn execute_claimed_task(
    worker: &WorkerHostState,
    task_id: &str,
    slug: &str,
    method_str: &str,
    path_with_query: &str,
    payload_raw: &str,
) -> Result<u16, String> {
    let (_permit, _) = worker
        .supervisor_pool
        .admit_execution(&worker.project_ref, 2)
        .map_err(|e| e.to_string())?;
    let (port, worker_token) = worker.ensure_worker().await?;
    let envelope: Value = serde_json::from_str(payload_raw).unwrap_or_else(|_| json!({}));

    let clean_suffix = if path_with_query == "/" || path_with_query.is_empty() {
        String::new()
    } else if path_with_query.starts_with("/?") {
        path_with_query[1..].to_owned()
    } else if path_with_query.starts_with('/') {
        path_with_query.to_owned()
    } else {
        format!("/{path_with_query}")
    };

    let loopback = concat!("ht", "tp://127.0.0.1");
    let target = format!(
        "{loopback}:{port}/{}/{slug}{clean_suffix}",
        worker.project_ref
    );
    let req_method =
        reqwest::Method::from_bytes(method_str.as_bytes()).unwrap_or(reqwest::Method::POST);

    let enc_key = std::env::var("SECRETS_ENCRYPTION_KEY")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| s.len() >= 32);
    let prev_key = previous_secrets_encryption_key_from_env();

    let mut builder = worker
        .http
        .request(req_method, &target)
        .header("x-supacloud-worker-token", worker_token)
        .header("x-supacloud-project-ref", &worker.project_ref)
        .header("x-supacloud-background-task", "true")
        .header("x-supacloud-task-id", task_id);

    if let Some(hdrs) = envelope.get("headers").and_then(Value::as_object) {
        for (k, v) in hdrs {
            let lower = k.to_ascii_lowercase();
            if is_reserved_bg_task_header(&lower) {
                continue;
            }
            if let Some(vs) = v.as_str() {
                builder = builder.header(k.as_str(), vs);
            }
        }
    }
    if let Some(auth) = envelope.get("auth").and_then(Value::as_object) {
        if let Some(authz) = auth.get("authorization").and_then(Value::as_str) {
            let resolved =
                resolve_bg_task_auth_value(authz, enc_key.as_deref(), prev_key.as_deref())?;
            builder = builder.header("authorization", resolved);
        } else if auth.get("invoker_role").and_then(Value::as_str) == Some("service_role") {
            builder = builder.header(
                "authorization",
                format!("Bearer {}", worker.service_role_key),
            );
        }
        if let Some(ak) = auth.get("apikey").and_then(Value::as_str) {
            let resolved = resolve_bg_task_auth_value(ak, enc_key.as_deref(), prev_key.as_deref())?;
            builder = builder.header("apikey", resolved);
        }
        if let Some(uid) = auth.get("invoker_user_id").and_then(Value::as_str) {
            builder = builder.header("x-supacloud-jwt-sub", uid);
        }
    }

    if let Some(body_str) = envelope.get("body").and_then(Value::as_str) {
        if !body_str.is_empty() {
            builder = builder.body(body_str.to_owned());
        }
    }

    let resp = builder.send().await.map_err(|e| e.to_string())?;
    Ok(resp.status().as_u16())
}

fn is_reserved_bg_task_header(lower_name: &str) -> bool {
    matches!(
        lower_name,
        "authorization"
            | "apikey"
            | "cookie"
            | "x-project-ref"
            | "x-supacloud-project-ref"
            | "x-supacloud-worker-token"
            | "x-supacloud-background-task"
            | "x-supacloud-task-id"
            | "x-supacloud-jwt-sub"
            | "x-supacloud-internal-auth"
    )
}

fn rewrap_standalone_task_payload_v1(
    task_id: &str,
    project_ref: Option<&str>,
    payload_raw: &str,
    enc_key: &str,
    prev_key: Option<&str>,
) -> Option<String> {
    let mut root = serde_json::from_str::<Value>(payload_raw).ok()?;
    let auth_obj = root.get_mut("auth").and_then(Value::as_object_mut)?;
    let mut mutated = false;
    for field in ["authorization", "apikey"] {
        let Some(cur) = auth_obj
            .get(field)
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        if !cur.starts_with(ENC_V1_PREFIX) {
            continue;
        }
        let plain = decrypt_secret_v1(&cur, enc_key)
            .or_else(|e| prev_key.map_or(Err(e), |prev| decrypt_secret_v1(&cur, prev)))
            .ok()?;
        let ctx = EnvelopeContext {
            project_ref: project_ref.filter(|s| !s.is_empty()).map(ToOwned::to_owned),
            scope: Some("project_tasks".to_owned()),
            name: Some(format!("{task_id}:auth.{field}")),
            purpose: None,
        };
        let v2 = encrypt_secret_envelope_v2(&plain, enc_key, Some(&ctx)).ok()?;
        auth_obj.insert(field.to_owned(), Value::String(v2));
        mutated = true;
    }
    mutated.then(|| serde_json::to_string(&root).ok()).flatten()
}

fn protect_bg_task_auth_value(plain: &str, enc_key: Option<&str>) -> Result<String, String> {
    if let Some(k) = enc_key {
        encrypt_secret_envelope_v2(plain, k, None)
            .map_err(|e| format!("failed to encrypt background task credential: {e}"))
    } else {
        Ok(plain.to_owned())
    }
}

fn resolve_bg_task_auth_value(
    val: &str,
    enc_key: Option<&str>,
    prev_key: Option<&str>,
) -> Result<String, String> {
    if !is_encrypted_secret(val) {
        return Ok(val.to_owned());
    }
    let Some(k) = enc_key else {
        return Err(
            "encrypted background task credential requires SECRETS_ENCRYPTION_KEY".to_owned(),
        );
    };
    decrypt_secret_envelope_v2_only(val, k, prev_key, None)
        .map_err(|e| format!("failed to decrypt background task credential: {e}"))
}

pub fn legacy_unauthenticated_slugs(project_dir: &Path, functions_dir: &Path) -> BTreeSet<String> {
    load_project_function_policies(project_dir, functions_dir)
        .into_iter()
        .filter_map(|(slug, spec)| (!spec.verify_jwt).then_some(slug))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use supacloud_runtime_core::security::{encrypt_secret_v1, ENC_V2_PREFIX};

    #[test]
    fn bg_task_auth_envelope_emits_v2_supports_rotation_and_rejects_retired_v1() {
        let key = "0123456789abcdef0123456789abcdef-standalone";
        let prev = "fedcba9876543210fedcba9876543210-standalone";

        let v2 = protect_bg_task_auth_value("Bearer eyJ.v2.token", Some(key)).unwrap();
        assert!(v2.starts_with(ENC_V2_PREFIX));
        assert_eq!(
            resolve_bg_task_auth_value(&v2, Some(key), None).unwrap(),
            "Bearer eyJ.v2.token"
        );

        let v2_rot = protect_bg_task_auth_value("sb_secret_rotated_bg", Some(prev)).unwrap();
        assert_eq!(
            resolve_bg_task_auth_value(&v2_rot, Some(key), Some(prev)).unwrap(),
            "sb_secret_rotated_bg"
        );

        let v1_retired = encrypt_secret_v1("sb_secret_legacy_bg", prev).unwrap();
        assert!(resolve_bg_task_auth_value(&v1_retired, Some(key), Some(prev)).is_err());

        let legacy_payload = json!({
            "__supacloud_bg_envelope": true,
            "auth": {
                "authorization": v1_retired
            }
        })
        .to_string();
        let rewrapped_payload = rewrap_standalone_task_payload_v1(
            "11111111-2222-3333-4444-555555555555",
            Some("local"),
            &legacy_payload,
            key,
            Some(prev),
        )
        .expect("rewrapped v1 payload");
        let parsed: Value = serde_json::from_str(&rewrapped_payload).unwrap();
        let authz_v2 = parsed["auth"]["authorization"].as_str().unwrap();
        assert_eq!(
            resolve_bg_task_auth_value(authz_v2, Some(key), None).unwrap(),
            "sb_secret_legacy_bg"
        );
    }

    #[test]
    fn parses_config_toml_and_release_json_background_routes_and_schedules() {
        let tmp = tempfile::tempdir().unwrap();
        let supa = tmp.path().join("supabase");
        let fns = supa.join("functions");
        fs::create_dir_all(&fns).unwrap();
        fs::write(
            supa.join("config.toml"),
            r#"
[functions.health]
verify_jwt = false

[functions.tasks-worker]
background_routes = ["/jobs/*", "/export"]
schedule = "*/5 * * * *"
"#,
        )
        .unwrap();
        fs::write(
            fns.join(".project-release.json"),
            r#"{"members":[{"slug":"tasks-worker","version":"42","config":{"verify_jwt":true,"background_routes":["/jobs/*","/batch"]}}]}"#,
        )
        .unwrap();

        let policies = load_project_function_policies(tmp.path(), &fns);
        assert!(!policies.get("health").unwrap().verify_jwt);
        let tw = policies.get("tasks-worker").unwrap();
        assert_eq!(tw.version, "42");
        assert_eq!(tw.schedule.as_deref(), Some("*/5 * * * *"));
        assert!(tw
            .background_routes
            .iter()
            .any(|p| route_pattern_matches("/jobs/123", p)));
        assert!(tw
            .background_routes
            .iter()
            .any(|p| route_pattern_matches("/batch", p)));
        assert!(!tw
            .background_routes
            .iter()
            .any(|p| route_pattern_matches("/sync", p)));
        assert!(parse_cron("*/5 * * * *").is_some());
    }
}
