use crate::state::{
    authorize_admin, authorize_project_route, json_error, now_utc_iso, ControlBffState,
    OrganizationItem, OrganizationMemberItem, OrganizationTeamItem, ProjectRuntimeMaterialRecord,
    SecretMetadataItem,
};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use std::sync::Arc;
use supacloud_meta_db::crypto::{
    encrypt_secret_if_needed, generate_publishable_api_key, generate_secret_api_key,
    hash_secret_api_key,
};
use supacloud_meta_db::{PostgresProjectCatalogStore, ProjectCatalogEntry, ProjectCatalogStore};
use supacloud_runtime_core::security::is_valid_project_ref;
use uuid::Uuid;

#[derive(Debug, Deserialize)]
pub struct CreateOrgRequest {
    pub name: String,
    pub slug: Option<String>,
    pub plan: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct PatchOrgRequest {
    pub name: Option<String>,
    pub plan: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AddOrgMemberRequest {
    pub email: String,
    pub role: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateTeamRequest {
    pub name: String,
    pub slug: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateProjectRequest {
    pub name: String,
    #[serde(rename = "ref")]
    pub project_ref: Option<String>,
    pub region: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpsertSecretItem {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Deserialize)]
pub struct UpsertControlSecretRequest {
    pub scope: String,
    pub name: String,
    pub value: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateBranchRequest {
    pub branch_name: String,
}

fn slugify(input: &str) -> String {
    let raw: String = input
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let collapsed = raw
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    if collapsed.is_empty() {
        format!("org-{}", &Uuid::new_v4().simple().to_string()[..8])
    } else {
        collapsed
    }
}

pub async fn list_organizations(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(rows) = client
                .query(
                    "SELECT id::text AS id, name, slug, plan, owner_id
                     FROM organizations
                     ORDER BY created_at ASC",
                    &[],
                )
                .await
            {
                let items: Vec<OrganizationItem> = rows
                    .iter()
                    .map(|r| OrganizationItem {
                        id: r.get("id"),
                        name: r.get("name"),
                        slug: r.get("slug"),
                        plan: r.get("plan"),
                        owner_id: r.get("owner_id"),
                        created_at: now_utc_iso(),
                    })
                    .collect();
                return Json(items).into_response();
            }
        }
    }
    let items: Vec<OrganizationItem> = state.mem.lock().organizations.values().cloned().collect();
    Json(items).into_response()
}

pub async fn create_organization(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CreateOrgRequest>,
) -> Response {
    let principal = match authorize_admin(&state, &method, &uri, &headers).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let name = body.name.trim();
    if name.is_empty() || name.len() > 100 {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Organization name must be between 1 and 100 characters",
        );
    }
    let slug = body
        .slug
        .as_deref()
        .map(slugify)
        .unwrap_or_else(|| slugify(name));
    let plan = body.plan.unwrap_or_else(|| "free".to_owned());
    let org = OrganizationItem {
        id: Uuid::new_v4().to_string(),
        name: name.to_owned(),
        slug: slug.clone(),
        plan,
        owner_id: Some(principal.principal_id().to_owned()),
        created_at: now_utc_iso(),
    };
    let mut guard = state.mem.lock();
    if guard.organizations.contains_key(&slug) {
        return json_error(
            StatusCode::CONFLICT,
            "409",
            format!("Organization slug '{slug}' already exists"),
        );
    }
    guard.organizations.insert(slug, org.clone());
    (StatusCode::CREATED, Json(org)).into_response()
}

pub async fn get_organization(
    State(state): State<Arc<ControlBffState>>,
    Path(slug): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let guard = state.mem.lock();
    match guard.organizations.get(&slug) {
        Some(org) => Json(org.clone()).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "Organization not found"),
    }
}

pub async fn patch_organization(
    State(state): State<Arc<ControlBffState>>,
    Path(slug): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<PatchOrgRequest>,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let mut guard = state.mem.lock();
    let Some(org) = guard.organizations.get_mut(&slug) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Organization not found");
    };
    if let Some(name) = body
        .name
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        org.name = name;
    }
    if let Some(plan) = body
        .plan
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        org.plan = plan;
    }
    Json(org.clone()).into_response()
}

pub async fn list_org_members(
    State(state): State<Arc<ControlBffState>>,
    Path(slug): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let guard = state.mem.lock();
    let members = guard.org_members.get(&slug).cloned().unwrap_or_default();
    Json(members).into_response()
}

pub async fn add_org_member(
    State(state): State<Arc<ControlBffState>>,
    Path(slug): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<AddOrgMemberRequest>,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let email = body.email.trim().to_ascii_lowercase();
    if !email.contains('@') {
        return json_error(StatusCode::BAD_REQUEST, "400", "Valid email is required");
    }
    let item = OrganizationMemberItem {
        id: Uuid::new_v4().to_string(),
        email,
        role: body.role.unwrap_or_else(|| "member".to_owned()),
        created_at: now_utc_iso(),
    };
    state
        .mem
        .lock()
        .org_members
        .entry(slug)
        .or_default()
        .push(item.clone());
    (StatusCode::CREATED, Json(item)).into_response()
}

