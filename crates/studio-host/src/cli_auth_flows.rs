use crate::server::StudioHostState;
use crate::studio_auth::{json_err, require_studio_platform_admin};
use axum::extract::{Path as AxumPath, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use parking_lot::Mutex;
use ring::digest::{digest, SHA256};
use ring::rand::{SecureRandom, SystemRandom};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use supacloud_meta_db::crypto::sha256_hex;
use supacloud_meta_db::{
    is_cross_origin_browser_request, resolve_client_ip, AuthPrincipal, CliSessionScope,
};
use supacloud_runtime_core::security::{format_iso8601_utc_ms, system_time_to_ms};

const AUTH_CODE_TTL_MS: u64 = 2 * 60 * 1000;
const DEVICE_CODE_TTL_MS: u64 = 10 * 60 * 1000;
const CLI_SESSION_TTL_MS: u64 = 30 * 24 * 60 * 60 * 1000;
const MAX_PENDING_FLOWS: usize = 2_048;
const USER_CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

#[derive(Debug, Clone)]
struct PendingAuthCode {
    username: String,
    scope: CliSessionScope,
    project_ref: Option<String>,
    label: String,
    code_challenge: String,
    redirect_uri: String,
    expires_at_ms: u64,
    consumed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DeviceStatus {
    Pending,
    Approved,
    Denied,
    Consumed,
}

#[derive(Debug, Clone)]
struct PendingDeviceChallenge {
    user_code: String,
    status: DeviceStatus,
    username: Option<String>,
    scope: Option<CliSessionScope>,
    project_ref: Option<String>,
    label: String,
    expires_at_ms: u64,
}

#[derive(Default)]
struct CliFlowStoreInner {
    auth_codes: HashMap<String, PendingAuthCode>,
    device_codes: HashMap<String, PendingDeviceChallenge>,
    user_code_index: HashMap<String, String>,
}

#[derive(Clone, Default)]
pub struct CliLoginFlowState {
    inner: Arc<Mutex<CliFlowStoreInner>>,
}

impl CliLoginFlowState {
    pub fn new() -> Self {
        Self::default()
    }

    fn prune_expired(guard: &mut CliFlowStoreInner, now_ms: u64) {
        guard
            .auth_codes
            .retain(|_, v| !v.consumed && v.expires_at_ms > now_ms);
        guard
            .device_codes
            .retain(|_, v| v.status != DeviceStatus::Consumed && v.expires_at_ms > now_ms);
        guard
            .user_code_index
            .retain(|_, dev_hash| guard.device_codes.contains_key(dev_hash));
    }
}

pub(crate) fn base64url_no_pad_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i];
        let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < input.len() {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        }
        if i + 2 < input.len() {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        }
        i += 3;
    }
    out
}

fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn random_url_token(bytes_len: usize) -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut buf = vec![0u8; bytes_len];
    rng.fill(&mut buf)
        .map_err(|_| "CSPRNG failure generating CLI auth token".to_owned())?;
    Ok(base64url_no_pad_encode(&buf))
}

fn random_user_code() -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; 8];
    rng.fill(&mut buf)
        .map_err(|_| "CSPRNG failure generating device user code".to_owned())?;
    let chars: Vec<char> = buf
        .iter()
        .map(|b| USER_CODE_ALPHABET[(*b as usize) % USER_CODE_ALPHABET.len()] as char)
        .collect();
    Ok(format!(
        "{}-{}",
        chars[..4].iter().collect::<String>(),
        chars[4..].iter().collect::<String>()
    ))
}

fn normalize_user_code(raw: &str) -> Option<String> {
    let filtered: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if filtered.len() != 8 {
        return None;
    }
    Some(format!("{}-{}", &filtered[..4], &filtered[4..]))
}

fn is_valid_loopback_redirect_uri(raw: &str) -> bool {
    let Ok(url) = url::Url::parse(raw.trim()) else {
        return false;
    };
    if url.scheme() != "http" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    matches!(
        url.host_str(),
        Some("127.0.0.1") | Some("localhost") | Some("[::1]") | Some("::1")
    )
}

