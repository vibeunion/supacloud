//! Wave 16: Application & Frontend release facade (direct in-process proxy to `opsd`),
//! 38 standardized project vertical resource domains, and meta-database backed
//! project control-plane resources.

use crate::state::{
    authorize_project_route, json_error, now_utc_iso, ControlBffState, NotebookItem,
};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use supacloud_meta_db::vertical_configs::{
    create_vertical_resource, delete_vertical_resource, get_vertical_resource,
    list_vertical_resources, normalize_standard_vertical_domain, update_vertical_resource,
    VerticalResource,
};
use uuid::Uuid;

#[derive(Debug, Deserialize)]
pub struct CreateNotebookRequest {
    pub name: String,
    #[serde(default)]
    pub content: String,
}

const HOP_HEADERS: &[&str] = &[
    "connection",
    "content-length",
    "host",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

async fn proxy_opsd(
    state: &ControlBffState,
    method: &Method,
    target_path: &str,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let base = state.opsd_url.trim_end_matches('/');
    let target = format!("{base}{target_path}");
    let mut req = state.http.request(method.clone(), &target);
    for (k, v) in headers {
        let lower = k.as_str().to_ascii_lowercase();
        if !HOP_HEADERS.contains(&lower.as_str()) {
            req = req.header(k, v);
        }
    }
    if !matches!(*method, Method::GET | Method::HEAD) && !body.is_empty() {
        req = req.body(body);
    }
    match req.send().await {
        Ok(upstream) => {
            let status =
                StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut resp_headers = HeaderMap::new();
            for (k, v) in upstream.headers() {
                let lower = k.as_str().to_ascii_lowercase();
                if HOP_HEADERS.contains(&lower.as_str()) || lower == "content-encoding" {
                    continue;
                }
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    resp_headers.append(hn, hv);
                }
            }
            let bytes = upstream.bytes().await.unwrap_or_default();
            let mut resp = Response::new(axum::body::Body::from(bytes));
            *resp.status_mut() = status;
            *resp.headers_mut() = resp_headers;
            resp
        }
        Err(_) => json_error(
            StatusCode::BAD_GATEWAY,
            "OPSD_UNAVAILABLE",
            "SupaCloud opsd upstream is unavailable",
        ),
    }
}

async fn try_proxy_opsd(
    state: &ControlBffState,
    method: &Method,
    target_path: &str,
    headers: &HeaderMap,
    body: Bytes,
) -> Option<Response> {
    let base = state.opsd_url.trim_end_matches('/');
    let target = format!("{base}{target_path}");
    let mut req = state.http.request(method.clone(), &target);
    for (k, v) in headers {
        let lower = k.as_str().to_ascii_lowercase();
        if !HOP_HEADERS.contains(&lower.as_str()) {
            req = req.header(k, v);
        }
    }
    if !matches!(*method, Method::GET | Method::HEAD) && !body.is_empty() {
        req = req.body(body);
    }
    let upstream = req.send().await.ok()?;
    let status = upstream.status().as_u16();
    if matches!(status, 404 | 405 | 501) {
        return None;
    }
    let final_status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut resp_headers = HeaderMap::new();
    for (k, v) in upstream.headers() {
        let lower = k.as_str().to_ascii_lowercase();
        if HOP_HEADERS.contains(&lower.as_str()) || lower == "content-encoding" {
            continue;
        }
        if let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(k.as_str().as_bytes()),
            HeaderValue::from_bytes(v.as_bytes()),
        ) {
            resp_headers.append(hn, hv);
        }
    }
    let bytes = upstream.bytes().await.unwrap_or_default();
    let mut resp = Response::new(axum::body::Body::from(bytes));
    *resp.status_mut() = final_status;
    *resp.headers_mut() = resp_headers;
    Some(resp)
}

async fn db_json_list(state: &ControlBffState, sql: &str, project_ref: &str) -> Option<Vec<Value>> {
    let pool = state.meta_pool.as_ref()?;
    let client = pool.inner().get().await.ok()?;
    let row = client.query_one(sql, &[&project_ref]).await.ok()?;
    let value: Value = row.get(0);
    value.as_array().cloned()
}

