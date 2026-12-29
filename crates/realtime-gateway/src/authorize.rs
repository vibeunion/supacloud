//! Private-channel authorization for the Rust Realtime gateway.
//!
//! Upstream Realtime authorizes a `private` channel against row-level security
//! on `realtime.messages`: a SELECT policy decides whether the subscriber may
//! read the topic and an INSERT policy decides whether it may broadcast on it.
//! The Lite core performs the same probe through its host adapter; this module
//! is the equivalent for the full gateway, which owns the tenant database.
//!
//! The probe runs inside a transaction that always rolls back, so the sentinel
//! rows never persist.

use moka::sync::Cache;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;
use std::time::Duration;
use supacloud_runtime_core::pg_pool::TenantPgPoolRegistry;

use crate::postgres::ENSURE_MESSAGE_PARTITIONS_SQL;
use crate::tenant::TenantConfig;

/// Result of the `realtime.messages` RLS probe.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PrivateAuthorization {
    /// A SELECT policy lets the subscriber receive the topic.
    pub read: bool,
    /// An INSERT policy lets the subscriber broadcast on the topic.
    pub write: bool,
}

impl PrivateAuthorization {
    pub const DENIED: Self = Self {
        read: false,
        write: false,
    };
}

const SEED_PROBE: &str = "\
INSERT INTO realtime.messages (topic, extension, event, payload, private)
VALUES ($1, 'broadcast', 'authz', '{}'::jsonb, true)";

const SET_SUBSCRIBER: &str = "\
SELECT set_config('role', $1, true),
       set_config('request.jwt.claims', $2, true),
       set_config('request.jwt.claim.role', $1, true),
       set_config('request.jwt.claim.sub', $3, true),
       set_config('realtime.topic', $4, true)";

const READ_PROBE: &str = "SELECT count(*)::bigint FROM realtime.messages WHERE topic = $1";

const WRITE_PROBE: &str = "\
INSERT INTO realtime.messages (topic, extension, event, payload, private)
VALUES ($1, 'broadcast', 'authz-w', '{}'::jsonb, true)";

const PARTITION_REFRESH_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const MAX_AUTHZ_TENANT_POOLS: u64 = 256;
const AUTHZ_POOL_MAX_SIZE: usize = 4;

/// Tenants created before the partition bootstrap may still have a partitioned
/// `realtime.messages` without any child tables. Ensure them on first private
/// join instead of waiting for the CDC listener's six-hour refresh.
static PARTITION_REFRESH: OnceLock<Cache<String, ()>> = OnceLock::new();
static AUTHZ_POOLS: OnceLock<TenantPgPoolRegistry> = OnceLock::new();
static AUTHZ_EVICTION_GEN: OnceLock<Cache<String, u64>> = OnceLock::new();

fn authz_pools() -> &'static TenantPgPoolRegistry {
    AUTHZ_POOLS.get_or_init(|| {
        TenantPgPoolRegistry::new(
            MAX_AUTHZ_TENANT_POOLS,
            AUTHZ_POOL_MAX_SIZE,
            Duration::from_secs(300),
        )
    })
}

fn partition_refresh_cache() -> &'static Cache<String, ()> {
    PARTITION_REFRESH.get_or_init(|| {
        Cache::builder()
            .max_capacity(MAX_AUTHZ_TENANT_POOLS * 2)
            .time_to_live(PARTITION_REFRESH_INTERVAL)
            .build()
    })
}

fn eviction_gen_cache() -> &'static Cache<String, u64> {
    AUTHZ_EVICTION_GEN.get_or_init(|| {
        Cache::builder()
            .max_capacity(MAX_AUTHZ_TENANT_POOLS * 4)
            .time_to_idle(Duration::from_secs(3600))
            .build()
    })
}

