//! Legacy Management API `/v1/storage/:ref/transform/*` 兼容路由。
//!
//! `packages/management-api` 退役后，数据面原生实现只提供了
//! `/storage/v1/render/*`，而 `@supacloud/js`、FA 过程稿导出以及既有
//! 部署脚本仍会调用 `/v1/storage/:ref/transform/{bytes,pdf/*,video/*}`。
//! 这里复用 Rust `image-gateway` 的媒体能力恢复这些兼容入口，
//! 鉴权继续复用租户投影的 `service_role` 校验。

use crate::server::{map_gateway_err, storage_principal, DataGatewayState};
use axum::body::{to_bytes, Body};
use axum::extract::{DefaultBodyLimit, Path, RawQuery, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use bytes::Bytes;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use supacloud_contracts::ApiPrincipalRole;

const MAX_TRANSFORM_SOURCE_BYTES: usize = 64 * 1024 * 1024;
const MAX_BATCH_PDF_PAGES: usize = 20;
const MAX_BATCH_VIDEO_FRAMES: usize = 20;

pub fn legacy_storage_transform_routes(
    router: Router<Arc<DataGatewayState>>,
) -> Router<Arc<DataGatewayState>> {
    let canonical = Router::new()
        .route(
            "/v1/projects/{project_ref}/storage/transform/bytes",
            post(transform_bytes).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/pdf/meta",
            post(transform_pdf_meta).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/pdf/page/{page}",
            post(transform_pdf_page).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/pdf/pages",
            post(transform_pdf_pages).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/video/meta",
            post(transform_video_meta).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/video/frame",
            post(transform_video_frame).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/video/frames",
            post(transform_video_frames).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/platform/storage/image-transform/health",
            get(image_transform_health),
        );

    let legacy_governed = Router::new()
        .route(
            "/v1/storage/{project_ref}/transform/bytes",
            post(crate::legacy_storage_compat_routes::retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/transform/pdf/meta",
            post(crate::legacy_storage_compat_routes::retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/transform/pdf/page/{page}",
            post(crate::legacy_storage_compat_routes::retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/transform/pdf/pages",
            post(crate::legacy_storage_compat_routes::retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/transform/video/meta",
            post(crate::legacy_storage_compat_routes::retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/transform/video/frame",
            post(crate::legacy_storage_compat_routes::retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/transform/video/frames",
            post(crate::legacy_storage_compat_routes::retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/image-transform/health",
            get(crate::legacy_storage_compat_routes::retired_legacy_v1_storage_tombstone),
        );

    router.merge(canonical).merge(legacy_governed)
}

fn api_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(json!({ "message": message.into(), "code": code })),
    )
        .into_response()
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

fn request_accept(headers: &HeaderMap) -> Option<&str> {
    header_str(headers, "accept")
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn request_content_type(headers: &HeaderMap) -> String {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(|v| v.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

async fn authorize_service_role(
    state: &DataGatewayState,
    project_ref: &str,
    headers: &HeaderMap,
) -> Result<(), Response> {
    let tenant = state
        .snapshots
        .resolve_active_tenant(project_ref)
        .map_err(map_gateway_err)?;
    let role = storage_principal(state, &tenant, headers).map_err(map_gateway_err)?;
    if role != ApiPrincipalRole::ServiceRole {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "403",
            "Project service role or admin privileges required",
        ));
    }
    Ok(())
}

async fn read_bounded_body(headers: &HeaderMap, body: Body, kind: &str) -> Result<Bytes, Response> {
    if let Some(len) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
    {
        if len as usize > MAX_TRANSFORM_SOURCE_BYTES {
            return Err(api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "413",
                format!("{kind} source too large"),
            ));
        }
    }
    let bytes = to_bytes(body, MAX_TRANSFORM_SOURCE_BYTES)
        .await
        .map_err(|_| {
            api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "413",
                format!("{kind} source too large"),
            )
        })?;
    if bytes.is_empty() {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "400",
            format!("{kind} request body is empty"),
        ));
    }
    Ok(bytes)
}

async fn transform_bytes(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = authorize_service_role(&state, &project_ref, &headers).await {
        return resp;
    }
    let content_type = request_content_type(&headers);
    if !content_type.starts_with("image/") {
        return api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "415",
            "Image content type is required",
        );
    }
    let bytes = match read_bounded_body(&headers, body, "Image").await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let params = parse_query(query.as_deref());
    let built = match build_transform_path(&params, request_accept(&headers)) {
        Ok(built) => built,
        Err(message) => return api_error(StatusCode::BAD_REQUEST, "400", message),
    };
    let response = match send_gateway(
        &state,
        Method::POST,
        &built.path,
        Some(&content_type),
        request_accept(&headers),
        None,
        Some(bytes),
    )
    .await
    {
        Ok(resp) => resp,
        Err(resp) => return resp,
    };
    passthrough_upstream(response, "private, max-age=3600", "Image transform failed").await
}

async fn transform_pdf_meta(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = authorize_service_role(&state, &project_ref, &headers).await {
        return resp;
    }
    if request_content_type(&headers) != "application/pdf" {
        return api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "415",
            "PDF content type is required",
        );
    }
    let bytes = match read_bounded_body(&headers, body, "PDF").await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let response = match send_gateway(
        &state,
        Method::POST,
        "/media/pdf/meta",
        Some("application/pdf"),
        None,
        None,
        Some(bytes),
    )
    .await
    {
        Ok(resp) => resp,
        Err(resp) => return resp,
    };
    passthrough_upstream(
        response,
        "private, no-store",
        "PDF metadata inspection failed",
    )
    .await
}

async fn transform_pdf_page(
    State(state): State<Arc<DataGatewayState>>,
    Path((project_ref, page)): Path<(String, String)>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = authorize_service_role(&state, &project_ref, &headers).await {
        return resp;
    }
    let page: u32 = match page.parse() {
        Ok(page) if (1..=10_000).contains(&page) => page,
        _ => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "400",
                "PDF page and dpi must be valid positive integers",
            )
        }
    };
    if request_content_type(&headers) != "application/pdf" {
        return api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "415",
            "PDF content type is required",
        );
    }
    let params = parse_query(query.as_deref());
    let dpi = match parse_dpi(&params) {
        Ok(dpi) => dpi,
        Err(_) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "400",
                "PDF page and dpi must be valid positive integers",
            )
        }
    };
    let image_query = without_keys(&params, &["dpi", "pdf_dpi", "page"]);
    let built = match build_transform_path(&image_query, request_accept(&headers)) {
        Ok(built) => built,
        Err(message) => return api_error(StatusCode::BAD_REQUEST, "400", message),
    };
    let bytes = match read_bounded_body(&headers, body, "PDF").await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let endpoint = format!("/media/pdf/page/{page}?dpi={dpi}");
    let response = match send_gateway(
        &state,
        Method::POST,
        &endpoint,
        Some("application/pdf"),
        request_accept(&headers),
        Some(&built.path),
        Some(bytes),
    )
    .await
    {
        Ok(resp) => resp,
        Err(resp) => return resp,
    };
    passthrough_upstream(
        response,
        "private, max-age=3600",
        "PDF page rendering failed",
    )
    .await
}

