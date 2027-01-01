//! Wave 15: unified Supabase SDK compatibility proxy hosted inside `supacloud-data-gateway`.
//!
//! Absorbs `packages/management-api/src/routes/sdk-proxy.ts`:
//! resolves tenant by header / Host / registered opaque API key, verifies project
//! key ownership, translates opaque `sb_publishable_*` / `sb_secret_*` keys to
//! upstream JWTs, routes REST & GraphQL to the project's `postrust_port`,
//! guards Postrust OpenAPI root & system paths, normalizes `columns` query params,
//! and streams request/response bodies without buffering caps.

use crate::gateway::{current_epoch_ms, registered_api_key, DataGatewayError};
use crate::server::{build_cors_preflight_response, map_gateway_err, DataGatewayState};
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use supacloud_contracts::{ApiPrincipalRole, TenantDataPlaneProjection};
use supacloud_dataplane_core::auth_kernel::is_opaque_api_key;
use supacloud_dataplane_core::postrust_guard::should_reject_anon_openapi_root;
use supacloud_runtime_core::proxy_stream::{
    append_upstream_response_headers, sanitize_proxy_request_headers,
};

pub use supacloud_dataplane_core::postrust_guard::{
    is_blocked_postrust_path, normalize_postrust_columns_query,
};

const WRITE_STICKINESS_MS: u64 = 5_000;
const DEFAULT_GRAPHQL_MAX_DEPTH: usize = 15;
const MAX_GRAPHQL_BODY_BYTES: usize = 2 * 1024 * 1024;

static REPLICA_RR_CURSOR: AtomicUsize = AtomicUsize::new(0);

#[allow(dead_code)]
pub(crate) fn tenants_config_dir() -> PathBuf {
    std::env::var_os("TENANT_CONFIG_DIR")
        .or_else(|| std::env::var_os("SUPACLOUD_TENANTS_DIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/etc/supabase/tenants"))
}

fn read_tenant_env_map(
    tenants_dir: &std::path::Path,
    project_ref: &str,
) -> Option<BTreeMap<String, String>> {
    supacloud_fs_authority::tenant_env::read_tenant_env(tenants_dir, project_ref).ok()
}

fn read_tenant_ferriskey_target(
    env: Option<&BTreeMap<String, String>>,
    project_ref: &str,
) -> Option<(String, String)> {
    let map = env?;
    let base = crate::auth_admin::resolve_tenant_ferriskey_base_url(map)?;
    let realm = crate::auth_admin::resolve_tenant_ferriskey_realm(map, project_ref).to_owned();
    Some((base, realm))
}

/// Detects retired GoTrue-only JSON password/signup endpoints under Zero-Fork FerrisKey mode.
/// Standard OIDC 2.1 endpoints (/authorize, /token with authorization_code/refresh_token/client_credentials/token-exchange,
/// /userinfo, /user, /logout, /introspect, /certs, /.well-known/*, /settings) return None and pass through.
pub fn is_retired_gotrue_endpoint_in_ferriskey_mode(
    suffix: &str,
    query: Option<&str>,
) -> Option<&'static str> {
    let clean = suffix.trim_matches('/');
    if clean.eq_ignore_ascii_case("signup")
        || clean.eq_ignore_ascii_case("recover")
        || clean.eq_ignore_ascii_case("magiclink")
        || clean.eq_ignore_ascii_case("invite")
        || clean.eq_ignore_ascii_case("reauthenticate")
        || clean.eq_ignore_ascii_case("sso")
    {
        return Some("retired_gotrue_json_endpoint");
    }
    if clean.eq_ignore_ascii_case("token") {
        if let Some(q) = query {
            let is_password_grant = url::form_urlencoded::parse(q.as_bytes()).any(|(k, v)| {
                k.eq_ignore_ascii_case("grant_type") && v.trim().eq_ignore_ascii_case("password")
            });
            if is_password_grant {
                return Some("retired_gotrue_ropc_password_grant");
            }
        }
    }
    None
}

fn build_ferriskey_410_upgrade_response(
    realm: &str,
    suffix: &str,
    reason: &'static str,
) -> Response {
    (
        StatusCode::GONE,
        Json(json!({
            "code": "UPGRADE_TO_OIDC_PKCE",
            "error": "deprecated_gotrue_endpoint",
            "reason": reason,
            "message": "Legacy GoTrue password/signup JSON endpoints are retired under Zero-Fork FerrisKey mode. Migrate to standard OIDC 2.1 Authorization Code + PKCE.",
            "engine": "ferriskey",
            "realm": realm,
            "retired_endpoint": format!("/auth/v1/{}", suffix.trim_matches('/')),
            "sdk_client": "SupaCloudFerrisKeyOidcClient",
            "oidc_discovery_url": "/auth/v1/.well-known/openid-configuration",
            "authorization_endpoint": "/auth/v1/authorize",
            "token_endpoint": "/auth/v1/token",
        })),
    )
        .into_response()
}

fn build_ferriskey_public_target(base: &str, realm: &str, suffix: &str) -> String {
    let b = base.trim_end_matches('/');
    let s = suffix.trim_start_matches('/');
    match s {
        ".well-known/openid-configuration" => {
            format!("{b}/realms/{realm}/.well-known/openid-configuration")
        }
        ".well-known/jwks.json" | "certs" => {
            format!("{b}/realms/{realm}/protocol/openid-connect/certs")
        }
        "token" => format!("{b}/realms/{realm}/protocol/openid-connect/token"),
        "authorize" => format!("{b}/realms/{realm}/protocol/openid-connect/auth"),
        "userinfo" | "user" => format!("{b}/realms/{realm}/protocol/openid-connect/userinfo"),
        "logout" => format!("{b}/realms/{realm}/protocol/openid-connect/logout"),
        "introspect" => format!("{b}/realms/{realm}/protocol/openid-connect/token/introspect"),
        "settings" | "login-settings" => format!("{b}/realms/{realm}/login-settings"),
        other if other.starts_with("realms/") => format!("{b}/{other}"),
        "" => format!("{b}/realms/{realm}"),
        other => format!("{b}/realms/{realm}/{other}"),
    }
}