fn is_valid_pkce_challenge(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.len() >= 43
        && trimmed.len() <= 128
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_valid_state(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 256
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
}

fn verify_pkce_s256(code_verifier: &str, expected_challenge: &str) -> bool {
    if code_verifier.len() < 43 || code_verifier.len() > 128 {
        return false;
    }
    let hashed = digest(&SHA256, code_verifier.as_bytes());
    let computed = base64url_no_pad_encode(hashed.as_ref());
    constant_time_eq_bytes(computed.as_bytes(), expected_challenge.as_bytes())
}

fn parse_scope(raw: Option<&str>) -> CliSessionScope {
    match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("project") => CliSessionScope::Project,
        _ => CliSessionScope::Admin,
    }
}

fn is_valid_project_ref_opt(raw: Option<&str>) -> bool {
    raw.map(|r| {
        !r.is_empty()
            && r.len() <= 64
            && r.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    })
    .unwrap_or(false)
}

#[derive(Debug, Deserialize)]
pub struct CliAuthorizeRequest {
    pub state: String,
    pub code_challenge: String,
    pub redirect_uri: String,
    pub scope: Option<String>,
    pub project_ref: Option<String>,
    pub label: Option<String>,
}

pub async fn post_cli_authorize(
    State(state): State<Arc<StudioHostState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CliAuthorizeRequest>,
) -> Response {
    if is_cross_origin_browser_request(
        &headers,
        uri.scheme_str(),
        uri.authority().map(|a| a.as_str()),
    ) {
        return json_err(
            StatusCode::FORBIDDEN,
            "403",
            "Cross-origin CLI authorize request denied",
        );
    }
    let principal = match require_studio_platform_admin(&state, &method, &uri, &headers).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };

    if !is_valid_state(&body.state) {
        return json_err(StatusCode::BAD_REQUEST, "400", "Invalid OAuth state");
    }
    if !is_valid_pkce_challenge(&body.code_challenge) {
        return json_err(
            StatusCode::BAD_REQUEST,
            "400",
            "Invalid PKCE code_challenge",
        );
    }
    if !is_valid_loopback_redirect_uri(&body.redirect_uri) {
        return json_err(
            StatusCode::BAD_REQUEST,
            "400",
            "redirect_uri must be a loopback http:// URL",
        );
    }
    let scope = parse_scope(body.scope.as_deref());
    let project_ref = if scope == CliSessionScope::Project {
        let Some(r) = body.project_ref.as_deref().map(str::trim) else {
            return json_err(
                StatusCode::BAD_REQUEST,
                "400",
                "project_ref is required for project scope",
            );
        };
        if !is_valid_project_ref_opt(Some(r)) {
            return json_err(StatusCode::BAD_REQUEST, "400", "Invalid project_ref");
        }
        Some(r.to_owned())
    } else {
        None
    };

    let code = match random_url_token(32) {
        Ok(c) => c,
        Err(err) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "500", err),
    };
    let code_hash = sha256_hex(&code);
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let expires_at_ms = now_ms.saturating_add(AUTH_CODE_TTL_MS);

    {
        let mut guard = state.cli_flows.inner.lock();
        CliLoginFlowState::prune_expired(&mut guard, now_ms);
        if guard.auth_codes.len() >= MAX_PENDING_FLOWS {
            return json_err(
                StatusCode::TOO_MANY_REQUESTS,
                "429",
                "Too many pending CLI authorizations",
            );
        }
        guard.auth_codes.insert(
            code_hash,
            PendingAuthCode {
                username: principal.principal_id().to_owned(),
                scope,
                project_ref,
                label: body.label.unwrap_or_default().chars().take(128).collect(),
                code_challenge: body.code_challenge.trim().to_owned(),
                redirect_uri: body.redirect_uri.trim().to_owned(),
                expires_at_ms,
                consumed: false,
            },
        );
    }

    let Ok(mut redirect) = url::Url::parse(body.redirect_uri.trim()) else {
        return json_err(StatusCode::BAD_REQUEST, "400", "Invalid redirect_uri");
    };
    redirect
        .query_pairs_mut()
        .append_pair("code", &code)
        .append_pair("state", body.state.trim());

    (
        StatusCode::OK,
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "ok": true,
            "redirect_url": redirect.to_string(),
            "expires_at": format_iso8601_utc_ms(expires_at_ms),
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
pub struct CliCompleteRequest {
    pub code: String,
    pub code_verifier: String,
    pub redirect_uri: String,
}

pub async fn post_cli_complete(
    State(state): State<Arc<StudioHostState>>,
    headers: HeaderMap,
    Json(body): Json<CliCompleteRequest>,
) -> Response {
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let code_hash = sha256_hex(body.code.trim());
    let record = {
        let mut guard = state.cli_flows.inner.lock();
        CliLoginFlowState::prune_expired(&mut guard, now_ms);
        let Some(entry) = guard.auth_codes.get_mut(&code_hash) else {
            return json_err(
                StatusCode::UNAUTHORIZED,
                "401",
                "Invalid or expired authorization code",
            );
        };
        if entry.consumed || entry.expires_at_ms <= now_ms {
            return json_err(
                StatusCode::UNAUTHORIZED,
                "401",
                "Authorization code already used or expired",
            );
        }
        if entry.redirect_uri != body.redirect_uri.trim()
            || !verify_pkce_s256(body.code_verifier.trim(), &entry.code_challenge)
        {
            return json_err(StatusCode::UNAUTHORIZED, "401", "PKCE verification failed");
        }
        entry.consumed = true;
        entry.clone()
    };

    let client_ip = resolve_client_ip(&headers, None);
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let issued = state
        .auth
        .sessions()
        .issue_cli_session_at(
            &record.username,
            record.scope,
            record.project_ref.as_deref(),
            &record.label,
            &client_ip,
            user_agent,
            CLI_SESSION_TTL_MS,
            now_ms,
        )
        .await;

    match issued {
        Ok((token, session)) => (
            StatusCode::OK,
            [(header::CACHE_CONTROL, "no-store")],
            Json(json!({
                "ok": true,
                "access_token": token,
                "username": session.username,
                "scope": session.scope.as_str(),
                "project_ref": session.project_ref,
                "expires_at": session.expires_at_iso(),
            })),
        )
            .into_response(),
        Err(err) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "500", err),
    }
}

