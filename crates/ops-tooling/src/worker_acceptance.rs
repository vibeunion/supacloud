//! Native Rust Worker Horizontal Scaling, Mixed-Load & Linux cgroup v2 Acceptance Verifier
//! (`supacloud-platformd worker-horizontal-acceptance`).
//!
//! Replaces legacy `scripts/worker-horizontal-acceptance.ts` and
//! `scripts/worker-horizontal-acceptance.test.ts`.

use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::process::Command;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, LazyLock,
};
use std::time::{Duration, Instant};
use tokio::task::JoinSet;
use url::Url;

const PATH_SEGMENT_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

static CGROUP_PATH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/(?:[A-Za-z0-9_.:@-]+/)*[A-Za-z0-9_.:@-]+$").expect("cgroup path regex")
});
static CPU_MAX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([1-9][0-9]*) ([1-9][0-9]*)\s*$").expect("cpu.max regex"));
static SYSTEMD_UNIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.:@-]+\.service$").expect("unit name regex"));
static SYSTEMD_USEC_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([0-9]+(?:\.[0-9]+)?)(us|ms|s|m|h)$").expect("systemd usec regex")
});

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CgroupExpectation {
    pub cpu_limit: f64,
    pub memory_limit_mi_b: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CgroupReadback {
    pub unit: String,
    pub control_group: String,
    pub cpu_max: String,
    pub memory_max: String,
    pub memory_swap_max: String,
    pub passed: bool,
    pub failures: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerLoadSpec {
    pub duration_ms: u64,
    pub requests_per_second: f64,
    pub max_in_flight: usize,
    pub request_timeout_ms: u64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub max_error_rate: f64,
    pub max_latency_regression: f64,
    pub drain_timeout_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerLoadMeasurement {
    pub offered: usize,
    pub completed: usize,
    pub errors: usize,
    pub dropped: usize,
    pub p95_ms: Option<f64>,
    pub p99_ms: Option<f64>,
    pub max_scheduling_lag_ms: f64,
    pub error_rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerMixedLoadResult {
    pub schema: String,
    pub observed_at: String,
    pub spec: WorkerLoadSpec,
    pub baseline: WorkerLoadMeasurement,
    pub mixed: WorkerLoadMeasurement,
    pub batch_operation_id: String,
    pub batch_complete: bool,
    pub drain_observed_ms: f64,
    pub passed: bool,
}

pub fn parse_json_command(raw: Option<&str>, name: &str) -> Result<Vec<String>, String> {
    let raw = raw
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("WORKER_ACCEPTANCE_{name}_COMMAND_REQUIRED"))?;
    let val: Value = serde_json::from_str(raw)
        .map_err(|_| format!("WORKER_ACCEPTANCE_{name}_COMMAND_INVALID"))?;
    let arr = val
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| format!("WORKER_ACCEPTANCE_{name}_COMMAND_INVALID"))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("WORKER_ACCEPTANCE_{name}_COMMAND_INVALID"))?;
        out.push(s.to_owned());
    }
    Ok(out)
}

pub fn parse_systemd_properties(stdout: &str) -> Result<BTreeMap<String, String>, String> {
    let mut values = BTreeMap::new();
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Err("WORKER_ACCEPTANCE_SYSTEMD_INVALID".to_owned());
    }
    for line in trimmed.split('\n') {
        let Some(idx) = line.find('=') else {
            return Err("WORKER_ACCEPTANCE_SYSTEMD_INVALID".to_owned());
        };
        if idx < 1 {
            return Err("WORKER_ACCEPTANCE_SYSTEMD_INVALID".to_owned());
        }
        let key = line[..idx].to_owned();
        if values.contains_key(&key) {
            return Err("WORKER_ACCEPTANCE_SYSTEMD_INVALID".to_owned());
        }
        values.insert(key, line[idx + 1..].to_owned());
    }
    Ok(values)
}

fn systemd_microseconds(value: Option<&str>) -> Option<f64> {
    let val = value?;
    let caps = SYSTEMD_USEC_RE.captures(val)?;
    let num: f64 = caps[1].parse().ok()?;
    let mult = match &caps[2] {
        "us" => 1.0,
        "ms" => 1_000.0,
        "s" => 1_000_000.0,
        "m" => 60_000_000.0,
        "h" => 3_600_000_000.0,
        _ => return None,
    };
    Some(num * mult)
}

