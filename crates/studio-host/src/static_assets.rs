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
use tokio_util::io::ReaderStream;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NegotiatedEncoding {
    Brotli,
    Gzip,
    Identity,
}

impl NegotiatedEncoding {
    fn etag_suffix(self) -> &'static str {
        match self {
            Self::Brotli => "-br",
            Self::Gzip => "-gzip",
            Self::Identity => "",
        }
    }
}

/// Parses RFC 9110 §12.5.3 `Accept-Encoding` quality values (`q=0..=1`),
/// returning candidate encodings ordered by descending `q` (tie-breaking
/// `Brotli > Gzip > Identity`), and omitting any encoding with `q == 0`.
fn negotiate_accept_encodings(headers: &HeaderMap) -> Vec<NegotiatedEncoding> {
    let mut explicit_br: Option<f32> = None;
    let mut explicit_gzip: Option<f32> = None;
    let mut explicit_identity: Option<f32> = None;
    let mut wildcard_q: Option<f32> = None;
    let mut saw_any = false;

    for hv in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(raw) = hv.to_str() else {
            continue;
        };
        for token in raw.split(',') {
            let trimmed = token.trim();
            if trimmed.is_empty() {
                continue;
            }
            saw_any = true;
            let mut parts = trimmed.split(';');
            let enc = parts.next().unwrap_or("").trim().to_ascii_lowercase();
            let mut q = 1.0_f32;
            let mut valid_q = true;
            for param in parts {
                let p = param.trim().to_ascii_lowercase();
                if let Some(q_str) = p.strip_prefix("q=") {
                    match q_str.trim().parse::<f32>() {
                        Ok(parsed) if parsed.is_finite() && (0.0..=1.0).contains(&parsed) => {
                            q = parsed;
                        }
                        _ => {
                            valid_q = false;
                        }
                    }
                }
            }
            if !valid_q {
                continue;
            }
            match enc.as_str() {
                "br" => explicit_br = Some(explicit_br.map_or(q, |prev| prev.max(q))),
                "gzip" | "x-gzip" => {
                    explicit_gzip = Some(explicit_gzip.map_or(q, |prev| prev.max(q)))
                }
                "identity" => {
                    explicit_identity = Some(explicit_identity.map_or(q, |prev| prev.max(q)))
                }
                "*" => wildcard_q = Some(wildcard_q.map_or(q, |prev| prev.max(q))),
                _ => {}
            }
        }
    }

    if !saw_any {
        return vec![NegotiatedEncoding::Identity];
    }

    let q_br = explicit_br.or(wildcard_q).unwrap_or(0.0);
    let q_gzip = explicit_gzip.or(wildcard_q).unwrap_or(0.0);
    let q_identity = explicit_identity.or(wildcard_q).unwrap_or(0.0001);

    let mut ranked: Vec<(NegotiatedEncoding, f32, u8)> = Vec::with_capacity(3);
    if q_br > 0.0 {
        ranked.push((NegotiatedEncoding::Brotli, q_br, 3));
    }
    if q_gzip > 0.0 {
        ranked.push((NegotiatedEncoding::Gzip, q_gzip, 2));
    }
    if q_identity > 0.0 {
        ranked.push((NegotiatedEncoding::Identity, q_identity, 1));
    }
    ranked.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.2.cmp(&a.2))
    });

    if ranked.is_empty() {
        vec![NegotiatedEncoding::Identity]
    } else {
        ranked.into_iter().map(|(enc, _, _)| enc).collect()
    }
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
        "txt" => "text/plain; charset=utf-8",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        "avif" => "image/avif",
        _ => mime_guess::from_path(rel_path)
            .first_raw()
            .unwrap_or("application/octet-stream"),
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

async fn resolve_confined_regular_file(
    canonical_root: &Path,
    candidate: &Path,
) -> Option<(PathBuf, std::fs::Metadata)> {
    let meta = tokio::fs::metadata(candidate).await.ok()?;
    if !meta.is_file() {
        return None;
    }
    let resolved = tokio::fs::canonicalize(candidate).await.ok()?;
    if !resolved.starts_with(canonical_root) {
        return None;
    }
    Some((resolved, meta))
}

fn compute_weak_etag(meta: &std::fs::Metadata, encoding: NegotiatedEncoding) -> String {
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let size = meta.len();
    let suffix = encoding.etag_suffix();
    format!("W/\"{mtime_ms}-{size}{suffix}\"")
}

fn extract_etag_opaque_tag(raw_tag: &str) -> Option<&str> {
    let trimmed = raw_tag.trim();
    let without_weak = trimmed.strip_prefix("W/").unwrap_or(trimmed);
    if without_weak.len() >= 2 && without_weak.starts_with('"') && without_weak.ends_with('"') {
        Some(&without_weak[1..without_weak.len() - 1])
    } else {
        None
    }
}

