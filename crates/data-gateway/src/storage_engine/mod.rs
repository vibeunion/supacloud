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

mod download;
mod physical;
mod routes;
mod upload;

pub use download::serve_native_object_download;
pub use routes::handle_native_storage_request;
pub use upload::{
    authorize_object_operation, store_uploaded_file_from_disk, store_uploaded_stream,
};
