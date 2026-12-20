//! Pure, synchronous, transport- and runtime-agnostic Local-First Shape state machine.
//!
//! Shared across:
//! 1. `crates/realtime-gateway` (direct Rust rlib integration).
//! 2. `packages/supacloud-lite` (`bun:ffi` C ABI via `sc_realtime_core_shape_*`).
//!
//! Owns:
//! - Canonical `shape_key` normalization, PostgreSQL WAL LSN codec (`parse_pg_lsn` /
//!   `format_pg_lsn`), and URL-safe keyset / indexed snapshot cursor codecs.
//! - `where_eq` predicate evaluation (strict JSON equality and loose scalar coercion)
//!   and `columns` / `DELETE` primary-key projection.
//! - Monotonic `offset` ring-buffer windowing (`must_refetch`, `min_retained_offset`,
//!   `known_keys` membership tracking) and WAL LSN <-> `offset` cutover alignment.
//! - Per-subscriber Row-Level Security delta filtering (`filter_rls_deltas`), including
//!   live and offline-reconnect ownership-transfer `UPDATE` synthetic `op: "delete"`
//!   (`record: {}`) eviction and `DELETE` `old_record` column sanitization.

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

pub const DEFAULT_SHAPE_MAX_BUFFER: usize = 1024;
pub const MIN_SHAPE_MAX_BUFFER: usize = 1;
pub const MAX_SHAPE_MAX_BUFFER: usize = 50_000;

/// Normalizes a shape key by trimming surrounding whitespace.
pub fn canonical_shape_key(raw: &str) -> String {
    raw.trim().to_owned()
}

/// Parses a PostgreSQL WAL LSN string (`"0/16B3748"`) into a monotonic `u64`.
pub fn parse_pg_lsn(raw: &str) -> Option<u64> {
    let (hi_str, lo_str) = raw.trim().split_once('/')?;
    let hi = u32::from_str_radix(hi_str.trim(), 16).ok()?;
    let lo = u32::from_str_radix(lo_str.trim(), 16).ok()?;
    Some((u64::from(hi) << 32) | u64::from(lo))
}

/// Formats a monotonic `u64` WAL LSN back into canonical PostgreSQL `"HI/LO"` hex notation.
pub fn format_pg_lsn(lsn: u64) -> String {
    let hi = (lsn >> 32) as u32;
    let lo = (lsn & 0xFFFF_FFFF) as u32;
    format!("{hi:X}/{lo:X}")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct WireSnapshotCursor {
    v: u8,
    k: Vec<String>,
}

/// Encodes a primary-key tuple (`["org-1", "42"]`) into an opaque URL-safe Base64 cursor.
pub fn encode_snapshot_cursor(key_tuple: &[String]) -> String {
    let payload = serde_json::to_vec(&WireSnapshotCursor {
        v: 1,
        k: key_tuple.to_vec(),
    })
    .unwrap_or_default();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload)
}

/// Decodes and validates a keyset continuation cursor into its primary-key tuple.
pub fn decode_snapshot_cursor(raw: &str) -> Result<Vec<String>, String> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw.trim())
        .map_err(|_| "invalid snapshot cursor encoding".to_owned())?;
    let parsed: WireSnapshotCursor =
        serde_json::from_slice(&bytes).map_err(|_| "invalid snapshot cursor payload".to_owned())?;
    if parsed.v != 1 || parsed.k.is_empty() {
        return Err("unsupported or empty snapshot cursor".to_owned());
    }
    Ok(parsed.k)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct WireIndexedCursor {
    i: usize,
    k: String,
}

/// Encodes a frozen-lease row offset and last key (`{ i, k }`) into URL-safe Base64.
pub fn encode_indexed_cursor(index: usize, last_key: &str) -> String {
    let payload = serde_json::to_vec(&WireIndexedCursor {
        i: index,
        k: last_key.to_owned(),
    })
    .unwrap_or_default();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload)
}

/// Decodes and validates an indexed frozen-lease continuation cursor (`{ i, k }`).
pub fn decode_indexed_cursor(raw: &str) -> Result<(usize, String), String> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw.trim())
        .map_err(|_| "invalid indexed snapshot cursor encoding".to_owned())?;
    let parsed: WireIndexedCursor = serde_json::from_slice(&bytes)
        .map_err(|_| "invalid indexed snapshot cursor payload".to_owned())?;
    Ok((parsed.i, parsed.k))
}

fn scalar_string_repr(val: &Value) -> Option<String> {
    match val {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Null | Value::Array(_) | Value::Object(_) => None,
    }
}

/// Checks whether `record` contains every column referenced by `where_eq`.
pub fn record_contains_all_filter_columns(
    where_eq: &HashMap<String, Value>,
    record: &Value,
) -> bool {
    if where_eq.is_empty() {
        return true;
    }
    let Some(obj) = record.as_object() else {
        return false;
    };
    where_eq.keys().all(|k| obj.contains_key(k))
}

/// Evaluates `where_eq` against `record` using strict JSON equality.
pub fn matches_where_eq(where_eq: &HashMap<String, Value>, record: &Value) -> bool {
    matches_where_eq_with_coercion(where_eq, record, false)
}

