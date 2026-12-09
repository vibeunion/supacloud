use std::f32::consts::PI;
use std::path::Path;

use ab_glyph::{point, Font, FontRef, PxScale, ScaleFont};
use lopdf::content::{Content, Operation};
use lopdf::{dictionary, Document, Object, ObjectId, Stream};
use serde::Serialize;

use crate::ops::{load_pdf, save_pdf};
use crate::pages::{materialize_page_attributes, page_media_box};

#[derive(Clone, Debug)]
pub struct WatermarkOptions {
    pub text: String,
    pub opacity: f32,
    pub angle: f32,
    pub font_size: f32,
    pub tile: bool,
    pub font_path: Option<std::path::PathBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatermarkOutput {
    pub page_count: u32,
    pub mode: &'static str,
    pub tiled: bool,
}

struct RasterizedWatermark {
    width: u32,
    height: u32,
    rgb_bytes: Vec<u8>,
    alpha_bytes: Vec<u8>,
}

pub fn run_watermark(
    input: &Path,
    output: &Path,
    options: &WatermarkOptions,
) -> Result<WatermarkOutput, String> {
    if options.text.trim().is_empty() {
        return Err("watermark --text must not be empty".to_string());
    }
    if !(0.01..=1.0).contains(&options.opacity) {
        return Err("watermark --opacity must be between 0.01 and 1.0".to_string());
    }
    if !(-180.0..=180.0).contains(&options.angle) {
        return Err("watermark --angle must be between -180 and 180".to_string());
    }
    if !(6.0..=200.0).contains(&options.font_size) {
        return Err("watermark --font-size must be between 6 and 200".to_string());
    }
    if options.font_path.is_none() && !options.text.is_ascii() {
        return Err(
            "non-ASCII watermark text requires --font PATH to a TTF/OTF font file".to_string(),
        );
    }

    let mut doc = load_pdf(input)?;
    if doc.is_encrypted() {
        return Err("encrypted PDF is not supported".to_string());
    }

    let page_ids: Vec<ObjectId> = doc.get_pages().into_values().collect();
    if page_ids.is_empty() {
        return Err("PDF has 0 pages".to_string());
    }

    let gs_id = doc.add_object(dictionary! {
        "Type" => "ExtGState",
        "ca" => options.opacity,
        "CA" => options.opacity,
    });

    let mode: &'static str;
    let font_or_xobject = if let Some(font_path) = &options.font_path {
        mode = "font-overlay";
        let raster = rasterize_text_bitmap(font_path, &options.text, options.font_size)?;
        let alpha_id = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => raster.width as i64,
                "Height" => raster.height as i64,
                "ColorSpace" => "DeviceGray",
                "BitsPerComponent" => 8,
            },
            raster.alpha_bytes,
        ));
        let img_id = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => raster.width as i64,
                "Height" => raster.height as i64,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8,
                "SMask" => alpha_id,
            },
            raster.rgb_bytes,
        ));
        WatermarkAsset::Bitmap {
            xobject_id: img_id,
            width_pts: raster.width as f32 * 0.5,
            height_pts: raster.height as f32 * 0.5,
        }
    } else {
        mode = "vector-ascii";
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
            "Encoding" => "WinAnsiEncoding",
        });
        WatermarkAsset::VectorFont { font_id }
    };

    for &page_id in &page_ids {
        let materialized = materialize_page_attributes(&doc, page_id)
            .map_err(|e| format!("failed to materialize page attributes: {e}"))?;
        doc.objects
            .insert(page_id, Object::Dictionary(materialized));

        let media_box = page_media_box(&doc, page_id)?;
        attach_watermark_resources(&mut doc, page_id, gs_id, &font_or_xobject)?;

        let overlay_ops = build_overlay_operations(media_box, options, &font_or_xobject);
        let overlay_bytes = Content {
            operations: overlay_ops,
        }
        .encode()
        .map_err(|e| format!("failed to encode watermark content stream: {e}"))?;
        let overlay_id = doc.add_object(Stream::new(dictionary! {}, overlay_bytes));
        append_content_stream(&mut doc, page_id, overlay_id)?;
    }

    save_pdf(&mut doc, output)?;

    Ok(WatermarkOutput {
        page_count: page_ids.len() as u32,
        mode,
        tiled: options.tile,
    })
}

enum WatermarkAsset {
    VectorFont {
        font_id: ObjectId,
    },
    Bitmap {
        xobject_id: ObjectId,
        width_pts: f32,
        height_pts: f32,
    },
}

