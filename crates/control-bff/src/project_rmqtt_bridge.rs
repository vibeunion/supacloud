//! Pure-Rust `RMQTT` cluster integration for SupaCloud:
//! 1. `rmqtt-auth-http` authentication & Fail-Closed Topic ACL endpoints (`/internal/v1/rmqtt/{auth,acl}`)
//!    with `X-Cache: -1` active-connection caching.
//! 2. 5ms Tokio Micro-Batched `pgmq.send_batch` Ingression Bridge (`/internal/v1/rmqtt/webhook`)
//!    coalescing high-concurrency MQTT 5.0 QoS 1/2 publishes into single-RTT PG19 batch inserts.
//! 3. Stateless `@Job` Downlink MQTT 5.0 Publish proxy (`POST /v1/projects/{ref}/mqtt/publish`)
//!    forwarding tenant-scoped commands & MQTT 5.0 `user_properties` to `rmqtt-http-api`.

use crate::project_migrations::resolve_tenant_client;
use crate::project_mqtt_auth::{
    is_topic_authorized_for_project, parse_project_mqtt_username, verify_project_mqtt_login,
};
use crate::project_pgmq_queues::{
    apply_pgmq_high_throughput_storage_tuning, validate_public_pgmq_queue_name,
    InMemoryPgmqMessage, InMemoryPgmqQueue,
};
use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::OnceLock;
use std::time::Duration;
use subtle::ConstantTimeEq;
use supacloud_contracts::is_operational_project_ref;
use supacloud_runtime_core::security::system_time_to_ms;
use tokio::sync::{mpsc, oneshot};

const MICRO_BATCH_WINDOW_MS: u64 = 5;
const MICRO_BATCH_MAX_SIZE: usize = 500;

fn rmqtt_plain_reply(body: &'static str, cache_connection: bool) -> Response {
    let mut resp = (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        body,
    )
        .into_response();
    if cache_connection {
        resp.headers_mut()
            .insert("x-cache", HeaderValue::from_static("-1"));
    }
    resp
}

fn parse_rmqtt_params(uri: &Uri, headers: &HeaderMap, body: &Bytes) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(q) = uri.query() {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            map.insert(k.into_owned(), v.into_owned());
        }
    }
    if body.is_empty() {
        return map;
    }
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if content_type.contains("application/json") || body.first() == Some(&b'{') {
        if let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(body) {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    map.insert(k, s.to_owned());
                } else if !v.is_null() {
                    map.insert(k, v.to_string());
                }
            }
            return map;
        }
    }
    for (k, v) in url::form_urlencoded::parse(body.as_ref()) {
        map.insert(k.into_owned(), v.into_owned());
    }
    map
}

/// `POST /internal/v1/rmqtt/auth` — pure-Rust `RMQTT` `rmqtt-auth-http` authentication hook.
/// Returns `"allow"` (with `X-Cache: -1` active-connection caching, or `X-Superuser: true` for operator)
/// or `"deny"` (strict Fail-Closed; never yields `"ignore"`).
pub async fn rmqtt_http_auth_handler(
    State(state): State<Arc<ControlBffState>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let params = parse_rmqtt_params(&uri, &headers, &body);
    let username = params.get("username").map(String::as_str).unwrap_or("");
    let password = params.get("password").map(String::as_str).unwrap_or("");

    match verify_project_mqtt_login(&state, username, password) {
        Some(true) => {
            let mut resp = rmqtt_plain_reply("allow", true);
            resp.headers_mut()
                .insert("x-superuser", HeaderValue::from_static("true"));
            resp
        }
        Some(false) => rmqtt_plain_reply("allow", true),
        None => rmqtt_plain_reply("deny", false),
    }
}

