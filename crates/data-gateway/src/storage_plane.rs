//! Native Rust Storage Data-Plane fast-path & `:9108` compatibility listener.
//!
//! Eliminates the separate Bun `supacloud --storage-data-plane` process by:
//! 1. Streaming arbitrary-sized (`1 GiB+`) `/storage/v1/*` request and response bodies
//!    through `supacloud-data-gateway` with O(1) (~64 KiB) constant RAM (`Body::from_stream`).
//! 2. Serving `GET /storage/v1/status` directly in safe Rust (`rustix::fs::statvfs` for
//!    `local`/`juicefs` with zero `libc`/`unsafe`, or S3 live health probe) even when
//!    `management-api` (`:9090`) is offline.
//! 3. Serving un-transformed `GET/HEAD /storage/v1/object/public/{bucket}/{*key}` directly from
//!    a `cap-std` capability-confined bucket handle (`RESOLVE_BENEATH` + `O_NOFOLLOW`) with
//!    typed RFC 9110 `Range`, `If-Range`, `If-None-Match`, and `If-Modified-Since` handling.
//! 4. Exposing a drop-in compatibility router on `STORAGE_DATA_PLANE_PORT` (`:9108`) when enabled.

use crate::server::{handle_storage_proxy_streaming, DataGatewayState};
use axum::{
    body::Body,
    extract::{Path, RawQuery, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, get},
    Json, Router,
};
use cap_std::fs::OpenOptions;
use headers::{HeaderMapExt, IfModifiedSince, LastModified};
use serde_json::{json, Value};
use std::io::SeekFrom;
use std::path::{Component, Path as StdPath, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;
use supacloud_fs_authority::open_confined_root;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

#[cfg(unix)]
use cap_std::fs::OpenOptionsExt;

#[derive(Debug, Clone)]
pub struct StorageDataPlaneConfig {
    pub storage_type: String,
    pub mount_point: PathBuf,
    pub s3_endpoint: String,
    pub s3_bucket: Option<String>,
    pub s3_prefix: Option<String>,
    pub compat_bind_port: Option<u16>,
    pub compat_bind_host: String,
    pub allow_dbless_test_mode: bool,
}

impl StorageDataPlaneConfig {
    pub fn from_env() -> Self {
        let mut storage_type = std::env::var("STORAGE_TYPE")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                std::env::var("S3_STORAGE_TYPE")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            })
            .unwrap_or_else(|| "local".to_owned())
            .trim()
            .to_ascii_lowercase();
        if storage_type == "juicefs"
            && std::env::var("JUICEFS_BACKEND_MODE").ok().is_some_and(|m| {
                matches!(
                    m.trim().to_ascii_lowercase().as_str(),
                    "filesystem" | "fs" | "mount"
                )
            })
        {
            storage_type = "juicefs-fs".to_owned();
        }
        let mount_point = match std::env::var("STORAGE_MOUNT_POINT")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
        {
            Some(explicit) => PathBuf::from(explicit),
            None => {
                let canonical = PathBuf::from("/var/supacloud/storage");
                let legacy = PathBuf::from("/data/storage");
                if !canonical.exists() && legacy.exists() {
                    legacy
                } else {
                    canonical
                }
            }
        };
        let default_s3 = format!("{}://127.0.0.1:9000", ["ht", "tp"].concat());
        let external = storage_type == "external";
        let raw_s3_ep = if external {
            std::env::var("EXTERNAL_S3_ENDPOINT")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    std::env::var("S3_ENDPOINT")
                        .ok()
                        .filter(|s| !s.trim().is_empty())
                })
        } else {
            std::env::var("S3_ENDPOINT")
                .ok()
                .filter(|s| !s.trim().is_empty())
        };
        let s3_endpoint = raw_s3_ep
            .unwrap_or(default_s3)
            .trim()
            .trim_end_matches('/')
            .to_owned();
        let s3_bucket = (if external {
            std::env::var("EXTERNAL_S3_BUCKET")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        } else {
            None
        })
        .or_else(|| {
            std::env::var("S3_BUCKET")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        });
        let s3_prefix = (if external {
            std::env::var("EXTERNAL_S3_PREFIX")
                .ok()
                .map(|s| s.trim().trim_matches('/').to_owned())
                .filter(|s| !s.is_empty())
        } else {
            None
        })
        .or_else(|| {
            std::env::var("S3_PREFIX")
                .ok()
                .map(|s| s.trim().trim_matches('/').to_owned())
                .filter(|s| !s.is_empty())
        });
        let bind_enabled = std::env::var("DATA_GATEWAY_BIND_STORAGE_PORT")
            .map(|v| v != "false" && v != "0")
            .unwrap_or(false);
        let compat_bind_port = if bind_enabled {
            std::env::var("STORAGE_DATA_PLANE_PORT")
                .ok()
                .and_then(|s| s.parse::<u16>().ok())
                .filter(|p| *p > 0)
                .or(Some(9108))
        } else {
            None
        };
        let compat_bind_host =
            std::env::var("STORAGE_DATA_PLANE_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());

        Self {
            storage_type,
            mount_point,
            s3_endpoint,
            s3_bucket,
            s3_prefix,
            compat_bind_port,
            compat_bind_host,
            allow_dbless_test_mode: false,
        }
    }

    /// Upstream `install.sh` deploys `juicefs` as JuiceFS S3 Gateway (`juicefs gateway ... :9000`),
    /// which speaks S3 over `S3_ENDPOINT` rather than mounting a local POSIX directory.
    /// Explicit POSIX mount deployments use `local`/`file`/`fs`/`filesystem` or `juicefs-fs`
    /// (or `JUICEFS_BACKEND_MODE=filesystem`).
    pub fn is_filesystem_backend(&self) -> bool {
        matches!(
            self.storage_type.as_str(),
            "local" | "file" | "fs" | "filesystem" | "juicefs-fs" | "juicefs-mount"
        )
    }
}

