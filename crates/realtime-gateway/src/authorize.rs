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

use serde_json::Value;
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

/// Tenants created before the partition bootstrap may still have a partitioned
/// `realtime.messages` without any child tables. Ensure them on first private
/// join instead of waiting for the CDC listener's six-hour refresh.
static PARTITION_REFRESH: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();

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
    let (mut client, connection) = connection_config(tenant)
        .connect(NoTls)
        .await
        .map_err(|error| format!("private channel authorization connection failed: {error}"))?;
    tokio::spawn(async move {
        let _ = connection.await;
    });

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
