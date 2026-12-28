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
    let jwt_secret = format!(
        "jwt_{}_{}{}",
        project_ref,
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let db_password = format!("pw_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let s3_secret = format!("s3_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let anon_key =
        crate::auth_gateway_broker::mint_hs256_project_role_jwt(&project_ref, "anon", &jwt_secret);
    let service_role_key = crate::auth_gateway_broker::mint_hs256_project_role_jwt(
        &project_ref,
        "service_role",
        &jwt_secret,
    );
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
                    region, status
                 ) VALUES (
                    $1, $2, $3, $4, $5,
                    NULL, $6,
                    NULL, $7,
                    NULL, $8, $9,
                    NULL, $10, $11,
                    $12, $13, $14,
                    $15, $16, NULL, $17,
                    $18, $19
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

pub const DEFAULT_PUBLISHABLE_KEY_GRACE_PERIOD_SECS: u64 = 3_600;
pub const MAX_PUBLISHABLE_KEY_GRACE_PERIOD_SECS: u64 = 7 * 86_400;

#[derive(Debug, Default, Deserialize)]
pub struct RotateProjectApiKeysRequest {
    pub grace_period_seconds: Option<u64>,
}

fn current_epoch_ms_u64() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn extract_active_grace_expiry(config: &serde_json::Value, now_ms: u64) -> Option<u64> {
    let obj = config.as_object()?;
    let _sha = obj
        .get("previous_publishable_key_sha256")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()))?;
    let exp = obj
        .get("previous_publishable_key_expires_at_ms")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
        })?;
    (now_ms < exp).then_some(exp)
}

fn build_api_keys_list_payload(
    pub_key: &str,
    active_grace_expires_at_ms: Option<u64>,
) -> serde_json::Value {
    let mut pub_obj = serde_json::json!({
        "name": "publishable",
        "api_key": pub_key,
        "type": "publishable",
    });
    if let Some(exp_ms) = active_grace_expires_at_ms {
        pub_obj["previous_key_grace_expires_at_ms"] = serde_json::json!(exp_ms);
    }
    serde_json::json!([
        pub_obj,
        { "name": "secret", "api_key": "sb_secret_********", "type": "secret" }
    ])
}

fn sync_rotated_api_keys_to_tenant_env(
    tenants_dir: &std::path::Path,
    project_ref: &str,
    next_pub: &str,
    next_sec: &str,
    grace: Option<&(String, u64)>,
) -> Result<(), String> {
    if !is_valid_project_ref(project_ref) || project_ref.len() > 20 {
        return Ok(());
    }
    let filename = format!("{project_ref}.env");
    let env_path = tenants_dir.join(&filename);
    if !env_path.is_file() {
        return Ok(());
    }
    let existing = std::fs::read_to_string(&env_path)
        .map_err(|e| format!("failed to read tenant env '{}': {e}", env_path.display()))?;

    let mut wrote_pub = false;
    let mut wrote_sec = false;
    let mut updated_lines = Vec::new();
    for line in existing.lines() {
        let trimmed = line.trim_start();
        if !trimmed.starts_with('#') {
            if let Some((k, _)) = trimmed.split_once('=') {
                match k.trim() {
                    "SUPABASE_PUBLISHABLE_KEY" => {
                        if !wrote_pub {
                            updated_lines.push(format!("SUPABASE_PUBLISHABLE_KEY={next_pub}"));
                            wrote_pub = true;
                        }
                        continue;
                    }
                    "SUPABASE_SECRET_KEY" => {
                        if !wrote_sec {
                            updated_lines.push(format!("SUPABASE_SECRET_KEY={next_sec}"));
                            wrote_sec = true;
                        }
                        continue;
                    }
                    "SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256"
                    | "SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_EXPIRES_AT_MS" => {
                        continue;
                    }
                    _ => {}
                }
            }
        }
        updated_lines.push(line.to_owned());
    }
    if !wrote_pub {
        updated_lines.push(format!("SUPABASE_PUBLISHABLE_KEY={next_pub}"));
    }
    if !wrote_sec {
        updated_lines.push(format!("SUPABASE_SECRET_KEY={next_sec}"));
    }
    if let Some((prev_sha, exp_ms)) = grace {
        updated_lines.push(format!(
            "SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256={prev_sha}"
        ));
        updated_lines.push(format!(
            "SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_EXPIRES_AT_MS={exp_ms}"
        ));
    }
    let mut content = updated_lines.join("\n");
    content.push('\n');
    supacloud_fs_authority::atomic_write_durable(tenants_dir, &filename, content.as_bytes(), 0o600)
        .map(|_| ())
        .map_err(|e| format!("failed to atomically update tenant env: {e}"))
}

