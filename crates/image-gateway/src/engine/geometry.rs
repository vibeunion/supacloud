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

pub(super) fn apply_exif_orientation(img: &RgbaBuffer, orientation: u32) -> RgbaBuffer {
    match orientation {
        2 => flip_rgba(img, true, false),
        3 => rotate_rgba_180(img),
        4 => flip_rgba(img, false, true),
        5 => {
            let r = rotate_rgba_270(img);
            flip_rgba(&r, true, false)
        }
        6 => rotate_rgba_90(img),
        7 => {
            let r = rotate_rgba_90(img);
            flip_rgba(&r, true, false)
        }
        8 => rotate_rgba_270(img),
        _ => img.clone(),
    }
}

pub(super) fn apply_icc_profiles(
    mut img: RgbaBuffer,
    source_bytes: &[u8],
    options: &TransformOptions,
) -> Result<RgbaBuffer, GatewayError> {
    if options.strip_color_profile != Some(false) || options.color_profile.is_some() {
        if let Some(info) = inspect_icc_profile(source_bytes) {
            if !info.is_srgb
                && matches!(
                    info.colorspace.as_str(),
                    "display-p3" | "adobe-rgb" | "bt2020" | "rgb" | "gray"
                )
            {
                if let Some(icc_bytes) = extract_icc_profile(source_bytes) {
                    if let Ok(converted) =
                        convert_rgba_to_srgb(&img.data, img.width, img.height, &icc_bytes)
                    {
                        img.data = converted;
                    }
                }
            }
        }
    }

    if let Some(ref target) = options.color_profile {
        let norm = target.trim().to_ascii_lowercase();
        if matches!(
            norm.as_str(),
            "p3" | "display-p3"
                | "display_p3"
                | "adobe-rgb"
                | "adobe_rgb"
                | "adobergb"
                | "bt2020"
                | "bt.2020"
                | "rec2020"
        ) {
            if let Ok(converted) =
                convert_srgb_to_named_profile(&img.data, img.width, img.height, &norm)
            {
                img.data = converted;
            }
        }
    }

    Ok(img)
}

pub(super) fn apply_trim(
    img: RgbaBuffer,
    trim: &crate::types::TrimOptions,
) -> Result<RgbaBuffer, GatewayError> {
    if img.width <= 2 || img.height <= 2 {
        return Ok(img);
    }
    let color = trim
        .color
        .as_deref()
        .map(|c| parse_rgba_color(Some(c), "#00000000"));
    let rect = trim_bounds(
        &img.data,
        img.width,
        img.height,
        &TrimParams {
            threshold: trim.threshold.max(0.0),
            color,
            equal_horizontal: trim.equal_horizontal,
            equal_vertical: trim.equal_vertical,
        },
    )
    .map_err(|err| GatewayError::unprocessable(err.to_string()))?;
    if rect.x == 0 && rect.y == 0 && rect.width == img.width && rect.height == img.height {
        return Ok(img);
    }
    Ok(crop_rgba(&img, rect))
}

pub(super) fn dimension_value(value: f64, full_size: u32) -> u32 {
    if value <= 0.0 {
        return full_size;
    }
    if value < 1.0 {
        return ((full_size as f64 * value).round() as u32).max(1);
    }
    (value.round() as u32).clamp(1, full_size)
}

