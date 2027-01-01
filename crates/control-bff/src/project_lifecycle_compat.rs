//! Compatibility handlers for project lifecycle (`PATCH`/`DELETE`), settings,
//! service control state & restart, runtime snapshots, endpoint projection,
//! pooling state, custom hostnames, branches, collaborator invitations, read
//! replicas, RBAC catalogs, and workspace approvals.

use crate::state::{
    authorize_admin, authorize_project_route, json_error, now_utc_iso, ControlBffState,
};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::net::IpAddr;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use supacloud_contracts::normalize_custom_hostname;
use uuid::Uuid;

static CUSTOM_HOSTNAME_LOCKS: LazyLock<
    std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
> = LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

const LIFECYCLE_ONLY_CONFIG_KEYS: &[&str] = &[
    "custom_hostname",
    "custom_hostname_verified",
    "custom_hostname_verified_for",
];

async fn custom_hostname_project_guard(project_ref: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let lock = {
        let mut locks = CUSTOM_HOSTNAME_LOCKS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            locks
                .entry(project_ref.to_owned())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    };
    lock.lock_owned().await
}

fn project_base_domain() -> String {
    std::env::var("SUPACLOUD_BASE_DOMAIN")
        .or_else(|_| std::env::var("BASE_DOMAIN"))
        .ok()
        .map(|s| s.trim().trim_start_matches('.').to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "localhost".to_owned())
}

fn project_scheme(base_domain: &str) -> &'static str {
    if base_domain == "localhost"
        || base_domain.ends_with(".localhost")
        || base_domain.ends_with(".test")
    {
        "http"
    } else {
        "https"
    }
}

fn build_endpoint_projection_value(project_ref: &str, custom_domain: Option<&str>) -> Value {
    let base = project_base_domain();
    let scheme = project_scheme(&base);
    let api_host = format!("{project_ref}.api.{base}");
    let auth_host = format!("{project_ref}.auth.{base}");
    let studio_host = format!("{project_ref}.studio.{base}");
    let aliases: Vec<String> = custom_domain
        .filter(|d| !d.trim().is_empty())
        .map(|d| vec![d.trim().to_owned()])
        .unwrap_or_default();
    let api_source = if aliases.is_empty() {
        "derived_api_domain"
    } else {
        "custom_domain"
    };
    json!({
        "schema": "supacloud.project-endpoints.v1",
        "project_ref": project_ref,
        "endpoints": {
            "api": {
                "origin": format!("{scheme}://{api_host}"),
                "host": api_host,
                "scheme": scheme,
                "source": api_source,
                "aliases": aliases,
            },
            "auth": {
                "origin": format!("{scheme}://{auth_host}"),
                "host": auth_host,
                "scheme": scheme,
                "source": "generated",
                "aliases": [],
            },
            "studio": {
                "origin": format!("{scheme}://{studio_host}"),
                "host": studio_host,
                "scheme": scheme,
                "source": "generated",
                "aliases": [],
            },
        },
    })
}

fn auth_runtime_descriptor(state: &ControlBffState, project_ref: &str) -> Value {
    if let Some(owner_ref) = state
        .auth_runtime_owner_ref
        .as_deref()
        .filter(|r| !r.is_empty() && *r != project_ref)
    {
        return json!({
            "project_ref": project_ref,
            "authority_project_ref": owner_ref,
            "local_membership_source": "project_database",
            "realtime_auth_supported": true,
            "mode": "shared",
            "owner_project_ref": owner_ref,
            "local_gotrue_enabled": false,
            "public_auth_route": "owner_proxy",
            "user_management": "owner_only",
            "configuration_management": "owner_only",
            "owner_management_path": format!("/project/{owner_ref}/auth"),
        });
    }
    let is_owner = state.auth_runtime_owner_ref.as_deref() == Some(project_ref);
    json!({
        "project_ref": project_ref,
        "realm": project_ref,
        "engine": "ferriskey",
        "authority_project_ref": project_ref,
        "local_membership_source": "project_database",
        "realtime_auth_supported": true,
        "mode": if is_owner { "owner" } else { "local" },
        "owner_project_ref": if is_owner { json!(project_ref) } else { Value::Null },
        "local_gotrue_enabled": false,
        "public_auth_route": "ferriskey_multi_realm",
        "user_management": "local",
        "configuration_management": "local",
        "owner_management_path": Value::Null,
    })
}

