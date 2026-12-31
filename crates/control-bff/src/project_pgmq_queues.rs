//! Real tenant PostgreSQL `pgmq` / `pgmq_public` queue management, message inspection,
//! visibility-timeout `release`, `purge`, `dlq/replay`, and governed worker settings
//! with deterministic in-memory fallback when no tenant PostgreSQL pool is configured.

use crate::project_migrations::resolve_tenant_client;
use crate::state::{authorize_project_route, json_error, now_utc_iso, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use supacloud_runtime_core::security::{format_iso8601_utc_ms, system_time_to_ms};

const DEFAULT_MAX_IN_FLIGHT: i64 = 32;
const DEFAULT_VISIBILITY_TIMEOUT_SEC: i64 = 30;
const DEFAULT_MAX_ATTEMPTS: i64 = 3;
const DEFAULT_RATE_LIMIT_PER_MINUTE: i64 = 60_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InMemoryPgmqMessage {
    pub msg_id: i64,
    pub read_ct: i32,
    pub enqueued_at_ms: u64,
    pub vt_ms: u64,
    pub message: Value,
    pub last_error: Option<String>,
    pub dead_letter: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InMemoryPgmqQueue {
    pub queue_name: String,
    pub created_at: String,
    pub is_partitioned: bool,
    pub is_unlogged: bool,
    pub next_msg_id: i64,
    pub active: Vec<InMemoryPgmqMessage>,
    pub archived: Vec<InMemoryPgmqMessage>,
}

impl InMemoryPgmqQueue {
    pub fn new(queue_name: String, is_unlogged: bool) -> Self {
        Self {
            queue_name,
            created_at: now_utc_iso(),
            is_partitioned: false,
            is_unlogged,
            next_msg_id: 1,
            active: Vec::new(),
            archived: Vec::new(),
        }
    }
}

pub fn validate_public_pgmq_queue_name(raw: &str) -> Result<&str, Response> {
    let trimmed = raw.trim();
    if trimmed != raw || trimmed.is_empty() || trimmed.len() > 128 {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "SUPACLOUD_QUEUE_NAME_INVALID",
            format!("Invalid queue name '{raw}'"),
        ));
    }
    if trimmed
        .to_ascii_lowercase()
        .starts_with("supacloud_internal_")
    {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "SUPACLOUD_QUEUE_NAME_RESERVED",
            "Queue prefix 'supacloud_internal_' is reserved for platform internals",
        ));
    }
    let bytes = trimmed.as_bytes();
    let valid_first = bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit();
    let valid_rest = bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-');
    if !valid_first || !valid_rest {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "SUPACLOUD_QUEUE_NAME_INVALID",
            format!("Queue name '{raw}' must match ^[a-z0-9][a-z0-9_-]{{0,127}}$"),
        ));
    }
    Ok(trimmed)
}

fn parse_positive_msg_id(raw: &str) -> Result<i64, Response> {
    let parsed = raw.trim().parse::<i64>().map_err(|_| {
        json_error(
            StatusCode::BAD_REQUEST,
            "SUPACLOUD_QUEUE_MESSAGE_ID_INVALID",
            format!("Invalid integer queue message_id '{raw}'"),
        )
    })?;
    if parsed < 1 {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "SUPACLOUD_QUEUE_MESSAGE_ID_INVALID",
            "Queue message_id must be >= 1",
        ));
    }
    Ok(parsed)
}

fn parse_query_param(query: Option<&str>, key: &str) -> Option<String> {
    let q = query?;
    url::form_urlencoded::parse(q.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

fn format_message_wire(
    queue_name: &str,
    msg_id: i64,
    read_ct: i32,
    enqueued_at: &str,
    vt: &str,
    message: &Value,
    status: &str,
) -> Value {
    let id_str = msg_id.to_string();
    json!({
        "id": id_str,
        "msg_id": id_str,
        "queue_name": queue_name,
        "read_ct": read_ct,
        "attempt": read_ct.max(1),
        "enqueued_at": enqueued_at,
        "created_at": enqueued_at,
        "vt": vt,
        "payload": message,
        "message": message,
        "status": status,
    })
}

fn has_live_tenant_pg(state: &ControlBffState) -> bool {
    state.meta_pool.is_some() && state.database_url.is_some()
}

fn extract_sleep_seconds(body: &Value, default_sec: i32) -> Result<i32, Response> {
    let raw = body
        .get("sleep_seconds")
        .or_else(|| body.get("sleepSeconds"))
        .or_else(|| body.get("visibilityTimeoutSec"))
        .or_else(|| body.get("visibility_timeout_sec"));
    let Some(val) = raw else {
        return Ok(default_sec);
    };
    let Some(sec) = val.as_i64() else {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "SUPACLOUD_QUEUE_SECONDS_INVALID",
            "Queue delay/visibility seconds must be a non-negative integer",
        ));
    };
    if !(0..=86_400).contains(&sec) {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "SUPACLOUD_QUEUE_SECONDS_INVALID",
            "Queue delay/visibility seconds must be between 0 and 86400",
        ));
    }
    Ok(sec as i32)
}

fn validate_governed_setting(
    obj: &serde_json::Map<String, Value>,
    key: &str,
    min: i64,
    max: i64,
    current: i64,
) -> Result<i64, Response> {
    let Some(val) = obj.get(key) else {
        return Ok(current);
    };
    let Some(num) = val.as_i64() else {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_QUEUE_SETTINGS",
            format!("Queue setting '{key}' must be an integer"),
        ));
    };
    if num < min || num > max {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_QUEUE_SETTINGS",
            format!("Queue setting '{key}' must be between {min} and {max}"),
        ));
    }
    Ok(num)
}

fn default_queue_settings_json() -> Value {
    json!({
        "max_in_flight": DEFAULT_MAX_IN_FLIGHT,
        "default_visibility_timeout_sec": DEFAULT_VISIBILITY_TIMEOUT_SEC,
        "max_attempts": DEFAULT_MAX_ATTEMPTS,
        "rate_limit_per_minute": DEFAULT_RATE_LIMIT_PER_MINUTE,
    })
}

