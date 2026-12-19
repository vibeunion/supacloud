//! Tenant PostgreSQL persistence layer for `ShapeStreamHub`
//! (`realtime.shape_streams` + `realtime.shape_stream_events`).
//!
//! Architectural design:
//! - Two normalized tables in the tenant's `realtime` schema:
//!   1. `realtime.shape_streams`: persists `ShapeDefinition` (`schema_name`, `table_name`,
//!      `where_eq`, `columns`, `max_buffer`), monotonic `next_offset`, `revision`, and
//!      `updated_at` (indexed DESC for O(log N) retention sweeps).
//!   2. `realtime.shape_stream_events` (`ON DELETE CASCADE`): persists the bounded ring
//!      buffer of projected `ShapeChangeEvent` rows (`(shape_key, event_offset)` PK).
//! - Incremental Delta Flush (`O(delta)` instead of `O(max_buffer)` JSONB TOAST rewrite):
//!   each debounced write-behind pass inserts only newly accepted events
//!   (`event_offset > persisted_offset`) and trims `event_offset < min_keep_offset`
//!   inside one atomic PostgreSQL transaction.
//! - RLS & Privilege Isolation: both tables enable Row-Level Security, revoke `PUBLIC`,
//!   `anon`, and `authenticated`, and grant `service_role`, matching `realtime.crdt_snapshots`.
//! - Scale-to-Zero: opens short-lived `tokio_postgres` connections on demand (`2s` timeout)
//!   so idle tenants hold zero open PostgreSQL sockets.

use crate::crdt_store::PostgresCrdtSnapshotStore;
use crate::postgres::connection_config;
use crate::shape_stream::{ShapeChangeEvent, ShapeDefinition};
use crate::tenant::{TenantConfig, TenantRegistry};
use dashmap::DashMap;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use tokio_postgres::NoTls;

const SCHEMA_ENSURE_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const PG_CONNECT_TIMEOUT: Duration = Duration::from_secs(2);

/// Idempotent DDL for tenant `realtime.shape_streams` and `realtime.shape_stream_events`.
pub const ENSURE_SHAPE_STREAMS_SQL: &str = "\
CREATE SCHEMA IF NOT EXISTS realtime;
CREATE TABLE IF NOT EXISTS realtime.shape_streams (
  shape_key text PRIMARY KEY,
  schema_name text NOT NULL DEFAULT 'public',
  table_name text NOT NULL,
  where_eq jsonb NOT NULL DEFAULT '{}'::jsonb,
  columns jsonb NOT NULL DEFAULT '[]'::jsonb,
  max_buffer integer NOT NULL DEFAULT 1024,
  next_offset bigint NOT NULL DEFAULT 0,
  revision bigint NOT NULL DEFAULT 1,
  inserted_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shape_streams_updated_at_idx
  ON realtime.shape_streams (updated_at DESC);
CREATE TABLE IF NOT EXISTS realtime.shape_stream_events (
  shape_key text NOT NULL REFERENCES realtime.shape_streams(shape_key) ON DELETE CASCADE,
  event_offset bigint NOT NULL,
  op text NOT NULL,
  row_key text NOT NULL,
  record jsonb NOT NULL DEFAULT '{}'::jsonb,
  ts_ms bigint NOT NULL DEFAULT 0,
  inserted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (shape_key, event_offset)
);
ALTER TABLE realtime.shape_streams ENABLE ROW LEVEL SECURITY;
ALTER TABLE realtime.shape_stream_events ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON realtime.shape_streams FROM PUBLIC, anon;
    REVOKE ALL ON realtime.shape_stream_events FROM PUBLIC, anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON realtime.shape_streams FROM authenticated;
    REVOKE ALL ON realtime.shape_stream_events FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON realtime.shape_streams TO service_role;
    GRANT ALL ON realtime.shape_stream_events TO service_role;
  END IF;
END
$$;";

const LOAD_STREAM_META_SQL: &str = "\
SELECT shape_key, schema_name, table_name, where_eq::text, columns::text,
       max_buffer, next_offset, revision, updated_at
FROM realtime.shape_streams
WHERE shape_key = $1
LIMIT 1";

const LOAD_STREAM_EVENTS_SQL: &str = "\
SELECT event_offset, op, row_key, record::text, ts_ms
FROM realtime.shape_stream_events
WHERE shape_key = $1
ORDER BY event_offset ASC";

const UPSERT_STREAM_META_SQL: &str = "\
INSERT INTO realtime.shape_streams (
  shape_key, schema_name, table_name, where_eq, columns, max_buffer,
  next_offset, revision, inserted_at, updated_at
)
VALUES ($1, $2, $3, $4::text::jsonb, $5::text::jsonb, $6, $7, 1, now(), now())
ON CONFLICT (shape_key) DO UPDATE SET
  schema_name = EXCLUDED.schema_name,
  table_name = EXCLUDED.table_name,
  where_eq = EXCLUDED.where_eq,
  columns = EXCLUDED.columns,
  max_buffer = EXCLUDED.max_buffer,
  next_offset = GREATEST(realtime.shape_streams.next_offset, EXCLUDED.next_offset),
  revision = realtime.shape_streams.revision + 1,
  updated_at = now()
