use crate::crdt_retention::CrdtRetentionConfig;
use crate::crdt_store::{
    canonical_crdt_topic, canonical_room_id, CrdtSnapshotStore, PostgresCrdtSnapshotStore,
};
use crate::server::AppState;
use crate::tenant::TenantRegistry;
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use parking_lot::RwLock;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use supacloud_realtime_core::crdt::{
    CrdtCompactResult, CrdtLwwOp, CrdtMode, CrdtRoomSnapshot, CrdtRoomState, CrdtRoomSummary,
    CrdtUpdateFrame,
};
use tokio::sync::{broadcast, Mutex};
use tracing::{debug, warn};

const BROADCAST_CAPACITY: usize = 256;

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy)]
pub struct CrdtPersistenceConfig {
    /// Coalesce rapid updates on the same room before writing to `realtime.crdt_snapshots`.
    pub debounce: Duration,
    /// Scale-to-Zero idle grace period after active subscribers drop to `0` before
    /// flushing and evicting the in-memory `CrdtRoomState` (`yrs::Doc`).
    pub idle_evict_after: Duration,
}

impl Default for CrdtPersistenceConfig {
    fn default() -> Self {
        Self {
            debounce: Duration::from_millis(25),
            idle_evict_after: Duration::from_secs(30),
        }
    }
}

impl CrdtPersistenceConfig {
    pub fn from_env() -> Self {
        let mut cfg = Self::default();
        if let Ok(raw) = std::env::var("REALTIME_CRDT_DEBOUNCE_MS") {
            if let Ok(ms) = raw.trim().parse::<u64>() {
                cfg.debounce = Duration::from_millis(ms);
            }
        }
        if let Ok(raw) = std::env::var("REALTIME_CRDT_IDLE_EVICT_MS") {
            if let Ok(ms) = raw.trim().parse::<u64>() {
                if ms > 0 {
                    cfg.idle_evict_after = Duration::from_millis(ms);
                }
            }
        } else if let Ok(raw) = std::env::var("REALTIME_CRDT_IDLE_EVICT_SECS") {
            if let Ok(secs) = raw.trim().parse::<u64>() {
                if secs > 0 {
                    cfg.idle_evict_after = Duration::from_secs(secs);
                }
            }
        }
        cfg
    }
}

