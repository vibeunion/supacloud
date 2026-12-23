//! Wave 15: unified Storage compatibility router hosted inside `supacloud-data-gateway`.
//!
//! Absorbs `packages/management-api/src/routes/storage-compat.ts` TUS resumable uploads,
//! signed download/upload URLs, and S3 compatible routing into the shared data-plane Router.

use crate::server::DataGatewayState;
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use dashmap::DashMap;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const TUS_VERSION: &str = "1.0.0";
/// Maximum bytes accepted by a single TUS `PATCH` request (64 MiB).
pub const TUS_PATCH_BODY_LIMIT_BYTES: usize = 64 * 1024 * 1024;
/// Maximum bytes accepted by a signed direct upload (`PUT .../object/upload/sign/...`, 1 GiB).
pub const SIGNED_UPLOAD_BODY_LIMIT_BYTES: usize = 1024 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct TusUpload {
    pub id: String,
    pub project_ref: String,
    pub bucket: String,
    pub object_name: String,
    pub content_type: String,
    pub total_size: u64,
    pub offset: u64,
    pub data: Vec<u8>,
    pub state: String,
    pub created_at: u64,
}

#[derive(Debug, Clone)]
pub struct SignedTokenRecord {
    pub token: String,
    pub project_ref: String,
    pub bucket: String,
    pub object_name: String,
    pub expires_at: u64,
    pub scope: String,
}

#[derive(Debug, Clone)]
pub struct SignedUploadRecord {
    pub token: String,
    pub project_ref: String,
    pub bucket: String,
    pub object_name: String,
    pub upsert: bool,
    pub expires_at: u64,
}

pub struct StorageCompatState {
    pub secret: Vec<u8>,
    pub max_tus_bytes: u64,
    pub tus_uploads: DashMap<String, TusUpload>,
    pub signed_urls: DashMap<String, SignedTokenRecord>,
    pub signed_uploads: DashMap<String, SignedUploadRecord>,
}

impl StorageCompatState {
    pub fn new(secret: impl Into<Vec<u8>>, max_tus_bytes: u64) -> Self {
        Self {
            secret: secret.into(),
            max_tus_bytes,
            tus_uploads: DashMap::new(),
            signed_urls: DashMap::new(),
            signed_uploads: DashMap::new(),
        }
    }

    pub fn from_env() -> Self {
        let secret = std::env::var("SUPACLOUD_STORAGE_SIGNING_SECRET")
            .or_else(|_| std::env::var("SUPACLOUD_INTERNAL_TOKEN"))
            .unwrap_or_else(|_| "supacloud-dev-storage-signing-secret".to_owned());
        let max_tus_bytes = std::env::var("TUS_PLATFORM_MAX_BYTES")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(6 * 1024 * 1024 * 1024);
        Self::new(secret.into_bytes(), max_tus_bytes)
    }

    pub fn sign(&self, message: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(&self.secret);
        hasher.update(b":");
        hasher.update(message.as_bytes());
        hex::encode(hasher.finalize())
    }

    pub fn verify_signature(&self, message: &str, token: &str) -> bool {
        let expected = self.sign(message);
        constant_time_eq(expected.as_bytes(), token.as_bytes())
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn project_ref_from(headers: &HeaderMap, fallback: &str) -> String {
    headers
        .get("x-project-ref")
        .or_else(|| headers.get("x-supacloud-project-ref"))
        .or_else(|| headers.get("x-supabase-project"))
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(',').next().unwrap_or(v).trim().to_owned())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| fallback.to_owned())
}

fn storage_error(status: StatusCode, message: &str) -> Response {
    (
        status,
        Json(json!({
            "statusCode": status.as_u16().to_string(),
            "error": status.canonical_reason().unwrap_or("Error"),
            "message": message,
        })),
    )
        .into_response()
}

fn parse_tus_metadata(raw: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for pair in raw.split(',') {
        let mut parts = pair.trim().splitn(2, ' ');
        let key = parts.next().unwrap_or("").trim();
        let val = parts.next().unwrap_or("").trim();
        if key.is_empty() || val.is_empty() {
            continue;
        }
        let decoded = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, val)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .unwrap_or_default();
        out.insert(key.to_owned(), decoded);
    }
    out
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
                "tus-resumable, upload-length, upload-metadata, upload-offset, content-type, authorization, apikey, x-project-ref, x-supacloud-project-ref, x-supabase-project, x-upsert",
            ),
        );
    }
    resp
}

