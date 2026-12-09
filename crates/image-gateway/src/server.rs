use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::header::{ACCEPT, CACHE_CONTROL, CONTENT_TYPE, VARY};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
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
use crate::media::{
    detect_media_kind, inspect_pdf, inspect_video, render_pdf_page, render_video_frame, MediaKind,
};
use crate::parser::parse_path;
use crate::types::TargetFormat;

#[derive(Debug, Deserialize)]
pub struct PdfPageQuery {
    pub dpi: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct VideoFrameQuery {
    pub second: Option<f64>,
}

pub fn build_router(config: ImgproxyConfig) -> Result<Router, GatewayError> {
    let state = Arc::new(GatewayState::from_config(config)?);
    let max_body = MAX_PAYLOAD_BYTES + 1024 * 1024;

    Ok(Router::new()
        .route("/healthcheck", get(health_handler).post(health_handler))
        .route("/health", get(health_handler).post(health_handler))
        .route("/media/pdf/meta", post(media_pdf_meta_handler))
        .route("/media/pdf/page/{page}", post(media_pdf_page_handler))
        .route("/media/video/meta", post(media_video_meta_handler))
        .route("/media/video/frame", post(media_video_frame_handler))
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

async fn health_handler() -> Response {
    let caps = supacloud_image_core::capabilities();
    let features = supacloud_image_core::optional_feature_status();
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

async fn media_pdf_meta_handler(
    State(state): State<Arc<GatewayState>>,
    body: Bytes,
) -> Result<Response, GatewayError> {
    if body.is_empty() {
        return Err(GatewayError::bad_request("Empty PDF payload"));
    }
    if body.len() > MAX_PAYLOAD_BYTES {
        return Err(GatewayError::payload_too_large(
            "Payload exceeds 64 MiB limit",
        ));
    }
    let meta = inspect_pdf(body.to_vec(), &state.config, &state.media_semaphore).await?;
    let json = serde_json::to_vec(&meta).map_err(|err| GatewayError::internal(err.to_string()))?;
    let mut headers = engine_headers();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    Ok((StatusCode::OK, headers, json).into_response())
}

async fn media_pdf_page_handler(
    State(state): State<Arc<GatewayState>>,
    Path(page): Path<i64>,
    Query(query): Query<PdfPageQuery>,
    body: Bytes,
) -> Result<Response, GatewayError> {
    let dpi = query.dpi.unwrap_or(120);
    if page < 1 || !(36..=600).contains(&dpi) {
        return Err(GatewayError::bad_request(
            "PDF page and dpi must be valid positive integers",
        ));
    }
    if body.is_empty() {
        return Err(GatewayError::bad_request("Empty PDF payload"));
    }
    if body.len() > MAX_PAYLOAD_BYTES {
        return Err(GatewayError::payload_too_large(
            "Payload exceeds 64 MiB limit",
        ));
    }
    let png = render_pdf_page(
        body.to_vec(),
        page as u32,
        dpi as u32,
        &state.config,
        &state.media_semaphore,
    )
    .await?;
    let mut headers = engine_headers();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("image/png"));
    headers.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    Ok((StatusCode::OK, headers, png).into_response())
}

async fn media_video_meta_handler(
    State(state): State<Arc<GatewayState>>,
    body: Bytes,
) -> Result<Response, GatewayError> {
    if body.is_empty() {
        return Err(GatewayError::bad_request("Empty video payload"));
    }
    if body.len() > MAX_PAYLOAD_BYTES {
        return Err(GatewayError::payload_too_large(
            "Payload exceeds 64 MiB limit",
        ));
    }
    let meta = inspect_video(&body, &state.config, &state.media_semaphore).await?;
    let json = serde_json::to_vec(&meta).map_err(|err| GatewayError::internal(err.to_string()))?;
    let mut headers = engine_headers();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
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
    if body.is_empty() {
        return Err(GatewayError::bad_request("Empty video payload"));
    }
    if body.len() > MAX_PAYLOAD_BYTES {
        return Err(GatewayError::payload_too_large(
            "Payload exceeds 64 MiB limit",
        ));
    }
    let frame = render_video_frame(&body, second, &state.config, &state.media_semaphore).await?;

    let transform_path = req_headers
        .get("x-supacloud-transform-path")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(path) = transform_path {
        let mut options = parse_path(path);
        let negotiated = options.format.is_none();
        if negotiated {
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
        let processed = tokio::task::spawn_blocking(move || process_image(&frame, &options, None))
            .await
            .map_err(|_| GatewayError::internal("Image processing task panicked"))??;

        let mut headers = engine_headers();
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static(processed.content_type),
        );
        headers.insert(
            CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=3600"),
        );
        if negotiated {
            headers.insert(VARY, HeaderValue::from_static("Accept"));
        }
        return Ok((StatusCode::OK, headers, processed.bytes).into_response());
    }

    let mut headers = engine_headers();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("image/png"));
    headers.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    Ok((StatusCode::OK, headers, frame).into_response())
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
    if body.is_empty() {
        return Err(GatewayError::bad_request("Empty image payload"));
    }
    if body.len() > MAX_PAYLOAD_BYTES {
        return Err(GatewayError::payload_too_large(
            "Payload exceeds 64 MiB limit",
        ));
    }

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

    let content_type = req_headers.get(CONTENT_TYPE).and_then(|v| v.to_str().ok());
    let media_kind = detect_media_kind(&body, None, content_type);

    let raw = if media_kind == Some(MediaKind::Video) {
        if options.is_meta {
            let meta = inspect_video(&body, &state.config, &state.media_semaphore).await?;
            let json = serde_json::to_vec_pretty(&meta)
                .map_err(|err| GatewayError::internal(err.to_string()))?;
            let mut headers = engine_headers();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            headers.insert(
                CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=3600, stale-while-revalidate=86400"),
            );
            return Ok((StatusCode::OK, headers, json).into_response());
        }
        render_video_frame(
            &body,
            options.video_second.unwrap_or(0.0),
            &state.config,
            &state.media_semaphore,
        )
        .await?
    } else {
        body.to_vec()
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
