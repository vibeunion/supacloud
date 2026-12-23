use crate::ai_gateway::{
    dispatch_ai_gateway_request, dispatch_ai_gateway_request_with_vk, AiConfigError,
    AiEndpointKind, AiGatewayEngine, AiGatewayRegistry, ProjectAiGatewayConfig,
};
use crate::capability::{
    is_valid_project_ref, verify_internal_auth_header, verify_pgredis_capability,
    verify_platform_capability, PgredisCapabilityScope,
};
use crate::frontend_plane::FrontendReleaseServer;
use crate::gateway::{
    authenticate_credential_with_verifier, current_epoch_ms, enforce_storage_object_quota,
    format_sse_tail_frame, is_background_invocation, BackgroundQueueItem, BackgroundQueuePort,
    DataGatewayError, DevSessionRegistry, RegisterDevSessionInput, SnapshotRegistry,
    TailTelemetryEvent, TelemetryHub,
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
    extract::{Path, Query, RawQuery, Request, State},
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
use supacloud_runtime_core::jwt::UnifiedJwtVerifier;
use supacloud_runtime_core::rate_limit::TenantGcraRateLimiter;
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
    "OPTIONS /storage/v1/upload/resumable",
    "POST /storage/v1/upload/resumable",
    "HEAD /storage/v1/upload/resumable/:upload_id",
    "PATCH /storage/v1/upload/resumable/:upload_id",
    "DELETE /storage/v1/upload/resumable/:upload_id",
    "POST /storage/v1/object/sign/:bucket/*path",
    "GET /storage/v1/object/sign/:bucket/*path",
    "POST /storage/v1/object/upload/sign/:bucket/*path",
    "PUT /storage/v1/object/upload/sign/:bucket/*path",
    "ANY /v1/storage/:project_ref/s3/*rest",
    "ANY /auth/v1",
    "ANY /auth/v1/",
    "ANY /auth/v1/*rest",
    "ANY /rest/v1",
    "ANY /rest/v1/",
    "ANY /rest/v1/*rest",
    "ANY /realtime/v1",
    "ANY /realtime/v1/",
    "ANY /realtime/v1/*rest",
    "ANY /graphql/v1",
    "ANY /graphql/v1/",
    "ANY /graphql/v1/*rest",
    "GET /internal/v1/projects/:ref/ai/config",
    "POST /internal/v1/projects/:ref/ai/config",
    "POST /internal/v1/projects/:ref/ai/config/rollback",
    "GET /internal/v1/projects/:ref/ai/usage/recent",
    "POST /ai/v1/projects/:ref/chat/completions",
    "POST /ai/v1/projects/:ref/responses",
    "POST /ai/v1/projects/:ref/messages",
    "POST /ai/v1/projects/:ref/embeddings",
    "GET /ai/v1/projects/:ref/models",
    "POST /v1/chat/completions",
    "POST /v1/responses",
    "POST /v1/messages",
    "POST /v1/embeddings",
    "GET /v1/models",
    "GET /frontend/v1/projects/:ref/deployments/:deployment_id",
    "GET /frontend/v1/projects/:ref/deployments/:deployment_id/",
    "GET /frontend/v1/projects/:ref/deployments/:deployment_id/*asset_path",
    "POST /internal/v1/storage/security/validate-key",
    "POST /internal/v1/storage/security/sigv4/verify",
    "POST /internal/v1/storage/security/multipart/etag",
    "POST /internal/v1/storage/security/media/inspect",
    "POST /internal/v1/geoip/mmdb-lookup",
    "POST /internal/v1/mime/parse-inbound",
    "POST /internal/v1/tabular/csv-serialize",
    "POST /internal/v1/tabular/csv-parse",
];

pub struct DataGatewayState {
    pub snapshots: Arc<SnapshotRegistry>,
    pub queue: Arc<dyn BackgroundQueuePort>,
    pub telemetry: Arc<TelemetryHub>,
    pub dev_sessions: Arc<DevSessionRegistry>,
    pub pgredis: Arc<TenantCacheRegistry>,
    pub locks: Arc<dyn DistributedLockPort>,
    pub rate_limiter: Arc<TenantGcraRateLimiter>,
    pub jwt_verifier: Arc<UnifiedJwtVerifier>,
    pub ai_gateway: Arc<AiGatewayRegistry>,
    pub ai_engine: Arc<AiGatewayEngine>,
    pub frontend_plane: Arc<FrontendReleaseServer>,
    pub worker_supervisor_url: String,
    pub storage_upstream_url: String,
    pub storage_cfg: crate::storage_plane::StorageDataPlaneConfig,
    pub auth_upstream_url: String,
    pub auth_admin: crate::auth_admin::AuthAdmin,
    pub rest_upstream_url: String,
    pub realtime_upstream_url: String,
    pub graphql_upstream_url: String,
    pub storage_compat: Arc<crate::storage_compat::StorageCompatState>,
    pub control_db: Option<deadpool_postgres::Pool>,
    pub jwt_secret_fallback: Option<Vec<u8>>,
    pub internal_token: Option<String>,
    pub platform_capability_secret: Option<String>,
    pub function_auth: crate::function_auth::FunctionAuthPolicy,
    pub http: reqwest::Client,
    pub worker_supervisor_http: Option<reqwest::Client>,
}

