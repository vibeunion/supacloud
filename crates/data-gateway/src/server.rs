use crate::capability::{
    is_valid_project_ref, verify_internal_auth_header, verify_pgredis_capability,
    verify_platform_capability, PgredisCapabilityScope,
};
use crate::gateway::{
    authenticate_credential, current_epoch_ms, enforce_storage_object_quota, format_sse_tail_frame,
    is_background_invocation, BackgroundQueueItem, BackgroundQueuePort, DataGatewayError,
    DevSessionRegistry, RegisterDevSessionInput, SnapshotRegistry, TailTelemetryEvent,
    TelemetryHub,
};
use crate::locks::{
    AcquireLockInput, DistributedLockPort, IdempotencyBeginInput, IdempotencyCompleteInput,
    IdempotencyFailInput, LockError, ReleaseLockInput, RenewLockInput,
};
use crate::pgredis::{
    execute_cache_payload, execute_ratelimit_payload, PgredisError, TenantCacheRegistry,
    PGREDIS_NAMESPACE,
};
use axum::{
    body::Body,
    extract::{Path, Query, RawQuery, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, delete, get, post},
    Json, Router,
};
use bytes::Bytes;
use futures_util::{stream, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::{Duration, Instant};
use supacloud_contracts::ApiPrincipalRole;
use supacloud_runtime_core::{health_payload, BoundaryManifest};
use tower_http::trace::TraceLayer;
use uuid::Uuid;

pub const DATA_GATEWAY_ROUTES: &[&str] = &[
    "GET /health",
    "GET /healthcheck",
    "GET /manifest",
    "POST /internal/snapshot/reload",
    "GET /internal/projects/:ref/slo-window",
    "POST /internal/v1/cache",
    "POST /internal/v1/ratelimit",
    "GET /internal/v1/admin/status",
    "GET /internal/v1/admin/metrics",
    "GET /internal/v1/admin/projects/:ref/status",
    "POST /internal/v1/admin/projects/:ref/refresh",
    "POST /internal/v1/admin/cache",
    "POST /internal/v1/admin/ratelimit",
    "POST /v1/projects/:ref/locks/acquire",
    "POST /v1/projects/:ref/locks/renew",
    "POST /v1/projects/:ref/locks/release",
    "POST /v1/projects/:ref/idempotency/begin",
    "POST /v1/projects/:ref/idempotency/complete",
    "POST /v1/projects/:ref/idempotency/fail",
    "GET /v1/projects/:ref/tail",
    "POST /v1/projects/:ref/dev-sessions",
    "POST /v1/projects/:ref/dev-sessions/:session_id/heartbeat",
    "DELETE /v1/projects/:ref/dev-sessions/:session_id",
    "ANY /functions/v1/:slug",
    "ANY /functions/v1/:slug/*rest",
    "ANY /storage/v1",
    "ANY /storage/v1/",
    "ANY /storage/v1/*rest",
];

pub struct DataGatewayState {
    pub snapshots: Arc<SnapshotRegistry>,
    pub queue: Arc<dyn BackgroundQueuePort>,
    pub telemetry: Arc<TelemetryHub>,
    pub dev_sessions: Arc<DevSessionRegistry>,
    pub pgredis: Arc<TenantCacheRegistry>,
    pub locks: Arc<dyn DistributedLockPort>,
    pub worker_supervisor_url: String,
    pub storage_upstream_url: String,
    pub jwt_secret_fallback: Option<Vec<u8>>,
    pub internal_token: Option<String>,
    pub platform_capability_secret: Option<String>,
    pub http: reqwest::Client,
}

#[derive(Debug, Deserialize)]
pub struct TailQuery {
    pub slug: Option<String>,
    pub min_status: Option<u16>,
}

pub fn build_data_gateway_router(state: Arc<DataGatewayState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/healthcheck", get(health))
        .route("/manifest", get(manifest))
        .route("/internal/snapshot/reload", post(reload_snapshot))
        .route("/internal/projects/{ref}/slo-window", get(get_slo_window))
        .route("/internal/v1/cache", post(handle_pgredis_cache))
        .route("/internal/v1/ratelimit", post(handle_pgredis_ratelimit))
        .route(
            "/internal/v1/admin/status",
            get(handle_pgredis_admin_status),
        )
        .route(
            "/internal/v1/admin/metrics",
            get(handle_pgredis_admin_metrics),
        )
        .route(
            "/internal/v1/admin/projects/{ref}/status",
            get(handle_pgredis_admin_project_status),
        )
        .route(
            "/internal/v1/admin/projects/{ref}/refresh",
            post(handle_pgredis_admin_project_refresh),
        )
        .route("/internal/v1/admin/cache", post(handle_pgredis_admin_cache))
        .route(
            "/internal/v1/admin/ratelimit",
            post(handle_pgredis_admin_ratelimit),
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
            post(handle_idempotency_begin),
        )
        .route(
            "/v1/projects/{ref}/idempotency/complete",
            post(handle_idempotency_complete),
        )
        .route(
            "/v1/projects/{ref}/idempotency/fail",
            post(handle_idempotency_fail),
        )
        .route("/v1/projects/{ref}/tail", get(stream_tail))
        .route("/v1/projects/{ref}/dev-sessions", post(create_dev_session))
        .route(
            "/v1/projects/{ref}/dev-sessions/{session_id}/heartbeat",
            post(heartbeat_dev_session),
        )
        .route(
            "/v1/projects/{ref}/dev-sessions/{session_id}",
            delete(revoke_dev_session),
        )
        .route("/functions/v1/{slug}", any(dispatch_function_root))
        .route(
            "/functions/v1/{slug}/{*rest}",
            any(dispatch_function_subpath),
        )
        .route("/storage/v1", any(proxy_storage_root))
        .route("/storage/v1/", any(proxy_storage_root))
        .route("/storage/v1/{*rest}", any(proxy_storage))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

fn pgredis_extension_policy() -> Value {
    json!({
        "required": [],
        "recommended": ["pg_stat_statements", "pg_cron"],
        "optional": ["pg_ivm"],
    })
}

async fn health(State(state): State<Arc<DataGatewayState>>) -> impl IntoResponse {
    let mut base = serde_json::to_value(health_payload(
        "supacloud-data-gateway/rust",
        env!("CARGO_PKG_VERSION"),
    ))
    .unwrap_or_else(|_| json!({ "status": "ok", "service": "supacloud-data-gateway/rust" }));
    let active_tenants = state.pgredis.active_count().await;
    if let Some(obj) = base.as_object_mut() {
        obj.insert("ok".to_owned(), Value::Bool(true));
        obj.insert("l1".to_owned(), Value::Bool(true));
        obj.insert("queue".to_owned(), Value::Bool(false));
        obj.insert("rateLimit".to_owned(), Value::Bool(false));
        obj.insert("appRateLimitPrimitives".to_owned(), Value::Bool(true));
        obj.insert("locksAndIdempotency".to_owned(), Value::Bool(true));
        obj.insert("extensions".to_owned(), pgredis_extension_policy());
        obj.insert("activeTenants".to_owned(), json!(active_tenants));
    }
    (StatusCode::OK, Json(base))
}

async fn manifest() -> impl IntoResponse {
    let mut m = BoundaryManifest::new("data-gateway", env!("CARGO_PKG_VERSION"), "axum-tower");
    m.capabilities.extend([
        "signed-snapshot-auth".to_owned(),
        "opaque-sb-key-direct".to_owned(),
        "background-pgmq-admission".to_owned(),
        "realtime-invocation-tail".to_owned(),
        "ssh-free-dev-remote".to_owned(),
        "pgredis-l1-l2-kv-ratelimit".to_owned(),
        "distributed-locks-fencing-idempotency".to_owned(),
    ]);
    m.routes
        .extend(DATA_GATEWAY_ROUTES.iter().map(|r| (*r).to_owned()));
    Json(m)
}

fn map_pgredis_err(err: PgredisError) -> Response {
    let status = StatusCode::from_u16(err.status_code()).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
    (status, Json(json!({ "error": err.to_string() }))).into_response()
}

fn raw_json_bytes_response(bytes: Bytes) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(axum::http::header::CONTENT_TYPE, "application/json")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn verify_pgredis_admin(state: &DataGatewayState, headers: &HeaderMap) -> bool {
    let internal_hdr = headers
        .get("x-supacloud-internal-auth")
        .and_then(|v| v.to_str().ok());
    let auth_hdr = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    if !state.pgredis.config.admin_token.is_empty()
        && verify_internal_auth_header(internal_hdr, auth_hdr, &state.pgredis.config.admin_token)
    {
        return true;
    }
    if let Some(ref fallback) = state.internal_token {
        if verify_internal_auth_header(internal_hdr, auth_hdr, fallback) {
            return true;
        }
    }
    false
}

fn extract_pgredis_capability_project(
    state: &DataGatewayState,
    headers: &HeaderMap,
    required_scope: PgredisCapabilityScope,
) -> Result<String, Response> {
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    let claims = verify_pgredis_capability(
        bearer,
        &state.pgredis.config.signing_secret,
        current_epoch_ms(),
        state.pgredis.config.capability_max_ttl_ms,
    )
    .map_err(|_| {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response()
    })?;
    if !claims.scope.allows(required_scope) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response());
    }
    Ok(claims.project_ref)
}

