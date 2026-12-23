//! Wave 15: unified Storage compatibility router hosted inside `supacloud-data-gateway`.
//!
//! Absorbs `packages/management-api/src/routes/storage-compat.ts` TUS resumable uploads
//! (with disk-spilled chunks + upstream flush on completion), stateless HMAC signed
//! download/upload URLs, and S3 compatible streaming routing.

use crate::gateway::enforce_storage_object_quota;
use crate::sdk_proxy::read_tenant_jwt_for_role;
use crate::server::{
    map_gateway_err, resolve_project_ref_header, storage_principal, DataGatewayState,
};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine as _;
use dashmap::DashMap;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_contracts::ApiPrincipalRole;
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use uuid::Uuid;

const TUS_VERSION: &str = "1.0.0";
/// Maximum bytes accepted by a single TUS `PATCH` request (64 MiB).
pub const TUS_PATCH_BODY_LIMIT_BYTES: usize = 64 * 1024 * 1024;
/// Maximum bytes accepted by a signed direct upload (`PUT .../object/upload/sign/...`, 1 GiB).
pub const SIGNED_UPLOAD_BODY_LIMIT_BYTES: usize = 1024 * 1024 * 1024;
/// Default idle lifetime for a resumable TUS upload before its spool file is reclaimed.
pub const DEFAULT_TUS_UPLOAD_TTL_SECS: u64 = 24 * 60 * 60;
/// Default interval between expired storage compatibility cleanup sweeps.
pub const DEFAULT_TUS_CLEANUP_INTERVAL_SECS: u64 = 300;

#[derive(Debug, Clone)]
pub struct TusUpload {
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
    pub spool_path: PathBuf,
    pub authorization: Option<String>,
    pub apikey: Option<String>,
    pub state: String,
    pub created_at: u64,
    pub updated_at: u64,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StatelessSignedClaims {
    kind: String,
    project_ref: String,
    bucket: String,
    object_name: String,
    expires_at: u64,
    #[serde(default)]
    scope: String,
    #[serde(default)]
    upsert: bool,
}

pub struct StorageCompatState {
    pub secret: Vec<u8>,
    pub max_tus_bytes: u64,
    pub tus_spool_dir: PathBuf,
    pub tus_upload_ttl_secs: u64,
    pub tus_cleanup_interval_secs: u64,
    pub tus_uploads: DashMap<String, TusUpload>,
    pub signed_urls: DashMap<String, SignedTokenRecord>,
    pub signed_uploads: DashMap<String, SignedUploadRecord>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct StorageCleanupReport {
    pub expired_uploads: usize,
    pub expired_signed_records: usize,
    pub removed_spool_files: usize,
}

fn positive_env_u64(name: &str, fallback: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(fallback)
}

impl StorageCompatState {
    pub fn new(secret: impl Into<Vec<u8>>, max_tus_bytes: u64) -> Self {
        let tus_spool_dir = std::env::temp_dir().join("supacloud-tus-spool");
        Self {
            secret: secret.into(),
            max_tus_bytes,
            tus_spool_dir,
            tus_upload_ttl_secs: DEFAULT_TUS_UPLOAD_TTL_SECS,
            tus_cleanup_interval_secs: DEFAULT_TUS_CLEANUP_INTERVAL_SECS,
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
        let mut state = Self::new(secret.into_bytes(), max_tus_bytes);
        state.tus_upload_ttl_secs =
            positive_env_u64("SUPACLOUD_TUS_UPLOAD_TTL_SECS", DEFAULT_TUS_UPLOAD_TTL_SECS);
        state.tus_cleanup_interval_secs = positive_env_u64(
            "SUPACLOUD_TUS_CLEANUP_INTERVAL_SECS",
            DEFAULT_TUS_CLEANUP_INTERVAL_SECS,
        );
        if let Some(dir) =
            std::env::var_os("SUPACLOUD_TUS_SPOOL_DIR").filter(|value| !value.is_empty())
        {
            state.tus_spool_dir = PathBuf::from(dir);
        }
        state
    }

    /// Reclaims idle TUS spool files/uploads and expired signed URL records.
    /// Orphan `.part` files left by a previous process are removed once older
    /// than the configured TTL.
    pub async fn cleanup_expired_storage_state(&self, now: u64) -> StorageCleanupReport {
        let ttl = self.tus_upload_ttl_secs;
        let mut report = StorageCleanupReport::default();
        let mut expired_paths = Vec::new();
        self.tus_uploads.retain(|_, upload| {
            if now.saturating_sub(upload.updated_at) >= ttl {
                report.expired_uploads += 1;
                expired_paths.push(upload.spool_path.clone());
                false
            } else {
                true
            }
        });
        for path in expired_paths {
            match tokio::fs::remove_file(&path).await {
                Ok(()) => report.removed_spool_files += 1,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    tracing::warn!(path = %path.display(), error = %err, "failed to remove expired TUS spool file");
                }
            }
        }
        self.signed_urls.retain(|_, record| {
            if record.expires_at <= now {
                report.expired_signed_records += 1;
                false
            } else {
                true
            }
        });
        self.signed_uploads.retain(|_, record| {
            if record.expires_at <= now {
                report.expired_signed_records += 1;
                false
            } else {
                true
            }
        });

        let active: HashSet<PathBuf> = self
            .tus_uploads
            .iter()
            .map(|entry| entry.spool_path.clone())
            .collect();
        let Ok(mut entries) = tokio::fs::read_dir(&self.tus_spool_dir).await else {
            return report;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("part")
                || active.contains(&path)
            {
                continue;
            }
            let modified = entry
                .metadata()
                .await
                .ok()
                .and_then(|metadata| metadata.modified().ok())
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_secs())
                .unwrap_or(now);
            if now.saturating_sub(modified) < ttl {
                continue;
            }
            match tokio::fs::remove_file(&path).await {
                Ok(()) => report.removed_spool_files += 1,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    tracing::warn!(path = %path.display(), error = %err, "failed to remove orphan TUS spool file");
                }
            }
        }
        report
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

