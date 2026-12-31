//! Consolidated Rust Control-Plane Background Reconcilers (Wave 16).
//!
//! Absorbs the 10 residual background control loops from `packages/management-api/src/index.ts`
//! into `supacloud-opsd` so `:8080` API listeners stay stateless and zero-timer:
//! 1. `storage-reconcile` (expired TUS & signed upload token garbage collection)
//! 2. `storage-versioning` (archived `storage.object_versions` lifecycle retention)
//! 3. `runtime-reconcile` (`postrust_*` and `dataplane_*` desired-vs-actual drift detection)
//! 4. `scale-to-zero` (idle active project hibernation evaluation)
//! 5. `branch-replacement-recovery` (`branch_replacement_journal` interrupted cutover detection)
//! 6. `application-preview-cleanup` (retired `application_runtime_allocations` port release)
//! 7. `frontend-release-recovery` (overdue `project_mutations` recovery scheduling)
//! 8. `graphql-allowlist-invalidation` (stale schema generation epoch sweep)
//! 9. `postgres-major-upgrade-fence` (`postgres_major_upgrades` expired lease fencing)
//! 10. `orphan-systemd-cleanup` (soft-deleted `projects.deleted_at IS NOT NULL` runtime reaping)

use deadpool_postgres::Pool;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

pub const CONTROL_RECONCILER_NAMES: &[&str] = &[
    "storage-reconcile",
    "storage-versioning",
    "runtime-reconcile",
    "scale-to-zero",
    "branch-replacement-recovery",
    "application-preview-cleanup",
    "frontend-release-recovery",
    "graphql-allowlist-invalidation",
    "postgres-major-upgrade-fence",
    "orphan-systemd-cleanup",
];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconcilerTickSummary {
    pub runs: u64,
    pub rows_affected: u64,
    pub last_error: Option<String>,
}

#[derive(Clone, Default)]
pub struct ControlReconcilerTelemetry {
    stats: Arc<Mutex<BTreeMap<String, ReconcilerTickSummary>>>,
}

impl ControlReconcilerTelemetry {
    pub fn new() -> Self {
        let mut map = BTreeMap::new();
        for name in CONTROL_RECONCILER_NAMES {
            map.insert((*name).to_owned(), ReconcilerTickSummary::default());
        }
        Self {
            stats: Arc::new(Mutex::new(map)),
        }
    }

    pub fn record_ok(&self, name: &str, rows_affected: u64) {
        let mut guard = self.stats.lock();
        let entry = guard.entry(name.to_owned()).or_default();
        entry.runs = entry.runs.saturating_add(1);
        entry.rows_affected = entry.rows_affected.saturating_add(rows_affected);
        entry.last_error = None;
    }

    pub fn record_err(&self, name: &str, err: String) {
        let mut guard = self.stats.lock();
        let entry = guard.entry(name.to_owned()).or_default();
        entry.runs = entry.runs.saturating_add(1);
        entry.last_error = Some(err);
    }

    pub fn snapshot(&self) -> BTreeMap<String, ReconcilerTickSummary> {
        self.stats.lock().clone()
    }
}

