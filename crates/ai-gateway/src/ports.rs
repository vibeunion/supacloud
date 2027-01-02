use crate::usage::AiUsageEvent;
use std::collections::BTreeMap;
use std::sync::Arc;
use supacloud_runtime_core::rate_limit::TenantGcraRateLimiter;
use supacloud_runtime_core::security::{
    decrypt_secret_envelope_v2_only, encrypt_secret_envelope_v2, is_encrypted_secret,
    previous_secrets_encryption_key_from_env, ENC_V1_PREFIX, ENC_V2_PREFIX,
};
use tokio::sync::Semaphore;

/// Port for resolving secret references (`enc:v2:...`, `env:VAR`, `secret:name`, or platform
/// vault/KMS references) without storing plaintext secrets on disk.
pub trait SecretResolver: Send + Sync {
    fn resolve(&self, project_ref: &str, raw_or_ref: &str) -> Result<String, String>;

    /// Protects a secret before persisting to local disk (AES-256-GCM `enc:v2:` KMS envelope
    /// via `SECRETS_ENCRYPTION_KEY` / `SUPACLOUD_KMS_MASTER_KEY`). Implementations without a
    /// master key may return the original value unchanged or reject plaintext persistence.
    fn protect_for_storage(&self, raw: &str) -> Result<String, String> {
        Ok(raw.to_owned())
    }
}

type SecretFallbackLoader =
    Arc<dyn Fn(&str, &str) -> Result<Option<String>, String> + Send + Sync>;

/// Default platform secret resolver backed by `supacloud-runtime-core::security`
/// (`enc:v2:` KMS envelopes with key-rotation support; retired `enc:v1:` fails closed)
/// plus `env:`, in-memory secret map, and optional TTL-cached fallback loader support.
#[derive(Clone, Default)]
pub struct DefaultSecretResolver {
    encryption_key: Option<String>,
    previous_encryption_key: Option<String>,
    static_secrets: BTreeMap<String, String>,
    dynamic_cache:
        Arc<parking_lot::RwLock<BTreeMap<String, (String, std::time::Instant)>>>,
    fallback_loader: Option<SecretFallbackLoader>,
}

impl std::fmt::Debug for DefaultSecretResolver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DefaultSecretResolver")
            .field("has_encryption_key", &self.encryption_key.is_some())
            .field(
                "has_previous_encryption_key",
                &self.previous_encryption_key.is_some(),
            )
            .field("static_secrets_len", &self.static_secrets.len())
            .field("has_fallback_loader", &self.fallback_loader.is_some())
            .finish()
    }
}

impl DefaultSecretResolver {
    pub fn from_env() -> Self {
        let encryption_key = std::env::var("SECRETS_ENCRYPTION_KEY")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| s.len() >= 32);
        let previous_encryption_key = previous_secrets_encryption_key_from_env();
        Self {
            encryption_key,
            previous_encryption_key,
            static_secrets: BTreeMap::new(),
            dynamic_cache: Arc::new(parking_lot::RwLock::new(BTreeMap::new())),
            fallback_loader: None,
        }
    }

    pub fn with_encryption_key(mut self, key: impl Into<String>) -> Self {
        let k = key.into();
        if k.len() >= 32 {
            self.encryption_key = Some(k);
        }
        self
    }

    pub fn with_previous_encryption_key(mut self, key: impl Into<String>) -> Self {
        let k = key.into();
        if k.len() >= 32 {
            self.previous_encryption_key = Some(k);
        }
        self
    }

    pub fn with_secret(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.static_secrets.insert(name.into(), value.into());
        self
    }

    pub fn with_fallback_loader<F>(mut self, loader: F) -> Self
    where
        F: Fn(&str, &str) -> Result<Option<String>, String> + Send + Sync + 'static,
    {
        self.fallback_loader = Some(Arc::new(loader));
        self
    }

    pub fn has_encryption_key(&self) -> bool {
        self.encryption_key.is_some()
    }
}

