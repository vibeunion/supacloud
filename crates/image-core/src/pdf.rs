use crate::{MAX_IMAGE_HEIGHT, MAX_IMAGE_PIXELS, MAX_IMAGE_WIDTH};
use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{render, PixmapSettings, RenderCache, RenderSettings};
use image::ImageEncoder;
#[cfg(feature = "pdfium")]
use pdfium_render::prelude::*;
use serde::Serialize;
use std::sync::Arc;

#[derive(Debug, thiserror::Error)]
pub enum PdfError {
    #[error("libpdfium runtime library was not found")]
    LibraryNotFound,
    #[error("PDF_PASSWORD_REQUIRED: PDF document is password-protected")]
    PasswordRequired,
    #[error("invalid PDF payload: {0}")]
    InvalidInput(String),
    #[error("invalid PDF page number: {0}")]
    InvalidPage(u32),
    #[error("PDF page dimensions {0}x{1} exceed the configured limit")]
    DimensionsTooLarge(u32, u32),
    #[error("failed to render PDF page")]
    RenderFailed,
    #[error("failed to encode rendered PDF page: {0}")]
    EncodeFailed(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct PdfMetadata {
    pub pages: u32,
}

#[derive(Debug, Clone)]
pub struct RenderedPdfPage {
    pub page: u32,
    pub png: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct RenderedPdfPages {
    pub total_pages: u32,
    pub pages: Vec<RenderedPdfPage>,
}

fn encode_rgba_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, PdfError> {
    let mut png = Vec::new();
    image::codecs::png::PngEncoder::new(&mut png)
        .write_image(rgba, width, height, image::ExtendedColorType::Rgba8)
        .map_err(|error| PdfError::EncodeFailed(error.to_string()))?;
    Ok(png)
}

#[cfg(feature = "pdfium")]
fn resolve_explicit_pdfium_path(explicit_path: Option<&str>) -> Option<String> {
    if let Some(p) = explicit_path.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(p.to_owned());
    }
    std::env::var("IMGPROXY_PDFIUM_LIBRARY_PATH")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

/// Returns whether this build was compiled with the optional `pdfium` FFI adapter.
pub fn is_pdfium_compiled() -> bool {
    cfg!(feature = "pdfium")
}

/// Pure-Rust `hayro` rasterizer is always available with zero external C shared libraries.
/// When compiled with the optional `pdfium` feature and an explicit `libpdfium` path is
/// supplied, verifies that `pdfium-render` can bind it.
/// Without the `pdfium` feature, explicit `libpdfium` paths are ignored and `hayro` is used.
pub fn is_pdfium_available(explicit_path: Option<&str>) -> bool {
    #[cfg(feature = "pdfium")]
    {
        if let Some(path) = resolve_explicit_pdfium_path(explicit_path) {
            return Pdfium::bind_to_library(path).is_ok();
        }
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = explicit_path;
    }
    true
}

fn parse_hayro_pdf(input: &[u8]) -> Result<Pdf, PdfError> {
    if input.is_empty() {
        return Err(PdfError::InvalidInput("PDF input is empty".to_string()));
    }
    if input.windows(8).any(|w| w == b"/Encrypt") {
        // Hayro may reject encrypted PDFs at parse time; surface dedicated password error if parse fails.
        match Pdf::new(Arc::new(input.to_vec())) {
            Ok(pdf) => return Ok(pdf),
            Err(_) => return Err(PdfError::PasswordRequired),
        }
    }
    Pdf::new(Arc::new(input.to_vec()))
        .map_err(|err| PdfError::InvalidInput(format!("failed to parse PDF document: {err:?}")))
}

pub fn inspect_pdf(input: &[u8], explicit_path: Option<&str>) -> Result<PdfMetadata, PdfError> {
    if input.is_empty() {
        return Err(PdfError::InvalidInput("PDF input is empty".to_string()));
    }
    #[cfg(feature = "pdfium")]
    if let Some(lib_path) = resolve_explicit_pdfium_path(explicit_path) {
        let bindings = Pdfium::bind_to_library(lib_path).map_err(|_| PdfError::LibraryNotFound)?;
        let pdfium = Pdfium::new(bindings);
        let doc = pdfium.load_pdf_from_byte_slice(input, None).map_err(|e| {
            if e.to_string().to_ascii_lowercase().contains("password") {
                PdfError::PasswordRequired
            } else {
                PdfError::InvalidInput(format!("failed to parse PDF document: {e}"))
            }
        })?;
        let count = doc.pages().len() as u32;
        if count == 0 {
            return Err(PdfError::InvalidInput(
                "PDF document contains no pages".to_string(),
            ));
        }
        return Ok(PdfMetadata { pages: count });
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = explicit_path;
    }

    let pdf = parse_hayro_pdf(input)?;
    let count = pdf.pages().len() as u32;
    if count == 0 {
        return Err(PdfError::InvalidInput(
            "PDF document contains no pages".to_string(),
        ));
    }
    Ok(PdfMetadata { pages: count })
}

fn render_hayro_pages(
    input: &[u8],
    pages_1based: &[u32],
    safe_dpi: u32,
) -> Result<RenderedPdfPages, PdfError> {
    let pdf = parse_hayro_pdf(input)?;
    let all_pages = pdf.pages();
    let total_pages = all_pages.len() as u32;
    if total_pages == 0 {
        return Err(PdfError::InvalidInput(
            "PDF document contains no pages".to_string(),
        ));
    }
    for &p in pages_1based {
        if p == 0 || p > total_pages {
            return Err(PdfError::InvalidPage(p));
        }
    }

    let cache = RenderCache::new();
    let interp = InterpreterSettings::default();
    let render_settings = RenderSettings::default();
    let scale = ((safe_dpi as f32) / 72.0).max(0.05);

    let mut out_pages = Vec::with_capacity(pages_1based.len());
    for &page_num in pages_1based {
        let page = all_pages
            .get((page_num - 1) as usize)
            .ok_or(PdfError::InvalidPage(page_num))?;
        let (pw, ph) = page.render_dimensions();
        if pw <= 0.0 || ph <= 0.0 {
            return Err(PdfError::RenderFailed);
        }
        let est_w = (pw * scale).round().max(1.0) as u32;
        let est_h = (ph * scale).round().max(1.0) as u32;
        validate_render_dimensions(est_w, est_h)?;

        let pixmap = render(
            page,
            &cache,
            &interp,
            &render_settings,
            &PixmapSettings {
                x_scale: scale,
                y_scale: scale,
                bg_color: WHITE,
            },
        );
        let width = u32::from(pixmap.width());
        let height = u32::from(pixmap.height());
        if width == 0 || height == 0 {
            return Err(PdfError::RenderFailed);
        }
        validate_render_dimensions(width, height)?;
        let png = encode_rgba_png(pixmap.data_as_u8_slice(), width, height)?;
        out_pages.push(RenderedPdfPage {
            page: page_num,
            png,
        });
    }

    Ok(RenderedPdfPages {
        total_pages,
        pages: out_pages,
    })
}

#[cfg(feature = "pdfium")]
fn render_pdfium_pages(
    input: &[u8],
    pages_1based: &[u32],
    safe_dpi: u32,
    lib_path: &str,
) -> Result<RenderedPdfPages, PdfError> {
    let bindings = Pdfium::bind_to_library(lib_path).map_err(|_| PdfError::LibraryNotFound)?;
    let pdfium = Pdfium::new(bindings);
    let doc = pdfium.load_pdf_from_byte_slice(input, None).map_err(|e| {
        if e.to_string().to_ascii_lowercase().contains("password") {
            PdfError::PasswordRequired
        } else {
            PdfError::InvalidInput(format!("failed to parse PDF document: {e}"))
        }
    })?;
    let total_pages = doc.pages().len() as u32;
    if total_pages == 0 {
        return Err(PdfError::InvalidInput(
            "PDF document contains no pages".to_string(),
        ));
    }
    for &p in pages_1based {
        if p == 0 || p > total_pages {
            return Err(PdfError::InvalidPage(p));
        }
    }

    let mut out_pages = Vec::with_capacity(pages_1based.len());
    for &page_num in pages_1based {
        let idx = u16::try_from(page_num - 1).map_err(|_| PdfError::InvalidPage(page_num))?;
        let page = doc
            .pages()
            .get(idx.into())
            .map_err(|_| PdfError::InvalidPage(page_num))?;
        let width = ((page.width().value as f64 / 72.0) * safe_dpi as f64)
            .round()
            .max(1.0) as u32;
        let height = ((page.height().value as f64 / 72.0) * safe_dpi as f64)
            .round()
            .max(1.0) as u32;
        validate_render_dimensions(width, height)?;

        let cfg = PdfRenderConfig::new()
            .set_target_width(width as i32)
            .set_target_height(height as i32);
        let bitmap = page
            .render_with_config(&cfg)
            .map_err(|_| PdfError::RenderFailed)?;
        let rgba = bitmap
            .as_image()
            .map_err(|_| PdfError::RenderFailed)?
            .to_rgba8();
        let png = encode_rgba_png(rgba.as_raw(), rgba.width(), rgba.height())?;
        out_pages.push(RenderedPdfPage {
            page: page_num,
            png,
        });
    }

    Ok(RenderedPdfPages {
        total_pages,
        pages: out_pages,
    })
}

pub fn render_pdf_pages_png(
    input: &[u8],
    pages_1based: &[u32],
    dpi: u32,
    explicit_path: Option<&str>,
) -> Result<RenderedPdfPages, PdfError> {
    if input.is_empty() {
        return Err(PdfError::InvalidInput("PDF input is empty".to_string()));
    }
    if pages_1based.is_empty() {
        return Err(PdfError::InvalidInput(
            "PDF pages list must not be empty".to_string(),
        ));
    }
    for &page in pages_1based {
        if page < 1 {
            return Err(PdfError::InvalidPage(page));
        }
    }
    let safe_dpi = dpi.clamp(36, 600);
    #[cfg(feature = "pdfium")]
    if let Some(lib_path) = resolve_explicit_pdfium_path(explicit_path) {
        return render_pdfium_pages(input, pages_1based, safe_dpi, &lib_path);
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = explicit_path;
    }
    render_hayro_pages(input, pages_1based, safe_dpi)
}

pub fn render_pdf_page_with_count(
    input: &[u8],
    page_1based: u32,
    dpi: u32,
    explicit_path: Option<&str>,
) -> Result<(Vec<u8>, u32), PdfError> {
    let mut res = render_pdf_pages_png(input, &[page_1based], dpi, explicit_path)?;
    let first = res.pages.pop().ok_or(PdfError::RenderFailed)?;
    Ok((first.png, res.total_pages))
}

pub fn render_pdf_page_png(
    input: &[u8],
    page_1based: u32,
    dpi: u32,
    explicit_path: Option<&str>,
) -> Result<Vec<u8>, PdfError> {
    render_pdf_page_with_count(input, page_1based, dpi, explicit_path).map(|(png, _)| png)
}

pub(crate) fn validate_render_dimensions(width: u32, height: u32) -> Result<(), PdfError> {
    if width > MAX_IMAGE_WIDTH
        || height > MAX_IMAGE_HEIGHT
        || (width as u64) * (height as u64) > MAX_IMAGE_PIXELS
    {
        return Err(PdfError::DimensionsTooLarge(width, height));
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn bgra_to_rgba_in_place(buffer: &mut [u8]) {
    for px in buffer.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_bgra_to_rgba_and_enforces_limits() {
        let mut buf = [10, 20, 30, 255, 1, 2, 3, 128];
        bgra_to_rgba_in_place(&mut buf);
        assert_eq!(buf, [30, 20, 10, 255, 3, 2, 1, 128]);

        assert!(validate_render_dimensions(1000, 1000).is_ok());
        assert!(matches!(
            validate_render_dimensions(MAX_IMAGE_WIDTH + 1, 100),
            Err(PdfError::DimensionsTooLarge(_, _))
        ));
    }

    #[cfg(feature = "pdfium")]
    #[test]
    fn missing_explicit_pdfium_library_returns_library_not_found() {
        let err = inspect_pdf(b"%PDF-1.4\n", Some("/definitely/missing/libpdfium.so")).unwrap_err();
        assert!(matches!(err, PdfError::LibraryNotFound));
        assert!(!is_pdfium_available(Some(
            "/definitely/missing/libpdfium.so"
        )));
    }

    #[cfg(not(feature = "pdfium"))]
    #[test]
    fn falls_back_to_hayro_when_pdfium_feature_is_disabled_even_with_explicit_path() {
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
        let legacy_path = Some("/opt/supacloud/media-tools/lib/libpdfium.so");

        assert!(is_pdfium_available(legacy_path));
        assert!(!is_pdfium_compiled());
        let meta = inspect_pdf(minimal_pdf, legacy_path).expect("hayro fallback inspect_pdf");
        assert_eq!(meta.pages, 1);

        let (png, count) = render_pdf_page_with_count(minimal_pdf, 1, 72, legacy_path)
            .expect("hayro fallback render_pdf_page_with_count");
        assert_eq!(count, 1);
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
    }

    #[test]
    fn batch_render_rejects_empty_and_zero_pages() {
        let empty = render_pdf_pages_png(b"", &[1], 120, None).unwrap_err();
        assert!(matches!(empty, PdfError::InvalidInput(_)));

        let no_pages = render_pdf_pages_png(b"%PDF-1.4\n", &[], 120, None).unwrap_err();
        assert!(matches!(no_pages, PdfError::InvalidInput(_)));

        let zero_page = render_pdf_pages_png(b"%PDF-1.4\n", &[1, 0], 120, None).unwrap_err();
        assert!(matches!(zero_page, PdfError::InvalidPage(0)));
    }

    #[test]
    fn pure_rust_hayro_renders_minimal_pdf_without_external_shared_library() {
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

        assert!(is_pdfium_available(None));
        let meta = inspect_pdf(minimal_pdf, None).expect("hayro inspect_pdf");
        assert_eq!(meta.pages, 1);

        let (png, count) = render_pdf_page_with_count(minimal_pdf, 1, 72, None)
            .expect("hayro render_pdf_page_with_count");
        assert_eq!(count, 1);
        assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
    }
}
