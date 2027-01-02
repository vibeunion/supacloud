//! Full-Parity Mainline Data-Plane Extensions for `supacloud-standalone`:
//! 1. AWS S3 SigV4-compatible object storage protocol (`/storage/v1/s3/*` and
//!    `/v1/storage/{project_ref}/s3/*`) backed by the shared `cap-std` storage directory
//!    and `storage.buckets` / `storage.objects` tables.
//! 2. Mainline `pgredis` KV/rate-limit (`/internal/v1/cache`, `/internal/v1/ratelimit`,
//!    `/v1/projects/{ref}/ratelimit`) backed by `TenantPostgresBackend::from_pool`.
//! 3. Mainline distributed fencing locks & idempotency keys
//!    (`/v1/projects/{ref}/locks/{acquire,renew,release}`,
//!    `/v1/projects/{ref}/idempotency/{begin,complete,fail}`).
//! 4. Mainline `supacloud-ai-gateway` configuration, usage, project routes, and
//!    Virtual-Key OpenAI/Anthropic-compatible proxy endpoints.

use crate::project_state::{
    extract_raw_token_from_headers_or_query, resolve_standalone_credential, ProjectSecrets,
};
use crate::storage_local::LocalStorageState;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use dashmap::DashMap;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use supacloud_ai_gateway::{
    build_ai_http_client, dispatch_ai_request, AiConfigError, AiDispatchContext, AiEndpointKind,
    AiGatewayEngine, ProjectAiGatewayConfig,
};
use supacloud_data_gateway::locks::{
    AcquireLockInput, DistributedLockPort, IdempotencyBeginInput, IdempotencyCompleteInput,
    IdempotencyFailInput, LockError, ReleaseLockInput, RenewLockInput, TenantPostgresLockStore,
};
use supacloud_data_gateway::pgredis::{
    execute_cache_payload, execute_ratelimit_payload, CustomBackendFactory, PgredisConfig,
    PgredisError, PgredisMetricsCollector, TenantBackendPort, TenantCacheRegistry, TenantL1Options,
    TenantPostgresBackend,
};
use supacloud_data_gateway::storage_security::{
    parse_sigv4_authorization, validate_bucket_name, validate_object_key, verify_sigv4_signature,
};
use supacloud_dataplane_core::storage_helpers::parse_rfc9110_byte_range;
use supacloud_fs_authority::open_confined_root;
use supacloud_runtime_core::rate_limit::TenantGcraRateLimiter;
use supacloud_runtime_core::security::{system_time_to_ms, verify_required_bearer_token};
use uuid::Uuid;

pub struct DataplaneExtState {
    pub secrets: ProjectSecrets,
    pub storage: Arc<LocalStorageState>,
    pub pgredis: Arc<TenantCacheRegistry>,
    pub locks: Arc<TenantPostgresLockStore>,
    pub ai_engine: Arc<AiGatewayEngine>,
    pub rate_limiter: Arc<TenantGcraRateLimiter>,
    pub multipart_uploads: DashMap<String, MultipartSession>,
}

#[derive(Debug, Clone)]
pub struct MultipartSession {
    pub bucket: String,
    pub key: String,
    pub content_type: String,
    pub parts: BTreeMap<u32, (String, Vec<u8>)>,
}

impl DataplaneExtState {
    pub async fn initialize(
        secrets: ProjectSecrets,
        state_dir: &std::path::Path,
        storage: Arc<LocalStorageState>,
    ) -> Result<Self, String> {
        let upgraded = secrets.with_derived_opaque_keys();
        let tenants_dir = state_dir.join("pgredis-tenants");
        fs::create_dir_all(&tenants_dir).map_err(|e| e.to_string())?;
        // Write a regular tenant env marker file so `TenantCacheRegistry::acquire`
        // validates project ownership and delegates to our UDS-backed `custom_factory`.
        let env_file = tenants_dir.join(format!("{}_pgredis.env", upgraded.project_ref));
        let marker_dsn = format!(
            "PGREDIS_DATABASE_URL=postgres://role_{}:local@127.0.0.1:5432/postgres\n",
            upgraded.project_ref
        );
        fs::write(&env_file, marker_dsn).map_err(|e| e.to_string())?;

        let metrics = Arc::new(PgredisMetricsCollector::default());
        let pg_backend = TenantPostgresBackend::from_pool(
            storage.pool.clone(),
            TenantL1Options::default(),
            None,
            metrics,
        )
        .await
        .map_err(|e| format!("failed to initialize pgredis backend: {e}"))?;

        let backend_port: Arc<dyn TenantBackendPort> = pg_backend;
        let factory: CustomBackendFactory =
            Arc::new(move |_pref, _cfg, _l1| Ok(Arc::clone(&backend_port)));

        let pg_cfg = PgredisConfig {
            tenants_dir,
            admin_token: upgraded.control_token.clone(),
            signing_secret: upgraded.jwt_secret.clone(),
            max_tenants: 16,
            connections_per_tenant: 8,
            max_total_connections: None,
            tenant_idle_ms: 600_000,
            max_value_bytes: 1024 * 1024,
            max_keys_per_request: 128,
            max_ttl_ms: 30 * 86_400_000,
            capability_max_ttl_ms: 3_600_000,
            cross_instance_invalidation: false,
            l1: TenantL1Options::default(),
        };
        let pgredis = Arc::new(TenantCacheRegistry::new(pg_cfg, Some(factory)));
        let locks = Arc::new(TenantPostgresLockStore::new(Arc::clone(&pgredis)));

        let ai_http = build_ai_http_client();
        let ai_engine = Arc::new(AiGatewayEngine::from_env_with_state_dir(
            Some(state_dir.join("ai-gateway")),
            ai_http,
        ));
        let rate_limiter = Arc::new(TenantGcraRateLimiter::default());

        Ok(Self {
            secrets: upgraded,
            storage,
            pgredis,
            locks,
            ai_engine,
            rate_limiter,
            multipart_uploads: DashMap::new(),
        })
    }
}