fn read_tenant_local_auth_port(env: Option<&BTreeMap<String, String>>) -> Option<u16> {
    let map = env?;
    for key in [
        "SUPACLOUD_INTERNAL_AUTH_PORT",
        "SUPACLOUD_INTERNAL_GOTRUE_PORT",
        "GOTRUE_PORT",
    ] {
        if let Some(port) = map
            .get(key)
            .and_then(|v| v.trim().parse::<u16>().ok())
            .filter(|p| *p > 0)
        {
            return Some(port);
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReplicaBaseTarget {
    region: Option<String>,
    base_url: String,
}

fn parse_replica_base_list(raw: &str) -> Vec<ReplicaBaseTarget> {
    let mut out = Vec::new();
    for entry in supacloud_runtime_core::cluster_lsn::parse_regional_endpoints(raw) {
        let t = entry.endpoint.trim().trim_end_matches('/');
        if t.is_empty() {
            continue;
        }
        if t.starts_with("http://") || t.starts_with("https://") {
            out.push(ReplicaBaseTarget {
                region: entry.region,
                base_url: t.to_owned(),
            });
        } else if let Ok(port) = t.parse::<u16>() {
            if port > 0 {
                out.push(ReplicaBaseTarget {
                    region: entry.region,
                    base_url: format!("http://127.0.0.1:{port}"),
                });
            }
        }
    }
    out
}

fn resolve_preferred_read_region(
    headers: &HeaderMap,
    local_region: Option<&str>,
) -> Option<String> {
    for header_name in [
        "x-supacloud-prefer-region",
        "x-supacloud-region",
        "x-forwarded-region",
        "fly-region",
    ] {
        if let Some(raw) = headers.get(header_name).and_then(|v| v.to_str().ok()) {
            if let Some(norm) = supacloud_runtime_core::cluster_mesh::normalize_region_tag(raw) {
                return Some(norm);
            }
        }
    }
    local_region.and_then(supacloud_runtime_core::cluster_mesh::normalize_region_tag)
}

fn read_tenant_replica_bases(env: Option<&BTreeMap<String, String>>) -> Vec<ReplicaBaseTarget> {
    if let Some(map) = env {
        for key in [
            "SUPACLOUD_READ_REPLICAS",
            "READ_REPLICA_UPSTREAMS",
            "READ_REPLICA_PORTS",
        ] {
            if let Some(raw) = map
                .get(key)
                .map(String::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                let out = parse_replica_base_list(raw);
                if !out.is_empty() {
                    return out;
                }
            }
        }
    }
    for global_key in [
        "SUPACLOUD_CLUSTER_READ_POSTRUST_URLS",
        "SUPACLOUD_READ_REPLICAS",
    ] {
        if let Ok(raw) = std::env::var(global_key) {
            let out = parse_replica_base_list(&raw);
            if !out.is_empty() {
                return out;
            }
        }
    }
    Vec::new()
}

fn sanitize_graphql_query_source(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = String::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if i + 2 < bytes.len() && &bytes[i..i + 3] == b"\"\"\"" {
            i += 3;
            while i + 2 < bytes.len() && &bytes[i..i + 3] != b"\"\"\"" {
                i += 1;
            }
            i = (i + 3).min(bytes.len());
            out.push(' ');
            continue;
        }
        if bytes[i] == b'"' {
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(bytes.len());
                    continue;
                }
                if bytes[i] == b'"' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            out.push(' ');
            continue;
        }
        if bytes[i] == b'#' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        out.push(bytes[i] as char);
        i += 1;
    }
    out
}

fn contains_graphql_ident(sanitized: &str, ident: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = sanitized[start..].find(ident) {
        let abs = start + pos;
        let before_ok = abs == 0
            || !sanitized.as_bytes()[abs - 1].is_ascii_alphanumeric()
                && sanitized.as_bytes()[abs - 1] != b'_';
        let after_idx = abs + ident.len();
        let after_ok = after_idx >= sanitized.len()
            || !sanitized.as_bytes()[after_idx].is_ascii_alphanumeric()
                && sanitized.as_bytes()[after_idx] != b'_';
        if before_ok && after_ok {
            return true;
        }
        start = after_idx;
    }
    false
}

pub fn govern_graphql_payload(
    env: Option<&BTreeMap<String, String>>,
    raw_body: &[u8],
) -> Result<bool, Response> {
    let Ok(json_val) = serde_json::from_slice::<Value>(raw_body) else {
        return Ok(false);
    };
    let Some(query_str) = json_val.get("query").and_then(Value::as_str) else {
        return Ok(false);
    };
    let sanitized = sanitize_graphql_query_source(query_str);

    let disable_introspection = env
        .and_then(|m| m.get("SUPACLOUD_GRAPHQL_DISABLE_INTROSPECTION"))
        .cloned()
        .or_else(|| std::env::var("SUPACLOUD_GRAPHQL_DISABLE_INTROSPECTION").ok())
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));

    if disable_introspection
        && (contains_graphql_ident(&sanitized, "__schema")
            || contains_graphql_ident(&sanitized, "__type"))
    {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "errors": [{ "message": "GraphQL introspection is disabled" }]
            })),
        )
            .into_response());
    }

    let max_depth = env
        .and_then(|m| m.get("SUPACLOUD_GRAPHQL_MAX_DEPTH"))
        .and_then(|v| v.trim().parse::<usize>().ok())
        .or_else(|| {
            std::env::var("SUPACLOUD_GRAPHQL_MAX_DEPTH")
                .ok()
                .and_then(|v| v.trim().parse::<usize>().ok())
        })
        .unwrap_or(DEFAULT_GRAPHQL_MAX_DEPTH);

    let mut depth = 0usize;
    let mut observed_max = 0usize;
    let mut top_level_mutation = false;
    let mut token_buf = String::new();
    for ch in sanitized.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            token_buf.push(ch);
        } else {
            if depth == 0 && token_buf == "mutation" {
                top_level_mutation = true;
            }
            token_buf.clear();
            if ch == '{' {
                depth += 1;
                if depth > observed_max {
                    observed_max = depth;
                }
            } else if ch == '}' {
                depth = depth.saturating_sub(1);
            }
        }
    }
    if depth == 0 && token_buf == "mutation" {
        top_level_mutation = true;
    }

    if max_depth > 0 && observed_max > max_depth {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "errors": [{
                    "message": format!(
                        "GraphQL query depth {} exceeds maximum allowed depth {}",
                        observed_max, max_depth
                    )
                }]
            })),
        )
            .into_response());
    }

    Ok(top_level_mutation)
}

pub fn rewrite_postrust_link_header(raw_link: &str, link_origin: &str) -> String {
    supacloud_dataplane_core::postrust_guard::rewrite_postrust_link_header(raw_link, link_origin)
}

fn derive_rest_link_origin(headers: &HeaderMap, trust_forwarded: bool) -> Option<String> {
    let host = if trust_forwarded {
        headers
            .get("x-forwarded-host")
            .or_else(|| headers.get(axum::http::header::HOST))
    } else {
        headers.get(axum::http::header::HOST)
    }
    .and_then(|v| v.to_str().ok())
    .map(|s| s.split(',').next().unwrap_or("").trim())
    .filter(|s| !s.is_empty())?;
    let proto = if trust_forwarded {
        headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.split(',').next().unwrap_or("").trim())
            .filter(|s| matches!(*s, "http" | "https"))
    } else {
        None
    }
    .unwrap_or_else(|| {
        if host.starts_with("127.0.0.1") || host.starts_with("localhost") {
            "http"
        } else {
            "https"
        }
    });
    Some(format!("{proto}://{host}/rest/v1"))
}

