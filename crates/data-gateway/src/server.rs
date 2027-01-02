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
use supacloud_runtime_core::proxy_stream::{
    append_upstream_response_headers, sanitize_proxy_request_headers,
};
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
    "GET /v1/platform/storage/status",
    "GET /v1/platform/storage/default/buckets",
    "POST /v1/platform/storage/migrate",
    "GET /v1/platform/storage/migrate/:job_id",
    "GET /v1/platform/storage/image-transform/health",
    "GET /v1/projects/:project_ref/storage/buckets",
    "POST /v1/projects/:project_ref/storage/buckets",
    "GET /v1/projects/:project_ref/storage/buckets/:bucket",
    "PUT /v1/projects/:project_ref/storage/buckets/:bucket",
    "PATCH /v1/projects/:project_ref/storage/buckets/:bucket",
    "DELETE /v1/projects/:project_ref/storage/buckets/:bucket",
    "GET /v1/projects/:project_ref/storage/buckets/:bucket/files",
    "GET /v1/projects/:project_ref/storage/buckets/:bucket/files/content",
    "DELETE /v1/projects/:project_ref/storage/buckets/:bucket/files/content",
    "GET /v1/projects/:project_ref/storage/buckets/:bucket/files/public-url",
    "POST /v1/projects/:project_ref/storage/buckets/:bucket/files/preview",
    "DELETE /v1/projects/:project_ref/storage/buckets/:bucket/files/:filename",
    "POST /v1/projects/:project_ref/storage/buckets/:bucket/upload",
    "POST /v1/projects/:project_ref/storage/transform/bytes",
    "POST /v1/projects/:project_ref/storage/transform/pdf/meta",
    "POST /v1/projects/:project_ref/storage/transform/pdf/page/:page",
    "POST /v1/projects/:project_ref/storage/transform/pdf/pages",
    "POST /v1/projects/:project_ref/storage/transform/video/meta",
    "POST /v1/projects/:project_ref/storage/transform/video/frame",
    "POST /v1/projects/:project_ref/storage/transform/video/frames",
    "GET /v1/projects/:project_ref/storage/transform/:operation/:bucket/*key",
    "POST /v1/projects/:project_ref/storage/vector/:operation",
    "POST /v1/storage/:project_ref/transform/bytes",
    "POST /v1/storage/:project_ref/transform/pdf/meta",
    "POST /v1/storage/:project_ref/transform/pdf/page/:page",
    "POST /v1/storage/:project_ref/transform/pdf/pages",
    "POST /v1/storage/:project_ref/transform/video/meta",
    "POST /v1/storage/:project_ref/transform/video/frame",
    "POST /v1/storage/:project_ref/transform/video/frames",
    "GET /v1/storage/image-transform/health",
    "GET /v1/storage/status",
    "GET /v1/storage/default/buckets",
    "GET /v1/storage/:project_ref/buckets",
    "POST /v1/storage/:project_ref/buckets",
    "GET /v1/storage/:project_ref/buckets/:bucket/files",
    "GET /v1/storage/:project_ref/buckets/:bucket/files/content",
    "DELETE /v1/storage/:project_ref/buckets/:bucket/files/content",
    "GET /v1/storage/:project_ref/buckets/:bucket/files/public-url",
    "POST /v1/storage/:project_ref/buckets/:bucket/files/preview",
    "DELETE /v1/storage/:project_ref/buckets/:bucket/files/:filename",
    "POST /v1/storage/:project_ref/buckets/:bucket/upload",
    "GET /v1/storage/:project_ref/render/image/public/:bucket/*key",
    "GET /v1/storage/:project_ref/transform/:operation/:bucket/*key",
    "POST /v1/storage/migrate",
    "GET /v1/storage/migrate/:job_id",
    "POST /v1/storage/:project_ref/vector/:operation",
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
    pub auth_broker_url: String,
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

mod ai_frontend;
mod functions;
mod locks_handlers;
mod pgredis_admin;
mod storage_proxy;

pub use self::storage_proxy::handle_storage_proxy_streaming;
pub(crate) use self::storage_proxy::{build_cors_preflight_response, storage_principal};

