//! TUS 1.0.0 Resumable Upload engine (`/storage/v1/upload/resumable/*`) and
//! Stateless HMAC-SHA256 Single/Batch Signed Download & Signed Upload URLs
//! (`/storage/v1/object/sign/*`, `/storage/v1/object/upload/sign/*`,
//! `/storage/v1/render/image/sign/*`) for `supacloud-standalone`.
//!
//! Uses `supacloud_dataplane_core::storage_protocol` (`StorageTokenCodec` &
//! `StorageSignedClaims`) for 100% wire compatibility with hosted `data-gateway`.

use crate::project_state::{
    anonymous_standalone_credential, extract_raw_token_from_headers_or_query,
    resolve_standalone_credential, ResolvedStandaloneCredential,
};
use crate::storage_local::{
    authorize_storage_operation, commit_staged_file_to_storage, serve_object_download, storage_err,
    stream_body_to_storage, validate_bucket_and_object, verify_storage_principal,
    with_storage_cors, LocalStorageState,
};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, head, options, post};
use axum::{Json, Router};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path as StdPath, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_dataplane_core::storage_helpers::{parse_tus_upload_metadata, ImageTransformSpec};
use supacloud_dataplane_core::storage_protocol::{build_signed_upload_path, StorageSignedClaims};
use tokio::io::{AsyncSeekExt, AsyncWriteExt, BufWriter};
use uuid::Uuid;

const TUS_VERSION: &str = "1.0.0";
pub const TUS_PATCH_BODY_LIMIT_BYTES: usize = 64 * 1024 * 1024;
pub const SIGNED_UPLOAD_BODY_LIMIT_BYTES: usize = 1024 * 1024 * 1024;
pub const TUS_UPLOAD_TTL_SECS: u64 = 24 * 60 * 60;

#[derive(Debug, Clone)]
pub struct StandaloneTusUpload {
    pub id: String,
    pub cred: ResolvedStandaloneCredential,
    pub bucket: String,
    pub object_name: String,
    pub content_type: String,
    pub cache_control: String,
    pub upsert: bool,
    pub total_size: u64,
    pub offset: u64,
    pub spool_path: PathBuf,
    pub updated_at: u64,
    pub write_lock: Arc<tokio::sync::Mutex<()>>,
}

#[derive(Debug, Deserialize)]
struct SignUrlBody {
    #[serde(rename = "expiresIn")]
    pub expires_in: Option<u64>,
    #[serde(default)]
    pub transform: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct BatchSignUrlBody {
    #[serde(rename = "expiresIn")]
    pub expires_in: Option<u64>,
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub transform: Option<Value>,
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1_700_000_000)
}

fn tus_base_headers(resp: &mut Response, max_bytes: u64) {
    let h = resp.headers_mut();
    h.insert("tus-resumable", HeaderValue::from_static(TUS_VERSION));
    h.insert("tus-version", HeaderValue::from_static(TUS_VERSION));
    h.insert(
        "tus-extension",
        HeaderValue::from_static("creation,creation-with-upload,termination"),
    );
    if let Ok(hv) = HeaderValue::from_str(&max_bytes.to_string()) {
        h.insert("tus-max-size", hv);
    }
}

async fn tus_options(State(state): State<Arc<LocalStorageState>>) -> Response {
    let mut resp = StatusCode::NO_CONTENT.into_response();
    tus_base_headers(&mut resp, state.max_object_bytes);
    with_storage_cors(resp)
}

const TUS_STREAM_BUFFER_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedStandaloneTusMeta {
    id: String,
    raw_uuid: String,
    role: String,
    sub: Option<String>,
    claims_json: String,
    is_service_role: bool,
    bucket: String,
    object_name: String,
    content_type: String,
    cache_control: String,
    upsert: bool,
    total_size: u64,
    offset: u64,
    updated_at: u64,
}

