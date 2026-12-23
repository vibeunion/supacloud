//! Native Multi-Tenant Supabase Storage REST, RLS, Filesystem/S3 & Media Render Engine.
//!
//! Eliminates the `:9112 <-> :9090` proxy loop after `packages/management-api` retirement by
//! executing `/storage/v1/*` directly inside `supacloud-data-gateway` when no external
//! `STORAGE_UPSTREAM_URL` is configured:
//! - Enforces tenant PostgreSQL `storage.buckets` & `storage.objects` RLS policies
//!   (`set_config('role', ...)`, `set_config('request.jwt.claims', ...)`, `file_size_limit`,
//!   `allowed_mime_types`, and quarantine checks).
//! - Streams physical objects to capability-confined `cap-std` directories (`local`/`juicefs`)
//!   or S3-compatible object storage (`object_store::aws::AmazonS3`).
//! - Delegates `/storage/v1/render/{image,pdf,video}/*` transforms to `supacloud-image` (`:9010`).

use crate::server::DataGatewayState;
use crate::storage_plane::{open_confined_object_file, parse_byte_range};
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use dashmap::DashMap;
use futures_util::StreamExt;
use object_store::aws::AmazonS3Builder;
use object_store::path::Path as ObjectPath;
use object_store::{ObjectStore, PutPayload};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Component, Path as StdPath, PathBuf};
use std::sync::{Arc, OnceLock};
use supacloud_contracts::ApiPrincipalRole;
use supacloud_fs_authority::open_confined_root;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;
use uuid::Uuid;

static FALLBACK_TENANT_POOLS: OnceLock<DashMap<String, deadpool_postgres::Pool>> = OnceLock::new();

fn storage_err(status: StatusCode, error: &str, message: impl Into<String>) -> Response {
    let msg = message.into();
    (
        status,
        Json(json!({
            "statusCode": status.as_u16().to_string(),
            "error": error,
            "message": msg,
        })),
    )
        .into_response()
}

fn read_fallback_env_var(key: &str) -> Option<String> {
    if let Ok(v) = std::env::var(key) {
        let t = v.trim();
        if !t.is_empty() {
            return Some(t.to_owned());
        }
    }
    for path in [
        "/etc/supabase/data-gateway.env",
        "/etc/supabase/management-api.env",
        "/etc/supabase/supacloud-credentials.env",
    ] {
        if let Ok(content) = std::fs::read_to_string(path) {
            for line in content.lines() {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                if let Some((k, v)) = line.split_once('=') {
                    if k.trim() == key {
                        let clean = v.trim().trim_matches('"').trim_matches('\'');
                        if !clean.is_empty() {
                            return Some(clean.to_owned());
                        }
                    }
                }
            }
        }
    }
    None
}

fn image_transform_base_url() -> String {
    read_fallback_env_var("IMAGE_TRANSFORM_URL")
        .unwrap_or_else(|| "http://127.0.0.1:9010".to_owned())
        .trim_end_matches('/')
        .to_owned()
}

pub fn validate_bucket_and_key(
    bucket: &str,
    raw_key: Option<&str>,
) -> Result<Option<String>, Response> {
    if bucket.is_empty()
        || bucket.len() > 100
        || bucket.starts_with('.')
        || !bucket
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(storage_err(
            StatusCode::BAD_REQUEST,
            "InvalidInput",
            "Invalid bucket identifier",
        ));
    }
    let Some(key) = raw_key else {
        return Ok(None);
    };
    let trimmed = key.trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.len() > 1024
        || trimmed.contains('\\')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(storage_err(
            StatusCode::BAD_REQUEST,
            "InvalidKey",
            "Invalid object path",
        ));
    }
    let mut parts = Vec::new();
    for comp in StdPath::new(trimmed).components() {
        match comp {
            Component::Normal(seg) if !seg.is_empty() => {
                if let Some(s) = seg.to_str() {
                    if s == "." || s == ".." {
                        return Err(storage_err(
                            StatusCode::BAD_REQUEST,
                            "InvalidKey",
                            "Path traversal is not allowed",
                        ));
                    }
                    parts.push(s);
                } else {
                    return Err(storage_err(
                        StatusCode::BAD_REQUEST,
                        "InvalidKey",
                        "Invalid UTF-8 in object key",
                    ));
                }
            }
            _ => {
                return Err(storage_err(
                    StatusCode::BAD_REQUEST,
                    "InvalidKey",
                    "Path traversal is not allowed",
                ))
            }
        }
    }
    if parts.is_empty() {
        return Err(storage_err(
            StatusCode::BAD_REQUEST,
            "InvalidKey",
            "Empty object key",
        ));
    }
    Ok(Some(parts.join("/")))
}

#[derive(Debug, Clone)]
pub struct CallerClaims {
    pub role_str: String,
    pub sub: Option<String>,
    pub claims_json: String,
    pub is_service_role: bool,
}

pub fn extract_caller_claims(role: ApiPrincipalRole, headers: &HeaderMap) -> CallerClaims {
    let role_str = role.as_claim_str().to_owned();
    let is_service_role = role == ApiPrincipalRole::ServiceRole;
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .map(str::trim)
        .or_else(|| {
            headers
                .get("apikey")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
        });

    if let Some(tok) = bearer {
        let mut segs = tok.split('.');
        if let (Some(_), Some(payload_b64), Some(_)) = (segs.next(), segs.next(), segs.next()) {
            if segs.next().is_none() {
                if let Ok(bytes) = URL_SAFE_NO_PAD.decode(payload_b64.trim_end_matches('=')) {
                    if let Ok(mut val) = serde_json::from_slice::<Value>(&bytes) {
                        let sub = val
                            .get("sub")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(ToOwned::to_owned);
                        if let Some(obj) = val.as_object_mut() {
                            obj.entry("role".to_owned())
                                .or_insert_with(|| Value::String(role_str.clone()));
                        }
                        return CallerClaims {
                            role_str,
                            sub,
                            claims_json: val.to_string(),
                            is_service_role,
                        };
                    }
                }
            }
        }
    }

    CallerClaims {
        claims_json: json!({ "role": role_str }).to_string(),
        role_str,
        sub: None,
        is_service_role,
    }
}

async fn resolve_tenant_pool(
    state: &DataGatewayState,
    project_ref: &str,
) -> Option<deadpool_postgres::Pool> {
    if let Some(pool) = state.pgredis.checkout_raw_tenant_pool(project_ref).await {
        return Some(pool);
    }
    let tenants_dir = state.auth_admin.tenants_dir();
    let cache_key = format!("{}:{project_ref}", tenants_dir.display());
    let map = FALLBACK_TENANT_POOLS.get_or_init(DashMap::new);
    if let Some(existing) = map.get(&cache_key) {
        return Some(existing.clone());
    }
    let env_map =
        supacloud_fs_authority::tenant_env::read_tenant_env(tenants_dir, project_ref).ok()?;
    let dsn = env_map
        .get("DATABASE_URL")
        .or_else(|| env_map.get("DB_URL"))
        .or_else(|| env_map.get("POSTRUST_DB_URI"))
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())?;
    let pool = supacloud_runtime_core::pg_pool::build_pg_pool(&dsn, 4).ok()?;
    map.insert(cache_key, pool.clone());
    Some(pool)
}

async fn apply_tx_rls(
    tx: &deadpool_postgres::Transaction<'_>,
    claims: &CallerClaims,
) -> Result<(), Response> {
    if claims.is_service_role {
        return Ok(());
    }
    let sub = claims.sub.as_deref().unwrap_or("");
    tx.query(
        "SELECT set_config('role', $1, true),
                set_config('request.jwt.claims', $2, true),
                set_config('request.jwt.claim.role', $1, true),
                set_config('request.jwt.claim.sub', $3, true)",
        &[&claims.role_str, &claims.claims_json, &sub],
    )
    .await
    .map(|_| ())
    .map_err(|e| storage_err(StatusCode::FORBIDDEN, "Unauthorized", e.to_string()))
}

fn mime_allowed(declared: &str, allowed_list: &[String]) -> bool {
    if allowed_list.is_empty() {
        return true;
    }
    let base = declared
        .split(';')
        .next()
        .unwrap_or(declared)
        .trim()
        .to_ascii_lowercase();
    allowed_list.iter().any(|pat| {
        let p = pat.trim().to_ascii_lowercase();
        if p == "*/*" || p == "*" {
            true
        } else if let Some(prefix) = p.strip_suffix("/*") {
            base.starts_with(&format!("{prefix}/"))
        } else {
            base == p
        }
    })
}

