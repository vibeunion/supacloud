//! Lock-free atomic + `metrics` facade Prometheus instrumentation for `supacloud-image-gateway`.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{OnceLock, RwLock};
use std::time::Duration;

#[derive(Default)]
struct AtomicMetricsState {
    requests_by_status: RwLock<BTreeMap<u16, AtomicU64>>,
    requests_total: AtomicU64,
    cache_hits: AtomicU64,
    cache_misses: AtomicU64,
    bytes_out: AtomicU64,
    image_process_count: AtomicU64,
    image_process_nanos: AtomicU64,
    inflight: AtomicI64,
}

fn state() -> &'static AtomicMetricsState {
    static STATE: OnceLock<AtomicMetricsState> = OnceLock::new();
    STATE.get_or_init(AtomicMetricsState::default)
}

pub fn request_started() {
    let cur = state().inflight.fetch_add(1, Ordering::Relaxed) + 1;
    metrics::gauge!("supacloud_image_inflight_requests").set(cur.max(0) as f64);
}

pub fn request_finished(status: u16, duration: Duration, bytes_out: u64) {
    let s = state();
    let cur = s.inflight.fetch_sub(1, Ordering::Relaxed) - 1;
    s.requests_total.fetch_add(1, Ordering::Relaxed);
    s.bytes_out.fetch_add(bytes_out, Ordering::Relaxed);

    let incremented = s
        .requests_by_status
        .read()
        .ok()
        .and_then(|map| map.get(&status).map(|c| c.fetch_add(1, Ordering::Relaxed)))
        .is_some();
    if !incremented {
        if let Ok(mut map) = s.requests_by_status.write() {
            map.entry(status)
                .or_insert_with(|| AtomicU64::new(0))
                .fetch_add(1, Ordering::Relaxed);
        }
    }

    let status_label = status.to_string();
    metrics::gauge!("supacloud_image_inflight_requests").set(cur.max(0) as f64);
    metrics::counter!("supacloud_image_requests_total").increment(1);
    metrics::counter!("supacloud_image_requests_by_status_total", "status" => status_label.clone())
        .increment(1);
    metrics::counter!("supacloud_image_bytes_out_total").increment(bytes_out);
    metrics::histogram!("supacloud_image_request_duration_seconds", "status" => status_label)
        .record(duration.as_secs_f64());
}

pub fn bytes_out_add(bytes: u64) {
    if bytes == 0 {
        return;
    }
    state().bytes_out.fetch_add(bytes, Ordering::Relaxed);
    metrics::counter!("supacloud_image_bytes_out_total").increment(bytes);
}

pub fn cache_hit() {
    state().cache_hits.fetch_add(1, Ordering::Relaxed);
    metrics::counter!("supacloud_image_cache_hits_total").increment(1);
}

pub fn cache_miss() {
    state().cache_misses.fetch_add(1, Ordering::Relaxed);
    metrics::counter!("supacloud_image_cache_misses_total").increment(1);
}

pub fn image_processed(duration: Duration) {
    let s = state();
    s.image_process_count.fetch_add(1, Ordering::Relaxed);
    let nanos = duration.as_nanos().min(u64::MAX as u128) as u64;
    s.image_process_nanos.fetch_add(nanos, Ordering::Relaxed);
    metrics::histogram!("supacloud_image_process_seconds").record(duration.as_secs_f64());
}

pub fn render() -> String {
    let s = state();
    let requests_total = s.requests_total.load(Ordering::Relaxed);
    let cache_hits = s.cache_hits.load(Ordering::Relaxed);
    let cache_misses = s.cache_misses.load(Ordering::Relaxed);
    let bytes_out = s.bytes_out.load(Ordering::Relaxed);
    let image_process_count = s.image_process_count.load(Ordering::Relaxed);
    let image_process_nanos = s.image_process_nanos.load(Ordering::Relaxed);
    let inflight = s.inflight.load(Ordering::Relaxed).max(0);
    let requests_by_status: Vec<(u16, u64)> = s
        .requests_by_status
        .read()
        .map(|map| {
            map.iter()
                .map(|(&code, count)| (code, count.load(Ordering::Relaxed)))
                .collect()
        })
        .unwrap_or_default();

    let mut out = String::new();
    out.push_str("# HELP supacloud_image_requests_total Total HTTP requests handled.\n");
    out.push_str("# TYPE supacloud_image_requests_total counter\n");
    out.push_str(&format!(
        "supacloud_image_requests_total {requests_total}\n"
    ));
    out.push_str("# HELP supacloud_image_requests_by_status_total Requests by HTTP status.\n");
    out.push_str("# TYPE supacloud_image_requests_by_status_total counter\n");
    for (status, count) in requests_by_status {
        out.push_str(&format!(
            "supacloud_image_requests_by_status_total{{status=\"{status}\"}} {count}\n"
        ));
    }
    out.push_str("# HELP supacloud_image_cache_hits_total Internal result cache hits.\n");
    out.push_str("# TYPE supacloud_image_cache_hits_total counter\n");
    out.push_str(&format!("supacloud_image_cache_hits_total {cache_hits}\n"));
    out.push_str("# HELP supacloud_image_cache_misses_total Internal result cache misses.\n");
    out.push_str("# TYPE supacloud_image_cache_misses_total counter\n");
    out.push_str(&format!(
        "supacloud_image_cache_misses_total {cache_misses}\n"
    ));
    out.push_str("# HELP supacloud_image_bytes_out_total Total response bytes.\n");
    out.push_str("# TYPE supacloud_image_bytes_out_total counter\n");
    out.push_str(&format!("supacloud_image_bytes_out_total {bytes_out}\n"));
    out.push_str("# HELP supacloud_image_process_seconds Image processing time.\n");
    out.push_str("# TYPE supacloud_image_process_seconds summary\n");
    out.push_str(&format!(
        "supacloud_image_process_seconds_sum {:.9}\n",
        image_process_nanos as f64 / 1_000_000_000.0
    ));
    out.push_str(&format!(
        "supacloud_image_process_seconds_count {image_process_count}\n"
    ));
    out.push_str("# HELP supacloud_image_inflight_requests Requests currently executing.\n");
    out.push_str("# TYPE supacloud_image_inflight_requests gauge\n");
    out.push_str(&format!("supacloud_image_inflight_requests {inflight}\n"));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_prometheus_metrics() {
        request_started();
        request_finished(200, Duration::from_millis(5), 12);
        cache_hit();
        let text = render();
        assert!(text.contains("supacloud_image_requests_total"));
        assert!(text.contains("status=\"200\""));
        assert!(text.contains("supacloud_image_cache_hits_total"));
        assert!(text.contains("supacloud_image_process_seconds_sum"));
    }
}
