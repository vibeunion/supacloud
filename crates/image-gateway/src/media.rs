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


#[path = "media_video.rs"]
mod media_video;
use media_video::{run_media_command, run_media_command_to_file};
pub use media_video::*;
