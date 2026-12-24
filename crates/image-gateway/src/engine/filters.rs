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

pub(super) fn apply_normalized_blur_areas(
    img: &mut RgbaBuffer,
    areas: &[crate::types::BlurArea],
    sigma: f32,
) -> Result<(), GatewayError> {
    if areas.is_empty() {
        return Ok(());
    }
    let buf = RgbaImage::from_raw(img.width, img.height, img.data.clone())
        .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
    let blurred = blur_rgba(buf, sigma);
    let w = img.width;
    let h = img.height;
    for area in areas {
        let left =
            ((area.left * w as f64).round() as i64).clamp(0, w.saturating_sub(1) as i64) as u32;
        let top =
            ((area.top * h as f64).round() as i64).clamp(0, h.saturating_sub(1) as i64) as u32;
        let aw = ((area.width * w as f64).round() as i64).clamp(1, (w - left) as i64) as u32;
        let ah = ((area.height * h as f64).round() as i64).clamp(1, (h - top) as i64) as u32;
        for py in top..top + ah {
            let row_start = ((py as usize) * (w as usize) + (left as usize)) * 4;
            let row_len = (aw as usize) * 4;
            img.data[row_start..row_start + row_len]
                .copy_from_slice(&blurred[row_start..row_start + row_len]);
        }
    }
    Ok(())
}

pub(super) fn blur_rgba(buf: RgbaImage, sigma: f32) -> Vec<u8> {
    image::DynamicImage::ImageRgba8(buf)
        .blur(sigma)
        .into_rgba8()
        .into_raw()
}

pub(super) fn apply_filters(
    mut img: RgbaBuffer,
    options: &TransformOptions,
) -> Result<RgbaBuffer, GatewayError> {
    if options.grayscale {
        for px in img.data.chunks_exact_mut(4) {
            let y = (0.299 * px[0] as f64 + 0.587 * px[1] as f64 + 0.114 * px[2] as f64)
                .round()
                .clamp(0.0, 255.0) as u8;
            px[0] = y;
            px[1] = y;
            px[2] = y;
        }
    }
    if options.invert {
        for px in img.data.chunks_exact_mut(4) {
            px[0] = 255 - px[0];
            px[1] = 255 - px[1];
            px[2] = 255 - px[2];
        }
    }
    if let Some(contrast) = options.contrast.filter(|&c| (c - 1.0).abs() > f64::EPSILON) {
        let buf = RgbaImage::from_raw(img.width, img.height, img.data)
            .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
        img.data =
            image::imageops::colorops::contrast(&buf, ((contrast - 1.0) * 100.0) as f32).into_raw();
    }
    if let Some(brightness) = options.brightness.filter(|&b| b != 0) {
        let buf = RgbaImage::from_raw(img.width, img.height, img.data)
            .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
        img.data = image::imageops::colorops::brighten(&buf, brightness).into_raw();
    }

    let pre = build_pixel_pipeline(options, true);
    if let Some(pipeline) = pre {
        img.data = apply_pixel_pipeline(&img.data, img.width, img.height, &pipeline)
            .map_err(|err| GatewayError::internal(err.to_string()))?;
    }

    if let Some(sigma) = options.blur_sigma {
        let buf = RgbaImage::from_raw(img.width, img.height, img.data)
            .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
        img.data = blur_rgba(buf, sigma as f32);
    }

    if let Some(ref usm) = options.unsharp_masking {
        if !usm
            .mode
            .as_deref()
            .is_some_and(|m| m.eq_ignore_ascii_case("none"))
        {
            let sigma = if usm.weight > 0.0 { usm.weight } else { 1.0 };
            let threshold = if usm.divider > 0.0 { usm.divider } else { 1.0 };
            let buf = RgbaImage::from_raw(img.width, img.height, img.data)
                .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
            img.data = image::imageops::unsharpen(&buf, sigma as f32, threshold as i32).into_raw();
        }
    } else if let Some(sigma) = options.sharpen_sigma {
        let buf = RgbaImage::from_raw(img.width, img.height, img.data)
            .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
        img.data = image::imageops::unsharpen(&buf, sigma as f32, 1).into_raw();
    }

    apply_normalized_blur_areas(&mut img, &options.blur_areas, 2.0)?;

    if let Some(pbl) = options.progressive_blur.filter(|p| p.sigma > 0.0) {
        let buf = RgbaImage::from_raw(img.width, img.height, img.data.clone())
            .ok_or_else(|| GatewayError::internal("invalid RGBA buffer"))?;
        let blurred = blur_rgba(buf, pbl.sigma as f32);
        img.data = blend_progressive_blur(
            &img.data,
            &blurred,
            img.width,
            img.height,
            pbl.direction,
            pbl.start,
            pbl.stop,
        )
        .map_err(|err| GatewayError::internal(err.to_string()))?;
    }

    if let Some(ref bd) = options.blur_detections {
        let dets = run_candle_detections(&img, options)?;
        let matched: Vec<_> = dets
            .into_iter()
            .filter(|d| {
                crate::detections::matches_class_filter_with(
                    d.class_id,
                    &bd.classes,
                    &options.object_class_names,
                )
            })
            .collect();
        let areas = crate::detections::detections_to_blur_areas(&matched, img.width, img.height);
        apply_normalized_blur_areas(&mut img, &areas, bd.sigma.max(0.5) as f32)?;
    }

    if let Some(ref dd) = options.draw_detections {
        if dd.enabled {
            let dets = run_candle_detections(&img, options)?;
            let matched: Vec<_> = dets
                .into_iter()
                .filter(|d| {
                    crate::detections::matches_class_filter_with(
                        d.class_id,
                        &dd.classes,
                        &options.object_class_names,
                    )
                })
                .collect();
            crate::detections::draw_detection_boxes_with_names(
                &mut img,
                &matched,
                options.watermark_font_path.as_deref(),
                &options.object_class_names,
            );
        }
    }

    let post = build_pixel_pipeline(options, false);
    if let Some(pipeline) = post {
        img.data = apply_pixel_pipeline(&img.data, img.width, img.height, &pipeline)
            .map_err(|err| GatewayError::internal(err.to_string()))?;
    }

    Ok(img)
}

