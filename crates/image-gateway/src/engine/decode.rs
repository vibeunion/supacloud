#![allow(unused_imports)]
use std::io::Cursor;

use fast_image_resize::images::Image as FirImage;
use fast_image_resize::{
    FilterType as FirFilterType, PixelType, ResizeAlg, ResizeOptions, Resizer,
};
use image::codecs::avif::AvifEncoder;
use image::codecs::gif::GifEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{
    ColorType, ExtendedColorType, Frame as GifFrame, ImageEncoder, ImageFormat, ImageReader,
    RgbaImage,
};
use resvg::tiny_skia::{Pixmap, Transform};
use resvg::usvg;
use supacloud_image_core::c2pa::{embed_c2pa_payload, extract_c2pa_payload};
use supacloud_image_core::icc::{
    convert_rgba_to_srgb, convert_srgb_to_named_profile, extract_icc_profile, inspect_icc_profile,
};
use supacloud_image_core::pixels::{
    apply_pixel_pipeline, blend_progressive_blur, create_shadow_rgba, pad_or_extend_rgba,
    smart_crop_rect_rgba, trim_bounds, ColorizeParams, CropRect, DuotoneParams, GradientParams,
    MonochromeParams, PixelFilterPipeline, RgbaColor, TrimParams,
};

use crate::error::GatewayError;
use crate::types::{
    AutoQualityOptions, Gravity, GravityType, PaddingOptions, ProcessedImage, ResizeFilter,
    ResizeType, TargetFormat, TransformOptions,
};
use crate::watermark::{
    anchor_offset, composite_over, composite_tiled, render_rich_text_watermark,
    render_text_watermark, RgbaBuffer,
};

use super::*;

pub const MAX_IMAGE_WIDTH: u32 = 10_000;
pub const MAX_IMAGE_HEIGHT: u32 = 10_000;
pub const MAX_IMAGE_PIXELS: u64 = 50_000_000;
pub const MAX_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct DecodedImage {
    pub rgba: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub has_alpha: bool,
    pub orientation: u32,
    pub exif: Option<serde_json::Value>,
    pub input: Vec<u8>,
    pub bands: u8,
    pub sample_format: String,
}

pub(super) fn normalize_format_name(format: &str) -> String {
    match format.to_ascii_lowercase().as_str() {
        "jpg" => "jpeg".to_string(),
        "tif" => "tiff".to_string(),
        other => other.to_string(),
    }
}

pub(super) fn looks_like_svg(input: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&input[..input.len().min(1024)]).to_ascii_lowercase();
    head.contains("<svg") || (head.contains("<?xml") && head.contains("<svg"))
}

pub(super) fn detect_heif_or_avif_format(input: &[u8]) -> Option<&'static str> {
    if input.len() < 12 || &input[4..8] != b"ftyp" {
        return None;
    }
    match &input[8..12] {
        b"avif" | b"avis" => Some("avif"),
        b"heic" | b"heix" | b"hevc" | b"hevx" => Some("heic"),
        b"mif1" | b"mif2" | b"msf1" => Some("heif"),
        _ => None,
    }
}

pub(super) fn looks_like_jxl(input: &[u8]) -> bool {
    if input.len() >= 2 && input[0] == 0xff && input[1] == 0x0a {
        return true;
    }
    input.len() >= 12
        && input[..12]
            == [
                0x00, 0x00, 0x00, 0x0c, b'J', b'X', b'L', b' ', 0x0d, 0x0a, 0x87, 0x0a,
            ]
}

pub(super) fn looks_like_webp(input: &[u8]) -> bool {
    input.len() >= 12 && &input[0..4] == b"RIFF" && &input[8..12] == b"WEBP"
}

pub(super) fn inject_svg_style(svg: &str, css: &str) -> String {
    let sanitized_css = css.replace("</style", "<\\/style");
    let style = format!("<style>{sanitized_css}</style>");
    let Some(open) = svg.find("<svg") else {
        return svg.to_string();
    };
    let Some(rel_end) = svg[open..].find('>') else {
        return svg.to_string();
    };
    let tag_end = open + rel_end;
    format!("{}{}{}", &svg[..tag_end + 1], style, &svg[tag_end + 1..])
}

pub(super) fn parse_svg_attr(svg_tag: &str, attr: &str) -> Option<u32> {
    let lower = svg_tag.to_ascii_lowercase();
    let idx = lower.find(attr)?;
    let after = &svg_tag[idx + attr.len()..];
    let after = after.trim_start();
    let after = after.strip_prefix('=')?.trim_start();
    let quote = after.chars().next()?;
    if quote != '"' && quote != '\'' {
        return None;
    }
    let rest = &after[1..];
    let end = rest.find(quote)?;
    let val_str = rest[..end].trim();
    let val_str = val_str.strip_suffix("px").unwrap_or(val_str).trim();
    let val: f64 = val_str.parse().ok()?;
    (val.is_finite() && val > 0.0).then_some(val.round() as u32)
}

