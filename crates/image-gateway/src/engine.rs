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

fn normalize_format_name(format: &str) -> String {
    match format.to_ascii_lowercase().as_str() {
        "jpg" => "jpeg".to_string(),
        "tif" => "tiff".to_string(),
        other => other.to_string(),
    }
}

fn looks_like_svg(input: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&input[..input.len().min(1024)]).to_ascii_lowercase();
    head.contains("<svg") || (head.contains("<?xml") && head.contains("<svg"))
}

fn detect_heif_or_avif_format(input: &[u8]) -> Option<&'static str> {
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

fn looks_like_jxl(input: &[u8]) -> bool {
    if input.len() >= 2 && input[0] == 0xff && input[1] == 0x0a {
        return true;
    }
    input.len() >= 12
        && input[..12]
            == [
                0x00, 0x00, 0x00, 0x0c, b'J', b'X', b'L', b' ', 0x0d, 0x0a, 0x87, 0x0a,
            ]
}

fn looks_like_webp(input: &[u8]) -> bool {
    input.len() >= 12 && &input[0..4] == b"RIFF" && &input[8..12] == b"WEBP"
}

fn inject_svg_style(svg: &str, css: &str) -> String {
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

fn parse_svg_attr(svg_tag: &str, attr: &str) -> Option<u32> {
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

fn parse_svg_size(svg: &str) -> Option<(u32, u32)> {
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

fn decode_svg(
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
                let rgb = decoded.as_ref();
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

pub fn process_image(
    input: &[u8],
    options: &TransformOptions,
    watermark_image: Option<&[u8]>,
) -> Result<ProcessedImage, GatewayError> {
    if input.is_empty() {
        return Err(GatewayError::bad_request("Empty image payload"));
    }
    if input.len() > MAX_PAYLOAD_BYTES {
        return Err(GatewayError::payload_too_large(format!(
            "Image exceeds maximum payload size of {MAX_PAYLOAD_BYTES} bytes"
        )));
    }

    if options.preserve_hdr {
        return crate::hdr::process_hdr_image(input, options);
    }

    let c2pa_payload = if !options.is_meta && options.keep_c2pa {
        extract_c2pa_payload(input).map(|(_, data)| data)
    } else {
        None
    };

    if !options.is_meta
        && (crate::animation::looks_like_gif(input) || crate::animation::looks_like_webp(input))
    {
        let enforce_frame_limit =
            !options.disable_animation && options.pages != Some(1) && options.page == 0;
        if let Some(mut anim) = crate::animation::try_decode_animation(
            input,
            options.max_animation_frames,
            options.max_animation_frame_resolution,
            options.max_source_pixels.unwrap_or(0),
            enforce_frame_limit,
        )? {
            let out_fmt = options
                .format
                .unwrap_or_else(|| default_output_format(&anim.format));
            let start = options.page as usize;
            if start >= anim.frames.len() {
                return Err(GatewayError::unprocessable(format!(
                    "Requested page {} is out of range",
                    options.page
                )));
            }
            let single_frame_mode = options.disable_animation
                || options.pages == Some(1)
                || (options.page > 0 && options.pages.is_none())
                || !matches!(out_fmt, TargetFormat::Gif | TargetFormat::Webp);
            if single_frame_mode {
                let frame = anim.frames.swap_remove(start);
                let transformed = transform_rgba_frame(
                    frame.rgba,
                    input,
                    1,
                    &anim.format,
                    options,
                    watermark_image,
                )?;
                let mut encoded = encode_image(&transformed, options, &anim.format)?;
                let has_alpha = transformed.data.chunks_exact(4).any(|p| p[3] < 255);
                let out_meta = crate::metadata::resolve_output_metadata(input, options, false);
                if !out_meta.is_empty() {
                    encoded.bytes = crate::metadata::apply_output_metadata(
                        encoded.bytes,
                        out_fmt,
                        transformed.width,
                        transformed.height,
                        has_alpha,
                        &out_meta,
                    );
                }
                if let Some(payload) = c2pa_payload {
                    if matches!(
                        out_fmt,
                        TargetFormat::Png | TargetFormat::Jpeg | TargetFormat::Webp
                    ) {
                        if let Ok(embedded) =
                            embed_c2pa_payload(&encoded.bytes, out_fmt.as_str(), &payload)
                        {
                            encoded.bytes = embedded;
                        }
                    }
                }
                return Ok(encoded);
            }

            if let Some(aq) = options.auto_quality.as_ref() {
                if matches!(aq.method.as_str(), "dssim" | "ml") {
                    return Err(GatewayError::unprocessable(
                        "autoquality:dssim/ml is not supported for animated output; use pages=1 or autoquality:size",
                    ));
                }
            }

            let mut selected: Vec<crate::animation::AnimationFrame> =
                anim.frames.into_iter().skip(start).collect();
            if let Some(limit) = options.pages {
                selected.truncate(limit as usize);
            }
            for frame in &mut selected {
                let taken = std::mem::replace(
                    &mut frame.rgba,
                    RgbaBuffer {
                        data: Vec::new(),
                        width: 0,
                        height: 0,
                    },
                );
                frame.rgba =
                    transform_rgba_frame(taken, input, 1, &anim.format, options, watermark_image)?;
            }
            let (out_w, out_h, has_alpha) = selected
                .first()
                .map(|f| {
                    (
                        f.rgba.width,
                        f.rgba.height,
                        f.rgba.data.chunks_exact(4).any(|p| p[3] < 255),
                    )
                })
                .unwrap_or((1, 1, false));
            let mut bytes = match out_fmt {
                TargetFormat::Gif => crate::animation::encode_animated_gif(&selected)?,
                TargetFormat::Webp => {
                    encode_animated_webp_with_budget(&selected, options, anim.loop_count)?
                }
                _ => unreachable!(),
            };
            let out_meta = crate::metadata::resolve_output_metadata(input, options, false);
            if !out_meta.is_empty() {
                bytes = crate::metadata::apply_output_metadata(
                    bytes, out_fmt, out_w, out_h, has_alpha, &out_meta,
                );
            }
            if out_fmt == TargetFormat::Webp {
                if let Some(payload) = c2pa_payload {
                    if let Ok(embedded) = embed_c2pa_payload(&bytes, "webp", &payload) {
                        bytes = embedded;
                    }
                }
            }
            return Ok(ProcessedImage {
                bytes,
                content_type: out_fmt.content_type(),
            });
        }
        if options.page > 0 {
            return Err(GatewayError::unprocessable(format!(
                "Requested page {} is out of range",
                options.page
            )));
        }
    }

    let embedded_thumbnail = if !options.is_meta && options.enforce_thumbnail {
        crate::metadata::extract_embedded_jpeg_thumbnail(input)
    } else {
        None
    };
    let decode_input = embedded_thumbnail.as_deref().unwrap_or(input);
    let mut decoded = if !options.is_meta
        && crate::animation::looks_like_tiff(decode_input)
        && options.page > 0
    {
        crate::animation::decode_tiff_page(
            decode_input,
            options.page,
            options.max_source_pixels.unwrap_or(0),
        )?
    } else {
        decode_image(
            decode_input,
            options.svg_style.as_deref(),
            options.max_source_pixels.unwrap_or(0),
        )?
    };

    if options.is_meta {
        let mut meta = serde_json::json!({
            "format": decoded.format,
            "width": decoded.width,
            "height": decoded.height,
            "orientation": decoded.orientation,
            "size_bytes": input.len(),
            "has_alpha": decoded.has_alpha,
        });
        if let Some(exif) = decoded.exif {
            meta["exif"] = exif;
        }
        let bytes = serde_json::to_vec_pretty(&meta)
            .map_err(|err| GatewayError::internal(err.to_string()))?;
        return Ok(ProcessedImage {
            bytes,
            content_type: "application/json",
        });
    }

    let source_format = decoded.format.clone();
    let auto_rotated = options.auto_rotate != Some(false) && decoded.orientation > 1;
    let img = transform_rgba_frame(
        RgbaBuffer {
            data: std::mem::take(&mut decoded.rgba),
            width: decoded.width,
            height: decoded.height,
        },
        input,
        decoded.orientation,
        &source_format,
        options,
        watermark_image,
    )?;

    let out_fmt = options
        .format
        .unwrap_or_else(|| default_output_format(&source_format));
    let mut encoded = encode_image(&img, options, &source_format)?;

    let out_meta = crate::metadata::resolve_output_metadata(input, options, auto_rotated);
    if !out_meta.is_empty() {
        encoded.bytes = crate::metadata::apply_output_metadata(
            encoded.bytes,
            out_fmt,
            img.width,
            img.height,
            decoded.has_alpha,
            &out_meta,
        );
    }

    if let Some(payload) = c2pa_payload {
        if matches!(
            out_fmt,
            TargetFormat::Png | TargetFormat::Jpeg | TargetFormat::Webp
        ) {
            if let Ok(embedded) = embed_c2pa_payload(&encoded.bytes, out_fmt.as_str(), &payload) {
                encoded.bytes = embedded;
            }
        }
    }

    Ok(encoded)
}

fn transform_rgba_frame(
    mut img: RgbaBuffer,
    input: &[u8],
    orientation: u32,
    source_format: &str,
    options: &TransformOptions,
    watermark_image: Option<&[u8]>,
) -> Result<RgbaBuffer, GatewayError> {
    if options.auto_rotate != Some(false) && orientation > 1 {
        img = apply_exif_orientation(&img, orientation);
    }

    img = apply_icc_profiles(img, input, options)?;

    if let Some(ref crop_objects) = options.crop_objects {
        if let Some(rect) = crop_objects_rect(&img, crop_objects, options)? {
            img = crop_rgba(&img, rect);
        }
    }
    if let Some(ref trim) = options.trim {
        img = apply_trim(img, trim)?;
    }
    if let Some(ref crop) = options.crop {
        let mut cw = dimension_value(crop.width, img.width);
        let mut ch = dimension_value(crop.height, img.height);
        if let Some(ar) = options.crop_aspect_ratio.filter(|&v| v > 0.0) {
            if (cw as f64 / ch as f64) > ar {
                if options.crop_aspect_ratio_enlarge {
                    ch = ((cw as f64 / ar).round() as u32).max(1);
                } else {
                    cw = ((ch as f64 * ar).round() as u32).max(1);
                }
            } else if options.crop_aspect_ratio_enlarge {
                cw = ((ch as f64 * ar).round() as u32).max(1);
            } else {
                ch = ((cw as f64 / ar).round() as u32).max(1);
            }
            if options.crop_aspect_ratio_enlarge {
                if cw > img.width {
                    cw = img.width;
                    ch = ((cw as f64 / ar).round() as u32).max(1);
                }
                if ch > img.height {
                    ch = img.height;
                    cw = ((ch as f64 * ar).round() as u32).max(1);
                }
                cw = cw.clamp(1, img.width);
                ch = ch.clamp(1, img.height);
            }
        }
        let crop_gravity = crop.gravity.as_ref().or(options.gravity.as_ref());
        let rect = if crop_gravity
            .is_some_and(|g| matches!(g.kind, GravityType::Obj | GravityType::Objw))
        {
            match object_focus_rect_for_size(&img, cw, ch, crop_gravity, options)? {
                Some(rect) => rect,
                None => gravity_rect(img.width, img.height, cw, ch, None),
            }
        } else {
            gravity_rect(img.width, img.height, cw, ch, crop_gravity)
        };
        img = crop_rgba(&img, rect);
    }

    let (resized_img, resize_target) = apply_resize(img, options)?;
    img = resized_img;

    if options.extend || options.extend_aspect_ratio {
        img = apply_extend(img, options, resize_target)?;
    }
    if options.min_width.is_some() || options.min_height.is_some() {
        img = apply_minimum_dimensions(img, options)?;
    }

    img = apply_orientation(img, options);
    img = apply_filters(img, options)?;

    if let Some(padding) = options.padding {
        img = apply_padding(img, padding, options.background.as_deref())?;
    }

    img = apply_watermarks(img, options, watermark_image)?;

    if let Some(ref bg) = options.background {
        let out_fmt = options
            .format
            .unwrap_or_else(|| default_output_format(source_format));
        if !out_fmt.supports_alpha() {
            img = flatten_rgba(img, Some(bg))?;
        }
    }

    if let Some(max_dim) = options.max_result_dimension.filter(|&d| d > 0) {
        if img.width > max_dim || img.height > max_dim {
            let scale = max_dim as f64 / img.width.max(img.height) as f64;
            let nw = ((img.width as f64 * scale).round() as u32).max(1);
            let nh = ((img.height as f64 * scale).round() as u32).max(1);
            img = resize_rgba(&img, nw, nh, ResizeFilter::Lanczos3)?;
        }
    }

    Ok(img)
}

pub fn default_output_format(source: &str) -> TargetFormat {
    TargetFormat::from_str_normalized(source).unwrap_or(TargetFormat::Webp)
}

fn apply_exif_orientation(img: &RgbaBuffer, orientation: u32) -> RgbaBuffer {
    match orientation {
        2 => flip_rgba(img, true, false),
        3 => rotate_rgba_180(img),
        4 => flip_rgba(img, false, true),
        5 => {
            let r = rotate_rgba_270(img);
            flip_rgba(&r, true, false)
        }
        6 => rotate_rgba_90(img),
        7 => {
            let r = rotate_rgba_90(img);
            flip_rgba(&r, true, false)
        }
        8 => rotate_rgba_270(img),
        _ => img.clone(),
    }
}

fn apply_icc_profiles(
    mut img: RgbaBuffer,
    source_bytes: &[u8],
    options: &TransformOptions,
) -> Result<RgbaBuffer, GatewayError> {
    if options.strip_color_profile != Some(false) || options.color_profile.is_some() {
        if let Some(info) = inspect_icc_profile(source_bytes) {
            if !info.is_srgb
                && matches!(
                    info.colorspace.as_str(),
                    "display-p3" | "adobe-rgb" | "bt2020" | "rgb" | "gray"
                )
            {
                if let Some(icc_bytes) = extract_icc_profile(source_bytes) {
                    if let Ok(converted) =
                        convert_rgba_to_srgb(&img.data, img.width, img.height, &icc_bytes)
                    {
                        img.data = converted;
                    }
                }
            }
        }
    }

    if let Some(ref target) = options.color_profile {
        let norm = target.trim().to_ascii_lowercase();
        if matches!(
            norm.as_str(),
            "p3" | "display-p3"
                | "display_p3"
                | "adobe-rgb"
                | "adobe_rgb"
                | "adobergb"
                | "bt2020"
                | "bt.2020"
                | "rec2020"
        ) {
            if let Ok(converted) =
                convert_srgb_to_named_profile(&img.data, img.width, img.height, &norm)
            {
                img.data = converted;
            }
        }
    }

    Ok(img)
}

fn apply_trim(
    img: RgbaBuffer,
    trim: &crate::types::TrimOptions,
) -> Result<RgbaBuffer, GatewayError> {
    if img.width <= 2 || img.height <= 2 {
        return Ok(img);
    }
    let color = trim
        .color
        .as_deref()
        .map(|c| parse_rgba_color(Some(c), "#00000000"));
    let rect = trim_bounds(
        &img.data,
        img.width,
        img.height,
        &TrimParams {
            threshold: trim.threshold.max(0.0),
            color,
            equal_horizontal: trim.equal_horizontal,
            equal_vertical: trim.equal_vertical,
        },
    )
    .map_err(|err| GatewayError::unprocessable(err.to_string()))?;
    if rect.x == 0 && rect.y == 0 && rect.width == img.width && rect.height == img.height {
        return Ok(img);
    }
    Ok(crop_rgba(&img, rect))
}

fn dimension_value(value: f64, full_size: u32) -> u32 {
    if value <= 0.0 {
        return full_size;
    }
    if value < 1.0 {
        return ((full_size as f64 * value).round() as u32).max(1);
    }
    (value.round() as u32).clamp(1, full_size)
}

pub fn gravity_rect(
    source_width: u32,
    source_height: u32,
    crop_width: u32,
    crop_height: u32,
    gravity: Option<&Gravity>,
) -> CropRect {
    let w = crop_width.clamp(1, source_width);
    let h = crop_height.clamp(1, source_height);
    let kind = gravity.map(|g| g.kind).unwrap_or(GravityType::Ce);

    let (mut x, mut y) = match kind {
        GravityType::Fp => {
            let gx = gravity.and_then(|g| g.x).unwrap_or(0.5);
            let gy = gravity.and_then(|g| g.y).unwrap_or(0.5);
            (
                gx * source_width as f64 - w as f64 / 2.0,
                gy * source_height as f64 - h as f64 / 2.0,
            )
        }
        GravityType::Sm | GravityType::Obj | GravityType::Objw => (
            (source_width - w) as f64 / 2.0,
            (source_height - h) as f64 / 2.0,
        ),
        _ => {
            let horiz = match kind {
                GravityType::We | GravityType::Nowe | GravityType::Sowe => 0.0,
                GravityType::Ea | GravityType::Noea | GravityType::Soea => {
                    (source_width - w) as f64
                }
                _ => (source_width - w) as f64 / 2.0,
            };
            let vert = match kind {
                GravityType::No | GravityType::Nowe | GravityType::Noea => 0.0,
                GravityType::So | GravityType::Sowe | GravityType::Soea => {
                    (source_height - h) as f64
                }
                _ => (source_height - h) as f64 / 2.0,
            };
            (horiz, vert)
        }
    };

    if kind != GravityType::Fp {
        let ox = gravity.and_then(|g| g.x).unwrap_or(0.0);
        let oy = gravity.and_then(|g| g.y).unwrap_or(0.0);
        if ox != 0.0 {
            x += if ox.abs() >= 1.0 {
                ox
            } else {
                ox * (source_width - w) as f64
            };
        }
        if oy != 0.0 {
            y += if oy.abs() >= 1.0 {
                oy
            } else {
                oy * (source_height - h) as f64
            };
        }
    }

    CropRect {
        x: x.round().clamp(0.0, (source_width - w) as f64) as u32,
        y: y.round().clamp(0.0, (source_height - h) as f64) as u32,
        width: w,
        height: h,
    }
}

pub fn crop_rgba(img: &RgbaBuffer, rect: CropRect) -> RgbaBuffer {
    let x = rect.x.min(img.width.saturating_sub(1));
    let y = rect.y.min(img.height.saturating_sub(1));
    let w = rect.width.clamp(1, img.width - x);
    let h = rect.height.clamp(1, img.height - y);
    if x == 0 && y == 0 && w == img.width && h == img.height {
        return img.clone();
    }
    let mut out = vec![0u8; (w as usize) * (h as usize) * 4];
    let src_stride = (img.width as usize) * 4;
    let dst_stride = (w as usize) * 4;
    for row in 0..h as usize {
        let src_start = ((y as usize) + row) * src_stride + (x as usize) * 4;
        let dst_start = row * dst_stride;
        out[dst_start..dst_start + dst_stride]
            .copy_from_slice(&img.data[src_start..src_start + dst_stride]);
    }
    RgbaBuffer {
        data: out,
        width: w,
        height: h,
    }
}

pub fn resize_rgba(
    img: &RgbaBuffer,
    target_w: u32,
    target_h: u32,
    filter: ResizeFilter,
) -> Result<RgbaBuffer, GatewayError> {
    if target_w == img.width && target_h == img.height {
        return Ok(img.clone());
    }
    let tw = target_w.max(1);
    let th = target_h.max(1);

    let src = FirImage::from_vec_u8(img.width, img.height, img.data.clone(), PixelType::U8x4)
        .map_err(|err| GatewayError::internal(err.to_string()))?;
    let mut dst = FirImage::new(tw, th, PixelType::U8x4);

    let alg = match filter {
        ResizeFilter::Nearest => ResizeAlg::Convolution(FirFilterType::Box),
        ResizeFilter::Linear => ResizeAlg::Convolution(FirFilterType::Bilinear),
        ResizeFilter::Cubic => ResizeAlg::Convolution(FirFilterType::CatmullRom),
        ResizeFilter::Lanczos2 | ResizeFilter::Lanczos3 => {
            ResizeAlg::Convolution(FirFilterType::Lanczos3)
        }
    };

    let mut resizer = Resizer::new();
    let opts = ResizeOptions::new().resize_alg(alg);
    resizer
        .resize(&src, &mut dst, Some(&opts))
        .map_err(|err| GatewayError::internal(err.to_string()))?;

    Ok(RgbaBuffer {
        data: dst.into_vec(),
        width: tw,
        height: th,
    })
}

#[cfg(feature = "onnx")]
pub(crate) fn gateway_onnx_error(
    context: &str,
    error: supacloud_image_core::onnx::OnnxError,
) -> GatewayError {
    match error {
        supacloud_image_core::onnx::OnnxError::Busy(reason) => {
            GatewayError::service_unavailable(format!("{context}: {reason}")).with_retry_after(1)
        }
        other => GatewayError::unprocessable(format!("{context}: {other}")),
    }
}

fn run_onnx_detections(
    img: &RgbaBuffer,
    options: &TransformOptions,
) -> Result<Vec<crate::detections::DetectionBox>, GatewayError> {
    let model_path = options
        .object_detection_model_path
        .as_deref()
        .filter(|p| !p.trim().is_empty())
        .ok_or_else(|| {
            GatewayError::unprocessable(
                "object detection requires IMGPROXY_OBJECT_DETECTION_NET (and ONNX build)",
            )
        })?;
    #[cfg(not(feature = "onnx"))]
    {
        let _ = (img, model_path);
        Err(GatewayError::unprocessable(
            "object detection requires ONNX build (supacloud-image-onnx)",
        ))
    }
    #[cfg(feature = "onnx")]
    {
        let mut png_bytes = Vec::new();
        PngEncoder::new(&mut png_bytes)
            .write_image(&img.data, img.width, img.height, ExtendedColorType::Rgba8)
            .map_err(|err| GatewayError::internal(err.to_string()))?;
        let detections = supacloud_image_core::onnx::detect_with_config(
            &png_bytes,
            &supacloud_image_core::onnx::DetectConfig {
                model_path,
                net_type: &options.object_detection_net_type,
                input_size: options.object_detection_net_size,
                threads: options.onnx_threads.unwrap_or(1),
                confidence_threshold: options.object_detection_confidence.unwrap_or(0.2),
                nms_threshold: options.object_detection_nms_threshold,
                swap_rb: options.object_detection_swap_rb,
                normalization: &options.object_detection_normalization,
                layout: &options.object_detection_layout,
                letterbox: options.object_detection_letterbox,
                output_schema: &options.object_detection_output_schema,
            },
        )
        .map_err(|err| gateway_onnx_error("Object detection failed", err))?;
        Ok(detections
            .into_iter()
            .map(|d| crate::detections::DetectionBox {
                x: d.x,
                y: d.y,
                width: d.width,
                height: d.height,
                score: d.score,
                class_id: d.class_id,
            })
            .collect())
    }
}

fn object_focus_rect_for_size(
    img: &RgbaBuffer,
    cw: u32,
    ch: u32,
    gravity: Option<&Gravity>,
    options: &TransformOptions,
) -> Result<Option<CropRect>, GatewayError> {
    let cw = cw.clamp(1, img.width);
    let ch = ch.clamp(1, img.height);
    let detections = run_onnx_detections(img, options)?;
    if detections.is_empty() {
        return Ok(None);
    }

    let (classes, weights) = gravity
        .map(|g| (g.classes.as_slice(), g.weights.as_slice()))
        .unwrap_or((&[], &[]));

    let mut wx = 0.0_f64;
    let mut wy = 0.0_f64;
    let mut total_w = 0.0_f64;
    for det in detections {
        let Some(class_w) = crate::detections::class_weight_for_gravity_with(
            det.class_id,
            classes,
            weights,
            &options.object_class_names,
            &options.object_class_weights,
        ) else {
            continue;
        };
        let weight = (det.score as f64).max(0.01) * class_w;
        wx += (det.x as f64 + det.width as f64 / 2.0) * weight;
        wy += (det.y as f64 + det.height as f64 / 2.0) * weight;
        total_w += weight;
    }
    if total_w <= 0.0 {
        return Ok(None);
    }
    let cx = wx / total_w;
    let cy = wy / total_w;

    let fallback_pos = Gravity {
        kind: GravityType::Ce,
        x: None,
        y: None,
        classes: Vec::new(),
        weights: Vec::new(),
    };
    let pos = options.objects_position.as_ref().unwrap_or(&fallback_pos);
    let (anchor_x, anchor_y) = match pos.kind {
        GravityType::Fp => (pos.x.unwrap_or(0.5), pos.y.unwrap_or(0.5)),
        GravityType::No => (0.5, 0.0),
        GravityType::So => (0.5, 1.0),
        GravityType::Ea => (1.0, 0.5),
        GravityType::We => (0.0, 0.5),
        GravityType::Noea => (1.0, 0.0),
        GravityType::Nowe => (0.0, 0.0),
        GravityType::Soea => (1.0, 1.0),
        GravityType::Sowe => (0.0, 1.0),
        _ => (0.5, 0.5),
    };
    let ox = pos.x.unwrap_or(0.0);
    let oy = pos.y.unwrap_or(0.0);
    let mut x = cx - anchor_x * cw as f64;
    let mut y = cy - anchor_y * ch as f64;
    if ox != 0.0 {
        x += if ox.abs() >= 1.0 {
            ox
        } else {
            ox * (img.width.saturating_sub(cw)) as f64
        };
    }
    if oy != 0.0 {
        y += if oy.abs() >= 1.0 {
            oy
        } else {
            oy * (img.height.saturating_sub(ch)) as f64
        };
    }
    Ok(Some(CropRect {
        x: x.round().clamp(0.0, img.width.saturating_sub(cw) as f64) as u32,
        y: y.round().clamp(0.0, img.height.saturating_sub(ch) as f64) as u32,
        width: cw,
        height: ch,
    }))
}

fn detect_object_focus_rect(
    img: &RgbaBuffer,
    target_w: u32,
    target_h: u32,
    options: &TransformOptions,
) -> Result<Option<CropRect>, GatewayError> {
    let target_aspect = target_w as f64 / target_h as f64;
    let orig_aspect = img.width as f64 / img.height as f64;
    let (cw, ch) = if orig_aspect > target_aspect {
        (
            ((img.height as f64 * target_aspect).round() as u32).clamp(1, img.width),
            img.height,
        )
    } else {
        (
            img.width,
            ((img.width as f64 / target_aspect).round() as u32).clamp(1, img.height),
        )
    };
    object_focus_rect_for_size(img, cw, ch, options.gravity.as_ref(), options)
}

fn crop_objects_rect(
    img: &RgbaBuffer,
    crop: &crate::types::CropObjectsOptions,
    options: &TransformOptions,
) -> Result<Option<CropRect>, GatewayError> {
    let detections = run_onnx_detections(img, options)?;
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut matched = 0usize;
    for det in detections {
        if !crate::detections::matches_class_filter_with(
            det.class_id,
            &crop.classes,
            &options.object_class_names,
        ) {
            continue;
        }
        min_x = min_x.min(det.x as f64);
        min_y = min_y.min(det.y as f64);
        max_x = max_x.max((det.x + det.width) as f64);
        max_y = max_y.max((det.y + det.height) as f64);
        matched += 1;
    }
    if matched == 0 || !min_x.is_finite() || !min_y.is_finite() {
        return Ok(None);
    }
    let cx = (min_x + max_x) / 2.0;
    let cy = (min_y + max_y) / 2.0;
    let bw = ((max_x - min_x) * crop.scale_factor).max(1.0);
    let bh = ((max_y - min_y) * crop.scale_factor).max(1.0);
    let w = bw.round().clamp(1.0, img.width as f64) as u32;
    let h = bh.round().clamp(1.0, img.height as f64) as u32;
    let x = (cx - w as f64 / 2.0)
        .round()
        .clamp(0.0, img.width.saturating_sub(w) as f64) as u32;
    let y = (cy - h as f64 / 2.0)
        .round()
        .clamp(0.0, img.height.saturating_sub(h) as f64) as u32;
    Ok(Some(CropRect {
        x,
        y,
        width: w,
        height: h,
    }))
}

fn apply_resize(
    mut img: RgbaBuffer,
    options: &TransformOptions,
) -> Result<(RgbaBuffer, Option<(u32, u32)>), GatewayError> {
    let zoom_x = options.zoom.unwrap_or(1.0);
    let zoom_y = options.zoom_y.unwrap_or(zoom_x);
    let dpr = options.dpr.unwrap_or(1.0);
    if options.width.is_none() && options.height.is_none() {
        if options.zoom.is_none() && options.zoom_y.is_none() {
            return Ok((img, None));
        }
        let target_w = ((img.width as f64 * zoom_x * dpr).round() as u32).max(1);
        let target_h = ((img.height as f64 * zoom_y * dpr).round() as u32).max(1);
        if target_w == img.width && target_h == img.height {
            return Ok((img, None));
        }
        let resized = resize_rgba(
            &img,
            target_w,
            target_h,
            options.resize_filter.unwrap_or(ResizeFilter::Lanczos3),
        )?;
        return Ok((resized, Some((target_w, target_h))));
    }
    let mut target_w = options
        .width
        .map(|w| (w as f64 * dpr).round() as u32)
        .unwrap_or(0);
    let mut target_h = options
        .height
        .map(|h| (h as f64 * dpr).round() as u32)
        .unwrap_or(0);
    if target_w == 0 {
        target_w = ((img.width as f64 * target_h as f64 / img.height as f64).round() as u32).max(1);
    }
    if target_h == 0 {
        target_h = ((img.height as f64 * target_w as f64 / img.width as f64).round() as u32).max(1);
    }
    target_w = ((target_w as f64 * zoom_x).round() as u32).max(1);
    target_h = ((target_h as f64 * zoom_y).round() as u32).max(1);

    let rtype = options.resize_type.unwrap_or_else(|| {
        if options.fit_in {
            ResizeType::Fit
        } else if options.stretch {
            ResizeType::Force
        } else if options.smart
            || options
                .gravity
                .as_ref()
                .is_some_and(|g| g.kind == GravityType::Sm)
        {
            ResizeType::Smart
        } else {
            ResizeType::Fill
        }
    });

    let smart_gravity = options.gravity.as_ref().is_some_and(|g| {
        matches!(
            g.kind,
            GravityType::Sm | GravityType::Obj | GravityType::Objw
        )
    });

    if rtype == ResizeType::Smart || smart_gravity {
        let obj_gravity = options
            .gravity
            .as_ref()
            .is_some_and(|g| matches!(g.kind, GravityType::Obj | GravityType::Objw));
        let obj_rect = if obj_gravity {
            detect_object_focus_rect(&img, target_w, target_h, options)?
        } else {
            None
        };

        let rect = match obj_rect {
            Some(r) => r,
            None if obj_gravity && !options.object_detection_fallback_to_smart_crop => {
                let target_aspect = target_w as f64 / target_h as f64;
                let orig_aspect = img.width as f64 / img.height as f64;
                let (cw, ch) = if orig_aspect > target_aspect {
                    (
                        ((img.height as f64 * target_aspect).round() as u32).clamp(1, img.width),
                        img.height,
                    )
                } else {
                    (
                        img.width,
                        ((img.width as f64 / target_aspect).round() as u32).clamp(1, img.height),
                    )
                };
                gravity_rect(img.width, img.height, cw, ch, None)
            }
            None => {
                let scale = 256.0 / img.width.max(img.height) as f64;
                let sw = ((img.width as f64 * scale).round() as u32).max(1);
                let sh = ((img.height as f64 * scale).round() as u32).max(1);
                let small = resize_rgba(&img, sw, sh, ResizeFilter::Linear)?;
                smart_crop_rect_rgba(
                    &small.data,
                    small.width,
                    small.height,
                    img.width,
                    img.height,
                    target_w,
                    target_h,
                )
                .map_err(|err| GatewayError::internal(err.to_string()))?
            }
        };

        if rect.width != img.width || rect.height != img.height {
            img = crop_rgba(&img, rect);
        }
    }

    let mut actual_type = rtype;
    if rtype == ResizeType::Auto {
        let src_landscape = img.width >= img.height;
        let dst_landscape = target_w >= target_h;
        actual_type = if src_landscape == dst_landscape {
            ResizeType::Fill
        } else {
            ResizeType::Fit
        };
    }
    if rtype == ResizeType::Smart {
        actual_type = ResizeType::Fill;
    }

    let mut scale = if actual_type == ResizeType::Fit {
        (target_w as f64 / img.width as f64).min(target_h as f64 / img.height as f64)
    } else {
        (target_w as f64 / img.width as f64).max(target_h as f64 / img.height as f64)
    };
    if options.enlarge != Some(true) && scale > 1.0 {
        scale = 1.0;
    }

    let (result_w, result_h) = if actual_type == ResizeType::Force {
        (target_w, target_h)
    } else {
        (
            ((img.width as f64 * scale).round() as u32).max(1),
            ((img.height as f64 * scale).round() as u32).max(1),
        )
    };

    if result_w != img.width || result_h != img.height {
        img = resize_rgba(
            &img,
            result_w,
            result_h,
            options.resize_filter.unwrap_or(ResizeFilter::Lanczos3),
        )?;
    }

    if actual_type == ResizeType::Fill || actual_type == ResizeType::FillDown {
        let crop_w = target_w.min(img.width);
        let crop_h = target_h.min(img.height);
        if crop_w != img.width || crop_h != img.height {
            let rect = gravity_rect(
                img.width,
                img.height,
                crop_w,
                crop_h,
                options.gravity.as_ref(),
            );
            img = crop_rgba(&img, rect);
        } else if actual_type == ResizeType::FillDown
            && img.width < target_w
            && img.height < target_h
        {
            let aspect = target_w as f64 / target_h as f64;
            let mut cw = img.width;
            let mut ch = (cw as f64 / aspect).round() as u32;
            if ch > img.height {
                ch = img.height;
                cw = (ch as f64 * aspect).round() as u32;
            }
            if cw != img.width || ch != img.height {
                let rect = gravity_rect(img.width, img.height, cw, ch, options.gravity.as_ref());
                img = crop_rgba(&img, rect);
            }
        }
    }

    Ok((img, Some((target_w, target_h))))
}

fn apply_extend(
    img: RgbaBuffer,
    options: &TransformOptions,
    target: Option<(u32, u32)>,
) -> Result<RgbaBuffer, GatewayError> {
    let Some((mut tw, mut th)) = target else {
        return Ok(img);
    };
    if tw == 0 && th == 0 {
        return Ok(img);
    }
    if tw == 0 {
        tw = (th as f64 * (img.width as f64 / img.height as f64)).round() as u32;
    }
    if th == 0 {
        th = (tw as f64 * (img.height as f64 / img.width as f64)).round() as u32;
    }

    if options.extend_aspect_ratio {
        let aspect = tw as f64 / th.max(1) as f64;
        if (img.width as f64 / img.height as f64) > aspect {
            th = (tw as f64 / aspect).round() as u32;
        } else {
            tw = (th as f64 * aspect).round() as u32;
        }
    }

    if img.width >= tw && img.height >= th {
        return Ok(img);
    }

    let bg = parse_rgba_color(
        options.background.as_deref(),
        default_background(options.format),
    );
    let fallback_ce = Gravity {
        kind: GravityType::Ce,
        x: None,
        y: None,
        classes: Vec::new(),
        weights: Vec::new(),
    };
    let gravity = options
        .extend_gravity
        .as_ref()
        .or(options.gravity.as_ref())
        .unwrap_or(&fallback_ce);
    let rect = gravity_rect(tw, th, img.width, img.height, Some(gravity));
    let data = pad_or_extend_rgba(
        &img.data,
        img.width,
        img.height,
        tw,
        th,
        rect.x as i32,
        rect.y as i32,
        bg,
    )
    .map_err(|err| GatewayError::unprocessable(err.to_string()))?;
    Ok(RgbaBuffer {
        data,
        width: tw,
        height: th,
    })
}

fn apply_minimum_dimensions(
    img: RgbaBuffer,
    options: &TransformOptions,
) -> Result<RgbaBuffer, GatewayError> {
    let sx = options
        .min_width
        .map(|mw| mw as f64 / img.width as f64)
        .unwrap_or(1.0);
    let sy = options
        .min_height
        .map(|mh| mh as f64 / img.height as f64)
        .unwrap_or(1.0);
    let scale = sx.max(sy);
    if scale <= 1.0 {
        return Ok(img);
    }
    let w = ((img.width as f64 * scale).round() as u32).max(1);
    let h = ((img.height as f64 * scale).round() as u32).max(1);
    resize_rgba(&img, w, h, ResizeFilter::Lanczos3)
}

fn rotate_rgba_90(img: &RgbaBuffer) -> RgbaBuffer {
    let out_w = img.height;
    let out_h = img.width;
    let mut out = vec![0u8; img.data.len()];
    for y in 0..img.height as usize {
        for x in 0..img.width as usize {
            let dst_x = img.height as usize - 1 - y;
            let dst_y = x;
            let s = (y * img.width as usize + x) * 4;
            let d = (dst_y * out_w as usize + dst_x) * 4;
            out[d..d + 4].copy_from_slice(&img.data[s..s + 4]);
        }
    }
    RgbaBuffer {
        data: out,
        width: out_w,
        height: out_h,
    }
}

fn rotate_rgba_180(img: &RgbaBuffer) -> RgbaBuffer {
    let mut out = vec![0u8; img.data.len()];
    let w = img.width as usize;
    let h = img.height as usize;
    for y in 0..h {
        for x in 0..w {
            let s = (y * w + x) * 4;
            let d = ((h - 1 - y) * w + (w - 1 - x)) * 4;
            out[d..d + 4].copy_from_slice(&img.data[s..s + 4]);
        }
    }
    RgbaBuffer {
        data: out,
        width: img.width,
        height: img.height,
    }
}

fn rotate_rgba_270(img: &RgbaBuffer) -> RgbaBuffer {
    let out_w = img.height;
    let out_h = img.width;
    let mut out = vec![0u8; img.data.len()];
    for y in 0..img.height as usize {
        for x in 0..img.width as usize {
            let dst_x = y;
            let dst_y = img.width as usize - 1 - x;
            let s = (y * img.width as usize + x) * 4;
            let d = (dst_y * out_w as usize + dst_x) * 4;
            out[d..d + 4].copy_from_slice(&img.data[s..s + 4]);
        }
    }
    RgbaBuffer {
        data: out,
        width: out_w,
        height: out_h,
    }
}

fn flip_rgba(img: &RgbaBuffer, horizontal: bool, vertical: bool) -> RgbaBuffer {
    if !horizontal && !vertical {
        return img.clone();
    }
    let w = img.width as usize;
    let h = img.height as usize;
    let mut out = vec![0u8; img.data.len()];
    for y in 0..h {
        let dy = if vertical { h - 1 - y } else { y };
        for x in 0..w {
            let dx = if horizontal { w - 1 - x } else { x };
            let s = (y * w + x) * 4;
            let d = (dy * w + dx) * 4;
            out[d..d + 4].copy_from_slice(&img.data[s..s + 4]);
        }
    }
    RgbaBuffer {
        data: out,
        width: img.width,
        height: img.height,
    }
}

fn rotate_rgba_arbitrary(img: &RgbaBuffer, degrees: f64) -> Result<RgbaBuffer, GatewayError> {
    if img.width == 0 || img.height == 0 {
        return Ok(img.clone());
    }
    let rad = degrees.to_radians();
    let (sin, cos) = rad.sin_cos();
    let w = img.width as f64;
    let h = img.height as f64;
    let out_w = (w * cos.abs() + h * sin.abs()).ceil().max(1.0) as u32;
    let out_h = (w * sin.abs() + h * cos.abs()).ceil().max(1.0) as u32;
    let mut out = vec![0u8; (out_w as usize) * (out_h as usize) * 4];
    let cx_out = out_w as f64 / 2.0;
    let cy_out = out_h as f64 / 2.0;
    let cx_in = w / 2.0;
    let cy_in = h / 2.0;
    let sample = |x: i32, y: i32| -> [f64; 4] {
        if x < 0 || y < 0 || x >= img.width as i32 || y >= img.height as i32 {
            return [0.0, 0.0, 0.0, 0.0];
        }
        let idx = ((y as usize) * (img.width as usize) + x as usize) * 4;
        [
            img.data[idx] as f64,
            img.data[idx + 1] as f64,
            img.data[idx + 2] as f64,
            img.data[idx + 3] as f64,
        ]
    };
    for oy in 0..out_h {
        for ox in 0..out_w {
            let dx = ox as f64 + 0.5 - cx_out;
            let dy = oy as f64 + 0.5 - cy_out;
            // inverse rotation
            let sx = dx * cos + dy * sin + cx_in;
            let sy = -dx * sin + dy * cos + cy_in;
            let x0 = (sx - 0.5).floor();
            let y0 = (sy - 0.5).floor();
            let fx = sx - 0.5 - x0;
            let fy = sy - 0.5 - y0;
            let x0 = x0 as i32;
            let y0 = y0 as i32;
            let p00 = sample(x0, y0);
            let p10 = sample(x0 + 1, y0);
            let p01 = sample(x0, y0 + 1);
            let p11 = sample(x0 + 1, y0 + 1);
            let dst = ((oy as usize) * (out_w as usize) + ox as usize) * 4;
            for c in 0..4 {
                let top = p00[c] * (1.0 - fx) + p10[c] * fx;
                let bottom = p01[c] * (1.0 - fx) + p11[c] * fx;
                let v = top * (1.0 - fy) + bottom * fy;
                out[dst + c] = v.round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    Ok(RgbaBuffer {
        data: out,
        width: out_w,
        height: out_h,
    })
}

fn apply_orientation(mut img: RgbaBuffer, options: &TransformOptions) -> RgbaBuffer {
    let flip_combined = if options.flip_horizontal && options.flip_vertical {
        180
    } else {
        0
    };
    let degrees = (options.rotate_deg.unwrap_or(0) + flip_combined).rem_euclid(360);
    let flip_h = options.flip_horizontal && !options.flip_vertical;
    let flip_v = options.flip_vertical && !options.flip_horizontal;

    img = match degrees {
        90 => rotate_rgba_90(&img),
        180 => rotate_rgba_180(&img),
        270 => rotate_rgba_270(&img),
        _ => img,
    };
    if flip_h || flip_v {
        img = flip_rgba(&img, flip_h, flip_v);
    }
    img
}

fn apply_normalized_blur_areas(
    img: &mut RgbaBuffer,
    areas: &[crate::types::BlurArea],
    sigma: f32,
) -> Result<(), GatewayError> {
    if areas.is_empty() {
        return Ok(());
    }
    let buf = RgbaImage::from_raw(img.width, img.height, img.data.clone())
        .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
    let blurred = blur_rgba(buf, sigma);
    let w = img.width;
    let h = img.height;
    for area in areas {
        let left =
            ((area.left * w as f64).round() as i64).clamp(0, w.saturating_sub(1) as i64) as u32;
        let top =
            ((area.top * h as f64).round() as i64).clamp(0, h.saturating_sub(1) as i64) as u32;
        let aw = ((area.width * w as f64).round() as i64).clamp(1, (w - left) as i64) as u32;
        let ah = ((area.height * h as f64).round() as i64).clamp(1, (h - top) as i64) as u32;
        for py in top..top + ah {
            let row_start = ((py as usize) * (w as usize) + (left as usize)) * 4;
            let row_len = (aw as usize) * 4;
            img.data[row_start..row_start + row_len]
                .copy_from_slice(&blurred[row_start..row_start + row_len]);
        }
    }
    Ok(())
}

fn blur_rgba(buf: RgbaImage, sigma: f32) -> Vec<u8> {
    image::DynamicImage::ImageRgba8(buf)
        .blur(sigma)
        .into_rgba8()
        .into_raw()
}

fn apply_filters(
    mut img: RgbaBuffer,
    options: &TransformOptions,
) -> Result<RgbaBuffer, GatewayError> {
    if options.grayscale {
        for px in img.data.chunks_exact_mut(4) {
            let y = (0.299 * px[0] as f64 + 0.587 * px[1] as f64 + 0.114 * px[2] as f64)
                .round()
                .clamp(0.0, 255.0) as u8;
            px[0] = y;
            px[1] = y;
            px[2] = y;
        }
    }
    if options.invert {
        for px in img.data.chunks_exact_mut(4) {
            px[0] = 255 - px[0];
            px[1] = 255 - px[1];
            px[2] = 255 - px[2];
        }
    }
    if let Some(contrast) = options.contrast.filter(|&c| (c - 1.0).abs() > f64::EPSILON) {
        let buf = RgbaImage::from_raw(img.width, img.height, img.data)
            .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
        img.data =
            image::imageops::colorops::contrast(&buf, ((contrast - 1.0) * 100.0) as f32).into_raw();
    }
    if let Some(brightness) = options.brightness.filter(|&b| b != 0) {
        let buf = RgbaImage::from_raw(img.width, img.height, img.data)
            .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
        img.data = image::imageops::colorops::brighten(&buf, brightness).into_raw();
    }

    let pre = build_pixel_pipeline(options, true);
    if let Some(pipeline) = pre {
        img.data = apply_pixel_pipeline(&img.data, img.width, img.height, &pipeline)
            .map_err(|err| GatewayError::internal(err.to_string()))?;
    }

    if let Some(sigma) = options.blur_sigma {
        let buf = RgbaImage::from_raw(img.width, img.height, img.data)
            .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
        img.data = blur_rgba(buf, sigma as f32);
    }

    if let Some(ref usm) = options.unsharp_masking {
        if !usm
            .mode
            .as_deref()
            .is_some_and(|m| m.eq_ignore_ascii_case("none"))
        {
            let sigma = if usm.weight > 0.0 { usm.weight } else { 1.0 };
            let threshold = if usm.divider > 0.0 { usm.divider } else { 1.0 };
            let buf = RgbaImage::from_raw(img.width, img.height, img.data)
                .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
            img.data = image::imageops::unsharpen(&buf, sigma as f32, threshold as i32).into_raw();
        }
    } else if let Some(sigma) = options.sharpen_sigma {
        let buf = RgbaImage::from_raw(img.width, img.height, img.data)
            .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
        img.data = image::imageops::unsharpen(&buf, sigma as f32, 1).into_raw();
    }

    apply_normalized_blur_areas(&mut img, &options.blur_areas, 2.0)?;

    if let Some(pbl) = options.progressive_blur.filter(|p| p.sigma > 0.0) {
        let buf = RgbaImage::from_raw(img.width, img.height, img.data.clone())
            .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
        let blurred = blur_rgba(buf, pbl.sigma as f32);
        img.data = blend_progressive_blur(
            &img.data,
            &blurred,
            img.width,
            img.height,
            pbl.direction,
            pbl.start,
            pbl.stop,
        )
        .map_err(|err| GatewayError::internal(err.to_string()))?;
    }

    if let Some(ref bd) = options.blur_detections {
        let dets = run_onnx_detections(&img, options)?;
        let matched: Vec<_> = dets
            .into_iter()
            .filter(|d| {
                crate::detections::matches_class_filter_with(
                    d.class_id,
                    &bd.classes,
                    &options.object_class_names,
                )
            })
            .collect();
        let areas = crate::detections::detections_to_blur_areas(&matched, img.width, img.height);
        apply_normalized_blur_areas(&mut img, &areas, bd.sigma.max(0.5) as f32)?;
    }

    if let Some(ref dd) = options.draw_detections {
        if dd.enabled {
            let dets = run_onnx_detections(&img, options)?;
            let matched: Vec<_> = dets
                .into_iter()
                .filter(|d| {
                    crate::detections::matches_class_filter_with(
                        d.class_id,
                        &dd.classes,
                        &options.object_class_names,
                    )
                })
                .collect();
            crate::detections::draw_detection_boxes_with_names(
                &mut img,
                &matched,
                options.watermark_font_path.as_deref(),
                &options.object_class_names,
            );
        }
    }

    let post = build_pixel_pipeline(options, false);
    if let Some(pipeline) = post {
        img.data = apply_pixel_pipeline(&img.data, img.width, img.height, &pipeline)
            .map_err(|err| GatewayError::internal(err.to_string()))?;
    }

    Ok(img)
}

fn build_pixel_pipeline(options: &TransformOptions, pre: bool) -> Option<PixelFilterPipeline> {
    let mut pipeline = PixelFilterPipeline::default();
    let mut has_any = false;

    if pre {
        if let Some(sat) = options
            .saturation
            .filter(|&s| (s - 1.0).abs() > f64::EPSILON)
        {
            pipeline.saturation = Some(sat);
            has_any = true;
        }
        if let Some(deg) = options.hue_rotate_deg.filter(|&d| d % 360.0 != 0.0) {
            pipeline.hue_rotate_deg = Some(deg);
            has_any = true;
        }
        if let Some(gamma) = options
            .gamma
            .filter(|&g| g > 0.0 && (g - 1.0).abs() > f64::EPSILON)
        {
            pipeline.gamma = Some(gamma);
            has_any = true;
        }
        if let Some(ref mono) = options.monochrome {
            if mono.intensity > 0.0 {
                pipeline.monochrome = Some(MonochromeParams {
                    intensity: mono.intensity,
                    color: parse_rgba_color(mono.color.as_deref(), "#b3b3b3"),
                });
                has_any = true;
            }
        }
        if let Some(ref duo) = options.duotone {
            if duo.intensity > 0.0 {
                pipeline.duotone = Some(DuotoneParams {
                    intensity: duo.intensity,
                    dark: parse_rgba_color(Some(&duo.dark), "#000000"),
                    light: parse_rgba_color(Some(&duo.light), "#ffffff"),
                });
                has_any = true;
            }
        }
        if let Some(size) = options.pixelate_size.filter(|&s| s > 1.0) {
            pipeline.pixelate_size = Some(size.round() as u32);
            has_any = true;
        }
        return has_any.then_some(pipeline);
    }

    if let Some(ref col) = options.colorize {
        if col.opacity > 0.0 {
            pipeline.colorize = Some(ColorizeParams {
                color: parse_rgba_color(Some(&col.color), "#000000"),
                opacity: col.opacity,
                keep_alpha: col.keep_alpha,
            });
            has_any = true;
        }
    }
    if let Some(ref grad) = options.gradient {
        if grad.opacity > 0.0 {
            pipeline.gradient = Some(GradientParams {
                color: parse_rgba_color(Some(&grad.color), "#000000"),
                opacity: grad.opacity,
                direction: grad.direction,
                start: grad.start,
                stop: grad.stop,
            });
            has_any = true;
        }
    }
    if let Some(depth) = options.png_bit_depth.filter(|&d| (1..8).contains(&d)) {
        pipeline.bit_depth = Some(depth);
        has_any = true;
    }

    has_any.then_some(pipeline)
}

fn apply_padding(
    img: RgbaBuffer,
    padding: PaddingOptions,
    background: Option<&str>,
) -> Result<RgbaBuffer, GatewayError> {
    let top = padding.top.round().max(0.0) as i32;
    let right = padding.right.round().max(0.0) as i32;
    let bottom = padding.bottom.round().max(0.0) as i32;
    let left = padding.left.round().max(0.0) as i32;
    let tw = img.width + (left + right) as u32;
    let th = img.height + (top + bottom) as u32;
    if tw == img.width && th == img.height {
        return Ok(img);
    }
    let bg = parse_rgba_color(background, default_background(None));
    let data = pad_or_extend_rgba(&img.data, img.width, img.height, tw, th, left, top, bg)
        .map_err(|err| GatewayError::unprocessable(err.to_string()))?;
    Ok(RgbaBuffer {
        data,
        width: tw,
        height: th,
    })
}

fn apply_watermarks(
    mut img: RgbaBuffer,
    options: &TransformOptions,
    watermark_image: Option<&[u8]>,
) -> Result<RgbaBuffer, GatewayError> {
    let wm_bytes = watermark_image.or(options.watermark_image.as_deref());
    if options.watermark_text.is_none() && wm_bytes.is_none() {
        return Ok(img);
    }

    if options.watermark_position.is_some() {
        return apply_imgproxy_watermark(img, options, wm_bytes);
    }

    if let Some(ref text) = options.watermark_text {
        let color = parse_rgba_color(Some(&options.watermark_color), "#ffffff");
        let mut overlay = render_text_watermark(
            text,
            options.watermark_font_size,
            [color.r, color.g, color.b, color.a],
            options.watermark_opacity,
            options.watermark_font_path.as_deref(),
        );
        overlay = fit_overlay_inside(overlay, img.width, img.height)?;
        let left = anchor_offset(options.watermark_x, img.width, overlay.width);
        let top = anchor_offset(options.watermark_y, img.height, overlay.height);
        composite_over(
            &mut img.data,
            img.width,
            img.height,
            &overlay.data,
            overlay.width,
            overlay.height,
            left,
            top,
            options.watermark_opacity,
        );
    }

    if let Some(bytes) = wm_bytes {
        let decoded = decode_image(bytes, None, 0)?;
        let mut overlay = RgbaBuffer {
            data: decoded.rgba,
            width: decoded.width,
            height: decoded.height,
        };
        if options.watermark_image_width.is_some() || options.watermark_image_height.is_some() {
            let max_w = options.watermark_image_width.unwrap_or(img.width);
            let max_h = options.watermark_image_height.unwrap_or(img.height);
            overlay = resize_inside(overlay, max_w, max_h)?;
        }
        overlay = fit_overlay_inside(overlay, img.width, img.height)?;
        let left = anchor_offset(options.watermark_x, img.width, overlay.width);
        let top = anchor_offset(options.watermark_y, img.height, overlay.height);
        composite_over(
            &mut img.data,
            img.width,
            img.height,
            &overlay.data,
            overlay.width,
            overlay.height,
            left,
            top,
            options.watermark_opacity,
        );
    }

    Ok(img)
}

fn apply_imgproxy_watermark(
    mut img: RgbaBuffer,
    options: &TransformOptions,
    wm_bytes: Option<&[u8]>,
) -> Result<RgbaBuffer, GatewayError> {
    let mut overlay = if let Some(ref text) = options.watermark_text {
        let color = parse_rgba_color(Some(&options.watermark_color), "#000000");
        if options.watermark_is_markup {
            render_rich_text_watermark(
                text,
                options.watermark_font_size,
                [color.r, color.g, color.b, color.a],
                1.0,
                options.watermark_font_path.as_deref(),
            )
        } else {
            render_text_watermark(
                text,
                options.watermark_font_size,
                [color.r, color.g, color.b, color.a],
                1.0,
                options.watermark_font_path.as_deref(),
            )
        }
    } else if let Some(bytes) = wm_bytes {
        let decoded = decode_image(bytes, None, 0)?;
        RgbaBuffer {
            data: decoded.rgba,
            width: decoded.width,
            height: decoded.height,
        }
    } else {
        return Ok(img);
    };

    if let Some(scale) = options.watermark_scale.filter(|&s| s > 0.0) {
        let max_w = ((img.width as f64 * scale).round() as u32).max(1);
        let max_h = ((img.height as f64 * scale).round() as u32).max(1);
        overlay = resize_inside(overlay, max_w, max_h)?;
    } else if options.watermark_width.is_some() || options.watermark_height.is_some() {
        let max_w = options.watermark_width.unwrap_or(img.width);
        let max_h = options.watermark_height.unwrap_or(img.height);
        overlay = resize_inside(overlay, max_w, max_h)?;
    } else {
        overlay = fit_overlay_inside(overlay, img.width, img.height)?;
    }

    if let Some(rot) = options.watermark_rotate {
        let normalized = rot.rem_euclid(360.0);
        let rounded = normalized.round() as i32;
        overlay = if (normalized - rounded as f64).abs() < 0.01 && rounded % 90 == 0 {
            match rounded.rem_euclid(360) {
                90 => rotate_rgba_90(&overlay),
                180 => rotate_rgba_180(&overlay),
                270 => rotate_rgba_270(&overlay),
                _ => overlay,
            }
        } else {
            rotate_rgba_arbitrary(&overlay, normalized)?
        };
    }

    let position = options.watermark_position.unwrap_or(GravityType::Ce);
    let ox = options.watermark_offset_x.unwrap_or(0.0);
    let oy = options.watermark_offset_y.unwrap_or(0.0);
    let opacity = options.watermark_opacity.clamp(0.0, 1.0);

    if let Some(sigma) = options.watermark_shadow.filter(|&s| s > 0.0) {
        let mut shadow_data = create_shadow_rgba(&overlay.data, opacity);
        if let Some(buf) = RgbaImage::from_raw(overlay.width, overlay.height, shadow_data.clone()) {
            shadow_data = blur_rgba(buf, sigma.min(8.0) as f32);
        }
        let shadow_rect = gravity_rect(
            img.width,
            img.height,
            overlay.width,
            overlay.height,
            Some(&Gravity {
                kind: position,
                x: Some(ox),
                y: Some(oy),
                classes: Vec::new(),
                weights: Vec::new(),
            }),
        );
        composite_over(
            &mut img.data,
            img.width,
            img.height,
            &shadow_data,
            overlay.width,
            overlay.height,
            shadow_rect.x as i32,
            shadow_rect.y as i32,
            0.35 * opacity,
        );
    }

    if position == GravityType::Re || position == GravityType::Ch {
        composite_tiled(
            &mut img.data,
            img.width,
            img.height,
            &overlay.data,
            overlay.width,
            overlay.height,
            opacity,
        );
        return Ok(img);
    }

    let rect = gravity_rect(
        img.width,
        img.height,
        overlay.width,
        overlay.height,
        Some(&Gravity {
            kind: position,
            x: Some(ox),
            y: Some(oy),
            classes: Vec::new(),
            weights: Vec::new(),
        }),
    );
    composite_over(
        &mut img.data,
        img.width,
        img.height,
        &overlay.data,
        overlay.width,
        overlay.height,
        rect.x as i32,
        rect.y as i32,
        opacity,
    );

    Ok(img)
}

fn resize_inside(img: RgbaBuffer, max_w: u32, max_h: u32) -> Result<RgbaBuffer, GatewayError> {
    if max_w == 0 || max_h == 0 {
        return Ok(img);
    }
    let scale = (max_w as f64 / img.width as f64).min(max_h as f64 / img.height as f64);
    if scale >= 1.0 && img.width <= max_w && img.height <= max_h {
        return Ok(img);
    }
    let w = ((img.width as f64 * scale).round() as u32).max(1);
    let h = ((img.height as f64 * scale).round() as u32).max(1);
    resize_rgba(&img, w, h, ResizeFilter::Lanczos3)
}

fn fit_overlay_inside(
    overlay: RgbaBuffer,
    base_w: u32,
    base_h: u32,
) -> Result<RgbaBuffer, GatewayError> {
    if overlay.width <= base_w && overlay.height <= base_h {
        return Ok(overlay);
    }
    resize_inside(overlay, base_w, base_h)
}

fn flatten_rgba(mut img: RgbaBuffer, bg_str: Option<&str>) -> Result<RgbaBuffer, GatewayError> {
    let bg = parse_rgba_color(bg_str, "#ffffff");
    let pipeline = PixelFilterPipeline {
        flatten_bg: Some(bg),
        ..Default::default()
    };
    img.data = apply_pixel_pipeline(&img.data, img.width, img.height, &pipeline)
        .map_err(|err| GatewayError::internal(err.to_string()))?;
    Ok(img)
}

fn rgba_to_cmyk(rgba: &[u8]) -> Vec<u8> {
    let mut cmyk = Vec::with_capacity((rgba.len() / 4) * 4);
    for px in rgba.chunks_exact(4) {
        let r = px[0] as f64 / 255.0;
        let g = px[1] as f64 / 255.0;
        let b = px[2] as f64 / 255.0;
        let k = 1.0 - r.max(g).max(b);
        let (c, m, y) = if k >= 1.0 {
            (0.0, 0.0, 0.0)
        } else {
            (
                (1.0 - r - k) / (1.0 - k),
                (1.0 - g - k) / (1.0 - k),
                (1.0 - b - k) / (1.0 - k),
            )
        };
        cmyk.push((c.clamp(0.0, 1.0) * 255.0).round() as u8);
        cmyk.push((m.clamp(0.0, 1.0) * 255.0).round() as u8);
        cmyk.push((y.clamp(0.0, 1.0) * 255.0).round() as u8);
        cmyk.push((k.clamp(0.0, 1.0) * 255.0).round() as u8);
    }
    cmyk
}

fn rgba_to_rgb(rgba: &[u8]) -> Vec<u8> {
    let mut rgb = Vec::with_capacity((rgba.len() / 4) * 3);
    for px in rgba.chunks_exact(4) {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
    }
    rgb
}

fn resolve_quality_and_budget(
    options: &TransformOptions,
    format: TargetFormat,
) -> (u8, Option<usize>) {
    let quality = options
        .quality_explicit
        .or_else(|| options.format_quality.get(&format).copied())
        .unwrap_or(options.quality)
        .clamp(1, 100);
    let target_bytes = options.max_bytes.or_else(|| {
        options
            .auto_quality
            .as_ref()
            .filter(|aq| aq.method == "size" && aq.target > 0.0)
            .map(|aq| aq.target.round() as usize)
    });
    (quality, target_bytes)
}

fn dssim_against_encoded(
    reference: &crate::dssim::DssimReference,
    original: &RgbaBuffer,
    encoded: &[u8],
) -> Result<f64, GatewayError> {
    let decoded = decode_image(encoded, None, 0)?;
    if decoded.width == original.width
        && decoded.height == original.height
        && decoded.rgba == original.data
    {
        return Ok(0.0);
    }
    let decoded = RgbaBuffer {
        data: decoded.rgba,
        width: decoded.width,
        height: decoded.height,
    };
    reference
        .compare(&decoded)
        .map_err(|err| GatewayError::internal(format!("DSSIM comparison failed: {err}")))
}

/// Finds the smallest integer quality in [min_q, max_q] whose metric is at or
/// below `limit`. Uses a bounded binary search (at most ceil(log2(range)) + 1
/// encodes, independent of the five-point legacy stepping) and always honors
/// the exact upper bound even when it is not aligned to five points.
fn search_min_quality<F>(
    min_q: u8,
    max_q: u8,
    limit: f64,
    mut encode_and_measure: F,
) -> Result<ProcessedImage, GatewayError>
where
    F: FnMut(u8) -> Result<(ProcessedImage, f64), GatewayError>,
{
    let (min_output, min_metric) = encode_and_measure(min_q)?;
    if min_metric <= limit || min_q >= max_q {
        return Ok(min_output);
    }

    let mut best: Option<ProcessedImage> = None;
    let mut max_output: Option<ProcessedImage> = None;
    let mut lo = min_q.saturating_add(1);
    let mut hi = max_q;
    while lo <= hi {
        let mid = lo + (hi - lo) / 2;
        let (output, metric) = encode_and_measure(mid)?;
        if metric <= limit {
            best = Some(output);
            hi = mid.saturating_sub(1);
        } else {
            if mid == max_q {
                max_output = Some(output);
            }
            lo = mid.saturating_add(1);
        }
    }
    if let Some(output) = best {
        return Ok(output);
    }
    if let Some(output) = max_output {
        return Ok(output);
    }
    let (output, _) = encode_and_measure(max_q)?;
    Ok(output)
}

fn encode_with_dssim_autoquality(
    img: &RgbaBuffer,
    options: &TransformOptions,
    format: TargetFormat,
    aq: &AutoQualityOptions,
) -> Result<ProcessedImage, GatewayError> {
    if options.max_bytes.is_some() {
        return Err(GatewayError::unprocessable(
            "max_bytes cannot be combined with autoquality:dssim/ml; choose a single output budget",
        ));
    }
    if !format.supports_lossy_quality() {
        return Err(GatewayError::unprocessable(format!(
            "autoquality:{} is not supported for format {} without lossy quality control",
            aq.method,
            format.as_str()
        )));
    }
    let min_q = aq.min.clamp(1.0, 100.0).round() as u8;
    let max_q = aq.max.clamp(min_q as f64, 100.0).round() as u8;
    let limit = (aq.target.max(0.0) + aq.allowed_error.max(0.0)).max(0.0);
    let reference = crate::dssim::DssimReference::prepare_with_max_dimension(
        img,
        options.autoquality_dssim_max_dimension,
    )
    .map_err(|err| GatewayError::internal(format!("DSSIM preparation failed: {err}")))?;
    search_min_quality(min_q, max_q, limit, |q| {
        let output = encode_format(img, options, format, q)?;
        let dssim = dssim_against_encoded(&reference, img, &output.bytes)?;
        Ok((output, dssim))
    })
}

fn encode_animated_webp_with_budget(
    frames: &[crate::animation::AnimationFrame],
    options: &TransformOptions,
    loop_count: u32,
) -> Result<Vec<u8>, GatewayError> {
    let (quality, target_bytes) = resolve_quality_and_budget(options, TargetFormat::Webp);
    let mut current_q = quality;
    let config = crate::metadata::build_webp_config(current_q, options.webp_options.as_ref())?;
    let mut bytes = crate::animation::encode_animated_webp(frames, &config, loop_count)?;
    if let Some(target) = target_bytes.filter(|&t| t > 0) {
        while bytes.len() > target && current_q > 10 {
            current_q = current_q.saturating_sub(5).max(10);
            let cfg = crate::metadata::build_webp_config(current_q, options.webp_options.as_ref())?;
            bytes = crate::animation::encode_animated_webp(frames, &cfg, loop_count)?;
        }
    }
    Ok(bytes)
}

fn encode_image(
    img: &RgbaBuffer,
    options: &TransformOptions,
    source_format: &str,
) -> Result<ProcessedImage, GatewayError> {
    let format = options
        .format
        .unwrap_or_else(|| default_output_format(source_format));
    if let Some(aq) = options.auto_quality.as_ref() {
        if matches!(aq.method.as_str(), "dssim" | "ml") {
            return encode_with_dssim_autoquality(img, options, format, aq);
        }
    }
    let (quality, target_bytes) = resolve_quality_and_budget(options, format);

    if let Some(target) = target_bytes.filter(|&t| t > 0) {
        let mut current_q = quality;
        let mut output = encode_format(img, options, format, current_q)?;
        while output.bytes.len() > target && current_q > 10 {
            current_q = current_q.saturating_sub(5).max(10);
            output = encode_format(img, options, format, current_q)?;
        }
        return Ok(output);
    }

    encode_format(img, options, format, quality)
}

fn encode_format(
    img: &RgbaBuffer,
    options: &TransformOptions,
    format: TargetFormat,
    quality: u8,
) -> Result<ProcessedImage, GatewayError> {
    let cmyk_requested = options
        .color_profile
        .as_deref()
        .is_some_and(|profile| profile.trim().eq_ignore_ascii_case("cmyk"));
    if cmyk_requested && format != TargetFormat::Jpeg {
        return Err(GatewayError::unprocessable(
            "cp:cmyk is only supported for JPEG output",
        ));
    }
    let mut out = Vec::new();
    match format {
        TargetFormat::Webp => {
            let enc = webp::Encoder::from_rgba(&img.data, img.width, img.height);
            if options.webp_options.is_some() {
                let config =
                    crate::metadata::build_webp_config(quality, options.webp_options.as_ref())?;
                let mem = enc.encode_advanced(&config).map_err(|err| {
                    GatewayError::internal(format!("WebP encode failed: {err:?}"))
                })?;
                out.extend_from_slice(&mem);
            } else {
                let mem = enc.encode(quality as f32);
                out.extend_from_slice(&mem);
            }
        }
        TargetFormat::Jpeg => {
            let flat = flatten_rgba(img.clone(), options.background.as_deref())?;
            if cmyk_requested {
                let cmyk = rgba_to_cmyk(&flat.data);
                let mut encoder = jpeg_encoder::Encoder::new(&mut out, quality);
                if let Some(jpeg_opts) = options.jpeg_options {
                    if jpeg_opts.progressive {
                        encoder.set_progressive(true);
                    }
                    if jpeg_opts.no_subsample {
                        encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::F_1_1);
                    }
                    if jpeg_opts.optimize_scans {
                        encoder.set_optimized_huffman_tables(true);
                    }
                }
                encoder
                    .encode(
                        &cmyk,
                        flat.width as u16,
                        flat.height as u16,
                        jpeg_encoder::ColorType::Cmyk,
                    )
                    .map_err(|err| {
                        GatewayError::internal(format!("CMYK JPEG encode failed: {err}"))
                    })?;
                return Ok(ProcessedImage {
                    bytes: out,
                    content_type: format.content_type(),
                });
            }
            let rgb = rgba_to_rgb(&flat.data);
            let use_custom = options.jpeg_options.is_some_and(|j| {
                j.progressive
                    || j.no_subsample
                    || j.optimize_scans
                    || j.trellis_quant
                    || j.quant_table != 0
            });
            if use_custom {
                let jpeg_opts = options.jpeg_options.unwrap_or_default();
                out = crate::metadata::encode_jpeg_with_options(
                    &rgb,
                    flat.width,
                    flat.height,
                    quality,
                    &jpeg_opts,
                )?;
            } else {
                JpegEncoder::new_with_quality(&mut out, quality)
                    .write_image(&rgb, flat.width, flat.height, ExtendedColorType::Rgb8)
                    .map_err(|err| GatewayError::internal(err.to_string()))?;
            }
        }
        TargetFormat::Avif => {
            AvifEncoder::new_with_speed_quality(&mut out, 6, quality)
                .write_image(&img.data, img.width, img.height, ExtendedColorType::Rgba8)
                .map_err(|err| GatewayError::internal(err.to_string()))?;
        }
        TargetFormat::Png => {
            let interlaced = options.png_options.is_some_and(|p| p.interlaced);
            let should_quantize = options
                .png_options
                .is_some_and(|p| p.quantize || p.quantization_colors.is_some());
            if should_quantize {
                let colors = options
                    .png_options
                    .and_then(|p| p.quantization_colors)
                    .unwrap_or(256)
                    .clamp(2, 256) as usize;
                let (rgb_palette, alpha_palette, indexed) = quantize_rgba_for_png(img, colors);
                let encoded_res = if interlaced {
                    crate::metadata::encode_adam7_png(
                        img,
                        Some(crate::metadata::IndexedPngPalette {
                            indices: &indexed,
                            palette_rgb: &rgb_palette,
                            alpha_trns: alpha_palette.as_deref(),
                        }),
                    )
                } else {
                    encode_indexed_png(
                        img.width,
                        img.height,
                        &rgb_palette,
                        alpha_palette.as_deref(),
                        &indexed,
                    )
                };
                if let Ok(quantized) = encoded_res {
                    return Ok(ProcessedImage {
                        bytes: quantized,
                        content_type: format.content_type(),
                    });
                }
            }
            if interlaced {
                out = crate::metadata::encode_adam7_png(img, None)?;
            } else {
                PngEncoder::new(&mut out)
                    .write_image(&img.data, img.width, img.height, ExtendedColorType::Rgba8)
                    .map_err(|err| GatewayError::internal(err.to_string()))?;
            }
        }
        TargetFormat::Gif => {
            let rgba_img = RgbaImage::from_raw(img.width, img.height, img.data.clone())
                .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
            let mut encoder = GifEncoder::new(&mut out);
            encoder
                .encode_frame(GifFrame::new(rgba_img))
                .map_err(|err| GatewayError::internal(err.to_string()))?;
        }
        TargetFormat::Bmp => {
            let flat = flatten_rgba(img.clone(), options.background.as_deref())?;
            let rgb = rgba_to_rgb(&flat.data);
            image::codecs::bmp::BmpEncoder::new(&mut out)
                .write_image(&rgb, flat.width, flat.height, ExtendedColorType::Rgb8)
                .map_err(|err| GatewayError::internal(err.to_string()))?;
        }
        TargetFormat::Tiff => {
            let flat = flatten_rgba(img.clone(), options.background.as_deref())?;
            let rgb = rgba_to_rgb(&flat.data);
            image::codecs::tiff::TiffEncoder::new(Cursor::new(&mut out))
                .write_image(&rgb, flat.width, flat.height, ExtendedColorType::Rgb8)
                .map_err(|err| GatewayError::internal(err.to_string()))?;
        }
        TargetFormat::Ico => {
            image::codecs::ico::IcoEncoder::new(&mut out)
                .write_image(&img.data, img.width, img.height, ExtendedColorType::Rgba8)
                .map_err(|err| GatewayError::internal(err.to_string()))?;
        }
        TargetFormat::Heic => {
            let has_alpha = img.data.chunks_exact(4).any(|px| px[3] < 255);
            let pixels: Vec<u16> = img.data.iter().map(|&b| u16::from(b)).collect();
            let heif = heifer::Image::new(img.width, img.height, 8, has_alpha, pixels);
            let encode_options = heifer::EncodeOptions::new().with_quality(quality);
            out = heifer::encode(&heif, &encode_options)
                .map_err(|err| GatewayError::internal(format!("HEIC encode failed: {err}")))?;
        }
        TargetFormat::Jxl => {
            out = encode_jxl_via_cjxl(img, quality, &options.jxl_encoder_path)?;
        }
    }

    Ok(ProcessedImage {
        bytes: out,
        content_type: format.content_type(),
    })
}

pub(crate) fn encode_jxl_png_via_cjxl(
    png: &[u8],
    quality: u8,
    encoder_path: &str,
) -> Result<Vec<u8>, GatewayError> {
    let dir = tempfile::tempdir()
        .map_err(|err| GatewayError::internal(format!("JXL temp dir failed: {err}")))?;
    let input_path = dir.path().join("input.png");
    let output_path = dir.path().join("output.jxl");
    std::fs::write(&input_path, png)
        .map_err(|err| GatewayError::internal(format!("JXL input write failed: {err}")))?;
    let binary = if encoder_path.trim().is_empty() {
        "cjxl"
    } else {
        encoder_path.trim()
    };
    let output = std::process::Command::new(binary)
        .arg(&input_path)
        .arg(&output_path)
        .arg("-q")
        .arg(quality.to_string())
        .output();
    let output = match output {
        Ok(output) => output,
        Err(err) => {
            return Err(GatewayError::unprocessable(format!(
                "JXL encoding requires cjxl (IMGPROXY_JXL_ENCODER_PATH): {err}"
            )));
        }
    };
    if !output.status.success() {
        return Err(GatewayError::unprocessable(format!(
            "cjxl failed to encode JXL: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    std::fs::read(&output_path)
        .map_err(|err| GatewayError::internal(format!("JXL output read failed: {err}")))
}

fn encode_jxl_via_cjxl(
    img: &RgbaBuffer,
    quality: u8,
    encoder_path: &str,
) -> Result<Vec<u8>, GatewayError> {
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(&img.data, img.width, img.height, ExtendedColorType::Rgba8)
        .map_err(|err| GatewayError::internal(err.to_string()))?;
    encode_jxl_png_via_cjxl(&png, quality, encoder_path)
}

fn quantize_rgba_for_png(img: &RgbaBuffer, colors: usize) -> (Vec<u8>, Option<Vec<u8>>, Vec<u8>) {
    let pixels: Vec<exoquant::Color> = img
        .data
        .chunks_exact(4)
        .map(|px| exoquant::Color::new(px[0], px[1], px[2], px[3]))
        .collect();
    let (palette, indexed) = exoquant::convert_to_indexed(
        &pixels,
        img.width as usize,
        colors,
        &exoquant::optimizer::KMeans,
        &exoquant::ditherer::FloydSteinberg::new(),
    );

    let mut rgb_palette = Vec::with_capacity(palette.len() * 3);
    let mut alpha_palette = Vec::with_capacity(palette.len());
    let mut has_trns = false;
    for c in &palette {
        rgb_palette.push(c.r);
        rgb_palette.push(c.g);
        rgb_palette.push(c.b);
        alpha_palette.push(c.a);
        if c.a < 255 {
            has_trns = true;
        }
    }

    (rgb_palette, has_trns.then_some(alpha_palette), indexed)
}

fn encode_indexed_png(
    width: u32,
    height: u32,
    rgb_palette: &[u8],
    alpha_palette: Option<&[u8]>,
    indexed: &[u8],
) -> Result<Vec<u8>, GatewayError> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Indexed);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_palette(rgb_palette);
        if let Some(trns) = alpha_palette {
            encoder.set_trns(trns);
        }
        let mut writer = encoder
            .write_header()
            .map_err(|err| GatewayError::internal(err.to_string()))?;
        writer
            .write_image_data(indexed)
            .map_err(|err| GatewayError::internal(err.to_string()))?;
    }
    Ok(out)
}

pub fn default_background(format: Option<TargetFormat>) -> &'static str {
    if format.is_none_or(|f| f.supports_alpha()) {
        "#00000000"
    } else {
        "#ffffff"
    }
}

pub fn parse_rgba_color(value: Option<&str>, fallback: &str) -> RgbaColor {
    let normalized = value
        .map(|v| v.trim().to_ascii_lowercase())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| fallback.to_ascii_lowercase());

    if normalized == "transparent" {
        return RgbaColor {
            r: 0,
            g: 0,
            b: 0,
            a: 0,
        };
    }

    let hex = normalized.strip_prefix('#').unwrap_or(&normalized);
    if hex.len() == 3 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        let bytes = hex.as_bytes();
        let expand = |b: u8| {
            let n = u8::from_str_radix(std::str::from_utf8(&[b]).unwrap(), 16).unwrap_or(0);
            n * 17
        };
        return RgbaColor {
            r: expand(bytes[0]),
            g: expand(bytes[1]),
            b: expand(bytes[2]),
            a: 255,
        };
    }
    if hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        if let Ok(decoded) = hex::decode(hex) {
            return RgbaColor {
                r: decoded[0],
                g: decoded[1],
                b: decoded[2],
                a: 255,
            };
        }
    }
    if hex.len() == 8 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        if let Ok(decoded) = hex::decode(hex) {
            return RgbaColor {
                r: decoded[0],
                g: decoded[1],
                b: decoded[2],
                a: decoded[3],
            };
        }
    }

    if let Some(inner) = normalized
        .strip_prefix("rgb(")
        .or_else(|| normalized.strip_prefix("rgba("))
        .and_then(|s| s.strip_suffix(')'))
    {
        let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
        if parts.len() >= 3 {
            if let (Ok(r), Ok(g), Ok(b)) = (
                parts[0].parse::<i32>(),
                parts[1].parse::<i32>(),
                parts[2].parse::<i32>(),
            ) {
                let a = parts
                    .get(3)
                    .and_then(|s| s.parse::<f64>().ok())
                    .map(|af| (af * 255.0).round().clamp(0.0, 255.0) as u8)
                    .unwrap_or(255);
                return RgbaColor {
                    r: r.clamp(0, 255) as u8,
                    g: g.clamp(0, 255) as u8,
                    b: b.clamp(0, 255) as u8,
                    a,
                };
            }
        }
    }

    match normalized.as_str() {
        "white" => return parse_rgba_color(Some("#ffffff"), "#ffffff"),
        "black" => return parse_rgba_color(Some("#000000"), "#ffffff"),
        "red" => return parse_rgba_color(Some("#ff0000"), "#ffffff"),
        "green" => return parse_rgba_color(Some("#00ff00"), "#ffffff"),
        "blue" => return parse_rgba_color(Some("#0000ff"), "#ffffff"),
        _ => {}
    }

    if fallback != "#ffffff" {
        return parse_rgba_color(Some(fallback), "#ffffff");
    }
    RgbaColor {
        r: 255,
        g: 255,
        b: 255,
        a: 255,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::codecs::png::PngEncoder;
    use image::{ExtendedColorType, ImageEncoder};

    fn make_png_bomb_header(width: u32, height: u32) -> Vec<u8> {
        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(&[255, 0, 0, 255], 1, 1, ExtendedColorType::Rgba8)
            .expect("encode base png");
        png[16..20].copy_from_slice(&width.to_be_bytes());
        png[20..24].copy_from_slice(&height.to_be_bytes());
        let crc = crc32fast::hash(&png[12..29]);
        png[29..33].copy_from_slice(&crc.to_be_bytes());
        png
    }

    #[test]
    fn rejects_png_decompression_bomb_before_allocating() {
        let bomb = make_png_bomb_header(50_000, 50_000);
        let err = decode_image(&bomb, None, 0).unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[test]
    fn detects_heic_heif_and_avif_ftyp_brands() {
        assert_eq!(
            detect_heif_or_avif_format(b"\0\0\0\x18ftypavif"),
            Some("avif")
        );
        assert_eq!(
            detect_heif_or_avif_format(b"\0\0\0\x18ftypheic"),
            Some("heic")
        );
        assert_eq!(
            detect_heif_or_avif_format(b"\0\0\0\x18ftypmif1"),
            Some("heif")
        );
        assert_eq!(detect_heif_or_avif_format(b"\x89PNG\r\n\x1a\n"), None);
    }

    #[test]
    fn encodes_static_gif_output() {
        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(&[255, 0, 0, 255], 1, 1, ExtendedColorType::Rgba8)
            .expect("encode png");
        let options = TransformOptions {
            format: Some(TargetFormat::Gif),
            ..Default::default()
        };
        let out = process_image(&png, &options, None).expect("encode gif");
        assert_eq!(out.content_type, "image/gif");
        assert!(out.bytes.starts_with(b"GIF8"));
    }

    #[test]
    fn autoquality_search_honors_exact_threshold_and_allowed_error() {
        let encode = |q: u8| {
            let metric = (73 - q) as f64 / 73.0;
            Ok((
                ProcessedImage {
                    bytes: vec![q],
                    content_type: "image/jpeg",
                },
                metric,
            ))
        };
        let out = search_min_quality(10, 73, 0.5, encode).expect("search");
        assert_eq!(out.bytes, vec![37]);
        let out = search_min_quality(10, 73, 0.5 + 0.1, encode).expect("search allowed");
        assert_eq!(out.bytes, vec![30]);
        let out = search_min_quality(10, 73, 0.9, encode).expect("search min");
        assert_eq!(out.bytes, vec![10]);
    }

    #[test]
    fn autoquality_search_returns_exact_max_when_target_unreachable() {
        let mut calls = Vec::new();
        let out = search_min_quality(10, 73, -1.0, |q| {
            calls.push(q);
            Ok((
                ProcessedImage {
                    bytes: vec![q],
                    content_type: "image/jpeg",
                },
                (73 - q) as f64 / 73.0,
            ))
        })
        .expect("search");
        assert_eq!(out.bytes, vec![73]);
        assert!(calls.len() <= 9, "search should be bounded: {calls:?}");
        assert!(calls.contains(&73));
        let out = search_min_quality(10, 73, 0.0, |q| {
            Ok((
                ProcessedImage {
                    bytes: vec![q],
                    content_type: "image/jpeg",
                },
                if q == 73 { 0.0 } else { 0.5 },
            ))
        })
        .expect("search max aligned");
        assert_eq!(out.bytes, vec![73]);
    }
}
