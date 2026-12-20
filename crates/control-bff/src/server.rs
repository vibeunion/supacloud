//! Unified `:8080` `axum 0.8` SupaCloud control-plane BFF router & multicall CLI runner.

use crate::auth::{
    constant_time_eq, format_studio_session_cookie, is_cli_session_token,
    is_cross_origin_browser_request, is_disabled_mutation_reconciliation,
    is_same_origin_studio_request, is_valid_cli_state, is_valid_code_challenge,
    is_valid_loopback_redirect_uri, is_valid_project_ref, normalize_device_user_code,
    read_studio_session_token, AuthPrincipal, AuthRole, CliSessionStore, LoginOutcome,
    StudioSessionStore, STUDIO_COOKIE_MAX_AGE_SECS,
};
use crate::config::{ControlBffConfig, AVAILABLE_REGIONS, SUPABASE_COMPAT_API_VERSION};
use crate::observability::{observability_middleware, RequestMetricsRegistry};
use crate::process_role::{
    get_process_role_capabilities, is_server_startup_invocation, resolve_management_process_role,
    start_worker_health_server,
};
use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{any, delete, get, post};
use axum::{Json, Router};
use jiff::Timestamp;
use parking_lot::RwLock;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use supacloud_meta_db::{
    init_control_plane_database, MetaDbPool, MetaDbPoolOptions,
    CONTROL_PLANE_DATABASE_FINGERPRINT_ENV, CONTROL_PLANE_DATABASE_SNAPSHOT_ENV,
};
use supacloud_studio_host::{
    handle_acme_challenge, serve_studio_try_files, StudioHostConfig, StudioHostState,
};
use tokio::net::TcpListener;
use tracing::info;
use url::Url;

#[derive(Clone)]
pub struct ControlBffState {
    pub config: Arc<ControlBffConfig>,
    pub db_pool: Option<MetaDbPool>,
    pub studio_sessions: Arc<StudioSessionStore>,
    pub cli_sessions: Arc<CliSessionStore>,
    pub metrics: Arc<RequestMetricsRegistry>,
    pub studio_host: StudioHostState,
    pub draining: Arc<AtomicBool>,
    pub http_client: reqwest::Client,
}

impl ControlBffState {
    pub fn new(config: ControlBffConfig) -> Result<Self, String> {
        let db_pool = MetaDbPool::new(&MetaDbPoolOptions {
            database_url: config.database_url.clone(),
            max_size: 20,
            connect_timeout: Duration::from_secs(5),
            application_name: "supacloud-control-bff".to_owned(),
        })
        .ok();

        let studio_sessions = StudioSessionStore::new(
            config.dashboard_username.clone(),
            config.dashboard_password.clone(),
        );
        let cli_sessions = CliSessionStore::new();
        let metrics = RequestMetricsRegistry::new();
        let is_dev = matches!(config.node_env.as_str(), "development" | "test");
        let studio_host = StudioHostState::new(StudioHostConfig {
            web_console_dir: config.web_console_dir.clone(),
            acme_http_webroot: config.acme_http_webroot.clone(),
            fallback_not_built_message: if is_dev {
                "DEV mode: run 'bun run build:all' to build SPA assets.".to_owned()
            } else {
                "App Assets Not Built.".to_owned()
            },
        });
        let http_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?;

        Ok(Self {
            config: Arc::new(config),
            db_pool,
            studio_sessions,
            cli_sessions,
            metrics,
            studio_host,
            draining: Arc::new(AtomicBool::new(false)),
            http_client,
        })
    }

    pub fn authenticate(
        &self,
        headers: &HeaderMap,
    ) -> Result<AuthPrincipal, (StatusCode, &'static str)> {
        if let Some(auth_raw) = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
        {
            let Some(token) = auth_raw
                .strip_prefix("Bearer ")
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return Err((StatusCode::UNAUTHORIZED, "Invalid Authorization header"));
            };
            if !self.config.master_token.is_empty()
                && constant_time_eq(token.as_bytes(), self.config.master_token.as_bytes())
            {
                return Ok(AuthPrincipal {
                    role: AuthRole::Master,
                    principal_id: "master".to_owned(),
                    project_ref: None,
                });
            }
            if is_cli_session_token(token) {
                if let Some(sess) = self.cli_sessions.verify_token(token) {
                    let role = if sess.scope == "project" {
                        AuthRole::Project
                    } else {
                        AuthRole::Admin
                    };
                    return Ok(AuthPrincipal {
                        role,
                        principal_id: sess.username,
                        project_ref: sess.project_ref,
                    });
                }
                return Err((StatusCode::UNAUTHORIZED, "Invalid or expired CLI session"));
            }
            return Err((StatusCode::UNAUTHORIZED, "Invalid token"));
        }

