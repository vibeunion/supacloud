//! PostgreSQL 19 Causal LSN Read-Your-Writes Fence & Read-Replica Lag Tracker.
//!
//! Replaces blind timer-only primary stickiness with lock-free causal LSN fencing:
//! - Parses and formats canonical PostgreSQL `pg_lsn` positions (`"X/YYYYYYYY"` <-> `u64`).
//! - Tracks per-tenant latest committed primary write LSNs across distributed
//!   `data-gateway` replicas in 1-hop via [`MeshChannel::CausalWriteLsn`] (with an
//!   `O(1)` atomic short-circuit in single-node mode).
//! - Samples the read replica's `pg_last_wal_replay_lsn()` with bounded staleness
//!   caching (`50ms` default) so hot-path `GET`/`HEAD` REST & read-only GraphQL
//!   requests execute zero extra SQL queries on cache hit.
//! - Routes read requests to the read replica immediately once
//!   `replica_replay_lsn >= max(client_min_lsn, tenant_write_lsn)`, and falls back
//!   to Primary whenever the replica lags behind the required LSN.

use crate::cluster_mesh::{MeshChannel, PeerMeshNode};
use bytes::Bytes;
use dashmap::DashMap;
use deadpool_postgres::Pool;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// Parses a PostgreSQL `pg_lsn` string (`"X/YYYYYYYY"`, 1..=8 hex digits per half) into a `u64`.
pub fn parse_pg_lsn(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    let (hi_str, lo_str) = trimmed.split_once('/')?;
    if hi_str.is_empty() || hi_str.len() > 8 || lo_str.is_empty() || lo_str.len() > 8 {
        return None;
    }
    let hi = u64::from_str_radix(hi_str, 16).ok()?;
    let lo = u64::from_str_radix(lo_str, 16).ok()?;
    Some((hi << 32) | lo)
}

/// Formats a `u64` WAL position back into canonical PostgreSQL `pg_lsn` text (`"X/Y"`).
pub fn format_pg_lsn(lsn: u64) -> String {
    let hi = lsn >> 32;
    let lo = lsn & 0xFFFF_FFFF;
    format!("{hi:X}/{lo:X}")
}