fn apply_grace_metadata_to_config(config: &mut serde_json::Value, grace: Option<&(String, u64)>) {
    if !config.is_object() {
        *config = serde_json::json!({});
    }
    if let Some(obj) = config.as_object_mut() {
        match grace {
            Some((prev_sha, exp_ms)) => {
                obj.insert(
                    "previous_publishable_key_sha256".to_owned(),
                    serde_json::Value::String(prev_sha.clone()),
                );
                obj.insert(
                    "previous_publishable_key_expires_at_ms".to_owned(),
                    serde_json::json!(exp_ms),
                );
            }
            None => {
                obj.remove("previous_publishable_key_sha256");
                obj.remove("previous_publishable_key_expires_at_ms");
            }
        }
    }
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
    match load_project_secret_rows(&state, &project_ref).await {
        Ok(list) => Json(list).into_response(),
        Err(resp) => resp,
    }
}

async fn upsert_project_secret_items(
    state: &ControlBffState,
    project_ref: &str,
    items: Vec<UpsertSecretItem>,
) -> Result<usize, Response> {
    let now = now_utc_iso();
    let mut encrypted_pairs = Vec::with_capacity(items.len());
    for item in items {
        let name = item.name.trim().to_owned();
        if name.is_empty() || name.len() > 256 {
            return Err(json_error(
                StatusCode::BAD_REQUEST,
                "400",
                "Secret name cannot be empty or exceed 256 characters",
            ));
        }
        let enc = encrypt_secret_if_needed(&item.value, &state.secrets_encryption_key)
            .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()))?;
        encrypted_pairs.push((name, enc));
    }
    if let Some(ref pool) = state.meta_pool {
        let client = pool.inner().get().await.map_err(|e| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "503",
                format!("control-plane database unavailable: {e}"),
            )
        })?;
        for (name, enc) in &encrypted_pairs {
            client
                .execute(
                    "INSERT INTO public.project_secrets (project_ref, name, value, updated_at)
                     VALUES ($1, $2, $3, NOW())
                     ON CONFLICT (project_ref, name)
                     DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
                    &[&project_ref, name, enc],
                )
                .await
                .map_err(|e| {
                    json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "500",
                        format!("failed to persist project secret '{name}': {e}"),
                    )
                })?;
        }
    }
    let mut guard = state.mem.lock();
    let map = guard
        .project_secrets
        .entry(project_ref.to_owned())
        .or_default();
    for (name, enc) in &encrypted_pairs {
        map.insert(name.clone(), (enc.clone(), now.clone()));
    }
    Ok(encrypted_pairs.len())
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
    match upsert_project_secret_items(&state, &project_ref, items).await {
        Ok(saved) => Json(serde_json::json!({ "saved": saved })).into_response(),
        Err(resp) => resp,
    }
}

async fn delete_project_secret_names(
    state: &ControlBffState,
    project_ref: &str,
    names: &[String],
) -> Result<(), Response> {
    if let Some(ref pool) = state.meta_pool {
        let client = pool.inner().get().await.map_err(|e| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "503",
                format!("control-plane database unavailable: {e}"),
            )
        })?;
        for name in names {
            client
                .execute(
                    "DELETE FROM public.project_secrets WHERE project_ref = $1 AND name = $2",
                    &[&project_ref, name],
                )
                .await
                .map_err(|e| {
                    json_error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "500",
                        format!("failed to delete project secret '{name}': {e}"),
                    )
                })?;
        }
    }
    let mut guard = state.mem.lock();
    if let Some(map) = guard.project_secrets.get_mut(project_ref) {
        for name in names {
            map.remove(name);
        }
    }
    Ok(())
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
    if let Err(resp) =
        delete_project_secret_names(&state, &project_ref, std::slice::from_ref(&secret_name)).await
    {
        return resp;
    }
    Json(serde_json::json!({ "deleted": true, "name": secret_name })).into_response()
}

fn function_secret_prefix(slug: Option<&str>) -> Result<String, Response> {
    match slug {
        None => Ok("EDGEFN_".to_owned()),
        Some(slug) => {
            let trimmed = slug.trim();
            if trimmed.is_empty()
                || trimmed.len() > 64
                || !trimmed
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return Err(json_error(
                    StatusCode::BAD_REQUEST,
                    "400",
                    "Invalid function slug",
                ));
            }
            Ok(format!("EDGEFN_{}_", trimmed.to_ascii_uppercase()))
        }
    }
}

