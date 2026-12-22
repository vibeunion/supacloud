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

struct OpenedObjectStore {
    store: Arc<dyn ObjectStore>,
    obj_path: ObjectPath,
    key: String,
    not_found_msg: &'static str,
}

const MAX_OBJECT_STORE_CACHE_ENTRIES: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum ObjectStoreCacheKey {
    S3 {
        bucket: String,
        endpoint: String,
        region: String,
        access_key_id: String,
        secret_access_key: String,
        session_token: String,
        path_style: bool,
        streaming: bool,
        timeout_ms: u64,
    },
    Azure {
        container: String,
        account: String,
        endpoint: String,
        sas_token: String,
        key: String,
        streaming: bool,
        timeout_ms: u64,
    },
}

#[derive(Default)]
pub struct ObjectStoreCache {
    entries: RwLock<HashMap<ObjectStoreCacheKey, Arc<dyn ObjectStore>>>,
}

impl ObjectStoreCache {
    fn get(&self, key: &ObjectStoreCacheKey) -> Option<Arc<dyn ObjectStore>> {
        self.entries
            .read()
            .unwrap_or_else(|err| err.into_inner())
            .get(key)
            .cloned()
    }

    fn insert(&self, key: ObjectStoreCacheKey, store: Arc<dyn ObjectStore>) {
        let mut entries = self.entries.write().unwrap_or_else(|err| err.into_inner());
        if entries.len() < MAX_OBJECT_STORE_CACHE_ENTRIES || entries.contains_key(&key) {
            entries.insert(key, store);
        }
    }

    pub fn len(&self) -> usize {
        self.entries
            .read()
            .unwrap_or_else(|err| err.into_inner())
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

fn map_object_store_error(err: ObjectStoreError, not_found_msg: &'static str) -> GatewayError {
    match err {
        ObjectStoreError::NotFound { .. } => GatewayError::not_found(not_found_msg),
        ObjectStoreError::PermissionDenied { .. } | ObjectStoreError::Unauthenticated { .. } => {
            GatewayError::unprocessable(format!("Object storage authentication failed: {err}"))
        }
        other => {
            let text = other.to_string();
            if text.contains("404") || text.contains("410") || text.contains("NotFound") {
                GatewayError::not_found(not_found_msg)
            } else if text.contains("Blocked source IP address") {
                GatewayError::forbidden("Blocked source IP address")
            } else if text.contains("status: 4")
                || text.contains("status: 5")
                || text.contains("HTTP")
            {
                GatewayError::unprocessable(format!("Object storage error: {text}"))
            } else {
                GatewayError::not_found(not_found_msg)
            }
        }
    }
}

async fn read_bounded_object_store(
    store: &dyn ObjectStore,
    obj_path: &ObjectPath,
    hint_path: &str,
    max_bytes: usize,
    not_found_msg: &'static str,
) -> Result<FetchedSource, GatewayError> {
    let get_result = store
        .get(obj_path)
        .await
        .map_err(|err| map_object_store_error(err, not_found_msg))?;

    if get_result.meta.size as usize > max_bytes {
        return Err(GatewayError::payload_too_large(
            "Source file exceeds maximum allowed size",
        ));
    }

    let content_type = get_result
        .attributes
        .get(&object_store::Attribute::ContentType)
        .map(|v| v.to_string());
    let extension = infer_extension_from_path(hint_path).or_else(|| {
        content_type
            .as_deref()
            .and_then(extension_from_content_type)
    });

    let mut out = Vec::with_capacity((get_result.meta.size as usize).min(max_bytes).max(4096));
    let mut stream = get_result.into_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk
            .map_err(|err| GatewayError::unprocessable(format!("Failed reading object: {err}")))?;
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(GatewayError::payload_too_large(
                "Source file exceeds maximum allowed size",
            ));
        }
        out.extend_from_slice(&chunk);
    }
    let size = out.len();
    Ok(FetchedSource {
        bytes: out,
        content_type,
        extension,
        size,
    })
}

async fn read_object_store_raw_stream(
    opened: OpenedObjectStore,
    max_bytes: usize,
    idle_timeout: Duration,
) -> Result<RawSourceStream, GatewayError> {
    let pre_response_deadline = tokio::time::Instant::now() + idle_timeout;
    let get_result =
        tokio::time::timeout_at(pre_response_deadline, opened.store.get(&opened.obj_path))
            .await
            .map_err(|_| GatewayError::unprocessable("Timed out fetching object storage source"))?
            .map_err(|err| map_object_store_error(err, opened.not_found_msg))?;

    if get_result.meta.size > max_bytes as u64 {
        return Err(GatewayError::payload_too_large(
            "Source file exceeds maximum allowed size",
        ));
    }

    let content_type = get_result
        .attributes
        .get(&object_store::Attribute::ContentType)
        .map(|v| v.to_string());
    let extension = infer_extension_from_path(&opened.key).or_else(|| {
        content_type
            .as_deref()
            .and_then(extension_from_content_type)
    });
    let content_length = Some(get_result.meta.size);
    let upstream_budget =
        pre_response_deadline.saturating_duration_since(tokio::time::Instant::now());
    if upstream_budget.is_zero() {
        return Err(GatewayError::unprocessable(
            "Timed out fetching object storage source",
        ));
    }
    let stream = bounded_stream(
        get_result.into_stream(),
        max_bytes,
        idle_timeout,
        upstream_budget,
        "Failed reading object storage source",
    );

    Ok(RawSourceStream::Stream {
        stream,
        content_type,
        content_length,
        extension,
        allow_magic_mime_detection: true,
        pre_response_deadline,
    })
}

