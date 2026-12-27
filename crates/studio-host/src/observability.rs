use crate::config::SUPABASE_COMPAT_API_VERSION;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Request};
use axum::middleware::Next;
use axum::response::Response;
use dashmap::DashMap;
use ring::rand::{SecureRandom, SystemRandom};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_meta_db::resolve_client_ip;
use uuid::Uuid;

const MANAGEMENT_DURATION_BUCKETS_MS: [u64; 9] = [10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000];

#[derive(Default)]
pub struct StudioMetricsCollector {
    total_requests: AtomicU64,
    management_errors_5xx: AtomicU64,
    duration_ms_buckets: [AtomicU64; 9],
    duration_ms_sum: AtomicU64,
    duration_ms_count: AtomicU64,
    by_status_class: DashMap<(String, u16), u64>,
    rate_windows: DashMap<String, (u64, u32)>,
}

impl StudioMetricsCollector {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record_request(&self, method: &str, status: u16) {
        self.record_request_with_duration(method, status, 0);
    }

    pub fn record_request_with_duration(&self, method: &str, status: u16, elapsed_ms: u64) {
        self.total_requests.fetch_add(1, Ordering::Relaxed);
        if status >= 500 {
            self.management_errors_5xx.fetch_add(1, Ordering::Relaxed);
        }
        self.duration_ms_count.fetch_add(1, Ordering::Relaxed);
        self.duration_ms_sum
            .fetch_add(elapsed_ms, Ordering::Relaxed);
        for (idx, bound) in MANAGEMENT_DURATION_BUCKETS_MS.iter().enumerate() {
            if elapsed_ms <= *bound {
                self.duration_ms_buckets[idx].fetch_add(1, Ordering::Relaxed);
            }
        }
        let key = (method.to_owned(), status);
        let mut entry = self.by_status_class.entry(key).or_insert(0);
        *entry += 1;
    }

    pub fn check_rate_window(&self, client_ip: &str, limit: u32) -> (u32, u64) {
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let window_reset = (now_secs / 60 + 1) * 60;
        if self.rate_windows.len() > 16_384 {
            self.rate_windows.retain(|_, (reset, _)| *reset >= now_secs);
        }
        let mut bucket = self
            .rate_windows
            .entry(client_ip.to_owned())
            .or_insert((window_reset, 0));
        if bucket.0 < now_secs {
            *bucket = (window_reset, 0);
        }
        bucket.1 = bucket.1.saturating_add(1);
        let remaining = limit.saturating_sub(bucket.1);
        (remaining, bucket.0)
    }

    pub fn render_prometheus(&self, draining: bool, ws_connections: usize) -> String {
        let mut out = String::with_capacity(2048);
        let total = self.total_requests.load(Ordering::Relaxed);
        let errors_5xx = self.management_errors_5xx.load(Ordering::Relaxed);
        let dur_sum = self.duration_ms_sum.load(Ordering::Relaxed);
        let dur_count = self.duration_ms_count.load(Ordering::Relaxed);
        out.push_str("# HELP supacloud_studio_host_requests_total Total HTTP requests handled by studio-host.\n");
        out.push_str("# TYPE supacloud_studio_host_requests_total counter\n");
        out.push_str(&format!("supacloud_studio_host_requests_total {total}\n"));
        out.push_str("# HELP supacloud_management_http_requests_total Total HTTP requests handled by the management API.\n");
        out.push_str("# TYPE supacloud_management_http_requests_total counter\n");
        out.push_str(&format!(
            "supacloud_management_http_requests_total {total}\n"
        ));
        out.push_str("# HELP supacloud_management_http_errors_total Total 5xx HTTP responses from the management API.\n");
        out.push_str("# TYPE supacloud_management_http_errors_total counter\n");
        out.push_str(&format!(
            "supacloud_management_http_errors_total {errors_5xx}\n"
        ));
        out.push_str("# HELP supacloud_management_http_request_duration_ms Management API HTTP request duration in milliseconds.\n");
        out.push_str("# TYPE supacloud_management_http_request_duration_ms histogram\n");
        for (idx, bound) in MANAGEMENT_DURATION_BUCKETS_MS.iter().enumerate() {
            let count = self.duration_ms_buckets[idx].load(Ordering::Relaxed);
            out.push_str(&format!(
                "supacloud_management_http_request_duration_ms_bucket{{le=\"{bound}\"}} {count}\n"
            ));
        }
        out.push_str(&format!(
            "supacloud_management_http_request_duration_ms_bucket{{le=\"+Inf\"}} {dur_count}\n"
        ));
        out.push_str(&format!(
            "supacloud_management_http_request_duration_ms_sum {dur_sum}\n"
        ));
        out.push_str(&format!(
            "supacloud_management_http_request_duration_ms_count {dur_count}\n"
        ));
        out.push_str("# HELP supacloud_studio_host_responses_by_status_total HTTP responses grouped by method and status.\n");
        out.push_str("# TYPE supacloud_studio_host_responses_by_status_total counter\n");
        for item in self.by_status_class.iter() {
            let (ref method, status) = *item.key();
            out.push_str(&format!(
                "supacloud_studio_host_responses_by_status_total{{method=\"{method}\",status=\"{status}\"}} {}\n",
                *item.value()
            ));
        }
        out.push_str("# HELP supacloud_studio_host_draining Whether the API server is draining for shutdown.\n");
        out.push_str("# TYPE supacloud_studio_host_draining gauge\n");
        out.push_str(&format!(
            "supacloud_studio_host_draining {}\n",
            u8::from(draining)
        ));
        out.push_str(
            "# HELP supacloud_studio_host_ws_connections Active task WebSocket connections.\n",
        );
        out.push_str("# TYPE supacloud_studio_host_ws_connections gauge\n");
        out.push_str(&format!(
            "supacloud_studio_host_ws_connections {ws_connections}\n"
        ));
        let legacy_key_metrics = supacloud_control_bff::render_legacy_api_key_uses_prometheus();
        if !legacy_key_metrics.is_empty() {
            out.push_str(&legacy_key_metrics);
        }
        let compat_signal_metrics = supacloud_control_bff::render_compat_telemetry_prometheus();
        if !compat_signal_metrics.is_empty() {
            out.push_str(&compat_signal_metrics);
        }
        out
    }
}

