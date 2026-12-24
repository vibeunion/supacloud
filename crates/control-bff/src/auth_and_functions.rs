//! Wave 15: 2-phase GoTrue user deletion fence state machine, pure-Rust Edge Function
//! prebundled SHA-256 activation + `supacloud-edge-runtime bundle-function` delegation,
//! and `:8080` Storage/SDK compatibility gateway forwarding.

use crate::state::{
    authorize_project_route, json_error, now_utc_iso, ControlBffState, EdgeFunctionItem,
    UserDeletionFenceRecord, UserDeletionFenceStatus,
};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use supacloud_meta_db::crypto::sha256_hex;
use supacloud_runtime_core::proxy_stream::{
    append_upstream_response_headers, sanitize_proxy_request_headers,
};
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

fn legacy_auth_config_response(auth: &serde_json::Value) -> serde_json::Value {
    let object = auth.as_object();
    let get = |key: &str| object.and_then(|map| map.get(key));
    let get_present = |key: &str| get(key).filter(|value| !value.is_null());
    let bool_or = |key: &str, fallback: bool| {
        get(key)
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(fallback)
    };
    let bool_alias_or = |primary: &str, alias: &str, fallback: bool| {
        get_present(primary)
            .or_else(|| get_present(alias))
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(fallback)
    };
    let integer_alias_or = |primary: &str, alias: &str, fallback: i64| {
        get_present(primary)
            .or_else(|| get_present(alias))
            .and_then(serde_json::Value::as_i64)
            .unwrap_or(fallback)
    };
    let nullable_or = |key: &str| get(key).cloned().unwrap_or(serde_json::Value::Null);

    let enable_signup = bool_alias_or("enable_signup", "enable_signups", true);
    let disable_signup = bool_alias_or("disable_signup", "disable_signups", false);
    let site_url = get_present("site_url")
        .or_else(|| get_present("SITE_URL"))
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let uri_allow_list = get_present("uri_allow_list")
        .or_else(|| get_present("URI_ALLOW_LIST"))
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let jwt_expiry = integer_alias_or("jwt_expiry", "jwt_exp", 3600);
    let password_min_length = get("password_min_length")
        .and_then(serde_json::Value::as_i64)
        .filter(|value| (6..=128).contains(value))
        .unwrap_or(8);
    let password_required_characters = get("password_required_characters")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_owned();

    serde_json::json!({
        "enable_signup": enable_signup,
        "enable_signups": enable_signup,
        "enable_confirmations": bool_or("enable_confirmations", false),
        "double_confirm_changes": bool_or("double_confirm_changes", true),
        "manual_linking_enabled": bool_alias_or("manual_linking_enabled", "enable_manual_linking", false),
        "jwt_exp": jwt_expiry,
        "jwt_expiry": jwt_expiry,
        "disable_signup": disable_signup,
        "disable_signups": disable_signup,
        "mailer_autoconfirm": bool_or("mailer_autoconfirm", false),
        "mail_autoconfirm": bool_or("mailer_autoconfirm", false),
        "sms_autoconfirm": bool_or("sms_autoconfirm", false),
        "phone_autoconfirm": bool_or("sms_autoconfirm", false),
        "uri_allow_list": uri_allow_list,
        "site_url": site_url,
        "password_min_length": password_min_length,
        "password_required_characters": password_required_characters,
        "refresh_token_rotation_enabled": bool_alias_or(
            "refresh_token_rotation_enabled",
            "security_refresh_token_rotation_enabled",
            true,
        ),
        "security_refresh_token_reuse_interval": integer_alias_or(
            "security_refresh_token_reuse_interval",
            "security_refresh_token_rotation_reuse_interval",
            10,
        ),
        "security_update_password_require_reauthentication": bool_or(
            "security_update_password_require_reauthentication",
            true,
        ),
        "sessions_inactivity_timeout": nullable_or("sessions_inactivity_timeout"),
        "sessions_single_per_user": bool_or("sessions_single_per_user", false),
        "sessions_timebox": nullable_or("sessions_timebox"),
        "external_email_enabled": get("external_email_enabled").cloned().unwrap_or(serde_json::Value::Null),
        "external_phone_enabled": get("external_phone_enabled").cloned().unwrap_or(serde_json::Value::Null),
        "external_anonymous_users_enabled": get("external_anonymous_users_enabled").cloned().unwrap_or(serde_json::Value::Null),
        "saml_enabled": get("saml_enabled").cloned().unwrap_or(serde_json::Value::Null),
        "security_captcha_enabled": get("security_captcha_enabled").cloned().unwrap_or(serde_json::Value::Null),
        "security_captcha_provider": get("security_captcha_provider").cloned().unwrap_or_else(|| serde_json::json!("hcaptcha")),
        "experimental": get("experimental").cloned().unwrap_or_else(|| serde_json::json!({})),
    })
}

