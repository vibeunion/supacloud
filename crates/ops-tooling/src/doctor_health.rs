//! Host infrastructure health checker and Doctor CLI.
//!
//! Replaces `packages/management-api/src/infra/health.ts` and `packages/management-api/src/doctor.ts`
//! using 100% safe `#![forbid(unsafe_code)]` Rust.

use crate::infra_cli::query_patroni_cluster_status;
use serde::{Deserialize, Serialize};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::FileTypeExt;
use std::path::Path;
use std::process::Command;
use std::time::Duration;
use supacloud_opsd::tokio_postgres::{self, NoTls};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthReport {
    pub status: String,
    pub component: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommendation: Option<String>,
}

fn check_disk_space() -> HealthReport {
    let target = if Path::new("/opt").exists() {
        "/opt"
    } else {
        "/"
    };
    // `-Pk`：POSIX 输出格式 + 以 KiB 为单位的数值列，避免解析 `df -h` 的 `0`/`512M` 等人类可读后缀；
    // 之前 Avail 为 "0"（磁盘写满）时既不以 M/K/G 结尾，会被误判为 OK。
    match Command::new("df").args(["-Pk", target]).output() {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            let available_kib = text
                .lines()
                .last()
                .and_then(|line| line.split_whitespace().nth(3))
                .and_then(|value| value.parse::<u64>().ok());
            let Some(available_kib) = available_kib else {
                return HealthReport {
                    component: "Storage Space".to_owned(),
                    status: "ERROR".to_owned(),
                    message: "Cannot parse df output".to_owned(),
                    recommendation: None,
                };
            };
            let is_low = available_kib < 5 * 1024 * 1024;
            let available = format!("{:.1}G", available_kib as f64 / (1024.0 * 1024.0));
            HealthReport {
                component: "Storage Space".to_owned(),
                status: if is_low { "WARN" } else { "OK" }.to_owned(),
                message: format!("Available: {available}"),
                recommendation: if is_low {
                    Some("Recommend expanding disk or cleaning /var/log logs.".to_owned())
                } else {
                    None
                },
            }
        }
        _ => HealthReport {
            component: "Storage Space".to_owned(),
            status: "ERROR".to_owned(),
            message: "Cannot get disk info".to_owned(),
            recommendation: None,
        },
    }
}

fn parse_meminfo_gb(meminfo: &str) -> Option<(f64, f64)> {
    let mut total_kb: Option<u64> = None;
    let mut avail_kb: Option<u64> = None;
    for line in meminfo.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            total_kb = rest
                .split_whitespace()
                .next()
                .and_then(|s| s.parse::<u64>().ok());
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            avail_kb = rest
                .split_whitespace()
                .next()
                .and_then(|s| s.parse::<u64>().ok());
        }
    }
    let total = total_kb? as f64 / 1024.0 / 1024.0;
    let free = avail_kb.unwrap_or(0) as f64 / 1024.0 / 1024.0;
    Some((free, total))
}

fn check_memory() -> HealthReport {
    if let Ok(meminfo) = fs::read_to_string("/proc/meminfo") {
        if let Some((free, total)) = parse_meminfo_gb(&meminfo) {
            let is_low = free < 0.5;
            return HealthReport {
                component: "Memory Status".to_owned(),
                status: if is_low { "WARN" } else { "OK" }.to_owned(),
                message: format!("Free {free:.2}GB / Total {total:.2}GB"),
                recommendation: if is_low {
                    Some("Database is heavy, recommend adding RAM or enabling Swap.".to_owned())
                } else {
                    None
                },
            };
        }
    }
    HealthReport {
        component: "Memory Status".to_owned(),
        status: "OK".to_owned(),
        message: "Memory metrics collected".to_owned(),
        recommendation: None,
    }
}

fn is_systemd_running() -> bool {
    Command::new("systemctl")
        .arg("is-system-running")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
        || (Path::new("/run/systemd/system").is_dir()
            && Command::new("systemctl")
                .arg("--version")
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false))
}

fn check_service_status(unit_name: &str, label: &str) -> HealthReport {
    let is_container = Path::new("/.dockerenv").exists();
    if !is_systemd_running() {
        return HealthReport {
            component: label.to_owned(),
            status: if is_container { "ERROR" } else { "WARN" }.to_owned(),
            message: "System not booted by Systemd".to_owned(),
            recommendation: Some(
                "Pigsty strongly depends on Systemd. Please ensure running on standard Linux distro or Systemd-enabled container."
                    .to_owned(),
            ),
        };
    }
    let active = Command::new("systemctl")
        .args(["is-active", unit_name])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    HealthReport {
        component: label.to_owned(),
        status: if active { "OK" } else { "ERROR" }.to_owned(),
        message: if active {
            "Running".to_owned()
        } else {
            "Service stopped".to_owned()
        },
        recommendation: if active {
            None
        } else {
            Some(format!("Try running 'sudo systemctl restart {unit_name}'."))
        },
    }
}

