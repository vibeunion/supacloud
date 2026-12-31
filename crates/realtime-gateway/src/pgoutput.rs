//! Pure-Rust PostgreSQL v3 `pgoutput` (proto_version `1`) streaming logical replication
//! client and binary frame decoder.
//!
//! Replaces 100ms SQL polling over `wal2json` with kernel-pushed `CopyBoth` WAL streaming:
//! - Zero idle SQL QPS when no transactions commit.
//! - Sub-5ms commit-to-fanout latency.
//! - Zero dependency on external `wal2json` C extensions (uses built-in PostgreSQL `pgoutput`).
//! - Bounded per-transaction memory with automatic `(schema, table, op)` invalidation coalescing.

use crate::broadcast::TableInvalidationTick;
use crate::shape_cdc::{extract_row_key, WalMutationKind, WalTableMutation};
use crate::shape_snapshot::{format_pg_lsn, parse_pg_lsn};
use crate::tenant::TenantConfig;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
#[cfg(unix)]
use tokio::net::UnixStream;
use tracing::warn;
use uuid::Uuid;

/// Difference between Unix epoch (1970-01-01) and PostgreSQL epoch (2000-01-01) in microseconds.
pub const PG_EPOCH_OFFSET_MICROS: i64 = 946_684_800_000_000;

/// Maximum buffered row mutations kept for a single uncommitted transaction.
const MAX_TX_BUFFERED_MUTATIONS: usize = 16_384;

/// Maximum allowed single PGv3 backend message size (64 MiB).
const MAX_PG_FRAME_BYTES: usize = 64 * 1024 * 1024;

const PG_OID_BOOL: u32 = 16;
const PG_OID_INT8: u32 = 20;
const PG_OID_INT2: u32 = 21;
const PG_OID_INT4: u32 = 23;
const PG_OID_OID: u32 = 26;
const PG_OID_JSON: u32 = 114;
const PG_OID_FLOAT4: u32 = 700;
const PG_OID_FLOAT8: u32 = 701;
const PG_OID_JSONB: u32 = 3802;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, PartialEq)]
pub struct DbBroadcastRecord {
    pub topic: String,
    pub event: String,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CommittedWalTransaction {
    pub commit_lsn: u64,
    pub end_lsn: u64,
    pub commit_ts_ms: i64,
    pub mutations: Vec<WalTableMutation>,
    pub db_broadcasts: Vec<DbBroadcastRecord>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ReplicationFrame {
    Transaction(CommittedWalTransaction),
    Keepalive { wal_end: u64, reply_requested: bool },
    CopyDone,
}

#[derive(Debug, Clone)]
struct PgColumnMeta {
    is_key: bool,
    name: String,
    type_oid: u32,
}

#[derive(Debug, Clone)]
struct PgRelationMeta {
    schema: String,
    table: String,
    columns: Vec<PgColumnMeta>,
    pk_columns: Vec<String>,
}

#[derive(Debug, Clone)]
enum TupleCell {
    Null,
    UnchangedToast,
    Text(String),
    Binary(Vec<u8>),
}

struct TxBuffer {
    commit_ts_ms: i64,
    mutations: Vec<WalTableMutation>,
    db_broadcasts: Vec<DbBroadcastRecord>,
    overflow_warned: bool,
}

/// Converts a PostgreSQL epoch timestamp (microseconds since `2000-01-01T00:00:00Z`)
/// into Unix epoch milliseconds.
pub fn pg_micros_to_unix_ms(pg_us: i64) -> i64 {
    pg_us.saturating_add(PG_EPOCH_OFFSET_MICROS) / 1_000
}

/// Converts Unix epoch milliseconds into PostgreSQL epoch microseconds.
pub fn unix_ms_to_pg_micros(unix_ms: i64) -> i64 {
    unix_ms
        .saturating_mul(1_000)
        .saturating_sub(PG_EPOCH_OFFSET_MICROS)
}

fn current_pg_micros() -> i64 {
    let unix_us = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_micros()).ok())
        .unwrap_or(0);
    unix_us.saturating_sub(PG_EPOCH_OFFSET_MICROS)
}

