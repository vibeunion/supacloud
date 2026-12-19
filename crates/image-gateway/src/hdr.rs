//! 16-bit / HDR end-to-end processing path for `preserve_hdr` (and `ph:1`).
//!
//! - Decodes 16-bit PNG, AVIF/HEIC HDR (via heifer's linear HDR decoder), and
//!   falls back to the regular 8-bit decoder for SDR sources.
//! - Interpolates linear-light RGB (and alpha) at float precision for resize.
//! - Encodes 16-bit PNG, HDR HEIC/AVIF gain-map images (heifer), and JXL (via
//!   the external `cjxl` encoder on 16-bit PNG input).

use std::io::Cursor;

use crate::engine::{decode_image, encode_jxl_png_via_cjxl, MAX_IMAGE_HEIGHT, MAX_IMAGE_WIDTH};
use crate::error::GatewayError;
use crate::metadata::{apply_output_metadata, resolve_output_metadata, OutputMetadata};
use crate::types::{ProcessedImage, ResizeType, TargetFormat, TransformOptions};

const MAX_HDR_PIXELS: usize = 16_000_000;

fn validate_hdr_dims(width: u32, height: u32, max_pixels: usize) -> Result<usize, GatewayError> {
    if width == 0 || height == 0 || width > MAX_IMAGE_WIDTH || height > MAX_IMAGE_HEIGHT {
        return Err(GatewayError::unprocessable(format!(
            "HDR dimensions {width}x{height} exceed limits {MAX_IMAGE_WIDTH}x{MAX_IMAGE_HEIGHT}"
        )));
    }
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| GatewayError::unprocessable("HDR image dimensions overflow"))?;
    if pixels > max_pixels {
        return Err(GatewayError::unprocessable(format!(
            "HDR image pixel count {pixels} exceeds limit {max_pixels}"
        )));
    }
    Ok(pixels)
}

struct HdrBuffer {
    width: u32,
    height: u32,
    bit_depth: u8,
    headroom: f32,
    /// Linear-light RGB, 3 f32 per pixel.
    rgb: Vec<f32>,
    alpha: Option<Vec<u16>>,
}

fn srgb8_to_linear(v: u8) -> f32 {
    let s = v as f64 / 255.0;
    let linear = if s <= 0.04045 {
        s / 12.92
    } else {
        ((s + 0.055) / 1.055).powf(2.4)
    };
    linear as f32
}

fn srgb16_to_linear(v: u16) -> f32 {
    let s = v as f64 / 65535.0;
    let linear = if s <= 0.04045 {
        s / 12.92
    } else {
        ((s + 0.055) / 1.055).powf(2.4)
    };
    linear as f32
}

fn linear_to_srgb16(v: f32) -> u16 {
    let l = v.clamp(0.0, 1.0) as f64;
    let s = if l <= 0.0031308 {
        l * 12.92
    } else {
        1.055 * l.powf(1.0 / 2.4) - 0.055
    };
    (s.clamp(0.0, 1.0) * 65535.0).round() as u16
}