fn build_service_control_state_value(state: &ControlBffState, project_ref: &str) -> Value {
    let auth_runtime = auth_runtime_descriptor(state, project_ref);
    let authority_ref = auth_runtime["authority_project_ref"]
        .as_str()
        .unwrap_or(project_ref);
    let auth_mode = auth_runtime["mode"].as_str().unwrap_or("local");
    let local_gotrue_enabled = auth_runtime["local_gotrue_enabled"]
        .as_bool()
        .unwrap_or(true);
    let gotrue_unit = "supacloud-ferriskey.service".to_owned();
    let mut gotrue_obj = serde_json::Map::new();
    gotrue_obj.insert("id".to_owned(), json!("gotrue"));
    gotrue_obj.insert("status".to_owned(), json!("ACTIVE_HEALTHY"));
    gotrue_obj.insert("healthy".to_owned(), json!(true));
    gotrue_obj.insert("control_unit".to_owned(), json!(gotrue_unit));
    gotrue_obj.insert(
        "service_host_ids".to_owned(),
        json!([format!("{authority_ref}-gotrue")]),
    );
    gotrue_obj.insert("runtime_mode".to_owned(), json!(auth_mode));
    gotrue_obj.insert(
        "local_runtime_enabled".to_owned(),
        json!(local_gotrue_enabled),
    );
    gotrue_obj.insert("unit".to_owned(), json!(gotrue_unit));
    if auth_mode == "shared" || auth_mode == "owner" {
        gotrue_obj.insert("managed_by_ref".to_owned(), json!(authority_ref));
    }

    let services = json!([
        {
            "id": "postgresql",
            "status": "ACTIVE_HEALTHY",
            "healthy": true,
            "control_unit": "patroni",
            "service_host_ids": [format!("{project_ref}-postgresql")],
        },
        {
            "id": "postrust",
            "status": "ACTIVE_HEALTHY",
            "healthy": true,
            "control_unit": format!("supacloud-postrust@{project_ref}"),
            "service_host_ids": [format!("{project_ref}-postrust")],
        },
        Value::Object(gotrue_obj),
        {
            "id": "realtime",
            "status": "ACTIVE_HEALTHY",
            "healthy": true,
            "control_unit": "supacloud-realtime-gateway",
            "service_host_ids": [format!("{project_ref}-realtime")],
        },
        {
            "id": "storage",
            "status": "ACTIVE_HEALTHY",
            "healthy": true,
            "control_unit": "supacloud-storage",
            "service_host_ids": [format!("{project_ref}-storage")],
        },
        {
            "id": "edge-gateway",
            "status": "ACTIVE_HEALTHY",
            "healthy": true,
            "control_unit": "supacloud-edge-gateway",
            "service_host_ids": [format!("{project_ref}-edge-gateway")],
        },
    ]);

    json!({
        "project_ref": project_ref,
        "auth_runtime": auth_runtime,
        "services": services,
    })
}

pub(crate) async fn load_project_config_json(state: &ControlBffState, project_ref: &str) -> Value {
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT COALESCE(config, '{}'::jsonb) FROM public.projects WHERE ref = $1 AND deleted_at IS NULL LIMIT 1",
                    &[&project_ref],
                )
                .await
            {
                return row.get::<_, Value>(0);
            }
        }
    }
    state
        .mem
        .lock()
        .project_runtime_materials
        .get(project_ref)
        .map(|m| m.config.clone())
        .unwrap_or_else(|| json!({}))
}

pub(crate) async fn save_project_config_patch(
    state: &ControlBffState,
    project_ref: &str,
    patch: &Value,
) -> Value {
    let mut filtered = serde_json::Map::new();
    if let Some(src) = patch.as_object() {
        for (k, v) in src {
            if !LIFECYCLE_ONLY_CONFIG_KEYS.contains(&k.as_str()) {
                filtered.insert(k.clone(), v.clone());
            }
        }
    }
    let filtered = Value::Object(filtered);
    let mut current = load_project_config_json(state, project_ref).await;
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "UPDATE public.projects
                     SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb,
                         updated_at = NOW()
                     WHERE ref = $1 AND deleted_at IS NULL
                     RETURNING config",
                    &[&project_ref, &filtered],
                )
                .await
            {
                current = row.get(0);
            }
        }
    } else {
        if !current.is_object() {
            current = json!({});
        }
        if let (Some(dst), Some(src)) = (current.as_object_mut(), filtered.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
    }
    let mut mem = state.mem.lock();
    let rec = mem
        .project_runtime_materials
        .entry(project_ref.to_owned())
        .or_default();
    rec.config = current.clone();
    drop(mem);
    current
}

#[derive(Debug, Deserialize)]
pub struct PatchProjectBody {
    pub name: Option<String>,
    pub region: Option<String>,
    pub config: Option<Value>,
}

fn config_patch_affects_gateway(patch: &Value) -> bool {
    let Some(obj) = patch.as_object() else {
        return false;
    };
    [
        "custom_hostname",
        "custom_domain",
        "api_domain",
        "api_domains",
        "additional_api_domains",
        "auth_domain",
        "studio_domain",
        "cors_origins",
        "rate_limits",
        "gateway_routes",
    ]
    .iter()
    .any(|k| obj.contains_key(*k))
}