pub fn verify_cgroup_readback(
    unit: &str,
    properties: &BTreeMap<String, String>,
    cpu_max_raw: &str,
    memory_max_raw: &str,
    memory_swap_max_raw: &str,
    expected: CgroupExpectation,
) -> CgroupReadback {
    let control_group = properties.get("ControlGroup").cloned().unwrap_or_default();
    let mut failures = Vec::new();
    if !CGROUP_PATH_RE.is_match(&control_group) {
        failures.push("CONTROL_GROUP".to_owned());
    }
    if !control_group.ends_with(&format!("/{unit}")) {
        failures.push("CONTROL_GROUP_UNIT".to_owned());
    }
    let cpu_trimmed = cpu_max_raw.trim();
    let cpu_ok = CPU_MAX_RE.captures(cpu_trimmed).is_some_and(|caps| {
        let num: f64 = caps[1].parse().unwrap_or(0.0);
        let den: f64 = caps[2].parse().unwrap_or(1.0);
        (num / den - expected.cpu_limit).abs() <= 0.00001
    });
    if !cpu_ok {
        failures.push("CPU_MAX".to_owned());
    }
    let expected_mem_str = (expected.memory_limit_mi_b * 1024 * 1024).to_string();
    let mem_trimmed = memory_max_raw.trim();
    if mem_trimmed != expected_mem_str {
        failures.push("MEMORY_MAX".to_owned());
    }
    let swap_trimmed = memory_swap_max_raw.trim();
    if swap_trimmed != "0" {
        failures.push("MEMORY_SWAP_MAX".to_owned());
    }
    let quota = systemd_microseconds(properties.get("CPUQuotaPerSecUSec").map(String::as_str));
    if quota.is_none_or(|q| (q - expected.cpu_limit * 1_000_000.0).abs() > 0.5) {
        failures.push("SYSTEMD_CPU_QUOTA".to_owned());
    }
    if properties.get("MemoryMax").map(String::as_str) != Some(expected_mem_str.as_str()) {
        failures.push("SYSTEMD_MEMORY_MAX".to_owned());
    }
    if properties.get("MemorySwapMax").map(String::as_str) != Some("0") {
        failures.push("SYSTEMD_MEMORY_SWAP_MAX".to_owned());
    }
    if properties.get("CPUAccounting").map(String::as_str) != Some("yes")
        || properties.get("MemoryAccounting").map(String::as_str) != Some("yes")
    {
        failures.push("ACCOUNTING".to_owned());
    }
    if properties.get("KillMode").map(String::as_str) != Some("control-group") {
        failures.push("KILL_MODE".to_owned());
    }
    CgroupReadback {
        unit: unit.to_owned(),
        control_group,
        cpu_max: cpu_trimmed.to_owned(),
        memory_max: mem_trimmed.to_owned(),
        memory_swap_max: swap_trimmed.to_owned(),
        passed: failures.is_empty(),
        failures,
    }
}

fn validate_load_spec(spec: &WorkerLoadSpec) -> Result<(), String> {
    if spec.duration_ms == 0
        || spec.duration_ms > 86_400_000
        || !spec.requests_per_second.is_finite()
        || spec.requests_per_second <= 0.0
        || spec.requests_per_second > 100_000.0
        || spec.max_in_flight == 0
        || spec.max_in_flight > 10_000
        || spec.request_timeout_ms == 0
        || !spec.p95_ms.is_finite()
        || spec.p95_ms <= 0.0
        || !spec.p99_ms.is_finite()
        || spec.p99_ms < spec.p95_ms
        || spec.drain_timeout_ms == 0
        || ((spec.duration_ms as f64) * spec.requests_per_second / 1000.0).ceil() > 1_000_000.0
        || !spec.max_error_rate.is_finite()
        || !(0.0..=1.0).contains(&spec.max_error_rate)
        || !spec.max_latency_regression.is_finite()
        || spec.max_latency_regression < 0.0
    {
        return Err("WORKER_LOAD_SPEC_INVALID".to_owned());
    }
    Ok(())
}

