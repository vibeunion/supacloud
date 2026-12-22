//! File-backed frontend deployment metadata CRUD and the immutable release
//! REST compatibility surface. Release storage, CAS activation, and Pingap
//! readback stay in `opsd`; this module forwards to its release RPC endpoint.

use crate::state::{authorize_project_route, json_error, now_utc_iso, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use uuid::Uuid;

const FRAMEWORKS: &[&str] = &[
    "static",
    "react",
    "vue",
    "svelte",
    "nextjs",
    "nuxt",
    "sveltekit",
    "sveltekit-static",
    "astro",
    "remix",
];

fn frontends_root() -> PathBuf {
    std::env::var("SUPACLOUD_FRONTENDS_DIR")
        .or_else(|_| std::env::var("FRONTEND_BASE_DIR"))
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/var/supacloud/frontends"))
}

fn valid_project_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_deployment_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn atomic_write(path: &FsPath, bytes: &[u8], mode: u32) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Atomic write path has no parent".to_owned())?;
    let temp = parent.join(format!(".tmp-{}", Uuid::new_v4()));
    let mut file = fs::File::create(&temp).map_err(|e| format!("create temp failed: {e}"))?;
    file.write_all(bytes)
        .map_err(|e| format!("write temp failed: {e}"))?;
    fs::set_permissions(&temp, fs::Permissions::from_mode(mode))
        .map_err(|e| format!("chmod temp failed: {e}"))?;
    fs::rename(&temp, path).map_err(|e| {
        let _ = fs::remove_file(&temp);
        format!("rename failed: {e}")
    })
}

fn deployment_dir(
    root: &FsPath,
    project_ref: &str,
    deployment_id: &str,
) -> Result<PathBuf, Response> {
    if !valid_project_ref(project_ref) || !valid_deployment_id(deployment_id) {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Invalid project or deployment identity",
        ));
    }
    Ok(root.join(project_ref).join(deployment_id))
}

fn read_deployment_values(
    root: &FsPath,
    project_ref: &str,
    deployment_id: &str,
) -> Result<Option<Value>, String> {
    let path = root
        .join(project_ref)
        .join(deployment_id)
        .join("deployment.json");
    match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw)
            .map(Some)
            .map_err(|e| format!("invalid deployment.json: {e}")),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("read deployment.json failed: {err}")),
    }
}

fn write_deployment_value(
    root: &FsPath,
    project_ref: &str,
    deployment_id: &str,
    value: &Value,
) -> Result<(), String> {
    let dir = root.join(project_ref).join(deployment_id);
    fs::create_dir_all(dir.join("source"))
        .and_then(|_| fs::create_dir_all(dir.join("build")))
        .map_err(|e| format!("create deployment directories failed: {e}"))?;
    let mut encoded = serde_json::to_vec_pretty(value)
        .map_err(|e| format!("serialize deployment failed: {e}"))?;
    encoded.push(b'\n');
    atomic_write(&dir.join("deployment.json"), &encoded, 0o600)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn revision_for(value: &Value) -> String {
    sha256_hex(serde_json::to_string(value).unwrap_or_default().as_bytes())
}

fn with_deployment_revisions(mut value: Value) -> Value {
    if let Value::Object(ref mut obj) = value {
        let env = obj.get("env_vars").cloned().unwrap_or_else(|| json!({}));
        let env_revision = revision_for(&env);
        let config = json!({
            "build_command": obj.get("build_command").cloned().unwrap_or_else(|| json!("")),
            "output_dir": obj.get("output_dir").cloned().unwrap_or_else(|| json!("")),
            "install_command": obj.get("install_command").cloned().unwrap_or_else(|| json!("")),
            "node_version": obj.get("node_version").cloned().unwrap_or_else(|| json!("20")),
            "health_check_path": obj.get("health_check_path").cloned().unwrap_or_else(|| json!("/")),
        });
        obj.insert("env_revision".to_owned(), json!(env_revision));
        obj.insert(
            "configuration_revision".to_owned(),
            json!(revision_for(&config)),
        );
    }
    value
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
    if !valid_project_ref(&project_ref) {
        return json_error(StatusCode::BAD_REQUEST, "400", "Project ref is invalid");
    }
    let root = frontends_root();
    let project_root = root.join(&project_ref);
    let mut deployments = Vec::new();
    match fs::read_dir(&project_root) {
        Ok(entries) => {
            for entry in entries.flatten() {
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if !entry.path().is_dir() || !valid_deployment_id(&name) {
                    continue;
                }
                match read_deployment_values(&root, &project_ref, &name) {
                    Ok(Some(value)) => deployments.push(value),
                    Ok(None) => {}
                    Err(err) => {
                        return json_error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "FRONTEND_DEPLOYMENT_INVALID",
                            err,
                        );
                    }
                }
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FRONTEND_DEPLOYMENT_READ_FAILED",
                err.to_string(),
            );
        }
    }
    deployments.sort_by(|a, b| {
        a.get("created_at")
            .and_then(Value::as_str)
            .cmp(&b.get("created_at").and_then(Value::as_str))
    });
    Json(json!({ "deployments": deployments })).into_response()
}

