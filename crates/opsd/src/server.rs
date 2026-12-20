use crate::auto_ops::{gc_project_function_generations, PlannedDowntimeCutoverEngine};
use crate::dataplane_runtime::DataPlaneHostEngine;
use crate::frontend_activation::FrontendReleaseHostEngine;
use crate::mutation_store::{MutationPrincipal, MutationStorePort};
use crate::postrust_gate::{await_postrust_schema_convergence, ExpectedSchemaSurface};
use crate::release_routes;
use crate::runtime_routes;
use crate::saga_engine::{ReleaseSagaOrchestrator, SagaError};
use crate::tenant_runtime::TenantRuntimeHostEngine;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;
use supacloud_contracts::{
    is_operational_project_ref, DataPlaneSnapshot, SubmitProjectReleaseInput,
};
use supacloud_runtime_core::{health_payload, BoundaryManifest};
use tower_http::trace::TraceLayer;

pub const OPSD_ROUTES: &[&str] = &[
    "GET /health",
    "GET /healthcheck",
    "GET /manifest",
    "POST /v1/projects/:ref/releases",
    "GET /v1/projects/:ref/releases/:mutation_id",
    "POST /v1/projects/:ref/postrust/reload",
    "POST /v1/projects/:ref/gc",
    "POST /v1/ops/snapshot/publish",
    "GET /v1/ops/cutover/preflight",
    "POST /v1/ops/cutover/execute",
    "POST /v1/ops/systemd/validate-unit",
    "POST /v1/ops/systemd/install-unit",
    "POST /v1/ops/systemd/remove-unit",
    "POST /v1/ops/systemd/render-postrust-template",
    "POST /v1/ops/systemd/render-dataplane-template",
    "POST /v1/ops/systemd/render-worker-supervisor-template",
    "GET /v1/ops/runtimes/managed-units",
    "POST /v1/projects/:ref/runtime/ensure-user",
    "POST /v1/projects/:ref/runtime/ensure-pgredis",
    "POST /v1/projects/:ref/runtime/status",
    "POST /v1/projects/:ref/runtime/start",
    "POST /v1/projects/:ref/runtime/stop",
    "POST /v1/projects/:ref/runtime/pause",
    "POST /v1/projects/:ref/runtime/restart",
    "POST /v1/projects/:ref/runtime/services-status",
    "POST /v1/projects/:ref/runtime/postrust/:action",
    "POST /v1/projects/:ref/runtime/gotrue/:action",
    "POST /v1/projects/:ref/dataplane/:action",
    "POST /v1/ops/release-rpc/:action",
    "GET /v1/ops/privileged-helpers/digests",
    "POST /v1/ops/privileged-helpers/ensure-systemd-broker",
    "POST /v1/ops/privileged-helpers/cleanup-failed-units",
    "POST /v1/ops/postrust/binary-sha256",
    "POST /v1/ops/postrust/attest",
];

pub struct OpsdAppState {
    pub orchestrator: Arc<ReleaseSagaOrchestrator>,
    pub cutover: PlannedDowntimeCutoverEngine,
    pub dataplane: Arc<DataPlaneHostEngine>,
    pub tenant_runtime: Arc<TenantRuntimeHostEngine>,
    pub frontend_release: Arc<FrontendReleaseHostEngine>,
    pub functions_root: PathBuf,
    pub control_token: Option<String>,
}

pub(crate) fn authorized(headers: &HeaderMap, expected: Option<&str>) -> bool {
    let Some(token) = expected.filter(|t| !t.is_empty()) else {
        return true;
    };
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .is_some_and(|provided| provided == token)
}

fn extract_principal(headers: &HeaderMap) -> MutationPrincipal {
    let p_type = headers
        .get("x-supacloud-principal-type")
        .and_then(|v| v.to_str().ok())
        .filter(|t| matches!(*t, "master" | "admin" | "project"))
        .unwrap_or("project");
    let p_id = headers
        .get("x-supacloud-principal-id")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("opsd-local");
    MutationPrincipal {
        principal_type: p_type.to_owned(),
        id: p_id.to_owned(),
    }
}