fn is_safe_uuid_stem(raw_uuid: &str) -> bool {
    !raw_uuid.is_empty()
        && raw_uuid.len() <= 96
        && raw_uuid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn standalone_meta_path(spool_path: &StdPath) -> PathBuf {
    spool_path.with_extension("meta.json")
}

async fn persist_standalone_tus_meta(record: &StandaloneTusUpload) -> std::io::Result<()> {
    let Some((raw_uuid, _)) = record.id.split_once('.') else {
        return Ok(());
    };
    let meta_path = standalone_meta_path(&record.spool_path);
    let Some(parent) = meta_path.parent() else {
        return Ok(());
    };
    tokio::fs::create_dir_all(parent).await?;
    let payload = serde_json::to_vec(&PersistedStandaloneTusMeta {
        id: record.id.clone(),
        raw_uuid: raw_uuid.to_owned(),
        role: record.cred.role.clone(),
        sub: record.cred.sub.clone(),
        claims_json: record.cred.claims_json.clone(),
        is_service_role: record.cred.is_service_role,
        bucket: record.bucket.clone(),
        object_name: record.object_name.clone(),
        content_type: record.content_type.clone(),
        cache_control: record.cache_control.clone(),
        upsert: record.upsert,
        total_size: record.total_size,
        offset: record.offset,
        updated_at: record.updated_at,
    })
    .map_err(std::io::Error::other)?;
    let tmp_path = parent.join(format!(".{raw_uuid}.meta.tmp-{}", Uuid::new_v4()));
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
    if let Err(e) = async {
        file.write_all(&payload).await?;
        file.sync_data().await?;
        Ok::<(), std::io::Error>(())
    }
    .await
    {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(e);
    }
    drop(file);
    if let Err(e) = tokio::fs::rename(&tmp_path, &meta_path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(e);
    }
    Ok(())
}

async fn remove_standalone_spool_and_meta(spool_path: &StdPath) {
    let _ = tokio::fs::remove_file(spool_path).await;
    let _ = tokio::fs::remove_file(standalone_meta_path(spool_path)).await;
}

pub fn hydrate_standalone_tus_uploads_sync(state: &LocalStorageState) {
    let Ok(rd) = std::fs::read_dir(&state.tus_spool_dir) else {
        return;
    };
    let now = now_epoch_secs();
    for entry in rd.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(raw_uuid) = name_str.strip_suffix(".meta.json") else {
            continue;
        };
        if !is_safe_uuid_stem(raw_uuid) {
            continue;
        }
        let meta_path = state.tus_spool_dir.join(name_str);
        let part_path = state.tus_spool_dir.join(format!("{raw_uuid}.part"));
        let Ok(meta_stat) = std::fs::symlink_metadata(&meta_path) else {
            continue;
        };
        let Ok(part_stat) = std::fs::symlink_metadata(&part_path) else {
            continue;
        };
        if meta_stat.file_type().is_symlink()
            || !meta_stat.is_file()
            || part_stat.file_type().is_symlink()
            || !part_stat.is_file()
        {
            continue;
        }
        let Ok(bytes) = std::fs::read(&meta_path) else {
            continue;
        };
        let Ok(meta) = serde_json::from_slice::<PersistedStandaloneTusMeta>(&bytes) else {
            continue;
        };
        if meta.raw_uuid != raw_uuid || state.tus_uploads.contains_key(&meta.id) {
            continue;
        }
        let Some((id_uuid, sig)) = meta.id.split_once('.') else {
            continue;
        };
        if id_uuid != raw_uuid
            || !state
                .token_codec
                .verify_signature(&format!("tus:{raw_uuid}"), sig)
        {
            continue;
        }
        if now.saturating_sub(meta.updated_at) >= TUS_UPLOAD_TTL_SECS {
            let _ = std::fs::remove_file(&part_path);
            let _ = std::fs::remove_file(&meta_path);
            continue;
        }
        let mut part_len = part_stat.len();
        if part_len > meta.total_size {
            if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&part_path) {
                let _ = f.set_len(meta.total_size);
                part_len = meta.total_size;
            }
        }
        let record = StandaloneTusUpload {
            id: meta.id.clone(),
            cred: ResolvedStandaloneCredential {
                role: meta.role,
                sub: meta.sub,
                claims_json: meta.claims_json,
                translated_jwt: String::new(),
                is_service_role: meta.is_service_role,
                apikey_kind: "persisted",
            },
            bucket: meta.bucket,
            object_name: meta.object_name,
            content_type: meta.content_type,
            cache_control: meta.cache_control,
            upsert: meta.upsert,
            total_size: meta.total_size,
            offset: part_len.min(meta.total_size),
            spool_path: part_path,
            updated_at: meta.updated_at,
            write_lock: Arc::new(tokio::sync::Mutex::new(())),
        };
        state.tus_uploads.entry(meta.id).or_insert(record);
    }
}

