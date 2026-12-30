//! Distributed Multi-Node TUS 1.0.0 Resumable Upload Coordinator.
//!
//! Preserves 100% single-node zero-DB local `.part` streaming speed when no
//! [`ClusterTusStore`] is attached, while allowing stateless `data-gateway`
//! replicas behind round-robin load balancers to seamlessly resume (`HEAD` / `PATCH`),
//! conflict-check (`409 Upload-Offset mismatch`), finalize, and purge chunked TUS
//! uploads across any node without shared NFS volumes.

use crate::gateway::BoxFuture;
use crate::storage_compat::TusUpload;
use bytes::Bytes;
use dashmap::DashMap;
use deadpool_postgres::Pool;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Arc;
use supacloud_contracts::ApiPrincipalRole;
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

pub const ENSURE_CLUSTER_TUS_SQL: &str = "
CREATE TABLE IF NOT EXISTS public.supacloud_tus_sessions (
    upload_id TEXT PRIMARY KEY,
    project_ref TEXT NOT NULL,
    role TEXT NOT NULL,
    bucket TEXT NOT NULL,
    object_name TEXT NOT NULL,
    content_type TEXT NOT NULL,
    cache_control TEXT NOT NULL,
    upsert BOOLEAN NOT NULL DEFAULT FALSE,
    total_size BIGINT NOT NULL,
    current_offset BIGINT NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'pending',
    created_at_secs BIGINT NOT NULL,
    updated_at_secs BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_supacloud_tus_sessions_updated
    ON public.supacloud_tus_sessions (updated_at_secs);

CREATE TABLE IF NOT EXISTS public.supacloud_tus_chunks (
    upload_id TEXT NOT NULL REFERENCES public.supacloud_tus_sessions(upload_id) ON DELETE CASCADE,
    chunk_offset BIGINT NOT NULL,
    chunk_len BIGINT NOT NULL,
    payload BYTEA NOT NULL,
    PRIMARY KEY (upload_id, chunk_offset)
);
";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClusterTusSession {
    pub id: String,
    pub project_ref: String,
    pub role: ApiPrincipalRole,
    pub bucket: String,
    pub object_name: String,
    pub content_type: String,
    pub cache_control: String,
    pub upsert: bool,
    pub total_size: u64,
    pub offset: u64,
    pub state: String,
    pub created_at: u64,
    pub updated_at: u64,
}

impl ClusterTusSession {
    pub fn from_upload(u: &TusUpload) -> Self {
        Self {
            id: u.id.clone(),
            project_ref: u.project_ref.clone(),
            role: u.role,
            bucket: u.bucket.clone(),
            object_name: u.object_name.clone(),
            content_type: u.content_type.clone(),
            cache_control: u.cache_control.clone(),
            upsert: u.upsert,
            total_size: u.total_size,
            offset: u.offset,
            state: u.state.clone(),
            created_at: u.created_at,
            updated_at: u.updated_at,
        }
    }

    pub fn into_tus_upload(self, spool_dir: &Path) -> TusUpload {
        TusUpload {
            spool_path: spool_dir.join(format!("{}.part", self.id)),
            id: self.id,
            project_ref: self.project_ref,
            role: self.role,
            bucket: self.bucket,
            object_name: self.object_name,
            content_type: self.content_type,
            cache_control: self.cache_control,
            upsert: self.upsert,
            total_size: self.total_size,
            offset: self.offset,
            authorization: None,
            apikey: None,
            state: self.state,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

fn parse_role_str(raw: &str) -> ApiPrincipalRole {
    match raw {
        "service_role" => ApiPrincipalRole::ServiceRole,
        "authenticated" => ApiPrincipalRole::Authenticated,
        _ => ApiPrincipalRole::Anon,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TusAppendOutcome {
    Advanced { new_offset: u64 },
    OffsetMismatch { current_offset: u64 },
    Completed,
    NotFound,
}

pub trait ClusterTusStore: Send + Sync {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), String>>;
    fn create_session<'a>(
        &'a self,
        session: &'a ClusterTusSession,
    ) -> BoxFuture<'a, Result<(), String>>;
    fn get_session<'a>(
        &'a self,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<ClusterTusSession>, String>>;
    fn append_chunk_cas<'a>(
        &'a self,
        upload_id: &'a str,
        expected_offset: u64,
        chunk: Bytes,
        updated_at: u64,
    ) -> BoxFuture<'a, Result<TusAppendOutcome, String>>;
    fn read_chunks_from<'a>(
        &'a self,
        upload_id: &'a str,
        from_offset: u64,
    ) -> BoxFuture<'a, Result<Vec<(u64, Bytes)>, String>>;
    fn complete_and_purge_chunks<'a>(
        &'a self,
        upload_id: &'a str,
        updated_at: u64,
    ) -> BoxFuture<'a, Result<(), String>>;
    fn delete_session<'a>(&'a self, upload_id: &'a str) -> BoxFuture<'a, Result<bool, String>>;
    fn cleanup_expired(&self, cutoff_epoch_secs: u64) -> BoxFuture<'_, Result<usize, String>>;
}

