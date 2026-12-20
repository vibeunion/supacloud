//! `axum 0.8` Studio static hosting (`try_files`), Brotli/Gzip content negotiation,
//! weak `ETag` `304 Not Modified`, strict `/_app/*` & file-extension `404`,
//! `/api/*` & `/v1/*` JSON `404`, mtime-cached SPA `index.html` fallback, and ACME HTTP-01.

use crate::path_resolver::{
    resolve_confined_regular_file, resolve_web_console_dir_from_env, sanitize_relative_url_path,
};
use axum::body::Body;
use axum::extract::{Path as AxumPath, State};
use axum::http::{header, HeaderMap, HeaderValue, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use bytes::Bytes;
use parking_lot::RwLock;
use regex::Regex;
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::UNIX_EPOCH;

static HASHED_ASSET_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.[0-9a-f]{8,}\.").expect("hashed asset regex"));
static ACME_TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]+$").expect("acme token regex"));

#[derive(Debug, Clone)]
pub struct StudioHostConfig {
    pub web_console_dir: PathBuf,
    pub acme_http_webroot: PathBuf,
    pub fallback_not_built_message: String,
}

impl Default for StudioHostConfig {
    fn default() -> Self {
        let is_dev = matches!(
            std::env::var("NODE_ENV").as_deref(),
            Ok("development" | "test")
        );
        Self {
            web_console_dir: resolve_web_console_dir_from_env(),
            acme_http_webroot: PathBuf::from(
                std::env::var("ACME_HTTP_WEBROOT")
                    .unwrap_or_else(|_| "/var/lib/supacloud/acme-webroot".to_owned()),
            ),
            fallback_not_built_message: if is_dev {
                "DEV mode: run 'bun run build:all' to build SPA assets.".to_owned()
            } else {
                "App Assets Not Built.".to_owned()
            },
        }
    }
}

#[derive(Debug, Clone)]
struct CachedIndexHtml {
    mtime_ms: u128,
    size: u64,
    bytes: Bytes,
}

#[derive(Clone)]
pub struct StudioHostState {
    config: Arc<StudioHostConfig>,
    cached_index: Arc<RwLock<Option<CachedIndexHtml>>>,
}

impl StudioHostState {
    pub fn new(config: StudioHostConfig) -> Self {
        Self {
            config: Arc::new(config),
            cached_index: Arc::new(RwLock::new(None)),
        }
    }

    pub fn config(&self) -> &StudioHostConfig {
        &self.config
    }

    fn load_index_html(&self) -> Option<Bytes> {
        let index_path = resolve_confined_regular_file(&self.config.web_console_dir, "index.html")?;
        let meta = fs::metadata(&index_path).ok()?;
        let mtime_ms = file_mtime_ms(&meta);
        let size = meta.len();

        {
            let guard = self.cached_index.read();
            if let Some(ref cached) = *guard {
                if cached.mtime_ms == mtime_ms && cached.size == size {
                    return Some(cached.bytes.clone());
                }
            }
        }

        let raw = Bytes::from(fs::read(&index_path).ok()?);
        let mut write_guard = self.cached_index.write();
        *write_guard = Some(CachedIndexHtml {
            mtime_ms,
            size,
            bytes: raw.clone(),
        });
        Some(raw)
    }
}

fn file_mtime_ms(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis())
}

pub fn mime_type_for_path(url_path: &str) -> &'static str {
    let ext = url_path
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

pub fn is_immutable_asset_path(url_path: &str) -> bool {
    url_path.starts_with("/_app/") || url_path.starts_with("/assets/")
}

pub fn has_file_extension(url_path: &str) -> bool {
    url_path
        .rsplit('/')
        .next()
        .is_some_and(|seg| seg.contains('.'))
}

fn accepts_encoding(headers: &HeaderMap, target: &str) -> bool {
    let Some(raw) = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    raw.split(',').any(|item| {
        let mut parts = item.trim().split(';');
        let Some(enc) = parts.next().map(str::trim) else {
            return false;
        };
        if !enc.eq_ignore_ascii_case(target) {
            return false;
        }
        !parts.any(|param| {
            param
                .trim()
                .strip_prefix("q=")
                .and_then(|q| q.parse::<f32>().ok())
                .is_some_and(|q| q <= 0.0)
        })
    })
}

fn if_none_match_hits(headers: &HeaderMap, etag: &str) -> bool {
    let Some(raw) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    raw.split(',').any(|candidate| {
        let c = candidate.trim();
        c == "*" || c == etag
    })
}

fn cache_control_for_path(url_path: &str) -> &'static str {
    if url_path.to_ascii_lowercase().ends_with(".html") {
        "no-cache"
    } else if is_immutable_asset_path(url_path) || HASHED_ASSET_RE.is_match(url_path) {
        "public, max-age=31536000, immutable"
    } else {
        "public, max-age=3600"
    }
}

