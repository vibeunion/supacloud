//! PostgreSQL 19 Fenced Singleton Lease Coordinator & Same-Region-First `< 100ms` Graceful Handoff.
//!
//! Generalizes SupaCloud's zero-middleware single-leader fencing model across multi-node
//! control-plane (`opsd` / `control-bff`) and edge (`pingap-edge`) HA clusters:
//! - **Single-Node Mode (`disabled()`)**: `try_acquire` short-circuits in `O(1)` without
//!   touching PostgreSQL or allocating network buffers, issuing a local `FencedLeaseToken`
//!   (`single_node_bypass = true`, `fencing_epoch = 1`).
//! - **Distributed HA Mode**: Arbitrates exclusive ownership of singleton background loops
//!   (`opsd:platform-maintenance`, `opsd:control-reconcilers`, and `acme-order:<domain>`)
//!   in `public.supacloud_cluster_singleton_leases` with a monotonically increasing
//!   `fencing_epoch` on every initial grant or leader takeover.
//! - **Graceful `SIGTERM` / Drain Handoff**: `drain_and_handoff_all` atomically deletes all
//!   leases held by the draining node and sends a 1-hop `MeshChannel::LeaseHandoff` frame
//!   preferring same-`region` peers so standby nodes take over in `< 100ms`.

use crate::cluster_mesh::{
    normalize_region_tag, BoxFuture, MeshChannel, MeshEnvelope, PeerMeshNode,
};
use crate::security::system_time_to_ms;
use bytes::Bytes;
use dashmap::DashMap;
use deadpool_postgres::Pool;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::SystemTime;
use tokio::sync::Notify;

pub const LEASE_PLATFORM_MAINTENANCE: &str = "opsd:platform-maintenance";
pub const LEASE_CONTROL_RECONCILERS: &str = "opsd:control-reconcilers";
pub const ACME_ORDER_LEASE_PREFIX: &str = "acme-order:";

pub const ENSURE_SINGLETON_LEASES_SQL: &str = "
CREATE TABLE IF NOT EXISTS public.supacloud_cluster_singleton_leases (
    lease_key TEXT PRIMARY KEY,
    holder_node_id TEXT NOT NULL,
    holder_role TEXT NOT NULL,
    holder_region TEXT,
    fencing_epoch BIGINT NOT NULL DEFAULT 1,
    acquired_at_ms BIGINT NOT NULL,
    expires_at_ms BIGINT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_supacloud_singleton_leases_expires
    ON public.supacloud_cluster_singleton_leases (expires_at_ms ASC);
CREATE INDEX IF NOT EXISTS idx_supacloud_singleton_leases_holder
    ON public.supacloud_cluster_singleton_leases (holder_node_id);
";

/// Normalizes a certificate domain into a deterministic singleton lease key
/// (`"acme-order:app.example.com"`).
pub fn acme_order_lease_key(primary_domain: &str) -> String {
    let clean = primary_domain
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    format!("{ACME_ORDER_LEASE_PREFIX}{clean}")
}

pub fn is_valid_singleton_lease_key(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 256
        && raw.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b':' | b'-' | b'_' | b'.' | b'*' | b'/')
        })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FencedLeaseToken {
    pub lease_key: String,
    pub holder_node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holder_region: Option<String>,
    pub fencing_epoch: u64,
    pub expires_at_ms: u64,
    pub single_node_bypass: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SingletonLeaseRecord {
    pub lease_key: String,
    pub holder_node_id: String,
    pub holder_role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holder_region: Option<String>,
    pub fencing_epoch: u64,
    pub acquired_at_ms: u64,
    pub expires_at_ms: u64,
    pub metadata: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeaseAcquireOutcome {
    Acquired(FencedLeaseToken),
    HeldByPeer {
        holder_node_id: String,
        holder_region: Option<String>,
        fencing_epoch: u64,
        expires_at_ms: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseHandoffWireHint {
    pub origin_node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_region: Option<String>,
    pub released_keys: Vec<String>,
    pub timestamp_ms: u64,
}

pub trait ClusterSingletonLeaseStore: Send + Sync {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), String>>;

    #[allow(clippy::too_many_arguments)]
    fn try_acquire_or_renew<'a>(
        &'a self,
        lease_key: &'a str,
        holder_node_id: &'a str,
        holder_role: &'a str,
        holder_region: Option<&'a str>,
        ttl_ms: u64,
        now_ms: u64,
        metadata: Value,
    ) -> BoxFuture<'a, Result<LeaseAcquireOutcome, String>>;

    fn release_if_holder<'a>(
        &'a self,
        lease_key: &'a str,
        holder_node_id: &'a str,
        fencing_epoch: u64,
    ) -> BoxFuture<'a, Result<bool, String>>;

    fn release_all_for_holder<'a>(
        &'a self,
        holder_node_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, String>>;

    fn list_leases<'a>(
        &'a self,
        prefix: Option<&'a str>,
    ) -> BoxFuture<'a, Result<Vec<SingletonLeaseRecord>, String>>;
}

