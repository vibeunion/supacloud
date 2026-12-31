//! Single-Leader PostgreSQL Logical Replication Slot Leases & 1-Hop Cluster Mesh
//! Fanout for `postgres_changes`, `ShapeStreamHub`, DB `realtime.messages`, and `CrdtRoomHub`.
//!
//! Why this coordinator exists:
//! - PostgreSQL `wal2json` logical replication slots (`supabase_realtime_<ref>`) permit
//!   **at most one active consumer** at any instant. Without coordination, `N >= 2`
//!   `realtime-gateway` replicas contend on the same slot while each replica only holds
//!   its own local WebSocket connections.
//! - [`RealtimeClusterCoordinator`] elects a single active slot holder per tenant in
//!   `public.supacloud_realtime_slot_leases` (with automatic failover on crash/expiry
//!   and voluntary release on Scale-to-Zero `IdleStandby`), keeps the leader awake while
//!   any follower replica reports subscriber demand (`MeshChannel::RealtimeCdcDemand`),
//!   and fans out every RLS-evaluated WAL event, local-first Shape mutation, DB broadcast,
//!   and `/realtime/v1/crdt/{tenant}/{room}` delta in 1-hop over [`PeerMeshNode`].
//! - **Single-Node Zero Tax**: When no `RealtimeClusterCoordinator` is attached (or
//!   `mesh.is_single_node()`), zero extra serialization or network traffic occurs.

use crate::broadcast::{ChannelHub, TableInvalidationTick};
use crate::crdt::CrdtRoomHub;
use crate::protocol::PhoenixV2Message;
use crate::shape_cdc::WalTableMutation;
use crate::shape_stream::ShapeStreamHub;
use bytes::Bytes;
use dashmap::DashMap;
use deadpool_postgres::Pool;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use supacloud_realtime_core::crdt::CrdtLwwOp;
use supacloud_runtime_core::cluster_mesh::{BoxFuture, MeshChannel, PeerMeshNode};
use supacloud_runtime_core::security::system_time_to_ms;

/// Default per-tenant WAL slot leader lease duration (10 seconds; renewed every 3 seconds).
pub const DEFAULT_SLOT_LEASE_TTL_MS: u64 = 10_000;
/// Remote follower demand keepalive window (15 seconds).
pub const REMOTE_DEMAND_TTL_MS: u64 = 15_000;

pub const ENSURE_REALTIME_SLOT_LEASES_SQL: &str = "
CREATE TABLE IF NOT EXISTS public.supacloud_realtime_slot_leases (
    tenant_id TEXT PRIMARY KEY,
    holder_node_id TEXT NOT NULL,
    epoch BIGINT NOT NULL DEFAULT 1,
    lease_until_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_supacloud_realtime_slot_leases_until
    ON public.supacloud_realtime_slot_leases (lease_until_ms);
";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlotLeaseRecord {
    pub tenant_id: String,
    pub holder_node_id: String,
    pub epoch: u64,
    pub lease_until_ms: u64,
}

pub trait SlotLeaseStore: Send + Sync {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), String>>;

    /// Atomically acquires or renews the WAL replication slot lease for `tenant_id`
    /// on behalf of `node_id`. Returns `Ok(true)` iff `node_id` now owns the active lease.
    fn try_acquire_or_renew<'a>(
        &'a self,
        tenant_id: &'a str,
        node_id: &'a str,
        now_ms: u64,
        ttl_ms: u64,
    ) -> BoxFuture<'a, Result<bool, String>>;

    /// Voluntarily releases the lease if currently held by `node_id` (e.g. on
    /// graceful shutdown or Scale-to-Zero `IdleStandby`).
    fn release<'a>(
        &'a self,
        tenant_id: &'a str,
        node_id: &'a str,
    ) -> BoxFuture<'a, Result<bool, String>>;

    /// Atomically releases all WAL replication slot leases owned by `node_id` during
    /// graceful shutdown / rolling upgrade drain, returning the released `tenant_id`s.
    fn release_all_for_node<'a>(
        &'a self,
        node_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        let _ = node_id;
        Box::pin(async { Ok(Vec::new()) })
    }
}

/// PostgreSQL 19 implementation of [`SlotLeaseStore`].
pub struct PostgresSlotLeaseStore {
    pool: Pool,
    schema_ready: std::sync::atomic::AtomicBool,
}

impl PostgresSlotLeaseStore {
    pub fn new(pool: Pool) -> Arc<Self> {
        Arc::new(Self {
            pool,
            schema_ready: std::sync::atomic::AtomicBool::new(false),
        })
    }
}

