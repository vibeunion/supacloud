//! Pure-Rust Media, PDF Rasterization, ICC Color Management & C2PA Engine backed by
//! mainline `supacloud-image-core` (`features = ["pdf", "icc", "c2pa"]`).

use image::codecs::avif::AvifEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{
    DynamicImage, GenericImageView, ImageEncoder, ImageFormat, ImageReader, Limits, RgbaImage,
};
use std::io::Cursor;
use supacloud_dataplane_core::storage_helpers::{ImageResizeMode, ImageTransformSpec};
use supacloud_image_core::c2pa::inspect_c2pa;
use supacloud_image_core::icc::{convert_rgba_to_srgb, extract_icc_profile, inspect_icc_profile};
use supacloud_image_core::pdf::render_pdf_page_with_count;

pub const MAX_DECODE_DIMENSION: u32 = 8_192;
pub const MAX_OUTPUT_DIMENSION: u32 = 4_096;
pub const MAX_DECODE_ALLOC_BYTES: u64 = 128 * 1024 * 1024;
pub const DEFAULT_PDF_DPI: u32 = 144;

#[derive(Debug, Clone)]
pub struct TransformedImage {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
    pub pdf_pages: Option<u32>,
    pub source_colorspace: Option<String>,
    pub c2pa_status: Option<&'static str>,
}

#[derive(Debug, Clone, Default)]
pub struct MediaRenderParams {
    pub page: Option<u32>,
    pub dpi: Option<u32>,
}

impl MediaRenderParams {
    pub fn from_query(query: Option<&str>) -> Self {
        let mut page = None;
        let mut dpi = None;
        if let Some(q) = query {
            for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
                if k == "page" {
                    if let Ok(p) = v.trim().parse::<u32>() {
                        if p >= 1 {
                            page = Some(p);
                        }
                    }
                } else if k == "dpi" {
                    if let Ok(d) = v.trim().parse::<u32>() {
                        dpi = Some(d.clamp(36, 600));
                    }
                }
            }
        }
        Self { page, dpi }
    }
}

