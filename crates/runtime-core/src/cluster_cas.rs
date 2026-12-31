//! PostgreSQL 19 Replica-Friendly CAS Artifact & Signed Snapshot Sync.
//!
//! Eliminates shared POSIX/NFS volume requirements across distributed SupaCloud
//! nodes while preserving 100% single-node local filesystem performance:
//! - Stores signed `DataPlaneSnapshot` manifests, Edge Function `.tar.zst` bundles,
//!   and frontend release archives in `public.supacloud_cluster_artifacts` keyed by
//!   `SHA-256`, with monotonic generation pointers in `public.supacloud_cluster_pointers`.
//! - Pulls artifacts from the nearest PostgreSQL read replica (`read_replica_pool`)
//!   with automatic fallback to `write_pool` when a sub-millisecond [`PeerMeshNode`]
//!   wakeup arrives ahead of replica WAL replay.
//! - Verifies `ring::digest::SHA256` fail-closed before atomically materializing
//!   files into the local disk cache directory.

use crate::cluster_mesh::{BoxFuture, MeshChannel, PeerMeshNode};
use crate::security::system_time_to_ms;
use bytes::Bytes;
use dashmap::DashMap;
use deadpool_postgres::Pool;
use ring::digest;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use uuid::Uuid;

/// Maximum artifact size stored in PostgreSQL CAS (`64 MiB`), comfortably covering
/// signed data-plane snapshots, zero-eval Edge Function bundles, and compressed static assets.
pub const MAX_CAS_ARTIFACT_BYTES: usize = 64 * 1024 * 1024;

pub const SNAPSHOT_POINTER_KEY: &str = "global:data_plane_snapshot";