async fn stream_body_into_spool_at(
    spool_path: &StdPath,
    start_offset: u64,
    total_size: u64,
    max_chunk_bytes: u64,
    body: Body,
) -> Result<u64, Response> {
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .open(spool_path)
        .await
        .map_err(|e| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolError",
                e.to_string(),
            )
        })?;
    file.set_len(start_offset).await.map_err(|e| {
        storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SpoolError",
            e.to_string(),
        )
    })?;
    file.seek(std::io::SeekFrom::Start(start_offset))
        .await
        .map_err(|e| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolError",
                e.to_string(),
            )
        })?;

    let mut writer = BufWriter::with_capacity(TUS_STREAM_BUFFER_BYTES, file);
    let mut chunk_written = 0u64;
    let mut stream = body.into_data_stream();
    while let Some(next) = stream.next().await {
        let chunk = match next {
            Ok(c) => c,
            Err(err) => {
                let raw = writer.into_inner();
                let _ = raw.set_len(start_offset).await;
                let msg = err.to_string();
                let status = if msg.to_ascii_lowercase().contains("length limit") {
                    StatusCode::PAYLOAD_TOO_LARGE
                } else {
                    StatusCode::BAD_REQUEST
                };
                return Err(storage_err(status, "StreamReadError", msg));
            }
        };
        if chunk.is_empty() {
            continue;
        }
        chunk_written = chunk_written.saturating_add(chunk.len() as u64);
        if chunk_written > max_chunk_bytes {
            let raw = writer.into_inner();
            let _ = raw.set_len(start_offset).await;
            return Err(storage_err(
                StatusCode::PAYLOAD_TOO_LARGE,
                "EntityTooLarge",
                "TUS chunk exceeds maximum allowed chunk size",
            ));
        }
        if start_offset.saturating_add(chunk_written) > total_size {
            let raw = writer.into_inner();
            let _ = raw.set_len(start_offset).await;
            return Err(storage_err(
                StatusCode::BAD_REQUEST,
                "InvalidInput",
                "Chunk exceeds declared Upload-Length",
            ));
        }
        if let Err(e) = writer.write_all(&chunk).await {
            let raw = writer.into_inner();
            let _ = raw.set_len(start_offset).await;
            return Err(storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolWriteError",
                e.to_string(),
            ));
        }
    }
    if let Err(e) = writer.flush().await {
        let raw = writer.into_inner();
        let _ = raw.set_len(start_offset).await;
        return Err(storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SpoolWriteError",
            e.to_string(),
        ));
    }
    let raw = writer.into_inner();
    if let Err(e) = raw.sync_data().await {
        let _ = raw.set_len(start_offset).await;
        return Err(storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SpoolWriteError",
            e.to_string(),
        ));
    }
    Ok(start_offset.saturating_add(chunk_written))
}