/// `POST /internal/v1/rmqtt/acl` — pure-Rust `RMQTT` `rmqtt-auth-http` Topic ACL hook.
/// `RMQTT` passes `access` as `"1"` / `"subscribe"` (read) or `"2"` / `"publish"` (write)
/// and `topic` (e.g. `tenants/<project_ref>/jobs/<queue>`).
pub async fn rmqtt_http_acl_handler(
    State(state): State<Arc<ControlBffState>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let params = parse_rmqtt_params(&uri, &headers, &body);
    let username = params.get("username").map(String::as_str).unwrap_or("");
    let topic = params
        .get("topic")
        .or_else(|| params.get("routing_key"))
        .map(String::as_str)
        .unwrap_or("");
    let access = params
        .get("access")
        .or_else(|| params.get("permission"))
        .map(String::as_str)
        .unwrap_or("");

    if state
        .mqtt_config
        .operator_username
        .as_deref()
        .is_some_and(|op| op == username)
    {
        return rmqtt_plain_reply("allow", false);
    }
    let Some((project_ref, _)) = parse_project_mqtt_username(username) else {
        return rmqtt_plain_reply("deny", false);
    };
    if !is_topic_authorized_for_project(project_ref, topic) {
        return rmqtt_plain_reply("deny", false);
    }

    let is_write = matches!(
        access.trim().to_ascii_lowercase().as_str(),
        "2" | "publish" | "write" | "pubsub"
    );
    let is_read = matches!(
        access.trim().to_ascii_lowercase().as_str(),
        "1" | "subscribe" | "read" | "pubsub"
    );
    if !is_write && !is_read {
        return rmqtt_plain_reply("deny", false);
    }

    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let mem = state.mem.lock();
    if let Some(list) = mem.mqtt_credentials.get(project_ref) {
        let matching: Vec<_> = list
            .iter()
            .filter(|c| c.username == username && c.expires_at_ms.is_none_or(|exp| exp > now_ms))
            .collect();
        if !matching.is_empty() {
            let permitted = (is_write && matching.iter().any(|c| c.can_publish))
                || (is_read && matching.iter().any(|c| c.can_subscribe));
            return if permitted {
                // RMQTT supports X-Cache on publish ACLs (`is_write`), not subscription ACLs.
                rmqtt_plain_reply("allow", is_write && !is_read)
            } else {
                rmqtt_plain_reply("deny", false)
            };
        }
    }

    rmqtt_plain_reply("allow", is_write && !is_read)
}

// ── 5ms Tokio Micro-Batch Coalescer (`RMQTT` -> PG19 `pgmq.send_batch`) ──────

struct MicroBatchRequest {
    payload: Value,
    reply: oneshot::Sender<Result<String, String>>,
}

#[derive(Clone, Hash, PartialEq, Eq)]
struct BatchWorkerKey {
    state_ptr: usize,
    project_ref: String,
    queue_name: String,
}

static BATCH_WORKERS: OnceLock<Mutex<HashMap<BatchWorkerKey, mpsc::Sender<MicroBatchRequest>>>> =
    OnceLock::new();

fn worker_registry() -> &'static Mutex<HashMap<BatchWorkerKey, mpsc::Sender<MicroBatchRequest>>> {
    BATCH_WORKERS.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn flush_micro_batch(
    state: &Arc<ControlBffState>,
    project_ref: &str,
    queue_name: &str,
    batch: Vec<MicroBatchRequest>,
) {
    if batch.is_empty() {
        return;
    }
    let has_live_pg = state.meta_pool.is_some() && state.database_url.is_some();
    if has_live_pg {
        let client = match resolve_tenant_client(state, project_ref).await {
            Ok(c) => c,
            Err(_) => {
                for item in batch {
                    let _ = item
                        .reply
                        .send(Err("Failed resolving tenant PostgreSQL connection".into()));
                }
                return;
            }
        };
        let payloads: Vec<Value> = batch.iter().map(|r| r.payload.clone()).collect();
        let sleep_sec: i32 = 0;
        let query_res = client
            .query(
                "SELECT msg_id::text FROM pgmq_public.send_batch($1, $2, $3) AS msg_id",
                &[&queue_name, &payloads, &sleep_sec],
            )
            .await;

        match query_res {
            Ok(rows) if rows.len() == batch.len() => {
                for (req, row) in batch.into_iter().zip(rows) {
                    let msg_id: String = row.get(0);
                    let _ = req.reply.send(Ok(msg_id));
                }
                return;
            }
            Ok(_) => {
                for req in batch {
                    let _ = req
                        .reply
                        .send(Err("PGMQ send_batch returned mismatched row count".into()));
                }
                return;
            }
            Err(first_err) => {
                // Auto-create high-throughput queue + aggressive autovacuum on first MQTT publish if missing
                let _ = client
                    .batch_execute("CREATE EXTENSION IF NOT EXISTS pgmq;")
                    .await;
                let _ = client
                    .execute("SELECT pgmq.create($1)", &[&queue_name])
                    .await;
                apply_pgmq_high_throughput_storage_tuning(&client, queue_name).await;
                match client
                    .query(
                        "SELECT msg_id::text FROM pgmq_public.send_batch($1, $2, $3) AS msg_id",
                        &[&queue_name, &payloads, &sleep_sec],
                    )
                    .await
                {
                    Ok(rows) if rows.len() == batch.len() => {
                        for (req, row) in batch.into_iter().zip(rows) {
                            let msg_id: String = row.get(0);
                            let _ = req.reply.send(Ok(msg_id));
                        }
                    }
                    _ => {
                        let msg = format!("PGMQ send_batch failed: {first_err}");
                        for req in batch {
                            let _ = req.reply.send(Err(msg.clone()));
                        }
                    }
                }
                return;
            }
        }
    }

    // Deterministic in-memory fallback (single lock acquisition amortizes the entire 5ms batch)
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let ids: Vec<String> = {
        let mut mem = state.mem.lock();
        let q = mem
            .pgmq_queues
            .entry((project_ref.to_owned(), queue_name.to_owned()))
            .or_insert_with(|| InMemoryPgmqQueue::new(queue_name.to_owned(), false));
        let mut out = Vec::with_capacity(batch.len());
        for req in &batch {
            let id = q.next_msg_id;
            q.next_msg_id += 1;
            q.active.push(InMemoryPgmqMessage {
                msg_id: id,
                read_ct: 0,
                enqueued_at_ms: now_ms,
                vt_ms: now_ms,
                message: req.payload.clone(),
                last_error: None,
                dead_letter: false,
            });
            out.push(id.to_string());
        }
        out
    };
    for (req, id) in batch.into_iter().zip(ids) {
        let _ = req.reply.send(Ok(id));
    }
}

