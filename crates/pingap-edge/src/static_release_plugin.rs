//! Confined `cap-std` static frontend release serving plugin (`category = "supacloud_static_release"`).
//!
//! Covers:
//! - Synthetic `/.well-known/supacloud-frontend-release` release pointer response (`no-store`)
//! - `cap-std` confined directory traversal (`O_NOFOLLOW` on every child component inside `root`)
//! - `.avif` and `.webp` `Accept` image negotiation (`Vary: Accept, Accept-Encoding`)
//! - `.br`, `.zst`, and `.gz` precompressed sidecar negotiation
//! - Deterministic strong `ETag` + `If-None-Match` -> `304 Not Modified`
//! - Versioned asset `404` (`/_app/*`, `/assets/*`) without SPA fallback shadowing
//! - `try_files` (`{path}`, `{path}.html`, `{path}/index.html`), single-file `rewrite_to`
//!   (for hosted auth `/authorize.html`), per-path `cache_rules`, and SPA `/index.html` fallback

use async_trait::async_trait;
use bytes::Bytes;
use cap_std::fs::{Dir, OpenOptions};
use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use pingap_config::PluginConf;
use pingap_core::{Ctx, HttpResponse, Plugin, PluginStep, RequestPluginResult};
use pingap_plugin::{get_hash_key, get_str_conf, get_str_slice_conf};
use pingora::proxy::Session;
use serde_json::json;
use std::borrow::Cow;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use supacloud_fs_authority::{FrontendAuthorityStore, open_confined_root, validate_safe_segment};

#[cfg(unix)]
use cap_std::fs::OpenOptionsExt;

const FRONTEND_RELEASE_POINTER_PATH: &str = "/.well-known/supacloud-frontend-release";
const FRONTEND_RELEASE_POINTER_SCHEMA: &str = "supacloud.frontend-release-pointer.v1";
const MAX_STATIC_ASSET_BYTES: u64 = 128 * 1024 * 1024;

fn get_bool_conf(value: &PluginConf, key: &str) -> bool {
    match value.get(key) {
        Some(toml::Value::Boolean(item)) => *item,
        _ => false,
    }
}

#[derive(Debug, Clone)]
struct CacheRule {
    pattern: String,
    cache_control: String,
}

pub struct SupacloudStaticReleasePlugin {
    hash_value: String,
    root: Option<PathBuf>,
    authority_root: Option<PathBuf>,
    project_ref: Option<String>,
    deployment_id: Option<String>,
    release_id: Option<String>,
    strip_prefix: Option<String>,
    rewrite_to: Option<String>,
    cache_mode: String,
    asset_cache_control: String,
    default_cache_control: String,
    spa_fallback: bool,
    extra_headers: Vec<(HeaderName, HeaderValue)>,
    cache_rules: Vec<CacheRule>,
}

impl SupacloudStaticReleasePlugin {
    pub fn new(params: &PluginConf) -> Result<Self, pingap_plugin::Error> {
        let hash_value = get_hash_key(params);
        let root_str = get_str_conf(params, "root");
        let auth_root_str = get_str_conf(params, "authority_root");
        if root_str.trim().is_empty() && auth_root_str.trim().is_empty() {
            return Err(pingap_plugin::Error::Invalid {
                category: "supacloud_static_release".to_owned(),
                message: "either 'root' or 'authority_root' is required".to_owned(),
            });
        }

        let mut extra_headers = Vec::new();
        for item in get_str_slice_conf(params, "response_headers") {
            if let Some((k, v)) = item.split_once(':')
                && let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_str(k.trim()),
                    HeaderValue::from_str(v.trim()),
                )
            {
                extra_headers.push((hn, hv));
            }
        }

        let mut cache_rules = Vec::new();
        for item in get_str_slice_conf(params, "cache_rules") {
            if let Some((pat, cc)) = item.split_once('|') {
                let pat = pat.trim();
                let cc = cc.trim();
                if !pat.is_empty() && !cc.is_empty() {
                    cache_rules.push(CacheRule {
                        pattern: pat.to_owned(),
                        cache_control: cc.to_owned(),
                    });
                }
            }
        }

        let asset_cc = get_str_conf(params, "asset_cache_control");
        let default_cc = get_str_conf(params, "default_cache_control");
        let cache_mode = get_str_conf(params, "cache_mode");

