//! Wave 15: 2-phase GoTrue user deletion fence state machine, pure-Rust Edge Function
//! prebundled SHA-256 activation + `supacloud-edge-runtime bundle-function` delegation,
//! and `:8080` Storage/SDK compatibility gateway forwarding.

use crate::state::{
    authorize_project_route, json_error, now_utc_iso, ControlBffState, EdgeFunctionItem,
    UserDeletionFenceRecord, UserDeletionFenceStatus,
};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use supacloud_meta_db::crypto::sha256_hex;
use supacloud_runtime_core::security::{format_iso8601_utc_ms, system_time_to_ms};
use uuid::Uuid;

#[derive(Debug, Deserialize)]
pub struct DeleteAuthUserQuery {
    #[serde(default)]
    pub should_soft_delete: bool,
}

#[derive(Debug, Deserialize)]
pub struct DeployEdgeFunctionRequest {
    pub slug: String,
    pub code: String,
    #[serde(default)]
    pub prebundled: bool,
    pub artifact_sha256: Option<String>,
    #[serde(default = "default_verify_jwt")]
    pub verify_jwt: bool,
}

fn default_verify_jwt() -> bool {
    true
}

pub async fn get_auth_config(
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
    let cfg = state
        .mem
        .lock()
        .auth_configs
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| {
            serde_json::json!({
                "SITE_URL": "http://localhost:3000",
                "DISABLE_SIGNUP": false,
                "JWT_EXP": 3600,
                "EXTERNAL_EMAIL_ENABLED": true
            })
        });
    Json(cfg).into_response()
}

pub async fn patch_auth_config(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(patch): Json<serde_json::Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let serde_json::Value::Object(patch_map) = patch else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Auth config patch must be a JSON object",
        );
    };
    let mut guard = state.mem.lock();
    let entry = guard.auth_configs.entry(project_ref).or_insert_with(
        || serde_json::json!({ "SITE_URL": "http://localhost:3000", "JWT_EXP": 3600 }),
    );
    if let serde_json::Value::Object(ref mut target) = entry {
        for (k, v) in patch_map {
            target.insert(k, v);
        }
    }
    Json(entry.clone()).into_response()
}

pub async fn list_auth_providers(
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
    Json(serde_json::json!({
        "providers": [
            { "name": "email", "enabled": true },
            { "name": "github", "enabled": false },
            { "name": "google", "enabled": false }
        ]
    }))
    .into_response()
}

pub async fn list_auth_users(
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
    if let Some(users) = fetch_gotrue_users(&state, &project_ref).await {
        return Json(users).into_response();
    }
    let local_users: Vec<serde_json::Value> = state
        .mem
        .lock()
        .auth_users
        .get(&project_ref)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(serde_json::json!({ "users": local_users, "total": local_users.len(), "aud": "authenticated" })).into_response()
}

fn gotrue_admin_base_url() -> Option<String> {
    let raw = std::env::var("SUPACLOUD_GOTRUE_URL")
        .or_else(|_| std::env::var("GOTRUE_URL"))
        .or_else(|_| std::env::var("SUPACLOUD_GOTRUE_ADMIN_URL"))
        .ok()?;
    let trimmed = raw.trim().trim_end_matches('/').to_owned();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.ends_with("/auth/v1") {
        Some(trimmed)
    } else {
        Some(format!("{trimmed}/auth/v1"))
    }
}