pub fn gravity_rect(
    source_width: u32,
    source_height: u32,
    crop_width: u32,
    crop_height: u32,
    gravity: Option<&Gravity>,
) -> CropRect {
    let w = crop_width.clamp(1, source_width);
    let h = crop_height.clamp(1, source_height);
    let kind = gravity.map(|g| g.kind).unwrap_or(GravityType::Ce);

    let (mut x, mut y) = match kind {
        GravityType::Fp => {
            let gx = gravity.and_then(|g| g.x).unwrap_or(0.5);
            let gy = gravity.and_then(|g| g.y).unwrap_or(0.5);
            (
                gx * source_width as f64 - w as f64 / 2.0,
                gy * source_height as f64 - h as f64 / 2.0,
            )
        }
        GravityType::Sm | GravityType::Obj | GravityType::Objw => (
            (source_width - w) as f64 / 2.0,
            (source_height - h) as f64 / 2.0,
        ),
        _ => {
            let horiz = match kind {
                GravityType::We | GravityType::Nowe | GravityType::Sowe => 0.0,
                GravityType::Ea | GravityType::Noea | GravityType::Soea => {
                    (source_width - w) as f64
                }
                _ => (source_width - w) as f64 / 2.0,
            };
            let vert = match kind {
                GravityType::No | GravityType::Nowe | GravityType::Noea => 0.0,
                GravityType::So | GravityType::Sowe | GravityType::Soea => {
                    (source_height - h) as f64
                }
                _ => (source_height - h) as f64 / 2.0,
            };
            (horiz, vert)
        }
    };

    if kind != GravityType::Fp {
        let ox = gravity.and_then(|g| g.x).unwrap_or(0.0);
        let oy = gravity.and_then(|g| g.y).unwrap_or(0.0);
        if ox != 0.0 {
            x += if ox.abs() >= 1.0 {
                ox
            } else {
                ox * (source_width - w) as f64
            };
        }
        if oy != 0.0 {
            y += if oy.abs() >= 1.0 {
                oy
            } else {
                oy * (source_height - h) as f64
            };
        }
    }

    CropRect {
        x: x.round().clamp(0.0, (source_width - w) as f64) as u32,
        y: y.round().clamp(0.0, (source_height - h) as f64) as u32,
        width: w,
        height: h,
    }
}

pub fn crop_rgba(img: &RgbaBuffer, rect: CropRect) -> RgbaBuffer {
    let x = rect.x.min(img.width.saturating_sub(1));
    let y = rect.y.min(img.height.saturating_sub(1));
    let w = rect.width.clamp(1, img.width - x);
    let h = rect.height.clamp(1, img.height - y);
    if x == 0 && y == 0 && w == img.width && h == img.height {
        return img.clone();
    }
    let mut out = vec![0u8; (w as usize) * (h as usize) * 4];
    let src_stride = (img.width as usize) * 4;
    let dst_stride = (w as usize) * 4;
    for row in 0..h as usize {
        let src_start = ((y as usize) + row) * src_stride + (x as usize) * 4;
        let dst_start = row * dst_stride;
        out[dst_start..dst_start + dst_stride]
            .copy_from_slice(&img.data[src_start..src_start + dst_stride]);
    }
    RgbaBuffer {
        data: out,
        width: w,
        height: h,
    }
}

pub fn resize_rgba(
    img: &RgbaBuffer,
    target_w: u32,
    target_h: u32,
    filter: ResizeFilter,
) -> Result<RgbaBuffer, GatewayError> {
    if target_w == img.width && target_h == img.height {
        return Ok(img.clone());
    }
    let tw = target_w.max(1);
    let th = target_h.max(1);

    let src = FirImage::from_vec_u8(img.width, img.height, img.data.clone(), PixelType::U8x4)
        .map_err(|err| GatewayError::internal(err.to_string()))?;
    let mut dst = FirImage::new(tw, th, PixelType::U8x4);

    let alg = match filter {
        ResizeFilter::Nearest => ResizeAlg::Convolution(FirFilterType::Box),
        ResizeFilter::Linear => ResizeAlg::Convolution(FirFilterType::Bilinear),
        ResizeFilter::Cubic => ResizeAlg::Convolution(FirFilterType::CatmullRom),
        ResizeFilter::Lanczos2 | ResizeFilter::Lanczos3 => {
            ResizeAlg::Convolution(FirFilterType::Lanczos3)
        }
    };

    let mut resizer = Resizer::new();
    let opts = ResizeOptions::new().resize_alg(alg);
    resizer
        .resize(&src, &mut dst, Some(&opts))
        .map_err(|err| GatewayError::internal(err.to_string()))?;

    Ok(RgbaBuffer {
        data: dst.into_vec(),
        width: tw,
        height: th,
    })
}