fn build_target_for_base(
    base: &str,
    kind: &str,
    suffix: &str,
    direct_tenant_daemon: bool,
) -> String {
    let b = base.trim_end_matches('/');
    if b.is_empty() {
        return String::new();
    }
    if direct_tenant_daemon {
        if kind == "graphql" {
            format!("{b}/v1/graphql")
        } else if kind == "auth" {
            if suffix.is_empty() {
                b.to_owned()
            } else {
                format!("{b}/{suffix}")
            }
        } else if suffix.is_empty() {
            format!("{b}/")
        } else {
            format!("{b}/{suffix}")
        }
    } else if suffix.is_empty() {
        format!("{b}/{kind}/v1")
    } else {
        format!("{b}/{kind}/v1/{suffix}")
    }
}

pub(crate) fn read_tenant_jwt_for_role(
    tenants_dir: &std::path::Path,
    project_ref: &str,
    role: ApiPrincipalRole,
) -> Option<String> {
    read_tenant_jwt_for_role_at(tenants_dir, project_ref, role, current_epoch_ms() / 1_000)
}

fn read_tenant_jwt_for_role_at(
    tenants_dir: &std::path::Path,
    project_ref: &str,
    role: ApiPrincipalRole,
    now_secs: u64,
) -> Option<String> {
    let env = supacloud_fs_authority::tenant_env::read_tenant_env(tenants_dir, project_ref).ok()?;
    if supacloud_fs_authority::tenant_env::legacy_api_keys_enabled(&env) {
        let key_name = match role {
            ApiPrincipalRole::ServiceRole => "SUPABASE_SERVICE_ROLE_KEY",
            ApiPrincipalRole::Anon | ApiPrincipalRole::Authenticated => "SUPABASE_ANON_KEY",
        };
        if let Some(legacy_jwt) = env
            .get(key_name)
            .map(|s| s.trim())
            .filter(|s| !s.is_empty() && !is_opaque_api_key(s))
        {
            return Some(legacy_jwt.to_owned());
        }
    }
    let role_claim = match role {
        ApiPrincipalRole::ServiceRole => "service_role",
        ApiPrincipalRole::Anon | ApiPrincipalRole::Authenticated => "anon",
    };
    crate::auth_admin::sign_role_token(&env, project_ref, role_claim, now_secs)
}

fn upstream_for<'a>(state: &'a DataGatewayState, kind: &str) -> &'a str {
    match kind {
        "auth" => &state.auth_upstream_url,
        "rest" => &state.rest_upstream_url,
        "realtime" => &state.realtime_upstream_url,
        "graphql" => &state.graphql_upstream_url,
        _ => &state.rest_upstream_url,
    }
}

fn extract_header_api_key(headers: &HeaderMap) -> Option<String> {
    if let Some(k) = headers
        .get("apikey")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(k.to_owned());
    }
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Bearer"))
        .map(|(_, token)| token.trim().to_owned())
        .filter(|s| !s.is_empty())
}

type ResolvedSdkTenant = (Arc<TenantDataPlaneProjection>, Option<ApiPrincipalRole>);
type SdkTenantResolution = Result<Option<ResolvedSdkTenant>, DataGatewayError>;

fn resolve_sdk_tenant(
    state: &DataGatewayState,
    headers: &HeaderMap,
    peer_addr: Option<std::net::SocketAddr>,
    now_ms: u64,
) -> SdkTenantResolution {
    let raw_key = extract_header_api_key(headers);
    let trust_forwarded =
        supacloud_runtime_core::proxy_stream::is_trusted_reverse_proxy_peer(peer_addr);

    // 1. Canonical internal project-ref header (trusted proxy hops only)
    if trust_forwarded {
        if let Some(pref) = headers
            .get("x-supacloud-project-ref")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('_'))
        {
            let tenant = state.snapshots.resolve_active_tenant(pref)?;
            let role = verify_opaque_key_for_tenant(&tenant, raw_key.as_deref(), now_ms)?;
            return Ok(Some((tenant, role)));
        }
    }
    let host_headers: &[&str] = if trust_forwarded {
        &["host", "x-forwarded-host"]
    } else {
        &["host"]
    };
    for header_name in host_headers {
        if let Some(raw_host) = headers.get(*header_name).and_then(|v| v.to_str().ok()) {
            if let Some(tenant) = state.snapshots.resolve_active_tenant_by_host(raw_host)? {
                let role = verify_opaque_key_for_tenant(&tenant, raw_key.as_deref(), now_ms)?;
                return Ok(Some((tenant, role)));
            }
            if let Some(sub) = supacloud_contracts::project_ref_from_api_host(raw_host) {
                if let Ok(tenant) = state.snapshots.resolve_active_tenant(&sub) {
                    let role = verify_opaque_key_for_tenant(&tenant, raw_key.as_deref(), now_ms)?;
                    return Ok(Some((tenant, role)));
                }
            }
        }
    }

    // 2. Fallback: resolve tenant by registered opaque / legacy API key
    if let Some(ref key) = raw_key {
        if let Some((tenant, role)) = state
            .snapshots
            .resolve_active_tenant_by_api_key(key, now_ms)?
        {
            return Ok(Some((tenant, Some(role))));
        }
        if is_opaque_api_key(key) {
            return Err(DataGatewayError::Unauthorized(
                "invalid or unknown opaque API key".to_owned(),
            ));
        }
    }

    Ok(None)
}

fn verify_opaque_key_for_tenant(
    tenant: &TenantDataPlaneProjection,
    raw_key: Option<&str>,
    now_ms: u64,
) -> Result<Option<ApiPrincipalRole>, DataGatewayError> {
    let Some(key) = raw_key.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if is_opaque_api_key(key) {
        return registered_api_key(tenant, key, now_ms);
    }
    // Registered legacy key or user JWT (Postrust verifies user JWTs directly)
    registered_api_key(tenant, key, now_ms)
}

fn is_admin_subpath(suffix: &str) -> bool {
    suffix
        .split('/')
        .next()
        .is_some_and(|seg| seg.eq_ignore_ascii_case("admin"))
}

fn normalize_admin_suffix(suffix: &str) -> String {
    match suffix.split_once('/') {
        Some((_admin_seg, rest)) => format!("admin/{rest}"),
        None => "admin".to_owned(),
    }
}

fn parse_admin_user_delete_uuid(suffix: &str) -> Option<uuid::Uuid> {
    let trimmed = suffix.trim_end_matches('/');
    let mut parts = trimmed.split('/');
    if !parts.next()?.eq_ignore_ascii_case("admin") {
        return None;
    }
    if !parts.next()?.eq_ignore_ascii_case("users") {
        return None;
    }
    let id_str = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    uuid::Uuid::parse_str(id_str).ok()
}

fn jwt_claims_project_api_role(token: &str) -> bool {
    supacloud_dataplane_core::auth_kernel::jwt_claims_project_api_role(token)
}

fn is_shared_auth_subordinate(
    tenants_dir: &std::path::Path,
    project_ref: &str,
    env: Option<&BTreeMap<String, String>>,
) -> bool {
    if tenants_dir
        .join(format!("{project_ref}_gotrue.shared"))
        .try_exists()
        .unwrap_or(false)
    {
        return true;
    }
    let Some(map) = env else {
        return false;
    };
    if map
        .get("SUPACLOUD_AUTH_RUNTIME_MODE")
        .is_some_and(|m| m.trim().eq_ignore_ascii_case("shared"))
    {
        return true;
    }
    map.get("SUPACLOUD_AUTH_AUTHORITY_REF")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .is_some_and(|authority_ref| authority_ref != project_ref)
}

