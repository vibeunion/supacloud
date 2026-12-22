//! Wave 15: unified Supabase SDK compatibility proxy hosted inside `supacloud-data-gateway`.
//!
//! Absorbs `packages/management-api/src/routes/sdk-proxy.ts`:
//! streams `/auth/v1/*` (GoTrue), `/rest/v1/*` (Postrust), `/realtime/v1/*` and
//! `/graphql/v1/*` to their shared data-plane upstreams while preserving API keys,
//! bearer credentials, query strings, and correlation headers.

use crate::server::DataGatewayState;
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::StreamExt;
use serde_json::json;
use std::sync::Arc;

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

fn upstream_for<'a>(state: &'a DataGatewayState, kind: &str) -> &'a str {
    match kind {
        "auth" => &state.auth_upstream_url,
        "rest" => &state.rest_upstream_url,
        "realtime" => &state.realtime_upstream_url,
        "graphql" => &state.graphql_upstream_url,
        _ => &state.rest_upstream_url,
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
    if admin && method == Method::OPTIONS {
        return crate::server::build_cors_preflight_response(&headers);
    }
    let (client, upstream) = if admin {
        let port = match state
            .auth_admin
            .prepare(&state.snapshots, &mut headers)
            .await
        {
            Ok(port) => port,
            Err(status) => return status.into_response(),
        };
        (&state.auth_admin.http, format!("http://127.0.0.1:{port}"))
    } else {
        let base = upstream_for(state, kind).trim_end_matches('/');
        (
            &state.http,
            if base.is_empty() {
                String::new()
            } else {
                format!("{base}/{kind}/v1")
            },
        )
    };
    if upstream.is_empty() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "code": "SDK_UPSTREAM_UNAVAILABLE",
                "message": format!("{kind} upstream is not configured")
            })),
        )
            .into_response();
    }

    let path = if suffix.is_empty() {
        upstream
    } else {
        format!("{upstream}/{suffix}")
    };
    let target = match query.filter(|q| !q.is_empty()) {
        Some(q) => format!("{path}?{q}"),
        None => path,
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

    let body_bytes = match axum::body::to_bytes(body, 64 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "code": "REQUEST_BODY_TOO_LARGE" })),
            )
                .into_response()
        }
    };
    if !matches!(method, Method::GET | Method::HEAD) && !body_bytes.is_empty() {
        outbound = outbound.body(body_bytes);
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
    let lower = rest_suffix.trim_start_matches("/").to_ascii_lowercase();
    lower.contains("..")
        || lower.starts_with("rpc/pg_")
        || lower.starts_with("rpc/_supacloud_")
        || lower.starts_with("pg_catalog")
        || lower.starts_with("information_schema")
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

#[allow(dead_code)]
async fn _collect_body(body: Body) -> Bytes {
    axum::body::to_bytes(body, 1024 * 1024)
        .await
        .unwrap_or_default()
}
