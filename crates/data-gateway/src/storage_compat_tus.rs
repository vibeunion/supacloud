//! Durable TUS 1.0.0 resumable upload state persistence (`.meta.json` + `.part` reconciliation)
//! and constant-memory (`O(1)` 256 KiB buffer) streaming `PATCH` chunk ingestion for `data-gateway`.

use super::{
    apply_upstream_storage_auth, authenticate_storage_compat_request, now_epoch_secs,
    storage_error, StorageCompatState, TusUpload, DEFAULT_TUS_UPLOAD_TTL_SECS,
    TUS_PATCH_BODY_LIMIT_BYTES, TUS_VERSION,
};
use crate::gateway::enforce_storage_object_quota;
use crate::server::{map_gateway_err, DataGatewayState};
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path as StdPath, PathBuf};
use std::sync::Arc;
use supacloud_contracts::ApiPrincipalRole;
use tokio::io::{AsyncSeekExt, AsyncWriteExt, BufWriter};
use uuid::Uuid;

const TUS_STREAM_BUFFER_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct PersistedTusUploadMeta {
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

impl From<&TusUpload> for PersistedTusUploadMeta {
    fn from(u: &TusUpload) -> Self {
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
}

pub(super) fn is_safe_tus_upload_id(upload_id: &str) -> bool {
    !upload_id.is_empty()
        && upload_id.len() <= 160
        && !upload_id.starts_with('.')
        && !upload_id.contains("..")
        && upload_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub(super) fn meta_path_for_spool_path(spool_path: &StdPath) -> PathBuf {
    spool_path.with_extension("meta.json")
}

pub(super) fn resolve_default_tus_spool_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("SUPACLOUD_TUS_SPOOL_DIR").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir);
    }
    if let Some(state_dir) = std::env::var_os("SUPACLOUD_STATE_DIR").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(state_dir);
        let base = if p.ends_with("runtime") {
            p.parent().map(StdPath::to_path_buf).unwrap_or(p)
        } else {
            p
        };
        return base.join("tus-spool");
    }
    let var_lib = StdPath::new("/var/lib/supacloud");
    if var_lib.is_dir() {
        return var_lib.join("tus-spool");
    }
    std::env::temp_dir().join("supacloud-tus-spool")
}

pub(super) async fn persist_tus_upload_meta(upload: &TusUpload) -> std::io::Result<()> {
    let meta_path = meta_path_for_spool_path(&upload.spool_path);
    let Some(parent) = meta_path.parent() else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid TUS spool parent directory",
        ));
    };
    tokio::fs::create_dir_all(parent).await?;
    let payload =
        serde_json::to_vec(&PersistedTusUploadMeta::from(upload)).map_err(std::io::Error::other)?;
    let tmp_path = parent.join(format!(".{}.meta.tmp-{}", upload.id, Uuid::new_v4()));

    #[cfg(unix)]
    let mut file = {
        let mut opts = tokio::fs::OpenOptions::new();
        opts.write(true).create_new(true).mode(0o600);
        opts.open(&tmp_path).await?
    };
    #[cfg(not(unix))]
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .await?;

    if let Err(err) = async {
        file.write_all(&payload).await?;
        file.sync_data().await?;
        Ok::<(), std::io::Error>(())
    }
    .await
    {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(err);
    }
    drop(file);

    if let Err(err) = tokio::fs::rename(&tmp_path, &meta_path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(err);
    }
    Ok(())
}

pub(super) async fn remove_tus_spool_and_meta(spool_path: &StdPath) -> bool {
    let removed_part = match tokio::fs::remove_file(spool_path).await {
        Ok(()) => true,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => {
            tracing::warn!(
                path = %spool_path.display(),
                error = %err,
                "failed to remove TUS spool file"
            );
            false
        }
    };
    let meta_path = meta_path_for_spool_path(spool_path);
    if let Err(err) = tokio::fs::remove_file(&meta_path).await {
        if err.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(
                path = %meta_path.display(),
                error = %err,
                "failed to remove TUS metadata sidecar"
            );
        }
    }
    removed_part
}