async fn read_local_file(
    url_str: &str,
    config: &ImgproxyConfig,
    max_bytes: usize,
) -> Result<FetchedSource, GatewayError> {
    if config.local_filesystem_root.is_empty() {
        return Err(GatewayError::forbidden(
            "Local filesystem access is disabled",
        ));
    }

    let rel_raw = url_str
        .strip_prefix("local:///")
        .or_else(|| url_str.strip_prefix("local://"))
        .ok_or_else(|| GatewayError::bad_request("Invalid local:// source URL"))?;
    let rel_decoded = percent_decode_str(rel_raw)
        .decode_utf8()
        .map_err(|_| GatewayError::bad_request("Invalid UTF-8 in local:// path"))?;

    if rel_decoded.contains('\0') {
        return Err(GatewayError::forbidden("Forbidden local source path"));
    }

    let rel_trimmed = rel_decoded.trim_start_matches('/');
    let rel_path = Path::new(rel_trimmed);
    for component in rel_path.components() {
        match component {
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(GatewayError::forbidden(
                    "Local source path escapes configured root",
                ));
            }
            Component::Normal(_) | Component::CurDir => {}
        }
    }

    let root_canon = tokio::fs::canonicalize(&config.local_filesystem_root)
        .await
        .map_err(|_| GatewayError::forbidden("Local filesystem root is not accessible"))?;
    let joined = root_canon.join(rel_path);
    let file_canon = tokio::fs::canonicalize(&joined)
        .await
        .map_err(|_| GatewayError::not_found("Local source file not found"))?;
    if !file_canon.starts_with(&root_canon) {
        return Err(GatewayError::forbidden(
            "Local source path escapes configured root",
        ));
    }
    let meta = tokio::fs::metadata(&file_canon)
        .await
        .map_err(|_| GatewayError::not_found("Local source file not found"))?;
    if !meta.is_file() {
        return Err(GatewayError::not_found("Local source is not a file"));
    }
    if meta.len() as usize > max_bytes {
        return Err(GatewayError::payload_too_large(
            "Source file exceeds maximum allowed size",
        ));
    }

    let rel_from_root = file_canon
        .strip_prefix(&root_canon)
        .map_err(|_| GatewayError::forbidden("Local source path escapes configured root"))?;
    let normalized_rel = rel_from_root
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");
    let obj_path = ObjectPath::parse(&normalized_rel)
        .map_err(|_| GatewayError::bad_request("Invalid local:// object path"))?;
    let store = LocalFileSystem::new_with_prefix(&root_canon)
        .map_err(|_| GatewayError::forbidden("Local filesystem root is not accessible"))?;
    read_bounded_object_store(
        &store,
        &obj_path,
        &file_canon.to_string_lossy(),
        max_bytes,
        "Local source file not found",
    )
    .await
}

async fn validate_http_url(url_str: &str, config: &ImgproxyConfig) -> Result<Url, GatewayError> {
    let parsed =
        Url::parse(url_str).map_err(|_| GatewayError::bad_request("Invalid HTTP source URL"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => {
            return Err(GatewayError::forbidden(format!(
                "Unsupported source URL scheme: {other}"
            )));
        }
    }

    let Some(host) = parsed.host() else {
        return Err(GatewayError::bad_request("Source URL is missing host"));
    };
    let port = parsed.port_or_known_default().unwrap_or(80);
    let policy = SsrfPolicy::from(config);

    match host {
        Host::Ipv4(v4) => {
            if is_blocked_ip(IpAddr::V4(v4), &policy) {
                return Err(GatewayError::forbidden(format!(
                    "Blocked source IP address: {v4}"
                )));
            }
        }
        Host::Ipv6(v6) => {
            if is_blocked_ip(IpAddr::V6(v6), &policy) {
                return Err(GatewayError::forbidden(format!(
                    "Blocked source IP address: {v6}"
                )));
            }
        }
        Host::Domain(domain) => {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((domain, port))
                .await
                .map_err(|_| {
                    GatewayError::not_found(format!("Failed to resolve source host: {domain}"))
                })?
                .collect();
            if addrs.is_empty() {
                return Err(GatewayError::not_found(format!(
                    "Source host resolved to no addresses: {domain}"
                )));
            }
            for addr in addrs {
                if is_blocked_ip(addr.ip(), &policy) {
                    return Err(GatewayError::forbidden(format!(
                        "Blocked source IP address: {}",
                        addr.ip()
                    )));
                }
            }
        }
    }

    Ok(parsed)
}

async fn open_http_response(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    allowed_sources: Option<&AllowedSources>,
) -> Result<(Response, Url), GatewayError> {
    let mut current_url = validate_http_url(url_str, config).await?;

    for _hop in 0..=config.max_redirects {
        if allowed_sources.is_some_and(|allowed| !allowed.is_allowed(current_url.as_str())) {
            return Err(GatewayError::forbidden("Source URL is not allowed"));
        }

        let timeout = Duration::from_millis(config.timeout_ms.max(100));
        let response = tokio::time::timeout(timeout, client.get(current_url.clone()).send())
            .await
            .map_err(|_| GatewayError::unprocessable("Timed out fetching source image"))?
            .map_err(|err| {
                let msg = err.to_string();
                if msg.contains("Blocked source IP address") {
                    GatewayError::forbidden("Blocked source IP address")
                } else if err.is_timeout() {
                    GatewayError::unprocessable("Timed out fetching source image")
                } else {
                    GatewayError::not_found(format!("Failed to fetch source image: {err}"))
                }
            })?;

        if response.status().is_redirection() {
            let Some(location) = response
                .headers()
                .get(LOCATION)
                .and_then(|v| v.to_str().ok())
            else {
                return Err(GatewayError::unprocessable(
                    "Redirect missing Location header",
                ));
            };
            let next = current_url
                .join(location)
                .map_err(|_| GatewayError::bad_request("Invalid redirect URL"))?;
            current_url = validate_http_url(next.as_str(), config).await?;
            continue;
        }

        if response.status().as_u16() == 404 || response.status().as_u16() == 410 {
            return Err(GatewayError::not_found(format!(
                "Source returned HTTP {}",
                response.status().as_u16()
            )));
        }
        if !response.status().is_success() {
            return Err(GatewayError::unprocessable(format!(
                "Source returned HTTP {}",
                response.status().as_u16()
            )));
        }

        return Ok((response, current_url));
    }

    Err(GatewayError::unprocessable("Too many redirects"))
}

async fn read_bounded_response(
    response: Response,
    final_url: &Url,
    max_bytes: usize,
) -> Result<FetchedSource, GatewayError> {
    if let Some(len) = response.content_length() {
        if len as usize > max_bytes {
            return Err(GatewayError::payload_too_large(
                "Source file exceeds maximum allowed size",
            ));
        }
    }

    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let extension = infer_extension_from_path(final_url.path()).or_else(|| {
        content_type
            .as_deref()
            .and_then(extension_from_content_type)
    });

    let mut out = Vec::with_capacity(
        response
            .content_length()
            .map(|n| (n as usize).min(max_bytes))
            .unwrap_or(8192),
    );
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk
            .map_err(|err| GatewayError::unprocessable(format!("Failed reading source: {err}")))?;
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(GatewayError::payload_too_large(
                "Source file exceeds maximum allowed size",
            ));
        }
        out.extend_from_slice(&chunk);
    }

    let size = out.len();
    Ok(FetchedSource {
        bytes: out,
        content_type,
        extension,
        size,
    })
}

