//! Unified `/auth/v1` GoTrue proxy and Tenant-Scoped Shared GoTrue Admin Broker.

use crate::auth_and_functions::persist_deletion_fence;
pub use crate::runtime_material::{
    compute_runtime_env_revision, get_internal_runtime_env, hmac_sha256_bytes,
    mint_hs256_project_role_jwt, resolve_auth_runtime_mode, verify_hs256_project_jwt,
    AuthRuntimeMode,
};
use crate::runtime_material::{
    ensure_aligned_project_keys, host_from_url_str, load_project_material, parse_jwt_parts,
    resolve_project_api_url, sign_es256_gotrue_service_token, verify_es256_service_jwt,
    LoadedProjectMaterial,
};
use crate::state::{
    json_error, now_utc_iso, ControlBffState, UserDeletionFenceRecord, UserDeletionFenceStatus,
};
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use supacloud_meta_db::crypto::{
    hash_secret_api_key, is_opaque_api_key, sha256_hex, PUBLISHABLE_API_KEY_PREFIX,
    SECRET_API_KEY_PREFIX,
};
use supacloud_runtime_core::jwt::legacy_project_key_expiry_ms;
use supacloud_runtime_core::security::{
    constant_time_str_eq, format_iso8601_utc_ms, is_valid_project_ref, system_time_to_ms,
};
use url::Url;
use uuid::Uuid;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CredentialRole {
    Anon,
    ServiceRole,
    UserBearer,
}

// ---------------------------------------------------------------------------
// Unified `/auth/v1` Proxy & Tenant-Scoped Shared GoTrue Admin Broker
// ---------------------------------------------------------------------------

fn first_header_token(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers
        .get(http::header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .trim();
    if raw.len() > 7 && raw[..7].eq_ignore_ascii_case("Bearer ") {
        let tok = raw[7..].trim();
        if !tok.is_empty() {
            return Some(tok.to_owned());
        }
    }
    None
}

fn extract_host_project_ref(headers: &HeaderMap, uri: &Uri) -> Option<String> {
    for candidate in [
        first_header_token(headers, "x-forwarded-host"),
        first_header_token(headers, "host"),
        uri.authority().map(|a| a.as_str().to_owned()),
    ]
    .into_iter()
    .flatten()
    {
        let host_only = candidate
            .trim_start_matches('[')
            .split(']')
            .next()
            .unwrap_or(&candidate)
            .split(':')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let first_label = host_only.split('.').next().unwrap_or("");
        if first_label.len() == 20 && is_valid_project_ref(first_label) {
            return Some(first_label.to_owned());
        }
    }
    None
}

fn active_grace_publishable_sha256(
    config: &Value,
    tenant_env: Option<&std::collections::BTreeMap<String, String>>,
    now_ms: u64,
) -> Option<String> {
    if let Some(obj) = config.as_object() {
        let sha = obj
            .get("previous_publishable_key_sha256")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()));
        let exp = obj
            .get("previous_publishable_key_expires_at_ms")
            .and_then(|v| {
                v.as_u64()
                    .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
            });
        if let (Some(sha), Some(exp_ms)) = (sha, exp) {
            if now_ms < exp_ms {
                return Some(sha);
            }
        }
    }
    if let Some(env) = tenant_env {
        let sha = env
            .get("SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256")
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()));
        let exp = env
            .get("SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_EXPIRES_AT_MS")
            .and_then(|s| s.trim().parse::<u64>().ok());
        if let (Some(sha), Some(exp_ms)) = (sha, exp) {
            if now_ms < exp_ms {
                return Some(sha);
            }
        }
    }
    None
}

async fn lookup_project_ref_by_credential(state: &ControlBffState, token: &str) -> Option<String> {
    if token.starts_with(PUBLISHABLE_API_KEY_PREFIX) {
        let now_ms = system_time_to_ms(SystemTime::now());
        let candidate_sha = sha256_hex(token);
        if let Some(ref pool) = state.meta_pool {
            if let Ok(client) = pool.inner().get().await {
                if let Ok(Some(row)) = client
                    .query_opt(
                        "SELECT ref FROM projects WHERE publishable_key = $1 AND deleted_at IS NULL LIMIT 1",
                        &[&token],
                    )
                    .await
                {
                    return Some(row.get("ref"));
                }
                let now_ms_i64 = i64::try_from(now_ms).unwrap_or(i64::MAX);
                if let Ok(Some(row)) = client
                    .query_opt(
                        "SELECT ref FROM projects
                         WHERE deleted_at IS NULL
                           AND lower(COALESCE(config->>'previous_publishable_key_sha256', '')) = $1
                           AND COALESCE((config->>'previous_publishable_key_expires_at_ms')::bigint, 0) > $2
                         LIMIT 1",
                        &[&candidate_sha, &now_ms_i64],
                    )
                    .await
                {
                    return Some(row.get("ref"));
                }
            }
        }
        let guard = state.mem.lock();
        for (p_ref, (pub_k, _)) in &guard.project_api_keys {
            if constant_time_str_eq(token, pub_k) {
                return Some(p_ref.clone());
            }
        }
        for (p_ref, mat) in &guard.project_runtime_materials {
            if !mat.publishable_key.is_empty() && constant_time_str_eq(token, &mat.publishable_key)
            {
                return Some(p_ref.clone());
            }
            if let Some(grace_sha) = active_grace_publishable_sha256(&mat.config, None, now_ms) {
                if constant_time_str_eq(&candidate_sha, &grace_sha) {
                    return Some(p_ref.clone());
                }
            }
        }
        return None;
    }

    if token.starts_with(SECRET_API_KEY_PREFIX) {
        let key_hash = hash_secret_api_key(token);
        if let Some(ref pool) = state.meta_pool {
            if let Ok(client) = pool.inner().get().await {
                if let Ok(Some(row)) = client
                    .query_opt(
                        "SELECT ref FROM projects WHERE secret_key_hash = $1 AND deleted_at IS NULL LIMIT 1",
                        &[&key_hash],
                    )
                    .await
                {
                    return Some(row.get("ref"));
                }
            }
        }
        let guard = state.mem.lock();
        for (p_ref, proj) in &guard.projects {
            if proj.secret_key_hash.as_deref() == Some(key_hash.as_str()) {
                return Some(p_ref.clone());
            }
        }
        for (p_ref, mat) in &guard.project_runtime_materials {
            if !mat.secret_key.is_empty() && constant_time_str_eq(token, &mat.secret_key) {
                return Some(p_ref.clone());
            }
        }
        return None;
    }

    if let Some((_, _, _, _, payload)) = parse_jwt_parts(token) {
        let role = payload.get("role").and_then(Value::as_str).unwrap_or("");
        if matches!(role, "anon" | "service_role") {
            if let Some(claim_ref) = payload
                .get("ref")
                .and_then(Value::as_str)
                .filter(|r| is_valid_project_ref(r))
            {
                return Some(claim_ref.to_owned());
            }
        }
    }
    None
}

fn invalid_api_key_response() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "message": "Invalid API key" })),
    )
        .into_response()
}

fn legacy_field_for_role(role: &str) -> Option<&'static str> {
    match role {
        "anon" => Some("SUPABASE_ANON_KEY"),
        "service_role" => Some("SUPABASE_SERVICE_ROLE_KEY"),
        _ => None,
    }
}