async fn enqueue_via_micro_batch(
    state: Arc<ControlBffState>,
    project_ref: String,
    queue_name: String,
    payload: Value,
) -> Result<String, String> {
    let key = BatchWorkerKey {
        state_ptr: Arc::as_ptr(&state) as usize,
        project_ref: project_ref.clone(),
        queue_name: queue_name.clone(),
    };
    let sender = {
        let mut reg = worker_registry().lock();
        if let Some(existing) = reg.get(&key).filter(|tx| !tx.is_closed()) {
            existing.clone()
        } else {
            let (tx, mut rx) = mpsc::channel::<MicroBatchRequest>(MICRO_BATCH_MAX_SIZE * 4);
            let worker_state = state.clone();
            let worker_proj = project_ref.clone();
            let worker_queue = queue_name.clone();
            let worker_key = key.clone();
            tokio::spawn(async move {
                loop {
                    let Some(first) = rx.recv().await else {
                        break;
                    };
                    let mut batch = Vec::with_capacity(64);
                    batch.push(first);
                    let deadline =
                        tokio::time::Instant::now() + Duration::from_millis(MICRO_BATCH_WINDOW_MS);
                    while batch.len() < MICRO_BATCH_MAX_SIZE {
                        match tokio::time::timeout_at(deadline, rx.recv()).await {
                            Ok(Some(next)) => batch.push(next),
                            Ok(None) | Err(_) => break,
                        }
                    }
                    flush_micro_batch(&worker_state, &worker_proj, &worker_queue, batch).await;
                    // Reap idle worker channel when no further messages remain queued
                    if rx.is_empty() {
                        let mut reg = worker_registry().lock();
                        if rx.is_empty() {
                            reg.remove(&worker_key);
                            break;
                        }
                    }
                }
            });
            reg.insert(key, tx.clone());
            tx
        }
    };

    let (reply_tx, reply_rx) = oneshot::channel();
    if sender
        .send(MicroBatchRequest {
            payload,
            reply: reply_tx,
        })
        .await
        .is_err()
    {
        // Worker exited right on idle boundary; flush inline cleanly
        let (retry_tx, retry_rx) = oneshot::channel();
        flush_micro_batch(
            &state,
            &project_ref,
            &queue_name,
            vec![MicroBatchRequest {
                payload: json!({}),
                reply: retry_tx,
            }],
        )
        .await;
        return retry_rx
            .await
            .map_err(|_| "Micro-batch channel closed".to_owned())?;
    }
    reply_rx
        .await
        .map_err(|_| "Micro-batch flush worker dropped".to_owned())?
}

