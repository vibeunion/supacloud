//! Control-plane HTTP handlers and `bundle-function` CLI delegation for `:9005` Edge Supervisor.

use crate::fs_resolver::{
    is_safe_segment, now_unix_ms, persist_activation_fence, project_release_slugs,
    resolve_function_from_disk, ActivationFenceState,
};
use crate::server::{unauthorized_internal_response, verify_internal_request, EdgeSupervisorState};
use crate::worker_process::ThinWorkerSupervisor;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::Ordering;
use std::sync::Arc;

pub const DEFAULT_COMPAT_EPOCH: &str = "2026-04";
pub const SUPPORTED_COMPAT_EPOCHS: &[&str] = &["2025-10", "2026-01", "2026-04"];
const DEFAULT_FENCE_TTL_MS: u64 = 120_000;

pub async fn cancel_background_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath(task_id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    let cancelled = state.thin_worker.cancel_task(&task_id).await;
    let status = if cancelled {
        StatusCode::OK
    } else {
        StatusCode::NOT_FOUND
    };
    (
        status,
        Json(json!({ "ok": cancelled, "cancelled": cancelled, "task_id": task_id })),
    )
        .into_response()
}

pub async fn runtime_activation_epoch_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "runtimeInstanceId": state.instance_id,
            "moduleEpoch": state.module_epoch.load(Ordering::Relaxed),
            "foregroundGeneration": state.foreground_generation.load(Ordering::Relaxed),
            "backgroundGeneration": state.background_generation.load(Ordering::Relaxed),
            "pid": std::process::id(),
        })),
    )
        .into_response()
}

pub async fn runtime_compat_handler(State(state): State<Arc<EdgeSupervisorState>>) -> Response {
    (
        StatusCode::OK,
        Json(json!({
            "schema": "supacloud.edge-runtime-compat.v1",
            "ok": true,
            "default_epoch": DEFAULT_COMPAT_EPOCH,
            "supported_epochs": SUPPORTED_COMPAT_EPOCHS,
            "min_numeric_epoch": state.compat_window.min_supported_epoch,
            "current_numeric_epoch": supacloud_contracts::CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
        })),
    )
        .into_response()
}

pub async fn runtime_env_observation_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath(project_ref): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    let obs = state.get_or_load_env(&project_ref);
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "project_ref": project_ref,
            "runtime_instance_id": state.instance_id,
            "module_epoch": obs.module_epoch,
            "observed_env_keys": obs.observed_env_keys,
            "env_digest": obs.env_digest,
            "last_loaded_at": obs.last_loaded_at_ms,
        })),
    )
        .into_response()
}

pub async fn preheat_function_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath((project_ref, slug)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    if !is_safe_segment(&project_ref) || !is_safe_segment(&slug) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "INVALID_FUNCTION_REF" })),
        )
            .into_response();
    }
    let env_obs = state.get_or_load_env(&project_ref);
    let resolved = resolve_function_from_disk(
        &state.functions_root,
        &project_ref,
        &slug,
        None,
        &env_obs.env,
    );
    let (preheated, version) = match resolved {
        Ok(Some(f)) if ThinWorkerSupervisor::can_spawn() => {
            let ok = state
                .thin_worker
                .preheat(
                    &project_ref,
                    &slug,
                    &f.entrypoint_path,
                    &f.project_root,
                    f.version.as_deref(),
                    &env_obs.env,
                )
                .await
                .unwrap_or(false);
            (ok, f.version)
        }
        Ok(Some(f)) => (false, f.version),
        Ok(None) => {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "ok": false, "error": "FUNCTION_NOT_FOUND" })),
            )
                .into_response();
        }
        Err(e) => {
            return (
                StatusCode::CONFLICT,
                Json(json!({ "ok": false, "error": e })),
            )
                .into_response();
        }
    };
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "project_ref": project_ref,
            "slug": slug,
            "version": version,
            "preheated": preheated,
            "runtime_instance_id": state.instance_id,
            "module_epoch": state.module_epoch.load(Ordering::Relaxed),
        })),
    )
        .into_response()
}

pub async fn project_release_preheat_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath(project_ref): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    let (release_id, slugs) = project_release_slugs(&state.functions_root, &project_ref);
    let env_obs = state.get_or_load_env(&project_ref);
    let mut results = Vec::new();
    for slug in &slugs {
        let ok = match resolve_function_from_disk(
            &state.functions_root,
            &project_ref,
            slug,
            None,
            &env_obs.env,
        ) {
            Ok(Some(f)) if ThinWorkerSupervisor::can_spawn() => state
                .thin_worker
                .preheat(
                    &project_ref,
                    slug,
                    &f.entrypoint_path,
                    &f.project_root,
                    f.version.as_deref(),
                    &env_obs.env,
                )
                .await
                .unwrap_or(false),
            _ => false,
        };
        results.push(json!({ "slug": slug, "preheated": ok }));
    }
    let runtime_epoch = state.module_epoch.fetch_add(1, Ordering::Relaxed) + 1;
    state.foreground_generation.fetch_add(1, Ordering::Relaxed);
    state.background_generation.fetch_add(1, Ordering::Relaxed);
    (
        StatusCode::OK,
        Json(json!({
            "schema": "supacloud.project-release-preheat.v1",
            "ok": true,
            "project_ref": project_ref,
            "release_id": release_id,
            "runtime_instance_id": state.instance_id,
            "runtime_epoch": runtime_epoch,
            "preheated_slugs": slugs,
            "results": results,
        })),
    )
        .into_response()
}