/// RFC 9110 §13.1.2 `If-None-Match` weak comparison across comma-separated entity-tags.
fn if_none_match_matches(headers: &HeaderMap, etag: &str) -> bool {
    let Some(target_opaque) = extract_etag_opaque_tag(etag) else {
        return false;
    };
    for hv in headers.get_all(header::IF_NONE_MATCH) {
        let Ok(raw) = hv.to_str() else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed == "*" {
            return true;
        }
        let mut in_quotes = false;
        let mut escaped = false;
        let mut start = 0usize;
        for (idx, b) in trimmed.bytes().enumerate() {
            if escaped {
                escaped = false;
                continue;
            }
            if in_quotes && b == b'\\' {
                escaped = true;
                continue;
            }
            if b == b'"' {
                in_quotes = !in_quotes;
            } else if b == b',' && !in_quotes {
                if extract_etag_opaque_tag(&trimmed[start..idx]) == Some(target_opaque) {
                    return true;
                }
                start = idx + 1;
            }
        }
        if !in_quotes && extract_etag_opaque_tag(&trimmed[start..]) == Some(target_opaque) {
            return true;
        }
    }
    false
}

async fn serve_resolved_asset(
    canonical_root: &Path,
    logical_rel_str: &str,
    method: &Method,
    headers: &HeaderMap,
) -> Option<Response> {
    let base_candidate = canonical_root.join(logical_rel_str);
    let candidates_order = negotiate_accept_encodings(headers);

    let mut chosen: Option<(PathBuf, std::fs::Metadata, NegotiatedEncoding)> = None;
    for enc in candidates_order {
        let candidate_path = match enc {
            NegotiatedEncoding::Brotli => PathBuf::from(format!("{}.br", base_candidate.display())),
            NegotiatedEncoding::Gzip => PathBuf::from(format!("{}.gz", base_candidate.display())),
            NegotiatedEncoding::Identity => base_candidate.clone(),
        };
        if let Some((resolved, meta)) =
            resolve_confined_regular_file(canonical_root, &candidate_path).await
        {
            chosen = Some((resolved, meta, enc));
            break;
        }
    }
    if chosen.is_none() {
        if let Some((resolved, meta)) =
            resolve_confined_regular_file(canonical_root, &base_candidate).await
        {
            chosen = Some((resolved, meta, NegotiatedEncoding::Identity));
        }
    }

    let (file_path, meta, encoding) = chosen?;
    let etag = compute_weak_etag(&meta, encoding);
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

    let body = if *method == Method::HEAD {
        Body::from(Bytes::new())
    } else {
        let file = tokio::fs::File::open(&file_path).await.ok()?;
        Body::from_stream(ReaderStream::new(file))
    };

    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    let h = resp.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    h.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&meta.len().to_string()).ok()?,
    );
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
    let Ok(canonical_root) = tokio::fs::canonicalize(console_dir).await else {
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

    if let Some(resp) =
        serve_resolved_asset(&canonical_root, &rel_str, req.method(), req.headers()).await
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
        serve_resolved_asset(&canonical_root, "index.html", req.method(), req.headers()).await
    {
        return resp;
    }

    (StatusCode::NOT_FOUND, "Studio index.html not found").into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiates_accept_encoding_by_rfc9110_q_weights_and_checks_weak_if_none_match() {
        let mut h = HeaderMap::new();
        h.insert(
            header::ACCEPT_ENCODING,
            HeaderValue::from_static("gzip;q=0.9, br;q=0.4"),
        );
        assert_eq!(
            negotiate_accept_encodings(&h),
            vec![
                NegotiatedEncoding::Gzip,
                NegotiatedEncoding::Brotli,
                NegotiatedEncoding::Identity,
            ]
        );

        let mut forbid_br = HeaderMap::new();
        forbid_br.insert(
            header::ACCEPT_ENCODING,
            HeaderValue::from_static("br;q=0, *;q=0.8"),
        );
        let order = negotiate_accept_encodings(&forbid_br);
        assert!(!order.contains(&NegotiatedEncoding::Brotli));
        assert_eq!(order.first(), Some(&NegotiatedEncoding::Gzip));

        let mut inm = HeaderMap::new();
        inm.insert(
            header::IF_NONE_MATCH,
            HeaderValue::from_static("W/\"old,tag\", \"1700000-512-br\""),
        );
        assert!(if_none_match_matches(&inm, "W/\"1700000-512-br\""));
        assert!(!if_none_match_matches(&inm, "W/\"1700000-512-gzip\""));

        assert_eq!(content_type_for_path("guide.pdf"), "application/pdf");
        assert_eq!(content_type_for_path("clip.mp4"), "video/mp4");
    }
}
