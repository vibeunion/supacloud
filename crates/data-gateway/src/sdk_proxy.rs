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
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;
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

fn tenants_config_dir() -> PathBuf {
    std::env::var_os("TENANT_CONFIG_DIR")
        .or_else(|| std::env::var_os("SUPACLOUD_TENANTS_DIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/etc/supabase/tenants"))
}

pub(crate) fn read_tenant_jwt_for_role(
    project_ref: &str,
    role: ApiPrincipalRole,
) -> Option<String> {
    let env =
        supacloud_fs_authority::tenant_env::read_tenant_env(&tenants_config_dir(), project_ref)
            .ok()?;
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

fn resolve_sdk_tenant(
    state: &DataGatewayState,
    headers: &HeaderMap,
    now_ms: u64,
) -> Result<Option<(Arc<TenantDataPlaneProjection>, Option<ApiPrincipalRole>)>, DataGatewayError> {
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
        if let Some((sub, _)) = host.split_once('.') {
            if supacloud_contracts::is_operational_project_ref(sub) {
                if let Ok(tenant) = state.snapshots.resolve_active_tenant(sub) {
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
    match registered_api_key(tenant, key, now_ms) {
        Ok(role) => Ok(role),
        Err(err) => Err(err),
    }
}

fn translate_opaque_headers(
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
            if let Some(jwt) = read_tenant_jwt_for_role(project_ref, role) {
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
                if let Some(jwt) = read_tenant_jwt_for_role(project_ref, role) {
                    if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {jwt}")) {
                        headers.insert(axum::http::header::AUTHORIZATION, hv);
                    }
                }
            }
        }
        None => {
            if let Some(role) = translated_role {
                if let Some(jwt) = read_tenant_jwt_for_role(project_ref, role) {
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
    if method == Method::OPTIONS && (admin || matches!(kind, "rest" | "graphql")) {
        return build_cors_preflight_response(&headers);
    }

    let now_ms = current_epoch_ms();
    let mut effective_query = query.map(ToOwned::to_owned);

    let (client, target_path) = if admin {
        let port = match state
            .auth_admin
            .prepare(&state.snapshots, &mut headers)
            .await
        {
            Ok(port) => port,
            Err(status) => return status.into_response(),
        };
        let path = if suffix.is_empty() {
            format!("http://127.0.0.1:{port}")
        } else {
            format!("http://127.0.0.1:{port}/{suffix}")
        };
        (&state.auth_admin.http, path)
    } else if matches!(kind, "rest" | "graphql") {
        let resolved = match resolve_sdk_tenant(state, &headers, now_ms) {
            Ok(r) => r,
            Err(err) => return map_gateway_err(err),
        };
        if let Some((tenant, resolved_role)) = resolved {
            if kind == "rest" && suffix.is_empty() {
                if resolved_role != Some(ApiPrincipalRole::ServiceRole) {
                    return (
                        StatusCode::FORBIDDEN,
                        Json(json!({
                            "code": "OPENAPI_SCHEMA_FORBIDDEN",
                            "message": "OpenAPI schema root requires service_role privileges"
                        })),
                    )
                        .into_response();
                }
            }
            translate_opaque_headers(&mut headers, &tenant.project_ref, &tenant, now_ms);
            if let Ok(hv) = HeaderValue::from_str(&tenant.project_ref) {
                headers.insert(HeaderName::from_static("x-project-ref"), hv.clone());
                headers.insert(HeaderName::from_static("x-supacloud-project-ref"), hv);
            }
            if kind == "rest" {
                effective_query = effective_query.map(|q| normalize_postrust_columns_query(&q));
            }
            if tenant.postrust_port > 0 {
                let path = if kind == "graphql" {
                    format!("http://127.0.0.1:{}/v1/graphql", tenant.postrust_port)
                } else if suffix.is_empty() {
                    format!("http://127.0.0.1:{}/", tenant.postrust_port)
                } else {
                    format!("http://127.0.0.1:{}/{suffix}", tenant.postrust_port)
                };
                (&state.http, path)
            } else {
                let base = upstream_for(state, kind).trim_end_matches('/');
                let path = if base.is_empty() {
                    String::new()
                } else if suffix.is_empty() {
                    format!("{base}/{kind}/v1")
                } else {
                    format!("{base}/{kind}/v1/{suffix}")
                };
                (&state.http, path)
            }
        } else {
            let base = upstream_for(state, kind).trim_end_matches('/');
            let path = if base.is_empty() {
                String::new()
            } else if suffix.is_empty() {
                format!("{base}/{kind}/v1")
            } else {
                format!("{base}/{kind}/v1/{suffix}")
            };
            (&state.http, path)
        }
    } else {
        let base = upstream_for(state, kind).trim_end_matches('/');
        let path = if base.is_empty() {
            String::new()
        } else if suffix.is_empty() {
            format!("{base}/{kind}/v1")
        } else {
            format!("{base}/{kind}/v1/{suffix}")
        };
        (&state.http, path)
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

    let target = match effective_query.as_deref().filter(|q| !q.is_empty()) {
        Some(q) => format!("{target_path}?{q}"),
        None => target_path,
    };

    let method_str = method.as_str().to_owned();
    let method_obj =
        reqwest::Method::from_bytes(method_str.as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut outbound = client.request(method_obj, &target);
    for (k, v) in &headers {
        let lower = k.as_str().to_ascii_lowercase();
        if !HOP_HEADERS.contains(&lower.as_str()) {
            outbound = outbound.header(k, v);
        }
    }

    if !matches!(method, Method::GET | Method::HEAD) {
        outbound = outbound.body(reqwest::Body::wrap_stream(body.into_data_stream()));
    }

    match outbound.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut resp_headers = HeaderMap::new();
            for (k, v) in resp.headers() {
                let lower = k.as_str().to_ascii_lowercase();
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
}