pub async fn get_frontend_deployment(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let root = frontends_root();
    if let Err(resp) = deployment_dir(&root, &project_ref, &deployment_id) {
        return resp;
    }
    match read_deployment_values(&root, &project_ref, &deployment_id) {
        Ok(Some(value)) => Json(with_deployment_revisions(value)).into_response(),
        Ok(None) => json_error(StatusCode::NOT_FOUND, "404", "Deployment not found"),
        Err(err) => json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FRONTEND_DEPLOYMENT_INVALID",
            err,
        ),
    }
}

#[derive(Debug, Deserialize)]
pub struct CreateDeploymentRequest {
    name: String,
    framework: Option<String>,
    #[serde(default)]
    build_command: Option<String>,
    #[serde(default)]
    output_dir: Option<String>,
    #[serde(default)]
    install_command: Option<String>,
    #[serde(default)]
    node_version: Option<String>,
    #[serde(default)]
    health_check_path: Option<String>,
    #[serde(default)]
    https_redirect: Option<bool>,
    #[serde(default)]
    response_headers: Option<Map<String, Value>>,
    #[serde(default)]
    cache_rules: Option<Vec<Value>>,
    #[serde(default)]
    env_vars: Option<Map<String, Value>>,
    #[serde(default)]
    domain: Option<String>,
    #[serde(default)]
    custom_domains: Option<Vec<String>>,
}

pub async fn create_frontend_deployment(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CreateDeploymentRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_project_ref(&project_ref) {
        return json_error(StatusCode::BAD_REQUEST, "400", "Project ref is invalid");
    }
    let name = body.name.trim();
    if name.is_empty() || name.chars().count() > 100 || name.contains('\r') || name.contains('\n') {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Invalid frontend deployment name",
        );
    }
    let framework = body.framework.as_deref().unwrap_or("static").trim();
    if !FRAMEWORKS.contains(&framework) {
        return json_error(StatusCode::BAD_REQUEST, "400", "Invalid frontend framework");
    }
    let deployment_id = Uuid::new_v4().simple().to_string()[..8].to_owned();
    let base_domain = std::env::var("SUPACLOUD_BASE_DOMAIN")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "supacloud.local".to_owned());
    let domain = body
        .domain
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{deployment_id}.{base_domain}"));
    let now = now_utc_iso();
    let output_dir = body
        .output_dir
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or(if framework == "static" { "." } else { "dist" });
    let mut deployment = Map::new();
    deployment.insert("id".to_owned(), json!(deployment_id));
    deployment.insert("project_ref".to_owned(), json!(project_ref));
    deployment.insert("name".to_owned(), json!(name));
    deployment.insert("framework".to_owned(), json!(framework));
    deployment.insert("status".to_owned(), json!("pending"));
    deployment.insert("domain".to_owned(), json!(domain));
    deployment.insert(
        "custom_domains".to_owned(),
        json!(body.custom_domains.unwrap_or_default()),
    );
    deployment.insert(
        "build_command".to_owned(),
        json!(body.build_command.unwrap_or_default().trim()),
    );
    deployment.insert("output_dir".to_owned(), json!(output_dir));
    deployment.insert(
        "install_command".to_owned(),
        json!(body.install_command.unwrap_or_default().trim()),
    );
    deployment.insert(
        "node_version".to_owned(),
        json!(body.node_version.unwrap_or_else(|| "20".to_owned())),
    );
    deployment.insert(
        "health_check_path".to_owned(),
        json!(body.health_check_path.unwrap_or_else(|| "/".to_owned())),
    );
    if let Some(value) = body.https_redirect {
        deployment.insert("https_redirect".to_owned(), json!(value));
    }
    if let Some(value) = body.response_headers {
        if !value.is_empty() {
            deployment.insert("response_headers".to_owned(), Value::Object(value));
        }
    }
    if let Some(value) = body.cache_rules {
        if !value.is_empty() {
            deployment.insert("cache_rules".to_owned(), Value::Array(value));
        }
    }
    deployment.insert(
        "env_vars".to_owned(),
        Value::Object(body.env_vars.unwrap_or_default()),
    );
    deployment.insert("created_at".to_owned(), json!(now));
    deployment.insert("updated_at".to_owned(), json!(now));
    deployment.insert(
        "deployment_url".to_owned(),
        json!(format!("https://{domain}")),
    );
    let value = Value::Object(deployment);
    let root = frontends_root();
    if let Err(err) = write_deployment_value(&root, &project_ref, &deployment_id, &value) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FRONTEND_DEPLOYMENT_WRITE_FAILED",
            err,
        );
    }
    (StatusCode::CREATED, Json(value)).into_response()
}