#[derive(Debug)]
struct RoomSlot {
    state: RwLock<CrdtRoomState>,
    tx: broadcast::Sender<CrdtUpdateFrame>,
    active_subscribers: AtomicUsize,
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

impl RoomSlot {
    fn new(room_id: String, mode: CrdtMode, birth_epoch: u64) -> Arc<Self> {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Arc::new(Self {
            state: RwLock::new(CrdtRoomState::new(room_id, mode)),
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

/// RAII subscriber lease keeping a CRDT room warm in memory while a client
/// WebSocket (either `/realtime/v1/crdt/{tenant}/{room}` or Phoenix CRDT channel)
/// is subscribed, and triggering Scale-to-Zero idle eviction once the last
/// subscriber leaves.
pub struct CrdtSubscriberLease {
    hub: Arc<CrdtRoomHub>,
    tenant_id: String,
    room_id: String,
    slot: Arc<RoomSlot>,
}

impl Drop for CrdtSubscriberLease {
    fn drop(&mut self) {
        self.slot.touch();
        let prev = self.slot.active_subscribers.fetch_sub(1, Ordering::AcqRel);
        if prev <= 1 {
            self.hub
                .schedule_idle_eviction(&self.tenant_id, &self.room_id, &self.slot);
        }
    }
}

pub type CrdtMeshRelayHook =
    Arc<dyn Fn(&str, &crate::cluster_cdc::RealtimeCrdtMeshPayload) + Send + Sync>;

pub struct CrdtRoomHub {
    rooms: DashMap<(String, String), Arc<RoomSlot>>,
    store: Option<Arc<dyn CrdtSnapshotStore>>,
    config: CrdtPersistenceConfig,
    retention: CrdtRetentionConfig,
    deleted_epochs: DashMap<(String, String), u64>,
    sweep_lock: Mutex<()>,
    swept_snapshots_total: AtomicU64,
    mesh_relay: RwLock<Option<CrdtMeshRelayHook>>,
}

impl std::fmt::Debug for CrdtRoomHub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CrdtRoomHub")
            .field("room_count", &self.rooms.len())
            .field("has_store", &self.store.is_some())
            .field("config", &self.config)
            .field("retention", &self.retention)
            .field(
                "swept_snapshots_total",
                &self.swept_snapshots_total.load(Ordering::Relaxed),
            )
            .finish()
    }
}

impl Default for CrdtRoomHub {
    fn default() -> Self {
        Self {
            rooms: DashMap::new(),
            store: None,
            config: CrdtPersistenceConfig::default(),
            retention: CrdtRetentionConfig::default(),
            deleted_epochs: DashMap::new(),
            sweep_lock: Mutex::new(()),
            swept_snapshots_total: AtomicU64::new(0),
            mesh_relay: RwLock::new(None),
        }
    }
}

impl CrdtRoomHub {
    /// Pure in-memory hub (used by unit fixtures without a tenant database).
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Production constructor backed by each tenant's PostgreSQL `realtime.crdt_snapshots`
    /// table, Scale-to-Zero idle room eviction, and environment-configured retention.
    pub fn with_tenant_registry(registry: Arc<TenantRegistry>) -> Arc<Self> {
        Self::with_tenant_registry_and_config(
            registry,
            CrdtPersistenceConfig::from_env(),
            CrdtRetentionConfig::from_env(),
        )
    }

    /// Production constructor with explicit persistence and retention parameters.
    pub fn with_tenant_registry_and_config(
        registry: Arc<TenantRegistry>,
        config: CrdtPersistenceConfig,
        retention: CrdtRetentionConfig,
    ) -> Arc<Self> {
        Self::with_store_and_retention(PostgresCrdtSnapshotStore::new(registry), config, retention)
    }

    /// Custom store and timing constructor (used for fast Scale-to-Zero tests).
    pub fn with_store(
        store: Arc<dyn CrdtSnapshotStore>,
        config: CrdtPersistenceConfig,
    ) -> Arc<Self> {
        Self::with_store_and_retention(store, config, CrdtRetentionConfig::default())
    }

    /// Custom store, persistence timing, and retention constructor.
    pub fn with_store_and_retention(
        store: Arc<dyn CrdtSnapshotStore>,
        config: CrdtPersistenceConfig,
        retention: CrdtRetentionConfig,
    ) -> Arc<Self> {
        Arc::new(Self {
            rooms: DashMap::new(),
            store: Some(store),
            config,
            retention,
            deleted_epochs: DashMap::new(),
            sweep_lock: Mutex::new(()),
            swept_snapshots_total: AtomicU64::new(0),
            mesh_relay: RwLock::new(None),
        })
    }

    pub fn room_count(&self) -> usize {
        self.rooms.len()
    }

    pub fn retention_config(&self) -> CrdtRetentionConfig {
        self.retention
    }

    pub fn swept_snapshots_total(&self) -> u64 {
        self.swept_snapshots_total.load(Ordering::Relaxed)
    }

    pub(crate) fn store(&self) -> Option<&Arc<dyn CrdtSnapshotStore>> {
        self.store.as_ref()
    }

    pub(crate) async fn acquire_sweep_lock(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.sweep_lock.lock().await
    }

    pub(crate) fn fence_and_collect_protected_topics(
        &self,
        tenant_id: &str,
        cutoff_ms: u64,
    ) -> Vec<String> {
        let entries: Vec<(String, Arc<RoomSlot>)> = self
            .rooms
            .iter()
            .filter(|e| e.key().0 == tenant_id)
            .map(|e| (e.key().1.clone(), e.value().clone()))
            .collect();
        let mut protected = Vec::new();
        for (room_id, slot) in entries {
            let active = slot.active_subscribers.load(Ordering::Acquire) > 0;
            let dirty = slot.persisted_version.load(Ordering::Acquire)
                < slot.dirty_version.load(Ordering::Acquire);
            let recent = slot.last_activity_ms.load(Ordering::Acquire) >= cutoff_ms;
            if active || dirty || recent {
                protected.push(canonical_crdt_topic(&room_id));
                protected.push(room_id);
            } else {
                let key = (tenant_id.to_owned(), room_id);
                {
                    let mut ep = self.deleted_epochs.entry(key.clone()).or_insert(0);
                    *ep += 1;
                }
                slot.deleted.store(true, Ordering::Release);
                self.rooms.remove_if(&key, |_, current| {
                    Arc::ptr_eq(current, &slot)
                        && current.active_subscribers.load(Ordering::Acquire) == 0
                        && current.persisted_version.load(Ordering::Acquire)
                            >= current.dirty_version.load(Ordering::Acquire)
                });
            }
        }
        protected
    }

    pub(crate) fn record_and_fence_swept_topics(&self, tenant_id: &str, swept_topics: &[String]) {
        for topic in swept_topics {
            let room_id = canonical_room_id(topic);
            let key = (tenant_id.to_owned(), room_id);
            if let Some(slot) = self.rooms.get(&key).map(|e| e.value().clone()) {
                let active = slot.active_subscribers.load(Ordering::Acquire) > 0;
                let dirty = slot.persisted_version.load(Ordering::Acquire)
                    < slot.dirty_version.load(Ordering::Acquire);
                if !active && !dirty {
                    {
                        let mut ep = self.deleted_epochs.entry(key.clone()).or_insert(0);
                        *ep += 1;
                    }
                    slot.deleted.store(true, Ordering::Release);
                    self.rooms.remove_if(&key, |_, current| {
                        Arc::ptr_eq(current, &slot)
                            && current.active_subscribers.load(Ordering::Acquire) == 0
                            && current.persisted_version.load(Ordering::Acquire)
                                >= current.dirty_version.load(Ordering::Acquire)
                    });
                }
            }
        }
        let count = u64::try_from(swept_topics.len()).unwrap_or(0);
        self.swept_snapshots_total
            .fetch_add(count, Ordering::Relaxed);
        metrics::counter!("supacloud_realtime_crdt_snapshots_swept_total").increment(count);
    }

    pub fn active_subscriber_count(&self, tenant_id: &str, room_id: &str) -> usize {
        let room_id = canonical_room_id(room_id);
        self.rooms
            .get(&(tenant_id.to_owned(), room_id))
            .map(|slot| slot.active_subscribers.load(Ordering::Acquire))
            .unwrap_or(0)
    }

    fn get_or_create_slot(
        &self,
        tenant_id: &str,
        room_id: &str,
        default_mode: CrdtMode,
    ) -> Arc<RoomSlot> {
        let room_id = canonical_room_id(room_id);
        let key = (tenant_id.to_owned(), room_id.clone());
        let slot = self
            .rooms
            .entry(key.clone())
            .or_insert_with(|| {
                let birth_epoch = self
                    .deleted_epochs
                    .get(&key)
                    .map(|ep| *ep.value())
                    .unwrap_or(0);
                RoomSlot::new(room_id, default_mode, birth_epoch)
            })
            .value()
            .clone();
        slot.touch();
        slot
    }

    fn current_deleted_epoch(&self, tenant_id: &str, room_id: &str) -> u64 {
        self.deleted_epochs
            .get(&(tenant_id.to_owned(), room_id.to_owned()))
            .map(|e| *e.value())
            .unwrap_or(0)
    }

    fn is_slot_fenced(&self, tenant_id: &str, room_id: &str, slot: &RoomSlot) -> bool {
        slot.deleted.load(Ordering::Acquire)
            || self.current_deleted_epoch(tenant_id, room_id) != slot.birth_epoch
    }

    /// Ensure `(tenant_id, room_id)` has cold-start recovered its persisted state
    /// from `realtime.crdt_snapshots` (singleflight per room).
    async fn ensure_hydrated(
        self: &Arc<Self>,
        tenant_id: &str,
        room_id: &str,
        default_mode: CrdtMode,
    ) -> Arc<RoomSlot> {
        let room_id = canonical_room_id(room_id);
        let slot = self.get_or_create_slot(tenant_id, &room_id, default_mode);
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
            match store.load_snapshot(tenant_id, &room_id).await {
                Ok(Some(record)) => {
                    if !self.is_slot_fenced(tenant_id, &room_id, &slot) {
                        let was_dirty = slot.dirty_version.load(Ordering::Acquire) > 0;
                        {
                            let mut state = slot.state.write();
                            if let Err(err) =
                                state.merge_persisted_bytes(&record.snapshot, record.revision)
                            {
                                warn!(
                                    tenant = %tenant_id,
                                    room = %room_id,
                                    error = %err,
                                    "Failed to merge persisted realtime.crdt_snapshots payload"
                                );
                            }
                        }
                        slot.hydrated.store(true, Ordering::Release);
                        if was_dirty {
                            self.mark_dirty_and_schedule(tenant_id, &room_id, &slot);
                        }
                    }
                }
                Ok(None) => {
                    if !self.is_slot_fenced(tenant_id, &room_id, &slot) {
                        slot.hydrated.store(true, Ordering::Release);
                    }
                }
                Err(err) => {
                    debug!(
                        tenant = %tenant_id,
                        room = %room_id,
                        error = %err,
                        "CRDT cold-start snapshot load skipped (tenant DB unavailable)"
                    );
                }
            }
        }
        drop(guard);
        slot
    }

    fn mark_dirty_and_schedule(
        self: &Arc<Self>,
        tenant_id: &str,
        room_id: &str,
        slot: &Arc<RoomSlot>,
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
            let rid = canonical_room_id(room_id);
            let slot_clone = Arc::clone(slot);
            let delay = self.config.debounce;
            tokio::spawn(async move {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                slot_clone.flush_scheduled.store(false, Ordering::Release);
                let _ = hub.flush_slot(&tid, &rid, &slot_clone).await;
                if slot_clone.active_subscribers.load(Ordering::Acquire) == 0 {
                    hub.schedule_idle_eviction(&tid, &rid, &slot_clone);
                }
            });
        }
    }

