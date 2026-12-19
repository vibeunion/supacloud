use crate::pool::{SupervisorError, WorkerPoolSupervisor};
use axum::{
    extract::{Path, RawQuery, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use supacloud_runtime_core::{health_payload, BoundaryManifest};
use tower_http::trace::TraceLayer;

pub const WORKER_SUPERVISOR_ROUTES: &[&str] = &[
    "GET /health",
    "GET /healthcheck",
    "GET /manifest",
    "GET /internal/runtime-compat",
    "GET /internal/pool-metrics",
    "POST /internal/preheat-batch",
    "POST /internal/retire-worker",
    "POST /dispatch/:project_ref/:slug",
    "GET /dispatch/:project_ref/:slug",
    "POST /dispatch/:project_ref/:slug/*rest",
    "GET /dispatch/:project_ref/:slug/*rest",
];

pub struct SupervisorHttpState {
    pub pool: Arc<WorkerPoolSupervisor>,
    pub bun_worker_url: String,
    pub http: reqwest::Client,
}

#[derive(Debug, Deserialize)]
pub struct PreheatMemberInput {
    pub slug: String,
    pub version: String,
    pub compat_epoch: Option<u32>,
}

#[derive(Debug, Deserialize)]
pub struct PreheatBatchRequest {
    pub project_ref: String,
    pub members: Vec<PreheatMemberInput>,
}

#[derive(Debug, Deserialize)]
pub struct RetireWorkerRequest {
    pub worker_id: String,
}

pub fn build_supervisor_router(state: Arc<SupervisorHttpState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/healthcheck", get(health))
        .route("/manifest", get(manifest))
        .route("/internal/runtime-compat", get(runtime_compat))
        .route("/internal/pool-metrics", get(pool_metrics))
        .route("/internal/preheat-batch", post(preheat_batch))
        .route("/internal/retire-worker", post(retire_worker))
        .route("/dispatch/{project_ref}/{slug}", any(dispatch_root))
        .route(
            "/dispatch/{project_ref}/{slug}/{*rest}",
            any(dispatch_subpath),
        )
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn health() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(health_payload(
            "supacloud-worker-supervisor/rust",
            env!("CARGO_PKG_VERSION"),
        )),
    )
}

async fn manifest() -> impl IntoResponse {
    let mut m = BoundaryManifest::new("worker-supervisor", env!("CARGO_PKG_VERSION"), "axum-tower");
    m.capabilities.extend([
        "worker-lifecycle-drain".to_owned(),
        "pid-quarantine-fence".to_owned(),
        "tenant-fair-share-backpressure".to_owned(),
        "edge-runtime-compat-v1".to_owned(),
    ]);
    m.routes
        .extend(WORKER_SUPERVISOR_ROUTES.iter().map(|r| (*r).to_owned()));
    Json(m)
}

async fn runtime_compat(State(state): State<Arc<SupervisorHttpState>>) -> impl IntoResponse {
    let w = &state.pool.compat_window;
    (
        StatusCode::OK,
        Json(json!({
            "schema": "supacloud.edge-runtime-compat.v1",
            "min_supported_epoch": w.min_supported_epoch,
            "max_supported_epoch": w.max_supported_epoch,
            "deprecated_below_epoch": w.deprecated_below_epoch,
        })),
    )
}

async fn pool_metrics(State(state): State<Arc<SupervisorHttpState>>) -> impl IntoResponse {
    (StatusCode::OK, Json(state.pool.metrics()))
}

async fn preheat_batch(
    State(state): State<Arc<SupervisorHttpState>>,
    Json(req): Json<PreheatBatchRequest>,
) -> Response {
    let mut attestations = Vec::with_capacity(req.members.len());
    for m in &req.members {
        let epoch = m.compat_epoch.unwrap_or(2);
        match state.pool.compat_window.check_admission(epoch) {
            Ok(warning) => attestations.push(json!({
                "slug": m.slug,
                "version": m.version,
                "ready": true,
                "deprecation_warning": warning,
            })),
            Err(err) => {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({
                        "ok": false,
                        "project_ref": req.project_ref,
                        "error": err.to_string(),
                    })),
                )
                    .into_response();
            }
        }
    }
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "project_ref": req.project_ref,
            "attestations": attestations,
        })),
    )
        .into_response()
}

async fn retire_worker(
    State(state): State<Arc<SupervisorHttpState>>,
    Json(req): Json<RetireWorkerRequest>,
) -> impl IntoResponse {
    let outcome = state.pool.retire_worker_and_replace(&req.worker_id).await;
    (
        StatusCode::OK,
        Json(json!({ "worker_id": req.worker_id, "terminal_state": outcome })),
    )
}

