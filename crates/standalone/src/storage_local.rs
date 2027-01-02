//! Full-parity capability-confined (`cap-std`) Storage Data-Plane engine for
//! `supacloud-standalone`, backed by `storage.buckets` & `storage.objects` with
//! PostgreSQL RLS enforcement, `multipart/form-data` unpacking, `Range`/`ETag`,
//! `?download=`, `list`/`list-v2`, `move`/`copy`, batch delete, in-process pure-Rust
//! `/storage/v1/render/image/*` transforms, TUS 1.0.0 resumable uploads, and
//! stateless HMAC-SHA256 single/batch signed URLs.

use crate::image_transform::{transform_media_bytes, MediaRenderParams};
use crate::project_state::{
    anonymous_standalone_credential, extract_raw_token_from_headers_or_query,
    resolve_standalone_credential_with_jwks, ProjectSecrets, ResolvedStandaloneCredential,
};
use crate::storage_tus_sign::{attach_tus_and_signed_routes, StandaloneTusUpload};
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, delete, get, post};
use axum::{Json, Router};
use dashmap::DashMap;
use deadpool_postgres::{Pool, Transaction};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path as StdPath, PathBuf};
use std::sync::Arc;
use supacloud_dataplane_core::storage_helpers::{
    build_download_disposition_header, mime_matches_allowlist, parse_cache_control_seconds_or_raw,
    parse_rfc9110_byte_range, validate_and_normalize_object_key, validate_storage_bucket_id,
    ImageTransformSpec,
};
use supacloud_dataplane_core::storage_protocol::StorageTokenCodec;
use supacloud_fs_authority::open_confined_root;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;
use uuid::Uuid;

pub const DEFAULT_MAX_OBJECT_BYTES: u64 = 1024 * 1024 * 1024;

pub struct LocalStorageState {
    pub pool: Pool,
    pub secrets: ProjectSecrets,
    pub storage_root: PathBuf,
    pub max_object_bytes: u64,
    pub token_codec: StorageTokenCodec,
    pub tus_spool_dir: PathBuf,
    pub tus_uploads: DashMap<String, StandaloneTusUpload>,
    pub external_image_gateway_url: Option<String>,
    pub jwks_store: Option<Arc<crate::oidc_bridge::RuntimeJwksStore>>,
    pub http: reqwest::Client,
}

impl LocalStorageState {
    pub fn new(pool: Pool, secrets: ProjectSecrets, storage_root: PathBuf) -> Self {
        let upgraded = secrets.with_derived_opaque_keys();
        let signing_secret = std::env::var("SUPACLOUD_STORAGE_SIGNING_SECRET")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("storage-sign:{}", upgraded.jwt_secret));
        let max_object_bytes = std::env::var("SUPACLOUD_STORAGE_MAX_BYTES")
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(DEFAULT_MAX_OBJECT_BYTES);
        let external_image_gateway_url = std::env::var("IMAGE_TRANSFORM_URL")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty());
        let tus_spool_dir = storage_root.join(".tus-spool");
        let state = Self {
            pool,
            secrets: upgraded,
            storage_root,
            max_object_bytes,
            token_codec: StorageTokenCodec::new(signing_secret.into_bytes()),
            tus_spool_dir,
            tus_uploads: DashMap::new(),
            external_image_gateway_url,
            jwks_store: None,
            http: reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("storage http client"),
        };
        crate::storage_tus_sign::hydrate_standalone_tus_uploads_sync(&state);
        state
    }

    pub fn with_jwks_store(mut self, store: Arc<crate::oidc_bridge::RuntimeJwksStore>) -> Self {
        self.jwks_store = Some(store);
        self
    }
}

#[derive(Debug, Deserialize)]
struct CreateOrUpdateBucketBody {
    pub id: Option<String>,
    pub name: Option<String>,
    #[serde(default)]
    pub public: bool,
    pub file_size_limit: Option<i64>,
    pub allowed_mime_types: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct ListObjectsBody {
    #[serde(default)]
    pub prefix: String,
    #[serde(default = "default_list_limit")]
    pub limit: i64,
    #[serde(default)]
    pub offset: i64,
    pub search: Option<String>,
}

#[derive(Debug, Deserialize)]
struct MoveCopyInput {
    #[serde(rename = "bucketId")]
    pub bucket_id: String,
    #[serde(rename = "sourceKey")]
    pub source_key: String,
    #[serde(rename = "destinationBucket")]
    pub destination_bucket: Option<String>,
    #[serde(rename = "destinationKey")]
    pub destination_key: String,
}

#[derive(Debug, Deserialize)]
struct BatchDeleteInput {
    #[serde(default)]
    pub prefixes: Vec<String>,
}

fn default_list_limit() -> i64 {
    100
}

pub(crate) fn storage_err(status: StatusCode, error: &str, message: impl Into<String>) -> Response {
    with_storage_cors(
        (
            status,
            Json(json!({
                "statusCode": status.as_u16().to_string(),
                "error": error,
                "message": message.into(),
            })),
        )
            .into_response(),
    )
}

pub fn storage_cors_layer() -> tower_http::cors::CorsLayer {
    use axum::http::header::{
        AUTHORIZATION, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE,
        CONTENT_TYPE, ETAG, IF_NONE_MATCH, LOCATION, RANGE,
    };
    use axum::http::HeaderName;
    use tower_http::cors::{Any, CorsLayer};

    CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
            Method::HEAD,
        ])
        .allow_headers([
            AUTHORIZATION,
            HeaderName::from_static("apikey"),
            CONTENT_TYPE,
            CACHE_CONTROL,
            HeaderName::from_static("x-upsert"),
            HeaderName::from_static("x-client-info"),
            RANGE,
            IF_NONE_MATCH,
            HeaderName::from_static("tus-resumable"),
            HeaderName::from_static("upload-length"),
            HeaderName::from_static("upload-offset"),
            HeaderName::from_static("upload-metadata"),
            HeaderName::from_static("upload-defer-length"),
            HeaderName::from_static("upload-concat"),
        ])
        .expose_headers([
            CONTENT_RANGE,
            CONTENT_LENGTH,
            CONTENT_DISPOSITION,
            ETAG,
            LOCATION,
            HeaderName::from_static("tus-resumable"),
            HeaderName::from_static("tus-version"),
            HeaderName::from_static("tus-extension"),
            HeaderName::from_static("tus-max-size"),
            HeaderName::from_static("upload-offset"),
            HeaderName::from_static("upload-length"),
        ])
}