RETURNING revision";

const INSERT_STREAM_EVENT_SQL: &str = "\
INSERT INTO realtime.shape_stream_events (
  shape_key, event_offset, op, row_key, record, ts_ms, inserted_at
)
VALUES ($1, $2, $3, $4, $5::text::jsonb, $6, now())
ON CONFLICT (shape_key, event_offset) DO NOTHING";

const TRIM_STREAM_EVENTS_SQL: &str = "\
DELETE FROM realtime.shape_stream_events
WHERE shape_key = $1 AND event_offset < $2";

const DELETE_STREAM_SQL: &str = "\
DELETE FROM realtime.shape_streams
WHERE shape_key = $1";

const LIST_STREAM_SUMMARIES_SQL: &str = "\
SELECT s.shape_key, s.schema_name, s.table_name, s.where_eq::text, s.columns::text,
       s.max_buffer, s.next_offset, s.revision, s.updated_at,
       (SELECT count(*)::bigint FROM realtime.shape_stream_events e WHERE e.shape_key = s.shape_key)
FROM realtime.shape_streams s
ORDER BY s.shape_key ASC";

const PRUNE_EXPIRED_ALL_SQL: &str = "\
DELETE FROM realtime.shape_streams
WHERE updated_at < $1
RETURNING shape_key";

const PRUNE_EXPIRED_EXCLUDING_SQL: &str = "\
DELETE FROM realtime.shape_streams
WHERE updated_at < $1
  AND NOT (shape_key = ANY($2))
RETURNING shape_key";

pub fn canonical_shape_key(raw: &str) -> String {
    raw.trim().to_owned()
}

#[derive(Debug, Clone)]
pub struct PersistedShapeStream {
    pub definition: ShapeDefinition,
    pub next_offset: u64,
    pub revision: u64,
    pub updated_at: SystemTime,
    pub events: Vec<ShapeChangeEvent>,
}

#[derive(Debug, Clone)]
pub struct PersistedShapeSummary {
    pub definition: ShapeDefinition,
    pub next_offset: u64,
    pub buffered: usize,
    pub revision: u64,
    pub updated_at: SystemTime,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait ShapeStreamStore: Send + Sync + 'static {
    fn load_stream<'a>(
        &'a self,
        tenant_id: &'a str,
        shape_key: &'a str,
    ) -> BoxFuture<'a, Result<Option<PersistedShapeStream>, String>>;

    fn flush_stream<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        next_offset: u64,
        new_events: &'a [ShapeChangeEvent],
        min_keep_offset: u64,
    ) -> BoxFuture<'a, Result<u64, String>>;

    fn delete_stream<'a>(
        &'a self,
        tenant_id: &'a str,
        shape_key: &'a str,
    ) -> BoxFuture<'a, Result<bool, String>>;

    fn list_stream_summaries<'a>(
        &'a self,
        tenant_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<PersistedShapeSummary>, String>>;

    fn prune_expired_streams<'a>(
        &'a self,
        tenant_id: &'a str,
        cutoff: SystemTime,
        protected_shapes: &'a [String],
    ) -> BoxFuture<'a, Result<Vec<String>, String>>;
}

