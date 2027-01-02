//! Automatic Postgres CDC (`wal2json` v2) -> `ShapeStreamHub` bridge.
//!
//! Decodes raw `wal2json` format-version-2 row mutations (`INSERT`, `UPDATE`,
//! `DELETE`) emitted from the tenant's single replication slot and routes them
//! into all matching local-first `ShapeDefinition` streams without requiring any
//! external `POST /api/tenants/{id}/shapes/{shape}/ingest` call.
//!
//! Key guarantees:
//! - **Single-slot dual consumer**: shares the tenant's existing `wal2json` slot
//!   with `realtime.apply_rls` (`postgres_changes`), avoiding duplicate WAL
//!   retention or a second replication slot.
//! - **Full `INSERT` / `UPDATE` / `DELETE` lifecycle**:
//!   - `INSERT`: decodes typed `columns` (including stringified `json`/`jsonb`),
//!     evaluates `where_eq`, projects `columns`, tracks `key` in `known_keys`,
//!     fans out `shape_change` over WebSocket, and schedules delta persistence.
//!   - `UPDATE`: merges unchanged TOAST columns from `identity` into the new row;
//!     emits projected `op = "update"` when the new row satisfies `where_eq`, or
//!     emits a synthetic `op = "delete"` when a previously matched row moves out
//!     of `where_eq` so local-first clients immediately evict stale rows.
//!   - `DELETE`: evaluates `where_eq` against `identity` when all filter columns
//!     are present (`REPLICA IDENTITY FULL` or PK filter), or against
//!     `known_keys` (reconstructed across Scale-to-Zero & cold-start restarts)
//!     under `REPLICA IDENTITY DEFAULT` so cross-tenant/cross-org deletes never
//!     leak across shapes, while stripping unprojected non-PK columns.

