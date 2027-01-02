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
    "GET /metrics",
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
    "GET /v1/ops/backups",
    "POST /v1/ops/backups",
    "POST /v1/ops/backups/restore",
    "GET /v1/projects/:ref/backups/logical",
    "POST /v1/projects/:ref/backups/logical",
    "GET /v1/projects/:ref/backups/logical/:backup_id",
    "POST /v1/projects/:ref/backups/logical/restore",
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
    supacloud_runtime_core::security::verify_required_bearer_token(headers, expected)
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

#[derive(Clone)]
pub struct OpsdClusterSnapshotPublisher {
    pub mesh: Option<Arc<supacloud_runtime_core::cluster_mesh::PeerMeshNode>>,
    pub cas: Arc<supacloud_runtime_core::cluster_cas::LocalCasMaterializer>,
    pub lease_manager: Arc<supacloud_runtime_core::cluster_lease::ClusterSingletonLeaseManager>,
}

impl OpsdClusterSnapshotPublisher {
    pub async fn publish_signed_file(&self, generation: u64, path: &std::path::Path) {
        let Ok(raw_bytes) = tokio::fs::read(path).await else {
            return;
        };
        let _ = self.cas.store().ensure_schema().await;
        if let Err(err) = self
            .cas
            .publish_and_broadcast(
                supacloud_runtime_core::cluster_cas::CasArtifactKind::DataPlaneSnapshot,
                None,
                supacloud_runtime_core::cluster_cas::SNAPSHOT_POINTER_KEY,
                generation,
                Bytes::from(raw_bytes),
                serde_json::json!({ "source": "opsd" }),
                self.mesh.as_deref(),
            )
            .await
        {
            tracing::warn!(generation, %err, "opsd failed to publish signed snapshot to cluster CAS");
        }
    }

    pub async fn publish_frontend_release(
        &self,
        frontends_root: &std::path::Path,
        project_ref: &str,
        deployment_id: &str,
        active_release_id: Option<&str>,
    ) {
        let _ = self.cas.store().ensure_schema().await;
        let generation =
            supacloud_runtime_core::security::system_time_to_ms(std::time::SystemTime::now())
                .max(1);
        if let Err(err) = self
            .cas
            .publish_frontend_deployment_bundle(
                frontends_root,
                project_ref,
                deployment_id,
                active_release_id,
                generation,
                self.mesh.as_deref(),
            )
            .await
        {
            tracing::warn!(
                project_ref,
                deployment_id,
                ?active_release_id,
                %err,
                "opsd failed to publish frontend deployment bundle to cluster CAS"
            );
        }
    }

