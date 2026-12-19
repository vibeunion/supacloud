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

pub(super) fn rgba_to_cmyk(rgba: &[u8]) -> Vec<u8> {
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

pub(super) fn rgba_to_rgb(rgba: &[u8]) -> Vec<u8> {
    let mut rgb = Vec::with_capacity((rgba.len() / 4) * 3);
    for px in rgba.chunks_exact(4) {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
    }
    rgb
}

pub(super) fn resolve_quality_and_budget(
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

pub(super) fn dssim_against_encoded(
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
pub(super) fn search_min_quality<F>(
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

pub(super) fn encode_with_dssim_autoquality(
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

pub(super) fn encode_animated_webp_with_budget(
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

pub(super) fn encode_image(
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

pub(super) fn encode_format(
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

pub(super) fn encode_jxl_via_cjxl(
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

pub(super) fn quantize_rgba_for_png(
    img: &RgbaBuffer,
    colors: usize,
) -> (Vec<u8>, Option<Vec<u8>>, Vec<u8>) {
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

pub(super) fn encode_indexed_png(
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
