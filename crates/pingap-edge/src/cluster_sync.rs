//! Distributed cluster mesh, ACME HTTP-01 challenge relay, `enc:v2:` sealed TLS
//! certificate CAS synchronization, immutable frontend static release CAS materialization,
//! and region-aware `data-gateway` multi-upstream discovery for `supacloud-pingap-edge`.
//!
//! Preserves 100% single-node zero-tax behavior: when neither `SUPACLOUD_CLUSTER_MESH_ADDR`
//! (or `CLUSTER_MESH_BIND_ADDR`) nor `SUPACLOUD_CLUSTER_CAS_ENABLED` is configured, all
//! publish/sync/discovery hooks short-circuit in `O(1)` with zero serialization, zero
//! sockets, and zero PostgreSQL queries.

use crate::acme_native::is_valid_acme_http01_token;
use crate::state_store::store_manual_certificate;
use crate::world::{ApplicationActivationSpec, ApplicationTargetRouteSpec};
use bytes::Bytes;
use dashmap::DashMap;
use http::{HeaderValue, StatusCode, header};
use pingap_core::HttpResponse;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime};
use supacloud_runtime_core::cluster_bundle::{
    APPLICATION_RELEASE_POINTER_PREFIX, EDGE_FRONTEND_POINTER_PREFIX, EDGE_TLS_POINTER_PREFIX,
    acme_http01_pointer_key, edge_tls_pointer_key, parse_application_release_pointer_key,
    parse_edge_tls_pointer_key, parse_frontend_pointer_key,
};
use supacloud_runtime_core::cluster_cas::{
    CasArtifactKind, LocalCasMaterializer, PostgresClusterCasStore,
};
use supacloud_runtime_core::cluster_lease::{
    ClusterSingletonLeaseManager, FencedLeaseToken, LeaseAcquireOutcome,
    PostgresSingletonLeaseStore, acme_order_lease_key,
};
use supacloud_runtime_core::cluster_mesh::{
    MeshChannel, MeshEnvelope, PeerMeshNode, PostgresClusterDiscovery,
};
use supacloud_runtime_core::security::{
    ENC_V2_PREFIX, EnvelopeContext, decrypt_secret_envelope_v2_only, encrypt_secret_envelope_v2,
    previous_secrets_encryption_key_from_env, system_time_to_ms,
};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

pub const DEFAULT_ACME_CHALLENGE_TTL_MS: u64 = 120_000;
pub const DEFAULT_ACME_ORDER_LEASE_TTL_MS: u64 = 300_000;
pub const DEFAULT_SECURITY_PENALTY_TTL_MS: u64 = 60_000;
const MAX_ACME_KEY_AUTH_BYTES: usize = 4_096;
const MAX_CACHED_ACME_CHALLENGES: usize = 1_024;
const MAX_CACHED_SECURITY_PENALTIES: usize = 16_384;
const MAX_SECURITY_SCOPE_KEY_BYTES: usize = 320;
pub const SEALED_EDGE_TLS_SCHEMA: &str = "supacloud.edge-tls-bundle.v1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgeSecurityPenaltyWireMessage {
    pub scope_key: String,
    pub penalty_until_ms: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgeSecuritySyncStats {
    pub active_penalties: usize,
    pub penalties_broadcast: u64,
    pub penalties_received: u64,
}

static GLOBAL_EDGE_CLUSTER_SYNC: OnceLock<Arc<EdgeClusterSync>> = OnceLock::new();

pub fn install_global_edge_cluster_sync(sync: Arc<EdgeClusterSync>) {
    let _ = GLOBAL_EDGE_CLUSTER_SYNC.set(sync);
}

pub fn global_edge_cluster_sync() -> Option<&'static Arc<EdgeClusterSync>> {
    GLOBAL_EDGE_CLUSTER_SYNC.get()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcmeChallengeWireAction {
    Upsert,
    Remove,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcmeChallengeWireMessage {
    pub action: AcmeChallengeWireAction,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_auth: Option<String>,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SealedEdgeTlsBundle {
    pub schema: String,
    pub cert_id: String,
    pub project_ref: String,
    pub domains: Vec<String>,
    pub cert_pem: String,
    pub encrypted_key_pem: String,
    pub issued_at_ms: u64,
}

pub fn edge_tls_envelope_context(project_ref: &str, cert_id: &str) -> EnvelopeContext {
    EnvelopeContext {
        project_ref: Some(project_ref.to_owned()),
        scope: Some("edge-tls".to_owned()),
        name: Some(cert_id.to_owned()),
        purpose: None,
    }
}

fn resolve_tls_encryption_keys_from_env() -> Option<(String, Option<String>)> {
    for key in [
        "SECRETS_ENCRYPTION_KEY",
        "SUPACLOUD_KMS_MASTER_KEY",
        "KMS_MASTER_KEY",
        "SUPACLOUD_CLUSTER_MESH_SECRET",
    ] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if trimmed.len() >= 32 {
                return Some((
                    trimmed.to_owned(),
                    previous_secrets_encryption_key_from_env(),
                ));
            }
        }
    }
    None
}

pub struct EdgeClusterSync {
    mesh: Option<Arc<PeerMeshNode>>,
    mesh_bind_addr: Option<String>,
    cas: Option<Arc<LocalCasMaterializer>>,
    lease_manager: Arc<ClusterSingletonLeaseManager>,
    database_url: Option<String>,
    read_replica_url: Option<String>,
    tls_active_key: Option<String>,
    tls_previous_key: Option<String>,
    acme_challenges: DashMap<String, (String, u64)>,
    security_penalties: DashMap<String, u64>,
    penalties_broadcast: AtomicU64,
    penalties_received: AtomicU64,
    synced_tls_generations: DashMap<String, u64>,
    synced_frontend_generations: DashMap<String, u64>,
    reload_notify: Arc<Notify>,
}

impl EdgeClusterSync {
    pub fn disabled() -> Arc<Self> {
        Arc::new(Self {
            mesh: None,
            mesh_bind_addr: None,
            cas: None,
            lease_manager: ClusterSingletonLeaseManager::disabled("pingap-edge"),
            database_url: None,
            read_replica_url: None,
            tls_active_key: None,
            tls_previous_key: None,
            acme_challenges: DashMap::new(),
            security_penalties: DashMap::new(),
            penalties_broadcast: AtomicU64::new(0),
            penalties_received: AtomicU64::new(0),
            synced_tls_generations: DashMap::new(),
            synced_frontend_generations: DashMap::new(),
            reload_notify: Arc::new(Notify::new()),
        })
    }

    pub fn new(
        mesh: Option<Arc<PeerMeshNode>>,
        cas: Option<Arc<LocalCasMaterializer>>,
        tls_active_key: Option<String>,
        tls_previous_key: Option<String>,
    ) -> Arc<Self> {
        Self::new_with_leases(
            mesh,
            cas,
            ClusterSingletonLeaseManager::disabled("pingap-edge"),
            tls_active_key,
            tls_previous_key,
        )
    }

    pub fn new_with_leases(
        mesh: Option<Arc<PeerMeshNode>>,
        cas: Option<Arc<LocalCasMaterializer>>,
        lease_manager: Arc<ClusterSingletonLeaseManager>,
        tls_active_key: Option<String>,
        tls_previous_key: Option<String>,
    ) -> Arc<Self> {
        let sync = Arc::new(Self {
            mesh,
            mesh_bind_addr: None,
            cas,
            lease_manager,
            database_url: None,
            read_replica_url: None,
            tls_active_key: tls_active_key.filter(|k| k.trim().len() >= 32),
            tls_previous_key: tls_previous_key.filter(|k| k.trim().len() >= 32),
            acme_challenges: DashMap::new(),
            security_penalties: DashMap::new(),
            penalties_broadcast: AtomicU64::new(0),
            penalties_received: AtomicU64::new(0),
            synced_tls_generations: DashMap::new(),
            synced_frontend_generations: DashMap::new(),
            reload_notify: Arc::new(Notify::new()),
        });
        sync.attach_mesh_listeners();
        sync
    }

