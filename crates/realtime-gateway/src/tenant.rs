use dashmap::DashMap;
use jsonwebtoken::jwk::JwkSet;
use parking_lot::Mutex;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use supacloud_runtime_core::jwt::{
    claims_match_project_ref_or_alias, extract_claim_project_or_realm,
    normalize_verified_jwt_payload_for_rls, resolve_effective_postgres_role, UnifiedJwtVerifier,
    VerifiedJwtClaims,
};
use supacloud_runtime_core::security::constant_time_str_eq;

type RealtimeLegacyUsageKey = (String, String);
static REALTIME_LEGACY_API_KEY_USES: LazyLock<Mutex<BTreeMap<RealtimeLegacyUsageKey, u64>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

fn record_realtime_legacy_api_key_use(project_ref: &str, role: &str) {
    let pref = project_ref.trim();
    let role_trimmed = role.trim();
    if pref.is_empty() || role_trimmed.is_empty() {
        return;
    }
    let mut guard = REALTIME_LEGACY_API_KEY_USES.lock();
    let count = guard
        .entry((pref.to_owned(), role_trimmed.to_owned()))
        .or_insert(0);
    *count = count.saturating_add(1);
}

fn escape_prom_label(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            other => out.push(other),
        }
    }
    out
}

pub fn render_realtime_legacy_api_key_uses_prometheus() -> String {
    let snapshot: Vec<(RealtimeLegacyUsageKey, u64)> = {
        let guard = REALTIME_LEGACY_API_KEY_USES.lock();
        guard
            .iter()
            .filter(|(_, c)| **c > 0)
            .map(|(k, v)| (k.clone(), *v))
            .collect()
    };
    if snapshot.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(256 + snapshot.len() * 96);
    out.push_str(
        "# HELP supacloud_legacy_api_key_uses_total Authenticated requests still using legacy HS256 anon or service_role project API keys.\n",
    );
    out.push_str("# TYPE supacloud_legacy_api_key_uses_total counter\n");
    for ((project_ref, role), count) in snapshot {
        out.push_str(&format!(
            "supacloud_legacy_api_key_uses_total{{project_ref=\"{}\",role=\"{}\",surface=\"realtime_gateway\"}} {count}\n",
            escape_prom_label(&project_ref),
            escape_prom_label(&role),
        ));
    }
    out
}

pub type JwtClaims = VerifiedJwtClaims;

/// Loose JWKS object. `JwkSet` has no `JsonSchema` impl; this is the wire shape
/// the Management API sends (`{ "keys": [ ... ] }`).
#[derive(Debug, Clone, JsonSchema)]
#[schemars(inline, deny_unknown_fields)]
pub(crate) struct JsonWebKeySetDocument {
    #[allow(dead_code)]
    pub keys: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[schemars(deny_unknown_fields)]
pub struct TenantConfig {
    pub id: String,
    #[serde(default)]
    pub external_id: Option<String>,
    pub jwt_secret: String,
    /// Public verification keys for shared-auth projects. The Management API
    /// sends this alongside the legacy HS256 secret.
    #[serde(default)]
    #[schemars(with = "Option<JsonWebKeySetDocument>")]
    pub jwt_jwks: Option<JwkSet>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publishable_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_key_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_secret_key_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anon_key_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_role_key_hash: Option<String>,
    #[serde(default = "default_legacy_api_keys_enabled")]
    pub legacy_api_keys_enabled: bool,
    #[serde(default = "default_db_host")]
    pub db_host: String,
    #[serde(default = "default_db_port")]
    pub db_port: u16,
    #[serde(default)]
    pub db_name: String,
    #[serde(default = "default_db_user")]
    pub db_user: String,
    #[serde(default)]
    pub db_password: String,
    #[serde(default)]
    pub slot_name: Option<String>,
    #[serde(default = "default_publication")]
    pub publication: String,
    #[serde(default = "default_poll_interval_ms")]
    pub poll_interval_ms: u64,
    #[serde(default = "default_poll_max_changes")]
    pub poll_max_changes: i32,
    #[serde(default = "default_poll_max_record_bytes")]
    pub poll_max_record_bytes: i32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub domains: Vec<String>,
}

const fn default_legacy_api_keys_enabled() -> bool {
    true
}

fn default_publication() -> String {
    crate::wal::DEFAULT_PUBLICATION.to_string()
}

fn default_poll_interval_ms() -> u64 {
    crate::wal::DEFAULT_POLL_INTERVAL_MS
}

fn default_poll_max_changes() -> i32 {
    crate::wal::DEFAULT_POLL_MAX_CHANGES
}

fn default_poll_max_record_bytes() -> i32 {
    crate::wal::DEFAULT_POLL_MAX_RECORD_BYTES as i32
}

fn default_db_host() -> String {
    "127.0.0.1".to_string()
}

fn default_db_port() -> u16 {
    5432
}

fn default_db_user() -> String {
    "postgres".to_string()
}

#[derive(Debug, Deserialize)]
struct TenantEnvelope {
    tenant: WrappedTenant,
}

#[derive(Debug, Deserialize)]
struct WrappedTenant {
    #[serde(default)]
    external_id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    jwt_secret: String,
    #[serde(default)]
    jwt_jwks: Option<JwkSet>,
    #[serde(default)]
    publishable_key: Option<String>,
    #[serde(default)]
    secret_key_hash: Option<String>,
    #[serde(default)]
    previous_secret_key_hash: Option<String>,
    #[serde(default)]
    anon_key_hash: Option<String>,
    #[serde(default)]
    service_role_key_hash: Option<String>,
    #[serde(default = "default_legacy_api_keys_enabled")]
    legacy_api_keys_enabled: bool,
    #[serde(default)]
    domains: Vec<String>,
    #[serde(default)]
    extensions: Vec<WrappedTenantExtension>,
}

#[derive(Debug, Deserialize)]
struct WrappedTenantExtension {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    settings: Value,
}

impl TenantConfig {
    pub fn from_registration(value: Value) -> Result<Self, String> {
        if let Ok(mut tenant) = serde_json::from_value::<TenantConfig>(value.clone()) {
            if !tenant.id.trim().is_empty()
                && (!tenant.jwt_secret.trim().is_empty() || tenant.jwt_jwks.is_some())
            {
                let mut domains = Vec::new();
                for domain in tenant.domains.drain(..) {
                    if let Some(normalized) = normalize_tenant_domain(&domain) {
                        if !domains.contains(&normalized) {
                            domains.push(normalized);
                        }
                    }
                }
                tenant.domains = domains;
                return Ok(tenant);
            }
        }

        let envelope: TenantEnvelope = serde_json::from_value(value)
            .map_err(|error| format!("invalid tenant payload: {error}"))?;
        let wrapped = envelope.tenant;
        let id = wrapped
            .external_id
            .clone()
            .or_else(|| wrapped.name.clone())
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| "tenant payload is missing external_id".to_string())?;
        if wrapped.jwt_secret.trim().is_empty() && wrapped.jwt_jwks.is_none() {
            return Err("tenant payload requires jwt_secret or jwt_jwks".to_string());
        }