fn decode_png16(input: &[u8], max_pixels: usize) -> Result<Option<HdrBuffer>, GatewayError> {
    let decoder = png::Decoder::new(Cursor::new(input));
    let mut reader = decoder
        .read_info()
        .map_err(|err| GatewayError::bad_request(format!("Invalid PNG: {err}")))?;
    let header_w = reader.info().width;
    let header_h = reader.info().height;
    let header_pixels = validate_hdr_dims(header_w, header_h, max_pixels)?;
    let buffer_size = reader
        .output_buffer_size()
        .ok_or_else(|| GatewayError::unprocessable("16-bit PNG decoded buffer size overflow"))?;
    if buffer_size > header_pixels.saturating_mul(8).saturating_mul(2) {
        return Err(GatewayError::unprocessable(
            "16-bit PNG decoded buffer exceeds HDR size limit",
        ));
    }
    let mut buf = vec![0u8; buffer_size];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|err| GatewayError::bad_request(format!("Invalid PNG: {err}")))?;
    if info.bit_depth != png::BitDepth::Sixteen {
        return Ok(None);
    }
    let width = info.width;
    let height = info.height;
    if width == 0 || height == 0 {
        return Ok(None);
    }
    let channels = info.color_type.samples();
    let bytes = &buf[..info.buffer_size()];
    let pixel_count = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| GatewayError::unprocessable("Image dimensions overflow"))?;
    if bytes.len() < pixel_count * channels * 2 {
        return Err(GatewayError::bad_request("Truncated 16-bit PNG frame"));
    }
    let sample = |idx: usize| -> u16 {
        let off = idx * 2;
        u16::from_be_bytes([bytes[off], bytes[off + 1]])
    };
    let mut rgb = Vec::with_capacity(pixel_count * 3);
    let mut alpha = vec![65535u16; pixel_count];
    let mut has_alpha = false;
    for (idx, alpha_slot) in alpha.iter_mut().enumerate() {
        let base = idx * channels;
        let (r, g, b, a) = match info.color_type {
            png::ColorType::Rgb => (sample(base), sample(base + 1), sample(base + 2), 65535),
            png::ColorType::Rgba => {
                has_alpha = true;
                (
                    sample(base),
                    sample(base + 1),
                    sample(base + 2),
                    sample(base + 3),
                )
            }
            png::ColorType::Grayscale => {
                let v = sample(base);
                (v, v, v, 65535)
            }
            png::ColorType::GrayscaleAlpha => {
                has_alpha = true;
                let v = sample(base);
                (v, v, v, sample(base + 1))
            }
            png::ColorType::Indexed => return Ok(None),
        };
        rgb.push(srgb16_to_linear(r));
        rgb.push(srgb16_to_linear(g));
        rgb.push(srgb16_to_linear(b));
        *alpha_slot = a;
    }
    Ok(Some(HdrBuffer {
        width,
        height,
        bit_depth: 16,
        headroom: 1.0,
        rgb,
        alpha: has_alpha.then_some(alpha),
    }))
}

fn looks_like_heif(input: &[u8]) -> bool {
    input.len() >= 12 && &input[4..8] == b"ftyp"
}

fn decode_hdr_input(input: &[u8], max_pixels: usize) -> Result<HdrBuffer, GatewayError> {
    let is_png = input.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    if is_png {
        if let Some(hdr) = decode_png16(input, max_pixels)? {
            let pixels = validate_hdr_dims(hdr.width, hdr.height, max_pixels)?;
            if hdr.rgb.len() != pixels * 3 {
                return Err(GatewayError::bad_request("Truncated HDR RGB buffer"));
            }
            return Ok(hdr);
        }
    }
    if looks_like_heif(input) {
        let info = heifer::read_info(input)
            .map_err(|err| GatewayError::bad_request(format!("Invalid HEIF image: {err}")))?;
        validate_hdr_dims(info.width, info.height, max_pixels)?;
        let opts = heifer::Options::new()
            .with_max_pixels(max_pixels as u64)
            .with_max_memory_bytes((max_pixels as u64).saturating_mul(24));
        let hdr = heifer::decode_hdr_with_options(input, &opts, heifer::APPLE_MAX_HEADROOM)
            .map_err(|err| GatewayError::bad_request(format!("Invalid HDR HEIF image: {err}")))?;
        let pixels = validate_hdr_dims(hdr.width, hdr.height, max_pixels)?;
        if hdr.data.len() != pixels * 3 {
            return Err(GatewayError::bad_request("Truncated HDR RGB buffer"));
        }
        let bit_depth = info.bit_depth.max(8);
        let alpha = if info.has_alpha {
            heifer::decode_with_options(input, &opts)
                .ok()
                .and_then(|base| {
                    (base.data.len() == pixels * 4).then(|| {
                        let max = u32::from(base.max_value()).max(1);
                        base.data
                            .chunks_exact(4)
                            .map(|px| {
                                ((u32::from(px[3]) * 65535 + max / 2) / max).min(65535) as u16
                            })
                            .collect::<Vec<u16>>()
                    })
                })
        } else {
            None
        };
        return Ok(HdrBuffer {
            width: hdr.width,
            height: hdr.height,
            bit_depth,
            headroom: hdr.headroom.max(1.0),
            rgb: hdr.data,
            alpha,
        });
    }
    let decoded = decode_image(input, None, max_pixels as u64)?;
    let pixel_count = validate_hdr_dims(decoded.width, decoded.height, max_pixels)?;
    let mut rgb = Vec::with_capacity(pixel_count * 3);
    let mut alpha = Vec::with_capacity(pixel_count);
    for px in decoded.rgba.chunks_exact(4) {
        rgb.push(srgb8_to_linear(px[0]));
        rgb.push(srgb8_to_linear(px[1]));
        rgb.push(srgb8_to_linear(px[2]));
        alpha.push(u16::from(px[3]) * 257);
    }
    Ok(HdrBuffer {
        width: decoded.width,
        height: decoded.height,
        bit_depth: 8,
        headroom: 1.0,
        rgb,
        alpha: Some(alpha),
    })
}