    fn schedule_idle_eviction(
        self: &Arc<Self>,
        tenant_id: &str,
        room_id: &str,
        slot: &Arc<RoomSlot>,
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
        let rid = canonical_room_id(room_id);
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

                // Flush any remaining dirty state before Scale-to-Zero eviction.
                // Never evict an unpersisted dirty room if the tenant DB failed!
                let flushed_ok = hub.flush_slot(&tid, &rid, &slot_clone).await.is_ok();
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
                    let removed = hub
                        .rooms
                        .remove_if(&(tid.clone(), rid.clone()), |_, current| {
                            Arc::ptr_eq(current, &slot_clone)
                                && current.active_subscribers.load(Ordering::Acquire) == 0
                                && current.persisted_version.load(Ordering::Acquire)
                                    >= current.dirty_version.load(Ordering::Acquire)
                        });
                    if removed.is_some() {
                        debug!(
                            tenant = %tid,
                            room = %rid,
                            "Evicted idle CRDT room from memory for Scale-to-Zero"
                        );
                    }
                }
                return;
            }
        });
    }

    async fn flush_slot(
        &self,
        tenant_id: &str,
        room_id: &str,
        slot: &Arc<RoomSlot>,
    ) -> Result<(), String> {
        let Some(store) = &self.store else {
            return Ok(());
        };
        let _guard = slot.flush_lock.lock().await;
        loop {
            let target_version = slot.dirty_version.load(Ordering::Acquire);
            let persisted = slot.persisted_version.load(Ordering::Acquire);
            if persisted >= target_version {
                return Ok(());
            }
            if self.is_slot_fenced(tenant_id, room_id, slot) {
                return Ok(());
            }

            // If a write occurred before cold-start hydration completed, read and
            // merge the persisted snapshot first so we never clobber historical data.
            if !slot.hydrated.load(Ordering::Acquire) {
                if let Some(record) = store.load_snapshot(tenant_id, room_id).await? {
                    if self.is_slot_fenced(tenant_id, room_id, slot) {
                        return Ok(());
                    }
                    let mut state = slot.state.write();
                    state.merge_persisted_bytes(&record.snapshot, record.revision)?;
                }
                slot.hydrated.store(true, Ordering::Release);
            }

            if self.is_slot_fenced(tenant_id, room_id, slot) {
                return Ok(());
            }

            let maybe_bytes = slot.state.read().encode_persisted_bytes();
            let Some(bytes) = maybe_bytes else {
                slot.persisted_version
                    .store(target_version, Ordering::Release);
                return Ok(());
            };

            store.upsert_snapshot(tenant_id, room_id, &bytes).await?;
            if self.is_slot_fenced(tenant_id, room_id, slot) {
                return Ok(());
            }
            let prev = slot.persisted_version.load(Ordering::Acquire);
            if target_version > prev {
                slot.persisted_version
                    .store(target_version, Ordering::Release);
            }
        }
    }

    /// Immediately flush a single room's dirty CRDT state to `realtime.crdt_snapshots`.
    pub async fn flush_room(&self, tenant_id: &str, room_id: &str) -> Result<(), String> {
        let room_id = canonical_room_id(room_id);
        let Some(slot) = self
            .rooms
            .get(&(tenant_id.to_owned(), room_id.clone()))
            .map(|e| e.value().clone())
        else {
            return Ok(());
        };
        self.flush_slot(tenant_id, &room_id, &slot).await
    }

    /// Flush all dirty CRDT rooms across all tenants (called on graceful shutdown).
    pub async fn flush_all(&self) {
        let entries: Vec<(String, String, Arc<RoomSlot>)> = self
            .rooms
            .iter()
            .map(|e| (e.key().0.clone(), e.key().1.clone(), e.value().clone()))
            .collect();
        for (tid, rid, slot) in entries {
            if let Err(err) = self.flush_slot(&tid, &rid, &slot).await {
                warn!(tenant = %tid, room = %rid, error = %err, "Failed to flush CRDT room during drain");
            }
        }
    }

    /// Flush and evict all in-memory rooms belonging to `tenant_id` (called when a tenant is removed).
    pub async fn evict_tenant(&self, tenant_id: &str) {
        let keys: Vec<(String, String, Arc<RoomSlot>)> = self
            .rooms
            .iter()
            .filter(|e| e.key().0 == tenant_id)
            .map(|e| (e.key().0.clone(), e.key().1.clone(), e.value().clone()))
            .collect();
        for (tid, rid, slot) in keys {
            let _ = self.flush_slot(&tid, &rid, &slot).await;
            self.rooms.remove(&(tid, rid));
        }
    }

    /// Acquire a subscriber lease for a Phoenix channel joined with `config.crdt.enabled = true`,
    /// cold-start hydrating from `realtime.crdt_snapshots` and returning any compacted Yjs v1 bytes.
    pub async fn join_phoenix_crdt_room(
        self: &Arc<Self>,
        tenant_id: &str,
        topic_or_room: &str,
    ) -> (Option<Vec<u8>>, CrdtSubscriberLease) {
        let room_id = canonical_room_id(topic_or_room);
        let slot = self
            .ensure_hydrated(tenant_id, &room_id, CrdtMode::BinaryBase64)
            .await;
        slot.active_subscribers.fetch_add(1, Ordering::AcqRel);
        slot.touch();
        let yjs_bytes = slot.state.read().encode_yjs_state_bytes();
        let lease = CrdtSubscriberLease {
            hub: Arc::clone(self),
            tenant_id: tenant_id.to_owned(),
            room_id,
            slot,
        };
        (yjs_bytes, lease)
    }

    /// Apply raw Yjs v1 binary bytes from a Phoenix binary `userBroadcastPush` (`encoding = 0`),
    /// compacting into `yrs::Doc`, fanning out to any CRDT WS peers, and scheduling PG persistence.
    pub async fn apply_raw_yjs_update_persisted(
        self: &Arc<Self>,
        tenant_id: &str,
        topic_or_room: &str,
        client_id: &str,
        clock_ms: i64,
        raw_yjs: &[u8],
    ) -> Result<Vec<u8>, String> {
        let room_id = canonical_room_id(topic_or_room);
        let slot = self
            .ensure_hydrated(tenant_id, &room_id, CrdtMode::BinaryBase64)
            .await;
        let (frame, compacted) = {
            let mut state = slot.state.write();
            if state.is_empty() {
                state.mode = CrdtMode::BinaryBase64;
            }
            if state.mode != CrdtMode::BinaryBase64 {
                return Err(format!("CRDT room '{room_id}' is locked to lww_json mode"));
            }
            let frame = state.apply_raw_yjs_bytes(client_id, clock_ms, raw_yjs)?;
            let compacted = state.encode_yjs_state_bytes().unwrap_or_default();
            (frame, compacted)
        };
        let _ = slot.tx.send(frame);
        self.mark_dirty_and_schedule(tenant_id, &room_id, &slot);
        if let Some(ref relay) = *self.mesh_relay.read() {
            relay(
                tenant_id,
                &crate::cluster_cdc::RealtimeCrdtMeshPayload::RawYjs {
                    room_id,
                    client_id: client_id.to_owned(),
                    clock_ms,
                    raw_yjs: raw_yjs.to_vec(),
                },
            );
        }
        Ok(compacted)
    }

    /// List both active in-memory rooms and Scale-to-Zero persisted rooms in `realtime.crdt_snapshots`.
    pub async fn list_rooms_hydrated(&self, tenant_id: &str) -> Vec<CrdtRoomSummary> {
        let mut by_id: BTreeMap<String, CrdtRoomSummary> = BTreeMap::new();
        if let Some(store) = &self.store {
            if let Ok(records) = store.list_snapshots(tenant_id).await {
                for rec in records {
                    let rid = canonical_room_id(&rec.topic);
                    let summary = CrdtRoomState::summarize_persisted_bytes(
                        rid.clone(),
                        &rec.snapshot,
                        rec.revision,
                    );
                    by_id.insert(rid, summary);
                }
            }
        }
        for entry in self.rooms.iter().filter(|e| e.key().0 == tenant_id) {
            let summary = entry.value().state.read().summary();
            by_id.insert(summary.room_id.clone(), summary);
        }
        by_id.into_values().collect()
    }

    /// Cold-start aware room snapshot reader: wakes a Scale-to-Zero room from
    /// `realtime.crdt_snapshots` on demand without leaving empty nonexistent probes in RAM.
    pub async fn get_room_snapshot_hydrated(
        self: &Arc<Self>,
        tenant_id: &str,
        room_id: &str,
        since_seq: u64,
    ) -> CrdtRoomSnapshot {
        let room_id = canonical_room_id(room_id);
        if self
            .rooms
            .contains_key(&(tenant_id.to_owned(), room_id.clone()))
        {
            let slot = self
                .ensure_hydrated(tenant_id, &room_id, CrdtMode::LwwJson)
                .await;
            let snap = slot.state.read().snapshot(since_seq);
            if slot.active_subscribers.load(Ordering::Acquire) == 0 {
                self.schedule_idle_eviction(tenant_id, &room_id, &slot);
            }
            return snap;
        }

        if let Some(store) = &self.store {
            if let Ok(Some(_)) = store.load_snapshot(tenant_id, &room_id).await {
                let slot = self
                    .ensure_hydrated(tenant_id, &room_id, CrdtMode::LwwJson)
                    .await;
                let snap = slot.state.read().snapshot(since_seq);
                if slot.active_subscribers.load(Ordering::Acquire) == 0 {
                    self.schedule_idle_eviction(tenant_id, &room_id, &slot);
                }
                return snap;
            }
        }

        CrdtRoomState::new(room_id, CrdtMode::LwwJson).snapshot(since_seq)
    }

    /// Subscribe to a room with cold-start recovery and an RAII Scale-to-Zero subscriber lease.
    pub async fn subscribe_persisted(
        self: &Arc<Self>,
        tenant_id: &str,
        room_id: &str,
        since_seq: u64,
    ) -> (
        CrdtRoomSnapshot,
        broadcast::Receiver<CrdtUpdateFrame>,
        CrdtSubscriberLease,
    ) {
        let room_id = canonical_room_id(room_id);
        let slot = self
            .ensure_hydrated(tenant_id, &room_id, CrdtMode::LwwJson)
            .await;
        slot.active_subscribers.fetch_add(1, Ordering::AcqRel);
        slot.touch();
        let snapshot = slot.state.read().snapshot(since_seq);
        let rx = slot.tx.subscribe();
        let lease = CrdtSubscriberLease {
            hub: Arc::clone(self),
            tenant_id: tenant_id.to_owned(),
            room_id,
            slot,
        };
        (snapshot, rx, lease)
    }

    pub async fn apply_lww_update_persisted(
        self: &Arc<Self>,
        tenant_id: &str,
        room_id: &str,
        client_id: &str,
        clock_ms: i64,
        ops: Vec<CrdtLwwOp>,
    ) -> Result<(CrdtUpdateFrame, CrdtRoomSnapshot, usize), String> {
        let room_id = canonical_room_id(room_id);
        let slot = self
            .ensure_hydrated(tenant_id, &room_id, CrdtMode::LwwJson)
            .await;
        let (frame, snapshot) = {
            let mut state = slot.state.write();
            if state.is_empty() {
                state.mode = CrdtMode::LwwJson;
            }
            if state.mode != CrdtMode::LwwJson {
                return Err(format!(
                    "CRDT room '{room_id}' is locked to binary_base64 mode"
                ));
            }
            let frame = state.apply_lww_ops(client_id, clock_ms, ops.clone());
            let snapshot = state.snapshot(frame.seq.saturating_sub(1));
            (frame, snapshot)
        };
        let receivers = slot.tx.send(frame.clone()).unwrap_or(0);
        self.mark_dirty_and_schedule(tenant_id, &room_id, &slot);
        if let Some(ref relay) = *self.mesh_relay.read() {
            relay(
                tenant_id,
                &crate::cluster_cdc::RealtimeCrdtMeshPayload::LwwOps {
                    room_id,
                    client_id: client_id.to_owned(),
                    clock_ms,
                    ops,
                },
            );
        }
        Ok((frame, snapshot, receivers))
    }

    pub async fn apply_binary_update_persisted(
        self: &Arc<Self>,
        tenant_id: &str,
        room_id: &str,
        client_id: &str,
        clock_ms: i64,
        update_base64: String,
    ) -> Result<(CrdtUpdateFrame, CrdtRoomSnapshot, usize), String> {
        let room_id = canonical_room_id(room_id);
        let slot = self
            .ensure_hydrated(tenant_id, &room_id, CrdtMode::BinaryBase64)
            .await;
        let (frame, snapshot) = {
            let mut state = slot.state.write();
            if state.is_empty() {
                state.mode = CrdtMode::BinaryBase64;
            }
            if state.mode != CrdtMode::BinaryBase64 {
                return Err(format!("CRDT room '{room_id}' is locked to lww_json mode"));
            }
            let frame = state.append_binary_update(client_id, clock_ms, update_base64.clone());
            let snapshot = state.snapshot(frame.seq.saturating_sub(1));
            (frame, snapshot)
        };
        let receivers = slot.tx.send(frame.clone()).unwrap_or(0);
        self.mark_dirty_and_schedule(tenant_id, &room_id, &slot);
        if let Some(ref relay) = *self.mesh_relay.read() {
            relay(
                tenant_id,
                &crate::cluster_cdc::RealtimeCrdtMeshPayload::BinaryBase64 {
                    room_id,
                    client_id: client_id.to_owned(),
                    clock_ms,
                    update_base64,
                },
            );
        }
        Ok((frame, snapshot, receivers))
    }

    pub async fn compact_room_persisted(
        self: &Arc<Self>,
        tenant_id: &str,
        room_id: &str,
    ) -> Option<CrdtCompactResult> {
        let room_id = canonical_room_id(room_id);
        if !self
            .rooms
            .contains_key(&(tenant_id.to_owned(), room_id.clone()))
        {
            let has_persisted = if let Some(store) = &self.store {
                matches!(store.load_snapshot(tenant_id, &room_id).await, Ok(Some(_)))
            } else {
                false
            };
            if !has_persisted {
                return None;
            }
        }
        let slot = self
            .ensure_hydrated(tenant_id, &room_id, CrdtMode::LwwJson)
            .await;
        let res = slot.state.write().compact();
        slot.dirty_version.fetch_add(1, Ordering::AcqRel);
        let _ = self.flush_slot(tenant_id, &room_id, &slot).await;
        if slot.active_subscribers.load(Ordering::Acquire) == 0 {
            self.schedule_idle_eviction(tenant_id, &room_id, &slot);
        }
        Some(res)
    }

    /// Epoch-fenced deletion removing the room from both RAM and `realtime.crdt_snapshots`.
    pub async fn delete_room_persisted(
        self: &Arc<Self>,
        tenant_id: &str,
        room_id: &str,
    ) -> Result<bool, String> {
        let room_id = canonical_room_id(room_id);
        let key = (tenant_id.to_owned(), room_id.clone());
        {
            let mut ep = self.deleted_epochs.entry(key.clone()).or_insert(0);
            *ep += 1;
        }
        let removed_mem = if let Some((_, slot)) = self.rooms.remove(&key) {
            slot.deleted.store(true, Ordering::Release);
            let _guard = slot.flush_lock.lock().await;
            true
        } else {
            false
        };
        let removed_db = if let Some(store) = &self.store {
            store.delete_snapshot(tenant_id, &room_id).await?
        } else {
            false
        };
        if removed_mem || removed_db {
            if let Some(ref relay) = *self.mesh_relay.read() {
                relay(
                    tenant_id,
                    &crate::cluster_cdc::RealtimeCrdtMeshPayload::DeleteRoom { room_id },
                );
            }
        }
        Ok(removed_mem || removed_db)
    }

    pub(crate) fn set_mesh_relay_hook(&self, hook: CrdtMeshRelayHook) {
        *self.mesh_relay.write() = Some(hook);
    }

    pub(crate) async fn apply_remote_mesh_payload(
        self: &Arc<Self>,
        tenant_id: &str,
        payload: crate::cluster_cdc::RealtimeCrdtMeshPayload,
    ) {
        match payload {
            crate::cluster_cdc::RealtimeCrdtMeshPayload::LwwOps {
                room_id,
                client_id,
                clock_ms,
                ops,
            } => {
                let rid = canonical_room_id(&room_id);
                if !self
                    .rooms
                    .contains_key(&(tenant_id.to_owned(), rid.clone()))
                {
                    return;
                }
                let slot = self
                    .ensure_hydrated(tenant_id, &rid, CrdtMode::LwwJson)
                    .await;
                let maybe_frame = {
                    let mut state = slot.state.write();
                    if state.is_empty() {
                        state.mode = CrdtMode::LwwJson;
                    }
                    (state.mode == CrdtMode::LwwJson)
                        .then(|| state.apply_lww_ops(&client_id, clock_ms, ops))
                };
                if let Some(frame) = maybe_frame {
                    slot.touch();
                    let _ = slot.tx.send(frame);
                }
            }
            crate::cluster_cdc::RealtimeCrdtMeshPayload::BinaryBase64 {
                room_id,
                client_id,
                clock_ms,
                update_base64,
            } => {
                let rid = canonical_room_id(&room_id);
                if !self
                    .rooms
                    .contains_key(&(tenant_id.to_owned(), rid.clone()))
                {
                    return;
                }
                let slot = self
                    .ensure_hydrated(tenant_id, &rid, CrdtMode::BinaryBase64)
                    .await;
                let maybe_frame = {
                    let mut state = slot.state.write();
                    if state.is_empty() {
                        state.mode = CrdtMode::BinaryBase64;
                    }
                    (state.mode == CrdtMode::BinaryBase64)
                        .then(|| state.append_binary_update(&client_id, clock_ms, update_base64))
                };
                if let Some(frame) = maybe_frame {
                    slot.touch();
                    let _ = slot.tx.send(frame);
                }
            }
            crate::cluster_cdc::RealtimeCrdtMeshPayload::RawYjs {
                room_id,
                client_id,
                clock_ms,
                raw_yjs,
            } => {
                let rid = canonical_room_id(&room_id);
                if !self
                    .rooms
                    .contains_key(&(tenant_id.to_owned(), rid.clone()))
                {
                    return;
                }
                let slot = self
                    .ensure_hydrated(tenant_id, &rid, CrdtMode::BinaryBase64)
                    .await;
                let maybe_frame = {
                    let mut state = slot.state.write();
                    if state.is_empty() {
                        state.mode = CrdtMode::BinaryBase64;
                    }
                    if state.mode == CrdtMode::BinaryBase64 {
                        state
                            .apply_raw_yjs_bytes(&client_id, clock_ms, &raw_yjs)
                            .ok()
                    } else {
                        None
                    }
                };
                if let Some(frame) = maybe_frame {
                    slot.touch();
                    let _ = slot.tx.send(frame);
                }
            }
            crate::cluster_cdc::RealtimeCrdtMeshPayload::DeleteRoom { room_id } => {
                let rid = canonical_room_id(&room_id);
                let key = (tenant_id.to_owned(), rid);
                {
                    let mut ep = self.deleted_epochs.entry(key.clone()).or_insert(0);
                    *ep += 1;
                }
                if let Some((_, slot)) = self.rooms.remove(&key) {
                    slot.deleted.store(true, Ordering::Release);
                }
            }
        }
    }

    // ── Synchronous in-memory compatibility surface ─────────────────────

    pub fn list_rooms(&self, tenant_id: &str) -> Vec<CrdtRoomSummary> {
        let mut out: Vec<CrdtRoomSummary> = self
            .rooms
            .iter()
            .filter(|entry| entry.key().0 == tenant_id)
            .map(|entry| entry.value().state.read().summary())
            .collect();
        out.sort_by(|a, b| a.room_id.cmp(&b.room_id));
        out
    }

    pub fn get_room_snapshot(
        &self,
        tenant_id: &str,
        room_id: &str,
        since_seq: u64,
    ) -> CrdtRoomSnapshot {
        let room_id = canonical_room_id(room_id);
        if let Some(slot) = self.rooms.get(&(tenant_id.to_string(), room_id.clone())) {
            slot.state.read().snapshot(since_seq)
        } else {
            CrdtRoomState::new(room_id, CrdtMode::LwwJson).snapshot(since_seq)
        }
    }

    pub fn subscribe(
        &self,
        tenant_id: &str,
        room_id: &str,
        since_seq: u64,
    ) -> (CrdtRoomSnapshot, broadcast::Receiver<CrdtUpdateFrame>) {
        let slot = self.get_or_create_slot(tenant_id, room_id, CrdtMode::LwwJson);
        let snapshot = slot.state.read().snapshot(since_seq);
        let rx = slot.tx.subscribe();
        (snapshot, rx)
    }

    pub fn apply_lww_update(
        &self,
        tenant_id: &str,
        room_id: &str,
        client_id: &str,
        clock_ms: i64,
        ops: Vec<CrdtLwwOp>,
    ) -> Result<(CrdtUpdateFrame, CrdtRoomSnapshot, usize), String> {
        let room_id = canonical_room_id(room_id);
        let slot = self.get_or_create_slot(tenant_id, &room_id, CrdtMode::LwwJson);
        let (frame, snapshot) = {
            let mut state = slot.state.write();
            if state.is_empty() {
                state.mode = CrdtMode::LwwJson;
            }
            if state.mode != CrdtMode::LwwJson {
                return Err(format!(
                    "CRDT room '{room_id}' is locked to binary_base64 mode"
                ));
            }
            let frame = state.apply_lww_ops(client_id, clock_ms, ops);
            let snapshot = state.snapshot(frame.seq.saturating_sub(1));
            (frame, snapshot)
        };
        let receivers = slot.tx.send(frame.clone()).unwrap_or(0);
        Ok((frame, snapshot, receivers))
    }

    pub fn apply_binary_update(
        &self,
        tenant_id: &str,
        room_id: &str,
        client_id: &str,
        clock_ms: i64,
        update_base64: String,
    ) -> Result<(CrdtUpdateFrame, CrdtRoomSnapshot, usize), String> {
        let room_id = canonical_room_id(room_id);
        let slot = self.get_or_create_slot(tenant_id, &room_id, CrdtMode::BinaryBase64);
        let (frame, snapshot) = {
            let mut state = slot.state.write();
            if state.is_empty() {
                state.mode = CrdtMode::BinaryBase64;
            }
            if state.mode != CrdtMode::BinaryBase64 {
                return Err(format!("CRDT room '{room_id}' is locked to lww_json mode"));
            }
            let frame = state.append_binary_update(client_id, clock_ms, update_base64);
            let snapshot = state.snapshot(frame.seq.saturating_sub(1));
            (frame, snapshot)
        };
        let receivers = slot.tx.send(frame.clone()).unwrap_or(0);
        Ok((frame, snapshot, receivers))
    }

    pub fn compact_room(&self, tenant_id: &str, room_id: &str) -> Option<CrdtCompactResult> {
        let room_id = canonical_room_id(room_id);
        let slot = self
            .rooms
            .get(&(tenant_id.to_string(), room_id))
            .map(|e| e.value().clone())?;
        let res = slot.state.write().compact();
        Some(res)
    }
}

