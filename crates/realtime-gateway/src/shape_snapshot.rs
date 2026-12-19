//! Consistent PostgreSQL 18+ tenant-table initial & `must_refetch` snapshot engine
//! for `ShapeStreamHub`, aligned with WAL LSNs (`pg_current_wal_lsn()`) and monotonic
//! Shape offsets.
//!
//! Why this exists:
//! - Without gateway-managed table snapshots, a local-first client subscribing at
//!   `offset = 0` (or recovering from `must_refetch = true` after its cursor aged
//!   out of the bounded ring buffer) had to manually query PostgREST/SQL and race
//!   to deduplicate live WebSocket mutations against an unaligned table read.
//! - Targeting PostgreSQL 18+ exclusively, `PostgresShapeSnapshotProvider` reuses a
//!   bounded per-tenant connection pool and executes a read-only `REPEATABLE READ`
//!   transaction on the tenant database:
//!   1. Freezes the MVCC snapshot, captures `pg_current_wal_lsn()::text`, and
//!      introspects `(schema, table)` columns (`format_type`, `pg_index.indnkeyatts`
//!      primary-key ordinals excluding `INCLUDE` payload columns, and PostgreSQL 18
//!      `pg_attribute.attgenerated` `'v'` virtual vs `'s'` stored generated columns)
//!      in a single catalog query.
//!   2. Parameterizes all `where_eq` values as `$N` binds with B-Tree / PG18 skip-scan
//!      sargable casts (`t."col" = ($N::text)::<col_type>`, `IS NULL`, or `::jsonb`),
//!      projects columns via PostgreSQL 18 native SQL/JSON `JSON_OBJECT(... RETURNING jsonb)`
//!      (zero correlated `SubPlan`, zero 100-argument variadic limit, automatically
//!      excluding non-WAL `'v'` virtual generated columns on wildcard `columns = []`
//!      to prevent CDC schema drift while supporting explicit virtual-column projection),
//!      and formats deterministic primary-key `key`s (`:`-joined for composite PKs).
//! - `ShapeStreamHub` drains the tenant's replication slot (`sync_if_ready`) around
//!   the snapshot, seeds `known_keys` with all pre-existing snapshot keys (so future
//!   `REPLICA IDENTITY DEFAULT` `DELETE`s and out-of-filter `UPDATE`s evict pre-existing
//!   rows accurately), computes the exact LSN-aligned `snapshot.offset`, and emits only
//!   post-snapshot deltas (`wal_lsn > snapshot_lsn`) after the snapshot.