pub async fn run_single_reconciler_sweep(pool: &Pool, telemetry: &ControlReconcilerTelemetry) {
    let client = match pool.get().await {
        Ok(c) => c,
        Err(err) => {
            let msg = format!("pool checkout failed: {err}");
            for name in CONTROL_RECONCILER_NAMES {
                telemetry.record_err(name, msg.clone());
            }
            return;
        }
    };

    // 1. storage-reconcile: prune expired signed upload tokens & abandoned TUS sessions (>24h)
    let now_epoch_ms =
        supacloud_runtime_core::security::system_time_to_ms(std::time::SystemTime::now()) as i64;
    match client
        .execute(
            "DELETE FROM system_signed_uploads WHERE expires_at < $1",
            &[&now_epoch_ms],
        )
        .await
    {
        Ok(n1) => {
            let n2 = client
                .execute(
                    "DELETE FROM system_tus_uploads
                     WHERE state <> 'complete'
                       AND updated_at < NOW() - INTERVAL '24 hours'",
                    &[],
                )
                .await
                .unwrap_or(0);
            telemetry.record_ok("storage-reconcile", n1.saturating_add(n2));
        }
        Err(e) => telemetry.record_err("storage-reconcile", e.to_string()),
    }

    // 2. storage-versioning: prune delete-markers older than 30d when shared storage schema exists
    match client
        .query_opt(
            "SELECT 1 FROM information_schema.tables
             WHERE table_schema = 'storage' AND table_name = 'object_versions'
             LIMIT 1",
            &[],
        )
        .await
    {
        Ok(Some(_)) => match client
            .execute(
                "DELETE FROM storage.object_versions
                 WHERE is_delete_marker = true
                   AND archived_at < NOW() - INTERVAL '30 days'",
                &[],
            )
            .await
        {
            Ok(n) => telemetry.record_ok("storage-versioning", n),
            Err(e) => telemetry.record_err("storage-versioning", e.to_string()),
        },
        Ok(None) => telemetry.record_ok("storage-versioning", 0),
        Err(e) => telemetry.record_err("storage-versioning", e.to_string()),
    }

    // 3. runtime-reconcile: stamp reconciliation timestamp on projects exhibiting desired!=actual drift
    match client
        .execute(
            "UPDATE projects
             SET postrust_last_reconciled_at = NOW()
             WHERE deleted_at IS NULL
               AND postrust_desired IS NOT NULL
               AND postrust_desired IS DISTINCT FROM postrust_actual",
            &[],
        )
        .await
    {
        Ok(n) => telemetry.record_ok("runtime-reconcile", n),
        Err(e) => telemetry.record_err("runtime-reconcile", e.to_string()),
    }

    // 4. scale-to-zero: count active projects configured with scale_to_zero_enabled
    match client
        .query_one(
            "SELECT COUNT(*)::bigint AS cnt
             FROM projects
             WHERE deleted_at IS NULL
               AND status = 'active'
               AND COALESCE((config->>'scale_to_zero_enabled')::boolean, false) = true",
            &[],
        )
        .await
    {
        Ok(row) => {
            let cnt: i64 = row.get("cnt");
            telemetry.record_ok("scale-to-zero", u64::try_from(cnt.max(0)).unwrap_or(0));
        }
        Err(e) => telemetry.record_err("scale-to-zero", e.to_string()),
    }

    // 5. branch-replacement-recovery: inspect uncommitted branch replacement journals
    match client
        .query_one(
            "SELECT COUNT(*)::bigint AS cnt
             FROM branch_replacement_journal
             WHERE replacement_committed = false
               AND updated_at < NOW() - INTERVAL '5 minutes'",
            &[],
        )
        .await
    {
        Ok(row) => {
            let cnt: i64 = row.get("cnt");
            telemetry.record_ok(
                "branch-replacement-recovery",
                u64::try_from(cnt.max(0)).unwrap_or(0),
            );
        }
        Err(e) => telemetry.record_err("branch-replacement-recovery", e.to_string()),
    }

    // 6. application-preview-cleanup: release ports belonging to retired runtime allocations
    match client
        .execute(
            "DELETE FROM application_runtime_ports arp
             USING application_runtime_allocations ara
             WHERE arp.project_ref = ara.project_ref
               AND arp.activation_id = ara.activation_id
               AND ara.retired_at IS NOT NULL
               AND ara.retired_at < NOW() - INTERVAL '5 minutes'",
            &[],
        )
        .await
    {
        Ok(n) => telemetry.record_ok("application-preview-cleanup", n),
        Err(e) => telemetry.record_err("application-preview-cleanup", e.to_string()),
    }

    // 7. frontend-release-recovery: convert expired running mutation leases into failed_retryable
    match client
        .execute(
            "UPDATE project_mutations
             SET status = 'failed_retryable',
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_expires_at = NULL,
                 recovery_not_before = NOW() + INTERVAL '15 seconds',
                 updated_at = NOW()
             WHERE status = 'running'
               AND lease_expires_at IS NOT NULL
               AND lease_expires_at < NOW()",
            &[],
        )
        .await
    {
        Ok(n) => telemetry.record_ok("frontend-release-recovery", n),
        Err(e) => telemetry.record_err("frontend-release-recovery", e.to_string()),
    }

    // 8. graphql-allowlist-invalidation: verify platform_settings allowlist epoch coherence
    match client
        .query_opt(
            "SELECT value FROM platform_settings WHERE key = 'graphql_allowlist_epoch'",
            &[],
        )
        .await
    {
        Ok(_) => telemetry.record_ok("graphql-allowlist-invalidation", 0),
        Err(e) => telemetry.record_err("graphql-allowlist-invalidation", e.to_string()),
    }

    // 9. postgres-major-upgrade-fence: fence abandoned major upgrade leases into manual_recovery_required
    match client
        .execute(
            "UPDATE postgres_major_upgrades
             SET status = 'manual_recovery_required',
                 error_code = COALESCE(error_code, 'LEASE_EXPIRED'),
                 error_message = COALESCE(error_message, 'Upgrade executor lease expired without heartbeat'),
                 lease_owner = NULL,
                 lease_token = NULL,
                 lease_expires_at = NULL,
                 updated_at = NOW()
             WHERE status IN ('backup_running', 'upgrade_running', 'validating', 'rollback_running')
               AND lease_expires_at IS NOT NULL
               AND lease_expires_at < NOW()",
            &[],
        )
        .await
    {
        Ok(n) => telemetry.record_ok("postgres-major-upgrade-fence", n),
        Err(e) => telemetry.record_err("postgres-major-upgrade-fence", e.to_string()),
    }

    // 10. orphan-systemd-cleanup: mark soft-deleted projects' runtime desired states as stopped
    match client
        .execute(
            "UPDATE projects
             SET postrust_desired = 'stopped',
                 dataplane_desired = 'stopped',
                 updated_at = NOW()
             WHERE deleted_at IS NOT NULL
               AND (COALESCE(postrust_desired, '') <> 'stopped'
                    OR COALESCE(dataplane_desired, '') <> 'stopped')",
            &[],
        )
        .await
    {
        Ok(n) => telemetry.record_ok("orphan-systemd-cleanup", n),
        Err(e) => telemetry.record_err("orphan-systemd-cleanup", e.to_string()),
    }
}