fn validate_auth_v1_credentials(
    tenant: &TenantDataPlaneProjection,
    headers: &HeaderMap,
    now_ms: u64,
) -> Result<(), Response> {
    let unauthorized = || {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "message": "Invalid API key" })),
        )
            .into_response()
    };
    if headers.get_all("apikey").iter().count() > 1
        || headers
            .get_all(axum::http::header::AUTHORIZATION)
            .iter()
            .count()
            > 1
    {
        return Err(unauthorized());
    }
    if let Some(raw_ak) = headers.get("apikey") {
        let ak = raw_ak.to_str().map_err(|_| unauthorized())?.trim();
        if !ak.is_empty() {
            match registered_api_key(tenant, ak, now_ms) {
                Ok(Some(_)) => {}
                Ok(None) => {
                    if crate::gateway::authenticate_credential(tenant, ak, None, now_ms).is_err()
                        || !jwt_claims_project_api_role(ak)
                    {
                        return Err(unauthorized());
                    }
                }
                Err(_) => return Err(unauthorized()),
            }
        }
    }
    if let Some(raw_auth) = headers.get(axum::http::header::AUTHORIZATION) {
        let auth_str = raw_auth.to_str().map_err(|_| unauthorized())?.trim();
        if let Some((scheme, rest)) = auth_str.split_once(' ') {
            if scheme.eq_ignore_ascii_case("Bearer") {
                let tok = rest.trim();
                if !tok.is_empty() {
                    match registered_api_key(tenant, tok, now_ms) {
                        Ok(Some(_)) => {}
                        Ok(None) => {
                            if jwt_claims_project_api_role(tok)
                                && crate::gateway::authenticate_credential(
                                    tenant, tok, None, now_ms,
                                )
                                .is_err()
                            {
                                return Err(unauthorized());
                            }
                        }
                        Err(_) => return Err(unauthorized()),
                    }
                }
            }
        }
    }
    Ok(())
}

async fn persist_data_gateway_deletion_fence(
    pool: Option<&deadpool_postgres::Pool>,
    project_ref: &str,
    user_uuid: uuid::Uuid,
    status: &str,
    should_soft_delete: bool,
    op_uuid: uuid::Uuid,
) {
    let Some(pool) = pool else {
        return;
    };
    let Ok(client) = pool.get().await else {
        return;
    };
    let req_id = op_uuid.to_string();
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
                &project_ref,
                &user_uuid,
                &status,
                &should_soft_delete,
                &req_id,
                &op_uuid,
            ],
        )
        .await;
}

fn translate_opaque_headers(
    tenants_dir: &std::path::Path,
    headers: &mut HeaderMap,
    project_ref: &str,
    tenant: &TenantDataPlaneProjection,
    now_ms: u64,
    strip_untranslated_opaque: bool,
) {
    let now_secs = now_ms / 1_000;
    let mut translated_role: Option<ApiPrincipalRole> = None;

    if let Some(raw_apikey) = headers
        .get("apikey")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| is_opaque_api_key(s))
        .map(ToOwned::to_owned)
    {
        if let Ok(Some(role)) = registered_api_key(tenant, &raw_apikey, now_ms) {
            translated_role = Some(role);
            if let Some(jwt) = read_tenant_jwt_for_role_at(tenants_dir, project_ref, role, now_secs)
            {
                if let Ok(hv) = HeaderValue::from_str(&jwt) {
                    headers.insert(HeaderName::from_static("apikey"), hv);
                }
            } else if strip_untranslated_opaque {
                headers.remove("apikey");
            }
        }
    }

    let auth_bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split_once(' '))
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Bearer"))
        .map(|(_, tok)| tok.trim().to_owned());

    match auth_bearer {
        Some(tok) if is_opaque_api_key(&tok) => {
            if let Ok(Some(role)) = registered_api_key(tenant, &tok, now_ms) {
                if let Some(jwt) =
                    read_tenant_jwt_for_role_at(tenants_dir, project_ref, role, now_secs)
                {
                    if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {jwt}")) {
                        headers.insert(axum::http::header::AUTHORIZATION, hv);
                    }
                } else if strip_untranslated_opaque {
                    headers.remove(axum::http::header::AUTHORIZATION);
                }
            }
        }
        None => {
            if let Some(role) = translated_role {
                if let Some(jwt) =
                    read_tenant_jwt_for_role_at(tenants_dir, project_ref, role, now_secs)
                {
                    if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {jwt}")) {
                        headers.insert(axum::http::header::AUTHORIZATION, hv);
                    }
                }
            }
        }
        _ => {}
    }
}

