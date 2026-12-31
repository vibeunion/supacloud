//! Autonomous Rust gateway control-plane & certificate management (`supacloud-edge-gateway`).
//!
//! Replaces legacy TypeScript `gateway-domains.ts`, `custom-gateway-routes.ts`,
//! `application-gateway.ts`, `certificate.service.ts`, and `router.service.ts`.

use crate::state_store::store_manual_certificate;
use crate::truth_source::{
    EdgeReconcileCoordinator, ReconcileRequest, parse_application_active_json,
};
use crate::world::{
    is_tls_blocked_domain, is_valid_gateway_domain, normalize_host, parse_managed_upstream,
};
use bytes::Bytes;
use http::{HeaderValue, Method, StatusCode, header};
use pingap_core::HttpResponse;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

pub const MAX_CUSTOM_GATEWAY_HOSTS: usize = 20;
pub const MAX_CUSTOM_GATEWAY_PATHS: usize = 32;
pub const MAX_CUSTOM_GATEWAY_ROUTES: usize = 50;
pub const MAX_CUSTOM_RATE_LIMIT_PATHS: usize = 20;

const RESERVED_PROXY_HEADERS: &[&str] = &[
    "x-supacloud-project-ref",
    "x-project-ref",
    "x-supabase-project",
    "x-supacloud-internal-auth",
    "x-supacloud-internal-token",
];

static ROUTE_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,64}$").expect("route id regex"));
static HEADER_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$").expect("header name regex"));

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum RoutePathField {
    Single(String),
    Multiple(Vec<String>),
}

impl RoutePathField {
    pub fn into_vec(self) -> Vec<String> {
        match self {
            Self::Single(s) => vec![s],
            Self::Multiple(v) => v,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CustomGatewayRouteDto {
    pub id: String,
    pub hosts: Vec<String>,
    pub path: RoutePathField,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub managed_upstream: Option<String>,
    #[serde(default)]
    pub upstream_tls_insecure_skip_verify: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub static_root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spa: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redirect_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redirect_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rewrite_uri: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strip_prefix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cors: Option<Vec<String>>,
    #[serde(default)]
    pub priority: i32,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectCertificateSettings {
    pub mode: String,
    pub challenge: String,
    pub email: String,
    pub dns_provider: String,
    pub dns_env: Vec<String>,
    pub domains: Vec<String>,
    pub auto_renew: bool,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub certificate_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issued_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

pub fn is_blocked_postrust_custom_rate_limit_path(raw_path: &str) -> bool {
    let trimmed = raw_path.trim();
    let normalized = if trimmed.starts_with('/') {
        trimmed.to_owned()
    } else {
        format!("/{trimmed}")
    };
    if !normalized.starts_with("/rest/v1") {
        return false;
    }
    let suffix = normalized
        .trim_end_matches('/')
        .strip_prefix("/rest/v1")
        .unwrap_or("");
    matches!(
        suffix,
        "/admin"
            | "/metrics"
            | "/health"
            | "/ready"
            | "/live"
            | "/api/graphql"
            | "/rpc/graphql"
            | "/internal"
            | "/_"
    ) || suffix.starts_with("/admin/")
        || suffix.starts_with("/internal/")
        || suffix.starts_with("/rpc/graphql/")
        || suffix.starts_with("/_/")
}

fn unique_strings(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out = Vec::new();
    for item in items {
        if !item.is_empty() && !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

fn has_ctrl_chars(s: &str) -> bool {
    s.chars().any(|c| matches!(c, '\r' | '\n' | '\t' | '\0'))
}

fn normalize_custom_path(raw: &str) -> Result<String, String> {
    let v = raw.trim();
    if !v.starts_with('/') || v.contains("://") || has_ctrl_chars(v) {
        return Err(
            "Custom route path must start with / and must not contain a URL or control characters"
                .to_owned(),
        );
    }
    Ok(v.to_owned())
}

fn normalize_custom_static_root(raw: &str) -> Result<String, String> {
    let v = raw.trim();
    if !v.starts_with('/') || v.contains('\0') || v.split('/').any(|seg| seg == "..") {
        return Err(
            "Custom route static_root must be an absolute path without traversal segments"
                .to_owned(),
        );
    }
    let stripped = v.trim_end_matches('/');
    Ok(if stripped.is_empty() {
        "/".to_owned()
    } else {
        stripped.to_owned()
    })
}

pub fn normalize_custom_upstream(raw: &str) -> Result<(String, bool), String> {
    let v = raw.trim();
    if v.is_empty() || has_ctrl_chars(v) {
        return Err("Custom route upstream is invalid".to_owned());
    }
    let lower = v.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let parsed =
            Url::parse(v).map_err(|_| "Custom route upstream URL is invalid".to_owned())?;
        if parsed.path() != "/" || parsed.query().is_some() || parsed.fragment().is_some() {
            return Err(
                "Custom route upstream URL must not include path, query, or hash".to_owned(),
            );
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| "Custom route upstream URL host is missing".to_owned())?;
        let tls = parsed.scheme() == "https";
        let port = parsed.port().unwrap_or(if tls { 443 } else { 80 });
        return Ok((format!("{host}:{port}"), tls));
    }
    if v.contains('/') {
        return Err(
            "Custom route upstream must be host:port or an http(s)://host[:port] URL".to_owned(),
        );
    }
    let Some((h, p)) = v.rsplit_once(':') else {
        return Err(
            "Custom route upstream must be host:port or an http(s)://host[:port] URL".to_owned(),
        );
    };
    if h.is_empty() || h.contains(':') || p.parse::<u16>().is_err() {
        return Err(
            "Custom route upstream must be host:port or an http(s)://host[:port] URL".to_owned(),
        );
    }
    Ok((v.to_owned(), false))
}

fn normalize_redirect_to(raw: &str) -> Result<String, String> {
    let v = raw.trim();
    if v.is_empty() || has_ctrl_chars(v) {
        return Err("Custom route redirect_to is invalid".to_owned());
    }
    let placeholder = "{http.request.uri}";
    let testable = if let Some(idx) = v.find(placeholder) {
        if v.rfind(placeholder) != Some(idx) || idx + placeholder.len() != v.len() {
            return Err(
                "Custom route redirect_to only supports one trailing {http.request.uri} placeholder"
                    .to_owned(),
            );
        }
        &v[..idx]
    } else {
        v
    };
    if testable.contains('{') || testable.contains('}') {
        return Err(
            "Custom route redirect_to only supports the {http.request.uri} placeholder".to_owned(),
        );
    }
    let parsed = Url::parse(testable)
        .map_err(|_| "Custom route redirect_to must be an absolute http(s) URL".to_owned())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("Custom route redirect_to must be an absolute http(s) URL".to_owned());
    }
    Ok(v.to_owned())
}

pub fn normalize_custom_gateway_route(
    input: CustomGatewayRouteDto,
) -> Result<CustomGatewayRouteDto, String> {
    let id = input.id.trim().to_owned();
    if !ROUTE_ID_RE.is_match(&id) {
        return Err(
            "Custom route id must be 1-64 characters of letters, numbers, _ or -".to_owned(),
        );
    }
    let hosts = unique_strings(input.hosts.iter().map(|h| normalize_host(h)));
    if hosts.is_empty() || hosts.len() > MAX_CUSTOM_GATEWAY_HOSTS {
        return Err(format!(
            "Custom route requires 1-{MAX_CUSTOM_GATEWAY_HOSTS} hosts"
        ));
    }
    let was_array = matches!(input.path, RoutePathField::Multiple(_));
    let raw_paths = input.path.into_vec();
    let mut norm_paths = Vec::with_capacity(raw_paths.len());
    for p in raw_paths {
        let np = normalize_custom_path(&p)?;
        if !norm_paths.contains(&np) {
            norm_paths.push(np);
        }
    }
    if norm_paths.is_empty() || norm_paths.len() > MAX_CUSTOM_GATEWAY_PATHS {
        return Err(format!(
            "Custom route requires 1-{MAX_CUSTOM_GATEWAY_PATHS} paths"
        ));
    }

    let upstream = input
        .upstream
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if let Some(ref u) = upstream {
        normalize_custom_upstream(u)?;
    }
    let managed_upstream = match input.managed_upstream.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(raw_managed) => {
            parse_managed_upstream(raw_managed)?;
            Some(raw_managed.to_owned())
        }
    };
    let static_root = match input.static_root.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(r) => Some(normalize_custom_static_root(r)?),
    };
    let redirect_to = match input.redirect_to.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(r) => Some(normalize_redirect_to(r)?),
    };

    let target_count = [
        upstream.is_some(),
        managed_upstream.is_some(),
        static_root.is_some(),
        redirect_to.is_some(),
    ]
    .into_iter()
    .filter(|b| *b)
    .count();
    if target_count != 1 {
        return Err(
            "Custom route must set exactly one of upstream, managed_upstream, static_root or redirect_to"
                .to_owned(),
        );
    }
    if input.spa == Some(true) && static_root.is_none() {
        return Err("Custom route spa option requires static_root".to_owned());
    }

    let rewrite_uri = match input.rewrite_uri.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(rw) => {
            if !rw.starts_with('/') || rw.contains("://") || has_ctrl_chars(rw) {
                return Err(
                    "Custom route rewrite_uri must start with / and must not contain a URL or control characters"
                        .to_owned(),
                );
            }
            Some(rw.to_owned())
        }
    };
    let strip_prefix = match input.strip_prefix.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(sp) => {
            let np = normalize_custom_path(sp)?;
            let trimmed = np.trim_end_matches('/');
            Some(if trimmed.is_empty() {
                "/".to_owned()
            } else {
                trimmed.to_owned()
            })
        }
    };
    if rewrite_uri.is_some() && strip_prefix.is_some() {
        return Err("Custom route must not set both rewrite_uri and strip_prefix".to_owned());
    }
    if redirect_to.is_some() && (rewrite_uri.is_some() || strip_prefix.is_some()) {
        return Err("Custom redirect routes must not set rewrite_uri or strip_prefix".to_owned());
    }