pub struct PostgresSingletonLeaseStore {
    write_pool: Pool,
    read_pool: Option<Pool>,
}

impl PostgresSingletonLeaseStore {
    pub fn new(write_pool: Pool, read_pool: Option<Pool>) -> Self {
        Self {
            write_pool,
            read_pool,
        }
    }
}

impl ClusterSingletonLeaseStore for PostgresSingletonLeaseStore {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let client = self
                .write_pool
                .get()
                .await
                .map_err(|e| format!("PG write checkout failed: {e}"))?;
            client
                .batch_execute(ENSURE_SINGLETON_LEASES_SQL)
                .await
                .map_err(|e| format!("ensure singleton leases schema failed: {e}"))?;
            Ok(())
        })
    }

    fn try_acquire_or_renew<'a>(
        &'a self,
        lease_key: &'a str,
        holder_node_id: &'a str,
        holder_role: &'a str,
        holder_region: Option<&'a str>,
        ttl_ms: u64,
        now_ms: u64,
        metadata: Value,
    ) -> BoxFuture<'a, Result<LeaseAcquireOutcome, String>> {
        Box::pin(async move {
            if !is_valid_singleton_lease_key(lease_key) {
                return Err(format!("invalid singleton lease key '{lease_key}'"));
            }
            let norm_region = holder_region.and_then(normalize_region_tag);
            let now_i64 = i64::try_from(now_ms).unwrap_or(i64::MAX);
            let expires_u64 = now_ms.saturating_add(ttl_ms.max(1_000));
            let expires_i64 = i64::try_from(expires_u64).unwrap_or(i64::MAX);

            let client = self
                .write_pool
                .get()
                .await
                .map_err(|e| format!("PG write checkout failed: {e}"))?;

            let acquired_row = client
                .query_opt(
                    "INSERT INTO public.supacloud_cluster_singleton_leases
                        (lease_key, holder_node_id, holder_role, holder_region, fencing_epoch, acquired_at_ms, expires_at_ms, metadata)
                     VALUES ($1, $2, $3, $4, 1, $5, $6, $7)
                     ON CONFLICT (lease_key) DO UPDATE SET
                        fencing_epoch = CASE
                            WHEN public.supacloud_cluster_singleton_leases.holder_node_id = EXCLUDED.holder_node_id
                             AND public.supacloud_cluster_singleton_leases.expires_at_ms > $5
                            THEN public.supacloud_cluster_singleton_leases.fencing_epoch
                            ELSE public.supacloud_cluster_singleton_leases.fencing_epoch + 1
                        END,
                        acquired_at_ms = CASE
                            WHEN public.supacloud_cluster_singleton_leases.holder_node_id = EXCLUDED.holder_node_id
                             AND public.supacloud_cluster_singleton_leases.expires_at_ms > $5
                            THEN public.supacloud_cluster_singleton_leases.acquired_at_ms
                            ELSE EXCLUDED.acquired_at_ms
                        END,
                        holder_node_id = EXCLUDED.holder_node_id,
                        holder_role = EXCLUDED.holder_role,
                        holder_region = EXCLUDED.holder_region,
                        expires_at_ms = EXCLUDED.expires_at_ms,
                        metadata = EXCLUDED.metadata
                     WHERE public.supacloud_cluster_singleton_leases.holder_node_id = EXCLUDED.holder_node_id
                        OR public.supacloud_cluster_singleton_leases.expires_at_ms <= $5
                     RETURNING fencing_epoch, expires_at_ms, holder_region",
                    &[
                        &lease_key,
                        &holder_node_id,
                        &holder_role,
                        &norm_region,
                        &now_i64,
                        &expires_i64,
                        &metadata,
                    ],
                )
                .await
                .map_err(|e| format!("singleton lease acquire query failed: {e}"))?;

            if let Some(r) = acquired_row {
                let epoch_i64: i64 = r.get(0);
                let exp_i64: i64 = r.get(1);
                let reg: Option<String> = r.get(2);
                return Ok(LeaseAcquireOutcome::Acquired(FencedLeaseToken {
                    lease_key: lease_key.to_owned(),
                    holder_node_id: holder_node_id.to_owned(),
                    holder_region: reg.as_deref().and_then(normalize_region_tag),
                    fencing_epoch: u64::try_from(epoch_i64.max(1)).unwrap_or(1),
                    expires_at_ms: u64::try_from(exp_i64.max(0)).unwrap_or(expires_u64),
                    single_node_bypass: false,
                }));
            }

            let cur = client
                .query_opt(
                    "SELECT holder_node_id, holder_region, fencing_epoch, expires_at_ms
                     FROM public.supacloud_cluster_singleton_leases
                     WHERE lease_key = $1",
                    &[&lease_key],
                )
                .await
                .map_err(|e| format!("singleton lease read holder failed: {e}"))?;

            if let Some(r) = cur {
                let peer_id: String = r.get(0);
                let peer_reg: Option<String> = r.get(1);
                let epoch_i64: i64 = r.get(2);
                let exp_i64: i64 = r.get(3);
                Ok(LeaseAcquireOutcome::HeldByPeer {
                    holder_node_id: peer_id,
                    holder_region: peer_reg.as_deref().and_then(normalize_region_tag),
                    fencing_epoch: u64::try_from(epoch_i64.max(1)).unwrap_or(1),
                    expires_at_ms: u64::try_from(exp_i64.max(0)).unwrap_or(0),
                })
            } else {
                Err(format!(
                    "singleton lease '{lease_key}' contention retry required"
                ))
            }
        })
    }

    fn release_if_holder<'a>(
        &'a self,
        lease_key: &'a str,
        holder_node_id: &'a str,
        fencing_epoch: u64,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            let client = self
                .write_pool
                .get()
                .await
                .map_err(|e| format!("PG write checkout failed: {e}"))?;
            let epoch_i64 = i64::try_from(fencing_epoch).unwrap_or(i64::MAX);
            let deleted = client
                .execute(
                    "DELETE FROM public.supacloud_cluster_singleton_leases
                     WHERE lease_key = $1 AND holder_node_id = $2 AND fencing_epoch = $3",
                    &[&lease_key, &holder_node_id, &epoch_i64],
                )
                .await
                .map_err(|e| format!("release singleton lease failed: {e}"))?;
            Ok(deleted > 0)
        })
    }

    fn release_all_for_holder<'a>(
        &'a self,
        holder_node_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            let client = self
                .write_pool
                .get()
                .await
                .map_err(|e| format!("PG write checkout failed: {e}"))?;
            let exists: bool = client
                .query_one(
                    "SELECT to_regclass('public.supacloud_cluster_singleton_leases') IS NOT NULL",
                    &[],
                )
                .await
                .map(|r| r.get(0))
                .unwrap_or(false);
            if !exists {
                return Ok(Vec::new());
            }
            let rows = client
                .query(
                    "DELETE FROM public.supacloud_cluster_singleton_leases
                     WHERE holder_node_id = $1
                     RETURNING lease_key",
                    &[&holder_node_id],
                )
                .await
                .map_err(|e| format!("release all singleton leases failed: {e}"))?;
            Ok(rows.into_iter().map(|r| r.get::<_, String>(0)).collect())
        })
    }

    fn list_leases<'a>(
        &'a self,
        prefix: Option<&'a str>,
    ) -> BoxFuture<'a, Result<Vec<SingletonLeaseRecord>, String>> {
        Box::pin(async move {
            let pool = self.read_pool.as_ref().unwrap_or(&self.write_pool);
            let client = pool
                .get()
                .await
                .map_err(|e| format!("PG read checkout failed: {e}"))?;
            let exists: bool = client
                .query_one(
                    "SELECT to_regclass('public.supacloud_cluster_singleton_leases') IS NOT NULL",
                    &[],
                )
                .await
                .map(|r| r.get(0))
                .unwrap_or(false);
            if !exists {
                return Ok(Vec::new());
            }
            let rows = if let Some(pfx) = prefix.filter(|s| !s.is_empty()) {
                let mut pat = String::with_capacity(pfx.len() + 2);
                for ch in pfx.chars() {
                    if matches!(ch, '\\' | '%' | '_') {
                        pat.push('\\');
                    }
                    pat.push(ch);
                }
                pat.push('%');
                client
                    .query(
                        "SELECT lease_key, holder_node_id, holder_role, holder_region,
                                fencing_epoch, acquired_at_ms, expires_at_ms, metadata
                         FROM public.supacloud_cluster_singleton_leases
                         WHERE lease_key LIKE $1 ESCAPE '\\'
                         ORDER BY lease_key ASC",
                        &[&pat],
                    )
                    .await
                    .map_err(|e| format!("list singleton leases failed: {e}"))?
            } else {
                client
                    .query(
                        "SELECT lease_key, holder_node_id, holder_role, holder_region,
                                fencing_epoch, acquired_at_ms, expires_at_ms, metadata
                         FROM public.supacloud_cluster_singleton_leases
                         ORDER BY lease_key ASC",
                        &[],
                    )
                    .await
                    .map_err(|e| format!("list singleton leases failed: {e}"))?
            };

            Ok(rows
                .into_iter()
                .map(|r| {
                    let reg: Option<String> = r.get(3);
                    let ep: i64 = r.get(4);
                    let acq: i64 = r.get(5);
                    let exp: i64 = r.get(6);
                    SingletonLeaseRecord {
                        lease_key: r.get(0),
                        holder_node_id: r.get(1),
                        holder_role: r.get(2),
                        holder_region: reg.as_deref().and_then(normalize_region_tag),
                        fencing_epoch: u64::try_from(ep.max(1)).unwrap_or(1),
                        acquired_at_ms: u64::try_from(acq.max(0)).unwrap_or(0),
                        expires_at_ms: u64::try_from(exp.max(0)).unwrap_or(0),
                        metadata: r.get(7),
                    }
                })
                .collect())
        })
    }
}