pub fn verify_hashsum(bytes: &[u8], hashsum: &Hashsum) -> Result<(), GatewayError> {
    let kind = hashsum.kind.trim().to_ascii_lowercase();
    if kind.is_empty() || kind == "none" {
        return Ok(());
    }
    let actual = match kind.as_str() {
        "md5" => hex::encode(Md5::digest(bytes)),
        "sha1" => hex::encode(Sha1::digest(bytes)),
        "sha256" => hex::encode(Sha256::digest(bytes)),
        "sha512" => hex::encode(Sha512::digest(bytes)),
        other => {
            return Err(GatewayError::bad_request(format!(
                "Unsupported hashsum type: {other}"
            )));
        }
    };
    if !actual.eq_ignore_ascii_case(hashsum.hash.trim()) {
        return Err(GatewayError::unprocessable(
            "Source hashsum verification failed",
        ));
    }
    Ok(())
}

fn s3_uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let allowed = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'~')
            || (!encode_slash && *byte == b'/');
        if allowed {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn parse_object_source(url_str: &str, schemes: &[&str]) -> Result<(String, String), GatewayError> {
    let rest = schemes
        .iter()
        .find_map(|scheme| url_str.strip_prefix(scheme))
        .ok_or_else(|| GatewayError::bad_request("Invalid object storage source URL"))?;
    let (bucket, key) = rest
        .split_once('/')
        .filter(|(bucket, key)| !bucket.is_empty() && !key.is_empty())
        .ok_or_else(|| GatewayError::bad_request("Object source requires bucket and key"))?;
    if bucket == "." || bucket == ".." || bucket.contains('?') || bucket.contains('#') {
        return Err(GatewayError::bad_request("Invalid object container name"));
    }
    let decoded_key = percent_decode_str(key)
        .decode_utf8()
        .map_err(|_| GatewayError::bad_request("Invalid UTF-8 in object key"))?;
    if decoded_key.is_empty() {
        return Err(GatewayError::bad_request("Object key is empty"));
    }
    if decoded_key
        .split('/')
        .any(|segment| segment == "." || segment == "..")
    {
        return Err(GatewayError::bad_request(
            "Object key must not contain . or .. path segments",
        ));
    }
    Ok((bucket.to_string(), decoded_key.into_owned()))
}

fn build_object_store_client_options(config: &ImgproxyConfig, streaming: bool) -> ClientOptions {
    let timeout = Duration::from_millis(config.timeout_ms.max(100));
    let options = ClientOptions::new()
        .with_allow_http(true)
        .with_connect_timeout(timeout)
        .with_user_agent(req_user_agent());
    if streaming {
        options.with_timeout_disabled()
    } else {
        options.with_timeout(timeout)
    }
}

fn req_user_agent() -> axum::http::HeaderValue {
    axum::http::HeaderValue::from_static(concat!("supacloud-image/", env!("CARGO_PKG_VERSION")))
}

fn s3_cache_key(bucket: &str, config: &ImgproxyConfig, streaming: bool) -> ObjectStoreCacheKey {
    let region = if config.s3_region.trim().is_empty() {
        "us-east-1"
    } else {
        config.s3_region.trim()
    };
    ObjectStoreCacheKey::S3 {
        bucket: bucket.to_string(),
        endpoint: config.s3_endpoint.trim().to_string(),
        region: region.to_string(),
        access_key_id: config.s3_access_key_id.trim().to_string(),
        secret_access_key: config.s3_secret_access_key.trim().to_string(),
        session_token: config.s3_session_token.trim().to_string(),
        path_style: config.s3_path_style,
        streaming,
        timeout_ms: config.timeout_ms,
    }
}

async fn open_s3_store(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    cache: &ObjectStoreCache,
    streaming: bool,
) -> Result<OpenedObjectStore, GatewayError> {
    let (bucket, key) = parse_object_source(url_str, &["s3://"])?;
    if !config.s3_allowed_buckets.is_empty()
        && !config.s3_allowed_buckets.iter().any(|b| b == &bucket)
    {
        return Err(GatewayError::forbidden(
            "S3 bucket is not in IMGPROXY_S3_ALLOWED_BUCKETS",
        ));
    }
    if config.s3_endpoint.trim().is_empty() {
        return Err(GatewayError::unprocessable(
            "S3 source requires IMGPROXY_S3_ENDPOINT",
        ));
    }
    if config.s3_access_key_id.is_empty() || config.s3_secret_access_key.is_empty() {
        return Err(GatewayError::unprocessable(
            "S3 source requires IMGPROXY_S3_ACCESS_KEY_ID and IMGPROXY_S3_SECRET_ACCESS_KEY",
        ));
    }

    let cache_key = s3_cache_key(&bucket, config, streaming);
    let store = if let Some(cached) = cache.get(&cache_key) {
        cached
    } else {
        let endpoint = validate_http_url(config.s3_endpoint.trim(), config).await?;
        let endpoint_str = endpoint.as_str().trim_end_matches('/').to_string();
        let region = if config.s3_region.trim().is_empty() {
            "us-east-1"
        } else {
            config.s3_region.trim()
        };

        let mut builder = AmazonS3Builder::new()
            .with_bucket_name(&bucket)
            .with_region(region)
            .with_endpoint(endpoint_str)
            .with_access_key_id(config.s3_access_key_id.trim())
            .with_secret_access_key(config.s3_secret_access_key.trim())
            .with_virtual_hosted_style_request(!config.s3_path_style)
            .with_allow_http(true)
            .with_retry(RetryConfig {
                max_retries: 0,
                ..RetryConfig::default()
            })
            .with_client_options(build_object_store_client_options(config, streaming))
            .with_http_connector(SsrfObjectStoreConnector {
                client: client.clone(),
            });

        if !config.s3_session_token.trim().is_empty() {
            builder = builder.with_token(config.s3_session_token.trim());
        }

        let built = builder
            .build()
            .map_err(|err| GatewayError::bad_request(format!("Invalid S3 configuration: {err}")))?;
        let store: Arc<dyn ObjectStore> = Arc::new(built);
        cache.insert(cache_key, store.clone());
        store
    };
    let obj_path =
        ObjectPath::parse(&key).map_err(|_| GatewayError::bad_request("Invalid S3 object key"))?;

    Ok(OpenedObjectStore {
        store,
        obj_path,
        key,
        not_found_msg: "S3 object returned 404",
    })
}

async fn fetch_s3_source(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    cache: &ObjectStoreCache,
    max_bytes: usize,
) -> Result<FetchedSource, GatewayError> {
    let OpenedObjectStore {
        store,
        obj_path,
        key,
        not_found_msg,
    } = open_s3_store(url_str, config, client, cache, false).await?;
    read_bounded_object_store(store.as_ref(), &obj_path, &key, max_bytes, not_found_msg).await
}

fn object_url_with_path(base: &Url, path: &str) -> Result<(Url, String), GatewayError> {
    let mut url = base.clone();
    let base_path = url.path().trim_end_matches('/');
    let canonical = format!("{base_path}{path}");
    url.set_path(&canonical);
    url.set_query(None);
    Ok((url, canonical))
}

#[allow(clippy::too_many_arguments)]
async fn send_flat_object_request(
    url_str: &str,
    schemes: &[&str],
    config: &ImgproxyConfig,
    client: &Client,
    endpoint: &str,
    token_header: Option<(&str, &str)>,
    allowed: &[String],
    endpoint_missing_error: &str,
    token_missing_error: &str,
) -> Result<(Response, Url), GatewayError> {
    let (container, key) = parse_object_source(url_str, schemes)?;
    if !allowed.is_empty()
        && !allowed
            .iter()
            .any(|allowed_name| allowed_name == &container)
    {
        return Err(GatewayError::forbidden(
            "Object storage container is not allowed",
        ));
    }
    if endpoint.trim().is_empty() {
        return Err(GatewayError::unprocessable(
            endpoint_missing_error.to_string(),
        ));
    }
    let token_header = token_header.filter(|(_, token)| !token.is_empty());
    if token_header.is_none() && token_missing_error != "none" {
        return Err(GatewayError::unprocessable(token_missing_error.to_string()));
    }
    let base = validate_http_url(endpoint.trim(), config).await?;
    let encoded_key = key
        .split('/')
        .map(|segment| s3_uri_encode(segment, false))
        .collect::<Vec<_>>()
        .join("/");
    let (object_url, _) = object_url_with_path(
        &base,
        &format!("/{}/{}", s3_uri_encode(&container, false), encoded_key),
    )?;
    let mut request = client.get(object_url.clone());
    if let Some((name, token)) = token_header {
        request = request.header(name, token);
    }
    let timeout = Duration::from_millis(config.timeout_ms.max(100));
    let response = tokio::time::timeout(timeout, request.send())
        .await
        .map_err(|_| GatewayError::unprocessable("Timed out fetching object storage source"))?
        .map_err(|err| {
            let msg = err.to_string();
            if msg.contains("Blocked source IP address") {
                GatewayError::forbidden("Blocked source IP address")
            } else if err.is_timeout() {
                GatewayError::unprocessable("Timed out fetching object storage source")
            } else {
                GatewayError::not_found("Failed to fetch object storage source")
            }
        })?;
    if response.status().as_u16() == 404 || response.status().as_u16() == 410 {
        return Err(GatewayError::not_found(
            "Object storage source returned 404",
        ));
    }
    if !response.status().is_success() {
        return Err(GatewayError::unprocessable(format!(
            "Object storage source returned HTTP {}",
            response.status().as_u16()
        )));
    }
    Ok((response, object_url))
}

#[allow(clippy::too_many_arguments)]
async fn fetch_flat_object_source(
    url_str: &str,
    schemes: &[&str],
    config: &ImgproxyConfig,
    client: &Client,
    max_bytes: usize,
    endpoint: &str,
    token_header: Option<(&str, &str)>,
    allowed: &[String],
    endpoint_missing_error: &str,
    token_missing_error: &str,
) -> Result<FetchedSource, GatewayError> {
    let (response, object_url) = send_flat_object_request(
        url_str,
        schemes,
        config,
        client,
        endpoint,
        token_header,
        allowed,
        endpoint_missing_error,
        token_missing_error,
    )
    .await?;
    read_bounded_response(response, &object_url, max_bytes).await
}

#[allow(clippy::too_many_arguments)]
async fn fetch_flat_object_raw_stream(
    url_str: &str,
    schemes: &[&str],
    config: &ImgproxyConfig,
    client: &Client,
    max_bytes: usize,
    endpoint: &str,
    token_header: Option<(&str, &str)>,
    allowed: &[String],
    endpoint_missing_error: &str,
    token_missing_error: &str,
) -> Result<RawSourceStream, GatewayError> {
    let timeout = stream_idle_timeout(config);
    let pre_response_deadline = tokio::time::Instant::now() + timeout;
    let (response, object_url) = tokio::time::timeout_at(
        pre_response_deadline,
        send_flat_object_request(
            url_str,
            schemes,
            config,
            client,
            endpoint,
            token_header,
            allowed,
            endpoint_missing_error,
            token_missing_error,
        ),
    )
    .await
    .map_err(|_| GatewayError::unprocessable("Timed out fetching object storage source"))??;
    // Flat object responses without Content-Length cannot enforce the size
    // limit before committing HTTP 200. Stage them bounded so oversized
    // responses still return 413, matching the previous buffered behavior.
    // Reuse the header-fetch deadline across both stages.
    if response.content_length().is_none() {
        let remaining =
            pre_response_deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(GatewayError::unprocessable(
                "Timed out fetching object storage source",
            ));
        }
        let fetched = tokio::time::timeout(
            remaining,
            read_bounded_response(response, &object_url, max_bytes),
        )
        .await
        .map_err(|_| GatewayError::unprocessable("Timed out fetching object storage source"))??;
        return Ok(RawSourceStream::Buffered(fetched));
    }
    let upstream_budget =
        pre_response_deadline.saturating_duration_since(tokio::time::Instant::now());
    if upstream_budget.is_zero() {
        return Err(GatewayError::unprocessable(
            "Timed out fetching object storage source",
        ));
    }
    bounded_response_stream(
        response,
        &object_url,
        max_bytes,
        timeout,
        upstream_budget,
        pre_response_deadline,
        true,
    )
}