pub const ENSURE_CLUSTER_CAS_SQL: &str = "
CREATE TABLE IF NOT EXISTS public.supacloud_cluster_artifacts (
    artifact_sha256 TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    project_ref TEXT,
    size_bytes BIGINT NOT NULL,
    content BYTEA NOT NULL,
    created_at_ms BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_supacloud_cluster_artifacts_project_kind
    ON public.supacloud_cluster_artifacts (project_ref, kind);

CREATE TABLE IF NOT EXISTS public.supacloud_cluster_pointers (
    pointer_key TEXT PRIMARY KEY,
    generation BIGINT NOT NULL,
    artifact_sha256 TEXT NOT NULL REFERENCES public.supacloud_cluster_artifacts(artifact_sha256),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at_ms BIGINT NOT NULL
);
";

pub fn compute_sha256_hex(bytes: &[u8]) -> String {
    hex::encode(digest::digest(&digest::SHA256, bytes).as_ref())
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CasArtifactKind {
    DataPlaneSnapshot,
    FunctionBundle,
    FrontendBundle,
    ApplicationBundle,
    EdgeTlsBundle,
    GatewayConfig,
    Custom(String),
}

impl CasArtifactKind {
    pub fn as_str(&self) -> &str {
        match self {
            Self::DataPlaneSnapshot => "data_plane_snapshot",
            Self::FunctionBundle => "function_bundle",
            Self::FrontendBundle => "frontend_bundle",
            Self::ApplicationBundle => "application_bundle",
            Self::EdgeTlsBundle => "edge_tls_bundle",
            Self::GatewayConfig => "gateway_config",
            Self::Custom(s) => s.as_str(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClusterPointerRecord {
    pub pointer_key: String,
    pub generation: u64,
    pub artifact_sha256: String,
    pub metadata: Value,
    pub updated_at_ms: u64,
}

/// Default 24-hour grace window before unreferenced CAS blobs become eligible for GC,
/// protecting newly staged artifacts that have not yet been linked by `advance_pointer`.
pub const DEFAULT_CAS_GC_MIN_AGE_MS: u64 = 24 * 60 * 60 * 1_000;
/// Default 5-minute TTL before dead `supacloud_cluster_nodes` rows are swept.
pub const DEFAULT_STALE_NODE_GC_TTL_MS: u64 = 5 * 60 * 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CasGcPolicy {
    pub min_age_ms: u64,
    pub stale_node_ttl_ms: u64,
}

impl Default for CasGcPolicy {
    fn default() -> Self {
        Self {
            min_age_ms: DEFAULT_CAS_GC_MIN_AGE_MS,
            stale_node_ttl_ms: DEFAULT_STALE_NODE_GC_TTL_MS,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CasGcReport {
    pub deleted_artifacts: u64,
    pub reclaimed_bytes: u64,
    pub deleted_stale_nodes: u64,
    pub deleted_expired_slot_leases: u64,
}

#[derive(Debug, thiserror::Error)]
pub enum CasError {
    #[error("CAS artifact size {0} exceeds limit {MAX_CAS_ARTIFACT_BYTES}")]
    ArtifactTooLarge(usize),
    #[error("invalid SHA-256 digest '{0}'")]
    InvalidSha256(String),
    #[error("CAS integrity check failed: expected {expected}, computed {actual}")]
    DigestMismatch { expected: String, actual: String },
    #[error("CAS target path '{0}' is a symlink or unsafe target")]
    UnsafeTargetPath(String),
    #[error("CAS database error: {0}")]
    Database(String),
    #[error("CAS local filesystem I/O error: {0}")]
    Io(#[from] std::io::Error),
}

pub trait ClusterCasStore: Send + Sync {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), CasError>>;

    /// Stores `content` under its verified `SHA-256` digest.
    fn put_artifact<'a>(
        &'a self,
        kind: CasArtifactKind,
        project_ref: Option<&'a str>,
        content: Bytes,
    ) -> BoxFuture<'a, Result<String, CasError>>;

    /// Monotonically advances `pointer_key` to `generation` -> `artifact_sha256`.
    /// Returns `(current_record, true)` if advanced, or `(current_record, false)` if
    /// an equal or newer generation was already committed.
    fn advance_pointer<'a>(
        &'a self,
        pointer_key: &'a str,
        generation: u64,
        artifact_sha256: &'a str,
        metadata: Value,
    ) -> BoxFuture<'a, Result<(ClusterPointerRecord, bool), CasError>>;

    /// Reads `pointer_key` from the read replica (falling back to primary if
    /// `min_expected_generation` has not yet replicated to the standby).
    fn get_pointer<'a>(
        &'a self,
        pointer_key: &'a str,
        min_expected_generation: Option<u64>,
    ) -> BoxFuture<'a, Result<Option<ClusterPointerRecord>, CasError>>;

    /// Fetches and SHA-256-verifies an artifact by digest (preferring the read
    /// replica and automatically retrying against primary on replica lag miss).
    fn get_verified_artifact<'a>(
        &'a self,
        artifact_sha256: &'a str,
    ) -> BoxFuture<'a, Result<Option<Bytes>, CasError>>;

    /// Lists active CAS pointer records whose `pointer_key` starts with `prefix`.
    fn list_pointers_by_prefix<'a>(
        &'a self,
        _prefix: &'a str,
    ) -> BoxFuture<'a, Result<Vec<ClusterPointerRecord>, CasError>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    /// Sweeps unreferenced CAS blobs older than `policy.min_age_ms` alongside
    /// dead cluster node heartbeats and expired WAL replication slot leases.
    fn gc_unreferenced_artifacts(
        &self,
        _policy: CasGcPolicy,
        _now_ms: u64,
    ) -> BoxFuture<'_, Result<CasGcReport, CasError>> {
        Box::pin(async { Ok(CasGcReport::default()) })
    }
}

/// PostgreSQL 19 implementation of [`ClusterCasStore`] with automatic read-replica
/// offload and primary fallback on replication lag.
pub struct PostgresClusterCasStore {
    write_pool: Pool,
    read_replica_pool: Option<Pool>,
}

impl PostgresClusterCasStore {
    pub fn new(write_pool: Pool, read_replica_pool: Option<Pool>) -> Self {
        Self {
            write_pool,
            read_replica_pool,
        }
    }

    async fn query_pointer_on_pool(
        pool: &Pool,
        pointer_key: &str,
    ) -> Result<Option<ClusterPointerRecord>, CasError> {
        let client = pool
            .get()
            .await
            .map_err(|e| CasError::Database(format!("PG checkout failed: {e}")))?;
        let row = client
            .query_opt(
                "SELECT pointer_key, generation, artifact_sha256, metadata, updated_at_ms
                 FROM public.supacloud_cluster_pointers
                 WHERE pointer_key = $1",
                &[&pointer_key],
            )
            .await
            .map_err(|e| CasError::Database(format!("query pointer failed: {e}")))?;
        Ok(row.map(|r| {
            let gen_i64: i64 = r.get(1);
            let upd_i64: i64 = r.get(4);
            ClusterPointerRecord {
                pointer_key: r.get(0),
                generation: u64::try_from(gen_i64.max(0)).unwrap_or(0),
                artifact_sha256: r.get(2),
                metadata: r.get(3),
                updated_at_ms: u64::try_from(upd_i64.max(0)).unwrap_or(0),
            }
        }))
    }

    async fn query_artifact_on_pool(
        pool: &Pool,
        expected_sha: &str,
    ) -> Result<Option<Bytes>, CasError> {
        let client = pool
            .get()
            .await
            .map_err(|e| CasError::Database(format!("PG checkout failed: {e}")))?;
        let row = client
            .query_opt(
                "SELECT content FROM public.supacloud_cluster_artifacts WHERE artifact_sha256 = $1",
                &[&expected_sha],
            )
            .await
            .map_err(|e| CasError::Database(format!("query artifact failed: {e}")))?;
        let Some(r) = row else {
            return Ok(None);
        };
        let raw: Vec<u8> = r.get(0);
        let actual = compute_sha256_hex(&raw);
        if actual != expected_sha {
            return Err(CasError::DigestMismatch {
                expected: expected_sha.to_owned(),
                actual,
            });
        }
        Ok(Some(Bytes::from(raw)))
    }
}

impl ClusterCasStore for PostgresClusterCasStore {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), CasError>> {
        Box::pin(async move {
            let client = self
                .write_pool
                .get()
                .await
                .map_err(|e| CasError::Database(format!("PG checkout failed: {e}")))?;
            client
                .batch_execute(ENSURE_CLUSTER_CAS_SQL)
                .await
                .map_err(|e| CasError::Database(format!("ensure CAS tables failed: {e}")))?;
            Ok(())
        })
    }

    fn put_artifact<'a>(
        &'a self,
        kind: CasArtifactKind,
        project_ref: Option<&'a str>,
        content: Bytes,
    ) -> BoxFuture<'a, Result<String, CasError>> {
        Box::pin(async move {
            if content.len() > MAX_CAS_ARTIFACT_BYTES {
                return Err(CasError::ArtifactTooLarge(content.len()));
            }
            let sha = compute_sha256_hex(&content);
            let now_ms =
                i64::try_from(system_time_to_ms(std::time::SystemTime::now())).unwrap_or(i64::MAX);
            let size_i64 = i64::try_from(content.len()).unwrap_or(i64::MAX);
            let raw_slice: &[u8] = content.as_ref();
            let kind_str = kind.as_str().to_owned();

            let client = self
                .write_pool
                .get()
                .await
                .map_err(|e| CasError::Database(format!("PG write checkout failed: {e}")))?;
            client
                .execute(
                    "INSERT INTO public.supacloud_cluster_artifacts
                        (artifact_sha256, kind, project_ref, size_bytes, content, created_at_ms)
                     VALUES ($1, $2, $3, $4, $5, $6)
                     ON CONFLICT (artifact_sha256) DO NOTHING",
                    &[
                        &sha,
                        &kind_str,
                        &project_ref,
                        &size_i64,
                        &raw_slice,
                        &now_ms,
                    ],
                )
                .await
                .map_err(|e| CasError::Database(format!("insert CAS artifact failed: {e}")))?;
            Ok(sha)
        })
    }

    fn advance_pointer<'a>(
        &'a self,
        pointer_key: &'a str,
        generation: u64,
        artifact_sha256: &'a str,
        metadata: Value,
    ) -> BoxFuture<'a, Result<(ClusterPointerRecord, bool), CasError>> {
        Box::pin(async move {
            if !is_valid_sha256_hex(artifact_sha256) {
                return Err(CasError::InvalidSha256(artifact_sha256.to_owned()));
            }
            let gen_i64 = i64::try_from(generation).unwrap_or(i64::MAX);
            let now_u64 = system_time_to_ms(std::time::SystemTime::now());
            let now_i64 = i64::try_from(now_u64).unwrap_or(i64::MAX);
            let client = self
                .write_pool
                .get()
                .await
                .map_err(|e| CasError::Database(format!("PG write checkout failed: {e}")))?;

            let updated = client
                .execute(
                    "INSERT INTO public.supacloud_cluster_pointers
                        (pointer_key, generation, artifact_sha256, metadata, updated_at_ms)
                     VALUES ($1, $2, $3, $4, $5)
                     ON CONFLICT (pointer_key) DO UPDATE SET
                        generation = EXCLUDED.generation,
                        artifact_sha256 = EXCLUDED.artifact_sha256,
                        metadata = EXCLUDED.metadata,
                        updated_at_ms = EXCLUDED.updated_at_ms
                     WHERE public.supacloud_cluster_pointers.generation < EXCLUDED.generation",
                    &[
                        &pointer_key,
                        &gen_i64,
                        &artifact_sha256,
                        &metadata,
                        &now_i64,
                    ],
                )
                .await
                .map_err(|e| CasError::Database(format!("advance CAS pointer failed: {e}")))?;

            let current = Self::query_pointer_on_pool(&self.write_pool, pointer_key)
                .await?
                .unwrap_or(ClusterPointerRecord {
                    pointer_key: pointer_key.to_owned(),
                    generation,
                    artifact_sha256: artifact_sha256.to_owned(),
                    metadata,
                    updated_at_ms: now_u64,
                });
            Ok((current, updated > 0))
        })
    }

    fn get_pointer<'a>(
        &'a self,
        pointer_key: &'a str,
        min_expected_generation: Option<u64>,
    ) -> BoxFuture<'a, Result<Option<ClusterPointerRecord>, CasError>> {
        Box::pin(async move {
            if let Some(ref replica) = self.read_replica_pool {
                if let Ok(Some(rec)) = Self::query_pointer_on_pool(replica, pointer_key).await {
                    if min_expected_generation.is_none_or(|min_g| rec.generation >= min_g) {
                        return Ok(Some(rec));
                    }
                }
            }
            Self::query_pointer_on_pool(&self.write_pool, pointer_key).await
        })
    }

    fn get_verified_artifact<'a>(
        &'a self,
        artifact_sha256: &'a str,
    ) -> BoxFuture<'a, Result<Option<Bytes>, CasError>> {
        Box::pin(async move {
            if !is_valid_sha256_hex(artifact_sha256) {
                return Err(CasError::InvalidSha256(artifact_sha256.to_owned()));
            }
            if let Some(ref replica) = self.read_replica_pool {
                if let Ok(Some(bytes)) =
                    Self::query_artifact_on_pool(replica, artifact_sha256).await
                {
                    return Ok(Some(bytes));
                }
            }
            Self::query_artifact_on_pool(&self.write_pool, artifact_sha256).await
        })
    }

    fn list_pointers_by_prefix<'a>(
        &'a self,
        prefix: &'a str,
    ) -> BoxFuture<'a, Result<Vec<ClusterPointerRecord>, CasError>> {
        Box::pin(async move {
            let mut escaped = String::with_capacity(prefix.len() + 2);
            for ch in prefix.chars() {
                if matches!(ch, '\\' | '%' | '_') {
                    escaped.push('\\');
                }
                escaped.push(ch);
            }
            escaped.push('%');
            let pool = self.read_replica_pool.as_ref().unwrap_or(&self.write_pool);
            let query_on = |target_pool: &Pool, pat: String| {
                let target_pool = target_pool.clone();
                async move {
                    let client = target_pool
                        .get()
                        .await
                        .map_err(|e| CasError::Database(format!("PG checkout failed: {e}")))?;
                    let exists: bool = client
                        .query_one(
                            "SELECT to_regclass('public.supacloud_cluster_pointers') IS NOT NULL",
                            &[],
                        )
                        .await
                        .map(|r| r.get(0))
                        .unwrap_or(false);
                    if !exists {
                        return Ok::<Vec<ClusterPointerRecord>, CasError>(Vec::new());
                    }
                    let rows = client
                        .query(
                            "SELECT pointer_key, generation, artifact_sha256, metadata, updated_at_ms
                             FROM public.supacloud_cluster_pointers
                             WHERE pointer_key LIKE $1 ESCAPE '\\'
                             ORDER BY pointer_key ASC",
                            &[&pat],
                        )
                        .await
                        .map_err(|e| CasError::Database(format!("list pointers failed: {e}")))?;
                    Ok(rows
                        .into_iter()
                        .map(|r| {
                            let gen_i64: i64 = r.get(1);
                            let upd_i64: i64 = r.get(4);
                            ClusterPointerRecord {
                                pointer_key: r.get(0),
                                generation: u64::try_from(gen_i64.max(0)).unwrap_or(0),
                                artifact_sha256: r.get(2),
                                metadata: r.get(3),
                                updated_at_ms: u64::try_from(upd_i64.max(0)).unwrap_or(0),
                            }
                        })
                        .collect())
                }
            };
            if self.read_replica_pool.is_some() {
                if let Ok(items) = query_on(pool, escaped.clone()).await {
                    if !items.is_empty() {
                        return Ok(items);
                    }
                }
            }
            query_on(&self.write_pool, escaped).await
        })
    }

    fn gc_unreferenced_artifacts(
        &self,
        policy: CasGcPolicy,
        now_ms: u64,
    ) -> BoxFuture<'_, Result<CasGcReport, CasError>> {
        Box::pin(async move {
            let client = self
                .write_pool
                .get()
                .await
                .map_err(|e| CasError::Database(format!("PG write checkout failed: {e}")))?;
            let mut report = CasGcReport::default();

            let cas_exists: bool = client
                .query_one(
                    "SELECT to_regclass('public.supacloud_cluster_artifacts') IS NOT NULL
                        AND to_regclass('public.supacloud_cluster_pointers') IS NOT NULL",
                    &[],
                )
                .await
                .map(|r| r.get(0))
                .unwrap_or(false);
            if cas_exists {
                let cutoff_i64 =
                    i64::try_from(now_ms.saturating_sub(policy.min_age_ms)).unwrap_or(0);
                let rows = client
                    .query(
                        "DELETE FROM public.supacloud_cluster_artifacts a
                         WHERE a.created_at_ms <= $1
                           AND NOT EXISTS (
                               SELECT 1 FROM public.supacloud_cluster_pointers p
                               WHERE p.artifact_sha256 = a.artifact_sha256
                           )
                         RETURNING a.size_bytes",
                        &[&cutoff_i64],
                    )
                    .await
                    .map_err(|e| CasError::Database(format!("CAS artifact GC failed: {e}")))?;
                report.deleted_artifacts = rows.len() as u64;
                for row in rows {
                    let sz: i64 = row.get(0);
                    report.reclaimed_bytes = report
                        .reclaimed_bytes
                        .saturating_add(u64::try_from(sz.max(0)).unwrap_or(0));
                }
            }

            let nodes_exist: bool = client
                .query_one(
                    "SELECT to_regclass('public.supacloud_cluster_nodes') IS NOT NULL",
                    &[],
                )
                .await
                .map(|r| r.get(0))
                .unwrap_or(false);
            if nodes_exist {
                let node_cutoff_i64 =
                    i64::try_from(now_ms.saturating_sub(policy.stale_node_ttl_ms)).unwrap_or(0);
                if let Ok(n) = client
                    .execute(
                        "DELETE FROM public.supacloud_cluster_nodes WHERE updated_at_ms <= $1",
                        &[&node_cutoff_i64],
                    )
                    .await
                {
                    report.deleted_stale_nodes = n;
                }
            }

            let leases_exist: bool = client
                .query_one(
                    "SELECT to_regclass('public.supacloud_realtime_slot_leases') IS NOT NULL",
                    &[],
                )
                .await
                .map(|r| r.get(0))
                .unwrap_or(false);
            if leases_exist {
                let lease_cutoff_i64 =
                    i64::try_from(now_ms.saturating_sub(policy.stale_node_ttl_ms)).unwrap_or(0);
                if let Ok(n) = client
                    .execute(
                        "DELETE FROM public.supacloud_realtime_slot_leases WHERE lease_until_ms <= $1",
                        &[&lease_cutoff_i64],
                    )
                    .await
                {
                    report.deleted_expired_slot_leases = n;
                }
            }
            Ok(report)
        })
    }
}

