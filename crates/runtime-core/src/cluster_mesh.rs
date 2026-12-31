//! Embedded Safe-Rust Peer Mesh & PostgreSQL 19 Region-Aware Node Discovery.
//!
//! Enables zero-middleware dual-mode operation across SupaCloud Rust daemons
//! (`data-gateway`, `realtime-gateway`, `control-bff`, `worker-supervisor`, `opsd`):
//! - **Single-Node Mode (`peer_count == 0`)**: `PeerMeshNode::broadcast` short-circuits
//!   in `O(1)` via a single atomic load with zero serialization, zero HMAC hashing,
//!   and zero heap allocations.
//! - **Distributed Cluster Mode (`peer_count >= 1`)**: Nodes discover each other via
//!   PostgreSQL (`public.supacloud_cluster_nodes`, including optional normalized `region`
//!   topology tags) and maintain direct 1-hop Tokio TCP streams authenticated per-frame
//!   with `ring::hmac` (`HMAC-SHA256`) and bounded clock-skew replay protection.

use bytes::{BufMut, Bytes, BytesMut};
use dashmap::DashMap;
use deadpool_postgres::Pool;
use parking_lot::RwLock;
use ring::hmac;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;

use crate::security::system_time_to_ms;

const FRAME_MAGIC: &[u8; 4] = b"SCMS";
const HMAC_TAG_LEN: usize = 32;
/// Hard ceiling per mesh frame (4 MiB) to prevent untrusted socket OOM attacks.
pub const MAX_MESH_FRAME_BYTES: usize = 4 * 1024 * 1024;
/// Default maximum allowed clock skew for replay defense (60 seconds).
pub const DEFAULT_MESH_CLOCK_SKEW_MS: u64 = 60_000;
/// Default per-peer outbound bounded channel capacity.
pub const DEFAULT_PEER_OUTBOX_CAPACITY: usize = 2_048;

pub const ENSURE_CLUSTER_NODES_SQL: &str = "
CREATE TABLE IF NOT EXISTS public.supacloud_cluster_nodes (
    node_id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    mesh_addr TEXT NOT NULL,
    region TEXT,
    generation BIGINT NOT NULL DEFAULT 0,
    updated_at_ms BIGINT NOT NULL
);
ALTER TABLE public.supacloud_cluster_nodes
    ADD COLUMN IF NOT EXISTS region TEXT;