pub(super) fn parse_svg_size(svg: &str) -> Option<(u32, u32)> {
    let open = svg.find("<svg")?;
    let end = open + svg[open..].find('>')?;
    let tag = &svg[open..=end];
    if let (Some(w), Some(h)) = (parse_svg_attr(tag, "width"), parse_svg_attr(tag, "height")) {
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    let lower = tag.to_ascii_lowercase();
    if let Some(vb_idx) = lower.find("viewbox") {
        let after = tag[vb_idx + "viewbox".len()..].trim_start();
        if let Some(after) = after.strip_prefix('=').map(str::trim_start) {
            if let Some(quote) = after.chars().next().filter(|&c| c == '"' || c == '\'') {
                if let Some(end_q) = after[1..].find(quote) {
                    let nums: Vec<f64> = after[1..1 + end_q]
                        .split(|c: char| c.is_ascii_whitespace() || c == ',')
                        .filter(|s| !s.is_empty())
                        .filter_map(|s| s.parse::<f64>().ok())
                        .collect();
                    if nums.len() >= 4 && nums[2] > 0.0 && nums[3] > 0.0 {
                        return Some((nums[2].round() as u32, nums[3].round() as u32));
                    }
                }
            }
        }
    }
    None
}

pub(crate) fn validate_dimensions(
    width: u32,
    height: u32,
    max_source_pixels: u64,
) -> Result<(), GatewayError> {
    let pixel_limit = if max_source_pixels > 0 {
        MAX_IMAGE_PIXELS.min(max_source_pixels)
    } else {
        MAX_IMAGE_PIXELS
    };
    if width == 0
        || height == 0
        || width > MAX_IMAGE_WIDTH
        || height > MAX_IMAGE_HEIGHT
        || (width as u64) * (height as u64) > pixel_limit
    {
        return Err(GatewayError::unprocessable(format!(
            "Image dimensions ({width}x{height}) exceed maximum allowed pixels ({pixel_limit})"
        )));
    }
    Ok(())
}

pub(crate) fn extract_exif_metadata(input: &[u8]) -> (u32, Option<serde_json::Value>) {
    extract_exif_metadata_with(input, false)
}

pub fn extract_exif_metadata_with(
    input: &[u8],
    canonical_names: bool,
) -> (u32, Option<serde_json::Value>) {
    let mut cursor = Cursor::new(input);
    let Ok(exif_data) = exif::Reader::new().read_from_container(&mut cursor) else {
        return (1, None);
    };
    let orientation = exif_data
        .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|f| f.value.get_uint(0))
        .filter(|&v| (1..=8).contains(&v))
        .unwrap_or(1);

    let mut map = serde_json::Map::new();
    for field in exif_data.fields() {
        let key = if canonical_names {
            format!("{:?}", field.tag)
        } else {
            format!("{}", field.tag)
        };
        let value = field.display_value().to_string();
        map.insert(key, serde_json::Value::String(value));
    }

    let exif_json = (!map.is_empty()).then_some(serde_json::Value::Object(map));
    (orientation, exif_json)
}

pub(super) fn decode_svg(
    input: &[u8],
    svg_style: Option<&str>,
    max_source_pixels: u64,
) -> Result<(Vec<u8>, u32, u32), GatewayError> {
    let raw_source = std::str::from_utf8(input).map_err(|err| {
        GatewayError::unsupported_media_type(format!("Failed to decode SVG: {err}"))
    })?;
    let styled = match svg_style {
        Some(css) if !css.is_empty() => inject_svg_style(raw_source, css),
        _ => raw_source.to_string(),
    };
    let tree = usvg::Tree::from_str(
        &styled,
        &usvg::Options::default(),
        &usvg::Resolvers::default(),
    )
    .map_err(|err| GatewayError::unsupported_media_type(format!("Failed to decode SVG: {err}")))?;

    let intrinsic = parse_svg_size(raw_source);
    let tree_size = tree.size();
    let (target_w, target_h) = intrinsic.unwrap_or((
        tree_size.width().round().max(1.0) as u32,
        tree_size.height().round().max(1.0) as u32,
    ));
    let w = target_w.clamp(1, MAX_IMAGE_WIDTH);
    let h = target_h.clamp(1, MAX_IMAGE_HEIGHT);
    validate_dimensions(w, h, max_source_pixels)?;

    let mut pixmap = Pixmap::new(w, h)
        .ok_or_else(|| GatewayError::unsupported_media_type("Failed to allocate SVG pixmap"))?;
    let sx = w as f32 / tree_size.width().max(1.0);
    let sy = h as f32 / tree_size.height().max(1.0);
    resvg::render(&tree, Transform::from_scale(sx, sy), &mut pixmap.as_mut());

    // Convert premultiplied RGBA from tiny_skia back to straight RGBA8
    let mut rgba = pixmap.take();
    for px in rgba.chunks_exact_mut(4) {
        let a = px[3];
        if a > 0 && a < 255 {
            let af = a as f32 / 255.0;
            px[0] = ((px[0] as f32 / af).round().clamp(0.0, 255.0)) as u8;
            px[1] = ((px[1] as f32 / af).round().clamp(0.0, 255.0)) as u8;
            px[2] = ((px[2] as f32 / af).round().clamp(0.0, 255.0)) as u8;
        }
    }
    Ok((rgba, w, h))
}

