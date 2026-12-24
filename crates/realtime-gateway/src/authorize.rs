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

use dashmap::DashMap;
use deadpool_postgres::{Manager, ManagerConfig, Pool, RecyclingMethod, Runtime};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use tokio_postgres::NoTls;

use crate::postgres::{connection_config, ENSURE_MESSAGE_PARTITIONS_SQL};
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
const MAX_AUTHZ_TENANT_POOLS: usize = 256;
const AUTHZ_POOL_MAX_SIZE: usize = 4;

/// Tenants created before the partition bootstrap may still have a partitioned
/// `realtime.messages` without any child tables. Ensure them on first private
/// join instead of waiting for the CDC listener's six-hour refresh.
static PARTITION_REFRESH: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
static AUTHZ_POOLS: OnceLock<DashMap<String, (u64, Pool)>> = OnceLock::new();

fn authz_pools() -> &'static DashMap<String, (u64, Pool)> {
    AUTHZ_POOLS.get_or_init(DashMap::new)
}

fn tenant_conn_fingerprint(tenant: &TenantConfig) -> u64 {
    let mut hasher = Sha256::new();
    hasher.update(tenant.db_host.as_bytes());
    hasher.update(b":");
    hasher.update(tenant.db_port.to_le_bytes());
    hasher.update(b":");
    hasher.update(tenant.db_name.as_bytes());
    hasher.update(b":");
    hasher.update(tenant.db_user.as_bytes());
    hasher.update(b":");
    hasher.update(tenant.db_password.as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&digest[..8]);
    u64::from_le_bytes(bytes)
}

pub fn evict_tenant_authz_pool(tenant_id: &str) {
    authz_pools().remove(tenant_id);
}

fn get_or_build_authz_pool(tenant: &TenantConfig) -> Result<Pool, String> {
    let pools = authz_pools();
    let fp = tenant_conn_fingerprint(tenant);
    if let Some(entry) = pools.get(&tenant.id) {
        if entry.value().0 == fp {
            return Ok(entry.value().1.clone());
        }
    }

    if !pools.contains_key(&tenant.id) && pools.len() >= MAX_AUTHZ_TENANT_POOLS {
        if let Some(victim_key) = pools.iter().next().map(|item| item.key().clone()) {
            pools.remove(&victim_key);
        }
    }

    let mgr = Manager::from_config(
        connection_config(tenant),
        NoTls,
        ManagerConfig {
            recycling_method: RecyclingMethod::Fast,
        },
    );
    let pool = Pool::builder(mgr)
        .max_size(AUTHZ_POOL_MAX_SIZE)
        .wait_timeout(Some(Duration::from_secs(5)))
        .create_timeout(Some(Duration::from_secs(5)))
        .recycle_timeout(Some(Duration::from_secs(5)))
        .runtime(Runtime::Tokio1)
        .build()
        .map_err(|error| format!("private channel authorization pool init failed: {error}"))?;
    pools.insert(tenant.id.clone(), (fp, pool.clone()));
    Ok(pool)
}

async fn ensure_message_partitions(client: &tokio_postgres::Client, tenant_id: &str) {
    let refresh = PARTITION_REFRESH.get_or_init(|| Mutex::new(HashMap::new()));
    {
        let guard = refresh.lock().await;
        if guard
            .get(tenant_id)
            .is_some_and(|at| at.elapsed() < PARTITION_REFRESH_INTERVAL)
        {
            return;
        }
    }
    match client.batch_execute(ENSURE_MESSAGE_PARTITIONS_SQL).await {
        Ok(()) => {
            refresh
                .lock()
                .await
                .insert(tenant_id.to_owned(), Instant::now());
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
    let pool = get_or_build_authz_pool(tenant)?;
    let mut client = pool
        .get()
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