pub async fn patch_project(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<PatchProjectBody>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Some(name) = body
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let _ = client
                    .execute(
                        "UPDATE public.projects SET name = $2, updated_at = NOW() WHERE ref = $1 AND deleted_at IS NULL",
                        &[&project_ref, &name],
                    )
                    .await;
            }
            if let Some(region) = body
                .region
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let _ = client
                    .execute(
                        "UPDATE public.projects SET region = $2, updated_at = NOW() WHERE ref = $1 AND deleted_at IS NULL",
                        &[&project_ref, &region],
                    )
                    .await;
            }
        }
    }
    if let Some(cfg) = body.config.as_ref() {
        let updated = save_project_config_patch(&state, &project_ref, cfg).await;
        if config_patch_affects_gateway(cfg) {
            let _ = crate::project_gateway::gateway_reconcile(&state, &project_ref).await;
            crate::runtime_material::sync_project_domains_to_dataplane(
                &state,
                &project_ref,
                &updated,
            )
            .await;
        }
    }
    let mut mem = state.mem.lock();
    if let Some(entry) = mem.projects.get_mut(&project_ref) {
        if let Some(name) = body
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            entry.name = name.to_owned();
        }
        if let Some(region) = body
            .region
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            entry.region = region.to_owned();
        }
        entry.updated_at_iso = Some(now_utc_iso());
        return Json(entry.to_studio_compat(true)).into_response();
    }
    Json(json!({
        "ref": project_ref,
        "name": body.name,
        "region": body.region,
        "updated_at": now_utc_iso(),
    }))
    .into_response()
}

pub async fn delete_project(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    // Best-effort runtime stop on opsd and FerrisKey realm decommission before marking project deleted.
    let stop_url = format!(
        "{}/v1/projects/{project_ref}/runtime/stop",
        state.opsd_url.trim_end_matches('/')
    );
    let _ = state.http.post(&stop_url).send().await;
    let _ =
        crate::ferriskey_routes::decommission_project_ferriskey_realm(&state, &project_ref).await;

    let mut found = state.mem.lock().projects.remove(&project_ref).is_some();
    if !found
        && state
            .auth
            .projects()
            .get_project(&project_ref)
            .await
            .is_some()
    {
        found = true;
    }
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(rows) = client
                .execute(
                    "UPDATE public.projects SET status = 'removed', deleted_at = NOW(), updated_at = NOW() WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref],
                )
                .await
            {
                if rows > 0 {
                    found = true;
                }
            }
        }
    }
    if !found {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    }
    Json(json!({ "ok": true, "ref": project_ref, "status": "removed" })).into_response()
}

pub async fn get_project_settings(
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
    let config = load_project_config_json(&state, &project_ref).await;
    Json(json!({
        "project_ref": project_ref,
        "settings": config,
        "config": config,
    }))
    .into_response()
}

pub async fn put_project_settings(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let patch = body
        .get("settings")
        .or_else(|| body.get("config"))
        .unwrap_or(&body);
    let updated = save_project_config_patch(&state, &project_ref, patch).await;
    if config_patch_affects_gateway(patch) {
        let _ = crate::project_gateway::gateway_reconcile(&state, &project_ref).await;
        crate::runtime_material::sync_project_domains_to_dataplane(&state, &project_ref, &updated)
            .await;
    }
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "settings": updated,
        "config": updated,
    }))
    .into_response()
}

pub async fn restart_project(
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
    let url = format!(
        "{}/v1/projects/{project_ref}/runtime/restart",
        state.opsd_url.trim_end_matches('/')
    );
    let _ = state.http.post(&url).send().await;
    Json(json!({
        "ref": project_ref,
        "project_ref": project_ref,
        "action": "restart",
        "success": true,
        "status": "ACTIVE_HEALTHY",
    }))
    .into_response()
}

pub async fn get_project_services_control_state(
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
    Json(build_service_control_state_value(&state, &project_ref)).into_response()
}

pub async fn post_project_service_action(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, service, action)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !matches!(
        service.as_str(),
        "postgresql"
            | "postrust"
            | "ferriskey"
            | "auth"
            | "gotrue"
            | "realtime"
            | "storage"
            | "edge-gateway"
    ) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            format!("Unknown service '{service}'"),
        );
    }
    if !matches!(action.as_str(), "start" | "stop" | "restart") {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            format!("Unknown action '{action}'"),
        );
    }
    let opsd_base = state.opsd_url.trim_end_matches('/');
    let target = match service.as_str() {
        "postrust" => format!("{opsd_base}/v1/projects/{project_ref}/runtime/postrust/{action}"),
        "gotrue" => format!("{opsd_base}/v1/projects/{project_ref}/runtime/gotrue/{action}"),
        _ => format!("{opsd_base}/v1/projects/{project_ref}/runtime/{action}"),
    };
    let _ = state.http.post(&target).send().await;
    Json(json!({
        "project_ref": project_ref,
        "service": service,
        "action": action,
        "success": true,
    }))
    .into_response()
}

pub async fn get_project_runtime_snapshot(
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
    let services = build_service_control_state_value(&state, &project_ref);
    let endpoints = build_endpoint_projection_value(&project_ref, None);
    Json(json!({
        "project_ref": project_ref,
        "status": "ACTIVE_HEALTHY",
        "captured_at": now_utc_iso(),
        "services": services["services"],
        "auth_runtime": services["auth_runtime"],
        "endpoints": endpoints["endpoints"],
    }))
    .into_response()
}

pub async fn list_project_endpoints(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let refs: Vec<String> = state.mem.lock().projects.keys().cloned().collect();
    let list: Vec<Value> = refs
        .iter()
        .map(|r| build_endpoint_projection_value(r, None))
        .collect();
    Json(list).into_response()
}