        if let Some(cookie_tok) = read_studio_session_token(headers) {
            if let Some(sess) = self.studio_sessions.verify(&cookie_tok) {
                return Ok(AuthPrincipal {
                    role: AuthRole::Admin,
                    principal_id: sess.username,
                    project_ref: None,
                });
            }
            return Err((StatusCode::UNAUTHORIZED, "Session expired"));
        }

        Err((
            StatusCode::UNAUTHORIZED,
            "Missing authentication credentials",
        ))
    }
}

fn client_ip_from_headers(headers: &HeaderMap) -> String {
    headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1")
        .to_owned()
}

fn is_studio_compat_request(headers: &HeaderMap) -> bool {
    if headers
        .get("x-supacloud-ui-host")
        .and_then(|v| v.to_str().ok())
        == Some("studio")
    {
        return true;
    }
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    host.starts_with("studio.") || host.starts_with("studio-")
}

async fn health_handler(State(state): State<ControlBffState>) -> Response {
    let ts = Timestamp::now().to_string();
    if state.draining.load(Ordering::Relaxed) {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": "draining", "timestamp": ts })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(json!({ "status": "ok", "timestamp": ts })),
    )
        .into_response()
}

async fn health_live_handler() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(json!({ "status": "ok", "live": true, "timestamp": Timestamp::now().to_string() })),
    )
}

async fn health_ready_handler(State(state): State<ControlBffState>) -> Response {
    if state.draining.load(Ordering::Relaxed) {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": "draining", "ready": false })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(json!({ "status": "ready", "ready": true })),
    )
        .into_response()
}

async fn version_handler(State(state): State<ControlBffState>) -> impl IntoResponse {
    Json(json!({
        "version": state.config.version,
        "environment": state.config.node_env,
        "api_version": SUPABASE_COMPAT_API_VERSION,
    }))
}

async fn metrics_handler(State(state): State<ControlBffState>, headers: HeaderMap) -> Response {
    if let Some(ref expected) = state.config.metrics_token {
        let provided = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            .map(str::trim)
            .unwrap_or("");
        if !constant_time_eq(provided.as_bytes(), expected.as_bytes()) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "message": "Unauthorized" })),
            )
                .into_response();
        }
    }
    (
        StatusCode::OK,
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain; version=0.0.4"),
        )],
        state.metrics.render_prometheus(),
    )
        .into_response()
}

async fn regions_handler(State(state): State<ControlBffState>, headers: HeaderMap) -> Response {
    if let Err((code, msg)) = state.authenticate(&headers) {
        return (
            code,
            Json(json!({ "message": msg, "code": code.as_u16().to_string() })),
        )
            .into_response();
    }
    Json(json!(AVAILABLE_REGIONS)).into_response()
}

#[derive(Debug, Deserialize)]
struct LoginBody {
    username: String,
    password: String,
}

async fn studio_login_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> Response {
    if is_cross_origin_browser_request(&headers, "http") {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "success": false,
                "message": "Cross-origin login request denied",
                "code": "403"
            })),
        )
            .into_response();
    }
    if body.username.is_empty() || body.username.len() > 320 || body.password.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(
                json!({ "success": false, "message": "Invalid credentials format", "code": "400" }),
            ),
        )
            .into_response();
    }
    match state.studio_sessions.login(
        &body.username,
        &body.password,
        &client_ip_from_headers(&headers),
    ) {
        LoginOutcome::Success {
            token,
            username,
            expires_at,
        } => {
            let cookie = format_studio_session_cookie(&token, STUDIO_COOKIE_MAX_AGE_SECS);
            (
                StatusCode::OK,
                [(header::SET_COOKIE, cookie)],
                Json(json!({
                    "success": true,
                    "username": username,
                    "expires_at": expires_at.to_string(),
                })),
            )
                .into_response()
        }
        LoginOutcome::InvalidCredentials => (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "success": false,
                "message": "Invalid username or password",
                "code": "401"
            })),
        )
            .into_response(),
        LoginOutcome::Locked { retry_after_secs } => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, retry_after_secs.to_string())],
            Json(json!({
                "success": false,
                "message": "Too many failed login attempts",
                "code": "429"
            })),
        )
            .into_response(),
    }
}

async fn studio_refresh_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
) -> Response {
    if !is_same_origin_studio_request(&headers, "http") {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "success": false,
                "message": "Cross-origin session request denied",
                "code": "403"
            })),
        )
            .into_response();
    }
    let refreshed =
        read_studio_session_token(&headers).and_then(|tok| state.studio_sessions.refresh(&tok));
    let Some((next_tok, sess)) = refreshed else {
        let clear = format_studio_session_cookie("", 0);
        return (
            StatusCode::UNAUTHORIZED,
            [(header::SET_COOKIE, clear)],
            Json(json!({ "success": false, "message": "Session expired", "code": "401" })),
        )
            .into_response();
    };
    let cookie = format_studio_session_cookie(&next_tok, STUDIO_COOKIE_MAX_AGE_SECS);
    (
        StatusCode::OK,
        [(header::SET_COOKIE, cookie)],
        Json(json!({
            "success": true,
            "username": sess.username,
            "expires_at": sess.expires_at.to_string(),
        })),
    )
        .into_response()
}