pub struct PostgresShapeStreamStore {
    registry: Arc<TenantRegistry>,
    ensured_tenants: DashMap<String, Instant>,
}

impl std::fmt::Debug for PostgresShapeStreamStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PostgresShapeStreamStore")
            .field("ensured_tenants", &self.ensured_tenants.len())
            .finish()
    }
}

impl PostgresShapeStreamStore {
    pub fn new(registry: Arc<TenantRegistry>) -> Arc<Self> {
        Arc::new(Self {
            registry,
            ensured_tenants: DashMap::new(),
        })
    }

    fn resolve_configured_tenant(&self, tenant_id: &str) -> Result<TenantConfig, String> {
        let tenant = self
            .registry
            .resolve_tenant(tenant_id)
            .ok_or_else(|| format!("unknown tenant '{tenant_id}'"))?;
        if !PostgresCrdtSnapshotStore::is_database_configured(&tenant) {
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
                .batch_execute(ENSURE_SHAPE_STREAMS_SQL)
                .await
                .map_err(|e| format!("failed to ensure realtime.shape_streams: {e}"))?;
            self.ensured_tenants
                .insert(tenant.id.clone(), Instant::now());
        }
        Ok((tenant, client))
    }
}

fn decode_where_eq(json_txt: &str) -> HashMap<String, Value> {
    serde_json::from_str::<HashMap<String, Value>>(json_txt).unwrap_or_default()
}

fn decode_columns(json_txt: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(json_txt).unwrap_or_default()
}