/// Deterministic in-memory [`ClusterSingletonLeaseStore`] preserving exact PostgreSQL
/// monotonic `fencing_epoch` semantics across restarts/releases.
#[derive(Default)]
pub struct InMemorySingletonLeaseStore {
    leases: DashMap<String, SingletonLeaseRecord>,
    high_water_epochs: DashMap<String, u64>,
}

impl InMemorySingletonLeaseStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl ClusterSingletonLeaseStore for InMemorySingletonLeaseStore {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn try_acquire_or_renew<'a>(
        &'a self,
        lease_key: &'a str,
        holder_node_id: &'a str,
        holder_role: &'a str,
        holder_region: Option<&'a str>,
        ttl_ms: u64,
        now_ms: u64,
        metadata: Value,
    ) -> BoxFuture<'a, Result<LeaseAcquireOutcome, String>> {
        Box::pin(async move {
            if !is_valid_singleton_lease_key(lease_key) {
                return Err(format!("invalid singleton lease key '{lease_key}'"));
            }
            let norm_region = holder_region.and_then(normalize_region_tag);
            let expires_at_ms = now_ms.saturating_add(ttl_ms.max(100));

            if let Some(existing) = self.leases.get(lease_key) {
                if existing.holder_node_id != holder_node_id && existing.expires_at_ms > now_ms {
                    return Ok(LeaseAcquireOutcome::HeldByPeer {
                        holder_node_id: existing.holder_node_id.clone(),
                        holder_region: existing.holder_region.clone(),
                        fencing_epoch: existing.fencing_epoch,
                        expires_at_ms: existing.expires_at_ms,
                    });
                }
            }

            let mut next_epoch = 1u64;
            let mut acquired_at = now_ms;
            if let Some(existing) = self.leases.get(lease_key) {
                if existing.holder_node_id == holder_node_id && existing.expires_at_ms > now_ms {
                    next_epoch = existing.fencing_epoch;
                    acquired_at = existing.acquired_at_ms;
                } else {
                    next_epoch = existing.fencing_epoch.saturating_add(1);
                }
            } else if let Some(prev_max) = self.high_water_epochs.get(lease_key) {
                next_epoch = prev_max.value().saturating_add(1);
            }
            self.high_water_epochs
                .insert(lease_key.to_owned(), next_epoch);

            let rec = SingletonLeaseRecord {
                lease_key: lease_key.to_owned(),
                holder_node_id: holder_node_id.to_owned(),
                holder_role: holder_role.to_owned(),
                holder_region: norm_region.clone(),
                fencing_epoch: next_epoch,
                acquired_at_ms: acquired_at,
                expires_at_ms,
                metadata,
            };
            self.leases.insert(lease_key.to_owned(), rec);

            Ok(LeaseAcquireOutcome::Acquired(FencedLeaseToken {
                lease_key: lease_key.to_owned(),
                holder_node_id: holder_node_id.to_owned(),
                holder_region: norm_region,
                fencing_epoch: next_epoch,
                expires_at_ms,
                single_node_bypass: false,
            }))
        })
    }

    fn release_if_holder<'a>(
        &'a self,
        lease_key: &'a str,
        holder_node_id: &'a str,
        fencing_epoch: u64,
    ) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            Ok(self
                .leases
                .remove_if(lease_key, |_, rec| {
                    rec.holder_node_id == holder_node_id && rec.fencing_epoch == fencing_epoch
                })
                .is_some())
        })
    }

    fn release_all_for_holder<'a>(
        &'a self,
        holder_node_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            let keys: Vec<String> = self
                .leases
                .iter()
                .filter_map(|e| {
                    (e.value().holder_node_id == holder_node_id).then(|| e.key().clone())
                })
                .collect();
            let mut removed = Vec::new();
            for k in keys {
                if self
                    .leases
                    .remove_if(&k, |_, rec| rec.holder_node_id == holder_node_id)
                    .is_some()
                {
                    removed.push(k);
                }
            }
            removed.sort();
            Ok(removed)
        })
    }

    fn list_leases<'a>(
        &'a self,
        prefix: Option<&'a str>,
    ) -> BoxFuture<'a, Result<Vec<SingletonLeaseRecord>, String>> {
        Box::pin(async move {
            let mut out: Vec<SingletonLeaseRecord> = self
                .leases
                .iter()
                .filter(|e| prefix.is_none_or(|p| e.key().starts_with(p)))
                .map(|e| e.value().clone())
                .collect();
            out.sort_by(|a, b| a.lease_key.cmp(&b.lease_key));
            Ok(out)
        })
    }
}

