//! SupaCloud edge compatibility plugin (`category = "supacloud_compat"`).
//!
//! Covers:
//! - Postrust internal path blocking (`admin`, `_`, `api/graphql`, `v1/graphql`, `v1alpha1/graphql`, `rpc/graphql`)
//! - Postrust `columns="..."` query unquoting (`""` -> `"`)
//! - Path prefix stripping (`strip_prefix`) & fixed URI rewriting (`rewrite_uri`)
//! - Dynamic upstream switching (`management_upstream`) for opaque `sb_(publishable|secret)_*` keys,
//!   `/rest/v1` OpenAPI schema `GET`/`HEAD`, and GoTrue `/auth/v1/admin*` requests
//! - Multi-window per-IP sliding-window security rate limits (`password`, `signup`, `refresh`, `api`)
//!   and media-heavy render limits (`/storage/v1/render/pdf/*`, `/storage/v1/render/video/*`)
//! - HTTP -> HTTPS `301`/`308` redirects with `/.well-known/acme-challenge*` exemption
//! - Function `5xx` headerless CORS error fallback (`cors_error_fallback = true`)

use async_trait::async_trait;
use bytes::Bytes;
use http::{HeaderName, HeaderValue, Method, StatusCode, Uri, header};
use moka::sync::Cache;
use parking_lot::Mutex;
use pingap_config::PluginConf;
use pingap_core::{
    Ctx, HttpResponse, Plugin, PluginStep, RequestPluginResult, ResponsePluginResult,
};
use pingap_plugin::{get_hash_key, get_int_conf, get_str_conf, get_str_slice_conf};
use pingora::http::ResponseHeader;
use pingora::proxy::Session;
use regex::Regex;
use std::borrow::Cow;
use std::collections::VecDeque;
use std::str::FromStr;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

static OPAQUE_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^sb_(publishable|secret)_[A-Za-z0-9_-]+$").expect("opaque key regex")
});

static OPAQUE_BEARER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^Bearer\s+sb_(publishable|secret)_[A-Za-z0-9_-]+$")
        .expect("opaque bearer regex")
});

static GOTRUE_ADMIN_USER_DELETE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^/auth/v1/admin/users/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/?$",
    )
    .expect("gotrue admin user delete regex")
});

fn get_bool_conf(value: &PluginConf, key: &str) -> bool {
    match value.get(key) {
        Some(toml::Value::Boolean(item)) => *item,
        _ => false,
    }
}

#[derive(Debug, Clone)]
struct RateWindowRule {
    name: String,
    window: Duration,
    max_events: usize,
}

pub struct SupacloudCompatPlugin {
    hash_value: String,
    block_postrust_internal: bool,
    unquote_postrust_columns: bool,
    strip_prefix: Option<String>,
    rewrite_uri: Option<String>,
    management_upstream: Option<Arc<str>>,
    route_opaque_keys_to_management: bool,
    route_openapi_root_to_management: bool,
    route_auth_admin_to_management: bool,
    route_auth_admin_user_delete_to_management: bool,
    allow_methods: Vec<String>,
    path_regex: Option<Regex>,
    redirect_to: Option<String>,
    redirect_status: StatusCode,
    exclude_acme_challenge: bool,
    static_status: Option<StatusCode>,
    static_body: Bytes,
    static_content_type: String,
    cors_error_fallback: bool,
    cors_origins: Vec<String>,
    security_password_per_min: usize,
    security_signup_per_min: usize,
    security_refresh_per_min: usize,
    security_api_per_min: usize,
    media_heavy_limits: Vec<RateWindowRule>,
    buckets: Cache<String, Arc<Mutex<VecDeque<Instant>>>>,
}