fn require_admin_or_service(headers: &HeaderMap, secrets: &ProjectSecrets) -> Result<(), Response> {
    if verify_required_bearer_token(headers, Some(&secrets.control_token)) {
        return Ok(());
    }
    let raw = extract_raw_token_from_headers_or_query(headers, None);
    let cred = resolve_standalone_credential(raw.as_deref(), secrets).map_err(|msg| {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized", "message": msg })),
        )
            .into_response()
    })?;
    if !cred.is_service_role {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "forbidden", "message": "service_role or control token required" })),
        )
            .into_response());
    }
    Ok(())
}

fn map_pgredis_err(err: PgredisError) -> Response {
    let status = StatusCode::from_u16(err.status_code()).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
    (status, Json(json!({ "error": err.to_string() }))).into_response()
}

fn map_lock_err(err: LockError) -> Response {
    let (status, code) = match &err {
        LockError::Validation(_) => (StatusCode::BAD_REQUEST, "VALIDATION_ERROR"),
        LockError::ProjectNotFound(_) => (StatusCode::NOT_FOUND, "NOT_FOUND"),
        LockError::Unavailable(_) => (StatusCode::SERVICE_UNAVAILABLE, "SERVICE_UNAVAILABLE"),
    };
    (
        status,
        Json(json!({ "code": code, "message": err.to_string() })),
    )
        .into_response()
}

async fn handle_cache(
    State(state): State<Arc<DataplaneExtState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    match execute_cache_payload(&state.pgredis, &state.secrets.project_ref, &body, true).await {
        Ok(raw) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(raw))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        Err(e) => map_pgredis_err(e),
    }
}

async fn handle_ratelimit_internal(
    State(state): State<Arc<DataplaneExtState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    match execute_ratelimit_payload(&state.pgredis, &state.secrets.project_ref, &body).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => map_pgredis_err(e),
    }
}

async fn handle_ratelimit_project(
    State(state): State<Arc<DataplaneExtState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    if project_ref != state.secrets.project_ref
        && project_ref != "local"
        && project_ref != "default"
    {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Project not found" })),
        )
            .into_response();
    }
    match execute_ratelimit_payload(&state.pgredis, &state.secrets.project_ref, &body).await {
        Ok(val) => Json(val).into_response(),
        Err(e) => map_pgredis_err(e),
    }
}

fn now_ms() -> u64 {
    system_time_to_ms(std::time::SystemTime::now())
}

async fn handle_lock_acquire(
    State(state): State<Arc<DataplaneExtState>>,
    Path(_pref): Path<String>,
    headers: HeaderMap,
    Json(input): Json<AcquireLockInput>,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    match state
        .locks
        .acquire(&state.secrets.project_ref, input, now_ms())
        .await
    {
        Ok(res) => Json(res).into_response(),
        Err(e) => map_lock_err(e),
    }
}

async fn handle_lock_renew(
    State(state): State<Arc<DataplaneExtState>>,
    Path(_pref): Path<String>,
    headers: HeaderMap,
    Json(input): Json<RenewLockInput>,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    match state
        .locks
        .renew(&state.secrets.project_ref, input, now_ms())
        .await
    {
        Ok(res) => Json(res).into_response(),
        Err(e) => map_lock_err(e),
    }
}

async fn handle_lock_release(
    State(state): State<Arc<DataplaneExtState>>,
    Path(_pref): Path<String>,
    headers: HeaderMap,
    Json(input): Json<ReleaseLockInput>,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    match state.locks.release(&state.secrets.project_ref, input).await {
        Ok(res) => Json(res).into_response(),
        Err(e) => map_lock_err(e),
    }
}

async fn handle_idem_begin(
    State(state): State<Arc<DataplaneExtState>>,
    Path(_pref): Path<String>,
    headers: HeaderMap,
    Json(input): Json<IdempotencyBeginInput>,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    match state
        .locks
        .begin_idempotency(&state.secrets.project_ref, input, now_ms())
        .await
    {
        Ok(res) => Json(res).into_response(),
        Err(e) => map_lock_err(e),
    }
}

