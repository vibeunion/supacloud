use std::io::Cursor;

use image::codecs::gif::{GifDecoder, GifEncoder, Repeat};
use image::{AnimationDecoder, Delay, Frame as GifFrame, ImageDecoder, RgbaImage};
use tiff::decoder::{Decoder as TiffDecoder, DecodingResult};
use tiff::{ColorType as TiffColorType, TiffError};

use crate::engine::{extract_exif_metadata, validate_dimensions, DecodedImage};
use crate::error::GatewayError;
use crate::watermark::RgbaBuffer;

pub const MAX_SAFE_ANIMATION_FRAMES: usize = 256;

#[derive(Debug, Clone)]
pub struct AnimationFrame {
    pub rgba: RgbaBuffer,
    pub delay_ms: u32,
}

#[derive(Debug, Clone)]
pub struct DecodedAnimation {
    pub frames: Vec<AnimationFrame>,
    pub format: String,
    pub loop_count: u32,
}

pub fn looks_like_tiff(input: &[u8]) -> bool {
    input.len() >= 4
        && matches!(
            &input[..4],
            [0x49, 0x49, 0x2A, 0x00]
                | [0x4D, 0x4D, 0x00, 0x2A]
                | [0x49, 0x49, 0x2B, 0x00]
                | [0x4D, 0x4D, 0x00, 0x2B]
        )
}

pub fn looks_like_gif(input: &[u8]) -> bool {
    input.len() >= 6 && (&input[..6] == b"GIF87a" || &input[..6] == b"GIF89a")
}

pub fn looks_like_webp(input: &[u8]) -> bool {
    input.len() >= 12 && &input[0..4] == b"RIFF" && &input[8..12] == b"WEBP"
}

fn webp_has_anim_chunk(input: &[u8]) -> bool {
    if !looks_like_webp(input) {
        return false;
    }
    let mut pos = 12usize;
    while pos + 8 <= input.len() {
        let tag = &input[pos..pos + 4];
        let size = u32::from_le_bytes([
            input[pos + 4],
            input[pos + 5],
            input[pos + 6],
            input[pos + 7],
        ]) as usize;
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(size) else {
            break;
        };
        if data_end > input.len() {
            break;
        }
        if tag == b"ANIM" || tag == b"ANMF" {
            return true;
        }
        pos = data_end.saturating_add(size & 1);
    }
    false
}

pub fn count_tiff_pages(input: &[u8]) -> Option<u32> {
    if !looks_like_tiff(input) {
        return None;
    }
    let mut decoder = TiffDecoder::new(Cursor::new(input)).ok()?;
    let mut count = 1u32;
    while decoder.more_images() && count < 1024 {
        decoder.next_image().ok()?;
        count += 1;
    }
    Some(count)
}