fn validate_hdr_options(options: &TransformOptions) -> Result<(), GatewayError> {
    let unsupported = options.crop.is_some()
        || options.trim.is_some()
        || options.padding.is_some()
        || options.background.is_some()
        || options.blur_sigma.is_some()
        || options.sharpen_sigma.is_some()
        || options.contrast.is_some()
        || options.brightness.is_some()
        || options.saturation.is_some()
        || options.hue_rotate_deg.is_some()
        || options.gamma.is_some()
        || options.rotate_deg.is_some()
        || options.flip_horizontal
        || options.flip_vertical
        || options.grayscale
        || options.invert
        || options.watermark_text.is_some()
        || options.watermark_image.is_some()
        || options.zoom.is_some()
        || options.dpr.is_some()
        || options.extend
        || options.extend_aspect_ratio
        || options.smart
        || options.color_profile.is_some()
        || options.jpeg_options.is_some()
        || options.webp_options.is_some()
        || options.png_options.is_some()
        || !options.blur_areas.is_empty()
        || options.progressive_blur.is_some()
        || options.monochrome.is_some()
        || options.duotone.is_some()
        || options.colorize.is_some()
        || options.gradient.is_some()
        || options.pixelate_size.is_some()
        || options.unsharp_masking.is_some()
        || options.crop_objects.is_some()
        || options.blur_detections.is_some()
        || options.draw_detections.is_some();
    if unsupported {
        return Err(GatewayError::unprocessable(
            "preserve_hdr currently supports only resize, format, quality, and metadata pass-through options",
        ));
    }
    if let Some(aq) = options.auto_quality.as_ref() {
        if matches!(aq.method.as_str(), "dssim" | "ml") {
            return Err(GatewayError::unprocessable(
                "preserve_hdr does not support autoquality:dssim/ml",
            ));
        }
    }
    Ok(())
}

fn target_dimensions(
    width: u32,
    height: u32,
    options: &TransformOptions,
) -> Option<(u32, u32, bool)> {
    let (Some(w), Some(h)) = (options.width, options.height) else {
        match (options.width, options.height) {
            (Some(w), None) => {
                let th = ((height as f64 * w as f64 / width as f64).round() as u32).max(1);
                return Some((w, th, false));
            }
            (None, Some(h)) => {
                let tw = ((width as f64 * h as f64 / height as f64).round() as u32).max(1);
                return Some((tw, h, false));
            }
            _ => return None,
        }
    };
    let force = options.stretch || matches!(options.resize_type, Some(ResizeType::Force));
    if force {
        return Some((w.max(1), h.max(1), false));
    }
    let fill = matches!(options.resize_type, Some(ResizeType::Fill));
    let scale = if fill {
        (w as f64 / width as f64).max(h as f64 / height as f64)
    } else {
        (w as f64 / width as f64).min(h as f64 / height as f64)
    };
    if !options.enlarge.unwrap_or(true) && scale > 1.0 {
        return None;
    }
    let tw = ((width as f64 * scale).round() as u32).max(1);
    let th = ((height as f64 * scale).round() as u32).max(1);
    if fill {
        Some((w.max(1), h.max(1), true))
    } else {
        Some((tw, th, false))
    }
}

