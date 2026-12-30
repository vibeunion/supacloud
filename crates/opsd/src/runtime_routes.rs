//! Axum HTTP RPC endpoints for host systemd unit brokering, tenant runtime, and data plane.

use crate::dataplane_runtime::{DataPlaneError, DataPlaneProvisionInput, DataPlaneUnavailableCode};
use crate::server::{authorized, OpsdAppState};
use crate::systemd_broker::{
    assert_managed_systemd_unit_content, install_managed_systemd_unit, remove_managed_systemd_unit,
};
use crate::systemd_templates::{
    compute_postrust_systemd_template_sha256, render_dataplane_systemd_template,
    render_postrust_systemd_template, render_worker_supervisor_systemd_template,
    DataPlaneSystemdTemplateOptions, PostrustSystemdTemplateOptions,
    WorkerSupervisorSystemdTemplateOptions,
};
use crate::tenant_runtime::TenantRuntimeMaterialInput;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

fn unauth() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "ok": false, "error": "UNAUTHORIZED" })),
    )
        .into_response()
}

fn dataplane_err_response(err: DataPlaneError) -> Response {
    match err {
        DataPlaneError::Unavailable { code, message } => (
            StatusCode::CONFLICT,
            Json(json!({
                "ok": false,
                "error_code": code,
                "code": code,
                "message": message,
            })),
        )
            .into_response(),
        DataPlaneError::NotFound(msg) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error_code": "NOT_FOUND", "message": msg })),
        )
            .into_response(),
        DataPlaneError::Internal(msg) => {
            let status = if msg.contains("reverted active_data_plane") {
                StatusCode::BAD_GATEWAY
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            (
                status,
                Json(json!({
                    "ok": false,
                    "error_code": DataPlaneUnavailableCode::Unhealthy,
                    "message": msg,
                })),
            )
                .into_response()
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemdUnitPayload {
    pub unit_name: String,
    #[serde(default)]
    pub content: String,
}

pub async fn systemd_validate_unit(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Json(payload): Json<SystemdUnitPayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    match assert_managed_systemd_unit_content(&payload.unit_name, &payload.content) {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn systemd_install_unit(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Json(payload): Json<SystemdUnitPayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    match install_managed_systemd_unit(&payload.unit_name, &payload.content).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn systemd_remove_unit(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Json(payload): Json<SystemdUnitPayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    match remove_managed_systemd_unit(&payload.unit_name).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn systemd_render_postrust_template(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Json(opts): Json<PostrustSystemdTemplateOptions>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    let sha256 = compute_postrust_systemd_template_sha256(&opts);
    let content = render_postrust_systemd_template(&opts);
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "sha256": sha256, "content": content })),
    )
        .into_response()
}

pub async fn systemd_render_dataplane_template(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Json(opts): Json<DataPlaneSystemdTemplateOptions>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    let content = render_dataplane_systemd_template(&opts);
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "content": content })),
    )
        .into_response()
}

pub async fn systemd_render_worker_supervisor_template(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    opts: Option<Json<WorkerSupervisorSystemdTemplateOptions>>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    let resolved = opts.map(|Json(inner)| inner).unwrap_or_default();
    let content = render_worker_supervisor_systemd_template(&resolved);
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "udsPath": resolved.uds_path,
            "disableTcp": resolved.is_tcp_disabled(),
            "content": content
        })),
    )
        .into_response()
}

pub async fn ops_list_managed_unit_refs(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    let refs = state.tenant_runtime.list_managed_unit_refs().await;
    (StatusCode::OK, Json(json!({ "ok": true, "refs": refs }))).into_response()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLifecyclePayload {
    #[serde(default)]
    pub material: Option<TenantRuntimeMaterialInput>,
    #[serde(default)]
    pub owner_gotrue_port: Option<u16>,
    #[serde(default)]
    pub shared_auth: bool,
    #[serde(default)]
    pub auth_mode: Option<String>,
    #[serde(default)]
    pub authority_project_ref: Option<String>,
    #[serde(default)]
    pub refresh_postrust: bool,
    #[serde(default)]
    pub persist_observation: Option<bool>,
    #[serde(default)]
    pub desired: Option<String>,
    #[serde(default)]
    pub project_config: Value,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub storage_healthy: bool,
}

pub async fn runtime_ensure_user(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    match state
        .tenant_runtime
        .ensure_tenant_runtime_user(&project_ref)
        .await
    {
        Ok(user) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "runtime_user": user })),
        )
            .into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PgredisConfigPayload {
    pub db_name: String,
    pub db_password: String,
}

