use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::header::{ACCEPT, CACHE_CONTROL, CONTENT_TYPE, VARY};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::Router;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::Deserialize;
use tower_http::trace::TraceLayer;

use crate::config::ImgproxyConfig;
use crate::engine::{process_image, MAX_PAYLOAD_BYTES};
use crate::error::{engine_headers, GatewayError, ENGINE_NAME, ENGINE_VERSION};
use crate::imgproxy::handler::{handle_imgproxy_request, GatewayState};
use crate::legacy_query::legacy_query_handler;
use crate::media::{
    detect_media_kind, fetch_internal_source_bytes, inspect_pdf, inspect_video, inspect_video_url,
    parse_pdf_pages_spec, parse_video_seconds_spec, probe_media_environment,
    render_pdf_page_with_meta, render_pdf_page_with_options, render_pdf_pages,
    render_video_frame_from_url, render_video_frame_with_meta, render_video_frames,
    render_video_frames_from_url, validate_internal_media_url, MediaKind, VideoMetadata,
    MAX_BATCH_PDF_PAGES, MAX_BATCH_VIDEO_FRAMES, MAX_MEDIA_OUTPUT_BYTES,
};
use crate::parser::parse_path;
use crate::types::TargetFormat;

#[derive(Debug, Deserialize)]
pub struct PdfPageQuery {
    pub dpi: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct PdfPagesQuery {
    pub pages: String,
    pub dpi: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct VideoFrameQuery {
    pub second: Option<f64>,
}

#[derive(Debug, Deserialize)]
pub struct VideoFramesQuery {
    pub seconds: String,
}

pub fn build_router(config: ImgproxyConfig) -> Result<Router, GatewayError> {
    let state = Arc::new(GatewayState::from_config(config)?);
    let max_body = MAX_PAYLOAD_BYTES + 1024 * 1024;
    let legacy_prefix = state.config.legacy_compat_prefix.clone();

    let mut router = Router::new()
        .route("/healthcheck", get(health_handler).post(health_handler))
        .route("/health", get(health_handler).post(health_handler))
        .route("/metrics", get(metrics_handler))
        .route("/media/pdf/meta", post(media_pdf_meta_handler))
        .route("/media/pdf/page/{page}", post(media_pdf_page_handler))
        .route("/media/pdf/pages", post(media_pdf_pages_handler))
        .route("/media/video/meta", post(media_video_meta_handler))
        .route("/media/video/frame", post(media_video_frame_handler))
        .route("/media/video/frames", post(media_video_frames_handler));
    if !legacy_prefix.is_empty() {
        router = router.route(
            &format!("{legacy_prefix}/{{*key}}"),
            get(legacy_query_handler).head(legacy_query_handler),
        );
    }

    Ok(router
        .route("/", post(thumbor_root_handler).fallback(imgproxy_fallback))
        .route(
            "/{*rest}",
            post(thumbor_path_handler).fallback(imgproxy_fallback),
        )
        .fallback(any(imgproxy_fallback))
        .layer(DefaultBodyLimit::max(max_body))
        .layer(TraceLayer::new_for_http())
        .with_state(state))
}

async fn metrics_handler(State(state): State<Arc<GatewayState>>) -> Response {
    if !state.config.prometheus_enabled {
        return StatusCode::NOT_FOUND.into_response();
    }
    let body = crate::metrics::render();
    let mut headers = HeaderMap::new();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/plain; version=0.0.4; charset=utf-8"),
    );
    (StatusCode::OK, headers, body).into_response()
}

async fn health_handler(State(state): State<Arc<GatewayState>>) -> Response {
    let caps = supacloud_image_core::capabilities();
    let features = supacloud_image_core::optional_feature_status();
    let media = probe_media_environment(&state.config);
    let mut headers = engine_headers();
    headers.insert(VARY, HeaderValue::from_static("Origin"));
    let body = serde_json::to_vec(&serde_json::json!({
        "status": "healthy",
        "engine": ENGINE_NAME,
        "version": ENGINE_VERSION,
        "native_core": {
            "capabilities": caps,
            "features": features,
        },
        "capabilities": caps,
        "features": features,
        "media": media,
        "imgproxy": true,
    }))
    .unwrap_or_default();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    (StatusCode::OK, headers, body).into_response()
}

fn negotiate_accept_format(headers: &HeaderMap) -> Option<TargetFormat> {
    let accept = headers
        .get(ACCEPT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if accept.contains("image/avif") {
        Some(TargetFormat::Avif)
    } else if accept.contains("image/webp") {
        Some(TargetFormat::Webp)
    } else {
        None
    }
}

async fn maybe_transform_rendered_frame(
    frame: Vec<u8>,
    req_headers: &HeaderMap,
    state: &GatewayState,
) -> Result<(Vec<u8>, &'static str, bool), GatewayError> {
    let transform_path = req_headers
        .get("x-supacloud-transform-path")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let Some(path) = transform_path else {
        return Ok((frame, "image/png", false));
    };

    let mut options = parse_path(path);
    let negotiated = options.format.is_none();
    if negotiated {
        options.format = negotiate_accept_format(req_headers);
    }
    if options.auto_rotate.is_none() {
        options.auto_rotate = Some(state.config.auto_rotate);
    }
    if options.strip_color_profile.is_none() {
        options.strip_color_profile = Some(state.config.strip_color_profile);
    }
    if options.strip_metadata.is_none() {
        options.strip_metadata = Some(state.config.strip_metadata);
    }
    if options.max_animation_frames == 0 {
        options.max_animation_frames = state.config.max_animation_frames;
    }
    if options.max_animation_frame_resolution == 0.0 {
        options.max_animation_frame_resolution = state.config.max_animation_frame_resolution;
    }
    if options.watermark_font_path.is_none() {
        options.watermark_font_path = state.config.watermark_font_path.clone();
    }
    if options.quality == 80 && state.config.quality != 80 {
        options.quality = state.config.quality;
    }
    options.page = 0;
    let processed = tokio::task::spawn_blocking(move || process_image(&frame, &options, None))
        .await
        .map_err(|_| GatewayError::internal("Image processing task panicked"))??;

    Ok((processed.bytes, processed.content_type, negotiated))
}

fn extract_source_url_header(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-supacloud-source-url")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

async fn resolve_pdf_source_bytes(
    state: &GatewayState,
    req_headers: &HeaderMap,
    body: Bytes,
) -> Result<Vec<u8>, GatewayError> {
    if !body.is_empty() {
        if body.len() > MAX_PAYLOAD_BYTES {
            return Err(GatewayError::payload_too_large(
                "Payload exceeds 64 MiB limit",
            ));
        }
        return Ok(body.to_vec());
    }
    if let Some(source_url) = extract_source_url_header(req_headers) {
        let (fetched, _) = fetch_internal_source_bytes(
            source_url,
            state.config.internal_source_max_bytes,
            state.config.media_process_timeout_ms,
        )
        .await?;
        if fetched.is_empty() {
            return Err(GatewayError::bad_request("Empty PDF payload"));
        }
        return Ok(fetched);
    }
    Err(GatewayError::bad_request("Empty PDF payload"))
}

async fn media_pdf_meta_handler(
    State(state): State<Arc<GatewayState>>,
    req_headers: HeaderMap,
    body: Bytes,
) -> Result<Response, GatewayError> {
    let pdf_bytes = resolve_pdf_source_bytes(&state, &req_headers, body).await?;
    let meta = inspect_pdf(pdf_bytes, &state.config, &state.media_semaphore).await?;
    let json = serde_json::to_vec(&meta).map_err(|err| GatewayError::internal(err.to_string()))?;
    let mut headers = engine_headers();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    if let Ok(val) = HeaderValue::from_str(&meta.pages.to_string()) {
        headers.insert(HeaderName::from_static("x-pdf-page-count"), val);
    }
    Ok((StatusCode::OK, headers, json).into_response())
}

async fn media_pdf_page_handler(
    State(state): State<Arc<GatewayState>>,
    Path(page): Path<i64>,
    Query(query): Query<PdfPageQuery>,
    req_headers: HeaderMap,
    body: Bytes,
) -> Result<Response, GatewayError> {
    let dpi = query.dpi.unwrap_or(150);
    if page < 1 || !(36..=600).contains(&dpi) {
        return Err(GatewayError::bad_request(
            "PDF page and dpi must be valid positive integers",
        ));
    }
    let pdf_bytes = resolve_pdf_source_bytes(&state, &req_headers, body).await?;
    let rendered = render_pdf_page_with_meta(
        pdf_bytes,
        page as u32,
        dpi as u32,
        &state.config,
        &state.media_semaphore,
    )
    .await?;
    let (bytes, content_type, negotiated) =
        maybe_transform_rendered_frame(rendered.png, &req_headers, &state).await?;
    let mut headers = engine_headers();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    if negotiated {
        headers.insert(VARY, HeaderValue::from_static("Accept"));
    }
    if let Some(total) = rendered.total_pages {
        if let Ok(val) = HeaderValue::from_str(&total.to_string()) {
            headers.insert(HeaderName::from_static("x-pdf-page-count"), val);
        }
    }
    Ok((StatusCode::OK, headers, bytes).into_response())
}

async fn media_pdf_pages_handler(
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<PdfPagesQuery>,
    req_headers: HeaderMap,
    body: Bytes,
) -> Result<Response, GatewayError> {
    let dpi = query.dpi.unwrap_or(150);
    if !(36..=600).contains(&dpi) {
        return Err(GatewayError::bad_request(
            "PDF dpi must be an integer between 36 and 600",
        ));
    }
    let pages = parse_pdf_pages_spec(&query.pages, MAX_BATCH_PDF_PAGES)?;
    let pdf_bytes = resolve_pdf_source_bytes(&state, &req_headers, body).await?;

    let rendered = render_pdf_pages(
        pdf_bytes,
        &pages,
        dpi as u32,
        &state.config,
        &state.media_semaphore,
    )
    .await?;

    let mut total_bytes = 0usize;
    let mut batch_content_type = "image/png";
    let mut serialized_pages = Vec::with_capacity(rendered.pages.len());
    for (page_num, png) in rendered.pages {
        let (bytes, content_type, _) =
            maybe_transform_rendered_frame(png, &req_headers, &state).await?;
        batch_content_type = content_type;
        total_bytes = total_bytes.saturating_add(bytes.len());
        if total_bytes > MAX_MEDIA_OUTPUT_BYTES {
            return Err(GatewayError::payload_too_large(
                "Batch PDF output exceeds the 64 MiB limit",
            ));
        }
        serialized_pages.push(serde_json::json!({
            "page": page_num,
            "content_type": content_type,
            "byte_length": bytes.len(),
            "data_base64": STANDARD.encode(&bytes),
        }));
    }

    let payload = serde_json::to_vec(&serde_json::json!({
        "total_pages": rendered.total_pages,
        "dpi": dpi,
        "content_type": batch_content_type,
        "pages": serialized_pages,
    }))
    .map_err(|err| GatewayError::internal(err.to_string()))?;

    let mut headers = engine_headers();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    if let Ok(val) = HeaderValue::from_str(&rendered.total_pages.to_string()) {
        headers.insert(HeaderName::from_static("x-pdf-page-count"), val);
    }
    Ok((StatusCode::OK, headers, payload).into_response())
}

fn attach_video_meta_headers(headers: &mut HeaderMap, meta: Option<&VideoMetadata>) {
    let Some(m) = meta else {
        return;
    };
    if let Ok(val) = HeaderValue::from_str(&m.width.to_string()) {
        headers.insert(HeaderName::from_static("x-video-width"), val);
    }
    if let Ok(val) = HeaderValue::from_str(&m.height.to_string()) {
        headers.insert(HeaderName::from_static("x-video-height"), val);
    }
    if let Some(dur) = m.duration {
        if let Ok(val) = HeaderValue::from_str(&format!("{dur:.3}")) {
            headers.insert(HeaderName::from_static("x-video-duration"), val);
        }
    }
}

async fn media_video_meta_handler(
    State(state): State<Arc<GatewayState>>,
    req_headers: HeaderMap,
    body: Bytes,
) -> Result<Response, GatewayError> {
    let meta = if !body.is_empty() {
        if body.len() > MAX_PAYLOAD_BYTES {
            return Err(GatewayError::payload_too_large(
                "Payload exceeds 64 MiB limit",
            ));
        }
        inspect_video(&body, &state.config, &state.media_semaphore).await?
    } else if let Some(source_url) = extract_source_url_header(&req_headers) {
        inspect_video_url(source_url, &state.config, &state.media_semaphore).await?
    } else {
        return Err(GatewayError::bad_request("Empty video payload"));
    };
    let json = serde_json::to_vec(&meta).map_err(|err| GatewayError::internal(err.to_string()))?;
    let mut headers = engine_headers();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    attach_video_meta_headers(&mut headers, Some(&meta));
    Ok((StatusCode::OK, headers, json).into_response())
}

async fn media_video_frame_handler(
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<VideoFrameQuery>,
    req_headers: HeaderMap,
    body: Bytes,
) -> Result<Response, GatewayError> {
    let second = query.second.unwrap_or(0.0);
    if !second.is_finite() || second < 0.0 {
        return Err(GatewayError::bad_request(
            "second must be a non-negative number",
        ));
    }
    let rendered = if !body.is_empty() {
        if body.len() > MAX_PAYLOAD_BYTES {
            return Err(GatewayError::payload_too_large(
                "Payload exceeds 64 MiB limit",
            ));
        }
        render_video_frame_with_meta(&body, second, &state.config, &state.media_semaphore).await?
    } else if let Some(source_url) = extract_source_url_header(&req_headers) {
        render_video_frame_from_url(source_url, second, &state.config, &state.media_semaphore)
            .await?
    } else {
        return Err(GatewayError::bad_request("Empty video payload"));
    };
    let (bytes, content_type, negotiated) =
        maybe_transform_rendered_frame(rendered.png, &req_headers, &state).await?;

    let mut headers = engine_headers();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    if negotiated {
        headers.insert(VARY, HeaderValue::from_static("Accept"));
    }
    attach_video_meta_headers(&mut headers, rendered.meta.as_ref());
    Ok((StatusCode::OK, headers, bytes).into_response())
}

async fn media_video_frames_handler(
    State(state): State<Arc<GatewayState>>,
    Query(query): Query<VideoFramesQuery>,
    req_headers: HeaderMap,
    body: Bytes,
) -> Result<Response, GatewayError> {
    let seconds = parse_video_seconds_spec(&query.seconds, MAX_BATCH_VIDEO_FRAMES)?;
    let rendered = if !body.is_empty() {
        if body.len() > MAX_PAYLOAD_BYTES {
            return Err(GatewayError::payload_too_large(
                "Payload exceeds 64 MiB limit",
            ));
        }
        render_video_frames(&body, &seconds, &state.config, &state.media_semaphore).await?
    } else if let Some(source_url) = extract_source_url_header(&req_headers) {
        render_video_frames_from_url(source_url, &seconds, &state.config, &state.media_semaphore)
            .await?
    } else {
        return Err(GatewayError::bad_request("Empty video payload"));
    };

    let mut total_bytes = 0usize;
    let mut batch_content_type = "image/png";
    let mut serialized_frames = Vec::with_capacity(rendered.frames.len());
    for (sec, png) in rendered.frames {
        let (bytes, content_type, _) =
            maybe_transform_rendered_frame(png, &req_headers, &state).await?;
        batch_content_type = content_type;
        total_bytes = total_bytes.saturating_add(bytes.len());
        if total_bytes > MAX_MEDIA_OUTPUT_BYTES {
            return Err(GatewayError::payload_too_large(
                "Batch video output exceeds the 64 MiB limit",
            ));
        }
        serialized_frames.push(serde_json::json!({
            "second": sec,
            "content_type": content_type,
            "byte_length": bytes.len(),
            "data_base64": STANDARD.encode(&bytes),
        }));
    }

    let payload = serde_json::to_vec(&serde_json::json!({
        "duration": rendered.meta.as_ref().and_then(|m| m.duration),
        "width": rendered.meta.as_ref().map(|m| m.width),
        "height": rendered.meta.as_ref().map(|m| m.height),
        "codec": rendered.meta.as_ref().and_then(|m| m.codec.as_deref()),
        "format": rendered.meta.as_ref().map(|m| m.format.as_str()),
        "content_type": batch_content_type,
        "frames": serialized_frames,
    }))
    .map_err(|err| GatewayError::internal(err.to_string()))?;

    let mut headers = engine_headers();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    attach_video_meta_headers(&mut headers, rendered.meta.as_ref());
    Ok((StatusCode::OK, headers, payload).into_response())
}

async fn thumbor_root_handler(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, GatewayError> {
    handle_thumbor_post(state, "/", headers, body).await
}

async fn thumbor_path_handler(
    State(state): State<Arc<GatewayState>>,
    Path(rest): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, GatewayError> {
    let path = format!("/{rest}");
    handle_thumbor_post(state, &path, headers, body).await
}

async fn handle_thumbor_post(
    state: Arc<GatewayState>,
    path: &str,
    req_headers: HeaderMap,
    body: Bytes,
) -> Result<Response, GatewayError> {
    let mut options = parse_path(path);
    let negotiated_format = options.format.is_none();
    if negotiated_format {
        options.format = negotiate_accept_format(&req_headers);
    }
    if options.auto_rotate.is_none() {
        options.auto_rotate = Some(state.config.auto_rotate);
    }
    if options.strip_color_profile.is_none() {
        options.strip_color_profile = Some(state.config.strip_color_profile);
    }
    if options.strip_metadata.is_none() {
        options.strip_metadata = Some(state.config.strip_metadata);
    }
    if options.max_animation_frames == 0 {
        options.max_animation_frames = state.config.max_animation_frames;
    }
    if options.max_animation_frame_resolution == 0.0 {
        options.max_animation_frame_resolution = state.config.max_animation_frame_resolution;
    }
    if options.watermark_font_path.is_none() {
        options.watermark_font_path = state.config.watermark_font_path.clone();
    }
    if options.quality == 80 && state.config.quality != 80 {
        options.quality = state.config.quality;
    }

    let watermark_image = if let Some(wm_hdr) = req_headers
        .get("x-supacloud-watermark-image")
        .and_then(|v| v.to_str().ok())
    {
        let decoded = STANDARD
            .decode(wm_hdr.trim().as_bytes())
            .map_err(|_| GatewayError::bad_request("Invalid watermark image encoding"))?;
        Some(decoded)
    } else {
        None
    };

    let mut content_type = req_headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let source_url_header = extract_source_url_header(&req_headers).map(str::to_string);

    let (source_bytes, media_kind, from_video_url) = if !body.is_empty() {
        if body.len() > MAX_PAYLOAD_BYTES {
            return Err(GatewayError::payload_too_large(
                "Payload exceeds 64 MiB limit",
            ));
        }
        let kind = detect_media_kind(&body, None, content_type.as_deref());
        (Some(body.to_vec()), kind, None)
    } else if let Some(source_url) = source_url_header {
        let validated = validate_internal_media_url(&source_url)?;
        if content_type
            .as_deref()
            .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("video/"))
        {
            (None, Some(MediaKind::Video), Some(validated))
        } else {
            let (fetched, upstream_ct) = fetch_internal_source_bytes(
                &validated,
                state.config.internal_source_max_bytes,
                state.config.media_process_timeout_ms,
            )
            .await?;
            if fetched.is_empty() {
                return Err(GatewayError::bad_request("Empty image payload"));
            }
            if content_type.is_none() {
                content_type = upstream_ct;
            }
            let kind = detect_media_kind(&fetched, None, content_type.as_deref());
            (Some(fetched), kind, None)
        }
    } else {
        return Err(GatewayError::bad_request("Empty image payload"));
    };

    let mut pdf_page_count: Option<u32> = None;
    let mut video_meta: Option<VideoMetadata> = None;

    let raw = if media_kind == Some(MediaKind::Video) {
        if let Some(video_url) = from_video_url {
            if options.is_meta {
                let meta =
                    inspect_video_url(&video_url, &state.config, &state.media_semaphore).await?;
                let json = serde_json::to_vec_pretty(&meta)
                    .map_err(|err| GatewayError::internal(err.to_string()))?;
                let mut headers = engine_headers();
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                headers.insert(
                    CACHE_CONTROL,
                    HeaderValue::from_static("public, max-age=3600, stale-while-revalidate=86400"),
                );
                attach_video_meta_headers(&mut headers, Some(&meta));
                return Ok((StatusCode::OK, headers, json).into_response());
            }
            let rendered = render_video_frame_from_url(
                &video_url,
                options.video_second.unwrap_or(0.0),
                &state.config,
                &state.media_semaphore,
            )
            .await?;
            video_meta = rendered.meta;
            rendered.png
        } else {
            let body_bytes = source_bytes.unwrap_or_default();
            if options.is_meta {
                let meta =
                    inspect_video(&body_bytes, &state.config, &state.media_semaphore).await?;
                let json = serde_json::to_vec_pretty(&meta)
                    .map_err(|err| GatewayError::internal(err.to_string()))?;
                let mut headers = engine_headers();
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                headers.insert(
                    CACHE_CONTROL,
                    HeaderValue::from_static("public, max-age=3600, stale-while-revalidate=86400"),
                );
                attach_video_meta_headers(&mut headers, Some(&meta));
                return Ok((StatusCode::OK, headers, json).into_response());
            }
            let rendered = render_video_frame_with_meta(
                &body_bytes,
                options.video_second.unwrap_or(0.0),
                &state.config,
                &state.media_semaphore,
            )
            .await?;
            video_meta = rendered.meta;
            rendered.png
        }
    } else if media_kind == Some(MediaKind::Pdf) {
        let body_bytes = source_bytes.unwrap_or_default();
        if options.is_meta {
            let meta = inspect_pdf(body_bytes, &state.config, &state.media_semaphore).await?;
            let json = serde_json::to_vec_pretty(&serde_json::json!({
                "format": "pdf",
                "mime_type": "application/pdf",
                "pages": meta.pages,
            }))
            .map_err(|err| GatewayError::internal(err.to_string()))?;
            let mut headers = engine_headers();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            headers.insert(
                CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=3600, stale-while-revalidate=86400"),
            );
            if let Ok(val) = HeaderValue::from_str(&meta.pages.to_string()) {
                headers.insert(HeaderName::from_static("x-pdf-page-count"), val);
            }
            return Ok((StatusCode::OK, headers, json).into_response());
        }
        let skip_page_count = req_headers
            .get("x-supacloud-skip-pdf-page-count")
            .and_then(|v| v.to_str().ok())
            == Some("1");
        let rendered = render_pdf_page_with_options(
            body_bytes,
            options.page.saturating_add(1),
            options.pdf_dpi.unwrap_or(150),
            !skip_page_count,
            &state.config,
            &state.media_semaphore,
        )
        .await?;
        pdf_page_count = rendered.total_pages;
        options.page = 0;
        rendered.png
    } else {
        source_bytes.unwrap_or_default()
    };

    let processed = tokio::task::spawn_blocking(move || {
        process_image(&raw, &options, watermark_image.as_deref())
    })
    .await
    .map_err(|_| GatewayError::internal("Image processing task panicked"))??;

    let mut headers = engine_headers();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static(processed.content_type),
    );
    headers.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=3600, stale-while-revalidate=86400"),
    );
    if negotiated_format {
        headers.insert(VARY, HeaderValue::from_static("Accept"));
    }
    if let Some(total) = pdf_page_count {
        if let Ok(val) = HeaderValue::from_str(&total.to_string()) {
            headers.insert(HeaderName::from_static("x-pdf-page-count"), val);
        }
    }
    attach_video_meta_headers(&mut headers, video_meta.as_ref());
    Ok((StatusCode::OK, headers, processed.bytes).into_response())
}

async fn imgproxy_fallback(
    State(state): State<Arc<GatewayState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    handle_imgproxy_request(state, method, uri, headers).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn media_pdf_pages_rejects_invalid_pages_and_dpi() {
        let state = Arc::new(GatewayState::from_config(ImgproxyConfig::default()).expect("state"));
        assert!(build_router(ImgproxyConfig::default()).is_ok());

        let bad_pages = media_pdf_pages_handler(
            State(state.clone()),
            Query(PdfPagesQuery {
                pages: "4-2".to_string(),
                dpi: Some(150),
            }),
            HeaderMap::new(),
            Bytes::from_static(b"%PDF-1.4\n"),
        )
        .await
        .unwrap_err();
        assert_eq!(bad_pages.status, StatusCode::BAD_REQUEST);

        let bad_dpi = media_pdf_pages_handler(
            State(state),
            Query(PdfPagesQuery {
                pages: "1-2".to_string(),
                dpi: Some(10),
            }),
            HeaderMap::new(),
            Bytes::from_static(b"%PDF-1.4\n"),
        )
        .await
        .unwrap_err();
        assert_eq!(bad_dpi.status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn media_video_frames_rejects_invalid_seconds() {
        let state = Arc::new(GatewayState::from_config(ImgproxyConfig::default()).expect("state"));

        let bad_neg = media_video_frames_handler(
            State(state.clone()),
            Query(VideoFramesQuery {
                seconds: "0,-2".to_string(),
            }),
            HeaderMap::new(),
            Bytes::from_static(b"fakevideo"),
        )
        .await
        .unwrap_err();
        assert_eq!(bad_neg.status, StatusCode::BAD_REQUEST);

        let too_many = (0..21).map(|i| i.to_string()).collect::<Vec<_>>().join(",");
        let over_limit = media_video_frames_handler(
            State(state),
            Query(VideoFramesQuery { seconds: too_many }),
            HeaderMap::new(),
            Bytes::from_static(b"fakevideo"),
        )
        .await
        .unwrap_err();
        assert_eq!(over_limit.status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn media_handlers_reject_non_http_source_url() {
        let state = Arc::new(GatewayState::from_config(ImgproxyConfig::default()).expect("state"));
        let mut headers = HeaderMap::new();
        headers.insert(
            HeaderName::from_static("x-supacloud-source-url"),
            HeaderValue::from_static("file:///etc/passwd"),
        );

        let err_video =
            media_video_meta_handler(State(state.clone()), headers.clone(), Bytes::new())
                .await
                .unwrap_err();
        assert_eq!(err_video.status, StatusCode::BAD_REQUEST);

        let err_thumbor = handle_thumbor_post(state, "/fit-in/320x0/", headers, Bytes::new())
            .await
            .unwrap_err();
        assert_eq!(err_thumbor.status, StatusCode::BAD_REQUEST);
    }
}