    fn mint_stateless_token(&self, claims: &StatelessSignedClaims) -> String {
        let payload_json = serde_json::to_vec(claims).unwrap_or_default();
        let payload_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload_json);
        let sig = self.sign(&payload_b64);
        format!("{payload_b64}.{sig}")
    }

    fn verify_stateless_token(&self, token: &str) -> Option<StatelessSignedClaims> {
        let (payload_b64, sig) = token.split_once('.')?;
        if !self.verify_signature(payload_b64, sig) {
            return None;
        }
        let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(payload_b64)
            .ok()?;
        serde_json::from_slice::<StatelessSignedClaims>(&decoded).ok()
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

pub(crate) fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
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

fn authenticate_storage_compat_request(
    state: &DataGatewayState,
    headers: &HeaderMap,
) -> Result<
    (
        String,
        Arc<supacloud_contracts::TenantDataPlaneProjection>,
        ApiPrincipalRole,
    ),
    Response,
> {
    let project_ref = resolve_project_ref_header(headers).map_err(map_gateway_err)?;
    let tenant = state
        .snapshots
        .resolve_active_tenant(&project_ref)
        .map_err(map_gateway_err)?;
    let role = storage_principal(state, &tenant, headers).map_err(map_gateway_err)?;
    Ok((project_ref, tenant, role))
}

fn apply_upstream_storage_auth(
    tenants_dir: &std::path::Path,
    mut req: reqwest::RequestBuilder,
    project_ref: &str,
    role: ApiPrincipalRole,
    explicit_auth: Option<&str>,
    explicit_apikey: Option<&str>,
) -> reqwest::RequestBuilder {
    req = req
        .header("x-project-ref", project_ref)
        .header("x-supacloud-project-ref", project_ref)
        .header("x-supacloud-role", role.as_claim_str())
        .header("x-supacloud-dataplane-hop", "1");

    let tenant_jwt = read_tenant_jwt_for_role(tenants_dir, project_ref, role);
    if let Some(auth) = explicit_auth.filter(|s| !s.is_empty()) {
        if let Some(bearer) = auth
            .strip_prefix("Bearer ")
            .filter(|b| b.starts_with("sb_"))
        {
            let _ = bearer;
            if let Some(ref jwt) = tenant_jwt {
                req = req.header("authorization", format!("Bearer {jwt}"));
            }
        } else {
            req = req.header("authorization", auth);
        }
    } else if let Some(ref jwt) = tenant_jwt {
        req = req.header("authorization", format!("Bearer {jwt}"));
    }

    if let Some(key) = explicit_apikey.filter(|s| !s.is_empty()) {
        if key.starts_with("sb_") {
            if let Some(ref jwt) = tenant_jwt {
                req = req.header("apikey", jwt.as_str());
            } else {
                req = req.header("apikey", key);
            }
        } else {
            req = req.header("apikey", key);
        }
    } else if let Some(ref jwt) = tenant_jwt {
        req = req.header("apikey", jwt.as_str());
    }
    req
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
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(val)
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
    if let Err(err) = tokio::fs::File::create(&spool_path).await {
        return storage_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Failed to initialize TUS spool file: {err}"),
        );
    }

    let now = now_epoch_secs();
    state.storage_compat.tus_uploads.insert(
        upload_id.clone(),
        TusUpload {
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
            spool_path,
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
    let (project_ref, _, _) = match authenticate_storage_compat_request(&state, &headers) {
        Ok(res) => res,
        Err(resp) => return resp,
    };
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

pub async fn tus_patch(
    State(state): State<Arc<DataGatewayState>>,
    Path(upload_id): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let (project_ref, _, _) = match authenticate_storage_compat_request(&state, &headers) {
        Ok(res) => res,
        Err(resp) => return resp,
    };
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
        let new_offset = upload.offset + body.len() as u64;
        if new_offset > upload.total_size {
            return storage_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Upload exceeded Upload-Length",
            );
        }
        upload.state = "writing".to_owned();
        upload.updated_at = now_epoch_secs();
        (upload.spool_path.clone(), upload.offset, upload.total_size)
    };

    // Spill chunk to disk instead of buffering in process RAM.
    let write_res: Result<(), std::io::Error> = async {
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .open(&spool_path)
            .await?;
        file.seek(std::io::SeekFrom::Start(current_offset)).await?;
        file.write_all(&body).await?;
        file.flush().await?;
        Ok(())
    }
    .await;

    if let Err(err) = write_res {
        if let Some(mut upload) = state.storage_compat.tus_uploads.get_mut(&upload_id) {
            upload.state = "pending".to_owned();
        }
        return storage_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Failed to write TUS chunk: {err}"),
        );
    }

    let new_offset = current_offset + body.len() as u64;
    let is_final = new_offset == total_size;

    let finalize_meta =
        if let Some(mut upload) = state.storage_compat.tus_uploads.get_mut(&upload_id) {
            upload.offset = new_offset;
            if is_final {
                upload.state = "finalizing".to_owned();
                Some(upload.clone())
            } else {
                upload.state = "pending".to_owned();
                None
            }
        } else {
            None
        };

    if let Some(meta) = finalize_meta {
        if state.storage_upstream_url.trim().is_empty() {
            let mut saved_headers = HeaderMap::new();
            if let Some(ref authz) = meta.authorization {
                if let Ok(hv) = HeaderValue::from_str(authz) {
                    saved_headers.insert(axum::http::header::AUTHORIZATION, hv);
                }
            }
            if let Some(ref key) = meta.apikey {
                if let Ok(hv) = HeaderValue::from_str(key) {
                    saved_headers.insert(HeaderName::from_static("apikey"), hv);
                }
            }
            match crate::storage_engine::store_uploaded_file_from_disk(
                &state,
                &meta.project_ref,
                meta.role,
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
                    if let Some(mut upload) = state.storage_compat.tus_uploads.get_mut(&upload_id) {
                        upload.state = "complete".to_owned();
                    }
                    let _ = tokio::fs::remove_file(&meta.spool_path).await;
                }
                Err(err_resp) => {
                    if let Some(mut upload) = state.storage_compat.tus_uploads.get_mut(&upload_id) {
                        upload.state = "pending".to_owned();
                    }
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
                    if let Some(mut upload) = state.storage_compat.tus_uploads.get_mut(&upload_id) {
                        upload.state = "pending".to_owned();
                    }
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
                meta.role,
                meta.authorization.as_deref(),
                meta.apikey.as_deref(),
            )
            .header("content-type", meta.content_type.as_str())
            .body(reqwest::Body::from(file));
            if meta.upsert {
                req = req.header("x-upsert", "true");
            }
            match req.send().await {
                Ok(resp) if resp.status().is_success() => {
                    if let Some(mut upload) = state.storage_compat.tus_uploads.get_mut(&upload_id) {
                        upload.state = "complete".to_owned();
                    }
                    let _ = tokio::fs::remove_file(&meta.spool_path).await;
                }
                Ok(resp) => {
                    let code = StatusCode::from_u16(resp.status().as_u16())
                        .unwrap_or(StatusCode::BAD_GATEWAY);
                    let msg = resp
                        .text()
                        .await
                        .unwrap_or_else(|_| "Upstream object persist failed".to_owned());
                    if let Some(mut upload) = state.storage_compat.tus_uploads.get_mut(&upload_id) {
                        upload.state = "pending".to_owned();
                    }
                    return storage_error(code, &msg);
                }
                Err(_) => {
                    if let Some(mut upload) = state.storage_compat.tus_uploads.get_mut(&upload_id) {
                        upload.state = "pending".to_owned();
                    }
                    return storage_error(
                        StatusCode::BAD_GATEWAY,
                        "Object storage upstream unavailable while finalizing TUS upload",
                    );
                }
            }
        }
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
    let spool_path = {
        let Some(upload) = state.storage_compat.tus_uploads.get(&upload_id) else {
            return storage_error(StatusCode::NOT_FOUND, "Upload not found");
        };
        if project_ref != upload.project_ref {
            return storage_error(StatusCode::NOT_FOUND, "Upload not found");
        }
        upload.spool_path.clone()
    };
    state.storage_compat.tus_uploads.remove(&upload_id);
    let _ = tokio::fs::remove_file(spool_path).await;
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
    #[serde(default)]
    pub transform: Option<serde_json::Map<String, serde_json::Value>>,
}

#[derive(Debug, Deserialize)]
pub struct BatchSignUrlBody {
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default, rename = "expiresIn")]
    pub expires_in: Option<u64>,
    #[serde(default)]
    pub transform: Option<serde_json::Map<String, serde_json::Value>>,
}