async fn fetch_gcs_source(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    max_bytes: usize,
) -> Result<FetchedSource, GatewayError> {
    let token = config.gcs_access_token.trim();
    let auth_header = (!token.is_empty()).then(|| format!("Bearer {token}"));
    fetch_flat_object_source(
        url_str,
        &["gs://"],
        config,
        client,
        max_bytes,
        &config.gcs_endpoint,
        auth_header.as_deref().map(|v| ("authorization", v)),
        &config.gcs_allowed_buckets,
        "GCS source requires IMGPROXY_GCS_ENDPOINT",
        "GCS source requires IMGPROXY_GCS_ACCESS_TOKEN",
    )
    .await
}

async fn fetch_gcs_raw_stream(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    max_bytes: usize,
) -> Result<RawSourceStream, GatewayError> {
    let token = config.gcs_access_token.trim();
    let auth_header = (!token.is_empty()).then(|| format!("Bearer {token}"));
    fetch_flat_object_raw_stream(
        url_str,
        &["gs://"],
        config,
        client,
        max_bytes,
        &config.gcs_endpoint,
        auth_header.as_deref().map(|v| ("authorization", v)),
        &config.gcs_allowed_buckets,
        "GCS source requires IMGPROXY_GCS_ENDPOINT",
        "GCS source requires IMGPROXY_GCS_ACCESS_TOKEN",
    )
    .await
}

