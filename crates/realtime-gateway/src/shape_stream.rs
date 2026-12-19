use crate::server::AppState;
use crate::shape_cdc::TenantWakeHook;
use crate::shape_retention::ShapeRetentionConfig;
use crate::shape_snapshot::{
    clamp_max_snapshot_rows, PostgresShapeSnapshotProvider, ShapeSnapshotPayload,
    ShapeSnapshotProvider, SnapshotPreference, SnapshotRlsContext, DEFAULT_MAX_SNAPSHOT_ROWS,
};
use crate::shape_snapshot_handlers::{
    pull_shape_aligned, resolve_optional_subscriber_rls, serve_shape_websocket_aligned,
    PullAlignedOptions, ShapeWsAlignedParams,
};
use crate::shape_store::{
    canonical_shape_key, PersistedShapeStream, PostgresShapeStreamStore, ShapeStreamStore,
};
use crate::tenant::TenantRegistry;
use axum::{
    extract::{ws::WebSocketUpgrade, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use dashmap::DashMap;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, Mutex};
use tracing::{debug, warn};

const DEFAULT_MAX_BUFFER: usize = 1024;
const MAX_ALLOWED_BUFFER: usize = 10_000;
const BROADCAST_CAPACITY: usize = 512;

pub(crate) fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn clamp_max_buffer(raw: usize) -> usize {
    if raw == 0 {
        DEFAULT_MAX_BUFFER
    } else {
        raw.min(MAX_ALLOWED_BUFFER)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ShapePersistenceConfig {
    /// Coalesce rapid row ingests on the same shape before flushing deltas to PostgreSQL.
    pub debounce: Duration,
    /// Scale-to-Zero idle grace period after active WebSocket subscribers drop to `0`
    /// before flushing dirty deltas and evicting the `ShapeSlot` ring buffer from RAM.
    pub idle_evict_after: Duration,
    /// Maximum rows returned by an initial / `must_refetch` table snapshot query.
    pub max_snapshot_rows: usize,
}

impl Default for ShapePersistenceConfig {
    fn default() -> Self {
        Self {
            debounce: Duration::from_millis(25),
            idle_evict_after: Duration::from_secs(30),
            max_snapshot_rows: DEFAULT_MAX_SNAPSHOT_ROWS,
        }
    }
}

impl ShapePersistenceConfig {
    pub fn from_env() -> Self {
        let mut cfg = Self::default();
        if let Ok(raw) = std::env::var("REALTIME_SHAPE_DEBOUNCE_MS") {
            if let Ok(ms) = raw.trim().parse::<u64>() {
                cfg.debounce = Duration::from_millis(ms);
            }
        }
        if let Ok(raw) = std::env::var("REALTIME_SHAPE_IDLE_EVICT_MS") {
            if let Ok(ms) = raw.trim().parse::<u64>() {
                if ms > 0 {
                    cfg.idle_evict_after = Duration::from_millis(ms);
                }
            }
        } else if let Ok(raw) = std::env::var("REALTIME_SHAPE_IDLE_EVICT_SECS") {
            if let Ok(secs) = raw.trim().parse::<u64>() {
                if secs > 0 {
                    cfg.idle_evict_after = Duration::from_secs(secs);
                }
            }
        }
        if let Ok(raw) = std::env::var("REALTIME_SHAPE_MAX_SNAPSHOT_ROWS") {
            if let Ok(rows) = raw.trim().parse::<usize>() {
                cfg.max_snapshot_rows = clamp_max_snapshot_rows(rows);
            }
        }
        cfg
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShapeDefinition {
    pub tenant_id: String,
    pub shape_key: String,
    pub schema: String,
    pub table: String,
    #[serde(default)]
    pub where_eq: HashMap<String, Value>,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default = "default_max_buffer")]
    pub max_buffer: usize,
}

fn default_max_buffer() -> usize {
    DEFAULT_MAX_BUFFER
}

impl ShapeDefinition {
    fn implicit_default(tenant_id: &str, shape_key: &str) -> Self {
        Self {
            tenant_id: tenant_id.to_owned(),
            shape_key: shape_key.to_owned(),
            schema: "public".into(),
            table: shape_key.to_owned(),
            where_eq: HashMap::new(),
            columns: Vec::new(),
            max_buffer: DEFAULT_MAX_BUFFER,
        }
    }

    pub fn matches_and_project(&self, record: &Value) -> Option<Value> {
        if !self.where_eq.is_empty() {
            let obj = record.as_object()?;
            for (k, expected) in &self.where_eq {
                if obj.get(k) != Some(expected) {
                    return None;
                }
            }
        }
        if self.columns.is_empty() {
            return Some(record.clone());
        }
        let Some(obj) = record.as_object() else {
            return Some(record.clone());
        };
        let mut projected = Map::new();
        for col in &self.columns {
            if let Some(val) = obj.get(col) {
                projected.insert(col.clone(), val.clone());
            }
        }
        Some(Value::Object(projected))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShapeChangeEvent {
    pub offset: u64,
    pub op: String,
    pub key: String,
    pub record: Value,
    pub ts_ms: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ShapeIngestRow {
    pub op: String,
    pub key: String,
    #[serde(default)]
    pub record: Value,
    pub ts_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ShapePullResponse {
    pub shape_key: String,
    pub next_offset: u64,
    pub min_retained_offset: u64,
    pub must_refetch: bool,
    pub up_to_date: bool,
    pub changes: Vec<ShapeChangeEvent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<ShapeSnapshotPayload>,
}

#[derive(Debug)]
pub(crate) struct ShapeSlotState {
    pub(crate) definition: ShapeDefinition,
    pub(crate) definition_explicit: bool,
    pub(crate) has_data: bool,
    pub(crate) next_offset: u64,
    pub(crate) persisted_offset: u64,
    pub(crate) buffer: VecDeque<ShapeChangeEvent>,
    pub(crate) known_keys: HashSet<String>,
    pub(crate) offset_lsns: BTreeMap<u64, u64>,
}

impl ShapeSlotState {
    fn new(definition: ShapeDefinition, explicit: bool) -> Self {
        Self {
            definition,
            definition_explicit: explicit,
            has_data: explicit,
            next_offset: 0,
            persisted_offset: 0,
            buffer: VecDeque::new(),
            known_keys: HashSet::new(),
            offset_lsns: BTreeMap::new(),
        }
    }

    pub(crate) fn apply_key_membership(known_keys: &mut HashSet<String>, op: &str, key: &str) {
        if op.eq_ignore_ascii_case("delete") {
            known_keys.remove(key);
        } else if !key.is_empty() {
            known_keys.insert(key.to_owned());
        }
    }

    fn merge_persisted(&mut self, disk: PersistedShapeStream) {
        if !self.definition_explicit {
            self.definition = disk.definition;
            self.definition.max_buffer = clamp_max_buffer(self.definition.max_buffer);
            self.definition_explicit = true;
        }
        self.has_data = true;

        if self.buffer.is_empty() && self.next_offset == 0 {
            self.next_offset = disk.next_offset;
            self.persisted_offset = disk.next_offset;
            for ev in &disk.events {
                Self::apply_key_membership(&mut self.known_keys, &ev.op, &ev.key);
            }
            self.buffer = VecDeque::from(disk.events);
            while self.buffer.len() > self.definition.max_buffer {
                self.buffer.pop_front();
            }
            return;
        }

        // If cold in-memory events arrived before disk hydration completed, rebase
        // unpersisted local events onto `disk.next_offset + 1..` so monotonic
        // offsets never collide or regress!
        let local_pending: Vec<ShapeChangeEvent> = self
            .buffer
            .drain(..)
            .filter(|e| e.offset > self.persisted_offset)
            .collect();
        let mut merged_buf = VecDeque::from(disk.events);
        let mut seen_offsets: HashSet<u64> = merged_buf.iter().map(|e| e.offset).collect();
        let mut cursor = disk.next_offset;

        for mut local in local_pending {
            if !local.op.eq_ignore_ascii_case("delete") {
                let Some(projected) = self.definition.matches_and_project(&local.record) else {
                    continue;
                };
                local.record = projected;
            }
            if local.offset <= disk.next_offset || seen_offsets.contains(&local.offset) {
                cursor += 1;
                local.offset = cursor;
            } else {
                cursor = cursor.max(local.offset);
            }
            seen_offsets.insert(local.offset);
            merged_buf.push_back(local);
        }

        self.known_keys.clear();
        for ev in &merged_buf {
            Self::apply_key_membership(&mut self.known_keys, &ev.op, &ev.key);
        }
        self.next_offset = cursor.max(self.next_offset);
        self.persisted_offset = disk.next_offset;
        self.buffer = merged_buf;
        while self.buffer.len() > self.definition.max_buffer {
            self.buffer.pop_front();
        }
    }

    fn summary_json(&self) -> Value {
        json!({
            "shape_key": self.definition.shape_key,
            "schema": self.definition.schema,
            "table": self.definition.table,
            "where_eq": self.definition.where_eq,
            "columns": self.definition.columns,
            "max_buffer": self.definition.max_buffer,
            "next_offset": self.next_offset,
            "buffered": self.buffer.len(),
        })
    }

    fn pull_window(&self, since_offset: u64, limit: usize) -> ShapePullResponse {
        let bounded = limit.clamp(1, 2000);
        let min_retained_offset = self
            .buffer
            .front()
            .map(|e| e.offset)
            .unwrap_or(self.next_offset);
        let must_refetch = match self.buffer.front() {
            Some(first) => since_offset > 0 && since_offset.saturating_add(1) < first.offset,
            None => since_offset > 0 && since_offset < self.next_offset,
        };
        let changes: Vec<ShapeChangeEvent> = self
            .buffer
            .iter()
            .filter(|ev| ev.offset > since_offset)
            .take(bounded)
            .cloned()
            .collect();
        let last_offset = changes.last().map(|c| c.offset).unwrap_or(since_offset);
        let up_to_date = last_offset >= self.next_offset;
        ShapePullResponse {
            shape_key: self.definition.shape_key.clone(),
            next_offset: self.next_offset,
            min_retained_offset,
            must_refetch,
            up_to_date,
            changes,
            snapshot: None,
        }
    }
}

#[derive(Debug)]
pub(crate) struct ShapeSlot {
    pub(crate) inner: RwLock<ShapeSlotState>,
    pub(crate) tx: broadcast::Sender<ShapeChangeEvent>,
    pub(crate) active_subscribers: AtomicUsize,
    dirty_version: AtomicU64,
    persisted_version: AtomicU64,
    hydrated: AtomicBool,
    hydrate_lock: Mutex<()>,
    flush_lock: Mutex<()>,
    flush_scheduled: AtomicBool,
    evict_scheduled: AtomicBool,
    last_activity_ms: AtomicU64,
    birth_epoch: u64,
    deleted: AtomicBool,
}

impl ShapeSlot {
    fn new(definition: ShapeDefinition, explicit: bool, birth_epoch: u64) -> Arc<Self> {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Arc::new(Self {
            inner: RwLock::new(ShapeSlotState::new(definition, explicit)),
            tx,
            active_subscribers: AtomicUsize::new(0),
            dirty_version: AtomicU64::new(0),
            persisted_version: AtomicU64::new(0),
            hydrated: AtomicBool::new(false),
            hydrate_lock: Mutex::new(()),
            flush_lock: Mutex::new(()),
            flush_scheduled: AtomicBool::new(false),
            evict_scheduled: AtomicBool::new(false),
            last_activity_ms: AtomicU64::new(now_epoch_ms()),
            birth_epoch,
            deleted: AtomicBool::new(false),
        })
    }

    fn touch(&self) {
        self.last_activity_ms
            .store(now_epoch_ms(), Ordering::Release);
    }
}

/// RAII subscriber lease keeping a `ShapeSlot` warm in RAM while a WebSocket
/// consumer (`/realtime/v1/shapes/{tenant}/{shape}`) is connected, and scheduling
/// Scale-to-Zero eviction once the last subscriber disconnects.
pub struct ShapeSubscriberLease {
    hub: Arc<ShapeStreamHub>,
    tenant_id: String,
    shape_key: String,
    slot: Arc<ShapeSlot>,
}

impl Drop for ShapeSubscriberLease {
    fn drop(&mut self) {
        self.slot.touch();
        self.hub.decrement_tenant_subscribers(&self.tenant_id);
        let prev = self.slot.active_subscribers.fetch_sub(1, Ordering::AcqRel);
        if prev <= 1 {
            self.hub
                .schedule_idle_eviction(&self.tenant_id, &self.shape_key, &self.slot);
        }
    }
}

pub struct ShapeStreamHub {
    pub(crate) shapes: DashMap<(String, String), Arc<ShapeSlot>>,
    store: Option<Arc<dyn ShapeStreamStore>>,
    config: ShapePersistenceConfig,
    retention: ShapeRetentionConfig,
    deleted_epochs: DashMap<(String, String), u64>,
    sweep_lock: Mutex<()>,
    swept_streams_total: AtomicU64,
    pub(crate) table_index: DashMap<String, DashMap<(String, String), HashSet<String>>>,
    pub(crate) catalog_loaded: DashMap<String, bool>,
    pub(crate) tenant_subscribers: DashMap<String, AtomicUsize>,
    pub(crate) tenant_wake_hook: RwLock<Option<TenantWakeHook>>,
    pub(crate) cdc_events_total: AtomicU64,
    pub(crate) snapshot_provider: RwLock<Option<Arc<dyn ShapeSnapshotProvider>>>,
    pub(crate) snapshots_total: AtomicU64,
}

impl std::fmt::Debug for ShapeStreamHub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShapeStreamHub")
            .field("stream_count", &self.shapes.len())
            .field("has_store", &self.store.is_some())
            .field("has_snapshot_provider", &self.has_snapshot_provider())
            .field("config", &self.config)
            .field("retention", &self.retention)
            .field(
                "swept_streams_total",
                &self.swept_streams_total.load(Ordering::Relaxed),
            )
            .field(
                "cdc_events_total",
                &self.cdc_events_total.load(Ordering::Relaxed),
            )
            .field(
                "snapshots_total",
                &self.snapshots_total.load(Ordering::Relaxed),
            )
            .finish()
    }
}

impl Default for ShapeStreamHub {
    fn default() -> Self {
        Self {
            shapes: DashMap::new(),
            store: None,
            config: ShapePersistenceConfig::default(),
            retention: ShapeRetentionConfig::default(),
            deleted_epochs: DashMap::new(),
            sweep_lock: Mutex::new(()),
            swept_streams_total: AtomicU64::new(0),
            table_index: DashMap::new(),
            catalog_loaded: DashMap::new(),
            tenant_subscribers: DashMap::new(),
            tenant_wake_hook: RwLock::new(None),
            cdc_events_total: AtomicU64::new(0),
            snapshot_provider: RwLock::new(None),
            snapshots_total: AtomicU64::new(0),
        }
    }
}

impl ShapeStreamHub {
    /// Pure in-memory hub (used by unit fixtures without a tenant database).
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Production constructor backed by each tenant's PostgreSQL
    /// `realtime.shape_streams` + `realtime.shape_stream_events` tables,
    /// Scale-to-Zero idle RAM eviction, and environment-configured retention.
    pub fn with_tenant_registry(registry: Arc<TenantRegistry>) -> Arc<Self> {
        Self::with_tenant_registry_and_config(
            registry,
            ShapePersistenceConfig::from_env(),
            ShapeRetentionConfig::from_env(),
        )
    }

    pub fn with_tenant_registry_and_config(
        registry: Arc<TenantRegistry>,
        config: ShapePersistenceConfig,
        retention: ShapeRetentionConfig,
    ) -> Arc<Self> {
        let hub = Self::with_store_and_retention(
            PostgresShapeStreamStore::new(registry.clone()),
            config,
            retention,
        );
        hub.set_snapshot_provider(PostgresShapeSnapshotProvider::new(registry));
        hub
    }

    pub fn with_store(
        store: Arc<dyn ShapeStreamStore>,
        config: ShapePersistenceConfig,
    ) -> Arc<Self> {
        Self::with_store_and_retention(store, config, ShapeRetentionConfig::default())
    }

    pub fn with_store_and_retention(
        store: Arc<dyn ShapeStreamStore>,
        config: ShapePersistenceConfig,
        retention: ShapeRetentionConfig,
    ) -> Arc<Self> {
        Arc::new(Self {
            shapes: DashMap::new(),
            store: Some(store),
            config,
            retention,
            deleted_epochs: DashMap::new(),
            sweep_lock: Mutex::new(()),
            swept_streams_total: AtomicU64::new(0),
            table_index: DashMap::new(),
            catalog_loaded: DashMap::new(),
            tenant_subscribers: DashMap::new(),
            tenant_wake_hook: RwLock::new(None),
            cdc_events_total: AtomicU64::new(0),
            snapshot_provider: RwLock::new(None),
            snapshots_total: AtomicU64::new(0),
        })
    }

    pub fn max_snapshot_rows(&self) -> usize {
        clamp_max_snapshot_rows(self.config.max_snapshot_rows)
    }

    pub fn stream_count(&self) -> usize {
        self.shapes.len()
    }

    pub fn active_subscriber_count(&self, tenant_id: &str, shape_key: &str) -> usize {
        let key = (tenant_id.to_owned(), canonical_shape_key(shape_key));
        self.shapes
            .get(&key)
            .map(|s| s.active_subscribers.load(Ordering::Acquire))
            .unwrap_or(0)
    }

    pub fn retention_config(&self) -> ShapeRetentionConfig {
        self.retention
    }

    pub fn swept_streams_total(&self) -> u64 {
        self.swept_streams_total.load(Ordering::Relaxed)
    }

    pub(crate) fn store(&self) -> Option<&Arc<dyn ShapeStreamStore>> {
        self.store.as_ref()
    }

    pub(crate) async fn acquire_sweep_lock(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.sweep_lock.lock().await
    }

    fn current_deleted_epoch(&self, tenant_id: &str, shape_key: &str) -> u64 {
        self.deleted_epochs
            .get(&(tenant_id.to_owned(), shape_key.to_owned()))
            .map(|e| *e.value())
            .unwrap_or(0)
    }

    fn is_slot_fenced(&self, tenant_id: &str, shape_key: &str, slot: &ShapeSlot) -> bool {
        slot.deleted.load(Ordering::Acquire)
            || self.current_deleted_epoch(tenant_id, shape_key) != slot.birth_epoch
    }

    fn get_or_create_slot(
        &self,
        tenant_id: &str,
        shape_key: &str,
        explicit_def: Option<ShapeDefinition>,
    ) -> Arc<ShapeSlot> {
        let shape_key = canonical_shape_key(shape_key);
        let key = (tenant_id.to_owned(), shape_key.clone());
        let slot = self
            .shapes
            .entry(key.clone())
            .or_insert_with(|| {
                let birth_epoch = self
                    .deleted_epochs
                    .get(&key)
                    .map(|ep| *ep.value())
                    .unwrap_or(0);
                match explicit_def {
                    Some(mut def) => {
                        def.max_buffer = clamp_max_buffer(def.max_buffer);
                        ShapeSlot::new(def, true, birth_epoch)
                    }
                    None => ShapeSlot::new(
                        ShapeDefinition::implicit_default(tenant_id, &shape_key),
                        false,
                        birth_epoch,
                    ),
                }
            })
            .value()
            .clone();
        slot.touch();
        slot
    }

    pub(crate) async fn ensure_hydrated(
        self: &Arc<Self>,
        tenant_id: &str,
        shape_key: &str,
    ) -> Arc<ShapeSlot> {
        let shape_key = canonical_shape_key(shape_key);
        let slot = self.get_or_create_slot(tenant_id, &shape_key, None);
        if self.store.is_none() || slot.hydrated.load(Ordering::Acquire) {
            slot.hydrated.store(true, Ordering::Release);
            return slot;
        }

        let guard = slot.hydrate_lock.lock().await;
        if slot.hydrated.load(Ordering::Acquire) {
            drop(guard);
            return slot;
        }

        if let Some(store) = &self.store {
            match store.load_stream(tenant_id, &shape_key).await {
                Ok(Some(persisted)) => {
                    if !self.is_slot_fenced(tenant_id, &shape_key, &slot) {
                        let was_dirty = slot.dirty_version.load(Ordering::Acquire) > 0;
                        let (schema, table) = {
                            let mut state = slot.inner.write();
                            state.merge_persisted(persisted);
                            (
                                state.definition.schema.clone(),
                                state.definition.table.clone(),
                            )
                        };
                        self.index_shape_table(tenant_id, &schema, &table, &shape_key);
                        slot.hydrated.store(true, Ordering::Release);
                        if was_dirty {
                            self.mark_dirty_and_schedule(tenant_id, &shape_key, &slot);
                        }
                    }
                }
                Ok(None) => {
                    if !self.is_slot_fenced(tenant_id, &shape_key, &slot) {
                        slot.hydrated.store(true, Ordering::Release);
                    }
                }
                Err(err) => {
                    debug!(
                        tenant = %tenant_id,
                        shape = %shape_key,
                        error = %err,
                        "Shape stream cold-start hydration skipped (tenant DB unavailable)"
                    );
                }
            }
        }
        drop(guard);
        slot
    }

    pub(crate) fn mark_dirty_and_schedule(
        self: &Arc<Self>,
        tenant_id: &str,
        shape_key: &str,
        slot: &Arc<ShapeSlot>,
    ) {
        slot.touch();
        slot.dirty_version.fetch_add(1, Ordering::AcqRel);
        if self.store.is_none() {
            return;
        }
        if slot
            .flush_scheduled
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            let hub = Arc::clone(self);
            let tid = tenant_id.to_owned();
            let skey = canonical_shape_key(shape_key);
            let slot_clone = Arc::clone(slot);
            let delay = self.config.debounce;
            tokio::spawn(async move {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                slot_clone.flush_scheduled.store(false, Ordering::Release);
                let _ = hub.flush_slot(&tid, &skey, &slot_clone).await;
                if slot_clone.active_subscribers.load(Ordering::Acquire) == 0 {
                    hub.schedule_idle_eviction(&tid, &skey, &slot_clone);
                }
            });
        }
    }

    pub(crate) fn schedule_idle_eviction(
        self: &Arc<Self>,
        tenant_id: &str,
        shape_key: &str,
        slot: &Arc<ShapeSlot>,
    ) {
        if self.store.is_none() {
            return;
        }
        if slot
            .evict_scheduled
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let hub = Arc::clone(self);
        let tid = tenant_id.to_owned();
        let skey = canonical_shape_key(shape_key);
        let slot_clone = Arc::clone(slot);
        let idle_wait = self.config.idle_evict_after;
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(idle_wait).await;
                if slot_clone.active_subscribers.load(Ordering::Acquire) > 0 {
                    slot_clone.evict_scheduled.store(false, Ordering::Release);
                    return;
                }
                let elapsed_ms = now_epoch_ms()
                    .saturating_sub(slot_clone.last_activity_ms.load(Ordering::Acquire));
                let target_ms = u64::try_from(idle_wait.as_millis()).unwrap_or(u64::MAX);
                if elapsed_ms < target_ms {
                    continue;
                }

                // Flush any remaining dirty deltas before Scale-to-Zero eviction.
                // Never evict an unpersisted dirty stream if the tenant DB failed!
                let flushed_ok = hub.flush_slot(&tid, &skey, &slot_clone).await.is_ok();
                let clean = slot_clone.persisted_version.load(Ordering::Acquire)
                    >= slot_clone.dirty_version.load(Ordering::Acquire);
                slot_clone.evict_scheduled.store(false, Ordering::Release);

                if flushed_ok
                    && clean
                    && slot_clone.active_subscribers.load(Ordering::Acquire) == 0
                    && now_epoch_ms()
                        .saturating_sub(slot_clone.last_activity_ms.load(Ordering::Acquire))
                        >= target_ms
                {
                    let removed =
                        hub.shapes
                            .remove_if(&(tid.clone(), skey.clone()), |_, current| {
                                Arc::ptr_eq(current, &slot_clone)
                                    && current.active_subscribers.load(Ordering::Acquire) == 0
                                    && current.persisted_version.load(Ordering::Acquire)
                                        >= current.dirty_version.load(Ordering::Acquire)
                            });
                    if removed.is_some() {
                        debug!(
                            tenant = %tid,
                            shape = %skey,
                            "Evicted idle shape stream from memory for Scale-to-Zero"
                        );
                    }
                }
                return;
            }
        });
    }

    pub(crate) async fn flush_slot(
        &self,
        tenant_id: &str,
        shape_key: &str,
        slot: &Arc<ShapeSlot>,
    ) -> Result<(), String> {
        let Some(store) = &self.store else {
            return Ok(());
        };
        let _guard = slot.flush_lock.lock().await;
        loop {
            let target_version = slot.dirty_version.load(Ordering::Acquire);
            let persisted_ver = slot.persisted_version.load(Ordering::Acquire);
            if persisted_ver >= target_version {
                return Ok(());
            }
            if self.is_slot_fenced(tenant_id, shape_key, slot) {
                return Ok(());
            }

            if !slot.hydrated.load(Ordering::Acquire) {
                if let Some(record) = store.load_stream(tenant_id, shape_key).await? {
                    if self.is_slot_fenced(tenant_id, shape_key, slot) {
                        return Ok(());
                    }
                    slot.inner.write().merge_persisted(record);
                }
                slot.hydrated.store(true, Ordering::Release);
            }

            if self.is_slot_fenced(tenant_id, shape_key, slot) {
                return Ok(());
            }

            let (has_data, definition, next_offset, new_events, min_keep_offset) = {
                let state = slot.inner.read();
                let delta: Vec<ShapeChangeEvent> = state
                    .buffer
                    .iter()
                    .filter(|e| e.offset > state.persisted_offset)
                    .cloned()
                    .collect();
                let min_keep = state
                    .buffer
                    .front()
                    .map(|e| e.offset)
                    .unwrap_or_else(|| state.next_offset.saturating_add(1));
                (
                    state.has_data,
                    state.definition.clone(),
                    state.next_offset,
                    delta,
                    min_keep,
                )
            };

            if !has_data {
                slot.persisted_version
                    .store(target_version, Ordering::Release);
                return Ok(());
            }

            store
                .flush_stream(
                    tenant_id,
                    &definition,
                    next_offset,
                    &new_events,
                    min_keep_offset,
                )
                .await?;

            if self.is_slot_fenced(tenant_id, shape_key, slot) {
                return Ok(());
            }

            {
                let mut state = slot.inner.write();
                if next_offset > state.persisted_offset {
                    state.persisted_offset = next_offset;
                }
            }
            let prev = slot.persisted_version.load(Ordering::Acquire);
            if target_version > prev {
                slot.persisted_version
                    .store(target_version, Ordering::Release);
            }
        }
    }

    pub async fn flush_stream(&self, tenant_id: &str, shape_key: &str) -> Result<(), String> {
        let skey = canonical_shape_key(shape_key);
        let Some(slot) = self
            .shapes
            .get(&(tenant_id.to_owned(), skey.clone()))
            .map(|e| e.value().clone())
        else {
            return Ok(());
        };
        self.flush_slot(tenant_id, &skey, &slot).await
    }

    /// Drain all dirty shape streams across all tenants (called on graceful shutdown).
    pub async fn flush_all(&self) {
        let entries: Vec<(String, String, Arc<ShapeSlot>)> = self
            .shapes
            .iter()
            .map(|e| (e.key().0.clone(), e.key().1.clone(), e.value().clone()))
            .collect();
        for (tid, skey, slot) in entries {
            if let Err(err) = self.flush_slot(&tid, &skey, &slot).await {
                warn!(tenant = %tid, shape = %skey, error = %err, "Failed to flush shape stream during drain");
            }
        }
    }

    /// Flush and evict all in-memory shape streams belonging to `tenant_id` (on tenant removal).
    pub async fn evict_tenant(&self, tenant_id: &str) {
        let entries: Vec<(String, String, Arc<ShapeSlot>)> = self
            .shapes
            .iter()
            .filter(|e| e.key().0 == tenant_id)
            .map(|e| (e.key().0.clone(), e.key().1.clone(), e.value().clone()))
            .collect();
        for (tid, skey, slot) in entries {
            let _ = self.flush_slot(&tid, &skey, &slot).await;
            self.shapes.remove(&(tid, skey));
        }
        self.clear_tenant_shape_index(tenant_id);
    }

    pub(crate) fn fence_and_collect_protected_shapes(
        &self,
        tenant_id: &str,
        cutoff_ms: u64,
    ) -> Vec<String> {
        let entries: Vec<(String, Arc<ShapeSlot>)> = self
            .shapes
            .iter()
            .filter(|e| e.key().0 == tenant_id)
            .map(|e| (e.key().1.clone(), e.value().clone()))
            .collect();
        let mut protected = Vec::new();
        for (skey, slot) in entries {
            let active = slot.active_subscribers.load(Ordering::Acquire) > 0;
            let dirty = slot.persisted_version.load(Ordering::Acquire)
                < slot.dirty_version.load(Ordering::Acquire);
            let recent = slot.last_activity_ms.load(Ordering::Acquire) >= cutoff_ms;
            if active || dirty || recent {
                protected.push(skey);
            } else {
                let key = (tenant_id.to_owned(), skey);
                {
                    let mut ep = self.deleted_epochs.entry(key.clone()).or_insert(0);
                    *ep += 1;
                }
                slot.deleted.store(true, Ordering::Release);
                self.shapes.remove_if(&key, |_, current| {
                    Arc::ptr_eq(current, &slot)
                        && current.active_subscribers.load(Ordering::Acquire) == 0
                        && current.persisted_version.load(Ordering::Acquire)
                            >= current.dirty_version.load(Ordering::Acquire)
                });
            }
        }
        protected
    }

    pub(crate) fn record_and_fence_swept_shapes(&self, tenant_id: &str, swept_shapes: &[String]) {
        for raw_key in swept_shapes {
            let skey = canonical_shape_key(raw_key);
            self.unindex_shape_key(tenant_id, &skey);
            let key = (tenant_id.to_owned(), skey);
            if let Some(slot) = self.shapes.get(&key).map(|e| e.value().clone()) {
                let active = slot.active_subscribers.load(Ordering::Acquire) > 0;
                let dirty = slot.persisted_version.load(Ordering::Acquire)
                    < slot.dirty_version.load(Ordering::Acquire);
                if !active && !dirty {
                    {
                        let mut ep = self.deleted_epochs.entry(key.clone()).or_insert(0);
                        *ep += 1;
                    }
                    slot.deleted.store(true, Ordering::Release);
                    self.shapes.remove_if(&key, |_, current| {
                        Arc::ptr_eq(current, &slot)
                            && current.active_subscribers.load(Ordering::Acquire) == 0
                            && current.persisted_version.load(Ordering::Acquire)
                                >= current.dirty_version.load(Ordering::Acquire)
                    });
                }
            }
        }
        let count = u64::try_from(swept_shapes.len()).unwrap_or(0);
        self.swept_streams_total.fetch_add(count, Ordering::Relaxed);
        metrics::counter!("supacloud_realtime_shape_streams_swept_total").increment(count);
    }

    // ── Async Persistence + Scale-to-Zero Surface ───────────────────────

    pub async fn register_shape_persisted(
        self: &Arc<Self>,
        mut definition: ShapeDefinition,
    ) -> ShapeDefinition {
        definition.shape_key = canonical_shape_key(&definition.shape_key);
        definition.max_buffer = clamp_max_buffer(definition.max_buffer);
        let tenant_id = definition.tenant_id.clone();
        let shape_key = definition.shape_key.clone();

        let slot = self.ensure_hydrated(&tenant_id, &shape_key).await;
        let prev_table = {
            let mut state = slot.inner.write();
            let prev = state.definition_explicit.then(|| {
                (
                    state.definition.schema.clone(),
                    state.definition.table.clone(),
                )
            });
            state.definition = definition.clone();
            state.definition_explicit = true;
            state.has_data = true;
            while state.buffer.len() > state.definition.max_buffer {
                state.buffer.pop_front();
            }
            prev
        };
        if let Some((old_schema, old_table)) = prev_table {
            if old_schema != definition.schema || old_table != definition.table {
                self.unindex_shape_table_entry(&tenant_id, &old_schema, &old_table, &shape_key);
            }
        }
        self.index_shape_table(
            &tenant_id,
            &definition.schema,
            &definition.table,
            &shape_key,
        );

        slot.touch();
        slot.dirty_version.fetch_add(1, Ordering::AcqRel);
        if self.store.is_some() {
            if self
                .flush_slot(&tenant_id, &shape_key, &slot)
                .await
                .is_err()
            {
                self.mark_dirty_and_schedule(&tenant_id, &shape_key, &slot);
            } else if slot.active_subscribers.load(Ordering::Acquire) == 0 {
                self.schedule_idle_eviction(&tenant_id, &shape_key, &slot);
            }
        }
        self.notify_tenant_wake(&tenant_id);
        definition
    }

    pub async fn list_shapes_hydrated(&self, tenant_id: &str) -> Vec<Value> {
        let mut by_key: BTreeMap<String, Value> = BTreeMap::new();
        if let Some(store) = &self.store {
            if let Ok(records) = store.list_stream_summaries(tenant_id).await {
                for rec in records {
                    by_key.insert(
                        rec.definition.shape_key.clone(),
                        json!({
                            "shape_key": rec.definition.shape_key,
                            "schema": rec.definition.schema,
                            "table": rec.definition.table,
                            "where_eq": rec.definition.where_eq,
                            "columns": rec.definition.columns,
                            "max_buffer": rec.definition.max_buffer,
                            "next_offset": rec.next_offset,
                            "buffered": rec.buffered,
                        }),
                    );
                }
            }
        }
        for entry in self.shapes.iter().filter(|e| e.key().0 == tenant_id) {
            let state = entry.value().inner.read();
            if state.has_data || state.next_offset > 0 {
                by_key.insert(state.definition.shape_key.clone(), state.summary_json());
            }
        }
        by_key.into_values().collect()
    }

    pub async fn ingest_persisted(
        self: &Arc<Self>,
        tenant_id: &str,
        shape_key: &str,
        rows: Vec<ShapeIngestRow>,
    ) -> Result<(usize, u64, usize), String> {
        let skey = canonical_shape_key(shape_key);
        let slot = self.ensure_hydrated(tenant_id, &skey).await;
        let now_ms = i64::try_from(now_epoch_ms()).unwrap_or(0);

        let (accepted, next_offset, total_receivers, became_dirty, schema_table) = {
            let mut state = slot.inner.write();
            let mut accepted = 0usize;
            let mut total_receivers = 0usize;
            for row in rows {
                let projected = if row.op.eq_ignore_ascii_case("delete") {
                    row.record
                } else {
                    match state.definition.matches_and_project(&row.record) {
                        Some(v) => v,
                        None => continue,
                    }
                };
                state.has_data = true;
                state.next_offset += 1;
                let op_norm = row.op.to_lowercase();
                ShapeSlotState::apply_key_membership(&mut state.known_keys, &op_norm, &row.key);
                let event = ShapeChangeEvent {
                    offset: state.next_offset,
                    op: op_norm,
                    key: row.key,
                    record: projected,
                    ts_ms: row.ts_ms.unwrap_or(now_ms),
                };
                state.buffer.push_back(event.clone());
                while state.buffer.len() > state.definition.max_buffer {
                    state.buffer.pop_front();
                }
                if let Ok(cnt) = slot.tx.send(event) {
                    total_receivers = total_receivers.max(cnt);
                }
                accepted += 1;
            }
            (
                accepted,
                state.next_offset,
                total_receivers,
                accepted > 0,
                (
                    state.definition.schema.clone(),
                    state.definition.table.clone(),
                ),
            )
        };

        if became_dirty {
            self.index_shape_table(tenant_id, &schema_table.0, &schema_table.1, &skey);
            self.mark_dirty_and_schedule(tenant_id, &skey, &slot);
        } else if slot.active_subscribers.load(Ordering::Acquire) == 0 {
            self.schedule_idle_eviction(tenant_id, &skey, &slot);
        }
        Ok((accepted, next_offset, total_receivers))
    }

    pub async fn pull_persisted(
        self: &Arc<Self>,
        tenant_id: &str,
        shape_key: &str,
        since_offset: u64,
        limit: usize,
    ) -> ShapePullResponse {
        let skey = canonical_shape_key(shape_key);
        if self
            .shapes
            .contains_key(&(tenant_id.to_owned(), skey.clone()))
        {
            let slot = self.ensure_hydrated(tenant_id, &skey).await;
            let resp = slot.inner.read().pull_window(since_offset, limit);
            if slot.active_subscribers.load(Ordering::Acquire) == 0 {
                self.schedule_idle_eviction(tenant_id, &skey, &slot);
            }
            return resp;
        }

        if let Some(store) = &self.store {
            if let Ok(Some(_)) = store.load_stream(tenant_id, &skey).await {
                let slot = self.ensure_hydrated(tenant_id, &skey).await;
                let resp = slot.inner.read().pull_window(since_offset, limit);
                if slot.active_subscribers.load(Ordering::Acquire) == 0 {
                    self.schedule_idle_eviction(tenant_id, &skey, &slot);
                }
                return resp;
            }
        }

        ShapePullResponse {
            shape_key: skey,
            next_offset: 0,
            min_retained_offset: 0,
            must_refetch: false,
            up_to_date: true,
            changes: Vec::new(),
            snapshot: None,
        }
    }

    pub async fn subscribe_persisted(
        self: &Arc<Self>,
        tenant_id: &str,
        shape_key: &str,
        since_offset: u64,
    ) -> (
        u64,
        Vec<ShapeChangeEvent>,
        bool,
        broadcast::Receiver<ShapeChangeEvent>,
        ShapeSubscriberLease,
    ) {
        let skey = canonical_shape_key(shape_key);
        let slot = self.ensure_hydrated(tenant_id, &skey).await;
        slot.active_subscribers.fetch_add(1, Ordering::AcqRel);
        self.increment_tenant_subscribers(tenant_id);
        slot.touch();
        self.notify_tenant_wake(tenant_id);
        let (next_offset, backlog, must_refetch, rx) = {
            let state = slot.inner.read();
            let must_refetch = match state.buffer.front() {
                Some(first) => since_offset > 0 && since_offset.saturating_add(1) < first.offset,
                None => since_offset > 0 && since_offset < state.next_offset,
            };
            let backlog: Vec<ShapeChangeEvent> = state
                .buffer
                .iter()
                .filter(|ev| ev.offset > since_offset)
                .cloned()
                .collect();
            (
                state.next_offset,
                backlog,
                must_refetch,
                slot.tx.subscribe(),
            )
        };
        let lease = ShapeSubscriberLease {
            hub: Arc::clone(self),
            tenant_id: tenant_id.to_owned(),
            shape_key: skey,
            slot,
        };
        (next_offset, backlog, must_refetch, rx, lease)
    }

    /// Epoch-fenced deletion removing the shape stream from both RAM and
    /// `realtime.shape_streams` (+ cascading `realtime.shape_stream_events`).
    pub async fn delete_shape_persisted(
        self: &Arc<Self>,
        tenant_id: &str,
        shape_key: &str,
    ) -> Result<bool, String> {
        let skey = canonical_shape_key(shape_key);
        self.unindex_shape_key(tenant_id, &skey);
        let key = (tenant_id.to_owned(), skey.clone());
        {
            let mut ep = self.deleted_epochs.entry(key.clone()).or_insert(0);
            *ep += 1;
        }
        let removed_mem = if let Some((_, slot)) = self.shapes.remove(&key) {
            slot.deleted.store(true, Ordering::Release);
            let _guard = slot.flush_lock.lock().await;
            true
        } else {
            false
        };
        let removed_db = if let Some(store) = &self.store {
            store.delete_stream(tenant_id, &skey).await?
        } else {
            false
        };
        Ok(removed_mem || removed_db)
    }

    // ── Synchronous In-Memory Compatibility Surface ─────────────────────

    pub fn register_shape(&self, mut definition: ShapeDefinition) -> ShapeDefinition {
        definition.shape_key = canonical_shape_key(&definition.shape_key);
        definition.max_buffer = clamp_max_buffer(definition.max_buffer);
        let slot = self.get_or_create_slot(
            &definition.tenant_id,
            &definition.shape_key,
            Some(definition.clone()),
        );
        let prev_table = {
            let mut state = slot.inner.write();
            let prev = state.definition_explicit.then(|| {
                (
                    state.definition.schema.clone(),
                    state.definition.table.clone(),
                )
            });
            state.definition = definition.clone();
            state.definition_explicit = true;
            state.has_data = true;
            while state.buffer.len() > state.definition.max_buffer {
                state.buffer.pop_front();
            }
            prev
        };
        if let Some((old_schema, old_table)) = prev_table {
            if old_schema != definition.schema || old_table != definition.table {
                self.unindex_shape_table_entry(
                    &definition.tenant_id,
                    &old_schema,
                    &old_table,
                    &definition.shape_key,
                );
            }
        }
        self.index_shape_table(
            &definition.tenant_id,
            &definition.schema,
            &definition.table,
            &definition.shape_key,
        );
        self.notify_tenant_wake(&definition.tenant_id);
        definition
    }

    pub fn list_shapes(&self, tenant_id: &str) -> Vec<Value> {
        let mut out: Vec<Value> = self
            .shapes
            .iter()
            .filter(|entry| entry.key().0 == tenant_id)
            .filter_map(|entry| {
                let state = entry.value().inner.read();
                if state.has_data || state.next_offset > 0 {
                    Some(state.summary_json())
                } else {
                    None
                }
            })
            .collect();
        out.sort_by(|a, b| a["shape_key"].as_str().cmp(&b["shape_key"].as_str()));
        out
    }

    pub fn ingest(
        &self,
        tenant_id: &str,
        shape_key: &str,
        rows: Vec<ShapeIngestRow>,
    ) -> Result<(usize, u64, usize), String> {
        let skey = canonical_shape_key(shape_key);
        let slot = self.get_or_create_slot(tenant_id, &skey, None);
        let now_ms = i64::try_from(now_epoch_ms()).unwrap_or(0);

        let mut state = slot.inner.write();
        let mut accepted = 0usize;
        let mut total_receivers = 0usize;
        for row in rows {
            let projected = if row.op.eq_ignore_ascii_case("delete") {
                row.record
            } else {
                match state.definition.matches_and_project(&row.record) {
                    Some(v) => v,
                    None => continue,
                }
            };
            state.has_data = true;
            state.next_offset += 1;
            let op_norm = row.op.to_lowercase();
            ShapeSlotState::apply_key_membership(&mut state.known_keys, &op_norm, &row.key);
            let event = ShapeChangeEvent {
                offset: state.next_offset,
                op: op_norm,
                key: row.key,
                record: projected,
                ts_ms: row.ts_ms.unwrap_or(now_ms),
            };
            state.buffer.push_back(event.clone());
            while state.buffer.len() > state.definition.max_buffer {
                state.buffer.pop_front();
            }
            if let Ok(cnt) = slot.tx.send(event) {
                total_receivers = total_receivers.max(cnt);
            }
            accepted += 1;
        }
        let next_off = state.next_offset;
        let schema = state.definition.schema.clone();
        let table = state.definition.table.clone();
        drop(state);
        if accepted > 0 {
            self.index_shape_table(tenant_id, &schema, &table, &skey);
        }
        Ok((accepted, next_off, total_receivers))
    }

    pub fn pull(
        &self,
        tenant_id: &str,
        shape_key: &str,
        since_offset: u64,
        limit: usize,
    ) -> (u64, Vec<ShapeChangeEvent>, bool) {
        let skey = canonical_shape_key(shape_key);
        let Some(slot) = self.shapes.get(&(tenant_id.to_owned(), skey)) else {
            return (0, Vec::new(), true);
        };
        let resp = slot.inner.read().pull_window(since_offset, limit);
        (resp.next_offset, resp.changes, resp.up_to_date)
    }

    pub fn subscribe(
        &self,
        tenant_id: &str,
        shape_key: &str,
        since_offset: u64,
    ) -> (
        u64,
        Vec<ShapeChangeEvent>,
        broadcast::Receiver<ShapeChangeEvent>,
    ) {
        let skey = canonical_shape_key(shape_key);
        let slot = self.get_or_create_slot(tenant_id, &skey, None);
        let state = slot.inner.read();
        let backlog: Vec<ShapeChangeEvent> = state
            .buffer
            .iter()
            .filter(|ev| ev.offset > since_offset)
            .cloned()
            .collect();
        let rx = slot.tx.subscribe();
        (state.next_offset, backlog, rx)
    }
}

#[derive(Debug, Deserialize)]
pub struct RegisterShapeBody {
    pub shape_key: String,
    #[serde(default = "default_public_schema")]
    pub schema: String,
    pub table: String,
    #[serde(default)]
    pub where_eq: HashMap<String, Value>,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default = "default_max_buffer")]
    pub max_buffer: usize,
}