impl SupacloudCompatPlugin {
    pub fn new(params: &PluginConf) -> Result<Self, pingap_plugin::Error> {
        let hash_value = get_hash_key(params);
        let strip_prefix = non_empty(get_str_conf(params, "strip_prefix"));
        let rewrite_uri = non_empty(get_str_conf(params, "rewrite_uri"));
        let management_upstream =
            non_empty(get_str_conf(params, "management_upstream")).map(Arc::<str>::from);

        let raw_path_re = get_str_conf(params, "path_regex");
        let path_regex = if raw_path_re.is_empty() {
            None
        } else {
            Some(
                Regex::new(&raw_path_re).map_err(|e| pingap_plugin::Error::Invalid {
                    category: "supacloud_compat".to_owned(),
                    message: format!("invalid path_regex '{raw_path_re}': {e}"),
                })?,
            )
        };

        let redirect_code = get_int_conf(params, "redirect_status");
        let redirect_status = u16::try_from(redirect_code)
            .ok()
            .and_then(|c| StatusCode::from_u16(c).ok())
            .unwrap_or(StatusCode::PERMANENT_REDIRECT);

        let static_code = get_int_conf(params, "static_status");
        let static_status = if static_code > 0 {
            u16::try_from(static_code)
                .ok()
                .and_then(|c| StatusCode::from_u16(c).ok())
        } else {
            None
        };
        let static_content_type = non_empty(get_str_conf(params, "static_content_type"))
            .unwrap_or_else(|| "application/json; charset=utf-8".to_owned());

        let media_s =
            usize::try_from(get_int_conf(params, "media_heavy_second").max(0)).unwrap_or(0);
        let media_m =
            usize::try_from(get_int_conf(params, "media_heavy_minute").max(0)).unwrap_or(0);
        let media_h = usize::try_from(get_int_conf(params, "media_heavy_hour").max(0)).unwrap_or(0);
        let mut media_heavy_limits = Vec::new();
        if media_s > 0 {
            media_heavy_limits.push(RateWindowRule {
                name: "media_1s".to_owned(),
                window: Duration::from_secs(1),
                max_events: media_s,
            });
        }
        if media_m > 0 {
            media_heavy_limits.push(RateWindowRule {
                name: "media_1m".to_owned(),
                window: Duration::from_secs(60),
                max_events: media_m,
            });
        }
        if media_h > 0 {
            media_heavy_limits.push(RateWindowRule {
                name: "media_1h".to_owned(),
                window: Duration::from_secs(3600),
                max_events: media_h,
            });
        }

        let buckets = Cache::builder()
            .max_capacity(32_768)
            .time_to_idle(Duration::from_secs(3660))
            .build();

        Ok(Self {
            hash_value,
            block_postrust_internal: get_bool_conf(params, "block_postrust_internal"),
            unquote_postrust_columns: get_bool_conf(params, "unquote_postrust_columns"),
            strip_prefix,
            rewrite_uri,
            management_upstream,
            route_opaque_keys_to_management: get_bool_conf(
                params,
                "route_opaque_keys_to_management",
            ),
            route_openapi_root_to_management: get_bool_conf(
                params,
                "route_openapi_root_to_management",
            ),
            route_auth_admin_to_management: get_bool_conf(params, "route_auth_admin_to_management"),
            route_auth_admin_user_delete_to_management: get_bool_conf(
                params,
                "route_auth_admin_user_delete_to_management",
            ),
            allow_methods: get_str_slice_conf(params, "allow_methods")
                .into_iter()
                .map(|m| m.to_ascii_uppercase())
                .collect(),
            path_regex,
            redirect_to: non_empty(get_str_conf(params, "redirect_to")),
            redirect_status,
            exclude_acme_challenge: get_bool_conf(params, "exclude_acme_challenge"),
            static_status,
            static_body: Bytes::from(get_str_conf(params, "static_body")),
            static_content_type,
            cors_error_fallback: get_bool_conf(params, "cors_error_fallback"),
            cors_origins: get_str_slice_conf(params, "cors_origins"),
            security_password_per_min: usize::try_from(
                get_int_conf(params, "security_password_per_min").max(0),
            )
            .unwrap_or(0),
            security_signup_per_min: usize::try_from(
                get_int_conf(params, "security_signup_per_min").max(0),
            )
            .unwrap_or(0),
            security_refresh_per_min: usize::try_from(
                get_int_conf(params, "security_refresh_per_min").max(0),
            )
            .unwrap_or(0),
            security_api_per_min: usize::try_from(
                get_int_conf(params, "security_api_per_min").max(0),
            )
            .unwrap_or(0),
            media_heavy_limits,
            buckets,
        })
    }

