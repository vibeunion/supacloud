use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use futures_util::StreamExt;
use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder};
use serde::Serialize;
use supacloud_image_core::pixels::CropRect;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::{Semaphore, SemaphorePermit};

use crate::animation::{encode_animated_webp, AnimationFrame};
use crate::config::ImgproxyConfig;
use crate::engine::{crop_rgba, decode_image, parse_rgba_color, resize_rgba};
use crate::error::GatewayError;
use crate::types::{ResizeFilter, VideoThumbnailAnimationOptions, VideoThumbnailTileOptions};
use crate::watermark::RgbaBuffer;

pub const MAX_MEDIA_OUTPUT_BYTES: usize = 64 * 1024 * 1024;

const VIDEO_EXTENSIONS: &[&str] = &[
    "3gp", "avi", "flv", "m4v", "mkv", "mov", "mp4", "mpeg", "mpg", "ogv", "ts", "webm", "wmv",
];

const VIDEO_FTYP_BRANDS: &[&[u8; 4]] = &[
    b"isom", b"iso2", b"iso3", b"iso4", b"iso5", b"iso6", b"mp41", b"mp42", b"M4V ", b"M4VH",
    b"M4VP", b"qt  ", b"avc1", b"3gp4", b"3gp5", b"3gp6", b"3g2a", b"dash", b"msnv", b"mp71",
    b"f4v ",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Pdf,
    Video,
}

#[derive(Debug, Clone, Serialize)]
pub struct VideoMetadata {
    pub width: u32,
    pub height: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
    pub format: String,
}

pub const MAX_BATCH_VIDEO_FRAMES: usize = 20;

async fn acquire_media_permit<'a>(
    semaphore: &'a Arc<Semaphore>,
    config: &ImgproxyConfig,
) -> Result<SemaphorePermit<'a>, GatewayError> {
    let wait = Duration::from_millis(config.media_queue_timeout_ms.max(100));
    match tokio::time::timeout(wait, semaphore.acquire()).await {
        Ok(Ok(permit)) => Ok(permit),
        Ok(Err(_)) => Err(GatewayError::unprocessable("Media worker pool unavailable")),
        Err(_) => Err(GatewayError::service_unavailable(
            "Media processing queue saturated; retry later",
        )
        .with_retry_after(2)),
    }
}

pub fn validate_internal_media_url(raw: &str) -> Result<String, GatewayError> {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(GatewayError::bad_request(
            "Internal source URL must start with http:// or https://",
        ));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(GatewayError::bad_request(
            "Internal source URL contains invalid whitespace or control characters",
        ));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| GatewayError::bad_request("Internal source URL is malformed"))?;
    let Some(host) = parsed.host_str() else {
        return Err(GatewayError::bad_request(
            "Internal source URL is missing host",
        ));
    };
    if supacloud_runtime_core::ssrf::is_alternate_numeric_host(host) {
        return Err(GatewayError::bad_request(
            "Internal source URL uses a disallowed alternate numeric IP encoding",
        ));
    }
    Ok(trimmed.to_string())
}

fn is_trusted_configured_s3_origin(url: &url::Url, config: &ImgproxyConfig) -> bool {
    let s3_ep = config.s3_endpoint.trim();
    if s3_ep.is_empty() {
        return false;
    }
    let Ok(trusted) = url::Url::parse(s3_ep) else {
        return false;
    };
    trusted.scheme() == url.scheme()
        && trusted.host_str() == url.host_str()
        && trusted.port_or_known_default() == url.port_or_known_default()
}

pub fn validate_media_source_url_with_config(
    raw: &str,
    config: &ImgproxyConfig,
) -> Result<(String, bool), GatewayError> {
    let validated = validate_internal_media_url(raw)?;
    let parsed = url::Url::parse(&validated)
        .map_err(|_| GatewayError::bad_request("Internal source URL is malformed"))?;
    let trusted_s3 = is_trusted_configured_s3_origin(&parsed, config);
    if !trusted_s3
        && !crate::imgproxy::source::is_source_allowed(&validated, &config.allowed_sources)
    {
        return Err(GatewayError::forbidden("Source URL is not allowed"));
    }
    let host = parsed
        .host_str()
        .unwrap_or("")
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if !trusted_s3 {
        if matches!(
            host.as_str(),
            "metadata" | "metadata.google.internal" | "instance-data"
        ) || host.ends_with(".internal")
        {
            return Err(GatewayError::forbidden(
                "Source URL points to a blocked internal host",
            ));
        }
        if (host == "localhost" || host.ends_with(".localhost")) && !config.allow_loopback {
            return Err(GatewayError::forbidden(
                "Source URL points to a blocked loopback host",
            ));
        }
        if let Ok(ip) = host.parse::<std::net::IpAddr>() {
            if crate::imgproxy::source::is_source_ip_blocked(ip, config) {
                return Err(GatewayError::forbidden(
                    "Source URL points to a blocked IP address",
                ));
            }
        }
    }
    Ok((validated, trusted_s3))
}

pub async fn fetch_internal_source_bytes_with_config(
    source_url: &str,
    config: &ImgproxyConfig,
) -> Result<(Vec<u8>, Option<String>), GatewayError> {
    let (validated, trusted_s3) = validate_media_source_url_with_config(source_url, config)?;
    let timeout_ms = config.media_process_timeout_ms.max(5_000);
    let max_bytes = config.internal_source_max_bytes;
    let client = if trusted_s3 {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_millis(timeout_ms))
            .build()
            .map_err(|err| GatewayError::internal(format!("Failed to build HTTP client: {err}")))?
    } else {
        crate::imgproxy::source::build_media_http_client(config, timeout_ms)?
    };
    let response =
        client.get(&validated).send().await.map_err(|err| {
            GatewayError::unprocessable(format!("Failed to fetch source URL: {err}"))
        })?;
    if !response.status().is_success() {
        return Err(GatewayError::unprocessable(format!(
            "Internal source URL returned HTTP {}",
            response.status().as_u16()
        )));
    }
    if let Some(len) = response.content_length() {
        if len as usize > max_bytes {
            return Err(GatewayError::payload_too_large(format!(
                "Source object exceeds internal transform limit ({max_bytes} bytes)"
            )));
        }
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string());

    let mut out = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|err| {
            GatewayError::unprocessable(format!("Failed while streaming source URL: {err}"))
        })?;
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(GatewayError::payload_too_large(format!(
                "Source object exceeds internal transform limit ({max_bytes} bytes)"
            )));
        }
        out.extend_from_slice(&chunk);
    }
    Ok((out, content_type))
}

pub async fn fetch_internal_source_bytes(
    source_url: &str,
    max_bytes: usize,
    timeout_ms: u64,
) -> Result<(Vec<u8>, Option<String>), GatewayError> {
    let cfg = ImgproxyConfig {
        internal_source_max_bytes: max_bytes,
        media_process_timeout_ms: timeout_ms,
        ..ImgproxyConfig::default()
    };
    fetch_internal_source_bytes_with_config(source_url, &cfg).await
}

#[derive(Debug, Clone)]
pub struct RenderedVideoFrame {
    pub png: Vec<u8>,
    pub meta: Option<VideoMetadata>,
}