impl ShapeStreamStore for PostgresShapeStreamStore {
    fn load_stream<'a>(
        &'a self,
        tenant_id: &'a str,
        shape_key: &'a str,
    ) -> BoxFuture<'a, Result<Option<PersistedShapeStream>, String>> {
        Box::pin(async move {
            let (tenant, client) = self.connect_and_ensure(tenant_id).await?;
            let key = canonical_shape_key(shape_key);
            let Some(meta) = client
                .query_opt(LOAD_STREAM_META_SQL, &[&key])
                .await
                .map_err(|e| format!("failed to load realtime.shape_streams row: {e}"))?
            else {
                return Ok(None);
            };

            let loaded_key: String = meta.get(0);
            let schema_name: String = meta.get(1);
            let table_name: String = meta.get(2);
            let where_txt: String = meta.get(3);
            let cols_txt: String = meta.get(4);
            let max_buf_i32: i32 = meta.get(5);
            let next_off_i64: i64 = meta.get(6);
            let rev_i64: i64 = meta.get(7);
            let updated_at: SystemTime = meta.get(8);

            let max_buffer = usize::try_from(max_buf_i32.max(1))
                .unwrap_or(1024)
                .clamp(1, 10_000);
            let next_offset = u64::try_from(next_off_i64.max(0)).unwrap_or(0);
            let revision = u64::try_from(rev_i64.max(1)).unwrap_or(1);

            let event_rows = client
                .query(LOAD_STREAM_EVENTS_SQL, &[&loaded_key])
                .await
                .map_err(|e| format!("failed to load realtime.shape_stream_events: {e}"))?;

            let mut events = Vec::with_capacity(event_rows.len());
            for row in event_rows {
                let off_i64: i64 = row.get(0);
                let op: String = row.get(1);
                let row_key: String = row.get(2);
                let rec_txt: String = row.get(3);
                let ts_ms: i64 = row.get(4);
                let record: Value = serde_json::from_str(&rec_txt).unwrap_or(Value::Null);
                events.push(ShapeChangeEvent {
                    offset: u64::try_from(off_i64.max(0)).unwrap_or(0),
                    op,
                    key: row_key,
                    record,
                    ts_ms,
                });
            }
            if events.len() > max_buffer {
                let drain_count = events.len() - max_buffer;
                events.drain(0..drain_count);
            }

            Ok(Some(PersistedShapeStream {
                definition: ShapeDefinition {
                    tenant_id: tenant.id,
                    shape_key: loaded_key,
                    schema: schema_name,
                    table: table_name,
                    where_eq: decode_where_eq(&where_txt),
                    columns: decode_columns(&cols_txt),
                    max_buffer,
                },
                next_offset,
                revision,
                updated_at,
                events,
            }))
        })
    }

    fn flush_stream<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        next_offset: u64,
        new_events: &'a [ShapeChangeEvent],
        min_keep_offset: u64,
    ) -> BoxFuture<'a, Result<u64, String>> {
        Box::pin(async move {
            let (_tenant, mut client) = self.connect_and_ensure(tenant_id).await?;
            let tx = client
                .transaction()
                .await
                .map_err(|e| format!("failed to start shape stream flush transaction: {e}"))?;

            let shape_key = canonical_shape_key(&definition.shape_key);
            let where_json =
                serde_json::to_string(&definition.where_eq).unwrap_or_else(|_| "{}".into());
            let cols_json =
                serde_json::to_string(&definition.columns).unwrap_or_else(|_| "[]".into());
            let max_buf_i32 = i32::try_from(definition.max_buffer.clamp(1, 10_000)).unwrap_or(1024);
            let next_off_i64 = i64::try_from(next_offset).unwrap_or(i64::MAX);

            let meta_row = tx
                .query_one(
                    UPSERT_STREAM_META_SQL,
                    &[
                        &shape_key,
                        &definition.schema,
                        &definition.table,
                        &where_json,
                        &cols_json,
                        &max_buf_i32,
                        &next_off_i64,
                    ],
                )
                .await
                .map_err(|e| format!("failed to upsert realtime.shape_streams: {e}"))?;
            let rev_i64: i64 = meta_row.get(0);

            for ev in new_events {
                let off_i64 = i64::try_from(ev.offset).unwrap_or(i64::MAX);
                let rec_json = serde_json::to_string(&ev.record).unwrap_or_else(|_| "null".into());
                tx.execute(
                    INSERT_STREAM_EVENT_SQL,
                    &[&shape_key, &off_i64, &ev.op, &ev.key, &rec_json, &ev.ts_ms],
                )
                .await
                .map_err(|e| format!("failed to append realtime.shape_stream_events row: {e}"))?;
            }

            if min_keep_offset > 1 {
                let min_keep_i64 = i64::try_from(min_keep_offset).unwrap_or(0);
                tx.execute(TRIM_STREAM_EVENTS_SQL, &[&shape_key, &min_keep_i64])
                    .await
                    .map_err(|e| {
                        format!("failed to trim realtime.shape_stream_events ring: {e}")
                    })?;
            }

            tx.commit()
                .await
                .map_err(|e| format!("failed to commit shape stream flush transaction: {e}"))?;

            Ok(u64::try_from(rev_i64.max(1)).unwrap_or(1))
        })
    }

    fn delete_stream<'a>(
        &'a self,
        tenant_id: &'a str,
        shape_key: &'a str,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            let (_tenant, client) = self.connect_and_ensure(tenant_id).await?;
            let key = canonical_shape_key(shape_key);
            let affected = client
                .execute(DELETE_STREAM_SQL, &[&key])
                .await
                .map_err(|e| format!("failed to delete realtime.shape_streams row: {e}"))?;
            Ok(affected > 0)
        })
    }

    fn list_stream_summaries<'a>(
        &'a self,
        tenant_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<PersistedShapeSummary>, String>> {
        Box::pin(async move {
            let (tenant, client) = self.connect_and_ensure(tenant_id).await?;
            let rows = client
                .query(LIST_STREAM_SUMMARIES_SQL, &[])
                .await
                .map_err(|e| format!("failed to list realtime.shape_streams: {e}"))?;
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let shape_key: String = row.get(0);
                let schema_name: String = row.get(1);
                let table_name: String = row.get(2);
                let where_txt: String = row.get(3);
                let cols_txt: String = row.get(4);
                let max_buf_i32: i32 = row.get(5);
                let next_off_i64: i64 = row.get(6);
                let rev_i64: i64 = row.get(7);
                let updated_at: SystemTime = row.get(8);
                let cnt_i64: i64 = row.get(9);

                let max_buffer = usize::try_from(max_buf_i32.max(1))
                    .unwrap_or(1024)
                    .clamp(1, 10_000);
                out.push(PersistedShapeSummary {
                    definition: ShapeDefinition {
                        tenant_id: tenant.id.clone(),
                        shape_key,
                        schema: schema_name,
                        table: table_name,
                        where_eq: decode_where_eq(&where_txt),
                        columns: decode_columns(&cols_txt),
                        max_buffer,
                    },
                    next_offset: u64::try_from(next_off_i64.max(0)).unwrap_or(0),
                    buffered: usize::try_from(cnt_i64.max(0)).unwrap_or(0),
                    revision: u64::try_from(rev_i64.max(1)).unwrap_or(1),
                    updated_at,
                });
            }
            Ok(out)
        })
    }

    fn prune_expired_streams<'a>(
        &'a self,
        tenant_id: &'a str,
        cutoff: SystemTime,
        protected_shapes: &'a [String],
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            let (_tenant, client) = self.connect_raw(tenant_id).await?;
            let exists = client
                .query_opt(
                    "SELECT to_regclass('realtime.shape_streams') IS NOT NULL",
                    &[],
                )
                .await
                .map_err(|e| format!("failed to probe realtime.shape_streams: {e}"))?
                .is_some_and(|r| r.get::<_, bool>(0));
            if !exists {
                return Ok(Vec::new());
            }

            let rows = if protected_shapes.is_empty() {
                client
                    .query(PRUNE_EXPIRED_ALL_SQL, &[&cutoff])
                    .await
                    .map_err(|e| format!("failed to prune realtime.shape_streams: {e}"))?
            } else {
                client
                    .query(PRUNE_EXPIRED_EXCLUDING_SQL, &[&cutoff, &protected_shapes])
                    .await
                    .map_err(|e| format!("failed to prune realtime.shape_streams: {e}"))?
            };
            let mut deleted: Vec<String> = rows.into_iter().map(|r| r.get(0)).collect();
            deleted.sort();
            Ok(deleted)
        })
    }
}