#[derive(Debug, Clone)]
struct TraceContext {
    request_id: String,
    trace_id: String,
    correlation_id: String,
    traceparent: String,
}

fn random_hex(len_bytes: usize) -> String {
    let rng = SystemRandom::new();
    let mut buf = vec![0u8; len_bytes];
    if rng.fill(&mut buf).is_err() {
        for (idx, b) in buf.iter_mut().enumerate() {
            *b = (idx as u8).wrapping_add(1);
        }
    }
    hex::encode(buf)
}

fn parse_valid_traceparent(raw: &str) -> Option<(String, String)> {
    let parts: Vec<&str> = raw.trim().split('-').collect();
    if parts.len() != 4 || parts[0].len() != 2 || parts[3].len() != 2 {
        return None;
    }
    let trace_id = parts[1];
    let span_id = parts[2];
    if trace_id.len() != 32
        || !trace_id.bytes().all(|b| b.is_ascii_hexdigit())
        || trace_id.bytes().all(|b| b == b'0')
    {
        return None;
    }
    if span_id.len() != 16
        || !span_id.bytes().all(|b| b.is_ascii_hexdigit())
        || span_id.bytes().all(|b| b == b'0')
    {
        return None;
    }
    Some((
        trace_id.to_ascii_lowercase(),
        raw.trim().to_ascii_lowercase(),
    ))
}

fn extract_or_mint_trace(headers: &HeaderMap) -> TraceContext {
    let request_id = headers
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let (trace_id, traceparent) = headers
        .get("traceparent")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_valid_traceparent)
        .unwrap_or_else(|| {
            let tid = random_hex(16);
            let sid = random_hex(8);
            let tp = format!("00-{tid}-{sid}-01");
            (tid, tp)
        });

    let correlation_id = headers
        .get("x-supacloud-correlation-id")
        .or_else(|| headers.get("x-correlation-id"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| request_id.clone());

    TraceContext {
        request_id,
        trace_id,
        correlation_id,
        traceparent,
    }
}

#[derive(Clone)]
pub struct ObservabilityLayerState {
    pub metrics: Arc<StudioMetricsCollector>,
    pub rate_limit_max: u32,
}

pub async fn studio_observability_middleware(
    State(obs): State<ObservabilityLayerState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let method_str = req.method().as_str().to_owned();
    let trace = extract_or_mint_trace(req.headers());
    let client_ip = resolve_client_ip(req.headers(), None);
    let (remaining, reset_epoch) = obs
        .metrics
        .check_rate_window(&client_ip, obs.rate_limit_max);

    let started = std::time::Instant::now();
    let mut resp = next.run(req).await;
    obs.metrics.record_request_with_duration(
        &method_str,
        resp.status().as_u16(),
        started.elapsed().as_millis() as u64,
    );

    let headers = resp.headers_mut();
    insert_header(
        headers,
        "x-supabase-api-version",
        SUPABASE_COMPAT_API_VERSION,
    );
    insert_header(headers, "x-request-id", &trace.request_id);
    insert_header(headers, "x-supacloud-trace-id", &trace.trace_id);
    insert_header(headers, "x-supacloud-correlation-id", &trace.correlation_id);
    insert_header(headers, "traceparent", &trace.traceparent);
    insert_header(
        headers,
        "x-ratelimit-limit",
        &obs.rate_limit_max.to_string(),
    );
    insert_header(headers, "x-ratelimit-remaining", &remaining.to_string());
    insert_header(headers, "x-ratelimit-reset", &reset_epoch.to_string());

    resp
}

fn insert_header(headers: &mut HeaderMap, name: &'static str, value: &str) {
    if let Ok(val) = HeaderValue::from_str(value) {
        headers.insert(HeaderName::from_static(name), val);
    }
}