fn resize_channel_planar(
    src: &[f32],
    sw: usize,
    sh: usize,
    tw: usize,
    th: usize,
    channels: usize,
) -> Vec<f32> {
    let mut out = vec![0.0_f32; tw * th * channels];
    for ty in 0..th {
        let fy = if th > 1 {
            ty as f64 * (sh.saturating_sub(1)) as f64 / (th.saturating_sub(1)) as f64
        } else {
            0.0
        };
        let y0 = fy.floor() as usize;
        let y1 = (y0 + 1).min(sh - 1);
        let y1f = (fy - y0 as f64) as f32;
        for tx in 0..tw {
            let fx = if tw > 1 {
                tx as f64 * (sw.saturating_sub(1)) as f64 / (tw.saturating_sub(1)) as f64
            } else {
                0.0
            };
            let x0 = fx.floor() as usize;
            let x1 = (x0 + 1).min(sw - 1);
            let x1f = (fx - x0 as f64) as f32;
            let dst = (ty * tw + tx) * channels;
            let p00 = (y0 * sw + x0) * channels;
            let p10 = (y0 * sw + x1) * channels;
            let p01 = (y1 * sw + x0) * channels;
            let p11 = (y1 * sw + x1) * channels;
            for c in 0..channels {
                let top = src[p00 + c] * (1.0 - x1f) + src[p10 + c] * x1f;
                let bottom = src[p01 + c] * (1.0 - x1f) + src[p11 + c] * x1f;
                out[dst + c] = top * (1.0 - y1f) + bottom * y1f;
            }
        }
    }
    out
}

fn crop_rgb(
    src: &[f32],
    w: usize,
    h: usize,
    x0: usize,
    y0: usize,
    tw: usize,
    th: usize,
) -> Vec<f32> {
    let mut out = Vec::with_capacity(tw * th * 3);
    for y in y0..(y0 + th).min(h) {
        for x in x0..(x0 + tw).min(w) {
            let idx = (y * w + x) * 3;
            out.extend_from_slice(&src[idx..idx + 3]);
        }
    }
    out
}

fn crop_alpha(
    src: &[u16],
    w: usize,
    h: usize,
    x0: usize,
    y0: usize,
    tw: usize,
    th: usize,
) -> Vec<u16> {
    let mut out = Vec::with_capacity(tw * th);
    for y in y0..(y0 + th).min(h) {
        for x in x0..(x0 + tw).min(w) {
            out.push(src[y * w + x]);
        }
    }
    out
}