/// Coalesces all business-table row mutations within one committed transaction into
/// deduplicated `(schema, table, op)` invalidation ticks carrying the commit `end_lsn`.
pub fn build_table_invalidation_ticks(tx: &CommittedWalTransaction) -> Vec<TableInvalidationTick> {
    let mut seen: HashSet<(String, String, &'static str)> = HashSet::new();
    let mut ticks = Vec::new();
    let lsn = format_pg_lsn(tx.end_lsn);
    for mutation in &tx.mutations {
        let op = match mutation.kind {
            WalMutationKind::Insert => "INSERT",
            WalMutationKind::Update => "UPDATE",
            WalMutationKind::Delete => "DELETE",
        };
        let key = (mutation.schema.clone(), mutation.table.clone(), op);
        if seen.insert(key) {
            ticks.push(TableInvalidationTick {
                schema: mutation.schema.clone(),
                table: mutation.table.clone(),
                op: op.to_owned(),
                lsn: lsn.clone(),
                commit_ts_ms: tx.commit_ts_ms,
            });
        }
    }
    ticks
}

/// Stateful `pgoutput` v1 binary protocol decoder.
#[derive(Default)]
pub struct PgOutputDecoder {
    relations: HashMap<u32, PgRelationMeta>,
    in_tx: Option<TxBuffer>,
}

impl PgOutputDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn in_transaction(&self) -> bool {
        self.in_tx.is_some()
    }

    /// Decodes a single `pgoutput` payload inside an `XLogData` (`'w'`) frame.
    pub fn decode_message(
        &mut self,
        payload: &[u8],
    ) -> Result<Option<CommittedWalTransaction>, String> {
        let Some(&tag) = payload.first() else {
            return Ok(None);
        };
        let mut cursor = SliceReader::new(&payload[1..]);
        match tag {
            b'B' => {
                let _final_lsn = cursor.read_u64()?;
                let commit_ts_pg_us = cursor.read_i64()?;
                let _xid = cursor.read_u32()?;
                self.in_tx = Some(TxBuffer {
                    commit_ts_ms: pg_micros_to_unix_ms(commit_ts_pg_us),
                    mutations: Vec::new(),
                    db_broadcasts: Vec::new(),
                    overflow_warned: false,
                });
                Ok(None)
            }
            b'R' => {
                let rel_id = cursor.read_u32()?;
                let schema = cursor.read_cstr()?;
                let table = cursor.read_cstr()?;
                let _replica_identity = cursor.read_u8()?;
                let num_cols = usize::from(cursor.read_u16()?);
                let mut columns = Vec::with_capacity(num_cols);
                let mut pk_columns = Vec::new();
                for _ in 0..num_cols {
                    let flags = cursor.read_u8()?;
                    let name = cursor.read_cstr()?;
                    let type_oid = cursor.read_u32()?;
                    let _atttypmod = cursor.read_i32()?;
                    let is_key = (flags & 1) != 0;
                    if is_key {
                        pk_columns.push(name.clone());
                    }
                    columns.push(PgColumnMeta {
                        is_key,
                        name,
                        type_oid,
                    });
                }
                self.relations.insert(
                    rel_id,
                    PgRelationMeta {
                        schema,
                        table,
                        columns,
                        pk_columns,
                    },
                );
                Ok(None)
            }
            b'I' => {
                let rel_id = cursor.read_u32()?;
                let tuple_tag = cursor.read_u8()?;
                if tuple_tag != b'N' {
                    return Err(format!(
                        "pgoutput INSERT expected 'N' tuple tag, got 0x{tuple_tag:02x}"
                    ));
                }
                let new_cells = read_tuple_data(&mut cursor)?;
                let rel = self
                    .relations
                    .get(&rel_id)
                    .ok_or_else(|| format!("pgoutput INSERT for unknown relation oid {rel_id}"))?
                    .clone();
                self.handle_insert(&rel, &new_cells);
                Ok(None)
            }
            b'U' => {
                let rel_id = cursor.read_u32()?;
                let mut old_cells: Option<Vec<TupleCell>> = None;
                let mut old_key_only = false;
                let next_tag = cursor.read_u8()?;
                let new_cells = match next_tag {
                    b'K' | b'O' => {
                        old_key_only = next_tag == b'K';
                        old_cells = Some(read_tuple_data(&mut cursor)?);
                        let new_tag = cursor.read_u8()?;
                        if new_tag != b'N' {
                            return Err(format!(
                                "pgoutput UPDATE expected 'N' tuple tag after old tuple, got 0x{new_tag:02x}"
                            ));
                        }
                        read_tuple_data(&mut cursor)?
                    }
                    b'N' => read_tuple_data(&mut cursor)?,
                    other => {
                        return Err(format!(
                            "pgoutput UPDATE unexpected tuple tag 0x{other:02x}"
                        ));
                    }
                };
                let rel = self
                    .relations
                    .get(&rel_id)
                    .ok_or_else(|| format!("pgoutput UPDATE for unknown relation oid {rel_id}"))?
                    .clone();
                self.handle_update(&rel, old_cells.as_deref(), old_key_only, &new_cells);
                Ok(None)
            }
            b'D' => {
                let rel_id = cursor.read_u32()?;
                let tuple_tag = cursor.read_u8()?;
                if tuple_tag != b'K' && tuple_tag != b'O' {
                    return Err(format!(
                        "pgoutput DELETE expected 'K' or 'O' tuple tag, got 0x{tuple_tag:02x}"
                    ));
                }
                let old_cells = read_tuple_data(&mut cursor)?;
                let rel = self
                    .relations
                    .get(&rel_id)
                    .ok_or_else(|| format!("pgoutput DELETE for unknown relation oid {rel_id}"))?
                    .clone();
                self.handle_delete(&rel, &old_cells, tuple_tag == b'K');
                Ok(None)
            }
            b'C' => {
                let _flags = cursor.read_u8()?;
                let commit_lsn = cursor.read_u64()?;
                let end_lsn = cursor.read_u64()?;
                let commit_ts_pg_us = cursor.read_i64()?;
                let commit_ts_ms = pg_micros_to_unix_ms(commit_ts_pg_us);
                let mut tx = self.in_tx.take().unwrap_or(TxBuffer {
                    commit_ts_ms,
                    mutations: Vec::new(),
                    db_broadcasts: Vec::new(),
                    overflow_warned: false,
                });
                tx.commit_ts_ms = commit_ts_ms;
                for m in &mut tx.mutations {
                    m.ts_ms = commit_ts_ms;
                    m.lsn_u64 = Some(end_lsn);
                }
                Ok(Some(CommittedWalTransaction {
                    commit_lsn,
                    end_lsn,
                    commit_ts_ms,
                    mutations: tx.mutations,
                    db_broadcasts: tx.db_broadcasts,
                }))
            }
            // Type ('Y'), Origin ('O'), Truncate ('T'), and future v1-safe metadata frames.
            _ => Ok(None),
        }
    }

    fn ensure_tx_buf(&mut self) -> &mut TxBuffer {
        self.in_tx.get_or_insert_with(|| TxBuffer {
            commit_ts_ms: 0,
            mutations: Vec::new(),
            db_broadcasts: Vec::new(),
            overflow_warned: false,
        })
    }

    fn push_mutation(&mut self, mutation: WalTableMutation) {
        let tx = self.ensure_tx_buf();
        if tx.mutations.len() < MAX_TX_BUFFERED_MUTATIONS {
            tx.mutations.push(mutation);
        } else if !tx.overflow_warned {
            tx.overflow_warned = true;
            warn!(
                limit = MAX_TX_BUFFERED_MUTATIONS,
                "pgoutput transaction exceeded buffered mutation limit; truncating remaining mutations in transaction"
            );
        }
    }

    fn handle_insert(&mut self, rel: &PgRelationMeta, new_cells: &[TupleCell]) {
        let new_map = cells_to_map(&rel.columns, new_cells, None, false);
        if is_realtime_messages_table(&rel.schema, &rel.table) {
            if let Some(rec) = extract_db_broadcast(&new_map) {
                self.ensure_tx_buf().db_broadcasts.push(rec);
            }
            return;
        }
        let empty = Map::new();
        let pk_columns = resolve_pk_columns(rel, &new_map, &empty);
        let Some(key) = extract_row_key(&pk_columns, &new_map, &empty) else {
            return;
        };
        let ts_ms = self.in_tx.as_ref().map(|t| t.commit_ts_ms).unwrap_or(0);
        self.push_mutation(WalTableMutation {
            schema: rel.schema.clone(),
            table: rel.table.clone(),
            kind: WalMutationKind::Insert,
            key,
            new_record: Value::Object(new_map),
            old_record: Value::Object(empty),
            pk_columns,
            ts_ms,
            lsn_u64: None,
        });
    }

    fn handle_update(
        &mut self,
        rel: &PgRelationMeta,
        old_cells: Option<&[TupleCell]>,
        old_key_only: bool,
        new_cells: &[TupleCell],
    ) {
        if is_realtime_messages_table(&rel.schema, &rel.table) {
            return;
        }
        let old_map = old_cells
            .map(|cells| cells_to_map(&rel.columns, cells, None, old_key_only))
            .unwrap_or_default();
        let new_map = cells_to_map(&rel.columns, new_cells, Some(&old_map), false);
        let pk_columns = resolve_pk_columns(rel, &new_map, &old_map);
        let Some(key) = extract_row_key(&pk_columns, &new_map, &old_map) else {
            return;
        };
        let ts_ms = self.in_tx.as_ref().map(|t| t.commit_ts_ms).unwrap_or(0);
        self.push_mutation(WalTableMutation {
            schema: rel.schema.clone(),
            table: rel.table.clone(),
            kind: WalMutationKind::Update,
            key,
            new_record: Value::Object(new_map),
            old_record: Value::Object(old_map),
            pk_columns,
            ts_ms,
            lsn_u64: None,
        });
    }

    fn handle_delete(&mut self, rel: &PgRelationMeta, old_cells: &[TupleCell], old_key_only: bool) {
        if is_realtime_messages_table(&rel.schema, &rel.table) {
            return;
        }
        let old_map = cells_to_map(&rel.columns, old_cells, None, old_key_only);
        let empty = Map::new();
        let mut pk_columns = rel.pk_columns.clone();
        if pk_columns.is_empty() {
            for col in &rel.columns {
                if old_map.contains_key(&col.name) && col.is_key {
                    pk_columns.push(col.name.clone());
                }
            }
            if pk_columns.is_empty() && old_map.contains_key("id") {
                pk_columns.push("id".to_owned());
            } else if pk_columns.is_empty() {
                pk_columns.extend(old_map.keys().cloned());
            }
        }
        let Some(key) = extract_row_key(&pk_columns, &empty, &old_map) else {
            return;
        };
        let ts_ms = self.in_tx.as_ref().map(|t| t.commit_ts_ms).unwrap_or(0);
        self.push_mutation(WalTableMutation {
            schema: rel.schema.clone(),
            table: rel.table.clone(),
            kind: WalMutationKind::Delete,
            key,
            new_record: Value::Object(empty),
            old_record: Value::Object(old_map),
            pk_columns,
            ts_ms,
            lsn_u64: None,
        });
    }
}

