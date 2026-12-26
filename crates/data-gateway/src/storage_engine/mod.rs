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
use dashmap::DashMap;
use futures_util::StreamExt;
use object_store::aws::AmazonS3Builder;
use object_store::path::Path as ObjectPath;
use object_store::{ObjectStore, PutPayload};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path as StdPath, PathBuf};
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

/// Render a PostgreSQL/server error with its SQLSTATE and detail.
///
/// `tokio_postgres::Error`'s `Display` collapses every server error into the
/// generic `db error` text, which hides RLS/duplicate-key details needed by
/// storage error classifiers and callers.
pub(super) fn pg_error_detail(err: &tokio_postgres::Error) -> String {
    match err.as_db_error() {
        Some(db) => {
            let mut detail = format!("{}: {}", db.code().code(), db.message());
            if let Some(extra) = db.detail().filter(|value| !value.trim().is_empty()) {
                detail.push_str(&format!("; {extra}"));
            }
            if let Some(hint) = db.hint().filter(|value| !value.trim().is_empty()) {
                detail.push_str(&format!("; hint: {hint}"));
            }
            detail
        }
        None => err.to_string(),
    }
}

pub(super) fn map_storage_insert_error(err: &tokio_postgres::Error) -> Response {
    let code = err.as_db_error().map(|db| db.code().code());
    let detail = pg_error_detail(err);
    classify_storage_insert_error(code, &detail)
}

fn classify_storage_insert_error(code: Option<&str>, detail: &str) -> Response {
    if code == Some("23505") || detail.contains("duplicate key") {
        storage_err(
            StatusCode::CONFLICT,
            "Duplicate",
            "The resource already exists",
        )
    } else if code == Some("42501")
        || detail.contains("row-level security")
        || detail.contains("permission denied")
    {
        storage_err(
            StatusCode::FORBIDDEN,
            "Unauthorized",
            "new row violates row-level security policy",
        )
    } else {
        storage_err(StatusCode::BAD_REQUEST, "DatabaseError", detail)
    }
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
            let parsed = supacloud_fs_authority::tenant_env::parse_env_content(&content);
            if let Some(val) = parsed.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()) {
                return Some(val.to_owned());
            }
        }
    }
    None
}

pub(crate) fn image_transform_base_url() -> String {
    read_fallback_env_var("IMAGE_TRANSFORM_URL")
        .unwrap_or_else(|| "http://127.0.0.1:9010".to_owned())
        .trim_end_matches('/')
        .to_owned()
}

#[derive(Debug, Clone)]
pub struct CallerClaims {
    pub role_str: String,
    pub sub: Option<String>,
    pub claims_json: String,
    pub is_service_role: bool,
}

/// RAII guard that unlinks a temporary spool file on drop (including async cancellation).
pub(crate) struct TempSpoolFile(pub PathBuf);

