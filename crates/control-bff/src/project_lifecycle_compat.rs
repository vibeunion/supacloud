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
use std::sync::Arc;
use uuid::Uuid;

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
        "authority_project_ref": project_ref,
        "local_membership_source": "project_database",
        "realtime_auth_supported": true,
        "mode": if is_owner { "owner" } else { "local" },
        "owner_project_ref": if is_owner { json!(project_ref) } else { Value::Null },
        "local_gotrue_enabled": true,
        "public_auth_route": "local_gotrue",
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
    let gotrue_unit = format!("supacloud-gotrue@{authority_ref}");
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
            "control_unit": "supacloud-realtime",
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
    let mut current = load_project_config_json(state, project_ref).await;
    if let (Some(dst), Some(src)) = (current.as_object_mut(), patch.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            let _ = client
                .execute(
                    "UPDATE public.projects SET config = $2, updated_at = NOW() WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref, &current],
                )
                .await;
        }
    }
    let mut mem = state.mem.lock();
    let rec = mem
        .project_runtime_materials
        .entry(project_ref.to_owned())
        .or_default();
    rec.config = current.clone();
    current
}

#[derive(Debug, Deserialize)]
pub struct PatchProjectBody {
    pub name: Option<String>,
    pub region: Option<String>,
    pub config: Option<Value>,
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
        let _ = save_project_config_patch(&state, &project_ref, cfg).await;
        if config_patch_affects_gateway(cfg) {
            let _ = crate::project_gateway::gateway_reconcile(&state, &project_ref).await;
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
    // Best-effort runtime stop on opsd before marking project deleted.
    let stop_url = format!(
        "{}/v1/projects/{project_ref}/runtime/stop",
        state.opsd_url.trim_end_matches('/')
    );
    let _ = state.http.post(&stop_url).send().await;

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
        "postgresql" | "postrust" | "gotrue" | "realtime" | "storage" | "edge-gateway"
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
    let custom_domain = cfg
        .get("custom_hostname")
        .or_else(|| cfg.get("api_domain"))
        .or_else(|| cfg.get("custom_domain"))
        .and_then(Value::as_str);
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

fn normalize_custom_hostname(raw: &str) -> Option<String> {
    let hostname = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if hostname.is_empty()
        || hostname.len() > 253
        || hostname.starts_with('.')
        || hostname.parse::<std::net::IpAddr>().is_ok()
    {
        return None;
    }
    let labels: Vec<&str> = hostname.split('.').collect();
    if labels.len() < 2 {
        return None;
    }
    if !labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    }) {
        return None;
    }
    Some(hostname)
}

async fn commit_custom_hostname_change(
    state: &ControlBffState,
    project_ref: &str,
    next_hostname: Option<&str>,
) -> Result<Value, Response> {
    let previous = load_project_config_json(state, project_ref)
        .await
        .get("custom_hostname")
        .cloned()
        .unwrap_or(Value::Null);
    let next = next_hostname
        .map(|hostname| Value::String(hostname.to_owned()))
        .unwrap_or(Value::Null);
    let _ =
        save_project_config_patch(state, project_ref, &json!({ "custom_hostname": next })).await;
    match crate::project_gateway::gateway_reconcile(state, project_ref).await {
        Ok(receipt) => Ok(receipt),
        Err((status, message)) => {
            let _ = save_project_config_patch(
                state,
                project_ref,
                &json!({ "custom_hostname": previous }),
            )
            .await;
            let _ = crate::project_gateway::gateway_reconcile(state, project_ref).await;
            Err(json_error(
                if status.is_client_error() || status.is_server_error() {
                    status
                } else {
                    StatusCode::BAD_GATEWAY
                },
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
    Json(json!({
        "project_ref": project_ref,
        "custom_hostname": hostname,
        "status": if hostname.is_some() { "pending_verification" } else { "unconfigured" },
    }))
    .into_response()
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
    let raw_hostname = body
        .get("custom_hostname")
        .or_else(|| body.get("hostname"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let Some(hostname) = normalize_custom_hostname(raw_hostname) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "custom_hostname must be a valid hostname",
        );
    };
    let gateway = match commit_custom_hostname_change(&state, &project_ref, Some(&hostname)).await {
        Ok(gateway) => gateway,
        Err(resp) => return resp,
    };
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "custom_hostname": hostname,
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
    let gateway = match commit_custom_hostname_change(&state, &project_ref, None).await {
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
    let cfg = load_project_config_json(&state, &project_ref).await;
    let hostname = cfg.get("custom_hostname").and_then(Value::as_str);
    Json(json!({
        "ok": hostname.is_some(),
        "project_ref": project_ref,
        "custom_hostname": hostname,
        "verified": false,
        "status": if hostname.is_some() { "pending_dns" } else { "unconfigured" },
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
        let state = control_bff_state(&gateway_url);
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
        handle.abort();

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