impl SecretResolver for DefaultSecretResolver {
    fn resolve(&self, project_ref: &str, raw_or_ref: &str) -> Result<String, String> {
        let trimmed = raw_or_ref.trim();
        if trimmed.is_empty() {
            return Ok(String::new());
        }
        if let Some(var_name) = trimmed.strip_prefix("env:") {
            let var = var_name.trim();
            if var.is_empty() {
                return Err("empty env: secret reference".to_owned());
            }
            return std::env::var(var)
                .map_err(|_| format!("environment secret '{var}' is not set"));
        }
        if let Some(secret_name) = trimmed.strip_prefix("secret:") {
            let name = secret_name.trim();
            let scoped = format!("{project_ref}:{name}");
            if let Some(val) = self
                .static_secrets
                .get(&scoped)
                .or_else(|| self.static_secrets.get(name))
            {
                return Ok(val.clone());
            }
            let ttl = std::time::Duration::from_secs(30);
            if let Some((cached, at)) = self.dynamic_cache.read().get(&scoped) {
                if at.elapsed() < ttl {
                    return if is_encrypted_secret(cached) {
                        self.resolve(project_ref, cached)
                    } else {
                        Ok(cached.clone())
                    };
                }
            }
            if let Some(ref loader) = self.fallback_loader {
                if let Some(loaded) = loader(project_ref, name)? {
                    self.dynamic_cache
                        .write()
                        .insert(scoped, (loaded.clone(), std::time::Instant::now()));
                    return if is_encrypted_secret(&loaded) {
                        self.resolve(project_ref, &loaded)
                    } else {
                        Ok(loaded)
                    };
                }
            }
            return Err(format!(
                "secret reference '{name}' not found for project '{project_ref}'"
            ));
        }
        if is_encrypted_secret(trimmed) {
            let Some(ref key) = self.encryption_key else {
                return Err(
                    "encrypted secret cannot be decrypted: SECRETS_ENCRYPTION_KEY is not configured"
                        .to_owned(),
                );
            };
            let prev = self
                .previous_encryption_key
                .clone()
                .or_else(previous_secrets_encryption_key_from_env);
            return decrypt_secret_envelope_v2_only(trimmed, key, prev.as_deref(), None)
                .map_err(|e| format!("failed to decrypt secret: {e}"));
        }
        Ok(trimmed.to_owned())
    }

    fn protect_for_storage(&self, raw: &str) -> Result<String, String> {
        let trimmed = raw.trim();
        if trimmed.starts_with(ENC_V1_PREFIX) {
            return Err(
                "legacy enc:v1 secret envelope is retired; re-encrypt as enc:v2".to_owned(),
            );
        }
        if trimmed.is_empty()
            || trimmed.starts_with(ENC_V2_PREFIX)
            || trimmed.starts_with("env:")
            || trimmed.starts_with("secret:")
        {
            return Ok(trimmed.to_owned());
        }
        let Some(ref key) = self.encryption_key else {
            return Ok(trimmed.to_owned());
        };
        encrypt_secret_envelope_v2(trimmed, key, None)
            .map_err(|e| format!("failed to encrypt secret: {e}"))
    }
}

/// Port for tenant/virtual-key RPM rate limiting.
///
/// # Single-node vs. shared multi-replica semantics
/// - The default [`TenantGcraRateLimiter`] implementation is **node-local GCRA**.
///   Each replica keeps its own token state, so effective cluster throughput is
///   `limit_rpm * replica_count`. It is accurate for single-node deployments and
///   intentionally cheap (lock-free sharded state, no network round trip).
/// - A **shared distributed limiter** implementation must evaluate and mutate
///   the bucket atomically across replicas (for example Redis/PgRedis Lua or
///   PostgreSQL advisory-lock GCRA) using the exact `key` passed by dispatch
///   (`ai:<project_ref>` or `ai:<project_ref>:vk:<virtual_key_id>`). It must be
///   safe to call concurrently, avoid double-counting retries, and return `false`
///   when the shared quota is exhausted. Implementations should fail closed
///   (deny) on backend errors when strict billing limits are required, or expose
///   an explicit fail-open policy at the adapter boundary.
pub trait RateLimitPort: Send + Sync {
    /// Consumes one request unit for `key` and returns `true` when the request
    /// is allowed under `limit_rpm` (requests per minute).
    fn check_rpm(&self, key: &str, limit_rpm: u32) -> bool;
}

impl RateLimitPort for TenantGcraRateLimiter {
    fn check_rpm(&self, key: &str, limit_rpm: u32) -> bool {
        TenantGcraRateLimiter::check_rpm(self, key, limit_rpm)
    }
}

/// Port for durable or observable usage event ingestion (ring buffer, webhook,
/// OTLP exporter, or platform billing ledger).
pub trait UsageSink: Send + Sync {
    fn record_usage(
        &self,
        event: AiUsageEvent,
        webhook_url: Option<String>,
        webhook_token: Option<String>,
    );
}

/// Structured tracing / OTLP usage sink emitting canonical observability fields
/// so platform OpenTelemetry collectors can ingest token accounting without
/// polling node-local memory ring buffers.
#[derive(Debug, Default, Clone, Copy)]
pub struct OtelTracingUsageSink;