fn format_transform_query(
    transform: Option<&serde_json::Map<String, serde_json::Value>>,
) -> String {
    let Some(map) = transform.filter(|m| !m.is_empty()) else {
        return String::new();
    };
    let mut params = Vec::new();
    for key in ["width", "height", "resize", "quality", "format"] {
        if let Some(val) = map.get(key) {
            let rendered = match val {
                serde_json::Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
                serde_json::Value::Number(n) => Some(n.to_string()),
                serde_json::Value::Bool(b) => Some(b.to_string()),
                _ => None,
            };
            if let Some(s) = rendered {
                params.push(format!("&{key}={s}"));
            }
        }
    }
    params.join("")
}

fn mint_relative_signed_download_url(
    compat: &StorageCompatState,
    project_ref: &str,
    bucket: &str,
    object_path: &str,
    expires_at: u64,
    scope: &str,
    transform: Option<&serde_json::Map<String, serde_json::Value>>,
) -> String {
    let claims = StatelessSignedClaims {
        kind: "download".to_owned(),
        project_ref: project_ref.to_owned(),
        bucket: bucket.to_owned(),
        object_name: object_path.to_owned(),
        expires_at,
        scope: scope.to_owned(),
        upsert: false,
    };
    let token = compat.mint_stateless_token(&claims);
    compat.signed_urls.insert(
        token.clone(),
        SignedTokenRecord {
            token: token.clone(),
            project_ref: project_ref.to_owned(),
            bucket: bucket.to_owned(),
            object_name: object_path.to_owned(),
            expires_at,
            scope: scope.to_owned(),
        },
    );
    let transform_qs = format_transform_query(transform);
    let prefix = if !transform_qs.is_empty() {
        "/render/image/sign"
    } else if scope == "pdf" {
        "/render/pdf/sign"
    } else if scope == "video" {
        "/render/video/frame/sign"
    } else {
        "/object/sign"
    };
    format!("{prefix}/{bucket}/{object_path}?token={token}&expiresAt={expires_at}{transform_qs}")
}

