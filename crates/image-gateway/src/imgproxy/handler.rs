use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::http::header::{
    ACCEPT, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_MAX_AGE, AUTHORIZATION, CACHE_CONTROL,
    CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE, ETAG, ORIGIN, VARY,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;

use crate::cache::ResultCache;
use crate::config::ImgproxyConfig;
use crate::engine::{default_output_format, process_image, MAX_IMAGE_PIXELS, MAX_PAYLOAD_BYTES};
use crate::error::{engine_headers, GatewayError, ENGINE_NAME};
use crate::imgproxy::info::build_info_json;
use crate::imgproxy::options::{create_info_request, parse_info_options, parse_processing_options};
use crate::imgproxy::signature::verify_signature;
use crate::imgproxy::source::{
    build_stream_http_client, fetch_fallback_image, fetch_raw_stream, fetch_source,
    fetch_watermark, resolve_source_url, AllowedSources, FetchedSource, ObjectStoreCache,
    RawSourceStream,
};
use crate::imgproxy::url::parse_imgproxy_path;
use crate::media::{
    detect_media_kind, inspect_pdf, inspect_video, render_pdf_page, render_video_animation,
    render_video_frame_with_keyframes, render_video_tile, MediaKind,
};
use crate::metrics;
use crate::types::{ImgproxyRequest, ProcessedImage, ResizeType, TargetFormat, TransformOptions};

const ENCODE_URI_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

#[derive(Clone)]
pub struct GatewayState {
    pub config: ImgproxyConfig,
    pub http_client: reqwest::Client,
    pub stream_http_client: reqwest::Client,
    pub media_semaphore: Arc<Semaphore>,
    pub cache: Arc<ResultCache>,
    pub allowed_sources: Arc<AllowedSources>,
    pub object_store_cache: Arc<ObjectStoreCache>,
}

impl GatewayState {
    pub fn from_config(config: ImgproxyConfig) -> Result<Self, GatewayError> {
        let http_client = crate::imgproxy::source::build_http_client(&config)?;
        let stream_http_client = build_stream_http_client(&config)?;
        let media_semaphore = Arc::new(Semaphore::new(config.media_max_concurrency.max(1)));
        let cache = Arc::new(ResultCache::new(
            config.internal_cache_max_bytes,
            config.internal_cache_max_entry_bytes,
            config.internal_cache_ttl_secs,
        ));
        let allowed_sources = Arc::new(AllowedSources::new(&config.allowed_sources));
        let object_store_cache = Arc::new(ObjectStoreCache::default());
        Ok(Self {
            config,
            http_client,
            stream_http_client,
            media_semaphore,
            cache,
            allowed_sources,
            object_store_cache,
        })
    }
}

pub fn cors_headers(config: &ImgproxyConfig, request_headers: &HeaderMap) -> HeaderMap {
    let mut headers = HeaderMap::new();
    let allow = config.allow_origin.trim();
    if allow.is_empty() {
        return headers;
    }

    let origin_value = if allow == "*" {
        "*".to_string()
    } else if let Some(req_origin) = request_headers.get(ORIGIN).and_then(|v| v.to_str().ok()) {
        let candidates: Vec<&str> = allow
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if candidates.contains(&req_origin) {
            req_origin.to_string()
        } else {
            candidates.first().copied().unwrap_or(allow).to_string()
        }
    } else {
        allow
            .split(',')
            .map(str::trim)
            .find(|s| !s.is_empty())
            .unwrap_or("*")
            .to_string()
    };

    if let Ok(val) = HeaderValue::from_str(&origin_value) {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, val);
    }
    headers.insert(
        ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, OPTIONS"),
    );
    headers.insert(
        ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Authorization, Accept, Content-Type"),
    );
    headers.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    headers
}

fn verify_bearer_auth(config: &ImgproxyConfig, headers: &HeaderMap) -> bool {
    if config.secret.is_empty() {
        return true;
    }
    let Some(auth) = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let expected = format!("Bearer {}", config.secret);
    auth.len() == expected.len() && bool::from(auth.as_bytes().ct_eq(expected.as_bytes()))
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn accepted_formats(headers: &HeaderMap) -> Vec<TargetFormat> {
    let accept = headers
        .get(ACCEPT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut formats = Vec::new();
    if accept.contains("image/avif") {
        formats.push(TargetFormat::Avif);
    }
    if accept.contains("image/webp") {
        formats.push(TargetFormat::Webp);
    }
    if accept.contains("image/jpeg") || accept.contains("image/jpg") {
        formats.push(TargetFormat::Jpeg);
    }
    if accept.contains("image/png") {
        formats.push(TargetFormat::Png);
    }
    formats
}

fn detect_format_from_magic(
    bytes: &[u8],
    extension: Option<&str>,
    content_type: Option<&str>,
) -> String {
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if matches!(brand, b"avif" | b"avis" | b"mif1" | b"msf1") {
            return "avif".to_string();
        }
    }
    if bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0x0a {
        return "jxl".to_string();
    }
    if bytes.len() >= 12
        && bytes[..12]
            == [
                0x00, 0x00, 0x00, 0x0c, b'J', b'X', b'L', b' ', 0x0d, 0x0a, 0x87, 0x0a,
            ]
    {
        return "jxl".to_string();
    }
    if let Ok(fmt) = image::guess_format(bytes) {
        return match fmt {
            image::ImageFormat::Jpeg => "jpeg",
            image::ImageFormat::Png => "png",
            image::ImageFormat::WebP => "webp",
            image::ImageFormat::Avif => "avif",
            image::ImageFormat::Gif => "gif",
            image::ImageFormat::Bmp => "bmp",
            image::ImageFormat::Tiff => "tiff",
            image::ImageFormat::Ico => "ico",
            other => other.extensions_str().first().copied().unwrap_or("unknown"),
        }
        .to_string();
    }
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(1024)]).to_ascii_lowercase();
    if head.contains("<svg") || (head.contains("<?xml") && head.contains("<svg")) {
        return "svg".to_string();
    }
    if let Some(ext) = extension {
        return match ext.to_ascii_lowercase().as_str() {
            "jpg" => "jpeg".to_string(),
            "tif" => "tiff".to_string(),
            other => other.to_string(),
        };
    }
    if let Some(ct) = content_type {
        let mime = ct
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if let Some(sub) = mime.strip_prefix("image/") {
            return match sub {
                "svg+xml" => "svg".to_string(),
                "x-icon" | "vnd.microsoft.icon" => "ico".to_string(),
                "jpg" => "jpeg".to_string(),
                other => other.to_string(),
            };
        }
    }
    "unknown".to_string()
}

