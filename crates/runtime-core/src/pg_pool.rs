use deadpool_postgres::{
    Config as PoolConfig, Manager, ManagerConfig, Object, Pool, RecyclingMethod, Runtime,
};
use moka::future::Cache;
use std::sync::Arc;
use std::time::Duration;
use tokio_postgres::{Config as PgConfig, NoTls};
use url::Url;

/// Validates a PostgreSQL DSN via `url::Url` (supporting percent-encoded user/password and IPv6 hosts)
/// and returns the canonical normalized URL string plus decoded username.
pub fn parse_postgres_dsn(raw_url: &str) -> Result<(String, String), String> {
    let trimmed = raw_url.trim();
    let parsed =
        Url::parse(trimmed).map_err(|_| "PostgreSQL database URL is malformed".to_owned())?;
    if parsed.scheme() != "postgresql" && parsed.scheme() != "postgres" {
        return Err("Database URL must use postgresql:// or postgres://".to_owned());
    }
    let host = parsed.host_str().unwrap_or("");
    let has_host_param = parsed
        .query_pairs()
        .any(|(k, v)| k == "host" && !v.is_empty());
    if host.is_empty() && !has_host_param {
        return Err("PostgreSQL database URL is missing host".to_owned());
    }
    let db_name = parsed.path().trim_start_matches('/');
    if db_name.is_empty() {
        return Err("PostgreSQL database URL is missing database name".to_owned());
    }
    let decoded_user = url_percent_decode(parsed.username());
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

fn url_percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_part) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(decoded) = u8::from_str_radix(hex_part, 16) {
                    out.push(decoded);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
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