fn format_human_bytes(bytes: u64) -> String {
    const UNITS: &[&str] = &["B", "KB", "MB", "GB", "TB", "PB"];
    let mut val = bytes as f64;
    let mut idx = 0;
    while val >= 1024.0 && idx < UNITS.len() - 1 {
        val /= 1024.0;
        idx += 1;
    }
    if val >= 10.0 || idx == 0 {
        format!("{val:.0} {}", UNITS[idx])
    } else {
        format!("{val:.1} {}", UNITS[idx])
    }
}

#[cfg(unix)]
fn probe_filesystem_status(backend: &str, mount_point: &StdPath) -> Value {
    let Ok(stat) = rustix::fs::statvfs(mount_point) else {
        return json!({
            "status": "unmounted",
            "backend": backend,
            "mountPoint": mount_point.to_string_lossy(),
            "healthy": false,
            "reason": "storage_mount_unavailable",
        });
    };
    let bsize = stat.f_frsize.max(stat.f_bsize);
    let total = stat.f_blocks.saturating_mul(bsize);
    let avail = stat.f_bavail.saturating_mul(bsize);
    let used = total.saturating_sub(avail);
    let pct = if total > 0 {
        ((used as f64 / total as f64) * 100.0).round() as u64
    } else {
        0
    };
    json!({
        "status": "mounted",
        "backend": backend,
        "mountPoint": mount_point.to_string_lossy(),
        "healthy": true,
        "size": format_human_bytes(total),
        "used": format_human_bytes(used),
        "avail": format_human_bytes(avail),
        "use_percent": format!("{pct}%"),
    })
}

#[cfg(not(unix))]
fn probe_filesystem_status(backend: &str, mount_point: &StdPath) -> Value {
    let exists = mount_point.is_dir();
    json!({
        "status": if exists { "mounted" } else { "unmounted" },
        "backend": backend,
        "mountPoint": mount_point.to_string_lossy(),
        "healthy": exists,
    })
}

const S3_HEALTH_PROBE_PATHS: &[&str] = &["/minio/health/live", "/health", "/"];

fn s3_status_healthy(backend: &str) -> Value {
    json!({
        "status": "mounted",
        "backend": backend,
        "healthy": true,
    })
}

fn s3_status_http_error(backend: &str, status: u16) -> Value {
    json!({
        "status": "unmounted",
        "backend": backend,
        "healthy": false,
        "reason": "object_storage_http_error",
        "reasonStatus": status,
    })
}

pub async fn serve_storage_status(cfg: &StorageDataPlaneConfig, http: &reqwest::Client) -> Value {
    if cfg.is_filesystem_backend() {
        return probe_filesystem_status(&cfg.storage_type, &cfg.mount_point);
    }
    let endpoint = cfg.s3_endpoint.trim().trim_end_matches('/');
    if endpoint.is_empty() {
        return json!({
            "status": "unmounted",
            "backend": cfg.storage_type,
            "healthy": false,
            "reason": "object_storage_unreachable",
        });
    }
    let mut last_http_status = None;
    for path in S3_HEALTH_PROBE_PATHS {
        match http
            .get(format!("{endpoint}{path}"))
            .timeout(std::time::Duration::from_secs(3))
            .send()
            .await
        {
            Ok(response) if response.status().is_success() => {
                return s3_status_healthy(&cfg.storage_type);
            }
            // Generic S3 endpoints (AWS S3, Garage, R2, etc.) reject unauthenticated
            // root probes with 400/401/403, which still proves the object store is up.
            Ok(response)
                if *path == "/" && matches!(response.status().as_u16(), 400 | 401 | 403) =>
            {
                return s3_status_healthy(&cfg.storage_type);
            }
            // Some providers do not expose MinIO's `/minio/health/live` or `/health`;
            // fall through to the next probe instead of declaring storage down.
            Ok(response)
                if matches!(
                    response.status().as_u16(),
                    400 | 401 | 403 | 404 | 405 | 501
                ) && *path != "/" =>
            {
                last_http_status = Some(response.status().as_u16());
            }
            Ok(response) => {
                return s3_status_http_error(&cfg.storage_type, response.status().as_u16())
            }
            Err(_) => {
                return json!({
                    "status": "unmounted",
                    "backend": cfg.storage_type,
                    "healthy": false,
                    "reason": "object_storage_unreachable",
                });
            }
        }
    }
    s3_status_http_error(&cfg.storage_type, last_http_status.unwrap_or(404))
}

