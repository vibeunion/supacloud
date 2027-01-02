const DURATION_BUCKETS_MS: [f64; 10] = [0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0];
use super::*;
use crate::gateway::current_epoch_ms;
use dashmap::DashMap;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use supacloud_runtime_core::security::format_iso8601_utc_ms;

pub type CustomBackendFactory = Arc<
    dyn Fn(
            &str,
            &TenantDatabaseConfig,
            &TenantL1Options,
        ) -> Result<Arc<dyn TenantBackendPort>, PgredisError>
        + Send
        + Sync,
>;

#[derive(Default)]
struct HistogramState {
    buckets: [u64; 10],
    sum: f64,
    count: u64,
}

#[derive(Default)]
pub struct PgredisMetricsCollector {
    ops: Mutex<BTreeMap<(String, String), u64>>,
    durations: Mutex<BTreeMap<String, HistogramState>>,
    invalidations: Mutex<BTreeMap<String, u64>>,
    tx_retries: AtomicU64,
    tx_retry_exhausted: AtomicU64,
}

impl PgredisMetricsCollector {
    pub fn record_cache_op(&self, op: &str, outcome: &str, duration_ms: f64) {
        metrics::counter!("supacloud_pgredis_cache_operations_total", "op" => op.to_owned(), "outcome" => outcome.to_owned()).increment(1);
        metrics::histogram!("supacloud_pgredis_cache_duration_ms", "op" => op.to_owned())
            .record(duration_ms);
        *self
            .ops
            .lock()
            .entry((op.to_owned(), outcome.to_owned()))
            .or_insert(0) += 1;
        let mut d = self.durations.lock();
        let state = d.entry(op.to_owned()).or_default();
        state.count += 1;
        state.sum += duration_ms;
        for (idx, b) in DURATION_BUCKETS_MS.iter().enumerate() {
            if duration_ms <= *b {
                state.buckets[idx] += 1;
            }
        }
    }

    pub fn record_invalidation_publish(&self, op: &str) {
        *self.invalidations.lock().entry(op.to_owned()).or_insert(0) += 1;
    }

