//! Zero-Middleware Cross-Node Scale-to-Zero Singleflight Wake Coordinator (`MeshChannel::JitWake`).
//!
//! Eliminates duplicate cold-start boot storms when concurrent PostgreSQL / HTTP requests
//! for a hibernating tenant hit the same or different `supacloud-jit-gateway` instances:
//! - **Single-Node Mode (`mesh == None` or `peer_count == 0`)**: Coalesces concurrent local
//!   connections in-memory (`O(1)` atomic peer check, zero JSON serialization, zero sockets).
//! - **Distributed Cluster Mode (`peer_count >= 1`)**: Broadcasts lightweight 1-hop
//!   `WakeStarted` / `WakeCompleted` frames over `MeshChannel::JitWake` so connections
//!   arriving on Node B wait on Node A's in-flight wake (< 50ms completion fanout) and
//!   automatically fall back to a local wake attempt if Node A disconnects or times out.

use crate::wake_proxy::{BoxWakeFuture, ProjectWakeResolver, WakeDecision};
use bytes::Bytes;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use supacloud_runtime_core::cluster_mesh::{
    MeshChannel, MeshEnvelope, PeerMeshNode, PostgresClusterDiscovery,
};
use supacloud_runtime_core::security::system_time_to_ms;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

pub const DEFAULT_JIT_WAKE_LEASE_TTL_MS: u64 = 15_000;
pub const DEFAULT_REMOTE_WAKE_WAIT_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_TRACKED_IN_FLIGHT_WAKES: usize = 4_096;