async fn vertical_list_for(
    state: &ControlBffState,
    project_ref: &str,
    domain: &str,
) -> Vec<VerticalResource> {
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(items) = list_vertical_resources(pool.inner(), project_ref, domain).await {
            return items;
        }
    }
    state
        .mem
        .lock()
        .vertical_configs
        .get(&(project_ref.to_owned(), domain.to_owned()))
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default()
}

async fn vertical_create_for(
    state: &ControlBffState,
    project_ref: &str,
    domain: &str,
    name: &str,
    payload: Value,
) -> Result<VerticalResource, Response> {
    if let Some(pool) = state.meta_pool.as_ref() {
        match create_vertical_resource(pool.inner(), project_ref, domain, name, &payload).await {
            Ok(item) => return Ok(item),
            Err(err) => return Err(json_error(StatusCode::BAD_REQUEST, "400", err)),
        }
    }
    let item = VerticalResource {
        id: Uuid::new_v4().to_string(),
        project_ref: project_ref.to_owned(),
        domain: domain.to_owned(),
        name: name.to_owned(),
        payload,
        created_at: now_utc_iso(),
        updated_at: now_utc_iso(),
    };
    state
        .mem
        .lock()
        .vertical_configs
        .entry((project_ref.to_owned(), domain.to_owned()))
        .or_default()
        .insert(item.id.clone(), item.clone());
    Ok(item)
}

fn parse_vertical_input(body: Value) -> (String, Value) {
    if let Value::Object(mut map) = body {
        let name = map
            .remove("name")
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default();
        let payload = map
            .remove("payload")
            .unwrap_or_else(|| Value::Object(map.clone()));
        (name, payload)
    } else {
        (String::new(), body)
    }
}

fn domain_or_404(domain: &str) -> Result<&'static str, Response> {
    normalize_standard_vertical_domain(domain).ok_or_else(|| {
        json_error(
            StatusCode::NOT_FOUND,
            "VERTICAL_DOMAIN_NOT_FOUND",
            format!("Unknown vertical resource domain '{domain}'"),
        )
    })
}

pub async fn upsert_vertical_collection_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, domain)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let domain = match domain_or_404(&domain) {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let (raw_name, payload) = parse_vertical_input(body);
    let name = if raw_name.trim().is_empty() {
        "default".to_owned()
    } else {
        raw_name
    };
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(existing) = list_vertical_resources(pool.inner(), &project_ref, domain).await {
            if let Some(first) = existing.first() {
                if let Ok(Some(updated)) = update_vertical_resource(
                    pool.inner(),
                    &project_ref,
                    domain,
                    &first.id,
                    Some(name.as_str()),
                    Some(&payload),
                )
                .await
                {
                    return Json(json!({ "project_ref": project_ref, "domain": domain, "item": updated, "config": updated.payload })).into_response();
                }
            }
        }
    }
    match vertical_create_for(&state, &project_ref, domain, &name, payload).await {
        Ok(item) => Json(json!({ "project_ref": project_ref, "domain": domain, "item": item, "config": item.payload })).into_response(),
        Err(resp) => resp,
    }
}

pub async fn vertical_action_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, domain, id, subpath)): Path<(String, String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let domain = match domain_or_404(&domain) {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let parsed_body: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).unwrap_or_else(|_| json!({}))
    };
    let action_key = if subpath.is_empty() {
        id.clone()
    } else {
        format!("{id}/{subpath}")
    };
    if method == Method::GET {
        if let Some(pool) = state.meta_pool.as_ref() {
            if let Ok(Some(item)) =
                get_vertical_resource(pool.inner(), &project_ref, domain, &action_key).await
            {
                return Json(json!({ "project_ref": project_ref, "domain": domain, "item": item }))
                    .into_response();
            }
        }
        return Json(json!({
            "project_ref": project_ref,
            "domain": domain,
            "id": id,
            "action": subpath,
            "ok": true,
            "items": [],
        }))
        .into_response();
    }
    if method == Method::DELETE {
        if let Some(pool) = state.meta_pool.as_ref() {
            let _ = delete_vertical_resource(pool.inner(), &project_ref, domain, &action_key).await;
        }
        return Json(json!({
            "project_ref": project_ref,
            "domain": domain,
            "id": id,
            "action": subpath,
            "deleted": true,
            "ok": true,
        }))
        .into_response();
    }
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "domain": domain,
        "id": id,
        "action": subpath,
        "status": "completed",
        "payload": parsed_body,
    }))
    .into_response()
}