async fn handle_pgredis_cache(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let project_ref =
        match extract_pgredis_capability_project(&state, &headers, PgredisCapabilityScope::Cache) {
            Ok(p) => p,
            Err(resp) => return resp,
        };
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Invalid cache request" })),
            )
                .into_response()
        }
    };
    match execute_cache_payload(&state.pgredis, &project_ref, &parsed, false).await {
        Ok(raw) => raw_json_bytes_response(raw),
        Err(err) => map_pgredis_err(err),
    }
}

async fn handle_pgredis_ratelimit(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let project_ref = match extract_pgredis_capability_project(
        &state,
        &headers,
        PgredisCapabilityScope::Ratelimit,
    ) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Invalid cache request" })),
            )
                .into_response()
        }
    };
    match execute_ratelimit_payload(&state.pgredis, &project_ref, &parsed).await {
        Ok(val) => (StatusCode::OK, Json(val)).into_response(),
        Err(err) => map_pgredis_err(err),
    }
}

async fn handle_pgredis_admin_status(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    let snap = state.pgredis.snapshot().await;
    let mut payload = serde_json::to_value(&snap).unwrap_or_else(|_| json!({}));
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("ok".to_owned(), Value::Bool(true));
        obj.insert(
            "service".to_owned(),
            Value::String("pgredis-runtime".to_owned()),
        );
        obj.insert(
            "engine".to_owned(),
            Value::String("supacloud-data-gateway/rust".to_owned()),
        );
        obj.insert(
            "namespace".to_owned(),
            Value::String(PGREDIS_NAMESPACE.to_owned()),
        );
        obj.insert("queue".to_owned(), Value::Bool(false));
        obj.insert("rateLimit".to_owned(), Value::Bool(false));
        obj.insert("appRateLimitPrimitives".to_owned(), Value::Bool(true));
        obj.insert("extensions".to_owned(), pgredis_extension_policy());
    }
    (StatusCode::OK, Json(payload)).into_response()
}

async fn handle_pgredis_admin_metrics(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    let snap = state.pgredis.snapshot().await;
    let (in_flight, limit) = state
        .pgredis
        .budget
        .as_ref()
        .map_or((0, 0), |b| (b.in_flight(), b.limit));
    let body = state.pgredis.metrics.render_prometheus(
        &snap,
        state.pgredis.config.cross_instance_invalidation,
        in_flight,
        limit,
    );
    Response::builder()
        .status(StatusCode::OK)
        .header(
            axum::http::header::CONTENT_TYPE,
            "text/plain; version=0.0.4",
        )
        .body(Body::from(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn handle_pgredis_admin_project_status(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    if !is_valid_project_ref(&project_ref) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid cache request" })),
        )
            .into_response();
    }
    match state.pgredis.project_status(&project_ref).await {
        Ok(st) => (StatusCode::OK, Json(st)).into_response(),
        Err(err) => map_pgredis_err(err),
    }
}

async fn handle_pgredis_admin_project_refresh(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    if !is_valid_project_ref(&project_ref) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid cache request" })),
        )
            .into_response();
    }
    if let Err(err) = state.pgredis.acquire(&project_ref).await {
        return map_pgredis_err(err);
    }
    match state.pgredis.project_status(&project_ref).await {
        Ok(st) => (StatusCode::OK, Json(st)).into_response(),
        Err(err) => map_pgredis_err(err),
    }
}