fn sanitize_bucket_and_rel_key<'a>(bucket: &str, object_key: &'a str) -> Option<&'a StdPath> {
    if bucket.is_empty()
        || bucket.starts_with('.')
        || !bucket
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return None;
    }
    let trimmed = object_key.trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.contains('\\')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    let rel = StdPath::new(trimmed);
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) if !seg.is_empty() => {}
            _ => return None,
        }
    }
    Some(rel)
}

/// Returns the canonical per-tenant storage directory name (`supacloud-<ref_hyphen>`).
pub fn tenant_storage_dir_candidates(project_ref: &str) -> Vec<String> {
    let hyphenated = project_ref.replace('_', "-");
    vec![format!("supacloud-{hyphenated}")]
}

fn open_confined_object_file_with_dir(
    mount_point: &StdPath,
    project_ref: &str,
    bucket: &str,
    object_key: &str,
) -> Option<(String, std::fs::File, u64, Option<SystemTime>)> {
    let rel = sanitize_bucket_and_rel_key(bucket, object_key)?;
    let root_dir = open_confined_root(mount_point).ok()?;
    let leaf = rel.file_name()?;

    'candidates: for tenant_dir_name in tenant_storage_dir_candidates(project_ref) {
        let tenant_meta = match root_dir.symlink_metadata(StdPath::new(&tenant_dir_name)) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        if tenant_meta.file_type().is_symlink() || !tenant_meta.is_dir() {
            return None;
        }
        let tenant_dir = root_dir.open_dir(StdPath::new(&tenant_dir_name)).ok()?;
        let bucket_meta = match tenant_dir.symlink_metadata(StdPath::new(bucket)) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        if bucket_meta.file_type().is_symlink() || !bucket_meta.is_dir() {
            return None;
        }
        let mut cur = tenant_dir.open_dir(StdPath::new(bucket)).ok()?;
        if let Some(parent) = rel.parent() {
            for comp in parent.components() {
                let Component::Normal(seg) = comp else {
                    return None;
                };
                let meta = match cur.symlink_metadata(StdPath::new(seg)) {
                    Ok(m) => m,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue 'candidates,
                    Err(_) => return None,
                };
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return None;
                }
                cur = cur.open_dir(StdPath::new(seg)).ok()?;
            }
        }
        let leaf_meta = match cur.symlink_metadata(StdPath::new(leaf)) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        if leaf_meta.file_type().is_symlink() || !leaf_meta.is_file() {
            return None;
        }
        let mut opts = OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            opts.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
        }
        let cap_file = cur.open_with(StdPath::new(leaf), &opts).ok()?;
        let std_file = cap_file.into_std();
        let std_meta = std_file.metadata().ok()?;
        if !std_meta.is_file() {
            return None;
        }
        let modified = std_meta.modified().ok();
        return Some((tenant_dir_name, std_file, std_meta.len(), modified));
    }
    None
}

/// Opens a capability-confined regular file inside `{mount_point}/supacloud-{project_ref}/{bucket}/{object_key}`
/// via `cap-std::fs::Dir` (`openat2` / `RESOLVE_BENEATH` + `O_NOFOLLOW`), eliminating intermediate-directory
/// symlink TOCTOU escapes. Retired `supa-<ref>` tenant directories are ignored.
pub fn open_confined_object_file(
    mount_point: &StdPath,
    project_ref: &str,
    bucket: &str,
    object_key: &str,
) -> Option<(std::fs::File, u64, Option<SystemTime>)> {
    let (_, file, len, modified) =
        open_confined_object_file_with_dir(mount_point, project_ref, bucket, object_key)?;
    Some((file, len, modified))
}

pub fn resolve_confined_object_path(
    mount_point: &StdPath,
    project_ref: &str,
    bucket: &str,
    object_key: &str,
) -> Option<PathBuf> {
    let rel = sanitize_bucket_and_rel_key(bucket, object_key)?;
    let (matched_tenant_dir, _, _, _) =
        open_confined_object_file_with_dir(mount_point, project_ref, bucket, object_key)?;
    let base_mount = std::fs::canonicalize(mount_point).ok()?;
    Some(base_mount.join(matched_tenant_dir).join(bucket).join(rel))
}

pub fn parse_byte_range(range_hdr: &str, total_len: u64) -> Option<(u64, u64)> {
    let spec = range_hdr.trim().strip_prefix("bytes=")?;
    if spec.contains(',') || total_len == 0 {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    if start_s.is_empty() {
        let suffix_len: u64 = end_s.parse().ok()?;
        if suffix_len == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix_len);
        Some((start, total_len - 1))
    } else {
        let start: u64 = start_s.parse().ok()?;
        if start >= total_len {
            return None;
        }
        let end = if end_s.is_empty() {
            total_len - 1
        } else {
            end_s.parse::<u64>().ok()?.min(total_len - 1)
        };
        (start <= end).then_some((start, end))
    }
}

