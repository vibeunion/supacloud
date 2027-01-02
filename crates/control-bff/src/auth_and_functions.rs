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

fn canonical_auth_config_response(auth: &serde_json::Value) -> serde_json::Value {
    let mut normalized = match legacy_auth_config_response(auth) {
        serde_json::Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    let sanitized = strip_auth_secret_fields(auth);
    if let serde_json::Value::Object(raw_map) = sanitized {
        for (k, v) in raw_map {
            normalized.insert(k, v);
        }
    }
    let site_url = normalized
        .get("site_url")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| serde_json::json!("http://localhost:3000"));
    normalized.entry("SITE_URL".to_owned()).or_insert(site_url);
    let disable_signup = normalized
        .get("disable_signup")
        .cloned()
        .unwrap_or(serde_json::Value::Bool(false));
    normalized
        .entry("DISABLE_SIGNUP".to_owned())
        .or_insert(disable_signup);
    let jwt_exp = normalized
        .get("jwt_expiry")
        .cloned()
        .unwrap_or_else(|| serde_json::json!(3600));
    normalized.entry("JWT_EXP".to_owned()).or_insert(jwt_exp);
    normalized
        .entry("EXTERNAL_EMAIL_ENABLED".to_owned())
        .or_insert_with(|| serde_json::json!(true));
    normalized
        .entry("auth_engine".to_owned())
        .or_insert_with(|| serde_json::json!("ferriskey"));
    normalized
        .entry("mfa_max_enrolled_factors".to_owned())
        .or_insert_with(|| serde_json::json!(10));
    serde_json::Value::Object(normalized)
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
        "smtp_host": get("smtp_host").cloned().unwrap_or(serde_json::Value::Null),
        "smtp_port": get("smtp_port").cloned().unwrap_or(serde_json::Value::Null),
        "smtp_user": get("smtp_user").cloned().unwrap_or(serde_json::Value::Null),
        "smtp_admin_email": get("smtp_admin_email").cloned().unwrap_or(serde_json::Value::Null),
        "smtp_sender_name": get("smtp_sender_name").cloned().unwrap_or(serde_json::Value::Null),
        "smtp_max_frequency": get("smtp_max_frequency").cloned().unwrap_or(serde_json::Value::Null),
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
    match load_project_auth_settings(&state, &project_ref).await {
        Ok(auth) => Json(canonical_auth_config_response(&auth)).into_response(),
        Err(resp) => resp,
    }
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
    if let Some(captcha_secret) = patch_map
        .get("security_captcha_secret")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "***")
    {
        if let Err(err) = supacloud_auth_broker::tencent_sms::write_control_secret(
            &*state,
            &project_ref,
            "captcha",
            "security_captcha_secret",
            captcha_secret,
        )
        .await
        {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "500",
                format!("failed to persist CAPTCHA secret: {err}"),
            );
        }
    }
    if let Some(smtp_pass) = patch_map
        .get("smtp_pass")
        .or_else(|| patch_map.get("pass"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "***")
    {
        if let Err(err) = supacloud_auth_broker::tencent_sms::write_control_secret(
            &*state,
            &project_ref,
            "notification",
            "smtp_pass",
            smtp_pass,
        )
        .await
        {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "500",
                format!("failed to persist SMTP password: {err}"),
            );
        }
    }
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
    let jwt_exp_opt = merged_value
        .get("jwt_expiry")
        .or_else(|| merged_value.get("jwt_exp"))
        .and_then(serde_json::Value::as_i64)
        .filter(|v| (60..=604_800).contains(v));
    let smtp_host_opt = merged_value
        .get("smtp_host")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if jwt_exp_opt.is_some() || smtp_host_opt.is_some() {
        if let Some(project) =
            crate::runtime_material::load_project_material(&state, &project_ref).await
        {
            if let Some(fk) =
                crate::ferriskey_routes::resolve_ferriskey_project_config(&state, &project)
            {
                if fk.explicit_url || state.meta_pool.is_some() {
                    let mut realm_patch = serde_json::Map::new();
                    realm_patch.insert(
                        "default_signing_algorithm".to_owned(),
                        serde_json::json!("ES256"),
                    );
                    if let Some(jwt_exp) = jwt_exp_opt {
                        realm_patch.insert(
                            "access_token_lifetime".to_owned(),
                            serde_json::json!(jwt_exp),
                        );
                    }
                    if let Some(smtp_host) = smtp_host_opt {
                        let smtp_pass =
                            supacloud_auth_broker::tencent_sms::read_control_secret_plain(
                                &*state,
                                &project_ref,
                                "notification",
                                "smtp_pass",
                            )
                            .await
                            .unwrap_or_default();
                        let smtp_port = merged_value
                            .get("smtp_port")
                            .and_then(serde_json::Value::as_u64)
                            .unwrap_or(587);
                        let smtp_user = merged_value
                            .get("smtp_user")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("");
                        let smtp_from = merged_value
                            .get("smtp_admin_email")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("");
                        let smtp_name = merged_value
                            .get("smtp_sender_name")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("SupaCloud");
                        realm_patch.insert(
                            "smtp_server".to_owned(),
                            serde_json::json!({
                                "host": smtp_host,
                                "port": smtp_port,
                                "from": smtp_from,
                                "from_display_name": smtp_name,
                                "user": smtp_user,
                                "password": smtp_pass,
                                "starttls": true,
                            }),
                        );
                    }
                    fk.put_realm_settings_json(&state.http, serde_json::Value::Object(realm_patch))
                        .await;
                }
            }
        }
    }
    crate::auth_surfaces::sync_gotrue_sms_via_opsd(&state, &project_ref).await;
    Json(canonical_auth_config_response(&merged_value)).into_response()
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
    let ext = crate::wechat_auth::load_external_providers_map(&state, &project_ref).await;
    let sms_resp = supacloud_auth_broker::tencent_sms::get_auth_sms(
        axum::extract::State(Arc::clone(&state)),
        axum::extract::Path(project_ref.clone()),
        Method::GET,
        uri,
        headers,
    )
    .await;
    let phone_enabled = axum::body::to_bytes(sms_resp.into_body(), 32 * 1024)
        .await
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .and_then(|v| v.get("enabled").and_then(serde_json::Value::as_bool))
        .unwrap_or(false);
    let mut items = vec![
        serde_json::json!({ "name": "email", "enabled": true }),
        serde_json::json!({ "name": "phone", "enabled": phone_enabled }),
    ];
    for key in [
        "github",
        "google",
        "gitlab",
        "apple",
        "azure",
        "discord",
        "wechat",
        "wechat_miniprogram",
        "wechat_mp",
    ] {
        let entry = ext.get(key);
        let enabled = entry
            .and_then(|v| v.get("enabled"))
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let client_id = entry
            .and_then(|v| v.get("client_id"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        items.push(serde_json::json!({
            "name": key,
            "enabled": enabled,
            "client_id": client_id,
        }));
    }
    Json(serde_json::json!({ "providers": items })).into_response()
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
    let search_q = uri
        .query()
        .and_then(|q| {
            url::form_urlencoded::parse(q.as_bytes())
                .find(|(k, _)| k == "search" || k == "filter")
                .map(|(_, v)| v.into_owned())
        })
        .unwrap_or_default();
    if let Some((_proj, _fk, fk_client)) =
        crate::ferriskey_lifecycle::resolve_live_ferriskey_client(&state, &project_ref).await
    {
        if let Ok(raw_users) = fk_client.list_users_filtered(&search_q).await {
            let mapped: Vec<serde_json::Value> = raw_users
                .iter()
                .map(crate::ferriskey_lifecycle::map_ferriskey_user_to_supabase_json)
                .collect();
            return Json(serde_json::json!({
                "users": mapped,
                "total": mapped.len(),
                "aud": "authenticated",
            }))
            .into_response();
        }
    }
    if let Ok(client) = crate::project_migrations::resolve_tenant_client(&state, &project_ref).await
    {
        if let Ok(rows) = client
            .query(
                "SELECT id::text, email, email_confirmed_at, phone,
                        COALESCE(raw_user_meta_data, '{}'::jsonb),
                        COALESCE(raw_app_meta_data, '{}'::jsonb),
                        banned_until, created_at, updated_at
                 FROM auth.users
                 WHERE deleted_at IS NULL
                 ORDER BY created_at DESC NULLS LAST
                 LIMIT 200",
                &[],
            )
            .await
        {
            let users: Vec<serde_json::Value> = rows
                .into_iter()
                .map(|r| {
                    serde_json::json!({
                        "id": r.get::<_, String>(0),
                        "aud": "authenticated",
                        "role": "authenticated",
                        "email": r.get::<_, Option<String>>(1),
                        "email_confirmed_at": r.get::<_, Option<std::time::SystemTime>>(2).map(|t| format_iso8601_utc_ms(system_time_to_ms(t))),
                        "phone": r.get::<_, Option<String>>(3),
                        "user_metadata": r.get::<_, serde_json::Value>(4),
                        "app_metadata": r.get::<_, serde_json::Value>(5),
                        "banned_until": r.get::<_, Option<std::time::SystemTime>>(6).map(|t| format_iso8601_utc_ms(system_time_to_ms(t))),
                        "created_at": r.get::<_, Option<std::time::SystemTime>>(7).map(|t| format_iso8601_utc_ms(system_time_to_ms(t))),
                        "updated_at": r.get::<_, Option<std::time::SystemTime>>(8).map(|t| format_iso8601_utc_ms(system_time_to_ms(t))),
                    })
                })
                .collect();
            return Json(serde_json::json!({
                "users": users,
                "total": users.len(),
                "aud": "authenticated",
            }))
            .into_response();
        }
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

    // Phase 2: Issue live FerrisKey (or GoTrue) admin deletion and sync tenant PG auth.users.
    let mut failure: Option<String> = None;
    let mut handled_by_ferriskey = false;
    if let Some((_proj, _fk, fk_client)) =
        crate::ferriskey_lifecycle::resolve_live_ferriskey_client(&state, &project_ref).await
    {
        handled_by_ferriskey = true;
        let fk_res = if query.should_soft_delete {
            let mut patch = serde_json::Map::new();
            patch.insert("enabled".to_owned(), serde_json::Value::Bool(false));
            fk_client
                .patch_user_fields(&user_id, &patch)
                .await
                .map(|_| true)
        } else {
            fk_client.delete_user_by_id(&user_id).await
        };
        match fk_res {
            Ok(_) => {
                crate::ferriskey_lifecycle::sync_user_mirror_to_tenant_pg(
                    &state,
                    &project_ref,
                    &user_id,
                    Some(query.should_soft_delete),
                    None,
                )
                .await;
                state
                    .mem
                    .lock()
                    .auth_users
                    .get_mut(&project_ref)
                    .map(|m| m.remove(&user_id));
            }
            Err(err) => {
                failure = Some(format!("FerrisKey admin delete failed: {}", err.message));
            }
        }
    }
    if !handled_by_ferriskey {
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
        state
            .mem
            .lock()
            .auth_users
            .get_mut(&project_ref)
            .map(|m| m.remove(&user_id));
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
    let mut files = std::collections::BTreeMap::new();
    files.insert("index.ts".to_owned(), source_code.to_owned());
    bundle_function_files(edge_runtime_bin, &files, "index.ts", false).await
}

pub(crate) async fn bundle_function_files(
    edge_runtime_bin: &str,
    files: &std::collections::BTreeMap<String, String>,
    entrypoint: &str,
    minify: bool,
) -> Result<(String, String, usize), String> {
    let dir = tempfile::tempdir().map_err(|e| format!("tempdir failed: {e}"))?;
    let src_dir = dir.path().join("src");
    std::fs::create_dir_all(&src_dir).map_err(|e| format!("create bundle src dir failed: {e}"))?;
    for (rel_path, content) in files {
        let dest = src_dir.join(rel_path);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("create bundle parent dir failed: {e}"))?;
        }
        std::fs::write(&dest, content)
            .map_err(|e| format!("write bundle file {rel_path} failed: {e}"))?;
    }
    let entry_path = src_dir.join(entrypoint);
    let out_dir = dir.path().join("out");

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
    if minify {
        cmd.arg("--minify");
    }

    let output = tokio::time::timeout(Duration::from_secs(60), cmd.output())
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

    let root = crate::project_functions::functions_root();
    let use_disk = state.meta_pool.is_some()
        || std::env::var_os("SUPACLOUD_FUNCTIONS_DIR").is_some()
        || std::env::var_os("EDGE_FUNCTIONS_DIR").is_some()
        || root.is_dir();
    if use_disk {
        let req = crate::project_functions::DeployProjectFunctionRequest {
            code: body.code.clone(),
            prebundled: body.prebundled,
            expected_sha256: None,
            artifact_sha256: body.artifact_sha256.clone(),
            expected_active_version: None,
            expected_activation_id: None,
            verify_jwt: Some(body.verify_jwt),
            bytecode: None,
            compat_epoch: None,
            compat_flags: None,
            background_routes: None,
            framework: None,
            capabilities: None,
            limits: None,
            minify: None,
        };
        let resp = crate::project_functions::deploy_project_function(
            State(Arc::clone(&state)),
            Path((project_ref.clone(), slug.to_owned())),
            method,
            uri,
            headers,
            Json(req),
        )
        .await;
        if !resp.status().is_success() {
            return resp;
        }
        let raw = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap_or_default();
        let parsed: serde_json::Value =
            serde_json::from_slice(&raw).unwrap_or_else(|_| serde_json::json!({}));
        let ver = parsed
            .get("version")
            .and_then(serde_json::Value::as_str)
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(1);
        let sha = parsed
            .get("artifact_sha256")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
            .unwrap_or(artifact_sha256);
        let item = EdgeFunctionItem {
            slug: slug.to_owned(),
            version: ver,
            verify_jwt: body.verify_jwt,
            artifact_sha256: sha,
            size_bytes,
            prebundled: body.prebundled,
            status: "ACTIVE".to_owned(),
            updated_at: now_utc_iso(),
        };
        state
            .mem
            .lock()
            .functions
            .entry(project_ref)
            .or_default()
            .insert(slug.to_owned(), item.clone());
        return (StatusCode::CREATED, Json(item)).into_response();
    }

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

#[cfg(test)]
fn compat_project_ref(headers: &HeaderMap) -> Option<String> {
    if let Some(explicit) = headers
        .get("x-supacloud-project-ref")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('_'))
    {
        return Some(explicit.to_owned());
    }
    let host = headers.get("host").and_then(|v| v.to_str().ok())?;
    supacloud_contracts::project_ref_from_api_host(host)
}

fn percent_decode_path(input: &str) -> String {
    percent_encoding::percent_decode_str(input)
        .decode_utf8_lossy()
        .into_owned()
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
/// `/rest/v1/*`, and `/graphql/v1/*` to `supacloud-data-gateway`.
///
/// Bare `/functions/v1/*` invocation on Management HTTP is retired; Edge Functions must be
/// invoked via the explicit tenant data-plane API origin.
pub async fn proxy_dataplane_compat(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    extensions: axum::http::Extensions,
    body: Body,
) -> Response {
    if uri.path() == "/functions/v1" || uri.path().starts_with("/functions/v1/") {
        return json_error(
            StatusCode::NOT_FOUND,
            "MANAGEMENT_FUNCTIONS_PREFIX_RETIRED",
            "Bare /functions/v1/* invocation on Management HTTP is retired; invoke Edge Functions via the project data-plane API origin",
        );
    }
    if uri.path().starts_with("/rest/v1") && is_blocked_postrust_compat_path(uri.path()) {
        return json_error(
            StatusCode::FORBIDDEN,
            "POSTRUST_PATH_BLOCKED",
            "Requested Postrust system path is blocked on the public SDK gateway",
        );
    }
    let peer_addr = extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|ci| ci.0);
    let trusted_proxy =
        supacloud_runtime_core::proxy_stream::is_trusted_reverse_proxy_peer(peer_addr);
    let explicit_hdr = if trusted_proxy {
        headers
            .get("x-supacloud-project-ref")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('_'))
            .map(str::to_owned)
    } else {
        None
    };
    let project_ref = match explicit_hdr {
        Some(found) => Some(found),
        None => {
            match crate::runtime_material::resolve_project_ref_by_host(
                &state,
                &headers,
                Some(&uri),
                trusted_proxy,
            )
            .await
            {
                Ok(Some(found)) => Some(found),
                Ok(None) => None,
                Err(_) => {
                    return json_error(
                        StatusCode::CONFLICT,
                        "AMBIGUOUS_TENANT_HOST",
                        "Ambiguous custom domain configuration",
                    );
                }
            }
        }
    };
    forward_dataplane_to_gateway(&state, method, &uri, &headers, body, project_ref, &[]).await
}