async fn transform_pdf_pages(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = authorize_service_role(&state, &project_ref, &headers).await {
        return resp;
    }
    if request_content_type(&headers) != "application/pdf" {
        return api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "415",
            "PDF content type is required",
        );
    }
    let params = parse_query(query.as_deref());
    let dpi = match parse_dpi(&params) {
        Ok(dpi) => dpi,
        Err(message) => return api_error(StatusCode::BAD_REQUEST, "400", message),
    };
    let pages_spec = param(&params, "pages").unwrap_or("").to_string();
    if let Err(message) = parse_pdf_pages_spec(&pages_spec) {
        return api_error(StatusCode::BAD_REQUEST, "400", message);
    }
    let image_query = without_keys(&params, &["pages", "dpi", "pdf_dpi", "page"]);
    let built = match build_transform_path(&image_query, request_accept(&headers)) {
        Ok(built) => built,
        Err(message) => return api_error(StatusCode::BAD_REQUEST, "400", message),
    };
    let bytes = match read_bounded_body(&headers, body, "PDF").await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let encoded_pages: String =
        url::form_urlencoded::byte_serialize(pages_spec.as_bytes()).collect();
    let endpoint = format!("/media/pdf/pages?pages={encoded_pages}&dpi={dpi}");
    let response = match send_gateway(
        &state,
        Method::POST,
        &endpoint,
        Some("application/pdf"),
        request_accept(&headers),
        Some(&built.path),
        Some(bytes),
    )
    .await
    {
        Ok(resp) => resp,
        Err(resp) => return resp,
    };
    passthrough_upstream(
        response,
        "private, no-store",
        "Batch PDF page rendering failed",
    )
    .await
}