pub async fn list_org_teams(
    State(state): State<Arc<ControlBffState>>,
    Path(slug): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let teams = state
        .mem
        .lock()
        .org_teams
        .get(&slug)
        .cloned()
        .unwrap_or_default();
    Json(teams).into_response()
}

pub async fn create_org_team(
    State(state): State<Arc<ControlBffState>>,
    Path(slug): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CreateTeamRequest>,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let team_slug = body
        .slug
        .as_deref()
        .map(slugify)
        .unwrap_or_else(|| slugify(&body.name));
    let item = OrganizationTeamItem {
        id: Uuid::new_v4().to_string(),
        name: body.name.trim().to_owned(),
        slug: team_slug,
        description: body.description,
        created_at: now_utc_iso(),
    };
    state
        .mem
        .lock()
        .org_teams
        .entry(slug)
        .or_default()
        .push(item.clone());
    (StatusCode::CREATED, Json(item)).into_response()
}

pub async fn list_projects(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    if let Some(ref pool) = state.meta_pool {
        let store = PostgresProjectCatalogStore::new(pool.inner().clone());
        let projects = store.list_projects().await;
        if !projects.is_empty() {
            let list: Vec<serde_json::Value> = projects
                .iter()
                .map(|p| {
                    serde_json::json!({
                        "id": p.id,
                        "ref": p.project_ref,
                        "name": p.name,
                        "status": p.status,
                        "region": p.region,
                        "created_at": p.created_at_iso,
                        "updated_at": p.updated_at_iso,
                    })
                })
                .collect();
            return Json(list).into_response();
        }
    }
    let list: Vec<serde_json::Value> = state
        .mem
        .lock()
        .projects
        .values()
        .map(|p| {
            serde_json::json!({
                "id": p.id,
                "ref": p.project_ref,
                "name": p.name,
                "status": p.status,
                "region": p.region,
                "created_at": p.created_at_iso,
                "updated_at": p.updated_at_iso,
            })
        })
        .collect();
    Json(list).into_response()
}

pub async fn create_project(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CreateProjectRequest>,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let name = body.name.trim();
    if name.is_empty() || name.len() > 100 {
        return json_error(StatusCode::BAD_REQUEST, "400", "Invalid project name");
    }
    let project_ref = body
        .project_ref
        .unwrap_or_else(|| Uuid::new_v4().simple().to_string()[..20].to_owned());
    if !is_valid_project_ref(&project_ref) || project_ref.len() > 20 {
        return json_error(StatusCode::BAD_REQUEST, "400", "Invalid project ref");
    }
    let pub_key = match generate_publishable_api_key() {
        Ok(k) => k,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
    };
    let sec_key = match generate_secret_api_key() {
        Ok(k) => k,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
    };
    let sec_hash = hash_secret_api_key(&sec_key);
    let now = now_utc_iso();
    let entry = ProjectCatalogEntry {
        id: Uuid::new_v4().to_string(),
        project_ref: project_ref.clone(),
        name: name.to_owned(),
        status: "active".to_owned(),
        region: body.region.unwrap_or_else(|| "local".to_owned()),
        db_name: format!("supa_{project_ref}"),
        db_user: format!("role_{project_ref}"),
        secret_key_hash: Some(sec_hash),
        created_at_iso: now.clone(),
        updated_at_iso: Some(now.clone()),
    };
    let mut guard = state.mem.lock();
    if guard.projects.contains_key(&project_ref) {
        return json_error(StatusCode::CONFLICT, "409", "Project ref already exists");
    }
    let jwt_secret = format!("jwt_{}_{}", project_ref, Uuid::new_v4().simple());
    let anon_key =
        crate::auth_gateway_broker::mint_hs256_project_role_jwt(&project_ref, "anon", &jwt_secret);
    let service_role_key = crate::auth_gateway_broker::mint_hs256_project_role_jwt(
        &project_ref,
        "service_role",
        &jwt_secret,
    );
    guard.projects.insert(project_ref.clone(), entry.clone());
    guard
        .project_api_keys
        .insert(project_ref.clone(), (pub_key.clone(), sec_key.clone()));
    guard.project_runtime_materials.insert(
        project_ref.clone(),
        ProjectRuntimeMaterialRecord {
            jwt_secret,
            anon_key,
            service_role_key,
            publishable_key: pub_key.clone(),
            secret_key: sec_key.clone(),
            ..ProjectRuntimeMaterialRecord::default()
        },
    );

    (
        StatusCode::CREATED,
        Json(serde_json::json!({
            "id": entry.id,
            "ref": entry.project_ref,
            "name": entry.name,
            "status": entry.status,
            "region": entry.region,
            "publishable_key": pub_key,
            "secret_key": sec_key,
            "created_at": now,
        })),
    )
        .into_response()
}