use crate::postgres::connection_config;
use crate::server::AppState;
use crate::shape_store::{canonical_shape_key, BoxFuture};
use crate::shape_stream::{
    ShapeChangeEvent, ShapeDefinition, ShapeSlot, ShapeSlotState, ShapeStreamHub,
};
use crate::tenant::{TenantConfig, TenantRegistry};
use axum::{
    extract::{
        ws::{Message, WebSocket},
        Path, Query, State,
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio_postgres::{error::SqlState, NoTls};
use tracing::debug;

pub const DEFAULT_MAX_SNAPSHOT_ROWS: usize = 10_000;
pub const MAX_ALLOWED_SNAPSHOT_ROWS: usize = 100_000;
const PG_SNAPSHOT_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_IDLE_SNAPSHOT_CONNS_PER_TENANT: usize = 4;

/// PostgreSQL 18+ single-round-trip MVCC freeze + WAL LSN capture + catalog introspection:
/// - Evaluates `pg_current_wal_lsn()::text` right inside the first query of
///   `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`.
/// - Enforces `k.ord <= i.indnkeyatts` so `PRIMARY KEY (...) INCLUDE (...)` payload
///   columns and PG18 `WITHOUT OVERLAPS` non-key attributes never pollute `pk_ord`.
/// - Reads `a.attgenerated::text` (`""` normal, `"s"` stored, `"v"` PG18 default virtual).
const INTROSPECT_TABLE_SQL: &str = "\
SELECT
  pg_current_wal_lsn()::text AS snapshot_lsn,
  a.attname,
  format_type(a.atttypid, a.atttypmod) AS col_type,
  coalesce(pk.pk_ord, 0) AS pk_ord,
  a.attgenerated::text AS att_generated
FROM pg_namespace n
JOIN pg_class c
  ON c.relnamespace = n.oid
 AND c.relkind IN ('r', 'p', 'v', 'm')
JOIN pg_attribute a
  ON a.attrelid = c.oid
 AND a.attnum > 0
 AND NOT a.attisdropped
LEFT JOIN LATERAL (
  SELECT k.ord::integer AS pk_ord
  FROM pg_index i,
       unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
  WHERE i.indrelid = c.oid
    AND i.indisprimary
    AND k.ord <= i.indnkeyatts
    AND k.attnum = a.attnum
  LIMIT 1
) pk ON true
WHERE n.nspname = $1
  AND c.relname = $2
ORDER BY a.attnum ASC";

pub(crate) fn clamp_max_snapshot_rows(raw: usize) -> usize {
    if raw == 0 {
        DEFAULT_MAX_SNAPSHOT_ROWS
    } else {
        raw.min(MAX_ALLOWED_SNAPSHOT_ROWS)
    }
}

/// Parses a PostgreSQL `pg_lsn` text representation (`"HI/LO"`, e.g. `"0/16B3748"`)
/// into a monotonic 64-bit unsigned integer.
pub fn parse_pg_lsn(raw: &str) -> Option<u64> {
    let (hi_str, lo_str) = raw.trim().split_once('/')?;
    let hi = u32::from_str_radix(hi_str.trim(), 16).ok()?;
    let lo = u32::from_str_radix(lo_str.trim(), 16).ok()?;
    Some((u64::from(hi) << 32) | u64::from(lo))
}

/// Formats a 64-bit WAL LSN back into canonical PostgreSQL `"HI/LO"` notation.
pub fn format_pg_lsn(lsn: u64) -> String {
    let hi = (lsn >> 32) as u32;
    let lo = (lsn & 0xFFFF_FFFF) as u32;
    format!("{hi:X}/{lo:X}")
}

/// Escapes a SQL identifier as `"..."` with embedded quotes doubled (`""`).
pub fn quote_pg_ident(ident: &str) -> String {
    let mut out = String::with_capacity(ident.len() + 2);
    out.push('"');
    for ch in ident.chars() {
        if ch == '"' {
            out.push('"');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

/// Escapes a SQL string literal as `'...'` with embedded single quotes doubled (`''`)
/// for PostgreSQL 18 `JSON_OBJECT('key': t."col" RETURNING jsonb)` key names.
fn quote_pg_literal(lit: &str) -> String {
    let mut out = String::with_capacity(lit.len() + 2);
    out.push('\'');
    for ch in lit.chars() {
        if ch == '\'' {
            out.push('\'');
        }
        out.push(ch);
    }
    out.push('\'');
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotPreference {
    Auto,
    Always,
    Never,
}

impl SnapshotPreference {
    pub fn from_param(raw: Option<&str>) -> Self {
        let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Self::Auto;
        };
        if s.eq_ignore_ascii_case("always")
            || s.eq_ignore_ascii_case("true")
            || s == "1"
            || s.eq_ignore_ascii_case("yes")
        {
            Self::Always
        } else if s.eq_ignore_ascii_case("never")
            || s.eq_ignore_ascii_case("false")
            || s == "0"
            || s.eq_ignore_ascii_case("no")
        {
            Self::Never
        } else {
            Self::Auto
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShapeSnapshotRow {
    pub key: String,
    pub record: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShapeSnapshotPayload {
    /// `"initial"` (on `offset == 0` / explicit snapshot) or `"refetch"` (when
    /// recovering automatically from `must_refetch == true`).
    pub mode: String,
    /// Monotonic Shape stream offset aligned with `lsn`. Apply `rows` as the base
    /// state at `offset`, then apply incremental `changes` with `change.offset > offset`.
    pub offset: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lsn: Option<String>,
    pub row_count: usize,
    pub truncated: bool,
    pub rows: Vec<ShapeSnapshotRow>,
}

#[derive(Debug, Clone)]
pub struct RawTableSnapshot {
    pub lsn: Option<String>,
    pub lsn_u64: Option<u64>,
    pub rows: Vec<ShapeSnapshotRow>,
    pub truncated: bool,
}

pub trait ShapeSnapshotProvider: Send + Sync + 'static {
    fn query_table_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        max_rows: usize,
    ) -> BoxFuture<'a, Result<RawTableSnapshot, String>>;
}

#[derive(Debug, Clone)]
struct IntrospectedColumn {
    name: String,
    sql_type: String,
    pk_ord: i32,
    att_generated: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TenantEndpointKey {
    host: String,
    port: u16,
    db_name: String,
    user: String,
    password: String,
}

impl TenantEndpointKey {
    fn from_tenant(t: &TenantConfig) -> Self {
        Self {
            host: t.db_host.clone(),
            port: t.db_port,
            db_name: t.db_name.clone(),
            user: t.db_user.clone(),
            password: t.db_password.clone(),
        }
    }
}

struct TenantConnPool {
    endpoint: TenantEndpointKey,
    idle: Vec<tokio_postgres::Client>,
}

/// Production PostgreSQL 18+ snapshot provider querying each tenant's table inside a
/// `REPEATABLE READ READ ONLY` transaction with pooled connections and `pg_current_wal_lsn()`.
pub struct PostgresShapeSnapshotProvider {
    registry: Arc<TenantRegistry>,
    pools: DashMap<String, Arc<Mutex<TenantConnPool>>>,
}

impl PostgresShapeSnapshotProvider {
    pub fn new(registry: Arc<TenantRegistry>) -> Arc<Self> {
        Arc::new(Self {
            registry,
            pools: DashMap::new(),
        })
    }

    async fn checkout_tenant_client(
        &self,
        tenant_id: &str,
    ) -> Result<(TenantEndpointKey, tokio_postgres::Client), String> {
        let tenant = self
            .registry
            .resolve_tenant(tenant_id)
            .ok_or_else(|| format!("tenant '{tenant_id}' is not registered"))?;
        let endpoint = TenantEndpointKey::from_tenant(&tenant);

        if let Some(entry) = self.pools.get(tenant_id) {
            let mut guard = entry.lock();
            if guard.endpoint != endpoint {
                guard.endpoint = endpoint.clone();
                guard.idle.clear();
            } else {
                while let Some(client) = guard.idle.pop() {
                    if !client.is_closed() {
                        return Ok((endpoint, client));
                    }
                }
            }
        }

        let cfg = connection_config(&tenant);
        let (client, connection) =
            tokio::time::timeout(PG_SNAPSHOT_CONNECT_TIMEOUT, cfg.connect(NoTls))
                .await
                .map_err(|_| format!("timed out connecting to tenant '{tenant_id}' database"))?
                .map_err(|e| format!("failed to connect to tenant '{tenant_id}' database: {e}"))?;
        tokio::spawn(async move {
            if let Err(err) = connection.await {
                debug!(error = %err, "Tenant shape snapshot connection closed");
            }
        });
        Ok((endpoint, client))
    }

    fn return_tenant_client(
        &self,
        tenant_id: &str,
        endpoint: TenantEndpointKey,
        client: tokio_postgres::Client,
    ) {
        if client.is_closed() {
            return;
        }
        let pool = self
            .pools
            .entry(tenant_id.to_owned())
            .or_insert_with(|| {
                Arc::new(Mutex::new(TenantConnPool {
                    endpoint: endpoint.clone(),
                    idle: Vec::with_capacity(MAX_IDLE_SNAPSHOT_CONNS_PER_TENANT),
                }))
            })
            .clone();
        let mut guard = pool.lock();
        if guard.endpoint == endpoint && guard.idle.len() < MAX_IDLE_SNAPSHOT_CONNS_PER_TENANT {
            guard.idle.push(client);
        }
    }
}

fn build_pg18_json_object_expr<'a>(cols: impl IntoIterator<Item = &'a str>) -> String {
    let entries: Vec<String> = cols
        .into_iter()
        .map(|col| format!("{}: t.{}", quote_pg_literal(col), quote_pg_ident(col)))
        .collect();
    if entries.is_empty() {
        "'{}'::jsonb".to_owned()
    } else {
        format!("JSON_OBJECT({} RETURNING jsonb)", entries.join(", "))
    }
}

fn build_snapshot_select_sql(
    definition: &ShapeDefinition,
    table_cols: &[IntrospectedColumn],
    max_rows: usize,
) -> Option<(String, Vec<String>)> {
    let by_name: HashMap<&str, &IntrospectedColumn> =
        table_cols.iter().map(|c| (c.name.as_str(), c)).collect();

    // If `where_eq` references a column that does not exist on the table, no row can match.
    for filter_col in definition.where_eq.keys() {
        if !by_name.contains_key(filter_col.as_str()) {
            return None;
        }
    }

    // Primary-key columns in declared composite PK order (`pk_ord = 1, 2, ...`).
    let mut pk_cols: Vec<&IntrospectedColumn> =
        table_cols.iter().filter(|c| c.pk_ord > 0).collect();
    pk_cols.sort_by_key(|c| c.pk_ord);
    let key_cols: Vec<&str> = if !pk_cols.is_empty() {
        pk_cols.iter().map(|c| c.name.as_str()).collect()
    } else if by_name.contains_key("id") {
        vec!["id"]
    } else {
        table_cols
            .iter()
            .filter(|c| c.att_generated != "v")
            .map(|c| c.name.as_str())
            .collect()
    };

    let row_key_expr = if key_cols.len() == 1 {
        format!("(t.{})::text", quote_pg_ident(key_cols[0]))
    } else {
        let parts: Vec<String> = key_cols
            .iter()
            .map(|c| format!("(t.{})::text", quote_pg_ident(c)))
            .collect();
        format!("concat_ws(':', {})", parts.join(", "))
    };

    // PostgreSQL 18+ SQL/JSON projection:
    // - On wildcard `columns = []`: exclude PG18 `VIRTUAL` generated columns (`attgenerated = 'v'`)
    //   because PG18 never writes virtual columns to WAL (`wal2json` never emits them), keeping
    //   initial snapshot row schemas 100% consistent with subsequent CDC delta records.
    // - On explicit `columns`: project every requested existing column (including PG18 `VIRTUAL`
    //   or `STORED` generated columns) via `JSON_OBJECT(... RETURNING jsonb)`.
    let row_json_expr = if definition.columns.is_empty() {
        let has_virtual = table_cols.iter().any(|c| c.att_generated == "v");
        if has_virtual {
            build_pg18_json_object_expr(
                table_cols
                    .iter()
                    .filter(|c| c.att_generated != "v")
                    .map(|c| c.name.as_str()),
            )
        } else {
            "to_jsonb(t)".to_owned()
        }
    } else {
        let mut seen = std::collections::HashSet::new();
        let mut projected = Vec::new();
        for col in &definition.columns {
            if by_name.contains_key(col.as_str()) && seen.insert(col.as_str()) {
                projected.push(col.as_str());
            }
        }
        build_pg18_json_object_expr(projected)
    };

    // Deterministic sorted `where_eq` predicates with `$N` bound parameters.
    let mut sorted_filters: Vec<(&String, &Value)> = definition.where_eq.iter().collect();
    sorted_filters.sort_by(|a, b| a.0.cmp(b.0));

    let mut params: Vec<String> = Vec::new();
    let mut predicates: Vec<String> = Vec::new();
    for (col_name, expected) in sorted_filters {
        let col_meta = by_name[col_name.as_str()];
        let qcol = format!("t.{}", quote_pg_ident(col_name));
        match expected {
            Value::Null => {
                predicates.push(format!("{qcol} IS NULL"));
            }
            Value::Object(_) | Value::Array(_) => {
                params.push(expected.to_string());
                let idx = params.len();
                predicates.push(format!("({qcol})::jsonb = (${idx}::text)::jsonb"));
            }
            Value::String(s) => {
                params.push(s.clone());
                let idx = params.len();
                predicates.push(format!("{qcol} = (${idx}::text)::{}", col_meta.sql_type));
            }
            Value::Number(n) => {
                params.push(n.to_string());
                let idx = params.len();
                predicates.push(format!("{qcol} = (${idx}::text)::{}", col_meta.sql_type));
            }
            Value::Bool(b) => {
                params.push(b.to_string());
                let idx = params.len();
                predicates.push(format!("{qcol} = (${idx}::text)::{}", col_meta.sql_type));
            }
        }
    }

    let where_sql = if predicates.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", predicates.join(" AND "))
    };

    let order_parts: Vec<String> = key_cols
        .iter()
        .map(|c| format!("t.{} ASC NULLS LAST", quote_pg_ident(c)))
        .collect();
    let order_sql = if order_parts.is_empty() {
        String::new()
    } else {
        format!(" ORDER BY {}", order_parts.join(", "))
    };

    let fetch_limit = clamp_max_snapshot_rows(max_rows).saturating_add(1);
    let table_ref = format!(
        "{}.{}",
        quote_pg_ident(&definition.schema),
        quote_pg_ident(&definition.table)
    );
    let sql = format!(
        "SELECT {row_key_expr} AS row_key, {row_json_expr} AS row_json FROM {table_ref} t{where_sql}{order_sql} LIMIT {fetch_limit}"
    );
    Some((sql, params))
}

impl ShapeSnapshotProvider for PostgresShapeSnapshotProvider {
    fn query_table_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        max_rows: usize,
    ) -> BoxFuture<'a, Result<RawTableSnapshot, String>> {
        Box::pin(async move {
            let bounded_max = clamp_max_snapshot_rows(max_rows);
            let (endpoint, client) = self.checkout_tenant_client(tenant_id).await?;

            client
                .batch_execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
                .await
                .map_err(|e| format!("failed to open REPEATABLE READ snapshot tx: {e}"))?;

            // First query inside `REPEATABLE READ` freezes the MVCC transaction snapshot,
            // captures `pg_current_wal_lsn()::text`, and introspects PG18 catalog metadata.
            let meta_rows = match client
                .query(
                    INTROSPECT_TABLE_SQL,
                    &[&definition.schema, &definition.table],
                )
                .await
            {
                Ok(rows) => rows,
                Err(err) => {
                    let _ = client.batch_execute("ROLLBACK").await;
                    return Err(format!(
                        "failed to introspect {}.{}: {err}",
                        definition.schema, definition.table
                    ));
                }
            };

            if meta_rows.is_empty() {
                let _ = client.batch_execute("ROLLBACK").await;
                return Err(format!(
                    "table {}.{} does not exist",
                    definition.schema, definition.table
                ));
            }

            let cutover_lsn: Option<String> = meta_rows[0].get(0);
            let cutover_lsn_u64 = cutover_lsn.as_deref().and_then(parse_pg_lsn);

            let cols: Vec<IntrospectedColumn> = meta_rows
                .into_iter()
                .map(|r| IntrospectedColumn {
                    name: r.get(1),
                    sql_type: r.get(2),
                    pk_ord: r.get(3),
                    att_generated: r.get(4),
                })
                .collect();

            let Some((select_sql, param_values)) =
                build_snapshot_select_sql(definition, &cols, bounded_max)
            else {
                if client.batch_execute("COMMIT").await.is_ok() {
                    self.return_tenant_client(tenant_id, endpoint, client);
                }
                return Ok(RawTableSnapshot {
                    lsn: cutover_lsn,
                    lsn_u64: cutover_lsn_u64,
                    rows: Vec::new(),
                    truncated: false,
                });
            };

            let param_refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = param_values
                .iter()
                .map(|s| s as &(dyn tokio_postgres::types::ToSql + Sync))
                .collect();

            let query_res = client.query(&select_sql, &param_refs).await;
            let commit_ok = client.batch_execute("COMMIT").await.is_ok();
            if commit_ok && query_res.is_ok() {
                self.return_tenant_client(tenant_id, endpoint, client);
            }

            let db_rows = match query_res {
                Ok(rows) => rows,
                Err(err) if err.code() == Some(&SqlState::INVALID_TEXT_REPRESENTATION) => {
                    return Ok(RawTableSnapshot {
                        lsn: cutover_lsn,
                        lsn_u64: cutover_lsn_u64,
                        rows: Vec::new(),
                        truncated: false,
                    });
                }
                Err(err) => {
                    return Err(format!(
                        "snapshot SELECT on {}.{} failed: {err}",
                        definition.schema, definition.table
                    ));
                }
            };

            let truncated = db_rows.len() > bounded_max;
            let mut rows = Vec::with_capacity(db_rows.len().min(bounded_max));
            for row in db_rows.into_iter().take(bounded_max) {
                let key: String = row.get::<_, Option<String>>(0).unwrap_or_default();
                let record: Value = row.get(1);
                rows.push(ShapeSnapshotRow { key, record });
            }

            Ok(RawTableSnapshot {
                lsn: cutover_lsn,
                lsn_u64: cutover_lsn_u64,
                rows,
                truncated,
            })
        })
    }
}

/// Deterministic in-memory snapshot provider for unit and PGv3 wire-protocol
/// fixtures without an external `initdb` process.
type MemoryTableMap = HashMap<(String, String, String), BTreeMap<String, Value>>;

#[derive(Default)]
pub struct MemoryShapeSnapshotProvider {
    tables: RwLock<MemoryTableMap>,
    current_lsn: RwLock<Option<String>>,
}

impl MemoryShapeSnapshotProvider {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn set_current_lsn(&self, lsn: Option<&str>) {
        *self.current_lsn.write() = lsn.map(str::to_owned);
    }

    pub fn upsert_row(&self, tenant_id: &str, schema: &str, table: &str, key: &str, row: Value) {
        let mut guard = self.tables.write();
        guard
            .entry((tenant_id.to_owned(), schema.to_owned(), table.to_owned()))
            .or_default()
            .insert(key.to_owned(), row);
    }

    pub fn remove_row(&self, tenant_id: &str, schema: &str, table: &str, key: &str) {
        if let Some(map) = self.tables.write().get_mut(&(
            tenant_id.to_owned(),
            schema.to_owned(),
            table.to_owned(),
        )) {
            map.remove(key);
        }
    }
}

impl ShapeSnapshotProvider for MemoryShapeSnapshotProvider {
    fn query_table_snapshot<'a>(
        &'a self,
        tenant_id: &'a str,
        definition: &'a ShapeDefinition,
        max_rows: usize,
    ) -> BoxFuture<'a, Result<RawTableSnapshot, String>> {
        Box::pin(async move {
            let bounded_max = clamp_max_snapshot_rows(max_rows);
            let lsn = self.current_lsn.read().clone();
            let lsn_u64 = lsn.as_deref().and_then(parse_pg_lsn);
            let guard = self.tables.read();
            let Some(table_rows) = guard.get(&(
                tenant_id.to_owned(),
                definition.schema.clone(),
                definition.table.clone(),
            )) else {
                return Ok(RawTableSnapshot {
                    lsn,
                    lsn_u64,
                    rows: Vec::new(),
                    truncated: false,
                });
            };

            let mut matched = Vec::new();
            for (k, raw_record) in table_rows {
                if let Some(projected) = definition.matches_and_project(raw_record) {
                    matched.push(ShapeSnapshotRow {
                        key: k.clone(),
                        record: projected,
                    });
                }
            }
            let truncated = matched.len() > bounded_max;
            matched.truncate(bounded_max);
            Ok(RawTableSnapshot {
                lsn,
                lsn_u64,
                rows: matched,
                truncated,
            })
        })
    }
}

fn align_raw_snapshot_with_slot(
    slot: &Arc<ShapeSlot>,
    pre_snapshot_offset: u64,
    raw: RawTableSnapshot,
    mode: &str,
) -> (ShapeSnapshotPayload, Vec<ShapeChangeEvent>, u64, u64) {
    let mut state = slot.inner.write();
    let is_post = |ev: &ShapeChangeEvent, lsns: &BTreeMap<u64, u64>| -> bool {
        match (raw.lsn_u64, lsns.get(&ev.offset).copied()) {
            (Some(snap_lsn), Some(ev_lsn)) => ev_lsn > snap_lsn,
            _ => ev.offset > pre_snapshot_offset,
        }
    };

    let post_events: Vec<ShapeChangeEvent> = state
        .buffer
        .iter()
        .filter(|ev| is_post(ev, &state.offset_lsns))
        .cloned()
        .collect();

    // Seed `known_keys` from the authoritative table snapshot, then replay any
    // post-snapshot deltas so `REPLICA IDENTITY DEFAULT` DELETEs and out-of-filter
    // UPDATEs accurately track pre-existing rows!
    for snap_row in &raw.rows {
        if !snap_row.key.is_empty() {
            state.known_keys.insert(snap_row.key.clone());
        }
    }
    for ev in &post_events {
        ShapeSlotState::apply_key_membership(&mut state.known_keys, &ev.op, &ev.key);
    }

    let snapshot_offset = match post_events.first() {
        Some(first_post) => first_post.offset.saturating_sub(1),
        None => state.next_offset,
    };
    let min_retained_offset = state
        .buffer
        .front()
        .map(|e| e.offset)
        .unwrap_or(state.next_offset);
    let next_offset = state.next_offset;

    let payload = ShapeSnapshotPayload {
        mode: mode.to_owned(),
        offset: snapshot_offset,
        lsn: raw.lsn,
        row_count: raw.rows.len(),
        truncated: raw.truncated,
        rows: raw.rows,
    };
    (payload, post_events, next_offset, min_retained_offset)
}

impl ShapeStreamHub {
    pub fn set_snapshot_provider(&self, provider: Arc<dyn ShapeSnapshotProvider>) {
        *self.snapshot_provider.write() = Some(provider);
    }

    pub fn has_snapshot_provider(&self) -> bool {
        self.snapshot_provider.read().is_some()
    }

    pub fn snapshots_total(&self) -> u64 {
        self.snapshots_total.load(Ordering::Relaxed)
    }

    pub(crate) fn snapshot_provider(&self) -> Option<Arc<dyn ShapeSnapshotProvider>> {
        self.snapshot_provider.read().clone()
    }

    pub(crate) fn record_snapshot_served(&self) {
        self.snapshots_total.fetch_add(1, Ordering::Relaxed);
        metrics::counter!("supacloud_realtime_shape_snapshots_total").increment(1);
    }

    /// Resolves whether `(tenant_id, shape_key)` exists in RAM or persistent storage,
    /// returning the hydrated `ShapeSlot` when found.
    pub(crate) async fn find_existing_slot(
        self: &Arc<Self>,
        tenant_id: &str,
        shape_key: &str,
    ) -> Option<Arc<ShapeSlot>> {
        let skey = canonical_shape_key(shape_key);
        if self
            .shapes
            .contains_key(&(tenant_id.to_owned(), skey.clone()))
        {
            let slot = self.ensure_hydrated(tenant_id, &skey).await;
            let exists = {
                let st = slot.inner.read();
                st.has_data || st.definition_explicit || st.next_offset > 0
            };
            if exists {
                return Some(slot);
            }
        }
        if let Some(store) = self.store() {
            if let Ok(Some(_)) = store.load_stream(tenant_id, &skey).await {
                return Some(self.ensure_hydrated(tenant_id, &skey).await);
            }
        }
        None
    }
}

#[derive(Debug, Deserialize)]
pub struct SnapshotShapeQuery {
    pub limit: Option<usize>,
}

/// Dedicated `GET /api/tenants/{id}/shapes/{shape}/snapshot` endpoint returning an
/// LSN-aligned consistent snapshot + any post-snapshot WAL changes.
pub async fn api_snapshot_shape(
    State(state): State<AppState>,
    Path((tenant_id, shape_key)): Path<(String, String)>,
    Query(query): Query<SnapshotShapeQuery>,
) -> Response {
    let Some(provider) = state.shape_hub.snapshot_provider() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "Shape snapshot provider is not configured" })),
        )
            .into_response();
    };

    state.pg_manager.sync_if_ready(&tenant_id).await;
    let Some(slot) = state
        .shape_hub
        .find_existing_slot(&tenant_id, &shape_key)
        .await
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Shape stream not found" })),
        )
            .into_response();
    };

    let (definition, pre_offset) = {
        let st = slot.inner.read();
        (st.definition.clone(), st.next_offset)
    };
    let max_rows = query
        .limit
        .unwrap_or_else(|| state.shape_hub.max_snapshot_rows());

    let raw = match provider
        .query_table_snapshot(&tenant_id, &definition, max_rows)
        .await
    {
        Ok(raw) => raw,
        Err(err) => {
            return (StatusCode::BAD_GATEWAY, Json(json!({ "error": err }))).into_response();
        }
    };

    // Drain any WAL committed concurrently during the snapshot `SELECT` so
    // `align_raw_snapshot_with_slot` separates `<= snapshot_lsn` from `> snapshot_lsn`.
    state.pg_manager.sync_if_ready(&tenant_id).await;

    let (snapshot, post_changes, next_offset, min_retained_offset) =
        align_raw_snapshot_with_slot(&slot, pre_offset, raw, "initial");
    state.shape_hub.record_snapshot_served();
    if slot.active_subscribers.load(Ordering::Acquire) == 0 {
        state
            .shape_hub
            .schedule_idle_eviction(&tenant_id, &definition.shape_key, &slot);
    }

    Json(json!({
        "shape_key": definition.shape_key,
        "next_offset": next_offset,
        "min_retained_offset": min_retained_offset,
        "up_to_date": true,
        "snapshot": snapshot,
        "changes": post_changes,
    }))
    .into_response()
}