use crate::shape_store::canonical_shape_key;
use crate::shape_stream::{
    now_epoch_ms, ShapeChangeEvent, ShapeDefinition, ShapeSlot, ShapeStreamHub,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

const PG_JSON_OID: u64 = 114;
const PG_JSONB_OID: u64 = 3802;

pub type TenantWakeHook = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum WalMutationKind {
    Insert,
    Update,
    Delete,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WalTableMutation {
    pub schema: String,
    pub table: String,
    pub kind: WalMutationKind,
    pub key: String,
    pub new_record: Value,
    pub old_record: Value,
    pub pk_columns: Vec<String>,
    pub ts_ms: i64,
    pub lsn_u64: Option<u64>,
}

/// Parses a `wal2json` format-version-2 JSON payload into a structured table
/// mutation. Transaction boundaries (`B`, `C`), logical messages (`M`), and
/// `TRUNCATE` (`T`) return `None`.
pub fn parse_wal2json_v2_mutation(wal: &Value) -> Option<WalTableMutation> {
    let kind = match wal.get("action").and_then(Value::as_str)? {
        "I" => WalMutationKind::Insert,
        "U" => WalMutationKind::Update,
        "D" => WalMutationKind::Delete,
        _ => return None,
    };

    let schema = wal.get("schema").and_then(Value::as_str)?.trim();
    let table = wal.get("table").and_then(Value::as_str)?.trim();
    if schema.is_empty() || table.is_empty() {
        return None;
    }

    let raw_columns = wal
        .get("columns")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let raw_identity = wal
        .get("identity")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let raw_pk = wal
        .get("pk")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let columns_map = decode_column_array(raw_columns);
    let identity_map = decode_column_array(raw_identity);

    let new_map = match kind {
        WalMutationKind::Insert => columns_map,
        WalMutationKind::Update => {
            // Match `realtime.apply_rls`: preserve unchanged TOAST columns that
            // PostgreSQL omitted from `columns` by seeding from `identity`.
            let mut merged = identity_map.clone();
            for (k, v) in columns_map {
                merged.insert(k, v);
            }
            merged
        }
        WalMutationKind::Delete => Map::new(),
    };

    let mut pk_columns: Vec<String> = raw_pk
        .iter()
        .filter_map(|entry| entry.get("name").and_then(Value::as_str))
        .map(str::to_owned)
        .collect();

    if pk_columns.is_empty() {
        if kind == WalMutationKind::Delete && !raw_identity.is_empty() {
            for entry in raw_identity {
                if let Some(name) = entry.get("name").and_then(Value::as_str) {
                    pk_columns.push(name.to_owned());
                }
            }
        } else if new_map.contains_key("id") || identity_map.contains_key("id") {
            pk_columns.push("id".to_owned());
        }
    }

    let key = extract_row_key(&pk_columns, &new_map, &identity_map)?;
    let ts_ms = wal
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(parse_wal_timestamp_ms)
        .unwrap_or_else(|| i64::try_from(now_epoch_ms()).unwrap_or(0));

    let lsn_u64 = wal
        .get("_lsn")
        .or_else(|| wal.get("lsn"))
        .and_then(Value::as_str)
        .and_then(crate::shape_snapshot::parse_pg_lsn);

    Some(WalTableMutation {
        schema: schema.to_owned(),
        table: table.to_owned(),
        kind,
        key,
        new_record: Value::Object(new_map),
        old_record: Value::Object(identity_map),
        pk_columns,
        ts_ms,
        lsn_u64,
    })
}

fn decode_column_array(entries: &[Value]) -> Map<String, Value> {
    let mut out = Map::with_capacity(entries.len());
    for entry in entries {
        let Some(name) = entry.get("name").and_then(Value::as_str) else {
            continue;
        };
        let col_type = entry
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let type_oid = entry.get("typeoid").and_then(Value::as_u64);
        let raw_val = entry.get("value").cloned().unwrap_or(Value::Null);
        let decoded = decode_typed_value(raw_val, col_type, type_oid);
        out.insert(name.to_owned(), decoded);
    }
    out
}

fn decode_typed_value(raw: Value, col_type: &str, type_oid: Option<u64>) -> Value {
    let is_json_col = matches!(type_oid, Some(PG_JSON_OID | PG_JSONB_OID))
        || col_type.eq_ignore_ascii_case("json")
        || col_type.eq_ignore_ascii_case("jsonb");
    if is_json_col {
        if let Value::String(ref text) = raw {
            if let Ok(parsed) = serde_json::from_str::<Value>(text) {
                return parsed;
            }
        }
    }
    raw
}

pub(crate) fn extract_row_key(
    pk_columns: &[String],
    new_map: &Map<String, Value>,
    old_map: &Map<String, Value>,
) -> Option<String> {
    if !pk_columns.is_empty() {
        let mut parts = Vec::with_capacity(pk_columns.len());
        for col in pk_columns {
            let val = new_map.get(col).or_else(|| old_map.get(col))?;
            if val.is_null() {
                return None;
            }
            parts.push(scalar_key_part(val));
        }
        let joined = parts.join(":");
        if !joined.is_empty() {
            return Some(joined);
        }
    }

    if let Some(id_val) = new_map.get("id").or_else(|| old_map.get("id")) {
        if !id_val.is_null() {
            let s = scalar_key_part(id_val);
            if !s.is_empty() {
                return Some(s);
            }
        }
    }

    let fallback_map = if !new_map.is_empty() {
        new_map
    } else if !old_map.is_empty() {
        old_map
    } else {
        return None;
    };
    serde_json::to_string(fallback_map).ok()
}

fn scalar_key_part(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Parses a `wal2json` timestamp (`"2026-12-19 14:30:00.123456+00"` or ISO-8601
/// `"2026-12-19T14:30:00.123Z"`) into Unix epoch milliseconds.
pub(crate) fn parse_wal_timestamp_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let year: i32 = s.get(0..4)?.parse().ok()?;
    if s.as_bytes().get(4).copied()? != b'-' {
        return None;
    }
    let month: u32 = s.get(5..7)?.parse().ok()?;
    if !(1..=12).contains(&month) || s.as_bytes().get(7).copied()? != b'-' {
        return None;
    }
    let day: u32 = s.get(8..10)?.parse().ok()?;
    if !(1..=31).contains(&day) || !matches!(s.as_bytes().get(10).copied()?, b' ' | b'T' | b't') {
        return None;
    }
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    if !(0..=23).contains(&hour) || s.as_bytes().get(13).copied()? != b':' {
        return None;
    }
    let minute: i64 = s.get(14..16)?.parse().ok()?;
    if !(0..=59).contains(&minute) || s.as_bytes().get(16).copied()? != b':' {
        return None;
    }
    let second: i64 = s.get(17..19)?.parse().ok()?;
    if !(0..=60).contains(&second) {
        return None;
    }

    let rest = s.get(19..)?;
    let (frac_part, tz_part) = split_fraction_and_tz(rest);
    let millis: i64 = parse_fractional_millis(frac_part);
    let tz_offset_secs: i64 = parse_tz_offset_secs(tz_part)?;

    let days = days_from_civil(year, month, day);
    let utc_secs = days
        .checked_mul(86_400)?
        .checked_add(hour * 3_600 + minute * 60 + second)?
        .checked_sub(tz_offset_secs)?;
    utc_secs.checked_mul(1_000)?.checked_add(millis)
}

fn split_fraction_and_tz(rest: &str) -> (&str, &str) {
    let Some(after_dot) = rest.strip_prefix('.') else {
        return ("", rest);
    };
    let digits_len = after_dot.bytes().take_while(u8::is_ascii_digit).count();
    (&after_dot[..digits_len], &after_dot[digits_len..])
}

fn parse_fractional_millis(digits: &str) -> i64 {
    if digits.is_empty() {
        return 0;
    }
    let mut acc: i64 = 0;
    for idx in 0..3 {
        let d = digits
            .as_bytes()
            .get(idx)
            .map(|b| i64::from(b.saturating_sub(b'0')))
            .unwrap_or(0);
        acc = acc * 10 + d;
    }
    acc
}

fn parse_tz_offset_secs(tz: &str) -> Option<i64> {
    let tz = tz.trim();
    if tz.is_empty() || tz.eq_ignore_ascii_case("Z") {
        return Some(0);
    }
    let sign: i64 = match tz.as_bytes().first().copied()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let body = &tz[1..];
    let (hh_str, mm_str) = if let Some((h, m)) = body.split_once(':') {
        (h, m)
    } else if body.len() == 2 {
        (body, "00")
    } else if body.len() == 4 {
        (&body[0..2], &body[2..4])
    } else {
        return None;
    };
    let hh: i64 = hh_str.parse().ok()?;
    let mm: i64 = mm_str.parse().ok()?;
    if !(0..=23).contains(&hh) || !(0..=59).contains(&mm) {
        return None;
    }
    Some(sign * (hh * 3_600 + mm * 60))
}

/// Howard Hinnant's civil-from-epoch inverse: days since `1970-01-01`.
fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let y = i64::from(year) - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn record_contains_all_filter_columns(def: &ShapeDefinition, record: &Value) -> bool {
    supacloud_realtime_core::shape::record_contains_all_filter_columns(&def.where_eq, record)
}

fn record_matches_where_eq(def: &ShapeDefinition, record: &Value) -> bool {
    supacloud_realtime_core::shape::matches_where_eq(&def.where_eq, record)
}

/// Projects `old_record` for `op = "delete"` events so unprojected sensitive
/// columns are never leaked under `REPLICA IDENTITY FULL`, while primary-key
/// columns remain intact for client cache eviction.
fn project_delete_record(def: &ShapeDefinition, mutation: &WalTableMutation) -> Value {
    supacloud_realtime_core::shape::project_delete_record(
        &def.columns,
        &mutation.pk_columns,
        &mutation.old_record,
        &mutation.new_record,
    )
}

impl ShapeStreamHub {
    /// Wires a callback invoked whenever a tenant registers a shape or attaches
    /// an active Shape WebSocket subscriber, waking an `IdleStandby` CDC poller.
    pub fn set_tenant_wake_hook(&self, hook: TenantWakeHook) {
        *self.tenant_wake_hook.write() = Some(hook);
    }

    pub(crate) fn notify_tenant_wake(&self, tenant_id: &str) {
        let hook = self.tenant_wake_hook.read().clone();
        if let Some(cb) = hook {
            cb(tenant_id);
        }
    }

    pub(crate) fn increment_tenant_subscribers(&self, tenant_id: &str) {
        let counter = self
            .tenant_subscribers
            .entry(tenant_id.to_owned())
            .or_insert_with(|| AtomicUsize::new(0));
        counter.fetch_add(1, Ordering::AcqRel);
    }

    pub(crate) fn decrement_tenant_subscribers(&self, tenant_id: &str) {
        if let Some(counter) = self.tenant_subscribers.get(tenant_id) {
            let mut cur = counter.load(Ordering::Acquire);
            while cur > 0 {
                match counter.compare_exchange_weak(
                    cur,
                    cur - 1,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => break,
                    Err(actual) => cur = actual,
                }
            }
        }
    }

    /// O(1) active `/realtime/v1/shapes/{tenant}/{shape}` WebSocket subscriber count.
    pub fn tenant_active_subscriber_count(&self, tenant_id: &str) -> usize {
        self.tenant_subscribers
            .get(tenant_id)
            .map(|c| c.load(Ordering::Acquire))
            .unwrap_or(0)
    }

    /// Total CDC WAL mutations delivered across all local-first shapes.
    pub fn cdc_events_total(&self) -> u64 {
        self.cdc_events_total.load(Ordering::Relaxed)
    }

    /// Fast O(1) check whether `tenant_id` currently has any indexed shapes in memory.
    pub fn has_in_memory_tenant_shapes(&self, tenant_id: &str) -> bool {
        self.table_index
            .get(tenant_id)
            .is_some_and(|by_table| !by_table.is_empty())
    }

    /// Returns `"schema.table"` pairs currently indexed in memory for `tenant_id`,
    /// passed as `$5::text[]` to `DUAL_LIST_CHANGES_SQL` so newly registered or
    /// pure in-memory shapes match even before or without a disk catalog lookup.
    pub fn tenant_indexed_tables(&self, tenant_id: &str) -> Vec<String> {
        let Some(by_table) = self.table_index.get(tenant_id) else {
            return Vec::new();
        };
        by_table
            .iter()
            .filter(|entry| !entry.value().is_empty())
            .map(|entry| format!("{}.{}", entry.key().0, entry.key().1))
            .collect()
    }

    pub(crate) fn index_shape_table(
        &self,
        tenant_id: &str,
        schema: &str,
        table: &str,
        shape_key: &str,
    ) {
        let skey = canonical_shape_key(shape_key);
        let by_table = self.table_index.entry(tenant_id.to_owned()).or_default();
        let mut keys = by_table
            .entry((schema.to_owned(), table.to_owned()))
            .or_default();
        keys.insert(skey);
    }

    pub(crate) fn unindex_shape_table_entry(
        &self,
        tenant_id: &str,
        schema: &str,
        table: &str,
        shape_key: &str,
    ) {
        let skey = canonical_shape_key(shape_key);
        if let Some(by_table) = self.table_index.get(tenant_id) {
            let table_pair = (schema.to_owned(), table.to_owned());
            let mut remove_pair = false;
            if let Some(mut set) = by_table.get_mut(&table_pair) {
                set.remove(&skey);
                remove_pair = set.is_empty();
            }
            if remove_pair {
                by_table.remove(&table_pair);
            }
        }
    }

    pub(crate) fn unindex_shape_key(&self, tenant_id: &str, shape_key: &str) {
        let skey = canonical_shape_key(shape_key);
        if let Some(by_table) = self.table_index.get(tenant_id) {
            let mut empty_pairs = Vec::new();
            for mut entry in by_table.iter_mut() {
                entry.value_mut().remove(&skey);
                if entry.value().is_empty() {
                    empty_pairs.push(entry.key().clone());
                }
            }
            for pair in empty_pairs {
                by_table.remove(&pair);
            }
        }
    }

    pub(crate) fn clear_tenant_shape_index(&self, tenant_id: &str) {
        self.table_index.remove(tenant_id);
        self.catalog_loaded.remove(tenant_id);
        self.tenant_subscribers.remove(tenant_id);
    }

    async fn ensure_tenant_catalog_indexed(&self, tenant_id: &str) {
        if self
            .catalog_loaded
            .get(tenant_id)
            .is_some_and(|loaded| *loaded.value())
        {
            return;
        }
        let Some(store) = self.store() else {
            self.catalog_loaded.insert(tenant_id.to_owned(), true);
            return;
        };
        match store.list_stream_summaries(tenant_id).await {
            Ok(records) => {
                for rec in records {
                    self.index_shape_table(
                        tenant_id,
                        &rec.definition.schema,
                        &rec.definition.table,
                        &rec.definition.shape_key,
                    );
                }
                self.catalog_loaded.insert(tenant_id.to_owned(), true);
            }
            Err(err) => {
                tracing::debug!(
                    tenant = %tenant_id,
                    error = %err,
                    "Could not warm shape table index from realtime.shape_streams"
                );
            }
        }
    }

    fn candidate_shapes_for_table(
        &self,
        tenant_id: &str,
        schema: &str,
        table: &str,
    ) -> Vec<String> {
        let Some(by_table) = self.table_index.get(tenant_id) else {
            return Vec::new();
        };
        let Some(keys) = by_table.get(&(schema.to_owned(), table.to_owned())) else {
            return Vec::new();
        };
        let mut list: Vec<String> = keys.iter().cloned().collect();
        list.sort();
        list
    }

    /// Flushes all dirty in-memory shape streams belonging to `tenant_id`.
    pub async fn flush_tenant(&self, tenant_id: &str) {
        let entries: Vec<(String, Arc<ShapeSlot>)> = self
            .shapes
            .iter()
            .filter(|e| e.key().0 == tenant_id)
            .map(|e| (e.key().1.clone(), e.value().clone()))
            .collect();
        for (skey, slot) in entries {
            if let Err(err) = self.flush_slot(tenant_id, &skey, &slot).await {
                tracing::warn!(
                    tenant = %tenant_id,
                    shape = %skey,
                    error = %err,
                    "Failed to flush tenant shape stream before standby"
                );
            }
        }
    }

    /// Routes one structured `WalTableMutation` (from `pgoutput` streaming or `wal2json`
    /// fallback parser) into every matching `ShapeDefinition` for `tenant_id`.
    ///
    /// Returns the number of shapes that accepted and emitted a `ShapeChangeEvent`.
    pub async fn ingest_mutation(
        self: &Arc<Self>,
        tenant_id: &str,
        mutation: &WalTableMutation,
    ) -> Result<usize, String> {
        self.ensure_tenant_catalog_indexed(tenant_id).await;
        let shape_keys =
            self.candidate_shapes_for_table(tenant_id, &mutation.schema, &mutation.table);
        if shape_keys.is_empty() {
            return Ok(0);
        }

        let mut delivered_shapes = 0usize;
        for shape_key in shape_keys {
            let slot = self.ensure_hydrated(tenant_id, &shape_key).await;
            let emitted = apply_wal_mutation_to_slot(&slot, mutation);
            if emitted {
                delivered_shapes += 1;
                self.cdc_events_total.fetch_add(1, Ordering::Relaxed);
                metrics::counter!("supacloud_realtime_shape_cdc_events_total").increment(1);
                self.mark_dirty_and_schedule(tenant_id, &shape_key, &slot);
            } else if slot.active_subscribers.load(Ordering::Acquire) == 0 {
                self.schedule_idle_eviction(tenant_id, &shape_key, &slot);
            }
        }

        Ok(delivered_shapes)
    }

    /// Routes one raw `wal2json` v2 JSON payload into every matching `ShapeDefinition`.
    pub async fn ingest_wal_change(
        self: &Arc<Self>,
        tenant_id: &str,
        raw_wal: &Value,
    ) -> Result<usize, String> {
        let Some(mutation) = parse_wal2json_v2_mutation(raw_wal) else {
            return Ok(0);
        };
        self.ingest_mutation(tenant_id, &mutation).await
    }

    /// Invalidates the cached tenant shape table catalog when a remote peer registers
    /// or deletes a shape stream.
    pub(crate) fn invalidate_tenant_catalog_cache(&self, tenant_id: &str) {
        self.catalog_loaded.remove(tenant_id);
    }

    /// Applies a structured WAL mutation relayed over `PeerMeshNode` from the single-leader
    /// replication slot holder without double-flushing to PostgreSQL.
    pub(crate) async fn ingest_remote_mutation(
        self: &Arc<Self>,
        tenant_id: &str,
        mutation: &WalTableMutation,
    ) -> Result<usize, String> {
        self.ensure_tenant_catalog_indexed(tenant_id).await;
        let mut shape_keys =
            self.candidate_shapes_for_table(tenant_id, &mutation.schema, &mutation.table);
        if shape_keys.is_empty() && self.tenant_active_subscriber_count(tenant_id) > 0 {
            self.catalog_loaded.remove(tenant_id);
            self.ensure_tenant_catalog_indexed(tenant_id).await;
            shape_keys =
                self.candidate_shapes_for_table(tenant_id, &mutation.schema, &mutation.table);
        }
        if shape_keys.is_empty() {
            return Ok(0);
        }

        let mut delivered_shapes = 0usize;
        for shape_key in shape_keys {
            let key = (tenant_id.to_owned(), canonical_shape_key(&shape_key));
            if !self.shapes.contains_key(&key) {
                continue;
            }
            let slot = self.ensure_hydrated(tenant_id, &shape_key).await;
            if apply_wal_mutation_to_slot(&slot, mutation) {
                {
                    let mut state = slot.inner.write();
                    if state.next_offset > state.persisted_offset {
                        state.persisted_offset = state.next_offset;
                    }
                }
                slot.touch();
                delivered_shapes += 1;
                self.cdc_events_total.fetch_add(1, Ordering::Relaxed);
                metrics::counter!("supacloud_realtime_shape_cdc_events_total").increment(1);
            }
            if slot.active_subscribers.load(Ordering::Acquire) == 0 {
                self.schedule_idle_eviction(tenant_id, &shape_key, &slot);
            }
        }
        Ok(delivered_shapes)
    }

    /// Applies a raw `wal2json` v2 WAL payload relayed over `PeerMeshNode`.
    pub(crate) async fn ingest_remote_wal_change(
        self: &Arc<Self>,
        tenant_id: &str,
        raw_wal: &Value,
    ) -> Result<usize, String> {
        let Some(mutation) = parse_wal2json_v2_mutation(raw_wal) else {
            return Ok(0);
        };
        self.ingest_remote_mutation(tenant_id, &mutation).await
    }
}

fn apply_wal_mutation_to_slot(slot: &Arc<ShapeSlot>, mutation: &WalTableMutation) -> bool {
    let mut state = slot.inner.write();
    if !state.has_data && !state.definition_explicit {
        return false;
    }
    if state.definition.schema != mutation.schema || state.definition.table != mutation.table {
        return false;
    }

    let maybe_op_and_record: Option<(&'static str, Value)> = match mutation.kind {
        WalMutationKind::Insert => {
            let Some(projected) = state.definition.matches_and_project(&mutation.new_record) else {
                return false;
            };
            state.known_keys.insert(mutation.key.clone());
            Some(("insert", projected))
        }
        WalMutationKind::Update => {
            if let Some(projected) = state.definition.matches_and_project(&mutation.new_record) {
                state.known_keys.insert(mutation.key.clone());
                Some(("update", projected))
            } else {
                let was_member = state.known_keys.remove(&mutation.key)
                    || (!state.definition.where_eq.is_empty()
                        && record_contains_all_filter_columns(
                            &state.definition,
                            &mutation.old_record,
                        )
                        && record_matches_where_eq(&state.definition, &mutation.old_record));
                if was_member {
                    let del_record = project_delete_record(&state.definition, mutation);
                    Some(("delete", del_record))
                } else {
                    None
                }
            }
        }
        WalMutationKind::Delete => {
            let should_emit = if state.definition.where_eq.is_empty() {
                state.known_keys.remove(&mutation.key);
                true
            } else if record_contains_all_filter_columns(&state.definition, &mutation.old_record) {
                let matched = record_matches_where_eq(&state.definition, &mutation.old_record);
                state.known_keys.remove(&mutation.key);
                matched
            } else {
                state.known_keys.remove(&mutation.key)
            };
            if should_emit {
                let del_record = project_delete_record(&state.definition, mutation);
                Some(("delete", del_record))
            } else {
                None
            }
        }
    };

    let Some((op, record)) = maybe_op_and_record else {
        return false;
    };

    state.has_data = true;
    state.next_offset += 1;
    let assigned_offset = state.next_offset;
    if let Some(lsn) = mutation.lsn_u64 {
        state.offset_lsns.insert(assigned_offset, lsn);
    }
    let event = ShapeChangeEvent {
        offset: assigned_offset,
        op: op.to_owned(),
        key: mutation.key.clone(),
        record,
        ts_ms: mutation.ts_ms,
    };
    state.buffer.push_back(event.clone());
    while state.buffer.len() > state.definition.max_buffer {
        if let Some(evicted) = state.buffer.pop_front() {
            state.offset_lsns.remove(&evicted.offset);
        }
    }
    let _ = slot.tx.send(event);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shape_store::MemoryShapeStreamStore;
    use crate::shape_stream::ShapePersistenceConfig;
    use serde_json::json;
    use std::collections::HashMap;
    use std::time::Duration;

    #[test]
    fn parses_wal2json_v2_composite_pk_jsonb_and_timestamps() {
        let wal = json!({
            "action": "I",
            "timestamp": "2026-12-19 14:30:00.250000+00",
            "schema": "public",
            "table": "order_items",
            "columns": [
                {"name": "org_id", "type": "text", "typeoid": 25, "value": "org-7"},
                {"name": "line_no", "type": "integer", "typeoid": 23, "value": 3},
                {"name": "meta", "type": "jsonb", "typeoid": 3802, "value": "{\"sku\":\"A1\",\"qty\":2}"},
                {"name": "secret", "type": "text", "typeoid": 25, "value": "hidden"}
            ],
            "pk": [
                {"name": "org_id", "type": "text"},
                {"name": "line_no", "type": "integer"}
            ]
        });

        let parsed = parse_wal2json_v2_mutation(&wal).expect("insert should parse");
        assert_eq!(parsed.kind, WalMutationKind::Insert);
        assert_eq!(parsed.schema, "public");
        assert_eq!(parsed.table, "order_items");
        assert_eq!(parsed.key, "org-7:3");
        assert_eq!(parsed.new_record["meta"], json!({"sku": "A1", "qty": 2}));
        assert_eq!(parsed.ts_ms, 1_797_690_600_250);
    }

    #[tokio::test]
    async fn wal_bridge_handles_insert_update_out_of_filter_eviction_and_delete_isolation() {
        let store = MemoryShapeStreamStore::new();
        let fast_cfg = ShapePersistenceConfig {
            debounce: Duration::from_millis(10),
            idle_evict_after: Duration::from_millis(45),
            ..ShapePersistenceConfig::default()
        };
        let hub = ShapeStreamHub::with_store(store.clone(), fast_cfg);

        let mut where_org1 = HashMap::new();
        where_org1.insert("org_id".into(), json!("org-1"));
        hub.register_shape_persisted(ShapeDefinition {
            tenant_id: "t1".into(),
            shape_key: "org1-tasks".into(),
            schema: "public".into(),
            table: "tasks".into(),
            where_eq: where_org1,
            columns: vec!["id".into(), "title".into(), "org_id".into()],
            max_buffer: 100,
        })
        .await;

        let mut where_org2 = HashMap::new();
        where_org2.insert("org_id".into(), json!("org-2"));
        hub.register_shape_persisted(ShapeDefinition {
            tenant_id: "t1".into(),
            shape_key: "org2-tasks".into(),
            schema: "public".into(),
            table: "tasks".into(),
            where_eq: where_org2,
            columns: vec!["id".into(), "title".into()],
            max_buffer: 100,
        })
        .await;

        let (_off1, _back1, _gap1, mut rx1, lease1) =
            hub.subscribe_persisted("t1", "org1-tasks", 0).await;
        assert_eq!(hub.tenant_active_subscriber_count("t1"), 1);

        // 1. INSERT row 101 for org-1 -> matches org1-tasks only, strips `secret`
        let delivered = hub
            .ingest_wal_change(
                "t1",
                &json!({
                    "action": "I",
                    "timestamp": "2026-12-19 10:00:00.000+00",
                    "schema": "public",
                    "table": "tasks",
                    "columns": [
                        {"name": "id", "type": "integer", "value": 101},
                        {"name": "title", "type": "text", "value": "Ship CDC"},
                        {"name": "org_id", "type": "text", "value": "org-1"},
                        {"name": "secret", "type": "text", "value": "top-secret"}
                    ],
                    "pk": [{"name": "id", "type": "integer"}]
                }),
            )
            .await
            .unwrap();
        assert_eq!(delivered, 1);
        let ev1 = rx1.try_recv().expect("org1 subscriber receives insert");
        assert_eq!(ev1.offset, 1);
        assert_eq!(ev1.op, "insert");
        assert_eq!(ev1.key, "101");
        assert_eq!(
            ev1.record,
            json!({"id": 101, "title": "Ship CDC", "org_id": "org-1"})
        );

        // 2. INSERT row 202 for org-2 -> matches org2-tasks only
        let delivered2 = hub
            .ingest_wal_change(
                "t1",
                &json!({
                    "action": "I",
                    "schema": "public",
                    "table": "tasks",
                    "columns": [
                        {"name": "id", "type": "integer", "value": 202},
                        {"name": "title", "type": "text", "value": "Org2 Only"},
                        {"name": "org_id", "type": "text", "value": "org-2"}
                    ],
                    "pk": [{"name": "id", "type": "integer"}]
                }),
            )
            .await
            .unwrap();
        assert_eq!(delivered2, 1);
        assert!(rx1.try_recv().is_err(), "org1 must not receive org2 insert");

        // 3. UPDATE row 101 moving it from org-1 -> org-2:
        //    - org1-tasks MUST emit a synthetic `delete` so local-first clients evict 101!
        //    - org2-tasks MUST emit an `update` upsert with the projected record!
        let delivered3 = hub
            .ingest_wal_change(
                "t1",
                &json!({
                    "action": "U",
                    "schema": "public",
                    "table": "tasks",
                    "columns": [
                        {"name": "id", "type": "integer", "value": 101},
                        {"name": "title", "type": "text", "value": "Transferred"},
                        {"name": "org_id", "type": "text", "value": "org-2"},
                        {"name": "secret", "type": "text", "value": "hidden"}
                    ],
                    "identity": [{"name": "id", "type": "integer", "value": 101}],
                    "pk": [{"name": "id", "type": "integer"}]
                }),
            )
            .await
            .unwrap();
        assert_eq!(delivered3, 2);
        let ev_evict = rx1
            .try_recv()
            .expect("org1 receives synthetic delete when row moves out of where_eq");
        assert_eq!(ev_evict.offset, 2);
        assert_eq!(ev_evict.op, "delete");
        assert_eq!(ev_evict.key, "101");

        // 4. Insert row 103 in org-1, drop WS lease -> let Scale-to-Zero evict RAM,
        //    then cold-start a brand-new ShapeStreamHub and run REPLICA IDENTITY DEFAULT
        //    DELETEs for 202 (org-2) and 103 (org-1)!
        hub.ingest_wal_change(
            "t1",
            &json!({
                "action": "I",
                "schema": "public",
                "table": "tasks",
                "columns": [
                    {"name": "id", "type": "integer", "value": 103},
                    {"name": "title", "type": "text", "value": "Survives Cold Start"},
                    {"name": "org_id", "type": "text", "value": "org-1"}
                ],
                "pk": [{"name": "id", "type": "integer"}]
            }),
        )
        .await
        .unwrap();
        drop(lease1);
        assert_eq!(hub.tenant_active_subscriber_count("t1"), 0);
        hub.flush_all().await;
        tokio::time::sleep(Duration::from_millis(90)).await;
        assert_eq!(hub.stream_count(), 0, "both shapes scaled to zero");

        // Brand-new cold-start hub attached to the same persistent store
        let cold_hub = ShapeStreamHub::with_store(store.clone(), fast_cfg);
        assert_eq!(cold_hub.stream_count(), 0);

        // REPLICA IDENTITY DEFAULT delete of row 202 (only PK `id: 202` in `identity`, no `org_id`!)
        // must ONLY deliver to `org2-tasks` and NEVER leak into `org1-tasks`!
        let del_202 = cold_hub
            .ingest_wal_change(
                "t1",
                &json!({
                    "action": "D",
                    "schema": "public",
                    "table": "tasks",
                    "identity": [{"name": "id", "type": "integer", "value": 202}],
                    "pk": [{"name": "id", "type": "integer"}]
                }),
            )
            .await
            .unwrap();
        assert_eq!(del_202, 1);

        let org1_after_202 = cold_hub.pull_persisted("t1", "org1-tasks", 0, 50).await;
        assert_eq!(
            org1_after_202.next_offset, 3,
            "org1-tasks must not receive org-2 delete under REPLICA IDENTITY DEFAULT"
        );

        // REPLICA IDENTITY DEFAULT delete of row 103 delivers strictly to `org1-tasks` (offset 4)
        let del_103 = cold_hub
            .ingest_wal_change(
                "t1",
                &json!({
                    "action": "D",
                    "schema": "public",
                    "table": "tasks",
                    "identity": [{"name": "id", "type": "integer", "value": 103}],
                    "pk": [{"name": "id", "type": "integer"}]
                }),
            )
            .await
            .unwrap();
        assert_eq!(del_103, 1);
        let org1_final = cold_hub.pull_persisted("t1", "org1-tasks", 3, 50).await;
        assert_eq!(org1_final.next_offset, 4);
        assert_eq!(org1_final.changes.len(), 1);
        assert_eq!(org1_final.changes[0].op, "delete");
        assert_eq!(org1_final.changes[0].key, "103");
    }

    #[tokio::test]
    async fn replica_identity_full_delete_strips_unprojected_sensitive_columns_while_keeping_pk() {
        let hub = ShapeStreamHub::new();
        let mut where_eq = HashMap::new();
        where_eq.insert("org_id".into(), json!("org-1"));
        hub.register_shape(ShapeDefinition {
            tenant_id: "t-full".into(),
            shape_key: "safe-accounts".into(),
            schema: "public".into(),
            table: "accounts".into(),
            where_eq,
            columns: vec!["name".into(), "org_id".into()],
            max_buffer: 32,
        });

        // Under REPLICA IDENTITY FULL, `identity` contains every column (even before any insert was buffered)
        let accepted = hub
            .ingest_wal_change(
                "t-full",
                &json!({
                    "action": "D",
                    "schema": "public",
                    "table": "accounts",
                    "identity": [
                        {"name": "id", "type": "uuid", "value": "acc-9"},
                        {"name": "name", "type": "text", "value": "Primary"},
                        {"name": "org_id", "type": "text", "value": "org-1"},
                        {"name": "api_secret", "type": "text", "value": "sk_live_dont_leak"}
                    ],
                    "pk": [{"name": "id", "type": "uuid"}]
                }),
            )
            .await
            .unwrap();
        assert_eq!(accepted, 1);
        let (_off, changes, _) = hub.pull("t-full", "safe-accounts", 0, 10);
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].op, "delete");
        assert_eq!(changes[0].key, "acc-9");
        assert_eq!(
            changes[0].record,
            json!({"id": "acc-9", "name": "Primary", "org_id": "org-1"})
        );
        assert!(changes[0].record.get("api_secret").is_none());
    }
}