pub async fn get_project_endpoint_projection(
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
    let cfg = load_project_config_json(&state, &project_ref).await;
    let custom_domain = cfg.get("custom_hostname").and_then(Value::as_str);
    Json(build_endpoint_projection_value(&project_ref, custom_domain)).into_response()
}

pub async fn get_project_pooling_state(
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
    let cfg = load_project_config_json(&state, &project_ref).await;
    let host = std::env::var("DB_HOST")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "127.0.0.1".to_owned());
    let pool_mode = cfg
        .get("pool_mode")
        .and_then(Value::as_str)
        .filter(|m| matches!(*m, "transaction" | "session" | "statement"))
        .unwrap_or("transaction");
    let pool_size = cfg
        .get("default_pool_size")
        .and_then(Value::as_i64)
        .unwrap_or(20);
    Json(json!({
        "project_ref": project_ref,
        "source": "configuration",
        "database": {
            "user": format!("role_{project_ref}"),
            "name": format!("supa_{project_ref}"),
        },
        "direct": { "host": host, "port": 5432 },
        "pooler": { "host": host, "port": 6432 },
        "settings": {
            "pool_mode": pool_mode,
            "default_pool_size": pool_size,
        },
    }))
    .into_response()
}

pub async fn put_project_pooling_state(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let _ = save_project_config_patch(&state, &project_ref, &body).await;
    get_project_pooling_state(State(state), Path(project_ref), Method::GET, uri, headers).await
}

async fn load_project_config_for_mutation(
    state: &ControlBffState,
    project_ref: &str,
) -> Result<Value, String> {
    if let Some(pool) = state.meta_pool.as_ref() {
        let client = pool
            .inner()
            .get()
            .await
            .map_err(|err| format!("meta database unavailable: {err}"))?;
        let row = client
            .query_opt(
                "SELECT COALESCE(config, '{}'::jsonb) FROM public.projects WHERE ref = $1 AND deleted_at IS NULL LIMIT 1",
                &[&project_ref],
            )
            .await
            .map_err(|err| format!("project config read failed: {err}"))?
            .ok_or_else(|| format!("project {project_ref} not found"))?;
        return Ok(row.get::<_, Value>(0));
    }
    Ok(state
        .mem
        .lock()
        .project_runtime_materials
        .get(project_ref)
        .map(|material| material.config.clone())
        .unwrap_or_else(|| json!({})))
}

/// Persist a project config patch and only then update the in-memory mirror.
///
/// When `expected_custom_hostname` is provided the write is a compare-and-set:
/// the row is only updated if the currently stored `custom_hostname` still
/// equals the expected value. This prevents a failed request's compensation
/// from overwriting a newer concurrent hostname change.
async fn persist_project_config_patch(
    state: &ControlBffState,
    project_ref: &str,
    patch: &Value,
    expected_custom_hostname: Option<&Value>,
) -> Result<Value, String> {
    if !patch.is_object() {
        return Err("project config patch must be a JSON object".to_owned());
    }
    if let Some(pool) = state.meta_pool.as_ref() {
        let client = pool
            .inner()
            .get()
            .await
            .map_err(|err| format!("meta database unavailable: {err}"))?;
        let row = match expected_custom_hostname {
            Some(expected) => client
                .query_opt(
                    "UPDATE public.projects
                     SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb,
                         updated_at = NOW()
                     WHERE ref = $1 AND deleted_at IS NULL
                       AND COALESCE(config->'custom_hostname', 'null'::jsonb) = $3
                     RETURNING config",
                    &[&project_ref, &patch, expected],
                )
                .await
                .map_err(|err| format!("project config update failed: {err}"))?,
            None => client
                .query_opt(
                    "UPDATE public.projects
                     SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb,
                         updated_at = NOW()
                     WHERE ref = $1 AND deleted_at IS NULL
                     RETURNING config",
                    &[&project_ref, &patch],
                )
                .await
                .map_err(|err| format!("project config update failed: {err}"))?,
        };
        let Some(row) = row else {
            return Err(format!(
                "project {project_ref} was not updated: missing, deleted, or changed concurrently"
            ));
        };
        let current: Value = row.get(0);
        let mut mem = state.mem.lock();
        let rec = mem
            .project_runtime_materials
            .entry(project_ref.to_owned())
            .or_default();
        rec.config = current.clone();
        drop(mem);
        return Ok(current);
    }

    let mut current = load_project_config_for_mutation(state, project_ref).await?;
    if !current.is_object() {
        current = json!({});
    }
    if let Some(expected) = expected_custom_hostname {
        let current_custom = current
            .get("custom_hostname")
            .cloned()
            .unwrap_or(Value::Null);
        if &current_custom != expected {
            return Err(format!(
                "custom hostname for project {project_ref} changed concurrently"
            ));
        }
    }
    if let (Some(dst), Some(src)) = (current.as_object_mut(), patch.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    let mut mem = state.mem.lock();
    let rec = mem
        .project_runtime_materials
        .entry(project_ref.to_owned())
        .or_default();
    rec.config = current.clone();
    drop(mem);
    Ok(current)
}

fn dns_ips_supported_by_platform(target: &BTreeSet<IpAddr>, platform: &BTreeSet<IpAddr>) -> bool {
    !target.is_empty() && !platform.is_empty() && target.is_subset(platform)
}

async fn resolve_host_ips(hostname: &str) -> BTreeSet<IpAddr> {
    let lookup = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::lookup_host((hostname, 443)),
    )
    .await;
    let Ok(Ok(addrs)) = lookup else {
        return BTreeSet::new();
    };
    addrs.map(|addr| addr.ip()).collect()
}

