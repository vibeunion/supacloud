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
use tokio_postgres::NoTls;

use crate::postgres::connection_config;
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
       set_config('realtime.topic', $3, true)";

const READ_PROBE: &str = "SELECT count(*)::bigint FROM realtime.messages WHERE topic = $1";

const WRITE_PROBE: &str = "\
INSERT INTO realtime.messages (topic, extension, event, payload, private)
VALUES ($1, 'broadcast', 'authz-w', '{}'::jsonb, true)";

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
    // Seed a visible row with the gateway's own identity so a SELECT policy can
    // be evaluated without requiring the subscriber to be able to insert first.
    transaction
        .execute("SELECT set_config('role', 'service_role', true)", &[])
        .await
        .map_err(|error| format!("private channel authorization role setup failed: {error}"))?;
    transaction
        .execute(SEED_PROBE, &[&topic])
        .await
        .map_err(|error| format!("private channel authorization seed failed: {error:?}"))?;

    let claims = claims.to_string();
    transaction
        .execute(SET_SUBSCRIBER, &[&role, &claims, &topic])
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