pub fn build_opsd_router(state: Arc<OpsdAppState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/healthcheck", get(health))
        .route("/manifest", get(manifest))
        .route("/v1/projects/{ref}/releases", post(submit_release))
        .route(
            "/v1/projects/{ref}/releases/{mutation_id}",
            get(get_release_status),
        )
        .route(
            "/v1/projects/{ref}/postrust/reload",
            post(reload_postrust_schema),
        )
        .route("/v1/projects/{ref}/gc", post(gc_project))
        .route("/v1/ops/snapshot/publish", post(publish_snapshot))
        .route("/v1/ops/cutover/preflight", get(cutover_preflight))
        .route("/v1/ops/cutover/execute", post(cutover_execute))
        .route(
            "/v1/ops/systemd/validate-unit",
            post(runtime_routes::systemd_validate_unit),
        )
        .route(
            "/v1/ops/systemd/install-unit",
            post(runtime_routes::systemd_install_unit),
        )
        .route(
            "/v1/ops/systemd/remove-unit",
            post(runtime_routes::systemd_remove_unit),
        )
        .route(
            "/v1/ops/systemd/render-postrust-template",
            post(runtime_routes::systemd_render_postrust_template),
        )
        .route(
            "/v1/ops/systemd/render-dataplane-template",
            post(runtime_routes::systemd_render_dataplane_template),
        )
        .route(
            "/v1/ops/systemd/render-worker-supervisor-template",
            post(runtime_routes::systemd_render_worker_supervisor_template),
        )
        .route(
            "/v1/ops/runtimes/managed-units",
            get(runtime_routes::ops_list_managed_unit_refs),
        )
        .route(
            "/v1/projects/{ref}/runtime/ensure-user",
            post(runtime_routes::runtime_ensure_user),
        )
        .route(
            "/v1/projects/{ref}/runtime/ensure-pgredis",
            post(runtime_routes::runtime_ensure_pgredis),
        )
        .route(
            "/v1/projects/{ref}/runtime/status",
            post(runtime_routes::runtime_check_status),
        )
        .route(
            "/v1/projects/{ref}/runtime/start",
            post(runtime_routes::runtime_start),
        )
        .route(
            "/v1/projects/{ref}/runtime/stop",
            post(runtime_routes::runtime_stop),
        )
        .route(
            "/v1/projects/{ref}/runtime/pause",
            post(runtime_routes::runtime_pause),
        )
        .route(
            "/v1/projects/{ref}/runtime/restart",
            post(runtime_routes::runtime_restart),
        )
        .route(
            "/v1/projects/{ref}/runtime/services-status",
            post(runtime_routes::runtime_services_status),
        )
        .route(
            "/v1/projects/{ref}/runtime/postrust/{action}",
            post(runtime_routes::runtime_postrust_action),
        )
        .route(
            "/v1/projects/{ref}/runtime/gotrue/{action}",
            post(runtime_routes::runtime_gotrue_action),
        )
        .route(
            "/v1/projects/{ref}/dataplane/{action}",
            post(runtime_routes::dataplane_action),
        )
        .route(
            "/v1/ops/release-rpc/{action}",
            post(release_routes::http_release_rpc),
        )
        .route(
            "/v1/ops/privileged-helpers/digests",
            get(runtime_routes::ops_privileged_helper_digests),
        )
        .route(
            "/v1/ops/privileged-helpers/ensure-systemd-broker",
            post(runtime_routes::ops_ensure_systemd_broker),
        )
        .route(
            "/v1/ops/privileged-helpers/cleanup-failed-units",
            post(runtime_routes::ops_cleanup_failed_systemd_units),
        )
        .route(
            "/v1/ops/postrust/binary-sha256",
            post(runtime_routes::ops_postrust_binary_sha256),
        )
        .route(
            "/v1/ops/postrust/attest",
            post(runtime_routes::ops_postrust_attest),
        )
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn health() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(health_payload(
            "supacloud-opsd/rust",
            env!("CARGO_PKG_VERSION"),
        )),
    )
}

async fn manifest() -> impl IntoResponse {
    let mut m = BoundaryManifest::new("opsd", env!("CARGO_PKG_VERSION"), "axum-tower");
    m.capabilities.extend([
        "release-saga-v2".to_owned(),
        "postrust-schema-gate".to_owned(),
        "auto-cas-rollback".to_owned(),
        "planned-downtime-cutover".to_owned(),
    ]);
    m.routes
        .extend(OPSD_ROUTES.iter().map(|route| (*route).to_owned()));
    Json(m)
}