fn legacy_key_registered(project: &LoadedProjectMaterial, candidate: &str, role: &str) -> bool {
    let Some(field) = legacy_field_for_role(role) else {
        return false;
    };
    if project.tenant_env.get(field).is_some_and(|value| {
        let current = value.trim();
        !current.is_empty() && constant_time_str_eq(current, candidate)
    }) {
        return true;
    }
    let candidate_hash = sha256_hex(candidate);
    match role {
        "anon" => {
            (!project.anon_key.is_empty() && constant_time_str_eq(candidate, &project.anon_key))
                || project
                    .anon_key_hash
                    .as_deref()
                    .is_some_and(|expected| constant_time_str_eq(&candidate_hash, expected))
        }
        "service_role" => {
            (!project.service_role_key.is_empty()
                && constant_time_str_eq(candidate, &project.service_role_key))
                || project
                    .service_role_key_hash
                    .as_deref()
                    .is_some_and(|expected| constant_time_str_eq(&candidate_hash, expected))
        }
        _ => false,
    }
}

fn active_legacy_key(
    project: &LoadedProjectMaterial,
    candidate: &str,
    role: &str,
    now_ms: u64,
) -> bool {
    if !project.legacy_api_keys_enabled || !legacy_key_registered(project, candidate, role) {
        return false;
    }
    let Some(expires_at_ms) = legacy_project_key_expiry_ms(candidate, &project.project_ref, role)
    else {
        return false;
    };
    if now_ms >= expires_at_ms {
        return false;
    }
    let Some(field) = legacy_field_for_role(role) else {
        return false;
    };
    // When the protected tenant env carries the active key field, it is the
    // registration source of truth. A missing field retains the DB registration;
    // an explicit empty or rotated value supersedes it.
    match project.tenant_env.get(field).map(|value| value.trim()) {
        Some("") => false,
        Some(current) => constant_time_str_eq(current, candidate),
        None => true,
    }
}

fn classify_project_credential(
    candidate: &str,
    project: &LoadedProjectMaterial,
) -> Result<CredentialRole, ()> {
    if !project.publishable_key.is_empty()
        && constant_time_str_eq(candidate, &project.publishable_key)
    {
        return Ok(CredentialRole::Anon);
    }
    if candidate.starts_with(PUBLISHABLE_API_KEY_PREFIX) {
        let now_ms = system_time_to_ms(SystemTime::now());
        if let Some(grace_sha) =
            active_grace_publishable_sha256(&project.config, Some(&project.tenant_env), now_ms)
        {
            let candidate_sha = sha256_hex(candidate);
            if constant_time_str_eq(&candidate_sha, &grace_sha) {
                return Ok(CredentialRole::Anon);
            }
        }
        return Err(());
    }
    if !project.secret_key.is_empty() && constant_time_str_eq(candidate, &project.secret_key) {
        return Ok(CredentialRole::ServiceRole);
    }
    if candidate.starts_with(SECRET_API_KEY_PREFIX) {
        let hash = hash_secret_api_key(candidate);
        if project
            .secret_key_hash
            .as_deref()
            .is_some_and(|expected| constant_time_str_eq(&hash, expected))
        {
            return Ok(CredentialRole::ServiceRole);
        }
        return Err(());
    }
    if is_opaque_api_key(candidate) {
        return Err(());
    }

    let now_ms = system_time_to_ms(SystemTime::now());
    if legacy_key_registered(project, candidate, "anon") {
        if active_legacy_key(project, candidate, "anon", now_ms) {
            crate::api_key_legacy_policy::record_legacy_api_key_use(
                &project.project_ref,
                "anon",
                "auth_broker",
            );
            return Ok(CredentialRole::Anon);
        }
        return Err(());
    }
    if legacy_key_registered(project, candidate, "service_role") {
        if active_legacy_key(project, candidate, "service_role", now_ms) {
            crate::api_key_legacy_policy::record_legacy_api_key_use(
                &project.project_ref,
                "service_role",
                "auth_broker",
            );
            return Ok(CredentialRole::ServiceRole);
        }
        return Err(());
    }

    if verify_es256_service_jwt(candidate, &project.project_ref, &project.config) {
        return Ok(CredentialRole::ServiceRole);
    }

    // Any JWT claiming project API roles (`anon` or `service_role`) that failed
    // exact registration/expiry validation must be rejected rather than forwarded
    // as a user bearer token.
    if let Some((_, _, _, _, payload)) = parse_jwt_parts(candidate) {
        let role = payload.get("role").and_then(Value::as_str).unwrap_or("");
        if matches!(role, "anon" | "service_role" | "supabase_admin") {
            return Err(());
        }
    }

    Ok(CredentialRole::UserBearer)
}

fn resolve_gotrue_base_url(authority: &LoadedProjectMaterial) -> Option<String> {
    if let Some(ref url) = authority.gotrue_url {
        let trimmed = url.trim().trim_end_matches('/');
        let base = trimmed.strip_suffix("/auth/v1").unwrap_or(trimmed);
        if !base.is_empty() {
            return Some(base.to_owned());
        }
    }
    if let Some(port) = authority.gotrue_port {
        return Some(format!("http://127.0.0.1:{port}"));
    }
    let env_url = std::env::var("SUPACLOUD_GOTRUE_URL")
        .or_else(|_| std::env::var("GOTRUE_URL"))
        .ok()?;
    let trimmed = env_url.trim().trim_end_matches('/');
    let base = trimmed.strip_suffix("/auth/v1").unwrap_or(trimmed);
    (!base.is_empty()).then(|| base.to_owned())
}

fn resolve_gotrue_admin_token(
    _state: &ControlBffState,
    authority: &LoadedProjectMaterial,
) -> Option<String> {
    let now_secs = (system_time_to_ms(SystemTime::now()) / 1000) as u64;
    if let Some(token) = sign_es256_gotrue_service_token(authority, now_secs) {
        return Some(token);
    }
    // Pre-OIDC local Auth only accepts its registered legacy service credential.
    if !authority.legacy_api_keys_enabled {
        return None;
    }
    if !authority.service_role_key.is_empty() && !authority.service_role_key.starts_with("sb_") {
        return Some(authority.service_role_key.clone());
    }
    authority
        .tenant_env
        .get("SUPABASE_SERVICE_ROLE_KEY")
        .map(|value| value.trim())
        .filter(|value| !value.is_empty() && !value.starts_with("sb_"))
        .map(str::to_owned)
}

fn is_ambiguous_auth_subpath(normalized: &str) -> bool {
    if !normalized.starts_with('/') || normalized.contains('\\') {
        return true;
    }
    if normalized != "/" && normalized.contains("//") {
        return true;
    }
    if normalized
        .trim_start_matches('/')
        .split('/')
        .next()
        .is_some_and(|seg| seg.contains('%'))
    {
        return true;
    }
    normalized.split('/').any(|seg| {
        seg.contains('\0')
            || matches!(
                seg.to_ascii_lowercase().as_str(),
                "." | ".." | "%2e" | ".%2e" | "%2e." | "%2e%2e"
            )
    })
}

fn normalize_auth_subpath(uri_path: &str) -> Result<String, Response> {
    let raw = uri_path.strip_prefix("/auth/v1").unwrap_or(uri_path);
    let normalized = if raw.is_empty() { "/" } else { raw };
    if is_ambiguous_auth_subpath(normalized) {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_AUTH_PATH",
            "Invalid auth path",
        ));
    }
    Ok(normalized.to_owned())
}