async fn tus_create(
    State(state): State<Arc<LocalStorageState>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    reclaim_expired_tus_uploads(&state, now_epoch_secs()).await;

    let cred = match verify_storage_principal(&headers, None, &state.secrets) {
        Ok(c) => c,
        Err(resp) => return resp,
    };

    let Some(total_size) = headers
        .get("upload-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    else {
        return storage_err(
            StatusCode::BAD_REQUEST,
            "InvalidInput",
            "Missing or invalid Upload-Length header",
        );
    };
    if total_size > state.max_object_bytes {
        return storage_err(
            StatusCode::PAYLOAD_TOO_LARGE,
            "EntityTooLarge",
            "Upload-Length exceeds maximum allowed object size",
        );
    }

    let raw_meta = headers
        .get("upload-metadata")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let meta = parse_tus_upload_metadata(raw_meta);
    let bucket = meta
        .get("bucketName")
        .or_else(|| meta.get("bucket"))
        .map(|s| s.trim().to_owned())
        .unwrap_or_default();
    let raw_obj = meta
        .get("objectName")
        .or_else(|| meta.get("filename"))
        .map(|s| s.trim().to_owned())
        .unwrap_or_default();
    let clean_key = match validate_bucket_and_object(&bucket, Some(&raw_obj)) {
        Ok(Some(k)) => k,
        Ok(None) => {
            return storage_err(
                StatusCode::BAD_REQUEST,
                "InvalidKey",
                "Missing objectName in Upload-Metadata",
            )
        }
        Err(resp) => return resp,
    };
    let content_type = meta
        .get("contentType")
        .filter(|s| !s.trim().is_empty())
        .cloned()
        .unwrap_or_else(|| "application/octet-stream".to_owned());
    let cache_control = meta
        .get("cacheControl")
        .filter(|s| !s.trim().is_empty())
        .cloned()
        .unwrap_or_else(|| "3600".to_owned());
    let upsert = headers
        .get("x-upsert")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("true"))
        || meta
            .get("upsert")
            .is_some_and(|v| v.eq_ignore_ascii_case("true"));

    if let Err(resp) = authorize_storage_operation(
        &state,
        &cred,
        &bucket,
        &clean_key,
        true,
        Some(total_size),
        Some(&content_type),
    )
    .await
    {
        return resp;
    }

    let _ = tokio::fs::create_dir_all(&state.tus_spool_dir).await;
    let raw_uuid = Uuid::new_v4().to_string();
    let sig = state.token_codec.sign_message(&format!("tus:{raw_uuid}"));
    let upload_id = format!("{raw_uuid}.{sig}");
    let spool_path = state.tus_spool_dir.join(format!("{raw_uuid}.part"));

    if let Err(e) = tokio::fs::File::create(&spool_path).await {
        return storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SpoolError",
            e.to_string(),
        );
    }

    let initial_offset = match stream_body_into_spool_at(
        &spool_path,
        0,
        total_size,
        TUS_PATCH_BODY_LIMIT_BYTES as u64,
        body,
    )
    .await
    {
        Ok(off) => off,
        Err(err_resp) => {
            let _ = tokio::fs::remove_file(&spool_path).await;
            return err_resp;
        }
    };

    let record = StandaloneTusUpload {
        id: upload_id.clone(),
        cred: cred.clone(),
        bucket: bucket.clone(),
        object_name: clean_key.clone(),
        content_type: content_type.clone(),
        cache_control: cache_control.clone(),
        upsert,
        total_size,
        offset: initial_offset,
        spool_path: spool_path.clone(),
        updated_at: now_epoch_secs(),
        write_lock: Arc::new(tokio::sync::Mutex::new(())),
    };

    if initial_offset == total_size {
        let commit_res = commit_staged_file_to_storage(
            &state,
            &cred,
            &bucket,
            &clean_key,
            &spool_path,
            &content_type,
            &cache_control,
            upsert,
        )
        .await;
        let _ = tokio::fs::remove_file(&spool_path).await;
        if let Err(resp) = commit_res {
            return resp;
        }
    } else {
        if let Err(e) = persist_standalone_tus_meta(&record).await {
            let _ = tokio::fs::remove_file(&spool_path).await;
            return storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolWriteError",
                e.to_string(),
            );
        }
        state.tus_uploads.insert(upload_id.clone(), record);
    }

    let loc_path = resolve_public_tus_location(&headers, &upload_id);
    let mut resp = StatusCode::CREATED.into_response();
    tus_base_headers(&mut resp, state.max_object_bytes);
    if let Ok(hv) = HeaderValue::from_str(&loc_path) {
        resp.headers_mut().insert(axum::http::header::LOCATION, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(&initial_offset.to_string()) {
        resp.headers_mut().insert("upload-offset", hv);
    }
    with_storage_cors(resp)
}

fn resolve_public_tus_location(headers: &HeaderMap, upload_id: &str) -> String {
    let rel = format!("/storage/v1/upload/resumable/{upload_id}");
    let Some(host) = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(axum::http::header::HOST))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return rel;
    };
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("http");
    format!("{proto}://{host}{rel}")
}