async fn transform_video_meta(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = authorize_service_role(&state, &project_ref, &headers).await {
        return resp;
    }
    let content_type = request_content_type(&headers);
    if !content_type.starts_with("video/") {
        return api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "415",
            "Video content type is required",
        );
    }
    let bytes = match read_bounded_body(&headers, body, "Video").await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let response = match send_gateway(
        &state,
        Method::POST,
        "/media/video/meta",
        Some(&content_type),
        None,
        None,
        Some(bytes),
    )
    .await
    {
        Ok(resp) => resp,
        Err(resp) => return resp,
    };
    passthrough_upstream(
        response,
        "private, no-store",
        "Video metadata inspection failed",
    )
    .await
}

async fn transform_video_frame(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = authorize_service_role(&state, &project_ref, &headers).await {
        return resp;
    }
    let content_type = request_content_type(&headers);
    if !content_type.starts_with("video/") {
        return api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "415",
            "Video content type is required",
        );
    }
    let params = parse_query(query.as_deref());
    let second = match param(&params, "second")
        .or_else(|| param(&params, "video_thumbnail_second"))
        .or_else(|| param(&params, "vts"))
        .map(|raw| raw.trim().parse::<f64>())
    {
        Some(Ok(value)) if value.is_finite() && value >= 0.0 => value,
        Some(_) => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "400",
                "second must be a non-negative number",
            )
        }
        None => 0.0,
    };
    let image_query = without_keys(&params, &["second", "video_thumbnail_second", "vts"]);
    let built = match build_transform_path(&image_query, request_accept(&headers)) {
        Ok(built) => built,
        Err(message) => return api_error(StatusCode::BAD_REQUEST, "400", message),
    };
    let bytes = match read_bounded_body(&headers, body, "Video").await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let endpoint = format!("/media/video/frame?second={second}");
    let response = match send_gateway(
        &state,
        Method::POST,
        &endpoint,
        Some(&content_type),
        request_accept(&headers),
        Some(&built.path),
        Some(bytes),
    )
    .await
    {
        Ok(resp) => resp,
        Err(resp) => return resp,
    };
    passthrough_upstream(
        response,
        "private, max-age=3600",
        "Video frame extraction failed",
    )
    .await
}

async fn transform_video_frames(
    State(state): State<Arc<DataGatewayState>>,
    Path(project_ref): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(resp) = authorize_service_role(&state, &project_ref, &headers).await {
        return resp;
    }
    let content_type = request_content_type(&headers);
    if !content_type.starts_with("video/") {
        return api_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "415",
            "Video content type is required",
        );
    }
    let params = parse_query(query.as_deref());
    let seconds_spec = param(&params, "seconds").unwrap_or("").to_string();
    if let Err(message) = parse_video_seconds_spec(&seconds_spec) {
        return api_error(StatusCode::BAD_REQUEST, "400", message);
    }
    let image_query = without_keys(
        &params,
        &["seconds", "second", "video_thumbnail_second", "vts"],
    );
    let built = match build_transform_path(&image_query, request_accept(&headers)) {
        Ok(built) => built,
        Err(message) => return api_error(StatusCode::BAD_REQUEST, "400", message),
    };
    let bytes = match read_bounded_body(&headers, body, "Video").await {
        Ok(bytes) => bytes,
        Err(resp) => return resp,
    };
    let encoded_seconds: String =
        url::form_urlencoded::byte_serialize(seconds_spec.as_bytes()).collect();
    let endpoint = format!("/media/video/frames?seconds={encoded_seconds}");
    let response = match send_gateway(
        &state,
        Method::POST,
        &endpoint,
        Some(&content_type),
        request_accept(&headers),
        Some(&built.path),
        Some(bytes),
    )
    .await
    {
        Ok(resp) => resp,
        Err(resp) => return resp,
    };
    passthrough_upstream(
        response,
        "private, no-store",
        "Batch video frame extraction failed",
    )
    .await
}