    pub fn record_tx_retry(&self) {
        self.tx_retries.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_tx_retry_exhausted(&self) {
        self.tx_retry_exhausted.fetch_add(1, Ordering::Relaxed);
    }

    pub fn render_prometheus(
        &self,
        snap: &TenantCacheRegistrySnapshot,
        cross_instance: bool,
        db_in_flight: usize,
        db_limit: usize,
    ) -> String {
        let mut lines = Vec::with_capacity(64);
        lines.push("# HELP supacloud_pgredis_cache_operations_total Cache data-plane operations by op and outcome.".to_owned());
        lines.push("# TYPE supacloud_pgredis_cache_operations_total counter".to_owned());
        for ((op, outcome), count) in self.ops.lock().iter() {
            lines.push(format!(
                "supacloud_pgredis_cache_operations_total{{op=\"{op}\",outcome=\"{outcome}\"}} {count}"
            ));
        }

        lines.push("# HELP supacloud_pgredis_cache_operation_duration_ms Cache operation duration in milliseconds.".to_owned());
        lines.push("# TYPE supacloud_pgredis_cache_operation_duration_ms histogram".to_owned());
        for (op, state) in self.durations.lock().iter() {
            for (idx, bucket) in DURATION_BUCKETS_MS.iter().enumerate() {
                lines.push(format!(
                    "supacloud_pgredis_cache_operation_duration_ms_bucket{{op=\"{op}\",le=\"{bucket}\"}} {}",
                    state.buckets[idx]
                ));
            }
            lines.push(format!(
                "supacloud_pgredis_cache_operation_duration_ms_bucket{{op=\"{op}\",le=\"+Inf\"}} {}",
                state.count
            ));
            lines.push(format!(
                "supacloud_pgredis_cache_operation_duration_ms_sum{{op=\"{op}\"}} {}",
                state.sum
            ));
            lines.push(format!(
                "supacloud_pgredis_cache_operation_duration_ms_count{{op=\"{op}\"}} {}",
                state.count
            ));
        }

        lines.push("# HELP supacloud_pgredis_invalidation_publishes_total Cross-instance invalidation notifications published.".to_owned());
        lines.push("# TYPE supacloud_pgredis_invalidation_publishes_total counter".to_owned());
        for (op, count) in self.invalidations.lock().iter() {
            lines.push(format!(
                "supacloud_pgredis_invalidation_publishes_total{{op=\"{op}\"}} {count}"
            ));
        }

        let l1_reads = snap.l1.hits + snap.l1.misses;
        let hit_ratio = if l1_reads == 0 {
            0.0
        } else {
            (snap.l1.hits as f64) / (l1_reads as f64)
        };
        lines.extend([
            "# HELP supacloud_pgredis_transaction_retries_total Transactions retried after a serialization failure.".to_owned(),
            "# TYPE supacloud_pgredis_transaction_retries_total counter".to_owned(),
            format!("supacloud_pgredis_transaction_retries_total {}", self.tx_retries.load(Ordering::Relaxed)),
            "# HELP supacloud_pgredis_transaction_retry_exhausted_total Transactions that exhausted serialization retries.".to_owned(),
            "# TYPE supacloud_pgredis_transaction_retry_exhausted_total counter".to_owned(),
            format!("supacloud_pgredis_transaction_retry_exhausted_total {}", self.tx_retry_exhausted.load(Ordering::Relaxed)),
            "# HELP supacloud_pgredis_cross_instance_invalidation Whether cross-instance invalidation is enabled.".to_owned(),
            "# TYPE supacloud_pgredis_cross_instance_invalidation gauge".to_owned(),
            format!("supacloud_pgredis_cross_instance_invalidation {}", usize::from(cross_instance)),
            "# HELP supacloud_pgredis_active_tenants Tenants with a live cache backend.".to_owned(),
            "# TYPE supacloud_pgredis_active_tenants gauge".to_owned(),
            format!("supacloud_pgredis_active_tenants {}", snap.active_tenants),
            "# HELP supacloud_pgredis_tenant_capacity Maximum number of tenant cache backends.".to_owned(),
            "# TYPE supacloud_pgredis_tenant_capacity gauge".to_owned(),
            format!("supacloud_pgredis_tenant_capacity {}", snap.max_tenants),
            "# HELP supacloud_pgredis_l1_max_entries Configured maximum L1 entries per tenant.".to_owned(),
            "# TYPE supacloud_pgredis_l1_max_entries gauge".to_owned(),
            format!("supacloud_pgredis_l1_max_entries {}", snap.l1.max_entries),
            "# HELP supacloud_pgredis_l1_hits L1 read hits across tenant caches currently held.".to_owned(),
            "# TYPE supacloud_pgredis_l1_hits gauge".to_owned(),
            format!("supacloud_pgredis_l1_hits {}", snap.l1.hits),
            "# HELP supacloud_pgredis_l1_misses L1 read misses across tenant caches currently held.".to_owned(),
            "# TYPE supacloud_pgredis_l1_misses gauge".to_owned(),
            format!("supacloud_pgredis_l1_misses {}", snap.l1.misses),
            "# HELP supacloud_pgredis_l1_hit_ratio L1 hit ratio across tenant caches currently held (0 when no reads).".to_owned(),
            "# TYPE supacloud_pgredis_l1_hit_ratio gauge".to_owned(),
            format!("supacloud_pgredis_l1_hit_ratio {hit_ratio}"),
            "# HELP supacloud_pgredis_l1_negative_hits Reads served from a cached L2 miss across tenant caches currently held.".to_owned(),
            "# TYPE supacloud_pgredis_l1_negative_hits gauge".to_owned(),
            format!("supacloud_pgredis_l1_negative_hits {}", snap.l1.negative_hits),
            "# HELP supacloud_pgredis_l1_inflight_reads Reads currently coalesced into an in-flight query.".to_owned(),
            "# TYPE supacloud_pgredis_l1_inflight_reads gauge".to_owned(),
            format!("supacloud_pgredis_l1_inflight_reads {}", snap.l1.inflight_reads),
            "# HELP supacloud_pgredis_l1_coalesced_reads Reads that joined an in-flight query for the same key.".to_owned(),
            "# TYPE supacloud_pgredis_l1_coalesced_reads gauge".to_owned(),
            format!("supacloud_pgredis_l1_coalesced_reads {}", snap.l1.coalesced_reads),
            "# HELP supacloud_pgredis_l1_bytes Approximate bytes held across tenant L1 caches currently held.".to_owned(),
            "# TYPE supacloud_pgredis_l1_bytes gauge".to_owned(),
            format!("supacloud_pgredis_l1_bytes {}", snap.l1.bytes),
            "# HELP supacloud_pgredis_l1_paused_tenants Tenants whose L1 is paused because the invalidation listener is unhealthy.".to_owned(),
            "# TYPE supacloud_pgredis_l1_paused_tenants gauge".to_owned(),
            format!("supacloud_pgredis_l1_paused_tenants {}", snap.l1.paused_tenants),
            "# HELP supacloud_pgredis_database_operations_in_flight Tenant database operations currently holding a budget permit.".to_owned(),
            "# TYPE supacloud_pgredis_database_operations_in_flight gauge".to_owned(),
            format!("supacloud_pgredis_database_operations_in_flight {db_in_flight}"),
            "# HELP supacloud_pgredis_database_operation_limit Aggregate database operation budget (0 means no explicit budget).".to_owned(),
            "# TYPE supacloud_pgredis_database_operation_limit gauge".to_owned(),
            format!("supacloud_pgredis_database_operation_limit {db_limit}"),
        ]);
        format!("{}\n", lines.join("\n"))
    }
}

// ─── Sharded Multi-Tenant Registry (`DashMap` + Per-Tenant Init Lock) ─────────

struct RegistryEntry {
    project_ref: String,
    fingerprint: String,
    backend: Arc<dyn TenantBackendPort>,
    leases: AtomicUsize,
    last_used_ms: AtomicU64,
    retiring: AtomicBool,
}

pub struct TenantCacheLease {
    entry: Arc<RegistryEntry>,
}

impl std::ops::Deref for TenantCacheLease {
    type Target = dyn TenantBackendPort;
    fn deref(&self) -> &Self::Target {
        &*self.entry.backend
    }
}

impl Drop for TenantCacheLease {
    fn drop(&mut self) {
        let now = current_epoch_ms();
        self.entry.last_used_ms.store(now, Ordering::Relaxed);
        let prev = self.entry.leases.fetch_sub(1, Ordering::AcqRel);
        if prev == 1 && self.entry.retiring.load(Ordering::Acquire) {
            self.entry.backend.shutdown();
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct TenantSummary {
    #[serde(rename = "projectRef")]
    pub project_ref: String,
    pub leases: usize,
    #[serde(rename = "lastUsedAt")]
    pub last_used_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AggregatedL1Snapshot {
    pub enabled: bool,
    #[serde(rename = "maxEntries")]
    pub max_entries: usize,
    #[serde(rename = "ttlMs")]
    pub ttl_ms: u64,
    pub hits: u64,
    pub misses: u64,
    #[serde(rename = "negativeHits")]
    pub negative_hits: u64,
    #[serde(rename = "inflightReads")]
    pub inflight_reads: usize,
    #[serde(rename = "coalescedReads")]
    pub coalesced_reads: u64,
    pub bytes: usize,
    #[serde(rename = "pausedTenants")]
    pub paused_tenants: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct TenantCacheRegistrySnapshot {
    #[serde(rename = "activeTenants")]
    pub active_tenants: usize,
    #[serde(rename = "maxTenants")]
    pub max_tenants: usize,
    #[serde(rename = "connectionsPerTenant")]
    pub connections_per_tenant: usize,
    pub l1: AggregatedL1Snapshot,
    pub tenants: Vec<TenantSummary>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TenantCacheProjectStatus {
    #[serde(rename = "projectRef")]
    pub project_ref: String,
    pub configured: bool,
    pub active: bool,
    #[serde(rename = "configurationCurrent")]
    pub configuration_current: bool,
    pub leases: usize,
    #[serde(rename = "lastUsedAt")]
    pub last_used_at: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PgredisConfig {
    pub tenants_dir: PathBuf,
    pub signing_secret: String,
    pub admin_token: String,
    pub capability_max_ttl_ms: u64,
    pub max_value_bytes: usize,
    pub max_ttl_ms: u64,
    pub max_keys_per_request: usize,
    pub max_tenants: usize,
    pub connections_per_tenant: usize,
    pub tenant_idle_ms: u64,
    pub cross_instance_invalidation: bool,
    pub max_total_connections: Option<usize>,
    pub l1: TenantL1Options,
}

impl PgredisConfig {
    pub fn from_env(fallback_internal_token: Option<&str>) -> Self {
        let signing_secret = std::env::var("PGREDIS_RUNTIME_INTERNAL_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| fallback_internal_token.map(str::to_owned))
            .unwrap_or_default();
        let admin_token = std::env::var("PGREDIS_RUNTIME_ADMIN_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| signing_secret.clone());
        let single_instance = std::env::var("PGREDIS_RUNTIME_SINGLE_INSTANCE")
            .ok()
            .is_some_and(|v| {
                matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
            });
        Self {
            tenants_dir: PathBuf::from(
                std::env::var("PGREDIS_RUNTIME_TENANTS_DIR")
                    .unwrap_or_else(|_| "/etc/supabase/pgredis-tenants".to_owned()),
            ),
            signing_secret,
            admin_token,
            capability_max_ttl_ms: std::env::var("PGREDIS_RUNTIME_CAPABILITY_MAX_TTL_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(600_000),
            max_value_bytes: std::env::var("PGREDIS_RUNTIME_MAX_VALUE_BYTES")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(1_048_576),
            max_ttl_ms: std::env::var("PGREDIS_RUNTIME_MAX_TTL_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(86_400_000 * 30),
            max_keys_per_request: std::env::var("PGREDIS_RUNTIME_MAX_KEYS_PER_REQUEST")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(100),
            max_tenants: std::env::var("PGREDIS_RUNTIME_MAX_TENANTS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(128),
            connections_per_tenant: std::env::var("PGREDIS_RUNTIME_CONNECTIONS_PER_TENANT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(2),
            tenant_idle_ms: std::env::var("PGREDIS_RUNTIME_TENANT_IDLE_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(300_000),
            cross_instance_invalidation: !single_instance,
            max_total_connections: std::env::var("PGREDIS_RUNTIME_MAX_TOTAL_CONNECTIONS")
                .ok()
                .and_then(|v| v.parse().ok()),
            l1: TenantL1Options {
                max_entries: std::env::var("PGREDIS_RUNTIME_L1_MAX_ENTRIES")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(2_000),
                ttl_ms: std::env::var("PGREDIS_RUNTIME_L1_TTL_MS")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(30_000),
                negative_ttl_ms: std::env::var("PGREDIS_RUNTIME_L1_NEGATIVE_TTL_MS")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0),
                max_bytes: std::env::var("PGREDIS_RUNTIME_L1_MAX_BYTES")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(16 * 1024 * 1024),
                max_entry_bytes: std::env::var("PGREDIS_RUNTIME_L1_MAX_ENTRY_BYTES")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(256 * 1024),
            },
        }
    }
}

pub struct TenantCacheRegistry {
    pub config: PgredisConfig,
    raw_pools: supacloud_runtime_core::pg_pool::TenantPgPoolRegistry,
    pub metrics: Arc<PgredisMetricsCollector>,
    pub budget: Option<Arc<DatabaseBudget>>,
    entries: DashMap<String, Arc<RegistryEntry>>,
    init_locks: DashMap<String, Arc<tokio::sync::Mutex<()>>>,
    evict_lock: Mutex<()>,
    reserved_slots: AtomicUsize,
    custom_factory: Option<CustomBackendFactory>,
    cluster_mesh:
        parking_lot::RwLock<Option<Arc<supacloud_runtime_core::cluster_mesh::PeerMeshNode>>>,
}

impl TenantCacheRegistry {
    pub fn new(config: PgredisConfig, custom_factory: Option<CustomBackendFactory>) -> Self {
        let budget = config
            .max_total_connections
            .map(|limit| Arc::new(DatabaseBudget::new(limit)));
        let raw_pools = supacloud_runtime_core::pg_pool::TenantPgPoolRegistry::new(
            config.max_tenants as u64,
            config.connections_per_tenant.max(2),
            std::time::Duration::from_millis(config.tenant_idle_ms),
        );
        Self {
            config,
            raw_pools,
            metrics: Arc::new(PgredisMetricsCollector::default()),
            budget,
            entries: DashMap::new(),
            init_locks: DashMap::new(),
            evict_lock: Mutex::new(()),
            reserved_slots: AtomicUsize::new(0),
            custom_factory,
            cluster_mesh: parking_lot::RwLock::new(None),
        }
    }

    fn bind_backend_to_mesh(&self, project_ref: &str, backend: &Arc<dyn TenantBackendPort>) {
        if let Some(mesh) = self.cluster_mesh.read().as_ref().cloned() {
            let pref = project_ref.to_owned();
            backend.set_cluster_invalidation_hook(Arc::new(move |payload: &str| {
                if !mesh.is_single_node() {
                    mesh.broadcast(
                        supacloud_runtime_core::cluster_mesh::MeshChannel::PgredisInvalidate,
                        Some(&pref),
                        "pgredis",
                        bytes::Bytes::copy_from_slice(payload.as_bytes()),
                    );
                }
            }));
        }
    }

    pub fn apply_cluster_invalidation(&self, project_ref: &str, payload: &str) -> bool {
        if let Some(entry) = self.entries.get(project_ref) {
            if !entry.retiring.load(Ordering::Acquire) {
                return entry.backend.apply_invalidation_payload(payload);
            }
        }
        false
    }

    pub fn attach_cluster_mesh(
        self: &Arc<Self>,
        mesh: Arc<supacloud_runtime_core::cluster_mesh::PeerMeshNode>,
    ) {
        let weak = Arc::downgrade(self);
        mesh.on_receive(move |env| {
            if env.channel != supacloud_runtime_core::cluster_mesh::MeshChannel::PgredisInvalidate {
                return;
            }
            let Some(reg) = weak.upgrade() else {
                return;
            };
            let Some(project_ref) = env.tenant_id.as_deref() else {
                return;
            };
            if let Ok(payload_str) = std::str::from_utf8(&env.payload) {
                reg.apply_cluster_invalidation(project_ref, payload_str);
            }
        });
        *self.cluster_mesh.write() = Some(mesh);
        for item in self.entries.iter() {
            self.bind_backend_to_mesh(item.key(), &item.value().backend);
        }
    }

    pub fn in_memory_for_test(config: PgredisConfig) -> Self {
        let factory: CustomBackendFactory = Arc::new(|_ref, _db_cfg, l1_opts| {
            let backend: Arc<dyn TenantBackendPort> = InMemoryTenantBackend::new(l1_opts.clone());
            Ok(backend)
        });
        Self::new(config, Some(factory))
    }

    pub async fn checkout_raw_tenant_pool(
        &self,
        project_ref: &str,
    ) -> Option<deadpool_postgres::Pool> {
        if self.custom_factory.is_some() {
            return self
                .acquire(project_ref)
                .await
                .ok()
                .and_then(|lease| lease.raw_pg_pool());
        }
        let cfg = load_tenant_database_config(&self.config.tenants_dir, project_ref).ok()?;
        self.raw_pools
            .get_or_init_pool(project_ref, &cfg.database_url, &cfg.fingerprint)
            .await
            .ok()
    }

    pub async fn active_count(&self) -> usize {
        self.entries.len()
    }

    fn sweep_idle_entries(&self, now_ms: u64) {
        let cutoff = now_ms.saturating_sub(self.config.tenant_idle_ms);
        let idle_refs: Vec<String> = self
            .entries
            .iter()
            .filter_map(|item| {
                let entry = item.value();
                if entry.leases.load(Ordering::Acquire) == 0
                    && entry.last_used_ms.load(Ordering::Relaxed) <= cutoff
                {
                    Some(item.key().clone())
                } else {
                    None
                }
            })
            .collect();
        for k in idle_refs {
            if let Some((_, retired)) = self.entries.remove_if(&k, |_, entry| {
                entry.leases.load(Ordering::Acquire) == 0
                    && entry.last_used_ms.load(Ordering::Relaxed) <= cutoff
            }) {
                retired.retiring.store(true, Ordering::Release);
                retired.backend.shutdown();
            }
        }
    }

    pub async fn acquire(&self, project_ref: &str) -> Result<TenantCacheLease, PgredisError> {
        let now_ms = current_epoch_ms();
        let db_cfg = load_tenant_database_config(&self.config.tenants_dir, project_ref)?;
        self.sweep_idle_entries(now_ms);

        // Sharded fast path: zero global lock on warm tenant hits!
        if let Some(existing) = self.entries.get(project_ref) {
            if existing.fingerprint == db_cfg.fingerprint
                && !existing.retiring.load(Ordering::Acquire)
            {
                existing.leases.fetch_add(1, Ordering::AcqRel);
                existing.last_used_ms.store(now_ms, Ordering::Relaxed);
                return Ok(TenantCacheLease {
                    entry: Arc::clone(existing.value()),
                });
            }
        }

        // Per-tenant cold-init mutex so slow TCP/TLS handshakes for Tenant A never stall Tenant B!
        let tenant_lock = self
            .init_locks
            .entry(project_ref.to_owned())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone();
        let _init_guard = tenant_lock.lock().await;

        if let Some(existing) = self.entries.get(project_ref) {
            if existing.fingerprint == db_cfg.fingerprint
                && !existing.retiring.load(Ordering::Acquire)
            {
                existing.leases.fetch_add(1, Ordering::AcqRel);
                existing.last_used_ms.store(now_ms, Ordering::Relaxed);
                return Ok(TenantCacheLease {
                    entry: Arc::clone(existing.value()),
                });
            }
        }

        if let Some((_, old)) = self.entries.remove(project_ref) {
            old.retiring.store(true, Ordering::Release);
            if old.leases.load(Ordering::Acquire) == 0 {
                old.backend.shutdown();
            }
        }

        {
            let _evict = self.evict_lock.lock();
            while self
                .entries
                .len()
                .saturating_add(self.reserved_slots.load(Ordering::Acquire))
                >= self.config.max_tenants
            {
                let oldest = self
                    .entries
                    .iter()
                    .filter(|item| item.value().leases.load(Ordering::Acquire) == 0)
                    .min_by_key(|item| item.value().last_used_ms.load(Ordering::Relaxed))
                    .map(|item| item.key().clone());
                let Some(victim_key) = oldest else {
                    return Err(PgredisError::Unavailable(
                        "pgredis runtime tenant capacity is temporarily exhausted".to_owned(),
                    ));
                };
                if let Some((_, victim)) = self
                    .entries
                    .remove_if(&victim_key, |_, e| e.leases.load(Ordering::Acquire) == 0)
                {
                    victim.retiring.store(true, Ordering::Release);
                    victim.backend.shutdown();
                }
            }
            // Reserve the slot under the eviction lock before any await so concurrent
            // cold starts cannot all pass the capacity check and over-fill the registry.
            self.reserved_slots.fetch_add(1, Ordering::AcqRel);
        }

        let backend_result: Result<Arc<dyn TenantBackendPort>, PgredisError> =
            if let Some(factory) = &self.custom_factory {
                factory(project_ref, &db_cfg, &self.config.l1)
            } else {
                match TenantPostgresBackend::connect(
                    db_cfg.database_url.clone(),
                    self.config.connections_per_tenant,
                    self.config.l1.clone(),
                    self.config.cross_instance_invalidation,
                    self.budget.clone(),
                    self.metrics.clone(),
                )
                .await
                {
                    Ok(backend) => {
                        let backend: Arc<dyn TenantBackendPort> = backend;
                        Ok(backend)
                    }
                    Err(err) => Err(err),
                }
            };
        let backend = match backend_result {
            Ok(backend) => backend,
            Err(err) => {
                self.reserved_slots.fetch_sub(1, Ordering::AcqRel);
                return Err(err);
            }
        };

        self.bind_backend_to_mesh(project_ref, &backend);

        let entry = Arc::new(RegistryEntry {
            project_ref: project_ref.to_owned(),
            fingerprint: db_cfg.fingerprint,
            backend,
            leases: AtomicUsize::new(1),
            last_used_ms: AtomicU64::new(now_ms),
            retiring: AtomicBool::new(false),
        });
        self.entries
            .insert(project_ref.to_owned(), Arc::clone(&entry));
        self.reserved_slots.fetch_sub(1, Ordering::AcqRel);
        Ok(TenantCacheLease { entry })
    }

    pub async fn snapshot(&self) -> TenantCacheRegistrySnapshot {
        let mut hits = 0_u64;
        let mut misses = 0_u64;
        let mut negative_hits = 0_u64;
        let mut inflight_reads = 0_usize;
        let mut coalesced_reads = 0_u64;
        let mut bytes = 0_usize;
        let mut paused_tenants = 0_usize;
        let mut tenants = Vec::with_capacity(self.entries.len());
        for item in self.entries.iter() {
            let entry = item.value();
            let s = entry.backend.l1_stats();
            hits += s.hits;
            misses += s.misses;
            negative_hits += s.negative_hits;
            inflight_reads += s.inflight_reads;
            coalesced_reads += s.coalesced_reads;
            bytes += s.bytes;
            if s.paused {
                paused_tenants += 1;
            }
            tenants.push(TenantSummary {
                project_ref: entry.project_ref.clone(),
                leases: entry.leases.load(Ordering::Acquire),
                last_used_at: format_iso8601_utc_ms(entry.last_used_ms.load(Ordering::Relaxed)),
            });
        }
        tenants.sort_by(|a, b| a.project_ref.cmp(&b.project_ref));
        TenantCacheRegistrySnapshot {
            active_tenants: tenants.len(),
            max_tenants: self.config.max_tenants,
            connections_per_tenant: self.config.connections_per_tenant,
            l1: AggregatedL1Snapshot {
                enabled: true,
                max_entries: self.config.l1.max_entries,
                ttl_ms: self.config.l1.ttl_ms,
                hits,
                misses,
                negative_hits,
                inflight_reads,
                coalesced_reads,
                bytes,
                paused_tenants,
            },
            tenants,
        }
    }

    pub async fn project_status(
        &self,
        project_ref: &str,
    ) -> Result<TenantCacheProjectStatus, PgredisError> {
        let cfg = match load_tenant_database_config(&self.config.tenants_dir, project_ref) {
            Ok(c) => c,
            Err(PgredisError::NotFound(_)) => {
                return Ok(TenantCacheProjectStatus {
                    project_ref: project_ref.to_owned(),
                    configured: false,
                    active: false,
                    configuration_current: false,
                    leases: 0,
                    last_used_at: None,
                });
            }
            Err(other) => return Err(other),
        };
        let entry = self.entries.get(project_ref);
        Ok(TenantCacheProjectStatus {
            project_ref: project_ref.to_owned(),
            configured: true,
            active: entry.is_some(),
            configuration_current: entry
                .as_ref()
                .is_none_or(|e| e.fingerprint == cfg.fingerprint),
            leases: entry
                .as_ref()
                .map_or(0, |e| e.leases.load(Ordering::Acquire)),
            last_used_at: entry
                .as_ref()
                .map(|e| format_iso8601_utc_ms(e.last_used_ms.load(Ordering::Relaxed))),
        })
    }

    pub async fn sweep_expired(&self, limit: i64) -> usize {
        let entries: Vec<Arc<RegistryEntry>> =
            self.entries.iter().map(|i| Arc::clone(i.value())).collect();
        let mut total = 0;
        for entry in entries {
            if entry.retiring.load(Ordering::Acquire) {
                continue;
            }
            if let Ok(n) = entry.backend.cleanup_expired(limit).await {
                total += n;
            }
        }
        total
    }
}