fn decode_tiff_samples_to_rgba(
    samples: &[u8],
    color_type: TiffColorType,
    pixel_count: usize,
) -> Result<(Vec<u8>, bool), GatewayError> {
    match color_type {
        TiffColorType::RGBA(8) => {
            if samples.len() < pixel_count * 4 {
                return Err(GatewayError::unsupported_media_type(
                    "Truncated TIFF RGBA image data",
                ));
            }
            let data = samples[..pixel_count * 4].to_vec();
            let has_alpha = data.chunks_exact(4).any(|px| px[3] < 255);
            Ok((data, has_alpha))
        }
        TiffColorType::RGB(8) => {
            if samples.len() < pixel_count * 3 {
                return Err(GatewayError::unsupported_media_type(
                    "Truncated TIFF RGB image data",
                ));
            }
            let mut rgba = Vec::with_capacity(pixel_count * 4);
            for px in samples[..pixel_count * 3].chunks_exact(3) {
                rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
            }
            Ok((rgba, false))
        }
        TiffColorType::Gray(8) => {
            if samples.len() < pixel_count {
                return Err(GatewayError::unsupported_media_type(
                    "Truncated TIFF Gray image data",
                ));
            }
            let mut rgba = Vec::with_capacity(pixel_count * 4);
            for &g in &samples[..pixel_count] {
                rgba.extend_from_slice(&[g, g, g, 255]);
            }
            Ok((rgba, false))
        }
        TiffColorType::GrayA(8) => {
            if samples.len() < pixel_count * 2 {
                return Err(GatewayError::unsupported_media_type(
                    "Truncated TIFF GrayA image data",
                ));
            }
            let mut rgba = Vec::with_capacity(pixel_count * 4);
            for px in samples[..pixel_count * 2].chunks_exact(2) {
                rgba.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
            }
            let has_alpha = rgba.chunks_exact(4).any(|px| px[3] < 255);
            Ok((rgba, has_alpha))
        }
        TiffColorType::CMYK(8) => {
            if samples.len() < pixel_count * 4 {
                return Err(GatewayError::unsupported_media_type(
                    "Truncated TIFF CMYK image data",
                ));
            }
            let mut rgba = Vec::with_capacity(pixel_count * 4);
            for px in samples[..pixel_count * 4].chunks_exact(4) {
                let c = 255 - px[0] as u16;
                let m = 255 - px[1] as u16;
                let y = 255 - px[2] as u16;
                let k = 255 - px[3] as u16;
                rgba.push(((c * k) / 255) as u8);
                rgba.push(((m * k) / 255) as u8);
                rgba.push(((y * k) / 255) as u8);
                rgba.push(255);
            }
            Ok((rgba, false))
        }
        other => Err(GatewayError::unsupported_media_type(format!(
            "Unsupported TIFF color format: {other:?}"
        ))),
    }
}

pub fn decode_tiff_page(
    input: &[u8],
    page: u32,
    max_source_pixels: u64,
) -> Result<DecodedImage, GatewayError> {
    let mut decoder = TiffDecoder::new(Cursor::new(input)).map_err(|err| {
        GatewayError::unsupported_media_type(format!("Invalid TIFF image: {err}"))
    })?;

    for _ in 0..page {
        if !decoder.more_images() {
            return Err(GatewayError::unprocessable(format!(
                "Requested TIFF page {page} is out of range"
            )));
        }
        if let Err(err) = decoder.next_image() {
            return Err(match err {
                TiffError::UsageError(_) => GatewayError::unprocessable(format!(
                    "Requested TIFF page {page} is out of range"
                )),
                other => GatewayError::unsupported_media_type(format!(
                    "Invalid TIFF page {page}: {other}"
                )),
            });
        }
    }

    let (width, height) = decoder.dimensions().map_err(|err| {
        GatewayError::unsupported_media_type(format!("Failed to read TIFF dimensions: {err}"))
    })?;
    validate_dimensions(width, height, max_source_pixels)?;

    let color_type = decoder.colortype().map_err(|err| {
        GatewayError::unsupported_media_type(format!("Unsupported TIFF color type: {err}"))
    })?;
    let bands: u8 = match color_type {
        TiffColorType::Gray(_) => 1,
        TiffColorType::GrayA(_) => 2,
        TiffColorType::RGB(_) => 3,
        TiffColorType::RGBA(_) | TiffColorType::CMYK(_) => 4,
        _ => 4,
    };
    let pixel_count = (width as usize) * (height as usize);
    let decoding_result = decoder.read_image().map_err(|err| {
        GatewayError::unsupported_media_type(format!("Failed to decode TIFF page: {err}"))
    })?;
    let sample_format = match &decoding_result {
        DecodingResult::U16(_) => "ushort",
        DecodingResult::F32(_) => "float",
        DecodingResult::F64(_) => "float",
        _ => "uchar",
    }
    .to_string();

    let (rgba, has_alpha) = match decoding_result {
        DecodingResult::U8(buf) => decode_tiff_samples_to_rgba(&buf, color_type, pixel_count)?,
        DecodingResult::U16(buf) => {
            let narrowed: Vec<u8> = buf.into_iter().map(|v| (v >> 8) as u8).collect();
            let u8_ct = match color_type {
                TiffColorType::Gray(16) => TiffColorType::Gray(8),
                TiffColorType::GrayA(16) => TiffColorType::GrayA(8),
                TiffColorType::RGB(16) => TiffColorType::RGB(8),
                TiffColorType::RGBA(16) => TiffColorType::RGBA(8),
                TiffColorType::CMYK(16) => TiffColorType::CMYK(8),
                other => other,
            };
            decode_tiff_samples_to_rgba(&narrowed, u8_ct, pixel_count)?
        }
        other => {
            return Err(GatewayError::unsupported_media_type(format!(
                "Unsupported TIFF sample format: {other:?}"
            )));
        }
    };

    let (orientation, exif) = extract_exif_metadata(input);
    Ok(DecodedImage {
        rgba,
        width,
        height,
        format: "tiff".to_string(),
        has_alpha,
        orientation,
        exif,
        input: input.to_vec(),
        bands,
        sample_format,
    })
}