fn verify_tus_capability_and_caller(
    state: &LocalStorageState,
    upload_id: &str,
    headers: &HeaderMap,
) -> Result<(), Response> {
    let Some((raw_uuid, sig)) = upload_id.split_once('.') else {
        return Err(storage_err(
            StatusCode::UNAUTHORIZED,
            "Unauthorized",
            "Invalid TUS upload capability token",
        ));
    };
    if !state
        .token_codec
        .verify_signature(&format!("tus:{raw_uuid}"), sig)
    {
        return Err(storage_err(
            StatusCode::UNAUTHORIZED,
            "Unauthorized",
            "Invalid TUS upload capability signature",
        ));
    }
    if !state.tus_uploads.contains_key(upload_id) {
        hydrate_standalone_tus_uploads_sync(state);
    }
    if extract_raw_token_from_headers_or_query(headers, None).is_some() {
        let caller = verify_storage_principal(headers, None, &state.secrets)?;
        if let Some(entry) = state.tus_uploads.get(upload_id) {
            if !caller.is_service_role
                && (caller.role != entry.cred.role || caller.sub != entry.cred.sub)
            {
                return Err(storage_err(
                    StatusCode::FORBIDDEN,
                    "Unauthorized",
                    "TUS upload belongs to a different principal",
                ));
            }
        }
    }
    Ok(())
}

