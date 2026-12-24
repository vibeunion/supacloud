use crate::ports::{DefaultSecretResolver, SecretResolver};
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use subtle::ConstantTimeEq;

const MAX_REVISION_HISTORY: usize = 5;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AiProviderKind {
    Openai,
    Anthropic,
    Gemini,
    Deepseek,
    Openrouter,
    Azure,
    Bedrock,
    Custom,
}

impl AiProviderKind {
    pub const fn default_base_url(self) -> &'static str {
        match self {
            Self::Openai => "https://api.openai.com/v1",
            Self::Anthropic => "https://api.anthropic.com/v1",
            Self::Gemini => "https://generativelanguage.googleapis.com/v1beta/openai",
            Self::Deepseek => "https://api.deepseek.com/v1",
            Self::Openrouter => "https://openrouter.ai/api/v1",
            Self::Azure | Self::Bedrock | Self::Custom => "",
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Openai => "openai",
            Self::Anthropic => "anthropic",
            Self::Gemini => "gemini",
            Self::Deepseek => "deepseek",
            Self::Openrouter => "openrouter",
            Self::Azure => "azure",
            Self::Bedrock => "bedrock",
            Self::Custom => "custom",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiUpstreamEntry {
    pub id: String,
    pub provider: AiProviderKind,
    /// Optional declarative adapter ID registered in `ProviderAdapterRegistry`
    /// (overrides `provider` built-in adapter when present).
    #[serde(default)]
    pub adapter_id: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    /// Upstream API key (automatically encrypted at rest with `SECRETS_ENCRYPTION_KEY`
    /// when persisted; prefer `api_key_secret_ref` in control-plane snapshots).
    #[serde(default)]
    pub api_key: String,
    /// Preferred secret reference (`enc:v1:...`, `env:VAR`, `secret:name`) resolved
    /// through `SecretResolver` at dispatch time.
    #[serde(default)]
    pub api_key_secret_ref: Option<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub priority: i32,
    #[serde(default = "default_weight")]
    pub weight: u32,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub extra_headers: BTreeMap<String, String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

impl Default for AiUpstreamEntry {
    fn default() -> Self {
        Self {
            id: String::new(),
            provider: AiProviderKind::Openai,
            adapter_id: None,
            base_url: None,
            api_key: String::new(),
            api_key_secret_ref: None,
            default_model: None,
            enabled: true,
            priority: 0,
            weight: default_weight(),
            models: Vec::new(),
            extra_headers: BTreeMap::new(),
            timeout_ms: None,
        }
    }
}

impl AiUpstreamEntry {
    pub fn matches_model(&self, model: &str) -> bool {
        if self.models.is_empty() || model.trim().is_empty() {
            return true;
        }
        self.models
            .iter()
            .any(|pat| matches_model_pattern(pat, model))
    }

    pub fn effective_secret_source(&self) -> &str {
        self.api_key_secret_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| self.api_key.trim())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiModelRouteRule {
    pub id: String,
    pub pattern: String,
    #[serde(default)]
    pub upstream_ids: Vec<String>,
    #[serde(default)]
    pub fallback_upstream_ids: Vec<String>,
    #[serde(default)]
    pub rewrite_model: Option<String>,
    #[serde(default)]
    pub shadow_upstream_id: Option<String>,
    #[serde(default)]
    pub shadow_sample_rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVirtualKeyConfig {
    pub id: String,
    pub key_sha256: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub owner_type: Option<String>,
    #[serde(default)]
    pub owner_id: Option<String>,
    #[serde(default)]
    pub rate_limit_rpm: Option<u32>,
    #[serde(default)]
    pub rate_limit_tpm: Option<u64>,
    #[serde(default)]
    pub budget_limit_usd_micros: Option<u64>,
    #[serde(default)]
    pub spent_usd_micros: u64,
    #[serde(default)]
    pub allowed_models: Vec<String>,
    #[serde(default)]
    pub hooks_enabled: bool,
    #[serde(default)]
    pub expires_at_ms: Option<u64>,
}

impl AiVirtualKeyConfig {
    pub fn is_budget_exceeded(&self) -> bool {
        self.budget_limit_usd_micros
            .is_some_and(|limit| self.spent_usd_micros >= limit)
    }

    pub fn allows_model(&self, model: &str) -> bool {
        if self.allowed_models.is_empty() || model.trim().is_empty() {
            return true;
        }
        self.allowed_models
            .iter()
            .any(|pat| matches_model_pattern(pat, model))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiHookConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub pre_request_url: Option<String>,
    #[serde(default)]
    pub post_response_url: Option<String>,
    #[serde(default)]
    pub shadow_report_url: Option<String>,
    #[serde(default)]
    pub usage_webhook_url: Option<String>,
    #[serde(default)]
    pub internal_token: Option<String>,
    /// Preferred secret reference (`enc:v1:...`, `env:VAR`, `secret:name`) for
    /// authenticating outbound project webhook invocations (`x-supacloud-hook-token`).
    #[serde(default)]
    pub internal_token_secret_ref: Option<String>,
    #[serde(default = "default_hook_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default = "default_enabled")]
    pub fail_open: bool,
    #[serde(default)]
    pub allow_private_hooks: bool,
}

impl AiHookConfig {
    pub fn effective_token_source(&self) -> Option<&str> {
        self.internal_token_secret_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.internal_token
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
    }
}

const fn default_enabled() -> bool {
    true
}

const fn default_weight() -> u32 {
    100
}

const fn default_rpm() -> u32 {
    120
}

const fn default_timeout_ms() -> u64 {
    60_000
}

const fn default_hook_timeout_ms() -> u64 {
    1_500
}

const fn default_circuit_cooldown_ms() -> u64 {
    30_000
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAiGatewayConfig {
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub revision: u64,
    #[serde(default = "default_rpm")]
    pub rate_limit_rpm: u32,
    #[serde(default)]
    pub rate_limit_tpm: Option<u64>,
    #[serde(default = "default_timeout_ms")]
    pub request_timeout_ms: u64,
    #[serde(default = "default_circuit_cooldown_ms")]
    pub circuit_breaker_cooldown_ms: u64,
    #[serde(default)]
    pub allow_private_upstream: bool,
    #[serde(default)]
    pub upstreams: Vec<AiUpstreamEntry>,
    #[serde(default)]
    pub routes: Vec<AiModelRouteRule>,
    #[serde(default)]
    pub virtual_keys: Vec<AiVirtualKeyConfig>,
    #[serde(default)]
    pub hooks: AiHookConfig,
}

impl Default for ProjectAiGatewayConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            revision: 0,
            rate_limit_rpm: default_rpm(),
            rate_limit_tpm: None,
            request_timeout_ms: default_timeout_ms(),
            circuit_breaker_cooldown_ms: default_circuit_cooldown_ms(),
            allow_private_upstream: false,
            upstreams: Vec::new(),
            routes: Vec::new(),
            virtual_keys: Vec::new(),
            hooks: AiHookConfig::default(),
        }
    }
}

/// Redacted view returned by `GET /internal/v1/projects/:ref/ai/config` so plaintext secrets never leak.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactedProjectAiGatewayConfig {
    pub enabled: bool,
    pub revision: u64,
    pub rate_limit_rpm: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limit_tpm: Option<u64>,
    pub request_timeout_ms: u64,
    pub circuit_breaker_cooldown_ms: u64,
    pub allow_private_upstream: bool,
    pub upstream_count: usize,
    pub route_count: usize,
    pub virtual_key_count: usize,
    pub hooks_enabled: bool,
    pub providers: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ResolvedVirtualKey {
    pub project_ref: String,
    pub key: AiVirtualKeyConfig,
}

#[derive(Debug)]
pub enum AiConfigError {
    VirtualKeyCollision { key_id: String, hash_prefix: String },
    SecretProtectionFailed(String),
    PersistenceFailed(std::io::Error),
    RevisionNotFound(String),
}

impl fmt::Display for AiConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::VirtualKeyCollision {
                key_id,
                hash_prefix,
            } => write!(
                f,
                "virtual key '{key_id}' hash ({hash_prefix}...) collides with another project"
            ),
            Self::SecretProtectionFailed(msg) => write!(f, "failed to protect secret: {msg}"),
            Self::PersistenceFailed(err) => write!(f, "failed to persist AI config: {err}"),
            Self::RevisionNotFound(msg) => write!(f, "rollback revision not found: {msg}"),
        }
    }
}

impl std::error::Error for AiConfigError {}

pub fn hash_virtual_key(raw_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw_key.trim().as_bytes());
    hex::encode(hasher.finalize())
}