async fn fetch_swift_source(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    max_bytes: usize,
) -> Result<FetchedSource, GatewayError> {
    fetch_flat_object_source(
        url_str,
        &["swift://"],
        config,
        client,
        max_bytes,
        &config.swift_endpoint,
        Some(("x-auth-token", config.swift_token.trim())),
        &config.swift_allowed_containers,
        "Swift source requires IMGPROXY_SWIFT_ENDPOINT",
        "Swift source requires IMGPROXY_SWIFT_TOKEN",
    )
    .await
}

async fn fetch_swift_raw_stream(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    max_bytes: usize,
) -> Result<RawSourceStream, GatewayError> {
    fetch_flat_object_raw_stream(
        url_str,
        &["swift://"],
        config,
        client,
        max_bytes,
        &config.swift_endpoint,
        Some(("x-auth-token", config.swift_token.trim())),
        &config.swift_allowed_containers,
        "Swift source requires IMGPROXY_SWIFT_ENDPOINT",
        "Swift source requires IMGPROXY_SWIFT_TOKEN",
    )
    .await
}

fn azure_cache_key(
    container: &str,
    config: &ImgproxyConfig,
    endpoint: &str,
    account: &str,
    streaming: bool,
) -> ObjectStoreCacheKey {
    ObjectStoreCacheKey::Azure {
        container: container.to_string(),
        account: account.to_string(),
        endpoint: endpoint.to_string(),
        sas_token: config
            .azure_sas_token
            .trim()
            .trim_start_matches('?')
            .to_string(),
        key: config.azure_key.trim().to_string(),
        streaming,
        timeout_ms: config.timeout_ms,
    }
}