#[derive(Debug, Deserialize)]
pub struct CliDeviceStartRequest {
    pub label: Option<String>,
    pub project_ref: Option<String>,
}

pub async fn post_cli_device_start(
    State(state): State<Arc<StudioHostState>>,
    Json(body): Json<CliDeviceStartRequest>,
) -> Response {
    let device_code = match random_url_token(32) {
        Ok(c) => c,
        Err(err) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "500", err),
    };
    let user_code = match random_user_code() {
        Ok(c) => c,
        Err(err) => return json_err(StatusCode::INTERNAL_SERVER_ERROR, "500", err),
    };
    let device_hash = sha256_hex(&device_code);
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let expires_at_ms = now_ms.saturating_add(DEVICE_CODE_TTL_MS);

    {
        let mut guard = state.cli_flows.inner.lock();
        CliLoginFlowState::prune_expired(&mut guard, now_ms);
        if guard.device_codes.len() >= MAX_PENDING_FLOWS {
            return json_err(
                StatusCode::TOO_MANY_REQUESTS,
                "429",
                "Too many pending device authorizations",
            );
        }
        guard
            .user_code_index
            .insert(user_code.clone(), device_hash.clone());
        guard.device_codes.insert(
            device_hash,
            PendingDeviceChallenge {
                user_code: user_code.clone(),
                status: DeviceStatus::Pending,
                username: None,
                scope: None,
                project_ref: body
                    .project_ref
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned),
                label: body.label.unwrap_or_default().chars().take(128).collect(),
                expires_at_ms,
            },
        );
    }

    (
        StatusCode::OK,
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "ok": true,
            "device_code": device_code,
            "user_code": user_code,
            "verification_path": "/cli-login",
            "verification_uri_complete": format!("/cli-login?user_code={user_code}"),
            "interval": 3,
            "expires_in": DEVICE_CODE_TTL_MS / 1000,
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
pub struct CliDeviceApproveRequest {
    pub user_code: String,
    pub decision: String,
    pub scope: Option<String>,
    pub project_ref: Option<String>,
}

pub async fn post_cli_device_approve(
    State(state): State<Arc<StudioHostState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<CliDeviceApproveRequest>,
) -> Response {
    if is_cross_origin_browser_request(
        &headers,
        uri.scheme_str(),
        uri.authority().map(|a| a.as_str()),
    ) {
        return json_err(
            StatusCode::FORBIDDEN,
            "403",
            "Cross-origin device approval denied",
        );
    }
    let principal = match require_studio_platform_admin(&state, &method, &uri, &headers).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let Some(norm_code) = normalize_user_code(&body.user_code) else {
        return json_err(StatusCode::BAD_REQUEST, "400", "Invalid device user_code");
    };
    let decision = body.decision.trim().to_ascii_lowercase();
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let mut guard = state.cli_flows.inner.lock();
    CliLoginFlowState::prune_expired(&mut guard, now_ms);
    let Some(dev_hash) = guard.user_code_index.get(&norm_code).cloned() else {
        return json_err(
            StatusCode::NOT_FOUND,
            "404",
            "Device authorization code not found or expired",
        );
    };
    let Some(entry) = guard.device_codes.get_mut(&dev_hash) else {
        return json_err(
            StatusCode::NOT_FOUND,
            "404",
            "Device authorization code not found or expired",
        );
    };
    if entry.expires_at_ms <= now_ms || entry.status != DeviceStatus::Pending {
        return json_err(
            StatusCode::CONFLICT,
            "409",
            "Device authorization is no longer pending",
        );
    }

    if decision == "deny" {
        entry.status = DeviceStatus::Denied;
        return (
            StatusCode::OK,
            Json(json!({ "ok": true, "status": "denied" })),
        )
            .into_response();
    }

    let scope = parse_scope(body.scope.as_deref());
    let project_ref = if scope == CliSessionScope::Project {
        let Some(r) = body
            .project_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(entry.project_ref.as_deref())
        else {
            return json_err(
                StatusCode::BAD_REQUEST,
                "400",
                "project_ref is required for project scope",
            );
        };
        if !is_valid_project_ref_opt(Some(r)) {
            return json_err(StatusCode::BAD_REQUEST, "400", "Invalid project_ref");
        }
        Some(r.to_owned())
    } else {
        None
    };

    entry.status = DeviceStatus::Approved;
    entry.username = Some(principal.principal_id().to_owned());
    entry.scope = Some(scope);
    entry.project_ref = project_ref;

    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "status": "approved",
            "user_code": entry.user_code,
        })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