fn is_admin_subpath(subpath: &str) -> bool {
    subpath
        .trim_start_matches('/')
        .split('/')
        .next()
        .is_some_and(|seg| seg.eq_ignore_ascii_case("admin"))
}

fn parse_admin_user_id_path(subpath: &str) -> Option<String> {
    let trimmed = subpath.trim_end_matches('/');
    let mut parts = trimmed.trim_start_matches('/').split('/');
    if !parts.next()?.eq_ignore_ascii_case("admin") {
        return None;
    }
    if !parts.next()?.eq_ignore_ascii_case("users") {
        return None;
    }
    let rest = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    Uuid::parse_str(rest).ok().map(|u| u.to_string())
}

fn collect_protected_admin_emails(
    state: &ControlBffState,
    owner: &LoadedProjectMaterial,
) -> BTreeSet<String> {
    let mut set = BTreeSet::new();
    for env_key in [
        "SUPACLOUD_PROTECTED_ADMIN_EMAILS",
        "STUDIO_ADMIN_EMAIL",
        "GOTRUE_ADMIN_EMAIL",
        "STUDIO_ADMIN_USERNAME",
    ] {
        if let Ok(raw) = std::env::var(env_key) {
            for part in raw.split(',') {
                let candidate = part.trim().to_ascii_lowercase();
                if candidate.contains('@') {
                    set.insert(candidate);
                }
            }
        }
    }
    for val in [
        owner.config.get("protected_admin_emails"),
        owner
            .config
            .get("auth")
            .and_then(|a| a.get("protected_admin_emails")),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(arr) = val.as_array() {
            for item in arr.iter().filter_map(Value::as_str) {
                let c = item.trim().to_ascii_lowercase();
                if c.contains('@') {
                    set.insert(c);
                }
            }
        } else if let Some(s) = val.as_str() {
            for part in s.split(',') {
                let c = part.trim().to_ascii_lowercase();
                if c.contains('@') {
                    set.insert(c);
                }
            }
        }
    }
    let guard = state.mem.lock();
    if let Some(members) = guard.org_members.get("supacloud") {
        for m in members {
            if matches!(m.role.as_str(), "owner" | "admin") && m.email.contains('@') {
                set.insert(m.email.trim().to_ascii_lowercase());
            }
        }
    }
    set
}

fn extract_source_project_ref(value: &Value) -> Option<&str> {
    value
        .get("app_metadata")
        .and_then(|a| a.get("source_project_ref"))
        .and_then(Value::as_str)
        .or_else(|| {
            value
                .get("user")
                .and_then(|u| u.get("app_metadata"))
                .and_then(|a| a.get("source_project_ref"))
                .and_then(Value::as_str)
        })
}

fn is_protected_gotrue_user(user: &Value, protected_emails: &BTreeSet<String>) -> bool {
    if user.get("is_super_admin").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if let Some(email) = user.get("email").and_then(Value::as_str) {
        if protected_emails.contains(&email.trim().to_ascii_lowercase()) {
            return true;
        }
    }
    if let Some(role) = user.get("role").and_then(Value::as_str) {
        if matches!(
            role,
            "supabase_admin" | "service_role" | "super_admin" | "platform_admin"
        ) {
            return true;
        }
    }
    if let Some(app_meta) = user.get("app_metadata").and_then(Value::as_object) {
        if app_meta.get("platform_admin").and_then(Value::as_bool) == Some(true)
            || app_meta.get("is_super_admin").and_then(Value::as_bool) == Some(true)
        {
            return true;
        }
        if let Some(r) = app_meta.get("role").and_then(Value::as_str) {
            if matches!(r, "super_admin" | "platform_admin" | "supabase_admin") {
                return true;
            }
        }
    }
    false
}

fn wildcard_pattern_matches(pattern: &str, candidate: &str) -> bool {
    if !pattern.contains('*') {
        let p = pattern.trim_end_matches('/');
        if candidate == p {
            return true;
        }
        if let (Ok(pu), Ok(cu)) = (Url::parse(p), Url::parse(candidate)) {
            let same_origin = pu.scheme() == cu.scheme()
                && pu.host_str() == cu.host_str()
                && pu.port_or_known_default() == cu.port_or_known_default();
            if same_origin {
                let base_path = pu.path().trim_end_matches('/');
                if base_path.is_empty()
                    || cu.path() == base_path
                    || cu.path().starts_with(&format!("{base_path}/"))
                {
                    return true;
                }
            }
        }
        return false;
    }

    let mut regex_str = String::from("^");
    let chars: Vec<char> = pattern.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '*' && i + 1 < chars.len() && chars[i + 1] == '*' {
            regex_str.push_str(".*");
            i += 2;
        } else if chars[i] == '*' {
            regex_str.push_str("[^/?#]*");
            i += 1;
        } else {
            let ch = chars[i];
            if "\\.^$+()[]{}|?".contains(ch) {
                regex_str.push('\\');
            }
            regex_str.push(ch);
            i += 1;
        }
    }
    regex_str.push('$');
    regex::Regex::new(&regex_str)
        .map(|re| re.is_match(candidate))
        .unwrap_or(false)
}

fn resolve_validated_redirect_to(
    project: &LoadedProjectMaterial,
    requested: Option<&str>,
) -> Result<String, Response> {
    let default_target = project
        .site_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| resolve_project_api_url(project));

    let candidate = match requested.map(str::trim).filter(|s| !s.is_empty()) {
        Some(val) => val.to_owned(),
        None => return Ok(default_target),
    };

    let Ok(parsed) = Url::parse(&candidate) else {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "SHARED_AUTH_ADMIN_REDIRECT_FORBIDDEN",
            "redirect_to must be a valid absolute URL within this project's allowed origins",
        ));
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "SHARED_AUTH_ADMIN_REDIRECT_FORBIDDEN",
            "redirect_to must use http or https on shared GoTrue",
        ));
    }

    let mut allowed_patterns = Vec::new();
    if let Some(ref site) = project.site_url {
        let trimmed = site.trim();
        if !trimmed.is_empty() {
            allowed_patterns.push(trimmed.to_owned());
        }
    }
    if let Some(ref list) = project.uri_allow_list {
        for item in list.split([',', '\n']) {
            let trimmed = item.trim();
            if !trimmed.is_empty() {
                allowed_patterns.push(trimmed.to_owned());
            }
        }
    }
    allowed_patterns.push(resolve_project_api_url(project));

    if allowed_patterns
        .iter()
        .any(|pat| wildcard_pattern_matches(pat, &candidate))
    {
        Ok(candidate)
    } else {
        Err(json_error(
            StatusCode::FORBIDDEN,
            "SHARED_AUTH_ADMIN_REDIRECT_FORBIDDEN",
            "redirect_to is outside this project's configured site_url / uri_allow_list",
        ))
    }
}

fn rewrite_action_link_for_project(
    raw_link: &str,
    project_api_url: &str,
    validated_redirect_to: &str,
) -> String {
    let base = project_api_url.trim_end_matches('/');
    if let Ok(mut parsed) = Url::parse(raw_link) {
        let has_redirect = parsed.query_pairs().any(|(k, _)| k == "redirect_to");
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(k, v)| {
                if k == "redirect_to" {
                    (k.into_owned(), validated_redirect_to.to_owned())
                } else {
                    (k.into_owned(), v.into_owned())
                }
            })
            .collect();
        parsed.query_pairs_mut().clear();
        for (k, v) in pairs {
            parsed.query_pairs_mut().append_pair(&k, &v);
        }
        if !has_redirect {
            parsed
                .query_pairs_mut()
                .append_pair("redirect_to", validated_redirect_to);
        }
        let query = parsed.query().map(|q| format!("?{q}")).unwrap_or_default();
        return format!("{base}/auth/v1/verify{query}");
    }
    raw_link.to_owned()
}