/// Evaluates `where_eq` against `record`, optionally permitting scalar string coercion
/// (used by PGlite trigger payloads where numbers/booleans may cross as text or JSON scalars).
pub fn matches_where_eq_with_coercion(
    where_eq: &HashMap<String, Value>,
    record: &Value,
    loose_scalars: bool,
) -> bool {
    if where_eq.is_empty() {
        return true;
    }
    let Some(obj) = record.as_object() else {
        return false;
    };
    for (col, expected) in where_eq {
        let Some(actual) = obj.get(col) else {
            return false;
        };
        if actual == expected {
            continue;
        }
        if !loose_scalars || expected.is_null() || actual.is_null() {
            return false;
        }
        match (scalar_string_repr(actual), scalar_string_repr(expected)) {
            (Some(a), Some(e)) if a == e => continue,
            _ => return false,
        }
    }
    true
}

/// Projects `record` to `columns` (returning a clone of `record` when `columns` is empty).
pub fn project_record_columns(record: &Value, columns: &[String]) -> Value {
    if columns.is_empty() {
        return record.clone();
    }
    let Some(obj) = record.as_object() else {
        return record.clone();
    };
    let mut projected = Map::new();
    for col in columns {
        if let Some(val) = obj.get(col) {
            projected.insert(col.clone(), val.clone());
        }
    }
    Value::Object(projected)
}

/// Evaluates `where_eq` and projects `columns` in one pass.
pub fn matches_and_project(
    where_eq: &HashMap<String, Value>,
    columns: &[String],
    record: &Value,
    loose_scalars: bool,
) -> Option<Value> {
    if !matches_where_eq_with_coercion(where_eq, record, loose_scalars) {
        return None;
    }
    Some(project_record_columns(record, columns))
}

/// Projects `old_record` for `op = "delete"` events so unprojected sensitive columns
/// never leak under `REPLICA IDENTITY FULL` while primary-key columns stay intact.
pub fn project_delete_record(
    columns: &[String],
    pk_columns: &[String],
    old_record: &Value,
    new_record: &Value,
) -> Value {
    let Some(old_obj) = old_record.as_object() else {
        return Value::Object(Map::new());
    };
    if columns.is_empty() {
        return old_record.clone();
    }
    let mut projected = Map::new();
    for col in columns {
        if let Some(val) = old_obj.get(col) {
            projected.insert(col.clone(), val.clone());
        }
    }
    for pk in pk_columns {
        if !projected.contains_key(pk) {
            if let Some(val) = old_obj
                .get(pk)
                .or_else(|| new_record.as_object().and_then(|new_obj| new_obj.get(pk)))
            {
                projected.insert(pk.clone(), val.clone());
            }
        }
    }
    Value::Object(projected)
}

/// Updates `known_keys` membership for an emitted Shape delta.
pub fn apply_key_membership(known_keys: &mut HashSet<String>, op: &str, key: &str) {
    if op.eq_ignore_ascii_case("delete") {
        known_keys.remove(key);
    } else if !key.is_empty() {
        known_keys.insert(key.to_owned());
    }
}

/// Canonical change delta stored in a Shape monotonic ring buffer and streamed to subscribers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShapeChangeEvent {
    pub offset: u64,
    pub op: String,
    pub key: String,
    pub record: Value,
    pub ts_ms: i64,
}

/// Result of slicing a Shape ring buffer from `since_offset`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShapePullWindow {
    pub next_offset: u64,
    pub min_retained_offset: u64,
    pub must_refetch: bool,
    pub up_to_date: bool,
    pub changes: Vec<ShapeChangeEvent>,
}

/// Computes a bounded delta pull window from an in-memory monotonic ring buffer.
pub fn pull_ring_window(
    buffer: &VecDeque<ShapeChangeEvent>,
    latest_offset: u64,
    since_offset: u64,
    limit: usize,
    max_limit: usize,
) -> ShapePullWindow {
    let bounded = limit.clamp(1, max_limit.max(1));
    let min_retained_offset = buffer.front().map(|e| e.offset).unwrap_or(latest_offset);
    let must_refetch = match buffer.front() {
        Some(first) => since_offset > 0 && since_offset.saturating_add(1) < first.offset,
        None => since_offset > 0 && since_offset < latest_offset,
    };
    let changes: Vec<ShapeChangeEvent> = buffer
        .iter()
        .filter(|ev| ev.offset > since_offset)
        .take(bounded)
        .cloned()
        .collect();
    let last_offset = changes.last().map(|c| c.offset).unwrap_or(since_offset);
    let up_to_date = last_offset >= latest_offset;
    ShapePullWindow {
        next_offset: latest_offset,
        min_retained_offset,
        must_refetch,
        up_to_date,
        changes,
    }
}

/// Result of aligning a consistent point-in-time table snapshot against a live WAL ring buffer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShapeSnapshotAlignment {
    pub snapshot_offset: u64,
    pub next_offset: u64,
    pub min_retained_offset: u64,
    pub post_events: Vec<ShapeChangeEvent>,
}

