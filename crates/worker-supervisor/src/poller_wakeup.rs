//! High-frequency PGMQ wakeup channel hashing, wakeup signal coalescing,
//! cross-node region-aware `PeerMeshNode` (`MeshChannel::PgmqWake`) relay,
//! and stateful/stateless adaptive poll-interval coordinator.
//!
//! Maintains 100% behavioral and error-code parity with `packages/worker/src/polling.ts`,
//! `packages/worker/src/wakeup.ts`, and `packages/worker/src/job-policy.ts`.

use dashmap::DashMap;
use parking_lot::RwLock;
use ring::digest::{digest, SHA256};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use supacloud_runtime_core::cluster_mesh::{
    normalize_region_tag, resolve_local_region_from_env, MeshChannel, PeerMeshNode,
};

pub const DEFAULT_PGMQ_REGION_AFFINITY_DEFER_MS: u64 = 300;

pub fn validate_queue_name(raw: &str) -> Result<&str, &'static str> {
    if raw.is_empty()
        || raw.len() > 128
        || raw.trim() != raw
        || raw.starts_with("supacloud_internal_")
    {
        return Err("WORKER_QUEUE_INVALID");
    }
    let bytes = raw.as_bytes();
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return Err("WORKER_QUEUE_INVALID");
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
    {
        return Err("WORKER_QUEUE_INVALID");
    }
    Ok(raw)
}

pub fn validate_job_key(raw: &str) -> Result<&str, &'static str> {
    if raw.is_empty() || raw.len() > 200 || raw.trim() != raw {
        return Err("WORKER_JOB_KEY_INVALID");
    }
    let ok = raw
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'@' | b'/' | b'-'));
    if !ok {
        return Err("WORKER_JOB_KEY_INVALID");
    }
    Ok(raw)
}

pub fn validate_optional_region(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    normalize_region_tag(trimmed)
        .map(Some)
        .ok_or("WORKER_REGION_INVALID")
}

pub fn stable_job_key(queue_name: &str, job_key: &str) -> Result<String, &'static str> {
    let q = validate_queue_name(queue_name)?;
    let k = validate_job_key(job_key)?;
    let combined = format!("{q}:{k}");
    validate_job_key(&combined)?;
    Ok(combined)
}

/// Computes the 63-byte PostgreSQL `LISTEN` / `pg_notify` wakeup channel for `queue_name`:
/// `supacloud_pgmq_<first 48 lowercase hex chars of SHA-256(queue_name)>`.
pub fn pgmq_wakeup_channel(queue_name: &str) -> Result<String, &'static str> {
    let validated = validate_queue_name(queue_name)?;
    let hash_hex = hex::encode(digest(&SHA256, validated.as_bytes()).as_ref());
    Ok(format!("supacloud_pgmq_{}", &hash_hex[..48]))
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdaptivePollingPolicy {
    #[serde(default = "default_min_interval_ms")]
    pub min_interval_ms: u64,
    #[serde(default = "default_max_interval_ms")]
    pub max_interval_ms: u64,
    #[serde(default = "default_idle_backoff_factor")]
    pub idle_backoff_factor: f64,
    #[serde(default = "default_region_affinity_defer_ms")]
    pub region_affinity_defer_ms: u64,
}

fn default_min_interval_ms() -> u64 {
    25
}

fn default_max_interval_ms() -> u64 {
    1_000
}

fn default_idle_backoff_factor() -> f64 {
    1.5
}

fn default_region_affinity_defer_ms() -> u64 {
    DEFAULT_PGMQ_REGION_AFFINITY_DEFER_MS
}

impl Default for AdaptivePollingPolicy {
    fn default() -> Self {
        Self {
            min_interval_ms: default_min_interval_ms(),
            max_interval_ms: default_max_interval_ms(),
            idle_backoff_factor: default_idle_backoff_factor(),
            region_affinity_defer_ms: default_region_affinity_defer_ms(),
        }
    }
}