    fn check_rate_bucket(&self, key: String, window: Duration, max_events: usize) -> bool {
        if max_events == 0 {
            return true;
        }
        let ring = self
            .buckets
            .get_with(key, || Arc::new(Mutex::new(VecDeque::new())));
        let now = Instant::now();
        let mut guard = ring.lock();
        while let Some(&front) = guard.front() {
            if now.saturating_duration_since(front) >= window {
                guard.pop_front();
            } else {
                break;
            }
        }
        if guard.len() >= max_events {
            return false;
        }
        guard.push_back(now);
        true
    }

    fn client_ip_key(session: &Session, ctx: &Ctx) -> String {
        if let Some(ref ip) = ctx.conn.client_ip
            && !ip.is_empty()
        {
            return normalize_ip_bucket_key(ip);
        }
        if let Some(ref addr) = ctx.conn.remote_addr
            && !addr.is_empty()
        {
            return normalize_ip_bucket_key(addr);
        }
        session
            .client_addr()
            .map(|a| normalize_ip_bucket_key(&a.to_string()))
            .unwrap_or_else(|| "unknown".to_owned())
    }

    fn check_security_limits(
        &self,
        session: &Session,
        ctx: &Ctx,
        path: &str,
        query: Option<&str>,
    ) -> bool {
        let method = &session.req_header().method;
        if *method == Method::POST && (path == "/auth/v1/token" || path == "/auth/v1/token/") {
            let grant = extract_query_param(query, "grant_type");
            if grant.as_deref() == Some("password") && self.security_password_per_min > 0 {
                let ip = Self::client_ip_key(session, ctx);
                if !self.check_rate_bucket(
                    format!("sec:pw:{ip}"),
                    Duration::from_secs(60),
                    self.security_password_per_min,
                ) {
                    return false;
                }
            } else if grant.as_deref() == Some("refresh_token") && self.security_refresh_per_min > 0
            {
                let ip = Self::client_ip_key(session, ctx);
                if !self.check_rate_bucket(
                    format!("sec:rf:{ip}"),
                    Duration::from_secs(60),
                    self.security_refresh_per_min,
                ) {
                    return false;
                }
            }
        }
        if *method == Method::POST
            && (path == "/auth/v1/signup" || path == "/auth/v1/signup/")
            && self.security_signup_per_min > 0
        {
            let ip = Self::client_ip_key(session, ctx);
            if !self.check_rate_bucket(
                format!("sec:su:{ip}"),
                Duration::from_secs(60),
                self.security_signup_per_min,
            ) {
                return false;
            }
        }
        if *method != Method::OPTIONS
            && (path == "/api/v1" || path.starts_with("/api/v1/"))
            && self.security_api_per_min > 0
        {
            let ip = Self::client_ip_key(session, ctx);
            if !self.check_rate_bucket(
                format!("sec:api:{ip}"),
                Duration::from_secs(60),
                self.security_api_per_min,
            ) {
                return false;
            }
        }
        true
    }

    fn check_media_heavy_limits(&self, session: &Session, ctx: &Ctx, path: &str) -> bool {
        if self.media_heavy_limits.is_empty() || !is_media_heavy_render_path(path) {
            return true;
        }
        let ip = Self::client_ip_key(session, ctx);
        for rule in &self.media_heavy_limits {
            if !self.check_rate_bucket(
                format!("media:{}:{ip}", rule.name),
                rule.window,
                rule.max_events,
            ) {
                return false;
            }
        }
        true
    }

