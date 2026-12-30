//! Real-host Gates 2–4 Production Acceptance Runner (`supacloud-platformd production-gate-runner`).
//!
//! Produces schema-validated `supacloud.production-gate-receipt.v1` JSON receipts and
//! refuses to inflate loopback/test endpoints into `accepted_online`.

use crate::backup_acceptance::{evaluate_backup_readiness, parse_backup_readiness};
use crate::control_plane_safety::validate_safety_receipt_json;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::time::Duration;
use url::Url;

pub const PRODUCTION_GATE_RECEIPT_SCHEMA: &str = "supacloud.production-gate-receipt.v1";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GateCheckResult {
    pub name: String,
    pub passed: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProductionGateReceipt {
    pub schema: String,
    pub gate: String,
    pub status: String,
    pub evidence_state: String,
    pub recorded_at: String,
    pub completed_at_epoch_seconds: i64,
    pub passed: bool,
    pub checks: Vec<GateCheckResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rpo_seconds: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rto_seconds: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

fn is_local_or_synthetic_host(host: &str) -> bool {
    let h = host
        .trim()
        .trim_matches('[')
        .trim_matches(']')
        .to_ascii_lowercase();
    h == "127.0.0.1"
        || h == "::1"
        || h == "localhost"
        || h.ends_with(".localhost")
        || h.ends_with(".test")
        || h.ends_with(".local")
        || h.ends_with(".example")
        || h.ends_with(".invalid")
}

pub fn classify_host_evidence_state(urls: &[&str], all_passed: bool) -> &'static str {
    if !all_passed {
        return "incomplete";
    }
    let synthetic = urls.iter().any(|raw| {
        Url::parse(raw)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned))
            .is_none_or(|h| is_local_or_synthetic_host(&h))
    });
    if synthetic {
        "locally_verified"
    } else {
        "accepted_online"
    }
}

fn build_client_for_urls(urls: &[&str]) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(15));
    for raw in urls {
        if let Ok(url) = Url::parse(raw) {
            if let Some(host) = url.host_str() {
                if host.to_ascii_lowercase().ends_with(".localhost") {
                    let port = url.port_or_known_default().unwrap_or(80);
                    builder =
                        builder.resolve(host, std::net::SocketAddr::from(([127, 0, 0, 1], port)));
                }
            }
        }
    }
    builder.build().map_err(|e| e.to_string())
}

fn join_url(base: &str, path: &str) -> String {
    format!("{}{}", base.trim_end_matches('/'), path)
}

