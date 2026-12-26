//! Native Rust host log collector (`journalctl` + per-project `.logs/*.log`) and active
//! `projects.config.log_drains` forwarder, replacing `local-log-collector.worker.ts` and
//! `log-drain-forwarder.worker.ts` in single-track mode.

use deadpool_postgres::Pool;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use supacloud_runtime_core::lifecycle::DaemonLifecycle;
use supacloud_runtime_core::pg_pool::build_pg_pool;
use supacloud_runtime_core::security::{format_iso8601_utc_ms, is_valid_project_ref};
use supacloud_runtime_core::ssrf::resolve_and_validate_outbound_url;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tracing::{debug, info, warn};

const JOURNAL_UNITS: &[&str] = &[
    "supacloud.service",
    "supacloud-edge-gateway.service",
    "supacloud-edge-runtime.service",
    "supacloud-realtime.service",
    "supacloud-realtime-gateway.service",
    "supacloud-opsd.service",
    "supacloud-data-gateway.service",
    "supacloud-worker-supervisor.service",
    "patroni.service",
    "supacloud-gotrue@*.service",
    "supacloud-postrust@*.service",
    "supacloud-storage@*.service",
    "supacloud-postgres@*.service",
];
const JOURNAL_INITIAL_BACKFILL: &str = "15 minutes ago";
const FUNCTION_POLL_MS: u64 = 5_000;
const DRAIN_POLL_MS: u64 = 15_000;
const MAX_FUNCTION_READ_BYTES: u64 = 1_048_576;
const INITIAL_FUNCTION_BACKFILL_BYTES: u64 = 1_048_576;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CollectorState {
    #[serde(rename = "journalCursor", skip_serializing_if = "Option::is_none")]
    pub journal_cursor: Option<String>,
    #[serde(rename = "functionOffsets", default)]
    pub function_offsets: HashMap<String, u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct VictoriaLogWrite {
    pub timestamp: String,
    pub message: String,
    pub service: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activation_id: Option<String>,
    pub severity: String,
    pub unit: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Debug, Default)]
pub struct LogPipelineMetrics {
    pub journal_events_ingested: AtomicU64,
    pub function_events_ingested: AtomicU64,
    pub drain_events_forwarded: AtomicU64,
    pub drain_errors: AtomicU64,
    pub last_ingestion_delay_ms: AtomicU64,
}

impl LogPipelineMetrics {
    pub fn snapshot(&self) -> Value {
        json!({
            "journal_events_ingested": self.journal_events_ingested.load(Ordering::Relaxed),
            "function_events_ingested": self.function_events_ingested.load(Ordering::Relaxed),
            "drain_events_forwarded": self.drain_events_forwarded.load(Ordering::Relaxed),
            "drain_errors": self.drain_errors.load(Ordering::Relaxed),
            "last_ingestion_delay_ms": self.last_ingestion_delay_ms.load(Ordering::Relaxed),
        })
    }
}

