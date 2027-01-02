use crate::project_api_key_helpers::{
    apply_grace_metadata_to_config, build_api_keys_list_payload, current_epoch_ms_u64,
    extract_active_grace_expiry, sync_rotated_api_keys_to_tenant_env, RotateProjectApiKeysRequest,
    DEFAULT_PUBLISHABLE_KEY_GRACE_PERIOD_SECS, MAX_PUBLISHABLE_KEY_GRACE_PERIOD_SECS,
};
use crate::state::{
    authorize_admin, authorize_project_route, json_error, now_utc_iso, ControlBffState,
    OrganizationItem, OrganizationMemberItem, OrganizationTeamItem, ProjectRuntimeMaterialRecord,
};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use supacloud_meta_db::crypto::{
    encrypt_secret_if_needed, encrypt_secret_with_context_if_needed, generate_publishable_api_key,
    generate_secret_api_key, hash_secret_api_key, EnvelopeContext,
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

#[derive(Debug, Default, Deserialize)]
pub struct CreateProjectRequest {
    pub name: String,
    #[serde(rename = "ref")]
    pub project_ref: Option<String>,
    pub region: Option<String>,
    #[serde(default)]
    pub jwt_secret: Option<String>,
    #[serde(default)]
    pub jwt_secret_is_base64: bool,
    #[serde(default)]
    pub anon_key: Option<String>,
    #[serde(default)]
    pub service_role_key: Option<String>,
    #[serde(default)]
    pub legacy_jwt_ref: Option<String>,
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
                    "SELECT id::text AS id, name, slug, plan, owner_id,
                            COALESCE(to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '') AS created_at_iso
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
                        created_at: r.get("created_at_iso"),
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
    let owner_id = principal.principal_id().to_owned();
    if let Some(ref pool) = state.meta_pool {
        let client = match pool.inner().get().await {
            Ok(c) => c,
            Err(e) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "503",
                    format!("control-plane database unavailable: {e}"),
                )
            }
        };
        let row = match client
            .query_one(
                "INSERT INTO organizations (name, slug, plan, owner_id)
                 VALUES ($1, $2, $3, $4)
                 RETURNING id::text AS id, name, slug, plan, owner_id,
                           COALESCE(to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '') AS created_at_iso",
                &[&name, &slug, &plan, &owner_id],
            )
            .await
        {
            Ok(r) => r,
            Err(e) => {
                if e.as_db_error()
                    .is_some_and(|db| db.code().code() == "23505")
                {
                    return json_error(
                        StatusCode::CONFLICT,
                        "409",
                        format!("Organization slug '{slug}' already exists"),
                    );
                }
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("failed to create organization: {e}"),
                );
            }
        };
        let org = OrganizationItem {
            id: row.get("id"),
            name: row.get("name"),
            slug: row.get("slug"),
            plan: row.get("plan"),
            owner_id: row.get("owner_id"),
            created_at: row.get("created_at_iso"),
        };
        state.mem.lock().organizations.insert(slug, org.clone());
        return (StatusCode::CREATED, Json(org)).into_response();
    }
    let org = OrganizationItem {
        id: Uuid::new_v4().to_string(),
        name: name.to_owned(),
        slug: slug.clone(),
        plan,
        owner_id: Some(owner_id),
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
    if let Some(ref pool) = state.meta_pool {
        let client = match pool.inner().get().await {
            Ok(c) => c,
            Err(e) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "503",
                    format!("control-plane database unavailable: {e}"),
                )
            }
        };
        return match client
            .query_opt(
                "SELECT id::text AS id, name, slug, plan, owner_id,
                        COALESCE(to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '') AS created_at_iso
                 FROM organizations WHERE slug = $1 LIMIT 1",
                &[&slug],
            )
            .await
        {
            Ok(Some(r)) => Json(OrganizationItem {
                id: r.get("id"),
                name: r.get("name"),
                slug: r.get("slug"),
                plan: r.get("plan"),
                owner_id: r.get("owner_id"),
                created_at: r.get("created_at_iso"),
            })
            .into_response(),
            Ok(None) => json_error(StatusCode::NOT_FOUND, "404", "Organization not found"),
            Err(e) => json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "500",
                format!("failed to load organization: {e}"),
            ),
        };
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
    let next_name = body
        .name
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let next_plan = body
        .plan
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    if let Some(ref pool) = state.meta_pool {
        let client = match pool.inner().get().await {
            Ok(c) => c,
            Err(e) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "503",
                    format!("control-plane database unavailable: {e}"),
                )
            }
        };
        return match client
            .query_opt(
                "UPDATE organizations
                 SET name = COALESCE($2, name),
                     plan = COALESCE($3, plan),
                     updated_at = NOW()
                 WHERE slug = $1
                 RETURNING id::text AS id, name, slug, plan, owner_id,
                           COALESCE(to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '') AS created_at_iso",
                &[&slug, &next_name, &next_plan],
            )
            .await
        {
            Ok(Some(r)) => {
                let org = OrganizationItem {
                    id: r.get("id"),
                    name: r.get("name"),
                    slug: r.get("slug"),
                    plan: r.get("plan"),
                    owner_id: r.get("owner_id"),
                    created_at: r.get("created_at_iso"),
                };
                state.mem.lock().organizations.insert(slug, org.clone());
                Json(org).into_response()
            }
            Ok(None) => json_error(StatusCode::NOT_FOUND, "404", "Organization not found"),
            Err(e) => json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "500",
                format!("failed to update organization: {e}"),
            ),
        };
    }
    let mut guard = state.mem.lock();
    let Some(org) = guard.organizations.get_mut(&slug) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Organization not found");
    };
    if let Some(name) = next_name {
        org.name = name;
    }
    if let Some(plan) = next_plan {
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
    if let Some(ref pool) = state.meta_pool {
        let client = match pool.inner().get().await {
            Ok(c) => c,
            Err(e) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "503",
                    format!("control-plane database unavailable: {e}"),
                )
            }
        };
        let org_id: Option<Uuid> = match client
            .query_opt(
                "SELECT id FROM organizations WHERE slug = $1 LIMIT 1",
                &[&slug],
            )
            .await
        {
            Ok(Some(r)) => Some(r.get(0)),
            Ok(None) => None,
            Err(e) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("failed to lookup organization: {e}"),
                )
            }
        };
        let Some(org_id) = org_id else {
            return json_error(StatusCode::NOT_FOUND, "404", "Organization not found");
        };
        return match client
            .query(
                "SELECT id::text AS id, email, role,
                        COALESCE(to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '') AS created_at_iso
                 FROM organization_members WHERE organization_id = $1 ORDER BY created_at ASC",
                &[&org_id],
            )
            .await
        {
            Ok(rows) => {
                let items: Vec<OrganizationMemberItem> = rows
                    .iter()
                    .map(|r| OrganizationMemberItem {
                        id: r.get("id"),
                        email: r.get("email"),
                        role: r.get("role"),
                        created_at: r.get("created_at_iso"),
                    })
                    .collect();
                Json(items).into_response()
            }
            Err(e) => json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "500",
                format!("failed to list organization members: {e}"),
            ),
        };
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
    let role = body.role.unwrap_or_else(|| "member".to_owned());
    if let Some(ref pool) = state.meta_pool {
        let client = match pool.inner().get().await {
            Ok(c) => c,
            Err(e) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "503",
                    format!("control-plane database unavailable: {e}"),
                )
            }
        };
        let org_id: Option<Uuid> = match client
            .query_opt(
                "SELECT id FROM organizations WHERE slug = $1 LIMIT 1",
                &[&slug],
            )
            .await
        {
            Ok(Some(r)) => Some(r.get(0)),
            Ok(None) => None,
            Err(e) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("failed to lookup organization: {e}"),
                )
            }
        };
        let Some(org_id) = org_id else {
            return json_error(StatusCode::NOT_FOUND, "404", "Organization not found");
        };
        return match client
            .query_one(
                "INSERT INTO organization_members (organization_id, email, role)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (organization_id, lower(email))
                 DO UPDATE SET role = EXCLUDED.role, updated_at = NOW()
                 RETURNING id::text AS id, email, role,
                           COALESCE(to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '') AS created_at_iso",
                &[&org_id, &email, &role],
            )
            .await
        {
            Ok(r) => {
                let item = OrganizationMemberItem {
                    id: r.get("id"),
                    email: r.get("email"),
                    role: r.get("role"),
                    created_at: r.get("created_at_iso"),
                };
                (StatusCode::CREATED, Json(item)).into_response()
            }
            Err(e) => json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "500",
                format!("failed to add organization member: {e}"),
            ),
        };
    }
    let item = OrganizationMemberItem {
        id: Uuid::new_v4().to_string(),
        email,
        role,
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
    if let Some(ref pool) = state.meta_pool {
        let client = match pool.inner().get().await {
            Ok(c) => c,
            Err(e) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "503",
                    format!("control-plane database unavailable: {e}"),
                )
            }
        };
        let org_id: Option<Uuid> = match client
            .query_opt(
                "SELECT id FROM organizations WHERE slug = $1 LIMIT 1",
                &[&slug],
            )
            .await
        {
            Ok(Some(r)) => Some(r.get(0)),
            Ok(None) => None,
            Err(e) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("failed to lookup organization: {e}"),
                )
            }
        };
        let Some(org_id) = org_id else {
            return json_error(StatusCode::NOT_FOUND, "404", "Organization not found");
        };
        return match client
            .query(
                "SELECT id::text AS id, name, slug, description,
                        COALESCE(to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '') AS created_at_iso
                 FROM organization_teams WHERE organization_id = $1 ORDER BY created_at ASC",
                &[&org_id],
            )
            .await
        {
            Ok(rows) => {
                let items: Vec<OrganizationTeamItem> = rows
                    .iter()
                    .map(|r| OrganizationTeamItem {
                        id: r.get("id"),
                        name: r.get("name"),
                        slug: r.get("slug"),
                        description: r.get("description"),
                        created_at: r.get("created_at_iso"),
                    })
                    .collect();
                Json(items).into_response()
            }
            Err(e) => json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "500",
                format!("failed to list organization teams: {e}"),
            ),
        };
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
    let team_name = body.name.trim();
    if team_name.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "400", "Team name is required");
    }
    let team_slug = body
        .slug
        .as_deref()
        .map(slugify)
        .unwrap_or_else(|| slugify(team_name));
    if let Some(ref pool) = state.meta_pool {
        let client = match pool.inner().get().await {
            Ok(c) => c,
            Err(e) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "503",
                    format!("control-plane database unavailable: {e}"),
                )
            }
        };
        let org_id: Option<Uuid> = match client
            .query_opt(
                "SELECT id FROM organizations WHERE slug = $1 LIMIT 1",
                &[&slug],
            )
            .await
        {
            Ok(Some(r)) => Some(r.get(0)),
            Ok(None) => None,
            Err(e) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("failed to lookup organization: {e}"),
                )
            }
        };
        let Some(org_id) = org_id else {
            return json_error(StatusCode::NOT_FOUND, "404", "Organization not found");
        };
        return match client
            .query_one(
                "INSERT INTO organization_teams (organization_id, name, slug, description)
                 VALUES ($1, $2, $3, $4)
                 RETURNING id::text AS id, name, slug, description,
                           COALESCE(to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '') AS created_at_iso",
                &[&org_id, &team_name, &team_slug, &body.description],
            )
            .await
        {
            Ok(r) => {
                let item = OrganizationTeamItem {
                    id: r.get("id"),
                    name: r.get("name"),
                    slug: r.get("slug"),
                    description: r.get("description"),
                    created_at: r.get("created_at_iso"),
                };
                (StatusCode::CREATED, Json(item)).into_response()
            }
            Err(e) => {
                if e.as_db_error()
                    .is_some_and(|db| db.code().code() == "23505")
                {
                    return json_error(
                        StatusCode::CONFLICT,
                        "409",
                        format!("Team slug '{team_slug}' already exists in organization"),
                    );
                }
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("failed to create organization team: {e}"),
                )
            }
        };
    }
    let item = OrganizationTeamItem {
        id: Uuid::new_v4().to_string(),
        name: team_name.to_owned(),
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
    let has_import_material = body
        .jwt_secret
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty())
        || body
            .anon_key
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        || body
            .service_role_key
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        || body
            .legacy_jwt_ref
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
    let (jwt_secret, anon_key, service_role_key, imported_legacy_jwt_ref) = if has_import_material {
        let Some(raw_jwt_secret) = body.jwt_secret.clone().filter(|s| !s.trim().is_empty()) else {
            return json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_SUPABASE_JWT_SECRET",
                "jwt_secret is required when importing external Supabase keys during project creation",
            );
        };
        let resolved = match crate::supabase_auth_migration::resolve_imported_supabase_material(
            &project_ref,
            &crate::supabase_auth_migration::ImportSupabaseAuthMaterialRequest {
                jwt_secret: raw_jwt_secret,
                jwt_secret_is_base64: body.jwt_secret_is_base64,
                anon_key: body.anon_key.clone(),
                service_role_key: body.service_role_key.clone(),
                legacy_jwt_ref: body.legacy_jwt_ref.clone(),
                enable_legacy_api_keys: Some(true),
            },
        ) {
            Ok(r) => r,
            Err((status, code, msg)) => return json_error(status, code, msg),
        };
        (
            resolved.jwt_secret,
            resolved.anon_key,
            resolved.service_role_key,
            resolved.legacy_jwt_ref,
        )
    } else {
        let generated_secret = format!(
            "jwt_{}_{}{}",
            project_ref,
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        let generated_anon = crate::auth_gateway_broker::mint_hs256_project_role_jwt(
            &project_ref,
            "anon",
            &generated_secret,
        );
        let generated_sr = crate::auth_gateway_broker::mint_hs256_project_role_jwt(
            &project_ref,
            "service_role",
            &generated_secret,
        );
        (generated_secret, generated_anon, generated_sr, None)
    };
    let initial_config = match imported_legacy_jwt_ref {
        Some(ref alias) => serde_json::json!({
            "auth_engine": "ferriskey",
            "legacy_jwt_ref": alias,
            "legacy_api_keys_enabled": true,
            "supabase_auth_imported_at": now,
        }),
        None => serde_json::json!({
            "auth_engine": "ferriskey",
        }),
    };
    let db_password = format!("pw_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let s3_secret = format!("s3_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    if let Some(ref pool) = state.meta_pool {
        let client = match pool.inner().get().await {
            Ok(c) => c,
            Err(e) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "CONTROL_PLANE_DATABASE_UNAVAILABLE",
                    format!("Control-plane database unavailable: {e}"),
                )
            }
        };
        if client
            .query_opt(
                "SELECT 1 FROM public.projects WHERE ref = $1 LIMIT 1",
                &[&project_ref],
            )
            .await
            .ok()
            .flatten()
            .is_some()
        {
            return json_error(StatusCode::CONFLICT, "409", "Project ref already exists");
        }
        let enc_key = &state.secrets_encryption_key;
        let (Ok(db_pw_enc), Ok(jwt_enc), Ok(anon_enc), Ok(srv_enc), Ok(sec_enc), Ok(s3_enc)) = (
            encrypt_secret_if_needed(&db_password, enc_key),
            encrypt_secret_if_needed(&jwt_secret, enc_key),
            encrypt_secret_if_needed(&anon_key, enc_key),
            encrypt_secret_if_needed(&service_role_key, enc_key),
            encrypt_secret_if_needed(&sec_key, enc_key),
            encrypt_secret_if_needed(&s3_secret, enc_key),
        ) else {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "PROJECT_SECRET_ENCRYPTION_FAILED",
                "Failed to encrypt project runtime material",
            );
        };
        let anon_hash = supacloud_meta_db::crypto::sha256_hex(&anon_key);
        let srv_hash = supacloud_meta_db::crypto::sha256_hex(&service_role_key);
        let s3_bucket = format!("supacloud-{project_ref}");
        let s3_access_key = format!("ak_{project_ref}");
        let owner_role = entry.db_user.clone();
        let auth_role = format!("authenticator_{project_ref}");
        let db_name = entry.db_name.clone();
        let escaped_pw = db_password.replace('\'', "''");
        let role_bootstrap_sql = format!(
            "DO $$ BEGIN
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN NOINHERIT; END IF;
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN NOINHERIT; END IF;
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; END IF;
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{owner_role}') THEN
                 CREATE ROLE \"{owner_role}\" LOGIN PASSWORD '{escaped_pw}';
               ELSE
                 ALTER ROLE \"{owner_role}\" WITH LOGIN PASSWORD '{escaped_pw}';
               END IF;
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{auth_role}') THEN
                 CREATE ROLE \"{auth_role}\" NOINHERIT LOGIN PASSWORD '{escaped_pw}';
               ELSE
                 ALTER ROLE \"{auth_role}\" WITH NOINHERIT LOGIN PASSWORD '{escaped_pw}';
               END IF;
             END $$;
             GRANT anon, authenticated, service_role, \"{owner_role}\" TO \"{auth_role}\";"
        );
        if let Err(e) = client.batch_execute(&role_bootstrap_sql).await {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "PROJECT_TENANT_ROLE_BOOTSTRAP_FAILED",
                format!("Failed to provision tenant roles: {e}"),
            );
        }
        let db_exists = client
            .query_opt("SELECT 1 FROM pg_database WHERE datname = $1", &[&db_name])
            .await
            .ok()
            .flatten()
            .is_some();
        if !db_exists {
            if let Err(e) = client
                .execute(
                    &format!("CREATE DATABASE \"{db_name}\" OWNER \"{owner_role}\""),
                    &[],
                )
                .await
            {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "PROJECT_TENANT_DATABASE_CREATE_FAILED",
                    format!("Failed to create tenant database: {e}"),
                );
            }
        }
        let isolation_sql = format!(
            "REVOKE ALL ON DATABASE \"{db_name}\" FROM PUBLIC;
             GRANT CONNECT ON DATABASE \"{db_name}\" TO \"{owner_role}\", \"{auth_role}\";"
        );
        if let Err(e) = client.batch_execute(&isolation_sql).await {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "PROJECT_TENANT_ISOLATION_FAILED",
                format!("Failed to enforce tenant database CONNECT isolation: {e}"),
            );
        }
        let project_uuid = Uuid::parse_str(&entry.id).unwrap_or_else(|_| Uuid::new_v4());
        if let Err(e) = client
            .execute(
                "INSERT INTO public.projects (
                    id, ref, name, db_name, db_user,
                    db_password, db_password_encrypted,
                    jwt_secret, jwt_secret_encrypted,
                    anon_key, anon_key_encrypted, anon_key_hash,
                    service_role_key, service_role_key_encrypted, service_role_key_hash,
                    publishable_key, secret_key_hash, secret_key_encrypted,
                    s3_bucket, s3_access_key, s3_secret_key, s3_secret_key_encrypted,
                    region, status, config
                 ) VALUES (
                    $1, $2, $3, $4, $5,
                    NULL, $6,
                    NULL, $7,
                    NULL, $8, $9,
                    NULL, $10, $11,
                    $12, $13, $14,
                    $15, $16, NULL, $17,
                    $18, $19, $20
                 )",
                &[
                    &project_uuid,
                    &entry.project_ref,
                    &entry.name,
                    &entry.db_name,
                    &entry.db_user,
                    &db_pw_enc,
                    &jwt_enc,
                    &anon_enc,
                    &anon_hash,
                    &srv_enc,
                    &srv_hash,
                    &pub_key,
                    &entry.secret_key_hash,
                    &sec_enc,
                    &s3_bucket,
                    &s3_access_key,
                    &s3_enc,
                    &entry.region,
                    &entry.status,
                    &initial_config,
                ],
            )
            .await
        {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "PROJECT_CATALOG_INSERT_FAILED",
                format!("Failed to persist project catalog record: {e}"),
            );
        }
    }
    {
        let mut guard = state.mem.lock();
        if guard.projects.contains_key(&project_ref) {
            return json_error(StatusCode::CONFLICT, "409", "Project ref already exists");
        }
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
                config: initial_config,
                ..ProjectRuntimeMaterialRecord::default()
            },
        );
    }
    let ferriskey_receipt =
        crate::ferriskey_routes::auto_reconcile_project_ferriskey_realm(&state, &project_ref).await;

    let mut created_payload = serde_json::json!({
        "id": entry.id,
        "ref": entry.project_ref,
        "name": entry.name,
        "status": entry.status,
        "region": entry.region,
        "auth_engine": "ferriskey",
        "publishable_key": pub_key,
        "secret_key": sec_key,
        "created_at": now,
    });
    if let Some(receipt) = ferriskey_receipt {
        created_payload["ferriskey_realm"] = receipt;
    }
    if let Some(alias) = imported_legacy_jwt_ref {
        created_payload["legacy_jwt_ref"] = serde_json::Value::String(alias);
    }

    (StatusCode::CREATED, Json(created_payload)).into_response()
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
    let mut updated = false;
    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(rows) = client
                .execute(
                    "UPDATE public.projects SET status = 'paused', updated_at = NOW() WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref],
                )
                .await
            {
                updated = rows > 0;
            }
        }
    }
    {
        let mut guard = state.mem.lock();
        if let Some(entry) = guard.projects.get_mut(&project_ref) {
            entry.status = "paused".to_owned();
            entry.updated_at_iso = Some(now_utc_iso());
            updated = true;
        }
    }
    if !updated {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    }
    let _ =
        crate::ferriskey_routes::set_project_ferriskey_realm_enabled(&state, &project_ref, false)
            .await;
    Json(serde_json::json!({
        "ref": project_ref,
        "status": "paused",
        "ferriskey_realm_enabled": false,
    }))
    .into_response()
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
    let mut updated = false;
    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(rows) = client
                .execute(
                    "UPDATE public.projects SET status = 'active', updated_at = NOW() WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref],
                )
                .await
            {
                updated = rows > 0;
            }
        }
    }
    {
        let mut guard = state.mem.lock();
        if let Some(entry) = guard.projects.get_mut(&project_ref) {
            entry.status = "active".to_owned();
            entry.updated_at_iso = Some(now_utc_iso());
            updated = true;
        }
    }
    if !updated {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    }
    let _ =
        crate::ferriskey_routes::set_project_ferriskey_realm_enabled(&state, &project_ref, true)
            .await;
    Json(serde_json::json!({
        "ref": project_ref,
        "status": "active",
        "ferriskey_realm_enabled": true,
    }))
    .into_response()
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
    let now_ms = current_epoch_ms_u64();
    if let Some(ref pool) = state.meta_pool {
        let Ok(client) = pool.inner().get().await else {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DATABASE_UNAVAILABLE",
                "Control-plane database unavailable",
            );
        };
        match client
            .query_opt(
                "SELECT COALESCE(publishable_key, '') AS publishable_key,
                        COALESCE(config, '{}'::jsonb) AS config
                 FROM public.projects
                 WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref],
            )
            .await
        {
            Ok(Some(row)) => {
                let pub_key: String = row.get("publishable_key");
                let cfg: serde_json::Value = row.get("config");
                let grace_exp = extract_active_grace_expiry(&cfg, now_ms);
                return Json(build_api_keys_list_payload(&pub_key, grace_exp)).into_response();
            }
            Ok(None) => return json_error(StatusCode::NOT_FOUND, "404", "Project not found"),
            Err(e) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("Failed to load project API keys: {e}"),
                );
            }
        }
    }
    let guard = state.mem.lock();
    let Some((pub_key, _)) = guard.project_api_keys.get(&project_ref) else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };
    let grace_exp = guard
        .project_runtime_materials
        .get(&project_ref)
        .and_then(|mat| extract_active_grace_expiry(&mat.config, now_ms));
    Json(build_api_keys_list_payload(pub_key, grace_exp)).into_response()
}