async fn get_status(
    client: &reqwest::Client,
    base: &str,
    path: &str,
    api_key: Option<&str>,
) -> Result<(u16, String), String> {
    let mut req = client.get(join_url(base, path));
    if let Some(key) = api_key.filter(|k| !k.is_empty()) {
        req = req.header("apikey", key).bearer_auth(key);
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    Ok((status, body))
}

async fn run_cross_tenant_isolation_checks(
    client: &reqwest::Client,
    project_a_url: &str,
    project_a_key: &str,
    project_b_url: &str,
    project_b_key: &str,
    probe_path: &str,
) -> Vec<GateCheckResult> {
    let mut checks = Vec::new();
    match get_status(client, project_a_url, probe_path, Some(project_a_key)).await {
        Ok((code, _)) => checks.push(GateCheckResult {
            name: "tenant_a_self_access".to_owned(),
            passed: (200..300).contains(&code),
            detail: format!("GET {probe_path} -> HTTP {code}"),
        }),
        Err(e) => checks.push(GateCheckResult {
            name: "tenant_a_self_access".to_owned(),
            passed: false,
            detail: e,
        }),
    }
    match get_status(client, project_b_url, probe_path, Some(project_b_key)).await {
        Ok((code, _)) => checks.push(GateCheckResult {
            name: "tenant_b_self_access".to_owned(),
            passed: (200..300).contains(&code),
            detail: format!("GET {probe_path} -> HTTP {code}"),
        }),
        Err(e) => checks.push(GateCheckResult {
            name: "tenant_b_self_access".to_owned(),
            passed: false,
            detail: e,
        }),
    }

    let mut deny_paths = vec![probe_path];
    for p in ["/storage/v1/bucket", "/functions/v1/_health"] {
        if p != probe_path {
            deny_paths.push(p);
        }
    }
    for p in deny_paths {
        match get_status(client, project_b_url, p, Some(project_a_key)).await {
            Ok((code, _)) => checks.push(GateCheckResult {
                name: format!("deny_a_to_b:{p}"),
                passed: matches!(code, 401 | 403),
                detail: format!("cross-tenant HTTP {code}"),
            }),
            Err(e) => checks.push(GateCheckResult {
                name: format!("deny_a_to_b:{p}"),
                passed: false,
                detail: e,
            }),
        }
        match get_status(client, project_a_url, p, Some(project_b_key)).await {
            Ok((code, _)) => checks.push(GateCheckResult {
                name: format!("deny_b_to_a:{p}"),
                passed: matches!(code, 401 | 403),
                detail: format!("cross-tenant HTTP {code}"),
            }),
            Err(e) => checks.push(GateCheckResult {
                name: format!("deny_b_to_a:{p}"),
                passed: false,
                detail: e,
            }),
        }
    }
    checks
}

fn finalize_receipt(
    gate: &str,
    urls: &[&str],
    checks: Vec<GateCheckResult>,
    rpo_seconds: Option<i64>,
    rto_seconds: Option<i64>,
    metadata: Option<Value>,
) -> ProductionGateReceipt {
    let passed = !checks.is_empty() && checks.iter().all(|c| c.passed);
    let now = jiff::Timestamp::now();
    ProductionGateReceipt {
        schema: PRODUCTION_GATE_RECEIPT_SCHEMA.to_owned(),
        gate: gate.to_owned(),
        status: if passed { "confirmed" } else { "failed" }.to_owned(),
        evidence_state: classify_host_evidence_state(urls, passed).to_owned(),
        recorded_at: now.to_string(),
        completed_at_epoch_seconds: now.as_second(),
        passed,
        checks,
        rpo_seconds,
        rto_seconds,
        metadata,
    }
}

pub struct Gate2Input<'a> {
    pub api_url: &'a str,
    pub project_a_ref: &'a str,
    pub project_a_url: &'a str,
    pub project_a_key: &'a str,
    pub project_b_ref: &'a str,
    pub project_b_url: &'a str,
    pub project_b_key: &'a str,
    pub admin_token: Option<&'a str>,
    pub probe_path: &'a str,
}

