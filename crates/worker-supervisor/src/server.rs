use crate::async_scheduler::{
    ActiveTaskAbortRegistry, AsyncSchedulerMetrics, AsyncSchedulerRuntime,
};
use crate::hotpath_admission::{
    normalize_accounting_batch, AccountingRequestWire, BoundedAdmissionController,
    BoundedAdmissionEvaluateRequest, BoundedAdmissionReleaseRequest,
};
use crate::outbox_relay::{
    evaluate_approval_sla_sweep, evaluate_outbox_outcomes, plan_outbox_batch,
    ApprovalSlaEvaluateRequest, OutboxBatchPlanRequest, OutboxEvaluateOutcomesRequest,
};
use crate::poller_wakeup::{
    pgmq_wakeup_channel, AdaptivePollerCoordinator, PollEvaluateRequest, WakeupSignalRequest,
};
use crate::pool::{
    SupervisorCompatWindowExt, SupervisorError, WorkerPoolSupervisor,
    CURRENT_EDGE_RUNTIME_COMPAT_EPOCH, EDGE_RUNTIME_SUPPORTED_COMPAT_FLAGS,
    MIN_EDGE_RUNTIME_COMPAT_EPOCH,
};
use axum::{
    extract::{Path, RawQuery, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use supacloud_runtime_core::{health_payload, BoundaryManifest};
use tower_http::trace::TraceLayer;

pub const WORKER_SUPERVISOR_ROUTES: &[&str] = &[
    "GET /health",
    "GET /healthcheck",
    "GET /manifest",
    "GET /metrics",
    "GET /internal/runtime-compat",
    "GET /internal/pool-metrics",
    "GET /internal/scheduler-metrics",
    "POST /internal/preheat-batch",
    "POST /internal/retire-worker",
    "POST /internal/tasks/:task_id/cancel",
    "POST /v1/accounting/normalize",
    "POST /v1/polling/evaluate",
    "POST /v1/wakeup/channel",
    "POST /v1/wakeup/signal",
    "POST /v1/admission/evaluate",
    "POST /v1/admission/release",
    "POST /v1/outbox/plan-batch",
    "POST /v1/outbox/evaluate-outcomes",
    "POST /v1/sla/evaluate",
    "POST /v1/notifications/plan-batches",
    "POST /v1/notifications/evaluate-outcome",
    "POST /v1/logs/redact",
    "POST /dispatch/:project_ref/:slug",
    "GET /dispatch/:project_ref/:slug",
    "POST /dispatch/:project_ref/:slug/*rest",
    "GET /dispatch/:project_ref/:slug/*rest",
];

pub struct SupervisorHttpState {
    pub pool: Arc<WorkerPoolSupervisor>,
    pub bun_worker_url: String,
    pub bun_worker_tcp_fallback_url: Option<String>,
    pub http: reqwest::Client,
    pub scheduler_metrics: Arc<AsyncSchedulerMetrics>,
    pub task_aborts: Arc<ActiveTaskAbortRegistry>,
    pub scheduler_runtime: Option<Arc<AsyncSchedulerRuntime>>,
    pub log_pipeline_metrics: Option<Arc<crate::log_pipeline::LogPipelineMetrics>>,
    pub poller_coordinator: Arc<AdaptivePollerCoordinator>,
    pub bounded_admission: Arc<BoundedAdmissionController>,
    pub internal_token: Option<String>,
}

impl SupervisorHttpState {
    /// Attaches a `PeerMeshNode` to `poller_coordinator`, `scheduler_runtime` (when active),
    /// or a standalone `MeshChannel::TaskCancel` listener on `task_aborts`.
    pub fn attach_cluster_mesh(
        &self,
        mesh: Arc<supacloud_runtime_core::cluster_mesh::PeerMeshNode>,
    ) {
        self.poller_coordinator
            .attach_cluster_mesh(Arc::clone(&mesh));
        if let Some(ref rt) = self.scheduler_runtime {
            rt.attach_cluster_mesh(mesh);
        } else {
            let aborts = Arc::clone(&self.task_aborts);
            let metrics = Arc::clone(&self.scheduler_metrics);
            mesh.on_receive(move |env| {
                if env.channel != supacloud_runtime_core::cluster_mesh::MeshChannel::TaskCancel {
                    return;
                }
                metrics
                    .mesh_task_cancels_received
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let parsed = serde_json::from_slice::<crate::async_scheduler::TaskCancelMeshWire>(
                    &env.payload,
                )
                .ok();
                let task_id = parsed
                    .as_ref()
                    .map(|p| p.task_id.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(env.topic.as_str());
                let attempt = parsed.as_ref().and_then(|p| p.attempt);
                let _ = aborts.abort(task_id, attempt);
            });
        }
    }

    pub fn broadcast_task_cancel(&self, task_id: &str, attempt: Option<i32>) -> usize {
        let Some(mesh) = self.poller_coordinator.mesh() else {
            return 0;
        };
        let wire = crate::async_scheduler::TaskCancelMeshWire {
            task_id: task_id.to_owned(),
            attempt,
        };
        let Ok(bytes) = serde_json::to_vec(&wire) else {
            return 0;
        };
        mesh.broadcast(
            supacloud_runtime_core::cluster_mesh::MeshChannel::TaskCancel,
            None,
            task_id,
            bytes,
        )
    }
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

#[derive(Debug, Default, Deserialize)]
pub struct CancelTaskRequest {
    pub attempt: Option<i32>,
}

pub type OptionalWorkerClusterSync = Option<Arc<crate::cluster_sync::WorkerClusterSync>>;

pub fn build_supervisor_router(state: Arc<SupervisorHttpState>) -> Router {
    build_supervisor_router_with_cluster_sync(state, None)
}

pub fn build_supervisor_router_with_cluster_sync(
    state: Arc<SupervisorHttpState>,
    cluster_sync: OptionalWorkerClusterSync,
) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/healthcheck", get(health))
        .route("/manifest", get(manifest))
        .route("/metrics", get(prometheus_metrics))
        .route("/internal/runtime-compat", get(runtime_compat))
        .route("/internal/pool-metrics", get(pool_metrics))
        .route("/internal/scheduler-metrics", get(scheduler_metrics))
        .route("/internal/preheat-batch", post(preheat_batch))
        .route("/internal/retire-worker", post(retire_worker))
        .route("/internal/tasks/{task_id}/cancel", post(cancel_active_task))
        .route(
            "/v1/accounting/normalize",
            post(normalize_accounting_endpoint),
        )
        .route("/v1/polling/evaluate", post(evaluate_polling_endpoint))
        .route("/v1/wakeup/channel", post(resolve_wakeup_channel_endpoint))
        .route("/v1/wakeup/signal", post(signal_wakeup_endpoint))
        .route(
            "/v1/admission/evaluate",
            post(evaluate_bounded_admission_endpoint),
        )
        .route(
            "/v1/admission/release",
            post(release_bounded_admission_endpoint),
        )
        .route("/v1/outbox/plan-batch", post(plan_outbox_batch_endpoint))
        .route(
            "/v1/outbox/evaluate-outcomes",
            post(evaluate_outbox_outcomes_endpoint),
        )
        .route("/v1/sla/evaluate", post(evaluate_approval_sla_endpoint))
        .route(
            "/v1/notifications/plan-batches",
            post(plan_notification_batches_endpoint),
        )
        .route(
            "/v1/notifications/evaluate-outcome",
            post(evaluate_notification_outcome_endpoint),
        )
        .route("/v1/logs/redact", post(redact_log_message_endpoint))
        .route(
            "/dispatch/{project_ref}/{slug}",
            any(dispatch_root).layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .route(
            "/dispatch/{project_ref}/{slug}/{*rest}",
            any(dispatch_subpath).layer(axum::extract::DefaultBodyLimit::max(30 * 1024 * 1024)),
        )
        .layer(axum::Extension(cluster_sync))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn health(State(state): State<Arc<SupervisorHttpState>>) -> impl IntoResponse {
    let mut base = serde_json::to_value(health_payload(
        "supacloud-worker-supervisor/rust",
        env!("CARGO_PKG_VERSION"),
    ))
    .unwrap_or_else(|_| json!({ "status": "healthy" }));
    if let Some(obj) = base.as_object_mut() {
        obj.insert(
            "asyncSchedulerEnabled".to_owned(),
            Value::Bool(state.scheduler_runtime.is_some()),
        );
        obj.insert(
            "logPipelineEnabled".to_owned(),
            Value::Bool(state.log_pipeline_metrics.is_some()),
        );
        obj.insert("workerHotPathV1Enabled".to_owned(), Value::Bool(true));
    }
    (StatusCode::OK, Json(base))
}

async fn manifest() -> impl IntoResponse {
    let mut m = BoundaryManifest::new("worker-supervisor", env!("CARGO_PKG_VERSION"), "axum-tower");
    m.capabilities.extend([
        "worker-lifecycle-drain".to_owned(),
        "pid-quarantine-fence".to_owned(),
        "tenant-fair-share-backpressure".to_owned(),
        "edge-runtime-compat-v1".to_owned(),
        "async-background-edge-function-worker".to_owned(),
        "timezone-cron-and-oneshot-scheduler".to_owned(),
        "outbound-webhook-hmac-dispatcher".to_owned(),
        "victorialogs-and-log-drain-pipeline".to_owned(),
        "adaptive-pgmq-poller-and-wakeup-coalescer-v1".to_owned(),
        "regional-pgmq-and-background-task-affinity-v1".to_owned(),
        "bounded-admission-and-fnv1a-shard-router-v1".to_owned(),
        "outbox-relay-planner-and-approval-sla-sweeper-v1".to_owned(),
    ]);
    m.routes
        .extend(WORKER_SUPERVISOR_ROUTES.iter().map(|r| (*r).to_owned()));
    Json(m)
}

async fn runtime_compat(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    let w = &state.pool.compat_window;
    let effective_min = w.min_supported_epoch.max(MIN_EDGE_RUNTIME_COMPAT_EPOCH);
    let deprecated_below = (w.deprecated_below_epoch > 0).then_some(w.deprecated_below_epoch);
    (
        StatusCode::OK,
        Json(json!({
            "schema": "supacloud.edge-runtime-compat.v1",
            "min_supported_epoch": effective_min,
            "max_supported_epoch": w.max_supported_epoch,
            "current_epoch": w.current_epoch(),
            "deprecated_below_epoch": deprecated_below,
            "supported_flags": EDGE_RUNTIME_SUPPORTED_COMPAT_FLAGS,
        })),
    )
        .into_response()
}

async fn pool_metrics(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    (StatusCode::OK, Json(state.pool.metrics())).into_response()
}

async fn scheduler_metrics(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    let mut val =
        serde_json::to_value(state.scheduler_metrics.snapshot()).unwrap_or_else(|_| json!({}));
    if let Some(obj) = val.as_object_mut() {
        if obj.get("region").is_none_or(Value::is_null) {
            if let Some(reg) = state.poller_coordinator.local_region() {
                obj.insert("region".to_owned(), Value::String(reg));
            }
        }
        obj.insert(
            "pgmq_affinity".to_owned(),
            serde_json::to_value(state.poller_coordinator.affinity_stats())
                .unwrap_or_else(|_| json!({})),
        );
        if let Some(lp) = state.log_pipeline_metrics.as_ref() {
            obj.insert("log_pipeline".to_owned(), lp.snapshot());
        }
    }
    (StatusCode::OK, Json(val)).into_response()
}

async fn prometheus_metrics(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
) -> Response {
    if let Some(expected) = std::env::var("SUPACLOUD_METRICS_TOKEN")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        if !supacloud_runtime_core::security::verify_required_bearer_token(
            &headers,
            Some(&expected),
        ) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Unauthorized metrics scrape" })),
            )
                .into_response();
        }
    }

    use std::sync::atomic::Ordering;
    let claimed = state
        .scheduler_metrics
        .bg_tasks_claimed
        .load(Ordering::Relaxed);
    let retried = state
        .scheduler_metrics
        .bg_tasks_retried
        .load(Ordering::Relaxed);
    let dead_lettered = state
        .scheduler_metrics
        .bg_tasks_dead_lettered
        .load(Ordering::Relaxed);
    let failures = retried.saturating_add(dead_lettered);
    let wait_sum_ms = state
        .scheduler_metrics
        .bg_queue_wait_sum_ms
        .load(Ordering::Relaxed);
    let wait_count = state
        .scheduler_metrics
        .bg_queue_wait_count
        .load(Ordering::Relaxed);
    let pool = state.pool.metrics();
    let (log_delay_secs, drain_errors) = match state.log_pipeline_metrics.as_ref() {
        Some(lp) => (
            lp.last_ingestion_delay_ms.load(Ordering::Relaxed) as f64 / 1_000.0,
            lp.drain_errors.load(Ordering::Relaxed),
        ),
        None => (0.0, 0),
    };

    let mut out = String::with_capacity(2048);
    out.push_str(
        "# HELP supacloud_background_attempts_total Total claimed background function attempts.\n",
    );
    out.push_str("# TYPE supacloud_background_attempts_total counter\n");
    out.push_str(&format!("supacloud_background_attempts_total {claimed}\n"));
    out.push_str("# HELP supacloud_background_failures_total Total retried or dead-lettered background function attempts.\n");
    out.push_str("# TYPE supacloud_background_failures_total counter\n");
    out.push_str(&format!("supacloud_background_failures_total {failures}\n"));
    out.push_str("# HELP supacloud_background_dead_lettered_total Total dead-lettered background function tasks.\n");
    out.push_str("# TYPE supacloud_background_dead_lettered_total counter\n");
    out.push_str(&format!(
        "supacloud_background_dead_lettered_total {dead_lettered}\n"
    ));
    out.push_str("# HELP supacloud_background_queue_wait_seconds Queue wait time before background task claim in seconds.\n");
    out.push_str("# TYPE supacloud_background_queue_wait_seconds histogram\n");
    for (idx, bound) in crate::async_scheduler::BG_QUEUE_WAIT_BUCKETS_SECS
        .iter()
        .enumerate()
    {
        let count = state.scheduler_metrics.bg_queue_wait_buckets[idx].load(Ordering::Relaxed);
        out.push_str(&format!(
            "supacloud_background_queue_wait_seconds_bucket{{le=\"{bound}\"}} {count}\n"
        ));
    }
    out.push_str(&format!(
        "supacloud_background_queue_wait_seconds_bucket{{le=\"+Inf\"}} {wait_count}\n"
    ));
    out.push_str(&format!(
        "supacloud_background_queue_wait_seconds_sum {:.3}\n",
        wait_sum_ms as f64 / 1_000.0
    ));
    out.push_str(&format!(
        "supacloud_background_queue_wait_seconds_count {wait_count}\n"
    ));
    out.push_str("# HELP supacloud_worker_pool_workers Edge worker pool slot counts by state.\n");
    out.push_str("# TYPE supacloud_worker_pool_workers gauge\n");
    out.push_str(&format!(
        "supacloud_worker_pool_workers{{state=\"ready\"}} {}\n",
        pool.ready_workers
    ));
    out.push_str(&format!(
        "supacloud_worker_pool_workers{{state=\"draining\"}} {}\n",
        pool.draining_workers
    ));
    out.push_str(&format!(
        "supacloud_worker_pool_workers{{state=\"quarantined\"}} {}\n",
        pool.quarantined_workers
    ));
    out.push_str(&format!(
        "supacloud_worker_pool_workers{{state=\"closed\"}} {}\n",
        pool.closed_workers
    ));
    out.push_str("# HELP supacloud_log_ingestion_delay_seconds Latest observed log ingestion lag in seconds.\n");
    out.push_str("# TYPE supacloud_log_ingestion_delay_seconds gauge\n");
    out.push_str(&format!(
        "supacloud_log_ingestion_delay_seconds {log_delay_secs:.3}\n"
    ));
    out.push_str(
        "# HELP supacloud_log_drain_errors_total Total outbound log drain forwarding errors.\n",
    );
    out.push_str("# TYPE supacloud_log_drain_errors_total counter\n");
    out.push_str(&format!(
        "supacloud_log_drain_errors_total {drain_errors}\n"
    ));

    let same_reg = state
        .scheduler_metrics
        .bg_claimed_same_region
        .load(Ordering::Relaxed);
    let unpinned = state
        .scheduler_metrics
        .bg_claimed_unpinned
        .load(Ordering::Relaxed);
    let failover_no_peer = state
        .scheduler_metrics
        .bg_claimed_failover_no_peer
        .load(Ordering::Relaxed);
    let cross_region_steal = state
        .scheduler_metrics
        .bg_claimed_cross_region_steal
        .load(Ordering::Relaxed);
    let mesh_wakes = state
        .scheduler_metrics
        .mesh_task_wakes_received
        .load(Ordering::Relaxed);
    let mesh_cancels = state
        .scheduler_metrics
        .mesh_task_cancels_received
        .load(Ordering::Relaxed);
    let pgmq_stats = state.poller_coordinator.affinity_stats();

    out.push_str("# HELP supacloud_background_claims_by_locality_total Claimed background tasks partitioned by regional affinity locality.\n");
    out.push_str("# TYPE supacloud_background_claims_by_locality_total counter\n");
    out.push_str(&format!(
        "supacloud_background_claims_by_locality_total{{locality=\"same_region\"}} {same_reg}\n"
    ));
    out.push_str(&format!(
        "supacloud_background_claims_by_locality_total{{locality=\"unpinned\"}} {unpinned}\n"
    ));
    out.push_str(&format!(
        "supacloud_background_claims_by_locality_total{{locality=\"failover_no_peer\"}} {failover_no_peer}\n"
    ));
    out.push_str(&format!(
        "supacloud_background_claims_by_locality_total{{locality=\"cross_region_steal\"}} {cross_region_steal}\n"
    ));
    out.push_str("# HELP supacloud_worker_mesh_events_total PeerMeshNode task/PGMQ coordination frames handled by this worker-supervisor.\n");
    out.push_str("# TYPE supacloud_worker_mesh_events_total counter\n");
    out.push_str(&format!(
        "supacloud_worker_mesh_events_total{{kind=\"task_wake\"}} {mesh_wakes}\n"
    ));
    out.push_str(&format!(
        "supacloud_worker_mesh_events_total{{kind=\"task_cancel\"}} {mesh_cancels}\n"
    ));
    out.push_str(&format!(
        "supacloud_worker_mesh_events_total{{kind=\"pgmq_wake_relayed\"}} {}\n",
        pgmq_stats.wakeups_relayed
    ));
    out.push_str(&format!(
        "supacloud_worker_mesh_events_total{{kind=\"pgmq_wake_received\"}} {}\n",
        pgmq_stats.wakeups_received
    ));
    out.push_str("# HELP supacloud_pgmq_cross_region_polls_deferred_total Remote-region empty PGMQ polls deferred by affinity pacing.\n");
    out.push_str("# TYPE supacloud_pgmq_cross_region_polls_deferred_total counter\n");
    out.push_str(&format!(
        "supacloud_pgmq_cross_region_polls_deferred_total {}\n",
        pgmq_stats.cross_region_polls_deferred
    ));

    (
        StatusCode::OK,
        [(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("text/plain; version=0.0.4; charset=utf-8"),
        )],
        out,
    )
        .into_response()
}

fn verify_internal_request(state: &SupervisorHttpState, headers: &HeaderMap) -> bool {
    supacloud_runtime_core::security::verify_required_internal_request(
        headers,
        state.internal_token.as_deref(),
    )
}

async fn cancel_active_task(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Path(task_id): Path<String>,
    body: Option<Json<CancelTaskRequest>>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        )
            .into_response();
    }
    let expected_attempt = body.and_then(|Json(b)| b.attempt);
    let aborted_local = state.task_aborts.abort(&task_id, expected_attempt);
    let db_cancelled = if let Some(ref rt) = state.scheduler_runtime {
        rt.cancel_task(&task_id).await.unwrap_or(false)
    } else {
        false
    };
    let mesh_peers_notified = if db_cancelled {
        state
            .poller_coordinator
            .mesh()
            .map_or(0, |m| m.peer_count())
    } else {
        state.broadcast_task_cancel(&task_id, expected_attempt)
    };
    (
        StatusCode::OK,
        Json(json!({
            "cancelled": aborted_local || db_cancelled || mesh_peers_notified > 0,
            "aborted_in_flight": aborted_local,
            "persisted": db_cancelled,
            "mesh_peers_notified": mesh_peers_notified,
        })),
    )
        .into_response()
}