async fn custom_hostname_resolves_to_platform(hostname: &str) -> bool {
    let target_ips = resolve_host_ips(hostname).await;
    if target_ips.is_empty() {
        return false;
    }
    let base = project_base_domain();
    if base == "localhost" || base.ends_with(".localhost") {
        return false;
    }
    let mut platform_ips = BTreeSet::new();
    for candidate in [base.clone(), format!("api.{base}")] {
        platform_ips.extend(resolve_host_ips(&candidate).await);
    }
    dns_ips_supported_by_platform(&target_ips, &platform_ips)
}

async fn commit_custom_hostname_change(
    state: &ControlBffState,
    project_ref: &str,
    next_hostname: Option<&str>,
    require_project: bool,
) -> Result<Value, Response> {
    let _guard = custom_hostname_project_guard(project_ref).await;
    let config = load_project_config_for_mutation(state, project_ref)
        .await
        .map_err(|message| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CUSTOM_HOSTNAME_PERSIST_FAILED",
                message,
            )
        })?;
    let previous = config
        .get("custom_hostname")
        .cloned()
        .unwrap_or(Value::Null);
    let previous_verified_for = config
        .get("custom_hostname_verified_for")
        .cloned()
        .unwrap_or(Value::Null);
    let next = next_hostname
        .map(|hostname| Value::String(hostname.to_owned()))
        .unwrap_or(Value::Null);
    let updated = persist_project_config_patch(
        state,
        project_ref,
        &json!({
            "custom_hostname": next,
            "custom_hostname_verified": Value::Null,
            "custom_hostname_verified_for": Value::Null,
        }),
        Some(&previous),
    )
    .await
    .map_err(|message| {
        json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "CUSTOM_HOSTNAME_PERSIST_FAILED",
            message,
        )
    })?;
    let reconcile = if require_project {
        crate::project_gateway::gateway_reconcile_requiring_project(state, project_ref).await
    } else {
        crate::project_gateway::gateway_reconcile(state, project_ref).await
    };
    match reconcile {
        Ok(receipt) => {
            crate::runtime_material::sync_project_domains_to_dataplane(
                state,
                project_ref,
                &updated,
            )
            .await;
            let _ = crate::ferriskey_routes::sync_project_ferriskey_custom_hostname(
                state,
                project_ref,
                next_hostname,
            )
            .await;
            Ok(receipt)
        }
        Err((status, message)) => {
            let restore_patch = json!({
                "custom_hostname": previous,
                "custom_hostname_verified": Value::Null,
                "custom_hostname_verified_for": previous_verified_for,
            });
            let (rollback_failed, rollback_detail) =
                match persist_project_config_patch(state, project_ref, &restore_patch, Some(&next))
                    .await
                {
                    Ok(reverted) => {
                        let rollback_reconcile =
                            crate::project_gateway::gateway_reconcile(state, project_ref).await;
                        crate::runtime_material::sync_project_domains_to_dataplane(
                            state,
                            project_ref,
                            &reverted,
                        )
                        .await;
                        match rollback_reconcile {
                            Ok(_) => (false, None),
                            Err((_, rollback_err)) => (
                                true,
                                Some(format!("rollback reconcile failed: {rollback_err}")),
                            ),
                        }
                    }
                    Err(rollback_err) => (
                        true,
                        Some(format!("rollback persistence failed: {rollback_err}")),
                    ),
                };
            let mut message = message;
            if let Some(detail) = rollback_detail {
                message = format!("{message}; {detail}");
            }
            let final_status = if rollback_failed {
                StatusCode::SERVICE_UNAVAILABLE
            } else if status.is_client_error() || status.is_server_error() {
                status
            } else {
                StatusCode::BAD_GATEWAY
            };
            Err(json_error(
                final_status,
                "CUSTOM_HOSTNAME_GATEWAY_RECONCILE_FAILED",
                message,
            ))
        }
    }
}

pub async fn get_custom_hostname(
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
    let cfg = load_project_config_json(&state, &project_ref).await;
    let hostname = cfg.get("custom_hostname").and_then(Value::as_str);
    let verified = hostname
        .and_then(normalize_custom_hostname)
        .zip(
            cfg.get("custom_hostname_verified_for")
                .and_then(Value::as_str)
                .and_then(normalize_custom_hostname),
        )
        .is_some_and(|(current, verified_for)| current == verified_for);
    Json(json!({
        "project_ref": project_ref,
        "custom_hostname": hostname,
        "verified": verified,
        "status": if hostname.is_none() {
            "unconfigured"
        } else if verified {
            "verified"
        } else {
            "pending_verification"
        },
    }))
    .into_response()
}