fn is_realtime_messages_table(schema: &str, table: &str) -> bool {
    schema == "realtime" && (table == "messages" || table.starts_with("messages_"))
}

fn extract_db_broadcast(row: &Map<String, Value>) -> Option<DbBroadcastRecord> {
    if row.get("extension").and_then(Value::as_str) != Some("broadcast") {
        return None;
    }
    let topic = row.get("topic").and_then(Value::as_str)?.trim();
    let event = row.get("event").and_then(Value::as_str)?.trim();
    if topic.is_empty() || event.is_empty() {
        return None;
    }
    let payload = row.get("payload").cloned().unwrap_or(Value::Null);
    if payload.is_null() {
        return None;
    }
    Some(DbBroadcastRecord {
        topic: topic.to_owned(),
        event: event.to_owned(),
        payload,
    })
}

fn resolve_pk_columns(
    rel: &PgRelationMeta,
    new_map: &Map<String, Value>,
    old_map: &Map<String, Value>,
) -> Vec<String> {
    if !rel.pk_columns.is_empty() {
        return rel.pk_columns.clone();
    }
    if new_map.contains_key("id") || old_map.contains_key("id") {
        return vec!["id".to_owned()];
    }
    Vec::new()
}

fn cells_to_map(
    columns: &[PgColumnMeta],
    cells: &[TupleCell],
    fallback_old: Option<&Map<String, Value>>,
    key_only: bool,
) -> Map<String, Value> {
    let mut map = Map::with_capacity(columns.len());
    for (col, cell) in columns.iter().zip(cells.iter()) {
        if key_only && !col.is_key && matches!(cell, TupleCell::Null | TupleCell::UnchangedToast) {
            continue;
        }
        match cell {
            TupleCell::Null => {
                map.insert(col.name.clone(), Value::Null);
            }
            TupleCell::UnchangedToast => {
                if let Some(prev) = fallback_old.and_then(|m| m.get(&col.name)) {
                    map.insert(col.name.clone(), prev.clone());
                }
            }
            TupleCell::Text(text) => {
                map.insert(col.name.clone(), decode_pg_text_value(text, col.type_oid));
            }
            TupleCell::Binary(bytes) => {
                let text = String::from_utf8_lossy(bytes).into_owned();
                map.insert(col.name.clone(), Value::String(text));
            }
        }
    }
    map
}

fn decode_pg_text_value(text: &str, type_oid: u32) -> Value {
    match type_oid {
        PG_OID_BOOL => match text {
            "t" | "true" | "TRUE" | "1" => Value::Bool(true),
            "f" | "false" | "FALSE" | "0" => Value::Bool(false),
            _ => Value::String(text.to_owned()),
        },
        PG_OID_INT2 | PG_OID_INT4 | PG_OID_INT8 | PG_OID_OID => text
            .parse::<i64>()
            .map(|n| Value::Number(Number::from(n)))
            .unwrap_or_else(|_| Value::String(text.to_owned())),
        PG_OID_FLOAT4 | PG_OID_FLOAT8 => text
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
            .and_then(Number::from_f64)
            .map(Value::Number)
            .unwrap_or_else(|| Value::String(text.to_owned())),
        PG_OID_JSON | PG_OID_JSONB => {
            serde_json::from_str::<Value>(text).unwrap_or_else(|_| Value::String(text.to_owned()))
        }
        _ => Value::String(text.to_owned()),
    }
}