pub struct PostgresClusterTusStore {
    pool: Pool,
    schema_ready: tokio::sync::OnceCell<()>,
}

impl PostgresClusterTusStore {
    pub fn new(pool: Pool) -> Arc<Self> {
        Arc::new(Self {
            pool,
            schema_ready: tokio::sync::OnceCell::new(),
        })
    }

    async fn init_if_needed(&self) -> Result<(), String> {
        self.schema_ready
            .get_or_try_init(|| async {
                let client = self
                    .pool
                    .get()
                    .await
                    .map_err(|e| format!("TUS PG checkout failed: {e}"))?;
                client
                    .batch_execute(ENSURE_CLUSTER_TUS_SQL)
                    .await
                    .map_err(|e| format!("TUS PG schema init failed: {e}"))
            })
            .await
            .map(|_| ())
    }
}

impl ClusterTusStore for PostgresClusterTusStore {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move { self.init_if_needed().await })
    }

    fn create_session<'a>(&'a self, s: &'a ClusterTusSession) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.init_if_needed().await?;
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("TUS PG checkout failed: {e}"))?;
            let role_str = s.role.as_claim_str();
            let total_i64 = i64::try_from(s.total_size).unwrap_or(i64::MAX);
            let off_i64 = i64::try_from(s.offset).unwrap_or(0);
            let created_i64 = i64::try_from(s.created_at).unwrap_or(0);
            let updated_i64 = i64::try_from(s.updated_at).unwrap_or(0);
            client
                .execute(
                    "INSERT INTO public.supacloud_tus_sessions (
                        upload_id, project_ref, role, bucket, object_name,
                        content_type, cache_control, upsert, total_size,
                        current_offset, state, created_at_secs, updated_at_secs
                     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
                     ON CONFLICT (upload_id) DO NOTHING",
                    &[
                        &s.id,
                        &s.project_ref,
                        &role_str,
                        &s.bucket,
                        &s.object_name,
                        &s.content_type,
                        &s.cache_control,
                        &s.upsert,
                        &total_i64,
                        &off_i64,
                        &s.state,
                        &created_i64,
                        &updated_i64,
                    ],
                )
                .await
                .map_err(|e| format!("insert TUS session failed: {e}"))?;
            Ok(())
        })
    }

    fn get_session<'a>(
        &'a self,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<ClusterTusSession>, String>> {
        Box::pin(async move {
            self.init_if_needed().await?;
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("TUS PG checkout failed: {e}"))?;
            let row = client
                .query_opt(
                    "SELECT upload_id, project_ref, role, bucket, object_name,
                            content_type, cache_control, upsert, total_size,
                            current_offset, state, created_at_secs, updated_at_secs
                     FROM public.supacloud_tus_sessions
                     WHERE upload_id = $1",
                    &[&upload_id],
                )
                .await
                .map_err(|e| format!("query TUS session failed: {e}"))?;
            Ok(row.map(|r| {
                let role_raw: String = r.get(2);
                let total_raw: i64 = r.get(8);
                let off_raw: i64 = r.get(9);
                let created_raw: i64 = r.get(11);
                let updated_raw: i64 = r.get(12);
                ClusterTusSession {
                    id: r.get(0),
                    project_ref: r.get(1),
                    role: parse_role_str(&role_raw),
                    bucket: r.get(3),
                    object_name: r.get(4),
                    content_type: r.get(5),
                    cache_control: r.get(6),
                    upsert: r.get(7),
                    total_size: u64::try_from(total_raw.max(0)).unwrap_or(0),
                    offset: u64::try_from(off_raw.max(0)).unwrap_or(0),
                    state: r.get(10),
                    created_at: u64::try_from(created_raw.max(0)).unwrap_or(0),
                    updated_at: u64::try_from(updated_raw.max(0)).unwrap_or(0),
                }
            }))
        })
    }

    fn append_chunk_cas<'a>(
        &'a self,
        upload_id: &'a str,
        expected_offset: u64,
        chunk: Bytes,
        updated_at: u64,
    ) -> BoxFuture<'a, Result<TusAppendOutcome, String>> {
        Box::pin(async move {
            self.init_if_needed().await?;
            let mut client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("TUS PG checkout failed: {e}"))?;
            let tx = client
                .transaction()
                .await
                .map_err(|e| format!("TUS PG tx start failed: {e}"))?;
            let row = tx
                .query_opt(
                    "SELECT current_offset, total_size, state
                     FROM public.supacloud_tus_sessions
                     WHERE upload_id = $1
                     FOR UPDATE",
                    &[&upload_id],
                )
                .await
                .map_err(|e| format!("TUS PG lock session failed: {e}"))?;
            let Some(r) = row else {
                return Ok(TusAppendOutcome::NotFound);
            };
            let cur_off = u64::try_from(r.get::<_, i64>(0).max(0)).unwrap_or(0);
            let total = u64::try_from(r.get::<_, i64>(1).max(0)).unwrap_or(0);
            let state_str: String = r.get(2);
            if state_str == "complete" {
                return Ok(TusAppendOutcome::Completed);
            }
            if cur_off != expected_offset {
                return Ok(TusAppendOutcome::OffsetMismatch {
                    current_offset: cur_off,
                });
            }
            let new_offset = cur_off.saturating_add(chunk.len() as u64);
            if new_offset > total {
                return Err("Upload exceeded Upload-Length".to_owned());
            }
            if !chunk.is_empty() {
                let off_i64 = i64::try_from(cur_off).unwrap_or(0);
                let len_i64 = i64::try_from(chunk.len()).unwrap_or(0);
                let raw_slice: &[u8] = chunk.as_ref();
                tx.execute(
                    "INSERT INTO public.supacloud_tus_chunks
                        (upload_id, chunk_offset, chunk_len, payload)
                     VALUES ($1, $2, $3, $4)
                     ON CONFLICT (upload_id, chunk_offset) DO UPDATE
                     SET chunk_len = EXCLUDED.chunk_len, payload = EXCLUDED.payload",
                    &[&upload_id, &off_i64, &len_i64, &raw_slice],
                )
                .await
                .map_err(|e| format!("TUS PG chunk write failed: {e}"))?;
            }
            let new_off_i64 = i64::try_from(new_offset).unwrap_or(0);
            let upd_i64 = i64::try_from(updated_at).unwrap_or(0);
            tx.execute(
                "UPDATE public.supacloud_tus_sessions
                 SET current_offset = $2, updated_at_secs = $3
                 WHERE upload_id = $1",
                &[&upload_id, &new_off_i64, &upd_i64],
            )
            .await
            .map_err(|e| format!("TUS PG advance offset failed: {e}"))?;
            tx.commit()
                .await
                .map_err(|e| format!("TUS PG commit failed: {e}"))?;
            Ok(TusAppendOutcome::Advanced { new_offset })
        })
    }

    fn read_chunks_from<'a>(
        &'a self,
        upload_id: &'a str,
        from_offset: u64,
    ) -> BoxFuture<'a, Result<Vec<(u64, Bytes)>, String>> {
        Box::pin(async move {
            self.init_if_needed().await?;
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("TUS PG checkout failed: {e}"))?;
            let from_i64 = i64::try_from(from_offset).unwrap_or(0);
            let rows = client
                .query(
                    "SELECT chunk_offset, payload
                     FROM public.supacloud_tus_chunks
                     WHERE upload_id = $1 AND (chunk_offset + chunk_len) > $2
                     ORDER BY chunk_offset ASC",
                    &[&upload_id, &from_i64],
                )
                .await
                .map_err(|e| format!("TUS PG read chunks failed: {e}"))?;
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let off = u64::try_from(row.get::<_, i64>(0).max(0)).unwrap_or(0);
                let raw: Vec<u8> = row.get(1);
                out.push((off, Bytes::from(raw)));
            }
            Ok(out)
        })
    }

    fn complete_and_purge_chunks<'a>(
        &'a self,
        upload_id: &'a str,
        updated_at: u64,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.init_if_needed().await?;
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("TUS PG checkout failed: {e}"))?;
            let upd_i64 = i64::try_from(updated_at).unwrap_or(0);
            client
                .execute(
                    "UPDATE public.supacloud_tus_sessions
                     SET state = 'complete', updated_at_secs = $2
                     WHERE upload_id = $1",
                    &[&upload_id, &upd_i64],
                )
                .await
                .map_err(|e| format!("TUS PG mark complete failed: {e}"))?;
            let _ = client
                .execute(
                    "DELETE FROM public.supacloud_tus_chunks WHERE upload_id = $1",
                    &[&upload_id],
                )
                .await;
            Ok(())
        })
    }

    fn delete_session<'a>(&'a self, upload_id: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            self.init_if_needed().await?;
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("TUS PG checkout failed: {e}"))?;
            let n = client
                .execute(
                    "DELETE FROM public.supacloud_tus_sessions WHERE upload_id = $1",
                    &[&upload_id],
                )
                .await
                .map_err(|e| format!("TUS PG delete session failed: {e}"))?;
            Ok(n > 0)
        })
    }

    fn cleanup_expired(&self, cutoff_epoch_secs: u64) -> BoxFuture<'_, Result<usize, String>> {
        Box::pin(async move {
            self.init_if_needed().await?;
            let client = self
                .pool
                .get()
                .await
                .map_err(|e| format!("TUS PG checkout failed: {e}"))?;
            let cutoff_i64 = i64::try_from(cutoff_epoch_secs).unwrap_or(0);
            let n = client
                .execute(
                    "DELETE FROM public.supacloud_tus_sessions
                     WHERE state = 'complete' OR updated_at_secs <= $1",
                    &[&cutoff_i64],
                )
                .await
                .map_err(|e| format!("TUS PG cleanup expired failed: {e}"))?;
            Ok(n as usize)
        })
    }
}