#[cfg(feature = "candle")]
pub(crate) fn gateway_candle_error(
    context: &str,
    error: supacloud_image_core::candle::CandleError,
) -> GatewayError {
    match error {
        supacloud_image_core::candle::CandleError::Busy(reason) => {
            GatewayError::service_unavailable(format!("{context}: {reason}")).with_retry_after(1)
        }
        other => GatewayError::unprocessable(format!("{context}: {other}")),
    }
}

pub(super) fn run_candle_detections(
    img: &RgbaBuffer,
    options: &TransformOptions,
) -> Result<Vec<crate::detections::DetectionBox>, GatewayError> {
    let model_path = options
        .object_detection_model_path
        .as_deref()
        .filter(|p| !p.trim().is_empty())
        .ok_or_else(|| {
            GatewayError::unprocessable(
                "object detection requires IMGPROXY_OBJECT_DETECTION_NET (and Candle build)",
            )
        })?;
    #[cfg(not(feature = "candle"))]
    {
        let _ = (img, model_path);
        Err(GatewayError::unprocessable(
            "object detection requires Candle build (supacloud-image-candle)",
        ))
    }
    #[cfg(feature = "candle")]
    {
        let mut png_bytes = Vec::new();
        PngEncoder::new(&mut png_bytes)
            .write_image(&img.data, img.width, img.height, ExtendedColorType::Rgba8)
            .map_err(|err| GatewayError::internal(err.to_string()))?;
        let detections = supacloud_image_core::candle::detect_with_config(
            &png_bytes,
            &supacloud_image_core::candle::DetectConfig {
                model_path,
                net_type: &options.object_detection_net_type,
                input_size: options.object_detection_net_size,
                threads: options.candle_threads.unwrap_or(1),
                confidence_threshold: options.object_detection_confidence.unwrap_or(0.2),
                nms_threshold: options.object_detection_nms_threshold,
                swap_rb: options.object_detection_swap_rb,
                normalization: &options.object_detection_normalization,
                layout: &options.object_detection_layout,
                letterbox: options.object_detection_letterbox,
                output_schema: &options.object_detection_output_schema,
            },
        )
        .map_err(|err| gateway_candle_error("Object detection failed", err))?;
        Ok(detections
            .into_iter()
            .map(|d| crate::detections::DetectionBox {
                x: d.x,
                y: d.y,
                width: d.width,
                height: d.height,
                score: d.score,
                class_id: d.class_id,
            })
            .collect())
    }
}