fn build_s3_store(
    state: &DataGatewayState,
    project_ref: &str,
) -> Result<Arc<dyn ObjectStore>, Response> {
    let external = state.storage_cfg.storage_type == "external";
    let access_key = (if external {
        read_fallback_env_var("EXTERNAL_S3_ACCESS_KEY")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_ACCESS_KEY"))
    .unwrap_or_else(|| "minioadmin".to_owned());

    let secret_key = (if external {
        read_fallback_env_var("EXTERNAL_S3_SECRET_KEY")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_SECRET_KEY"))
    .unwrap_or_else(|| "minioadmin".to_owned());

    let region = (if external {
        read_fallback_env_var("EXTERNAL_S3_REGION")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_REGION"))
    .unwrap_or_else(|| "us-east-1".to_owned());

    let s3_bucket = (if external {
        read_fallback_env_var("EXTERNAL_S3_BUCKET")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_BUCKET"))
    .unwrap_or_else(|| format!("supacloud-{}", project_ref.replace('_', "-")));

    let endpoint = (if external {
        read_fallback_env_var("EXTERNAL_S3_ENDPOINT")
    } else {
        None
    })
    .unwrap_or_else(|| state.storage_cfg.s3_endpoint.clone());

    AmazonS3Builder::new()
        .with_endpoint(endpoint)
        .with_bucket_name(s3_bucket)
        .with_region(region)
        .with_access_key_id(access_key)
        .with_secret_access_key(secret_key)
        .with_allow_http(true)
        .with_virtual_hosted_style_request(false)
        .build()
        .map(|s| Arc::new(s) as Arc<dyn ObjectStore>)
        .map_err(|e| {
            storage_err(
                StatusCode::BAD_GATEWAY,
                "S3ConfigError",
                format!("Failed to initialize S3 client: {e}"),
            )
        })
}

fn tenant_fs_rel_path(project_ref: &str, bucket: &str, clean_key: Option<&str>) -> PathBuf {
    let mut p = PathBuf::from(format!("supacloud-{}", project_ref.replace('_', "-"))).join(bucket);
    if let Some(k) = clean_key {
        p.push(k);
    }
    p
}

async fn write_physical_from_path(
    state: &DataGatewayState,
    project_ref: &str,
    bucket: &str,
    clean_key: &str,
    src_path: &StdPath,
) -> Result<u64, Response> {
    let meta = tokio::fs::metadata(src_path).await.map_err(|e| {
        storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SpoolReadError",
            format!("Failed to stat staged upload: {e}"),
        )
    })?;
    let size = meta.len();

    if state.storage_cfg.is_filesystem_backend() {
        let mount = state.storage_cfg.mount_point.clone();
        let rel = tenant_fs_rel_path(project_ref, bucket, Some(clean_key));
        let src = src_path.to_path_buf();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            std::fs::create_dir_all(&mount).map_err(|e| e.to_string())?;
            let root = open_confined_root(&mount).map_err(|e| e.to_string())?;
            if let Some(parent) = rel.parent() {
                root.create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut src_file = std::fs::File::open(&src).map_err(|e| e.to_string())?;
            let mut dst_file = root.create(&rel).map_err(|e| e.to_string())?;
            std::io::copy(&mut src_file, &mut dst_file).map_err(|e| e.to_string())?;
            Ok(())
        })
        .await
        .map_err(|_| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "InternalError",
                "Storage write task panicked",
            )
        })?
        .map_err(|e| storage_err(StatusCode::INTERNAL_SERVER_ERROR, "StorageWriteError", e))?;
        Ok(size)
    } else {
        let store = build_s3_store(state, project_ref)?;
        let obj_path = ObjectPath::parse(format!("{bucket}/{clean_key}"))
            .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "InvalidKey", e.to_string()))?;
        let data = tokio::fs::read(src_path).await.map_err(|e| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolReadError",
                e.to_string(),
            )
        })?;
        store
            .put(&obj_path, PutPayload::from_bytes(Bytes::from(data)))
            .await
            .map_err(|e| {
                storage_err(
                    StatusCode::BAD_GATEWAY,
                    "S3UploadError",
                    format!("Object storage write failed: {e}"),
                )
            })?;
        Ok(size)
    }
}

async fn read_physical_bytes(
    state: &DataGatewayState,
    project_ref: &str,
    bucket: &str,
    clean_key: &str,
) -> Result<Bytes, Response> {
    if state.storage_cfg.is_filesystem_backend() {
        let (mut std_file, len, _) = open_confined_object_file(
            &state.storage_cfg.mount_point,
            project_ref,
            bucket,
            clean_key,
        )
        .ok_or_else(|| storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found"))?;
        let buf = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
            use std::io::Read;
            let mut v = Vec::with_capacity(len as usize);
            std_file.read_to_end(&mut v).map_err(|e| e.to_string())?;
            Ok(v)
        })
        .await
        .map_err(|_| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "ReadError",
                "Read panicked",
            )
        })?
        .map_err(|e| storage_err(StatusCode::INTERNAL_SERVER_ERROR, "ReadError", e))?;
        Ok(Bytes::from(buf))
    } else {
        let store = build_s3_store(state, project_ref)?;
        let obj_path = ObjectPath::parse(format!("{bucket}/{clean_key}"))
            .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "InvalidKey", e.to_string()))?;
        let res = store
            .get(&obj_path)
            .await
            .map_err(|_| storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found"))?;
        res.bytes().await.map_err(|e| {
            storage_err(
                StatusCode::BAD_GATEWAY,
                "S3ReadError",
                format!("Failed to read S3 object: {e}"),
            )
        })
    }
}

async fn delete_physical_object(
    state: &DataGatewayState,
    project_ref: &str,
    bucket: &str,
    clean_key: &str,
) {
    if state.storage_cfg.is_filesystem_backend() {
        if let Ok(root) = open_confined_root(&state.storage_cfg.mount_point) {
            let rel = tenant_fs_rel_path(project_ref, bucket, Some(clean_key));
            let _ = root.remove_file(&rel);
        }
    } else if let Ok(store) = build_s3_store(state, project_ref) {
        if let Ok(obj_path) = ObjectPath::parse(format!("{bucket}/{clean_key}")) {
            let _ = store.delete(&obj_path).await;
        }
    }
}

async fn copy_physical_object(
    state: &DataGatewayState,
    project_ref: &str,
    src_bucket: &str,
    src_key: &str,
    dst_bucket: &str,
    dst_key: &str,
) -> Result<(), Response> {
    if state.storage_cfg.is_filesystem_backend() {
        let mount = state.storage_cfg.mount_point.clone();
        let src_rel = tenant_fs_rel_path(project_ref, src_bucket, Some(src_key));
        let dst_rel = tenant_fs_rel_path(project_ref, dst_bucket, Some(dst_key));
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let root = open_confined_root(&mount).map_err(|e| e.to_string())?;
            if let Some(parent) = dst_rel.parent() {
                root.create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut src_f = root.open(&src_rel).map_err(|e| e.to_string())?;
            let mut dst_f = root.create(&dst_rel).map_err(|e| e.to_string())?;
            std::io::copy(&mut src_f, &mut dst_f).map_err(|e| e.to_string())?;
            Ok(())
        })
        .await
        .map_err(|_| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "CopyError",
                "Copy panicked",
            )
        })?
        .map_err(|e| storage_err(StatusCode::NOT_FOUND, "NotFound", e))
    } else {
        let store = build_s3_store(state, project_ref)?;
        let src = ObjectPath::parse(format!("{src_bucket}/{src_key}"))
            .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "InvalidKey", e.to_string()))?;
        let dst = ObjectPath::parse(format!("{dst_bucket}/{dst_key}"))
            .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "InvalidKey", e.to_string()))?;
        store
            .copy(&src, &dst)
            .await
            .map_err(|e| storage_err(StatusCode::BAD_GATEWAY, "S3CopyError", e.to_string()))
    }
}

