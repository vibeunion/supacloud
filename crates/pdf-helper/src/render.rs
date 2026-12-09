use std::fs::File;
use std::io::BufWriter;
use std::path::Path;
use std::sync::Arc;

use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{render, PixmapSettings, RenderCache, RenderSettings};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailOutput {
    pub page: usize,
    pub width: u32,
    pub height: u32,
    pub engine: &'static str,
}

pub fn run_thumbnail(
    input: &Path,
    output: &Path,
    page_num: usize,
    dpi: u32,
    max_width: u32,
) -> Result<ThumbnailOutput, String> {
    if !input.is_file() {
        return Err(format!("input file does not exist: {}", input.display()));
    }
    if page_num == 0 {
        return Err("--page must be >= 1".to_string());
    }
    if !(36..=600).contains(&dpi) {
        return Err("--dpi must be between 36 and 600".to_string());
    }
    if !(16..=4096).contains(&max_width) {
        return Err("--max-width must be between 16 and 4096".to_string());
    }

    #[cfg(feature = "pdfium")]
    {
        return render_with_pdfium(input, output, page_num, dpi, max_width);
    }

    #[cfg(not(feature = "pdfium"))]
    {
        render_with_hayro(input, output, page_num, dpi, max_width)
    }
}

#[cfg(not(feature = "pdfium"))]
fn render_with_hayro(
    input: &Path,
    output: &Path,
    page_num: usize,
    dpi: u32,
    max_width: u32,
) -> Result<ThumbnailOutput, String> {
    let bytes = std::fs::read(input)
        .map_err(|e| format!("failed to read PDF '{}': {e}", input.display()))?;
    let pdf = Pdf::new(Arc::new(bytes))
        .map_err(|e| format!("failed to parse PDF for rendering: {e:?}"))?;
    let pages = pdf.pages();
    let page = pages
        .get(page_num - 1)
        .ok_or_else(|| format!("page {page_num} is out of bounds (1..={})", pages.len()))?;

    let (page_w, page_h) = page.render_dimensions();
    if page_w <= 0.0 || page_h <= 0.0 {
        return Err("PDF page has non-positive render dimensions".to_string());
    }

    let mut scale = (dpi as f32) / 72.0;
    if page_w * scale > max_width as f32 {
        scale = (max_width as f32) / page_w;
    }
    if page_h * scale > 4096.0 {
        scale = scale.min(4096.0 / page_h);
    }
    scale = scale.max(0.05);

    let cache = RenderCache::new();
    let interpreter_settings = InterpreterSettings::default();
    let render_settings = RenderSettings::default();
    let pixmap_settings = PixmapSettings {
        x_scale: scale,
        y_scale: scale,
        bg_color: WHITE,
    };

    let pixmap = render(
        page,
        &cache,
        &interpreter_settings,
        &render_settings,
        &pixmap_settings,
    );
    let width = u32::from(pixmap.width());
    let height = u32::from(pixmap.height());
    if width == 0 || height == 0 {
        return Err("rendered thumbnail has zero dimensions".to_string());
    }

    write_rgba_png(output, width, height, pixmap.data_as_u8_slice())?;

    Ok(ThumbnailOutput {
        page: page_num,
        width,
        height,
        engine: "hayro",
    })
}

#[cfg(feature = "pdfium")]
fn render_with_pdfium(
    input: &Path,
    output: &Path,
    page_num: usize,
    dpi: u32,
    max_width: u32,
) -> Result<ThumbnailOutput, String> {
    use pdfium_render::prelude::*;

    let bindings = if let Ok(lib_path) = std::env::var("SUPACLOUD_PDFIUM_LIB_PATH") {
        Pdfium::bind_to_library(lib_path)
    } else {
        Pdfium::bind_to_library(Pdfium::pdfium_platform_library_name_at_path("./"))
            .or_else(|_| Pdfium::bind_to_system_library())
    }
    .map_err(|e| format!("failed to bind pdfium library: {e}"))?;

    let pdfium = Pdfium::new(bindings);
    let doc = pdfium
        .load_pdf_from_file(input, None)
        .map_err(|e| format!("failed to open PDF with pdfium: {e}"))?;
    let total = doc.pages().len() as usize;
    if page_num > total {
        return Err(format!("page {page_num} is out of bounds (1..={total})"));
    }
    let page = doc
        .pages()
        .get((page_num - 1) as u16)
        .map_err(|e| format!("failed to load page {page_num}: {e}"))?;

    let target_width =
        (((page.width().value / 72.0) * dpi as f32).round() as i32).clamp(16, max_width as i32);
    let render_config = PdfRenderConfig::new()
        .set_target_width(target_width)
        .set_maximum_height(4096)
        .rotate_if_landscape(PdfPageRenderRotation::None, false);
    let bitmap = page
        .render_with_config(&render_config)
        .map_err(|e| format!("pdfium render failed: {e}"))?;
    let image = bitmap.as_image();
    let rgba = image.to_rgba8();
    let (width, height) = (rgba.width(), rgba.height());
    write_rgba_png(output, width, height, rgba.as_raw())?;

    Ok(ThumbnailOutput {
        page: page_num,
        width,
        height,
        engine: "pdfium",
    })
}

fn write_rgba_png(path: &Path, width: u32, height: u32, rgba: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create output directory: {e}"))?;
        }
    }
    let file = File::create(path)
        .map_err(|e| format!("failed to create PNG '{}': {e}", path.display()))?;
    let writer = BufWriter::new(file);
    let mut encoder = png::Encoder::new(writer, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut png_writer = encoder
        .write_header()
        .map_err(|e| format!("failed to write PNG header: {e}"))?;
    png_writer
        .write_image_data(rgba)
        .map_err(|e| format!("failed to write PNG image data: {e}"))?;
    Ok(())
}
