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
use governor::{DefaultDirectRateLimiter, Quota, RateLimiter};
use http::{HeaderName, HeaderValue, Method, StatusCode, Uri, header};
use moka::sync::Cache;
use pingap_config::PluginConf;
use pingap_core::{
    Ctx, HttpResponse, Plugin, PluginStep, RequestPluginResult, ResponsePluginResult,
};
use pingap_plugin::{get_hash_key, get_int_conf, get_str_conf, get_str_slice_conf};
use pingora::http::ResponseHeader;
use pingora::proxy::Session;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::num::NonZeroU32;
use std::str::FromStr;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use supacloud_dataplane_core::auth_kernel::{
    OpaqueKeyKind, classify_opaque_key, constant_time_eq_str, is_opaque_api_key,
    is_publishable_key, is_secret_key,
};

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
    opaque_upstream: Option<Arc<str>>,
    publishable_key_sha256: Option<String>,
    previous_publishable_key_sha256: Option<String>,
    previous_publishable_key_expires_at_ms: Option<u64>,
    guard_auth_v1_paths: bool,
    reject_legacy_role_jwts: bool,
    route_opaque_keys_to_management: bool,
    route_openapi_root_to_management: bool,
    route_auth_admin_to_management: bool,
    route_auth_admin_user_delete_to_management: bool,
    allow_methods: Vec<String>,
    path_regex: Option<Regex>,
    redirect_to: Option<String>,
    redirect_status: StatusCode,
    exclude_acme_challenge: bool,
    serve_acme_challenge: bool,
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
    buckets: Cache<String, Arc<DefaultDirectRateLimiter>>,
}

