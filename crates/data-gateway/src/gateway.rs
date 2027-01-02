use crate::ai_gateway::{sync_ai_gateway_from_snapshot, AiGatewayRegistry};
use arc_swap::ArcSwap;
use dashmap::DashMap;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_contracts::{
    hash_opaque_api_key, is_function_slug, is_operational_project_ref, match_background_route,
    ApiPrincipalRole, DataPlaneSnapshot, JwksRsaOrEcPublicKey, OpaqueKeyDigestEntry,
    TenantDataPlaneProjection, TenantServingStatus,
};
use supacloud_dataplane_core::auth_kernel::{constant_time_eq_bytes, is_opaque_api_key};
use supacloud_fs_authority::SnapshotFileStore;
use supacloud_runtime_core::jwt::{
    legacy_project_key_expiry_ms_with_alias, StructuralJwk, UnifiedJwtVerifier,
};
use thiserror::Error;
use tokio::sync::broadcast;
use uuid::Uuid;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Error)]
pub enum DataGatewayError {
    #[error("platform is quiesced for planned maintenance cutover")]
    MaintenanceQuiesced,
    #[error("project '{0}' not found or paused")]
    TenantUnavailable(String),
    #[error("authentication failed: {0}")]
    Unauthorized(String),
    #[error("rate limit exceeded for project '{project_ref}' ({limit_rps} req/s)")]
    RateLimited { project_ref: String, limit_rps: u32 },
    #[error("payload size {observed} exceeds maximum {limit} bytes")]
    PayloadTooLarge { observed: u64, limit: u64 },
    #[error("dev session rejected: {0}")]
    DevSessionRejected(String),
    #[error("upstream or queue error: {0}")]
    Upstream(String),
}

struct IndexedSnapshot {
    raw: Arc<DataPlaneSnapshot>,
    tenants: HashMap<String, Arc<TenantDataPlaneProjection>>,
    host_to_tenant: HashMap<String, Option<Arc<TenantDataPlaneProjection>>>,
}

pub(crate) fn normalize_lookup_hostname(raw: &str) -> Option<String> {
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
    let hostname = authority
        .strip_prefix('[')
        .and_then(|s| s.split_once(']').map(|(ip, _)| ip))
        .unwrap_or_else(|| authority.split(':').next().unwrap_or(authority))
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if hostname.is_empty()
        || hostname == "localhost"
        || hostname.parse::<std::net::IpAddr>().is_ok()
    {
        return None;
    }
    Some(hostname)
}

fn overlay_tenant_env_opaque_keys(
    tenants_dir: Option<&std::path::Path>,
    projection: &mut TenantDataPlaneProjection,
) {
    let Some(dir) = tenants_dir else {
        return;
    };
    if !is_operational_project_ref(&projection.project_ref) {
        return;
    }
    let Ok(env) = supacloud_fs_authority::tenant_env::read_tenant_env(dir, &projection.project_ref)
    else {
        return;
    };

    if env.contains_key("SUPACLOUD_LEGACY_API_KEYS_ENABLED")
        && !supacloud_fs_authority::tenant_env::legacy_api_keys_enabled(&env)
    {
        projection
            .opaque_keys
            .retain(|k| !matches!(k.key_id.as_str(), "anon" | "service_role"));
    }

    if let Some(raw_pub) = env.get("SUPABASE_PUBLISHABLE_KEY").map(|s| s.trim()) {
        projection
            .opaque_keys
            .retain(|k| !(k.role == ApiPrincipalRole::Anon && k.key_id != "anon"));
        if raw_pub.starts_with("sb_publishable_") && raw_pub.len() > "sb_publishable_".len() {
            projection.opaque_keys.push(OpaqueKeyDigestEntry {
                key_id: "publishable".to_owned(),
                digest_sha256: hash_opaque_api_key(raw_pub),
                role: ApiPrincipalRole::Anon,
                expires_at_ms: None,
            });
        }
    }

    if let (Some(prev_sha), Some(prev_exp)) = (
        env.get("SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256")
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit())),
        env.get("SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_EXPIRES_AT_MS")
            .and_then(|s| s.trim().parse::<u64>().ok())
            .filter(|&exp| exp > 0),
    ) {
        projection
            .opaque_keys
            .retain(|k| k.key_id != "publishable_grace");
        projection.opaque_keys.push(OpaqueKeyDigestEntry {
            key_id: "publishable_grace".to_owned(),
            digest_sha256: prev_sha,
            role: ApiPrincipalRole::Anon,
            expires_at_ms: Some(prev_exp),
        });
    }

    if let Some(raw_sec) = env.get("SUPABASE_SECRET_KEY").map(|s| s.trim()) {
        projection
            .opaque_keys
            .retain(|k| !(k.role == ApiPrincipalRole::ServiceRole && k.key_id != "service_role"));
        if raw_sec.starts_with("sb_secret_") && raw_sec.len() > "sb_secret_".len() {
            projection.opaque_keys.push(OpaqueKeyDigestEntry {
                key_id: "secret".to_owned(),
                digest_sha256: hash_opaque_api_key(raw_sec),
                role: ApiPrincipalRole::ServiceRole,
                expires_at_ms: None,
            });
        }
    }

    for env_key in [
        "SUPABASE_URL",
        "SUPACLOUD_PROJECT_API_HOST",
        "API_EXTERNAL_URL",
        "SUPABASE_PUBLIC_URL",
        "SUPACLOUD_API_DOMAINS",
    ] {
        if let Some(raw_val) = env.get(env_key) {
            for item in raw_val.split(',') {
                if let Some(host) = normalize_lookup_hostname(item) {
                    if !projection.api_hosts.contains(&host) {
                        projection.api_hosts.push(host);
                    }
                }
            }
        }
    }
    if let Some(raw_ai) = env.get("SUPACLOUD_AI_GATEWAY_CONFIG") {
        if let Ok(parsed) = serde_json::from_str::<Value>(raw_ai) {
            let incoming_rev = parsed.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let existing_rev = projection
                .ai_gateway_config
                .as_ref()
                .and_then(|v| v.get("revision"))
                .and_then(Value::as_u64);
            if existing_rev.is_none_or(|cur| incoming_rev >= cur) {
                projection.ai_gateway_config = Some(parsed);
            }
        }
    }
}

pub(crate) fn sanitize_usage_token(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '@' | '/' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(200)
        .collect();
    if cleaned.is_empty() {
        "unknown".to_owned()
    } else {
        cleaned
    }
}

pub(crate) async fn load_project_capacity_budget(
    pool: &deadpool_postgres::Pool,
    project_ref: &str,
) -> Option<Value> {
    let client = pool.get().await.ok()?;
    let row = client
        .query_opt(
            "SELECT budget FROM public.tenant_capacity_policies WHERE project_ref = $1 LIMIT 1",
            &[&project_ref],
        )
        .await
        .ok()??;
    row.try_get::<_, Value>(0).ok()
}