async fn open_azure_store(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    cache: &ObjectStoreCache,
    streaming: bool,
) -> Result<OpenedObjectStore, GatewayError> {
    let (container, key) = parse_object_source(url_str, &["az://", "azure://"])?;
    if !config.azure_allowed_containers.is_empty()
        && !config
            .azure_allowed_containers
            .iter()
            .any(|name| name == &container)
    {
        return Err(GatewayError::forbidden(
            "Azure container is not in IMGPROXY_AZURE_ALLOWED_CONTAINERS",
        ));
    }
    let endpoint = if config.azure_endpoint.trim().is_empty() {
        if config.azure_account.trim().is_empty() {
            return Err(GatewayError::unprocessable(
                "Azure source requires IMGPROXY_AZURE_ENDPOINT or IMGPROXY_AZURE_ACCOUNT",
            ));
        }
        format!(
            "https://{}.blob.core.windows.net",
            config.azure_account.trim()
        )
    } else {
        config.azure_endpoint.trim().to_string()
    };
    let account = if config.azure_account.trim().is_empty() {
        "azure"
    } else {
        config.azure_account.trim()
    };

    let cache_key = azure_cache_key(&container, config, &endpoint, account, streaming);
    let store = if let Some(cached) = cache.get(&cache_key) {
        cached
    } else {
        let validated_base = validate_http_url(&endpoint, config).await?;
        let endpoint_clean = validated_base.as_str().trim_end_matches('/').to_string();

        let mut builder = MicrosoftAzureBuilder::new()
            .with_container_name(&container)
            .with_account(account)
            .with_endpoint(endpoint_clean)
            .with_allow_http(true)
            .with_retry(RetryConfig {
                max_retries: 0,
                ..RetryConfig::default()
            })
            .with_client_options(build_object_store_client_options(config, streaming))
            .with_http_connector(SsrfObjectStoreConnector {
                client: client.clone(),
            });

        if !config.azure_sas_token.trim().is_empty() {
            let sas = config.azure_sas_token.trim().trim_start_matches('?');
            let pairs: Vec<(String, String)> = url::form_urlencoded::parse(sas.as_bytes())
                .into_owned()
                .collect();
            builder = builder.with_sas_authorization(pairs);
        } else {
            if config.azure_account.trim().is_empty() || config.azure_key.trim().is_empty() {
                return Err(GatewayError::unprocessable(
                    "Azure SharedKey auth requires IMGPROXY_AZURE_ACCOUNT and IMGPROXY_AZURE_KEY",
                ));
            }
            STANDARD.decode(config.azure_key.trim()).map_err(|_| {
                GatewayError::unprocessable("IMGPROXY_AZURE_KEY must be valid Base64")
            })?;
            builder = builder.with_access_key(config.azure_key.trim());
        }

        let built = builder.build().map_err(|err| {
            GatewayError::unprocessable(format!("Invalid Azure configuration: {err}"))
        })?;
        let store: Arc<dyn ObjectStore> = Arc::new(built);
        cache.insert(cache_key, store.clone());
        store
    };
    let obj_path =
        ObjectPath::parse(&key).map_err(|_| GatewayError::bad_request("Invalid Azure blob key"))?;

    Ok(OpenedObjectStore {
        store,
        obj_path,
        key,
        not_found_msg: "Azure blob returned 404",
    })
}

async fn fetch_azure_source(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    cache: &ObjectStoreCache,
    max_bytes: usize,
) -> Result<FetchedSource, GatewayError> {
    let OpenedObjectStore {
        store,
        obj_path,
        key,
        not_found_msg,
    } = open_azure_store(url_str, config, client, cache, false).await?;
    read_bounded_object_store(store.as_ref(), &obj_path, &key, max_bytes, not_found_msg).await
}

pub async fn fetch_source(
    source: &SourceRef,
    config: &ImgproxyConfig,
    client: &Client,
    store_cache: &ObjectStoreCache,
    allowed_sources: &AllowedSources,
    max_file_size: usize,
    hashsum: Option<&Hashsum>,
) -> Result<FetchedSource, GatewayError> {
    let resolved = resolve_source_url(source, config)?;
    if !allowed_sources.is_allowed(&resolved) {
        return Err(GatewayError::forbidden("Source URL is not allowed"));
    }

    let max_bytes = effective_max_bytes(max_file_size);
    let fetched = if resolved.starts_with("data:") {
        decode_data_url(&resolved, max_bytes)?
    } else if resolved.starts_with("local://") {
        read_local_file(&resolved, config, max_bytes).await?
    } else if resolved.starts_with("s3://") {
        fetch_s3_source(&resolved, config, client, store_cache, max_bytes).await?
    } else if resolved.starts_with("gs://") {
        fetch_gcs_source(&resolved, config, client, max_bytes).await?
    } else if resolved.starts_with("az://") || resolved.starts_with("azure://") {
        fetch_azure_source(&resolved, config, client, store_cache, max_bytes).await?
    } else if resolved.starts_with("swift://") {
        fetch_swift_source(&resolved, config, client, max_bytes).await?
    } else {
        let (response, final_url) =
            open_http_response(&resolved, config, client, Some(allowed_sources)).await?;
        read_bounded_response(response, &final_url, max_bytes).await?
    };

    if let Some(expected) = hashsum {
        verify_hashsum(&fetched.bytes, expected)?;
    }

    Ok(fetched)
}

#[allow(clippy::too_many_arguments)]
pub async fn fetch_raw_stream(
    source: &SourceRef,
    config: &ImgproxyConfig,
    client: &Client,
    stream_client: &Client,
    store_cache: &ObjectStoreCache,
    allowed_sources: &AllowedSources,
    max_file_size: usize,
    hashsum: Option<&Hashsum>,
    has_fallback: bool,
) -> Result<RawSourceStream, GatewayError> {
    let needs_hash = hashsum
        .map(|h| !h.kind.trim().is_empty() && !h.kind.trim().eq_ignore_ascii_case("none"))
        .unwrap_or(false);
    if needs_hash || has_fallback {
        let fetched = fetch_source(
            source,
            config,
            client,
            store_cache,
            allowed_sources,
            max_file_size,
            hashsum,
        )
        .await?;
        return Ok(RawSourceStream::Buffered(fetched));
    }

    let resolved = resolve_source_url(source, config)?;
    if !allowed_sources.is_allowed(&resolved) {
        return Err(GatewayError::forbidden("Source URL is not allowed"));
    }

    let max_bytes = effective_max_bytes(max_file_size);
    let idle_timeout = stream_idle_timeout(config);

    if resolved.starts_with("s3://") {
        let opened = open_s3_store(&resolved, config, stream_client, store_cache, true).await?;
        return read_object_store_raw_stream(opened, max_bytes, idle_timeout).await;
    }
    if resolved.starts_with("gs://") {
        return fetch_gcs_raw_stream(&resolved, config, stream_client, max_bytes).await;
    }
    if resolved.starts_with("az://") || resolved.starts_with("azure://") {
        let opened = open_azure_store(&resolved, config, stream_client, store_cache, true).await?;
        return read_object_store_raw_stream(opened, max_bytes, idle_timeout).await;
    }
    if resolved.starts_with("swift://") {
        return fetch_swift_raw_stream(&resolved, config, stream_client, max_bytes).await;
    }

    if resolved.starts_with("data:") {
        return Ok(RawSourceStream::Buffered(decode_data_url(
            &resolved, max_bytes,
        )?));
    }
    if resolved.starts_with("local://") {
        return Ok(RawSourceStream::Buffered(
            read_local_file(&resolved, config, max_bytes).await?,
        ));
    }

    let pre_response_deadline = tokio::time::Instant::now() + idle_timeout;
    let (response, final_url) = tokio::time::timeout_at(
        pre_response_deadline,
        open_http_response(&resolved, config, stream_client, Some(allowed_sources)),
    )
    .await
    .map_err(|_| GatewayError::unprocessable("Timed out fetching source image"))??;
    let upstream_budget =
        pre_response_deadline.saturating_duration_since(tokio::time::Instant::now());
    if upstream_budget.is_zero() {
        return Err(GatewayError::unprocessable(
            "Timed out fetching source image",
        ));
    }
    bounded_response_stream(
        response,
        &final_url,
        max_bytes,
        idle_timeout,
        upstream_budget,
        pre_response_deadline,
        false,
    )
}