/// Deterministic in-memory [`ClusterCasStore`] (supports simulated lagging read
/// replicas in unit tests to verify replica-first reads + primary fallback).
#[derive(Default)]
pub struct InMemoryClusterCasStore {
    primary_artifacts: DashMap<String, Bytes>,
    artifact_created_at_ms: DashMap<String, u64>,
    replica_artifacts: DashMap<String, Bytes>,
    primary_pointers: DashMap<String, ClusterPointerRecord>,
    replica_pointers: DashMap<String, ClusterPointerRecord>,
    simulate_replica_lag: std::sync::atomic::AtomicBool,
    replica_hits: std::sync::atomic::AtomicU64,
    primary_fallbacks: std::sync::atomic::AtomicU64,
}

impl InMemoryClusterCasStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn backdate_artifact_for_test(&self, sha: &str, created_at_ms: u64) {
        self.artifact_created_at_ms
            .insert(sha.to_owned(), created_at_ms);
    }

    pub fn artifact_count(&self) -> usize {
        self.primary_artifacts.len()
    }

    pub fn set_simulate_replica_lag(&self, lag: bool) {
        self.simulate_replica_lag
            .store(lag, std::sync::atomic::Ordering::Release);
    }

    pub fn sync_replica_from_primary(&self) {
        for item in self.primary_artifacts.iter() {
            self.replica_artifacts
                .insert(item.key().clone(), item.value().clone());
        }
        for item in self.primary_pointers.iter() {
            self.replica_pointers
                .insert(item.key().clone(), item.value().clone());
        }
    }

    pub fn inject_corrupt_artifact_for_test(&self, sha: &str, bad_bytes: Bytes) {
        self.replica_artifacts
            .insert(sha.to_owned(), bad_bytes.clone());
        self.primary_artifacts.insert(sha.to_owned(), bad_bytes);
    }

    pub fn read_stats(&self) -> (u64, u64) {
        (
            self.replica_hits.load(std::sync::atomic::Ordering::Relaxed),
            self.primary_fallbacks
                .load(std::sync::atomic::Ordering::Relaxed),
        )
    }
}