fn is_jwt_segment(seg: &str) -> bool {
    seg.len() >= 10
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn redact_inline_jwts(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find("eyJ") {
        out.push_str(&rest[..idx]);
        let candidate = &rest[idx..];
        let end = candidate
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.'))
            .unwrap_or(candidate.len());
        let token = &candidate[..end];
        let mut parts = token.split('.');
        if let (Some(a), Some(b), Some(c), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        {
            if is_jwt_segment(a) && is_jwt_segment(b) && is_jwt_segment(c) {
                out.push_str("[REDACTED]");
                rest = &candidate[end..];
                continue;
            }
        }
        out.push_str("eyJ");
        rest = &candidate[3..];
    }
    out.push_str(rest);
    out
}

fn redact_scheme_dsns(input: &str) -> String {
    const SCHEMES: &[&str] = &[
        "postgresql://",
        "postgres://",
        "mysql://",
        "mongodb+srv://",
        "mongodb://",
        "redis://",
    ];
    let mut current = input.to_owned();
    for scheme in SCHEMES {
        let prefix_name = scheme.trim_end_matches("://");
        let mut guard = 0usize;
        loop {
            guard += 1;
            if guard > 128 {
                break;
            }
            let lower = current.to_ascii_lowercase();
            let Some(pos) = lower.find(scheme) else {
                break;
            };
            let after = &current[pos..];
            let end = after
                .find(|c: char| c.is_whitespace() || c == ',' || c == ';' || c == '"' || c == '\'')
                .unwrap_or(after.len());
            let mut next = String::with_capacity(current.len());
            next.push_str(&current[..pos]);
            next.push_str(prefix_name);
            next.push_str("=[REDACTED]");
            next.push_str(&after[end..]);
            current = next;
        }
    }
    current
}

pub fn redact_log_message(message: &str) -> String {
    let mut msg = redact_inline_jwts(&redact_scheme_dsns(message));
    const SECRET_KEYS: &[&str] = &[
        "proxy-authorization",
        "authorization",
        "set-cookie",
        "cookie",
        "access_token",
        "access-token",
        "refresh_token",
        "refresh-token",
        "id_token",
        "id-token",
        "jwt",
    ];
    for key in SECRET_KEYS {
        let lower = msg.to_ascii_lowercase();
        if let Some(idx) = lower.find(key) {
            let key_end = idx + key.len();
            let tail = &msg[key_end..];
            let trimmed = tail.trim_start_matches([' ', '\t']);
            if let Some(after_sep) = trimmed
                .strip_prefix(':')
                .or_else(|| trimmed.strip_prefix('='))
            {
                let original_key = &msg[idx..key_end];
                let val = after_sep.trim_start_matches([' ', '\t']);
                let val_end = if *key == "cookie" || *key == "set-cookie" {
                    val.find(['\r', '\n']).unwrap_or(val.len())
                } else {
                    let body = val
                        .strip_prefix("Bearer ")
                        .or_else(|| val.strip_prefix("bearer "))
                        .unwrap_or(val);
                    let delta = val.len() - body.len();
                    delta
                        + body
                            .find(|c: char| c.is_whitespace() || c == ',' || c == ';')
                            .unwrap_or(body.len())
                };
                let consumed =
                    (tail.len() - after_sep.len()) + (after_sep.len() - val.len()) + val_end;
                let mut replaced = String::with_capacity(msg.len());
                replaced.push_str(&msg[..idx]);
                replaced.push_str(original_key);
                replaced.push_str("=[REDACTED]");
                replaced.push_str(&msg[key_end + consumed..]);
                msg = replaced;
            }
        }
    }
    msg
}

pub fn severity_for_priority(priority: Option<i64>, message: &str) -> &'static str {
    if let Some(level) = priority {
        if level <= 3 {
            return "error";
        }
        if level == 4 {
            return "warning";
        }
        if level >= 7 {
            return "debug";
        }
    }
    let lower = message.to_ascii_lowercase();
    if lower.contains("error") || lower.contains("fatal") || lower.contains("panic") {
        return "error";
    }
    if lower.contains("warn") {
        return "warning";
    }
    "info"
}

pub fn project_log_fields(unit: &str) -> (Option<String>, String, Option<String>) {
    if let Some(rest) = unit
        .strip_prefix("supacloud-")
        .and_then(|s| s.strip_suffix(".service"))
    {
        if let Some((svc_kind, project_ref)) = rest.split_once('@') {
            if is_valid_project_ref(project_ref) {
                let mapped = match svc_kind {
                    "gotrue" => Some("auth"),
                    "pgrst" | "postrust" => Some("postrust"),
                    "storage" => Some("storage"),
                    "postgres" => Some("database"),
                    _ => None,
                };
                if let Some(service_name) = mapped {
                    return (Some(project_ref.to_owned()), service_name.to_owned(), None);
                }
            }
        }
    }
    match unit {
        "supacloud-edge-runtime.service" => (None, "functions-runtime".to_owned(), None),
        "supacloud-edge-gateway.service" => (None, "gateway".to_owned(), None),
        "supacloud-opsd.service" => (None, "opsd".to_owned(), None),
        "supacloud-data-gateway.service" => (None, "data-gateway".to_owned(), None),
        "supacloud-worker-supervisor.service" => (None, "worker-supervisor".to_owned(), None),
        _ => {
            let clean = unit
                .strip_prefix("supacloud-")
                .unwrap_or(unit)
                .strip_suffix(".service")
                .unwrap_or(unit);
            (
                None,
                if clean.is_empty() {
                    "system".to_owned()
                } else {
                    clean.to_owned()
                },
                None,
            )
        }
    }
}

pub fn parse_journal_event(record: &Value) -> Option<(String, VictoriaLogWrite)> {
    let cursor = record.get("__CURSOR")?.as_str()?.trim();
    let unit = record.get("_SYSTEMD_UNIT")?.as_str()?.trim();
    let raw_msg = record.get("MESSAGE")?.as_str()?;
    if cursor.is_empty() || unit.is_empty() || raw_msg.is_empty() {
        return None;
    }

    let ts_ms = record
        .get("__REALTIME_TIMESTAMP")
        .and_then(|v| {
            v.as_str()
                .and_then(|s| s.parse::<u64>().ok())
                .or_else(|| v.as_u64())
        })
        .map(|micros| micros / 1_000)
        .unwrap_or_else(now_ms);

    let prio = record.get("PRIORITY").and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))
    });

    let (message, metadata) = extract_structured_message(raw_msg);
    let (project_ref, service, activation_id) = project_log_fields(unit);

    Some((
        cursor.to_owned(),
        VictoriaLogWrite {
            timestamp: format_iso8601_utc_ms(ts_ms),
            message: redact_log_message(&message),
            service,
            project_ref,
            activation_id,
            severity: severity_for_priority(prio, &message).to_owned(),
            unit: unit.to_owned(),
            metadata,
        },
    ))
}

