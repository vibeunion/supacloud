//! Hierarchical project RBAC role, permission, assignment, and user/org/application
//! permission-projection endpoints (`/v1/projects/{project_ref}/rbac/*`,
//! `/v1/projects/{project_ref}/auth/users/{user_id}/roles|permissions|organizations`,
//! and `/v1/projects/{project_ref}/organizations/{org_id}/roles`).
//!
//! Persists canonical RBAC configuration inside `projects.config.rbac` via
//! `load_project_config_json` / `save_project_config_patch`, preserving contract parity
//! with the retired `packages/management-api/src/routes/project-rbac.ts` surface.

use crate::project_lifecycle_compat::{load_project_config_json, save_project_config_patch};
use crate::state::{authorize_project_route, json_error, now_utc_iso, ControlBffState};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectRbacPermission {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub resource_id: Option<String>,
    #[serde(default)]
    pub scope_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectRbacRole {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub permissions: Vec<ProjectRbacPermission>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectRbacAssignment {
    pub id: String,
    pub role_id: String,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub organization_id: Option<String>,
    #[serde(default)]
    pub application_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ProjectRbacConfig {
    #[serde(default)]
    roles: Vec<ProjectRbacRole>,
    #[serde(default)]
    assignments: Vec<ProjectRbacAssignment>,
    #[serde(default)]
    application_ids: Vec<String>,
    #[serde(default)]
    version: u64,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    catalogs: Option<Value>,
}

fn clean_opt(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

async fn read_rbac_config(state: &ControlBffState, project_ref: &str) -> ProjectRbacConfig {
    let cfg = load_project_config_json(state, project_ref).await;
    let mut parsed = cfg
        .get("rbac")
        .cloned()
        .and_then(|v| serde_json::from_value::<ProjectRbacConfig>(v).ok())
        .unwrap_or_default();
    let valid_roles: BTreeSet<String> = parsed.roles.iter().map(|r| r.id.clone()).collect();
    parsed
        .assignments
        .retain(|a| valid_roles.contains(&a.role_id));
    parsed
}

async fn write_rbac_config(
    state: &ControlBffState,
    project_ref: &str,
    mut rbac: ProjectRbacConfig,
) -> ProjectRbacConfig {
    let mut app_ids: BTreeSet<String> = rbac
        .application_ids
        .into_iter()
        .filter(|s| !s.trim().is_empty())
        .collect();
    for assignment in &rbac.assignments {
        if let Some(app_id) = assignment.application_id.as_ref().filter(|s| !s.is_empty()) {
            app_ids.insert(app_id.clone());
        }
    }
    rbac.application_ids = app_ids.into_iter().collect();
    rbac.version = rbac.version.saturating_add(1);
    rbac.updated_at = Some(now_utc_iso());
    let rbac_val = serde_json::to_value(&rbac).unwrap_or_else(|_| json!({}));
    let _ = save_project_config_patch(state, project_ref, &json!({ "rbac": rbac_val })).await;
    rbac
}

#[derive(Debug, Deserialize)]
pub struct CreateRoleBody {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateRoleBody {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreatePermissionBody {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub resource_id: Option<String>,
    #[serde(default, rename = "resourceId")]
    pub resource_id_camel: Option<String>,
    #[serde(default)]
    pub scope_id: Option<String>,
    #[serde(default, rename = "scopeId")]
    pub scope_id_camel: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AssignRoleBody {
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default, rename = "userId")]
    pub user_id_camel: Option<String>,
    #[serde(default)]
    pub organization_id: Option<String>,
    #[serde(default, rename = "organizationId")]
    pub organization_id_camel: Option<String>,
    #[serde(default)]
    pub application_id: Option<String>,
    #[serde(default, rename = "applicationId")]
    pub application_id_camel: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct UserRbacQuery {
    pub org_id: Option<String>,
    pub application_id: Option<String>,
}

pub async fn list_rbac_roles(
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
    let rbac = read_rbac_config(&state, &project_ref).await;
    let total = rbac.roles.len();
    Json(json!({ "items": rbac.roles, "total": total })).into_response()
}

pub async fn create_rbac_role(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CreateRoleBody>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let name = body.name.trim();
    if name.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "400", "name is required");
    }
    let mut rbac = read_rbac_config(&state, &project_ref).await;
    if rbac.roles.iter().any(|r| r.name.eq_ignore_ascii_case(name)) {
        return json_error(StatusCode::CONFLICT, "409", "Role name already exists");
    }
    let now = now_utc_iso();
    let role = ProjectRbacRole {
        id: format!("role_{}", Uuid::new_v4().simple()),
        name: name.to_owned(),
        description: body.description,
        permissions: Vec::new(),
        created_at: now.clone(),
        updated_at: now,
    };
    rbac.roles.push(role.clone());
    let _ = write_rbac_config(&state, &project_ref, rbac).await;
    Json(role).into_response()
}

pub async fn get_rbac_role(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, role_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let rbac = read_rbac_config(&state, &project_ref).await;
    match rbac.roles.into_iter().find(|r| r.id == role_id) {
        Some(role) => Json(role).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "Role not found"),
    }
}

pub async fn update_rbac_role(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, role_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<UpdateRoleBody>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let mut rbac = read_rbac_config(&state, &project_ref).await;
    let Some(idx) = rbac.roles.iter().position(|r| r.id == role_id) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Role not found");
    };
    let next_name = body
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&rbac.roles[idx].name)
        .to_owned();
    if rbac
        .roles
        .iter()
        .any(|r| r.id != role_id && r.name.eq_ignore_ascii_case(&next_name))
    {
        return json_error(StatusCode::CONFLICT, "409", "Role name already exists");
    }
    rbac.roles[idx].name = next_name;
    if body.description.is_some() {
        rbac.roles[idx].description = body.description;
    }
    rbac.roles[idx].updated_at = now_utc_iso();
    let updated = rbac.roles[idx].clone();
    let _ = write_rbac_config(&state, &project_ref, rbac).await;
    Json(updated).into_response()
}

pub async fn delete_rbac_role(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, role_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let mut rbac = read_rbac_config(&state, &project_ref).await;
    let before = rbac.roles.len();
    rbac.roles.retain(|r| r.id != role_id);
    if rbac.roles.len() == before {
        return json_error(StatusCode::NOT_FOUND, "404", "Role not found");
    }
    rbac.assignments.retain(|a| a.role_id != role_id);
    let _ = write_rbac_config(&state, &project_ref, rbac).await;
    Json(json!({ "deleted": true, "role_id": role_id })).into_response()
}

pub async fn list_rbac_role_permissions(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, role_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let rbac = read_rbac_config(&state, &project_ref).await;
    let Some(role) = rbac.roles.into_iter().find(|r| r.id == role_id) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Role not found");
    };
    let total = role.permissions.len();
    Json(json!({ "items": role.permissions, "total": total })).into_response()
}

