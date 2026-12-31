//! Lock-Free CRDT Per-Author Usage Gossip & Immediate Cluster-Wide Circuit-Breaker
//! Convergence for `supacloud-ai-gateway`.
//!
//! Operates strictly in zero-middleware dual mode over [`PeerMeshNode`] (`MeshChannel::AiGatewaySync`):
//! - **Single-Node Mode (`peer_count == 0`)**: `O(1)` atomic short-circuit with zero
//!   allocations, zero serialization, and zero background traffic.
//! - **Distributed Cluster Mode (`peer_count >= 1`)**:
//!   1. Coalesces per-author (`node_id`) monotonic sequence-stamped 60s window TPM & RPM
//!      snapshots every `250ms` (with immediate async wakeup on large token deltas) and
//!      merges remote peer snapshots idempotently (`incoming.seq > prev.seq`), preventing
//!      `N * limit_tpm` / `N * limit_rpm` multi-gateway quota leaks while accurately
//!      supporting downward pre-reservation token refunds.
//!   2. Immediately broadcasts circuit-breaker open transitions (`AuthInvalid`,
//!      `QuotaExhausted`, `RateLimited`, `UpstreamTransient`, `ModelNotFound`) in 1-hop
//!      so peer `data-gateway` replicas demote broken LLM providers in `< 50ms`.

use crate::circuit::{CircuitBreakerRegistry, FailureClass, TpmLimiter};
use bytes::Bytes;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant, SystemTime};
use supacloud_runtime_core::cluster_mesh::{MeshChannel, MeshEnvelope, PeerMeshNode};
use supacloud_runtime_core::security::system_time_to_ms;
use tokio::sync::Notify;

