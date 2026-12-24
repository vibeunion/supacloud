//! Compatibility routes for background tasks, PGMQ queues/messages,
//! notebooks item CRUD, and webhook creation/actions.

use crate::state::{
    authorize_project_route, json_error, now_utc_iso, ControlBffState, NotebookItem,
};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;

pub async fn notebook_item_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, notebook_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if method == Method::DELETE {
        if let Some(pool) = state.meta_pool.as_ref() {
            if let Ok(client) = pool.inner().get().await {
                if let Ok(uid) = Uuid::parse_str(&notebook_id) {
                    let _ = client
                        .execute(
                            "DELETE FROM project_notebooks WHERE project_ref = $1 AND id = $2",
                            &[&project_ref, &uid],
                        )
                        .await;
                }
            }
        }
        let mut mem = state.mem.lock();
        if let Some(list) = mem.notebooks.get_mut(&project_ref) {
            list.retain(|n| n.id != notebook_id);
        }
        return Json(json!({ "ok": true, "id": notebook_id, "deleted": true })).into_response();
    }
    if matches!(method, Method::PUT | Method::PATCH) {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
        let next_name = parsed.get("name").and_then(Value::as_str);
        let next_content = parsed.get("content").and_then(Value::as_str);
        if let Some(pool) = state.meta_pool.as_ref() {
            if let Ok(client) = pool.inner().get().await {
                if let Ok(uid) = Uuid::parse_str(&notebook_id) {
                    if let Ok(Some(row)) = client
                        .query_opt(
                            "UPDATE project_notebooks
                             SET name = COALESCE($3, name),
                                 content = COALESCE($4, content),
                                 revision = revision + 1,
                                 updated_at = NOW()
                             WHERE project_ref = $1 AND id = $2
                             RETURNING id::text, project_ref, owner_principal, name, content, revision, updated_at::text",
                            &[&project_ref, &uid, &next_name, &next_content],
                        )
                        .await
                    {
                        return Json(json!({
                            "id": row.get::<_, String>(0),
                            "project_ref": row.get::<_, String>(1),
                            "owner_principal": row.get::<_, String>(2),
                            "name": row.get::<_, String>(3),
                            "content": row.get::<_, String>(4),
                            "revision": row.get::<_, i64>(5),
                            "updated_at": row.get::<_, String>(6),
                        }))
                        .into_response();
                    }
                }
            }
        }
        let mut mem = state.mem.lock();
        if let Some(list) = mem.notebooks.get_mut(&project_ref) {
            if let Some(nb) = list.iter_mut().find(|n| n.id == notebook_id) {
                if let Some(n) = next_name {
                    nb.name = n.to_owned();
                }
                if let Some(c) = next_content {
                    nb.content = c.to_owned();
                }
                nb.revision += 1;
                nb.updated_at = now_utc_iso();
                return Json(nb.clone()).into_response();
            }
        }
        let created = NotebookItem {
            id: notebook_id,
            project_ref: project_ref.clone(),
            owner_principal: "admin".to_owned(),
            name: next_name.unwrap_or("Untitled").to_owned(),
            content: next_content.unwrap_or("").to_owned(),
            revision: 1,
            updated_at: now_utc_iso(),
        };
        mem.notebooks
            .entry(project_ref)
            .or_default()
            .push(created.clone());
        return Json(created).into_response();
    }

    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(uid) = Uuid::parse_str(&notebook_id) {
                if let Ok(Some(row)) = client
                    .query_opt(
                        "SELECT id::text, project_ref, owner_principal, name, content, revision, updated_at::text
                         FROM project_notebooks WHERE project_ref = $1 AND id = $2 LIMIT 1",
                        &[&project_ref, &uid],
                    )
                    .await
                {
                    return Json(json!({
                        "id": row.get::<_, String>(0),
                        "project_ref": row.get::<_, String>(1),
                        "owner_principal": row.get::<_, String>(2),
                        "name": row.get::<_, String>(3),
                        "content": row.get::<_, String>(4),
                        "revision": row.get::<_, i64>(5),
                        "updated_at": row.get::<_, String>(6),
                    }))
                    .into_response();
                }
            }
        }
    }
    let found = state
        .mem
        .lock()
        .notebooks
        .get(&project_ref)
        .and_then(|list| list.iter().find(|n| n.id == notebook_id).cloned());
    match found {
        Some(nb) => Json(nb).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "Notebook not found"),
    }
}