#[derive(Debug, Deserialize)]
pub struct RoomQuery {
    #[serde(default)]
    pub since_seq: u64,
}

#[derive(Debug, Deserialize)]
pub struct CrdtUpdateOpInput {
    pub key: String,
    #[serde(default)]
    pub value: Value,
    pub clock_ms: Option<i64>,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Deserialize)]
pub struct ApplyCrdtUpdateBody {
    pub mode: Option<CrdtMode>,
    pub client_id: String,
    pub clock_ms: Option<i64>,
    pub operations: Option<Vec<CrdtUpdateOpInput>>,
    pub update_base64: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CrdtWsQuery {
    pub apikey: Option<String>,
    #[serde(default)]
    pub since_seq: u64,
}

pub async fn api_list_rooms(
    State(state): State<AppState>,
    Path(tenant_id): Path<String>,
) -> impl IntoResponse {
    let rooms = state.crdt_hub.list_rooms_hydrated(&tenant_id).await;
    Json(json!({ "tenant_id": tenant_id, "rooms": rooms }))
}

pub async fn api_get_room(
    State(state): State<AppState>,
    Path((tenant_id, room_id)): Path<(String, String)>,
    Query(query): Query<RoomQuery>,
) -> impl IntoResponse {
    Json(
        state
            .crdt_hub
            .get_room_snapshot_hydrated(&tenant_id, &room_id, query.since_seq)
            .await,
    )
}

pub async fn api_apply_update(
    State(state): State<AppState>,
    Path((tenant_id, room_id)): Path<(String, String)>,
    Json(body): Json<ApplyCrdtUpdateBody>,
) -> Response {
    let client_id = body.client_id.trim().to_string();
    if client_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "client_id is required" })),
        )
            .into_response();
    }
    let now_ms = i64::try_from(now_epoch_ms()).unwrap_or(0);
    let base_clock = body.clock_ms.unwrap_or(now_ms);
    let requested_mode = body.mode.unwrap_or(if body.update_base64.is_some() {
        CrdtMode::BinaryBase64
    } else {
        CrdtMode::LwwJson
    });

    match requested_mode {
        CrdtMode::BinaryBase64 => {
            let Some(chunk) = body.update_base64.filter(|s| !s.trim().is_empty()) else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "update_base64 is required for binary_base64 mode" })),
                )
                    .into_response();
            };
            match state
                .crdt_hub
                .apply_binary_update_persisted(&tenant_id, &room_id, &client_id, base_clock, chunk)
                .await
            {
                Ok((frame, snapshot, fanout)) => Json(json!({
                    "seq": frame.seq,
                    "fanout_subscribers": fanout,
                    "snapshot": snapshot,
                }))
                .into_response(),
                Err(err) => (StatusCode::CONFLICT, Json(json!({ "error": err }))).into_response(),
            }
        }
        CrdtMode::LwwJson => {
            let ops_input = body.operations.unwrap_or_default();
            if ops_input.is_empty() {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(
                        json!({ "error": "operations array must not be empty for lww_json mode" }),
                    ),
                )
                    .into_response();
            }
            let ops: Vec<CrdtLwwOp> = ops_input
                .into_iter()
                .map(|op| CrdtLwwOp {
                    key: op.key,
                    value: op.value,
                    clock_ms: op.clock_ms.unwrap_or(base_clock),
                    client_id: client_id.clone(),
                    deleted: op.deleted,
                })
                .collect();
            match state
                .crdt_hub
                .apply_lww_update_persisted(&tenant_id, &room_id, &client_id, base_clock, ops)
                .await
            {
                Ok((frame, snapshot, fanout)) => Json(json!({
                    "seq": frame.seq,
                    "fanout_subscribers": fanout,
                    "snapshot": snapshot,
                }))
                .into_response(),
                Err(err) => (StatusCode::CONFLICT, Json(json!({ "error": err }))).into_response(),
            }
        }
    }
}