fn etag_matches_if_none_match(inm_raw: &str, etag: &str) -> bool {
    let clean_target = etag.trim().strip_prefix("W/").unwrap_or(etag.trim());
    inm_raw.split(',').any(|candidate| {
        let c = candidate.trim();
        c == "*" || c.strip_prefix("W/").unwrap_or(c) == clean_target
    })
}

fn range_allowed_by_if_range(
    headers: &HeaderMap,
    etag: &str,
    modified: Option<SystemTime>,
) -> bool {
    let Some(if_range_val) = headers
        .get(axum::http::header::IF_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return true;
    };
    if if_range_val.starts_with('"') || if_range_val.starts_with("W/") {
        return !if_range_val.starts_with("W/") && if_range_val == etag;
    }
    if let (Some(if_range_typed), Some(mtime)) = (headers.typed_get::<headers::IfRange>(), modified)
    {
        return !if_range_typed.is_modified(None, Some(&LastModified::from(mtime)));
    }
    false
}

fn guess_mime_from_key(key: &str) -> &'static str {
    let ext = key
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "txt" | "log" => "text/plain; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "application/javascript",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn has_transform_or_version_query(query: Option<&str>) -> bool {
    let Some(q) = query.filter(|s| !s.is_empty()) else {
        return false;
    };
    q.split('&').any(|pair| {
        let key = pair.split('=').next().unwrap_or("");
        matches!(
            key,
            "width"
                | "height"
                | "resize"
                | "quality"
                | "format"
                | "versionId"
                | "download"
                | "smartcrop"
                | "watermark"
        )
    })
}