/// Validates bucket constraints (`file_size_limit`, `allowed_mime_types`) and RLS visibility
/// before TUS upload creation or signed URL minting when the tenant DB is reachable.
#[allow(clippy::too_many_arguments)]
pub async fn authorize_object_operation(
    state: &DataGatewayState,
    project_ref: &str,
    role: ApiPrincipalRole,
    headers: &HeaderMap,
    bucket: &str,
    object_key: &str,
    is_write: bool,
    declared_len: Option<u64>,
    declared_mime: Option<&str>,
) -> Result<(), Response> {
    let clean_key = validate_bucket_and_key(bucket, Some(object_key))?.unwrap_or_default();
    let Some(pool) = resolve_tenant_pool(state, project_ref).await else {
        return Ok(());
    };
    let Ok(mut conn) = pool.get().await else {
        return Ok(());
    };
    let Ok(tx) = conn.transaction().await else {
        return Ok(());
    };
    let claims = extract_caller_claims(role, headers);

    // Bucket-level size & MIME policy check
    let bucket_row = tx
        .query_opt(
            "SELECT file_size_limit, allowed_mime_types FROM storage.buckets WHERE id = $1 LIMIT 1",
            &[&bucket],
        )
        .await
        .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "DatabaseError", e.to_string()))?;
    let Some(b_row) = bucket_row else {
        return Err(storage_err(
            StatusCode::NOT_FOUND,
            "BucketNotFound",
            "Bucket not found",
        ));
    };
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
            if !mime_allowed(mime, list) {
                return Err(storage_err(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "InvalidMimeType",
                    format!("mime type {mime} is not supported"),
                ));
            }
        }
    } else {
        apply_tx_rls(&tx, &claims).await?;
        let obj_row = tx
            .query_opt(
                "SELECT COALESCE((metadata->>'quarantined')::boolean, false)
                 FROM storage.objects
                 WHERE bucket_id = $1 AND name = $2
                 LIMIT 1",
                &[&bucket, &clean_key],
            )
            .await
            .map_err(|_| storage_err(StatusCode::FORBIDDEN, "Unauthorized", "Access denied"))?;
        let Some(o_row) = obj_row else {
            return Err(storage_err(
                StatusCode::NOT_FOUND,
                "NotFound",
                "Object not found",
            ));
        };
        if o_row.try_get::<_, bool>(0).unwrap_or(false) {
            return Err(storage_err(
                StatusCode::LOCKED,
                "Locked",
                "Object is quarantined",
            ));
        }
    }
    Ok(())
}

/// Persists a staged disk file into physical storage and upserts/inserts `storage.objects`
/// under PostgreSQL RLS.
#[allow(clippy::too_many_arguments)]
pub async fn store_uploaded_file_from_disk(
    state: &DataGatewayState,
    project_ref: &str,
    role: ApiPrincipalRole,
    headers: &HeaderMap,
    bucket: &str,
    object_key: &str,
    spool_path: &StdPath,
    content_type: &str,
    cache_control: &str,
    upsert: bool,
) -> Result<Value, Response> {
    let clean_key = validate_bucket_and_key(bucket, Some(object_key))?.unwrap_or_default();
    let file_len = tokio::fs::metadata(spool_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);

    authorize_object_operation(
        state,
        project_ref,
        role,
        headers,
        bucket,
        &clean_key,
        true,
        Some(file_len),
        Some(content_type),
    )
    .await?;

    let mut obj_id = Uuid::new_v4().to_string();
    if let Some(pool) = resolve_tenant_pool(state, project_ref).await {
        let mut conn = pool.get().await.map_err(|e| {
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
        let claims = extract_caller_claims(role, headers);
        apply_tx_rls(&tx, &claims).await?;
        let owner_uuid = claims.sub.as_deref().and_then(|s| Uuid::parse_str(s).ok());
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
        obj_id = row.get(0);
        write_physical_from_path(state, project_ref, bucket, &clean_key, spool_path).await?;
        tx.commit().await.map_err(|e| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "DatabaseError",
                e.to_string(),
            )
        })?;
    } else {
        write_physical_from_path(state, project_ref, bucket, &clean_key, spool_path).await?;
    }

    Ok(json!({
        "Id": obj_id,
        "Key": format!("{bucket}/{clean_key}"),
    }))
}

/// Streams an incoming HTTP upload body to a temporary spool file (constant O(1) RAM),
/// strips `multipart/form-data` envelope when sent by `supabase-js` `FormData`, and stores it.
#[allow(clippy::too_many_arguments)]
pub async fn store_uploaded_stream(
    state: &DataGatewayState,
    project_ref: &str,
    role: ApiPrincipalRole,
    headers: &HeaderMap,
    bucket: &str,
    object_key: &str,
    body: Body,
    max_bytes: u64,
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
        .and_then(|s| s.strip_prefix("max-age=").or(Some(s)))
        .unwrap_or("3600")
        .to_owned();

    let spool_dir = std::env::temp_dir().join("supacloud-upload-spool");
    let _ = tokio::fs::create_dir_all(&spool_dir).await;
    let spool_path = spool_dir.join(format!("{}.upload", Uuid::new_v4()));

    let mut file = tokio::fs::File::create(&spool_path).await.map_err(|e| {
        storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SpoolError",
            e.to_string(),
        )
    })?;
    let mut total = 0u64;
    let mut stream = body.into_data_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = match chunk_res {
            Ok(c) => c,
            Err(e) => {
                let _ = tokio::fs::remove_file(&spool_path).await;
                return Err(storage_err(
                    StatusCode::BAD_REQUEST,
                    "StreamReadError",
                    e.to_string(),
                ));
            }
        };
        total = total.saturating_add(chunk.len() as u64);
        if total > max_bytes {
            let _ = tokio::fs::remove_file(&spool_path).await;
            return Err(storage_err(
                StatusCode::PAYLOAD_TOO_LARGE,
                "EntityTooLarge",
                "The object exceeded the maximum allowed size",
            ));
        }
        if let Err(e) = file.write_all(&chunk).await {
            let _ = tokio::fs::remove_file(&spool_path).await;
            return Err(storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolWriteError",
                e.to_string(),
            ));
        }
    }
    let _ = file.flush().await;
    drop(file);

    let mut effective_ct = raw_ct.clone();
    // Unpack small/medium multipart/form-data uploads sent by supabase-js when uploading File/FormData
    if raw_ct
        .to_ascii_lowercase()
        .starts_with("multipart/form-data")
        && total <= 64 * 1024 * 1024
    {
        if let Some(boundary) = extract_multipart_boundary(&raw_ct) {
            if let Ok(raw_bytes) = tokio::fs::read(&spool_path).await {
                if let Some((extracted_bytes, part_ct, part_cc)) =
                    extract_first_file_from_multipart(&raw_bytes, &boundary)
                {
                    if let Some(ct) = part_ct {
                        effective_ct = ct;
                    }
                    if let Some(cc) = part_cc {
                        cache_control = cc;
                    }
                    let _ = tokio::fs::write(&spool_path, &extracted_bytes).await;
                }
            }
        }
    }

    let res = store_uploaded_file_from_disk(
        state,
        project_ref,
        role,
        headers,
        bucket,
        object_key,
        &spool_path,
        &effective_ct,
        &cache_control,
        upsert,
    )
    .await;
    let _ = tokio::fs::remove_file(&spool_path).await;
    res
}

fn extract_multipart_boundary(content_type: &str) -> Option<String> {
    for seg in content_type.split(';').skip(1) {
        let seg = seg.trim();
        if let Some(val) = seg.strip_prefix("boundary=") {
            let b = val.trim_matches('"').trim();
            if !b.is_empty() {
                return Some(b.to_owned());
            }
        }
    }
    None
}

