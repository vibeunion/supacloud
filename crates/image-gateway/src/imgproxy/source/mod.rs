use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Component, Path};
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use aes::{Aes128, Aes192, Aes256};
use async_trait::async_trait;
use axum::body::Bytes;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use futures_util::{Stream, StreamExt};
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use md5::{Digest as Md5Digest, Md5};
use object_store::aws::AmazonS3Builder;
use object_store::azure::MicrosoftAzureBuilder;
use object_store::client::{
    HttpClient, HttpConnector, HttpError, HttpRequest, HttpResponse, HttpService,
};
use object_store::local::LocalFileSystem;
use object_store::path::Path as ObjectPath;
use object_store::{ClientOptions, Error as ObjectStoreError, ObjectStore, RetryConfig};
use percent_encoding::percent_decode_str;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::{CONTENT_TYPE, LOCATION};
use reqwest::redirect::Policy;
use reqwest::{Client, Response};
use sha1::Sha1;
use sha2::{Sha256, Sha512};
use supacloud_runtime_core::ssrf::is_egress_ip_safe;
use url::{Host, Url};

use crate::config::ImgproxyConfig;
use crate::engine::MAX_PAYLOAD_BYTES;
use crate::error::GatewayError;
use crate::types::{Hashsum, SourceKind, SourceRef};

const MAX_WATERMARK_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct FetchedSource {
    pub bytes: Vec<u8>,
    pub content_type: Option<String>,
    pub extension: Option<String>,
    pub size: usize,
}

pub enum RawSourceStream {
    Buffered(FetchedSource),
    Stream {
        stream: Pin<Box<dyn Stream<Item = Result<Bytes, std::io::Error>> + Send>>,
        content_type: Option<String>,
        content_length: Option<u64>,
        extension: Option<String>,
        allow_magic_mime_detection: bool,
        pre_response_deadline: tokio::time::Instant,
    },
}

#[derive(Debug, Clone)]
struct SsrfPolicy {
    allow_loopback: bool,
    allow_link_local: bool,
    allow_private: bool,
}

impl From<&ImgproxyConfig> for SsrfPolicy {
    fn from(config: &ImgproxyConfig) -> Self {
        Self {
            allow_loopback: config.allow_loopback,
            allow_link_local: config.allow_link_local,
            allow_private: config.allow_private,
        }
    }
}

#[derive(Debug, Clone)]
struct SsrfSafeResolver {
    policy: SsrfPolicy,
}

impl Resolve for SsrfSafeResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        let policy = self.policy.clone();
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|err| -> Box<dyn std::error::Error + Send + Sync> { Box::new(err) })?;
            let mut validated = Vec::new();
            for addr in addrs {
                if is_blocked_ip(addr.ip(), &policy) {
                    return Err(Box::new(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        format!("Blocked source IP address: {}", addr.ip()),
                    ))
                        as Box<dyn std::error::Error + Send + Sync>);
                }
                validated.push(addr);
            }
            if validated.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    format!("No DNS records resolved for host: {host}"),
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            let iter: Addrs = Box::new(validated.into_iter());
            Ok(iter)
        }) as Pin<Box<dyn Future<Output = Result<Addrs, _>> + Send>>
    }
}

pub fn build_http_client(config: &ImgproxyConfig) -> Result<Client, GatewayError> {
    build_http_client_with_timeout(
        config,
        Some(Duration::from_millis(config.timeout_ms.max(100))),
    )
}

pub fn build_media_http_client(
    config: &ImgproxyConfig,
    timeout_ms: u64,
) -> Result<Client, GatewayError> {
    build_http_client_with_timeout(config, Some(Duration::from_millis(timeout_ms.max(1_000))))
}

pub fn is_source_ip_blocked(ip: IpAddr, config: &ImgproxyConfig) -> bool {
    is_blocked_ip(ip, &SsrfPolicy::from(config))
}

pub fn build_stream_http_client(config: &ImgproxyConfig) -> Result<Client, GatewayError> {
    build_http_client_with_timeout(config, None)
}