fn query_param_value(query: Option<&str>, key: &str) -> Option<String> {
    let q = query?;
    url::form_urlencoded::parse(q.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

#[allow(clippy::too_many_arguments)]
async fn forward_raw_gotrue_http(
    state: &ControlBffState,
    method: Method,
    target_url: &str,
    incoming_headers: &HeaderMap,
    override_apikey: Option<&str>,
    override_bearer: Option<&str>,
    upstream_project_ref: &str,
    public_host: &str,
    client_ip: &str,
    forwarded_proto: Option<&str>,
    body: Body,
) -> Response {
    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut req = state.proxy_http.request(req_method, target_url);
    for (k, v) in incoming_headers {
        let lower = k.as_str().to_ascii_lowercase();
        if HOP_HEADERS.contains(&lower.as_str())
            || matches!(
                lower.as_str(),
                "apikey"
                    | "authorization"
                    | "baggage"
                    | "tracestate"
                    | "x-forwarded-host"
                    | "x-forwarded-proto"
                    | "x-forwarded-for"
                    | "x-real-ip"
                    | "x-project-ref"
                    | "x-supacloud-project-ref"
            )
        {
            continue;
        }
        req = req.header(k, v);
    }
    if let Some(ak) = override_apikey {
        req = req.header("apikey", ak);
    }
    if let Some(br) = override_bearer {
        req = req.header("authorization", format!("Bearer {br}"));
    }
    if !public_host.is_empty() {
        req = req.header("x-forwarded-host", public_host);
    }
    if let Some(proto) = forwarded_proto {
        req = req.header("x-forwarded-proto", proto);
    }
    req = req
        .header("x-forwarded-for", client_ip)
        .header("x-real-ip", client_ip)
        .header("x-supacloud-project-ref", upstream_project_ref);
    if !matches!(method, Method::GET | Method::HEAD) {
        req = req.body(reqwest::Body::wrap_stream(body.into_data_stream()));
    }

    match req.send().await {
        Ok(upstream) => {
            let status =
                StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut resp_headers = HeaderMap::new();
            for (k, v) in upstream.headers() {
                let lower = k.as_str().to_ascii_lowercase();
                // Preserve content-encoding because workspace reqwest does not auto-decompress.
                if HOP_HEADERS.contains(&lower.as_str()) {
                    continue;
                }
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    resp_headers.append(hn, hv);
                }
            }
            let mut resp = Response::new(Body::from_stream(upstream.bytes_stream()));
            *resp.status_mut() = status;
            *resp.headers_mut() = resp_headers;
            resp
        }
        Err(err) => {
            if err.is_timeout() {
                json_error(
                    StatusCode::GATEWAY_TIMEOUT,
                    "GOTRUE_TIMEOUT",
                    "Upstream Proxy Timeout",
                )
            } else {
                json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "GOTRUE_UNAVAILABLE",
                    "Upstream Temporarily Unavailable",
                )
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_fenced_local_user_delete(
    state: &ControlBffState,
    project_ref: &str,
    user_id: &str,
    query: Option<&str>,
    body: &Bytes,
    gotrue_base: &str,
    admin_token: &str,
    client_ip: &str,
    forwarded_proto: Option<&str>,
) -> Response {
    let mut should_soft_delete = query_param_value(query, "should_soft_delete")
        .is_some_and(|v| v.eq_ignore_ascii_case("true"));
    if !body.is_empty() {
        let parsed: Value = match serde_json::from_slice(body) {
            Ok(v) => v,
            Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "400",
                    "Admin user deletion body must be valid JSON",
                )
            }
        };
        let Some(obj) = parsed.as_object() else {
            return json_error(
                StatusCode::BAD_REQUEST,
                "400",
                "Admin user deletion body must be a JSON object",
            );
        };
        if let Some(flag) = obj.get("should_soft_delete").and_then(Value::as_bool) {
            should_soft_delete = flag;
        }
    }

    let op_id = Uuid::new_v4().to_string();
    let now = SystemTime::now();
    let mut record = UserDeletionFenceRecord {
        project_ref: project_ref.to_owned(),
        user_id: user_id.to_owned(),
        status: UserDeletionFenceStatus::Deleting,
        should_soft_delete,
        operation_id: op_id.clone(),
        operation_expires_at: format_iso8601_utc_ms(system_time_to_ms(
            now + Duration::from_secs(300),
        )),
        updated_at: format_iso8601_utc_ms(system_time_to_ms(now)),
    };
    state
        .mem
        .lock()
        .deletion_fences
        .insert((project_ref.to_owned(), user_id.to_owned()), record.clone());
    persist_deletion_fence(state, &record, &op_id).await;

    let target =
        format!("{gotrue_base}/admin/users/{user_id}?should_soft_delete={should_soft_delete}");
    let mut del_req = state
        .http
        .delete(&target)
        .header("authorization", format!("Bearer {admin_token}"))
        .header("apikey", admin_token)
        .header("x-forwarded-for", client_ip)
        .header("x-real-ip", client_ip)
        .header("x-supacloud-project-ref", project_ref);
    if let Some(proto) = forwarded_proto {
        del_req = del_req.header("x-forwarded-proto", proto);
    }
    let send_res = del_req
        .json(&json!({ "should_soft_delete": should_soft_delete }))
        .send()
        .await;

    match send_res {
        Ok(upstream) => {
            let status =
                StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let payload_bytes = upstream.bytes().await.unwrap_or_default();
            if status.is_success() || status == StatusCode::NOT_FOUND {
                record.status = UserDeletionFenceStatus::Deleted;
                record.updated_at = now_utc_iso();
                persist_deletion_fence(state, &record, &op_id).await;
                state
                    .mem
                    .lock()
                    .deletion_fences
                    .insert((project_ref.to_owned(), user_id.to_owned()), record);
                if status == StatusCode::NOT_FOUND {
                    return json_error(StatusCode::NOT_FOUND, "user_not_found", "User not found");
                }
                if payload_bytes.is_empty() {
                    return Json(json!({})).into_response();
                }
                let val: Value =
                    serde_json::from_slice(&payload_bytes).unwrap_or_else(|_| json!({}));
                (status, Json(val)).into_response()
            } else {
                record.status = UserDeletionFenceStatus::Failed;
                record.updated_at = now_utc_iso();
                persist_deletion_fence(state, &record, &op_id).await;
                state
                    .mem
                    .lock()
                    .deletion_fences
                    .insert((project_ref.to_owned(), user_id.to_owned()), record);
                let val: Value = serde_json::from_slice(&payload_bytes)
                    .unwrap_or_else(|_| json!({ "message": "GoTrue admin user delete failed" }));
                (status, Json(val)).into_response()
            }
        }
        Err(err) => {
            record.status = UserDeletionFenceStatus::Failed;
            record.updated_at = now_utc_iso();
            persist_deletion_fence(state, &record, &op_id).await;
            state
                .mem
                .lock()
                .deletion_fences
                .insert((project_ref.to_owned(), user_id.to_owned()), record);
            json_error(
                StatusCode::BAD_GATEWAY,
                "GOTRUE_DELETE_FAILED",
                format!("GoTrue admin delete request failed: {err}"),
            )
        }
    }
}

fn sanitize_subordinate_app_metadata(existing: Option<&Value>, project_ref: &str) -> Value {
    let mut map = existing
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for forbidden in [
        "role",
        "platform_admin",
        "is_super_admin",
        "provider",
        "providers",
    ] {
        map.remove(forbidden);
    }
    map.insert(
        "source_project_ref".to_owned(),
        Value::String(project_ref.to_owned()),
    );
    Value::Object(map)
}

#[allow(clippy::too_many_arguments)]
async fn broker_shared_gotrue_admin(
    state: &ControlBffState,
    method: Method,
    subpath: &str,
    query: Option<&str>,
    project: &LoadedProjectMaterial,
    owner: &LoadedProjectMaterial,
    gotrue_base: &str,
    admin_token: &str,
    client_ip: &str,
    forwarded_proto: Option<&str>,
    body: Bytes,
) -> Response {
    let trimmed = subpath.trim_end_matches('/');
    let protected_emails = collect_protected_admin_emails(state, owner);
    let with_fwd = |rb: reqwest::RequestBuilder| -> reqwest::RequestBuilder {
        let rb = rb
            .header("x-forwarded-for", client_ip)
            .header("x-real-ip", client_ip);
        match forwarded_proto {
            Some(proto) => rb.header("x-forwarded-proto", proto),
            None => rb,
        }
    };
    let project_api_url = resolve_project_api_url(project);

    // 1. POST /auth/v1/admin/generate_link
    if method == Method::POST && trimmed == "/admin/generate_link" {
        let mut payload: Map<String, Value> = match serde_json::from_slice(&body) {
            Ok(Value::Object(m)) => m,
            _ => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "400",
                    "generate_link payload must be a JSON object",
                )
            }
        };
        let link_type = payload
            .get("type")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if matches!(link_type, "email_change_current" | "email_change_new") {
            return json_error(
                StatusCode::FORBIDDEN,
                "SHARED_AUTH_ADMIN_SCOPE_FORBIDDEN",
                "Global email change links are forbidden for subordinate projects on shared GoTrue",
            );
        }
        if !matches!(link_type, "magiclink" | "recovery" | "invite" | "signup") {
            return json_error(
                StatusCode::BAD_REQUEST,
                "400",
                "Unsupported generate_link type",
            );
        }
        let email = payload
            .get("email")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| s.contains('@'))
            .unwrap_or("");
        if email.is_empty() {
            return json_error(StatusCode::BAD_REQUEST, "400", "Valid email is required");
        }
        if protected_emails.contains(&email.to_ascii_lowercase()) {
            return json_error(
                StatusCode::FORBIDDEN,
                "SHARED_AUTH_ADMIN_PROTECTED_USER",
                "Shared GoTrue subordinate tenants cannot target protected platform administrators",
            );
        }

        let requested_redirect = query_param_value(query, "redirect_to")
            .or_else(|| {
                payload
                    .get("redirect_to")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .or_else(|| {
                payload
                    .get("options")
                    .and_then(|o| o.get("redirectTo").or_else(|| o.get("redirect_to")))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
        let validated_redirect =
            match resolve_validated_redirect_to(project, requested_redirect.as_deref()) {
                Ok(r) => r,
                Err(resp) => return resp,
            };

        payload.remove("role");
        payload.remove("app_metadata");
        payload.remove("is_super_admin");
        payload.remove("options");
        payload.insert(
            "redirect_to".to_owned(),
            Value::String(validated_redirect.clone()),
        );

        let mut target_url = match Url::parse(&format!("{gotrue_base}/admin/generate_link")) {
            Ok(u) => u,
            Err(_) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    "Invalid upstream GoTrue URL",
                )
            }
        };
        target_url
            .query_pairs_mut()
            .append_pair("redirect_to", &validated_redirect);

        let resp = match with_fwd(
            state
                .http
                .post(target_url)
                .header("authorization", format!("Bearer {admin_token}"))
                .header("apikey", admin_token)
                .header("x-supacloud-project-ref", &owner.project_ref),
        )
        .json(&Value::Object(payload))
        .send()
        .await
        {
            Ok(r) => r,
            Err(_) => {
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "GOTRUE_UNAVAILABLE",
                    "Upstream Temporarily Unavailable",
                )
            }
        };
        let status =
            StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        let bytes = resp.bytes().await.unwrap_or_default();
        let Ok(mut val) = serde_json::from_slice::<Value>(&bytes) else {
            let mut raw = Response::new(Body::from(bytes));
            *raw.status_mut() = status;
            return raw;
        };
        if status.is_success() {
            if is_protected_gotrue_user(&val, &protected_emails) {
                return json_error(
                    StatusCode::FORBIDDEN,
                    "SHARED_AUTH_ADMIN_PROTECTED_USER",
                    "Shared GoTrue subordinate tenants cannot target protected platform administrators",
                );
            }
            let response_source_ref = extract_source_project_ref(&val).map(str::to_owned);
            if let Some(ref source_ref) = response_source_ref {
                if source_ref != &project.project_ref {
                    return json_error(
                        StatusCode::FORBIDDEN,
                        "SHARED_AUTH_ADMIN_SCOPE_FORBIDDEN",
                        "Subordinate shared GoTrue projects cannot generate links for users owned by another project",
                    );
                }
            } else if let Some(existing_user_id) = val
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| Uuid::parse_str(id).ok())
            {
                if let Ok(existing_resp) = state
                    .http
                    .get(format!("{gotrue_base}/admin/users/{existing_user_id}"))
                    .header("authorization", format!("Bearer {admin_token}"))
                    .header("apikey", admin_token)
                    .header("x-supacloud-project-ref", &owner.project_ref)
                    .send()
                    .await
                {
                    if existing_resp.status().is_success() {
                        let existing_user =
                            existing_resp.json::<Value>().await.unwrap_or(Value::Null);
                        if is_protected_gotrue_user(&existing_user, &protected_emails) {
                            return json_error(
                                StatusCode::FORBIDDEN,
                                "SHARED_AUTH_ADMIN_PROTECTED_USER",
                                "Shared GoTrue subordinate tenants cannot target protected platform administrators",
                            );
                        }
                        if let Some(source_ref) = extract_source_project_ref(&existing_user) {
                            if source_ref != project.project_ref {
                                return json_error(
                                    StatusCode::FORBIDDEN,
                                    "SHARED_AUTH_ADMIN_SCOPE_FORBIDDEN",
                                    "Subordinate shared GoTrue projects cannot generate links for users owned by another project",
                                );
                            }
                        }
                    }
                }
            }
            if let Some(obj) = val.as_object_mut() {
                if let Some(link) = obj
                    .get("action_link")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                {
                    obj.insert(
                        "action_link".to_owned(),
                        Value::String(rewrite_action_link_for_project(
                            &link,
                            &project_api_url,
                            &validated_redirect,
                        )),
                    );
                }
                obj.insert(
                    "redirect_to".to_owned(),
                    Value::String(validated_redirect.clone()),
                );
                if let Some(props) = obj.get_mut("properties").and_then(Value::as_object_mut) {
                    if let Some(link) = props
                        .get("action_link")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                    {
                        props.insert(
                            "action_link".to_owned(),
                            Value::String(rewrite_action_link_for_project(
                                &link,
                                &project_api_url,
                                &validated_redirect,
                            )),
                        );
                    }
                    props.insert("redirect_to".to_owned(), Value::String(validated_redirect));
                }
            }
        }
        return (status, Json(val)).into_response();
    }

    // 2. POST /auth/v1/admin/users or POST /auth/v1/admin/invite
    if method == Method::POST && matches!(trimmed, "/admin/users" | "/admin/invite") {
        let mut payload: Map<String, Value> = match serde_json::from_slice(&body) {
            Ok(Value::Object(m)) => m,
            _ => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "400",
                    "Admin user payload must be a JSON object",
                )
            }
        };
        if let Some(email) = payload.get("email").and_then(Value::as_str) {
            if protected_emails.contains(&email.trim().to_ascii_lowercase()) {
                return json_error(
                    StatusCode::FORBIDDEN,
                    "SHARED_AUTH_ADMIN_PROTECTED_USER",
                    "Shared GoTrue subordinate tenants cannot target protected platform administrators",
                );
            }
        }
        for stripped in ["role", "is_super_admin", "ban_duration", "factors"] {
            payload.remove(stripped);
        }
        let stamped_meta =
            sanitize_subordinate_app_metadata(payload.get("app_metadata"), &project.project_ref);
        payload.insert("app_metadata".to_owned(), stamped_meta);

        let mut target_url = match Url::parse(&format!("{gotrue_base}{trimmed}")) {
            Ok(u) => u,
            Err(_) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "500",
                    "Invalid upstream GoTrue URL",
                )
            }
        };
        if trimmed == "/admin/invite" {
            let req_redirect = query_param_value(query, "redirect_to").or_else(|| {
                payload
                    .get("redirect_to")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });
            let validated_redirect =
                match resolve_validated_redirect_to(project, req_redirect.as_deref()) {
                    Ok(r) => r,
                    Err(resp) => return resp,
                };
            payload.insert(
                "redirect_to".to_owned(),
                Value::String(validated_redirect.clone()),
            );
            target_url
                .query_pairs_mut()
                .append_pair("redirect_to", &validated_redirect);
        }

        return match with_fwd(
            state
                .http
                .post(target_url)
                .header("authorization", format!("Bearer {admin_token}"))
                .header("apikey", admin_token)
                .header("x-supacloud-project-ref", &owner.project_ref),
        )
        .json(&Value::Object(payload))
        .send()
        .await
        {
            Ok(resp) => {
                let status =
                    StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
                let val = resp.json::<Value>().await.unwrap_or_else(|_| json!({}));
                (status, Json(val)).into_response()
            }
            Err(_) => json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "GOTRUE_UNAVAILABLE",
                "Upstream Temporarily Unavailable",
            ),
        };
    }

    // 3. Single-user routes: GET / PUT / PATCH /auth/v1/admin/users/{user_id}
    if let Some(user_id) = parse_admin_user_id_path(trimmed) {
        if method == Method::GET {
            return match state
                .http
                .get(format!("{gotrue_base}/admin/users/{user_id}"))
                .header("authorization", format!("Bearer {admin_token}"))
                .header("apikey", admin_token)
                .header("x-supacloud-project-ref", &owner.project_ref)
                .send()
                .await
            {
                Ok(resp) => {
                    let status = StatusCode::from_u16(resp.status().as_u16())
                        .unwrap_or(StatusCode::BAD_GATEWAY);
                    let val = resp.json::<Value>().await.unwrap_or_else(|_| json!({}));
                    if status.is_success() && is_protected_gotrue_user(&val, &protected_emails) {
                        return json_error(
                            StatusCode::NOT_FOUND,
                            "user_not_found",
                            "User not found",
                        );
                    }
                    if status.is_success() {
                        if let Some(source_ref) = extract_source_project_ref(&val) {
                            if source_ref != project.project_ref {
                                return json_error(
                                    StatusCode::FORBIDDEN,
                                    "SHARED_AUTH_ADMIN_SCOPE_FORBIDDEN",
                                    "Subordinate shared GoTrue projects may only read users created by the same project",
                                );
                            }
                        }
                    }
                    (status, Json(val)).into_response()
                }
                Err(_) => json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "GOTRUE_UNAVAILABLE",
                    "Upstream Temporarily Unavailable",
                ),
            };
        }

        if matches!(method, Method::PUT | Method::PATCH) {
            let patch_obj: Map<String, Value> = match serde_json::from_slice(&body) {
                Ok(Value::Object(m)) => m,
                _ => {
                    return json_error(
                        StatusCode::BAD_REQUEST,
                        "400",
                        "User update payload must be a JSON object",
                    )
                }
            };
            if patch_obj.is_empty()
                || patch_obj
                    .keys()
                    .any(|k| !matches!(k.as_str(), "user_metadata" | "data"))
            {
                return json_error(
                    StatusCode::FORBIDDEN,
                    "SHARED_AUTH_ADMIN_SCOPE_FORBIDDEN",
                    "Subordinate shared GoTrue projects may only update user_metadata on users they created",
                );
            }
            let next_meta = patch_obj
                .get("user_metadata")
                .or_else(|| patch_obj.get("data"))
                .cloned()
                .unwrap_or_else(|| json!({}));
            if !next_meta.is_object() {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "400",
                    "user_metadata must be a JSON object",
                );
            }

            let existing_resp = match state
                .http
                .get(format!("{gotrue_base}/admin/users/{user_id}"))
                .header("authorization", format!("Bearer {admin_token}"))
                .header("apikey", admin_token)
                .header("x-supacloud-project-ref", &owner.project_ref)
                .send()
                .await
            {
                Ok(r) => r,
                Err(_) => {
                    return json_error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "GOTRUE_UNAVAILABLE",
                        "Upstream Temporarily Unavailable",
                    )
                }
            };
            if existing_resp.status() == reqwest::StatusCode::NOT_FOUND {
                return json_error(StatusCode::NOT_FOUND, "user_not_found", "User not found");
            }
            let existing_user = existing_resp
                .json::<Value>()
                .await
                .unwrap_or_else(|_| json!({}));
            if is_protected_gotrue_user(&existing_user, &protected_emails) {
                return json_error(
                    StatusCode::FORBIDDEN,
                    "SHARED_AUTH_ADMIN_SCOPE_FORBIDDEN",
                    "Cannot modify protected user from subordinate shared GoTrue project",
                );
            }
            let source_ref = existing_user
                .get("app_metadata")
                .and_then(|a| a.get("source_project_ref"))
                .and_then(Value::as_str);
            if source_ref != Some(project.project_ref.as_str()) {
                return json_error(
                    StatusCode::FORBIDDEN,
                    "SHARED_AUTH_ADMIN_SCOPE_FORBIDDEN",
                    "Subordinate shared GoTrue projects may only update users created by the same project",
                );
            }

            return match with_fwd(
                state
                    .http
                    .put(format!("{gotrue_base}/admin/users/{user_id}"))
                    .header("authorization", format!("Bearer {admin_token}"))
                    .header("apikey", admin_token)
                    .header("x-supacloud-project-ref", &owner.project_ref),
            )
            .json(&json!({ "user_metadata": next_meta }))
            .send()
            .await
            {
                Ok(resp) => {
                    let status = StatusCode::from_u16(resp.status().as_u16())
                        .unwrap_or(StatusCode::BAD_GATEWAY);
                    let val = resp.json::<Value>().await.unwrap_or_else(|_| json!({}));
                    (status, Json(val)).into_response()
                }
                Err(_) => json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "GOTRUE_UNAVAILABLE",
                    "Upstream Temporarily Unavailable",
                ),
            };
        }
    }

    // 4. All global/destructive shared Admin routes (listUsers, deleteUser, MFA factors, SSO, etc.)
    json_error(
        StatusCode::FORBIDDEN,
        "SHARED_AUTH_ADMIN_SCOPE_FORBIDDEN",
        "Operation is not permitted for subordinate projects on shared GoTrue; use the auth authority project",
    )
}