pub async fn runtime_ensure_pgredis(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(payload): Json<PgredisConfigPayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    match state
        .tenant_runtime
        .write_pgredis_tenant_config(&project_ref, &payload.db_name, &payload.db_password)
        .await
    {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn runtime_check_status(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(payload): Json<RuntimeLifecyclePayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    match state
        .tenant_runtime
        .check_status(&project_ref, payload.shared_auth, payload.owner_gotrue_port)
        .await
    {
        Ok(st) => (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn runtime_start(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(payload): Json<RuntimeLifecyclePayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    let Some(mat) = payload.material else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": "material is required" })),
        )
            .into_response();
    };
    match state
        .tenant_runtime
        .start_runtime(&project_ref, mat, payload.owner_gotrue_port)
        .await
    {
        Ok(st) => (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn runtime_stop(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    match state.tenant_runtime.stop_runtime(&project_ref).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn runtime_pause(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    match state
        .tenant_runtime
        .pause_project_runtime(&project_ref)
        .await
    {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn runtime_restart(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(payload): Json<RuntimeLifecyclePayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    let Some(mat) = payload.material else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": "material is required" })),
        )
            .into_response();
    };
    match state
        .tenant_runtime
        .restart_runtime(&project_ref, mat, payload.owner_gotrue_port)
        .await
    {
        Ok(st) => (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn runtime_services_status(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path(project_ref): Path<String>,
    Json(payload): Json<RuntimeLifecyclePayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    let mode = payload.mode.as_deref().unwrap_or("studio");
    let auth_mode = payload.auth_mode.as_deref().unwrap_or("local");
    let authority_ref = payload
        .authority_project_ref
        .as_deref()
        .unwrap_or(&project_ref);
    match state
        .tenant_runtime
        .get_project_service_statuses(
            &project_ref,
            &payload.project_config,
            mode,
            auth_mode,
            authority_ref,
            payload.storage_healthy,
        )
        .await
    {
        Ok(services) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "services": services })),
        )
            .into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn runtime_postrust_action(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path((project_ref, action)): Path<(String, String)>,
    Json(payload): Json<RuntimeLifecyclePayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    if action == "desired" {
        let des = payload.desired.as_deref().unwrap_or("running");
        return match state
            .tenant_runtime
            .set_postrust_desired_state(&project_ref, des)
            .await
        {
            Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))).into_response(),
            Err(msg) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "message": msg })),
            )
                .into_response(),
        };
    }
    if action == "status" {
        let persist = payload.persist_observation.unwrap_or(true);
        return match state
            .tenant_runtime
            .status_postrust(&project_ref, persist)
            .await
        {
            Ok(st) => (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response(),
            Err(msg) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "message": msg })),
            )
                .into_response(),
        };
    }
    if !matches!(action.as_str(), "pause" | "resume" | "restart") {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": "unknown postrust action" })),
        )
            .into_response();
    }
    match state
        .tenant_runtime
        .transition_postrust(
            &project_ref,
            &action,
            payload.material,
            payload.owner_gotrue_port,
        )
        .await
    {
        Ok(st) => (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn runtime_gotrue_action(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path((project_ref, action)): Path<(String, String)>,
    Json(payload): Json<RuntimeLifecyclePayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    if action == "status" {
        let auth_mode = payload.auth_mode.as_deref().unwrap_or("local");
        let auth_ref = payload
            .authority_project_ref
            .as_deref()
            .unwrap_or(&project_ref);
        return match state
            .tenant_runtime
            .status_gotrue(&project_ref, auth_mode, auth_ref, payload.owner_gotrue_port)
            .await
        {
            Ok(st) => (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response(),
            Err(msg) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "message": msg })),
            )
                .into_response(),
        };
    }
    if action == "sync-sms" {
        return match state
            .tenant_runtime
            .sync_gotrue_sms_runtime_env(&project_ref)
            .await
        {
            Ok(reloaded) => (
                StatusCode::OK,
                Json(json!({ "ok": true, "reloaded": reloaded })),
            )
                .into_response(),
            Err(msg) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "message": msg })),
            )
                .into_response(),
        };
    }
    if action == "apply-auth" {
        let Some(mat) = payload.material else {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "message": "material is required" })),
            )
                .into_response();
        };
        return match state
            .tenant_runtime
            .apply_gotrue_auth_config(&project_ref, mat, payload.refresh_postrust)
            .await
        {
            Ok(st) => (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response(),
            Err(msg) => {
                let code = if msg.contains("is managed by") {
                    StatusCode::CONFLICT
                } else {
                    StatusCode::INTERNAL_SERVER_ERROR
                };
                (code, Json(json!({ "ok": false, "message": msg }))).into_response()
            }
        };
    }
    if !matches!(action.as_str(), "pause" | "resume" | "restart") {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": "unknown gotrue action" })),
        )
            .into_response();
    }
    match state
        .tenant_runtime
        .control_gotrue(&project_ref, &action, payload.material)
        .await
    {
        Ok(st) => (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response(),
        Err(msg) => {
            let code = if msg.contains("is managed by") {
                StatusCode::CONFLICT
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            (code, Json(json!({ "ok": false, "message": msg }))).into_response()
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DataPlaneActionPayload {
    #[serde(default)]
    pub persist_observation: Option<bool>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub stop_data_plane: bool,
    #[serde(default)]
    pub provision: Option<DataPlaneProvisionInput>,
}

pub async fn dataplane_action(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Path((project_ref, action)): Path<(String, String)>,
    Json(payload): Json<DataPlaneActionPayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    match action.as_str() {
        "status" => {
            let persist = payload.persist_observation.unwrap_or(true);
            match state.dataplane.status(&project_ref, persist).await {
                Ok(st) => {
                    (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response()
                }
                Err(e) => dataplane_err_response(e),
            }
        }
        "provision" => {
            let Some(inp) = payload.provision else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "ok": false, "message": "provision input required" })),
                )
                    .into_response();
            };
            match state.dataplane.provision(&project_ref, inp).await {
                Ok(res) => {
                    (StatusCode::OK, Json(json!({ "ok": true, "result": res }))).into_response()
                }
                Err(e) => dataplane_err_response(e),
            }
        }
        "start" => match state.dataplane.start(&project_ref).await {
            Ok(st) => (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response(),
            Err(e) => dataplane_err_response(e),
        },
        "restart" => match state
            .dataplane
            .restart(&project_ref, payload.provision)
            .await
        {
            Ok(st) => (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response(),
            Err(e) => dataplane_err_response(e),
        },
        "stop" => match state.dataplane.stop(&project_ref, payload.force).await {
            Ok(st) => (StatusCode::OK, Json(json!({ "ok": true, "status": st }))).into_response(),
            Err(e) => dataplane_err_response(e),
        },
        "cutover" => match state.dataplane.cutover(&project_ref).await {
            Ok(res) => (StatusCode::OK, Json(json!({ "ok": true, "result": res }))).into_response(),
            Err(e) => dataplane_err_response(e),
        },
        "rollback" => match state
            .dataplane
            .rollback(&project_ref, payload.stop_data_plane)
            .await
        {
            Ok(res) => (StatusCode::OK, Json(json!({ "ok": true, "result": res }))).into_response(),
            Err(e) => dataplane_err_response(e),
        },
        "sync" => {
            let Some(inp) = payload.provision else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "ok": false, "message": "provision input required" })),
                )
                    .into_response();
            };
            match state
                .dataplane
                .sync_config_if_provisioned(&project_ref, inp)
                .await
            {
                Ok((synced, restarted)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": true, "synced": synced, "restarted": restarted })),
                )
                    .into_response(),
                Err(e) => dataplane_err_response(e),
            }
        }
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": "unknown dataplane action" })),
        )
            .into_response(),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EnsureBrokerPayload {
    #[serde(default)]
    pub target_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryShaPayload {
    pub binary_path: String,
}

pub async fn ops_privileged_helper_digests(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "systemdUnitBrokerSha256": crate::privileged_helpers::embedded_systemd_unit_broker_sha256(),
            "postrustLauncherSha256": crate::privileged_helpers::embedded_postrust_launcher_sha256(),
        })),
    )
        .into_response()
}