pub(super) fn object_focus_rect_for_size(
    img: &RgbaBuffer,
    cw: u32,
    ch: u32,
    gravity: Option<&Gravity>,
    options: &TransformOptions,
) -> Result<Option<CropRect>, GatewayError> {
    let cw = cw.clamp(1, img.width);
    let ch = ch.clamp(1, img.height);
    let detections = run_candle_detections(img, options)?;
    if detections.is_empty() {
        return Ok(None);
    }

    let (classes, weights) = gravity
        .map(|g| (g.classes.as_slice(), g.weights.as_slice()))
        .unwrap_or((&[], &[]));

    let mut wx = 0.0_f64;
    let mut wy = 0.0_f64;
    let mut total_w = 0.0_f64;
    for det in detections {
        let Some(class_w) = crate::detections::class_weight_for_gravity_with(
            det.class_id,
            classes,
            weights,
            &options.object_class_names,
            &options.object_class_weights,
        ) else {
            continue;
        };
        let weight = (det.score as f64).max(0.01) * class_w;
        wx += (det.x as f64 + det.width as f64 / 2.0) * weight;
        wy += (det.y as f64 + det.height as f64 / 2.0) * weight;
        total_w += weight;
    }
    if total_w <= 0.0 {
        return Ok(None);
    }
    let cx = wx / total_w;
    let cy = wy / total_w;

    let fallback_pos = Gravity {
        kind: GravityType::Ce,
        x: None,
        y: None,
        classes: Vec::new(),
        weights: Vec::new(),
    };
    let pos = options.objects_position.as_ref().unwrap_or(&fallback_pos);
    let (anchor_x, anchor_y) = match pos.kind {
        GravityType::Fp => (pos.x.unwrap_or(0.5), pos.y.unwrap_or(0.5)),
        GravityType::No => (0.5, 0.0),
        GravityType::So => (0.5, 1.0),
        GravityType::Ea => (1.0, 0.5),
        GravityType::We => (0.0, 0.5),
        GravityType::Noea => (1.0, 0.0),
        GravityType::Nowe => (0.0, 0.0),
        GravityType::Soea => (1.0, 1.0),
        GravityType::Sowe => (0.0, 1.0),
        _ => (0.5, 0.5),
    };
    let ox = pos.x.unwrap_or(0.0);
    let oy = pos.y.unwrap_or(0.0);
    let mut x = cx - anchor_x * cw as f64;
    let mut y = cy - anchor_y * ch as f64;
    if ox != 0.0 {
        x += if ox.abs() >= 1.0 {
            ox
        } else {
            ox * (img.width.saturating_sub(cw)) as f64
        };
    }
    if oy != 0.0 {
        y += if oy.abs() >= 1.0 {
            oy
        } else {
            oy * (img.height.saturating_sub(ch)) as f64
        };
    }
    Ok(Some(CropRect {
        x: x.round().clamp(0.0, img.width.saturating_sub(cw) as f64) as u32,
        y: y.round().clamp(0.0, img.height.saturating_sub(ch) as f64) as u32,
        width: cw,
        height: ch,
    }))
}

pub(super) fn detect_object_focus_rect(
    img: &RgbaBuffer,
    target_w: u32,
    target_h: u32,
    options: &TransformOptions,
) -> Result<Option<CropRect>, GatewayError> {
    let target_aspect = target_w as f64 / target_h as f64;
    let orig_aspect = img.width as f64 / img.height as f64;
    let (cw, ch) = if orig_aspect > target_aspect {
        (
            ((img.height as f64 * target_aspect).round() as u32).clamp(1, img.width),
            img.height,
        )
    } else {
        (
            img.width,
            ((img.width as f64 / target_aspect).round() as u32).clamp(1, img.height),
        )
    };
    object_focus_rect_for_size(img, cw, ch, options.gravity.as_ref(), options)
}

pub(super) fn crop_objects_rect(
    img: &RgbaBuffer,
    crop: &crate::types::CropObjectsOptions,
    options: &TransformOptions,
) -> Result<Option<CropRect>, GatewayError> {
    let detections = run_candle_detections(img, options)?;
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut matched = 0usize;
    for det in detections {
        if !crate::detections::matches_class_filter_with(
            det.class_id,
            &crop.classes,
            &options.object_class_names,
        ) {
            continue;
        }
        min_x = min_x.min(det.x as f64);
        min_y = min_y.min(det.y as f64);
        max_x = max_x.max((det.x + det.width) as f64);
        max_y = max_y.max((det.y + det.height) as f64);
        matched += 1;
    }
    if matched == 0 || !min_x.is_finite() || !min_y.is_finite() {
        return Ok(None);
    }
    let cx = (min_x + max_x) / 2.0;
    let cy = (min_y + max_y) / 2.0;
    let bw = ((max_x - min_x) * crop.scale_factor).max(1.0);
    let bh = ((max_y - min_y) * crop.scale_factor).max(1.0);
    let w = bw.round().clamp(1.0, img.width as f64) as u32;
    let h = bh.round().clamp(1.0, img.height as f64) as u32;
    let x = (cx - w as f64 / 2.0)
        .round()
        .clamp(0.0, img.width.saturating_sub(w) as f64) as u32;
    let y = (cy - h as f64 / 2.0)
        .round()
        .clamp(0.0, img.height.saturating_sub(h) as f64) as u32;
    Ok(Some(CropRect {
        x,
        y,
        width: w,
        height: h,
    }))
}