async fn measure_worker_api_load(
    spec: &WorkerLoadSpec,
    client: &reqwest::Client,
    request_url: &str,
    token: &str,
) -> Result<WorkerLoadMeasurement, String> {
    validate_load_spec(spec)?;
    let offered = ((spec.duration_ms as f64) * spec.requests_per_second / 1000.0).ceil() as usize;
    let mut latencies: Vec<f64> = Vec::with_capacity(offered);
    let mut errors = 0usize;
    let mut dropped = 0usize;
    let mut max_scheduling_lag_ms = 0.0_f64;
    let mut join_set: JoinSet<(bool, f64)> = JoinSet::new();
    let start = Instant::now();

    for i in 0..offered {
        let due_ms = (i as f64) * 1000.0 / spec.requests_per_second;
        let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
        if elapsed_ms < due_ms {
            tokio::time::sleep(Duration::from_secs_f64((due_ms - elapsed_ms) / 1000.0)).await;
        }
        while let Some(res) = join_set.try_join_next() {
            if let Ok((ok, lat)) = res {
                if !ok {
                    errors += 1;
                }
                latencies.push(lat);
            } else {
                errors += 1;
            }
        }
        let lag = (start.elapsed().as_secs_f64() * 1000.0 - due_ms).max(0.0);
        if lag > max_scheduling_lag_ms {
            max_scheduling_lag_ms = lag;
        }
        if join_set.len() >= spec.max_in_flight {
            dropped += 1;
            continue;
        }
        let c = client.clone();
        let u = request_url.to_owned();
        let t = token.to_owned();
        let req_timeout = Duration::from_millis(spec.request_timeout_ms);
        join_set.spawn(async move {
            let began = Instant::now();
            let fut = async {
                let resp = c
                    .get(&u)
                    .bearer_auth(&t)
                    .header("accept", "application/json")
                    .send()
                    .await
                    .ok()?;
                if !resp.status().is_success() {
                    return Some(false);
                }
                let val: Value = resp.json().await.ok()?;
                Some(
                    val.as_object()
                        .and_then(|o| o.get("ok"))
                        .and_then(Value::as_bool)
                        == Some(true),
                )
            };
            let ok = matches!(tokio::time::timeout(req_timeout, fut).await, Ok(Some(true)));
            (ok, began.elapsed().as_secs_f64() * 1000.0)
        });
    }

    while let Some(res) = join_set.join_next().await {
        if let Ok((ok, lat)) = res {
            if !ok {
                errors += 1;
            }
            latencies.push(lat);
        } else {
            errors += 1;
        }
    }

    latencies.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let percentile = |p: f64| -> Option<f64> {
        if latencies.is_empty() {
            return None;
        }
        let idx = ((latencies.len() as f64 * p).ceil() as usize).saturating_sub(1);
        latencies.get(idx).copied()
    };

    Ok(WorkerLoadMeasurement {
        offered,
        completed: latencies.len(),
        errors,
        dropped,
        p95_ms: percentile(0.95),
        p99_ms: percentile(0.99),
        max_scheduling_lag_ms,
        error_rate: ((errors + dropped) as f64) / (offered.max(1) as f64),
    })
}

fn required_env(name: &str) -> Result<String, String> {
    std::env::var(name)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{name}_REQUIRED"))
}

fn integer_env(name: &str, fallback: u64, min: u64, max: u64) -> Result<u64, String> {
    match std::env::var(name) {
        Ok(raw) => {
            let val: u64 = raw.parse().map_err(|_| format!("{name}_INVALID"))?;
            if val < min || val > max {
                return Err(format!("{name}_INVALID"));
            }
            Ok(val)
        }
        Err(_) => Ok(fallback),
    }
}

fn float_env(name: &str, fallback: f64, min: f64, max: f64) -> Result<f64, String> {
    match std::env::var(name) {
        Ok(raw) => {
            let val: f64 = raw.parse().map_err(|_| format!("{name}_INVALID"))?;
            if !val.is_finite() || val < min || val > max {
                return Err(format!("{name}_INVALID"));
            }
            Ok(val)
        }
        Err(_) => Ok(fallback),
    }
}

fn resolve_target_url(base: &str, path: &str) -> Result<String, String> {
    let base_url =
        Url::parse(base).map_err(|_| "WORKER_ACCEPTANCE_TARGET_URL_INVALID".to_owned())?;
    base_url
        .join(path)
        .map(|u| u.to_string())
        .map_err(|_| "WORKER_ACCEPTANCE_TARGET_URL_INVALID".to_owned())
}