/// Computes `primary_lsn.saturating_sub(replay_lsn)` in bytes when both strings are valid `pg_lsn`s.
pub fn lsn_lag_bytes(primary_lsn: &str, replay_lsn: &str) -> Option<u64> {
    let p = parse_pg_lsn(primary_lsn)?;
    let r = parse_pg_lsn(replay_lsn)?;
    Some(p.saturating_sub(r))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CausalReadRoute {
    /// No active un-expired write fence and no client `x-supacloud-min-lsn` — safe to use replica.
    Replica,
    /// Replica WAL replay has caught up to or passed `required_lsn` — safe to use replica!
    ReplicaCausalVerified { required_lsn: u64, replay_lsn: u64 },
    /// Replica lags behind `required_lsn` (or replica LSN is unknown while fence is active) — route to Primary.
    PrimaryCausalFence {
        required_lsn: u64,
        replay_lsn: Option<u64>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CausalWriteWireMsg {
    lsn: u64,
    recorded_at_ms: u64,
}

pub struct CausalLsnTracker {
    tenant_writes: DashMap<String, (u64, u64)>,
    replica_replay_lsn: AtomicU64,
    has_replica_lsn: AtomicBool,
    replica_sampled_at_ms: AtomicU64,
    synthetic_lsn_seq: AtomicU64,
    primary_pool: RwLock<Option<Pool>>,
    replica_pool: RwLock<Option<Pool>>,
    mesh: RwLock<Option<Arc<PeerMeshNode>>>,
}

impl Default for CausalLsnTracker {
    fn default() -> Self {
        Self {
            tenant_writes: DashMap::new(),
            replica_replay_lsn: AtomicU64::new(0),
            has_replica_lsn: AtomicBool::new(false),
            replica_sampled_at_ms: AtomicU64::new(0),
            synthetic_lsn_seq: AtomicU64::new(0x1_0000),
            primary_pool: RwLock::new(None),
            replica_pool: RwLock::new(None),
            mesh: RwLock::new(None),
        }
    }
}

impl CausalLsnTracker {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn set_primary_pool(&self, pool: Option<Pool>) {
        *self.primary_pool.write() = pool;
    }

    pub fn set_replica_pool(&self, pool: Option<Pool>) {
        *self.replica_pool.write() = pool;
    }

    /// Attaches a [`PeerMeshNode`] so primary write LSN fences recorded on any
    /// `data-gateway` replica propagate to all peer gateways in 1-hop without echo loops.
    pub fn attach_cluster_mesh(self: &Arc<Self>, mesh: &Arc<PeerMeshNode>) {
        *self.mesh.write() = Some(Arc::clone(mesh));
        let weak = Arc::downgrade(self);
        mesh.on_receive(move |env| {
            if env.channel != MeshChannel::CausalWriteLsn {
                return;
            }
            let Some(project_ref) = env.tenant_id.as_deref() else {
                return;
            };
            let Ok(msg) = serde_json::from_slice::<CausalWriteWireMsg>(&env.payload) else {
                return;
            };
            if let Some(this) = weak.upgrade() {
                this.observe_write_fence_local(project_ref, msg.lsn, msg.recorded_at_ms);
            }
        });
    }

    fn observe_write_fence_local(&self, project_ref: &str, lsn: u64, now_ms: u64) {
        self.synthetic_lsn_seq.fetch_max(lsn, Ordering::AcqRel);
        self.tenant_writes
            .entry(project_ref.to_owned())
            .and_modify(|cur| {
                if lsn >= cur.0 {
                    cur.0 = lsn;
                    cur.1 = cur.1.max(now_ms);
                }
            })
            .or_insert((lsn, now_ms));
    }

    pub fn set_replica_replay_lsn(&self, lsn: u64, now_ms: u64) {
        self.replica_replay_lsn.store(lsn, Ordering::Release);
        self.replica_sampled_at_ms.store(now_ms, Ordering::Release);
        self.has_replica_lsn.store(true, Ordering::Release);
        self.synthetic_lsn_seq.fetch_max(lsn, Ordering::AcqRel);
    }

    pub fn replica_replay_lsn(&self) -> Option<u64> {
        self.has_replica_lsn
            .load(Ordering::Acquire)
            .then(|| self.replica_replay_lsn.load(Ordering::Acquire))
    }

    pub fn tenant_write_lsn(&self, project_ref: &str) -> Option<(u64, u64)> {
        self.tenant_writes.get(project_ref).map(|e| *e.value())
    }

    /// Samples `pg_current_wal_lsn()` from `primary_pool` when attached (with a tight
    /// `100ms` timeout), or advances a monotonic local LSN fence above `replica_replay_lsn`.
    pub async fn sample_or_advance_primary_lsn(&self) -> u64 {
        let maybe_pool = self.primary_pool.read().clone();
        if let Some(pool) = maybe_pool {
            if let Ok(Ok(client)) =
                tokio::time::timeout(Duration::from_millis(100), pool.get()).await
            {
                if let Ok(Ok(row)) = tokio::time::timeout(
                    Duration::from_millis(100),
                    client.query_one(
                        "SELECT CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text ELSE pg_current_wal_lsn()::text END",
                        &[],
                    ),
                )
                .await
                {
                    let raw: Option<String> = row.get(0);
                    if let Some(lsn) = raw.as_deref().and_then(parse_pg_lsn) {
                        self.synthetic_lsn_seq.fetch_max(lsn, Ordering::AcqRel);
                        return lsn;
                    }
                }
            }
        }
        let floor = self.replica_replay_lsn().unwrap_or(0x1_0000);
        loop {
            let cur = self.synthetic_lsn_seq.load(Ordering::Acquire);
            let next = cur.max(floor).saturating_add(0x100);
            if self
                .synthetic_lsn_seq
                .compare_exchange(cur, next, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                return next;
            }
        }
    }

    /// Records a committed primary write for `project_ref` and broadcasts the new causal
    /// LSN fence across attached peer `data-gateway` nodes in 1-hop.
    pub async fn record_tenant_write(
        &self,
        project_ref: &str,
        explicit_commit_lsn: Option<u64>,
        now_ms: u64,
    ) -> u64 {
        let commit_lsn = match explicit_commit_lsn {
            Some(lsn) if lsn > 0 => lsn,
            _ => self.sample_or_advance_primary_lsn().await,
        };
        self.observe_write_fence_local(project_ref, commit_lsn, now_ms);

        let maybe_mesh = self.mesh.read().clone();
        if let Some(mesh) = maybe_mesh {
            if !mesh.is_single_node() {
                if let Ok(bytes) = serde_json::to_vec(&CausalWriteWireMsg {
                    lsn: commit_lsn,
                    recorded_at_ms: now_ms,
                }) {
                    mesh.broadcast(
                        MeshChannel::CausalWriteLsn,
                        Some(project_ref),
                        "lsn:write",
                        Bytes::from(bytes),
                    );
                }
            }
        }
        commit_lsn
    }

    /// Refreshes the cached read-replica `pg_last_wal_replay_lsn()` if `replica_pool`
    /// is configured and the cached sample is older than `max_staleness_ms`.
    pub async fn refresh_replica_lsn_if_stale(
        &self,
        now_ms: u64,
        max_staleness_ms: u64,
    ) -> Option<u64> {
        let sampled = self.replica_sampled_at_ms.load(Ordering::Acquire);
        if self.has_replica_lsn.load(Ordering::Acquire)
            && now_ms.saturating_sub(sampled) <= max_staleness_ms
        {
            return Some(self.replica_replay_lsn.load(Ordering::Acquire));
        }
        let maybe_pool = self.replica_pool.read().clone()?;
        if let Ok(Ok(client)) =
            tokio::time::timeout(Duration::from_millis(120), maybe_pool.get()).await
        {
            if let Ok(Ok(row)) = tokio::time::timeout(
                Duration::from_millis(120),
                client.query_one(
                    "SELECT CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text ELSE pg_current_wal_lsn()::text END",
                    &[],
                ),
            )
            .await
            {
                let raw: Option<String> = row.get(0);
                if let Some(lsn) = raw.as_deref().and_then(parse_pg_lsn) {
                    self.set_replica_replay_lsn(lsn, now_ms);
                    return Some(lsn);
                }
            }
        }
        self.replica_replay_lsn()
    }

    /// Evaluates whether a read request for `project_ref` can safely execute on a
    /// read replica while guaranteeing strict Read-Your-Writes consistency.
    pub fn decide_read_route(
        &self,
        project_ref: &str,
        client_min_lsn: Option<u64>,
        now_ms: u64,
        stickiness_ttl_ms: u64,
    ) -> CausalReadRoute {
        let mut tenant_fence: Option<u64> = None;
        if let Some(entry) = self.tenant_writes.get(project_ref) {
            let (write_lsn, written_at) = *entry.value();
            if now_ms.saturating_sub(written_at) <= stickiness_ttl_ms {
                tenant_fence = Some(write_lsn);
            }
        }

        let required = match (client_min_lsn, tenant_fence) {
            (Some(c), Some(t)) => Some(c.max(t)),
            (Some(c), None) => Some(c),
            (None, Some(t)) => Some(t),
            (None, None) => None,
        };

        let Some(required_lsn) = required.filter(|&v| v > 0) else {
            return CausalReadRoute::Replica;
        };

        match self.replica_replay_lsn() {
            Some(replay_lsn) if replay_lsn >= required_lsn => {
                CausalReadRoute::ReplicaCausalVerified {
                    required_lsn,
                    replay_lsn,
                }
            }
            replay_opt => CausalReadRoute::PrimaryCausalFence {
                required_lsn,
                replay_lsn: replay_opt,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn causal_lsn_tracker_enforces_cross_node_read_your_writes_and_unlocks_replica_on_wal_catchup(
    ) {
        let lsn_a = parse_pg_lsn("0/16B3748").unwrap();
        let lsn_b = parse_pg_lsn("0/16B3800").unwrap();
        assert_eq!(format_pg_lsn(lsn_a), "0/16B3748");
        assert_eq!(lsn_lag_bytes("0/16B3800", "0/16B3748"), Some(0xB8));

        let secret = b"causal-lsn-mesh-secret-32-bytes!";
        let mesh_a = PeerMeshNode::new("dg-lsn-a", "data-gateway", "10.0.0.1:9441", secret);
        let mesh_b = PeerMeshNode::new("dg-lsn-b", "data-gateway", "10.0.0.2:9441", secret);
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_b);

        let tracker_a = CausalLsnTracker::new();
        let tracker_b = CausalLsnTracker::new();
        tracker_a.attach_cluster_mesh(&mesh_a);
        tracker_b.attach_cluster_mesh(&mesh_b);

        // Replica initially replayed up to 0/16B3748 on both gateways
        tracker_a.set_replica_replay_lsn(lsn_a, 1_000);
        tracker_b.set_replica_replay_lsn(lsn_a, 1_000);
        assert_eq!(
            tracker_b.decide_read_route("proj_1", None, 1_000, 5_000),
            CausalReadRoute::Replica
        );

        // Write lands on Gateway A at LSN 0/16B3800 -> relays in 1-hop to Gateway B!
        let committed = tracker_a
            .record_tenant_write("proj_1", Some(lsn_b), 1_010)
            .await;
        assert_eq!(committed, lsn_b);

        for _ in 0..40 {
            if tracker_b.tenant_write_lsn("proj_1").map(|(l, _)| l) == Some(lsn_b) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(
            tracker_b.tenant_write_lsn("proj_1").map(|(l, _)| l),
            Some(lsn_b)
        );

        // Before replica replays 0/16B3800, reads on BOTH Gateway A & Gateway B fence to Primary!
        assert_eq!(
            tracker_b.decide_read_route("proj_1", None, 1_020, 5_000),
            CausalReadRoute::PrimaryCausalFence {
                required_lsn: lsn_b,
                replay_lsn: Some(lsn_a),
            }
        );

        // 5ms later (t = 1_025ms, well inside the 5_000ms timer!), replica replays 0/16B3800 ->
        // Gateway B immediately unlocks replica offload without waiting 5 seconds!
        tracker_b.set_replica_replay_lsn(lsn_b, 1_025);
        assert_eq!(
            tracker_b.decide_read_route("proj_1", None, 1_025, 5_000),
            CausalReadRoute::ReplicaCausalVerified {
                required_lsn: lsn_b,
                replay_lsn: lsn_b,
            }
        );

        // Explicit client `x-supacloud-min-lsn: 0/16B3900` ahead of replica still fences to Primary!
        let lsn_future = parse_pg_lsn("0/16B3900").unwrap();
        assert_eq!(
            tracker_b.decide_read_route("proj_other", Some(lsn_future), 1_030, 5_000),
            CausalReadRoute::PrimaryCausalFence {
                required_lsn: lsn_future,
                replay_lsn: Some(lsn_b),
            }
        );
    }
}