#[derive(Debug, Deserialize)]
pub struct TailQuery {
    pub slug: Option<String>,
    pub min_status: Option<u16>,
}

pub fn build_data_gateway_router(state: Arc<DataGatewayState>) -> Router {
    let router = Router::new()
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
        .route(
            "/functions/v1/{slug}",
            any(dispatch_function_root)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/functions/v1/{slug}/{*rest}",
            any(dispatch_function_subpath)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route("/storage/v1", any(proxy_storage_root))
        .route("/storage/v1/", any(proxy_storage_root))
        .route("/storage/v1/{*rest}", any(proxy_storage))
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
            "/ai/v1/projects/{ref}/chat/completions",
            post(handle_ai_chat_completions)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/ai/v1/projects/{ref}/responses",
            post(handle_ai_responses).layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/ai/v1/projects/{ref}/messages",
            post(handle_ai_messages).layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/ai/v1/projects/{ref}/embeddings",
            post(handle_ai_embeddings)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route("/ai/v1/projects/{ref}/models", get(handle_ai_models))
        .route(
            "/v1/chat/completions",
            post(handle_vk_ai_chat_completions)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/v1/responses",
            post(handle_vk_ai_responses)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/v1/messages",
            post(handle_vk_ai_messages)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/v1/embeddings",
            post(handle_vk_ai_embeddings)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route("/v1/models", get(handle_vk_ai_models))
        .route(
            "/frontend/v1/projects/{ref}/deployments/{deployment_id}",
            get(handle_frontend_root).head(handle_frontend_root),
        )
        .route(
            "/frontend/v1/projects/{ref}/deployments/{deployment_id}/",
            get(handle_frontend_root).head(handle_frontend_root),
        )
        .route(
            "/frontend/v1/projects/{ref}/deployments/{deployment_id}/{*asset_path}",
            get(handle_frontend_asset).head(handle_frontend_asset),
        )
        .route(
            "/internal/v1/storage/security/validate-key",
            post(crate::storage_security_routes::handle_validate_storage_key),
        )
        .route(
            "/internal/v1/storage/security/sigv4/verify",
            post(crate::storage_security_routes::handle_verify_sigv4),
        )
        .route(
            "/internal/v1/storage/security/multipart/etag",
            post(crate::storage_security_routes::handle_multipart_etag),
        )
        .route(
            "/internal/v1/storage/security/media/inspect",
            post(crate::storage_security_routes::handle_media_inspect),
        )
        .route(
            "/internal/v1/geoip/mmdb-lookup",
            post(crate::storage_security_routes::handle_geoip_mmdb_lookup),
        )
        .route(
            "/internal/v1/mime/parse-inbound",
            post(crate::storage_security_routes::handle_mime_parse_inbound),
        )
        .route(
            "/internal/v1/tabular/csv-serialize",
            post(crate::storage_security_routes::handle_tabular_csv_serialize),
        )
        .route(
            "/internal/v1/tabular/csv-parse",
            post(crate::storage_security_routes::handle_tabular_csv_parse),
        )
        .route("/auth/v1", any(crate::sdk_proxy::proxy_auth_root))
        .route("/auth/v1/", any(crate::sdk_proxy::proxy_auth_root))
        .route("/auth/v1/{*rest}", any(crate::sdk_proxy::proxy_auth_root))
        .route("/rest/v1", any(crate::sdk_proxy::proxy_rest_root))
        .route("/rest/v1/", any(crate::sdk_proxy::proxy_rest_root))
        .route("/rest/v1/{*rest}", any(crate::sdk_proxy::proxy_rest_root))
        .route("/realtime/v1", any(crate::sdk_proxy::proxy_realtime_root))
        .route("/realtime/v1/", any(crate::sdk_proxy::proxy_realtime_root))
        .route(
            "/realtime/v1/{*rest}",
            any(crate::sdk_proxy::proxy_realtime_root),
        )
        .route("/graphql/v1", any(crate::sdk_proxy::proxy_graphql_root))
        .route("/graphql/v1/", any(crate::sdk_proxy::proxy_graphql_root))
        .route(
            "/graphql/v1/{*rest}",
            any(crate::sdk_proxy::proxy_graphql_root),
        )
        .layer(TraceLayer::new_for_http());
    let router = crate::storage_compat::storage_compat_routes(router);
    router.with_state(state)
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
        "streaming-storage-data-plane".to_owned(),
        "governor-gcra-tenant-rate-limit".to_owned(),
        "unified-jwks-jwt-verifier".to_owned(),
        "ai-gateway-sse-streaming-proxy".to_owned(),
        "ai-gateway-virtual-key-plane".to_owned(),
        "cap-std-static-frontend-plane".to_owned(),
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
    let mut body = state.pgredis.metrics.render_prometheus(
        &snap,
        state.pgredis.config.cross_instance_invalidation,
        in_flight,
        limit,
    );
    body.push('\n');
    body.push_str(&supacloud_runtime_core::observability::render_global_prometheus_metrics());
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
    let role = authenticate_credential_with_verifier(
        &tenant,
        raw_cred,
        &state.jwt_verifier,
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

pub(crate) fn map_gateway_err(err: DataGatewayError) -> Response {
    let (status, code) = match &err {
        DataGatewayError::MaintenanceQuiesced => (
            StatusCode::SERVICE_UNAVAILABLE,
            "MAINTENANCE_CUTOVER_IN_PROGRESS",
        ),
        DataGatewayError::TenantUnavailable(_) => (StatusCode::NOT_FOUND, "PROJECT_UNAVAILABLE"),
        DataGatewayError::Unauthorized(_) => (StatusCode::UNAUTHORIZED, "UNAUTHORIZED"),
        DataGatewayError::RateLimited { .. } => (StatusCode::TOO_MANY_REQUESTS, "RATE_LIMITED"),
        DataGatewayError::PayloadTooLarge { .. } => {
            (StatusCode::PAYLOAD_TOO_LARGE, "PAYLOAD_TOO_LARGE")
        }
        DataGatewayError::DevSessionRejected(_) => {
            (StatusCode::BAD_REQUEST, "DEV_SESSION_REJECTED")
        }
        DataGatewayError::Upstream(_) => (StatusCode::BAD_GATEWAY, "UPSTREAM_ERROR"),
    };
    let body = if matches!(err, DataGatewayError::Unauthorized(_)) {
        json!({ "msg": "Invalid JWT", "error_code": code, "message": err.to_string() })
    } else {
        json!({ "error_code": code, "message": err.to_string() })
    };
    (status, Json(body)).into_response()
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
            out.headers_mut().append(n, v);
        }
    }
}

fn forwarded_subpath_with_query(subpath: &str, query_suffix: &str) -> String {
    // Root dispatches arrive as "/"; worker-supervisor and edge-runtime root
    // routes must not carry a trailing slash (Axum matches /dispatch/{ref}/{slug}
    // exactly, while /dispatch/{ref}/{slug}/ returns 404).
    if subpath == "/" {
        query_suffix.to_owned()
    } else {
        format!("{subpath}{query_suffix}")
    }
}

pub(crate) fn resolve_project_ref_header(headers: &HeaderMap) -> Result<String, DataGatewayError> {
    for name in ["x-supacloud-project-ref", "x-project-ref"] {
        if let Some(explicit) = headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.trim().is_empty())
        {
            return Ok(explicit.trim().to_owned());
        }
    }
    if let Some(host) = headers.get("host").and_then(|v| v.to_str().ok()) {
        let first_host = host.split(',').next().unwrap_or(host).trim();
        let hostname = first_host
            .strip_prefix('[')
            .and_then(|s| s.split_once(']').map(|(ip, _)| ip))
            .unwrap_or_else(|| first_host.split(':').next().unwrap_or(first_host))
            .trim();
        if hostname.parse::<std::net::IpAddr>().is_err() {
            if let Some((subdomain, _)) = hostname.split_once('.') {
                if supacloud_contracts::is_operational_project_ref(subdomain) {
                    return Ok(subdomain.to_owned());
                }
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
        Ok(generation) => {
            crate::ai_gateway::sync_ai_gateway_from_snapshot(
                &state.snapshots.current(),
                &state.ai_gateway,
            );
            (
                StatusCode::OK,
                Json(json!({ "ok": true, "generation": generation })),
            )
                .into_response()
        }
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
    uri: axum::http::Uri,
    body: Body,
) -> Response {
    handle_function_dispatch(state, method, headers, slug, "/".to_owned(), uri, body).await
}

async fn dispatch_function_subpath(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    Path((slug, rest)): Path<(String, String)>,
    uri: axum::http::Uri,
    body: Body,
) -> Response {
    handle_function_dispatch(state, method, headers, slug, format!("/{rest}"), uri, body).await
}

async fn handle_function_dispatch(
    state: Arc<DataGatewayState>,
    method: Method,
    headers: HeaderMap,
    slug: String,
    subpath: String,
    uri: axum::http::Uri,
    body: Body,
) -> Response {
    let started = Instant::now();
    if !supacloud_runtime_core::edge_guard::is_dispatch_slug(&slug) {
        return StatusCode::BAD_REQUEST.into_response();
    }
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
    if !state
        .rate_limiter
        .check_rps(&project_ref, tenant.rate_limit_rps)
    {
        return map_gateway_err(DataGatewayError::RateLimited {
            project_ref,
            limit_rps: tenant.rate_limit_rps,
        });
    }
    let requires_jwt = state.function_auth.requires_jwt(&project_ref, &slug);
    let raw_cred = extract_raw_credential(&headers).unwrap_or("");
    let tenants_dir = state.auth_admin.tenants_dir();
    let role = if requires_jwt {
        match authenticate_credential_with_verifier(
            &tenant,
            raw_cred,
            &state.jwt_verifier,
            state.jwt_secret_fallback.as_deref(),
            now,
        ) {
            Ok(r) => r,
            Err(err) => {
                let has_edge_extra_verifier = state
                    .function_auth
                    .has_extra_jwt_verifier(&project_ref, tenants_dir);
                let looks_like_jwt =
                    !raw_cred.starts_with("sb_") && raw_cred.split('.').count() == 3;
                if has_edge_extra_verifier && looks_like_jwt {
                    ApiPrincipalRole::Anon
                } else {
                    return map_gateway_err(err);
                }
            }
        }
    } else if !raw_cred.is_empty() {
        authenticate_credential_with_verifier(
            &tenant,
            raw_cred,
            &state.jwt_verifier,
            state.jwt_secret_fallback.as_deref(),
            now,
        )
        .unwrap_or(ApiPrincipalRole::Anon)
    } else {
        ApiPrincipalRole::Anon
    };

    let query_suffix = uri
        .query()
        .filter(|q| !q.is_empty())
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    // The background queue and telemetry keep the original subpath shape; only
    // direct upstream forwarding normalizes a root dispatch to avoid a trailing slash.
    let path_with_query = format!("{subpath}{query_suffix}");

    let bg_version = match state
        .function_auth
        .match_background_route(&project_ref, &slug, &subpath)
    {
        Some(Some(ver)) => Some(ver),
        Some(None) => None,
        None => is_background_invocation(&tenant, &slug, &subpath).then(|| "1".to_owned()),
    };

    if let Some(function_version) = bg_version {
        let max_bg_bytes = std::env::var("SUPACLOUD_BG_MAX_PAYLOAD_BYTES")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .map(|n| n.clamp(1024, 4 * 1024 * 1024))
            .unwrap_or(256 * 1024);
        let body_bytes = match axum::body::to_bytes(body, max_bg_bytes).await {
            Ok(bytes) => bytes,
            Err(_) => {
                return map_gateway_err(DataGatewayError::PayloadTooLarge {
                    observed: (max_bg_bytes + 1) as u64,
                    limit: max_bg_bytes as u64,
                });
            }
        };

        let idempotency_key = headers
            .get("idempotency-key")
            .or_else(|| headers.get("x-supacloud-idempotency-key"))
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if idempotency_key.is_some_and(|s| s.len() > 255) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error_code": "INVALID_IDEMPOTENCY_KEY",
                    "message": "Idempotency key must not exceed 255 characters"
                })),
            )
                .into_response();
        }

        let correlation_id = headers
            .get("x-supacloud-correlation-id")
            .or_else(|| headers.get("x-correlation-id"))
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if correlation_id.is_some_and(|s| s.len() > 255) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error_code": "INVALID_CORRELATION_ID",
                    "message": "Correlation ID must not exceed 255 characters"
                })),
            )
                .into_response();
        }

        let business_task_id = headers
            .get("x-supacloud-business-task-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if business_task_id.is_some_and(|s| s.len() > 255) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error_code": "INVALID_BUSINESS_TASK_ID",
                    "message": "Business task ID must not exceed 255 characters"
                })),
            )
                .into_response();
        }

        let metadata_val = if let Some(raw_meta) = headers
            .get("x-supacloud-task-metadata")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if raw_meta.len() > 64 * 1024 {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "error_code": "INVALID_TASK_METADATA",
                        "message": "Task metadata header exceeds 64 KiB"
                    })),
                )
                    .into_response();
            }
            match serde_json::from_str::<Value>(raw_meta)
                .ok()
                .filter(Value::is_object)
            {
                Some(obj) => obj,
                None => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({
                            "error_code": "INVALID_TASK_METADATA",
                            "message": "x-supacloud-task-metadata must be a valid JSON object"
                        })),
                    )
                        .into_response();
                }
            }
        } else {
            json!({})
        };

        let task_id = Uuid::new_v4().to_string();
        let raw_body_str = String::from_utf8_lossy(&body_bytes).into_owned();
        let mut fwd_headers = serde_json::Map::new();
        for (name, value) in &headers {
            let lower = name.as_str().to_ascii_lowercase();
            if is_hop_by_hop_header(&lower)
                || matches!(lower.as_str(), "authorization" | "apikey" | "cookie")
            {
                continue;
            }
            if let Ok(val_str) = value.to_str() {
                fwd_headers.insert(lower, Value::String(val_str.to_owned()));
            }
        }
        let auth_header = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok());
        let apikey_header = headers.get("apikey").and_then(|v| v.to_str().ok());
        let auth_kind = if auth_header.is_some() {
            "jwt"
        } else if apikey_header.is_some() {
            "apikey"
        } else {
            "none"
        };
        let caller_claims = crate::storage_engine::extract_caller_claims(role, &headers);
        let enc_key = std::env::var("SECRETS_ENCRYPTION_KEY")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| s.len() >= 32);
        let maybe_encrypt = |plain: &str| -> String {
            if let Some(ref key) = enc_key {
                supacloud_runtime_core::security::encrypt_secret_v1(plain, key)
                    .unwrap_or_else(|_| plain.to_owned())
            } else {
                plain.to_owned()
            }
        };

        let mut auth_obj = serde_json::Map::new();
        auth_obj.insert("kind".to_owned(), Value::String(auth_kind.to_owned()));
        auth_obj.insert(
            "invoker_role".to_owned(),
            Value::String(role.as_claim_str().to_owned()),
        );
        if let Some(ref uid) = caller_claims.sub {
            auth_obj.insert("invoker_user_id".to_owned(), Value::String(uid.clone()));
        }
        if let Some(k) = apikey_header {
            let k_trim = k.trim();
            let apikey_kind = if k_trim.starts_with("sb_publishable_") {
                "publishable"
            } else if k_trim.starts_with("sb_secret_") {
                "secret"
            } else {
                "legacy"
            };
            auth_obj.insert(
                "apikey_kind".to_owned(),
                Value::String(apikey_kind.to_owned()),
            );
            auth_obj.insert("apikey".to_owned(), Value::String(maybe_encrypt(k_trim)));
        }
        if let Some(a) = auth_header {
            auth_obj.insert(
                "authorization".to_owned(),
                Value::String(maybe_encrypt(a.trim())),
            );
        }

        let payload_utf8 = json!({
            "__supacloud_bg_envelope": true,
            "function_version": function_version,
            "idempotency_key": idempotency_key,
            "correlation_id": correlation_id,
            "business_task_id": business_task_id,
            "invoker_user_id": caller_claims.sub,
            "metadata": metadata_val,
            "headers": Value::Object(fwd_headers),
            "auth": Value::Object(auth_obj),
            "body": raw_body_str,
            "trace_id": request_id,
        })
        .to_string();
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
                        project_ref: project_ref.clone(),
                        function_slug: slug.clone(),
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
                let mut resp = (
                    StatusCode::ACCEPTED,
                    Json(json!({
                        "accepted": true,
                        "task_id": id,
                        "request_id": request_id,
                        "status": "pending",
                        "project_ref": project_ref,
                        "function_slug": slug,
                        "function_version": function_version,
                        "attempt": 0,
                        "max_attempts": 3,
                    })),
                )
                    .into_response();
                if let Ok(hv) = HeaderValue::from_str(&id) {
                    resp.headers_mut()
                        .insert(HeaderName::from_static("x-supacloud-task-id"), hv);
                }
                return resp;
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
    // Axum's Path decodes escaped delimiters. Use it for route matching only.
    let raw_subpath = uri.path().splitn(5, '/').nth(4).unwrap_or_default();
    let target_path_with_query =
        forwarded_subpath_with_query(&format!("/{raw_subpath}"), &query_suffix);
    let target_url = if let Some(dev) = dev_override {
        format!(
            "{}/functions/v1/{}{}",
            dev.upstream_origin.trim_end_matches('/'),
            slug,
            target_path_with_query
        )
    } else {
        format!(
            "{}/dispatch/{}/{}{}",
            state.worker_supervisor_url.trim_end_matches('/'),
            project_ref,
            slug,
            target_path_with_query
        )
    };

    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::POST);
    let upstream_client = if dev_routed {
        &state.http
    } else {
        state.worker_supervisor_http.as_ref().unwrap_or(&state.http)
    };
    let outbound = apply_forward_request_headers(
        upstream_client.request(req_method, &target_url),
        &headers,
        &project_ref,
        role.as_claim_str(),
        &request_id,
    )
    .body(reqwest::Body::wrap_stream(body.into_data_stream()));
    let upstream_res = outbound.send().await;

    match upstream_res {
        Ok(resp) => {
            let status_u16 = resp.status().as_u16();
            let resp_headers = resp.headers().clone();
            let crashed = resp_headers.get("x-supacloud-worker-crashed").is_some();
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
                Body::from_stream(resp.bytes_stream()),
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

pub(crate) fn build_cors_preflight_response(headers: &HeaderMap) -> Response {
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
    RawQuery(query): RawQuery,
    req: Request,
) -> Response {
    handle_storage_proxy_streaming(state, String::new(), query, req).await
}

async fn proxy_storage(
    State(state): State<Arc<DataGatewayState>>,
    Path(rest): Path<String>,
    RawQuery(query): RawQuery,
    req: Request,
) -> Response {
    handle_storage_proxy_streaming(state, rest, query, req).await
}

pub(crate) fn storage_principal(
    state: &DataGatewayState,
    tenant: &supacloud_contracts::TenantDataPlaneProjection,
    headers: &HeaderMap,
) -> Result<ApiPrincipalRole, DataGatewayError> {
    if headers.get_all("apikey").iter().count() > 1
        || headers
            .get_all(axum::http::header::AUTHORIZATION)
            .iter()
            .count()
            > 1
    {
        return Err(DataGatewayError::Unauthorized(
            "ambiguous storage credentials".into(),
        ));
    }
    let now = current_epoch_ms();
    let authenticate = |credential| {
        authenticate_credential_with_verifier(
            tenant,
            credential,
            &state.jwt_verifier,
            state.jwt_secret_fallback.as_deref(),
            now,
        )
    };
    let api_key = headers
        .get("apikey")
        .map(|value| value.to_str().unwrap_or(""));
    let Some(authorization) = headers.get(axum::http::header::AUTHORIZATION) else {
        return authenticate(api_key.unwrap_or(""));
    };
    let bearer = authorization
        .to_str()
        .ok()
        .and_then(|value| value.split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Bearer"))
        .map(|(_, value)| value.trim())
        .ok_or_else(|| DataGatewayError::Unauthorized("invalid bearer credential".to_owned()))?;
    // supabase-js sends the project key alongside the user's access token.
    // A rejected session must never fall back to the API key's privileges.
    if let Some(key) = api_key.filter(|key| *key != bearer) {
        authenticate(key)?;
    }
    authenticate(bearer)
}

pub async fn handle_storage_proxy_streaming(
    state: Arc<DataGatewayState>,
    rest: String,
    query: Option<String>,
    req: Request,
) -> Response {
    let (parts, req_body) = req.into_parts();
    let method = parts.method;
    let headers = parts.headers;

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
    let trimmed_rest = rest.trim_start_matches('/');
    let role = if !headers.contains_key("apikey")
        && !headers.contains_key(axum::http::header::AUTHORIZATION)
        && (is_public_or_presigned_storage_request(&method, trimmed_rest, query.as_deref())
            || (method == Method::GET && trimmed_rest == "status"))
    {
        ApiPrincipalRole::Anon
    } else {
        match storage_principal(&state, &tenant, &headers) {
            Ok(r) => r,
            Err(err) => return map_gateway_err(err),
        }
    };

    if method == Method::GET && trimmed_rest == "status" {
        return Json(
            crate::storage_plane::serve_storage_status(&state.storage_cfg, &state.http).await,
        )
        .into_response();
    }

    let content_len = headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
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

    if state.storage_upstream_url.trim().is_empty() {
        return crate::storage_engine::handle_native_storage_request(
            &state,
            method,
            headers,
            project_ref,
            role,
            tenant.storage_max_object_bytes,
            trimmed_rest,
            query.as_deref(),
            req_body,
        )
        .await;
    }

    // Guard against recursive :9112 <-> :9090 proxy loop when an external STORAGE_UPSTREAM_URL
    // is accidentally pointed back at control-bff or data-gateway.
    if headers
        .get("x-supacloud-dataplane-hop")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.parse::<u8>().unwrap_or(0) >= 2)
    {
        return (
            StatusCode::LOOP_DETECTED,
            Json(json!({
                "error_code": "STORAGE_UPSTREAM_LOOP_DETECTED",
                "message": "Recursive storage upstream forwarding loop detected"
            })),
        )
            .into_response();
    }

    // Fast-path: zero-copy Rust filesystem streaming for public objects with Range & ETag support
    if let Some(direct_resp) = crate::storage_plane::try_direct_public_object_stream(
        &state,
        &method,
        &headers,
        &project_ref,
        trimmed_rest,
        query.as_deref(),
    )
    .await
    {
        return direct_resp;
    }

    let query_suffix = query
        .as_deref()
        .filter(|q| !q.is_empty())
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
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
    let next_hop = headers
        .get("x-supacloud-dataplane-hop")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u8>().ok())
        .unwrap_or(0)
        .saturating_add(1);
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
    .header("x-supacloud-dataplane-hop", next_hop.to_string())
    .body(reqwest::Body::wrap_stream(req_body.into_data_stream()));

    match outbound.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let stream_body = Body::from_stream(resp.bytes_stream());
            let mut out = Response::builder()
                .status(status)
                .body(stream_body)
                .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
            copy_upstream_response_headers(&resp_headers, &mut out);
            out
        }
        Err(err) => map_gateway_err(DataGatewayError::Upstream(err.to_string())),
    }
}