/// Executes an HTTP `/pull` with automatic initial (`offset == 0`) or recovery
/// (`must_refetch == true`) consistent table snapshot + WAL LSN alignment.
pub(crate) async fn pull_shape_aligned(
    state: &AppState,
    tenant_id: &str,
    shape_key: &str,
    since_offset: u64,
    limit: usize,
    pref: SnapshotPreference,
    snapshot_limit: Option<usize>,
) -> crate::shape_stream::ShapePullResponse {
    state.pg_manager.sync_if_ready(tenant_id).await;
    let base = state
        .shape_hub
        .pull_persisted(tenant_id, shape_key, since_offset, limit)
        .await;

    if pref == SnapshotPreference::Never {
        return base;
    }
    let Some(provider) = state.shape_hub.snapshot_provider() else {
        return base;
    };

    let want_snapshot = match pref {
        SnapshotPreference::Always => true,
        SnapshotPreference::Auto => since_offset == 0 || base.must_refetch,
        SnapshotPreference::Never => false,
    };
    if !want_snapshot {
        return base;
    }

    let Some(slot) = state
        .shape_hub
        .find_existing_slot(tenant_id, shape_key)
        .await
    else {
        return base;
    };

    let (definition, pre_offset) = {
        let st = slot.inner.read();
        (st.definition.clone(), st.next_offset)
    };
    let max_rows = snapshot_limit.unwrap_or_else(|| state.shape_hub.max_snapshot_rows());
    let mode = if base.must_refetch {
        "refetch"
    } else {
        "initial"
    };

    let raw = match provider
        .query_table_snapshot(tenant_id, &definition, max_rows)
        .await
    {
        Ok(raw) => raw,
        Err(err) => {
            debug!(
                tenant = %tenant_id,
                shape = %shape_key,
                error = %err,
                "Consistent shape snapshot query skipped; falling back to ring buffer pull"
            );
            return base;
        }
    };

    state.pg_manager.sync_if_ready(tenant_id).await;
    let (snapshot, mut post_changes, next_offset, min_retained_offset) =
        align_raw_snapshot_with_slot(&slot, pre_offset, raw, mode);
    state.shape_hub.record_snapshot_served();

    let bounded_limit = limit.clamp(1, 2000);
    if post_changes.len() > bounded_limit {
        post_changes.truncate(bounded_limit);
    }
    let last_delivered = post_changes
        .last()
        .map(|c| c.offset)
        .unwrap_or(snapshot.offset);
    let up_to_date = last_delivered >= next_offset;

    if slot.active_subscribers.load(Ordering::Acquire) == 0 {
        state
            .shape_hub
            .schedule_idle_eviction(tenant_id, &definition.shape_key, &slot);
    }

    crate::shape_stream::ShapePullResponse {
        shape_key: definition.shape_key,
        next_offset,
        min_retained_offset,
        must_refetch: base.must_refetch,
        up_to_date,
        changes: post_changes,
        snapshot: Some(snapshot),
    }
}