async fn handle_idem_complete(
    State(state): State<Arc<DataplaneExtState>>,
    Path(_pref): Path<String>,
    headers: HeaderMap,
    Json(input): Json<IdempotencyCompleteInput>,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    match state
        .locks
        .complete_idempotency(&state.secrets.project_ref, input)
        .await
    {
        Ok(res) => Json(res).into_response(),
        Err(e) => map_lock_err(e),
    }
}

async fn handle_idem_fail(
    State(state): State<Arc<DataplaneExtState>>,
    Path(_pref): Path<String>,
    headers: HeaderMap,
    Json(input): Json<IdempotencyFailInput>,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    match state
        .locks
        .fail_idempotency(&state.secrets.project_ref, input)
        .await
    {
        Ok(res) => Json(res).into_response(),
        Err(e) => map_lock_err(e),
    }
}

// ---------------------------------------------------------------------------
// Mainline `supacloud-ai-gateway` Endpoints
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AiRollbackBody {
    target_revision: Option<u64>,
}

async fn handle_get_ai_config(
    State(state): State<Arc<DataplaneExtState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    Json(state.ai_engine.registry.redacted_view(&project_ref)).into_response()
}

async fn handle_upsert_ai_config(
    State(state): State<Arc<DataplaneExtState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    Json(cfg): Json<ProjectAiGatewayConfig>,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    if let Err(err) = state.ai_engine.registry.upsert_config(&project_ref, cfg) {
        let status = match err {
            AiConfigError::VirtualKeyCollision { .. } => StatusCode::CONFLICT,
            AiConfigError::RevisionNotFound(_) => StatusCode::NOT_FOUND,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        return (status, Json(json!({ "error": err.to_string() }))).into_response();
    }
    Json(state.ai_engine.registry.redacted_view(&project_ref)).into_response()
}

async fn handle_rollback_ai_config(
    State(state): State<Arc<DataplaneExtState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Option<Json<AiRollbackBody>>,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    let rev = body.and_then(|b| b.target_revision);
    if let Err(err) = state.ai_engine.registry.rollback_config(&project_ref, rev) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": err.to_string() })),
        )
            .into_response();
    }
    Json(state.ai_engine.registry.redacted_view(&project_ref)).into_response()
}

async fn handle_ai_usage_recent(
    State(state): State<Arc<DataplaneExtState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    let events = state
        .ai_engine
        .usage_hub
        .recent_for_project(&project_ref, 100);
    Json(json!({ "events": events })).into_response()
}

async fn handle_ai_models_project(
    State(state): State<Arc<DataplaneExtState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    let data: Vec<Value> = state
        .ai_engine
        .registry
        .get_config(&project_ref)
        .map(|cfg| {
            cfg.routes
                .iter()
                .map(|r| json!({ "id": r.pattern, "object": "model", "owned_by": "supacloud" }))
                .collect()
        })
        .unwrap_or_default();
    Json(json!({ "object": "list", "data": data })).into_response()
}

async fn dispatch_project_ai(
    state: Arc<DataplaneExtState>,
    project_ref: String,
    headers: HeaderMap,
    endpoint: AiEndpointKind,
    body: Bytes,
) -> Response {
    if let Err(resp) = require_admin_or_service(&headers, &state.secrets) {
        return resp;
    }
    dispatch_ai_request(AiDispatchContext {
        engine: &state.ai_engine,
        rate_limiter: state.rate_limiter.as_ref(),
        http: &state.ai_engine.http,
        project_ref: &project_ref,
        virtual_key: None,
        endpoint,
        raw_body: body,
    })
    .await
}

async fn dispatch_vk_ai(
    state: Arc<DataplaneExtState>,
    headers: HeaderMap,
    endpoint: AiEndpointKind,
    body: Bytes,
) -> Response {
    let raw_key = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .or_else(|| headers.get("x-api-key").and_then(|v| v.to_str().ok()))
        .unwrap_or("")
        .trim();
    let Some(resolved) = state
        .ai_engine
        .registry
        .resolve_virtual_key(raw_key, now_ms())
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": { "code": "INVALID_VIRTUAL_KEY", "message": "Invalid or expired AI Virtual Key" } })),
        )
            .into_response();
    };
    dispatch_ai_request(AiDispatchContext {
        engine: &state.ai_engine,
        rate_limiter: state.rate_limiter.as_ref(),
        http: &state.ai_engine.http,
        project_ref: &resolved.project_ref,
        virtual_key: Some(resolved.key),
        endpoint,
        raw_body: body,
    })
    .await
}