async fn handle_get_ai_config(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
) -> Response {
    if !verify_pgredis_admin(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(state.ai_gateway.redacted_view(&project_ref)),
    )
        .into_response()
}

async fn handle_upsert_ai_config(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    Json(cfg): Json<ProjectAiGatewayConfig>,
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
            Json(json!({ "error": "invalid project_ref" })),
        )
            .into_response();
    }
    if let Err(err) = state.ai_gateway.upsert_config(&project_ref, cfg) {
        let (status, code) = match err {
            AiConfigError::VirtualKeyCollision { .. } => {
                (StatusCode::CONFLICT, "AI_GATEWAY_VK_COLLISION")
            }
            AiConfigError::SecretProtectionFailed(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "AI_GATEWAY_SECRET_PROTECTION_FAILED",
            ),
            AiConfigError::PersistenceFailed(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "AI_GATEWAY_PERSISTENCE_FAILED",
            ),
            AiConfigError::RevisionNotFound(_) => {
                (StatusCode::NOT_FOUND, "AI_GATEWAY_REVISION_NOT_FOUND")
            }
        };
        return (
            status,
            Json(json!({ "error": { "code": code, "message": err.to_string() } })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(state.ai_gateway.redacted_view(&project_ref)),
    )
        .into_response()
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AiRollbackBody {
    target_revision: Option<u64>,
}

async fn handle_rollback_ai_config(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Option<Json<AiRollbackBody>>,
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
            Json(json!({ "error": "invalid project_ref" })),
        )
            .into_response();
    }
    let target = body.and_then(|Json(b)| b.target_revision);
    if let Err(err) = state.ai_gateway.rollback_config(&project_ref, target) {
        let status = match err {
            AiConfigError::RevisionNotFound(_) => StatusCode::NOT_FOUND,
            AiConfigError::VirtualKeyCollision { .. } => StatusCode::CONFLICT,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        return (
            status,
            Json(json!({ "error": { "code": "AI_GATEWAY_ROLLBACK_FAILED", "message": err.to_string() } })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(state.ai_gateway.redacted_view(&project_ref)),
    )
        .into_response()
}

async fn authorize_ai_project_call(
    state: &DataGatewayState,
    project_ref: &str,
    headers: &HeaderMap,
) -> Result<(), Response> {
    if verify_pgredis_admin(state, headers) {
        return Ok(());
    }
    if let (Some(cap_hdr), Some(secret)) = (
        headers
            .get("x-supacloud-capability")
            .and_then(|v| v.to_str().ok()),
        state.platform_capability_secret.as_deref(),
    ) {
        if verify_platform_capability(cap_hdr, secret, Some(project_ref), "ai", current_epoch_ms())
            .is_ok()
        {
            return Ok(());
        }
    }
    let tenant = state
        .snapshots
        .resolve_active_tenant(project_ref)
        .map_err(map_gateway_err)?;
    if !state
        .rate_limiter
        .check_rps(project_ref, tenant.rate_limit_rps)
    {
        return Err(map_gateway_err(DataGatewayError::RateLimited {
            project_ref: project_ref.to_owned(),
            limit_rps: tenant.rate_limit_rps,
        }));
    }
    let raw_cred = extract_raw_credential(headers).unwrap_or("");
    authenticate_credential_with_verifier(
        &tenant,
        raw_cred,
        &state.jwt_verifier,
        state.jwt_secret_fallback.as_deref(),
        current_epoch_ms(),
    )
    .map(|_| ())
    .map_err(map_gateway_err)
}

async fn handle_ai_chat_completions(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_ai_project_call(&state, &project_ref, &headers).await {
        return resp;
    }
    dispatch_ai_gateway_request(&state, &project_ref, AiEndpointKind::ChatCompletions, body).await
}

#[derive(Debug, Deserialize)]
struct AiUsageQuery {
    limit: Option<usize>,
}

async fn handle_ai_usage_recent(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    Query(query): Query<AiUsageQuery>,
    headers: HeaderMap,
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
            Json(json!({ "error": "invalid project_ref" })),
        )
            .into_response();
    }
    let limit = query.limit.unwrap_or(50).clamp(1, 500);
    let events = state
        .ai_engine
        .usage_hub
        .recent_for_project(&project_ref, limit);
    (StatusCode::OK, Json(json!({ "events": events }))).into_response()
}

async fn handle_ai_responses(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_ai_project_call(&state, &project_ref, &headers).await {
        return resp;
    }
    dispatch_ai_gateway_request(&state, &project_ref, AiEndpointKind::Responses, body).await
}

async fn handle_ai_messages(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_ai_project_call(&state, &project_ref, &headers).await {
        return resp;
    }
    dispatch_ai_gateway_request(&state, &project_ref, AiEndpointKind::Messages, body).await
}

async fn handle_ai_embeddings(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_ai_project_call(&state, &project_ref, &headers).await {
        return resp;
    }
    dispatch_ai_gateway_request(&state, &project_ref, AiEndpointKind::Embeddings, body).await
}

async fn handle_ai_models(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_ai_project_call(&state, &project_ref, &headers).await {
        return resp;
    }
    dispatch_ai_gateway_request(&state, &project_ref, AiEndpointKind::Models, Bytes::new()).await
}

fn extract_ai_virtual_key(headers: &HeaderMap) -> Option<&str> {
    if let Some(auth) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some((scheme, token)) = auth.split_once(' ') {
            if scheme.eq_ignore_ascii_case("Bearer") && !token.trim().is_empty() {
                return Some(token.trim());
            }
        }
    }
    headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

async fn handle_vk_ai_dispatch(
    state: Arc<DataGatewayState>,
    headers: HeaderMap,
    endpoint: AiEndpointKind,
    body: Bytes,
) -> Response {
    let Some(raw_key) = extract_ai_virtual_key(&headers) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "error": {
                    "code": "AI_GATEWAY_MISSING_VIRTUAL_KEY",
                    "message": "Authorization Bearer token or x-api-key header is required"
                }
            })),
        )
            .into_response();
    };
    let Some(resolved) = state
        .ai_gateway
        .resolve_virtual_key(raw_key, current_epoch_ms())
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "error": {
                    "code": "AI_GATEWAY_INVALID_VIRTUAL_KEY",
                    "message": "Invalid, disabled, or expired AI Gateway virtual key"
                }
            })),
        )
            .into_response();
    };
    dispatch_ai_gateway_request_with_vk(
        &state,
        &resolved.project_ref,
        Some(resolved.key),
        endpoint,
        body,
    )
    .await
}