pub fn count_animation_frames(input: &[u8]) -> Option<u32> {
    if looks_like_gif(input) {
        let decoder = GifDecoder::new(Cursor::new(input)).ok()?;
        let mut count = 0u32;
        for frame in decoder.into_frames() {
            if frame.is_err() {
                break;
            }
            count += 1;
            if count as usize > MAX_SAFE_ANIMATION_FRAMES {
                break;
            }
        }
        return Some(count.max(1));
    }
    if looks_like_webp(input) {
        if !webp_has_anim_chunk(input) {
            return Some(1);
        }
        let decoded = webp::AnimDecoder::new(input).decode().ok()?;
        return Some((decoded.len() as u32).max(1));
    }
    None
}

fn check_frame_resolution(
    width: u32,
    height: u32,
    max_frame_resolution_mp: f64,
) -> Result<(), GatewayError> {
    if max_frame_resolution_mp > 0.0
        && (width as f64) * (height as f64) > max_frame_resolution_mp * 1_000_000.0
    {
        return Err(GatewayError::unprocessable(format!(
            "Animation frame dimensions ({width}x{height}) exceed max_animation_frame_resolution"
        )));
    }
    Ok(())
}

pub fn try_decode_animation(
    input: &[u8],
    max_frames: u32,
    max_frame_resolution_mp: f64,
    max_source_pixels: u64,
    enforce_frame_limit: bool,
) -> Result<Option<DecodedAnimation>, GatewayError> {
    let limit = if enforce_frame_limit && max_frames > 0 {
        (max_frames as usize).min(MAX_SAFE_ANIMATION_FRAMES)
    } else {
        MAX_SAFE_ANIMATION_FRAMES
    };

    if looks_like_gif(input) {
        let decoder = GifDecoder::new(Cursor::new(input)).map_err(|err| {
            GatewayError::unsupported_media_type(format!("Failed to decode GIF: {err}"))
        })?;
        let (w, h) = decoder.dimensions();
        validate_dimensions(w, h, max_source_pixels)?;

        let mut frames = Vec::new();
        for frame_res in decoder.into_frames() {
            let frame = frame_res.map_err(|err| {
                GatewayError::unsupported_media_type(format!("Failed to decode GIF frame: {err}"))
            })?;
            let (num, denom) = frame.delay().numer_denom_ms();
            let delay_ms = (num / denom.max(1)).max(10);
            let buf = frame.into_buffer();
            frames.push(AnimationFrame {
                rgba: RgbaBuffer {
                    data: buf.into_raw(),
                    width: w,
                    height: h,
                },
                delay_ms,
            });
            if frames.len() >= 2 {
                check_frame_resolution(w, h, max_frame_resolution_mp)?;
            }
            if frames.len() > limit {
                return Err(GatewayError::unprocessable(format!(
                    "Animation frame count exceeds limit ({limit})"
                )));
            }
        }
        if frames.len() <= 1 {
            return Ok(None);
        }
        return Ok(Some(DecodedAnimation {
            frames,
            format: "gif".to_string(),
            loop_count: 0,
        }));
    }

    if looks_like_webp(input) {
        if !webp_has_anim_chunk(input) {
            return Ok(None);
        }
        let decoded = webp::AnimDecoder::new(input).decode().map_err(|err| {
            GatewayError::unsupported_media_type(format!("Failed to decode animated WebP: {err}"))
        })?;
        if !decoded.has_animation() {
            return Ok(None);
        }
        if decoded.len() > limit {
            return Err(GatewayError::unprocessable(format!(
                "Animation frame count ({}) exceeds limit ({limit})",
                decoded.len()
            )));
        }

        let mut frames = Vec::with_capacity(decoded.len());
        let mut prev_ts_ms = 0i32;
        for anim_frame in &decoded {
            let w = anim_frame.width();
            let h = anim_frame.height();
            if frames.is_empty() {
                validate_dimensions(w, h, max_source_pixels)?;
                check_frame_resolution(w, h, max_frame_resolution_mp)?;
            }
            let end_ts = anim_frame.get_time_ms().max(prev_ts_ms);
            let delay_ms = (end_ts - prev_ts_ms).max(10) as u32;
            prev_ts_ms = end_ts;

            let data = if anim_frame.get_layout().is_alpha() {
                anim_frame.get_image().to_vec()
            } else {
                let mut rgba = Vec::with_capacity((w as usize) * (h as usize) * 4);
                for px in anim_frame.get_image().chunks_exact(3) {
                    rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
                }
                rgba
            };

            frames.push(AnimationFrame {
                rgba: RgbaBuffer {
                    data,
                    width: w,
                    height: h,
                },
                delay_ms,
            });
        }

        return Ok(Some(DecodedAnimation {
            frames,
            format: "webp".to_string(),
            loop_count: decoded.loop_count,
        }));
    }

    Ok(None)
}