/// Aligns a point-in-time table snapshot (`snapshot_lsn_u64` / `pre_snapshot_offset`)
/// with the live ring buffer, seeding `known_keys` from `snapshot_row_keys` and replaying
/// key membership across strictly post-snapshot WAL events.
pub fn align_snapshot_with_ring<'a>(
    buffer: &VecDeque<ShapeChangeEvent>,
    offset_lsns: &BTreeMap<u64, u64>,
    known_keys: &mut HashSet<String>,
    latest_offset: u64,
    pre_snapshot_offset: u64,
    snapshot_lsn_u64: Option<u64>,
    snapshot_row_keys: impl IntoIterator<Item = &'a str>,
) -> ShapeSnapshotAlignment {
    let is_post = |ev: &ShapeChangeEvent| -> bool {
        match (snapshot_lsn_u64, offset_lsns.get(&ev.offset).copied()) {
            (Some(snap_lsn), Some(ev_lsn)) => ev_lsn > snap_lsn,
            _ => ev.offset > pre_snapshot_offset,
        }
    };

    let post_events: Vec<ShapeChangeEvent> =
        buffer.iter().filter(|ev| is_post(ev)).cloned().collect();

    for key in snapshot_row_keys {
        if !key.is_empty() {
            known_keys.insert(key.to_owned());
        }
    }
    for ev in &post_events {
        apply_key_membership(known_keys, &ev.op, &ev.key);
    }

    let snapshot_offset = match post_events.first() {
        Some(first_post) => first_post.offset.saturating_sub(1),
        None => latest_offset,
    };
    let min_retained_offset = buffer.front().map(|e| e.offset).unwrap_or(latest_offset);

    ShapeSnapshotAlignment {
        snapshot_offset,
        next_offset: latest_offset,
        min_retained_offset,
        post_events,
    }
}

/// Filters incremental `ShapeChangeEvent`s for a single RLS-constrained subscriber.
///
/// Security invariants:
/// - `DELETE` events always strip `record` to `{}` on RLS-enabled tables so confidential
///   `REPLICA IDENTITY FULL` `old_record` attributes never leak across subscribers.
///   When `seeded_from_snapshot` is `true`, `DELETE` is emitted strictly if `visible_keys`
///   contained `ev.key`.
/// - Upsert (`insert` / `update` / `upsert`) events whose `key` is in `allowed_keys`
///   are delivered and recorded in `visible_keys`.
/// - Upsert events whose `key` is NOT in `allowed_keys` emit a synthetic `op: "delete"`
///   (`record: {}`) eviction frame whenever the row was previously tracked in `visible_keys`
///   OR when `!seeded_from_snapshot && op != "insert"` (offline-reconnect backlog / stateless
///   HTTP `/pull` where the row may already reside in the subscriber's persistent cache).
pub fn filter_rls_deltas(
    events: Vec<ShapeChangeEvent>,
    allowed_keys: &HashSet<String>,
    mut visible_keys: Option<&mut HashSet<String>>,
    seeded_from_snapshot: bool,
) -> Vec<ShapeChangeEvent> {
    let mut filtered = Vec::with_capacity(events.len());
    for mut ev in events {
        if ev.op.eq_ignore_ascii_case("delete") {
            let should_emit = match visible_keys.as_deref_mut() {
                Some(vset) if seeded_from_snapshot => vset.remove(&ev.key),
                Some(vset) => {
                    vset.remove(&ev.key);
                    true
                }
                None => true,
            };
            if should_emit {
                ev.op = "delete".to_owned();
                ev.record = json!({});
                filtered.push(ev);
            }
        } else if allowed_keys.contains(&ev.key) {
            if let Some(vset) = visible_keys.as_deref_mut() {
                vset.insert(ev.key.clone());
            }
            filtered.push(ev);
        } else {
            let was_tracked = visible_keys
                .as_deref_mut()
                .is_some_and(|vset| vset.remove(&ev.key));
            let may_be_cached_offline =
                !seeded_from_snapshot && !ev.op.eq_ignore_ascii_case("insert");
            if was_tracked || may_be_cached_offline {
                filtered.push(ShapeChangeEvent {
                    offset: ev.offset,
                    op: "delete".to_owned(),
                    key: ev.key,
                    record: json!({}),
                    ts_ms: ev.ts_ms,
                });
            }
        }
    }
    filtered
}

// ── Stateful FFI Shape Engine (`sc_realtime_core_shape_*`) ──────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CoreShapeDefinition {
    pub schema: String,
    pub table: String,
    #[serde(default)]
    pub where_eq: HashMap<String, Value>,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default = "default_shape_max_buffer")]
    pub max_buffer: usize,
}

fn default_shape_max_buffer() -> usize {
    DEFAULT_SHAPE_MAX_BUFFER
}

#[derive(Debug, Clone)]
struct CoreShapeSlot {
    definition: CoreShapeDefinition,
    latest_offset: u64,
    buffer: VecDeque<ShapeChangeEvent>,
    known_keys: HashSet<String>,
    offset_lsns: BTreeMap<u64, u64>,
}