pub(super) fn apply_resize(
    mut img: RgbaBuffer,
    options: &TransformOptions,
) -> Result<(RgbaBuffer, Option<(u32, u32)>), GatewayError> {
    let zoom_x = options.zoom.unwrap_or(1.0);
    let zoom_y = options.zoom_y.unwrap_or(zoom_x);
    let dpr = options.dpr.unwrap_or(1.0);
    if options.width.is_none() && options.height.is_none() {
        if options.zoom.is_none() && options.zoom_y.is_none() {
            return Ok((img, None));
        }
        let target_w = ((img.width as f64 * zoom_x * dpr).round() as u32).max(1);
        let target_h = ((img.height as f64 * zoom_y * dpr).round() as u32).max(1);
        if target_w == img.width && target_h == img.height {
            return Ok((img, None));
        }
        let resized = resize_rgba(
            &img,
            target_w,
            target_h,
            options.resize_filter.unwrap_or(ResizeFilter::Lanczos3),
        )?;
        return Ok((resized, Some((target_w, target_h))));
    }
    let mut target_w = options
        .width
        .map(|w| (w as f64 * dpr).round() as u32)
        .unwrap_or(0);
    let mut target_h = options
        .height
        .map(|h| (h as f64 * dpr).round() as u32)
        .unwrap_or(0);
    if target_w == 0 {
        target_w = ((img.width as f64 * target_h as f64 / img.height as f64).round() as u32).max(1);
    }
    if target_h == 0 {
        target_h = ((img.height as f64 * target_w as f64 / img.width as f64).round() as u32).max(1);
    }
    target_w = ((target_w as f64 * zoom_x).round() as u32).max(1);
    target_h = ((target_h as f64 * zoom_y).round() as u32).max(1);

    let rtype = options.resize_type.unwrap_or_else(|| {
        if options.fit_in {
            ResizeType::Fit
        } else if options.stretch {
            ResizeType::Force
        } else if options.smart
            || options
                .gravity
                .as_ref()
                .is_some_and(|g| g.kind == GravityType::Sm)
        {
            ResizeType::Smart
        } else {
            ResizeType::Fill
        }
    });

    let smart_gravity = options.gravity.as_ref().is_some_and(|g| {
        matches!(
            g.kind,
            GravityType::Sm | GravityType::Obj | GravityType::Objw
        )
    });

    if rtype == ResizeType::Smart || smart_gravity {
        let obj_gravity = options
            .gravity
            .as_ref()
            .is_some_and(|g| matches!(g.kind, GravityType::Obj | GravityType::Objw));
        let obj_rect = if obj_gravity {
            detect_object_focus_rect(&img, target_w, target_h, options)?
        } else {
            None
        };

        let rect = match obj_rect {
            Some(r) => r,
            None if obj_gravity && !options.object_detection_fallback_to_smart_crop => {
                let target_aspect = target_w as f64 / target_h as f64;
                let orig_aspect = img.width as f64 / img.height as f64;
                let (cw, ch) = if orig_aspect > target_aspect {
                    (
                        ((img.height as f64 * target_aspect).round() as u32).clamp(1, img.width),
                        img.height,
                    )
                } else {
                    (
                        img.width,
                        ((img.width as f64 / target_aspect).round() as u32).clamp(1, img.height),
                    )
                };
                gravity_rect(img.width, img.height, cw, ch, None)
            }
            None => {
                let scale = 256.0 / img.width.max(img.height) as f64;
                let sw = ((img.width as f64 * scale).round() as u32).max(1);
                let sh = ((img.height as f64 * scale).round() as u32).max(1);
                let small = resize_rgba(&img, sw, sh, ResizeFilter::Linear)?;
                smart_crop_rect_rgba(
                    &small.data,
                    small.width,
                    small.height,
                    img.width,
                    img.height,
                    target_w,
                    target_h,
                )
                .map_err(|err| GatewayError::internal(err.to_string()))?
            }
        };

        if rect.width != img.width || rect.height != img.height {
            img = crop_rgba(&img, rect);
        }
    }

    let mut actual_type = rtype;
    if rtype == ResizeType::Auto {
        let src_landscape = img.width >= img.height;
        let dst_landscape = target_w >= target_h;
        actual_type = if src_landscape == dst_landscape {
            ResizeType::Fill
        } else {
            ResizeType::Fit
        };
    }
    if rtype == ResizeType::Smart {
        actual_type = ResizeType::Fill;
    }

    let mut scale = if actual_type == ResizeType::Fit {
        (target_w as f64 / img.width as f64).min(target_h as f64 / img.height as f64)
    } else {
        (target_w as f64 / img.width as f64).max(target_h as f64 / img.height as f64)
    };
    if options.enlarge != Some(true) && scale > 1.0 {
        scale = 1.0;
    }

    let (result_w, result_h) = if actual_type == ResizeType::Force {
        (target_w, target_h)
    } else {
        (
            ((img.width as f64 * scale).round() as u32).max(1),
            ((img.height as f64 * scale).round() as u32).max(1),
        )
    };

    if result_w != img.width || result_h != img.height {
        img = resize_rgba(
            &img,
            result_w,
            result_h,
            options.resize_filter.unwrap_or(ResizeFilter::Lanczos3),
        )?;
    }

    if actual_type == ResizeType::Fill || actual_type == ResizeType::FillDown {
        let crop_w = target_w.min(img.width);
        let crop_h = target_h.min(img.height);
        if crop_w != img.width || crop_h != img.height {
            let rect = gravity_rect(
                img.width,
                img.height,
                crop_w,
                crop_h,
                options.gravity.as_ref(),
            );
            img = crop_rgba(&img, rect);
        } else if actual_type == ResizeType::FillDown
            && img.width < target_w
            && img.height < target_h
        {
            let aspect = target_w as f64 / target_h as f64;
            let mut cw = img.width;
            let mut ch = (cw as f64 / aspect).round() as u32;
            if ch > img.height {
                ch = img.height;
                cw = (ch as f64 * aspect).round() as u32;
            }
            if cw != img.width || ch != img.height {
                let rect = gravity_rect(img.width, img.height, cw, ch, options.gravity.as_ref());
                img = crop_rgba(&img, rect);
            }
        }
    }

    Ok((img, Some((target_w, target_h))))
}

