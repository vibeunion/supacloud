//! Configurable retention sweeper for tenant `realtime.crdt_snapshots` tables,
//! matching `packages/supacloud-lite`'s `RetentionService` (`crdtSnapshotDays`)
//! contract while coordinating with live `CrdtRoomHub` subscriber leases.
//!
//! Contract parity with `supacloud-lite`:
//! - `crdt_snapshot_days` defaults to `0.0` (`0` = keep forever / sweep disabled).
//! - `sweep_interval` defaults to `3600s` (1 hour).
//! - When `crdt_snapshot_days > 0.0`, sweeps once at boot and then every
//!   `sweep_interval`, deleting rows in `realtime.crdt_snapshots` where
//!   `updated_at < now - crdt_snapshot_days * 86_400s` while preserving any
//!   room currently active or dirty in `CrdtRoomHub`.
//! - Singleflight sweep serialization ensures boot, periodic, and manual HTTP
//!   sweeps never race, and `CrdtRetentionHandle::shutdown()` drains any
//!   in-flight sweep before process exit.

use crate::crdt::CrdtRoomHub;
use crate::crdt_store::PostgresCrdtSnapshotStore;
use crate::server::AppState;
use crate::tenant::TenantRegistry;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::env;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

const SECONDS_PER_DAY: f64 = 86_400.0;
const DEFAULT_RETENTION_INTERVAL_SECS: u64 = 3_600;
const MIN_RETENTION_INTERVAL: Duration = Duration::from_millis(10);

fn first_env_var(keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Ok(raw) = env::var(key) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

/// Retention configuration for `realtime.crdt_snapshots`, aligned with
/// `supacloud-lite`'s `RetentionConfig` (`crdtSnapshotDays`, `intervalMs`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CrdtRetentionConfig {
    /// Delete inactive `realtime.crdt_snapshots` older than this many days.
    /// `0.0` (default) disables automatic deletion ("keep forever").
    pub crdt_snapshot_days: f64,
    /// Interval between background retention sweeps (default: 1 hour).
    pub sweep_interval: Duration,
}

impl Default for CrdtRetentionConfig {
    fn default() -> Self {
        Self {
            crdt_snapshot_days: 0.0,
            sweep_interval: Duration::from_secs(DEFAULT_RETENTION_INTERVAL_SECS),
        }
    }
}

impl CrdtRetentionConfig {
    /// Load retention configuration from environment variables:
    /// - `REALTIME_CRDT_SNAPSHOT_DAYS` (aliases: `REALTIME_CRDT_SNAPSHOT_RETENTION_DAYS`,
    ///   `SUPACLOUD_CRDT_SNAPSHOT_DAYS`): days threshold (`0` = keep forever).
    /// - `REALTIME_CRDT_RETENTION_INTERVAL_MS` or `REALTIME_CRDT_RETENTION_INTERVAL_SECS`:
    ///   background sweep cadence (default `3600s`).
    pub fn from_env() -> Self {
        let mut cfg = Self::default();
        if let Some(raw_days) = first_env_var(&[
            "REALTIME_CRDT_SNAPSHOT_DAYS",
            "REALTIME_CRDT_SNAPSHOT_RETENTION_DAYS",
            "SUPACLOUD_CRDT_SNAPSHOT_DAYS",
        ]) {
            if let Ok(parsed) = raw_days.parse::<f64>() {
                cfg.crdt_snapshot_days = Self::sanitize_days(parsed);
            }
        }

        if let Some(raw_ms) = first_env_var(&[
            "REALTIME_CRDT_RETENTION_INTERVAL_MS",
            "SUPACLOUD_CRDT_RETENTION_INTERVAL_MS",
        ]) {
            if let Ok(ms) = raw_ms.parse::<u64>() {
                if ms > 0 {
                    cfg.sweep_interval = Duration::from_millis(ms).max(MIN_RETENTION_INTERVAL);
                }
            }
        } else if let Some(raw_secs) = first_env_var(&[
            "REALTIME_CRDT_RETENTION_INTERVAL_SECS",
            "SUPACLOUD_CRDT_RETENTION_INTERVAL_SECS",
        ]) {
            if let Ok(secs) = raw_secs.parse::<u64>() {
                if secs > 0 {
                    cfg.sweep_interval = Duration::from_secs(secs).max(MIN_RETENTION_INTERVAL);
                }
            }
        }
        cfg
    }