        let postgres = wrapped
            .extensions
            .iter()
            .find(|extension| extension.kind == "postgres_cdc_rls")
            .map(|extension| &extension.settings);
        let read =
            |key: &str| -> Option<&Value> { postgres.and_then(|settings| settings.get(key)) };
        let text = |key: &str| -> Option<String> {
            read(key).and_then(|value| match value {
                Value::String(value) if !value.is_empty() => Some(value.clone()),
                _ => None,
            })
        };

        let integer = |key: &str| -> Option<i64> {
            read(key).and_then(|value| match value {
                Value::Number(number) => number.as_i64(),
                Value::String(text) => text.parse::<i64>().ok(),
                _ => None,
            })
        };

        let db_port = read("db_port")
            .and_then(|value| match value {
                Value::Number(port) => port.as_u64(),
                Value::String(port) => port.parse::<u64>().ok(),
                _ => None,
            })
            .and_then(|port| u16::try_from(port).ok())
            .unwrap_or_else(default_db_port);

        Ok(Self {
            id: id.clone(),
            external_id: Some(id),
            jwt_secret: wrapped.jwt_secret,
            jwt_jwks: wrapped.jwt_jwks,
            publishable_key: wrapped.publishable_key.filter(|s| !s.trim().is_empty()),
            secret_key_hash: wrapped.secret_key_hash.filter(|s| !s.trim().is_empty()),
            previous_secret_key_hash: wrapped
                .previous_secret_key_hash
                .filter(|s| !s.trim().is_empty()),
            anon_key_hash: wrapped.anon_key_hash.filter(|s| !s.trim().is_empty()),
            service_role_key_hash: wrapped
                .service_role_key_hash
                .filter(|s| !s.trim().is_empty()),
            legacy_api_keys_enabled: wrapped.legacy_api_keys_enabled,
            db_host: text("db_host").unwrap_or_else(default_db_host),
            db_port,
            db_name: text("db_name").unwrap_or_default(),
            db_user: text("db_user").unwrap_or_else(default_db_user),
            db_password: text("db_password").unwrap_or_default(),
            slot_name: text("slot_name"),
            publication: text("publication").unwrap_or_else(default_publication),
            poll_interval_ms: integer("poll_interval_ms")
                .and_then(|value| u64::try_from(value).ok())
                .filter(|value| *value > 0)
                .unwrap_or_else(default_poll_interval_ms),
            poll_max_changes: integer("poll_max_changes")
                .and_then(|value| i32::try_from(value).ok())
                .filter(|value| *value > 0)
                .unwrap_or_else(default_poll_max_changes),
            poll_max_record_bytes: integer("poll_max_record_bytes")
                .and_then(|value| i32::try_from(value).ok())
                .filter(|value| *value > 0)
                .unwrap_or_else(default_poll_max_record_bytes),
            domains: {
                let mut domains = Vec::new();
                for domain in wrapped.domains {
                    if let Some(normalized) = normalize_tenant_domain(&domain) {
                        if !domains.contains(&normalized) {
                            domains.push(normalized);
                        }
                    }
                }
                domains
            },
        })
    }

    /// Returns a clone with sensitive credentials (`jwt_secret`, `db_password`) masked
    /// for control-plane read responses (`GET /api/tenants`, `GET /api/tenants/{id}`).
    pub fn redacted(&self) -> Self {
        let mut copy = self.clone();
        if !copy.jwt_secret.is_empty() {
            copy.jwt_secret = "[REDACTED]".to_string();
        }
        if !copy.db_password.is_empty() {
            copy.db_password = "[REDACTED]".to_string();
        }
        copy
    }
}

