#![allow(unused_imports)]
mod decode;
mod encode;
mod filters;
mod geometry;

pub(crate) use decode::*;
pub use decode::{
    decode_image, extract_exif_metadata_with, DecodedImage, MAX_IMAGE_HEIGHT, MAX_IMAGE_PIXELS,
    MAX_IMAGE_WIDTH, MAX_PAYLOAD_BYTES,
};
pub(crate) use encode::*;
pub(crate) use filters::*;
pub(crate) use geometry::*;
pub use geometry::{crop_rgba, gravity_rect, resize_rgba};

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
        extract_c2pa_payload(input).map(|(_, data)| {
            if data.len() >= 8 && &data[4..8] == b"jumb" {
                supacloud_image_core::c2pa::append_c2pa_transform_action(&data, "c2pa.resized")
                    .unwrap_or(data)
            } else {
                data
            }
        })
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

pub(crate) fn transform_rgba_frame(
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