async fn handle_pgredis_admin_cache(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Invalid cache request" })),
            )
                .into_response()
        }
    };
    let Some(project_ref) = parsed
        .as_object()
        .and_then(|o| o.get("projectRef"))
        .and_then(Value::as_str)
        .filter(|r| is_valid_project_ref(r))
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid cache request" })),
        )
            .into_response();
    };
    match execute_cache_payload(&state.pgredis, project_ref, &parsed, true).await {
        Ok(raw) => raw_json_bytes_response(raw),
        Err(err) => map_pgredis_err(err),
    }
}

async fn handle_pgredis_admin_ratelimit(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Invalid cache request" })),
            )
                .into_response()
        }
    };
    let Some(project_ref) = parsed
        .as_object()
        .and_then(|o| o.get("projectRef"))
        .and_then(Value::as_str)
        .filter(|r| is_valid_project_ref(r))
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Invalid cache request" })),
        )
            .into_response();
    };
    match execute_ratelimit_payload(&state.pgredis, project_ref, &parsed).await {
        Ok(val) => (StatusCode::OK, Json(val)).into_response(),
        Err(err) => map_pgredis_err(err),
    }
}

fn authorize_project_locks(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    now_ms: u64,
) -> Result<(), Response> {
    if !is_valid_project_ref(project_ref) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "code": "VALIDATION_ERROR",
                "message": "Invalid project reference",
                "error": "Invalid project reference",
            })),
        )
            .into_response());
    }

    if let Some(cap_token) = headers
        .get("x-supacloud-capability")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let secret = state.platform_capability_secret.as_deref().unwrap_or("");
        return match verify_platform_capability(
            cap_token,
            secret,
            Some(project_ref),
            "locks",
            now_ms,
        ) {
            Ok(_) => Ok(()),
            Err(err) => Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "code": "UNAUTHORIZED",
                    "message": err,
                    "error": err,
                })),
            )
                .into_response()),
        };
    }

    if verify_pgredis_admin(state, headers) {
        return Ok(());
    }

    let raw_cred = extract_raw_credential(headers).unwrap_or("");
    if raw_cred.is_empty() {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "code": "UNAUTHORIZED",
                "message": "Authentication required",
                "error": "Authentication required",
            })),
        )
            .into_response());
    }
    let tenant = state
        .snapshots
        .resolve_active_tenant(project_ref)
        .map_err(map_gateway_err)?;
    let role = authenticate_credential(
        &tenant,
        raw_cred,
        state.jwt_secret_fallback.as_deref(),
        now_ms,
    )
    .map_err(map_gateway_err)?;
    if role != ApiPrincipalRole::ServiceRole {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "code": "FORBIDDEN",
                "message": "Service role or platform capability required for distributed locks",
                "error": "Service role or platform capability required for distributed locks",
            })),
        )
            .into_response());
    }
    Ok(())
}

fn map_lock_err(err: LockError) -> Response {
    let (status, code) = match &err {
        LockError::Validation(_) => (StatusCode::BAD_REQUEST, "VALIDATION_ERROR"),
        LockError::ProjectNotFound(_) => (StatusCode::NOT_FOUND, "NOT_FOUND"),
        LockError::Unavailable(_) => (StatusCode::SERVICE_UNAVAILABLE, "SERVICE_UNAVAILABLE"),
    };
    let msg = err.to_string();
    (
        status,
        Json(json!({
            "code": code,
            "message": msg,
            "error": msg,
        })),
    )
        .into_response()
}

async fn handle_lock_acquire(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<AcquireLockInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state.locks.acquire(&project_ref, input, now_ms).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}

async fn handle_lock_renew(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<RenewLockInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state.locks.renew(&project_ref, input, now_ms).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}

async fn handle_lock_release(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<ReleaseLockInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state.locks.release(&project_ref, input).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}

async fn handle_idempotency_begin(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<IdempotencyBeginInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state
        .locks
        .begin_idempotency(&project_ref, input, now_ms)
        .await
    {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}

async fn handle_idempotency_complete(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<IdempotencyCompleteInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state.locks.complete_idempotency(&project_ref, input).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}

async fn handle_idempotency_fail(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(input): Json<IdempotencyFailInput>,
) -> Response {
    let now_ms = current_epoch_ms();
    if let Err(resp) = authorize_project_locks(&state, &headers, &project_ref, now_ms) {
        return resp;
    }
    match state.locks.fail_idempotency(&project_ref, input).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => map_lock_err(err),
    }
}

fn map_gateway_err(err: DataGatewayError) -> Response {
    let (status, code) = match &err {
        DataGatewayError::MaintenanceQuiesced => (
            StatusCode::SERVICE_UNAVAILABLE,
            "MAINTENANCE_CUTOVER_IN_PROGRESS",
        ),
        DataGatewayError::TenantUnavailable(_) => (StatusCode::NOT_FOUND, "PROJECT_UNAVAILABLE"),
        DataGatewayError::Unauthorized(_) => (StatusCode::UNAUTHORIZED, "UNAUTHORIZED"),
        DataGatewayError::PayloadTooLarge { .. } => {
            (StatusCode::PAYLOAD_TOO_LARGE, "PAYLOAD_TOO_LARGE")
        }
        DataGatewayError::DevSessionRejected(_) => {
            (StatusCode::BAD_REQUEST, "DEV_SESSION_REJECTED")
        }
        DataGatewayError::Upstream(_) => (StatusCode::BAD_GATEWAY, "UPSTREAM_ERROR"),
    };
    (
        status,
        Json(json!({ "error_code": code, "message": err.to_string() })),
    )
        .into_response()
}

const HOP_BY_HOP_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

fn is_hop_by_hop_header(name: &str) -> bool {
    HOP_BY_HOP_HEADERS.contains(&name)
}

fn apply_forward_request_headers(
    builder: reqwest::RequestBuilder,
    headers: &HeaderMap,
    project_ref: &str,
    role: &str,
    request_id: &str,
) -> reqwest::RequestBuilder {
    let mut outbound = builder;
    for (name, value) in headers {
        let lower = name.as_str().to_ascii_lowercase();
        if is_hop_by_hop_header(&lower)
            || matches!(
                lower.as_str(),
                "x-project-ref"
                    | "x-supacloud-project-ref"
                    | "x-supacloud-role"
                    | "x-supacloud-request-id"
            )
        {
            continue;
        }
        if let (Ok(n), Ok(v)) = (
            reqwest::header::HeaderName::from_bytes(name.as_str().as_bytes()),
            reqwest::header::HeaderValue::from_bytes(value.as_bytes()),
        ) {
            outbound = outbound.header(n, v);
        }
    }
    outbound
        .header("x-project-ref", project_ref)
        .header("x-supacloud-project-ref", project_ref)
        .header("x-supacloud-role", role)
        .header("x-supacloud-request-id", request_id)
}