pub struct CliDevicePollRequest {
    pub device_code: String,
}

pub async fn post_cli_device_poll(
    State(state): State<Arc<StudioHostState>>,
    headers: HeaderMap,
    Json(body): Json<CliDevicePollRequest>,
) -> Response {
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let dev_hash = sha256_hex(body.device_code.trim());
    let snapshot = {
        let mut guard = state.cli_flows.inner.lock();
        CliLoginFlowState::prune_expired(&mut guard, now_ms);
        let Some(entry) = guard.device_codes.get_mut(&dev_hash) else {
            return (StatusCode::OK, Json(json!({ "status": "expired" }))).into_response();
        };
        if entry.expires_at_ms <= now_ms {
            return (StatusCode::OK, Json(json!({ "status": "expired" }))).into_response();
        }
        match entry.status {
            DeviceStatus::Pending => {
                return (
                    StatusCode::OK,
                    Json(json!({ "status": "pending", "interval": 3 })),
                )
                    .into_response();
            }
            DeviceStatus::Denied => {
                entry.status = DeviceStatus::Consumed;
                return (StatusCode::OK, Json(json!({ "status": "denied" }))).into_response();
            }
            DeviceStatus::Consumed => {
                return (StatusCode::OK, Json(json!({ "status": "expired" }))).into_response();
            }
            DeviceStatus::Approved => {
                entry.status = DeviceStatus::Consumed;
                entry.clone()
            }
        }
    };

    let client_ip = resolve_client_ip(&headers, None);
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let scope = snapshot.scope.unwrap_or(CliSessionScope::Admin);
    let username = snapshot.username.as_deref().unwrap_or("admin");
    let issued = state
        .auth
        .sessions()
        .issue_cli_session_at(
            username,
            scope,
            snapshot.project_ref.as_deref(),
            &snapshot.label,
            &client_ip,
            user_agent,
            CLI_SESSION_TTL_MS,
            now_ms,
        )
        .await;

    match issued {
        Ok((token, session)) => (
            StatusCode::OK,
            [(header::CACHE_CONTROL, "no-store")],
            Json(json!({
                "status": "approved",
                "access_token": token,
                "username": session.username,
                "scope": session.scope.as_str(),
                "project_ref": session.project_ref,
                "expires_at": session.expires_at_iso(),
            })),
        )
            .into_response(),
        Err(err) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "500", err),
    }
}

