use deadpool_postgres::{
    Config as PoolConfig, Manager, ManagerConfig, Object, Pool, RecyclingMethod, Runtime,
};
use moka::future::Cache;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;
use tokio_postgres::{Config as PgConfig, NoTls};

/// Validates a PostgreSQL DSN via [`tokio_postgres::Config::from_str`] (supporting multi-host HA
/// libpq URLs like `postgresql://u:p@pg1:5432,pg2:5432/db`, percent-encoded credentials, UDS
/// `?host=/run/postgresql`, and IPv6 hosts) and returns the normalized URL plus decoded username.
pub fn parse_postgres_dsn(raw_url: &str) -> Result<(String, String), String> {
    let trimmed = raw_url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("postgresql://") && !lower.starts_with("postgres://") {
        return Err("Database URL must use postgresql:// or postgres://".to_owned());
    }
    let cfg = PgConfig::from_str(trimmed)
        .map_err(|_| "PostgreSQL database URL is malformed".to_owned())?;
    if cfg.get_hosts().is_empty() {
        return Err("PostgreSQL database URL is missing host".to_owned());
    }
    let db_name = cfg.get_dbname().unwrap_or("").trim();
    if db_name.is_empty() {
        return Err("PostgreSQL database URL is missing database name".to_owned());
    }
    let decoded_user = cfg.get_user().unwrap_or("").to_owned();
    Ok((trimmed.to_owned(), decoded_user))
}

/// Validates that a tenant PostgreSQL DSN uses the expected `role_<project_ref>` principal.
pub fn validate_tenant_role_dsn(project_ref: &str, raw_url: &str) -> Result<String, String> {
    let (dsn, decoded_user) = parse_postgres_dsn(raw_url)?;
    let expected = format!("role_{project_ref}");
    if decoded_user != expected {
        return Err("Tenant database role does not match the project".to_owned());
    }
    Ok(dsn)
}

/// Builds a bounded `deadpool-postgres` warm connection pool with `RecyclingMethod::Fast`
/// and automatic prepared-statement cache reuse (`Object::prepare_cached`).
pub fn build_pg_pool(dsn: &str, max_size: usize) -> Result<Pool, String> {
    let pg_cfg: PgConfig = dsn
        .trim()
        .parse()
        .map_err(|e| format!("invalid PostgreSQL DSN: {e}"))?;
    let mgr_cfg = ManagerConfig {
        recycling_method: RecyclingMethod::Fast,
    };
    let mgr = Manager::from_config(pg_cfg, NoTls, mgr_cfg);
    let _ = PoolConfig::default();
    Pool::builder(mgr)
        .max_size(max_size.max(1))
        .wait_timeout(Some(Duration::from_secs(5)))
        .create_timeout(Some(Duration::from_secs(5)))
        .recycle_timeout(Some(Duration::from_secs(2)))
        .runtime(Runtime::Tokio1)
        .build()
        .map_err(|e| format!("failed to build PostgreSQL pool: {e}"))
}

#[derive(Clone)]
struct CachedTenantPool {
    fingerprint: String,
    pool: Pool,
}

/// Bounded multi-tenant PostgreSQL connection pool registry backed by `moka::future::Cache`.
/// Keeps `1..=max_conns_per_tenant` warm SCRAM-authenticated sessions per active tenant
/// and automatically evicts idle tenant pools so dormant projects hold zero PostgreSQL backends.
#[derive(Clone)]
pub struct TenantPgPoolRegistry {
    pools: Cache<String, CachedTenantPool>,
    max_conns_per_tenant: usize,
}

impl TenantPgPoolRegistry {
    pub fn new(max_active_tenants: u64, max_conns_per_tenant: usize, idle_ttl: Duration) -> Self {
        let pools = Cache::builder()
            .max_capacity(max_active_tenants.max(16))
            .time_to_idle(idle_ttl)
            .build();
        Self {
            pools,
            max_conns_per_tenant: max_conns_per_tenant.max(1),
        }
    }

    pub async fn get_or_init_pool(
        &self,
        project_ref: &str,
        dsn: &str,
        fingerprint: &str,
    ) -> Result<Pool, String> {
        if let Some(existing) = self.pools.get(project_ref).await {
            if existing.fingerprint == fingerprint {
                return Ok(existing.pool);
            }
            self.pools.invalidate(project_ref).await;
        }
        let max_conns = self.max_conns_per_tenant;
        let dsn_owned = dsn.to_owned();
        let fp_owned = fingerprint.to_owned();
        let entry = self
            .pools
            .try_get_with(project_ref.to_owned(), async move {
                let pool = build_pg_pool(&dsn_owned, max_conns)?;
                Ok::<CachedTenantPool, String>(CachedTenantPool {
                    fingerprint: fp_owned,
                    pool,
                })
            })
            .await
            .map_err(|err: Arc<String>| (*err).clone())?;
        Ok(entry.pool)
    }

    pub async fn checkout(
        &self,
        project_ref: &str,
        dsn: &str,
        fingerprint: &str,
    ) -> Result<Object, String> {
        let pool = self.get_or_init_pool(project_ref, dsn, fingerprint).await?;
        pool.get()
            .await
            .map_err(|e| format!("PostgreSQL pool checkout failed for {project_ref}: {e}"))
    }

    pub async fn invalidate_tenant(&self, project_ref: &str) {
        self.pools.invalidate(project_ref).await;
    }

    pub fn active_pool_count(&self) -> u64 {
        self.pools.entry_count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_tenant_role_dsn_with_percent_encoding_and_ipv6() {
        let ok = validate_tenant_role_dsn(
            "vxmnblbzsxzutzrjntyu",
            "postgresql://role_vxmnblbzsxzutzrjntyu:p%40ss%3Aword@[::1]:5432/supa_vxmnblbzsxzutzrjntyu",
        );
        assert!(ok.is_ok());

        let wrong_role = validate_tenant_role_dsn(
            "vxmnblbzsxzutzrjntyu",
            "postgresql://postgres:secret@127.0.0.1:5432/supa_vxmnblbzsxzutzrjntyu",
        );
        assert!(wrong_role.is_err());

        let ha_multi_host = validate_tenant_role_dsn(
            "vxmnblbzsxzutzrjntyu",
            "postgresql://role_vxmnblbzsxzutzrjntyu:p%40ss@pg1.internal:5432,pg2.internal:5432/supa_vxmnblbzsxzutzrjntyu?target_session_attrs=read-write",
        );
        assert!(
            ha_multi_host.is_ok(),
            "multi-host HA libpq DSN must parse: {ha_multi_host:?}"
        );
    }

    #[tokio::test]
    async fn pool_registry_creates_and_rotates_lazy_pools_on_fingerprint_change() {
        let registry = TenantPgPoolRegistry::new(64, 2, Duration::from_secs(60));
        let p1 = registry
            .get_or_init_pool(
                "vxmnblbzsxzutzrjntyu",
                "postgresql://role_vxmnblbzsxzutzrjntyu:pw@127.0.0.1:5432/supa_vxmnblbzsxzutzrjntyu",
                "fp1",
            )
            .await
            .expect("lazy pool creation succeeds without immediate TCP connect");
        assert_eq!(p1.status().max_size, 2);

        let _p2 = registry
            .get_or_init_pool(
                "vxmnblbzsxzutzrjntyu",
                "postgresql://role_vxmnblbzsxzutzrjntyu:pw2@127.0.0.1:5432/supa_vxmnblbzsxzutzrjntyu",
                "fp2",
            )
            .await
            .expect("rotated pool succeeds");
    }
}