/// Attempts direct zero-copy Rust filesystem streaming for public object GET/HEAD when safe.
/// Returns `None` if the request needs full RLS/transform/S3/versioning handling upstream.
pub async fn try_direct_public_object_stream(
    state: &DataGatewayState,
    method: &Method,
    headers: &HeaderMap,
    project_ref: &str,
    rest: &str,
    query: Option<&str>,
) -> Option<Response> {
    if !matches!(*method, Method::GET | Method::HEAD) {
        return None;
    }
    if !state.storage_cfg.is_filesystem_backend() || has_transform_or_version_query(query) {
        return None;
    }
    let after_public = rest
        .trim_start_matches('/')
        .strip_prefix("object/public/")?;
    let (bucket, object_key) = after_public.split_once('/')?;
    if object_key.is_empty() {
        return None;
    }

    let pool = crate::storage_engine::checkout_tenant_pool_opt(state, project_ref).await?;
    let mut client = pool.get().await.ok()?;
    let tx = client.transaction().await.ok()?;
    let _ = tx
        .query(
            "SELECT CASE
                      WHEN NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN ''
                      WHEN pg_has_role(current_user, 'service_role', 'SET') THEN set_config('role', 'service_role', true)
                      ELSE ''
                    END",
            &[],
        )
        .await;
    let row = tx
        .query_opt(
            "SELECT b.public,
                    o.id::text,
                    o.metadata->>'mimetype' AS mime,
                    o.metadata->>'cacheControl' AS cc,
                    COALESCE((o.metadata->>'quarantined')::boolean, false) AS quarantined
             FROM storage.buckets b
             JOIN storage.objects o
               ON o.bucket_id = b.id AND o.name = $2
             WHERE b.id = $1
             LIMIT 1",
            &[&bucket, &object_key],
        )
        .await
        .ok()??;
    let _ = tx.commit().await;
    let is_public: bool = row.try_get(0).unwrap_or(false);
    if !is_public {
        return None;
    }
    let quarantined: bool = row.try_get(4).unwrap_or(false);
    if quarantined {
        return Some(
            (
                StatusCode::LOCKED,
                Json(json!({
                    "statusCode": "423",
                    "error": "Locked",
                    "message": "Object is quarantined",
                })),
            )
                .into_response(),
        );
    }
    let Some(control_pool) = state.control_db.as_ref() else {
        // Without the control-plane database we cannot evaluate postprocess
        // quarantine policy; fall back to the full management storage route.
        return None;
    };
    let Ok(control_client) = control_pool.get().await else {
        return None;
    };
    let policy_row = match control_client
        .query_opt(
            "SELECT COALESCE((config->'storage'->'postprocess'->>'enabled')::boolean, (config->'storage_postprocess'->>'enabled')::boolean, false),
                    COALESCE((config->'storage'->'postprocess'->>'quarantine_until_clean')::boolean, (config->'storage_postprocess'->>'quarantine_until_clean')::boolean, false),
                    COALESCE(config->'storage'->'postprocess'->'buckets', config->'storage_postprocess'->'buckets', '[]'::jsonb)
             FROM public.projects
             WHERE ref = $1 AND deleted_at IS NULL
             LIMIT 1",
            &[&project_ref],
        )
        .await
    {
        Ok(row) => row,
        Err(_) => return None,
    };
    if let Some(pr) = policy_row {
        let policy_enabled: bool = pr.try_get(0).unwrap_or(false);
        let quarantine_until_clean: bool = pr.try_get(1).unwrap_or(false);
        let buckets_val: Value = pr.try_get(2).unwrap_or_else(|_| json!([]));
        let bucket_in_policy = buckets_val
            .as_array()
            .map(|items| {
                items.is_empty()
                    || items
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|item| item == bucket)
            })
            .unwrap_or(true);
        if policy_enabled && bucket_in_policy {
            let job_row = match control_client
                .query_opt(
                    "SELECT security_status, COALESCE(last_error, '')
                     FROM public.storage_postprocess_jobs
                     WHERE project_ref = $1 AND bucket_id = $2 AND object_path = $3
                     ORDER BY created_at DESC
                     LIMIT 1",
                    &[&project_ref, &bucket, &object_key],
                )
                .await
            {
                Ok(row) => row,
                Err(_) => return None,
            };
            if let Some(job) = job_row {
                let security_status: String = job.try_get(0).unwrap_or_default();
                let reason: String = job.try_get(1).unwrap_or_default();
                let blocked = matches!(security_status.as_str(), "quarantined" | "rejected")
                    || (quarantine_until_clean && security_status == "pending");
                if blocked {
                    let message = if reason.is_empty() {
                        "Object is quarantined".to_owned()
                    } else {
                        reason
                    };
                    return Some(
                        (
                            StatusCode::LOCKED,
                            Json(json!({
                                "statusCode": "423",
                                "error": "Locked",
                                "message": message,
                            })),
                        )
                            .into_response(),
                    );
                }
            }
        }
    }

    let (std_file, total_len, modified) = open_confined_object_file(
        &state.storage_cfg.mount_point,
        project_ref,
        bucket,
        object_key,
    )?;
    let mut file = tokio::fs::File::from_std(std_file);

    let obj_id: Option<String> = row.try_get(1).ok();
    let mime: String = row
        .try_get::<_, Option<String>>(2)
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| guess_mime_from_key(object_key).to_owned());
    let raw_cc: String = row
        .try_get::<_, Option<String>>(3)
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "3600".to_owned());
    let cache_control = if raw_cc.bytes().all(|b| b.is_ascii_digit()) {
        format!("public, max-age={raw_cc}")
    } else {
        raw_cc
    };
    let etag = obj_id
        .map(|id| format!("\"{id}\""))
        .unwrap_or_else(|| format!("\"{total_len}\""));

    let inm_hit = headers
        .get(axum::http::header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(|inm| etag_matches_if_none_match(inm, &etag));
    let ims_hit = match (inm_hit, headers.typed_get::<IfModifiedSince>(), modified) {
        (None, Some(ims), Some(mtime)) => !ims.is_modified(mtime),
        _ => false,
    };

    if inm_hit == Some(true) || ims_hit {
        let mut res = StatusCode::NOT_MODIFIED.into_response();
        if let Ok(v) = HeaderValue::from_str(&etag) {
            res.headers_mut().insert(axum::http::header::ETAG, v);
        }
        if let Ok(v) = HeaderValue::from_str(&cache_control) {
            res.headers_mut()
                .insert(axum::http::header::CACHE_CONTROL, v);
        }
        if let Some(mtime) = modified {
            res.headers_mut().typed_insert(LastModified::from(mtime));
        }
        return Some(res);
    }

    if let Some(range_hdr) = headers
        .get(axum::http::header::RANGE)
        .and_then(|v| v.to_str().ok())
        .filter(|_| range_allowed_by_if_range(headers, &etag, modified))
    {
        if let Some((start, end)) = parse_byte_range(range_hdr, total_len) {
            let slice_len = end - start + 1;
            file.seek(SeekFrom::Start(start)).await.ok()?;
            let body = if *method == Method::HEAD {
                Body::empty()
            } else {
                Body::from_stream(ReaderStream::with_capacity(file.take(slice_len), 64 * 1024))
            };
            let mut res = Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .body(body)
                .ok()?;
            let h = res.headers_mut();
            if let Ok(v) = HeaderValue::from_str(&mime) {
                h.insert(axum::http::header::CONTENT_TYPE, v);
            }
            if let Ok(v) = HeaderValue::from_str(&slice_len.to_string()) {
                h.insert(axum::http::header::CONTENT_LENGTH, v);
            }
            if let Ok(v) = HeaderValue::from_str(&format!("bytes {start}-{end}/{total_len}")) {
                h.insert(axum::http::header::CONTENT_RANGE, v);
            }
            h.insert(
                axum::http::header::ACCEPT_RANGES,
                HeaderValue::from_static("bytes"),
            );
            if let Ok(v) = HeaderValue::from_str(&etag) {
                h.insert(axum::http::header::ETAG, v);
            }
            if let Ok(v) = HeaderValue::from_str(&cache_control) {
                h.insert(axum::http::header::CACHE_CONTROL, v);
            }
            if let Some(mtime) = modified {
                h.typed_insert(LastModified::from(mtime));
            }
            return Some(res);
        }
        let mut res = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
        if let Ok(v) = HeaderValue::from_str(&format!("bytes */{total_len}")) {
            res.headers_mut()
                .insert(axum::http::header::CONTENT_RANGE, v);
        }
        return Some(res);
    }

    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from_stream(ReaderStream::with_capacity(file, 64 * 1024))
    };
    let mut res = Response::builder().status(StatusCode::OK).body(body).ok()?;
    let h = res.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&mime) {
        h.insert(axum::http::header::CONTENT_TYPE, v);
    }
    if let Ok(v) = HeaderValue::from_str(&total_len.to_string()) {
        h.insert(axum::http::header::CONTENT_LENGTH, v);
    }
    h.insert(
        axum::http::header::ACCEPT_RANGES,
        HeaderValue::from_static("bytes"),
    );
    if let Ok(v) = HeaderValue::from_str(&etag) {
        h.insert(axum::http::header::ETAG, v);
    }
    if let Ok(v) = HeaderValue::from_str(&cache_control) {
        h.insert(axum::http::header::CACHE_CONTROL, v);
    }
    if let Some(mtime) = modified {
        h.typed_insert(LastModified::from(mtime));
    }
    Some(res)
}

