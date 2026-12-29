use super::*;

pub(super) struct OpenedObjectStore {
    pub(super) store: Arc<dyn ObjectStore>,
    pub(super) obj_path: ObjectPath,
    pub(super) key: String,
    pub(super) not_found_msg: &'static str,
}

pub(super) const MAX_OBJECT_STORE_CACHE_ENTRIES: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) enum ObjectStoreCacheKey {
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

pub struct ObjectStoreCache {
    entries: moka::sync::Cache<ObjectStoreCacheKey, Arc<dyn ObjectStore>>,
}

impl Default for ObjectStoreCache {
    fn default() -> Self {
        Self {
            entries: moka::sync::Cache::builder()
                .max_capacity(MAX_OBJECT_STORE_CACHE_ENTRIES as u64)
                .time_to_idle(Duration::from_secs(600))
                .time_to_live(Duration::from_secs(3600))
                .build(),
        }
    }
}

impl ObjectStoreCache {
    pub(super) fn get(&self, key: &ObjectStoreCacheKey) -> Option<Arc<dyn ObjectStore>> {
        self.entries.get(key)
    }

    pub(super) fn insert(&self, key: ObjectStoreCacheKey, store: Arc<dyn ObjectStore>) {
        self.entries.insert(key, store);
    }

    pub fn len(&self) -> usize {
        self.entries.run_pending_tasks();
        self.entries.entry_count() as usize
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

pub(super) fn map_object_store_error(
    err: ObjectStoreError,
    not_found_msg: &'static str,
) -> GatewayError {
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

pub(super) async fn read_bounded_object_store(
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

pub(super) async fn read_object_store_raw_stream(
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

pub(super) async fn read_local_file(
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

pub(super) async fn validate_http_url(
    url_str: &str,
    config: &ImgproxyConfig,
) -> Result<Url, GatewayError> {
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

pub(super) async fn open_http_response(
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

pub(super) async fn read_bounded_response(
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

pub(super) fn s3_uri_encode(input: &str, encode_slash: bool) -> String {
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

pub(super) fn parse_object_source(
    url_str: &str,
    schemes: &[&str],
) -> Result<(String, String), GatewayError> {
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

pub(super) fn build_object_store_client_options(
    config: &ImgproxyConfig,
    streaming: bool,
) -> ClientOptions {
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

pub(super) fn req_user_agent() -> axum::http::HeaderValue {
    axum::http::HeaderValue::from_static(concat!("supacloud-image/", env!("CARGO_PKG_VERSION")))
}

pub(super) fn s3_cache_key(
    bucket: &str,
    config: &ImgproxyConfig,
    streaming: bool,
) -> ObjectStoreCacheKey {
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
