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
use dashmap::DashMap;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use supacloud_contracts::{ApiPrincipalRole, TenantDataPlaneProjection};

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

const WRITE_STICKINESS_MS: u64 = 5_000;
const DEFAULT_GRAPHQL_MAX_DEPTH: usize = 15;
const MAX_GRAPHQL_BODY_BYTES: usize = 2 * 1024 * 1024;

static LAST_PRIMARY_WRITE_MS: OnceLock<DashMap<String, u64>> = OnceLock::new();
static REPLICA_RR_CURSOR: AtomicUsize = AtomicUsize::new(0);

fn primary_write_map() -> &'static DashMap<String, u64> {
    LAST_PRIMARY_WRITE_MS.get_or_init(DashMap::new)
}

pub fn record_project_primary_write(project_ref: &str, now_ms: u64) {
    primary_write_map().insert(project_ref.to_owned(), now_ms);
}

fn is_within_write_stickiness(project_ref: &str, now_ms: u64) -> bool {
    primary_write_map()
        .get(project_ref)
        .is_some_and(|ts| now_ms.saturating_sub(*ts) <= WRITE_STICKINESS_MS)
}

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

fn read_tenant_gotrue_port(env: Option<&BTreeMap<String, String>>) -> Option<u16> {
    let map = env?;
    for key in ["SUPACLOUD_INTERNAL_GOTRUE_PORT", "GOTRUE_PORT"] {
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

fn read_tenant_replica_bases(env: Option<&BTreeMap<String, String>>) -> Vec<String> {
    let Some(map) = env else {
        return Vec::new();
    };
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
            let mut out = Vec::new();
            for item in raw.split(',') {
                let t = item.trim().trim_end_matches('/');
                if t.is_empty() {
                    continue;
                }
                if t.starts_with("http://") || t.starts_with("https://") {
                    out.push(t.to_owned());
                } else if let Ok(port) = t.parse::<u16>() {
                    if port > 0 {
                        out.push(format!("http://127.0.0.1:{port}"));
                    }
                }
            }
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
    let origin = link_origin.trim_end_matches('/');
    if origin.is_empty() {
        return raw_link.to_owned();
    }
    let mut out = String::with_capacity(raw_link.len() + 32);
    let mut rest = raw_link;
    while let Some(open_idx) = rest.find('<') {
        out.push_str(&rest[..open_idx]);
        let after_open = &rest[open_idx + 1..];
        let Some(close_idx) = after_open.find('>') else {
            out.push('<');
            out.push_str(after_open);
            return out;
        };
        let url_str = &after_open[..close_idx];
        let rewritten = if let Some(after_scheme) = url_str
            .strip_prefix("http://")
            .or_else(|| url_str.strip_prefix("https://"))
        {
            let path_part = match after_scheme.find('/') {
                Some(slash) => &after_scheme[slash..],
                None => "",
            };
            if let Some(stripped) = path_part.strip_prefix("/rest/v1") {
                format!("{origin}{stripped}")
            } else {
                format!("{origin}{path_part}")
            }
        } else {
            url_str.to_owned()
        };
        out.push('<');
        out.push_str(&rewritten);
        out.push('>');
        rest = &after_open[close_idx + 1..];
    }
    out.push_str(rest);
    out
}

fn derive_rest_link_origin(headers: &HeaderMap) -> Option<String> {
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(axum::http::header::HOST))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or("").trim())
        .filter(|s| !s.is_empty())?;
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or("").trim())
        .filter(|s| matches!(*s, "http" | "https"))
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
    let env = supacloud_fs_authority::tenant_env::read_tenant_env(tenants_dir, project_ref).ok()?;
    let key_name = match role {
        ApiPrincipalRole::ServiceRole => "SUPABASE_SERVICE_ROLE_KEY",
        ApiPrincipalRole::Anon | ApiPrincipalRole::Authenticated => "SUPABASE_ANON_KEY",
    };
    env.get(key_name)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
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
    now_ms: u64,
) -> SdkTenantResolution {
    let raw_key = extract_header_api_key(headers);

    // 1. Explicit project ref header or Host subdomain
    for name in [
        "x-supacloud-project-ref",
        "x-project-ref",
        "x-supabase-project",
    ] {
        if let Some(pref) = headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('_'))
        {
            let tenant = state.snapshots.resolve_active_tenant(pref)?;
            let role = verify_opaque_key_for_tenant(&tenant, raw_key.as_deref(), now_ms)?;
            return Ok(Some((tenant, role)));
        }
    }
    if let Some(host) = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
    {
        let first_host = host.split(',').next().unwrap_or(host).trim();
        let hostname = first_host
            .strip_prefix('[')
            .and_then(|s| s.split_once(']').map(|(ip, _)| ip))
            .unwrap_or_else(|| first_host.split(':').next().unwrap_or(first_host))
            .trim();
        if hostname.parse::<std::net::IpAddr>().is_err() {
            if let Some((sub, _)) = hostname.split_once('.') {
                if supacloud_contracts::is_operational_project_ref(sub) {
                    if let Ok(tenant) = state.snapshots.resolve_active_tenant(sub) {
                        let role =
                            verify_opaque_key_for_tenant(&tenant, raw_key.as_deref(), now_ms)?;
                        return Ok(Some((tenant, role)));
                    }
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
        if key.starts_with("sb_") {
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
    if key.starts_with("sb_") {
        return registered_api_key(tenant, key, now_ms);
    }
    // Registered legacy key or user JWT (Postrust verifies user JWTs directly)
    registered_api_key(tenant, key, now_ms)
}

fn translate_opaque_headers(
    tenants_dir: &std::path::Path,
    headers: &mut HeaderMap,
    project_ref: &str,
    tenant: &TenantDataPlaneProjection,
    now_ms: u64,
) {
    let mut translated_role: Option<ApiPrincipalRole> = None;

    if let Some(raw_apikey) = headers
        .get("apikey")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| s.starts_with("sb_"))
        .map(ToOwned::to_owned)
    {
        if let Ok(Some(role)) = registered_api_key(tenant, &raw_apikey, now_ms) {
            translated_role = Some(role);
            if let Some(jwt) = read_tenant_jwt_for_role(tenants_dir, project_ref, role) {
                if let Ok(hv) = HeaderValue::from_str(&jwt) {
                    headers.insert(HeaderName::from_static("apikey"), hv);
                }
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
        Some(tok) if tok.starts_with("sb_") => {
            if let Ok(Some(role)) = registered_api_key(tenant, &tok, now_ms) {
                if let Some(jwt) = read_tenant_jwt_for_role(tenants_dir, project_ref, role) {
                    if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {jwt}")) {
                        headers.insert(axum::http::header::AUTHORIZATION, hv);
                    }
                }
            }
        }
        None => {
            if let Some(role) = translated_role {
                if let Some(jwt) = read_tenant_jwt_for_role(tenants_dir, project_ref, role) {
                    if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {jwt}")) {
                        headers.insert(axum::http::header::AUTHORIZATION, hv);
                    }
                }
            }
        }
        _ => {}
    }
}

/// Normalizes PostgREST/Postrust `columns` query parameter by removing surrounding
/// double-quotes from column identifiers (parity with Pingap `unquote_postrust_columns`
/// and legacy Bun `sdk-proxy.ts`).
pub fn normalize_postrust_columns_query(raw_query: &str) -> String {
    if !raw_query.contains("columns=") {
        return raw_query.to_owned();
    }
    let mut changed = false;
    let mut out_parts = Vec::new();
    for pair in raw_query.split('&') {
        if let Some(val) = pair.strip_prefix("columns=") {
            let decoded = percent_decode_once(val);
            let unquoted = decoded
                .split(',')
                .map(|c| c.trim().trim_matches('"'))
                .collect::<Vec<_>>()
                .join(",");
            if unquoted != decoded {
                changed = true;
                out_parts.push(format!("columns={unquoted}"));
                continue;
            }
        }
        out_parts.push(pair.to_owned());
    }
    if changed {
        out_parts.join("&")
    } else {
        raw_query.to_owned()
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
    let suffix = path_suffix.trim_start_matches('/');
    let admin = kind == "auth" && (suffix == "admin" || suffix.starts_with("admin/"));
    if method == Method::OPTIONS && (admin || matches!(kind, "rest" | "graphql" | "auth")) {
        return build_cors_preflight_response(&headers);
    }

    let now_ms = current_epoch_ms();
    let mut effective_query = query.map(ToOwned::to_owned);
    let link_origin = if kind == "rest" {
        derive_rest_link_origin(&headers)
    } else {
        None
    };

    let mut buffered_body: Option<axum::body::Bytes> = None;
    let mut streaming_body: Option<Body> = Some(body);
    let mut db_route: Option<&'static str> = None;
    let mut fallback_primary_path: Option<String> = None;

    let (client, target_path) = if admin {
        let port = match state
            .auth_admin
            .prepare(&state.snapshots, &mut headers)
            .await
        {
            Ok(port) => port,
            Err(status) => return status.into_response(),
        };
        let path = build_target_for_base(&format!("http://127.0.0.1:{port}"), "auth", suffix, true);
        (&state.auth_admin.http, path)
    } else if matches!(kind, "rest" | "graphql") {
        let resolved = match resolve_sdk_tenant(state, &headers, now_ms) {
            Ok(r) => r,
            Err(err) => return map_gateway_err(err),
        };
        let tenants_dir = state.auth_admin.tenants_dir();
        let tenant_env = resolved
            .as_ref()
            .and_then(|(t, _)| read_tenant_env_map(tenants_dir, &t.project_ref));

        let mut graphql_is_mutation = false;
        if kind == "graphql" && !matches!(method, Method::GET | Method::HEAD) {
            if let Some(b) = streaming_body.take() {
                match axum::body::to_bytes(b, MAX_GRAPHQL_BODY_BYTES).await {
                    Ok(bytes) => {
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
            if kind == "rest"
                && suffix.is_empty()
                && resolved_role != Some(ApiPrincipalRole::ServiceRole)
            {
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
            );
            if let Ok(hv) = HeaderValue::from_str(&tenant.project_ref) {
                headers.insert(HeaderName::from_static("x-project-ref"), hv.clone());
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
                record_project_primary_write(&tenant.project_ref, now_ms);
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
            let replicas = read_tenant_replica_bases(tenant_env.as_ref());
            let can_use_replica = !is_write
                && !prefer_primary
                && !replicas.is_empty()
                && !is_within_write_stickiness(&tenant.project_ref, now_ms);

            if can_use_replica {
                let idx = REPLICA_RR_CURSOR.fetch_add(1, Ordering::Relaxed) % replicas.len();
                let replica_path = build_target_for_base(&replicas[idx], kind, suffix, true);
                db_route = Some("replica");
                fallback_primary_path = Some(primary_path);
                (&state.http, replica_path)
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
        let resolved = match resolve_sdk_tenant(state, &headers, now_ms) {
            Ok(r) => r,
            Err(err) => return map_gateway_err(err),
        };
        if let Some((tenant, _)) = resolved {
            let tenants_dir = state.auth_admin.tenants_dir();
            translate_opaque_headers(
                tenants_dir,
                &mut headers,
                &tenant.project_ref,
                &tenant,
                now_ms,
            );
            if let Ok(hv) = HeaderValue::from_str(&tenant.project_ref) {
                headers.insert(HeaderName::from_static("x-project-ref"), hv.clone());
                headers.insert(HeaderName::from_static("x-supacloud-project-ref"), hv);
            }
            let env = read_tenant_env_map(tenants_dir, &tenant.project_ref);
            if let Some(gotrue_port) = read_tenant_gotrue_port(env.as_ref()) {
                let path = build_target_for_base(
                    &format!("http://127.0.0.1:{gotrue_port}"),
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

    let build_request = |url: &str, body_opt: Option<Body>| -> reqwest::RequestBuilder {
        let mut outbound = client.request(method_obj.clone(), url);
        for (k, v) in &headers {
            let lower = k.as_str().to_ascii_lowercase();
            if !HOP_HEADERS.contains(&lower.as_str()) {
                outbound = outbound.header(k, v);
            }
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
            build_request(primary_url, None).send().await
        }
        Ok(resp) => Ok(resp),
        Err(_err) if fallback_target.is_some() && can_replay_body => {
            let primary_url = fallback_target.as_deref().unwrap_or(&target);
            db_route = Some("primary; reason=replica_fallback");
            build_request(primary_url, None).send().await
        }
        Err(err) if can_replay_body && err.is_connect() => {
            tokio::time::sleep(Duration::from_millis(250)).await;
            cold_woken = true;
            build_request(&target, None).send().await
        }
        Err(err) => Err(err),
    };

    match send_res {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut resp_headers = HeaderMap::new();
            for (k, v) in resp.headers() {
                let lower = k.as_str().to_ascii_lowercase();
                if HOP_HEADERS.contains(&lower.as_str()) {
                    continue;
                }
                if lower == "link" {
                    if let (Some(ref origin), Ok(raw_val)) = (&link_origin, v.to_str()) {
                        let rewritten = rewrite_postrust_link_header(raw_val, origin);
                        if let Ok(hv) = HeaderValue::from_str(&rewritten) {
                            resp_headers.append(axum::http::header::LINK, hv);
                            continue;
                        }
                    }
                }
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    resp_headers.append(hn, hv);
                }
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
            if let Some(route_val) = db_route {
                resp_headers.insert(
                    HeaderName::from_static("x-supacloud-db-route"),
                    HeaderValue::from_static(route_val),
                );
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

fn percent_decode_once(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub async fn proxy_auth_root(
    State(state): State<Arc<DataGatewayState>>,
    req: Request<Body>,
) -> Response {
    let (path, query) = split_path(req.uri().path(), "/auth/v1");
    // Route selection must not change when the upstream URL is normalized.
    if path
        .split('/')
        .next()
        .is_some_and(|segment| segment.contains('%'))
        || path.contains('\\')
        || path.split('/').any(|segment| {
            matches!(
                segment.to_ascii_lowercase().as_str(),
                "." | ".." | "%2e" | ".%2e" | "%2e." | "%2e%2e"
            )
        })
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let query = query.or_else(|| req.uri().query().map(str::to_owned));
    forward_upstream(&state, "auth", &path, query.as_deref(), req).await
}

pub fn is_blocked_postrust_path(rest_suffix: &str) -> bool {
    let pass1 = percent_decode_once(rest_suffix);
    let pass2 = percent_decode_once(&pass1);
    for candidate in [rest_suffix, pass1.as_str(), pass2.as_str()] {
        let lower = candidate
            .replace('\\', "/")
            .trim_start_matches('/')
            .to_ascii_lowercase();
        if lower.contains("..")
            || lower.starts_with("rpc/pg_")
            || lower.starts_with("rpc/_supacloud_")
            || lower.starts_with("pg_catalog")
            || lower.starts_with("information_schema")
            || matches!(
                lower.trim_end_matches('/'),
                "admin" | "metrics" | "health" | "ready" | "live" | "internal" | "_"
            )
            || lower.starts_with("admin/")
            || lower.starts_with("internal/")
            || lower.starts_with("_/")
        {
            return true;
        }
    }
    false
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
}