pub(super) fn apply_extend(
    img: RgbaBuffer,
    options: &TransformOptions,
    target: Option<(u32, u32)>,
) -> Result<RgbaBuffer, GatewayError> {
    let Some((mut tw, mut th)) = target else {
        return Ok(img);
    };
    if tw == 0 && th == 0 {
        return Ok(img);
    }
    if tw == 0 {
        tw = (th as f64 * (img.width as f64 / img.height as f64)).round() as u32;
    }
    if th == 0 {
        th = (tw as f64 * (img.height as f64 / img.width as f64)).round() as u32;
    }

    if options.extend_aspect_ratio {
        let aspect = tw as f64 / th.max(1) as f64;
        if (img.width as f64 / img.height as f64) > aspect {
            th = (tw as f64 / aspect).round() as u32;
        } else {
            tw = (th as f64 * aspect).round() as u32;
        }
    }

    if img.width >= tw && img.height >= th {
        return Ok(img);
    }

    let bg = parse_rgba_color(
        options.background.as_deref(),
        default_background(options.format),
    );
    let fallback_ce = Gravity {
        kind: GravityType::Ce,
        x: None,
        y: None,
        classes: Vec::new(),
        weights: Vec::new(),
    };
    let gravity = options
        .extend_gravity
        .as_ref()
        .or(options.gravity.as_ref())
        .unwrap_or(&fallback_ce);
    let rect = gravity_rect(tw, th, img.width, img.height, Some(gravity));
    let data = pad_or_extend_rgba(
        &img.data,
        img.width,
        img.height,
        tw,
        th,
        rect.x as i32,
        rect.y as i32,
        bg,
    )
    .map_err(|err| GatewayError::unprocessable(err.to_string()))?;
    Ok(RgbaBuffer {
        data,
        width: tw,
        height: th,
    })
}