    fn match_cors_origin(&self, origin: &str) -> Option<HeaderValue> {
        if origin.is_empty() || self.cors_origins.is_empty() {
            return None;
        }
        if self.cors_origins.iter().any(|o| o == "*") {
            return HeaderValue::from_str(origin)
                .ok()
                .or_else(|| Some(HeaderValue::from_static("*")));
        }
        if self
            .cors_origins
            .iter()
            .any(|allowed| cors_origin_matches(allowed, origin))
        {
            return HeaderValue::from_str(origin).ok();
        }
        None
    }
}

fn non_empty(val: String) -> Option<String> {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn normalize_ip_bucket_key(raw: &str) -> String {
    if let Ok(sock) = std::net::SocketAddr::from_str(raw) {
        return match sock.ip() {
            std::net::IpAddr::V4(v4) => v4.to_string(),
            std::net::IpAddr::V6(v6) => {
                let segs = v6.segments();
                format!(
                    "{:x}:{:x}:{:x}:{:x}::/64",
                    segs[0], segs[1], segs[2], segs[3]
                )
            }
        };
    }
    if let Ok(ip) = std::net::IpAddr::from_str(raw) {
        return match ip {
            std::net::IpAddr::V4(v4) => v4.to_string(),
            std::net::IpAddr::V6(v6) => {
                let segs = v6.segments();
                format!(
                    "{:x}:{:x}:{:x}:{:x}::/64",
                    segs[0], segs[1], segs[2], segs[3]
                )
            }
        };
    }
    raw.to_owned()
}

fn extract_query_param(query: Option<&str>, target_key: &str) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == target_key {
            return Some(percent_decode(v).unwrap_or_else(|_| v.to_owned()));
        }
    }
    None
}

fn is_media_heavy_render_path(path: &str) -> bool {
    path.starts_with("/storage/v1/render/pdf/")
        || path.starts_with("/render/pdf/")
        || path.starts_with("/storage/v1/render/video/")
        || path.starts_with("/render/video/")
}

fn has_opaque_api_key(session: &Session) -> bool {
    let headers = &session.req_header().headers;
    if let Some(apikey) = headers.get("apikey").and_then(|v| v.to_str().ok())
        && OPAQUE_KEY_RE.is_match(apikey.trim())
    {
        return true;
    }
    if let Some(auth) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        && OPAQUE_BEARER_RE.is_match(auth.trim())
    {
        return true;
    }
    false
}

pub fn is_blocked_postrust_upstream_path(raw_path: &str) -> bool {
    let rel = raw_path.strip_prefix("/rest/v1").unwrap_or(raw_path);
    let normalized = if rel.starts_with('/') {
        rel.to_owned()
    } else {
        format!("/{rel}")
    };
    let Ok(decoded) = percent_decode(&normalized) else {
        return true;
    };
    let mut segments: Vec<&str> = Vec::new();
    for seg in decoded.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            segments.pop();
            continue;
        }
        segments.push(seg);
    }
    let first = segments.first().copied().unwrap_or("");
    let second = segments.get(1).copied().unwrap_or("");
    if first == "admin" || first == "_" {
        return true;
    }
    if first.eq_ignore_ascii_case("rpc") && second.eq_ignore_ascii_case("graphql") {
        return true;
    }
    matches!(first, "api" | "v1" | "v1alpha1") && second == "graphql"
}

pub fn rewrite_postrust_columns_query(raw_query: &str) -> Option<String> {
    let mut changed = false;
    let mut out_pairs = Vec::new();
    for pair in raw_query.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == "columns"
        {
            let decoded = percent_decode_plus_preserved(v).unwrap_or_else(|_| v.to_owned());
            let rewritten = unquote_columns_value(&decoded);
            if rewritten != decoded {
                changed = true;
                out_pairs.push(format!(
                    "columns={}",
                    encode_columns_query_value(&rewritten)
                ));
                continue;
            }
        }
        out_pairs.push(pair.to_owned());
    }
    changed.then(|| out_pairs.join("&"))
}