pub async fn post_custom_hostname(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let hostname = body
        .get("custom_hostname")
        .or_else(|| body.get("hostname"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let Some(hostname) = normalize_custom_hostname(hostname) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "custom_hostname must be a valid hostname",
        );
    };
    let gateway =
        match commit_custom_hostname_change(&state, &project_ref, Some(&hostname), true).await {
            Ok(gateway) => gateway,
            Err(resp) => return resp,
        };
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "custom_hostname": hostname,
        "verified": false,
        "status": "pending_verification",
        "pingap_reconciled": true,
        "gateway": gateway,
    }))
    .into_response()
}

pub async fn delete_custom_hostname(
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
    let gateway = match commit_custom_hostname_change(&state, &project_ref, None, false).await {
        Ok(gateway) => gateway,
        Err(resp) => return resp,
    };
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "custom_hostname": Value::Null,
        "pingap_reconciled": true,
        "gateway": gateway,
    }))
    .into_response()
}

pub async fn post_custom_hostname_verify(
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
    let cfg = match load_project_config_for_mutation(&state, &project_ref).await {
        Ok(cfg) => cfg,
        Err(message) => {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CUSTOM_HOSTNAME_PERSIST_FAILED",
                message,
            );
        }
    };
    let stored_hostname = cfg.get("custom_hostname").cloned().unwrap_or(Value::Null);
    let Some(stored_raw) = stored_hostname.as_str() else {
        return Json(json!({
            "ok": false,
            "project_ref": project_ref,
            "custom_hostname": Value::Null,
            "verified": false,
            "status": "unconfigured",
        }))
        .into_response();
    };
    let Some(normalized) = normalize_custom_hostname(stored_raw) else {
        return Json(json!({
            "ok": false,
            "project_ref": project_ref,
            "custom_hostname": stored_hostname,
            "verified": false,
            "status": "unconfigured",
        }))
        .into_response();
    };
    let resolved = custom_hostname_resolves_to_platform(&normalized).await;
    let _guard = custom_hostname_project_guard(&project_ref).await;
    let expected = Value::String(stored_raw.to_owned());
    if !resolved {
        if let Err(message) = persist_project_config_patch(
            &state,
            &project_ref,
            &json!({
                "custom_hostname_verified": Value::Null,
                "custom_hostname_verified_for": Value::Null,
            }),
            Some(&expected),
        )
        .await
        {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "CUSTOM_HOSTNAME_PERSIST_FAILED",
                message,
            );
        }
        return Json(json!({
            "ok": true,
            "project_ref": project_ref,
            "custom_hostname": normalized,
            "verified": false,
            "status": "pending_dns",
        }))
        .into_response();
    }
    if let Err(message) = persist_project_config_patch(
        &state,
        &project_ref,
        &json!({
            "custom_hostname": normalized,
            "custom_hostname_verified": Value::Null,
            "custom_hostname_verified_for": normalized,
        }),
        Some(&expected),
    )
    .await
    {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "CUSTOM_HOSTNAME_PERSIST_FAILED",
            message,
        );
    }
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "custom_hostname": normalized,
        "verified": true,
        "status": "verified",
    }))
    .into_response()
}

pub async fn branch_item_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, branch_ref)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if method == Method::DELETE {
        return Json(json!({
            "ok": true,
            "parent_ref": project_ref,
            "branch_ref": branch_ref,
            "deleted": true,
        }))
        .into_response();
    }
    Json(json!({
        "parent_ref": project_ref,
        "branch_ref": branch_ref,
        "status": "ACTIVE_HEALTHY",
    }))
    .into_response()
}

pub async fn branch_action_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let payload: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).unwrap_or_else(|_| json!({}))
    };
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "path": uri.path(),
        "status": "completed",
        "diff": "",
        "summary": {},
        "plan": { "steps": [] },
        "payload": payload,
    }))
    .into_response()
}

pub async fn branch_sub_action_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, branch_ref)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let payload: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).unwrap_or_else(|_| json!({}))
    };
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "branch_ref": branch_ref,
        "path": uri.path(),
        "status": "completed",
        "diff": "",
        "summary": {},
        "steps": [],
        "payload": payload,
    }))
    .into_response()
}

pub async fn list_collaborator_invitations(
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
    Json(json!({ "project_ref": project_ref, "invitations": [] })).into_response()
}

pub async fn create_collaborator_invitation(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let (principal, _) =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok(p) => p,
            Err(resp) => return resp,
        };
    let email = body
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if email.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "400", "email is required");
    }
    let role = body.get("role").and_then(Value::as_str).unwrap_or("member");
    let now = now_utc_iso();
    let invitation = json!({
        "id": Uuid::new_v4().to_string(),
        "project_ref": project_ref,
        "email": email,
        "role": role,
        "status": "pending",
        "invited_by": principal.principal_id(),
        "expires_at": now,
        "accepted_at": Value::Null,
        "created_at": now,
    });
    (
        StatusCode::CREATED,
        Json(json!({ "invitation": invitation })),
    )
        .into_response()
}

pub async fn delete_collaborator_invitation(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, invitation_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(
        json!({ "ok": true, "project_ref": project_ref, "id": invitation_id, "status": "revoked" }),
    )
    .into_response()
}

pub async fn resend_collaborator_invitation(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, invitation_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({ "ok": true, "project_ref": project_ref, "id": invitation_id, "resent": true }))
        .into_response()
}