async fn image_transform_health(State(state): State<Arc<DataGatewayState>>) -> Response {
    let response = match send_gateway(&state, Method::GET, "/health", None, None, None, None).await
    {
        Ok(resp) => resp,
        Err(_) => {
            return Json(json!({
                "status": "unreachable",
                "message": "Cannot connect to image transform service",
            }))
            .into_response()
        }
    };
    let status = response.status();
    if !status.is_success() {
        return Json(json!({
            "status": "unhealthy",
            "statusCode": status.as_u16(),
        }))
        .into_response();
    }
    let payload: Value = response.json().await.unwrap_or_else(|_| json!({}));
    let mut out = serde_json::Map::new();
    out.insert("status".to_owned(), json!("healthy"));
    if let Some(object) = payload.as_object() {
        for key in ["engine", "capabilities", "features", "media"] {
            if let Some(value) = object.get(key) {
                out.insert(key.to_owned(), value.clone());
            }
        }
    }
    Json(Value::Object(out)).into_response()
}

async fn send_gateway(
    state: &DataGatewayState,
    method: Method,
    path_and_query: &str,
    content_type: Option<&str>,
    accept: Option<&str>,
    transform_path: Option<&str>,
    body: Option<Bytes>,
) -> Result<reqwest::Response, Response> {
    let target = format!(
        "{}{}",
        crate::storage_engine::image_transform_base_url(),
        path_and_query
    );
    let reqwest_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::POST);
    let mut req = state.http.request(reqwest_method, &target);
    if let Some(content_type) = content_type {
        req = req.header(reqwest::header::CONTENT_TYPE, content_type);
    }
    if let Some(accept) = accept {
        req = req.header(reqwest::header::ACCEPT, accept);
    }
    if let Some(transform_path) = transform_path {
        req = req.header("x-supacloud-transform-path", transform_path);
    }
    if let Some(body) = body {
        req = req.body(body);
    }
    req.send().await.map_err(|error| {
        api_error(
            StatusCode::BAD_GATEWAY,
            "502",
            format!("Image processing service unavailable: {error}"),
        )
    })
}

async fn passthrough_upstream(
    response: reqwest::Response,
    cache_control: &'static str,
    fallback_message: &str,
) -> Response {
    let status =
        StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let upstream_headers = response.headers().clone();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        let trimmed = text.trim();
        let message = if trimmed.is_empty() {
            fallback_message.to_owned()
        } else {
            trimmed.to_owned()
        };
        let lowered = message.to_ascii_lowercase();
        let code = if lowered.contains("pdf_password_required")
            || lowered.contains("password-protected")
            || lowered.contains("incorrect password")
            || lowered.contains("encrypted")
        {
            "PDF_PASSWORD_REQUIRED".to_owned()
        } else {
            status.as_u16().to_string()
        };
        let mut out = api_error(status, &code, message);
        if let Some(retry_after) = upstream_headers.get(header::RETRY_AFTER) {
            out.headers_mut()
                .insert(header::RETRY_AFTER, retry_after.clone());
        }
        return out;
    }

    let bytes = match response.bytes().await {
        Ok(bytes) => bytes,
        Err(error) => {
            return api_error(
                StatusCode::BAD_GATEWAY,
                "502",
                format!("{fallback_message}: {error}"),
            )
        }
    };
    let mut out = Response::new(Body::from(bytes));
    *out.status_mut() = status;
    for name in [
        "content-type",
        "content-length",
        "etag",
        "vary",
        "x-image-engine",
        "x-pdf-page-count",
        "x-video-duration",
        "x-video-width",
        "x-video-height",
        "x-supacloud-transform-cache",
    ] {
        if let Some(value) = upstream_headers.get(name) {
            if let Ok(header_name) = HeaderName::from_bytes(name.as_bytes()) {
                if header_name != header::CONTENT_LENGTH {
                    out.headers_mut().insert(header_name, value.clone());
                }
            }
        }
    }
    out.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    out
}

