//! Configurable retention sweeper for tenant `realtime.shape_streams` (and
//! cascading `realtime.shape_stream_events`), symmetric with `CrdtRetentionConfig`
//! and `supacloud-lite`'s `RetentionService`.
//!
//! Contract:
//! - `shape_stream_days` defaults to `0.0` (`0` = keep forever / sweep disabled).
//! - `sweep_interval` defaults to `3600s` (1 hour).
//! - When `shape_stream_days > 0.0`, sweeps once at boot and every `sweep_interval`,
//!   deleting rows in `realtime.shape_streams` (and cascading `realtime.shape_stream_events`)
//!   where `updated_at < now - shape_stream_days * 86_400s`, while protecting any
//!   stream currently holding active WebSocket subscribers or unflushed dirty events
//!   in `ShapeStreamHub`.
//! - Singleflight `sweep_lock` serializes boot, periodic, and HTTP prune sweeps,
//!   and `ShapeRetentionHandle::shutdown()` drains any in-flight sweep cleanly.

use crate::crdt_store::PostgresCrdtSnapshotStore;
use crate::server::AppState;
use crate::shape_stream::ShapeStreamHub;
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

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShapeRetentionConfig {
    /// Delete inactive `realtime.shape_streams` (and cascading events) older than
    /// this many days. `0.0` (default) disables automatic deletion ("keep forever").
    pub shape_stream_days: f64,
    /// Interval between background retention sweeps (default: 1 hour).
    pub sweep_interval: Duration,
}

impl Default for ShapeRetentionConfig {
    fn default() -> Self {
        Self {
            shape_stream_days: 0.0,
            sweep_interval: Duration::from_secs(DEFAULT_RETENTION_INTERVAL_SECS),
        }
    }
}

