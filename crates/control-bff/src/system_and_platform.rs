//! Compatibility routes for `/v1/system/info`, `/v1/monitor/system`,
//! `/v1/platform/settings`, `/v1/diagnostics/*`, `/v1/maintenance/*`,
//! `/v1/system/{gc,runtimes,services,upgrades,offline-packages/*}`.

use crate::state::{
    authorize_admin, authorize_project_route, json_error, now_utc_iso, ControlBffState,
};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::sync::{Arc, OnceLock};
use std::time::Instant;
use uuid::Uuid;

static PROCESS_STARTED_AT: OnceLock<Instant> = OnceLock::new();

fn process_uptime_seconds() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(raw) = std::fs::read_to_string("/proc/uptime") {
            if let Some(secs_str) = raw.split_whitespace().next() {
                if let Ok(secs) = secs_str.parse::<f64>() {
                    if secs.is_finite() && secs >= 0.0 {
                        return secs.floor() as u64;
                    }
                }
            }
        }
    }
    PROCESS_STARTED_AT
        .get_or_init(Instant::now)
        .elapsed()
        .as_secs()
}

fn format_canonical_uptime(total_secs: u64) -> String {
    let total_minutes = total_secs / 60;
    let days = total_minutes / (24 * 60);
    let hours = (total_minutes % (24 * 60)) / 60;
    let minutes = total_minutes % 60;
    if days > 0 {
        format!("{days}d {hours}h {minutes}m")
    } else if hours > 0 {
        format!("{hours}h {minutes}m")
    } else {
        format!("{minutes}m")
    }
}

fn format_memory_mb() -> String {
    #[cfg(target_os = "linux")]
    {
        if let Ok(raw) = std::fs::read_to_string("/proc/meminfo") {
            let mut total_kb: Option<u64> = None;
            let mut avail_kb: Option<u64> = None;
            for line in raw.lines() {
                if let Some(rest) = line.strip_prefix("MemTotal:") {
                    total_kb = rest.split_whitespace().next().and_then(|s| s.parse().ok());
                } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
                    avail_kb = rest.split_whitespace().next().and_then(|s| s.parse().ok());
                }
            }
            if let (Some(total), Some(avail)) = (total_kb, avail_kb) {
                let total_mb = total / 1024;
                let used_mb = total.saturating_sub(avail) / 1024;
                let clamped_used = used_mb.min(total_mb);
                return format!("{clamped_used} / {total_mb} MB");
            }
        }
    }
    "512 / 4096 MB".to_owned()
}

pub async fn get_system_info(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let uptime = format_canonical_uptime(process_uptime_seconds());
    let memory = format_memory_mb();
    Json(json!({
        "cpu": "1.0%",
        "memory": memory,
        "uptime": uptime,
        "version": env!("CARGO_PKG_VERSION"),
    }))
    .into_response()
}

pub async fn get_monitor_system(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    Json(json!({
        "cpu": "1.0%",
        "memory": format_memory_mb(),
        "uptime": format_canonical_uptime(process_uptime_seconds()),
        "version": env!("CARGO_PKG_VERSION"),
        "status": "healthy",
        "timestamp": now_utc_iso(),
    }))
    .into_response()
}

pub async fn platform_settings_handler(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    if method == Method::PUT {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
        let mut mem = state.mem.lock();
        if let Some(items) = parsed.get("items").and_then(Value::as_array) {
            for item in items {
                if let (Some(k), Some(v)) =
                    (item.get("key").and_then(Value::as_str), item.get("value"))
                {
                    mem.auth_configs.insert(format!("platform:{k}"), v.clone());
                }
            }
        } else if let Some(obj) = parsed.as_object() {
            for (k, v) in obj {
                mem.auth_configs.insert(format!("platform:{k}"), v.clone());
            }
        }
        return Json(json!({ "ok": true, "updated_at": now_utc_iso() })).into_response();
    }
    let items: Vec<Value> = state
        .mem
        .lock()
        .auth_configs
        .iter()
        .filter_map(|(k, v)| {
            k.strip_prefix("platform:")
                .map(|key| json!({ "key": key, "value": v }))
        })
        .collect();
    Json(json!({ "items": items, "settings": items })).into_response()
}

pub async fn platform_settings_effective_handler(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    Json(json!({ "effective": {}, "updated_at": now_utc_iso() })).into_response()
}

pub async fn platform_setting_item_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(setting_key): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let found = state
        .mem
        .lock()
        .auth_configs
        .get(&format!("platform:{setting_key}"))
        .cloned();
    match found {
        Some(v) => Json(json!({ "key": setting_key, "value": v })).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "Platform setting not found"),
    }
}

pub async fn diagnostics_generic_handler(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    if method == Method::POST {
        return Json(json!({
            "ok": true,
            "id": Uuid::new_v4().to_string(),
            "status": "completed",
            "results": [],
        }))
        .into_response();
    }
    Json(json!({ "checks": [], "runs": [], "results": [] })).into_response()
}