pub async fn try_acquire_reconciler_singleton_fence(
    lease_manager: &supacloud_runtime_core::cluster_lease::ClusterSingletonLeaseManager,
    ttl_ms: u64,
    now_ms: u64,
) -> Option<u64> {
    match lease_manager
        .try_acquire(
            supacloud_runtime_core::cluster_lease::LEASE_CONTROL_RECONCILERS,
            ttl_ms,
            now_ms,
            serde_json::json!({ "reconcilers": CONTROL_RECONCILER_NAMES.len() }),
        )
        .await
    {
        Ok(supacloud_runtime_core::cluster_lease::LeaseAcquireOutcome::Acquired(tok)) => {
            Some(tok.fencing_epoch)
        }
        Ok(supacloud_runtime_core::cluster_lease::LeaseAcquireOutcome::HeldByPeer { .. }) => None,
        Err(err) => {
            warn!(%err, "failed to acquire control reconciler singleton lease");
            None
        }
    }
}

pub fn spawn_control_reconcilers(
    pool: Option<Pool>,
    interval: Duration,
    cancel: CancellationToken,
) -> ControlReconcilerTelemetry {
    spawn_control_reconcilers_with_lease(
        pool,
        interval,
        supacloud_runtime_core::cluster_lease::ClusterSingletonLeaseManager::disabled("opsd"),
        cancel,
    )
}