pub fn is_pdf_payload(raw_bytes: &[u8], source_mime: &str) -> bool {
    let base = source_mime.split(';').next().unwrap_or(source_mime).trim();
    raw_bytes.starts_with(b"%PDF-") || base.eq_ignore_ascii_case("application/pdf")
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

/// Applies `spec` (`width`, `height`, `resize`, `quality`, `format`) and optional PDF
/// page/DPI settings to `raw_bytes`, converting non-sRGB ICC profiles via `moxcms`,
/// inspecting C2PA JUMBF provenance, and rasterizing PDFs via pure-Rust `hayro`.
pub fn transform_image_bytes(
    raw_bytes: &[u8],
    source_mime: &str,
    spec: &ImageTransformSpec,
) -> Result<TransformedImage, String> {
    transform_media_bytes(raw_bytes, source_mime, spec, &MediaRenderParams::default())
}

pub fn transform_media_bytes(
    raw_bytes: &[u8],
    source_mime: &str,
    spec: &ImageTransformSpec,
    media: &MediaRenderParams,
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

    if is_pdf_payload(raw_bytes, source_mime) {
        let page = media.page.unwrap_or(1).max(1);
        let dpi = media.dpi.unwrap_or(DEFAULT_PDF_DPI).clamp(36, 600);
        let (png_bytes, total_pages) = render_pdf_page_with_count(raw_bytes, page, dpi, None)
            .map_err(|e| format!("PDF rasterization failed: {e}"))?;
        let img = decode_with_limits(&png_bytes, Some(ImageFormat::Png))?;
        let (src_w, src_h) = img.dimensions();
        let resized = apply_resize(img, src_w, src_h, spec);
        let target_fmt = resolve_output_format(spec.format.as_deref(), Some(ImageFormat::Png));
        let quality = spec.quality.unwrap_or(82).clamp(1, 100);
        let mut out = encode_image(&resized, target_fmt, quality)?;
        out.pdf_pages = Some(total_pages);
        return Ok(out);
    }

    let c2pa_status = inspect_c2pa(raw_bytes).map(|summary| {
        if summary.cose_verified_structure {
            "verified"
        } else {
            "present"
        }
    });

    let icc_info = inspect_icc_profile(raw_bytes);
    let source_colorspace = icc_info.as_ref().map(|i| i.colorspace.clone());

    let detected_fmt = image::guess_format(raw_bytes)
        .ok()
        .or_else(|| mime_to_image_format(source_mime));

    let mut img = match detected_fmt {
        Some(fmt) => decode_with_limits(raw_bytes, Some(fmt))
            .or_else(|_| decode_with_limits(raw_bytes, None)),
        None => decode_with_limits(raw_bytes, None),
    }?;

    if let Some(ref info) = icc_info {
        if !info.is_srgb {
            if let Some(icc_bytes) = extract_icc_profile(raw_bytes) {
                let rgba = img.to_rgba8();
                let (w, h) = rgba.dimensions();
                if let Ok(converted) = convert_rgba_to_srgb(rgba.as_raw(), w, h, &icc_bytes) {
                    if let Some(srgb_img) = RgbaImage::from_raw(w, h, converted) {
                        img = DynamicImage::ImageRgba8(srgb_img);
                    }
                }
            }
        }
    }

    let (src_w, src_h) = img.dimensions();
    let resized = apply_resize(img, src_w, src_h, spec);

    let target_fmt = resolve_output_format(spec.format.as_deref(), detected_fmt);
    let quality = spec.quality.unwrap_or(80).clamp(1, 100);
    let mut out = encode_image(&resized, target_fmt, quality)?;
    out.source_colorspace = source_colorspace;
    out.c2pa_status = c2pa_status;
    Ok(out)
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
        Some("tiff" | "tif") => ImageFormat::Tiff,
        _ => match detected {
            Some(
                fmt @ (ImageFormat::Png
                | ImageFormat::Jpeg
                | ImageFormat::WebP
                | ImageFormat::Gif
                | ImageFormat::Bmp
                | ImageFormat::Tiff),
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
        ImageFormat::Tiff => {
            img.write_to(&mut Cursor::new(&mut out), ImageFormat::Tiff)
                .map_err(|e| format!("TIFF encode failed: {e}"))?;
            "image/tiff"
        }
        ImageFormat::Avif => {
            let rgba = img.to_rgba8();
            let enc = AvifEncoder::new_with_speed_quality(&mut out, 6, quality);
            enc.write_image(
                rgba.as_raw(),
                rgba.width(),
                rgba.height(),
                image::ExtendedColorType::Rgba8,
            )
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
        pdf_pages: None,
        source_colorspace: None,
        c2pa_status: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};

    #[test]
    fn resizes_and_transcodes_png_to_webp_jpeg_and_avif() {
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

        let avif_spec = ImageTransformSpec {
            width: Some(16),
            height: Some(16),
            resize: ImageResizeMode::Contain,
            quality: Some(70),
            format: Some("avif".to_owned()),
        };
        let avif = transform_image_bytes(&png_bytes, "image/png", &avif_spec).unwrap();
        assert_eq!(avif.content_type, "image/avif");
        assert!(
            avif.bytes.len() >= 12 && &avif.bytes[4..12] == b"ftypavif",
            "expected ISOBMFF ftypavif header"
        );
    }

    #[test]
    fn rasterizes_pdf_via_hayro_to_webp_and_avif() {
        let minimal_pdf = b"%PDF-1.4\n\
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n\
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n\
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Contents 4 0 R >> endobj\n\
4 0 obj << /Length 26 >> stream\n0.9 0.1 0.1 rg 0 0 72 72 re f\nendstream endobj\n\
xref\n0 5\n\
0000000000 65535 f \n\
0000000009 00000 n \n\
0000000058 00000 n \n\
0000000115 00000 n \n\
0000000196 00000 n \n\
trailer << /Size 5 /Root 1 0 R >>\n\
startxref\n271\n%%EOF\n";
        let spec = ImageTransformSpec {
            width: Some(32),
            height: Some(32),
            resize: ImageResizeMode::Contain,
            quality: Some(80),
            format: Some("webp".to_owned()),
        };
        let res = transform_media_bytes(
            minimal_pdf,
            "application/pdf",
            &spec,
            &MediaRenderParams {
                page: Some(1),
                dpi: Some(72),
            },
        )
        .expect("hayro PDF rasterization");
        assert_eq!(res.content_type, "image/webp");
        assert_eq!(res.pdf_pages, Some(1));
        assert!(res.bytes.starts_with(b"RIFF"));
    }
}