async fn handle_vk_ai_models(
    State(state): State<Arc<DataplaneExtState>>,
    headers: HeaderMap,
) -> Response {
    let raw_key = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .or_else(|| headers.get("x-api-key").and_then(|v| v.to_str().ok()))
        .unwrap_or("")
        .trim();
    let Some(resolved) = state
        .ai_engine
        .registry
        .resolve_virtual_key(raw_key, now_ms())
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": { "code": "INVALID_VIRTUAL_KEY", "message": "Invalid Virtual Key" } })),
        )
            .into_response();
    };
    let data: Vec<Value> = state
        .ai_engine
        .registry
        .get_config(&resolved.project_ref)
        .map(|cfg| {
            cfg.routes
                .iter()
                .map(|r| json!({ "id": r.pattern, "object": "model", "owned_by": "supacloud" }))
                .collect()
        })
        .unwrap_or_default();
    Json(json!({ "object": "list", "data": data })).into_response()
}

// ---------------------------------------------------------------------------
// AWS S3 SigV4-Compatible Object Storage Protocol (Shared `cap-std` + PG Meta)
// ---------------------------------------------------------------------------

fn s3_uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let safe = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'~')
            || (!encode_slash && b == b'/');
        if safe {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn canonicalize_query(raw_query: Option<&str>) -> String {
    let Some(q) = raw_query.filter(|s| !s.is_empty()) else {
        return String::new();
    };
    let mut pairs: Vec<(String, String)> = url::form_urlencoded::parse(q.as_bytes())
        .map(|(k, v)| (s3_uri_encode(&k, true), s3_uri_encode(&v, true)))
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

fn s3_xml_error(status: StatusCode, code: &str, message: &str) -> Response {
    let body = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>{}</Code><Message>{}</Message></Error>",
        xml_escape(code),
        xml_escape(message)
    );
    (status, [(header::CONTENT_TYPE, "application/xml")], body).into_response()
}

fn xml_escape(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn resolve_s3_secret_for_key(secrets: &ProjectSecrets, access_key_id: &str) -> Option<String> {
    if let (Ok(env_ak), Ok(env_sk)) = (
        std::env::var("SUPACLOUD_S3_ACCESS_KEY_ID"),
        std::env::var("SUPACLOUD_S3_SECRET_ACCESS_KEY"),
    ) {
        if !env_ak.trim().is_empty() && env_ak.trim() == access_key_id {
            return Some(env_sk);
        }
    }
    let expected_pref = format!("s3_{}", secrets.project_ref);
    if access_key_id == secrets.project_ref
        || access_key_id == expected_pref
        || access_key_id == "local"
        || access_key_id == secrets.publishable_key
    {
        return Some(secrets.secret_key.clone());
    }
    None
}

fn verify_s3_auth(
    secrets: &ProjectSecrets,
    method: &Method,
    uri_path: &str,
    raw_query: Option<&str>,
    headers: &HeaderMap,
    body: &[u8],
) -> Result<(), Response> {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();
    if auth.starts_with("AWS4-HMAC-SHA256") {
        let parsed = parse_sigv4_authorization(auth)
            .map_err(|e| s3_xml_error(StatusCode::FORBIDDEN, "AccessDenied", &e.message))?;
        if parsed.service != "s3" {
            return Err(s3_xml_error(
                StatusCode::FORBIDDEN,
                "AccessDenied",
                "SigV4 service must be s3",
            ));
        }
        let Some(secret_key) = resolve_s3_secret_for_key(secrets, &parsed.access_key_id) else {
            return Err(s3_xml_error(
                StatusCode::FORBIDDEN,
                "InvalidAccessKeyId",
                "Unknown S3 access key",
            ));
        };
        let amz_date = headers
            .get("x-amz-date")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .trim();
        if amz_date.len() < 16 {
            return Err(s3_xml_error(
                StatusCode::FORBIDDEN,
                "AccessDenied",
                "Missing x-amz-date header",
            ));
        }
        let mut canonical_headers = String::new();
        for h in &parsed.signed_headers {
            let val = headers
                .get(h.as_str())
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .trim();
            let collapsed = val.split_whitespace().collect::<Vec<_>>().join(" ");
            canonical_headers.push_str(h);
            canonical_headers.push(':');
            canonical_headers.push_str(&collapsed);
            canonical_headers.push('\n');
        }
        let signed_hdr_str = parsed.signed_headers.join(";");
        let payload_hash = headers
            .get("x-amz-content-sha256")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| hex::encode(Sha256::digest(body)));
        let canonical_req = format!(
            "{}\n{}\n{}\n{}\n{}\n{}",
            method.as_str(),
            s3_uri_encode(uri_path, false),
            canonicalize_query(raw_query),
            canonical_headers,
            signed_hdr_str,
            payload_hash
        );
        let req_hash = hex::encode(Sha256::digest(canonical_req.as_bytes()));
        let scope = format!("{}/{}/s3/aws4_request", parsed.date, parsed.region);
        let string_to_sign = format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{req_hash}");
        if !verify_sigv4_signature(&secret_key, &parsed, &string_to_sign) {
            return Err(s3_xml_error(
                StatusCode::FORBIDDEN,
                "SignatureDoesNotMatch",
                "S3 SigV4 signature mismatch",
            ));
        }
        return Ok(());
    }
    let raw_tok = extract_raw_token_from_headers_or_query(headers, raw_query);
    resolve_standalone_credential(raw_tok.as_deref(), secrets)
        .map(|_| ())
        .map_err(|msg| s3_xml_error(StatusCode::FORBIDDEN, "AccessDenied", &msg))
}

async fn handle_s3_request(
    state: Arc<DataplaneExtState>,
    method: Method,
    uri_path: String,
    raw_query: Option<String>,
    headers: HeaderMap,
    rest: String,
    body: Bytes,
) -> Response {
    let trimmed = rest.trim_matches('/');
    if trimmed == "credentials" && method == Method::GET {
        return Json(json!({
            "project_ref": state.secrets.project_ref,
            "s3_endpoint": "/storage/v1/s3",
            "region": "local",
            "access_key_id": format!("s3_{}", state.secrets.project_ref),
            "storage_type": "standalone-cap-std",
        }))
        .into_response();
    }
    if let Err(resp) = verify_s3_auth(
        &state.secrets,
        &method,
        &uri_path,
        raw_query.as_deref(),
        &headers,
        &body,
    ) {
        return resp;
    }

    let query_map: BTreeMap<String, String> = raw_query
        .as_deref()
        .map(|q| {
            url::form_urlencoded::parse(q.as_bytes())
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect()
        })
        .unwrap_or_default();

    // ListBuckets: GET /storage/v1/s3
    if trimmed.is_empty() && method == Method::GET {
        let Ok(conn) = state.storage.pool.get().await else {
            return s3_xml_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "ServiceUnavailable",
                "db down",
            );
        };
        let rows = conn
            .query(
                "SELECT id, created_at::text FROM storage.buckets ORDER BY id",
                &[],
            )
            .await
            .unwrap_or_default();
        let mut buckets_xml = String::new();
        for r in rows {
            let id: String = r.get(0);
            let ts: String = r.get(1);
            buckets_xml.push_str(&format!(
                "<Bucket><Name>{}</Name><CreationDate>{}</CreationDate></Bucket>",
                xml_escape(&id),
                xml_escape(&ts)
            ));
        }
        let xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListAllMyBucketsResult><Owner><ID>local</ID></Owner><Buckets>{buckets_xml}</Buckets></ListAllMyBucketsResult>"
        );
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/xml")],
            xml,
        )
            .into_response();
    }

    let (bucket, maybe_key) = match trimmed.split_once('/') {
        Some((b, k)) if !k.is_empty() => (b.to_owned(), Some(k.to_owned())),
        Some((b, _)) => (b.to_owned(), None),
        None => (trimmed.to_owned(), None),
    };
    if let Err(e) = validate_bucket_name(&bucket) {
        return s3_xml_error(StatusCode::BAD_REQUEST, "InvalidBucketName", &e.message);
    }

    // Bucket operations
    if maybe_key.is_none() {
        let Ok(conn) = state.storage.pool.get().await else {
            return s3_xml_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "ServiceUnavailable",
                "db down",
            );
        };
        return match method {
            Method::PUT => {
                let _ = conn
                    .execute(
                        "INSERT INTO storage.buckets (id, name, public) VALUES ($1, $1, false) ON CONFLICT (id) DO NOTHING",
                        &[&bucket],
                    )
                    .await;
                let _ = fs::create_dir_all(state.storage.storage_root.join(&bucket));
                StatusCode::OK.into_response()
            }
            Method::HEAD => {
                let exists = conn
                    .query_opt("SELECT 1 FROM storage.buckets WHERE id = $1", &[&bucket])
                    .await
                    .ok()
                    .flatten()
                    .is_some();
                if exists {
                    StatusCode::OK.into_response()
                } else {
                    s3_xml_error(StatusCode::NOT_FOUND, "NoSuchBucket", "Bucket not found")
                }
            }
            Method::DELETE => {
                let _ = conn
                    .execute("DELETE FROM storage.buckets WHERE id = $1", &[&bucket])
                    .await;
                StatusCode::NO_CONTENT.into_response()
            }
            Method::GET => {
                let prefix = query_map.get("prefix").map(String::as_str).unwrap_or("");
                let like_prefix = format!("{prefix}%");
                let rows = conn
                    .query(
                        "SELECT name, COALESCE((metadata->>'size')::bigint, 0), COALESCE(metadata->>'eTag', ''), updated_at::text
                         FROM storage.objects WHERE bucket_id = $1 AND name LIKE $2 ORDER BY name LIMIT 1000",
                        &[&bucket, &like_prefix],
                    )
                    .await
                    .unwrap_or_default();
                let mut contents = String::new();
                for r in &rows {
                    let k: String = r.get(0);
                    let sz: i64 = r.get(1);
                    let etag: String = r.get(2);
                    let ts: String = r.get(3);
                    contents.push_str(&format!(
                        "<Contents><Key>{}</Key><LastModified>{}</LastModified><ETag>&quot;{}&quot;</ETag><Size>{sz}</Size></Contents>",
                        xml_escape(&k),
                        xml_escape(&ts),
                        xml_escape(etag.trim_matches('"'))
                    ));
                }
                let xml = format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListBucketResult><Name>{}</Name><Prefix>{}</Prefix><KeyCount>{}</KeyCount><IsTruncated>false</IsTruncated>{contents}</ListBucketResult>",
                    xml_escape(&bucket),
                    xml_escape(prefix),
                    rows.len()
                );
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/xml")],
                    xml,
                )
                    .into_response()
            }
            _ => s3_xml_error(
                StatusCode::METHOD_NOT_ALLOWED,
                "MethodNotAllowed",
                "Unsupported",
            ),
        };
    }

    let key = maybe_key.unwrap_or_default();
    if let Err(e) = validate_object_key(&key) {
        return s3_xml_error(StatusCode::BAD_REQUEST, "InvalidKey", &e.message);
    }

    // Multipart initiate
    if method == Method::POST && query_map.contains_key("uploads") {
        let upload_id = Uuid::new_v4().simple().to_string();
        let ct = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_owned();
        state.multipart_uploads.insert(
            upload_id.clone(),
            MultipartSession {
                bucket: bucket.clone(),
                key: key.clone(),
                content_type: ct,
                parts: BTreeMap::new(),
            },
        );
        let xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><InitiateMultipartUploadResult><Bucket>{}</Bucket><Key>{}</Key><UploadId>{upload_id}</UploadId></InitiateMultipartUploadResult>",
            xml_escape(&bucket),
            xml_escape(&key)
        );
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/xml")],
            xml,
        )
            .into_response();
    }

    // Multipart part upload
    if method == Method::PUT {
        if let (Some(uid), Some(pnum_str)) =
            (query_map.get("uploadId"), query_map.get("partNumber"))
        {
            let Ok(pnum) = pnum_str.parse::<u32>() else {
                return s3_xml_error(StatusCode::BAD_REQUEST, "InvalidPart", "Bad partNumber");
            };
            let etag = hex::encode(Sha256::digest(&body));
            let Some(mut sess) = state.multipart_uploads.get_mut(uid) else {
                return s3_xml_error(StatusCode::NOT_FOUND, "NoSuchUpload", "Upload not found");
            };
            sess.parts.insert(pnum, (etag.clone(), body.to_vec()));
            let mut resp = StatusCode::OK.into_response();
            if let Ok(hv) = HeaderValue::from_str(&format!("\"{etag}\"")) {
                resp.headers_mut().insert(header::ETAG, hv);
            }
            return resp;
        }
    }

    // Multipart complete / abort
    if let Some(uid) = query_map.get("uploadId") {
        if method == Method::DELETE {
            state.multipart_uploads.remove(uid);
            return StatusCode::NO_CONTENT.into_response();
        }
        if method == Method::POST {
            let Some((_, sess)) = state.multipart_uploads.remove(uid) else {
                return s3_xml_error(StatusCode::NOT_FOUND, "NoSuchUpload", "Upload not found");
            };
            let mut combined = Vec::new();
            for (_, part_bytes) in sess.parts.values() {
                combined.extend_from_slice(part_bytes);
            }
            return match persist_s3_object(
                &state,
                &sess.bucket,
                &sess.key,
                &sess.content_type,
                &combined,
            )
            .await
            {
                Ok(etag) => {
                    let xml = format!(
                        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><CompleteMultipartUploadResult><Bucket>{}</Bucket><Key>{}</Key><ETag>&quot;{etag}&quot;</ETag></CompleteMultipartUploadResult>",
                        xml_escape(&sess.bucket),
                        xml_escape(&sess.key)
                    );
                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "application/xml")],
                        xml,
                    )
                        .into_response()
                }
                Err(resp) => resp,
            };
        }
    }

    match method {
        Method::PUT => {
            let ct = headers
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream");
            match persist_s3_object(&state, &bucket, &key, ct, &body).await {
                Ok(etag) => {
                    let mut resp = StatusCode::OK.into_response();
                    if let Ok(hv) = HeaderValue::from_str(&format!("\"{etag}\"")) {
                        resp.headers_mut().insert(header::ETAG, hv);
                    }
                    resp
                }
                Err(resp) => resp,
            }
        }
        Method::GET | Method::HEAD => {
            let Ok(root) = open_confined_root(&state.storage.storage_root) else {
                return s3_xml_error(StatusCode::NOT_FOUND, "NoSuchKey", "Key not found");
            };
            let rel = PathBuf::from(&bucket).join(&key);
            let Ok(raw) = root.read(&rel) else {
                return s3_xml_error(StatusCode::NOT_FOUND, "NoSuchKey", "Key not found");
            };
            let etag = hex::encode(Sha256::digest(&raw));
            let mut mime = "application/octet-stream".to_owned();
            if let Ok(conn) = state.storage.pool.get().await {
                if let Ok(Some(row)) = conn
                    .query_opt(
                        "SELECT COALESCE(metadata->>'mimetype', 'application/octet-stream') FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                        &[&bucket, &key],
                    )
                    .await
                {
                    mime = row.get(0);
                }
            }
            let total = raw.len() as u64;
            let (status, slice, content_range) = if let Some(rng) = headers
                .get(header::RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(|r| parse_rfc9110_byte_range(r, total))
            {
                let start = rng.0 as usize;
                let end = rng.1 as usize;
                (
                    StatusCode::PARTIAL_CONTENT,
                    raw[start..=end].to_vec(),
                    Some(format!("bytes {start}-{end}/{total}")),
                )
            } else {
                (StatusCode::OK, raw, None)
            };
            let len = slice.len();
            let resp_body = if method == Method::HEAD {
                Body::empty()
            } else {
                Body::from(slice)
            };
            let mut resp = Response::new(resp_body);
            *resp.status_mut() = status;
            if let Ok(hv) = HeaderValue::from_str(&mime) {
                resp.headers_mut().insert(header::CONTENT_TYPE, hv);
            }
            if let Ok(hv) = HeaderValue::from_str(&len.to_string()) {
                resp.headers_mut().insert(header::CONTENT_LENGTH, hv);
            }
            if let Ok(hv) = HeaderValue::from_str(&format!("\"{etag}\"")) {
                resp.headers_mut().insert(header::ETAG, hv);
            }
            if let Some(cr) = content_range {
                if let Ok(hv) = HeaderValue::from_str(&cr) {
                    resp.headers_mut().insert(header::CONTENT_RANGE, hv);
                }
            }
            resp
        }
        Method::DELETE => {
            if let Ok(root) = open_confined_root(&state.storage.storage_root) {
                let _ = root.remove_file(PathBuf::from(&bucket).join(&key));
            }
            if let Ok(conn) = state.storage.pool.get().await {
                let _ = conn
                    .execute(
                        "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                        &[&bucket, &key],
                    )
                    .await;
            }
            StatusCode::NO_CONTENT.into_response()
        }
        _ => s3_xml_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "MethodNotAllowed",
            "Unsupported",
        ),
    }
}