impl SlotLeaseStore for PostgresSlotLeaseStore {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            if self.schema_ready.load(Ordering::Acquire) {
                return Ok(());
            }
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("slot lease PG checkout failed: {e}"))?;
            client
                .batch_execute(ENSURE_REALTIME_SLOT_LEASES_SQL)
                .await
                .map_err(|e| format!("ensure supacloud_realtime_slot_leases failed: {e}"))?;
            self.schema_ready.store(true, Ordering::Release);
            Ok(())
        })
    }

    fn try_acquire_or_renew<'a>(
        &'a self,
        tenant_id: &'a str,
        node_id: &'a str,
        now_ms: u64,
        ttl_ms: u64,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            self.ensure_schema().await?;
            let now_i64 = i64::try_from(now_ms).unwrap_or(i64::MAX);
            let until_i64 = i64::try_from(now_ms.saturating_add(ttl_ms)).unwrap_or(i64::MAX);
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("slot lease PG checkout failed: {e}"))?;
            let updated = client
                .execute(
                    "INSERT INTO public.supacloud_realtime_slot_leases
                        (tenant_id, holder_node_id, epoch, lease_until_ms, updated_at_ms)
                     VALUES ($1, $2, 1, $3, $4)
                     ON CONFLICT (tenant_id) DO UPDATE SET
                        holder_node_id = EXCLUDED.holder_node_id,
                        epoch = CASE
                            WHEN public.supacloud_realtime_slot_leases.holder_node_id = EXCLUDED.holder_node_id
                            THEN public.supacloud_realtime_slot_leases.epoch
                            ELSE public.supacloud_realtime_slot_leases.epoch + 1
                        END,
                        lease_until_ms = EXCLUDED.lease_until_ms,
                        updated_at_ms = EXCLUDED.updated_at_ms
                     WHERE public.supacloud_realtime_slot_leases.holder_node_id = EXCLUDED.holder_node_id
                        OR public.supacloud_realtime_slot_leases.lease_until_ms <= $4",
                    &[&tenant_id, &node_id, &until_i64, &now_i64],
                )
                .await
                .map_err(|e| format!("slot lease CAS failed: {e}"))?;
            Ok(updated > 0)
        })
    }

    fn release<'a>(
        &'a self,
        tenant_id: &'a str,
        node_id: &'a str,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            if !self.schema_ready.load(Ordering::Acquire) {
                return Ok(false);
            }
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("slot lease PG checkout failed: {e}"))?;
            let deleted = client
                .execute(
                    "DELETE FROM public.supacloud_realtime_slot_leases
                     WHERE tenant_id = $1 AND holder_node_id = $2",
                    &[&tenant_id, &node_id],
                )
                .await
                .map_err(|e| format!("slot lease release failed: {e}"))?;
            Ok(deleted > 0)
        })
    }

    fn release_all_for_node<'a>(
        &'a self,
        node_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            if !self.schema_ready.load(Ordering::Acquire) {
                return Ok(Vec::new());
            }
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("slot lease PG checkout failed: {e}"))?;
            let rows = client
                .query(
                    "DELETE FROM public.supacloud_realtime_slot_leases
                     WHERE holder_node_id = $1
                     RETURNING tenant_id",
                    &[&node_id],
                )
                .await
                .map_err(|e| format!("slot lease drain release_all failed: {e}"))?;
            Ok(rows.into_iter().map(|r| r.get::<_, String>(0)).collect())
        })
    }
}

/// Deterministic in-memory [`SlotLeaseStore`] for multi-node cluster unit/integration tests.
#[derive(Default)]
pub struct InMemorySlotLeaseStore {
    leases: DashMap<String, SlotLeaseRecord>,
}

impl InMemorySlotLeaseStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn holder(&self, tenant_id: &str, now_ms: u64) -> Option<String> {
        self.leases
            .get(tenant_id)
            .and_then(|entry| (entry.lease_until_ms > now_ms).then(|| entry.holder_node_id.clone()))
    }
}