async fn studio_session_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
) -> Response {
    let session =
        read_studio_session_token(&headers).and_then(|tok| state.studio_sessions.verify(&tok));
    let Some(sess) = session else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "valid": false, "message": "Session expired", "code": "401" })),
        )
            .into_response();
    };
    (
        StatusCode::OK,
        Json(json!({
            "valid": true,
            "username": sess.username,
            "expires_at": sess.expires_at.to_string(),
        })),
    )
        .into_response()
}

async fn studio_logout_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
) -> Response {
    if !is_same_origin_studio_request(&headers, "http") {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "success": false,
                "message": "Cross-origin session request denied",
                "code": "403"
            })),
        )
            .into_response();
    }
    if let Some(tok) = read_studio_session_token(&headers) {
        state.studio_sessions.revoke(&tok);
    }
    let clear = format_studio_session_cookie("", 0);
    (
        StatusCode::OK,
        [(header::SET_COOKIE, clear)],
        Json(json!({ "success": true })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
struct CliAuthorizeBody {
    state: String,
    code_challenge: String,
    redirect_uri: String,
    scope: String,
    project_ref: Option<String>,
    label: Option<String>,
}

async fn cli_authorize_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
    Json(body): Json<CliAuthorizeBody>,
) -> Response {
    if !is_same_origin_studio_request(&headers, "http") {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "ok": false, "message": "Cross-origin CLI authorization denied", "code": "403" })),
        )
            .into_response();
    }
    let Some(studio_sess) =
        read_studio_session_token(&headers).and_then(|t| state.studio_sessions.verify(&t))
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "message": "Studio login required", "code": "401" })),
        )
            .into_response();
    };
    if !is_valid_cli_state(&body.state)
        || !is_valid_code_challenge(&body.code_challenge)
        || !is_valid_loopback_redirect_uri(&body.redirect_uri)
        || !matches!(body.scope.as_str(), "admin" | "project")
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": "Invalid CLI authorization parameters", "code": "400" })),
        )
            .into_response();
    }
    let target_ref = if body.scope == "project" {
        let candidate = body.project_ref.as_deref().unwrap_or("").trim();
        if !is_valid_project_ref(candidate) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "message": "Valid project_ref is required for project scope", "code": "400" })),
            )
                .into_response();
        }
        Some(candidate.to_owned())
    } else {
        None
    };

    let (code, expires_at) = state.cli_sessions.authorize_pkce(
        &studio_sess.username,
        &body.scope,
        target_ref,
        body.label,
        &body.code_challenge,
        &body.redirect_uri,
    );
    let mut redirect_url = Url::parse(&body.redirect_uri).unwrap();
    redirect_url
        .query_pairs_mut()
        .append_pair("code", &code)
        .append_pair("state", &body.state);

    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "redirect_url": redirect_url.to_string(),
            "expires_at": expires_at.to_string(),
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
struct CliCompleteBody {
    code: String,
    code_verifier: String,
    redirect_uri: String,
}

async fn cli_complete_handler(
    State(state): State<ControlBffState>,
    Json(body): Json<CliCompleteBody>,
) -> Response {
    let Ok((access_token, sess)) =
        state
            .cli_sessions
            .complete_pkce(&body.code, &body.code_verifier, &body.redirect_uri)
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "message": "Invalid or expired CLI login code", "code": "401" })),
        )
            .into_response();
    };
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "access_token": access_token,
            "username": sess.username,
            "scope": sess.scope,
            "project_ref": sess.project_ref,
            "label": sess.label,
            "expires_at": sess.expires_at.to_string(),
        })),
    )
        .into_response()
}

async fn cli_session_inspect_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
) -> Response {
    let Some(raw) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "authenticated": false, "message": "Missing Authorization header", "code": "401" })),
        )
            .into_response();
    };
    let Some(token) = raw
        .strip_prefix("Bearer ")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "authenticated": false, "message": "Invalid token", "code": "401" })),
        )
            .into_response();
    };

    if is_cli_session_token(token) {
        let Some(sess) = state.cli_sessions.verify_token(token) else {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "authenticated": false, "message": "Invalid or expired CLI session", "code": "401" })),
            )
                .into_response();
        };
        return (
            StatusCode::OK,
            Json(json!({
                "authenticated": true,
                "kind": "cli_session",
                "username": sess.username,
                "scope": sess.scope,
                "project_ref": sess.project_ref,
                "label": sess.label,
                "expires_at": sess.expires_at.to_string(),
            })),
        )
            .into_response();
    }

    if let Ok(principal) = state.authenticate(&headers) {
        return (
            StatusCode::OK,
            Json(json!({
                "authenticated": true,
                "kind": principal.role,
                "username": principal.principal_id,
                "scope": if principal.role == AuthRole::Project { "project" } else { "admin" },
                "project_ref": principal.project_ref,
                "label": "",
                "expires_at": Value::Null,
            })),
        )
            .into_response();
    }

    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "authenticated": false, "message": "Invalid token", "code": "401" })),
    )
        .into_response()
}