async fn persist_s3_object(
    state: &DataplaneExtState,
    bucket: &str,
    key: &str,
    content_type: &str,
    bytes: &[u8],
) -> Result<String, Response> {
    let conn = state.storage.pool.get().await.map_err(|_| {
        s3_xml_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "ServiceUnavailable",
            "db down",
        )
    })?;
    let _ = conn
        .execute(
            "INSERT INTO storage.buckets (id, name, public) VALUES ($1, $1, false) ON CONFLICT (id) DO NOTHING",
            &[&bucket],
        )
        .await;
    let rel = PathBuf::from(bucket).join(key);
    let abs_dest = state.storage.storage_root.join(&rel);
    if let Some(parent) = abs_dest.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            s3_xml_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "InternalError",
                &e.to_string(),
            )
        })?;
    }
    fs::write(&abs_dest, bytes).map_err(|e| {
        s3_xml_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "InternalError",
            &e.to_string(),
        )
    })?;
    let etag = hex::encode(Sha256::digest(bytes));
    let meta = json!({
        "mimetype": content_type,
        "size": bytes.len(),
        "eTag": etag,
        "cacheControl": "3600",
    });
    let _ = conn
        .execute(
            "INSERT INTO storage.objects (bucket_id, name, metadata)
             VALUES ($1, $2, $3)
             ON CONFLICT (bucket_id, name) DO UPDATE SET metadata = EXCLUDED.metadata, updated_at = now()",
            &[&bucket, &key, &meta],
        )
        .await;
    Ok(etag)
}