pub async fn run_gate2(input: Gate2Input<'_>) -> Result<ProductionGateReceipt, String> {
    let client = build_client_for_urls(&[input.api_url, input.project_a_url, input.project_b_url])?;
    let mut checks = Vec::new();

    match get_status(&client, input.api_url, "/health", None).await {
        Ok((code, body)) => {
            let status_ok = serde_json::from_str::<Value>(&body)
                .ok()
                .and_then(|v| v.get("status").and_then(Value::as_str).map(str::to_owned))
                .as_deref()
                == Some("ok");
            checks.push(GateCheckResult {
                name: "control_plane_health".to_owned(),
                passed: code == 200 && status_ok,
                detail: format!("GET /health -> HTTP {code}"),
            });
        }
        Err(e) => checks.push(GateCheckResult {
            name: "control_plane_health".to_owned(),
            passed: false,
            detail: e,
        }),
    }

    match get_status(&client, input.api_url, "/version", None).await {
        Ok((code, body)) => {
            let pg_ok = serde_json::from_str::<Value>(&body)
                .ok()
                .and_then(|v| {
                    v.get("postgres_baseline")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .as_deref()
                == Some("19");
            checks.push(GateCheckResult {
                name: "control_plane_pg19_baseline".to_owned(),
                passed: code == 200 && pg_ok,
                detail: format!("GET /version -> HTTP {code}, pg19={pg_ok}"),
            });
        }
        Err(e) => checks.push(GateCheckResult {
            name: "control_plane_pg19_baseline".to_owned(),
            passed: false,
            detail: e,
        }),
    }

    checks.extend(
        run_cross_tenant_isolation_checks(
            &client,
            input.project_a_url,
            input.project_a_key,
            input.project_b_url,
            input.project_b_key,
            input.probe_path,
        )
        .await,
    );

    if let Some(tok) = input.admin_token.filter(|s| !s.is_empty()) {
        match get_status(
            &client,
            input.api_url,
            "/v1/system/cluster-login-audit",
            Some(tok),
        )
        .await
        {
            Ok((code, body)) => {
                let no_raw_pw = !body.to_ascii_lowercase().contains("\"password\"")
                    && !body.to_ascii_lowercase().contains("db_password");
                checks.push(GateCheckResult {
                    name: "cluster_login_audit_no_secret_leak".to_owned(),
                    passed: code == 200 && no_raw_pw,
                    detail: format!("HTTP {code}, redacted={no_raw_pw}"),
                });
            }
            Err(e) => checks.push(GateCheckResult {
                name: "cluster_login_audit_no_secret_leak".to_owned(),
                passed: false,
                detail: e,
            }),
        }
    }

    Ok(finalize_receipt(
        "gate2",
        &[input.api_url, input.project_a_url, input.project_b_url],
        checks,
        None,
        None,
        Some(json!({
            "project_a_ref": input.project_a_ref,
            "project_b_ref": input.project_b_ref,
        })),
    ))
}

pub struct Gate3Input<'a> {
    pub api_url: &'a str,
    pub before_version: &'a str,
    pub expected_version: &'a str,
    pub safety_receipt_json: &'a str,
    pub project_a_url: &'a str,
    pub project_a_key: &'a str,
    pub probe_path: &'a str,
}

pub async fn run_gate3(input: Gate3Input<'_>) -> Result<ProductionGateReceipt, String> {
    let client = build_client_for_urls(&[input.api_url, input.project_a_url])?;
    let mut checks = Vec::new();

    match validate_safety_receipt_json(input.safety_receipt_json) {
        Ok(ev) => checks.push(GateCheckResult {
            name: "pre_upgrade_safety_receipt".to_owned(),
            passed: true,
            detail: format!("backup_id={} bytes={}", ev.backup_id, ev.bytes),
        }),
        Err(e) => checks.push(GateCheckResult {
            name: "pre_upgrade_safety_receipt".to_owned(),
            passed: false,
            detail: e,
        }),
    }

    let version_changed = input.before_version != input.expected_version;
    checks.push(GateCheckResult {
        name: "version_transition_distinct".to_owned(),
        passed: version_changed,
        detail: format!("{} -> {}", input.before_version, input.expected_version),
    });

    match get_status(&client, input.api_url, "/health", None).await {
        Ok((code, _)) => checks.push(GateCheckResult {
            name: "post_upgrade_health".to_owned(),
            passed: code == 200,
            detail: format!("GET /health -> HTTP {code}"),
        }),
        Err(e) => checks.push(GateCheckResult {
            name: "post_upgrade_health".to_owned(),
            passed: false,
            detail: e,
        }),
    }

    match get_status(&client, input.api_url, "/version", None).await {
        Ok((code, body)) => {
            let observed = serde_json::from_str::<Value>(&body)
                .ok()
                .and_then(|v| v.get("version").and_then(Value::as_str).map(str::to_owned))
                .unwrap_or_default();
            checks.push(GateCheckResult {
                name: "post_upgrade_version_match".to_owned(),
                passed: code == 200 && observed == input.expected_version,
                detail: format!(
                    "observed='{observed}' expected='{}'",
                    input.expected_version
                ),
            });
        }
        Err(e) => checks.push(GateCheckResult {
            name: "post_upgrade_version_match".to_owned(),
            passed: false,
            detail: e,
        }),
    }

    match get_status(
        &client,
        input.project_a_url,
        input.probe_path,
        Some(input.project_a_key),
    )
    .await
    {
        Ok((code, _)) => checks.push(GateCheckResult {
            name: "live_tenant_post_upgrade_traffic".to_owned(),
            passed: (200..300).contains(&code),
            detail: format!("GET {} -> HTTP {code}", input.probe_path),
        }),
        Err(e) => checks.push(GateCheckResult {
            name: "live_tenant_post_upgrade_traffic".to_owned(),
            passed: false,
            detail: e,
        }),
    }

    Ok(finalize_receipt(
        "gate3",
        &[input.api_url, input.project_a_url],
        checks,
        None,
        None,
        Some(json!({
            "before_version": input.before_version,
            "expected_version": input.expected_version,
        })),
    ))
}

pub struct Gate4Input<'a> {
    pub source_host: &'a str,
    pub recovery_api_url: &'a str,
    pub backup_readiness_json: &'a str,
    pub rpo_seconds: i64,
    pub rto_seconds: i64,
    pub project_a_url: &'a str,
    pub project_a_key: &'a str,
    pub project_b_url: &'a str,
    pub project_b_key: &'a str,
    pub probe_path: &'a str,
    pub max_backup_age_seconds: i64,
}