/// Unified `/auth/v1` proxy & Tenant-Scoped Shared GoTrue Admin Broker.
pub async fn proxy_auth_v1(
    State(state): State<Arc<ControlBffState>>,
    req: axum::extract::Request,
) -> Response {
    let (parts, body) = req.into_parts();
    let method = parts.method;
    let uri = parts.uri;
    let headers = parts.headers;
    let peer_addr = parts
        .extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|ci| ci.0);
    let client_ip = supacloud_runtime_core::proxy_stream::resolve_trusted_forwarded_client_ip(
        &headers, peer_addr,
    );
    let forwarded_proto =
        supacloud_runtime_core::proxy_stream::resolve_trusted_forwarded_proto(&headers, peer_addr);

    let subpath = match normalize_auth_subpath(uri.path()) {
        Ok(p) => p,
        Err(resp) => return resp,
    };

    let explicit_ref = first_header_token(&headers, "x-supacloud-project-ref")
        .filter(|s| !s.starts_with('_'))
        .or_else(|| {
            first_header_token(&headers, "x-supabase-project").filter(|s| !s.starts_with('_'))
        })
        .or_else(|| extract_host_project_ref(&headers, &uri));

    let raw_apikey = first_header_token(&headers, "apikey");
    let raw_bearer = extract_bearer_token(&headers);

    if let Some(ref exp) = explicit_ref {
        if !is_valid_project_ref(exp) {
            return json_error(StatusCode::BAD_REQUEST, "400", "Invalid tenant reference");
        }
    }

    let apikey_owner_ref = match raw_apikey.as_deref() {
        Some(k) => lookup_project_ref_by_credential(&state, k).await,
        None => None,
    };
    let bearer_owner_ref = match raw_bearer.as_deref() {
        Some(b) => lookup_project_ref_by_credential(&state, b).await,
        None => None,
    };

    let project_ref = match explicit_ref {
        Some(exp) => {
            if let Some(ref ak_ref) = apikey_owner_ref {
                if ak_ref != &exp {
                    return invalid_api_key_response();
                }
            }
            if let Some(ref br_ref) = bearer_owner_ref {
                if br_ref != &exp {
                    return invalid_api_key_response();
                }
            }
            exp
        }
        None => {
            if let (Some(ref ak_ref), Some(ref br_ref)) = (&apikey_owner_ref, &bearer_owner_ref) {
                if ak_ref != br_ref {
                    return invalid_api_key_response();
                }
            }
            match apikey_owner_ref.or(bearer_owner_ref) {
                Some(inferred) => inferred,
                None => {
                    if raw_apikey.as_deref().is_some_and(is_opaque_api_key)
                        || raw_bearer.as_deref().is_some_and(is_opaque_api_key)
                    {
                        return invalid_api_key_response();
                    }
                    return json_error(
                        StatusCode::BAD_REQUEST,
                        "MISSING_TENANT_REF",
                        "Missing tenant reference",
                    );
                }
            }
        }
    };

    let Some(mut project) = load_project_material(&state, &project_ref).await else {
        if raw_apikey.as_deref().is_some_and(is_opaque_api_key)
            || raw_bearer.as_deref().is_some_and(is_opaque_api_key)
        {
            return invalid_api_key_response();
        }
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };
    if ensure_aligned_project_keys(&state, &mut project)
        .await
        .is_err()
    {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "500",
            "Failed to align project authentication material",
        );
    }

    let apikey_role = match raw_apikey.as_deref() {
        Some(k) => match classify_project_credential(k, &project) {
            Ok(CredentialRole::UserBearer) | Err(()) => return invalid_api_key_response(),
            Ok(role) => Some(role),
        },
        None => None,
    };
    let bearer_role = match raw_bearer.as_deref() {
        Some(b) => match classify_project_credential(b, &project) {
            Ok(role) => Some(role),
            Err(()) => return invalid_api_key_response(),
        },
        None => None,
    };

    let has_service_role = apikey_role == Some(CredentialRole::ServiceRole)
        || bearer_role == Some(CredentialRole::ServiceRole);
    let has_user_bearer = apikey_role == Some(CredentialRole::UserBearer)
        || bearer_role == Some(CredentialRole::UserBearer);
    let admin_route = is_admin_subpath(&subpath);
    if admin_route && (!has_service_role || has_user_bearer) {
        return invalid_api_key_response();
    }

    let (auth_mode, authority_ref) = resolve_auth_runtime_mode(&state, &project_ref);
    let authority = if auth_mode == AuthRuntimeMode::Shared {
        let Some(mut owner) = load_project_material(&state, &authority_ref).await else {
            return json_error(
                StatusCode::BAD_GATEWAY,
                "AUTH_OWNER_NOT_ACTIVE",
                "Tenant backend not active",
            );
        };
        let _ = ensure_aligned_project_keys(&state, &mut owner).await;
        owner
    } else {
        project.clone()
    };

    let Some(gotrue_base) = resolve_gotrue_base_url(&authority) else {
        return json_error(
            StatusCode::BAD_GATEWAY,
            "TENANT_BACKEND_NOT_ACTIVE",
            "Tenant backend not active",
        );
    };

    if admin_route {
        let Some(admin_token) = resolve_gotrue_admin_token(&state, &authority) else {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "GOTRUE_ADMIN_CREDENTIAL_UNAVAILABLE",
                "GoTrue authority admin credential is unavailable",
            );
        };
        if auth_mode == AuthRuntimeMode::Shared {
            let body_bytes = match axum::body::to_bytes(body, 2 * 1024 * 1024).await {
                Ok(b) => b,
                Err(_) => {
                    return json_error(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "413",
                        "Admin request payload too large",
                    )
                }
            };
            return broker_shared_gotrue_admin(
                &state,
                method,
                &subpath,
                uri.query(),
                &project,
                &authority,
                &gotrue_base,
                &admin_token,
                &client_ip,
                forwarded_proto,
                body_bytes,
            )
            .await;
        }

        if method == Method::DELETE {
            if let Some(user_id) = parse_admin_user_id_path(&subpath) {
                let body_bytes = match axum::body::to_bytes(body, 2 * 1024 * 1024).await {
                    Ok(b) => b,
                    Err(_) => {
                        return json_error(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "413",
                            "Admin request payload too large",
                        )
                    }
                };
                return execute_fenced_local_user_delete(
                    &state,
                    &project_ref,
                    &user_id,
                    uri.query(),
                    &body_bytes,
                    &gotrue_base,
                    &admin_token,
                    &client_ip,
                    forwarded_proto,
                )
                .await;
            }
        }

        let target_url = match uri.query().filter(|q| !q.is_empty()) {
            Some(q) => format!("{gotrue_base}{subpath}?{q}"),
            None => format!("{gotrue_base}{subpath}"),
        };
        let public_host = host_from_url_str(&resolve_project_api_url(&project));
        return forward_raw_gotrue_http(
            &state,
            method,
            &target_url,
            &headers,
            Some(&admin_token),
            Some(&admin_token),
            &authority.project_ref,
            &public_host,
            &client_ip,
            forwarded_proto,
            body,
        )
        .await;
    }

    // Non-admin `/auth/v1/*` routes:
    // - In `shared` mode, subordinate project credentials (`anon` or `service_role`) downgrade
    //   strictly to `authority.anon_key` so non-admin endpoints never receive owner service_role.
    // - User Bearer tokens (`CredentialRole::UserBearer`) pass through unchanged.
    let upstream_apikey = match (auth_mode, apikey_role) {
        (AuthRuntimeMode::Shared, Some(_)) => Some(authority.anon_key.clone()),
        (_, Some(CredentialRole::Anon)) => Some(authority.anon_key.clone()),
        (_, Some(CredentialRole::ServiceRole)) => resolve_gotrue_admin_token(&state, &authority),
        _ => None,
    };
    let upstream_bearer = match (auth_mode, bearer_role) {
        (_, Some(CredentialRole::UserBearer)) => raw_bearer,
        (AuthRuntimeMode::Shared, Some(_)) => Some(authority.anon_key.clone()),
        (_, Some(CredentialRole::Anon)) => Some(authority.anon_key.clone()),
        (_, Some(CredentialRole::ServiceRole)) => resolve_gotrue_admin_token(&state, &authority),
        (_, None) => upstream_apikey.clone(),
    };

    let target_url = match uri.query().filter(|q| !q.is_empty()) {
        Some(q) => format!("{gotrue_base}{subpath}?{q}"),
        None => format!("{gotrue_base}{subpath}"),
    };
    let public_host = host_from_url_str(&resolve_project_api_url(&project));
    forward_raw_gotrue_http(
        &state,
        method,
        &target_url,
        &headers,
        upstream_apikey.as_deref(),
        upstream_bearer.as_deref(),
        &authority.project_ref,
        &public_host,
        &client_ip,
        forwarded_proto,
        body,
    )
    .await
}