impl SupacloudCompatPlugin {
    pub fn new(params: &PluginConf) -> Result<Self, pingap_plugin::Error> {
        let hash_value = get_hash_key(params);
        let strip_prefix = non_empty(get_str_conf(params, "strip_prefix"));
        let rewrite_uri = non_empty(get_str_conf(params, "rewrite_uri"));
        let management_upstream =
            non_empty(get_str_conf(params, "management_upstream")).map(Arc::<str>::from);
        let opaque_upstream =
            non_empty(get_str_conf(params, "opaque_upstream")).map(Arc::<str>::from);
        let publishable_key_sha256 = non_empty(get_str_conf(params, "publishable_key_sha256"))
            .map(|s| s.to_ascii_lowercase());
        let previous_publishable_key_sha256 =
            non_empty(get_str_conf(params, "previous_publishable_key_sha256"))
                .map(|s| s.to_ascii_lowercase())
                .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()));
        let raw_prev_exp = get_int_conf(params, "previous_publishable_key_expires_at_ms");
        let previous_publishable_key_expires_at_ms = u64::try_from(raw_prev_exp)
            .ok()
            .filter(|&exp| exp > 0 && previous_publishable_key_sha256.is_some());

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
            opaque_upstream,
            publishable_key_sha256,
            previous_publishable_key_sha256,
            previous_publishable_key_expires_at_ms,
            guard_auth_v1_paths: get_bool_conf(params, "guard_auth_v1_paths"),
            reject_legacy_role_jwts: get_bool_conf(params, "reject_legacy_role_jwts"),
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
            serve_acme_challenge: get_bool_conf(params, "serve_acme_challenge"),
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
        let burst = NonZeroU32::new(u32::try_from(max_events).unwrap_or(u32::MAX).max(1))
            .expect("non-zero burst");
        let limiter = self.buckets.get_with(key, || {
            let period_ns = (window.as_nanos() / u128::from(burst.get())).max(1);
            let period = Duration::from_nanos(u64::try_from(period_ns).unwrap_or(u64::MAX));
            let quota = Quota::with_period(period)
                .unwrap_or_else(|| Quota::per_second(burst))
                .allow_burst(burst);
            Arc::new(RateLimiter::direct(quota))
        });
        limiter.check().is_ok()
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

    fn security_scope_host(session: &Session) -> String {
        if let Some(pref) = session
            .req_header()
            .headers
            .get("x-supacloud-project-ref")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return pref.to_ascii_lowercase();
        }
        session
            .req_header()
            .headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .or_else(|| session.req_header().uri.authority().map(|a| a.as_str()))
            .map(|h| h.split(':').next().unwrap_or(h).trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "_global_".to_owned())
    }

    fn check_security_bucket_with_cluster(
        &self,
        host_scope: &str,
        kind: &str,
        ip: &str,
        window: Duration,
        max_events: usize,
    ) -> bool {
        if max_events == 0 {
            return true;
        }
        let penalty_key = format!("{host_scope}:{kind}:{ip}");
        if let Some(sync) = crate::cluster_sync::global_edge_cluster_sync()
            && sync.is_security_penalized(&penalty_key, current_epoch_ms())
        {
            return false;
        }
        if !self.check_rate_bucket(format!("sec:{kind}:{ip}"), window, max_events) {
            if let Some(sync) = crate::cluster_sync::global_edge_cluster_sync() {
                let _ = sync.record_and_broadcast_security_penalty(
                    &penalty_key,
                    crate::cluster_sync::DEFAULT_SECURITY_PENALTY_TTL_MS,
                );
            }
            return false;
        }
        true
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
                let host_scope = Self::security_scope_host(session);
                if !self.check_security_bucket_with_cluster(
                    &host_scope,
                    "pw",
                    &ip,
                    Duration::from_secs(60),
                    self.security_password_per_min,
                ) {
                    return false;
                }
            } else if grant.as_deref() == Some("refresh_token") && self.security_refresh_per_min > 0
            {
                let ip = Self::client_ip_key(session, ctx);
                let host_scope = Self::security_scope_host(session);
                if !self.check_security_bucket_with_cluster(
                    &host_scope,
                    "rf",
                    &ip,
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
            let host_scope = Self::security_scope_host(session);
            if !self.check_security_bucket_with_cluster(
                &host_scope,
                "su",
                &ip,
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
            let host_scope = Self::security_scope_host(session);
            if !self.check_security_bucket_with_cluster(
                &host_scope,
                "api",
                &ip,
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
    let trimmed = raw.trim();
    let parsed_ip = std::net::SocketAddr::from_str(trimmed)
        .map(|sock| sock.ip())
        .or_else(|_| std::net::IpAddr::from_str(trimmed));
    if let Ok(ip) = parsed_ip {
        return match ip.to_canonical() {
            std::net::IpAddr::V4(v4) => v4.to_string(),
            std::net::IpAddr::V6(v6) => ipnet::Ipv6Net::new(v6, 64)
                .map(|net| net.trunc().to_string())
                .unwrap_or_else(|_| v6.to_string()),
        };
    }
    trimmed.to_owned()
}

fn extract_query_param(query: Option<&str>, target_key: &str) -> Option<String> {
    let q = query?;
    url::form_urlencoded::parse(q.as_bytes())
        .find(|(k, _)| k == target_key)
        .map(|(_, v)| v.into_owned())
}

fn is_media_heavy_render_path(path: &str) -> bool {
    path.starts_with("/storage/v1/render/pdf/")
        || path.starts_with("/render/pdf/")
        || path.starts_with("/storage/v1/render/video/")
        || path.starts_with("/render/video/")
}

fn extract_bearer_token_str(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.len() > 6
        && trimmed[..6].eq_ignore_ascii_case("Bearer")
        && trimmed.as_bytes()[6].is_ascii_whitespace()
    {
        let tok = trimmed[6..].trim();
        if !tok.is_empty() {
            return Some(tok);
        }
    }
    None
}

fn has_opaque_api_key(session: &Session) -> bool {
    let headers = &session.req_header().headers;
    for val in headers.get_all("apikey") {
        if let Ok(apikey) = val.to_str()
            && is_opaque_api_key(apikey)
        {
            return true;
        }
    }
    for val in headers.get_all(header::AUTHORIZATION) {
        if let Ok(auth) = val.to_str()
            && let Some(tok) = extract_bearer_token_str(auth)
            && is_opaque_api_key(tok)
        {
            return true;
        }
    }
    false
}

pub fn is_ambiguous_auth_subpath(normalized: &str) -> bool {
    if !normalized.starts_with('/') || normalized.contains('\\') {
        return true;
    }
    if normalized != "/" && normalized.contains("//") {
        return true;
    }
    if normalized
        .trim_start_matches('/')
        .split('/')
        .next()
        .is_some_and(|seg| seg.contains('%'))
    {
        return true;
    }
    normalized.split('/').any(|seg| {
        seg.contains('\0')
            || matches!(
                seg.to_ascii_lowercase().as_str(),
                "." | ".." | "%2e" | ".%2e" | "%2e." | "%2e%2e"
            )
    })
}

pub fn is_auth_admin_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/auth/v1") else {
        return false;
    };
    if !rest.starts_with('/') {
        return false;
    }
    rest.trim_start_matches('/')
        .split('/')
        .next()
        .is_some_and(|seg| seg.eq_ignore_ascii_case("admin"))
}

pub fn is_auth_wechat_broker_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/auth/v1") else {
        return false;
    };
    if !rest.is_empty() && !rest.starts_with('/') {
        return false;
    }
    rest.trim_start_matches('/')
        .split('/')
        .next()
        .is_some_and(|seg| seg.eq_ignore_ascii_case("wechat"))
}