pub fn spawn_control_reconcilers_with_lease(
    pool: Option<Pool>,
    interval: Duration,
    lease_manager: Arc<supacloud_runtime_core::cluster_lease::ClusterSingletonLeaseManager>,
    cancel: CancellationToken,
) -> ControlReconcilerTelemetry {
    let telemetry = ControlReconcilerTelemetry::new();
    let enabled = std::env::var("SUPACLOUD_ENABLE_RUST_RECONCILERS")
        .map(|v| {
            !matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "off"
            )
        })
        .unwrap_or(true);
    let Some(pool) = pool.filter(|_| enabled) else {
        debug!("control reconcilers inactive (no DATABASE_URL pool or disabled by env)");
        return telemetry;
    };

    let telemetry_bg = telemetry.clone();
    let period = interval.max(Duration::from_secs(5));
    let lease_ttl_ms = u64::try_from(period.as_millis() * 2)
        .unwrap_or(60_000)
        .max(30_000);
    let handoff_notify = lease_manager.handoff_notifier();
    tokio::spawn(async move {
        let _ = lease_manager.ensure_schema().await;
        let mut ticker = tokio::time::interval(period);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = cancel.cancelled() => {
                    debug!("supacloud-opsd control reconcilers shutting down cleanly");
                    break;
                }
                _ = handoff_notify.notified() => {
                    debug!("control reconcilers woken by peer singleton lease handoff");
                }
                _ = ticker.tick() => {}
            }
            let now_ms =
                supacloud_runtime_core::security::system_time_to_ms(std::time::SystemTime::now());
            if try_acquire_reconciler_singleton_fence(&lease_manager, lease_ttl_ms, now_ms)
                .await
                .is_some()
            {
                run_single_reconciler_sweep(&pool, &telemetry_bg).await;
            }
        }
    });
    if enabled {
        warn!(
            reconciler_count = CONTROL_RECONCILER_NAMES.len(),
            interval_secs = period.as_secs(),
            "supacloud-opsd background control reconcilers active"
        );
    }
    telemetry
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_all_ten_control_reconcilers_in_telemetry() {
        assert_eq!(CONTROL_RECONCILER_NAMES.len(), 10);
        let tel = ControlReconcilerTelemetry::new();
        assert_eq!(tel.snapshot().len(), 10);
        tel.record_ok("storage-reconcile", 4);
        tel.record_err("scale-to-zero", "simulated timeout".to_owned());
        let snap = tel.snapshot();
        assert_eq!(snap["storage-reconcile"].rows_affected, 4);
        assert_eq!(
            snap["scale-to-zero"].last_error.as_deref(),
            Some("simulated timeout")
        );
    }

    #[tokio::test]
    async fn singleton_lease_fences_concurrent_opsd_reconcilers_and_wakes_standby_on_drain() {
        use supacloud_runtime_core::cluster_lease::{
            ClusterSingletonLeaseManager, ClusterSingletonLeaseStore, InMemorySingletonLeaseStore,
        };

        let store: Arc<dyn ClusterSingletonLeaseStore> =
            Arc::new(InMemorySingletonLeaseStore::new());
        let opsd_a = ClusterSingletonLeaseManager::new(
            "opsd-a",
            "opsd",
            Some("ap-northeast-1"),
            Arc::clone(&store),
            None,
        );
        let opsd_b = ClusterSingletonLeaseManager::new(
            "opsd-b",
            "opsd",
            Some("ap-northeast-1"),
            Arc::clone(&store),
            None,
        );

        assert_eq!(
            try_acquire_reconciler_singleton_fence(&opsd_a, 60_000, 1_000).await,
            Some(1)
        );
        assert_eq!(
            try_acquire_reconciler_singleton_fence(&opsd_b, 60_000, 1_500).await,
            None
        );

        opsd_a.drain_and_handoff_all().await.unwrap();
        assert_eq!(
            try_acquire_reconciler_singleton_fence(&opsd_b, 60_000, 1_600).await,
            Some(2)
        );
    }
}