fn load_single_persisted_upload_sync(
    spool_dir: &StdPath,
    upload_id: &str,
    include_expired: bool,
    ttl_secs: u64,
    now: u64,
) -> Option<TusUpload> {
    if !is_safe_tus_upload_id(upload_id) {
        return None;
    }
    let part_path = spool_dir.join(format!("{upload_id}.part"));
    let meta_path = meta_path_for_spool_path(&part_path);
    let meta_stat = std::fs::symlink_metadata(&meta_path).ok()?;
    if meta_stat.file_type().is_symlink() || !meta_stat.is_file() {
        return None;
    }
    let raw = std::fs::read(&meta_path).ok()?;
    let persisted: PersistedTusUploadMeta = serde_json::from_slice(&raw).ok()?;
    if persisted.id != upload_id || persisted.total_size == 0 {
        return None;
    }
    if persisted.state == "complete" {
        let _ = std::fs::remove_file(&meta_path);
        if let Ok(st) = std::fs::symlink_metadata(&part_path) {
            if !st.file_type().is_symlink() && st.is_file() {
                let _ = std::fs::remove_file(&part_path);
            }
        }
        return None;
    }
    if !include_expired && now.saturating_sub(persisted.updated_at) >= ttl_secs {
        return None;
    }
    let part_stat = std::fs::symlink_metadata(&part_path).ok()?;
    if part_stat.file_type().is_symlink() || !part_stat.is_file() {
        return None;
    }
    let mut part_len = part_stat.len();
    if part_len > persisted.total_size {
        if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&part_path) {
            let _ = f.set_len(persisted.total_size);
            part_len = persisted.total_size;
        }
    }
    let reconciled_offset = part_len.min(persisted.total_size);

    Some(TusUpload {
        id: persisted.id,
        project_ref: persisted.project_ref,
        role: persisted.role,
        bucket: persisted.bucket,
        object_name: persisted.object_name,
        content_type: persisted.content_type,
        cache_control: persisted.cache_control,
        upsert: persisted.upsert,
        total_size: persisted.total_size,
        offset: reconciled_offset,
        spool_path: part_path,
        authorization: None,
        apikey: None,
        state: "pending".to_owned(),
        created_at: persisted.created_at,
        updated_at: persisted.updated_at,
    })
}