fn run_sync_command(args: &[String]) -> Result<String, String> {
    let Some((prog, rest)) = args.split_first() else {
        return Err("WORKER_ACCEPTANCE_COMMAND_EMPTY".to_owned());
    };
    let out = Command::new(prog)
        .args(rest)
        .output()
        .map_err(|e| format!("WORKER_ACCEPTANCE_COMMAND_FAILED:{prog}:{e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let snippet: String = stderr.chars().take(200).collect();
        return Err(format!("WORKER_ACCEPTANCE_COMMAND_FAILED:{prog}:{snippet}"));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

async fn json_request(
    client: &reqwest::Client,
    full_url: &str,
    token: &str,
    timeout_ms: u64,
    post_body: Option<Value>,
) -> Result<Map<String, Value>, String> {
    let mut req = if let Some(body) = post_body {
        client
            .post(full_url)
            .header("content-type", "application/json")
            .json(&body)
    } else {
        client.get(full_url)
    };
    req = req
        .header("accept", "application/json")
        .bearer_auth(token)
        .timeout(Duration::from_millis(timeout_ms));
    let resp = req
        .send()
        .await
        .map_err(|e| format!("WORKER_ACCEPTANCE_HTTP_ERROR:{e}"))?;
    let status = resp.status();
    let val: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(format!("WORKER_ACCEPTANCE_HTTP_{}", status.as_u16()));
    }
    val.as_object()
        .cloned()
        .ok_or_else(|| format!("WORKER_ACCEPTANCE_HTTP_{}", status.as_u16()))
}

fn units_from_environment() -> Result<Vec<String>, String> {
    let raw = required_env("WORKER_ACCEPTANCE_UNITS_JSON")?;
    let val: Value = serde_json::from_str(&raw)
        .map_err(|_| "WORKER_ACCEPTANCE_UNITS_JSON_INVALID".to_owned())?;
    let arr = val
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| "WORKER_ACCEPTANCE_UNITS_JSON_INVALID".to_owned())?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item
            .as_str()
            .filter(|u| SYSTEMD_UNIT_RE.is_match(u))
            .ok_or_else(|| "WORKER_ACCEPTANCE_UNITS_JSON_INVALID".to_owned())?;
        out.push(s.to_owned());
    }
    Ok(out)
}

fn read_linux_cgroups(
    units: &[String],
    expected: CgroupExpectation,
) -> Result<Vec<CgroupReadback>, String> {
    if std::env::consts::OS != "linux" {
        return Err("WORKER_ACCEPTANCE_LINUX_REQUIRED".to_owned());
    }
    let mut readbacks = Vec::with_capacity(units.len());
    for unit in units {
        let stdout = run_sync_command(&[
            "systemctl".to_owned(),
            "show".to_owned(),
            unit.clone(),
            "--property=CPUQuotaPerSecUSec,MemoryMax,MemorySwapMax,CPUAccounting,MemoryAccounting,KillMode,ControlGroup".to_owned(),
            "--all".to_owned(),
            "--no-pager".to_owned(),
        ])?;
        let props = parse_systemd_properties(&stdout)?;
        let cg = props
            .get("ControlGroup")
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("WORKER_ACCEPTANCE_CGROUP_MISSING:{unit}"))?;
        let root = format!("/sys/fs/cgroup{cg}");
        let cpu_max = fs::read_to_string(format!("{root}/cpu.max")).map_err(|e| e.to_string())?;
        let mem_max =
            fs::read_to_string(format!("{root}/memory.max")).map_err(|e| e.to_string())?;
        let swap_max =
            fs::read_to_string(format!("{root}/memory.swap.max")).map_err(|e| e.to_string())?;
        readbacks.push(verify_cgroup_readback(
            unit, &props, &cpu_max, &mem_max, &swap_max, expected,
        ));
    }
    Ok(readbacks)
}