async fn cli_logout_handler(State(state): State<ControlBffState>, headers: HeaderMap) -> Response {
    let Some(token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "message": "Missing Authorization header", "code": "401" })),
        )
            .into_response();
    };
    if !is_cli_session_token(token) {
        return Json(json!({ "ok": true, "revoked": false })).into_response();
    }
    let revoked = state.cli_sessions.revoke_token(token);
    Json(json!({ "ok": true, "revoked": revoked })).into_response()
}

#[derive(Debug, Default, Deserialize)]
struct CliDeviceStartBody {
    label: Option<String>,
    project_ref: Option<String>,
    scope: Option<String>,
}

async fn cli_device_start_handler(
    State(state): State<ControlBffState>,
    Json(body): Json<CliDeviceStartBody>,
) -> Response {
    if let Some(ref r) = body.project_ref {
        if !is_valid_project_ref(r.trim()) {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "message": "Invalid project_ref", "code": "400" })),
            )
                .into_response();
        }
    }
    let (device_code, user_code, expires_in, interval) = state
        .cli_sessions
        .start_device_flow(body.label, body.project_ref.clone());
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    params.append_pair("user_code", &user_code);
    if let Some(r) = body
        .project_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        params.append_pair("project_ref", r);
    }
    if let Some(sc) = body.scope.as_deref() {
        params.append_pair("scope", sc);
    }
    Json(json!({
        "ok": true,
        "device_code": device_code,
        "user_code": user_code,
        "verification_path": "/cli-login",
        "verification_uri_complete": format!("/cli-login?{}", params.finish()),
        "expires_in": expires_in,
        "interval": interval,
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
struct CliDeviceApproveBody {
    user_code: String,
    decision: String,
    scope: Option<String>,
    project_ref: Option<String>,
}

async fn cli_device_approve_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
    Json(body): Json<CliDeviceApproveBody>,
) -> Response {
    if !is_same_origin_studio_request(&headers, "http") {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "ok": false, "message": "Cross-origin CLI authorization denied", "code": "403" })),
        )
            .into_response();
    }
    let Some(studio_sess) =
        read_studio_session_token(&headers).and_then(|t| state.studio_sessions.verify(&t))
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "message": "Studio login required", "code": "401" })),
        )
            .into_response();
    };
    let Some(normalized) = normalize_device_user_code(&body.user_code) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "message": "Invalid user code format", "code": "400" })),
        )
            .into_response();
    };
    let approve = match body.decision.as_str() {
        "approve" => true,
        "deny" => false,
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "message": "Invalid decision", "code": "400" })),
            )
                .into_response()
        }
    };
    let Some(status_str) = state.cli_sessions.decide_device_flow(
        &normalized,
        approve,
        &studio_sess.username,
        body.scope,
        body.project_ref,
    ) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "message": "Device code not found or expired", "code": "404" })),
        )
            .into_response();
    };
    Json(json!({ "ok": true, "status": status_str, "user_code": normalized })).into_response()
}

#[derive(Debug, Deserialize)]
struct CliDevicePollBody {
    device_code: String,
}

async fn cli_device_poll_handler(
    State(state): State<ControlBffState>,
    Json(body): Json<CliDevicePollBody>,
) -> Response {
    match state.cli_sessions.poll_device_flow(&body.device_code) {
        Ok(None) => Json(json!({ "status": "pending", "interval": 5 })).into_response(),
        Ok(Some((token, sess))) => Json(json!({
            "status": "approved",
            "access_token": token,
            "username": sess.username,
            "scope": sess.scope,
            "project_ref": sess.project_ref,
            "label": sess.label,
            "expires_at": sess.expires_at.to_string(),
        }))
        .into_response(),
        Err(reason) => Json(json!({ "status": reason })).into_response(),
    }
}

async fn cli_sessions_list_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
) -> Response {
    let Some(_) =
        read_studio_session_token(&headers).and_then(|t| state.studio_sessions.verify(&t))
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "message": "Studio login required", "code": "401" })),
        )
            .into_response();
    };
    let now = Timestamp::now();
    let list: Vec<Value> = state
        .cli_sessions
        .list_sessions()
        .into_iter()
        .map(|s| {
            let active = s.revoked_at.is_none() && s.expires_at > now;
            json!({
                "id": s.id,
                "username": s.username,
                "scope": s.scope,
                "project_ref": s.project_ref,
                "label": s.label,
                "created_at": s.created_at.to_string(),
                "last_seen_at": s.last_seen_at.to_string(),
                "expires_at": s.expires_at.to_string(),
                "revoked_at": s.revoked_at.map(|t| t.to_string()),
                "active": active,
            })
        })
        .collect();
    Json(json!({ "sessions": list })).into_response()
}