pub(super) fn build_pixel_pipeline(
    options: &TransformOptions,
    pre: bool,
) -> Option<PixelFilterPipeline> {
    let mut pipeline = PixelFilterPipeline::default();
    let mut has_any = false;

    if pre {
        if let Some(sat) = options
            .saturation
            .filter(|&s| (s - 1.0).abs() > f64::EPSILON)
        {
            pipeline.saturation = Some(sat);
            has_any = true;
        }
        if let Some(deg) = options.hue_rotate_deg.filter(|&d| d % 360.0 != 0.0) {
            pipeline.hue_rotate_deg = Some(deg);
            has_any = true;
        }
        if let Some(gamma) = options
            .gamma
            .filter(|&g| g > 0.0 && (g - 1.0).abs() > f64::EPSILON)
        {
            pipeline.gamma = Some(gamma);
            has_any = true;
        }
        if let Some(ref mono) = options.monochrome {
            if mono.intensity > 0.0 {
                pipeline.monochrome = Some(MonochromeParams {
                    intensity: mono.intensity,
                    color: parse_rgba_color(mono.color.as_deref(), "#b3b3b3"),
                });
                has_any = true;
            }
        }
        if let Some(ref duo) = options.duotone {
            if duo.intensity > 0.0 {
                pipeline.duotone = Some(DuotoneParams {
                    intensity: duo.intensity,
                    dark: parse_rgba_color(Some(&duo.dark), "#000000"),
                    light: parse_rgba_color(Some(&duo.light), "#ffffff"),
                });
                has_any = true;
            }
        }
        if let Some(size) = options.pixelate_size.filter(|&s| s > 1.0) {
            pipeline.pixelate_size = Some(size.round() as u32);
            has_any = true;
        }
        return has_any.then_some(pipeline);
    }

    if let Some(ref col) = options.colorize {
        if col.opacity > 0.0 {
            pipeline.colorize = Some(ColorizeParams {
                color: parse_rgba_color(Some(&col.color), "#000000"),
                opacity: col.opacity,
                keep_alpha: col.keep_alpha,
            });
            has_any = true;
        }
    }
    if let Some(ref grad) = options.gradient {
        if grad.opacity > 0.0 {
            pipeline.gradient = Some(GradientParams {
                color: parse_rgba_color(Some(&grad.color), "#000000"),
                opacity: grad.opacity,
                direction: grad.direction,
                start: grad.start,
                stop: grad.stop,
            });
            has_any = true;
        }
    }
    if let Some(depth) = options.png_bit_depth.filter(|&d| (1..8).contains(&d)) {
        pipeline.bit_depth = Some(depth);
        has_any = true;
    }

    has_any.then_some(pipeline)
}