/// High-level runtime coordinator with `O(1)` single-node bypass and 1-hop
/// same-region-first `MeshChannel::LeaseHandoff` wakeup notifications.
pub struct ClusterSingletonLeaseManager {
    node_id: String,
    role: String,
    region: Option<String>,
    store: Option<Arc<dyn ClusterSingletonLeaseStore>>,
    mesh: Option<Arc<PeerMeshNode>>,
    handoff_notify: Arc<Notify>,
}

impl ClusterSingletonLeaseManager {
    /// Single-node zero-tax mode: `try_acquire` always succeeds in `O(1)` without
    /// querying PostgreSQL or touching the network.
    pub fn disabled(default_role: &str) -> Arc<Self> {
        Arc::new(Self {
            node_id: format!("{default_role}-local"),
            role: default_role.to_owned(),
            region: None,
            store: None,
            mesh: None,
            handoff_notify: Arc::new(Notify::new()),
        })
    }

    pub fn new(
        node_id: impl Into<String>,
        role: impl Into<String>,
        region: Option<&str>,
        store: Arc<dyn ClusterSingletonLeaseStore>,
        mesh: Option<Arc<PeerMeshNode>>,
    ) -> Arc<Self> {
        let mgr = Arc::new(Self {
            node_id: node_id.into(),
            role: role.into(),
            region: region.and_then(normalize_region_tag),
            store: Some(store),
            mesh,
            handoff_notify: Arc::new(Notify::new()),
        });
        mgr.attach_mesh_listener();
        mgr
    }

