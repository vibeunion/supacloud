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

pub fn notify_pgmq_mesh_wake(
    state: &ControlBffState,
    project_ref: &str,
    queue_name: &str,
    preferred_region_override: Option<&str>,
) -> usize {
    use supacloud_runtime_core::cluster_mesh::{normalize_region_tag, MeshChannel};

    let Some(ref mesh) = state.cluster_mesh else {
        return 0;
    };
    if mesh.peer_count() == 0 {
        return 0;
    }
    let preferred_region = preferred_region_override
        .and_then(normalize_region_tag)
        .or_else(|| {
            state
                .mem
                .lock()
                .projects
                .get(project_ref)
                .and_then(|p| normalize_region_tag(&p.region))
        })
        .or_else(|| mesh.region().map(str::to_owned))
        .filter(|r| r != "local");

    let Ok(bytes) = serde_json::to_vec(&json!({
        "projectRef": project_ref,
        "queueName": queue_name,
        "preferredRegion": preferred_region,
    })) else {
        return 0;
    };
    mesh.broadcast_to_role_prefer_region(
        "worker-supervisor",
        preferred_region.as_deref(),
        MeshChannel::PgmqWake,
        Some(project_ref),
        queue_name,
        bytes,
    )
}

pub async fn task_action_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, task_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    use supacloud_runtime_core::cluster_mesh::{normalize_region_tag, MeshChannel};

    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let is_cancel = uri.path().ends_with("/cancel");
    let action = if is_cancel { "cancelled" } else { "queued" };
    if !is_cancel {
        let budget = if let Some(pool) = state.meta_pool.as_ref() {
            if let Ok(client) = pool.inner().get().await {
                client
                    .query_opt(
                        "SELECT budget FROM public.tenant_capacity_policies WHERE project_ref = $1 LIMIT 1",
                        &[&project_ref],
                    )
                    .await
                    .ok()
                    .flatten()
                    .and_then(|r| r.try_get::<_, Value>(0).ok())
            } else {
                None
            }
        } else {
            state
                .mem
                .lock()
                .capacity_policies
                .get(&project_ref)
                .cloned()
        };
        if budget
            .as_ref()
            .and_then(|b| b.get("pressure"))
            .and_then(Value::as_str)
            == Some("exhausted")
        {
            return json_error(
                StatusCode::TOO_MANY_REQUESTS,
                "CAPACITY_EXHAUSTED",
                "Project capacity budget is exhausted",
            );
        }
    }
    let mut preferred_region = headers
        .get("x-supacloud-preferred-region")
        .and_then(|v| v.to_str().ok())
        .and_then(normalize_region_tag)
        .or_else(|| {
            state
                .mem
                .lock()
                .projects
                .get(&project_ref)
                .and_then(|p| normalize_region_tag(&p.region))
        });

    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(uid) = Uuid::parse_str(&task_id) {
                if is_cancel {
                    let _ = client
                        .execute(
                            "UPDATE public.project_tasks
                             SET status = CASE WHEN status IN ('pending', 'retry_scheduled') THEN 'cancelled' ELSE status END,
                                 cancel_requested_at = COALESCE(cancel_requested_at, clock_timestamp()),
                                 cancellation_reason = COALESCE(cancellation_reason, 'Cancelled by user'),
                                 updated_at = clock_timestamp()
                             WHERE project_ref = $1 AND id = $2",
                            &[&project_ref, &uid],
                        )
                        .await;
                } else {
                    if let Ok(Some(row)) = client
                        .query_opt(
                            "UPDATE public.project_tasks
                             SET status = 'pending',
                                 scheduled_for = clock_timestamp(),
                                 lease_until = NULL,
                                 cancel_requested_at = NULL,
                                 updated_at = clock_timestamp()
                             WHERE project_ref = $1 AND id = $2
                             RETURNING preferred_region",
                            &[&project_ref, &uid],
                        )
                        .await
                    {
                        if let Some(db_reg) = row
                            .get::<_, Option<String>>(0)
                            .as_deref()
                            .and_then(normalize_region_tag)
                        {
                            preferred_region = Some(db_reg);
                        }
                        let obs_id = format!("task-retry:{task_id}:{}", Uuid::new_v4());
                        let receipt_id = supacloud_meta_db::crypto::sha256_hex(&format!(
                            "{project_ref}:function:{obs_id}"
                        ));
                        let _ = client
                            .execute(
                                "WITH ins AS (
                                   INSERT INTO public.usage_receipts
                                     (receipt_id, project_ref, dimension, unit, quantity, observed_at, observation_id, subject)
                                   VALUES ($1, $2, 'function', 'function_invocations', 1, NOW(), $3, 'task-retry')
                                   ON CONFLICT (project_ref, observation_id) DO NOTHING
                                   RETURNING project_ref, dimension, unit, quantity, date_trunc('hour', observed_at) AS win
                                 )
                                 INSERT INTO public.usage_counters (project_ref, dimension, unit, window_start, quantity, receipt_count)
                                 SELECT project_ref, dimension, unit, win, quantity, 1 FROM ins
                                 ON CONFLICT (project_ref, dimension, window_start)
                                 DO UPDATE SET
                                   quantity = public.usage_counters.quantity + EXCLUDED.quantity,
                                   receipt_count = public.usage_counters.receipt_count + 1",
                                &[&receipt_id, &project_ref, &obs_id],
                            )
                            .await;
                    }
                }
            }
        }
    }

    let mesh_peers_notified = if let Some(ref mesh) = state.cluster_mesh {
        if is_cancel {
            let wire = json!({ "task_id": task_id });
            serde_json::to_vec(&wire).map_or(0, |bytes| {
                mesh.broadcast(MeshChannel::TaskCancel, Some(&project_ref), &task_id, bytes)
            })
        } else {
            let pref = preferred_region
                .clone()
                .or_else(|| mesh.region().map(str::to_owned))
                .filter(|r| r != "local");
            let wire = json!({
                "id": task_id,
                "project_ref": project_ref,
                "preferred_region": pref,
            });
            serde_json::to_vec(&wire).map_or(0, |bytes| {
                mesh.broadcast_to_role_prefer_region(
                    "worker-supervisor",
                    pref.as_deref(),
                    MeshChannel::TaskWake,
                    Some(&project_ref),
                    &task_id,
                    bytes,
                )
            })
        }
    } else {
        0
    };

    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "id": task_id,
        "task_id": task_id,
        "status": action,
        "mesh_peers_notified": mesh_peers_notified,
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };
    use supacloud_runtime_core::cluster_mesh::{MeshChannel, PeerMeshNode};

    #[tokio::test]
    async fn task_actions_and_pgmq_enqueue_relay_role_scoped_regional_mesh_frames() {
        let secret = b"wave15-control-bff-mesh-secret32";
        let bff_mesh = PeerMeshNode::new_with_region(
            "bff-sg-1",
            "control-bff",
            "10.0.0.1:9440",
            Some("ap-southeast-1"),
            secret,
        );
        let wk_sg = PeerMeshNode::new_with_region(
            "wk-sg-1",
            "worker-supervisor",
            "10.0.0.2:9443",
            Some("ap-southeast-1"),
            secret,
        );
        let wk_eu = PeerMeshNode::new_with_region(
            "wk-eu-1",
            "worker-supervisor",
            "10.0.1.2:9443",
            Some("eu-central-1"),
            secret,
        );
        PeerMeshNode::connect_duplex_pair(&bff_mesh, &wk_sg);
        PeerMeshNode::connect_duplex_pair(&bff_mesh, &wk_eu);

        let mut sg_rx = wk_sg.subscribe();
        let mut eu_rx = wk_eu.subscribe();

        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "secret-pw",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-tok-wave15".into()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let state = Arc::new(
            ControlBffState::new(
                auth,
                None,
                Arc::new(MemoryAuditSink::default()),
                "0123456789abcdef0123456789abcdef",
                "supacloud-edge-supervisor",
                format!("{}://127.0.0.1:8080", "http"),
                format!("{}://127.0.0.1:8081", "http"),
            )
            .with_master_token(Some("master-tok-wave15".into()))
            .with_cluster_mesh(Some(bff_mesh)),
        );

        // 1. PGMQ wake targeting eu-central-1 wakes ONLY wk_eu
        let notified =
            notify_pgmq_mesh_wake(&state, "proj_eu", "scw_eu_orders", Some("EU-Central-1"));
        assert_eq!(notified, 1);
        let pgmq_env = tokio::time::timeout(Duration::from_millis(500), eu_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pgmq_env.channel, MeshChannel::PgmqWake);
        assert_eq!(pgmq_env.topic, "scw_eu_orders");
        assert!(sg_rx.try_recv().is_err());

        // 2. Task cancel broadcasts cluster-wide to BOTH worker-supervisors
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "Bearer master-tok-wave15".parse().unwrap());
        let cancel_resp = task_action_handler(
            State(Arc::clone(&state)),
            Path((
                "proj_eu".to_owned(),
                "11111111-2222-3333-4444-555555555555".to_owned(),
            )),
            Method::POST,
            "/v1/projects/proj_eu/tasks/11111111-2222-3333-4444-555555555555/cancel"
                .parse()
                .unwrap(),
            headers.clone(),
        )
        .await;
        assert_eq!(cancel_resp.status(), StatusCode::OK);
        let sg_cancel = tokio::time::timeout(Duration::from_millis(500), sg_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let eu_cancel = tokio::time::timeout(Duration::from_millis(500), eu_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(sg_cancel.channel, MeshChannel::TaskCancel);
        assert_eq!(eu_cancel.channel, MeshChannel::TaskCancel);
    }
}