fn gotrue_service_key() -> Option<String> {
    std::env::var("SUPACLOUD_GOTRUE_SERVICE_KEY")
        .or_else(|_| std::env::var("GOTRUE_SERVICE_KEY"))
        .or_else(|_| std::env::var("SERVICE_ROLE_KEY"))
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

async fn fetch_gotrue_users(
    state: &ControlBffState,
    project_ref: &str,
) -> Option<serde_json::Value> {
    let base = gotrue_admin_base_url()?;
    let key = gotrue_service_key()?;
    let url = format!("{base}/admin/users?page=1&per_page=200");
    let (status, value) = gotrue_request(
        state,
        reqwest::Method::GET,
        &url,
        &key,
        Some(project_ref),
        None,
    )
    .await?;
    if !status.is_success() {
        return None;
    }
    Some(value)
}

async fn gotrue_request(
    state: &ControlBffState,
    method: reqwest::Method,
    url: &str,
    key: &str,
    project_ref: Option<&str>,
    body: Option<serde_json::Value>,
) -> Option<(reqwest::StatusCode, serde_json::Value)> {
    let mut req = state
        .http
        .request(method, url)
        .header("Authorization", format!("Bearer {key}"))
        .header("apikey", key);
    if let Some(project_ref) = project_ref {
        req = req.header("x-supacloud-project-ref", project_ref);
    }
    if let Some(body) = body {
        req = req.json(&body);
    }
    let resp = req.send().await.ok()?;
    let status = resp.status();
    let value = resp
        .json::<serde_json::Value>()
        .await
        .unwrap_or(serde_json::json!({}));
    Some((status, value))
}

/// Two-phase GoTrue user deletion fence (`requested -> deleting -> deleted`):
/// writes an authoritative fence before issuing GoTrue user deletion so concurrent
/// `project_tasks` triggers reject new background tasks for the fenced user.
pub async fn delete_auth_user_fenced(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    Query(query): Query<DeleteAuthUserQuery>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if Uuid::parse_str(&user_id).is_err() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "user_id must be a valid UUID",
        );
    }

    let op_id = Uuid::new_v4().to_string();
    let now = SystemTime::now();
    let exp_iso = format_iso8601_utc_ms(system_time_to_ms(now + Duration::from_secs(300)));
    let now_iso = format_iso8601_utc_ms(system_time_to_ms(now));

    // Phase 1: Fence in `requested -> deleting`
    let mut record = UserDeletionFenceRecord {
        project_ref: project_ref.clone(),
        user_id: user_id.clone(),
        status: UserDeletionFenceStatus::Deleting,
        should_soft_delete: query.should_soft_delete,
        operation_id: op_id.clone(),
        operation_expires_at: exp_iso,
        updated_at: now_iso.clone(),
    };
    state
        .mem
        .lock()
        .deletion_fences
        .insert((project_ref.clone(), user_id.clone()), record.clone());
    persist_deletion_fence(&state, &record, &op_id).await;

    // Phase 2: Issue GoTrue admin deletion (when configured), then complete fence transition.
    let mut failure: Option<String> = None;
    if let (Some(base), Some(key)) = (gotrue_admin_base_url(), gotrue_service_key()) {
        let url = format!(
            "{base}/admin/users/{}?should_soft_delete={}",
            user_id, query.should_soft_delete
        );
        match gotrue_request(
            &state,
            reqwest::Method::DELETE,
            &url,
            &key,
            Some(&project_ref),
            None,
        )
        .await
        {
            Some((status, _))
                if status.is_success() || status == reqwest::StatusCode::NOT_FOUND => {}
            Some((status, body)) => {
                failure = Some(format!("GoTrue admin delete returned {status}: {body}"));
            }
            None => failure = Some("GoTrue admin delete request failed".to_owned()),
        }
    }

    if let Some(err) = failure {
        record.status = UserDeletionFenceStatus::Failed;
        record.updated_at = now_utc_iso();
        persist_deletion_fence(&state, &record, &op_id).await;
        let mut guard = state.mem.lock();
        guard
            .deletion_fences
            .insert((project_ref, user_id), record.clone());
        drop(guard);
        return json_error(StatusCode::BAD_GATEWAY, "GOTRUE_DELETE_FAILED", err);
    }

    record.status = UserDeletionFenceStatus::Deleted;
    record.updated_at = now_utc_iso();
    persist_deletion_fence(&state, &record, &op_id).await;
    state
        .mem
        .lock()
        .deletion_fences
        .insert((project_ref, user_id), record.clone());

    Json(serde_json::json!({
        "ok": true,
        "fence": record,
    }))
    .into_response()
}

pub(crate) async fn persist_deletion_fence(
    state: &ControlBffState,
    record: &UserDeletionFenceRecord,
    request_id: &str,
) {
    let Some(pool) = state.meta_pool.as_ref() else {
        return;
    };
    let Ok(client) = pool.inner().get().await else {
        return;
    };
    let op_uuid =
        uuid::Uuid::parse_str(&record.operation_id).unwrap_or_else(|_| uuid::Uuid::new_v4());
    let Ok(user_uuid) = uuid::Uuid::parse_str(&record.user_id) else {
        return;
    };
    let _ = client
        .execute(
            "INSERT INTO project_user_deletion_fences
               (project_ref, user_id, status, should_soft_delete, request_id, operation_id, operation_expires_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '5 minutes', NOW())
             ON CONFLICT (project_ref, user_id)
             DO UPDATE SET status = EXCLUDED.status,
                           should_soft_delete = EXCLUDED.should_soft_delete,
                           request_id = EXCLUDED.request_id,
                           operation_id = EXCLUDED.operation_id,
                           operation_expires_at = EXCLUDED.operation_expires_at,
                           updated_at = NOW()",
            &[
                &record.project_ref,
                &user_uuid,
                &record.status.as_str(),
                &record.should_soft_delete,
                &request_id,
                &op_uuid,
            ],
        )
        .await;
}