fn has_conclusive_binary_image_signature(bytes: &[u8]) -> bool {
    if bytes.len() < 2 {
        return false;
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || (bytes.len() >= 3 && bytes.starts_with(&[0xff, 0xd8, 0xff]))
        || bytes.starts_with(b"GIF87a")
        || bytes.starts_with(b"GIF89a")
        || (bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP")
    {
        return true;
    }
    if image::guess_format(bytes).is_ok() {
        return true;
    }
    let format = detect_format_from_magic(bytes, None, None);
    format != "unknown" && format != "svg"
}

fn content_type_for_format_name(format: &str) -> &'static str {
    match format {
        "jpeg" | "jpg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "tiff" | "tif" => "image/tiff",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "jxl" => "image/jxl",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '"' | '\r' | '\n' => '_',
            _ => c,
        })
        .filter(|c| !matches!(c, '/' | '\\' | '\0'))
        .collect();
    if cleaned.is_empty() {
        "image".to_string()
    } else {
        cleaned
    }
}

fn content_disposition_value(req: &ImgproxyRequest, content_type: &str) -> Option<String> {
    if !req.return_attachment && req.filename.is_none() {
        return None;
    }
    let disposition = if req.return_attachment {
        "attachment"
    } else {
        "inline"
    };
    let derived_source_name = || -> Option<String> {
        let value = req.source.value.as_str();
        let without_query = value.split(['?', '#']).next().unwrap_or(value);
        let tail = without_query.rsplit('/').next().unwrap_or("");
        let decoded = percent_encoding::percent_decode_str(tail)
            .decode_utf8()
            .ok()?
            .trim()
            .to_string();
        (!decoded.is_empty() && !decoded.contains(':')).then_some(decoded)
    };
    let fallback_name = derived_source_name();
    let raw_name = match req.filename {
        Some(ref name) => name.as_str(),
        None if content_type.contains("json") => "info.json",
        None => fallback_name.as_deref().unwrap_or("image"),
    };
    let safe = sanitize_filename(raw_name);
    let encoded = utf8_percent_encode(&safe, ENCODE_URI_COMPONENT).to_string();
    Some(format!(
        "{disposition}; filename=\"{safe}\"; filename*=UTF-8''{encoded}"
    ))
}

fn build_success_headers(
    req: &ImgproxyRequest,
    config: &ImgproxyConfig,
    req_headers: &HeaderMap,
    content_type: &str,
    best_format_used: bool,
) -> HeaderMap {
    let mut headers = engine_headers();
    for (k, v) in cors_headers(config, req_headers) {
        if let Some(name) = k {
            headers.insert(name, v);
        }
    }
    if let Ok(ct) = HeaderValue::from_str(content_type) {
        headers.insert(CONTENT_TYPE, ct);
    }
    if !config.cache_control.is_empty() {
        if let Ok(cc) = HeaderValue::from_str(&config.cache_control) {
            headers.insert(CACHE_CONTROL, cc);
        }
    }
    if best_format_used {
        headers.insert(VARY, HeaderValue::from_static("Accept"));
    }
    if let Some(cd) = content_disposition_value(req, content_type) {
        if let Ok(val) = HeaderValue::from_str(&cd) {
            headers.insert(CONTENT_DISPOSITION, val);
        }
    }
    headers
}

fn finalize_bytes_response(
    method: &Method,
    status: StatusCode,
    mut headers: HeaderMap,
    bytes: Vec<u8>,
) -> Response {
    if let Ok(len) = HeaderValue::from_str(&bytes.len().to_string()) {
        headers.insert(CONTENT_LENGTH, len);
    }
    if *method == Method::HEAD {
        (status, headers, Body::empty()).into_response()
    } else {
        (status, headers, bytes).into_response()
    }
}

fn has_transform_options(options: &TransformOptions) -> bool {
    options.width.is_some()
        || options.height.is_some()
        || options.fit_in
        || options.stretch
        || options.smart
        || options.resize_type.is_some_and(|rt| rt != ResizeType::Fit)
        || options.enlarge.unwrap_or(false)
        || options.extend
        || options.extend_aspect_ratio
        || options.gravity.is_some()
        || options.crop.is_some()
        || options.trim.is_some()
        || options.padding.is_some()
        || options.background.is_some()
        || options.blur_sigma.is_some()
        || options.sharpen_sigma.is_some()
        || options.contrast.is_some()
        || options.brightness.is_some()
        || options.saturation.is_some()
        || options
            .hue_rotate_deg
            .is_some_and(|deg| (deg % 360.0) != 0.0)
        || options.png_bit_depth.is_some_and(|bd| bd < 8)
        || options.gamma.is_some()
        || options.unsharp_masking.is_some()
        || options.pixelate_size.is_some()
        || options.monochrome.is_some()
        || options.duotone.is_some()
        || options.colorize.is_some()
        || options.gradient.is_some()
        || !options.blur_areas.is_empty()
        || options.progressive_blur.is_some()
        || options.rotate_deg.is_some()
        || options.flip_horizontal
        || options.flip_vertical
        || options.grayscale
        || options.invert
        || options.watermark_text.is_some()
        || options.watermark_image.is_some()
        || options.zoom.is_some()
        || options.dpr.is_some()
        || options.min_width.is_some()
        || options.min_height.is_some()
        || options.auto_quality.is_some()
        || options.max_bytes.is_some()
        || !options.format_quality.is_empty()
        || options.page > 0
        || options.pages.is_some()
        || options.disable_animation
        || options.keep_copyright
        || options.strip_metadata == Some(false)
        || options.strip_color_profile == Some(false)
        || options.color_profile.is_some()
        || options.jpeg_options.is_some()
        || options.png_options.is_some()
        || options.webp_options.is_some()
        || options.blur_detections.is_some()
        || options.draw_detections.as_ref().is_some_and(|d| d.enabled)
        || options.crop_objects.is_some()
        || options.enforce_thumbnail
        || options.dpi.is_some()
}