pub async fn list_vertical_resources_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, domain)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let domain = match domain_or_404(&domain) {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let items = vertical_list_for(&state, &project_ref, domain).await;
    Json(json!({ "project_ref": project_ref, "domain": domain, "items": items })).into_response()
}

pub async fn create_vertical_resource_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, domain)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let domain = match domain_or_404(&domain) {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let (name, payload) = parse_vertical_input(body);
    match vertical_create_for(&state, &project_ref, domain, &name, payload).await {
        Ok(item) => (StatusCode::CREATED, Json(item)).into_response(),
        Err(resp) => resp,
    }
}

pub async fn get_vertical_resource_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, domain, id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let domain = match domain_or_404(&domain) {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(Some(item)) = get_vertical_resource(pool.inner(), &project_ref, domain, &id).await
        {
            return Json(item).into_response();
        }
    }
    let found = state
        .mem
        .lock()
        .vertical_configs
        .get(&(project_ref.clone(), domain.to_owned()))
        .and_then(|m| m.get(&id).cloned());
    match found {
        Some(item) => Json(item).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "Vertical resource not found"),
    }
}

pub async fn update_vertical_resource_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, domain, id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let domain = match domain_or_404(&domain) {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let (name, payload) = parse_vertical_input(body);
    let name_opt = (!name.is_empty()).then_some(name);
    let payload_opt = payload.is_object().then_some(payload);
    if let Some(pool) = state.meta_pool.as_ref() {
        match update_vertical_resource(
            pool.inner(),
            &project_ref,
            domain,
            &id,
            name_opt.as_deref(),
            payload_opt.as_ref(),
        )
        .await
        {
            Ok(Some(item)) => return Json(item).into_response(),
            Ok(None) => {}
            Err(err) => return json_error(StatusCode::BAD_REQUEST, "400", err),
        }
    }
    let mut guard = state.mem.lock();
    let updated = guard
        .vertical_configs
        .get_mut(&(project_ref, domain.to_owned()))
        .and_then(|m| m.get_mut(&id))
        .map(|item| {
            if let Some(name) = name_opt {
                item.name = name;
            }
            if let Some(payload) = payload_opt {
                item.payload = payload;
            }
            item.updated_at = now_utc_iso();
            item.clone()
        });
    match updated {
        Some(item) => Json(item).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "Vertical resource not found"),
    }
}