fn extract_structured_message(raw_msg: &str) -> (String, Option<Map<String, Value>>) {
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(raw_msg) else {
        return (raw_msg.to_owned(), None);
    };
    let msg = obj
        .get("msg")
        .and_then(Value::as_str)
        .or_else(|| obj.get("message").and_then(Value::as_str))
        .unwrap_or(raw_msg)
        .to_owned();
    let mut meta = Map::new();
    for key in [
        "trace_id",
        "request_id",
        "span_id",
        "traceparent",
        "x-supacloud-trace-id",
        "x-request-id",
    ] {
        if let Some(val) = obj.get(key) {
            if val.is_string() || val.is_number() || val.is_boolean() {
                meta.insert(key.to_owned(), val.clone());
            }
        }
    }
    (msg, (!meta.is_empty()).then_some(meta))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn load_collector_state(path: &Path) -> CollectorState {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_collector_state_atomic(path: &Path, state: &CollectorState) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp-{}-{}", std::process::id(), now_ms()));
    let body = format!(
        "{}\n",
        serde_json::to_string(state).unwrap_or_else(|_| "{}".into())
    );
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(body.as_bytes())?;
        f.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&tmp, body.as_bytes())?;
    }
    std::fs::rename(&tmp, path)
}

pub fn collect_function_logs_once(
    functions_dir: &Path,
    state: &mut CollectorState,
) -> Vec<VictoriaLogWrite> {
    let mut events = Vec::new();
    let Ok(projects) = std::fs::read_dir(functions_dir) else {
        return events;
    };
    for entry in projects.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if !ft.is_dir() || ft.is_symlink() {
            continue;
        }
        let Some(project_ref) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !is_valid_project_ref(&project_ref) {
            continue;
        }
        let log_dir = entry.path().join(".logs");
        let Ok(dir_meta) = std::fs::symlink_metadata(&log_dir) else {
            continue;
        };
        if !dir_meta.file_type().is_dir() || dir_meta.file_type().is_symlink() {
            continue;
        }
        let Ok(files) = std::fs::read_dir(&log_dir) else {
            continue;
        };
        for file_entry in files.flatten() {
            let file_path = file_entry.path();
            if file_path.extension().and_then(|s| s.to_str()) != Some("log") {
                continue;
            }
            let Ok(meta) = std::fs::symlink_metadata(&file_path) else {
                continue;
            };
            if !meta.file_type().is_file() || meta.file_type().is_symlink() {
                continue;
            }
            let size = meta.len();
            let key = file_path.to_string_lossy().into_owned();
            let offset = match state.function_offsets.get(&key).copied() {
                None => size.saturating_sub(INITIAL_FUNCTION_BACKFILL_BYTES),
                Some(prev) => prev.min(size),
            };
            if offset >= size {
                continue;
            }
            let to_read = (size - offset).min(MAX_FUNCTION_READ_BYTES) as usize;
            let Ok(mut fh) = std::fs::File::open(&file_path) else {
                continue;
            };
            if fh.seek(SeekFrom::Start(offset)).is_err() {
                continue;
            }
            let mut buf = vec![0u8; to_read];
            let Ok(n) = fh.read(&mut buf) else { continue };
            if n == 0 {
                continue;
            }
            let text = String::from_utf8_lossy(&buf[..n]);
            let Some(last_nl) = text.rfind('\n') else {
                state.function_offsets.insert(key, offset + n as u64);
                continue;
            };
            let complete = &text[..=last_nl];
            let next_offset = offset + complete.len() as u64;
            for line in complete.lines().filter(|l| !l.trim().is_empty()) {
                events.push(parse_function_log_line(&project_ref, line));
            }
            state.function_offsets.insert(key, next_offset);
        }
    }
    events
}

