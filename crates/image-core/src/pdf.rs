use crate::{MAX_IMAGE_HEIGHT, MAX_IMAGE_PIXELS, MAX_IMAGE_WIDTH};
use image::ImageEncoder;
use serde::Serialize;
use std::sync::{Mutex, OnceLock};

#[derive(Debug, thiserror::Error)]
pub enum PdfError {
    #[error("libpdfium runtime library was not found")]
    LibraryNotFound,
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

#[cfg(unix)]
mod imp {
    use super::*;
    use std::ffi::{c_char, c_int, c_void, CString};
    use std::ptr;

    type FpdfDocument = *mut c_void;
    type FpdfPage = *mut c_void;
    type FpdfBitmap = *mut c_void;

    struct PdfiumFns {
        init_library: unsafe extern "C" fn(),
        load_mem_document:
            unsafe extern "C" fn(*const c_void, c_int, *const c_char) -> FpdfDocument,
        get_page_count: unsafe extern "C" fn(FpdfDocument) -> c_int,
        load_page: unsafe extern "C" fn(FpdfDocument, c_int) -> FpdfPage,
        get_page_width_f: unsafe extern "C" fn(FpdfPage) -> f32,
        get_page_height_f: unsafe extern "C" fn(FpdfPage) -> f32,
        bitmap_create_ex:
            unsafe extern "C" fn(c_int, c_int, c_int, *mut c_void, c_int) -> FpdfBitmap,
        bitmap_fill_rect: unsafe extern "C" fn(FpdfBitmap, c_int, c_int, c_int, c_int, u32),
        render_page_bitmap:
            unsafe extern "C" fn(FpdfBitmap, FpdfPage, c_int, c_int, c_int, c_int, c_int, c_int),
        bitmap_destroy: unsafe extern "C" fn(FpdfBitmap),
        close_page: unsafe extern "C" fn(FpdfPage),
        close_document: unsafe extern "C" fn(FpdfDocument),
    }

    // `PdfiumFns` only contains function pointers loaded from a process-global
    // dynamic library handle and is accessed strictly behind a Mutex.
    unsafe impl Send for PdfiumFns {}
    unsafe impl Sync for PdfiumFns {}