fn should_skip_processing(
    req: &ImgproxyRequest,
    config: &ImgproxyConfig,
    source_fmt: &str,
) -> bool {
    if !req.chained_pipelines.is_empty()
        || req.watermark_url.is_some()
        || has_transform_options(&req.transform)
    {
        return false;
    }
    let Some(norm) = TargetFormat::from_str_normalized(source_fmt) else {
        return false;
    };
    let in_skip = req.skip_processing.contains(&norm)
        || config.skip_processing_formats.contains(norm.as_str())
        || config.skip_processing_formats.contains(source_fmt);
    if !in_skip {
        return false;
    }
    req.transform.format.is_none() || req.transform.format == Some(norm)
}

async fn fallback_or_error_response(
    err: GatewayError,
    state: &GatewayState,
    method: &Method,
    req_headers: &HeaderMap,
    cors: HeaderMap,
    fallback_url: Option<&str>,
    max_file_size: usize,
) -> Response {
    if matches!(err.status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
        return err.with_cors(cors).into_response();
    }
    if let Some(fb_url) = fallback_url {
        if let Ok(fb) =
            fetch_fallback_image(fb_url, &state.config, &state.http_client, max_file_size).await
        {
            let fmt = detect_format_from_magic(
                &fb.bytes,
                fb.extension.as_deref(),
                fb.content_type.as_deref(),
            );
            let ct = fb
                .content_type
                .as_deref()
                .unwrap_or_else(|| content_type_for_format_name(&fmt));
            let mut headers = engine_headers();
            for (k, v) in cors {
                if let Some(name) = k {
                    headers.insert(name, v);
                }
            }
            for (k, v) in cors_headers(&state.config, req_headers) {
                if let Some(name) = k {
                    headers.insert(name, v);
                }
            }
            if let Ok(ct_val) = HeaderValue::from_str(ct) {
                headers.insert(CONTENT_TYPE, ct_val);
            }
            if !state.config.cache_control.is_empty() {
                if let Ok(cc) = HeaderValue::from_str(&state.config.cache_control) {
                    headers.insert(CACHE_CONTROL, cc);
                }
            }
            return finalize_bytes_response(method, StatusCode::OK, headers, fb.bytes);
        }
    }
    err.with_cors(cors).into_response()
}

fn canonical_accept(req_headers: &HeaderMap) -> String {
    req_headers
        .get(ACCEPT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(',')
        .map(|part| {
            part.trim()
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
        })
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(",")
}

fn request_cache_key(path: &str, req_headers: &HeaderMap) -> String {
    format!("{path}|accept:{}", canonical_accept(req_headers))
}

fn apply_cache_tag_headers(headers: &mut HeaderMap, tags: &[String], config: &ImgproxyConfig) {
    if tags.is_empty() || config.cache_tags_format == "none" {
        return;
    }
    let joined = tags.join(",");
    let Ok(value) = HeaderValue::from_str(&joined) else {
        return;
    };
    if matches!(config.cache_tags_format.as_str(), "all" | "cloudfront") {
        headers.insert(
            HeaderName::from_static("x-amz-meta-cache-tag"),
            value.clone(),
        );
    }
    if matches!(config.cache_tags_format.as_str(), "all" | "cloudflare") {
        headers.insert(HeaderName::from_static("cache-tag"), value);
    }
}

fn etag_value(bytes: &[u8]) -> HeaderValue {
    let digest = Sha256::digest(bytes);
    let value = format!("\"{}\"", hex::encode(digest));
    HeaderValue::from_str(&value).unwrap_or_else(|_| HeaderValue::from_static("\"\""))
}

fn if_none_match_matches(req_headers: &HeaderMap, etag: &HeaderValue) -> bool {
    let Some(etag_str) = etag.to_str().ok() else {
        return false;
    };
    req_headers
        .get("if-none-match")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|value| {
            value
                .split(',')
                .any(|candidate| candidate.trim() == etag_str || candidate.trim() == "*")
        })
}

fn finalize_image_response(
    method: &Method,
    status: StatusCode,
    mut headers: HeaderMap,
    bytes: Bytes,
    req_headers: &HeaderMap,
) -> Response {
    let etag = etag_value(&bytes);
    headers.insert(ETAG, etag.clone());
    if if_none_match_matches(req_headers, &etag) {
        headers.remove(CONTENT_LENGTH);
        return (StatusCode::NOT_MODIFIED, headers, Body::empty()).into_response();
    }
    if let Ok(len) = HeaderValue::from_str(&bytes.len().to_string()) {
        headers.insert(CONTENT_LENGTH, len);
    }
    if *method == Method::HEAD {
        (status, headers, Body::empty()).into_response()
    } else {
        (status, headers, Body::from(bytes)).into_response()
    }
}

type RawByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, std::io::Error>> + Send>>;

#[derive(Clone, Copy)]
struct StreamedBodyMarker;

struct RequestCompletionGuard {
    status: u16,
    bytes_out: u64,
    started: Instant,
}

impl RequestCompletionGuard {
    fn new(started: Instant) -> Self {
        Self {
            status: 499,
            bytes_out: 0,
            started,
        }
    }
}

impl Drop for RequestCompletionGuard {
    fn drop(&mut self) {
        metrics::request_finished(self.status, self.started.elapsed(), self.bytes_out);
    }
}

struct CompletionStream {
    inner: Pin<Box<dyn Stream<Item = Result<Bytes, axum::Error>> + Send>>,
    guard: Option<RequestCompletionGuard>,
}

impl Stream for CompletionStream {
    type Item = Result<Bytes, axum::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.as_mut().get_mut();
        match this.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(Err(err))) => {
                this.guard.take();
                Poll::Ready(Some(Err(err)))
            }
            Poll::Ready(None) => {
                this.guard.take();
                Poll::Ready(None)
            }
            other => other,
        }
    }
}