/// Deterministic in-memory [`ClusterTusStore`] shared across simulated multi-node
/// `DataGatewayState` instances in offline unit/integration tests.
type InMemoryTusSessionState = Mutex<(ClusterTusSession, Vec<(u64, Bytes)>)>;

#[derive(Default)]
pub struct InMemoryClusterTusStore {
    sessions: DashMap<String, InMemoryTusSessionState>,
}

impl InMemoryClusterTusStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn buffered_chunk_count(&self, upload_id: &str) -> usize {
        self.sessions
            .get(upload_id)
            .map(|entry| entry.lock().1.len())
            .unwrap_or(0)
    }
}

impl ClusterTusStore for InMemoryClusterTusStore {
    fn ensure_schema(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn create_session<'a>(
        &'a self,
        session: &'a ClusterTusSession,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.sessions
                .entry(session.id.clone())
                .or_insert_with(|| Mutex::new((session.clone(), Vec::new())));
            Ok(())
        })
    }

    fn get_session<'a>(
        &'a self,
        upload_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<ClusterTusSession>, String>> {
        Box::pin(async move {
            Ok(self
                .sessions
                .get(upload_id)
                .map(|entry| entry.lock().0.clone()))
        })
    }

    fn append_chunk_cas<'a>(
        &'a self,
        upload_id: &'a str,
        expected_offset: u64,
        chunk: Bytes,
        updated_at: u64,
    ) -> BoxFuture<'a, Result<TusAppendOutcome, String>> {
        Box::pin(async move {
            let Some(entry) = self.sessions.get(upload_id) else {
                return Ok(TusAppendOutcome::NotFound);
            };
            let mut guard = entry.lock();
            if guard.0.state == "complete" {
                return Ok(TusAppendOutcome::Completed);
            }
            if guard.0.offset != expected_offset {
                return Ok(TusAppendOutcome::OffsetMismatch {
                    current_offset: guard.0.offset,
                });
            }
            let new_offset = guard.0.offset.saturating_add(chunk.len() as u64);
            if new_offset > guard.0.total_size {
                return Err("Upload exceeded Upload-Length".to_owned());
            }
            if !chunk.is_empty() {
                guard.1.push((expected_offset, chunk));
            }
            guard.0.offset = new_offset;
            guard.0.updated_at = updated_at;
            Ok(TusAppendOutcome::Advanced { new_offset })
        })
    }

    fn read_chunks_from<'a>(
        &'a self,
        upload_id: &'a str,
        from_offset: u64,
    ) -> BoxFuture<'a, Result<Vec<(u64, Bytes)>, String>> {
        Box::pin(async move {
            let Some(entry) = self.sessions.get(upload_id) else {
                return Ok(Vec::new());
            };
            let guard = entry.lock();
            Ok(guard
                .1
                .iter()
                .filter(|(off, bytes)| off.saturating_add(bytes.len() as u64) > from_offset)
                .cloned()
                .collect())
        })
    }

    fn complete_and_purge_chunks<'a>(
        &'a self,
        upload_id: &'a str,
        updated_at: u64,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            if let Some(entry) = self.sessions.get(upload_id) {
                let mut guard = entry.lock();
                guard.0.state = "complete".to_owned();
                guard.0.updated_at = updated_at;
                guard.1.clear();
            }
            Ok(())
        })
    }

    fn delete_session<'a>(&'a self, upload_id: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move { Ok(self.sessions.remove(upload_id).is_some()) })
    }

    fn cleanup_expired(&self, cutoff_epoch_secs: u64) -> BoxFuture<'_, Result<usize, String>> {
        Box::pin(async move {
            let before = self.sessions.len();
            self.sessions.retain(|_, v| {
                let g = v.lock();
                g.0.state != "complete" && g.0.updated_at > cutoff_epoch_secs
            });
            Ok(before.saturating_sub(self.sessions.len()))
        })
    }
}