async fn list_masked_function_secrets(
    state: &ControlBffState,
    project_ref: &str,
    prefix: &str,
) -> Result<Vec<MaskedSecretItem>, Response> {
    let all = load_project_secret_rows(state, project_ref).await?;
    Ok(all
        .into_iter()
        .filter(|secret| secret.name.starts_with(prefix))
        .collect())
}

async fn upsert_function_secret_items(
    state: &ControlBffState,
    project_ref: &str,
    prefix: &str,
    items: Vec<UpsertSecretItem>,
) -> Result<usize, Response> {
    let prefixed = items
        .into_iter()
        .map(|item| UpsertSecretItem {
            name: format!("{prefix}{}", item.name.trim()),
            value: item.value,
        })
        .collect();
    upsert_project_secret_items(state, project_ref, prefixed).await
}

async fn delete_function_secret_names(
    state: &ControlBffState,
    project_ref: &str,
    prefix: &str,
    names: Vec<String>,
) -> Result<(), Response> {
    let prefixed: Vec<String> = names
        .into_iter()
        .map(|name| format!("{prefix}{}", name.trim()))
        .collect();
    delete_project_secret_names(state, project_ref, &prefixed).await
}

pub async fn list_project_function_secrets(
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
    match list_masked_function_secrets(&state, &project_ref, "EDGEFN_").await {
        Ok(list) => Json(list).into_response(),
        Err(resp) => resp,
    }
}

pub async fn upsert_project_function_secrets(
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
    match upsert_function_secret_items(&state, &project_ref, "EDGEFN_", items).await {
        Ok(saved) => Json(serde_json::json!({ "saved": saved })).into_response(),
        Err(resp) => resp,
    }
}

pub async fn delete_project_function_secrets(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(names): Json<Vec<String>>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    match delete_function_secret_names(&state, &project_ref, "EDGEFN_", names).await {
        Ok(()) => Json(serde_json::json!({})).into_response(),
        Err(resp) => resp,
    }
}

pub async fn list_function_secrets(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let prefix = match function_secret_prefix(Some(&slug)) {
        Ok(prefix) => prefix,
        Err(resp) => return resp,
    };
    match list_masked_function_secrets(&state, &project_ref, &prefix).await {
        Ok(list) => Json(list).into_response(),
        Err(resp) => resp,
    }
}

pub async fn upsert_function_secrets(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(items): Json<Vec<UpsertSecretItem>>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let prefix = match function_secret_prefix(Some(&slug)) {
        Ok(prefix) => prefix,
        Err(resp) => return resp,
    };
    match upsert_function_secret_items(&state, &project_ref, &prefix, items).await {
        Ok(saved) => Json(serde_json::json!({ "saved": saved })).into_response(),
        Err(resp) => resp,
    }
}

pub async fn delete_function_secrets(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(names): Json<Vec<String>>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let prefix = match function_secret_prefix(Some(&slug)) {
        Ok(prefix) => prefix,
        Err(resp) => return resp,
    };
    match delete_function_secret_names(&state, &project_ref, &prefix, names).await {
        Ok(()) => Json(serde_json::json!({})).into_response(),
        Err(resp) => resp,
    }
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
    let ctx = EnvelopeContext {
        project_ref: Some(project_ref.clone()),
        scope: Some(body.scope.clone()),
        name: Some(body.name.clone()),
        purpose: None,
    };
    let enc = match encrypt_secret_with_context_if_needed(
        &body.value,
        &state.secrets_encryption_key,
        Some(&ctx),
    ) {
        Ok(v) => v,
        Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()),
    };
    if let Some(ref pool) = state.meta_pool {
        let Ok(client) = pool.inner().get().await else {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CONTROL_PLANE_DATABASE_UNAVAILABLE",
                "Control-plane database unavailable",
            );
        };
        if !matches!(
            client
                .execute(
                    "INSERT INTO public.project_control_secrets (project_ref, scope, name, value_encrypted, updated_at)
                     VALUES ($1, $2, $3, $4, NOW())
                     ON CONFLICT (project_ref, scope, name)
                     DO UPDATE SET value_encrypted = EXCLUDED.value_encrypted, updated_at = NOW()",
                    &[&project_ref, &body.scope, &body.name, &enc],
                )
                .await,
            Ok(1)
        ) {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "CONTROL_SECRET_WRITE_FAILED",
                "Failed to persist control secret",
            );
        }
    }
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