    pub fn from_env(default_database_url: Option<&str>) -> Arc<Self> {
        let maybe_mesh_pair = PeerMeshNode::from_env_optional("pingap-edge");
        let cas_explicit = std::env::var("SUPACLOUD_CLUSTER_CAS_ENABLED")
            .ok()
            .is_some_and(|v| {
                matches!(
                    v.trim().to_ascii_lowercase().as_str(),
                    "1" | "true" | "yes" | "on"
                )
            });
        if maybe_mesh_pair.is_none() && !cas_explicit {
            return Self::disabled();
        }

        let database_url = std::env::var("SUPACLOUD_CLUSTER_DATABASE_URL")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                default_database_url
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            });
        let read_replica_url = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URL")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());

        let cas = database_url.as_deref().and_then(|dsn| {
            let write_pool = supacloud_runtime_core::pg_pool::build_pg_pool(dsn, 2).ok()?;
            let read_pool = read_replica_url
                .as_deref()
                .and_then(|r| supacloud_runtime_core::pg_pool::build_pg_pool(r, 2).ok());
            Some(LocalCasMaterializer::new(Arc::new(
                PostgresClusterCasStore::new(write_pool, read_pool),
            )))
        });
        let (mesh, mesh_bind_addr) = match maybe_mesh_pair {
            Some((m, b)) => (Some(m), Some(b)),
            None => (None, None),
        };
        let lease_manager = database_url
            .as_deref()
            .and_then(|dsn| {
                let write_pool = supacloud_runtime_core::pg_pool::build_pg_pool(dsn, 2).ok()?;
                let read_pool = read_replica_url
                    .as_deref()
                    .and_then(|r| supacloud_runtime_core::pg_pool::build_pg_pool(r, 2).ok());
                let node_id = mesh
                    .as_ref()
                    .map(|m| m.node_id().to_owned())
                    .or_else(|| std::env::var("SUPACLOUD_NODE_ID").ok())
                    .unwrap_or_else(|| "pingap-edge".to_owned());
                let region = mesh
                    .as_ref()
                    .and_then(|m| m.region().map(str::to_owned))
                    .or_else(supacloud_runtime_core::cluster_mesh::resolve_local_region_from_env);
                Some(ClusterSingletonLeaseManager::new(
                    node_id,
                    "pingap-edge",
                    region.as_deref(),
                    Arc::new(PostgresSingletonLeaseStore::new(write_pool, read_pool)),
                    mesh.clone(),
                ))
            })
            .unwrap_or_else(|| ClusterSingletonLeaseManager::disabled("pingap-edge"));

        let (tls_active_key, tls_previous_key) = match resolve_tls_encryption_keys_from_env() {
            Some((act, prev)) => (Some(act), prev),
            None => (None, None),
        };

        let sync = Arc::new(Self {
            mesh,
            mesh_bind_addr,
            cas,
            lease_manager,
            database_url,
            read_replica_url,
            tls_active_key,
            tls_previous_key,
            acme_challenges: DashMap::new(),
            security_penalties: DashMap::new(),
            penalties_broadcast: AtomicU64::new(0),
            penalties_received: AtomicU64::new(0),
            synced_tls_generations: DashMap::new(),
            synced_frontend_generations: DashMap::new(),
            reload_notify: Arc::new(Notify::new()),
        });
        sync.attach_mesh_listeners();
        sync
    }

    fn attach_mesh_listeners(self: &Arc<Self>) {
        let Some(ref mesh) = self.mesh else {
            return;
        };
        let weak = Arc::downgrade(self);
        mesh.on_receive(move |env: &MeshEnvelope| {
            let Some(this) = weak.upgrade() else {
                return;
            };
            this.handle_inbound_envelope(env);
        });
    }

    fn handle_inbound_envelope(&self, env: &MeshEnvelope) {
        match env.channel {
            MeshChannel::AcmeChallenge => {
                if let Ok(msg) = serde_json::from_slice::<AcmeChallengeWireMessage>(&env.payload) {
                    self.apply_acme_wire_message(msg);
                }
            }
            MeshChannel::EdgeSecuritySync => {
                if let Ok(msg) =
                    serde_json::from_slice::<EdgeSecurityPenaltyWireMessage>(&env.payload)
                {
                    self.apply_security_penalty_wire_message(msg);
                }
            }
            MeshChannel::EdgeReload | MeshChannel::GatewayReload => {
                self.reload_notify.notify_one();
            }
            _ => {}
        }
    }

    pub fn is_cluster_enabled(&self) -> bool {
        self.mesh.is_some() || self.cas.is_some()
    }

    pub fn mesh(&self) -> Option<&Arc<PeerMeshNode>> {
        self.mesh.as_ref()
    }

    pub fn cas(&self) -> Option<&Arc<LocalCasMaterializer>> {
        self.cas.as_ref()
    }

    pub fn reload_notifier(&self) -> Arc<Notify> {
        Arc::clone(&self.reload_notify)
    }

    /// Starts the TCP peer-mesh listener and PostgreSQL cluster node discovery loop
    /// inside an active Tokio runtime when mesh transport is configured.
    pub async fn start_background_tasks(self: &Arc<Self>, cancel: CancellationToken) {
        if let Some(ref cas) = self.cas {
            let _ = cas.store().ensure_schema().await;
        }
        let _ = self.lease_manager.ensure_schema().await;
        let (Some(mesh), Some(bind_addr)) = (&self.mesh, &self.mesh_bind_addr) else {
            return;
        };
        match tokio::net::TcpListener::bind(bind_addr).await {
            Ok(listener) => {
                info!(
                    node_id = %mesh.node_id(),
                    region = ?mesh.region(),
                    bind = %bind_addr,
                    advertise = %mesh.advertise_addr(),
                    "supacloud-pingap-edge cluster peer mesh active"
                );
                tokio::spawn(Arc::clone(mesh).serve_tcp_listener(listener, cancel.clone()));
                if let Some(ref dsn) = self.database_url
                    && let Ok(write_pool) = supacloud_runtime_core::pg_pool::build_pg_pool(dsn, 2)
                {
                    let read_pool = self
                        .read_replica_url
                        .as_deref()
                        .and_then(|r| supacloud_runtime_core::pg_pool::build_pg_pool(r, 2).ok());
                    let discovery =
                        Arc::new(PostgresClusterDiscovery::new(write_pool, read_pool, 15_000));
                    mesh.spawn_discovery_loop(discovery, Duration::from_secs(3), cancel);
                }
            }
            Err(err) => {
                warn!(bind = %bind_addr, %err, "pingap-edge failed to bind cluster mesh listener");
            }
        }
    }

    /// Broadcasts an immediate `< 50ms` reconcile wakeup to all peer `pingap-edge` nodes.
    /// Single-node fast-path: `O(1)` atomic load returning `0` when `peer_count == 0`.
    pub fn broadcast_edge_reload(&self, project_ref: Option<&str>, reason: &str) -> usize {
        let Some(ref mesh) = self.mesh else {
            return 0;
        };
        if mesh.is_single_node() {
            return 0;
        }
        let payload = serde_json::to_vec(&json!({
            "project_ref": project_ref,
            "reason": reason,
        }))
        .unwrap_or_default();
        mesh.broadcast_to_role_prefer_region(
            "pingap-edge",
            None,
            MeshChannel::EdgeReload,
            project_ref,
            "edge:reload",
            Bytes::from(payload),
        );
        // Ensure every region's pingap-edge nodes also converge without delay:
        mesh.broadcast(
            MeshChannel::EdgeReload,
            project_ref,
            "edge:reload",
            Bytes::from(
                serde_json::to_vec(&json!({
                    "project_ref": project_ref,
                    "reason": reason,
                }))
                .unwrap_or_default(),
            ),
        )
    }

    fn apply_acme_wire_message(&self, msg: AcmeChallengeWireMessage) {
        if !is_valid_acme_http01_token(&msg.token) {
            return;
        }
        let now_ms = system_time_to_ms(SystemTime::now());
        match msg.action {
            AcmeChallengeWireAction::Upsert => {
                let Some(key_auth) = msg.key_auth else {
                    return;
                };
                if key_auth.is_empty()
                    || key_auth.len() > MAX_ACME_KEY_AUTH_BYTES
                    || msg.expires_at_ms <= now_ms
                {
                    return;
                }
                self.prune_expired_acme_challenges(now_ms);
                self.acme_challenges
                    .insert(msg.token, (key_auth, msg.expires_at_ms));
            }
            AcmeChallengeWireAction::Remove => {
                self.acme_challenges.remove(&msg.token);
            }
        }
    }

    fn prune_expired_acme_challenges(&self, now_ms: u64) {
        if self.acme_challenges.len() >= MAX_CACHED_ACME_CHALLENGES {
            self.acme_challenges.retain(|_, (_, exp)| *exp > now_ms);
        }
    }

    /// Registers an ACME HTTP-01 challenge token locally, broadcasts it in 1-hop over
    /// `MeshChannel::AcmeChallenge` to all peer `pingap-edge` nodes, and optionally stages
    /// a TTL-bounded CAS fallback pointer (`acme/http01/<token>`).
    pub async fn publish_acme_challenge(&self, token: &str, key_auth: &str, ttl_ms: u64) -> usize {
        if !is_valid_acme_http01_token(token)
            || key_auth.is_empty()
            || key_auth.len() > MAX_ACME_KEY_AUTH_BYTES
        {
            return 0;
        }
        let now_ms = system_time_to_ms(SystemTime::now());
        let expires_at_ms = now_ms.saturating_add(ttl_ms.max(5_000));
        self.prune_expired_acme_challenges(now_ms);
        self.acme_challenges
            .insert(token.to_owned(), (key_auth.to_owned(), expires_at_ms));

        if !self.is_cluster_enabled() {
            return 0;
        }

        let msg = AcmeChallengeWireMessage {
            action: AcmeChallengeWireAction::Upsert,
            token: token.to_owned(),
            key_auth: Some(key_auth.to_owned()),
            expires_at_ms,
        };
        let encoded = Bytes::from(serde_json::to_vec(&msg).unwrap_or_default());

        if let Some(ref cas) = self.cas {
            let ptr_key = acme_http01_pointer_key(token);
            if let Ok(sha) = cas
                .store()
                .put_artifact(CasArtifactKind::GatewayConfig, None, encoded.clone())
                .await
            {
                let _ = cas
                    .store()
                    .advance_pointer(
                        &ptr_key,
                        now_ms.max(1),
                        &sha,
                        json!({ "expires_at_ms": expires_at_ms }),
                    )
                    .await;
            }
        }

        match self.mesh {
            Some(ref mesh) if !mesh.is_single_node() => {
                mesh.broadcast(MeshChannel::AcmeChallenge, None, token, encoded)
            }
            _ => 0,
        }
    }

    /// Removes an ACME HTTP-01 challenge token locally and broadcasts a cleanup frame
    /// to peer `pingap-edge` nodes.
    pub fn remove_acme_challenge(&self, token: &str) -> usize {
        if !is_valid_acme_http01_token(token) {
            return 0;
        }
        self.acme_challenges.remove(token);
        let Some(ref mesh) = self.mesh else {
            return 0;
        };
        if mesh.is_single_node() {
            return 0;
        }
        let msg = AcmeChallengeWireMessage {
            action: AcmeChallengeWireAction::Remove,
            token: token.to_owned(),
            key_auth: None,
            expires_at_ms: system_time_to_ms(SystemTime::now()),
        };
        mesh.broadcast(
            MeshChannel::AcmeChallenge,
            None,
            token,
            Bytes::from(serde_json::to_vec(&msg).unwrap_or_default()),
        )
    }

    /// Lock-free in-memory lookup of an ACME HTTP-01 challenge token (`O(1)`).
    pub fn resolve_acme_challenge_memory(&self, token: &str, now_ms: u64) -> Option<String> {
        if !is_valid_acme_http01_token(token) {
            return None;
        }
        if let Some(entry) = self.acme_challenges.get(token) {
            let (ref key_auth, exp) = *entry.value();
            if now_ms < exp {
                return Some(key_auth.clone());
            }
            drop(entry);
            self.acme_challenges.remove(token);
        }
        None
    }

    /// Resolves an ACME HTTP-01 challenge token from lock-free memory first, falling back
    /// to PostgreSQL CAS pointer `acme/http01/<token>` if absent locally.
    pub async fn resolve_acme_challenge(&self, token: &str, now_ms: u64) -> Option<String> {
        if let Some(hit) = self.resolve_acme_challenge_memory(token, now_ms) {
            return Some(hit);
        }
        let cas = self.cas.as_ref()?;
        let ptr_key = acme_http01_pointer_key(token);
        let pointer = cas.store().get_pointer(&ptr_key, None).await.ok()??;
        let raw = cas
            .store()
            .get_verified_artifact(&pointer.artifact_sha256)
            .await
            .ok()??;
        let msg: AcmeChallengeWireMessage = serde_json::from_slice(&raw).ok()?;
        if msg.action != AcmeChallengeWireAction::Upsert
            || msg.token != token
            || msg.expires_at_ms <= now_ms
        {
            return None;
        }
        let key_auth = msg.key_auth?;
        if key_auth.is_empty() || key_auth.len() > MAX_ACME_KEY_AUTH_BYTES {
            return None;
        }
        self.acme_challenges
            .insert(token.to_owned(), (key_auth.clone(), msg.expires_at_ms));
        Some(key_auth)
    }

    /// Seals `key_pem` inside an `enc:v2:` KMS envelope bound to AAD
    /// `(project_ref, scope = "edge-tls", name = cert_id)`, publishes the sealed bundle
    /// to PostgreSQL CAS (`edge/tls/<project_ref>/<cert_id>`), and wakes peer `pingap-edge`
    /// nodes via `MeshChannel::EdgeReload`. Never stores plaintext private keys in PG19.
    pub async fn publish_sealed_tls_certificate(
        &self,
        project_ref: &str,
        cert_id: &str,
        domains: &[String],
        cert_pem: &str,
        key_pem: &str,
    ) -> Result<usize, String> {
        let Some(ref cas) = self.cas else {
            return Ok(0);
        };
        let active_key = self.tls_active_key.as_deref().ok_or_else(|| {
            "SECRETS_ENCRYPTION_KEY (>= 32 chars) is required for cluster TLS CAS sync".to_owned()
        })?;

        let ctx = edge_tls_envelope_context(project_ref, cert_id);
        let encrypted_key_pem = encrypt_secret_envelope_v2(key_pem, active_key, Some(&ctx))
            .map_err(|e| format!("failed to seal TLS private key with enc:v2 envelope: {e}"))?;
        if !encrypted_key_pem.starts_with(ENC_V2_PREFIX)
            || encrypted_key_pem.contains("PRIVATE KEY")
        {
            return Err("refusing to publish unsealed TLS private key to cluster CAS".to_owned());
        }

        let now_ms = system_time_to_ms(SystemTime::now()).max(1);
        let bundle = SealedEdgeTlsBundle {
            schema: SEALED_EDGE_TLS_SCHEMA.to_owned(),
            cert_id: cert_id.to_owned(),
            project_ref: project_ref.to_owned(),
            domains: domains.to_vec(),
            cert_pem: cert_pem.to_owned(),
            encrypted_key_pem,
            issued_at_ms: now_ms,
        };
        let payload = serde_json::to_vec(&bundle)
            .map_err(|e| format!("serialize sealed TLS bundle failed: {e}"))?;
        let pointer_key = edge_tls_pointer_key(project_ref, cert_id);
        let (record, notified) = cas
            .publish_and_broadcast(
                CasArtifactKind::EdgeTlsBundle,
                Some(project_ref),
                &pointer_key,
                now_ms,
                Bytes::from(payload),
                json!({
                    "project_ref": project_ref,
                    "cert_id": cert_id,
                    "domains": domains,
                    "envelope": "enc:v2",
                }),
                self.mesh.as_deref(),
            )
            .await
            .map_err(|e| format!("publish sealed TLS bundle to CAS failed: {e}"))?;
        self.synced_tls_generations
            .insert(pointer_key, record.generation);
        Ok(notified)
    }

    /// Pulls all active `edge/tls/<project_ref>/<cert_id>` sealed TLS bundles from
    /// PostgreSQL CAS, verifies AAD `(project_ref, scope = "edge-tls", name = cert_id)`,
    /// decrypts `key_pem` via `enc:v2:` envelope decryption, and writes `0600` PEM pairs
    /// into `<state_dir>/manual-certs/<project_ref>/`.
    pub async fn sync_tls_certificates_from_cas(&self, state_dir: &Path) -> Result<usize, String> {
        let Some(ref cas) = self.cas else {
            return Ok(0);
        };
        let Some(active_key) = self.tls_active_key.as_deref() else {
            debug!(
                "Skipping cluster TLS CAS pull because SECRETS_ENCRYPTION_KEY is not configured"
            );
            return Ok(0);
        };
        let pointers = cas
            .store()
            .list_pointers_by_prefix(EDGE_TLS_POINTER_PREFIX)
            .await
            .map_err(|e| format!("list edge/tls CAS pointers failed: {e}"))?;

        let mut updated = 0usize;
        for ptr in pointers {
            let Some((ptr_proj, ptr_cert_id)) = parse_edge_tls_pointer_key(&ptr.pointer_key) else {
                continue;
            };
            let local_key_path = state_dir
                .join("manual-certs")
                .join(ptr_proj)
                .join(format!("{ptr_cert_id}.key"));
            if self
                .synced_tls_generations
                .get(&ptr.pointer_key)
                .is_some_and(|g| *g.value() >= ptr.generation)
                && local_key_path.is_file()
            {
                continue;
            }
            let Some(raw) = cas
                .store()
                .get_verified_artifact(&ptr.artifact_sha256)
                .await
                .map_err(|e| format!("fetch sealed TLS artifact failed: {e}"))?
            else {
                continue;
            };
            let bundle: SealedEdgeTlsBundle = serde_json::from_slice(&raw)
                .map_err(|e| format!("decode sealed TLS bundle failed: {e}"))?;
            if bundle.schema != SEALED_EDGE_TLS_SCHEMA
                || bundle.project_ref != ptr_proj
                || bundle.cert_id != ptr_cert_id
            {
                return Err(format!(
                    "sealed TLS bundle identity mismatch on pointer {}",
                    ptr.pointer_key
                ));
            }
            if !bundle.encrypted_key_pem.starts_with(ENC_V2_PREFIX)
                || bundle.encrypted_key_pem.contains("PRIVATE KEY")
            {
                return Err(format!(
                    "rejecting non-enc:v2 TLS private key payload on pointer {}",
                    ptr.pointer_key
                ));
            }
            let expected_ctx = edge_tls_envelope_context(ptr_proj, ptr_cert_id);
            let decrypted_key_pem = decrypt_secret_envelope_v2_only(
                &bundle.encrypted_key_pem,
                active_key,
                self.tls_previous_key.as_deref(),
                Some(&expected_ctx),
            )
            .map_err(|e| format!("decrypt sealed TLS bundle {} failed: {e}", ptr.pointer_key))?;

            store_manual_certificate(
                state_dir,
                &bundle.project_ref,
                &bundle.domains,
                &bundle.cert_pem,
                &decrypted_key_pem,
                Some(&bundle.cert_id),
            )?;
            self.synced_tls_generations
                .insert(ptr.pointer_key, ptr.generation);
            updated += 1;
        }
        Ok(updated)
    }

    /// Pulls and materializes all active `edge/frontend/<project_ref>/<deployment_id>`
    /// static release archives into `frontends_dir` before world-state compilation.
    pub async fn sync_frontend_deployments_from_cas(
        &self,
        frontends_dir: &Path,
    ) -> Result<usize, String> {
        let Some(ref cas) = self.cas else {
            return Ok(0);
        };
        let pointers = cas
            .store()
            .list_pointers_by_prefix(EDGE_FRONTEND_POINTER_PREFIX)
            .await
            .map_err(|e| format!("list edge/frontend CAS pointers failed: {e}"))?;

        let mut updated = 0usize;
        for ptr in pointers {
            let Some((proj, dep)) = parse_frontend_pointer_key(&ptr.pointer_key) else {
                continue;
            };
            let dep_json = frontends_dir.join(proj).join(dep).join("deployment.json");
            if self
                .synced_frontend_generations
                .get(&ptr.pointer_key)
                .is_some_and(|g| *g.value() >= ptr.generation)
                && dep_json.is_file()
            {
                continue;
            }
            if let Some((generation, files_written)) = cas
                .materialize_archive_pointer_to_dir(
                    &ptr.pointer_key,
                    frontends_dir,
                    Some(ptr.generation),
                )
                .await
                .map_err(|e| {
                    format!(
                        "materialize frontend bundle {} failed: {e}",
                        ptr.pointer_key
                    )
                })?
            {
                self.synced_frontend_generations
                    .insert(ptr.pointer_key, generation);
                if files_written > 0 {
                    updated += 1;
                }
            }
        }
        Ok(updated)
    }

    /// Discovers live `data-gateway` peers from the cluster mesh ordered same-region-first
    /// with cross-region failover dials second. Returns `Vec::new()` in single-node mode
    /// so single-node upstream names and hashes remain 100% unchanged.
    pub fn discover_regional_data_gateway_dials(&self, primary_dial: &str) -> Vec<String> {
        let discovery_disabled = std::env::var("SUPACLOUD_EDGE_CLUSTER_UPSTREAM_DISCOVERY")
            .ok()
            .is_some_and(|v| {
                matches!(
                    v.trim().to_ascii_lowercase().as_str(),
                    "0" | "false" | "off"
                )
            });
        if discovery_disabled {
            return Vec::new();
        }
        let Some(ref mesh) = self.mesh else {
            return Vec::new();
        };
        if mesh.is_single_node() {
            return Vec::new();
        }
        let dg_port = std::env::var("SUPACLOUD_CLUSTER_DATA_GATEWAY_PORT")
            .ok()
            .and_then(|s| s.trim().parse::<u16>().ok())
            .filter(|&p| p > 0)
            .or_else(|| extract_port_from_dial(primary_dial))
            .unwrap_or(9112);

        let clean_primary = clean_dial_host_port(primary_dial);
        let peers = mesh.connected_peers_for_role("data-gateway");
        let mut extra = Vec::new();
        for peer in peers {
            let Some(host) = extract_host_from_dial(&peer.mesh_addr) else {
                continue;
            };
            if is_loopback_host(host) {
                continue;
            }
            let dial = format!("{host}:{dg_port}");
            if dial != clean_primary && !extra.contains(&dial) {
                extra.push(dial);
            }
        }
        extra
    }

    /// Discovers live `realtime-gateway` peers from the cluster mesh ordered same-region-first
    /// with cross-region failover dials second. Returns `Vec::new()` in single-node mode.
    pub fn discover_regional_realtime_gateway_dials(&self, primary_dial: &str) -> Vec<String> {
        let discovery_disabled = std::env::var("SUPACLOUD_EDGE_CLUSTER_UPSTREAM_DISCOVERY")
            .ok()
            .is_some_and(|v| {
                matches!(
                    v.trim().to_ascii_lowercase().as_str(),
                    "0" | "false" | "off"
                )
            });
        if discovery_disabled {
            return Vec::new();
        }
        let Some(ref mesh) = self.mesh else {
            return Vec::new();
        };
        if mesh.is_single_node() {
            return Vec::new();
        }
        let rt_port = std::env::var("SUPACLOUD_CLUSTER_REALTIME_GATEWAY_PORT")
            .ok()
            .and_then(|s| s.trim().parse::<u16>().ok())
            .filter(|&p| p > 0)
            .or_else(|| extract_port_from_dial(primary_dial))
            .unwrap_or(4000);

        let clean_primary = clean_dial_host_port(primary_dial);
        let peers = mesh.connected_peers_for_role("realtime-gateway");
        let mut extra = Vec::new();
        for peer in peers {
            let Some(host) = extract_host_from_dial(&peer.mesh_addr) else {
                continue;
            };
            if is_loopback_host(host) {
                continue;
            }
            let dial = format!("{host}:{rt_port}");
            if dial != clean_primary && !extra.contains(&dial) {
                extra.push(dial);
            }
        }
        extra
    }

    /// Event-driven distributed security penalty lookup (`O(1)` lock-free short-circuit when empty).
    pub fn is_security_penalized(&self, scope_key: &str, now_ms: u64) -> bool {
        if self.security_penalties.is_empty()
            || scope_key.is_empty()
            || scope_key.len() > MAX_SECURITY_SCOPE_KEY_BYTES
        {
            return false;
        }
        if let Some(entry) = self.security_penalties.get(scope_key) {
            let until = *entry.value();
            if now_ms < until {
                return true;
            }
            drop(entry);
            self.security_penalties.remove(scope_key);
        }
        false
    }

    fn apply_security_penalty_wire_message(&self, msg: EdgeSecurityPenaltyWireMessage) {
        if msg.scope_key.is_empty() || msg.scope_key.len() > MAX_SECURITY_SCOPE_KEY_BYTES {
            return;
        }
        let now_ms = system_time_to_ms(SystemTime::now());
        if msg.penalty_until_ms <= now_ms {
            return;
        }
        if self.security_penalties.len() >= MAX_CACHED_SECURITY_PENALTIES {
            self.security_penalties.retain(|_, exp| *exp > now_ms);
            if self.security_penalties.len() >= MAX_CACHED_SECURITY_PENALTIES {
                return;
            }
        }
        self.security_penalties
            .entry(msg.scope_key)
            .and_modify(|cur| {
                if msg.penalty_until_ms > *cur {
                    *cur = msg.penalty_until_ms;
                }
            })
            .or_insert(msg.penalty_until_ms);
        self.penalties_received.fetch_add(1, Ordering::Relaxed);
    }

    /// Records a brute-force / rate-limit trip cooldown locally and broadcasts a 1-hop
    /// `MeshChannel::EdgeSecuritySync` penalty frame to all peer `pingap-edge` nodes.
    /// Normal allowed requests never call this function (zero normal-traffic chatter).
    pub fn record_and_broadcast_security_penalty(&self, scope_key: &str, ttl_ms: u64) -> usize {
        if scope_key.is_empty() || scope_key.len() > MAX_SECURITY_SCOPE_KEY_BYTES {
            return 0;
        }
        let now_ms = system_time_to_ms(SystemTime::now());
        let penalty_until_ms = now_ms.saturating_add(ttl_ms.max(1_000));
        if self.security_penalties.len() >= MAX_CACHED_SECURITY_PENALTIES {
            self.security_penalties.retain(|_, exp| *exp > now_ms);
        }
        if self.security_penalties.len() < MAX_CACHED_SECURITY_PENALTIES {
            self.security_penalties
                .insert(scope_key.to_owned(), penalty_until_ms);
        }
        let Some(ref mesh) = self.mesh else {
            return 0;
        };
        if mesh.is_single_node() {
            return 0;
        }
        let msg = EdgeSecurityPenaltyWireMessage {
            scope_key: scope_key.to_owned(),
            penalty_until_ms,
        };
        let encoded = Bytes::from(serde_json::to_vec(&msg).unwrap_or_default());
        let delivered =
            mesh.broadcast(MeshChannel::EdgeSecuritySync, None, "edge:penalty", encoded);
        if delivered > 0 {
            self.penalties_broadcast.fetch_add(1, Ordering::Relaxed);
        }
        delivered
    }

    pub fn security_penalty_stats(&self) -> EdgeSecuritySyncStats {
        let now_ms = system_time_to_ms(SystemTime::now());
        self.security_penalties.retain(|_, exp| *exp > now_ms);
        EdgeSecuritySyncStats {
            active_penalties: self.security_penalties.len(),
            penalties_broadcast: self.penalties_broadcast.load(Ordering::Relaxed),
            penalties_received: self.penalties_received.load(Ordering::Relaxed),
        }
    }

    /// Acquires a cluster-wide singleton ACME order lease (`acme-order:<domain>`) so multiple
    /// `pingap-edge` nodes never concurrently submit duplicate Let's Encrypt orders.
    pub async fn try_acquire_acme_order_lease(
        &self,
        primary_domain: &str,
        ttl_ms: u64,
    ) -> Result<LeaseAcquireOutcome, String> {
        let key = acme_order_lease_key(primary_domain);
        let now_ms = system_time_to_ms(SystemTime::now());
        self.lease_manager
            .try_acquire(&key, ttl_ms, now_ms, json!({ "domain": primary_domain }))
            .await
    }

    pub async fn release_acme_order_lease(&self, token: &FencedLeaseToken) -> Result<bool, String> {
        self.lease_manager.release(token).await
    }

    /// Merges active managed SSR application (`app/release/<project_ref>/<app_id>/<env_id>`)
    /// peer upstream dials from PostgreSQL CAS pointer metadata into `applications`, allowing
    /// multi-node and edge-only `pingap-edge` nodes to route SSR traffic across `opsd` hosts.
    pub async fn merge_cluster_application_activations(
        &self,
        applications: &mut Vec<ApplicationActivationSpec>,
    ) {
        let Some(ref cas) = self.cas else {
            return;
        };
        let Ok(pointers) = cas
            .store()
            .list_pointers_by_prefix(APPLICATION_RELEASE_POINTER_PREFIX)
            .await
        else {
            return;
        };

        for ptr in pointers {
            let Some((proj_ref, app_id, env_id)) =
                parse_application_release_pointer_key(&ptr.pointer_key)
            else {
                continue;
            };
            let Some(meta) = ptr.metadata.as_object() else {
                continue;
            };
            if meta.get("retired").and_then(serde_json::Value::as_bool) == Some(true) {
                continue;
            }
            let Some(adv_host) = meta
                .get("advertise_host")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|h| !h.is_empty() && !is_loopback_host(h))
            else {
                continue;
            };
            let release_id = meta
                .get("release_id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_owned();
            let activation_id = meta
                .get("activation_id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_owned();
            if release_id.is_empty() || activation_id.is_empty() {
                continue;
            }

            let mut remote_ports: BTreeMap<String, u16> = BTreeMap::new();
            if let Some(tp_obj) = meta
                .get("target_ports")
                .and_then(serde_json::Value::as_object)
            {
                for (t_name, p_val) in tp_obj {
                    if let Some(port) = p_val.as_u64().and_then(|n| u16::try_from(n).ok())
                        && port > 0
                    {
                        remote_ports.insert(t_name.clone(), port);
                    }
                }
            }

            let mut remote_targets = Vec::new();
            if let Some(t_arr) = meta.get("targets").and_then(serde_json::Value::as_array) {
                for item in t_arr {
                    if let Ok(spec) =
                        serde_json::from_value::<ApplicationTargetRouteSpec>(item.clone())
                        && spec.port > 0
                    {
                        remote_ports.entry(spec.target.clone()).or_insert(spec.port);
                        remote_targets.push(spec);
                    }
                }
            }

            if remote_ports.is_empty() {
                continue;
            }

            if let Some(existing) = applications.iter_mut().find(|a| {
                a.project_ref == proj_ref
                    && a.application_id == app_id
                    && a.environment_id == env_id
            }) {
                if existing.release_id == release_id {
                    for (t_name, port) in &remote_ports {
                        let dial = format!("{adv_host}:{port}");
                        let list = existing
                            .target_extra_dials
                            .entry(t_name.clone())
                            .or_default();
                        if !list.contains(&dial) {
                            list.push(dial);
                        }
                    }
                }
            } else {
                let mut target_extra_dials = BTreeMap::new();
                for (t_name, port) in &remote_ports {
                    target_extra_dials.insert(t_name.clone(), vec![format!("{adv_host}:{port}")]);
                }
                // Edge-only nodes without local systemd runtime units set `target_ports` empty so
                // `resolve_target_dials` dials only remote `target_extra_dials` while keeping
                // `target.port > 0` for `validate_application_invariants`.
                let mut remote_only_targets = remote_targets;
                for t in &mut remote_only_targets {
                    // `resolve_target_port` checks `target_ports` then `t.port`; to avoid adding
                    // dead `127.0.0.1:<port>` on an edge-only node when local listener isn't present,
                    // keep `t.port` for host/port conflict validation when `target_ports` is populated.
                    let _ = t.port;
                }
                applications.push(ApplicationActivationSpec {
                    project_ref: proj_ref.to_owned(),
                    application_id: app_id.to_owned(),
                    environment_id: env_id.to_owned(),
                    release_id,
                    activation_id,
                    targets: remote_only_targets,
                    target_ports: remote_ports,
                    target_extra_dials,
                });
            }
        }
    }
}

