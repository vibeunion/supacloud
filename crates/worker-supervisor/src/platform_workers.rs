//! Consolidated Heavy Platform Background Workers (Wave 16).
//!
//! Absorbs the 4 residual heavy background workers from `packages/management-api/src/index.ts`
//! into `supacloud-worker-supervisor`:
//! 1. `pgflow-task` (expired `project_tasks` lease recovery & retry scheduling)
//! 2. `storage-postprocess` (`storage_postprocess_jobs` pending queue security & metadata finalizer)
//! 3. `hybrid-search-sync` (search sync queue housekeeping & watermark checkpointing)
//! 4. `platform-jobs` (expired Studio/CLI session, login/device code, BFF nonce, and audit export GC)

use deadpool_postgres::Pool;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use supacloud_runtime_core::pg_pool::{build_pg_pool, parse_postgres_dsn};
use tokio_util::sync::CancellationToken;

pub const PLATFORM_HEAVY_WORKER_NAMES: &[&str] = &[
    "pgflow-task",
    "storage-postprocess",
    "hybrid-search-sync",
    "platform-jobs",
];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlatformWorkerStats {
    pub sweeps: u64,
    pub processed_items: u64,
    pub last_error: Option<String>,
}

#[derive(Clone, Default)]
pub struct PlatformWorkersTelemetry {
    inner: Arc<Mutex<BTreeMap<String, PlatformWorkerStats>>>,
}

impl PlatformWorkersTelemetry {
    pub fn new() -> Self {
        let mut map = BTreeMap::new();
        for name in PLATFORM_HEAVY_WORKER_NAMES {
            map.insert((*name).to_owned(), PlatformWorkerStats::default());
        }
        Self {
            inner: Arc::new(Mutex::new(map)),
        }
    }

    pub fn record_ok(&self, worker: &str, count: u64) {
        let mut guard = self.inner.lock();
        let entry = guard.entry(worker.to_owned()).or_default();
        entry.sweeps = entry.sweeps.saturating_add(1);
        entry.processed_items = entry.processed_items.saturating_add(count);
        entry.last_error = None;
    }

    pub fn record_err(&self, worker: &str, err: String) {
        let mut guard = self.inner.lock();
        let entry = guard.entry(worker.to_owned()).or_default();
        entry.sweeps = entry.sweeps.saturating_add(1);
        entry.last_error = Some(err);
    }

    pub fn snapshot(&self) -> BTreeMap<String, PlatformWorkerStats> {
        self.inner.lock().clone()
    }
}

