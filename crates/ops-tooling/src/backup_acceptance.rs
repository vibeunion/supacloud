//! Native Rust Pigsty pgBackRest Backup Acceptance Verifier
//! (`supacloud-platformd verify-pigsty-backup-acceptance`).
//!
//! Replaces legacy `scripts/verify-pigsty-backup-acceptance.ts`,
//! `scripts/lib/backup-acceptance.ts`, and `scripts/backup-acceptance.test.ts`.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackupTimestamp {
    #[serde(default)]
    pub start: Option<i64>,
    #[serde(default)]
    pub stop: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LatestCompletedBackup {
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub timestamp: Option<BackupTimestamp>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackupReadiness {
    pub schema: String,
    pub provider: String,
    pub stanza: String,
    pub status: String,
    pub repository_count: i64,
    pub completed_backup_count: i64,
    pub latest_completed_backup: Option<LatestCompletedBackup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iam_plane_included: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackupAcceptance {
    pub status: String,
    pub reasons: Vec<String>,
    pub latest_success_at: Option<String>,
    pub freshness_seconds: Option<i64>,
}

pub fn parse_backup_readiness(value: &Value) -> Result<BackupReadiness, String> {
    let row = value
        .as_object()
        .ok_or_else(|| "Invalid backup readiness document".to_owned())?;
    if row.get("schema").and_then(Value::as_str) != Some("supacloud.backup-readiness.v1")
        || row.get("provider").and_then(Value::as_str) != Some("pigsty.pgbackrest")
        || row.get("status").and_then(Value::as_str) != Some("ready")
        || row
            .get("stanza")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .is_none()
    {
        return Err("Invalid backup readiness document".to_owned());
    }
    let repo_count = row
        .get("repository_count")
        .and_then(Value::as_i64)
        .filter(|&c| c >= 1)
        .ok_or_else(|| "Invalid backup readiness document".to_owned())?;
    let completed_count = row
        .get("completed_backup_count")
        .and_then(Value::as_i64)
        .filter(|&c| c >= 0)
        .ok_or_else(|| "Invalid backup readiness document".to_owned())?;

    let latest_val = row.get("latest_completed_backup").unwrap_or(&Value::Null);
    let latest_completed_backup = if latest_val.is_null() {
        None
    } else {
        let obj = latest_val
            .as_object()
            .ok_or_else(|| "Invalid backup readiness document".to_owned())?;
        let label = obj.get("label").and_then(Value::as_str).map(str::to_owned);
        let timestamp = if let Some(ts_val) = obj.get("timestamp") {
            if ts_val.is_null() {
                None
            } else {
                let ts_obj = ts_val
                    .as_object()
                    .ok_or_else(|| "Invalid backup readiness document".to_owned())?;
                Some(BackupTimestamp {
                    start: ts_obj.get("start").and_then(Value::as_i64),
                    stop: ts_obj.get("stop").and_then(Value::as_i64),
                })
            }
        } else {
            None
        };
        Some(LatestCompletedBackup { label, timestamp })
    };

    let iam_plane_included = row.get("iam_plane_included").and_then(Value::as_bool);
    Ok(BackupReadiness {
        schema: "supacloud.backup-readiness.v1".to_owned(),
        provider: "pigsty.pgbackrest".to_owned(),
        stanza: row["stanza"].as_str().unwrap().to_owned(),
        status: "ready".to_owned(),
        repository_count: repo_count,
        completed_backup_count: completed_count,
        latest_completed_backup,
        iam_plane_included,
    })
}

fn format_epoch_millis_iso(epoch_ms: i64) -> Option<String> {
    let ts = jiff::Timestamp::from_millisecond(epoch_ms).ok()?;
    let secs = ts.as_second();
    let millis = ts.subsec_nanosecond().unsigned_abs() / 1_000_000;
    let base = jiff::Timestamp::from_second(secs).ok()?.to_string();
    let prefix = base.strip_suffix('Z').unwrap_or(&base);
    Some(format!("{prefix}.{millis:03}Z"))
}

pub fn evaluate_backup_readiness(
    value: &BackupReadiness,
    now_ms: i64,
    max_age_seconds: i64,
) -> BackupAcceptance {
    let mut reasons = Vec::new();
    let stop = value
        .latest_completed_backup
        .as_ref()
        .and_then(|b| b.timestamp.as_ref())
        .and_then(|t| t.stop)
        .filter(|&s| s > 0);
    let latest_success_at = stop.and_then(|s| format_epoch_millis_iso(s * 1000));
    let freshness_seconds = stop.map(|s| ((now_ms - s * 1000) / 1000).max(0));

    if value.repository_count < 1 {
        reasons.push("backup_repository_missing".to_owned());
    }
    if value.completed_backup_count < 1 || latest_success_at.is_none() {
        reasons.push("completed_backup_missing".to_owned());
    }
    if value.iam_plane_included == Some(false) {
        reasons.push("iam_plane_backup_missing".to_owned());
    }
    if let Some(fresh) = freshness_seconds {
        if fresh > max_age_seconds {
            reasons.push("backup_stale".to_owned());
        }
    }
    if max_age_seconds < 1 {
        reasons.push("invalid_freshness_window".to_owned());
    }

    BackupAcceptance {
        status: if reasons.is_empty() {
            "confirmed".to_owned()
        } else {
            "incomplete".to_owned()
        },
        reasons,
        latest_success_at,
        freshness_seconds,
    }
}

fn read_option(args: &[String], name: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == name).map(|w| w[1].clone())
}

fn load_readiness_document(args: &[String]) -> Result<Value, String> {
    if let Some(input_path) = read_option(args, "--input") {
        let raw = fs::read_to_string(&input_path)
            .map_err(|e| format!("failed to read {input_path}: {e}"))?;
        return serde_json::from_str(&raw).map_err(|e| e.to_string());
    }
    let manager = std::env::var("SUPACLOUD_BACKUP_MANAGER")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join("scripts/lib/backup_manager.sh")
        });
    let out = Command::new(&manager)
        .arg("verify")
        .output()
        .map_err(|e| format!("backup_manager verify failed: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let snippet: String = stderr.trim().chars().take(512).collect();
        return Err(format!("backup_manager verify failed: {snippet}"));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    serde_json::from_str(stdout.trim()).map_err(|e| e.to_string())
}

pub fn run_verify_pigsty_backup_acceptance_cli(args: &[String]) -> Result<(), String> {
    let doc = load_readiness_document(args)?;
    let readiness = parse_backup_readiness(&doc)?;
    let max_age_raw = read_option(args, "--max-age-seconds")
        .or_else(|| std::env::var("SUPACLOUD_BACKUP_MAX_AGE_SECONDS").ok())
        .unwrap_or_else(|| "86400".to_owned());
    let max_age_seconds: i64 = max_age_raw.parse().unwrap_or(-1);
    let now_ms = jiff::Timestamp::now().as_millisecond();
    let result = evaluate_backup_readiness(&readiness, now_ms, max_age_seconds);

    let output = json!({
        "schema": "supacloud.pigsty-backup-acceptance.v1",
        "stanza": readiness.stanza,
        "provider": readiness.provider,
        "checks": {
            "provider_ready": readiness.status == "ready",
            "repository_present": readiness.repository_count > 0,
            "completed_backup_present": readiness.completed_backup_count > 0,
            "backup_fresh": result
                .freshness_seconds
                .is_some_and(|f| f <= max_age_seconds),
            "iam_plane_included": readiness.iam_plane_included.unwrap_or(true),
        },
        "status": result.status,
        "reasons": result.reasons,
        "latest_success_at": result.latest_success_at,
        "freshness_seconds": result.freshness_seconds,
    });
    println!("{}", serde_json::to_string_pretty(&output).unwrap());
    if result.status != "confirmed" {
        std::process::exit(1);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confirms_fresh_pgbackrest_backup_and_flags_stale_or_missing_backups() {
        let valid_doc = json!({
            "schema": "supacloud.backup-readiness.v1",
            "provider": "pigsty.pgbackrest",
            "stanza": "pg-meta",
            "status": "ready",
            "repository_count": 1,
            "completed_backup_count": 2,
            "latest_completed_backup": {
                "label": "20261219-010000F",
                "timestamp": { "start": 1_700_000_000, "stop": 1_700_000_100 }
            }
        });
        let parsed = parse_backup_readiness(&valid_doc).unwrap();
        let confirmed = evaluate_backup_readiness(&parsed, 1_700_000_200_000, 3600);
        assert_eq!(confirmed.status, "confirmed");
        assert!(confirmed.reasons.is_empty());
        assert_eq!(confirmed.freshness_seconds, Some(100));

        let stale = evaluate_backup_readiness(&parsed, 1_700_100_200_000, 3600);
        assert_eq!(stale.status, "incomplete");
        assert_eq!(stale.reasons, vec!["backup_stale".to_owned()]);

        let missing_doc = json!({
            "schema": "supacloud.backup-readiness.v1",
            "provider": "pigsty.pgbackrest",
            "stanza": "pg-meta",
            "status": "ready",
            "repository_count": 1,
            "completed_backup_count": 0,
            "latest_completed_backup": null
        });
        let parsed_missing = parse_backup_readiness(&missing_doc).unwrap();
        let missing = evaluate_backup_readiness(&parsed_missing, 1_700_000_200_000, 3600);
        assert_eq!(missing.status, "incomplete");
        assert_eq!(missing.reasons, vec!["completed_backup_missing".to_owned()]);
    }
}