pub async fn create_signed_url(
    State(state): State<Arc<DataGatewayState>>,
    Path((bucket, path)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<SignUrlBody>,
) -> Response {
    let (project_ref, _, role) = match authenticate_storage_compat_request(&state, &headers) {
        Ok(res) => res,
        Err(resp) => return resp,
    };
    let raw_path = body
        .file_path
        .filter(|p| !p.trim().is_empty())
        .unwrap_or(path);
    let object_path = match crate::storage_engine::validate_bucket_and_key(&bucket, Some(&raw_path))
    {
        Ok(Some(clean)) => clean,
        Ok(None) => return storage_error(StatusCode::BAD_REQUEST, "Missing file path"),
        Err(resp) => return resp,
    };
    if state.storage_upstream_url.trim().is_empty() {
        if let Err(resp) = crate::storage_engine::authorize_object_operation(
            &state,
            &project_ref,
            role,
            &headers,
            &bucket,
            &object_path,
            false,
            None,
            None,
        )
        .await
        {
            return resp;
        }
    }
    let expires_in = body.expires_in.unwrap_or(3600).clamp(1, 86_400 * 7);
    let expires_at = now_epoch_secs() + expires_in;
    let scope = body.scope.unwrap_or_else(|| "object".to_owned());
    let signed_url = mint_relative_signed_download_url(
        &state.storage_compat,
        &project_ref,
        &bucket,
        &object_path,
        expires_at,
        &scope,
        body.transform.as_ref(),
    );
    Json(json!({ "signedURL": signed_url })).into_response()
}

pub async fn create_signed_urls_batch(
    State(state): State<Arc<DataGatewayState>>,
    Path(bucket): Path<String>,
    headers: HeaderMap,
    Json(body): Json<BatchSignUrlBody>,
) -> Response {
    let (project_ref, _, role) = match authenticate_storage_compat_request(&state, &headers) {
        Ok(res) => res,
        Err(resp) => return resp,
    };
    if body.paths.is_empty() || body.paths.len() > 1000 {
        return storage_error(
            StatusCode::BAD_REQUEST,
            "paths must contain between 1 and 1000 entries",
        );
    }
    let expires_in = body.expires_in.unwrap_or(3600).clamp(1, 86_400 * 7);
    let expires_at = now_epoch_secs() + expires_in;
    let mut results = Vec::with_capacity(body.paths.len());
    for raw in &body.paths {
        let clean_path = match crate::storage_engine::validate_bucket_and_key(&bucket, Some(raw)) {
            Ok(Some(clean)) => clean,
            _ => {
                results.push(json!({
                    "error": "Invalid object path",
                    "path": raw,
                    "signedURL": serde_json::Value::Null,
                }));
                continue;
            }
        };
        if state.storage_upstream_url.trim().is_empty() {
            if let Err(_resp) = crate::storage_engine::authorize_object_operation(
                &state,
                &project_ref,
                role,
                &headers,
                &bucket,
                &clean_path,
                false,
                None,
                None,
            )
            .await
            {
                results.push(json!({
                    "error": "Either the object does not exist or you do not have access to it",
                    "path": raw,
                    "signedURL": serde_json::Value::Null,
                }));
                continue;
            }
        }
        let signed_url = mint_relative_signed_download_url(
            &state.storage_compat,
            &project_ref,
            &bucket,
            &clean_path,
            expires_at,
            "object",
            body.transform.as_ref(),
        );
        results.push(json!({
            "error": serde_json::Value::Null,
            "path": raw,
            "signedURL": signed_url,
        }));
    }
    Json(serde_json::Value::Array(results)).into_response()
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

fn verify_signed_download_sync(
    state: &StorageCompatState,
    headers: &HeaderMap,
    bucket: &str,
    object_path: &str,
    query: &SignedUrlQuery,
    expected_scope: Option<&str>,
) -> Result<String, Response> {
    let token = query
        .token
        .clone()
        .filter(|t| !t.is_empty())
        .ok_or_else(|| storage_error(StatusCode::UNAUTHORIZED, "Missing signed URL token"))?;

    let req_project_ref = resolve_project_ref_header(headers).ok();
    let scope_matches = |actual: &str| -> bool {
        match expected_scope {
            None => true,
            Some("object") => actual.is_empty() || actual == "object",
            Some(exp) => actual == exp || actual == "object",
        }
    };

    // 1. Stateless HMAC token verification (survives process restarts)
    if let Some(claims) = state.verify_stateless_token(&token) {
        if claims.kind != "download"
            || claims.bucket != bucket
            || claims.object_name != object_path
            || claims.expires_at <= now_epoch_secs()
            || !scope_matches(&claims.scope)
        {
            return Err(storage_error(
                StatusCode::UNAUTHORIZED,
                "Invalid or expired signed URL",
            ));
        }
        if let Some(q_exp) = query.expires_at.or(query.expires_at_camel) {
            if q_exp != claims.expires_at {
                return Err(storage_error(
                    StatusCode::UNAUTHORIZED,
                    "Invalid or expired signed URL",
                ));
            }
        }
        if let Some(ref pref) = req_project_ref {
            if pref != &claims.project_ref {
                return Err(storage_error(
                    StatusCode::UNAUTHORIZED,
                    "Invalid or expired signed URL",
                ));
            }
        }
        return Ok(claims.project_ref);
    }

    // 2. Fallback to in-memory record for legacy tokens minted before restart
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
    let record = state
        .signed_urls
        .get(&token)
        .map(|r| r.clone())
        .ok_or_else(|| storage_error(StatusCode::UNAUTHORIZED, "Invalid or expired signed URL"))?;
    if record.expires_at != expires_at
        || record.bucket != bucket
        || record.object_name != object_path
        || !scope_matches(&record.scope)
    {
        return Err(storage_error(
            StatusCode::UNAUTHORIZED,
            "Invalid or expired signed URL",
        ));
    }
    if let Some(ref pref) = req_project_ref {
        if pref != &record.project_ref {
            return Err(storage_error(
                StatusCode::UNAUTHORIZED,
                "Invalid or expired signed URL",
            ));
        }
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
    Ok(record.project_ref)
}

pub async fn verify_signed_download(
    state: &StorageCompatState,
    headers: &HeaderMap,
    bucket: &str,
    object_path: &str,
    query: &SignedUrlQuery,
) -> Result<String, Response> {
    verify_signed_download_sync(state, headers, bucket, object_path, query, None)
}

pub fn verify_signed_render_query(
    compat: &StorageCompatState,
    headers: &HeaderMap,
    bucket: &str,
    object_path: &str,
    raw_query: Option<&str>,
    expected_scope: &str,
) -> Result<String, Response> {
    let mut token = None;
    let mut expires_at = None;
    if let Some(qs) = raw_query {
        for (k, v) in url::form_urlencoded::parse(qs.as_bytes()) {
            match k.as_ref() {
                "token" => token = Some(v.into_owned()),
                "expiresAt" | "expires_at" => expires_at = v.parse::<u64>().ok(),
                _ => {}
            }
        }
    }
    let parsed = SignedUrlQuery {
        token,
        expires_at,
        expires_at_camel: None,
    };
    verify_signed_download_sync(
        compat,
        headers,
        bucket,
        object_path,
        &parsed,
        Some(expected_scope),
    )
}

pub async fn download_signed_object(
    State(state): State<Arc<DataGatewayState>>,
    Path((bucket, path)): Path<(String, String)>,
    Query(query): Query<SignedUrlQuery>,
    uri: axum::http::Uri,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let object_path = path.trim_start_matches('/').to_owned();
    if object_path.is_empty() {
        return storage_error(StatusCode::BAD_REQUEST, "Missing file path");
    }
    let project_ref = match verify_signed_download(
        &state.storage_compat,
        &headers,
        &bucket,
        &object_path,
        &query,
    )
    .await
    {
        Ok(pref) => pref,
        Err(resp) => return resp,
    };
    if state.storage_upstream_url.trim().is_empty() {
        return crate::storage_engine::serve_native_object_download(
            &state,
            &method,
            &headers,
            &project_ref,
            ApiPrincipalRole::ServiceRole,
            &bucket,
            &object_path,
            uri.query(),
            true,
            false,
        )
        .await;
    }
    let upstream = state.storage_upstream_url.trim_end_matches('/');
    let target = format!("{upstream}/storage/v1/object/authenticated/{bucket}/{object_path}");
    let mut req = apply_upstream_storage_auth(
        state.auth_admin.tenants_dir(),
        state.http.get(&target),
        &project_ref,
        ApiPrincipalRole::ServiceRole,
        None,
        None,
    );
    for fwd in ["range", "if-none-match", "if-modified-since", "accept"] {
        if let Some(val) = headers.get(fwd) {
            req = req.header(fwd, val);
        }
    }
    match req.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let mut out = Response::new(Body::from_stream(
                resp.bytes_stream()
                    .map(|c| c.map_err(std::io::Error::other)),
            ));
            *out.status_mut() = status;
            for (k, v) in &resp_headers {
                let lower = k.as_str().to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "connection"
                        | "keep-alive"
                        | "proxy-authenticate"
                        | "proxy-authorization"
                        | "te"
                        | "trailer"
                        | "transfer-encoding"
                        | "upgrade"
                ) {
                    continue;
                }
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    out.headers_mut().append(hn, hv);
                }
            }
            if !out.headers().contains_key("cache-control") {
                out.headers_mut().insert(
                    "cache-control",
                    HeaderValue::from_static("private, no-store"),
                );
            }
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
    let (project_ref, _, role) = match authenticate_storage_compat_request(&state, &headers) {
        Ok(res) => res,
        Err(resp) => return resp,
    };
    let object_path = match crate::storage_engine::validate_bucket_and_key(&bucket, Some(&path)) {
        Ok(Some(clean)) => clean,
        Ok(None) => return storage_error(StatusCode::BAD_REQUEST, "Missing file path"),
        Err(resp) => return resp,
    };
    if state.storage_upstream_url.trim().is_empty() {
        if let Err(resp) = crate::storage_engine::authorize_object_operation(
            &state,
            &project_ref,
            role,
            &headers,
            &bucket,
            &object_path,
            true,
            None,
            None,
        )
        .await
        {
            return resp;
        }
    }
    let upsert = headers
        .get("x-upsert")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let expires_at = now_epoch_secs() + 7200;
    let claims = StatelessSignedClaims {
        kind: "upload".to_owned(),
        project_ref: project_ref.clone(),
        bucket: bucket.clone(),
        object_name: object_path.clone(),
        expires_at,
        scope: "upload".to_owned(),
        upsert,
    };
    let token = state.storage_compat.mint_stateless_token(&claims);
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
        "url": format!("/object/upload/sign/{bucket}/{object_path}?token={token}"),
        "token": token,
    }))
    .into_response()
}

