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
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, head, options, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_dataplane_core::storage_helpers::{parse_tus_upload_metadata, ImageTransformSpec};
use supacloud_dataplane_core::storage_protocol::{build_signed_upload_path, StorageSignedClaims};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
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

async fn tus_create(
    State(state): State<Arc<LocalStorageState>>,
    headers: HeaderMap,
    body: Bytes,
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

    let mut file = match tokio::fs::File::create(&spool_path).await {
        Ok(f) => f,
        Err(e) => {
            return storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolError",
                e.to_string(),
            )
        }
    };

    let mut initial_offset = 0u64;
    if !body.is_empty() {
        if body.len() as u64 > total_size {
            let _ = tokio::fs::remove_file(&spool_path).await;
            return storage_err(
                StatusCode::BAD_REQUEST,
                "InvalidInput",
                "Initial TUS body exceeds Upload-Length",
            );
        }
        if let Err(e) = file.write_all(&body).await {
            let _ = tokio::fs::remove_file(&spool_path).await;
            return storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolWriteError",
                e.to_string(),
            );
        }
        let _ = file.flush().await;
        initial_offset = body.len() as u64;
    }
    drop(file);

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
    body: Bytes,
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

    let new_offset = snapshot.offset.saturating_add(body.len() as u64);
    if new_offset > snapshot.total_size {
        return storage_err(
            StatusCode::BAD_REQUEST,
            "InvalidInput",
            "Chunk exceeds declared Upload-Length",
        );
    }

    let mut file = match tokio::fs::OpenOptions::new()
        .write(true)
        .open(&snapshot.spool_path)
        .await
    {
        Ok(f) => f,
        Err(e) => {
            return storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolError",
                e.to_string(),
            )
        }
    };
    if file
        .seek(std::io::SeekFrom::Start(snapshot.offset))
        .await
        .is_err()
        || file.write_all(&body).await.is_err()
        || file.flush().await.is_err()
    {
        return storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SpoolWriteError",
            "Failed to append TUS chunk",
        );
    }
    drop(file);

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
        let _ = tokio::fs::remove_file(&snapshot.spool_path).await;
    } else if let Some(mut entry) = state.tus_uploads.get_mut(&upload_id) {
        entry.offset = new_offset;
        entry.updated_at = now_epoch_secs();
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
        let _ = tokio::fs::remove_file(&removed.spool_path).await;
    }
    let mut resp = StatusCode::NO_CONTENT.into_response();
    tus_base_headers(&mut resp, state.max_object_bytes);
    with_storage_cors(resp)
}

pub async fn reclaim_expired_tus_uploads(state: &LocalStorageState, now: u64) {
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
        let _ = tokio::fs::remove_file(p).await;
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