        Ok(Self {
            hash_value,
            root: (!root_str.trim().is_empty()).then(|| PathBuf::from(root_str.trim())),
            authority_root: (!auth_root_str.trim().is_empty())
                .then(|| PathBuf::from(auth_root_str.trim())),
            project_ref: non_empty(get_str_conf(params, "project_ref")),
            deployment_id: non_empty(get_str_conf(params, "deployment_id")),
            release_id: non_empty(get_str_conf(params, "release_id")),
            strip_prefix: non_empty(get_str_conf(params, "strip_prefix")),
            rewrite_to: non_empty(get_str_conf(params, "rewrite_to")),
            cache_mode: if cache_mode.is_empty() {
                "public_versioned".to_owned()
            } else {
                cache_mode
            },
            asset_cache_control: if asset_cc.is_empty() {
                "public, max-age=31536000, immutable".to_owned()
            } else {
                asset_cc
            },
            default_cache_control: if default_cc.is_empty() {
                "public, max-age=3600".to_owned()
            } else {
                default_cc
            },
            spa_fallback: if params.contains_key("spa_fallback") {
                get_bool_conf(params, "spa_fallback")
            } else {
                true
            },
            extra_headers,
            cache_rules,
        })
    }

    fn resolve_build_dir_and_release(&self) -> Result<(Dir, Option<String>), HttpResponse> {
        if let (Some(auth_root), Some(proj), Some(dep)) =
            (&self.authority_root, &self.project_ref, &self.deployment_id)
        {
            let store = FrontendAuthorityStore::new(auth_root);
            let active = store.read_active(proj, dep).map_err(|_| {
                HttpResponse::builder(StatusCode::FORBIDDEN)
                    .body(Bytes::from_static(
                        b"{\"error_code\":\"FRONTEND_AUTHORITY_INVALID\"}",
                    ))
                    .header((
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/json"),
                    ))
                    .no_store()
                    .finish()
            })?;
            if let Some(record) = active
                && validate_safe_segment(&record.release_id, "release_id").is_ok()
                && let Ok(root_dir) = open_confined_root(auth_root)
            {
                let rel = Path::new(proj)
                    .join(dep)
                    .join("releases")
                    .join(&record.release_id)
                    .join("build");
                if let Ok(dir) = root_dir.open_dir(&rel) {
                    return Ok((dir, Some(record.release_id)));
                }
            }
        }

        let Some(ref root) = self.root else {
            return Err(HttpResponse::not_found("Not found"));
        };
        // Canonicalize the top-level configured deployment root once (e.g. legacy `current` symlink
        // or `/var` -> `/private/var` on macOS), then confine all inner traversal via `cap_std::fs::Dir`
        // + `O_NOFOLLOW` so symlinks inside the build tree are strictly rejected.
        let resolved_root = std::fs::canonicalize(root).map_err(|_| {
            HttpResponse::builder(StatusCode::NOT_FOUND)
                .body(Bytes::from_static(b"Not found"))
                .no_store()
                .finish()
        })?;
        let dir = open_confined_root(&resolved_root).map_err(|_| {
            HttpResponse::builder(StatusCode::FORBIDDEN)
                .body(Bytes::from_static(b"Forbidden"))
                .no_store()
                .finish()
        })?;
        Ok((dir, self.release_id.clone()))
    }

    fn is_strict_asset_path(&self, req_path: &str) -> bool {
        if req_path.starts_with("/_app/") || req_path.starts_with("/assets/") {
            return true;
        }
        if self.cache_mode == "public" {
            if req_path.starts_with("/static/")
                || req_path.starts_with("/images/")
                || req_path.starts_with("/fonts/")
                || req_path == "/favicon.ico"
                || req_path == "/robots.txt"
            {
                return true;
            }
            let lower = req_path.to_ascii_lowercase();
            return [
                ".css", ".js", ".mjs", ".woff", ".woff2", ".png", ".jpg", ".jpeg", ".gif", ".svg",
                ".webp", ".avif",
            ]
            .iter()
            .any(|ext| lower.ends_with(ext));
        }
        false
    }

    fn matching_cache_rule(&self, req_path: &str) -> Option<&str> {
        for rule in &self.cache_rules {
            if path_glob_matches(&rule.pattern, req_path) {
                return Some(rule.cache_control.as_str());
            }
        }
        None
    }

    fn build_base_headers(&self, mut vary_accept: bool) -> Vec<(HeaderName, HeaderValue)> {
        let mut out = Vec::with_capacity(6 + self.extra_headers.len());
        out.push((
            HeaderName::from_static("x-content-type-options"),
            HeaderValue::from_static("nosniff"),
        ));
        out.push((
            HeaderName::from_static("referrer-policy"),
            HeaderValue::from_static("strict-origin-when-cross-origin"),
        ));
        for (k, v) in &self.extra_headers {
            if *k == header::VARY
                && v.to_str()
                    .ok()
                    .is_some_and(|s| s.to_ascii_lowercase().contains("accept"))
            {
                vary_accept = false;
            }
            out.push((k.clone(), v.clone()));
        }
        let vary_val = if vary_accept {
            HeaderValue::from_static("Accept, Accept-Encoding")
        } else {
            HeaderValue::from_static("Accept-Encoding")
        };
        out.push((header::VARY, vary_val));
        out
    }
}