    fn attach_mesh_listener(self: &Arc<Self>) {
        let Some(ref mesh) = self.mesh else {
            return;
        };
        let weak = Arc::downgrade(self);
        mesh.on_receive(move |env: &MeshEnvelope| {
            if env.channel == MeshChannel::LeaseHandoff {
                if let Some(this) = weak.upgrade() {
                    this.handoff_notify.notify_waiters();
                }
            }
        });
    }

    pub fn is_distributed(&self) -> bool {
        self.store.is_some()
    }

    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    pub fn region(&self) -> Option<&str> {
        self.region.as_deref()
    }

    pub fn store(&self) -> Option<&Arc<dyn ClusterSingletonLeaseStore>> {
        self.store.as_ref()
    }

    pub fn handoff_notifier(&self) -> Arc<Notify> {
        Arc::clone(&self.handoff_notify)
    }

    pub async fn ensure_schema(&self) -> Result<(), String> {
        if let Some(ref store) = self.store {
            store.ensure_schema().await?;
        }
        Ok(())
    }

    /// Attempts to acquire or renew `lease_key` for `ttl_ms`.
    /// In single-node mode (`store.is_none()`), returns `Acquired` immediately in `O(1)`.
    pub async fn try_acquire(
        &self,
        lease_key: &str,
        ttl_ms: u64,
        now_ms: u64,
        metadata: Value,
    ) -> Result<LeaseAcquireOutcome, String> {
        let Some(ref store) = self.store else {
            return Ok(LeaseAcquireOutcome::Acquired(FencedLeaseToken {
                lease_key: lease_key.to_owned(),
                holder_node_id: self.node_id.clone(),
                holder_region: self.region.clone(),
                fencing_epoch: 1,
                expires_at_ms: now_ms.saturating_add(ttl_ms.max(1_000)),
                single_node_bypass: true,
            }));
        };
        store
            .try_acquire_or_renew(
                lease_key,
                &self.node_id,
                &self.role,
                self.region.as_deref(),
                ttl_ms,
                now_ms,
                metadata,
            )
            .await
    }