/// Handles `/realtime/v1/shapes/{tenant}/{shape}` WebSocket streaming with
/// automatic consistent snapshot handshake on initial subscribe (`offset == 0`)
/// and expired cursor recovery (`must_refetch == true`).
pub(crate) async fn serve_shape_websocket_aligned(
    socket: WebSocket,
    state: AppState,
    tenant_id: String,
    shape_key: String,
    since_offset: u64,
    pref: SnapshotPreference,
    snapshot_limit: Option<usize>,
) {
    state.pg_manager.sync_if_ready(&tenant_id).await;
    let (mut next_offset, mut backlog, must_refetch, mut rx, _lease) = state
        .shape_hub
        .subscribe_persisted(&tenant_id, &shape_key, since_offset)
        .await;

    let mut maybe_snapshot: Option<ShapeSnapshotPayload> = None;
    let mut recovered_via_snapshot = false;

    if pref != SnapshotPreference::Never {
        if let Some(provider) = state.shape_hub.snapshot_provider() {
            let want_snapshot = match pref {
                SnapshotPreference::Always => true,
                SnapshotPreference::Auto => since_offset == 0 || must_refetch,
                SnapshotPreference::Never => false,
            };
            if want_snapshot {
                if let Some(slot) = state
                    .shape_hub
                    .find_existing_slot(&tenant_id, &shape_key)
                    .await
                {
                    let (definition, pre_offset) = {
                        let st = slot.inner.read();
                        (st.definition.clone(), st.next_offset)
                    };
                    let max_rows =
                        snapshot_limit.unwrap_or_else(|| state.shape_hub.max_snapshot_rows());
                    let mode = if must_refetch { "refetch" } else { "initial" };

                    match provider
                        .query_table_snapshot(&tenant_id, &definition, max_rows)
                        .await
                    {
                        Ok(raw) => {
                            state.pg_manager.sync_if_ready(&tenant_id).await;
                            // Atomically align snapshot + post-snapshot backlog + fresh broadcast
                            // receiver under the slot lock so zero live WAL events slip between!
                            let (snap_payload, post_events, aligned_next) = {
                                let (snap, post, aligned_next, _) =
                                    align_raw_snapshot_with_slot(&slot, pre_offset, raw, mode);
                                rx = slot.tx.subscribe();
                                (snap, post, aligned_next)
                            };
                            state.shape_hub.record_snapshot_served();
                            next_offset = aligned_next;
                            backlog = post_events;
                            recovered_via_snapshot = must_refetch;

                            // Emit explicit `shape_snapshot` frame whenever:
                            // - `must_refetch` triggered cache replacement (even if table is now empty!)
                            // - caller explicitly asked for `snapshot=always` / `snapshot=true`
                            // - initial `offset == 0` found pre-existing matching rows in the table!
                            if must_refetch
                                || pref == SnapshotPreference::Always
                                || !snap_payload.rows.is_empty()
                            {
                                maybe_snapshot = Some(snap_payload);
                            }
                        }
                        Err(err) => {
                            debug!(
                                tenant = %tenant_id,
                                shape = %shape_key,
                                error = %err,
                                "WebSocket shape snapshot query skipped; using ring buffer backlog"
                            );
                        }
                    }
                }
            }
        }
    }

    let (mut ws_sender, mut ws_receiver) = socket.split();

    if let Some(snap) = maybe_snapshot {
        let mut frame_obj = json!({
            "event": "shape_snapshot",
            "shape_key": shape_key,
            "mode": snap.mode,
            "offset": snap.offset,
            "row_count": snap.row_count,
            "truncated": snap.truncated,
            "rows": snap.rows,
            "must_refetch": must_refetch,
        });
        if let Some(lsn) = snap.lsn {
            frame_obj["lsn"] = Value::String(lsn);
        }
        if must_refetch {
            frame_obj["requested_offset"] = json!(since_offset);
        }
        if ws_sender
            .send(Message::Text(frame_obj.to_string().into()))
            .await
            .is_err()
        {
            return;
        }
    } else if must_refetch {
        let gap_frame = json!({
            "event": "shape_offset_expired",
            "shape_key": shape_key,
            "requested_offset": since_offset,
            "next_offset": next_offset,
        })
        .to_string();
        if ws_sender
            .send(Message::Text(gap_frame.into()))
            .await
            .is_err()
        {
            return;
        }
    }

    for ev in backlog {
        let frame = json!({
            "event": "shape_change",
            "change": ev,
        })
        .to_string();
        if ws_sender.send(Message::Text(frame.into())).await.is_err() {
            return;
        }
    }

    let effective_must_refetch = if recovered_via_snapshot {
        false
    } else {
        must_refetch
    };
    let mut up_to_date_obj = json!({
        "event": "shape_up_to_date",
        "shape_key": shape_key,
        "offset": next_offset,
        "must_refetch": effective_must_refetch,
    });
    if recovered_via_snapshot {
        up_to_date_obj["recovered_via_snapshot"] = Value::Bool(true);
    }
    if ws_sender
        .send(Message::Text(up_to_date_obj.to_string().into()))
        .await
        .is_err()
    {
        return;
    }

    let send_task = tokio::spawn(async move {
        while let Ok(ev) = rx.recv().await {
            if ev.offset <= next_offset {
                continue;
            }
            let text = json!({
                "event": "shape_change",
                "change": ev,
            })
            .to_string();
            if ws_sender.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = ws_receiver.next().await {
        if matches!(msg, Message::Close(_)) {
            break;
        }
    }

    send_task.abort();
    debug!(tenant = %tenant_id, shape = %shape_key, "Shape stream WebSocket closed");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shape_store::MemoryShapeStreamStore;
    use crate::shape_stream::ShapePersistenceConfig;

    #[test]
    fn pg_lsn_roundtrips_and_compares_monotonically() {
        let a = parse_pg_lsn("0/16B3748").unwrap();
        let b = parse_pg_lsn("0/16B3790").unwrap();
        let c = parse_pg_lsn("1/00000010").unwrap();
        assert!(a < b && b < c);
        assert_eq!(format_pg_lsn(a), "0/16B3748");
        assert_eq!(format_pg_lsn(c), "1/10");
        assert!(parse_pg_lsn("not-an-lsn").is_none());
    }

    #[test]
    fn build_snapshot_select_sql_uses_pg18_json_object_and_handles_virtual_generated_columns() {
        let cols = vec![
            IntrospectedColumn {
                name: "org_id".into(),
                sql_type: "text".into(),
                pk_ord: 1,
                att_generated: String::new(),
            },
            IntrospectedColumn {
                name: "line\"no".into(),
                sql_type: "integer".into(),
                pk_ord: 2,
                att_generated: String::new(),
            },
            IntrospectedColumn {
                name: "title".into(),
                sql_type: "text".into(),
                pk_ord: 0,
                att_generated: String::new(),
            },
            IntrospectedColumn {
                name: "deleted_at".into(),
                sql_type: "timestamp with time zone".into(),
                pk_ord: 0,
                att_generated: String::new(),
            },
            IntrospectedColumn {
                name: "display'label".into(),
                sql_type: "text".into(),
                pk_ord: 0,
                att_generated: "s".into(),
            },
            IntrospectedColumn {
                name: "virtual_total".into(),
                sql_type: "numeric(12,2)".into(),
                pk_ord: 0,
                att_generated: "v".into(),
            },
            IntrospectedColumn {
                name: "secret".into(),
                sql_type: "text".into(),
                pk_ord: 0,
                att_generated: String::new(),
            },
        ];

        let mut where_eq = HashMap::new();
        where_eq.insert("org_id".into(), json!("org-1'; DROP TABLE tasks;--"));
        where_eq.insert("deleted_at".into(), Value::Null);

        // 1. Explicit projection uses PG18 `JSON_OBJECT(... RETURNING jsonb)` and
        //    escapes single quotes in JSON keys (`'display''label'`).
        let def = ShapeDefinition {
            tenant_id: "t1".into(),
            shape_key: "items".into(),
            schema: "public".into(),
            table: "order_items".into(),
            where_eq: where_eq.clone(),
            columns: vec!["title".into(), "org_id".into(), "display'label".into()],
            max_buffer: 100,
        };

        let (sql, params) = build_snapshot_select_sql(&def, &cols, 500).expect("valid sql");
        assert_eq!(params, vec!["org-1'; DROP TABLE tasks;--".to_string()]);
        assert!(
            !sql.contains("DROP TABLE"),
            "filter values must never be interpolated into SQL"
        );
        assert!(
            !sql.contains("\"secret\""),
            "unprojected secret column must not be selected"
        );
        assert!(
            sql.contains(
                "JSON_OBJECT('title': t.\"title\", 'org_id': t.\"org_id\", 'display''label': t.\"display'label\" RETURNING jsonb)"
            ),
            "must emit PG18 native JSON_OBJECT(... RETURNING jsonb): {sql}"
        );
        assert!(sql
            .contains("concat_ws(':', (t.\"org_id\")::text, (t.\"line\"\"no\")::text) AS row_key"));
        assert!(sql.contains("t.\"deleted_at\" IS NULL"));
        assert!(sql.contains("t.\"org_id\" = ($1::text)::text"));
        assert!(sql.contains("LIMIT 501"));

        // 2. Wildcard `columns = []` automatically excludes PG18 `VIRTUAL` generated
        //    columns (`att_generated = 'v'`) so snapshot schema matches `wal2json` CDC!
        let wildcard_def = ShapeDefinition {
            columns: Vec::new(),
            ..def.clone()
        };
        let (wildcard_sql, _) =
            build_snapshot_select_sql(&wildcard_def, &cols, 100).expect("valid wildcard sql");
        assert!(
            !wildcard_sql.contains("\"virtual_total\""),
            "wildcard projection must exclude non-WAL PG18 virtual generated column: {wildcard_sql}"
        );
        assert!(
            wildcard_sql.contains("\"display'label\""),
            "wildcard projection must preserve PG18 STORED generated column: {wildcard_sql}"
        );

        // 3. Explicit `columns` requesting a PG18 `VIRTUAL` generated column evaluates it!
        let explicit_virtual_def = ShapeDefinition {
            columns: vec!["org_id".into(), "virtual_total".into()],
            ..def
        };
        let (virtual_sql, _) =
            build_snapshot_select_sql(&explicit_virtual_def, &cols, 100).expect("virtual sql");
        assert!(virtual_sql.contains("'virtual_total': t.\"virtual_total\""));
    }

    #[tokio::test]
    async fn lsn_alignment_separates_pre_snapshot_and_post_snapshot_wal_events_and_seeds_known_keys(
    ) {
        let store = MemoryShapeStreamStore::new();
        let hub = ShapeStreamHub::with_store(store, ShapePersistenceConfig::default());
        let snap = MemoryShapeSnapshotProvider::new();
        hub.set_snapshot_provider(snap.clone());

        let mut where_eq = HashMap::new();
        where_eq.insert("org_id".into(), json!("org-1"));
        hub.register_shape_persisted(ShapeDefinition {
            tenant_id: "t-align".into(),
            shape_key: "org1-tasks".into(),
            schema: "public".into(),
            table: "tasks".into(),
            where_eq,
            columns: vec!["id".into(), "title".into(), "org_id".into()],
            max_buffer: 64,
        })
        .await;

        // Pre-existing row `id = 10` (already in DB at snapshot LSN `0/1000`) + `id = 20` (org-2)
        snap.upsert_row(
            "t-align",
            "public",
            "tasks",
            "10",
            json!({"id": 10, "title": "Pre-existing", "org_id": "org-1", "secret": "strip"}),
        );
        snap.upsert_row(
            "t-align",
            "public",
            "tasks",
            "20",
            json!({"id": 20, "title": "Other Org", "org_id": "org-2"}),
        );
        snap.set_current_lsn(Some("0/1000"));

        let slot = hub
            .find_existing_slot("t-align", "org1-tasks")
            .await
            .unwrap();
        let def = slot.inner.read().definition.clone();
        let pre_offset = slot.inner.read().next_offset;

        let raw = snap
            .query_table_snapshot("t-align", &def, 100)
            .await
            .unwrap();

        // Simulate two WAL events drained right after snapshot:
        // - Event 1 at LSN `0/0FF0` (<= `0/1000`, ALREADY in snapshot!)
        // - Event 2 at LSN `0/1050` (> `0/1000`, committed AFTER snapshot!)
        hub.ingest_wal_change(
            "t-align",
            &json!({
                "_lsn": "0/0FF0",
                "action": "I",
                "schema": "public",
                "table": "tasks",
                "columns": [
                    {"name": "id", "type": "integer", "value": 10},
                    {"name": "title", "type": "text", "value": "Pre-existing"},
                    {"name": "org_id", "type": "text", "value": "org-1"}
                ],
                "pk": [{"name": "id", "type": "integer"}]
            }),
        )
        .await
        .unwrap();
        hub.ingest_wal_change(
            "t-align",
            &json!({
                "_lsn": "0/1050",
                "action": "I",
                "schema": "public",
                "table": "tasks",
                "columns": [
                    {"name": "id", "type": "integer", "value": 11},
                    {"name": "title", "type": "text", "value": "Concurrent Post-Snapshot"},
                    {"name": "org_id", "type": "text", "value": "org-1"}
                ],
                "pk": [{"name": "id", "type": "integer"}]
            }),
        )
        .await
        .unwrap();

        let (payload, post_changes, next_offset, _) =
            align_raw_snapshot_with_slot(&slot, pre_offset, raw, "initial");

        // Offset 1 (`0/0FF0` <= `0/1000`) is absorbed into `payload.offset = 1`,
        // while Offset 2 (`0/1050` > `0/1000`) is delivered as the sole post-snapshot delta!
        assert_eq!(payload.offset, 1);
        assert_eq!(payload.lsn.as_deref(), Some("0/1000"));
        assert_eq!(payload.row_count, 1);
        assert_eq!(payload.rows[0].key, "10");
        assert!(payload.rows[0].record.get("secret").is_none());

        assert_eq!(post_changes.len(), 1);
        assert_eq!(post_changes[0].offset, 2);
        assert_eq!(post_changes[0].key, "11");
        assert_eq!(next_offset, 2);

        // And because `known_keys` was seeded with pre-existing row `"10"`, a later
        // REPLICA IDENTITY DEFAULT DELETE on `"10"` is delivered cleanly at offset 3!
        let del_preexisting = hub
            .ingest_wal_change(
                "t-align",
                &json!({
                    "_lsn": "0/1100",
                    "action": "D",
                    "schema": "public",
                    "table": "tasks",
                    "identity": [{"name": "id", "type": "integer", "value": 10}],
                    "pk": [{"name": "id", "type": "integer"}]
                }),
            )
            .await
            .unwrap();
        assert_eq!(del_preexisting, 1);
        let (_, deltas, _) = hub.pull("t-align", "org1-tasks", 2, 10);
        assert_eq!(deltas.len(), 1);
        assert_eq!(deltas[0].op, "delete");
        assert_eq!(deltas[0].key, "10");
    }
}