CREATE INDEX IF NOT EXISTS idx_supacloud_cluster_nodes_role_updated
    ON public.supacloud_cluster_nodes (role, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_supacloud_cluster_nodes_region_updated
    ON public.supacloud_cluster_nodes (region, updated_at_ms DESC);
";

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Normalizes a region identifier (e.g. `"AP-Northeast-1 "` -> `Some("ap-northeast-1")`).
/// Rejects empty strings, strings longer than 64 chars, or strings containing characters
/// outside `[a-z0-9._-]`.
pub fn normalize_region_tag(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(lower)
}

/// Resolves the local daemon's region label from `SUPACLOUD_CLUSTER_REGION`,
/// `SUPACLOUD_REGION`, or `FLY_REGION` when set.
pub fn resolve_local_region_from_env() -> Option<String> {
    for key in ["SUPACLOUD_CLUSTER_REGION", "SUPACLOUD_REGION", "FLY_REGION"] {
        if let Ok(val) = std::env::var(key) {
            if let Some(norm) = normalize_region_tag(&val) {
                return Some(norm);
            }
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MeshChannel {
    RealtimeBroadcast,
    RealtimePresence,
    RealtimeCdc,
    RealtimeCrdt,
    RealtimeCdcDemand,
    RealtimeSlotHandoff,
    CausalWriteLsn,
    PgredisInvalidate,
    SnapshotGeneration,
    ArtifactWake,
    TaskWake,
    TaskCancel,
    PgmqWake,
    GatewayReload,
    EdgeReload,
    EdgeSecuritySync,
    AcmeChallenge,
    AiGatewaySync,
    LeaseHandoff,
    JitWake,
    Custom(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeshEnvelope {
    pub origin_node_id: String,
    pub timestamp_ms: u64,
    pub channel: MeshChannel,
    pub tenant_id: Option<String>,
    pub topic: String,
    pub payload: Bytes,
}

#[derive(Debug, Serialize)]
struct WireEnvelopeMeta<'a> {
    origin_node_id: &'a str,
    timestamp_ms: u64,
    channel: &'a MeshChannel,
    #[serde(skip_serializing_if = "Option::is_none")]
    tenant_id: Option<&'a str>,
    topic: &'a str,
}

#[derive(Debug, Deserialize)]
struct OwnedWireEnvelopeMeta {
    origin_node_id: String,
    timestamp_ms: u64,
    channel: MeshChannel,
    #[serde(default)]
    tenant_id: Option<String>,
    topic: String,
}

#[derive(Debug, thiserror::Error)]
pub enum MeshError {
    #[error("mesh frame magic mismatch")]
    InvalidMagic,
    #[error("mesh frame length {0} is out of allowed bounds 4..={MAX_MESH_FRAME_BYTES}")]
    FrameSizeOutOfBounds(usize),
    #[error("mesh frame HMAC-SHA256 verification failed")]
    HmacVerificationFailed,
    #[error("mesh frame timestamp {observed_ms} outside skew window around {now_ms}")]
    ReplaySkewExceeded { observed_ms: u64, now_ms: u64 },
    #[error("mesh metadata decode error: {0}")]
    MalformedMetadata(String),
    #[error("mesh I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("cluster discovery error: {0}")]
    Discovery(String),
}

/// Encodes and signs a [`MeshEnvelope`] into a single contiguous binary frame:
/// `[4B "SCMS"][4B body_len BE][32B HMAC-SHA256][4B meta_len BE][meta_json][raw_payload]`.
pub fn encode_signed_mesh_frame(
    key: &hmac::Key,
    envelope: &MeshEnvelope,
) -> Result<Bytes, MeshError> {
    let meta = WireEnvelopeMeta {
        origin_node_id: &envelope.origin_node_id,
        timestamp_ms: envelope.timestamp_ms,
        channel: &envelope.channel,
        tenant_id: envelope.tenant_id.as_deref(),
        topic: &envelope.topic,
    };
    let meta_bytes =
        serde_json::to_vec(&meta).map_err(|e| MeshError::MalformedMetadata(e.to_string()))?;
    let body_len = 4usize
        .saturating_add(meta_bytes.len())
        .saturating_add(envelope.payload.len());
    if !(4..=MAX_MESH_FRAME_BYTES).contains(&body_len) {
        return Err(MeshError::FrameSizeOutOfBounds(body_len));
    }

    let mut body = BytesMut::with_capacity(body_len);
    body.put_u32(meta_bytes.len() as u32);
    body.extend_from_slice(&meta_bytes);
    body.extend_from_slice(&envelope.payload);

    let tag = hmac::sign(key, &body);
    let mut frame = BytesMut::with_capacity(4 + 4 + HMAC_TAG_LEN + body_len);
    frame.extend_from_slice(FRAME_MAGIC);
    frame.put_u32(body_len as u32);
    frame.extend_from_slice(tag.as_ref());
    frame.extend_from_slice(&body);
    Ok(frame.freeze())
}

/// Verifies HMAC-SHA256 in constant time, enforces the clock-skew replay window,
/// and decodes `body` + `tag` into a [`MeshEnvelope`].
pub fn verify_and_decode_mesh_body(
    key: &hmac::Key,
    tag: &[u8],
    body: Bytes,
    now_ms: u64,
    max_skew_ms: u64,
) -> Result<MeshEnvelope, MeshError> {
    if !(4..=MAX_MESH_FRAME_BYTES).contains(&body.len()) {
        return Err(MeshError::FrameSizeOutOfBounds(body.len()));
    }
    hmac::verify(key, &body, tag).map_err(|_| MeshError::HmacVerificationFailed)?;

    let meta_len = u32::from_be_bytes([body[0], body[1], body[2], body[3]]) as usize;
    if 4usize.saturating_add(meta_len) > body.len() {
        return Err(MeshError::MalformedMetadata(
            "meta_len exceeds frame body".to_owned(),
        ));
    }
    let meta_slice = &body[4..4 + meta_len];
    let parsed: OwnedWireEnvelopeMeta = serde_json::from_slice(meta_slice)
        .map_err(|e| MeshError::MalformedMetadata(e.to_string()))?;

    if max_skew_ms > 0 && now_ms.abs_diff(parsed.timestamp_ms) > max_skew_ms {
        return Err(MeshError::ReplaySkewExceeded {
            observed_ms: parsed.timestamp_ms,
            now_ms,
        });
    }

    let payload = body.slice(4 + meta_len..);
    Ok(MeshEnvelope {
        origin_node_id: parsed.origin_node_id,
        timestamp_ms: parsed.timestamp_ms,
        channel: parsed.channel,
        tenant_id: parsed.tenant_id,
        topic: parsed.topic,
        payload,
    })
}

async fn read_next_signed_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    key: &hmac::Key,
    max_skew_ms: u64,
) -> Result<Option<MeshEnvelope>, MeshError> {
    let mut header = [0u8; 8];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(MeshError::Io(e)),
    }
    if &header[0..4] != FRAME_MAGIC {
        return Err(MeshError::InvalidMagic);
    }
    let body_len = u32::from_be_bytes([header[4], header[5], header[6], header[7]]) as usize;
    if !(4..=MAX_MESH_FRAME_BYTES).contains(&body_len) {
        return Err(MeshError::FrameSizeOutOfBounds(body_len));
    }
    let mut tag = [0u8; HMAC_TAG_LEN];
    reader.read_exact(&mut tag).await?;
    let mut body = vec![0u8; body_len];
    reader.read_exact(&mut body).await?;
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let env = verify_and_decode_mesh_body(key, &tag, Bytes::from(body), now_ms, max_skew_ms)?;
    Ok(Some(env))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClusterNodeRecord {
    pub node_id: String,
    pub role: String,
    pub mesh_addr: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    pub generation: u64,
    pub updated_at_ms: u64,
}

pub trait ClusterDiscoveryStore: Send + Sync {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), MeshError>>;
    fn heartbeat_and_list_peers<'a>(
        &'a self,
        self_record: &'a ClusterNodeRecord,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<Vec<ClusterNodeRecord>, MeshError>>;
}

/// PostgreSQL-backed node discovery (`public.supacloud_cluster_nodes`).
/// Writes heartbeats to `write_pool` (primary) and lists active peers from
/// `read_pool` (read replica when supplied, or primary otherwise).
pub struct PostgresClusterDiscovery {
    write_pool: Pool,
    read_pool: Option<Pool>,
    lease_ttl_ms: u64,
}

impl PostgresClusterDiscovery {
    pub fn new(write_pool: Pool, read_pool: Option<Pool>, lease_ttl_ms: u64) -> Self {
        Self {
            write_pool,
            read_pool,
            lease_ttl_ms: lease_ttl_ms.max(2_000),
        }
    }
}

impl ClusterDiscoveryStore for PostgresClusterDiscovery {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), MeshError>> {
        Box::pin(async move {
            let client = self
                .write_pool
                .get()
                .await
                .map_err(|e| MeshError::Discovery(format!("PG checkout failed: {e}")))?;
            client
                .batch_execute(ENSURE_CLUSTER_NODES_SQL)
                .await
                .map_err(|e| MeshError::Discovery(format!("ensure cluster_nodes failed: {e}")))?;
            Ok(())
        })
    }

    fn heartbeat_and_list_peers<'a>(
        &'a self,
        self_record: &'a ClusterNodeRecord,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<Vec<ClusterNodeRecord>, MeshError>> {
        Box::pin(async move {
            let cutoff_ms = now_ms.saturating_sub(self.lease_ttl_ms) as i64;
            let gen_i64 = i64::try_from(self_record.generation).unwrap_or(i64::MAX);
            let now_i64 = i64::try_from(now_ms).unwrap_or(i64::MAX);
            let normalized_region = self_record.region.as_deref().and_then(normalize_region_tag);

            {
                let writer =
                    self.write_pool.get().await.map_err(|e| {
                        MeshError::Discovery(format!("PG write checkout failed: {e}"))
                    })?;
                writer
                    .execute(
                        "INSERT INTO public.supacloud_cluster_nodes
                            (node_id, role, mesh_addr, region, generation, updated_at_ms)
                         VALUES ($1, $2, $3, $4, $5, $6)
                         ON CONFLICT (node_id) DO UPDATE SET
                            role = EXCLUDED.role,
                            mesh_addr = EXCLUDED.mesh_addr,
                            region = EXCLUDED.region,
                            generation = EXCLUDED.generation,
                            updated_at_ms = EXCLUDED.updated_at_ms",
                        &[
                            &self_record.node_id,
                            &self_record.role,
                            &self_record.mesh_addr,
                            &normalized_region,
                            &gen_i64,
                            &now_i64,
                        ],
                    )
                    .await
                    .map_err(|e| MeshError::Discovery(format!("node heartbeat failed: {e}")))?;
                let _ = writer
                    .execute(
                        "DELETE FROM public.supacloud_cluster_nodes WHERE updated_at_ms < $1",
                        &[&cutoff_ms],
                    )
                    .await;
            }

            let reader_pool = self.read_pool.as_ref().unwrap_or(&self.write_pool);
            let reader = reader_pool
                .get()
                .await
                .map_err(|e| MeshError::Discovery(format!("PG read checkout failed: {e}")))?;
            let rows = reader
                .query(
                    "SELECT node_id, role, mesh_addr, region, generation, updated_at_ms
                     FROM public.supacloud_cluster_nodes
                     WHERE updated_at_ms >= $1 AND node_id <> $2
                     ORDER BY node_id ASC",
                    &[&cutoff_ms, &self_record.node_id],
                )
                .await
                .map_err(|e| MeshError::Discovery(format!("list cluster_nodes failed: {e}")))?;

            let mut peers = Vec::with_capacity(rows.len());
            for row in rows {
                let raw_region: Option<String> = row.get(3);
                let gen_raw: i64 = row.get(4);
                let upd_raw: i64 = row.get(5);
                peers.push(ClusterNodeRecord {
                    node_id: row.get(0),
                    role: row.get(1),
                    mesh_addr: row.get(2),
                    region: raw_region.as_deref().and_then(normalize_region_tag),
                    generation: u64::try_from(gen_raw.max(0)).unwrap_or(0),
                    updated_at_ms: u64::try_from(upd_raw.max(0)).unwrap_or(0),
                });
            }
            Ok(peers)
        })
    }
}

/// Deterministic in-memory [`ClusterDiscoveryStore`] for offline tests and DB-less harnesses.
#[derive(Default)]
pub struct InMemoryClusterDiscovery {
    nodes: DashMap<String, ClusterNodeRecord>,
    lease_ttl_ms: u64,
}

impl InMemoryClusterDiscovery {
    pub fn new(lease_ttl_ms: u64) -> Self {
        Self {
            nodes: DashMap::new(),
            lease_ttl_ms: lease_ttl_ms.max(100),
        }
    }
}

impl ClusterDiscoveryStore for InMemoryClusterDiscovery {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), MeshError>> {
        Box::pin(async { Ok(()) })
    }

    fn heartbeat_and_list_peers<'a>(
        &'a self,
        self_record: &'a ClusterNodeRecord,
        now_ms: u64,
    ) -> BoxFuture<'a, Result<Vec<ClusterNodeRecord>, MeshError>> {
        Box::pin(async move {
            let cutoff = now_ms.saturating_sub(self.lease_ttl_ms);
            let mut updated = self_record.clone();
            updated.region = updated.region.as_deref().and_then(normalize_region_tag);
            updated.updated_at_ms = now_ms;
            self.nodes.insert(self_record.node_id.clone(), updated);
            self.nodes.retain(|_, v| v.updated_at_ms >= cutoff);

            let mut out: Vec<ClusterNodeRecord> = self
                .nodes
                .iter()
                .filter(|entry| entry.key() != &self_record.node_id)
                .map(|entry| entry.value().clone())
                .collect();
            out.sort_by(|a, b| a.node_id.cmp(&b.node_id));
            Ok(out)
        })
    }
}