    static PDFIUM_LOCK: OnceLock<Mutex<Option<(&'static str, PdfiumFns)>>> = OnceLock::new();

    unsafe fn resolve_sym<T>(handle: *mut c_void, name: &[u8]) -> Option<T> {
        let ptr = libc::dlsym(handle, name.as_ptr().cast::<c_char>());
        if ptr.is_null() {
            return None;
        }
        Some(std::mem::transmute_copy(&ptr))
    }

    fn candidate_paths(explicit: Option<&str>) -> Vec<String> {
        let mut paths = Vec::new();
        if let Some(path) = explicit.map(str::trim).filter(|p| !p.is_empty()) {
            paths.push(path.to_string());
            return paths;
        }
        if let Ok(env_path) = std::env::var("IMGPROXY_PDFIUM_LIBRARY_PATH") {
            let trimmed = env_path.trim();
            if !trimmed.is_empty() {
                paths.push(trimmed.to_string());
            }
        }
        #[cfg(target_os = "macos")]
        {
            paths.push("libpdfium.dylib".to_string());
            paths.push("/opt/homebrew/lib/libpdfium.dylib".to_string());
            paths.push("/usr/local/lib/libpdfium.dylib".to_string());
        }
        #[cfg(not(target_os = "macos"))]
        {
            paths.push("libpdfium.so".to_string());
            paths.push("/usr/lib/libpdfium.so".to_string());
            paths.push("/usr/local/lib/libpdfium.so".to_string());
        }
        paths
    }

    fn try_load(path: &str) -> Option<PdfiumFns> {
        let c_path = CString::new(path).ok()?;
        unsafe {
            let handle = libc::dlopen(c_path.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
            if handle.is_null() {
                return None;
            }
            let fns = PdfiumFns {
                init_library: resolve_sym(handle, b"FPDF_InitLibrary\0")?,
                load_mem_document: resolve_sym(handle, b"FPDF_LoadMemDocument\0")?,
                get_page_count: resolve_sym(handle, b"FPDF_GetPageCount\0")?,
                load_page: resolve_sym(handle, b"FPDF_LoadPage\0")?,
                get_page_width_f: resolve_sym(handle, b"FPDF_GetPageWidthF\0")?,
                get_page_height_f: resolve_sym(handle, b"FPDF_GetPageHeightF\0")?,
                bitmap_create_ex: resolve_sym(handle, b"FPDFBitmap_CreateEx\0")?,
                bitmap_fill_rect: resolve_sym(handle, b"FPDFBitmap_FillRect\0")?,
                render_page_bitmap: resolve_sym(handle, b"FPDF_RenderPageBitmap\0")?,
                bitmap_destroy: resolve_sym(handle, b"FPDFBitmap_Destroy\0")?,
                close_page: resolve_sym(handle, b"FPDF_ClosePage\0")?,
                close_document: resolve_sym(handle, b"FPDF_CloseDocument\0")?,
            };
            (fns.init_library)();
            Some(fns)
        }
    }

    fn with_pdfium<T>(
        explicit_path: Option<&str>,
        op: impl FnOnce(&PdfiumFns) -> Result<T, PdfError>,
    ) -> Result<T, PdfError> {
        let lock = PDFIUM_LOCK.get_or_init(|| Mutex::new(None));
        let mut guard = lock.lock().map_err(|_| PdfError::RenderFailed)?;

        if let Some(explicit) = explicit_path.map(str::trim).filter(|p| !p.is_empty()) {
            let already = guard
                .as_ref()
                .is_some_and(|(loaded, _)| *loaded == explicit);
            if !already {
                let fns = try_load(explicit).ok_or(PdfError::LibraryNotFound)?;
                let leaked: &'static str = Box::leak(explicit.to_string().into_boxed_str());
                *guard = Some((leaked, fns));
            }
        } else if guard.is_none() {
            for candidate in candidate_paths(None) {
                if let Some(fns) = try_load(&candidate) {
                    let leaked: &'static str = Box::leak(candidate.into_boxed_str());
                    *guard = Some((leaked, fns));
                    break;
                }
            }
        }

        let (_, fns) = guard.as_ref().ok_or(PdfError::LibraryNotFound)?;
        op(fns)
    }

    pub fn is_pdfium_available(explicit_path: Option<&str>) -> bool {
        with_pdfium(explicit_path, |_| Ok(())).is_ok()
    }

    pub fn inspect_pdf(input: &[u8], explicit_path: Option<&str>) -> Result<PdfMetadata, PdfError> {
        if input.is_empty() {
            return Err(PdfError::InvalidInput("PDF input is empty".to_string()));
        }
        let len = c_int::try_from(input.len())
            .map_err(|_| PdfError::InvalidInput("PDF payload exceeds c_int limit".to_string()))?;
        with_pdfium(explicit_path, |fns| unsafe {
            let doc = (fns.load_mem_document)(input.as_ptr().cast::<c_void>(), len, ptr::null());
            if doc.is_null() {
                return Err(PdfError::InvalidInput(
                    "failed to parse PDF document".to_string(),
                ));
            }
            let count = (fns.get_page_count)(doc);
            (fns.close_document)(doc);
            if count < 1 {
                return Err(PdfError::InvalidInput(
                    "PDF document contains no pages".to_string(),
                ));
            }
            Ok(PdfMetadata {
                pages: count as u32,
            })
        })
    }

    pub fn render_pdf_page_png(
        input: &[u8],
        page_1based: u32,
        dpi: u32,
        explicit_path: Option<&str>,
    ) -> Result<Vec<u8>, PdfError> {
        if input.is_empty() {
            return Err(PdfError::InvalidInput("PDF input is empty".to_string()));
        }
        if page_1based < 1 {
            return Err(PdfError::InvalidPage(page_1based));
        }
        let safe_dpi = dpi.clamp(36, 600);
        let len = c_int::try_from(input.len())
            .map_err(|_| PdfError::InvalidInput("PDF payload exceeds c_int limit".to_string()))?;

        let (width, height, mut rgba) = with_pdfium(explicit_path, |fns| unsafe {
            let doc = (fns.load_mem_document)(input.as_ptr().cast::<c_void>(), len, ptr::null());
            if doc.is_null() {
                return Err(PdfError::InvalidInput(
                    "failed to parse PDF document".to_string(),
                ));
            }
            let page_count = (fns.get_page_count)(doc);
            let page_idx = (page_1based - 1) as c_int;
            if page_count < 1 || page_idx >= page_count {
                (fns.close_document)(doc);
                return Err(PdfError::InvalidPage(page_1based));
            }
            let page = (fns.load_page)(doc, page_idx);
            if page.is_null() {
                (fns.close_document)(doc);
                return Err(PdfError::RenderFailed);
            }

            let width_pts = (fns.get_page_width_f)(page).max(1.0);
            let height_pts = (fns.get_page_height_f)(page).max(1.0);
            let width = ((width_pts as f64 / 72.0) * safe_dpi as f64)
                .round()
                .max(1.0) as u32;
            let height = ((height_pts as f64 / 72.0) * safe_dpi as f64)
                .round()
                .max(1.0) as u32;
            if let Err(err) = validate_render_dimensions(width, height) {
                (fns.close_page)(page);
                (fns.close_document)(doc);
                return Err(err);
            }

            let stride = (width as usize) * 4;
            let mut buffer = vec![0u8; stride * (height as usize)];
            const FPDF_BITMAP_BGRA: c_int = 4;
            const FPDF_ANNOT: c_int = 0x01;
            let bitmap = (fns.bitmap_create_ex)(
                width as c_int,
                height as c_int,
                FPDF_BITMAP_BGRA,
                buffer.as_mut_ptr().cast::<c_void>(),
                stride as c_int,
            );
            if bitmap.is_null() {
                (fns.close_page)(page);
                (fns.close_document)(doc);
                return Err(PdfError::RenderFailed);
            }
            (fns.bitmap_fill_rect)(bitmap, 0, 0, width as c_int, height as c_int, 0xFFFF_FFFF);
            (fns.render_page_bitmap)(
                bitmap,
                page,
                0,
                0,
                width as c_int,
                height as c_int,
                0,
                FPDF_ANNOT,
            );
            (fns.bitmap_destroy)(bitmap);
            (fns.close_page)(page);
            (fns.close_document)(doc);

            bgra_to_rgba_in_place(&mut buffer);
            Ok((width, height, buffer))
        })?;

        let mut png = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png)
            .write_image(&rgba, width, height, image::ExtendedColorType::Rgba8)
            .map_err(|error| PdfError::EncodeFailed(error.to_string()))?;
        rgba.clear();
        Ok(png)
    }
}

#[cfg(not(unix))]
mod imp {
    use super::*;