fn parse_function_log_line(project_ref: &str, raw_line: &str) -> VictoriaLogWrite {
    if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(raw_line) {
        let msg = obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or(raw_line);
        let ts = obj
            .get("timestamp")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format_iso8601_utc_ms(now_ms()));
        let prio = obj
            .get("severity")
            .or_else(|| obj.get("level"))
            .and_then(Value::as_i64);
        VictoriaLogWrite {
            timestamp: ts,
            message: redact_log_message(msg),
            service: "functions".to_owned(),
            project_ref: Some(project_ref.to_owned()),
            activation_id: None,
            severity: severity_for_priority(prio, msg).to_owned(),
            unit: "supacloud-edge-function".to_owned(),
            metadata: None,
        }
    } else {
        VictoriaLogWrite {
            timestamp: format_iso8601_utc_ms(now_ms()),
            message: redact_log_message(raw_line),
            service: "functions".to_owned(),
            project_ref: Some(project_ref.to_owned()),
            activation_id: None,
            severity: severity_for_priority(None, raw_line).to_owned(),
            unit: "supacloud-edge-function".to_owned(),
            metadata: None,
        }
    }
}

fn parse_env_bool_flag(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.eq_ignore_ascii_case("false") && trimmed != "0"
}

pub(crate) fn resolve_logs_enabled(
    logs_enabled_env: Option<&str>,
    supacloud_logs_enabled_env: Option<&str>,
) -> bool {
    if let Some(v) = logs_enabled_env.filter(|s| !s.trim().is_empty()) {
        return parse_env_bool_flag(v);
    }
    if let Some(v) = supacloud_logs_enabled_env.filter(|s| !s.trim().is_empty()) {
        return parse_env_bool_flag(v);
    }
    true
}

#[derive(Debug, Clone)]
pub struct LogPipelineConfig {
    pub logs_enabled: bool,
    pub journal_enabled: bool,
    pub drain_forwarder_enabled: bool,
    pub state_file: PathBuf,
    pub functions_dir: PathBuf,
    pub victorialogs_url: String,
    pub database_url: Option<String>,
    pub allow_private_drain_ips: bool,
}

pub(crate) fn parse_log_pipeline_engine_enabled(raw: Option<&str>) -> Result<bool, String> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(true);
    };
    match trimmed.to_ascii_lowercase().as_str() {
        "rust" => Ok(true),
        "disabled" | "off" | "false" | "0" => Ok(false),
        "legacy-bun" => Err(
            "SUPACLOUD_LOG_PIPELINE_ENGINE='legacy-bun' has been retired; use 'rust' or 'disabled'"
                .to_owned(),
        ),
        _ => Err(format!(
            "Unsupported SUPACLOUD_LOG_PIPELINE_ENGINE='{trimmed}'; expected 'rust' or 'disabled'"
        )),
    }
}