pub(crate) fn with_storage_cors(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.entry("access-control-allow-origin")
        .or_insert_with(|| HeaderValue::from_static("*"));
    h.entry("access-control-allow-methods").or_insert_with(|| {
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD")
    });
    h.entry("access-control-allow-headers").or_insert_with(|| {
        HeaderValue::from_static(
            "authorization, apikey, content-type, cache-control, x-upsert, x-client-info, range, if-none-match, tus-resumable, upload-length, upload-offset, upload-metadata, upload-defer-length, upload-concat",
        )
    });
    h.entry("access-control-expose-headers").or_insert_with(|| {
        HeaderValue::from_static(
            "content-range, content-length, content-disposition, etag, location, tus-resumable, tus-version, tus-extension, tus-max-size, upload-offset, upload-length, x-supacloud-pdf-pages, x-supacloud-source-colorspace, x-supacloud-c2pa",
        )
    });
    resp
}

pub(crate) fn verify_storage_principal(
    headers: &HeaderMap,
    query: Option<&str>,
    secrets: &ProjectSecrets,
) -> Result<ResolvedStandaloneCredential, Response> {
    verify_storage_principal_with_jwks(headers, query, secrets, None)
}

pub(crate) fn verify_storage_principal_with_jwks(
    headers: &HeaderMap,
    query: Option<&str>,
    secrets: &ProjectSecrets,
    jwks: Option<&crate::oidc_bridge::RuntimeJwksStore>,
) -> Result<ResolvedStandaloneCredential, Response> {
    let raw = extract_raw_token_from_headers_or_query(headers, query);
    resolve_standalone_credential_with_jwks(raw.as_deref(), secrets, jwks)
        .map_err(|msg| storage_err(StatusCode::UNAUTHORIZED, "Unauthorized", msg))
}

pub(crate) async fn apply_storage_tx_rls(
    tx: &Transaction<'_>,
    cred: &ResolvedStandaloneCredential,
) -> Result<(), Response> {
    if cred.is_service_role {
        return Ok(());
    }
    let role_ident = format!("\"{}\"", cred.role.replace('"', "\"\""));
    tx.batch_execute(&format!("SET LOCAL ROLE {role_ident}"))
        .await
        .map_err(|e| storage_err(StatusCode::FORBIDDEN, "Unauthorized", e.to_string()))?;
    let sub = cred.sub.as_deref().unwrap_or("");
    tx.query(
        "SELECT set_config('request.jwt.claims', $1, true),
                set_config('request.jwt.claim.role', $2, true),
                set_config('request.jwt.claim.sub', $3, true)",
        &[&cred.claims_json, &cred.role, &sub],
    )
    .await
    .map(|_| ())
    .map_err(|e| storage_err(StatusCode::FORBIDDEN, "Unauthorized", e.to_string()))
}

pub(crate) fn validate_bucket_and_object(
    bucket: &str,
    raw_key: Option<&str>,
) -> Result<Option<String>, Response> {
    validate_storage_bucket_id(bucket)
        .map_err(|m| storage_err(StatusCode::BAD_REQUEST, "InvalidInput", m))?;
    match raw_key {
        None => Ok(None),
        Some(k) => validate_and_normalize_object_key(k)
            .map(Some)
            .map_err(|m| storage_err(StatusCode::BAD_REQUEST, "InvalidKey", m)),
    }
}

pub(crate) async fn authorize_storage_operation(
    state: &LocalStorageState,
    cred: &ResolvedStandaloneCredential,
    bucket: &str,
    clean_key: &str,
    is_write: bool,
    declared_len: Option<u64>,
    declared_mime: Option<&str>,
) -> Result<(), Response> {
    let mut conn = state.pool.get().await.map_err(|e| {
        storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            e.to_string(),
        )
    })?;
    let tx = conn.transaction().await.map_err(|e| {
        storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "DatabaseError",
            e.to_string(),
        )
    })?;

    let b_row = tx
        .query_opt(
            "SELECT file_size_limit, allowed_mime_types FROM storage.buckets WHERE id = $1 LIMIT 1",
            &[&bucket],
        )
        .await
        .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "DatabaseError", e.to_string()))?
        .ok_or_else(|| storage_err(StatusCode::NOT_FOUND, "BucketNotFound", "Bucket not found"))?;

    if is_write {
        let size_limit: Option<i64> = b_row.try_get(0).ok().flatten();
        if let (Some(lim), Some(obs)) = (size_limit.filter(|l| *l > 0), declared_len) {
            if obs > lim as u64 {
                return Err(storage_err(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "EntityTooLarge",
                    "The object exceeded the maximum allowed size",
                ));
            }
        }
        let allowed_mimes: Option<Vec<String>> = b_row.try_get(1).ok().flatten();
        if let (Some(ref list), Some(mime)) = (allowed_mimes, declared_mime) {
            if !mime_matches_allowlist(mime, list) {
                return Err(storage_err(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "InvalidMimeType",
                    format!("mime type {mime} is not supported"),
                ));
            }
        }
    } else {
        apply_storage_tx_rls(&tx, cred).await?;
        let obj = tx
            .query_opt(
                "SELECT COALESCE((metadata->>'quarantined')::boolean, false)
                 FROM storage.objects WHERE bucket_id = $1 AND name = $2 LIMIT 1",
                &[&bucket, &clean_key],
            )
            .await
            .map_err(|_| storage_err(StatusCode::FORBIDDEN, "Unauthorized", "Access denied"))?
            .ok_or_else(|| storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found"))?;
        if obj.try_get::<_, bool>(0).unwrap_or(false) {
            return Err(storage_err(
                StatusCode::LOCKED,
                "Locked",
                "Object is quarantined",
            ));
        }
    }
    Ok(())
}

static IMAGE_TRANSFORM_SEMAPHORE: std::sync::OnceLock<tokio::sync::Semaphore> =
    std::sync::OnceLock::new();