fn bounded_response_stream(
    response: Response,
    final_url: &Url,
    max_bytes: usize,
    idle_timeout: Duration,
    upstream_budget: Duration,
    pre_response_deadline: tokio::time::Instant,
    allow_magic_mime_detection: bool,
) -> Result<RawSourceStream, GatewayError> {
    let content_length = response.content_length();
    if let Some(len) = content_length {
        if len as usize > max_bytes {
            return Err(GatewayError::payload_too_large(
                "Source file exceeds maximum allowed size",
            ));
        }
    }
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let extension = infer_extension_from_path(final_url.path()).or_else(|| {
        content_type
            .as_deref()
            .and_then(extension_from_content_type)
    });
    let stream = bounded_stream(
        response.bytes_stream(),
        max_bytes,
        idle_timeout,
        upstream_budget,
        "Failed reading source",
    );

    Ok(RawSourceStream::Stream {
        stream,
        content_type,
        content_length,
        extension,
        allow_magic_mime_detection,
        pre_response_deadline,
    })
}

pub async fn fetch_auxiliary_image(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    max_bytes: usize,
) -> Result<FetchedSource, GatewayError> {
    let resolved = if has_scheme(url_str) || config.base_url.is_empty() {
        url_str.trim().to_string()
    } else {
        let base_str = if config.base_url.ends_with('/') {
            config.base_url.clone()
        } else {
            format!("{}/", config.base_url)
        };
        let base = Url::parse(&base_str)
            .map_err(|_| GatewayError::bad_request("Invalid IMGPROXY_BASE_URL"))?;
        base.join(url_str.trim().trim_start_matches('/'))
            .map_err(|_| GatewayError::bad_request("Invalid auxiliary image URL"))?
            .to_string()
    };

    if resolved.starts_with("data:") {
        return decode_data_url(&resolved, max_bytes);
    }
    if resolved.starts_with("local://") {
        return read_local_file(&resolved, config, max_bytes).await;
    }
    let (response, final_url) = open_http_response(&resolved, config, client, None).await?;
    read_bounded_response(response, &final_url, max_bytes).await
}

pub async fn fetch_watermark(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
) -> Result<Vec<u8>, GatewayError> {
    let fetched = fetch_auxiliary_image(url_str, config, client, MAX_WATERMARK_BYTES).await?;
    Ok(fetched.bytes)
}