pub async fn get_project(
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
    if let Some(ref pool) = state.meta_pool {
        let store = PostgresProjectCatalogStore::new(pool.inner().clone());
        if let Some(entry) = store.get_project(&project_ref).await {
            return Json(serde_json::json!({
                "id": entry.id,
                "ref": entry.project_ref,
                "name": entry.name,
                "status": entry.status,
                "region": entry.region,
                "db_name": entry.db_name,
                "db_user": entry.db_user,
                "created_at": entry.created_at_iso,
                "updated_at": entry.updated_at_iso,
            }))
            .into_response();
        }
    }
    let guard = state.mem.lock();
    let Some(entry) = guard.projects.get(&project_ref) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };
    Json(serde_json::json!({
        "id": entry.id,
        "ref": entry.project_ref,
        "name": entry.name,
        "status": entry.status,
        "region": entry.region,
        "db_name": entry.db_name,
        "db_user": entry.db_user,
        "created_at": entry.created_at_iso,
        "updated_at": entry.updated_at_iso,
    }))
    .into_response()
}

pub async fn pause_project(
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
    let mut guard = state.mem.lock();
    let Some(entry) = guard.projects.get_mut(&project_ref) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };
    entry.status = "paused".to_owned();
    entry.updated_at_iso = Some(now_utc_iso());
    Json(serde_json::json!({ "ref": project_ref, "status": "paused" })).into_response()
}

pub async fn restore_project(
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
    let mut guard = state.mem.lock();
    let Some(entry) = guard.projects.get_mut(&project_ref) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };
    entry.status = "active".to_owned();
    entry.updated_at_iso = Some(now_utc_iso());
    Json(serde_json::json!({ "ref": project_ref, "status": "active" })).into_response()
}

pub async fn get_project_api_keys(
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
    let guard = state.mem.lock();
    let Some((pub_key, _)) = guard.project_api_keys.get(&project_ref) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };
    Json(serde_json::json!([
        { "name": "publishable", "api_key": pub_key, "type": "publishable" },
        { "name": "secret", "api_key": "sb_secret_********", "type": "secret" }
    ]))
    .into_response()
}

pub async fn rotate_project_api_keys(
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
    let next_pub = match generate_publishable_api_key() {
        Ok(k) => k,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
    };
    let next_sec = match generate_secret_api_key() {
        Ok(k) => k,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
    };
    let next_hash = hash_secret_api_key(&next_sec);
    let mut guard = state.mem.lock();
    let Some(project) = guard.projects.get_mut(&project_ref) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };
    project.secret_key_hash = Some(next_hash);
    project.updated_at_iso = Some(now_utc_iso());
    guard
        .project_api_keys
        .insert(project_ref.clone(), (next_pub.clone(), next_sec.clone()));
    if let Some(mat) = guard.project_runtime_materials.get_mut(&project_ref) {
        mat.publishable_key = next_pub.clone();
        mat.secret_key = next_sec.clone();
    }
    Json(serde_json::json!({
        "ref": project_ref,
        "publishable_key": next_pub,
        "secret_key": next_sec,
    }))
    .into_response()
}

pub async fn list_project_secrets(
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
    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(rows) = client
                .query(
                    "SELECT name, to_char(updated_at AT TIME ZONE 'UTC',
                         'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at
                     FROM public.project_secrets
                     WHERE project_ref = $1
                     ORDER BY name ASC",
                    &[&project_ref],
                )
                .await
            {
                let list: Vec<SecretMetadataItem> = rows
                    .iter()
                    .map(|r| SecretMetadataItem {
                        name: r.get("name"),
                        updated_at: r.get::<_, Option<String>>("updated_at").unwrap_or_default(),
                    })
                    .collect();
                return Json(list).into_response();
            }
        }
    }
    let guard = state.mem.lock();
    let list: Vec<SecretMetadataItem> = guard
        .project_secrets
        .get(&project_ref)
        .map(|m| {
            m.iter()
                .map(|(name, (_, updated_at))| SecretMetadataItem {
                    name: name.clone(),
                    updated_at: updated_at.clone(),
                })
                .collect()
        })
        .unwrap_or_default();
    Json(list).into_response()
}