fn extract_first_file_from_multipart(
    raw: &[u8],
    boundary: &str,
) -> Option<(Vec<u8>, Option<String>, Option<String>)> {
    let delim = format!("--{boundary}");
    let delim_bytes = delim.as_bytes();
    let mut cache_control = None;
    let mut file_payload: Option<(Vec<u8>, Option<String>)> = None;

    let mut pos = 0usize;
    while let Some(rel_idx) = find_subslice(&raw[pos..], delim_bytes) {
        let part_start = pos + rel_idx + delim_bytes.len();
        if raw.get(part_start..part_start + 2) == Some(b"--") {
            break;
        }
        let after_crlf = if raw.get(part_start..part_start + 2) == Some(b"\r\n") {
            part_start + 2
        } else if raw.get(part_start..part_start + 1) == Some(b"\n") {
            part_start + 1
        } else {
            part_start
        };
        let Some(hdr_end_rel) = find_subslice(&raw[after_crlf..], b"\r\n\r\n") else {
            break;
        };
        let hdr_str = String::from_utf8_lossy(&raw[after_crlf..after_crlf + hdr_end_rel]);
        let body_start = after_crlf + hdr_end_rel + 4;
        let next_delim_rel = find_subslice(&raw[body_start..], delim_bytes)?;
        let mut body_end = body_start + next_delim_rel;
        if body_end >= 2 && &raw[body_end - 2..body_end] == b"\r\n" {
            body_end -= 2;
        } else if body_end >= 1 && raw[body_end - 1] == b'\n' {
            body_end -= 1;
        }

        let mut is_cache_ctrl = false;
        let mut is_file = false;
        let mut part_ct = None;
        for line in hdr_str.lines() {
            let lower = line.to_ascii_lowercase();
            if lower.starts_with("content-disposition:") {
                if lower.contains("name=\"cachecontrol\"") {
                    is_cache_ctrl = true;
                } else if lower.contains("filename=")
                    || lower.contains("name=\"\"")
                    || lower.contains("name=\"file\"")
                {
                    is_file = true;
                }
            } else if let Some((_, ct_val)) = line.split_once(':') {
                if lower.starts_with("content-type:") {
                    part_ct = Some(ct_val.trim().to_owned());
                }
            }
        }
        if is_cache_ctrl {
            let v = String::from_utf8_lossy(&raw[body_start..body_end])
                .trim()
                .to_owned();
            if !v.is_empty() {
                cache_control = Some(v);
            }
        } else if is_file && file_payload.is_none() {
            file_payload = Some((raw[body_start..body_end].to_vec(), part_ct));
        }
        pos = body_start + next_delim_rel;
    }

    let (bytes, ct) = file_payload?;
    Some((bytes, ct, cache_control))
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn apply_download_disposition(out_headers: &mut HeaderMap, object_key: &str, query: Option<&str>) {
    let Some(q) = query else {
        return;
    };
    for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
        if k == "download" {
            let fallback_name = object_key.rsplit('/').next().unwrap_or("download");
            let filename = if v.trim().is_empty() {
                fallback_name
            } else {
                v.trim()
            };
            let safe_name: String = filename
                .chars()
                .filter(|c| !c.is_control() && *c != '"' && *c != '\\')
                .collect();
            if let Ok(hv) = HeaderValue::from_str(&format!("attachment; filename=\"{safe_name}\""))
            {
                out_headers.insert(axum::http::header::CONTENT_DISPOSITION, hv);
            }
            break;
        }
    }
}

fn build_thumbor_transform_path(query: Option<&str>, info_only: bool) -> Option<String> {
    if info_only {
        return Some("/meta/".to_owned());
    }
    let q = query.filter(|s| !s.is_empty())?;
    let mut width: Option<u32> = None;
    let mut height: Option<u32> = None;
    let mut resize = "cover".to_owned();
    let mut quality: Option<u32> = None;
    let mut format: Option<String> = None;
    let mut has_any = false;

    for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
        match k.as_ref() {
            "width" => {
                width = v.parse::<u32>().ok().filter(|n| *n > 0 && *n <= 10_000);
                has_any = true;
            }
            "height" => {
                height = v.parse::<u32>().ok().filter(|n| *n > 0 && *n <= 10_000);
                has_any = true;
            }
            "resize" => {
                resize = v.to_ascii_lowercase();
                has_any = true;
            }
            "quality" => {
                quality = v.parse::<u32>().ok().filter(|n| (1..=100).contains(n));
                has_any = true;
            }
            "format" => {
                let f = v.to_ascii_lowercase();
                if f != "origin" && !f.is_empty() {
                    format = Some(f);
                }
                has_any = true;
            }
            _ => {}
        }
    }
    if !has_any {
        return None;
    }

    let mut segs = Vec::new();
    let w = width.unwrap_or(0);
    let h = height.unwrap_or(0);
    if w > 0 || h > 0 {
        match resize.as_str() {
            "contain" => segs.push(format!("fit-in/{w}x{h}")),
            "fill" => {
                segs.push(format!("{w}x{h}"));
            }
            _ => segs.push(format!("{w}x{h}")),
        }
    }
    let mut filters = Vec::new();
    if resize == "fill" && (w > 0 || h > 0) {
        filters.push("stretch()".to_owned());
    }
    if let Some(q_val) = quality {
        filters.push(format!("quality({q_val})"));
    }
    if let Some(fmt) = format {
        filters.push(format!("format({fmt})"));
    }
    if !filters.is_empty() {
        segs.push(format!("filters:{}", filters.join(":")));
    }
    if segs.is_empty() {
        Some("/".to_owned())
    } else {
        Some(format!("/{}/", segs.join("/")))
    }
}