pub fn decode_image(
    input: &[u8],
    svg_style: Option<&str>,
    max_source_pixels: u64,
) -> Result<DecodedImage, GatewayError> {
    if input.is_empty() {
        return Err(GatewayError::bad_request("Empty image payload"));
    }
    if input.len() > MAX_PAYLOAD_BYTES {
        return Err(GatewayError::payload_too_large(format!(
            "Image exceeds maximum payload size of {MAX_PAYLOAD_BYTES} bytes"
        )));
    }

    if looks_like_svg(input) {
        let (rgba, width, height) = decode_svg(input, svg_style, max_source_pixels)?;
        return Ok(DecodedImage {
            rgba,
            width,
            height,
            format: "svg".to_string(),
            has_alpha: true,
            orientation: 1,
            exif: None,
            input: input.to_vec(),
            bands: 4,
            sample_format: "uchar".to_string(),
        });
    }

    if let Some(fmt) = detect_heif_or_avif_format(input) {
        let pixel_limit = if max_source_pixels > 0 {
            MAX_IMAGE_PIXELS.min(max_source_pixels)
        } else {
            MAX_IMAGE_PIXELS
        };
        let opts = heifer::Options::default()
            .with_max_pixels(pixel_limit)
            .with_max_memory_bytes(256 * 1024 * 1024);
        let decoded = heifer::decode_srgb_rgba8(input, &opts).map_err(|err| {
            GatewayError::unsupported_media_type(format!(
                "Failed to decode {} image: {err}",
                fmt.to_ascii_uppercase()
            ))
        })?;
        validate_dimensions(decoded.width, decoded.height, max_source_pixels)?;
        let (orientation, exif) = extract_exif_metadata(input);
        return Ok(DecodedImage {
            rgba: decoded.data,
            width: decoded.width,
            height: decoded.height,
            format: fmt.to_string(),
            has_alpha: decoded.has_alpha,
            orientation,
            exif,
            input: input.to_vec(),
            bands: if decoded.has_alpha { 4 } else { 3 },
            sample_format: "uchar".to_string(),
        });
    }

    if looks_like_jxl(input) {
        let jxl = jxl_oxide::JxlImage::builder()
            .read(Cursor::new(input))
            .map_err(|err| {
                GatewayError::unsupported_media_type(format!("Failed to decode JXL image: {err}"))
            })?;
        let header = jxl.image_header();
        let w = header.size.width;
        let h = header.size.height;
        validate_dimensions(w, h, max_source_pixels)?;
        let render = jxl.render_frame(0).map_err(|err| {
            GatewayError::unsupported_media_type(format!("Failed to render JXL image: {err}"))
        })?;
        let fb = render.image_all_channels();
        let fw = fb.width() as u32;
        let fh = fb.height() as u32;
        let ch = fb.channels();
        let samples = fb.buf();
        let mut rgba = vec![255u8; (fw as usize) * (fh as usize) * 4];
        for i in 0..(fw as usize) * (fh as usize) {
            let base = i * ch;
            let to_u8 = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() as u8;
            match ch {
                1 => {
                    let g = to_u8(samples[base]);
                    rgba[i * 4] = g;
                    rgba[i * 4 + 1] = g;
                    rgba[i * 4 + 2] = g;
                }
                2 => {
                    let g = to_u8(samples[base]);
                    rgba[i * 4] = g;
                    rgba[i * 4 + 1] = g;
                    rgba[i * 4 + 2] = g;
                    rgba[i * 4 + 3] = to_u8(samples[base + 1]);
                }
                3 => {
                    rgba[i * 4] = to_u8(samples[base]);
                    rgba[i * 4 + 1] = to_u8(samples[base + 1]);
                    rgba[i * 4 + 2] = to_u8(samples[base + 2]);
                }
                _ => {
                    rgba[i * 4] = to_u8(samples[base]);
                    rgba[i * 4 + 1] = to_u8(samples[base + 1]);
                    rgba[i * 4 + 2] = to_u8(samples[base + 2]);
                    rgba[i * 4 + 3] = to_u8(samples[base + 3]);
                }
            }
        }
        return Ok(DecodedImage {
            rgba,
            width: fw,
            height: fh,
            format: "jxl".to_string(),
            has_alpha: ch == 2 || ch >= 4,
            orientation: 1,
            exif: None,
            input: input.to_vec(),
            bands: ch.min(255) as u8,
            sample_format: "float".to_string(),
        });
    }

    if looks_like_webp(input) {
        if let Some(decoded) = webp::Decoder::new(input).decode() {
            let w = decoded.width();
            let h = decoded.height();
            validate_dimensions(w, h, max_source_pixels)?;
            let has_alpha = decoded.is_alpha();
            let rgba = if has_alpha {
                decoded.to_vec()
            } else {
                let rgb: &[u8] = decoded.as_ref();
                let mut out = Vec::with_capacity((w as usize) * (h as usize) * 4);
                for px in rgb.chunks_exact(3) {
                    out.extend_from_slice(&[px[0], px[1], px[2], 255]);
                }
                out
            };
            let (orientation, exif) = extract_exif_metadata(input);
            return Ok(DecodedImage {
                rgba,
                width: w,
                height: h,
                format: "webp".to_string(),
                has_alpha,
                orientation,
                exif,
                input: input.to_vec(),
                bands: if has_alpha { 4 } else { 3 },
                sample_format: "uchar".to_string(),
            });
        }
    }

    let probe = ImageReader::new(Cursor::new(input))
        .with_guessed_format()
        .map_err(|err| {
            GatewayError::unsupported_media_type(format!("Failed to decode image: {err}"))
        })?;
    if let Ok((probe_w, probe_h)) = probe.into_dimensions() {
        validate_dimensions(probe_w, probe_h, max_source_pixels)?;
    }

    let mut reader = ImageReader::new(Cursor::new(input))
        .with_guessed_format()
        .map_err(|err| {
            GatewayError::unsupported_media_type(format!("Failed to decode image: {err}"))
        })?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_WIDTH);
    limits.max_image_height = Some(MAX_IMAGE_HEIGHT);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);

    let detected_fmt = reader.format();
    let dyn_img = reader.decode().map_err(|err| {
        GatewayError::unsupported_media_type(format!("Failed to decode image: {err}"))
    })?;

    let w = dyn_img.width();
    let h = dyn_img.height();
    validate_dimensions(w, h, max_source_pixels)?;

    let source_color = dyn_img.color();
    let bands = source_color.channel_count();
    let has_alpha = source_color.has_alpha();
    let sample_format = match source_color {
        ColorType::L16 | ColorType::La16 | ColorType::Rgb16 | ColorType::Rgba16 => "ushort",
        ColorType::Rgb32F | ColorType::Rgba32F => "float",
        _ => "uchar",
    }
    .to_string();
    let rgba = dyn_img.into_rgba8().into_raw();
    let format = match detected_fmt {
        Some(ImageFormat::Jpeg) => "jpeg",
        Some(ImageFormat::Png) => "png",
        Some(ImageFormat::WebP) => "webp",
        Some(ImageFormat::Avif) => "avif",
        Some(ImageFormat::Gif) => "gif",
        Some(ImageFormat::Bmp) => "bmp",
        Some(ImageFormat::Tiff) => "tiff",
        Some(ImageFormat::Ico) => "ico",
        Some(other) => {
            let name = other.extensions_str().first().copied().unwrap_or("unknown");
            return Ok(DecodedImage {
                rgba,
                width: w,
                height: h,
                format: normalize_format_name(name),
                has_alpha,
                orientation: 1,
                exif: None,
                input: input.to_vec(),
                bands,
                sample_format: sample_format.clone(),
            });
        }
        None => "unknown",
    }
    .to_string();

    let (orientation, exif) = extract_exif_metadata(input);
    Ok(DecodedImage {
        rgba,
        width: w,
        height: h,
        format,
        has_alpha,
        orientation,
        exif,
        input: input.to_vec(),
        bands,
        sample_format,
    })
}