async fn cli_sessions_delete_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if !is_same_origin_studio_request(&headers, "http") {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "ok": false, "message": "Cross-origin CLI session request denied", "code": "403" })),
        )
            .into_response();
    }
    let Some(_) =
        read_studio_session_token(&headers).and_then(|t| state.studio_sessions.verify(&t))
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "message": "Studio login required", "code": "401" })),
        )
            .into_response();
    };
    let revoked = state.cli_sessions.revoke_by_id(&id);
    Json(json!({ "ok": true, "revoked": revoked })).into_response()
}

async fn studio_compat_organizations_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
) -> Response {
    if !is_studio_compat_request(&headers) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": "Route not found", "code": "404" })),
        )
            .into_response();
    }
    if let Err((code, msg)) = state.authenticate(&headers) {
        return (
            code,
            Json(json!({ "message": msg, "code": code.as_u16().to_string() })),
        )
            .into_response();
    }
    Json(json!([{ "id": 1, "name": "SupaCloud", "slug": "supacloud" }])).into_response()
}

async fn query_studio_compat_projects(state: &ControlBffState) -> Vec<Value> {
    let Some(ref pool) = state.db_pool else {
        return Vec::new();
    };
    let Ok(client) = pool.inner().get().await else {
        return Vec::new();
    };
    let Ok(rows) = client
        .query(
            "SELECT id::text, ref, name, COALESCE(region, 'local') AS region,
                    COALESCE(status, 'ACTIVE_HEALTHY') AS status,
                    db_name, db_user, created_at::text, updated_at::text
             FROM projects
             WHERE deleted_at IS NULL
             ORDER BY created_at DESC",
            &[],
        )
        .await
    else {
        return Vec::new();
    };
    rows.into_iter()
        .map(|r| {
            let pref: String = r.get("ref");
            let status: String = r.get("status");
            let db_name: String = r.get("db_name");
            let db_user: String = r.get("db_user");
            json!({
                "id": r.get::<_, String>("id"),
                "ref": pref,
                "name": r.get::<_, String>("name"),
                "status": status.to_ascii_uppercase(),
                "region": r.get::<_, String>("region"),
                "organization_id": "default",
                "cloud_provider": "localhost",
                "inserted_at": r.get::<_, Option<String>>("created_at"),
                "updated_at": r.get::<_, Option<String>>("updated_at"),
                "database": {
                    "host": "localhost",
                    "name": db_name,
                    "user": db_user,
                    "port": 5432,
                    "pool_size": 20,
                },
                "api": { "url": "" },
                "studio": { "url": "" },
                "services": [],
                "rest": {},
                "realtime": false,
            })
        })
        .collect()
}

async fn studio_compat_projects_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
) -> Response {
    if !is_studio_compat_request(&headers) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": "Route not found", "code": "404" })),
        )
            .into_response();
    }
    if let Err((code, msg)) = state.authenticate(&headers) {
        return (
            code,
            Json(json!({ "message": msg, "code": code.as_u16().to_string() })),
        )
            .into_response();
    }
    Json(Value::Array(query_studio_compat_projects(&state).await)).into_response()
}

async fn studio_compat_project_detail_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
    AxumPath(project_ref): AxumPath<String>,
) -> Response {
    if !is_studio_compat_request(&headers) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": "Route not found", "code": "404" })),
        )
            .into_response();
    }
    if let Err((code, msg)) = state.authenticate(&headers) {
        return (
            code,
            Json(json!({ "message": msg, "code": code.as_u16().to_string() })),
        )
            .into_response();
    }
    let projects = query_studio_compat_projects(&state).await;
    let found = projects
        .iter()
        .find(|p| p.get("ref").and_then(Value::as_str) == Some(project_ref.as_str()))
        .cloned()
        .or_else(|| {
            (project_ref == "default")
                .then(|| projects.first().cloned())
                .flatten()
        });
    match found {
        Some(proj) => Json(proj).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": "Project not found", "code": "404" })),
        )
            .into_response(),
    }
}

async fn studio_compat_profile_handler(
    State(state): State<ControlBffState>,
    headers: HeaderMap,
) -> Response {
    if !is_studio_compat_request(&headers) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": "Route not found", "code": "404" })),
        )
            .into_response();
    }
    if let Err((code, msg)) = state.authenticate(&headers) {
        return (
            code,
            Json(json!({ "message": msg, "code": code.as_u16().to_string() })),
        )
            .into_response();
    }
    let projects = query_studio_compat_projects(&state).await;
    Json(json!({
        "id": 1,
        "primary_email": "admin@supacloud.local",
        "username": "admin",
        "first_name": "Admin",
        "last_name": "User",
        "organizations": [{
            "id": 1,
            "name": "SupaCloud",
            "slug": "supacloud",
            "projects": projects,
        }],
    }))
    .into_response()
}