pub async fn run_worker_horizontal_acceptance_cli(_args: &[String]) -> Result<(), String> {
    let now_str = jiff::Timestamp::now().to_string();
    let evidence_path = std::env::var("WORKER_ACCEPTANCE_EVIDENCE_PATH")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            format!(
                "worker-horizontal-acceptance-{}.json",
                now_str.replace([':', '.'], "-")
            )
        });

    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    };
    let mut evidence = Map::new();
    evidence.insert(
        "schema".to_owned(),
        json!("supacloud.worker-horizontal-acceptance.v1"),
    );
    evidence.insert("startedAt".to_owned(), json!(now_str));
    evidence.insert("platform".to_owned(), json!(platform));
    evidence.insert("status".to_owned(), json!("FAIL"));

    let outcome: Result<(), String> = async {
        if std::env::consts::OS != "linux" {
            return Err("WORKER_ACCEPTANCE_LINUX_REQUIRED".to_owned());
        }
        let target = required_env("WORKER_ACCEPTANCE_TARGET_URL")?;
        let token = required_env("WORKER_ACCEPTANCE_TOKEN")?;
        let candidate = required_env("WORKER_ACCEPTANCE_CANDIDATE")?;
        let hardware = required_env("WORKER_ACCEPTANCE_HARDWARE")?;
        let workload = required_env("WORKER_ACCEPTANCE_WORKLOAD")?;
        let units = units_from_environment()?;
        let replicas = integer_env("WORKER_ACCEPTANCE_REPLICAS", 1, 1, 256)?;
        let shards = integer_env("WORKER_ACCEPTANCE_SHARDS", 1, 1, 256)?;
        if units.len() as u64 != replicas * shards {
            return Err("WORKER_ACCEPTANCE_UNIT_COUNT_INVALID".to_owned());
        }
        let spec = WorkerLoadSpec {
            duration_ms: integer_env("WORKER_ACCEPTANCE_DURATION_SECONDS", 10, 1, 86_400)? * 1000,
            requests_per_second: float_env(
                "WORKER_ACCEPTANCE_REQUESTS_PER_SECOND",
                10.0,
                0.1,
                100_000.0,
            )?,
            max_in_flight: integer_env("WORKER_ACCEPTANCE_MAX_IN_FLIGHT", 32, 1, 10_000)? as usize,
            request_timeout_ms: integer_env(
                "WORKER_ACCEPTANCE_REQUEST_TIMEOUT_MS",
                5000,
                100,
                120_000,
            )?,
            p95_ms: float_env("WORKER_ACCEPTANCE_MAX_P95_MS", 500.0, 0.1, 120_000.0)?,
            p99_ms: float_env("WORKER_ACCEPTANCE_MAX_P99_MS", 1000.0, 0.1, 120_000.0)?,
            max_error_rate: float_env("WORKER_ACCEPTANCE_MAX_ERROR_RATE", 0.0, 0.0, 1.0)?,
            max_latency_regression: float_env(
                "WORKER_ACCEPTANCE_MAX_LATENCY_REGRESSION",
                1.0,
                0.0,
                20.0,
            )?,
            drain_timeout_ms: integer_env(
                "WORKER_ACCEPTANCE_DRAIN_TIMEOUT_SECONDS",
                600,
                1,
                86_400,
            )? * 1000,
        };
        if std::env::var("WORKER_ACCEPTANCE_LONG_SOAK").ok().as_deref() == Some("true")
            && spec.duration_ms < 1_800_000
        {
            return Err("WORKER_ACCEPTANCE_LONG_SOAK_REQUIRES_30_MINUTES".to_owned());
        }
        let expected = CgroupExpectation {
            cpu_limit: float_env("WORKER_ACCEPTANCE_CPU_LIMIT", 0.5, 0.01, 64.0)?,
            memory_limit_mi_b: integer_env(
                "WORKER_ACCEPTANCE_MEMORY_LIMIT_MIB",
                256,
                16,
                1_048_576,
            )?,
        };
        let max_queue_age_seconds = float_env(
            "WORKER_ACCEPTANCE_MAX_QUEUE_AGE_SECONDS",
            120.0,
            0.0,
            86_400.0,
        )?;
        let crash = parse_json_command(
            std::env::var("WORKER_ACCEPTANCE_CRASH_COMMAND")
                .ok()
                .as_deref(),
            "CRASH",
        )?;
        let restart = parse_json_command(
            std::env::var("WORKER_ACCEPTANCE_RESTART_COMMAND")
                .ok()
                .as_deref(),
            "RESTART",
        )?;
        let request_path = std::env::var("WORKER_ACCEPTANCE_REQUEST_PATH")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/acceptance/request".to_owned());
        let start_batch_path = std::env::var("WORKER_ACCEPTANCE_START_BATCH_PATH")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/acceptance/batch".to_owned());
        let status_template = std::env::var("WORKER_ACCEPTANCE_BATCH_STATUS_PATH")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/acceptance/batch/{id}".to_owned());
        let effect_template = std::env::var("WORKER_ACCEPTANCE_EFFECT_PATH")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/acceptance/effect/{id}".to_owned());

        let client = reqwest::Client::builder()
            .build()
            .map_err(|e| e.to_string())?;
        let req_url = resolve_target_url(&target, &request_path)?;
        let baseline = measure_worker_api_load(&spec, &client, &req_url, &token).await?;

        let batch_body = json_request(
            &client,
            &resolve_target_url(&target, &start_batch_path)?,
            &token,
            spec.request_timeout_ms,
            Some(json!({
                "durationSeconds": spec.duration_ms / 1000,
                "replicas": replicas,
                "shards": shards,
            })),
        )
        .await?;
        let batch_operation_id = batch_body
            .get("operationId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 200)
            .ok_or_else(|| "WORKER_ACCEPTANCE_BATCH_ID_INVALID".to_owned())?
            .to_owned();

        run_sync_command(&crash)?;
        run_sync_command(&restart)?;

        let mixed_sample = measure_worker_api_load(&spec, &client, &req_url, &token).await?;

        let peak_age_bits = Arc::new(AtomicU64::new(0.0_f64.to_bits()));
        let drain_began = Instant::now();
        let drain_budget = Duration::from_millis(spec.drain_timeout_ms);
        let encoded_id = utf8_percent_encode(&batch_operation_id, PATH_SEGMENT_SET).to_string();
        let status_url =
            resolve_target_url(&target, &status_template.replace("{id}", &encoded_id))?;
        let mut batch_complete = false;
        while drain_began.elapsed() < drain_budget {
            let rem = drain_budget.saturating_sub(drain_began.elapsed());
            if let Ok(resp) = client
                .get(&status_url)
                .bearer_auth(&token)
                .header("accept", "application/json")
                .timeout(rem.min(Duration::from_millis(spec.request_timeout_ms)))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<Value>().await {
                        if let Some(obj) = val.as_object() {
                            if let Some(age) = obj
                                .get("oldestQueueAgeSeconds")
                                .and_then(Value::as_f64)
                                .filter(|a| a.is_finite() && *a >= 0.0)
                            {
                                let prev = f64::from_bits(peak_age_bits.load(Ordering::Relaxed));
                                if age > prev {
                                    peak_age_bits.store(age.to_bits(), Ordering::Relaxed);
                                }
                            }
                            if obj.get("completed").and_then(Value::as_bool) == Some(true) {
                                batch_complete = true;
                                break;
                            }
                        }
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(100.min(spec.drain_timeout_ms))).await;
        }
        let drain_observed_ms = drain_began.elapsed().as_secs_f64() * 1000.0;
        let peak_oldest_queue_age_seconds = f64::from_bits(peak_age_bits.load(Ordering::Relaxed));

        let within = |sample: &WorkerLoadMeasurement| -> bool {
            sample.p95_ms.is_some_and(|p95| p95 <= spec.p95_ms)
                && sample.p99_ms.is_some_and(|p99| p99 <= spec.p99_ms)
                && sample.error_rate <= spec.max_error_rate
                && sample.dropped == 0
                && sample.max_scheduling_lag_ms <= (1000.0 / spec.requests_per_second).max(10.0)
        };
        let regression_ok = baseline.p99_ms.is_some_and(|b99| {
            mixed_sample
                .p99_ms
                .is_some_and(|m99| m99 <= b99.max(1.0) * (1.0 + spec.max_latency_regression))
        });
        let load_passed =
            within(&baseline) && within(&mixed_sample) && regression_ok && batch_complete;

        let mixed_result = WorkerMixedLoadResult {
            schema: "supacloud.worker-load-acceptance.v1".to_owned(),
            observed_at: jiff::Timestamp::now().to_string(),
            spec,
            baseline,
            mixed: mixed_sample,
            batch_operation_id: batch_operation_id.clone(),
            batch_complete,
            drain_observed_ms,
            passed: load_passed,
        };

        let effect_url =
            resolve_target_url(&target, &effect_template.replace("{id}", &encoded_id))?;
        let effect =
            json_request(&client, &effect_url, &token, spec.request_timeout_ms, None).await?;
        if effect.get("effectCount").and_then(Value::as_u64) != Some(1) {
            return Err("WORKER_ACCEPTANCE_DUPLICATE_EFFECT".to_owned());
        }
        if peak_oldest_queue_age_seconds > max_queue_age_seconds {
            return Err("WORKER_ACCEPTANCE_QUEUE_AGE_FAILED".to_owned());
        }
        let cgroups = read_linux_cgroups(&units, expected)?;
        if cgroups.iter().any(|r| !r.passed) {
            return Err("WORKER_ACCEPTANCE_CGROUP_FAILED".to_owned());
        }

        evidence.insert("target".to_owned(), json!(target));
        evidence.insert("candidate".to_owned(), json!(candidate));
        evidence.insert("hardware".to_owned(), json!(hardware));
        evidence.insert("workload".to_owned(), json!(workload));
        evidence.insert("replicas".to_owned(), json!(replicas));
        evidence.insert("shards".to_owned(), json!(shards));
        evidence.insert("units".to_owned(), json!(units));
        evidence.insert("spec".to_owned(), serde_json::to_value(spec).unwrap());
        evidence.insert(
            "mixedLoad".to_owned(),
            serde_json::to_value(&mixed_result).unwrap(),
        );
        evidence.insert(
            "peakOldestQueueAgeSeconds".to_owned(),
            json!(peak_oldest_queue_age_seconds),
        );
        evidence.insert(
            "maxQueueAgeSeconds".to_owned(),
            json!(max_queue_age_seconds),
        );
        evidence.insert("idempotentEffect".to_owned(), Value::Object(effect));
        evidence.insert("cgroups".to_owned(), serde_json::to_value(cgroups).unwrap());
        evidence.insert(
            "status".to_owned(),
            json!(if mixed_result.passed { "PASS" } else { "FAIL" }),
        );
        if !mixed_result.passed {
            return Err("WORKER_ACCEPTANCE_LOAD_GATE_FAILED".to_owned());
        }
        Ok(())
    }
    .await;

    if let Err(ref err) = outcome {
        evidence.insert("error".to_owned(), json!(err));
    }
    evidence.insert(
        "finishedAt".to_owned(),
        json!(jiff::Timestamp::now().to_string()),
    );
    let _ = fs::write(
        &evidence_path,
        serde_json::to_string_pretty(&Value::Object(evidence.clone())).unwrap(),
    );
    let mut printed = evidence.clone();
    printed.insert("evidencePath".to_owned(), json!(evidence_path));
    println!(
        "{}",
        serde_json::to_string_pretty(&Value::Object(printed)).unwrap()
    );
    if evidence.get("status").and_then(Value::as_str) != Some("PASS") {
        std::process::exit(2);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_json_commands_systemd_properties_and_cgroup_v2_readbacks() {
        assert_eq!(
            parse_json_command(Some(r#"["systemctl","restart","u.service"]"#), "RESTART").unwrap(),
            vec!["systemctl", "restart", "u.service"]
        );
        assert!(parse_json_command(None, "CRASH").is_err());
        assert!(parse_json_command(Some("[]"), "CRASH").is_err());

        let props = parse_systemd_properties(
            "ControlGroup=/system.slice/supacloud-worker-supervisor.service\n\
             CPUQuotaPerSecUSec=500ms\n\
             MemoryMax=268435456\n\
             MemorySwapMax=0\n\
             CPUAccounting=yes\n\
             MemoryAccounting=yes\n\
             KillMode=control-group\n",
        )
        .unwrap();

        let ok = verify_cgroup_readback(
            "supacloud-worker-supervisor.service",
            &props,
            "50000 100000\n",
            "268435456\n",
            "0\n",
            CgroupExpectation {
                cpu_limit: 0.5,
                memory_limit_mi_b: 256,
            },
        );
        assert!(ok.passed, "unexpected failures: {:?}", ok.failures);

        let bad = verify_cgroup_readback(
            "supacloud-worker-supervisor.service",
            &props,
            "80000 100000\n",
            "268435456\n",
            "max\n",
            CgroupExpectation {
                cpu_limit: 0.5,
                memory_limit_mi_b: 256,
            },
        );
        assert!(!bad.passed);
        assert!(bad.failures.contains(&"CPU_MAX".to_owned()));
        assert!(bad.failures.contains(&"MEMORY_SWAP_MAX".to_owned()));
    }
}
