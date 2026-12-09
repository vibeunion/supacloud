use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use aes::{Aes128, Aes192, Aes256};
use axum::body::Bytes;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use futures_util::{Stream, StreamExt};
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

const MAX_REDIRECTS: usize = 5;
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

    for _hop in 0..=MAX_REDIRECTS {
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