pub fn canonical_wake_key(database: Option<&str>, user: Option<&str>) -> Option<String> {
    let db = database.map(str::trim).filter(|s| !s.is_empty())?;
    if let Some(pref) = db.strip_prefix("supa_").filter(|s| !s.is_empty()) {
        return Some(format!("ref:{}", pref.to_ascii_lowercase()));
    }
    let usr = user.map(str::trim).unwrap_or("");
    Some(format!(
        "db:{}:u:{}",
        db.to_ascii_lowercase(),
        usr.to_ascii_lowercase()
    ))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum JitWakeWireMessage {
    WakeStarted {
        wake_key: String,
        holder_node_id: String,
        expires_at_ms: u64,
    },
    WakeCompleted {
        wake_key: String,
        holder_node_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_ref: Option<String>,
        allowed: bool,
        woke: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct JitClusterWakeStats {
    pub single_node_short_circuit: bool,
    pub local_wakes_started: u64,
    pub coalesced_local_waiters: u64,
    pub coalesced_remote_waiters: u64,
    pub remote_wake_frames_received: u64,
}

type SharedWakeResult = Result<Option<(String, WakeDecision)>, String>;

struct InFlightWakeSlot {
    holder_node_id: String,
    is_remote: bool,
    expires_at_ms: u64,
    notify: Notify,
    outcome: Mutex<Option<SharedWakeResult>>,
}

pub struct ClusterSingleflightWakeResolver {
    inner: Arc<dyn ProjectWakeResolver>,
    mesh: Option<Arc<PeerMeshNode>>,
    remote_wait_timeout: Duration,
    in_flight: Mutex<HashMap<String, Arc<InFlightWakeSlot>>>,
    local_wakes_started: AtomicU64,
    coalesced_local_waiters: AtomicU64,
    coalesced_remote_waiters: AtomicU64,
    remote_wake_frames_received: AtomicU64,
}

impl ClusterSingleflightWakeResolver {
    pub fn new(inner: Arc<dyn ProjectWakeResolver>, mesh: Option<Arc<PeerMeshNode>>) -> Arc<Self> {
        Self::new_with_timeout(inner, mesh, DEFAULT_REMOTE_WAKE_WAIT_TIMEOUT)
    }

    pub fn new_with_timeout(
        inner: Arc<dyn ProjectWakeResolver>,
        mesh: Option<Arc<PeerMeshNode>>,
        remote_wait_timeout: Duration,
    ) -> Arc<Self> {
        let resolver = Arc::new(Self {
            inner,
            mesh,
            remote_wait_timeout: remote_wait_timeout.max(Duration::from_millis(50)),
            in_flight: Mutex::new(HashMap::new()),
            local_wakes_started: AtomicU64::new(0),
            coalesced_local_waiters: AtomicU64::new(0),
            coalesced_remote_waiters: AtomicU64::new(0),
            remote_wake_frames_received: AtomicU64::new(0),
        });
        resolver.attach_mesh_listeners();
        resolver
    }

    fn attach_mesh_listeners(self: &Arc<Self>) {
        let Some(ref mesh) = self.mesh else {
            return;
        };
        let weak_msg = Arc::downgrade(self);
        mesh.on_receive(move |env: &MeshEnvelope| {
            if env.channel != MeshChannel::JitWake {
                return;
            }
            let Some(this) = weak_msg.upgrade() else {
                return;
            };
            if let Ok(msg) = serde_json::from_slice::<JitWakeWireMessage>(&env.payload) {
                this.apply_inbound_wire_message(msg);
            }
        });

        let weak_disc = Arc::downgrade(self);
        mesh.on_peer_disconnected(move |peer_id: &str| {
            let Some(this) = weak_disc.upgrade() else {
                return;
            };
            this.abort_remote_slots_for_peer(peer_id);
        });
    }

    fn apply_inbound_wire_message(&self, msg: JitWakeWireMessage) {
        self.remote_wake_frames_received
            .fetch_add(1, Ordering::Relaxed);
        let now_ms = system_time_to_ms(SystemTime::now());
        match msg {
            JitWakeWireMessage::WakeStarted {
                wake_key,
                holder_node_id,
                expires_at_ms,
            } => {
                if wake_key.is_empty()
                    || wake_key.len() > 256
                    || expires_at_ms <= now_ms
                    || self
                        .mesh
                        .as_ref()
                        .is_some_and(|m| m.node_id() == holder_node_id)
                {
                    return;
                }
                let mut guard = self.in_flight.lock();
                if guard.len() >= MAX_TRACKED_IN_FLIGHT_WAKES {
                    guard.retain(|_, s| s.expires_at_ms > now_ms);
                    if guard.len() >= MAX_TRACKED_IN_FLIGHT_WAKES {
                        return;
                    }
                }
                if let Some(existing) = guard.get(&wake_key) {
                    if existing.expires_at_ms > now_ms {
                        return;
                    }
                }
                guard.insert(
                    wake_key,
                    Arc::new(InFlightWakeSlot {
                        holder_node_id,
                        is_remote: true,
                        expires_at_ms,
                        notify: Notify::new(),
                        outcome: Mutex::new(None),
                    }),
                );
            }
            JitWakeWireMessage::WakeCompleted {
                wake_key,
                holder_node_id,
                project_ref,
                allowed,
                woke,
                reason,
                error,
            } => {
                let slot_opt = {
                    let mut guard = self.in_flight.lock();
                    if guard
                        .get(&wake_key)
                        .is_some_and(|s| s.is_remote && s.holder_node_id == holder_node_id)
                    {
                        guard.remove(&wake_key)
                    } else {
                        None
                    }
                };
                if let Some(slot) = slot_opt {
                    let shared: SharedWakeResult = if let Some(err) = error {
                        Err(err)
                    } else if let Some(pref) = project_ref {
                        Ok(Some((
                            pref,
                            WakeDecision {
                                allowed,
                                woke,
                                reason,
                            },
                        )))
                    } else {
                        Ok(None)
                    };
                    *slot.outcome.lock() = Some(shared);
                    slot.notify.notify_waiters();
                }
            }
        }
    }

    fn abort_remote_slots_for_peer(&self, peer_id: &str) {
        let mut aborted = Vec::new();
        {
            let mut guard = self.in_flight.lock();
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, s)| s.is_remote && s.holder_node_id == peer_id)
                .map(|(k, _)| k.clone())
                .collect();
            for k in keys {
                if let Some(slot) = guard.remove(&k) {
                    aborted.push(slot);
                }
            }
        }
        for slot in aborted {
            // Leaving `outcome` as `None` signals parked waiters to retry locally immediately!
            slot.notify.notify_waiters();
        }
    }

    fn broadcast_wire_message(&self, msg: &JitWakeWireMessage, topic: &str) {
        let Some(ref mesh) = self.mesh else {
            return;
        };
        if mesh.is_single_node() {
            return;
        }
        if let Ok(bytes) = serde_json::to_vec(msg) {
            let _ = mesh.broadcast_to_role_prefer_region(
                "jit-gateway",
                None,
                MeshChannel::JitWake,
                None,
                topic,
                Bytes::from(bytes.clone()),
            );
            // If peer regions also host jit-gateway, fan out to all jit-gateway nodes:
            if mesh.peer_regions().len() > 1 {
                let _ = mesh.broadcast(MeshChannel::JitWake, None, topic, Bytes::from(bytes));
            }
        }
    }

    pub fn stats(&self) -> JitClusterWakeStats {
        let single_node = self.mesh.as_ref().is_none_or(|m| m.is_single_node());
        JitClusterWakeStats {
            single_node_short_circuit: single_node,
            local_wakes_started: self.local_wakes_started.load(Ordering::Relaxed),
            coalesced_local_waiters: self.coalesced_local_waiters.load(Ordering::Relaxed),
            coalesced_remote_waiters: self.coalesced_remote_waiters.load(Ordering::Relaxed),
            remote_wake_frames_received: self.remote_wake_frames_received.load(Ordering::Relaxed),
        }
    }

    fn secondary_waiter_result(shared: &SharedWakeResult) -> SharedWakeResult {
        match shared {
            Ok(Some((pref, dec))) => Ok(Some((
                pref.clone(),
                WakeDecision {
                    allowed: dec.allowed,
                    // Only the leader connection reports `woke = true` so `wake_triggers`
                    // accurately counts real upstream cold-start invocations.
                    woke: false,
                    reason: dec.reason.clone(),
                },
            ))),
            Ok(None) => Ok(None),
            Err(e) => Err(e.clone()),
        }
    }
}

impl ProjectWakeResolver for ClusterSingleflightWakeResolver {
    fn resolve_and_wake<'a>(
        &'a self,
        database: Option<&'a str>,
        user: Option<&'a str>,
    ) -> BoxWakeFuture<'a, Result<Option<(String, WakeDecision)>, String>> {
        Box::pin(async move {
            let Some(wake_key) = canonical_wake_key(database, user) else {
                return self.inner.resolve_and_wake(database, user).await;
            };

            loop {
                let now_ms = system_time_to_ms(SystemTime::now());
                let local_node_id = self
                    .mesh
                    .as_ref()
                    .map(|m| m.node_id().to_owned())
                    .unwrap_or_else(|| "jit-local".to_owned());

                enum Action {
                    WaitExisting(Arc<InFlightWakeSlot>),
                    RunLeader(Arc<InFlightWakeSlot>),
                }

                let action = {
                    let mut guard = self.in_flight.lock();
                    if let Some(existing) = guard.get(&wake_key) {
                        if existing.expires_at_ms > now_ms {
                            Action::WaitExisting(Arc::clone(existing))
                        } else {
                            guard.remove(&wake_key);
                            let slot = Arc::new(InFlightWakeSlot {
                                holder_node_id: local_node_id.clone(),
                                is_remote: false,
                                expires_at_ms: now_ms.saturating_add(DEFAULT_JIT_WAKE_LEASE_TTL_MS),
                                notify: Notify::new(),
                                outcome: Mutex::new(None),
                            });
                            guard.insert(wake_key.clone(), Arc::clone(&slot));
                            Action::RunLeader(slot)
                        }
                    } else {
                        let slot = Arc::new(InFlightWakeSlot {
                            holder_node_id: local_node_id.clone(),
                            is_remote: false,
                            expires_at_ms: now_ms.saturating_add(DEFAULT_JIT_WAKE_LEASE_TTL_MS),
                            notify: Notify::new(),
                            outcome: Mutex::new(None),
                        });
                        guard.insert(wake_key.clone(), Arc::clone(&slot));
                        Action::RunLeader(slot)
                    }
                };

                match action {
                    Action::WaitExisting(slot) => {
                        if slot.is_remote {
                            self.coalesced_remote_waiters
                                .fetch_add(1, Ordering::Relaxed);
                        } else {
                            self.coalesced_local_waiters.fetch_add(1, Ordering::Relaxed);
                        }
                        let notified = slot.notify.notified();
                        tokio::pin!(notified);
                        notified.as_mut().enable();
                        if let Some(ref ready) = *slot.outcome.lock() {
                            return Self::secondary_waiter_result(ready);
                        }
                        let wait_res =
                            tokio::time::timeout(self.remote_wait_timeout, notified).await;
                        if wait_res.is_ok() {
                            if let Some(ref ready) = *slot.outcome.lock() {
                                if slot.is_remote && ready.is_err() {
                                    // Remote holder failed; fall through and retry locally!
                                } else {
                                    return Self::secondary_waiter_result(ready);
                                }
                            }
                        }
                        // Timed out or remote peer disconnected: evict stale slot and retry as leader!
                        {
                            let mut guard = self.in_flight.lock();
                            if guard
                                .get(&wake_key)
                                .is_some_and(|cur| Arc::ptr_eq(cur, &slot))
                            {
                                guard.remove(&wake_key);
                            }
                        }
                        continue;
                    }
                    Action::RunLeader(slot) => {
                        self.local_wakes_started.fetch_add(1, Ordering::Relaxed);
                        self.broadcast_wire_message(
                            &JitWakeWireMessage::WakeStarted {
                                wake_key: wake_key.clone(),
                                holder_node_id: local_node_id.clone(),
                                expires_at_ms: slot.expires_at_ms,
                            },
                            &wake_key,
                        );

                        let res = self.inner.resolve_and_wake(database, user).await;
                        *slot.outcome.lock() = Some(res.clone());
                        {
                            let mut guard = self.in_flight.lock();
                            if guard
                                .get(&wake_key)
                                .is_some_and(|cur| Arc::ptr_eq(cur, &slot))
                            {
                                guard.remove(&wake_key);
                            }
                        }
                        slot.notify.notify_waiters();

                        let completed_msg = match &res {
                            Ok(Some((pref, dec))) => JitWakeWireMessage::WakeCompleted {
                                wake_key: wake_key.clone(),
                                holder_node_id: local_node_id,
                                project_ref: Some(pref.clone()),
                                allowed: dec.allowed,
                                woke: dec.woke,
                                reason: dec.reason.clone(),
                                error: None,
                            },
                            Ok(None) => JitWakeWireMessage::WakeCompleted {
                                wake_key: wake_key.clone(),
                                holder_node_id: local_node_id,
                                project_ref: None,
                                allowed: true,
                                woke: false,
                                reason: None,
                                error: None,
                            },
                            Err(err) => JitWakeWireMessage::WakeCompleted {
                                wake_key: wake_key.clone(),
                                holder_node_id: local_node_id,
                                project_ref: None,
                                allowed: false,
                                woke: false,
                                reason: None,
                                error: Some(err.clone()),
                            },
                        };
                        self.broadcast_wire_message(&completed_msg, &wake_key);
                        return res;
                    }
                }
            }
        })
    }
}

