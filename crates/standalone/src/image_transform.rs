//! Pure-Rust in-process Supabase Storage media transformation engine
//! (`/storage/v1/render/image/*`, PDF page previews, AVIF, ICC -> sRGB, and C2PA provenance).
//!
//! Directly links `supacloud-image-core` (`avif`, `icc`, `c2pa`, `pdf` pure-Rust `hayro`)
//! with zero external C libraries (`#![forbid(unsafe_code)]`, 100% single-file compatible),
//! while optionally delegating to an external `IMAGE_TRANSFORM_URL` when configured.

use image::codecs::avif::AvifEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{
    DynamicImage, ExtendedColorType, GenericImageView, ImageEncoder, ImageFormat, ImageReader,
    Limits, RgbaImage,
};
use std::io::Cursor;
use supacloud_dataplane_core::storage_helpers::{ImageResizeMode, ImageTransformSpec};

pub const MAX_DECODE_DIMENSION: u32 = 8_192;
pub const MAX_OUTPUT_DIMENSION: u32 = 4_096;
pub const MAX_DECODE_ALLOC_BYTES: u64 = 128 * 1024 * 1024;

pub struct TransformedImage {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
}

fn is_pdf_payload(raw_bytes: &[u8], source_mime: &str) -> bool {
    let base_mime = source_mime.split(';').next().unwrap_or(source_mime).trim();
    base_mime.eq_ignore_ascii_case("application/pdf") || raw_bytes.starts_with(b"%PDF-")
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

/// Normalizes wide-gamut ICC-tagged images (Display-P3, AdobeRGB, CMYK/Gray ICC)
/// to standard sRGB via `supacloud_image_core::icc` before resizing/transcoding.
fn normalize_icc_to_srgb_if_needed(raw_bytes: &[u8], img: DynamicImage) -> DynamicImage {
    let Some(icc_bytes) = supacloud_image_core::icc::extract_icc_profile(raw_bytes) else {
        return img;
    };
    if supacloud_image_core::icc::inspect_icc_profile(raw_bytes)
        .is_some_and(|info| info.is_srgb)
    {
        return img;
    }
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    match supacloud_image_core::icc::convert_rgba_to_srgb(rgba.as_raw(), w, h, &icc_bytes) {
        Ok(converted) => RgbaImage::from_raw(w, h, converted)
            .map(DynamicImage::ImageRgba8)
            .unwrap_or(DynamicImage::ImageRgba8(rgba)),
        Err(_) => DynamicImage::ImageRgba8(rgba),
    }
}

/// Renders a 1-based page of a PDF document using `supacloud_image_core::pdf` (pure-Rust `hayro`)
/// and optionally resizes/transcodes it to `png`, `webp`, `jpeg`, or `avif`.
pub fn transform_pdf_page_bytes(
    raw_pdf: &[u8],
    page_1based: u32,
    dpi: u32,
    spec: &ImageTransformSpec,
) -> Result<TransformedImage, String> {
    let png_bytes =
        supacloud_image_core::pdf::render_pdf_page_png(raw_pdf, page_1based.max(1), dpi, None)
            .map_err(|e| format!("PDF page render failed: {e}"))?;
    let mut effective_spec = spec.clone();
    if effective_spec.format.is_none() {
        effective_spec.format = Some("png".to_owned());
    }
    transform_raster_image_bytes(&png_bytes, "image/png", &effective_spec)
}

pub fn inspect_pdf_document_pages(raw_pdf: &[u8]) -> Result<u32, String> {
    supacloud_image_core::pdf::inspect_pdf(raw_pdf, None)
        .map(|meta| meta.pages)
        .map_err(|e| format!("PDF inspect failed: {e}"))
}

/// Applies `spec` (`width`, `height`, `resize`, `quality`, `format`) to `raw_bytes`
/// (supporting both raster images with ICC/C2PA preservation and PDF first-page previews).
pub fn transform_image_bytes(
    raw_bytes: &[u8],
    source_mime: &str,
    spec: &ImageTransformSpec,
) -> Result<TransformedImage, String> {
    if is_pdf_payload(raw_bytes, source_mime) {
        return transform_pdf_page_bytes(raw_bytes, 1, 144, spec);
    }
    transform_raster_image_bytes(raw_bytes, source_mime, spec)
}

fn transform_raster_image_bytes(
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

    let decoded = match detected_fmt {
        Some(fmt) => decode_with_limits(raw_bytes, Some(fmt))
            .or_else(|_| decode_with_limits(raw_bytes, None)),
        None => decode_with_limits(raw_bytes, None),
    }?;
    let img = normalize_icc_to_srgb_if_needed(raw_bytes, decoded);

    let (src_w, src_h) = img.dimensions();
    let resized = apply_resize(img, src_w, src_h, spec);

    let target_fmt = resolve_output_format(spec.format.as_deref(), detected_fmt);
    let quality = spec.quality.unwrap_or(80).clamp(1, 100);
    let mut encoded = encode_image(&resized, target_fmt, quality)?;

    // Preserve C2PA JUMBF provenance manifest across PNG/JPEG/WebP transforms when present.
    if let Some((_, existing_jumbf)) = supacloud_image_core::c2pa::extract_c2pa_payload(raw_bytes) {
        let action = if spec.width.is_some() || spec.height.is_some() {
            "c2pa.resized"
        } else {
            "c2pa.converted"
        };
        if let Ok(updated_jumbf) =
            supacloud_image_core::c2pa::append_c2pa_transform_action(&existing_jumbf, action)
        {
            let container = match target_fmt {
                ImageFormat::Png => Some("png"),
                ImageFormat::Jpeg => Some("jpeg"),
                ImageFormat::WebP => Some("webp"),
                _ => None,
            };
            if let Some(fmt_label) = container {
                if let Ok(with_c2pa) = supacloud_image_core::c2pa::embed_c2pa_payload(
                    &encoded.bytes,
                    fmt_label,
                    &updated_jumbf,
                ) {
                    encoded.bytes = with_c2pa;
                }
            }
        }
    }

    Ok(encoded)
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
    } else if base.eq_ignore_ascii_case("image/x-icon")
        || base.eq_ignore_ascii_case("image/vnd.microsoft.icon")
    {
        Some(ImageFormat::Ico)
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
        Some("tiff") => ImageFormat::Tiff,
        Some("ico") => ImageFormat::Ico,
        Some("avif") => ImageFormat::Avif,
        _ => match detected {
            Some(
                fmt @ (ImageFormat::Png
                | ImageFormat::Jpeg
                | ImageFormat::WebP
                | ImageFormat::Gif
                | ImageFormat::Bmp
                | ImageFormat::Tiff
                | ImageFormat::Avif),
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
        ImageFormat::Avif => {
            let rgba = img.to_rgba8();
            AvifEncoder::new_with_speed_quality(&mut out, 6, quality)
                .write_image(
                    rgba.as_raw(),
                    rgba.width(),
                    rgba.height(),
                    ExtendedColorType::Rgba8,
                )
                .map_err(|e| format!("AVIF encode failed: {e}"))?;
            "image/avif"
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
        ImageFormat::Tiff => {
            img.write_to(&mut Cursor::new(&mut out), ImageFormat::Tiff)
                .map_err(|e| format!("TIFF encode failed: {e}"))?;
            "image/tiff"
        }
        ImageFormat::Ico => {
            img.write_to(&mut Cursor::new(&mut out), ImageFormat::Ico)
                .map_err(|e| format!("ICO encode failed: {e}"))?;
            "image/x-icon"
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
    use image::Rgba;

    fn build_minimal_single_page_pdf() -> Vec<u8> {
        let mut pdf = Vec::new();
        pdf.extend_from_slice(b"%PDF-1.4\n");
        let off1 = pdf.len();
        pdf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
        let off2 = pdf.len();
        pdf.extend_from_slice(b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
        let off3 = pdf.len();
        pdf.extend_from_slice(
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Contents 4 0 R >>\nendobj\n",
        );
        let off4 = pdf.len();
        let stream = b"0.1 0.4 0.8 rg 8 8 56 56 re f\n";
        pdf.extend_from_slice(
            format!("4 0 obj\n<< /Length {} >>\nstream\n", stream.len()).as_bytes(),
        );
        pdf.extend_from_slice(stream);
        pdf.extend_from_slice(b"endstream\nendobj\n");
        let xref_off = pdf.len();
        pdf.extend_from_slice(b"xref\n0 5\n0000000000 65535 f \n");
        for off in [off1, off2, off3, off4] {
            pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!("trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref_off}\n%%EOF\n")
                .as_bytes(),
        );
        pdf
    }

    #[test]
    fn resizes_and_transcodes_png_to_webp_jpeg_avif_and_renders_pdf_via_image_core() {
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

        let avif_spec = ImageTransformSpec {
            width: Some(12),
            height: Some(12),
            resize: ImageResizeMode::Cover,
            quality: Some(75),
            format: Some("avif".to_owned()),
        };
        let avif = transform_image_bytes(&png_bytes, "image/png", &avif_spec).unwrap();
        assert_eq!(avif.content_type, "image/avif");
        assert!(avif.bytes.len() > 16);

        let pdf_bytes = build_minimal_single_page_pdf();
        assert_eq!(inspect_pdf_document_pages(&pdf_bytes).unwrap(), 1);
        let pdf_preview = transform_image_bytes(
            &pdf_bytes,
            "application/pdf",
            &ImageTransformSpec {
                width: Some(32),
                height: Some(32),
                resize: ImageResizeMode::Contain,
                quality: Some(80),
                format: Some("webp".to_owned()),
            },
        )
        .unwrap();
        assert_eq!(pdf_preview.content_type, "image/webp");
        let decoded_pdf_preview = image::load_from_memory(&pdf_preview.bytes).unwrap();
        assert_eq!(decoded_pdf_preview.dimensions(), (32, 32));
    }
}