impl Drop for TempSpoolFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Extracts verified JWT claims (`sub`, `role`, full claims JSON) only after verifying
/// the bearer/apikey JWT signature against the active tenant JWKS or configured HS256 secret.
/// Unverified or opaque tokens strictly receive `sub = None` so unverified Base64 payloads
/// can never spoof `auth.uid()` or `invoker_user_id`.
pub fn extract_verified_caller_claims(
    state: &DataGatewayState,
    project_ref: &str,
    role: ApiPrincipalRole,
    headers: &HeaderMap,
) -> CallerClaims {
    let role_str = role.as_claim_str().to_owned();
    let is_service_role = role == ApiPrincipalRole::ServiceRole;
    let candidate = headers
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
        })
        .filter(|t| !t.is_empty() && !t.starts_with("sb_") && t.split('.').count() == 3);

    if let Some(tok) = candidate {
        let mut verified = None;
        if let Ok(tenant) = state.snapshots.resolve_active_tenant(project_ref) {
            if !tenant.jwks_public_keys.is_empty() {
                let structural: Vec<supacloud_runtime_core::jwt::StructuralJwk> = tenant
                    .jwks_public_keys
                    .iter()
                    .map(|k| supacloud_runtime_core::jwt::StructuralJwk {
                        kid: k.kid.clone(),
                        kty: k.kty.clone(),
                        alg: k.alg.clone(),
                        crv: k.crv.clone(),
                        x: k.x.clone(),
                        y: k.y.clone(),
                        n: k.n.clone(),
                        e: k.e.clone(),
                    })
                    .collect();
                verified = state.jwt_verifier.verify_structural_jwks(tok, &structural);
            }
        }
        if verified.is_none() {
            let tenant_jwt_secret = crate::gateway::resolve_tenant_jwt_hs256_secret(
                state.auth_admin.tenants_dir(),
                project_ref,
                state.jwt_secret_fallback.as_deref(),
            );
            if let Some(secret_bytes) = tenant_jwt_secret {
                if let Ok(secret) = std::str::from_utf8(&secret_bytes) {
                    verified = state.jwt_verifier.verify_hs256(tok, Some(secret));
                }
            }
        }

        if let Some(claims) = verified {
            if supacloud_runtime_core::jwt::claims_match_project_ref(&claims, project_ref, false) {
                let sub = claims.sub.clone().filter(|s| !s.is_empty());
                let mut val = serde_json::to_value(&claims).unwrap_or_else(|_| json!({}));
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("role".to_owned(), Value::String(role_str.clone()));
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

    CallerClaims {
        claims_json: json!({ "role": role_str }).to_string(),
        role_str,
        sub: None,
        is_service_role,
    }
}

pub fn validate_bucket_and_key(
    bucket: &str,
    raw_key: Option<&str>,
) -> Result<Option<String>, Response> {
    supacloud_dataplane_core::storage_helpers::validate_storage_bucket_id(bucket)
        .map_err(|m| storage_err(StatusCode::BAD_REQUEST, "InvalidInput", m))?;
    match raw_key {
        None => Ok(None),
        Some(k) => supacloud_dataplane_core::storage_helpers::validate_and_normalize_object_key(k)
            .map(Some)
            .map_err(|m| storage_err(StatusCode::BAD_REQUEST, "InvalidKey", m)),
    }
}

mod compat;
mod download;
pub(crate) mod physical;
mod routes;
mod upload;
mod vector;

pub use compat::{
    legacy_bucket_item, legacy_create_bucket, legacy_default_buckets, legacy_delete_file,
    legacy_delete_filename, legacy_download_file, legacy_get_migration, legacy_list_buckets,
    legacy_list_files, legacy_preview_file, legacy_public_url, legacy_render_public_image,
    legacy_start_migration, legacy_storage_status, legacy_transform_object, legacy_upload_file,
};
pub use download::serve_native_object_download;
pub use physical::checkout_tenant_pool_opt;
pub use routes::handle_native_storage_request;
pub use upload::{
    authorize_object_operation, store_uploaded_file_from_disk, store_uploaded_stream,
};
pub use vector::legacy_vector_operation;

#[cfg(test)]
mod tests {
    use super::*;

    async fn response_json(resp: Response) -> (StatusCode, Value) {
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    #[tokio::test]
    async fn storage_insert_error_maps_rls_and_duplicate_by_sqlstate() {
        let (status, body) = response_json(classify_storage_insert_error(
            Some("42501"),
            "42501: permission denied",
        ))
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "Unauthorized");
        assert!(body["message"]
            .as_str()
            .unwrap()
            .contains("row-level security"));

        let (status, body) = response_json(classify_storage_insert_error(
            Some("23505"),
            "23505: duplicate key value",
        ))
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["error"], "Duplicate");

        let (status, body) = response_json(classify_storage_insert_error(
            Some("42P01"),
            "42P01: relation does not exist",
        ))
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "DatabaseError");
        assert!(body["message"]
            .as_str()
            .unwrap()
            .contains("relation does not exist"));
    }
}