fn stream_io_error(err: std::io::Error) -> GatewayError {
    if err.to_string().contains("maximum allowed size") {
        GatewayError::payload_too_large("Source file exceeds maximum allowed size")
    } else if err.kind() == std::io::ErrorKind::TimedOut {
        GatewayError::unprocessable("Timed out reading source stream")
    } else {
        GatewayError::unprocessable(format!("Failed reading source: {err}"))
    }
}

async fn read_stream_prefix(
    mut stream: RawByteStream,
    prefix_limit: usize,
    idle_timeout: Duration,
    deadline: tokio::time::Instant,
) -> Result<(Bytes, RawByteStream), GatewayError> {
    let mut sample = Vec::with_capacity(prefix_limit.min(1024));
    let mut consumed: Vec<Bytes> = Vec::new();
    while sample.len() < prefix_limit {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(GatewayError::unprocessable(
                "Timed out reading source stream",
            ));
        }
        match tokio::time::timeout(idle_timeout.min(remaining), stream.next()).await {
            Err(_) => {
                return Err(GatewayError::unprocessable(
                    "Timed out reading source stream",
                ))
            }
            Ok(None) => break,
            Ok(Some(Err(err))) => return Err(stream_io_error(err)),
            Ok(Some(Ok(chunk))) => {
                if sample.len() < prefix_limit {
                    let take = (prefix_limit - sample.len()).min(chunk.len());
                    sample.extend_from_slice(&chunk[..take]);
                }
                consumed.push(chunk);
                if has_conclusive_binary_image_signature(&sample) {
                    break;
                }
            }
        }
    }
    let replay = futures_util::stream::iter(consumed.into_iter().map(Ok::<Bytes, std::io::Error>))
        .chain(stream)
        .fuse();
    Ok((Bytes::from(sample), Box::pin(replay)))
}

async fn drain_stream_len(
    mut stream: RawByteStream,
    idle_timeout: Duration,
    deadline: tokio::time::Instant,
) -> Result<u64, GatewayError> {
    let mut len = 0u64;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err(GatewayError::unprocessable(
                "Timed out reading source stream",
            ));
        }
        match tokio::time::timeout(idle_timeout.min(remaining), stream.next()).await {
            Err(_) => {
                return Err(GatewayError::unprocessable(
                    "Timed out reading source stream",
                ))
            }
            Ok(None) => return Ok(len),
            Ok(Some(Err(err))) => return Err(stream_io_error(err)),
            Ok(Some(Ok(chunk))) => len = len.saturating_add(chunk.len() as u64),
        }
    }
}

pub async fn handle_imgproxy_request(
    state: Arc<GatewayState>,
    method: Method,
    uri: Uri,
    req_headers: HeaderMap,
) -> Response {
    metrics::request_started();
    let started = Instant::now();
    let mut completion_guard = RequestCompletionGuard::new(started);
    let is_head = method == Method::HEAD;
    let response = handle_imgproxy_request_inner(state, method, uri, req_headers).await;
    completion_guard.status = response.status().as_u16();
    let is_streamed = response.extensions().get::<StreamedBodyMarker>().is_some();
    if is_streamed {
        let (mut parts, body) = response.into_parts();
        parts.extensions.remove::<StreamedBodyMarker>();
        let completion = CompletionStream {
            inner: Box::pin(body.into_data_stream()),
            guard: Some(completion_guard),
        };
        return Response::from_parts(parts, Body::from_stream(completion));
    }
    completion_guard.bytes_out = if is_head {
        0
    } else {
        response
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0)
    };
    drop(completion_guard);
    response
}