async fn s3_root_handler(State(state): State<Arc<DataplaneExtState>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 256 * 1024 * 1024)
        .await
        .unwrap_or_default();
    handle_s3_request(
        state,
        parts.method,
        parts.uri.path().to_owned(),
        parts.uri.query().map(ToOwned::to_owned),
        parts.headers,
        String::new(),
        bytes,
    )
    .await
}

async fn s3_subpath_handler(
    State(state): State<Arc<DataplaneExtState>>,
    Path(rest): Path<String>,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 256 * 1024 * 1024)
        .await
        .unwrap_or_default();
    handle_s3_request(
        state,
        parts.method,
        parts.uri.path().to_owned(),
        parts.uri.query().map(ToOwned::to_owned),
        parts.headers,
        rest,
        bytes,
    )
    .await
}

async fn s3_project_handler(
    State(state): State<Arc<DataplaneExtState>>,
    Path((_pref, rest)): Path<(String, String)>,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 256 * 1024 * 1024)
        .await
        .unwrap_or_default();
    handle_s3_request(
        state,
        parts.method,
        parts.uri.path().to_owned(),
        parts.uri.query().map(ToOwned::to_owned),
        parts.headers,
        rest,
        bytes,
    )
    .await
}

pub fn build_dataplane_ext_router(state: Arc<DataplaneExtState>) -> Router {
    Router::new()
        .route("/internal/v1/cache", post(handle_cache))
        .route("/internal/v1/ratelimit", post(handle_ratelimit_internal))
        .route(
            "/v1/projects/{ref}/ratelimit",
            post(handle_ratelimit_project),
        )
        .route(
            "/v1/projects/{ref}/locks/acquire",
            post(handle_lock_acquire),
        )
        .route("/v1/projects/{ref}/locks/renew", post(handle_lock_renew))
        .route(
            "/v1/projects/{ref}/locks/release",
            post(handle_lock_release),
        )
        .route(
            "/v1/projects/{ref}/idempotency/begin",
            post(handle_idem_begin),
        )
        .route(
            "/v1/projects/{ref}/idempotency/complete",
            post(handle_idem_complete),
        )
        .route(
            "/v1/projects/{ref}/idempotency/fail",
            post(handle_idem_fail),
        )
        .route(
            "/internal/v1/projects/{ref}/ai/config",
            get(handle_get_ai_config).post(handle_upsert_ai_config),
        )
        .route(
            "/internal/v1/projects/{ref}/ai/config/rollback",
            post(handle_rollback_ai_config),
        )
        .route(
            "/internal/v1/projects/{ref}/ai/usage/recent",
            get(handle_ai_usage_recent),
        )
        .route(
            "/ai/v1/projects/{ref}/models",
            get(handle_ai_models_project),
        )
        .route(
            "/ai/v1/projects/{ref}/chat/completions",
            post(
                |State(s): State<Arc<DataplaneExtState>>,
                 Path(p): Path<String>,
                 h: HeaderMap,
                 b: Bytes| {
                    dispatch_project_ai(s, p, h, AiEndpointKind::ChatCompletions, b)
                },
            ),
        )
        .route(
            "/ai/v1/projects/{ref}/responses",
            post(
                |State(s): State<Arc<DataplaneExtState>>,
                 Path(p): Path<String>,
                 h: HeaderMap,
                 b: Bytes| {
                    dispatch_project_ai(s, p, h, AiEndpointKind::Responses, b)
                },
            ),
        )
        .route(
            "/ai/v1/projects/{ref}/messages",
            post(
                |State(s): State<Arc<DataplaneExtState>>,
                 Path(p): Path<String>,
                 h: HeaderMap,
                 b: Bytes| {
                    dispatch_project_ai(s, p, h, AiEndpointKind::Messages, b)
                },
            ),
        )
        .route(
            "/ai/v1/projects/{ref}/embeddings",
            post(
                |State(s): State<Arc<DataplaneExtState>>,
                 Path(p): Path<String>,
                 h: HeaderMap,
                 b: Bytes| {
                    dispatch_project_ai(s, p, h, AiEndpointKind::Embeddings, b)
                },
            ),
        )
        .route("/v1/models", get(handle_vk_ai_models))
        .route(
            "/v1/chat/completions",
            post(
                |State(s): State<Arc<DataplaneExtState>>, h: HeaderMap, b: Bytes| {
                    dispatch_vk_ai(s, h, AiEndpointKind::ChatCompletions, b)
                },
            ),
        )
        .route(
            "/v1/responses",
            post(
                |State(s): State<Arc<DataplaneExtState>>, h: HeaderMap, b: Bytes| {
                    dispatch_vk_ai(s, h, AiEndpointKind::Responses, b)
                },
            ),
        )
        .route(
            "/v1/messages",
            post(
                |State(s): State<Arc<DataplaneExtState>>, h: HeaderMap, b: Bytes| {
                    dispatch_vk_ai(s, h, AiEndpointKind::Messages, b)
                },
            ),
        )
        .route(
            "/v1/embeddings",
            post(
                |State(s): State<Arc<DataplaneExtState>>, h: HeaderMap, b: Bytes| {
                    dispatch_vk_ai(s, h, AiEndpointKind::Embeddings, b)
                },
            ),
        )
        .route(
            "/storage/v1/s3",
            any(s3_root_handler).layer(DefaultBodyLimit::max(256 * 1024 * 1024)),
        )
        .route(
            "/storage/v1/s3/",
            any(s3_root_handler).layer(DefaultBodyLimit::max(256 * 1024 * 1024)),
        )
        .route(
            "/storage/v1/s3/{*rest}",
            any(s3_subpath_handler).layer(DefaultBodyLimit::max(256 * 1024 * 1024)),
        )
        .route(
            "/v1/storage/{project_ref}/s3/{*rest}",
            any(s3_project_handler).layer(DefaultBodyLimit::max(256 * 1024 * 1024)),
        )
        .with_state(state)
}
