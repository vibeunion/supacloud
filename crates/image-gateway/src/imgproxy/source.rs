use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aes::{Aes128, Aes192, Aes256};
use axum::body::Bytes;
use axum::http::HeaderMap;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use futures_util::{Stream, StreamExt};
use hmac::{Hmac, Mac};
use md5::{Digest as Md5Digest, Md5};
use percent_encoding::percent_decode_str;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::{CONTENT_TYPE, LOCATION};
use reqwest::redirect::Policy;
use reqwest::{Client, Response};
use sha1::Sha1;
use sha2::{Sha256, Sha512};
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
    let resolver = Arc::new(SsrfSafeResolver {
        policy: SsrfPolicy::from(config),
    });
    Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_millis(config.timeout_ms.max(100)))
        .dns_resolver(resolver)
        .user_agent(concat!("supacloud-image/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|err| GatewayError::internal(format!("Failed to initialize HTTP client: {err}")))
}

fn is_blocked_ipv4(ip: Ipv4Addr, policy: &SsrfPolicy) -> bool {
    let octets = ip.octets();
    let is_loopback = ip.is_loopback();
    let is_link_local = ip.is_link_local();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64;
    let is_benchmark = octets[0] == 198 && (octets[1] == 18 || octets[1] == 19);
    let is_ietf_protocol = octets[0] == 192 && octets[1] == 0 && octets[2] == 0;
    let is_private = ip.is_private() || is_cgnat;

    if is_loopback && !policy.allow_loopback {
        return true;
    }
    if is_link_local && !policy.allow_link_local {
        return true;
    }
    if is_private && !policy.allow_private {
        return true;
    }
    ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        || is_benchmark
        || is_ietf_protocol
}

fn is_blocked_ipv6(ip: Ipv6Addr, policy: &SsrfPolicy) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_blocked_ipv4(mapped, policy);
    }
    let segments = ip.segments();
    let is_loopback = ip.is_loopback();
    let is_link_local = (segments[0] & 0xffc0) == 0xfe80;
    let is_unique_local = (segments[0] & 0xfe00) == 0xfc00;
    let is_documentation = segments[0] == 0x2001 && segments[1] == 0x0db8;

    if is_loopback && !policy.allow_loopback {
        return true;
    }
    if is_link_local && !policy.allow_link_local {
        return true;
    }
    if is_unique_local && !policy.allow_private {
        return true;
    }
    ip.is_unspecified() || ip.is_multicast() || is_documentation
}

fn is_blocked_ip(ip: IpAddr, policy: &SsrfPolicy) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4, policy),
        IpAddr::V6(v6) => is_blocked_ipv6(v6, policy),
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

fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (None, 0usize);

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_p = Some(pi);
            star_t = ti;
            pi += 1;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }

    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