pub(crate) fn internal_storage_proxy_headers(state: &ControlBffState) -> Vec<(String, String)> {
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
    extra
}

pub(crate) async fn forward_storage_management_to_gateway(
    state: &ControlBffState,
    method: Method,
    uri: &Uri,
    headers: &HeaderMap,
    body: Body,
    project_ref: Option<String>,
) -> Response {
    let extra = internal_storage_proxy_headers(state);
    forward_dataplane_to_gateway(state, method, uri, headers, body, project_ref, &extra).await
}

fn canonical_project_storage_ref(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/v1/projects/")?;
    let (project_ref, tail) = rest.split_once('/')?;
    let candidate = project_ref.trim();
    if candidate.is_empty() || !(tail == "storage" || tail.starts_with("storage/")) {
        return None;
    }
    Some(candidate.to_owned())
}

/// Canonical project-scoped storage management proxy (`/v1/projects/{project_ref}/storage/*`).
pub async fn proxy_project_storage_management(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let Some(project_ref) = canonical_project_storage_ref(uri.path()) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Missing project_ref in canonical project storage route",
        );
    };
    if let Err(resp) =
        crate::state::authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    forward_storage_management_to_gateway(&state, method, &uri, &headers, body, Some(project_ref))
        .await
}

/// Canonical project-scoped media transform proxy (`/v1/projects/{project_ref}/storage/transform/*`).
/// `data-gateway` validates tenant `service_role` credentials against its signed snapshot projection.
pub async fn proxy_project_storage_transform(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let project_ref = canonical_project_storage_ref(uri.path());
    forward_dataplane_to_gateway(&state, method, &uri, &headers, body, project_ref, &[]).await
}