/// Applies aggressive table-level `autovacuum` (`scale_factor = 0.01`, `cost_delay = 0`)
/// and HOT heap `fillfactor = 80` to `pgmq."q_<queue>"` and `pgmq."a_<queue>"` so high-churn
/// `DELETE` / `UPDATE vt` workloads reclaim dead tuples continuously without heap bloat.
pub async fn apply_pgmq_high_throughput_storage_tuning(
    client: &tokio_postgres::Client,
    queue_name: &str,
) {
    let q_ident = sqlparser::ast::Ident::with_quote('"', format!("q_{queue_name}")).to_string();
    let a_ident = sqlparser::ast::Ident::with_quote('"', format!("a_{queue_name}")).to_string();
    let tuning_sql = format!(
        "ALTER TABLE IF EXISTS pgmq.{q_ident} SET (
            autovacuum_enabled = true,
            autovacuum_vacuum_scale_factor = 0.01,
            autovacuum_vacuum_threshold = 50,
            autovacuum_analyze_scale_factor = 0.02,
            autovacuum_vacuum_cost_delay = 0,
            fillfactor = 80
        );
        ALTER TABLE IF EXISTS pgmq.{a_ident} SET (
            autovacuum_enabled = true,
            autovacuum_vacuum_scale_factor = 0.02,
            autovacuum_vacuum_threshold = 100,
            autovacuum_vacuum_cost_delay = 0
        );"
    );
    let _ = client.batch_execute(&tuning_sql).await;
}

fn is_safe_partman_interval(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 32
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b' ')
}

