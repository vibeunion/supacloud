//! Zero-copy `cap-std` confined static frontend release serving in `supacloud-data-gateway`.
//!
//! Resolves `{frontend_root}/{project_ref}/{deployment_id}/active-release.json` via
//! `supacloud_fs_authority::FrontendAuthorityStore`, opens immutable
//! `releases/{release_id}/build` through a `cap_std::fs::Dir` capability handle
//! (`RESOLVE_BENEATH` + `O_NOFOLLOW`), negotiates precompressed `.br`/`.zst`/`.gz` sidecars,
//! emits strong deterministic `ETag`s with `304 Not Modified`, and supports SPA fallback.

use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use cap_std::fs::{Dir, OpenOptions};
use moka::sync::Cache;
use serde_json::json;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
use supacloud_fs_authority::{open_confined_root, validate_safe_segment, FrontendAuthorityStore};
use tokio_util::io::ReaderStream;

#[cfg(unix)]
use cap_std::fs::OpenOptionsExt;

pub struct FrontendReleaseServer {
    frontend_root: PathBuf,
    store: FrontendAuthorityStore,
    active_cache: Cache<(String, String), String>,
}

impl FrontendReleaseServer {
    pub fn new(frontend_root: impl Into<PathBuf>) -> Self {
        let root = frontend_root.into();
        let store = FrontendAuthorityStore::new(&root);
        let active_cache = Cache::builder()
            .max_capacity(4_096)
            .time_to_live(Duration::from_millis(500))
            .build();
        Self {
            frontend_root: root,
            store,
            active_cache,
        }
    }

