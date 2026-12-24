use crate::server::StudioHostState;
use axum::extract::{Path as AxumPath, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use std::sync::Arc;
use supacloud_meta_db::{
    format_studio_session_cookie, is_cli_session_token, is_cross_origin_browser_request,
    read_studio_session_token, resolve_client_ip, AuditEventRecord, AuthPrincipal,
    StudioLoginInput, StudioLoginOutcome, STUDIO_COOKIE_MAX_AGE_SECS,
};
use supacloud_runtime_core::security::system_time_to_ms;

#[derive(Debug, Deserialize)]
pub struct LoginRequestBody {
    pub username: String,
    pub password: String,
}

pub(crate) fn json_err(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    let msg = message.into();
    (
        status,
        Json(serde_json::json!({
            "error": msg,
            "message": msg,
            "code": code,
        })),
    )
        .into_response()
}

fn is_studio_ui_host(headers: &HeaderMap) -> bool {
    if headers
        .get("x-supacloud-ui-host")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().eq_ignore_ascii_case("studio"))
        .unwrap_or(false)
    {
        return true;
    }

    let Some(host_raw) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let host_no_port = host_raw
        .split(':')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    host_no_port == "studio"
        || host_no_port.starts_with("studio.")
        || host_no_port.starts_with("studio-")
}

pub async fn post_studio_login(
    State(state): State<Arc<StudioHostState>>,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<LoginRequestBody>,
) -> Response {
    if is_cross_origin_browser_request(
        &headers,
        uri.scheme_str(),
        uri.authority().map(|a| a.as_str()),
    ) {
        return json_err(
            StatusCode::FORBIDDEN,
            "403",
            "Cross-origin login request denied",
        );
    }

    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let client_ip = resolve_client_ip(&headers, None);
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();

    let outcome = match state
        .auth
        .sessions()
        .login_at(
            StudioLoginInput {
                username: body.username.clone(),
                password: body.password,
                client_ip: client_ip.clone(),
                user_agent,
            },
            now_ms,
        )
        .await
    {
        Ok(o) => o,
        Err(err) => {
            return json_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "500",
                format!("Studio session creation failed: {err}"),
            );
        }
    };

    match outcome {
        StudioLoginOutcome::Succeeded { token, session } => {
            let cookie = format_studio_session_cookie(&token, STUDIO_COOKIE_MAX_AGE_SECS);
            state
                .audit
                .record_event(AuditEventRecord {
                    project_ref: None,
                    actor: session.username.clone(),
                    actor_type: "admin".to_owned(),
                    action: "studio.auth.login".to_owned(),
                    method: "POST".to_owned(),
                    path: "/auth/login".to_owned(),
                    status: 200,
                    ip_address: Some(client_ip),
                    user_agent: headers
                        .get(header::USER_AGENT)
                        .and_then(|v| v.to_str().ok())
                        .map(ToOwned::to_owned),
                    request_id: session.id.clone(),
                    metadata: serde_json::json!({ "session_id": session.id }),
                })
                .await;

            let mut resp = (
                StatusCode::OK,
                Json(serde_json::json!({
                    "authenticated": true,
                    "user": {
                        "username": session.username,
                        "role": "admin",
                    },
                    "expires_at": session.expires_at_iso(),
                })),
            )
                .into_response();
            if let Ok(hv) = HeaderValue::from_str(&cookie) {
                resp.headers_mut().insert(header::SET_COOKIE, hv);
            }
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp
        }
        StudioLoginOutcome::InvalidCredentials => json_err(
            StatusCode::UNAUTHORIZED,
            "401",
            "Invalid username or password",
        ),
        StudioLoginOutcome::Locked {
            retry_after_seconds,
        } => {
            let mut resp = (
                StatusCode::TOO_MANY_REQUESTS,
                Json(serde_json::json!({
                    "error": "Too many failed login attempts",
                    "code": "429",
                    "retry_after_seconds": retry_after_seconds,
                })),
            )
                .into_response();
            if let Ok(hv) = HeaderValue::from_str(&retry_after_seconds.to_string()) {
                resp.headers_mut().insert(header::RETRY_AFTER, hv);
            }
            resp
        }
    }
}