impl StorageCompatState {
    /// Scans `tus_spool_dir` synchronously at startup or before cleanup sweeps to hydrate
    /// persisted `.meta.json` + `.part` TUS sessions back into memory, reconciling `offset`
    /// with actual `.part` byte length on disk.
    pub fn hydrate_persisted_uploads_sync(&self, include_expired: bool, now: u64) -> usize {
        let Ok(rd) = std::fs::read_dir(&self.tus_spool_dir) else {
            return 0;
        };
        let ttl = if self.tus_upload_ttl_secs == 0 && !include_expired {
            DEFAULT_TUS_UPLOAD_TTL_SECS
        } else {
            self.tus_upload_ttl_secs
        };
        let mut hydrated = 0usize;
        for entry in rd.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            let Some(upload_id) = name_str.strip_suffix(".meta.json") else {
                continue;
            };
            if self.tus_uploads.contains_key(upload_id) {
                continue;
            }
            if let Some(recovered) = load_single_persisted_upload_sync(
                &self.tus_spool_dir,
                upload_id,
                include_expired,
                ttl,
                now,
            ) {
                self.tus_uploads
                    .entry(upload_id.to_owned())
                    .or_insert(recovered);
                hydrated += 1;
            }
        }
        hydrated
    }

    /// Lazily recovers a persisted TUS upload session from `tus_spool_dir` on cache miss.
    pub async fn ensure_tus_upload_loaded(&self, upload_id: &str) -> bool {
        if self.tus_uploads.contains_key(upload_id) {
            return true;
        }
        if !is_safe_tus_upload_id(upload_id) {
            return false;
        }
        let spool_dir = self.tus_spool_dir.clone();
        let uid = upload_id.to_owned();
        let ttl = self.tus_upload_ttl_secs;
        let now = now_epoch_secs();
        let loaded = tokio::task::spawn_blocking(move || {
            load_single_persisted_upload_sync(&spool_dir, &uid, false, ttl, now)
        })
        .await
        .ok()
        .flatten();
        if let Some(upload) = loaded {
            self.tus_uploads
                .entry(upload_id.to_owned())
                .or_insert(upload);
            true
        } else {
            false
        }
    }

    /// Synchronizes local TUS upload state with the optional multi-node [`ClusterTusStore`].
    /// When `hydrate_bytes` is `true`, missing byte ranges committed on peer gateway nodes
    /// are materialized into local `spool_path` before appending the incoming `PATCH` chunk.
    pub async fn sync_tus_upload_with_cluster(
        &self,
        upload_id: &str,
        hydrate_bytes: bool,
    ) -> Result<bool, String> {
        let local_loaded = self.ensure_tus_upload_loaded(upload_id).await;
        let Some(store) = self.cluster_tus_store() else {
            return Ok(local_loaded);
        };
        if !is_safe_tus_upload_id(upload_id) {
            return Ok(false);
        }
        let Some(remote) = store.get_session(upload_id).await? else {
            return Ok(local_loaded);
        };
        if remote.state == "complete" {
            if let Some(mut local) = self.tus_uploads.get_mut(upload_id) {
                local.state = "complete".to_owned();
                local.offset = remote.total_size;
            }
            return Ok(true);
        }
        let spool_path = self.tus_spool_dir.join(format!("{upload_id}.part"));
        if hydrate_bytes {
            crate::tus_cluster_store::hydrate_missing_chunks_to_spool(
                &*store,
                upload_id,
                &spool_path,
                remote.offset,
            )
            .await?;
        }
        let mut updated_for_meta = None;
        if let Some(mut existing) = self.tus_uploads.get_mut(upload_id) {
            if existing.state != "writing" && existing.state != "finalizing" {
                existing.offset = remote.offset;
                existing.updated_at = remote.updated_at;
                existing.state = remote.state;
                if hydrate_bytes {
                    updated_for_meta = Some(existing.clone());
                }
            }
        } else {
            let hydrated = remote.into_tus_upload(&self.tus_spool_dir);
            if hydrate_bytes {
                updated_for_meta = Some(hydrated.clone());
            }
            self.tus_uploads.insert(upload_id.to_owned(), hydrated);
        }
        if let Some(ref snap) = updated_for_meta {
            let _ = persist_tus_upload_meta(snap).await;
        }
        Ok(true)
    }
}

pub(super) fn parse_tus_metadata(raw: &str) -> HashMap<String, String> {
    supacloud_dataplane_core::storage_helpers::parse_tus_upload_metadata(raw)
        .into_iter()
        .collect()
}

pub(super) struct TusWriteLeaseGuard<'a> {
    compat: &'a StorageCompatState,
    upload_id: String,
    defused: bool,
}

impl<'a> TusWriteLeaseGuard<'a> {
    pub(super) fn new(compat: &'a StorageCompatState, upload_id: String) -> Self {
        Self {
            compat,
            upload_id,
            defused: false,
        }
    }

    pub(super) fn defuse(&mut self) {
        self.defused = true;
    }
}

impl Drop for TusWriteLeaseGuard<'_> {
    fn drop(&mut self) {
        if self.defused {
            return;
        }
        if let Some(mut upload) = self.compat.tus_uploads.get_mut(&self.upload_id) {
            if upload.state == "writing" || upload.state == "finalizing" {
                upload.state = "pending".to_owned();
            }
        }
    }
}