impl LogPipelineConfig {
    pub fn from_env() -> Option<Self> {
        let raw_engine = std::env::var("SUPACLOUD_LOG_PIPELINE_ENGINE").ok();
        if !parse_log_pipeline_engine_enabled(raw_engine.as_deref())
            .expect("invalid SUPACLOUD_LOG_PIPELINE_ENGINE configuration")
        {
            return None;
        }
        let logs_enabled = resolve_logs_enabled(
            std::env::var("LOGS_ENABLED").ok().as_deref(),
            std::env::var("SUPACLOUD_LOGS_ENABLED").ok().as_deref(),
        );
        let journal_enabled = std::env::var("LOG_COLLECTOR_JOURNAL_ENABLED")
            .map(|v| v != "false" && v != "0")
            .unwrap_or(true);
        let drain_forwarder_enabled = std::env::var("LOG_DRAIN_FORWARDER_ENABLED")
            .map(|v| v != "false" && v != "0")
            .unwrap_or(true);
        let state_dir = PathBuf::from(
            std::env::var("LOG_COLLECTOR_STATE_DIR")
                .unwrap_or_else(|_| "/var/lib/supacloud/log-collector".to_owned()),
        );
        let functions_dir = PathBuf::from(
            std::env::var("EDGE_FUNCTIONS_DIR")
                .unwrap_or_else(|_| "/var/supacloud/functions".to_owned()),
        );
        let victorialogs_url = std::env::var("VICTORIALOGS_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:9428".to_owned())
            .trim_end_matches('/')
            .to_owned();
        let database_url = std::env::var("DATABASE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let allow_private_drain_ips = std::env::var("WEBHOOK_ALLOW_PRIVATE_TARGETS")
            .map(|v| v == "true" || v == "1")
            .unwrap_or(false);

        Some(Self {
            logs_enabled,
            journal_enabled,
            drain_forwarder_enabled,
            state_file: state_dir.join("state.json"),
            functions_dir,
            victorialogs_url,
            database_url,
            allow_private_drain_ips,
        })
    }
}

pub struct LogPipelineRuntime {
    pub cfg: LogPipelineConfig,
    pub metrics: Arc<LogPipelineMetrics>,
    state: Arc<Mutex<CollectorState>>,
    pg_pool: Option<Pool>,
    http: reqwest::Client,
    drain_http: reqwest::Client,
    lifecycle: DaemonLifecycle,
}

impl LogPipelineRuntime {
    pub fn new(cfg: LogPipelineConfig, lifecycle: DaemonLifecycle) -> Arc<Self> {
        let initial_state = load_collector_state(&cfg.state_file);
        let pg_pool = cfg
            .database_url
            .as_deref()
            .and_then(|dsn| build_pg_pool(dsn, 2).ok());
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .expect("victorialogs http client");
        let drain_http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("log drain http client");

        Arc::new(Self {
            cfg,
            metrics: Arc::new(LogPipelineMetrics::default()),
            state: Arc::new(Mutex::new(initial_state)),
            pg_pool,
            http,
            drain_http,
            lifecycle,
        })
    }

    pub fn spawn(self: &Arc<Self>) {
        if self.cfg.logs_enabled {
            if self.cfg.journal_enabled {
                let rt = self.clone();
                let cancel = self.lifecycle.child_token();
                self.lifecycle.spawn(async move {
                    rt.run_journal_loop(cancel).await;
                });
            }
            let rt = self.clone();
            let cancel = self.lifecycle.child_token();
            self.lifecycle.spawn(async move {
                rt.run_function_logs_loop(cancel).await;
            });
        }
        if self.cfg.drain_forwarder_enabled && self.pg_pool.is_some() {
            let rt = self.clone();
            let cancel = self.lifecycle.child_token();
            self.lifecycle.spawn(async move {
                rt.run_drain_forwarder_loop(cancel).await;
            });
        }
        info!("Started Rust LocalLogCollector & LogDrainForwarder pipeline");
    }

    async fn ingest_victorialogs(&self, events: &[VictoriaLogWrite]) -> Result<(), String> {
        if events.is_empty() {
            return Ok(());
        }
        let mut body = String::with_capacity(events.len() * 192);
        for ev in events {
            let mut row = Map::new();
            row.insert("_time".into(), Value::String(ev.timestamp.clone()));
            row.insert("_msg".into(), Value::String(ev.message.clone()));
            row.insert("service".into(), Value::String(ev.service.clone()));
            row.insert(
                "project_ref".into(),
                Value::String(ev.project_ref.clone().unwrap_or_default()),
            );
            if let Some(ref act) = ev.activation_id {
                row.insert("activation_id".into(), Value::String(act.clone()));
            }
            row.insert("severity".into(), Value::String(ev.severity.clone()));
            row.insert("_SYSTEMD_UNIT".into(), Value::String(ev.unit.clone()));
            if let Some(ref meta) = ev.metadata {
                for (k, v) in meta {
                    row.insert(k.clone(), v.clone());
                }
            }
            if let Ok(line) = serde_json::to_string(&Value::Object(row)) {
                body.push_str(&line);
                body.push('\n');
            }
        }
        let resp = self
            .http
            .post(format!("{}/insert/jsonline", self.cfg.victorialogs_url))
            .header("content-type", "application/stream+json")
            .body(body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("VictoriaLogs HTTP {}", resp.status()));
        }
        Ok(())
    }