impl ClusterCasStore for InMemoryClusterCasStore {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), CasError>> {
        Box::pin(async { Ok(()) })
    }

    fn put_artifact<'a>(
        &'a self,
        _kind: CasArtifactKind,
        _project_ref: Option<&'a str>,
        content: Bytes,
    ) -> BoxFuture<'a, Result<String, CasError>> {
        Box::pin(async move {
            if content.len() > MAX_CAS_ARTIFACT_BYTES {
                return Err(CasError::ArtifactTooLarge(content.len()));
            }
            let sha = compute_sha256_hex(&content);
            let now_ms = system_time_to_ms(std::time::SystemTime::now());
            self.primary_artifacts
                .entry(sha.clone())
                .or_insert_with(|| content.clone());
            self.artifact_created_at_ms
                .entry(sha.clone())
                .or_insert(now_ms);
            if !self
                .simulate_replica_lag
                .load(std::sync::atomic::Ordering::Acquire)
            {
                self.replica_artifacts.entry(sha.clone()).or_insert(content);
            }
            Ok(sha)
        })
    }

    fn advance_pointer<'a>(
        &'a self,
        pointer_key: &'a str,
        generation: u64,
        artifact_sha256: &'a str,
        metadata: Value,
    ) -> BoxFuture<'a, Result<(ClusterPointerRecord, bool), CasError>> {
        Box::pin(async move {
            if !is_valid_sha256_hex(artifact_sha256) {
                return Err(CasError::InvalidSha256(artifact_sha256.to_owned()));
            }
            let now_ms = system_time_to_ms(std::time::SystemTime::now());
            let mut advanced = false;
            let entry = self
                .primary_pointers
                .entry(pointer_key.to_owned())
                .and_modify(|cur| {
                    if generation > cur.generation {
                        cur.generation = generation;
                        cur.artifact_sha256 = artifact_sha256.to_owned();
                        cur.metadata = metadata.clone();
                        cur.updated_at_ms = now_ms;
                        advanced = true;
                    }
                })
                .or_insert_with(|| {
                    advanced = true;
                    ClusterPointerRecord {
                        pointer_key: pointer_key.to_owned(),
                        generation,
                        artifact_sha256: artifact_sha256.to_owned(),
                        metadata,
                        updated_at_ms: now_ms,
                    }
                });
            let rec = entry.value().clone();
            drop(entry);
            if advanced
                && !self
                    .simulate_replica_lag
                    .load(std::sync::atomic::Ordering::Acquire)
            {
                self.replica_pointers
                    .insert(pointer_key.to_owned(), rec.clone());
            }
            Ok((rec, advanced))
        })
    }

    fn get_pointer<'a>(
        &'a self,
        pointer_key: &'a str,
        min_expected_generation: Option<u64>,
    ) -> BoxFuture<'a, Result<Option<ClusterPointerRecord>, CasError>> {
        Box::pin(async move {
            if let Some(rep) = self.replica_pointers.get(pointer_key) {
                if min_expected_generation.is_none_or(|min_g| rep.generation >= min_g) {
                    self.replica_hits
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    return Ok(Some(rep.value().clone()));
                }
            }
            self.primary_fallbacks
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            Ok(self
                .primary_pointers
                .get(pointer_key)
                .map(|r| r.value().clone()))
        })
    }

    fn get_verified_artifact<'a>(
        &'a self,
        artifact_sha256: &'a str,
    ) -> BoxFuture<'a, Result<Option<Bytes>, CasError>> {
        Box::pin(async move {
            if !is_valid_sha256_hex(artifact_sha256) {
                return Err(CasError::InvalidSha256(artifact_sha256.to_owned()));
            }
            let raw = if let Some(rep) = self.replica_artifacts.get(artifact_sha256) {
                self.replica_hits
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Some(rep.value().clone())
            } else {
                self.primary_fallbacks
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                self.primary_artifacts
                    .get(artifact_sha256)
                    .map(|p| p.value().clone())
            };
            let Some(bytes) = raw else {
                return Ok(None);
            };
            let actual = compute_sha256_hex(&bytes);
            if actual != artifact_sha256 {
                return Err(CasError::DigestMismatch {
                    expected: artifact_sha256.to_owned(),
                    actual,
                });
            }
            Ok(Some(bytes))
        })
    }

    fn list_pointers_by_prefix<'a>(
        &'a self,
        prefix: &'a str,
    ) -> BoxFuture<'a, Result<Vec<ClusterPointerRecord>, CasError>> {
        Box::pin(async move {
            let mut out: Vec<ClusterPointerRecord> = self
                .primary_pointers
                .iter()
                .filter(|entry| entry.key().starts_with(prefix))
                .map(|entry| entry.value().clone())
                .collect();
            out.sort_by(|a, b| a.pointer_key.cmp(&b.pointer_key));
            Ok(out)
        })
    }

    fn gc_unreferenced_artifacts(
        &self,
        policy: CasGcPolicy,
        now_ms: u64,
    ) -> BoxFuture<'_, Result<CasGcReport, CasError>> {
        Box::pin(async move {
            let cutoff = now_ms.saturating_sub(policy.min_age_ms);
            let live_shas: std::collections::HashSet<String> = self
                .primary_pointers
                .iter()
                .map(|e| e.value().artifact_sha256.clone())
                .collect();
            let mut candidates = Vec::new();
            for entry in self.primary_artifacts.iter() {
                let sha = entry.key();
                if live_shas.contains(sha) {
                    continue;
                }
                let created = self
                    .artifact_created_at_ms
                    .get(sha)
                    .map(|c| *c.value())
                    .unwrap_or(0);
                if created <= cutoff {
                    candidates.push((sha.clone(), entry.value().len() as u64));
                }
            }
            let mut report = CasGcReport::default();
            for (sha, sz) in candidates {
                if self.primary_artifacts.remove(&sha).is_some() {
                    self.artifact_created_at_ms.remove(&sha);
                    self.replica_artifacts.remove(&sha);
                    report.deleted_artifacts += 1;
                    report.reclaimed_bytes += sz;
                }
            }
            Ok(report)
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MaterializeOutcome {
    NotFound,
    AlreadyCurrent {
        generation: u64,
        artifact_sha256: String,
    },
    Updated {
        generation: u64,
        artifact_sha256: String,
        bytes_written: usize,
    },
}

/// Pulls content-addressed artifacts from [`ClusterCasStore`] into the local node's
/// filesystem cache directory atomically (`tmp` + `fsync` + `rename`, rejecting symlinks),
/// keeping single-node `fs-authority` read paths 100% unchanged.
pub struct LocalCasMaterializer {
    store: Arc<dyn ClusterCasStore>,
    local_state: DashMap<PathBuf, (u64, String)>,
}

impl LocalCasMaterializer {
    pub fn new(store: Arc<dyn ClusterCasStore>) -> Arc<Self> {
        Arc::new(Self {
            store,
            local_state: DashMap::new(),
        })
    }

    pub fn store(&self) -> &Arc<dyn ClusterCasStore> {
        &self.store
    }

    /// Publishes `content` + advances `pointer_key` in PostgreSQL CAS, then wakes all
    /// remote cluster peers via [`PeerMeshNode`] (`SnapshotGeneration` or `ArtifactWake`).
    #[allow(clippy::too_many_arguments)]
    pub async fn publish_and_broadcast(
        &self,
        kind: CasArtifactKind,
        project_ref: Option<&str>,
        pointer_key: &str,
        generation: u64,
        content: Bytes,
        metadata: Value,
        mesh: Option<&PeerMeshNode>,
    ) -> Result<(ClusterPointerRecord, usize), CasError> {
        let sha = self
            .store
            .put_artifact(kind.clone(), project_ref, content)
            .await?;
        let (record, advanced) = self
            .store
            .advance_pointer(pointer_key, generation, &sha, metadata)
            .await?;
        let notified = if advanced {
            if let Some(mesh_node) = mesh {
                mesh_node.set_local_generation(record.generation);
                let channel = match kind {
                    CasArtifactKind::DataPlaneSnapshot => MeshChannel::SnapshotGeneration,
                    CasArtifactKind::FrontendBundle
                    | CasArtifactKind::ApplicationBundle
                    | CasArtifactKind::EdgeTlsBundle => MeshChannel::EdgeReload,
                    _ => MeshChannel::ArtifactWake,
                };
                let wake_payload = serde_json::to_vec(&serde_json::json!({
                    "pointer_key": record.pointer_key,
                    "generation": record.generation,
                    "artifact_sha256": record.artifact_sha256,
                }))
                .unwrap_or_default();
                mesh_node.broadcast(channel, project_ref, pointer_key, Bytes::from(wake_payload))
            } else {
                0
            }
        } else {
            0
        };
        Ok((record, notified))
    }

    /// Ensures `target_path` on local disk holds the latest verified bytes for `pointer_key`.
    pub async fn materialize_pointer_to_path(
        &self,
        pointer_key: &str,
        target_path: &Path,
        min_expected_generation: Option<u64>,
    ) -> Result<MaterializeOutcome, CasError> {
        let Some(pointer) = self
            .store
            .get_pointer(pointer_key, min_expected_generation)
            .await?
        else {
            return Ok(MaterializeOutcome::NotFound);
        };

        // Guard against symlink targets before reading or writing
        if let Ok(meta) = tokio::fs::symlink_metadata(target_path).await {
            if meta.file_type().is_symlink() {
                return Err(CasError::UnsafeTargetPath(
                    target_path.to_string_lossy().into_owned(),
                ));
            }
            if meta.is_file() {
                if let Some(cached) = self.local_state.get(target_path) {
                    let (cached_gen, ref cached_sha) = *cached.value();
                    if cached_gen >= pointer.generation && cached_sha == &pointer.artifact_sha256 {
                        return Ok(MaterializeOutcome::AlreadyCurrent {
                            generation: cached_gen,
                            artifact_sha256: cached_sha.clone(),
                        });
                    }
                }
                if let Ok(existing_bytes) = tokio::fs::read(target_path).await {
                    if compute_sha256_hex(&existing_bytes) == pointer.artifact_sha256 {
                        self.local_state.insert(
                            target_path.to_path_buf(),
                            (pointer.generation, pointer.artifact_sha256.clone()),
                        );
                        return Ok(MaterializeOutcome::AlreadyCurrent {
                            generation: pointer.generation,
                            artifact_sha256: pointer.artifact_sha256,
                        });
                    }
                }
            }
        }

        let Some(content) = self
            .store
            .get_verified_artifact(&pointer.artifact_sha256)
            .await?
        else {
            return Ok(MaterializeOutcome::NotFound);
        };

        let Some(parent) = target_path.parent() else {
            return Err(CasError::UnsafeTargetPath(
                target_path.to_string_lossy().into_owned(),
            ));
        };
        tokio::fs::create_dir_all(parent).await?;
        if let Ok(parent_meta) = tokio::fs::symlink_metadata(parent).await {
            if parent_meta.file_type().is_symlink() {
                return Err(CasError::UnsafeTargetPath(
                    parent.to_string_lossy().into_owned(),
                ));
            }
        }

        let tmp_path = parent.join(format!(
            ".cas-tmp-{}-{}",
            &pointer.artifact_sha256[..12],
            Uuid::new_v4().simple()
        ));
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .await?;
        if let Err(err) = async {
            use tokio::io::AsyncWriteExt;
            file.write_all(&content).await?;
            file.sync_data().await?;
            Ok::<(), std::io::Error>(())
        }
        .await
        {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(CasError::Io(err));
        }
        drop(file);

        if let Err(err) = tokio::fs::rename(&tmp_path, target_path).await {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(CasError::Io(err));
        }

        let bytes_written = content.len();
        self.local_state.insert(
            target_path.to_path_buf(),
            (pointer.generation, pointer.artifact_sha256.clone()),
        );
        Ok(MaterializeOutcome::Updated {
            generation: pointer.generation,
            artifact_sha256: pointer.artifact_sha256,
            bytes_written,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn cas_store_offloads_reads_to_replica_survives_replica_lag_and_rejects_corrupt_digests()
    {
        let cas = Arc::new(InMemoryClusterCasStore::new());
        let materializer = LocalCasMaterializer::new(cas.clone());
        let secret = b"cas-mesh-secret-key-32-bytes-ok!";
        let control_mesh = PeerMeshNode::new("ctrl-1", "control-bff", "10.0.0.1:9441", secret);
        let worker_mesh = PeerMeshNode::new("gw-1", "data-gateway", "10.0.0.2:9441", secret);
        PeerMeshNode::connect_duplex_pair(&control_mesh, &worker_mesh);
        let mut wake_rx = worker_mesh.subscribe();

        // 1. Simulate read-replica lag during initial publish: wakeup arrives over PeerMesh
        //    before replica replays WAL -> materializer transparently falls back to primary!
        cas.set_simulate_replica_lag(true);
        let bundle_v1 =
            Bytes::from_static(b"export default { fetch() { return new Response('v1'); } };");
        let (ptr1, peers_notified) = materializer
            .publish_and_broadcast(
                CasArtifactKind::FunctionBundle,
                Some("proj_demo"),
                "fn:proj_demo:api",
                1,
                bundle_v1.clone(),
                json!({ "slug": "api", "version": 1 }),
                Some(&control_mesh),
            )
            .await
            .unwrap();
        assert_eq!(peers_notified, 1);

        let wake = tokio::time::timeout(std::time::Duration::from_secs(1), wake_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(wake.channel, MeshChannel::ArtifactWake);

        let dir = tempfile::tempdir().unwrap();
        let bundle_path = dir.path().join("proj_demo/api/index.js");
        let out1 = materializer
            .materialize_pointer_to_path("fn:proj_demo:api", &bundle_path, Some(1))
            .await
            .unwrap();
        assert_eq!(
            out1,
            MaterializeOutcome::Updated {
                generation: 1,
                artifact_sha256: ptr1.artifact_sha256.clone(),
                bytes_written: bundle_v1.len(),
            }
        );
        assert_eq!(std::fs::read(&bundle_path).unwrap(), bundle_v1.as_ref());

        // 2. Replica catches up -> subsequent reads hit replica and skip disk rewrite when current
        cas.sync_replica_from_primary();
        cas.set_simulate_replica_lag(false);
        let (rep_before, prim_before) = cas.read_stats();
        let out_cached = materializer
            .materialize_pointer_to_path("fn:proj_demo:api", &bundle_path, Some(1))
            .await
            .unwrap();
        assert!(matches!(
            out_cached,
            MaterializeOutcome::AlreadyCurrent { .. }
        ));
        let (rep_after, prim_after) = cas.read_stats();
        assert_eq!(rep_after, rep_before + 1);
        assert_eq!(prim_after, prim_before);

        // 3. Stale generation advance is rejected monotonically
        let (_, advanced_stale) = cas
            .advance_pointer("fn:proj_demo:api", 1, &ptr1.artifact_sha256, json!({}))
            .await
            .unwrap();
        assert!(!advanced_stale);

        // 4. Tampered artifact bytes fail SHA-256 verification fail-closed
        cas.inject_corrupt_artifact_for_test(
            &ptr1.artifact_sha256,
            Bytes::from_static(b"tampered"),
        );
        let corrupt_err = cas
            .get_verified_artifact(&ptr1.artifact_sha256)
            .await
            .expect_err("corrupted blob must fail SHA-256 check");
        assert!(matches!(corrupt_err, CasError::DigestMismatch { .. }));
    }

    #[tokio::test]
    async fn cas_gc_reclaims_aged_unreferenced_artifacts_while_preserving_active_and_grace_blobs() {
        let cas = Arc::new(InMemoryClusterCasStore::new());
        let old_v1 = Bytes::from_static(b"fn-bundle-v1-obsolete");
        let active_v2 = Bytes::from_static(b"fn-bundle-v2-active!!");
        let staged_v3 = Bytes::from_static(b"fn-bundle-v3-staging-within-grace");

        let sha_v1 = cas
            .put_artifact(
                CasArtifactKind::FunctionBundle,
                Some("proj_gc"),
                old_v1.clone(),
            )
            .await
            .unwrap();
        let sha_v2 = cas
            .put_artifact(
                CasArtifactKind::FunctionBundle,
                Some("proj_gc"),
                active_v2.clone(),
            )
            .await
            .unwrap();
        let sha_v3 = cas
            .put_artifact(
                CasArtifactKind::FunctionBundle,
                Some("proj_gc"),
                staged_v3.clone(),
            )
            .await
            .unwrap();

        cas.advance_pointer("fn:proj_gc:api", 1, &sha_v1, json!({}))
            .await
            .unwrap();
        cas.advance_pointer("fn:proj_gc:api", 2, &sha_v2, json!({}))
            .await
            .unwrap();

        let now_ms = 100_000_000u64;
        cas.backdate_artifact_for_test(&sha_v1, 1_000);
        cas.backdate_artifact_for_test(&sha_v2, 1_000);
        cas.backdate_artifact_for_test(&sha_v3, now_ms - 60_000);

        let report = cas
            .gc_unreferenced_artifacts(
                CasGcPolicy {
                    min_age_ms: 3_600_000,
                    stale_node_ttl_ms: 300_000,
                },
                now_ms,
            )
            .await
            .unwrap();
        assert_eq!(report.deleted_artifacts, 1);
        assert_eq!(report.reclaimed_bytes, old_v1.len() as u64);
        assert_eq!(cas.artifact_count(), 2);
        assert!(cas.get_verified_artifact(&sha_v1).await.unwrap().is_none());
        assert_eq!(
            cas.get_verified_artifact(&sha_v2).await.unwrap(),
            Some(active_v2)
        );
        assert_eq!(
            cas.get_verified_artifact(&sha_v3).await.unwrap(),
            Some(staged_v3)
        );
    }
}