fn build_http_client_with_timeout(
    config: &ImgproxyConfig,
    total_timeout: Option<Duration>,
) -> Result<Client, GatewayError> {
    let resolver = Arc::new(SsrfSafeResolver {
        policy: SsrfPolicy::from(config),
    });
    let mut builder = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_millis(config.timeout_ms.max(100)))
        .dns_resolver(resolver)
        .user_agent(concat!("supacloud-image/", env!("CARGO_PKG_VERSION")));
    if let Some(timeout) = total_timeout {
        builder = builder.timeout(timeout);
    }
    builder
        .build()
        .map_err(|err| GatewayError::internal(format!("Failed to initialize HTTP client: {err}")))
}

fn stream_idle_timeout(config: &ImgproxyConfig) -> Duration {
    Duration::from_millis(config.timeout_ms.max(100))
}

fn bounded_stream<S, E>(
    stream: S,
    max_bytes: usize,
    idle_timeout: Duration,
    total_timeout: Duration,
    error_context: &'static str,
) -> Pin<Box<dyn Stream<Item = Result<Bytes, std::io::Error>> + Send>>
where
    S: Stream<Item = Result<Bytes, E>> + Send + 'static,
    E: std::fmt::Display + Send + 'static,
{
    Box::pin(
        futures_util::stream::unfold(
            (Box::pin(stream), 0usize, Duration::ZERO, false),
            move |(mut stream, mut seen, mut waited, finished)| async move {
                if finished {
                    return None;
                }
                let remaining_total = total_timeout.saturating_sub(waited);
                if remaining_total.is_zero() {
                    return Some((
                        Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "Timed out reading source stream",
                        )),
                        (stream, seen, waited, true),
                    ));
                }
                // Only time actually spent awaiting upstream counts against the
                // total budget. Downstream backpressure does not poll this
                // future and therefore cannot consume the budget.
                let wait_start = tokio::time::Instant::now();
                let wait_limit = idle_timeout.min(remaining_total);
                let result = tokio::time::timeout(wait_limit, stream.next()).await;
                waited = waited.saturating_add(wait_start.elapsed());
                match result {
                    Err(_) => Some((
                        Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "Timed out reading source stream",
                        )),
                        (stream, seen, waited, true),
                    )),
                    Ok(None) => None,
                    Ok(Some(Err(err))) => Some((
                        Err(std::io::Error::other(format!("{error_context}: {err}"))),
                        (stream, seen, waited, true),
                    )),
                    Ok(Some(Ok(chunk))) => {
                        seen = seen.saturating_add(chunk.len());
                        if seen > max_bytes {
                            Some((
                                Err(std::io::Error::other(
                                    "Source file exceeds maximum allowed size",
                                )),
                                (stream, seen, waited, true),
                            ))
                        } else {
                            Some((Ok(chunk), (stream, seen, waited, false)))
                        }
                    }
                }
            },
        )
        .fuse(),
    )
}

fn is_ipv4_private_or_cgnat(v4: Ipv4Addr) -> bool {
    let octets = v4.octets();
    v4.is_private() || (octets[0] == 100 && (octets[1] & 0b1100_0000) == 64)
}

fn is_ipv6_link_local(v6: Ipv6Addr) -> bool {
    (v6.segments()[0] & 0xffc0) == 0xfe80
}

fn is_ipv6_unique_local(v6: Ipv6Addr) -> bool {
    (v6.segments()[0] & 0xfe00) == 0xfc00
}

/// Delegates canonical CIDR blocking to `supacloud_runtime_core::ssrf::is_egress_ip_safe`
/// while preserving imgproxy's fine-grained `allow_loopback` / `allow_link_local` / `allow_private` toggles.
fn is_blocked_ip(ip: IpAddr, policy: &SsrfPolicy) -> bool {
    if is_egress_ip_safe(ip, false) {
        return false;
    }
    let normalized = match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        other => other,
    };
    match normalized {
        IpAddr::V4(v4) => {
            if v4.is_loopback() && policy.allow_loopback {
                return false;
            }
            if v4.is_link_local() && policy.allow_link_local {
                return false;
            }
            if is_ipv4_private_or_cgnat(v4) && policy.allow_private {
                return false;
            }
            true
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback() && policy.allow_loopback {
                return false;
            }
            if is_ipv6_link_local(v6) && policy.allow_link_local {
                return false;
            }
            if is_ipv6_unique_local(v6) && policy.allow_private {
                return false;
            }
            true
        }
    }
}

