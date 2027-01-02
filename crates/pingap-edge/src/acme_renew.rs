//! Shared ACME certificate issuance/renewal helper and background auto-renew loop.

use crate::control_plane::{
    ProjectCertificateSettings, commit_project_config_and_reconcile, iso_timestamp_now,
    normalize_certificate_settings, read_lego_certificate_files,
};
use crate::state_store::store_manual_certificate;
use crate::truth_source::EdgeReconcileCoordinator;
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tracing::{info, warn};
use x509_parser::parse_x509_certificate;
use x509_parser::pem::parse_x509_pem;

pub const DEFAULT_ACME_RENEW_THRESHOLD_DAYS: i64 = 30;
pub const DEFAULT_ACME_RENEW_INTERVAL_SECS: u64 = 6 * 60 * 60;
const MIN_ACME_RENEW_INTERVAL_SECS: u64 = 60;

fn now_unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Parses the leaf X.509 certificate from a PEM chain and returns remaining validity seconds.
pub fn extract_cert_remaining_seconds(cert_pem: &str, now_unix: i64) -> Result<i64, String> {
    let (_, pem) = parse_x509_pem(cert_pem.as_bytes())
        .map_err(|e| format!("failed to parse certificate PEM: {e}"))?;
    let (_, cert) = parse_x509_certificate(&pem.contents)
        .map_err(|e| format!("failed to parse X.509 certificate: {e}"))?;
    let not_after = cert.validity().not_after.timestamp();
    Ok(not_after.saturating_sub(now_unix))
}

/// Returns true when the deployed PEM is absent, unparseable, or expires within `threshold_days`.
pub fn should_renew_certificate(
    cert_pem: Option<&str>,
    now_unix: i64,
    threshold_days: i64,
) -> bool {
    let Some(pem) = cert_pem.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };
    let threshold_secs = threshold_days.saturating_mul(86_400);
    match extract_cert_remaining_seconds(pem, now_unix) {
        Ok(remaining) => remaining < threshold_secs,
        Err(_) => true,
    }
}

/// Determines whether a project's raw `config.certificate` object is eligible for auto-renewal.
pub fn is_cert_eligible_for_auto_renew(
    raw_cert: Option<&Value>,
    settings: &ProjectCertificateSettings,
) -> bool {
    let Some(obj) = raw_cert.and_then(Value::as_object) else {
        return false;
    };
    let explicit_enabled = obj.get("enabled").and_then(Value::as_bool);
    if explicit_enabled == Some(false) {
        return false;
    }
    if !settings.auto_renew {
        return false;
    }
    let raw_mode = obj
        .get("mode")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or(settings.mode.as_str());
    if !matches!(raw_mode, "acme" | "lego") {
        return false;
    }
    if settings.email.trim().is_empty() || settings.domains.is_empty() {
        return false;
    }
    explicit_enabled == Some(true)
        || settings.certificate_id.is_some()
        || matches!(settings.status.as_str(), "deployed" | "expiring")
}

fn read_deployed_cert_pem(
    state_dir: &Path,
    project_ref: &str,
    certificate_id: Option<&str>,
) -> Option<String> {
    let cert_id = certificate_id?.trim();
    if cert_id.is_empty() || cert_id.contains('/') || cert_id.contains("..") {
        return None;
    }
    let path = state_dir
        .join("manual-certs")
        .join(project_ref)
        .join(format!("{cert_id}.crt"));
    std::fs::read_to_string(path).ok()
}