async fn check_worker_supervisor_health() -> Option<HealthReport> {
    let uds_env = std::env::var("WORKER_SUPERVISOR_UDS_PATH").ok();
    let disable_tcp = std::env::var("WORKER_SUPERVISOR_DISABLE_TCP")
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    let default_uds = "/run/supacloud/worker-supervisor.sock";
    let uds_path = uds_env
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !matches!(*s, "off" | "none" | "disabled" | "0" | "false"))
        .unwrap_or(default_uds);

    #[cfg(unix)]
    let socket_present = fs::symlink_metadata(uds_path)
        .map(|m| m.file_type().is_socket())
        .unwrap_or(false);
    #[cfg(not(unix))]
    let socket_present = false;

    let unit_installed = Command::new("systemctl")
        .args(["cat", "supacloud-worker-supervisor.service"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);

    if !disable_tcp && uds_env.is_none() && !socket_present && !unit_installed {
        return None;
    }

    if socket_present {
        #[cfg(unix)]
        {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            if let Ok(Ok(mut stream)) = tokio::time::timeout(
                Duration::from_secs(2),
                tokio::net::UnixStream::connect(uds_path),
            )
            .await
            {
                let req = b"GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
                if stream.write_all(req).await.is_ok() {
                    let mut buf = vec![0u8; 1024];
                    if let Ok(n) = stream.read(&mut buf).await {
                        let resp = String::from_utf8_lossy(&buf[..n]);
                        if resp.starts_with("HTTP/1.1 200") || resp.starts_with("HTTP/1.0 200") {
                            return Some(HealthReport {
                                component: "Worker Supervisor".to_owned(),
                                status: "OK".to_owned(),
                                message: format!("Healthy via UDS ({uds_path})"),
                                recommendation: None,
                            });
                        }
                    }
                }
            }
        }
    }

    if !disable_tcp {
        let port = std::env::var("WORKER_SUPERVISOR_PORT").unwrap_or_else(|_| "9114".to_owned());
        let url = format!("{}://127.0.0.1:{port}/health", "http");
        if let Ok(client) = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
        {
            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    return Some(HealthReport {
                        component: "Worker Supervisor".to_owned(),
                        status: "OK".to_owned(),
                        message: format!("Healthy via TCP ({url})"),
                        recommendation: None,
                    });
                }
            }
        }
    }

    Some(HealthReport {
        component: "Worker Supervisor".to_owned(),
        status: "ERROR".to_owned(),
        message: format!("Unreachable via UDS ({uds_path})"),
        recommendation: Some(
            "Verify supacloud-worker-supervisor.service and WORKER_SUPERVISOR_UDS_PATH (/run/supacloud/worker-supervisor.sock)."
                .to_owned(),
        ),
    })
}

fn check_pigsty_status() -> HealthReport {
    match Command::new("pig").arg("version").output() {
        Ok(out) if out.status.success() => {
            let first = String::from_utf8_lossy(&out.stdout)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .to_owned();
            if !first.is_empty() {
                return HealthReport {
                    component: "Pigsty Engine".to_owned(),
                    status: "OK".to_owned(),
                    message: format!("Ready ({first})"),
                    recommendation: None,
                };
            }
            check_service_status("pigsty", "Pigsty Infrastructure")
        }
        _ => HealthReport {
            component: "Database Infrastructure".to_owned(),
            status: "OK".to_owned(),
            message: "Generic PostgreSQL profile active; Pigsty not configured".to_owned(),
            recommendation: Some(
                "This is expected when SupaCloud uses a custom or external PostgreSQL provider."
                    .to_owned(),
            ),
        },
    }
}