/// RFC 1123 UTC timestamp via `jiff` (replaces manual civil-calendar day arithmetic).
fn format_rfc1123_timestamp(ts: jiff::Timestamp) -> String {
    ts.to_zoned_datetime(jiff::tz::TimeZone::UTC)
        .strftime("%a, %d %b %Y %H:%M:%S GMT")
        .to_string()
}

/// Bridges `object_store` (S3 / Azure) directly onto our pooled SSRF-safe `reqwest::Client`,
/// preventing DNS-rebinding TOCTOU at connect time and normalizing missing metadata headers
/// (`ETag` / `Last-Modified`) from lightweight object-storage proxies and emulators.
#[derive(Debug, Clone)]
struct SsrfObjectStoreConnector {
    client: Client,
}

#[async_trait]
impl HttpService for SsrfObjectStoreConnector {
    async fn call(&self, req: HttpRequest) -> Result<HttpResponse, HttpError> {
        let mut resp = self.client.call(req).await?;
        if resp.status().is_success() {
            if !resp.headers().contains_key(axum::http::header::ETAG) {
                resp.headers_mut().insert(
                    axum::http::header::ETAG,
                    axum::http::HeaderValue::from_static(r#""0""#),
                );
            }
            if !resp
                .headers()
                .contains_key(axum::http::header::LAST_MODIFIED)
            {
                let now_str = format_rfc1123_timestamp(jiff::Timestamp::now());
                if let Ok(val) = axum::http::HeaderValue::from_str(&now_str) {
                    resp.headers_mut()
                        .insert(axum::http::header::LAST_MODIFIED, val);
                }
            }
        }
        Ok(resp)
    }
}

impl HttpConnector for SsrfObjectStoreConnector {
    fn connect(&self, _options: &ClientOptions) -> object_store::Result<HttpClient> {
        Ok(HttpClient::new(self.clone()))
    }
}

fn decode_url_safe_base64(input: &str) -> Result<Vec<u8>, GatewayError> {
    let normalized = input.trim().trim_end_matches('=');
    URL_SAFE_NO_PAD
        .decode(normalized)
        .or_else(|_| {
            let std_like = normalized.replace('-', "+").replace('_', "/");
            let pad = (4 - (std_like.len() % 4)) % 4;
            let padded = format!("{std_like}{}", "=".repeat(pad));
            STANDARD.decode(padded)
        })
        .map_err(|_| GatewayError::bad_request("Invalid base64-encoded source URL"))
}

pub fn decrypt_enc_source(encrypted_b64: &str, key: &[u8]) -> Result<String, GatewayError> {
    let raw = decode_url_safe_base64(encrypted_b64)?;
    if raw.len() < 32 || (raw.len() - 16) % 16 != 0 {
        return Err(GatewayError::bad_request("Invalid encrypted source URL"));
    }
    let (iv, ct) = raw.split_at(16);
    let mut buf = ct.to_vec();
    let plaintext = match key.len() {
        16 => cbc::Decryptor::<Aes128>::new_from_slices(key, iv)
            .map_err(|_| GatewayError::bad_request("Invalid encryption key or IV"))?
            .decrypt_padded_mut::<Pkcs7>(&mut buf)
            .map_err(|_| GatewayError::bad_request("Failed to decrypt source URL"))?,
        24 => cbc::Decryptor::<Aes192>::new_from_slices(key, iv)
            .map_err(|_| GatewayError::bad_request("Invalid encryption key or IV"))?
            .decrypt_padded_mut::<Pkcs7>(&mut buf)
            .map_err(|_| GatewayError::bad_request("Failed to decrypt source URL"))?,
        32 => cbc::Decryptor::<Aes256>::new_from_slices(key, iv)
            .map_err(|_| GatewayError::bad_request("Invalid encryption key or IV"))?
            .decrypt_padded_mut::<Pkcs7>(&mut buf)
            .map_err(|_| GatewayError::bad_request("Failed to decrypt source URL"))?,
        _ => {
            return Err(GatewayError::bad_request(
                "IMGPROXY_SOURCE_URL_ENCRYPTION_KEY must be 16, 24, or 32 bytes",
            ));
        }
    };
    String::from_utf8(plaintext.to_vec())
        .map_err(|_| GatewayError::bad_request("Decrypted source URL is not valid UTF-8"))
}

pub fn resolve_source_url(
    source: &SourceRef,
    config: &ImgproxyConfig,
) -> Result<String, GatewayError> {
    let raw = match source.kind {
        SourceKind::Plain => source.value.clone(),
        SourceKind::Base64 => {
            let decoded = decode_url_safe_base64(&source.value)?;
            String::from_utf8(decoded)
                .map_err(|_| GatewayError::bad_request("Source URL is not valid UTF-8"))?
        }
        SourceKind::Enc => {
            let Some(ref key) = config.source_url_encryption_key else {
                return Err(GatewayError::bad_request(
                    "Encrypted source URLs require IMGPROXY_SOURCE_URL_ENCRYPTION_KEY",
                ));
            };
            decrypt_enc_source(&source.value, key)?
        }
    };

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(GatewayError::bad_request("Source URL is empty"));
    }

