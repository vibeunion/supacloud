//! Tenant PostgreSQL persistence layer for `CrdtRoomHub` (`realtime.crdt_snapshots`).
//!
//! Storage contract shared across `crates/realtime-gateway` and `crates/standalone`:
//! - Table: `realtime.crdt_snapshots (topic text primary key, snapshot bytea not null,
//!   byte_length integer not null default 0, revision bigint not null default 1,
//!   inserted_at timestamptz not null default now(), updated_at timestamptz not null default now())`
//! - Topic key: canonicalized to `realtime:<room_id>` (while transparently reading legacy
//!   bare `<room_id>` rows if present).
//! - Payload: raw compacted Yjs v1 `bytea` for Yrs/Yjs binary rooms (100% byte-identical
//!   between `supacloud-lite` and `supacloud-realtime-gateway`), or `_sc_crdt_v1` JSON
//!   envelope bytes for LWW JSON rooms.
//! - Scale-to-Zero: short-lived connections opened on demand so an idle tenant holds
//!   zero open PostgreSQL sockets.

use crate::postgres::connection_config;
use crate::tenant::{TenantConfig, TenantRegistry};
use dashmap::DashMap;
use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use tokio_postgres::NoTls;

const SCHEMA_ENSURE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const PG_CONNECT_TIMEOUT: Duration = Duration::from_secs(2);

/// Idempotent DDL shared across the platform and standalone runtimes.
pub const ENSURE_CRDT_SNAPSHOTS_SQL: &str = "\
CREATE SCHEMA IF NOT EXISTS realtime;
CREATE TABLE IF NOT EXISTS realtime.crdt_snapshots (
  topic text PRIMARY KEY,
  snapshot bytea NOT NULL,
  byte_length integer NOT NULL DEFAULT 0,
  revision bigint NOT NULL DEFAULT 1,
  inserted_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS crdt_snapshots_updated_at_idx
  ON realtime.crdt_snapshots (updated_at DESC);
ALTER TABLE realtime.crdt_snapshots ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON realtime.crdt_snapshots FROM PUBLIC, anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON realtime.crdt_snapshots FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON realtime.crdt_snapshots TO service_role;
  END IF;
END
$$;";

const LOAD_SNAPSHOT_SQL: &str = "\
SELECT topic, snapshot, byte_length, revision, updated_at
FROM realtime.crdt_snapshots
WHERE topic = $1 OR topic = $2
ORDER BY (topic = $1) DESC
LIMIT 1";

const UPSERT_SNAPSHOT_SQL: &str = "\
INSERT INTO realtime.crdt_snapshots (topic, snapshot, byte_length, revision, inserted_at, updated_at)
VALUES ($1, $2, $3, 1, now(), now())
ON CONFLICT (topic) DO UPDATE SET
  snapshot = EXCLUDED.snapshot,
  byte_length = EXCLUDED.byte_length,
  revision = realtime.crdt_snapshots.revision + 1,
  updated_at = now()
RETURNING revision";

const DELETE_SNAPSHOT_SQL: &str = "\
DELETE FROM realtime.crdt_snapshots
WHERE topic = $1 OR topic = $2";

const LIST_SNAPSHOTS_SQL: &str = "\
SELECT topic, snapshot, byte_length, revision, updated_at
FROM realtime.crdt_snapshots
ORDER BY updated_at DESC";

const PRUNE_EXPIRED_ALL_SQL: &str = "\
DELETE FROM realtime.crdt_snapshots
WHERE updated_at < $1
RETURNING topic";

const PRUNE_EXPIRED_EXCLUDING_SQL: &str = "\
DELETE FROM realtime.crdt_snapshots
WHERE updated_at < $1
  AND NOT (topic = ANY($2))
RETURNING topic";

/// Normalize a room identifier (`doc-1` or `realtime:doc-1`) to the canonical
/// `realtime:<room>` topic primary key stored in `realtime.crdt_snapshots`.
pub fn canonical_crdt_topic(room_id: &str) -> String {
    let trimmed = room_id.trim();
    if trimmed.starts_with("realtime:") {
        trimmed.to_owned()
    } else {
        format!("realtime:{trimmed}")
    }
}

/// Strip any leading `realtime:` prefix so `realtime:doc-1` and `doc-1` address
/// the same logical `CrdtRoomHub` slot.
pub fn canonical_room_id(topic_or_room: &str) -> String {
    let trimmed = topic_or_room.trim();
    trimmed
        .strip_prefix("realtime:")
        .unwrap_or(trimmed)
        .to_owned()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersistedCrdtRecord {
    pub topic: String,
    pub snapshot: Vec<u8>,
    pub byte_length: i32,
    pub revision: u64,
    pub updated_at: SystemTime,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait CrdtSnapshotStore: Send + Sync + 'static {
    fn load_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        room_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<PersistedCrdtRecord>, String>>;

    fn upsert_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        room_id: &'a str,
        snapshot: &'a [u8],
    ) -> BoxFuture<'a, Result<u64, String>>;

    fn delete_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        room_id: &'a str,
    ) -> BoxFuture<'a, Result<bool, String>>;

    fn list_snapshots<'a>(
        &'a self,
        tenant_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<PersistedCrdtRecord>, String>>;

    /// Delete inactive `realtime.crdt_snapshots` rows with `updated_at < cutoff`
    /// while preserving any topics in `protected_topics` (e.g. currently subscribed
    /// or dirty rooms in `CrdtRoomHub`), returning the deleted `topic` keys.
    fn prune_expired_snapshots<'a>(
        &'a self,
        tenant_id: &'a str,
        cutoff: SystemTime,
        protected_topics: &'a [String],
    ) -> BoxFuture<'a, Result<Vec<String>, String>>;
}

