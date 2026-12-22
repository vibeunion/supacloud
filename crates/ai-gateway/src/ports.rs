use crate::usage::AiUsageEvent;
use std::collections::BTreeMap;
use std::sync::Arc;
use supacloud_runtime_core::rate_limit::TenantGcraRateLimiter;
use supacloud_runtime_core::security::{decrypt_secret_v1, encrypt_secret_v1, is_encrypted_secret};
use tokio::sync::Semaphore;

/// Port for resolving secret references (`enc:v1:...`, `env:VAR`, `secret:name`,
/// or platform vault/KMS references) without storing plaintext secrets on disk.
pub trait SecretResolver: Send + Sync {
    fn resolve(&self, project_ref: &str, raw_or_ref: &str) -> Result<String, String>;

    /// Protects a secret before persisting to local disk (e.g. AES-256-GCM via
    /// `SECRETS_ENCRYPTION_KEY`). Implementations without a master key may return
    /// the original value unchanged or reject plaintext persistence.
    fn protect_for_storage(&self, raw: &str) -> Result<String, String> {
        Ok(raw.to_owned())
    }
}

/// Default platform secret resolver backed by `supacloud-runtime-core::security`
/// (AES-256-GCM `enc:v1:` envelopes) plus `env:` and in-memory secret map support.
#[derive(Debug, Clone, Default)]
pub struct DefaultSecretResolver {
    encryption_key: Option<String>,
    static_secrets: BTreeMap<String, String>,
}

impl DefaultSecretResolver {
    pub fn from_env() -> Self {
        let encryption_key = std::env::var("SECRETS_ENCRYPTION_KEY")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| s.len() >= 32);
        Self {
            encryption_key,
            static_secrets: BTreeMap::new(),
        }
    }

    pub fn with_encryption_key(mut self, key: impl Into<String>) -> Self {
        let k = key.into();
        if k.len() >= 32 {
            self.encryption_key = Some(k);
        }
        self
    }

    pub fn with_secret(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.static_secrets.insert(name.into(), value.into());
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
            return decrypt_secret_v1(trimmed, key)
                .map_err(|e| format!("failed to decrypt secret: {e}"));
        }
        Ok(trimmed.to_owned())
    }

    fn protect_for_storage(&self, raw: &str) -> Result<String, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || is_encrypted_secret(trimmed)
            || trimmed.starts_with("env:")
            || trimmed.starts_with("secret:")
        {
            return Ok(trimmed.to_owned());
        }
        let Some(ref key) = self.encryption_key else {
            return Ok(trimmed.to_owned());
        };
        encrypt_secret_v1(trimmed, key).map_err(|e| format!("failed to encrypt secret: {e}"))
    }
}

/// Port for tenant/virtual-key RPM rate limiting (allows swapping node-local
/// GCRA with a shared distributed limiter in multi-replica deployments).
pub trait RateLimitPort: Send + Sync {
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

    #[test]
    fn default_secret_resolver_encrypts_and_decrypts_at_rest() {
        let key = "0123456789abcdef0123456789abcdef";
        let resolver = DefaultSecretResolver::default()
            .with_encryption_key(key)
            .with_secret("proj-a:openai_key", "sk-from-vault");

        let protected = resolver
            .protect_for_storage("sk-plaintext-live")
            .expect("encrypt");
        assert!(is_encrypted_secret(&protected));
        assert_ne!(protected, "sk-plaintext-live");

        let resolved = resolver.resolve("proj-a", &protected).expect("decrypt");
        assert_eq!(resolved, "sk-plaintext-live");

        let from_ref = resolver
            .resolve("proj-a", "secret:openai_key")
            .expect("secret ref");
        assert_eq!(from_ref, "sk-from-vault");
    }
}
