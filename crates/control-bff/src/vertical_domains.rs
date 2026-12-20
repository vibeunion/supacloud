//! Wave 16: Application & Frontend release facade and standardized project vertical resource domains.

use crate::state::{
    authorize_project_route, json_error, now_utc_iso, ControlBffState, NotebookItem,
};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Deserialize)]
pub struct CreateNotebookRequest {
    pub name: String,
    #[serde(default)]
    pub content: String,
}

pub async fn list_project_applications(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({
        "project_ref": project_ref,
        "engine": "supacloud-opsd",
        "applications": []
    }))
    .into_response()
}

pub async fn list_frontend_deployments(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({
        "project_ref": project_ref,
        "deployments": []
    }))
    .into_response()
}

pub async fn list_project_releases(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({
        "schema": "supacloud.release-contract.v2",
        "project_ref": project_ref,
        "releases": []
    }))
    .into_response()
}

pub async fn list_project_mutations(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({
        "project_ref": project_ref,
        "mutations": []
    }))
    .into_response()
}

pub async fn list_project_tasks(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({ "project_ref": project_ref, "tasks": [] })).into_response()
}

pub async fn list_scheduled_functions(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({ "project_ref": project_ref, "schedules": [] })).into_response()
}

pub async fn list_project_webhooks(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({ "project_ref": project_ref, "webhooks": [] })).into_response()
}

pub async fn list_project_audit_events(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let (_, capability) =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok(pair) => pair,
            Err(resp) => return resp,
        };
    Json(serde_json::json!({
        "project_ref": project_ref,
        "capability": capability,
        "events": []
    }))
    .into_response()
}

pub async fn list_project_diagnostics(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({ "project_ref": project_ref, "runs": [] })).into_response()
}

pub async fn list_project_notebooks(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let items = state
        .mem
        .lock()
        .notebooks
        .get(&project_ref)
        .cloned()
        .unwrap_or_default();
    Json(items).into_response()
}

pub async fn create_project_notebook(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CreateNotebookRequest>,
) -> Response {
    let (principal, _) =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok(pair) => pair,
            Err(resp) => return resp,
        };
    let name = body.name.trim();
    if name.is_empty() || name.len() > 160 {
        return json_error(StatusCode::BAD_REQUEST, "400", "Invalid notebook name");
    }
    let item = NotebookItem {
        id: Uuid::new_v4().to_string(),
        project_ref: project_ref.clone(),
        owner_principal: principal.principal_id().to_owned(),
        name: name.to_owned(),
        content: body.content,
        revision: 1,
        updated_at: now_utc_iso(),
    };
    state
        .mem
        .lock()
        .notebooks
        .entry(project_ref)
        .or_default()
        .push(item.clone());
    (StatusCode::CREATED, Json(item)).into_response()
}

pub async fn list_project_collaborators(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({ "project_ref": project_ref, "collaborators": [] })).into_response()
}

pub async fn get_project_egress_policy(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let policy = state
        .mem
        .lock()
        .egress_policies
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| serde_json::json!({ "mode": "allow_all_public", "allowlist": [] }));
    Json(policy).into_response()
}

pub async fn put_project_egress_policy(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(policy): Json<serde_json::Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !policy.is_object() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Egress policy must be a JSON object",
        );
    }
    state
        .mem
        .lock()
        .egress_policies
        .insert(project_ref, policy.clone());
    Json(policy).into_response()
}

pub async fn list_project_error_groups(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({ "project_ref": project_ref, "groups": [] })).into_response()
}

pub async fn get_project_usage(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({
        "project_ref": project_ref,
        "counters": {
            "cpu_milliseconds": 0,
            "storage_bytes": 0,
            "function_invocations": 0
        }
    }))
    .into_response()
}

pub async fn get_project_capacity(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let budget = state
        .mem
        .lock()
        .capacity_policies
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| serde_json::json!({ "pressure": "normal", "max_memory_mib": 512 }));
    Json(budget).into_response()
}

pub async fn put_project_capacity(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(budget): Json<serde_json::Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !budget.is_object() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Capacity budget must be a JSON object",
        );
    }
    state
        .mem
        .lock()
        .capacity_policies
        .insert(project_ref, budget.clone());
    Json(budget).into_response()
}

pub async fn get_project_health(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(serde_json::json!({
        "ref": project_ref,
        "healthy": true,
        "services": [
            { "name": "db", "healthy": true },
            { "name": "postrust", "healthy": true },
            { "name": "gotrue", "healthy": true },
            { "name": "data-gateway", "healthy": true }
        ]
    }))
    .into_response()
}