async fn grafana_proxy_handler(
    State(state): State<ControlBffState>,
    req: Request<Body>,
) -> Response {
    if let Err((code, msg)) = state.authenticate(req.headers()) {
        return (
            code,
            Json(json!({ "message": msg, "code": code.as_u16().to_string() })),
        )
            .into_response();
    }
    let base = state.config.grafana_url.trim_end_matches('/');
    let path_and_q = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/grafana");
    let target_url = format!("{base}{path_and_q}");

    let method = req.method().clone();
    let req_headers = req.headers().clone();
    let Ok(body_bytes) = axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await else {
        return (StatusCode::PAYLOAD_TOO_LARGE, "Payload too large").into_response();
    };

    let mut builder = state.http_client.request(method, &target_url);
    for (name, val) in &req_headers {
        if !matches!(
            name.as_str(),
            "host"
                | "connection"
                | "transfer-encoding"
                | "content-length"
                | "cookie"
                | "authorization"
        ) {
            builder = builder.header(name, val);
        }
    }
    if !body_bytes.is_empty() {
        builder = builder.body(body_bytes);
    }

    match builder.send().await {
        Ok(up_resp) => {
            let status = up_resp.status();
            let up_headers = up_resp.headers().clone();
            let bytes = up_resp.bytes().await.unwrap_or_default();
            let mut resp_builder = Response::builder().status(status);
            for (k, v) in &up_headers {
                if !matches!(k.as_str(), "transfer-encoding" | "connection") {
                    resp_builder = resp_builder.header(k, v);
                }
            }
            resp_builder.body(Body::from(bytes)).unwrap()
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(
                json!({ "message": format!("Grafana upstream unavailable: {err}"), "code": "502" }),
            ),
        )
            .into_response(),
    }
}

async fn acme_bridge_handler(
    State(state): State<ControlBffState>,
    path: AxumPath<String>,
) -> Response {
    handle_acme_challenge(State(state.studio_host), path).await
}

async fn fallback_handler(State(state): State<ControlBffState>, req: Request<Body>) -> Response {
    if is_disabled_mutation_reconciliation(req.method(), req.uri().path()) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "Mutation reconciliation is not permitted" })),
        )
            .into_response();
    }
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": "Route not found", "code": "404" })),
        )
            .into_response();
    }
    serve_studio_try_files(State(state.studio_host), req).await
}

pub fn build_control_bff_router(state: ControlBffState) -> Router {
    let metrics = state.metrics.clone();
    Router::new()
        .route("/health", get(health_handler))
        .route("/health/live", get(health_live_handler))
        .route("/health/ready", get(health_ready_handler))
        .route("/version", get(version_handler))
        .route("/v1/version", get(version_handler))
        .route("/metrics", get(metrics_handler))
        .route("/v1/regions", get(regions_handler))
        .route("/auth/login", post(studio_login_handler))
        .route("/auth/refresh", post(studio_refresh_handler))
        .route("/auth/session", get(studio_session_handler))
        .route("/auth/logout", post(studio_logout_handler))
        .route("/auth/cli/authorize", post(cli_authorize_handler))
        .route("/auth/cli/complete", post(cli_complete_handler))
        .route("/auth/cli/session", get(cli_session_inspect_handler))
        .route("/auth/cli/logout", post(cli_logout_handler))
        .route("/auth/cli/device", post(cli_device_start_handler))
        .route("/auth/cli/device/approve", post(cli_device_approve_handler))
        .route("/auth/cli/device/poll", post(cli_device_poll_handler))
        .route("/auth/cli/sessions", get(cli_sessions_list_handler))
        .route(
            "/auth/cli/sessions/{id}",
            delete(cli_sessions_delete_handler),
        )
        .route(
            "/platform/organizations",
            get(studio_compat_organizations_handler),
        )
        .route("/platform/projects", get(studio_compat_projects_handler))
        .route(
            "/platform/projects/{ref}",
            get(studio_compat_project_detail_handler),
        )
        .route("/platform/profile", get(studio_compat_profile_handler))
        .route(
            "/api/platform/organizations",
            get(studio_compat_organizations_handler),
        )
        .route(
            "/api/platform/projects",
            get(studio_compat_projects_handler),
        )
        .route(
            "/api/platform/projects/{ref}",
            get(studio_compat_project_detail_handler),
        )
        .route("/api/platform/profile", get(studio_compat_profile_handler))
        .route(
            "/.well-known/acme-challenge/{token}",
            get(acme_bridge_handler),
        )
        .route("/grafana", any(grafana_proxy_handler))
        .route("/grafana/{*path}", any(grafana_proxy_handler))
        .fallback(fallback_handler)
        .layer(middleware::from_fn(move |req, next| {
            observability_middleware(metrics.clone(), req, next)
        }))
        .with_state(state)
}