fn copy_upstream_response_headers(upstream: &reqwest::header::HeaderMap, out: &mut Response) {
    for (name, value) in upstream {
        let lower = name.as_str().to_ascii_lowercase();
        if is_hop_by_hop_header(&lower) {
            continue;
        }
        if let (Ok(n), Ok(v)) = (
            HeaderName::from_bytes(name.as_str().as_bytes()),
            HeaderValue::from_bytes(value.as_bytes()),
        ) {
            out.headers_mut().insert(n, v);
        }
    }
}

fn resolve_project_ref_header(headers: &HeaderMap) -> Result<String, DataGatewayError> {
    if let Some(explicit) = headers
        .get("x-supacloud-project-ref")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.trim().is_empty())
    {
        return Ok(explicit.trim().to_owned());
    }
    if let Some(host) = headers.get("host").and_then(|v| v.to_str().ok()) {
        if let Some((subdomain, _)) = host.split_once('.') {
            if supacloud_contracts::is_operational_project_ref(subdomain) {
                return Ok(subdomain.to_owned());
            }
        }
    }
    Err(DataGatewayError::TenantUnavailable(
        "missing project reference".to_owned(),
    ))
}

fn extract_raw_credential(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("apikey")
        .and_then(|v| v.to_str().ok())
        .or_else(|| {
            headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.strip_prefix("Bearer "))
        })
}

async fn reload_snapshot(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    if let Some(expected) = &state.internal_token {
        let ok = verify_internal_auth_header(
            headers
                .get("x-supacloud-internal-auth")
                .and_then(|v| v.to_str().ok()),
            headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok()),
            expected,
        );
        if !ok {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({"error": "UNAUTHORIZED"})),
            )
                .into_response();
        }
    }
    match state.snapshots.reload_from_disk() {
        Ok(generation) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "generation": generation })),
        )
            .into_response(),
        Err(message) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "message": message })),
        )
            .into_response(),
    }
}

async fn get_slo_window(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
) -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(state.telemetry.slo_snapshot(&project_ref)),
    )
}

async fn stream_tail(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    Query(query): Query<TailQuery>,
) -> Response {
    let slug_filter = query.slug.clone();
    let min_status = query.min_status;
    let receiver = state.telemetry.subscribe();
    let recent =
        state
            .telemetry
            .recent_for_project(&project_ref, slug_filter.as_deref(), min_status);
    let initial = stream::iter(
        recent
            .into_iter()
            .map(|ev| Ok::<Bytes, Infallible>(Bytes::from(format_sse_tail_frame(&ev)))),
    );
    let live = stream::unfold(
        (receiver, project_ref, slug_filter, min_status),
        |(mut receiver, project_ref, slug_filter, min_status)| async move {
            loop {
                match tokio::time::timeout(Duration::from_secs(15), receiver.recv()).await {
                    Ok(Ok(ev)) => {
                        let matches = ev.project_ref == project_ref
                            && slug_filter
                                .as_deref()
                                .is_none_or(|slug| ev.function_slug == slug)
                            && min_status.is_none_or(|code| ev.status >= code);
                        if matches {
                            return Some((
                                Ok::<Bytes, Infallible>(Bytes::from(format_sse_tail_frame(&ev))),
                                (receiver, project_ref, slug_filter, min_status),
                            ));
                        }
                    }
                    Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
                    Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => return None,
                    Err(_) => {
                        return Some((
                            Ok::<Bytes, Infallible>(Bytes::from_static(b": keep-alive\n\n")),
                            (receiver, project_ref, slug_filter, min_status),
                        ));
                    }
                }
            }
        },
    );
    let body = Body::from_stream(initial.chain(live));
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream; charset=utf-8")
        .header("cache-control", "no-cache")
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn create_dev_session(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    Json(input): Json<RegisterDevSessionInput>,
) -> Response {
    match state
        .dev_sessions
        .register(&project_ref, input, current_epoch_ms())
    {
        Ok(session) => (StatusCode::CREATED, Json(session)).into_response(),
        Err(err) => map_gateway_err(err),
    }
}

async fn heartbeat_dev_session(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, session_id)): Path<(String, String)>,
) -> Response {
    match state
        .dev_sessions
        .heartbeat(&project_ref, &session_id, 900, current_epoch_ms())
    {
        Some(session) => (StatusCode::OK, Json(session)).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error_code": "DEV_SESSION_EXPIRED_OR_NOT_FOUND" })),
        )
            .into_response(),
    }
}

async fn revoke_dev_session(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, session_id)): Path<(String, String)>,
) -> Response {
    let removed = state.dev_sessions.revoke(&project_ref, &session_id);
    (StatusCode::OK, Json(json!({ "revoked": removed }))).into_response()
}

async fn dispatch_function_root(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    Path(slug): Path<String>,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    handle_function_dispatch(state, method, headers, slug, "/".to_owned(), query, body).await
}

async fn dispatch_function_subpath(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    Path((slug, rest)): Path<(String, String)>,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    handle_function_dispatch(
        state,
        method,
        headers,
        slug,
        format!("/{rest}"),
        query,
        body,
    )
    .await
}