async fn handle_vk_ai_chat_completions(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_vk_ai_dispatch(state, headers, AiEndpointKind::ChatCompletions, body).await
}

async fn handle_vk_ai_responses(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_vk_ai_dispatch(state, headers, AiEndpointKind::Responses, body).await
}

async fn handle_vk_ai_messages(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_vk_ai_dispatch(state, headers, AiEndpointKind::Messages, body).await
}

async fn handle_vk_ai_embeddings(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_vk_ai_dispatch(state, headers, AiEndpointKind::Embeddings, body).await
}

async fn handle_vk_ai_models(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    handle_vk_ai_dispatch(state, headers, AiEndpointKind::Models, Bytes::new()).await
}

async fn handle_frontend_root(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    Path((project_ref, deployment_id)): Path<(String, String)>,
) -> Response {
    if let Ok(tenant) = state.snapshots.resolve_active_tenant(&project_ref) {
        if !state
            .rate_limiter
            .check_rps(&project_ref, tenant.rate_limit_rps)
        {
            return map_gateway_err(DataGatewayError::RateLimited {
                project_ref,
                limit_rps: tenant.rate_limit_rps,
            });
        }
    }
    state
        .frontend_plane
        .serve_asset(&method, &headers, &project_ref, &deployment_id, "")
}

async fn handle_frontend_asset(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    Path((project_ref, deployment_id, asset_path)): Path<(String, String, String)>,
) -> Response {
    if let Ok(tenant) = state.snapshots.resolve_active_tenant(&project_ref) {
        if !state
            .rate_limiter
            .check_rps(&project_ref, tenant.rate_limit_rps)
        {
            return map_gateway_err(DataGatewayError::RateLimited {
                project_ref,
                limit_rps: tenant.rate_limit_rps,
            });
        }
    }
    state
        .frontend_plane
        .serve_asset(&method, &headers, &project_ref, &deployment_id, &asset_path)
}

#[cfg(test)]
#[path = "server_tests.rs"]
mod single_track_gateway_tests;