/// Serves an object download natively from filesystem/S3 with RLS/public/signed checks,
/// RFC 9110 `Range`, `ETag`, `?download=`, and optional image transformation via `:9010`.
#[allow(clippy::too_many_arguments)]
pub async fn serve_native_object_download(
    state: &DataGatewayState,
    method: &Method,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    bucket: &str,
    object_key: &str,
    query: Option<&str>,
    bypass_rls: bool,
    require_public_bucket: bool,
) -> Response {
    let clean_key = match validate_bucket_and_key(bucket, Some(object_key)) {
        Ok(Some(k)) => k,
        Ok(None) => {
            return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Missing object key")
        }
        Err(resp) => return resp,
    };

    let mut mime = "application/octet-stream".to_owned();
    let mut cache_control = if require_public_bucket {
        "public, max-age=3600".to_owned()
    } else {
        "private, no-store".to_owned()
    };
    let mut etag = None;

    if let Some(pool) = resolve_tenant_pool(state, project_ref).await {
        if let Ok(mut conn) = pool.get().await {
            if let Ok(tx) = conn.transaction().await {
                if !bypass_rls && !require_public_bucket {
                    let claims = extract_caller_claims(role, headers);
                    if let Err(resp) = apply_tx_rls(&tx, &claims).await {
                        return resp;
                    }
                }
                let row_res = tx
                    .query_opt(
                        "SELECT b.public,
                                o.id::text,
                                COALESCE(o.metadata->>'mimetype', ''),
                                COALESCE(o.metadata->>'cacheControl', ''),
                                COALESCE((o.metadata->>'quarantined')::boolean, false)
                         FROM storage.buckets b
                         JOIN storage.objects o ON o.bucket_id = b.id AND o.name = $2
                         WHERE b.id = $1
                         LIMIT 1",
                        &[&bucket, &clean_key],
                    )
                    .await;
                match row_res {
                    Ok(Some(r)) => {
                        let is_public: bool = r.try_get(0).unwrap_or(false);
                        if require_public_bucket && !is_public {
                            return storage_err(
                                StatusCode::BAD_REQUEST,
                                "BucketNotPublic",
                                "Bucket not found or not public",
                            );
                        }
                        if r.try_get::<_, bool>(4).unwrap_or(false) {
                            return storage_err(
                                StatusCode::LOCKED,
                                "Locked",
                                "Object is quarantined",
                            );
                        }
                        if let Ok(id) = r.try_get::<_, String>(1) {
                            etag = Some(format!("\"{id}\""));
                        }
                        let db_mime: String = r.try_get(2).unwrap_or_default();
                        if !db_mime.is_empty() {
                            mime = db_mime;
                        }
                        let db_cc: String = r.try_get(3).unwrap_or_default();
                        if !db_cc.is_empty() {
                            cache_control = if db_cc.bytes().all(|b| b.is_ascii_digit()) {
                                if require_public_bucket {
                                    format!("public, max-age={db_cc}")
                                } else {
                                    format!("private, max-age={db_cc}")
                                }
                            } else {
                                db_cc
                            };
                        }
                    }
                    Ok(None) => {
                        return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
                    }
                    Err(_) => {
                        return storage_err(StatusCode::FORBIDDEN, "Unauthorized", "Access denied");
                    }
                }
            }
        }
    }

    // Inline image transform query (?width=...&height=...)
    if let Some(thumbor_path) = build_thumbor_transform_path(query, false) {
        return invoke_image_gateway_transform(
            state,
            method,
            headers,
            project_ref,
            bucket,
            &clean_key,
            &mime,
            &thumbor_path,
            require_public_bucket,
        )
        .await;
    }

    if state.storage_cfg.is_filesystem_backend() {
        let Some((std_file, total_len, _)) = open_confined_object_file(
            &state.storage_cfg.mount_point,
            project_ref,
            bucket,
            &clean_key,
        ) else {
            return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
        };
        let etag_val = etag.unwrap_or_else(|| format!("\"{total_len}\""));
        if let Some(inm) = headers
            .get(axum::http::header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
        {
            if inm
                .split(',')
                .any(|c| c.trim().trim_start_matches("W/") == etag_val)
            {
                return StatusCode::NOT_MODIFIED.into_response();
            }
        }
        let mut file = tokio::fs::File::from_std(std_file);
        if let Some(range_hdr) = headers
            .get(axum::http::header::RANGE)
            .and_then(|v| v.to_str().ok())
        {
            if let Some((start, end)) = parse_byte_range(range_hdr, total_len) {
                let slice_len = end - start + 1;
                if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                let body = if *method == Method::HEAD {
                    Body::empty()
                } else {
                    Body::from_stream(ReaderStream::with_capacity(file.take(slice_len), 64 * 1024))
                };
                let mut res = Response::new(body);
                *res.status_mut() = StatusCode::PARTIAL_CONTENT;
                populate_download_headers(
                    res.headers_mut(),
                    &mime,
                    &cache_control,
                    &etag_val,
                    slice_len,
                    Some((start, end, total_len)),
                    &clean_key,
                    query,
                );
                return res;
            }
            let mut res = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
            if let Ok(hv) = HeaderValue::from_str(&format!("bytes */{total_len}")) {
                res.headers_mut()
                    .insert(axum::http::header::CONTENT_RANGE, hv);
            }
            return res;
        }
        let body = if *method == Method::HEAD {
            Body::empty()
        } else {
            Body::from_stream(ReaderStream::with_capacity(file, 64 * 1024))
        };
        let mut res = Response::new(body);
        *res.status_mut() = StatusCode::OK;
        populate_download_headers(
            res.headers_mut(),
            &mime,
            &cache_control,
            &etag_val,
            total_len,
            None,
            &clean_key,
            query,
        );
        res
    } else {
        let store = match build_s3_store(state, project_ref) {
            Ok(s) => s,
            Err(resp) => return resp,
        };
        let obj_path = match ObjectPath::parse(format!("{bucket}/{clean_key}")) {
            Ok(p) => p,
            Err(e) => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", e.to_string()),
        };
        let head_meta = match store.head(&obj_path).await {
            Ok(m) => m,
            Err(_) => return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found"),
        };
        let total_len = head_meta.size;
        let etag_val = etag
            .or(head_meta.e_tag)
            .unwrap_or_else(|| format!("\"{total_len}\""));

        if let Some(range_hdr) = headers
            .get(axum::http::header::RANGE)
            .and_then(|v| v.to_str().ok())
        {
            if let Some((start, end)) = parse_byte_range(range_hdr, total_len) {
                let slice_len = end - start + 1;
                let body = if *method == Method::HEAD {
                    Body::empty()
                } else {
                    match store.get_range(&obj_path, start..(end + 1)).await {
                        Ok(bytes) => Body::from(bytes),
                        Err(e) => {
                            return storage_err(
                                StatusCode::BAD_GATEWAY,
                                "S3ReadError",
                                e.to_string(),
                            )
                        }
                    }
                };
                let mut res = Response::new(body);
                *res.status_mut() = StatusCode::PARTIAL_CONTENT;
                populate_download_headers(
                    res.headers_mut(),
                    &mime,
                    &cache_control,
                    &etag_val,
                    slice_len,
                    Some((start, end, total_len)),
                    &clean_key,
                    query,
                );
                return res;
            }
        }

        let body = if *method == Method::HEAD {
            Body::empty()
        } else {
            match store.get(&obj_path).await {
                Ok(get_res) => Body::from_stream(
                    get_res
                        .into_stream()
                        .map(|c| c.map_err(std::io::Error::other)),
                ),
                Err(_) => {
                    return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found")
                }
            }
        };
        let mut res = Response::new(body);
        *res.status_mut() = StatusCode::OK;
        populate_download_headers(
            res.headers_mut(),
            &mime,
            &cache_control,
            &etag_val,
            total_len,
            None,
            &clean_key,
            query,
        );
        res
    }
}

#[allow(clippy::too_many_arguments)]
fn populate_download_headers(
    h: &mut HeaderMap,
    mime: &str,
    cache_control: &str,
    etag: &str,
    content_len: u64,
    range: Option<(u64, u64, u64)>,
    clean_key: &str,
    query: Option<&str>,
) {
    if let Ok(hv) = HeaderValue::from_str(mime) {
        h.insert(axum::http::header::CONTENT_TYPE, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(&content_len.to_string()) {
        h.insert(axum::http::header::CONTENT_LENGTH, hv);
    }
    h.insert(
        axum::http::header::ACCEPT_RANGES,
        HeaderValue::from_static("bytes"),
    );
    if let Ok(hv) = HeaderValue::from_str(etag) {
        h.insert(axum::http::header::ETAG, hv);
    }
    if let Ok(hv) = HeaderValue::from_str(cache_control) {
        h.insert(axum::http::header::CACHE_CONTROL, hv);
    }
    if let Some((start, end, total)) = range {
        if let Ok(hv) = HeaderValue::from_str(&format!("bytes {start}-{end}/{total}")) {
            h.insert(axum::http::header::CONTENT_RANGE, hv);
        }
    }
    apply_download_disposition(h, clean_key, query);
}

#[allow(clippy::too_many_arguments)]
async fn invoke_image_gateway_transform(
    state: &DataGatewayState,
    method: &Method,
    headers: &HeaderMap,
    project_ref: &str,
    bucket: &str,
    clean_key: &str,
    content_type: &str,
    target_endpoint_path: &str,
    is_public: bool,
) -> Response {
    let bytes = match read_physical_bytes(state, project_ref, bucket, clean_key).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let target = format!("{}{target_endpoint_path}", image_transform_base_url());
    let mut req = state
        .http
        .post(&target)
        .header(axum::http::header::CONTENT_TYPE, content_type)
        .body(bytes);
    if let Some(accept) = headers.get(axum::http::header::ACCEPT) {
        req = req.header(axum::http::header::ACCEPT, accept);
    }
    match req.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let body = if *method == Method::HEAD {
                Body::empty()
            } else {
                Body::from_stream(
                    resp.bytes_stream()
                        .map(|c| c.map_err(std::io::Error::other)),
                )
            };
            let mut out = Response::new(body);
            *out.status_mut() = status;
            for (k, v) in &resp_headers {
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    out.headers_mut().append(hn, hv);
                }
            }
            if is_public {
                out.headers_mut().insert(
                    axum::http::header::CACHE_CONTROL,
                    HeaderValue::from_static("public, max-age=3600, stale-while-revalidate=86400"),
                );
            }
            out
        }
        Err(e) => storage_err(
            StatusCode::BAD_GATEWAY,
            "TransformUnavailable",
            format!("Media transform service unavailable: {e}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct BucketMutateBody {
    pub id: Option<String>,
    pub name: Option<String>,
    #[serde(default)]
    pub public: bool,
    pub file_size_limit: Option<i64>,
    pub allowed_mime_types: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct ListObjectsInput {
    #[serde(default)]
    pub prefix: String,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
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

/// Dispatches `/storage/v1/{rest}` natively inside `supacloud-data-gateway`.
#[allow(clippy::too_many_arguments)]
pub async fn handle_native_storage_request(
    state: &Arc<DataGatewayState>,
    method: Method,
    headers: HeaderMap,
    project_ref: String,
    role: ApiPrincipalRole,
    max_object_bytes: u64,
    trimmed_rest: &str,
    query: Option<&str>,
    body: Body,
) -> Response {
    if trimmed_rest == "constraints" && method == Method::GET {
        return Json(json!({
            "maxObjectSizeBytes": max_object_bytes,
            "tusMaxChunkBytes": 64 * 1024 * 1024,
            "backend": state.storage_cfg.storage_type,
        }))
        .into_response();
    }

    // 1. Bucket management: /storage/v1/bucket & /storage/v1/bucket/{id}[/empty]
    if trimmed_rest == "bucket" || trimmed_rest.starts_with("bucket/") {
        return handle_bucket_routes(
            state,
            method,
            &headers,
            &project_ref,
            role,
            trimmed_rest,
            body,
        )
        .await;
    }

    // 2. Media render transforms: /storage/v1/render/...
    if let Some(render_rest) = trimmed_rest.strip_prefix("render/") {
        return handle_render_routes(
            state,
            &method,
            &headers,
            &project_ref,
            role,
            render_rest,
            query,
        )
        .await;
    }

    // 3. Object list: POST /storage/v1/object/list/{bucket} or /object/list-v2/{bucket}
    if method == Method::POST {
        if let Some(bucket) = trimmed_rest
            .strip_prefix("object/list/")
            .or_else(|| trimmed_rest.strip_prefix("object/list-v2/"))
        {
            return handle_list_objects(state, &headers, &project_ref, role, bucket, body).await;
        }
        if trimmed_rest == "object/move" || trimmed_rest == "object/copy" {
            let is_move = trimmed_rest == "object/move";
            return handle_move_or_copy(state, &headers, &project_ref, role, is_move, body).await;
        }
    }

    // 4. Object metadata info: GET /storage/v1/object/info/public/{bucket}/{*key} or /object/info/{bucket}/{*key}
    if method == Method::GET {
        if let Some(after) = trimmed_rest.strip_prefix("object/info/public/") {
            if let Some((bucket, key)) = after.split_once('/') {
                return handle_object_info(state, &headers, &project_ref, role, bucket, key, true)
                    .await;
            }
        }
        if let Some(after) = trimmed_rest.strip_prefix("object/info/") {
            if let Some((bucket, key)) = after.split_once('/') {
                return handle_object_info(state, &headers, &project_ref, role, bucket, key, false)
                    .await;
            }
        }
    }

    // 5. Public & Authenticated downloads
    if matches!(method, Method::GET | Method::HEAD) {
        if let Some(after) = trimmed_rest.strip_prefix("object/public/") {
            if let Some((bucket, key)) = after.split_once('/') {
                return serve_native_object_download(
                    state,
                    &method,
                    &headers,
                    &project_ref,
                    role,
                    bucket,
                    key,
                    query,
                    true,
                    true,
                )
                .await;
            }
        }
        if let Some(after) = trimmed_rest.strip_prefix("object/authenticated/") {
            if let Some((bucket, key)) = after.split_once('/') {
                return serve_native_object_download(
                    state,
                    &method,
                    &headers,
                    &project_ref,
                    role,
                    bucket,
                    key,
                    query,
                    false,
                    false,
                )
                .await;
            }
        }
    }

    // 6. Batch delete: DELETE /storage/v1/object/{bucket} (no slash after bucket)
    if let Some(after_obj) = trimmed_rest.strip_prefix("object/") {
        if !after_obj.contains('/') && method == Method::DELETE {
            return handle_batch_delete(state, &headers, &project_ref, role, after_obj, body).await;
        }
        if let Some((bucket, key)) = after_obj.split_once('/') {
            return match method {
                Method::POST | Method::PUT => {
                    let upsert = method == Method::PUT
                        || headers
                            .get("x-upsert")
                            .and_then(|v| v.to_str().ok())
                            .is_some_and(|v| v.eq_ignore_ascii_case("true"));
                    match store_uploaded_stream(
                        state,
                        &project_ref,
                        role,
                        &headers,
                        bucket,
                        key,
                        body,
                        max_object_bytes,
                        upsert,
                    )
                    .await
                    {
                        Ok(val) => Json(val).into_response(),
                        Err(resp) => resp,
                    }
                }
                Method::GET | Method::HEAD => {
                    serve_native_object_download(
                        state,
                        &method,
                        &headers,
                        &project_ref,
                        role,
                        bucket,
                        key,
                        query,
                        false,
                        false,
                    )
                    .await
                }
                Method::DELETE => {
                    handle_single_delete(state, &headers, &project_ref, role, bucket, key).await
                }
                _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
            };
        }
    }

    storage_err(StatusCode::NOT_FOUND, "NotFound", "Storage route not found")
}

async fn handle_bucket_routes(
    state: &DataGatewayState,
    method: Method,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    trimmed_rest: &str,
    body: Body,
) -> Response {
    let Some(pool) = resolve_tenant_pool(state, project_ref).await else {
        return storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            "Tenant storage metadata database is unavailable",
        );
    };
    let Ok(mut conn) = pool.get().await else {
        return storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            "Failed to checkout tenant database connection",
        );
    };
    let Ok(tx) = conn.transaction().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let claims = extract_caller_claims(role, headers);
    if let Err(resp) = apply_tx_rls(&tx, &claims).await {
        return resp;
    }

    if trimmed_rest == "bucket" {
        return match method {
            Method::GET => {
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
                Json(items).into_response()
            }
            Method::POST => {
                let Ok(bytes) = axum::body::to_bytes(body, 256 * 1024).await else {
                    return StatusCode::PAYLOAD_TOO_LARGE.into_response();
                };
                let Ok(input) = serde_json::from_slice::<BucketMutateBody>(&bytes) else {
                    return storage_err(StatusCode::BAD_REQUEST, "InvalidInput", "Invalid JSON");
                };
                let name = input
                    .name
                    .or(input.id.clone())
                    .unwrap_or_default()
                    .trim()
                    .to_owned();
                let id = input.id.unwrap_or_else(|| name.clone());
                if let Err(resp) = validate_bucket_and_key(&id, None) {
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
                    let msg = e.to_string();
                    return if msg.contains("duplicate key") {
                        storage_err(StatusCode::CONFLICT, "Duplicate", "The resource already exists")
                    } else {
                        storage_err(StatusCode::BAD_REQUEST, "DatabaseError", msg)
                    };
                }
                let _ = tx.commit().await;
                if state.storage_cfg.is_filesystem_backend() {
                    let dir = state.storage_cfg.mount_point.join(tenant_fs_rel_path(
                        project_ref,
                        &id,
                        None,
                    ));
                    let _ = tokio::fs::create_dir_all(dir).await;
                }
                Json(json!({ "name": name })).into_response()
            }
            _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
        };
    }

    let sub = trimmed_rest.strip_prefix("bucket/").unwrap_or("");
    if let Some(bucket_id) = sub.strip_suffix("/empty") {
        if method != Method::POST {
            return StatusCode::METHOD_NOT_ALLOWED.into_response();
        }
        if let Err(resp) = validate_bucket_and_key(bucket_id, None) {
            return resp;
        }
        let rows = tx
            .query(
                "DELETE FROM storage.objects WHERE bucket_id = $1 RETURNING name",
                &[&bucket_id],
            )
            .await
            .unwrap_or_default();
        let _ = tx.commit().await;
        for r in rows {
            let name: String = r.get(0);
            delete_physical_object(state, project_ref, bucket_id, &name).await;
        }
        return Json(json!({ "message": "Successfully emptied" })).into_response();
    }

    let bucket_id = sub;
    if let Err(resp) = validate_bucket_and_key(bucket_id, None) {
        return resp;
    }
    match method {
        Method::GET => {
            let Ok(Some(r)) = tx
                .query_opt(
                    "SELECT id, name, public, file_size_limit, allowed_mime_types, created_at::text, updated_at::text
                     FROM storage.buckets WHERE id = $1",
                    &[&bucket_id],
                )
                .await
            else {
                return storage_err(StatusCode::NOT_FOUND, "BucketNotFound", "Bucket not found");
            };
            let _ = tx.commit().await;
            Json(json!({
                "id": r.get::<_, String>(0),
                "name": r.get::<_, String>(1),
                "public": r.get::<_, bool>(2),
                "file_size_limit": r.get::<_, Option<i64>>(3),
                "allowed_mime_types": r.get::<_, Option<Vec<String>>>(4),
                "created_at": r.get::<_, String>(5),
                "updated_at": r.get::<_, String>(6),
            }))
            .into_response()
        }
        Method::PUT => {
            let Ok(bytes) = axum::body::to_bytes(body, 256 * 1024).await else {
                return StatusCode::PAYLOAD_TOO_LARGE.into_response();
            };
            let Ok(input) = serde_json::from_slice::<BucketMutateBody>(&bytes) else {
                return storage_err(StatusCode::BAD_REQUEST, "InvalidInput", "Invalid JSON");
            };
            let n = tx
                .execute(
                    "UPDATE storage.buckets
                     SET public = $2,
                         file_size_limit = $3,
                         allowed_mime_types = $4,
                         updated_at = now()
                     WHERE id = $1",
                    &[
                        &bucket_id,
                        &input.public,
                        &input.file_size_limit,
                        &input.allowed_mime_types,
                    ],
                )
                .await
                .unwrap_or(0);
            if n == 0 {
                return storage_err(StatusCode::NOT_FOUND, "BucketNotFound", "Bucket not found");
            }
            let _ = tx.commit().await;
            Json(json!({ "message": "Successfully updated" })).into_response()
        }
        Method::DELETE => {
            let count_row = tx
                .query_one(
                    "SELECT COUNT(*)::bigint FROM storage.objects WHERE bucket_id = $1",
                    &[&bucket_id],
                )
                .await;
            if count_row.map(|r| r.get::<_, i64>(0)).unwrap_or(0) > 0 {
                return storage_err(
                    StatusCode::BAD_REQUEST,
                    "BucketNotEmpty",
                    "Bucket is not empty",
                );
            }
            let n = tx
                .execute("DELETE FROM storage.buckets WHERE id = $1", &[&bucket_id])
                .await
                .unwrap_or(0);
            if n == 0 {
                return storage_err(StatusCode::NOT_FOUND, "BucketNotFound", "Bucket not found");
            }
            let _ = tx.commit().await;
            Json(json!({ "message": "Successfully deleted" })).into_response()
        }
        _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
}

async fn handle_list_objects(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    bucket: &str,
    body: Body,
) -> Response {
    if let Err(resp) = validate_bucket_and_key(bucket, None) {
        return resp;
    }
    let Ok(bytes) = axum::body::to_bytes(body, 256 * 1024).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let input: ListObjectsInput = serde_json::from_slice(&bytes).unwrap_or(ListObjectsInput {
        prefix: String::new(),
        limit: Some(100),
        offset: Some(0),
        search: None,
    });
    let Some(pool) = resolve_tenant_pool(state, project_ref).await else {
        if state.storage_cfg.is_filesystem_backend() {
            let clean_prefix = input.prefix.trim_matches('/');
            let sub = if clean_prefix.is_empty() {
                None
            } else {
                match validate_bucket_and_key(bucket, Some(clean_prefix)) {
                    Ok(k) => k,
                    Err(resp) => return resp,
                }
            };
            let target_dir = state.storage_cfg.mount_point.join(tenant_fs_rel_path(
                project_ref,
                bucket,
                sub.as_deref(),
            ));
            let mut items = Vec::new();
            if let Ok(mut rd) = tokio::fs::read_dir(&target_dir).await {
                while let Ok(Some(entry)) = rd.next_entry().await {
                    if let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) {
                        if let Some(ref s) = input.search {
                            if !name.contains(s) {
                                continue;
                            }
                        }
                        let len = entry.metadata().await.map(|m| m.len()).unwrap_or(0);
                        items.push(json!({
                            "id": Uuid::new_v4().to_string(),
                            "name": name,
                            "metadata": { "size": len },
                        }));
                    }
                }
            }
            items.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
            return Json(items).into_response();
        }
        return storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            "Tenant database unavailable",
        );
    };
    let Ok(mut conn) = pool.get().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let Ok(tx) = conn.transaction().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let claims = extract_caller_claims(role, headers);
    if let Err(resp) = apply_tx_rls(&tx, &claims).await {
        return resp;
    }
    let clean_prefix = input.prefix.trim_start_matches('/');
    let search_suffix = input.search.as_deref().unwrap_or("");
    let like_pat = format!("{clean_prefix}{search_suffix}%");
    let limit = input.limit.unwrap_or(100).clamp(1, 1000);
    let offset = input.offset.unwrap_or(0).max(0);
    let rows = tx
        .query(
            "SELECT id::text, name, metadata, created_at::text, updated_at::text, last_accessed_at::text
             FROM storage.objects
             WHERE bucket_id = $1 AND name LIKE $2
             ORDER BY name ASC
             LIMIT $3 OFFSET $4",
            &[&bucket, &like_pat, &limit, &offset],
        )
        .await
        .unwrap_or_default();
    let _ = tx.commit().await;
    let out: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.get::<_, String>(0),
                "name": r.get::<_, String>(1),
                "metadata": r.try_get::<_, Value>(2).unwrap_or_else(|_| json!({})),
                "created_at": r.try_get::<_, String>(3).ok(),
                "updated_at": r.try_get::<_, String>(4).ok(),
                "last_accessed_at": r.try_get::<_, Option<String>>(5).ok().flatten(),
            })
        })
        .collect();
    Json(out).into_response()
}