async fn record_issue_error(
    reconciler: &EdgeReconcileCoordinator,
    project_ref: &str,
    settings_obj: &Map<String, Value>,
    mut saved_err: ProjectCertificateSettings,
    err_msg: String,
    output: Option<String>,
) -> (StatusCode, Value) {
    saved_err.status = "error".to_owned();
    saved_err.last_error = Some(
        err_msg
            .chars()
            .rev()
            .take(2000)
            .collect::<String>()
            .chars()
            .rev()
            .collect(),
    );
    let mut err_obj = settings_obj.clone();
    err_obj.insert(
        "certificate".to_owned(),
        serde_json::to_value(&saved_err).unwrap_or_else(|_| json!({})),
    );
    let _ = reconciler
        .write_project_config_json(project_ref, &Value::Object(err_obj))
        .await;
    let payload = match output {
        Some(out) => json!({ "success": false, "message": err_msg, "output": out, "code": "500" }),
        None => json!({ "success": false, "message": err_msg, "code": "500" }),
    };
    (StatusCode::INTERNAL_SERVER_ERROR, payload)
}

/// Shared issuance/renewal flow used by both `/certificate/issue` and the auto-renew loop.
pub async fn issue_or_renew_project_certificate(
    reconciler: &EdgeReconcileCoordinator,
    project_ref: &str,
    current_cfg: &Value,
    settings_obj: &Map<String, Value>,
    mut saved: ProjectCertificateSettings,
    renew: bool,
) -> Result<(ProjectCertificateSettings, String, String), (StatusCode, Value)> {
    if saved.email.trim().is_empty() {
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "success": false, "message": "ACME email is required", "code": "500" }),
        ));
    }
    if saved.domains.is_empty() {
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "success": false, "message": "At least one certificate domain is required", "code": "500" }),
        ));
    }

    let acme_state_dir =
        std::env::var("ACME_STATE_DIR").unwrap_or_else(|_| "/var/lib/supacloud/lego".to_owned());
    let acme_webroot = std::env::var("ACME_HTTP_WEBROOT")
        .unwrap_or_else(|_| "/var/lib/supacloud/acme-challenges".to_owned());
    let explicit_lego_bin = std::env::var("LEGO_BIN")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let _ = std::fs::create_dir_all(&acme_state_dir);
    let _ = std::fs::create_dir_all(&acme_webroot);

    if saved.challenge == "dns-01" {
        if saved.dns_provider.trim().is_empty() {
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "success": false, "message": "DNS provider is required for DNS-01", "code": "500" }),
            ));
        }
        let missing: Vec<String> = saved
            .dns_env
            .iter()
            .filter(|name| {
                std::env::var(name.as_str())
                    .ok()
                    .filter(|v| !v.is_empty())
                    .is_none()
            })
            .cloned()
            .collect();
        if !missing.is_empty() {
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({
                    "success": false,
                    "message": format!("Missing DNS credential environment variables: {}", missing.join(", ")),
                    "code": "500",
                }),
            ));
        }
    }

    let use_native_acme = explicit_lego_bin.is_none() && saved.challenge != "dns-01";
    let (cert_pem, key_pem, output_str) = if use_native_acme {
        match crate::acme_native::issue_certificate_native_http01(
            Path::new(&acme_state_dir),
            Path::new(&acme_webroot),
            &saved.email,
            &saved.domains,
        )
        .await
        {
            Ok(triple) => triple,
            Err(err_msg) => {
                return Err(record_issue_error(
                    reconciler,
                    project_ref,
                    settings_obj,
                    saved,
                    err_msg,
                    None,
                )
                .await);
            }
        }
    } else {
        let lego_bin = explicit_lego_bin.unwrap_or_else(|| "lego".to_owned());
        let mut args = vec![
            "--path".to_owned(),
            acme_state_dir.clone(),
            "--accept-tos".to_owned(),
            "--email".to_owned(),
            saved.email.clone(),
            "--pem".to_owned(),
        ];
        for d in &saved.domains {
            args.push("--domains".to_owned());
            args.push(d.clone());
        }
        if saved.challenge == "dns-01" {
            args.push("--dns".to_owned());
            args.push(saved.dns_provider.clone());
        } else {
            args.push("--http".to_owned());
            args.push("--http.webroot".to_owned());
            args.push(acme_webroot);
        }
        if renew {
            args.push("renew".to_owned());
            args.push("--days".to_owned());
            args.push(DEFAULT_ACME_RENEW_THRESHOLD_DAYS.to_string());
        } else {
            args.push("run".to_owned());
        }

        let cmd_out = tokio::process::Command::new(&lego_bin)
            .args(&args)
            .output()
            .await;
        let output_str = match cmd_out {
            Ok(out) if out.status.success() => format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            )
            .trim()
            .to_owned(),
            Ok(out) => {
                let combined = format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                )
                .trim()
                .to_owned();
                let err_msg = if combined.is_empty() {
                    format!("lego exited with {}", out.status)
                } else {
                    combined.clone()
                };
                return Err(record_issue_error(
                    reconciler,
                    project_ref,
                    settings_obj,
                    saved,
                    err_msg,
                    Some(combined),
                )
                .await);
            }
            Err(e) => {
                let err_msg = format!("failed to execute lego ({lego_bin}): {e}");
                return Err(record_issue_error(
                    reconciler,
                    project_ref,
                    settings_obj,
                    saved,
                    err_msg,
                    None,
                )
                .await);
            }
        };
        match read_lego_certificate_files(Path::new(&acme_state_dir), &saved.domains[0]) {
            Ok((c, k)) => (c, k, output_str),
            Err(err) => {
                return Err(record_issue_error(
                    reconciler,
                    project_ref,
                    settings_obj,
                    saved,
                    err,
                    Some(output_str),
                )
                .await);
            }
        }
    };

    let (cert_id, _, _) = match store_manual_certificate(
        reconciler.state_dir(),
        project_ref,
        &saved.domains,
        &cert_pem,
        &key_pem,
        saved.certificate_id.as_deref(),
    ) {
        Ok(r) => r,
        Err(err) => {
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "success": false, "message": err, "output": output_str, "code": "500" }),
            ));
        }
    };
    reconciler
        .publish_cluster_certificate(project_ref, &cert_id, &saved.domains, &cert_pem, &key_pem)
        .await;

    saved.mode = "lego".to_owned();
    saved.certificate_id = Some(cert_id);
    saved.status = "deployed".to_owned();
    saved.issued_at = Some(iso_timestamp_now());
    saved.last_error = None;
    let mut next_obj = settings_obj.clone();
    next_obj.insert(
        "certificate".to_owned(),
        serde_json::to_value(&saved).unwrap_or_else(|_| json!({})),
    );
    match commit_project_config_and_reconcile(
        reconciler,
        project_ref,
        current_cfg,
        &Value::Object(next_obj),
    )
    .await
    {
        Ok(hash) => Ok((saved, output_str, hash)),
        Err(_) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "success": false, "message": "Failed to persist renewed certificate config", "code": "500" }),
        )),
    }
}

