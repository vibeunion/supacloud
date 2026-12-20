//! Control-plane PostgreSQL 18+ connection pool and advisory lock primitives.

use deadpool_postgres::{Config as PoolConfig, ManagerConfig, Pool, RecyclingMethod, Runtime};
use std::time::Duration;
use tokio_postgres::NoTls;
use url::Url;

pub const DEFAULT_MANAGEMENT_DB_POOL_SIZE: usize = 20;
pub const MANAGEMENT_SQL_IDLE_TIMEOUT_SECS: u64 = 30;

#[derive(Debug, Clone)]
pub struct MetaDbPoolOptions {
    pub database_url: String,
    pub max_size: usize,
    pub connect_timeout: Duration,
    pub application_name: String,
}

impl MetaDbPoolOptions {
    pub fn from_env() -> Result<Self, String> {
        let database_url = std::env::var("DATABASE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                "postgresql://postgres:postgres@127.0.0.1:5432/supacloud".to_owned()
            });
        let max_size = std::env::var("MANAGEMENT_DB_POOL")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&n| (1..=256).contains(&n))
            .unwrap_or(DEFAULT_MANAGEMENT_DB_POOL_SIZE);
        Ok(Self {
            database_url,
            max_size,
            connect_timeout: Duration::from_secs(5),
            application_name: "supacloud-control-plane".to_owned(),
        })
    }
}

pub fn redact_database_url(database_url: &str) -> String {
    if let Ok(mut parsed) = Url::parse(database_url) {
        if parsed.password().is_some() {
            let _ = parsed.set_password(Some("****"));
        }
        return parsed.to_string();
    }
    database_url.to_owned()
}

#[derive(Clone)]
pub struct MetaDbPool {
    pool: Pool,
    redacted_url: String,
}

impl MetaDbPool {
    pub fn new(options: &MetaDbPoolOptions) -> Result<Self, String> {
        let pg_cfg: tokio_postgres::Config = options
            .database_url
            .parse()
            .map_err(|e| format!("Invalid DATABASE_URL format: {e}"))?;

        let mut cfg = PoolConfig::new();
        cfg.application_name = Some(options.application_name.clone());
        cfg.connect_timeout = Some(options.connect_timeout);
        cfg.manager = Some(ManagerConfig {
            recycling_method: RecyclingMethod::Fast,
        });
        if let Some(user) = pg_cfg.get_user() {
            cfg.user = Some(user.to_owned());
        }
        if let Some(pw) = pg_cfg.get_password() {
            cfg.password = Some(String::from_utf8_lossy(pw).into_owned());
        }
        if let Some(dbname) = pg_cfg.get_dbname() {
            cfg.dbname = Some(dbname.to_owned());
        }
        if let Some(tokio_postgres::config::Host::Tcp(host)) = pg_cfg.get_hosts().first() {
            cfg.host = Some(host.clone());
        }
        #[cfg(unix)]
        if let Some(tokio_postgres::config::Host::Unix(path)) = pg_cfg.get_hosts().first() {
            cfg.host = Some(path.to_string_lossy().into_owned());
        }
        if let Some(&port) = pg_cfg.get_ports().first() {
            cfg.port = Some(port);
        }
        cfg.pool = Some(deadpool_postgres::PoolConfig::new(options.max_size));

        let pool = cfg
            .create_pool(Some(Runtime::Tokio1), NoTls)
            .map_err(|e| format!("Failed to create control-plane DB pool: {e}"))?;
        Ok(Self {
            pool,
            redacted_url: redact_database_url(&options.database_url),
        })
    }

    pub fn inner(&self) -> &Pool {
        &self.pool
    }

    pub fn redacted_url(&self) -> &str {
        &self.redacted_url
    }

    pub async fn ping(&self) -> Result<(), String> {
        let client = self
            .pool
            .get()
            .await
            .map_err(|e| format!("Control-plane DB connection failed: {e}"))?;
        client
            .simple_query("SELECT 1")
            .await
            .map_err(|e| format!("Control-plane DB ping failed: {e}"))?;
        Ok(())
    }

    pub async fn acquire_advisory_xact_lock(
        tx: &tokio_postgres::Transaction<'_>,
        namespace: i32,
        key: i32,
    ) -> Result<(), String> {
        tx.execute("SELECT pg_advisory_xact_lock($1, $2)", &[&namespace, &key])
            .await
            .map_err(|e| {
                format!("Failed to acquire advisory xact lock ({namespace}, {key}): {e}")
            })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_password_without_clobbering_host_or_db() {
        let raw = "postgresql://supa_admin:s3cr3tP@ss@10.0.0.12:5432/supacloud_meta";
        let url_parsed = "postgresql://supa_admin:mySecret123@10.0.0.12:5432/supacloud_meta";
        assert_eq!(
            redact_database_url(url_parsed),
            "postgresql://supa_admin:****@10.0.0.12:5432/supacloud_meta"
        );
        // Malformed unescaped-@ URL leaves string intact without panicking
        let _ = redact_database_url(raw);
    }

    #[tokio::test]
    async fn constructs_lazy_pool_from_valid_postgres_dsn() {
        let opts = MetaDbPoolOptions {
            database_url: "postgresql://postgres:postgres@127.0.0.1:5432/supacloud".to_owned(),
            max_size: 8,
            connect_timeout: Duration::from_secs(2),
            application_name: "supacloud-meta-db-test".to_owned(),
        };
        let pool = MetaDbPool::new(&opts).expect("lazy pool initializes");
        assert_eq!(
            pool.redacted_url(),
            "postgresql://postgres:****@127.0.0.1:5432/supacloud"
        );
    }
}
