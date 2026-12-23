use crate::server::StudioHostState;
use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use bytes::Bytes;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NegotiatedEncoding {
    Brotli,
    Gzip,
    Identity,
}

fn parse_accept_encoding(headers: &HeaderMap) -> (bool, bool) {
    let Some(raw) = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
    else {
        return (false, false);
    };
    let mut accepts_br = false;
    let mut accepts_gzip = false;
    for token in raw.split(',') {
        let mut parts = token.trim().split(';');
        let enc = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let mut q_zero = false;
        for param in parts {
            let p = param.trim().to_ascii_lowercase();
            if let Some(q_val) = p.strip_prefix("q=") {
                if q_val.trim().parse::<f32>().ok() == Some(0.0) {
                    q_zero = true;
                }
            }
        }
        if q_zero {
            continue;
        }
        match enc.as_str() {
            "br" => accepts_br = true,
            "gzip" | "x-gzip" => accepts_gzip = true,
            _ => {}
        }
    }
    (accepts_br, accepts_gzip)
}

fn has_fingerprinted_hash_segment(rel_path: &str) -> bool {
    let file_name = Path::new(rel_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(rel_path);
    let parts: Vec<&str> = file_name.split('.').collect();
    if parts.len() < 3 {
        return false;
    }
    parts[1..parts.len() - 1]
        .iter()
        .any(|seg| seg.len() >= 8 && seg.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub fn cache_control_for_asset(rel_path: &str) -> &'static str {
    let normalized = rel_path.trim_start_matches('/');
    if normalized.ends_with(".html") {
        "no-cache"
    } else if normalized.starts_with("_app/")
        || normalized.starts_with("assets/")
        || has_fingerprinted_hash_segment(normalized)
    {
        "public, max-age=31536000, immutable"
    } else {
        "public, max-age=3600"
    }
}

pub fn content_type_for_path(rel_path: &str) -> &'static str {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn sanitize_relative_path(url_path: &str) -> Option<PathBuf> {
    if url_path.contains('\0') || url_path.contains('\\') {
        return None;
    }
    let trimmed = url_path.trim_start_matches('/');
    let mut clean = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(clean)
}

fn resolve_confined_regular_file(canonical_root: &Path, candidate: &Path) -> Option<PathBuf> {
    let meta = std::fs::metadata(candidate).ok()?;
    if !meta.is_file() {
        return None;
    }
    let resolved = candidate.canonicalize().ok()?;
    if !resolved.starts_with(canonical_root) {
        return None;
    }
    Some(resolved)
}

fn compute_weak_etag(meta: &std::fs::Metadata) -> String {
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let size = meta.len();
    format!("W/\"{mtime_ms}-{size}\"")
}

fn if_none_match_matches(headers: &HeaderMap, etag: &str) -> bool {
    let Some(raw) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed == "*" {
        return true;
    }
    trimmed.split(',').any(|part| part.trim() == etag)
}

fn serve_resolved_asset(
    canonical_root: &Path,
    logical_rel_str: &str,
    method: &Method,
    headers: &HeaderMap,
) -> Option<Response> {
    let base_candidate = canonical_root.join(logical_rel_str);
    let (accepts_br, accepts_gzip) = parse_accept_encoding(headers);

    let mut chosen: Option<(PathBuf, NegotiatedEncoding)> = None;
    if accepts_br {
        let br_candidate = PathBuf::from(format!("{}.br", base_candidate.display()));
        if let Some(resolved) = resolve_confined_regular_file(canonical_root, &br_candidate) {
            chosen = Some((resolved, NegotiatedEncoding::Brotli));
        }
    }
    if chosen.is_none() && accepts_gzip {
        let gz_candidate = PathBuf::from(format!("{}.gz", base_candidate.display()));
        if let Some(resolved) = resolve_confined_regular_file(canonical_root, &gz_candidate) {
            chosen = Some((resolved, NegotiatedEncoding::Gzip));
        }
    }
    if chosen.is_none() {
        if let Some(resolved) = resolve_confined_regular_file(canonical_root, &base_candidate) {
            chosen = Some((resolved, NegotiatedEncoding::Identity));
        }
    }

    let (file_path, encoding) = chosen?;
    let meta = std::fs::metadata(&file_path).ok()?;
    let etag = compute_weak_etag(&meta);
    let cache_ctrl = cache_control_for_asset(logical_rel_str);
    let content_type = content_type_for_path(logical_rel_str);

    if if_none_match_matches(headers, &etag) {
        let mut resp = StatusCode::NOT_MODIFIED.into_response();
        let h = resp.headers_mut();
        h.insert(header::ETAG, HeaderValue::from_str(&etag).ok()?);
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_ctrl));
        h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
        return Some(resp);
    }

    let body_bytes = if *method == Method::HEAD {
        Bytes::new()
    } else {
        Bytes::from(std::fs::read(&file_path).ok()?)
    };

    let mut resp = Response::new(Body::from(body_bytes));
    *resp.status_mut() = StatusCode::OK;
    let h = resp.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_ctrl));
    h.insert(header::ETAG, HeaderValue::from_str(&etag).ok()?);
    h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    match encoding {
        NegotiatedEncoding::Brotli => {
            h.insert(header::CONTENT_ENCODING, HeaderValue::from_static("br"));
        }
        NegotiatedEncoding::Gzip => {
            h.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        }
        NegotiatedEncoding::Identity => {}
    }
    Some(resp)
}