pub async fn create_rbac_role_permission(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, role_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CreatePermissionBody>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let name = body.name.trim();
    if name.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "400", "name is required");
    }
    let mut rbac = read_rbac_config(&state, &project_ref).await;
    let Some(role) = rbac.roles.iter_mut().find(|r| r.id == role_id) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Role not found");
    };
    if let Some(existing) = role.permissions.iter().find(|p| p.name == name).cloned() {
        return Json(existing).into_response();
    }
    let now = now_utc_iso();
    let perm = ProjectRbacPermission {
        id: format!("perm_{}", Uuid::new_v4().simple()),
        name: name.to_owned(),
        description: body.description,
        resource_id: clean_opt(body.resource_id.or(body.resource_id_camel)),
        scope_id: clean_opt(body.scope_id.or(body.scope_id_camel)),
        created_at: now.clone(),
        updated_at: now.clone(),
    };
    role.permissions.push(perm.clone());
    role.updated_at = now;
    let _ = write_rbac_config(&state, &project_ref, rbac).await;
    Json(perm).into_response()
}

pub async fn delete_rbac_role_permission(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, role_id, permission_id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let mut rbac = read_rbac_config(&state, &project_ref).await;
    let Some(role) = rbac.roles.iter_mut().find(|r| r.id == role_id) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Role not found");
    };
    let before = role.permissions.len();
    role.permissions.retain(|p| p.id != permission_id);
    if role.permissions.len() == before {
        return json_error(StatusCode::NOT_FOUND, "404", "Permission not found");
    }
    role.updated_at = now_utc_iso();
    let _ = write_rbac_config(&state, &project_ref, rbac).await;
    Json(json!({ "deleted": true, "permission_id": permission_id })).into_response()
}

