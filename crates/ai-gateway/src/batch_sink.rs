//! Asynchronous batched billing/usage sink.
//!
//! `AsyncBatchUsageSink` implements the hot-path [`UsageSink`] port with a
//! bounded `tokio::sync::mpsc` channel. Enqueue is always non-blocking: when
//! the channel is saturated or closed, the record is dropped and an atomic
//! `dropped_count` (plus Prometheus metric) is incremented so inference
//! serving is never stalled by billing backpressure. A background task groups
//! records into batches by `max_batch_size` or `flush_interval` and forwards
//! them to a [`BatchUsageFlusher`].

use crate::ports::UsageSink;
use crate::usage::AiUsageEvent;
use parking_lot::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

/// Usage record paired with its optional per-request webhook metadata.
#[derive(Debug, Clone)]
pub struct BatchUsageRecord {
    pub event: AiUsageEvent,
    pub webhook_url: Option<String>,
    pub webhook_token: Option<String>,
}

/// Durable downstream batch consumer (for example a billing ledger writer or
/// HTTP webhook batcher).
pub trait BatchUsageFlusher: Send + Sync {
    /// Flushes one non-empty batch. Returning `Err` marks the batch failed;
    /// implementations are responsible for their own retry/idempotency ledger.
    fn flush_batch(&self, batch: Vec<BatchUsageRecord>) -> Result<(), String>;
}

/// Tunables for [`AsyncBatchUsageSink`].
#[derive(Debug, Clone, Copy)]
pub struct BatchSinkConfig {
    /// Maximum number of queued records before new records are dropped.
    pub capacity: usize,
    /// Flush once the accumulated batch reaches this size.
    pub max_batch_size: usize,
    /// Maximum time a partial batch waits before being flushed.
    pub flush_interval: Duration,
}

impl Default for BatchSinkConfig {
    fn default() -> Self {
        Self {
            capacity: 1024,
            max_batch_size: 64,
            flush_interval: Duration::from_millis(250),
        }
    }
}

impl BatchSinkConfig {
    fn normalized(self) -> Self {
        Self {
            capacity: self.capacity.max(1),
            max_batch_size: self.max_batch_size.max(1),
            flush_interval: self.flush_interval.max(Duration::from_millis(1)),
        }
    }
}

/// Point-in-time counters for an [`AsyncBatchUsageSink`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BatchSinkMetrics {
    pub enqueued: u64,
    pub dropped: u64,
    pub flushed_events: u64,
    pub flushed_batches: u64,
    pub flush_failures: u64,
}

#[derive(Debug, Default)]
struct SinkCounters {
    enqueued: AtomicU64,
    dropped: AtomicU64,
    flushed_events: AtomicU64,
    flushed_batches: AtomicU64,
    flush_failures: AtomicU64,
}

impl SinkCounters {
    fn snapshot(&self) -> BatchSinkMetrics {
        BatchSinkMetrics {
            enqueued: self.enqueued.load(Ordering::Relaxed),
            dropped: self.dropped.load(Ordering::Relaxed),
            flushed_events: self.flushed_events.load(Ordering::Relaxed),
            flushed_batches: self.flushed_batches.load(Ordering::Relaxed),
            flush_failures: self.flush_failures.load(Ordering::Relaxed),
        }
    }
}