struct OpenedAsset {
    bytes: Bytes,
    logical_path: String,
    content_encoding: Option<&'static str>,
    negotiated_image: bool,
}

fn non_empty(val: String) -> Option<String> {
    let t = val.trim();
    (!t.is_empty()).then(|| t.to_owned())
}

fn path_glob_matches(pattern: &str, path: &str) -> bool {
    if pattern == "/*" || pattern == "*" {
        return true;
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return path.starts_with(prefix);
    }
    if let Some(suffix) = pattern.strip_prefix('*') {
        return path.ends_with(suffix);
    }
    pattern == path
}

fn sanitize_rel_path(raw: &str) -> Result<String, ()> {
    let decoded = percent_decode_path(raw)?;
    let trimmed = decoded.trim().trim_start_matches('/');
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
                if s == "." || s == ".." || s == ".git" || s == ".env" || s == "deployment.json" {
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

fn percent_decode_path(input: &str) -> Result<String, ()> {
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit()
            {
                return Err(());
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    let decoded = percent_encoding::percent_decode_str(input)
        .decode_utf8()
        .map_err(|_| ())?;
    if decoded.contains('\0') {
        return Err(());
    }
    Ok(decoded.into_owned())
}

fn read_confined_file(build_dir: &Dir, rel_path: &str, head_only: bool) -> Option<(Bytes, u64)> {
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
    if leaf_meta.file_type().is_symlink() || leaf_meta.is_dir() || !leaf_meta.is_file() {
        return None;
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        opts.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    let mut std_file = dir_ref.open_with(Path::new(leaf), &opts).ok()?.into_std();
    let len = std_file.metadata().ok()?.len();
    if len > MAX_STATIC_ASSET_BYTES {
        return None;
    }
    if head_only {
        return Some((Bytes::new(), len));
    }
    let mut buf = Vec::with_capacity(len as usize);
    std_file.read_to_end(&mut buf).ok()?;
    Some((Bytes::from(buf), len))
}

fn accepted_encodings(headers: &HeaderMap) -> Vec<(&'static str, &'static str)> {
    let Some(raw) = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
    else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(3);
    for (token, ext, enc) in [
        ("br", ".br", "br"),
        ("zstd", ".zst", "zstd"),
        ("gzip", ".gz", "gzip"),
    ] {
        if pingap_plugin::accepts_encoding(raw, token) {
            out.push((ext, enc));
        }
    }
    out
}

fn accepted_image_variants(headers: &HeaderMap) -> Vec<&'static str> {
    let Some(raw) = headers.get(header::ACCEPT).and_then(|v| v.to_str().ok()) else {
        return Vec::new();
    };
    let lower = raw.to_ascii_lowercase();
    let mut out = Vec::new();
    if lower.contains("image/avif") {
        out.push(".avif");
    }
    if lower.contains("image/webp") {
        out.push(".webp");
    }
    out
}

fn open_exact_or_precompressed(
    build_dir: &Dir,
    rel_path: &str,
    encodings: &[(&'static str, &'static str)],
    head_only: bool,
) -> Option<(OpenedAsset, u64)> {
    for &(ext, enc) in encodings {
        let sidecar = format!("{rel_path}{ext}");
        if let Some((bytes, len)) = read_confined_file(build_dir, &sidecar, head_only) {
            return Some((
                OpenedAsset {
                    bytes,
                    logical_path: rel_path.to_owned(),
                    content_encoding: Some(enc),
                    negotiated_image: false,
                },
                len,
            ));
        }
    }
    read_confined_file(build_dir, rel_path, head_only).map(|(bytes, len)| {
        (
            OpenedAsset {
                bytes,
                logical_path: rel_path.to_owned(),
                content_encoding: None,
                negotiated_image: false,
            },
            len,
        )
    })
}

fn guess_mime(path: &str) -> &'static str {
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

#[async_trait]
impl Plugin for SupacloudStaticReleasePlugin {
    fn config_key(&self) -> Cow<'_, str> {
        Cow::Borrowed(&self.hash_value)
    }

    async fn handle_request(
        &self,
        step: PluginStep,
        session: &mut Session,
        _ctx: &mut Ctx,
    ) -> pingora::Result<RequestPluginResult> {
        if step != PluginStep::Request {
            return Ok(RequestPluginResult::Skipped);
        }

        let method = session.req_header().method.clone();
        if !matches!(method, Method::GET | Method::HEAD) {
            return Ok(RequestPluginResult::Respond(
                HttpResponse::builder(StatusCode::METHOD_NOT_ALLOWED)
                    .no_store()
                    .finish(),
            ));
        }
        let head_only = method == Method::HEAD;
        let raw_path = session.req_header().uri.path().to_owned();

        if raw_path.starts_with("/.well-known/acme-challenge/")
            && let Some(acme_resp) =
                crate::cluster_sync::try_respond_acme_http01_challenge(&raw_path, head_only).await
        {
            return Ok(RequestPluginResult::Respond(acme_resp));
        }

        let (build_dir, active_release_id) = match self.resolve_build_dir_and_release() {
            Ok(pair) => pair,
            Err(resp) => return Ok(RequestPluginResult::Respond(resp)),
        };

        // 1. Release pointer synthetic JSON endpoint (`/.well-known/supacloud-frontend-release`)
        if raw_path == FRONTEND_RELEASE_POINTER_PATH
            && let Some(ref rel_id) = active_release_id
        {
            let payload = serde_json::to_vec(&json!({
                "schema": FRONTEND_RELEASE_POINTER_SCHEMA,
                "release_id": rel_id,
            }))
            .unwrap_or_else(|_| b"{}".to_vec());
            let mut headers = self.build_base_headers(false);
            headers.push((
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json; charset=utf-8"),
            ));
            let resp = HttpResponse::builder(StatusCode::OK)
                .body(if head_only {
                    Bytes::new()
                } else {
                    Bytes::from(payload)
                })
                .headers(headers)
                .no_store()
                .finish();
            return Ok(RequestPluginResult::Respond(resp));
        }

        let stripped_path = if let Some(ref pfx) = self.strip_prefix {
            raw_path
                .strip_prefix(pfx.as_str())
                .map(|tail| {
                    if tail.is_empty() {
                        "/".to_owned()
                    } else if tail.starts_with('/') {
                        tail.to_owned()
                    } else {
                        format!("/{tail}")
                    }
                })
                .unwrap_or_else(|| raw_path.clone())
        } else {
            raw_path.clone()
        };
        let target_raw = self.rewrite_to.as_deref().unwrap_or(&stripped_path);
        let Ok(clean_rel) = sanitize_rel_path(target_raw) else {
            return Ok(RequestPluginResult::Respond(
                HttpResponse::builder(StatusCode::NOT_FOUND)
                    .body(Bytes::from_static(b"Not Found"))
                    .no_store()
                    .finish(),
            ));
        };

        let req_headers = &session.req_header().headers;
        let encodings = accepted_encodings(req_headers);
        let image_variants = accepted_image_variants(req_headers);
        let is_strict_asset =
            self.rewrite_to.is_none() && self.is_strict_asset_path(&stripped_path);

        // 2. `.avif` / `.webp` image variant negotiation
        let mut resolved: Option<(OpenedAsset, u64, bool)> = None;
        if !clean_rel.is_empty() && !clean_rel.ends_with(".avif") && !clean_rel.ends_with(".webp") {
            for variant_ext in &image_variants {
                let candidate = format!("{clean_rel}{variant_ext}");
                if let Some((mut asset, len)) =
                    open_exact_or_precompressed(&build_dir, &candidate, &encodings, head_only)
                {
                    asset.negotiated_image = true;
                    resolved = Some((asset, len, false));
                    break;
                }
            }
        }

        // 3. Exact asset / `try_files` (`{path}`, `{path}.html`, `{path}/index.html`) / SPA fallback
        if resolved.is_none() {
            if is_strict_asset {
                if !clean_rel.is_empty()
                    && let Some((asset, len)) =
                        open_exact_or_precompressed(&build_dir, &clean_rel, &encodings, head_only)
                {
                    resolved = Some((asset, len, false));
                }
                if resolved.is_none() {
                    let mut headers = self.build_base_headers(false);
                    headers.push((header::CACHE_CONTROL, HeaderValue::from_static("no-cache")));
                    return Ok(RequestPluginResult::Respond(
                        HttpResponse::builder(StatusCode::NOT_FOUND)
                            .body(Bytes::new())
                            .headers(headers)
                            .finish(),
                    ));
                }
            } else {
                let try_candidates = if clean_rel.is_empty() {
                    vec!["index.html".to_owned()]
                } else {
                    vec![
                        clean_rel.clone(),
                        format!("{clean_rel}.html"),
                        format!("{clean_rel}/index.html"),
                    ]
                };
                for cand in try_candidates {
                    if let Some((asset, len)) =
                        open_exact_or_precompressed(&build_dir, &cand, &encodings, head_only)
                    {
                        resolved = Some((asset, len, false));
                        break;
                    }
                }
                if resolved.is_none()
                    && self.spa_fallback
                    && self.rewrite_to.is_none()
                    && let Some((asset, len)) =
                        open_exact_or_precompressed(&build_dir, "index.html", &encodings, head_only)
                {
                    resolved = Some((asset, len, true));
                }
            }
        }

        let Some((opened, byte_len, used_spa_fallback)) = resolved else {
            let mut headers = self.build_base_headers(false);
            headers.push((header::CACHE_CONTROL, HeaderValue::from_static("no-cache")));
            return Ok(RequestPluginResult::Respond(
                HttpResponse::builder(StatusCode::NOT_FOUND)
                    .body(Bytes::from_static(b"Not Found"))
                    .headers(headers)
                    .finish(),
            ));
        };

        let is_html = opened.logical_path.ends_with(".html") || raw_path == "/";
        let cache_control = if let Some(rule_cc) = self.matching_cache_rule(&raw_path) {
            rule_cc
        } else if used_spa_fallback || is_html {
            "no-cache"
        } else if is_strict_asset || opened.negotiated_image {
            self.asset_cache_control.as_str()
        } else {
            self.default_cache_control.as_str()
        };

        let rel_tag = active_release_id.as_deref().unwrap_or("static");
        let enc_tag = opened.content_encoding.unwrap_or("identity");
        let etag = format!(
            "\"{}:{}:{}:{}\"",
            rel_tag, opened.logical_path, enc_tag, byte_len
        );

        let mut headers = self.build_base_headers(opened.negotiated_image);
        headers.push((
            header::CONTENT_TYPE,
            HeaderValue::from_static(guess_mime(&opened.logical_path)),
        ));
        if let Ok(cc_val) = HeaderValue::from_str(cache_control) {
            headers.push((header::CACHE_CONTROL, cc_val));
        }
        if let Ok(etag_val) = HeaderValue::from_str(&etag) {
            headers.push((header::ETAG, etag_val));
        }
        if let Some(ref rel_id) = active_release_id
            && let Ok(rv) = HeaderValue::from_str(rel_id)
        {
            headers.push((HeaderName::from_static("x-supacloud-release-id"), rv));
        }
        if let Some(enc) = opened.content_encoding {
            headers.push((header::CONTENT_ENCODING, HeaderValue::from_static(enc)));
        }

        // Check `If-None-Match` conditional request
        if let Some(inm) = req_headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
            && inm
                .split(',')
                .any(|c| c.trim().strip_prefix("W/").unwrap_or(c.trim()) == etag)
        {
            return Ok(RequestPluginResult::Respond(
                HttpResponse::builder(StatusCode::NOT_MODIFIED)
                    .headers(headers)
                    .finish(),
            ));
        }

        if head_only && let Ok(cl) = HeaderValue::from_str(&byte_len.to_string()) {
            headers.push((header::CONTENT_LENGTH, cl));
        }

        Ok(RequestPluginResult::Respond(
            HttpResponse::builder(StatusCode::OK)
                .body(opened.bytes)
                .headers(headers)
                .finish(),
        ))
    }
}

pub fn register_supacloud_static_release_plugin() {
    pingap_plugin::get_plugin_factory().register("supacloud_static_release", |params| {
        Ok(Arc::new(SupacloudStaticReleasePlugin::new(params)?))
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn rejects_symlink_escape_inside_confined_static_root() {
        let root = tempdir().expect("root");
        let outside = tempdir().expect("outside");
        std::fs::write(root.path().join("index.html"), b"<h1>hello</h1>").expect("write index");
        std::fs::write(outside.path().join("secret.txt"), b"top-secret").expect("write secret");
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            outside.path().join("secret.txt"),
            root.path().join("leak.txt"),
        )
        .expect("symlink");

        let dir = open_confined_root(root.path()).expect("open root");
        assert!(read_confined_file(&dir, "index.html", false).is_some());
        #[cfg(unix)]
        assert!(read_confined_file(&dir, "leak.txt", false).is_none());
        assert!(sanitize_rel_path("/../../etc/passwd").is_err());
    }
}