async fn forward_upstream(
    state: &Arc<DataGatewayState>,
    kind: &str,
    path_suffix: &str,
    query: Option<&str>,
    req: Request<Body>,
) -> Response {
    let (parts, body) = req.into_parts();
    let method = parts.method;
    let mut headers = parts.headers;
    let peer_addr = parts
        .extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|ci| ci.0);
    let client_ip = supacloud_runtime_core::proxy_stream::resolve_trusted_forwarded_client_ip(
        &headers, peer_addr,
    );
    let forwarded_proto =
        supacloud_runtime_core::proxy_stream::resolve_trusted_forwarded_proto(&headers, peer_addr);

    let suffix = path_suffix.trim_start_matches('/');
    let admin = kind == "auth" && is_admin_subpath(suffix);
    if method == Method::OPTIONS && (admin || matches!(kind, "rest" | "graphql" | "auth")) {
        return build_cors_preflight_response(&headers);
    }

    let trust_forwarded =
        supacloud_runtime_core::proxy_stream::is_trusted_reverse_proxy_peer(peer_addr);
    let now_ms = current_epoch_ms();
    let mut effective_query = query.map(ToOwned::to_owned);
    let link_origin = if kind == "rest" {
        derive_rest_link_origin(&headers, trust_forwarded)
    } else {
        None
    };

    let mut buffered_body: Option<axum::body::Bytes> = None;
    let mut streaming_body: Option<Body> = Some(body);
    let mut db_route: Option<&'static str> = None;
    let mut lsn_fence_status: Option<&'static str> = None;
    let mut selected_db_region: Option<String> = None;
    let mut fallback_primary_path: Option<String> = None;
    let mut write_fence_tenant: Option<String> = None;
    let mut deletion_fence_ctx: Option<(String, uuid::Uuid, bool, uuid::Uuid)> = None;

    let (client, target_path) = if admin {
        let admin_upstream = match state
            .auth_admin
            .prepare(&state.snapshots, &mut headers, peer_addr)
            .await
        {
            Ok(upstream) => upstream,
            Err(status) => return status.into_response(),
        };
        let canonical_admin_suffix = normalize_admin_suffix(suffix);
        if method == Method::DELETE {
            if let Some(user_uuid) = parse_admin_user_delete_uuid(&canonical_admin_suffix) {
                if let Some(pref) = headers
                    .get("x-supacloud-project-ref")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned)
                {
                    let mut soft_del = effective_query
                        .as_deref()
                        .and_then(|q| {
                            url::form_urlencoded::parse(q.as_bytes())
                                .find(|(k, _)| k == "should_soft_delete")
                                .map(|(_, v)| v.eq_ignore_ascii_case("true"))
                        })
                        .unwrap_or(false);
                    if let Some(b) = streaming_body.take() {
                        match axum::body::to_bytes(b, 2 * 1024 * 1024).await {
                            Ok(bytes) => {
                                if !bytes.is_empty() {
                                    if let Ok(Value::Object(obj)) =
                                        serde_json::from_slice::<Value>(&bytes)
                                    {
                                        if let Some(flag) =
                                            obj.get("should_soft_delete").and_then(Value::as_bool)
                                        {
                                            soft_del = flag;
                                        }
                                    }
                                }
                                buffered_body = Some(bytes);
                            }
                            Err(_) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
                        }
                    }
                    let op_uuid = uuid::Uuid::new_v4();
                    persist_data_gateway_deletion_fence(
                        state.control_db.as_ref(),
                        &pref,
                        user_uuid,
                        "deleting",
                        soft_del,
                        op_uuid,
                    )
                    .await;
                    deletion_fence_ctx = Some((pref, user_uuid, soft_del, op_uuid));
                }
            }
        }
        let path = admin_upstream.build_admin_url(&canonical_admin_suffix);
        (&state.auth_admin.http, path)
    } else if matches!(kind, "rest" | "graphql") {
        let resolved = match resolve_sdk_tenant(state, &headers, peer_addr, now_ms) {
            Ok(r) => r,
            Err(err) => return map_gateway_err(err),
        };
        let tenants_dir = state.auth_admin.tenants_dir();
        let tenant_env = resolved
            .as_ref()
            .and_then(|(t, _)| read_tenant_env_map(tenants_dir, &t.project_ref));

        let mut graphql_is_mutation = false;
        if kind == "graphql" {
            let upgrade_hdr = headers
                .get(axum::http::header::UPGRADE)
                .and_then(|v| v.to_str().ok());
            if supacloud_dataplane_core::postrust_guard::is_websocket_upgrade_header(upgrade_hdr) {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({
                        "code": "GRAPHQL_SUBSCRIPTION_USE_REALTIME",
                        "error": "GraphQL WebSocket subscriptions are disabled; use /realtime/v1/websocket or /realtime/v1/shapes"
                    })),
                )
                    .into_response();
            }
            let disable_introspection = tenant_env
                .as_ref()
                .and_then(|m| m.get("SUPACLOUD_GRAPHQL_DISABLE_INTROSPECTION"))
                .cloned()
                .or_else(|| std::env::var("SUPACLOUD_GRAPHQL_DISABLE_INTROSPECTION").ok())
                .is_some_and(|v| {
                    matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
                });
            let max_depth = tenant_env
                .as_ref()
                .and_then(|m| m.get("SUPACLOUD_GRAPHQL_MAX_DEPTH"))
                .and_then(|v| v.trim().parse::<usize>().ok())
                .or_else(|| {
                    std::env::var("SUPACLOUD_GRAPHQL_MAX_DEPTH")
                        .ok()
                        .and_then(|v| v.trim().parse::<usize>().ok())
                })
                .unwrap_or(DEFAULT_GRAPHQL_MAX_DEPTH);
            let ct_str = headers
                .get(axum::http::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(ToOwned::to_owned);

            if matches!(method, Method::GET | Method::HEAD) {
                if let Err(msg) = supacloud_dataplane_core::postrust_guard::govern_graphql_request(
                    method.as_str(),
                    ct_str.as_deref(),
                    effective_query.as_deref(),
                    &[],
                    disable_introspection,
                    max_depth,
                ) {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "errors": [{ "message": msg }] })),
                    )
                        .into_response();
                }
            } else if let Some(b) = streaming_body.take() {
                match axum::body::to_bytes(b, MAX_GRAPHQL_BODY_BYTES).await {
                    Ok(bytes) => {
                        if let Err(msg) =
                            supacloud_dataplane_core::postrust_guard::govern_graphql_request(
                                method.as_str(),
                                ct_str.as_deref(),
                                effective_query.as_deref(),
                                &bytes,
                                disable_introspection,
                                max_depth,
                            )
                        {
                            return (
                                StatusCode::BAD_REQUEST,
                                Json(json!({ "errors": [{ "message": msg }] })),
                            )
                                .into_response();
                        }
                        match govern_graphql_payload(tenant_env.as_ref(), &bytes) {
                            Ok(is_mut) => graphql_is_mutation = is_mut,
                            Err(resp) => return resp,
                        }
                        buffered_body = Some(bytes);
                    }
                    Err(_) => {
                        return map_gateway_err(DataGatewayError::PayloadTooLarge {
                            observed: (MAX_GRAPHQL_BODY_BYTES + 1) as u64,
                            limit: MAX_GRAPHQL_BODY_BYTES as u64,
                        });
                    }
                }
            }
        }

        if let Some((tenant, resolved_role)) = resolved {
            if should_reject_anon_openapi_root(kind, suffix, resolved_role) {
                return (
                    StatusCode::FORBIDDEN,
                    Json(json!({
                        "code": "OPENAPI_SCHEMA_FORBIDDEN",
                        "message": "OpenAPI schema root requires service_role privileges"
                    })),
                )
                    .into_response();
            }
            translate_opaque_headers(
                tenants_dir,
                &mut headers,
                &tenant.project_ref,
                &tenant,
                now_ms,
                false,
            );
            headers.remove("x-project-ref");
            headers.remove("x-supabase-project");
            if let Ok(hv) = HeaderValue::from_str(&tenant.project_ref) {
                headers.insert(HeaderName::from_static("x-supacloud-project-ref"), hv);
            }
            if kind == "rest" {
                effective_query = effective_query.map(|q| normalize_postrust_columns_query(&q));
            }

            let is_write = if kind == "graphql" {
                graphql_is_mutation
            } else {
                !matches!(method, Method::GET | Method::HEAD)
            };
            if is_write {
                state
                    .snapshots
                    .record_primary_write(&tenant.project_ref, now_ms);
                write_fence_tenant = Some(tenant.project_ref.clone());
            }

            let (primary_base, direct_daemon) = if tenant.postrust_port > 0 {
                (format!("http://127.0.0.1:{}", tenant.postrust_port), true)
            } else {
                (
                    upstream_for(state, kind).trim_end_matches('/').to_owned(),
                    false,
                )
            };
            let primary_path = build_target_for_base(&primary_base, kind, suffix, direct_daemon);

            let prefer_primary = headers
                .get("x-supacloud-prefer-primary")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true"));
            let client_min_lsn = headers
                .get("x-supacloud-min-lsn")
                .and_then(|v| v.to_str().ok())
                .and_then(supacloud_runtime_core::cluster_lsn::parse_pg_lsn);
            let replicas = read_tenant_replica_bases(tenant_env.as_ref());

            if !is_write && !prefer_primary && !replicas.is_empty() {
                let causal = state.snapshots.causal_lsn();
                causal.refresh_all_replica_lsns_if_stale(now_ms, 50).await;
                let local_region = state.snapshots.local_region();
                let preferred_region =
                    resolve_preferred_read_region(&headers, local_region.as_deref());
                let candidate_regions: Vec<Option<&str>> =
                    replicas.iter().map(|r| r.region.as_deref()).collect();
                let rr_seed = REPLICA_RR_CURSOR.fetch_add(1, Ordering::Relaxed);
                use supacloud_runtime_core::cluster_lsn::RegionalCausalReadRoute;
                match causal.decide_regional_read_route(
                    &tenant.project_ref,
                    preferred_region.as_deref(),
                    &candidate_regions,
                    rr_seed,
                    client_min_lsn,
                    now_ms,
                    WRITE_STICKINESS_MS,
                ) {
                    RegionalCausalReadRoute::Replica {
                        index,
                        region,
                        causal_verified,
                        ..
                    } => {
                        if !causal_verified
                            && state.snapshots.is_within_write_stickiness(
                                &tenant.project_ref,
                                now_ms,
                                WRITE_STICKINESS_MS,
                            )
                            && !causal.has_any_replica_lsn()
                        {
                            db_route = Some("primary");
                            (&state.http, primary_path)
                        } else {
                            let replica_path = build_target_for_base(
                                &replicas[index].base_url,
                                kind,
                                suffix,
                                true,
                            );
                            db_route = Some("replica");
                            selected_db_region = region;
                            if causal_verified {
                                lsn_fence_status = Some("verified");
                            }
                            fallback_primary_path = Some(primary_path);
                            (&state.http, replica_path)
                        }
                    }
                    RegionalCausalReadRoute::PrimaryCausalFence { .. } => {
                        db_route = Some("primary");
                        lsn_fence_status = Some("fenced");
                        (&state.http, primary_path)
                    }
                }
            } else {
                db_route = Some("primary");
                (&state.http, primary_path)
            }
        } else {
            let base = upstream_for(state, kind).trim_end_matches('/');
            (
                &state.http,
                build_target_for_base(base, kind, suffix, false),
            )
        }
    } else if kind == "auth" {
        let is_native_broker = suffix
            .trim_start_matches('/')
            .split('/')
            .next()
            .is_some_and(|seg| {
                seg.eq_ignore_ascii_case("wechat")
                    || seg.eq_ignore_ascii_case("bridge")
                    || seg.eq_ignore_ascii_case("otp")
                    || seg.eq_ignore_ascii_case("verify")
            });
        let resolved = match resolve_sdk_tenant(state, &headers, peer_addr, now_ms) {
            Ok(r) => r,
            Err(err) => return map_gateway_err(err),
        };
        if let Some((tenant, _)) = resolved {
            let tenants_dir = state.auth_admin.tenants_dir();
            let env = read_tenant_env_map(tenants_dir, &tenant.project_ref);
            if !is_native_broker
                && is_shared_auth_subordinate(tenants_dir, &tenant.project_ref, env.as_ref())
            {
                return (
                    StatusCode::FORBIDDEN,
                    Json(json!({
                        "code": "SHARED_AUTH_BROKER_REQUIRED",
                        "message": "Shared GoTrue subordinate tenants must route /auth/v1 through the tenant-scoped auth broker"
                    })),
                )
                    .into_response();
            }
            let has_explicit_cred = headers.contains_key("apikey")
                || headers.contains_key(axum::http::header::AUTHORIZATION);
            if !is_native_broker || has_explicit_cred || method != Method::GET {
                if let Err(resp) = validate_auth_v1_credentials(&tenant, &headers, now_ms) {
                    return resp;
                }
            }
            if !is_native_broker {
                translate_opaque_headers(
                    tenants_dir,
                    &mut headers,
                    &tenant.project_ref,
                    &tenant,
                    now_ms,
                    true,
                );
            }
            headers.remove("x-project-ref");
            headers.remove("x-supabase-project");
            if let Ok(hv) = HeaderValue::from_str(&tenant.project_ref) {
                headers.insert(HeaderName::from_static("x-supacloud-project-ref"), hv);
            }
            if is_native_broker {
                let base = upstream_for(state, kind).trim_end_matches('/');
                (
                    &state.http,
                    build_target_for_base(base, kind, suffix, false),
                )
            } else if let Some((fk_base, fk_realm)) =
                read_tenant_ferriskey_target(env.as_ref(), &tenant.project_ref)
            {
                if let Some(reason) =
                    is_retired_gotrue_endpoint_in_ferriskey_mode(suffix, effective_query.as_deref())
                {
                    return build_ferriskey_410_upgrade_response(&fk_realm, suffix, reason);
                }
                let path = build_ferriskey_public_target(&fk_base, &fk_realm, suffix);
                (&state.http, path)
            } else if let Some(local_auth_port) = read_tenant_local_auth_port(env.as_ref()) {
                let path = build_target_for_base(
                    &format!("{}://127.0.0.1:{local_auth_port}", "http"),
                    "auth",
                    suffix,
                    true,
                );
                (&state.http, path)
            } else {
                let base = upstream_for(state, kind).trim_end_matches('/');
                (
                    &state.http,
                    build_target_for_base(base, kind, suffix, false),
                )
            }
        } else {
            let base = upstream_for(state, kind).trim_end_matches('/');
            (
                &state.http,
                build_target_for_base(base, kind, suffix, false),
            )
        }
    } else {
        let base = upstream_for(state, kind).trim_end_matches('/');
        (
            &state.http,
            build_target_for_base(base, kind, suffix, false),
        )
    };

    if target_path.is_empty() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "code": "SDK_UPSTREAM_UNAVAILABLE",
                "message": format!("{kind} upstream is not configured")
            })),
        )
            .into_response();
    }

    let with_query = |base_path: &str| -> String {
        match effective_query.as_deref().filter(|q| !q.is_empty()) {
            Some(q) => format!("{base_path}?{q}"),
            None => base_path.to_owned(),
        }
    };
    let target = with_query(&target_path);
    let fallback_target = fallback_primary_path.as_deref().map(with_query);

    let method_str = method.as_str().to_owned();
    let method_obj =
        reqwest::Method::from_bytes(method_str.as_bytes()).unwrap_or(reqwest::Method::GET);
    let can_replay_body = matches!(method, Method::GET | Method::HEAD) || buffered_body.is_some();
    let mut forwarded_headers = HeaderMap::new();
    sanitize_proxy_request_headers(&headers, &mut forwarded_headers);
    forwarded_headers.remove("x-forwarded-for");
    forwarded_headers.remove("x-real-ip");
    forwarded_headers.remove("x-forwarded-proto");
    if let Ok(ip_hv) = HeaderValue::from_str(&client_ip) {
        forwarded_headers.insert(HeaderName::from_static("x-forwarded-for"), ip_hv.clone());
        forwarded_headers.insert(HeaderName::from_static("x-real-ip"), ip_hv);
    }
    if let Some(proto) = forwarded_proto {
        forwarded_headers.insert(
            HeaderName::from_static("x-forwarded-proto"),
            HeaderValue::from_static(proto),
        );
    }

    let build_request = |url: &str, body_opt: Option<Body>| -> reqwest::RequestBuilder {
        let mut outbound = client.request(method_obj.clone(), url);
        for (k, v) in &forwarded_headers {
            outbound = outbound.header(k, v);
        }
        if !matches!(method, Method::GET | Method::HEAD) {
            if let Some(ref bytes) = buffered_body {
                outbound = outbound.body(bytes.clone());
            } else if let Some(b) = body_opt {
                outbound = outbound.body(reqwest::Body::wrap_stream(b.into_data_stream()));
            }
        }
        outbound
    };

    let mut cold_woken = false;
    let first_attempt = build_request(&target, streaming_body.take()).send().await;
    let send_res = match first_attempt {
        Ok(resp)
            if fallback_target.is_some()
                && can_replay_body
                && matches!(resp.status().as_u16(), 502..=504) =>
        {
            let primary_url = fallback_target.as_deref().unwrap_or(&target);
            db_route = Some("primary; reason=replica_fallback");
            selected_db_region = None;
            build_request(primary_url, None).send().await
        }
        Ok(resp) => Ok(resp),
        Err(_err) if fallback_target.is_some() && can_replay_body => {
            let primary_url = fallback_target.as_deref().unwrap_or(&target);
            db_route = Some("primary; reason=replica_fallback");
            selected_db_region = None;
            build_request(primary_url, None).send().await
        }
        Err(err) if can_replay_body && err.is_connect() => {
            tokio::time::sleep(Duration::from_millis(250)).await;
            cold_woken = true;
            build_request(&target, None).send().await
        }
        Err(err) => Err(err),
    };

    if let Some((ref pref, user_uuid, soft_del, op_uuid)) = deletion_fence_ctx {
        let next_status = match send_res {
            Ok(ref r)
                if r.status().is_success() || r.status() == reqwest::StatusCode::NOT_FOUND =>
            {
                "deleted"
            }
            _ => "failed",
        };
        persist_data_gateway_deletion_fence(
            state.control_db.as_ref(),
            pref,
            user_uuid,
            next_status,
            soft_del,
            op_uuid,
        )
        .await;
    }

    match send_res {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut resp_headers = HeaderMap::new();
            let mut upstream_headers = HeaderMap::new();
            append_upstream_response_headers(resp.headers(), &mut upstream_headers);
            for (k, v) in &upstream_headers {
                if k.as_str().eq_ignore_ascii_case("link") {
                    if let (Some(ref origin), Ok(raw_val)) = (&link_origin, v.to_str()) {
                        let rewritten = rewrite_postrust_link_header(raw_val, origin);
                        if let Ok(hv) = HeaderValue::from_str(&rewritten) {
                            resp_headers.append(axum::http::header::LINK, hv);
                            continue;
                        }
                    }
                }
                resp_headers.append(k.clone(), v.clone());
            }
            if !resp_headers.contains_key("x-supabase-api-version") {
                let iso = supacloud_runtime_core::security::format_iso8601_utc_ms(now_ms);
                let ymd: String = iso.chars().take(10).filter(|c| *c != '-').collect();
                if let Ok(hv) = HeaderValue::from_str(&ymd) {
                    resp_headers.insert(HeaderName::from_static("x-supabase-api-version"), hv);
                }
            }
            if cold_woken {
                resp_headers.insert(
                    HeaderName::from_static("x-supacloud-cold-wake"),
                    HeaderValue::from_static("true"),
                );
            }
            if let Some(ref written_proj) = write_fence_tenant {
                if status.is_success() {
                    let upstream_lsn = resp_headers
                        .get("x-supacloud-commit-lsn")
                        .and_then(|v| v.to_str().ok())
                        .and_then(supacloud_runtime_core::cluster_lsn::parse_pg_lsn);
                    let committed_lsn = state
                        .snapshots
                        .causal_lsn()
                        .record_tenant_write(written_proj, upstream_lsn, now_ms)
                        .await;
                    let formatted =
                        supacloud_runtime_core::cluster_lsn::format_pg_lsn(committed_lsn);
                    if let Ok(hv) = HeaderValue::from_str(&formatted) {
                        resp_headers.insert(HeaderName::from_static("x-supacloud-commit-lsn"), hv);
                    }
                }
            }
            if let Some(route_val) = db_route {
                resp_headers.insert(
                    HeaderName::from_static("x-supacloud-db-route"),
                    HeaderValue::from_static(route_val),
                );
            }
            if let Some(fence_val) = lsn_fence_status {
                resp_headers.insert(
                    HeaderName::from_static("x-supacloud-lsn-fence"),
                    HeaderValue::from_static(fence_val),
                );
            }
            if let Some(ref reg_val) = selected_db_region {
                if let Ok(hv) = HeaderValue::from_str(reg_val) {
                    resp_headers.insert(HeaderName::from_static("x-supacloud-db-region"), hv);
                }
            }
            let stream = resp
                .bytes_stream()
                .map(|chunk| chunk.map_err(std::io::Error::other));
            let mut out = Response::new(Body::from_stream(stream));
            *out.status_mut() = status;
            *out.headers_mut() = resp_headers;
            out
        }
        Err(_) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({
                "code": "SDK_UPSTREAM_UNREACHABLE",
                "message": format!("failed to reach {kind} upstream")
            })),
        )
            .into_response(),
    }
}