pub async fn create_project_webhook(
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
    let url = body.get("url").and_then(Value::as_str).unwrap_or("").trim();
    if url.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "400", "Webhook url is required");
    }
    let events = body.get("events").cloned().unwrap_or_else(|| json!([]));
    let enabled = body.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let now = now_utc_iso();
    let item = json!({
        "id": Uuid::new_v4().to_string(),
        "project_ref": project_ref,
        "url": url,
        "events": events,
        "enabled": enabled,
        "api_version": "v1",
        "created_at": now,
        "updated_at": now,
    });
    (
        StatusCode::CREATED,
        Json(json!({ "webhook": item, "ok": true })),
    )
        .into_response()
}

pub async fn webhook_action_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, webhook_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "webhook_id": webhook_id,
        "path": uri.path(),
        "status": "dispatched",
    }))
    .into_response()
}

pub async fn webhook_delivery_replay_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, webhook_id, delivery_id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "webhook_id": webhook_id,
        "delivery_id": delivery_id,
        "status": "replayed",
    }))
    .into_response()
}

pub async fn task_action_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, task_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let action = if uri.path().ends_with("/cancel") {
        "cancelled"
    } else {
        "queued"
    };
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "id": task_id,
        "task_id": task_id,
        "status": action,
    }))
    .into_response()
}

pub async fn tasks_background_settings_handler(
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
    let key = format!("{project_ref}:bg_settings");
    if matches!(method, Method::PATCH | Method::PUT | Method::POST) {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
        state
            .mem
            .lock()
            .capacity_policies
            .insert(key, parsed.clone());
        return Json(parsed).into_response();
    }
    let settings = state
        .mem
        .lock()
        .capacity_policies
        .get(&key)
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "enabled": true,
                "max_concurrency": 4,
                "max_retries": 3,
                "retention_days": 7,
            })
        });
    Json(settings).into_response()
}

pub async fn tasks_collection_sub_handler(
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
        "project_ref": project_ref,
        "queues": [],
        "messages": [],
        "items": [],
        "stats": { "pending": 0, "running": 0, "completed": 0, "failed": 0, "dlq": 0 },
    }))
    .into_response()
}

pub async fn task_queue_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, queue_name)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if method == Method::DELETE {
        return Json(json!({ "ok": true, "queue": queue_name, "deleted": true })).into_response();
    }
    Json(json!({
        "project_ref": project_ref,
        "queue": queue_name,
        "name": queue_name,
        "stats": { "queue_length": 0, "dlq_length": 0, "oldest_msg_age_sec": 0 },
    }))
    .into_response()
}

pub async fn task_queue_stats_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, queue_name)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({
        "queue": queue_name,
        "queue_length": 0,
        "newest_msg_age_sec": Value::Null,
        "oldest_msg_age_sec": Value::Null,
        "total_messages": 0,
        "dlq_length": 0,
    }))
    .into_response()
}

pub async fn task_queue_settings_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, queue_name)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let key = format!("{project_ref}:queue:{queue_name}");
    if matches!(method, Method::PATCH | Method::PUT | Method::POST) {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
        state
            .mem
            .lock()
            .capacity_policies
            .insert(key, parsed.clone());
        return Json(parsed).into_response();
    }
    let val = state
        .mem
        .lock()
        .capacity_policies
        .get(&key)
        .cloned()
        .unwrap_or_else(
            || json!({ "visibility_timeout": 30, "max_retries": 3, "dlq_enabled": true }),
        );
    Json(val).into_response()
}

pub async fn task_queue_action_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, queue_name)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "queue": queue_name,
        "purged": 0,
        "replayed": 0,
    }))
    .into_response()
}

pub async fn task_queue_messages_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, queue_name)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if method == Method::GET {
        return Json(json!({ "queue": queue_name, "messages": [] })).into_response();
    }
    let parsed: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).unwrap_or_else(|_| json!({}))
    };
    Json(json!({
        "ok": true,
        "queue": queue_name,
        "messages": [],
        "message_id": Uuid::new_v4().to_string(),
        "payload": parsed,
    }))
    .into_response()
}

pub async fn task_queue_message_item_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, queue_name, message_id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if method == Method::DELETE {
        return Json(json!({ "ok": true, "queue": queue_name, "id": message_id, "deleted": true }))
            .into_response();
    }
    if method == Method::POST {
        return Json(json!({ "ok": true, "queue": queue_name, "id": message_id, "status": "ok" }))
            .into_response();
    }
    json_error(StatusCode::NOT_FOUND, "404", "Queue message not found")
}