pub async fn run_gate4(input: Gate4Input<'_>) -> Result<ProductionGateReceipt, String> {
    let recovery_host = Url::parse(input.recovery_api_url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .ok_or_else(|| "invalid --recovery-api-url".to_owned())?;
    if recovery_host.eq_ignore_ascii_case(input.source_host.trim()) {
        return Err(
            "Gate 4 recovery target host must differ from --source-host (independent environment required)"
                .to_owned(),
        );
    }

    let client = build_client_for_urls(&[
        input.recovery_api_url,
        input.project_a_url,
        input.project_b_url,
    ])?;
    let mut checks = Vec::new();
    checks.push(GateCheckResult {
        name: "independent_recovery_host".to_owned(),
        passed: true,
        detail: format!("source='{}' recovery='{recovery_host}'", input.source_host),
    });

    match serde_json::from_str::<Value>(input.backup_readiness_json)
        .map_err(|e| e.to_string())
        .and_then(|v| parse_backup_readiness(&v))
    {
        Ok(readiness) => {
            let eval = evaluate_backup_readiness(
                &readiness,
                jiff::Timestamp::now().as_millisecond(),
                input.max_backup_age_seconds,
            );
            checks.push(GateCheckResult {
                name: "backup_readiness_verified".to_owned(),
                passed: eval.status == "confirmed",
                detail: format!("status={} reasons={:?}", eval.status, eval.reasons),
            });
        }
        Err(e) => checks.push(GateCheckResult {
            name: "backup_readiness_verified".to_owned(),
            passed: false,
            detail: e,
        }),
    }

    checks.push(GateCheckResult {
        name: "measured_rpo_rto_positive".to_owned(),
        passed: input.rpo_seconds >= 0 && input.rto_seconds > 0,
        detail: format!("rpo={}s rto={}s", input.rpo_seconds, input.rto_seconds),
    });

    match get_status(&client, input.recovery_api_url, "/health", None).await {
        Ok((code, _)) => checks.push(GateCheckResult {
            name: "recovery_control_plane_health".to_owned(),
            passed: code == 200,
            detail: format!("GET /health -> HTTP {code}"),
        }),
        Err(e) => checks.push(GateCheckResult {
            name: "recovery_control_plane_health".to_owned(),
            passed: false,
            detail: e,
        }),
    }

    checks.extend(
        run_cross_tenant_isolation_checks(
            &client,
            input.project_a_url,
            input.project_a_key,
            input.project_b_url,
            input.project_b_key,
            input.probe_path,
        )
        .await,
    );

    Ok(finalize_receipt(
        "gate4",
        &[
            input.recovery_api_url,
            input.project_a_url,
            input.project_b_url,
        ],
        checks,
        Some(input.rpo_seconds),
        Some(input.rto_seconds),
        Some(json!({
            "source_host": input.source_host,
            "recovery_host": recovery_host,
        })),
    ))
}

pub struct RealtimeTrafficInput<'a> {
    pub realtime_url: &'a str,
    pub fallback_metrics_url: Option<&'a str>,
    pub min_rust_upgrades: u64,
}