    pub fn is_pdfium_available(_explicit_path: Option<&str>) -> bool {
        false
    }

    pub fn inspect_pdf(
        _input: &[u8],
        _explicit_path: Option<&str>,
    ) -> Result<PdfMetadata, PdfError> {
        Err(PdfError::LibraryNotFound)
    }

    pub fn render_pdf_page_png(
        _input: &[u8],
        _page_1based: u32,
        _dpi: u32,
        _explicit_path: Option<&str>,
    ) -> Result<Vec<u8>, PdfError> {
        Err(PdfError::LibraryNotFound)
    }
}

pub use imp::{inspect_pdf, is_pdfium_available, render_pdf_page_png};

pub(crate) fn validate_render_dimensions(width: u32, height: u32) -> Result<(), PdfError> {
    if width > MAX_IMAGE_WIDTH
        || height > MAX_IMAGE_HEIGHT
        || (width as u64) * (height as u64) > MAX_IMAGE_PIXELS
    {
        return Err(PdfError::DimensionsTooLarge(width, height));
    }
    Ok(())
}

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

    #[test]
    fn missing_explicit_pdfium_library_returns_library_not_found() {
        let err = inspect_pdf(b"%PDF-1.4\n", Some("/definitely/missing/libpdfium.so")).unwrap_err();
        assert!(matches!(err, PdfError::LibraryNotFound));
        assert!(!is_pdfium_available(Some(
            "/definitely/missing/libpdfium.so"
        )));
    }
}