impl CoreShapeSlot {
    fn new(mut definition: CoreShapeDefinition) -> Self {
        definition.max_buffer = definition
            .max_buffer
            .clamp(MIN_SHAPE_MAX_BUFFER, MAX_SHAPE_MAX_BUFFER);
        Self {
            definition,
            latest_offset: 0,
            buffer: VecDeque::new(),
            known_keys: HashSet::new(),
            offset_lsns: BTreeMap::new(),
        }
    }

    fn min_retained_offset(&self) -> u64 {
        self.buffer
            .front()
            .map(|e| e.offset)
            .unwrap_or_else(|| self.latest_offset.saturating_add(1))
    }

    fn trim_to_max_buffer(&mut self) {
        while self.buffer.len() > self.definition.max_buffer {
            if let Some(evicted) = self.buffer.pop_front() {
                self.offset_lsns.remove(&evicted.offset);
            }
        }
    }

    fn append_raw_delta(
        &mut self,
        op: &str,
        key: String,
        raw_record: &Value,
        ts_ms: i64,
        lsn_u64: Option<u64>,
        explicit_offset: Option<u64>,
    ) -> ShapeChangeEvent {
        let assigned = match explicit_offset {
            Some(off) if off > self.latest_offset => off,
            _ => self.latest_offset.saturating_add(1),
        };
        self.latest_offset = assigned;
        let op_norm = op.to_ascii_lowercase();
        let projected = if op_norm == "delete" {
            raw_record.clone()
        } else {
            project_record_columns(raw_record, &self.definition.columns)
        };
        apply_key_membership(&mut self.known_keys, &op_norm, &key);
        if let Some(lsn) = lsn_u64 {
            self.offset_lsns.insert(assigned, lsn);
        }
        let ev = ShapeChangeEvent {
            offset: assigned,
            op: op_norm,
            key,
            record: projected,
            ts_ms,
        };
        self.buffer.push_back(ev.clone());
        self.trim_to_max_buffer();
        ev
    }
}

/// Multi-tenant synchronous Shape engine exposed over `bun:ffi` (`sc_realtime_core_shape_*`).
#[derive(Debug, Default)]
pub struct ShapeCoreEngine {
    slots: HashMap<(String, String), CoreShapeSlot>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum ShapeFfiCommand {
    RegisterShape {
        tenant_id: String,
        shape_key: String,
        #[serde(default = "default_public_schema")]
        schema: String,
        table: String,
        #[serde(default)]
        where_eq: HashMap<String, Value>,
        #[serde(default)]
        columns: Vec<String>,
        #[serde(default = "default_shape_max_buffer")]
        max_buffer: usize,
        #[serde(default)]
        hydrate: bool,
        initial_latest_offset: Option<u64>,
        #[serde(default)]
        initial_events: Vec<ShapeChangeEvent>,
        #[serde(default)]
        initial_known_keys: Vec<String>,
    },
    DeleteShape {
        tenant_id: String,
        shape_key: String,
    },
    SeedKnownKeys {
        tenant_id: String,
        shape_key: String,
        keys: Vec<String>,
    },
    IngestDelta {
        tenant_id: String,
        shape_key: String,
        delta_op: String,
        key: String,
        #[serde(default)]
        record: Value,
        ts_ms: i64,
        lsn: Option<String>,
        explicit_offset: Option<u64>,
    },
    IngestCdc {
        tenant_id: Option<String>,
        shape_key: Option<String>,
        schema: String,
        table: String,
        cdc_type: String,
        new_key: Option<String>,
        old_key: Option<String>,
        #[serde(default)]
        new_record: Value,
        #[serde(default)]
        old_record: Value,
        #[serde(default)]
        pk_columns: Vec<String>,
        ts_ms: i64,
        lsn: Option<String>,
        #[serde(default = "default_true")]
        loose_scalars: bool,
        #[serde(default)]
        include_known_keys: bool,
    },
    PullWindow {
        tenant_id: String,
        shape_key: String,
        #[serde(default)]
        since_offset: u64,
        #[serde(default = "default_pull_limit")]
        limit: usize,
    },
    AlignSnapshot {
        tenant_id: String,
        shape_key: String,
        pre_snapshot_offset: u64,
        lsn: Option<String>,
        #[serde(default)]
        row_keys: Vec<String>,
        #[serde(default)]
        include_known_keys: bool,
    },
    FilterRlsDeltas {
        events: Vec<ShapeChangeEvent>,
        allowed_keys: Vec<String>,
        visible_keys: Option<Vec<String>>,
        #[serde(default)]
        seeded_from_snapshot: bool,
    },
    EncodeCursor {
        key_tuple: Option<Vec<String>>,
        index: Option<usize>,
        last_key: Option<String>,
    },
    DecodeCursor {
        cursor: String,
        #[serde(default)]
        indexed: bool,
    },
}

fn default_public_schema() -> String {
    "public".to_owned()
}

fn default_true() -> bool {
    true
}

fn default_pull_limit() -> usize {
    500
}

#[derive(Debug, Serialize)]
struct EmittedShapeDelta {
    tenant_id: String,
    shape_key: String,
    event: ShapeChangeEvent,
    latest_offset: u64,
    next_assign_offset: u64,
    min_retained_offset: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    known_keys: Option<Vec<String>>,
}

impl ShapeCoreEngine {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn handle_json(&mut self, raw: &str) -> String {
        let parsed = match serde_json::from_str::<ShapeFfiCommand>(raw) {
            Ok(cmd) => cmd,
            Err(err) => {
                return json!({
                    "ok": false,
                    "error": format!("invalid shape command: {err}"),
                })
                .to_string();
            }
        };

