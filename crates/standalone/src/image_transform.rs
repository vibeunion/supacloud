//! Pure-Rust in-process Supabase Storage image transformation engine
//! (`/storage/v1/render/image/*` and `?width=&height=&resize=&quality=&format=`).
//!
//! Uses only the pure-Rust `image` workspace crate (zero C FFI, `#![forbid(unsafe_code)]`,
//! 100% `glibc 2.28` `supacloud-platformd` compatible) while optionally delegating to
//! an external `IMAGE_TRANSFORM_URL` (`supacloud-image`) when explicitly configured.

use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageFormat, ImageReader, Limits};
use std::io::Cursor;
use supacloud_dataplane_core::storage_helpers::{ImageResizeMode, ImageTransformSpec};

pub const MAX_DECODE_DIMENSION: u32 = 8_192;
pub const MAX_OUTPUT_DIMENSION: u32 = 4_096;
pub const MAX_DECODE_ALLOC_BYTES: u64 = 128 * 1024 * 1024;

pub struct TransformedImage {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
}

fn decode_with_limits(raw_bytes: &[u8], fmt: Option<ImageFormat>) -> Result<DynamicImage, String> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DECODE_DIMENSION);
    limits.max_image_height = Some(MAX_DECODE_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_ALLOC_BYTES);

    let mut reader = ImageReader::new(Cursor::new(raw_bytes));
    match fmt {
        Some(f) => reader.set_format(f),
        None => {
            reader = reader
                .with_guessed_format()
                .map_err(|e| format!("Failed to inspect image header: {e}"))?;
        }
    }
    reader.limits(limits);
    reader
        .decode()
        .map_err(|e| format!("Failed to decode source image within resource limits: {e}"))
}

/// Applies `spec` (`width`, `height`, `resize`, `quality`, `format`) to `raw_bytes`
/// in-memory using pure-Rust decoders with strict dimension & allocation limits.
pub fn transform_image_bytes(
    raw_bytes: &[u8],
    source_mime: &str,
    spec: &ImageTransformSpec,
) -> Result<TransformedImage, String> {
    if spec
        .width
        .is_some_and(|w| w == 0 || w > MAX_OUTPUT_DIMENSION)
        || spec
            .height
            .is_some_and(|h| h == 0 || h > MAX_OUTPUT_DIMENSION)
    {
        return Err(format!(
            "Requested transform dimensions exceed {MAX_OUTPUT_DIMENSION}px limit"
        ));
    }
    let detected_fmt = image::guess_format(raw_bytes)
        .ok()
        .or_else(|| mime_to_image_format(source_mime));

    let img = match detected_fmt {
        Some(fmt) => decode_with_limits(raw_bytes, Some(fmt))
            .or_else(|_| decode_with_limits(raw_bytes, None)),
        None => decode_with_limits(raw_bytes, None),
    }?;

    let (src_w, src_h) = img.dimensions();
    let resized = apply_resize(img, src_w, src_h, spec);

    let target_fmt = resolve_output_format(spec.format.as_deref(), detected_fmt);
    let quality = spec.quality.unwrap_or(80).clamp(1, 100);
    encode_image(&resized, target_fmt, quality)
}

fn apply_resize(
    img: DynamicImage,
    src_w: u32,
    src_h: u32,
    spec: &ImageTransformSpec,
) -> DynamicImage {
    if src_w == 0 || src_h == 0 {
        return img;
    }
    match (spec.width, spec.height) {
        (None, None) => img,
        (Some(w), None) => {
            let h = ((u64::from(src_h) * u64::from(w) + u64::from(src_w) / 2) / u64::from(src_w))
                .max(1) as u32;
            img.resize_exact(w, h, FilterType::Lanczos3)
        }
        (None, Some(h)) => {
            let w = ((u64::from(src_w) * u64::from(h) + u64::from(src_h) / 2) / u64::from(src_h))
                .max(1) as u32;
            img.resize_exact(w, h, FilterType::Lanczos3)
        }
        (Some(w), Some(h)) => match spec.resize {
            ImageResizeMode::Contain => img.resize(w, h, FilterType::Lanczos3),
            ImageResizeMode::Fill => img.resize_exact(w, h, FilterType::Lanczos3),
            ImageResizeMode::Cover => img.resize_to_fill(w, h, FilterType::Lanczos3),
        },
    }
}