pub async fn tus_options(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::NO_CONTENT;
    let h = resp.headers_mut();
    h.insert("Tus-Resumable", HeaderValue::from_static(TUS_VERSION));
    h.insert("Tus-Version", HeaderValue::from_static(TUS_VERSION));
    h.insert(
        "Tus-Extension",
        HeaderValue::from_static("creation,termination"),
    );
    if let Ok(v) = HeaderValue::from_str(&state.storage_compat.max_tus_bytes.to_string()) {
        h.insert("Tus-Max-Size", v);
    }
    if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) {
        if let Ok(v) = HeaderValue::from_str(origin) {
            h.insert("access-control-allow-origin", v);
        }
        h.insert(
            "access-control-allow-methods",
            HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS"),
        );
        h.insert(
            "access-control-allow-headers",
            HeaderValue::from_static(
                "tus-resumable, upload-length, upload-metadata, upload-offset, content-type, authorization, apikey, x-supacloud-project-ref, x-supabase-project, x-upsert",
            ),
        );
    }
    resp
}

pub async fn tus_create(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    let (project_ref, tenant, role) = match authenticate_storage_compat_request(&state, &headers) {
        Ok(res) => res,
        Err(resp) => return resp,
    };

    let upload_length = headers
        .get("upload-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    if upload_length == 0 {
        return storage_error(
            StatusCode::BAD_REQUEST,
            "Upload-Length must be greater than 0",
        );
    }
    if upload_length > state.storage_compat.max_tus_bytes {
        return storage_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "TUS upload exceeds platform limit",
        );
    }
    if let Err(err) = enforce_storage_object_quota(&tenant, Some(upload_length)) {
        return map_gateway_err(err);
    }

    let metadata = headers
        .get("upload-metadata")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let meta = parse_tus_metadata(metadata);
    let bucket = meta
        .get("bucketName")
        .cloned()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "default".to_owned());
    let object_name = meta
        .get("objectName")
        .cloned()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("upload-{}", now_epoch_secs()));
    let content_type = meta
        .get("contentType")
        .cloned()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "application/octet-stream".to_owned());
    let cache_control = meta
        .get("cacheControl")
        .cloned()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "3600".to_owned());
    let upsert = headers
        .get("x-upsert")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("true"));

    let object_name =
        match crate::storage_engine::validate_bucket_and_key(&bucket, Some(&object_name)) {
            Ok(Some(clean)) => clean,
            Ok(None) => return storage_error(StatusCode::BAD_REQUEST, "Missing objectName"),
            Err(resp) => return resp,
        };
    if state.storage_upstream_url.trim().is_empty() {
        if let Err(resp) = crate::storage_engine::authorize_object_operation(
            &state,
            &project_ref,
            role,
            &headers,
            &bucket,
            &object_name,
            true,
            Some(upload_length),
            Some(&content_type),
        )
        .await
        {
            return resp;
        }
    }

    let upload_id = format!("{project_ref}_{}", Uuid::new_v4());
    let spool_dir = &state.storage_compat.tus_spool_dir;
    if let Err(err) = tokio::fs::create_dir_all(spool_dir).await {
        return storage_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Failed to prepare TUS spool directory: {err}"),
        );
    }
    let spool_path = spool_dir.join(format!("{upload_id}.part"));
    #[cfg(unix)]
    let create_res = {
        let mut opts = tokio::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true).mode(0o600);
        opts.open(&spool_path).await
    };
    #[cfg(not(unix))]
    let create_res = tokio::fs::File::create(&spool_path).await;
    if let Err(err) = create_res {
        return storage_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Failed to initialize TUS spool file: {err}"),
        );
    }

    let now = now_epoch_secs();
    let record = TusUpload {
        id: upload_id.clone(),
        project_ref,
        role,
        bucket,
        object_name,
        content_type,
        cache_control,
        upsert,
        total_size: upload_length,
        offset: 0,
        spool_path: spool_path.clone(),
        authorization: headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned),
        apikey: headers
            .get("apikey")
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned),
        state: "pending".to_owned(),
        created_at: now,
        updated_at: now,
    };
    if let Err(err) = persist_tus_upload_meta(&record).await {
        let _ = tokio::fs::remove_file(&spool_path).await;
        return storage_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Failed to persist TUS session metadata: {err}"),
        );
    }
    if let Some(store) = state.storage_compat.cluster_tus_store() {
        let cluster_rec = crate::tus_cluster_store::ClusterTusSession::from_upload(&record);
        if let Err(err) = store.create_session(&cluster_rec).await {
            let _ = remove_tus_spool_and_meta(&spool_path).await;
            return storage_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("Failed to register distributed TUS session: {err}"),
            );
        }
    }
    state
        .storage_compat
        .tus_uploads
        .insert(upload_id.clone(), record);

    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::CREATED;
    let h = resp.headers_mut();
    h.insert("Tus-Resumable", HeaderValue::from_static(TUS_VERSION));
    if let Ok(loc) = HeaderValue::from_str(&format!("/storage/v1/upload/resumable/{upload_id}")) {
        h.insert("Location", loc);
    }
    resp
}