pub async fn queues_collection_handler(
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

    if method == Method::POST {
        let parsed: Value = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_JSON",
                    "Invalid JSON body for queue creation",
                )
            }
        };
        let raw_name = parsed
            .get("queue_name")
            .or_else(|| parsed.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let queue_name = match validate_public_pgmq_queue_name(raw_name) {
            Ok(q) => q.to_owned(),
            Err(resp) => return resp,
        };
        let unlogged = parsed
            .get("unlogged")
            .or_else(|| parsed.get("is_unlogged"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let partitioned = !unlogged
            && parsed
                .get("partitioned")
                .or_else(|| parsed.get("is_partitioned"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
        let partition_interval = parsed
            .get("partition_interval")
            .and_then(Value::as_str)
            .filter(|s| is_safe_partman_interval(s))
            .unwrap_or("100000")
            .to_owned();
        let retention_interval = parsed
            .get("retention_interval")
            .and_then(Value::as_str)
            .filter(|s| is_safe_partman_interval(s))
            .unwrap_or("1000000")
            .to_owned();

        let mut actual_partitioned = partitioned;
        if has_live_tenant_pg(&state) {
            let client = match resolve_tenant_client(&state, &project_ref).await {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            let _ = client
                .batch_execute("CREATE EXTENSION IF NOT EXISTS pgmq;")
                .await;
            if partitioned {
                let _ = client
                    .batch_execute("CREATE EXTENSION IF NOT EXISTS pg_partman;")
                    .await;
                if client
                    .execute(
                        "SELECT pgmq.create_partitioned($1, $2, $3)",
                        &[&queue_name, &partition_interval, &retention_interval],
                    )
                    .await
                    .is_err()
                {
                    // Fallback cleanly to basic queue + aggressive autovacuum if pg_partman is absent
                    actual_partitioned = false;
                    if let Err(err) = client
                        .execute("SELECT pgmq.create($1)", &[&queue_name])
                        .await
                    {
                        return json_error(
                            StatusCode::BAD_GATEWAY,
                            "PGMQ_CREATE_FAILED",
                            format!("Failed to create PGMQ queue '{queue_name}': {err}"),
                        );
                    }
                }
            } else {
                let create_sql = if unlogged {
                    "SELECT pgmq.create_unlogged($1)"
                } else {
                    "SELECT pgmq.create($1)"
                };
                if let Err(err) = client.execute(create_sql, &[&queue_name]).await {
                    return json_error(
                        StatusCode::BAD_GATEWAY,
                        "PGMQ_CREATE_FAILED",
                        format!("Failed to create PGMQ queue '{queue_name}': {err}"),
                    );
                }
            }
            apply_pgmq_high_throughput_storage_tuning(&client, &queue_name).await;
        }

        let created_at = {
            let mut mem = state.mem.lock();
            let entry = mem
                .pgmq_queues
                .entry((project_ref, queue_name.clone()))
                .or_insert_with(|| {
                    let mut q = InMemoryPgmqQueue::new(queue_name.clone(), unlogged);
                    q.is_partitioned = actual_partitioned;
                    q
                });
            entry.created_at.clone()
        };

        return Json(json!({
            "queue_name": queue_name,
            "created_at": created_at,
            "is_partitioned": actual_partitioned,
            "is_unlogged": unlogged,
            "type": if unlogged { "unlogged" } else if actual_partitioned { "partitioned" } else { "basic" },
            "autovacuum_profile": "high_throughput",
        }))
        .into_response();
    }

    if has_live_tenant_pg(&state) {
        let client = match resolve_tenant_client(&state, &project_ref).await {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let rows = client
            .query(
                "SELECT queue_name, created_at::text, is_partitioned, is_unlogged
                 FROM pgmq.list_queues()
                 WHERE left(lower(queue_name), 19) <> 'supacloud_internal_'
                 ORDER BY queue_name ASC",
                &[],
            )
            .await
            .unwrap_or_default();
        let list: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                let qn: String = r.get(0);
                let created_at: Option<String> = r.get(1);
                let is_part: bool = r.get(2);
                let is_unlogged: bool = r.get(3);
                json!({
                    "queue_name": qn,
                    "created_at": created_at,
                    "is_partitioned": is_part,
                    "is_unlogged": is_unlogged,
                    "type": if is_unlogged { "unlogged" } else if is_part { "partitioned" } else { "basic" },
                })
            })
            .collect();
        return Json(list).into_response();
    }

    let list: Vec<Value> = state
        .mem
        .lock()
        .pgmq_queues
        .iter()
        .filter(|((pref, _), _)| pref == &project_ref)
        .map(|(_, q)| {
            json!({
                "queue_name": q.queue_name,
                "created_at": q.created_at,
                "is_partitioned": q.is_partitioned,
                "is_unlogged": q.is_unlogged,
                "type": if q.is_unlogged { "unlogged" } else { "basic" },
            })
        })
        .collect();
    Json(list).into_response()
}

pub async fn queue_item_handler(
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
    let queue_name = match validate_public_pgmq_queue_name(&queue_name) {
        Ok(q) => q.to_owned(),
        Err(resp) => return resp,
    };

    if method == Method::DELETE {
        if has_live_tenant_pg(&state) {
            let client = match resolve_tenant_client(&state, &project_ref).await {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            if let Err(err) = client
                .execute("SELECT pgmq.drop_queue($1)", &[&queue_name])
                .await
            {
                return json_error(
                    StatusCode::BAD_GATEWAY,
                    "PGMQ_DROP_FAILED",
                    format!("Failed to drop PGMQ queue '{queue_name}': {err}"),
                );
            }
        }
        let mut mem = state.mem.lock();
        mem.pgmq_queues
            .remove(&(project_ref.clone(), queue_name.clone()));
        mem.capacity_policies
            .remove(&format!("{project_ref}:queue:{queue_name}"));
        return StatusCode::NO_CONTENT.into_response();
    }

    let mem = state.mem.lock();
    let Some(q) = mem
        .pgmq_queues
        .get(&(project_ref.clone(), queue_name.clone()))
    else {
        return Json(json!({
            "project_ref": project_ref,
            "queue_name": queue_name,
            "is_partitioned": false,
            "is_unlogged": false,
        }))
        .into_response();
    };
    Json(json!({
        "project_ref": project_ref,
        "queue_name": q.queue_name,
        "created_at": q.created_at,
        "is_partitioned": q.is_partitioned,
        "is_unlogged": q.is_unlogged,
    }))
    .into_response()
}

pub async fn queue_stats_handler(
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
    let queue_name = match validate_public_pgmq_queue_name(&queue_name) {
        Ok(q) => q.to_owned(),
        Err(resp) => return resp,
    };
    let scrape_time = now_utc_iso();

    if has_live_tenant_pg(&state) {
        let client = match resolve_tenant_client(&state, &project_ref).await {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let metrics_row = client
            .query_opt(
                "SELECT queue_length::bigint,
                        newest_msg_age_sec::bigint,
                        oldest_msg_age_sec::bigint,
                        total_messages::bigint,
                        scrape_time::text
                 FROM pgmq.metrics($1)",
                &[&queue_name],
            )
            .await
            .ok()
            .flatten();

        if let Some(row) = metrics_row {
            let queue_length: i64 = row.get(0);
            let newest_age: Option<i64> = row.get(1);
            let oldest_age: Option<i64> = row.get(2);
            let total_messages: i64 = row.get(3);
            let pg_scrape: String = row.get(4);

            let q_ident =
                sqlparser::ast::Ident::with_quote('"', format!("q_{queue_name}")).to_string();
            let a_ident =
                sqlparser::ast::Ident::with_quote('"', format!("a_{queue_name}")).to_string();
            let leased = client
                .query_opt(
                    &format!("SELECT count(*)::bigint FROM pgmq.{q_ident} WHERE vt > NOW()"),
                    &[],
                )
                .await
                .ok()
                .flatten()
                .map_or(0_i64, |r| r.get(0));
            let dlq_len = client
                .query_opt(&format!("SELECT count(*)::bigint FROM pgmq.{a_ident}"), &[])
                .await
                .ok()
                .flatten()
                .map_or(0_i64, |r| r.get(0));
            let pending = (queue_length - leased).max(0);
            return Json(json!({
                "queue_name": queue_name,
                "queue_length": queue_length,
                "newest_msg_age_sec": newest_age,
                "oldest_msg_age_sec": oldest_age,
                "total_messages": total_messages,
                "scrape_time": pg_scrape,
                "dlq_length": dlq_len,
                "pending": pending,
                "leased": leased,
                "in_flight": leased,
                "dead_lettered": dlq_len,
                "oldest_pending_age_sec": oldest_age.unwrap_or(0),
            }))
            .into_response();
        }
    }

    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let mem = state.mem.lock();
    if let Some(q) = mem.pgmq_queues.get(&(project_ref, queue_name.clone())) {
        let queue_length = q.active.len() as i64;
        let dlq_len = q.archived.len() as i64;
        let leased = q.active.iter().filter(|m| m.vt_ms > now_ms).count() as i64;
        let pending = (queue_length - leased).max(0);
        let oldest_age = q
            .active
            .iter()
            .map(|m| now_ms.saturating_sub(m.enqueued_at_ms) / 1_000)
            .max()
            .map(|v| v as i64);
        let newest_age = q
            .active
            .iter()
            .map(|m| now_ms.saturating_sub(m.enqueued_at_ms) / 1_000)
            .min()
            .map(|v| v as i64);
        let total = q.next_msg_id.saturating_sub(1);
        return Json(json!({
            "queue_name": queue_name,
            "queue_length": queue_length,
            "newest_msg_age_sec": newest_age,
            "oldest_msg_age_sec": oldest_age,
            "total_messages": total,
            "scrape_time": scrape_time,
            "dlq_length": dlq_len,
            "pending": pending,
            "leased": leased,
            "in_flight": leased,
            "dead_lettered": dlq_len,
            "oldest_pending_age_sec": oldest_age.unwrap_or(0),
        }))
        .into_response();
    }

    Json(json!({
        "queue_name": queue_name,
        "queue_length": 0,
        "newest_msg_age_sec": Value::Null,
        "oldest_msg_age_sec": Value::Null,
        "total_messages": 0,
        "scrape_time": scrape_time,
        "dlq_length": 0,
        "pending": 0,
        "leased": 0,
        "in_flight": 0,
        "dead_lettered": 0,
        "oldest_pending_age_sec": 0,
    }))
    .into_response()
}

pub async fn queue_settings_handler(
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
    let queue_name = match validate_public_pgmq_queue_name(&queue_name) {
        Ok(q) => q.to_owned(),
        Err(resp) => return resp,
    };
    let key = format!("{project_ref}:queue:{queue_name}");

    let existing = state
        .mem
        .lock()
        .capacity_policies
        .get(&key)
        .cloned()
        .unwrap_or_else(default_queue_settings_json);

    if matches!(method, Method::PATCH | Method::PUT | Method::POST) {
        let parsed: Value = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_JSON",
                    "Invalid JSON body for queue settings",
                )
            }
        };
        let Some(obj) = parsed.as_object() else {
            return json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_QUEUE_SETTINGS",
                "Queue settings payload must be a JSON object",
            );
        };
        let cur_in_flight = existing
            .get("max_in_flight")
            .and_then(Value::as_i64)
            .unwrap_or(DEFAULT_MAX_IN_FLIGHT);
        let cur_vt = existing
            .get("default_visibility_timeout_sec")
            .and_then(Value::as_i64)
            .unwrap_or(DEFAULT_VISIBILITY_TIMEOUT_SEC);
        let cur_attempts = existing
            .get("max_attempts")
            .and_then(Value::as_i64)
            .unwrap_or(DEFAULT_MAX_ATTEMPTS);
        let cur_rate = existing
            .get("rate_limit_per_minute")
            .and_then(Value::as_i64)
            .unwrap_or(DEFAULT_RATE_LIMIT_PER_MINUTE);

        let next_in_flight =
            match validate_governed_setting(obj, "max_in_flight", 1, 1_000, cur_in_flight) {
                Ok(v) => v,
                Err(resp) => return resp,
            };
        let next_vt = match validate_governed_setting(
            obj,
            "default_visibility_timeout_sec",
            1,
            1_800,
            cur_vt,
        ) {
            Ok(v) => v,
            Err(resp) => return resp,
        };
        let next_attempts =
            match validate_governed_setting(obj, "max_attempts", 1, 100, cur_attempts) {
                Ok(v) => v,
                Err(resp) => return resp,
            };
        let next_rate =
            match validate_governed_setting(obj, "rate_limit_per_minute", 1, 1_000_000, cur_rate) {
                Ok(v) => v,
                Err(resp) => return resp,
            };

        let merged = json!({
            "max_in_flight": next_in_flight,
            "default_visibility_timeout_sec": next_vt,
            "max_attempts": next_attempts,
            "rate_limit_per_minute": next_rate,
        });
        state
            .mem
            .lock()
            .capacity_policies
            .insert(key, merged.clone());
        return Json(merged).into_response();
    }

    Json(existing).into_response()
}

pub async fn queue_purge_handler(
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
    let queue_name = match validate_public_pgmq_queue_name(&queue_name) {
        Ok(q) => q.to_owned(),
        Err(resp) => return resp,
    };

    if has_live_tenant_pg(&state) {
        let client = match resolve_tenant_client(&state, &project_ref).await {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let purged = match client
            .query_one("SELECT pgmq.purge_queue($1)::bigint", &[&queue_name])
            .await
        {
            Ok(row) => row.get::<_, i64>(0),
            Err(err) => {
                return json_error(
                    StatusCode::BAD_GATEWAY,
                    "PGMQ_PURGE_FAILED",
                    format!("Failed to purge PGMQ queue '{queue_name}': {err}"),
                )
            }
        };
        return Json(json!({
            "queue_name": queue_name,
            "purged": purged,
        }))
        .into_response();
    }

    let mut mem = state.mem.lock();
    let purged = mem
        .pgmq_queues
        .get_mut(&(project_ref, queue_name.clone()))
        .map_or(0_i64, |q| {
            let count = q.active.len() as i64;
            q.active.clear();
            count
        });
    Json(json!({
        "queue_name": queue_name,
        "purged": purged,
    }))
    .into_response()
}

pub async fn queue_dlq_replay_handler(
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
    let queue_name = match validate_public_pgmq_queue_name(&queue_name) {
        Ok(q) => q.to_owned(),
        Err(resp) => return resp,
    };
    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let items = parsed
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if items.len() > 500 {
        return json_error(
            StatusCode::BAD_REQUEST,
            "PGMQ_REPLAY_BATCH_TOO_LARGE",
            "DLQ replay batch cannot exceed 500 messages per request",
        );
    }

    if has_live_tenant_pg(&state) {
        let client = match resolve_tenant_client(&state, &project_ref).await {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let a_ident = sqlparser::ast::Ident::with_quote('"', format!("a_{queue_name}")).to_string();
        let mut replayed = Vec::with_capacity(items.len());
        for item in items {
            let raw_id = item
                .get("msg_id")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| {
                    item.get("msg_id")
                        .and_then(Value::as_i64)
                        .map(|n| n.to_string())
                })
                .unwrap_or_default();
            let Ok(source_id) = parse_positive_msg_id(&raw_id) else {
                continue;
            };
            let override_payload = item.get("payload").filter(|v| v.is_object()).cloned();
            let delete_archive = item
                .get("delete_from_archive")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let payload = if let Some(ov) = override_payload {
                Some(ov)
            } else {
                client
                    .query_opt(
                        &format!("SELECT message FROM pgmq.{a_ident} WHERE msg_id = $1"),
                        &[&source_id],
                    )
                    .await
                    .ok()
                    .flatten()
                    .map(|r| r.get::<_, Value>(0))
            };
            let Some(msg_json) = payload else {
                continue;
            };
            if let Ok(sent_row) = client
                .query_one(
                    "SELECT msg_id::text FROM pgmq_public.send($1, $2, 0)",
                    &[&queue_name, &msg_json],
                )
                .await
            {
                let new_id: String = sent_row.get(0);
                if delete_archive {
                    let _ = client
                        .execute(
                            &format!("DELETE FROM pgmq.{a_ident} WHERE msg_id = $1"),
                            &[&source_id],
                        )
                        .await;
                }
                replayed.push(json!({
                    "source_msg_id": source_id.to_string(),
                    "msg_id": new_id,
                    "deleted_from_archive": delete_archive,
                }));
            }
        }
        return Json(json!({
            "ok": true,
            "queue_name": queue_name,
            "replayed": replayed,
        }))
        .into_response();
    }

    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let mut mem = state.mem.lock();
    let q = mem
        .pgmq_queues
        .entry((project_ref.clone(), queue_name.clone()))
        .or_insert_with(|| InMemoryPgmqQueue::new(queue_name.clone(), false));
    let mut replayed = Vec::new();
    for item in items {
        let raw_id = item
            .get("msg_id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                item.get("msg_id")
                    .and_then(Value::as_i64)
                    .map(|n| n.to_string())
            })
            .unwrap_or_default();
        let Ok(source_id) = parse_positive_msg_id(&raw_id) else {
            continue;
        };
        let delete_archive = item
            .get("delete_from_archive")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let archived_idx = q.archived.iter().position(|m| m.msg_id == source_id);
        let payload = item
            .get("payload")
            .filter(|v| v.is_object())
            .cloned()
            .or_else(|| archived_idx.map(|idx| q.archived[idx].message.clone()));
        let Some(msg_json) = payload else {
            continue;
        };
        if delete_archive {
            if let Some(idx) = archived_idx {
                q.archived.remove(idx);
            }
        }
        let new_id = q.next_msg_id;
        q.next_msg_id += 1;
        q.active.push(InMemoryPgmqMessage {
            msg_id: new_id,
            read_ct: 0,
            enqueued_at_ms: now_ms,
            vt_ms: now_ms,
            message: msg_json,
            last_error: None,
            dead_letter: false,
        });
        replayed.push(json!({
            "source_msg_id": source_id.to_string(),
            "msg_id": new_id.to_string(),
            "deleted_from_archive": delete_archive,
        }));
    }
    drop(mem);
    crate::project_tasks_queues::notify_pgmq_mesh_wake(&state, &project_ref, &queue_name, None);
    Json(json!({
        "ok": true,
        "queue_name": queue_name,
        "replayed": replayed,
    }))
    .into_response()
}

pub async fn queue_messages_handler(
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
    let queue_name = match validate_public_pgmq_queue_name(&queue_name) {
        Ok(q) => q.to_owned(),
        Err(resp) => return resp,
    };
    let path = uri.path();

    if method == Method::GET {
        let query = uri.query();
        let archived_flag = parse_query_param(query, "archived").as_deref() == Some("true");
        let dlq_flag =
            path.ends_with("/dlq") || parse_query_param(query, "dlq").as_deref() == Some("true");
        let status_filter = parse_query_param(query, "status").unwrap_or_default();
        let want_archived = archived_flag
            || dlq_flag
            || status_filter.contains("dead_lettered")
            || status_filter.contains("archived");
        let limit = parse_query_param(query, "limit")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(50)
            .clamp(1, 1_000);

        if has_live_tenant_pg(&state) {
            let client = match resolve_tenant_client(&state, &project_ref).await {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            let table_ident = if want_archived {
                sqlparser::ast::Ident::with_quote('"', format!("a_{queue_name}")).to_string()
            } else {
                sqlparser::ast::Ident::with_quote('"', format!("q_{queue_name}")).to_string()
            };
            let sql = if want_archived {
                format!(
                    "SELECT msg_id, read_ct, enqueued_at::text, vt::text, message, false AS is_leased
                     FROM pgmq.{table_ident}
                     ORDER BY msg_id DESC
                     LIMIT $1"
                )
            } else {
                format!(
                    "SELECT msg_id, read_ct, enqueued_at::text, vt::text, message, (vt > NOW()) AS is_leased
                     FROM pgmq.{table_ident}
                     ORDER BY msg_id ASC
                     LIMIT $1"
                )
            };
            let rows = client.query(&sql, &[&limit]).await.unwrap_or_default();
            let items: Vec<Value> = rows
                .into_iter()
                .map(|r| {
                    let msg_id: i64 = r.get(0);
                    let read_ct: i32 = r.get(1);
                    let enqueued_at: String = r.get(2);
                    let vt: String = r.get(3);
                    let msg: Value = r.get(4);
                    let is_leased: bool = r.get(5);
                    let st = if want_archived {
                        if dlq_flag {
                            "dead_lettered"
                        } else {
                            "archived"
                        }
                    } else if is_leased {
                        "leased"
                    } else {
                        "pending"
                    };
                    format_message_wire(&queue_name, msg_id, read_ct, &enqueued_at, &vt, &msg, st)
                })
                .collect();
            return Json(items).into_response();
        }

        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        let mem = state.mem.lock();
        let Some(q) = mem.pgmq_queues.get(&(project_ref, queue_name.clone())) else {
            return Json(Vec::<Value>::new()).into_response();
        };
        let source = if want_archived {
            &q.archived
        } else {
            &q.active
        };
        let items: Vec<Value> = source
            .iter()
            .filter(|m| !dlq_flag || m.dead_letter || want_archived)
            .take(limit as usize)
            .map(|m| {
                let st = if want_archived {
                    if m.dead_letter || dlq_flag {
                        "dead_lettered"
                    } else {
                        "archived"
                    }
                } else if m.vt_ms > now_ms {
                    "leased"
                } else {
                    "pending"
                };
                format_message_wire(
                    &queue_name,
                    m.msg_id,
                    m.read_ct,
                    &format_iso8601_utc_ms(m.enqueued_at_ms),
                    &format_iso8601_utc_ms(m.vt_ms),
                    &m.message,
                    st,
                )
            })
            .collect();
        return Json(items).into_response();
    }

    let parsed: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_JSON",
                    "Invalid JSON body for queue message operation",
                )
            }
        }
    };

    if path.ends_with("/receive") || path.ends_with("/read") {
        let vt_sec = match extract_sleep_seconds(&parsed, DEFAULT_VISIBILITY_TIMEOUT_SEC as i32) {
            Ok(s) => s,
            Err(resp) => return resp,
        };
        let single_receive = path.ends_with("/receive");
        let count = if single_receive {
            1_i32
        } else {
            parsed
                .get("n")
                .or_else(|| parsed.get("limit"))
                .and_then(Value::as_i64)
                .unwrap_or(1)
                .clamp(1, 1_000) as i32
        };

        if has_live_tenant_pg(&state) {
            let client = match resolve_tenant_client(&state, &project_ref).await {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            let rows = match client
                .query(
                    "SELECT msg_id, read_ct, enqueued_at::text, vt::text, message
                     FROM pgmq_public.read($1, $2, $3)",
                    &[&queue_name, &vt_sec, &count],
                )
                .await
            {
                Ok(r) => r,
                Err(err) => {
                    return json_error(
                        StatusCode::BAD_GATEWAY,
                        "PGMQ_READ_FAILED",
                        format!("Failed reading PGMQ queue '{queue_name}': {err}"),
                    )
                }
            };
            let leased: Vec<Value> = rows
                .into_iter()
                .map(|r| {
                    let id_text: String = r.get(0);
                    let id_num = id_text.parse::<i64>().unwrap_or(1);
                    let read_ct: i32 = r.get(1);
                    let enq: String = r.get(2);
                    let vt: String = r.get(3);
                    let msg: Value = r.get(4);
                    format_message_wire(&queue_name, id_num, read_ct, &enq, &vt, &msg, "leased")
                })
                .collect();
            return if single_receive {
                Json(leased.into_iter().next().unwrap_or(Value::Null)).into_response()
            } else {
                Json(leased).into_response()
            };
        }

        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        let lease_until_ms = now_ms.saturating_add((vt_sec.max(0) as u64) * 1_000);
        let mut mem = state.mem.lock();
        let Some(q) = mem.pgmq_queues.get_mut(&(project_ref, queue_name.clone())) else {
            return if single_receive {
                Json(Value::Null).into_response()
            } else {
                Json(Vec::<Value>::new()).into_response()
            };
        };
        let mut leased = Vec::new();
        for m in &mut q.active {
            if leased.len() >= count as usize {
                break;
            }
            if m.vt_ms <= now_ms {
                m.read_ct += 1;
                m.vt_ms = lease_until_ms;
                leased.push(format_message_wire(
                    &queue_name,
                    m.msg_id,
                    m.read_ct,
                    &format_iso8601_utc_ms(m.enqueued_at_ms),
                    &format_iso8601_utc_ms(m.vt_ms),
                    &m.message,
                    "leased",
                ));
            }
        }
        return if single_receive {
            Json(leased.into_iter().next().unwrap_or(Value::Null)).into_response()
        } else {
            Json(leased).into_response()
        };
    }

    if path.ends_with("/pop") {
        if has_live_tenant_pg(&state) {
            let client = match resolve_tenant_client(&state, &project_ref).await {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            let row = match client
                .query_opt(
                    "SELECT msg_id, read_ct, enqueued_at::text, vt::text, message
                     FROM pgmq_public.pop($1)",
                    &[&queue_name],
                )
                .await
            {
                Ok(r) => r,
                Err(err) => {
                    return json_error(
                        StatusCode::BAD_GATEWAY,
                        "PGMQ_POP_FAILED",
                        format!("Failed popping PGMQ queue '{queue_name}': {err}"),
                    )
                }
            };
            let val = row.map_or(Value::Null, |r| {
                let id_text: String = r.get(0);
                let id_num = id_text.parse::<i64>().unwrap_or(1);
                let read_ct: i32 = r.get(1);
                let enq: String = r.get(2);
                let vt: String = r.get(3);
                let msg: Value = r.get(4);
                format_message_wire(&queue_name, id_num, read_ct, &enq, &vt, &msg, "deleted")
            });
            return Json(val).into_response();
        }

        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        let mut mem = state.mem.lock();
        let popped = mem
            .pgmq_queues
            .get_mut(&(project_ref, queue_name.clone()))
            .and_then(|q| {
                let idx = q.active.iter().position(|m| m.vt_ms <= now_ms)?;
                let mut m = q.active.remove(idx);
                m.read_ct += 1;
                Some(format_message_wire(
                    &queue_name,
                    m.msg_id,
                    m.read_ct,
                    &format_iso8601_utc_ms(m.enqueued_at_ms),
                    &format_iso8601_utc_ms(m.vt_ms),
                    &m.message,
                    "deleted",
                ))
            })
            .unwrap_or(Value::Null);
        return Json(popped).into_response();
    }

    let sleep_sec = match extract_sleep_seconds(&parsed, 0) {
        Ok(s) => s,
        Err(resp) => return resp,
    };

    if path.ends_with("/batch") {
        let Some(messages) = parsed.get("messages").and_then(Value::as_array) else {
            return json_error(
                StatusCode::BAD_REQUEST,
                "SUPACLOUD_QUEUE_BATCH_INVALID",
                "Batch send requires a non-empty 'messages' JSON array",
            );
        };
        if messages.is_empty() || messages.len() > 10_000 {
            return json_error(
                StatusCode::BAD_REQUEST,
                "SUPACLOUD_QUEUE_BATCH_INVALID",
                "Batch send array length must be between 1 and 10000",
            );
        }

        if has_live_tenant_pg(&state) {
            let client = match resolve_tenant_client(&state, &project_ref).await {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            let rows = match client
                .query(
                    "SELECT msg_id FROM pgmq_public.send_batch($1, $2, $3) AS msg_id",
                    &[&queue_name, messages, &sleep_sec],
                )
                .await
            {
                Ok(r) => r,
                Err(err) => {
                    return json_error(
                        StatusCode::BAD_GATEWAY,
                        "PGMQ_SEND_BATCH_FAILED",
                        format!("Failed sending batch to PGMQ queue '{queue_name}': {err}"),
                    )
                }
            };
            let receipts: Vec<Value> = rows
                .into_iter()
                .enumerate()
                .map(|(idx, r)| {
                    let msg_id: String = r.get(0);
                    json!({
                        "id": msg_id,
                        "msg_id": msg_id,
                        "queue_name": queue_name,
                        "status": "pending",
                        "payload": messages.get(idx).cloned().unwrap_or_else(|| json!({})),
                    })
                })
                .collect();
            crate::project_tasks_queues::notify_pgmq_mesh_wake(
                &state,
                &project_ref,
                &queue_name,
                headers
                    .get("x-supacloud-preferred-region")
                    .and_then(|v| v.to_str().ok()),
            );
            return Json(receipts).into_response();
        }

        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        let vt_ms = now_ms.saturating_add((sleep_sec.max(0) as u64) * 1_000);
        let pref_hdr = headers
            .get("x-supacloud-preferred-region")
            .and_then(|v| v.to_str().ok());
        let mut mem = state.mem.lock();
        let q = mem
            .pgmq_queues
            .entry((project_ref.clone(), queue_name.clone()))
            .or_insert_with(|| InMemoryPgmqQueue::new(queue_name.clone(), false));
        let mut receipts = Vec::with_capacity(messages.len());
        for payload in messages {
            let id = q.next_msg_id;
            q.next_msg_id += 1;
            q.active.push(InMemoryPgmqMessage {
                msg_id: id,
                read_ct: 0,
                enqueued_at_ms: now_ms,
                vt_ms,
                message: payload.clone(),
                last_error: None,
                dead_letter: false,
            });
            let id_str = id.to_string();
            receipts.push(json!({
                "id": id_str,
                "msg_id": id_str,
                "queue_name": queue_name,
                "status": "pending",
                "payload": payload,
            }));
        }
        drop(mem);
        crate::project_tasks_queues::notify_pgmq_mesh_wake(
            &state,
            &project_ref,
            &queue_name,
            pref_hdr,
        );
        return Json(receipts).into_response();
    }

    let payload = parsed
        .get("payload")
        .or_else(|| parsed.get("message"))
        .cloned()
        .unwrap_or_else(|| parsed.clone());

    if has_live_tenant_pg(&state) {
        let client = match resolve_tenant_client(&state, &project_ref).await {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let row = match client
            .query_one(
                "SELECT msg_id FROM pgmq_public.send($1, $2, $3) AS msg_id",
                &[&queue_name, &payload, &sleep_sec],
            )
            .await
        {
            Ok(r) => r,
            Err(err) => {
                return json_error(
                    StatusCode::BAD_GATEWAY,
                    "PGMQ_SEND_FAILED",
                    format!("Failed sending message to PGMQ queue '{queue_name}': {err}"),
                )
            }
        };
        let msg_id: String = row.get(0);
        crate::project_tasks_queues::notify_pgmq_mesh_wake(
            &state,
            &project_ref,
            &queue_name,
            headers
                .get("x-supacloud-preferred-region")
                .and_then(|v| v.to_str().ok()),
        );
        return Json(json!({
            "ok": true,
            "id": msg_id,
            "msg_id": msg_id,
            "message_id": msg_id,
            "queue_name": queue_name,
            "status": "pending",
            "payload": payload,
        }))
        .into_response();
    }

    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let vt_ms = now_ms.saturating_add((sleep_sec.max(0) as u64) * 1_000);
    let pref_hdr = headers
        .get("x-supacloud-preferred-region")
        .and_then(|v| v.to_str().ok());
    let mut mem = state.mem.lock();
    let q = mem
        .pgmq_queues
        .entry((project_ref.clone(), queue_name.clone()))
        .or_insert_with(|| InMemoryPgmqQueue::new(queue_name.clone(), false));
    let id = q.next_msg_id;
    q.next_msg_id += 1;
    q.active.push(InMemoryPgmqMessage {
        msg_id: id,
        read_ct: 0,
        enqueued_at_ms: now_ms,
        vt_ms,
        message: payload.clone(),
        last_error: None,
        dead_letter: false,
    });
    let id_str = id.to_string();
    drop(mem);
    crate::project_tasks_queues::notify_pgmq_mesh_wake(&state, &project_ref, &queue_name, pref_hdr);
    Json(json!({
        "ok": true,
        "id": id_str,
        "msg_id": id_str,
        "message_id": id_str,
        "queue_name": queue_name,
        "status": "pending",
        "payload": payload,
    }))
    .into_response()
}

pub async fn queue_message_item_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, queue_name, message_id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let queue_name = match validate_public_pgmq_queue_name(&queue_name) {
        Ok(q) => q.to_owned(),
        Err(resp) => return resp,
    };
    let msg_id = match parse_positive_msg_id(&message_id) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let path = uri.path();
    let parsed: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).unwrap_or_else(|_| json!({}))
    };

    if method == Method::DELETE {
        if has_live_tenant_pg(&state) {
            let client = match resolve_tenant_client(&state, &project_ref).await {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            let deleted = client
                .query_one("SELECT pgmq.delete($1, $2)", &[&queue_name, &msg_id])
                .await
                .is_ok_and(|r| r.get::<_, bool>(0));
            return Json(json!({
                "ok": true,
                "id": msg_id.to_string(),
                "msg_id": msg_id.to_string(),
                "queue_name": queue_name,
                "status": "deleted",
                "deleted": deleted,
                "success": deleted,
            }))
            .into_response();
        }
        let mut mem = state.mem.lock();
        let deleted = mem
            .pgmq_queues
            .get_mut(&(project_ref, queue_name.clone()))
            .is_some_and(|q| {
                let before = q.active.len() + q.archived.len();
                q.active.retain(|m| m.msg_id != msg_id);
                q.archived.retain(|m| m.msg_id != msg_id);
                q.active.len() + q.archived.len() < before
            });
        return Json(json!({
            "ok": true,
            "id": msg_id.to_string(),
            "msg_id": msg_id.to_string(),
            "queue_name": queue_name,
            "status": "deleted",
            "deleted": deleted,
            "success": deleted,
        }))
        .into_response();
    }

    if method == Method::POST && (path.ends_with("/ack") || path.ends_with("/fail")) {
        let is_fail = path.ends_with("/fail");
        let dead_letter = parsed
            .get("deadLetter")
            .or_else(|| parsed.get("dead_letter"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let err_note = parsed
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned);

        if has_live_tenant_pg(&state) {
            let client = match resolve_tenant_client(&state, &project_ref).await {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            if is_fail && !dead_letter {
                let _ = client
                    .query_opt("SELECT pgmq.set_vt($1, $2, 0)", &[&queue_name, &msg_id])
                    .await;
                return Json(json!({
                    "ok": true,
                    "id": msg_id.to_string(),
                    "msg_id": msg_id.to_string(),
                    "queue_name": queue_name,
                    "status": "pending",
                    "success": true,
                }))
                .into_response();
            }
            let archived = client
                .query_one("SELECT pgmq.archive($1, $2)", &[&queue_name, &msg_id])
                .await
                .is_ok_and(|r| r.get::<_, bool>(0));
            return Json(json!({
                "ok": true,
                "id": msg_id.to_string(),
                "msg_id": msg_id.to_string(),
                "queue_name": queue_name,
                "status": if is_fail { "dead_lettered" } else { "archived" },
                "success": archived,
            }))
            .into_response();
        }

        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        let mut mem = state.mem.lock();
        let Some(q) = mem.pgmq_queues.get_mut(&(project_ref, queue_name.clone())) else {
            return json_error(StatusCode::NOT_FOUND, "404", "Queue not found");
        };
        if let Some(pos) = q.active.iter().position(|m| m.msg_id == msg_id) {
            if is_fail && !dead_letter {
                q.active[pos].vt_ms = now_ms;
                q.active[pos].last_error = err_note;
                return Json(json!({
                    "ok": true,
                    "id": msg_id.to_string(),
                    "msg_id": msg_id.to_string(),
                    "queue_name": queue_name,
                    "status": "pending",
                    "success": true,
                }))
                .into_response();
            }
            let mut moved = q.active.remove(pos);
            moved.dead_letter = is_fail;
            moved.last_error = err_note;
            q.archived.push(moved);
            return Json(json!({
                "ok": true,
                "id": msg_id.to_string(),
                "msg_id": msg_id.to_string(),
                "queue_name": queue_name,
                "status": if is_fail { "dead_lettered" } else { "archived" },
                "success": true,
            }))
            .into_response();
        }
        return json_error(StatusCode::NOT_FOUND, "404", "Queue message not found");
    }

    if method == Method::POST && (path.ends_with("/release") || path.ends_with("/retry")) {
        let delay_sec = match extract_sleep_seconds(&parsed, 0) {
            Ok(s) => s,
            Err(resp) => return resp,
        };
        let err_note = parsed
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned);

        if has_live_tenant_pg(&state) {
            let client = match resolve_tenant_client(&state, &project_ref).await {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            let row = match client
                .query_opt(
                    "SELECT msg_id, read_ct, enqueued_at::text, vt::text, message
                     FROM pgmq.set_vt($1, $2, $3)",
                    &[&queue_name, &msg_id, &delay_sec],
                )
                .await
            {
                Ok(Some(r)) => r,
                Ok(None) => {
                    return json_error(
                        StatusCode::NOT_FOUND,
                        "QUEUE_MESSAGE_NOT_FOUND",
                        "Queue message is no longer active",
                    )
                }
                Err(err) => {
                    return json_error(
                        StatusCode::BAD_GATEWAY,
                        "PGMQ_RELEASE_FAILED",
                        format!("Failed releasing message '{msg_id}' in '{queue_name}': {err}"),
                    )
                }
            };
            let id_num: i64 = row.get(0);
            let read_ct: i32 = row.get(1);
            let enq: String = row.get(2);
            let vt: String = row.get(3);
            let msg: Value = row.get(4);
            let st = if delay_sec > 0 { "leased" } else { "pending" };
            return Json(format_message_wire(
                &queue_name,
                id_num,
                read_ct,
                &enq,
                &vt,
                &msg,
                st,
            ))
            .into_response();
        }

        let now_ms = system_time_to_ms(std::time::SystemTime::now());
        let next_vt_ms = now_ms.saturating_add((delay_sec.max(0) as u64) * 1_000);
        let mut mem = state.mem.lock();
        let Some(q) = mem.pgmq_queues.get_mut(&(project_ref, queue_name.clone())) else {
            return json_error(StatusCode::NOT_FOUND, "404", "Queue not found");
        };
        if let Some(m) = q.active.iter_mut().find(|m| m.msg_id == msg_id) {
            m.vt_ms = next_vt_ms;
            if err_note.is_some() {
                m.last_error = err_note;
            }
            let st = if delay_sec > 0 { "leased" } else { "pending" };
            return Json(format_message_wire(
                &queue_name,
                m.msg_id,
                m.read_ct,
                &format_iso8601_utc_ms(m.enqueued_at_ms),
                &format_iso8601_utc_ms(m.vt_ms),
                &m.message,
                st,
            ))
            .into_response();
        }
        return json_error(StatusCode::NOT_FOUND, "404", "Queue message not found");
    }

    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let mem = state.mem.lock();
    if let Some(q) = mem.pgmq_queues.get(&(project_ref, queue_name.clone())) {
        if let Some(m) = q.active.iter().find(|m| m.msg_id == msg_id) {
            let st = if m.vt_ms > now_ms {
                "leased"
            } else {
                "pending"
            };
            return Json(format_message_wire(
                &queue_name,
                m.msg_id,
                m.read_ct,
                &format_iso8601_utc_ms(m.enqueued_at_ms),
                &format_iso8601_utc_ms(m.vt_ms),
                &m.message,
                st,
            ))
            .into_response();
        }
        if let Some(m) = q.archived.iter().find(|m| m.msg_id == msg_id) {
            let st = if m.dead_letter {
                "dead_lettered"
            } else {
                "archived"
            };
            return Json(format_message_wire(
                &queue_name,
                m.msg_id,
                m.read_ct,
                &format_iso8601_utc_ms(m.enqueued_at_ms),
                &format_iso8601_utc_ms(m.vt_ms),
                &m.message,
                st,
            ))
            .into_response();
        }
    }
    json_error(StatusCode::NOT_FOUND, "404", "Queue message not found")
}

#[cfg(test)]
mod tests {
    use super::*;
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

    fn master_headers() -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer master-tok"),
        );
        h
    }

    #[tokio::test]
    async fn pgmq_lifecycle_matches_supacloud_js_and_web_console_contracts() {
        let state = test_state();
        let headers = master_headers();

        // 1. Create unlogged high-concurrency queue
        let create_resp = queues_collection_handler(
            State(state.clone()),
            Path("proj_1".into()),
            Method::POST,
            "/v1/projects/proj_1/tasks/queues".parse().unwrap(),
            headers.clone(),
            Bytes::from(json!({ "queue_name": "emails", "unlogged": true }).to_string()),
        )
        .await;
        assert_eq!(create_resp.status(), StatusCode::OK);
        let created: Value = serde_json::from_slice(
            &axum::body::to_bytes(create_resp.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(created["queue_name"], "emails");
        assert_eq!(created["is_unlogged"], true);

        // 2. List queues returns top-level JSON Array (required by both SDK & Web Console)
        let list_resp = queues_collection_handler(
            State(state.clone()),
            Path("proj_1".into()),
            Method::GET,
            "/v1/projects/proj_1/tasks/queues".parse().unwrap(),
            headers.clone(),
            Bytes::new(),
        )
        .await;
        let listed: Value = serde_json::from_slice(
            &axum::body::to_bytes(list_resp.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(listed.as_array().unwrap().len(), 1);
        assert_eq!(listed[0]["queue_name"], "emails");

        // 3. Send, receive, release (set_vt), fail -> DLQ, replay DLQ, and purge
        let send_resp = queue_messages_handler(
            State(state.clone()),
            Path(("proj_1".into(), "emails".into())),
            Method::POST,
            "/v1/projects/proj_1/tasks/queues/emails/messages"
                .parse()
                .unwrap(),
            headers.clone(),
            Bytes::from(json!({ "payload": { "to": "dev@example.com" } }).to_string()),
        )
        .await;
        assert_eq!(send_resp.status(), StatusCode::OK);

        let recv_resp = queue_messages_handler(
            State(state.clone()),
            Path(("proj_1".into(), "emails".into())),
            Method::POST,
            "/v1/projects/proj_1/tasks/queues/emails/messages/receive"
                .parse()
                .unwrap(),
            headers.clone(),
            Bytes::from(json!({ "visibilityTimeoutSec": 30 }).to_string()),
        )
        .await;
        let leased: Value = serde_json::from_slice(
            &axum::body::to_bytes(recv_resp.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(leased["msg_id"], "1");
        assert_eq!(leased["status"], "leased");

        // Release immediately (sleep_seconds = 0)
        let rel_resp = queue_message_item_handler(
            State(state.clone()),
            Path(("proj_1".into(), "emails".into(), "1".into())),
            Method::POST,
            "/v1/projects/proj_1/tasks/queues/emails/messages/1/release"
                .parse()
                .unwrap(),
            headers.clone(),
            Bytes::from(json!({ "sleep_seconds": 0, "error": "transient" }).to_string()),
        )
        .await;
        assert_eq!(rel_resp.status(), StatusCode::OK);

        // Fail into DLQ and replay back to active queue
        let fail_resp = queue_message_item_handler(
            State(state.clone()),
            Path(("proj_1".into(), "emails".into(), "1".into())),
            Method::POST,
            "/v1/projects/proj_1/tasks/queues/emails/messages/1/fail"
                .parse()
                .unwrap(),
            headers.clone(),
            Bytes::from(json!({ "deadLetter": true, "error": "poison" }).to_string()),
        )
        .await;
        assert_eq!(fail_resp.status(), StatusCode::OK);

        let replay_resp = queue_dlq_replay_handler(
            State(state.clone()),
            Path(("proj_1".into(), "emails".into())),
            Method::POST,
            "/v1/projects/proj_1/tasks/queues/emails/dlq/replay"
                .parse()
                .unwrap(),
            headers.clone(),
            Bytes::from(
                json!({
                    "messages": [{ "msg_id": "1", "delete_from_archive": true }]
                })
                .to_string(),
            ),
        )
        .await;
        let replay_val: Value = serde_json::from_slice(
            &axum::body::to_bytes(replay_resp.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(replay_val["replayed"].as_array().unwrap().len(), 1);

        // Settings PATCH merges onto governed defaults
        let patch_settings = queue_settings_handler(
            State(state.clone()),
            Path(("proj_1".into(), "emails".into())),
            Method::PATCH,
            "/v1/projects/proj_1/tasks/queues/emails/settings"
                .parse()
                .unwrap(),
            headers.clone(),
            Bytes::from(json!({ "max_in_flight": 128 }).to_string()),
        )
        .await;
        let settings_val: Value = serde_json::from_slice(
            &axum::body::to_bytes(patch_settings.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(settings_val["max_in_flight"], 128);
        assert_eq!(settings_val["default_visibility_timeout_sec"], 30);

        // Drop returns 204 No Content
        let drop_resp = queue_item_handler(
            State(state),
            Path(("proj_1".into(), "emails".into())),
            Method::DELETE,
            "/v1/projects/proj_1/tasks/queues/emails".parse().unwrap(),
            headers,
        )
        .await;
        assert_eq!(drop_resp.status(), StatusCode::NO_CONTENT);
    }
}