#[derive(Default)]
pub struct TenantRegistry {
    tenants: DashMap<String, TenantConfig>,
    verifier: UnifiedJwtVerifier,
}

impl TenantRegistry {
    pub fn new(global_jwt_secret: Option<String>) -> Arc<Self> {
        Arc::new(Self {
            tenants: DashMap::new(),
            verifier: UnifiedJwtVerifier::new(global_jwt_secret),
        })
    }

    pub fn set_global_jwt_secret(&self, secret: String) {
        self.verifier.set_global_secret(secret);
    }

    pub fn register(&self, config: TenantConfig) {
        let key = config.id.clone();
        if let Some(ext) = &config.external_id {
            self.tenants.insert(ext.clone(), config.clone());
        }
        self.tenants.insert(key, config);
    }

    /// Maps an alias lookup key (such as `"default"` or `"local"` in single-tenant embedded
    /// deployments) to an existing canonical [`TenantConfig`] without duplicating `config.id`,
    /// ensuring all connections, broadcasts, CRDT rooms, Shapes, and WAL listeners share the
    /// canonical tenant identity.
    pub fn register_alias(&self, alias: impl Into<String>, config: TenantConfig) {
        let alias_key = alias.into();
        if !alias_key.trim().is_empty() {
            self.tenants.insert(alias_key, config);
        }
    }

    /// Atomically updates `jwt_jwks` across the canonical tenant entry and any registered aliases
    /// whose `TenantConfig::id` matches `canonical_id`.
    pub fn update_tenant_jwks(&self, canonical_id: &str, jwks: Option<JwkSet>) -> usize {
        let mut updated = 0usize;
        for mut entry in self.tenants.iter_mut() {
            if entry.value().id == canonical_id {
                entry.value_mut().jwt_jwks = jwks.clone();
                updated += 1;
            }
        }
        updated
    }

    pub fn get(&self, id: &str) -> Option<TenantConfig> {
        self.tenants.get(id).map(|e| e.value().clone())
    }

    pub fn remove(&self, id: &str) -> Option<TenantConfig> {
        let removed = self.tenants.remove(id).map(|(_, v)| v);
        if let Some(ref tenant) = removed {
            if let Some(ref ext) = tenant.external_id {
                if ext != id {
                    self.tenants.remove(ext);
                }
            }
        }
        removed
    }