pub(crate) async fn copy_staged_file_confined_atomic(
    storage_root: &StdPath,
    bucket: &str,
    clean_key: &str,
    spool_path: &StdPath,
) -> Result<(), Response> {
    let root_dir = storage_root.to_path_buf();
    let rel = PathBuf::from(bucket).join(clean_key);
    let src = spool_path.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let _ = fs::create_dir_all(&root_dir);
        let root = open_confined_root(&root_dir).map_err(|e| e.to_string())?;
        if let Some(parent) = rel.parent() {
            root.create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let tmp_name = format!(".tmp-{}", Uuid::new_v4());
        let tmp_rel = match rel.parent() {
            Some(p) if !p.as_os_str().is_empty() => p.join(&tmp_name),
            _ => PathBuf::from(&tmp_name),
        };
        let mut src_f = fs::File::open(&src).map_err(|e| e.to_string())?;
        let copy_res = (|| -> Result<(), String> {
            let mut dst_f = root.create(&tmp_rel).map_err(|e| e.to_string())?;
            std::io::copy(&mut src_f, &mut dst_f).map_err(|e| e.to_string())?;
            dst_f.sync_data().map_err(|e| e.to_string())?;
            Ok(())
        })();
        if let Err(err) = copy_res {
            let _ = root.remove_file(&tmp_rel);
            return Err(err);
        }
        if let Err(err) = root.rename(&tmp_rel, &root, &rel) {
            let _ = root.remove_file(&tmp_rel);
            return Err(err.to_string());
        }
        Ok(())
    })
    .await
    .map_err(|_| {
        storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "StorageIoError",
            "Storage copy worker panicked",
        )
    })?
    .map_err(|e| storage_err(StatusCode::INTERNAL_SERVER_ERROR, "StorageIoError", e))
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn commit_staged_file_to_storage(
    state: &LocalStorageState,
    cred: &ResolvedStandaloneCredential,
    bucket: &str,
    clean_key: &str,
    spool_path: &StdPath,
    content_type: &str,
    cache_control: &str,
    upsert: bool,
) -> Result<Value, Response> {
    let file_len = tokio::fs::metadata(spool_path)
        .await
        .map(|m| m.len())
        .map_err(|e| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolReadError",
                e.to_string(),
            )
        })?;
    if file_len > state.max_object_bytes {
        return Err(storage_err(
            StatusCode::PAYLOAD_TOO_LARGE,
            "EntityTooLarge",
            "The object exceeded the maximum allowed size",
        ));
    }

    authorize_storage_operation(
        state,
        cred,
        bucket,
        clean_key,
        true,
        Some(file_len),
        Some(content_type),
    )
    .await?;

    let mut conn = state.pool.get().await.map_err(|e| {
        storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            e.to_string(),
        )
    })?;
    let tx = conn.transaction().await.map_err(|e| {
        storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "DatabaseError",
            e.to_string(),
        )
    })?;
    apply_storage_tx_rls(&tx, cred).await?;

    let owner_uuid = cred.sub.as_deref().and_then(|s| Uuid::parse_str(s).ok());
    let meta = json!({
        "size": file_len,
        "mimetype": content_type,
        "cacheControl": cache_control,
    });
    let sql = if upsert {
        "INSERT INTO storage.objects (bucket_id, name, owner, metadata)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (bucket_id, name) DO UPDATE
           SET metadata = EXCLUDED.metadata,
               owner = COALESCE(EXCLUDED.owner, storage.objects.owner),
               updated_at = now()
         RETURNING id::text"
    } else {
        "INSERT INTO storage.objects (bucket_id, name, owner, metadata)
         VALUES ($1, $2, $3, $4::jsonb)
         RETURNING id::text"
    };
    let row = tx
        .query_one(sql, &[&bucket, &clean_key, &owner_uuid, &meta])
        .await
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("duplicate key") {
                storage_err(
                    StatusCode::CONFLICT,
                    "Duplicate",
                    "The resource already exists",
                )
            } else if msg.contains("row-level security") || msg.contains("permission denied") {
                storage_err(
                    StatusCode::FORBIDDEN,
                    "Unauthorized",
                    "new row violates row-level security policy",
                )
            } else {
                storage_err(StatusCode::BAD_REQUEST, "DatabaseError", msg)
            }
        })?;
    let obj_id: String = row.get(0);
    copy_staged_file_confined_atomic(&state.storage_root, bucket, clean_key, spool_path).await?;
    if let Err(e) = tx.commit().await {
        if !upsert {
            if let Ok(root) = open_confined_root(&state.storage_root) {
                let _ = root.remove_file(PathBuf::from(bucket).join(clean_key));
            }
        }
        return Err(storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "DatabaseError",
            e.to_string(),
        ));
    }

    Ok(json!({
        "Id": obj_id,
        "Key": format!("{bucket}/{clean_key}"),
    }))
}