/// Production tenant-PostgreSQL CRDT snapshot store backed by `tokio_postgres`.
pub struct PostgresCrdtSnapshotStore {
    registry: Arc<TenantRegistry>,
    ensured_tenants: DashMap<String, Instant>,
}

impl std::fmt::Debug for PostgresCrdtSnapshotStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PostgresCrdtSnapshotStore")
            .field("ensured_tenants", &self.ensured_tenants.len())
            .finish()
    }
}

impl PostgresCrdtSnapshotStore {
    pub fn new(registry: Arc<TenantRegistry>) -> Arc<Self> {
        Arc::new(Self {
            registry,
            ensured_tenants: DashMap::new(),
        })
    }

    pub fn is_database_configured(tenant: &TenantConfig) -> bool {
        !(tenant.db_name.trim().is_empty() && tenant.db_password == "unused")
    }

    fn resolve_configured_tenant(&self, tenant_id: &str) -> Result<TenantConfig, String> {
        let tenant = self
            .registry
            .resolve_tenant(tenant_id)
            .ok_or_else(|| format!("unknown tenant '{tenant_id}'"))?;
        // Synthetic socket-only fixtures register `db_password = "unused"` with no database.
        if !Self::is_database_configured(&tenant) {
            return Err(format!("tenant '{tenant_id}' has no database configured"));
        }
        Ok(tenant)
    }

    async fn connect_raw(
        &self,
        tenant_id: &str,
    ) -> Result<(TenantConfig, tokio_postgres::Client), String> {
        let tenant = self.resolve_configured_tenant(tenant_id)?;
        let mut cfg = connection_config(&tenant);
        cfg.connect_timeout(PG_CONNECT_TIMEOUT);
        let (client, connection) = cfg
            .connect(NoTls)
            .await
            .map_err(|e| format!("failed to connect to tenant '{tenant_id}' Postgres: {e}"))?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok((tenant, client))
    }

    async fn connect_and_ensure(
        &self,
        tenant_id: &str,
    ) -> Result<(TenantConfig, tokio_postgres::Client), String> {
        let (tenant, client) = self.connect_raw(tenant_id).await?;
        let needs_ddl = self
            .ensured_tenants
            .get(&tenant.id)
            .is_none_or(|at| at.elapsed() >= SCHEMA_ENSURE_TTL);
        if needs_ddl {
            client
                .batch_execute(ENSURE_CRDT_SNAPSHOTS_SQL)
                .await
                .map_err(|e| format!("failed to ensure realtime.crdt_snapshots: {e}"))?;
            self.ensured_tenants
                .insert(tenant.id.clone(), Instant::now());
        }
        Ok((tenant, client))
    }
}

impl CrdtSnapshotStore for PostgresCrdtSnapshotStore {
    fn load_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        room_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<PersistedCrdtRecord>, String>> {
        Box::pin(async move {
            let (_tenant, client) = self.connect_and_ensure(tenant_id).await?;
            let primary_topic = canonical_crdt_topic(room_id);
            let bare_room = canonical_room_id(room_id);
            let rows = client
                .query(LOAD_SNAPSHOT_SQL, &[&primary_topic, &bare_room])
                .await
                .map_err(|e| format!("failed to load realtime.crdt_snapshots row: {e}"))?;
            let Some(row) = rows.first() else {
                return Ok(None);
            };
            let topic: String = row.get(0);
            let snapshot: Vec<u8> = row.get(1);
            let byte_length: i32 = row.get(2);
            let revision_i64: i64 = row.get(3);
            let updated_at: SystemTime = row.get(4);
            Ok(Some(PersistedCrdtRecord {
                topic,
                snapshot,
                byte_length,
                revision: u64::try_from(revision_i64.max(1)).unwrap_or(1),
                updated_at,
            }))
        })
    }