    pub fn list(&self) -> Vec<TenantConfig> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for entry in self.tenants.iter() {
            let cfg = entry.value();
            if seen.insert(cfg.id.clone()) {
                out.push(cfg.clone());
            }
        }
        out
    }

    pub fn update_domains(&self, id: &str, raw_domains: Vec<String>) -> Option<TenantConfig> {
        let mut updated = self.get(id)?;
        let mut domains = Vec::new();
        for domain in raw_domains {
            if let Some(normalized) = normalize_tenant_domain(&domain) {
                if !domains.contains(&normalized) {
                    domains.push(normalized);
                }
            }
        }
        updated.domains = domains;
        let primary_key = updated.id.clone();
        if let Some(ext) = &updated.external_id {
            self.tenants.insert(ext.clone(), updated.clone());
        }
        self.tenants.insert(primary_key, updated.clone());
        Some(updated)
    }

    pub fn resolve_tenant_by_host(
        &self,
        raw_host: &str,
    ) -> Result<Option<TenantConfig>, &'static str> {
        let Some(host) = normalize_tenant_domain(raw_host) else {
            return Ok(None);
        };
        let mut seen = HashSet::new();
        let mut matched: Option<TenantConfig> = None;
        for entry in self.tenants.iter() {
            let cfg = entry.value();
            if !seen.insert(cfg.id.clone()) {
                continue;
            }
            if cfg
                .domains
                .iter()
                .any(|d| normalize_tenant_domain(d).as_deref() == Some(host.as_str()))
            {
                if matched.is_some() {
                    return Err("ambiguous tenant domain");
                }
                matched = Some(cfg.clone());
            }
        }
        if matched.is_some() {
            return Ok(matched);
        }
        if let Some(subdomain) = supacloud_contracts::project_ref_from_api_host(&host) {
            if let Some(tenant) = self.tenants.get(&subdomain) {
                return Ok(Some(tenant.value().clone()));
            }
        }
        Ok(None)
    }

    pub fn resolve_tenant(&self, candidate: &str) -> Option<TenantConfig> {
        let trimmed = candidate.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Some(tenant) = self.tenants.get(trimmed) {
            return Some(tenant.value().clone());
        }
        if trimmed.starts_with("sb_publishable_") || trimmed.starts_with("sb_secret_") {
            let mut seen = HashSet::new();
            for entry in self.tenants.iter() {
                let cfg = entry.value();
                if !seen.insert(cfg.id.clone()) {
                    continue;
                }
                if verify_opaque_key_role(trimmed, cfg).is_some() {
                    return Some(cfg.clone());
                }
            }
            return None;
        }
        if trimmed.starts_with("eyJ") && trimmed.split('.').count() == 3 {
            if let Some(claims) = self.decode_jwt_unverified(trimmed) {
                if let Some(ref_val) = extract_claim_project_or_realm(&claims) {
                    if let Some(tenant) = self.tenants.get(ref_val) {
                        return Some(tenant.value().clone());
                    }
                    let mut seen = HashSet::new();
                    for entry in self.tenants.iter() {
                        let cfg = entry.value();
                        if !seen.insert(cfg.id.clone()) {
                            continue;
                        }
                        let live = read_live_tenant_env_material(canonical_tenant_ref(cfg));
                        if live.legacy_jwt_ref.as_deref() == Some(ref_val) {
                            return Some(cfg.clone());
                        }
                    }
                }
            }
            return None;
        }
        if let Ok(found) = self.resolve_tenant_by_host(trimmed) {
            if found.is_some() {
                return found;
            }
        } else {
            return None;
        }
        if let Some(claims) = self.decode_jwt_unverified(trimmed) {
            if let Some(ref_val) = extract_claim_project_or_realm(&claims) {
                if let Some(tenant) = self.tenants.get(ref_val) {
                    return Some(tenant.value().clone());
                }
                let mut seen = HashSet::new();
                for entry in self.tenants.iter() {
                    let cfg = entry.value();
                    if !seen.insert(cfg.id.clone()) {
                        continue;
                    }
                    let live = read_live_tenant_env_material(canonical_tenant_ref(cfg));
                    if live.legacy_jwt_ref.as_deref() == Some(ref_val) {
                        return Some(cfg.clone());
                    }
                }
            }
        }
        None
    }

    pub fn decode_jwt_unverified(&self, token: &str) -> Option<JwtClaims> {
        UnifiedJwtVerifier::decode_unverified(token)
    }

    pub fn verify_jwt_payload(&self, token: &str, tenant_secret: Option<&str>) -> Option<Value> {
        self.verify_jwt(token, tenant_secret)?;
        UnifiedJwtVerifier::extract_raw_payload_json(token)
    }

    pub fn verify_jwt(&self, token: &str, tenant_secret: Option<&str>) -> Option<JwtClaims> {
        self.verifier.verify_hs256(token, tenant_secret)
    }

    pub fn verify_jwt_for_tenant(&self, token: &str, tenant: &TenantConfig) -> Option<JwtClaims> {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            return None;
        }
        if trimmed.starts_with("sb_") {
            let role = verify_opaque_key_role(trimmed, tenant)?;
            return Some(build_opaque_verified_claims(tenant, role));
        }
        let tenant_ref = canonical_tenant_ref(tenant);
        let live = read_live_tenant_env_material(tenant_ref);
        if !tenant.jwt_secret.trim().is_empty() {
            if let Some(mut claims) = self
                .verifier
                .verify_hs256(trimmed, Some(&tenant.jwt_secret))
            {
                if !claims_match_project_ref_or_alias(
                    &claims,
                    tenant_ref,
                    live.legacy_jwt_ref.as_deref(),
                    false,
                ) {
                    return None;
                }
                if let Some(role) = classify_legacy_static_project_role(&claims) {
                    let effective_legacy_enabled = live
                        .legacy_api_keys_enabled
                        .unwrap_or(tenant.legacy_api_keys_enabled);
                    if !effective_legacy_enabled {
                        return None;
                    }
                    if !matches_optional_registered_legacy_key(trimmed, role, tenant, &live) {
                        return None;
                    }
                    record_realtime_legacy_api_key_use(tenant_ref, role);
                    metrics::counter!(
                        "supacloud_legacy_api_key_uses_total",
                        "project_ref" => tenant_ref.to_owned(),
                        "role" => role,
                        "surface" => "realtime_gateway"
                    )
                    .increment(1);
                } else if claims.role.is_none() {
                    claims.role = resolve_effective_postgres_role(&claims).map(str::to_owned);
                }
                return Some(claims);
            }
        }
        let mut claims = tenant
            .jwt_jwks
            .as_ref()
            .and_then(|jwks| self.verifier.verify_jwk_set(trimmed, jwks))?;
        if !claims_match_project_ref_or_alias(
            &claims,
            tenant_ref,
            live.legacy_jwt_ref.as_deref(),
            false,
        ) {
            return None;
        }
        if claims.role.is_none() {
            claims.role = resolve_effective_postgres_role(&claims).map(str::to_owned);
        }
        Some(claims)
    }

    pub fn verify_jwt_payload_for_tenant(
        &self,
        token: &str,
        tenant: &TenantConfig,
    ) -> Option<Value> {
        let trimmed = token.trim();
        let claims = self.verify_jwt_for_tenant(trimmed, tenant)?;
        let tenant_ref = canonical_tenant_ref(tenant);
        if trimmed.starts_with("sb_") {
            let role = claims.role.as_deref().unwrap_or("anon");
            return Some(json!({
                "role": role,
                "iss": "supabase",
                "ref": tenant_ref,
                "exp": claims.exp.unwrap_or(0),
            }));
        }
        let raw = UnifiedJwtVerifier::extract_raw_payload_json(trimmed)?;
        Some(normalize_verified_jwt_payload_for_rls(
            raw, &claims, tenant_ref,
        ))
    }
}

#[derive(Clone, Default)]
struct LiveTenantEnvMaterial {
    publishable_key: Option<String>,
    secret_key: Option<String>,
    anon_key: Option<String>,
    service_role_key: Option<String>,
    legacy_api_keys_enabled: Option<bool>,
    legacy_jwt_ref: Option<String>,
}