type InboundListener = Arc<dyn Fn(&MeshEnvelope) + Send + Sync>;
type PeerDisconnectListener = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone)]
struct PeerWriterHandle {
    role: Option<String>,
    mesh_addr: String,
    region: Option<String>,
    tx: mpsc::Sender<Bytes>,
    generation: u64,
}

pub struct PeerMeshNode {
    node_id: String,
    role: String,
    advertise_addr: String,
    region: Option<String>,
    hmac_key: hmac::Key,
    max_clock_skew_ms: u64,
    outbox_capacity: usize,
    peers: DashMap<String, PeerWriterHandle>,
    active_peer_count: AtomicUsize,
    next_conn_gen: AtomicU64,
    local_generation: AtomicU64,
    inbound_tx: broadcast::Sender<Arc<MeshEnvelope>>,
    listeners: RwLock<Vec<InboundListener>>,
    disconnect_listeners: RwLock<Vec<PeerDisconnectListener>>,
    frames_sent: AtomicU64,
    frames_received: AtomicU64,
    frames_dropped: AtomicU64,
    auth_failures: AtomicU64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct PeerMeshStats {
    pub active_peers: usize,
    pub same_region_peers: usize,
    pub single_node_short_circuit: bool,
    pub frames_sent: u64,
    pub frames_received: u64,
    pub frames_dropped: u64,
    pub auth_failures: u64,
}

impl PeerMeshNode {
    pub fn new(
        node_id: impl Into<String>,
        role: impl Into<String>,
        advertise_addr: impl Into<String>,
        shared_secret: &[u8],
    ) -> Arc<Self> {
        Self::new_with_region(node_id, role, advertise_addr, None, shared_secret)
    }

    pub fn new_with_region(
        node_id: impl Into<String>,
        role: impl Into<String>,
        advertise_addr: impl Into<String>,
        region: Option<&str>,
        shared_secret: &[u8],
    ) -> Arc<Self> {
        let (inbound_tx, _) = broadcast::channel(4_096);
        Arc::new(Self {
            node_id: node_id.into(),
            role: role.into(),
            advertise_addr: advertise_addr.into(),
            region: region.and_then(normalize_region_tag),
            hmac_key: hmac::Key::new(hmac::HMAC_SHA256, shared_secret),
            max_clock_skew_ms: DEFAULT_MESH_CLOCK_SKEW_MS,
            outbox_capacity: DEFAULT_PEER_OUTBOX_CAPACITY,
            peers: DashMap::new(),
            active_peer_count: AtomicUsize::new(0),
            next_conn_gen: AtomicU64::new(1),
            local_generation: AtomicU64::new(0),
            inbound_tx,
            listeners: RwLock::new(Vec::new()),
            disconnect_listeners: RwLock::new(Vec::new()),
            frames_sent: AtomicU64::new(0),
            frames_received: AtomicU64::new(0),
            frames_dropped: AtomicU64::new(0),
            auth_failures: AtomicU64::new(0),
        })
    }