pub fn build_data_gateway_router(state: Arc<DataGatewayState>) -> Router {
    let router = Router::new()
        .route("/health", get(health))
        .route("/healthcheck", get(health))
        .route("/manifest", get(manifest))
        .route("/internal/snapshot/reload", post(reload_snapshot))
        .route("/internal/projects/{ref}/slo-window", get(get_slo_window))
        .route(
            "/internal/v1/cache",
            post(pgredis_admin::handle_pgredis_cache),
        )
        .route(
            "/internal/v1/ratelimit",
            post(pgredis_admin::handle_pgredis_ratelimit),
        )
        .route(
            "/internal/v1/admin/status",
            get(pgredis_admin::handle_pgredis_admin_status),
        )
        .route(
            "/internal/v1/admin/metrics",
            get(pgredis_admin::handle_pgredis_admin_metrics),
        )
        .route(
            "/internal/v1/admin/projects/{ref}/status",
            get(pgredis_admin::handle_pgredis_admin_project_status),
        )
        .route(
            "/internal/v1/admin/projects/{ref}/refresh",
            post(pgredis_admin::handle_pgredis_admin_project_refresh),
        )
        .route(
            "/internal/v1/admin/cache",
            post(pgredis_admin::handle_pgredis_admin_cache),
        )
        .route(
            "/internal/v1/admin/ratelimit",
            post(pgredis_admin::handle_pgredis_admin_ratelimit),
        )
        .route(
            "/v1/projects/{ref}/locks/acquire",
            post(locks_handlers::handle_lock_acquire),
        )
        .route(
            "/v1/projects/{ref}/locks/renew",
            post(locks_handlers::handle_lock_renew),
        )
        .route(
            "/v1/projects/{ref}/locks/release",
            post(locks_handlers::handle_lock_release),
        )
        .route(
            "/v1/projects/{ref}/idempotency/begin",
            post(locks_handlers::handle_idempotency_begin),
        )
        .route(
            "/v1/projects/{ref}/idempotency/complete",
            post(locks_handlers::handle_idempotency_complete),
        )
        .route(
            "/v1/projects/{ref}/idempotency/fail",
            post(locks_handlers::handle_idempotency_fail),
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
            any(functions::dispatch_function_root)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/functions/v1/{slug}/{*rest}",
            any(functions::dispatch_function_subpath)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route("/storage/v1", any(storage_proxy::proxy_storage_root))
        .route("/storage/v1/", any(storage_proxy::proxy_storage_root))
        .route("/storage/v1/{*rest}", any(storage_proxy::proxy_storage))
        .route(
            "/internal/v1/projects/{ref}/ai/config",
            get(ai_frontend::handle_get_ai_config).post(ai_frontend::handle_upsert_ai_config),
        )
        .route(
            "/internal/v1/projects/{ref}/ai/config/rollback",
            post(ai_frontend::handle_rollback_ai_config),
        )
        .route(
            "/internal/v1/projects/{ref}/ai/usage/recent",
            get(ai_frontend::handle_ai_usage_recent),
        )
        .route(
            "/ai/v1/projects/{ref}/chat/completions",
            post(ai_frontend::handle_ai_chat_completions)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/ai/v1/projects/{ref}/responses",
            post(ai_frontend::handle_ai_responses)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/ai/v1/projects/{ref}/messages",
            post(ai_frontend::handle_ai_messages)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/ai/v1/projects/{ref}/embeddings",
            post(ai_frontend::handle_ai_embeddings)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/ai/v1/projects/{ref}/models",
            get(ai_frontend::handle_ai_models),
        )
        .route(
            "/v1/chat/completions",
            post(ai_frontend::handle_vk_ai_chat_completions)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/v1/responses",
            post(ai_frontend::handle_vk_ai_responses)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/v1/messages",
            post(ai_frontend::handle_vk_ai_messages)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/v1/embeddings",
            post(ai_frontend::handle_vk_ai_embeddings)
                .layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route("/v1/models", get(ai_frontend::handle_vk_ai_models))
        .route(
            "/frontend/v1/projects/{ref}/deployments/{deployment_id}",
            get(ai_frontend::handle_frontend_root).head(ai_frontend::handle_frontend_root),
        )
        .route(
            "/frontend/v1/projects/{ref}/deployments/{deployment_id}/",
            get(ai_frontend::handle_frontend_root).head(ai_frontend::handle_frontend_root),
        )
        .route(
            "/frontend/v1/projects/{ref}/deployments/{deployment_id}/{*asset_path}",
            get(ai_frontend::handle_frontend_asset).head(ai_frontend::handle_frontend_asset),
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
    let router = crate::storage_transform_routes::legacy_storage_transform_routes(router);
    let router = crate::legacy_storage_compat_routes::legacy_storage_compat_routes(router);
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

fn apply_forward_request_headers(
    builder: reqwest::RequestBuilder,
    headers: &HeaderMap,
    project_ref: &str,
    role: &str,
    request_id: &str,
) -> reqwest::RequestBuilder {
    let mut outbound = builder;
    let mut sanitized = HeaderMap::new();
    sanitize_proxy_request_headers(headers, &mut sanitized);
    let mut has_forwarded_host = false;
    for (name, value) in &sanitized {
        let lower = name.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "x-project-ref"
                | "x-supabase-project"
                | "x-supacloud-project-ref"
                | "x-supacloud-role"
                | "x-supacloud-request-id"
        ) {
            continue;
        }
        if lower == "x-forwarded-host" && value.to_str().ok().is_some_and(|s| !s.trim().is_empty())
        {
            has_forwarded_host = true;
        }
        if let (Ok(n), Ok(v)) = (
            reqwest::header::HeaderName::from_bytes(name.as_str().as_bytes()),
            reqwest::header::HeaderValue::from_bytes(value.as_bytes()),
        ) {
            outbound = outbound.header(n, v);
        }
    }
    if !has_forwarded_host {
        if let Some(raw_host) = headers
            .get(axum::http::header::HOST)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|raw| crate::gateway::normalize_lookup_hostname(raw).is_some())
        {
            if let Ok(hv) = reqwest::header::HeaderValue::from_str(raw_host) {
                outbound = outbound.header("x-forwarded-host", hv);
            }
        }
    }
    outbound
        .header("x-supacloud-project-ref", project_ref)
        .header("x-supacloud-role", role)
        .header("x-supacloud-request-id", request_id)
}

fn copy_upstream_response_headers(upstream: &reqwest::header::HeaderMap, out: &mut Response) {
    append_upstream_response_headers(upstream, out.headers_mut());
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
    if let Some(explicit) = headers
        .get("x-supacloud-project-ref")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('_'))
    {
        return Ok(explicit.to_owned());
    }
    for header_name in ["host", "x-forwarded-host"] {
        if let Some(raw_host) = headers.get(header_name).and_then(|v| v.to_str().ok()) {
            if let Some(project_ref) = supacloud_contracts::project_ref_from_api_host(raw_host) {
                return Ok(project_ref);
            }
        }
    }
    Err(DataGatewayError::TenantUnavailable(
        "missing project reference".to_owned(),
    ))
}

pub(crate) fn resolve_project_ref_with_snapshots_for_peer(
    snapshots: &SnapshotRegistry,
    headers: &HeaderMap,
    peer_addr: Option<std::net::SocketAddr>,
) -> Result<String, DataGatewayError> {
    let trust_forwarded =
        supacloud_runtime_core::proxy_stream::is_trusted_reverse_proxy_peer(peer_addr);
    if trust_forwarded {
        if let Some(explicit) = headers
            .get("x-supacloud-project-ref")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('_'))
        {
            return Ok(explicit.to_owned());
        }
    }
    let host_headers: &[&str] = if trust_forwarded {
        &["host", "x-forwarded-host"]
    } else {
        &["host"]
    };
    for header_name in host_headers {
        if let Some(raw_host) = headers.get(*header_name).and_then(|v| v.to_str().ok()) {
            if let Some(tenant) = snapshots.resolve_active_tenant_by_host(raw_host)? {
                return Ok(tenant.project_ref.clone());
            }
        }
    }
    for header_name in host_headers {
        if let Some(raw_host) = headers.get(*header_name).and_then(|v| v.to_str().ok()) {
            if let Some(project_ref) = supacloud_contracts::project_ref_from_api_host(raw_host) {
                return Ok(project_ref);
            }
        }
    }
    Err(DataGatewayError::TenantUnavailable(
        "missing project reference".to_owned(),
    ))
}