        let response = match self.execute(parsed) {
            Ok(val) => val,
            Err(err) => json!({
                "ok": false,
                "error": err,
            }),
        };
        response.to_string()
    }

    fn execute(&mut self, cmd: ShapeFfiCommand) -> Result<Value, String> {
        match cmd {
            ShapeFfiCommand::RegisterShape {
                tenant_id,
                shape_key,
                schema,
                table,
                where_eq,
                columns,
                max_buffer,
                hydrate,
                initial_latest_offset,
                initial_events,
                initial_known_keys,
            } => {
                let skey = canonical_shape_key(&shape_key);
                let next_def = CoreShapeDefinition {
                    schema,
                    table,
                    where_eq,
                    columns,
                    max_buffer: max_buffer.clamp(MIN_SHAPE_MAX_BUFFER, MAX_SHAPE_MAX_BUFFER),
                };
                let map_key = (tenant_id, skey.clone());

                let slot = self
                    .slots
                    .entry(map_key)
                    .or_insert_with(|| CoreShapeSlot::new(next_def.clone()));

                if hydrate {
                    slot.definition = next_def;
                    slot.buffer = VecDeque::from(initial_events);
                    slot.trim_to_max_buffer();
                    let max_ev = slot.buffer.back().map(|e| e.offset).unwrap_or(0);
                    slot.latest_offset = initial_latest_offset.unwrap_or(max_ev).max(max_ev);
                    slot.known_keys = initial_known_keys.into_iter().collect();
                    for ev in &slot.buffer {
                        apply_key_membership(&mut slot.known_keys, &ev.op, &ev.key);
                    }
                } else {
                    let def_changed = slot.definition.schema != next_def.schema
                        || slot.definition.table != next_def.table
                        || slot.definition.where_eq != next_def.where_eq
                        || slot.definition.columns != next_def.columns;
                    slot.definition = next_def;
                    if def_changed {
                        slot.buffer.clear();
                        slot.known_keys.clear();
                        slot.offset_lsns.clear();
                    } else {
                        slot.trim_to_max_buffer();
                    }
                }

                let mut known_sorted: Vec<String> = slot.known_keys.iter().cloned().collect();
                known_sorted.sort();
                Ok(json!({
                    "ok": true,
                    "shape_key": skey,
                    "latest_offset": slot.latest_offset,
                    "next_assign_offset": slot.latest_offset.saturating_add(1),
                    "min_retained_offset": slot.min_retained_offset(),
                    "buffered_events": slot.buffer.len(),
                    "known_keys": known_sorted,
                }))
            }

            ShapeFfiCommand::DeleteShape {
                tenant_id,
                shape_key,
            } => {
                let skey = canonical_shape_key(&shape_key);
                let existed = self.slots.remove(&(tenant_id, skey)).is_some();
                Ok(json!({ "ok": true, "deleted": existed }))
            }

            ShapeFfiCommand::SeedKnownKeys {
                tenant_id,
                shape_key,
                keys,
            } => {
                let skey = canonical_shape_key(&shape_key);
                let slot = self
                    .slots
                    .get_mut(&(tenant_id, skey))
                    .ok_or_else(|| "shape not found".to_owned())?;
                for k in keys {
                    if !k.is_empty() {
                        slot.known_keys.insert(k);
                    }
                }
                Ok(json!({ "ok": true, "known_count": slot.known_keys.len() }))
            }

            ShapeFfiCommand::IngestDelta {
                tenant_id,
                shape_key,
                delta_op,
                key,
                record,
                ts_ms,
                lsn,
                explicit_offset,
            } => {
                let skey = canonical_shape_key(&shape_key);
                let slot = self
                    .slots
                    .get_mut(&(tenant_id, skey.clone()))
                    .ok_or_else(|| format!("shape '{skey}' not found"))?;
                let lsn_u64 = lsn.as_deref().and_then(parse_pg_lsn);
                let ev =
                    slot.append_raw_delta(&delta_op, key, &record, ts_ms, lsn_u64, explicit_offset);
                let mut known_sorted: Vec<String> = slot.known_keys.iter().cloned().collect();
                known_sorted.sort();
                Ok(json!({
                    "ok": true,
                    "event": ev,
                    "latest_offset": slot.latest_offset,
                    "next_assign_offset": slot.latest_offset.saturating_add(1),
                    "min_retained_offset": slot.min_retained_offset(),
                    "known_keys": known_sorted,
                }))
            }

            ShapeFfiCommand::IngestCdc {
                tenant_id,
                shape_key,
                schema,
                table,
                cdc_type,
                new_key,
                old_key,
                new_record,
                old_record,
                pk_columns,
                ts_ms,
                lsn,
                loose_scalars,
                include_known_keys,
            } => {
                let lsn_u64 = lsn.as_deref().and_then(parse_pg_lsn);
                let target_skey = shape_key.as_deref().map(canonical_shape_key);

                let mut emitted: Vec<EmittedShapeDelta> = Vec::new();
                for ((tid, skey), slot) in &mut self.slots {
                    if tenant_id.as_deref().is_some_and(|t| t != tid)
                        || target_skey.as_deref().is_some_and(|s| s != skey)
                        || slot.definition.schema != schema
                        || slot.definition.table != table
                    {
                        continue;
                    }
                    let mut pending_deltas: Vec<(&'static str, String, Value)> =
                        Vec::with_capacity(2);

                    if cdc_type.eq_ignore_ascii_case("INSERT") {
                        let Some(k) = new_key.clone().filter(|s| !s.is_empty()) else {
                            continue;
                        };
                        if new_record.is_object()
                            && matches_where_eq_with_coercion(
                                &slot.definition.where_eq,
                                &new_record,
                                loose_scalars,
                            )
                        {
                            pending_deltas.push(("insert", k, new_record.clone()));
                        }
                    } else if cdc_type.eq_ignore_ascii_case("UPDATE") {
                        let nk = new_key.clone().filter(|s| !s.is_empty());
                        let ok = old_key.clone().filter(|s| !s.is_empty());
                        let new_matches = new_record.is_object()
                            && matches_where_eq_with_coercion(
                                &slot.definition.where_eq,
                                &new_record,
                                loose_scalars,
                            );
                        let old_was_known =
                            ok.as_ref().is_some_and(|k| slot.known_keys.contains(k))
                                || nk.as_ref().is_some_and(|k| slot.known_keys.contains(k))
                                || (old_record.is_object()
                                    && record_contains_all_filter_columns(
                                        &slot.definition.where_eq,
                                        &old_record,
                                    )
                                    && matches_where_eq_with_coercion(
                                        &slot.definition.where_eq,
                                        &old_record,
                                        loose_scalars,
                                    ));

                        if let (Some(old_k), Some(new_k)) = (ok.as_ref(), nk.as_ref()) {
                            if old_k != new_k && old_was_known {
                                pending_deltas.push(("delete", old_k.clone(), json!({})));
                            }
                        }

                        if new_matches {
                            if let Some(new_k) = nk {
                                pending_deltas.push(("update", new_k, new_record.clone()));
                            }
                        } else if old_was_known {
                            if let Some(evict_k) = nk.or(ok) {
                                let del_rec = if pk_columns.is_empty() {
                                    json!({})
                                } else {
                                    project_delete_record(
                                        &slot.definition.columns,
                                        &pk_columns,
                                        &old_record,
                                        &new_record,
                                    )
                                };
                                pending_deltas.push(("delete", evict_k, del_rec));
                            }
                        }
                    } else if cdc_type.eq_ignore_ascii_case("DELETE") {
                        let Some(k) = old_key
                            .clone()
                            .filter(|s| !s.is_empty())
                            .or_else(|| new_key.clone().filter(|s| !s.is_empty()))
                        else {
                            continue;
                        };
                        let was_relevant = if slot.definition.where_eq.is_empty() {
                            true
                        } else if old_record.is_object()
                            && record_contains_all_filter_columns(
                                &slot.definition.where_eq,
                                &old_record,
                            )
                        {
                            matches_where_eq_with_coercion(
                                &slot.definition.where_eq,
                                &old_record,
                                loose_scalars,
                            )
                        } else {
                            slot.known_keys.contains(&k)
                        };
                        if was_relevant {
                            let del_rec = if pk_columns.is_empty() {
                                old_record.clone()
                            } else {
                                project_delete_record(
                                    &slot.definition.columns,
                                    &pk_columns,
                                    &old_record,
                                    &new_record,
                                )
                            };
                            pending_deltas.push(("delete", k, del_rec));
                        }
                    }

                    for (op, k, rec) in pending_deltas {
                        let ev = slot.append_raw_delta(op, k, &rec, ts_ms, lsn_u64, None);
                        let known_opt = if include_known_keys {
                            let mut known_sorted: Vec<String> =
                                slot.known_keys.iter().cloned().collect();
                            known_sorted.sort();
                            Some(known_sorted)
                        } else {
                            None
                        };
                        emitted.push(EmittedShapeDelta {
                            tenant_id: tid.clone(),
                            shape_key: skey.clone(),
                            event: ev,
                            latest_offset: slot.latest_offset,
                            next_assign_offset: slot.latest_offset.saturating_add(1),
                            min_retained_offset: slot.min_retained_offset(),
                            known_keys: known_opt,
                        });
                    }
                }
                emitted.sort_by(|a, b| {
                    (&a.tenant_id, &a.shape_key, a.event.offset).cmp(&(
                        &b.tenant_id,
                        &b.shape_key,
                        b.event.offset,
                    ))
                });

                Ok(json!({
                    "ok": true,
                    "emitted": emitted,
                }))
            }

            ShapeFfiCommand::PullWindow {
                tenant_id,
                shape_key,
                since_offset,
                limit,
            } => {
                let skey = canonical_shape_key(&shape_key);
                let slot = self
                    .slots
                    .get(&(tenant_id, skey))
                    .ok_or_else(|| "shape not found".to_owned())?;
                let win =
                    pull_ring_window(&slot.buffer, slot.latest_offset, since_offset, limit, 5_000);
                Ok(json!({
                    "ok": true,
                    "window": win,
                    "next_assign_offset": slot.latest_offset.saturating_add(1),
                }))
            }

            ShapeFfiCommand::AlignSnapshot {
                tenant_id,
                shape_key,
                pre_snapshot_offset,
                lsn,
                row_keys,
                include_known_keys,
            } => {
                let skey = canonical_shape_key(&shape_key);
                let slot = self
                    .slots
                    .get_mut(&(tenant_id, skey))
                    .ok_or_else(|| "shape not found".to_owned())?;
                let snap_lsn = lsn.as_deref().and_then(parse_pg_lsn);
                let aligned = align_snapshot_with_ring(
                    &slot.buffer,
                    &slot.offset_lsns,
                    &mut slot.known_keys,
                    slot.latest_offset,
                    pre_snapshot_offset,
                    snap_lsn,
                    row_keys.iter().map(String::as_str),
                );
                if include_known_keys {
                    let mut known_sorted: Vec<String> = slot.known_keys.iter().cloned().collect();
                    known_sorted.sort();
                    Ok(json!({
                        "ok": true,
                        "alignment": aligned,
                        "known_keys": known_sorted,
                    }))
                } else {
                    Ok(json!({
                        "ok": true,
                        "alignment": aligned,
                        "known_count": slot.known_keys.len(),
                    }))
                }
            }

            ShapeFfiCommand::FilterRlsDeltas {
                events,
                allowed_keys,
                visible_keys,
                seeded_from_snapshot,
            } => {
                let allowed_set: HashSet<String> = allowed_keys.into_iter().collect();
                match visible_keys {
                    Some(vkeys) => {
                        let mut vset: HashSet<String> = vkeys.into_iter().collect();
                        let out = filter_rls_deltas(
                            events,
                            &allowed_set,
                            Some(&mut vset),
                            seeded_from_snapshot,
                        );
                        let mut next_visible: Vec<String> = vset.into_iter().collect();
                        next_visible.sort();
                        Ok(json!({
                            "ok": true,
                            "events": out,
                            "visible_keys": next_visible,
                        }))
                    }
                    None => {
                        let out =
                            filter_rls_deltas(events, &allowed_set, None, seeded_from_snapshot);
                        Ok(json!({
                            "ok": true,
                            "events": out,
                            "visible_keys": Value::Null,
                        }))
                    }
                }
            }

            ShapeFfiCommand::EncodeCursor {
                key_tuple,
                index,
                last_key,
            } => {
                if let (Some(idx), Some(lk)) = (index, last_key.as_deref()) {
                    Ok(json!({
                        "ok": true,
                        "cursor": encode_indexed_cursor(idx, lk),
                    }))
                } else if let Some(tuple) = key_tuple.as_deref() {
                    Ok(json!({
                        "ok": true,
                        "cursor": encode_snapshot_cursor(tuple),
                    }))
                } else {
                    Err("encode_cursor requires either key_tuple or (index, last_key)".to_owned())
                }
            }

            ShapeFfiCommand::DecodeCursor { cursor, indexed } => {
                if indexed {
                    let (i, k) = decode_indexed_cursor(&cursor)?;
                    Ok(json!({
                        "ok": true,
                        "index": i,
                        "last_key": k,
                    }))
                } else {
                    let tuple = decode_snapshot_cursor(&cursor)?;
                    Ok(json!({
                        "ok": true,
                        "key_tuple": tuple,
                    }))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lsn_and_cursor_codecs_roundtrip_and_reject_invalid_payloads() {
        let lsn = parse_pg_lsn("0/16B3748").unwrap();
        assert_eq!(format_pg_lsn(lsn), "0/16B3748");
        assert!(parse_pg_lsn("invalid").is_none());

        let tuple_cur = encode_snapshot_cursor(&["org-1".to_owned(), "99".to_owned()]);
        assert_eq!(
            decode_snapshot_cursor(&tuple_cur).unwrap(),
            vec!["org-1".to_owned(), "99".to_owned()]
        );
        assert!(decode_snapshot_cursor("bad!!").is_err());

        let idx_cur = encode_indexed_cursor(250, "row-250");
        assert_eq!(
            decode_indexed_cursor(&idx_cur).unwrap(),
            (250, "row-250".to_owned())
        );
    }

    #[test]
    fn filter_rls_deltas_enforces_live_and_offline_ownership_transfer_eviction_and_delete_sanitization(
    ) {
        let events = vec![
            ShapeChangeEvent {
                offset: 1,
                op: "insert".to_owned(),
                key: "r1".to_owned(),
                record: json!({"id": "r1", "owner": "alice", "title": "A"}),
                ts_ms: 100,
            },
            ShapeChangeEvent {
                offset: 2,
                op: "update".to_owned(),
                key: "r1".to_owned(),
                record: json!({"id": "r1", "owner": "bob", "title": "Transferred"}),
                ts_ms: 200,
            },
            ShapeChangeEvent {
                offset: 3,
                op: "delete".to_owned(),
                key: "r2".to_owned(),
                record: json!({"id": "r2", "secret": "must-strip"}),
                ts_ms: 300,
            },
        ];

        let mut visible: HashSet<String> = ["r1".to_owned()].into_iter().collect();
        let allowed_after_transfer: HashSet<String> = HashSet::new();
        let live_out = filter_rls_deltas(
            vec![events[1].clone(), events[2].clone()],
            &allowed_after_transfer,
            Some(&mut visible),
            true,
        );
        assert_eq!(live_out.len(), 1);
        assert_eq!(live_out[0].offset, 2);
        assert_eq!(live_out[0].op, "delete");
        assert_eq!(live_out[0].key, "r1");
        assert_eq!(live_out[0].record, json!({}));
        assert!(visible.is_empty());

        let offline_out = filter_rls_deltas(events, &allowed_after_transfer, None, false);
        assert_eq!(offline_out.len(), 2);
        assert_eq!(offline_out[0].offset, 2);
        assert_eq!(offline_out[0].op, "delete");
        assert_eq!(offline_out[0].key, "r1");
        assert_eq!(offline_out[0].record, json!({}));
        assert_eq!(offline_out[1].offset, 3);
        assert_eq!(offline_out[1].op, "delete");
        assert_eq!(offline_out[1].key, "r2");
        assert_eq!(offline_out[1].record, json!({}));
    }

    #[test]
    fn shape_core_engine_handles_cdc_out_of_filter_eviction_and_lsn_snapshot_alignment() {
        let mut engine = ShapeCoreEngine::new();
        let reg: Value = serde_json::from_str(&engine.handle_json(
            r#"{
                "op": "register_shape",
                "tenant_id": "t1",
                "shape_key": "org1-tasks",
                "schema": "public",
                "table": "tasks",
                "where_eq": {"org_id": "org-1"},
                "columns": ["id", "title", "org_id"],
                "max_buffer": 16
            }"#,
        ))
        .unwrap();
        assert_eq!(reg["ok"], true);

        let cdc1: Value = serde_json::from_str(&engine.handle_json(
            r#"{
                "op": "ingest_cdc",
                "tenant_id": "t1",
                "schema": "public",
                "table": "tasks",
                "cdc_type": "INSERT",
                "new_key": "10",
                "new_record": {"id": "10", "title": "Pre", "org_id": "org-1", "secret": "x"},
                "ts_ms": 1000,
                "lsn": "0/0FF0"
            }"#,
        ))
        .unwrap();
        assert_eq!(cdc1["emitted"].as_array().unwrap().len(), 1);
        assert!(cdc1["emitted"][0]["event"]["record"]
            .get("secret")
            .is_none());

        let cdc2: Value = serde_json::from_str(&engine.handle_json(
            r#"{
                "op": "ingest_cdc",
                "tenant_id": "t1",
                "schema": "public",
                "table": "tasks",
                "cdc_type": "INSERT",
                "new_key": "11",
                "new_record": {"id": "11", "title": "Post", "org_id": "org-1"},
                "ts_ms": 1010,
                "lsn": "0/1050"
            }"#,
        ))
        .unwrap();
        assert_eq!(cdc2["emitted"][0]["event"]["offset"], 2);

        let aligned: Value = serde_json::from_str(&engine.handle_json(
            r#"{
                "op": "align_snapshot",
                "tenant_id": "t1",
                "shape_key": "org1-tasks",
                "pre_snapshot_offset": 0,
                "lsn": "0/1000",
                "row_keys": ["10"]
            }"#,
        ))
        .unwrap();
        assert_eq!(aligned["alignment"]["snapshot_offset"], 1);
        assert_eq!(
            aligned["alignment"]["post_events"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(aligned["alignment"]["post_events"][0]["key"], "11");

        let cdc_move: Value = serde_json::from_str(&engine.handle_json(
            r#"{
                "op": "ingest_cdc",
                "tenant_id": "t1",
                "schema": "public",
                "table": "tasks",
                "cdc_type": "UPDATE",
                "new_key": "10",
                "old_key": "10",
                "new_record": {"id": "10", "title": "Moved", "org_id": "org-2"},
                "old_record": {"id": "10"},
                "ts_ms": 1020,
                "lsn": "0/1100"
            }"#,
        ))
        .unwrap();
        assert_eq!(cdc_move["emitted"][0]["event"]["op"], "delete");
        assert_eq!(cdc_move["emitted"][0]["event"]["key"], "10");
    }
}