pub(crate) async fn query_usage_dimension_total(
    pool: &deadpool_postgres::Pool,
    project_ref: &str,
    dimension: &str,
) -> i64 {
    let Ok(client) = pool.get().await else {
        return 0;
    };
    client
        .query_one(
            "SELECT COALESCE(SUM(quantity), 0)::bigint FROM public.usage_counters
             WHERE project_ref = $1 AND dimension = $2",
            &[&project_ref, &dimension],
        )
        .await
        .map(|r| r.get::<_, i64>(0))
        .unwrap_or(0)
}

pub(crate) async fn record_project_usage_receipt(
    pool: &deadpool_postgres::Pool,
    project_ref: &str,
    dimension: &str,
    unit: &str,
    quantity: i64,
    observation_id: &str,
    subject: Option<&str>,
) {
    if quantity <= 0 {
        return;
    }
    use sha2::{Digest, Sha256};
    let obs = sanitize_usage_token(observation_id);
    let subj = subject.map(sanitize_usage_token);
    let mut hasher = Sha256::new();
    hasher.update(format!("{project_ref}:{dimension}:{obs}").as_bytes());
    let receipt_id = hex::encode(hasher.finalize());
    let Ok(client) = pool.get().await else {
        return;
    };
    let _ = client
        .execute(
            "WITH ins AS (
               INSERT INTO public.usage_receipts
                 (receipt_id, project_ref, dimension, unit, quantity, observed_at, observation_id, subject)
               VALUES ($1, $2, $3, $4, $5, NOW(), $6, $7)
               ON CONFLICT (project_ref, observation_id) DO NOTHING
               RETURNING project_ref, dimension, unit, quantity, date_trunc('hour', observed_at) AS win
             )
             INSERT INTO public.usage_counters (project_ref, dimension, unit, window_start, quantity, receipt_count)
             SELECT project_ref, dimension, unit, win, quantity, 1 FROM ins
             ON CONFLICT (project_ref, dimension, window_start)
             DO UPDATE SET
               quantity = public.usage_counters.quantity + EXCLUDED.quantity,
               receipt_count = public.usage_counters.receipt_count + 1",
            &[&receipt_id, &project_ref, &dimension, &unit, &quantity, &obs, &subj],
        )
        .await;
}

impl IndexedSnapshot {
    fn from_snapshot(mut snap: DataPlaneSnapshot, tenants_dir: Option<&std::path::Path>) -> Self {
        let mut tenants = HashMap::with_capacity(snap.tenants.len());
        let mut host_to_tenant: HashMap<String, Option<Arc<TenantDataPlaneProjection>>> =
            HashMap::new();
        for (project_ref, projection) in &mut snap.tenants {
            overlay_tenant_env_opaque_keys(tenants_dir, projection);
            let arc_proj = Arc::new(projection.clone());
            for raw_host in &arc_proj.api_hosts {
                if let Some(host) = normalize_lookup_hostname(raw_host) {
                    match host_to_tenant.get(&host) {
                        None => {
                            host_to_tenant.insert(host, Some(Arc::clone(&arc_proj)));
                        }
                        Some(Some(existing)) if existing.project_ref == *project_ref => {}
                        Some(_) => {
                            // Keep ambiguous hosts indexed so lookups fail closed instead of
                            // falling through to project-ref subdomain matching.
                            host_to_tenant.insert(host, None);
                        }
                    }
                }
            }
            tenants.insert(project_ref.clone(), arc_proj);
        }
        Self {
            raw: Arc::new(snap),
            tenants,
            host_to_tenant,
        }
    }
}

/// Wait-free read-side snapshot registry backed by `ArcSwap`.
/// Hot-path requests resolve `Arc<TenantDataPlaneProjection>` in O(1) without acquiring any `RwLock`
/// or cloning `Vec`/`BTreeMap` fields inside `TenantDataPlaneProjection`.
pub struct SnapshotRegistry {
    store: SnapshotFileStore,
    signing_key: Vec<u8>,
    active: ArcSwap<IndexedSnapshot>,
    ai_gateway_registry: Option<Arc<AiGatewayRegistry>>,
    tenants_dir: Option<std::path::PathBuf>,
    causal_lsn: Arc<supacloud_runtime_core::cluster_lsn::CausalLsnTracker>,
    local_region: RwLock<Option<String>>,
    primary_write_ms: DashMap<String, u64>,
}

impl SnapshotRegistry {
    pub fn new(store: SnapshotFileStore, signing_key: Vec<u8>, initial: DataPlaneSnapshot) -> Self {
        let default_tenants_dir = std::env::var_os("TENANT_CONFIG_DIR")
            .or_else(|| std::env::var_os("SUPACLOUD_TENANTS_DIR"))
            .map(std::path::PathBuf::from);
        let active = ArcSwap::from_pointee(IndexedSnapshot::from_snapshot(
            initial,
            default_tenants_dir.as_deref(),
        ));
        let initial_region = supacloud_runtime_core::cluster_mesh::resolve_local_region_from_env();
        Self {
            store,
            signing_key,
            active,
            ai_gateway_registry: None,
            tenants_dir: default_tenants_dir,
            causal_lsn: supacloud_runtime_core::cluster_lsn::CausalLsnTracker::new(),
            local_region: RwLock::new(initial_region),
            primary_write_ms: DashMap::new(),
        }
    }

    pub fn causal_lsn(&self) -> &Arc<supacloud_runtime_core::cluster_lsn::CausalLsnTracker> {
        &self.causal_lsn
    }

    pub fn set_local_region(&self, region: Option<&str>) {
        *self.local_region.write() =
            region.and_then(supacloud_runtime_core::cluster_mesh::normalize_region_tag);
    }

    pub fn local_region(&self) -> Option<String> {
        self.local_region.read().clone()
    }
    pub fn record_primary_write(&self, project_ref: &str, now_ms: u64) {
        self.primary_write_ms.insert(project_ref.to_owned(), now_ms);
    }

    pub fn is_within_write_stickiness(
        &self,
        project_ref: &str,
        now_ms: u64,
        max_age_ms: u64,
    ) -> bool {
        self.primary_write_ms
            .get(project_ref)
            .is_some_and(|ts| now_ms.saturating_sub(*ts) <= max_age_ms)
    }

    /// Configures the tenant `.env` authority directory so `/internal/snapshot/reload`
    /// overlays live rotated `sb_publishable_*` / `sb_secret_*` keys and grace digests
    /// into the wait-free `ArcSwap` projection without per-request disk I/O.
    pub fn with_tenants_dir(mut self, dir: std::path::PathBuf) -> Self {
        let current_snap = (*self.current()).clone();
        self.active = ArcSwap::from_pointee(IndexedSnapshot::from_snapshot(
            current_snap,
            Some(dir.as_path()),
        ));
        self.tenants_dir = Some(dir);
        self
    }

    /// Binds the AI Gateway registry so every initial load and on-disk snapshot
    /// refresh synchronizes tenant `aiGatewayConfig` projections monotonically.
    pub fn with_ai_gateway_registry(mut self, registry: Arc<AiGatewayRegistry>) -> Self {
        let current = self.current();
        sync_ai_gateway_from_snapshot(&current, &registry);
        self.ai_gateway_registry = Some(registry);
        self
    }