/// Non-blocking, bounded, batched usage sink.
pub struct AsyncBatchUsageSink {
    tx: Mutex<Option<mpsc::Sender<BatchUsageRecord>>>,
    config: BatchSinkConfig,
    counters: Arc<SinkCounters>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl AsyncBatchUsageSink {
    /// Spawns the background flusher task and returns the shared sink handle.
    ///
    /// Must be called from within a Tokio runtime.
    pub fn spawn(flusher: Arc<dyn BatchUsageFlusher>, config: BatchSinkConfig) -> Arc<Self> {
        let config = config.normalized();
        let (tx, rx) = mpsc::channel(config.capacity);
        let counters = Arc::new(SinkCounters::default());
        let worker_counters = Arc::clone(&counters);
        let worker = tokio::spawn(run_worker(rx, flusher, config, worker_counters));
        Arc::new(Self {
            tx: Mutex::new(Some(tx)),
            config,
            counters,
            worker: Mutex::new(Some(worker)),
        })
    }

    pub fn config(&self) -> BatchSinkConfig {
        self.config
    }

    /// Total number of records dropped due to queue saturation or closure.
    pub fn dropped_count(&self) -> u64 {
        self.counters.dropped.load(Ordering::Relaxed)
    }

    pub fn metrics(&self) -> BatchSinkMetrics {
        self.counters.snapshot()
    }

    /// Closes the ingress channel; the worker drains queued records, flushes
    /// the final partial batch, and exits.
    pub fn shutdown(&self) {
        let sender = self.tx.lock().take();
        drop(sender);
    }

    /// Waits for the background worker to finish after [`Self::shutdown`].
    pub async fn wait_for_shutdown(&self) {
        let handle = self.worker.lock().take();
        if let Some(handle) = handle {
            let _ = handle.await;
        }
    }

    pub async fn shutdown_and_wait(&self) {
        self.shutdown();
        self.wait_for_shutdown().await;
    }

    fn record_drop(&self, reason: &'static str) {
        self.counters.dropped.fetch_add(1, Ordering::Relaxed);
        metrics::counter!(
            "supacloud_ai_gateway_usage_batch_dropped_total",
            "reason" => reason
        )
        .increment(1);
    }
}

impl UsageSink for AsyncBatchUsageSink {
    fn record_usage(
        &self,
        event: AiUsageEvent,
        webhook_url: Option<String>,
        webhook_token: Option<String>,
    ) {
        let record = BatchUsageRecord {
            event,
            webhook_url,
            webhook_token,
        };
        let result = {
            let guard = self.tx.lock();
            match guard.as_ref() {
                Some(tx) => tx.try_send(record),
                None => Err(mpsc::error::TrySendError::Closed(record)),
            }
        };
        match result {
            Ok(()) => {
                self.counters.enqueued.fetch_add(1, Ordering::Relaxed);
                metrics::counter!(
                    "supacloud_ai_gateway_usage_batch_enqueued_total"
                )
                .increment(1);
            }
            Err(mpsc::error::TrySendError::Full(_)) => self.record_drop("queue_full"),
            Err(mpsc::error::TrySendError::Closed(_)) => self.record_drop("closed"),
        }
    }
}

fn flush_batch(
    flusher: &Arc<dyn BatchUsageFlusher>,
    counters: &SinkCounters,
    batch: &mut Vec<BatchUsageRecord>,
) {
    if batch.is_empty() {
        return;
    }
    let count = batch.len() as u64;
    let records = std::mem::take(batch);
    match flusher.flush_batch(records) {
        Ok(()) => {
            counters.flushed_batches.fetch_add(1, Ordering::Relaxed);
            counters.flushed_events.fetch_add(count, Ordering::Relaxed);
            metrics::counter!("supacloud_ai_gateway_usage_batch_flushed_batches_total")
                .increment(1);
            metrics::counter!("supacloud_ai_gateway_usage_batch_flushed_events_total")
                .increment(count);
        }
        Err(err) => {
            counters.flush_failures.fetch_add(1, Ordering::Relaxed);
            tracing::warn!(
                error = %err,
                batch_size = count,
                "async usage batch flush failed"
            );
            metrics::counter!("supacloud_ai_gateway_usage_batch_flush_failures_total")
                .increment(1);
        }
    }
}

async fn run_worker(
    mut rx: mpsc::Receiver<BatchUsageRecord>,
    flusher: Arc<dyn BatchUsageFlusher>,
    config: BatchSinkConfig,
    counters: Arc<SinkCounters>,
) {
    let mut batch: Vec<BatchUsageRecord> = Vec::with_capacity(config.max_batch_size);
    let mut ticker = tokio::time::interval(config.flush_interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Consume the immediate first tick so the first flush waits a full interval.
    ticker.tick().await;

    loop {
        tokio::select! {
            maybe = rx.recv() => {
                match maybe {
                    Some(record) => {
                        batch.push(record);
                        while batch.len() < config.max_batch_size {
                            match rx.try_recv() {
                                Ok(next) => batch.push(next),
                                Err(_) => break,
                            }
                        }
                        if batch.len() >= config.max_batch_size {
                            flush_batch(&flusher, &counters, &mut batch);
                        }
                    }
                    None => {
                        // Channel closed and drained: flush the remainder.
                        flush_batch(&flusher, &counters, &mut batch);
                        break;
                    }
                }
            }
            _ = ticker.tick() => {
                flush_batch(&flusher, &counters, &mut batch);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    struct MemoryFlusher {
        batches: Mutex<Vec<Vec<BatchUsageRecord>>>,
        attempts: AtomicU64,
        fail: AtomicBool,
    }

    impl MemoryFlusher {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                batches: Mutex::new(Vec::new()),
                attempts: AtomicU64::new(0),
                fail: AtomicBool::new(false),
            })
        }

        fn batch_count(&self) -> usize {
            self.batches.lock().len()
        }

        fn flushed_events(&self) -> usize {
            self.batches.lock().iter().map(Vec::len).sum()
        }
    }

    impl BatchUsageFlusher for MemoryFlusher {
        fn flush_batch(&self, batch: Vec<BatchUsageRecord>) -> Result<(), String> {
            self.attempts.fetch_add(1, Ordering::Relaxed);
            if self.fail.load(Ordering::Relaxed) {
                return Err("simulated flusher outage".to_owned());
            }
            self.batches.lock().push(batch);
            Ok(())
        }
    }

    fn sample_event(idx: u64) -> AiUsageEvent {
        AiUsageEvent {
            request_id: format!("req_{idx}"),
            project_ref: "proj_batch".to_owned(),
            virtual_key_id: None,
            provider_id: "up_1".to_owned(),
            provider_kind: "openai".to_owned(),
            endpoint: "chat.completions".to_owned(),
            model: "gpt-4o-mini".to_owned(),
            prompt_tokens: 10,
            completion_tokens: 20,
            cached_tokens: 0,
            total_tokens: 30,
            ttft_ms: Some(5),
            duration_ms: 15,
            status: 200,
            stream: false,
            aborted: false,
            shadow: false,
            timestamp_ms: 1_700_000_000_000 + idx,
        }
    }

    async fn wait_until<F: Fn() -> bool>(condition: F) {
        for _ in 0..400 {
            if condition() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(condition(), "condition not satisfied before timeout");
    }

    #[tokio::test]
    async fn flushes_full_batch_when_max_batch_size_reached() {
        let flusher = MemoryFlusher::new();
        let sink = AsyncBatchUsageSink::spawn(
            Arc::clone(&flusher) as Arc<dyn BatchUsageFlusher>,
            BatchSinkConfig {
                capacity: 16,
                max_batch_size: 3,
                flush_interval: Duration::from_secs(60),
            },
        );
        for i in 0..3 {
            sink.record_usage(sample_event(i), None, None);
        }
        wait_until(|| flusher.batch_count() >= 1).await;
        let batches = flusher.batches.lock();
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].len(), 3);
        assert_eq!(batches[0][0].event.request_id, "req_0");
        drop(batches);

        let metrics = sink.metrics();
        assert_eq!(metrics.enqueued, 3);
        assert_eq!(metrics.dropped, 0);
        assert_eq!(metrics.flushed_batches, 1);
        assert_eq!(metrics.flushed_events, 3);
        assert_eq!(metrics.flush_failures, 0);
        sink.shutdown_and_wait().await;
    }

    #[tokio::test]
    async fn flushes_partial_batch_on_flush_interval() {
        let flusher = MemoryFlusher::new();
        let sink = AsyncBatchUsageSink::spawn(
            Arc::clone(&flusher) as Arc<dyn BatchUsageFlusher>,
            BatchSinkConfig {
                capacity: 16,
                max_batch_size: 64,
                flush_interval: Duration::from_millis(20),
            },
        );
        sink.record_usage(sample_event(1), None, None);
        sink.record_usage(sample_event(2), None, None);
        wait_until(|| flusher.batch_count() >= 1).await;
        {
            let batches = flusher.batches.lock();
            assert_eq!(batches.len(), 1);
            assert_eq!(batches[0].len(), 2);
        }
        assert_eq!(sink.metrics().flushed_events, 2);
        sink.shutdown_and_wait().await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn saturated_queue_drops_records_without_blocking_hot_path() {
        let flusher = MemoryFlusher::new();
        let sink = AsyncBatchUsageSink::spawn(
            Arc::clone(&flusher) as Arc<dyn BatchUsageFlusher>,
            BatchSinkConfig {
                capacity: 4,
                max_batch_size: 8,
                flush_interval: Duration::from_secs(60),
            },
        );
        // No await in this loop on a current-thread runtime, so the worker
        // cannot drain while we saturate the bounded channel.
        for i in 0..100 {
            sink.record_usage(sample_event(i), None, None);
        }
        let metrics = sink.metrics();
        assert_eq!(metrics.enqueued + metrics.dropped, 100);
        assert!(metrics.enqueued <= 4, "enqueued={}", metrics.enqueued);
        assert!(metrics.dropped >= 96, "dropped={}", metrics.dropped);
        assert_eq!(sink.dropped_count(), metrics.dropped);

        sink.shutdown_and_wait().await;
        assert_eq!(flusher.flushed_events() as u64, metrics.enqueued);
        let after = sink.metrics();
        assert_eq!(after.flushed_events, metrics.enqueued);
        assert_eq!(after.flushed_batches, 1);
    }

    #[tokio::test]
    async fn shutdown_drains_buffered_records() {
        let flusher = MemoryFlusher::new();
        let sink = AsyncBatchUsageSink::spawn(
            Arc::clone(&flusher) as Arc<dyn BatchUsageFlusher>,
            BatchSinkConfig {
                capacity: 8,
                max_batch_size: 32,
                flush_interval: Duration::from_secs(60),
            },
        );
        sink.record_usage(sample_event(7), None, None);
        sink.record_usage(sample_event(8), Some("https://hooks.test/usage".to_owned()), None);
        sink.shutdown_and_wait().await;
        let batches = flusher.batches.lock();
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].len(), 2);
        assert_eq!(
            batches[0][1].webhook_url.as_deref(),
            Some("https://hooks.test/usage")
        );
    }

    #[tokio::test]
    async fn flusher_errors_are_counted_without_blocking() {
        let flusher = MemoryFlusher::new();
        flusher.fail.store(true, Ordering::Relaxed);
        let sink = AsyncBatchUsageSink::spawn(
            Arc::clone(&flusher) as Arc<dyn BatchUsageFlusher>,
            BatchSinkConfig {
                capacity: 8,
                max_batch_size: 32,
                flush_interval: Duration::from_secs(60),
            },
        );
        sink.record_usage(sample_event(9), None, None);
        sink.shutdown_and_wait().await;
        let metrics = sink.metrics();
        assert_eq!(metrics.flush_failures, 1);
        assert_eq!(metrics.flushed_batches, 0);
        assert_eq!(metrics.flushed_events, 0);
        assert_eq!(flusher.attempts.load(Ordering::Relaxed), 1);
        assert_eq!(flusher.batch_count(), 0);
    }
}