    async fn run_journal_loop(self: Arc<Self>, cancel: tokio_util::sync::CancellationToken) {
        loop {
            if cancel.is_cancelled() {
                break;
            }
            let cursor = self.state.lock().journal_cursor.clone();
            let mut cmd = Command::new("journalctl");
            cmd.args(["--follow", "--no-pager", "--output=json"]);
            if let Some(ref cur) = cursor {
                cmd.arg(format!("--after-cursor={cur}"));
            } else {
                cmd.arg(format!("--since={JOURNAL_INITIAL_BACKFILL}"));
            }
            for unit in JOURNAL_UNITS {
                cmd.args(["-u", unit]);
            }
            cmd.stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);

            let Ok(mut child) = cmd.spawn() else {
                debug!("journalctl not available on host; skipping journal stream");
                break;
            };
            let Some(stdout) = child.stdout.take() else {
                break;
            };
            let mut lines = BufReader::new(stdout).lines();
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => {
                        let _ = child.kill().await;
                        return;
                    }
                    next_line = lines.next_line() => {
                        match next_line {
                            Ok(Some(line)) => {
                                if line.trim().is_empty() {
                                    continue;
                                }
                                if let Ok(val) = serde_json::from_str::<Value>(&line) {
                                    if let Some((new_cursor, ev)) = parse_journal_event(&val) {
                                        if self.ingest_victorialogs(std::slice::from_ref(&ev)).await.is_ok() {
                                            self.metrics.journal_events_ingested.fetch_add(1, Ordering::Relaxed);
                                            let snapshot = {
                                                let mut st = self.state.lock();
                                                st.journal_cursor = Some(new_cursor);
                                                st.clone()
                                            };
                                            if let Err(err) = save_collector_state_atomic(&self.cfg.state_file, &snapshot) {
                                                warn!(path = %self.cfg.state_file.display(), error = %err, "Failed to persist journal collector cursor state");
                                            }
                                        }
                                    }
                                }
                            }
                            Ok(None) | Err(_) => break,
                        }
                    }
                }
            }
            let status = child.wait().await.ok();
            if status.is_some_and(|s| !s.success()) && cursor.is_some() {
                let snapshot = {
                    let mut st = self.state.lock();
                    st.journal_cursor = None;
                    st.clone()
                };
                if let Err(err) = save_collector_state_atomic(&self.cfg.state_file, &snapshot) {
                    warn!(path = %self.cfg.state_file.display(), error = %err, "Failed to persist reset journal cursor state");
                }
            }
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            }
        }
    }

    async fn run_function_logs_loop(self: Arc<Self>, cancel: tokio_util::sync::CancellationToken) {
        let mut ticker = tokio::time::interval(Duration::from_millis(FUNCTION_POLL_MS));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = ticker.tick() => {
                    let functions_dir = self.cfg.functions_dir.clone();
                    let mut next_state = self.state.lock().clone();
                    let events = collect_function_logs_once(&functions_dir, &mut next_state);
                    if !events.is_empty() && self.ingest_victorialogs(&events).await.is_ok() {
                        self.metrics.function_events_ingested.fetch_add(events.len() as u64, Ordering::Relaxed);
                        *self.state.lock() = next_state.clone();
                        if let Err(err) = save_collector_state_atomic(&self.cfg.state_file, &next_state) {
                            warn!(path = %self.cfg.state_file.display(), error = %err, "Failed to persist function log offsets state");
                        }
                    }
                }
            }
        }
    }

    async fn run_drain_forwarder_loop(
        self: Arc<Self>,
        cancel: tokio_util::sync::CancellationToken,
    ) {
        let mut last_seen_ms: HashMap<String, u64> = HashMap::new();
        let mut ticker = tokio::time::interval(Duration::from_millis(DRAIN_POLL_MS));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = ticker.tick() => {
                    if let Err(err) = self.poll_drains_once(&mut last_seen_ms).await {
                        debug!(error = %err, "log-drain-forwarder poll cycle skipped");
                    }
                }
            }
        }
    }

    async fn poll_drains_once(
        &self,
        last_seen_ms: &mut HashMap<String, u64>,
    ) -> Result<(), String> {
        let Some(ref pool) = self.pg_pool else {
            return Ok(());
        };
        let client = pool.get().await.map_err(|e| e.to_string())?;
        let stmt = client
            .prepare_cached(
                "SELECT ref, config FROM projects WHERE deleted_at IS NULL AND status = 'active'",
            )
            .await
            .map_err(|e| e.to_string())?;
        let rows = client.query(&stmt, &[]).await.map_err(|e| e.to_string())?;

        for row in rows {
            let project_ref: String = row.get(0);
            let cfg_val: Option<Value> = row.get(1);
            let Some(drains) = cfg_val
                .as_ref()
                .and_then(|c| c.get("log_drains"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            let active_drains: Vec<&Value> = drains
                .iter()
                .filter(|d| d.get("enabled").and_then(Value::as_bool) != Some(false))
                .collect();
            if active_drains.is_empty() {
                continue;
            }

            for (unit, label) in [
                (format!("supacloud-gotrue@{project_ref}"), "auth"),
                (format!("supacloud-postrust@{project_ref}"), "api"),
            ] {
                let key = format!("{project_ref}:{label}");
                let prev_ms = last_seen_ms.get(&key).copied().unwrap_or(0);
                let entries = fetch_recent_unit_logs(&unit, label, 50).await;
                let mut newest_ms = prev_ms;
                for (raw_ms, payload) in entries {
                    if raw_ms <= prev_ms {
                        continue;
                    }
                    newest_ms = newest_ms.max(raw_ms);
                    for drain in &active_drains {
                        let Some(url_str) = drain.get("url").and_then(Value::as_str) else {
                            continue;
                        };
                        let drain_type = drain
                            .get("type")
                            .and_then(Value::as_str)
                            .unwrap_or("webhook");
                        let token = drain
                            .get("token")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty());
                        if resolve_and_validate_outbound_url(
                            url_str,
                            true,
                            self.cfg.allow_private_drain_ips,
                        )
                        .await
                        .is_err()
                        {
                            warn!(project = %project_ref, "Blocked unsafe log drain egress URL");
                            continue;
                        }
                        if let Err(reason) = crate::egress_policy::evaluate_project_egress_policy(
                            &client,
                            &project_ref,
                            url_str,
                            "log_drain",
                        )
                        .await
                        {
                            warn!(project = %project_ref, %reason, "Blocked log drain by project egress policy");
                            continue;
                        }
                        let mut req = self
                            .drain_http
                            .post(url_str)
                            .header("content-type", "application/json")
                            .json(&payload);
                        if let Some(tok) = token {
                            if drain_type == "datadog" {
                                req = req.header("dd-api-key", tok);
                            } else {
                                req = req.bearer_auth(tok);
                            }
                        }
                        match req.send().await {
                            Ok(r) if r.status().is_success() => {
                                self.metrics
                                    .drain_events_forwarded
                                    .fetch_add(1, Ordering::Relaxed);
                            }
                            _ => {
                                self.metrics.drain_errors.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                    }
                }
                if newest_ms > prev_ms {
                    last_seen_ms.insert(key, newest_ms);
                }
            }
        }
        Ok(())
    }
}

async fn fetch_recent_unit_logs(
    unit_name: &str,
    source_label: &str,
    limit: usize,
) -> Vec<(u64, Value)> {
    let Ok(output) = Command::new("journalctl")
        .args([
            "-u",
            unit_name,
            "-o",
            "json",
            "-n",
            &limit.to_string(),
            "--no-pager",
        ])
        .output()
        .await
    else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&output.stdout);
    let mut out = Vec::new();
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(msg) = entry
            .get("MESSAGE")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let ts_micros = entry
            .get("__REALTIME_TIMESTAMP")
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        let ms = if ts_micros > 0 {
            ts_micros / 1_000
        } else {
            now_ms()
        };
        let prio = entry
            .get("PRIORITY")
            .and_then(Value::as_str)
            .and_then(|s| s.parse::<i64>().ok());
        out.push((
            ms,
            json!({
                "timestamp": format_iso8601_utc_ms(ms),
                "source": source_label,
                "severity": severity_for_priority(prio, msg),
                "message": redact_log_message(msg),
                "metadata": { "unit": unit_name, "poller": "supacloud-worker-supervisor/rust" }
            }),
        ));
    }
    out.sort_by_key(|(ms, _)| *ms);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn redacts_tokens_dsns_and_inline_jwts_and_parses_systemd_units() {
        let sample = "Authorization: Bearer super_secret_123 db1=postgresql://postgres:pw1@10.0.0.5:5432/app db2=postgresql://admin:pw2@10.0.0.6:5432/replica jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlX3BhcnRfdGVzdA";
        let clean = redact_log_message(sample);
        assert!(!clean.contains("super_secret_123"));
        assert!(!clean.contains("postgres:pw1"));
        assert!(!clean.contains("admin:pw2"));
        assert!(!clean.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(clean.contains("[REDACTED]"));

        assert_eq!(
            project_log_fields("supacloud-postrust@vxmnblbzsxzutzrjntyu.service"),
            (
                Some("vxmnblbzsxzutzrjntyu".to_owned()),
                "postrust".to_owned(),
                None
            )
        );
        assert_eq!(
            project_log_fields("supacloud-data-gateway.service"),
            (None, "data-gateway".to_owned(), None)
        );
    }

    #[test]
    fn tails_project_function_logs_without_following_symlinks() {
        let dir = tempdir().unwrap();
        let proj_logs = dir.path().join("vxmnblbzsxzutzrjntyu/.logs");
        std::fs::create_dir_all(&proj_logs).unwrap();
        let log_file = proj_logs.join("sync.log");
        std::fs::write(
            &log_file,
            "{\"timestamp\":\"2026-12-19T08:00:00.000Z\",\"message\":\"Authorization: Bearer tok_999\"}\n",
        )
        .unwrap();

        let mut state = CollectorState::default();
        let events = collect_function_logs_once(dir.path(), &mut state);
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].project_ref.as_deref(),
            Some("vxmnblbzsxzutzrjntyu")
        );
        assert!(events[0].message.contains("[REDACTED]"));
        assert!(!events[0].message.contains("tok_999"));

        // Second poll with no new bytes yields 0 duplicate events
        let again = collect_function_logs_once(dir.path(), &mut state);
        assert!(again.is_empty());
    }

    #[test]
    fn resolve_logs_enabled_honors_supacloud_logs_enabled_and_override() {
        assert!(resolve_logs_enabled(None, None));
        assert!(!resolve_logs_enabled(None, Some("false")));
        assert!(!resolve_logs_enabled(None, Some("FALSE")));
        assert!(!resolve_logs_enabled(None, Some("0")));
        assert!(resolve_logs_enabled(None, Some("true")));
        assert!(!resolve_logs_enabled(Some("false"), Some("true")));
        assert!(resolve_logs_enabled(Some("true"), Some("false")));
        assert!(!resolve_logs_enabled(Some(""), Some("false")));
    }

    #[test]
    fn log_pipeline_engine_rejects_retired_legacy_bun_and_supports_explicit_disable() {
        assert_eq!(parse_log_pipeline_engine_enabled(None), Ok(true));
        assert_eq!(parse_log_pipeline_engine_enabled(Some("rust")), Ok(true));
        assert_eq!(
            parse_log_pipeline_engine_enabled(Some("disabled")),
            Ok(false)
        );
        assert_eq!(parse_log_pipeline_engine_enabled(Some("off")), Ok(false));
        assert_eq!(parse_log_pipeline_engine_enabled(Some("false")), Ok(false));
        assert_eq!(parse_log_pipeline_engine_enabled(Some("0")), Ok(false));
        let retired = parse_log_pipeline_engine_enabled(Some("legacy-bun")).unwrap_err();
        assert!(retired.contains("has been retired"));
        assert!(parse_log_pipeline_engine_enabled(Some("legacy-node")).is_err());
    }
}