async fn handle_object_info(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    bucket: &str,
    key: &str,
    public_only: bool,
) -> Response {
    let clean_key = match validate_bucket_and_key(bucket, Some(key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid object path"),
    };
    let Some(pool) = resolve_tenant_pool(state, project_ref).await else {
        return storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            "Tenant database unavailable",
        );
    };
    let Ok(mut conn) = pool.get().await else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let Ok(tx) = conn.transaction().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    if !public_only {
        let claims = extract_caller_claims(role, headers);
        if let Err(resp) = apply_tx_rls(&tx, &claims).await {
            return resp;
        }
    }
    let Ok(Some(r)) = tx
        .query_opt(
            "SELECT b.public, o.id::text, o.name, o.bucket_id, o.metadata, o.created_at::text, o.updated_at::text
             FROM storage.buckets b
             JOIN storage.objects o ON o.bucket_id = b.id AND o.name = $2
             WHERE b.id = $1
             LIMIT 1",
            &[&bucket, &clean_key],
        )
        .await
    else {
        return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
    };
    let _ = tx.commit().await;
    if public_only && !r.get::<_, bool>(0) {
        return storage_err(
            StatusCode::BAD_REQUEST,
            "BucketNotPublic",
            "Bucket is not public",
        );
    }
    let meta: Value = r.try_get(4).unwrap_or_else(|_| json!({}));
    Json(json!({
        "id": r.get::<_, String>(1),
        "name": r.get::<_, String>(2),
        "bucket_id": r.get::<_, String>(3),
        "size": meta.get("size").and_then(Value::as_u64).unwrap_or(0),
        "content_type": meta.get("mimetype").and_then(Value::as_str).unwrap_or("application/octet-stream"),
        "cache_control": meta.get("cacheControl").and_then(Value::as_str).unwrap_or("no-cache"),
        "created_at": r.try_get::<_, String>(5).ok(),
        "updated_at": r.try_get::<_, String>(6).ok(),
        "metadata": meta,
    }))
    .into_response()
}