fn resize_hdr(mut buf: HdrBuffer, options: &TransformOptions) -> Result<HdrBuffer, GatewayError> {
    let max_pixels = options
        .max_source_pixels
        .map(|v| (v as usize).min(MAX_HDR_PIXELS))
        .unwrap_or(MAX_HDR_PIXELS);
    let Some((tw, th, fill)) = target_dimensions(buf.width, buf.height, options) else {
        return Ok(buf);
    };
    validate_hdr_dims(tw, th, max_pixels)?;
    if options
        .max_result_dimension
        .is_some_and(|max| tw > max || th > max)
    {
        return Err(GatewayError::unprocessable(
            "HDR result dimensions exceed max_result_dimension",
        ));
    }
    let sw = buf.width as usize;
    let sh = buf.height as usize;
    let (rw, rh) = if fill {
        let scale = (tw as f64 / sw as f64).max(th as f64 / sh as f64);
        let rw = (sw as f64 * scale).round() as u32;
        let rh = (sh as f64 * scale).round() as u32;
        validate_hdr_dims(rw.max(tw), rh.max(th), max_pixels)?;
        (rw.max(tw) as usize, rh.max(th) as usize)
    } else {
        (tw as usize, th as usize)
    };
    let mut rgb = resize_channel_planar(&buf.rgb, sw, sh, rw, rh, 3);
    let mut alpha = buf
        .alpha
        .as_ref()
        .map(|a| resize_channel_planar_alpha(a, sw, sh, rw, rh));
    if fill {
        let x0 = (rw - tw as usize) / 2;
        let y0 = (rh - th as usize) / 2;
        rgb = crop_rgb(&rgb, rw, rh, x0, y0, tw as usize, th as usize);
        if let Some(a) = alpha.as_ref() {
            alpha = Some(crop_alpha(a, rw, rh, x0, y0, tw as usize, th as usize));
        }
    }
    buf.width = tw;
    buf.height = th;
    buf.rgb = rgb;
    buf.alpha = alpha;
    Ok(buf)
}

fn resize_channel_planar_alpha(
    src: &[u16],
    sw: usize,
    sh: usize,
    tw: usize,
    th: usize,
) -> Vec<u16> {
    let f: Vec<f32> = src.iter().map(|&v| v as f32).collect();
    let resized = resize_channel_planar(&f, sw, sh, tw, th, 1);
    resized
        .into_iter()
        .map(|v| v.round().clamp(0.0, 65535.0) as u16)
        .collect()
}

fn encode_png16(buf: &HdrBuffer) -> Result<Vec<u8>, GatewayError> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, buf.width, buf.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Sixteen);
        let mut writer = encoder
            .write_header()
            .map_err(|err| GatewayError::internal(format!("PNG16 header failed: {err}")))?;
        let mut bytes = Vec::with_capacity(buf.width as usize * buf.height as usize * 8);
        for (idx, px) in buf.rgb.chunks_exact(3).enumerate() {
            bytes.extend_from_slice(&linear_to_srgb16(px[0]).to_be_bytes());
            bytes.extend_from_slice(&linear_to_srgb16(px[1]).to_be_bytes());
            bytes.extend_from_slice(&linear_to_srgb16(px[2]).to_be_bytes());
            let a = buf.alpha.as_ref().map_or(65535, |alpha| alpha[idx]);
            bytes.extend_from_slice(&a.to_be_bytes());
        }
        writer
            .write_image_data(&bytes)
            .map_err(|err| GatewayError::internal(format!("PNG16 write failed: {err}")))?;
    }
    Ok(out)
}

fn heifer_metadata(meta: &OutputMetadata) -> heifer::Metadata {
    let mut out = heifer::Metadata::new();
    if let Some(exif) = meta.exif.clone() {
        out = out.with_exif(exif);
    }
    if let Some(xmp) = meta.xmp.clone() {
        out = out.with_xmp(xmp);
    }
    if let Some(iptc) = meta.iptc.clone() {
        out = out.with_iptc(iptc);
    }
    if let Some(icc) = meta.icc.clone() {
        out = out.with_icc_profile(icc);
    }
    out
}