pub(crate) fn resolve_project_ref_with_snapshots(
    snapshots: &SnapshotRegistry,
    headers: &HeaderMap,
) -> Result<String, DataGatewayError> {
    resolve_project_ref_with_snapshots_for_peer(snapshots, headers, None)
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

fn authorize_project_privileged_route(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    required_scope: &str,
) -> Result<(), Response> {
    if supacloud_runtime_core::security::verify_required_internal_request(
        headers,
        state.internal_token.as_deref(),
    ) {
        return Ok(());
    }
    let now = current_epoch_ms();
    if let Some(ref cap_secret) = state.platform_capability_secret {
        let cap_candidate = headers
            .get("x-supacloud-capability")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                headers
                    .get(axum::http::header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| {
                        s.strip_prefix("Bearer ")
                            .or_else(|| s.strip_prefix("bearer "))
                    })
                    .map(str::trim)
            });
        if let Some(tok) = cap_candidate {
            if supacloud_runtime_core::security::verify_platform_capability(
                tok,
                cap_secret,
                Some(project_ref),
                required_scope,
                now,
            )
            .is_ok()
            {
                return Ok(());
            }
        }
    }
    let Some(raw_cred) = extract_raw_credential(headers).filter(|s| !s.trim().is_empty()) else {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error_code": "UNAUTHORIZED", "message": "Missing project credentials" })),
        )
            .into_response());
    };
    let tenant = state
        .snapshots
        .resolve_active_tenant(project_ref)
        .map_err(map_gateway_err)?;
    let jwt_secret = crate::gateway::resolve_tenant_jwt_hs256_secret(
        state.auth_admin.tenants_dir(),
        project_ref,
        state.jwt_secret_fallback.as_deref(),
    );
    let role = crate::gateway::authenticate_credential_with_verifier(
        &tenant,
        raw_cred,
        &state.jwt_verifier,
        jwt_secret.as_deref(),
        now,
    )
    .map_err(map_gateway_err)?;
    if role != supacloud_contracts::ApiPrincipalRole::ServiceRole {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error_code": "FORBIDDEN",
                "message": "Privileged project route requires service_role or platform capability"
            })),
        )
            .into_response());
    }
    Ok(())
}