#[derive(Debug, Deserialize)]
pub struct EnvEntry {
    name: String,
    value: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdateEnvRequest {
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    expected_revision: Option<String>,
    #[serde(default)]
    env_vars: Option<Map<String, Value>>,
    #[serde(default)]
    env_entries: Option<Vec<EnvEntry>>,
}

pub async fn update_frontend_env(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<UpdateEnvRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let root = frontends_root();
    if let Err(resp) = deployment_dir(&root, &project_ref, &deployment_id) {
        return resp;
    }
    if body.env_vars.is_some() == body.env_entries.is_some() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_ENV_INPUT",
            "Provide one environment representation",
        );
    }
    let mut value = match read_deployment_values(&root, &project_ref, &deployment_id) {
        Ok(Some(value)) => value,
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "404", "Deployment not found"),
        Err(err) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FRONTEND_DEPLOYMENT_INVALID",
                err,
            )
        }
    };
    let current = value.get("env_vars").cloned().unwrap_or_else(|| json!({}));
    let current_revision = revision_for(&current);
    if let Some(expected) = body.expected_revision.as_deref() {
        if expected != current_revision {
            return (
                StatusCode::CONFLICT,
                Json(json!({
                    "code": "ENVIRONMENT_REVISION_CONFLICT",
                    "message": "Frontend environment revision conflict",
                    "env_revision": current_revision
                })),
            )
                .into_response();
        }
    }
    let incoming = if let Some(vars) = body.env_vars {
        Value::Object(vars)
    } else {
        let mut map = Map::new();
        for entry in body.env_entries.unwrap_or_default() {
            map.insert(entry.name, json!(entry.value));
        }
        Value::Object(map)
    };
    let next = if body.mode.as_deref() == Some("replace") {
        incoming
    } else {
        let mut merged = current.as_object().cloned().unwrap_or_default();
        if let Some(entries) = incoming.as_object() {
            for (k, v) in entries {
                merged.insert(k.clone(), v.clone());
            }
        }
        Value::Object(merged)
    };
    if let Some(obj) = value.as_object_mut() {
        obj.insert("env_vars".to_owned(), next);
        obj.insert("updated_at".to_owned(), json!(now_utc_iso()));
    }
    if let Err(err) = write_deployment_value(&root, &project_ref, &deployment_id, &value) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FRONTEND_DEPLOYMENT_WRITE_FAILED",
            err,
        );
    }
    Json(with_deployment_revisions(value)).into_response()
}

async fn opsd_rpc(
    state: &ControlBffState,
    action: &str,
    payload: Value,
) -> Result<Value, Response> {
    let base = state.opsd_url.trim_end_matches('/');
    let url = format!("{base}/v1/ops/release-rpc/{action}");
    let mut request = state.http.post(&url).json(&payload);
    if let Ok(token) = std::env::var("OPSD_CONTROL_TOKEN") {
        let token = token.trim();
        if !token.is_empty() {
            request = request.bearer_auth(token);
        }
    }
    let upstream = request.send().await.map_err(|err| {
        json_error(
            StatusCode::BAD_GATEWAY,
            "OPSD_UNAVAILABLE",
            format!("SupaCloud opsd upstream is unavailable: {err}"),
        )
    })?;
    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let body: Value = upstream.json().await.unwrap_or_else(|_| json!({}));
    if status.is_success() && body.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(body.get("result").cloned().unwrap_or(Value::Null));
    }
    Err((status, Json(body)).into_response())
}