fn attach_watermark_resources(
    doc: &mut Document,
    page_id: ObjectId,
    gs_id: ObjectId,
    asset: &WatermarkAsset,
) -> Result<(), String> {
    let resources_ref = doc
        .get_dictionary(page_id)
        .map_err(|e| format!("missing page dictionary: {e}"))?
        .get(b"Resources")
        .ok()
        .cloned();

    let mut resources_dict = match resources_ref {
        Some(Object::Reference(res_id)) => doc
            .get_dictionary(res_id)
            .map_err(|e| format!("failed to read Resources dict: {e}"))?
            .clone(),
        Some(Object::Dictionary(dict)) => dict,
        _ => lopdf::Dictionary::new(),
    };

    let mut ext_g_state = match resources_dict.get(b"ExtGState").ok().cloned() {
        Some(Object::Reference(id)) => doc
            .get_dictionary(id)
            .map_err(|e| format!("failed to read ExtGState dict: {e}"))?
            .clone(),
        Some(Object::Dictionary(dict)) => dict,
        _ => lopdf::Dictionary::new(),
    };
    ext_g_state.set("SupaWmGs", gs_id);
    resources_dict.set("ExtGState", ext_g_state);

    match asset {
        WatermarkAsset::VectorFont { font_id } => {
            let mut fonts = match resources_dict.get(b"Font").ok().cloned() {
                Some(Object::Reference(id)) => doc
                    .get_dictionary(id)
                    .map_err(|e| format!("failed to read Font dict: {e}"))?
                    .clone(),
                Some(Object::Dictionary(dict)) => dict,
                _ => lopdf::Dictionary::new(),
            };
            fonts.set("SupaWmFont", *font_id);
            resources_dict.set("Font", fonts);
        }
        WatermarkAsset::Bitmap { xobject_id, .. } => {
            let mut xobjects = match resources_dict.get(b"XObject").ok().cloned() {
                Some(Object::Reference(id)) => doc
                    .get_dictionary(id)
                    .map_err(|e| format!("failed to read XObject dict: {e}"))?
                    .clone(),
                Some(Object::Dictionary(dict)) => dict,
                _ => lopdf::Dictionary::new(),
            };
            xobjects.set("SupaWmImg", *xobject_id);
            resources_dict.set("XObject", xobjects);
        }
    }

    let resources_id = doc.add_object(Object::Dictionary(resources_dict));
    let page_dict = doc
        .get_dictionary_mut(page_id)
        .map_err(|e| format!("missing page dict: {e}"))?;
    page_dict.set("Resources", resources_id);
    Ok(())
}

fn append_content_stream(
    doc: &mut Document,
    page_id: ObjectId,
    overlay_id: ObjectId,
) -> Result<(), String> {
    let existing = doc
        .get_dictionary(page_id)
        .map_err(|e| format!("missing page dict: {e}"))?
        .get(b"Contents")
        .ok()
        .cloned();

    let new_contents = match existing {
        None | Some(Object::Null) => Object::Reference(overlay_id),
        Some(Object::Reference(id)) => {
            Object::Array(vec![Object::Reference(id), Object::Reference(overlay_id)])
        }
        Some(Object::Array(mut arr)) => {
            arr.push(Object::Reference(overlay_id));
            Object::Array(arr)
        }
        Some(other) => {
            let existing_id = doc.add_object(other);
            Object::Array(vec![
                Object::Reference(existing_id),
                Object::Reference(overlay_id),
            ])
        }
    };

    let page_dict = doc
        .get_dictionary_mut(page_id)
        .map_err(|e| format!("missing page dict: {e}"))?;
    page_dict.set("Contents", new_contents);
    Ok(())
}