    fn upsert_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        room_id: &'a str,
        snapshot: &'a [u8],
    ) -> BoxFuture<'a, Result<u64, String>> {
        Box::pin(async move {
            let (_tenant, client) = self.connect_and_ensure(tenant_id).await?;
            let primary_topic = canonical_crdt_topic(room_id);
            let bare_room = canonical_room_id(room_id);
            let byte_len = i32::try_from(snapshot.len()).unwrap_or(i32::MAX);
            let row = client
                .query_one(UPSERT_SNAPSHOT_SQL, &[&primary_topic, &snapshot, &byte_len])
                .await
                .map_err(|e| format!("failed to upsert realtime.crdt_snapshots row: {e}"))?;
            if bare_room != primary_topic {
                let _ = client
                    .execute(
                        "DELETE FROM realtime.crdt_snapshots WHERE topic = $1",
                        &[&bare_room],
                    )
                    .await;
            }
            let revision_i64: i64 = row.get(0);
            Ok(u64::try_from(revision_i64.max(1)).unwrap_or(1))
        })
    }

    fn delete_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        room_id: &'a str,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            let (_tenant, client) = self.connect_and_ensure(tenant_id).await?;
            let primary_topic = canonical_crdt_topic(room_id);
            let bare_room = canonical_room_id(room_id);
            let affected = client
                .execute(DELETE_SNAPSHOT_SQL, &[&primary_topic, &bare_room])
                .await
                .map_err(|e| format!("failed to delete realtime.crdt_snapshots row: {e}"))?;
            Ok(affected > 0)
        })
    }

    fn list_snapshots<'a>(
        &'a self,
        tenant_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<PersistedCrdtRecord>, String>> {
        Box::pin(async move {
            let (_tenant, client) = self.connect_and_ensure(tenant_id).await?;
            let rows = client
                .query(LIST_SNAPSHOTS_SQL, &[])
                .await
                .map_err(|e| format!("failed to list realtime.crdt_snapshots rows: {e}"))?;
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let topic: String = row.get(0);
                let snapshot: Vec<u8> = row.get(1);
                let byte_length: i32 = row.get(2);
                let revision_i64: i64 = row.get(3);
                let updated_at: SystemTime = row.get(4);
                out.push(PersistedCrdtRecord {
                    topic,
                    snapshot,
                    byte_length,
                    revision: u64::try_from(revision_i64.max(1)).unwrap_or(1),
                    updated_at,
                });
            }
            Ok(out)
        })
    }

    fn prune_expired_snapshots<'a>(
        &'a self,
        tenant_id: &'a str,
        cutoff: SystemTime,
        protected_topics: &'a [String],
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            let (_tenant, client) = self.connect_raw(tenant_id).await?;
            let exists = client
                .query_opt(
                    "SELECT to_regclass('realtime.crdt_snapshots') IS NOT NULL",
                    &[],
                )
                .await
                .map_err(|e| format!("failed to probe realtime.crdt_snapshots: {e}"))?
                .is_some_and(|row| row.get::<_, bool>(0));
            if !exists {
                return Ok(Vec::new());
            }

            let rows = if protected_topics.is_empty() {
                client
                    .query(PRUNE_EXPIRED_ALL_SQL, &[&cutoff])
                    .await
                    .map_err(|e| format!("failed to prune realtime.crdt_snapshots: {e}"))?
            } else {
                client
                    .query(PRUNE_EXPIRED_EXCLUDING_SQL, &[&cutoff, &protected_topics])
                    .await
                    .map_err(|e| format!("failed to prune realtime.crdt_snapshots: {e}"))?
            };

            let mut deleted: Vec<String> = rows.into_iter().map(|r| r.get(0)).collect();
            deleted.sort();
            Ok(deleted)
        })
    }
}

/// Deterministic in-memory `CrdtSnapshotStore` speaking the exact
/// `realtime.crdt_snapshots` topic/bytea/revision/updated_at contract for fast
/// unit & Scale-to-Zero state-machine tests.
#[derive(Debug, Default)]
pub struct MemoryCrdtSnapshotStore {
    rows: DashMap<(String, String), PersistedCrdtRecord>,
}

impl MemoryCrdtSnapshotStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            rows: DashMap::new(),
        })
    }

    /// Seed a raw `realtime.crdt_snapshots` row directly (e.g., simulating a row
    /// written earlier by `supacloud-lite`).
    pub fn seed_raw(&self, tenant_id: &str, topic: &str, snapshot: Vec<u8>, revision: u64) {
        self.seed_raw_at(tenant_id, topic, snapshot, revision, SystemTime::now());
    }

    /// Seed a raw `realtime.crdt_snapshots` row with a specific `updated_at` timestamp.
    pub fn seed_raw_at(
        &self,
        tenant_id: &str,
        topic: &str,
        snapshot: Vec<u8>,
        revision: u64,
        updated_at: SystemTime,
    ) {
        let byte_length = i32::try_from(snapshot.len()).unwrap_or(i32::MAX);
        self.rows.insert(
            (tenant_id.to_owned(), topic.to_owned()),
            PersistedCrdtRecord {
                topic: topic.to_owned(),
                snapshot,
                byte_length,
                revision: revision.max(1),
                updated_at,
            },
        );
    }

    /// Backdate or adjust `updated_at` on an existing row for retention sweep tests.
    pub fn set_updated_at(&self, tenant_id: &str, topic: &str, updated_at: SystemTime) -> bool {
        let primary = canonical_crdt_topic(topic);
        if let Some(mut entry) = self.rows.get_mut(&(tenant_id.to_owned(), primary)) {
            entry.updated_at = updated_at;
            return true;
        }
        if let Some(mut entry) = self.rows.get_mut(&(tenant_id.to_owned(), topic.to_owned())) {
            entry.updated_at = updated_at;
            return true;
        }
        false
    }

    pub fn get_raw(&self, tenant_id: &str, topic: &str) -> Option<PersistedCrdtRecord> {
        self.rows
            .get(&(tenant_id.to_owned(), topic.to_owned()))
            .map(|e| e.value().clone())
    }
}

impl CrdtSnapshotStore for MemoryCrdtSnapshotStore {
    fn load_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        room_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<PersistedCrdtRecord>, String>> {
        Box::pin(async move {
            let primary = canonical_crdt_topic(room_id);
            if let Some(hit) = self.rows.get(&(tenant_id.to_owned(), primary)) {
                return Ok(Some(hit.value().clone()));
            }
            let bare = canonical_room_id(room_id);
            Ok(self
                .rows
                .get(&(tenant_id.to_owned(), bare))
                .map(|e| e.value().clone()))
        })
    }

    fn upsert_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        room_id: &'a str,
        snapshot: &'a [u8],
    ) -> BoxFuture<'a, Result<u64, String>> {
        Box::pin(async move {
            let primary = canonical_crdt_topic(room_id);
            let bare = canonical_room_id(room_id);
            if bare != primary {
                self.rows.remove(&(tenant_id.to_owned(), bare));
            }
            let byte_length = i32::try_from(snapshot.len()).unwrap_or(i32::MAX);
            let now = SystemTime::now();
            let mut next_revision = 1_u64;
            self.rows
                .entry((tenant_id.to_owned(), primary.clone()))
                .and_modify(|existing| {
                    existing.revision += 1;
                    existing.snapshot = snapshot.to_vec();
                    existing.byte_length = byte_length;
                    existing.updated_at = now;
                    next_revision = existing.revision;
                })
                .or_insert_with(|| PersistedCrdtRecord {
                    topic: primary,
                    snapshot: snapshot.to_vec(),
                    byte_length,
                    revision: 1,
                    updated_at: now,
                });
            Ok(next_revision)
        })
    }

    fn delete_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        room_id: &'a str,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            let primary = canonical_crdt_topic(room_id);
            let bare = canonical_room_id(room_id);
            let removed_primary = self.rows.remove(&(tenant_id.to_owned(), primary)).is_some();
            let removed_bare = if bare != canonical_crdt_topic(room_id) {
                self.rows.remove(&(tenant_id.to_owned(), bare)).is_some()
            } else {
                false
            };
            Ok(removed_primary || removed_bare)
        })
    }

    fn list_snapshots<'a>(
        &'a self,
        tenant_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<PersistedCrdtRecord>, String>> {
        Box::pin(async move {
            let mut out: Vec<PersistedCrdtRecord> = self
                .rows
                .iter()
                .filter(|entry| entry.key().0 == tenant_id)
                .map(|entry| entry.value().clone())
                .collect();
            out.sort_by(|a, b| a.topic.cmp(&b.topic));
            Ok(out)
        })
    }

    fn prune_expired_snapshots<'a>(
        &'a self,
        tenant_id: &'a str,
        cutoff: SystemTime,
        protected_topics: &'a [String],
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            let protected: HashSet<&str> = protected_topics.iter().map(String::as_str).collect();
            let candidates: Vec<(String, String)> = self
                .rows
                .iter()
                .filter(|entry| {
                    entry.key().0 == tenant_id
                        && entry.value().updated_at < cutoff
                        && !protected.contains(entry.value().topic.as_str())
                })
                .map(|entry| entry.key().clone())
                .collect();

            let mut deleted = Vec::with_capacity(candidates.len());
            for key in candidates {
                if let Some((_, removed)) = self.rows.remove_if(&key, |_, current| {
                    current.updated_at < cutoff && !protected.contains(current.topic.as_str())
                }) {
                    deleted.push(removed.topic);
                }
            }
            deleted.sort();
            Ok(deleted)
        })
    }
}