async fn handle_move_or_copy(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    is_move: bool,
    body: Body,
) -> Response {
    let Ok(bytes) = axum::body::to_bytes(body, 256 * 1024).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let Ok(input) = serde_json::from_slice::<MoveCopyInput>(&bytes) else {
        return storage_err(StatusCode::BAD_REQUEST, "InvalidInput", "Invalid JSON");
    };
    let dst_bucket = input
        .destination_bucket
        .as_deref()
        .unwrap_or(&input.bucket_id);
    let src_key = match validate_bucket_and_key(&input.bucket_id, Some(&input.source_key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid sourceKey"),
    };
    let dst_key = match validate_bucket_and_key(dst_bucket, Some(&input.destination_key)) {
        Ok(Some(k)) => k,
        _ => {
            return storage_err(
                StatusCode::BAD_REQUEST,
                "InvalidKey",
                "Invalid destinationKey",
            )
        }
    };

    if let Some(pool) = resolve_tenant_pool(state, project_ref).await {
        let Ok(mut conn) = pool.get().await else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };
        let Ok(tx) = conn.transaction().await else {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        };
        let claims = extract_caller_claims(role, headers);
        if let Err(resp) = apply_tx_rls(&tx, &claims).await {
            return resp;
        }
        let Ok(Some(src_row)) = tx
            .query_opt(
                "SELECT metadata FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                &[&input.bucket_id, &src_key],
            )
            .await
        else {
            return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
        };
        let meta: Value = src_row.try_get(0).unwrap_or_else(|_| json!({}));
        let owner_uuid = claims.sub.as_deref().and_then(|s| Uuid::parse_str(s).ok());
        if let Err(e) = tx
            .execute(
                "INSERT INTO storage.objects (bucket_id, name, owner, metadata)
                 VALUES ($1, $2, $3, $4::jsonb)",
                &[&dst_bucket, &dst_key, &owner_uuid, &meta],
            )
            .await
        {
            return storage_err(StatusCode::BAD_REQUEST, "DatabaseError", e.to_string());
        }
        if is_move {
            let _ = tx
                .execute(
                    "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                    &[&input.bucket_id, &src_key],
                )
                .await;
        }
        if let Err(resp) = copy_physical_object(
            state,
            project_ref,
            &input.bucket_id,
            &src_key,
            dst_bucket,
            &dst_key,
        )
        .await
        {
            return resp;
        }
        if tx.commit().await.is_err() {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        if is_move {
            delete_physical_object(state, project_ref, &input.bucket_id, &src_key).await;
        }
    } else {
        if let Err(resp) = copy_physical_object(
            state,
            project_ref,
            &input.bucket_id,
            &src_key,
            dst_bucket,
            &dst_key,
        )
        .await
        {
            return resp;
        }
        if is_move {
            delete_physical_object(state, project_ref, &input.bucket_id, &src_key).await;
        }
    }

    if is_move {
        Json(json!({ "message": "Successfully moved" })).into_response()
    } else {
        Json(json!({ "Key": format!("{dst_bucket}/{dst_key}") })).into_response()
    }
}

async fn handle_single_delete(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    bucket: &str,
    key: &str,
) -> Response {
    let clean_key = match validate_bucket_and_key(bucket, Some(key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid object key"),
    };
    if let Some(pool) = resolve_tenant_pool(state, project_ref).await {
        let Ok(mut conn) = pool.get().await else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };
        let Ok(tx) = conn.transaction().await else {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        };
        let claims = extract_caller_claims(role, headers);
        if let Err(resp) = apply_tx_rls(&tx, &claims).await {
            return resp;
        }
        let n = tx
            .execute(
                "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                &[&bucket, &clean_key],
            )
            .await
            .unwrap_or(0);
        if n == 0 {
            return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
        }
        let _ = tx.commit().await;
    }
    delete_physical_object(state, project_ref, bucket, &clean_key).await;
    Json(json!({ "message": "Successfully deleted" })).into_response()
}

async fn handle_batch_delete(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    bucket: &str,
    body: Body,
) -> Response {
    if let Err(resp) = validate_bucket_and_key(bucket, None) {
        return resp;
    }
    let Ok(bytes) = axum::body::to_bytes(body, 512 * 1024).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let Ok(input) = serde_json::from_slice::<BatchDeleteInput>(&bytes) else {
        return storage_err(StatusCode::BAD_REQUEST, "InvalidInput", "Invalid JSON");
    };
    let mut clean_keys = Vec::new();
    for p in &input.prefixes {
        if let Ok(Some(k)) = validate_bucket_and_key(bucket, Some(p)) {
            clean_keys.push(k);
        }
    }
    let mut deleted_items = Vec::new();
    if let Some(pool) = resolve_tenant_pool(state, project_ref).await {
        let Ok(mut conn) = pool.get().await else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };
        let Ok(tx) = conn.transaction().await else {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        };
        let claims = extract_caller_claims(role, headers);
        if let Err(resp) = apply_tx_rls(&tx, &claims).await {
            return resp;
        }
        for k in &clean_keys {
            if let Ok(Some(r)) = tx
                .query_opt(
                    "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2
                     RETURNING id::text, name, bucket_id, metadata",
                    &[&bucket, k],
                )
                .await
            {
                deleted_items.push(json!({
                    "id": r.get::<_, String>(0),
                    "name": r.get::<_, String>(1),
                    "bucket_id": r.get::<_, String>(2),
                    "metadata": r.try_get::<_, Value>(3).unwrap_or_else(|_| json!({})),
                }));
            }
        }
        let _ = tx.commit().await;
    }
    for k in &clean_keys {
        delete_physical_object(state, project_ref, bucket, k).await;
    }
    Json(deleted_items).into_response()
}

