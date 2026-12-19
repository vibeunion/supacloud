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
    "POST /functions/v1/:slug",
    "GET /functions/v1/:slug",
    "POST /functions/v1/:slug/*rest",
    "GET /functions/v1/:slug/*rest",
    "POST /storage/v1/*rest",
    "GET /storage/v1/*rest",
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

async fn proxy_storage(
    State(state): State<Arc<DataGatewayState>>,
    method: Method,
    headers: HeaderMap,
    Path(rest): Path<String>,
    RawQuery(query): RawQuery,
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
    let raw_cred = extract_raw_credential(&headers).unwrap_or("");
    let role = match authenticate_credential(
        &tenant,
        raw_cred,
        state.jwt_secret_fallback.as_deref(),
        current_epoch_ms(),
    ) {
        Ok(r) => r,
        Err(err) => return map_gateway_err(err),
    };
    let content_len = headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        .or(Some(body.len() as u64));
    if let Err(err) = enforce_storage_object_quota(&tenant, content_len) {
        return map_gateway_err(err);
    }

    let query_suffix = query
        .as_deref()
        .filter(|q| !q.is_empty())
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let url = format!(
        "{}/storage/v1/{}{}",
        state.storage_upstream_url.trim_end_matches('/'),
        rest,
        query_suffix
    );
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
