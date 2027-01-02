//! 平台自动运维循环：按周期触发数据库/文件备份、智能保留清理与函数旧版本回收。

use crate::platform_backup::{
    create_platform_backup, latest_backup_age_ms, PlatformBackupConfig, PlatformBackupReport,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::process::Output;
use std::time::SystemTime;
use supacloud_fs_authority::{
    prune_function_versions, FunctionRetentionPolicy, FunctionRetentionReport,
};
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

const DEFAULT_PGBACKREST_TIMEOUT_SECS: u64 = 1_800;
const PGBACKREST_FULL_INTERVAL_SECS: i64 = 7 * 86_400;
const PGBACKREST_DIFF_INTERVAL_SECS: i64 = 86_400;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PgBackRestBackupRecord {
    pub backup_type: String,
    pub stop_ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PgBackRestBackupSummary {
    pub status: String,
    pub stanza: String,
    pub backup_type: Option<String>,
    pub executed: bool,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlatformMaintenanceReport {
    pub backup_due: bool,
    pub backup: Option<PlatformBackupReport>,
    pub backup_error: Option<String>,
    pub pgbackrest: Option<PgBackRestBackupSummary>,
    pub function_retention: Option<FunctionRetentionReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cluster_cas_gc: Option<supacloud_runtime_core::cluster_cas::CasGcReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fencing_epoch: Option<u64>,
}

fn system_time_ms(time: SystemTime) -> i64 {
    time.duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn env_u64(name: &str) -> Option<u64> {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
}

fn env_bool(name: &str, default: bool) -> bool {
    match std::env::var(name) {
        Ok(v) => !matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        ),
        Err(_) => default,
    }
}

pub fn parse_pgbackrest_inventory(value: &Value) -> Vec<PgBackRestBackupRecord> {
    let clusters = value.as_array().map(|v| v.as_slice()).unwrap_or_default();
    let mut records = Vec::new();
    for cluster in clusters {
        let Some(backups) = cluster.get("backup").and_then(Value::as_array) else {
            continue;
        };
        for backup in backups {
            let error = backup
                .get("error")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if error {
                continue;
            }
            let stop = backup
                .get("timestamp")
                .and_then(|t| t.get("stop"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            if stop <= 0 {
                continue;
            }
            let backup_type = backup
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if !matches!(backup_type.as_str(), "full" | "diff" | "incr") {
                continue;
            }
            records.push(PgBackRestBackupRecord {
                backup_type,
                stop_ts: stop,
            });
        }
    }
    records.sort_by_key(|record| record.stop_ts);
    records
}

/// 根据已有成功备份决定本次类型；返回 None 表示距离上次备份过近，暂不执行。
pub fn plan_pgbackrest_backup_type(
    now_secs: i64,
    backups: &[PgBackRestBackupRecord],
    min_interval_secs: i64,
) -> Option<&'static str> {
    let latest_any = backups.iter().map(|b| b.stop_ts).max();
    if let Some(latest) = latest_any {
        if now_secs.saturating_sub(latest) < min_interval_secs.max(0) {
            return None;
        }
    }
    let latest_full = backups
        .iter()
        .filter(|b| b.backup_type == "full")
        .map(|b| b.stop_ts)
        .max();
    match latest_full {
        None => Some("full"),
        Some(full) if now_secs.saturating_sub(full) >= PGBACKREST_FULL_INTERVAL_SECS => {
            Some("full")
        }
        Some(_) => match latest_any {
            None => Some("full"),
            Some(latest) if now_secs.saturating_sub(latest) >= PGBACKREST_DIFF_INTERVAL_SECS => {
                Some("diff")
            }
            Some(_) => Some("incr"),
        },
    }
}

fn pgbackrest_manager_env(config: &PlatformBackupConfig) -> Vec<(String, String)> {
    let mut envs = vec![
        (
            "SUPACLOUD_PGBACKREST_STANZA".to_owned(),
            config.pgbackrest.stanza.clone(),
        ),
        (
            "SUPACLOUD_PGBACKREST_USER".to_owned(),
            config.pgbackrest.user.clone(),
        ),
        (
            "SUPACLOUD_PGBACKREST_BIN".to_owned(),
            config.pgbackrest.bin.clone(),
        ),
    ];
    if let Some(path) = &config.pgbackrest.config_path {
        envs.push((
            "SUPACLOUD_PGBACKREST_CONFIG".to_owned(),
            path.display().to_string(),
        ));
    }
    envs
}

fn run_manager(
    config: &PlatformBackupConfig,
    args: &[String],
    timeout_secs: u64,
) -> Result<Output, String> {
    let envs = pgbackrest_manager_env(config);
    crate::platform_backup::run_bounded_command(
        &config.pgbackrest.manager_script.display().to_string(),
        args,
        &envs
            .iter()
            .map(|(k, v)| (k.as_str(), v.clone()))
            .collect::<Vec<_>>(),
        timeout_secs,
    )
}

fn output_snippet(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let combined = if stderr.trim().is_empty() {
        stdout
    } else {
        stderr
    };
    combined.trim().chars().take(400).collect()
}

pub fn run_pgbackrest_auto_backup(
    config: &PlatformBackupConfig,
    now_secs: i64,
) -> PgBackRestBackupSummary {
    let stanza = config.pgbackrest.stanza.clone();
    if !config.pgbackrest.is_available() {
        return PgBackRestBackupSummary {
            status: "skipped".to_owned(),
            stanza,
            backup_type: None,
            executed: false,
            message: Some("pgBackRest manager script or config is not configured".to_owned()),
        };
    }
    let list_output = match run_manager(config, &["list".to_owned()], 30) {
        Ok(output) => output,
        Err(err) => {
            return PgBackRestBackupSummary {
                status: "error".to_owned(),
                stanza,
                backup_type: None,
                executed: false,
                message: Some(err),
            }
        }
    };
    if !list_output.status.success() {
        return PgBackRestBackupSummary {
            status: "error".to_owned(),
            stanza,
            backup_type: None,
            executed: false,
            message: Some(format!(
                "pgBackRest inventory failed: {}",
                output_snippet(&list_output)
            )),
        };
    }
    let inventory: Value = match serde_json::from_slice(&list_output.stdout) {
        Ok(value) => value,
        Err(err) => {
            return PgBackRestBackupSummary {
                status: "error".to_owned(),
                stanza,
                backup_type: None,
                executed: false,
                message: Some(format!("pgBackRest inventory JSON invalid: {err}")),
            }
        }
    };
    let backups = parse_pgbackrest_inventory(&inventory);
    let interval = i64::try_from(config.interval_secs).unwrap_or(21_600);
    let Some(backup_type) = plan_pgbackrest_backup_type(now_secs, &backups, interval) else {
        return PgBackRestBackupSummary {
            status: "skipped".to_owned(),
            stanza,
            backup_type: None,
            executed: false,
            message: Some("a recent pgBackRest backup already exists".to_owned()),
        };
    };
    let timeout_secs = env_u64("SUPACLOUD_PGBACKREST_TIMEOUT_SECS")
        .unwrap_or(DEFAULT_PGBACKREST_TIMEOUT_SECS)
        .max(60);
    let args = vec!["create".to_owned(), stanza.clone(), backup_type.to_owned()];
    match run_manager(config, &args, timeout_secs) {
        Ok(output) if output.status.success() => PgBackRestBackupSummary {
            status: "ok".to_owned(),
            stanza,
            backup_type: Some(backup_type.to_owned()),
            executed: true,
            message: None,
        },
        Ok(output) => PgBackRestBackupSummary {
            status: "error".to_owned(),
            stanza,
            backup_type: Some(backup_type.to_owned()),
            executed: true,
            message: Some(format!(
                "pgBackRest {backup_type} backup failed: {}",
                output_snippet(&output)
            )),
        },
        Err(err) => PgBackRestBackupSummary {
            status: "error".to_owned(),
            stanza,
            backup_type: Some(backup_type.to_owned()),
            executed: true,
            message: Some(err),
        },
    }
}

pub fn run_maintenance_once(
    config: &PlatformBackupConfig,
    function_policy: &FunctionRetentionPolicy,
    now: SystemTime,
    force_backup: bool,
) -> PlatformMaintenanceReport {
    let now_ms = system_time_ms(now);
    let due = config.enabled
        && (force_backup
            || latest_backup_age_ms(&config.backup_root, now_ms)
                .is_none_or(|age| age >= config.interval_secs as i64 * 1000));
    let cleanup_enabled = env_bool("SUPACLOUD_FUNCTION_CLEANUP_ENABLED", true);
    let mut report = PlatformMaintenanceReport {
        backup_due: due,
        backup: None,
        backup_error: None,
        pgbackrest: None,
        function_retention: cleanup_enabled
            .then(|| prune_function_versions(&config.functions_root, function_policy)),
        cluster_cas_gc: None,
        fencing_epoch: None,
    };
    if config.enabled && due {
        report.pgbackrest = Some(run_pgbackrest_auto_backup(config, now_ms / 1000));
        match create_platform_backup(config, now_ms) {
            Ok(backup) => report.backup = Some(backup),
            Err(err) => report.backup_error = Some(err),
        }
    }
    report
}

fn log_maintenance_report(report: &PlatformMaintenanceReport) {
    if let Some(backup) = &report.backup {
        info!(
            snapshot = %backup.snapshot_id,
            db_bytes = backup.manifest.database.bytes,
            functions = backup.manifest.functions.function_count,
            config_files = backup.manifest.configs.iter().map(|e| e.files).sum::<usize>(),
            pruned = backup.removed_snapshots.len(),
            warnings = backup.warnings.len(),
            "platform auto backup completed"
        );
    } else if let Some(err) = &report.backup_error {
        warn!(%err, "platform auto backup failed");
    }
    if let Some(pgbackrest) = &report.pgbackrest {
        match pgbackrest.status.as_str() {
            "ok" => info!(
                stanza = %pgbackrest.stanza,
                backup_type = pgbackrest.backup_type.as_deref().unwrap_or(""),
                "pgBackRest auto backup completed"
            ),
            "skipped" => debug!(
                stanza = %pgbackrest.stanza,
                reason = pgbackrest.message.as_deref().unwrap_or(""),
                "pgBackRest auto backup skipped"
            ),
            _ => warn!(
                stanza = %pgbackrest.stanza,
                message = pgbackrest.message.as_deref().unwrap_or(""),
                "pgBackRest auto backup failed"
            ),
        }
    }
    if let Some(retention) = &report.function_retention {
        if retention.removed_version_count() > 0 || retention.removed_pending_count() > 0 {
            info!(
                removed_versions = retention.removed_version_count(),
                removed_pending = retention.removed_pending_count(),
                "function version retention cleanup completed"
            );
        }
        for warning in &retention.warnings {
            warn!(%warning, "function version retention warning");
        }
    }
    if let Some(cas_gc) = &report.cluster_cas_gc {
        if cas_gc.deleted_artifacts > 0
            || cas_gc.deleted_stale_nodes > 0
            || cas_gc.deleted_expired_slot_leases > 0
        {
            info!(
                deleted_artifacts = cas_gc.deleted_artifacts,
                reclaimed_bytes = cas_gc.reclaimed_bytes,
                deleted_stale_nodes = cas_gc.deleted_stale_nodes,
                deleted_expired_slot_leases = cas_gc.deleted_expired_slot_leases,
                "cluster CAS and metadata garbage collection completed"
            );
        }
    }
}

pub async fn run_cluster_cas_gc_if_configured(
    fallback_database_url: Option<&str>,
    now_ms: u64,
) -> Option<supacloud_runtime_core::cluster_cas::CasGcReport> {
    if !env_bool("SUPACLOUD_CLUSTER_CAS_GC_ENABLED", true) {
        return None;
    }
    let dsn = std::env::var("SUPACLOUD_CLUSTER_DATABASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            fallback_database_url
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        })?;
    let pool = supacloud_runtime_core::pg_pool::build_pg_pool(&dsn, 1).ok()?;
    let store = supacloud_runtime_core::cluster_cas::PostgresClusterCasStore::new(pool, None);
    let min_age_ms = env_u64("SUPACLOUD_CLUSTER_CAS_GC_MIN_AGE_SECS")
        .map(|s| s.saturating_mul(1_000))
        .unwrap_or(supacloud_runtime_core::cluster_cas::DEFAULT_CAS_GC_MIN_AGE_MS);
    let stale_node_ttl_ms = env_u64("SUPACLOUD_CLUSTER_STALE_NODE_GC_SECS")
        .map(|s| s.saturating_mul(1_000))
        .unwrap_or(supacloud_runtime_core::cluster_cas::DEFAULT_STALE_NODE_GC_TTL_MS);
    use supacloud_runtime_core::cluster_cas::{CasGcPolicy, ClusterCasStore};
    store
        .gc_unreferenced_artifacts(
            CasGcPolicy {
                min_age_ms,
                stale_node_ttl_ms,
            },
            now_ms,
        )
        .await
        .ok()
}

/// 启动后台自动维护循环。首个 tick 会立即清理旧函数版本，并在没有备份时创建首份快照。
pub fn spawn_platform_maintenance(config: PlatformBackupConfig, cancel: CancellationToken) {
    spawn_platform_maintenance_with_lease(
        config,
        supacloud_runtime_core::cluster_lease::ClusterSingletonLeaseManager::disabled("opsd"),
        cancel,
    );
}

pub fn spawn_platform_maintenance_with_lease(
    config: PlatformBackupConfig,
    lease_manager: std::sync::Arc<
        supacloud_runtime_core::cluster_lease::ClusterSingletonLeaseManager,
    >,
    cancel: CancellationToken,
) {
    let cleanup_enabled = env_bool("SUPACLOUD_FUNCTION_CLEANUP_ENABLED", true);
    if !config.enabled && !cleanup_enabled {
        info!("platform auto backup and function cleanup disabled");
        return;
    }
    let function_policy = FunctionRetentionPolicy::from_env();
    let cleanup_interval_ms = env_u64("SUPACLOUD_FUNCTION_CLEANUP_INTERVAL_SECS")
        .unwrap_or(config.interval_secs.max(3_600))
        .max(60) as i64
        * 1000;
    let poll_secs = config.poll_secs.max(30);
    let handoff_notify = lease_manager.handoff_notifier();
    tokio::spawn(async move {
        let _ = lease_manager.ensure_schema().await;
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(poll_secs));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut last_cleanup_ms: i64 = 0;
        loop {
            tokio::select! {
                _ = cancel.cancelled() => {
                    debug!("platform maintenance shutting down cleanly");
                    break;
                }
                _ = handoff_notify.notified() => {
                    debug!("platform maintenance woken by peer singleton lease handoff");
                }
                _ = ticker.tick() => {}
            }
            let now = SystemTime::now();
            let now_ms = system_time_ms(now);
            let now_u64 = u64::try_from(now_ms.max(0)).unwrap_or(0);
            let backup_due = config.enabled
                && latest_backup_age_ms(&config.backup_root, now_ms)
                    .is_none_or(|age| age >= config.interval_secs as i64 * 1000);
            let cleanup_due =
                cleanup_enabled && now_ms.saturating_sub(last_cleanup_ms) >= cleanup_interval_ms;
            if !backup_due && !cleanup_due {
                continue;
            }

            let lease_ttl_ms = (DEFAULT_PGBACKREST_TIMEOUT_SECS.saturating_add(120)) * 1_000;
            let fencing_epoch = match lease_manager
                .try_acquire(
                    supacloud_runtime_core::cluster_lease::LEASE_PLATFORM_MAINTENANCE,
                    lease_ttl_ms,
                    now_u64,
                    serde_json::json!({ "backup_due": backup_due, "cleanup_due": cleanup_due }),
                )
                .await
            {
                Ok(supacloud_runtime_core::cluster_lease::LeaseAcquireOutcome::Acquired(tok)) => {
                    Some(tok.fencing_epoch)
                }
                Ok(supacloud_runtime_core::cluster_lease::LeaseAcquireOutcome::HeldByPeer {
                    holder_node_id,
                    ..
                }) => {
                    debug!(
                        leader = %holder_node_id,
                        "skipping cluster-wide DB backup & CAS GC on standby opsd node"
                    );
                    None
                }
                Err(err) => {
                    warn!(%err, "singleton lease check failed for platform maintenance; skipping global backup");
                    None
                }
            };

            if cleanup_due {
                last_cleanup_ms = now_ms;
            }
            // Only the fenced singleton leader runs cluster-wide PostgreSQL CAS GC & pgBackRest/pg_dump backups
            let is_cluster_leader = fencing_epoch.is_some();
            if !is_cluster_leader && !cleanup_due {
                continue;
            }
            let cas_gc = if cleanup_due && is_cluster_leader {
                run_cluster_cas_gc_if_configured(config.database_url.as_deref(), now_u64).await
            } else {
                None
            };
            let cfg = config.clone();
            let policy = function_policy.clone();
            let run_cleanup = cleanup_due;
            let force_backup = backup_due && is_cluster_leader;
            let result = tokio::task::spawn_blocking(move || {
                let mut report = PlatformMaintenanceReport {
                    backup_due: force_backup,
                    backup: None,
                    backup_error: None,
                    pgbackrest: None,
                    function_retention: None,
                    cluster_cas_gc: cas_gc,
                    fencing_epoch,
                };
                if run_cleanup {
                    let retention = prune_function_versions(&cfg.functions_root, &policy);
                    report.function_retention = Some(retention);
                }
                if force_backup {
                    report.pgbackrest = Some(run_pgbackrest_auto_backup(&cfg, now_ms / 1000));
                    match create_platform_backup(&cfg, now_ms) {
                        Ok(backup) => report.backup = Some(backup),
                        Err(err) => report.backup_error = Some(err),
                    }
                }
                report
            })
            .await;
            match result {
                Ok(report) => log_maintenance_report(&report),
                Err(err) => warn!(%err, "platform maintenance worker task failed"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[cfg(unix)]
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    fn record(kind: &str, stop_ts: i64) -> PgBackRestBackupRecord {
        PgBackRestBackupRecord {
            backup_type: kind.to_owned(),
            stop_ts,
        }
    }

    #[test]
    fn parses_inventory_and_ignores_failed_or_unfinished_backups() {
        let inventory = json!([{
            "name": "db-main",
            "backup": [
                {"type": "full", "error": false, "timestamp": {"stop": 1000}},
                {"type": "incr", "error": true, "timestamp": {"stop": 1100}},
                {"type": "diff", "error": false, "timestamp": {"stop": 0}},
                {"type": "full", "error": false, "timestamp": {"stop": 900}}
            ]
        }]);
        let records = parse_pgbackrest_inventory(&inventory);
        assert_eq!(records, vec![record("full", 900), record("full", 1000)]);
    }

    #[test]
    fn planner_picks_full_diff_incr_or_skips_fresh_backups() {
        let min_interval = 21_600;
        let now = 10_000_000;
        assert_eq!(
            plan_pgbackrest_backup_type(now, &[], min_interval),
            Some("full")
        );
        assert_eq!(
            plan_pgbackrest_backup_type(now, &[record("full", now - 8 * 86_400)], min_interval),
            Some("full")
        );
        assert_eq!(
            plan_pgbackrest_backup_type(
                now,
                &[
                    record("full", now - 8 * 86_400),
                    record("incr", now - 60 * 60)
                ],
                min_interval
            ),
            None
        );
        assert_eq!(
            plan_pgbackrest_backup_type(
                now,
                &[
                    record("full", now - 2 * 86_400),
                    record("diff", now - 30 * 3600)
                ],
                min_interval
            ),
            Some("diff")
        );
        assert_eq!(
            plan_pgbackrest_backup_type(
                now,
                &[
                    record("full", now - 2 * 86_400),
                    record("diff", now - 20 * 3600)
                ],
                min_interval
            ),
            Some("incr")
        );
    }

    #[cfg(unix)]
    fn write_exec(path: &std::path::Path, content: &str) {
        fs::write(path, content).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn maintenance_run_creates_due_backup_prunes_versions_and_respects_interval() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let functions_root = root.join("functions");
        let backup_root = root.join("backups");
        let fake_dump = root.join("fake-pg-dump");
        let fake_restore = root.join("fake-pg-restore");
        write_exec(
            &fake_dump,
            "#!/bin/sh\nout=''\nfor a in \"$@\"; do\n  case \"$a\" in --file=*) out=\"${a#--file=}\" ;; esac\ndone\n[ -n \"$out\" ] || exit 2\nprintf 'PGDUMP\\n' > \"$out\"\n",
        );
        write_exec(&fake_restore, "#!/bin/sh\nexit 0\n");
        let sha = "b".repeat(64);
        for v in ["1", "2"] {
            let dir = functions_root
                .join("projmaint01")
                .join(".versions/api")
                .join(v);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("index.js"), format!("// {v}")).unwrap();
            fs::write(
                dir.join(".supacloud-version.json"),
                serde_json::to_vec(&json!({"version": v, "artifact_sha256": sha})).unwrap(),
            )
            .unwrap();
        }
        fs::write(
            functions_root.join("projmaint01/.project-release.json"),
            serde_json::to_vec(&json!({
                "members": {
                    "api": {
                        "config": {"version": "2"},
                        "authority": {"target_state": "active"},
                        "version": "2",
                        "artifact_sha256": sha
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let journal_dir = functions_root.join("projmaint01/.activation-generations/api");
        fs::create_dir_all(&journal_dir).unwrap();
        fs::write(
            journal_dir.join("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.json"),
            serde_json::to_vec(&json!({
                "config": {"version": "1"},
                "authority": {
                    "schema": "supacloud.edge-function-activation.v1",
                    "activation_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                    "target_state": "active",
                    "artifact_sha256": sha
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let config = PlatformBackupConfig {
            enabled: true,
            backup_root,
            functions_root: functions_root.clone(),
            snapshot_dir: root.join("runtime"),
            tenants_dir: root.join("tenants"),
            storage_root: None,
            frontends_root: None,
            config_paths: Vec::new(),
            database_url: Some("postgresql://u:p@localhost:5432/meta".to_owned()),
            iam_database_url: None,
            interval_secs: 21_600,
            poll_secs: 300,
            db_timeout_secs: 30,
            min_free_bytes: 0,
            pg_dump_bin: Some(fake_dump.display().to_string()),
            pg_restore_bin: Some(fake_restore.display().to_string()),
            retention: crate::platform_backup::BackupRetentionPolicy {
                keep_recent: 1,
                hourly_hours: 0,
                daily_days: 0,
                weekly_weeks: 0,
                monthly_months: 0,
            },
            pgbackrest: crate::platform_backup::PgBackRestConfig {
                enabled: false,
                manager_script: root.join("missing-manager.sh"),
                config_path: None,
                stanza: "db-main".to_owned(),
                user: "postgres".to_owned(),
                bin: "pgbackrest".to_owned(),
            },
        };
        let policy = FunctionRetentionPolicy {
            keep_versions: 1,
            pending_max_age_secs: 86_400,
        };
        let now = SystemTime::UNIX_EPOCH + std::time::Duration::from_millis(1_700_000_000_000);
        let report = run_maintenance_once(&config, &policy, now, false);
        assert!(report.backup_due);
        assert!(report.backup.is_some());
        assert!(report.backup_error.is_none());
        let retention = report.function_retention.unwrap();
        assert_eq!(retention.removed_version_count(), 1);
        assert!(!functions_root.join("projmaint01/.versions/api/1").exists());
        assert!(functions_root.join("projmaint01/.versions/api/2").exists());

        let second = run_maintenance_once(
            &config,
            &policy,
            now + std::time::Duration::from_secs(60),
            false,
        );
        assert!(!second.backup_due);
        assert!(second.backup.is_none());
        assert!(second.function_retention.is_some());

        let forced = run_maintenance_once(
            &config,
            &policy,
            now + std::time::Duration::from_secs(60),
            true,
        );
        assert!(forced.backup_due);
        assert!(forced.backup.is_some());
    }
}