fn default_public_schema() -> String {
    "public".to_string()
}

#[derive(Debug, Deserialize)]
pub struct IngestShapeBody {
    pub changes: Vec<ShapeIngestRow>,
}

#[derive(Debug, Deserialize)]
pub struct PullShapeQuery {
    #[serde(default)]
    pub offset: u64,
    #[serde(default = "default_pull_limit")]
    pub limit: usize,
    pub snapshot: Option<String>,
    pub snapshot_limit: Option<usize>,
    pub snapshot_cursor: Option<String>,
    pub snapshot_id: Option<String>,
    pub subscriber_jwt: Option<String>,
}

fn default_pull_limit() -> usize {
    200
}

#[derive(Debug, Deserialize)]
pub struct ShapeWsQuery {
    pub apikey: Option<String>,
    #[serde(default)]
    pub offset: u64,
    pub snapshot: Option<String>,
    pub snapshot_limit: Option<usize>,
    pub chunk_size: Option<usize>,
}

pub async fn api_register_shape(
    State(state): State<AppState>,
    Path(tenant_id): Path<String>,
    Json(body): Json<RegisterShapeBody>,
) -> Response {
    if body.shape_key.trim().is_empty() || body.table.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "shape_key and table are required" })),
        )
            .into_response();
    }
    let def = state
        .shape_hub
        .register_shape_persisted(ShapeDefinition {
            tenant_id,
            shape_key: body.shape_key.trim().to_string(),
            schema: body.schema.trim().to_string(),
            table: body.table.trim().to_string(),
            where_eq: body.where_eq,
            columns: body.columns,
            max_buffer: body.max_buffer,
        })
        .await;
    (StatusCode::CREATED, Json(def)).into_response()
}