async fn preheat_batch(
    State(state): State<Arc<SupervisorHttpState>>,
    cluster_sync: Option<axum::Extension<OptionalWorkerClusterSync>>,
    headers: HeaderMap,
    Json(req): Json<PreheatBatchRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    let sync_handle = cluster_sync.and_then(|axum::Extension(cs)| cs);
    let mut attestations = Vec::with_capacity(req.members.len());
    for m in &req.members {
        if let Some(ref cs) = sync_handle {
            if let Err(err) = cs
                .ensure_function_materialized(&req.project_ref, &m.slug)
                .await
            {
                tracing::warn!(
                    project_ref = %req.project_ref,
                    slug = %m.slug,
                    %err,
                    "preheat_batch cluster CAS materialization warning"
                );
            }
        }
        let epoch = m.compat_epoch.unwrap_or(CURRENT_EDGE_RUNTIME_COMPAT_EPOCH);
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
    headers: HeaderMap,
    Json(req): Json<RetireWorkerRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    let outcome = state.pool.retire_worker_and_replace(&req.worker_id).await;
    (
        StatusCode::OK,
        Json(json!({ "worker_id": req.worker_id, "terminal_state": outcome })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WakeupChannelRequest {
    queue_name: String,
}

fn map_hotpath_err(code: &'static str) -> Response {
    let status = match code {
        "WORKER_QUEUE_FULL" | "WORKER_PROJECT_FULL" | "WORKER_RATE_LIMITED" => {
            StatusCode::TOO_MANY_REQUESTS
        }
        "WORKER_PAYLOAD_TOO_LARGE" | "ACCOUNTING_BATCH_TOO_LARGE" => StatusCode::PAYLOAD_TOO_LARGE,
        _ => StatusCode::BAD_REQUEST,
    };
    (status, Json(json!({ "error": code, "code": code }))).into_response()
}

fn unauthorized_response() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "error": "Unauthorized", "code": "UNAUTHORIZED" })),
    )
        .into_response()
}