pub async fn get_cli_sessions(
    State(state): State<Arc<StudioHostState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = require_studio_platform_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let sessions: Vec<_> = state
        .auth
        .sessions()
        .list_cli_sessions_at(now_ms)
        .await
        .into_iter()
        .map(|s| {
            json!({
                "id": s.id,
                "username": s.username,
                "scope": s.scope.as_str(),
                "project_ref": s.project_ref,
                "label": s.label,
                "expires_at": s.expires_at_iso(),
            })
        })
        .collect();
    (StatusCode::OK, Json(json!({ "sessions": sessions }))).into_response()
}

pub async fn delete_cli_session_by_id(
    State(state): State<Arc<StudioHostState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if let Err(resp) = require_studio_platform_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let revoked = state
        .auth
        .sessions()
        .revoke_cli_session_id_at(&id, now_ms)
        .await;
    if !revoked {
        return json_err(StatusCode::NOT_FOUND, "404", "CLI session not found");
    }
    (StatusCode::OK, Json(json!({ "ok": true, "revoked": true }))).into_response()
}

pub async fn get_v1_profile(
    State(state): State<Arc<StudioHostState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let principal = match state
        .auth
        .resolve_request(
            &method,
            uri.path(),
            &headers,
            uri.scheme_str(),
            uri.authority().map(|a| a.as_str()),
        )
        .await
    {
        Ok(p) => p,
        Err(f) => {
            let status = StatusCode::from_u16(f.status).unwrap_or(StatusCode::UNAUTHORIZED);
            return json_err(status, &f.status.to_string(), f.error);
        }
    };
    let project_ref = match &principal {
        AuthPrincipal::Project { project_ref, .. } => Some(project_ref.as_str()),
        _ => None,
    };
    (
        StatusCode::OK,
        Json(json!({
            "id": "00000000-0000-4000-8000-000000000000",
            "username": principal.principal_id(),
            "primary_email": format!("{}@supacloud.local", principal.principal_id()),
            "role": principal.role_str(),
            "project_ref": project_ref,
        })),
    )
        .into_response()
}

pub async fn get_studio_auth_users_compat(
    State(state): State<Arc<StudioHostState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = require_studio_platform_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    (StatusCode::OK, Json(json!({ "users": [] }))).into_response()
}