/// Scans active projects and renews any auto-renew ACME/lego certificate within 30 days of expiry.
pub async fn run_acme_auto_renew_pass(reconciler: &EdgeReconcileCoordinator) -> Vec<String> {
    let Some(dsn) = reconciler.database_url() else {
        return Vec::new();
    };
    let (client, connection) = match tokio_postgres::connect(dsn, tokio_postgres::NoTls).await {
        Ok(pair) => pair,
        Err(err) => {
            warn!("ACME auto-renew skipped: postgres connect failed: {err}");
            return Vec::new();
        }
    };
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let rows = match client
        .query(
            "SELECT ref, COALESCE(config, '{}'::jsonb)::text FROM projects WHERE deleted_at IS NULL",
            &[],
        )
        .await
    {
        Ok(rows) => rows,
        Err(err) => {
            warn!("ACME auto-renew skipped: query projects failed: {err}");
            return Vec::new();
        }
    };

    let now_unix = now_unix_seconds();
    let mut applied_hashes = Vec::new();
    for row in rows {
        let project_ref: String = row.get(0);
        let raw_cfg: String = row.get(1);
        let current_cfg: Value =
            serde_json::from_str(&raw_cfg).unwrap_or_else(|_| Value::Object(Map::new()));
        let Some(settings_obj) = current_cfg.as_object() else {
            continue;
        };
        let raw_cert = settings_obj.get("certificate");
        let saved = normalize_certificate_settings(raw_cert, Vec::new());
        if !is_cert_eligible_for_auto_renew(raw_cert, &saved) {
            continue;
        }
        let deployed_pem = read_deployed_cert_pem(
            reconciler.state_dir(),
            &project_ref,
            saved.certificate_id.as_deref(),
        );
        if !should_renew_certificate(
            deployed_pem.as_deref(),
            now_unix,
            DEFAULT_ACME_RENEW_THRESHOLD_DAYS,
        ) {
            continue;
        }
        info!(project_ref = %project_ref, "ACME certificate due for renewal");
        match issue_or_renew_project_certificate(
            reconciler,
            &project_ref,
            &current_cfg,
            settings_obj,
            saved,
            true,
        )
        .await
        {
            Ok((_, _, hash)) => {
                info!(project_ref = %project_ref, hash = %hash, "ACME certificate auto-renewed");
                applied_hashes.push(hash);
            }
            Err((_, payload)) => {
                warn!(project_ref = %project_ref, error = %payload, "ACME certificate auto-renew failed");
            }
        }
    }
    applied_hashes
}