pub(super) fn apply_minimum_dimensions(
    img: RgbaBuffer,
    options: &TransformOptions,
) -> Result<RgbaBuffer, GatewayError> {
    let sx = options
        .min_width
        .map(|mw| mw as f64 / img.width as f64)
        .unwrap_or(1.0);
    let sy = options
        .min_height
        .map(|mh| mh as f64 / img.height as f64)
        .unwrap_or(1.0);
    let scale = sx.max(sy);
    if scale <= 1.0 {
        return Ok(img);
    }
    let w = ((img.width as f64 * scale).round() as u32).max(1);
    let h = ((img.height as f64 * scale).round() as u32).max(1);
    resize_rgba(&img, w, h, ResizeFilter::Lanczos3)
}

pub(super) fn rotate_rgba_90(img: &RgbaBuffer) -> RgbaBuffer {
    let out_w = img.height;
    let out_h = img.width;
    let mut out = vec![0u8; img.data.len()];
    for y in 0..img.height as usize {
        for x in 0..img.width as usize {
            let dst_x = img.height as usize - 1 - y;
            let dst_y = x;
            let s = (y * img.width as usize + x) * 4;
            let d = (dst_y * out_w as usize + dst_x) * 4;
            out[d..d + 4].copy_from_slice(&img.data[s..s + 4]);
        }
    }
    RgbaBuffer {
        data: out,
        width: out_w,
        height: out_h,
    }
}

pub(super) fn rotate_rgba_180(img: &RgbaBuffer) -> RgbaBuffer {
    let mut out = vec![0u8; img.data.len()];
    let w = img.width as usize;
    let h = img.height as usize;
    for y in 0..h {
        for x in 0..w {
            let s = (y * w + x) * 4;
            let d = ((h - 1 - y) * w + (w - 1 - x)) * 4;
            out[d..d + 4].copy_from_slice(&img.data[s..s + 4]);
        }
    }
    RgbaBuffer {
        data: out,
        width: img.width,
        height: img.height,
    }
}

pub(super) fn rotate_rgba_270(img: &RgbaBuffer) -> RgbaBuffer {
    let out_w = img.height;
    let out_h = img.width;
    let mut out = vec![0u8; img.data.len()];
    for y in 0..img.height as usize {
        for x in 0..img.width as usize {
            let dst_x = y;
            let dst_y = img.width as usize - 1 - x;
            let s = (y * img.width as usize + x) * 4;
            let d = (dst_y * out_w as usize + dst_x) * 4;
            out[d..d + 4].copy_from_slice(&img.data[s..s + 4]);
        }
    }
    RgbaBuffer {
        data: out,
        width: out_w,
        height: out_h,
    }
}