    fn advertise_host(&self) -> Option<String> {
        let raw = self
            .mesh
            .as_ref()
            .map(|m| m.advertise_addr().to_owned())
            .or_else(|| std::env::var("SUPACLOUD_CLUSTER_ADVERTISE_ADDR").ok())?;
        let clean = raw
            .trim()
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        let host_port = clean.split('/').next().unwrap_or(clean).trim();
        let host = if host_port.starts_with('[') {
            let end = host_port.find(']')?;
            &host_port[..=end]
        } else if let Some((h, _)) = host_port.rsplit_once(':') {
            h
        } else {
            host_port
        };
        (!host.is_empty() && !matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "0.0.0.0"))
            .then(|| host.to_owned())
    }

    pub async fn publish_application_activation(
        &self,
        app_storage: &crate::application_release::ApplicationReleaseStorage,
        record: &serde_json::Value,
    ) {
        let project_ref = record
            .get("projectRef")
            .or_else(|| record.get("project_ref"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let application_id = record
            .get("applicationId")
            .or_else(|| record.get("application_id"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let environment_id = record
            .get("environmentId")
            .or_else(|| record.get("environment_id"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let release_id = record
            .get("releaseId")
            .or_else(|| record.get("release_id"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let activation_id = record
            .get("activationId")
            .or_else(|| record.get("activation_id"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        if project_ref.is_empty()
            || application_id.is_empty()
            || environment_id.is_empty()
            || release_id.is_empty()
            || activation_id.is_empty()
        {
            return;
        }
        let _ = self.cas.store().ensure_schema().await;
        let storage_clone = app_storage.clone();
        let pref = project_ref.to_owned();
        let app = application_id.to_owned();
        let rel = release_id.to_owned();
        let archive_bytes = tokio::task::spawn_blocking(move || {
            crate::application_tar_zst::export_application_tar_zst(
                &storage_clone,
                &pref,
                &app,
                &rel,
            )
            .ok()
            .map(|(_, bytes, _)| bytes)
        })
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| serde_json::to_vec(record).unwrap_or_default());

        let ptr_key = supacloud_runtime_core::cluster_bundle::application_release_pointer_key(
            project_ref,
            application_id,
            environment_id,
        );
        let generation =
            supacloud_runtime_core::security::system_time_to_ms(std::time::SystemTime::now())
                .max(1);
        let meta = serde_json::json!({
            "project_ref": project_ref,
            "application_id": application_id,
            "environment_id": environment_id,
            "release_id": release_id,
            "activation_id": activation_id,
            "advertise_host": self.advertise_host(),
            "targets": record.get("targets").cloned().unwrap_or_else(|| serde_json::json!([])),
            "target_ports": record
                .get("targetPorts")
                .or_else(|| record.get("target_ports"))
                .cloned()
                .unwrap_or_else(|| serde_json::json!({})),
            "retired": false,
        });
        if let Err(err) = self
            .cas
            .publish_and_broadcast(
                supacloud_runtime_core::cluster_cas::CasArtifactKind::ApplicationBundle,
                Some(project_ref),
                &ptr_key,
                generation,
                Bytes::from(archive_bytes),
                meta,
                self.mesh.as_deref(),
            )
            .await
        {
            tracing::warn!(
                project_ref,
                application_id,
                environment_id,
                %err,
                "opsd failed to publish application release bundle to cluster CAS"
            );
        }
    }

    pub async fn publish_application_retirement(
        &self,
        project_ref: &str,
        application_id: &str,
        environment_id: &str,
        activation_id: &str,
    ) {
        let _ = self.cas.store().ensure_schema().await;
        let ptr_key = supacloud_runtime_core::cluster_bundle::application_release_pointer_key(
            project_ref,
            application_id,
            environment_id,
        );
        let generation =
            supacloud_runtime_core::security::system_time_to_ms(std::time::SystemTime::now())
                .max(1);
        let retired_doc = serde_json::json!({
            "project_ref": project_ref,
            "application_id": application_id,
            "environment_id": environment_id,
            "activation_id": activation_id,
            "retired": true,
        });
        let _ = self
            .cas
            .publish_and_broadcast(
                supacloud_runtime_core::cluster_cas::CasArtifactKind::ApplicationBundle,
                Some(project_ref),
                &ptr_key,
                generation,
                Bytes::from(serde_json::to_vec(&retired_doc).unwrap_or_default()),
                retired_doc,
                self.mesh.as_deref(),
            )
            .await;
    }

    pub async fn materialize_application_release_if_missing(
        &self,
        app_storage: &crate::application_release::ApplicationReleaseStorage,
        project_ref: &str,
        application_id: &str,
        environment_id: Option<&str>,
        release_id: &str,
    ) -> Result<bool, String> {
        if app_storage
            .read_release(project_ref, application_id, release_id)
            .is_ok()
        {
            return Ok(false);
        }
        let candidates = if let Some(env_id) = environment_id.filter(|s| !s.is_empty()) {
            let key = supacloud_runtime_core::cluster_bundle::application_release_pointer_key(
                project_ref,
                application_id,
                env_id,
            );
            self.cas
                .store()
                .get_pointer(&key, None)
                .await
                .map_err(|e| e.to_string())?
                .into_iter()
                .collect::<Vec<_>>()
        } else {
            let pfx = format!(
                "{}{project_ref}/{application_id}/",
                supacloud_runtime_core::cluster_bundle::APPLICATION_RELEASE_POINTER_PREFIX
            );
            self.cas
                .store()
                .list_pointers_by_prefix(&pfx)
                .await
                .map_err(|e| e.to_string())?
        };
        for ptr in candidates {
            let ptr_rel = ptr
                .metadata
                .get("release_id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if !ptr_rel.is_empty() && ptr_rel != release_id {
                continue;
            }
            let Some(raw) = self
                .cas
                .store()
                .get_verified_artifact(&ptr.artifact_sha256)
                .await
                .map_err(|e| e.to_string())?
            else {
                continue;
            };
            let st = app_storage.clone();
            let pref = project_ref.to_owned();
            let app = application_id.to_owned();
            let imported = tokio::task::spawn_blocking(move || {
                crate::application_tar_zst::import_application_tar_zst(
                    &st,
                    &pref,
                    &app,
                    raw.as_ref(),
                    None,
                    None,
                )
            })
            .await
            .map_err(|e| e.to_string())?;
            if imported.is_ok_and(|rec| rec.release_id == release_id) {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

pub fn build_opsd_router(state: Arc<OpsdAppState>) -> Router {
    build_opsd_router_with_cluster_publisher(state, None)
}

pub fn build_opsd_router_with_cluster_publisher(
    state: Arc<OpsdAppState>,
    cluster_publisher: Option<OpsdClusterSnapshotPublisher>,
) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/healthcheck", get(health))
        .route("/manifest", get(manifest))
        .route("/metrics", get(prometheus_metrics))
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
        .route(
            "/v1/ops/backups",
            get(crate::platform_backup_routes::ops_list_backups)
                .post(crate::platform_backup_routes::ops_create_backup),
        )
        .route(
            "/v1/ops/backups/restore",
            post(crate::platform_backup_routes::ops_restore_backup),
        )
        .route(
            "/v1/projects/{ref}/backups/logical",
            get(crate::platform_backup_routes::project_list_logical_backups)
                .post(crate::platform_backup_routes::project_create_logical_backup),
        )
        .route(
            "/v1/projects/{ref}/backups/logical/{backup_id}",
            get(crate::platform_backup_routes::project_get_logical_backup),
        )
        .route(
            "/v1/projects/{ref}/backups/logical/restore",
            post(crate::platform_backup_routes::project_restore_logical_backup),
        )
        .layer(axum::Extension(cluster_publisher))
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

pub fn render_opsd_prometheus_metrics(
    backup_dir: &std::path::Path,
    restore_receipt_path: &std::path::Path,
    now_ms: i64,
) -> String {
    let backup_age = crate::platform_backup::latest_backup_age_ms(backup_dir, now_ms);
    let (backup_available, backup_age_secs) = match backup_age {
        Some(age_ms) => (1u8, age_ms.max(0) / 1_000),
        None => (0u8, 0i64),
    };

    let (restore_succeeded, restore_failed, restore_completed_ts) =
        std::fs::read_to_string(restore_receipt_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .map(|val| {
                let status = val
                    .get("status")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("");
                let succeeded = u8::from(matches!(status, "confirmed" | "succeeded"));
                let failed = u8::from(status == "failed");
                let completed_ts = val
                    .get("completed_at_epoch_seconds")
                    .and_then(serde_json::Value::as_i64)
                    .or_else(|| {
                        val.get("recorded_at")
                            .and_then(serde_json::Value::as_str)
                            .and_then(|iso| iso.parse::<jiff::Timestamp>().ok())
                            .map(jiff::Timestamp::as_second)
                    })
                    .unwrap_or(0)
                    .max(0);
                (succeeded, failed, completed_ts)
            })
            .unwrap_or((0, 0, 0));

    let saga = crate::saga_engine::saga_metrics_snapshot();

    let mut out = String::with_capacity(2048);
    out.push_str("# HELP supacloud_backup_inventory_available Whether at least one verified platform backup snapshot is available.\n");
    out.push_str("# TYPE supacloud_backup_inventory_available gauge\n");
    out.push_str(&format!(
        "supacloud_backup_inventory_available {backup_available}\n"
    ));
    out.push_str("# HELP supacloud_backup_latest_success_age_seconds Age in seconds of the latest platform backup snapshot.\n");
    out.push_str("# TYPE supacloud_backup_latest_success_age_seconds gauge\n");
    out.push_str(&format!(
        "supacloud_backup_latest_success_age_seconds {backup_age_secs}\n"
    ));
    out.push_str("# HELP supacloud_restore_drill_last_status Latest recorded restore drill status indicator.\n");
    out.push_str("# TYPE supacloud_restore_drill_last_status gauge\n");
    out.push_str(&format!(
        "supacloud_restore_drill_last_status{{status=\"succeeded\"}} {restore_succeeded}\n"
    ));
    out.push_str(&format!(
        "supacloud_restore_drill_last_status{{status=\"failed\"}} {restore_failed}\n"
    ));
    out.push_str("# HELP supacloud_restore_drill_last_completed_timestamp_seconds Unix epoch seconds of the latest completed restore drill.\n");
    out.push_str("# TYPE supacloud_restore_drill_last_completed_timestamp_seconds gauge\n");
    out.push_str(&format!(
        "supacloud_restore_drill_last_completed_timestamp_seconds {restore_completed_ts}\n"
    ));
    out.push_str("# HELP supacloud_release_saga_executions_total Total Release Saga executions by terminal outcome.\n");
    out.push_str("# TYPE supacloud_release_saga_executions_total counter\n");
    out.push_str(&format!(
        "supacloud_release_saga_executions_total{{outcome=\"reconciled\"}} {}\n",
        saga.reconciled
    ));
    out.push_str(&format!(
        "supacloud_release_saga_executions_total{{outcome=\"auto_rolled_back\"}} {}\n",
        saga.auto_rolled_back
    ));
    out.push_str(&format!(
        "supacloud_release_saga_executions_total{{outcome=\"aborted_pre_cutover\"}} {}\n",
        saga.aborted_pre_cutover
    ));
    out.push_str(&format!(
        "supacloud_release_saga_executions_total{{outcome=\"outcome_unknown\"}} {}\n",
        saga.outcome_unknown_total
    ));
    out.push_str("# HELP supacloud_release_saga_outcome_unknown_active Count of Release Saga mutations currently in outcome_unknown requiring reconciliation.\n");
    out.push_str("# TYPE supacloud_release_saga_outcome_unknown_active gauge\n");
    out.push_str(&format!(
        "supacloud_release_saga_outcome_unknown_active {}\n",
        saga.outcome_unknown_active
    ));
    out
}

async fn prometheus_metrics(headers: HeaderMap) -> Response {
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

    let backup_dir = std::env::var(crate::platform_backup::PLATFORM_BACKUP_DIR_ENV)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(crate::platform_backup::DEFAULT_PLATFORM_BACKUP_DIR));
    let restore_receipt_path = std::env::var("SUPACLOUD_RESTORE_DRILL_RECEIPT_PATH")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from("/var/lib/supacloud/backups/latest-restore-drill-receipt.json")
        });
    let now_ms = jiff::Timestamp::now().as_millisecond();
    let body = render_opsd_prometheus_metrics(&backup_dir, &restore_receipt_path, now_ms);
    (
        StatusCode::OK,
        [(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("text/plain; version=0.0.4; charset=utf-8"),
        )],
        body,
    )
        .into_response()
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
    cluster_pub: Option<axum::Extension<Option<OpsdClusterSnapshotPublisher>>>,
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
    match state.cutover.publish_control_snapshot(&mut snapshot) {
        Ok(path) => {
            if let Some(axum::Extension(Some(pub_handle))) = cluster_pub {
                pub_handle
                    .publish_signed_file(snapshot.generation, &path)
                    .await;
            }
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "generation": snapshot.generation,
                    "signature_hmac_sha256": snapshot.signature_hmac_sha256,
                    "path": path.display().to_string(),
                })),
            )
                .into_response()
        }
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

async fn cutover_execute(
    State(state): State<Arc<OpsdAppState>>,
    cluster_pub: Option<axum::Extension<Option<OpsdClusterSnapshotPublisher>>>,
    headers: HeaderMap,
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
        .execute_downtime_cutover(&state.functions_root, 3101)
        .await
    {
        Ok(receipt) => {
            if let Some(axum::Extension(Some(pub_handle))) = cluster_pub {
                let snap_path = state.cutover.snapshot_fs.snapshot_path();
                pub_handle
                    .publish_signed_file(receipt.snapshot_generation, &snap_path)
                    .await;
            }
            (StatusCode::OK, Json(receipt)).into_response()
        }
        Err(err) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "message": err.to_string() })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application_release::{
        delivery_object_digest, ApplicationReleaseStorage, VerifiedExecutableObject,
    };
    use crate::application_tar_zst::{build_application_tar_zst, import_application_tar_zst};
    use crate::frontend_release::{canonical_json, sha256_hex};
    use std::collections::BTreeMap;
    use supacloud_runtime_core::cluster_bundle::application_release_pointer_key;
    use supacloud_runtime_core::cluster_cas::{
        ClusterCasStore, InMemoryClusterCasStore, LocalCasMaterializer,
    };
    use supacloud_runtime_core::cluster_lease::ClusterSingletonLeaseManager;
    use supacloud_runtime_core::cluster_mesh::{MeshChannel, PeerMeshNode};

    #[tokio::test]
    async fn cluster_publisher_syncs_and_lazily_materializes_application_tar_zst_across_nodes() {
        let dir_a = tempfile::tempdir().expect("dir_a");
        let dir_b = tempfile::tempdir().expect("dir_b");
        let storage_a = ApplicationReleaseStorage::new(dir_a.path());
        let storage_b = ApplicationReleaseStorage::new(dir_b.path());

        let planned_target = json!({
            "entrypoint": "bundle/index.js",
            "kind": "http",
            "name": "ssr"
        });
        let target_meta = canonical_json(&json!({
            "deploymentReady": false,
            "entryKind": "bun-http-application",
            "target": planned_target,
        }))
        .into_bytes();
        let index_js = b"export default { fetch() { return new Response('ssr-ok'); } };\n".to_vec();
        let files_meta = json!([
            { "bytes": index_js.len(), "path": "bundle/index.js", "sha256": sha256_hex(&index_js) },
            { "bytes": target_meta.len(), "path": "bundle/target.json", "sha256": sha256_hex(&target_meta) }
        ]);
        let input_digest = "b".repeat(64);
        let object_id = delivery_object_digest(&input_digest, "bun-http-application", &files_meta);
        let manifest = json!({
            "deploymentReady": false,
            "objects": [{
                "entryKind": "bun-http-application",
                "entrypoint": "bundle/index.js",
                "files": files_meta,
                "inputDigest": input_digest,
                "name": "ssr",
                "objectId": object_id,
            }],
            "plan": { "targets": [planned_target] },
            "producer": "@supacloud/compiler/delivery-build-v1",
            "schemaVersion": 1
        });
        let mut files = BTreeMap::new();
        files.insert("bundle/index.js".to_owned(), index_js);
        files.insert("bundle/target.json".to_owned(), target_meta);
        let objects = vec![VerifiedExecutableObject {
            name: "ssr".to_owned(),
            object_id,
            entry_kind: "bun-http-application".to_owned(),
            entrypoint: "bundle/index.js".to_owned(),
            files,
        }];
        let (tar_zst, manifest_sha, _) = build_application_tar_zst(&manifest, &objects).unwrap();
        let rec_a = import_application_tar_zst(
            &storage_a,
            "proj_wave17",
            "portal-web",
            tar_zst.as_slice(),
            None,
            Some(&manifest_sha),
        )
        .unwrap();

        let secret = b"opsd-wave17-app-bundle-secret32!";
        let mesh_a = PeerMeshNode::new_with_region(
            "opsd-1",
            "opsd",
            "10.0.2.11:9444",
            Some("ap-northeast-1"),
            secret,
        );
        let mesh_edge = PeerMeshNode::new_with_region(
            "edge-1",
            "pingap-edge",
            "10.0.2.12:9445",
            Some("ap-northeast-1"),
            secret,
        );
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_edge);
        let mut edge_rx = mesh_edge.subscribe();

        let cas_store: Arc<dyn ClusterCasStore> = Arc::new(InMemoryClusterCasStore::new());
        let cas = LocalCasMaterializer::new(cas_store);
        let publisher = OpsdClusterSnapshotPublisher {
            mesh: Some(mesh_a),
            cas: Arc::clone(&cas),
            lease_manager: ClusterSingletonLeaseManager::disabled("opsd"),
        };

        let activation = json!({
            "projectRef": "proj_wave17",
            "applicationId": "portal-web",
            "environmentId": "production",
            "releaseId": rec_a.release_id,
            "activationId": "act_wave17_1",
            "targets": ["ssr"],
            "targetPorts": { "ssr": 14501 }
        });
        publisher
            .publish_application_activation(&storage_a, &activation)
            .await;

        let wake = tokio::time::timeout(std::time::Duration::from_secs(1), edge_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(wake.channel, MeshChannel::EdgeReload);

        let ptr = cas
            .store()
            .get_pointer(
                &application_release_pointer_key("proj_wave17", "portal-web", "production"),
                None,
            )
            .await
            .unwrap()
            .expect("CAS pointer exists");
        assert_eq!(ptr.metadata["advertise_host"], "10.0.2.11");
        assert_eq!(ptr.metadata["retired"], false);

        assert!(storage_b
            .read_release("proj_wave17", "portal-web", &rec_a.release_id)
            .is_err());
        let materialized = publisher
            .materialize_application_release_if_missing(
                &storage_b,
                "proj_wave17",
                "portal-web",
                Some("production"),
                &rec_a.release_id,
            )
            .await
            .unwrap();
        assert!(materialized);
        let rec_b = storage_b
            .read_release("proj_wave17", "portal-web", &rec_a.release_id)
            .unwrap();
        assert_eq!(rec_b.manifest_sha256, rec_a.manifest_sha256);

        publisher
            .publish_application_retirement(
                "proj_wave17",
                "portal-web",
                "production",
                "act_wave17_1",
            )
            .await;
        let retired_ptr = cas
            .store()
            .get_pointer(
                &application_release_pointer_key("proj_wave17", "portal-web", "production"),
                None,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(retired_ptr.metadata["retired"], true);
    }
}