pub fn encode_animated_gif(frames: &[AnimationFrame]) -> Result<Vec<u8>, GatewayError> {
    if frames.is_empty() {
        return Err(GatewayError::unprocessable("No animation frames to encode"));
    }
    let mut out = Vec::new();
    {
        let mut encoder = GifEncoder::new(&mut out);
        encoder
            .set_repeat(Repeat::Infinite)
            .map_err(|err| GatewayError::internal(err.to_string()))?;
        for frame in frames {
            let rgba_img =
                RgbaImage::from_raw(frame.rgba.width, frame.rgba.height, frame.rgba.data.clone())
                    .ok_or_else(|| GatewayError::internal("Invalid RGBA frame buffer"))?;
            let delay = Delay::from_numer_denom_ms(frame.delay_ms.max(10), 1);
            let gif_frame = GifFrame::from_parts(rgba_img, 0, 0, delay);
            encoder
                .encode_frame(gif_frame)
                .map_err(|err| GatewayError::internal(err.to_string()))?;
        }
    }
    Ok(out)
}

pub fn encode_animated_webp(
    frames: &[AnimationFrame],
    config: &webp::WebPConfig,
    loop_count: u32,
) -> Result<Vec<u8>, GatewayError> {
    let Some(first) = frames.first() else {
        return Err(GatewayError::unprocessable("No animation frames to encode"));
    };
    let width = first.rgba.width;
    let height = first.rgba.height;
    let mut encoder = webp::AnimEncoder::new(width, height, config);
    encoder.set_loop_count(loop_count.min(i32::MAX as u32) as i32);

    let mut ts_ms = 0i32;
    for frame in frames {
        if frame.rgba.width != width || frame.rgba.height != height {
            return Err(GatewayError::internal(
                "Animated WebP frames have inconsistent dimensions",
            ));
        }
        encoder.add_frame(webp::AnimFrame::from_rgba(
            &frame.rgba.data,
            width,
            height,
            ts_ms,
        ));
        ts_ms = ts_ms.saturating_add(frame.delay_ms.max(10) as i32);
    }

    let mem = encoder
        .try_encode()
        .map_err(|err| GatewayError::internal(format!("WebP animation encode failed: {err:?}")))?;
    Ok(mem.to_vec())
}