async fn handle_function_dispatch(
    state: Arc<DataGatewayState>,
    method: Method,
    headers: HeaderMap,
    slug: String,
    subpath: String,
    query: Option<String>,
    body: Bytes,
) -> Response {
    let started = Instant::now();
    let now = current_epoch_ms();
    let request_id = Uuid::new_v4().to_string();

    let project_ref = match resolve_project_ref_header(&headers) {
        Ok(r) => r,
        Err(err) => return map_gateway_err(err),
    };
    let tenant = match state.snapshots.resolve_active_tenant(&project_ref) {
        Ok(t) => t,
        Err(err) => return map_gateway_err(err),
    };
    if method == Method::OPTIONS {
        return build_cors_preflight_response(&headers);
    }
    let raw_cred = extract_raw_credential(&headers).unwrap_or("");
    let role =
        match authenticate_credential(&tenant, raw_cred, state.jwt_secret_fallback.as_deref(), now)
        {
            Ok(r) => r,
            Err(err) => return map_gateway_err(err),
        };

    let query_suffix = query
        .as_deref()
        .filter(|q| !q.is_empty())
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let path_with_query = format!("{subpath}{query_suffix}");

    if is_background_invocation(&tenant, &slug, &subpath) {
        let task_id = Uuid::new_v4().to_string();
        let payload_utf8 = String::from_utf8_lossy(&body).into_owned();
        let item = BackgroundQueueItem {
            task_id: task_id.clone(),
            project_ref: project_ref.clone(),
            function_slug: slug.clone(),
            method: method.as_str().to_owned(),
            path: path_with_query.clone(),
            role: role.as_claim_str().to_owned(),
            enqueued_at_ms: now,
        };
        match state
            .queue
            .enqueue_background_invocation(item, payload_utf8)
            .await
        {
            Ok(id) => {
                state.telemetry.record(
                    TailTelemetryEvent {
                        request_id: request_id.clone(),
                        project_ref,
                        function_slug: slug,
                        method: method.as_str().to_owned(),
                        path: subpath,
                        status: 202,
                        duration_ms: started.elapsed().as_millis() as u64,
                        background_queued: true,
                        dev_session_routed: false,
                        timestamp_ms: now,
                    },
                    false,
                );
                return (
                    StatusCode::ACCEPTED,
                    Json(json!({
                        "accepted": true,
                        "task_id": id,
                        "request_id": request_id,
                    })),
                )
                    .into_response();
            }
            Err(err) => return map_gateway_err(err),
        }
    }

    // Check SSH-free `dev --remote` ephemeral session override
    let dev_override = headers
        .get("x-supacloud-dev-session")
        .and_then(|v| v.to_str().ok())
        .and_then(|sid| {
            state
                .dev_sessions
                .resolve_session(&project_ref, sid, &slug, now)
        });

    let dev_routed = dev_override.is_some();
    let target_url = if let Some(dev) = dev_override {
        format!(
            "{}/functions/v1/{}{}",
            dev.upstream_origin.trim_end_matches('/'),
            slug,
            path_with_query
        )
    } else {
        format!(
            "{}/dispatch/{}/{}{}",
            state.worker_supervisor_url.trim_end_matches('/'),
            project_ref,
            slug,
            path_with_query
        )
    };

    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::POST);
    let outbound = apply_forward_request_headers(
        state.http.request(req_method, &target_url),
        &headers,
        &project_ref,
        role.as_claim_str(),
        &request_id,
    )
    .body(body.to_vec());
    let upstream_res = outbound.send().await;

    match upstream_res {
        Ok(resp) => {
            let status_u16 = resp.status().as_u16();
            let resp_headers = resp.headers().clone();
            let crashed = resp_headers.get("x-supacloud-worker-crashed").is_some();
            let resp_bytes = resp.bytes().await.unwrap_or_default();
            state.telemetry.record(
                TailTelemetryEvent {
                    request_id,
                    project_ref,
                    function_slug: slug,
                    method: method.as_str().to_owned(),
                    path: subpath,
                    status: status_u16,
                    duration_ms: started.elapsed().as_millis() as u64,
                    background_queued: false,
                    dev_session_routed: dev_routed,
                    timestamp_ms: now,
                },
                crashed,
            );
            let mut out = (
                StatusCode::from_u16(status_u16).unwrap_or(StatusCode::BAD_GATEWAY),
                resp_bytes,
            )
                .into_response();
            copy_upstream_response_headers(&resp_headers, &mut out);
            out
        }
        Err(err) => {
            state.telemetry.record(
                TailTelemetryEvent {
                    request_id,
                    project_ref,
                    function_slug: slug,
                    method: method.as_str().to_owned(),
                    path: subpath,
                    status: 502,
                    duration_ms: started.elapsed().as_millis() as u64,
                    background_queued: false,
                    dev_session_routed: dev_routed,
                    timestamp_ms: now,
                },
                true,
            );
            map_gateway_err(DataGatewayError::Upstream(err.to_string()))
        }
    }
}

const DEFAULT_CORS_ALLOW_HEADERS: &str = "authorization, apikey, content-type, x-client-info, x-upsert, tus-resumable, upload-length, upload-offset, upload-metadata, upload-defer-length, upload-concat, range, cache-control, x-supacloud-dev-session, x-supacloud-capability";
const DEFAULT_CORS_EXPOSE_HEADERS: &str = "tus-resumable, upload-offset, upload-length, upload-expires, location, content-range, x-supacloud-request-id";

