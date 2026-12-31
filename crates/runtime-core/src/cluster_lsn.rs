//! PostgreSQL 19 Causal LSN Read-Your-Writes Fence & Multi-Region Nearest-Replica Router.
//!
//! Replaces blind timer-only primary stickiness with lock-free causal LSN fencing and
//! geo-affinity read-replica routing:
//! - Parses and formats canonical PostgreSQL `pg_lsn` positions (`"X/YYYYYYYY"` <-> `u64`).
//! - Parses both legacy unlabelled replica lists (`10.0.1.2:3001,10.0.1.3:3001`) and
//!   region-tagged lists (`ap-northeast-1=10.1.0.2:3001,eu-central-1=10.2.0.2:3001`).
//! - Tracks per-tenant latest committed primary write LSNs across distributed
//!   `data-gateway` replicas in 1-hop via [`MeshChannel::CausalWriteLsn`] (with an
//!   `O(1)` atomic short-circuit in single-node mode).
//! - Tracks both default and per-region read-replica `pg_last_wal_replay_lsn()` watermarks
//!   with bounded staleness caching (`50ms` default) so hot-path `GET`/`HEAD` REST &
//!   read-only GraphQL requests execute zero extra SQL queries on cache hit.
//! - Selects the nearest causally caught-up replica in 3 tiers:
//!   1. **Local Region Hit**: replica matching `preferred_region` with `replay_lsn >= required_lsn`.
//!   2. **Cross-Region Replica Hit**: healthy caught-up replica in another region when the
//!      preferred region has no replica or lags behind `required_lsn`.
//!   3. **Primary Causal Fence**: falls back to Primary whenever all replicas lag behind `required_lsn`.

use crate::cluster_mesh::{normalize_region_tag, MeshChannel, PeerMeshNode};
use bytes::Bytes;
use dashmap::DashMap;
use deadpool_postgres::Pool;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegionalEndpointEntry {
    pub region: Option<String>,
    pub endpoint: String,
}