/// Parses `tenants/<project_ref>/jobs/<queue_name>[/<subtopic>...]` or
/// `tenants/<project_ref>/queues/<queue_name>[/<subtopic>...]`.
pub fn parse_rmqtt_job_topic(topic: &str) -> Option<(&str, &str, Option<&str>)> {
    let trimmed = topic.trim();
    let rest = trimmed.strip_prefix("tenants/")?;
    let (project_ref, after_proj) = rest.split_once('/')?;
    if !is_operational_project_ref(project_ref) {
        return None;
    }
    let after_kind = after_proj
        .strip_prefix("jobs/")
        .or_else(|| after_proj.strip_prefix("queues/"))?;
    let (queue_name, subtopic) = match after_kind.split_once('/') {
        Some((q, tail)) if !tail.is_empty() => (q, Some(tail)),
        Some((q, _)) => (q, None),
        None => (after_kind, None),
    };
    validate_public_pgmq_queue_name(queue_name).ok()?;
    Some((project_ref, queue_name, subtopic))
}

fn verify_rmqtt_webhook_token(headers: &HeaderMap) -> Result<(), Response> {
    let Ok(expected) = std::env::var("RMQTT_WEBHOOK_INTERNAL_TOKEN") else {
        return Ok(());
    };
    let expected = expected.trim();
    if expected.is_empty() {
        return Ok(());
    }
    let supplied = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .or_else(|| {
            headers
                .get("x-supacloud-internal-token")
                .and_then(|v| v.to_str().ok())
        })
        .unwrap_or("")
        .trim();
    if supplied.as_bytes().ct_eq(expected.as_bytes()).into() {
        Ok(())
    } else {
        Err(json_error(
            StatusCode::UNAUTHORIZED,
            "RMQTT_WEBHOOK_UNAUTHORIZED",
            "Invalid or missing RMQTT internal webhook token",
        ))
    }
}

/// `POST /internal/v1/rmqtt/webhook` — ingests `rmqtt-web-hook` `message_publish` events
/// and coalesces `tenants/{project_ref}/jobs/{queue_name}` messages into 5ms `pgmq.send_batch` flushes.
pub async fn rmqtt_webhook_ingress_handler(
    State(state): State<Arc<ControlBffState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = verify_rmqtt_webhook_token(&headers) {
        return resp;
    }
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "Invalid JSON body from rmqtt-web-hook",
            )
        }
    };
    let action = parsed
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("message_publish");
    if action != "message_publish" {
        return Json(json!({ "ok": true, "ignored": true, "action": action })).into_response();
    }

    let topic = parsed.get("topic").and_then(Value::as_str).unwrap_or("");
    let Some((project_ref, queue_name, subtopic)) = parse_rmqtt_job_topic(topic) else {
        // Non-job MQTT topics stay in RMQTT memory fan-out and are acknowledged as no-op
        return Json(json!({ "ok": true, "queued": false, "reason": "non_job_topic" }))
            .into_response();
    };

    let raw_payload = parsed.get("payload").cloned().unwrap_or(Value::Null);
    let decoded_body = match &raw_payload {
        Value::String(s) => {
            serde_json::from_str::<Value>(s).unwrap_or_else(|_| Value::String(s.clone()))
        }
        other => other.clone(),
    };
    let envelope = json!({
        "source": "rmqtt",
        "topic": topic,
        "subtopic": subtopic,
        "client_id": parsed.get("from_clientid").or_else(|| parsed.get("clientid")).cloned().unwrap_or(Value::Null),
        "username": parsed.get("from_username").or_else(|| parsed.get("username")).cloned().unwrap_or(Value::Null),
        "qos": parsed.get("qos").cloned().unwrap_or_else(|| json!(1)),
        "retain": parsed.get("retain").cloned().unwrap_or(Value::Bool(false)),
        "user_properties": parsed.get("user_properties").or_else(|| parsed.pointer("/properties/user_properties")).cloned().unwrap_or_else(|| json!({})),
        "ts": parsed.get("ts").cloned().unwrap_or_else(|| json!(system_time_to_ms(std::time::SystemTime::now()))),
        "data": decoded_body,
    });

    match enqueue_via_micro_batch(
        state,
        project_ref.to_owned(),
        queue_name.to_owned(),
        envelope,
    )
    .await
    {
        Ok(msg_id) => Json(json!({
            "ok": true,
            "queued": true,
            "project_ref": project_ref,
            "queue_name": queue_name,
            "msg_id": msg_id,
        }))
        .into_response(),
        Err(err) => json_error(StatusCode::BAD_GATEWAY, "RMQTT_PGMQ_INGRESS_FAILED", err),
    }
}