impl SlotLeaseStore for InMemorySlotLeaseStore {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn try_acquire_or_renew<'a>(
        &'a self,
        tenant_id: &'a str,
        node_id: &'a str,
        now_ms: u64,
        ttl_ms: u64,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            let until = now_ms.saturating_add(ttl_ms);
            let mut acquired = false;
            self.leases
                .entry(tenant_id.to_owned())
                .and_modify(|rec| {
                    if rec.holder_node_id == node_id {
                        rec.lease_until_ms = until;
                        acquired = true;
                    } else if rec.lease_until_ms <= now_ms {
                        rec.holder_node_id = node_id.to_owned();
                        rec.epoch += 1;
                        rec.lease_until_ms = until;
                        acquired = true;
                    }
                })
                .or_insert_with(|| {
                    acquired = true;
                    SlotLeaseRecord {
                        tenant_id: tenant_id.to_owned(),
                        holder_node_id: node_id.to_owned(),
                        epoch: 1,
                        lease_until_ms: until,
                    }
                });
            Ok(acquired)
        })
    }

    fn release<'a>(
        &'a self,
        tenant_id: &'a str,
        node_id: &'a str,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            Ok(self
                .leases
                .remove_if(tenant_id, |_, rec| rec.holder_node_id == node_id)
                .is_some())
        })
    }

    fn release_all_for_node<'a>(
        &'a self,
        node_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            let owned: Vec<String> = self
                .leases
                .iter()
                .filter(|e| e.value().holder_node_id == node_id)
                .map(|e| e.key().clone())
                .collect();
            let mut released = Vec::with_capacity(owned.len());
            for tid in owned {
                if self
                    .leases
                    .remove_if(&tid, |_, rec| rec.holder_node_id == node_id)
                    .is_some()
                {
                    released.push(tid);
                }
            }
            Ok(released)
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RealtimeCdcMeshPayload {
    TableInvalidation {
        tick: TableInvalidationTick,
    },
    ShapeMutation {
        mutation: WalTableMutation,
    },
    ShapeWal {
        wal: Value,
    },
    ShapeCatalogInvalidate,
    DbBroadcast {
        full_topic: String,
        event: String,
        payload: Value,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RealtimeCrdtMeshPayload {
    LwwOps {
        room_id: String,
        client_id: String,
        clock_ms: i64,
        ops: Vec<CrdtLwwOp>,
    },
    BinaryBase64 {
        room_id: String,
        client_id: String,
        clock_ms: i64,
        update_base64: String,
    },
    RawYjs {
        room_id: String,
        client_id: String,
        clock_ms: i64,
        raw_yjs: Vec<u8>,
    },
    DeleteRoom {
        room_id: String,
    },
}

type LeaderWakeFn = Arc<dyn Fn(&str) + Send + Sync>;

pub struct RealtimeClusterCoordinator {
    mesh: Arc<PeerMeshNode>,
    lease_store: Arc<dyn SlotLeaseStore>,
    lease_ttl_ms: u64,
    remote_demand_until_ms: DashMap<String, u64>,
    leader_wake_hook: RwLock<Option<LeaderWakeFn>>,
    draining: std::sync::atomic::AtomicBool,
    cdc_frames_relayed: AtomicU64,
    crdt_frames_relayed: AtomicU64,
}

impl RealtimeClusterCoordinator {
    pub fn attach(
        mesh: Arc<PeerMeshNode>,
        lease_store: Arc<dyn SlotLeaseStore>,
        hub: Arc<ChannelHub>,
        shape_hub: Option<Arc<ShapeStreamHub>>,
        crdt_hub: Option<Arc<CrdtRoomHub>>,
    ) -> Arc<Self> {
        Self::attach_with_ttl(
            mesh,
            lease_store,
            DEFAULT_SLOT_LEASE_TTL_MS,
            hub,
            shape_hub,
            crdt_hub,
        )
    }

    pub fn attach_with_ttl(
        mesh: Arc<PeerMeshNode>,
        lease_store: Arc<dyn SlotLeaseStore>,
        lease_ttl_ms: u64,
        hub: Arc<ChannelHub>,
        shape_hub: Option<Arc<ShapeStreamHub>>,
        crdt_hub: Option<Arc<CrdtRoomHub>>,
    ) -> Arc<Self> {
        let coord = Arc::new(Self {
            mesh: Arc::clone(&mesh),
            lease_store,
            lease_ttl_ms: lease_ttl_ms.max(500),
            remote_demand_until_ms: DashMap::new(),
            leader_wake_hook: RwLock::new(None),
            draining: std::sync::atomic::AtomicBool::new(false),
            cdc_frames_relayed: AtomicU64::new(0),
            crdt_frames_relayed: AtomicU64::new(0),
        });

        if let Some(ref crdt) = crdt_hub {
            let weak_coord = Arc::downgrade(&coord);
            crdt.set_mesh_relay_hook(Arc::new(move |tenant_id, payload| {
                if let Some(c) = weak_coord.upgrade() {
                    c.relay_crdt_payload(tenant_id, payload);
                }
            }));
        }

        let weak_rx = Arc::downgrade(&coord);
        let hub_rx = Arc::clone(&hub);
        let shape_rx = shape_hub;
        let crdt_rx = crdt_hub;
        mesh.on_receive(move |env| {
            let Some(tenant_id) = env.tenant_id.as_deref() else {
                return;
            };
            match env.channel {
                MeshChannel::RealtimeCdcDemand => {
                    let Some(this) = weak_rx.upgrade() else {
                        return;
                    };
                    let now_ms = system_time_to_ms(std::time::SystemTime::now());
                    this.remote_demand_until_ms.insert(
                        tenant_id.to_owned(),
                        now_ms.saturating_add(REMOTE_DEMAND_TTL_MS),
                    );
                    let wake = this.leader_wake_hook.read().clone();
                    if let Some(cb) = wake {
                        cb(tenant_id);
                    }
                }
                MeshChannel::RealtimeSlotHandoff => {
                    let Some(this) = weak_rx.upgrade() else {
                        return;
                    };
                    if this.is_draining() {
                        return;
                    }
                    let wake = this.leader_wake_hook.read().clone();
                    if let Some(cb) = wake {
                        cb(tenant_id);
                    }
                }
                MeshChannel::RealtimeCdc => {
                    let Ok(decoded) =
                        serde_json::from_slice::<RealtimeCdcMeshPayload>(&env.payload)
                    else {
                        return;
                    };
                    match decoded {
                        RealtimeCdcMeshPayload::TableInvalidation { tick } => {
                            hub_rx.dispatch_table_invalidation(tenant_id, &tick);
                        }
                        RealtimeCdcMeshPayload::ShapeMutation { mutation } => {
                            if let Some(ref sh) = shape_rx {
                                let sh_clone = Arc::clone(sh);
                                let tid = tenant_id.to_owned();
                                tokio::spawn(async move {
                                    let _ = sh_clone.ingest_remote_mutation(&tid, &mutation).await;
                                });
                            }
                        }
                        RealtimeCdcMeshPayload::ShapeWal { wal } => {
                            if let Some(ref sh) = shape_rx {
                                let sh_clone = Arc::clone(sh);
                                let tid = tenant_id.to_owned();
                                tokio::spawn(async move {
                                    let _ = sh_clone.ingest_remote_wal_change(&tid, &wal).await;
                                });
                            }
                        }
                        RealtimeCdcMeshPayload::ShapeCatalogInvalidate => {
                            if let Some(ref sh) = shape_rx {
                                sh.invalidate_tenant_catalog_cache(tenant_id);
                            }
                        }
                        RealtimeCdcMeshPayload::DbBroadcast {
                            full_topic,
                            event,
                            payload,
                        } => {
                            hub_rx.send_to_topic(
                                tenant_id,
                                &full_topic,
                                None,
                                PhoenixV2Message::broadcast(
                                    full_topic.clone(),
                                    json!({
                                        "type": "broadcast",
                                        "event": event,
                                        "payload": payload,
                                    }),
                                ),
                            );
                        }
                    }
                }
                MeshChannel::RealtimeCrdt => {
                    let Some(ref crdt) = crdt_rx else {
                        return;
                    };
                    let Ok(decoded) =
                        serde_json::from_slice::<RealtimeCrdtMeshPayload>(&env.payload)
                    else {
                        return;
                    };
                    let crdt_clone = Arc::clone(crdt);
                    let tid = tenant_id.to_owned();
                    tokio::spawn(async move {
                        crdt_clone.apply_remote_mesh_payload(&tid, decoded).await;
                    });
                }
                _ => {}
            }
        });

        coord
    }

    pub fn node_id(&self) -> &str {
        self.mesh.node_id()
    }

    pub fn lease_ttl_ms(&self) -> u64 {
        self.lease_ttl_ms
    }

    pub fn set_leader_wake_hook(&self, hook: LeaderWakeFn) {
        *self.leader_wake_hook.write() = Some(hook);
    }

    pub fn has_remote_demand(&self, tenant_id: &str) -> bool {
        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        self.remote_demand_until_ms
            .get(tenant_id)
            .is_some_and(|until| *until.value() > now_ms)
    }

    pub fn signal_remote_demand(&self, tenant_id: &str) -> usize {
        if self.mesh.is_single_node() {
            return 0;
        }
        self.mesh.broadcast(
            MeshChannel::RealtimeCdcDemand,
            Some(tenant_id),
            "cdc:demand",
            Bytes::from_static(b"1"),
        )
    }

    pub fn is_draining(&self) -> bool {
        self.draining.load(Ordering::Acquire)
    }

    pub async fn try_acquire_slot_lease(&self, tenant_id: &str) -> Result<bool, String> {
        if self.is_draining() {
            return Ok(false);
        }
        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        self.lease_store
            .try_acquire_or_renew(tenant_id, self.mesh.node_id(), now_ms, self.lease_ttl_ms)
            .await
    }

    pub async fn release_slot_lease(&self, tenant_id: &str) -> Result<bool, String> {
        self.lease_store
            .release(tenant_id, self.mesh.node_id())
            .await
    }

    /// Marks this node as draining, releases all owned WAL replication slot leases in one
    /// atomic store call, and wakes same-region follower replicas first in 1-hop (`< 100ms`
    /// rolling upgrade failover with automatic cross-region fallback when no same-region
    /// peer is connected).
    pub async fn drain_and_handoff_all(&self) -> Vec<String> {
        self.draining.store(true, Ordering::Release);
        let released = self
            .lease_store
            .release_all_for_node(self.mesh.node_id())
            .await
            .unwrap_or_default();
        if !self.mesh.is_single_node() {
            for tenant_id in &released {
                self.mesh.broadcast_prefer_region(
                    None,
                    MeshChannel::RealtimeSlotHandoff,
                    Some(tenant_id.as_str()),
                    "slot:handoff",
                    Bytes::from_static(b"drain"),
                );
            }
        }
        released
    }

    pub fn relay_table_invalidation(&self, tenant_id: &str, tick: &TableInvalidationTick) -> usize {
        if self.mesh.is_single_node() {
            return 0;
        }
        let payload = RealtimeCdcMeshPayload::TableInvalidation { tick: tick.clone() };
        self.broadcast_cdc_payload(tenant_id, "cdc:table_invalidation", &payload)
    }

    pub fn relay_shape_mutation(&self, tenant_id: &str, mutation: &WalTableMutation) -> usize {
        if self.mesh.is_single_node() {
            return 0;
        }
        let payload = RealtimeCdcMeshPayload::ShapeMutation {
            mutation: mutation.clone(),
        };
        self.broadcast_cdc_payload(tenant_id, "cdc:shape_mutation", &payload)
    }

    pub fn relay_shape_wal(&self, tenant_id: &str, wal: &Value) -> usize {
        if self.mesh.is_single_node() {
            return 0;
        }
        let payload = RealtimeCdcMeshPayload::ShapeWal { wal: wal.clone() };
        self.broadcast_cdc_payload(tenant_id, "cdc:shape_wal", &payload)
    }

    pub fn relay_shape_catalog_invalidate(&self, tenant_id: &str) -> usize {
        if self.mesh.is_single_node() {
            return 0;
        }
        self.broadcast_cdc_payload(
            tenant_id,
            "cdc:shape_catalog",
            &RealtimeCdcMeshPayload::ShapeCatalogInvalidate,
        )
    }

    pub fn relay_db_broadcast(
        &self,
        tenant_id: &str,
        full_topic: &str,
        event: &str,
        payload: &Value,
    ) -> usize {
        if self.mesh.is_single_node() {
            return 0;
        }
        let msg = RealtimeCdcMeshPayload::DbBroadcast {
            full_topic: full_topic.to_owned(),
            event: event.to_owned(),
            payload: payload.clone(),
        };
        self.broadcast_cdc_payload(tenant_id, full_topic, &msg)
    }

    fn broadcast_cdc_payload(
        &self,
        tenant_id: &str,
        topic: &str,
        payload: &RealtimeCdcMeshPayload,
    ) -> usize {
        let Ok(bytes) = serde_json::to_vec(payload) else {
            return 0;
        };
        let sent = self.mesh.broadcast(
            MeshChannel::RealtimeCdc,
            Some(tenant_id),
            topic,
            Bytes::from(bytes),
        );
        if sent > 0 {
            self.cdc_frames_relayed
                .fetch_add(sent as u64, Ordering::Relaxed);
        }
        sent
    }

    pub fn relay_crdt_payload(&self, tenant_id: &str, payload: &RealtimeCrdtMeshPayload) -> usize {
        if self.mesh.is_single_node() {
            return 0;
        }
        let Ok(bytes) = serde_json::to_vec(payload) else {
            return 0;
        };
        let sent = self.mesh.broadcast(
            MeshChannel::RealtimeCrdt,
            Some(tenant_id),
            "crdt:delta",
            Bytes::from(bytes),
        );
        if sent > 0 {
            self.crdt_frames_relayed
                .fetch_add(sent as u64, Ordering::Relaxed);
        }
        sent
    }

    pub fn relay_stats(&self) -> (u64, u64) {
        (
            self.cdc_frames_relayed.load(Ordering::Relaxed),
            self.crdt_frames_relayed.load(Ordering::Relaxed),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broadcast::{TopicSubscriptionConfig, CONN_OUTBOX_CAPACITY};
    use crate::crdt::CrdtPersistenceConfig;
    use crate::crdt_store::MemoryCrdtSnapshotStore;
    use crate::shape_store::MemoryShapeStreamStore;
    use crate::shape_stream::{ShapeDefinition, ShapePersistenceConfig};
    use std::collections::HashMap;
    use std::time::Duration;
    use tokio::sync::mpsc;

    fn default_sub_cfg() -> TopicSubscriptionConfig {
        TopicSubscriptionConfig {
            join_ref: Some("1".into()),
            broadcast_self: false,
            broadcast_ack: false,
            presence_enabled: false,
            presence_key: None,
            crdt_enabled: false,
            crdt_lease: None,
            private: false,
            can_broadcast: true,
        }
    }

    #[tokio::test]
    async fn single_leader_slot_lease_enforces_exclusivity_failover_and_1hop_cdc_shape_crdt_fanout()
    {
        let secret = b"realtime-cluster-cdc-secret-32b!";
        let mesh_a = PeerMeshNode::new("rt-a", "realtime-gateway", "10.0.0.1:9460", secret);
        let mesh_b = PeerMeshNode::new("rt-b", "realtime-gateway", "10.0.0.2:9460", secret);
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_b);

        let lease_store = InMemorySlotLeaseStore::new();
        let crdt_store = MemoryCrdtSnapshotStore::new();
        let shape_store = MemoryShapeStreamStore::new();

        let hub_a = ChannelHub::new();
        let hub_b = ChannelHub::new();
        let shape_a =
            ShapeStreamHub::with_store(shape_store.clone(), ShapePersistenceConfig::default());
        let shape_b =
            ShapeStreamHub::with_store(shape_store.clone(), ShapePersistenceConfig::default());
        let crdt_a = CrdtRoomHub::with_store(crdt_store.clone(), CrdtPersistenceConfig::default());
        let crdt_b = CrdtRoomHub::with_store(crdt_store.clone(), CrdtPersistenceConfig::default());

        let coord_a = RealtimeClusterCoordinator::attach_with_ttl(
            mesh_a.clone(),
            lease_store.clone(),
            1_000,
            hub_a.clone(),
            Some(shape_a.clone()),
            Some(crdt_a.clone()),
        );
        let coord_b = RealtimeClusterCoordinator::attach_with_ttl(
            mesh_b.clone(),
            lease_store.clone(),
            1_000,
            hub_b.clone(),
            Some(shape_b.clone()),
            Some(crdt_b.clone()),
        );

        // 1. Slot lease exclusivity + voluntary standby release + crash expiry takeover
        assert!(lease_store
            .try_acquire_or_renew("proj_1", "rt-a", 1_000, 1_000)
            .await
            .unwrap());
        assert!(
            !lease_store
                .try_acquire_or_renew("proj_1", "rt-b", 1_200, 1_000)
                .await
                .unwrap(),
            "follower rt-b must NOT steal active WAL slot lease from rt-a"
        );
        // After t = 2_001ms (lease expired), rt-b cleanly takes over!
        assert!(lease_store
            .try_acquire_or_renew("proj_1", "rt-b", 2_001, 1_000)
            .await
            .unwrap());
        // Voluntary release on Scale-to-Zero standby lets rt-a acquire immediately
        assert!(lease_store.release("proj_1", "rt-b").await.unwrap());
        assert!(lease_store
            .try_acquire_or_renew("proj_1", "rt-a", 2_100, 1_000)
            .await
            .unwrap());

        // 2. Follower demand signal keeps leader informed
        assert!(!coord_a.has_remote_demand("proj_1"));
        assert_eq!(coord_b.signal_remote_demand("proj_1"), 1);
        for _ in 0..30 {
            if coord_a.has_remote_demand("proj_1") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(coord_a.has_remote_demand("proj_1"));

        // 3. 1-hop `table_invalidated` broadcast fanout: Leader Node A streams WAL -> subscriber on Node B receives tick!
        let (tx_b, mut rx_b) = mpsc::channel(CONN_OUTBOX_CAPACITY);
        hub_b.add_connection(
            "conn_b1".into(),
            "proj_1".into(),
            "authenticated".into(),
            tx_b,
        );
        hub_b.subscribe(
            "conn_b1",
            "proj_1",
            "realtime:invalidation:public:orders",
            default_sub_cfg(),
        );

        let tick = TableInvalidationTick {
            schema: "public".into(),
            table: "orders".into(),
            op: "INSERT".into(),
            lsn: "0/1234".into(),
            commit_ts_ms: 1_767_139_200_000,
        };
        hub_a.dispatch_table_invalidation("proj_1", &tick);
        coord_a.relay_table_invalidation("proj_1", &tick);

        let delivered_tick = tokio::time::timeout(Duration::from_secs(1), rx_b.recv())
            .await
            .expect("node B invalidation timeout")
            .expect("node B invalidation msg");
        assert_eq!(delivered_tick.event, "broadcast");
        assert_eq!(delivered_tick.payload["event"], "table_invalidated");
        assert_eq!(delivered_tick.payload["payload"]["table"], "orders");
        assert_eq!(delivered_tick.payload["payload"]["lsn"], "0/1234");

        // 4. 1-hop `ShapeStreamHub` mutation fanout: shape registered on Node A, WS subscriber on Node B!
        shape_a
            .register_shape_persisted(ShapeDefinition {
                tenant_id: "proj_1".into(),
                shape_key: "live-orders".into(),
                schema: "public".into(),
                table: "orders".into(),
                where_eq: HashMap::new(),
                columns: vec!["id".into(), "total".into()],
                max_buffer: 64,
            })
            .await;
        coord_a.relay_shape_catalog_invalidate("proj_1");
        let (_off_b, _back_b, _gap_b, mut shape_rx_b, _shape_lease_b) = shape_b
            .subscribe_persisted("proj_1", "live-orders", 0)
            .await;

        let mutation = WalTableMutation {
            schema: "public".into(),
            table: "orders".into(),
            kind: crate::shape_cdc::WalMutationKind::Insert,
            key: "88".into(),
            new_record: json!({"id": 88, "total": 1990, "internal_note": "strip-me"}),
            old_record: json!({}),
            pk_columns: vec!["id".into()],
            ts_ms: 1_767_139_200_000,
            lsn_u64: Some(0x1234),
        };
        shape_a.ingest_mutation("proj_1", &mutation).await.unwrap();
        coord_a.relay_shape_mutation("proj_1", &mutation);

        let shape_ev_b = tokio::time::timeout(Duration::from_secs(1), shape_rx_b.recv())
            .await
            .expect("node B shape timeout")
            .expect("node B shape event");
        assert_eq!(shape_ev_b.op, "insert");
        assert_eq!(shape_ev_b.key, "88");
        assert_eq!(shape_ev_b.record, json!({"id": 88, "total": 1990}));

        // 5. 1-hop `/realtime/v1/crdt/{tenant}/{room}` live delta sync across Node A & Node B!
        let (_snap_b, mut crdt_rx_b, _crdt_lease_b) =
            crdt_b.subscribe_persisted("proj_1", "board-1", 0).await;

        crdt_a
            .apply_lww_update_persisted(
                "proj_1",
                "board-1",
                "alice",
                500,
                vec![CrdtLwwOp {
                    key: "sticky-1".into(),
                    value: json!({"text": "Zero-Middleware Cluster!"}),
                    clock_ms: 500,
                    client_id: "alice".into(),
                    deleted: false,
                }],
            )
            .await
            .unwrap();

        let crdt_delta_b = tokio::time::timeout(Duration::from_secs(1), crdt_rx_b.recv())
            .await
            .expect("node B crdt timeout")
            .expect("node B crdt delta");
        assert_eq!(crdt_delta_b.client_id, "alice");
        let snap_on_b = crdt_b
            .get_room_snapshot_hydrated("proj_1", "board-1", 0)
            .await;
        assert_eq!(
            snap_on_b.materialized["sticky-1"]["text"],
            "Zero-Middleware Cluster!"
        );
        // Zero echo loop back from Node B!
        assert_eq!(coord_b.relay_stats().1, 0);
    }

    #[tokio::test]
    async fn graceful_sigterm_drain_releases_leases_and_triggers_sub_100ms_follower_takeover() {
        let secret = b"realtime-graceful-drain-secret!!";
        let mesh_a = PeerMeshNode::new("rt-drain-a", "realtime-gateway", "10.0.0.1:9462", secret);
        let mesh_b = PeerMeshNode::new("rt-drain-b", "realtime-gateway", "10.0.0.2:9462", secret);
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_b);

        let lease_store = InMemorySlotLeaseStore::new();
        let coord_a = RealtimeClusterCoordinator::attach_with_ttl(
            mesh_a,
            lease_store.clone(),
            10_000, // Long 10s TTL to prove takeover does NOT wait for TTL expiry!
            ChannelHub::new(),
            None,
            None,
        );
        let coord_b = RealtimeClusterCoordinator::attach_with_ttl(
            mesh_b,
            lease_store.clone(),
            10_000,
            ChannelHub::new(),
            None,
            None,
        );

        let notify_b = Arc::new(tokio::sync::Notify::new());
        let notify_b_hook = Arc::clone(&notify_b);
        let coord_b_for_hook = Arc::clone(&coord_b);
        coord_b.set_leader_wake_hook(Arc::new(move |tenant_id: &str| {
            let cb = Arc::clone(&coord_b_for_hook);
            let nb = Arc::clone(&notify_b_hook);
            let tid = tenant_id.to_owned();
            tokio::spawn(async move {
                if cb.try_acquire_slot_lease(&tid).await == Ok(true) {
                    nb.notify_one();
                }
            });
        }));

        assert!(coord_a
            .try_acquire_slot_lease("proj_rolling")
            .await
            .unwrap());
        assert!(!coord_b
            .try_acquire_slot_lease("proj_rolling")
            .await
            .unwrap());

        let started = std::time::Instant::now();
        let released = coord_a.drain_and_handoff_all().await;
        assert_eq!(released, vec!["proj_rolling".to_owned()]);
        assert!(coord_a.is_draining());
        assert!(!coord_a
            .try_acquire_slot_lease("proj_rolling")
            .await
            .unwrap());

        tokio::time::timeout(Duration::from_millis(100), notify_b.notified())
            .await
            .expect("follower must take over WAL slot lease in < 100ms on graceful drain");
        assert!(started.elapsed() < Duration::from_millis(100));
        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        assert_eq!(
            lease_store.holder("proj_rolling", now_ms).as_deref(),
            Some("rt-drain-b")
        );
    }

    #[tokio::test]
    async fn regional_sigterm_drain_hands_off_wal_slot_to_same_region_peer_before_remote_region() {
        let secret = b"realtime-regional-drain-secret!!";
        let tokyo_1 = PeerMeshNode::new_with_region(
            "rt-tokyo-1",
            "realtime-gateway",
            "10.1.0.1:9462",
            Some("ap-northeast-1"),
            secret,
        );
        let tokyo_2 = PeerMeshNode::new_with_region(
            "rt-tokyo-2",
            "realtime-gateway",
            "10.1.0.2:9462",
            Some("ap-northeast-1"),
            secret,
        );
        let frankfurt_1 = PeerMeshNode::new_with_region(
            "rt-fra-1",
            "realtime-gateway",
            "10.2.0.1:9462",
            Some("eu-central-1"),
            secret,
        );
        PeerMeshNode::connect_duplex_pair(&tokyo_1, &tokyo_2);
        PeerMeshNode::connect_duplex_pair(&tokyo_1, &frankfurt_1);
        PeerMeshNode::connect_duplex_pair(&tokyo_2, &frankfurt_1);

        let lease_store = InMemorySlotLeaseStore::new();
        let coord_tokyo_1 = RealtimeClusterCoordinator::attach_with_ttl(
            tokyo_1,
            lease_store.clone(),
            10_000,
            ChannelHub::new(),
            None,
            None,
        );
        let coord_tokyo_2 = RealtimeClusterCoordinator::attach_with_ttl(
            tokyo_2,
            lease_store.clone(),
            10_000,
            ChannelHub::new(),
            None,
            None,
        );
        let coord_fra_1 = RealtimeClusterCoordinator::attach_with_ttl(
            frankfurt_1,
            lease_store.clone(),
            10_000,
            ChannelHub::new(),
            None,
            None,
        );

        let notify_tokyo_2 = Arc::new(tokio::sync::Notify::new());
        let nt2 = Arc::clone(&notify_tokyo_2);
        let ct2 = Arc::clone(&coord_tokyo_2);
        coord_tokyo_2.set_leader_wake_hook(Arc::new(move |tid: &str| {
            let c = Arc::clone(&ct2);
            let n = Arc::clone(&nt2);
            let tenant = tid.to_owned();
            tokio::spawn(async move {
                if c.try_acquire_slot_lease(&tenant).await == Ok(true) {
                    n.notify_one();
                }
            });
        }));

        let fra_woken = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let fw = Arc::clone(&fra_woken);
        coord_fra_1.set_leader_wake_hook(Arc::new(move |_tid: &str| {
            fw.store(true, Ordering::Release);
        }));

        assert!(coord_tokyo_1
            .try_acquire_slot_lease("proj_tokyo")
            .await
            .unwrap());
        let released = coord_tokyo_1.drain_and_handoff_all().await;
        assert_eq!(released, vec!["proj_tokyo".to_owned()]);

        tokio::time::timeout(Duration::from_millis(100), notify_tokyo_2.notified())
            .await
            .expect("same-region peer rt-tokyo-2 must take over WAL slot in < 100ms");
        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        assert_eq!(
            lease_store.holder("proj_tokyo", now_ms).as_deref(),
            Some("rt-tokyo-2")
        );
        assert!(
            !fra_woken.load(Ordering::Acquire),
            "remote region peer must not be woken when a healthy same-region peer takes over"
        );
    }
}