/// Deterministic in-memory `ShapeStreamStore` mirroring the two-table
/// `realtime.shape_streams` + `realtime.shape_stream_events` (`ON DELETE CASCADE`)
/// contract for fast Scale-to-Zero & retention unit/integration tests.
#[derive(Debug, Default)]
pub struct MemoryShapeStreamStore {
    streams: DashMap<(String, String), PersistedShapeStream>,
}

impl MemoryShapeStreamStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            streams: DashMap::new(),
        })
    }

    pub fn seed_stream_at(
        &self,
        definition: ShapeDefinition,
        next_offset: u64,
        events: Vec<ShapeChangeEvent>,
        revision: u64,
        updated_at: SystemTime,
    ) {
        let tenant_id = definition.tenant_id.clone();
        let shape_key = canonical_shape_key(&definition.shape_key);
        self.streams.insert(
            (tenant_id, shape_key),
            PersistedShapeStream {
                definition,
                next_offset,
                revision: revision.max(1),
                updated_at,
                events,
            },
        );
    }

    pub fn set_updated_at(&self, tenant_id: &str, shape_key: &str, updated_at: SystemTime) -> bool {
        let key = (tenant_id.to_owned(), canonical_shape_key(shape_key));
        if let Some(mut entry) = self.streams.get_mut(&key) {
            entry.updated_at = updated_at;
            return true;
        }
        false
    }

    pub fn get_raw(&self, tenant_id: &str, shape_key: &str) -> Option<PersistedShapeStream> {
        self.streams
            .get(&(tenant_id.to_owned(), canonical_shape_key(shape_key)))
            .map(|e| e.value().clone())
    }
}