fn is_api_or_backend_prefix(pathname: &str) -> bool {
    pathname == "/v1"
        || pathname.starts_with("/v1/")
        || pathname == "/api"
        || pathname.starts_with("/api/")
        || pathname.starts_with("/platform/")
        || pathname == "/auth"
        || pathname.starts_with("/auth/")
        || pathname == "/mcp"
        || pathname.starts_with("/mcp/")
        || pathname == "/rest/v1"
        || pathname.starts_with("/rest/v1/")
        || pathname == "/graphql/v1"
        || pathname.starts_with("/graphql/v1/")
        || pathname == "/storage/v1"
        || pathname.starts_with("/storage/v1/")
        || pathname == "/functions/v1"
        || pathname.starts_with("/functions/v1/")
        || pathname == "/realtime/v1"
        || pathname.starts_with("/realtime/v1/")
}

/// Pure-Rust `:8080` Studio static asset & SPA `try_files` handler with zero legacy upstream fallback.
pub async fn fallback_static_or_bff_handler(
    State(state): State<Arc<StudioHostState>>,
    req: Request<Body>,
) -> Response {
    let pathname = req.uri().path().to_owned();

    if is_api_or_backend_prefix(&pathname) {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({
                "message": "Route not found",
                "code": "404"
            })),
        )
            .into_response();
    }

    if !matches!(*req.method(), Method::GET | Method::HEAD) {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({
                "message": "Route not found",
                "code": "404"
            })),
        )
            .into_response();
    }

    let Some(ref console_dir) = state.config.web_console_dir else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({
                "message": "Studio static bundle is not installed",
                "code": "404"
            })),
        )
            .into_response();
    };
    let Ok(canonical_root) = console_dir.canonicalize() else {
        return StatusCode::NOT_FOUND.into_response();
    };

    let Some(clean_rel) = sanitize_relative_path(&pathname) else {
        return (StatusCode::BAD_REQUEST, "Invalid static asset path").into_response();
    };

    let rel_str = if clean_rel.as_os_str().is_empty() {
        "index.html".to_owned()
    } else {
        clean_rel.to_string_lossy().into_owned()
    };

    if let Some(resp) = serve_resolved_asset(&canonical_root, &rel_str, req.method(), req.headers())
    {
        return resp;
    }

    // Never fall back to SPA index.html for immutable bundles or explicit file extensions!
    let last_segment = Path::new(&rel_str)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if pathname.starts_with("/_app/")
        || pathname.starts_with("/assets/")
        || last_segment.contains('.')
    {
        return (StatusCode::NOT_FOUND, "Static asset not found").into_response();
    }

    // Extensionless SPA route -> serve index.html with Cache-Control: no-cache
    if let Some(resp) =
        serve_resolved_asset(&canonical_root, "index.html", req.method(), req.headers())
    {
        return resp;
    }

    (StatusCode::NOT_FOUND, "Studio index.html not found").into_response()
}