/// Parses a comma-separated list of endpoints supporting both legacy unlabelled entries
/// (`postgres://...`, `3002`) and region-tagged entries (`ap-northeast-1=postgres://...`,
/// `eu-central-1=3003`), without misparsing query-string `=` parameters after `://`.
pub fn parse_regional_endpoints(raw: &str) -> Vec<RegionalEndpointEntry> {
    let mut out = Vec::new();
    for part in raw.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some((lhs, rhs)) = trimmed.split_once('=') {
            let rhs_trimmed = rhs.trim();
            if !lhs.contains("://") && !lhs.contains('/') && !rhs_trimmed.is_empty() {
                if let Some(region) = normalize_region_tag(lhs) {
                    out.push(RegionalEndpointEntry {
                        region: Some(region),
                        endpoint: rhs_trimmed.to_owned(),
                    });
                    continue;
                }
            }
        }
        out.push(RegionalEndpointEntry {
            region: None,
            endpoint: trimmed.to_owned(),
        });
    }
    out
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegionalReadTier {
    /// Matched a replica in the caller or local gateway's preferred region.
    LocalRegion,
    /// Selected an unlabelled replica (or any replica when no preferred region was requested).
    DefaultPool,
    /// Preferred region had no replica or lagged behind `required_lsn`; failed over to a caught-up remote region.
    CrossRegionFallback,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegionalCausalReadRoute {
    Replica {
        index: usize,
        region: Option<String>,
        tier: RegionalReadTier,
        causal_verified: bool,
    },
    PrimaryCausalFence {
        required_lsn: u64,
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
    regional_replay_lsns: DashMap<String, (u64, u64)>,
    synthetic_lsn_seq: AtomicU64,
    primary_pool: RwLock<Option<Pool>>,
    replica_pool: RwLock<Option<Pool>>,
    regional_replica_pools: RwLock<BTreeMap<String, Pool>>,
    mesh: RwLock<Option<Arc<PeerMeshNode>>>,
}

impl Default for CausalLsnTracker {
    fn default() -> Self {
        Self {
            tenant_writes: DashMap::new(),
            replica_replay_lsn: AtomicU64::new(0),
            has_replica_lsn: AtomicBool::new(false),
            replica_sampled_at_ms: AtomicU64::new(0),
            regional_replay_lsns: DashMap::new(),
            synthetic_lsn_seq: AtomicU64::new(0x1_0000),
            primary_pool: RwLock::new(None),
            replica_pool: RwLock::new(None),
            regional_replica_pools: RwLock::new(BTreeMap::new()),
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

    pub fn set_regional_replica_pools(&self, pools: BTreeMap<String, Pool>) {
        let mut normalized = BTreeMap::new();
        for (reg, pool) in pools {
            if let Some(norm) = normalize_region_tag(&reg) {
                normalized.insert(norm, pool);
            }
        }
        *self.regional_replica_pools.write() = normalized;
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

    pub fn set_regional_replica_replay_lsn(&self, region: &str, lsn: u64, now_ms: u64) {
        let Some(norm) = normalize_region_tag(region) else {
            return;
        };
        self.regional_replay_lsns.insert(norm, (lsn, now_ms));
        self.synthetic_lsn_seq.fetch_max(lsn, Ordering::AcqRel);
    }

    pub fn regional_replica_replay_lsn(&self, region: &str) -> Option<u64> {
        let norm = normalize_region_tag(region)?;
        self.regional_replay_lsns.get(&norm).map(|e| e.value().0)
    }

    pub fn all_regional_replay_lsns(&self) -> BTreeMap<String, u64> {
        let mut out = BTreeMap::new();
        for entry in self.regional_replay_lsns.iter() {
            out.insert(entry.key().clone(), entry.value().0);
        }
        out
    }

    pub fn has_any_replica_lsn(&self) -> bool {
        self.has_replica_lsn.load(Ordering::Acquire) || !self.regional_replay_lsns.is_empty()
    }

    pub fn tenant_write_lsn(&self, project_ref: &str) -> Option<(u64, u64)> {
        self.tenant_writes.get(project_ref).map(|e| *e.value())
    }

    async fn query_pool_wal_lsn(pool: &Pool, timeout_ms: u64) -> Option<u64> {
        let client = tokio::time::timeout(Duration::from_millis(timeout_ms), pool.get())
            .await
            .ok()?
            .ok()?;
        let row = tokio::time::timeout(
            Duration::from_millis(timeout_ms),
            client.query_one(
                "SELECT CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text ELSE pg_current_wal_lsn()::text END",
                &[],
            ),
        )
        .await
        .ok()?
        .ok()?;
        let raw: Option<String> = row.get(0);
        raw.as_deref().and_then(parse_pg_lsn)
    }

    /// Samples `pg_current_wal_lsn()` from `primary_pool` when attached (with a tight
    /// `100ms` timeout), or advances a monotonic local LSN fence above observed replica LSNs.
    pub async fn sample_or_advance_primary_lsn(&self) -> u64 {
        let maybe_pool = self.primary_pool.read().clone();
        if let Some(pool) = maybe_pool {
            if let Some(lsn) = Self::query_pool_wal_lsn(&pool, 100).await {
                self.synthetic_lsn_seq.fetch_max(lsn, Ordering::AcqRel);
                return lsn;
            }
        }
        let mut floor = self.replica_replay_lsn().unwrap_or(0x1_0000);
        for entry in self.regional_replay_lsns.iter() {
            floor = floor.max(entry.value().0);
        }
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

    /// Refreshes the cached default read-replica `pg_last_wal_replay_lsn()` if `replica_pool`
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
        if let Some(lsn) = Self::query_pool_wal_lsn(&maybe_pool, 120).await {
            self.set_replica_replay_lsn(lsn, now_ms);
            return Some(lsn);
        }
        self.replica_replay_lsn()
    }

    /// Refreshes both the default read-replica LSN and any configured regional replica pools
    /// whose cached watermark is older than `max_staleness_ms`.
    pub async fn refresh_all_replica_lsns_if_stale(&self, now_ms: u64, max_staleness_ms: u64) {
        let _ = self
            .refresh_replica_lsn_if_stale(now_ms, max_staleness_ms)
            .await;
        let stale_pools: Vec<(String, Pool)> = {
            let guard = self.regional_replica_pools.read();
            guard
                .iter()
                .filter(|(reg, _)| {
                    self.regional_replay_lsns
                        .get(reg.as_str())
                        .is_none_or(|entry| {
                            now_ms.saturating_sub(entry.value().1) > max_staleness_ms
                        })
                })
                .map(|(reg, pool)| (reg.clone(), pool.clone()))
                .collect()
        };
        for (reg, pool) in stale_pools {
            if let Some(lsn) = Self::query_pool_wal_lsn(&pool, 120).await {
                self.set_regional_replica_replay_lsn(&reg, lsn, now_ms);
            }
        }
    }

    fn resolve_required_lsn(
        &self,
        project_ref: &str,
        client_min_lsn: Option<u64>,
        now_ms: u64,
        stickiness_ttl_ms: u64,
    ) -> Option<u64> {
        let mut tenant_fence: Option<u64> = None;
        if let Some(entry) = self.tenant_writes.get(project_ref) {
            let (write_lsn, written_at) = *entry.value();
            if now_ms.saturating_sub(written_at) <= stickiness_ttl_ms {
                tenant_fence = Some(write_lsn);
            }
        }
        match (client_min_lsn, tenant_fence) {
            (Some(c), Some(t)) => Some(c.max(t)),
            (Some(c), None) => Some(c),
            (None, Some(t)) => Some(t),
            (None, None) => None,
        }
        .filter(|&v| v > 0)
    }

    /// Evaluates whether a read request for `project_ref` can safely execute on a
    /// single default read replica while guaranteeing strict Read-Your-Writes consistency.
    pub fn decide_read_route(
        &self,
        project_ref: &str,
        client_min_lsn: Option<u64>,
        now_ms: u64,
        stickiness_ttl_ms: u64,
    ) -> CausalReadRoute {
        let Some(required_lsn) =
            self.resolve_required_lsn(project_ref, client_min_lsn, now_ms, stickiness_ttl_ms)
        else {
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

    /// Multi-region topology-aware causal read router.
    ///
    /// Selects among `candidate_regions` (one entry per configured read-replica upstream) in
    /// strict priority order while enforcing `replay_lsn >= required_lsn`:
    /// 1. Same-region replicas matching `preferred_region` (`RegionalReadTier::LocalRegion`).
    /// 2. Unlabelled default-pool replicas (`RegionalReadTier::DefaultPool`).
    /// 3. Caught-up replicas in remote regions (`RegionalReadTier::CrossRegionFallback`).
    /// 4. Primary database (`RegionalCausalReadRoute::PrimaryCausalFence`) when all replicas lag.
    #[allow(clippy::too_many_arguments)]
    pub fn decide_regional_read_route(
        &self,
        project_ref: &str,
        preferred_region: Option<&str>,
        candidate_regions: &[Option<&str>],
        rr_seed: usize,
        client_min_lsn: Option<u64>,
        now_ms: u64,
        stickiness_ttl_ms: u64,
    ) -> RegionalCausalReadRoute {
        let required_lsn =
            self.resolve_required_lsn(project_ref, client_min_lsn, now_ms, stickiness_ttl_ms);
        let causal_verified = required_lsn.is_some();
        let norm_pref = preferred_region.and_then(normalize_region_tag);
        let default_lsn = self.replica_replay_lsn();

        let mut local_tier: Vec<(usize, Option<String>)> = Vec::new();
        let mut default_tier: Vec<(usize, Option<String>)> = Vec::new();
        let mut cross_region_tier: Vec<(usize, Option<String>)> = Vec::new();

        for (idx, raw_reg) in candidate_regions.iter().enumerate() {
            let norm_reg = raw_reg.and_then(normalize_region_tag);
            let observed_lsn = match norm_reg.as_deref() {
                Some(r) => self.regional_replica_replay_lsn(r).or(default_lsn),
                None => default_lsn,
            };
            if let Some(req) = required_lsn {
                if !observed_lsn.is_some_and(|obs| obs >= req) {
                    continue;
                }
            }

            match (&norm_pref, &norm_reg) {
                (Some(pref), Some(reg)) if pref == reg => {
                    local_tier.push((idx, Some(reg.clone())));
                }
                (Some(_), None) => {
                    default_tier.push((idx, None));
                }
                (Some(_), Some(reg)) => {
                    cross_region_tier.push((idx, Some(reg.clone())));
                }
                (None, reg_opt) => {
                    default_tier.push((idx, reg_opt.clone()));
                }
            }
        }

        if !local_tier.is_empty() {
            let (index, region) = local_tier[rr_seed % local_tier.len()].clone();
            return RegionalCausalReadRoute::Replica {
                index,
                region,
                tier: RegionalReadTier::LocalRegion,
                causal_verified,
            };
        }
        if !default_tier.is_empty() {
            let (index, region) = default_tier[rr_seed % default_tier.len()].clone();
            return RegionalCausalReadRoute::Replica {
                index,
                region,
                tier: RegionalReadTier::DefaultPool,
                causal_verified,
            };
        }
        if !cross_region_tier.is_empty() {
            let (index, region) = cross_region_tier[rr_seed % cross_region_tier.len()].clone();
            return RegionalCausalReadRoute::Replica {
                index,
                region,
                tier: RegionalReadTier::CrossRegionFallback,
                causal_verified,
            };
        }

        RegionalCausalReadRoute::PrimaryCausalFence {
            required_lsn: required_lsn.unwrap_or(0),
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

    #[tokio::test]
    async fn multi_region_router_selects_local_region_fails_over_to_caught_up_peer_region_and_fences_to_primary(
    ) {
        let parsed = parse_regional_endpoints(
            "AP-Northeast-1=postgres://u:p@10.1.0.2:5432/db?sslmode=require, eu-central-1=10.2.0.2:3001, postgres://u:p@10.0.0.2:5432/db?sslmode=require",
        );
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].region.as_deref(), Some("ap-northeast-1"));
        assert!(parsed[0].endpoint.contains("10.1.0.2:5432"));
        assert_eq!(parsed[1].region.as_deref(), Some("eu-central-1"));
        assert_eq!(parsed[1].endpoint, "10.2.0.2:3001");
        assert_eq!(parsed[2].region, None);

        let tracker = CausalLsnTracker::new();
        let lsn_old = parse_pg_lsn("0/2000100").unwrap();
        let lsn_commit = parse_pg_lsn("0/2000500").unwrap();

        tracker.set_regional_replica_replay_lsn("ap-northeast-1", lsn_old, 1_000);
        tracker.set_regional_replica_replay_lsn("ap-southeast-1", lsn_old, 1_000);
        let candidates = [Some("ap-northeast-1"), Some("ap-southeast-1")];

        // 1. No active write fence -> request preferring ap-northeast-1 hits Tokyo replica (index 0)
        assert_eq!(
            tracker.decide_regional_read_route(
                "proj_geo",
                Some("AP-Northeast-1"),
                &candidates,
                7,
                None,
                1_005,
                5_000,
            ),
            RegionalCausalReadRoute::Replica {
                index: 0,
                region: Some("ap-northeast-1".to_owned()),
                tier: RegionalReadTier::LocalRegion,
                causal_verified: false,
            }
        );

        // 2. Write commits at 0/2000500; ap-southeast-1 replays 0/2000500 first while Tokyo still lags at 0/2000100 ->
        //    router transparently fails over to ap-southeast-1 (index 1) with causal verification!
        tracker
            .record_tenant_write("proj_geo", Some(lsn_commit), 1_010)
            .await;
        tracker.set_regional_replica_replay_lsn("ap-southeast-1", lsn_commit, 1_015);
        assert_eq!(
            tracker.decide_regional_read_route(
                "proj_geo",
                Some("ap-northeast-1"),
                &candidates,
                0,
                None,
                1_016,
                5_000,
            ),
            RegionalCausalReadRoute::Replica {
                index: 1,
                region: Some("ap-southeast-1".to_owned()),
                tier: RegionalReadTier::CrossRegionFallback,
                causal_verified: true,
            }
        );

        // 3. Tokyo replica catches up to 0/2000500 -> affinity snaps back to ap-northeast-1 (index 0)!
        tracker.set_regional_replica_replay_lsn("ap-northeast-1", lsn_commit, 1_020);
        assert_eq!(
            tracker.decide_regional_read_route(
                "proj_geo",
                Some("ap-northeast-1"),
                &candidates,
                0,
                None,
                1_021,
                5_000,
            ),
            RegionalCausalReadRoute::Replica {
                index: 0,
                region: Some("ap-northeast-1".to_owned()),
                tier: RegionalReadTier::LocalRegion,
                causal_verified: true,
            }
        );

        // 4. Client demands future LSN 0/2000900 ahead of ALL regions -> fences to Primary!
        let lsn_future = parse_pg_lsn("0/2000900").unwrap();
        assert_eq!(
            tracker.decide_regional_read_route(
                "proj_geo",
                Some("ap-northeast-1"),
                &candidates,
                0,
                Some(lsn_future),
                1_025,
                5_000,
            ),
            RegionalCausalReadRoute::PrimaryCausalFence {
                required_lsn: lsn_future,
            }
        );
    }
}