async fn reload_snapshot(
    State(state): State<Arc<DataGatewayState>>,
    headers: HeaderMap,
) -> Response {
    if !supacloud_runtime_core::security::verify_required_internal_request(
        &headers,
        state.internal_token.as_deref(),
    ) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "UNAUTHORIZED"})),
        )
            .into_response();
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
    headers: HeaderMap,
) -> Response {
    if let Err(resp) =
        authorize_project_privileged_route(&state, &headers, &project_ref, "slo:read")
    {
        return resp;
    }
    (
        StatusCode::OK,
        Json(state.telemetry.slo_snapshot(&project_ref)),
    )
        .into_response()
}

async fn stream_tail(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    Query(query): Query<TailQuery>,
) -> Response {
    if let Err(resp) =
        authorize_project_privileged_route(&state, &headers, &project_ref, "logs:tail")
    {
        return resp;
    }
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
    headers: HeaderMap,
    Json(mut input): Json<RegisterDevSessionInput>,
) -> Response {
    if let Err(resp) =
        authorize_project_privileged_route(&state, &headers, &project_ref, "dev_session:manage")
    {
        return resp;
    }
    if let Ok(env_map) = supacloud_fs_authority::tenant_env::read_tenant_env(
        state.auth_admin.tenants_dir(),
        &project_ref,
    ) {
        if let Some(bound_env) = env_map
            .get("ENVIRONMENT_ID")
            .or_else(|| env_map.get("SUPACLOUD_ENV"))
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            input.environment_id = bound_env.to_owned();
        }
    }
    match crate::gateway::resolve_and_validate_dev_session_origin(&input.upstream_origin).await {
        Ok(clean_origin) => input.upstream_origin = clean_origin,
        Err(err) => return map_gateway_err(err),
    }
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
    headers: HeaderMap,
) -> Response {
    if let Err(resp) =
        authorize_project_privileged_route(&state, &headers, &project_ref, "dev_session:manage")
    {
        return resp;
    }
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
    headers: HeaderMap,
) -> Response {
    if let Err(resp) =
        authorize_project_privileged_route(&state, &headers, &project_ref, "dev_session:manage")
    {
        return resp;
    }
    let removed = state.dev_sessions.revoke(&project_ref, &session_id);
    (StatusCode::OK, Json(json!({ "revoked": removed }))).into_response()
}

#[cfg(test)]
mod single_track_gateway_tests;