fn parse_prom_metric_u64(metrics_body: &str, metric_name: &str) -> Option<u64> {
    for raw_line in metrics_body.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some(rest) = line.strip_prefix(metric_name) else {
            continue;
        };
        let value_token = if rest.starts_with('{') {
            let Some((_labels, after)) = rest.split_once('}') else {
                continue;
            };
            after.split_whitespace().next()
        } else if rest.starts_with(char::is_whitespace) {
            rest.split_whitespace().next()
        } else {
            None
        };
        if let Some(tok) = value_token {
            if let Ok(parsed) = tok.parse::<u64>() {
                return Some(parsed);
            }
            if let Ok(parsed_f) = tok.parse::<f64>() {
                if parsed_f.is_finite() && parsed_f >= 0.0 {
                    return Some(parsed_f as u64);
                }
            }
        }
    }
    None
}

pub async fn run_realtime_traffic(
    input: RealtimeTrafficInput<'_>,
) -> Result<ProductionGateReceipt, String> {
    let mut target_urls = vec![input.realtime_url];
    if let Some(fb) = input.fallback_metrics_url.filter(|s| !s.is_empty()) {
        target_urls.push(fb);
    }
    let client = build_client_for_urls(&target_urls)?;
    let mut checks = Vec::new();

    let mut engine_is_rust = false;
    let mut active_connections: u64 = 0;
    let mut health_upgrades: Option<u64> = None;

    match get_status(&client, input.realtime_url, "/health", None).await {
        Ok((code, body)) => {
            let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let engine = parsed
                .get("engine")
                .and_then(Value::as_str)
                .unwrap_or_default();
            engine_is_rust = code == 200 && engine == "supacloud-realtime-gateway/rust";
            active_connections = parsed
                .get("connections")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            health_upgrades = parsed.get("ws_upgrades_total").and_then(Value::as_u64);
            checks.push(GateCheckResult {
                name: "realtime_rust_engine_health".to_owned(),
                passed: engine_is_rust,
                detail: format!("HTTP {code} engine={engine}"),
            });
        }
        Err(e) => checks.push(GateCheckResult {
            name: "realtime_rust_engine_health".to_owned(),
            passed: false,
            detail: e,
        }),
    }

    let mut rust_upgrades: u64 = health_upgrades.unwrap_or(0);
    match get_status(&client, input.realtime_url, "/metrics", None).await {
        Ok((code, body)) => {
            let prom_conns = parse_prom_metric_u64(&body, "supacloud_realtime_connections");
            let prom_upgrades =
                parse_prom_metric_u64(&body, "supacloud_realtime_ws_upgrades_total");
            if let Some(c) = prom_conns {
                active_connections = c;
            }
            if let Some(u) = prom_upgrades {
                rust_upgrades = u;
            }
            let ok = code == 200 && prom_conns.is_some() && prom_upgrades.is_some();
            checks.push(GateCheckResult {
                name: "realtime_prometheus_counters".to_owned(),
                passed: ok,
                detail: format!(
                    "HTTP {code} connections={:?} ws_upgrades_total={:?}",
                    prom_conns, prom_upgrades
                ),
            });
        }
        Err(e) => checks.push(GateCheckResult {
            name: "realtime_prometheus_counters".to_owned(),
            passed: false,
            detail: e,
        }),
    }

    let mut fallback_upgrades: u64 = 0;
    if let Some(fb_url) = input.fallback_metrics_url.filter(|s| !s.is_empty()) {
        match get_status(&client, fb_url, "/metrics", None).await {
            Ok((code, body)) => {
                fallback_upgrades = parse_prom_metric_u64(&body, "realtime_connections_total")
                    .or_else(|| parse_prom_metric_u64(&body, "phoenix_channel_joins_total"))
                    .unwrap_or(0);
                checks.push(GateCheckResult {
                    name: "fallback_container_metrics".to_owned(),
                    passed: code == 200,
                    detail: format!("HTTP {code} fallback_upgrades={fallback_upgrades}"),
                });
            }
            Err(e) => checks.push(GateCheckResult {
                name: "fallback_container_metrics".to_owned(),
                passed: false,
                detail: e,
            }),
        }
    }

    let total_observed = rust_upgrades.saturating_add(fallback_upgrades);
    let share_percent = if total_observed > 0 {
        ((rust_upgrades as f64 / total_observed as f64) * 100.0 * 100.0).round() / 100.0
    } else if engine_is_rust && fallback_upgrades == 0 {
        100.0
    } else {
        0.0
    };

    checks.push(GateCheckResult {
        name: "realtime_min_observed_upgrades".to_owned(),
        passed: rust_upgrades >= input.min_rust_upgrades,
        detail: format!(
            "rust_ws_upgrades_total={rust_upgrades} (min_required={}) share_percent={share_percent:.2}%",
            input.min_rust_upgrades
        ),
    });

    Ok(finalize_receipt(
        "realtime-traffic",
        &target_urls,
        checks,
        None,
        None,
        Some(json!({
            "realtime_url": input.realtime_url,
            "active_connections": active_connections,
            "rust_ws_upgrades_total": rust_upgrades,
            "fallback_ws_upgrades_total": fallback_upgrades,
            "rust_share_percent": share_percent,
        })),
    ))
}

