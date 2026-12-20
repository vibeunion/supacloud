//! Control-plane observability headers (W3C `traceparent`, `x-request-id`, rate-limit headers)
//! and Prometheus `/metrics` exposition.

use crate::config::SUPABASE_COMPAT_API_VERSION;
use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Request, Response};
use axum::middleware::Next;
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

#[derive(Default)]
pub struct RequestMetricsRegistry {
    total_requests: AtomicU64,
    slow_requests: AtomicU64,
    by_status: Mutex<BTreeMap<u16, u64>>,
}

impl RequestMetricsRegistry {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn record(&self, status: u16, duration_ms: u128) {
        self.total_requests.fetch_add(1, Ordering::Relaxed);
        if duration_ms >= 1_000 {
            self.slow_requests.fetch_add(1, Ordering::Relaxed);
        }
        let mut map = self.by_status.lock();
        *map.entry(status).or_insert(0) += 1;
    }

    pub fn render_prometheus(&self) -> String {
        let total = self.total_requests.load(Ordering::Relaxed);
        let slow = self.slow_requests.load(Ordering::Relaxed);
        let mut out = String::with_capacity(512);
        out.push_str("# HELP supacloud_management_requests_total Total HTTP requests handled by SupaCloud Control BFF.\n");
        out.push_str("# TYPE supacloud_management_requests_total counter\n");
        out.push_str(&format!("supacloud_management_requests_total {total}\n"));
        out.push_str("# HELP supacloud_management_slow_requests_total Total HTTP requests taking >= 1000ms.\n");
        out.push_str("# TYPE supacloud_management_slow_requests_total counter\n");
        out.push_str(&format!(
            "supacloud_management_slow_requests_total {slow}\n"
        ));
        out.push_str("# HELP supacloud_management_responses_by_status_total HTTP responses partitioned by status code.\n");
        out.push_str("# TYPE supacloud_management_responses_by_status_total counter\n");
        let snapshot = self.by_status.lock().clone();
        for (code, count) in snapshot {
            out.push_str(&format!(
                "supacloud_management_responses_by_status_total{{status=\"{code}\"}} {count}\n"
            ));
        }
        out
    }
}

fn parse_w3c_trace_id(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get("traceparent")?.to_str().ok()?.trim();
    let parts: Vec<&str> = raw.split('-').collect();
    if parts.len() != 4 {
        return None;
    }
    let trace_id = parts[1];
    if trace_id.len() == 32
        && trace_id.chars().all(|c| c.is_ascii_hexdigit())
        && !trace_id.chars().all(|c| c == '0')
    {
        Some(trace_id.to_ascii_lowercase())
    } else {
        None
    }
}

fn next_minute_epoch_secs() -> u64 {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    ((now / 60) + 1) * 60
}

pub async fn observability_middleware(
    metrics: Arc<RequestMetricsRegistry>,
    req: Request<Body>,
    next: Next,
) -> Response<Body> {
    let started = Instant::now();
    let req_headers = req.headers();
    let request_id = req_headers
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let trace_id =
        parse_w3c_trace_id(req_headers).unwrap_or_else(|| Uuid::new_v4().simple().to_string());

    let mut resp = next.run(req).await;
    let status = resp.status().as_u16();
    let elapsed_ms = started.elapsed().as_millis();
    metrics.record(status, elapsed_ms);

    let headers = resp.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&request_id) {
        headers.insert(HeaderName::from_static("x-request-id"), v);
    }
    if let Ok(v) = HeaderValue::from_str(&trace_id) {
        headers.insert(HeaderName::from_static("x-trace-id"), v);
    }
    headers
        .entry(HeaderName::from_static("x-ratelimit-limit"))
        .or_insert_with(|| HeaderValue::from_static("1000"));
    headers
        .entry(HeaderName::from_static("x-ratelimit-remaining"))
        .or_insert_with(|| HeaderValue::from_static("999"));
    if let Ok(reset_val) = HeaderValue::from_str(&next_minute_epoch_secs().to_string()) {
        headers
            .entry(HeaderName::from_static("x-ratelimit-reset"))
            .or_insert(reset_val);
    }
    headers.insert(
        HeaderName::from_static("x-supabase-api-version"),
        HeaderValue::from_static(SUPABASE_COMPAT_API_VERSION),
    );
    let _ = header::CONTENT_TYPE;
    resp
}