    pub fn current(&self) -> Arc<DataPlaneSnapshot> {
        Arc::clone(&self.active.load().raw)
    }

    pub fn snapshot_path(&self) -> std::path::PathBuf {
        self.store.snapshot_path()
    }

    pub fn reload_from_disk(&self) -> Result<u64, String> {
        let loaded = self
            .store
            .load_verified(&self.signing_key)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "signed data-plane-snapshot.json not found on disk".to_owned())?;
        let gen = loaded.generation;
        let indexed = Arc::new(IndexedSnapshot::from_snapshot(
            loaded,
            self.tenants_dir.as_deref(),
        ));
        if let Some(registry) = self.ai_gateway_registry.as_ref() {
            sync_ai_gateway_from_snapshot(&indexed.raw, registry);
        }
        self.active.store(indexed);
        Ok(gen)
    }

    pub fn resolve_active_tenant_by_host(
        &self,
        raw_host: &str,
    ) -> Result<Option<Arc<TenantDataPlaneProjection>>, DataGatewayError> {
        let Some(hostname) = normalize_lookup_hostname(raw_host) else {
            return Ok(None);
        };
        let guard = self.active.load();
        if guard.raw.global_maintenance_quiesced {
            return Err(DataGatewayError::MaintenanceQuiesced);
        }
        if let Some(entry) = guard.host_to_tenant.get(&hostname) {
            return match entry {
                Some(tenant) => match tenant.status {
                    TenantServingStatus::Active => Ok(Some(Arc::clone(tenant))),
                    TenantServingStatus::MaintenanceQuiesced => {
                        Err(DataGatewayError::MaintenanceQuiesced)
                    }
                    TenantServingStatus::Paused => Err(DataGatewayError::TenantUnavailable(
                        tenant.project_ref.clone(),
                    )),
                },
                None => Err(DataGatewayError::TenantUnavailable(
                    "ambiguous project host".to_owned(),
                )),
            };
        }
        if let Some(subdomain) = supacloud_contracts::project_ref_from_api_host(&hostname) {
            if let Some(tenant) = guard.tenants.get(&subdomain) {
                return match tenant.status {
                    TenantServingStatus::Active => Ok(Some(Arc::clone(tenant))),
                    TenantServingStatus::MaintenanceQuiesced => {
                        Err(DataGatewayError::MaintenanceQuiesced)
                    }
                    TenantServingStatus::Paused => Err(DataGatewayError::TenantUnavailable(
                        tenant.project_ref.clone(),
                    )),
                };
            }
        }
        Ok(None)
    }

    pub fn resolve_active_tenant(
        &self,
        project_ref: &str,
    ) -> Result<Arc<TenantDataPlaneProjection>, DataGatewayError> {
        let guard = self.active.load();
        if guard.raw.global_maintenance_quiesced {
            return Err(DataGatewayError::MaintenanceQuiesced);
        }
        let Some(tenant) = guard.tenants.get(project_ref) else {
            return Err(DataGatewayError::TenantUnavailable(project_ref.to_owned()));
        };
        match tenant.status {
            TenantServingStatus::Active => Ok(Arc::clone(tenant)),
            TenantServingStatus::MaintenanceQuiesced => Err(DataGatewayError::MaintenanceQuiesced),
            TenantServingStatus::Paused => {
                Err(DataGatewayError::TenantUnavailable(project_ref.to_owned()))
            }
        }
    }

    /// Resolves an active tenant and principal role by matching a registered
    /// opaque (`sb_publishable_*` / `sb_secret_*`) or legacy project API key.
    pub fn resolve_active_tenant_by_api_key(
        &self,
        raw_key: &str,
        now_ms: u64,
    ) -> Result<Option<(Arc<TenantDataPlaneProjection>, ApiPrincipalRole)>, DataGatewayError> {
        let trimmed = raw_key.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let guard = self.active.load();
        if guard.raw.global_maintenance_quiesced {
            return Err(DataGatewayError::MaintenanceQuiesced);
        }
        for tenant in guard.tenants.values() {
            if tenant.status != TenantServingStatus::Active {
                continue;
            }
            if let Ok(Some(role)) = registered_api_key(tenant, trimmed, now_ms) {
                return Ok(Some((Arc::clone(tenant), role)));
            }
        }
        Ok(None)
    }
}

fn shared_jwt_verifier() -> &'static UnifiedJwtVerifier {
    static VERIFIER: OnceLock<UnifiedJwtVerifier> = OnceLock::new();
    VERIFIER.get_or_init(UnifiedJwtVerifier::default)
}

fn to_structural_jwks(keys: &[JwksRsaOrEcPublicKey]) -> Vec<StructuralJwk> {
    keys.iter()
        .map(|k| StructuralJwk {
            kid: k.kid.clone(),
            kty: k.kty.clone(),
            alg: k.alg.clone(),
            crv: k.crv.clone(),
            x: k.x.clone(),
            y: k.y.clone(),
            n: k.n.clone(),
            e: k.e.clone(),
        })
        .collect()
}

fn map_role_claim(role: Option<&str>) -> Result<ApiPrincipalRole, DataGatewayError> {
    match role {
        Some("service_role") => Ok(ApiPrincipalRole::ServiceRole),
        Some("authenticated") => Ok(ApiPrincipalRole::Authenticated),
        Some("anon") => Ok(ApiPrincipalRole::Anon),
        _ => Err(DataGatewayError::Unauthorized(
            "unsupported JWT role claim".to_owned(),
        )),
    }
}

fn validate_data_plane_jwt_exp(exp: Option<u64>, now_secs: u64) -> Result<(), DataGatewayError> {
    let Some(exp) = exp else {
        return Err(DataGatewayError::Unauthorized(
            "JWT is missing the required exp claim".to_owned(),
        ));
    };
    if exp < now_secs {
        return Err(DataGatewayError::Unauthorized("JWT expired".to_owned()));
    }
    Ok(())
}