pub async fn post_studio_refresh(
    State(state): State<Arc<StudioHostState>>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if is_cross_origin_browser_request(
        &headers,
        uri.scheme_str(),
        uri.authority().map(|a| a.as_str()),
    ) {
        return json_err(
            StatusCode::FORBIDDEN,
            "403",
            "Cross-origin refresh request denied",
        );
    }

    let Some(current_token) = read_studio_session_token(&headers) else {
        return json_err(StatusCode::UNAUTHORIZED, "401", "Missing Studio session");
    };
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let client_ip = resolve_client_ip(&headers, None);
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    let Some((next_token, rotated)) = state
        .auth
        .sessions()
        .refresh_at(&current_token, &client_ip, user_agent, now_ms)
        .await
    else {
        return json_err(
            StatusCode::UNAUTHORIZED,
            "401",
            "Studio session expired or revoked",
        );
    };

    let cookie = format_studio_session_cookie(&next_token, STUDIO_COOKIE_MAX_AGE_SECS);
    let mut resp = (
        StatusCode::OK,
        Json(serde_json::json!({
            "authenticated": true,
            "user": {
                "username": rotated.username,
                "role": "admin",
            },
            "expires_at": rotated.expires_at_iso(),
        })),
    )
        .into_response();
    if let Ok(hv) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(header::SET_COOKIE, hv);
    }
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

pub async fn get_studio_session(
    State(state): State<Arc<StudioHostState>>,
    headers: HeaderMap,
) -> Response {
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    if let Some(cookie_token) = read_studio_session_token(&headers) {
        if let Some(session) = state.auth.sessions().verify_at(&cookie_token, now_ms).await {
            return (
                StatusCode::OK,
                [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
                Json(serde_json::json!({
                    "authenticated": true,
                    "user": {
                        "username": session.username,
                        "role": "admin",
                    },
                    "expires_at": session.expires_at_iso(),
                })),
            )
                .into_response();
        }
    }

    (
        StatusCode::UNAUTHORIZED,
        [(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(serde_json::json!({
            "authenticated": false,
            "error": "No active Studio session",
        })),
    )
        .into_response()
}

pub async fn post_studio_logout(
    State(state): State<Arc<StudioHostState>>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if is_cross_origin_browser_request(
        &headers,
        uri.scheme_str(),
        uri.authority().map(|a| a.as_str()),
    ) {
        return json_err(
            StatusCode::FORBIDDEN,
            "403",
            "Cross-origin logout request denied",
        );
    }

    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    if let Some(cookie_token) = read_studio_session_token(&headers) {
        let _ = state.auth.sessions().revoke_at(&cookie_token, now_ms).await;
    }

    let clear_cookie = format_studio_session_cookie("", 0);
    let mut resp = (
        StatusCode::OK,
        Json(serde_json::json!({
            "authenticated": false,
            "logged_out": true,
        })),
    )
        .into_response();
    if let Ok(hv) = HeaderValue::from_str(&clear_cookie) {
        resp.headers_mut().insert(header::SET_COOKIE, hv);
    }
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn extract_cli_bearer(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let tok = raw.strip_prefix("Bearer ")?.trim();
    is_cli_session_token(tok).then_some(tok)
}

pub async fn get_cli_session(
    State(state): State<Arc<StudioHostState>>,
    headers: HeaderMap,
) -> Response {
    let Some(token) = extract_cli_bearer(&headers) else {
        return json_err(StatusCode::UNAUTHORIZED, "401", "Missing CLI bearer token");
    };
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let Some(cli) = state.auth.sessions().verify_cli_at(token, now_ms).await else {
        return json_err(
            StatusCode::UNAUTHORIZED,
            "401",
            "Invalid or expired CLI token",
        );
    };

    (
        StatusCode::OK,
        Json(serde_json::json!({
            "authenticated": true,
            "id": cli.id,
            "username": cli.username,
            "scope": cli.scope.as_str(),
            "project_ref": cli.project_ref,
            "label": cli.label,
            "expires_at": cli.expires_at_iso(),
        })),
    )
        .into_response()
}

pub async fn post_cli_logout(
    State(state): State<Arc<StudioHostState>>,
    headers: HeaderMap,
) -> Response {
    let Some(token) = extract_cli_bearer(&headers) else {
        return json_err(StatusCode::UNAUTHORIZED, "401", "Missing CLI bearer token");
    };
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let revoked = state.auth.sessions().revoke_cli_at(token, now_ms).await;
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "revoked": revoked,
        })),
    )
        .into_response()
}