pub(crate) async fn stream_body_to_storage(
    state: &LocalStorageState,
    cred: &ResolvedStandaloneCredential,
    headers: &HeaderMap,
    bucket: &str,
    clean_key: &str,
    body: Body,
    upsert: bool,
) -> Result<Value, Response> {
    let raw_ct = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let mut cache_control = headers
        .get(axum::http::header::CACHE_CONTROL)
        .and_then(|v| v.to_str().ok())
        .and_then(parse_cache_control_seconds_or_raw)
        .unwrap_or_else(|| "3600".to_owned());

    let spool_dir = state.storage_root.join(".upload-spool");
    let spool_guard =
        supacloud_runtime_core::proxy_stream::TempSpoolFile::create_sync(&spool_dir, "upload")
            .map_err(|e| {
                storage_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "SpoolError",
                    e.to_string(),
                )
            })?;

    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(spool_guard.path())
        .await
        .map_err(|e| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolError",
                e.to_string(),
            )
        })?;

    let mut effective_ct = raw_ct.clone();
    if raw_ct
        .trim_start()
        .to_ascii_lowercase()
        .starts_with("multipart/form-data")
    {
        let boundary = multer::parse_boundary(&raw_ct).map_err(|e| {
            storage_err(
                StatusCode::BAD_REQUEST,
                "InvalidMultipart",
                format!("Invalid multipart boundary: {e}"),
            )
        })?;
        let mut multipart = multer::Multipart::new(body.into_data_stream(), boundary);
        let mut found_payload = false;
        while let Some(field) = multipart.next_field().await.map_err(|e| {
            storage_err(
                StatusCode::BAD_REQUEST,
                "InvalidMultipart",
                format!("Invalid multipart payload: {e}"),
            )
        })? {
            let name_lc = field.name().unwrap_or("").trim().to_ascii_lowercase();
            let has_filename = field.file_name().is_some();
            if name_lc == "cachecontrol" || name_lc == "cache_control" {
                if let Ok(text) = field.text().await {
                    if let Some(parsed) = parse_cache_control_seconds_or_raw(&text) {
                        cache_control = parsed;
                    }
                }
                continue;
            }
            if found_payload || !(has_filename || name_lc == "file" || name_lc.is_empty()) {
                continue;
            }
            found_payload = true;
            if let Some(ct) = field
                .content_type()
                .map(|m| m.as_ref().trim().to_owned())
                .filter(|s| !s.is_empty())
            {
                effective_ct = ct;
            }
            let mut field = field;
            let mut total = 0u64;
            while let Some(chunk) = field.chunk().await.map_err(|e| {
                storage_err(StatusCode::BAD_REQUEST, "StreamReadError", e.to_string())
            })? {
                total = total.saturating_add(chunk.len() as u64);
                if total > state.max_object_bytes {
                    return Err(storage_err(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "EntityTooLarge",
                        "The object exceeded the maximum allowed size",
                    ));
                }
                file.write_all(&chunk).await.map_err(|e| {
                    storage_err(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "SpoolWriteError",
                        e.to_string(),
                    )
                })?;
            }
        }
        if !found_payload {
            return Err(storage_err(
                StatusCode::BAD_REQUEST,
                "InvalidMultipart",
                "Multipart upload did not contain a file part",
            ));
        }
    } else {
        let mut total = 0u64;
        let mut stream = body.into_data_stream();
        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res.map_err(|e| {
                storage_err(StatusCode::BAD_REQUEST, "StreamReadError", e.to_string())
            })?;
            total = total.saturating_add(chunk.len() as u64);
            if total > state.max_object_bytes {
                return Err(storage_err(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "EntityTooLarge",
                    "The object exceeded the maximum allowed size",
                ));
            }
            file.write_all(&chunk).await.map_err(|e| {
                storage_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "SpoolWriteError",
                    e.to_string(),
                )
            })?;
        }
    }
    file.flush().await.map_err(|e| {
        storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SpoolWriteError",
            e.to_string(),
        )
    })?;
    drop(file);

    commit_staged_file_to_storage(
        state,
        cred,
        bucket,
        clean_key,
        spool_guard.path(),
        &effective_ct,
        &cache_control,
        upsert,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn serve_object_download(
    state: &LocalStorageState,
    method: &Method,
    headers: &HeaderMap,
    cred: &ResolvedStandaloneCredential,
    bucket: &str,
    raw_key: &str,
    query: Option<&str>,
    bypass_rls: bool,
    require_public_bucket: bool,
    force_transform: Option<ImageTransformSpec>,
) -> Response {
    let clean_key = match validate_bucket_and_object(bucket, Some(raw_key)) {
        Ok(Some(k)) => k,
        Ok(None) => {
            return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Missing object key")
        }
        Err(resp) => return resp,
    };

    let Ok(mut conn) = state.pool.get().await else {
        return with_storage_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let Ok(tx) = conn.transaction().await else {
        return with_storage_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    if !bypass_rls && !require_public_bucket {
        if let Err(resp) = apply_storage_tx_rls(&tx, cred).await {
            return resp;
        }
    }
    let row = match tx
        .query_opt(
            "SELECT b.public,
                    o.id::text,
                    COALESCE(o.metadata->>'mimetype', 'application/octet-stream'),
                    COALESCE(o.metadata->>'cacheControl', '3600'),
                    COALESCE((o.metadata->>'quarantined')::boolean, false)
             FROM storage.buckets b
             JOIN storage.objects o ON o.bucket_id = b.id AND o.name = $2
             WHERE b.id = $1
             LIMIT 1",
            &[&bucket, &clean_key],
        )
        .await
    {
        Ok(Some(r)) => r,
        Ok(None) => return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found"),
        Err(_) => return storage_err(StatusCode::FORBIDDEN, "Unauthorized", "Access denied"),
    };
    let is_public: bool = row.get(0);
    if require_public_bucket && !is_public {
        return storage_err(
            StatusCode::BAD_REQUEST,
            "BucketNotPublic",
            "Bucket not found or not public",
        );
    }
    if row.get::<_, bool>(4) {
        return storage_err(StatusCode::LOCKED, "Locked", "Object is quarantined");
    }
    let obj_id: String = row.get(1);
    let mime: String = row.get(2);
    let db_cc: String = row.get(3);
    let _ = tx.commit().await;

    let cache_control = if db_cc.bytes().all(|b| b.is_ascii_digit()) {
        if require_public_bucket {
            format!("public, max-age={db_cc}")
        } else {
            format!("private, max-age={db_cc}")
        }
    } else {
        db_cc
    };
    let etag_val = format!("\"{obj_id}\"");

    let Ok(root) = open_confined_root(&state.storage_root) else {
        return storage_err(StatusCode::NOT_FOUND, "NotFound", "Storage root missing");
    };
    let rel = PathBuf::from(bucket).join(&clean_key);

    let transform_spec = force_transform.or_else(|| ImageTransformSpec::from_query(query));
    if let Some(spec) = transform_spec {
        let Ok(raw_bytes) = root.read(&rel) else {
            return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
        };
        let sem = IMAGE_TRANSFORM_SEMAPHORE.get_or_init(|| tokio::sync::Semaphore::new(4));
        let Ok(_permit) = sem.acquire().await else {
            return storage_err(
                StatusCode::SERVICE_UNAVAILABLE,
                "TransformUnavailable",
                "Image transform queue unavailable",
            );
        };
        let mime_owned = mime.clone();
        let spec_owned = spec.clone();
        let media_params = MediaRenderParams::from_query(query);
        let transformed = match tokio::task::spawn_blocking(move || {
            transform_media_bytes(&raw_bytes, &mime_owned, &spec_owned, &media_params)
        })
        .await
        {
            Ok(Ok(t)) => t,
            Ok(Err(msg)) => return storage_err(StatusCode::BAD_REQUEST, "InvalidImage", msg),
            Err(_) => {
                return storage_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "TransformError",
                    "Image transform worker panicked",
                )
            }
        };
        let len = transformed.bytes.len();
        let body = if *method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(Bytes::from(transformed.bytes))
        };
        let mut resp = Response::new(body);
        *resp.status_mut() = StatusCode::OK;
        populate_download_headers(
            resp.headers_mut(),
            transformed.content_type,
            &cache_control,
            &etag_val,
            len as u64,
            None,
            &clean_key,
            query,
        );
        if let Some(pages) = transformed.pdf_pages {
            if let Ok(hv) = HeaderValue::from_str(&pages.to_string()) {
                resp.headers_mut().insert("x-supacloud-pdf-pages", hv);
            }
        }
        if let Some(ref cs) = transformed.source_colorspace {
            if let Ok(hv) = HeaderValue::from_str(cs) {
                resp.headers_mut()
                    .insert("x-supacloud-source-colorspace", hv);
            }
        }
        if let Some(c2pa) = transformed.c2pa_status {
            resp.headers_mut()
                .insert("x-supacloud-c2pa", HeaderValue::from_static(c2pa));
        }
        return with_storage_cors(resp);
    }

    let Ok(cap_file) = root.open(&rel) else {
        return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
    };
    let std_file = cap_file.into_std();
    let total_len = std_file.metadata().map(|m| m.len()).unwrap_or(0);

    if let Some(inm) = headers
        .get(axum::http::header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    {
        if inm
            .split(',')
            .any(|c| c.trim().trim_start_matches("W/") == etag_val)
        {
            return with_storage_cors(StatusCode::NOT_MODIFIED.into_response());
        }
    }

    let mut file = tokio::fs::File::from_std(std_file);
    if let Some(range_hdr) = headers
        .get(axum::http::header::RANGE)
        .and_then(|v| v.to_str().ok())
    {
        if let Some((start, end)) = parse_rfc9110_byte_range(range_hdr, total_len) {
            let slice_len = end - start + 1;
            if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
                return with_storage_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
            }
            let body = if *method == Method::HEAD {
                Body::empty()
            } else {
                Body::from_stream(ReaderStream::with_capacity(file.take(slice_len), 64 * 1024))
            };
            let mut resp = Response::new(body);
            *resp.status_mut() = StatusCode::PARTIAL_CONTENT;
            populate_download_headers(
                resp.headers_mut(),
                &mime,
                &cache_control,
                &etag_val,
                slice_len,
                Some((start, end, total_len)),
                &clean_key,
                query,
            );
            return with_storage_cors(resp);
        }
        let mut resp = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
        if let Ok(hv) = HeaderValue::from_str(&format!("bytes */{total_len}")) {
            resp.headers_mut()
                .insert(axum::http::header::CONTENT_RANGE, hv);
        }
        return with_storage_cors(resp);
    }

    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from_stream(ReaderStream::with_capacity(file, 64 * 1024))
    };
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    populate_download_headers(
        resp.headers_mut(),
        &mime,
        &cache_control,
        &etag_val,
        total_len,
        None,
        &clean_key,
        query,
    );
    with_storage_cors(resp)
}