impl UsageSink for OtelTracingUsageSink {
    fn record_usage(
        &self,
        event: AiUsageEvent,
        _webhook_url: Option<String>,
        _webhook_token: Option<String>,
    ) {
        tracing::info!(
            target: "supacloud.ai_gateway.usage",
            request_id = %event.request_id,
            project_ref = %event.project_ref,
            virtual_key_id = event.virtual_key_id.as_deref().unwrap_or(""),
            provider_id = %event.provider_id,
            provider_kind = %event.provider_kind,
            endpoint = %event.endpoint,
            model = %event.model,
            prompt_tokens = event.prompt_tokens,
            completion_tokens = event.completion_tokens,
            cached_tokens = event.cached_tokens,
            total_tokens = event.total_tokens,
            ttft_ms = event.ttft_ms.unwrap_or(0),
            duration_ms = event.duration_ms,
            status = event.status,
            stream = event.stream,
            aborted = event.aborted,
            shadow = event.shadow,
            timestamp_ms = event.timestamp_ms,
            "ai_gateway_usage_event"
        );
        metrics::counter!(
            "supacloud_ai_gateway_usage_events_total",
            "provider" => event.provider_id.clone(),
            "model" => event.model.clone(),
            "status" => event.status.to_string(),
            "stream" => event.stream.to_string(),
            "aborted" => event.aborted.to_string(),
            "shadow" => event.shadow.to_string()
        )
        .increment(1);
        metrics::histogram!(
            "supacloud_ai_gateway_usage_duration_ms",
            "provider" => event.provider_id.clone(),
            "model" => event.model.clone()
        )
        .record(event.duration_ms as f64);
        if event.total_tokens > 0 {
            metrics::counter!(
                "supacloud_ai_gateway_usage_tokens_total",
                "provider" => event.provider_id.clone(),
                "model" => event.model.clone()
            )
            .increment(event.total_tokens);
        }
    }
}

/// Fan-out usage sink combining multiple platform sinks (e.g., in-memory ring
/// buffer + webhook flusher + OTLP tracing / durable billing ledger).
pub struct CompositeUsageSink {
    sinks: Vec<Arc<dyn UsageSink>>,
}

impl CompositeUsageSink {
    pub fn new(sinks: Vec<Arc<dyn UsageSink>>) -> Self {
        Self { sinks }
    }
}

impl UsageSink for CompositeUsageSink {
    fn record_usage(
        &self,
        event: AiUsageEvent,
        webhook_url: Option<String>,
        webhook_token: Option<String>,
    ) {
        for sink in &self.sinks {
            sink.record_usage(event.clone(), webhook_url.clone(), webhook_token.clone());
        }
    }
}

/// Bounded concurrency permit pool for background async governance tasks
/// (post-response hooks and shadow mirror traffic) with drop-on-overload
/// backpressure and Prometheus metrics.
#[derive(Clone)]
pub struct BoundedAsyncExecutor {
    sem: Arc<Semaphore>,
    kind: &'static str,
}

impl BoundedAsyncExecutor {
    pub fn new(max_concurrent: usize, kind: &'static str) -> Self {
        Self {
            sem: Arc::new(Semaphore::new(max_concurrent.max(1))),
            kind,
        }
    }