pub async fn tus_head(
    State(state): State<Arc<DataGatewayState>>,
    Path(upload_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let (project_ref, _, _) = match authenticate_storage_compat_request(&state, &headers) {
        Ok(res) => res,
        Err(resp) => return resp,
    };
    let _ = state
        .storage_compat
        .sync_tus_upload_with_cluster(&upload_id, false)
        .await;
    let Some(upload) = state.storage_compat.tus_uploads.get(&upload_id) else {
        return storage_error(StatusCode::NOT_FOUND, "Upload not found");
    };
    if project_ref != upload.project_ref {
        return storage_error(StatusCode::NOT_FOUND, "Upload not found");
    }
    let mut resp = Response::new(Body::empty());
    let h = resp.headers_mut();
    h.insert("Tus-Resumable", HeaderValue::from_static(TUS_VERSION));
    h.insert("Cache-Control", HeaderValue::from_static("no-store"));
    if let Ok(v) = HeaderValue::from_str(&upload.offset.to_string()) {
        h.insert("Upload-Offset", v);
    }
    if let Ok(v) = HeaderValue::from_str(&upload.total_size.to_string()) {
        h.insert("Upload-Length", v);
    }
    resp
}

enum StreamChunkWriteError {
    PayloadTooLarge(&'static str),
    BadStream(String),
    DiskIo(std::io::Error),
}

async fn stream_patch_body_to_spool(
    spool_path: &StdPath,
    current_offset: u64,
    total_size: u64,
    body: Body,
) -> Result<u64, StreamChunkWriteError> {
    let meta = tokio::fs::symlink_metadata(spool_path)
        .await
        .map_err(StreamChunkWriteError::DiskIo)?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(StreamChunkWriteError::DiskIo(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "TUS spool target is not a regular file",
        )));
    }
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .open(spool_path)
        .await
        .map_err(StreamChunkWriteError::DiskIo)?;
    file.set_len(current_offset)
        .await
        .map_err(StreamChunkWriteError::DiskIo)?;
    file.seek(std::io::SeekFrom::Start(current_offset))
        .await
        .map_err(StreamChunkWriteError::DiskIo)?;

    let mut writer = BufWriter::with_capacity(TUS_STREAM_BUFFER_BYTES, file);
    let mut written_in_patch = 0u64;
    let mut stream = body.into_data_stream();

    while let Some(next_chunk) = stream.next().await {
        let chunk = match next_chunk {
            Ok(c) => c,
            Err(err) => {
                let raw = writer.into_inner();
                let _ = raw.set_len(current_offset).await;
                let msg = err.to_string();
                if msg.to_ascii_lowercase().contains("length limit") {
                    return Err(StreamChunkWriteError::PayloadTooLarge(
                        "TUS PATCH chunk exceeds maximum allowed chunk size",
                    ));
                }
                return Err(StreamChunkWriteError::BadStream(msg));
            }
        };
        if chunk.is_empty() {
            continue;
        }
        written_in_patch = written_in_patch.saturating_add(chunk.len() as u64);
        if written_in_patch > TUS_PATCH_BODY_LIMIT_BYTES as u64 {
            let raw = writer.into_inner();
            let _ = raw.set_len(current_offset).await;
            return Err(StreamChunkWriteError::PayloadTooLarge(
                "TUS PATCH chunk exceeds maximum allowed chunk size",
            ));
        }
        if current_offset.saturating_add(written_in_patch) > total_size {
            let raw = writer.into_inner();
            let _ = raw.set_len(current_offset).await;
            return Err(StreamChunkWriteError::PayloadTooLarge(
                "Upload exceeded Upload-Length",
            ));
        }
        if let Err(io_err) = writer.write_all(&chunk).await {
            let raw = writer.into_inner();
            let _ = raw.set_len(current_offset).await;
            return Err(StreamChunkWriteError::DiskIo(io_err));
        }
    }

    if let Err(io_err) = writer.flush().await {
        let raw = writer.into_inner();
        let _ = raw.set_len(current_offset).await;
        return Err(StreamChunkWriteError::DiskIo(io_err));
    }
    let raw = writer.into_inner();
    if let Err(io_err) = raw.sync_data().await {
        let _ = raw.set_len(current_offset).await;
        return Err(StreamChunkWriteError::DiskIo(io_err));
    }
    Ok(current_offset.saturating_add(written_in_patch))
}