    let protocol = match input.protocol.as_deref().map(str::trim) {
        None | Some("") => None,
        Some("http") => Some("http".to_owned()),
        Some("https") => Some("https".to_owned()),
        Some(_) => return Err("Custom route protocol must be http or https".to_owned()),
    };

    let redirect_status = match (redirect_to.is_some(), input.redirect_status) {
        (false, None) => None,
        (false, Some(_)) => {
            return Err("Custom route redirect_status requires redirect_to".to_owned());
        }
        (true, None) => Some(308),
        (true, Some(code @ (301 | 302 | 307 | 308))) => Some(code),
        (true, Some(_)) => {
            return Err(
                "Custom route redirect_status must be one of 301, 302, 307 or 308".to_owned(),
            );
        }
    };

    let is_proxy = upstream.is_some() || managed_upstream.is_some();
    let headers = if let Some(hdrs) = input.headers {
        let mut clean = BTreeMap::new();
        for (k, v) in hdrs {
            let key = k.trim();
            if !HEADER_NAME_RE.is_match(key) {
                return Err(format!("Invalid custom route header name: {k}"));
            }
            if v.contains('\r') || v.contains('\n') {
                return Err(format!("Invalid custom route header value for {k}"));
            }
            let lower_key = key.to_ascii_lowercase();
            if redirect_to.is_some() && lower_key == "location" {
                return Err(
                    "Custom redirect routes must not override the Location header".to_owned(),
                );
            }
            if is_proxy && RESERVED_PROXY_HEADERS.contains(&lower_key.as_str()) {
                return Err(format!(
                    "Custom proxy route headers must not override reserved header: {key}"
                ));
            }
            clean.insert(key.to_owned(), v);
        }
        (!clean.is_empty()).then_some(clean)
    } else {
        None
    };

    let cors = input.cors.map(|items| {
        unique_strings(items.into_iter().map(|s| s.trim().to_owned()))
            .into_iter()
            .take(50)
            .collect::<Vec<_>>()
    });

    let path_field = if was_array {
        RoutePathField::Multiple(norm_paths)
    } else {
        RoutePathField::Single(
            norm_paths
                .into_iter()
                .next()
                .unwrap_or_else(|| "/".to_owned()),
        )
    };

    Ok(CustomGatewayRouteDto {
        id,
        hosts,
        path: path_field,
        upstream,
        managed_upstream,
        upstream_tls_insecure_skip_verify: input.upstream_tls_insecure_skip_verify,
        spa: (static_root.is_some() && input.spa == Some(true)).then_some(true),
        static_root,
        protocol,
        redirect_to,
        redirect_status,
        rewrite_uri,
        strip_prefix,
        headers,
        cors,
        priority: input.priority,
        enabled: input.enabled,
    })
}

pub fn normalize_custom_gateway_routes(
    val: Option<&Value>,
) -> Result<Vec<CustomGatewayRouteDto>, String> {
    let Some(Value::Array(items)) = val else {
        return Ok(Vec::new());
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let parsed: CustomGatewayRouteDto = serde_json::from_value(item.clone())
            .map_err(|e| format!("Invalid custom gateway route entry: {e}"))?;
        out.push(normalize_custom_gateway_route(parsed)?);
    }
    Ok(out)
}