async fn normalize_accounting_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<AccountingRequestWire>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    match normalize_accounting_batch(req) {
        Ok(out) => (StatusCode::OK, Json(out)).into_response(),
        Err(code) => map_hotpath_err(code),
    }
}

async fn evaluate_polling_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<PollEvaluateRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    match state.poller_coordinator.evaluate_poll(req) {
        Ok(out) => (StatusCode::OK, Json(out)).into_response(),
        Err(code) => map_hotpath_err(code),
    }
}

async fn resolve_wakeup_channel_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<WakeupChannelRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    match pgmq_wakeup_channel(&req.queue_name) {
        Ok(channel) => (
            StatusCode::OK,
            Json(json!({ "queueName": req.queue_name, "channel": channel })),
        )
            .into_response(),
        Err(code) => map_hotpath_err(code),
    }
}

async fn signal_wakeup_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<WakeupSignalRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    match state.poller_coordinator.signal_wakeup(req) {
        Ok(out) => (StatusCode::OK, Json(out)).into_response(),
        Err(code) => map_hotpath_err(code),
    }
}

async fn evaluate_bounded_admission_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<BoundedAdmissionEvaluateRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    match state.bounded_admission.evaluate(req) {
        Ok(out) => (StatusCode::OK, Json(out)).into_response(),
        Err(code) => map_hotpath_err(code),
    }
}

