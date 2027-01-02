//! Wave 15: unified Storage compatibility router hosted inside `supacloud-data-gateway`.
//!
//! Absorbs `packages/management-api/src/routes/storage-compat.ts` TUS resumable uploads
//! (with disk-spilled chunks + upstream flush on completion), stateless HMAC signed
//! download/upload URLs, and S3 compatible streaming routing.

use crate::sdk_proxy::read_tenant_jwt_for_role;
use crate::server::{
    map_gateway_err, resolve_project_ref_header, resolve_project_ref_with_snapshots,
    storage_principal, DataGatewayState,
};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use dashmap::DashMap;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_contracts::ApiPrincipalRole;
use supacloud_dataplane_core::storage_protocol::{
    build_signed_upload_path, StorageSignedClaims as StatelessSignedClaims, StorageTokenCodec,
};
use supacloud_runtime_core::proxy_stream::{
    append_upstream_response_headers, sanitize_proxy_request_headers,
};

#[path = "storage_compat_tus.rs"]
mod tus;
#[cfg(test)]
use tus::{
    meta_path_for_spool_path, parse_tus_metadata, persist_tus_upload_meta, TusWriteLeaseGuard,
};
pub use tus::{tus_create, tus_delete, tus_head, tus_options, tus_patch};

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

pub struct StorageCompatState {
    pub secret: Vec<u8>,
    token_codec: StorageTokenCodec,
    pub max_tus_bytes: u64,
    pub tus_spool_dir: PathBuf,
    pub tus_upload_ttl_secs: u64,
    pub tus_cleanup_interval_secs: u64,
    pub tus_uploads: DashMap<String, TusUpload>,
    pub signed_urls: DashMap<String, SignedTokenRecord>,
    pub signed_uploads: DashMap<String, SignedUploadRecord>,
    cluster_tus: parking_lot::RwLock<Option<Arc<dyn crate::tus_cluster_store::ClusterTusStore>>>,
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
        let secret = secret.into();
        Self {
            token_codec: StorageTokenCodec::new(secret.clone()),
            secret,
            max_tus_bytes,
            tus_spool_dir,
            tus_upload_ttl_secs: DEFAULT_TUS_UPLOAD_TTL_SECS,
            tus_cleanup_interval_secs: DEFAULT_TUS_CLEANUP_INTERVAL_SECS,
            tus_uploads: DashMap::new(),
            signed_urls: DashMap::new(),
            signed_uploads: DashMap::new(),
            cluster_tus: parking_lot::RwLock::new(None),
        }
    }

    pub fn set_cluster_tus_store(&self, store: Arc<dyn crate::tus_cluster_store::ClusterTusStore>) {
        *self.cluster_tus.write() = Some(store);
    }

    pub fn cluster_tus_store(&self) -> Option<Arc<dyn crate::tus_cluster_store::ClusterTusStore>> {
        self.cluster_tus.read().clone()
    }

    pub fn from_env() -> Self {
        let secret = supacloud_runtime_core::security::resolve_required_or_ephemeral_secret(
            "SUPACLOUD_STORAGE_SIGNING_SECRET",
            &["SUPACLOUD_INTERNAL_TOKEN"],
        );
        let max_tus_bytes = std::env::var("TUS_PLATFORM_MAX_BYTES")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(6 * 1024 * 1024 * 1024);
        let mut state = Self::new(secret, max_tus_bytes);
        state.tus_upload_ttl_secs =
            positive_env_u64("SUPACLOUD_TUS_UPLOAD_TTL_SECS", DEFAULT_TUS_UPLOAD_TTL_SECS);
        state.tus_cleanup_interval_secs = positive_env_u64(
            "SUPACLOUD_TUS_CLEANUP_INTERVAL_SECS",
            DEFAULT_TUS_CLEANUP_INTERVAL_SECS,
        );
        state.tus_spool_dir = tus::resolve_default_tus_spool_dir();
        state.hydrate_persisted_uploads_sync(false, now_epoch_secs());
        state
    }

    /// Reclaims idle TUS spool files/uploads and expired signed URL records.
    /// Hydrates any persisted `.meta.json` sessions first so valid sessions across
    /// restarts are never misclassified as orphan `.part` files.
    pub async fn cleanup_expired_storage_state(&self, now: u64) -> StorageCleanupReport {
        self.hydrate_persisted_uploads_sync(true, now);
        let ttl = self.tus_upload_ttl_secs;
        if let Some(store) = self.cluster_tus_store() {
            let _ = store.cleanup_expired(now.saturating_sub(ttl)).await;
        }
        let mut report = StorageCleanupReport::default();
        let mut expired_paths = Vec::new();
        self.tus_uploads.retain(|_, upload| {
            if upload.state == "complete" || now.saturating_sub(upload.updated_at) >= ttl {
                report.expired_uploads += 1;
                expired_paths.push(upload.spool_path.clone());
                false
            } else {
                true
            }
        });
        for path in expired_paths {
            if tus::remove_tus_spool_and_meta(&path).await {
                report.removed_spool_files += 1;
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

        let active_parts: HashSet<PathBuf> = self
            .tus_uploads
            .iter()
            .map(|entry| entry.spool_path.clone())
            .collect();
        let active_metas: HashSet<PathBuf> = active_parts
            .iter()
            .map(|p| tus::meta_path_for_spool_path(p))
            .collect();
        let Ok(mut entries) = tokio::fs::read_dir(&self.tus_spool_dir).await else {
            return report;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            let is_part = path.extension().and_then(|ext| ext.to_str()) == Some("part");
            let is_meta = name_str.ends_with(".meta.json") || name_str.contains(".meta.tmp-");
            if (!is_part && !is_meta)
                || active_parts.contains(&path)
                || active_metas.contains(&path)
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
                Ok(()) => {
                    if is_part {
                        report.removed_spool_files += 1;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    tracing::warn!(path = %path.display(), error = %err, "failed to remove orphan TUS spool file");
                }
            }
        }
        report
    }

    pub fn sign(&self, message: &str) -> String {
        self.token_codec.sign_message(message)
    }

    pub fn verify_signature(&self, message: &str, token: &str) -> bool {
        self.token_codec.verify_signature(message, token)
    }

    fn mint_stateless_token(&self, claims: &StatelessSignedClaims) -> String {
        self.token_codec.mint(claims)
    }

    fn verify_stateless_token(&self, token: &str) -> Option<StatelessSignedClaims> {
        self.token_codec.verify(token)
    }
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
    let project_ref =
        resolve_project_ref_with_snapshots(&state.snapshots, headers).map_err(map_gateway_err)?;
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

// TUS 1.0.0 persistence & constant-memory streaming handlers live in `storage_compat_tus.rs`.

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

const TRANSFORM_QUERY_KEYS: [&str; 5] = ["width", "height", "resize", "quality", "format"];

fn sanitize_transform_param(key: &str, raw: &str) -> Option<String> {
    let val = raw.trim();
    if val.is_empty() {
        return None;
    }
    match key {
        "width" | "height" => val
            .parse::<u32>()
            .ok()
            .filter(|n| (1..=10_000).contains(n))
            .map(|n| n.to_string()),
        "quality" => val
            .parse::<u32>()
            .ok()
            .filter(|n| (1..=100).contains(n))
            .map(|n| n.to_string()),
        "resize" => {
            let lower = val.to_ascii_lowercase();
            matches!(lower.as_str(), "cover" | "contain" | "fill").then_some(lower)
        }
        "format" => {
            let lower = val.to_ascii_lowercase();
            matches!(
                lower.as_str(),
                "origin" | "webp" | "avif" | "jpeg" | "jpg" | "png" | "gif"
            )
            .then_some(lower)
        }
        _ => None,
    }
}

fn canonical_transform_pairs(
    transform: Option<&serde_json::Map<String, serde_json::Value>>,
) -> String {
    let Some(map) = transform.filter(|m| !m.is_empty()) else {
        return String::new();
    };
    let mut params = Vec::new();
    for key in TRANSFORM_QUERY_KEYS {
        if let Some(val) = map.get(key) {
            let rendered = match val {
                serde_json::Value::String(s) => sanitize_transform_param(key, s),
                serde_json::Value::Number(n) => sanitize_transform_param(key, &n.to_string()),
                _ => None,
            };
            if let Some(s) = rendered {
                params.push(format!("{key}={s}"));
            }
        }
    }
    params.join("&")
}

fn canonical_transform_from_raw_query(raw_query: Option<&str>) -> Result<Option<String>, ()> {
    let Some(qs) = raw_query.filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let mut seen: HashMap<String, String> = HashMap::new();
    for (k, v) in url::form_urlencoded::parse(qs.as_bytes()) {
        let key = k.as_ref();
        if TRANSFORM_QUERY_KEYS.contains(&key) {
            let clean = sanitize_transform_param(key, v.as_ref()).ok_or(())?;
            if seen.insert(key.to_owned(), clean).is_some() {
                return Err(());
            }
        }
    }
    if seen.is_empty() {
        return Ok(None);
    }
    let mut ordered = Vec::with_capacity(seen.len());
    for key in TRANSFORM_QUERY_KEYS {
        if let Some(val) = seen.get(key) {
            ordered.push(format!("{key}={val}"));
        }
    }
    Ok(Some(ordered.join("&")))
}

pub(crate) fn mint_relative_signed_download_url(
    compat: &StorageCompatState,
    project_ref: &str,
    bucket: &str,
    object_path: &str,
    expires_at: u64,
    scope: &str,
    transform: Option<&serde_json::Map<String, serde_json::Value>>,
) -> String {
    let canonical_tqs = canonical_transform_pairs(transform);
    let effective_scope = if !canonical_tqs.is_empty() {
        format!("render_image:{canonical_tqs}")
    } else {
        scope.to_owned()
    };
    let claims = StatelessSignedClaims {
        kind: "download".to_owned(),
        project_ref: project_ref.to_owned(),
        bucket: bucket.to_owned(),
        object_name: object_path.to_owned(),
        expires_at,
        scope: effective_scope,
        upsert: false,
    };
    let token = compat.mint_stateless_token(&claims);
    let transform_qs = if canonical_tqs.is_empty() {
        String::new()
    } else {
        format!("&{canonical_tqs}")
    };
    let prefix = if !canonical_tqs.is_empty() {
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

fn verify_signed_download_sync_with_snapshots(
    state: &StorageCompatState,
    snapshots: Option<&crate::gateway::SnapshotRegistry>,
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

    let req_project_ref = match snapshots {
        Some(s) => resolve_project_ref_with_snapshots(s, headers).ok(),
        None => resolve_project_ref_header(headers).ok(),
    };
    let scope_matches = |actual: &str| -> bool {
        match expected_scope {
            None | Some("object") => actual.is_empty() || actual == "object",
            Some("image_info") => actual == "image_info" || actual.starts_with("render_image:"),
            Some(exp) => actual == exp,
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

#[cfg(test)]
fn verify_signed_download_sync(
    state: &StorageCompatState,
    headers: &HeaderMap,
    bucket: &str,
    object_path: &str,
    query: &SignedUrlQuery,
    expected_scope: Option<&str>,
) -> Result<String, Response> {
    verify_signed_download_sync_with_snapshots(
        state,
        None,
        headers,
        bucket,
        object_path,
        query,
        expected_scope,
    )
}

pub async fn verify_signed_download_with_snapshots(
    state: &StorageCompatState,
    snapshots: Option<&crate::gateway::SnapshotRegistry>,
    headers: &HeaderMap,
    bucket: &str,
    object_path: &str,
    query: &SignedUrlQuery,
) -> Result<String, Response> {
    verify_signed_download_sync_with_snapshots(
        state,
        snapshots,
        headers,
        bucket,
        object_path,
        query,
        Some("object"),
    )
}

#[cfg(test)]
pub async fn verify_signed_download(
    state: &StorageCompatState,
    headers: &HeaderMap,
    bucket: &str,
    object_path: &str,
    query: &SignedUrlQuery,
) -> Result<String, Response> {
    verify_signed_download_with_snapshots(state, None, headers, bucket, object_path, query).await
}

pub fn verify_signed_render_query_with_snapshots(
    compat: &StorageCompatState,
    snapshots: Option<&crate::gateway::SnapshotRegistry>,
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
    let bound_scope = if expected_scope == "render_image" {
        let tqs = canonical_transform_from_raw_query(raw_query)
            .ok()
            .flatten()
            .ok_or_else(|| {
                storage_error(
                    StatusCode::UNAUTHORIZED,
                    "Invalid or tampered signed transform parameters",
                )
            })?;
        format!("render_image:{tqs}")
    } else {
        expected_scope.to_owned()
    };
    let parsed = SignedUrlQuery {
        token,
        expires_at,
        expires_at_camel: None,
    };
    verify_signed_download_sync_with_snapshots(
        compat,
        snapshots,
        headers,
        bucket,
        object_path,
        &parsed,
        Some(&bound_scope),
    )
}

#[cfg(test)]
pub fn verify_signed_render_query(
    compat: &StorageCompatState,
    headers: &HeaderMap,
    bucket: &str,
    object_path: &str,
    raw_query: Option<&str>,
    expected_scope: &str,
) -> Result<String, Response> {
    verify_signed_render_query_with_snapshots(
        compat,
        None,
        headers,
        bucket,
        object_path,
        raw_query,
        expected_scope,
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
    match canonical_transform_from_raw_query(uri.query()) {
        Ok(None) => {}
        _ => {
            return storage_error(
                StatusCode::UNAUTHORIZED,
                "Signed object URL does not permit unsigned transform parameters",
            );
        }
    }
    let project_ref = match verify_signed_download_with_snapshots(
        &state.storage_compat,
        Some(&state.snapshots),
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
            append_upstream_response_headers(&resp_headers, out.headers_mut());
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
    Json(json!({
        "url": build_signed_upload_path(&bucket, &object_path, &token),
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
    let req_project_ref = resolve_project_ref_with_snapshots(&state.snapshots, &headers).ok();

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
            append_upstream_response_headers(&resp_headers, out.headers_mut());
            out
        }
        Err(_) => storage_error(
            StatusCode::BAD_GATEWAY,
            "Object storage upstream unavailable",
        ),
    }
}

fn s3_uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if unreserved || (!encode_slash && b == b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn canonicalize_sigv4_query(raw_query: Option<&str>) -> String {
    let Some(qs) = raw_query.filter(|q| !q.is_empty()) else {
        return String::new();
    };
    let mut pairs: Vec<(String, String)> = url::form_urlencoded::parse(qs.as_bytes())
        .map(|(k, v)| (s3_uri_encode(&k, true), s3_uri_encode(&v, true)))
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

fn parse_amz_date_epoch_secs(amz_date: &str) -> Option<u64> {
    if amz_date.len() != 16 || !amz_date.ends_with('Z') || amz_date.as_bytes()[8] != b'T' {
        return None;
    }
    let year: i32 = amz_date[0..4].parse().ok()?;
    let month: u32 = amz_date[4..6].parse().ok()?;
    let day: u32 = amz_date[6..8].parse().ok()?;
    let hour: u32 = amz_date[9..11].parse().ok()?;
    let min: u32 = amz_date[11..13].parse().ok()?;
    let sec: u32 = amz_date[13..15].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    // Howard Hinnant civil-from-days algorithm -> Unix epoch seconds
    let y = year - i32::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u32;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era as i64 * 146_097 + doe as i64 - 719_468;
    if days < 0 {
        return None;
    }
    Some((days as u64) * 86_400 + u64::from(hour) * 3_600 + u64::from(min) * 60 + u64::from(sec))
}

fn decrypt_s3_secret_value(
    project_ref: &str,
    access_key_id: &str,
    raw: &str,
    use_control_secret_ctx: bool,
) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.starts_with("enc:") {
        return Some(trimmed.to_owned());
    }
    let key_raw = std::env::var("SECRETS_ENCRYPTION_KEY").ok()?;
    let active_key = if key_raw.len() >= 32 {
        key_raw
    } else {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(key_raw.as_bytes()))
    };
    let prev_key = supacloud_runtime_core::security::previous_secrets_encryption_key_from_env();
    let ctx = if use_control_secret_ctx {
        Some(supacloud_runtime_core::security::EnvelopeContext {
            project_ref: Some(project_ref.to_owned()),
            scope: Some("storage-s3".to_owned()),
            name: Some(access_key_id.to_owned()),
            purpose: None,
        })
    } else {
        None
    };
    supacloud_runtime_core::security::decrypt_secret_envelope_v2_only(
        trimmed,
        &active_key,
        prev_key.as_deref(),
        ctx.as_ref(),
    )
    .ok()
}

async fn resolve_tenant_s3_secret_key(
    state: &DataGatewayState,
    project_ref: &str,
    access_key_id: &str,
) -> Option<String> {
    if let Ok(env_map) = supacloud_fs_authority::tenant_env::read_tenant_env(
        state.auth_admin.tenants_dir(),
        project_ref,
    ) {
        let ak = env_map
            .get("S3_ACCESS_KEY_ID")
            .or_else(|| env_map.get("S3_ACCESS_KEY"))
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        let sk = env_map
            .get("S3_SECRET_ACCESS_KEY")
            .or_else(|| env_map.get("S3_SECRET_KEY"))
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        if let (Some(expected_ak), Some(secret)) = (ak, sk) {
            if supacloud_runtime_core::security::constant_time_str_eq(expected_ak, access_key_id) {
                return Some(secret.to_owned());
            }
        }
        if let Some(raw_map) = env_map.get("SUPACLOUD_S3_CREDENTIALS_ENC") {
            if let Ok(serde_json::Value::Object(map)) =
                serde_json::from_str::<serde_json::Value>(raw_map)
            {
                for (k, v) in map {
                    if supacloud_runtime_core::security::constant_time_str_eq(&k, access_key_id) {
                        if let Some(enc) = v.as_str() {
                            if let Some(plain) =
                                decrypt_s3_secret_value(project_ref, access_key_id, enc, true)
                            {
                                return Some(plain);
                            }
                        }
                    }
                }
            }
        }
    }
    if let Some(ref pool) = state.control_db {
        if let Ok(client) = pool.get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT value_encrypted FROM public.project_control_secrets
                     WHERE project_ref = $1 AND scope = 'storage-s3' AND name = $2
                     LIMIT 1",
                    &[&project_ref, &access_key_id],
                )
                .await
            {
                let enc: String = row.get(0);
                if let Some(plain) =
                    decrypt_s3_secret_value(project_ref, access_key_id, &enc, true)
                {
                    return Some(plain);
                }
            }
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT s3_access_key, COALESCE(s3_secret_key_encrypted, s3_secret_key)
                     FROM public.projects
                     WHERE ref = $1 AND deleted_at IS NULL
                     LIMIT 1",
                    &[&project_ref],
                )
                .await
            {
                let ak: Option<String> = row.get(0);
                let sk: Option<String> = row.get(1);
                if let (Some(expected_ak), Some(raw_sk)) = (ak, sk) {
                    if supacloud_runtime_core::security::constant_time_str_eq(
                        expected_ak.trim(),
                        access_key_id,
                    ) {
                        if let Some(plain) =
                            decrypt_s3_secret_value(project_ref, access_key_id, &raw_sk, false)
                        {
                            return Some(plain);
                        }
                    }
                }
            }
        }
    }
    let global_ak = std::env::var("SUPACLOUD_S3_ACCESS_KEY_ID")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let global_sk = std::env::var("SUPACLOUD_S3_SECRET_ACCESS_KEY")
        .ok()
        .filter(|s| !s.trim().is_empty());
    if let (Some(expected_ak), Some(secret)) = (global_ak, global_sk) {
        if supacloud_runtime_core::security::constant_time_str_eq(expected_ak.trim(), access_key_id)
        {
            return Some(secret.trim().to_owned());
        }
    }
    None
}

struct S3SigV4VerifyInput<'a> {
    project_ref: &'a str,
    method: &'a Method,
    uri_path: &'a str,
    raw_query: Option<&'a str>,
    headers: &'a HeaderMap,
    auth_header: &'a str,
    max_bytes: u64,
}

async fn verify_s3_sigv4_request(
    state: &DataGatewayState,
    input: S3SigV4VerifyInput<'_>,
    body: Body,
) -> Result<Body, Response> {
    use sha2::{Digest, Sha256};

    let parsed =
        crate::storage_security::parse_sigv4_authorization(input.auth_header).map_err(|e| {
            storage_error(
                StatusCode::FORBIDDEN,
                &format!("Invalid S3 SigV4 authorization: {}", e.message),
            )
        })?;
    if parsed.service != "s3" {
        return Err(storage_error(
            StatusCode::FORBIDDEN,
            "SigV4 credential scope service must be s3",
        ));
    }
    if !parsed.signed_headers.iter().any(|h| h == "host")
        || !parsed.signed_headers.iter().any(|h| h == "x-amz-date")
    {
        return Err(storage_error(
            StatusCode::FORBIDDEN,
            "SigV4 SignedHeaders must include host and x-amz-date",
        ));
    }
    let amz_date = input
        .headers
        .get("x-amz-date")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| v.starts_with(&parsed.date))
        .ok_or_else(|| storage_error(StatusCode::FORBIDDEN, "Missing or mismatched x-amz-date"))?;
    let req_epoch = parse_amz_date_epoch_secs(amz_date)
        .ok_or_else(|| storage_error(StatusCode::FORBIDDEN, "Invalid x-amz-date format"))?;
    let now = now_epoch_secs();
    if now.abs_diff(req_epoch) > 900 {
        return Err(storage_error(
            StatusCode::FORBIDDEN,
            "S3 SigV4 request timestamp outside allowed 15-minute skew",
        ));
    }

    let Some(secret_key) =
        resolve_tenant_s3_secret_key(state, input.project_ref, &parsed.access_key_id).await
    else {
        return Err(storage_error(
            StatusCode::FORBIDDEN,
            "Invalid S3 access key ID",
        ));
    };

    let declared_sha = input
        .headers
        .get("x-amz-content-sha256")
        .and_then(|v| v.to_str().ok())
        .map(str::trim);
    let (payload_hash, next_body) = if declared_sha == Some("UNSIGNED-PAYLOAD") {
        if !parsed
            .signed_headers
            .iter()
            .any(|h| h == "x-amz-content-sha256")
        {
            return Err(storage_error(
                StatusCode::FORBIDDEN,
                "UNSIGNED-PAYLOAD requires x-amz-content-sha256 in SignedHeaders",
            ));
        }
        ("UNSIGNED-PAYLOAD".to_owned(), body)
    } else {
        let cap = (input.max_bytes.min(64 * 1024 * 1024)) as usize;
        let bytes = axum::body::to_bytes(body, cap).await.map_err(|_| {
            storage_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "S3 signed payload exceeds inline verification limit",
            )
        })?;
        let computed = hex::encode(Sha256::digest(&bytes));
        if let Some(expected_hex) = declared_sha {
            if !expected_hex.eq_ignore_ascii_case(&computed) {
                return Err(storage_error(
                    StatusCode::FORBIDDEN,
                    "x-amz-content-sha256 digest mismatch",
                ));
            }
        }
        (computed, Body::from(bytes))
    };

    let mut canonical_headers = String::new();
    for hname in &parsed.signed_headers {
        let val = input
            .headers
            .get(hname.as_str())
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                storage_error(
                    StatusCode::FORBIDDEN,
                    &format!("Missing signed header: {hname}"),
                )
            })?;
        let collapsed = val.split_whitespace().collect::<Vec<_>>().join(" ");
        canonical_headers.push_str(hname);
        canonical_headers.push(':');
        canonical_headers.push_str(&collapsed);
        canonical_headers.push('\n');
    }
    let signed_headers_line = parsed.signed_headers.join(";");
    let canonical_uri = s3_uri_encode(input.uri_path, false);
    let canonical_query = canonicalize_sigv4_query(input.raw_query);
    let canonical_request = format!(
        "{}{}{}{}{}{}{}{}{}{}{}",
        input.method.as_str(),
        "\n",
        canonical_uri,
        "\n",
        canonical_query,
        "\n",
        canonical_headers,
        "\n",
        signed_headers_line,
        "\n",
        payload_hash,
    );
    let cr_hash = hex::encode(Sha256::digest(canonical_request.as_bytes()));
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{}/{}/{}/aws4_request\n{cr_hash}",
        parsed.date, parsed.region, parsed.service
    );
    if !crate::storage_security::verify_sigv4_signature(&secret_key, &parsed, &string_to_sign) {
        return Err(storage_error(
            StatusCode::FORBIDDEN,
            "S3 SigV4 signature verification failed",
        ));
    }
    Ok(next_body)
}

pub async fn s3_dispatch(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, rest)): Path<(String, String)>,
    req: Request<Body>,
) -> Response {
    let (parts, body) = req.into_parts();
    let method = parts.method;
    let headers = parts.headers;
    let uri_path = parts.uri.path().to_owned();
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
    let Ok(tenant) = state.snapshots.resolve_active_tenant(&project_ref) else {
        return storage_error(StatusCode::NOT_FOUND, "Project not found");
    };
    let (role, verified_body) = if auth.starts_with("AWS4-HMAC-SHA256") {
        match verify_s3_sigv4_request(
            &state,
            S3SigV4VerifyInput {
                project_ref: &project_ref,
                method: &method,
                uri_path: &uri_path,
                raw_query: query.as_deref(),
                headers: &headers,
                auth_header: &auth,
                max_bytes: tenant.storage_max_object_bytes,
            },
            body,
        )
        .await
        {
            Ok(b) => (ApiPrincipalRole::ServiceRole, b),
            Err(resp) => return resp,
        }
    } else {
        match storage_principal(&state, &tenant, &headers) {
            Ok(r) => (r, body),
            Err(err) => return map_gateway_err(err),
        }
    };
    if state.storage_upstream_url.trim().is_empty() {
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
            verified_body,
        )
        .await;
    }
    let upstream = state.storage_upstream_url.trim_end_matches('/');
    let target = format!("{upstream}/storage/v1/{rest}");
    let method_obj =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut req = apply_upstream_storage_auth(
        state.auth_admin.tenants_dir(),
        state.http.request(method_obj, &target),
        &project_ref,
        role,
        if auth.starts_with("Bearer ") {
            Some(auth.as_str())
        } else {
            None
        },
        if !apikey.is_empty() {
            Some(apikey.as_str())
        } else {
            None
        },
    );
    let mut forwarded_headers = HeaderMap::new();
    sanitize_proxy_request_headers(&headers, &mut forwarded_headers);
    for (k, v) in &forwarded_headers {
        if k.as_str().eq_ignore_ascii_case("x-supacloud-dataplane-hop")
            || k.as_str().eq_ignore_ascii_case("authorization")
            || k.as_str().eq_ignore_ascii_case("apikey")
        {
            continue;
        }
        req = req.header(k, v);
    }
    if !matches!(method, Method::GET | Method::HEAD) {
        req = req.body(reqwest::Body::wrap_stream(verified_body.into_data_stream()));
    }
    match req.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut out_headers = HeaderMap::new();
            append_upstream_response_headers(resp.headers(), &mut out_headers);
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
#[path = "storage_compat_tests.rs"]
mod tests;