async fn tus_head(
    State(state): State<Arc<LocalStorageState>>,
    Path(upload_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    reclaim_expired_tus_uploads(&state, now_epoch_secs()).await;
    if let Err(resp) = verify_tus_capability_and_caller(&state, &upload_id, &headers) {
        return resp;
    }
    let Some(entry) = state.tus_uploads.get(&upload_id) else {
        return storage_err(StatusCode::NOT_FOUND, "NotFound", "TUS upload not found");
    };
    let mut resp = StatusCode::OK.into_response();
    tus_base_headers(&mut resp, state.max_object_bytes);
    if let Ok(hv) = HeaderValue::from_str(&entry.offset.to_string()) {
        resp.headers_mut().insert("upload-offset", hv);
    }
    if let Ok(hv) = HeaderValue::from_str(&entry.total_size.to_string()) {
        resp.headers_mut().insert("upload-length", hv);
    }
    resp.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    with_storage_cors(resp)
}

async fn tus_patch(
    State(state): State<Arc<LocalStorageState>>,
    Path(upload_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = verify_tus_capability_and_caller(&state, &upload_id, &headers) {
        return resp;
    }
    let Some(client_offset) = headers
        .get("upload-offset")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    else {
        return storage_err(
            StatusCode::BAD_REQUEST,
            "InvalidInput",
            "Missing or invalid Upload-Offset header",
        );
    };

    let write_lock = {
        let Some(entry) = state.tus_uploads.get(&upload_id) else {
            return storage_err(StatusCode::NOT_FOUND, "NotFound", "TUS upload not found");
        };
        entry.write_lock.clone()
    };
    let Ok(_guard) = write_lock.try_lock() else {
        return storage_err(StatusCode::LOCKED, "Locked", "TUS upload is busy");
    };

    let snapshot = {
        let Some(entry) = state.tus_uploads.get(&upload_id) else {
            return storage_err(StatusCode::NOT_FOUND, "NotFound", "TUS upload not found");
        };
        entry.clone()
    };

    if client_offset != snapshot.offset {
        return storage_err(
            StatusCode::CONFLICT,
            "OffsetMismatch",
            format!(
                "Upload-Offset mismatch: expected {}, got {}",
                snapshot.offset, client_offset
            ),
        );
    }

    if let Some(cl) = headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        if cl > TUS_PATCH_BODY_LIMIT_BYTES as u64 {
            return storage_err(
                StatusCode::PAYLOAD_TOO_LARGE,
                "EntityTooLarge",
                "TUS chunk exceeds maximum allowed chunk size",
            );
        }
        if snapshot.offset.saturating_add(cl) > snapshot.total_size {
            return storage_err(
                StatusCode::BAD_REQUEST,
                "InvalidInput",
                "Chunk exceeds declared Upload-Length",
            );
        }
    }

    let new_offset = match stream_body_into_spool_at(
        &snapshot.spool_path,
        snapshot.offset,
        snapshot.total_size,
        TUS_PATCH_BODY_LIMIT_BYTES as u64,
        body,
    )
    .await
    {
        Ok(off) => off,
        Err(err_resp) => return err_resp,
    };

    if new_offset == snapshot.total_size {
        let commit_res = commit_staged_file_to_storage(
            &state,
            &snapshot.cred,
            &snapshot.bucket,
            &snapshot.object_name,
            &snapshot.spool_path,
            &snapshot.content_type,
            &snapshot.cache_control,
            snapshot.upsert,
        )
        .await;
        if let Err(resp) = commit_res {
            return resp;
        }
        state.tus_uploads.remove(&upload_id);
        remove_standalone_spool_and_meta(&snapshot.spool_path).await;
    } else if let Some(mut entry) = state.tus_uploads.get_mut(&upload_id) {
        entry.offset = new_offset;
        entry.updated_at = now_epoch_secs();
        let updated = entry.clone();
        drop(entry);
        let _ = persist_standalone_tus_meta(&updated).await;
    }

    let mut resp = StatusCode::NO_CONTENT.into_response();
    tus_base_headers(&mut resp, state.max_object_bytes);
    if let Ok(hv) = HeaderValue::from_str(&new_offset.to_string()) {
        resp.headers_mut().insert("upload-offset", hv);
    }
    with_storage_cors(resp)
}

async fn tus_delete(
    State(state): State<Arc<LocalStorageState>>,
    Path(upload_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = verify_tus_capability_and_caller(&state, &upload_id, &headers) {
        return resp;
    }
    if let Some((_, removed)) = state.tus_uploads.remove(&upload_id) {
        remove_standalone_spool_and_meta(&removed.spool_path).await;
    }
    let mut resp = StatusCode::NO_CONTENT.into_response();
    tus_base_headers(&mut resp, state.max_object_bytes);
    with_storage_cors(resp)
}

pub async fn reclaim_expired_tus_uploads(state: &LocalStorageState, now: u64) {
    hydrate_standalone_tus_uploads_sync(state);
    let mut stale_paths = Vec::new();
    state.tus_uploads.retain(|_, item| {
        if now.saturating_sub(item.updated_at) >= TUS_UPLOAD_TTL_SECS {
            stale_paths.push(item.spool_path.clone());
            false
        } else {
            true
        }
    });
    for p in stale_paths {
        remove_standalone_spool_and_meta(&p).await;
    }
}

fn mint_signed_download_relative_url(
    state: &LocalStorageState,
    bucket: &str,
    clean_key: &str,
    expires_at: u64,
    transform: Option<&Value>,
) -> String {
    let transform_qs = transform.and_then(ImageTransformSpec::query_from_json);
    let scope = match transform_qs.as_deref() {
        Some(qs) => format!("transform:{qs}"),
        None => "object".to_owned(),
    };
    let claims = StorageSignedClaims {
        kind: "download".to_owned(),
        project_ref: state.secrets.project_ref.clone(),
        bucket: bucket.to_owned(),
        object_name: clean_key.to_owned(),
        expires_at,
        scope,
        upsert: false,
    };
    let token = state.token_codec.mint(&claims);
    match transform_qs {
        Some(qs) => format!(
            "/render/image/sign/{bucket}/{clean_key}?token={token}&expiresAt={expires_at}&{qs}"
        ),
        None => format!("/object/sign/{bucket}/{clean_key}?token={token}&expiresAt={expires_at}"),
    }
}

async fn create_signed_url(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<SignUrlBody>,
) -> Response {
    let cred = match verify_storage_principal(&headers, None, &state.secrets) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let clean_key = match validate_bucket_and_object(&bucket, Some(&key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid object key"),
    };
    if let Err(resp) =
        authorize_storage_operation(&state, &cred, &bucket, &clean_key, false, None, None).await
    {
        return resp;
    }
    let expires_in = body.expires_in.unwrap_or(3600).clamp(1, 86_400 * 7);
    let expires_at = now_epoch_secs() + expires_in;
    let signed_url = mint_signed_download_relative_url(
        &state,
        &bucket,
        &clean_key,
        expires_at,
        body.transform.as_ref(),
    );
    with_storage_cors(Json(json!({ "signedURL": signed_url })).into_response())
}

async fn create_signed_urls_batch(
    State(state): State<Arc<LocalStorageState>>,
    Path(bucket): Path<String>,
    headers: HeaderMap,
    Json(body): Json<BatchSignUrlBody>,
) -> Response {
    let cred = match verify_storage_principal(&headers, None, &state.secrets) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if body.paths.is_empty() || body.paths.len() > 1000 {
        return storage_err(
            StatusCode::BAD_REQUEST,
            "InvalidInput",
            "paths must contain between 1 and 1000 entries",
        );
    }
    let expires_in = body.expires_in.unwrap_or(3600).clamp(1, 86_400 * 7);
    let expires_at = now_epoch_secs() + expires_in;
    let mut out = Vec::with_capacity(body.paths.len());
    for raw in &body.paths {
        let Ok(Some(clean)) = validate_bucket_and_object(&bucket, Some(raw)) else {
            out.push(json!({
                "error": "Invalid object path",
                "path": raw,
                "signedURL": Value::Null,
            }));
            continue;
        };
        if authorize_storage_operation(&state, &cred, &bucket, &clean, false, None, None)
            .await
            .is_err()
        {
            out.push(json!({
                "error": "Either the object does not exist or you do not have access to it",
                "path": raw,
                "signedURL": Value::Null,
            }));
            continue;
        }
        let signed = mint_signed_download_relative_url(
            &state,
            &bucket,
            &clean,
            expires_at,
            body.transform.as_ref(),
        );
        out.push(json!({
            "error": Value::Null,
            "path": raw,
            "signedURL": signed,
        }));
    }
    with_storage_cors(Json(out).into_response())
}

async fn download_signed_object(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    Query(params): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    let method = req.method().clone();
    if method == Method::OPTIONS {
        return with_storage_cors(StatusCode::NO_CONTENT.into_response());
    }
    let clean_key = match validate_bucket_and_object(&bucket, Some(&key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid object key"),
    };
    let Some(token) = params.get("token").filter(|s| !s.is_empty()) else {
        return storage_err(
            StatusCode::UNAUTHORIZED,
            "Unauthorized",
            "Missing signed URL token",
        );
    };
    let Some(claims) = state.token_codec.verify(token) else {
        return storage_err(
            StatusCode::UNAUTHORIZED,
            "Unauthorized",
            "Invalid signed URL token",
        );
    };
    if claims.kind != "download"
        || claims.bucket != bucket
        || claims.object_name != clean_key
        || claims.expires_at <= now_epoch_secs()
    {
        return storage_err(
            StatusCode::UNAUTHORIZED,
            "Unauthorized",
            "Expired or mismatched signed URL token",
        );
    }

    let path_is_render = req.uri().path().contains("/render/image/sign/");
    let query = req.uri().query().map(ToOwned::to_owned);
    let query_transform = ImageTransformSpec::from_query(query.as_deref());
    let signed_transform = if let Some(signed_qs) = claims.scope.strip_prefix("transform:") {
        if !path_is_render {
            return storage_err(
                StatusCode::UNAUTHORIZED,
                "Unauthorized",
                "Signed transform token cannot download raw untransformed object",
            );
        }
        let Some(expected_spec) = ImageTransformSpec::from_query(Some(signed_qs)) else {
            return storage_err(
                StatusCode::UNAUTHORIZED,
                "Unauthorized",
                "Invalid signed transform scope",
            );
        };
        if query_transform.as_ref() != Some(&expected_spec) {
            return storage_err(
                StatusCode::UNAUTHORIZED,
                "Unauthorized",
                "Signed transform URL parameters were tampered",
            );
        }
        Some(expected_spec)
    } else if claims.scope == "object" || claims.scope.is_empty() {
        if path_is_render || query_transform.is_some() {
            return storage_err(
                StatusCode::UNAUTHORIZED,
                "Unauthorized",
                "Signed object token does not authorize image transformations",
            );
        }
        None
    } else {
        return storage_err(
            StatusCode::UNAUTHORIZED,
            "Unauthorized",
            "Unsupported signed URL scope",
        );
    };

    let anon_cred = anonymous_standalone_credential(&state.secrets).expect("anon fallback");
    serve_object_download(
        &state,
        &method,
        req.headers(),
        &anon_cred,
        &bucket,
        &clean_key,
        query.as_deref(),
        true,
        false,
        signed_transform,
    )
    .await
}

async fn create_signed_upload(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let cred = match verify_storage_principal(&headers, None, &state.secrets) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let clean_key = match validate_bucket_and_object(&bucket, Some(&key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid object key"),
    };
    if let Err(resp) =
        authorize_storage_operation(&state, &cred, &bucket, &clean_key, true, None, None).await
    {
        return resp;
    }
    let upsert = headers
        .get("x-upsert")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("true"));
    let claims = StorageSignedClaims {
        kind: "upload".to_owned(),
        project_ref: state.secrets.project_ref.clone(),
        bucket: bucket.clone(),
        object_name: clean_key.clone(),
        expires_at: now_epoch_secs() + 7200,
        scope: "upload".to_owned(),
        upsert,
    };
    let token = state.token_codec.mint(&claims);
    with_storage_cors(
        Json(json!({
            "url": build_signed_upload_path(&bucket, &clean_key, &token),
            "token": token,
        }))
        .into_response(),
    )
}

async fn put_signed_upload(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    Query(params): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let clean_key = match validate_bucket_and_object(&bucket, Some(&key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid object key"),
    };
    let Some(token) = params.get("token").filter(|s| !s.is_empty()) else {
        return storage_err(
            StatusCode::UNAUTHORIZED,
            "Unauthorized",
            "Missing signed upload token",
        );
    };
    let Some(claims) = state.token_codec.verify(token) else {
        return storage_err(
            StatusCode::UNAUTHORIZED,
            "Unauthorized",
            "Invalid signed upload token",
        );
    };
    if claims.kind != "upload"
        || claims.bucket != bucket
        || claims.object_name != clean_key
        || claims.expires_at <= now_epoch_secs()
    {
        return storage_err(
            StatusCode::UNAUTHORIZED,
            "Unauthorized",
            "Expired or mismatched signed upload token",
        );
    }

    // Signed upload token already authorized write access at mint time; commit using service_role.
    let svc_cred = resolve_standalone_credential(Some(&state.secrets.secret_key), &state.secrets)
        .expect("service_role credential");
    match stream_body_to_storage(
        &state,
        &svc_cred,
        &headers,
        &bucket,
        &clean_key,
        body,
        claims.upsert,
    )
    .await
    {
        Ok(val) => with_storage_cors(Json(val).into_response()),
        Err(resp) => resp,
    }
}

pub(crate) fn attach_tus_and_signed_routes(
    router: Router<Arc<LocalStorageState>>,
) -> Router<Arc<LocalStorageState>> {
    router
        .route(
            "/storage/v1/upload/resumable",
            options(tus_options)
                .post(tus_create)
                .layer(DefaultBodyLimit::max(TUS_PATCH_BODY_LIMIT_BYTES)),
        )
        .route(
            "/storage/v1/upload/resumable/{upload_id}",
            head(tus_head)
                .patch(tus_patch)
                .delete(tus_delete)
                .options(tus_options)
                .layer(DefaultBodyLimit::max(TUS_PATCH_BODY_LIMIT_BYTES)),
        )
        .route(
            "/storage/v1/object/sign/{bucket}",
            post(create_signed_urls_batch),
        )
        .route(
            "/storage/v1/object/sign/{bucket}/{*key}",
            post(create_signed_url)
                .get(download_signed_object)
                .head(download_signed_object),
        )
        .route(
            "/storage/v1/render/image/sign/{bucket}/{*key}",
            get(download_signed_object).head(download_signed_object),
        )
        .route(
            "/storage/v1/object/upload/sign/{bucket}/{*key}",
            post(create_signed_upload)
                .put(put_signed_upload)
                .layer(DefaultBodyLimit::max(SIGNED_UPLOAD_BODY_LIMIT_BYTES)),
        )
}