/// Canonical platform-scoped storage management proxy (`/v1/platform/storage/*`).
pub async fn proxy_platform_storage_management(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = crate::state::authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    forward_storage_management_to_gateway(&state, method, &uri, &headers, body, None).await
}

/// Canonical platform image-transform health check (`GET /v1/platform/storage/image-transform/health`).
pub async fn proxy_platform_image_transform_health(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    forward_dataplane_to_gateway(&state, method, &uri, &headers, body, None, &[]).await
}

/// Retired Management API `/v1/storage/:ref/transform/*` & `/v1/storage/image-transform/health`
/// tombstone returning `410 LEGACY_STORAGE_PREFIX_RETIRED` with RFC successor headers.
pub async fn proxy_storage_legacy_compat(uri: Uri) -> Response {
    crate::legacy_api_governance::retired_legacy_v1_storage_response(
        uri.path(),
        "control_bff_transform",
    )
}

/// Retired Management API `/v1/storage/*` management tombstone returning
/// `410 LEGACY_STORAGE_PREFIX_RETIRED` with RFC successor headers after authorization.
pub async fn proxy_storage_management_compat(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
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
    crate::legacy_api_governance::retired_legacy_v1_storage_response(
        uri.path(),
        "control_bff_management",
    )
}

/// Retired `/v1/storage/:ref/render/image/public/*` public object render tombstone
/// returning `410 LEGACY_STORAGE_PREFIX_RETIRED` with RFC successor headers.
pub async fn proxy_storage_legacy_public_render(uri: Uri) -> Response {
    crate::legacy_api_governance::retired_legacy_v1_storage_response(
        uri.path(),
        "control_bff_public_render",
    )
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

    // The edge gateway stamps `x-supacloud-project-ref` on routed requests, while
    // `Host` is stripped before forwarding to data-gateway. Always strip incoming
    // `x-project-ref` / `x-supacloud-project-ref` and re-stamp only when a real
    // tenant `project_ref` is resolved.
    let mut req = state
        .proxy_http
        .request(method.clone(), &target)
        .header("x-supacloud-dataplane-hop", "1");
    let mut sanitized = HeaderMap::new();
    sanitize_proxy_request_headers(headers, &mut sanitized);
    for (k, v) in &sanitized {
        let lower = k.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "x-supacloud-dataplane-hop"
                | "x-supacloud-internal-auth"
                | "x-supacloud-base-domain"
                | "x-project-ref"
                | "x-supabase-project"
                | "x-supacloud-project-ref"
        ) {
            continue;
        }
        req = req.header(k, v);
    }
    if let Some(project_ref) = project_ref {
        req = req.header("x-supacloud-project-ref", project_ref);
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
    async fn proxy_project_storage_transform_forwards_canonical_path_and_project_header() {
        use axum::body::Bytes;
        use axum::routing::any;
        use axum::Router;
        use std::sync::{Arc, Mutex};
        use supacloud_meta_db::{
            ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
            MemoryAuditSink, StudioSessionManager,
        };

        type CapturedStorageCanonicalRequest = (String, Option<String>, Option<String>, Vec<u8>);
        let captured: Arc<Mutex<Vec<CapturedStorageCanonicalRequest>>> =
            Arc::new(Mutex::new(Vec::new()));
        let captured_for_route = Arc::clone(&captured);
        let upstream = Router::new().route(
            "/v1/projects/{project_ref}/storage/transform/{*rest}",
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
                "http://{addr}/v1/projects/vxmnblbzsxzutzrjntyu/storage/transform/bytes?width=640&format=png"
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
            "/v1/projects/vxmnblbzsxzutzrjntyu/storage/transform/bytes"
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
        assert_eq!(compat_project_ref(&headers), None);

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

        let mut custom_host = HeaderMap::new();
        custom_host.insert("host", HeaderValue::from_static("sapi.seagoo.top"));
        assert_eq!(compat_project_ref(&custom_host), None);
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

    #[tokio::test]
    async fn legacy_v1_storage_tombstones_unconditionally_return_410_with_successor_links() {
        use axum::body::to_bytes;
        use supacloud_meta_db::{
            ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
            MemoryAuditSink, StudioSessionManager,
        };

        assert_eq!(
            canonical_project_storage_ref(
                "/v1/projects/vxmnblbzsxzutzrjntyu/storage/buckets/demo/files"
            )
            .as_deref(),
            Some("vxmnblbzsxzutzrjntyu")
        );
        assert_eq!(
            canonical_project_storage_ref("/v1/platform/storage/status"),
            None
        );

        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-test-token".to_owned()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let state = Arc::new(ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef-enc-key",
            "edge-runtime",
            format!("{}://127.0.0.1:9", "http"),
            format!("{}://127.0.0.1:9", "http"),
        ));
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer master-test-token"),
        );

        let unauth_mgmt = proxy_storage_management_compat(
            State(Arc::clone(&state)),
            Method::GET,
            "/v1/storage/status".parse().unwrap(),
            HeaderMap::new(),
        )
        .await;
        assert_eq!(unauth_mgmt.status(), StatusCode::UNAUTHORIZED);

        let mgmt_resp = proxy_storage_management_compat(
            State(state),
            Method::GET,
            "/v1/storage/status".parse().unwrap(),
            headers,
        )
        .await;
        assert_eq!(mgmt_resp.status(), StatusCode::GONE);
        assert_eq!(
            mgmt_resp
                .headers()
                .get("deprecation")
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );
        assert_eq!(
            mgmt_resp
                .headers()
                .get("link")
                .and_then(|v| v.to_str().ok()),
            Some("</v1/platform/storage/status>; rel=\"successor-version\"")
        );
        assert!(mgmt_resp.headers().contains_key("warning"));

        let transform_resp = proxy_storage_legacy_compat(
            "/v1/storage/vxmnblbzsxzutzrjntyu/transform/pdf/meta"
                .parse()
                .unwrap(),
        )
        .await;
        assert_eq!(transform_resp.status(), StatusCode::GONE);
        let bytes = to_bytes(transform_resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["code"], "LEGACY_STORAGE_PREFIX_RETIRED");
        assert_eq!(
            body["successor"],
            "/v1/projects/vxmnblbzsxzutzrjntyu/storage/transform/pdf/meta"
        );

        let render_resp = proxy_storage_legacy_public_render(
            "/v1/storage/vxmnblbzsxzutzrjntyu/render/image/public/avatars/logo.png"
                .parse()
                .unwrap(),
        )
        .await;
        assert_eq!(render_resp.status(), StatusCode::GONE);
        assert_eq!(
            render_resp
                .headers()
                .get("link")
                .and_then(|v| v.to_str().ok()),
            Some("</storage/v1/render/image/public/avatars/logo.png>; rel=\"successor-version\"")
        );
    }

    #[tokio::test]
    async fn canonical_auth_surfaces_and_retired_management_fallbacks_behave_deterministically() {
        use axum::body::to_bytes;
        use supacloud_meta_db::{
            ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
            MemoryAuditSink, StudioSessionManager,
        };

        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-secret".to_owned()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let state = Arc::new(ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef-enc-key",
            "edge-runtime",
            format!("{}://127.0.0.1:9", "http"),
            format!("{}://127.0.0.1:9", "http"),
        ));
        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            HeaderValue::from_static("Bearer master-secret"),
        );
        let proj = "vxmnblbzsxzutzrjntyu";

        // 1. Canonical /auth/templates GET, PUT (structured), PATCH (MAILER_SUBJECTS_*), and DELETE (reset).
        let get_tpl = crate::auth_surfaces::get_auth_templates(
            State(Arc::clone(&state)),
            Path(proj.to_owned()),
            Method::GET,
            format!("/v1/projects/{proj}/auth/templates")
                .parse()
                .unwrap(),
            headers.clone(),
        )
        .await;
        assert_eq!(get_tpl.status(), StatusCode::OK);
        let get_json: serde_json::Value =
            serde_json::from_slice(&to_bytes(get_tpl.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(
            get_json["templates"]["confirmation"]["subject"],
            "Confirm Your Email"
        );
        assert_eq!(
            get_json["MAILER_SUBJECTS_CONFIRMATION"],
            "Confirm Your Email"
        );

        let put_tpl = crate::auth_surfaces::put_auth_templates(
            State(Arc::clone(&state)),
            Path(proj.to_owned()),
            Method::PUT,
            format!("/v1/projects/{proj}/auth/templates")
                .parse()
                .unwrap(),
            headers.clone(),
            axum::Json(serde_json::json!({
                "templates": {
                    "confirmation": { "subject": "Welcome!", "content": "<p>Welcome</p>" }
                }
            })),
        )
        .await;
        assert_eq!(put_tpl.status(), StatusCode::OK);
        let put_json: serde_json::Value =
            serde_json::from_slice(&to_bytes(put_tpl.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(put_json["saved"], true);
        assert_eq!(put_json["templates"]["confirmation"]["subject"], "Welcome!");
        assert_eq!(put_json["MAILER_SUBJECTS_CONFIRMATION"], "Welcome!");

        let del_tpl = crate::auth_surfaces::delete_auth_templates(
            State(Arc::clone(&state)),
            Path(proj.to_owned()),
            Method::DELETE,
            format!("/v1/projects/{proj}/auth/templates")
                .parse()
                .unwrap(),
            headers.clone(),
        )
        .await;
        assert_eq!(del_tpl.status(), StatusCode::OK);
        let del_json: serde_json::Value =
            serde_json::from_slice(&to_bytes(del_tpl.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(del_json["reset"], true);
        assert_eq!(
            del_json["templates"]["confirmation"]["subject"],
            "Confirm Your Email"
        );

        // 2. Canonical /auth/factors list & /auth/users/{user_id}/factors/{factor_id} delete.
        state.mem.lock().auth_user_factors.insert(
            (proj.to_owned(), "user-1".to_owned()),
            vec![serde_json::json!({ "id": "fac-1", "factor_type": "totp", "status": "verified" })],
        );
        let list_fac = crate::auth_surfaces::list_project_auth_factors(
            State(Arc::clone(&state)),
            Path(proj.to_owned()),
            Method::GET,
            format!("/v1/projects/{proj}/auth/factors?page=1&limit=20")
                .parse()
                .unwrap(),
            headers.clone(),
        )
        .await;
        assert_eq!(list_fac.status(), StatusCode::OK);
        let list_fac_json: serde_json::Value =
            serde_json::from_slice(&to_bytes(list_fac.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(list_fac_json["total"], 1);
        assert_eq!(list_fac_json["items"][0]["user_id"], "user-1");

        // 3. Retired /config/storage & /config/auth fail closed on vertical_domains with 410 Gone.
        let retired_cfg = crate::vertical_domains::get_vertical_resource_handler(
            State(Arc::clone(&state)),
            Path((proj.to_owned(), "config".to_owned(), "storage".to_owned())),
            Method::GET,
            format!("/v1/projects/{proj}/config/storage")
                .parse()
                .unwrap(),
            headers.clone(),
        )
        .await;
        assert_eq!(retired_cfg.status(), StatusCode::GONE);
        let retired_cfg_json: serde_json::Value =
            serde_json::from_slice(&to_bytes(retired_cfg.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(retired_cfg_json["code"], "LEGACY_CONFIG_ROUTE_RETIRED");
        assert_eq!(
            retired_cfg_json["successor"],
            format!("/v1/projects/{proj}/storage/config")
        );

        // 4. Bare /functions/v1/* on Management HTTP fails closed (404 MANAGEMENT_FUNCTIONS_PREFIX_RETIRED).
        let mut fn_headers = headers;
        fn_headers.insert(
            "x-supacloud-project-ref",
            HeaderValue::from_static("vxmnblbzsxzutzrjntyu"),
        );
        let retired_fn = proxy_dataplane_compat(
            State(state),
            Method::POST,
            "/functions/v1/hello".parse().unwrap(),
            fn_headers,
            axum::http::Extensions::new(),
            Body::empty(),
        )
        .await;
        assert_eq!(retired_fn.status(), StatusCode::NOT_FOUND);
        let retired_fn_json: serde_json::Value =
            serde_json::from_slice(&to_bytes(retired_fn.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(
            retired_fn_json["code"],
            "MANAGEMENT_FUNCTIONS_PREFIX_RETIRED"
        );
    }
}