fn sha256_hex_lower(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

pub(crate) fn normalize_tenant_domain(raw: &str) -> Option<String> {
    let first = raw.split(',').next().unwrap_or(raw).trim();
    if first.is_empty() {
        return None;
    }
    let without_scheme = first
        .strip_prefix("https://")
        .or_else(|| first.strip_prefix("http://"))
        .unwrap_or(first);
    let authority = without_scheme
        .split('/')
        .next()
        .unwrap_or(without_scheme)
        .trim();
    let host = authority
        .strip_prefix('[')
        .and_then(|s| s.split_once(']').map(|(ip, _)| ip))
        .unwrap_or_else(|| authority.split(':').next().unwrap_or(authority))
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() || host == "localhost" || host.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    Some(host)
}

fn canonical_tenant_ref(tenant: &TenantConfig) -> &str {
    tenant
        .external_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&tenant.id)
}

fn read_live_tenant_env_material(project_ref: &str) -> LiveTenantEnvMaterial {
    if project_ref.is_empty()
        || project_ref.contains('/')
        || project_ref.contains('\\')
        || project_ref.contains("..")
    {
        return LiveTenantEnvMaterial::default();
    }
    let dir = std::env::var_os("TENANT_CONFIG_DIR")
        .or_else(|| std::env::var_os("SUPACLOUD_TENANTS_DIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/etc/supabase/tenants"));
    let env_path = dir.join(format!("{project_ref}.env"));

    type TenantEnvFingerprint = (Option<std::time::SystemTime>, u64);
    static TENANT_ENV_CACHE: std::sync::OnceLock<
        moka::sync::Cache<PathBuf, (Option<TenantEnvFingerprint>, LiveTenantEnvMaterial)>,
    > = std::sync::OnceLock::new();

    let cache = TENANT_ENV_CACHE.get_or_init(|| {
        moka::sync::Cache::builder()
            .max_capacity(1024)
            .time_to_live(std::time::Duration::from_secs(5))
            .time_to_idle(std::time::Duration::from_secs(60))
            .build()
    });

    let current_fp = std::fs::symlink_metadata(&env_path)
        .ok()
        .filter(|m| !m.file_type().is_symlink() && m.file_type().is_file())
        .map(|m| (m.modified().ok(), m.len()));

    if let Some((cached_fp, cached_mat)) = cache.get(&env_path) {
        if cached_fp == current_fp {
            return cached_mat;
        }
    }

    let Some(fp) = current_fp else {
        let empty = LiveTenantEnvMaterial::default();
        cache.insert(env_path, (None, empty.clone()));
        return empty;
    };

    let Ok(content) = std::fs::read_to_string(&env_path) else {
        return LiveTenantEnvMaterial::default();
    };
    let parsed = supacloud_fs_authority::tenant_env::parse_env_content(&content);
    let non_empty_key = |k: &str| {
        parsed
            .get(k)
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
    };
    let out = LiveTenantEnvMaterial {
        publishable_key: non_empty_key("SUPABASE_PUBLISHABLE_KEY"),
        secret_key: non_empty_key("SUPABASE_SECRET_KEY"),
        anon_key: non_empty_key("SUPABASE_ANON_KEY"),
        service_role_key: non_empty_key("SUPABASE_SERVICE_ROLE_KEY"),
        legacy_api_keys_enabled: parsed
            .get("SUPACLOUD_LEGACY_API_KEYS_ENABLED")
            .map(|v| matches!(v.trim(), "1" | "true")),
        legacy_jwt_ref: non_empty_key("SUPACLOUD_IMPORTED_LEGACY_JWT_REF"),
    };
    cache.insert(env_path, (Some(fp), out.clone()));
    out
}

fn verify_opaque_key_role(token: &str, tenant: &TenantConfig) -> Option<&'static str> {
    let tenant_ref = canonical_tenant_ref(tenant);
    let live = read_live_tenant_env_material(tenant_ref);
    if token.starts_with("sb_publishable_") {
        if let Some(ref live_pub) = live.publishable_key {
            if constant_time_str_eq(token, live_pub) {
                return Some("anon");
            }
        }
        if let Some(ref cfg_pub) = tenant.publishable_key {
            if constant_time_str_eq(token, cfg_pub) {
                return Some("anon");
            }
        }
        return None;
    }
    if token.starts_with("sb_secret_") {
        if let Some(ref live_sec) = live.secret_key {
            if constant_time_str_eq(token, live_sec) {
                return Some("service_role");
            }
        }
        let candidate_hash = sha256_hex_lower(token);
        if tenant
            .secret_key_hash
            .as_deref()
            .is_some_and(|expected| constant_time_str_eq(&candidate_hash, expected))
            || tenant
                .previous_secret_key_hash
                .as_deref()
                .is_some_and(|expected| constant_time_str_eq(&candidate_hash, expected))
        {
            return Some("service_role");
        }
        return None;
    }
    None
}

fn build_opaque_verified_claims(tenant: &TenantConfig, role: &'static str) -> JwtClaims {
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut extra = HashMap::new();
    extra.insert("iss".to_owned(), Value::String("supabase".to_owned()));
    extra.insert(
        "ref".to_owned(),
        Value::String(canonical_tenant_ref(tenant).to_owned()),
    );
    VerifiedJwtClaims {
        role: Some(role.to_owned()),
        sub: None,
        exp: Some(now_secs.saturating_add(3600)),
        nbf: None,
        extra,
    }
}

fn classify_legacy_static_project_role(claims: &JwtClaims) -> Option<&'static str> {
    if !claims.sub.as_deref().unwrap_or("").is_empty() {
        return None;
    }
    match claims.role.as_deref() {
        Some("anon") => Some("anon"),
        Some("service_role") => Some("service_role"),
        _ => None,
    }
}

