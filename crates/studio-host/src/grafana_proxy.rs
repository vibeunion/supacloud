use crate::server::StudioHostState;
use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderValue, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use std::sync::Arc;
use supacloud_meta_db::AuthPrincipal;
use url::Url;

/// Pure INI transformation for embedding Grafana under `/grafana` subpath behind Studio auth.
///
/// Enforces under `[server]`:
/// - `root_url = %(protocol)s://%(domain)s:%(http_port)s/grafana/`
/// - `serve_from_sub_path = true`
///
/// And under `[security]`:
/// - `cookie_samesite = strict`
pub fn render_grafana_subpath_config(source: &str) -> Result<String, String> {
    if source.contains('\0') {
        return Err("Grafana INI source contains NUL byte".to_owned());
    }

    let mut out_lines: Vec<String> = Vec::new();
    let mut current_section = String::new();
    let mut saw_server = false;
    let mut saw_root_url = false;
    let mut saw_serve_sub_path = false;
    let mut saw_security = false;
    let mut saw_cookie_samesite = false;

    for raw_line in source.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            if current_section == "server" {
                if !saw_root_url {
                    out_lines.push(
                        "root_url = %(protocol)s://%(domain)s:%(http_port)s/grafana/".to_owned(),
                    );
                    saw_root_url = true;
                }
                if !saw_serve_sub_path {
                    out_lines.push("serve_from_sub_path = true".to_owned());
                    saw_serve_sub_path = true;
                }
            } else if current_section == "security" && !saw_cookie_samesite {
                out_lines.push("cookie_samesite = strict".to_owned());
                saw_cookie_samesite = true;
            }

            current_section = trimmed[1..trimmed.len() - 1].trim().to_ascii_lowercase();
            if current_section == "server" {
                saw_server = true;
            } else if current_section == "security" {
                saw_security = true;
            }
            out_lines.push(raw_line.to_owned());
            continue;
        }

        let key = trimmed
            .trim_start_matches(';')
            .split('=')
            .next()
            .map(str::trim)
            .unwrap_or("");
        if current_section == "server" && key.eq_ignore_ascii_case("root_url") {
            if !saw_root_url {
                out_lines
                    .push("root_url = %(protocol)s://%(domain)s:%(http_port)s/grafana/".to_owned());
                saw_root_url = true;
            }
            continue;
        }
        if current_section == "server" && key.eq_ignore_ascii_case("serve_from_sub_path") {
            if !saw_serve_sub_path {
                out_lines.push("serve_from_sub_path = true".to_owned());
                saw_serve_sub_path = true;
            }
            continue;
        }
        if current_section == "security" && key.eq_ignore_ascii_case("cookie_samesite") {
            if !saw_cookie_samesite {
                out_lines.push("cookie_samesite = strict".to_owned());
                saw_cookie_samesite = true;
            }
            continue;
        }

        out_lines.push(raw_line.to_owned());
    }

    if current_section == "server" {
        if !saw_root_url {
            out_lines
                .push("root_url = %(protocol)s://%(domain)s:%(http_port)s/grafana/".to_owned());
        }
        if !saw_serve_sub_path {
            out_lines.push("serve_from_sub_path = true".to_owned());
        }
    } else if current_section == "security" && !saw_cookie_samesite {
        out_lines.push("cookie_samesite = strict".to_owned());
    }

    if !saw_server {
        if !out_lines.is_empty() {
            out_lines.push(String::new());
        }
        out_lines.push("[server]".to_owned());
        out_lines.push("root_url = %(protocol)s://%(domain)s:%(http_port)s/grafana/".to_owned());
        out_lines.push("serve_from_sub_path = true".to_owned());
    }
    if !saw_security {
        out_lines.push(String::new());
        out_lines.push("[security]".to_owned());
        out_lines.push("cookie_samesite = strict".to_owned());
    }

    out_lines.push(String::new());
    Ok(out_lines.join("\n"))
}