pub async fn list_read_replicas(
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
    Json(json!({ "project_ref": project_ref, "replicas": [] })).into_response()
}

pub async fn create_read_replica(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let id = Uuid::new_v4().to_string();
    (
        StatusCode::CREATED,
        Json(json!({
            "id": id,
            "project_ref": project_ref,
            "region": body.get("region").and_then(Value::as_str).unwrap_or("default"),
            "status": "provisioning",
            "created_at": now_utc_iso(),
        })),
    )
        .into_response()
}

pub async fn delete_read_replica(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, replica_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({ "ok": true, "project_ref": project_ref, "id": replica_id, "deleted": true }))
        .into_response()
}

pub async fn rbac_catalog_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, application_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let cfg_key = format!("rbac_catalog:{application_id}");
    if matches!(method, Method::PUT | Method::POST | Method::PATCH) {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
        let _ = save_project_config_patch(&state, &project_ref, &json!({ cfg_key: parsed })).await;
        return Json(json!({ "ok": true, "project_ref": project_ref, "application_id": application_id, "catalog": parsed }))
            .into_response();
    }
    let cfg = load_project_config_json(&state, &project_ref).await;
    let catalog = cfg
        .get(&cfg_key)
        .cloned()
        .unwrap_or_else(|| json!({ "roles": [], "permissions": [] }));
    Json(
        json!({ "project_ref": project_ref, "application_id": application_id, "catalog": catalog }),
    )
    .into_response()
}