async fn release_bounded_admission_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<BoundedAdmissionReleaseRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    match state.bounded_admission.release(req) {
        Ok(out) => (StatusCode::OK, Json(out)).into_response(),
        Err(code) => map_hotpath_err(code),
    }
}

async fn plan_outbox_batch_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<OutboxBatchPlanRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    match plan_outbox_batch(req) {
        Ok(out) => (StatusCode::OK, Json(out)).into_response(),
        Err(code) => map_hotpath_err(code),
    }
}

async fn evaluate_outbox_outcomes_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<OutboxEvaluateOutcomesRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    match evaluate_outbox_outcomes(req) {
        Ok(out) => (StatusCode::OK, Json(out)).into_response(),
        Err(code) => map_hotpath_err(code),
    }
}

async fn evaluate_approval_sla_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<ApprovalSlaEvaluateRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    match evaluate_approval_sla_sweep(req) {
        Ok(out) => (StatusCode::OK, Json(out)).into_response(),
        Err(code) => map_hotpath_err(code),
    }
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
    cluster_sync: Option<axum::Extension<OptionalWorkerClusterSync>>,
    method: Method,
    headers: HeaderMap,
    Path((project_ref, slug)): Path<(String, String)>,
    RawQuery(query): RawQuery,
    body: axum::body::Body,
) -> Response {
    forward_to_bun_worker(
        state,
        cluster_sync.and_then(|axum::Extension(cs)| cs),
        method,
        headers,
        (project_ref, slug, append_query(String::new(), query)),
        body,
    )
    .await
}