impl ShapeStreamStore for MemoryShapeStreamStore {
    fn load_stream<'a>(
        &'a self,
        tenant_id: &'a str,
        shape_key: &'a str,
    ) -> BoxFuture<'a, Result<Option<PersistedShapeStream>, String>> {
        Box::pin(async move {
            Ok(self
                .streams
                .get(&(tenant_id.to_owned(), canonical_shape_key(shape_key)))
                .map(|e| e.value().clone()))
        })
    }

    fn flush_stream<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        next_offset: u64,
        new_events: &'a [ShapeChangeEvent],
        min_keep_offset: u64,
    ) -> BoxFuture<'a, Result<u64, String>> {
        Box::pin(async move {
            let key = (
                tenant_id.to_owned(),
                canonical_shape_key(&definition.shape_key),
            );
            let now = SystemTime::now();
            let mut next_rev = 1_u64;
            self.streams
                .entry(key)
                .and_modify(|existing| {
                    existing.definition = definition.clone();
                    existing.next_offset = existing.next_offset.max(next_offset);
                    existing.revision += 1;
                    existing.updated_at = now;
                    next_rev = existing.revision;
                    let seen: HashSet<u64> = existing.events.iter().map(|e| e.offset).collect();
                    for ev in new_events {
                        if !seen.contains(&ev.offset) {
                            existing.events.push(ev.clone());
                        }
                    }
                    existing.events.sort_by_key(|e| e.offset);
                    if min_keep_offset > 1 {
                        existing.events.retain(|e| e.offset >= min_keep_offset);
                    }
                    if existing.events.len() > definition.max_buffer {
                        let drop_n = existing.events.len() - definition.max_buffer;
                        existing.events.drain(0..drop_n);
                    }
                })
                .or_insert_with(|| {
                    let mut events: Vec<ShapeChangeEvent> = new_events
                        .iter()
                        .filter(|e| min_keep_offset <= 1 || e.offset >= min_keep_offset)
                        .cloned()
                        .collect();
                    events.sort_by_key(|e| e.offset);
                    if events.len() > definition.max_buffer {
                        let drop_n = events.len() - definition.max_buffer;
                        events.drain(0..drop_n);
                    }
                    PersistedShapeStream {
                        definition: definition.clone(),
                        next_offset,
                        revision: 1,
                        updated_at: now,
                        events,
                    }
                });
            Ok(next_rev)
        })
    }

    fn delete_stream<'a>(
        &'a self,
        tenant_id: &'a str,
        shape_key: &'a str,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            Ok(self
                .streams
                .remove(&(tenant_id.to_owned(), canonical_shape_key(shape_key)))
                .is_some())
        })
    }

    fn list_stream_summaries<'a>(
        &'a self,
        tenant_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<PersistedShapeSummary>, String>> {
        Box::pin(async move {
            let mut out: Vec<PersistedShapeSummary> = self
                .streams
                .iter()
                .filter(|entry| entry.key().0 == tenant_id)
                .map(|entry| {
                    let s = entry.value();
                    PersistedShapeSummary {
                        definition: s.definition.clone(),
                        next_offset: s.next_offset,
                        buffered: s.events.len(),
                        revision: s.revision,
                        updated_at: s.updated_at,
                    }
                })
                .collect();
            out.sort_by(|a, b| a.definition.shape_key.cmp(&b.definition.shape_key));
            Ok(out)
        })
    }

    fn prune_expired_streams<'a>(
        &'a self,
        tenant_id: &'a str,
        cutoff: SystemTime,
        protected_shapes: &'a [String],
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            let protected: HashSet<&str> = protected_shapes.iter().map(String::as_str).collect();
            let candidates: Vec<(String, String)> = self
                .streams
                .iter()
                .filter(|entry| {
                    entry.key().0 == tenant_id
                        && entry.value().updated_at < cutoff
                        && !protected.contains(entry.value().definition.shape_key.as_str())
                })
                .map(|entry| entry.key().clone())
                .collect();

            let mut deleted = Vec::with_capacity(candidates.len());
            for key in candidates {
                if let Some((_, removed)) = self.streams.remove_if(&key, |_, current| {
                    current.updated_at < cutoff
                        && !protected.contains(current.definition.shape_key.as_str())
                }) {
                    deleted.push(removed.definition.shape_key);
                }
            }
            deleted.sort();
            Ok(deleted)
        })
    }
}