fn is_canonical_sha256(candidate: &str) -> bool {
    candidate.len() == 64
        && candidate
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(crate) async fn bundle_function_source(
    edge_runtime_bin: &str,
    source_code: &str,
) -> Result<(String, String, usize), String> {
    let dir = tempfile::tempdir().map_err(|e| format!("tempdir failed: {e}"))?;
    let entry_path = dir.path().join("index.ts");
    let out_dir = dir.path().join("out");
    std::fs::write(&entry_path, source_code)
        .map_err(|e| format!("write entrypoint failed: {e}"))?;

    let mut cmd = if edge_runtime_bin.ends_with(".ts") {
        let mut c = tokio::process::Command::new("bun");
        c.arg("run").arg(edge_runtime_bin);
        c
    } else {
        tokio::process::Command::new(edge_runtime_bin)
    };

    cmd.arg("bundle-function")
        .arg("--entrypoint")
        .arg(&entry_path)
        .arg("--outdir")
        .arg(&out_dir);

    let output = tokio::time::timeout(Duration::from_secs(20), cmd.output())
        .await
        .map_err(|_| "supacloud-edge-runtime bundle-function timed out".to_owned())?
        .map_err(|e| format!("failed to spawn supacloud-edge-runtime bundle-function: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "edge-runtime bundle-function failed: {}",
            stderr.trim()
        ));
    }

    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("invalid bundle-function receipt JSON: {e}"))?;
    let sha = parsed["sha256"]
        .as_str()
        .filter(|s| is_canonical_sha256(s))
        .ok_or_else(|| "bundle-function receipt missing valid sha256".to_owned())?
        .to_owned();
    let size = parsed["sizeBytes"]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| "bundle-function receipt missing sizeBytes".to_owned())?;
    let code = std::fs::read_to_string(out_dir.join("index.js"))
        .map_err(|e| format!("read bundled artifact failed: {e}"))?;
    Ok((sha, code, size))
}

pub async fn list_edge_functions(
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
    let items: Vec<EdgeFunctionItem> = state
        .mem
        .lock()
        .functions
        .get(&project_ref)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(items).into_response()
}

pub async fn deploy_edge_function(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<DeployEdgeFunctionRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let slug = body.slug.trim();
    if slug.is_empty()
        || slug.len() > 128
        || !slug
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return json_error(StatusCode::BAD_REQUEST, "400", "Invalid function slug");
    }
    if body.code.trim().len() < 10 {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Function code is too short to be valid",
        );
    }

    let (artifact_sha256, size_bytes) = if body.prebundled {
        // Pure Rust zero-JS fast path: verify caller-supplied SHA-256 directly!
        let actual_sha = sha256_hex(&body.code);
        if let Some(ref expected) = body.artifact_sha256 {
            if !is_canonical_sha256(expected) || *expected != actual_sha {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "ARTIFACT_SHA256_MISMATCH",
                    "Prebundled function artifact SHA-256 digest does not match payload",
                );
            }
        }
        (actual_sha, body.code.len())
    } else {
        match bundle_function_source(&state.edge_runtime_bin, &body.code).await {
            Ok((sha, _code, size)) => (sha, size),
            Err(err) => return json_error(StatusCode::UNPROCESSABLE_ENTITY, "BUNDLE_FAILED", err),
        }
    };

    let mut guard = state.mem.lock();
    let fn_map = guard.functions.entry(project_ref).or_default();
    let next_ver = fn_map.get(slug).map(|f| f.version + 1).unwrap_or(1);
    let item = EdgeFunctionItem {
        slug: slug.to_owned(),
        version: next_ver,
        verify_jwt: body.verify_jwt,
        artifact_sha256,
        size_bytes,
        prebundled: body.prebundled,
        status: "ACTIVE".to_owned(),
        updated_at: now_utc_iso(),
    };
    fn_map.insert(slug.to_owned(), item.clone());
    (StatusCode::CREATED, Json(item)).into_response()
}

pub async fn delete_edge_function(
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
    let removed = state
        .mem
        .lock()
        .functions
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&slug))
        .is_some();
    if !removed {
        return json_error(StatusCode::NOT_FOUND, "404", "Function not found");
    }
    Json(serde_json::json!({ "deleted": true, "slug": slug })).into_response()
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