impl AdaptivePollingPolicy {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.min_interval_ms < 1
            || self.max_interval_ms < self.min_interval_ms
            || self.max_interval_ms > 3_600_000
            || self.region_affinity_defer_ms > 60_000
            || !self.idle_backoff_factor.is_finite()
            || !(1.0..=4.0).contains(&self.idle_backoff_factor)
        {
            return Err("WORKER_POLLING_INVALID");
        }
        Ok(())
    }
}

/// Pure interval transition matching `adaptivePollInterval` in `packages/worker/src/polling.ts`.
pub fn compute_next_adaptive_interval_ms(
    policy: &AdaptivePollingPolicy,
    current_interval_ms: u64,
    message_count: Option<u64>,
) -> Result<u64, &'static str> {
    policy.validate()?;
    let base = if current_interval_ms == 0 {
        policy.min_interval_ms
    } else {
        current_interval_ms.clamp(policy.min_interval_ms, policy.max_interval_ms)
    };
    let Some(count) = message_count else {
        return Ok(base);
    };
    if count > 0 {
        return Ok(policy.min_interval_ms);
    }
    let scaled = ((base as f64) * policy.idle_backoff_factor).ceil() as u64;
    Ok(scaled
        .max(policy.min_interval_ms)
        .min(policy.max_interval_ms))
}