pub async fn api_list_shapes(
    State(state): State<AppState>,
    Path(tenant_id): Path<String>,
) -> impl IntoResponse {
    Json(json!({
        "tenant_id": tenant_id,
        "shapes": state.shape_hub.list_shapes_hydrated(&tenant_id).await,
    }))
}

pub async fn api_delete_shape(
    State(state): State<AppState>,
    Path((tenant_id, shape_key)): Path<(String, String)>,
) -> Response {
    match state
        .shape_hub
        .delete_shape_persisted(&tenant_id, &shape_key)
        .await
    {
        Ok(true) => Json(json!({
            "deleted": true,
            "shape_key": canonical_shape_key(&shape_key),
        }))
        .into_response(),
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Shape stream not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": err })),
        )
            .into_response(),
    }
}

pub async fn api_ingest_shape(
    State(state): State<AppState>,
    Path((tenant_id, shape_key)): Path<(String, String)>,
    Json(body): Json<IngestShapeBody>,
) -> Response {
    match state
        .shape_hub
        .ingest_persisted(&tenant_id, &shape_key, body.changes)
        .await
    {
        Ok((accepted, next_offset, subscribers)) => Json(json!({
            "accepted": accepted,
            "next_offset": next_offset,
            "fanout_subscribers": subscribers,
        }))
        .into_response(),
        Err(err) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err }))).into_response(),
    }
}