    if has_scheme(trimmed) || config.base_url.is_empty() {
        return Ok(trimmed.to_string());
    }

    let base_str = if config.base_url.ends_with('/') {
        config.base_url.clone()
    } else {
        format!("{}/", config.base_url)
    };
    let base = Url::parse(&base_str)
        .map_err(|_| GatewayError::bad_request("Invalid IMGPROXY_BASE_URL"))?;
    let joined = base
        .join(trimmed.trim_start_matches('/'))
        .map_err(|_| GatewayError::bad_request("Failed to resolve source URL against base URL"))?;
    Ok(joined.to_string())
}

fn has_scheme(value: &str) -> bool {
    value.starts_with("data:")
        || value.starts_with("http://")
        || value.starts_with("https://")
        || value.starts_with("local://")
        || value.contains("://")
}

/// Precompiled DFA glob matcher for `IMGPROXY_ALLOWED_SOURCES`.
///
/// The allowlist is static for the lifetime of a gateway instance, so compiling it
/// once avoids rebuilding a `GlobSet` for every request and every redirect hop.
pub struct AllowedSources {
    unrestricted: bool,
    globset: Option<GlobSet>,
    exact_fallbacks: Vec<String>,
}

impl AllowedSources {
    pub fn new(patterns: &[String]) -> Self {
        if patterns.is_empty() {
            return Self {
                unrestricted: true,
                globset: None,
                exact_fallbacks: Vec::new(),
            };
        }
        let mut builder = GlobSetBuilder::new();
        let mut any_valid = false;
        let mut exact_fallbacks = Vec::new();
        for pattern in patterns {
            let escaped = escape_glob_brackets(pattern);
            if let Ok(glob) = GlobBuilder::new(&escaped).literal_separator(false).build() {
                builder.add(glob);
                any_valid = true;
            } else {
                exact_fallbacks.push(pattern.clone());
            }
        }
        let globset = if any_valid {
            builder.build().ok()
        } else {
            None
        };
        Self {
            unrestricted: false,
            globset,
            exact_fallbacks,
        }
    }

    pub fn is_allowed(&self, url_str: &str) -> bool {
        if self.unrestricted {
            return true;
        }
        if self
            .exact_fallbacks
            .iter()
            .any(|pattern| pattern == url_str)
        {
            return true;
        }
        self.globset
            .as_ref()
            .is_some_and(|set| set.is_match(url_str))
    }
}