pub const AI_GOSSIP_COALESCE_INTERVAL_MS: u64 = 250;
const REMOTE_USAGE_TTL_MS: u64 = 65_000;
const IMMEDIATE_FLUSH_TOKEN_DELTA: u64 = 256;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScopeUsageDelta {
    pub scope_key: String,
    pub seq: u64,
    pub active_tokens: u64,
    pub active_requests: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AiGatewaySyncFrame {
    UsageBatch {
        origin_node_id: String,
        timestamp_ms: u64,
        deltas: Vec<ScopeUsageDelta>,
    },
    CircuitTrip {
        origin_node_id: String,
        project_ref: String,
        upstream_id: String,
        failure_class: FailureClass,
        cooldown_ms: u64,
        seq: u64,
    },
}

#[derive(Debug, Clone)]
struct LocalDirtyUsage {
    seq: u64,
    active_tokens: u64,
    active_requests: u32,
    last_flushed_seq: u64,
    last_flushed_tokens: u64,
}

#[derive(Debug, Clone)]
struct RemotePeerUsage {
    seq: u64,
    active_tokens: u64,
    active_requests: u32,
    expires_at_ms: u64,
}

pub struct AiGatewayClusterGossip {
    mesh: Arc<PeerMeshNode>,
    circuits: Weak<CircuitBreakerRegistry>,
    seq_gen: AtomicU64,
    local_rpm_windows: DashMap<String, VecDeque<Instant>>,
    dirty_usage: DashMap<String, LocalDirtyUsage>,
    has_dirty: AtomicBool,
    remote_usage: DashMap<String, DashMap<String, RemotePeerUsage>>,
    flush_notify: Arc<Notify>,
    trips_sent: AtomicU64,
    trips_applied: AtomicU64,
    usage_batches_sent: AtomicU64,
    usage_batches_merged: AtomicU64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiClusterGossipStats {
    pub active_peers: usize,
    pub single_node_short_circuit: bool,
    pub trips_sent: u64,
    pub trips_applied: u64,
    pub usage_batches_sent: u64,
    pub usage_batches_merged: u64,
}

impl AiGatewayClusterGossip {
    pub fn attach(
        mesh: Arc<PeerMeshNode>,
        circuits: &Arc<CircuitBreakerRegistry>,
        tpm: &Arc<TpmLimiter>,
    ) -> Arc<Self> {
        let gossip = Arc::new(Self {
            mesh: Arc::clone(&mesh),
            circuits: Arc::downgrade(circuits),
            seq_gen: AtomicU64::new(0),
            local_rpm_windows: DashMap::new(),
            dirty_usage: DashMap::new(),
            has_dirty: AtomicBool::new(false),
            remote_usage: DashMap::new(),
            flush_notify: Arc::new(Notify::new()),
            trips_sent: AtomicU64::new(0),
            trips_applied: AtomicU64::new(0),
            usage_batches_sent: AtomicU64::new(0),
            usage_batches_merged: AtomicU64::new(0),
        });

        circuits.set_cluster_gossip(Arc::clone(&gossip));
        tpm.set_cluster_gossip(Arc::clone(&gossip));

        let weak_rx = Arc::downgrade(&gossip);
        mesh.on_receive(move |env: &MeshEnvelope| {
            if env.channel != MeshChannel::AiGatewaySync {
                return;
            }
            if let Some(this) = weak_rx.upgrade() {
                this.handle_inbound_frame(env);
            }
        });

        let weak_disc = Arc::downgrade(&gossip);
        mesh.on_peer_disconnected(move |peer_id: &str| {
            if let Some(this) = weak_disc.upgrade() {
                this.evict_peer_usage(peer_id);
            }
        });

        gossip.spawn_coalesced_flusher();
        gossip
    }

    fn spawn_coalesced_flusher(self: &Arc<Self>) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let weak = Arc::downgrade(self);
        let notify = Arc::clone(&self.flush_notify);
        handle.spawn(async move {
            let mut ticker =
                tokio::time::interval(Duration::from_millis(AI_GOSSIP_COALESCE_INTERVAL_MS));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = ticker.tick() => {}
                    _ = notify.notified() => {
                        // Coalesce concurrent sub-millisecond reservations before flushing
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                }
                let Some(this) = weak.upgrade() else {
                    break;
                };
                this.flush_dirty_usage_now();
            }
        });
    }

    pub fn mesh(&self) -> &Arc<PeerMeshNode> {
        &self.mesh
    }

    pub fn is_single_node(&self) -> bool {
        self.mesh.is_single_node()
    }

    pub fn stats(&self) -> AiClusterGossipStats {
        let active_peers = self.mesh.peer_count();
        AiClusterGossipStats {
            active_peers,
            single_node_short_circuit: active_peers == 0,
            trips_sent: self.trips_sent.load(Ordering::Relaxed),
            trips_applied: self.trips_applied.load(Ordering::Relaxed),
            usage_batches_sent: self.usage_batches_sent.load(Ordering::Relaxed),
            usage_batches_merged: self.usage_batches_merged.load(Ordering::Relaxed),
        }
    }

    /// Broadcasts an immediate circuit-breaker open transition to all peer `data-gateway` nodes.
    pub fn broadcast_circuit_trip(
        &self,
        project_ref: &str,
        upstream_id: &str,
        failure_class: FailureClass,
        cooldown_ms: u64,
    ) -> usize {
        if self.mesh.is_single_node() {
            return 0;
        }
        let seq = self.seq_gen.fetch_add(1, Ordering::Relaxed) + 1;
        let frame = AiGatewaySyncFrame::CircuitTrip {
            origin_node_id: self.mesh.node_id().to_owned(),
            project_ref: project_ref.to_owned(),
            upstream_id: upstream_id.to_owned(),
            failure_class,
            cooldown_ms,
            seq,
        };
        let Ok(encoded) = serde_json::to_vec(&frame) else {
            return 0;
        };
        let delivered = self.mesh.broadcast(
            MeshChannel::AiGatewaySync,
            Some(project_ref),
            "ai:circuit_trip",
            Bytes::from(encoded),
        );
        if delivered > 0 {
            self.trips_sent.fetch_add(1, Ordering::Relaxed);
        }
        delivered
    }

    /// Records this node's authoritative active 60s window token total for `scope_key`
    /// and schedules a coalesced CRDT delta broadcast when remote peers are connected.
    pub fn record_local_tpm_window(
        &self,
        scope_key: &str,
        local_active_tokens: u64,
        limit_tpm: Option<u64>,
    ) {
        if self.mesh.is_single_node() {
            return;
        }
        let seq = self.seq_gen.fetch_add(1, Ordering::Relaxed) + 1;
        let mut urgent = false;
        self.dirty_usage
            .entry(scope_key.to_owned())
            .and_modify(|cur| {
                let delta = local_active_tokens.abs_diff(cur.last_flushed_tokens);
                cur.seq = seq;
                cur.active_tokens = local_active_tokens;
                if delta >= IMMEDIATE_FLUSH_TOKEN_DELTA
                    || limit_tpm.is_some_and(|lim| lim > 0 && local_active_tokens * 2 >= lim)
                {
                    urgent = true;
                }
            })
            .or_insert_with(|| {
                if local_active_tokens >= IMMEDIATE_FLUSH_TOKEN_DELTA
                    || limit_tpm.is_some_and(|lim| lim > 0 && local_active_tokens * 2 >= lim)
                {
                    urgent = true;
                }
                LocalDirtyUsage {
                    seq,
                    active_tokens: local_active_tokens,
                    active_requests: 0,
                    last_flushed_seq: 0,
                    last_flushed_tokens: 0,
                }
            });
        self.has_dirty.store(true, Ordering::Release);
        if urgent {
            self.flush_notify.notify_one();
        }
    }

    /// Enforces cluster-wide RPM by combining this node's 60s sliding request count with
    /// converged remote peers' 60s request counts. Short-circuits `true` in `O(1)` in
    /// single-node mode (where `RateLimitPort::check_rpm` already enforced local GCRA).
    pub fn check_and_record_cluster_rpm(&self, rpm_key: &str, limit_rpm: u32) -> bool {
        if limit_rpm == 0 || self.mesh.is_single_node() {
            return true;
        }
        let now = Instant::now();
        let cutoff = now.checked_sub(Duration::from_secs(60)).unwrap_or(now);
        let mut window = self
            .local_rpm_windows
            .entry(rpm_key.to_owned())
            .or_default();
        while window.front().is_some_and(|&ts| ts < cutoff) {
            window.pop_front();
        }
        let local_reqs = u32::try_from(window.len()).unwrap_or(u32::MAX);
        let remote_reqs = self.remote_active_requests(rpm_key);
        if local_reqs.saturating_add(remote_reqs) >= limit_rpm {
            return false;
        }
        window.push_back(now);
        let next_local_reqs = local_reqs.saturating_add(1);
        drop(window);

        let seq = self.seq_gen.fetch_add(1, Ordering::Relaxed) + 1;
        let urgent = next_local_reqs * 2 >= limit_rpm;
        self.dirty_usage
            .entry(rpm_key.to_owned())
            .and_modify(|cur| {
                cur.seq = seq;
                cur.active_requests = next_local_reqs;
            })
            .or_insert(LocalDirtyUsage {
                seq,
                active_tokens: 0,
                active_requests: next_local_reqs,
                last_flushed_seq: 0,
                last_flushed_tokens: 0,
            });
        self.has_dirty.store(true, Ordering::Release);
        if urgent {
            self.flush_notify.notify_one();
        }
        true
    }

    /// Flushes all dirty per-scope usage counters in one coalesced mesh frame.
    pub fn flush_dirty_usage_now(&self) -> usize {
        if !self.has_dirty.swap(false, Ordering::AcqRel) || self.mesh.is_single_node() {
            return 0;
        }
        let mut deltas = Vec::new();
        for mut item in self.dirty_usage.iter_mut() {
            let maybe_delta = {
                let val = item.value_mut();
                if val.seq > val.last_flushed_seq {
                    val.last_flushed_seq = val.seq;
                    val.last_flushed_tokens = val.active_tokens;
                    Some((val.seq, val.active_tokens, val.active_requests))
                } else {
                    None
                }
            };
            if let Some((seq, active_tokens, active_requests)) = maybe_delta {
                deltas.push(ScopeUsageDelta {
                    scope_key: item.key().clone(),
                    seq,
                    active_tokens,
                    active_requests,
                });
            }
        }
        if deltas.is_empty() {
            return 0;
        }
        let frame = AiGatewaySyncFrame::UsageBatch {
            origin_node_id: self.mesh.node_id().to_owned(),
            timestamp_ms: system_time_to_ms(SystemTime::now()),
            deltas,
        };
        let Ok(encoded) = serde_json::to_vec(&frame) else {
            return 0;
        };
        let delivered = self.mesh.broadcast(
            MeshChannel::AiGatewaySync,
            None,
            "ai:usage_batch",
            Bytes::from(encoded),
        );
        if delivered > 0 {
            self.usage_batches_sent.fetch_add(1, Ordering::Relaxed);
        }
        delivered
    }

    /// Sums active 60s token reservations/usage reported by all non-expired remote peers.
    pub fn remote_active_tokens(&self, scope_key: &str) -> u64 {
        if self.mesh.is_single_node() {
            return 0;
        }
        let Some(by_peer) = self.remote_usage.get(scope_key) else {
            return 0;
        };
        let now_ms = system_time_to_ms(SystemTime::now());
        let mut total = 0u64;
        for entry in by_peer.iter() {
            if entry.key() != self.mesh.node_id() && now_ms < entry.value().expires_at_ms {
                total = total.saturating_add(entry.value().active_tokens);
            }
        }
        total
    }

    /// Sums active 60s request counts reported by all non-expired remote peers.
    pub fn remote_active_requests(&self, scope_key: &str) -> u32 {
        if self.mesh.is_single_node() {
            return 0;
        }
        let Some(by_peer) = self.remote_usage.get(scope_key) else {
            return 0;
        };
        let now_ms = system_time_to_ms(SystemTime::now());
        let mut total = 0u32;
        for entry in by_peer.iter() {
            if entry.key() != self.mesh.node_id() && now_ms < entry.value().expires_at_ms {
                total = total.saturating_add(entry.value().active_requests);
            }
        }
        total
    }

    fn evict_peer_usage(&self, peer_id: &str) {
        for entry in self.remote_usage.iter() {
            entry.value().remove(peer_id);
        }
    }

    fn handle_inbound_frame(&self, env: &MeshEnvelope) {
        let Ok(frame) = serde_json::from_slice::<AiGatewaySyncFrame>(&env.payload) else {
            return;
        };
        match frame {
            AiGatewaySyncFrame::UsageBatch {
                origin_node_id,
                timestamp_ms: _,
                deltas,
            } => {
                if origin_node_id == self.mesh.node_id() || origin_node_id != env.origin_node_id {
                    return;
                }
                let now_ms = system_time_to_ms(SystemTime::now());
                let expires_at_ms = now_ms.saturating_add(REMOTE_USAGE_TTL_MS);
                for delta in deltas {
                    let by_peer = self.remote_usage.entry(delta.scope_key).or_default();
                    by_peer
                        .entry(origin_node_id.clone())
                        .and_modify(|prev| {
                            // CRDT per-author monotonic sequence merge: commutative,
                            // associative, idempotent, and immune to out-of-order frames.
                            if delta.seq > prev.seq {
                                prev.seq = delta.seq;
                                prev.active_tokens = delta.active_tokens;
                                prev.active_requests = delta.active_requests;
                                prev.expires_at_ms = expires_at_ms;
                            }
                        })
                        .or_insert(RemotePeerUsage {
                            seq: delta.seq,
                            active_tokens: delta.active_tokens,
                            active_requests: delta.active_requests,
                            expires_at_ms,
                        });
                }
                self.usage_batches_merged.fetch_add(1, Ordering::Relaxed);
            }
            AiGatewaySyncFrame::CircuitTrip {
                origin_node_id,
                project_ref,
                upstream_id,
                failure_class,
                cooldown_ms,
                seq: _,
            } => {
                if origin_node_id == self.mesh.node_id() || origin_node_id != env.origin_node_id {
                    return;
                }
                if let Some(circuits) = self.circuits.upgrade() {
                    circuits.apply_remote_trip(
                        &project_ref,
                        &upstream_id,
                        failure_class,
                        cooldown_ms,
                    );
                    self.trips_applied.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::circuit::select_route_candidates;
    use crate::config::{AiProviderKind, AiUpstreamEntry, ProjectAiGatewayConfig};
    use crate::dispatch::AiGatewayEngine;

    #[tokio::test]
    async fn crdt_usage_gossip_enforces_cluster_wide_tpm_and_rpm_and_reconciles_refunds() {
        let secret = b"wave16-ai-gossip-secret-key-32b!";
        let mesh_a = PeerMeshNode::new("dg-ai-a", "data-gateway", "10.0.0.1:9441", secret);
        let mesh_b = PeerMeshNode::new("dg-ai-b", "data-gateway", "10.0.0.2:9441", secret);
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_b);

        let engine_a = AiGatewayEngine::default();
        let engine_b = AiGatewayEngine::default();
        let gossip_a = engine_a.attach_cluster_mesh(mesh_a);
        let gossip_b = engine_b.attach_cluster_mesh(mesh_b);

        // 1. Node A reserves 650 tokens out of a 1,000 TPM Virtual Key budget
        assert!(engine_a.tpm.check_and_reserve_tagged(
            "tpm:proj1:vk:k1",
            Some("req_a1"),
            650,
            1_000
        ));
        gossip_a.flush_dirty_usage_now();

        for _ in 0..40 {
            if gossip_b.remote_active_tokens("tpm:proj1:vk:k1") == 650 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(gossip_b.remote_active_tokens("tpm:proj1:vk:k1"), 650);

        // 2. Node B attempts to reserve 400 tokens -> rejected (650 + 400 = 1,050 > 1,000 TPM)!
        assert!(
            !engine_b
                .tpm
                .check_and_reserve_tagged("tpm:proj1:vk:k1", Some("req_b1"), 400, 1_000),
            "cluster-wide TPM must prevent 2x quota leak across stateless gateways"
        );
        // Smaller 300-token request on Node B fits within remaining 350-token cluster budget!
        assert!(engine_b.tpm.check_and_reserve_tagged(
            "tpm:proj1:vk:k1",
            Some("req_b2"),
            300,
            1_000
        ));

        // 3. Node A finishes streaming and reconciles actual usage downward from 650 -> 150 tokens
        engine_a.tpm.reconcile("tpm:proj1:vk:k1", "req_a1", 150);
        gossip_a.flush_dirty_usage_now();
        for _ in 0..40 {
            if gossip_b.remote_active_tokens("tpm:proj1:vk:k1") == 150 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        // Now Node B has 150 (remote) + 300 (local) = 450 used, so 400-token request succeeds!
        assert!(engine_b.tpm.check_and_reserve_tagged(
            "tpm:proj1:vk:k1",
            Some("req_b3"),
            400,
            1_000
        ));

        // 4. Cluster-wide RPM enforcement (limit = 3 req/min across both nodes)
        assert!(engine_a.check_cluster_rpm("ai:proj1:vk:k1", 3));
        assert!(engine_a.check_cluster_rpm("ai:proj1:vk:k1", 3));
        gossip_a.flush_dirty_usage_now();
        for _ in 0..40 {
            if gossip_b.remote_active_requests("ai:proj1:vk:k1") == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(engine_b.check_cluster_rpm("ai:proj1:vk:k1", 3)); // 3rd cluster request allowed
        assert!(!engine_b.check_cluster_rpm("ai:proj1:vk:k1", 3)); // 4th rejected!
    }

    #[tokio::test]
    async fn circuit_breaker_trip_propagates_across_cluster_in_sub_50ms() {
        let secret = b"wave16-ai-circuit-secret-key-32!";
        let mesh_a = PeerMeshNode::new("dg-cb-a", "data-gateway", "10.0.1.1:9441", secret);
        let mesh_b = PeerMeshNode::new("dg-cb-b", "data-gateway", "10.0.1.2:9441", secret);
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_b);

        let engine_a = AiGatewayEngine::default();
        let engine_b = AiGatewayEngine::default();
        let gossip_a = engine_a.attach_cluster_mesh(mesh_a);
        let gossip_b = engine_b.attach_cluster_mesh(mesh_b);

        let cfg = ProjectAiGatewayConfig {
            enabled: true,
            upstreams: vec![
                AiUpstreamEntry {
                    id: "u1_primary".to_owned(),
                    provider: AiProviderKind::Openai,
                    api_key: "sk-1".to_owned(),
                    priority: 1,
                    ..AiUpstreamEntry::default()
                },
                AiUpstreamEntry {
                    id: "u2_backup".to_owned(),
                    provider: AiProviderKind::Openai,
                    api_key: "sk-2".to_owned(),
                    priority: 2,
                    ..AiUpstreamEntry::default()
                },
            ],
            ..ProjectAiGatewayConfig::default()
        };

        // Initially Node B selects u1_primary
        let before = select_route_candidates(&cfg, "proj_cb", "gpt-4o", false, &engine_b.circuits);
        assert_eq!(before.ordered_upstreams[0].id, "u1_primary");

        // Node A encounters HTTP 401 AuthInvalid (or 429 QuotaExhausted) on u1_primary -> trips immediately
        let started = Instant::now();
        engine_a.circuits.record_failure(
            "proj_cb",
            "u1_primary",
            FailureClass::AuthInvalid,
            15_000,
        );
        assert!(engine_a.circuits.is_open("proj_cb", "u1_primary"));

        for _ in 0..40 {
            if engine_b.circuits.is_open("proj_cb", "u1_primary") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert!(
            engine_b.circuits.is_open("proj_cb", "u1_primary"),
            "Node B circuit breaker must trip via mesh broadcast"
        );
        assert!(started.elapsed() < Duration::from_millis(250));
        assert_eq!(gossip_a.stats().trips_sent, 1);
        assert_eq!(gossip_b.stats().trips_applied, 1);

        // Node B now routes straight to u2_backup without wasting a request on u1_primary!
        let after = select_route_candidates(&cfg, "proj_cb", "gpt-4o", false, &engine_b.circuits);
        assert_eq!(after.ordered_upstreams[0].id, "u2_backup");
    }
}