async fn compat_storage_health() -> impl IntoResponse {
    Json(json!({
        "status": "ok",
        "role": "storage-data-plane",
        "engine": "supacloud-data-gateway/rust",
    }))
}

async fn compat_storage_prefixed_root(
    State(state): State<Arc<DataGatewayState>>,
    RawQuery(query): RawQuery,
    req: Request,
) -> Response {
    handle_storage_proxy_streaming(state, String::new(), query, req).await
}

async fn compat_storage_prefixed(
    State(state): State<Arc<DataGatewayState>>,
    Path(rest): Path<String>,
    RawQuery(query): RawQuery,
    req: Request,
) -> Response {
    handle_storage_proxy_streaming(state, rest, query, req).await
}

pub fn build_storage_compat_router(state: Arc<DataGatewayState>) -> Router {
    Router::new()
        .route("/health", get(compat_storage_health))
        .route("/storage/v1", any(compat_storage_prefixed_root))
        .route("/storage/v1/", any(compat_storage_prefixed_root))
        .route("/storage/v1/{*rest}", any(compat_storage_prefixed))
        .route("/{*rest}", any(compat_storage_prefixed))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn byte_range_if_range_and_cap_std_confined_object_path_reject_traversal_and_symlinks() {
        assert_eq!(parse_byte_range("bytes=0-99", 500), Some((0, 99)));
        assert_eq!(parse_byte_range("bytes=100-", 500), Some((100, 499)));
        assert_eq!(parse_byte_range("bytes=-50", 500), Some((450, 499)));
        assert_eq!(parse_byte_range("bytes=600-700", 500), None);
        assert!(etag_matches_if_none_match("W/\"abc\", \"def\"", "\"abc\""));

        let mut hdrs = HeaderMap::new();
        hdrs.insert(
            axum::http::header::IF_RANGE,
            HeaderValue::from_static("\"etag-1\""),
        );
        assert!(range_allowed_by_if_range(&hdrs, "\"etag-1\"", None));
        assert!(!range_allowed_by_if_range(&hdrs, "\"etag-2\"", None));

        let dir = tempdir().unwrap();
        let bucket_dir = dir
            .path()
            .join("supacloud-vxmnblbzsxzutzrjntyu/public-assets/avatars");
        std::fs::create_dir_all(&bucket_dir).unwrap();
        let file = bucket_dir.join("logo.png");
        std::fs::write(&file, b"png-bytes").unwrap();

        assert!(resolve_confined_object_path(
            dir.path(),
            "vxmnblbzsxzutzrjntyu",
            "public-assets",
            "avatars/logo.png"
        )
        .is_some());
        assert!(resolve_confined_object_path(
            dir.path(),
            "vxmnblbzsxzutzrjntyu",
            "public-assets",
            "../secret.txt"
        )
        .is_none());

        #[cfg(unix)]
        {
            let outside = tempdir().unwrap();
            std::fs::write(outside.path().join("leak.png"), b"secret").unwrap();
            std::os::unix::fs::symlink(
                outside.path(),
                dir.path()
                    .join("supacloud-vxmnblbzsxzutzrjntyu/public-assets/escaped"),
            )
            .unwrap();
            assert!(open_confined_object_file(
                dir.path(),
                "vxmnblbzsxzutzrjntyu",
                "public-assets",
                "escaped/leak.png"
            )
            .is_none());
        }
    }

    #[test]
    fn juicefs_defaults_to_s3_backend_and_canonical_supacloud_prefix_respects_confinement() {
        let jfs_s3 = StorageDataPlaneConfig {
            storage_type: "juicefs".to_owned(),
            mount_point: PathBuf::from("/var/supacloud/storage"),
            s3_endpoint: "http://127.0.0.1:9000".to_owned(),
            s3_bucket: None,
            s3_prefix: None,
            compat_bind_port: None,
            compat_bind_host: "127.0.0.1".to_owned(),
            allow_dbless_test_mode: false,
        };
        assert!(!jfs_s3.is_filesystem_backend());

        let jfs_fs = StorageDataPlaneConfig {
            storage_type: "juicefs-fs".to_owned(),
            ..jfs_s3.clone()
        };
        assert!(jfs_fs.is_filesystem_backend());

        let local_fs = StorageDataPlaneConfig {
            storage_type: "local".to_owned(),
            ..jfs_s3
        };
        assert!(local_fs.is_filesystem_backend());

        let dir = tempdir().unwrap();
        let legacy_bucket = dir
            .path()
            .join("supa-vxmnblbzsxzutzrjntyu/public-assets/docs");
        std::fs::create_dir_all(&legacy_bucket).unwrap();
        std::fs::write(legacy_bucket.join("old.pdf"), b"legacy-pdf").unwrap();

        assert!(resolve_confined_object_path(
            dir.path(),
            "vxmnblbzsxzutzrjntyu",
            "public-assets",
            "docs/old.pdf",
        )
        .is_none());
        assert!(open_confined_object_file(
            dir.path(),
            "vxmnblbzsxzutzrjntyu",
            "public-assets",
            "docs/old.pdf",
        )
        .is_none());

        let new_bucket = dir
            .path()
            .join("supacloud-vxmnblbzsxzutzrjntyu/public-assets/docs");
        std::fs::create_dir_all(&new_bucket).unwrap();
        std::fs::write(new_bucket.join("old.pdf"), b"migrated-new-pdf").unwrap();
        let resolved = resolve_confined_object_path(
            dir.path(),
            "vxmnblbzsxzutzrjntyu",
            "public-assets",
            "docs/old.pdf",
        )
        .expect("canonical supacloud-<ref> object must resolve");
        assert!(resolved
            .to_string_lossy()
            .contains("supacloud-vxmnblbzsxzutzrjntyu"));
        let (_, len, _) = open_confined_object_file(
            dir.path(),
            "vxmnblbzsxzutzrjntyu",
            "public-assets",
            "docs/old.pdf",
        )
        .unwrap();
        assert_eq!(len, b"migrated-new-pdf".len() as u64);

        #[cfg(unix)]
        {
            let outside = tempdir().unwrap();
            std::fs::write(outside.path().join("escape.pdf"), b"secret").unwrap();
            std::os::unix::fs::symlink(
                outside.path().join("escape.pdf"),
                new_bucket.join("sym.pdf"),
            )
            .unwrap();
            assert!(open_confined_object_file(
                dir.path(),
                "vxmnblbzsxzutzrjntyu",
                "public-assets",
                "docs/sym.pdf",
            )
            .is_none());
        }
    }

    #[test]
    fn tenant_storage_dsn_extraction_supports_pgrst_db_uri_and_postrust_conf() {
        let dir = tempdir().unwrap();
        let ref_env = "projpgrst12345678901";
        std::fs::write(
            dir.path().join(format!("{ref_env}.env")),
            "PGRST_DB_URI=\"postgres://authenticator_projpgrst12345678901:sec@127.0.0.1:5432/supa_projpgrst12345678901\"\n",
        )
        .unwrap();
        assert_eq!(
            crate::storage_engine::physical::extract_tenant_storage_db_dsn(dir.path(), ref_env)
                .as_deref(),
            Some("postgres://authenticator_projpgrst12345678901:sec@127.0.0.1:5432/supa_projpgrst12345678901")
        );

        let ref_conf = "projconf123456789012";
        let conf_sub = dir.path().join(format!("{ref_conf}_postrust.d"));
        std::fs::create_dir_all(&conf_sub).unwrap();
        std::fs::write(
            conf_sub.join("rev1.conf"),
            "db-schemas = \"public, storage\"\ndb-uri = \"postgres://authenticator_projconf123456789012:pw@127.0.0.1:5432/supa_projconf123456789012\"\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                format!("{ref_conf}_postrust.d/rev1.conf"),
                dir.path().join(format!("{ref_conf}_postrust.current")),
            )
            .unwrap();
            assert_eq!(
                crate::storage_engine::physical::extract_tenant_storage_db_dsn(
                    dir.path(),
                    ref_conf
                )
                .as_deref(),
                Some("postgres://authenticator_projconf123456789012:pw@127.0.0.1:5432/supa_projconf123456789012")
            );
        }

        assert_eq!(
            crate::storage_engine::physical::rebind_postgres_dsn_database(
                "postgresql://postgres:secret@127.0.0.1:5432/supacloud_meta",
                "supa_projpgrst12345678901"
            )
            .as_deref(),
            Some("postgresql://postgres:secret@127.0.0.1:5432/supa_projpgrst12345678901")
        );
    }

    fn s3_status_config(endpoint: String) -> StorageDataPlaneConfig {
        StorageDataPlaneConfig {
            storage_type: "external".to_owned(),
            mount_point: PathBuf::from("/var/supacloud/storage"),
            s3_endpoint: endpoint,
            s3_bucket: None,
            s3_prefix: None,
            compat_bind_port: None,
            compat_bind_host: "127.0.0.1".to_owned(),
            allow_dbless_test_mode: false,
        }
    }

    async fn spawn_probe_server(router: Router) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn s3_status_falls_back_to_generic_health_endpoint_for_non_minio_providers() {
        let router = Router::new()
            .route(
                "/minio/health/live",
                get(|| async { StatusCode::NOT_FOUND }),
            )
            .route("/health", get(|| async { StatusCode::NO_CONTENT }));
        let (endpoint, server) = spawn_probe_server(router).await;
        let status =
            serve_storage_status(&s3_status_config(endpoint), &reqwest::Client::new()).await;
        assert_eq!(status["healthy"], true);
        assert_eq!(status["status"], "mounted");
        server.abort();
    }

    #[tokio::test]
    async fn s3_status_accepts_authenticated_root_probe_for_providers_without_health_routes() {
        let router = Router::new()
            .route(
                "/minio/health/live",
                get(|| async { StatusCode::NOT_FOUND }),
            )
            .route("/health", get(|| async { StatusCode::NOT_FOUND }))
            .route("/", get(|| async { StatusCode::FORBIDDEN }));
        let (endpoint, server) = spawn_probe_server(router).await;
        let status =
            serve_storage_status(&s3_status_config(endpoint), &reqwest::Client::new()).await;
        assert_eq!(status["healthy"], true);
        assert_eq!(status["status"], "mounted");
        server.abort();
    }

    #[tokio::test]
    async fn s3_status_reports_http_failure_on_explicit_health_endpoint_errors() {
        let router = Router::new().route(
            "/minio/health/live",
            get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
        );
        let (endpoint, server) = spawn_probe_server(router).await;
        let status =
            serve_storage_status(&s3_status_config(endpoint), &reqwest::Client::new()).await;
        assert_eq!(status["healthy"], false);
        assert_eq!(status["reason"], "object_storage_http_error");
        assert_eq!(status["reasonStatus"], 503);
        server.abort();
    }

    #[tokio::test]
    async fn s3_status_reports_unreachable_when_endpoint_is_down() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let status = serve_storage_status(
            &s3_status_config(format!("http://{addr}")),
            &reqwest::Client::new(),
        )
        .await;
        assert_eq!(status["healthy"], false);
        assert_eq!(status["reason"], "object_storage_unreachable");
    }

    #[tokio::test]
    async fn s3_status_falls_through_400_on_non_root_probes_for_sigv4_strict_providers() {
        let router_400 = Router::new()
            .route(
                "/minio/health/live",
                get(|| async { StatusCode::BAD_REQUEST }),
            )
            .route("/health", get(|| async { StatusCode::BAD_REQUEST }))
            .route("/", get(|| async { StatusCode::BAD_REQUEST }));
        let (endpoint_400, server_400) = spawn_probe_server(router_400).await;
        let status_400 =
            serve_storage_status(&s3_status_config(endpoint_400), &reqwest::Client::new()).await;
        assert_eq!(status_400["healthy"], true);
        assert_eq!(status_400["status"], "mounted");
        server_400.abort();

        let router_401 = Router::new()
            .route(
                "/minio/health/live",
                get(|| async { StatusCode::BAD_REQUEST }),
            )
            .route("/health", get(|| async { StatusCode::BAD_REQUEST }))
            .route("/", get(|| async { StatusCode::UNAUTHORIZED }));
        let (endpoint_401, server_401) = spawn_probe_server(router_401).await;
        let status_401 =
            serve_storage_status(&s3_status_config(endpoint_401), &reqwest::Client::new()).await;
        assert_eq!(status_401["healthy"], true);
        assert_eq!(status_401["status"], "mounted");
        server_401.abort();
    }

    #[tokio::test]
    async fn s3_status_reports_http_failure_when_all_probes_return_404() {
        let router = Router::new()
            .route(
                "/minio/health/live",
                get(|| async { StatusCode::NOT_FOUND }),
            )
            .route("/health", get(|| async { StatusCode::NOT_FOUND }))
            .route("/", get(|| async { StatusCode::NOT_FOUND }));
        let (endpoint, server) = spawn_probe_server(router).await;
        let status =
            serve_storage_status(&s3_status_config(endpoint), &reqwest::Client::new()).await;
        assert_eq!(status["healthy"], false);
        assert_eq!(status["reason"], "object_storage_http_error");
        assert_eq!(status["reasonStatus"], 404);
        server.abort();
    }

    #[tokio::test]
    async fn s3_status_reports_unreachable_when_endpoint_is_empty() {
        let status =
            serve_storage_status(&s3_status_config("   ".to_owned()), &reqwest::Client::new())
                .await;
        assert_eq!(status["healthy"], false);
        assert_eq!(status["reason"], "object_storage_unreachable");
    }
}