pub(crate) async fn require_studio_platform_admin(
    state: &StudioHostState,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
) -> Result<AuthPrincipal, Response> {
    if !is_studio_ui_host(headers) {
        return Err(json_err(StatusCode::NOT_FOUND, "404", "Route not found"));
    }
    let principal = state
        .auth
        .resolve_request(
            method,
            uri.path(),
            headers,
            uri.scheme_str(),
            uri.authority().map(|a| a.as_str()),
        )
        .await
        .map_err(|f| {
            let status = StatusCode::from_u16(f.status).unwrap_or(StatusCode::UNAUTHORIZED);
            json_err(status, &f.status.to_string(), f.error)
        })?;

    match principal {
        AuthPrincipal::Master | AuthPrincipal::Admin { .. } => Ok(principal),
        AuthPrincipal::Project { .. } => Err(json_err(
            StatusCode::FORBIDDEN,
            "403",
            "Studio admin session required",
        )),
    }
}

pub async fn get_platform_projects(
    State(state): State<Arc<StudioHostState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = require_studio_platform_admin(&state, &method, &uri, &headers).await {
        return resp;
    }

    let mut entries = state.projects.list_projects().await;
    {
        let mem = state.bff_state.mem.lock();
        for (project_ref, entry) in &mem.projects {
            if !entries.iter().any(|e| &e.project_ref == project_ref) {
                entries.push(entry.clone());
            }
        }
    }
    let compat: Vec<_> = entries.iter().map(|p| p.to_studio_compat(false)).collect();
    (StatusCode::OK, Json(compat)).into_response()
}

pub async fn get_platform_project_detail(
    State(state): State<Arc<StudioHostState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    AxumPath(project_ref): AxumPath<String>,
) -> Response {
    if let Err(resp) = require_studio_platform_admin(&state, &method, &uri, &headers).await {
        return resp;
    }

    let found = match state.projects.get_project(&project_ref).await {
        Some(p) => Some(p),
        None => state
            .bff_state
            .mem
            .lock()
            .projects
            .get(&project_ref)
            .cloned(),
    };

    match found {
        Some(entry) => (StatusCode::OK, Json(entry.to_studio_compat(true))).into_response(),
        None => json_err(
            StatusCode::NOT_FOUND,
            "404",
            format!("Project {project_ref} not found"),
        ),
    }
}

pub async fn get_platform_organizations(
    State(state): State<Arc<StudioHostState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = require_studio_platform_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let orgs: Vec<_> = state
        .bff_state
        .mem
        .lock()
        .organizations
        .values()
        .cloned()
        .collect();
    (StatusCode::OK, Json(orgs)).into_response()
}

pub async fn get_platform_profile(
    State(state): State<Arc<StudioHostState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let principal = match require_studio_platform_admin(&state, &method, &uri, &headers).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "id": "00000000-0000-4000-8000-000000000000",
            "username": principal.principal_id(),
            "primary_email": format!("{}@supacloud.local", principal.principal_id()),
            "role": principal.role_str(),
        })),
    )
        .into_response()
}