fn strip_auth_secret_fields(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (key, entry) in map {
                if matches!(
                    key.as_str(),
                    "client_secret"
                        | "secrets"
                        | "security_captcha_secret"
                        | "private_key"
                        | "private_key_next"
                        | "pass"
                        | "smtp_pass"
                ) {
                    continue;
                }
                out.insert(key.clone(), strip_auth_secret_fields(entry));
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(strip_auth_secret_fields).collect())
        }
        other => other.clone(),
    }
}

fn merge_json_objects(
    target: &mut serde_json::Map<String, serde_json::Value>,
    patch: &serde_json::Map<String, serde_json::Value>,
) {
    for (key, value) in patch {
        match (target.get_mut(key), value) {
            (Some(serde_json::Value::Object(existing)), serde_json::Value::Object(incoming)) => {
                merge_json_objects(existing, incoming)
            }
            _ => {
                target.insert(key.clone(), value.clone());
            }
        }
    }
}

async fn load_project_auth_settings(
    state: &ControlBffState,
    project_ref: &str,
) -> Result<serde_json::Value, Response> {
    if let Some(ref pool) = state.meta_pool {
        let client = pool.inner().get().await.map_err(|e| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "503",
                format!("control-plane database unavailable: {e}"),
            )
        })?;
        let row = client
            .query_opt(
                "SELECT COALESCE(config->'auth', '{}'::jsonb)
                 FROM public.projects
                 WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref],
            )
            .await
            .map_err(|e| {
                json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    format!("failed to load project auth config: {e}"),
                )
            })?;
        return match row {
            Some(row) => Ok(row.get::<_, serde_json::Value>(0)),
            None => Err(json_error(
                StatusCode::NOT_FOUND,
                "404",
                "Project not found",
            )),
        };
    }
    Ok(state
        .mem
        .lock()
        .auth_configs
        .get(project_ref)
        .cloned()
        .unwrap_or_else(|| serde_json::json!({})))
}

/// Legacy Studio-compatible `GET /v1/projects/{ref}/config/auth` contract.
/// SupAuth reads this route to resolve password policy and signup settings.
pub async fn get_legacy_auth_config(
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
    match load_project_auth_settings(&state, &project_ref).await {
        Ok(auth) => crate::vertical_domains::with_deprecation_headers(
            Json(legacy_auth_config_response(&auth)).into_response(),
            &format!("/v1/projects/{project_ref}/auth/config"),
        ),
        Err(resp) => resp,
    }
}

/// Legacy Studio-compatible `PATCH /v1/projects/{ref}/config/auth` contract.
pub async fn patch_legacy_auth_config(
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
    let sanitized_patch = strip_auth_secret_fields(&serde_json::Value::Object(patch_map));
    let current = match load_project_auth_settings(&state, &project_ref).await {
        Ok(auth) => auth,
        Err(resp) => return resp,
    };
    let mut merged = current.as_object().cloned().unwrap_or_default();
    if let serde_json::Value::Object(patch_object) = sanitized_patch {
        merge_json_objects(&mut merged, &patch_object);
    }
    let merged_value = serde_json::Value::Object(merged);
    if let Some(ref pool) = state.meta_pool {
        let client = match pool.inner().get().await {
            Ok(client) => client,
            Err(e) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "503",
                    format!("control-plane database unavailable: {e}"),
                )
            }
        };
        if let Err(e) = client
            .execute(
                "UPDATE public.projects
                 SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{auth}', $2::jsonb, true),
                     updated_at = NOW()
                 WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref, &merged_value],
            )
            .await
        {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "500",
                format!("failed to update project auth config: {e}"),
            );
        }
    } else {
        state
            .mem
            .lock()
            .auth_configs
            .insert(project_ref.clone(), merged_value.clone());
    }
    crate::vertical_domains::with_deprecation_headers(
        Json(legacy_auth_config_response(&merged_value)).into_response(),
        &format!("/v1/projects/{project_ref}/auth/config"),
    )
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