fn split_path(path: &str, prefix: &str) -> (String, Option<String>) {
    let rest = path
        .strip_prefix(prefix)
        .unwrap_or(path)
        .trim_start_matches('/');
    let (path_part, query) = match rest.split_once('?') {
        Some((p, q)) => (p.to_owned(), Some(q.to_owned())),
        None => (rest.to_owned(), None),
    };
    (path_part, query)
}

pub async fn proxy_auth_root(
    State(state): State<Arc<DataGatewayState>>,
    req: Request<Body>,
) -> Response {
    let raw_uri_path = req.uri().path();
    let raw_sub = raw_uri_path
        .strip_prefix("/auth/v1")
        .unwrap_or(raw_uri_path);
    if (raw_sub.len() > 1 && raw_sub.contains("//")) || raw_sub.contains('\0') {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "code": "INVALID_AUTH_PATH", "message": "Invalid auth path" })),
        )
            .into_response();
    }
    let (path, query) = split_path(raw_uri_path, "/auth/v1");
    // Route selection must not change when the upstream URL is normalized.
    if path
        .split('/')
        .next()
        .is_some_and(|segment| segment.contains('%'))
        || path.contains('\\')
        || path.contains("//")
        || path.split('/').any(|segment| {
            segment.contains('\0')
                || matches!(
                    segment.to_ascii_lowercase().as_str(),
                    "." | ".." | "%2e" | ".%2e" | "%2e." | "%2e%2e"
                )
        })
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "code": "INVALID_AUTH_PATH", "message": "Invalid auth path" })),
        )
            .into_response();
    }
    let query = query.or_else(|| req.uri().query().map(str::to_owned));
    forward_upstream(&state, "auth", &path, query.as_deref(), req).await
}