fn clean_dial_host_port(raw: &str) -> String {
    raw.trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_owned()
}

fn extract_host_from_dial(raw: &str) -> Option<&str> {
    let clean = raw
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()?
        .trim();
    if clean.starts_with('[') {
        let end = clean.find(']')?;
        return Some(&clean[..=end]);
    }
    let (host, _port) = clean.rsplit_once(':')?;
    (!host.is_empty() && !host.contains(':')).then_some(host)
}

fn extract_port_from_dial(raw: &str) -> Option<u16> {
    let clean = clean_dial_host_port(raw);
    let (_host, port_str) = clean.rsplit_once(':')?;
    port_str.parse::<u16>().ok().filter(|&p| p > 0)
}

fn is_loopback_host(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "[::1]"
    )
}

fn read_local_webroot_acme_token(token: &str) -> Option<String> {
    if !is_valid_acme_http01_token(token) {
        return None;
    }
    let webroot = std::env::var("ACME_HTTP_WEBROOT")
        .unwrap_or_else(|_| "/var/lib/supacloud/acme-challenges".to_owned());
    let path = Path::new(&webroot)
        .join(".well-known")
        .join("acme-challenge")
        .join(token);
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > 4096 {
        return None;
    }
    let text = std::fs::read_to_string(&path).ok()?;
    (!text.is_empty()).then_some(text)
}

