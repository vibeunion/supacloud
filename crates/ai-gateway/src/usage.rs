use crate::ports::UsageSink;
use bytes::Bytes;
use futures_util::Stream;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUsageEvent {
    pub request_id: String,
    pub project_ref: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub virtual_key_id: Option<String>,
    pub provider_id: String,
    pub provider_kind: String,
    pub endpoint: String,
    pub model: String,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cached_tokens: u64,
    pub total_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<u64>,
    pub duration_ms: u64,
    pub status: u16,
    pub stream: bool,
    pub aborted: bool,
    pub shadow: bool,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct ExtractedUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cached_tokens: u64,
    pub total_tokens: u64,
}

pub fn extract_usage_from_json(val: &Value) -> ExtractedUsage {
    // OpenAI Chat / Responses / Embeddings
    if let Some(u) = val.get("usage") {
        let prompt = u
            .get("prompt_tokens")
            .or_else(|| u.get("input_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let completion = u
            .get("completion_tokens")
            .or_else(|| u.get("output_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let cached = u
            .pointer("/prompt_tokens_details/cached_tokens")
            .or_else(|| u.get("cache_read_input_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let total = u
            .get("total_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(prompt.saturating_add(completion));
        if prompt > 0 || completion > 0 || total > 0 {
            return ExtractedUsage {
                prompt_tokens: prompt,
                completion_tokens: completion,
                cached_tokens: cached,
                total_tokens: total,
            };
        }
    }
    // Gemini usageMetadata
    if let Some(meta) = val.get("usageMetadata") {
        let prompt = meta
            .get("promptTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let completion = meta
            .get("candidatesTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let cached = meta
            .get("cachedContentTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let total = meta
            .get("totalTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(prompt.saturating_add(completion));
        return ExtractedUsage {
            prompt_tokens: prompt,
            completion_tokens: completion,
            cached_tokens: cached,
            total_tokens: total,
        };
    }
    ExtractedUsage::default()
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

type UsageWebhookItem = (AiUsageEvent, Option<String>, Option<String>);

/// Bounded asynchronous usage hub with an in-memory ring buffer for inspection
/// and optional webhook batch forwarding to the Bun control plane.
struct UsageRingState {
    recent: VecDeque<AiUsageEvent>,
    seen_ids: HashSet<String>,
    seen_order: VecDeque<String>,
}

pub struct UsageEventHub {
    state: Mutex<UsageRingState>,
    max_recent: usize,
    tx: Option<mpsc::Sender<UsageWebhookItem>>,
}

impl UsageEventHub {
    pub fn new(max_recent: usize) -> Self {
        let cap = max_recent.max(16);
        Self {
            state: Mutex::new(UsageRingState {
                recent: VecDeque::with_capacity(cap.min(2048)),
                seen_ids: HashSet::with_capacity(cap.min(4096)),
                seen_order: VecDeque::with_capacity(cap.min(4096)),
            }),
            max_recent: cap,
            tx: None,
        }
    }

    pub fn with_webhook_flusher(max_recent: usize, http: reqwest::Client) -> Arc<Self> {
        let (tx, mut rx) = mpsc::channel::<UsageWebhookItem>(4096);
        let env_webhook = std::env::var("AI_GATEWAY_USAGE_WEBHOOK_URL")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let env_token = std::env::var("AI_GATEWAY_USAGE_WEBHOOK_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty());

        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::spawn(async move {
                let mut batch: Vec<(AiUsageEvent, String, Option<String>, bool)> =
                    Vec::with_capacity(64);
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(2));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    tokio::select! {
                        item = rx.recv() => {
                            let Some((ev, url_override, tok_override)) = item else {
                                flush_usage_batch(&http, &mut batch).await;
                                break;
                            };
                            let is_project_override = url_override
                                .as_deref()
                                .is_some_and(|u| !u.trim().is_empty());
                            if let Some(url) = url_override.filter(|u| !u.trim().is_empty()).or_else(|| env_webhook.clone()) {
                                let tok = if is_project_override {
                                    tok_override
                                } else {
                                    tok_override.or_else(|| env_token.clone())
                                };
                                batch.push((ev, url, tok, is_project_override));
                                if batch.len() >= 32 {
                                    flush_usage_batch(&http, &mut batch).await;
                                }
                            }
                        }
                        _ = ticker.tick() => {
                            if !batch.is_empty() {
                                flush_usage_batch(&http, &mut batch).await;
                            }
                        }
                    }
                }
            });
        }

        let cap = max_recent.max(16);
        Arc::new(Self {
            state: Mutex::new(UsageRingState {
                recent: VecDeque::with_capacity(cap.min(2048)),
                seen_ids: HashSet::with_capacity(cap.min(4096)),
                seen_order: VecDeque::with_capacity(cap.min(4096)),
            }),
            max_recent: cap,
            tx: Some(tx),
        })
    }

    pub fn record(
        &self,
        event: AiUsageEvent,
        webhook_url: Option<String>,
        webhook_token: Option<String>,
    ) -> bool {
        {
            let mut guard = self.state.lock();
            // Idempotent deduplication by request_id within the bounded window
            if !event.request_id.is_empty() && !guard.seen_ids.insert(event.request_id.clone()) {
                return false;
            }
            if !event.request_id.is_empty() {
                guard.seen_order.push_back(event.request_id.clone());
                let max_seen = self.max_recent.saturating_mul(4).max(128);
                while guard.seen_order.len() > max_seen {
                    if let Some(old_id) = guard.seen_order.pop_front() {
                        guard.seen_ids.remove(&old_id);
                    }
                }
            }
            if guard.recent.len() >= self.max_recent {
                guard.recent.pop_front();
            }
            guard.recent.push_back(event.clone());
        }
        if event.total_tokens > 0 {
            metrics::counter!(
                "supacloud_ai_gateway_tokens_total",
                "provider" => event.provider_id.clone(),
                "model" => event.model.clone()
            )
            .increment(event.total_tokens);
        }
        if let Some(ref tx) = self.tx {
            let _ = tx.try_send((event, webhook_url, webhook_token));
        }
        true
    }

    pub fn recent_for_project(&self, project_ref: &str, limit: usize) -> Vec<AiUsageEvent> {
        let guard = self.state.lock();
        guard
            .recent
            .iter()
            .rev()
            .filter(|e| e.project_ref == project_ref)
            .take(limit.clamp(1, 500))
            .cloned()
            .collect()
    }
}

impl UsageSink for UsageEventHub {
    fn record_usage(
        &self,
        event: AiUsageEvent,
        webhook_url: Option<String>,
        webhook_token: Option<String>,
    ) {
        let _ = self.record(event, webhook_url, webhook_token);
    }
}

async fn flush_usage_batch(
    http: &reqwest::Client,
    batch: &mut Vec<(AiUsageEvent, String, Option<String>, bool)>,
) {
    if batch.is_empty() {
        return;
    }
    let drained = std::mem::take(batch);
    let mut by_url: std::collections::BTreeMap<(String, Option<String>, bool), Vec<AiUsageEvent>> =
        std::collections::BTreeMap::new();
    for (ev, url, tok, is_project_override) in drained {
        by_url
            .entry((url, tok, is_project_override))
            .or_default()
            .push(ev);
    }
    let allow_private = std::env::var("AI_GATEWAY_ALLOW_PRIVATE_HOOKS")
        .or_else(|_| std::env::var("AI_GATEWAY_ALLOW_PRIVATE_UPSTREAM"))
        .ok()
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    for ((url, tok, is_project_override), events) in by_url {
        let timeout = std::time::Duration::from_secs(5);
        let client = if is_project_override {
            let Ok(c) =
                crate::hooks::build_pinned_hook_client(http, &url, allow_private, timeout).await
            else {
                continue;
            };
            c
        } else {
            http.clone()
        };
        let mut req = client
            .post(&url)
            .timeout(timeout)
            .json(&json!({ "events": events }));
        if let Some(ref t) = tok.filter(|s| !s.trim().is_empty()) {
            if is_project_override {
                req = req.header("x-supacloud-hook-token", t).bearer_auth(t);
            } else {
                req = req.header("x-supacloud-internal-auth", t);
            }
        }
        let _ = req.send().await;
    }
}

pub struct SseTapMetadata {
    pub request_id: String,
    pub project_ref: String,
    pub virtual_key_id: Option<String>,
    pub provider_id: String,
    pub provider_kind: String,
    pub endpoint: String,
    pub model: String,
    pub status: u16,
    pub started: Instant,
    pub webhook_url: Option<String>,
    pub webhook_token: Option<String>,
    pub tpm_key: Option<String>,
    pub estimated_tokens: u64,
}

/// Zero-buffering SSE tap wrapper: forwards chunks immediately, extracts token usage
/// from SSE data frames inline, and emits an `aborted: true` event on early client drop.
pub struct SseUsageTapStream<S> {
    inner: Pin<Box<S>>,
    meta: Option<SseTapMetadata>,
    sink: Arc<dyn UsageSink>,
    tpm: Arc<crate::circuit::TpmLimiter>,
    carry: String,
    usage: ExtractedUsage,
    ttft_ms: Option<u64>,
    finished: bool,
}

impl<S> SseUsageTapStream<S> {
    pub fn new(
        inner: S,
        meta: SseTapMetadata,
        sink: Arc<dyn UsageSink>,
        tpm: Arc<crate::circuit::TpmLimiter>,
    ) -> Self {
        Self {
            inner: Box::pin(inner),
            meta: Some(meta),
            sink,
            tpm,
            carry: String::new(),
            usage: ExtractedUsage::default(),
            ttft_ms: None,
            finished: false,
        }
    }

    fn inspect_bytes(&mut self, bytes: &[u8]) {
        if self.ttft_ms.is_none() && !bytes.is_empty() {
            if let Some(ref m) = self.meta {
                self.ttft_ms = Some(m.started.elapsed().as_millis() as u64);
            }
        }
        let text = String::from_utf8_lossy(bytes);
        self.carry.push_str(&text);
        if self.carry.len() > 256 * 1024 {
            self.carry.clear();
            return;
        }
        while let Some(nl) = self.carry.find('\n') {
            let line = self.carry[..nl].trim().to_owned();
            self.carry.drain(..=nl);
            let Some(data) = line.strip_prefix("data:").map(str::trim) else {
                continue;
            };
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            if !data.contains("usage") && !data.contains("usageMetadata") {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(data) {
                let u = extract_usage_from_json(&val);
                if u.prompt_tokens > 0 {
                    self.usage.prompt_tokens = u.prompt_tokens;
                }
                if u.completion_tokens > 0 {
                    self.usage.completion_tokens = u.completion_tokens;
                }
                if u.cached_tokens > 0 {
                    self.usage.cached_tokens = u.cached_tokens;
                }
                if u.total_tokens > 0 {
                    self.usage.total_tokens = u.total_tokens;
                }
            }
        }
    }

    fn emit_final(&mut self, aborted: bool) {
        if self.finished {
            return;
        }
        self.finished = true;
        let Some(meta) = self.meta.take() else {
            return;
        };
        let total = self.usage.total_tokens.max(
            self.usage
                .prompt_tokens
                .saturating_add(self.usage.completion_tokens),
        );
        if let Some(ref key) = meta.tpm_key {
            self.tpm.reconcile(key, &meta.request_id, total);
        }
        self.sink.record_usage(
            AiUsageEvent {
                request_id: meta.request_id,
                project_ref: meta.project_ref,
                virtual_key_id: meta.virtual_key_id,
                provider_id: meta.provider_id,
                provider_kind: meta.provider_kind,
                endpoint: meta.endpoint,
                model: meta.model,
                prompt_tokens: self.usage.prompt_tokens,
                completion_tokens: self.usage.completion_tokens,
                cached_tokens: self.usage.cached_tokens,
                total_tokens: total,
                ttft_ms: self.ttft_ms,
                duration_ms: meta.started.elapsed().as_millis() as u64,
                status: meta.status,
                stream: true,
                aborted,
                shadow: false,
                timestamp_ms: now_epoch_ms(),
            },
            meta.webhook_url,
            meta.webhook_token,
        );
    }
}

impl<S> Stream for SseUsageTapStream<S>
where
    S: Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static,
{
    type Item = Result<Bytes, std::io::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.inner.as_mut().poll_next(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Some(Ok(chunk))) => {
                self.inspect_bytes(&chunk);
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(err))) => {
                self.emit_final(true);
                Poll::Ready(Some(Err(err)))
            }
            Poll::Ready(None) => {
                self.emit_final(false);
                Poll::Ready(None)
            }
        }
    }
}

impl<S> Drop for SseUsageTapStream<S> {
    fn drop(&mut self) {
        if !self.finished {
            self.emit_final(true);
        }
    }
}