fn opt(args: &[String], flag: &str) -> Option<String> {
    args.windows(2).find(|w| w[0] == flag).map(|w| w[1].clone())
}

fn req_opt(args: &[String], flag: &str) -> Result<String, String> {
    opt(args, flag).ok_or_else(|| format!("missing required flag {flag}"))
}

pub async fn run_production_gate_runner_cli(args: &[String]) -> Result<(), String> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    let output_path = opt(args, "--output");
    let probe_path = opt(args, "--probe-path").unwrap_or_else(|| "/rest/v1/".to_owned());

    let receipt = match sub {
        "gate2" => {
            let admin_token = opt(args, "--admin-token");
            run_gate2(Gate2Input {
                api_url: &req_opt(args, "--api-url")?,
                project_a_ref: &req_opt(args, "--project-a-ref")?,
                project_a_url: &req_opt(args, "--project-a-url")?,
                project_a_key: &req_opt(args, "--project-a-key")?,
                project_b_ref: &req_opt(args, "--project-b-ref")?,
                project_b_url: &req_opt(args, "--project-b-url")?,
                project_b_key: &req_opt(args, "--project-b-key")?,
                admin_token: admin_token.as_deref(),
                probe_path: &probe_path,
            })
            .await?
        }
        "gate3" => {
            let safety_path = req_opt(args, "--safety-receipt")?;
            let safety_json = fs::read_to_string(&safety_path)
                .map_err(|e| format!("failed to read --safety-receipt {safety_path}: {e}"))?;
            run_gate3(Gate3Input {
                api_url: &req_opt(args, "--api-url")?,
                before_version: &req_opt(args, "--before-version")?,
                expected_version: &req_opt(args, "--expected-version")?,
                safety_receipt_json: &safety_json,
                project_a_url: &req_opt(args, "--project-a-url")?,
                project_a_key: &req_opt(args, "--project-a-key")?,
                probe_path: &probe_path,
            })
            .await?
        }
        "gate4" => {
            let readiness_path = req_opt(args, "--backup-readiness")?;
            let readiness_json = fs::read_to_string(&readiness_path)
                .map_err(|e| format!("failed to read --backup-readiness {readiness_path}: {e}"))?;
            let rpo_seconds: i64 = req_opt(args, "--rpo-seconds")?
                .parse()
                .map_err(|_| "invalid --rpo-seconds".to_owned())?;
            let rto_seconds: i64 = req_opt(args, "--rto-seconds")?
                .parse()
                .map_err(|_| "invalid --rto-seconds".to_owned())?;
            let max_backup_age_seconds: i64 = opt(args, "--max-backup-age-seconds")
                .and_then(|v| v.parse().ok())
                .unwrap_or(86_400);
            run_gate4(Gate4Input {
                source_host: &req_opt(args, "--source-host")?,
                recovery_api_url: &req_opt(args, "--recovery-api-url")?,
                backup_readiness_json: &readiness_json,
                rpo_seconds,
                rto_seconds,
                project_a_url: &req_opt(args, "--project-a-url")?,
                project_a_key: &req_opt(args, "--project-a-key")?,
                project_b_url: &req_opt(args, "--project-b-url")?,
                project_b_key: &req_opt(args, "--project-b-key")?,
                probe_path: &probe_path,
                max_backup_age_seconds,
            })
            .await?
        }
        "realtime-traffic" => {
            let fallback_url = opt(args, "--fallback-metrics-url");
            let min_rust_upgrades: u64 = opt(args, "--min-rust-upgrades")
                .and_then(|v| v.parse().ok())
                .unwrap_or(1);
            run_realtime_traffic(RealtimeTrafficInput {
                realtime_url: &req_opt(args, "--realtime-url")?,
                fallback_metrics_url: fallback_url.as_deref(),
                min_rust_upgrades,
            })
            .await?
        }
        other => {
            return Err(format!(
                "usage: supacloud-platformd production-gate-runner <gate2|gate3|gate4|realtime-traffic> [flags...] (got '{other}')"
            ));
        }
    };

    let json_out = serde_json::to_string_pretty(&receipt).map_err(|e| e.to_string())?;
    if let Some(ref out_file) = output_path {
        fs::write(out_file, &json_out)
            .map_err(|e| format!("failed to write gate receipt {out_file}: {e}"))?;
    }
    println!("{json_out}");
    if !receipt.passed {
        std::process::exit(1);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{http::HeaderMap, http::StatusCode, routing::get, Json, Router};

    async fn spawn_tenant(expected_key: &'static str, allow_leak: bool) -> String {
        let app = Router::new().fallback(move |headers: HeaderMap| async move {
            let key = headers
                .get("apikey")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if key == expected_key || allow_leak {
                (StatusCode::OK, Json(json!({ "ok": true })))
            } else {
                (StatusCode::FORBIDDEN, Json(json!({ "error": "denied" })))
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn gate2_grades_loopback_as_locally_verified_and_fails_closed_on_leak() {
        let api_app = Router::new()
            .route("/health", get(|| async { Json(json!({ "status": "ok" })) }))
            .route(
                "/version",
                get(|| async { Json(json!({ "version": "0.172.2", "postgres_baseline": "19" })) }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api_url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(listener, api_app).await;
        });

        let tenant_a = spawn_tenant("key-a", false).await;
        let tenant_b = spawn_tenant("key-b", false).await;
        let pass_rec = run_gate2(Gate2Input {
            api_url: &api_url,
            project_a_ref: "proj_a",
            project_a_url: &tenant_a,
            project_a_key: "key-a",
            project_b_ref: "proj_b",
            project_b_url: &tenant_b,
            project_b_key: "key-b",
            admin_token: None,
            probe_path: "/rest/v1/",
        })
        .await
        .unwrap();
        assert!(pass_rec.passed, "checks: {:?}", pass_rec.checks);
        assert_eq!(pass_rec.evidence_state, "locally_verified");
        assert_eq!(
            classify_host_evidence_state(&["http://projalpha00000000001.localhost:19112"], true),
            "locally_verified"
        );
        assert_eq!(
            classify_host_evidence_state(
                &[
                    "https://api.prod.supacloud.io",
                    "https://a.prod.supacloud.io"
                ],
                true
            ),
            "accepted_online"
        );

        let leaky_b = spawn_tenant("key-b", true).await;
        let leak_rec = run_gate2(Gate2Input {
            api_url: &api_url,
            project_a_ref: "proj_a",
            project_a_url: &tenant_a,
            project_a_key: "key-a",
            project_b_ref: "proj_b",
            project_b_url: &leaky_b,
            project_b_key: "key-b",
            admin_token: None,
            probe_path: "/rest/v1/",
        })
        .await
        .unwrap();
        assert!(!leak_rec.passed);
        assert_eq!(leak_rec.evidence_state, "incomplete");
    }

    #[tokio::test]
    async fn gate4_rejects_same_host_and_confirms_independent_restore_receipt() {
        let now_sec = jiff::Timestamp::now().as_second();
        let readiness = json!({
            "schema": "supacloud.backup-readiness.v1",
            "provider": "pigsty.pgbackrest",
            "stanza": "pg-meta",
            "status": "ready",
            "repository_count": 1,
            "completed_backup_count": 1,
            "latest_completed_backup": {
                "label": "20261226-010000F",
                "timestamp": { "start": now_sec - 120, "stop": now_sec - 60 }
            }
        })
        .to_string();
        let tenant_a = spawn_tenant("key-a", false).await;
        let tenant_b = spawn_tenant("key-b", false).await;
        let api_app =
            Router::new().route("/health", get(|| async { Json(json!({ "status": "ok" })) }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api_url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(listener, api_app).await;
        });

        let same_host_err = run_gate4(Gate4Input {
            source_host: "127.0.0.1",
            recovery_api_url: &api_url,
            backup_readiness_json: &readiness,
            rpo_seconds: 60,
            rto_seconds: 180,
            project_a_url: &tenant_a,
            project_a_key: "key-a",
            project_b_url: &tenant_b,
            project_b_key: "key-b",
            probe_path: "/rest/v1/",
            max_backup_age_seconds: 3600,
        })
        .await;
        assert!(same_host_err.is_err());

        let ok_rec = run_gate4(Gate4Input {
            source_host: "prod-primary.internal",
            recovery_api_url: &api_url,
            backup_readiness_json: &readiness,
            rpo_seconds: 60,
            rto_seconds: 180,
            project_a_url: &tenant_a,
            project_a_key: "key-a",
            project_b_url: &tenant_b,
            project_b_key: "key-b",
            probe_path: "/rest/v1/",
            max_backup_age_seconds: 3600,
        })
        .await
        .unwrap();
        assert!(ok_rec.passed, "checks: {:?}", ok_rec.checks);
        assert_eq!(ok_rec.status, "confirmed");
        assert_eq!(ok_rec.evidence_state, "locally_verified");
        assert_eq!(ok_rec.rpo_seconds, Some(60));
        assert_eq!(ok_rec.rto_seconds, Some(180));
    }

    #[tokio::test]
    async fn realtime_traffic_gate_computes_rust_share_and_grades_loopback_honestly() {
        let rt_app = Router::new()
            .route(
                "/health",
                get(|| async {
                    Json(json!({
                        "status": "ok",
                        "engine": "supacloud-realtime-gateway/rust",
                        "connections": 18,
                        "ws_upgrades_total": 420
                    }))
                }),
            )
            .route(
                "/metrics",
                get(|| async {
                    "# TYPE supacloud_realtime_connections gauge\nsupacloud_realtime_connections 18\n# TYPE supacloud_realtime_ws_upgrades_total counter\nsupacloud_realtime_ws_upgrades_total 420\n"
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rt_url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(listener, rt_app).await;
        });

        let rec = run_realtime_traffic(RealtimeTrafficInput {
            realtime_url: &rt_url,
            fallback_metrics_url: None,
            min_rust_upgrades: 100,
        })
        .await
        .unwrap();
        assert!(rec.passed, "checks: {:?}", rec.checks);
        assert_eq!(rec.gate, "realtime-traffic");
        assert_eq!(rec.evidence_state, "locally_verified");
        assert_eq!(
            rec.metadata.as_ref().unwrap()["rust_ws_upgrades_total"],
            420
        );
        assert_eq!(rec.metadata.as_ref().unwrap()["rust_share_percent"], 100.0);
    }
}
