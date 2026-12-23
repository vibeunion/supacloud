use super::*;

pub(super) async fn open_s3_store(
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

pub(super) async fn fetch_s3_source(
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

pub(super) fn object_url_with_path(base: &Url, path: &str) -> Result<(Url, String), GatewayError> {
    let mut url = base.clone();
    let base_path = url.path().trim_end_matches('/');
    let canonical = format!("{base_path}{path}");
    url.set_path(&canonical);
    url.set_query(None);
    Ok((url, canonical))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn send_flat_object_request(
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
pub(super) async fn fetch_flat_object_source(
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
pub(super) async fn fetch_flat_object_raw_stream(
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

pub(super) async fn fetch_gcs_source(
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

pub(super) async fn fetch_gcs_raw_stream(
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

pub(super) async fn fetch_swift_source(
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

pub(super) async fn fetch_swift_raw_stream(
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

pub(super) fn azure_cache_key(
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

pub(super) async fn open_azure_store(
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

pub(super) async fn fetch_azure_source(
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

pub(super) fn bounded_response_stream(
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