/// Forwards `/v1/projects/{ref}/auth/oauth-clients*` requests to the project's
/// live GoTrue `/admin/oauth/clients*` endpoint using an ES256 (or legacy
/// service_role) admin token.
///
/// Returns `None` only in in-memory test configurations where neither `meta_pool`
/// nor an explicit GoTrue URL/port is configured, allowing unit tests to keep
/// using the in-memory `auth_oauth_clients` store.
pub(crate) async fn proxy_gotrue_oauth_clients_request(
    state: &ControlBffState,
    project_ref: &str,
    method: Method,
    client_id: Option<&str>,
    action_suffix: Option<&str>,
    body: Option<Value>,
) -> Option<Response> {
    let mut project = match load_project_material(state, project_ref).await {
        Some(material) => material,
        None => {
            state.meta_pool.as_ref()?;
            return Some(json_error(
                StatusCode::NOT_FOUND,
                "PROJECT_NOT_FOUND",
                "Project not found",
            ));
        }
    };

    let (auth_mode, authority_ref) = resolve_auth_runtime_mode(state, project_ref);
    let authority = if auth_mode == AuthRuntimeMode::Shared {
        let Some(mut owner) = load_project_material(state, &authority_ref).await else {
            return Some(json_error(
                StatusCode::BAD_GATEWAY,
                "AUTH_OWNER_NOT_ACTIVE",
                "Tenant backend not active",
            ));
        };
        let _ = ensure_aligned_project_keys(state, &mut owner).await;
        owner
    } else {
        let _ = ensure_aligned_project_keys(state, &mut project).await;
        project
    };

    let Some(gotrue_base) = resolve_gotrue_base_url(&authority) else {
        state.meta_pool.as_ref()?;
        return Some(json_error(
            StatusCode::BAD_GATEWAY,
            "TENANT_BACKEND_NOT_ACTIVE",
            "Tenant backend not active",
        ));
    };

    if let Some(cid) = client_id {
        if Uuid::parse_str(cid).is_err() {
            return Some(json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_OAUTH_CLIENT_ID",
                "Invalid OAuth client ID",
            ));
        }
    }

    let Some(admin_token) = resolve_gotrue_admin_token(state, &authority) else {
        return Some(json_error(
            StatusCode::BAD_GATEWAY,
            "TENANT_AUTH_UNAVAILABLE",
            "GoTrue OAuth admin credentials unavailable",
        ));
    };

    let target_url = match (client_id, action_suffix) {
        (None, None) => format!("{gotrue_base}/admin/oauth/clients"),
        (Some(cid), None) => format!("{gotrue_base}/admin/oauth/clients/{cid}"),
        (Some(cid), Some(suffix)) => format!("{gotrue_base}/admin/oauth/clients/{cid}/{suffix}"),
        (None, Some(suffix)) => format!("{gotrue_base}/admin/oauth/clients/{suffix}"),
    };

    let normalized_body = match (method.clone(), client_id, body) {
        (Method::POST, None, Some(Value::Object(mut obj))) => {
            let is_public = obj.get("client_type").and_then(Value::as_str) == Some("public")
                || obj
                    .get("token_endpoint_auth_method")
                    .and_then(Value::as_str)
                    == Some("none");
            if is_public {
                obj.insert(
                    "token_endpoint_auth_method".to_owned(),
                    Value::String("none".to_owned()),
                );
                obj.entry("client_secret".to_owned())
                    .or_insert_with(|| Value::String(String::new()));
            }
            Some(Value::Object(obj))
        }
        (_, _, other) => other,
    };

    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut req = state
        .proxy_http
        .request(req_method, &target_url)
        .header("authorization", format!("Bearer {admin_token}"))
        .header("apikey", &admin_token)
        .header("accept", "application/json")
        .header("x-supacloud-project-ref", &authority.project_ref);
    if let Some(payload) = normalized_body {
        req = req.json(&payload);
    }

    let upstream = match req.send().await {
        Ok(resp) => resp,
        Err(_) => {
            return Some(json_error(
                StatusCode::BAD_GATEWAY,
                "GOTRUE_OAUTH_ADMIN_UNAVAILABLE",
                "GoTrue OAuth admin endpoint unavailable",
            ));
        }
    };

    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if status == StatusCode::NO_CONTENT {
        return Some(StatusCode::NO_CONTENT.into_response());
    }

    let bytes = match upstream.bytes().await {
        Ok(b) => b,
        Err(_) => {
            return Some(json_error(
                StatusCode::BAD_GATEWAY,
                "GOTRUE_OAUTH_ADMIN_UNAVAILABLE",
                "Failed to read GoTrue OAuth admin response",
            ));
        }
    };

    if bytes.is_empty() {
        return Some(status.into_response());
    }

    match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Array(arr)) if method == Method::GET && client_id.is_none() => {
            Some((status, Json(json!({ "clients": arr }))).into_response())
        }
        Ok(parsed) => Some((status, Json(parsed)).into_response()),
        Err(_) => Some(json_error(
            if status.is_success() {
                StatusCode::BAD_GATEWAY
            } else {
                status
            },
            "GOTRUE_OAUTH_ADMIN_INVALID_RESPONSE",
            "GoTrue OAuth admin returned an unexpected response",
        )),
    }
}

#[cfg(test)]
#[path = "auth_gateway_broker_tests.rs"]
mod tests;