pub async fn tus_create(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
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
    let metadata = headers
        .get("upload-metadata")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let meta = parse_tus_metadata(metadata);
    let project_ref = project_ref_from(&headers, "default");
    let bucket = meta
        .get("bucketName")
        .cloned()
        .unwrap_or_else(|| "default".to_owned());
    let object_name = meta
        .get("objectName")
        .cloned()
        .unwrap_or_else(|| format!("upload-{}", now_epoch_secs()));
    let content_type = meta
        .get("contentType")
        .cloned()
        .unwrap_or_else(|| "application/octet-stream".to_owned());
    let upload_id = format!("{project_ref}_{}", Uuid::new_v4());
    state.storage_compat.tus_uploads.insert(
        upload_id.clone(),
        TusUpload {
            id: upload_id.clone(),
            project_ref,
            bucket,
            object_name,
            content_type,
            total_size: upload_length,
            offset: 0,
            data: Vec::new(),
            state: "pending".to_owned(),
            created_at: now_epoch_secs(),
        },
    );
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
    let Some(upload) = state.storage_compat.tus_uploads.get(&upload_id) else {
        return storage_error(StatusCode::NOT_FOUND, "Upload not found");
    };
    let project_ref = project_ref_from(&headers, &upload.project_ref);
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

pub async fn tus_patch(
    State(state): State<Arc<DataGatewayState>>,
    Path(upload_id): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let Some(mut upload) = state.storage_compat.tus_uploads.get_mut(&upload_id) else {
        return storage_error(StatusCode::NOT_FOUND, "Upload not found");
    };
    let project_ref = project_ref_from(&headers, &upload.project_ref);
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
    let new_offset = upload.offset + body.len() as u64;
    if new_offset > upload.total_size {
        return storage_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Upload exceeded Upload-Length",
        );
    }
    upload.data.extend_from_slice(&body);
    upload.offset = new_offset;
    if upload.offset == upload.total_size {
        upload.state = "complete".to_owned();
    }
    let offset_value = upload.offset;
    drop(upload);
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::NO_CONTENT;
    let h = resp.headers_mut();
    h.insert("Tus-Resumable", HeaderValue::from_static(TUS_VERSION));
    if let Ok(v) = HeaderValue::from_str(&offset_value.to_string()) {
        h.insert("Upload-Offset", v);
    }
    resp
}

