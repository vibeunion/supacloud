//! Canonical truth-source domain models for autonomous Pingap edge compilation.
//!
//! `GatewayWorldState` aggregates all authoritative sources of truth:
//! 1. Node/platform environment (`GatewayEnvironmentSpec`)
//! 2. Active tenant projects from PostgreSQL `projects` (`TenantProjectSpec`)
//! 3. Frontend deployments & active immutable releases (`FrontendSiteSpec`)
//! 4. Application blue-green activations (`ApplicationActivationSpec`)
//! 5. Manual & Lego TLS PEM certificates (`ManualCertificateSpec`)

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub const DEFAULT_CORS_HEADERS: &[&str] = &[
    "Accept",
    "Accept-Language",
    "Accept-Profile",
    "Authorization",
    "Baggage",
    "Cache-Control",
    "Client-Info",
    "Content-Language",
    "Content-Profile",
    "Content-Type",
    "Idempotency-Key",
    "If-Match",
    "If-None-Match",
    "Prefer",
    "Range",
    "Traceparent",
    "Tracestate",
    "Tus-Resumable",
    "Upload-Concat",
    "Upload-Defer-Length",
    "Upload-Length",
    "Upload-Metadata",
    "Upload-Offset",
    "X-Client-Info",
    "X-Idempotency-Key",
    "X-Request-Id",
    "X-Supacloud-Async",
    "X-Supacloud-Business-Task-Id",
    "X-Supacloud-Correlation-Id",
    "X-Supacloud-Function-Version",
    "X-Supacloud-Idempotency-Key",
    "X-Supacloud-Retries",
    "X-Supacloud-Task-Metadata",
    "X-Supacloud-Timeout",
    "X-Supacloud-Trace-Id",
    "X-Supabase-Api-Version",
    "X-Upsert",
    "apikey",
    "baggage",
    "traceparent",
    "tracestate",
    "tus-resumable",
    "upload-length",
    "upload-metadata",
    "upload-offset",
    "x-client-info",
    "x-idempotency-key",
    "x-request-id",
    "x-supacloud-async",
    "x-supacloud-business-task-id",
    "x-supacloud-correlation-id",
    "x-supacloud-function-version",
    "x-supacloud-idempotency-key",
    "x-supacloud-retries",
    "x-supacloud-task-metadata",
    "x-supacloud-timeout",
    "x-supacloud-trace-id",
    "x-upsert",
];

pub const DEFAULT_CORS_EXPOSED: &[&str] = &[
    "Content-Encoding",
    "Content-Length",
    "Content-Location",
    "Content-Range",
    "Content-Disposition",
    "ETag",
    "Location",
    "Preference-Applied",
    "Range-Unit",
    "Retry-After",
    "Tus-Extension",
    "Tus-Max-Size",
    "Tus-Resumable",
    "Tus-Version",
    "Upload-Expires",
    "Upload-Length",
    "Upload-Metadata",
    "Upload-Offset",
    "X-Request-Id",
    "X-Supacloud-Correlation-Id",
    "X-Supacloud-Trace-Id",
    "X-Supabase-Api-Version",
    "traceparent",
    "x-request-id",
    "x-supacloud-correlation-id",
    "x-supacloud-trace-id",
];