fn parse_query(query: Option<&str>) -> Vec<(String, String)> {
    let Some(query) = query else {
        return Vec::new();
    };
    url::form_urlencoded::parse(query.as_bytes())
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect()
}

fn param<'a>(params: &'a [(String, String)], key: &str) -> Option<&'a str> {
    params
        .iter()
        .rev()
        .find(|(candidate, _)| candidate == key)
        .map(|(_, value)| value.as_str())
}

fn without_keys(params: &[(String, String)], keys: &[&str]) -> Vec<(String, String)> {
    params
        .iter()
        .filter(|(key, _)| !keys.contains(&key.as_str()))
        .cloned()
        .collect()
}

fn enabled(params: &[(String, String)], key: &str) -> bool {
    param(params, key)
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes"
            )
        })
        .unwrap_or(false)
}

fn parse_dim_param(params: &[(String, String)], key: &str) -> Result<Option<u32>, String> {
    let Some(raw) = param(params, key) else {
        return Ok(None);
    };
    let value: i64 = raw
        .trim()
        .parse()
        .map_err(|_| format!("{key} must be an integer from 0 to 10000"))?;
    if !(0..=10_000).contains(&value) {
        return Err(format!("{key} must be an integer from 0 to 10000"));
    }
    Ok(Some(value as u32))
}

fn parse_dpi(params: &[(String, String)]) -> Result<u32, String> {
    let Some(raw) = param(params, "dpi").or_else(|| param(params, "pdf_dpi")) else {
        return Ok(150);
    };
    let dpi: i64 = raw
        .trim()
        .parse()
        .map_err(|_| "PDF dpi must be an integer between 36 and 600".to_owned())?;
    if !(36..=600).contains(&dpi) {
        return Err("PDF dpi must be an integer between 36 and 600".to_owned());
    }
    Ok(dpi as u32)
}

fn negotiated_format(accept: Option<&str>) -> Option<&'static str> {
    let normalized = accept?.to_ascii_lowercase();
    if normalized.contains("image/avif") {
        Some("avif")
    } else if normalized.contains("image/webp") {
        Some("webp")
    } else {
        None
    }
}

struct BuiltTransform {
    path: String,
    #[allow(dead_code)]
    output_format: Option<String>,
}

fn filter(name: &str, value: &str) -> String {
    format!("{name}({value})")
}

fn base64url_text(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(value.as_bytes())
}