fn encode_heif_hdr(
    buf: &HdrBuffer,
    format: TargetFormat,
    quality: u8,
    meta: &OutputMetadata,
) -> Result<Vec<u8>, GatewayError> {
    let hdr = heifer::HdrImage::new(
        buf.width,
        buf.height,
        buf.headroom.max(1.0),
        buf.rgb.clone(),
    );
    let bit_depth = if buf.bit_depth > 8 { 10 } else { 8 };
    let base = hdr.to_srgb(bit_depth);
    let base = if let Some(alpha) = buf
        .alpha
        .as_ref()
        .filter(|a| a.len() == (buf.width as usize).saturating_mul(buf.height as usize))
    {
        let max = u32::from(base.max_value()).max(1);
        let mut data = base.data.clone();
        for (px, &a) in data.chunks_exact_mut(4).zip(alpha.iter()) {
            px[3] = ((u32::from(a) * max + 32767) / 65535).min(max) as u16;
        }
        heifer::Image::new(base.width, base.height, base.bit_depth, true, data)
    } else {
        base
    };
    let mut opts = heifer::EncodeOptions::new().with_quality(quality);
    match format {
        TargetFormat::Avif => opts = opts.with_codec(heifer::EncodeCodec::Av1),
        TargetFormat::Heic => {}
        _ => {
            return Err(GatewayError::unprocessable(
                "HDR HEIF encoding requires AVIF or HEIC output",
            ));
        }
    }
    let metadata = heifer_metadata(meta);
    let bytes = if buf.headroom > 1.001 {
        heifer::encode_hdr_with_metadata(&base, &hdr, &metadata, &opts)
    } else {
        heifer::encode_with_metadata(&base, &metadata, &opts)
    };
    bytes.map_err(|err| GatewayError::internal(format!("HDR HEIF encode failed: {err}")))
}

fn resolved_quality(options: &TransformOptions, format: TargetFormat) -> u8 {
    options
        .quality_explicit
        .or_else(|| options.format_quality.get(&format).copied())
        .unwrap_or(options.quality)
        .clamp(1, 100)
}

fn encode_hdr(
    buf: &HdrBuffer,
    format: TargetFormat,
    options: &TransformOptions,
    meta: &OutputMetadata,
) -> Result<Vec<u8>, GatewayError> {
    let quality = resolved_quality(options, format);
    let target_bytes = options.max_bytes.or_else(|| {
        options
            .auto_quality
            .as_ref()
            .filter(|aq| aq.method == "size" && aq.target > 0.0)
            .map(|aq| aq.target.round() as usize)
    });
    let encode_once = |q: u8| -> Result<Vec<u8>, GatewayError> {
        match format {
            TargetFormat::Png => {
                let bytes = encode_png16(buf)?;
                Ok(apply_output_metadata(
                    bytes,
                    TargetFormat::Png,
                    buf.width,
                    buf.height,
                    buf.alpha.is_some(),
                    meta,
                ))
            }
            TargetFormat::Avif | TargetFormat::Heic => encode_heif_hdr(buf, format, q, meta),
            TargetFormat::Jxl => {
                let png = apply_output_metadata(
                    encode_png16(buf)?,
                    TargetFormat::Png,
                    buf.width,
                    buf.height,
                    buf.alpha.is_some(),
                    meta,
                );
                encode_jxl_png_via_cjxl(&png, q, &options.jxl_encoder_path)
            }
            _ => Err(GatewayError::unprocessable(format!(
                "preserve_hdr requires PNG, AVIF, HEIC, or JXL output (got {})",
                format.as_str()
            ))),
        }
    };
    if let Some(target) = target_bytes.filter(|&t| t > 0) {
        let mut q = quality;
        let mut bytes = encode_once(q)?;
        while bytes.len() > target && q > 10 {
            q = q.saturating_sub(5).max(10);
            bytes = encode_once(q)?;
        }
        return Ok(bytes);
    }
    encode_once(quality)
}

pub fn process_hdr_image(
    input: &[u8],
    options: &TransformOptions,
) -> Result<ProcessedImage, GatewayError> {
    validate_hdr_options(options)?;
    let max_pixels = options
        .max_source_pixels
        .map(|v| (v as usize).min(MAX_HDR_PIXELS))
        .unwrap_or(MAX_HDR_PIXELS);
    let buf = decode_hdr_input(input, max_pixels)?;
    let buf = resize_hdr(buf, options)?;
    let format = options
        .format
        .unwrap_or_else(|| crate::engine::default_output_format("png"));
    let meta = resolve_output_metadata(input, options, false);
    let bytes = encode_hdr(&buf, format, options, &meta)?;
    Ok(ProcessedImage {
        bytes,
        content_type: format.content_type(),
    })
}