pub const DEFAULT_LOCAL_CORS_ORIGINS: &[&str] = &[
    "~^https?://localhost(:[0-9]+)?$",
    "~^https?://127\\.0\\.0\\.1(:[0-9]+)?$",
    "~^https?://\\[::1\\](:[0-9]+)?$",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SecurityRateLimitsSpec {
    pub password_per_min: u32,
    pub signup_per_min: u32,
    pub refresh_per_min: u32,
    pub api_per_min: u32,
}

impl Default for SecurityRateLimitsSpec {
    fn default() -> Self {
        Self {
            password_per_min: 10,
            signup_per_min: 5,
            refresh_per_min: 120,
            api_per_min: 100,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GatewayEnvironmentSpec {
    pub base_domain: String,
    pub host_ip: String,
    pub management_port: u16,
    pub management_api_internal: String,
    pub rust_data_gateway_enabled: bool,
    pub rust_data_gateway_internal: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_rust_data_gateway_dials: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_realtime_gateway_dials: Vec<String>,
    pub edge_runtime_internal: String,
    pub storage_data_plane_internal: String,
    pub edge_functions_cors_mode: String,
    pub auth_runtime_owner_ref: Option<String>,
    pub tls_enable_ssl: bool,
    pub tls_issuer: String,
    pub tls_blocked_domains: Vec<String>,
    pub http_listen_addr: String,
    pub https_listen_addr: String,
    pub studio_domain: Option<String>,
    pub studio_port: Option<u16>,
    pub hosted_auth_enabled: bool,
    pub hosted_auth_host: Option<String>,
    pub hosted_auth_root: Option<String>,
    pub security_limits: SecurityRateLimitsSpec,
    pub rest_proxy_timeout_sec: u64,
    #[serde(
        default = "default_streaming_proxy_timeout_sec",
        alias = "ai_gateway_proxy_timeout_sec"
    )]
    pub streaming_proxy_timeout_sec: u64,
}

const fn default_streaming_proxy_timeout_sec() -> u64 {
    600
}

const fn default_true_bool() -> bool {
    true
}

/// Generic long-lived streaming / SSE route class (unbuffered, compression-disabled
/// by default, configurable read timeout and CORS policy). Used by AI Gateway
/// inference streams, realtime SSE endpoints, and custom streaming APIs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct StreamingRouteSpec {
    pub id: String,
    #[serde(default)]
    pub hosts: Vec<String>,
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub upstream_dial: Option<String>,
    #[serde(default)]
    pub read_timeout_sec: Option<u64>,
    #[serde(default = "default_true_bool")]
    pub disable_compression: bool,
    #[serde(default)]
    pub cors_origins: Option<Vec<String>>,
    #[serde(default)]
    pub preserve_host_header: bool,
    #[serde(default)]
    pub weight: Option<u16>,
}

impl Default for GatewayEnvironmentSpec {
    fn default() -> Self {
        Self {
            base_domain: "supacloud.local".to_owned(),
            host_ip: "127.0.0.1".to_owned(),
            management_port: 9090,
            management_api_internal: "127.0.0.1:9090".to_owned(),
            rust_data_gateway_enabled: true,
            rust_data_gateway_internal: "127.0.0.1:9112".to_owned(),
            extra_rust_data_gateway_dials: Vec::new(),
            extra_realtime_gateway_dials: Vec::new(),
            edge_runtime_internal: "127.0.0.1:9005".to_owned(),
            storage_data_plane_internal: "127.0.0.1:9108".to_owned(),
            edge_functions_cors_mode: "auto".to_owned(),
            auth_runtime_owner_ref: None,
            tls_enable_ssl: true,
            tls_issuer: "internal".to_owned(),
            tls_blocked_domains: Vec::new(),
            http_listen_addr: "0.0.0.0:80".to_owned(),
            https_listen_addr: "0.0.0.0:443".to_owned(),
            studio_domain: None,
            studio_port: None,
            hosted_auth_enabled: false,
            hosted_auth_host: None,
            hosted_auth_root: None,
            security_limits: SecurityRateLimitsSpec::default(),
            rest_proxy_timeout_sec: 300,
            streaming_proxy_timeout_sec: default_streaming_proxy_timeout_sec(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct RateLimitWindowSpec {
    pub second: u32,
    pub minute: u32,
    pub hour: u32,
}

impl RateLimitWindowSpec {
    pub fn from_tier(tier: &str) -> Self {
        match tier.trim().to_ascii_lowercase().as_str() {
            "pro" => Self {
                second: 300,
                minute: 18_000,
                hour: 500_000,
            },
            "enterprise" => Self {
                second: 1_500,
                minute: 90_000,
                hour: 3_000_000,
            },
            _ => Self {
                second: 60,
                minute: 3_000,
                hour: 100_000,
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExternalAuthSpec {
    pub upstream_dial: String,
    pub upstream_tls: bool,
    pub insecure_skip_verify: bool,
    pub host_header: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct CustomGatewayRouteSpec {
    pub id: String,
    pub hosts: Vec<String>,
    pub paths: Vec<String>,
    pub upstream_dial: Option<String>,
    pub upstream_tls: bool,
    pub upstream_tls_insecure_skip_verify: bool,
    pub managed_upstream: Option<String>,
    pub static_root: Option<String>,
    pub spa: bool,
    pub protocol: Option<String>,
    pub redirect_to: Option<String>,
    pub redirect_status: Option<u16>,
    pub rewrite_uri: Option<String>,
    pub strip_prefix: Option<String>,
    pub headers: BTreeMap<String, String>,
    pub cors: Option<Vec<String>>,
    pub priority: i32,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeliveryOptimizationSpec {
    pub cache_mode: String,
    pub cache_ttl_seconds: u64,
}

impl Default for DeliveryOptimizationSpec {
    fn default() -> Self {
        Self {
            cache_mode: "public_versioned".to_owned(),
            cache_ttl_seconds: 31_536_000,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TenantProjectSpec {
    pub project_ref: String,
    pub postrust_port: u16,
    pub gotrue_port: u16,
    pub active_data_plane: String,
    pub dataplane_port: Option<u16>,
    pub rust_data_gateway_enabled: Option<bool>,
    pub api_hosts: Vec<String>,
    pub auth_hosts: Vec<String>,
    pub studio_hosts: Vec<String>,
    pub cors_origins_override: Option<Vec<String>>,
    pub rate_limit: Option<RateLimitWindowSpec>,
    #[serde(default)]
    pub custom_path_rate_limits: BTreeMap<String, RateLimitWindowSpec>,
    #[serde(default)]
    pub custom_gateway_routes: Vec<CustomGatewayRouteSpec>,
    pub external_auth: Option<ExternalAuthSpec>,
    #[serde(default)]
    pub delivery_optimization: DeliveryOptimizationSpec,
    #[serde(default)]
    pub allowed_ips: Vec<String>,
    #[serde(default)]
    pub extra_data_dials: Vec<String>,
    #[serde(default)]
    pub streaming_routes: Vec<StreamingRouteSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publishable_key_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_publishable_key_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_publishable_key_expires_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_api_keys_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_auth_mode: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_auth_authority_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendCacheRuleSpec {
    pub path: String,
    pub cache_control: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FrontendSiteSpec {
    pub project_ref: String,
    pub deployment_id: String,
    pub hosts: Vec<String>,
    pub mode: String,
    pub static_root: Option<String>,
    pub proxy_port: Option<u16>,
    pub release_id: Option<String>,
    pub https_redirect: bool,
    pub response_headers: BTreeMap<String, String>,
    pub cache_rules: Vec<FrontendCacheRuleSpec>,
    pub cache_mode: String,
    pub cache_ttl_seconds: u64,
    pub cache_static_assets: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApplicationTargetRouteSpec {
    pub target: String,
    pub hosts: Vec<String>,
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApplicationActivationSpec {
    pub project_ref: String,
    pub application_id: String,
    pub environment_id: String,
    pub release_id: String,
    pub activation_id: String,
    pub targets: Vec<ApplicationTargetRouteSpec>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub target_ports: BTreeMap<String, u16>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub target_extra_dials: BTreeMap<String, Vec<String>>,
}

impl ApplicationActivationSpec {
    pub fn resolve_target_port(&self, target_name: &str) -> Option<u16> {
        self.target_ports
            .get(target_name)
            .copied()
            .or_else(|| {
                self.targets
                    .iter()
                    .find(|t| t.target == target_name)
                    .map(|t| t.port)
            })
            .filter(|&p| p > 0)
    }

    pub fn resolve_target_dials(&self, target_name: &str) -> Vec<String> {
        let mut dials = Vec::new();
        if let Some(port) = self.resolve_target_port(target_name) {
            dials.push(format!("127.0.0.1:{port}"));
        }
        if let Some(extras) = self.target_extra_dials.get(target_name) {
            for extra in extras {
                let trimmed = extra.trim();
                if !trimmed.is_empty() && !dials.iter().any(|d| d == trimmed) {
                    dials.push(trimmed.to_owned());
                }
            }
        }
        dials
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManagedUpstreamTarget {
    EdgeFunctions,
    Application {
        application_id: String,
        environment_id: String,
        target: String,
    },
}

pub fn parse_managed_upstream(raw: &str) -> Result<ManagedUpstreamTarget, String> {
    let trimmed = raw.trim();
    if trimmed == "edge-functions" {
        return Ok(ManagedUpstreamTarget::EdgeFunctions);
    }
    if trimmed
        .starts_with(supacloud_contracts::runtime_contracts::MANAGED_APPLICATION_UPSTREAM_PREFIX)
    {
        let parsed =
            supacloud_contracts::runtime_contracts::ManagedApplicationUpstreamRef::parse(trimmed)
                .map_err(|_| {
                    "Custom route managed_upstream application target must match application:<application_id>:<environment_id>:<target>"
                        .to_owned()
                })?;
        return Ok(ManagedUpstreamTarget::Application {
            application_id: parsed.application_id,
            environment_id: parsed.environment_id,
            target: parsed.target,
        });
    }
    Err(
        "Custom route managed_upstream must be edge-functions or application:<application_id>:<environment_id>:<target>"
            .to_owned(),
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ManualCertificateSpec {
    pub id: String,
    pub project_ref: String,
    pub domains: Vec<String>,
    pub cert_pem: String,
    pub key_pem: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct GatewayWorldState {
    pub env: GatewayEnvironmentSpec,
    pub projects: Vec<TenantProjectSpec>,
    pub frontends: Vec<FrontendSiteSpec>,
    pub applications: Vec<ApplicationActivationSpec>,
    pub certificates: Vec<ManualCertificateSpec>,
    pub global_custom_routes: Vec<CustomGatewayRouteSpec>,
}

pub fn normalize_host(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(&trimmed);
    let host_port = without_scheme.split('/').next().unwrap_or("");
    if host_port.starts_with('[') {
        if let Some(end) = host_port.find(']') {
            return host_port[..=end].to_owned();
        }
        return String::new();
    }
    host_port.split(':').next().unwrap_or("").trim().to_owned()
}

pub fn is_valid_gateway_domain(domain: &str) -> bool {
    let normalized = normalize_host(domain);
    if normalized.is_empty() || normalized.len() > 253 {
        return false;
    }
    if normalized.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    let check = normalized.strip_prefix("*.").unwrap_or(&normalized);
    if !check.contains('.') {
        return false;
    }
    check.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

pub fn is_valid_application_host(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed != raw
        || trimmed.len() > 253
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.chars().any(|c| c.is_ascii_uppercase())
    {
        return false;
    }
    if trimmed.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    let labels: Vec<&str> = trimmed.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    if labels
        .last()
        .is_some_and(|tld| tld.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

pub fn is_tls_blocked_domain(domain: &str, blocked: &[String]) -> bool {
    let normalized = normalize_host(domain);
    if normalized.is_empty() || !is_valid_gateway_domain(&normalized) {
        return true;
    }
    for builtin in [
        "localhost",
        "local",
        "internal",
        "test",
        "invalid",
        "nip.io",
        "sslip.io",
    ] {
        if normalized == builtin || normalized.ends_with(&format!(".{builtin}")) {
            return true;
        }
    }
    for item in blocked {
        let b = normalize_host(item);
        if b.is_empty() {
            continue;
        }
        let suffix = b.strip_prefix("*.").unwrap_or(&b);
        if !suffix.is_empty()
            && (normalized == suffix || normalized.ends_with(&format!(".{suffix}")))
        {
            return true;
        }
    }
    false
}

pub fn sanitize_pingap_key(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    let mut prev_underscore = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            if ch == '_' {
                if !prev_underscore && !cleaned.is_empty() {
                    cleaned.push('_');
                    prev_underscore = true;
                }
            } else {
                cleaned.push(ch);
                prev_underscore = false;
            }
        } else if !prev_underscore && !cleaned.is_empty() {
            cleaned.push('_');
            prev_underscore = true;
        }
    }
    let cleaned = cleaned.trim_matches('_');
    if cleaned.is_empty() {
        return "item".to_owned();
    }
    if cleaned.len() <= 72 {
        return cleaned.to_owned();
    }
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    let hex_digest = hex::encode(hasher.finalize());
    format!("{}_{}", &cleaned[..52], &hex_digest[..12])
}

pub fn build_tenant_cors_origins(
    base_domain: &str,
    host_ip: &str,
    extra_hosts: &[String],
) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut ordered = Vec::new();
    let mut push = |origin: String| {
        if !origin.is_empty() && seen.insert(origin.clone()) {
            ordered.push(origin);
        }
    };

    for pat in DEFAULT_LOCAL_CORS_ORIGINS {
        push((*pat).to_owned());
    }

    let base = normalize_host(base_domain);
    if !base.is_empty() {
        push(format!("https://{base}"));
        push(format!("http://{base}"));
        let escaped = regex::escape(&base);
        push(format!("~^https?://([a-z0-9-]+\\.)+{escaped}(:[0-9]+)?$"));
    }

    let ip = host_ip.trim();
    if !ip.is_empty() {
        push(format!("http://{ip}"));
        push(format!("https://{ip}"));
    }

    for raw_host in extra_hosts {
        let host = normalize_host(raw_host);
        if host.is_empty() || host.starts_with("*.") {
            continue;
        }
        push(format!("https://{host}"));
        push(format!("http://{host}"));
    }
    ordered
}