/// Optionally bootstraps `jit-gateway`'s `PeerMeshNode` + PostgreSQL node discovery loop
/// when `SUPACLOUD_CLUSTER_MESH_ADDR` (or `CLUSTER_MESH_BIND_ADDR`) is configured.
pub async fn spawn_jit_cluster_mesh_from_env(
    cancel: CancellationToken,
) -> Option<Arc<PeerMeshNode>> {
    let (mesh, bind_addr) = PeerMeshNode::from_env_optional("jit-gateway")?;
    match tokio::net::TcpListener::bind(&bind_addr).await {
        Ok(listener) => {
            info!(
                node_id = %mesh.node_id(),
                region = ?mesh.region(),
                bind = %bind_addr,
                advertise = %mesh.advertise_addr(),
                "supacloud-jit-gateway cluster peer mesh active"
            );
            tokio::spawn(Arc::clone(&mesh).serve_tcp_listener(listener, cancel.clone()));
            let dsn = std::env::var("SUPACLOUD_CLUSTER_DATABASE_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    std::env::var("DATABASE_URL")
                        .ok()
                        .filter(|s| !s.trim().is_empty())
                });
            if let Some(dsn) = dsn {
                if let Ok(write_pool) = supacloud_runtime_core::pg_pool::build_pg_pool(&dsn, 2) {
                    let read_pool = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URL")
                        .ok()
                        .filter(|s| !s.trim().is_empty())
                        .and_then(|r| supacloud_runtime_core::pg_pool::build_pg_pool(&r, 2).ok());
                    let discovery =
                        Arc::new(PostgresClusterDiscovery::new(write_pool, read_pool, 15_000));
                    mesh.spawn_discovery_loop(discovery, Duration::from_secs(3), cancel);
                }
            }
            Some(mesh)
        }
        Err(err) => {
            warn!(bind = %bind_addr, %err, "jit-gateway failed to bind cluster mesh listener");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    struct SlowWakeResolver {
        calls: AtomicUsize,
        delay: Duration,
    }

    impl ProjectWakeResolver for SlowWakeResolver {
        fn resolve_and_wake<'a>(
            &'a self,
            database: Option<&'a str>,
            _user: Option<&'a str>,
        ) -> BoxWakeFuture<'a, Result<Option<(String, WakeDecision)>, String>> {
            Box::pin(async move {
                self.calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(self.delay).await;
                let pref = database
                    .unwrap_or("supa_demo")
                    .strip_prefix("supa_")
                    .unwrap_or("demo")
                    .to_owned();
                Ok(Some((
                    pref,
                    WakeDecision {
                        allowed: true,
                        woke: true,
                        reason: None,
                    },
                )))
            })
        }
    }

    #[tokio::test]
    async fn single_node_coalesces_concurrent_wake_storm_with_zero_mesh_overhead() {
        let inner = Arc::new(SlowWakeResolver {
            calls: AtomicUsize::new(0),
            delay: Duration::from_millis(60),
        });
        let singleflight = ClusterSingleflightWakeResolver::new(inner.clone(), None);
        assert!(singleflight.stats().single_node_short_circuit);

        let mut tasks = Vec::new();
        for _ in 0..8 {
            let sf = Arc::clone(&singleflight);
            tasks.push(tokio::spawn(async move {
                sf.resolve_and_wake(Some("supa_proj_sleep_1"), Some("postgres"))
                    .await
                    .unwrap()
                    .unwrap()
            }));
        }
        let mut woke_leaders = 0usize;
        for t in tasks {
            let (pref, dec) = t.await.unwrap();
            assert_eq!(pref, "proj_sleep_1");
            assert!(dec.allowed);
            if dec.woke {
                woke_leaders += 1;
            }
        }
        assert_eq!(
            inner.calls.load(Ordering::SeqCst),
            1,
            "8 concurrent connections must coalesce into 1 upstream wake HTTP call"
        );
        assert_eq!(woke_leaders, 1);
        assert_eq!(singleflight.stats().coalesced_local_waiters, 7);
    }

    #[tokio::test]
    async fn multi_node_jit_wake_deduplicates_cross_node_cold_start_storm_and_recovers_on_timeout()
    {
        let secret = b"wave17-jit-wake-hmac-secret-32b!";
        let mesh_a = PeerMeshNode::new_with_region(
            "jit-tyo-a",
            "jit-gateway",
            "10.1.0.21:9446",
            Some("ap-northeast-1"),
            secret,
        );
        let mesh_b = PeerMeshNode::new_with_region(
            "jit-tyo-b",
            "jit-gateway",
            "10.1.0.22:9446",
            Some("ap-northeast-1"),
            secret,
        );
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_b);

        let inner_a = Arc::new(SlowWakeResolver {
            calls: AtomicUsize::new(0),
            delay: Duration::from_millis(90),
        });
        let inner_b = Arc::new(SlowWakeResolver {
            calls: AtomicUsize::new(0),
            delay: Duration::from_millis(40),
        });

        let sf_a = ClusterSingleflightWakeResolver::new_with_timeout(
            inner_a.clone(),
            Some(Arc::clone(&mesh_a)),
            Duration::from_millis(500),
        );
        let sf_b = ClusterSingleflightWakeResolver::new_with_timeout(
            inner_b.clone(),
            Some(Arc::clone(&mesh_b)),
            Duration::from_millis(120),
        );

        // 1. Node A starts waking `supa_proj_hibernate`; 20ms later Node B receives a connection
        //    for the same sleeping project -> Node B waits on Node A's WakeCompleted frame
        //    instead of firing a duplicate cold-start boot storm!
        let sf_a_run = Arc::clone(&sf_a);
        let task_a = tokio::spawn(async move {
            sf_a_run
                .resolve_and_wake(Some("supa_proj_hibernate"), Some("postgres"))
                .await
                .unwrap()
                .unwrap()
        });
        tokio::time::sleep(Duration::from_millis(25)).await;

        let (pref_b, dec_b) = sf_b
            .resolve_and_wake(Some("supa_proj_hibernate"), Some("postgres"))
            .await
            .unwrap()
            .unwrap();
        let (pref_a, dec_a) = task_a.await.unwrap();

        assert_eq!(pref_a, "proj_hibernate");
        assert!(dec_a.woke);
        assert_eq!(pref_b, "proj_hibernate");
        assert!(dec_b.allowed);
        assert!(!dec_b.woke);
        assert_eq!(inner_a.calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            inner_b.calls.load(Ordering::SeqCst),
            0,
            "Node B must not trigger duplicate wake while Node A wake is in flight"
        );
        assert_eq!(sf_b.stats().coalesced_remote_waiters, 1);

        // 2. Simulate stalled/crashed remote holder: inject an orphaned WakeStarted that never
        //    completes -> Node B times out after 120ms and seamlessly falls back to local wake!
        sf_b.apply_inbound_wire_message(JitWakeWireMessage::WakeStarted {
            wake_key: "ref:proj_stalled".to_owned(),
            holder_node_id: "jit-ghost-node".to_owned(),
            expires_at_ms: system_time_to_ms(SystemTime::now()) + 10_000,
        });
        let (pref_recovered, dec_recovered) = sf_b
            .resolve_and_wake(Some("supa_proj_stalled"), Some("postgres"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pref_recovered, "proj_stalled");
        assert!(dec_recovered.woke);
        assert_eq!(inner_b.calls.load(Ordering::SeqCst), 1);
    }
}