pub(crate) fn live_tenant_legacy_policy(project_ref: &str) -> (bool, Option<String>) {
    if !supacloud_contracts::is_operational_project_ref(project_ref) {
        return (false, None);
    }
    let dir = std::env::var_os("TENANT_CONFIG_DIR")
        .or_else(|| std::env::var_os("SUPACLOUD_TENANTS_DIR"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("/etc/supabase/tenants"));
    let Ok(env) = supacloud_fs_authority::tenant_env::read_tenant_env(&dir, project_ref) else {
        return (false, None);
    };
    let disabled = env.contains_key("SUPACLOUD_LEGACY_API_KEYS_ENABLED")
        && !supacloud_fs_authority::tenant_env::legacy_api_keys_enabled(&env);
    let alias = env
        .get("SUPACLOUD_IMPORTED_LEGACY_JWT_REF")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    (disabled, alias)
}

/// Only a signed, tenant-local registration grants an API key role. Legacy
/// claims can invalidate a registration, never assign privileges.
pub(crate) fn registered_api_key(
    tenant: &TenantDataPlaneProjection,
    token: &str,
    now_ms: u64,
) -> Result<Option<ApiPrincipalRole>, DataGatewayError> {
    let opaque = is_opaque_api_key(token);
    let digest = hash_opaque_api_key(token);
    let (legacy_disabled, legacy_ref_alias) = if opaque {
        (false, None)
    } else {
        live_tenant_legacy_policy(&tenant.project_ref)
    };
    for entry in &tenant.opaque_keys {
        if !constant_time_eq_bytes(digest.as_bytes(), entry.digest_sha256.as_bytes()) {
            continue;
        }
        if !opaque && legacy_disabled {
            return Err(DataGatewayError::Unauthorized(
                "legacy HS256 project API keys are retired for this project".into(),
            ));
        }
        // These are the same registration IDs opsd filters on retirement.
        if entry.expires_at_ms.is_some_and(|exp| now_ms >= exp)
            || (!opaque
                && (entry.key_id != entry.role.as_claim_str()
                    || legacy_project_key_expiry_ms_with_alias(
                        token,
                        &tenant.project_ref,
                        legacy_ref_alias.as_deref(),
                        &entry.key_id,
                    )
                    .is_none_or(|exp| now_ms >= exp)))
        {
            return Err(DataGatewayError::Unauthorized(
                "invalid or expired project key".into(),
            ));
        }
        if !opaque {
            metrics::counter!(
                "supacloud_legacy_api_key_uses_total",
                "project_ref" => tenant.project_ref.clone(),
                "role" => entry.role.as_claim_str(),
                "surface" => "data_gateway"
            )
            .increment(1);
        }
        return Ok(Some(entry.role));
    }
    if opaque {
        return Err(DataGatewayError::Unauthorized(
            "invalid or expired sb_* opaque API key".to_owned(),
        ));
    }
    Ok(None)
}

/// Authenticate registered API keys before trying the separate user JWT path.
pub fn authenticate_credential_with_verifier(
    tenant: &TenantDataPlaneProjection,
    raw_credential: &str,
    verifier: &UnifiedJwtVerifier,
    jwt_hs256_secret: Option<&[u8]>,
    now_ms: u64,
) -> Result<ApiPrincipalRole, DataGatewayError> {
    let trimmed = raw_credential.trim();
    if trimmed.is_empty() {
        return Err(DataGatewayError::Unauthorized(
            "missing credential".to_owned(),
        ));
    }

    if let Some(role) = registered_api_key(tenant, trimmed, now_ms)? {
        return Ok(role);
    }

    let (_, legacy_ref_alias) = live_tenant_legacy_policy(&tenant.project_ref);
    let now_secs = now_ms / 1_000;
    if !tenant.jwks_public_keys.is_empty() {
        let structural = to_structural_jwks(&tenant.jwks_public_keys);
        if let Some(claims) = verifier.verify_structural_jwks(trimmed, &structural) {
            validate_data_plane_jwt_exp(claims.exp, now_secs)?;
            let effective_role =
                supacloud_runtime_core::jwt::resolve_effective_postgres_role(&claims);
            let require_ref = effective_role == Some("service_role");
            if !supacloud_runtime_core::jwt::claims_match_project_ref_or_alias(
                &claims,
                &tenant.project_ref,
                legacy_ref_alias.as_deref(),
                require_ref,
            ) {
                return Err(DataGatewayError::Unauthorized(
                    "JWT project_ref mismatch".into(),
                ));
            }
            return map_role_claim(effective_role);
        }
    }

    if let Some(secret_bytes) = jwt_hs256_secret {
        if let Ok(secret_str) = std::str::from_utf8(secret_bytes) {
            if let Some(claims) = verifier.verify_hs256(trimmed, Some(secret_str)) {
                validate_data_plane_jwt_exp(claims.exp, now_secs)?;
                if !supacloud_runtime_core::jwt::claims_match_project_ref_or_alias(
                    &claims,
                    &tenant.project_ref,
                    legacy_ref_alias.as_deref(),
                    false,
                ) {
                    return Err(DataGatewayError::Unauthorized(
                        "JWT project_ref mismatch".into(),
                    ));
                }
                return hs256_session_role(claims.role.as_deref());
            }
            return Err(DataGatewayError::Unauthorized("JWT invalid".to_owned()));
        }
        #[derive(Deserialize)]
        struct RoleClaims {
            role: Option<String>,
            #[serde(rename = "ref")]
            project_ref: Option<String>,
        }
        let decoding_key = jsonwebtoken::DecodingKey::from_secret(secret_bytes)
            .map_err(|e| DataGatewayError::Unauthorized(format!("JWT key invalid: {e}")))?;
        let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256);
        validation.validate_exp = true;
        let decoded = jsonwebtoken::decode::<RoleClaims>(trimmed, &decoding_key, &validation)
            .map_err(|e| DataGatewayError::Unauthorized(format!("JWT invalid: {e}")))?;
        if decoded
            .claims
            .project_ref
            .as_deref()
            .filter(|s| !s.is_empty())
            .is_some_and(|r| r != tenant.project_ref && legacy_ref_alias.as_deref() != Some(r))
        {
            return Err(DataGatewayError::Unauthorized(
                "JWT project_ref mismatch".into(),
            ));
        }
        return hs256_session_role(decoded.claims.role.as_deref());
    }

    Err(DataGatewayError::Unauthorized(
        "unrecognized credential format".to_owned(),
    ))
}

fn hs256_session_role(role: Option<&str>) -> Result<ApiPrincipalRole, DataGatewayError> {
    // A process-wide fallback must never bring back a revoked project key.
    if role == Some("authenticated") {
        return Ok(ApiPrincipalRole::Authenticated);
    }
    Err(DataGatewayError::Unauthorized(
        "unregistered project key".into(),
    ))
}

/// Resolve the HS256 verification key for a tenant.
///
/// Multi-tenant deployments persist each tenant's GoTrue signing secret in
/// `/etc/supabase/tenants/<ref>.env`. Prefer that per-tenant secret and only
/// fall back to the process-wide `JWT_SECRET` when the tenant has none.
pub fn resolve_tenant_jwt_hs256_secret(
    tenants_dir: &std::path::Path,
    project_ref: &str,
    fallback: Option<&[u8]>,
) -> Option<Vec<u8>> {
    let tenant_secret =
        supacloud_fs_authority::tenant_env::read_tenant_env(tenants_dir, project_ref)
            .ok()
            .and_then(|env| env.get("JWT_SECRET").cloned())
            .map(|secret| secret.trim().to_owned())
            .filter(|secret| !secret.is_empty());
    if let Some(secret) = tenant_secret {
        return Some(secret.into_bytes());
    }
    fallback.map(ToOwned::to_owned)
}