pub async fn api_compact_room(
    State(state): State<AppState>,
    Path((tenant_id, room_id)): Path<(String, String)>,
) -> Response {
    match state
        .crdt_hub
        .compact_room_persisted(&tenant_id, &room_id)
        .await
    {
        Some(result) => Json(result).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "CRDT room not found" })),
        )
            .into_response(),
    }
}

pub async fn api_delete_room(
    State(state): State<AppState>,
    Path((tenant_id, room_id)): Path<(String, String)>,
) -> Response {
    match state
        .crdt_hub
        .delete_room_persisted(&tenant_id, &room_id)
        .await
    {
        Ok(true) => {
            Json(json!({ "deleted": true, "room_id": canonical_room_id(&room_id) })).into_response()
        }
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "CRDT room not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": err })),
        )
            .into_response(),
    }
}

fn extract_token(query_apikey: Option<&str>, headers: &HeaderMap) -> String {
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

pub async fn crdt_ws_handler(
    State(state): State<AppState>,
    Path((tenant_id, room_id)): Path<(String, String)>,
    Query(query): Query<CrdtWsQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let token = extract_token(query.apikey.as_deref(), &headers);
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

    let canonical_room = canonical_room_id(&room_id);
    let is_private_room =
        room_id.trim().starts_with("private:") || canonical_room.starts_with("private:");
    let can_write = if is_private_room {
        let role = claims
            .get("role")
            .and_then(Value::as_str)
            .filter(|r| !r.is_empty())
            .unwrap_or("anon");
        match crate::authorize::authorize_private(&tenant, &canonical_room, role, &claims).await {
            Ok(authz) if authz.read => authz.write,
            Ok(_) => return StatusCode::FORBIDDEN.into_response(),
            Err(reason) => {
                warn!(
                    tenant = %tenant.id,
                    room = %canonical_room,
                    %reason,
                    "private CRDT WebSocket room authorization failed closed"
                );
                return StatusCode::FORBIDDEN.into_response();
            }
        }
    } else {
        true
    };

    let since_seq = query.since_seq;
    crate::server::record_realtime_ws_upgrade();
    ws.on_upgrade(move |socket| {
        handle_crdt_socket(socket, state, tenant.id, room_id, since_seq, can_write)
    })
}

#[derive(Debug, Deserialize)]
struct CrdtWsPushMessage {
    event: String,
    #[serde(default)]
    client_id: String,
    clock_ms: Option<i64>,
    operations: Option<Vec<CrdtUpdateOpInput>>,
    update_base64: Option<String>,
}

async fn handle_crdt_socket(
    socket: WebSocket,
    state: AppState,
    tenant_id: String,
    room_id: String,
    since_seq: u64,
    can_write: bool,
) {
    let (snapshot, mut rx, _lease) = state
        .crdt_hub
        .subscribe_persisted(&tenant_id, &room_id, since_seq)
        .await;
    let (mut ws_sender, mut ws_receiver) = socket.split();

    let init_payload = json!({
        "event": "crdt_snapshot",
        "snapshot": snapshot,
    });
    if ws_sender
        .send(Message::Text(init_payload.to_string().into()))
        .await
        .is_err()
    {
        return;
    }

    let send_task = tokio::spawn(async move {
        while let Ok(frame) = rx.recv().await {
            let text = json!({
                "event": "crdt_delta",
                "delta": frame,
            })
            .to_string();
            if ws_sender.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = ws_receiver.next().await {
        match msg {
            Message::Text(text) => {
                if let Ok(parsed) = serde_json::from_str::<CrdtWsPushMessage>(&text) {
                    if parsed.event == "crdt_push" {
                        if !can_write {
                            warn!(tenant = %tenant_id, room = %room_id, "Rejected unauthorized CRDT WS push on read-only private room");
                            continue;
                        }
                        let client_id = if parsed.client_id.trim().is_empty() {
                            "ws-client".to_string()
                        } else {
                            parsed.client_id.trim().to_string()
                        };
                        let now_ms = i64::try_from(now_epoch_ms()).unwrap_or(0);
                        let clock = parsed.clock_ms.unwrap_or(now_ms);
                        if let Some(chunk) = parsed.update_base64 {
                            if let Err(err) = state
                                .crdt_hub
                                .apply_binary_update_persisted(
                                    &tenant_id, &room_id, &client_id, clock, chunk,
                                )
                                .await
                            {
                                warn!(room = %room_id, error = %err, "Failed CRDT binary WS push");
                            }
                        } else if let Some(ops) = parsed.operations {
                            let converted: Vec<CrdtLwwOp> = ops
                                .into_iter()
                                .map(|op| CrdtLwwOp {
                                    key: op.key,
                                    value: op.value,
                                    clock_ms: op.clock_ms.unwrap_or(clock),
                                    client_id: client_id.clone(),
                                    deleted: op.deleted,
                                })
                                .collect();
                            if let Err(err) = state
                                .crdt_hub
                                .apply_lww_update_persisted(
                                    &tenant_id, &room_id, &client_id, clock, converted,
                                )
                                .await
                            {
                                warn!(room = %room_id, error = %err, "Failed CRDT LWW WS push");
                            }
                        }
                    }
                }
            }
            Message::Binary(raw_bytes) => {
                if !can_write {
                    warn!(tenant = %tenant_id, room = %room_id, "Rejected unauthorized CRDT raw Yjs WS push on read-only private room");
                    continue;
                }
                let now_ms = i64::try_from(now_epoch_ms()).unwrap_or(0);
                if let Err(err) = state
                    .crdt_hub
                    .apply_raw_yjs_update_persisted(
                        &tenant_id,
                        &room_id,
                        "ws-binary",
                        now_ms,
                        raw_bytes.as_ref(),
                    )
                    .await
                {
                    warn!(room = %room_id, error = %err, "Failed CRDT raw Yjs WS push");
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    send_task.abort();
    debug!(tenant = %tenant_id, room = %room_id, "CRDT WebSocket closed");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crdt_store::MemoryCrdtSnapshotStore;
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;

    fn build_yjs_v1_insert(client_id: u8, text: &str) -> Vec<u8> {
        let doc_name = b"doc";
        let content = text.as_bytes();
        let mut out = Vec::with_capacity(9 + doc_name.len() + content.len());
        out.push(1);
        out.push(1);
        out.push(client_id & 0x7f);
        out.push(0);
        out.push(4);
        out.push(1);
        out.push(doc_name.len() as u8);
        out.extend_from_slice(doc_name);
        out.push(content.len() as u8);
        out.extend_from_slice(content);
        out.push(0);
        out
    }

    #[test]
    fn hub_applies_lww_updates_fans_out_and_compacts() {
        let hub = CrdtRoomHub::new();
        let (_snap, mut rx) = hub.subscribe("proj-1", "doc-a", 0);

        let ops = vec![CrdtLwwOp {
            key: "cursor".into(),
            value: json!({ "x": 10 }),
            clock_ms: 100,
            client_id: "u1".into(),
            deleted: false,
        }];
        let (frame, snap, receivers) = hub
            .apply_lww_update("proj-1", "doc-a", "u1", 100, ops)
            .unwrap();
        assert_eq!(frame.seq, 1);
        assert_eq!(receivers, 1);
        assert_eq!(snap.materialized["cursor"]["x"], 10);

        let delivered = rx.try_recv().unwrap();
        assert_eq!(delivered.seq, 1);
        assert_eq!(hub.list_rooms("proj-1").len(), 1);

        let compact = hub.compact_room("proj-1", "doc-a").unwrap();
        assert_eq!(compact.snapshot_seq, 1);
        assert_eq!(compact.pruned_updates, 1);
    }

    #[tokio::test]
    async fn scale_to_zero_flushes_evicts_idle_room_and_cold_start_recovers_supacloud_lite_yjs_row()
    {
        let store = MemoryCrdtSnapshotStore::new();
        // 1. Seed a raw Yjs v1 row under `realtime:doc-collab` exactly as supacloud-lite writes it!
        let lite_seed = build_yjs_v1_insert(1, "FromLite;");
        store.seed_raw("tenant-1", "realtime:doc-collab", lite_seed, 1);

        let hub = CrdtRoomHub::with_store(
            store.clone(),
            CrdtPersistenceConfig {
                debounce: Duration::from_millis(10),
                idle_evict_after: Duration::from_millis(45),
            },
        );
        assert_eq!(hub.room_count(), 0);

        // Even while scaled to zero (0 rooms in RAM), list_rooms_hydrated surfaces the persisted room!
        let listed_cold = hub.list_rooms_hydrated("tenant-1").await;
        assert_eq!(listed_cold.len(), 1);
        assert_eq!(listed_cold[0].room_id, "doc-collab");
        assert_eq!(listed_cold[0].mode, CrdtMode::BinaryBase64);

        // 2. Client subscribes -> cold-start hydrates from `realtime.crdt_snapshots` and holds lease
        let (init_snap, _rx, lease) = hub.subscribe_persisted("tenant-1", "doc-collab", 0).await;
        assert_eq!(hub.room_count(), 1);
        assert_eq!(hub.active_subscriber_count("tenant-1", "doc-collab"), 1);
        let init_yjs_b64 = init_snap.materialized["yjs_state_base64"]
            .as_str()
            .expect("recovered yjs_state_base64");
        let init_bytes = STANDARD.decode(init_yjs_b64).unwrap();
        assert!(String::from_utf8_lossy(&init_bytes).contains("FromLite;"));

        // 3. Push a new Yjs edit in realtime-gateway while subscribed; room stays warm past idle window!
        let gw_edit = STANDARD.encode(build_yjs_v1_insert(2, "FromGateway;"));
        hub.apply_binary_update_persisted("tenant-1", "doc-collab", "peer-2", 200, gw_edit)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(75)).await;
        assert_eq!(
            hub.room_count(),
            1,
            "active subscriber lease must prevent Scale-to-Zero eviction"
        );

        // 4. Last subscriber disconnects -> lease drops -> Scale-to-Zero evicts room from RAM!
        drop(lease);
        assert_eq!(hub.active_subscriber_count("tenant-1", "doc-collab"), 0);
        tokio::time::sleep(Duration::from_millis(110)).await;
        assert_eq!(
            hub.room_count(),
            0,
            "idle CRDT room must scale down to zero RAM after subscriber disconnect"
        );

        // Verify persisted row in `realtime.crdt_snapshots` is raw Yjs v1 bytea (revision = 2)
        let persisted = store
            .get_raw("tenant-1", "realtime:doc-collab")
            .expect("persisted row present");
        assert_eq!(persisted.revision, 2);
        assert_eq!(persisted.byte_length as usize, persisted.snapshot.len());
        let persisted_ascii = String::from_utf8_lossy(&persisted.snapshot);
        assert!(persisted_ascii.contains("FromLite;"));
        assert!(persisted_ascii.contains("FromGateway;"));

        // Also verify `CrdtRoomState` decodes the persisted raw Yjs v1 bytes directly!
        let mut verifier = CrdtRoomState::new("verify-doc", CrdtMode::BinaryBase64);
        verifier
            .merge_persisted_bytes(&persisted.snapshot, persisted.revision)
            .expect("persisted snapshot must be valid raw Yjs v1 bytea");
        let verified_bytes = verifier
            .encode_yjs_state_bytes()
            .expect("decoded yjs state bytes");
        let verified_ascii = String::from_utf8_lossy(&verified_bytes);
        assert!(verified_ascii.contains("FromLite;"));
        assert!(verified_ascii.contains("FromGateway;"));

        // 5. Phoenix CRDT channel join wakes the scaled-to-zero room and receives compacted bytes!
        let (replayed, phoenix_lease) = hub
            .join_phoenix_crdt_room("tenant-1", "realtime:doc-collab")
            .await;
        let replayed_bytes = replayed.expect("compacted yjs bytes replayed on Phoenix join");
        let replayed_ascii = String::from_utf8_lossy(&replayed_bytes);
        assert!(replayed_ascii.contains("FromLite;"));
        assert!(replayed_ascii.contains("FromGateway;"));
        drop(phoenix_lease);

        // 6. Epoch-fenced delete purges both RAM and `realtime.crdt_snapshots` without resurrection
        hub.apply_raw_yjs_update_persisted(
            "tenant-1",
            "realtime:doc-collab",
            "peer-3",
            300,
            &build_yjs_v1_insert(3, "Transient;"),
        )
        .await
        .unwrap();
        let deleted = hub
            .delete_room_persisted("tenant-1", "doc-collab")
            .await
            .unwrap();
        assert!(deleted);
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(hub.room_count(), 0);
        assert!(store.get_raw("tenant-1", "realtime:doc-collab").is_none());
    }

    #[tokio::test]
    async fn retention_sweeper_defaults_to_disabled_and_sweeps_aged_snapshots_while_protecting_active_rooms(
    ) {
        let store = MemoryCrdtSnapshotStore::new();
        let now = SystemTime::now();
        let fifteen_days_ago = now - Duration::from_secs(15 * 86_400);
        let twenty_days_ago = now - Duration::from_secs(20 * 86_400);

        store.seed_raw_at(
            "tenant-1",
            "realtime:stale-doc",
            build_yjs_v1_insert(1, "Stale;"),
            1,
            fifteen_days_ago,
        );
        store.seed_raw_at(
            "tenant-1",
            "realtime:fresh-doc",
            build_yjs_v1_insert(2, "Fresh;"),
            1,
            now,
        );
        store.seed_raw_at(
            "tenant-1",
            "realtime:active-open-doc",
            build_yjs_v1_insert(3, "OpenSession;"),
            1,
            twenty_days_ago,
        );

        // 1. Default crdt_snapshot_days = 0.0 (keep forever, matching supacloud-lite RetentionService)
        let default_hub = CrdtRoomHub::with_store(store.clone(), CrdtPersistenceConfig::default());
        let disabled_report = default_hub
            .sweep_expired_for_tenant("tenant-1")
            .await
            .unwrap();
        assert!(!disabled_report.enabled);
        assert_eq!(disabled_report.swept_snapshots, 0);
        assert!(store.get_raw("tenant-1", "realtime:stale-doc").is_some());

        // 2. Active crdt_snapshot_days = 7.0 sweeps stale-doc, keeps fresh-doc, AND protects active-open-doc!
        let active_hub = CrdtRoomHub::with_store_and_retention(
            store.clone(),
            CrdtPersistenceConfig {
                debounce: Duration::from_millis(10),
                idle_evict_after: Duration::from_secs(60),
            },
            CrdtRetentionConfig {
                crdt_snapshot_days: 7.0,
                sweep_interval: Duration::from_secs(3600),
            },
        );

        // Acquire an active WebSocket subscriber lease on `active-open-doc` before sweeping
        let (_snap, _rx, lease) = active_hub
            .subscribe_persisted("tenant-1", "active-open-doc", 0)
            .await;
        assert_eq!(
            active_hub.active_subscriber_count("tenant-1", "active-open-doc"),
            1
        );

        let sweep1 = active_hub
            .sweep_expired_for_tenant_with_days("tenant-1", None, now)
            .await
            .unwrap();
        assert!(sweep1.enabled);
        assert_eq!(sweep1.swept_snapshots, 1);
        assert_eq!(sweep1.swept_topics, vec!["realtime:stale-doc".to_string()]);
        assert!(store.get_raw("tenant-1", "realtime:stale-doc").is_none());
        assert!(store.get_raw("tenant-1", "realtime:fresh-doc").is_some());
        assert!(
            store
                .get_raw("tenant-1", "realtime:active-open-doc")
                .is_some(),
            "active subscriber lease must protect room snapshot from premature retention deletion"
        );

        // 3. Once subscriber disconnects and 8 days advance past last activity, sweep reaps it cleanly
        drop(lease);
        let eight_days_later = now + Duration::from_secs(8 * 86_400);
        let sweep2 = active_hub
            .sweep_expired_for_tenant_with_days("tenant-1", None, eight_days_later)
            .await
            .unwrap();
        assert_eq!(sweep2.swept_snapshots, 2);
        assert!(store
            .get_raw("tenant-1", "realtime:active-open-doc")
            .is_none());
        assert!(store.get_raw("tenant-1", "realtime:fresh-doc").is_none());
        assert_eq!(active_hub.room_count(), 0);
        assert_eq!(active_hub.swept_snapshots_total(), 3);
    }

    #[tokio::test]
    async fn background_retention_worker_sweeps_on_boot_and_interval_and_drains_cleanly() {
        let store = MemoryCrdtSnapshotStore::new();
        let registry = TenantRegistry::new(None);
        registry.register(
            crate::tenant::TenantConfig::from_registration(json!({
                "id": "t-bg",
                "jwt_secret": "bg-retention-test-secret-at-least-32-characters",
                "db_name": "postgres",
                "db_password": "pw"
            }))
            .unwrap(),
        );

        let stale_at = SystemTime::now() - Duration::from_secs(14 * 86_400);
        store.seed_raw_at(
            "t-bg",
            "realtime:boot-stale",
            build_yjs_v1_insert(1, "BootStale;"),
            1,
            stale_at,
        );

        let hub = CrdtRoomHub::with_store_and_retention(
            store.clone(),
            CrdtPersistenceConfig::default(),
            CrdtRetentionConfig {
                crdt_snapshot_days: 7.0,
                sweep_interval: Duration::from_millis(25),
            },
        );
        let worker = hub.start_retention_worker(registry);

        // Wait for boot pass
        tokio::time::sleep(Duration::from_millis(35)).await;
        assert!(store.get_raw("t-bg", "realtime:boot-stale").is_none());
        assert_eq!(hub.swept_snapshots_total(), 1);

        // Seed another aged snapshot and verify periodic tick sweeps it automatically
        store.seed_raw_at(
            "t-bg",
            "realtime:tick-stale",
            build_yjs_v1_insert(2, "TickStale;"),
            1,
            stale_at,
        );
        tokio::time::sleep(Duration::from_millis(65)).await;
        assert!(store.get_raw("t-bg", "realtime:tick-stale").is_none());
        assert_eq!(hub.swept_snapshots_total(), 2);

        worker.shutdown().await;
    }
}