pub(super) fn apply_padding(
    img: RgbaBuffer,
    padding: PaddingOptions,
    background: Option<&str>,
) -> Result<RgbaBuffer, GatewayError> {
    let top = padding.top.round().max(0.0) as i32;
    let right = padding.right.round().max(0.0) as i32;
    let bottom = padding.bottom.round().max(0.0) as i32;
    let left = padding.left.round().max(0.0) as i32;
    let tw = img.width + (left + right) as u32;
    let th = img.height + (top + bottom) as u32;
    if tw == img.width && th == img.height {
        return Ok(img);
    }
    let bg = parse_rgba_color(background, default_background(None));
    let data = pad_or_extend_rgba(&img.data, img.width, img.height, tw, th, left, top, bg)
        .map_err(|err| GatewayError::unprocessable(err.to_string()))?;
    Ok(RgbaBuffer {
        data,
        width: tw,
        height: th,
    })
}

pub(super) fn apply_watermarks(
    mut img: RgbaBuffer,
    options: &TransformOptions,
    watermark_image: Option<&[u8]>,
) -> Result<RgbaBuffer, GatewayError> {
    let wm_bytes = watermark_image.or(options.watermark_image.as_deref());
    if options.watermark_text.is_none() && wm_bytes.is_none() {
        return Ok(img);
    }

    if options.watermark_position.is_some() {
        return apply_imgproxy_watermark(img, options, wm_bytes);
    }

    if let Some(ref text) = options.watermark_text {
        let color = parse_rgba_color(Some(&options.watermark_color), "#ffffff");
        let mut overlay = render_text_watermark(
            text,
            options.watermark_font_size,
            [color.r, color.g, color.b, color.a],
            options.watermark_opacity,
            options.watermark_font_path.as_deref(),
        );
        overlay = fit_overlay_inside(overlay, img.width, img.height)?;
        let left = anchor_offset(options.watermark_x, img.width, overlay.width);
        let top = anchor_offset(options.watermark_y, img.height, overlay.height);
        composite_over(
            &mut img.data,
            img.width,
            img.height,
            &overlay.data,
            overlay.width,
            overlay.height,
            left,
            top,
            options.watermark_opacity,
        );
    }

    if let Some(bytes) = wm_bytes {
        let decoded = decode_image(bytes, None, 0)?;
        let mut overlay = RgbaBuffer {
            data: decoded.rgba,
            width: decoded.width,
            height: decoded.height,
        };
        if options.watermark_image_width.is_some() || options.watermark_image_height.is_some() {
            let max_w = options.watermark_image_width.unwrap_or(img.width);
            let max_h = options.watermark_image_height.unwrap_or(img.height);
            overlay = resize_inside(overlay, max_w, max_h)?;
        }
        overlay = fit_overlay_inside(overlay, img.width, img.height)?;
        let left = anchor_offset(options.watermark_x, img.width, overlay.width);
        let top = anchor_offset(options.watermark_y, img.height, overlay.height);
        composite_over(
            &mut img.data,
            img.width,
            img.height,
            &overlay.data,
            overlay.width,
            overlay.height,
            left,
            top,
            options.watermark_opacity,
        );
    }

    Ok(img)
}