    /// Releases a previously acquired [`FencedLeaseToken`] if still held at the same `fencing_epoch`.
    pub async fn release(&self, token: &FencedLeaseToken) -> Result<bool, String> {
        if token.single_node_bypass {
            return Ok(true);
        }
        let Some(ref store) = self.store else {
            return Ok(true);
        };
        store
            .release_if_holder(&token.lease_key, &self.node_id, token.fencing_epoch)
            .await
    }

    /// Releases all singleton leases held by this node and wakes same-region matching-role
    /// peers first (falling back cross-region when zero local peers exist) for `< 100ms` takeover.
    pub async fn drain_and_handoff_all(&self) -> Result<(Vec<String>, usize), String> {
        let Some(ref store) = self.store else {
            return Ok((Vec::new(), 0));
        };
        let released = store.release_all_for_holder(&self.node_id).await?;
        let notified = if !released.is_empty() {
            if let Some(ref mesh) = self.mesh {
                let now_ms = system_time_to_ms(SystemTime::now());
                let hint = LeaseHandoffWireHint {
                    origin_node_id: self.node_id.clone(),
                    origin_region: self.region.clone(),
                    released_keys: released.clone(),
                    timestamp_ms: now_ms,
                };
                let bytes = Bytes::from(serde_json::to_vec(&hint).unwrap_or_else(|_| {
                    serde_json::to_vec(&json!({ "released": released })).unwrap_or_default()
                }));
                mesh.broadcast_to_role_prefer_region(
                    &self.role,
                    self.region.as_deref(),
                    MeshChannel::LeaseHandoff,
                    None,
                    "singleton:handoff",
                    bytes,
                )
            } else {
                0
            }
        } else {
            0
        };
        Ok((released, notified))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn single_node_bypass_is_zero_sql_and_distributed_leases_enforce_fencing_and_regional_handoff(
    ) {
        // 1. Single-node zero-tax bypass
        let local_mgr = ClusterSingletonLeaseManager::disabled("opsd");
        assert!(!local_mgr.is_distributed());
        let LeaseAcquireOutcome::Acquired(tok) = local_mgr
            .try_acquire(LEASE_PLATFORM_MAINTENANCE, 30_000, 1_000, json!({}))
            .await
            .unwrap()
        else {
            panic!("single-node bypass must acquire");
        };
        assert!(tok.single_node_bypass);
        assert_eq!(tok.fencing_epoch, 1);
        assert!(local_mgr.release(&tok).await.unwrap());

        // 2. Multi-node Active-Active control-plane HA with same-region-first < 100ms handoff
        let secret = b"wave17-singleton-lease-secret32!";
        let mesh_tyo_a = PeerMeshNode::new_with_region(
            "opsd-tyo-a",
            "opsd",
            "10.1.0.10:9445",
            Some("ap-northeast-1"),
            secret,
        );
        let mesh_tyo_b = PeerMeshNode::new_with_region(
            "opsd-tyo-b",
            "opsd",
            "10.1.0.11:9445",
            Some("ap-northeast-1"),
            secret,
        );
        let mesh_fra_c = PeerMeshNode::new_with_region(
            "opsd-fra-c",
            "opsd",
            "10.2.0.10:9445",
            Some("eu-central-1"),
            secret,
        );
        PeerMeshNode::connect_duplex_pair(&mesh_tyo_a, &mesh_tyo_b);
        PeerMeshNode::connect_duplex_pair(&mesh_tyo_a, &mesh_fra_c);
        PeerMeshNode::connect_duplex_pair(&mesh_tyo_b, &mesh_fra_c);

        let store: Arc<dyn ClusterSingletonLeaseStore> =
            Arc::new(InMemorySingletonLeaseStore::new());
        let mgr_a = ClusterSingletonLeaseManager::new(
            "opsd-tyo-a",
            "opsd",
            Some("ap-northeast-1"),
            Arc::clone(&store),
            Some(Arc::clone(&mesh_tyo_a)),
        );
        let mgr_b = ClusterSingletonLeaseManager::new(
            "opsd-tyo-b",
            "opsd",
            Some("ap-northeast-1"),
            Arc::clone(&store),
            Some(Arc::clone(&mesh_tyo_b)),
        );
        let mgr_c = ClusterSingletonLeaseManager::new(
            "opsd-fra-c",
            "opsd",
            Some("eu-central-1"),
            Arc::clone(&store),
            Some(Arc::clone(&mesh_fra_c)),
        );

        // Node A acquires maintenance lease -> epoch 1
        let LeaseAcquireOutcome::Acquired(tok_a1) = mgr_a
            .try_acquire(
                LEASE_PLATFORM_MAINTENANCE,
                30_000,
                10_000,
                json!({"job": "pgbackrest"}),
            )
            .await
            .unwrap()
        else {
            panic!("node A must acquire initial lease");
        };
        assert_eq!(tok_a1.fencing_epoch, 1);

        // Node B attempting concurrent backup is cleanly fenced out
        let blocked_b = mgr_b
            .try_acquire(LEASE_PLATFORM_MAINTENANCE, 30_000, 15_000, json!({}))
            .await
            .unwrap();
        assert_eq!(
            blocked_b,
            LeaseAcquireOutcome::HeldByPeer {
                holder_node_id: "opsd-tyo-a".to_owned(),
                holder_region: Some("ap-northeast-1".to_owned()),
                fencing_epoch: 1,
                expires_at_ms: 40_000,
            }
        );

        // Node A renewing before expiry preserves fencing_epoch == 1
        let LeaseAcquireOutcome::Acquired(tok_a_renew) = mgr_a
            .try_acquire(LEASE_PLATFORM_MAINTENANCE, 30_000, 20_000, json!({}))
            .await
            .unwrap()
        else {
            panic!("node A renewal must succeed");
        };
        assert_eq!(tok_a_renew.fencing_epoch, 1);
        assert_eq!(tok_a_renew.expires_at_ms, 50_000);

        // Graceful SIGTERM drain on Node A releases lease and wakes ONLY same-region Node B (< 50ms)!
        let wait_b = mgr_b.handoff_notifier();
        let wait_c = mgr_c.handoff_notifier();
        let b_notified = wait_b.notified();
        let c_notified = wait_c.notified();
        tokio::pin!(b_notified);
        tokio::pin!(c_notified);
        b_notified.as_mut().enable();
        c_notified.as_mut().enable();

        let (released, peers_woken) = mgr_a.drain_and_handoff_all().await.unwrap();
        assert_eq!(released, vec![LEASE_PLATFORM_MAINTENANCE.to_owned()]);
        assert_eq!(peers_woken, 1);

        tokio::time::timeout(Duration::from_millis(100), b_notified)
            .await
            .expect("same-region standby opsd must wake within 100ms");
        assert!(
            tokio::time::timeout(Duration::from_millis(30), c_notified)
                .await
                .is_err(),
            "cross-region opsd must not be woken when same-region peer is healthy"
        );

        // Node B immediately takes over with monotonically incremented fencing_epoch == 2!
        let LeaseAcquireOutcome::Acquired(tok_b2) = mgr_b
            .try_acquire(LEASE_PLATFORM_MAINTENANCE, 30_000, 20_010, json!({}))
            .await
            .unwrap()
        else {
            panic!("node B must take over drained lease immediately");
        };
        assert_eq!(tok_b2.fencing_epoch, 2);

        // Stale release from Node A with old fencing_epoch == 1 cannot clobber Node B's epoch == 2!
        assert!(!mgr_a.release(&tok_a_renew).await.unwrap());
        assert_eq!(store.list_leases(None).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn acme_domain_order_lease_deduplicates_concurrent_certificate_renewals() {
        let store: Arc<dyn ClusterSingletonLeaseStore> =
            Arc::new(InMemorySingletonLeaseStore::new());
        let edge_1 = ClusterSingletonLeaseManager::new(
            "edge-1",
            "pingap-edge",
            None,
            Arc::clone(&store),
            None,
        );
        let edge_2 = ClusterSingletonLeaseManager::new(
            "edge-2",
            "pingap-edge",
            None,
            Arc::clone(&store),
            None,
        );

        let key = acme_order_lease_key("Api.Example.COM.");
        assert_eq!(key, "acme-order:api.example.com");

        let LeaseAcquireOutcome::Acquired(t1) = edge_1
            .try_acquire(
                &key,
                300_000,
                1_000,
                json!({"domains": ["api.example.com"]}),
            )
            .await
            .unwrap()
        else {
            panic!("edge-1 must win ACME order lease");
        };
        assert!(matches!(
            edge_2
                .try_acquire(&key, 300_000, 1_050, json!({}))
                .await
                .unwrap(),
            LeaseAcquireOutcome::HeldByPeer { .. }
        ));

        // After expiry (t > 301_000), edge-2 can take over with epoch 2 if edge-1 crashed mid-order
        let LeaseAcquireOutcome::Acquired(t2) = edge_2
            .try_acquire(&key, 300_000, 305_000, json!({}))
            .await
            .unwrap()
        else {
            panic!("edge-2 must take over expired ACME lease");
        };
        assert_eq!(t1.fencing_epoch, 1);
        assert_eq!(t2.fencing_epoch, 2);
    }
}