async fn handle_imgproxy_request_inner(
    state: Arc<GatewayState>,
    method: Method,
    uri: Uri,
    req_headers: HeaderMap,
) -> Response {
    let cors = cors_headers(&state.config, &req_headers);

    if method == Method::OPTIONS {
        let mut headers = engine_headers();
        for (k, v) in cors {
            if let Some(name) = k {
                headers.insert(name, v);
            }
        }
        return (StatusCode::NO_CONTENT, headers, Body::empty()).into_response();
    }

    if !verify_bearer_auth(&state.config, &req_headers) {
        return GatewayError::unauthorized("Unauthorized")
            .with_cors(cors)
            .into_response();
    }

    if method != Method::GET && method != Method::HEAD {
        return GatewayError::new(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed")
            .with_cors(cors)
            .into_response();
    }

    let parsed = match parse_imgproxy_path(uri.path()) {
        Ok(p) => p,
        Err(err) => return err.with_cors(cors).into_response(),
    };

    if !verify_signature(&parsed.signature, &parsed.signed_path, &state.config) {
        return GatewayError::forbidden("Invalid signature")
            .with_cors(cors)
            .into_response();
    }

    let mut req = if parsed.info {
        let mut r = create_info_request(parsed.source.clone(), &state.config);
        match parse_info_options(&parsed.options, &state.config) {
            Ok(info_opts) => {
                if info_opts.page > 0 {
                    r.page = info_opts.page;
                    r.transform.page = info_opts.page;
                }
                if let Some(expires) = info_opts.expires {
                    r.expires = Some(expires);
                }
                if let Some(ref hashsum) = info_opts.hashsum {
                    r.hashsum = Some(hashsum.clone());
                }
                if let Some(sec) = info_opts.video_thumbnail_second {
                    r.video_thumbnail_second = Some(sec);
                }
                if let Some(kf) = info_opts.video_thumbnail_keyframes {
                    r.video_thumbnail_keyframes = kf;
                }
                if let Some(ref cb) = info_opts.cachebuster {
                    r.cachebuster = Some(cb.clone());
                }
                if let Some(msr) = info_opts.max_src_resolution {
                    r.max_src_resolution = msr;
                    r.transform.max_source_pixels =
                        (msr > 0.0).then(|| (msr * 1_000_000.0).round() as u64);
                }
                if let Some(msfs) = info_opts.max_src_file_size {
                    r.max_src_file_size = msfs;
                }
                r.info_options = info_opts;
            }
            Err(err) => return err.with_cors(cors).into_response(),
        }
        r
    } else {
        match parse_processing_options(&parsed.options, parsed.source.clone(), &state.config) {
            Ok(r) => r,
            Err(err) => return err.with_cors(cors).into_response(),
        }
    };

    req.cache_key = Some(request_cache_key(uri.path(), &req_headers));

    let effective_max_size = if req.max_src_file_size > 0 {
        req.max_src_file_size
    } else {
        MAX_PAYLOAD_BYTES
    };
    let fallback_url = req.fallback_image_url.clone();

    if let Some(expires) = req.expires {
        if expires > 0 && now_unix_secs() > expires {
            return fallback_or_error_response(
                GatewayError::not_found("Expired URL"),
                &state,
                &method,
                &req_headers,
                cors,
                fallback_url.as_deref(),
                effective_max_size,
            )
            .await;
        }
    }

    if req.raw && !req.info {
        match fetch_raw_stream(
            &req.source,
            &state.config,
            &state.http_client,
            &state.stream_http_client,
            &state.object_store_cache,
            &state.allowed_sources,
            effective_max_size,
            req.hashsum.as_ref(),
            fallback_url.is_some(),
        )
        .await
        {
            Ok(RawSourceStream::Buffered(fetched)) => {
                let http_source = matches!(
                    resolve_source_url(&req.source, &state.config),
                    Ok(url) if url
                        .split_once("://")
                        .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case("http")
                            || scheme.eq_ignore_ascii_case("https"))
                );
                let ct = if http_source {
                    let ext = fetched.extension.as_deref().unwrap_or("bin");
                    fetched
                        .content_type
                        .as_deref()
                        .unwrap_or_else(|| content_type_for_format_name(ext))
                } else {
                    let fmt = detect_format_from_magic(
                        &fetched.bytes,
                        fetched.extension.as_deref(),
                        fetched.content_type.as_deref(),
                    );
                    fetched
                        .content_type
                        .as_deref()
                        .unwrap_or_else(|| content_type_for_format_name(&fmt))
                };
                let headers = build_success_headers(&req, &state.config, &req_headers, ct, false);
                return finalize_bytes_response(&method, StatusCode::OK, headers, fetched.bytes);
            }
            Ok(RawSourceStream::Stream {
                stream,
                content_type,
                content_length,
                extension,
                allow_magic_mime_detection,
                pre_response_deadline,
            }) => {
                let idle_timeout = Duration::from_millis(state.config.timeout_ms.max(100));
                let mut stream = stream;
                let mut content_type = content_type;
                if content_type.is_none() && allow_magic_mime_detection {
                    match read_stream_prefix(stream, 1024, idle_timeout, pre_response_deadline)
                        .await
                    {
                        Ok((prefix, replay)) => {
                            let fmt = detect_format_from_magic(&prefix, extension.as_deref(), None);
                            content_type = Some(content_type_for_format_name(&fmt).to_string());
                            stream = replay;
                        }
                        Err(err) => {
                            return fallback_or_error_response(
                                err,
                                &state,
                                &method,
                                &req_headers,
                                cors,
                                fallback_url.as_deref(),
                                effective_max_size,
                            )
                            .await;
                        }
                    }
                }
                let ct = content_type.as_deref().unwrap_or_else(|| {
                    let ext = extension.as_deref().unwrap_or("bin");
                    content_type_for_format_name(ext)
                });
                let mut headers =
                    build_success_headers(&req, &state.config, &req_headers, ct, false);
                let mut content_length = content_length;
                if method == Method::HEAD {
                    if content_length.is_none() {
                        match drain_stream_len(stream, idle_timeout, pre_response_deadline).await {
                            Ok(len) => content_length = Some(len),
                            Err(err) => {
                                return fallback_or_error_response(
                                    err,
                                    &state,
                                    &method,
                                    &req_headers,
                                    cors,
                                    fallback_url.as_deref(),
                                    effective_max_size,
                                )
                                .await;
                            }
                        }
                    }
                    if let Some(len) = content_length {
                        if let Ok(val) = HeaderValue::from_str(&len.to_string()) {
                            headers.insert(CONTENT_LENGTH, val);
                        }
                    }
                    return (StatusCode::OK, headers, Body::empty()).into_response();
                }
                if let Some(len) = content_length {
                    if let Ok(val) = HeaderValue::from_str(&len.to_string()) {
                        headers.insert(CONTENT_LENGTH, val);
                    }
                }
                let counting = stream.map(|item| {
                    if let Ok(chunk) = &item {
                        metrics::bytes_out_add(chunk.len() as u64);
                    }
                    item
                });
                let mut response =
                    (StatusCode::OK, headers, Body::from_stream(counting)).into_response();
                response.extensions_mut().insert(StreamedBodyMarker);
                return response;
            }
            Err(err) => {
                return fallback_or_error_response(
                    err,
                    &state,
                    &method,
                    &req_headers,
                    cors,
                    fallback_url.as_deref(),
                    effective_max_size,
                )
                .await;
            }
        }
    }

    let fetched: FetchedSource = match fetch_source(
        &req.source,
        &state.config,
        &state.http_client,
        &state.object_store_cache,
        &state.allowed_sources,
        effective_max_size,
        req.hashsum.as_ref(),
    )
    .await
    {
        Ok(src) => src,
        Err(err) => {
            return fallback_or_error_response(
                err,
                &state,
                &method,
                &req_headers,
                cors,
                fallback_url.as_deref(),
                effective_max_size,
            )
            .await;
        }
    };

    let media_kind = detect_media_kind(
        &fetched.bytes,
        fetched.extension.as_deref().or(req.extension.as_deref()),
        fetched.content_type.as_deref(),
    );

    if media_kind == Some(MediaKind::Video) && req.page > 0 {
        return fallback_or_error_response(
            GatewayError::unprocessable(
                "page is only supported for PDF, TIFF, GIF, or WebP sources",
            ),
            &state,
            &method,
            &req_headers,
            cors,
            fallback_url.as_deref(),
            effective_max_size,
        )
        .await;
    }
    if media_kind != Some(MediaKind::Video)
        && (req.video_thumbnail_second.is_some()
            || req.video_thumbnail_keyframes
            || req.video_thumbnail_tile.is_some()
            || req.video_thumbnail_animation.is_some())
    {
        return fallback_or_error_response(
            GatewayError::unprocessable(
                "video_thumbnail_* options are only supported for video sources",
            ),
            &state,
            &method,
            &req_headers,
            cors,
            fallback_url.as_deref(),
            effective_max_size,
        )
        .await;
    }

    if let Some(kind) = media_kind {
        match kind {
            MediaKind::Pdf => {
                if req.info {
                    match inspect_pdf(fetched.bytes.clone(), &state.config, &state.media_semaphore)
                        .await
                    {
                        Ok(meta) => {
                            let json = serde_json::json!({
                                "size": fetched.size,
                                "format": "pdf",
                                "mime_type": "application/pdf",
                                "pages": meta.pages,
                            });
                            let body = serde_json::to_vec_pretty(&json).unwrap_or_default();
                            let headers = build_success_headers(
                                &req,
                                &state.config,
                                &req_headers,
                                "application/json; charset=utf-8",
                                false,
                            );
                            return finalize_bytes_response(&method, StatusCode::OK, headers, body);
                        }
                        Err(err) => {
                            return fallback_or_error_response(
                                err,
                                &state,
                                &method,
                                &req_headers,
                                cors,
                                fallback_url.as_deref(),
                                effective_max_size,
                            )
                            .await;
                        }
                    }
                }
                let png_bytes = match render_pdf_page(
                    fetched.bytes,
                    req.page.saturating_add(1),
                    req.pdf_dpi,
                    &state.config,
                    &state.media_semaphore,
                )
                .await
                {
                    Ok(b) => b,
                    Err(err) => {
                        return fallback_or_error_response(
                            err,
                            &state,
                            &method,
                            &req_headers,
                            cors,
                            fallback_url.as_deref(),
                            effective_max_size,
                        )
                        .await;
                    }
                };
                return process_raster_payload(
                    state,
                    method,
                    req,
                    req_headers,
                    cors,
                    png_bytes,
                    "png".to_string(),
                    Some("image/png"),
                    effective_max_size,
                )
                .await;
            }
            MediaKind::Video => {
                if req.info {
                    match inspect_video(&fetched.bytes, &state.config, &state.media_semaphore).await
                    {
                        Ok(meta) => {
                            let mime = fetched
                                .content_type
                                .as_deref()
                                .and_then(|s| s.split(';').next())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or("video/mp4");
                            let mut obj = serde_json::Map::new();
                            obj.insert("size".to_string(), serde_json::json!(fetched.size));
                            obj.insert("format".to_string(), serde_json::json!(meta.format));
                            obj.insert("mime_type".to_string(), serde_json::json!(mime));
                            obj.insert("width".to_string(), serde_json::json!(meta.width));
                            obj.insert("height".to_string(), serde_json::json!(meta.height));
                            if let Some(dur) = meta.duration {
                                obj.insert("duration".to_string(), serde_json::json!(dur));
                            }
                            if req.info_options.video_meta {
                                let mut vm = serde_json::Map::new();
                                if let Some(ref codec) = meta.codec {
                                    vm.insert("codec".to_string(), serde_json::json!(codec));
                                }
                                if let Some(dur) = meta.duration {
                                    vm.insert("duration".to_string(), serde_json::json!(dur));
                                }
                                obj.insert("video_meta".to_string(), serde_json::Value::Object(vm));
                            }
                            let body = serde_json::to_vec_pretty(&serde_json::Value::Object(obj))
                                .unwrap_or_default();
                            let headers = build_success_headers(
                                &req,
                                &state.config,
                                &req_headers,
                                "application/json; charset=utf-8",
                                false,
                            );
                            return finalize_bytes_response(&method, StatusCode::OK, headers, body);
                        }
                        Err(err) => {
                            return fallback_or_error_response(
                                err,
                                &state,
                                &method,
                                &req_headers,
                                cors,
                                fallback_url.as_deref(),
                                effective_max_size,
                            )
                            .await;
                        }
                    }
                }
                if let Some(vta) = req.video_thumbnail_animation {
                    let webp_bytes = match render_video_animation(
                        &fetched.bytes,
                        req.video_thumbnail_second
                            .unwrap_or(state.config.video_thumbnail_second),
                        vta,
                        req.video_thumbnail_keyframes,
                        req.max_animation_frames,
                        &state.config,
                        &state.media_semaphore,
                    )
                    .await
                    {
                        Ok(b) => b,
                        Err(err) => {
                            return fallback_or_error_response(
                                err,
                                &state,
                                &method,
                                &req_headers,
                                cors,
                                fallback_url.as_deref(),
                                effective_max_size,
                            )
                            .await;
                        }
                    };
                    return process_raster_payload(
                        state,
                        method,
                        req,
                        req_headers,
                        cors,
                        webp_bytes,
                        "webp".to_string(),
                        Some("image/webp"),
                        effective_max_size,
                    )
                    .await;
                }
                if let Some(vtt) = req.video_thumbnail_tile {
                    let png_bytes = match render_video_tile(
                        &fetched.bytes,
                        req.video_thumbnail_second
                            .unwrap_or(state.config.video_thumbnail_second),
                        vtt,
                        req.video_thumbnail_keyframes,
                        req.transform.background.as_deref(),
                        &state.config,
                        &state.media_semaphore,
                    )
                    .await
                    {
                        Ok(b) => b,
                        Err(err) => {
                            return fallback_or_error_response(
                                err,
                                &state,
                                &method,
                                &req_headers,
                                cors,
                                fallback_url.as_deref(),
                                effective_max_size,
                            )
                            .await;
                        }
                    };
                    return process_raster_payload(
                        state,
                        method,
                        req,
                        req_headers,
                        cors,
                        png_bytes,
                        "png".to_string(),
                        Some("image/png"),
                        effective_max_size,
                    )
                    .await;
                }
                let png_bytes = match render_video_frame_with_keyframes(
                    &fetched.bytes,
                    req.video_thumbnail_second
                        .unwrap_or(state.config.video_thumbnail_second),
                    req.video_thumbnail_keyframes || state.config.video_thumbnail_keyframes,
                    &state.config,
                    &state.media_semaphore,
                )
                .await
                {
                    Ok(b) => b,
                    Err(err) => {
                        return fallback_or_error_response(
                            err,
                            &state,
                            &method,
                            &req_headers,
                            cors,
                            fallback_url.as_deref(),
                            effective_max_size,
                        )
                        .await;
                    }
                };
                return process_raster_payload(
                    state,
                    method,
                    req,
                    req_headers,
                    cors,
                    png_bytes,
                    "png".to_string(),
                    Some("image/png"),
                    effective_max_size,
                )
                .await;
            }
        }
    }

    let source_fmt = detect_format_from_magic(
        &fetched.bytes,
        fetched.extension.as_deref().or(req.extension.as_deref()),
        fetched.content_type.as_deref(),
    );

    if req.page > 0 && !matches!(source_fmt.as_str(), "tiff" | "gif" | "webp") {
        return fallback_or_error_response(
            GatewayError::unprocessable(
                "page is only supported for PDF, TIFF, GIF, or WebP sources",
            ),
            &state,
            &method,
            &req_headers,
            cors,
            fallback_url.as_deref(),
            effective_max_size,
        )
        .await;
    }

    if req.info {
        let max_src_pixels = req
            .transform
            .max_source_pixels
            .unwrap_or(MAX_IMAGE_PIXELS)
            .min(MAX_IMAGE_PIXELS);
        let state_clone = state.clone();
        let bytes = fetched.bytes;
        let size = fetched.size;
        let info_opts = req.info_options.clone();
        let res = tokio::task::spawn_blocking(move || {
            build_info_json(
                &bytes,
                Some(size),
                &info_opts,
                max_src_pixels,
                &state_clone.config,
            )
        })
        .await;
        return match res {
            Ok(Ok(json_str)) => {
                let mut headers = build_success_headers(
                    &req,
                    &state.config,
                    &req_headers,
                    "application/json; charset=utf-8",
                    false,
                );
                headers.insert(
                    HeaderName::from_static("x-image-engine"),
                    HeaderValue::from_static(ENGINE_NAME),
                );
                finalize_bytes_response(&method, StatusCode::OK, headers, json_str.into_bytes())
            }
            Ok(Err(err)) => {
                fallback_or_error_response(
                    err,
                    &state,
                    &method,
                    &req_headers,
                    cors,
                    fallback_url.as_deref(),
                    effective_max_size,
                )
                .await
            }
            Err(_) => {
                fallback_or_error_response(
                    GatewayError::internal("Image info task panicked"),
                    &state,
                    &method,
                    &req_headers,
                    cors,
                    fallback_url.as_deref(),
                    effective_max_size,
                )
                .await
            }
        };
    }

    if should_skip_processing(&req, &state.config, &source_fmt) {
        let ct = fetched
            .content_type
            .as_deref()
            .unwrap_or_else(|| content_type_for_format_name(&source_fmt));
        let headers = build_success_headers(&req, &state.config, &req_headers, ct, false);
        return finalize_bytes_response(&method, StatusCode::OK, headers, fetched.bytes);
    }

    let source_ct = fetched.content_type.clone();
    process_raster_payload(
        state,
        method,
        req,
        req_headers,
        cors,
        fetched.bytes,
        source_fmt,
        source_ct.as_deref(),
        effective_max_size,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn process_raster_payload(
    state: Arc<GatewayState>,
    method: Method,
    req: ImgproxyRequest,
    req_headers: HeaderMap,
    cors: HeaderMap,
    input_bytes: Vec<u8>,
    source_fmt: String,
    source_content_type: Option<&str>,
    effective_max_size: usize,
) -> Response {
    let fallback_url = req.fallback_image_url.clone();
    let cache_key = req.cache_key.clone();
    let cache_lookup = state.cache.enabled() && !req.bypass_cache;
    if cache_lookup {
        if let Some(key) = cache_key.as_deref() {
            if let Some(cached) = state.cache.get(key) {
                metrics::cache_hit();
                let mut headers = build_success_headers(
                    &req,
                    &state.config,
                    &req_headers,
                    &cached.content_type,
                    cached.vary_accept,
                );
                apply_cache_tag_headers(&mut headers, &cached.tags, &state.config);
                return finalize_image_response(
                    &method,
                    StatusCode::OK,
                    headers,
                    cached.bytes,
                    &req_headers,
                );
            }
            metrics::cache_miss();
        }
    }

    let mut all_requests: Vec<ImgproxyRequest> = Vec::new();
    all_requests.push(req.clone());
    all_requests.extend(req.chained_pipelines.iter().cloned());

    let accepted = accepted_formats(&req_headers);
    let src_fmt_owned = source_fmt.clone();
    let is_svg =
        source_fmt == "svg" || source_content_type.is_some_and(|ct| ct.contains("image/svg+xml"));
    let enforce_format = if state.config.enforce_avif && accepted.contains(&TargetFormat::Avif) {
        Some(TargetFormat::Avif)
    } else if state.config.enforce_webp && accepted.contains(&TargetFormat::Webp) {
        Some(TargetFormat::Webp)
    } else {
        None
    };
    let auto_format = if state.config.auto_avif && accepted.contains(&TargetFormat::Avif) {
        Some(TargetFormat::Avif)
    } else if state.config.auto_webp && accepted.contains(&TargetFormat::Webp) {
        Some(TargetFormat::Webp)
    } else {
        None
    };
    let preferred_formats = state.config.preferred_formats.clone();
    let source_may_have_alpha = matches!(
        src_fmt_owned.as_str(),
        "png" | "gif" | "webp" | "avif" | "tiff" | "ico" | "svg"
    );
    let preferred_format_choice = if source_may_have_alpha {
        preferred_formats
            .iter()
            .find_map(|f| TargetFormat::from_str_normalized(f).filter(|fmt| fmt.supports_alpha()))
            .or_else(|| {
                preferred_formats
                    .iter()
                    .find_map(|f| TargetFormat::from_str_normalized(f))
            })
    } else {
        preferred_formats
            .iter()
            .find_map(|f| TargetFormat::from_str_normalized(f))
    };

    let last_idx = all_requests.len().saturating_sub(1);
    let process_started = Instant::now();
    let mut current_bytes = input_bytes;
    for (idx, pipeline) in all_requests.iter().enumerate() {
        let watermark_bytes = if let Some(ref wm_url) = pipeline.watermark_url {
            match fetch_watermark(wm_url, &state.config, &state.http_client).await {
                Ok(bytes) => Some(bytes),
                Err(err) => {
                    return fallback_or_error_response(
                        err,
                        &state,
                        &method,
                        &req_headers,
                        cors,
                        fallback_url.as_deref(),
                        effective_max_size,
                    )
                    .await;
                }
            }
        } else if pipeline.watermark_requested {
            if let Some(data) = state.config.watermark_data.clone() {
                Some(data)
            } else if !state.config.watermark_path.trim().is_empty() {
                std::fs::read(state.config.watermark_path.trim()).ok()
            } else if !state.config.watermark_url.trim().is_empty() {
                fetch_watermark(
                    state.config.watermark_url.trim(),
                    &state.config,
                    &state.http_client,
                )
                .await
                .ok()
            } else {
                None
            }
        } else {
            None
        };

        if idx < last_idx {
            let mut transform = pipeline.transform.clone();
            transform.format = Some(TargetFormat::Png);
            transform.best_format = false;
            transform.auto_quality = None;
            transform.max_bytes = None;
            let current = std::mem::take(&mut current_bytes);
            let processed = tokio::task::spawn_blocking(move || {
                process_image(&current, &transform, watermark_bytes.as_deref())
            })
            .await
            .map_err(|_| GatewayError::internal("Image processing task panicked"))
            .and_then(|inner| inner);
            match processed {
                Ok(out) => {
                    current_bytes = out.bytes;
                    continue;
                }
                Err(err) => {
                    return fallback_or_error_response(
                        err,
                        &state,
                        &method,
                        &req_headers,
                        cors,
                        fallback_url.as_deref(),
                        effective_max_size,
                    )
                    .await;
                }
            }
        }

        let mut transform = pipeline.transform.clone();
        let best_format = pipeline.best_format;
        let accepted_for_last = accepted.clone();
        let src_fmt_for_last = src_fmt_owned.clone();
        let preferred_for_last = preferred_formats.clone();
        let current = std::mem::take(&mut current_bytes);
        let res: Result<(ProcessedImage, bool), GatewayError> =
            tokio::task::spawn_blocking(move || {
                transform.best_format = false;
                if best_format {
                    let candidates: Vec<TargetFormat> = if accepted_for_last.is_empty() {
                        vec![TargetFormat::Avif, TargetFormat::Webp, TargetFormat::Jpeg]
                    } else {
                        accepted_for_last.iter().copied().take(3).collect()
                    };
                    let mut best: Option<ProcessedImage> = None;
                    let mut last_err: Option<GatewayError> = None;
                    for fmt in candidates {
                        let mut candidate_opts = transform.clone();
                        candidate_opts.format = Some(fmt);
                        match process_image(&current, &candidate_opts, watermark_bytes.as_deref()) {
                            Ok(out) => {
                                let take = best
                                    .as_ref()
                                    .is_none_or(|b| out.bytes.len() < b.bytes.len());
                                if take {
                                    best = Some(out);
                                }
                            }
                            Err(err) => last_err = Some(err),
                        }
                    }
                    if let Some(winner) = best {
                        return Ok((winner, true));
                    }
                    return Err(last_err.unwrap_or_else(|| {
                        GatewayError::unprocessable("No supported output format available")
                    }));
                }

                let mut vary_accept = false;
                if let Some(enforced) = enforce_format {
                    transform.format = Some(enforced);
                    vary_accept = true;
                } else if transform.format.is_none() {
                    if let Some(auto) = auto_format {
                        transform.format = Some(auto);
                        vary_accept = true;
                    } else if let Some(norm) = TargetFormat::from_str_normalized(&src_fmt_for_last)
                    {
                        if preferred_for_last.is_empty()
                            || preferred_for_last
                                .iter()
                                .any(|f| TargetFormat::from_str_normalized(f) == Some(norm))
                        {
                            transform.format = Some(norm);
                        } else {
                            transform.format = preferred_format_choice.or(Some(norm));
                        }
                    } else if is_svg {
                        transform.format = preferred_format_choice.or(Some(TargetFormat::Jpeg));
                    } else if let Some(&first) = accepted_for_last.first() {
                        transform.format = Some(first);
                        vary_accept = true;
                    } else {
                        transform.format = preferred_format_choice;
                        if transform.format.is_none() {
                            transform.format = Some(default_output_format(&src_fmt_for_last));
                        }
                    }
                }
                let processed = process_image(&current, &transform, watermark_bytes.as_deref())?;
                Ok((processed, vary_accept))
            })
            .await
            .map_err(|_| GatewayError::internal("Image processing task panicked"))
            .and_then(|inner| inner);

        match res {
            Ok((processed, vary_accept)) => {
                let bytes = Bytes::from(processed.bytes);
                metrics::image_processed(process_started.elapsed());
                if cache_lookup {
                    if let Some(key) = cache_key {
                        state.cache.insert(
                            key,
                            bytes.clone(),
                            processed.content_type.to_string(),
                            vary_accept,
                            req.cache_tags.clone(),
                        );
                    }
                }
                let mut headers = build_success_headers(
                    &req,
                    &state.config,
                    &req_headers,
                    processed.content_type,
                    vary_accept,
                );
                apply_cache_tag_headers(&mut headers, &req.cache_tags, &state.config);
                return finalize_image_response(
                    &method,
                    StatusCode::OK,
                    headers,
                    bytes,
                    &req_headers,
                );
            }
            Err(err) => {
                return fallback_or_error_response(
                    err,
                    &state,
                    &method,
                    &req_headers,
                    cors,
                    fallback_url.as_deref(),
                    effective_max_size,
                )
                .await;
            }
        }
    }
    fallback_or_error_response(
        GatewayError::internal("No processing pipeline available"),
        &state,
        &method,
        &req_headers,
        cors,
        fallback_url.as_deref(),
        effective_max_size,
    )
    .await
}