    pub fn sanitize_days(days: f64) -> f64 {
        if days.is_finite() && days > 0.0 {
            days
        } else {
            0.0
        }
    }

    pub fn max_age_for_days(days: f64) -> Option<Duration> {
        let clean = Self::sanitize_days(days);
        if clean <= 0.0 {
            return None;
        }
        Duration::try_from_secs_f64(clean * SECONDS_PER_DAY)
            .ok()
            .filter(|d| !d.is_zero())
    }

    pub fn is_enabled(&self) -> bool {
        Self::max_age_for_days(self.crdt_snapshot_days).is_some()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CrdtTenantSweepReport {
    pub tenant_id: String,
    pub enabled: bool,
    pub crdt_snapshot_days: f64,
    pub swept_snapshots: usize,
    pub swept_topics: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CrdtSweepReport {
    pub enabled: bool,
    pub crdt_snapshot_days: f64,
    pub tenants_scanned: usize,
    pub swept_snapshots: usize,
    pub swept_topics_by_tenant: BTreeMap<String, Vec<String>>,
}

/// Lifecycle handle for the background `realtime.crdt_snapshots` retention worker.
pub struct CrdtRetentionHandle {
    hub: Arc<CrdtRoomHub>,
    stopped: Arc<AtomicBool>,
    stop_notify: Arc<Notify>,
    task: Option<JoinHandle<()>>,
}

impl CrdtRetentionHandle {
    /// Stop future periodic sweeps and wait for any in-flight retention pass to
    /// settle (matching `supacloud-lite` `RetentionService.stop()`).
    pub async fn shutdown(mut self) {
        self.stopped.store(true, Ordering::Release);
        self.stop_notify.notify_waiters();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
        // Acquire and release the hub's singleflight sweep lock so any manual
        // HTTP sweep in progress also finishes before final shutdown drain.
        let _drain_guard = self.hub.acquire_sweep_lock().await;
    }
}

fn system_time_to_epoch_ms(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

impl CrdtRoomHub {
    /// Run a single retention pass on `tenant_id` using the hub's configured
    /// `crdt_snapshot_days` and the current wall clock.
    pub async fn sweep_expired_for_tenant(
        &self,
        tenant_id: &str,
    ) -> Result<CrdtTenantSweepReport, String> {
        self.sweep_expired_for_tenant_with_days(tenant_id, None, SystemTime::now())
            .await
    }

    /// Run a single retention pass on `tenant_id` with an optional `days_override`
    /// and explicit `now` reference clock (deterministic in tests).
    pub async fn sweep_expired_for_tenant_with_days(
        &self,
        tenant_id: &str,
        days_override: Option<f64>,
        now: SystemTime,
    ) -> Result<CrdtTenantSweepReport, String> {
        let _guard = self.acquire_sweep_lock().await;
        self.sweep_tenant_locked(tenant_id, days_override, now)
            .await
    }

    async fn sweep_tenant_locked(
        &self,
        tenant_id: &str,
        days_override: Option<f64>,
        now: SystemTime,
    ) -> Result<CrdtTenantSweepReport, String> {
        let effective_days = CrdtRetentionConfig::sanitize_days(
            days_override.unwrap_or(self.retention_config().crdt_snapshot_days),
        );
        let Some(max_age) = CrdtRetentionConfig::max_age_for_days(effective_days) else {
            return Ok(CrdtTenantSweepReport {
                tenant_id: tenant_id.to_owned(),
                enabled: false,
                crdt_snapshot_days: 0.0,
                swept_snapshots: 0,
                swept_topics: Vec::new(),
            });
        };
        let Some(store) = self.store() else {
            return Ok(CrdtTenantSweepReport {
                tenant_id: tenant_id.to_owned(),
                enabled: true,
                crdt_snapshot_days: effective_days,
                swept_snapshots: 0,
                swept_topics: Vec::new(),
            });
        };

        let cutoff = now.checked_sub(max_age).unwrap_or(UNIX_EPOCH);
        let cutoff_ms = system_time_to_epoch_ms(cutoff);

        // Protect any active-subscriber, dirty, or recently touched in-memory rooms,
        // while fencing & evicting idle clean rooms older than `cutoff`.
        let protected_topics = self.fence_and_collect_protected_topics(tenant_id, cutoff_ms);
        let swept_topics = store
            .prune_expired_snapshots(tenant_id, cutoff, &protected_topics)
            .await?;
        if !swept_topics.is_empty() {
            self.record_and_fence_swept_topics(tenant_id, &swept_topics);
        }

        Ok(CrdtTenantSweepReport {
            tenant_id: tenant_id.to_owned(),
            enabled: true,
            crdt_snapshot_days: effective_days,
            swept_snapshots: swept_topics.len(),
            swept_topics,
        })
    }

    /// Run a single retention pass across all database-backed tenants registered
    /// in `registry` using the hub's configured `crdt_snapshot_days`.
    pub async fn sweep_all_tenants(&self, registry: &TenantRegistry) -> CrdtSweepReport {
        self.sweep_all_tenants_with_days(registry, None, SystemTime::now())
            .await
    }

    /// Run a single retention pass across all database-backed tenants in `registry`
    /// with an optional `days_override` and explicit `now` reference clock.
    pub async fn sweep_all_tenants_with_days(
        &self,
        registry: &TenantRegistry,
        days_override: Option<f64>,
        now: SystemTime,
    ) -> CrdtSweepReport {
        let _guard = self.acquire_sweep_lock().await;
        let effective_days = CrdtRetentionConfig::sanitize_days(
            days_override.unwrap_or(self.retention_config().crdt_snapshot_days),
        );
        if CrdtRetentionConfig::max_age_for_days(effective_days).is_none() {
            return CrdtSweepReport {
                enabled: false,
                crdt_snapshot_days: 0.0,
                tenants_scanned: 0,
                swept_snapshots: 0,
                swept_topics_by_tenant: BTreeMap::new(),
            };
        }

        let mut tenants = registry.list();
        tenants.sort_by(|a, b| a.id.cmp(&b.id));

        let mut tenants_scanned = 0_usize;
        let mut swept_snapshots = 0_usize;
        let mut swept_topics_by_tenant = BTreeMap::new();

        for tenant in tenants {
            if !PostgresCrdtSnapshotStore::is_database_configured(&tenant) {
                continue;
            }
            tenants_scanned += 1;
            match self
                .sweep_tenant_locked(&tenant.id, Some(effective_days), now)
                .await
            {
                Ok(report) => {
                    if report.swept_snapshots > 0 {
                        swept_snapshots += report.swept_snapshots;
                        swept_topics_by_tenant.insert(tenant.id, report.swept_topics);
                    }
                }
                Err(err) => {
                    debug!(
                        tenant = %tenant.id,
                        error = %err,
                        "Skipped CRDT snapshot retention sweep for tenant"
                    );
                }
            }
        }

        CrdtSweepReport {
            enabled: true,
            crdt_snapshot_days: effective_days,
            tenants_scanned,
            swept_snapshots,
            swept_topics_by_tenant,
        }
    }

    /// Spawn the periodic background `realtime.crdt_snapshots` retention worker.
    /// When `crdt_snapshot_days <= 0.0`, no background timer is spawned (zero idle
    /// wakeups), matching `supacloud-lite`'s opt-in `crdtSnapshotDays` behavior.
    pub fn start_retention_worker(
        self: &Arc<Self>,
        registry: Arc<TenantRegistry>,
    ) -> CrdtRetentionHandle {
        let stopped = Arc::new(AtomicBool::new(false));
        let stop_notify = Arc::new(Notify::new());
        let cfg = self.retention_config();
        if !cfg.is_enabled() {
            return CrdtRetentionHandle {
                hub: Arc::clone(self),
                stopped,
                stop_notify,
                task: None,
            };
        }

        let hub_bg = Arc::clone(self);
        let stopped_bg = Arc::clone(&stopped);
        let notify_bg = Arc::clone(&stop_notify);
        let interval_dur = cfg.sweep_interval.max(MIN_RETENTION_INTERVAL);

        info!(
            crdt_snapshot_days = cfg.crdt_snapshot_days,
            interval_secs = interval_dur.as_secs_f64(),
            "Starting background realtime.crdt_snapshots retention sweeper"
        );

        let task = tokio::spawn(async move {
            // Boot pass (mirrors `RetentionService.start()` -> `void this.sweep()`).
            if !stopped_bg.load(Ordering::Acquire) {
                let report = hub_bg.sweep_all_tenants(&registry).await;
                if report.swept_snapshots > 0 {
                    info!(
                        swept_snapshots = report.swept_snapshots,
                        tenants_scanned = report.tenants_scanned,
                        "Boot CRDT snapshot retention sweep completed"
                    );
                }
            }

            let mut ticker = tokio::time::interval(interval_dur);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Consume the immediate first tick since we just ran the boot pass.
            ticker.tick().await;

            loop {
                tokio::select! {
                    _ = notify_bg.notified() => {
                        break;
                    }
                    _ = ticker.tick() => {
                        if stopped_bg.load(Ordering::Acquire) {
                            break;
                        }
                        let report = hub_bg.sweep_all_tenants(&registry).await;
                        if report.swept_snapshots > 0 {
                            info!(
                                swept_snapshots = report.swept_snapshots,
                                tenants_scanned = report.tenants_scanned,
                                "Periodic CRDT snapshot retention sweep completed"
                            );
                        }
                    }
                }
            }
        });

        CrdtRetentionHandle {
            hub: Arc::clone(self),
            stopped,
            stop_notify,
            task: Some(task),
        }
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct PruneCrdtSnapshotsBody {
    #[serde(alias = "crdtSnapshotDays")]
    pub crdt_snapshot_days: Option<f64>,
}

fn parse_optional_prune_body(bytes: &Bytes) -> Result<PruneCrdtSnapshotsBody, String> {
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(PruneCrdtSnapshotsBody::default());
    }
    let parsed: PruneCrdtSnapshotsBody =
        serde_json::from_slice(bytes).map_err(|e| format!("invalid JSON body: {e}"))?;
    if let Some(days) = parsed.crdt_snapshot_days {
        if !days.is_finite() || days < 0.0 {
            return Err("crdt_snapshot_days must be a finite non-negative number".to_owned());
        }
    }
    Ok(parsed)
}

pub async fn api_prune_tenant_snapshots(
    State(state): State<AppState>,
    Path(tenant_id): Path<String>,
    body: Bytes,
) -> Response {
    let parsed = match parse_optional_prune_body(&body) {
        Ok(b) => b,
        Err(err) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": err }))).into_response();
        }
    };
    if state.registry.resolve_tenant(&tenant_id).is_none() {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Tenant not found" })),
        )
            .into_response();
    }
    match state
        .crdt_hub
        .sweep_expired_for_tenant_with_days(
            &tenant_id,
            parsed.crdt_snapshot_days,
            SystemTime::now(),
        )
        .await
    {
        Ok(report) => Json(report).into_response(),
        Err(err) => {
            warn!(tenant = %tenant_id, error = %err, "Tenant CRDT snapshot retention prune failed");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": err })),
            )
                .into_response()
        }
    }
}

pub async fn api_prune_all_snapshots(State(state): State<AppState>, body: Bytes) -> Response {
    let parsed = match parse_optional_prune_body(&body) {
        Ok(b) => b,
        Err(err) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": err }))).into_response();
        }
    };
    let report = state
        .crdt_hub
        .sweep_all_tenants_with_days(
            &state.registry,
            parsed.crdt_snapshot_days,
            SystemTime::now(),
        )
        .await;
    Json(report).into_response()
}