pub async fn list_rbac_role_assignments(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, role_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let rbac = read_rbac_config(&state, &project_ref).await;
    if !rbac.roles.iter().any(|r| r.id == role_id) {
        return json_error(StatusCode::NOT_FOUND, "404", "Role not found");
    }
    let items: Vec<ProjectRbacAssignment> = rbac
        .assignments
        .into_iter()
        .filter(|a| a.role_id == role_id)
        .collect();
    let total = items.len();
    Json(json!({ "items": items, "total": total })).into_response()
}

pub async fn assign_rbac_role(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, role_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<AssignRoleBody>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let user_id = clean_opt(body.user_id.or(body.user_id_camel));
    let organization_id = clean_opt(body.organization_id.or(body.organization_id_camel));
    let application_id = clean_opt(body.application_id.or(body.application_id_camel));
    if user_id.is_none() && application_id.is_none() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "A userId or applicationId target is required for role assignment",
        );
    }
    let mut rbac = read_rbac_config(&state, &project_ref).await;
    if !rbac.roles.iter().any(|r| r.id == role_id) {
        return json_error(StatusCode::NOT_FOUND, "404", "Role not found");
    }
    if let Some(existing) = rbac
        .assignments
        .iter()
        .find(|a| {
            a.role_id == role_id
                && a.user_id == user_id
                && a.organization_id == organization_id
                && a.application_id == application_id
        })
        .cloned()
    {
        return Json(existing).into_response();
    }
    let assignment = ProjectRbacAssignment {
        id: format!("assign_{}", Uuid::new_v4().simple()),
        role_id,
        user_id,
        organization_id,
        application_id,
        created_at: now_utc_iso(),
    };
    rbac.assignments.push(assignment.clone());
    let _ = write_rbac_config(&state, &project_ref, rbac).await;
    Json(assignment).into_response()
}

pub async fn revoke_rbac_role(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, role_id, assignment_id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let mut rbac = read_rbac_config(&state, &project_ref).await;
    if !rbac.roles.iter().any(|r| r.id == role_id) {
        return json_error(StatusCode::NOT_FOUND, "404", "Role not found");
    }
    let before = rbac.assignments.len();
    rbac.assignments
        .retain(|a| !(a.id == assignment_id && a.role_id == role_id));
    if rbac.assignments.len() == before {
        return json_error(StatusCode::NOT_FOUND, "404", "Assignment not found");
    }
    let _ = write_rbac_config(&state, &project_ref, rbac).await;
    Json(json!({ "deleted": true, "assignment_id": assignment_id })).into_response()
}

fn scope_matches(assignment_scope: Option<&str>, requested_scope: Option<&str>) -> bool {
    let a = assignment_scope.map(str::trim).filter(|s| !s.is_empty());
    let req = requested_scope.map(str::trim).filter(|s| !s.is_empty());
    match req {
        None => a.is_none(),
        Some(target) => a.is_none() || a == Some(target),
    }
}

fn enrich_assignments_with_role(
    roles: &[ProjectRbacRole],
    assignments: impl Iterator<Item = ProjectRbacAssignment>,
) -> Vec<Value> {
    let roles_by_id: BTreeMap<&str, &ProjectRbacRole> =
        roles.iter().map(|r| (r.id.as_str(), r)).collect();
    assignments
        .map(|a| {
            let role_val = roles_by_id
                .get(a.role_id.as_str())
                .and_then(|r| serde_json::to_value(r).ok())
                .unwrap_or(Value::Null);
            json!({
                "id": a.id,
                "role_id": a.role_id,
                "user_id": a.user_id,
                "organization_id": a.organization_id,
                "application_id": a.application_id,
                "created_at": a.created_at,
                "role": role_val,
            })
        })
        .collect()
}