pub async fn tus_delete(
    State(state): State<Arc<DataGatewayState>>,
    Path(upload_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let Some(upload) = state.storage_compat.tus_uploads.get(&upload_id) else {
        return storage_error(StatusCode::NOT_FOUND, "Upload not found");
    };
    let project_ref = project_ref_from(&headers, &upload.project_ref);
    if project_ref != upload.project_ref {
        return storage_error(StatusCode::NOT_FOUND, "Upload not found");
    }
    drop(upload);
    state.storage_compat.tus_uploads.remove(&upload_id);
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::NO_CONTENT;
    resp.headers_mut()
        .insert("Tus-Resumable", HeaderValue::from_static(TUS_VERSION));
    resp
}

#[derive(Debug, Deserialize)]
pub struct SignUrlBody {
    #[serde(default, alias = "path", alias = "url")]
    pub file_path: Option<String>,
    #[serde(default, rename = "expiresIn")]
    pub expires_in: Option<u64>,
    #[serde(default)]
    pub scope: Option<String>,
}

pub async fn create_signed_url(
    State(state): State<Arc<DataGatewayState>>,
    Path((bucket, path)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<SignUrlBody>,
) -> Response {
    let object_path = body
        .file_path
        .filter(|p| !p.trim().is_empty())
        .unwrap_or(path);
    let object_path = object_path.trim_start_matches('/').to_owned();
    if object_path.is_empty() {
        return storage_error(StatusCode::BAD_REQUEST, "Missing file path");
    }
    let project_ref = project_ref_from(&headers, "default");
    let expires_in = body.expires_in.unwrap_or(3600).clamp(1, 86_400 * 7);
    let expires_at = now_epoch_secs() + expires_in;
    let scope = body.scope.unwrap_or_else(|| "object".to_owned());
    let message = format!("download:{project_ref}:{bucket}:{object_path}:{expires_at}:{scope}");
    let token = state.storage_compat.sign(&message);
    state.storage_compat.signed_urls.insert(
        token.clone(),
        SignedTokenRecord {
            token: token.clone(),
            project_ref: project_ref.clone(),
            bucket: bucket.clone(),
            object_name: object_path.clone(),
            expires_at,
            scope,
        },
    );
    Json(json!({
        "signedURL": format!(
            "/storage/v1/object/sign/{bucket}/{object_path}?token={token}&expiresAt={expires_at}"
        )
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct SignedUrlQuery {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub expires_at: Option<u64>,
    #[serde(rename = "expiresAt", default)]
    pub expires_at_camel: Option<u64>,
}

pub async fn verify_signed_download(
    state: &StorageCompatState,
    headers: &HeaderMap,
    bucket: &str,
    object_path: &str,
    query: &SignedUrlQuery,
) -> Result<(), Response> {
    let token = query
        .token
        .clone()
        .filter(|t| !t.is_empty())
        .ok_or_else(|| storage_error(StatusCode::UNAUTHORIZED, "Missing signed URL token"))?;
    let expires_at = query
        .expires_at
        .or(query.expires_at_camel)
        .ok_or_else(|| storage_error(StatusCode::UNAUTHORIZED, "Invalid or expired signed URL"))?;
    if expires_at <= now_epoch_secs() {
        return Err(storage_error(
            StatusCode::UNAUTHORIZED,
            "Invalid or expired signed URL",
        ));
    }
    let project_ref = project_ref_from(headers, "default");
    let record = state
        .signed_urls
        .get(&token)
        .map(|r| r.clone())
        .ok_or_else(|| storage_error(StatusCode::UNAUTHORIZED, "Invalid or expired signed URL"))?;
    if record.expires_at != expires_at
        || record.bucket != bucket
        || record.object_name != object_path
    {
        return Err(storage_error(
            StatusCode::UNAUTHORIZED,
            "Invalid or expired signed URL",
        ));
    }
    if !(project_ref == "default" || project_ref == record.project_ref) {
        return Err(storage_error(
            StatusCode::UNAUTHORIZED,
            "Invalid or expired signed URL",
        ));
    }
    let message = format!(
        "download:{}:{}:{}:{}:{}",
        record.project_ref, record.bucket, record.object_name, record.expires_at, record.scope
    );
    if !state.verify_signature(&message, &token) {
        return Err(storage_error(
            StatusCode::UNAUTHORIZED,
            "Invalid or expired signed URL",
        ));
    }
    Ok(())
}

pub async fn download_signed_object(
    State(state): State<Arc<DataGatewayState>>,
    Path((bucket, path)): Path<(String, String)>,
    Query(query): Query<SignedUrlQuery>,
    headers: HeaderMap,
) -> Response {
    let object_path = path.trim_start_matches('/').to_owned();
    if object_path.is_empty() {
        return storage_error(StatusCode::BAD_REQUEST, "Missing file path");
    }
    if let Err(resp) = verify_signed_download(
        &state.storage_compat,
        &headers,
        &bucket,
        &object_path,
        &query,
    )
    .await
    {
        return resp;
    }
    let upstream = state.storage_upstream_url.trim_end_matches('/');
    let target = format!("{upstream}/storage/v1/object/authenticated/{bucket}/{object_path}");
    match state.http.get(&target).send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let bytes = resp.bytes().await.unwrap_or_default();
            let mut out = Response::new(Body::from(bytes));
            *out.status_mut() = status;
            out.headers_mut().insert(
                "Cache-Control",
                HeaderValue::from_static("private, no-store"),
            );
            out
        }
        Err(_) => storage_error(
            StatusCode::BAD_GATEWAY,
            "Object storage upstream unavailable",
        ),
    }
}

pub async fn create_signed_upload(
    State(state): State<Arc<DataGatewayState>>,
    Path((bucket, path)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let object_path = path.trim_start_matches('/').to_owned();
    if object_path.is_empty() {
        return storage_error(StatusCode::BAD_REQUEST, "Missing file path");
    }
    let project_ref = project_ref_from(&headers, "default");
    let upsert = headers
        .get("x-upsert")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let expires_at = now_epoch_secs() + 7200;
    let token = Uuid::new_v4().to_string();
    state.storage_compat.signed_uploads.insert(
        token.clone(),
        SignedUploadRecord {
            token: token.clone(),
            project_ref,
            bucket: bucket.clone(),
            object_name: object_path.clone(),
            upsert,
            expires_at,
        },
    );
    Json(json!({
        "url": format!("/object/upload/sign/{bucket}/{object_path}?token={token}")
    }))
    .into_response()
}

pub async fn put_signed_upload(
    State(state): State<Arc<DataGatewayState>>,
    Path((bucket, path)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let object_path = path.trim_start_matches('/').to_owned();
    let Some(token) = query.get("token").cloned().filter(|t| !t.is_empty()) else {
        return storage_error(StatusCode::UNAUTHORIZED, "Missing signed URL token");
    };
    let Some(record) = state
        .storage_compat
        .signed_uploads
        .get(&token)
        .map(|r| r.clone())
    else {
        return storage_error(StatusCode::UNAUTHORIZED, "Invalid or expired signed URL");
    };
    let project_ref = project_ref_from(&headers, &record.project_ref);
    if record.project_ref != project_ref
        || record.bucket != bucket
        || record.object_name != object_path
        || record.expires_at <= now_epoch_secs()
    {
        return storage_error(StatusCode::UNAUTHORIZED, "Invalid or expired signed URL");
    }
    let upstream = state.storage_upstream_url.trim_end_matches('/');
    let target = format!("{upstream}/storage/v1/object/{bucket}/{object_path}");
    let mut req = state.http.put(&target).body(body);
    if let Some(ct) = headers.get("content-type") {
        req = req.header("content-type", ct);
    }
    if record.upsert {
        req = req.header("x-upsert", "true");
    }
    match req.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let bytes = resp.bytes().await.unwrap_or_default();
            let mut out = Response::new(Body::from(bytes));
            *out.status_mut() = status;
            out
        }
        Err(_) => storage_error(
            StatusCode::BAD_GATEWAY,
            "Object storage upstream unavailable",
        ),
    }
}

pub async fn s3_dispatch(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, rest)): Path<(String, String)>,
    req: Request<Body>,
) -> Response {
    let (parts, body) = req.into_parts();
    let method = parts.method;
    let headers = parts.headers;
    if rest.trim() == "credentials" {
        return Json(json!({
            "project_ref": project_ref,
            "s3_endpoint": state.storage_cfg.s3_endpoint,
            "region": "local",
            "storage_type": state.storage_cfg.storage_type,
        }))
        .into_response();
    }
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let apikey = headers
        .get("apikey")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    if auth.is_empty() && apikey.is_empty() {
        return storage_error(
            StatusCode::FORBIDDEN,
            "Missing S3 authorization credentials",
        );
    }
    if !auth.is_empty() && !auth.starts_with("AWS4-HMAC-SHA256") && !auth.starts_with("Bearer ") {
        return storage_error(StatusCode::FORBIDDEN, "Unsupported S3 authorization scheme");
    }
    let upstream = state.storage_upstream_url.trim_end_matches('/');
    let target = format!("{upstream}/storage/v1/{rest}");
    let method_obj =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut req = state.http.request(method_obj, &target);
    for (k, v) in &headers {
        let lower = k.as_str().to_ascii_lowercase();
        if !matches!(
            lower.as_str(),
            "host" | "content-length" | "connection" | "transfer-encoding"
        ) {
            req = req.header(k, v);
        }
    }
    let bytes = match axum::body::to_bytes(body, 256 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => return storage_error(StatusCode::BAD_REQUEST, "S3 request body too large"),
    };
    if !matches!(method, Method::GET | Method::HEAD) && !bytes.is_empty() {
        req = req.body(bytes);
    }
    match req.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut out_headers = HeaderMap::new();
            for (k, v) in resp.headers() {
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    out_headers.append(hn, hv);
                }
            }
            let bytes = resp.bytes().await.unwrap_or_default();
            let mut out = Response::new(Body::from(bytes));
            *out.status_mut() = status;
            *out.headers_mut() = out_headers;
            out
        }
        Err(_) => storage_error(
            StatusCode::BAD_GATEWAY,
            "Object storage upstream unavailable",
        ),
    }
}