pub fn jwt_claims_project_api_role(token: &str) -> bool {
    supacloud_dataplane_core::auth_kernel::jwt_claims_project_api_role(token)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EdgeAuthFastPathOutcome {
    NotApplicable,
    InvalidPath,
    RejectUnauthorized,
    DirectToGotrue {
        strip_apikey: bool,
        strip_authorization: bool,
    },
}

fn matches_publishable_digest(
    candidate: &str,
    expected_sha: &str,
    grace_publishable: Option<(&str, u64)>,
    now_ms: u64,
) -> bool {
    let digest = hex::encode(Sha256::digest(candidate.as_bytes()));
    let primary_ok = constant_time_eq_str(&digest, expected_sha);
    let grace_ok = match grace_publishable {
        Some((prev_sha, expires_at_ms)) if now_ms < expires_at_ms => {
            constant_time_eq_str(&digest, prev_sha)
        }
        _ => false,
    };
    primary_ok || grace_ok
}

fn current_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

pub fn evaluate_edge_auth_v1_request(
    method: &Method,
    path: &str,
    apikey_headers: &[&str],
    auth_headers: &[&str],
    guard_paths: bool,
    reject_legacy_role_jwts: bool,
    expected_publishable_sha256: Option<&str>,
) -> EdgeAuthFastPathOutcome {
    evaluate_edge_auth_v1_request_at(
        method,
        path,
        apikey_headers,
        auth_headers,
        guard_paths,
        reject_legacy_role_jwts,
        expected_publishable_sha256,
        None,
        0,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn evaluate_edge_auth_v1_request_at(
    method: &Method,
    path: &str,
    apikey_headers: &[&str],
    auth_headers: &[&str],
    guard_paths: bool,
    reject_legacy_role_jwts: bool,
    expected_publishable_sha256: Option<&str>,
    grace_publishable_sha256: Option<(&str, u64)>,
    now_ms: u64,
) -> EdgeAuthFastPathOutcome {
    if path != "/auth/v1" && !path.starts_with("/auth/v1/") {
        return EdgeAuthFastPathOutcome::NotApplicable;
    }
    if guard_paths {
        let raw_sub = path.strip_prefix("/auth/v1").unwrap_or(path);
        let normalized = if raw_sub.is_empty() { "/" } else { raw_sub };
        if is_ambiguous_auth_subpath(normalized) {
            return EdgeAuthFastPathOutcome::InvalidPath;
        }
    }
    if *method == Method::OPTIONS {
        return EdgeAuthFastPathOutcome::NotApplicable;
    }

    if reject_legacy_role_jwts
        && (apikey_headers
            .iter()
            .any(|ak| jwt_claims_project_api_role(ak))
            || auth_headers
                .iter()
                .filter_map(|ah| extract_bearer_token_str(ah))
                .any(jwt_claims_project_api_role))
    {
        return EdgeAuthFastPathOutcome::RejectUnauthorized;
    }

    if is_auth_admin_path(path) || is_auth_wechat_broker_path(path) {
        return EdgeAuthFastPathOutcome::NotApplicable;
    }

    if guard_paths || expected_publishable_sha256.is_some() {
        let has_unknown_opaque = apikey_headers
            .iter()
            .any(|ak| classify_opaque_key(ak) == OpaqueKeyKind::UnknownOpaque)
            || auth_headers
                .iter()
                .filter_map(|ah| extract_bearer_token_str(ah))
                .any(|tok| classify_opaque_key(tok) == OpaqueKeyKind::UnknownOpaque);
        if has_unknown_opaque {
            return EdgeAuthFastPathOutcome::RejectUnauthorized;
        }
    }

    let Some(expected_sha) = expected_publishable_sha256 else {
        return EdgeAuthFastPathOutcome::NotApplicable;
    };

    let has_secret_key = apikey_headers.iter().any(|ak| is_secret_key(ak))
        || auth_headers
            .iter()
            .filter_map(|ah| extract_bearer_token_str(ah))
            .any(is_secret_key);
    if has_secret_key {
        return EdgeAuthFastPathOutcome::NotApplicable;
    }

    let has_pub_apikey = apikey_headers.iter().any(|ak| is_publishable_key(ak));
    let has_pub_bearer = auth_headers
        .iter()
        .filter_map(|ah| extract_bearer_token_str(ah))
        .any(is_publishable_key);
    if !has_pub_apikey && !has_pub_bearer {
        return EdgeAuthFastPathOutcome::NotApplicable;
    }

    if apikey_headers.len() > 1 || auth_headers.len() > 1 {
        return EdgeAuthFastPathOutcome::RejectUnauthorized;
    }

    if let Some(&raw_ak) = apikey_headers.first() {
        let ak = raw_ak.trim();
        if is_publishable_key(ak) {
            if !matches_publishable_digest(ak, expected_sha, grace_publishable_sha256, now_ms) {
                return EdgeAuthFastPathOutcome::RejectUnauthorized;
            }
        } else {
            return EdgeAuthFastPathOutcome::NotApplicable;
        }
    }

    if let Some(&raw_ah) = auth_headers.first()
        && let Some(bearer_tok) = extract_bearer_token_str(raw_ah)
    {
        if is_publishable_key(bearer_tok) {
            if !matches_publishable_digest(
                bearer_tok,
                expected_sha,
                grace_publishable_sha256,
                now_ms,
            ) {
                return EdgeAuthFastPathOutcome::RejectUnauthorized;
            }
            return EdgeAuthFastPathOutcome::DirectToGotrue {
                strip_apikey: !apikey_headers.is_empty(),
                strip_authorization: true,
            };
        }
        if is_opaque_api_key(bearer_tok) {
            return EdgeAuthFastPathOutcome::RejectUnauthorized;
        }
        if jwt_claims_project_api_role(bearer_tok) {
            return EdgeAuthFastPathOutcome::NotApplicable;
        }
    }

    EdgeAuthFastPathOutcome::DirectToGotrue {
        strip_apikey: !apikey_headers.is_empty(),
        strip_authorization: false,
    }
}

pub fn is_blocked_postrust_upstream_path(raw_path: &str) -> bool {
    supacloud_dataplane_core::postrust_guard::is_blocked_postrust_path(raw_path)
}

pub fn rewrite_postrust_columns_query(raw_query: &str) -> Option<String> {
    use supacloud_dataplane_core::postrust_guard::percent_decode_once;

    if !raw_query.contains("columns=") {
        return None;
    }
    let mut changed = false;
    let mut out_parts = Vec::new();
    for pair in raw_query.split('&') {
        let Some(val) = pair.strip_prefix("columns=") else {
            out_parts.push(pair.to_owned());
            continue;
        };
        let decoded = percent_decode_once(val);
        let mut fields = Vec::new();
        let mut current = String::new();
        let mut in_quotes = false;
        let mut chars = decoded.chars().peekable();
        while let Some(ch) = chars.next() {
            if in_quotes {
                if ch == '"' {
                    if chars.peek() == Some(&'"') {
                        chars.next();
                        current.push('"');
                    } else {
                        in_quotes = false;
                    }
                } else {
                    current.push(ch);
                }
            } else if ch == ',' {
                fields.push(current.clone());
                current.clear();
            } else if ch == '"' && current.is_empty() {
                in_quotes = true;
            } else {
                current.push(ch);
            }
        }
        fields.push(current);
        let rewritten = fields
            .iter()
            .map(|f| f.trim().replace('"', "%22"))
            .collect::<Vec<_>>()
            .join(",");
        if rewritten != val {
            changed = true;
            out_parts.push(format!("columns={rewritten}"));
        } else {
            out_parts.push(pair.to_owned());
        }
    }
    if changed {
        Some(out_parts.join("&"))
    } else {
        None
    }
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

        // Record retired single-header `x-project-ref` usage (dual-header requests carrying
        // `x-supacloud-project-ref` are transition-compliant and exempt) and legacy JWT `apikey` usage.
        {
            let hdrs = &session.req_header().headers;
            let canonical_ref = hdrs
                .get("x-supacloud-project-ref")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let legacy_ref = hdrs
                .get("x-project-ref")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let (None, Some(lref)) = (canonical_ref, legacy_ref) {
                supacloud_contracts::record_deprecated_contract_signal(
                    lref,
                    supacloud_contracts::DeprecatedContractSignal::LegacyHeaderXProjectRefOnly,
                );
            }
            if let Some(apikey_raw) = hdrs
                .get("apikey")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                && apikey_raw.starts_with("eyJ")
                && !is_opaque_api_key(apikey_raw)
            {
                let observed_ref = canonical_ref.or(legacy_ref).unwrap_or("_unscoped_");
                supacloud_contracts::record_deprecated_contract_signal(
                    observed_ref,
                    supacloud_contracts::DeprecatedContractSignal::LegacyJwtApiKey,
                );
            }
        }

        // Unconditionally strip retired/internal routing headers at ingress.
        let _ = session.req_header_mut().remove_header("x-project-ref");
        let _ = session.req_header_mut().remove_header("x-supabase-project");
        let _ = session.req_header_mut().remove_header("x-supacloud-role");

        let path = session.req_header().uri.path().to_owned();
        let query = session.req_header().uri.query().map(str::to_owned);
        let method = session.req_header().method.clone();

        // 0. Distributed ACME HTTP-01 challenge relay (local webroot -> PeerMesh -> PG CAS fallback)
        if (self.serve_acme_challenge
            || self.exclude_acme_challenge
            || self.static_status == Some(StatusCode::NOT_FOUND))
            && matches!(method, Method::GET | Method::HEAD)
            && path.starts_with("/.well-known/acme-challenge/")
            && let Some(acme_resp) = crate::cluster_sync::try_respond_acme_http01_challenge(
                &path,
                method == Method::HEAD,
            )
            .await
        {
            return Ok(RequestPluginResult::Respond(acme_resp));
        }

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

        // 6a. Edge GoTrue `/auth/v1` path guard & `sb_publishable_*` zero-hop fast path
        let mut headers_mutated = false;
        let mut auth_fast_pathed = false;
        let enforce_auth_guards = self.guard_auth_v1_paths
            || self.route_auth_admin_to_management
            || self.route_auth_admin_user_delete_to_management
            || self.publishable_key_sha256.is_some();
        if enforce_auth_guards && (path == "/auth/v1" || path.starts_with("/auth/v1/")) {
            let mut invalid_header_encoding = false;
            let mut apikey_vals = Vec::new();
            for val in session.req_header().headers.get_all("apikey") {
                match val.to_str() {
                    Ok(s) => apikey_vals.push(s.to_owned()),
                    Err(_) => invalid_header_encoding = true,
                }
            }
            let mut auth_vals = Vec::new();
            for val in session.req_header().headers.get_all(header::AUTHORIZATION) {
                match val.to_str() {
                    Ok(s) => auth_vals.push(s.to_owned()),
                    Err(_) => invalid_header_encoding = true,
                }
            }
            if invalid_header_encoding {
                return Ok(RequestPluginResult::Respond(
                    HttpResponse::builder(StatusCode::UNAUTHORIZED)
                        .body(Bytes::from_static(b"{\"message\":\"Invalid API key\"}"))
                        .header((
                            header::CONTENT_TYPE,
                            HeaderValue::from_static("application/json"),
                        ))
                        .no_store()
                        .finish(),
                ));
            }
            let ak_refs: Vec<&str> = apikey_vals.iter().map(String::as_str).collect();
            let ah_refs: Vec<&str> = auth_vals.iter().map(String::as_str).collect();
            let grace_pair = self
                .previous_publishable_key_sha256
                .as_deref()
                .zip(self.previous_publishable_key_expires_at_ms);
            match evaluate_edge_auth_v1_request_at(
                &method,
                &path,
                &ak_refs,
                &ah_refs,
                enforce_auth_guards,
                self.reject_legacy_role_jwts,
                self.publishable_key_sha256.as_deref(),
                grace_pair,
                current_epoch_ms(),
            ) {
                EdgeAuthFastPathOutcome::InvalidPath => {
                    return Ok(RequestPluginResult::Respond(
                        HttpResponse::builder(StatusCode::BAD_REQUEST)
                            .body(Bytes::from_static(
                                b"{\"code\":\"INVALID_AUTH_PATH\",\"message\":\"Invalid auth path\"}",
                            ))
                            .header((
                                header::CONTENT_TYPE,
                                HeaderValue::from_static("application/json"),
                            ))
                            .no_store()
                            .finish(),
                    ));
                }
                EdgeAuthFastPathOutcome::RejectUnauthorized => {
                    return Ok(RequestPluginResult::Respond(
                        HttpResponse::builder(StatusCode::UNAUTHORIZED)
                            .body(Bytes::from_static(b"{\"message\":\"Invalid API key\"}"))
                            .header((
                                header::CONTENT_TYPE,
                                HeaderValue::from_static("application/json"),
                            ))
                            .no_store()
                            .finish(),
                    ));
                }
                EdgeAuthFastPathOutcome::DirectToGotrue {
                    strip_apikey,
                    strip_authorization,
                } => {
                    if strip_apikey {
                        while session.req_header_mut().remove_header("apikey").is_some() {}
                        headers_mutated = true;
                    }
                    if strip_authorization {
                        while session
                            .req_header_mut()
                            .remove_header(&header::AUTHORIZATION)
                            .is_some()
                        {}
                        headers_mutated = true;
                    }
                    auth_fast_pathed = true;
                }
                EdgeAuthFastPathOutcome::NotApplicable => {}
            }
        }

        // 6b. Dynamic upstream routing (2-phase delete -> management, opaque/admin/OpenAPI -> data-gateway or management)
        if !auth_fast_pathed {
            let is_auth_admin_user_delete = self.route_auth_admin_user_delete_to_management
                && method == Method::DELETE
                && GOTRUE_ADMIN_USER_DELETE_RE.is_match(&path);
            let is_wechat_broker = is_auth_wechat_broker_path(&path);
            if (is_auth_admin_user_delete || is_wechat_broker)
                && let Some(target_mgmt) = self
                    .management_upstream
                    .as_ref()
                    .or(self.opaque_upstream.as_ref())
            {
                ctx.upstream.name = target_mgmt.clone();
                return Ok(RequestPluginResult::Continue);
            }

            let is_openapi_root = self.route_openapi_root_to_management
                && matches!(method, Method::GET | Method::HEAD)
                && (path == "/rest/v1" || path == "/rest/v1/");
            let is_opaque = self.route_opaque_keys_to_management && has_opaque_api_key(session);
            let is_auth_admin = self.route_auth_admin_to_management && is_auth_admin_path(&path);
            if (is_openapi_root || is_opaque || is_auth_admin)
                && let Some(target_up) = self
                    .opaque_upstream
                    .as_ref()
                    .or(self.management_upstream.as_ref())
            {
                ctx.upstream.name = target_up.clone();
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
        if headers_mutated {
            return Ok(RequestPluginResult::Continue);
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
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;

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

    #[test]
    fn edge_auth_v1_fast_path_verifies_publishable_key_preserves_user_jwt_and_guards_admin_paths() {
        let valid_pub = "sb_publishable_live_edge_key_12345";
        let expected_sha = hex::encode(Sha256::digest(valid_pub.as_bytes()));

        // 1. Public login with apikey + Bearer sb_publishable_* -> strips both and dials GoTrue directly
        let bearer_pub = format!("Bearer {valid_pub}");
        assert_eq!(
            evaluate_edge_auth_v1_request(
                &Method::POST,
                "/auth/v1/token",
                &[valid_pub],
                &[&bearer_pub],
                true,
                true,
                Some(&expected_sha),
            ),
            EdgeAuthFastPathOutcome::DirectToGotrue {
                strip_apikey: true,
                strip_authorization: true,
            }
        );

        // 2. Authenticated /auth/v1/user with valid sb_publishable_* + user session JWT -> strips apikey, preserves Authorization!
        let user_payload = URL_SAFE_NO_PAD
            .encode(br#"{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}"#);
        let user_jwt = format!("eyJhbGciOiJFUzI1NiJ9.{user_payload}.sig");
        let user_bearer = format!("Bearer {user_jwt}");
        assert_eq!(
            evaluate_edge_auth_v1_request(
                &Method::GET,
                "/auth/v1/user",
                &[valid_pub],
                &[&user_bearer],
                true,
                true,
                Some(&expected_sha),
            ),
            EdgeAuthFastPathOutcome::DirectToGotrue {
                strip_apikey: true,
                strip_authorization: false,
            }
        );

        // 3. Wrong sb_publishable_* key -> rejected immediately at Edge with 401
        assert_eq!(
            evaluate_edge_auth_v1_request(
                &Method::POST,
                "/auth/v1/signup",
                &["sb_publishable_wrong_tenant_key"],
                &[],
                true,
                false,
                Some(&expected_sha),
            ),
            EdgeAuthFastPathOutcome::RejectUnauthorized
        );

        // 4. Ambiguous / encoded admin bypasses (/auth/v1/%61dmin, //, ..) -> rejected with 400
        assert_eq!(
            evaluate_edge_auth_v1_request(
                &Method::GET,
                "/auth/v1/%61dmin/users",
                &[valid_pub],
                &[],
                true,
                false,
                Some(&expected_sha),
            ),
            EdgeAuthFastPathOutcome::InvalidPath
        );
        assert!(is_ambiguous_auth_subpath("//admin/users"));
        assert!(is_ambiguous_auth_subpath("/users/../admin"));

        // 5. Case-insensitive /auth/v1/Admin/* never takes the publishable fast-path
        assert!(is_auth_admin_path("/auth/v1/admin"));
        assert!(is_auth_admin_path("/auth/v1/Admin/users"));
        assert!(!is_auth_admin_path("/auth/v1/token"));
        assert_eq!(
            evaluate_edge_auth_v1_request(
                &Method::GET,
                "/auth/v1/Admin/users",
                &[valid_pub],
                &[],
                true,
                false,
                Some(&expected_sha),
            ),
            EdgeAuthFastPathOutcome::NotApplicable
        );

        // 6. Secret key (sb_secret_*) routes to opaque_upstream (:9112), never direct unauthenticated GoTrue
        assert_eq!(
            evaluate_edge_auth_v1_request(
                &Method::GET,
                "/auth/v1/settings",
                &["sb_secret_server_key_999"],
                &[],
                true,
                true,
                Some(&expected_sha),
            ),
            EdgeAuthFastPathOutcome::NotApplicable
        );

        // 7. Retired legacy role JWTs (`anon` / `service_role`) rejected at Edge when legacy_api_keys_enabled = false
        let anon_payload = URL_SAFE_NO_PAD.encode(br#"{"role":"anon","ref":"demo"}"#);
        let legacy_anon_jwt = format!("eyJhbGciOiJIUzI1NiJ9.{anon_payload}.sig");
        assert_eq!(
            evaluate_edge_auth_v1_request(
                &Method::GET,
                "/auth/v1/settings",
                &[&legacy_anon_jwt],
                &[],
                true,
                true,
                Some(&expected_sha),
            ),
            EdgeAuthFastPathOutcome::RejectUnauthorized
        );

        // 8. Grace-window previous publishable key is accepted before expiry and rejected at/after expiry
        let rotated_prev_pub = "sb_publishable_previous_grace_key_001";
        let prev_sha = hex::encode(Sha256::digest(rotated_prev_pub.as_bytes()));
        let prev_bearer = format!("Bearer {rotated_prev_pub}");
        assert_eq!(
            evaluate_edge_auth_v1_request_at(
                &Method::POST,
                "/auth/v1/token",
                &[rotated_prev_pub],
                &[&prev_bearer],
                true,
                true,
                Some(&expected_sha),
                Some((&prev_sha, 2_000_000)),
                1_999_999,
            ),
            EdgeAuthFastPathOutcome::DirectToGotrue {
                strip_apikey: true,
                strip_authorization: true,
            }
        );
        assert_eq!(
            evaluate_edge_auth_v1_request_at(
                &Method::POST,
                "/auth/v1/token",
                &[rotated_prev_pub],
                &[&prev_bearer],
                true,
                true,
                Some(&expected_sha),
                Some((&prev_sha, 2_000_000)),
                2_000_000,
            ),
            EdgeAuthFastPathOutcome::RejectUnauthorized
        );
    }

    #[test]
    fn canonicalizes_ipv4_mapped_ipv6_buckets_enforces_governor_gcra_and_rejects_empty_jwt_sigs() {
        assert_eq!(normalize_ip_bucket_key("::ffff:203.0.113.5"), "203.0.113.5");
        assert_eq!(
            normalize_ip_bucket_key("[::ffff:198.51.100.7]:54321"),
            "198.51.100.7"
        );
        assert_eq!(
            normalize_ip_bucket_key("2001:db8:abcd:12:9999:8888:7777:6666"),
            "2001:db8:abcd:12::/64"
        );
        assert_eq!(
            extract_query_param(Some("foo=1&apikey=sb_publishable_abc%2F1&bar=2"), "apikey")
                .as_deref(),
            Some("sb_publishable_abc/1")
        );

        let anon_payload = URL_SAFE_NO_PAD.encode(br#"{"role":"anon","ref":"demo"}"#);
        let empty_sig = format!("eyJhbGciOiJIUzI1NiJ9.{anon_payload}.");
        assert!(!jwt_claims_project_api_role(&empty_sig));

        let plugin = SupacloudCompatPlugin::new(&PluginConf::new()).unwrap();
        assert!(plugin.check_rate_bucket("ip:1".to_owned(), Duration::from_secs(60), 2));
        assert!(plugin.check_rate_bucket("ip:1".to_owned(), Duration::from_secs(60), 2));
        assert!(!plugin.check_rate_bucket("ip:1".to_owned(), Duration::from_secs(60), 2));
    }

    #[test]
    fn wechat_broker_paths_bypass_gotrue_fast_path_and_preserve_guards() {
        assert!(is_auth_wechat_broker_path("/auth/v1/wechat"));
        assert!(is_auth_wechat_broker_path("/auth/v1/wechat/miniprogram"));
        assert!(is_auth_wechat_broker_path("/auth/v1/wechat/mp"));
        assert!(is_auth_wechat_broker_path("/auth/v1/wechat/open"));
        assert!(!is_auth_wechat_broker_path("/auth/v1/token"));

        let pub_key = "sb_publishable_wechat_demo_key_123456";
        let expected_sha = hex::encode(Sha256::digest(pub_key.as_bytes()));
        assert_eq!(
            evaluate_edge_auth_v1_request_at(
                &Method::POST,
                "/auth/v1/wechat/miniprogram",
                &[pub_key],
                &[],
                true,
                false,
                Some(&expected_sha),
                None,
                1_000,
            ),
            EdgeAuthFastPathOutcome::NotApplicable
        );
    }
}