pub(super) fn apply_imgproxy_watermark(
    mut img: RgbaBuffer,
    options: &TransformOptions,
    wm_bytes: Option<&[u8]>,
) -> Result<RgbaBuffer, GatewayError> {
    let mut overlay = if let Some(ref text) = options.watermark_text {
        let color = parse_rgba_color(Some(&options.watermark_color), "#000000");
        if options.watermark_is_markup {
            render_rich_text_watermark(
                text,
                options.watermark_font_size,
                [color.r, color.g, color.b, color.a],
                1.0,
                options.watermark_font_path.as_deref(),
            )
        } else {
            render_text_watermark(
                text,
                options.watermark_font_size,
                [color.r, color.g, color.b, color.a],
                1.0,
                options.watermark_font_path.as_deref(),
            )
        }
    } else if let Some(bytes) = wm_bytes {
        let decoded = decode_image(bytes, None, 0)?;
        RgbaBuffer {
            data: decoded.rgba,
            width: decoded.width,
            height: decoded.height,
        }
    } else {
        return Ok(img);
    };

    if let Some(scale) = options.watermark_scale.filter(|&s| s > 0.0) {
        let max_w = ((img.width as f64 * scale).round() as u32).max(1);
        let max_h = ((img.height as f64 * scale).round() as u32).max(1);
        overlay = resize_inside(overlay, max_w, max_h)?;
    } else if options.watermark_width.is_some() || options.watermark_height.is_some() {
        let max_w = options.watermark_width.unwrap_or(img.width);
        let max_h = options.watermark_height.unwrap_or(img.height);
        overlay = resize_inside(overlay, max_w, max_h)?;
    } else {
        overlay = fit_overlay_inside(overlay, img.width, img.height)?;
    }

    if let Some(rot) = options.watermark_rotate {
        let normalized = rot.rem_euclid(360.0);
        let rounded = normalized.round() as i32;
        overlay = if (normalized - rounded as f64).abs() < 0.01 && rounded % 90 == 0 {
            match rounded.rem_euclid(360) {
                90 => rotate_rgba_90(&overlay),
                180 => rotate_rgba_180(&overlay),
                270 => rotate_rgba_270(&overlay),
                _ => overlay,
            }
        } else {
            rotate_rgba_arbitrary(&overlay, normalized)?
        };
    }

    let position = options.watermark_position.unwrap_or(GravityType::Ce);
    let ox = options.watermark_offset_x.unwrap_or(0.0);
    let oy = options.watermark_offset_y.unwrap_or(0.0);
    let opacity = options.watermark_opacity.clamp(0.0, 1.0);

    if let Some(sigma) = options.watermark_shadow.filter(|&s| s > 0.0) {
        let mut shadow_data = create_shadow_rgba(&overlay.data, opacity);
        if let Some(buf) = RgbaImage::from_raw(overlay.width, overlay.height, shadow_data.clone()) {
            shadow_data = blur_rgba(buf, sigma.min(8.0) as f32);
        }
        let shadow_rect = gravity_rect(
            img.width,
            img.height,
            overlay.width,
            overlay.height,
            Some(&Gravity {
                kind: position,
                x: Some(ox),
                y: Some(oy),
                classes: Vec::new(),
                weights: Vec::new(),
            }),
        );
        composite_over(
            &mut img.data,
            img.width,
            img.height,
            &shadow_data,
            overlay.width,
            overlay.height,
            shadow_rect.x as i32,
            shadow_rect.y as i32,
            0.35 * opacity,
        );
    }

    if position == GravityType::Re || position == GravityType::Ch {
        composite_tiled(
            &mut img.data,
            img.width,
            img.height,
            &overlay.data,
            overlay.width,
            overlay.height,
            opacity,
        );
        return Ok(img);
    }

    let rect = gravity_rect(
        img.width,
        img.height,
        overlay.width,
        overlay.height,
        Some(&Gravity {
            kind: position,
            x: Some(ox),
            y: Some(oy),
            classes: Vec::new(),
            weights: Vec::new(),
        }),
    );
    composite_over(
        &mut img.data,
        img.width,
        img.height,
        &overlay.data,
        overlay.width,
        overlay.height,
        rect.x as i32,
        rect.y as i32,
        opacity,
    );

    Ok(img)
}

pub(super) fn resize_inside(
    img: RgbaBuffer,
    max_w: u32,
    max_h: u32,
) -> Result<RgbaBuffer, GatewayError> {
    if max_w == 0 || max_h == 0 {
        return Ok(img);
    }
    let scale = (max_w as f64 / img.width as f64).min(max_h as f64 / img.height as f64);
    if scale >= 1.0 && img.width <= max_w && img.height <= max_h {
        return Ok(img);
    }
    let w = ((img.width as f64 * scale).round() as u32).max(1);
    let h = ((img.height as f64 * scale).round() as u32).max(1);
    resize_rgba(&img, w, h, ResizeFilter::Lanczos3)
}

pub(super) fn fit_overlay_inside(
    overlay: RgbaBuffer,
    base_w: u32,
    base_h: u32,
) -> Result<RgbaBuffer, GatewayError> {
    if overlay.width <= base_w && overlay.height <= base_h {
        return Ok(overlay);
    }
    resize_inside(overlay, base_w, base_h)
}

pub(super) fn flatten_rgba(
    mut img: RgbaBuffer,
    bg_str: Option<&str>,
) -> Result<RgbaBuffer, GatewayError> {
    let bg = parse_rgba_color(bg_str, "#ffffff");
    let pipeline = PixelFilterPipeline {
        flatten_bg: Some(bg),
        ..Default::default()
    };
    img.data = apply_pixel_pipeline(&img.data, img.width, img.height, &pipeline)
        .map_err(|err| GatewayError::internal(err.to_string()))?;
    Ok(img)
}