fn build_transform_path(
    params: &[(String, String)],
    accept: Option<&str>,
) -> Result<BuiltTransform, String> {
    let raw_format = param(params, "format").map(|value| value.trim().to_ascii_lowercase());
    let preserve_origin = raw_format.as_deref() == Some("origin");
    let output_format = if preserve_origin {
        None
    } else {
        let format = match raw_format.as_deref() {
            None => negotiated_format(accept).unwrap_or("webp").to_owned(),
            Some("jpg") | Some("jpeg") => "jpeg".to_owned(),
            Some("tif") | Some("tiff") => "tiff".to_owned(),
            Some(value) if matches!(value, "webp" | "avif" | "png" | "gif" | "bmp") => {
                value.to_owned()
            }
            Some(value) => return Err(format!("Unsupported image format: {value}")),
        };
        Some(format)
    };

    let resize_raw = param(params, "resize").map(|value| value.trim().to_ascii_lowercase());
    if let Some(resize) = resize_raw.as_deref() {
        if !matches!(resize, "cover" | "contain" | "fill" | "embed") {
            return Err(format!("Unsupported resize mode: {resize}"));
        }
    }
    let width_param = parse_dim_param(params, "width")?;
    let height = parse_dim_param(params, "height")?;
    let max_width = match parse_dim_param(params, "maxWidth")? {
        Some(value) => Some(value),
        None => parse_dim_param(params, "max_width")?,
    };
    let used_max_width = width_param.is_none() && max_width.is_some();
    let width = width_param.or(max_width);
    let resize = resize_raw.unwrap_or_else(|| {
        if used_max_width {
            "contain".to_owned()
        } else {
            "cover".to_owned()
        }
    });
    let fit_in = enabled(params, "fit_in") || resize == "contain" || resize == "embed";
    let stretch = resize == "fill" || enabled(params, "stretch");
    let flip_h = param(params, "flip")
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "horizontal" | "both"
            )
        })
        .unwrap_or(false)
        || enabled(params, "flip_h");
    let flip_v = param(params, "flip")
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "vertical" | "both"
            )
        })
        .unwrap_or(false)
        || enabled(params, "flip_v");

    let mut parts: Vec<String> = Vec::new();
    if enabled(params, "full_fit_in") {
        parts.push("full-fit-in".to_owned());
    } else if fit_in {
        parts.push("fit-in".to_owned());
    } else if stretch {
        parts.push("stretch".to_owned());
    }
    if width.is_some() || height.is_some() {
        let width_part = width
            .map(|value| format!("{}{}", if flip_h { "-" } else { "" }, value))
            .unwrap_or_else(|| "0".to_owned());
        let height_part = height
            .map(|value| format!("{}{}", if flip_v { "-" } else { "" }, value))
            .unwrap_or_else(|| "0".to_owned());
        parts.push(format!("{width_part}x{height_part}"));
    }

    let mut filters: Vec<String> = Vec::new();
    if let Some(format) = &output_format {
        filters.push(filter("format", format));
    }
    let quality: i64 = match param(params, "quality") {
        Some(raw) => raw
            .trim()
            .parse()
            .map_err(|_| "quality must be an integer from 0 to 100".to_owned())?,
        None => 80,
    };
    if !(0..=100).contains(&quality) {
        return Err("quality must be an integer from 0 to 100".to_owned());
    }
    filters.push(filter("quality", &quality.to_string()));

    if enabled(params, "grayscale") {
        filters.push("grayscale()".to_owned());
    }
    if enabled(params, "invert") {
        filters.push("invert()".to_owned());
    }
    if let Some(raw) = param(params, "rotate") {
        let rotate: i32 = raw
            .trim()
            .parse()
            .map_err(|_| "rotate must be 0, 90, 180 or 270".to_owned())?;
        if ![0, 90, 180, 270].contains(&rotate) {
            return Err("rotate must be 0, 90, 180 or 270".to_owned());
        }
        filters.push(filter("rotate", &rotate.to_string()));
    }
    if let Some(raw) = param(params, "sharpen") {
        filters.push(filter("sharpen", raw.trim()));
    }
    if let Some(raw) = param(params, "blur").or_else(|| param(params, "sigma")) {
        filters.push(filter("blur", raw.trim()));
    }
    if let Some(raw) = param(params, "brightness") {
        filters.push(filter("brightness", raw.trim()));
    }
    if let Some(raw) = param(params, "contrast") {
        filters.push(filter("contrast", raw.trim()));
    }
    if let Some(raw) = param(params, "saturation") {
        filters.push(filter("saturation", raw.trim()));
    }
    if let Some(raw) = param(params, "pixelate") {
        filters.push(filter("pixelate", raw.trim()));
    }
    if let Some(raw) = param(params, "padding") {
        filters.push(filter("padding", raw.trim()));
    }
    if let Some(raw) = param(params, "background").or_else(|| param(params, "background_color")) {
        filters.push(filter("background", raw.trim()));
    }
    if let Some(raw) = param(params, "max_bytes") {
        filters.push(filter("max_bytes", raw.trim()));
    }
    if enabled(params, "upscale") {
        filters.push(filter("upscale", "1"));
    } else if enabled(params, "no_upscale") || used_max_width {
        filters.push(filter("no_upscale", "1"));
    }

    for key in [
        "gravity",
        "crop",
        "dpr",
        "zoom",
        "resize_filter",
        "resizing_algorithm",
        "resizing_type",
        "min_width",
        "min_height",
        "adjust",
        "gamma",
        "hue",
        "modulate",
        "bitdepth",
        "png_options",
        "jpeg_options",
        "webp_options",
        "avif_options",
        "trim",
        "trim_tolerance",
        "trim_side",
        "monochrome",
        "duotone",
        "colorize",
        "unsharp_masking",
    ] {
        if let Some(raw) = param(params, key) {
            filters.push(filter(key, raw.trim()));
        }
    }
    if let Some(raw) = param(params, "video_thumbnail_second").or_else(|| param(params, "vts")) {
        let second: f64 = raw
            .trim()
            .parse()
            .map_err(|_| "video_thumbnail_second must be a non-negative number".to_owned())?;
        if !second.is_finite() || second < 0.0 {
            return Err("video_thumbnail_second must be a non-negative number".to_owned());
        }
        filters.push(filter("vts", &second.to_string()));
    }
    if let Some(raw) = param(params, "page") {
        let page: i64 = raw
            .trim()
            .parse()
            .map_err(|_| "page must be an integer from 1 to 10000".to_owned())?;
        if !(1..=10_000).contains(&page) {
            return Err("page must be an integer from 1 to 10000".to_owned());
        }
        filters.push(filter("page", &(page - 1).to_string()));
    }
    if let Some(raw) = param(params, "dpi").or_else(|| param(params, "pdf_dpi")) {
        let dpi: i64 = raw
            .trim()
            .parse()
            .map_err(|_| "dpi must be an integer from 36 to 600".to_owned())?;
        if !(36..=600).contains(&dpi) {
            return Err("dpi must be an integer from 36 to 600".to_owned());
        }
        filters.push(filter("dpi", &dpi.to_string()));
    }
    for key in ["strip_metadata", "strip_icc", "strip_exif"] {
        if enabled(params, key) {
            filters.push(filter(key, "1"));
        }
    }
    for key in ["extend", "extend_aspect_ratio", "auto_rotate"] {
        if param(params, key).is_some() {
            filters.push(filter(key, if enabled(params, key) { "1" } else { "0" }));
        }
    }

    let watermark_text = param(params, "text")
        .or_else(|| param(params, "watermark"))
        .or_else(|| param(params, "wm"))
        .or_else(|| param(params, "wm_text"));
    if let Some(text) = watermark_text {
        let x = param(params, "text_x")
            .or_else(|| param(params, "wm_dx"))
            .unwrap_or("center");
        let y = param(params, "text_y")
            .or_else(|| param(params, "wm_dy"))
            .unwrap_or("bottom");
        let color = param(params, "text_color").unwrap_or("white");
        let opacity: f64 = param(params, "opacity")
            .or_else(|| param(params, "wm_opacity"))
            .and_then(|raw| raw.trim().parse::<f64>().ok())
            .filter(|value| value.is_finite())
            .unwrap_or(0.3);
        let opacity = (opacity * 100.0).round().clamp(0.0, 100.0) as i64;
        filters.push(filter(
            "text",
            &format!(
                "b64:{},{},{},sans bold 14,{},{}",
                base64url_text(text),
                x.trim(),
                y.trim(),
                color.trim(),
                opacity
            ),
        ));
    }

    parts.push(format!("filters:{}", filters.join(":")));
    Ok(BuiltTransform {
        path: format!("/{}/", parts.join("/")),
        output_format,
    })
}