async fn handle_render_routes(
    state: &Arc<DataGatewayState>,
    method: &Method,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    render_rest: &str,
    query: Option<&str>,
) -> Response {
    if !matches!(*method, Method::GET | Method::HEAD) {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }

    // Parse render kind + visibility + bucket + key
    let (kind, expected_scope, after_kind) =
        if let Some(r) = render_rest.strip_prefix("image/info/") {
            ("image_info", "object", r)
        } else if let Some(r) = render_rest.strip_prefix("image/") {
            ("image", "object", r)
        } else if let Some(r) = render_rest.strip_prefix("pdf/meta/") {
            ("pdf_meta", "pdf", r)
        } else if let Some(r) = render_rest.strip_prefix("pdf/pages/") {
            ("pdf_pages", "pdf", r)
        } else if let Some(r) = render_rest.strip_prefix("pdf/") {
            ("pdf_page", "pdf", r)
        } else if let Some(r) = render_rest.strip_prefix("video/meta/") {
            ("video_meta", "video", r)
        } else if let Some(r) = render_rest.strip_prefix("video/frame/") {
            ("video_frame", "video", r)
        } else {
            return storage_err(StatusCode::NOT_FOUND, "NotFound", "Render route not found");
        };

    let (vis, tail) = if let Some(r) = after_kind.strip_prefix("public/") {
        ("public", r)
    } else if let Some(r) = after_kind.strip_prefix("authenticated/") {
        ("authenticated", r)
    } else if let Some(r) = after_kind.strip_prefix("sign/") {
        ("sign", r)
    } else {
        return storage_err(
            StatusCode::NOT_FOUND,
            "NotFound",
            "Render visibility missing",
        );
    };

    let Some((bucket, raw_key)) = tail.split_once('/') else {
        return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Missing object key");
    };
    let clean_key = match validate_bucket_and_key(bucket, Some(raw_key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid object key"),
    };

    if vis == "sign" {
        if let Err(resp) = crate::storage_compat::verify_signed_render_query(
            &state.storage_compat,
            headers,
            bucket,
            &clean_key,
            query,
            expected_scope,
        ) {
            return resp;
        }
    } else if vis == "authenticated" {
        if let Err(resp) = authorize_object_operation(
            state,
            project_ref,
            role,
            headers,
            bucket,
            &clean_key,
            false,
            None,
            None,
        )
        .await
        {
            return resp;
        }
    } else if let Some(pool) = resolve_tenant_pool(state, project_ref).await {
        if let Ok(client) = pool.get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT public FROM storage.buckets WHERE id = $1",
                    &[&bucket],
                )
                .await
            {
                if !row.get::<_, bool>(0) {
                    return storage_err(
                        StatusCode::BAD_REQUEST,
                        "BucketNotPublic",
                        "Bucket is not public",
                    );
                }
            }
        }
    }

    let endpoint_path = match kind {
        "image_info" => "/meta/".to_owned(),
        "image" => build_thumbor_transform_path(query, false).unwrap_or_else(|| "/".to_owned()),
        "pdf_meta" => "/media/pdf/meta".to_owned(),
        "pdf_pages" => {
            let pages = query_val(query, "pages").unwrap_or_else(|| "1".to_owned());
            let dpi = query_val(query, "dpi").unwrap_or_else(|| "150".to_owned());
            format!("/media/pdf/pages?pages={pages}&dpi={dpi}")
        }
        "pdf_page" => {
            let page = query_val(query, "page").unwrap_or_else(|| "1".to_owned());
            let dpi = query_val(query, "dpi").unwrap_or_else(|| "150".to_owned());
            format!("/media/pdf/page/{page}?dpi={dpi}")
        }
        "video_meta" => "/media/video/meta".to_owned(),
        "video_frame" => {
            let sec = query_val(query, "second")
                .or_else(|| query_val(query, "vts"))
                .unwrap_or_else(|| "0".to_owned());
            format!("/media/video/frame?second={sec}")
        }
        _ => "/".to_owned(),
    };
    let mime = match kind {
        "pdf_meta" | "pdf_pages" | "pdf_page" => "application/pdf",
        "video_meta" | "video_frame" => "video/mp4",
        _ => "application/octet-stream",
    };

    invoke_image_gateway_transform(
        state,
        method,
        headers,
        project_ref,
        bucket,
        &clean_key,
        mime,
        &endpoint_path,
        vis == "public",
    )
    .await
}

fn query_val(query: Option<&str>, target_key: &str) -> Option<String> {
    let q = query?;
    url::form_urlencoded::parse(q.as_bytes())
        .find(|(k, _)| k == target_key)
        .map(|(_, v)| v.into_owned())
}