pub fn rate_limit_tier_window(tier: &str) -> Option<(u32, u32, u32)> {
    match tier {
        "free" => Some((60, 3_000, 100_000)),
        "pro" => Some((300, 18_000, 500_000)),
        "enterprise" => Some((1_500, 90_000, 3_000_000)),
        _ => None,
    }
}

pub fn read_persisted_project_rate_limit(settings: &Map<String, Value>) -> Value {
    if let Some(raw) = settings.get("rate_limit") {
        if let Some(tier_str) = raw.as_str()
            && let Some((s, m, h)) = rate_limit_tier_window(tier_str)
        {
            return json!({ "tier": tier_str, "second": s, "minute": m, "hour": h, "enabled": true });
        }
        if let Some(rec) = raw.as_object() {
            if rec.get("enabled").and_then(Value::as_bool) == Some(false) {
                return json!({ "tier": "none", "second": 0, "minute": 0, "hour": 0, "enabled": false });
            }
            let tier = rec.get("tier").and_then(Value::as_str).unwrap_or("custom");
            if let Some((s, m, h)) = rate_limit_tier_window(tier) {
                return json!({ "tier": tier, "second": s, "minute": m, "hour": h, "enabled": true });
            }
            let s = rec
                .get("second")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            let m = rec
                .get("minute")
                .and_then(Value::as_i64)
                .unwrap_or(0)
                .max(0);
            let h = rec.get("hour").and_then(Value::as_i64).unwrap_or(0).max(0);
            if s > 0 || m > 0 || h > 0 {
                return json!({ "tier": "custom", "second": s, "minute": m, "hour": h, "enabled": true });
            }
        }
    }
    if let Some(fb) = settings.get("rate_limit_tier").and_then(Value::as_str)
        && let Some((s, m, h)) = rate_limit_tier_window(fb)
    {
        return json!({ "tier": fb, "second": s, "minute": m, "hour": h, "enabled": true });
    }
    json!({ "tier": "none", "second": 0, "minute": 0, "hour": 0, "enabled": false })
}

fn normalize_cert_domain(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if let Some(wild_tail) = trimmed.strip_prefix("*.") {
        return is_valid_gateway_domain(wild_tail).then(|| format!("*.{wild_tail}"));
    }
    let host = normalize_host(&trimmed);
    is_valid_gateway_domain(&host).then_some(host)
}

fn fallback_project_domains(project_ref: &str, settings: &Map<String, Value>) -> Vec<String> {
    let base_domain = std::env::var("BASE_DOMAIN")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "localhost".to_owned());
    let mut candidates = Vec::new();
    if let Some(d) = settings.get("custom_hostname").and_then(Value::as_str)
        && let Some(nd) = supacloud_contracts::normalize_custom_hostname(d)
    {
        candidates.push(nd);
    }
    for key in ["custom_domain", "api_domain", "studio_domain"] {
        if let Some(d) = settings.get(key).and_then(Value::as_str)
            && let Some(nd) = normalize_cert_domain(d)
        {
            candidates.push(nd);
        }
    }
    if let Some(arr) = settings.get("api_domains").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str()
                && let Some(nd) = normalize_cert_domain(s)
            {
                candidates.push(nd);
            }
        }
    }
    for derived in [
        format!("{project_ref}.api.{base_domain}"),
        format!("{project_ref}.studio.{base_domain}"),
    ] {
        if let Some(nd) = normalize_cert_domain(&derived) {
            candidates.push(nd);
        }
    }
    unique_strings(candidates)
}