fn parse_pdf_pages_spec(spec: &str) -> Result<Vec<u32>, String> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err("pages query parameter is required".to_owned());
    }
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    for part in trimmed.split(',') {
        let part = part.trim();
        if part.is_empty() {
            return Err("pages query parameter contains an empty segment".to_owned());
        }
        if let Some((start_raw, end_raw)) = part.split_once('-') {
            let start = parse_page_number(start_raw.trim(), part)?;
            let end = parse_page_number(end_raw.trim(), part)?;
            if end < start {
                return Err(format!("Invalid PDF page range: {part}"));
            }
            for page in start..=end {
                if seen.insert(page) {
                    if result.len() >= MAX_BATCH_PDF_PAGES {
                        return Err(format!(
                            "At most {MAX_BATCH_PDF_PAGES} PDF pages can be rendered per batch request"
                        ));
                    }
                    result.push(page);
                }
            }
        } else {
            let page = parse_page_number(part, part)?;
            if seen.insert(page) {
                if result.len() >= MAX_BATCH_PDF_PAGES {
                    return Err(format!(
                        "At most {MAX_BATCH_PDF_PAGES} PDF pages can be rendered per batch request"
                    ));
                }
                result.push(page);
            }
        }
    }
    if result.is_empty() {
        return Err("pages query parameter is empty".to_owned());
    }
    Ok(result)
}

