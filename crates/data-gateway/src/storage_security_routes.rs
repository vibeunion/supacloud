//! Internal HTTP/UDS endpoints exposing `storage_security` kernels from `data-gateway`.
//!
//! Routes (protected by internal token when configured):
//! - `POST /internal/v1/storage/security/validate-key`
//! - `POST /internal/v1/storage/security/sigv4/verify`
//! - `POST /internal/v1/storage/security/multipart/etag`
//! - `POST /internal/v1/storage/security/media/inspect`

use crate::capability::verify_internal_auth_header;
use crate::server::DataGatewayState;
use crate::storage_security::{
    compute_multipart_composite_etag, inspect_upload_security, parse_sigv4_authorization,
    validate_bucket_name, validate_object_key, verify_sigv4_signature, MultipartPartDescriptor,
};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

fn require_internal_auth(state: &DataGatewayState, headers: &HeaderMap) -> bool {
    let internal_hdr = headers
        .get("x-supacloud-internal-auth")
        .or_else(|| headers.get("x-internal-token"))
        .and_then(|v| v.to_str().ok());
    let auth_hdr = headers.get("authorization").and_then(|v| v.to_str().ok());
    let admin_token = state.pgredis.config.admin_token.as_str();
    if !admin_token.is_empty() && verify_internal_auth_header(internal_hdr, auth_hdr, admin_token) {
        return true;
    }
    if let Some(tok) = state.internal_token.as_deref().filter(|t| !t.is_empty()) {
        return verify_internal_auth_header(internal_hdr, auth_hdr, tok);
    }
    false
}

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "error": "unauthorized", "message": "invalid internal token" })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
pub struct ValidateKeyRequest {
    pub bucket: Option<String>,
    pub object_key: Option<String>,
}

pub async fn handle_validate_storage_key(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Json(req): Json<ValidateKeyRequest>,
) -> Response {
    if !require_internal_auth(&state, &headers) {
        return unauthorized();
    }
    if let Some(bucket) = req.bucket.as_deref() {
        if let Err(err) = validate_bucket_name(bucket) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "valid": false, "error": err })),
            )
                .into_response();
        }
    }
    if let Some(key) = req.object_key.as_deref() {
        if let Err(err) = validate_object_key(key) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "valid": false, "error": err })),
            )
                .into_response();
        }
    }
    (StatusCode::OK, Json(json!({ "valid": true }))).into_response()
}

#[derive(Debug, Deserialize)]
pub struct VerifySigV4Request {
    pub authorization: String,
    pub secret_key: String,
    pub string_to_sign: String,
}

pub async fn handle_verify_sigv4(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Json(req): Json<VerifySigV4Request>,
) -> Response {
    if !require_internal_auth(&state, &headers) {
        return unauthorized();
    }
    let parsed = match parse_sigv4_authorization(&req.authorization) {
        Ok(p) => p,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "valid": false, "error": err })),
            )
                .into_response();
        }
    };
    let valid = verify_sigv4_signature(&req.secret_key, &parsed, &req.string_to_sign);
    let status = if valid {
        StatusCode::OK
    } else {
        StatusCode::FORBIDDEN
    };
    (
        status,
        Json(json!({
            "valid": valid,
            "access_key_id": parsed.access_key_id,
            "region": parsed.region,
            "service": parsed.service,
            "date": parsed.date,
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
pub struct MultipartEtagRequest {
    pub parts: Vec<MultipartPartDescriptor>,
}

pub async fn handle_multipart_etag(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Json(req): Json<MultipartEtagRequest>,
) -> Response {
    if !require_internal_auth(&state, &headers) {
        return unauthorized();
    }
    match compute_multipart_composite_etag(&req.parts) {
        Ok(etag) => (
            StatusCode::OK,
            Json(json!({ "valid": true, "etag": etag, "part_count": req.parts.len() })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "valid": false, "error": err })),
        )
            .into_response(),
    }
}

#[derive(Debug, Deserialize)]
pub struct MediaInspectRequest {
    pub declared_mime: String,
    pub sample_base64: String,
}

pub async fn handle_media_inspect(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Json(req): Json<MediaInspectRequest>,
) -> Response {
    if !require_internal_auth(&state, &headers) {
        return unauthorized();
    }
    let sample = match BASE64_STANDARD.decode(req.sample_base64.trim()) {
        Ok(bytes) => bytes,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_base64", "message": err.to_string() })),
            )
                .into_response();
        }
    };
    let report = inspect_upload_security(&req.declared_mime, &sample);
    (StatusCode::OK, Json(report)).into_response()
}