fn compat_project_ref(headers: &HeaderMap) -> Option<String> {
    for name in ["x-supacloud-project-ref", "x-project-ref"] {
        if let Some(explicit) = headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(explicit.to_owned());
        }
    }
    let host = headers.get("host").and_then(|v| v.to_str().ok())?;
    let hostname = host.split(':').next().unwrap_or(host).trim();
    if hostname.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    let (subdomain, _) = hostname.split_once('.')?;
    supacloud_contracts::is_operational_project_ref(subdomain).then(|| subdomain.to_owned())
}

/// Unified `:8080` SDK & Storage compatibility reverse proxy forwarding `/storage/v1/*`,
/// `/rest/v1/*`, `/auth/v1/*`, and `/functions/v1/*` to `supacloud-data-gateway`.
pub async fn proxy_dataplane_compat(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if uri.path().starts_with("/rest/v1") {
        let trimmed = uri
            .path()
            .strip_prefix("/rest/v1")
            .unwrap_or(uri.path())
            .to_ascii_lowercase();
        if trimmed.contains("..")
            || trimmed.starts_with("/rpc/pg_")
            || trimmed.starts_with("/rpc/_supacloud_")
            || trimmed.starts_with("/pg_catalog")
            || trimmed.starts_with("/information_schema")
        {
            return json_error(
                StatusCode::FORBIDDEN,
                "POSTRUST_PATH_BLOCKED",
                "Requested Postrust system path is blocked on the public SDK gateway",
            );
        }
    }
    let base = state.data_gateway_url.trim_end_matches('/');
    let path_and_query = uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or(uri.path());
    let target = format!("{base}{path_and_query}");

    // The edge gateway stamps `X-Project-Ref` on routed requests, but the
    // Host header is stripped before forwarding to data-gateway. Preserve the
    // project context explicitly so data-gateway never falls back to parsing
    // the internal upstream address (`127.0.0.1`) as a project reference.
    let project_ref = compat_project_ref(&headers);
    let mut req = state.http.request(method.clone(), &target);
    for (k, v) in &headers {
        let lower = k.as_str().to_ascii_lowercase();
        if HOP_HEADERS.contains(&lower.as_str()) {
            continue;
        }
        if project_ref.is_some()
            && matches!(lower.as_str(), "x-project-ref" | "x-supacloud-project-ref")
        {
            continue;
        }
        req = req.header(k, v);
    }
    if let Some(project_ref) = project_ref {
        req = req
            .header("x-supacloud-project-ref", &project_ref)
            .header("x-project-ref", project_ref);
    }
    if !matches!(method, Method::GET | Method::HEAD) && !body.is_empty() {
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
            let mut resp = Response::new(Body::from(bytes));
            *resp.status_mut() = status;
            *resp.headers_mut() = resp_headers;
            resp
        }
        Err(_) => json_error(
            StatusCode::BAD_GATEWAY,
            "DATA_GATEWAY_UNAVAILABLE",
            "SupaCloud data-gateway upstream is unavailable",
        ),
    }
}

pub fn fence_snapshot_for_test(
    state: &ControlBffState,
) -> HashMap<(String, String), UserDeletionFenceRecord> {
    state
        .mem
        .lock()
        .deletion_fences
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compat_project_ref_prefers_headers_and_falls_back_to_host() {
        let mut headers = HeaderMap::new();
        headers.insert("host", HeaderValue::from_static("127.0.0.1:9112"));
        headers.insert(
            "x-project-ref",
            HeaderValue::from_static("vxmnblbzsxzutzrjntyu"),
        );
        assert_eq!(
            compat_project_ref(&headers).as_deref(),
            Some("vxmnblbzsxzutzrjntyu")
        );

        headers.insert(
            "x-supacloud-project-ref",
            HeaderValue::from_static("stmiwixcxpdjuftnjxqu"),
        );
        assert_eq!(
            compat_project_ref(&headers).as_deref(),
            Some("stmiwixcxpdjuftnjxqu")
        );

        let mut host_only = HeaderMap::new();
        host_only.insert(
            "host",
            HeaderValue::from_static("vxmnblbzsxzutzrjntyu.api.example.test"),
        );
        assert_eq!(
            compat_project_ref(&host_only).as_deref(),
            Some("vxmnblbzsxzutzrjntyu")
        );

        let mut internal = HeaderMap::new();
        internal.insert("host", HeaderValue::from_static("127.0.0.1:9112"));
        assert_eq!(compat_project_ref(&internal), None);
    }
}