#[derive(Debug, Clone)]
struct PollerSlotState {
    policy: AdaptivePollingPolicy,
    current_interval_ms: u64,
    consecutive_empty_polls: u64,
    coalesced_wakeups: u64,
    last_job_key: Option<String>,
    preferred_region: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollEvaluateRequest {
    pub project_ref: String,
    pub queue_name: String,
    #[serde(default)]
    pub policy: AdaptivePollingPolicy,
    pub message_count: Option<u64>,
    #[serde(default)]
    pub preferred_region: Option<String>,
    #[serde(default)]
    pub worker_region: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PollEvaluateResponse {
    pub project_ref: String,
    pub queue_name: String,
    pub wakeup_channel: String,
    pub current_interval_ms: u64,
    pub recommended_sleep_ms: u64,
    pub immediate_rewake: bool,
    pub coalesced_wakeups_drained: u64,
    pub consecutive_empty_polls: u64,
    pub last_wakeup_job_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_region: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_region: Option<String>,
    #[serde(default)]
    pub region_affinity_deferred: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeupSignalRequest {
    pub project_ref: String,
    pub queue_name: String,
    pub job_key: Option<String>,
    #[serde(default)]
    pub preferred_region: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeupSignalResponse {
    pub project_ref: String,
    pub queue_name: String,
    pub channel: String,
    pub payload: String,
    pub pending_wakeups: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_region: Option<String>,
    #[serde(default)]
    pub mesh_peers_woken: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PgmqWakeMeshWire {
    project_ref: String,
    queue_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    job_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preferred_region: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PgmqPollerAffinityStats {
    pub wakeups_relayed: u64,
    pub wakeups_received: u64,
    pub cross_region_polls_deferred: u64,
}

/// Multi-tenant in-memory adaptive polling, regional PGMQ affinity pacing,
/// and `pg_notify` + `PeerMeshNode` wakeup coalescing registry.
pub struct AdaptivePollerCoordinator {
    slots: DashMap<(String, String), PollerSlotState>,
    mesh: RwLock<Option<Arc<PeerMeshNode>>>,
    local_region: RwLock<Option<String>>,
    wakeups_relayed: AtomicU64,
    wakeups_received: AtomicU64,
    cross_region_polls_deferred: AtomicU64,
}

impl Default for AdaptivePollerCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl AdaptivePollerCoordinator {
    pub fn new() -> Self {
        Self {
            slots: DashMap::new(),
            mesh: RwLock::new(None),
            local_region: RwLock::new(resolve_local_region_from_env()),
            wakeups_relayed: AtomicU64::new(0),
            wakeups_received: AtomicU64::new(0),
            cross_region_polls_deferred: AtomicU64::new(0),
        }
    }

    pub fn set_local_region(&self, region: Option<&str>) {
        *self.local_region.write() = region.and_then(normalize_region_tag);
    }

    pub fn local_region(&self) -> Option<String> {
        self.local_region.read().clone()
    }

    pub fn mesh(&self) -> Option<Arc<PeerMeshNode>> {
        self.mesh.read().clone()
    }

    pub fn affinity_stats(&self) -> PgmqPollerAffinityStats {
        PgmqPollerAffinityStats {
            wakeups_relayed: self.wakeups_relayed.load(Ordering::Relaxed),
            wakeups_received: self.wakeups_received.load(Ordering::Relaxed),
            cross_region_polls_deferred: self.cross_region_polls_deferred.load(Ordering::Relaxed),
        }
    }

    /// Wires `PeerMeshNode` into the PGMQ coordinator so `/v1/wakeup/signal` fans out
    /// same-region-first `MeshChannel::PgmqWake` frames to peer `worker-supervisor` nodes.
    pub fn attach_cluster_mesh(self: &Arc<Self>, mesh: Arc<PeerMeshNode>) {
        if let Some(reg) = mesh.region() {
            *self.local_region.write() = Some(reg.to_owned());
        }
        *self.mesh.write() = Some(Arc::clone(&mesh));

        let weak = Arc::downgrade(self);
        mesh.on_receive(move |env| {
            if env.channel != MeshChannel::PgmqWake {
                return;
            }
            let Some(this) = weak.upgrade() else {
                return;
            };
            let Ok(wire) = serde_json::from_slice::<PgmqWakeMeshWire>(&env.payload) else {
                return;
            };
            this.wakeups_received.fetch_add(1, Ordering::Relaxed);
            let _ = this.apply_wakeup_slot(
                wire.project_ref,
                wire.queue_name,
                wire.job_key,
                wire.preferred_region,
                false,
            );
        });
    }

    fn target_region_has_live_peer_worker(&self, target_region: &str) -> bool {
        match self.mesh.read().as_ref() {
            Some(mesh) => mesh.has_role_in_region("worker-supervisor", target_region),
            None => true,
        }
    }

    fn should_wake_local_for_region(&self, preferred_region: Option<&str>) -> bool {
        let Some(pref) = preferred_region.filter(|r| !r.is_empty() && *r != "local") else {
            return true;
        };
        let Some(local_reg) = self.local_region() else {
            return true;
        };
        if local_reg == pref {
            return true;
        }
        // Instant 0ms failover if no worker-supervisor is alive in `pref`!
        !self.target_region_has_live_peer_worker(pref)
    }

    pub fn evaluate_poll(
        &self,
        req: PollEvaluateRequest,
    ) -> Result<PollEvaluateResponse, &'static str> {
        req.policy.validate()?;
        let channel = pgmq_wakeup_channel(&req.queue_name)?;
        let req_pref = validate_optional_region(req.preferred_region.as_deref())?;
        let req_worker_reg = validate_optional_region(req.worker_region.as_deref())?;
        let effective_worker_reg = req_worker_reg.or_else(|| self.local_region());

        let key = (req.project_ref.clone(), req.queue_name.clone());
        let mut slot = self.slots.entry(key).or_insert_with(|| PollerSlotState {
            policy: req.policy,
            current_interval_ms: req.policy.min_interval_ms,
            consecutive_empty_polls: 0,
            coalesced_wakeups: 0,
            last_job_key: None,
            preferred_region: req_pref.clone(),
        });
        slot.policy = req.policy;
        if req_pref.is_some() {
            slot.preferred_region = req_pref;
        }
        let effective_pref = slot.preferred_region.clone();

        let drained_wakeups = slot.coalesced_wakeups;
        slot.coalesced_wakeups = 0;
        let last_job_key = slot.last_job_key.take();

        if drained_wakeups > 0 {
            slot.current_interval_ms = req.policy.min_interval_ms;
            slot.consecutive_empty_polls = 0;
            return Ok(PollEvaluateResponse {
                project_ref: req.project_ref,
                queue_name: req.queue_name,
                wakeup_channel: channel,
                current_interval_ms: slot.current_interval_ms,
                recommended_sleep_ms: 0,
                immediate_rewake: true,
                coalesced_wakeups_drained: drained_wakeups,
                consecutive_empty_polls: 0,
                last_wakeup_job_key: last_job_key,
                preferred_region: effective_pref,
                worker_region: effective_worker_reg,
                region_affinity_deferred: false,
            });
        }

        let next = compute_next_adaptive_interval_ms(
            &slot.policy,
            slot.current_interval_ms,
            req.message_count,
        )?;
        slot.current_interval_ms = next;
        match req.message_count {
            Some(0) => {
                slot.consecutive_empty_polls = slot.consecutive_empty_polls.saturating_add(1)
            }
            Some(_) => slot.consecutive_empty_polls = 0,
            None => {}
        }

        let mut recommended_sleep_ms = slot.current_interval_ms;
        let mut region_affinity_deferred = false;
        if let (Some(ref pref), Some(ref worker_reg)) = (&effective_pref, &effective_worker_reg) {
            if pref != "local"
                && pref != worker_reg
                && slot.policy.region_affinity_defer_ms > 0
                && req.message_count.unwrap_or(0) == 0
                && self.target_region_has_live_peer_worker(pref)
            {
                let floor = slot
                    .policy
                    .region_affinity_defer_ms
                    .clamp(slot.policy.min_interval_ms, slot.policy.max_interval_ms);
                if recommended_sleep_ms < floor {
                    recommended_sleep_ms = floor;
                }
                region_affinity_deferred = true;
                self.cross_region_polls_deferred
                    .fetch_add(1, Ordering::Relaxed);
            }
        }

        Ok(PollEvaluateResponse {
            project_ref: req.project_ref,
            queue_name: req.queue_name,
            wakeup_channel: channel,
            current_interval_ms: slot.current_interval_ms,
            recommended_sleep_ms,
            immediate_rewake: false,
            coalesced_wakeups_drained: 0,
            consecutive_empty_polls: slot.consecutive_empty_polls,
            last_wakeup_job_key: None,
            preferred_region: effective_pref,
            worker_region: effective_worker_reg,
            region_affinity_deferred,
        })
    }

    pub fn signal_wakeup(
        &self,
        req: WakeupSignalRequest,
    ) -> Result<WakeupSignalResponse, &'static str> {
        let pref = validate_optional_region(req.preferred_region.as_deref())?
            .or_else(|| self.local_region());
        self.apply_wakeup_slot(req.project_ref, req.queue_name, req.job_key, pref, true)
    }

    fn apply_wakeup_slot(
        &self,
        project_ref: String,
        queue_name: String,
        job_key: Option<String>,
        preferred_region: Option<String>,
        relay_over_mesh: bool,
    ) -> Result<WakeupSignalResponse, &'static str> {
        let channel = pgmq_wakeup_channel(&queue_name)?;
        let payload = match job_key.as_deref() {
            Some(raw) if !raw.is_empty() => validate_job_key(raw)?.to_owned(),
            _ => String::new(),
        };
        let wake_local = self.should_wake_local_for_region(preferred_region.as_deref());
        let key = (project_ref.clone(), queue_name.clone());
        let pending_wakeups = {
            let mut slot = self.slots.entry(key).or_insert_with(|| {
                let default_pol = AdaptivePollingPolicy::default();
                PollerSlotState {
                    policy: default_pol,
                    current_interval_ms: default_pol.min_interval_ms,
                    consecutive_empty_polls: 0,
                    coalesced_wakeups: 0,
                    last_job_key: None,
                    preferred_region: preferred_region.clone(),
                }
            });
            if preferred_region.is_some() {
                slot.preferred_region = preferred_region.clone();
            }
            if wake_local {
                slot.coalesced_wakeups = slot.coalesced_wakeups.saturating_add(1);
                slot.current_interval_ms = slot.policy.min_interval_ms;
                if !payload.is_empty() {
                    slot.last_job_key = Some(payload.clone());
                }
            }
            slot.coalesced_wakeups
        };

        let mut mesh_peers_woken = 0usize;
        if relay_over_mesh {
            let maybe_mesh = self.mesh.read().clone();
            if let Some(mesh) = maybe_mesh {
                let wire = PgmqWakeMeshWire {
                    project_ref: project_ref.clone(),
                    queue_name: queue_name.clone(),
                    job_key: (!payload.is_empty()).then(|| payload.clone()),
                    preferred_region: preferred_region.clone(),
                };
                if let Ok(bytes) = serde_json::to_vec(&wire) {
                    mesh_peers_woken = mesh.broadcast_to_role_prefer_region(
                        "worker-supervisor",
                        preferred_region.as_deref(),
                        MeshChannel::PgmqWake,
                        Some(&project_ref),
                        &queue_name,
                        bytes,
                    );
                    if mesh_peers_woken > 0 {
                        self.wakeups_relayed.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        }

        Ok(WakeupSignalResponse {
            project_ref,
            queue_name,
            channel,
            payload,
            pending_wakeups,
            preferred_region,
            mesh_peers_woken,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn wakeup_channel_and_adaptive_backoff_match_ts_worker_contracts() {
        let ch = pgmq_wakeup_channel("scw_reports_v1").unwrap();
        assert_eq!(ch.len(), 63);
        assert!(ch.starts_with("supacloud_pgmq_"));
        assert_eq!(
            pgmq_wakeup_channel("supacloud_internal_q"),
            Err("WORKER_QUEUE_INVALID")
        );

        let coord = AdaptivePollerCoordinator::new();
        coord.set_local_region(None);
        let pol = AdaptivePollingPolicy {
            min_interval_ms: 25,
            max_interval_ms: 100,
            idle_backoff_factor: 1.5,
            region_affinity_defer_ms: 300,
        };
        // Empty poll 1: 25 * 1.5 = ceil(37.5) = 38
        let r1 = coord
            .evaluate_poll(PollEvaluateRequest {
                project_ref: "proj-a".into(),
                queue_name: "scw_reports_v1".into(),
                policy: pol,
                message_count: Some(0),
                preferred_region: None,
                worker_region: None,
            })
            .unwrap();
        assert_eq!(r1.current_interval_ms, 38);
        assert_eq!(r1.recommended_sleep_ms, 38);
        assert!(!r1.region_affinity_deferred);

        // Empty poll 2: 38 * 1.5 = 57
        let r2 = coord
            .evaluate_poll(PollEvaluateRequest {
                project_ref: "proj-a".into(),
                queue_name: "scw_reports_v1".into(),
                policy: pol,
                message_count: Some(0),
                preferred_region: None,
                worker_region: None,
            })
            .unwrap();
        assert_eq!(r2.current_interval_ms, 57);

        // Coalesced wakeup signals reset interval and recommend 0ms immediate rewake
        let sig = coord
            .signal_wakeup(WakeupSignalRequest {
                project_ref: "proj-a".into(),
                queue_name: "scw_reports_v1".into(),
                job_key: Some("report:42".into()),
                preferred_region: None,
            })
            .unwrap();
        assert_eq!(sig.pending_wakeups, 1);

        let r3 = coord
            .evaluate_poll(PollEvaluateRequest {
                project_ref: "proj-a".into(),
                queue_name: "scw_reports_v1".into(),
                policy: pol,
                message_count: Some(0),
                preferred_region: None,
                worker_region: None,
            })
            .unwrap();
        assert!(r3.immediate_rewake);
        assert_eq!(r3.recommended_sleep_ms, 0);
        assert_eq!(r3.current_interval_ms, 25);
        assert_eq!(r3.last_wakeup_job_key.as_deref(), Some("report:42"));
    }

    #[tokio::test]
    async fn regional_pgmq_wakeup_relays_to_same_region_peer_and_defers_remote_poller_until_failover(
    ) {
        let secret = b"pgmq-regional-mesh-secret-32byte";
        let mesh_sg_a = PeerMeshNode::new_with_region(
            "wk-sg-a",
            "worker-supervisor",
            "10.1.0.1:9443",
            Some("ap-southeast-1"),
            secret,
        );
        let mesh_sg_b = PeerMeshNode::new_with_region(
            "wk-sg-b",
            "worker-supervisor",
            "10.1.0.2:9443",
            Some("ap-southeast-1"),
            secret,
        );
        let mesh_eu = PeerMeshNode::new_with_region(
            "wk-eu-a",
            "worker-supervisor",
            "10.2.0.1:9443",
            Some("eu-central-1"),
            secret,
        );
        PeerMeshNode::connect_duplex_pair(&mesh_sg_a, &mesh_sg_b);
        PeerMeshNode::connect_duplex_pair(&mesh_sg_a, &mesh_eu);
        PeerMeshNode::connect_duplex_pair(&mesh_sg_b, &mesh_eu);

        let coord_sg_a = Arc::new(AdaptivePollerCoordinator::new());
        let coord_sg_b = Arc::new(AdaptivePollerCoordinator::new());
        let coord_eu = Arc::new(AdaptivePollerCoordinator::new());
        coord_sg_a.attach_cluster_mesh(Arc::clone(&mesh_sg_a));
        coord_sg_b.attach_cluster_mesh(Arc::clone(&mesh_sg_b));
        coord_eu.attach_cluster_mesh(Arc::clone(&mesh_eu));

        // 1. Producer on wk-sg-a signals wakeup for ap-southeast-1: wakes wk-sg-b (same region), not wk-eu-a
        let sig = coord_sg_a
            .signal_wakeup(WakeupSignalRequest {
                project_ref: "proj-geo".into(),
                queue_name: "scw_invoices_v1".into(),
                job_key: Some("inv:9001".into()),
                preferred_region: Some("AP-Southeast-1".into()),
            })
            .unwrap();
        assert_eq!(sig.preferred_region.as_deref(), Some("ap-southeast-1"));
        assert_eq!(sig.mesh_peers_woken, 1);

        for _ in 0..40 {
            if coord_sg_b.affinity_stats().wakeups_received > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(coord_sg_b.affinity_stats().wakeups_received, 1);
        assert_eq!(coord_eu.affinity_stats().wakeups_received, 0);

        let pol = AdaptivePollingPolicy {
            min_interval_ms: 25,
            max_interval_ms: 1_000,
            idle_backoff_factor: 1.5,
            region_affinity_defer_ms: 350,
        };
        // Peer wk-sg-b gets immediate 0ms rewake
        let sg_b_poll = coord_sg_b
            .evaluate_poll(PollEvaluateRequest {
                project_ref: "proj-geo".into(),
                queue_name: "scw_invoices_v1".into(),
                policy: pol,
                message_count: Some(0),
                preferred_region: None,
                worker_region: None,
            })
            .unwrap();
        assert!(sg_b_poll.immediate_rewake);
        assert_eq!(sg_b_poll.recommended_sleep_ms, 0);
        assert_eq!(sg_b_poll.last_wakeup_job_key.as_deref(), Some("inv:9001"));

        // Remote wk-eu-a defers polling to >= 350ms while ap-southeast-1 workers are alive
        let eu_poll = coord_eu
            .evaluate_poll(PollEvaluateRequest {
                project_ref: "proj-geo".into(),
                queue_name: "scw_invoices_v1".into(),
                policy: pol,
                message_count: Some(0),
                preferred_region: Some("ap-southeast-1".into()),
                worker_region: None,
            })
            .unwrap();
        assert!(eu_poll.region_affinity_deferred);
        assert_eq!(eu_poll.recommended_sleep_ms, 350);

        // 2. Simulate full outage of ap-southeast-1 workers -> wk-eu-a immediately stops deferring!
        mesh_eu.evict_peer("wk-sg-a");
        mesh_eu.evict_peer("wk-sg-b");
        let eu_failover_poll = coord_eu
            .evaluate_poll(PollEvaluateRequest {
                project_ref: "proj-geo".into(),
                queue_name: "scw_invoices_v1".into(),
                policy: pol,
                message_count: None,
                preferred_region: Some("ap-southeast-1".into()),
                worker_region: None,
            })
            .unwrap();
        assert!(!eu_failover_poll.region_affinity_deferred);
        assert!(eu_failover_poll.recommended_sleep_ms < 350);
    }
}