pub async fn api_pull_shape(
    State(state): State<AppState>,
    Path((tenant_id, shape_key)): Path<(String, String)>,
    Query(query): Query<PullShapeQuery>,
    headers: HeaderMap,
) -> Response {
    let rls = match resolve_optional_subscriber_rls(
        &state,
        &tenant_id,
        &headers,
        query.subscriber_jwt.as_deref(),
    ) {
        Ok(ctx) => ctx,
        Err(code) => {
            return (
                code,
                Json(json!({ "error": "Invalid subscriber JWT for RLS shape pull" })),
            )
                .into_response();
        }
    };
    let pref = SnapshotPreference::from_param(query.snapshot.as_deref());
    match pull_shape_aligned(
        &state,
        &tenant_id,
        &shape_key,
        PullAlignedOptions {
            since_offset: query.offset,
            limit: query.limit,
            pref,
            snapshot_limit: query.snapshot_limit,
            snapshot_cursor: query.snapshot_cursor,
            snapshot_id: query.snapshot_id,
            rls,
        },
    )
    .await
    {
        Ok(resp) => Json(resp).into_response(),
        Err((code, err)) => (code, Json(json!({ "error": err }))).into_response(),
    }
}

fn extract_ws_token(query_apikey: Option<&str>, headers: &HeaderMap) -> String {
    if let Some(key) = query_apikey.filter(|s| !s.trim().is_empty()) {
        return key.trim().to_string();
    }
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(|v| v.trim().to_string())
        .unwrap_or_default()
}