pub fn spawn_acme_auto_renew_loop(
    reconciler: Arc<EdgeReconcileCoordinator>,
    on_applied: Arc<dyn Fn(String) + Send + Sync>,
) {
    let interval_secs = std::env::var("SUPACLOUD_ACME_RENEW_INTERVAL_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|s| s.max(MIN_ACME_RENEW_INTERVAL_SECS))
        .unwrap_or(DEFAULT_ACME_RENEW_INTERVAL_SECS);
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(interval_secs));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Delay first tick so boot-time reconcile settles first.
        ticker.tick().await;
        loop {
            ticker.tick().await;
            for hash in run_acme_auto_renew_pass(&reconciler).await {
                on_applied(hash);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_settings(mode: &str, auto_renew: bool, status: &str) -> ProjectCertificateSettings {
        ProjectCertificateSettings {
            mode: mode.to_owned(),
            challenge: "http-01".to_owned(),
            email: "ops@example.com".to_owned(),
            dns_provider: "cloudflare".to_owned(),
            dns_env: vec!["CLOUDFLARE_DNS_API_TOKEN".to_owned()],
            domains: vec!["api.example.com".to_owned()],
            auto_renew,
            status: status.to_owned(),
            certificate_id: Some("cert-demo".to_owned()),
            issued_at: None,
            last_error: None,
        }
    }

    #[test]
    fn should_renew_when_missing_or_invalid_pem() {
        assert!(should_renew_certificate(None, 1_700_000_000, 30));
        assert!(should_renew_certificate(Some(""), 1_700_000_000, 30));
        assert!(should_renew_certificate(
            Some("not-a-pem"),
            1_700_000_000,
            30
        ));
    }

    #[test]
    fn eligibility_respects_enabled_auto_renew_and_mode() {
        let s = sample_settings("lego", true, "deployed");
        assert!(is_cert_eligible_for_auto_renew(
            Some(&json!({ "mode": "lego", "enabled": true, "auto_renew": true })),
            &s
        ));
        assert!(is_cert_eligible_for_auto_renew(
            Some(&json!({ "mode": "acme", "auto_renew": true })),
            &s
        ));
        assert!(!is_cert_eligible_for_auto_renew(
            Some(&json!({ "mode": "lego", "enabled": false, "auto_renew": true })),
            &s
        ));
        assert!(!is_cert_eligible_for_auto_renew(
            Some(&json!({ "mode": "manual", "auto_renew": true })),
            &sample_settings("manual", true, "deployed")
        ));
        assert!(!is_cert_eligible_for_auto_renew(
            Some(&json!({ "mode": "lego", "auto_renew": false })),
            &sample_settings("lego", false, "deployed")
        ));
    }
}