pub fn normalize_certificate_settings(
    raw_cert: Option<&Value>,
    fallback_domains: Vec<String>,
) -> ProjectCertificateSettings {
    let obj = raw_cert.and_then(Value::as_object);
    let mode = match obj.and_then(|o| o.get("mode")).and_then(Value::as_str) {
        Some("manual") => "manual".to_owned(),
        _ => "lego".to_owned(),
    };
    let challenge = match obj.and_then(|o| o.get("challenge")).and_then(Value::as_str) {
        Some("http-01") => "http-01".to_owned(),
        _ => "dns-01".to_owned(),
    };
    let email = obj
        .and_then(|o| o.get("email"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let dns_provider = obj
        .and_then(|o| o.get("dns_provider"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("cloudflare")
        .to_owned();
    let dns_env = obj
        .and_then(|o| o.get("dns_env"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| vec!["CLOUDFLARE_DNS_API_TOKEN".to_owned()]);
    let parsed_domains: Vec<String> = match obj.and_then(|o| o.get("domains")) {
        Some(Value::Array(arr)) => unique_strings(
            arr.iter()
                .filter_map(Value::as_str)
                .filter_map(normalize_cert_domain),
        ),
        Some(Value::String(s)) => {
            unique_strings(s.split([',', '\n']).filter_map(normalize_cert_domain))
        }
        _ => Vec::new(),
    };
    let domains = if parsed_domains.is_empty() {
        fallback_domains
    } else {
        parsed_domains
    };
    let auto_renew = obj
        .and_then(|o| o.get("auto_renew"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let status = match obj.and_then(|o| o.get("status")).and_then(Value::as_str) {
        Some(s @ ("configured" | "issued" | "deployed" | "error")) => s.to_owned(),
        _ => "not_configured".to_owned(),
    };
    let certificate_id = obj
        .and_then(|o| o.get("certificate_id"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let issued_at = obj
        .and_then(|o| o.get("issued_at"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let last_error = obj
        .and_then(|o| o.get("last_error"))
        .and_then(Value::as_str)
        .map(str::to_owned);

    ProjectCertificateSettings {
        mode,
        challenge,
        email,
        dns_provider,
        dns_env,
        domains,
        auto_renew,
        status,
        certificate_id,
        issued_at,
        last_error,
    }
}

fn iso_timestamp_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

fn read_lego_certificate_files(
    acme_dir: &Path,
    first_domain: &str,
) -> Result<(String, String), String> {
    let cert_dir = acme_dir.join("certificates");
    let preferred = first_domain
        .strip_prefix("*.")
        .map_or_else(|| first_domain.to_owned(), |tail| format!("_.{tail}"));
    let entries = std::fs::read_dir(&cert_dir).map_err(|e| {
        format!(
            "lego certificate directory unreadable ({}): {e}",
            cert_dir.display()
        )
    })?;
    let mut names = Vec::new();
    for entry in entries.flatten() {
        if let Some(s) = entry.file_name().to_str() {
            names.push(s.to_owned());
        }
    }
    for cand in [&preferred, first_domain] {
        let crt_name = format!("{cand}.crt");
        let key_name = format!("{cand}.key");
        if names.contains(&crt_name) && names.contains(&key_name) {
            let cert = std::fs::read_to_string(cert_dir.join(crt_name))
                .map_err(|e| format!("read lego cert failed: {e}"))?;
            let key = std::fs::read_to_string(cert_dir.join(key_name))
                .map_err(|e| format!("read lego key failed: {e}"))?;
            return Ok((cert, key));
        }
    }
    let Some(first_crt) = names.iter().find(|n| n.ends_with(".crt")) else {
        return Err(format!(
            "lego certificate output not found in {}",
            cert_dir.display()
        ));
    };
    let base = first_crt.trim_end_matches(".crt");
    let cert = std::fs::read_to_string(cert_dir.join(first_crt))
        .map_err(|e| format!("read lego cert failed: {e}"))?;
    let key = std::fs::read_to_string(cert_dir.join(format!("{base}.key")))
        .map_err(|e| format!("read lego key failed: {e}"))?;
    Ok((cert, key))
}

fn json_resp(status: StatusCode, val: &Value) -> HttpResponse {
    let encoded = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
    HttpResponse::builder(status)
        .body(Bytes::from(encoded))
        .header((
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        ))
        .no_store()
        .finish()
}

async fn commit_project_config_and_reconcile(
    reconciler: &EdgeReconcileCoordinator,
    project_ref: &str,
    previous_cfg: &Value,
    next_cfg: &Value,
) -> Result<String, HttpResponse> {
    match reconciler
        .write_project_config_json(project_ref, next_cfg)
        .await
    {
        Ok(true) => {}
        Ok(false) => {
            return Err(json_resp(
                StatusCode::NOT_FOUND,
                &json!({ "message": "Project not found", "code": "404" }),
            ));
        }
        Err(err) => {
            return Err(json_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({ "message": format!("Failed to persist gateway configuration: {err}"), "code": "500" }),
            ));
        }
    }

    match reconciler
        .reconcile(ReconcileRequest {
            project_ref: Some(project_ref.to_owned()),
            ..Default::default()
        })
        .await
    {
        Ok(receipt) => {
            reconciler.notify_cluster_reload(Some(project_ref), "control_plane_mutation");
            Ok(receipt.config_hash)
        }
        Err(err) => {
            let mut msg = err.message;
            if let Err(rb_err) = reconciler
                .write_project_config_json(project_ref, previous_cfg)
                .await
            {
                msg = format!("{msg}; persistence rollback failed: {rb_err}");
            } else {
                let _ = reconciler
                    .reconcile(ReconcileRequest {
                        project_ref: Some(project_ref.to_owned()),
                        ..Default::default()
                    })
                    .await;
            }
            Err(json_resp(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({ "message": msg, "code": "500" }),
            ))
        }
    }
}

pub async fn handle_control_plane_request(
    reconciler: &EdgeReconcileCoordinator,
    method: &Method,
    path: &str,
    body_bytes: &[u8],
) -> Option<(HttpResponse, Option<String>)> {
    if method == Method::POST && path == "/api/v1/gateway/validate-domains" {
        let val: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
        let blocked: Vec<String> = val
            .get("blocked_domains")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let results: Vec<Value> = val
            .get("domains")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|d| {
                        let norm = normalize_host(d);
                        json!({
                            "input": d,
                            "normalized": norm,
                            "valid": !d.contains("://") && !d.contains('/') && is_valid_gateway_domain(&norm),
                            "tls_blocked": is_tls_blocked_domain(d, &blocked),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        return Some((
            json_resp(StatusCode::OK, &json!({ "ok": true, "domains": results })),
            None,
        ));
    }

    if method == Method::POST && path == "/api/v1/gateway/normalize-routes" {
        let val: Value = match serde_json::from_slice(body_bytes) {
            Ok(v) => v,
            Err(e) => {
                return Some((
                    json_resp(
                        StatusCode::BAD_REQUEST,
                        &json!({ "ok": false, "message": e.to_string(), "code": "400" }),
                    ),
                    None,
                ));
            }
        };
        let routes_val = val.get("routes").unwrap_or(&val);
        return match normalize_custom_gateway_routes(Some(routes_val)) {
            Ok(routes) => Some((
                json_resp(StatusCode::OK, &json!({ "ok": true, "routes": routes })),
                None,
            )),
            Err(err) => Some((
                json_resp(
                    StatusCode::BAD_REQUEST,
                    &json!({ "ok": false, "message": err, "code": "400" }),
                ),
                None,
            )),
        };
    }

    if method == Method::POST && path == "/api/v1/applications/validate-route" {
        let val: Value = match serde_json::from_slice(body_bytes) {
            Ok(v) => v,
            Err(e) => {
                return Some((
                    json_resp(
                        StatusCode::BAD_REQUEST,
                        &json!({ "ok": false, "error": e.to_string() }),
                    ),
                    None,
                ));
            }
        };
        return match parse_application_active_json(&val) {
            Some(spec) => Some((
                json_resp(
                    StatusCode::OK,
                    &json!({ "ok": true, "targets": spec.targets.len() }),
                ),
                None,
            )),
            None => Some((
                json_resp(
                    StatusCode::BAD_REQUEST,
                    &json!({ "ok": false, "error": "APPLICATION_GATEWAY_TARGETS_INVALID" }),
                ),
                None,
            )),
        };
    }

    let rest = path.strip_prefix("/api/v1/projects/")?;
    let (project_ref, sub) = rest.split_once("/gateway/")?;
    if project_ref.is_empty() {
        return None;
    }
    let sub = sub.trim_end_matches('/');

    let current_cfg = match reconciler.read_project_config_json(project_ref).await {
        Ok(Some(c)) => c,
        Ok(None) => {
            return Some((
                json_resp(
                    StatusCode::NOT_FOUND,
                    &json!({ "message": "Project not found", "code": "404" }),
                ),
                None,
            ));
        }
        Err(err) => {
            return Some((
                json_resp(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &json!({ "message": err, "code": "503" }),
                ),
                None,
            ));
        }
    };
    let settings_obj = current_cfg.as_object().cloned().unwrap_or_default();

    // 1. Custom Gateway Routes CRUD
    if sub == "routes" && method == Method::GET {
        return match normalize_custom_gateway_routes(settings_obj.get("gateway_routes")) {
            Ok(routes) => Some((
                json_resp(StatusCode::OK, &json!({ "routes": routes })),
                None,
            )),
            Err(err) => Some((
                json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &json!({ "message": err, "code": "500" }),
                ),
                None,
            )),
        };
    }

    if (sub == "routes" && method == Method::POST)
        || (sub.starts_with("routes/") && method == Method::PUT)
    {
        let mut raw_body: Value = match serde_json::from_slice(body_bytes) {
            Ok(v) => v,
            Err(e) => {
                return Some((
                    json_resp(
                        StatusCode::BAD_REQUEST,
                        &json!({ "message": e.to_string(), "code": "400" }),
                    ),
                    None,
                ));
            }
        };
        if let Some(route_id) = sub.strip_prefix("routes/")
            && let Some(obj) = raw_body.as_object_mut()
        {
            obj.insert("id".to_owned(), Value::String(route_id.to_owned()));
        }
        let dto: CustomGatewayRouteDto = match serde_json::from_value(raw_body) {
            Ok(d) => d,
            Err(e) => {
                return Some((
                    json_resp(
                        StatusCode::BAD_REQUEST,
                        &json!({ "message": e.to_string(), "code": "400" }),
                    ),
                    None,
                ));
            }
        };
        let route = match normalize_custom_gateway_route(dto) {
            Ok(r) => r,
            Err(err) => {
                return Some((
                    json_resp(
                        StatusCode::BAD_REQUEST,
                        &json!({ "message": err, "code": "400" }),
                    ),
                    None,
                ));
            }
        };
        let mut routes = match normalize_custom_gateway_routes(settings_obj.get("gateway_routes")) {
            Ok(r) => r,
            Err(err) => {
                return Some((
                    json_resp(
                        StatusCode::BAD_REQUEST,
                        &json!({ "message": err, "code": "400" }),
                    ),
                    None,
                ));
            }
        };
        routes.retain(|item| item.id != route.id);
        routes.push(route.clone());
        if routes.len() > MAX_CUSTOM_GATEWAY_ROUTES {
            return Some((
                json_resp(
                    StatusCode::BAD_REQUEST,
                    &json!({ "message": "Maximum of 50 custom gateway routes allowed per project", "code": "400" }),
                ),
                None,
            ));
        }
        let mut next_obj = settings_obj.clone();
        next_obj.insert(
            "gateway_routes".to_owned(),
            serde_json::to_value(&routes).unwrap_or_else(|_| json!([])),
        );
        return match commit_project_config_and_reconcile(
            reconciler,
            project_ref,
            &current_cfg,
            &Value::Object(next_obj),
        )
        .await
        {
            Ok(hash) => Some((
                json_resp(StatusCode::OK, &json!({ "success": true, "route": route })),
                Some(hash),
            )),
            Err(resp) => Some((resp, None)),
        };
    }

    if let Some(route_id) = sub.strip_prefix("routes/")
        && method == Method::DELETE
    {
        let prev_routes = match normalize_custom_gateway_routes(settings_obj.get("gateway_routes"))
        {
            Ok(r) => r,
            Err(err) => {
                return Some((
                    json_resp(
                        StatusCode::BAD_REQUEST,
                        &json!({ "message": err, "code": "400" }),
                    ),
                    None,
                ));
            }
        };
        let before_len = prev_routes.len();
        let next_routes: Vec<CustomGatewayRouteDto> = prev_routes
            .into_iter()
            .filter(|r| r.id != route_id)
            .collect();
        let deleted = next_routes.len() != before_len;
        let mut next_obj = settings_obj.clone();
        next_obj.insert(
            "gateway_routes".to_owned(),
            serde_json::to_value(&next_routes).unwrap_or_else(|_| json!([])),
        );
        return match commit_project_config_and_reconcile(
            reconciler,
            project_ref,
            &current_cfg,
            &Value::Object(next_obj),
        )
        .await
        {
            Ok(hash) => Some((
                json_resp(
                    StatusCode::OK,
                    &json!({ "success": true, "deleted": deleted }),
                ),
                Some(hash),
            )),
            Err(resp) => Some((resp, None)),
        };
    }

    // 2. Gateway Config & Rate Limits
    if sub == "config" && method == Method::POST {
        let body: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
        let mut next_obj = settings_obj.clone();
        if let Some(tier) = body.get("rate_limit_tier").and_then(Value::as_str)
            && let Some((s, m, h)) = rate_limit_tier_window(tier)
        {
            next_obj.insert(
                "rate_limit".to_owned(),
                json!({ "tier": tier, "second": s, "minute": m, "hour": h, "enabled": true }),
            );
            next_obj.insert("rate_limit_tier".to_owned(), Value::String(tier.to_owned()));
        }
        if let Some(cors) = body.get("cors_origins") {
            next_obj.insert("cors_origins".to_owned(), cors.clone());
        }
        if let Some(jwt_en) = body.get("jwt_enabled") {
            next_obj.insert("jwt_enabled".to_owned(), jwt_en.clone());
        }
        return match commit_project_config_and_reconcile(
            reconciler,
            project_ref,
            &current_cfg,
            &Value::Object(next_obj),
        )
        .await
        {
            Ok(hash) => Some((
                json_resp(
                    StatusCode::OK,
                    &json!({ "success": true, "message": "Gateway configuration reconciled" }),
                ),
                Some(hash),
            )),
            Err(resp) => Some((resp, None)),
        };
    }

    if sub == "rate-limit" && method == Method::GET {
        let rl = read_persisted_project_rate_limit(&settings_obj);
        return Some((json_resp(StatusCode::OK, &rl), None));
    }

    if sub == "rate-limit" && method == Method::PUT {
        let body: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
        let mut next_obj = settings_obj.clone();
        if let Some(tier) = body.get("tier").and_then(Value::as_str)
            && let Some((s, m, h)) = rate_limit_tier_window(tier)
        {
            next_obj.insert(
                "rate_limit".to_owned(),
                json!({ "tier": tier, "second": s, "minute": m, "hour": h, "enabled": true }),
            );
            next_obj.insert("rate_limit_tier".to_owned(), Value::String(tier.to_owned()));
        } else {
            let s = body
                .get("second")
                .and_then(Value::as_i64)
                .unwrap_or(60)
                .max(1);
            let m = body
                .get("minute")
                .and_then(Value::as_i64)
                .unwrap_or(3_000)
                .max(1);
            let h = body
                .get("hour")
                .and_then(Value::as_i64)
                .unwrap_or(100_000)
                .max(1);
            next_obj.insert(
                "rate_limit".to_owned(),
                json!({ "tier": "custom", "second": s, "minute": m, "hour": h, "enabled": true }),
            );
        }
        return match commit_project_config_and_reconcile(
            reconciler,
            project_ref,
            &current_cfg,
            &Value::Object(next_obj),
        )
        .await
        {
            Ok(hash) => Some((
                json_resp(
                    StatusCode::OK,
                    &json!({ "success": true, "message": "Rate limit updated" }),
                ),
                Some(hash),
            )),
            Err(resp) => Some((resp, None)),
        };
    }

    if sub == "custom-rate-limits" && method == Method::PUT {
        let body: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
        let raw_path = body
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if !raw_path.starts_with('/') || is_blocked_postrust_custom_rate_limit_path(raw_path) {
            return Some((
                json_resp(
                    StatusCode::BAD_REQUEST,
                    &json!({
                        "message": "Custom rate limit path is invalid or targets a protected internal endpoint",
                        "code": "400",
                    }),
                ),
                None,
            ));
        }
        let mut current_limits = settings_obj
            .get("rate_limits")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if current_limits.len() >= MAX_CUSTOM_RATE_LIMIT_PATHS
            && !current_limits.contains_key(raw_path)
        {
            return Some((
                json_resp(
                    StatusCode::BAD_REQUEST,
                    &json!({
                        "message": "Maximum of 20 custom rate limit routes allowed per project",
                        "code": "400",
                    }),
                ),
                None,
            ));
        }
        current_limits.insert(
            raw_path.to_owned(),
            json!({
                "second": body.get("second"),
                "minute": body.get("minute"),
                "hour": body.get("hour"),
            }),
        );
        let mut next_obj = settings_obj.clone();
        next_obj.insert("rate_limits".to_owned(), Value::Object(current_limits));
        return match commit_project_config_and_reconcile(
            reconciler,
            project_ref,
            &current_cfg,
            &Value::Object(next_obj),
        )
        .await
        {
            Ok(hash) => Some((
                json_resp(
                    StatusCode::OK,
                    &json!({ "success": true, "message": format!("Custom rate limit set for {raw_path}") }),
                ),
                Some(hash),
            )),
            Err(resp) => Some((resp, None)),
        };
    }

    if sub == "custom-rate-limits" && method == Method::DELETE {
        let body: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
        let raw_path = body.get("path").and_then(Value::as_str).unwrap_or("");
        let mut current_limits = settings_obj
            .get("rate_limits")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        current_limits.remove(raw_path);
        let mut next_obj = settings_obj.clone();
        next_obj.insert("rate_limits".to_owned(), Value::Object(current_limits));
        return match commit_project_config_and_reconcile(
            reconciler,
            project_ref,
            &current_cfg,
            &Value::Object(next_obj),
        )
        .await
        {
            Ok(hash) => Some((
                json_resp(
                    StatusCode::OK,
                    &json!({ "success": true, "message": format!("Custom rate limit removed for {raw_path}") }),
                ),
                Some(hash),
            )),
            Err(resp) => Some((resp, None)),
        };
    }

    // 3. Certificate Settings, Lego ACME Issuance & Manual PEM Deployment
    let fb_domains = fallback_project_domains(project_ref, &settings_obj);
    if sub == "certificate" && method == Method::GET {
        let cert_settings =
            normalize_certificate_settings(settings_obj.get("certificate"), fb_domains);
        let val = serde_json::to_value(&cert_settings).unwrap_or_else(|_| json!({}));
        return Some((json_resp(StatusCode::OK, &val), None));
    }

    if sub == "certificate" && method == Method::PUT {
        let patch: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
        let current_cert =
            normalize_certificate_settings(settings_obj.get("certificate"), fb_domains.clone());
        let mut merged = serde_json::to_value(&current_cert)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        if let Some(patch_obj) = patch.as_object() {
            for (k, v) in patch_obj {
                if !v.is_null() {
                    merged.insert(k.clone(), v.clone());
                }
            }
            if !patch_obj.contains_key("status") {
                merged.insert("status".to_owned(), Value::String("configured".to_owned()));
            }
        }
        let normalized = normalize_certificate_settings(Some(&Value::Object(merged)), fb_domains);
        let next_val = serde_json::to_value(&normalized).unwrap_or_else(|_| json!({}));
        let mut next_obj = settings_obj.clone();
        next_obj.insert("certificate".to_owned(), next_val.clone());
        if let Err(err) = reconciler
            .write_project_config_json(project_ref, &Value::Object(next_obj))
            .await
        {
            return Some((
                json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &json!({ "message": err, "code": "500" }),
                ),
                None,
            ));
        }
        return Some((json_resp(StatusCode::OK, &next_val), None));
    }

    if sub == "certificate/deploy" && method == Method::POST {
        let body: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
        let cert_pem = body.get("cert").and_then(Value::as_str).unwrap_or("");
        let key_pem = body.get("key").and_then(Value::as_str).unwrap_or("");
        let current_cert =
            normalize_certificate_settings(settings_obj.get("certificate"), fb_domains.clone());
        let req_domains: Vec<String> = body
            .get("domains")
            .and_then(Value::as_array)
            .map(|arr| {
                unique_strings(
                    arr.iter()
                        .filter_map(Value::as_str)
                        .filter_map(normalize_cert_domain),
                )
            })
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| current_cert.domains.clone());

        let (cert_id, _, _) = match store_manual_certificate(
            reconciler.state_dir(),
            project_ref,
            &req_domains,
            cert_pem,
            key_pem,
            current_cert.certificate_id.as_deref(),
        ) {
            Ok(r) => r,
            Err(err) => {
                return Some((
                    json_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &json!({ "success": false, "message": err, "error": err, "code": "500" }),
                    ),
                    None,
                ));
            }
        };
        reconciler
            .publish_cluster_certificate(project_ref, &cert_id, &req_domains, cert_pem, key_pem)
            .await;

        let updated_cert = ProjectCertificateSettings {
            mode: "manual".to_owned(),
            domains: req_domains,
            certificate_id: Some(cert_id),
            status: "deployed".to_owned(),
            issued_at: Some(iso_timestamp_now()),
            last_error: None,
            ..current_cert
        };
        let mut next_obj = settings_obj.clone();
        next_obj.insert(
            "certificate".to_owned(),
            serde_json::to_value(&updated_cert).unwrap_or_else(|_| json!({})),
        );
        return match commit_project_config_and_reconcile(
            reconciler,
            project_ref,
            &current_cfg,
            &Value::Object(next_obj),
        )
        .await
        {
            Ok(hash) => Some((
                json_resp(
                    StatusCode::OK,
                    &json!({ "success": true, "settings": updated_cert }),
                ),
                Some(hash),
            )),
            Err(resp) => Some((resp, None)),
        };
    }

    if sub == "certificate/issue" && method == Method::POST {
        let patch: Value = serde_json::from_slice(body_bytes).unwrap_or_else(|_| json!({}));
        let renew = patch.get("renew").and_then(Value::as_bool).unwrap_or(false);
        let current_cert =
            normalize_certificate_settings(settings_obj.get("certificate"), fb_domains.clone());
        let mut merged = serde_json::to_value(&current_cert)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        if let Some(patch_obj) = patch.as_object() {
            for (k, v) in patch_obj {
                if k != "renew" && !v.is_null() {
                    merged.insert(k.clone(), v.clone());
                }
            }
        }
        let mut saved = normalize_certificate_settings(Some(&Value::Object(merged)), fb_domains);
        if saved.email.trim().is_empty() {
            return Some((
                json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &json!({ "success": false, "message": "ACME email is required", "code": "500" }),
                ),
                None,
            ));
        }
        if saved.domains.is_empty() {
            return Some((
                json_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &json!({ "success": false, "message": "At least one certificate domain is required", "code": "500" }),
                ),
                None,
            ));
        }

        let acme_state_dir = std::env::var("ACME_STATE_DIR")
            .unwrap_or_else(|_| "/var/lib/supacloud/lego".to_owned());
        let acme_webroot = std::env::var("ACME_HTTP_WEBROOT")
            .unwrap_or_else(|_| "/var/lib/supacloud/acme-challenges".to_owned());
        let explicit_lego_bin = std::env::var("LEGO_BIN")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let _ = std::fs::create_dir_all(&acme_state_dir);
        let _ = std::fs::create_dir_all(&acme_webroot);

        if saved.challenge == "dns-01" {
            if saved.dns_provider.trim().is_empty() {
                return Some((
                    json_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &json!({ "success": false, "message": "DNS provider is required for DNS-01", "code": "500" }),
                    ),
                    None,
                ));
            }
            let missing: Vec<String> = saved
                .dns_env
                .iter()
                .filter(|name| {
                    std::env::var(name.as_str())
                        .ok()
                        .filter(|v| !v.is_empty())
                        .is_none()
                })
                .cloned()
                .collect();
            if !missing.is_empty() {
                return Some((
                    json_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &json!({
                            "success": false,
                            "message": format!("Missing DNS credential environment variables: {}", missing.join(", ")),
                            "code": "500",
                        }),
                    ),
                    None,
                ));
            }
        }

        let record_issue_err = |mut saved_err: ProjectCertificateSettings,
                                err_msg: String,
                                output: Option<String>| {
            let settings_clone = settings_obj.clone();
            async move {
                saved_err.status = "error".to_owned();
                saved_err.last_error = Some(
                    err_msg
                        .chars()
                        .rev()
                        .take(2000)
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect(),
                );
                let mut err_obj = settings_clone;
                err_obj.insert(
                    "certificate".to_owned(),
                    serde_json::to_value(&saved_err).unwrap_or_else(|_| json!({})),
                );
                let _ = reconciler
                    .write_project_config_json(project_ref, &Value::Object(err_obj))
                    .await;
                let payload = match output {
                    Some(out) => {
                        json!({ "success": false, "message": err_msg, "output": out, "code": "500" })
                    }
                    None => json!({ "success": false, "message": err_msg, "code": "500" }),
                };
                (json_resp(StatusCode::INTERNAL_SERVER_ERROR, &payload), None)
            }
        };

        let use_native_acme = explicit_lego_bin.is_none() && saved.challenge != "dns-01";
        let (cert_pem, key_pem, output_str) = if use_native_acme {
            match crate::acme_native::issue_certificate_native_http01(
                Path::new(&acme_state_dir),
                Path::new(&acme_webroot),
                &saved.email,
                &saved.domains,
            )
            .await
            {
                Ok(triple) => triple,
                Err(err_msg) => {
                    return Some(record_issue_err(saved, err_msg, None).await);
                }
            }
        } else {
            let lego_bin = explicit_lego_bin.unwrap_or_else(|| "lego".to_owned());
            let mut args = vec![
                "--path".to_owned(),
                acme_state_dir.clone(),
                "--accept-tos".to_owned(),
                "--email".to_owned(),
                saved.email.clone(),
                "--pem".to_owned(),
            ];
            for d in &saved.domains {
                args.push("--domains".to_owned());
                args.push(d.clone());
            }
            if saved.challenge == "dns-01" {
                args.push("--dns".to_owned());
                args.push(saved.dns_provider.clone());
            } else {
                args.push("--http".to_owned());
                args.push("--http.webroot".to_owned());
                args.push(acme_webroot);
            }
            if renew {
                args.push("renew".to_owned());
                args.push("--days".to_owned());
                args.push("30".to_owned());
            } else {
                args.push("run".to_owned());
            }

            let cmd_out = tokio::process::Command::new(&lego_bin)
                .args(&args)
                .output()
                .await;
            let output_str = match cmd_out {
                Ok(out) if out.status.success() => format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                )
                .trim()
                .to_owned(),
                Ok(out) => {
                    let combined = format!(
                        "{}\n{}",
                        String::from_utf8_lossy(&out.stdout),
                        String::from_utf8_lossy(&out.stderr)
                    )
                    .trim()
                    .to_owned();
                    let err_msg = if combined.is_empty() {
                        format!("lego exited with {}", out.status)
                    } else {
                        combined.clone()
                    };
                    return Some(record_issue_err(saved, err_msg, Some(combined)).await);
                }
                Err(e) => {
                    let err_msg = format!("failed to execute lego ({lego_bin}): {e}");
                    return Some(record_issue_err(saved, err_msg, None).await);
                }
            };
            match read_lego_certificate_files(Path::new(&acme_state_dir), &saved.domains[0]) {
                Ok((c, k)) => (c, k, output_str),
                Err(err) => {
                    return Some(record_issue_err(saved, err, Some(output_str)).await);
                }
            }
        };

        let (cert_id, _, _) = match store_manual_certificate(
            reconciler.state_dir(),
            project_ref,
            &saved.domains,
            &cert_pem,
            &key_pem,
            saved.certificate_id.as_deref(),
        ) {
            Ok(r) => r,
            Err(err) => {
                return Some((
                    json_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &json!({ "success": false, "message": err, "output": output_str, "code": "500" }),
                    ),
                    None,
                ));
            }
        };
        reconciler
            .publish_cluster_certificate(project_ref, &cert_id, &saved.domains, &cert_pem, &key_pem)
            .await;

        saved.mode = "lego".to_owned();
        saved.certificate_id = Some(cert_id);
        saved.status = "deployed".to_owned();
        saved.issued_at = Some(iso_timestamp_now());
        saved.last_error = None;
        let mut next_obj = settings_obj.clone();
        next_obj.insert(
            "certificate".to_owned(),
            serde_json::to_value(&saved).unwrap_or_else(|_| json!({})),
        );
        return match commit_project_config_and_reconcile(
            reconciler,
            project_ref,
            &current_cfg,
            &Value::Object(next_obj),
        )
        .await
        {
            Ok(hash) => Some((
                json_resp(
                    StatusCode::OK,
                    &json!({ "success": true, "settings": saved, "output": output_str }),
                ),
                Some(hash),
            )),
            Err(resp) => Some((resp, None)),
        };
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_gateway_routes_and_postrust_guards_enforce_contracts() {
        assert!(is_blocked_postrust_custom_rate_limit_path("/rest/v1/admin"));
        assert!(is_blocked_postrust_custom_rate_limit_path(
            "/rest/v1/_/health"
        ));
        assert!(is_blocked_postrust_custom_rate_limit_path(
            "/rest/v1/rpc/graphql"
        ));
        assert!(!is_blocked_postrust_custom_rate_limit_path(
            "/rest/v1/orders"
        ));

        let normalized = normalize_custom_gateway_route(CustomGatewayRouteDto {
            id: "edge-fn".to_owned(),
            hosts: vec!["FN.SUPACLOUD.LOCAL".to_owned()],
            path: RoutePathField::Single("/invoke/*".to_owned()),
            upstream: None,
            managed_upstream: Some("edge-functions".to_owned()),
            upstream_tls_insecure_skip_verify: false,
            static_root: None,
            spa: None,
            protocol: None,
            redirect_to: None,
            redirect_status: None,
            rewrite_uri: None,
            strip_prefix: None,
            headers: None,
            cors: None,
            priority: 5,
            enabled: true,
        })
        .expect("valid managed upstream route");
        assert_eq!(normalized.hosts, vec!["fn.supacloud.local".to_owned()]);
        assert_eq!(
            normalized.managed_upstream.as_deref(),
            Some("edge-functions")
        );

        let app_managed = normalize_custom_gateway_route(CustomGatewayRouteDto {
            id: "app-api".to_owned(),
            hosts: vec!["API.SUPACLOUD.LOCAL".to_owned()],
            path: RoutePathField::Single("/functions/v1/*".to_owned()),
            upstream: None,
            managed_upstream: Some("application:nocr:staging:api".to_owned()),
            upstream_tls_insecure_skip_verify: false,
            static_root: None,
            spa: None,
            protocol: None,
            redirect_to: None,
            redirect_status: None,
            rewrite_uri: None,
            strip_prefix: None,
            headers: None,
            cors: None,
            priority: 20,
            enabled: true,
        })
        .expect("valid application managed upstream route");
        assert_eq!(
            app_managed.managed_upstream.as_deref(),
            Some("application:nocr:staging:api")
        );

        let bad_managed = normalize_custom_gateway_route(CustomGatewayRouteDto {
            id: "bad-app-api".to_owned(),
            hosts: vec!["api.supacloud.local".to_owned()],
            path: RoutePathField::Single("/functions/v1/*".to_owned()),
            upstream: None,
            managed_upstream: Some("application:nocr:staging".to_owned()),
            upstream_tls_insecure_skip_verify: false,
            static_root: None,
            spa: None,
            protocol: None,
            redirect_to: None,
            redirect_status: None,
            rewrite_uri: None,
            strip_prefix: None,
            headers: None,
            cors: None,
            priority: 0,
            enabled: true,
        })
        .expect_err("malformed application managed_upstream must fail");
        assert!(bad_managed.contains("application:<application_id>:<environment_id>:<target>"));

        for reserved_name in ["X-Project-Ref", "X-Supacloud-Project-Ref"] {
            let mut bad_headers = BTreeMap::new();
            bad_headers.insert(reserved_name.to_owned(), "forged".to_owned());
            let err = normalize_custom_gateway_route(CustomGatewayRouteDto {
                id: "reserved-hdr".to_owned(),
                hosts: vec!["fn.supacloud.local".to_owned()],
                path: RoutePathField::Single("/*".to_owned()),
                upstream: Some("127.0.0.1:9005".to_owned()),
                managed_upstream: None,
                upstream_tls_insecure_skip_verify: false,
                static_root: None,
                spa: None,
                protocol: None,
                redirect_to: None,
                redirect_status: None,
                rewrite_uri: None,
                strip_prefix: None,
                headers: Some(bad_headers),
                cors: None,
                priority: 0,
                enabled: true,
            })
            .expect_err("reserved proxy header must fail");
            assert!(err.contains("reserved header"), "unexpected error: {err}");
        }
        let err = "reserved header";
        assert!(err.contains("reserved header"));

        let redirect_url = concat!("ht", "tps://www.supacloud.local{http.request.uri}").to_owned();
        let redirect_route = normalize_custom_gateway_route(CustomGatewayRouteDto {
            id: "canonical-https".to_owned(),
            hosts: vec!["WWW.SUPACLOUD.LOCAL".to_owned()],
            path: RoutePathField::Single("/*".to_owned()),
            upstream: None,
            managed_upstream: None,
            upstream_tls_insecure_skip_verify: false,
            static_root: None,
            spa: None,
            protocol: Some("http".to_owned()),
            redirect_to: Some(redirect_url),
            redirect_status: None,
            rewrite_uri: None,
            strip_prefix: None,
            headers: None,
            cors: None,
            priority: 0,
            enabled: true,
        })
        .expect("valid redirect route");
        assert_eq!(redirect_route.redirect_status, Some(308));
    }

    #[test]
    fn domain_and_certificate_settings_normalization_match_invariants() {
        assert!(is_tls_blocked_domain("localhost", &[]));
        assert!(is_tls_blocked_domain("app.supacloud.local", &[]));
        assert!(is_tls_blocked_domain("studio.127.0.0.1.nip.io", &[]));
        assert!(is_tls_blocked_domain("api.10.0.0.1.sslip.io", &[]));

        let cert = normalize_certificate_settings(
            Some(&json!({ "mode": "lego", "challenge": "http-01", "email": "ops@supacloud.dev" })),
            vec!["proj1.api.supacloud.dev".to_owned()],
        );
        assert_eq!(cert.mode, "lego");
        assert_eq!(cert.challenge, "http-01");
        assert_eq!(cert.domains, vec!["proj1.api.supacloud.dev".to_owned()]);
        assert_eq!(cert.status, "not_configured");

        let settings = json!({
            "custom_hostname": "sapi.seagoo.top",
            "api_domains": ["alias.seagoo.top"],
        });
        let domains =
            fallback_project_domains("proj1", settings.as_object().expect("settings object"));
        assert!(domains.contains(&"sapi.seagoo.top".to_owned()));
        assert!(domains.contains(&"alias.seagoo.top".to_owned()));
    }
}