pub fn authenticate_credential(
    tenant: &TenantDataPlaneProjection,
    raw_credential: &str,
    jwt_hs256_secret: Option<&[u8]>,
    now_ms: u64,
) -> Result<ApiPrincipalRole, DataGatewayError> {
    authenticate_credential_with_verifier(
        tenant,
        raw_credential,
        shared_jwt_verifier(),
        jwt_hs256_secret,
        now_ms,
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackgroundQueueItem {
    pub task_id: String,
    pub project_ref: String,
    pub function_slug: String,
    pub method: String,
    pub path: String,
    pub role: String,
    pub enqueued_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_region: Option<String>,
}

pub trait BackgroundQueuePort: Send + Sync {
    fn enqueue_background_invocation(
        &self,
        item: BackgroundQueueItem,
        payload_utf8: String,
    ) -> BoxFuture<'_, Result<String, DataGatewayError>>;
}

#[derive(Default)]
pub struct InMemoryBackgroundQueue {
    items: RwLock<Vec<(BackgroundQueueItem, String)>>,
}

impl InMemoryBackgroundQueue {
    pub fn len(&self) -> usize {
        self.items.read().len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.read().is_empty()
    }
    pub fn entries(&self) -> Vec<(BackgroundQueueItem, String)> {
        self.items.read().clone()
    }
}

impl BackgroundQueuePort for InMemoryBackgroundQueue {
    fn enqueue_background_invocation(
        &self,
        item: BackgroundQueueItem,
        payload_utf8: String,
    ) -> BoxFuture<'_, Result<String, DataGatewayError>> {
        Box::pin(async move {
            let idem = serde_json::from_str::<Value>(&payload_utf8)
                .ok()
                .and_then(|v| {
                    v.get("idempotency_key")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                });
            let mut guard = self.items.write();
            if let Some(ref key) = idem {
                if let Some((existing_item, _)) = guard.iter().rev().find(|(it, env_str)| {
                    it.project_ref == item.project_ref
                        && serde_json::from_str::<Value>(env_str)
                            .ok()
                            .and_then(|v| {
                                v.get("idempotency_key")
                                    .and_then(Value::as_str)
                                    .map(|s| s.trim().to_owned())
                            })
                            .as_deref()
                            == Some(key.as_str())
                }) {
                    return Ok(existing_item.task_id.clone());
                }
            }
            let id = item.task_id.clone();
            guard.push((item, payload_utf8));
            Ok(id)
        })
    }
}

pub struct PostgresPgmqQueue {
    pool: deadpool_postgres::Pool,
    mesh: RwLock<Option<Arc<supacloud_runtime_core::cluster_mesh::PeerMeshNode>>>,
    local_region: RwLock<Option<String>>,
}

impl PostgresPgmqQueue {
    pub fn from_dsn(dsn: &str, max_size: usize) -> Result<Self, String> {
        let pool = supacloud_runtime_core::pg_pool::build_pg_pool(dsn, max_size)?;
        let initial_region = supacloud_runtime_core::cluster_mesh::resolve_local_region_from_env();
        Ok(Self {
            pool,
            mesh: RwLock::new(None),
            local_region: RwLock::new(initial_region),
        })
    }

    pub fn attach_cluster_mesh(
        &self,
        mesh: Arc<supacloud_runtime_core::cluster_mesh::PeerMeshNode>,
    ) {
        if let Some(reg) = mesh.region() {
            *self.local_region.write() = Some(reg.to_owned());
        }
        *self.mesh.write() = Some(mesh);
    }
}

impl BackgroundQueuePort for PostgresPgmqQueue {
    fn enqueue_background_invocation(
        &self,
        item: BackgroundQueueItem,
        payload_utf8: String,
    ) -> BoxFuture<'_, Result<String, DataGatewayError>> {
        Box::pin(async move {
            use supacloud_runtime_core::cluster_mesh::{normalize_region_tag, MeshChannel};

            let task_uuid = Uuid::parse_str(&item.task_id).unwrap_or_else(|_| Uuid::new_v4());
            let task_id = task_uuid.to_string();
            let (clean_path, query_part) = match item.path.split_once('?') {
                Some((p, q)) if !q.is_empty() => (p.to_owned(), format!("?{q}")),
                Some((p, _)) => (p.to_owned(), String::new()),
                None => (item.path.clone(), String::new()),
            };

            let parsed_env = serde_json::from_str::<Value>(&payload_utf8)
                .ok()
                .filter(|v| {
                    v.get("__supacloud_bg_envelope").and_then(Value::as_bool) == Some(true)
                });

            let mut function_version = "1".to_owned();
            let mut idempotency_key: Option<String> = None;
            let mut correlation_id: Option<String> = None;
            let mut business_task_id: Option<String> = None;
            let mut invoker_user_uuid: Option<Uuid> = None;
            let mut env_preferred_region: Option<String> = None;
            let mut metadata_val = json!({});

            let (headers_val, auth_val, body_str, trace_id) = if let Some(env) = parsed_env {
                if let Some(ver) = env
                    .get("function_version")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    function_version = ver.trim().to_owned();
                }
                idempotency_key = env
                    .get("idempotency_key")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                correlation_id = env
                    .get("correlation_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                business_task_id = env
                    .get("business_task_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                invoker_user_uuid = env
                    .get("invoker_user_id")
                    .and_then(Value::as_str)
                    .and_then(|s| Uuid::parse_str(s.trim()).ok());
                env_preferred_region = env
                    .get("preferred_region")
                    .and_then(Value::as_str)
                    .and_then(normalize_region_tag);
                if let Some(meta) = env.get("metadata").filter(|m| m.is_object()) {
                    metadata_val = meta.clone();
                }
                (
                    env.get("headers").cloned().unwrap_or_else(|| json!({})),
                    env.get("auth").cloned().unwrap_or_else(|| {
                        json!({
                            "kind": if item.role == "anon" { "none" } else { "jwt" },
                            "invoker_role": item.role,
                        })
                    }),
                    env.get("body")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned(),
                    env.get("trace_id")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                )
            } else {
                (
                    json!({}),
                    json!({
                        "kind": if item.role == "anon" { "none" } else { "jwt" },
                        "invoker_role": item.role,
                    }),
                    payload_utf8,
                    None,
                )
            };

            let db = self.pool.get().await.map_err(|e| {
                DataGatewayError::Upstream(format!("background task DB pool checkout failed: {e}"))
            })?;

            // Idempotency deduplication matching legacy backgroundTaskService
            if let Some(ref idem) = idempotency_key {
                if let Ok(Some(existing)) = db
                    .query_opt(
                        "SELECT id::text
                         FROM public.project_tasks
                         WHERE project_ref = $1
                           AND task_type = 'edge_function'
                           AND idempotency_key = $2
                         ORDER BY created_at DESC
                         LIMIT 1",
                        &[&item.project_ref, idem],
                    )
                    .await
                {
                    let existing_id: String = existing.get(0);
                    return Ok(existing_id);
                }
            }

            // Read project-level background_tasks timeout_sec / max_attempts / home region in 1 round-trip
            let (max_attempts, timeout_sec, project_home_region): (i32, i32, Option<String>) =
                match db
                    .query_opt(
                        "SELECT
                           COALESCE(NULLIF((config->'background_tasks'->>'max_attempts'), '')::int, 3),
                           LEAST(
                             COALESCE(NULLIF((config->'background_tasks'->>'timeout_sec_max'), '')::int, 900),
                             COALESCE(NULLIF((config->'background_tasks'->>'timeout_sec_default'), '')::int, 300)
                           ),
                           NULLIF(LOWER(BTRIM(COALESCE(region, ''))), 'local')
                         FROM public.projects
                         WHERE ref = $1 AND deleted_at IS NULL
                         LIMIT 1",
                        &[&item.project_ref],
                    )
                    .await
                {
                    Ok(Some(row)) => (
                        row.get::<_, i32>(0).clamp(1, 10),
                        row.get::<_, i32>(1).clamp(5, 900),
                        row.get::<_, Option<String>>(2)
                            .and_then(|r| normalize_region_tag(&r))
                            .filter(|r| r != "local"),
                    ),
                    _ => (3, 300, None),
                };

            let preferred_region = item
                .preferred_region
                .as_deref()
                .and_then(normalize_region_tag)
                .or(env_preferred_region)
                .or_else(|| {
                    metadata_val
                        .get("preferred_region")
                        .and_then(Value::as_str)
                        .and_then(normalize_region_tag)
                })
                .or_else(|| self.local_region.read().clone())
                .or(project_home_region);

            let task_payload = json!({
                "method": item.method,
                "path": clean_path,
                "query": query_part,
                "headers": headers_val,
                "auth": auth_val,
                "body": body_str,
                "body_encoding": "utf8",
                "requested_timeout_sec": timeout_sec,
                "enqueued_at_ms": item.enqueued_at_ms,
            });

            let regional_insert = match db
                .prepare_cached(
                    "INSERT INTO public.project_tasks (
                        id, project_ref, task_type, function_slug, function_version,
                        status, payload, attempt, max_attempts, timeout_sec,
                        idempotency_key, trace_id, correlation_id, business_task_id,
                        invoker_user_id, preferred_region, metadata, next_run_at, created_at, updated_at
                     ) VALUES (
                        $1, $2, 'edge_function', $3, $4,
                        'pending', $5::jsonb, 0, $6, $7,
                        $8, $9, $10, $11,
                        $12, $13, $14::jsonb, NOW(), NOW(), NOW()
                     )",
                )
                .await
            {
                Ok(stmt) => db
                    .execute(
                        &stmt,
                        &[
                            &task_uuid,
                            &item.project_ref,
                            &item.function_slug,
                            &function_version,
                            &task_payload,
                            &max_attempts,
                            &timeout_sec,
                            &idempotency_key,
                            &trace_id,
                            &correlation_id,
                            &business_task_id,
                            &invoker_user_uuid,
                            &preferred_region,
                            &metadata_val,
                        ],
                    )
                    .await
                    .map_err(|e| e.to_string()),
                Err(e) => Err(e.to_string()),
            };

            if let Err(err_msg) = regional_insert {
                if err_msg.contains("preferred_region") {
                    let stmt = db
                        .prepare_cached(
                            "INSERT INTO public.project_tasks (
                                id, project_ref, task_type, function_slug, function_version,
                                status, payload, attempt, max_attempts, timeout_sec,
                                idempotency_key, trace_id, correlation_id, business_task_id,
                                invoker_user_id, metadata, next_run_at, created_at, updated_at
                             ) VALUES (
                                $1, $2, 'edge_function', $3, $4,
                                'pending', $5::jsonb, 0, $6, $7,
                                $8, $9, $10, $11,
                                $12, $13::jsonb, NOW(), NOW(), NOW()
                             )",
                        )
                        .await
                        .map_err(|e| {
                            DataGatewayError::Upstream(format!(
                                "background task prepare failed: {e}"
                            ))
                        })?;
                    db.execute(
                        &stmt,
                        &[
                            &task_uuid,
                            &item.project_ref,
                            &item.function_slug,
                            &function_version,
                            &task_payload,
                            &max_attempts,
                            &timeout_sec,
                            &idempotency_key,
                            &trace_id,
                            &correlation_id,
                            &business_task_id,
                            &invoker_user_uuid,
                            &metadata_val,
                        ],
                    )
                    .await
                    .map_err(|e| {
                        DataGatewayError::Upstream(format!("background task enqueue failed: {e}"))
                    })?;
                } else {
                    return Err(DataGatewayError::Upstream(format!(
                        "background task enqueue failed: {err_msg}"
                    )));
                }
            }

            let notify_payload = json!({
                "task_type": "edge_function",
                "project_ref": item.project_ref,
                "task_id": task_id,
                "preferred_region": preferred_region,
            })
            .to_string();
            let _ = db
                .execute("SELECT pg_notify('task_pending', $1)", &[&notify_payload])
                .await;
            let maybe_mesh = self.mesh.read().clone();
            if let Some(mesh) = maybe_mesh {
                let _ = mesh.broadcast_to_role_prefer_region(
                    "worker-supervisor",
                    preferred_region.as_deref(),
                    MeshChannel::TaskWake,
                    Some(&item.project_ref),
                    &task_id,
                    notify_payload.into_bytes(),
                );
            }
            Ok(task_id)
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TailTelemetryEvent {
    pub request_id: String,
    pub project_ref: String,
    pub function_slug: String,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub duration_ms: u64,
    pub background_queued: bool,
    pub dev_session_routed: bool,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct TenantSloCounters {
    pub total_requests: u32,
    pub server_error_5xx: u32,
    pub worker_crashes: u32,
}

pub struct TelemetryHub {
    ring: RwLock<VecDeque<TailTelemetryEvent>>,
    slo: DashMap<String, TenantSloCounters>,
    tx: broadcast::Sender<TailTelemetryEvent>,
    capacity: usize,
}

impl TelemetryHub {
    pub fn new(capacity: usize) -> Self {
        let (tx, _) = broadcast::channel(1024);
        Self {
            ring: RwLock::new(VecDeque::with_capacity(capacity)),
            slo: DashMap::new(),
            tx,
            capacity,
        }
    }

    pub fn record(&self, event: TailTelemetryEvent, worker_crash: bool) {
        {
            let mut entry = self.slo.entry(event.project_ref.clone()).or_default();
            entry.total_requests = entry.total_requests.saturating_add(1);
            if event.status >= 500 {
                entry.server_error_5xx = entry.server_error_5xx.saturating_add(1);
            }
            if worker_crash {
                entry.worker_crashes = entry.worker_crashes.saturating_add(1);
            }
        }
        {
            let mut ring = self.ring.write();
            if ring.len() >= self.capacity {
                ring.pop_front();
            }
            ring.push_back(event.clone());
        }
        let _ = self.tx.send(event);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<TailTelemetryEvent> {
        self.tx.subscribe()
    }

    pub fn recent_for_project(
        &self,
        project_ref: &str,
        slug_filter: Option<&str>,
        min_status: Option<u16>,
    ) -> Vec<TailTelemetryEvent> {
        self.ring
            .read()
            .iter()
            .filter(|ev| {
                ev.project_ref == project_ref
                    && slug_filter.is_none_or(|s| ev.function_slug == s)
                    && min_status.is_none_or(|code| ev.status >= code)
            })
            .cloned()
            .collect()
    }

    pub fn slo_snapshot(&self, project_ref: &str) -> TenantSloCounters {
        self.slo
            .get(project_ref)
            .map(|c| c.value().clone())
            .unwrap_or_default()
    }
}

/// SSH-free `dev --remote` ephemeral session registry backed by sharded `DashMap`
/// with strict non-production guard and automatic TTL expiration.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EphemeralDevSession {
    pub session_id: String,
    pub project_ref: String,
    pub environment_id: String,
    pub function_slug: Option<String>,
    pub upstream_origin: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegisterDevSessionInput {
    pub environment_id: String,
    pub function_slug: Option<String>,
    pub upstream_origin: String,
    pub ttl_seconds: Option<u32>,
}

#[derive(Default)]
pub struct DevSessionRegistry {
    sessions: DashMap<String, EphemeralDevSession>,
}

pub fn validate_dev_session_origin(raw: &str) -> Result<String, DataGatewayError> {
    let parsed = supacloud_runtime_core::ssrf::parse_and_validate_outbound_url(raw, true, false)
        .map_err(DataGatewayError::DevSessionRejected)?;
    Ok(parsed.as_str().trim_end_matches('/').to_owned())
}

pub async fn resolve_and_validate_dev_session_origin(
    raw: &str,
) -> Result<String, DataGatewayError> {
    let target = supacloud_runtime_core::ssrf::resolve_and_pin_outbound_url(raw, true, false)
        .await
        .map_err(DataGatewayError::DevSessionRejected)?;
    Ok(target.url.as_str().trim_end_matches('/').to_owned())
}

impl DevSessionRegistry {
    pub fn register(
        &self,
        project_ref: &str,
        input: RegisterDevSessionInput,
        now_ms: u64,
    ) -> Result<EphemeralDevSession, DataGatewayError> {
        if !is_operational_project_ref(project_ref) {
            return Err(DataGatewayError::DevSessionRejected(
                "invalid project_ref".to_owned(),
            ));
        }
        let env_lower = input.environment_id.trim().to_ascii_lowercase();
        if env_lower.is_empty()
            || env_lower == "prod"
            || env_lower == "production"
            || env_lower.starts_with("prod-")
            || env_lower.starts_with("production-")
        {
            return Err(DataGatewayError::DevSessionRejected(
                "dev --remote ephemeral sessions are forbidden for production environments"
                    .to_owned(),
            ));
        }
        if let Some(slug) = &input.function_slug {
            if !is_function_slug(slug) {
                return Err(DataGatewayError::DevSessionRejected(
                    "invalid function_slug".to_owned(),
                ));
            }
        }
        let upstream_origin = validate_dev_session_origin(&input.upstream_origin)?;
        let ttl_secs = input.ttl_seconds.unwrap_or(900).clamp(30, 3600);
        let session = EphemeralDevSession {
            session_id: Uuid::new_v4().to_string(),
            project_ref: project_ref.to_owned(),
            environment_id: input.environment_id,
            function_slug: input.function_slug,
            upstream_origin,
            expires_at_ms: now_ms + u64::from(ttl_secs) * 1_000,
        };
        self.sessions.retain(|_, s| s.expires_at_ms > now_ms);
        self.sessions
            .insert(session.session_id.clone(), session.clone());
        Ok(session)
    }

    pub fn heartbeat(
        &self,
        project_ref: &str,
        session_id: &str,
        ttl_seconds: u32,
        now_ms: u64,
    ) -> Option<EphemeralDevSession> {
        if let Some(mut entry) = self.sessions.get_mut(session_id) {
            if entry.project_ref != project_ref || entry.expires_at_ms <= now_ms {
                drop(entry);
                self.sessions.remove(session_id);
                return None;
            }
            entry.expires_at_ms = now_ms + u64::from(ttl_seconds.clamp(30, 3600)) * 1_000;
            return Some(entry.value().clone());
        }
        None
    }

    pub fn revoke(&self, project_ref: &str, session_id: &str) -> bool {
        self.sessions
            .remove_if(session_id, |_, s| s.project_ref == project_ref)
            .is_some()
    }

    pub fn resolve_session(
        &self,
        project_ref: &str,
        session_id: &str,
        slug: &str,
        now_ms: u64,
    ) -> Option<EphemeralDevSession> {
        let s = self.sessions.get(session_id)?;
        if s.project_ref != project_ref || s.expires_at_ms <= now_ms {
            return None;
        }
        if s.function_slug
            .as_deref()
            .is_some_and(|target| target != slug)
        {
            return None;
        }
        Some(s.value().clone())
    }
}

pub fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn is_background_invocation(
    tenant: &TenantDataPlaneProjection,
    slug: &str,
    subpath: &str,
) -> bool {
    tenant
        .background_routes
        .get(slug)
        .is_some_and(|patterns| match_background_route(patterns, subpath))
}

pub fn enforce_storage_object_quota(
    tenant: &TenantDataPlaneProjection,
    content_length: Option<u64>,
) -> Result<(), DataGatewayError> {
    if let Some(len) = content_length {
        if len > tenant.storage_max_object_bytes {
            return Err(DataGatewayError::PayloadTooLarge {
                observed: len,
                limit: tenant.storage_max_object_bytes,
            });
        }
    }
    Ok(())
}

pub fn format_sse_tail_frame(event: &TailTelemetryEvent) -> String {
    let data = serde_json::to_string(event).unwrap_or_else(|_| Value::Null.to_string());
    format!(
        "event: invocation\nid: {}\ndata: {data}\n\n",
        event.request_id
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::SnapshotRegistry;
    use std::collections::BTreeMap;
    use supacloud_ai_gateway::{AiGatewayRegistry, DefaultSecretResolver};
    use tempfile::TempDir;

    #[test]
    fn resolve_tenant_jwt_secret_prefers_tenant_env_over_process_fallback() {
        let dir = TempDir::new().expect("tempdir");
        let project = "vxmnblbzsxzutzrjntyu";
        let fallback = b"process-wide-fallback-secret-32b!!";
        assert_eq!(
            resolve_tenant_jwt_hs256_secret(dir.path(), project, Some(fallback)),
            Some(fallback.to_vec())
        );
        std::fs::write(
            dir.path().join(format!("{project}.env")),
            "JWT_SECRET=\"tenant-hs256-secret-40-bytes-long-padded\"\n",
        )
        .unwrap();
        assert_eq!(
            resolve_tenant_jwt_hs256_secret(dir.path(), project, Some(fallback)),
            Some(b"tenant-hs256-secret-40-bytes-long-padded".to_vec())
        );
        std::fs::write(dir.path().join(format!("{project}.env")), "OTHER=value\n").unwrap();
        assert_eq!(
            resolve_tenant_jwt_hs256_secret(dir.path(), project, Some(fallback)),
            Some(fallback.to_vec())
        );
    }

    #[test]
    fn data_plane_jwt_requires_expiration_claim() {
        assert!(validate_data_plane_jwt_exp(None, 100).is_err());
        assert!(validate_data_plane_jwt_exp(Some(99), 100).is_err());
        assert!(validate_data_plane_jwt_exp(Some(100), 100).is_ok());
        assert!(validate_data_plane_jwt_exp(Some(101), 100).is_ok());
    }

    fn snapshot_with_ai_config(config: Option<Value>) -> DataPlaneSnapshot {
        let mut tenants = BTreeMap::new();
        tenants.insert(
            "proj_snapshot".to_owned(),
            TenantDataPlaneProjection {
                project_ref: "proj_snapshot".to_owned(),
                status: TenantServingStatus::Active,
                postrust_port: 3101,
                rate_limit_rps: 200,
                storage_max_object_bytes: 1_073_741_824,
                opaque_keys: Vec::new(),
                jwks_public_keys: Vec::new(),
                background_routes: BTreeMap::new(),
                active_function_release_id: None,
                active_frontend_release_id: None,
                ai_gateway_config: config,
                api_hosts: Vec::new(),
            },
        );
        DataPlaneSnapshot::unsigned(1, "2026-12-22T00:00:00.000Z", false, tenants)
    }

    fn host_resolution_tenant(
        project_ref: &str,
        status: TenantServingStatus,
        api_hosts: Vec<String>,
    ) -> TenantDataPlaneProjection {
        TenantDataPlaneProjection {
            project_ref: project_ref.to_owned(),
            status,
            postrust_port: 3101,
            rate_limit_rps: 200,
            storage_max_object_bytes: 1_073_741_824,
            opaque_keys: Vec::new(),
            jwks_public_keys: Vec::new(),
            background_routes: BTreeMap::new(),
            active_function_release_id: None,
            active_frontend_release_id: None,
            ai_gateway_config: None,
            api_hosts,
        }
    }

    #[test]
    fn host_resolution_indexes_snapshot_api_hosts_and_tenant_env_domains() {
        let dir = TempDir::new().expect("tempdir");
        let env_project = "dglewlzugrtygzysqrce";
        std::fs::write(
            dir.path().join(format!("{env_project}.env")),
            "SUPABASE_URL=\"https://SAPI.Seagoo.Top/\"\n",
        )
        .unwrap();
        let mut tenants = BTreeMap::new();
        tenants.insert(
            env_project.to_owned(),
            host_resolution_tenant(env_project, TenantServingStatus::Active, Vec::new()),
        );
        tenants.insert(
            "abcdefghijklmnopqrst".to_owned(),
            host_resolution_tenant(
                "abcdefghijklmnopqrst",
                TenantServingStatus::Active,
                vec!["api.example.top".to_owned()],
            ),
        );
        let snap = DataPlaneSnapshot::unsigned(1, "2026-12-22T00:00:00.000Z", false, tenants);
        let key = b"snapshot-custom-host-signing-key".to_vec();
        let registry = SnapshotRegistry::new(SnapshotFileStore::new(dir.path()), key, snap)
            .with_tenants_dir(dir.path().to_path_buf());

        assert_eq!(
            registry
                .resolve_active_tenant_by_host("sapi.seagoo.top:443")
                .expect("host lookup")
                .expect("env custom domain tenant")
                .project_ref,
            env_project
        );
        assert_eq!(
            registry
                .resolve_active_tenant_by_host("API.Example.Top")
                .expect("host lookup")
                .expect("snapshot api host tenant")
                .project_ref,
            "abcdefghijklmnopqrst"
        );
    }

    #[test]
    fn host_resolution_fails_closed_for_ambiguous_and_paused_hosts() {
        let dir = TempDir::new().expect("tempdir");
        let mut tenants = BTreeMap::new();
        tenants.insert(
            "dglewlzugrtygzysqrce".to_owned(),
            host_resolution_tenant(
                "dglewlzugrtygzysqrce",
                TenantServingStatus::Active,
                vec!["sapi.seagoo.top".to_owned()],
            ),
        );
        tenants.insert(
            "abcdefghijklmnopqrst".to_owned(),
            host_resolution_tenant(
                "abcdefghijklmnopqrst",
                TenantServingStatus::Active,
                vec!["sapi.seagoo.top".to_owned()],
            ),
        );
        tenants.insert(
            "zyxwvutsrqponmlkjihg".to_owned(),
            host_resolution_tenant(
                "zyxwvutsrqponmlkjihg",
                TenantServingStatus::Paused,
                vec!["paused.example.top".to_owned()],
            ),
        );
        let snap = DataPlaneSnapshot::unsigned(1, "2026-12-22T00:00:00.000Z", false, tenants);
        let registry = SnapshotRegistry::new(
            SnapshotFileStore::new(dir.path()),
            b"snapshot-custom-host-signing-key".to_vec(),
            snap,
        );

        assert!(matches!(
            registry.resolve_active_tenant_by_host("sapi.seagoo.top"),
            Err(DataGatewayError::TenantUnavailable(_))
        ));
        assert!(matches!(
            registry.resolve_active_tenant_by_host("paused.example.top"),
            Err(DataGatewayError::TenantUnavailable(_))
        ));
    }

    #[test]
    fn snapshot_reload_syncs_ai_gateway_config_monotonically_and_protects_secrets() {
        let dir = TempDir::new().expect("tempdir");
        let key = b"snapshot-ai-sync-signing-key-32b".to_vec();
        let store = SnapshotFileStore::new(dir.path());
        let ai_state = dir.path().join("ai-state");
        let resolver = Arc::new(
            DefaultSecretResolver::default()
                .with_encryption_key("0123456789abcdef0123456789abcdef"),
        );
        let registry = Arc::new(AiGatewayRegistry::with_persist_dir_and_resolver(
            ai_state.clone(),
            resolver,
        ));
        let snapshots =
            SnapshotRegistry::new(store.clone(), key.clone(), snapshot_with_ai_config(None))
                .with_ai_gateway_registry(Arc::clone(&registry));

        let mut live = snapshot_with_ai_config(Some(json!({
            "enabled": true,
            "revision": 5,
            "rateLimitRpm": 111,
            "upstreams": [{
                "id": "up_snapshot",
                "provider": "openai",
                "apiKey": "sk-snapshot-plaintext-secret"
            }]
        })));
        store
            .publish_signed(&mut live, &key)
            .expect("publish snapshot");
        assert_eq!(snapshots.reload_from_disk().unwrap(), 1);

        let applied = registry.get_config("proj_snapshot").expect("config synced");
        assert_eq!(applied.revision, 5);
        assert_eq!(applied.rate_limit_rpm, 111);
        assert!(applied.upstreams[0].api_key.starts_with("enc:v2:"));
        let persisted =
            std::fs::read_to_string(ai_state.join("proj_snapshot.json")).expect("persisted config");
        assert!(!persisted.contains("sk-snapshot-plaintext-secret"));

        // Stale revision from an out-of-order snapshot must not overwrite newer state.
        let mut stale = snapshot_with_ai_config(Some(json!({
            "enabled": true,
            "revision": 4,
            "rateLimitRpm": 999
        })));
        stale.generation = 2;
        store
            .publish_signed(&mut stale, &key)
            .expect("publish stale snapshot");
        assert_eq!(snapshots.reload_from_disk().unwrap(), 2);
        let after_stale = registry.get_config("proj_snapshot").expect("config kept");
        assert_eq!(after_stale.revision, 5);
        assert_eq!(after_stale.rate_limit_rpm, 111);
    }
}