pub async fn get_workspace_approval(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, approval_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    json_error(
        StatusCode::NOT_FOUND,
        "APPROVAL_NOT_FOUND",
        format!("Workspace approval '{approval_id}' not found"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State as AxumState;
    use axum::routing::post;
    use parking_lot::Mutex;
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };

    type Captured = Arc<Mutex<Vec<Value>>>;

    async fn mock_reconcile(
        AxumState((captured, fail)): AxumState<(Captured, bool)>,
        Json(body): Json<Value>,
    ) -> Response {
        captured.lock().push(body);
        if fail {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "ok": false, "error": "pingap unavailable" })),
            )
                .into_response();
        }
        Json(json!({ "ok": true, "config_hash": "reconcile-hash" })).into_response()
    }

    async fn gateway_admin(fail: bool) -> (String, Captured, tokio::task::JoinHandle<()>) {
        let captured: Captured = Arc::new(Mutex::new(Vec::new()));
        let app = axum::Router::new()
            .route("/api/v1/reconcile", post(mock_reconcile))
            .with_state((Arc::clone(&captured), fail));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock pingap admin");
        let addr = listener.local_addr().expect("mock pingap addr");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (format!("http://{addr}"), captured, handle)
    }

    fn control_bff_state(gateway_admin_url: &str) -> Arc<ControlBffState> {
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
        let state = Arc::new(
            ControlBffState::new(
                auth,
                None,
                Arc::new(MemoryAuditSink::new()),
                "0123456789abcdef0123456789abcdef",
                "edge-runtime",
                "http://127.0.0.1:9091",
                "http://127.0.0.1:9092",
            )
            .with_gateway_admin_url(gateway_admin_url),
        );
        state
            .mem
            .lock()
            .project_runtime_materials
            .entry("demo".to_owned())
            .or_default()
            .config = json!({});
        state
    }

    fn admin_headers() -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            axum::http::HeaderValue::from_static("Bearer master-token"),
        );
        headers
    }

    #[tokio::test]
    async fn custom_hostname_reconciles_pingap_and_rolls_back_on_failure() {
        let (gateway_url, captured, handle) = gateway_admin(false).await;
        let reload_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let reload_hits_c = Arc::clone(&reload_hits);
        let dgw_app = axum::Router::new().route(
            "/internal/snapshot/reload",
            post(move |headers: HeaderMap| {
                let hits = Arc::clone(&reload_hits_c);
                async move {
                    if headers
                        .get("x-supacloud-internal-auth")
                        .and_then(|v| v.to_str().ok())
                        == Some("Bearer master-token")
                    {
                        hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    }
                    StatusCode::OK
                }
            }),
        );
        let dgw_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock data-gateway");
        let dgw_url = format!("http://{}", dgw_listener.local_addr().unwrap());
        let dgw_handle = tokio::spawn(async move {
            let _ = axum::serve(dgw_listener, dgw_app).await;
        });

        let tenants_tmp = tempfile::tempdir().unwrap();
        let env_path = tenants_tmp.path().join("demo.env");
        std::fs::write(&env_path, "SUPABASE_URL=https://old.example.test\n").unwrap();

        let base_state = control_bff_state(&gateway_url);
        let mut inner = Arc::try_unwrap(base_state).unwrap_or_else(|_| unreachable!());
        inner.tenants_dir = tenants_tmp.path().to_path_buf();
        inner.data_gateway_url = dgw_url;
        let state = Arc::new(inner);

        let method = Method::POST;
        let uri: Uri = "/v1/projects/demo/custom-hostname"
            .parse()
            .expect("custom-hostname uri");
        let resp = post_custom_hostname(
            State(Arc::clone(&state)),
            Path("demo".to_owned()),
            method.clone(),
            uri.clone(),
            admin_headers(),
            Json(json!({ "custom_hostname": "SAPI.Seagoo.Top." })),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value = serde_json::from_slice(
            &axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(body["custom_hostname"], "sapi.seagoo.top");
        assert_eq!(body["pingap_reconciled"], true);
        assert_eq!(body["gateway"]["config_hash"], "reconcile-hash");
        assert_eq!(
            load_project_config_json(&state, "demo")
                .await
                .get("custom_hostname"),
            Some(&json!("sapi.seagoo.top"))
        );
        assert_eq!(captured.lock().len(), 1);
        assert_eq!(captured.lock()[0]["project_ref"], "demo");
        let env_after = std::fs::read_to_string(&env_path).unwrap();
        assert!(
            env_after.contains("SUPACLOUD_API_DOMAINS=sapi.seagoo.top"),
            "tenant env must sync SUPACLOUD_API_DOMAINS: {env_after}"
        );
        assert_eq!(reload_hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        handle.abort();
        dgw_handle.abort();

        let (fail_url, fail_captured, fail_handle) = gateway_admin(true).await;
        let fail_state = control_bff_state(&fail_url);
        let resp = post_custom_hostname(
            State(Arc::clone(&fail_state)),
            Path("demo".to_owned()),
            method,
            uri,
            admin_headers(),
            Json(json!({ "custom_hostname": "new.example.test" })),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            load_project_config_json(&fail_state, "demo")
                .await
                .get("custom_hostname"),
            Some(&Value::Null)
        );
        assert_eq!(fail_captured.lock().len(), 2);
        fail_handle.abort();
    }

    #[tokio::test]
    async fn generic_config_patch_cannot_set_custom_hostname_or_verification() {
        let state = control_bff_state("http://127.0.0.1:1");
        state
            .mem
            .lock()
            .project_runtime_materials
            .get_mut("demo")
            .expect("demo material")
            .config = json!({
            "custom_hostname": "sapi.seagoo.top",
            "custom_hostname_verified_for": "sapi.seagoo.top",
        });

        let updated = save_project_config_patch(
            &state,
            "demo",
            &json!({
                "legacy_api_keys_enabled": false,
                "custom_hostname": "forged.example.test",
                "custom_hostname_verified": true,
                "custom_hostname_verified_for": "forged.example.test",
            }),
        )
        .await;
        assert_eq!(updated["legacy_api_keys_enabled"], false);
        assert_eq!(updated["custom_hostname"], "sapi.seagoo.top");
        assert_eq!(updated["custom_hostname_verified_for"], "sapi.seagoo.top");
        assert_eq!(
            load_project_config_json(&state, "demo")
                .await
                .get("custom_hostname"),
            Some(&json!("sapi.seagoo.top"))
        );
    }

    #[tokio::test]
    async fn stale_custom_hostname_rollback_does_not_overwrite_newer_value() {
        let state = control_bff_state("http://127.0.0.1:1");
        state
            .mem
            .lock()
            .project_runtime_materials
            .get_mut("demo")
            .expect("demo material")
            .config = json!({
            "custom_hostname": "new.example.test",
            "custom_hostname_verified_for": "new.example.test",
        });

        let err = persist_project_config_patch(
            &state,
            "demo",
            &json!({
                "custom_hostname": "old.example.test",
                "custom_hostname_verified_for": "old.example.test",
            }),
            Some(&json!("failed.example.test")),
        )
        .await
        .expect_err("a stale rollback must not overwrite a newer hostname");
        assert!(err.contains("concurrently"), "{err}");
        assert_eq!(
            load_project_config_json(&state, "demo")
                .await
                .get("custom_hostname"),
            Some(&json!("new.example.test"))
        );
    }

    #[test]
    fn dns_ips_supported_by_platform_rejects_partial_matches() {
        use std::net::IpAddr;
        let one: std::collections::BTreeSet<IpAddr> =
            ["203.0.113.10".parse().unwrap()].into_iter().collect();
        let two: std::collections::BTreeSet<IpAddr> =
            ["203.0.113.11".parse().unwrap()].into_iter().collect();
        let both: std::collections::BTreeSet<IpAddr> = ["203.0.113.10", "203.0.113.11"]
            .into_iter()
            .map(|ip| ip.parse().unwrap())
            .collect();
        let empty = std::collections::BTreeSet::new();
        assert!(dns_ips_supported_by_platform(&one, &one));
        assert!(!dns_ips_supported_by_platform(&one, &two));
        assert!(!dns_ips_supported_by_platform(&both, &one));
        assert!(!dns_ips_supported_by_platform(&one, &empty));
    }

    #[test]
    fn custom_hostname_rejects_non_hostnames() {
        assert_eq!(
            normalize_custom_hostname("SAPI.Seagoo.Top."),
            Some("sapi.seagoo.top".to_owned())
        );
        assert_eq!(normalize_custom_hostname("sapi"), None);
        assert_eq!(normalize_custom_hostname("https://sapi.seagoo.top"), None);
        assert_eq!(normalize_custom_hostname("127.0.0.1"), None);
    }
}
