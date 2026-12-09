use std::io::Cursor;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder};
use serde::Serialize;
use supacloud_image_core::pixels::CropRect;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::Semaphore;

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

#[derive(Debug, Clone, Serialize)]
pub struct PdfMetadata {
    pub pages: u32,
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
    let safe_page = if page > 0 { page } else { 1 };
    let safe_dpi = if (36..=600).contains(&dpi) { dpi } else { 150 };
    let _permit = semaphore
        .acquire()
        .await
        .map_err(|_| GatewayError::unprocessable("Media worker pool unavailable"))?;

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
            return tokio::task::spawn_blocking(move || {
                supacloud_image_core::pdf::render_pdf_page_png(
                    &input,
                    safe_page,
                    safe_dpi,
                    lib_path.as_deref(),
                )
                .map_err(|err| GatewayError::unprocessable(err.to_string()))
            })
            .await
            .map_err(|_| GatewayError::unprocessable("PDF render task panicked"))?;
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
    run_media_command(
        &config.pdf_renderer_path,
        &args,
        &input,
        config.media_process_timeout_ms,
        "PDF rendering requires pdftocairo",
    )
    .await
}

pub async fn inspect_pdf(
    input: Vec<u8>,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<PdfMetadata, GatewayError> {
    let _permit = semaphore
        .acquire()
        .await
        .map_err(|_| GatewayError::unprocessable("Media worker pool unavailable"))?;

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
            return tokio::task::spawn_blocking(move || {
                supacloud_image_core::pdf::inspect_pdf(&input, lib_path.as_deref())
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
        &input,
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

pub async fn render_video_frame(
    input: &[u8],
    second: f64,
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<Vec<u8>, GatewayError> {
    render_video_frame_with_keyframes(input, second, false, config, semaphore).await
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
    let safe_second = if second.is_finite() && second >= 0.0 {
        second
    } else {
        0.0
    };
    let _permit = semaphore
        .acquire()
        .await
        .map_err(|_| GatewayError::unprocessable("Media worker pool unavailable"))?;

    let dir = tempfile::Builder::new()
        .prefix("supacloud-video-")
        .tempdir()
        .map_err(|_| GatewayError::unprocessable("Failed to create temporary directory"))?;
    let input_path = dir.path().join("input.bin");
    tokio::fs::write(&input_path, input)
        .await
        .map_err(|_| GatewayError::unprocessable("Failed to stage video input"))?;

    let mut args = vec![
        "-hide_banner".to_string(),
        "-loglevel".to_string(),
        "error".to_string(),
    ];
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
        input_path.to_string_lossy().into_owned(),
        "-map".to_string(),
        "0:v:0".to_string(),
        "-an".to_string(),
        "-sn".to_string(),
        "-dn".to_string(),
        "-frames:v".to_string(),
        "1".to_string(),
        "-f".to_string(),
        "image2pipe".to_string(),
        "-vcodec".to_string(),
        "png".to_string(),
        "pipe:1".to_string(),
    ]);

    run_media_file_command(
        &config.ffmpeg_path,
        &args,
        config.media_process_timeout_ms,
        "Video thumbnails require ffmpeg",
        "Video did not yield a decodable frame at the requested offset",
    )
    .await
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
    let _permit = semaphore
        .acquire()
        .await
        .map_err(|_| GatewayError::unprocessable("Media worker pool unavailable"))?;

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

pub async fn inspect_video(
    input: &[u8],
    config: &ImgproxyConfig,
    semaphore: &Arc<Semaphore>,
) -> Result<VideoMetadata, GatewayError> {
    if input.is_empty() {
        return Err(GatewayError::unprocessable("Video input is empty"));
    }
    let _permit = semaphore
        .acquire()
        .await
        .map_err(|_| GatewayError::unprocessable("Media worker pool unavailable"))?;

    let dir = tempfile::Builder::new()
        .prefix("supacloud-video-")
        .tempdir()
        .map_err(|_| GatewayError::unprocessable("Failed to create temporary directory"))?;
    let input_path = dir.path().join("input.bin");
    tokio::fs::write(&input_path, input)
        .await
        .map_err(|_| GatewayError::unprocessable("Failed to stage video input"))?;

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

    let parsed: serde_json::Value = serde_json::from_slice(&output)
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

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input).await;
        let _ = stdin.shutdown().await;
    }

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
        return Err(GatewayError::unprocessable(unavailable_msg));
    }
    if output.stdout.len() > MAX_MEDIA_OUTPUT_BYTES {
        return Err(GatewayError::unprocessable(
            "Rendered media output exceeds the image payload limit",
        ));
    }
    Ok(output.stdout)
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
}