pub(super) fn flip_rgba(img: &RgbaBuffer, horizontal: bool, vertical: bool) -> RgbaBuffer {
    if !horizontal && !vertical {
        return img.clone();
    }
    let w = img.width as usize;
    let h = img.height as usize;
    let mut out = vec![0u8; img.data.len()];
    for y in 0..h {
        let dy = if vertical { h - 1 - y } else { y };
        for x in 0..w {
            let dx = if horizontal { w - 1 - x } else { x };
            let s = (y * w + x) * 4;
            let d = (dy * w + dx) * 4;
            out[d..d + 4].copy_from_slice(&img.data[s..s + 4]);
        }
    }
    RgbaBuffer {
        data: out,
        width: img.width,
        height: img.height,
    }
}

pub(super) fn rotate_rgba_arbitrary(
    img: &RgbaBuffer,
    degrees: f64,
) -> Result<RgbaBuffer, GatewayError> {
    if img.width == 0 || img.height == 0 {
        return Ok(img.clone());
    }
    let rad = degrees.to_radians();
    let (sin, cos) = rad.sin_cos();
    let w = img.width as f64;
    let h = img.height as f64;
    let out_w = (w * cos.abs() + h * sin.abs()).ceil().max(1.0) as u32;
    let out_h = (w * sin.abs() + h * cos.abs()).ceil().max(1.0) as u32;
    let mut out = vec![0u8; (out_w as usize) * (out_h as usize) * 4];
    let cx_out = out_w as f64 / 2.0;
    let cy_out = out_h as f64 / 2.0;
    let cx_in = w / 2.0;
    let cy_in = h / 2.0;
    let sample = |x: i32, y: i32| -> [f64; 4] {
        if x < 0 || y < 0 || x >= img.width as i32 || y >= img.height as i32 {
            return [0.0, 0.0, 0.0, 0.0];
        }
        let idx = ((y as usize) * (img.width as usize) + x as usize) * 4;
        [
            img.data[idx] as f64,
            img.data[idx + 1] as f64,
            img.data[idx + 2] as f64,
            img.data[idx + 3] as f64,
        ]
    };
    for oy in 0..out_h {
        for ox in 0..out_w {
            let dx = ox as f64 + 0.5 - cx_out;
            let dy = oy as f64 + 0.5 - cy_out;
            // inverse rotation
            let sx = dx * cos + dy * sin + cx_in;
            let sy = -dx * sin + dy * cos + cy_in;
            let x0 = (sx - 0.5).floor();
            let y0 = (sy - 0.5).floor();
            let fx = sx - 0.5 - x0;
            let fy = sy - 0.5 - y0;
            let x0 = x0 as i32;
            let y0 = y0 as i32;
            let p00 = sample(x0, y0);
            let p10 = sample(x0 + 1, y0);
            let p01 = sample(x0, y0 + 1);
            let p11 = sample(x0 + 1, y0 + 1);
            let dst = ((oy as usize) * (out_w as usize) + ox as usize) * 4;
            for c in 0..4 {
                let top = p00[c] * (1.0 - fx) + p10[c] * fx;
                let bottom = p01[c] * (1.0 - fx) + p11[c] * fx;
                let v = top * (1.0 - fy) + bottom * fy;
                out[dst + c] = v.round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    Ok(RgbaBuffer {
        data: out,
        width: out_w,
        height: out_h,
    })
}

pub(super) fn apply_orientation(mut img: RgbaBuffer, options: &TransformOptions) -> RgbaBuffer {
    let flip_combined = if options.flip_horizontal && options.flip_vertical {
        180
    } else {
        0
    };
    let degrees = (options.rotate_deg.unwrap_or(0) + flip_combined).rem_euclid(360);
    let flip_h = options.flip_horizontal && !options.flip_vertical;
    let flip_v = options.flip_vertical && !options.flip_horizontal;

    img = match degrees {
        90 => rotate_rgba_90(&img),
        180 => rotate_rgba_180(&img),
        270 => rotate_rgba_270(&img),
        _ => img,
    };
    if flip_h || flip_v {
        img = flip_rgba(&img, flip_h, flip_v);
    }
    img
}