fn unquote_columns_value(value: &str) -> String {
    static QUOTE_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"\s*"((?:[^"]|"")*)"\s*"#).expect("columns quote regex"));
    let stripped = QUOTE_RE.replace_all(value, "$1");
    stripped.replace("\"\"", "\"")
}

fn encode_columns_query_value(val: &str) -> String {
    let mut out = String::with_capacity(val.len());
    for b in val.bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'~'
            | b','
            | b':'
            | b'*'
            | b'('
            | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn percent_decode(input: &str) -> Result<String, ()> {
    percent_decode_plus_preserved(input)
}

fn percent_decode_plus_preserved(input: &str) -> Result<String, ()> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(());
            }
            let hi = (bytes[i + 1] as char).to_digit(16).ok_or(())?;
            let lo = (bytes[i + 2] as char).to_digit(16).ok_or(())?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

fn cors_origin_matches(pattern: &str, origin: &str) -> bool {
    let trimmed = pattern.trim();
    if let Some(raw_re) = trimmed.strip_prefix('~') {
        return Regex::new(&format!("^(?:{raw_re})$"))
            .map(|re| re.is_match(origin))
            .unwrap_or(false);
    }
    if trimmed.eq_ignore_ascii_case(origin) {
        return true;
    }
    if let Some((prefix, suffix)) = trimmed.split_once('*') {
        return origin.len() >= prefix.len() + suffix.len()
            && origin[..prefix.len()].eq_ignore_ascii_case(prefix)
            && origin[origin.len() - suffix.len()..].eq_ignore_ascii_case(suffix);
    }
    false
}

fn interpolate_redirect_target(template: &str, host: &str, path_and_query: &str) -> String {
    template
        .replace("{http.request.host}", host)
        .replace("$host", host)
        .replace("{http.request.uri}", path_and_query)
        .replace("$request_uri", path_and_query)
}

#[async_trait]
impl Plugin for SupacloudCompatPlugin {
    fn config_key(&self) -> Cow<'_, str> {
        Cow::Borrowed(&self.hash_value)
    }

    async fn handle_request(
        &self,
        step: PluginStep,
        session: &mut Session,
        ctx: &mut Ctx,
    ) -> pingora::Result<RequestPluginResult> {
        if step != PluginStep::Request {
            return Ok(RequestPluginResult::Skipped);
        }

        let path = session.req_header().uri.path().to_owned();
        let query = session.req_header().uri.query().map(str::to_owned);
        let method = session.req_header().method.clone();

        // 1. Optional HTTP -> HTTPS redirect (skipping HTTP-01 ACME challenge when configured)
        if let Some(ref redirect_tpl) = self.redirect_to {
            let is_acme =
                self.exclude_acme_challenge && path.starts_with("/.well-known/acme-challenge");
            if !is_acme {
                let host = session
                    .req_header()
                    .headers
                    .get(header::HOST)
                    .and_then(|v| v.to_str().ok())
                    .or_else(|| session.req_header().uri.authority().map(|a| a.as_str()))
                    .unwrap_or("localhost");
                let pq = session
                    .req_header()
                    .uri
                    .path_and_query()
                    .map(|p| p.as_str())
                    .unwrap_or("/");
                let location = interpolate_redirect_target(redirect_tpl, host, pq);
                if let Ok(loc_val) = HeaderValue::from_str(&location) {
                    let resp = HttpResponse::builder(self.redirect_status)
                        .header((header::LOCATION, loc_val))
                        .no_store()
                        .finish();
                    return Ok(RequestPluginResult::Respond(resp));
                }
            }
        }

        // 2. Optional static response (e.g. unmatched host 404 or explicit blocked path)
        if let Some(status) = self.static_status {
            let ct = HeaderValue::from_str(&self.static_content_type)
                .unwrap_or_else(|_| HeaderValue::from_static("text/plain; charset=utf-8"));
            let resp = HttpResponse::builder(status)
                .body(self.static_body.clone())
                .header((header::CONTENT_TYPE, ct))
                .no_store()
                .finish();
            return Ok(RequestPluginResult::Respond(resp));
        }

        // 3. Optional method & path-regex guards
        if !self.allow_methods.is_empty()
            && method != Method::OPTIONS
            && !self
                .allow_methods
                .iter()
                .any(|m| m.eq_ignore_ascii_case(method.as_str()))
        {
            return Ok(RequestPluginResult::Respond(
                HttpResponse::builder(StatusCode::METHOD_NOT_ALLOWED)
                    .body(Bytes::from_static(b"{\"message\":\"Method not allowed\"}"))
                    .header((
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/json"),
                    ))
                    .no_store()
                    .finish(),
            ));
        }
        if let Some(ref re) = self.path_regex
            && !re.is_match(&path)
        {
            return Ok(RequestPluginResult::Respond(
                HttpResponse::builder(StatusCode::NOT_FOUND)
                    .body(Bytes::from_static(b"{\"message\":\"Not found\"}"))
                    .header((
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/json"),
                    ))
                    .no_store()
                    .finish(),
            ));
        }

        // 4. Security & media-heavy sliding-window rate limits
        if !self.check_security_limits(session, ctx, &path, query.as_deref())
            || !self.check_media_heavy_limits(session, ctx, &path)
        {
            return Ok(RequestPluginResult::Respond(
                HttpResponse::builder(StatusCode::TOO_MANY_REQUESTS)
                    .body(Bytes::from_static(b"{\"message\":\"Too Many Requests\"}"))
                    .header((
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/json"),
                    ))
                    .no_store()
                    .finish(),
            ));
        }

        // 5. Postrust internal blocked paths (evaluated BEFORE opaque-key/upstream routing)
        if self.block_postrust_internal && is_blocked_postrust_upstream_path(&path) {
            return Ok(RequestPluginResult::Respond(
                HttpResponse::builder(StatusCode::NOT_FOUND)
                    .body(Bytes::from_static(b"{\"message\":\"Not found\"}"))
                    .header((
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/json"),
                    ))
                    .no_store()
                    .finish(),
            ));
        }

        // 6. Dynamic management-api upstream routing (opaque keys, OpenAPI root, GoTrue admin)
        if let Some(ref mgmt_up) = self.management_upstream {
            let is_openapi_root = self.route_openapi_root_to_management
                && matches!(method, Method::GET | Method::HEAD)
                && (path == "/rest/v1" || path == "/rest/v1/");
            let is_opaque = self.route_opaque_keys_to_management && has_opaque_api_key(session);
            let is_auth_admin = self.route_auth_admin_to_management
                && (path == "/auth/v1/admin" || path.starts_with("/auth/v1/admin/"));
            let is_auth_admin_user_delete = self.route_auth_admin_user_delete_to_management
                && method == Method::DELETE
                && GOTRUE_ADMIN_USER_DELETE_RE.is_match(&path);
            if is_openapi_root || is_opaque || is_auth_admin || is_auth_admin_user_delete {
                ctx.upstream.name = mgmt_up.clone();
                return Ok(RequestPluginResult::Continue);
            }
        }

        // 7. URI prefix stripping, template/fixed URI rewrite, and Postrust `columns` query unquoting
        let mut next_path = path.clone();
        let mut uri_mutated = false;

        if let Some(ref fixed_uri) = self.rewrite_uri {
            let interpolated = fixed_uri
                .replace("{http.request.uri.path}", &path)
                .replace("$uri", &path);
            if next_path != interpolated {
                next_path = interpolated;
                uri_mutated = true;
            }
        } else if let Some(ref prefix) = self.strip_prefix
            && let Some(stripped) = next_path.strip_prefix(prefix.as_str())
        {
            next_path = if stripped.is_empty() {
                "/".to_owned()
            } else if stripped.starts_with('/') {
                stripped.to_owned()
            } else {
                format!("/{stripped}")
            };
            uri_mutated = true;
        }

        let mut next_query = query;
        if self.unquote_postrust_columns
            && let Some(ref q) = next_query
            && let Some(rewritten_q) = rewrite_postrust_columns_query(q)
        {
            next_query = Some(rewritten_q);
            uri_mutated = true;
        }

        if uri_mutated {
            let combined = match next_query {
                Some(ref q) if !q.is_empty() => format!("{next_path}?{q}"),
                _ => next_path,
            };
            if let Ok(parsed_uri) = Uri::from_str(&combined) {
                session.req_header_mut().set_uri(parsed_uri);
                return Ok(RequestPluginResult::Continue);
            }
        }

        Ok(RequestPluginResult::Skipped)
    }

    async fn handle_response(
        &self,
        session: &mut Session,
        _ctx: &mut Ctx,
        upstream_response: &mut ResponseHeader,
    ) -> pingora::Result<ResponsePluginResult> {
        if !self.cors_error_fallback || upstream_response.status.as_u16() < 500 {
            return Ok(ResponsePluginResult::Unchanged);
        }
        if upstream_response
            .headers
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        {
            return Ok(ResponsePluginResult::Unchanged);
        }
        let Some(req_origin) = session
            .req_header()
            .headers
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
        else {
            return Ok(ResponsePluginResult::Unchanged);
        };
        let Some(allowed_origin) = self.match_cors_origin(&req_origin) else {
            return Ok(ResponsePluginResult::Unchanged);
        };

        let _ =
            upstream_response.insert_header(header::ACCESS_CONTROL_ALLOW_ORIGIN, allowed_origin);
        let _ = upstream_response.insert_header(
            header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
            HeaderValue::from_static("true"),
        );
        let _ = upstream_response.append_header(header::VARY, HeaderValue::from_static("Origin"));
        if let Ok(name) = HeaderName::from_str("access-control-expose-headers") {
            let _ = upstream_response.insert_header(
                name,
                HeaderValue::from_static(
                    "Content-Encoding, Content-Location, Content-Range, Content-Type, Date, Location, Server, Transfer-Encoding, Range-Unit, X-Supabase-Api-Version",
                ),
            );
        }
        Ok(ResponsePluginResult::Modified)
    }

    fn handles_plugin_response(&self) -> bool {
        self.cors_error_fallback
    }
}

pub fn register_supacloud_compat_plugin() {
    pingap_plugin::get_plugin_factory().register("supacloud_compat", |params| {
        Ok(Arc::new(SupacloudCompatPlugin::new(params)?))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn postrust_blocked_paths_and_columns_unquoting_match_ts_guard() {
        assert!(is_blocked_postrust_upstream_path("/rest/v1/admin"));
        assert!(is_blocked_postrust_upstream_path("/rest/v1/admin/users"));
        assert!(is_blocked_postrust_upstream_path("/rest/v1/_"));
        assert!(is_blocked_postrust_upstream_path("/rest/v1/api/graphql"));
        assert!(is_blocked_postrust_upstream_path("/rest/v1/v1/graphql"));
        assert!(is_blocked_postrust_upstream_path(
            "/rest/v1/v1alpha1/graphql"
        ));
        assert!(is_blocked_postrust_upstream_path("/rest/v1/RPC/GraphQL"));
        assert!(is_blocked_postrust_upstream_path("/rest/v1/%61dmin"));
        assert!(!is_blocked_postrust_upstream_path("/rest/v1/todos"));
        assert!(!is_blocked_postrust_upstream_path("/rest/v1/rpc/my_func"));

        let rewritten = rewrite_postrust_columns_query("select=*&columns=%22id%22,%22title%22")
            .expect("changed");
        assert_eq!(rewritten, "select=*&columns=id,title");

        let escaped = rewrite_postrust_columns_query("columns=%22a%22%22b%22,%22c%22")
            .expect("escaped quote");
        assert_eq!(escaped, "columns=a%22b,c");
    }
}
