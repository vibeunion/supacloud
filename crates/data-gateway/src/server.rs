use crate::gateway::{
    authenticate_credential, current_epoch_ms, enforce_storage_object_quota, format_sse_tail_frame,
    is_background_invocation, BackgroundQueueItem, BackgroundQueuePort, DataGatewayError,
    DevSessionRegistry, RegisterDevSessionInput, SnapshotRegistry, TailTelemetryEvent,
    TelemetryHub,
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
use serde_json::json;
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
    pub worker_supervisor_url: String,
    pub storage_upstream_url: String,
    pub jwt_secret_fallback: Option<Vec<u8>>,
    pub internal_token: Option<String>,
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

async fn health() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(health_payload(
            "supacloud-data-gateway/rust",
            env!("CARGO_PKG_VERSION"),
        )),
    )
}

async fn manifest() -> impl IntoResponse {
    let mut m = BoundaryManifest::new("data-gateway", env!("CARGO_PKG_VERSION"), "axum-tower");
    m.capabilities.extend([
        "signed-snapshot-auth".to_owned(),
        "opaque-sb-key-direct".to_owned(),
        "background-pgmq-admission".to_owned(),
        "realtime-invocation-tail".to_owned(),
        "ssh-free-dev-remote".to_owned(),
    ]);
    m.routes
        .extend(DATA_GATEWAY_ROUTES.iter().map(|r| (*r).to_owned()));
    Json(m)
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
        let ok = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            .is_some_and(|t| t == expected);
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

const DEFAULT_CORS_ALLOW_HEADERS: &str = "authorization, apikey, content-type, x-client-info, x-upsert, tus-resumable, upload-length, upload-offset, upload-metadata, upload-defer-length, upload-concat, range, cache-control, x-supacloud-dev-session";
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
                opaque_keys: vec![OpaqueKeyDigestEntry {
                    key_id: "k1".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_publishable_demo"),
                    role: ApiPrincipalRole::Anon,
                    expires_at_ms: None,
                }],
                jwks_public_keys: Vec::new(),
                background_routes: BTreeMap::new(),
                active_function_release_id: None,
                active_frontend_release_id: None,
            },
        );
        let mut snap = DataPlaneSnapshot::unsigned(1, "2026-12-19T00:00:00Z", false, tenants);
        let store = SnapshotFileStore::new(tmp.path());
        store.publish_signed(&mut snap, &key).unwrap();
        let closed_loopback = format!("{}://127.0.0.1:9", "http");
        Arc::new(DataGatewayState {
            snapshots: Arc::new(SnapshotRegistry::new(store, key, snap)),
            queue: Arc::new(NoopQueue),
            telemetry: Arc::new(TelemetryHub::new(64)),
            dev_sessions: Arc::new(DevSessionRegistry::default()),
            worker_supervisor_url: closed_loopback,
            storage_upstream_url,
            jwt_secret_fallback: None,
            internal_token: None,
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
}