pub async fn handle_acme_challenge(
    State(state): State<StudioHostState>,
    AxumPath(token): AxumPath<String>,
) -> Response {
    if !ACME_TOKEN_RE.is_match(&token) {
        return (StatusCode::BAD_REQUEST, "invalid token").into_response();
    }
    let Some(file_path) = resolve_confined_regular_file(&state.config.acme_http_webroot, &token)
    else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    match fs::read(&file_path) {
        Ok(bytes) if !bytes.is_empty() => (
            StatusCode::OK,
            [(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            )],
            bytes,
        )
            .into_response(),
        _ => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

pub async fn serve_studio_try_files(
    State(state): State<StudioHostState>,
    req: Request<Body>,
) -> Response {
    let raw_pathname = req.uri().path();
    let effective_path = if raw_pathname == "/" {
        "/index.html"
    } else {
        raw_pathname
    };

    // Never swallow unrouted API endpoints into HTML SPA fallback.
    if effective_path == "/api"
        || effective_path.starts_with("/api/")
        || effective_path == "/v1"
        || effective_path.starts_with("/v1/")
    {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": "Route not found", "code": "404" })),
        )
            .into_response();
    }

    let Some(rel_path) = sanitize_relative_url_path(effective_path) else {
        return StatusCode::NOT_FOUND.into_response();
    };

    let headers = req.headers();
    let root: &Path = &state.config.web_console_dir;

    let selected: Option<(PathBuf, Option<&'static str>)> = if accepts_encoding(headers, "br") {
        resolve_confined_regular_file(root, &format!("{rel_path}.br"))
            .map(|p| (p, Some("br")))
            .or_else(|| {
                accepts_encoding(headers, "gzip")
                    .then(|| resolve_confined_regular_file(root, &format!("{rel_path}.gz")))
                    .flatten()
                    .map(|p| (p, Some("gzip")))
            })
            .or_else(|| resolve_confined_regular_file(root, &rel_path).map(|p| (p, None)))
    } else if accepts_encoding(headers, "gzip") {
        resolve_confined_regular_file(root, &format!("{rel_path}.gz"))
            .map(|p| (p, Some("gzip")))
            .or_else(|| resolve_confined_regular_file(root, &rel_path).map(|p| (p, None)))
    } else {
        resolve_confined_regular_file(root, &rel_path).map(|p| (p, None))
    };

    if let Some((disk_path, encoding)) = selected {
        if let Ok(meta) = fs::metadata(&disk_path) {
            let etag = format!("W/\"{}-{}\"", file_mtime_ms(&meta), meta.len());
            let cache_ctrl = cache_control_for_path(effective_path);

            if if_none_match_hits(headers, &etag) {
                let mut builder = Response::builder()
                    .status(StatusCode::NOT_MODIFIED)
                    .header(header::ETAG, &etag)
                    .header(header::CACHE_CONTROL, cache_ctrl);
                if encoding.is_some() {
                    builder = builder.header(header::VARY, "Accept-Encoding");
                }
                return builder.body(Body::empty()).unwrap();
            }

            if let Ok(bytes) = fs::read(&disk_path) {
                let mut builder = Response::builder()
                    .status(StatusCode::OK)
                    .header(header::ETAG, &etag)
                    .header(header::CONTENT_TYPE, mime_type_for_path(effective_path))
                    .header(header::CACHE_CONTROL, cache_ctrl)
                    .header("x-content-type-options", "nosniff");
                if let Some(enc) = encoding {
                    builder = builder
                        .header(header::CONTENT_ENCODING, enc)
                        .header(header::VARY, "Accept-Encoding");
                }
                return builder.body(Body::from(bytes)).unwrap();
            }
        }
    }

    // Step 2: Strict 404 on missing immutable/hashed or file-extension assets.
    let is_root_index_fallback = raw_pathname == "/" && effective_path == "/index.html";
    if (is_immutable_asset_path(effective_path) || has_file_extension(effective_path))
        && !is_root_index_fallback
    {
        return StatusCode::NOT_FOUND.into_response();
    }

    // Step 3: SPA navigation fallback -> mtime-cached index.html.
    if let Some(index_bytes) = state.load_index_html() {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-cache")
            .header("x-content-type-options", "nosniff")
            .body(Body::from(index_bytes))
            .unwrap();
    }

    // Step 4: Graceful unbuilt fallback.
    (
        StatusCode::NOT_FOUND,
        state.config.fallback_not_built_message.clone(),
    )
        .into_response()
}

pub fn build_studio_host_router(state: StudioHostState) -> Router {
    Router::new()
        .route(
            "/.well-known/acme-challenge/{token}",
            get(handle_acme_challenge),
        )
        .fallback(get(serve_studio_try_files))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    async fn spawn_test_studio_server(web_dir: PathBuf, acme_dir: PathBuf) -> String {
        let state = StudioHostState::new(StudioHostConfig {
            web_console_dir: web_dir,
            acme_http_webroot: acme_dir,
            fallback_not_built_message: "App Assets Not Built.".to_owned(),
        });
        let app = build_studio_host_router(state);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn negotiates_br_gzip_etag_304_strict_immutable_404_and_spa_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let web_dir = tmp.path().join("web");
        let acme_dir = tmp.path().join("acme");
        fs::create_dir_all(web_dir.join("_app/immutable/chunks")).unwrap();
        fs::create_dir_all(&acme_dir).unwrap();

        fs::write(
            web_dir.join("index.html"),
            "<!doctype html><title>Studio</title>",
        )
        .unwrap();
        fs::write(
            web_dir.join("_app/immutable/chunks/entry.deadbeef.js"),
            "console.log('raw');",
        )
        .unwrap();
        fs::write(
            web_dir.join("_app/immutable/chunks/entry.deadbeef.js.br"),
            b"BROTLI_BYTES",
        )
        .unwrap();
        fs::write(
            web_dir.join("_app/immutable/chunks/entry.deadbeef.js.gz"),
            b"GZIP_BYTES",
        )
        .unwrap();
        fs::write(acme_dir.join("valid_Token-01"), "challenge-proof-xyz").unwrap();

        let base = spawn_test_studio_server(web_dir.clone(), acme_dir).await;
        // Disable reqwest auto-decompression by sending custom raw client
        let client = reqwest::Client::new();

        // 1. Brotli preferred over Gzip & raw
        let br_resp = client
            .get(format!("{base}/_app/immutable/chunks/entry.deadbeef.js"))
            .header("accept-encoding", "gzip, br")
            .send()
            .await
            .unwrap();
        assert_eq!(br_resp.status(), 200);
        assert_eq!(br_resp.headers().get("content-encoding").unwrap(), "br");
        assert_eq!(
            br_resp.headers().get("cache-control").unwrap(),
            "public, max-age=31536000, immutable"
        );
        let etag = br_resp
            .headers()
            .get("etag")
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        assert!(etag.starts_with("W/\""));
        assert_eq!(br_resp.bytes().await.unwrap().as_ref(), b"BROTLI_BYTES");

        // 2. Weak ETag If-None-Match -> 304 Not Modified
        let not_mod = client
            .get(format!("{base}/_app/immutable/chunks/entry.deadbeef.js"))
            .header("accept-encoding", "gzip, br")
            .header("if-none-match", &etag)
            .send()
            .await
            .unwrap();
        assert_eq!(not_mod.status(), 304);
        assert!(not_mod.bytes().await.unwrap().is_empty());

        // 3. Gzip selected when br is excluded (q=0)
        let gz_resp = client
            .get(format!("{base}/_app/immutable/chunks/entry.deadbeef.js"))
            .header("accept-encoding", "gzip, br;q=0")
            .send()
            .await
            .unwrap();
        assert_eq!(gz_resp.status(), 200);
        assert_eq!(gz_resp.headers().get("content-encoding").unwrap(), "gzip");
        assert_eq!(gz_resp.bytes().await.unwrap().as_ref(), b"GZIP_BYTES");

        // 4. Missing immutable chunk MUST return strict 404 (never index.html!)
        let miss_chunk = client
            .get(format!("{base}/_app/immutable/chunks/stale.cafebabe.js"))
            .send()
            .await
            .unwrap();
        assert_eq!(miss_chunk.status(), 404);
        assert!(miss_chunk.text().await.unwrap().is_empty());

        // 5. Unrouted /v1/* or /api/* returns JSON 404 (never index.html!)
        let api_miss = client
            .get(format!("{base}/v1/non-existent-route"))
            .send()
            .await
            .unwrap();
        assert_eq!(api_miss.status(), 404);
        let api_json: serde_json::Value = api_miss.json().await.unwrap();
        assert_eq!(api_json["code"], "404");

        // 6. Deep SPA navigation route returns index.html with no-cache
        let spa_resp = client
            .get(format!("{base}/project/demo-ref/database/tables"))
            .send()
            .await
            .unwrap();
        assert_eq!(spa_resp.status(), 200);
        assert_eq!(spa_resp.headers().get("cache-control").unwrap(), "no-cache");
        assert!(spa_resp
            .text()
            .await
            .unwrap()
            .contains("<title>Studio</title>"));

        // 7. ACME HTTP-01 challenge valid vs invalid token
        let acme_ok = client
            .get(format!("{base}/.well-known/acme-challenge/valid_Token-01"))
            .send()
            .await
            .unwrap();
        assert_eq!(acme_ok.status(), 200);
        assert_eq!(acme_ok.text().await.unwrap(), "challenge-proof-xyz");

        let acme_bad = client
            .get(format!("{base}/.well-known/acme-challenge/bad$token"))
            .send()
            .await
            .unwrap();
        assert_eq!(acme_bad.status(), 400);
    }
}
