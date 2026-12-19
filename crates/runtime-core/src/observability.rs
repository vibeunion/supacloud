use backon::{ExponentialBuilder, Retryable};
use metrics_exporter_prometheus::{PrometheusBuilder, PrometheusHandle};
use std::future::Future;
use std::sync::OnceLock;
use std::time::Duration;

static PROMETHEUS_HANDLE: OnceLock<PrometheusHandle> = OnceLock::new();

/// Installs (idempotently) the process-wide `metrics` Prometheus recorder and returns a cloneable handle.
pub fn global_prometheus_handle() -> Option<PrometheusHandle> {
    if let Some(existing) = PROMETHEUS_HANDLE.get() {
        return Some(existing.clone());
    }
    if let Ok(handle) = PrometheusBuilder::new().install_recorder() {
        let _ = PROMETHEUS_HANDLE.set(handle.clone());
        return Some(handle);
    }
    PROMETHEUS_HANDLE.get().cloned()
}

/// Renders metrics recorded through the `metrics` facade in standard Prometheus text exposition format.
pub fn render_global_prometheus_metrics() -> String {
    global_prometheus_handle()
        .map(|h| h.render())
        .unwrap_or_default()
}

/// Executes a fallible async operation with jittered exponential backoff via `backon`.
pub async fn retry_exponential<F, Fut, T, E>(
    max_times: usize,
    min_delay: Duration,
    max_delay: Duration,
    operation: F,
) -> Result<T, E>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    let policy = ExponentialBuilder::default()
        .with_min_delay(min_delay)
        .with_max_delay(max_delay)
        .with_max_times(max_times)
        .with_jitter();
    operation.retry(policy).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn backon_retry_recovers_after_transient_failures() {
        let attempts = AtomicUsize::new(0);
        let result = retry_exponential(
            3,
            Duration::from_millis(5),
            Duration::from_millis(20),
            || async {
                let n = attempts.fetch_add(1, Ordering::SeqCst);
                if n < 2 {
                    Err("transient")
                } else {
                    Ok(42)
                }
            },
        )
        .await;
        assert_eq!(result, Ok(42));
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn prometheus_recorder_renders_counters() {
        let _ = global_prometheus_handle();
        metrics::counter!("supacloud_runtime_core_boot_total").increment(1);
        let rendered = render_global_prometheus_metrics();
        assert!(rendered.contains("supacloud_runtime_core_boot_total"));
    }
}