fn temporary_upload_path() -> PathBuf {
    // opsd runs with PrivateTmp=yes, so staging files under /tmp would be
    // invisible to the opsd RPC process. Use a shared, configurable directory.
    let dir = std::env::var("SUPACLOUD_CONTROL_BFF_UPLOAD_DIR")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/var/lib/supacloud/upload-staging"));
    let _ = fs::create_dir_all(&dir);
    dir.join(format!("supacloud-control-bff-upload-{}", Uuid::new_v4()))
}

#[derive(Debug, Default, Deserialize)]
pub struct ReleaseListQuery {
    cursor: Option<String>,
    limit: Option<String>,
}

pub async fn list_frontend_releases(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id)): Path<(String, String)>,
    Query(query): Query<ReleaseListQuery>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let limit = match query.limit.as_deref() {
        None => 50u64,
        Some(raw) => match raw.parse::<u64>() {
            Ok(value) if (1..=100).contains(&value) => value,
            _ => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "FRONTEND_RELEASE_PAGE_INVALID",
                    "Frontend release page limit must be 1-100",
                );
            }
        },
    };
    if let Some(cursor) = query.cursor.as_deref() {
        if !valid_sha256(cursor) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "FRONTEND_RELEASE_PAGE_INVALID",
                "Frontend release cursor is invalid",
            );
        }
    }
    let payload = json!({
        "projectRef": project_ref,
        "deploymentId": deployment_id,
        "cursor": query.cursor,
        "limit": limit
    });
    match opsd_rpc(&state, "frontend.list_releases", payload).await {
        Ok(value) => Json(value).into_response(),
        Err(resp) => resp,
    }
}

pub async fn get_active_frontend_release(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let payload = json!({
        "projectRef": project_ref,
        "deploymentId": deployment_id,
    });
    match opsd_rpc(&state, "frontend.active_snapshot", payload).await {
        Ok(value) => Json(value).into_response(),
        Err(resp) => resp,
    }
}

pub async fn get_rollback_frontend_release(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let payload = json!({
        "projectRef": project_ref,
        "deploymentId": deployment_id,
    });
    match opsd_rpc(&state, "frontend.rollback_snapshot", payload).await {
        Ok(value) => Json(value).into_response(),
        Err(resp) => resp,
    }
}

pub async fn get_frontend_release(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id, release_id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_sha256(&release_id) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "FRONTEND_RELEASE_ID_INVALID",
            "Release id must be a SHA-256 digest",
        );
    }
    let payload = json!({
        "projectRef": project_ref,
        "deploymentId": deployment_id,
        "releaseId": release_id,
    });
    match opsd_rpc(&state, "frontend.get_release", payload).await {
        Ok(value) => Json(json!({
            "project_ref": project_ref,
            "deployment_id": deployment_id,
            "release": value
        }))
        .into_response(),
        Err(resp) => resp,
    }
}

#[derive(Debug, Deserialize)]
pub struct ReleaseFilesRequest {
    files: Vec<Value>,
}

pub async fn plan_frontend_release(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<ReleaseFilesRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let payload = json!({
        "projectRef": project_ref,
        "deploymentId": deployment_id,
        "entries": body.files,
    });
    match opsd_rpc(&state, "frontend.plan_blobs", payload).await {
        Ok(value) => Json(value).into_response(),
        Err(resp) => resp,
    }
}

pub async fn upload_frontend_blob(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id, blob_sha)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if !valid_sha256(&blob_sha) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "FRONTEND_RELEASE_BLOB_INVALID",
            "Blob id must be a SHA-256 digest",
        );
    }
    let expected_sha = headers
        .get("x-supacloud-content-sha256")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&blob_sha);
    if expected_sha != blob_sha {
        return json_error(
            StatusCode::BAD_REQUEST,
            "FRONTEND_RELEASE_BLOB_INVALID",
            "Blob content digest header does not match path",
        );
    }
    let temp_path = temporary_upload_path();
    if let Err(err) = fs::write(&temp_path, &body) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FRONTEND_RELEASE_BLOB_STAGE_FAILED",
            err.to_string(),
        );
    }
    let payload = json!({
        "projectRef": project_ref,
        "deploymentId": deployment_id,
        "blobSha256": blob_sha,
        "expectedSha256": expected_sha,
        "blobPath": temp_path.to_string_lossy(),
    });
    let result = opsd_rpc(&state, "frontend.commit_blob", payload).await;
    let _ = fs::remove_file(&temp_path);
    match result {
        Ok(value) => {
            let status = if value.get("created").and_then(Value::as_bool) == Some(true) {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (status, Json(value)).into_response()
        }
        Err(resp) => resp,
    }
}