pub async fn fetch_fallback_image(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    max_file_size: usize,
) -> Result<FetchedSource, GatewayError> {
    fetch_auxiliary_image(url_str, config, client, effective_max_bytes(max_file_size)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globset_allowed_sources_matches_cross_segment_and_ipv6_urls() {
        let allowed = vec![
            "https://cdn.supacloud.local/*".to_string(),
            "s3://tenant-*/images/*.png".to_string(),
            "http://[::1]:9000/*".to_string(),
        ];
        assert!(is_source_allowed(
            "https://cdn.supacloud.local/a/b/c.webp",
            &allowed
        ));
        assert!(is_source_allowed(
            "s3://tenant-alpha/images/logo.png",
            &allowed
        ));
        assert!(is_source_allowed("http://[::1]:9000/test.png", &allowed));
        assert!(!is_source_allowed(
            "https://untrusted.invalid/a.png",
            &allowed
        ));
    }

    #[test]
    fn precompiled_allowed_sources_matches_without_rebuilding_globset() {
        let unrestricted = AllowedSources::new(&[]);
        assert!(unrestricted.is_allowed("https://any.example.com/image.png"));

        let allowed = AllowedSources::new(&[
            "https://cdn.supacloud.local/*".to_string(),
            "s3://tenant-*/images/*.png".to_string(),
            "http://[::1]:9000/*".to_string(),
        ]);
        for url in [
            "https://cdn.supacloud.local/a/b/c.webp",
            "s3://tenant-alpha/images/logo.png",
            "http://[::1]:9000/test.png",
        ] {
            assert!(allowed.is_allowed(url), "expected allowed: {url}");
        }
        assert!(!allowed.is_allowed("https://untrusted.invalid/a.png"));
        assert!(!allowed.is_allowed("s3://tenant-alpha/videos/clip.mp4"));
    }

    #[test]
    fn jiff_formats_rfc1123_utc_timestamps() {
        let ts = jiff::Timestamp::from_second(1_700_000_000).unwrap();
        assert_eq!(
            format_rfc1123_timestamp(ts),
            "Tue, 14 Nov 2023 22:13:20 GMT"
        );
    }

    #[tokio::test]
    async fn object_store_raw_stream_returns_streaming_variant() {
        let store = object_store::memory::InMemory::new();
        let obj_path = ObjectPath::from("dir/sample.bin");
        let payload = Bytes::from_static(b"hello-streamed-object");
        store
            .put(&obj_path, payload.clone().into())
            .await
            .expect("put test object");

        let opened = OpenedObjectStore {
            store: Arc::new(store),
            obj_path,
            key: "dir/sample.bin".to_string(),
            not_found_msg: "Object not found",
        };
        let raw = read_object_store_raw_stream(opened, 1024, Duration::from_secs(1))
            .await
            .expect("raw stream");
        match raw {
            RawSourceStream::Stream {
                stream,
                content_type,
                content_length,
                extension,
                ..
            } => {
                assert_eq!(content_length, Some(payload.len() as u64));
                assert_eq!(content_type, None);
                assert_eq!(extension.as_deref(), Some("bin"));
                let mut stream = stream;
                let mut body = Vec::new();
                while let Some(chunk) = stream.next().await {
                    body.extend_from_slice(&chunk.expect("stream chunk"));
                }
                assert_eq!(body, payload.as_ref());
            }
            RawSourceStream::Buffered(_) => panic!("expected streamed raw object"),
        }
    }

    #[tokio::test]
    async fn object_store_raw_stream_rejects_oversized_object_metadata() {
        let store = object_store::memory::InMemory::new();
        let obj_path = ObjectPath::from("dir/too-big.bin");
        store
            .put(&obj_path, Bytes::from_static(b"0123456789").into())
            .await
            .expect("put test object");

        let opened = OpenedObjectStore {
            store: Arc::new(store),
            obj_path,
            key: "dir/too-big.bin".to_string(),
            not_found_msg: "Object not found",
        };
        let err = match read_object_store_raw_stream(opened, 4, Duration::from_secs(1)).await {
            Ok(_) => panic!("oversized object should be rejected"),
            Err(err) => err,
        };
        assert!(err.to_string().contains("maximum allowed size"));
    }

    #[tokio::test]
    async fn object_store_cache_reuses_s3_clients_per_configuration_and_streaming_mode() {
        let config = ImgproxyConfig {
            allow_loopback: true,
            s3_endpoint: "http://127.0.0.1:9000".to_string(),
            s3_access_key_id: "access".to_string(),
            s3_secret_access_key: "secret".to_string(),
            s3_path_style: true,
            ..ImgproxyConfig::default()
        };
        let client = build_http_client(&config).expect("client");
        let cache = ObjectStoreCache::default();

        let first = open_s3_store("s3://bucket/images/a.png", &config, &client, &cache, false)
            .await
            .expect("open first object");
        let second = open_s3_store("s3://bucket/images/b.png", &config, &client, &cache, false)
            .await
            .expect("open second object");
        assert!(Arc::ptr_eq(&first.store, &second.store));
        assert_eq!(cache.len(), 1);

        let streamed = open_s3_store("s3://bucket/images/a.png", &config, &client, &cache, true)
            .await
            .expect("open streaming object");
        assert!(!Arc::ptr_eq(&first.store, &streamed.store));
        assert_eq!(cache.len(), 2);

        let other_bucket =
            open_s3_store("s3://other/images/a.png", &config, &client, &cache, false)
                .await
                .expect("open other bucket");
        assert!(!Arc::ptr_eq(&first.store, &other_bucket.store));
        assert_eq!(cache.len(), 3);
    }

    #[test]
    fn object_store_cache_caps_entries() {
        let cache = ObjectStoreCache::default();
        let config = ImgproxyConfig::default();
        for index in 0..MAX_OBJECT_STORE_CACHE_ENTRIES + 8 {
            let key = s3_cache_key(&format!("bucket-{index}"), &config, false);
            cache.insert(key, Arc::new(object_store::memory::InMemory::new()));
        }
        assert_eq!(cache.len(), MAX_OBJECT_STORE_CACHE_ENTRIES);

        let existing = s3_cache_key("bucket-0", &config, false);
        let replacement: Arc<dyn ObjectStore> = Arc::new(object_store::memory::InMemory::new());
        cache.insert(existing.clone(), replacement.clone());
        assert!(Arc::ptr_eq(
            &cache.get(&existing).expect("existing entry"),
            &replacement
        ));
        assert_eq!(cache.len(), MAX_OBJECT_STORE_CACHE_ENTRIES);
    }

    #[tokio::test]
    async fn bounded_stream_excludes_downstream_backpressure_from_total_budget() {
        let upstream = futures_util::stream::once(async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok::<Bytes, std::io::Error>(Bytes::from_static(b"late"))
        });
        let mut stream = bounded_stream(
            upstream,
            1024,
            Duration::from_millis(100),
            Duration::from_millis(150),
            "test",
        );
        // Pause longer than the total upstream budget before polling. This
        // models downstream backpressure and must not consume the budget.
        tokio::time::sleep(Duration::from_millis(250)).await;
        let chunk = stream.next().await.expect("chunk").expect("chunk ok");
        assert_eq!(chunk.as_ref(), b"late");
    }

    #[tokio::test]
    async fn bounded_stream_bounds_cumulative_upstream_wait() {
        let upstream = futures_util::stream::unfold(0u8, |i| async move {
            tokio::time::sleep(Duration::from_millis(60)).await;
            if i < 10 {
                Some((Ok::<Bytes, std::io::Error>(Bytes::from_static(b"x")), i + 1))
            } else {
                None
            }
        });
        let mut stream = bounded_stream(
            upstream,
            1024,
            Duration::from_millis(100),
            Duration::from_millis(150),
            "test",
        );
        let mut saw_timeout = false;
        for _ in 0..10 {
            match stream.next().await {
                Some(Ok(_)) => continue,
                Some(Err(err)) => {
                    saw_timeout = err.kind() == std::io::ErrorKind::TimedOut;
                    break;
                }
                None => break,
            }
        }
        assert!(
            saw_timeout,
            "trickling upstream must exhaust cumulative total wait budget"
        );
    }
}
