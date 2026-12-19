pub mod backend_port;
pub mod l1_cache;
pub mod mem_backend;
pub mod pg_backend;
pub mod pg_ratelimit;
pub mod registry;
pub mod wire_exec;

pub use backend_port::{FixedWindowResult, TenantBackendPort, TokenBucketResult};
pub use l1_cache::{
    L1Lookup, L1StatsSnapshot, SingleflightAcquire, TenantL1Cache, TenantL1Options,
};
pub use mem_backend::InMemoryTenantBackend;
pub use pg_backend::TenantPostgresBackend;
pub use registry::{
    AggregatedL1Snapshot, CustomBackendFactory, PgredisConfig, PgredisMetricsCollector,
    TenantCacheLease, TenantCacheProjectStatus, TenantCacheRegistry, TenantCacheRegistrySnapshot,
    TenantSummary,
};
pub use wire_exec::{execute_cache_payload, execute_ratelimit_payload};

use crate::capability::is_valid_project_ref;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use thiserror::Error;
use tokio::sync::Semaphore;

pub const PGREDIS_NAMESPACE: &str = "supacloud-edge-runtime";
pub const PGREDIS_KV_TABLE: &str = "\"public\".\"supacloud_pgredis_kv\"";
pub const PGREDIS_COUNTER_TABLE: &str = "\"public\".\"supacloud_pgredis_counters\"";
pub const PGREDIS_FIXED_TABLE: &str = "\"public\".\"supacloud_pgredis_ratelimit_fixed\"";
pub const PGREDIS_SLIDING_TABLE: &str = "\"public\".\"supacloud_pgredis_ratelimit_sliding\"";
pub const PGREDIS_BUCKET_TABLE: &str = "\"public\".\"supacloud_pgredis_ratelimit_bucket\"";
pub const PGREDIS_LOCK_TABLE: &str = "\"public\".\"supacloud_distributed_locks\"";
pub const PGREDIS_IDEM_TABLE: &str = "\"public\".\"supacloud_idempotency_keys\"";
pub const PGREDIS_NOTIFY_CHANNEL: &str = "supacloud_pgredis_invalidate";
pub(crate) const BLOCK_WINDOW_START: i64 = -1;
pub(crate) const SLIDING_PRECISION_MS: i64 = 1_000;

#[derive(Debug, Error)]
pub enum PgredisError {
    #[error("{0}")]
    BadRequest(String),
    #[error("Unauthorized")]
    Unauthorized,
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Unavailable(String),
}

impl PgredisError {
    pub fn status_code(&self) -> u16 {
        match self {
            Self::BadRequest(_) => 400,
            Self::Unauthorized => 401,
            Self::NotFound(_) => 404,
            Self::Unavailable(_) => 503,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TenantDatabaseConfig {
    pub database_url: String,
    pub fingerprint: String,
}

fn validate_tenant_database_url(project_ref: &str, raw_url: &str) -> Result<String, PgredisError> {
    supacloud_runtime_core::pg_pool::validate_tenant_role_dsn(project_ref, raw_url)
        .map_err(PgredisError::Unavailable)
}
pub fn load_tenant_database_config(
    tenants_dir: &Path,
    project_ref: &str,
) -> Result<TenantDatabaseConfig, PgredisError> {
    if !is_valid_project_ref(project_ref) {
        return Err(PgredisError::NotFound(
            "Project reference is invalid".to_owned(),
        ));
    }
    let config_path = tenants_dir.join(format!("{project_ref}_pgredis.env"));
    let meta = match std::fs::symlink_metadata(&config_path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(PgredisError::NotFound(
                "Tenant pgredis configuration was not found".to_owned(),
            ));
        }
        Err(_) => {
            return Err(PgredisError::Unavailable(
                "Tenant pgredis configuration is unavailable".to_owned(),
            ));
        }
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(PgredisError::Unavailable(
            "Tenant pgredis configuration must be a regular file".to_owned(),
        ));
    }
    let content = std::fs::read_to_string(&config_path).map_err(|_| {
        PgredisError::Unavailable("Tenant pgredis configuration is unavailable".to_owned())
    })?;

    let mut database_url: Option<String> = None;
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, raw_val)) = line.split_once('=') else {
            continue;
        };
        if key != "PGREDIS_DATABASE_URL" {
            continue;
        }
        let val = raw_val.trim();
        let parsed_val = if val.starts_with('"') {
            serde_json::from_str::<String>(val).map_err(|_| {
                PgredisError::Unavailable("Tenant pgredis configuration is invalid".to_owned())
            })?
        } else {
            val.to_owned()
        };
        database_url = Some(parsed_val);
    }

    let url = database_url.ok_or_else(|| {
        PgredisError::Unavailable("Tenant pgredis database URL is missing".to_owned())
    })?;
    let validated = validate_tenant_database_url(project_ref, &url)?;
    let mut hasher = Sha256::new();
    hasher.update(content.as_bytes());
    let fingerprint = hex::encode(hasher.finalize());
    Ok(TenantDatabaseConfig {
        database_url: validated,
        fingerprint,
    })
}

pub struct DatabaseBudget {
    pub limit: usize,
    semaphore: Arc<Semaphore>,
    in_flight: AtomicUsize,
}

impl DatabaseBudget {
    pub fn new(limit: usize) -> Self {
        let bounded = limit.max(1);
        Self {
            limit: bounded,
            semaphore: Arc::new(Semaphore::new(bounded)),
            in_flight: AtomicUsize::new(0),
        }
    }

    pub fn in_flight(&self) -> usize {
        self.in_flight.load(Ordering::Relaxed)
    }

    pub async fn acquire(&self) -> Result<DatabaseBudgetPermit<'_>, PgredisError> {
        let permit = self
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| PgredisError::Unavailable("database budget closed".to_owned()))?;
        self.in_flight.fetch_add(1, Ordering::Relaxed);
        Ok(DatabaseBudgetPermit {
            budget: self,
            _permit: permit,
        })
    }
}

pub struct DatabaseBudgetPermit<'a> {
    budget: &'a DatabaseBudget,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl Drop for DatabaseBudgetPermit<'_> {
    fn drop(&mut self) {
        self.budget.in_flight.fetch_sub(1, Ordering::Relaxed);
    }
}