    pub fn from_env(state_dir: &Path) -> Self {
        let root = std::env::var("SUPACLOUD_FRONTEND_DEPLOYMENTS_ROOT")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| state_dir.join("frontend-deployments"));
        Self::new(root)
    }

    pub fn invalidate_pointer(&self, project_ref: &str, deployment_id: &str) {
        self.active_cache
            .invalidate(&(project_ref.to_owned(), deployment_id.to_owned()));
    }

    fn resolve_active_release_id(
        &self,
        project_ref: &str,
        deployment_id: &str,
    ) -> Result<Option<String>, String> {
        let cache_key = (project_ref.to_owned(), deployment_id.to_owned());
        if let Some(hit) = self.active_cache.get(&cache_key) {
            return Ok(Some(hit));
        }
        let authority = self
            .store
            .read_active(project_ref, deployment_id)
            .map_err(|e| e.to_string())?;
        let Some(active) = authority else {
            return Ok(None);
        };
        validate_safe_segment(&active.release_id, "release_id").map_err(|e| e.to_string())?;
        self.active_cache
            .insert(cache_key, active.release_id.clone());
        Ok(Some(active.release_id))
    }

    pub fn serve_asset(
        &self,
        method: &Method,
        headers: &HeaderMap,
        project_ref: &str,
        deployment_id: &str,
        raw_asset_path: &str,
    ) -> Response {
        if !matches!(*method, Method::GET | Method::HEAD) {
            return StatusCode::METHOD_NOT_ALLOWED.into_response();
        }
        let release_id = match self.resolve_active_release_id(project_ref, deployment_id) {
            Ok(Some(id)) => id,
            Ok(None) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({
                        "error_code": "FRONTEND_RELEASE_NOT_FOUND",
                        "message": "No active frontend release found for deployment",
                    })),
                )
                    .into_response();
            }
            Err(err) => {
                return (
                    StatusCode::FORBIDDEN,
                    Json(json!({
                        "error_code": "FRONTEND_AUTHORITY_INVALID",
                        "message": err,
                    })),
                )
                    .into_response();
            }
        };

        let Ok(root_dir) = open_confined_root(&self.frontend_root) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        let build_rel = Path::new(project_ref)
            .join(deployment_id)
            .join("releases")
            .join(&release_id)
            .join("build");
        let Ok(build_dir) = root_dir.open_dir(&build_rel) else {
            return StatusCode::NOT_FOUND.into_response();
        };

        let cleaned = match sanitize_frontend_rel_path(raw_asset_path) {
            Ok(p) => p,
            Err(_) => {
                return (
                    StatusCode::FORBIDDEN,
                    Json(json!({ "error_code": "FRONTEND_PATH_FORBIDDEN" })),
                )
                    .into_response();
            }
        };

        let target_logical = if cleaned.is_empty() {
            "index.html".to_owned()
        } else {
            cleaned
        };

        let resolved =
            open_with_precompression(&build_dir, &target_logical, headers).or_else(|| {
                // SPA fallback: extensionless routes fall back to `index.html`
                let leaf = target_logical.rsplit('/').next().unwrap_or(&target_logical);
                if !leaf.contains('.') && target_logical != "index.html" {
                    open_with_precompression(&build_dir, "index.html", headers)
                } else {
                    None
                }
            });

        let Some(opened) = resolved else {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error_code": "FRONTEND_ASSET_NOT_FOUND" })),
            )
                .into_response();
        };

        let mime = guess_frontend_mime(&opened.logical_path);
        let is_html = opened.logical_path.ends_with(".html");
        let cache_control = if is_html {
            "public, max-age=0, must-revalidate"
        } else {
            "public, max-age=31536000, immutable"
        };
        let enc_tag = opened.content_encoding.unwrap_or("identity");
        let etag = format!(
            "\"{}:{}:{}:{}\"",
            release_id, opened.logical_path, enc_tag, opened.byte_len
        );

        if let Some(inm) = headers
            .get(axum::http::header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
        {
            if inm
                .split(',')
                .any(|cand| cand.trim().strip_prefix("W/").unwrap_or(cand.trim()) == etag)
            {
                let mut not_mod = StatusCode::NOT_MODIFIED.into_response();
                apply_frontend_headers(
                    not_mod.headers_mut(),
                    mime,
                    cache_control,
                    &etag,
                    &release_id,
                    opened.content_encoding,
                    None,
                );
                return not_mod;
            }
        }

        let body = if *method == Method::HEAD {
            Body::empty()
        } else {
            let async_file = tokio::fs::File::from_std(opened.file);
            Body::from_stream(ReaderStream::with_capacity(async_file, 64 * 1024))
        };

        let mut resp = Response::builder()
            .status(StatusCode::OK)
            .body(body)
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
        apply_frontend_headers(
            resp.headers_mut(),
            mime,
            cache_control,
            &etag,
            &release_id,
            opened.content_encoding,
            Some(opened.byte_len),
        );
        resp
    }
}

struct OpenedFrontendAsset {
    file: std::fs::File,
    logical_path: String,
    byte_len: u64,
    content_encoding: Option<&'static str>,
}

fn sanitize_frontend_rel_path(raw: &str) -> Result<String, ()> {
    let trimmed = raw.trim().trim_start_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.contains('\\') || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(());
    }
    let mut parts = Vec::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) if !seg.is_empty() => {
                let s = seg.to_str().ok_or(())?;
                if s == "." || s == ".." {
                    return Err(());
                }
                parts.push(s);
            }
            Component::CurDir => {}
            _ => return Err(()),
        }
    }
    Ok(parts.join("/"))
}