pub async fn upsert_project_secrets(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(items): Json<Vec<UpsertSecretItem>>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let now = now_utc_iso();
    let mut encrypted_pairs = Vec::with_capacity(items.len());
    for item in items {
        let name = item.name.trim().to_owned();
        if name.is_empty() {
            return json_error(
                StatusCode::BAD_REQUEST,
                "400",
                "Secret name cannot be empty",
            );
        }
        let enc = match encrypt_secret_if_needed(&item.value, &state.secrets_encryption_key) {
            Ok(v) => v,
            Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
        };
        encrypted_pairs.push((name, enc));
    }
    let mut guard = state.mem.lock();
    let map = guard.project_secrets.entry(project_ref).or_default();
    for (name, enc) in &encrypted_pairs {
        map.insert(name.clone(), (enc.clone(), now.clone()));
    }
    Json(serde_json::json!({ "saved": encrypted_pairs.len() })).into_response()
}

pub async fn delete_project_secret(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, secret_name)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let removed = state
        .mem
        .lock()
        .project_secrets
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&secret_name))
        .is_some();
    Json(serde_json::json!({ "deleted": removed, "name": secret_name })).into_response()
}

pub async fn upsert_control_secret(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<UpsertControlSecretRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    const ALLOWED_SCOPES: &[&str] = &[
        "captcha",
        "connector",
        "auth-hook",
        "sms-provider",
        "webhook",
        "wrapper",
        "notification",
        "app-secret",
    ];
    if !ALLOWED_SCOPES.contains(&body.scope.as_str()) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Unsupported control secret scope",
        );
    }
    let enc = match encrypt_secret_if_needed(&body.value, &state.secrets_encryption_key) {
        Ok(v) => v,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
    };
    state
        .mem
        .lock()
        .control_secrets
        .entry(project_ref)
        .or_default()
        .insert((body.scope.clone(), body.name.clone()), enc);
    Json(serde_json::json!({ "ok": true, "scope": body.scope, "name": body.name })).into_response()
}

pub async fn list_project_branches(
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
    Json(serde_json::json!([
        {
            "project_ref": project_ref,
            "name": "main",
            "is_default": true,
            "status": "ACTIVE_HEALTHY"
        }
    ]))
    .into_response()
}

pub async fn create_project_branch(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CreateBranchRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if body.branch_name.trim().is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "400", "branch_name is required");
    }
    match state
        .ops
        .clone_branch(&project_ref, body.branch_name.trim())
        .await
    {
        Ok(outcome) => (
            StatusCode::CREATED,
            Json(serde_json::json!({
                "parent_project_ref": outcome.parent_project_ref,
                "branch_name": outcome.branch_name,
                "target_db_name": outcome.target_db_name,
                "strategy": outcome.strategy,
                "template_db_name": outcome.template_db_name,
                "file_copy_sql": outcome.file_copy_sql,
                "engine": "supacloud-platformd/branch-clone",
                "status": outcome.status
            })),
        )
            .into_response(),
        Err(err) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "BRANCH_CLONE_FAILED",
            err,
        ),
    }
}

pub async fn list_project_backups(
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
        "region": "local",
        "pitr_enabled": false,
        "backups": []
    }))
    .into_response()
}

pub async fn list_offline_packages(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let output_dir = std::env::var("SUPACLOUD_OFFLINE_BUNDLE_OUTPUT_DIR")
        .unwrap_or_else(|_| "/opt/supacloud/offline-bundles".to_owned());
    let bundles = state.ops.list_offline_bundles(&output_dir).await;
    Json(serde_json::json!({
        "schema": "supacloud.offline-bundle-manifest.v1",
        "engine": "supacloud-platformd",
        "output_dir": output_dir,
        "bundles": bundles
    }))
    .into_response()
}

#[derive(Debug, serde::Deserialize)]
pub struct BuildOfflineBundleBody {
    pub kind: String,
    #[serde(rename = "releaseVersion")]
    pub release_version: String,
    pub architecture: String,
    pub output_dir: Option<String>,
    #[serde(rename = "targetComponent")]
    pub target_component: Option<String>,
    pub addon_id: Option<String>,
    pub compression: Option<String>,
    #[serde(default)]
    pub synthetic_smoke: bool,
}

pub async fn build_offline_package(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<BuildOfflineBundleBody>,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let output_dir = body.output_dir.unwrap_or_else(|| {
        std::env::var("SUPACLOUD_OFFLINE_BUNDLE_OUTPUT_DIR")
            .unwrap_or_else(|_| "/opt/supacloud/offline-bundles".to_owned())
    });
    let request = crate::platform_ops::BuildOfflineBundleRequest {
        kind: body.kind,
        release_version: body.release_version,
        architecture: body.architecture,
        output_dir,
        target_component: body.target_component,
        addon_id: body.addon_id,
        compression: body.compression,
        synthetic_smoke: body.synthetic_smoke,
    };
    match state.ops.build_offline_bundle(request).await {
        Ok(artifact) => (StatusCode::CREATED, Json(artifact)).into_response(),
        Err(err) => json_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "OFFLINE_BUNDLE_FAILED",
            err,
        ),
    }
}