pub async fn put_signed_upload(
    State(state): State<Arc<DataGatewayState>>,
    Path((bucket, path)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let object_path = path.trim_start_matches('/').to_owned();
    let Some(token) = query.get("token").cloned().filter(|t| !t.is_empty()) else {
        return storage_error(StatusCode::UNAUTHORIZED, "Missing signed URL token");
    };
    let req_project_ref = resolve_project_ref_header(&headers).ok();

    let (project_ref, upsert) =
        if let Some(claims) = state.storage_compat.verify_stateless_token(&token) {
            if claims.kind != "upload"
                || claims.bucket != bucket
                || claims.object_name != object_path
                || claims.expires_at <= now_epoch_secs()
                || req_project_ref
                    .as_deref()
                    .is_some_and(|p| p != claims.project_ref)
            {
                return storage_error(StatusCode::UNAUTHORIZED, "Invalid or expired signed URL");
            }
            (claims.project_ref, claims.upsert)
        } else if let Some(record) = state
            .storage_compat
            .signed_uploads
            .get(&token)
            .map(|r| r.clone())
        {
            if req_project_ref
                .as_deref()
                .is_some_and(|p| p != record.project_ref)
                || record.bucket != bucket
                || record.object_name != object_path
                || record.expires_at <= now_epoch_secs()
            {
                return storage_error(StatusCode::UNAUTHORIZED, "Invalid or expired signed URL");
            }
            (record.project_ref, record.upsert)
        } else {
            return storage_error(StatusCode::UNAUTHORIZED, "Invalid or expired signed URL");
        };

    if state.storage_upstream_url.trim().is_empty() {
        let max_bytes = state
            .snapshots
            .resolve_active_tenant(&project_ref)
            .map(|t| t.storage_max_object_bytes)
            .unwrap_or(SIGNED_UPLOAD_BODY_LIMIT_BYTES as u64)
            .max(1);
        return match crate::storage_engine::store_uploaded_stream(
            &state,
            &project_ref,
            ApiPrincipalRole::ServiceRole,
            &headers,
            &bucket,
            &object_path,
            body,
            max_bytes,
            upsert,
        )
        .await
        {
            Ok(val) => Json(val).into_response(),
            Err(resp) => resp,
        };
    }

    let upstream = state.storage_upstream_url.trim_end_matches('/');
    let target = format!("{upstream}/storage/v1/object/{bucket}/{object_path}");
    let mut req = apply_upstream_storage_auth(
        state.auth_admin.tenants_dir(),
        state.http.put(&target),
        &project_ref,
        ApiPrincipalRole::ServiceRole,
        None,
        None,
    )
    .body(reqwest::Body::wrap_stream(body.into_data_stream()));
    if let Some(ct) = headers.get("content-type") {
        req = req.header("content-type", ct);
    }
    if upsert {
        req = req.header("x-upsert", "true");
    }
    match req.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let mut out = Response::new(Body::from_stream(
                resp.bytes_stream()
                    .map(|c| c.map_err(std::io::Error::other)),
            ));
            *out.status_mut() = status;
            for (k, v) in &resp_headers {
                let lower = k.as_str().to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "connection" | "transfer-encoding" | "keep-alive" | "upgrade"
                ) {
                    continue;
                }
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    out.headers_mut().append(hn, hv);
                }
            }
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
    let query = parts.uri.query().map(str::to_owned);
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
    if state.storage_upstream_url.trim().is_empty() {
        let Ok(tenant) = state.snapshots.resolve_active_tenant(&project_ref) else {
            return storage_error(StatusCode::NOT_FOUND, "Project not found");
        };
        let role = if auth.starts_with("AWS4-HMAC-SHA256") {
            ApiPrincipalRole::ServiceRole
        } else {
            match storage_principal(&state, &tenant, &headers) {
                Ok(r) => r,
                Err(err) => return map_gateway_err(err),
            }
        };
        let trimmed = rest.trim_start_matches('/');
        return crate::storage_engine::handle_native_storage_request(
            &state,
            method,
            headers,
            project_ref,
            role,
            tenant.storage_max_object_bytes,
            trimmed,
            query.as_deref(),
            body,
        )
        .await;
    }
    let upstream = state.storage_upstream_url.trim_end_matches('/');
    let target = format!("{upstream}/storage/v1/{rest}");
    let method_obj =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut req = state
        .http
        .request(method_obj, &target)
        .header("x-supacloud-dataplane-hop", "1");
    for (k, v) in &headers {
        let lower = k.as_str().to_ascii_lowercase();
        if !matches!(
            lower.as_str(),
            "host" | "content-length" | "connection" | "transfer-encoding"
        ) {
            req = req.header(k, v);
        }
    }
    if !matches!(method, Method::GET | Method::HEAD) {
        req = req.body(reqwest::Body::wrap_stream(body.into_data_stream()));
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
            let mut out = Response::new(Body::from_stream(
                resp.bytes_stream()
                    .map(|c| c.map_err(std::io::Error::other)),
            ));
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
            "/storage/v1/object/sign/{bucket}",
            post(create_signed_urls_batch),
        )
        .route(
            "/storage/v1/object/sign/{bucket}/{*path}",
            post(create_signed_url)
                .get(download_signed_object)
                .head(download_signed_object),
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
    fn stateless_signed_tokens_survive_restart_without_dashmap() {
        let state1 = StorageCompatState::new(b"restart-secret".to_vec(), 1024);
        let claims = StatelessSignedClaims {
            kind: "download".to_owned(),
            project_ref: "proj1234567890abcdef".to_owned(),
            bucket: "avatars".to_owned(),
            object_name: "u1/pic.png".to_owned(),
            expires_at: now_epoch_secs() + 600,
            scope: "object".to_owned(),
            upsert: false,
        };
        let token = state1.mint_stateless_token(&claims);
        // Simulate process restart with fresh empty DashMap
        let state2 = StorageCompatState::new(b"restart-secret".to_vec(), 1024);
        let verified = state2
            .verify_stateless_token(&token)
            .expect("stateless token verifies across restart");
        assert_eq!(verified.project_ref, "proj1234567890abcdef");
        assert_eq!(verified.bucket, "avatars");
        assert_eq!(verified.object_name, "u1/pic.png");
    }

    fn test_tus_upload(id: &str, spool_path: PathBuf, updated_at: u64) -> TusUpload {
        TusUpload {
            id: id.to_owned(),
            project_ref: "proj1234567890abcdef".to_owned(),
            role: ApiPrincipalRole::Anon,
            bucket: "avatars".to_owned(),
            object_name: "file.txt".to_owned(),
            content_type: "text/plain".to_owned(),
            cache_control: "3600".to_owned(),
            upsert: false,
            total_size: 10,
            offset: 0,
            spool_path,
            authorization: None,
            apikey: None,
            state: "pending".to_owned(),
            created_at: updated_at,
            updated_at,
        }
    }

    #[tokio::test]
    async fn cleanup_reclaims_expired_tus_spools_and_signed_records() {
        let tmp = tempfile::TempDir::new().unwrap();
        let spool_dir = tmp.path().join("spool");
        tokio::fs::create_dir_all(&spool_dir).await.unwrap();
        let mut state = StorageCompatState::new(b"cleanup-secret".to_vec(), 1024);
        state.tus_spool_dir = spool_dir.clone();
        state.tus_upload_ttl_secs = 60;

        let now = now_epoch_secs();
        let stale_path = spool_dir.join("stale.part");
        let fresh_path = spool_dir.join("fresh.part");
        tokio::fs::write(&stale_path, b"old").await.unwrap();
        tokio::fs::write(&fresh_path, b"new").await.unwrap();
        state.tus_uploads.insert(
            "stale".to_owned(),
            test_tus_upload("stale", stale_path.clone(), now.saturating_sub(120)),
        );
        state.tus_uploads.insert(
            "fresh".to_owned(),
            test_tus_upload("fresh", fresh_path.clone(), now),
        );
        state.signed_urls.insert(
            "old-url".to_owned(),
            SignedTokenRecord {
                token: "old-url".to_owned(),
                project_ref: "proj1234567890abcdef".to_owned(),
                bucket: "avatars".to_owned(),
                object_name: "file.txt".to_owned(),
                expires_at: now.saturating_sub(1),
                scope: "object".to_owned(),
            },
        );
        state.signed_uploads.insert(
            "live-upload".to_owned(),
            SignedUploadRecord {
                token: "live-upload".to_owned(),
                project_ref: "proj1234567890abcdef".to_owned(),
                bucket: "avatars".to_owned(),
                object_name: "file.txt".to_owned(),
                upsert: false,
                expires_at: now + 60,
            },
        );

        let report = state.cleanup_expired_storage_state(now).await;
        assert_eq!(report.expired_uploads, 1);
        assert_eq!(report.expired_signed_records, 1);
        assert_eq!(report.removed_spool_files, 1);
        assert!(!state.tus_uploads.contains_key("stale"));
        assert!(state.tus_uploads.contains_key("fresh"));
        assert!(!state.signed_urls.contains_key("old-url"));
        assert!(state.signed_uploads.contains_key("live-upload"));
        assert!(!stale_path.exists());
        assert!(fresh_path.exists());
    }

    #[tokio::test]
    async fn cleanup_removes_orphan_spool_files_but_keeps_non_part_files() {
        let tmp = tempfile::TempDir::new().unwrap();
        let spool_dir = tmp.path().join("spool");
        tokio::fs::create_dir_all(&spool_dir).await.unwrap();
        let orphan = spool_dir.join("orphan.part");
        let keep = spool_dir.join("keep.txt");
        tokio::fs::write(&orphan, b"orphan").await.unwrap();
        tokio::fs::write(&keep, b"keep").await.unwrap();
        let mut state = StorageCompatState::new(b"cleanup-secret".to_vec(), 1024);
        state.tus_spool_dir = spool_dir;
        state.tus_upload_ttl_secs = 0;
        let report = state.cleanup_expired_storage_state(now_epoch_secs()).await;
        assert_eq!(report.expired_uploads, 0);
        assert_eq!(report.removed_spool_files, 1);
        assert!(!orphan.exists());
        assert!(keep.exists());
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