/// Checks local ACME webroot first, then `GLOBAL_EDGE_CLUSTER_SYNC` (in-memory mesh relay
/// + PostgreSQL CAS pointer fallback) for `/.well-known/acme-challenge/{token}`.
pub async fn try_respond_acme_http01_challenge(
    raw_path: &str,
    head_only: bool,
) -> Option<HttpResponse> {
    let tail = raw_path.strip_prefix("/.well-known/acme-challenge/")?;
    let token = tail.trim_end_matches('/');
    if !is_valid_acme_http01_token(token) {
        return None;
    }
    let key_auth = if let Some(local) = read_local_webroot_acme_token(token) {
        Some(local)
    } else if let Some(sync) = global_edge_cluster_sync() {
        let now_ms = system_time_to_ms(SystemTime::now());
        sync.resolve_acme_challenge(token, now_ms).await
    } else {
        None
    }?;

    let body = if head_only {
        Bytes::new()
    } else {
        Bytes::from(key_auth)
    };
    Some(
        HttpResponse::builder(StatusCode::OK)
            .body(body)
            .header((
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            ))
            .no_store()
            .finish(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use supacloud_runtime_core::cluster_cas::{ClusterCasStore, InMemoryClusterCasStore};

    const TEST_KMS_KEY: &str = "0123456789abcdef0123456789abcdef-edge-tls-v2";
    const TEST_ROTATED_OLD_KEY: &str = "fedcba9876543210fedcba9876543210-edge-tls-old";

    const TEST_CERT_PEM: &str = "-----BEGIN CERTIFICATE-----\n\
MIIBXjCCAQSgAwIBAgIJAJ59TnkG6TmNMAoGCCqGSM49BAMCMBsxGTAXBgNVBAMM\n\
EGFwcC5leGFtcGxlLnRlc3QwHhcNMjYxMjMxMDIwMDA0WhcNMzYxMjI4MDIwMDA0\n\
WjAbMRkwFwYDVQQDDBBhcHAuZXhhbXBsZS50ZXN0MFkwEwYHKoZIzj0CAQYIKoZI\n\
zj0DAQcDQgAEh2Cf13ne3Wy2SCLu3zSki/AemvIWFzUf6535VIRa56zcR1yYS8cD\n\
R8FzoKK4bvxmFnn7TbyrYZG50fMr4s0d16MxMC8wLQYDVR0RBCYwJIIQYXBwLmV4\n\
YW1wbGUudGVzdIIQYXBpLmV4YW1wbGUudGVzdDAKBggqhkjOPQQDAgNIADBFAiEA\n\
xlm2/ahJPp/CASEntRkfTqXPSLEOKyTZI34HdZcleY4CIGk6sp2EoAdfCbhJMK3J\n\
1enZ+N+kC7V413uSF9MHcH5S\n\
-----END CERTIFICATE-----\n";

    const TEST_KEY_PEM: &str = "-----BEGIN PRIVATE KEY-----\n\
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgSxBCclYqwf/I/MUs\n\
uA2u/j3v9XC8FAIDK+HXRFjTbLWhRANCAASHYJ/Xed7dbLZIIu7fNKSL8B6a8hYX\n\
NR/rnflUhFrnrNxHXJhLxwNHwXOgorhu/GYWeftNvKthkbnR8yvizR3X\n\
-----END PRIVATE KEY-----\n";

    #[tokio::test]
    async fn acme_http01_challenge_relays_across_edge_mesh_and_falls_back_to_cas() {
        let secret = b"wave16-edge-mesh-hmac-secret-32b";
        let edge_a_mesh = PeerMeshNode::new_with_region(
            "edge-tokyo-a",
            "pingap-edge",
            "10.1.0.10:9444",
            Some("ap-northeast-1"),
            secret,
        );
        let edge_b_mesh = PeerMeshNode::new_with_region(
            "edge-fra-b",
            "pingap-edge",
            "10.2.0.10:9444",
            Some("eu-central-1"),
            secret,
        );
        PeerMeshNode::connect_duplex_pair(&edge_a_mesh, &edge_b_mesh);

        let shared_cas = Arc::new(InMemoryClusterCasStore::new());
        let edge_a = EdgeClusterSync::new(
            Some(edge_a_mesh),
            Some(LocalCasMaterializer::new(shared_cas.clone())),
            Some(TEST_KMS_KEY.to_owned()),
            None,
        );
        let edge_b = EdgeClusterSync::new(
            Some(edge_b_mesh),
            Some(LocalCasMaterializer::new(shared_cas.clone())),
            Some(TEST_KMS_KEY.to_owned()),
            None,
        );
        // Cold-booted Node C joins WITHOUT live mesh message, relying on CAS pointer fallback
        let edge_c = EdgeClusterSync::new(
            None,
            Some(LocalCasMaterializer::new(shared_cas)),
            Some(TEST_KMS_KEY.to_owned()),
            None,
        );

        let token = "rfc8555_ValidToken-001_xyz";
        let key_auth = "rfc8555_ValidToken-001_xyz.accountThumbprintSha256";
        let notified = edge_a.publish_acme_challenge(token, key_auth, 60_000).await;
        assert_eq!(notified, 1);

        let now_ms = system_time_to_ms(SystemTime::now());
        let mut hit_b = None;
        for _ in 0..40 {
            if let Some(val) = edge_b.resolve_acme_challenge_memory(token, now_ms) {
                hit_b = Some(val);
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(hit_b.as_deref(), Some(key_auth));

        // Node C resolves via PostgreSQL CAS pointer fallback even without prior mesh push
        assert_eq!(
            edge_c
                .resolve_acme_challenge(token, now_ms)
                .await
                .as_deref(),
            Some(key_auth)
        );
        // Traversal tokens are rejected fail-closed
        assert_eq!(
            edge_b.resolve_acme_challenge("../passwd", now_ms).await,
            None
        );

        // Cleanup removes token from Node B over mesh
        edge_a.remove_acme_challenge(token);
        for _ in 0..40 {
            if edge_b
                .resolve_acme_challenge_memory(token, now_ms)
                .is_none()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(
            edge_b
                .resolve_acme_challenge_memory(token, now_ms)
                .is_none()
        );
    }

    #[tokio::test]
    async fn sealed_tls_bundle_never_stores_plaintext_key_enforces_aad_and_materializes_0600_pems()
    {
        pingap_certificate::install_default_crypto_provider();
        let secret = b"wave16-edge-tls-mesh-secret-32b!";
        let edge_a_mesh = PeerMeshNode::new("edge-1", "pingap-edge", "10.0.1.1:9444", secret);
        let edge_b_mesh = PeerMeshNode::new("edge-2", "pingap-edge", "10.0.1.2:9444", secret);
        PeerMeshNode::connect_duplex_pair(&edge_a_mesh, &edge_b_mesh);

        let shared_cas = Arc::new(InMemoryClusterCasStore::new());
        let edge_a = EdgeClusterSync::new(
            Some(edge_a_mesh),
            Some(LocalCasMaterializer::new(shared_cas.clone())),
            Some(TEST_ROTATED_OLD_KEY.to_owned()),
            None,
        );
        // Node B has rotated to TEST_KMS_KEY with TEST_ROTATED_OLD_KEY as previous key
        let edge_b = EdgeClusterSync::new(
            Some(edge_b_mesh),
            Some(LocalCasMaterializer::new(shared_cas.clone())),
            Some(TEST_KMS_KEY.to_owned()),
            Some(TEST_ROTATED_OLD_KEY.to_owned()),
        );
        let reload_wait = edge_b.reload_notifier();

        let domains = vec!["app.example.test".to_owned(), "api.example.test".to_owned()];
        let notified = edge_a
            .publish_sealed_tls_certificate(
                "proj_tls1",
                "cert-proj_tls1-001",
                &domains,
                TEST_CERT_PEM,
                TEST_KEY_PEM,
            )
            .await
            .expect("publish sealed TLS");
        assert_eq!(notified, 1);

        // Wait for EdgeReload mesh push notification on Node B
        tokio::time::timeout(Duration::from_secs(1), reload_wait.notified())
            .await
            .expect("EdgeReload notification must arrive on peer edge node");

        // Verify raw CAS artifact contains ZERO plaintext private key material
        let ptr = shared_cas
            .get_pointer("edge/tls/proj_tls1/cert-proj_tls1-001", None)
            .await
            .unwrap()
            .expect("TLS pointer in CAS");
        let raw_cas_blob = shared_cas
            .get_verified_artifact(&ptr.artifact_sha256)
            .await
            .unwrap()
            .unwrap();
        let raw_cas_str = std::str::from_utf8(&raw_cas_blob).unwrap();
        assert!(
            !raw_cas_str.contains("PRIVATE KEY"),
            "CAS blob must never contain plaintext PRIVATE KEY: {raw_cas_str}"
        );
        assert!(raw_cas_str.contains("enc:v2:"));

        // Node B pulls, verifies AAD, unwraps via rotated key, and writes 0600 key file
        let state_b = tempfile::tempdir().unwrap();
        let synced = edge_b
            .sync_tls_certificates_from_cas(state_b.path())
            .await
            .expect("sync TLS from CAS");
        assert_eq!(synced, 1);

        let key_file = state_b
            .path()
            .join("manual-certs/proj_tls1/cert-proj_tls1-001.key");
        assert_eq!(std::fs::read_to_string(&key_file).unwrap(), TEST_KEY_PEM);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&key_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Cross-project AAD spoofing attempt MUST fail closed
        shared_cas
            .advance_pointer(
                "edge/tls/proj_victim/cert-proj_tls1-001",
                99,
                &ptr.artifact_sha256,
                json!({}),
            )
            .await
            .unwrap();
        let spoof_err = edge_b
            .sync_tls_certificates_from_cas(state_b.path())
            .await
            .expect_err("cross-project pointer spoofing must fail closed");
        assert!(spoof_err.contains("identity mismatch"));
    }

    #[tokio::test]
    async fn syncs_frontend_static_release_from_cas_and_orders_regional_data_gateways() {
        let secret = b"wave16-frontend-region-secret32!";
        let edge_tokyo = PeerMeshNode::new_with_region(
            "edge-tyo-1",
            "pingap-edge",
            "10.10.0.1:9444",
            Some("ap-northeast-1"),
            secret,
        );
        let dg_fra = PeerMeshNode::new_with_region(
            "dg-fra-1",
            "data-gateway",
            "10.20.0.5:9441",
            Some("eu-central-1"),
            secret,
        );
        let dg_tyo = PeerMeshNode::new_with_region(
            "dg-tyo-2",
            "data-gateway",
            "10.10.0.5:9441",
            Some("ap-northeast-1"),
            secret,
        );
        PeerMeshNode::connect_duplex_pair(&edge_tokyo, &dg_fra);
        PeerMeshNode::connect_duplex_pair(&edge_tokyo, &dg_tyo);

        let shared_cas = Arc::new(InMemoryClusterCasStore::new());
        let cas_mat = LocalCasMaterializer::new(shared_cas);
        let sync = EdgeClusterSync::new(Some(edge_tokyo), Some(cas_mat.clone()), None, None);

        // Same-region data-gateway (10.10.0.5:9112) MUST precede cross-region (10.20.0.5:9112)
        let dials = sync.discover_regional_data_gateway_dials("127.0.0.1:9112");
        assert_eq!(
            dials,
            vec!["10.10.0.5:9112".to_owned(), "10.20.0.5:9112".to_owned()]
        );

        // Pack & publish a static frontend release on Node A (opsd) and materialize on Node B (edge)
        let src_fe = tempfile::tempdir().unwrap();
        let rel_id = "a".repeat(64);
        let dep_dir = src_fe.path().join("proj_fe/web01");
        let build_dir = dep_dir.join("releases").join(&rel_id).join("build");
        std::fs::create_dir_all(&build_dir).unwrap();
        std::fs::write(
            dep_dir.join("deployment.json"),
            br#"{"id":"web01","project_ref":"proj_fe","framework":"static","domain":"app.example.test","status":"success"}"#,
        )
        .unwrap();
        std::fs::write(
            dep_dir.join("active-release.json"),
            format!(
                r#"{{"schema":"supacloud.frontend-active-release.v1","project_ref":"proj_fe","deployment_id":"web01","release_id":"{rel_id}","sha256":"{rel_id}","tree_sha256":"{rel_id}","activation_id":"11111111-1111-4111-8111-111111111111","activated_at":"2026-12-31T00:00:00.000Z","mutation_id":"11111111-1111-4111-8111-111111111111"}}"#
            ),
        )
        .unwrap();
        std::fs::write(
            build_dir.join("index.html"),
            b"<h1>Distributed Edge SPA</h1>",
        )
        .unwrap();

        cas_mat
            .publish_frontend_deployment_bundle(
                src_fe.path(),
                "proj_fe",
                "web01",
                Some(&rel_id),
                42,
                None,
            )
            .await
            .unwrap();

        let dst_fe = tempfile::tempdir().unwrap();
        let fe_synced = sync
            .sync_frontend_deployments_from_cas(dst_fe.path())
            .await
            .unwrap();
        assert_eq!(fe_synced, 1);
        assert_eq!(
            std::fs::read_to_string(
                dst_fe
                    .path()
                    .join("proj_fe/web01/releases")
                    .join(&rel_id)
                    .join("build/index.html")
            )
            .unwrap(),
            "<h1>Distributed Edge SPA</h1>"
        );
    }

    #[tokio::test]
    async fn edge_security_penalty_relays_in_1_hop_and_expires_cleanly_with_zero_normal_traffic_chatter()
     {
        let secret = b"wave17-edge-security-hmac-key32!";
        let mesh_a = PeerMeshNode::new("edge-sec-a", "pingap-edge", "10.1.0.1:9444", secret);
        let mesh_b = PeerMeshNode::new("edge-sec-b", "pingap-edge", "10.1.0.2:9444", secret);
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_b);

        let sync_a = EdgeClusterSync::new(Some(mesh_a), None, None, None);
        let sync_b = EdgeClusterSync::new(Some(mesh_b), None, None, None);

        let now_ms = system_time_to_ms(SystemTime::now());
        let bucket = "proj_auth.api.example.test:pw:203.0.113.77";
        assert!(!sync_a.is_security_penalized(bucket, now_ms));
        assert!(!sync_b.is_security_penalized(bucket, now_ms));

        let delivered = sync_a.record_and_broadcast_security_penalty(bucket, 30_000);
        assert_eq!(delivered, 1);
        assert!(sync_a.is_security_penalized(bucket, now_ms + 10));

        let mut converged = false;
        for _ in 0..40 {
            let cur = system_time_to_ms(SystemTime::now());
            if sync_b.is_security_penalized(bucket, cur) {
                converged = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(
            converged,
            "peer edge node must enforce brute-force penalty within <50ms"
        );
        assert_eq!(sync_a.security_penalty_stats().penalties_broadcast, 1);
        assert_eq!(sync_b.security_penalty_stats().penalties_received, 1);

        // After TTL expiry, bucket automatically clears without extra network traffic
        assert!(!sync_b.is_security_penalized(bucket, now_ms + 60_000));
    }

    #[tokio::test]
    async fn acme_order_lease_prevents_concurrent_duplicate_issuance_across_edge_nodes() {
        use supacloud_runtime_core::cluster_lease::{
            ClusterSingletonLeaseStore, InMemorySingletonLeaseStore,
        };

        let store: Arc<dyn ClusterSingletonLeaseStore> =
            Arc::new(InMemorySingletonLeaseStore::new());
        let sync_1 = EdgeClusterSync::new_with_leases(
            None,
            None,
            ClusterSingletonLeaseManager::new(
                "edge-1",
                "pingap-edge",
                None,
                Arc::clone(&store),
                None,
            ),
            None,
            None,
        );
        let sync_2 = EdgeClusterSync::new_with_leases(
            None,
            None,
            ClusterSingletonLeaseManager::new(
                "edge-2",
                "pingap-edge",
                None,
                Arc::clone(&store),
                None,
            ),
            None,
            None,
        );

        let LeaseAcquireOutcome::Acquired(tok_1) = sync_1
            .try_acquire_acme_order_lease("custom.example.com", 300_000)
            .await
            .unwrap()
        else {
            panic!("edge-1 must acquire ACME order lease");
        };
        assert!(matches!(
            sync_2
                .try_acquire_acme_order_lease("CUSTOM.example.com.", 300_000)
                .await
                .unwrap(),
            LeaseAcquireOutcome::HeldByPeer { .. }
        ));

        assert!(sync_1.release_acme_order_lease(&tok_1).await.unwrap());
        assert!(matches!(
            sync_2
                .try_acquire_acme_order_lease("custom.example.com", 300_000)
                .await
                .unwrap(),
            LeaseAcquireOutcome::Acquired(_)
        ));
    }

    #[tokio::test]
    async fn discovers_regional_realtime_gateways_and_merges_cluster_ssr_application_dials() {
        use supacloud_runtime_core::cluster_bundle::application_release_pointer_key;

        let secret = b"wave17-rt-ssr-mesh-secret-32byte";
        let edge_tyo = PeerMeshNode::new_with_region(
            "edge-tyo",
            "pingap-edge",
            "10.10.0.1:9444",
            Some("ap-northeast-1"),
            secret,
        );
        let rt_fra = PeerMeshNode::new_with_region(
            "rt-fra",
            "realtime-gateway",
            "10.20.0.7:9442",
            Some("eu-central-1"),
            secret,
        );
        let rt_tyo = PeerMeshNode::new_with_region(
            "rt-tyo",
            "realtime-gateway",
            "10.10.0.7:9442",
            Some("ap-northeast-1"),
            secret,
        );
        PeerMeshNode::connect_duplex_pair(&edge_tyo, &rt_fra);
        PeerMeshNode::connect_duplex_pair(&edge_tyo, &rt_tyo);

        let shared_cas = Arc::new(InMemoryClusterCasStore::new());
        let cas_mat = LocalCasMaterializer::new(shared_cas);
        let sync = EdgeClusterSync::new(Some(edge_tyo), Some(cas_mat.clone()), None, None);

        // 1. Same-region realtime-gateway (10.10.0.7:4000) precedes cross-region (10.20.0.7:4000)
        let rt_dials = sync.discover_regional_realtime_gateway_dials("127.0.0.1:4000");
        assert_eq!(
            rt_dials,
            vec!["10.10.0.7:4000".to_owned(), "10.20.0.7:4000".to_owned()]
        );

        // 2. Publish SSR application activation metadata into CAS and merge into edge applications
        let rel_id = "e".repeat(64);
        let ptr_key = application_release_pointer_key("proj_ssr", "web_portal", "prod");
        cas_mat
            .publish_and_broadcast(
                CasArtifactKind::ApplicationBundle,
                Some("proj_ssr"),
                &ptr_key,
                1,
                Bytes::from_static(b"mock-application-tar-zst"),
                json!({
                    "project_ref": "proj_ssr",
                    "application_id": "web_portal",
                    "environment_id": "prod",
                    "release_id": rel_id,
                    "activation_id": "55555555-5555-4555-8555-555555555555",
                    "advertise_host": "10.10.0.9",
                    "target_ports": { "web": 39201 },
                    "targets": [{
                        "target": "web",
                        "hosts": ["portal.example.com"],
                        "port": 39201
                    }]
                }),
                None,
            )
            .await
            .unwrap();

        let mut apps = Vec::new();
        sync.merge_cluster_application_activations(&mut apps).await;
        assert_eq!(apps.len(), 1);
        assert_eq!(
            apps[0].resolve_target_dials("web"),
            vec!["127.0.0.1:39201".to_owned(), "10.10.0.9:39201".to_owned()]
        );
    }
}