pub async fn list_application_rbac_roles(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, application_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let rbac = read_rbac_config(&state, &project_ref).await;
    let items = enrich_assignments_with_role(
        &rbac.roles,
        rbac.assignments
            .into_iter()
            .filter(|a| a.application_id.as_deref() == Some(application_id.as_str())),
    );
    let total = items.len();
    Json(json!({ "items": items, "total": total })).into_response()
}

pub async fn list_organization_rbac_roles(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, org_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let rbac = read_rbac_config(&state, &project_ref).await;
    let items = enrich_assignments_with_role(
        &rbac.roles,
        rbac.assignments
            .into_iter()
            .filter(|a| a.organization_id.as_deref() == Some(org_id.as_str())),
    );
    let total = items.len();
    Json(json!({ "items": items, "total": total })).into_response()
}

pub async fn list_user_rbac_roles(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    Query(query): Query<UserRbacQuery>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let rbac = read_rbac_config(&state, &project_ref).await;
    let req_app = query.application_id.as_deref();
    let items = enrich_assignments_with_role(
        &rbac.roles,
        rbac.assignments.into_iter().filter(|a| {
            a.user_id.as_deref() == Some(user_id.as_str())
                && scope_matches(a.application_id.as_deref(), req_app)
        }),
    );
    let total = items.len();
    Json(json!({ "items": items, "total": total })).into_response()
}

pub async fn resolve_user_rbac_permissions(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    Query(query): Query<UserRbacQuery>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let rbac = read_rbac_config(&state, &project_ref).await;
    let roles_by_id: BTreeMap<&str, &ProjectRbacRole> =
        rbac.roles.iter().map(|r| (r.id.as_str(), r)).collect();
    let req_org = query.org_id.as_deref();
    let req_app = query.application_id.as_deref();

    let mut role_names = BTreeSet::new();
    let mut permission_names = BTreeSet::new();
    let mut scopes = BTreeSet::new();

    for assignment in rbac.assignments.iter().filter(|a| {
        a.user_id.as_deref() == Some(user_id.as_str())
            && scope_matches(a.organization_id.as_deref(), req_org)
            && scope_matches(a.application_id.as_deref(), req_app)
    }) {
        if let Some(role) = roles_by_id.get(assignment.role_id.as_str()) {
            role_names.insert(role.name.clone());
            for perm in &role.permissions {
                permission_names.insert(perm.name.clone());
                if let Some(scope) = perm.scope_id.as_ref().filter(|s| !s.is_empty()) {
                    scopes.insert(scope.clone());
                }
            }
        }
    }

    let mut out = json!({
        "roles": role_names.into_iter().collect::<Vec<_>>(),
        "permissions": permission_names.into_iter().collect::<Vec<_>>(),
        "scopes": scopes.into_iter().collect::<Vec<_>>(),
    });
    if let (Some(app_id), Some(obj)) = (query.application_id, out.as_object_mut()) {
        obj.insert("application_id".to_owned(), Value::String(app_id));
    }
    Json(out).into_response()
}

pub async fn list_user_organizations(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
                       SELECT o.id::text AS id, o.name, o.slug, o.description,
                              m.role AS member_role, o.created_at, o.updated_at
                       FROM public.project_business_organizations o
                       INNER JOIN public.project_business_organization_members m
                         ON m.organization_id = o.id AND m.project_ref = o.project_ref
                       WHERE o.project_ref = $1 AND m.user_id = $2
                       ORDER BY o.created_at ASC
                     ) t",
                    &[&project_ref, &user_id],
                )
                .await
            {
                let items: Value = row.get(0);
                let total = items.as_array().map_or(0, Vec::len);
                return Json(json!({ "items": items, "total": total })).into_response();
            }
        }
    }
    Json(json!({ "items": [], "total": 0 })).into_response()
}