fn percent_decode_path(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn is_blocked_postrust_compat_path(raw_path: &str) -> bool {
    let stripped = raw_path.strip_prefix("/rest/v1").unwrap_or(raw_path);
    // Decode up to two passes to defeat double-encoding bypasses (e.g. %252e%252e, %61dmin)
    let decoded_once = percent_decode_path(stripped);
    let decoded_twice = percent_decode_path(&decoded_once);
    for candidate in [stripped, decoded_once.as_str(), decoded_twice.as_str()] {
        let lower = candidate.to_ascii_lowercase().replace('\\', "/");
        if lower.contains("..")
            || lower.contains('\0')
            || lower.starts_with("/rpc/pg_")
            || lower.starts_with("/rpc/_supacloud_")
            || lower.starts_with("/pg_catalog")
            || lower.starts_with("/information_schema")
        {
            return true;
        }
    }
    false
}

/// Unified `:8080` SDK & Storage compatibility reverse proxy forwarding `/storage/v1/*`,
/// `/rest/v1/*`, `/graphql/v1/*`, `/auth/v1/*`, and `/functions/v1/*` to `supacloud-data-gateway`.
pub async fn proxy_dataplane_compat(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if uri.path().starts_with("/rest/v1") && is_blocked_postrust_compat_path(uri.path()) {
        return json_error(
            StatusCode::FORBIDDEN,
            "POSTRUST_PATH_BLOCKED",
            "Requested Postrust system path is blocked on the public SDK gateway",
        );
    }
    let project_ref = compat_project_ref(&headers);
    forward_dataplane_to_gateway(&state, method, &uri, &headers, body, project_ref, &[]).await
}

/// 兼容已退役 Management API 的 `/v1/storage/:ref/transform/*` 与
/// `/v1/storage/image-transform/health`，转发到 data-gateway 的 Rust 实现。
/// 鉴权继续由 data-gateway 使用租户投影校验 `service_role`。
pub async fn proxy_storage_legacy_compat(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let project_ref = storage_legacy_project_ref(uri.path());
    forward_dataplane_to_gateway(&state, method, &uri, &headers, body, project_ref, &[]).await
}

fn storage_legacy_project_ref(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/v1/storage/")?;
    let (project_ref, _) = rest.split_once('/')?;
    let candidate = project_ref.trim();
    if candidate.is_empty() || candidate == "image-transform" {
        return None;
    }
    Some(candidate.to_owned())
}

/// 兼容已退役 Management API 的 `/v1/storage` 管理面（bucket / 文件 / 状态 / 旧对象渲染）。
/// 管理面先按 control-bff 的 admin 或项目 RBAC 完成鉴权，再以内部信任头转发给 data-gateway。
pub async fn proxy_storage_management_compat(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let project_ref = storage_legacy_management_project_ref(uri.path());
    match project_ref.as_deref() {
        Some(project_ref) => {
            if let Err(resp) =
                crate::state::authorize_project_route(&state, &method, &uri, &headers, project_ref)
                    .await
            {
                return resp;
            }
        }
        None => {
            if let Err(resp) = crate::state::authorize_admin(&state, &method, &uri, &headers).await
            {
                return resp;
            }
        }
    }
    let mut extra = Vec::new();
    let internal_token = state
        .master_token
        .clone()
        .or_else(|| std::env::var("DATA_GATEWAY_INTERNAL_TOKEN").ok())
        .or_else(|| std::env::var("MASTER_TOKEN").ok())
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    if let Some(token) = internal_token {
        extra.push(("x-supacloud-internal-auth".to_owned(), token));
    }
    let base_domain = std::env::var("SUPACLOUD_BASE_DOMAIN")
        .or_else(|_| std::env::var("BASE_DOMAIN"))
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    if let Some(base_domain) = base_domain {
        extra.push(("x-supacloud-base-domain".to_owned(), base_domain));
    }
    forward_dataplane_to_gateway(&state, method, &uri, &headers, body, project_ref, &extra).await
}

/// 旧 `/v1/storage/:ref/render/image/public/*` 公开对象别名，与 data-gateway 原生
/// `/storage/v1/render/image/public/*` 一样允许匿名访问（由 data-gateway 校验 bucket public）。
pub async fn proxy_storage_legacy_public_render(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let project_ref = storage_legacy_management_project_ref(uri.path());
    forward_dataplane_to_gateway(&state, method, &uri, &headers, body, project_ref, &[]).await
}

fn storage_legacy_management_project_ref(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/v1/storage/")?;
    let (first, _) = rest.split_once('/')?;
    let candidate = first.trim();
    if candidate.is_empty() || matches!(candidate, "status" | "default" | "migrate") {
        return None;
    }
    Some(candidate.to_owned())
}

#[allow(clippy::too_many_arguments)]
async fn forward_dataplane_to_gateway(
    state: &ControlBffState,
    method: Method,
    uri: &Uri,
    headers: &HeaderMap,
    body: Body,
    project_ref: Option<String>,
    extra_headers: &[(String, String)],
) -> Response {
    if headers.contains_key("x-supacloud-dataplane-hop") {
        return json_error(
            StatusCode::LOOP_DETECTED,
            "DATA_GATEWAY_LOOP_DETECTED",
            "Detected recursive storage/data-plane proxy loop between control-bff and data-gateway",
        );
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
    let mut req = state
        .proxy_http
        .request(method.clone(), &target)
        .header("x-supacloud-dataplane-hop", "1");
    let mut sanitized = HeaderMap::new();
    sanitize_proxy_request_headers(headers, &mut sanitized);
    for (k, v) in &sanitized {
        let lower = k.as_str().to_ascii_lowercase();
        if lower == "x-supacloud-dataplane-hop"
            || lower == "x-supacloud-internal-auth"
            || lower == "x-supacloud-base-domain"
        {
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
    for (name, value) in extra_headers {
        req = req.header(name.as_str(), value.as_str());
    }
    if !matches!(method, Method::GET | Method::HEAD) {
        req = req.body(reqwest::Body::wrap_stream(body.into_data_stream()));
    }

    match req.send().await {
        Ok(upstream) => {
            let status =
                StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut resp_headers = HeaderMap::new();
            // Hop-by-hop filtering keeps entity headers (including content-encoding)
            // and preserves multi-value headers such as Set-Cookie.
            append_upstream_response_headers(upstream.headers(), &mut resp_headers);
            let mut resp = Response::new(Body::from_stream(upstream.bytes_stream()));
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
    use axum::http::HeaderValue;

    #[test]
    fn storage_legacy_project_ref_extracts_path_prefix() {
        assert_eq!(
            storage_legacy_project_ref("/v1/storage/vxmnblbzsxzutzrjntyu/transform/bytes")
                .as_deref(),
            Some("vxmnblbzsxzutzrjntyu")
        );
        assert_eq!(
            storage_legacy_project_ref("/v1/storage/image-transform/health"),
            None
        );
        assert_eq!(storage_legacy_project_ref("/v1/storage/"), None);
    }

    #[test]
    fn storage_legacy_management_project_ref_extracts_path_prefix() {
        assert_eq!(
            storage_legacy_management_project_ref("/v1/storage/vxmnblbzsxzutzrjntyu/buckets")
                .as_deref(),
            Some("vxmnblbzsxzutzrjntyu")
        );
        assert_eq!(
            storage_legacy_management_project_ref("/v1/storage/status"),
            None
        );
        assert_eq!(
            storage_legacy_management_project_ref("/v1/storage/default/buckets"),
            None
        );
        assert_eq!(
            storage_legacy_management_project_ref("/v1/storage/migrate/job-1"),
            None
        );
    }

    #[tokio::test]
    async fn proxy_storage_legacy_compat_forwards_transform_path_and_project_header() {
        use axum::body::Bytes;
        use axum::routing::any;
        use axum::Router;
        use std::sync::{Arc, Mutex};
        use supacloud_meta_db::{
            ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
            MemoryAuditSink, StudioSessionManager,
        };

        type CapturedStorageLegacyRequest = (String, Option<String>, Option<String>, Vec<u8>);
        let captured: Arc<Mutex<Vec<CapturedStorageLegacyRequest>>> =
            Arc::new(Mutex::new(Vec::new()));
        let captured_for_route = Arc::clone(&captured);
        let upstream = Router::new().route(
            "/v1/storage/{project_ref}/transform/{*rest}",
            any(move |uri: Uri, headers: HeaderMap, body: Bytes| {
                let captured = Arc::clone(&captured_for_route);
                async move {
                    captured.lock().unwrap().push((
                        uri.path().to_owned(),
                        uri.query().map(str::to_owned),
                        headers
                            .get("x-supacloud-project-ref")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned),
                        body.to_vec(),
                    ));
                    (StatusCode::OK, "forwarded")
                }
            }),
        );
        let upstream_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind upstream");
        let upstream_addr = upstream_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream).await;
        });

        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let auth = ControlPlaneAuthResolver::new(
            None,
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let state = Arc::new(ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef-enc-key",
            "edge-runtime",
            format!("http://{upstream_addr}"),
            format!("{}://127.0.0.1:9", "http"),
        ));
        let app = crate::build_control_bff_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind bff");
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let response = reqwest::Client::new()
            .post(format!(
                "http://{addr}/v1/storage/vxmnblbzsxzutzrjntyu/transform/bytes?width=640&format=png"
            ))
            .bearer_auth("service-role-token")
            .header("content-type", "image/png")
            .body("image-bytes")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.text().await.unwrap(), "forwarded");
        let recorded = captured.lock().unwrap();
        assert_eq!(recorded.len(), 1);
        assert_eq!(
            recorded[0].0,
            "/v1/storage/vxmnblbzsxzutzrjntyu/transform/bytes"
        );
        assert_eq!(recorded[0].1.as_deref(), Some("width=640&format=png"));
        assert_eq!(recorded[0].2.as_deref(), Some("vxmnblbzsxzutzrjntyu"));
        assert_eq!(recorded[0].3, b"image-bytes");
    }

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

    #[test]
    fn legacy_auth_config_defaults_include_valid_password_policy() {
        let response = legacy_auth_config_response(&serde_json::json!({
            "enable_signup": false,
            "disable_signup": true,
            "password_required_characters": "abcdefghijklmnopqrstuvwxyz:ABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789",
            "site_url": "https://auth.example.test",
        }));
        assert_eq!(response["enable_signup"], serde_json::json!(false));
        assert_eq!(response["disable_signup"], serde_json::json!(true));
        assert_eq!(response["password_min_length"], serde_json::json!(8));
        assert_eq!(
            response["password_required_characters"],
            serde_json::json!("abcdefghijklmnopqrstuvwxyz:ABCDEFGHIJKLMNOPQRSTUVWXYZ:0123456789")
        );
        assert_eq!(
            response["site_url"],
            serde_json::json!("https://auth.example.test")
        );
    }

    #[test]
    fn legacy_auth_config_patch_strips_secret_fields() {
        let patch = strip_auth_secret_fields(&serde_json::json!({
            "password_min_length": 10,
            "security_captcha_secret": "secret",
            "external": { "github": { "client_secret": "secret", "enabled": true } },
        }));
        assert_eq!(patch["password_min_length"], serde_json::json!(10));
        assert!(patch.get("security_captcha_secret").is_none());
        assert!(patch["external"]["github"].get("client_secret").is_none());
    }
}