fn map_sup_err(err: SupervisorError) -> Response {
    let status = match &err {
        SupervisorError::TenantConcurrencyExceeded { .. } => StatusCode::TOO_MANY_REQUESTS,
        SupervisorError::CompatEpochTooNew { .. }
        | SupervisorError::CompatEpochRetired { .. }
        | SupervisorError::NoHealthyWorker => StatusCode::SERVICE_UNAVAILABLE,
        SupervisorError::ExecutionFailed(_) => StatusCode::BAD_GATEWAY,
    };
    (status, Json(json!({ "error": err.to_string() }))).into_response()
}

async fn dispatch_root(
    State(state): State<Arc<SupervisorHttpState>>,
    method: Method,
    headers: HeaderMap,
    Path((project_ref, slug)): Path<(String, String)>,
    RawQuery(query): RawQuery,
    body: axum::body::Bytes,
) -> Response {
    forward_to_bun_worker(
        state,
        method,
        headers,
        project_ref,
        slug,
        append_query("/".to_owned(), query),
        body,
    )
    .await
}

async fn dispatch_subpath(
    State(state): State<Arc<SupervisorHttpState>>,
    method: Method,
    headers: HeaderMap,
    Path((project_ref, slug, rest)): Path<(String, String, String)>,
    RawQuery(query): RawQuery,
    body: axum::body::Bytes,
) -> Response {
    forward_to_bun_worker(
        state,
        method,
        headers,
        project_ref,
        slug,
        append_query(format!("/{rest}"), query),
        body,
    )
    .await
}

fn append_query(path: String, query: Option<String>) -> String {
    match query.as_deref().filter(|q| !q.is_empty()) {
        Some(q) => format!("{path}?{q}"),
        None => path,
    }
}

async fn forward_to_bun_worker(
    state: Arc<SupervisorHttpState>,
    method: Method,
    headers: HeaderMap,
    project_ref: String,
    slug: String,
    subpath: String,
    body: axum::body::Bytes,
) -> Response {
    let epoch = headers
        .get("x-supacloud-compat-epoch")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(2);

    let (_permit, warning) = match state.pool.admit_execution(&project_ref, epoch) {
        Ok(res) => res,
        Err(err) => return map_sup_err(err),
    };

    // Edge Runtime exposes `/<slug>` and reads the tenant from `x-project-ref`.
    let target = format!(
        "{}/{}{}",
        state.bun_worker_url.trim_end_matches('/'),
        slug,
        subpath
    );
    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::POST);
    let mut outbound = state.http.request(req_method, &target);
    for (name, value) in &headers {
        let lower = name.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host"
                | "content-length"
                | "connection"
                | "keep-alive"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "x-project-ref"
                | "x-supacloud-project-ref"
        ) {
            continue;
        }
        if let (Ok(n), Ok(v)) = (
            reqwest::header::HeaderName::from_bytes(name.as_str().as_bytes()),
            reqwest::header::HeaderValue::from_bytes(value.as_bytes()),
        ) {
            outbound = outbound.header(n, v);
        }
    }
    outbound = outbound
        .header("x-project-ref", &project_ref)
        .header("x-supacloud-project-ref", &project_ref)
        .body(body.to_vec());
    match outbound.send().await {
        Ok(resp) => {
            let code =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let bytes = resp.bytes().await.unwrap_or_default();
            let mut out = (code, bytes).into_response();
            for (name, value) in &resp_headers {
                let lower = name.as_str().to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "connection"
                        | "keep-alive"
                        | "proxy-authenticate"
                        | "proxy-authorization"
                        | "te"
                        | "trailer"
                        | "transfer-encoding"
                        | "upgrade"
                        | "content-length"
                ) {
                    continue;
                }
                if let (Ok(n), Ok(v)) = (
                    axum::http::HeaderName::from_bytes(name.as_str().as_bytes()),
                    axum::http::HeaderValue::from_bytes(value.as_bytes()),
                ) {
                    out.headers_mut().insert(n, v);
                }
            }
            if let Some(w) = warning {
                if let Ok(hv) = axum::http::HeaderValue::from_str(&w) {
                    out.headers_mut()
                        .insert("x-supacloud-compat-deprecation", hv);
                }
            }
            out
        }
        Err(err) => map_sup_err(SupervisorError::ExecutionFailed(err.to_string())),
    }
}