pub async fn proxy_rest_root(
    State(state): State<Arc<DataGatewayState>>,
    req: Request<Body>,
) -> Response {
    let (path, query) = split_path(req.uri().path(), "/rest/v1");
    if is_blocked_postrust_path(&path) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "code": "POSTRUST_PATH_BLOCKED",
                "message": "Requested Postrust system path is blocked on the public SDK gateway"
            })),
        )
            .into_response();
    }
    let query = query.or_else(|| req.uri().query().map(str::to_owned));
    forward_upstream(&state, "rest", &path, query.as_deref(), req).await
}

pub async fn proxy_realtime_root(
    State(state): State<Arc<DataGatewayState>>,
    req: Request<Body>,
) -> Response {
    let (path, query) = split_path(req.uri().path(), "/realtime/v1");
    let query = query.or_else(|| req.uri().query().map(str::to_owned));
    forward_upstream(&state, "realtime", &path, query.as_deref(), req).await
}

pub async fn proxy_graphql_root(
    State(state): State<Arc<DataGatewayState>>,
    req: Request<Body>,
) -> Response {
    let (path, query) = split_path(req.uri().path(), "/graphql/v1");
    let query = query.or_else(|| req.uri().query().map(str::to_owned));
    forward_upstream(&state, "graphql", &path, query.as_deref(), req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_encoded_and_system_postrust_paths() {
        assert!(is_blocked_postrust_path("rpc/pg_sleep"));
        assert!(is_blocked_postrust_path("rpc%2fpg_sleep"));
        assert!(is_blocked_postrust_path("rpc%252fpg_sleep"));
        assert!(is_blocked_postrust_path("%2e%2e/admin"));
        assert!(is_blocked_postrust_path("information_schema/tables"));
        assert!(is_blocked_postrust_path("admin/config"));
        assert!(!is_blocked_postrust_path("profiles"));
        assert!(!is_blocked_postrust_path("rpc/get_orders"));
    }

    #[test]
    fn normalizes_postrust_columns_query_param() {
        assert_eq!(
            normalize_postrust_columns_query("select=*&columns=%22id%22,%22name%22"),
            "select=*&columns=id,name"
        );
        assert_eq!(
            normalize_postrust_columns_query("select=*&columns=id,name"),
            "select=*&columns=id,name"
        );
    }

    #[test]
    fn rewrites_postrust_link_headers_and_enforces_graphql_governance() {
        let local_next = format!(
            "<{}://127.0.0.1:3101/orders?limit=10&offset=10>; rel=\"next\"",
            "http"
        );
        let local_first = format!(
            "<{}://127.0.0.1:3101/rest/v1/orders?limit=10&offset=0>; rel=\"first\"",
            "http"
        );
        let ext_origin = format!("{}://proj.api.local.invalid/rest/v1", "https");
        let rewritten =
            rewrite_postrust_link_header(&format!("{local_next}, {local_first}"), &ext_origin);
        assert_eq!(
            rewritten,
            format!("<{ext_origin}/orders?limit=10&offset=10>; rel=\"next\", <{ext_origin}/orders?limit=10&offset=0>; rel=\"first\"")
        );

        let mut env = BTreeMap::new();
        env.insert(
            "SUPACLOUD_GRAPHQL_DISABLE_INTROSPECTION".to_owned(),
            "true".to_owned(),
        );
        env.insert("SUPACLOUD_GRAPHQL_MAX_DEPTH".to_owned(), "3".to_owned());

        assert!(govern_graphql_payload(
            Some(&env),
            br#"{"query":"query { __schema { types { name } } }"}"#,
        )
        .is_err());

        let is_mut = govern_graphql_payload(
            Some(&env),
            br##"{"query":"# __type comment\nquery { orders(note: \"__schema\") { id } }"}"##,
        )
        .expect("valid shallow query allowed");
        assert!(!is_mut);

        let is_mut = govern_graphql_payload(
            Some(&env),
            br#"{"query":"mutation CreateOrder { insertIntoOrdersCollection { affectedCount } }"}"#,
        )
        .expect("shallow mutation allowed");
        assert!(is_mut);

        assert!(govern_graphql_payload(
            Some(&env),
            br#"{"query":"query { a { b { c { d } } } }"}"#,
        )
        .is_err());
    }

    #[tokio::test]
    async fn ferriskey_mode_returns_410_upgrade_to_oidc_pkce_on_retired_gotrue_endpoints() {
        for (subpath, query, expected_reason) in [
            ("signup", None, "retired_gotrue_json_endpoint"),
            ("/recover/", None, "retired_gotrue_json_endpoint"),
            ("magiclink", None, "retired_gotrue_json_endpoint"),
            ("invite", None, "retired_gotrue_json_endpoint"),
            ("reauthenticate", None, "retired_gotrue_json_endpoint"),
            ("sso", None, "retired_gotrue_json_endpoint"),
            (
                "token",
                Some("grant_type=password"),
                "retired_gotrue_ropc_password_grant",
            ),
        ] {
            let reason = is_retired_gotrue_endpoint_in_ferriskey_mode(subpath, query);
            assert_eq!(reason, Some(expected_reason), "subpath={subpath}");
            let resp = build_ferriskey_410_upgrade_response("seagoo", subpath, expected_reason);
            assert_eq!(resp.status(), StatusCode::GONE);
            let bytes = axum::body::to_bytes(resp.into_body(), 16 * 1024)
                .await
                .unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["code"], "UPGRADE_TO_OIDC_PKCE");
            assert_eq!(body["engine"], "ferriskey");
            assert_eq!(body["realm"], "seagoo");
            assert_eq!(body["sdk_client"], "SupaCloudFerrisKeyOidcClient");
            assert_eq!(
                body["oidc_discovery_url"],
                "/auth/v1/.well-known/openid-configuration"
            );
        }

        // Standard OIDC 2.1 + PKCE and RFC 8693 Token Exchange pass through untouched
        for (subpath, query) in [
            (
                "authorize",
                Some("response_type=code&code_challenge_method=S256"),
            ),
            ("token", Some("grant_type=authorization_code")),
            ("token", Some("grant_type=refresh_token")),
            (
                "token",
                Some("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange"),
            ),
            ("token", None),
            ("userinfo", None),
            ("user", None),
            (".well-known/openid-configuration", None),
            (".well-known/jwks.json", None),
            ("logout", None),
        ] {
            assert_eq!(
                is_retired_gotrue_endpoint_in_ferriskey_mode(subpath, query),
                None,
                "OIDC endpoint {subpath} ({query:?}) must pass through"
            );
        }
    }
}