pub async fn invalidate_function_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath((project_ref, slug)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    let new_epoch = state.module_epoch.fetch_add(1, Ordering::Relaxed) + 1;
    state.foreground_generation.fetch_add(1, Ordering::Relaxed);
    state.background_generation.fetch_add(1, Ordering::Relaxed);
    state.digest_cache.lock().clear();
    state
        .thin_worker
        .invalidate(&project_ref, Some(&slug))
        .await;
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "project_ref": project_ref,
            "slug": slug,
            "module_epoch": new_epoch,
        })),
    )
        .into_response()
}

pub async fn invalidate_env_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath(project_ref): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    let new_epoch = state.module_epoch.fetch_add(1, Ordering::Relaxed) + 1;
    state.foreground_generation.fetch_add(1, Ordering::Relaxed);
    state.background_generation.fetch_add(1, Ordering::Relaxed);
    state.env_cache.lock().remove(&project_ref);
    state.digest_cache.lock().clear();
    state.thin_worker.invalidate(&project_ref, None).await;
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "project_ref": project_ref,
            "module_epoch": new_epoch,
        })),
    )
        .into_response()
}

pub async fn function_activation_action_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath((project_ref, slug, action)): AxumPath<(String, String, String)>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    if !is_safe_segment(&project_ref) || !is_safe_segment(&slug) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "INVALID_FUNCTION_REF" })),
        )
            .into_response();
    }
    let key = (project_ref.clone(), slug.clone());
    let now = now_unix_ms();
    let payload = body.map(|b| b.0).unwrap_or_else(|| json!({}));

    match action.as_str() {
        "begin" => {
            let ttl_ms = payload
                .get("ttl_ms")
                .or_else(|| payload.get("ttlMs"))
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_FENCE_TTL_MS)
                .clamp(1_000, 600_000);
            let fence = ActivationFenceState {
                state: "activating".to_owned(),
                activation_id: payload
                    .get("activation_id")
                    .or_else(|| payload.get("activationId"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                version: payload
                    .get("version")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                updated_at_ms: now,
                expires_at_ms: now + ttl_ms,
            };
            persist_activation_fence(&state.functions_root, &project_ref, &slug, Some(&fence));
            state.activation_fences.lock().insert(key, fence.clone());
            (
                StatusCode::OK,
                Json(json!({
                    "schema": "supacloud.edge-runtime-function-activation.v1",
                    "ok": true,
                    "project_ref": project_ref,
                    "slug": slug,
                    "state": fence.state,
                    "activation_id": fence.activation_id,
                    "version": fence.version,
                    "expires_at_ms": fence.expires_at_ms,
                })),
            )
                .into_response()
        }
        "commit" | "abort" => {
            persist_activation_fence(&state.functions_root, &project_ref, &slug, None);
            state.activation_fences.lock().remove(&key);
            state.digest_cache.lock().clear();
            let new_epoch = state.module_epoch.fetch_add(1, Ordering::Relaxed) + 1;
            state
                .thin_worker
                .invalidate(&project_ref, Some(&slug))
                .await;
            (
                StatusCode::OK,
                Json(json!({
                    "schema": "supacloud.edge-runtime-function-activation.v1",
                    "ok": true,
                    "project_ref": project_ref,
                    "slug": slug,
                    "state": if action == "commit" { "active" } else { "aborted" },
                    "module_epoch": new_epoch,
                })),
            )
                .into_response()
        }
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": "UNKNOWN_ACTIVATION_ACTION" })),
        )
            .into_response(),
    }
}

pub async fn function_activation_status_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath((project_ref, slug)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    let fence = state
        .activation_fences
        .lock()
        .get(&(project_ref.clone(), slug.clone()))
        .cloned();
    let fenced = crate::fs_resolver::is_activation_fenced(
        &state.functions_root,
        &project_ref,
        &slug,
        fence.as_ref(),
    );
    (
        StatusCode::OK,
        Json(json!({
            "schema": "supacloud.edge-runtime-function-activation.v1",
            "ok": true,
            "project_ref": project_ref,
            "slug": slug,
            "fenced": fenced,
            "state": if fenced { "activating" } else { "active" },
            "fence": fence,
            "module_epoch": state.module_epoch.load(Ordering::Relaxed),
        })),
    )
        .into_response()
}

pub fn run_bundle_function_cli(args: &[String]) -> i32 {
    let Some(bun_bin) = ThinWorkerSupervisor::resolve_bun_binary() else {
        eprintln!("bun binary not found; cannot execute bundle-function");
        return 1;
    };
    let cli_candidates = [
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/edge-runtime/cli.ts"),
        std::path::PathBuf::from("/opt/supacloud/current/packages/edge-runtime/cli.ts"),
        std::path::PathBuf::from("packages/edge-runtime/cli.ts"),
    ];
    let Some(cli_entry) = cli_candidates.into_iter().find(|p| p.is_file()) else {
        eprintln!("packages/edge-runtime/cli.ts not found for bundle-function delegation");
        return 1;
    };
    match Command::new(bun_bin)
        .arg("run")
        .arg(cli_entry)
        .arg("bundle-function")
        .args(args)
        .status()
    {
        Ok(status) => status.code().unwrap_or(1),
        Err(e) => {
            eprintln!("failed to invoke edge-runtime bundle-function: {e}");
            1
        }
    }
}