pub async fn ops_ensure_systemd_broker(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    payload: Option<Json<EnsureBrokerPayload>>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    let target = payload.and_then(|Json(p)| p.target_path);
    match crate::privileged_helpers::ensure_systemd_unit_broker_for_startup(
        target.as_deref(),
        crate::privileged_helpers::PrivilegedHelperOwner::default(),
        None,
    ) {
        Ok(result) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "result": result })),
        )
            .into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn ops_cleanup_failed_systemd_units(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    match crate::privileged_helpers::cleanup_failed_systemd_unit_broker_jobs().await {
        Ok(units) => (StatusCode::OK, Json(json!({ "ok": true, "units": units }))).into_response(),
        Err(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn ops_postrust_binary_sha256(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Json(payload): Json<BinaryShaPayload>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    match crate::postrust_attestation::compute_postrust_binary_sha256(&payload.binary_path) {
        Ok(sha256) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "sha256": sha256 })),
        )
            .into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": msg })),
        )
            .into_response(),
    }
}

pub async fn ops_postrust_attest(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Json(req): Json<crate::postrust_attestation::PostrustAttestationRequest>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return unauth();
    }
    let key = crate::postrust_attestation::resolve_secrets_encryption_key_from_env();
    let attestation = crate::postrust_attestation::attest_postrust_runtime(
        &key,
        &req,
        &crate::postrust_attestation::LiveHostPostrustAttestationOps,
    )
    .await;
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "attestation": attestation })),
    )
        .into_response()
}