fn build_overlay_operations(
    media_box: [f32; 4],
    options: &WatermarkOptions,
    asset: &WatermarkAsset,
) -> Vec<Operation> {
    let [x0, y0, x1, y1] = media_box;
    let width = (x1 - x0).abs().max(1.0);
    let height = (y1 - y0).abs().max(1.0);
    let min_x = x0.min(x1);
    let min_y = y0.min(y1);

    let positions: Vec<(f32, f32)> = if options.tile {
        let cols = 3usize;
        let rows = 4usize;
        let mut pts = Vec::with_capacity(cols * rows);
        for r in 0..rows {
            for c in 0..cols {
                let cx = min_x + width * ((c as f32 + 0.5) / cols as f32);
                let cy = min_y + height * ((r as f32 + 0.5) / rows as f32);
                pts.push((cx, cy));
            }
        }
        pts
    } else {
        vec![(min_x + width * 0.5, min_y + height * 0.5)]
    };

    let rad = options.angle * PI / 180.0;
    let cos_a = rad.cos();
    let sin_a = rad.sin();

    let mut ops = vec![
        Operation::new("q", vec![]),
        Operation::new("gs", vec!["SupaWmGs".into()]),
    ];

    match asset {
        WatermarkAsset::VectorFont { .. } => {
            let approx_text_width = (options.text.len() as f32) * options.font_size * 0.52;
            let half_w = approx_text_width * 0.5;
            let half_h = options.font_size * 0.35;

            ops.push(Operation::new(
                "rg",
                vec![0.35.into(), 0.35.into(), 0.35.into()],
            ));

            for (cx, cy) in positions {
                let tx = cx - (half_w * cos_a - half_h * sin_a);
                let ty = cy - (half_w * sin_a + half_h * cos_a);
                ops.push(Operation::new("BT", vec![]));
                ops.push(Operation::new(
                    "Tf",
                    vec!["SupaWmFont".into(), options.font_size.into()],
                ));
                ops.push(Operation::new(
                    "Tm",
                    vec![
                        cos_a.into(),
                        sin_a.into(),
                        (-sin_a).into(),
                        cos_a.into(),
                        tx.into(),
                        ty.into(),
                    ],
                ));
                ops.push(Operation::new(
                    "Tj",
                    vec![Object::string_literal(options.text.as_bytes().to_vec())],
                ));
                ops.push(Operation::new("ET", vec![]));
            }
        }
        WatermarkAsset::Bitmap {
            width_pts,
            height_pts,
            ..
        } => {
            for (cx, cy) in positions {
                let hw = *width_pts * 0.5;
                let hh = *height_pts * 0.5;
                let tx = cx - (hw * cos_a - hh * sin_a);
                let ty = cy - (hw * sin_a + hh * cos_a);
                ops.push(Operation::new("q", vec![]));
                ops.push(Operation::new(
                    "cm",
                    vec![
                        (*width_pts * cos_a).into(),
                        (*width_pts * sin_a).into(),
                        (-*height_pts * sin_a).into(),
                        (*height_pts * cos_a).into(),
                        tx.into(),
                        ty.into(),
                    ],
                ));
                ops.push(Operation::new("Do", vec!["SupaWmImg".into()]));
                ops.push(Operation::new("Q", vec![]));
            }
        }
    }

    ops.push(Operation::new("Q", vec![]));
    ops
}

fn rasterize_text_bitmap(
    font_path: &Path,
    text: &str,
    font_size_pts: f32,
) -> Result<RasterizedWatermark, String> {
    if !font_path.is_file() {
        return Err(format!(
            "watermark font file does not exist: {}",
            font_path.display()
        ));
    }
    let font_bytes = std::fs::read(font_path)
        .map_err(|e| format!("failed to read font '{}': {e}", font_path.display()))?;
    let font = FontRef::try_from_slice(&font_bytes)
        .map_err(|e| format!("invalid TTF/OTF font '{}': {e}", font_path.display()))?;

    // Render at 2x resolution for crisp edges when placed at width_pts * 0.5.
    let px_scale = PxScale::from(font_size_pts * 2.0);
    let scaled = font.as_scaled(px_scale);
    let ascent = scaled.ascent();
    let descent = scaled.descent();
    let line_height = (ascent - descent).ceil().max(16.0);

    let mut glyphs = Vec::new();
    let mut caret_x = 8.0f32;
    let baseline_y = 8.0 + ascent;
    let mut prev_id = None;
    for ch in text.chars() {
        let id = scaled.glyph_id(ch);
        if let Some(prev) = prev_id {
            caret_x += scaled.kern(prev, id);
        }
        let glyph = id.with_scale_and_position(px_scale, point(caret_x, baseline_y));
        caret_x += scaled.h_advance(id);
        prev_id = Some(id);
        glyphs.push(glyph);
    }

    let width = (caret_x + 8.0).ceil().clamp(16.0, 4096.0) as u32;
    let height = (line_height + 16.0).ceil().clamp(16.0, 1024.0) as u32;
    let total_pixels = (width as usize) * (height as usize);
    let mut alpha_bytes = vec![0u8; total_pixels];

    for glyph in glyphs {
        if let Some(outlined) = font.outline_glyph(glyph) {
            let bounds = outlined.px_bounds();
            outlined.draw(|gx, gy, coverage| {
                let px = bounds.min.x.floor() as i32 + gx as i32;
                let py = bounds.min.y.floor() as i32 + gy as i32;
                if px >= 0 && px < width as i32 && py >= 0 && py < height as i32 {
                    let idx = (py as usize) * (width as usize) + (px as usize);
                    let val = (coverage.clamp(0.0, 1.0) * 255.0).round() as u8;
                    if val > alpha_bytes[idx] {
                        alpha_bytes[idx] = val;
                    }
                }
            });
        }
    }

    let mut rgb_bytes = Vec::with_capacity(total_pixels * 3);
    for _ in 0..total_pixels {
        rgb_bytes.extend_from_slice(&[90u8, 90u8, 90u8]);
    }

    Ok(RasterizedWatermark {
        width,
        height,
        rgb_bytes,
        alpha_bytes,
    })
}