impl ShapeRetentionConfig {
    /// Load retention configuration from environment variables:
    /// - `REALTIME_SHAPE_STREAM_DAYS` (aliases: `REALTIME_SHAPE_STREAM_RETENTION_DAYS`,
    ///   `SUPACLOUD_SHAPE_STREAM_DAYS`): days threshold (`0` = keep forever).
    /// - `REALTIME_SHAPE_RETENTION_INTERVAL_MS` or `REALTIME_SHAPE_RETENTION_INTERVAL_SECS`:
    ///   background sweep cadence (default `3600s`).
    pub fn from_env() -> Self {
        let mut cfg = Self::default();
        if let Some(raw_days) = first_env_var(&[
            "REALTIME_SHAPE_STREAM_DAYS",
            "REALTIME_SHAPE_STREAM_RETENTION_DAYS",
            "SUPACLOUD_SHAPE_STREAM_DAYS",
        ]) {
            if let Ok(parsed) = raw_days.parse::<f64>() {
                cfg.shape_stream_days = Self::sanitize_days(parsed);
            }
        }

        if let Some(raw_ms) = first_env_var(&[
            "REALTIME_SHAPE_RETENTION_INTERVAL_MS",
            "SUPACLOUD_SHAPE_RETENTION_INTERVAL_MS",
        ]) {
            if let Ok(ms) = raw_ms.parse::<u64>() {
                if ms > 0 {
                    cfg.sweep_interval = Duration::from_millis(ms).max(MIN_RETENTION_INTERVAL);
                }
            }
        } else if let Some(raw_secs) = first_env_var(&[
            "REALTIME_SHAPE_RETENTION_INTERVAL_SECS",
            "SUPACLOUD_SHAPE_RETENTION_INTERVAL_SECS",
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
        Self::max_age_for_days(self.shape_stream_days).is_some()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ShapeTenantSweepReport {
    pub tenant_id: String,
    pub enabled: bool,
    pub shape_stream_days: f64,
    pub swept_streams: usize,
    pub swept_shapes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ShapeSweepReport {
    pub enabled: bool,
    pub shape_stream_days: f64,
    pub tenants_scanned: usize,
    pub swept_streams: usize,
    pub swept_shapes_by_tenant: BTreeMap<String, Vec<String>>,
}

pub struct ShapeRetentionHandle {
    hub: Arc<ShapeStreamHub>,
    stopped: Arc<AtomicBool>,
    stop_notify: Arc<Notify>,
    task: Option<JoinHandle<()>>,
}

impl ShapeRetentionHandle {
    pub async fn shutdown(mut self) {
        self.stopped.store(true, Ordering::Release);
        self.stop_notify.notify_waiters();
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
        let _drain_guard = self.hub.acquire_sweep_lock().await;
    }
}

fn system_time_to_epoch_ms(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

impl ShapeStreamHub {
    pub async fn sweep_expired_for_tenant(
        &self,
        tenant_id: &str,
    ) -> Result<ShapeTenantSweepReport, String> {
        self.sweep_expired_for_tenant_with_days(tenant_id, None, SystemTime::now())
            .await
    }

    pub async fn sweep_expired_for_tenant_with_days(
        &self,
        tenant_id: &str,
        days_override: Option<f64>,
        now: SystemTime,
    ) -> Result<ShapeTenantSweepReport, String> {
        let _guard = self.acquire_sweep_lock().await;
        self.sweep_tenant_locked(tenant_id, days_override, now)
            .await
    }

    async fn sweep_tenant_locked(
        &self,
        tenant_id: &str,
        days_override: Option<f64>,
        now: SystemTime,
    ) -> Result<ShapeTenantSweepReport, String> {
        let effective_days = ShapeRetentionConfig::sanitize_days(
            days_override.unwrap_or(self.retention_config().shape_stream_days),
        );
        let Some(max_age) = ShapeRetentionConfig::max_age_for_days(effective_days) else {
            return Ok(ShapeTenantSweepReport {
                tenant_id: tenant_id.to_owned(),
                enabled: false,
                shape_stream_days: 0.0,
                swept_streams: 0,
                swept_shapes: Vec::new(),
            });
        };
        let Some(store) = self.store() else {
            return Ok(ShapeTenantSweepReport {
                tenant_id: tenant_id.to_owned(),
                enabled: true,
                shape_stream_days: effective_days,
                swept_streams: 0,
                swept_shapes: Vec::new(),
            });
        };

        let cutoff = now.checked_sub(max_age).unwrap_or(UNIX_EPOCH);
        let cutoff_ms = system_time_to_epoch_ms(cutoff);

        let protected_shapes = self.fence_and_collect_protected_shapes(tenant_id, cutoff_ms);
        let swept_shapes = store
            .prune_expired_streams(tenant_id, cutoff, &protected_shapes)
            .await?;
        if !swept_shapes.is_empty() {
            self.record_and_fence_swept_shapes(tenant_id, &swept_shapes);
        }

        Ok(ShapeTenantSweepReport {
            tenant_id: tenant_id.to_owned(),
            enabled: true,
            shape_stream_days: effective_days,
            swept_streams: swept_shapes.len(),
            swept_shapes,
        })
    }

    pub async fn sweep_all_tenants(&self, registry: &TenantRegistry) -> ShapeSweepReport {
        self.sweep_all_tenants_with_days(registry, None, SystemTime::now())
            .await
    }

    pub async fn sweep_all_tenants_with_days(
        &self,
        registry: &TenantRegistry,
        days_override: Option<f64>,
        now: SystemTime,
    ) -> ShapeSweepReport {
        let _guard = self.acquire_sweep_lock().await;
        let effective_days = ShapeRetentionConfig::sanitize_days(
            days_override.unwrap_or(self.retention_config().shape_stream_days),
        );
        if ShapeRetentionConfig::max_age_for_days(effective_days).is_none() {
            return ShapeSweepReport {
                enabled: false,
                shape_stream_days: 0.0,
                tenants_scanned: 0,
                swept_streams: 0,
                swept_shapes_by_tenant: BTreeMap::new(),
            };
        }

        let mut tenants = registry.list();
        tenants.sort_by(|a, b| a.id.cmp(&b.id));

        let mut tenants_scanned = 0_usize;
        let mut swept_streams = 0_usize;
        let mut swept_shapes_by_tenant = BTreeMap::new();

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
                    if report.swept_streams > 0 {
                        swept_streams += report.swept_streams;
                        swept_shapes_by_tenant.insert(tenant.id, report.swept_shapes);
                    }
                }
                Err(err) => {
                    debug!(
                        tenant = %tenant.id,
                        error = %err,
                        "Skipped shape stream retention sweep for tenant"
                    );
                }
            }
        }

        ShapeSweepReport {
            enabled: true,
            shape_stream_days: effective_days,
            tenants_scanned,
            swept_streams,
            swept_shapes_by_tenant,
        }
    }

    pub fn start_retention_worker(
        self: &Arc<Self>,
        registry: Arc<TenantRegistry>,
    ) -> ShapeRetentionHandle {
        let stopped = Arc::new(AtomicBool::new(false));
        let stop_notify = Arc::new(Notify::new());
        let cfg = self.retention_config();
        if !cfg.is_enabled() {
            return ShapeRetentionHandle {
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
            shape_stream_days = cfg.shape_stream_days,
            interval_secs = interval_dur.as_secs_f64(),
            "Starting background realtime.shape_streams retention sweeper"
        );

        let task = tokio::spawn(async move {
            if !stopped_bg.load(Ordering::Acquire) {
                let report = hub_bg.sweep_all_tenants(&registry).await;
                if report.swept_streams > 0 {
                    info!(
                        swept_streams = report.swept_streams,
                        tenants_scanned = report.tenants_scanned,
                        "Boot shape stream retention sweep completed"
                    );
                }
            }

            let mut ticker = tokio::time::interval(interval_dur);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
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
                        if report.swept_streams > 0 {
                            info!(
                                swept_streams = report.swept_streams,
                                tenants_scanned = report.tenants_scanned,
                                "Periodic shape stream retention sweep completed"
                            );
                        }
                    }
                }
            }
        });

        ShapeRetentionHandle {
            hub: Arc::clone(self),
            stopped,
            stop_notify,
            task: Some(task),
        }
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct PruneShapeStreamsBody {
    #[serde(alias = "shapeStreamDays")]
    pub shape_stream_days: Option<f64>,
}

fn parse_optional_prune_body(bytes: &Bytes) -> Result<PruneShapeStreamsBody, String> {
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(PruneShapeStreamsBody::default());
    }
    let parsed: PruneShapeStreamsBody =
        serde_json::from_slice(bytes).map_err(|e| format!("invalid JSON body: {e}"))?;
    if let Some(days) = parsed.shape_stream_days {
        if !days.is_finite() || days < 0.0 {
            return Err("shape_stream_days must be a finite non-negative number".to_owned());
        }
    }
    Ok(parsed)
}

pub async fn api_prune_tenant_shapes(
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
        .shape_hub
        .sweep_expired_for_tenant_with_days(&tenant_id, parsed.shape_stream_days, SystemTime::now())
        .await
    {
        Ok(report) => Json(report).into_response(),
        Err(err) => {
            warn!(tenant = %tenant_id, error = %err, "Tenant shape stream retention prune failed");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": err })),
            )
                .into_response()
        }
    }
}

pub async fn api_prune_all_shapes(State(state): State<AppState>, body: Bytes) -> Response {
    let parsed = match parse_optional_prune_body(&body) {
        Ok(b) => b,
        Err(err) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": err }))).into_response();
        }
    };
    let report = state
        .shape_hub
        .sweep_all_tenants_with_days(&state.registry, parsed.shape_stream_days, SystemTime::now())
        .await;
    Json(report).into_response()
}