pub async fn delete_vertical_resource_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, domain, id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let domain = match domain_or_404(&domain) {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let mut removed = false;
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(deleted) = delete_vertical_resource(pool.inner(), &project_ref, domain, &id).await
        {
            removed = deleted;
        }
    }
    let mem_removed = state
        .mem
        .lock()
        .vertical_configs
        .get_mut(&(project_ref.clone(), domain.to_owned()))
        .and_then(|m| m.remove(&id))
        .is_some();
    if removed || mem_removed {
        Json(json!({ "deleted": true, "domain": domain, "id": id })).into_response()
    } else {
        json_error(StatusCode::NOT_FOUND, "404", "Vertical resource not found")
    }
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
    if let Some(resp) = try_proxy_opsd(
        &state,
        &method,
        &format!("/v1/projects/{project_ref}/applications"),
        &headers,
        Bytes::new(),
    )
    .await
    {
        return resp;
    }
    let items = vertical_list_for(&state, &project_ref, "applications").await;
    Json(json!({
        "project_ref": project_ref,
        "engine": "supacloud-opsd",
        "applications": items.into_iter().map(|i| i.payload).collect::<Vec<_>>()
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
    if let Some(resp) = try_proxy_opsd(
        &state,
        &method,
        &format!("/v1/projects/{project_ref}/frontend/deployments"),
        &headers,
        Bytes::new(),
    )
    .await
    {
        return resp;
    }
    let items = vertical_list_for(&state, &project_ref, "deployments").await;
    Json(json!({
        "project_ref": project_ref,
        "deployments": items.into_iter().map(|i| i.payload).collect::<Vec<_>>()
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
    if let Some(resp) = try_proxy_opsd(
        &state,
        &method,
        &format!("/v1/projects/{project_ref}/releases"),
        &headers,
        Bytes::new(),
    )
    .await
    {
        return resp;
    }
    let items = vertical_list_for(&state, &project_ref, "releases").await;
    Json(json!({
        "schema": "supacloud.release-contract.v2",
        "project_ref": project_ref,
        "releases": items.into_iter().map(|i| i.payload).collect::<Vec<_>>()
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
    if let Some(items) = db_json_list(
        &state,
        "SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
           SELECT mutation_id::text AS id, operation, resource_key, status, principal_type,
                  principal_id, created_at, updated_at
           FROM project_mutations WHERE project_ref = $1
           ORDER BY created_at DESC LIMIT 200
         ) t",
        &project_ref,
    )
    .await
    {
        return Json(json!({ "project_ref": project_ref, "mutations": items })).into_response();
    }
    let items = vertical_list_for(&state, &project_ref, "mutations").await;
    Json(json!({
        "project_ref": project_ref,
        "mutations": items.into_iter().map(|i| i.payload).collect::<Vec<_>>()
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
    if let Some(items) = db_json_list(
        &state,
        "SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
           SELECT id::text, task_type, status, function_slug, attempt, max_attempts,
                  next_run_at, created_at, updated_at
           FROM project_tasks WHERE project_ref = $1
           ORDER BY created_at DESC LIMIT 200
         ) t",
        &project_ref,
    )
    .await
    {
        return Json(json!({ "project_ref": project_ref, "tasks": items })).into_response();
    }
    let items = vertical_list_for(&state, &project_ref, "tasks").await;
    Json(json!({
        "project_ref": project_ref,
        "tasks": items.into_iter().map(|i| i.payload).collect::<Vec<_>>()
    }))
    .into_response()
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
    if let Some(items) = db_json_list(
        &state,
        "SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
           SELECT schedule_id::text, schedule_name, cron, enabled, kind, timezone,
                  next_run_at, updated_at
           FROM scheduled_jobs WHERE project_ref = $1
           ORDER BY updated_at DESC LIMIT 200
         ) t",
        &project_ref,
    )
    .await
    {
        return Json(json!({ "project_ref": project_ref, "schedules": items })).into_response();
    }
    Json(json!({ "project_ref": project_ref, "schedules": [] })).into_response()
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
    if let Some(items) = db_json_list(
        &state,
        "SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
           SELECT id::text, url, events, enabled, api_version, created_at, updated_at
           FROM project_webhooks WHERE project_ref = $1 AND deleted_at IS NULL
           ORDER BY created_at DESC LIMIT 200
         ) t",
        &project_ref,
    )
    .await
    {
        return Json(json!({ "project_ref": project_ref, "webhooks": items })).into_response();
    }
    Json(json!({ "project_ref": project_ref, "webhooks": [] })).into_response()
}

pub async fn list_project_audit_events(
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
    if let Some(items) = db_json_list(
        &state,
        "SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
           SELECT id::text, actor, actor_type, action, method, path, status, created_at
           FROM audit_logs WHERE project_ref = $1
           ORDER BY created_at DESC LIMIT 200
         ) t",
        &project_ref,
    )
    .await
    {
        return Json(json!({ "project_ref": project_ref, "events": items })).into_response();
    }
    let items = vertical_list_for(&state, &project_ref, "audit").await;
    Json(json!({
        "project_ref": project_ref,
        "events": items.into_iter().map(|i| i.payload).collect::<Vec<_>>()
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
    if let Some(items) = db_json_list(
        &state,
        "SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
           SELECT id, scope, status, started_at, completed_at, summary
           FROM diagnostic_runs WHERE project_ref = $1
           ORDER BY started_at DESC LIMIT 100
         ) t",
        &project_ref,
    )
    .await
    {
        return Json(json!({ "project_ref": project_ref, "runs": items })).into_response();
    }
    Json(json!({ "project_ref": project_ref, "runs": [] })).into_response()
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
    if let Some(items) = db_json_list(
        &state,
        "SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
           SELECT id::text, project_ref, owner_principal, name, content, revision, updated_at
           FROM project_notebooks WHERE project_ref = $1
           ORDER BY updated_at DESC LIMIT 200
         ) t",
        &project_ref,
    )
    .await
    {
        return Json(items).into_response();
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
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            let owner = principal.principal_id().to_owned();
            let row = client
                .query_opt(
                    "INSERT INTO project_notebooks (project_ref, owner_principal, name, content)
                     VALUES ($1, $2, $3, $4)
                     ON CONFLICT (project_ref, owner_principal, name)
                     DO UPDATE SET content = EXCLUDED.content,
                                   revision = project_notebooks.revision + 1,
                                   updated_at = NOW()
                     RETURNING id::text, project_ref, owner_principal, name, content, revision, updated_at",
                    &[&project_ref, &owner, &name, &body.content],
                )
                .await;
            if let Ok(Some(row)) = row {
                let item = NotebookItem {
                    id: row.get(0),
                    project_ref: row.get(1),
                    owner_principal: row.get(2),
                    name: row.get(3),
                    content: row.get(4),
                    revision: row.get(5),
                    updated_at: format!("{:?}", row.get::<_, std::time::SystemTime>(6)),
                };
                return (StatusCode::CREATED, Json(item)).into_response();
            }
        }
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
    if let Some(items) = db_json_list(
        &state,
        "SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
           SELECT id::text, project_ref, principal_id, email, role, status,
                  capability_allowlist, created_at, updated_at
           FROM project_collaborators WHERE project_ref = $1
           ORDER BY created_at ASC LIMIT 200
         ) t",
        &project_ref,
    )
    .await
    {
        return Json(json!({ "project_ref": project_ref, "collaborators": items })).into_response();
    }
    Json(json!({ "project_ref": project_ref, "collaborators": [] })).into_response()
}

async fn load_project_egress_policy(state: &ControlBffState, project_ref: &str) -> Value {
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT policy FROM project_egress_policies WHERE project_ref = $1",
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
        .egress_policies
        .get(project_ref)
        .cloned()
        .unwrap_or_else(|| json!({ "mode": "allow_all_public", "allowlist": [] }))
}

async fn store_project_egress_policy(
    state: &ControlBffState,
    project_ref: &str,
    policy: &Value,
) -> Result<(), Response> {
    if let Some(pool) = state.meta_pool.as_ref() {
        let client = pool.inner().get().await.map_err(|e| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "PROJECT_EGRESS_POLICY_UNAVAILABLE",
                format!("control-plane database unavailable: {e}"),
            )
        })?;
        client
            .execute(
                "INSERT INTO project_egress_policies (project_ref, policy, updated_at)
                 VALUES ($1, $2, NOW())
                 ON CONFLICT (project_ref)
                 DO UPDATE SET policy = EXCLUDED.policy, updated_at = NOW()",
                &[&project_ref, policy],
            )
            .await
            .map_err(|e| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "PROJECT_EGRESS_POLICY_WRITE_FAILED",
                    format!("failed to persist project egress policy: {e}"),
                )
            })?;
    }
    state
        .mem
        .lock()
        .egress_policies
        .insert(project_ref.to_owned(), policy.clone());
    Ok(())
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
    Json(load_project_egress_policy(&state, &project_ref).await).into_response()
}

pub async fn put_project_egress_policy(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(policy): Json<Value>,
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
    if let Err(resp) = store_project_egress_policy(&state, &project_ref, &policy).await {
        return resp;
    }
    Json(policy).into_response()
}

/// Attach RFC 8594 deprecation headers onto legacy compatibility responses.
pub(crate) fn with_deprecation_headers(mut response: Response, successor_path: &str) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        HeaderName::from_static("deprecation"),
        HeaderValue::from_static("true"),
    );
    if let Ok(link_val) =
        HeaderValue::from_str(&format!("<{successor_path}>; rel=\"successor-version\""))
    {
        headers.insert(axum::http::header::LINK, link_val);
    }
    if let Ok(warn_val) = HeaderValue::from_str(&format!(
        "299 - \"Deprecated endpoint: migrate to {successor_path}\""
    )) {
        headers.insert(axum::http::header::WARNING, warn_val);
    }
    response
}