pub async fn tus_patch(
    State(state): State<Arc<DataGatewayState>>,
    Path(upload_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let (project_ref, _, caller_role) = match authenticate_storage_compat_request(&state, &headers)
    {
        Ok(res) => res,
        Err(resp) => return resp,
    };
    if let Err(err) = state
        .storage_compat
        .sync_tus_upload_with_cluster(&upload_id, true)
        .await
    {
        return storage_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Failed to synchronize distributed TUS state: {err}"),
        );
    }

    let declared_content_len = headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok());
    if let Some(cl) = declared_content_len {
        if cl > TUS_PATCH_BODY_LIMIT_BYTES as u64 {
            return storage_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "TUS PATCH chunk exceeds maximum allowed chunk size",
            );
        }
    }

    let (spool_path, current_offset, total_size) = {
        let Some(mut upload) = state.storage_compat.tus_uploads.get_mut(&upload_id) else {
            return storage_error(StatusCode::NOT_FOUND, "Upload not found");
        };
        if project_ref != upload.project_ref {
            return storage_error(StatusCode::NOT_FOUND, "Upload not found");
        }
        if upload.state == "writing" || upload.state == "finalizing" {
            return storage_error(StatusCode::LOCKED, "Upload is busy");
        }
        if upload.state == "complete" {
            return storage_error(StatusCode::CONFLICT, "Upload already completed");
        }
        let requested_offset = headers
            .get("upload-offset")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(upload.offset);
        if requested_offset != upload.offset {
            return storage_error(StatusCode::CONFLICT, "Upload-Offset mismatch");
        }
        if let Some(cl) = declared_content_len {
            if upload.offset.saturating_add(cl) > upload.total_size {
                return storage_error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Upload exceeded Upload-Length",
                );
            }
        }
        upload.state = "writing".to_owned();
        upload.updated_at = now_epoch_secs();
        (upload.spool_path.clone(), upload.offset, upload.total_size)
    };

    let mut lease_guard = TusWriteLeaseGuard::new(&state.storage_compat, upload_id.clone());

    let new_offset =
        match stream_patch_body_to_spool(&spool_path, current_offset, total_size, body).await {
            Ok(off) => off,
            Err(StreamChunkWriteError::PayloadTooLarge(msg)) => {
                return storage_error(StatusCode::PAYLOAD_TOO_LARGE, msg);
            }
            Err(StreamChunkWriteError::BadStream(msg)) => {
                return storage_error(
                    StatusCode::BAD_REQUEST,
                    &format!("Interrupted TUS PATCH stream: {msg}"),
                );
            }
            Err(StreamChunkWriteError::DiskIo(err)) => {
                return storage_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &format!("Failed to write TUS chunk: {err}"),
                );
            }
        };

    if let Some(store) = state.storage_compat.cluster_tus_store() {
        let delta_len = usize::try_from(new_offset.saturating_sub(current_offset)).unwrap_or(0);
        let mut chunk_buf = vec![0u8; delta_len];
        if delta_len > 0 {
            let read_res = async {
                use tokio::io::AsyncReadExt;
                let mut f = tokio::fs::File::open(&spool_path).await?;
                f.seek(std::io::SeekFrom::Start(current_offset)).await?;
                f.read_exact(&mut chunk_buf).await?;
                Ok::<(), std::io::Error>(())
            }
            .await;
            if let Err(err) = read_res {
                return storage_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &format!("Failed to read TUS chunk for cluster replication: {err}"),
                );
            }
        }
        match store
            .append_chunk_cas(
                &upload_id,
                current_offset,
                bytes::Bytes::from(chunk_buf),
                now_epoch_secs(),
            )
            .await
        {
            Ok(crate::tus_cluster_store::TusAppendOutcome::Advanced { .. }) => {}
            Ok(
                crate::tus_cluster_store::TusAppendOutcome::OffsetMismatch { .. }
                | crate::tus_cluster_store::TusAppendOutcome::Completed,
            ) => {
                if let Ok(f) = tokio::fs::OpenOptions::new()
                    .write(true)
                    .open(&spool_path)
                    .await
                {
                    let _ = f.set_len(current_offset).await;
                }
                return storage_error(StatusCode::CONFLICT, "Upload-Offset mismatch");
            }
            Ok(crate::tus_cluster_store::TusAppendOutcome::NotFound) => {
                return storage_error(StatusCode::NOT_FOUND, "Upload not found");
            }
            Err(err) => {
                if let Ok(f) = tokio::fs::OpenOptions::new()
                    .write(true)
                    .open(&spool_path)
                    .await
                {
                    let _ = f.set_len(current_offset).await;
                }
                return storage_error(StatusCode::INTERNAL_SERVER_ERROR, &err);
            }
        }
    }

    let is_final = new_offset == total_size;
    let persisted_snapshot =
        if let Some(mut upload) = state.storage_compat.tus_uploads.get_mut(&upload_id) {
            upload.offset = new_offset;
            upload.updated_at = now_epoch_secs();
            if is_final {
                upload.state = "finalizing".to_owned();
            } else {
                upload.state = "pending".to_owned();
            }
            Some(upload.clone())
        } else {
            None
        };

    if let Some(ref snap) = persisted_snapshot {
        if let Err(err) = persist_tus_upload_meta(snap).await {
            return storage_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("Failed to update TUS session offset metadata: {err}"),
            );
        }
    }

    if is_final {
        if let Some(meta) = persisted_snapshot {
            let live_authz = headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok());
            let live_apikey = headers.get("apikey").and_then(|v| v.to_str().ok());
            let effective_role = if meta.authorization.is_none() && meta.apikey.is_none() {
                caller_role
            } else {
                meta.role
            };

            if state.storage_upstream_url.trim().is_empty() {
                let mut saved_headers = HeaderMap::new();
                if let Some(authz) = live_authz.or(meta.authorization.as_deref()) {
                    if let Ok(hv) = HeaderValue::from_str(authz) {
                        saved_headers.insert(axum::http::header::AUTHORIZATION, hv);
                    }
                }
                if let Some(key) = live_apikey.or(meta.apikey.as_deref()) {
                    if let Ok(hv) = HeaderValue::from_str(key) {
                        saved_headers.insert(HeaderName::from_static("apikey"), hv);
                    }
                }
                match crate::storage_engine::store_uploaded_file_from_disk(
                    &state,
                    &meta.project_ref,
                    effective_role,
                    &saved_headers,
                    &meta.bucket,
                    &meta.object_name,
                    &meta.spool_path,
                    &meta.content_type,
                    &meta.cache_control,
                    meta.upsert,
                )
                .await
                {
                    Ok(_) => {
                        lease_guard.defuse();
                        let done_at = now_epoch_secs();
                        if let Some(store) = state.storage_compat.cluster_tus_store() {
                            let _ = store.complete_and_purge_chunks(&upload_id, done_at).await;
                        }
                        if let Some(mut upload) =
                            state.storage_compat.tus_uploads.get_mut(&upload_id)
                        {
                            upload.state = "complete".to_owned();
                            upload.updated_at = done_at;
                        }
                        remove_tus_spool_and_meta(&meta.spool_path).await;
                    }
                    Err(err_resp) => {
                        return err_resp;
                    }
                }
            } else {
                let upstream = state.storage_upstream_url.trim_end_matches('/');
                let target = format!(
                    "{upstream}/storage/v1/object/{}/{}",
                    meta.bucket,
                    meta.object_name.trim_start_matches('/')
                );
                let file = match tokio::fs::File::open(&meta.spool_path).await {
                    Ok(f) => f,
                    Err(err) => {
                        return storage_error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            &format!("Failed to open spooled TUS object: {err}"),
                        );
                    }
                };
                let mut req = apply_upstream_storage_auth(
                    state.auth_admin.tenants_dir(),
                    state.http.post(&target),
                    &meta.project_ref,
                    effective_role,
                    live_authz.or(meta.authorization.as_deref()),
                    live_apikey.or(meta.apikey.as_deref()),
                )
                .header("content-type", meta.content_type.as_str())
                .body(reqwest::Body::from(file));
                if meta.upsert {
                    req = req.header("x-upsert", "true");
                }
                match req.send().await {
                    Ok(resp) if resp.status().is_success() => {
                        lease_guard.defuse();
                        let done_at = now_epoch_secs();
                        if let Some(store) = state.storage_compat.cluster_tus_store() {
                            let _ = store.complete_and_purge_chunks(&upload_id, done_at).await;
                        }
                        if let Some(mut upload) =
                            state.storage_compat.tus_uploads.get_mut(&upload_id)
                        {
                            upload.state = "complete".to_owned();
                            upload.updated_at = done_at;
                        }
                        remove_tus_spool_and_meta(&meta.spool_path).await;
                    }
                    Ok(resp) => {
                        let code = StatusCode::from_u16(resp.status().as_u16())
                            .unwrap_or(StatusCode::BAD_GATEWAY);
                        let msg = resp
                            .text()
                            .await
                            .unwrap_or_else(|_| "Upstream object persist failed".to_owned());
                        return storage_error(code, &msg);
                    }
                    Err(_) => {
                        return storage_error(
                            StatusCode::BAD_GATEWAY,
                            "Object storage upstream unavailable while finalizing TUS upload",
                        );
                    }
                }
            }
        }
    } else {
        lease_guard.defuse();
    }

    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::NO_CONTENT;
    let h = resp.headers_mut();
    h.insert("Tus-Resumable", HeaderValue::from_static(TUS_VERSION));
    if let Ok(v) = HeaderValue::from_str(&new_offset.to_string()) {
        h.insert("Upload-Offset", v);
    }
    resp
}

pub async fn tus_delete(
    State(state): State<Arc<DataGatewayState>>,
    Path(upload_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let (project_ref, _, _) = match authenticate_storage_compat_request(&state, &headers) {
        Ok(res) => res,
        Err(resp) => return resp,
    };
    let _ = state
        .storage_compat
        .sync_tus_upload_with_cluster(&upload_id, false)
        .await;
    let spool_path = {
        let Some(upload) = state.storage_compat.tus_uploads.get(&upload_id) else {
            return storage_error(StatusCode::NOT_FOUND, "Upload not found");
        };
        if project_ref != upload.project_ref {
            return storage_error(StatusCode::NOT_FOUND, "Upload not found");
        }
        upload.spool_path.clone()
    };
    if let Some(store) = state.storage_compat.cluster_tus_store() {
        let _ = store.delete_session(&upload_id).await;
    }
    state.storage_compat.tus_uploads.remove(&upload_id);
    remove_tus_spool_and_meta(&spool_path).await;
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::NO_CONTENT;
    resp.headers_mut()
        .insert("Tus-Resumable", HeaderValue::from_static(TUS_VERSION));
    resp
}