fn accepted_precompressions(headers: &HeaderMap) -> Vec<(&'static str, &'static str)> {
    let Some(raw) = headers
        .get(axum::http::header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
    else {
        return Vec::new();
    };
    let lower = raw.to_ascii_lowercase();
    let mut out = Vec::with_capacity(3);
    for (token, ext, enc) in [
        ("br", ".br", "br"),
        ("zstd", ".zst", "zstd"),
        ("gzip", ".gz", "gzip"),
    ] {
        if lower.split(',').any(|item| {
            let mut segs = item.trim().split(';');
            let name = segs.next().unwrap_or("").trim();
            let q_zero = segs.any(|p| p.trim().replace(' ', "") == "q=0");
            name == token && !q_zero
        }) {
            out.push((ext, enc));
        }
    }
    out
}

fn open_confined_build_file(build_dir: &Dir, rel_path: &str) -> Option<(std::fs::File, u64)> {
    let path = Path::new(rel_path);
    let mut cur: Option<Dir> = None;
    if let Some(parent) = path.parent() {
        for comp in parent.components() {
            let Component::Normal(seg) = comp else {
                return None;
            };
            let dir_ref = cur.as_ref().unwrap_or(build_dir);
            let meta = dir_ref.symlink_metadata(Path::new(seg)).ok()?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return None;
            }
            cur = Some(dir_ref.open_dir(Path::new(seg)).ok()?);
        }
    }
    let leaf = path.file_name()?;
    let dir_ref = cur.as_ref().unwrap_or(build_dir);
    let leaf_meta = dir_ref.symlink_metadata(Path::new(leaf)).ok()?;
    if leaf_meta.file_type().is_symlink() {
        return None;
    }
    if leaf_meta.is_dir() {
        return None;
    }
    if !leaf_meta.is_file() {
        return None;
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        opts.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    let std_file = dir_ref.open_with(Path::new(leaf), &opts).ok()?.into_std();
    let len = std_file.metadata().ok()?.len();
    Some((std_file, len))
}

fn open_with_precompression(
    build_dir: &Dir,
    logical_path: &str,
    headers: &HeaderMap,
) -> Option<OpenedFrontendAsset> {
    let candidate_paths = if logical_path.ends_with('/') {
        vec![format!("{}index.html", logical_path)]
    } else {
        vec![
            logical_path.to_owned(),
            format!("{logical_path}/index.html"),
        ]
    };

    let encodings = accepted_precompressions(headers);
    for candidate in candidate_paths {
        for &(ext, enc) in &encodings {
            let precomp = format!("{candidate}{ext}");
            if let Some((file, byte_len)) = open_confined_build_file(build_dir, &precomp) {
                return Some(OpenedFrontendAsset {
                    file,
                    logical_path: candidate,
                    byte_len,
                    content_encoding: Some(enc),
                });
            }
        }
        if let Some((file, byte_len)) = open_confined_build_file(build_dir, &candidate) {
            return Some(OpenedFrontendAsset {
                file,
                logical_path: candidate,
                byte_len,
                content_encoding: None,
            });
        }
    }
    None
}

fn apply_frontend_headers(
    h: &mut HeaderMap,
    mime: &'static str,
    cache_control: &str,
    etag: &str,
    release_id: &str,
    content_encoding: Option<&'static str>,
    content_len: Option<u64>,
) {
    h.insert(
        axum::http::header::CONTENT_TYPE,
        HeaderValue::from_static(mime),
    );
    h.insert(
        axum::http::header::VARY,
        HeaderValue::from_static("Accept-Encoding"),
    );
    h.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    if let Ok(v) = HeaderValue::from_str(cache_control) {
        h.insert(axum::http::header::CACHE_CONTROL, v);
    }
    if let Ok(v) = HeaderValue::from_str(etag) {
        h.insert(axum::http::header::ETAG, v);
    }
    if let Ok(v) = HeaderValue::from_str(release_id) {
        h.insert("x-supacloud-release-id", v);
    }
    if let Some(enc) = content_encoding {
        h.insert(
            axum::http::header::CONTENT_ENCODING,
            HeaderValue::from_static(enc),
        );
    }
    if let Some(len) = content_len {
        if let Ok(v) = HeaderValue::from_str(&len.to_string()) {
            h.insert(axum::http::header::CONTENT_LENGTH, v);
        }
    }
}

fn guess_frontend_mime(path: &str) -> &'static str {
    let ext = path
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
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
        "xml" => "application/xml; charset=utf-8",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        _ => "application/octet-stream",
    }
}