fn rewrite_grafana_location(raw_location: &str, upstream_base: &str) -> String {
    if raw_location.starts_with("/grafana") {
        return raw_location.to_owned();
    }
    if raw_location.starts_with('/') {
        return format!("/grafana{raw_location}");
    }
    if let (Ok(loc_url), Ok(up_url)) = (Url::parse(raw_location), Url::parse(upstream_base)) {
        if loc_url.host_str() == up_url.host_str() && loc_url.port() == up_url.port() {
            let path = loc_url.path();
            let prefix = if path.starts_with("/grafana") {
                path.to_owned()
            } else {
                format!("/grafana{path}")
            };
            return match loc_url.query() {
                Some(q) => format!("{prefix}?{q}"),
                None => prefix,
            };
        }
    }
    raw_location.to_owned()
}

pub async fn proxy_grafana_handler(
    State(state): State<Arc<StudioHostState>>,
    req: Request<Body>,
) -> Response {
    let principal = match state
        .auth
        .resolve_request(
            req.method(),
            req.uri().path(),
            req.headers(),
            req.uri().scheme_str(),
            req.uri().authority().map(|a| a.as_str()),
        )
        .await
    {
        Ok(p) => p,
        Err(f) => {
            let status = StatusCode::from_u16(f.status).unwrap_or(StatusCode::UNAUTHORIZED);
            return (
                status,
                Json(serde_json::json!({
                    "error": f.error,
                    "code": f.status.to_string(),
                })),
            )
                .into_response();
        }
    };

    if matches!(principal, AuthPrincipal::Project { .. }) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": "Admin session required for Grafana access",
                "code": "403",
            })),
        )
            .into_response();
    }

    let Some(ref upstream_base) = state.config.grafana_upstream_url else {
        return (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "error": "Grafana upstream unavailable",
                "code": "502",
            })),
        )
            .into_response();
    };

    let method = req.method().clone();
    let raw_path = req.uri().path();
    let sub_path = raw_path.strip_prefix("/grafana").unwrap_or("");
    let normalized_sub = if sub_path.is_empty() { "/" } else { sub_path };
    let target_url = match req.uri().query() {
        Some(q) => format!(
            "{}{normalized_sub}?{q}",
            upstream_base.trim_end_matches('/')
        ),
        None => format!("{}{normalized_sub}", upstream_base.trim_end_matches('/')),
    };

    let req_headers = req.headers().clone();
    let Ok(body_bytes) = axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await else {
        return (StatusCode::PAYLOAD_TOO_LARGE, "Grafana payload too large").into_response();
    };

    let mut builder = state
        .http
        .request(method, &target_url)
        .header(header::ACCEPT_ENCODING, "identity")
        .header("X-WEBAUTH-USER", principal.principal_id());

    for (name, val) in &req_headers {
        let lower = name.as_str().to_ascii_lowercase();
        if lower.starts_with("x-webauth-") {
            continue;
        }
        if !matches!(
            lower.as_str(),
            "host"
                | "accept-encoding"
                | "authorization"
                | "cookie"
                | "connection"
                | "keep-alive"
                | "transfer-encoding"
                | "upgrade"
                | "content-length"
        ) {
            builder = builder.header(name, val);
        }
    }
    if !body_bytes.is_empty() {
        builder = builder.body(body_bytes);
    }

    match builder.send().await {
        Ok(upstream) => {
            let status =
                StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let upstream_headers = upstream.headers().clone();
            let bytes = upstream.bytes().await.unwrap_or_default();

            let mut resp = Response::new(Body::from(bytes));
            *resp.status_mut() = status;
            for (k, v) in &upstream_headers {
                if matches!(
                    k.as_str(),
                    "connection"
                        | "keep-alive"
                        | "transfer-encoding"
                        | "content-encoding"
                        | "content-length"
                ) {
                    continue;
                }
                if k == header::LOCATION {
                    if let Ok(loc_str) = v.to_str() {
                        let rewritten = rewrite_grafana_location(loc_str, upstream_base);
                        if let Ok(hv) = HeaderValue::from_str(&rewritten) {
                            resp.headers_mut().insert(header::LOCATION, hv);
                            continue;
                        }
                    }
                }
                resp.headers_mut().insert(k.clone(), v.clone());
            }
            resp
        }
        Err(_) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "error": "Grafana upstream unavailable",
                "code": "502",
            })),
        )
            .into_response(),
    }
}