pub async fn assemble_frontend_release(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<ReleaseFilesRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let entries = body.files;
    let payload = json!({
        "projectRef": project_ref,
        "deploymentId": deployment_id,
        "entries": entries,
    });
    match opsd_rpc(&state, "frontend.assemble_blobs", payload).await {
        Ok(value) => (
            StatusCode::CREATED,
            Json(json!({
                "project_ref": project_ref,
                "deployment_id": deployment_id,
                "release": value
            })),
        )
            .into_response(),
        Err(resp) => resp,
    }
}

pub async fn create_frontend_release(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let expected_sha = headers
        .get("x-supacloud-content-sha256")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(expected) = expected_sha {
        if !valid_sha256(expected) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "FRONTEND_RELEASE_ARCHIVE_INVALID",
                "Archive digest header is invalid",
            );
        }
    }
    let temp_path = temporary_upload_path();
    if let Err(err) = fs::write(&temp_path, &body) {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FRONTEND_RELEASE_STAGE_FAILED",
            err.to_string(),
        );
    }
    let payload = json!({
        "projectRef": project_ref,
        "deploymentId": deployment_id,
        "expectedSha256": expected_sha,
        "archivePath": temp_path.to_string_lossy(),
    });
    let result = opsd_rpc(&state, "frontend.create_release", payload).await;
    let _ = fs::remove_file(&temp_path);
    match result {
        Ok(value) => (
            StatusCode::CREATED,
            Json(json!({
                "project_ref": project_ref,
                "deployment_id": deployment_id,
                "release": value
            })),
        )
            .into_response(),
        Err(resp) => resp,
    }
}

#[derive(Debug, Deserialize)]
pub struct ActivateReleaseRequest {
    mutation_id: String,
    expected_active_release_id: String,
    expected_activation_id: String,
}

pub async fn activate_frontend_release(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id, release_id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<ActivateReleaseRequest>,
) -> Response {
    let (principal, _) =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok(pair) => pair,
            Err(resp) => return resp,
        };
    if !valid_sha256(&release_id) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "FRONTEND_RELEASE_ID_INVALID",
            "Release id must be a SHA-256 digest",
        );
    }
    let payload = json!({
        "input": {
            "project_ref": project_ref,
            "deployment_id": deployment_id,
            "release_id": release_id,
            "expected_active_release_id": body.expected_active_release_id,
            "expected_activation_id": body.expected_activation_id,
            "mutation_id": body.mutation_id,
            "principal": {
                "type": principal.role_str(),
                "id": principal.principal_id()
            }
        }
    });
    match opsd_rpc(&state, "frontend.activate_release", payload).await {
        Ok(value) => Json(value).into_response(),
        Err(resp) => resp,
    }
}

#[derive(Debug, Deserialize)]
pub struct PruneRequest {
    keep: u64,
    dry_run: bool,
}

pub async fn prune_frontend_releases(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<PruneRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let payload = json!({
        "projectRef": project_ref,
        "deploymentId": deployment_id,
        "keep": body.keep,
        "dryRun": body.dry_run,
    });
    match opsd_rpc(&state, "frontend.prune_releases", payload).await {
        Ok(value) => Json(value).into_response(),
        Err(resp) => resp,
    }
}

pub async fn gc_frontend_blobs(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, deployment_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let payload = json!({
        "projectRef": project_ref,
        "deploymentId": deployment_id,
    });
    match opsd_rpc(&state, "frontend.gc_blobs", payload).await {
        Ok(value) => Json(value).into_response(),
        Err(resp) => resp,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deployment_metadata_round_trip_and_revision_is_stable() {
        let root = tempfile::tempdir().unwrap();
        let value = json!({
            "id": "daf062fa",
            "project_ref": "demo",
            "name": "site",
            "framework": "static",
            "env_vars": {"VITE_X": "1"},
            "build_command": "",
            "output_dir": "dist"
        });
        write_deployment_value(root.path(), "demo", "daf062fa", &value).unwrap();
        let loaded = read_deployment_values(root.path(), "demo", "daf062fa")
            .unwrap()
            .unwrap();
        assert_eq!(loaded["name"], "site");
        let revised = with_deployment_revisions(loaded);
        assert_eq!(revised["env_revision"].as_str().unwrap().len(), 64);
        assert_eq!(
            revised["configuration_revision"].as_str().unwrap().len(),
            64
        );
    }
}
