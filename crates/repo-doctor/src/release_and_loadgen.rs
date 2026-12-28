//! Topological npm release DAG planner & native Tokio HTTP benchmark load generator (`supacloud-doctor`).
//!
//! Development-tool parity ports of `.github/scripts/{release-publish-plan,verify-npm-release-graph}.mjs`
//! and `benchmarks/framework-comparison/loadgen/main.go`.

use crate::extended_gates::{
    check_diagnostic_docs_codes, check_public_api_entrypoints, check_type_safety_non_test_ts,
    prepare_command_package_manifest,
};
use crate::production_readiness::check_production_readiness;
use crate::soak_runner::{run_soak, SoakConfig};
use crate::workspace_checks::{
    check_esm_package_policies, check_rust_file_line_caps, check_workspace_boundaries,
    load_workspace_packages,
};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

pub const SUPACLOUD_REPO_DOCTOR_VERSION: &str = "0.42.0-rust";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleasePublishPlan {
    pub ok: bool,
    pub total_publishable: usize,
    pub waves: Vec<Vec<String>>,
    pub cycle_errors: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpLoadgenConfig {
    pub target_url: String,
    pub concurrency: usize,
    pub total_requests: usize,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpLoadgenReport {
    pub target_url: String,
    pub concurrency: usize,
    pub total_requests: usize,
    pub succeeded: u64,
    pub failed: u64,
    pub elapsed_ms: u64,
    pub requests_per_sec: f64,
    pub p50_us: u64,
    pub p95_us: u64,
    pub p99_us: u64,
    pub max_us: u64,
}

pub fn compute_release_publish_plan(packages_dir: &Path) -> Result<ReleasePublishPlan, String> {
    let (nodes, _) = load_workspace_packages(packages_dir)?;
    let publishable: BTreeSet<String> = nodes
        .values()
        .filter(|n| !n.private)
        .map(|n| n.name.clone())
        .collect();

    let mut in_degree: BTreeMap<String, usize> = BTreeMap::new();
    let mut dependents: BTreeMap<String, Vec<String>> = BTreeMap::new();

    for pkg_name in &publishable {
        in_degree.insert(pkg_name.clone(), 0);
    }

    for pkg_name in &publishable {
        if let Some(node) = nodes.get(pkg_name) {
            for dep in &node.runtime_deps {
                if publishable.contains(dep) {
                    *in_degree.entry(pkg_name.clone()).or_insert(0) += 1;
                    dependents
                        .entry(dep.clone())
                        .or_default()
                        .push(pkg_name.clone());
                }
            }
        }
    }

    let mut waves: Vec<Vec<String>> = Vec::new();
    let mut queue: VecDeque<String> = in_degree
        .iter()
        .filter(|(_, &deg)| deg == 0)
        .map(|(k, _)| k.clone())
        .collect();

    let mut scheduled = 0usize;
    while !queue.is_empty() {
        let mut current_wave: Vec<String> = queue.drain(..).collect();
        current_wave.sort();
        scheduled += current_wave.len();

        let mut next_ready = Vec::new();
        for published in &current_wave {
            if let Some(children) = dependents.get(published) {
                for child in children {
                    if let Some(deg) = in_degree.get_mut(child) {
                        *deg = deg.saturating_sub(1);
                        if *deg == 0 {
                            next_ready.push(child.clone());
                        }
                    }
                }
            }
        }
        next_ready.sort();
        for r in next_ready {
            queue.push_back(r);
        }
        waves.push(current_wave);
    }

    let mut cycle_errors = Vec::new();
    if scheduled < publishable.len() {
        let stuck: Vec<String> = in_degree
            .into_iter()
            .filter(|(_, deg)| *deg > 0)
            .map(|(k, _)| k)
            .collect();
        cycle_errors.push(format!(
            "Dependency cycle detected among publishable packages: {}",
            stuck.join(", ")
        ));
    }

    Ok(ReleasePublishPlan {
        ok: cycle_errors.is_empty(),
        total_publishable: publishable.len(),
        waves,
        cycle_errors,
    })
}

fn percentile_us(sorted: &[u64], pct: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * pct).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

pub async fn run_http_loadgen(cfg: &HttpLoadgenConfig) -> Result<HttpLoadgenReport, String> {
    let concurrency = cfg.concurrency.max(1);
    let total = cfg.total_requests.max(1);
    let client = Client::builder()
        .no_proxy()
        .pool_max_idle_per_host(concurrency)
        .timeout(Duration::from_millis(cfg.timeout_ms.max(100)))
        .build()
        .map_err(|e| format!("failed to build HTTP loadgen client: {e}"))?;

    let counter = Arc::new(AtomicU64::new(0));
    let succeeded = Arc::new(AtomicU64::new(0));
    let failed = Arc::new(AtomicU64::new(0));
    let latencies = Arc::new(Mutex::new(Vec::with_capacity(total)));

    let started = Instant::now();
    let mut handles = Vec::with_capacity(concurrency);

    for _ in 0..concurrency {
        let client = client.clone();
        let url = cfg.target_url.clone();
        let counter = Arc::clone(&counter);
        let succeeded = Arc::clone(&succeeded);
        let failed = Arc::clone(&failed);
        let latencies = Arc::clone(&latencies);
        let max_reqs = total as u64;

        handles.push(tokio::spawn(async move {
            let mut local_lat = Vec::new();
            loop {
                let seq = counter.fetch_add(1, Ordering::Relaxed);
                if seq >= max_reqs {
                    break;
                }
                let t0 = Instant::now();
                match client.get(&url).send().await {
                    Ok(resp) if resp.status().is_success() => {
                        let _ = resp.bytes().await;
                        succeeded.fetch_add(1, Ordering::Relaxed);
                    }
                    _ => {
                        failed.fetch_add(1, Ordering::Relaxed);
                    }
                }
                local_lat.push(t0.elapsed().as_micros() as u64);
            }
            latencies.lock().await.extend(local_lat);
        }));
    }

    for h in handles {
        let _ = h.await;
    }

    let elapsed = started.elapsed();
    let elapsed_ms = elapsed.as_millis() as u64;
    let mut samples = latencies.lock().await.clone();
    samples.sort_unstable();

    let ok_count = succeeded.load(Ordering::Relaxed);
    let err_count = failed.load(Ordering::Relaxed);
    let secs = elapsed.as_secs_f64().max(0.000_001);
    let rps = (total as f64) / secs;

    Ok(HttpLoadgenReport {
        target_url: cfg.target_url.clone(),
        concurrency,
        total_requests: total,
        succeeded: ok_count,
        failed: err_count,
        elapsed_ms,
        requests_per_sec: (rps * 100.0).round() / 100.0,
        p50_us: percentile_us(&samples, 0.50),
        p95_us: percentile_us(&samples, 0.95),
        p99_us: percentile_us(&samples, 0.99),
        max_us: samples.last().copied().unwrap_or(0),
    })
}

pub async fn run_repo_doctor_cli(args: &[String]) -> i32 {
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("supacloud-doctor {SUPACLOUD_REPO_DOCTOR_VERSION}");
        return 0;
    }
    let sub = args.first().map(String::as_str).unwrap_or("all");
    let mut root = PathBuf::from(".");
    let mut i = 1;
    while i < args.len() {
        if args[i] == "--root" {
            if let Some(v) = args.get(i + 1) {
                root = PathBuf::from(v);
                i += 2;
                continue;
            }
        }
        i += 1;
    }

    match sub {
        "help" | "--help" | "-h" => {
            println!(
                "supacloud-doctor {SUPACLOUD_REPO_DOCTOR_VERSION}\n\
                 Commands:\n  \
                   all [--root <repoRoot>]\n  \
                   boundaries [--root <repoRoot>]\n  \
                   rust-caps [--root <repoRoot>]\n  \
                   release-plan [--root <repoRoot>]\n  \
                   production-readiness [--root <repoRoot>]\n  \
                   soak --url <http://...> [--url <...>] [--metrics-url <http://.../metrics>] [--bearer-token <tok>] [--duration-secs 60 | --duration-ms <ms>] [--window-secs 10 | --window-ms <ms>] [--concurrency 8] [--max-error-rate 0.005] [--max-p99-regression 2.5] [--output <path>]\n  \
                   loadgen --url <http://...> [--concurrency 16] [--requests 500]"
            );
            0
        }
        "boundaries" => match check_workspace_boundaries(&root.join("packages")) {
            Ok(rep) => {
                println!("{}", serde_json::to_string_pretty(&rep).unwrap_or_default());
                if rep.ok {
                    0
                } else {
                    1
                }
            }
            Err(e) => {
                eprintln!("{e}");
                1
            }
        },
        "rust-caps" => {
            let rep = check_rust_file_line_caps(&root.join("crates"));
            println!("{}", serde_json::to_string_pretty(&rep).unwrap_or_default());
            if rep.ok {
                0
            } else {
                1
            }
        }
        "release-plan" => match compute_release_publish_plan(&root.join("packages")) {
            Ok(plan) => {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&plan).unwrap_or_default()
                );
                if plan.ok {
                    0
                } else {
                    1
                }
            }
            Err(e) => {
                eprintln!("{e}");
                1
            }
        },
        "production-readiness" => {
            let rep = check_production_readiness(&root);
            println!("{}", serde_json::to_string_pretty(&rep).unwrap_or_default());
            if rep.ok {
                0
            } else {
                1
            }
        }
        "soak" => {
            let mut urls = Vec::new();
            let mut metrics_url: Option<String> = None;
            let mut bearer_token: Option<String> = None;
            let mut duration_ms = 60_000u64;
            let mut window_ms = 10_000u64;
            let mut concurrency = 8usize;
            let mut timeout_ms = 5_000u64;
            let mut max_error_rate = 0.005f64;
            let mut max_p99_regression = 2.5f64;
            let mut output_path: Option<String> = None;
            let mut idx = 1;
            while idx < args.len() {
                match args[idx].as_str() {
                    "--url" => {
                        if let Some(v) = args.get(idx + 1) {
                            urls.push(v.clone());
                        }
                        idx += 2;
                        continue;
                    }
                    "--metrics-url" => {
                        metrics_url = args.get(idx + 1).cloned();
                        idx += 2;
                        continue;
                    }
                    "--bearer-token" => {
                        bearer_token = args.get(idx + 1).cloned();
                        idx += 2;
                        continue;
                    }
                    "--duration-secs" => {
                        if let Some(v) = args.get(idx + 1).and_then(|s| s.parse::<u64>().ok()) {
                            duration_ms = v.saturating_mul(1_000);
                        }
                        idx += 2;
                        continue;
                    }
                    "--duration-ms" => {
                        if let Some(v) = args.get(idx + 1).and_then(|s| s.parse::<u64>().ok()) {
                            duration_ms = v;
                        }
                        idx += 2;
                        continue;
                    }
                    "--window-secs" => {
                        if let Some(v) = args.get(idx + 1).and_then(|s| s.parse::<u64>().ok()) {
                            window_ms = v.saturating_mul(1_000);
                        }
                        idx += 2;
                        continue;
                    }
                    "--window-ms" => {
                        if let Some(v) = args.get(idx + 1).and_then(|s| s.parse::<u64>().ok()) {
                            window_ms = v;
                        }
                        idx += 2;
                        continue;
                    }
                    "--concurrency" | "-c" => {
                        concurrency = args.get(idx + 1).and_then(|v| v.parse().ok()).unwrap_or(8);
                        idx += 2;
                        continue;
                    }
                    "--timeout-ms" => {
                        timeout_ms = args
                            .get(idx + 1)
                            .and_then(|v| v.parse().ok())
                            .unwrap_or(5_000);
                        idx += 2;
                        continue;
                    }
                    "--max-error-rate" => {
                        max_error_rate = args
                            .get(idx + 1)
                            .and_then(|v| v.parse().ok())
                            .unwrap_or(0.005);
                        idx += 2;
                        continue;
                    }
                    "--max-p99-regression" => {
                        max_p99_regression = args
                            .get(idx + 1)
                            .and_then(|v| v.parse().ok())
                            .unwrap_or(2.5);
                        idx += 2;
                        continue;
                    }
                    "--output" => {
                        output_path = args.get(idx + 1).cloned();
                        idx += 2;
                        continue;
                    }
                    _ => {}
                }
                idx += 1;
            }
            if urls.is_empty() {
                eprintln!(
                    "Usage: supacloud-doctor soak --url <http://...> [--duration-secs 60] [--window-secs 10]"
                );
                return 2;
            }
            match run_soak(&SoakConfig {
                urls,
                metrics_url,
                bearer_token,
                duration_ms,
                window_ms,
                concurrency,
                timeout_ms,
                max_error_rate,
                max_p99_regression,
            })
            .await
            {
                Ok(rep) => {
                    let json_out = serde_json::to_string_pretty(&rep).unwrap_or_default();
                    if let Some(ref out_file) = output_path {
                        if let Err(e) = std::fs::write(out_file, &json_out) {
                            eprintln!("failed to write soak report to {out_file}: {e}");
                            return 1;
                        }
                    }
                    println!("{json_out}");
                    if rep.ok {
                        0
                    } else {
                        1
                    }
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "loadgen" => {
            let mut url = String::new();
            let mut concurrency = 16usize;
            let mut requests = 200usize;
            let mut idx = 1;
            while idx < args.len() {
                match args[idx].as_str() {
                    "--url" => {
                        url = args.get(idx + 1).cloned().unwrap_or_default();
                        idx += 2;
                        continue;
                    }
                    "--concurrency" | "-c" => {
                        concurrency = args.get(idx + 1).and_then(|v| v.parse().ok()).unwrap_or(16);
                        idx += 2;
                        continue;
                    }
                    "--requests" | "-n" => {
                        requests = args
                            .get(idx + 1)
                            .and_then(|v| v.parse().ok())
                            .unwrap_or(200);
                        idx += 2;
                        continue;
                    }
                    _ => {}
                }
                idx += 1;
            }
            if url.is_empty() {
                eprintln!("Usage: supacloud-doctor loadgen --url <http://...> [-c 16] [-n 200]");
                return 2;
            }
            match run_http_loadgen(&HttpLoadgenConfig {
                target_url: url,
                concurrency,
                total_requests: requests,
                timeout_ms: 5_000,
            })
            .await
            {
                Ok(rep) => {
                    println!("{}", serde_json::to_string_pretty(&rep).unwrap_or_default());
                    if rep.failed == 0 {
                        0
                    } else {
                        1
                    }
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "type-safety" => {
            let rep = check_type_safety_non_test_ts(&root.join("packages"));
            println!("{}", serde_json::to_string_pretty(&rep).unwrap_or_default());
            if rep.ok {
                0
            } else {
                1
            }
        }
        "public-api" => match check_public_api_entrypoints(&root.join("packages")) {
            Ok(errs) => {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({ "ok": errs.is_empty(), "errors": errs }))
                        .unwrap_or_default()
                );
                if errs.is_empty() {
                    0
                } else {
                    1
                }
            }
            Err(e) => {
                eprintln!("{e}");
                1
            }
        },
        "docs-check" => {
            let rep = check_diagnostic_docs_codes(&root.join("crates"));
            println!("{}", serde_json::to_string_pretty(&rep).unwrap_or_default());
            if rep.ok {
                0
            } else {
                1
            }
        }
        "prepare-package" => {
            let Some(pkg_path) = args.get(1).filter(|a| !a.starts_with('-')) else {
                eprintln!("Usage: supacloud-doctor prepare-package <packages/foo/package.json> [--root <repoRoot>]");
                return 2;
            };
            let (nodes, _) = match load_workspace_packages(&root.join("packages")) {
                Ok(n) => n,
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            };
            let siblings: BTreeMap<String, String> =
                nodes.into_iter().map(|(k, v)| (k, v.version)).collect();
            let raw = match std::fs::read_to_string(pkg_path) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("failed to read {pkg_path}: {e}");
                    return 1;
                }
            };
            let val: serde_json::Value = match serde_json::from_str(&raw) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("invalid JSON in {pkg_path}: {e}");
                    return 1;
                }
            };
            match prepare_command_package_manifest(&val, &siblings) {
                Ok(res) => {
                    println!("{}", serde_json::to_string_pretty(&res).unwrap_or_default());
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "all" => {
            let pkgs_dir = root.join("packages");
            let boundary = match check_workspace_boundaries(&pkgs_dir) {
                Ok(b) => b,
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            };
            let rust_caps = check_rust_file_line_caps(&root.join("crates"));
            let esm_errors = check_esm_package_policies(&pkgs_dir).unwrap_or_default();
            let type_safety = check_type_safety_non_test_ts(&pkgs_dir);
            let pub_api_errors = check_public_api_entrypoints(&pkgs_dir).unwrap_or_default();
            let diag_docs = check_diagnostic_docs_codes(&root.join("crates"));
            let release = compute_release_publish_plan(&pkgs_dir).map_err(|e| {
                eprintln!("{e}");
            });
            let rel_ok = release.as_ref().map(|r| r.ok).unwrap_or(false);
            let prod_readiness = root
                .join("docs/production-readiness-matrix.json")
                .exists()
                .then(|| check_production_readiness(&root));
            let prod_ok = prod_readiness.as_ref().is_none_or(|r| r.ok);
            let all_ok = boundary.ok
                && rust_caps.ok
                && esm_errors.is_empty()
                && rel_ok
                && type_safety.ok
                && pub_api_errors.is_empty()
                && diag_docs.ok
                && prod_ok;
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "ok": all_ok,
                    "boundaries": boundary,
                    "rustCaps": rust_caps,
                    "esmViolations": esm_errors,
                    "typeSafety": type_safety,
                    "publicApiErrors": pub_api_errors,
                    "diagnosticDocs": diag_docs,
                    "productionReadiness": prod_readiness,
                    "releaseWaves": release.ok().map(|r| r.waves),
                }))
                .unwrap_or_default()
            );
            if all_ok {
                0
            } else {
                1
            }
        }
        other => {
            eprintln!("unknown supacloud-doctor subcommand '{other}'");
            2
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};
    use std::fs;

    #[tokio::test]
    async fn validates_workspace_boundaries_topological_release_dag_and_async_http_loadgen() {
        let tmp = tempfile::tempdir().unwrap();
        let pkgs = tmp.path().join("packages");
        let core_dir = pkgs.join("contracts");
        let app_dir = pkgs.join("app");
        fs::create_dir_all(&core_dir).unwrap();
        fs::create_dir_all(&app_dir).unwrap();

        fs::write(
            core_dir.join("package.json"),
            r#"{"name":"@supacloud/contracts","version":"1.0.0","exports":"./index.ts"}"#,
        )
        .unwrap();
        fs::write(
            core_dir.join("project.json"),
            r#"{"name":"@supacloud/contracts","tags":["scope:core","type:contracts"]}"#,
        )
        .unwrap();

        fs::write(
            app_dir.join("package.json"),
            r#"{"name":"@supacloud/app","version":"1.0.0","exports":"./index.ts","dependencies":{"@supacloud/contracts":"1.0.0"}}"#,
        )
        .unwrap();
        fs::write(
            app_dir.join("project.json"),
            r#"{"name":"@supacloud/app","tags":["scope:core","type:framework"]}"#,
        )
        .unwrap();

        for (dir, name, tags) in [
            (
                "edge-runtime",
                "@supacloud/edge-runtime",
                r#"["scope:runtime","type:runtime"]"#,
            ),
            (
                "web-console",
                "web-console",
                r#"["scope:cloud","type:app"]"#,
            ),
            ("db", "@supacloud/db", r#"["scope:core","type:database"]"#),
        ] {
            let pdir = pkgs.join(dir);
            fs::create_dir_all(&pdir).unwrap();
            fs::write(
                pdir.join("package.json"),
                format!(r#"{{"name":"{name}","version":"1.0.0","exports":"./index.ts"}}"#),
            )
            .unwrap();
            fs::write(
                pdir.join("project.json"),
                format!(r#"{{"name":"{name}","tags":{tags}}}"#),
            )
            .unwrap();
        }

        let boundary = check_workspace_boundaries(&pkgs).unwrap();
        assert!(boundary.ok, "errors: {:?}", boundary.errors);

        let release = compute_release_publish_plan(&pkgs).unwrap();
        assert!(release.ok);
        assert_eq!(
            release.waves,
            vec![
                vec![
                    "@supacloud/contracts".to_owned(),
                    "@supacloud/db".to_owned(),
                    "@supacloud/edge-runtime".to_owned(),
                    "web-console".to_owned(),
                ],
                vec!["@supacloud/app".to_owned()]
            ]
        );

        let app = Router::new().route("/ping", get(|| async { "pong" }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let report = run_http_loadgen(&HttpLoadgenConfig {
            target_url: format!("http://{addr}/ping"),
            concurrency: 4,
            total_requests: 24,
            timeout_ms: 2_000,
        })
        .await
        .unwrap();
        assert_eq!(report.succeeded, 24);
        assert_eq!(report.failed, 0);
        assert!(report.requests_per_sec > 0.0);
    }

    #[test]
    fn real_workspace_crates_pass_line_cap_and_forbid_unsafe_gate() {
        let crates_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("repo-doctor lives under crates/");
        let report = check_rust_file_line_caps(crates_dir);
        assert!(
            report.ok && report.violations.is_empty(),
            "workspace rust gate violations: {:?}",
            report.violations
        );
        assert!(report.files_checked > 0);
        assert!(report.max_file_lines < 2_000);
        assert!(report
            .violations
            .iter()
            .all(|violation| !violation.contains("forbid(unsafe_code)")));
    }
}