/// `POST /v1/projects/{project_ref}/mqtt/publish` — stateless downlink MQTT 5.0 publish API
/// called by `@Job` workers to push commands/events back to IoT devices via `rmqtt-http-api`
/// (`POST /api/v1/mqtt/publish`), strictly enforcing `tenants/{project_ref}/...` Topic ACL.
pub async fn project_mqtt_downlink_publish_handler(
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
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "Invalid JSON body for MQTT downlink publish",
            )
        }
    };
    let Some(raw_topic) = parsed.get("topic").and_then(Value::as_str) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "MQTT_TOPIC_REQUIRED",
            "MQTT publish payload requires a string 'topic'",
        );
    };
    let normalized_topic = if raw_topic.starts_with(&format!("tenants/{project_ref}/"))
        || raw_topic == format!("tenants/{project_ref}")
    {
        raw_topic.to_owned()
    } else if !raw_topic.starts_with("tenants/") && !raw_topic.starts_with("tenants.") {
        format!(
            "tenants/{project_ref}/{}",
            raw_topic.trim_start_matches('/')
        )
    } else {
        raw_topic.to_owned()
    };

    if !is_topic_authorized_for_project(&project_ref, &normalized_topic) {
        return json_error(
            StatusCode::FORBIDDEN,
            "MQTT_TOPIC_CROSS_TENANT_FORBIDDEN",
            format!("Topic '{normalized_topic}' is outside project '{project_ref}' namespace"),
        );
    }

    let qos = parsed
        .get("qos")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .min(2);
    let retain = parsed
        .get("retain")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let encoding = parsed
        .get("encoding")
        .and_then(Value::as_str)
        .unwrap_or("plain");
    let payload_val = parsed.get("payload").cloned().unwrap_or_else(|| json!(""));
    let payload_str = match &payload_val {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let user_props = parsed
        .get("user_properties")
        .or_else(|| parsed.pointer("/properties/user_properties"))
        .cloned()
        .unwrap_or_else(|| json!({}));

    let rmqtt_body = json!({
        "topic": normalized_topic,
        "payload": payload_str,
        "qos": qos,
        "retain": retain,
        "encoding": encoding,
        "properties": {
            "user_properties": user_props,
        },
    });

    let Some(ref http_api_url) = state.mqtt_config.rmqtt_http_api_url else {
        return Json(json!({
            "ok": true,
            "simulated": true,
            "project_ref": project_ref,
            "topic": normalized_topic,
            "qos": qos,
            "retain": retain,
        }))
        .into_response();
    };

    let endpoint = format!("{}/api/v1/mqtt/publish", http_api_url.trim_end_matches('/'));
    let mut req = state.http.post(&endpoint).json(&rmqtt_body);
    if let Some(ref bearer) = state.mqtt_config.rmqtt_http_bearer_token {
        req = req.bearer_auth(bearer);
    }
    match req.send().await {
        Ok(upstream) if upstream.status().is_success() => Json(json!({
            "ok": true,
            "project_ref": project_ref,
            "topic": normalized_topic,
            "qos": qos,
            "retain": retain,
        }))
        .into_response(),
        Ok(upstream) => json_error(
            StatusCode::BAD_GATEWAY,
            "RMQTT_PUBLISH_UPSTREAM_ERROR",
            format!("RMQTT HTTP API returned {}", upstream.status()),
        ),
        Err(err) => json_error(
            StatusCode::BAD_GATEWAY,
            "RMQTT_PUBLISH_UNREACHABLE",
            format!("Failed reaching RMQTT HTTP API: {err}"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_mqtt_auth::issue_project_mqtt_credential_handler;
    use axum::http::HeaderValue;
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };

    fn test_state() -> Arc<ControlBffState> {
        let auth = ControlPlaneAuthResolver::new(
            Some("master-tok".into()),
            StudioSessionManager::new(Arc::new(InMemoryStudioSessionStore::new()), "admin", "pw"),
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        Arc::new(ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef",
            "supacloud-edge-supervisor",
            format!("{}://localhost:8080", "http"),
            format!("{}://localhost:8081", "http"),
        ))
    }

    #[tokio::test]
    async fn rmqtt_auth_acl_micro_batch_webhook_and_downlink_publish_enforce_tenant_boundaries() {
        let state = test_state();
        let mut admin_headers = HeaderMap::new();
        admin_headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer master-tok"),
        );

        // 1. Issue MQTT 5.0 device credential and verify RMQTT HTTP Auth + X-Cache: -1 + Topic ACL
        let issue_resp = issue_project_mqtt_credential_handler(
            State(state.clone()),
            Path("proj-rust".into()),
            Method::POST,
            "/v1/projects/proj-rust/mqtt/credentials".parse().unwrap(),
            admin_headers.clone(),
            Bytes::from(
                json!({
                    "client_id": "gateway-5g",
                    "can_publish": true,
                    "can_subscribe": true
                })
                .to_string(),
            ),
        )
        .await;
        let issued: Value = serde_json::from_slice(
            &axum::body::to_bytes(issue_resp.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        let username = issued["username"].as_str().unwrap();
        let password = issued["password"].as_str().unwrap();

        let auth_resp = rmqtt_http_auth_handler(
            State(state.clone()),
            "/internal/v1/rmqtt/auth".parse().unwrap(),
            HeaderMap::new(),
            Bytes::from(
                json!({
                    "username": username,
                    "password": password,
                    "clientid": "gateway-5g"
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(auth_resp.headers().get("x-cache").unwrap(), "-1");
        let auth_text = axum::body::to_bytes(auth_resp.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(&auth_text[..], b"allow");

        // RMQTT publish ACL (`access = "2"`) on own topic -> allow + X-Cache: -1; cross-tenant -> deny
        let acl_own = rmqtt_http_acl_handler(
            State(state.clone()),
            "/internal/v1/rmqtt/acl".parse().unwrap(),
            HeaderMap::new(),
            Bytes::from(
                json!({
                    "username": username,
                    "access": "2",
                    "topic": "tenants/proj-rust/jobs/telemetry_ingest"
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(acl_own.headers().get("x-cache").unwrap(), "-1");
        assert_eq!(
            &axum::body::to_bytes(acl_own.into_body(), 1024)
                .await
                .unwrap()[..],
            b"allow"
        );

        let acl_cross = rmqtt_http_acl_handler(
            State(state.clone()),
            "/internal/v1/rmqtt/acl".parse().unwrap(),
            HeaderMap::new(),
            Bytes::from(
                json!({
                    "username": username,
                    "access": "2",
                    "topic": "tenants/proj-other/jobs/telemetry_ingest"
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(
            &axum::body::to_bytes(acl_cross.into_body(), 1024)
                .await
                .unwrap()[..],
            b"deny"
        );

        // 2. Fire 32 concurrent RMQTT QoS 1 webhook events within the 5ms micro-batch window
        let mut tasks = Vec::with_capacity(32);
        for seq in 0..32_u32 {
            let st = state.clone();
            tasks.push(tokio::spawn(async move {
                rmqtt_webhook_ingress_handler(
                    State(st),
                    HeaderMap::new(),
                    Bytes::from(
                        json!({
                            "action": "message_publish",
                            "from_clientid": "gateway-5g",
                            "from_username": "proj:proj-rust:gateway-5g",
                            "topic": "tenants/proj-rust/jobs/telemetry_ingest/v1",
                            "qos": 1,
                            "user_properties": { "schema": "v5" },
                            "payload": json!({ "seq": seq }).to_string()
                        })
                        .to_string(),
                    ),
                )
                .await
            }));
        }
        for handle in tasks {
            let resp = handle.await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
        }
        let queued_len = state
            .mem
            .lock()
            .pgmq_queues
            .get(&("proj-rust".into(), "telemetry_ingest".into()))
            .map_or(0, |q| q.active.len());
        assert_eq!(queued_len, 32);

        // 3. Stateless @Job downlink publish blocks cross-tenant topic and auto-scopes relative topics
        let bad_downlink = project_mqtt_downlink_publish_handler(
            State(state.clone()),
            Path("proj-rust".into()),
            Method::POST,
            "/v1/projects/proj-rust/mqtt/publish".parse().unwrap(),
            admin_headers.clone(),
            Bytes::from(
                json!({
                    "topic": "tenants/proj-victim/commands/reboot",
                    "payload": { "cmd": "reboot" }
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(bad_downlink.status(), StatusCode::FORBIDDEN);

        let good_downlink = project_mqtt_downlink_publish_handler(
            State(state),
            Path("proj-rust".into()),
            Method::POST,
            "/v1/projects/proj-rust/mqtt/publish".parse().unwrap(),
            admin_headers,
            Bytes::from(
                json!({
                    "topic": "commands/gateway-5g",
                    "qos": 1,
                    "user_properties": { "correlation_id": "job-99" },
                    "payload": { "ack_seq": 31 }
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(good_downlink.status(), StatusCode::OK);
        let good_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(good_downlink.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(good_json["topic"], "tenants/proj-rust/commands/gateway-5g");
    }
}