fn parse_page_number(raw: &str, part: &str) -> Result<u32, String> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("Invalid PDF page number: {part}"));
    }
    let page: u32 = raw
        .parse()
        .map_err(|_| format!("Invalid PDF page number: {part}"))?;
    if page < 1 {
        return Err("PDF page numbers must be >= 1".to_owned());
    }
    Ok(page)
}

fn parse_video_seconds_spec(spec: &str) -> Result<Vec<f64>, String> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err("Invalid video seconds specification".to_owned());
    }
    let mut result = Vec::new();
    for part in trimmed.split(',') {
        let part = part.trim();
        if part.is_empty() {
            return Err("Invalid video seconds specification".to_owned());
        }
        let second: f64 = part
            .parse()
            .map_err(|_| "Invalid video seconds specification".to_owned())?;
        if !second.is_finite() || second < 0.0 {
            return Err("Invalid video seconds specification".to_owned());
        }
        if result.len() >= MAX_BATCH_VIDEO_FRAMES {
            return Err(format!(
                "At most {MAX_BATCH_VIDEO_FRAMES} video frames can be extracted per batch request"
            ));
        }
        result.push(second);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn builds_fa_report_export_transform_path() {
        let built = build_transform_path(
            &params(&[
                ("width", "4096"),
                ("height", "4096"),
                ("resize", "contain"),
                ("format", "png"),
                ("quality", "88"),
            ]),
            None,
        )
        .expect("path");
        assert_eq!(
            built.path,
            "/fit-in/4096x4096/filters:format(png):quality(88)/"
        );
        assert_eq!(built.output_format.as_deref(), Some("png"));
    }

    #[test]
    fn honors_max_width_no_upscale_and_origin_format() {
        let built = build_transform_path(
            &params(&[("maxWidth", "800"), ("quality", "80"), ("format", "webp")]),
            None,
        )
        .expect("path");
        assert_eq!(
            built.path,
            "/fit-in/800x0/filters:format(webp):quality(80):no_upscale(1)/"
        );

        let origin = build_transform_path(
            &params(&[("format", "origin"), ("quality", "75")]),
            Some("image/avif"),
        )
        .expect("origin path");
        assert_eq!(origin.path, "/filters:quality(75)/");
        assert!(origin.output_format.is_none());
    }

    #[test]
    fn negotiates_accept_format_and_rejects_invalid_parameters() {
        let built = build_transform_path(&params(&[("width", "640")]), Some("image/webp,*/*"))
            .expect("negotiated");
        assert_eq!(built.path, "/640x0/filters:format(webp):quality(80)/");

        assert!(build_transform_path(&params(&[("format", "bmp2")]), None).is_err());
        assert!(build_transform_path(&params(&[("resize", "squish")]), None).is_err());
        assert!(build_transform_path(&params(&[("quality", "101")]), None).is_err());
        assert!(build_transform_path(&params(&[("rotate", "45")]), None).is_err());
    }

    #[test]
    fn validates_pdf_pages_and_video_seconds_specs() {
        assert_eq!(parse_pdf_pages_spec("1-2,4").unwrap(), vec![1, 2, 4]);
        assert!(parse_pdf_pages_spec("").is_err());
        assert!(parse_pdf_pages_spec("4-2").is_err());
        assert!(parse_pdf_pages_spec("1-21").is_err());

        assert_eq!(
            parse_video_seconds_spec("0,1.5,3").unwrap(),
            vec![0.0, 1.5, 3.0]
        );
        assert!(parse_video_seconds_spec("").is_err());
        assert!(parse_video_seconds_spec("0,-1").is_err());
        assert!(
            parse_video_seconds_spec("0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20")
                .is_err()
        );
    }
}