#[allow(clippy::too_many_arguments)]
fn populate_download_headers(
    out: &mut HeaderMap,
    mime: &str,
    cache_control: &str,
    etag: &str,
    content_len: u64,
    range: Option<(u64, u64, u64)>,
    clean_key: &str,
    query: Option<&str>,
) {
    if let Ok(hv) = HeaderValue::from_str(mime) {
        out.insert(axum::http::header::CONTENT_TYPE, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(cache_control) {
        out.insert(axum::http::header::CACHE_CONTROL, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(etag) {
        out.insert(axum::http::header::ETAG, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(&content_len.to_string()) {
        out.insert(axum::http::header::CONTENT_LENGTH, hv);
    }
    out.insert(
        axum::http::header::ACCEPT_RANGES,
        HeaderValue::from_static("bytes"),
    );
    if let Some((start, end, total)) = range {
        if let Ok(hv) = HeaderValue::from_str(&format!("bytes {start}-{end}/{total}")) {
            out.insert(axum::http::header::CONTENT_RANGE, hv);
        }
    }
    if let Some(disp) = build_download_disposition_header(clean_key, query) {
        if let Ok(hv) = HeaderValue::from_str(&disp) {
            out.insert(axum::http::header::CONTENT_DISPOSITION, hv);
        }
    }
}

async fn storage_options() -> Response {
    with_storage_cors(StatusCode::NO_CONTENT.into_response())
}

async fn storage_status() -> Response {
    with_storage_cors(
        Json(json!({
            "status": "ok",
            "version": "standalone-rust-v2-full-parity",
            "engine": "cap-std-rls-tus-signed-imagetransform",
        }))
        .into_response(),
    )
}

async fn storage_constraints(State(state): State<Arc<LocalStorageState>>) -> Response {
    with_storage_cors(
        Json(json!({
            "maxObjectSizeBytes": state.max_object_bytes,
            "tusMaxChunkBytes": 64 * 1024 * 1024,
            "backend": "local",
            "imageTransform": "builtin-pure-rust",
        }))
        .into_response(),
    )
}

async fn list_or_create_bucket(
    State(state): State<Arc<LocalStorageState>>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if method == Method::OPTIONS {
        return storage_options().await;
    }
    let cred = match verify_storage_principal(&headers, None, &state.secrets) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Ok(mut conn) = state.pool.get().await else {
        return with_storage_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let Ok(tx) = conn.transaction().await else {
        return with_storage_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    if let Err(resp) = apply_storage_tx_rls(&tx, &cred).await {
        return resp;
    }

    if method == Method::GET {
        let rows = tx
            .query(
                "SELECT id, name, public, file_size_limit, allowed_mime_types, created_at::text, updated_at::text
                 FROM storage.buckets ORDER BY name",
                &[],
            )
            .await
            .unwrap_or_default();
        let _ = tx.commit().await;
        let items: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                json!({
                    "id": r.get::<_, String>(0),
                    "name": r.get::<_, String>(1),
                    "public": r.get::<_, bool>(2),
                    "file_size_limit": r.get::<_, Option<i64>>(3),
                    "allowed_mime_types": r.get::<_, Option<Vec<String>>>(4),
                    "created_at": r.get::<_, String>(5),
                    "updated_at": r.get::<_, String>(6),
                })
            })
            .collect();
        return with_storage_cors(Json(items).into_response());
    }

    let Ok(input) = serde_json::from_slice::<CreateOrUpdateBucketBody>(&body) else {
        return storage_err(StatusCode::BAD_REQUEST, "InvalidInput", "Invalid JSON");
    };
    let name = input
        .name
        .or(input.id.clone())
        .unwrap_or_default()
        .trim()
        .to_owned();
    let id = input.id.unwrap_or_else(|| name.clone());
    if let Err(resp) = validate_bucket_and_object(&id, None) {
        return resp;
    }
    if let Err(e) = tx
        .execute(
            "INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
             VALUES ($1, $2, $3, $4, $5)",
            &[
                &id,
                &name,
                &input.public,
                &input.file_size_limit,
                &input.allowed_mime_types,
            ],
        )
        .await
    {
        return storage_err(StatusCode::BAD_REQUEST, "DatabaseError", e.to_string());
    }
    if tx.commit().await.is_err() {
        return with_storage_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }
    let _ = fs::create_dir_all(state.storage_root.join(&id));
    with_storage_cors(Json(json!({ "name": name })).into_response())
}

async fn mutate_or_get_bucket(
    State(state): State<Arc<LocalStorageState>>,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if method == Method::OPTIONS {
        return storage_options().await;
    }
    let cred = match verify_storage_principal(&headers, None, &state.secrets) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Ok(mut conn) = state.pool.get().await else {
        return with_storage_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let Ok(tx) = conn.transaction().await else {
        return with_storage_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    if let Err(resp) = apply_storage_tx_rls(&tx, &cred).await {
        return resp;
    }

    match method {
        Method::DELETE => {
            let _ = tx
                .execute("DELETE FROM storage.buckets WHERE id = $1", &[&id])
                .await;
            let _ = tx.commit().await;
            with_storage_cors(Json(json!({ "message": "Successfully deleted" })).into_response())
        }
        Method::PUT => {
            let Ok(input) = serde_json::from_slice::<CreateOrUpdateBucketBody>(&body) else {
                return storage_err(StatusCode::BAD_REQUEST, "InvalidInput", "Invalid JSON");
            };
            let affected = tx
                .execute(
                    "UPDATE storage.buckets
                     SET public = $2,
                         file_size_limit = COALESCE($3, file_size_limit),
                         allowed_mime_types = COALESCE($4, allowed_mime_types),
                         updated_at = now()
                     WHERE id = $1",
                    &[
                        &id,
                        &input.public,
                        &input.file_size_limit,
                        &input.allowed_mime_types,
                    ],
                )
                .await
                .unwrap_or(0);
            if affected == 0 {
                return storage_err(StatusCode::NOT_FOUND, "BucketNotFound", "Bucket not found");
            }
            let _ = tx.commit().await;
            with_storage_cors(Json(json!({ "message": "Successfully updated" })).into_response())
        }
        _ => {
            let Ok(Some(r)) = tx
                .query_opt(
                    "SELECT id, name, public, file_size_limit, allowed_mime_types, created_at::text, updated_at::text
                     FROM storage.buckets WHERE id = $1",
                    &[&id],
                )
                .await
            else {
                return storage_err(StatusCode::NOT_FOUND, "BucketNotFound", "Bucket not found");
            };
            let _ = tx.commit().await;
            with_storage_cors(
                Json(json!({
                    "id": r.get::<_, String>(0),
                    "name": r.get::<_, String>(1),
                    "public": r.get::<_, bool>(2),
                    "file_size_limit": r.get::<_, Option<i64>>(3),
                    "allowed_mime_types": r.get::<_, Option<Vec<String>>>(4),
                    "created_at": r.get::<_, String>(5),
                    "updated_at": r.get::<_, String>(6),
                }))
                .into_response(),
            )
        }
    }
}

async fn empty_bucket(
    State(state): State<Arc<LocalStorageState>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = validate_bucket_and_object(&id, None) {
        return resp;
    }
    let cred = match verify_storage_principal(&headers, None, &state.secrets) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if !cred.is_service_role {
        return storage_err(
            StatusCode::FORBIDDEN,
            "Unauthorized",
            "Emptying a bucket requires service_role privileges",
        );
    }
    let Ok(mut conn) = state.pool.get().await else {
        return with_storage_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let Ok(tx) = conn.transaction().await else {
        return with_storage_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    if let Err(resp) = apply_storage_tx_rls(&tx, &cred).await {
        return resp;
    }
    let rows = match tx
        .query(
            "DELETE FROM storage.objects WHERE bucket_id = $1 RETURNING name",
            &[&id],
        )
        .await
    {
        Ok(r) => r,
        Err(e) => return storage_err(StatusCode::FORBIDDEN, "Unauthorized", e.to_string()),
    };
    if let Err(e) = tx.commit().await {
        return storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "DatabaseError",
            e.to_string(),
        );
    }
    if let Ok(root) = open_confined_root(&state.storage_root) {
        for r in rows {
            let name: String = r.get(0);
            if let Ok(Some(clean)) = validate_bucket_and_object(&id, Some(&name)) {
                let _ = root.remove_file(PathBuf::from(&id).join(clean));
            }
        }
        let _ = root.create_dir_all(&id);
    }
    with_storage_cors(Json(json!({ "message": "Successfully emptied" })).into_response())
}

async fn list_objects(
    State(state): State<Arc<LocalStorageState>>,
    Path(bucket): Path<String>,
    headers: HeaderMap,
    Json(body): Json<ListObjectsBody>,
) -> Response {
    let cred = match verify_storage_principal(&headers, None, &state.secrets) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Ok(mut conn) = state.pool.get().await else {
        return with_storage_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let Ok(tx) = conn.transaction().await else {
        return with_storage_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    if let Err(resp) = apply_storage_tx_rls(&tx, &cred).await {
        return resp;
    }
    let clean_prefix = body.prefix.trim_start_matches('/').to_owned();
    let search_term = body.search.unwrap_or_default();
    let pattern = format!("{clean_prefix}{search_term}%");
    let rows = tx
        .query(
            "SELECT id::text, name, metadata, created_at::text, updated_at::text
             FROM storage.objects
             WHERE bucket_id = $1 AND name LIKE $2
             ORDER BY name ASC
             LIMIT $3 OFFSET $4",
            &[
                &bucket,
                &pattern,
                &body.limit.clamp(1, 1000),
                &body.offset.max(0),
            ],
        )
        .await
        .unwrap_or_default();
    let _ = tx.commit().await;
    let items: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            let full_name: String = r.get(1);
            let display_name = if !clean_prefix.is_empty() {
                full_name
                    .strip_prefix(&format!("{}/", clean_prefix.trim_end_matches('/')))
                    .unwrap_or(&full_name)
                    .to_owned()
            } else {
                full_name
            };
            json!({
                "id": r.get::<_, String>(0),
                "name": display_name,
                "metadata": r.get::<_, Value>(2),
                "created_at": r.get::<_, String>(3),
                "updated_at": r.get::<_, String>(4),
            })
        })
        .collect();
    with_storage_cors(Json(items).into_response())
}

fn write_confined_object_bytes(
    storage_root: &StdPath,
    bucket: &str,
    clean_key: &str,
    bytes: &[u8],
) -> Result<(), Response> {
    use std::io::Write as _;
    let _ = fs::create_dir_all(storage_root);
    let root = open_confined_root(storage_root).map_err(|e| {
        storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "StorageIoError",
            e.to_string(),
        )
    })?;
    let rel = PathBuf::from(bucket).join(clean_key);
    if let Some(parent) = rel.parent() {
        root.create_dir_all(parent).map_err(|e| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "StorageIoError",
                e.to_string(),
            )
        })?;
    }
    let tmp_name = format!(".tmp-{}", Uuid::new_v4());
    let tmp_rel = match rel.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.join(&tmp_name),
        _ => PathBuf::from(&tmp_name),
    };
    let write_res = (|| -> Result<(), String> {
        let mut dst_f = root.create(&tmp_rel).map_err(|e| e.to_string())?;
        dst_f.write_all(bytes).map_err(|e| e.to_string())?;
        dst_f.sync_data().map_err(|e| e.to_string())?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = root.remove_file(&tmp_rel);
        return Err(storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "StorageIoError",
            err,
        ));
    }
    if let Err(err) = root.rename(&tmp_rel, &root, &rel) {
        let _ = root.remove_file(&tmp_rel);
        return Err(storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "StorageIoError",
            err.to_string(),
        ));
    }
    Ok(())
}

async fn move_or_copy_object(
    state: Arc<LocalStorageState>,
    headers: HeaderMap,
    is_move: bool,
    input: MoveCopyInput,
) -> Response {
    let cred = match verify_storage_principal(&headers, None, &state.secrets) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let src_key = match validate_bucket_and_object(&input.bucket_id, Some(&input.source_key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid source key"),
    };
    let dst_bucket = input
        .destination_bucket
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&input.bucket_id);
    let dst_key = match validate_bucket_and_object(dst_bucket, Some(&input.destination_key)) {
        Ok(Some(k)) => k,
        _ => {
            return storage_err(
                StatusCode::BAD_REQUEST,
                "InvalidKey",
                "Invalid destination key",
            )
        }
    };
    let Ok(root) = open_confined_root(&state.storage_root) else {
        return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
    };
    let src_rel = PathBuf::from(&input.bucket_id).join(&src_key);
    let Ok(bytes) = root.read(&src_rel) else {
        return storage_err(StatusCode::NOT_FOUND, "NotFound", "Source object not found");
    };
    let Ok(mut conn) = state.pool.get().await else {
        return with_storage_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let Ok(tx) = conn.transaction().await else {
        return with_storage_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    if let Err(resp) = apply_storage_tx_rls(&tx, &cred).await {
        return resp;
    }
    let Some(src_row) = tx
        .query_opt(
            "SELECT owner, metadata FROM storage.objects WHERE bucket_id = $1 AND name = $2",
            &[&input.bucket_id, &src_key],
        )
        .await
        .ok()
        .flatten()
    else {
        return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
    };
    let owner: Option<Uuid> = src_row.get(0);
    let meta: Value = src_row.get(1);
    if let Err(e) = tx
        .execute(
            "INSERT INTO storage.objects (bucket_id, name, owner, metadata)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (bucket_id, name) DO UPDATE
               SET metadata = EXCLUDED.metadata, updated_at = now()",
            &[&dst_bucket, &dst_key, &owner, &meta],
        )
        .await
    {
        return storage_err(StatusCode::FORBIDDEN, "Unauthorized", e.to_string());
    }
    if is_move {
        let _ = tx
            .execute(
                "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                &[&input.bucket_id, &src_key],
            )
            .await;
    }
    if let Err(resp) =
        write_confined_object_bytes(&state.storage_root, dst_bucket, &dst_key, &bytes)
    {
        return resp;
    }
    if is_move {
        let _ = root.remove_file(&src_rel);
    }
    let _ = tx.commit().await;
    let msg = if is_move {
        "Successfully moved"
    } else {
        "Successfully copied"
    };
    with_storage_cors(
        Json(json!({ "message": msg, "Key": format!("{dst_bucket}/{dst_key}") })).into_response(),
    )
}

async fn move_object_handler(
    State(state): State<Arc<LocalStorageState>>,
    headers: HeaderMap,
    Json(input): Json<MoveCopyInput>,
) -> Response {
    move_or_copy_object(state, headers, true, input).await
}

async fn copy_object_handler(
    State(state): State<Arc<LocalStorageState>>,
    headers: HeaderMap,
    Json(input): Json<MoveCopyInput>,
) -> Response {
    move_or_copy_object(state, headers, false, input).await
}

async fn batch_delete_objects(
    State(state): State<Arc<LocalStorageState>>,
    Path(bucket): Path<String>,
    headers: HeaderMap,
    Json(input): Json<BatchDeleteInput>,
) -> Response {
    let cred = match verify_storage_principal(&headers, None, &state.secrets) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let Ok(mut conn) = state.pool.get().await else {
        return with_storage_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let Ok(tx) = conn.transaction().await else {
        return with_storage_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    if let Err(resp) = apply_storage_tx_rls(&tx, &cred).await {
        return resp;
    }
    let root = open_confined_root(&state.storage_root).ok();
    let mut deleted = Vec::new();
    for raw in &input.prefixes {
        let Ok(Some(clean)) = validate_bucket_and_object(&bucket, Some(raw)) else {
            continue;
        };
        if let Ok(Some(r)) = tx
            .query_opt(
                "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2
                 RETURNING id::text, name, metadata",
                &[&bucket, &clean],
            )
            .await
        {
            if let Some(ref rt) = root {
                let _ = rt.remove_file(PathBuf::from(&bucket).join(&clean));
            }
            deleted.push(json!({
                "id": r.get::<_, String>(0),
                "bucket_id": bucket,
                "name": r.get::<_, String>(1),
                "metadata": r.get::<_, Value>(2),
            }));
        }
    }
    let _ = tx.commit().await;
    with_storage_cors(Json(deleted).into_response())
}

async fn object_info_handler(
    state: Arc<LocalStorageState>,
    bucket: String,
    key: String,
    headers: HeaderMap,
    public_only: bool,
) -> Response {
    let has_supplied_cred = extract_raw_token_from_headers_or_query(&headers, None).is_some();
    let cred = if public_only && !has_supplied_cred {
        match anonymous_standalone_credential(&state.secrets) {
            Ok(c) => c,
            Err(msg) => return storage_err(StatusCode::INTERNAL_SERVER_ERROR, "AuthError", msg),
        }
    } else {
        match verify_storage_principal(&headers, None, &state.secrets) {
            Ok(v) => v,
            Err(resp) => return resp,
        }
    };
    let Ok(Some(clean_key)) = validate_bucket_and_object(&bucket, Some(&key)) else {
        return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid object key");
    };
    let Ok(mut conn) = state.pool.get().await else {
        return with_storage_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
    };
    let Ok(tx) = conn.transaction().await else {
        return with_storage_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
    };
    if !public_only {
        if let Err(resp) = apply_storage_tx_rls(&tx, &cred).await {
            return resp;
        }
    }
    let Ok(Some(r)) = tx
        .query_opt(
            "SELECT b.public, o.id::text, o.name, o.metadata, o.created_at::text, o.updated_at::text
             FROM storage.buckets b
             JOIN storage.objects o ON o.bucket_id = b.id AND o.name = $2
             WHERE b.id = $1 LIMIT 1",
            &[&bucket, &clean_key],
        )
        .await
    else {
        return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
    };
    if public_only && !r.get::<_, bool>(0) {
        return storage_err(
            StatusCode::BAD_REQUEST,
            "BucketNotPublic",
            "Bucket is private",
        );
    }
    let _ = tx.commit().await;
    with_storage_cors(
        Json(json!({
            "id": r.get::<_, String>(1),
            "bucket_id": bucket,
            "name": r.get::<_, String>(2),
            "metadata": r.get::<_, Value>(3),
            "created_at": r.get::<_, String>(4),
            "updated_at": r.get::<_, String>(5),
        }))
        .into_response(),
    )
}

async fn public_object_info(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    object_info_handler(state, bucket, key, headers, true).await
}

async fn auth_object_info(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    object_info_handler(state, bucket, key, headers, false).await
}

async fn public_object_get(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    let method = req.method().clone();
    if method == Method::OPTIONS {
        return storage_options().await;
    }
    let query = req.uri().query().map(ToOwned::to_owned);
    let has_supplied_cred =
        extract_raw_token_from_headers_or_query(req.headers(), query.as_deref()).is_some();
    let cred = if !has_supplied_cred {
        anonymous_standalone_credential(&state.secrets).expect("anon fallback")
    } else {
        match verify_storage_principal(req.headers(), query.as_deref(), &state.secrets) {
            Ok(c) => c,
            Err(resp) => return resp,
        }
    };
    serve_object_download(
        &state,
        &method,
        req.headers(),
        &cred,
        &bucket,
        &key,
        query.as_deref(),
        true,
        true,
        None,
    )
    .await
}

async fn authenticated_object_get(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    let method = req.method().clone();
    if method == Method::OPTIONS {
        return storage_options().await;
    }
    let query = req.uri().query().map(ToOwned::to_owned);
    let cred = match verify_storage_principal(req.headers(), query.as_deref(), &state.secrets) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    serve_object_download(
        &state,
        &method,
        req.headers(),
        &cred,
        &bucket,
        &key,
        query.as_deref(),
        false,
        false,
        None,
    )
    .await
}

fn resolve_media_render_spec(
    key: &str,
    query: Option<&str>,
    force_pdf: bool,
) -> Option<ImageTransformSpec> {
    if let Some(spec) = ImageTransformSpec::from_query(query) {
        return Some(spec);
    }
    let has_pdf_params = query.is_some_and(|q| q.contains("page=") || q.contains("dpi="));
    if force_pdf || has_pdf_params || key.to_ascii_lowercase().ends_with(".pdf") {
        return Some(ImageTransformSpec {
            width: None,
            height: None,
            resize: supacloud_dataplane_core::storage_helpers::ImageResizeMode::Contain,
            quality: Some(85),
            format: Some("png".to_owned()),
        });
    }
    None
}

async fn render_public_image(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    let method = req.method().clone();
    let query = req.uri().query().map(ToOwned::to_owned);
    let spec = resolve_media_render_spec(&key, query.as_deref(), false);
    let cred = anonymous_standalone_credential(&state.secrets).expect("anon fallback");
    serve_object_download(
        &state,
        &method,
        req.headers(),
        &cred,
        &bucket,
        &key,
        query.as_deref(),
        true,
        true,
        spec,
    )
    .await
}

async fn render_authenticated_image(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    let method = req.method().clone();
    let query = req.uri().query().map(ToOwned::to_owned);
    let cred = match verify_storage_principal(req.headers(), query.as_deref(), &state.secrets) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let spec = resolve_media_render_spec(&key, query.as_deref(), false);
    serve_object_download(
        &state,
        &method,
        req.headers(),
        &cred,
        &bucket,
        &key,
        query.as_deref(),
        false,
        false,
        spec,
    )
    .await
}

async fn render_public_pdf(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    let method = req.method().clone();
    let query = req.uri().query().map(ToOwned::to_owned);
    let spec = resolve_media_render_spec(&key, query.as_deref(), true);
    let cred = anonymous_standalone_credential(&state.secrets).expect("anon fallback");
    serve_object_download(
        &state,
        &method,
        req.headers(),
        &cred,
        &bucket,
        &key,
        query.as_deref(),
        true,
        true,
        spec,
    )
    .await
}

async fn render_authenticated_pdf(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    let method = req.method().clone();
    let query = req.uri().query().map(ToOwned::to_owned);
    let cred = match verify_storage_principal(req.headers(), query.as_deref(), &state.secrets) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let spec = resolve_media_render_spec(&key, query.as_deref(), true);
    serve_object_download(
        &state,
        &method,
        req.headers(),
        &cred,
        &bucket,
        &key,
        query.as_deref(),
        false,
        false,
        spec,
    )
    .await
}

async fn handle_object_rw(
    State(state): State<Arc<LocalStorageState>>,
    Path((bucket, key)): Path<(String, String)>,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    if parts.method == Method::OPTIONS {
        return storage_options().await;
    }
    let query = parts.uri.query();
    let cred = match verify_storage_principal(&parts.headers, query, &state.secrets) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let clean_key = match validate_bucket_and_object(&bucket, Some(&key)) {
        Ok(Some(k)) => k,
        Ok(None) => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Missing key"),
        Err(resp) => return resp,
    };

    match parts.method {
        Method::POST | Method::PUT => {
            let upsert = parts.method == Method::PUT
                || parts
                    .headers
                    .get("x-upsert")
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.eq_ignore_ascii_case("true"));
            match stream_body_to_storage(
                &state,
                &cred,
                &parts.headers,
                &bucket,
                &clean_key,
                body,
                upsert,
            )
            .await
            {
                Ok(val) => with_storage_cors(Json(val).into_response()),
                Err(resp) => resp,
            }
        }
        Method::GET | Method::HEAD => {
            serve_object_download(
                &state,
                &parts.method,
                &parts.headers,
                &cred,
                &bucket,
                &clean_key,
                query,
                false,
                false,
                None,
            )
            .await
        }
        Method::DELETE => {
            let Ok(mut conn) = state.pool.get().await else {
                return with_storage_cors(StatusCode::SERVICE_UNAVAILABLE.into_response());
            };
            let Ok(tx) = conn.transaction().await else {
                return with_storage_cors(StatusCode::INTERNAL_SERVER_ERROR.into_response());
            };
            if let Err(resp) = apply_storage_tx_rls(&tx, &cred).await {
                return resp;
            }
            let deleted = tx
                .execute(
                    "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                    &[&bucket, &clean_key],
                )
                .await
                .unwrap_or(0);
            let _ = tx.commit().await;
            if deleted > 0 {
                if let Ok(root) = open_confined_root(&state.storage_root) {
                    let _ = root.remove_file(PathBuf::from(&bucket).join(&clean_key));
                }
                with_storage_cors(
                    Json(json!({ "message": "Successfully deleted" })).into_response(),
                )
            } else {
                storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found")
            }
        }
        _ => with_storage_cors(StatusCode::METHOD_NOT_ALLOWED.into_response()),
    }
}

pub fn build_local_storage_router(state: Arc<LocalStorageState>) -> Router {
    let base = Router::new()
        .route("/storage/v1/status", get(storage_status))
        .route("/storage/v1/constraints", get(storage_constraints))
        .route(
            "/storage/v1/bucket",
            get(list_or_create_bucket)
                .post(list_or_create_bucket)
                .options(storage_options),
        )
        .route("/storage/v1/bucket/{id}/empty", post(empty_bucket))
        .route("/storage/v1/bucket/{id}", any(mutate_or_get_bucket))
        .route("/storage/v1/object/list/{bucket}", post(list_objects))
        .route("/storage/v1/object/list-v2/{bucket}", post(list_objects))
        .route("/storage/v1/object/move", post(move_object_handler))
        .route("/storage/v1/object/copy", post(copy_object_handler))
        .route(
            "/storage/v1/object/info/public/{bucket}/{*key}",
            get(public_object_info),
        )
        .route(
            "/storage/v1/object/info/{bucket}/{*key}",
            get(auth_object_info),
        )
        .route(
            "/storage/v1/object/public/{bucket}/{*key}",
            get(public_object_get)
                .head(public_object_get)
                .options(storage_options),
        )
        .route(
            "/storage/v1/object/authenticated/{bucket}/{*key}",
            get(authenticated_object_get)
                .head(authenticated_object_get)
                .options(storage_options),
        )
        .route(
            "/storage/v1/render/image/public/{bucket}/{*key}",
            get(render_public_image).head(render_public_image),
        )
        .route(
            "/storage/v1/render/image/authenticated/{bucket}/{*key}",
            get(render_authenticated_image).head(render_authenticated_image),
        )
        .route(
            "/storage/v1/render/pdf/public/{bucket}/{*key}",
            get(render_public_pdf).head(render_public_pdf),
        )
        .route(
            "/storage/v1/render/pdf/authenticated/{bucket}/{*key}",
            get(render_authenticated_pdf).head(render_authenticated_pdf),
        )
        .route("/storage/v1/object/{bucket}", delete(batch_delete_objects))
        .route(
            "/storage/v1/object/{bucket}/{*key}",
            any(handle_object_rw).layer(DefaultBodyLimit::max(1024 * 1024 * 1024)),
        );

    attach_tus_and_signed_routes(base)
        .layer(storage_cors_layer())
        .with_state(state)
}