pub async fn rotate_project_api_keys(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let grace_secs = if body.iter().all(u8::is_ascii_whitespace) {
        DEFAULT_PUBLISHABLE_KEY_GRACE_PERIOD_SECS
    } else {
        match serde_json::from_slice::<RotateProjectApiKeysRequest>(&body) {
            Ok(req) => req
                .grace_period_seconds
                .unwrap_or(DEFAULT_PUBLISHABLE_KEY_GRACE_PERIOD_SECS)
                .min(MAX_PUBLISHABLE_KEY_GRACE_PERIOD_SECS),
            Err(e) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "400",
                    format!("Invalid key rotation payload: {e}"),
                )
            }
        }
    };

    let next_pub = match generate_publishable_api_key() {
        Ok(k) => k,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
    };
    let next_sec = match generate_secret_api_key() {
        Ok(k) => k,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
    };
    let next_hash = hash_secret_api_key(&next_sec);
    let now_ms = current_epoch_ms_u64();

    if let Some(ref pool) = state.meta_pool {
        let Ok(sec_enc) = encrypt_secret_if_needed(&next_sec, &state.secrets_encryption_key) else {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "PROJECT_SECRET_ENCRYPTION_FAILED",
                "Failed to encrypt rotated secret key",
            );
        };
        let Ok(client) = pool.inner().get().await else {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DATABASE_UNAVAILABLE",
                "Control-plane database unavailable",
            );
        };
        let prev_pub = match client
            .query_opt(
                "SELECT COALESCE(publishable_key, '') AS publishable_key
                 FROM public.projects
                 WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref],
            )
            .await
        {
            Ok(Some(row)) => row.get::<_, String>("publishable_key"),
            Ok(None) => return json_error(StatusCode::NOT_FOUND, "404", "Project not found"),
            Err(e) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("Failed to inspect existing project API keys: {e}"),
                );
            }
        };
        let grace_entry = if grace_secs > 0
            && prev_pub.trim().starts_with("sb_publishable_")
            && prev_pub.trim() != next_pub
        {
            Some((
                supacloud_meta_db::crypto::sha256_hex(prev_pub.trim()),
                now_ms.saturating_add(grace_secs.saturating_mul(1_000)),
            ))
        } else {
            None
        };
        let update_res = if let Some((ref prev_sha, exp_ms)) = grace_entry {
            let patch = serde_json::json!({
                "previous_publishable_key_sha256": prev_sha,
                "previous_publishable_key_expires_at_ms": exp_ms,
            });
            client
                .execute(
                    "UPDATE public.projects
                     SET publishable_key = $2,
                         secret_key_hash = $3,
                         secret_key_encrypted = $4,
                         config = COALESCE(config, '{}'::jsonb) || $5::jsonb,
                         updated_at = NOW()
                     WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref, &next_pub, &next_hash, &sec_enc, &patch],
                )
                .await
        } else {
            client
                .execute(
                    "UPDATE public.projects
                     SET publishable_key = $2,
                         secret_key_hash = $3,
                         secret_key_encrypted = $4,
                         config = COALESCE(config, '{}'::jsonb)
                                  - 'previous_publishable_key_sha256'
                                  - 'previous_publishable_key_expires_at_ms',
                         updated_at = NOW()
                     WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref, &next_pub, &next_hash, &sec_enc],
                )
                .await
        };
        match update_res {
            Ok(0) => return json_error(StatusCode::NOT_FOUND, "404", "Project not found"),
            Ok(_) => {
                let _ = sync_rotated_api_keys_to_tenant_env(
                    &state.tenants_dir,
                    &project_ref,
                    &next_pub,
                    &next_sec,
                    grace_entry.as_ref(),
                );
                let _ = client.batch_execute("NOTIFY supacloud_gateway_sync;").await;
            }
            Err(e) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("Failed to persist rotated project API keys: {e}"),
                );
            }
        }
        {
            let mut guard = state.mem.lock();
            if let Some(project) = guard.projects.get_mut(&project_ref) {
                project.secret_key_hash = Some(next_hash);
                project.updated_at_iso = Some(now_utc_iso());
            }
            guard
                .project_api_keys
                .insert(project_ref.clone(), (next_pub.clone(), next_sec.clone()));
            let mat = guard
                .project_runtime_materials
                .entry(project_ref.clone())
                .or_default();
            mat.publishable_key = next_pub.clone();
            mat.secret_key = next_sec.clone();
            apply_grace_metadata_to_config(&mut mat.config, grace_entry.as_ref());
        }
        crate::api_key_legacy_policy::notify_dataplane_legacy_key_policy_change(
            &state,
            &project_ref,
        )
        .await;
        let mut payload = serde_json::json!({
            "ref": project_ref,
            "publishable_key": next_pub,
            "secret_key": next_sec,
        });
        if let Some((_, exp_ms)) = grace_entry {
            payload["previous_publishable_key_expires_at_ms"] = serde_json::json!(exp_ms);
        }
        return Json(payload).into_response();
    }

    let grace_entry = {
        let mut guard = state.mem.lock();
        let Some(project) = guard.projects.get_mut(&project_ref) else {
            return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
        };
        project.secret_key_hash = Some(next_hash);
        project.updated_at_iso = Some(now_utc_iso());
        let prev_pub = guard
            .project_api_keys
            .get(&project_ref)
            .map(|(pk, _)| pk.clone())
            .or_else(|| {
                guard
                    .project_runtime_materials
                    .get(&project_ref)
                    .map(|m| m.publishable_key.clone())
            })
            .unwrap_or_default();
        let grace_entry = if grace_secs > 0
            && prev_pub.trim().starts_with("sb_publishable_")
            && prev_pub.trim() != next_pub
        {
            Some((
                supacloud_meta_db::crypto::sha256_hex(prev_pub.trim()),
                now_ms.saturating_add(grace_secs.saturating_mul(1_000)),
            ))
        } else {
            None
        };
        guard
            .project_api_keys
            .insert(project_ref.clone(), (next_pub.clone(), next_sec.clone()));
        let mat = guard
            .project_runtime_materials
            .entry(project_ref.clone())
            .or_default();
        mat.publishable_key = next_pub.clone();
        mat.secret_key = next_sec.clone();
        apply_grace_metadata_to_config(&mut mat.config, grace_entry.as_ref());
        grace_entry
    };
    let _ = sync_rotated_api_keys_to_tenant_env(
        &state.tenants_dir,
        &project_ref,
        &next_pub,
        &next_sec,
        grace_entry.as_ref(),
    );
    crate::api_key_legacy_policy::notify_dataplane_legacy_key_policy_change(&state, &project_ref)
        .await;
    let mut payload = serde_json::json!({
        "ref": project_ref,
        "publishable_key": next_pub,
        "secret_key": next_sec,
    });
    if let Some((_, exp_ms)) = grace_entry {
        payload["previous_publishable_key_expires_at_ms"] = serde_json::json!(exp_ms);
    }
    Json(payload).into_response()
}