/// Ensures `spool_path` on the handling gateway node contains all committed bytes
/// `[0..target_offset]` from `store` before appending a cross-node `PATCH` chunk.
pub async fn hydrate_missing_chunks_to_spool(
    store: &dyn ClusterTusStore,
    upload_id: &str,
    spool_path: &Path,
    target_offset: u64,
) -> Result<(), String> {
    if let Some(parent) = spool_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("create TUS spool parent failed: {e}"))?;
    }
    #[cfg(unix)]
    let mut file = {
        let mut opts = tokio::fs::OpenOptions::new();
        opts.read(true).write(true).create(true).mode(0o600);
        opts.open(spool_path)
            .await
            .map_err(|e| format!("open TUS spool failed: {e}"))?
    };
    #[cfg(not(unix))]
    let mut file = tokio::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .open(spool_path)
        .await
        .map_err(|e| format!("open TUS spool failed: {e}"))?;

    let local_len = file.metadata().await.map(|m| m.len()).unwrap_or(0);
    if local_len >= target_offset {
        if local_len > target_offset {
            file.set_len(target_offset)
                .await
                .map_err(|e| format!("truncate TUS spool failed: {e}"))?;
        }
        return Ok(());
    }

    let chunks = store.read_chunks_from(upload_id, local_len).await?;
    for (off, data) in chunks {
        file.seek(std::io::SeekFrom::Start(off))
            .await
            .map_err(|e| format!("seek TUS spool failed: {e}"))?;
        file.write_all(&data)
            .await
            .map_err(|e| format!("write hydrated TUS chunk failed: {e}"))?;
    }
    file.sync_data()
        .await
        .map_err(|e| format!("fsync hydrated TUS spool failed: {e}"))?;
    let after_len = file.metadata().await.map(|m| m.len()).unwrap_or(0);
    if after_len < target_offset {
        return Err(format!(
            "hydrated TUS spool incomplete: have {after_len}, expected {target_offset}"
        ));
    }
    Ok(())
}