#[derive(Debug, Clone)]
pub struct RenderedVideoBatch {
    pub meta: Option<VideoMetadata>,
    pub frames: Vec<(f64, Vec<u8>)>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PdfMetadata {
    pub pages: u32,
}

pub const MAX_BATCH_PDF_PAGES: usize = 20;

#[derive(Debug, Clone)]
pub struct RenderedPdfPage {
    pub png: Vec<u8>,
    pub total_pages: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct RenderedPdfBatch {
    pub total_pages: u32,
    pub pages: Vec<(u32, Vec<u8>)>,
}

pub fn looks_like_video_bytes(bytes: &[u8]) -> bool {
    if bytes.len() >= 4 && bytes[..4] == [0x1a, 0x45, 0xdf, 0xa3] {
        return true;
    }
    if bytes.len() >= 4 && bytes[..4] == [0x46, 0x4c, 0x56, 0x01] {
        return true;
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"AVI " {
        return true;
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand: &[u8; 4] = bytes[8..12].try_into().expect("slice len is 4");
        return VIDEO_FTYP_BRANDS.contains(&brand);
    }
    false
}

pub fn detect_media_kind(
    bytes: &[u8],
    extension: Option<&str>,
    content_type: Option<&str>,
) -> Option<MediaKind> {
    let norm_ext = extension.map(|e| e.to_ascii_lowercase());
    let norm_ct = content_type
        .and_then(|ct| ct.split(';').next())
        .map(|s| s.trim().to_ascii_lowercase());

    if norm_ext.as_deref() == Some("pdf") || norm_ct.as_deref() == Some("application/pdf") {
        return Some(MediaKind::Pdf);
    }
    if bytes.len() >= 5 && &bytes[..5] == b"%PDF-" {
        return Some(MediaKind::Pdf);
    }
    if norm_ct
        .as_deref()
        .is_some_and(|ct| ct.starts_with("video/"))
        || norm_ext
            .as_deref()
            .is_some_and(|ext| VIDEO_EXTENSIONS.contains(&ext))
    {
        return Some(MediaKind::Video);
    }
    if looks_like_video_bytes(bytes) {
        return Some(MediaKind::Video);
    }
    None
}

pub async fn render_pdf_page(
    input: Vec<u8>,
    page: u32,
    dpi: u32,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<Vec<u8>, GatewayError> {
    render_pdf_page_with_meta(input, page, dpi, config, semaphore)
        .await
        .map(|rendered| rendered.png)
}

pub async fn render_pdf_page_with_meta(
    input: Vec<u8>,
    page: u32,
    dpi: u32,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<RenderedPdfPage, GatewayError> {
    render_pdf_page_with_options(input, page, dpi, true, config, semaphore).await
}

pub async fn render_pdf_page_with_options(
    input: Vec<u8>,
    page: u32,
    dpi: u32,
    include_total_pages: bool,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<RenderedPdfPage, GatewayError> {
    let safe_page = if page > 0 { page } else { 1 };
    let safe_dpi = if (36..=600).contains(&dpi) { dpi } else { 150 };
    let _permit = acquire_media_permit(semaphore, config).await?;

    if config.pdf_renderer_path == "pdftocairo" {
        let lib_path =
            (!config.pdfium_library_path.is_empty()).then(|| config.pdfium_library_path.clone());
        let lib_check = lib_path.clone();
        let pdfium_ok = tokio::task::spawn_blocking(move || {
            supacloud_image_core::pdf::is_pdfium_available(lib_check.as_deref())
        })
        .await
        .unwrap_or(false);

        if pdfium_ok {
            let input_for_pdfium = input;
            let (png, total_pages) = tokio::task::spawn_blocking(move || {
                supacloud_image_core::pdf::render_pdf_page_with_count(
                    &input_for_pdfium,
                    safe_page,
                    safe_dpi,
                    lib_path.as_deref(),
                )
                .map_err(|err| GatewayError::unprocessable(err.to_string()))
            })
            .await
            .map_err(|_| GatewayError::unprocessable("PDF render task panicked"))??;
            return Ok(RenderedPdfPage {
                png,
                total_pages: Some(total_pages),
            });
        }
    }

    let page_s = safe_page.to_string();
    let dpi_s = safe_dpi.to_string();
    let args = vec![
        "-png".to_string(),
        "-singlefile".to_string(),
        "-f".to_string(),
        page_s.clone(),
        "-l".to_string(),
        page_s,
        "-r".to_string(),
        dpi_s,
        "-".to_string(),
        "-".to_string(),
    ];
    let png = run_media_command(
        &config.pdf_renderer_path,
        &args,
        &input,
        config.media_process_timeout_ms,
        "PDF rendering requires pdftocairo",
    )
    .await?;
    let total_pages = if include_total_pages {
        inspect_pdf_unlocked(&input, config)
            .await
            .ok()
            .map(|meta| meta.pages)
    } else {
        None
    };
    Ok(RenderedPdfPage { png, total_pages })
}

pub fn parse_pdf_pages_spec(spec: &str, max_pages: usize) -> Result<Vec<u32>, GatewayError> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err(GatewayError::bad_request(
            "pages query parameter is required",
        ));
    }

    let mut result = Vec::new();
    let mut seen = HashSet::new();

    for raw_part in trimmed.split(',') {
        let part = raw_part.trim();
        if part.is_empty() {
            return Err(GatewayError::bad_request(
                "pages query parameter contains an empty segment",
            ));
        }
        if let Some((start_raw, end_raw)) = part.split_once('-') {
            let start = start_raw.trim().parse::<u32>().map_err(|_| {
                GatewayError::bad_request(format!("Invalid PDF page range: {part}"))
            })?;
            let end = end_raw.trim().parse::<u32>().map_err(|_| {
                GatewayError::bad_request(format!("Invalid PDF page range: {part}"))
            })?;
            if start < 1 || end < start {
                return Err(GatewayError::bad_request(format!(
                    "Invalid PDF page range: {part}"
                )));
            }
            for page in start..=end {
                if seen.insert(page) {
                    if result.len() >= max_pages {
                        return Err(GatewayError::bad_request(format!(
                            "At most {max_pages} PDF pages can be rendered per batch request"
                        )));
                    }
                    result.push(page);
                }
            }
        } else {
            let page = part.parse::<u32>().map_err(|_| {
                GatewayError::bad_request(format!("Invalid PDF page number: {part}"))
            })?;
            if page < 1 {
                return Err(GatewayError::bad_request("PDF page numbers must be >= 1"));
            }
            if seen.insert(page) {
                if result.len() >= max_pages {
                    return Err(GatewayError::bad_request(format!(
                        "At most {max_pages} PDF pages can be rendered per batch request"
                    )));
                }
                result.push(page);
            }
        }
    }

    if result.is_empty() {
        return Err(GatewayError::bad_request("pages query parameter is empty"));
    }
    Ok(result)
}

pub async fn render_pdf_pages(
    input: Vec<u8>,
    pages: &[u32],
    dpi: u32,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<RenderedPdfBatch, GatewayError> {
    if input.is_empty() {
        return Err(GatewayError::bad_request("Empty PDF payload"));
    }
    if pages.is_empty() {
        return Err(GatewayError::bad_request(
            "PDF pages list must not be empty",
        ));
    }
    if pages.len() > MAX_BATCH_PDF_PAGES {
        return Err(GatewayError::bad_request(format!(
            "At most {MAX_BATCH_PDF_PAGES} PDF pages can be rendered per batch request"
        )));
    }
    for &p in pages {
        if p < 1 {
            return Err(GatewayError::bad_request("PDF page numbers must be >= 1"));
        }
    }
    let safe_dpi = if (36..=600).contains(&dpi) { dpi } else { 150 };
    let _permit = acquire_media_permit(semaphore, config).await?;

    if config.pdf_renderer_path == "pdftocairo" {
        let lib_path =
            (!config.pdfium_library_path.is_empty()).then(|| config.pdfium_library_path.clone());
        let lib_check = lib_path.clone();
        let pdfium_ok = tokio::task::spawn_blocking(move || {
            supacloud_image_core::pdf::is_pdfium_available(lib_check.as_deref())
        })
        .await
        .unwrap_or(false);

        if pdfium_ok {
            let pages_vec = pages.to_vec();
            let input_for_pdfium = input;
            let rendered = tokio::task::spawn_blocking(move || {
                supacloud_image_core::pdf::render_pdf_pages_png(
                    &input_for_pdfium,
                    &pages_vec,
                    safe_dpi,
                    lib_path.as_deref(),
                )
                .map_err(|err| GatewayError::unprocessable(err.to_string()))
            })
            .await
            .map_err(|_| GatewayError::unprocessable("PDF batch render task panicked"))??;

            let mut total_bytes = 0usize;
            let mut out = Vec::with_capacity(rendered.pages.len());
            for item in rendered.pages {
                total_bytes = total_bytes.saturating_add(item.png.len());
                if total_bytes > MAX_MEDIA_OUTPUT_BYTES {
                    return Err(GatewayError::payload_too_large(
                        "Batch PDF output exceeds the 64 MiB limit",
                    ));
                }
                out.push((item.page, item.png));
            }
            return Ok(RenderedPdfBatch {
                total_pages: rendered.total_pages,
                pages: out,
            });
        }
    }

    let meta = inspect_pdf_unlocked(&input, config).await?;
    for &p in pages {
        if p > meta.pages {
            return Err(GatewayError::unprocessable(format!(
                "PDF page {p} exceeds page count {}",
                meta.pages
            )));
        }
    }

    let dir = tempfile::Builder::new()
        .prefix("supacloud-pdf-")
        .tempdir()
        .map_err(|_| GatewayError::unprocessable("Failed to create temporary directory"))?;
    let input_path = dir.path().join("input.pdf");
    tokio::fs::write(&input_path, &input)
        .await
        .map_err(|_| GatewayError::unprocessable("Failed to write temporary PDF"))?;

    let mut sorted_unique: Vec<u32> = pages.to_vec();
    sorted_unique.sort_unstable();
    sorted_unique.dedup();
    let min_page = *sorted_unique.first().unwrap_or(&1);
    let max_page = *sorted_unique.last().unwrap_or(&1);

    let mut ranges: Vec<(u32, u32)> = Vec::new();
    if (max_page - min_page + 1) as usize <= MAX_BATCH_PDF_PAGES {
        ranges.push((min_page, max_page));
    } else {
        let mut run_start = sorted_unique[0];
        let mut run_end = sorted_unique[0];
        for &p in &sorted_unique[1..] {
            if p == run_end + 1 {
                run_end = p;
            } else {
                ranges.push((run_start, run_end));
                run_start = p;
                run_end = p;
            }
        }
        ranges.push((run_start, run_end));
    }

    let out_prefix = dir.path().join("page");
    let input_str = input_path.to_string_lossy().to_string();
    let prefix_str = out_prefix.to_string_lossy().to_string();
    let dpi_s = safe_dpi.to_string();

    for (start, end) in ranges {
        let args = vec![
            "-png".to_string(),
            "-f".to_string(),
            start.to_string(),
            "-l".to_string(),
            end.to_string(),
            "-r".to_string(),
            dpi_s.clone(),
            input_str.clone(),
            prefix_str.clone(),
        ];
        run_media_command_to_file(
            &config.pdf_renderer_path,
            &args,
            config.media_process_timeout_ms,
            "PDF rendering requires pdftocairo",
        )
        .await?;
    }

    let mut rendered_by_page: HashMap<u32, Vec<u8>> = HashMap::new();
    let mut entries = tokio::fs::read_dir(dir.path())
        .await
        .map_err(|_| GatewayError::unprocessable("Failed to read rendered PDF directory"))?;
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|_| GatewayError::unprocessable("Failed to iterate rendered PDF pages"))?
    {
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy();
        if let Some(middle) = name
            .strip_prefix("page-")
            .and_then(|s| s.strip_suffix(".png"))
        {
            if let Ok(page_num) = middle.parse::<u32>() {
                if sorted_unique.binary_search(&page_num).is_ok() {
                    let bytes = tokio::fs::read(entry.path()).await.map_err(|_| {
                        GatewayError::unprocessable("Failed to read rendered PDF page")
                    })?;
                    rendered_by_page.insert(page_num, bytes);
                }
            }
        }
    }

    let mut total_bytes = 0usize;
    let mut ordered = Vec::with_capacity(pages.len());
    for &p in pages {
        let bytes = rendered_by_page.remove(&p).ok_or_else(|| {
            GatewayError::unprocessable(format!("Rendered PDF page {p} was not produced"))
        })?;
        total_bytes = total_bytes.saturating_add(bytes.len());
        if total_bytes > MAX_MEDIA_OUTPUT_BYTES {
            return Err(GatewayError::payload_too_large(
                "Batch PDF output exceeds the 64 MiB limit",
            ));
        }
        ordered.push((p, bytes));
    }

    Ok(RenderedPdfBatch {
        total_pages: meta.pages,
        pages: ordered,
    })
}

async fn inspect_pdf_unlocked(
    input: &[u8],
    config: &ImgproxyConfig,
) -> Result<PdfMetadata, GatewayError> {
    if config.pdf_info_path == "pdfinfo" {
        let lib_path =
            (!config.pdfium_library_path.is_empty()).then(|| config.pdfium_library_path.clone());
        let lib_check = lib_path.clone();
        let pdfium_ok = tokio::task::spawn_blocking(move || {
            supacloud_image_core::pdf::is_pdfium_available(lib_check.as_deref())
        })
        .await
        .unwrap_or(false);

        if pdfium_ok {
            let input_for_pdfium = input.to_vec();
            return tokio::task::spawn_blocking(move || {
                supacloud_image_core::pdf::inspect_pdf(&input_for_pdfium, lib_path.as_deref())
                    .map(|meta| PdfMetadata { pages: meta.pages })
                    .map_err(|err| GatewayError::unprocessable(err.to_string()))
            })
            .await
            .map_err(|_| GatewayError::unprocessable("PDF inspect task panicked"))?;
        }
    }

    let args = vec!["-".to_string()];
    let output = run_media_command(
        &config.pdf_info_path,
        &args,
        input,
        config.media_process_timeout_ms,
        "PDF metadata requires pdfinfo",
    )
    .await?;

    let text = String::from_utf8_lossy(&output);
    let pages = text
        .lines()
        .find_map(|line| {
            let trimmed = line.trim();
            let rest = trimmed
                .strip_prefix("Pages:")
                .or_else(|| trimmed.strip_prefix("pages:"))?;
            rest.trim().parse::<u32>().ok()
        })
        .filter(|&p| p >= 1)
        .ok_or_else(|| {
            GatewayError::unprocessable("PDF metadata did not include a valid page count")
        })?;

    Ok(PdfMetadata { pages })
}

pub async fn inspect_pdf(
    input: Vec<u8>,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<PdfMetadata, GatewayError> {
    let _permit = acquire_media_permit(semaphore, config).await?;
    inspect_pdf_unlocked(&input, config).await
}

pub fn parse_video_seconds_spec(spec: &str, max_frames: usize) -> Result<Vec<f64>, GatewayError> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return Err(GatewayError::bad_request(
            "seconds query parameter is required",
        ));
    }

    let mut seconds = Vec::new();
    for raw_part in trimmed.split(',') {
        let part = raw_part.trim();
        if part.is_empty() {
            return Err(GatewayError::bad_request(
                "seconds query parameter contains an empty segment",
            ));
        }
        let value = part
            .parse::<f64>()
            .map_err(|_| GatewayError::bad_request(format!("Invalid video timestamp: {part}")))?;
        if !value.is_finite() || value < 0.0 {
            return Err(GatewayError::bad_request(format!(
                "Video timestamp must be a non-negative finite number: {part}"
            )));
        }
        if seconds.len() >= max_frames {
            return Err(GatewayError::bad_request(format!(
                "At most {max_frames} video frames can be extracted per batch request"
            )));
        }
        seconds.push(value);
    }

    if seconds.is_empty() {
        return Err(GatewayError::bad_request(
            "seconds query parameter is empty",
        ));
    }
    Ok(seconds)
}

fn build_ffmpeg_frame_args(
    input_arg: &str,
    second: f64,
    keyframes: bool,
    is_http_url: bool,
) -> Vec<String> {
    let safe_second = if second.is_finite() && second >= 0.0 {
        second
    } else {
        0.0
    };
    let mut args = vec![
        "-hide_banner".to_string(),
        "-loglevel".to_string(),
        "error".to_string(),
    ];
    if is_http_url {
        args.push("-protocol_whitelist".to_string());
        args.push("http,https,tcp,tls,crypto".to_string());
    }
    if safe_second > 0.0 {
        args.push("-ss".to_string());
        args.push(safe_second.to_string());
    }
    if keyframes {
        args.push("-skip_frame".to_string());
        args.push("nokey".to_string());
    }
    args.extend([
        "-i".to_string(),
        input_arg.to_string(),
        "-map".to_string(),
        "0:v:0".to_string(),
        "-an".to_string(),
        "-sn".to_string(),
        "-dn".to_string(),
        "-frames:v".to_string(),
        "1".to_string(),
        "-pix_fmt".to_string(),
        "rgb24".to_string(),
        "-f".to_string(),
        "image2pipe".to_string(),
        "-vcodec".to_string(),
        "png".to_string(),
        "pipe:1".to_string(),
    ]);
    args
}

async fn extract_staged_video_frame(
    input_path: &Path,
    second: f64,
    keyframes: bool,
    config: &ImgproxyConfig,
) -> Result<Vec<u8>, GatewayError> {
    let input_arg = input_path.to_string_lossy().into_owned();
    let args = build_ffmpeg_frame_args(&input_arg, second, keyframes, false);
    run_media_file_command(
        &config.ffmpeg_path,
        &args,
        config.media_process_timeout_ms,
        "Video thumbnails require ffmpeg",
        "Video did not yield a decodable frame at the requested offset",
    )
    .await
}

pub async fn render_video_frame_from_url(
    source_url: &str,
    second: f64,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<RenderedVideoFrame, GatewayError> {
    let (bytes, _) = fetch_internal_source_bytes_with_config(source_url, config).await?;
    render_video_frame_with_meta(&bytes, second, config, semaphore).await
}

pub async fn render_video_frames_from_url(
    source_url: &str,
    seconds: &[f64],
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<RenderedVideoBatch, GatewayError> {
    if seconds.is_empty() {
        return Err(GatewayError::bad_request("seconds list must not be empty"));
    }
    if seconds.len() > MAX_BATCH_VIDEO_FRAMES {
        return Err(GatewayError::bad_request(format!(
            "At most {MAX_BATCH_VIDEO_FRAMES} video frames can be extracted per batch request"
        )));
    }
    for &sec in seconds {
        if !sec.is_finite() || sec < 0.0 {
            return Err(GatewayError::bad_request(
                "seconds values must be non-negative finite numbers",
            ));
        }
    }
    let (bytes, _) = fetch_internal_source_bytes_with_config(source_url, config).await?;
    render_video_frames(&bytes, seconds, config, semaphore).await
}

pub async fn render_video_frame(
    input: &[u8],
    second: f64,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<Vec<u8>, GatewayError> {
    render_video_frame_with_keyframes(input, second, false, config, semaphore).await
}

pub async fn render_video_frame_with_meta(
    input: &[u8],
    second: f64,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<RenderedVideoFrame, GatewayError> {
    if input.is_empty() {
        return Err(GatewayError::unprocessable("Video input is empty"));
    }
    let _permit = acquire_media_permit(semaphore, config).await?;

    let dir = tempfile::Builder::new()
        .prefix("supacloud-video-")
        .tempdir()
        .map_err(|_| GatewayError::unprocessable("Failed to create temporary directory"))?;
    let input_path = dir.path().join("input.bin");
    tokio::fs::write(&input_path, input)
        .await
        .map_err(|_| GatewayError::unprocessable("Failed to stage video input"))?;

    let png = extract_staged_video_frame(&input_path, second, false, config).await?;
    let meta = inspect_video_staged(&input_path, config).await.ok();
    Ok(RenderedVideoFrame { png, meta })
}

pub async fn render_video_frames(
    input: &[u8],
    seconds: &[f64],
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<RenderedVideoBatch, GatewayError> {
    if input.is_empty() {
        return Err(GatewayError::bad_request("Empty video payload"));
    }
    if seconds.is_empty() {
        return Err(GatewayError::bad_request("seconds list must not be empty"));
    }
    if seconds.len() > MAX_BATCH_VIDEO_FRAMES {
        return Err(GatewayError::bad_request(format!(
            "At most {MAX_BATCH_VIDEO_FRAMES} video frames can be extracted per batch request"
        )));
    }
    for &sec in seconds {
        if !sec.is_finite() || sec < 0.0 {
            return Err(GatewayError::bad_request(
                "seconds values must be non-negative finite numbers",
            ));
        }
    }

    let _permit = acquire_media_permit(semaphore, config).await?;

    let dir = tempfile::Builder::new()
        .prefix("supacloud-video-batch-")
        .tempdir()
        .map_err(|_| GatewayError::unprocessable("Failed to create temporary directory"))?;
    let input_path = dir.path().join("input.bin");
    tokio::fs::write(&input_path, input)
        .await
        .map_err(|_| GatewayError::unprocessable("Failed to stage video input"))?;

    let meta = inspect_video_staged(&input_path, config).await.ok();
    let mut frames = Vec::with_capacity(seconds.len());
    let mut total_bytes = 0usize;

    for &sec in seconds {
        let png = extract_staged_video_frame(&input_path, sec, false, config).await?;
        total_bytes = total_bytes.saturating_add(png.len());
        if total_bytes > MAX_MEDIA_OUTPUT_BYTES {
            return Err(GatewayError::payload_too_large(
                "Batch video output exceeds the 64 MiB limit",
            ));
        }
        frames.push((sec, png));
    }

    Ok(RenderedVideoBatch { meta, frames })
}

pub async fn render_video_frame_with_keyframes(
    input: &[u8],
    second: f64,
    keyframes: bool,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<Vec<u8>, GatewayError> {
    if input.is_empty() {
        return Err(GatewayError::unprocessable("Video input is empty"));
    }
    let _permit = acquire_media_permit(semaphore, config).await?;

    let dir = tempfile::Builder::new()
        .prefix("supacloud-video-")
        .tempdir()
        .map_err(|_| GatewayError::unprocessable("Failed to create temporary directory"))?;
    let input_path = dir.path().join("input.bin");
    tokio::fs::write(&input_path, input)
        .await
        .map_err(|_| GatewayError::unprocessable("Failed to stage video input"))?;

    extract_staged_video_frame(&input_path, second, keyframes, config).await
}

async fn probe_staged_video_duration(input_path: &Path, config: &ImgproxyConfig) -> Option<f64> {
    let args = vec![
        "-v".to_string(),
        "error".to_string(),
        "-show_entries".to_string(),
        "format=duration".to_string(),
        "-of".to_string(),
        "default=noprint_wrappers=1:nokey=1".to_string(),
        input_path.to_string_lossy().into_owned(),
    ];
    let out = run_media_file_command(
        &config.ffprobe_path,
        &args,
        config.media_process_timeout_ms,
        "ffprobe unavailable",
        "ffprobe empty",
    )
    .await
    .ok()?;
    let text = String::from_utf8_lossy(&out);
    text.trim()
        .parse::<f64>()
        .ok()
        .filter(|d| d.is_finite() && *d > 0.0)
}

async fn extract_video_frames(
    input: &[u8],
    start_second: f64,
    step_second: f64,
    count: u32,
    keyframes: bool,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<Vec<Vec<u8>>, GatewayError> {
    if input.is_empty() {
        return Err(GatewayError::unprocessable("Video input is empty"));
    }
    let safe_start = if start_second.is_finite() && start_second >= 0.0 {
        start_second
    } else {
        0.0
    };
    let target_count = count.clamp(1, 128);
    let _permit = acquire_media_permit(semaphore, config).await?;

    let dir = tempfile::Builder::new()
        .prefix("supacloud-video-frames-")
        .tempdir()
        .map_err(|_| GatewayError::unprocessable("Failed to create temporary directory"))?;
    let input_path = dir.path().join("input.bin");
    tokio::fs::write(&input_path, input)
        .await
        .map_err(|_| GatewayError::unprocessable("Failed to stage video input"))?;

    let effective_step = if step_second > 0.0 {
        step_second
    } else {
        let duration = probe_staged_video_duration(&input_path, config)
            .await
            .unwrap_or(target_count as f64);
        ((duration - safe_start).max(0.2)) / (target_count as f64)
    };

    let pattern = dir.path().join("frame_%04d.png");
    let mut args = vec![
        "-hide_banner".to_string(),
        "-loglevel".to_string(),
        "error".to_string(),
    ];
    if safe_start > 0.0 {
        args.push("-ss".to_string());
        args.push(safe_start.to_string());
    }
    if keyframes {
        args.push("-skip_frame".to_string());
        args.push("nokey".to_string());
    }
    args.extend([
        "-i".to_string(),
        input_path.to_string_lossy().into_owned(),
        "-map".to_string(),
        "0:v:0".to_string(),
        "-an".to_string(),
        "-sn".to_string(),
        "-dn".to_string(),
    ]);
    if keyframes {
        args.push("-fps_mode".to_string());
        args.push("vfr".to_string());
    } else {
        let fps = (1.0 / effective_step.max(0.05)).clamp(0.01, 60.0);
        args.push("-vf".to_string());
        args.push(format!("fps={fps:.6}"));
    }
    args.extend([
        "-frames:v".to_string(),
        target_count.to_string(),
        pattern.to_string_lossy().into_owned(),
    ]);

    let mut cmd = Command::new(&config.ffmpeg_path);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = cmd
        .spawn()
        .map_err(|_| GatewayError::unprocessable("Video thumbnails require ffmpeg"))?;
    let timeout = Duration::from_millis(config.media_process_timeout_ms.max(1_000));
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| GatewayError::unprocessable("Video frame extraction timed out"))?
        .map_err(|_| GatewayError::unprocessable("Video thumbnails require ffmpeg"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail: String = stderr.split_whitespace().collect::<Vec<_>>().join(" ");
        return Err(GatewayError::unprocessable(if detail.is_empty() {
            "Failed to extract video frames with ffmpeg".to_string()
        } else {
            detail
        }));
    }

    let mut names = Vec::new();
    let mut rd = tokio::fs::read_dir(dir.path())
        .await
        .map_err(|_| GatewayError::internal("Failed to read extracted video frames"))?;
    while let Some(entry) = rd
        .next_entry()
        .await
        .map_err(|_| GatewayError::internal("Failed to iterate video frame directory"))?
    {
        let fname = entry.file_name().to_string_lossy().into_owned();
        if fname.starts_with("frame_") && fname.ends_with(".png") {
            names.push((fname, entry.path()));
        }
    }
    names.sort_by(|a, b| a.0.cmp(&b.0));

    let mut total_bytes = 0usize;
    let mut frames = Vec::with_capacity(names.len());
    for (_, path) in names {
        let bytes = tokio::fs::read(&path)
            .await
            .map_err(|_| GatewayError::internal("Failed to read video frame PNG"))?;
        total_bytes = total_bytes.saturating_add(bytes.len());
        if total_bytes > MAX_MEDIA_OUTPUT_BYTES {
            return Err(GatewayError::unprocessable(
                "Extracted video frames exceed payload limit",
            ));
        }
        frames.push(bytes);
    }
    if frames.is_empty() {
        return Err(GatewayError::unprocessable(
            "Video did not yield any decodable frames",
        ));
    }
    Ok(frames)
}

#[derive(Clone, Copy)]
struct CellFitSpec {
    target_w: u32,
    target_h: u32,
    extend: bool,
    fill: bool,
    focus_x: f64,
    focus_y: f64,
    bg_rgba: [u8; 4],
}

fn fit_or_fill_cell(frame: RgbaBuffer, spec: CellFitSpec) -> Result<RgbaBuffer, GatewayError> {
    if spec.target_w == 0 && spec.target_h == 0 {
        return Ok(frame);
    }
    let cell_w = if spec.target_w > 0 {
        spec.target_w
    } else {
        ((frame.width as f64 * spec.target_h as f64 / frame.height.max(1) as f64).round() as u32)
            .max(1)
    };
    let cell_h = if spec.target_h > 0 {
        spec.target_h
    } else {
        ((frame.height as f64 * spec.target_w as f64 / frame.width.max(1) as f64).round() as u32)
            .max(1)
    };

    if spec.fill {
        let scale = (cell_w as f64 / frame.width.max(1) as f64)
            .max(cell_h as f64 / frame.height.max(1) as f64);
        let scaled_w = ((frame.width as f64 * scale).round() as u32).max(cell_w);
        let scaled_h = ((frame.height as f64 * scale).round() as u32).max(cell_h);
        let resized = resize_rgba(&frame, scaled_w, scaled_h, ResizeFilter::Lanczos3)?;
        let max_x = scaled_w.saturating_sub(cell_w);
        let max_y = scaled_h.saturating_sub(cell_h);
        let x = ((max_x as f64) * spec.focus_x.clamp(0.0, 1.0)).round() as u32;
        let y = ((max_y as f64) * spec.focus_y.clamp(0.0, 1.0)).round() as u32;
        return Ok(crop_rgba(
            &resized,
            CropRect {
                x: x.min(max_x),
                y: y.min(max_y),
                width: cell_w,
                height: cell_h,
            },
        ));
    }

    let scale =
        (cell_w as f64 / frame.width.max(1) as f64).min(cell_h as f64 / frame.height.max(1) as f64);
    let draw_w = ((frame.width as f64 * scale).round() as u32).clamp(1, cell_w);
    let draw_h = ((frame.height as f64 * scale).round() as u32).clamp(1, cell_h);
    let resized = resize_rgba(&frame, draw_w, draw_h, ResizeFilter::Lanczos3)?;
    if !spec.extend || (draw_w == cell_w && draw_h == cell_h) {
        return Ok(resized);
    }

    let mut canvas = vec![0u8; (cell_w as usize) * (cell_h as usize) * 4];
    for px in canvas.chunks_exact_mut(4) {
        px.copy_from_slice(&spec.bg_rgba);
    }
    let ox = (cell_w - draw_w) / 2;
    let oy = (cell_h - draw_h) / 2;
    for row in 0..draw_h as usize {
        let src_start = row * (draw_w as usize) * 4;
        let dst_start = ((oy as usize + row) * (cell_w as usize) + (ox as usize)) * 4;
        canvas[dst_start..dst_start + (draw_w as usize) * 4]
            .copy_from_slice(&resized.data[src_start..src_start + (draw_w as usize) * 4]);
    }
    Ok(RgbaBuffer {
        data: canvas,
        width: cell_w,
        height: cell_h,
    })
}

pub async fn render_video_tile(
    input: &[u8],
    second: f64,
    vtt: VideoThumbnailTileOptions,
    keyframes: bool,
    background: Option<&str>,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<Vec<u8>, GatewayError> {
    let total = vtt.columns.saturating_mul(vtt.rows).clamp(1, 100);
    let raw_frames =
        extract_video_frames(input, second, vtt.step, total, keyframes, config, semaphore).await?;
    let bg_color = parse_rgba_color(background, "#000000");
    let bg_px = [bg_color.r, bg_color.g, bg_color.b, bg_color.a];

    tokio::task::spawn_blocking(move || {
        let mut decoded_frames = Vec::with_capacity(raw_frames.len());
        for png in &raw_frames {
            let dec = decode_image(png, None, 0)?;
            decoded_frames.push(RgbaBuffer {
                data: dec.rgba,
                width: dec.width,
                height: dec.height,
            });
        }
        let first = decoded_frames
            .first()
            .ok_or_else(|| GatewayError::unprocessable("No frames decoded for video tile"))?;
        let base_w = if vtt.tile_width > 0 {
            vtt.tile_width
        } else if vtt.tile_height > 0 {
            ((first.width as f64 * vtt.tile_height as f64 / first.height.max(1) as f64).round()
                as u32)
                .max(1)
        } else {
            first.width
        };
        let base_h = if vtt.tile_height > 0 {
            vtt.tile_height
        } else if vtt.tile_width > 0 {
            ((first.height as f64 * vtt.tile_width as f64 / first.width.max(1) as f64).round()
                as u32)
                .max(1)
        } else {
            first.height
        };

        let cols = vtt.columns.max(1);
        let used_rows = if vtt.trim {
            (decoded_frames.len() as u32).div_ceil(cols).max(1)
        } else {
            vtt.rows.max(1)
        };
        let canvas_w = cols
            .checked_mul(base_w)
            .filter(|&w| w <= 16_384)
            .ok_or_else(|| GatewayError::unprocessable("Video tile width exceeds limit"))?;
        let canvas_h = used_rows
            .checked_mul(base_h)
            .filter(|&h| h <= 16_384)
            .ok_or_else(|| GatewayError::unprocessable("Video tile height exceeds limit"))?;

        let mut canvas = vec![0u8; (canvas_w as usize) * (canvas_h as usize) * 4];
        for px in canvas.chunks_exact_mut(4) {
            px.copy_from_slice(&bg_px);
        }

        for (idx, frame) in decoded_frames.into_iter().enumerate() {
            let col = (idx as u32) % cols;
            let row = (idx as u32) / cols;
            if row >= used_rows {
                break;
            }
            let cell = fit_or_fill_cell(
                frame,
                CellFitSpec {
                    target_w: base_w,
                    target_h: base_h,
                    extend: true,
                    fill: false,
                    focus_x: 0.5,
                    focus_y: 0.5,
                    bg_rgba: bg_px,
                },
            )?;
            let x_off = (col * base_w) as usize;
            let y_off = (row * base_h) as usize;
            for r in 0..cell.height.min(base_h) as usize {
                let src_start = r * (cell.width as usize) * 4;
                let dst_start = ((y_off + r) * (canvas_w as usize) + x_off) * 4;
                let copy_len = (cell.width.min(base_w) as usize) * 4;
                canvas[dst_start..dst_start + copy_len]
                    .copy_from_slice(&cell.data[src_start..src_start + copy_len]);
            }
        }

        let mut out = Vec::new();
        PngEncoder::new(Cursor::new(&mut out))
            .write_image(&canvas, canvas_w, canvas_h, ExtendedColorType::Rgba8)
            .map_err(|err| GatewayError::internal(err.to_string()))?;
        Ok(out)
    })
    .await
    .map_err(|_| GatewayError::internal("Video tile task panicked"))?
}

pub async fn render_video_animation(
    input: &[u8],
    second: f64,
    vta: VideoThumbnailAnimationOptions,
    keyframes: bool,
    max_frames: u32,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<Vec<u8>, GatewayError> {
    let limit = if max_frames > 0 {
        vta.frames.min(max_frames).max(1)
    } else {
        vta.frames.max(1)
    };
    let raw_frames =
        extract_video_frames(input, second, vta.step, limit, keyframes, config, semaphore).await?;

    tokio::task::spawn_blocking(move || {
        let mut anim_frames = Vec::with_capacity(raw_frames.len());
        let mut out_dims: Option<(u32, u32)> = None;
        for png in raw_frames {
            let dec = decode_image(&png, None, 0)?;
            let buf = RgbaBuffer {
                data: dec.rgba,
                width: dec.width,
                height: dec.height,
            };
            let sized = if vta.frame_width > 0 || vta.frame_height > 0 {
                let (tw, th) = out_dims.unwrap_or((vta.frame_width, vta.frame_height));
                fit_or_fill_cell(
                    buf,
                    CellFitSpec {
                        target_w: tw,
                        target_h: th,
                        extend: vta.extend_frame,
                        fill: vta.fill,
                        focus_x: vta.focus_x,
                        focus_y: vta.focus_y,
                        bg_rgba: [0, 0, 0, 0],
                    },
                )?
            } else {
                buf
            };
            if out_dims.is_none() {
                out_dims = Some((sized.width, sized.height));
            }
            anim_frames.push(AnimationFrame {
                rgba: sized,
                delay_ms: vta.delay_ms.max(10),
            });
        }
        let mut cfg = webp::WebPConfig::new()
            .map_err(|_| GatewayError::internal("Failed to init WebPConfig for video animation"))?;
        cfg.lossless = 1;
        cfg.alpha_compression = 0;
        cfg.quality = 75.0;
        encode_animated_webp(&anim_frames, &cfg, 0)
    })
    .await
    .map_err(|_| GatewayError::internal("Video animation task panicked"))?
}

fn parse_ffprobe_metadata(output: &[u8]) -> Result<VideoMetadata, GatewayError> {
    let parsed: serde_json::Value = serde_json::from_slice(output)
        .map_err(|_| GatewayError::unprocessable("Video metadata returned invalid JSON"))?;

    let stream = parsed
        .get("streams")
        .and_then(|s| s.as_array())
        .and_then(|arr| arr.first());

    let parse_dim = |val: Option<&serde_json::Value>| -> Option<u32> {
        let v = val?;
        if let Some(n) = v.as_u64() {
            u32::try_from(n).ok()
        } else {
            v.as_str()?.parse::<u32>().ok()
        }
    };

    let width = parse_dim(stream.and_then(|s| s.get("width"))).filter(|&w| w >= 1);
    let height = parse_dim(stream.and_then(|s| s.get("height"))).filter(|&h| h >= 1);
    let (Some(width), Some(height)) = (width, height) else {
        return Err(GatewayError::unprocessable(
            "Video did not contain a valid video stream",
        ));
    };

    let parse_f64 = |val: Option<&serde_json::Value>| -> Option<f64> {
        let v = val?;
        let n = v
            .as_f64()
            .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))?;
        (n.is_finite() && n > 0.0).then_some(n)
    };

    let duration = parse_f64(stream.and_then(|s| s.get("duration")))
        .or_else(|| parse_f64(parsed.get("format").and_then(|f| f.get("duration"))));

    let codec = stream
        .and_then(|s| s.get("codec_name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let format_names: Vec<String> = parsed
        .get("format")
        .and_then(|f| f.get("format_name"))
        .and_then(|v| v.as_str())
        .map(|s| {
            s.split(',')
                .map(|item| item.trim().to_ascii_lowercase())
                .filter(|item| !item.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let format = if format_names.iter().any(|item| item == "mp4") {
        "mp4".to_string()
    } else {
        format_names
            .into_iter()
            .next()
            .unwrap_or_else(|| "video".to_string())
    };

    Ok(VideoMetadata {
        width,
        height,
        duration,
        codec,
        format,
    })
}

async fn inspect_video_staged(
    input_path: &Path,
    config: &ImgproxyConfig,
) -> Result<VideoMetadata, GatewayError> {
    let args = vec![
        "-v".to_string(),
        "error".to_string(),
        "-select_streams".to_string(),
        "v:0".to_string(),
        "-show_entries".to_string(),
        "stream=width,height,codec_name,duration:format=duration,format_name".to_string(),
        "-of".to_string(),
        "json".to_string(),
        input_path.to_string_lossy().into_owned(),
    ];

    let output = run_media_file_command(
        &config.ffprobe_path,
        &args,
        config.media_process_timeout_ms,
        "Video metadata requires ffprobe",
        "Video metadata could not be inspected",
    )
    .await?;

    parse_ffprobe_metadata(&output)
}

pub async fn inspect_video_url(
    source_url: &str,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<VideoMetadata, GatewayError> {
    let (bytes, _) = fetch_internal_source_bytes_with_config(source_url, config).await?;
    inspect_video(&bytes, config, semaphore).await
}

pub async fn inspect_video(
    input: &[u8],
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<VideoMetadata, GatewayError> {
    if input.is_empty() {
        return Err(GatewayError::unprocessable("Video input is empty"));
    }
    let _permit = acquire_media_permit(semaphore, config).await?;

    let dir = tempfile::Builder::new()
        .prefix("supacloud-video-")
        .tempdir()
        .map_err(|_| GatewayError::unprocessable("Failed to create temporary directory"))?;
    let input_path = dir.path().join("input.bin");
    tokio::fs::write(&input_path, input)
        .await
        .map_err(|_| GatewayError::unprocessable("Failed to stage video input"))?;

    inspect_video_staged(&input_path, config).await
}

async fn run_media_file_command(
    executable: &str,
    args: &[String],
    timeout_ms: u64,
    unavailable_msg: &str,
    empty_msg: &str,
) -> Result<Vec<u8>, GatewayError> {
    let mut cmd = Command::new(executable);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = cmd
        .spawn()
        .map_err(|_| GatewayError::unprocessable(unavailable_msg))?;

    let timeout = Duration::from_millis(timeout_ms.max(1_000));
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| GatewayError::unprocessable(unavailable_msg))?
        .map_err(|_| GatewayError::unprocessable(unavailable_msg))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail: String = stderr
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(240)
            .collect();
        return Err(GatewayError::unprocessable(if detail.is_empty() {
            unavailable_msg.to_string()
        } else {
            detail
        }));
    }

    if output.stdout.is_empty() {
        return Err(GatewayError::unprocessable(empty_msg));
    }
    if output.stdout.len() > MAX_MEDIA_OUTPUT_BYTES {
        return Err(GatewayError::unprocessable(
            "Rendered media output exceeds the image payload limit",
        ));
    }
    Ok(output.stdout)
}

pub fn classify_pdf_stderr(stderr: &str, fallback: &str) -> String {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("incorrect password")
        || lower.contains("password")
        || lower.contains("encrypted")
    {
        return "PDF_PASSWORD_REQUIRED: PDF document is password-protected".to_string();
    }
    let detail: String = stderr
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(240)
        .collect();
    if detail.is_empty() {
        fallback.to_string()
    } else {
        detail
    }
}

fn command_in_path(program: &str) -> bool {
    let trimmed = program.trim();
    if trimmed.is_empty() {
        return false;
    }
    let path = Path::new(trimmed);
    if path.components().count() > 1 {
        return path.is_file();
    }
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&path_var).any(|dir| {
        let candidate = dir.join(trimmed);
        candidate.is_file()
    })
}

fn detect_cjk_fonts() -> bool {
    static CJK_FONTS_DETECTED: OnceLock<bool> = OnceLock::new();
    *CJK_FONTS_DETECTED.get_or_init(|| {
        const KNOWN_PATHS: &[&str] = &[
            "/opt/supacloud/media-tools/fonts",
            "/usr/local/share/fonts/supacloud",
            "/usr/share/fonts/opentype/noto",
            "/usr/share/fonts/truetype/noto",
            "/usr/share/fonts/noto-cjk",
            "/usr/share/fonts/google-noto-cjk",
            "/System/Library/Fonts/PingFang.ttc",
            "/System/Library/Fonts/STHeiti Light.ttc",
        ];
        if let Ok(bundle_dir) = std::env::var("SUPACLOUD_MEDIA_TOOLS_DIR") {
            let trimmed = bundle_dir.trim().trim_end_matches('/');
            if !trimmed.is_empty() && Path::new(&format!("{trimmed}/fonts")).exists() {
                return true;
            }
        }
        if KNOWN_PATHS.iter().any(|p| Path::new(p).exists()) {
            return true;
        }
        let mut db = cosmic_text::fontdb::Database::new();
        db.load_system_fonts();
        let found = db.faces().any(|face| {
            face.families.iter().any(|(family, _)| {
                let lower = family.to_ascii_lowercase();
                lower.contains("cjk")
                    || lower.contains("noto sans sc")
                    || lower.contains("noto serif sc")
                    || lower.contains("noto sans tc")
                    || lower.contains("pingfang")
                    || lower.contains("heiti")
                    || lower.contains("wenquanyi")
                    || lower.contains("source han")
                    || lower.contains("yahei")
                    || lower.contains("simhei")
                    || lower.contains("droid sans fallback")
            })
        });
        found
    })
}

pub fn probe_media_environment(config: &ImgproxyConfig) -> serde_json::Value {
    let lib_path =
        (!config.pdfium_library_path.is_empty()).then_some(config.pdfium_library_path.as_str());
    let pdfium_compiled = supacloud_image_core::pdf::is_pdfium_compiled();
    let pdf_engine = if pdfium_compiled && lib_path.is_some() {
        "pdfium"
    } else {
        "hayro"
    };
    serde_json::json!({
        "hayro_available": true,
        "pdfium_compiled": pdfium_compiled,
        "pdf_engine": pdf_engine,
        "pdfium_available": supacloud_image_core::pdf::is_pdfium_available(lib_path),
        "pdftocairo_available": command_in_path(&config.pdf_renderer_path),
        "pdfinfo_available": command_in_path(&config.pdf_info_path),
        "ffmpeg_available": command_in_path(&config.ffmpeg_path),
        "ffprobe_available": command_in_path(&config.ffprobe_path),
        "heic_supported": true,
        "gif_output_supported": true,
        "cjk_fonts_detected": detect_cjk_fonts(),
    })
}

async fn run_media_command(
    executable: &str,
    args: &[String],
    input: &[u8],
    timeout_ms: u64,
    unavailable_msg: &str,
) -> Result<Vec<u8>, GatewayError> {
    let mut cmd = Command::new(executable);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|_| GatewayError::unprocessable(unavailable_msg))?;

    let stdin_opt = child.stdin.take();
    let feed_and_wait = async move {
        let feed = async move {
            if let Some(mut stdin) = stdin_opt {
                let _ = stdin.write_all(input).await;
                let _ = stdin.shutdown().await;
            }
        };
        let (_, wait_res) = tokio::join!(feed, child.wait_with_output());
        wait_res
    };
    let timeout = Duration::from_millis(timeout_ms.max(1_000));
    let output = tokio::time::timeout(timeout, feed_and_wait)
        .await
        .map_err(|_| GatewayError::unprocessable(unavailable_msg))?
        .map_err(|_| GatewayError::unprocessable(unavailable_msg))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let msg = if unavailable_msg.contains("PDF") {
            classify_pdf_stderr(&stderr, unavailable_msg)
        } else {
            let detail: String = stderr
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(240)
                .collect();
            if detail.is_empty() {
                unavailable_msg.to_string()
            } else {
                detail
            }
        };
        return Err(GatewayError::unprocessable(msg));
    }

    if output.stdout.is_empty() {
        return Err(GatewayError::unprocessable(unavailable_msg));
    }
    if output.stdout.len() > MAX_MEDIA_OUTPUT_BYTES {
        return Err(GatewayError::unprocessable(
            "Rendered media output exceeds the image payload limit",
        ));
    }
    Ok(output.stdout)
}

async fn run_media_command_to_file(
    executable: &str,
    args: &[String],
    timeout_ms: u64,
    unavailable_msg: &str,
) -> Result<(), GatewayError> {
    let mut cmd = Command::new(executable);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = cmd
        .spawn()
        .map_err(|_| GatewayError::unprocessable(unavailable_msg))?;

    let timeout = Duration::from_millis(timeout_ms.max(1_000));
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| GatewayError::unprocessable(unavailable_msg))?
        .map_err(|_| GatewayError::unprocessable(unavailable_msg))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let msg = if unavailable_msg.contains("PDF") {
            classify_pdf_stderr(&stderr, unavailable_msg)
        } else {
            let detail: String = stderr
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(240)
                .collect();
            if detail.is_empty() {
                unavailable_msg.to_string()
            } else {
                detail
            }
        };
        return Err(GatewayError::unprocessable(msg));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_pdf_and_video_without_misclassifying_raster_images() {
        assert_eq!(
            detect_media_kind(&[0x25, 0x50, 0x44, 0x46, 0x2d], None, None),
            Some(MediaKind::Pdf)
        );
        assert_eq!(
            detect_media_kind(&[], Some("pdf"), Some("application/pdf")),
            Some(MediaKind::Pdf)
        );
        assert_eq!(
            detect_media_kind(&[], Some("mp4"), Some("application/octet-stream")),
            Some(MediaKind::Video)
        );
        assert_eq!(
            detect_media_kind(&[], None, Some("video/webm")),
            Some(MediaKind::Video)
        );
        // MP4 ftypisom
        assert_eq!(
            detect_media_kind(
                &[0x00, 0x00, 0x00, 0x18, b'f', b't', b'y', b'p', b'i', b's', b'o', b'm'],
                None,
                None
            ),
            Some(MediaKind::Video)
        );
        // WebM EBML
        assert_eq!(
            detect_media_kind(&[0x1a, 0x45, 0xdf, 0xa3, 0x9f], None, None),
            Some(MediaKind::Video)
        );
        // AVI RIFF
        assert_eq!(
            detect_media_kind(
                &[b'R', b'I', b'F', b'F', 0, 0, 0, 0, b'A', b'V', b'I', b' '],
                None,
                None
            ),
            Some(MediaKind::Video)
        );
        // Must NOT misclassify AVIF or WebP
        assert_eq!(
            detect_media_kind(
                &[0x00, 0x00, 0x00, 0x18, b'f', b't', b'y', b'p', b'a', b'v', b'i', b'f'],
                None,
                None
            ),
            None
        );
        assert_eq!(
            detect_media_kind(
                &[b'R', b'I', b'F', b'F', 0, 0, 0, 0, b'W', b'E', b'B', b'P'],
                None,
                None
            ),
            None
        );
        assert_eq!(detect_media_kind(&[], Some("png"), Some("image/png")), None);
    }

    #[tokio::test]
    async fn reports_unavailable_ffmpeg_and_ffprobe_as_422() {
        let config = ImgproxyConfig {
            ffmpeg_path: "/definitely/missing/ffmpeg".to_string(),
            ffprobe_path: "/definitely/missing/ffprobe".to_string(),
            ..ImgproxyConfig::default()
        };
        let sem = Arc::new(Semaphore::new(2));

        let err1 = render_video_frame(&[1, 2, 3], 0.0, &config, &sem)
            .await
            .unwrap_err();
        assert_eq!(err1.status.as_u16(), 422);

        let err2 = inspect_video(&[1, 2, 3], &config, &sem).await.unwrap_err();
        assert_eq!(err2.status.as_u16(), 422);
    }

    #[test]
    fn parses_pdf_pages_spec_ranges_and_limits() {
        assert_eq!(
            parse_pdf_pages_spec("1-3, 5, 3", MAX_BATCH_PDF_PAGES).unwrap(),
            vec![1, 2, 3, 5]
        );
        assert!(parse_pdf_pages_spec("", MAX_BATCH_PDF_PAGES).is_err());
        assert!(parse_pdf_pages_spec("0", MAX_BATCH_PDF_PAGES).is_err());
        assert!(parse_pdf_pages_spec("4-2", MAX_BATCH_PDF_PAGES).is_err());
        assert!(parse_pdf_pages_spec("1-21", MAX_BATCH_PDF_PAGES).is_err());
    }

    #[test]
    fn classifies_password_protected_pdf_stderr() {
        assert_eq!(
            classify_pdf_stderr("Command Line Error: Incorrect password", "PDF failed"),
            "PDF_PASSWORD_REQUIRED: PDF document is password-protected"
        );
        assert_eq!(
            classify_pdf_stderr(
                "Syntax Error: Couldn't find trailer dictionary",
                "PDF failed"
            ),
            "Syntax Error: Couldn't find trailer dictionary"
        );
    }

    #[test]
    fn parses_video_seconds_spec_and_limits() {
        assert_eq!(
            parse_video_seconds_spec("0, 1.5, 10", MAX_BATCH_VIDEO_FRAMES).unwrap(),
            vec![0.0, 1.5, 10.0]
        );
        assert!(parse_video_seconds_spec("", MAX_BATCH_VIDEO_FRAMES).is_err());
        assert!(parse_video_seconds_spec("-1", MAX_BATCH_VIDEO_FRAMES).is_err());
        assert!(parse_video_seconds_spec("1,,2", MAX_BATCH_VIDEO_FRAMES).is_err());
        let too_many = (0..21).map(|i| i.to_string()).collect::<Vec<_>>().join(",");
        assert!(parse_video_seconds_spec(&too_many, MAX_BATCH_VIDEO_FRAMES).is_err());
    }

    #[test]
    fn rejects_non_http_video_source_urls() {
        assert!(validate_internal_media_url("https://internal.s3.local/video.mp4?X-Amz=1").is_ok());
        assert!(validate_internal_media_url("http://127.0.0.1:9000/bucket/obj").is_ok());
        assert!(validate_internal_media_url("file:///etc/passwd").is_err());
        assert!(validate_internal_media_url("concat:/a|/b").is_err());
        assert!(validate_internal_media_url("https://bad.host/a b").is_err());
    }

    #[tokio::test]
    async fn media_permit_times_out_with_503_and_retry_after() {
        let config = ImgproxyConfig {
            media_queue_timeout_ms: 100,
            ..ImgproxyConfig::default()
        };
        let sem = Arc::new(Semaphore::new(1));
        let _held = sem.acquire().await.expect("hold sole permit");
        let err = inspect_video(&[0x00, 0x00, 0x00, 0x18], &config, &sem)
            .await
            .unwrap_err();
        assert_eq!(err.status.as_u16(), 503);
        assert_eq!(err.retry_after_secs, Some(2));
    }

    #[cfg(not(feature = "pdfium"))]
    #[tokio::test]
    async fn pdf_uses_hayro_when_legacy_pdfium_path_is_configured_without_pdfium_feature() {
        let minimal_pdf = b"%PDF-1.4\n\
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n\
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n\
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Contents 4 0 R >> endobj\n\
4 0 obj << /Length 26 >> stream\n0.9 0.1 0.1 rg 0 0 72 72 re f\nendstream endobj\n\
xref\n0 5\n\
0000000000 65535 f \n\
0000000009 00000 n \n\
0000000058 00000 n \n\
0000000115 00000 n \n\
0000000196 00000 n \n\
trailer << /Size 5 /Root 1 0 R >>\n\
startxref\n271\n%%EOF\n";
        let config = ImgproxyConfig {
            pdfium_library_path: "/opt/supacloud/media-tools/lib/libpdfium.so".to_string(),
            ..ImgproxyConfig::default()
        };
        let sem = Arc::new(Semaphore::new(2));

        let meta = inspect_pdf(minimal_pdf.to_vec(), &config, &sem)
            .await
            .expect("hayro inspect_pdf with legacy IMGPROXY_PDFIUM_LIBRARY_PATH");
        assert_eq!(meta.pages, 1);

        let png = render_pdf_page(minimal_pdf.to_vec(), 1, 72, &config, &sem)
            .await
            .expect("hayro render_pdf_page with legacy IMGPROXY_PDFIUM_LIBRARY_PATH");
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
    }
}
