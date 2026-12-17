//! Lightweight Prometheus text metrics for the standalone image gateway.

use std::collections::BTreeMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

#[derive(Default)]
struct State {
    requests_by_status: BTreeMap<u16, u64>,
    requests_total: u64,
    cache_hits: u64,
    cache_misses: u64,
    bytes_out: u64,
    image_process_count: u64,
    image_process_nanos: u64,
    inflight: i64,
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(State::default()))
}

pub fn request_started() {
    if let Ok(mut state) = state().lock() {
        state.inflight += 1;
    }
}

pub fn request_finished(status: u16, duration: Duration, bytes_out: u64) {
    if let Ok(mut state) = state().lock() {
        state.inflight = (state.inflight - 1).max(0);
        state.requests_total = state.requests_total.saturating_add(1);
        *state.requests_by_status.entry(status).or_insert(0) += 1;
        state.bytes_out = state.bytes_out.saturating_add(bytes_out);
        let nanos = duration.as_nanos().min(u64::MAX as u128) as u64;
        state.image_process_nanos = state.image_process_nanos.saturating_add(nanos);
    }
}

pub fn cache_hit() {
    if let Ok(mut state) = state().lock() {
        state.cache_hits = state.cache_hits.saturating_add(1);
    }
}

pub fn cache_miss() {
    if let Ok(mut state) = state().lock() {
        state.cache_misses = state.cache_misses.saturating_add(1);
    }
}

pub fn image_processed(duration: Duration, output_bytes: u64) {
    if let Ok(mut state) = state().lock() {
        state.image_process_count = state.image_process_count.saturating_add(1);
        let nanos = duration.as_nanos().min(u64::MAX as u128) as u64;
        state.image_process_nanos = state.image_process_nanos.saturating_add(nanos);
        state.bytes_out = state.bytes_out.saturating_add(output_bytes);
    }
}

pub fn render() -> String {
    let state = state().lock().map(|s| {
        (
            s.requests_total,
            s.requests_by_status.clone(),
            s.cache_hits,
            s.cache_misses,
            s.bytes_out,
            s.image_process_count,
            s.image_process_nanos,
            s.inflight.max(0),
        )
    });
    let Ok((
        requests_total,
        requests_by_status,
        cache_hits,
        cache_misses,
        bytes_out,
        image_process_count,
        image_process_nanos,
        inflight,
    )) = state
    else {
        return String::new();
    };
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