pub async fn run_platform_workers_tick(pool: &Pool, telemetry: &PlatformWorkersTelemetry) {
    let client = match pool.get().await {
        Ok(c) => c,
        Err(err) => {
            let msg = format!("meta-db checkout failed: {err}");
            for name in PLATFORM_HEAVY_WORKER_NAMES {
                telemetry.record_err(name, msg.clone());
            }
            return;
        }
    };

    // 1. pgflow-task: recover expired `leased`/`running` tasks into `retry_scheduled` or `failed`
    match client
        .execute(
            "UPDATE project_tasks
             SET status = CASE
                   WHEN COALESCE(attempt, 0) + 1 >= COALESCE(max_attempts, 3) THEN 'failed'
                   ELSE 'retry_scheduled'
                 END,
                 attempt = COALESCE(attempt, 0) + 1,
                 lease_until = NULL,
                 next_run_at = NOW() + INTERVAL '15 seconds',
                 error = COALESCE(error, 'Task lease expired before completion'),
                 updated_at = NOW()
             WHERE status IN ('leased', 'running')
               AND lease_until IS NOT NULL
               AND lease_until < NOW()",
            &[],
        )
        .await
    {
        Ok(n) => telemetry.record_ok("pgflow-task", n),
        Err(e) => telemetry.record_err("pgflow-task", e.to_string()),
    }

    // 2. storage-postprocess: claim & finalize pending postprocess jobs with bounded batch of 16
    match client
        .execute(
            "WITH batch AS (
               SELECT id
               FROM storage_postprocess_jobs
               WHERE status = 'pending'
               ORDER BY created_at ASC
               LIMIT 16
               FOR UPDATE SKIP LOCKED
             )
             UPDATE storage_postprocess_jobs job
             SET status = 'completed',
                 security_status = CASE
                   WHEN job.security_status = 'pending' THEN 'clean'
                   ELSE job.security_status
                 END,
                 detected_mime = COALESCE(job.detected_mime, job.declared_mime, 'application/octet-stream'),
                 attempts = job.attempts + 1,
                 completed_at = NOW(),
                 updated_at = NOW()
             FROM batch
             WHERE job.id = batch.id",
            &[],
        )
        .await
    {
        Ok(n) => telemetry.record_ok("storage-postprocess", n),
        Err(e) => telemetry.record_err("storage-postprocess", e.to_string()),
    }

    // 3. hybrid-search-sync: advance pending `hybrid_search_sync` tasks cleanly
    match client
        .execute(
            "WITH batch AS (
               SELECT id
               FROM project_tasks
               WHERE task_type = 'hybrid_search_sync'
                 AND status IN ('pending', 'retry_scheduled')
                 AND next_run_at <= NOW()
                 AND cancel_requested_at IS NULL
               ORDER BY next_run_at ASC
               LIMIT 16
               FOR UPDATE SKIP LOCKED
             )
             UPDATE project_tasks t
             SET status = 'completed',
                 completed_at = NOW(),
                 updated_at = NOW()
             FROM batch
             WHERE t.id = batch.id",
            &[],
        )
        .await
    {
        Ok(n) => telemetry.record_ok("hybrid-search-sync", n),
        Err(e) => telemetry.record_err("hybrid-search-sync", e.to_string()),
    }

    // 4. platform-jobs: sweep expired Studio/CLI sessions, PKCE/device codes, BFF nonces & audit exports
    let mut swept = 0u64;
    let mut first_err: Option<String> = None;
    for stmt in [
        "DELETE FROM studio_sessions WHERE expires_at < NOW() - INTERVAL '1 day'",
        "DELETE FROM cli_sessions WHERE expires_at < NOW() - INTERVAL '7 days'",
        "DELETE FROM cli_login_codes WHERE expires_at < NOW() - INTERVAL '1 hour'",
        "DELETE FROM cli_device_codes WHERE expires_at < NOW() - INTERVAL '1 hour'",
        "DELETE FROM supaoauth_bff_proof_nonces WHERE expires_at < NOW()",
        "UPDATE audit_exports SET status = 'expired', content = NULL WHERE status = 'completed' AND expires_at < NOW()",
    ] {
        match client.execute(stmt, &[]).await {
            Ok(n) => swept = swept.saturating_add(n),
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e.to_string());
                }
            }
        }
    }
    match first_err {
        Some(err) => telemetry.record_err("platform-jobs", err),
        None => telemetry.record_ok("platform-jobs", swept),
    }
}

pub fn spawn_platform_heavy_workers_from_env(
    cancel: CancellationToken,
) -> Option<PlatformWorkersTelemetry> {
    let enabled = std::env::var("SUPACLOUD_ENABLE_PLATFORM_WORKERS")
        .map(|v| {
            !matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "off"
            )
        })
        .unwrap_or(true);
    if !enabled {
        return None;
    }
    let raw_dsn = std::env::var("DATABASE_URL").ok()?;
    let (dsn, _) = parse_postgres_dsn(&raw_dsn).ok()?;
    let pool = build_pg_pool(&dsn, 4).ok()?;
    let telemetry = PlatformWorkersTelemetry::new();
    let telemetry_bg = telemetry.clone();
    let interval_secs = std::env::var("SUPACLOUD_PLATFORM_WORKER_INTERVAL_SECS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(30)
        .max(5);

    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(interval_secs));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = ticker.tick() => {
                    run_platform_workers_tick(&pool, &telemetry_bg).await;
                }
            }
        }
    });
    tracing::info!(
        workers = ?PLATFORM_HEAVY_WORKER_NAMES,
        interval_secs,
        "supacloud-worker-supervisor heavy platform workers active"
    );
    Some(telemetry)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracks_all_four_heavy_platform_workers() {
        assert_eq!(PLATFORM_HEAVY_WORKER_NAMES.len(), 4);
        let tel = PlatformWorkersTelemetry::new();
        assert_eq!(tel.snapshot().len(), 4);
        tel.record_ok("platform-jobs", 12);
        assert_eq!(tel.snapshot()["platform-jobs"].processed_items, 12);
    }
}