fn read_tuple_data(cursor: &mut SliceReader<'_>) -> Result<Vec<TupleCell>, String> {
    let count = usize::from(cursor.read_u16()?);
    let mut cells = Vec::with_capacity(count);
    for _ in 0..count {
        match cursor.read_u8()? {
            b'n' => cells.push(TupleCell::Null),
            b'u' => cells.push(TupleCell::UnchangedToast),
            b't' => {
                let len = cursor.read_i32()?;
                if len < 0 {
                    cells.push(TupleCell::Null);
                } else {
                    let bytes = cursor.read_bytes(len as usize)?;
                    let text = std::str::from_utf8(bytes)
                        .map_err(|e| format!("pgoutput tuple text is not valid UTF-8: {e}"))?;
                    cells.push(TupleCell::Text(text.to_owned()));
                }
            }
            b'b' => {
                let len = cursor.read_i32()?;
                if len < 0 {
                    cells.push(TupleCell::Null);
                } else {
                    let bytes = cursor.read_bytes(len as usize)?;
                    cells.push(TupleCell::Binary(bytes.to_vec()));
                }
            }
            other => {
                return Err(format!("pgoutput unknown tuple cell tag 0x{other:02x}"));
            }
        }
    }
    Ok(cells)
}

struct SliceReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> SliceReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn read_bytes(&mut self, len: usize) -> Result<&'a [u8], String> {
        let end = self
            .pos
            .checked_add(len)
            .ok_or_else(|| "pgoutput frame offset overflow".to_owned())?;
        if end > self.data.len() {
            return Err(format!(
                "pgoutput frame truncated: need {len} bytes at {}, have {}",
                self.pos,
                self.data.len()
            ));
        }
        let slice = &self.data[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    fn read_u8(&mut self) -> Result<u8, String> {
        Ok(self.read_bytes(1)?[0])
    }

    fn read_u16(&mut self) -> Result<u16, String> {
        let b = self.read_bytes(2)?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }

    fn read_u32(&mut self) -> Result<u32, String> {
        let b = self.read_bytes(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn read_i32(&mut self) -> Result<i32, String> {
        let b = self.read_bytes(4)?;
        Ok(i32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn read_u64(&mut self) -> Result<u64, String> {
        let b = self.read_bytes(8)?;
        Ok(u64::from_be_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn read_i64(&mut self) -> Result<i64, String> {
        let b = self.read_bytes(8)?;
        Ok(i64::from_be_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    fn read_cstr(&mut self) -> Result<String, String> {
        let rest = &self.data[self.pos..];
        let nul = rest
            .iter()
            .position(|&b| b == 0)
            .ok_or_else(|| "pgoutput frame missing NUL terminator".to_owned())?;
        let text = std::str::from_utf8(&rest[..nul])
            .map_err(|e| format!("pgoutput C string is not valid UTF-8: {e}"))?;
        self.pos += nul + 1;
        Ok(text.to_owned())
    }
}

enum ReplicationIo {
    Tcp(TcpStream),
    #[cfg(unix)]
    Unix(UnixStream),
}

impl ReplicationIo {
    async fn connect(tenant: &TenantConfig) -> Result<Self, String> {
        #[cfg(unix)]
        if tenant.db_host.starts_with('/') {
            let sock_path = format!(
                "{}/.s.PGSQL.{}",
                tenant.db_host.trim_end_matches('/'),
                tenant.db_port
            );
            let stream = UnixStream::connect(&sock_path)
                .await
                .map_err(|e| format!("failed to connect unix socket {sock_path}: {e}"))?;
            return Ok(Self::Unix(stream));
        }

        let stream = TcpStream::connect((tenant.db_host.as_str(), tenant.db_port))
            .await
            .map_err(|e| {
                format!(
                    "failed to connect replication TCP {}:{}: {e}",
                    tenant.db_host, tenant.db_port
                )
            })?;
        let _ = stream.set_nodelay(true);
        Ok(Self::Tcp(stream))
    }

    async fn read_exact(&mut self, buf: &mut [u8]) -> Result<(), String> {
        match self {
            Self::Tcp(s) => s.read_exact(buf).await,
            #[cfg(unix)]
            Self::Unix(s) => s.read_exact(buf).await,
        }
        .map(|_| ())
        .map_err(|e| format!("PG replication read failed: {e}"))
    }

    async fn write_all(&mut self, buf: &[u8]) -> Result<(), String> {
        match self {
            Self::Tcp(s) => s.write_all(buf).await,
            #[cfg(unix)]
            Self::Unix(s) => s.write_all(buf).await,
        }
        .map_err(|e| format!("PG replication write failed: {e}"))
    }

    async fn flush(&mut self) -> Result<(), String> {
        match self {
            Self::Tcp(s) => s.flush().await,
            #[cfg(unix)]
            Self::Unix(s) => s.flush().await,
        }
        .map_err(|e| format!("PG replication flush failed: {e}"))
    }
}

/// Active PostgreSQL v3 `CopyBoth` streaming logical replication session.
pub struct PgOutputStream {
    io: ReplicationIo,
    decoder: PgOutputDecoder,
}

impl PgOutputStream {
    /// Connects with `replication=database` and completes PGv3 authentication
    /// (`trust`, `cleartext`, or `SCRAM-SHA-256`).
    pub async fn connect(tenant: &TenantConfig) -> Result<Self, String> {
        let mut io = ReplicationIo::connect(tenant).await?;
        let dbname = if tenant.db_name.trim().is_empty() {
            "postgres"
        } else {
            tenant.db_name.trim()
        };
        send_startup_message(&mut io, &tenant.db_user, dbname).await?;
        authenticate(&mut io, &tenant.db_password).await?;
        Ok(Self {
            io,
            decoder: PgOutputDecoder::new(),
        })
    }

    pub fn in_transaction(&self) -> bool {
        self.decoder.in_transaction()
    }

    /// Runs `IDENTIFY_SYSTEM` and returns the server's current `xlogpos` WAL head.
    pub async fn identify_system(&mut self) -> Result<u64, String> {
        send_simple_query(&mut self.io, "IDENTIFY_SYSTEM").await?;
        let mut xlogpos_col: Option<usize> = None;
        let mut xlogpos: Option<u64> = None;
        loop {
            let (tag, body) = read_backend_message(&mut self.io).await?;
            match tag {
                b'T' => {
                    let mut r = SliceReader::new(&body);
                    let num_fields = usize::from(r.read_u16()?);
                    for idx in 0..num_fields {
                        let name = r.read_cstr()?;
                        let _table_oid = r.read_u32()?;
                        let _attr_num = r.read_u16()?;
                        let _type_oid = r.read_u32()?;
                        let _type_size = r.read_u16()?;
                        let _type_mod = r.read_i32()?;
                        let _format = r.read_u16()?;
                        if name == "xlogpos" {
                            xlogpos_col = Some(idx);
                        }
                    }
                }
                b'D' => {
                    let mut r = SliceReader::new(&body);
                    let num_cols = usize::from(r.read_u16()?);
                    let target_idx = xlogpos_col.unwrap_or(2);
                    for idx in 0..num_cols {
                        let len = r.read_i32()?;
                        if len < 0 {
                            continue;
                        }
                        let raw = r.read_bytes(len as usize)?;
                        if idx == target_idx {
                            if let Ok(lsn_str) = std::str::from_utf8(raw) {
                                xlogpos = parse_pg_lsn(lsn_str);
                            }
                        }
                    }
                }
                b'Z' => break,
                b'E' => return Err(format_pg_error(&body)),
                // CommandComplete ('C'), NoticeResponse ('N'), ParameterStatus ('S'), etc.
                _ => {}
            }
        }
        Ok(xlogpos.unwrap_or(0))
    }

    /// Transitions the session into `CopyBoth` logical replication streaming using `pgoutput`.
    pub async fn start_replication(
        &mut self,
        slot: &str,
        publication: &str,
        start_lsn: u64,
    ) -> Result<(), String> {
        let escaped_slot = escape_pg_ident(slot);
        let escaped_pub = escape_pg_literal(publication);
        let lsn_text = format_pg_lsn(start_lsn);
        let cmd = format!(
            "START_REPLICATION SLOT \"{escaped_slot}\" LOGICAL {lsn_text} (proto_version '1', publication_names '{escaped_pub}')"
        );
        send_simple_query(&mut self.io, &cmd).await?;
        loop {
            let (tag, body) = read_backend_message(&mut self.io).await?;
            match tag {
                b'W' => return Ok(()),
                b'E' => return Err(format_pg_error(&body)),
                b'N' | b'S' => {}
                other => {
                    return Err(format!(
                        "unexpected PGv3 message 0x{other:02x} waiting for CopyBothResponse"
                    ));
                }
            }
        }
    }

    /// Reads the next committed WAL transaction or keepalive frame from the `CopyBoth` stream.
    pub async fn next_event(&mut self) -> Result<ReplicationFrame, String> {
        loop {
            let (tag, body) = read_backend_message(&mut self.io).await?;
            match tag {
                b'd' => {
                    let Some(&sub_tag) = body.first() else {
                        continue;
                    };
                    match sub_tag {
                        b'w' => {
                            if body.len() < 25 {
                                return Err("truncated XLogData frame".to_owned());
                            }
                            let pgoutput_payload = &body[25..];
                            if let Some(tx) = self.decoder.decode_message(pgoutput_payload)? {
                                return Ok(ReplicationFrame::Transaction(tx));
                            }
                        }
                        b'k' => {
                            if body.len() < 18 {
                                return Err("truncated PrimaryKeepaliveMessage frame".to_owned());
                            }
                            let mut r = SliceReader::new(&body[1..]);
                            let wal_end = r.read_u64()?;
                            let _server_clock = r.read_i64()?;
                            let reply_requested = r.read_u8()? != 0;
                            return Ok(ReplicationFrame::Keepalive {
                                wal_end,
                                reply_requested,
                            });
                        }
                        _ => {}
                    }
                }
                b'c' => return Ok(ReplicationFrame::CopyDone),
                b'E' => return Err(format_pg_error(&body)),
                b'N' | b'S' => {}
                other => {
                    return Err(format!(
                        "unexpected PGv3 message 0x{other:02x} during logical replication"
                    ));
                }
            }
        }
    }

    /// Sends a `StandbyStatusUpdate` (`'r'`) reporting durable `flushed_lsn` progress.
    pub async fn send_standby_status_update(
        &mut self,
        flushed_lsn: u64,
        reply_requested: bool,
    ) -> Result<(), String> {
        let mut payload = [0u8; 34];
        payload[0] = b'r';
        let lsn_bytes = flushed_lsn.to_be_bytes();
        payload[1..9].copy_from_slice(&lsn_bytes);
        payload[9..17].copy_from_slice(&lsn_bytes);
        payload[17..25].copy_from_slice(&lsn_bytes);
        payload[25..33].copy_from_slice(&current_pg_micros().to_be_bytes());
        payload[33] = u8::from(reply_requested);
        send_frontend_frame(&mut self.io, b'd', &payload).await
    }

    /// Sends final status feedback, `CopyDone`, and `Terminate` before dropping the socket.
    pub async fn close_gracefully(mut self, flushed_lsn: u64) {
        let _ = self.send_standby_status_update(flushed_lsn, false).await;
        let _ = send_frontend_frame(&mut self.io, b'c', &[]).await;
        let _ = send_frontend_frame(&mut self.io, b'X', &[]).await;
    }
}

pub(crate) fn escape_pg_ident(ident: &str) -> String {
    ident.replace('"', "\"\"")
}

pub(crate) fn escape_pg_literal(literal: &str) -> String {
    literal.replace('\'', "''")
}

async fn send_startup_message(
    io: &mut ReplicationIo,
    user: &str,
    database: &str,
) -> Result<(), String> {
    let mut body = Vec::with_capacity(128);
    body.extend_from_slice(&196_608_u32.to_be_bytes()); // protocol 3.0
    for (k, v) in [
        ("user", user),
        ("database", database),
        ("replication", "database"),
        ("application_name", "supacloud-realtime-gateway"),
    ] {
        body.extend_from_slice(k.as_bytes());
        body.push(0);
        body.extend_from_slice(v.as_bytes());
        body.push(0);
    }
    body.push(0);
    let total_len =
        u32::try_from(body.len() + 4).map_err(|_| "PGv3 startup message too large".to_owned())?;
    let mut frame = Vec::with_capacity(total_len as usize);
    frame.extend_from_slice(&total_len.to_be_bytes());
    frame.extend_from_slice(&body);
    io.write_all(&frame).await?;
    io.flush().await
}

async fn send_simple_query(io: &mut ReplicationIo, query: &str) -> Result<(), String> {
    let mut payload = Vec::with_capacity(query.len() + 1);
    payload.extend_from_slice(query.as_bytes());
    payload.push(0);
    send_frontend_frame(io, b'Q', &payload).await
}

async fn send_frontend_frame(
    io: &mut ReplicationIo,
    tag: u8,
    payload: &[u8],
) -> Result<(), String> {
    let total_len =
        u32::try_from(payload.len() + 4).map_err(|_| "PGv3 frontend frame too large".to_owned())?;
    let mut frame = Vec::with_capacity(payload.len() + 5);
    frame.push(tag);
    frame.extend_from_slice(&total_len.to_be_bytes());
    frame.extend_from_slice(payload);
    io.write_all(&frame).await?;
    io.flush().await
}

async fn read_backend_message(io: &mut ReplicationIo) -> Result<(u8, Vec<u8>), String> {
    let mut header = [0u8; 5];
    io.read_exact(&mut header).await?;
    let tag = header[0];
    let len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    if len < 4 {
        return Err(format!("invalid PGv3 backend message length {len}"));
    }
    let body_len = len - 4;
    if body_len > MAX_PG_FRAME_BYTES {
        return Err(format!(
            "PGv3 backend message length {body_len} exceeds limit {MAX_PG_FRAME_BYTES}"
        ));
    }
    let mut body = vec![0u8; body_len];
    if body_len > 0 {
        io.read_exact(&mut body).await?;
    }
    Ok((tag, body))
}

async fn authenticate(io: &mut ReplicationIo, password: &str) -> Result<(), String> {
    let mut scram_state: Option<ScramClientState> = None;
    loop {
        let (tag, body) = read_backend_message(io).await?;
        match tag {
            b'R' => {
                let mut r = SliceReader::new(&body);
                let code = r.read_u32()?;
                match code {
                    0 => {} // AuthenticationOk
                    3 => {
                        let mut p = Vec::with_capacity(password.len() + 1);
                        p.extend_from_slice(password.as_bytes());
                        p.push(0);
                        send_frontend_frame(io, b'p', &p).await?;
                    }
                    10 => {
                        // AuthenticationSASL
                        let mut supports_scram = false;
                        while r.pos < body.len() {
                            let mech = r.read_cstr()?;
                            if mech.is_empty() {
                                break;
                            }
                            if mech == "SCRAM-SHA-256" {
                                supports_scram = true;
                            }
                        }
                        if !supports_scram {
                            return Err("PG server SASL did not advertise SCRAM-SHA-256".to_owned());
                        }
                        let state = ScramClientState::new();
                        let initial = state.client_first_message();
                        let mut p = Vec::with_capacity(32 + initial.len());
                        p.extend_from_slice(b"SCRAM-SHA-256\0");
                        let init_len = i32::try_from(initial.len())
                            .map_err(|_| "SCRAM initial response too large".to_owned())?;
                        p.extend_from_slice(&init_len.to_be_bytes());
                        p.extend_from_slice(initial.as_bytes());
                        send_frontend_frame(io, b'p', &p).await?;
                        scram_state = Some(state);
                    }
                    11 => {
                        // AuthenticationSASLContinue
                        let server_first = std::str::from_utf8(&body[4..])
                            .map_err(|e| format!("invalid UTF-8 in SCRAM server-first: {e}"))?;
                        let state = scram_state
                            .as_mut()
                            .ok_or_else(|| "unexpected AuthenticationSASLContinue".to_owned())?;
                        let client_final = state.process_server_first(server_first, password)?;
                        send_frontend_frame(io, b'p', client_final.as_bytes()).await?;
                    }
                    12 => {
                        // AuthenticationSASLFinal
                        let server_final = std::str::from_utf8(&body[4..])
                            .map_err(|e| format!("invalid UTF-8 in SCRAM server-final: {e}"))?;
                        let state = scram_state
                            .take()
                            .ok_or_else(|| "unexpected AuthenticationSASLFinal".to_owned())?;
                        state.verify_server_final(server_final)?;
                    }
                    5 => {
                        return Err(
                            "unsupported PostgreSQL authentication method (MD5); configure scram-sha-256 or trust"
                                .to_owned(),
                        );
                    }
                    other => {
                        return Err(format!("unsupported PGv3 authentication code {other}"));
                    }
                }
            }
            b'Z' => return Ok(()),
            b'E' => return Err(format_pg_error(&body)),
            // ParameterStatus ('S'), BackendKeyData ('K'), NoticeResponse ('N').
            b'S' | b'K' | b'N' => {}
            other => {
                return Err(format!(
                    "unexpected PGv3 message 0x{other:02x} during startup handshake"
                ));
            }
        }
    }
}

fn format_pg_error(body: &[u8]) -> String {
    let mut r = SliceReader::new(body);
    let mut code = None;
    let mut message = None;
    while r.pos < body.len() {
        let Ok(field_type) = r.read_u8() else {
            break;
        };
        if field_type == 0 {
            break;
        }
        let Ok(val) = r.read_cstr() else {
            break;
        };
        match field_type {
            b'C' => code = Some(val),
            b'M' => message = Some(val),
            _ => {}
        }
    }
    match (code, message) {
        (Some(c), Some(m)) => format!("PostgreSQL error [{c}]: {m}"),
        (None, Some(m)) => format!("PostgreSQL error: {m}"),
        (Some(c), None) => format!("PostgreSQL error [{c}]"),
        (None, None) => "PostgreSQL error".to_owned(),
    }
}

struct ScramClientState {
    client_nonce: String,
    client_first_bare: String,
    expected_server_sig: Option<[u8; 32]>,
}

impl ScramClientState {
    fn new() -> Self {
        let client_nonce = Uuid::new_v4().simple().to_string();
        let client_first_bare = format!("n=,r={client_nonce}");
        Self {
            client_nonce,
            client_first_bare,
            expected_server_sig: None,
        }
    }

    fn client_first_message(&self) -> String {
        format!("n,,{}", self.client_first_bare)
    }

    fn process_server_first(
        &mut self,
        server_first: &str,
        password: &str,
    ) -> Result<String, String> {
        let mut server_nonce = None;
        let mut salt_b64 = None;
        let mut iterations = None;
        for part in server_first.split(',') {
            if let Some(v) = part.strip_prefix("r=") {
                server_nonce = Some(v);
            } else if let Some(v) = part.strip_prefix("s=") {
                salt_b64 = Some(v);
            } else if let Some(v) = part.strip_prefix("i=") {
                iterations = Some(
                    v.parse::<u32>()
                        .map_err(|_| "invalid SCRAM iteration count".to_owned())?,
                );
            }
        }
        let server_nonce =
            server_nonce.ok_or_else(|| "SCRAM server-first missing nonce".to_owned())?;
        if !server_nonce.starts_with(&self.client_nonce) {
            return Err("SCRAM server nonce does not extend client nonce".to_owned());
        }
        let salt = BASE64_STANDARD
            .decode(salt_b64.ok_or_else(|| "SCRAM server-first missing salt".to_owned())?)
            .map_err(|_| "SCRAM server-first invalid base64 salt".to_owned())?;
        let iter = iterations.ok_or_else(|| "SCRAM server-first missing iterations".to_owned())?;
        if iter == 0 || iter > 1_000_000 {
            return Err("SCRAM iteration count out of bounds".to_owned());
        }

        let salted_password = pbkdf2_hmac_sha256(password.as_bytes(), &salt, iter);
        let client_key = hmac_sha256(&salted_password, b"Client Key");
        let stored_key = sha256_bytes(&client_key);
        let client_final_without_proof = format!("c=biws,r={server_nonce}");
        let auth_message = format!(
            "{},{},{}",
            self.client_first_bare, server_first, client_final_without_proof
        );
        let client_sig = hmac_sha256(&stored_key, auth_message.as_bytes());
        let mut client_proof = [0u8; 32];
        for i in 0..32 {
            client_proof[i] = client_key[i] ^ client_sig[i];
        }
        let server_key = hmac_sha256(&salted_password, b"Server Key");
        self.expected_server_sig = Some(hmac_sha256(&server_key, auth_message.as_bytes()));

        Ok(format!(
            "{client_final_without_proof},p={}",
            BASE64_STANDARD.encode(client_proof)
        ))
    }

    fn verify_server_final(&self, server_final: &str) -> Result<(), String> {
        let expected = self
            .expected_server_sig
            .ok_or_else(|| "SCRAM missing expected server signature".to_owned())?;
        let sig_b64 = server_final
            .split(',')
            .find_map(|p| p.strip_prefix("v="))
            .ok_or_else(|| "SCRAM server-final missing verifier".to_owned())?;
        let actual = BASE64_STANDARD
            .decode(sig_b64)
            .map_err(|_| "SCRAM server-final invalid base64 verifier".to_owned())?;
        if actual.len() != expected.len() {
            return Err("SCRAM server signature length mismatch".to_owned());
        }
        let mut diff = 0u8;
        for (a, b) in actual.iter().zip(expected.iter()) {
            diff |= a ^ b;
        }
        if diff != 0 {
            return Err("SCRAM server signature verification failed".to_owned());
        }
        Ok(())
    }
}

fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(input);
    let out = hasher.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    let out = mac.finalize().into_bytes();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut mac = HmacSha256::new_from_slice(password).expect("HMAC accepts any key length");
    mac.update(salt);
    mac.update(&1_u32.to_be_bytes());
    let mut u_prev = [0u8; 32];
    u_prev.copy_from_slice(&mac.finalize().into_bytes());
    let mut result = u_prev;
    for _ in 1..iterations {
        u_prev = hmac_sha256(password, &u_prev);
        for i in 0..32 {
            result[i] ^= u_prev[i];
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_cstr(out: &mut Vec<u8>, s: &str) {
        out.extend_from_slice(s.as_bytes());
        out.push(0);
    }

    fn push_text_col(out: &mut Vec<u8>, s: &str) {
        out.push(b't');
        out.extend_from_slice(&(s.len() as i32).to_be_bytes());
        out.extend_from_slice(s.as_bytes());
    }

    fn build_relation(oid: u32, schema: &str, table: &str, cols: &[(bool, &str, u32)]) -> Vec<u8> {
        let mut b = vec![b'R'];
        b.extend_from_slice(&oid.to_be_bytes());
        push_cstr(&mut b, schema);
        push_cstr(&mut b, table);
        b.push(b'd');
        b.extend_from_slice(&(cols.len() as u16).to_be_bytes());
        for (is_key, name, type_oid) in cols {
            b.push(u8::from(*is_key));
            push_cstr(&mut b, name);
            b.extend_from_slice(&type_oid.to_be_bytes());
            b.extend_from_slice(&(-1_i32).to_be_bytes());
        }
        b
    }

    #[test]
    fn decodes_pgoutput_tx_with_toast_backfill_db_broadcast_and_coalesced_ticks() {
        let mut dec = PgOutputDecoder::new();
        let pg_ts = unix_ms_to_pg_micros(1_767_139_200_500);

        let mut begin = vec![b'B'];
        begin.extend_from_slice(&0x100_u64.to_be_bytes());
        begin.extend_from_slice(&pg_ts.to_be_bytes());
        begin.extend_from_slice(&42_u32.to_be_bytes());
        assert!(dec.decode_message(&begin).unwrap().is_none());

        let rel_orders = build_relation(
            1001,
            "public",
            "orders",
            &[
                (true, "id", PG_OID_INT4),
                (false, "total", PG_OID_FLOAT8),
                (false, "meta", PG_OID_JSONB),
                (false, "paid", PG_OID_BOOL),
            ],
        );
        assert!(dec.decode_message(&rel_orders).unwrap().is_none());

        let rel_msgs = build_relation(
            1002,
            "realtime",
            "messages_20261231",
            &[
                (true, "id", 2950),
                (false, "topic", 25),
                (false, "event", 25),
                (false, "payload", PG_OID_JSONB),
                (false, "extension", 25),
            ],
        );
        assert!(dec.decode_message(&rel_msgs).unwrap().is_none());

        // Two INSERTs into public.orders (should coalesce into 1 invalidation tick)
        for (id, total) in [("1", "10.5"), ("2", "20.25")] {
            let mut ins = vec![b'I'];
            ins.extend_from_slice(&1001_u32.to_be_bytes());
            ins.push(b'N');
            ins.extend_from_slice(&4_u16.to_be_bytes());
            push_text_col(&mut ins, id);
            push_text_col(&mut ins, total);
            push_text_col(&mut ins, r#"{"tier":"vip"}"#);
            push_text_col(&mut ins, "t");
            assert!(dec.decode_message(&ins).unwrap().is_none());
        }

        // UPDATE with 'O' old tuple and 'u' unchanged TOAST meta column
        let mut upd = vec![b'U'];
        upd.extend_from_slice(&1001_u32.to_be_bytes());
        upd.push(b'O');
        upd.extend_from_slice(&4_u16.to_be_bytes());
        push_text_col(&mut upd, "1");
        push_text_col(&mut upd, "10.5");
        push_text_col(&mut upd, r#"{"tier":"vip"}"#);
        push_text_col(&mut upd, "f");
        upd.push(b'N');
        upd.extend_from_slice(&4_u16.to_be_bytes());
        push_text_col(&mut upd, "1");
        push_text_col(&mut upd, "15.0");
        upd.push(b'u'); // unchanged TOAST
        push_text_col(&mut upd, "t");
        assert!(dec.decode_message(&upd).unwrap().is_none());

        // DELETE with 'K' key-only tuple (REPLICA IDENTITY DEFAULT sends non-key columns as 'n')
        let mut del = vec![b'D'];
        del.extend_from_slice(&1001_u32.to_be_bytes());
        del.push(b'K');
        del.extend_from_slice(&4_u16.to_be_bytes());
        push_text_col(&mut del, "2");
        del.push(b'n');
        del.push(b'n');
        del.push(b'n');
        assert!(dec.decode_message(&del).unwrap().is_none());

        // INSERT into realtime.messages_20261231 -> db_broadcasts, NOT mutations
        let mut msg_ins = vec![b'I'];
        msg_ins.extend_from_slice(&1002_u32.to_be_bytes());
        msg_ins.push(b'N');
        msg_ins.extend_from_slice(&5_u16.to_be_bytes());
        push_text_col(&mut msg_ins, "00000000-0000-0000-0000-000000000001");
        push_text_col(&mut msg_ins, "org:1");
        push_text_col(&mut msg_ins, "notice");
        push_text_col(&mut msg_ins, r#"{"ok":true}"#);
        push_text_col(&mut msg_ins, "broadcast");
        assert!(dec.decode_message(&msg_ins).unwrap().is_none());

        let mut commit = vec![b'C', 0];
        commit.extend_from_slice(&0x100_u64.to_be_bytes());
        commit.extend_from_slice(&0x120_u64.to_be_bytes());
        commit.extend_from_slice(&pg_ts.to_be_bytes());
        let tx = dec
            .decode_message(&commit)
            .unwrap()
            .expect("commit yields tx");

        assert_eq!(tx.end_lsn, 0x120);
        assert_eq!(tx.commit_ts_ms, 1_767_139_200_500);
        assert_eq!(tx.mutations.len(), 4);
        assert_eq!(tx.mutations[2].kind, WalMutationKind::Update);
        assert_eq!(tx.mutations[2].new_record["meta"]["tier"], "vip");
        assert_eq!(tx.mutations[2].new_record["paid"], true);
        let del_mutation = &tx.mutations[3];
        assert_eq!(del_mutation.kind, WalMutationKind::Delete);
        assert_eq!(del_mutation.key, "2");
        assert!(!del_mutation
            .old_record
            .as_object()
            .unwrap()
            .contains_key("total"));
        assert!(!del_mutation
            .old_record
            .as_object()
            .unwrap()
            .contains_key("meta"));
        assert!(!del_mutation
            .old_record
            .as_object()
            .unwrap()
            .contains_key("paid"));
        assert_eq!(tx.db_broadcasts.len(), 1);
        assert_eq!(tx.db_broadcasts[0].topic, "org:1");
        assert_eq!(tx.db_broadcasts[0].payload["ok"], true);

        let ticks = build_table_invalidation_ticks(&tx);
        assert_eq!(ticks.len(), 3);
        assert_eq!(ticks[0].op, "INSERT");
        assert_eq!(ticks[1].op, "UPDATE");
        assert_eq!(ticks[2].op, "DELETE");
        assert_eq!(ticks[0].lsn, "0/120");
    }

    #[test]
    fn scram_sha256_roundtrip_verifies_server_signature() {
        let mut client = ScramClientState::new();
        let salt = b"fixed-test-salt!";
        let iter = 16_u32;
        let password = "super-secret-pg-password";
        let server_nonce = format!("{}srv123", client.client_nonce);
        let server_first = format!(
            "r={server_nonce},s={},i={iter}",
            BASE64_STANDARD.encode(salt)
        );

        let client_final = client
            .process_server_first(&server_first, password)
            .unwrap();
        assert!(client_final.starts_with(&format!("c=biws,r={server_nonce},p=")));

        let salted = pbkdf2_hmac_sha256(password.as_bytes(), salt, iter);
        let server_key = hmac_sha256(&salted, b"Server Key");
        let auth_msg = format!(
            "{},{},c=biws,r={server_nonce}",
            client.client_first_bare, server_first
        );
        let server_sig = BASE64_STANDARD.encode(hmac_sha256(&server_key, auth_msg.as_bytes()));
        assert!(client
            .verify_server_final(&format!("v={server_sig}"))
            .is_ok());
        assert!(client.verify_server_final("v=AAAA").is_err());
    }
}