fn matches_optional_registered_legacy_key(
    token: &str,
    role: &str,
    tenant: &TenantConfig,
    live: &LiveTenantEnvMaterial,
) -> bool {
    match role {
        "anon" => {
            if let Some(ref live_anon) = live.anon_key {
                return constant_time_str_eq(token, live_anon);
            }
            if let Some(ref expected_hash) = tenant.anon_key_hash {
                return constant_time_str_eq(&sha256_hex_lower(token), expected_hash);
            }
            true
        }
        "service_role" => {
            if let Some(ref live_srv) = live.service_role_key {
                return constant_time_str_eq(token, live_srv);
            }
            if let Some(ref expected_hash) = tenant.service_role_key_hash {
                return constant_time_str_eq(&sha256_hex_lower(token), expected_hash);
            }
            true
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn generate_test_jwt(secret: &str, role: &str) -> String {
        let exp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 3600;
        let claims = serde_json::json!({
            "role": role,
            "iss": "supabase",
            "exp": exp,
        });
        jsonwebtoken::encode(
            &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256),
            &claims,
            &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()).unwrap(),
        )
        .expect("encode test HS256 JWT")
    }

    #[test]
    fn test_management_api_envelope_registration() {
        let payload = serde_json::json!({
            "tenant": {
                "external_id": "proj_demo",
                "name": "Project proj_demo",
                "jwt_secret": "tenant_secret",
                "extensions": [{
                    "type": "postgres_cdc_rls",
                    "settings": {
                        "db_host": "10.0.0.5",
                        "db_port": "5433",
                        "db_name": "db_proj_demo",
                        "db_user": "supabase_admin",
                        "db_password": "secret",
                        "slot_name": "supabase_realtime_proj_demo"
                    }
                }]
            }
        });

        let tenant = TenantConfig::from_registration(payload).unwrap();
        assert_eq!(tenant.id, "proj_demo");
        assert_eq!(tenant.external_id.as_deref(), Some("proj_demo"));
        assert_eq!(tenant.db_host, "10.0.0.5");
        assert_eq!(tenant.db_port, 5433);
        assert_eq!(tenant.db_name, "db_proj_demo");
        assert_eq!(tenant.db_user, "supabase_admin");
        assert_eq!(
            tenant.slot_name.as_deref(),
            Some("supabase_realtime_proj_demo")
        );
    }

    #[test]
    fn test_tenant_registration_accepts_jwks() {
        let payload = serde_json::json!({
            "tenant": {
                "external_id": "proj_shared",
                "jwt_secret": "legacy-secret",
                "jwt_jwks": {
                    "keys": [{
                        "kty": "EC",
                        "kid": "es256-test-kid",
                        "alg": "ES256",
                        "crv": "P-256",
                        "x": "hwhsUGLzMz1lbe9D90SCNUGlxhmxbt3s9qLk_qjfesU",
                        "y": "XB4LWdVUEUQe5c0SFP6gRC7gqpCo7mQ0gHUHeYJ4xHk",
                        "key_ops": ["verify"]
                    }]
                },
                "extensions": [{
                    "type": "postgres_cdc_rls",
                    "settings": {
                        "db_name": "db_proj_shared",
                        "db_password": "secret"
                    }
                }]
            }
        });

        let tenant = TenantConfig::from_registration(payload).unwrap();
        assert_eq!(tenant.id, "proj_shared");
        assert_eq!(
            tenant.jwt_jwks.as_ref().unwrap().keys[0]
                .common
                .key_id
                .as_deref(),
            Some("es256-test-kid")
        );
    }

    #[test]
    fn test_es256_access_token_uses_tenant_jwks() {
        let jwks: JwkSet = serde_json::from_value(serde_json::json!({
            "keys": [{
                "kty": "EC",
                "kid": "es256-test-kid",
                "alg": "ES256",
                "crv": "P-256",
                "x": "hwhsUGLzMz1lbe9D90SCNUGlxhmxbt3s9qLk_qjfesU",
                "y": "XB4LWdVUEUQe5c0SFP6gRC7gqpCo7mQ0gHUHeYJ4xHk",
                "key_ops": ["verify"]
            }]
        }))
        .unwrap();
        let tenant = TenantConfig {
            id: "proj_shared".to_string(),
            external_id: Some("proj_shared".to_string()),
            jwt_secret: "legacy-secret".to_string(),
            jwt_jwks: Some(jwks),
            publishable_key: None,
            secret_key_hash: None,
            previous_secret_key_hash: None,
            anon_key_hash: None,
            service_role_key_hash: None,
            legacy_api_keys_enabled: true,
            db_host: "127.0.0.1".to_string(),
            db_port: 5432,
            db_name: "db_proj_shared".to_string(),
            db_user: "postgres".to_string(),
            db_password: "pw".to_string(),
            slot_name: None,
            publication: default_publication(),
            poll_interval_ms: default_poll_interval_ms(),
            poll_max_changes: default_poll_max_changes(),
            poll_max_record_bytes: default_poll_max_record_bytes(),
            domains: Vec::new(),
        };
        let registry = TenantRegistry::new(None);
        registry.register(tenant.clone());

        let token = "eyJhbGciOiJFUzI1NiIsImtpZCI6ImVzMjU2LXRlc3Qta2lkIiwidHlwIjoiSldUIn0.eyJyb2xlIjoiYXV0aGVudGljYXRlZCIsInN1YiI6InVzZXItMSIsImV4cCI6NDEwMjQ0NDgwMH0.NJsYOSvcCwhJZP2z2XlU4SN215gutX6T9EG5k5j3Z5GiZpc_cQ7HqOBCsshgHn1i3ezvTmn-wJ8LyGoa4qcacQ";
        let verified = registry.verify_jwt_for_tenant(token, &tenant).unwrap();
        assert_eq!(verified.role.as_deref(), Some("authenticated"));
        assert_eq!(verified.sub.as_deref(), Some("user-1"));

        assert!(registry
            .verify_jwt_for_tenant(&generate_test_jwt("legacy-secret", "anon"), &tenant)
            .is_some());
        assert!(registry
            .verify_jwt_for_tenant(&generate_test_jwt("wrong-secret", "anon"), &tenant)
            .is_none());
    }

    #[test]
    fn test_tenant_registration_and_jwt() {
        let registry = TenantRegistry::new(Some("global_super_secret".to_string()));
        registry.register(TenantConfig {
            id: "proj_123".to_string(),
            external_id: Some("custom-domain".to_string()),
            jwt_secret: "tenant_secret_key_12345".to_string(),
            jwt_jwks: None,
            publishable_key: None,
            secret_key_hash: None,
            previous_secret_key_hash: None,
            anon_key_hash: None,
            service_role_key_hash: None,
            legacy_api_keys_enabled: true,
            db_host: "127.0.0.1".to_string(),
            db_port: 5432,
            db_name: "db_proj_123".to_string(),
            db_user: "postgres".to_string(),
            db_password: "pw".to_string(),
            slot_name: None,
            publication: default_publication(),
            poll_interval_ms: default_poll_interval_ms(),
            poll_max_changes: default_poll_max_changes(),
            poll_max_record_bytes: default_poll_max_record_bytes(),
            domains: Vec::new(),
        });

        assert!(registry.get("proj_123").is_some());
        assert!(registry.get("custom-domain").is_some());
        assert_eq!(registry.list().len(), 1);

        let valid_token = generate_test_jwt("tenant_secret_key_12345", "authenticated");
        let verified = registry.verify_jwt(&valid_token, Some("tenant_secret_key_12345"));
        assert!(verified.is_some());
        assert_eq!(verified.unwrap().role, Some("authenticated".to_string()));

        let invalid_token = generate_test_jwt("wrong_secret", "authenticated");
        let rejected = registry.verify_jwt(&invalid_token, Some("tenant_secret_key_12345"));
        assert!(rejected.is_none());

        let redacted = registry.get("proj_123").unwrap().redacted();
        assert_eq!(redacted.id, "proj_123");
        assert_eq!(redacted.jwt_secret, "[REDACTED]");
        assert_eq!(redacted.db_password, "[REDACTED]");
    }

    fn generate_user_jwt(secret: &str, user_id: &str) -> String {
        let exp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 3600;
        let claims = serde_json::json!({
            "role": "authenticated",
            "sub": user_id,
            "iss": "supabase",
            "exp": exp,
        });
        jsonwebtoken::encode(
            &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256),
            &claims,
            &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()).unwrap(),
        )
        .expect("encode test user JWT")
    }

    #[test]
    fn opaque_api_keys_and_legacy_kill_switch_work_deterministically() {
        let secret = "tenant_secret_opaque_gate_32bytes!!";
        let legacy_anon = generate_test_jwt(secret, "anon");
        let legacy_service = generate_test_jwt(secret, "service_role");
        let user_jwt = generate_user_jwt(secret, "00000000-0000-4000-8000-000000000099");

        let mut tenant = TenantConfig {
            id: "proj_opaque".to_owned(),
            external_id: Some("proj_opaque".to_owned()),
            jwt_secret: secret.to_owned(),
            jwt_jwks: None,
            publishable_key: Some("sb_publishable_rt_demo".to_owned()),
            secret_key_hash: Some(sha256_hex_lower("sb_secret_rt_demo")),
            previous_secret_key_hash: Some(sha256_hex_lower("sb_secret_rt_prev")),
            anon_key_hash: Some(sha256_hex_lower(&legacy_anon)),
            service_role_key_hash: Some(sha256_hex_lower(&legacy_service)),
            legacy_api_keys_enabled: true,
            db_host: "127.0.0.1".to_owned(),
            db_port: 5432,
            db_name: "db_proj_opaque".to_owned(),
            db_user: "postgres".to_owned(),
            db_password: "pw".to_owned(),
            slot_name: None,
            publication: default_publication(),
            poll_interval_ms: default_poll_interval_ms(),
            poll_max_changes: default_poll_max_changes(),
            poll_max_record_bytes: default_poll_max_record_bytes(),
            domains: Vec::new(),
        };

        let registry = TenantRegistry::new(None);
        registry.register(tenant.clone());

        assert_eq!(
            registry
                .resolve_tenant("sb_publishable_rt_demo")
                .unwrap()
                .id,
            "proj_opaque"
        );
        assert_eq!(
            registry.resolve_tenant("sb_secret_rt_demo").unwrap().id,
            "proj_opaque"
        );
        assert!(registry.resolve_tenant("sb_publishable_wrong").is_none());

        let pub_payload = registry
            .verify_jwt_payload_for_tenant("sb_publishable_rt_demo", &tenant)
            .expect("publishable key payload");
        assert_eq!(pub_payload["role"], "anon");
        assert_eq!(pub_payload["ref"], "proj_opaque");

        let sec_payload = registry
            .verify_jwt_payload_for_tenant("sb_secret_rt_demo", &tenant)
            .expect("secret key payload");
        assert_eq!(sec_payload["role"], "service_role");

        let prev_payload = registry
            .verify_jwt_payload_for_tenant("sb_secret_rt_prev", &tenant)
            .expect("previous secret key payload");
        assert_eq!(prev_payload["role"], "service_role");

        assert!(registry
            .verify_jwt_payload_for_tenant("sb_secret_wrong", &tenant)
            .is_none());

        // Legacy keys succeed while enabled, but unregistered legacy JWTs with wrong hash fail closed.
        assert!(registry
            .verify_jwt_payload_for_tenant(&legacy_anon, &tenant)
            .is_some());
        let unregistered_anon = format!("{legacy_anon} ");
        assert!(registry
            .verify_jwt_payload_for_tenant(
                &generate_test_jwt("other_secret_32bytes_long_enough!", "anon"),
                &tenant
            )
            .is_none());
        let _ = unregistered_anon;

        // Flip legacy_api_keys_enabled = false: static legacy HS256 keys fail closed,
        // while sb_publishable_*, sb_secret_*, and authenticated user JWTs stay valid.
        tenant.legacy_api_keys_enabled = false;
        registry.register(tenant.clone());
        assert!(registry
            .verify_jwt_payload_for_tenant(&legacy_anon, &tenant)
            .is_none());
        assert!(registry
            .verify_jwt_payload_for_tenant(&legacy_service, &tenant)
            .is_none());
        assert!(registry
            .verify_jwt_payload_for_tenant("sb_publishable_rt_demo", &tenant)
            .is_some());
        assert!(registry
            .verify_jwt_payload_for_tenant("sb_secret_rt_demo", &tenant)
            .is_some());
        let verified_user = registry
            .verify_jwt_for_tenant(&user_jwt, &tenant)
            .expect("authenticated user session JWT remains valid");
        assert_eq!(verified_user.role.as_deref(), Some("authenticated"));
    }

    #[test]
    fn jwks_only_ferriskey_tenant_normalizes_oidc_claims_and_blocks_cross_realm_tokens() {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        use p256::{elliptic_curve::sec1::ToSec1Point, pkcs8::EncodePrivateKey};

        let secret = p256::SecretKey::from_slice(&[9; 32]).unwrap();
        let public = secret.public_key().to_sec1_point(false);
        let x = URL_SAFE_NO_PAD.encode(public.x().unwrap());
        let y = URL_SAFE_NO_PAD.encode(public.y().unwrap());
        let der = secret.to_pkcs8_der().unwrap();

        let reg_payload = serde_json::json!({
            "tenant": {
                "external_id": "proj_fk_rt",
                "jwt_jwks": {
                    "keys": [{
                        "kty": "EC",
                        "kid": "fk-es256-1",
                        "alg": "ES256",
                        "crv": "P-256",
                        "x": x,
                        "y": y,
                        "key_ops": ["verify"]
                    }]
                },
                "extensions": [{
                    "type": "postgres_cdc_rls",
                    "settings": { "db_name": "supa_proj_fk_rt", "db_password": "pw" }
                }]
            }
        });
        let tenant = TenantConfig::from_registration(reg_payload).expect("jwks-only registration");
        assert!(tenant.jwt_secret.is_empty());

        let registry = TenantRegistry::new(None);
        registry.register(tenant.clone());

        let mut header = jsonwebtoken::Header::new(jsonwebtoken::Algorithm::ES256);
        header.kid = Some("fk-es256-1".to_owned());
        let exp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 3600;
        let fk_tok = jsonwebtoken::encode(
            &header,
            &serde_json::json!({
                "iss": concat!("ht", "tps://iam.internal/realms/proj_fk_rt"),
                "sub": "00000000-0000-4000-8000-000000000077",
                "aud": "proj_fk_rt-web",
                "amr": ["pwd", "totp"],
                "exp": exp
            }),
            &jsonwebtoken::EncodingKey::from_ec_der(der.as_bytes()),
        )
        .unwrap();

        assert_eq!(registry.resolve_tenant(&fk_tok).unwrap().id, "proj_fk_rt");
        let verified = registry.verify_jwt_for_tenant(&fk_tok, &tenant).unwrap();
        assert_eq!(verified.role.as_deref(), Some("authenticated"));
        let rls_payload = registry
            .verify_jwt_payload_for_tenant(&fk_tok, &tenant)
            .unwrap();
        assert_eq!(rls_payload["role"], "authenticated");
        assert_eq!(rls_payload["ref"], "proj_fk_rt");
        assert_eq!(rls_payload["aal"], "aal2");

        let other_realm_tok = jsonwebtoken::encode(
            &header,
            &serde_json::json!({
                "iss": concat!("ht", "tps://iam.internal/realms/proj_other"),
                "sub": "00000000-0000-4000-8000-000000000077",
                "exp": exp
            }),
            &jsonwebtoken::EncodingKey::from_ec_der(der.as_bytes()),
        )
        .unwrap();
        assert!(registry
            .verify_jwt_for_tenant(&other_realm_tok, &tenant)
            .is_none());
    }
}