    pub fn try_spawn<F>(&self, fut: F) -> bool
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        match Arc::clone(&self.sem).try_acquire_owned() {
            Ok(permit) => {
                let kind = self.kind;
                metrics::gauge!("supacloud_ai_gateway_async_inflight", "kind" => kind)
                    .increment(1.0);
                tokio::spawn(async move {
                    fut.await;
                    drop(permit);
                    metrics::gauge!("supacloud_ai_gateway_async_inflight", "kind" => kind)
                        .decrement(1.0);
                });
                true
            }
            Err(_) => {
                metrics::counter!(
                    "supacloud_ai_gateway_hook_dropped_total",
                    "kind" => self.kind,
                    "reason" => "concurrency_limit"
                )
                .increment(1);
                false
            }
        }
    }

    pub fn available_permits(&self) -> usize {
        self.sem.available_permits()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;
    use supacloud_runtime_core::security::{
        encrypt_envelope_v2_local, encrypt_secret_v1, ENC_V2_PREFIX,
    };

    struct RecordingSink {
        events: Mutex<Vec<AiUsageEvent>>,
    }

    impl UsageSink for RecordingSink {
        fn record_usage(
            &self,
            event: AiUsageEvent,
            _webhook_url: Option<String>,
            _webhook_token: Option<String>,
        ) {
            self.events.lock().push(event);
        }
    }

    fn sample_usage_event() -> AiUsageEvent {
        AiUsageEvent {
            request_id: "req_composite".to_owned(),
            project_ref: "proj_a".to_owned(),
            virtual_key_id: None,
            provider_id: "up_1".to_owned(),
            provider_kind: "openai".to_owned(),
            endpoint: "chat/completions".to_owned(),
            model: "gpt-4o-mini".to_owned(),
            prompt_tokens: 10,
            completion_tokens: 20,
            cached_tokens: 0,
            total_tokens: 30,
            ttft_ms: Some(15),
            duration_ms: 40,
            status: 200,
            stream: false,
            aborted: false,
            shadow: false,
            timestamp_ms: 1_700_000_000_000,
        }
    }

    #[test]
    fn composite_usage_sink_fans_out_to_all_bindings() {
        let first = Arc::new(RecordingSink {
            events: Mutex::new(Vec::new()),
        });
        let second = Arc::new(RecordingSink {
            events: Mutex::new(Vec::new()),
        });
        let composite = CompositeUsageSink::new(vec![
            Arc::clone(&first) as Arc<dyn UsageSink>,
            Arc::clone(&second) as Arc<dyn UsageSink>,
            Arc::new(OtelTracingUsageSink),
        ]);
        composite.record_usage(sample_usage_event(), None, None);
        assert_eq!(first.events.lock().len(), 1);
        assert_eq!(second.events.lock()[0].total_tokens, 30);
    }

    #[test]
    fn default_secret_resolver_emits_v2_supports_rotation_and_rejects_retired_v1() {
        let active_key = "0123456789abcdef0123456789abcdef";
        let prev_key = "fedcba9876543210fedcba9876543210";
        let resolver = DefaultSecretResolver::default()
            .with_encryption_key(active_key)
            .with_previous_encryption_key(prev_key)
            .with_secret("proj-a:openai_key", "sk-from-vault");

        let protected = resolver
            .protect_for_storage("sk-plaintext-live")
            .expect("encrypt v2");
        assert!(protected.starts_with(ENC_V2_PREFIX));
        assert!(is_encrypted_secret(&protected));
        assert_ne!(protected, "sk-plaintext-live");

        let resolved = resolver.resolve("proj-a", &protected).expect("decrypt v2");
        assert_eq!(resolved, "sk-plaintext-live");

        let rotated_v2 =
            encrypt_envelope_v2_local("sk-rotated-v2-upstream", prev_key, "local-primary", 1, None)
                .expect("v2 prev");
        assert_eq!(
            resolver
                .resolve("proj-a", &rotated_v2)
                .expect("decrypt rotated v2"),
            "sk-rotated-v2-upstream"
        );

        let legacy_v1 = encrypt_secret_v1("sk-legacy-v1-upstream", prev_key).expect("v1");
        let err = resolver
            .resolve("proj-a", &legacy_v1)
            .expect_err("retired v1 must fail closed");
        assert!(err.contains("retired"), "unexpected error: {err}");
        let write_err = resolver
            .protect_for_storage(&legacy_v1)
            .expect_err("retired v1 must not be persisted on write");
        assert!(
            write_err.contains("retired"),
            "unexpected error: {write_err}"
        );

        let from_ref = resolver
            .resolve("proj-a", "secret:openai_key")
            .expect("secret ref");
        assert_eq!(from_ref, "sk-from-vault");
    }

    #[test]
    fn default_secret_resolver_fallback_loader_decrypts_v2_and_caches() {
        let active_key = "0123456789abcdef0123456789abcdef";
        let encrypted =
            encrypt_secret_envelope_v2("sk-from-db-encrypted", active_key, None).expect("encrypt");
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let calls_ref = Arc::clone(&calls);
        let resolver = DefaultSecretResolver::default()
            .with_encryption_key(active_key)
            .with_fallback_loader(move |proj, name| {
                calls_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if proj == "proj-b" && name == "db_openai" {
                    Ok(Some(encrypted.clone()))
                } else {
                    Ok(None)
                }
            });

        assert_eq!(
            resolver.resolve("proj-b", "secret:db_openai").unwrap(),
            "sk-from-db-encrypted"
        );
        assert_eq!(
            resolver.resolve("proj-b", "secret:db_openai").unwrap(),
            "sk-from-db-encrypted"
        );
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(resolver.resolve("proj-b", "secret:missing").is_err());
    }
}