async fn dispatch_subpath(
    State(state): State<Arc<SupervisorHttpState>>,
    cluster_sync: Option<axum::Extension<OptionalWorkerClusterSync>>,
    method: Method,
    headers: HeaderMap,
    Path((project_ref, slug, _)): Path<(String, String, String)>,
    uri: axum::http::Uri,
    body: axum::body::Body,
) -> Response {
    let rest = uri.path().splitn(5, '/').nth(4).unwrap_or_default();
    let query = uri.query().map(str::to_owned);
    forward_to_bun_worker(
        state,
        cluster_sync.and_then(|axum::Extension(cs)| cs),
        method,
        headers,
        (project_ref, slug, append_query(format!("/{rest}"), query)),
        body,
    )
    .await
}

fn req_method_for(method: &Method) -> reqwest::Method {
    reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::POST)
}

async fn forward_to_bun_worker_tcp(
    state: &SupervisorHttpState,
    headers: &HeaderMap,
    (project_ref, worker_region): (&str, Option<&str>),
    target: &str,
    req_method: reqwest::Method,
    body: Vec<u8>,
    warning: Option<String>,
) -> Response {
    let mut outbound = state.http.request(req_method, target);
    for (name, value) in headers {
        let lower = name.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host"
                | "content-length"
                | "connection"
                | "x-project-ref"
                | "x-supacloud-project-ref"
                | "x-supacloud-worker-region"
                | "x-supacloud-internal-auth"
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
    if let Some(reg) = worker_region {
        outbound = outbound.header("x-supacloud-worker-region", reg);
    }
    outbound = outbound
        .header("x-supacloud-project-ref", project_ref)
        .body(reqwest::Body::from(body));
    match outbound.send().await {
        Ok(resp) => {
            let code =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let mut out =
                (code, axum::body::Body::from_stream(resp.bytes_stream())).into_response();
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
                    out.headers_mut().append(n, v);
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

fn append_query(path: String, query: Option<String>) -> String {
    match query.as_deref().filter(|q| !q.is_empty()) {
        Some(q) => format!("{path}?{q}"),
        None => path,
    }
}

async fn forward_to_bun_worker(
    state: Arc<SupervisorHttpState>,
    cluster_sync: OptionalWorkerClusterSync,
    method: Method,
    headers: HeaderMap,
    (project_ref, slug, subpath): (String, String, String),
    body: axum::body::Body,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    let epoch = headers
        .get("x-supacloud-compat-epoch")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(CURRENT_EDGE_RUNTIME_COMPAT_EPOCH);

    let (_permit, warning) = match state.pool.admit_execution(&project_ref, epoch) {
        Ok(res) => res,
        Err(err) => return map_sup_err(err),
    };

    if !supacloud_runtime_core::edge_guard::is_dispatch_slug(&slug) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let worker_region = cluster_sync
        .as_ref()
        .and_then(|cs| cs.mesh())
        .and_then(|m| m.region().map(str::to_owned))
        .or_else(|| state.poller_coordinator.local_region());
    if let Some(ref cs) = cluster_sync {
        if let Err(err) = cs.ensure_function_materialized(&project_ref, &slug).await {
            tracing::warn!(
                project_ref = %project_ref,
                slug = %slug,
                %err,
                "dispatch cluster CAS materialization warning"
            );
        }
    }
    // Plain handlers see the public URL; router handlers normalize it in Edge Runtime.
    let path = format!("/functions/v1/{slug}{subpath}");
    let target = format!("{}{path}", state.bun_worker_url.trim_end_matches('/'));
    #[cfg(unix)]
    if let Ok(endpoint) = supacloud_runtime_core::uds::ServiceEndpoint::parse(&state.bun_worker_url)
    {
        if let Some(socket_path) = endpoint.unix_path_ref() {
            let mut forwarded = Vec::new();
            for (name, value) in &headers {
                let lower = name.as_str().to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "host"
                        | "content-length"
                        | "connection"
                        | "x-project-ref"
                        | "x-supacloud-project-ref"
                        | "x-supacloud-worker-region"
                        | "x-supacloud-internal-auth"
                ) {
                    continue;
                }
                if let Ok(value) = value.to_str() {
                    forwarded.push((name.as_str(), value));
                }
            }
            if let Some(ref reg) = worker_region {
                forwarded.push(("x-supacloud-worker-region", reg.as_str()));
            }
            forwarded.push(("x-supacloud-project-ref", &project_ref));
            let body_bytes = match axum::body::to_bytes(body, 30 * 1024 * 1024).await {
                Ok(bytes) => bytes,
                Err(_) => {
                    return (
                        StatusCode::PAYLOAD_TOO_LARGE,
                        Json(json!({ "error_code": "PAYLOAD_TOO_LARGE" })),
                    )
                        .into_response();
                }
            };
            return match supacloud_runtime_core::uds::uds_http1_exchange_full(
                socket_path,
                method.as_str(),
                &path,
                &forwarded,
                &body_bytes,
            )
            .await
            {
                Ok(uds_resp) => {
                    let code =
                        StatusCode::from_u16(uds_resp.status).unwrap_or(StatusCode::BAD_GATEWAY);
                    let mut out = (code, uds_resp.body).into_response();
                    for (name, value) in &uds_resp.headers {
                        let lower = name.trim().to_ascii_lowercase();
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
                            axum::http::HeaderName::from_bytes(name.trim().as_bytes()),
                            axum::http::HeaderValue::from_str(value),
                        ) {
                            out.headers_mut().append(n, v);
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
                Err(err) => {
                    if let Some(fallback_url) = state.bun_worker_tcp_fallback_url.as_deref() {
                        tracing::warn!(error = %err, fallback_url, "UDS edge runtime failed; using explicitly enabled TCP fallback");
                        let target = format!("{}{path}", fallback_url.trim_end_matches('/'));
                        return forward_to_bun_worker_tcp(
                            &state,
                            &headers,
                            (&project_ref, worker_region.as_deref()),
                            &target,
                            req_method_for(&method),
                            body_bytes.to_vec(),
                            warning.clone(),
                        )
                        .await;
                    }
                    tracing::error!(error = %err, "UDS edge runtime failed and TCP fallback is disabled");
                    map_sup_err(SupervisorError::ExecutionFailed(err.to_string()))
                }
            };
        }
    }

    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::POST);
    let body_bytes = match axum::body::to_bytes(body, 30 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(json!({ "error_code": "PAYLOAD_TOO_LARGE" })),
            )
                .into_response();
        }
    };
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
                | "x-supacloud-worker-region"
                | "x-supacloud-internal-auth"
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
    if let Some(ref reg) = worker_region {
        outbound = outbound.header("x-supacloud-worker-region", reg.as_str());
    }
    outbound = outbound
        .header("x-supacloud-project-ref", &project_ref)
        .body(reqwest::Body::from(body_bytes.to_vec()));
    match outbound.send().await {
        Ok(resp) => {
            let code =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let mut out =
                (code, axum::body::Body::from_stream(resp.bytes_stream())).into_response();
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
                    out.headers_mut().append(n, v);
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanNotificationBatchesRequest {
    pub candidates: Vec<crate::notification_batch::NotificationCandidate>,
    #[serde(default = "default_notification_batch_size")]
    pub max_batch_size: usize,
}

fn default_notification_batch_size() -> usize {
    50
}

async fn plan_notification_batches_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<PlanNotificationBatchesRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    let (batches, duplicates) =
        crate::notification_batch::plan_notification_batches(&req.candidates, req.max_batch_size);
    (
        StatusCode::OK,
        Json(json!({ "batches": batches, "duplicates": duplicates })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaluateNotificationOutcomeRequest {
    pub status_code: u16,
    pub attempt: u32,
    pub max_attempts: u32,
    pub base_delay_ms: u64,
    pub max_delay_ms: u64,
}

async fn evaluate_notification_outcome_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<EvaluateNotificationOutcomeRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    let decision = crate::notification_batch::evaluate_delivery_outcome(
        req.status_code,
        req.attempt,
        req.max_attempts,
        req.base_delay_ms,
        req.max_delay_ms,
    );
    (StatusCode::OK, Json(decision)).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactLogMessageRequest {
    pub message: String,
}

async fn redact_log_message_endpoint(
    State(state): State<Arc<SupervisorHttpState>>,
    headers: HeaderMap,
    Json(req): Json<RedactLogMessageRequest>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_response();
    }
    let redacted = crate::log_pipeline::redact_log_message(&req.message);
    (StatusCode::OK, Json(json!({ "redacted": redacted }))).into_response()
}