fn mime_to_image_format(mime: &str) -> Option<ImageFormat> {
    let base = mime.split(';').next().unwrap_or(mime).trim();
    if base.eq_ignore_ascii_case("image/png") {
        Some(ImageFormat::Png)
    } else if base.eq_ignore_ascii_case("image/jpeg") || base.eq_ignore_ascii_case("image/jpg") {
        Some(ImageFormat::Jpeg)
    } else if base.eq_ignore_ascii_case("image/webp") {
        Some(ImageFormat::WebP)
    } else if base.eq_ignore_ascii_case("image/gif") {
        Some(ImageFormat::Gif)
    } else if base.eq_ignore_ascii_case("image/bmp") {
        Some(ImageFormat::Bmp)
    } else if base.eq_ignore_ascii_case("image/tiff") {
        Some(ImageFormat::Tiff)
    } else if base.eq_ignore_ascii_case("image/avif") {
        Some(ImageFormat::Avif)
    } else {
        None
    }
}

fn resolve_output_format(requested: Option<&str>, detected: Option<ImageFormat>) -> ImageFormat {
    match requested.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("png") => ImageFormat::Png,
        Some("jpg" | "jpeg") => ImageFormat::Jpeg,
        Some("webp") => ImageFormat::WebP,
        Some("gif") => ImageFormat::Gif,
        Some("bmp") => ImageFormat::Bmp,
        Some("avif") => ImageFormat::Avif,
        _ => match detected {
            Some(
                fmt @ (ImageFormat::Png
                | ImageFormat::Jpeg
                | ImageFormat::WebP
                | ImageFormat::Gif
                | ImageFormat::Bmp),
            ) => fmt,
            _ => ImageFormat::Png,
        },
    }
}

fn encode_image(
    img: &DynamicImage,
    format: ImageFormat,
    quality: u8,
) -> Result<TransformedImage, String> {
    let mut out = Vec::new();
    let content_type = match format {
        ImageFormat::Jpeg => {
            let rgb = img.to_rgb8();
            let mut enc = JpegEncoder::new_with_quality(&mut out, quality);
            enc.encode_image(&rgb)
                .map_err(|e| format!("JPEG encode failed: {e}"))?;
            "image/jpeg"
        }
        ImageFormat::Png => {
            img.write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
                .map_err(|e| format!("PNG encode failed: {e}"))?;
            "image/png"
        }
        ImageFormat::WebP => {
            img.write_to(&mut Cursor::new(&mut out), ImageFormat::WebP)
                .map_err(|e| format!("WebP encode failed: {e}"))?;
            "image/webp"
        }
        ImageFormat::Gif => {
            img.write_to(&mut Cursor::new(&mut out), ImageFormat::Gif)
                .map_err(|e| format!("GIF encode failed: {e}"))?;
            "image/gif"
        }
        ImageFormat::Bmp => {
            img.write_to(&mut Cursor::new(&mut out), ImageFormat::Bmp)
                .map_err(|e| format!("BMP encode failed: {e}"))?;
            "image/bmp"
        }
        ImageFormat::Avif => {
            img.write_to(&mut Cursor::new(&mut out), ImageFormat::Avif)
                .map_err(|e| format!("AVIF encode failed: {e}"))?;
            "image/avif"
        }
        _ => {
            img.write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
                .map_err(|e| format!("Fallback PNG encode failed: {e}"))?;
            "image/png"
        }
    };
    Ok(TransformedImage {
        bytes: out,
        content_type,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};

    #[test]
    fn resizes_and_transcodes_png_to_webp_and_jpeg() {
        let mut img = RgbaImage::new(40, 20);
        for pixel in img.pixels_mut() {
            *pixel = Rgba([32, 128, 224, 255]);
        }
        let mut png_bytes = Vec::new();
        DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
            .unwrap();

        let spec = ImageTransformSpec {
            width: Some(16),
            height: Some(16),
            resize: ImageResizeMode::Contain,
            quality: Some(85),
            format: Some("webp".to_owned()),
        };
        let webp = transform_image_bytes(&png_bytes, "image/png", &spec).unwrap();
        assert_eq!(webp.content_type, "image/webp");
        let decoded = image::load_from_memory(&webp.bytes).unwrap();
        assert_eq!(decoded.dimensions(), (16, 8));

        let jpeg_spec = ImageTransformSpec {
            width: Some(12),
            height: Some(12),
            resize: ImageResizeMode::Cover,
            quality: Some(75),
            format: Some("jpeg".to_owned()),
        };
        let jpg = transform_image_bytes(&png_bytes, "image/png", &jpeg_spec).unwrap();
        assert_eq!(jpg.content_type, "image/jpeg");
        let decoded_jpg = image::load_from_memory(&jpg.bytes).unwrap();
        assert_eq!(decoded_jpg.dimensions(), (12, 12));
    }
}