#[derive(Debug, Clone, Serialize)]
struct MaskedSecretItem {
    name: String,
    value: String,
    updated_at: String,
}

impl MaskedSecretItem {
    fn new(name: String, updated_at: String) -> Self {
        Self {
            name,
            value: "********".to_owned(),
            updated_at,
        }
    }
}

async fn load_project_secret_rows(
    state: &ControlBffState,
    project_ref: &str,
) -> Result<Vec<MaskedSecretItem>, Response> {
    if let Some(ref pool) = state.meta_pool {
        let client = pool.inner().get().await.map_err(|e| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "503",
                format!("control-plane database unavailable: {e}"),
            )
        })?;
        let rows = client
            .query(
                "SELECT name, to_char(updated_at AT TIME ZONE 'UTC',
                     'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at
                 FROM public.project_secrets
                 WHERE project_ref = $1
                 ORDER BY name ASC",
                &[&project_ref],
            )
            .await
            .map_err(|e| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("failed to list project secrets: {e}"),
                )
            })?;
        return Ok(rows
            .iter()
            .map(|r| {
                MaskedSecretItem::new(
                    r.get("name"),
                    r.get::<_, Option<String>>("updated_at").unwrap_or_default(),
                )
            })
            .collect());
    }
    let guard = state.mem.lock();
    Ok(guard
        .project_secrets
        .get(project_ref)
        .map(|m| {
            m.iter()
                .map(|(name, (_, updated_at))| {
                    MaskedSecretItem::new(name.clone(), updated_at.clone())
                })
                .collect()
        })
        .unwrap_or_default())
}

#[path = "orgs_and_projects_secrets.rs"]
mod orgs_and_projects_secrets;
pub(crate) use orgs_and_projects_secrets::load_project_backup_entries;
pub use orgs_and_projects_secrets::*;