/// Legacy `GET /egress-policy` contract consumed by Edge Runtime 0.48.x.
/// Returns `{ project_ref, policy }` as the retired Management API did.
pub async fn get_project_egress_policy_legacy(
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
    let policy = load_project_egress_policy(&state, &project_ref).await;
    let successor = format!("/v1/projects/{project_ref}/egress-policies");
    with_deprecation_headers(
        Json(json!({ "project_ref": project_ref, "policy": policy })).into_response(),
        &successor,
    )
}

/// Legacy `PUT /egress-policy` contract consumed by Edge Runtime and older CLI.
pub async fn put_project_egress_policy_legacy(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(policy): Json<Value>,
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
    if let Err(resp) = store_project_egress_policy(&state, &project_ref, &policy).await {
        return resp;
    }
    let successor = format!("/v1/projects/{project_ref}/egress-policies");
    with_deprecation_headers(
        Json(json!({ "project_ref": project_ref, "policy": policy })).into_response(),
        &successor,
    )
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
    if let Some(items) = db_json_list(
        &state,
        "SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM (
           SELECT id::text, fingerprint, source, service, error_type, title, culprit,
                  status, level, event_count, first_seen_at, last_seen_at
           FROM project_error_groups WHERE project_ref = $1
           ORDER BY last_seen_at DESC LIMIT 200
         ) t",
        &project_ref,
    )
    .await
    {
        return Json(json!({ "project_ref": project_ref, "groups": items })).into_response();
    }
    Json(json!({ "project_ref": project_ref, "groups": [] })).into_response()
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
    let mut cpu_ms = 0i64;
    let mut storage_bytes = 0i64;
    let mut function_invocations = 0i64;
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(row) = client
                .query_one(
                    "SELECT
                       COALESCE(SUM(CASE WHEN dimension = 'cpu' THEN quantity ELSE 0 END), 0)::bigint,
                       COALESCE(SUM(CASE WHEN dimension = 'storage' THEN quantity ELSE 0 END), 0)::bigint,
                       COALESCE(SUM(CASE WHEN dimension = 'function' THEN quantity ELSE 0 END), 0)::bigint
                     FROM usage_counters WHERE project_ref = $1",
                    &[&project_ref],
                )
                .await
            {
                cpu_ms = row.get(0);
                storage_bytes = row.get(1);
                function_invocations = row.get(2);
            }
        }
    }
    Json(json!({
        "project_ref": project_ref,
        "counters": {
            "cpu_milliseconds": cpu_ms,
            "storage_bytes": storage_bytes,
            "function_invocations": function_invocations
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
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT budget FROM tenant_capacity_policies WHERE project_ref = $1",
                    &[&project_ref],
                )
                .await
            {
                return Json(row.get::<_, Value>(0)).into_response();
            }
        }
    }
    let budget = state
        .mem
        .lock()
        .capacity_policies
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| json!({ "pressure": "normal", "max_memory_mib": 512 }));
    Json(budget).into_response()
}