pub fn storage_compat_routes(
    router: axum::Router<Arc<DataGatewayState>>,
) -> axum::Router<Arc<DataGatewayState>> {
    use axum::routing::{any, head, options, post};
    router
        .route(
            "/storage/v1/upload/resumable",
            options(tus_options).post(tus_create),
        )
        .route(
            "/storage/v1/upload/resumable/{upload_id}",
            head(tus_head)
                .patch(tus_patch)
                .delete(tus_delete)
                .layer(DefaultBodyLimit::max(TUS_PATCH_BODY_LIMIT_BYTES)),
        )
        .route(
            "/storage/v1/object/sign/{bucket}/{*path}",
            post(create_signed_url).get(download_signed_object),
        )
        .route(
            "/storage/v1/object/upload/sign/{bucket}/{*path}",
            post(create_signed_upload)
                .put(put_signed_upload)
                .layer(DefaultBodyLimit::max(SIGNED_UPLOAD_BODY_LIMIT_BYTES)),
        )
        .route("/v1/storage/{project_ref}/s3/{*rest}", any(s3_dispatch))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_url_tokens_are_bound_to_path_and_expiry() {
        let state = StorageCompatState::new(b"test-secret".to_vec(), 1024);
        let token = state.sign("download:p:bucket:path:123:object");
        assert!(state.verify_signature("download:p:bucket:path:123:object", &token));
        assert!(!state.verify_signature("download:p:bucket:other:123:object", &token));
        assert!(!state.verify_signature("download:p:bucket:path:123:object", "tampered"));
    }

    #[test]
    fn parses_tus_metadata_header() {
        let meta = parse_tus_metadata(
            "bucketName YXZhdGFycw==,objectName ZGlyL2ZpbGUudHh0,contentType dGV4dC9wbGFpbg==",
        );
        assert_eq!(meta.get("bucketName").map(String::as_str), Some("avatars"));
        assert_eq!(
            meta.get("objectName").map(String::as_str),
            Some("dir/file.txt")
        );
        assert_eq!(
            meta.get("contentType").map(String::as_str),
            Some("text/plain")
        );
    }
}