/// Convenience wrapper that compiles `allowed_sources` on each call.
/// Long-lived callers should construct `AllowedSources` once and reuse it.
pub fn is_source_allowed(url_str: &str, allowed_sources: &[String]) -> bool {
    AllowedSources::new(allowed_sources).is_allowed(url_str)
}

/// Preserves imgproxy's `*` and `?` wildcard semantics while treating literal IPv6 `[` / `]`
/// or `{` / `}` characters in URLs as literal bytes rather than glob character classes.
fn escape_glob_brackets(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len() + 8);
    for ch in pattern.chars() {
        match ch {
            '[' | ']' | '{' | '}' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

fn effective_max_bytes(limit: usize) -> usize {
    if limit > 0 {
        limit.min(MAX_PAYLOAD_BYTES)
    } else {
        MAX_PAYLOAD_BYTES
    }
}

fn infer_extension_from_path(path: &str) -> Option<String> {
    let clean = path.split(['?', '#']).next().unwrap_or(path);
    let filename = clean.rsplit('/').next().unwrap_or(clean);
    let (_, ext) = filename.rsplit_once('.')?;
    let norm = ext.trim().to_ascii_lowercase();
    (!norm.is_empty()).then_some(norm)
}

fn extension_from_content_type(ct: &str) -> Option<String> {
    let mime = ct
        .split(';')
        .next()
        .unwrap_or(ct)
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "image/jpeg" | "image/jpg" => Some("jpeg".to_string()),
        "image/png" => Some("png".to_string()),
        "image/webp" => Some("webp".to_string()),
        "image/avif" => Some("avif".to_string()),
        "image/gif" => Some("gif".to_string()),
        "image/bmp" => Some("bmp".to_string()),
        "image/tiff" => Some("tiff".to_string()),
        "image/x-icon" | "image/vnd.microsoft.icon" => Some("ico".to_string()),
        "image/svg+xml" => Some("svg".to_string()),
        "image/jxl" => Some("jxl".to_string()),
        "application/pdf" => Some("pdf".to_string()),
        "video/mp4" => Some("mp4".to_string()),
        "video/webm" => Some("webm".to_string()),
        "video/quicktime" => Some("mov".to_string()),
        _ => None,
    }
}

fn decode_data_url(url_str: &str, max_bytes: usize) -> Result<FetchedSource, GatewayError> {
    let rest = url_str
        .strip_prefix("data:")
        .ok_or_else(|| GatewayError::bad_request("Invalid data URL"))?;
    let (meta, data) = rest
        .split_once(',')
        .ok_or_else(|| GatewayError::bad_request("Malformed data URL"))?;

    let is_base64 = meta
        .split(';')
        .any(|part| part.trim().eq_ignore_ascii_case("base64"));
    let mime = meta
        .split(';')
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("base64"))
        .map(str::to_string);

    let bytes = if is_base64 {
        let compact: String = data.chars().filter(|c| !c.is_ascii_whitespace()).collect();
        let estimated = (compact.len() * 3) / 4;
        if estimated > max_bytes + 3 {
            return Err(GatewayError::payload_too_large(
                "Source data URL exceeds maximum file size",
            ));
        }
        STANDARD
            .decode(compact.as_bytes())
            .or_else(|_| URL_SAFE_NO_PAD.decode(compact.trim_end_matches('=').as_bytes()))
            .map_err(|_| GatewayError::bad_request("Invalid base64 data URL payload"))?
    } else {
        percent_decode_str(data).collect::<Vec<u8>>()
    };

    if bytes.len() > max_bytes {
        return Err(GatewayError::payload_too_large(
            "Source data URL exceeds maximum file size",
        ));
    }

    let extension = mime.as_deref().and_then(extension_from_content_type);
    let size = bytes.len();
    Ok(FetchedSource {
        bytes,
        content_type: mime,
        extension,
        size,
    })
}

mod fetch;
mod http_io;
#[cfg(test)]
mod tests;

pub use fetch::*;
pub use http_io::*;