pub fn is_source_allowed(url_str: &str, allowed_sources: &[String]) -> bool {
    if allowed_sources.is_empty() {
        return true;
    }
    allowed_sources
        .iter()
        .any(|pattern| glob_match(pattern, url_str))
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

    let rel_path = Path::new(rel_decoded.trim_start_matches('/'));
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
    let joined: PathBuf = root_canon.join(rel_path);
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

    let bytes = tokio::fs::read(&file_canon)
        .await
        .map_err(|_| GatewayError::not_found("Failed to read local source file"))?;
    if bytes.len() > max_bytes {
        return Err(GatewayError::payload_too_large(
            "Source file exceeds maximum allowed size",
        ));
    }

    let extension = infer_extension_from_path(&file_canon.to_string_lossy());
    let size = bytes.len();
    Ok(FetchedSource {
        bytes,
        content_type: None,
        extension,
        size,
    })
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
    check_allowed_sources: bool,
) -> Result<(Response, Url), GatewayError> {
    let mut current_url = validate_http_url(url_str, config).await?;

    for _hop in 0..=config.max_redirects {
        if check_allowed_sources
            && !is_source_allowed(current_url.as_str(), &config.allowed_sources)
        {
            return Err(GatewayError::forbidden("Source URL is not allowed"));
        }

        let response = client
            .get(current_url.clone())
            .send()
            .await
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

fn parse_s3_source(url_str: &str) -> Result<(String, String), GatewayError> {
    let rest = url_str
        .strip_prefix("s3://")
        .ok_or_else(|| GatewayError::bad_request("Invalid s3:// source URL"))?;
    let (bucket, key) = rest
        .split_once('/')
        .filter(|(bucket, key)| !bucket.is_empty() && !key.is_empty())
        .ok_or_else(|| GatewayError::bad_request("s3:// source requires bucket and key"))?;
    if bucket.contains('?') || bucket.contains('#') || bucket == "." || bucket == ".." {
        return Err(GatewayError::bad_request("Invalid S3 bucket name"));
    }
    let decoded_key = percent_decode_str(key)
        .decode_utf8()
        .map_err(|_| GatewayError::bad_request("Invalid UTF-8 in S3 key"))?;
    if decoded_key.is_empty() {
        return Err(GatewayError::bad_request("S3 object key is empty"));
    }
    if decoded_key
        .split('/')
        .any(|segment| segment == "." || segment == "..")
    {
        return Err(GatewayError::bad_request(
            "S3 object key must not contain . or .. path segments",
        ));
    }
    Ok((bucket.to_string(), decoded_key.into_owned()))
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn utc_civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

fn amz_date_now() -> (String, String) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = utc_civil_from_days(days);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    let date = format!("{year:04}{month:02}{day:02}");
    let timestamp = format!("{date}T{hour:02}{minute:02}{second:02}Z");
    (date, timestamp)
}

#[allow(clippy::too_many_arguments)]
fn sign_s3_get(
    method: &str,
    canonical_uri: &str,
    host: &str,
    region: &str,
    access_key: &str,
    secret_key: &str,
    session_token: &str,
    now: Option<(String, String)>,
) -> HeaderMap {
    let payload_hash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    let (date, timestamp) = now.unwrap_or_else(amz_date_now);
    let mut canonical_headers =
        format!("host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{timestamp}\n");
    let signed_headers = if session_token.is_empty() {
        "host;x-amz-content-sha256;x-amz-date".to_string()
    } else {
        canonical_headers.push_str(&format!("x-amz-security-token:{session_token}\n"));
        "host;x-amz-content-sha256;x-amz-date;x-amz-security-token".to_string()
    };
    let canonical_request = format!(
        "{method}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );
    let canonical_hash = hex::encode(Sha256::digest(canonical_request.as_bytes()));
    let scope = format!("{date}/{region}/s3/aws4_request");
    let string_to_sign = format!("AWS4-HMAC-SHA256\n{timestamp}\n{scope}\n{canonical_hash}");
    let k_date = hmac_sha256(format!("AWS4{secret_key}").as_bytes(), date.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));
    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={access_key}/{scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );
    let mut headers = HeaderMap::new();
    if let Ok(value) = reqwest::header::HeaderValue::from_str(&authorization) {
        headers.insert(reqwest::header::AUTHORIZATION, value);
    }
    if let Ok(value) = reqwest::header::HeaderValue::from_str(payload_hash) {
        headers.insert("x-amz-content-sha256", value);
    }
    if let Ok(value) = reqwest::header::HeaderValue::from_str(&timestamp) {
        headers.insert("x-amz-date", value);
    }
    if !session_token.is_empty() {
        if let Ok(value) = reqwest::header::HeaderValue::from_str(session_token) {
            headers.insert("x-amz-security-token", value);
        }
    }
    headers
}

async fn fetch_s3_source(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    max_bytes: usize,
) -> Result<FetchedSource, GatewayError> {
    let (bucket, key) = parse_s3_source(url_str)?;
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

    let endpoint = validate_http_url(config.s3_endpoint.trim(), config).await?;
    let base_path = endpoint.path().trim_end_matches('/');
    let encoded_key = key
        .split('/')
        .map(|segment| s3_uri_encode(segment, false))
        .collect::<Vec<_>>()
        .join("/");
    let mut object_url = endpoint.clone();
    let canonical_uri;
    if config.s3_path_style {
        let uri = format!(
            "{base_path}/{}/{}",
            s3_uri_encode(&bucket, false),
            encoded_key
        );
        canonical_uri = uri.clone();
        object_url.set_path(&uri);
    } else {
        let host = endpoint
            .host_str()
            .ok_or_else(|| GatewayError::bad_request("Invalid S3 endpoint host"))?;
        let virtual_host = format!("{bucket}.{host}");
        object_url
            .set_host(Some(&virtual_host))
            .map_err(|_| GatewayError::bad_request("Invalid S3 virtual host"))?;
        let uri = format!("{base_path}/{encoded_key}");
        canonical_uri = uri.clone();
        object_url.set_path(&uri);
    }
    object_url.set_query(None);
    let host = match object_url.port() {
        Some(port) => format!(
            "{}:{port}",
            object_url
                .host_str()
                .ok_or_else(|| GatewayError::bad_request("Invalid S3 endpoint host"))?
        ),
        None => object_url
            .host_str()
            .ok_or_else(|| GatewayError::bad_request("Invalid S3 endpoint host"))?
            .to_string(),
    };
    let signed_headers = sign_s3_get(
        "GET",
        &canonical_uri,
        &host,
        config.s3_region.trim(),
        config.s3_access_key_id.trim(),
        config.s3_secret_access_key.trim(),
        config.s3_session_token.trim(),
        None,
    );
    let mut request = client.get(object_url.clone());
    for (name, value) in signed_headers.iter() {
        request = request.header(name, value);
    }
    let response = request.send().await.map_err(|err| {
        let msg = err.to_string();
        if msg.contains("Blocked source IP address") {
            GatewayError::forbidden("Blocked source IP address")
        } else if err.is_timeout() {
            GatewayError::unprocessable("Timed out fetching S3 object")
        } else {
            GatewayError::not_found("Failed to fetch S3 object")
        }
    })?;
    if response.status().as_u16() == 404 || response.status().as_u16() == 410 {
        return Err(GatewayError::not_found(format!(
            "S3 object returned HTTP {}",
            response.status().as_u16()
        )));
    }
    if !response.status().is_success() {
        return Err(GatewayError::unprocessable(format!(
            "S3 object returned HTTP {}",
            response.status().as_u16()
        )));
    }
    read_bounded_response(response, &object_url, max_bytes).await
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

fn object_url_with_path(base: &Url, path: &str) -> Result<(Url, String), GatewayError> {
    let mut url = base.clone();
    let base_path = url.path().trim_end_matches('/');
    let canonical = format!("{base_path}{path}");
    url.set_path(&canonical);
    url.set_query(None);
    Ok((url, canonical))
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
    let response = request.send().await.map_err(|err| {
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
    read_bounded_response(response, &object_url, max_bytes).await
}

async fn fetch_gcs_source(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    max_bytes: usize,
) -> Result<FetchedSource, GatewayError> {
    fetch_flat_object_source(
        url_str,
        &["gs://"],
        config,
        client,
        max_bytes,
        &config.gcs_endpoint,
        Some((
            "authorization",
            &format!("Bearer {}", config.gcs_access_token),
        )),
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
        Some(("x-auth-token", &config.swift_token)),
        &config.swift_allowed_containers,
        "Swift source requires IMGPROXY_SWIFT_ENDPOINT",
        "Swift source requires IMGPROXY_SWIFT_TOKEN",
    )
    .await
}

fn rfc1123_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = utc_civil_from_days(days);
    let weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    let months = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let weekday = weekdays[((days + 4).rem_euclid(7)) as usize];
    let month_name = months[(month.saturating_sub(1) as usize).min(11)];
    format!(
        "{weekday}, {day:02} {month_name} {year:04} {:02}:{:02}:{:02} GMT",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

async fn fetch_azure_source(
    url_str: &str,
    config: &ImgproxyConfig,
    client: &Client,
    max_bytes: usize,
) -> Result<FetchedSource, GatewayError> {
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
    let base = validate_http_url(&endpoint, config).await?;
    let encoded_key = key
        .split('/')
        .map(|segment| s3_uri_encode(segment, false))
        .collect::<Vec<_>>()
        .join("/");
    let container_encoded = s3_uri_encode(&container, false);
    let (mut object_url, canonical_path) =
        object_url_with_path(&base, &format!("/{container_encoded}/{encoded_key}"))?;
    let mut request = client.get(object_url.clone());
    if !config.azure_sas_token.trim().is_empty() {
        let sas = config.azure_sas_token.trim().trim_start_matches('?');
        let prefix = object_url
            .query()
            .map(|q| format!("{q}&"))
            .unwrap_or_default();
        let query = format!("{prefix}{sas}");
        object_url.set_query(Some(&query));
        request = client.get(object_url.clone());
    } else {
        if config.azure_account.trim().is_empty() || config.azure_key.trim().is_empty() {
            return Err(GatewayError::unprocessable(
                "Azure SharedKey auth requires IMGPROXY_AZURE_ACCOUNT and IMGPROXY_AZURE_KEY",
            ));
        }
        let date = rfc1123_now();
        let version = "2021-12-02";
        let canonical_headers = format!("x-ms-date:{date}\nx-ms-version:{version}\n");
        let canonical_resource = format!("/{}{}", config.azure_account.trim(), canonical_path);
        let string_to_sign =
            format!("GET\n\n\n\n\n\n\n\n\n\n\n\n{canonical_headers}{canonical_resource}");
        let key_bytes = base64::engine::general_purpose::STANDARD
            .decode(config.azure_key.trim())
            .map_err(|_| GatewayError::unprocessable("IMGPROXY_AZURE_KEY must be valid Base64"))?;
        let signature = base64::engine::general_purpose::STANDARD
            .encode(hmac_sha256(&key_bytes, string_to_sign.as_bytes()));
        request = request
            .header("x-ms-date", date)
            .header("x-ms-version", version)
            .header(
                "authorization",
                format!("SharedKey {}:{signature}", config.azure_account.trim()),
            );
    }
    let response = request.send().await.map_err(|err| {
        let msg = err.to_string();
        if msg.contains("Blocked source IP address") {
            GatewayError::forbidden("Blocked source IP address")
        } else if err.is_timeout() {
            GatewayError::unprocessable("Timed out fetching Azure blob")
        } else {
            GatewayError::not_found("Failed to fetch Azure blob")
        }
    })?;
    if response.status().as_u16() == 404 || response.status().as_u16() == 410 {
        return Err(GatewayError::not_found("Azure blob returned 404"));
    }
    if !response.status().is_success() {
        return Err(GatewayError::unprocessable(format!(
            "Azure blob returned HTTP {}",
            response.status().as_u16()
        )));
    }
    read_bounded_response(response, &object_url, max_bytes).await
}

pub async fn fetch_source(
    source: &SourceRef,
    config: &ImgproxyConfig,
    client: &Client,
    max_file_size: usize,
    hashsum: Option<&Hashsum>,
) -> Result<FetchedSource, GatewayError> {
    let resolved = resolve_source_url(source, config)?;
    if !is_source_allowed(&resolved, &config.allowed_sources) {
        return Err(GatewayError::forbidden("Source URL is not allowed"));
    }

    let max_bytes = effective_max_bytes(max_file_size);
    let fetched = if resolved.starts_with("data:") {
        decode_data_url(&resolved, max_bytes)?
    } else if resolved.starts_with("local://") {
        read_local_file(&resolved, config, max_bytes).await?
    } else if resolved.starts_with("s3://") {
        fetch_s3_source(&resolved, config, client, max_bytes).await?
    } else if resolved.starts_with("gs://") {
        fetch_gcs_source(&resolved, config, client, max_bytes).await?
    } else if resolved.starts_with("az://") || resolved.starts_with("azure://") {
        fetch_azure_source(&resolved, config, client, max_bytes).await?
    } else if resolved.starts_with("swift://") {
        fetch_swift_source(&resolved, config, client, max_bytes).await?
    } else {
        let (response, final_url) = open_http_response(&resolved, config, client, true).await?;
        read_bounded_response(response, &final_url, max_bytes).await?
    };

    if let Some(expected) = hashsum {
        verify_hashsum(&fetched.bytes, expected)?;
    }

    Ok(fetched)
}

pub async fn fetch_raw_stream(
    source: &SourceRef,
    config: &ImgproxyConfig,
    client: &Client,
    max_file_size: usize,
    hashsum: Option<&Hashsum>,
) -> Result<RawSourceStream, GatewayError> {
    let needs_hash = hashsum
        .map(|h| !h.kind.trim().is_empty() && !h.kind.trim().eq_ignore_ascii_case("none"))
        .unwrap_or(false);
    if needs_hash {
        let fetched = fetch_source(source, config, client, max_file_size, hashsum).await?;
        return Ok(RawSourceStream::Buffered(fetched));
    }

    let resolved = resolve_source_url(source, config)?;
    if !is_source_allowed(&resolved, &config.allowed_sources) {
        return Err(GatewayError::forbidden("Source URL is not allowed"));
    }

    if resolved.starts_with("s3://")
        || resolved.starts_with("gs://")
        || resolved.starts_with("az://")
        || resolved.starts_with("azure://")
        || resolved.starts_with("swift://")
    {
        let fetched = fetch_source(source, config, client, max_file_size, hashsum).await?;
        return Ok(RawSourceStream::Buffered(fetched));
    }

    let max_bytes = effective_max_bytes(max_file_size);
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

    let (response, final_url) = open_http_response(&resolved, config, client, true).await?;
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

    let mut seen = 0usize;
    let stream = response.bytes_stream().map(move |item| {
        let chunk = item.map_err(std::io::Error::other)?;
        seen = seen.saturating_add(chunk.len());
        if seen > max_bytes {
            return Err(std::io::Error::other(
                "Source file exceeds maximum allowed size",
            ));
        }
        Ok(chunk)
    });

    Ok(RawSourceStream::Stream {
        stream: Box::pin(stream),
        content_type,
        content_length,
        extension,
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
    let (response, final_url) = open_http_response(&resolved, config, client, false).await?;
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