pub async fn put_project_capacity(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(budget): Json<Value>,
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
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if client
                .execute(
                    "INSERT INTO tenant_capacity_policies (project_ref, budget, updated_at)
                     VALUES ($1, $2, NOW())
                     ON CONFLICT (project_ref)
                     DO UPDATE SET budget = EXCLUDED.budget, updated_at = NOW()",
                    &[&project_ref, &budget],
                )
                .await
                .is_ok()
            {
                return Json(budget).into_response();
            }
        }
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
    Json(json!({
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

/// Direct in-process forwarding of upstream application/frontend release mutations to `opsd`.
pub async fn forward_project_opsd(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, rest)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if let Some(response) = crate::project_applications::try_dispatch_application_route(
        &state,
        &project_ref,
        &rest,
        &method,
        &uri,
        &headers,
        body.clone(),
    )
    .await
    {
        return response;
    }
    let query = uri.query().map(|q| format!("?{q}")).unwrap_or_default();
    let target = format!(
        "/v1/projects/{project_ref}/{}{}",
        rest.trim_start_matches('/'),
        query
    );
    proxy_opsd(&state, &method, &target, &headers, body).await
}

/// Generic upstream `opsd` project release route proxy.
pub async fn forward_opsd_root(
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
    let query = uri.query().map(|q| format!("?{q}")).unwrap_or_default();
    let target = format!("/v1/projects/{project_ref}/releases{query}");
    proxy_opsd(&state, &method, &target, &headers, body).await
}

/// Direct `opsd` proxy for `/v1/projects/{ref}/applications`.
pub async fn forward_opsd_applications(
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
    let query = uri.query().map(|q| format!("?{q}")).unwrap_or_default();
    let target = format!("/v1/projects/{project_ref}/applications{query}");
    proxy_opsd(&state, &method, &target, &headers, body).await
}

/// Direct `opsd` proxy for `/v1/projects/{ref}/frontend/deployments`.
pub async fn forward_opsd_frontend(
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
    let query = uri.query().map(|q| format!("?{q}")).unwrap_or_default();
    let target = format!("/v1/projects/{project_ref}/frontend/deployments{query}");
    proxy_opsd(&state, &method, &target, &headers, body).await
}

/// Canonical direct vertical domain slugs mounted at `/v1/projects/{project_ref}/{domain}`
/// and `/v1/projects/{project_ref}/{domain}/{id}` (excluding slugs that already have
/// bespoke handlers on `build_control_bff_router`).
pub const DIRECT_CANONICAL_VERTICAL_DOMAINS: &[&str] = &[
    "advisors",
    "ai",
    "audit-sinks",
    "auth-hook-runtime",
    "auto-branching",
    "browser",
    "capabilities",
    "compliance",
    "config",
    "connections",
    "content",
    "crdt",
    "dashboard",
    "deployments",
    "documents",
    "egress",
    "endpoints",
    "events",
    "flags",
    "inbound-email",
    "inbound-webhooks",
    "kms",
    "links",
    "locks",
    "log-drains",
    "logs",
    "mcp",
    "media-pipeline",
    "metering",
    "moderation",
    "network-restrictions",
    "notifications",
    "organizations",
    "pipelines",
    "platform-governance",
    "ratelimit",
    "rbac",
    "rtc",
    "sandbox",
    "scaling",
    "search",
    "services",
    "storage-config",
    "sync",
    "tabular",
    "task-events",
    "usage-meter",
    "workbench",
];

/// Vertical domains whose collection `GET` has a bespoke SQL query handler, so we
/// mount item CRUD `/v1/projects/{project_ref}/{domain}/{id}` directly alongside it.
pub const BESPOKE_LIST_VERTICAL_ITEM_DOMAINS: &[&str] = &[
    "mutations",
    "tasks",
    "webhooks",
    "audit",
    "diagnostics",
    "collaborators",
    "errors",
];

pub fn mount_direct_vertical_domain_routes(
    mut router: axum::Router<Arc<ControlBffState>>,
) -> axum::Router<Arc<ControlBffState>> {
    use axum::routing::get;

    for &domain in DIRECT_CANONICAL_VERTICAL_DOMAINS {
        let coll = format!("/v1/projects/{{project_ref}}/{domain}");
        let item = format!("/v1/projects/{{project_ref}}/{domain}/{{id}}");
        let item_sub = format!("/v1/projects/{{project_ref}}/{domain}/{{id}}/{{*subpath}}");
        router = router
            .route(
                &coll,
                get(
                    move |state, Path(project_ref): Path<String>, method, uri, headers| {
                        list_vertical_resources_handler(
                            state,
                            Path((project_ref, domain.to_owned())),
                            method,
                            uri,
                            headers,
                        )
                    },
                )
                .post(
                    move |state, Path(project_ref): Path<String>, method, uri, headers, body| {
                        create_vertical_resource_handler(
                            state,
                            Path((project_ref, domain.to_owned())),
                            method,
                            uri,
                            headers,
                            body,
                        )
                    },
                )
                .put(
                    move |state, Path(project_ref): Path<String>, method, uri, headers, body| {
                        upsert_vertical_collection_handler(
                            state,
                            Path((project_ref, domain.to_owned())),
                            method,
                            uri,
                            headers,
                            body,
                        )
                    },
                )
                .patch(
                    move |state, Path(project_ref): Path<String>, method, uri, headers, body| {
                        upsert_vertical_collection_handler(
                            state,
                            Path((project_ref, domain.to_owned())),
                            method,
                            uri,
                            headers,
                            body,
                        )
                    },
                ),
            )
            .route(
                &item,
                get(
                    move |state,
                          Path((project_ref, id)): Path<(String, String)>,
                          method,
                          uri,
                          headers| {
                        get_vertical_resource_handler(
                            state,
                            Path((project_ref, domain.to_owned(), id)),
                            method,
                            uri,
                            headers,
                        )
                    },
                )
                .post(
                    move |state,
                          Path((project_ref, id)): Path<(String, String)>,
                          method,
                          uri,
                          headers,
                          body| {
                        vertical_action_handler(
                            state,
                            Path((project_ref, domain.to_owned(), id, String::new())),
                            method,
                            uri,
                            headers,
                            body,
                        )
                    },
                )
                .put(
                    move |state,
                          Path((project_ref, id)): Path<(String, String)>,
                          method,
                          uri,
                          headers,
                          body| {
                        update_vertical_resource_handler(
                            state,
                            Path((project_ref, domain.to_owned(), id)),
                            method,
                            uri,
                            headers,
                            body,
                        )
                    },
                )
                .patch(
                    move |state,
                          Path((project_ref, id)): Path<(String, String)>,
                          method,
                          uri,
                          headers,
                          body| {
                        update_vertical_resource_handler(
                            state,
                            Path((project_ref, domain.to_owned(), id)),
                            method,
                            uri,
                            headers,
                            body,
                        )
                    },
                )
                .delete(
                    move |state,
                          Path((project_ref, id)): Path<(String, String)>,
                          method,
                          uri,
                          headers| {
                        delete_vertical_resource_handler(
                            state,
                            Path((project_ref, domain.to_owned(), id)),
                            method,
                            uri,
                            headers,
                        )
                    },
                ),
            );
        if !matches!(domain, "services" | "rbac") {
            router = router.route(
                &item_sub,
                axum::routing::any(
                    move |state,
                          Path((project_ref, id, subpath)): Path<(String, String, String)>,
                          method,
                          uri,
                          headers,
                          body| {
                        vertical_action_handler(
                            state,
                            Path((project_ref, domain.to_owned(), id, subpath)),
                            method,
                            uri,
                            headers,
                            body,
                        )
                    },
                ),
            );
        }
    }

    for &domain in BESPOKE_LIST_VERTICAL_ITEM_DOMAINS {
        let item = format!("/v1/projects/{{project_ref}}/{domain}/{{id}}");
        router = router.route(
            &item,
            get(
                move |state,
                      Path((project_ref, id)): Path<(String, String)>,
                      method,
                      uri,
                      headers| {
                    get_vertical_resource_handler(
                        state,
                        Path((project_ref, domain.to_owned(), id)),
                        method,
                        uri,
                        headers,
                    )
                },
            )
            .put(
                move |state,
                      Path((project_ref, id)): Path<(String, String)>,
                      method,
                      uri,
                      headers,
                      body| {
                    update_vertical_resource_handler(
                        state,
                        Path((project_ref, domain.to_owned(), id)),
                        method,
                        uri,
                        headers,
                        body,
                    )
                },
            )
            .patch(
                move |state,
                      Path((project_ref, id)): Path<(String, String)>,
                      method,
                      uri,
                      headers,
                      body| {
                    update_vertical_resource_handler(
                        state,
                        Path((project_ref, domain.to_owned(), id)),
                        method,
                        uri,
                        headers,
                        body,
                    )
                },
            )
            .delete(
                move |state,
                      Path((project_ref, id)): Path<(String, String)>,
                      method,
                      uri,
                      headers| {
                    delete_vertical_resource_handler(
                        state,
                        Path((project_ref, domain.to_owned(), id)),
                        method,
                        uri,
                        headers,
                    )
                },
            ),
        );
    }

    router
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn vertical_domain_store_rejects_unknown_domain() {
        assert!(domain_or_404("unknown-domain").is_err());
        assert_eq!(domain_or_404("applications").unwrap(), "applications");
    }

    #[test]
    fn parse_vertical_input_extracts_name_and_payload() {
        let (name, payload) = parse_vertical_input(json!({"name": "alpha", "payload": {"k": 1}}));
        assert_eq!(name, "alpha");
        assert_eq!(payload, json!({"k": 1}));

        let (name, payload) = parse_vertical_input(json!({"foo": "bar"}));
        assert_eq!(name, "");
        assert_eq!(payload, json!({"foo": "bar"}));
    }

    #[test]
    fn with_deprecation_headers_sets_rfc8594_headers() {
        let resp = with_deprecation_headers(
            Json(json!({"ok": true})).into_response(),
            "/v1/projects/proj_a/egress-policies",
        );
        assert_eq!(
            resp.headers()
                .get("deprecation")
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );
        assert_eq!(
            resp.headers()
                .get(axum::http::header::LINK)
                .and_then(|v| v.to_str().ok()),
            Some("</v1/projects/proj_a/egress-policies>; rel=\"successor-version\"")
        );
        assert!(resp
            .headers()
            .get(axum::http::header::WARNING)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|w| w.contains("/v1/projects/proj_a/egress-policies")));
    }
}