async fn submit_release(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(payload): Json<SubmitProjectReleaseInput>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "UNAUTHORIZED"})),
        )
            .into_response();
    }
    if payload.scope.target_project_ref != project_ref {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "PROJECT_REF_MISMATCH",
                "message": "URL project ref does not match ReleaseScope.targetProjectRef"
            })),
        )
            .into_response();
    }
    let principal = extract_principal(&headers);
    match state.orchestrator.execute(payload, principal).await {
        Ok(res) => (StatusCode::OK, Json(json!({ "ok": true, "result": res }))).into_response(),
        Err(err) => {
            let (code, status) = match &err {
                SagaError::Validation(_) => ("RELEASE_VALIDATION_FAILED", StatusCode::BAD_REQUEST),
                SagaError::Conflict(_) => ("RELEASE_CONFLICT", StatusCode::CONFLICT),
                SagaError::DestructiveMigrationBlocked(_) => (
                    "DESTRUCTIVE_MIGRATION_REQUIRES_APPROVAL",
                    StatusCode::CONFLICT,
                ),
                SagaError::RemovedFunctionsBlocked(_) => {
                    ("FUNCTION_RELEASE_MEMBERS_REMOVED", StatusCode::CONFLICT)
                }
                SagaError::AutoRolledBack { .. } => {
                    ("RELEASE_AUTO_ROLLED_BACK", StatusCode::UNPROCESSABLE_ENTITY)
                }
                SagaError::AbortedPreCutover { .. } => (
                    "RELEASE_ABORTED_PRE_CUTOVER",
                    StatusCode::UNPROCESSABLE_ENTITY,
                ),
                SagaError::Store(_) | SagaError::Fs(_) | SagaError::OutcomeUnknown { .. } => {
                    ("RELEASE_OUTCOME_UNKNOWN", StatusCode::SERVICE_UNAVAILABLE)
                }
            };
            (
                status,
                Json(json!({
                    "ok": false,
                    "error_code": code,
                    "message": err.to_string(),
                })),
            )
                .into_response()
        }
    }
}

async fn get_release_status(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path((project_ref, mutation_id)): Path<(String, String)>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "UNAUTHORIZED"})),
        )
            .into_response();
    }
    let store: &dyn MutationStorePort = state.orchestrator.mutations.as_ref();
    match store.read_mutation(project_ref, mutation_id).await {
        Ok(Some(rec)) => {
            (StatusCode::OK, Json(json!({ "ok": true, "mutation": rec }))).into_response()
        }
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error_code": "RELEASE_MUTATION_NOT_FOUND" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "message": err.to_string() })),
        )
            .into_response(),
    }
}

async fn gc_project(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "UNAUTHORIZED"})),
        )
            .into_response();
    }
    match gc_project_function_generations(
        &project_ref,
        &state.orchestrator.functions_fs,
        state.orchestrator.mutations.as_ref(),
        3,
    )
    .await
    {
        Ok(unlinked) => (
            StatusCode::OK,
            Json(
                json!({ "ok": true, "project_ref": project_ref, "unlinked_generations": unlinked }),
            ),
        )
            .into_response(),
        Err(err) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "message": err.to_string() })),
        )
            .into_response(),
    }
}

async fn publish_snapshot(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Json(mut snapshot): Json<DataPlaneSnapshot>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "UNAUTHORIZED"})),
        )
            .into_response();
    }
    match state
        .cutover
        .snapshot_fs
        .publish_signed(&mut snapshot, &state.cutover.snapshot_signing_key)
    {
        Ok(path) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "generation": snapshot.generation,
                "signature_hmac_sha256": snapshot.signature_hmac_sha256,
                "path": path.display().to_string(),
            })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": err.to_string() })),
        )
            .into_response(),
    }
}

async fn cutover_preflight(State(state): State<Arc<OpsdAppState>>, headers: HeaderMap) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "UNAUTHORIZED"})),
        )
            .into_response();
    }
    match state.cutover.preflight(&state.functions_root) {
        Ok(report) => (StatusCode::OK, Json(report)).into_response(),
        Err(err) => (
            StatusCode::PRECONDITION_FAILED,
            Json(json!({ "ok": false, "message": err.to_string() })),
        )
            .into_response(),
    }
}

async fn reload_postrust_schema(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    body: Bytes,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "UNAUTHORIZED"})),
        )
            .into_response();
    }
    if !is_operational_project_ref(&project_ref) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"ok": false, "error_code": "INVALID_PROJECT_REF"})),
        )
            .into_response();
    }
    let expected: ExpectedSchemaSurface = if body.is_empty() {
        ExpectedSchemaSurface::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(parsed) => parsed,
            Err(err) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "ok": false,
                        "error_code": "INVALID_SCHEMA_SURFACE",
                        "message": err.to_string(),
                    })),
                )
                    .into_response();
            }
        }
    };
    match await_postrust_schema_convergence(
        &project_ref,
        &expected,
        state.orchestrator.postrust.as_ref(),
        &state.orchestrator.gate_timings,
    )
    .await
    {
        Ok(receipt) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "project_ref": project_ref,
                "receipt": receipt,
            })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "ok": false,
                "error_code": "POSTRUST_SCHEMA_CONVERGENCE_FAILED",
                "message": err.to_string(),
            })),
        )
            .into_response(),
    }
}

async fn cutover_execute(State(state): State<Arc<OpsdAppState>>, headers: HeaderMap) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error": "UNAUTHORIZED"})),
        )
            .into_response();
    }
    match state
        .cutover
        .execute_downtime_cutover(&state.functions_root, 3101)
        .await
    {
        Ok(receipt) => (StatusCode::OK, Json(receipt)).into_response(),
        Err(err) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "message": err.to_string() })),
        )
            .into_response(),
    }
}