pub fn matches_model_pattern(pattern: &str, model: &str) -> bool {
    let pat = pattern.trim();
    let target = model.trim();
    if pat.is_empty() || pat == "*" {
        return true;
    }
    if let Some(prefix) = pat.strip_suffix('*') {
        target.starts_with(prefix)
    } else {
        target == pat
    }
}

fn is_safe_project_ref_for_filename(project_ref: &str) -> bool {
    !project_ref.is_empty()
        && project_ref.len() <= 64
        && project_ref
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub struct AiGatewayRegistry {
    configs: DashMap<String, Arc<ProjectAiGatewayConfig>>,
    history: DashMap<String, VecDeque<Arc<ProjectAiGatewayConfig>>>,
    virtual_key_index: DashMap<String, (String, String)>,
    secret_resolver: Arc<dyn SecretResolver>,
    env_allow_private_upstream: bool,
    persist_dir: Option<PathBuf>,
}

impl Default for AiGatewayRegistry {
    fn default() -> Self {
        Self::from_env()
    }
}

impl AiGatewayRegistry {
    pub fn from_env() -> Self {
        let env_allow_private_upstream = std::env::var("AI_GATEWAY_ALLOW_PRIVATE_UPSTREAM")
            .ok()
            .is_some_and(|v| {
                matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
            });
        let persist_dir = std::env::var("AI_GATEWAY_STATE_DIR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from);
        let registry = Self {
            configs: DashMap::new(),
            history: DashMap::new(),
            virtual_key_index: DashMap::new(),
            secret_resolver: Arc::new(DefaultSecretResolver::from_env()),
            env_allow_private_upstream,
            persist_dir,
        };
        registry.load_all_from_disk();
        registry
    }

    pub fn with_persist_dir(persist_dir: PathBuf) -> Self {
        Self::with_persist_dir_and_resolver(
            persist_dir,
            Arc::new(DefaultSecretResolver::from_env()),
        )
    }

    pub fn with_persist_dir_and_resolver(
        persist_dir: PathBuf,
        secret_resolver: Arc<dyn SecretResolver>,
    ) -> Self {
        let env_allow_private_upstream = std::env::var("AI_GATEWAY_ALLOW_PRIVATE_UPSTREAM")
            .ok()
            .is_some_and(|v| {
                matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
            });
        let registry = Self {
            configs: DashMap::new(),
            history: DashMap::new(),
            virtual_key_index: DashMap::new(),
            secret_resolver,
            env_allow_private_upstream,
            persist_dir: Some(persist_dir),
        };
        registry.load_all_from_disk();
        registry
    }

    pub fn secret_resolver(&self) -> &Arc<dyn SecretResolver> {
        &self.secret_resolver
    }

    pub fn env_allow_private_upstream(&self) -> bool {
        self.env_allow_private_upstream
    }

    fn normalize_and_protect_config(
        &self,
        mut cfg: ProjectAiGatewayConfig,
    ) -> Result<ProjectAiGatewayConfig, AiConfigError> {
        cfg.rate_limit_rpm = cfg.rate_limit_rpm.clamp(1, 100_000);
        cfg.request_timeout_ms = cfg.request_timeout_ms.clamp(1_000, 600_000);
        cfg.circuit_breaker_cooldown_ms = cfg.circuit_breaker_cooldown_ms.clamp(1_000, 300_000);
        cfg.hooks.timeout_ms = cfg.hooks.timeout_ms.clamp(100, 30_000);
        for upstream in &mut cfg.upstreams {
            upstream.weight = upstream.weight.clamp(1, 10_000);
            if !upstream.api_key.trim().is_empty() {
                upstream.api_key = self
                    .secret_resolver
                    .protect_for_storage(&upstream.api_key)
                    .map_err(AiConfigError::SecretProtectionFailed)?;
            }
        }
        if let Some(ref token) = cfg.hooks.internal_token {
            if !token.trim().is_empty() {
                cfg.hooks.internal_token = Some(
                    self.secret_resolver
                        .protect_for_storage(token)
                        .map_err(AiConfigError::SecretProtectionFailed)?,
                );
            }
        }
        cfg.upstreams.sort_by_key(|u| u.priority);
        Ok(cfg)
    }

    fn validate_virtual_key_uniqueness(
        &self,
        project_ref: &str,
        virtual_keys: &[AiVirtualKeyConfig],
    ) -> Result<(), AiConfigError> {
        for vk in virtual_keys {
            let hash_lower = vk.key_sha256.trim().to_ascii_lowercase();
            if hash_lower.is_empty() {
                continue;
            }
            if let Some(existing) = self.virtual_key_index.get(&hash_lower) {
                if existing.value().0 != project_ref {
                    let prefix = hash_lower.chars().take(8).collect::<String>();
                    return Err(AiConfigError::VirtualKeyCollision {
                        key_id: vk.id.clone(),
                        hash_prefix: prefix,
                    });
                }
            }
        }
        Ok(())
    }

    pub fn upsert_config(
        &self,
        project_ref: &str,
        cfg: ProjectAiGatewayConfig,
    ) -> Result<u64, AiConfigError> {
        // Validate cross-project virtual key hash uniqueness before mutating any state.
        self.validate_virtual_key_uniqueness(project_ref, &cfg.virtual_keys)?;

        let mut cfg = self.normalize_and_protect_config(cfg)?;
        let prev_cfg = self.configs.get(project_ref).map(|c| Arc::clone(c.value()));
        let prev_rev = prev_cfg.as_ref().map(|c| c.revision).unwrap_or(0);
        if cfg.revision <= prev_rev {
            cfg.revision = prev_rev.saturating_add(1);
        }

        let revision = cfg.revision;
        let arc_cfg = Arc::new(cfg);

        // Persist first (if configured) so failed writes never diverge in-memory vs disk state.
        if let Some(ref dir) = self.persist_dir {
            persist_config_atomic(dir, project_ref, &arc_cfg)
                .map_err(AiConfigError::PersistenceFailed)?;
        }

        // Archive previous revision for rollback support.
        if let Some(old) = prev_cfg {
            for vk in &old.virtual_keys {
                let hash_lower = vk.key_sha256.trim().to_ascii_lowercase();
                if let Some(entry) = self.virtual_key_index.get(&hash_lower) {
                    if entry.value().0 == project_ref {
                        drop(entry);
                        self.virtual_key_index.remove(&hash_lower);
                    }
                }
            }
            let mut hist = self.history.entry(project_ref.to_owned()).or_default();
            if hist.len() >= MAX_REVISION_HISTORY {
                hist.pop_front();
            }
            hist.push_back(old);
        }

        for vk in &arc_cfg.virtual_keys {
            let hash_lower = vk.key_sha256.trim().to_ascii_lowercase();
            if !hash_lower.is_empty() {
                self.virtual_key_index
                    .insert(hash_lower, (project_ref.to_owned(), vk.id.clone()));
            }
        }

        self.configs.insert(project_ref.to_owned(), arc_cfg);
        Ok(revision)
    }

    /// Rolls back a project's AI gateway config to `target_revision` (or the
    /// immediately preceding revision when `None`).
    pub fn rollback_config(
        &self,
        project_ref: &str,
        target_revision: Option<u64>,
    ) -> Result<u64, AiConfigError> {
        let candidate = {
            let hist = self.history.get(project_ref).ok_or_else(|| {
                AiConfigError::RevisionNotFound(format!(
                    "no revision history for project '{project_ref}'"
                ))
            })?;
            match target_revision {
                Some(rev) => hist
                    .iter()
                    .rev()
                    .find(|c| c.revision == rev)
                    .cloned()
                    .ok_or_else(|| {
                        AiConfigError::RevisionNotFound(format!(
                            "revision {rev} not found for project '{project_ref}'"
                        ))
                    })?,
                None => hist.back().cloned().ok_or_else(|| {
                    AiConfigError::RevisionNotFound(format!(
                        "no previous revision for project '{project_ref}'"
                    ))
                })?,
            }
        };
        let mut restored = (*candidate).clone();
        // Bump revision monotonically so downstream watchers observe the rollback cleanly.
        let current_rev = self
            .configs
            .get(project_ref)
            .map(|c| c.revision)
            .unwrap_or(0);
        restored.revision = current_rev.saturating_add(1);
        self.upsert_config(project_ref, restored)
    }

    /// Synchronizes a project's AI Gateway configuration from a signed control-plane
    /// `DataPlaneSnapshot` projection. Monotonically skips stale revisions so
    /// out-of-order snapshot deliveries never regress newer state.
    pub fn sync_from_snapshot(
        &self,
        project_ref: &str,
        cfg: ProjectAiGatewayConfig,
    ) -> Result<bool, AiConfigError> {
        if let Some(existing) = self.configs.get(project_ref) {
            if cfg.revision <= existing.revision {
                return Ok(false);
            }
        }
        self.upsert_config(project_ref, cfg)?;
        Ok(true)
    }

    pub fn get_config(&self, project_ref: &str) -> Option<Arc<ProjectAiGatewayConfig>> {
        self.configs.get(project_ref).map(|c| Arc::clone(c.value()))
    }

    pub fn resolve_virtual_key(&self, raw_key: &str, now_ms: u64) -> Option<ResolvedVirtualKey> {
        let trimmed = raw_key.trim();
        if trimmed.is_empty() {
            return None;
        }
        let digest = hash_virtual_key(trimmed);
        let (project_ref, vk_id) = self.virtual_key_index.get(&digest)?.value().clone();
        let cfg = self.get_config(&project_ref)?;
        let vk = cfg.virtual_keys.iter().find(|k| {
            k.id == vk_id
                && k.enabled
                && k.expires_at_ms.is_none_or(|exp| exp > now_ms)
                && bool::from(
                    k.key_sha256
                        .trim()
                        .to_ascii_lowercase()
                        .as_bytes()
                        .ct_eq(digest.as_bytes()),
                )
        })?;
        Some(ResolvedVirtualKey {
            project_ref,
            key: vk.clone(),
        })
    }

    pub fn load_all_from_disk(&self) -> usize {
        let Some(ref dir) = self.persist_dir else {
            return 0;
        };
        let Ok(entries) = std::fs::read_dir(dir) else {
            return 0;
        };
        let mut loaded = 0usize;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !is_safe_project_ref_for_filename(stem) {
                continue;
            }
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            let Ok(cfg) = serde_json::from_slice::<ProjectAiGatewayConfig>(&bytes) else {
                continue;
            };
            self.load_in_memory(stem, cfg);
            loaded += 1;
        }
        loaded
    }

    fn load_in_memory(&self, project_ref: &str, mut cfg: ProjectAiGatewayConfig) {
        cfg.rate_limit_rpm = cfg.rate_limit_rpm.clamp(1, 100_000);
        cfg.request_timeout_ms = cfg.request_timeout_ms.clamp(1_000, 600_000);
        cfg.circuit_breaker_cooldown_ms = cfg.circuit_breaker_cooldown_ms.clamp(1_000, 300_000);
        cfg.hooks.timeout_ms = cfg.hooks.timeout_ms.clamp(100, 30_000);
        for upstream in &mut cfg.upstreams {
            upstream.weight = upstream.weight.clamp(1, 10_000);
        }
        cfg.upstreams.sort_by_key(|u| u.priority);
        for vk in &cfg.virtual_keys {
            let hash_lower = vk.key_sha256.trim().to_ascii_lowercase();
            if !hash_lower.is_empty() && !self.virtual_key_index.contains_key(&hash_lower) {
                self.virtual_key_index
                    .insert(hash_lower, (project_ref.to_owned(), vk.id.clone()));
            }
        }
        self.configs.insert(project_ref.to_owned(), Arc::new(cfg));
    }

    pub fn redacted_view(&self, project_ref: &str) -> RedactedProjectAiGatewayConfig {
        let Some(cfg) = self.get_config(project_ref) else {
            return RedactedProjectAiGatewayConfig {
                enabled: false,
                revision: 0,
                rate_limit_rpm: default_rpm(),
                rate_limit_tpm: None,
                request_timeout_ms: default_timeout_ms(),
                circuit_breaker_cooldown_ms: default_circuit_cooldown_ms(),
                allow_private_upstream: self.env_allow_private_upstream,
                upstream_count: 0,
                route_count: 0,
                virtual_key_count: 0,
                hooks_enabled: false,
                providers: Vec::new(),
            };
        };
        RedactedProjectAiGatewayConfig {
            enabled: cfg.enabled,
            revision: cfg.revision,
            rate_limit_rpm: cfg.rate_limit_rpm,
            rate_limit_tpm: cfg.rate_limit_tpm,
            request_timeout_ms: cfg.request_timeout_ms,
            circuit_breaker_cooldown_ms: cfg.circuit_breaker_cooldown_ms,
            allow_private_upstream: cfg.allow_private_upstream || self.env_allow_private_upstream,
            upstream_count: cfg.upstreams.len(),
            route_count: cfg.routes.len(),
            virtual_key_count: cfg.virtual_keys.len(),
            hooks_enabled: cfg.hooks.enabled,
            providers: cfg
                .upstreams
                .iter()
                .filter(|u| u.enabled)
                .map(|u| format!("{}:{}", u.id, u.provider.as_str()))
                .collect(),
        }
    }
}

fn persist_config_atomic(
    dir: &Path,
    project_ref: &str,
    cfg: &ProjectAiGatewayConfig,
) -> std::io::Result<()> {
    if !is_safe_project_ref_for_filename(project_ref) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid project_ref for persistence",
        ));
    }
    std::fs::create_dir_all(dir)?;
    let target = dir.join(format!("{project_ref}.json"));
    let tmp = dir.join(format!(
        "{project_ref}.json.tmp.{}",
        uuid::Uuid::new_v4().simple()
    ));
    let bytes = serde_json::to_vec_pretty(cfg)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, &target)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn persistent_registry_roundtrips_and_resolves_virtual_keys() {
        let dir = TempDir::new().unwrap();
        let reg = AiGatewayRegistry::with_persist_dir(dir.path().to_path_buf());
        let raw_vk = "sk-ely-live-secret-999";
        let rev = reg
            .upsert_config(
                "proj_alpha",
                ProjectAiGatewayConfig {
                    enabled: true,
                    rate_limit_rpm: 240,
                    rate_limit_tpm: Some(100_000),
                    virtual_keys: vec![AiVirtualKeyConfig {
                        id: "vk_team_a".to_owned(),
                        key_sha256: hash_virtual_key(raw_vk),
                        enabled: true,
                        owner_type: Some("team".to_owned()),
                        owner_id: Some("team_1".to_owned()),
                        rate_limit_rpm: Some(60),
                        rate_limit_tpm: Some(25_000),
                        budget_limit_usd_micros: Some(10_000_000),
                        spent_usd_micros: 0,
                        allowed_models: vec!["gpt-*".to_owned()],
                        hooks_enabled: false,
                        expires_at_ms: Some(9_999_999_999_999),
                    }],
                    ..ProjectAiGatewayConfig::default()
                },
            )
            .expect("upsert should succeed");
        assert_eq!(rev, 1);

        // Reload from disk into a fresh registry instance
        let reloaded = AiGatewayRegistry::with_persist_dir(dir.path().to_path_buf());
        let resolved = reloaded
            .resolve_virtual_key(raw_vk, 1_000)
            .expect("virtual key should resolve after reload");
        assert_eq!(resolved.project_ref, "proj_alpha");
        assert_eq!(resolved.key.id, "vk_team_a");
        assert!(resolved.key.allows_model("gpt-4o-mini"));
        assert!(!resolved.key.allows_model("claude-sonnet-4"));
        assert!(reloaded.resolve_virtual_key("sk-wrong", 1_000).is_none());
    }

    #[test]
    fn cross_project_virtual_key_collision_is_rejected() {
        let reg = AiGatewayRegistry::default();
        let shared_hash = hash_virtual_key("sk-shared-collision-key");
        let make_cfg = || ProjectAiGatewayConfig {
            enabled: true,
            virtual_keys: vec![AiVirtualKeyConfig {
                id: "vk_1".to_owned(),
                key_sha256: shared_hash.clone(),
                enabled: true,
                owner_type: None,
                owner_id: None,
                rate_limit_rpm: None,
                rate_limit_tpm: None,
                budget_limit_usd_micros: None,
                spent_usd_micros: 0,
                allowed_models: Vec::new(),
                hooks_enabled: false,
                expires_at_ms: None,
            }],
            ..ProjectAiGatewayConfig::default()
        };
        reg.upsert_config("proj_a", make_cfg()).unwrap();
        let err = reg
            .upsert_config("proj_b", make_cfg())
            .expect_err("cross-project VK collision must fail");
        assert!(matches!(err, AiConfigError::VirtualKeyCollision { .. }));
        // Original owner remains intact
        let resolved = reg
            .resolve_virtual_key("sk-shared-collision-key", 1_000)
            .expect("proj_a key must still resolve");
        assert_eq!(resolved.project_ref, "proj_a");
    }

    #[test]
    fn persisted_secrets_are_encrypted_at_rest_and_rollback_works() {
        let dir = TempDir::new().unwrap();
        let resolver = Arc::new(
            DefaultSecretResolver::default()
                .with_encryption_key("0123456789abcdef0123456789abcdef"),
        );
        let reg =
            AiGatewayRegistry::with_persist_dir_and_resolver(dir.path().to_path_buf(), resolver);

        let r1 = reg
            .upsert_config(
                "proj_enc",
                ProjectAiGatewayConfig {
                    enabled: true,
                    rate_limit_rpm: 100,
                    upstreams: vec![AiUpstreamEntry {
                        id: "openai-1".to_owned(),
                        provider: AiProviderKind::Openai,
                        api_key: "sk-super-secret-plaintext".to_owned(),
                        ..AiUpstreamEntry::default()
                    }],
                    hooks: AiHookConfig {
                        enabled: true,
                        internal_token: Some("hook-secret-token".to_owned()),
                        ..AiHookConfig::default()
                    },
                    ..ProjectAiGatewayConfig::default()
                },
            )
            .unwrap();
        assert_eq!(r1, 1);

        let disk_json = std::fs::read_to_string(dir.path().join("proj_enc.json")).unwrap();
        assert!(!disk_json.contains("sk-super-secret-plaintext"));
        assert!(!disk_json.contains("hook-secret-token"));
        assert!(disk_json.contains("enc:v1:"));

        let r2 = reg
            .upsert_config(
                "proj_enc",
                ProjectAiGatewayConfig {
                    enabled: true,
                    rate_limit_rpm: 500,
                    ..ProjectAiGatewayConfig::default()
                },
            )
            .unwrap();
        assert_eq!(r2, 2);
        assert_eq!(reg.get_config("proj_enc").unwrap().rate_limit_rpm, 500);

        let r3 = reg.rollback_config("proj_enc", Some(1)).unwrap();
        assert_eq!(r3, 3);
        assert_eq!(reg.get_config("proj_enc").unwrap().rate_limit_rpm, 100);
    }
}