pub async fn run_control_bff_cli(args: &[String]) -> i32 {
    let _ = Query::<HashMap<String, String>>::try_from_uri;
    let config = ControlBffConfig::from_env();

    if args.len() == 1 && (args[0] == "--version" || args[0] == "-v") {
        println!("SupaCloud Version: {}", config.version);
        return 0;
    }

    if args.len() == 1
        && (args[0] == "--systemd-unit-helper-sha256" || args[0] == "--postrust-launcher-sha256")
    {
        supacloud_opsd::entry::run_opsd_with_args(args).await;
        return 0;
    }

    if args.iter().any(|a| a == "--init-db") {
        let fp = std::env::var(CONTROL_PLANE_DATABASE_FINGERPRINT_ENV).ok();
        let snap = std::env::var(CONTROL_PLANE_DATABASE_SNAPSHOT_ENV).ok();
        match init_control_plane_database(&config.database_url, fp.as_deref(), snap.as_deref())
            .await
        {
            Ok(report) => {
                info!(
                    database = %report.database_name,
                    user = %report.database_user,
                    backfilled_keys = report.backfilled_opaque_key_projects,
                    "Database initialized successfully!"
                );
                return 0;
            }
            Err(err) => {
                eprintln!("Failed to initialize database: {err}");
                return err.exit_code();
            }
        }
    }

    if !is_server_startup_invocation(args) {
        eprintln!("Unknown SupaCloud API flag(s): {}", args.join(" "));
        return 1;
    }

    let env_role = std::env::var("SUPACLOUD_PROCESS_ROLE").ok();
    let role = match resolve_management_process_role(args, env_role.as_deref()) {
        Ok(r) => r,
        Err(msg) => {
            eprintln!("{msg}");
            return 1;
        }
    };
    let caps = get_process_role_capabilities(role);
    let state = match ControlBffState::new(config.clone()) {
        Ok(s) => s,
        Err(msg) => {
            eprintln!("Failed to initialize Control BFF state: {msg}");
            return 1;
        }
    };

    let active_workers = Arc::new(RwLock::new(if caps.run_heavy_workers {
        vec![
            "pgflow-task".to_owned(),
            "storage-postprocess".to_owned(),
            "hybrid-search-sync".to_owned(),
            "platform-jobs".to_owned(),
        ]
    } else {
        Vec::new()
    }));

    let mut worker_health = if caps.run_worker_health_server {
        match start_worker_health_server(None, role, state.draining.clone(), active_workers.clone())
            .await
        {
            Ok(h) => h,
            Err(e) => {
                eprintln!("{e}");
                return 1;
            }
        }
    } else {
        None
    };

    if caps.run_http_server {
        let bind_addr = format!("{}:{}", config.bind_host, config.port);
        let listener = match TcpListener::bind(&bind_addr).await {
            Ok(l) => l,
            Err(e) => {
                eprintln!("Failed to bind SupaCloud Control BFF on {bind_addr}: {e}");
                return 1;
            }
        };
        info!(
            addr = %bind_addr,
            role = role.as_str(),
            "SupaCloud Rust Control BFF listening"
        );
        let draining_ref = state.draining.clone();
        let router = build_control_bff_router(state);
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = tokio::signal::ctrl_c().await;
                draining_ref.store(true, Ordering::Relaxed);
            })
            .await;
    } else {
        info!(
            role = role.as_str(),
            "SupaCloud Rust Worker Runtime active; waiting for termination signal"
        );
        let _ = tokio::signal::ctrl_c().await;
        state.draining.store(true, Ordering::Relaxed);
    }

    if let Some(ref mut h) = worker_health {
        h.stop();
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use sha2::{Digest, Sha256};

    async fn spawn_test_bff(web_dir: std::path::PathBuf) -> (String, ControlBffState) {
        let mut cfg = ControlBffConfig::from_env();
        cfg.master_token = "test-master-token-32-chars-minimum!!".to_owned();
        cfg.dashboard_username = "admin".to_owned();
        cfg.dashboard_password = "StrongStudioPassword!2026".to_owned();
        cfg.metrics_token = Some("metrics-secret-tok".to_owned());
        cfg.web_console_dir = web_dir;
        let state = ControlBffState::new(cfg).unwrap();
        let router = build_control_bff_router(state.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        (format!("http://{addr}"), state)
    }

    #[tokio::test]
    async fn serves_health_metrics_regions_studio_login_pkce_and_spa_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join("index.html"),
            "<!doctype html><html><body>SupaCloud Studio</body></html>",
        )
        .unwrap();

        let (base, state) = spawn_test_bff(tmp.path().to_path_buf()).await;
        let host_authority = Url::parse(&base).unwrap();
        let host_header = format!("127.0.0.1:{}", host_authority.port().unwrap());
        let origin_header = format!("http://{host_header}");
        let client = reqwest::Client::new();

        // 1. /health + W3C traceparent propagation + x-supabase-api-version
        let trace_id = "4bf92f3577b34da6a3ce929d0e0e4736";
        let health = client
            .get(format!("{base}/health"))
            .header("traceparent", format!("00-{trace_id}-00f067aa0ba902b7-01"))
            .send()
            .await
            .unwrap();
        assert_eq!(health.status(), 200);
        assert_eq!(health.headers().get("x-trace-id").unwrap(), trace_id);
        assert_eq!(
            health.headers().get("x-supabase-api-version").unwrap(),
            "2024-01-01"
        );

        // 2. /v1/regions requires auth, succeeds with MASTER_TOKEN
        let unauth_reg = client
            .get(format!("{base}/v1/regions"))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_reg.status(), 401);

        let auth_reg = client
            .get(format!("{base}/v1/regions"))
            .header(
                "authorization",
                "Bearer test-master-token-32-chars-minimum!!",
            )
            .send()
            .await
            .unwrap();
        assert_eq!(auth_reg.status(), 200);
        let regions: Vec<Value> = auth_reg.json().await.unwrap();
        assert_eq!(regions.len(), 5);

        // 3. /metrics enforces SUPACLOUD_METRICS_TOKEN
        assert_eq!(
            client
                .get(format!("{base}/metrics"))
                .send()
                .await
                .unwrap()
                .status(),
            401
        );
        let prom = client
            .get(format!("{base}/metrics"))
            .header("authorization", "Bearer metrics-secret-tok")
            .send()
            .await
            .unwrap();
        assert_eq!(prom.status(), 200);
        assert!(prom
            .text()
            .await
            .unwrap()
            .contains("supacloud_management_requests_total"));

        // 4. Studio login + CSRF rejection + PKCE S256 CLI flow
        let csrf_denied = client
            .post(format!("{base}/auth/login"))
            .header("origin", "https://evil.example.org")
            .json(&json!({ "username": "admin", "password": "StrongStudioPassword!2026" }))
            .send()
            .await
            .unwrap();
        assert_eq!(csrf_denied.status(), 403);

        let login_ok = client
            .post(format!("{base}/auth/login"))
            .header("origin", &origin_header)
            .json(&json!({ "username": "admin", "password": "StrongStudioPassword!2026" }))
            .send()
            .await
            .unwrap();
        assert_eq!(login_ok.status(), 200);
        let set_cookie = login_ok
            .headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        let cookie_pair = set_cookie.split(';').next().unwrap().to_owned();

        let verifier = "pkce_verifier_secret_string_with_at_least_32_characters";
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let authz = client
            .post(format!("{base}/auth/cli/authorize"))
            .header("origin", &origin_header)
            .header("cookie", &cookie_pair)
            .json(&json!({
                "state": "cli_state_1234567890",
                "code_challenge": challenge,
                "redirect_uri": "http://127.0.0.1:54999/cb",
                "scope": "admin",
                "label": "dev-laptop"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(authz.status(), 200);
        let authz_json: Value = authz.json().await.unwrap();
        let redirect_str = authz_json["redirect_url"].as_str().unwrap();
        let redirect_parsed = Url::parse(redirect_str).unwrap();
        let code = redirect_parsed
            .query_pairs()
            .find(|(k, _)| k == "code")
            .unwrap()
            .1
            .into_owned();

        let completed = client
            .post(format!("{base}/auth/cli/complete"))
            .json(&json!({
                "code": code,
                "code_verifier": verifier,
                "redirect_uri": "http://127.0.0.1:54999/cb"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(completed.status(), 200);
        let comp_json: Value = completed.json().await.unwrap();
        let cli_token = comp_json["access_token"].as_str().unwrap();
        assert!(cli_token.starts_with("scli_"));

        let inspect = client
            .get(format!("{base}/auth/cli/session"))
            .header("authorization", format!("Bearer {cli_token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(inspect.status(), 200);
        let inspect_json: Value = inspect.json().await.unwrap();
        assert_eq!(inspect_json["authenticated"], true);
        assert_eq!(inspect_json["kind"], "cli_session");

        // 5. Disabled mutation reconciliation returns 403
        let reconcile_resp = client
            .post(format!("{base}/v1/projects/demo/mutations/123/reconcile"))
            .send()
            .await
            .unwrap();
        assert_eq!(reconcile_resp.status(), 403);

        // 6. SPA fallback works on extensionless Studio routes
        let spa = client
            .get(format!("{base}/project/demo/editor"))
            .send()
            .await
            .unwrap();
        assert_eq!(spa.status(), 200);
        assert!(spa.text().await.unwrap().contains("SupaCloud Studio"));

        // 7. Draining flips /health to 503
        state.draining.store(true, Ordering::Relaxed);
        let draining_health = client.get(format!("{base}/health")).send().await.unwrap();
        assert_eq!(draining_health.status(), 503);
    }
}