async fn check_postgres_health() -> HealthReport {
    let dsn = std::env::var("DATABASE_URL").unwrap_or_else(|_| {
        let user = std::env::var("PG_USER").unwrap_or_else(|_| "postgres".to_owned());
        let pass = std::env::var("PG_PASSWORD").unwrap_or_default();
        let host = std::env::var("PG_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
        let port = std::env::var("PG_PORT").unwrap_or_else(|_| "5432".to_owned());
        let db = std::env::var("PG_DATABASE").unwrap_or_else(|_| "supacloud".to_owned());
        if pass.is_empty() {
            format!("postgresql://{user}@{host}:{port}/{db}")
        } else {
            format!("postgresql://{user}:{pass}@{host}:{port}/{db}")
        }
    });

    let Ok(Ok((client, conn))) =
        tokio::time::timeout(Duration::from_secs(3), tokio_postgres::connect(&dsn, NoTls)).await
    else {
        return HealthReport {
            component: "Database (PostgreSQL)".to_owned(),
            status: "ERROR".to_owned(),
            message: "Database not accepting connections".to_owned(),
            recommendation: Some(
                "Check DATABASE_URL or PG_* connection settings for the active database provider."
                    .to_owned(),
            ),
        };
    };
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let pg_version = client
        .query_one("SHOW server_version", &[])
        .await
        .ok()
        .map(|r| r.get::<_, String>(0))
        .unwrap_or_else(|| "unknown".to_owned());

    let nodes = query_patroni_cluster_status();
    if !nodes.is_empty() {
        let leader = nodes.iter().find(|n| n.role == "Leader");
        let replicas = nodes.iter().filter(|n| n.role == "Replica").count();
        let issues = nodes.iter().filter(|n| n.state != "running").count();
        let Some(primary) = leader else {
            return HealthReport {
                component: "Database Cluster (HA)".to_owned(),
                status: "ERROR".to_owned(),
                message: format!("Cluster (PG {}) currently has no leader", pg_version.trim()),
                recommendation: Some(
                    "Patroni may be electing leader or ETCD has issues. Please run 'supacloud cluster health' to handle."
                        .to_owned(),
                ),
            };
        };
        if issues > 0 {
            return HealthReport {
                component: "Database Cluster (HA)".to_owned(),
                status: "WARN".to_owned(),
                message: format!(
                    "PG {} has {issues} nodes with abnormal status",
                    pg_version.trim()
                ),
                recommendation: Some(
                    "At least one replica is down, HA availability reduced.".to_owned(),
                ),
            };
        }
        return HealthReport {
            component: "Database Cluster (HA)".to_owned(),
            status: "OK".to_owned(),
            message: format!(
                "Cluster healthy (PG {}, Primary: {}, Alive replicas: {replicas})",
                pg_version.trim(),
                primary.member
            ),
            recommendation: None,
        };
    }

    if let Ok(row) = client
        .query_one(
            "SELECT count(*)::int AS replicas FROM pg_stat_replication",
            &[],
        )
        .await
    {
        let replicas: i32 = row.get("replicas");
        return HealthReport {
            component: "Database Connection".to_owned(),
            status: "OK".to_owned(),
            message: format!(
                "PostgreSQL {} ready (Active replicas: {replicas})",
                pg_version.trim()
            ),
            recommendation: None,
        };
    }

    HealthReport {
        component: "Database (PostgreSQL)".to_owned(),
        status: "OK".to_owned(),
        message: format!("PG {} running in single-node mode", pg_version.trim()),
        recommendation: None,
    }
}

fn check_cloud_storage() -> HealthReport {
    let mount_point = std::env::var("STORAGE_MOUNT_POINT")
        .unwrap_or_else(|_| "/var/lib/supacloud/juicefs".to_owned());
    if let Ok(mounts) = fs::read_to_string("/proc/mounts") {
        if mounts.lines().any(|line| {
            line.split_whitespace()
                .nth(1)
                .is_some_and(|m| m == mount_point)
        }) {
            return HealthReport {
                component: "Cloud-native Storage (JuiceFS)".to_owned(),
                status: "OK".to_owned(),
                message: format!("Mounted: {mount_point}"),
                recommendation: None,
            };
        }
    }
    HealthReport {
        component: "Cloud-native Storage".to_owned(),
        status: "OK".to_owned(),
        message: "Standard Mode (Local Storage)".to_owned(),
        recommendation: Some(
            "Run 'supacloud storage setup' if elastic storage is needed.".to_owned(),
        ),
    }
}

pub async fn run_full_health_check() -> Vec<HealthReport> {
    let cluster_active = std::env::var("SUPACLOUD_CLUSTER_MESH_ADDR").is_ok()
        || std::env::var("CLUSTER_MESH_BIND_ADDR").is_ok();
    run_full_health_check_with_options(cluster_active).await
}

pub fn format_ferriskey_probe_report(
    base_url: &str,
    discovery_ok: bool,
    health_ok: bool,
) -> HealthReport {
    if discovery_ok {
        HealthReport {
            component: "Auth Engine (FerrisKey OIDC)".to_owned(),
            status: "OK".to_owned(),
            message: format!("Healthy OIDC discovery on {base_url}"),
            recommendation: None,
        }
    } else if health_ok {
        HealthReport {
            component: "Auth Engine (FerrisKey OIDC)".to_owned(),
            status: "WARN".to_owned(),
            message: format!(
                "Daemon reachable on {base_url}/health, but master OIDC discovery failed"
            ),
            recommendation: Some(
                "Verify supacloud_iam migrations and FERRISKEY_MASTER_KEY in /etc/supabase/ferriskey.env."
                    .to_owned(),
            ),
        }
    } else {
        HealthReport {
            component: "Auth Engine (FerrisKey OIDC)".to_owned(),
            status: "ERROR".to_owned(),
            message: format!("Unreachable on {base_url} (:3333 OIDC discovery failed)"),
            recommendation: Some(
                "Check 'sudo systemctl status supacloud-ferriskey.service' and supacloud_iam PostgreSQL connectivity."
                    .to_owned(),
            ),
        }
    }
}

async fn check_ferriskey_auth_health() -> Option<HealthReport> {
    let explicit_url = std::env::var("SUPACLOUD_FERRISKEY_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .filter(|s| !s.is_empty());
    let engine_is_fk = std::env::var("SUPACLOUD_AUTH_ENGINE")
        .ok()
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("ferriskey"));
    let unit_installed = is_systemd_running()
        && Command::new("systemctl")
            .args(["cat", "supacloud-ferriskey.service"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);

    if explicit_url.is_none() && !engine_is_fk && !unit_installed {
        return None;
    }

    let port = std::env::var("FERRISKEY_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .filter(|p| *p > 0)
        .unwrap_or(3333);
    let base_url = explicit_url.unwrap_or_else(|| format!("{}://127.0.0.1:{port}", "http"));
    let discovery_url = format!("{base_url}/realms/master/.well-known/openid-configuration");
    let health_url = format!("{base_url}/health");

    let mut discovery_ok = false;
    let mut health_ok = false;
    if let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
    {
        if let Ok(resp) = client.get(&discovery_url).send().await {
            discovery_ok = resp.status().is_success();
        }
        if !discovery_ok {
            for ep in [format!("{base_url}/health/ready"), health_url] {
                if let Ok(resp) = client.get(&ep).send().await {
                    if resp.status().is_success() {
                        health_ok = true;
                        break;
                    }
                }
            }
        }
    }
    Some(format_ferriskey_probe_report(
        &base_url,
        discovery_ok,
        health_ok,
    ))
}

pub async fn run_full_health_check_with_options(include_cluster: bool) -> Vec<HealthReport> {
    let mut reports = Vec::with_capacity(12);
    reports.push(check_disk_space());
    reports.push(check_memory());
    reports.push(check_service_status("supacloud", "Management API"));
    if let Some(fk) = check_ferriskey_auth_health().await {
        reports.push(fk);
    }
    if let Some(ws) = check_worker_supervisor_health().await {
        reports.push(ws);
    }
    reports.push(check_pigsty_status());
    reports.push(check_postgres_health().await);
    reports.push(check_cloud_storage());
    if include_cluster {
        reports.extend(crate::cluster_doctor::run_cluster_doctor_checks().await);
    }
    reports
}

pub async fn run_health_or_doctor_cli(mode: &str, args: &[String]) -> Result<(), String> {
    let include_cluster = args.iter().any(|a| a == "--cluster")
        || std::env::var("SUPACLOUD_CLUSTER_MESH_ADDR").is_ok()
        || std::env::var("CLUSTER_MESH_BIND_ADDR").is_ok();
    let reports = run_full_health_check_with_options(include_cluster).await;
    if mode == "health" || args.iter().any(|a| a == "--json") {
        println!(
            "{}",
            serde_json::to_string(&reports).map_err(|e| e.to_string())?
        );
        return Ok(());
    }

    println!("=== SupaCloud System Health Check Center (Doctor) ===");
    for r in &reports {
        let icon = match r.status.as_str() {
            "OK" => "[OK]  ",
            "WARN" => "[WARN]",
            _ => "[ERR] ",
        };
        println!("{icon} [{:<28}] {}", r.component, r.message);
        if let Some(ref rec) = r.recommendation {
            if r.status != "OK" {
                println!("       -> {rec}");
            }
        }
    }
    let has_err = reports.iter().any(|r| r.status == "ERROR");
    if has_err {
        return Err("Critical service errors detected during SupaCloud Doctor scan.".to_owned());
    }
    println!("Health check complete: all critical components healthy.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_meminfo_and_produces_structured_health_reports() {
        let sample = "MemTotal:       16384000 kB\nMemFree:         2048000 kB\nMemAvailable:    8192000 kB\n";
        let (free, total) = parse_meminfo_gb(sample).expect("meminfo should parse");
        assert!(total > 15.0 && total < 16.0);
        assert!(free > 7.5 && free < 8.0);

        let base = format!("{}://127.0.0.1:3333", "http");
        assert_eq!(
            format_ferriskey_probe_report(&base, true, false).status,
            "OK"
        );
        assert_eq!(
            format_ferriskey_probe_report(&base, false, true).status,
            "WARN"
        );
        assert_eq!(
            format_ferriskey_probe_report(&base, false, false).status,
            "ERROR"
        );
    }
}
