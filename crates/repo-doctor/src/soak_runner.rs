//! Continuous multi-window soak & latency/memory drift harness (`supacloud-doctor soak`).

use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const BASELINE_P99_FLOOR_US: f64 = 5_000.0;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoakConfig {
    pub urls: Vec<String>,
    pub metrics_url: Option<String>,
    pub bearer_token: Option<String>,
    pub duration_ms: u64,
    pub window_ms: u64,
    pub concurrency: usize,
    pub timeout_ms: u64,
    pub max_error_rate: f64,
    pub max_p99_regression: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoakWindowReport {
    pub window_index: usize,
    pub requests: u64,
    pub succeeded: u64,
    pub failed: u64,
    pub error_rate: f64,
    pub rps: f64,
    pub p50_us: u64,
    pub p95_us: u64,
    pub p99_us: u64,
    pub scraped_gauges: BTreeMap<String, f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoakReport {
    pub schema: String,
    pub ok: bool,
    pub total_requests: u64,
    pub total_succeeded: u64,
    pub total_failed: u64,
    pub overall_error_rate: f64,
    pub baseline_p99_us: u64,
    pub final_p99_us: u64,
    pub p99_regression_ratio: f64,
    pub windows: Vec<SoakWindowReport>,
    pub violations: Vec<String>,
}

fn percentile_us(sorted: &[u64], pct: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * pct).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

pub fn parse_key_prometheus_gauges(text: &str) -> BTreeMap<String, f64> {
    let mut gauges = BTreeMap::new();
    let targets = [
        "supacloud_worker_pool_workers{state=\"quarantined\"}",
        "supacloud_release_saga_outcome_unknown_active",
        "supacloud_realtime_connections",
        "process_resident_memory_bytes",
    ];
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let (Some(name), Some(val_str)) = (parts.next(), parts.next()) else {
            continue;
        };
        if targets.contains(&name) {
            if let Ok(v) = val_str.parse::<f64>() {
                gauges.insert(name.to_owned(), v);
            }
        }
    }
    gauges
}

async fn scrape_gauges(
    client: &Client,
    metrics_url: Option<&str>,
    bearer_token: Option<&str>,
) -> BTreeMap<String, f64> {
    let Some(url) = metrics_url else {
        return BTreeMap::new();
    };
    let mut req = client.get(url);
    if let Some(tok) = bearer_token.filter(|s| !s.is_empty()) {
        req = req.bearer_auth(tok);
    }
    match req.send().await {
        Ok(resp) if resp.status().is_success() => resp
            .text()
            .await
            .map(|t| parse_key_prometheus_gauges(&t))
            .unwrap_or_default(),
        _ => BTreeMap::new(),
    }
}

pub async fn run_soak(cfg: &SoakConfig) -> Result<SoakReport, String> {
    if cfg.urls.is_empty() {
        return Err("soak requires at least one target URL".to_owned());
    }
    let concurrency = cfg.concurrency.max(1);
    let window_ms = cfg.window_ms.max(50);
    let duration_ms = cfg.duration_ms.max(window_ms);
    let client = Client::builder()
        .no_proxy()
        .pool_max_idle_per_host(concurrency)
        .timeout(Duration::from_millis(cfg.timeout_ms.max(100)))
        .build()
        .map_err(|e| format!("failed to build soak HTTP client: {e}"))?;

    let overall_start = Instant::now();
    let total_deadline = overall_start + Duration::from_millis(duration_ms);
    let mut windows = Vec::new();
    let mut total_requests = 0u64;
    let mut total_succeeded = 0u64;
    let mut total_failed = 0u64;
    let mut violations = Vec::new();
    let rr = Arc::new(AtomicUsize::new(0));
    let mut window_index = 0usize;

    while Instant::now() < total_deadline {
        let win_start = Instant::now();
        let win_deadline = (win_start + Duration::from_millis(window_ms)).min(total_deadline);
        let win_ok = Arc::new(AtomicU64::new(0));
        let win_fail = Arc::new(AtomicU64::new(0));
        let win_latencies = Arc::new(Mutex::new(Vec::<u64>::new()));

        let mut handles = Vec::with_capacity(concurrency);
        for _ in 0..concurrency {
            let client = client.clone();
            let urls = cfg.urls.clone();
            let rr = Arc::clone(&rr);
            let win_ok = Arc::clone(&win_ok);
            let win_fail = Arc::clone(&win_fail);
            let win_latencies = Arc::clone(&win_latencies);

            handles.push(tokio::spawn(async move {
                let mut local = Vec::new();
                while Instant::now() < win_deadline {
                    let idx = rr.fetch_add(1, Ordering::Relaxed) % urls.len();
                    let url = &urls[idx];
                    let t0 = Instant::now();
                    match client.get(url).send().await {
                        Ok(resp) if resp.status().is_success() => {
                            let _ = resp.bytes().await;
                            win_ok.fetch_add(1, Ordering::Relaxed);
                        }
                        _ => {
                            win_fail.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    local.push(t0.elapsed().as_micros() as u64);
                }
                win_latencies.lock().await.extend(local);
            }));
        }

        for h in handles {
            let _ = h.await;
        }

        let elapsed_secs = win_start.elapsed().as_secs_f64().max(0.001);
        let ok = win_ok.load(Ordering::Relaxed);
        let fail = win_fail.load(Ordering::Relaxed);
        let reqs = ok + fail;
        let mut samples = win_latencies.lock().await.clone();
        samples.sort_unstable();
        let gauges = scrape_gauges(
            &client,
            cfg.metrics_url.as_deref(),
            cfg.bearer_token.as_deref(),
        )
        .await;

        if gauges
            .get("supacloud_release_saga_outcome_unknown_active")
            .is_some_and(|&v| v > 0.0)
        {
            violations.push(format!(
                "window {window_index}: supacloud_release_saga_outcome_unknown_active > 0"
            ));
        }
        if gauges
            .get("supacloud_worker_pool_workers{state=\"quarantined\"}")
            .is_some_and(|&v| v > 0.0)
        {
            violations.push(format!(
                "window {window_index}: quarantined worker slots detected"
            ));
        }

        total_requests += reqs;
        total_succeeded += ok;
        total_failed += fail;

        windows.push(SoakWindowReport {
            window_index,
            requests: reqs,
            succeeded: ok,
            failed: fail,
            error_rate: if reqs == 0 {
                0.0
            } else {
                fail as f64 / reqs as f64
            },
            rps: ((reqs as f64 / elapsed_secs) * 100.0).round() / 100.0,
            p50_us: percentile_us(&samples, 0.50),
            p95_us: percentile_us(&samples, 0.95),
            p99_us: percentile_us(&samples, 0.99),
            scraped_gauges: gauges,
        });
        window_index += 1;
    }

    let overall_error_rate = if total_requests == 0 {
        1.0
    } else {
        total_failed as f64 / total_requests as f64
    };
    let baseline_p99_us = windows.first().map(|w| w.p99_us).unwrap_or(0);
    let final_p99_us = windows.last().map(|w| w.p99_us).unwrap_or(0);
    let denom = (baseline_p99_us as f64).max(BASELINE_P99_FLOOR_US);
    let p99_regression_ratio = ((final_p99_us as f64 / denom) * 1000.0).round() / 1000.0;

    if overall_error_rate > cfg.max_error_rate {
        violations.push(format!(
            "overall_error_rate {overall_error_rate:.5} exceeds max_error_rate {:.5}",
            cfg.max_error_rate
        ));
    }
    if p99_regression_ratio > cfg.max_p99_regression {
        violations.push(format!(
            "p99_regression_ratio {p99_regression_ratio:.3} exceeds max_p99_regression {:.3}",
            cfg.max_p99_regression
        ));
    }

    Ok(SoakReport {
        schema: "supacloud.soak-report.v1".to_owned(),
        ok: violations.is_empty(),
        total_requests,
        total_succeeded,
        total_failed,
        overall_error_rate,
        baseline_p99_us,
        final_p99_us,
        p99_regression_ratio,
        windows,
        violations,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{http::StatusCode, routing::get, Router};

    #[tokio::test]
    async fn soak_runner_passes_healthy_multi_window_and_flags_errors() {
        let app = Router::new()
            .route("/health", get(|| async { "ok" }))
            .route("/api", get(|| async { "data" }))
            .route(
                "/metrics",
                get(|| async {
                    "supacloud_worker_pool_workers{state=\"quarantined\"} 0\nsupacloud_release_saga_outcome_unknown_active 0\n"
                }),
            )
            .route("/flaky", get(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "boom") }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let healthy = run_soak(&SoakConfig {
            urls: vec![
                format!("http://{addr}/health"),
                format!("http://{addr}/api"),
            ],
            metrics_url: Some(format!("http://{addr}/metrics")),
            bearer_token: None,
            duration_ms: 220,
            window_ms: 100,
            concurrency: 4,
            timeout_ms: 2_000,
            max_error_rate: 0.005,
            max_p99_regression: 3.0,
        })
        .await
        .unwrap();
        assert!(healthy.ok, "violations: {:?}", healthy.violations);
        assert!(healthy.windows.len() >= 2);
        assert!(healthy.total_succeeded > 0);
        assert_eq!(healthy.total_failed, 0);

        let failing = run_soak(&SoakConfig {
            urls: vec![format!("http://{addr}/flaky")],
            metrics_url: None,
            bearer_token: None,
            duration_ms: 100,
            window_ms: 100,
            concurrency: 2,
            timeout_ms: 2_000,
            max_error_rate: 0.005,
            max_p99_regression: 3.0,
        })
        .await
        .unwrap();
        assert!(!failing.ok);
        assert!(failing.total_failed > 0);
    }
}