    /// Bootstraps an optional [`PeerMeshNode`] from environment variables when
    /// `SUPACLOUD_CLUSTER_MESH_ADDR` (or `CLUSTER_MESH_BIND_ADDR`) is set.
    /// Returns `None` in pure single-process deployments with no mesh configured.
    pub fn from_env_optional(default_role: &str) -> Option<(Arc<Self>, String)> {
        let bind_addr = std::env::var("SUPACLOUD_CLUSTER_MESH_ADDR")
            .or_else(|_| std::env::var("CLUSTER_MESH_BIND_ADDR"))
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())?;
        let advertise_addr = std::env::var("SUPACLOUD_CLUSTER_ADVERTISE_ADDR")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| bind_addr.clone());
        let node_id = std::env::var("SUPACLOUD_NODE_ID")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("{default_role}-{advertise_addr}"));
        let region = resolve_local_region_from_env();
        let secret = crate::security::resolve_required_or_ephemeral_secret(
            "SUPACLOUD_CLUSTER_MESH_SECRET",
            &["SUPACLOUD_INTERNAL_TOKEN", "MASTER_TOKEN"],
        );
        Some((
            Self::new_with_region(
                node_id,
                default_role,
                advertise_addr,
                region.as_deref(),
                &secret,
            ),
            bind_addr,
        ))
    }

    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    pub fn role(&self) -> &str {
        &self.role
    }

    pub fn advertise_addr(&self) -> &str {
        &self.advertise_addr
    }

    pub fn region(&self) -> Option<&str> {
        self.region.as_deref()
    }

    pub fn peer_count(&self) -> usize {
        self.active_peer_count.load(Ordering::Acquire)
    }

    /// Counts connected peers sharing this node's normalized `region` tag.
    pub fn same_region_peer_count(&self) -> usize {
        let Some(local_reg) = self.region.as_deref() else {
            return 0;
        };
        if self.peer_count() == 0 {
            return 0;
        }
        self.peers
            .iter()
            .filter(|entry| {
                !entry.value().tx.is_closed() && entry.value().region.as_deref() == Some(local_reg)
            })
            .count()
    }

    /// Summarizes active connected peers grouped by region label (`None` -> `"unlabelled"`).
    pub fn peer_regions(&self) -> BTreeMap<String, usize> {
        let mut counts = BTreeMap::new();
        for entry in self.peers.iter() {
            if entry.value().tx.is_closed() {
                continue;
            }
            let key = entry
                .value()
                .region
                .clone()
                .unwrap_or_else(|| "unlabelled".to_owned());
            *counts.entry(key).or_insert(0) += 1;
        }
        counts
    }

    /// Returns the sorted list of normalized region tags that currently have at least one
    /// live daemon matching `target_role` (including this node itself when `self.role == target_role`).
    pub fn active_regions_for_role(&self, target_role: &str) -> Vec<String> {
        let mut set = std::collections::BTreeSet::new();
        if self.role == target_role {
            if let Some(ref reg) = self.region {
                set.insert(reg.clone());
            }
        }
        for entry in self.peers.iter() {
            let h = entry.value();
            if h.tx.is_closed() {
                continue;
            }
            if h.role.as_deref() == Some(target_role) {
                if let Some(ref reg) = h.region {
                    set.insert(reg.clone());
                }
            }
        }
        set.into_iter().collect()
    }

    /// Returns active connected peers matching `target_role`, ordered same-region-first
    /// (matching `self.region` when set) followed by cross-region / unlabelled peers.
    pub fn connected_peers_for_role(&self, target_role: &str) -> Vec<ClusterNodeRecord> {
        if self.peer_count() == 0 {
            return Vec::new();
        }
        let local_reg = self.region.as_deref();
        let mut same_region = Vec::new();
        let mut cross_region = Vec::new();
        for entry in self.peers.iter() {
            let h = entry.value();
            if h.tx.is_closed() || h.role.as_deref() != Some(target_role) {
                continue;
            }
            let rec = ClusterNodeRecord {
                node_id: entry.key().clone(),
                role: target_role.to_owned(),
                mesh_addr: h.mesh_addr.clone(),
                region: h.region.clone(),
                generation: h.generation,
                updated_at_ms: 0,
            };
            if local_reg.is_some() && h.region.as_deref() == local_reg {
                same_region.push(rec);
            } else {
                cross_region.push(rec);
            }
        }
        same_region.sort_by(|a, b| a.node_id.cmp(&b.node_id));
        cross_region.sort_by(|a, b| (&a.region, &a.node_id).cmp(&(&b.region, &b.node_id)));
        same_region.extend(cross_region);
        same_region
    }

    /// Returns `true` if either this node or at least one connected peer has `role == target_role`
    /// in `target_region`.
    pub fn has_role_in_region(&self, target_role: &str, target_region: &str) -> bool {
        let Some(norm) = normalize_region_tag(target_region) else {
            return false;
        };
        if self.role == target_role && self.region.as_deref() == Some(norm.as_str()) {
            return true;
        }
        if self.peer_count() == 0 {
            return false;
        }
        self.peers.iter().any(|entry| {
            let h = entry.value();
            !h.tx.is_closed()
                && h.role.as_deref() == Some(target_role)
                && h.region.as_deref() == Some(norm.as_str())
        })
    }

    /// Returns `true` when zero remote peers are attached, allowing callers to
    /// remain 100% single-node local with zero serialization cost.
    pub fn is_single_node(&self) -> bool {
        self.peer_count() == 0
    }

    pub fn set_local_generation(&self, generation: u64) {
        self.local_generation.store(generation, Ordering::Release);
    }

    pub fn stats(&self) -> PeerMeshStats {
        let active_peers = self.peer_count();
        PeerMeshStats {
            active_peers,
            same_region_peers: self.same_region_peer_count(),
            single_node_short_circuit: active_peers == 0,
            frames_sent: self.frames_sent.load(Ordering::Relaxed),
            frames_received: self.frames_received.load(Ordering::Relaxed),
            frames_dropped: self.frames_dropped.load(Ordering::Relaxed),
            auth_failures: self.auth_failures.load(Ordering::Relaxed),
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Arc<MeshEnvelope>> {
        self.inbound_tx.subscribe()
    }

    pub fn on_receive<F>(&self, callback: F)
    where
        F: Fn(&MeshEnvelope) + Send + Sync + 'static,
    {
        self.listeners.write().push(Arc::new(callback));
    }

    pub fn on_peer_disconnected<F>(&self, callback: F)
    where
        F: Fn(&str) + Send + Sync + 'static,
    {
        self.disconnect_listeners.write().push(Arc::new(callback));
    }

    fn encode_outbound_frame(
        &self,
        channel: MeshChannel,
        tenant_id: Option<&str>,
        topic: &str,
        payload: Bytes,
    ) -> Option<Bytes> {
        let envelope = MeshEnvelope {
            origin_node_id: self.node_id.clone(),
            timestamp_ms: system_time_to_ms(std::time::SystemTime::now()),
            channel,
            tenant_id: tenant_id.map(ToOwned::to_owned),
            topic: topic.to_owned(),
            payload,
        };
        match encode_signed_mesh_frame(&self.hmac_key, &envelope) {
            Ok(frame) => Some(frame),
            Err(_) => {
                self.frames_dropped.fetch_add(1, Ordering::Relaxed);
                None
            }
        }
    }

    fn deliver_frame_filtered<F>(&self, frame: &Bytes, mut predicate: F) -> usize
    where
        F: FnMut(&str, &PeerWriterHandle) -> bool,
    {
        let mut delivered = 0usize;
        let mut closed_peers = Vec::new();
        for entry in self.peers.iter() {
            if !predicate(entry.key().as_str(), entry.value()) {
                continue;
            }
            match entry.value().tx.try_send(frame.clone()) {
                Ok(()) => {
                    delivered += 1;
                    self.frames_sent.fetch_add(1, Ordering::Relaxed);
                }
                Err(mpsc::error::TrySendError::Full(_)) => {
                    self.frames_dropped.fetch_add(1, Ordering::Relaxed);
                }
                Err(mpsc::error::TrySendError::Closed(_)) => {
                    closed_peers.push((entry.key().clone(), entry.value().generation));
                }
            }
        }
        for (peer_id, gen) in closed_peers {
            self.remove_peer_if_generation(&peer_id, gen);
        }
        delivered
    }

    /// Zero-overhead single-node fast-path: returns `0` immediately via one atomic
    /// load when `peer_count == 0`. When peers exist, signs the frame once and
    /// enqueues it non-blockingly to every active peer outbox.
    pub fn broadcast(
        &self,
        channel: MeshChannel,
        tenant_id: Option<&str>,
        topic: &str,
        payload: impl Into<Bytes>,
    ) -> usize {
        if self.active_peer_count.load(Ordering::Acquire) == 0 {
            return 0;
        }
        let Some(frame) = self.encode_outbound_frame(channel, tenant_id, topic, payload.into())
        else {
            return 0;
        };
        self.deliver_frame_filtered(&frame, |_, _| true)
    }

    /// Delivers an authenticated mesh frame strictly to active peers tagged with `target_region`.
    pub fn broadcast_in_region(
        &self,
        target_region: &str,
        channel: MeshChannel,
        tenant_id: Option<&str>,
        topic: &str,
        payload: impl Into<Bytes>,
    ) -> usize {
        if self.active_peer_count.load(Ordering::Acquire) == 0 {
            return 0;
        }
        let Some(norm_target) = normalize_region_tag(target_region) else {
            return 0;
        };
        let has_matching = self.peers.iter().any(|e| {
            !e.value().tx.is_closed() && e.value().region.as_deref() == Some(&norm_target)
        });
        if !has_matching {
            return 0;
        }
        let Some(frame) = self.encode_outbound_frame(channel, tenant_id, topic, payload.into())
        else {
            return 0;
        };
        self.deliver_frame_filtered(&frame, |_, handle| {
            handle.region.as_deref() == Some(norm_target.as_str())
        })
    }

    /// Topology-affinity broadcast: delivers to peers in `preferred_region` (or this node's
    /// own `region` when `preferred_region` is `None`) first; if zero peers in that region
    /// accept the frame, seamlessly falls back to all remaining peers in the same call.
    pub fn broadcast_prefer_region(
        &self,
        preferred_region: Option<&str>,
        channel: MeshChannel,
        tenant_id: Option<&str>,
        topic: &str,
        payload: impl Into<Bytes>,
    ) -> usize {
        if self.active_peer_count.load(Ordering::Acquire) == 0 {
            return 0;
        }
        let target_reg = preferred_region
            .and_then(normalize_region_tag)
            .or_else(|| self.region.clone());
        let Some(frame) = self.encode_outbound_frame(channel, tenant_id, topic, payload.into())
        else {
            return 0;
        };

        if let Some(ref reg) = target_reg {
            let local_delivered = self.deliver_frame_filtered(&frame, |_, handle| {
                handle.region.as_deref() == Some(reg.as_str())
            });
            if local_delivered > 0 {
                return local_delivered;
            }
            return self.deliver_frame_filtered(&frame, |_, handle| {
                handle.region.as_deref() != Some(reg.as_str())
            });
        }
        self.deliver_frame_filtered(&frame, |_, _| true)
    }

    /// Role-scoped topology-affinity broadcast: delivers to peers whose `role` matches `target_role`
    /// (or is unknown `None`) in `preferred_region` first, seamlessly falling back to matching-role
    /// peers in other regions when zero same-region role peers exist.
    pub fn broadcast_to_role_prefer_region(
        &self,
        target_role: &str,
        preferred_region: Option<&str>,
        channel: MeshChannel,
        tenant_id: Option<&str>,
        topic: &str,
        payload: impl Into<Bytes>,
    ) -> usize {
        if self.active_peer_count.load(Ordering::Acquire) == 0 {
            return 0;
        }
        let target_reg = preferred_region
            .and_then(normalize_region_tag)
            .or_else(|| self.region.clone());
        let Some(frame) = self.encode_outbound_frame(channel, tenant_id, topic, payload.into())
        else {
            return 0;
        };
        let role_matches =
            |h: &PeerWriterHandle| -> bool { h.role.as_deref().is_none_or(|r| r == target_role) };
        if let Some(ref reg) = target_reg {
            let local_delivered = self.deliver_frame_filtered(&frame, |_, handle| {
                role_matches(handle) && handle.region.as_deref() == Some(reg.as_str())
            });
            if local_delivered > 0 {
                return local_delivered;
            }
            return self.deliver_frame_filtered(&frame, |_, handle| {
                role_matches(handle) && handle.region.as_deref() != Some(reg.as_str())
            });
        }
        self.deliver_frame_filtered(&frame, |_, handle| role_matches(handle))
    }

    fn remove_peer_if_generation(&self, peer_id: &str, expected_gen: u64) {
        if self
            .peers
            .remove_if(peer_id, |_, handle| handle.generation == expected_gen)
            .is_some()
        {
            self.active_peer_count
                .store(self.peers.len(), Ordering::Release);
            let hooks = self.disconnect_listeners.read().clone();
            for hook in hooks {
                hook(peer_id);
            }
        }
    }

    pub fn evict_peer(&self, peer_id: &str) -> bool {
        if self.peers.remove(peer_id).is_some() {
            self.active_peer_count
                .store(self.peers.len(), Ordering::Release);
            let hooks = self.disconnect_listeners.read().clone();
            for hook in hooks {
                hook(peer_id);
            }
            true
        } else {
            false
        }
    }

    /// Attaches an outbound `AsyncWrite` stream to `peer_id` (`mesh_addr`) without region metadata.
    pub fn attach_outbound_writer<W>(
        self: &Arc<Self>,
        peer_id: impl Into<String>,
        mesh_addr: impl Into<String>,
        writer: W,
    ) where
        W: AsyncWrite + Unpin + Send + 'static,
    {
        self.attach_outbound_writer_with_topology(peer_id, None, mesh_addr, None, writer);
    }

    /// Attaches an outbound `AsyncWrite` stream to `peer_id` (`mesh_addr`) with optional `region`.
    pub fn attach_outbound_writer_with_region<W>(
        self: &Arc<Self>,
        peer_id: impl Into<String>,
        mesh_addr: impl Into<String>,
        region: Option<&str>,
        writer: W,
    ) where
        W: AsyncWrite + Unpin + Send + 'static,
    {
        self.attach_outbound_writer_with_topology(peer_id, None, mesh_addr, region, writer);
    }

    /// Attaches an outbound `AsyncWrite` stream to `peer_id` with full `role` and `region` topology metadata.
    pub fn attach_outbound_writer_with_topology<W>(
        self: &Arc<Self>,
        peer_id: impl Into<String>,
        role: Option<&str>,
        mesh_addr: impl Into<String>,
        region: Option<&str>,
        mut writer: W,
    ) where
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let peer_id = peer_id.into();
        if peer_id == self.node_id {
            return;
        }
        let mesh_addr = mesh_addr.into();
        let norm_role = role
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let norm_region = region.and_then(normalize_region_tag);
        let (tx, mut rx) = mpsc::channel::<Bytes>(self.outbox_capacity);
        let gen = self.next_conn_gen.fetch_add(1, Ordering::Relaxed);
        self.peers.insert(
            peer_id.clone(),
            PeerWriterHandle {
                role: norm_role,
                mesh_addr,
                region: norm_region,
                tx,
                generation: gen,
            },
        );
        self.active_peer_count
            .store(self.peers.len(), Ordering::Release);

        let node = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if writer.write_all(&frame).await.is_err() {
                    break;
                }
            }
            let _ = writer.shutdown().await;
            node.remove_peer_if_generation(&peer_id, gen);
        });
    }

    /// Spawns a framed, HMAC-verified inbound stream reader.
    pub fn spawn_inbound_reader<R>(self: &Arc<Self>, mut reader: R)
    where
        R: AsyncRead + Unpin + Send + 'static,
    {
        let node = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                match read_next_signed_frame(&mut reader, &node.hmac_key, node.max_clock_skew_ms)
                    .await
                {
                    Ok(Some(envelope)) => {
                        if envelope.origin_node_id == node.node_id {
                            continue;
                        }
                        node.frames_received.fetch_add(1, Ordering::Relaxed);
                        let callbacks = node.listeners.read().clone();
                        for cb in callbacks {
                            cb(&envelope);
                        }
                        let _ = node.inbound_tx.send(Arc::new(envelope));
                    }
                    Ok(None) => break,
                    Err(
                        MeshError::HmacVerificationFailed
                        | MeshError::InvalidMagic
                        | MeshError::ReplaySkewExceeded { .. },
                    ) => {
                        node.auth_failures.fetch_add(1, Ordering::Relaxed);
                        break;
                    }
                    Err(_) => break,
                }
            }
        });
    }

    /// Connects two [`PeerMeshNode`]s in-process using `tokio::io::duplex` streams,
    /// propagating each peer's `role` and `region` labels and exercising the exact production
    /// binary framing & HMAC-SHA256 wire protocol without opening OS TCP ports.
    pub fn connect_duplex_pair(node_a: &Arc<Self>, node_b: &Arc<Self>) {
        let (ab_write, ab_read) = tokio::io::duplex(256 * 1024);
        let (ba_write, ba_read) = tokio::io::duplex(256 * 1024);
        node_a.attach_outbound_writer_with_topology(
            node_b.node_id().to_owned(),
            Some(node_b.role()),
            node_b.advertise_addr().to_owned(),
            node_b.region(),
            ab_write,
        );
        node_b.spawn_inbound_reader(ab_read);
        node_b.attach_outbound_writer_with_topology(
            node_a.node_id().to_owned(),
            Some(node_a.role()),
            node_a.advertise_addr().to_owned(),
            node_a.region(),
            ba_write,
        );
        node_a.spawn_inbound_reader(ba_read);
    }

    /// Accepts inbound peer TCP streams until `cancel` is triggered.
    pub async fn serve_tcp_listener(
        self: Arc<Self>,
        listener: TcpListener,
        cancel: CancellationToken,
    ) {
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                accepted = listener.accept() => {
                    if let Ok((stream, _peer_addr)) = accepted {
                        let _ = stream.set_nodelay(true);
                        self.spawn_inbound_reader(stream);
                    }
                }
            }
        }
    }

    /// Reconciles active outbound TCP streams with the latest PG-discovered peers:
    /// evicts peers absent from discovery, refreshes changed `role`/`region` tags in-place,
    /// and dials newly discovered or changed endpoints.
    pub async fn reconcile_discovered_peers(self: &Arc<Self>, discovered: &[ClusterNodeRecord]) {
        let live_ids: HashSet<&str> = discovered.iter().map(|r| r.node_id.as_str()).collect();
        let stale: Vec<String> = self
            .peers
            .iter()
            .filter_map(|entry| {
                (!live_ids.contains(entry.key().as_str())).then(|| entry.key().clone())
            })
            .collect();
        for peer_id in stale {
            self.evict_peer(&peer_id);
        }

        for peer in discovered {
            if peer.node_id == self.node_id || peer.mesh_addr.is_empty() {
                continue;
            }
            let norm_role = Some(peer.role.trim())
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let norm_region = peer.region.as_deref().and_then(normalize_region_tag);
            if let Some(mut existing) = self.peers.get_mut(&peer.node_id) {
                if existing.mesh_addr == peer.mesh_addr && !existing.tx.is_closed() {
                    if existing.role != norm_role {
                        existing.role = norm_role;
                    }
                    if existing.region != norm_region {
                        existing.region = norm_region;
                    }
                    continue;
                }
            }
            if let Ok(Ok(stream)) =
                tokio::time::timeout(Duration::from_secs(2), TcpStream::connect(&peer.mesh_addr))
                    .await
            {
                let _ = stream.set_nodelay(true);
                self.attach_outbound_writer_with_topology(
                    peer.node_id.clone(),
                    norm_role.as_deref(),
                    peer.mesh_addr.clone(),
                    norm_region.as_deref(),
                    stream,
                );
            }
        }
    }

    /// Spawns a periodic PG discovery heartbeat loop that keeps `supacloud_cluster_nodes`
    /// fresh and reconciles active TCP peer connections automatically.
    pub fn spawn_discovery_loop(
        self: &Arc<Self>,
        discovery: Arc<dyn ClusterDiscoveryStore>,
        interval: Duration,
        cancel: CancellationToken,
    ) {
        let node = Arc::clone(self);
        let tick_every = interval.max(Duration::from_millis(500));
        tokio::spawn(async move {
            let _ = discovery.ensure_schema().await;
            let mut ticker = tokio::time::interval(tick_every);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = ticker.tick() => {
                        let now_ms = system_time_to_ms(std::time::SystemTime::now());
                        let self_rec = ClusterNodeRecord {
                            node_id: node.node_id.clone(),
                            role: node.role.clone(),
                            mesh_addr: node.advertise_addr.clone(),
                            region: node.region.clone(),
                            generation: node.local_generation.load(Ordering::Acquire),
                            updated_at_ms: now_ms,
                        };
                        if let Ok(peers) = discovery.heartbeat_and_list_peers(&self_rec, now_ms).await {
                            node.reconcile_discovered_peers(&peers).await;
                        }
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn single_node_short_circuits_with_zero_work_and_duplex_mesh_relays_authenticated_frames()
    {
        let secret = b"cluster-mesh-hmac-secret-key-32b!";
        let node1 = PeerMeshNode::new("node-1", "realtime", "10.0.0.1:9440", secret);

        // 1. Single-node mode: zero peers -> immediate O(1) short-circuit
        assert!(node1.is_single_node());
        assert_eq!(
            node1.broadcast(
                MeshChannel::RealtimeBroadcast,
                Some("proj_a"),
                "room:lobby",
                Bytes::from_static(b"{\"hello\":1}"),
            ),
            0
        );
        assert_eq!(node1.stats().frames_sent, 0);

        // 2. Connect node-2 and node-3 into a 3-node full mesh over duplex streams
        let node2 = PeerMeshNode::new("node-2", "realtime", "10.0.0.2:9440", secret);
        let node3 = PeerMeshNode::new("node-3", "realtime", "10.0.0.3:9440", secret);
        PeerMeshNode::connect_duplex_pair(&node1, &node2);
        PeerMeshNode::connect_duplex_pair(&node1, &node3);
        PeerMeshNode::connect_duplex_pair(&node2, &node3);
        assert!(!node1.is_single_node());
        assert_eq!(node1.peer_count(), 2);

        let mut rx2 = node2.subscribe();
        let mut rx3 = node3.subscribe();

        let raw_binary = Bytes::from_static(&[0x00, 0xff, 0x42, 0x99, 0x10]);
        let sent = node1.broadcast(
            MeshChannel::RealtimeBroadcast,
            Some("proj_a"),
            "room:binary",
            raw_binary.clone(),
        );
        assert_eq!(sent, 2);

        let msg2 = tokio::time::timeout(Duration::from_secs(1), rx2.recv())
            .await
            .expect("node2 timeout")
            .expect("node2 recv");
        let msg3 = tokio::time::timeout(Duration::from_secs(1), rx3.recv())
            .await
            .expect("node3 timeout")
            .expect("node3 recv");
        assert_eq!(msg2.origin_node_id, "node-1");
        assert_eq!(msg2.tenant_id.as_deref(), Some("proj_a"));
        assert_eq!(msg2.topic, "room:binary");
        assert_eq!(msg2.payload, raw_binary);
        assert_eq!(msg3.payload, raw_binary);

        // 3. Forged / wrong-secret frame is rejected fail-closed and increments auth_failures
        let attacker = PeerMeshNode::new("rogue", "realtime", "10.0.0.9:9440", b"wrong-secret");
        let (rogue_w, rogue_r) = tokio::io::duplex(16 * 1024);
        attacker.attach_outbound_writer("node-2", "10.0.0.2:9440", rogue_w);
        node2.spawn_inbound_reader(rogue_r);
        attacker.broadcast(
            MeshChannel::GatewayReload,
            None,
            "reload",
            Bytes::from_static(b"forged"),
        );
        for _ in 0..30 {
            if node2.stats().auth_failures > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(node2.stats().auth_failures, 1);

        // 4. Discovery store expires stale peers and triggers disconnect hooks
        let disconnected = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
        let disc_capture = Arc::clone(&disconnected);
        node1.on_peer_disconnected(move |peer| disc_capture.lock().push(peer.to_owned()));

        let discovery = InMemoryClusterDiscovery::new(5_000);
        let peers_t0 = discovery
            .heartbeat_and_list_peers(
                &ClusterNodeRecord {
                    node_id: "node-2".into(),
                    role: "realtime".into(),
                    mesh_addr: "10.0.0.2:9440".into(),
                    region: None,
                    generation: 1,
                    updated_at_ms: 1_000,
                },
                1_000,
            )
            .await
            .unwrap();
        assert!(peers_t0.is_empty());

        // At t = 10_000 (> 1_000 + 5_000), node-2 expires when node-1 heartbeats
        let peers_t10 = discovery
            .heartbeat_and_list_peers(
                &ClusterNodeRecord {
                    node_id: "node-1".into(),
                    role: "realtime".into(),
                    mesh_addr: "10.0.0.1:9440".into(),
                    region: None,
                    generation: 2,
                    updated_at_ms: 10_000,
                },
                10_000,
            )
            .await
            .unwrap();
        assert!(peers_t10.is_empty());
        node1.reconcile_discovered_peers(&peers_t10).await;
        assert!(node1.is_single_node());
        assert_eq!(disconnected.lock().len(), 2);
    }

    #[tokio::test]
    async fn region_tagged_mesh_prefers_same_region_peers_and_falls_back_cross_region() {
        assert_eq!(
            normalize_region_tag(" AP-Northeast-1 "),
            Some("ap-northeast-1".to_owned())
        );
        assert_eq!(normalize_region_tag(""), None);
        assert_eq!(normalize_region_tag("bad/region"), None);

        let secret = b"region-aware-mesh-hmac-key-32b!!";
        let tokyo_a = PeerMeshNode::new_with_region(
            "rt-tokyo-a",
            "realtime-gateway",
            "10.1.0.1:9442",
            Some("AP-Northeast-1"),
            secret,
        );
        let tokyo_b = PeerMeshNode::new_with_region(
            "rt-tokyo-b",
            "realtime-gateway",
            "10.1.0.2:9442",
            Some("ap-northeast-1"),
            secret,
        );
        let frankfurt = PeerMeshNode::new_with_region(
            "rt-fra-a",
            "realtime-gateway",
            "10.2.0.1:9442",
            Some("eu-central-1"),
            secret,
        );

        PeerMeshNode::connect_duplex_pair(&tokyo_a, &tokyo_b);
        PeerMeshNode::connect_duplex_pair(&tokyo_a, &frankfurt);
        PeerMeshNode::connect_duplex_pair(&tokyo_b, &frankfurt);

        assert_eq!(tokyo_a.region(), Some("ap-northeast-1"));
        assert_eq!(tokyo_a.same_region_peer_count(), 1);
        let regions = tokyo_a.peer_regions();
        assert_eq!(regions.get("ap-northeast-1"), Some(&1));
        assert_eq!(regions.get("eu-central-1"), Some(&1));

        let mut rx_tokyo_b = tokyo_b.subscribe();
        let mut rx_fra = frankfurt.subscribe();

        // 1. Same-region-first slot handoff from tokyo_a wakes ONLY tokyo_b (zero cross-continent wake storm)
        let delivered_local = tokyo_a.broadcast_prefer_region(
            None,
            MeshChannel::RealtimeSlotHandoff,
            Some("proj_geo"),
            "slot:handoff",
            Bytes::from_static(b"drain-local"),
        );
        assert_eq!(delivered_local, 1);

        let local_msg = tokio::time::timeout(Duration::from_secs(1), rx_tokyo_b.recv())
            .await
            .expect("tokyo_b timeout")
            .expect("tokyo_b msg");
        assert_eq!(local_msg.payload, Bytes::from_static(b"drain-local"));
        assert!(
            tokio::time::timeout(Duration::from_millis(40), rx_fra.recv())
                .await
                .is_err(),
            "cross-region peer must not receive regional handoff while a same-region peer is healthy"
        );

        // 2. Evict tokyo_b -> tokyo_a automatically falls back to eu-central-1!
        assert!(tokyo_a.evict_peer("rt-tokyo-b"));
        assert_eq!(tokyo_a.same_region_peer_count(), 0);
        let delivered_fallback = tokyo_a.broadcast_prefer_region(
            None,
            MeshChannel::RealtimeSlotHandoff,
            Some("proj_geo"),
            "slot:handoff",
            Bytes::from_static(b"drain-fallback"),
        );
        assert_eq!(delivered_fallback, 1);
        let fra_msg = tokio::time::timeout(Duration::from_secs(1), rx_fra.recv())
            .await
            .expect("frankfurt timeout")
            .expect("frankfurt msg");
        assert_eq!(fra_msg.payload, Bytes::from_static(b"drain-fallback"));
    }

    #[tokio::test]
    async fn role_scoped_regional_task_wake_skips_non_worker_peers_and_tracks_active_worker_regions(
    ) {
        let secret = b"wave15-role-region-hmac-key-32b!";
        let gw_sg = PeerMeshNode::new_with_region(
            "gw-sg-1",
            "data-gateway",
            "10.10.0.1:9441",
            Some("ap-southeast-1"),
            secret,
        );
        let rt_sg = PeerMeshNode::new_with_region(
            "rt-sg-1",
            "realtime-gateway",
            "10.10.0.2:9442",
            Some("ap-southeast-1"),
            secret,
        );
        let wk_sg = PeerMeshNode::new_with_region(
            "wk-sg-1",
            "worker-supervisor",
            "10.10.0.3:9443",
            Some("ap-southeast-1"),
            secret,
        );
        let wk_eu = PeerMeshNode::new_with_region(
            "wk-eu-1",
            "worker-supervisor",
            "10.20.0.3:9443",
            Some("eu-central-1"),
            secret,
        );

        PeerMeshNode::connect_duplex_pair(&gw_sg, &rt_sg);
        PeerMeshNode::connect_duplex_pair(&gw_sg, &wk_sg);
        PeerMeshNode::connect_duplex_pair(&gw_sg, &wk_eu);

        assert_eq!(
            gw_sg.active_regions_for_role("worker-supervisor"),
            vec!["ap-southeast-1".to_owned(), "eu-central-1".to_owned()]
        );
        assert!(gw_sg.has_role_in_region("worker-supervisor", "ap-southeast-1"));
        assert!(!gw_sg.has_role_in_region("worker-supervisor", "us-east-1"));

        let mut rx_rt_sg = rt_sg.subscribe();
        let mut rx_wk_sg = wk_sg.subscribe();
        let mut rx_wk_eu = wk_eu.subscribe();

        // Wake strictly same-region worker-supervisor (skips rt_sg and wk_eu)
        let delivered = gw_sg.broadcast_to_role_prefer_region(
            "worker-supervisor",
            Some("ap-southeast-1"),
            MeshChannel::TaskWake,
            Some("proj_sg"),
            "task:1",
            Bytes::from_static(b"{\"task_id\":\"1\"}"),
        );
        assert_eq!(delivered, 1);
        let wk_msg = tokio::time::timeout(Duration::from_secs(1), rx_wk_sg.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(wk_msg.channel, MeshChannel::TaskWake);
        assert!(
            tokio::time::timeout(Duration::from_millis(30), rx_rt_sg.recv())
                .await
                .is_err()
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(30), rx_wk_eu.recv())
                .await
                .is_err()
        );

        // Evict wk_sg: even though rt_sg is still in ap-southeast-1, worker-supervisor coverage
        // in ap-southeast-1 drops to false and TaskWake falls back directly to wk_eu!
        assert!(gw_sg.evict_peer("wk-sg-1"));
        assert!(!gw_sg.has_role_in_region("worker-supervisor", "ap-southeast-1"));
        assert_eq!(
            gw_sg.active_regions_for_role("worker-supervisor"),
            vec!["eu-central-1".to_owned()]
        );
        let fallback = gw_sg.broadcast_to_role_prefer_region(
            "worker-supervisor",
            Some("ap-southeast-1"),
            MeshChannel::TaskWake,
            Some("proj_sg"),
            "task:2",
            Bytes::from_static(b"{\"task_id\":\"2\"}"),
        );
        assert_eq!(fallback, 1);
        let eu_msg = tokio::time::timeout(Duration::from_secs(1), rx_wk_eu.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(eu_msg.topic, "task:2");
    }
}