fn tenant_conn_dsn_and_fingerprint(tenant: &TenantConfig) -> (String, String) {
    let enc_user = utf8_percent_encode(&tenant.db_user, NON_ALPHANUMERIC);
    let enc_pw = utf8_percent_encode(&tenant.db_password, NON_ALPHANUMERIC);
    let db_name = if tenant.db_name.trim().is_empty() {
        "postgres"
    } else {
        tenant.db_name.trim()
    };
    let enc_db = utf8_percent_encode(db_name, NON_ALPHANUMERIC);
    let dsn = if tenant.db_host.starts_with('/') {
        let enc_host = utf8_percent_encode(&tenant.db_host, NON_ALPHANUMERIC);
        format!(
            "postgresql://{enc_user}:{enc_pw}@localhost:{}/{enc_db}?host={enc_host}",
            tenant.db_port
        )
    } else if tenant.db_host.contains(':') && !tenant.db_host.starts_with('[') {
        format!(
            "postgresql://{enc_user}:{enc_pw}@[{}]:{}/{enc_db}",
            tenant.db_host, tenant.db_port
        )
    } else {
        format!(
            "postgresql://{enc_user}:{enc_pw}@{}:{}/{enc_db}",
            tenant.db_host, tenant.db_port
        )
    };

    let gen = eviction_gen_cache().get(&tenant.id).unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(dsn.as_bytes());
    hasher.update(b":");
    hasher.update(gen.to_le_bytes());
    let fp = format!("{:x}", hasher.finalize());
    (dsn, fp)
}

pub fn evict_tenant_authz_pool(tenant_id: &str) {
    let next_gen = eviction_gen_cache()
        .get(tenant_id)
        .unwrap_or(0)
        .wrapping_add(1);
    eviction_gen_cache().insert(tenant_id.to_owned(), next_gen);
    partition_refresh_cache().invalidate(tenant_id);
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let id = tenant_id.to_owned();
        handle.spawn(async move {
            authz_pools().invalidate_tenant(&id).await;
        });
    }
}

async fn ensure_message_partitions(client: &tokio_postgres::Client, tenant_id: &str) {
    let refresh = partition_refresh_cache();
    if refresh.get(tenant_id).is_some() {
        return;
    }
    match client.batch_execute(ENSURE_MESSAGE_PARTITIONS_SQL).await {
        Ok(()) => {
            refresh.insert(tenant_id.to_owned(), ());
        }
        Err(error) => {
            tracing::debug!(tenant = %tenant_id, %error, "Could not ensure realtime.messages partitions");
        }
    }
}

/// Probe `realtime.messages` as the subscriber's role and claims.
///
/// A missing `realtime` schema or an unreachable database denies access; a
/// private channel must not fail open.
pub async fn authorize_private(
    tenant: &TenantConfig,
    topic: &str,
    role: &str,
    claims: &Value,
) -> Result<PrivateAuthorization, String> {
    let (dsn, fp) = tenant_conn_dsn_and_fingerprint(tenant);
    let mut client = authz_pools()
        .checkout(&tenant.id, &dsn, &fp)
        .await
        .map_err(|error| format!("private channel authorization connection failed: {error}"))?;

    ensure_message_partitions(&client, &tenant.id).await;

    let transaction = client
        .transaction()
        .await
        .map_err(|error| format!("private channel authorization transaction failed: {error}"))?;

    let result = probe(&transaction, topic, role, claims).await;
    // The sentinel rows exist only for the duration of the probe.
    if let Err(error) = transaction.rollback().await {
        tracing::debug!(%error, "private channel authorization rollback failed");
    }
    result
}

async fn probe(
    transaction: &tokio_postgres::Transaction<'_>,
    topic: &str,
    role: &str,
    claims: &Value,
) -> Result<PrivateAuthorization, String> {
    // Seed the probe as the connection's own role, before switching to the
    // subscriber. Upstream does the same: the gateway connection owns or bypasses
    // RLS, while switching to a service role here would prevent the later
    // `SET ROLE authenticated` (service_role is not a member of authenticated).
    transaction
        .execute("SELECT set_config('realtime.topic', $1, true)", &[&topic])
        .await
        .map_err(|error| format!("private channel authorization topic setup failed: {error}"))?;
    transaction
        .execute(SEED_PROBE, &[&topic])
        .await
        .map_err(|error| format!("private channel authorization seed failed: {error:?}"))?;

    let sub = claims.get("sub").and_then(Value::as_str).unwrap_or("");
    let claims = claims.to_string();
    transaction
        .execute(SET_SUBSCRIBER, &[&role, &claims, &sub, &topic])
        .await
        .map_err(|error| format!("private channel authorization claims setup failed: {error}"))?;

    let rows = transaction
        .query(READ_PROBE, &[&topic])
        .await
        .map_err(|error| format!("private channel read authorization failed: {error}"))?;
    let read = rows
        .first()
        .map(|row| row.get::<_, i64>(0) > 0)
        .unwrap_or(false);

    // A failed INSERT is the expected outcome for a denied write policy; do not
    // turn it into a connection-level error.
    let write = transaction.execute(WRITE_PROBE, &[&topic]).await.is_ok();

    Ok(PrivateAuthorization { read, write })
}