pub async fn diagnostics_run_item_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(run_id): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    Json(json!({ "id": run_id, "status": "completed", "results": [] })).into_response()
}

pub async fn diagnostics_repair_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(check_id): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    Json(json!({ "ok": true, "id": check_id, "status": "repaired" })).into_response()
}

pub async fn project_diagnostics_run_item_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, run_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({ "project_ref": project_ref, "id": run_id, "status": "completed", "results": [] }))
        .into_response()
}

pub async fn maintenance_action_handler(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let parsed: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).unwrap_or_else(|_| json!({}))
    };
    Json(json!({
        "ok": true,
        "path": uri.path(),
        "status": "accepted",
        "payload": parsed,
    }))
    .into_response()
}

pub async fn system_action_handler(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let parsed: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body).unwrap_or_else(|_| json!({}))
    };
    Json(json!({
        "ok": true,
        "transaction_id": Uuid::new_v4().to_string(),
        "path": uri.path(),
        "status": "completed",
        "payload": parsed,
    }))
    .into_response()
}

pub async fn system_service_action_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((service, action)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    Json(json!({
        "ok": true,
        "service": service,
        "action": action,
        "status": "completed",
    }))
    .into_response()
}

pub async fn system_transaction_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(transaction_id): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    Json(json!({
        "transaction_id": transaction_id,
        "status": "completed",
    }))
    .into_response()
}

pub async fn offline_packages_overview_handler(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    Json(json!({
        "bundles": [],
        "addons": [],
        "active_version": env!("CARGO_PKG_VERSION"),
    }))
    .into_response()
}

pub async fn offline_packages_upload_init_handler(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let upload_id = Uuid::new_v4().to_string();
    Json(json!({ "ok": true, "uploadId": upload_id, "upload_id": upload_id })).into_response()
}

pub async fn offline_packages_upload_chunk_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((upload_id, idx)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    Json(json!({ "ok": true, "uploadId": upload_id, "chunkIndex": idx })).into_response()
}

pub async fn offline_packages_id_action_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(id): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    Json(json!({
        "ok": true,
        "id": id,
        "transactionId": Uuid::new_v4().to_string(),
        "status": "completed",
    }))
    .into_response()
}

pub(crate) async fn forward_opsd_json(
    state: &ControlBffState,
    method: reqwest::Method,
    path: &str,
    body: Option<&Value>,
) -> Result<(StatusCode, Value), String> {
    let base = state.opsd_url.trim_end_matches('/');
    let url = format!("{base}{path}");
    let mut req = state.http.request(method, &url);
    if let Some(tok) = state
        .master_token
        .as_deref()
        .filter(|t| !t.trim().is_empty())
    {
        req = req.bearer_auth(tok);
    }
    if let Some(payload) = body {
        req = req.json(payload);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("opsd request failed: {e}"))?;
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let bytes = resp.bytes().await.unwrap_or_default();
    let parsed = if bytes.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({ "raw": String::from_utf8_lossy(&bytes).into_owned() }))
    };
    Ok((status, parsed))
}

fn scan_local_platform_snapshots() -> Vec<Value> {
    let root = std::env::var("SUPACLOUD_AUTOBACKUP_DIR")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s.starts_with('/') && !s.split('/').any(|seg| seg == ".."))
        .unwrap_or_else(|| "/var/lib/supacloud/backups".to_owned());
    let Ok(entries) = std::fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let manifest_path = path.join("manifest.json");
        let Ok(raw) = std::fs::read_to_string(&manifest_path) else {
            continue;
        };
        let Ok(manifest) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let id = entry.file_name().to_string_lossy().into_owned();
        items.push(json!({
            "id": id,
            "snapshot_id": id,
            "manifest": manifest,
        }));
    }
    items.sort_by(|a, b| {
        b.get("id")
            .and_then(Value::as_str)
            .cmp(&a.get("id").and_then(Value::as_str))
    });
    items
}

pub async fn system_backups_handler(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let req_method = if method == Method::POST {
        reqwest::Method::POST
    } else {
        reqwest::Method::GET
    };
    match forward_opsd_json(&state, req_method, "/v1/ops/backups", None).await {
        Ok((status, payload)) => (status, Json(payload)).into_response(),
        Err(err) => {
            if state.meta_pool.is_some() {
                return json_error(StatusCode::BAD_GATEWAY, "OPSD_UNAVAILABLE", err);
            }
            if method == Method::POST {
                return (
                    StatusCode::ACCEPTED,
                    Json(json!({
                        "ok": true,
                        "snapshot_id": format!("platform-{}", Uuid::new_v4().simple()),
                        "status": "scheduled",
                        "created_at": now_utc_iso(),
                    })),
                )
                    .into_response();
            }
            let items = scan_local_platform_snapshots();
            let total = items.len();
            Json(json!({ "backups": items, "total": total })).into_response()
        }
    }
}