#[cfg(test)]
mod tests {
    use crate::{build_control_bff_router, ControlBffState};
    use axum::http::StatusCode;
    use serde_json::{json, Value};
    use std::sync::Arc;
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };

    async fn spawn_test_bff() -> (String, tokio::task::JoinHandle<()>) {
        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-token".to_owned()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let state = Arc::new(ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef-enc-key",
            "edge-runtime",
            "http://127.0.0.1:9".to_owned(),
            "http://127.0.0.1:9".to_owned(),
        ));
        let app = build_control_bff_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test bff");
        let addr = listener.local_addr().expect("local addr");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn retired_config_auth_fails_closed_instead_of_hitting_vertical_domain() {
        let (base, _handle) = spawn_test_bff().await;
        let client = reqwest::Client::new();

        for method in [
            reqwest::Method::GET,
            reqwest::Method::POST,
            reqwest::Method::PATCH,
            reqwest::Method::PUT,
            reqwest::Method::DELETE,
        ] {
            let res = client
                .request(
                    method.clone(),
                    format!("{base}/v1/projects/proj_a/config/auth"),
                )
                .bearer_auth("master-token")
                .json(&json!({ "site_url": "https://auth.example.com" }))
                .send()
                .await
                .expect("send request");
            assert_eq!(
                res.status(),
                StatusCode::NOT_FOUND,
                "method {method} on /config/auth must fail closed with 404"
            );
            let payload: Value = res.json().await.expect("json error");
            assert_eq!(payload["code"], "RETIRED_AUTH_CONFIG_ENDPOINT");
        }
    }

    #[tokio::test]
    async fn oauth_client_regenerate_secret_and_user_lifecycle_compat_routes_work() {
        let (base, _handle) = spawn_test_bff().await;
        let client = reqwest::Client::new();

        // 1. OAuth client regenerate-secret compatibility alias
        let created_client: Value = client
            .post(format!("{base}/v1/projects/proj_a/auth/oauth-clients"))
            .bearer_auth("master-token")
            .json(&json!({
                "client_name": "SupAuth Portal",
                "redirect_uris": ["https://app.example.com/callback"]
            }))
            .send()
            .await
            .expect("create oauth client")
            .json()
            .await
            .expect("oauth client json");
        let client_id = created_client["client_id"].as_str().expect("client_id");

        let regen_res = client
            .post(format!(
                "{base}/v1/projects/proj_a/auth/oauth-clients/{client_id}/regenerate-secret"
            ))
            .bearer_auth("master-token")
            .send()
            .await
            .expect("regenerate secret");
        assert_eq!(regen_res.status(), StatusCode::OK);
        let regen_json: Value = regen_res.json().await.expect("regen json");
        assert_eq!(regen_json["client_id"], client_id);
        assert!(regen_json["client_secret"]
            .as_str()
            .is_some_and(|s| s.starts_with("sboas_")));

        // 2. User suspend / unsuspend / action-link / mfa reset / grants
        let created_user: Value = client
            .post(format!("{base}/v1/projects/proj_a/auth/users"))
            .bearer_auth("master-token")
            .json(&json!({ "email": "alice@example.com", "email_confirm": true }))
            .send()
            .await
            .expect("create user")
            .json()
            .await
            .expect("user json");
        let user_id = created_user["id"].as_str().expect("user id");

        let suspended: Value = client
            .post(format!(
                "{base}/v1/projects/proj_a/auth/users/{user_id}/suspend"
            ))
            .bearer_auth("master-token")
            .send()
            .await
            .expect("suspend")
            .json()
            .await
            .expect("suspend json");
        assert_eq!(suspended["ban_duration"], "876000h");

        let unsuspended: Value = client
            .post(format!(
                "{base}/v1/projects/proj_a/auth/users/{user_id}/unsuspend"
            ))
            .bearer_auth("master-token")
            .send()
            .await
            .expect("unsuspend")
            .json()
            .await
            .expect("unsuspend json");
        assert!(unsuspended["banned_until"].is_null());

        let link_res = client
            .post(format!(
                "{base}/v1/projects/proj_a/auth/users/{user_id}/action-link"
            ))
            .bearer_auth("master-token")
            .json(&json!({ "type": "recovery" }))
            .send()
            .await
            .expect("action link");
        assert_eq!(link_res.status(), StatusCode::OK);
        let link_json: Value = link_res.json().await.expect("link json");
        assert_eq!(link_json["email"], "alice@example.com");
        assert!(link_json["properties"]["action_link"]
            .as_str()
            .is_some_and(|s| s.contains("type=recovery")));

        let mfa_res = client
            .post(format!(
                "{base}/v1/projects/proj_a/auth/users/{user_id}/mfa/factor_123/reset"
            ))
            .bearer_auth("master-token")
            .send()
            .await
            .expect("mfa reset");
        assert_eq!(mfa_res.status(), StatusCode::OK);
        let mfa_json: Value = mfa_res.json().await.expect("mfa json");
        assert_eq!(mfa_json["reset"], true);
        assert_eq!(mfa_json["factor_id"], "factor_123");

        let grants_res = client
            .get(format!(
                "{base}/v1/projects/proj_a/auth/users/{user_id}/grants"
            ))
            .bearer_auth("master-token")
            .send()
            .await
            .expect("grants");
        assert_eq!(grants_res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn hierarchical_project_rbac_crud_and_user_permission_resolution_work() {
        let (base, _handle) = spawn_test_bff().await;
        let client = reqwest::Client::new();
        let user_id = "123e4567-e89b-42d3-a456-426614174000";

        let role: Value = client
            .post(format!("{base}/v1/projects/proj_a/rbac/roles"))
            .bearer_auth("master-token")
            .json(&json!({ "name": "billing-admin", "description": "Billing managers" }))
            .send()
            .await
            .expect("create role")
            .json()
            .await
            .expect("role json");
        let role_id = role["id"].as_str().expect("role id");

        let perm_res = client
            .post(format!(
                "{base}/v1/projects/proj_a/rbac/roles/{role_id}/permissions"
            ))
            .bearer_auth("master-token")
            .json(&json!({ "name": "invoices:write", "scopeId": "scope_invoices" }))
            .send()
            .await
            .expect("add permission");
        assert_eq!(perm_res.status(), StatusCode::OK);

        let assign: Value = client
            .post(format!(
                "{base}/v1/projects/proj_a/rbac/roles/{role_id}/assign"
            ))
            .bearer_auth("master-token")
            .json(&json!({
                "userId": user_id,
                "organizationId": "org_1",
                "applicationId": "app_1"
            }))
            .send()
            .await
            .expect("assign role")
            .json()
            .await
            .expect("assign json");
        let assign_id = assign["id"].as_str().expect("assign id");

        let resolved: Value = client
            .get(format!(
                "{base}/v1/projects/proj_a/auth/users/{user_id}/permissions?org_id=org_1&application_id=app_1"
            ))
            .bearer_auth("master-token")
            .send()
            .await
            .expect("resolve permissions")
            .json()
            .await
            .expect("resolved json");
        assert_eq!(resolved["roles"], json!(["billing-admin"]));
        assert_eq!(resolved["permissions"], json!(["invoices:write"]));
        assert_eq!(resolved["scopes"], json!(["scope_invoices"]));

        let org_roles: Value = client
            .get(format!(
                "{base}/v1/projects/proj_a/organizations/org_1/roles"
            ))
            .bearer_auth("master-token")
            .send()
            .await
            .expect("org roles")
            .json()
            .await
            .expect("org roles json");
        assert_eq!(org_roles["total"], 1);

        let app_roles: Value = client
            .get(format!(
                "{base}/v1/projects/proj_a/rbac/applications/app_1/roles"
            ))
            .bearer_auth("master-token")
            .send()
            .await
            .expect("app roles")
            .json()
            .await
            .expect("app roles json");
        assert_eq!(app_roles["total"], 1);

        let revoke_res = client
            .delete(format!(
                "{base}/v1/projects/proj_a/rbac/roles/{role_id}/assign/{assign_id}"
            ))
            .bearer_auth("master-token")
            .send()
            .await
            .expect("revoke");
        assert_eq!(revoke_res.status(), StatusCode::OK);
    }
}