fn build_cors_preflight_response(headers: &HeaderMap) -> Response {
    let origin = headers
        .get(axum::http::header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("*");
    let allow_headers = headers
        .get(axum::http::header::ACCESS_CONTROL_REQUEST_HEADERS)
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(DEFAULT_CORS_ALLOW_HEADERS);

    let mut out = StatusCode::NO_CONTENT.into_response();
    let h = out.headers_mut();
    if let Ok(val) = HeaderValue::from_str(origin) {
        h.insert(axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    h.insert(
        axum::http::header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
    if let Ok(val) = HeaderValue::from_str(allow_headers) {
        h.insert(axum::http::header::ACCESS_CONTROL_ALLOW_HEADERS, val);
    }
    h.insert(
        axum::http::header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(DEFAULT_CORS_EXPOSE_HEADERS),
    );
    h.insert(
        axum::http::header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("86400"),
    );
    h.insert(
        axum::http::header::VARY,
        HeaderValue::from_static(
            "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
        ),
    );
    out
}

fn is_public_or_presigned_storage_request(
    method: &Method,
    rest: &str,
    query: Option<&str>,
) -> bool {
    let trimmed = rest.trim_start_matches('/');
    let has_presigned_token = query.is_some_and(|q| {
        q.split('&')
            .any(|pair| pair.starts_with("token=") && pair.len() > "token=".len())
    });
    if matches!(*method, Method::GET | Method::HEAD)
        && (trimmed.starts_with("object/public/")
            || trimmed.starts_with("render/image/public/")
            || trimmed.starts_with("object/sign/")
            || has_presigned_token)
    {
        return true;
    }
    matches!(*method, Method::PUT | Method::POST) && has_presigned_token
}

async fn proxy_storage_root(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    handle_storage_proxy(state, method, headers, String::new(), query, body).await
}

async fn proxy_storage(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    Path(rest): Path<String>,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    handle_storage_proxy(state, method, headers, rest, query, body).await
}

async fn handle_storage_proxy(
    state: Arc<DataGatewayState>,
    method: Method,
    headers: HeaderMap,
    rest: String,
    query: Option<String>,
    body: Bytes,
) -> Response {
    let project_ref = match resolve_project_ref_header(&headers) {
        Ok(r) => r,
        Err(err) => return map_gateway_err(err),
    };
    let tenant = match state.snapshots.resolve_active_tenant(&project_ref) {
        Ok(t) => t,
        Err(err) => return map_gateway_err(err),
    };
    if method == Method::OPTIONS {
        return build_cors_preflight_response(&headers);
    }
    let raw_cred = extract_raw_credential(&headers).unwrap_or("");
    let role = if raw_cred.is_empty()
        && is_public_or_presigned_storage_request(&method, &rest, query.as_deref())
    {
        ApiPrincipalRole::Anon
    } else {
        match authenticate_credential(
            &tenant,
            raw_cred,
            state.jwt_secret_fallback.as_deref(),
            current_epoch_ms(),
        ) {
            Ok(r) => r,
            Err(err) => return map_gateway_err(err),
        }
    };

    let content_len = headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .or(Some(body.len() as u64));
    if let Err(err) = enforce_storage_object_quota(&tenant, content_len) {
        return map_gateway_err(err);
    }
    let tus_upload_len = headers
        .get("upload-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if let Err(err) = enforce_storage_object_quota(&tenant, tus_upload_len) {
        return map_gateway_err(err);
    }

    let query_suffix = query
        .as_deref()
        .filter(|q| !q.is_empty())
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let trimmed_rest = rest.trim_start_matches('/');
    let url = if trimmed_rest.is_empty() {
        format!(
            "{}/storage/v1{}",
            state.storage_upstream_url.trim_end_matches('/'),
            query_suffix
        )
    } else {
        format!(
            "{}/storage/v1/{}{}",
            state.storage_upstream_url.trim_end_matches('/'),
            trimmed_rest,
            query_suffix
        )
    };
    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let request_id = Uuid::new_v4().to_string();
    let outbound = apply_forward_request_headers(
        state.http.request(req_method, &url),
        &headers,
        &project_ref,
        role.as_claim_str(),
        &request_id,
    )
    .body(body.to_vec());
    match outbound.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let out_bytes = resp.bytes().await.unwrap_or_default();
            let mut out = (status, out_bytes).into_response();
            copy_upstream_response_headers(&resp_headers, &mut out);
            out
        }
        Err(err) => map_gateway_err(DataGatewayError::Upstream(err.to_string())),
    }
}

#[cfg(test)]
mod single_track_gateway_tests {
    use super::*;
    use crate::capability::{mint_pgredis_capability, mint_platform_capability};
    use crate::locks::InMemoryLockStore;
    use crate::pgredis::{PgredisConfig, TenantL1Options};
    use std::collections::BTreeMap;
    use supacloud_contracts::{
        hash_opaque_api_key, DataPlaneSnapshot, OpaqueKeyDigestEntry, TenantDataPlaneProjection,
        TenantServingStatus,
    };
    use supacloud_fs_authority::SnapshotFileStore;
    use tempfile::TempDir;

    struct NoopQueue;
    impl BackgroundQueuePort for NoopQueue {
        fn enqueue_background_invocation(
            &self,
            item: BackgroundQueueItem,
            _payload: String,
        ) -> crate::gateway::BoxFuture<'_, Result<String, DataGatewayError>> {
            Box::pin(async move { Ok(item.task_id) })
        }
    }

    const TEST_PGREDIS_SECRET: &str = "pgredis-test-signing-secret-32-chars!!";
    const TEST_CAPABILITY_SECRET: &str = "platform-capability-secret-32-chars!!";

    fn test_gateway_state(tmp: &TempDir, storage_upstream_url: String) -> Arc<DataGatewayState> {
        let key = b"test-signing-key-32-bytes-minimum!".to_vec();
        let mut tenants = BTreeMap::new();
        tenants.insert(
            "vxmnblbzsxzutzrjntyu".to_owned(),
            TenantDataPlaneProjection {
                project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
                status: TenantServingStatus::Active,
                postrust_port: 3101,
                rate_limit_rps: 200,
                storage_max_object_bytes: 1024 * 1024 * 1024,
                opaque_keys: vec![
                    OpaqueKeyDigestEntry {
                        key_id: "k1".to_owned(),
                        digest_sha256: hash_opaque_api_key("sb_publishable_demo"),
                        role: ApiPrincipalRole::Anon,
                        expires_at_ms: None,
                    },
                    OpaqueKeyDigestEntry {
                        key_id: "k2".to_owned(),
                        digest_sha256: hash_opaque_api_key("sb_secret_demo_admin"),
                        role: ApiPrincipalRole::ServiceRole,
                        expires_at_ms: None,
                    },
                ],
                jwks_public_keys: Vec::new(),
                background_routes: BTreeMap::new(),
                active_function_release_id: None,
                active_frontend_release_id: None,
            },
        );
        let mut snap = DataPlaneSnapshot::unsigned(1, "2026-12-19T00:00:00Z", false, tenants);
        let store = SnapshotFileStore::new(tmp.path());
        store.publish_signed(&mut snap, &key).unwrap();

        let tenants_dir = tmp.path().join("pgredis-tenants");
        std::fs::create_dir_all(&tenants_dir).unwrap();
        std::fs::write(
            tenants_dir.join("vxmnblbzsxzutzrjntyu_pgredis.env"),
            "PGREDIS_DATABASE_URL=postgresql://role_vxmnblbzsxzutzrjntyu:pass@127.0.0.1:5432/supa_vxmnblbzsxzutzrjntyu\n",
        )
        .unwrap();

        let pgredis_cfg = PgredisConfig {
            tenants_dir,
            signing_secret: TEST_PGREDIS_SECRET.to_owned(),
            admin_token: TEST_PGREDIS_SECRET.to_owned(),
            capability_max_ttl_ms: 600_000,
            max_value_bytes: 1_048_576,
            max_ttl_ms: 86_400_000,
            max_keys_per_request: 100,
            max_tenants: 64,
            connections_per_tenant: 2,
            tenant_idle_ms: 300_000,
            cross_instance_invalidation: true,
            max_total_connections: Some(16),
            l1: TenantL1Options {
                max_entries: 1_000,
                ttl_ms: 30_000,
                negative_ttl_ms: 5_000,
                max_bytes: 8 * 1024 * 1024,
                max_entry_bytes: 256 * 1024,
            },
        };
        let pgredis = Arc::new(TenantCacheRegistry::in_memory_for_test(pgredis_cfg));
        let locks: Arc<dyn DistributedLockPort> = Arc::new(InMemoryLockStore::default());

        let closed_loopback = format!("{}://127.0.0.1:9", "http");
        Arc::new(DataGatewayState {
            snapshots: Arc::new(SnapshotRegistry::new(store, key, snap)),
            queue: Arc::new(NoopQueue),
            telemetry: Arc::new(TelemetryHub::new(64)),
            dev_sessions: Arc::new(DevSessionRegistry::default()),
            pgredis,
            locks,
            worker_supervisor_url: closed_loopback,
            storage_upstream_url,
            jwt_secret_fallback: None,
            internal_token: Some(TEST_PGREDIS_SECRET.to_owned()),
            platform_capability_secret: Some(TEST_CAPABILITY_SECRET.to_owned()),
            http: reqwest::Client::new(),
        })
    }

    #[tokio::test]
    async fn options_preflight_public_storage_and_tus_upload_length_quota_work_single_track() {
        let storage_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let storage_addr = storage_listener.local_addr().unwrap();
        let mock_storage = Router::new().route(
            "/storage/v1/{*rest}",
            any(|headers: HeaderMap, Path(rest): Path<String>| async move {
                let role = headers
                    .get("x-supacloud-role")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("missing")
                    .to_owned();
                (StatusCode::OK, Json(json!({ "rest": rest, "role": role })))
            }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(storage_listener, mock_storage).await;
        });

        let tmp = TempDir::new().unwrap();
        let storage_base = format!("{}://{}", "http", storage_addr);
        let router = build_data_gateway_router(test_gateway_state(&tmp, storage_base));
        let gw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gw_addr = gw_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(gw_listener, router).await;
        });

        let gw_base = format!("{}://{}", "http", gw_addr);
        let origin_val = format!("{}://app.local.invalid", "https");
        let client = reqwest::Client::new();

        let resp = client
            .request(
                reqwest::Method::OPTIONS,
                format!("{gw_base}/storage/v1/upload/resumable"),
            )
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .header("origin", origin_val.as_str())
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::NO_CONTENT);
        assert_eq!(
            resp.headers().get("access-control-allow-origin").unwrap(),
            origin_val.as_str()
        );
        assert!(resp
            .headers()
            .get("access-control-allow-headers")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("tus-resumable"));

        let public_resp = client
            .get(format!(
                "{gw_base}/storage/v1/object/public/avatars/logo.png"
            ))
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .send()
            .await
            .unwrap();
        assert_eq!(public_resp.status(), reqwest::StatusCode::OK);
        let public_json: serde_json::Value = public_resp.json().await.unwrap();
        assert_eq!(public_json["role"], "anon");

        let quota_resp = client
            .post(format!("{gw_base}/storage/v1/upload/resumable"))
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .header("apikey", "sb_publishable_demo")
            .header("upload-length", (1024_u64 * 1024 * 1024 + 1).to_string())
            .send()
            .await
            .unwrap();
        assert_eq!(quota_resp.status(), reqwest::StatusCode::PAYLOAD_TOO_LARGE);

        let unauth_resp = client
            .get(format!(
                "{gw_base}/storage/v1/object/authenticated/private/doc.pdf"
            ))
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_resp.status(), reqwest::StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn pgredis_zero_copy_kv_l1_ratelimit_admin_metrics_and_fencing_locks_idempotency_work() {
        let tmp = TempDir::new().unwrap();
        let closed_storage = format!("{}://127.0.0.1:9", "http");
        let router = build_data_gateway_router(test_gateway_state(&tmp, closed_storage));
        let gw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gw_addr = gw_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(gw_listener, router).await;
        });

        let gw_base = format!("{}://{}", "http", gw_addr);
        let client = reqwest::Client::new();
        let now_ms = current_epoch_ms();

        // 1. Health reports both data-gateway and pgredis compatibility markers
        let health_json: Value = client
            .get(format!("{gw_base}/health"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(health_json["status"], "healthy");
        assert_eq!(health_json["ok"], true);
        assert_eq!(health_json["l1"], true);
        assert_eq!(health_json["appRateLimitPrimitives"], true);

        // 2. Scoped pgredis capability enforcement + KV L1 zero-copy set/get/getset/mset/mget
        let cache_cap = mint_pgredis_capability(
            TEST_PGREDIS_SECRET,
            "vxmnblbzsxzutzrjntyu",
            "edge-fn:checkout",
            PgredisCapabilityScope::Cache,
            now_ms,
            60_000,
        );
        let rl_cap = mint_pgredis_capability(
            TEST_PGREDIS_SECRET,
            "vxmnblbzsxzutzrjntyu",
            "edge-fn:checkout",
            PgredisCapabilityScope::Ratelimit,
            now_ms,
            60_000,
        );

        // Scope mismatch must return 401
        let wrong_scope = client
            .post(format!("{gw_base}/internal/v1/cache"))
            .bearer_auth(&rl_cap)
            .json(&json!({ "op": "get", "key": "k1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(wrong_scope.status(), reqwest::StatusCode::UNAUTHORIZED);

        // Cache miss populates negative cache, set writes and populates L1, second get hits L1
        let miss_val: Value = client
            .post(format!("{gw_base}/internal/v1/cache"))
            .bearer_auth(&cache_cap)
            .json(&json!({ "op": "get", "key": "cart:42" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(miss_val["value"], Value::Null);

        let set_val: Value = client
            .post(format!("{gw_base}/internal/v1/cache"))
            .bearer_auth(&cache_cap)
            .json(&json!({
                "op": "set",
                "key": "cart:42",
                "value": { "items": ["gpu", "ssd"], "total": 1990 },
                "ttlMs": 15000
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(set_val["written"], true);

        let hit_val: Value = client
            .post(format!("{gw_base}/internal/v1/cache"))
            .bearer_auth(&cache_cap)
            .json(&json!({ "op": "get", "key": "cart:42" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(hit_val["value"]["total"], 1990);

        let prev_val: Value = client
            .post(format!("{gw_base}/internal/v1/cache"))
            .bearer_auth(&cache_cap)
            .json(&json!({
                "op": "getset",
                "key": "cart:42",
                "value": { "items": ["gpu"], "total": 1590 }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(prev_val["value"]["total"], 1990);

        // mset + mget
        let mset_res: Value = client
            .post(format!("{gw_base}/internal/v1/cache"))
            .bearer_auth(&cache_cap)
            .json(&json!({
                "op": "mset",
                "entries": [
                    { "key": "b:1", "value": "alpha" },
                    { "key": "b:2", "value": 99 }
                ],
                "ttlMs": 20000
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(mset_res["written"], 2);

        let mget_res: Value = client
            .post(format!("{gw_base}/internal/v1/cache"))
            .bearer_auth(&cache_cap)
            .json(&json!({ "op": "mget", "keys": ["b:1", "b:missing", "b:2"] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(mget_res["values"], json!(["alpha", null, 99]));

        // 3. Rate-limiters (fixed window, sliding window, token bucket, atomic counter)
        let fw1: Value = client
            .post(format!("{gw_base}/internal/v1/ratelimit"))
            .bearer_auth(&rl_cap)
            .json(&json!({ "op": "fixed_window_hit", "key": "ip:1.2.3.4", "limit": 2, "windowMs": 10000, "cost": 2 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(fw1["allowed"], true);
        assert_eq!(fw1["remaining"], 0);

        let fw2: Value = client
            .post(format!("{gw_base}/internal/v1/ratelimit"))
            .bearer_auth(&rl_cap)
            .json(&json!({ "op": "fixed_window_hit", "key": "ip:1.2.3.4", "limit": 2, "windowMs": 10000, "cost": 1 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(fw2["allowed"], false);
        assert!(fw2["retryAfterMs"].as_i64().unwrap() > 0);

        let tb1: Value = client
            .post(format!("{gw_base}/internal/v1/ratelimit"))
            .bearer_auth(&rl_cap)
            .json(&json!({
                "op": "token_bucket_consume",
                "key": "llm:user-7",
                "capacity": 10,
                "refillTokens": 5,
                "refillIntervalMs": 1000,
                "cost": 7
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(tb1["allowed"], true);
        assert_eq!(tb1["remaining"], 3);

        let ctr: Value = client
            .post(format!("{gw_base}/internal/v1/ratelimit"))
            .bearer_auth(&rl_cap)
            .json(&json!({ "op": "counter_incr", "key": "inflight:ws", "amount": 4 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ctr["value"], 4);

        // 4. Admin status & Prometheus metrics
        let admin_status: Value = client
            .get(format!("{gw_base}/internal/v1/admin/status"))
            .header("x-supacloud-internal-auth", TEST_PGREDIS_SECRET)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(admin_status["activeTenants"], 1);
        assert!(admin_status["l1"]["hits"].as_u64().unwrap() >= 1);

        let prom_text = client
            .get(format!("{gw_base}/internal/v1/admin/metrics"))
            .header("x-supacloud-internal-auth", TEST_PGREDIS_SECRET)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(prom_text.contains("supacloud_pgredis_cache_operations_total"));
        assert!(prom_text.contains("supacloud_pgredis_l1_hits "));

        // 5. Distributed Locks (fencing_token) + 4-state Idempotency Barrier
        let lock_cap = mint_platform_capability(
            TEST_CAPABILITY_SECRET,
            "vxmnblbzsxzutzrjntyu",
            "edge-fn:billing",
            vec!["locks".to_owned()],
            now_ms,
            60_000,
        );

        // Anon opaque key must be rejected with 403 on locks
        let anon_lock = client
            .post(format!(
                "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/locks/acquire"
            ))
            .header("apikey", "sb_publishable_demo")
            .json(&json!({ "key": "invoice:88", "owner": "w1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(anon_lock.status(), reqwest::StatusCode::FORBIDDEN);

        // Platform capability acquires fencing_token = 1
        let acq1: Value = client
            .post(format!(
                "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/locks/acquire"
            ))
            .header("x-supacloud-capability", &lock_cap)
            .json(&json!({ "key": "invoice:88", "owner": "worker-a", "ttl_ms": 15000 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(acq1["acquired"], true);
        assert_eq!(acq1["fencing_token"], 1);

        // Competing worker-b cannot steal active lease
        let acq_conflict: Value = client
            .post(format!(
                "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/locks/acquire"
            ))
            .header("x-supacloud-capability", &lock_cap)
            .json(&json!({ "key": "invoice:88", "owner": "worker-b", "ttl_ms": 15000 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(acq_conflict["acquired"], false);
        assert!(acq_conflict["retry_after_ms"].as_u64().unwrap() > 0);

        // Release by worker-a + re-acquire via service_role opaque key -> fencing_token = 2
        let rel: Value = client
            .post(format!(
                "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/locks/release"
            ))
            .header("x-supacloud-capability", &lock_cap)
            .json(&json!({ "key": "invoice:88", "owner": "worker-a" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(rel["released"], true);

        let acq2: Value = client
            .post(format!(
                "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/locks/acquire"
            ))
            .header("apikey", "sb_secret_demo_admin")
            .json(&json!({ "key": "invoice:88", "owner": "worker-b", "ttl_ms": 15000 }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(acq2["acquired"], true);
        assert_eq!(acq2["fencing_token"], 2);

        // 4-state Idempotency Barrier: started -> in_progress -> complete -> replay -> mismatch
        let idem_begin1: Value = client
            .post(format!(
                "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/idempotency/begin"
            ))
            .header("x-supacloud-capability", &lock_cap)
            .json(
                &json!({ "key": "pay:ord-900", "request_hash": "sha256:aaa111", "ttl_ms": 60000 }),
            )
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(idem_begin1["state"], "acquired");

        let idem_inflight: Value = client
            .post(format!(
                "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/idempotency/begin"
            ))
            .header("x-supacloud-capability", &lock_cap)
            .json(&json!({ "key": "pay:ord-900", "request_hash": "sha256:aaa111" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(idem_inflight["state"], "in_progress");

        let idem_done: Value = client
            .post(format!(
                "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/idempotency/complete"
            ))
            .header("x-supacloud-capability", &lock_cap)
            .json(&json!({
                "key": "pay:ord-900",
                "status_code": 201,
                "headers": { "x-receipt": "rcpt_900" },
                "body": { "paid": true, "amount": 9900 }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(idem_done["completed"], true);

        let idem_replay: Value = client
            .post(format!(
                "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/idempotency/begin"
            ))
            .header("x-supacloud-capability", &lock_cap)
            .json(&json!({ "key": "pay:ord-900", "request_hash": "sha256:aaa111" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(idem_replay["state"], "replayed");
        assert_eq!(idem_replay["status_code"], 201);
        assert_eq!(idem_replay["body"]["amount"], 9900);

        let idem_mismatch: Value = client
            .post(format!(
                "{gw_base}/v1/projects/vxmnblbzsxzutzrjntyu/idempotency/begin"
            ))
            .header("x-supacloud-capability", &lock_cap)
            .json(&json!({ "key": "pay:ord-900", "request_hash": "sha256:different" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(idem_mismatch["state"], "mismatch");
    }
}