fn load_project_backup_entries_from_root(
    root: &std::path::Path,
    project_ref: &str,
) -> Vec<serde_json::Value> {
    if !is_valid_project_ref(project_ref) || project_ref.len() > 20 {
        return Vec::new();
    }
    let dir = root.join(project_ref);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut names: Vec<std::path::PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("json"))
        .collect();
    names.sort();
    names.reverse();
    let mut items = Vec::new();
    for path in names.into_iter().take(100) {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                items.push(val);
            }
        }
    }
    items
}

pub(crate) fn load_project_backup_entries(project_ref: &str) -> Vec<serde_json::Value> {
    let root = std::env::var("SUPACLOUD_PROJECT_BACKUPS_DIR")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s.starts_with('/') && !s.split('/').any(|seg| seg == ".."))
        .unwrap_or_else(|| "/var/lib/supacloud/backups/projects".to_owned());
    load_project_backup_entries_from_root(std::path::Path::new(&root), project_ref)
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
    let backups = load_project_backup_entries(&project_ref);
    Json(serde_json::json!({
        "region": "local",
        "pitr_enabled": false,
        "backups": backups
    }))
    .into_response()
}

pub async fn list_project_database_backups(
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
    Json(load_project_backup_entries(&project_ref)).into_response()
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn control_secret_write_does_not_fall_back_to_memory_on_database_failure() {
        use supacloud_meta_db::{
            ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
            MemoryAuditSink, MetaDbPool, StudioSessionManager,
        };

        let pool = MetaDbPool::connect_lazy("postgresql://localhost/test", 1).unwrap();
        pool.inner().close();
        let auth = ControlPlaneAuthResolver::new(
            Some("master-secret-token".to_owned()),
            StudioSessionManager::new(Arc::new(InMemoryStudioSessionStore::new()), "admin", "test"),
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let state = Arc::new(ControlBffState::new(
            auth,
            Some(pool),
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef",
            "edge-runtime",
            "",
            "",
        ));
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer master-secret-token".parse().unwrap(),
        );
        let response = upsert_control_secret(
            State(Arc::clone(&state)),
            Path("projapp".to_owned()),
            Method::POST,
            "/v1/projects/projapp/control-secrets".parse().unwrap(),
            headers,
            Json(UpsertControlSecretRequest {
                scope: "webhook".to_owned(),
                name: "signing_key".to_owned(),
                value: "test-value".to_owned(),
            }),
        )
        .await;

        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(state.mem.lock().control_secrets.is_empty());
    }

    #[test]
    fn function_secret_prefix_matches_legacy_route_contract() {
        assert_eq!(function_secret_prefix(None).unwrap(), "EDGEFN_");
        assert_eq!(
            function_secret_prefix(Some("supauth")).unwrap(),
            "EDGEFN_SUPAUTH_"
        );
        assert!(function_secret_prefix(Some("../escape")).is_err());
        let masked = MaskedSecretItem::new(
            "EDGEFN_SUPAUTH_SUPAOAUTH_BFF_SIGNING_SECRET".to_owned(),
            "2026-01-01T00:00:00.000Z".to_owned(),
        );
        let encoded = serde_json::to_value(&masked).unwrap();
        assert_eq!(
            encoded["name"],
            "EDGEFN_SUPAUTH_SUPAOAUTH_BFF_SIGNING_SECRET"
        );
        assert_eq!(encoded["value"], "********");
        assert_eq!(encoded["updated_at"], "2026-01-01T00:00:00.000Z");
    }

    #[test]
    fn load_project_backup_entries_returns_sorted_json_inventory_and_blocks_invalid_refs() {
        let tmp = tempfile::tempdir().unwrap();
        let proj_dir = tmp.path().join("projapp");
        std::fs::create_dir_all(&proj_dir).unwrap();
        std::fs::write(
            proj_dir.join("20261226_01.json"),
            r#"{"id":"b1","status":"COMPLETED"}"#,
        )
        .unwrap();
        std::fs::write(
            proj_dir.join("20261226_02.json"),
            r#"{"id":"b2","status":"COMPLETED"}"#,
        )
        .unwrap();
        std::fs::write(proj_dir.join("ignored.txt"), "skip").unwrap();

        let entries = load_project_backup_entries_from_root(tmp.path(), "projapp");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["id"], "b2");
        assert_eq!(entries[1]["id"], "b1");
        assert!(load_project_backup_entries_from_root(tmp.path(), "../escape").is_empty());
    }

    #[tokio::test]
    async fn rotate_project_api_keys_syncs_tenant_env_grace_hash_and_triggers_data_gateway_reload()
    {
        use axum::routing::post;
        use axum::Router;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use supacloud_meta_db::{
            ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
            MemoryAuditSink, StudioSessionManager,
        };

        let reload_hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = Arc::clone(&reload_hits);
        let dgw_mock = Router::new().route(
            "/internal/snapshot/reload",
            post(move |headers: HeaderMap| {
                let hits = Arc::clone(&hits_clone);
                async move {
                    let auth = headers
                        .get("x-supacloud-internal-auth")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    assert_eq!(auth, "Bearer master-rotate-token");
                    hits.fetch_add(1, Ordering::SeqCst);
                    StatusCode::OK
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dgw_addr = listener.local_addr().unwrap();
        let mock_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, dgw_mock).await;
        });

        let tmp = tempfile::tempdir().unwrap();
        let project_ref = "rotatetest1234567890";
        std::fs::write(
            tmp.path().join(format!("{project_ref}.env")),
            "SUPABASE_PUBLISHABLE_KEY=sb_publishable_initial_001\nSUPABASE_SECRET_KEY=sb_secret_initial_001\n",
        )
        .unwrap();

        let auth = ControlPlaneAuthResolver::new(
            Some("master-rotate-token".to_owned()),
            StudioSessionManager::new(Arc::new(InMemoryStudioSessionStore::new()), "admin", "test"),
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let mut state_inner = ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef",
            "edge-runtime",
            &format!("http://{dgw_addr}"),
            "",
        );
        state_inner.tenants_dir = tmp.path().to_path_buf();
        state_inner.master_token = Some("master-rotate-token".to_owned());
        let state = Arc::new(state_inner);

        let mut auth_headers = HeaderMap::new();
        auth_headers.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer master-rotate-token".parse().unwrap(),
        );
        let create_resp = create_project(
            State(Arc::clone(&state)),
            Method::POST,
            "/v1/projects".parse().unwrap(),
            auth_headers.clone(),
            Json(CreateProjectRequest {
                name: "Rotate Demo".to_owned(),
                project_ref: Some(project_ref.to_owned()),
                region: Some("local".to_owned()),
            }),
        )
        .await;
        assert_eq!(create_resp.status(), StatusCode::CREATED);
        let created_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(create_resp.into_body(), 64 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let orig_pub = created_json["publishable_key"].as_str().unwrap().to_owned();
        let orig_pub_sha = supacloud_meta_db::crypto::sha256_hex(&orig_pub);

        // 1. Default rotation keeps previous publishable key hash in grace window & reloads data-gateway
        let rot_resp = rotate_project_api_keys(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::POST,
            format!("/v1/projects/{project_ref}/api-keys/rotate")
                .parse()
                .unwrap(),
            auth_headers.clone(),
            axum::body::Bytes::new(),
        )
        .await;
        assert_eq!(rot_resp.status(), StatusCode::OK);
        let rot_json: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(rot_resp.into_body(), 64 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let rotated_pub = rot_json["publishable_key"].as_str().unwrap();
        let rotated_sec = rot_json["secret_key"].as_str().unwrap();
        assert_ne!(rotated_pub, orig_pub);
        assert!(rot_json["previous_publishable_key_expires_at_ms"]
            .as_u64()
            .is_some());
        assert_eq!(reload_hits.load(Ordering::SeqCst), 1);

        let env_map =
            supacloud_fs_authority::tenant_env::read_tenant_env(tmp.path(), project_ref).unwrap();
        assert_eq!(
            env_map.get("SUPABASE_PUBLISHABLE_KEY").map(String::as_str),
            Some(rotated_pub)
        );
        assert_eq!(
            env_map.get("SUPABASE_SECRET_KEY").map(String::as_str),
            Some(rotated_sec)
        );
        assert_eq!(
            env_map
                .get("SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256")
                .map(String::as_str),
            Some(orig_pub_sha.as_str())
        );

        // 2. Explicit `grace_period_seconds: 0` immediately clears the previous grace hash
        let rot_zero = rotate_project_api_keys(
            State(Arc::clone(&state)),
            Path(project_ref.to_owned()),
            Method::POST,
            format!("/v1/projects/{project_ref}/api-keys/rotate")
                .parse()
                .unwrap(),
            auth_headers,
            axum::body::Bytes::from_static(br#"{"grace_period_seconds":0}"#),
        )
        .await;
        assert_eq!(rot_zero.status(), StatusCode::OK);
        let env_map_zero =
            supacloud_fs_authority::tenant_env::read_tenant_env(tmp.path(), project_ref).unwrap();
        assert!(!env_map_zero.contains_key("SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256"));
        assert_eq!(reload_hits.load(Ordering::SeqCst), 2);

        mock_handle.abort();
    }
}