pub async fn shape_ws_handler(
    State(state): State<AppState>,
    Path((tenant_id, shape_key)): Path<(String, String)>,
    Query(query): Query<ShapeWsQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let token = extract_ws_token(query.apikey.as_deref(), &headers);
    if token.is_empty() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(tenant) = state.registry.resolve_tenant(&tenant_id) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let Some(claims) = state
        .registry
        .verify_jwt_payload_for_tenant(&token, &tenant)
    else {
        return StatusCode::UNAUTHORIZED.into_response();
    };

    let rls = SnapshotRlsContext::from_verified_claims(claims);
    let params = ShapeWsAlignedParams {
        tenant_id: tenant.id,
        shape_key,
        since_offset: query.offset,
        pref: SnapshotPreference::from_param(query.snapshot.as_deref()),
        snapshot_limit: query.snapshot_limit,
        chunk_size: query.chunk_size,
        rls,
    };
    ws.on_upgrade(move |socket| serve_shape_websocket_aligned(socket, state, params))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shape_store::MemoryShapeStreamStore;

    #[test]
    fn shape_hub_filters_projects_and_streams_offsets() {
        let hub = ShapeStreamHub::new();
        let mut where_eq = HashMap::new();
        where_eq.insert("org_id".into(), Value::String("org-1".into()));

        hub.register_shape(ShapeDefinition {
            tenant_id: "proj-1".into(),
            shape_key: "org-tasks".into(),
            schema: "public".into(),
            table: "tasks".into(),
            where_eq,
            columns: vec!["id".into(), "title".into(), "org_id".into()],
            max_buffer: 100,
        });

        let (_offset, _backlog, mut rx) = hub.subscribe("proj-1", "org-tasks", 0);

        let (accepted, next_offset, subscribers) = hub
            .ingest(
                "proj-1",
                "org-tasks",
                vec![
                    ShapeIngestRow {
                        op: "insert".into(),
                        key: "t1".into(),
                        record: json!({
                            "id": "t1",
                            "title": "Mine",
                            "org_id": "org-1",
                            "secret": "drop-me"
                        }),
                        ts_ms: Some(1000),
                    },
                    ShapeIngestRow {
                        op: "insert".into(),
                        key: "t2".into(),
                        record: json!({
                            "id": "t2",
                            "title": "Other Org",
                            "org_id": "org-2",
                            "secret": "drop-me"
                        }),
                        ts_ms: Some(1001),
                    },
                ],
            )
            .unwrap();

        assert_eq!(accepted, 1);
        assert_eq!(next_offset, 1);
        assert_eq!(subscribers, 1);

        let live_ev = rx.try_recv().unwrap();
        assert_eq!(live_ev.key, "t1");
        assert!(live_ev.record.get("secret").is_none());

        let (pull_next, changes, up_to_date) = hub.pull("proj-1", "org-tasks", 0, 50);
        assert_eq!(pull_next, 1);
        assert_eq!(changes.len(), 1);
        assert!(up_to_date);
    }

    #[tokio::test]
    async fn scale_to_zero_evicts_idle_shape_and_cold_start_ingest_preserves_filter_projection_and_monotonic_offset(
    ) {
        let store = MemoryShapeStreamStore::new();
        let fast_cfg = ShapePersistenceConfig {
            debounce: Duration::from_millis(10),
            idle_evict_after: Duration::from_millis(45),
            ..ShapePersistenceConfig::default()
        };
        let hub1 = ShapeStreamHub::with_store(store.clone(), fast_cfg);

        let mut where_eq = HashMap::new();
        where_eq.insert("org_id".into(), Value::String("org-1".into()));

        hub1.register_shape_persisted(ShapeDefinition {
            tenant_id: "t-shape".into(),
            shape_key: "org-orders".into(),
            schema: "public".into(),
            table: "orders".into(),
            where_eq,
            columns: vec!["id".into(), "amount".into(), "org_id".into()],
            max_buffer: 3,
        })
        .await;

        let (_off, _backlog, _refetch, _rx, lease) =
            hub1.subscribe_persisted("t-shape", "org-orders", 0).await;
        assert_eq!(hub1.active_subscriber_count("t-shape", "org-orders"), 1);

        let (acc1, off1, _) = hub1
            .ingest_persisted(
                "t-shape",
                "org-orders",
                vec![
                    ShapeIngestRow {
                        op: "insert".into(),
                        key: "o1".into(),
                        record: json!({"id": "o1", "amount": 100, "org_id": "org-1", "card_token": "secret-1"}),
                        ts_ms: Some(100),
                    },
                    ShapeIngestRow {
                        op: "insert".into(),
                        key: "o2".into(),
                        record: json!({"id": "o2", "amount": 200, "org_id": "org-1", "card_token": "secret-2"}),
                        ts_ms: Some(200),
                    },
                ],
            )
            .await
            .unwrap();
        assert_eq!(acc1, 2);
        assert_eq!(off1, 2);

        // Active lease keeps slot warm in RAM past idle window
        tokio::time::sleep(Duration::from_millis(70)).await;
        assert_eq!(hub1.stream_count(), 1);

        // Drop lease -> Scale-to-Zero evicts slot from RAM
        drop(lease);
        tokio::time::sleep(Duration::from_millis(110)).await;
        assert_eq!(hub1.stream_count(), 0);

        // Cold-start a brand-new hub2 attached to the same store (simulating gateway restart)
        let hub2 = ShapeStreamHub::with_store(store.clone(), fast_cfg);
        assert_eq!(hub2.stream_count(), 0);

        // List while scaled-to-zero still surfaces persisted shape metadata!
        let listed = hub2.list_shapes_hydrated("t-shape").await;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["next_offset"], 2);
        assert_eq!(listed[0]["buffered"], 2);

        // Cold-start ingest WITHOUT calling register_shape on hub2 MUST hydrate `where_eq` + `columns`
        // (rejecting org-2 and stripping `card_token`) and continue offsets at 3, 4 (trimming ring to max_buffer=3 -> 2..=4)!
        let (acc2, off2, _) = hub2
            .ingest_persisted(
                "t-shape",
                "org-orders",
                vec![
                    ShapeIngestRow {
                        op: "insert".into(),
                        key: "o-wrong-org".into(),
                        record: json!({"id": "o-wrong", "amount": 999, "org_id": "org-2", "card_token": "leak"}),
                        ts_ms: Some(300),
                    },
                    ShapeIngestRow {
                        op: "insert".into(),
                        key: "o3".into(),
                        record: json!({"id": "o3", "amount": 300, "org_id": "org-1", "card_token": "secret-3"}),
                        ts_ms: Some(301),
                    },
                    ShapeIngestRow {
                        op: "insert".into(),
                        key: "o4".into(),
                        record: json!({"id": "o4", "amount": 400, "org_id": "org-1", "card_token": "secret-4"}),
                        ts_ms: Some(302),
                    },
                ],
            )
            .await
            .unwrap();
        assert_eq!(acc2, 2);
        assert_eq!(off2, 4);
        hub2.flush_all().await;

        // Ring buffer max_buffer=3 retains offsets [2, 3, 4]; asking for offset=0 returns all 3 without must_refetch,
        // whereas asking for offset=0 vs offset=1: offset=1 + 1 == 2 (contiguous -> must_refetch = false)!
        // Let's push o5 (offset=5, retained [3, 4, 5]) so offset=1 triggers must_refetch=true!
        hub2.ingest_persisted(
            "t-shape",
            "org-orders",
            vec![ShapeIngestRow {
                op: "update".into(),
                key: "o5".into(),
                record: json!({"id": "o5", "amount": 500, "org_id": "org-1", "card_token": "secret-5"}),
                ts_ms: Some(303),
            }],
        )
        .await
        .unwrap();
        hub2.flush_all().await;

        let gap_pull = hub2.pull_persisted("t-shape", "org-orders", 1, 50).await;
        assert_eq!(gap_pull.next_offset, 5);
        assert_eq!(gap_pull.min_retained_offset, 3);
        assert!(
            gap_pull.must_refetch,
            "cursor 1 fell behind min_retained_offset 3"
        );
        assert_eq!(gap_pull.changes.len(), 3);
        for ev in &gap_pull.changes {
            assert!(
                ev.record.get("card_token").is_none(),
                "projected columns must strip card_token"
            );
        }

        // Epoch-fenced delete purges RAM + store without resurrection
        assert!(hub2
            .delete_shape_persisted("t-shape", "org-orders")
            .await
            .unwrap());
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(hub2.stream_count(), 0);
        assert!(store.get_raw("t-shape", "org-orders").is_none());
    }

    #[tokio::test]
    async fn shape_retention_sweeper_defaults_to_disabled_and_protects_active_ws_streams() {
        let store = MemoryShapeStreamStore::new();
        let now = SystemTime::now();
        let aged = now - Duration::from_secs(18 * 86_400);

        for (key, ts) in [
            ("stale-shape", aged),
            ("active-ws-shape", aged),
            ("fresh-shape", now),
        ] {
            store.seed_stream_at(
                ShapeDefinition {
                    tenant_id: "t1".into(),
                    shape_key: key.into(),
                    schema: "public".into(),
                    table: "items".into(),
                    where_eq: HashMap::new(),
                    columns: Vec::new(),
                    max_buffer: 100,
                },
                1,
                vec![ShapeChangeEvent {
                    offset: 1,
                    op: "insert".into(),
                    key: "k1".into(),
                    record: json!({"id": "k1"}),
                    ts_ms: 100,
                }],
                1,
                ts,
            );
        }

        // 1. Default `shape_stream_days = 0.0` is a strict no-op
        let default_hub =
            ShapeStreamHub::with_store(store.clone(), ShapePersistenceConfig::default());
        let noop = default_hub.sweep_expired_for_tenant("t1").await.unwrap();
        assert!(!noop.enabled);
        assert_eq!(noop.swept_streams, 0);
        assert!(store.get_raw("t1", "stale-shape").is_some());

        // 2. `shape_stream_days = 7.0` sweeps `stale-shape`, preserves `fresh-shape`, and protects `active-ws-shape`!
        let hub = ShapeStreamHub::with_store_and_retention(
            store.clone(),
            ShapePersistenceConfig::default(),
            ShapeRetentionConfig {
                shape_stream_days: 7.0,
                sweep_interval: Duration::from_secs(3600),
            },
        );
        let (_off, _backlog, _gap, _rx, lease) =
            hub.subscribe_persisted("t1", "active-ws-shape", 0).await;

        let report1 = hub
            .sweep_expired_for_tenant_with_days("t1", None, now)
            .await
            .unwrap();
        assert!(report1.enabled);
        assert_eq!(report1.swept_streams, 1);
        assert_eq!(report1.swept_shapes, vec!["stale-shape".to_string()]);
        assert!(store.get_raw("t1", "stale-shape").is_none());
        assert!(store.get_raw("t1", "active-ws-shape").is_some());
        assert!(store.get_raw("t1", "fresh-shape").is_some());

        drop(lease);
        let eight_days_later = now + Duration::from_secs(8 * 86_400);
        let report2 = hub
            .sweep_expired_for_tenant_with_days("t1", None, eight_days_later)
            .await
            .unwrap();
        assert_eq!(report2.swept_streams, 2);
        assert_eq!(hub.swept_streams_total(), 3);
        assert_eq!(hub.stream_count(), 0);
    }
}
