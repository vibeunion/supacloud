use crate::ImageCoreError;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::f64::consts::PI;

/// Matches JavaScript `Math.round(x)` (ties toward +infinity) for bit-exact
/// parity with the TypeScript pixel pipeline.
#[inline]
pub fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

#[inline]
pub fn clamp_u8(value: f64) -> u8 {
    js_round(value).clamp(0.0, 255.0) as u8
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RgbaColor {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    pub a: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CropRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct MonochromeParams {
    pub intensity: f64,
    pub color: RgbaColor,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct DuotoneParams {
    pub intensity: f64,
    pub dark: RgbaColor,
    pub light: RgbaColor,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ColorizeParams {
    pub color: RgbaColor,
    pub opacity: f64,
    #[serde(default)]
    pub keep_alpha: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct GradientParams {
    pub color: RgbaColor,
    pub opacity: f64,
    pub direction: f64,
    pub start: f64,
    pub stop: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct TrimParams {
    pub threshold: f64,
    pub color: Option<RgbaColor>,
    #[serde(default)]
    pub equal_horizontal: bool,
    #[serde(default)]
    pub equal_vertical: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DominantColors {
    pub vibrant: String,
    pub light_vibrant: String,
    pub dark_vibrant: String,
    pub muted: String,
    pub light_muted: String,
    pub dark_muted: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PixelFilterPipeline {
    pub saturation: Option<f64>,
    pub hue_rotate_deg: Option<f64>,
    pub gamma: Option<f64>,
    pub monochrome: Option<MonochromeParams>,
    pub duotone: Option<DuotoneParams>,
    pub pixelate_size: Option<u32>,
    pub colorize: Option<ColorizeParams>,
    pub gradient: Option<GradientParams>,
    pub bit_depth: Option<u8>,
    pub flatten_bg: Option<RgbaColor>,
}

fn validate_rgba_buffer(rgba: &[u8], width: u32, height: u32) -> Result<(), ImageCoreError> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or(ImageCoreError::DimensionsTooLarge(width, height))?;
    if rgba.len() != expected {
        return Err(ImageCoreError::Decode(format!(
            "invalid RGBA buffer length: expected {expected} bytes for {width}x{height}, got {}",
            rgba.len()
        )));
    }
    Ok(())
}

/// Apply all requested pixel-level filters in the exact stage order used by
/// `effects.ts`.
pub fn apply_pixel_pipeline(
    rgba: &[u8],
    width: u32,
    height: u32,
    pipeline: &PixelFilterPipeline,
) -> Result<Vec<u8>, ImageCoreError> {
    validate_rgba_buffer(rgba, width, height)?;
    let mut data = rgba.to_vec();

    if let Some(saturation) = pipeline.saturation {
        if (saturation - 1.0).abs() > f64::EPSILON {
            apply_saturation_in_place(&mut data, saturation);
        }
    }
    if let Some(degrees) = pipeline.hue_rotate_deg {
        if degrees % 360.0 != 0.0 {
            apply_hue_rotate_in_place(&mut data, degrees);
        }
    }
    if let Some(gamma) = pipeline.gamma {
        if gamma > 0.0 && (gamma - 1.0).abs() > f64::EPSILON {
            apply_gamma_in_place(&mut data, gamma);
        }
    }
    if let Some(mono) = pipeline.monochrome {
        if mono.intensity > 0.0 {
            apply_monochrome_in_place(&mut data, mono.intensity, mono.color);
        }
    }
    if let Some(duotone) = pipeline.duotone {
        if duotone.intensity > 0.0 {
            apply_duotone_in_place(&mut data, duotone);
        }
    }
    if let Some(size) = pipeline.pixelate_size {
        if size > 1 {
            apply_pixelate_in_place(&mut data, width, height, size);
        }
    }
    if let Some(colorize) = pipeline.colorize {
        if colorize.opacity > 0.0 {
            apply_colorize_in_place(&mut data, colorize);
        }
    }
    if let Some(gradient) = pipeline.gradient {
        if gradient.opacity > 0.0 {
            apply_gradient_in_place(&mut data, width, height, gradient);
        }
    }
    if let Some(bit_depth) = pipeline.bit_depth {
        if (1..8).contains(&bit_depth) {
            apply_bit_depth_in_place(&mut data, bit_depth);
        }
    }
    if let Some(bg) = pipeline.flatten_bg {
        apply_flatten_in_place(&mut data, bg);
    }

    Ok(data)
}

fn apply_saturation_in_place(data: &mut [u8], saturation: f64) {
    for px in data.chunks_exact_mut(4) {
        let r = px[0] as f64;
        let g = px[1] as f64;
        let b = px[2] as f64;
        let luma = 0.299 * r + 0.587 * g + 0.114 * b;
        px[0] = clamp_u8(luma + (r - luma) * saturation);
        px[1] = clamp_u8(luma + (g - luma) * saturation);
        px[2] = clamp_u8(luma + (b - luma) * saturation);
    }
}

fn rgb_to_hsl(r: u8, g: u8, b: u8) -> (f64, f64, f64) {
    let rn = r as f64 / 255.0;
    let gn = g as f64 / 255.0;
    let bn = b as f64 / 255.0;
    let max = rn.max(gn).max(bn);
    let min = rn.min(gn).min(bn);
    let luma = (max + min) / 2.0;
    if max == min {
        return (0.0, 0.0, luma);
    }
    let delta = max - min;
    let saturation = if luma > 0.5 {
        delta / (2.0 - max - min)
    } else {
        delta / (max + min)
    };
    let hue = if max == rn {
        ((gn - bn) / delta + if gn < bn { 6.0 } else { 0.0 }) / 6.0
    } else if max == gn {
        ((bn - rn) / delta + 2.0) / 6.0
    } else {
        ((rn - gn) / delta + 4.0) / 6.0
    };
    (hue * 360.0, saturation, luma)
}

fn hsl_channel(p: f64, q: f64, mut t: f64) -> f64 {
    if t < 0.0 {
        t += 1.0;
    }
    if t > 1.0 {
        t -= 1.0;
    }
    if t < 1.0 / 6.0 {
        p + (q - p) * 6.0 * t
    } else if t < 0.5 {
        q
    } else if t < 2.0 / 3.0 {
        p + (q - p) * (2.0 / 3.0 - t) * 6.0
    } else {
        p
    }
}

fn hsl_to_rgb(hue: f64, saturation: f64, luma: f64) -> (u8, u8, u8) {
    if saturation == 0.0 {
        let gray = clamp_u8(luma * 255.0);
        return (gray, gray, gray);
    }
    let q = if luma < 0.5 {
        luma * (1.0 + saturation)
    } else {
        luma + saturation - luma * saturation
    };
    let p = 2.0 * luma - q;
    let h = (((hue % 360.0) + 360.0) % 360.0) / 360.0;
    (
        clamp_u8(hsl_channel(p, q, h + 1.0 / 3.0) * 255.0),
        clamp_u8(hsl_channel(p, q, h) * 255.0),
        clamp_u8(hsl_channel(p, q, h - 1.0 / 3.0) * 255.0),
    )
}

fn apply_hue_rotate_in_place(data: &mut [u8], degrees: f64) {
    for px in data.chunks_exact_mut(4) {
        let (hue, saturation, luma) = rgb_to_hsl(px[0], px[1], px[2]);
        let (r, g, b) = hsl_to_rgb(hue + degrees, saturation, luma);
        px[0] = r;
        px[1] = g;
        px[2] = b;
    }
}

fn apply_gamma_in_place(data: &mut [u8], gamma: f64) {
    for px in data.chunks_exact_mut(4) {
        px[0] = clamp_u8(255.0 * (px[0] as f64 / 255.0).powf(gamma));
        px[1] = clamp_u8(255.0 * (px[1] as f64 / 255.0).powf(gamma));
        px[2] = clamp_u8(255.0 * (px[2] as f64 / 255.0).powf(gamma));
    }
}

fn apply_monochrome_in_place(data: &mut [u8], intensity: f64, tint: RgbaColor) {
    let tr = tint.r as f64;
    let tg = tint.g as f64;
    let tb = tint.b as f64;
    for px in data.chunks_exact_mut(4) {
        let r = px[0] as f64;
        let g = px[1] as f64;
        let b = px[2] as f64;
        let luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0;
        px[0] = clamp_u8(r + (tr * luma - r) * intensity);
        px[1] = clamp_u8(g + (tg * luma - g) * intensity);
        px[2] = clamp_u8(b + (tb * luma - b) * intensity);
    }
}

fn apply_duotone_in_place(data: &mut [u8], options: DuotoneParams) {
    let dr = options.dark.r as f64;
    let dg = options.dark.g as f64;
    let db = options.dark.b as f64;
    let lr = options.light.r as f64;
    let lg = options.light.g as f64;
    let lb = options.light.b as f64;
    for px in data.chunks_exact_mut(4) {
        let r = px[0] as f64;
        let g = px[1] as f64;
        let b = px[2] as f64;
        let luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0;
        let target_r = dr + (lr - dr) * luma;
        let target_g = dg + (lg - dg) * luma;
        let target_b = db + (lb - db) * luma;
        px[0] = clamp_u8(r + (target_r - r) * options.intensity);
        px[1] = clamp_u8(g + (target_g - g) * options.intensity);
        px[2] = clamp_u8(b + (target_b - b) * options.intensity);
    }
}

fn apply_pixelate_in_place(data: &mut [u8], width: u32, height: u32, size: u32) {
    let w = width as usize;
    let h = height as usize;
    let step = size as usize;
    for y in (0..h).step_by(step) {
        let y_end = (y + step).min(h);
        for x in (0..w).step_by(step) {
            let x_end = (x + step).min(w);
            let mut r: u64 = 0;
            let mut g: u64 = 0;
            let mut b: u64 = 0;
            let mut a: u64 = 0;
            let mut count: u64 = 0;
            for py in y..y_end {
                for px in x..x_end {
                    let idx = (py * w + px) * 4;
                    r += data[idx] as u64;
                    g += data[idx + 1] as u64;
                    b += data[idx + 2] as u64;
                    a += data[idx + 3] as u64;
                    count += 1;
                }
            }
            if count == 0 {
                continue;
            }
            let mr = clamp_u8(r as f64 / count as f64);
            let mg = clamp_u8(g as f64 / count as f64);
            let mb = clamp_u8(b as f64 / count as f64);
            let ma = clamp_u8(a as f64 / count as f64);
            for py in y..y_end {
                for px in x..x_end {
                    let idx = (py * w + px) * 4;
                    data[idx] = mr;
                    data[idx + 1] = mg;
                    data[idx + 2] = mb;
                    data[idx + 3] = ma;
                }
            }
        }
    }
}

fn apply_colorize_in_place(data: &mut [u8], options: ColorizeParams) {
    let tr = options.color.r as f64;
    let tg = options.color.g as f64;
    let tb = options.color.b as f64;
    let opacity = options.opacity;
    for px in data.chunks_exact_mut(4) {
        let r = px[0] as f64;
        let g = px[1] as f64;
        let b = px[2] as f64;
        px[0] = clamp_u8(r + (tr - r) * opacity);
        px[1] = clamp_u8(g + (tg - g) * opacity);
        px[2] = clamp_u8(b + (tb - b) * opacity);
        if !options.keep_alpha {
            px[3] = 255;
        }
    }
}

fn apply_gradient_in_place(data: &mut [u8], width: u32, height: u32, gradient: GradientParams) {
    let w = width as usize;
    let h = height as usize;
    let radians = (((gradient.direction % 360.0) + 360.0) % 360.0) * (PI / 180.0);
    let horizontal = radians.sin().abs();
    let vertical = radians.cos().abs();
    let start = gradient.start.clamp(0.0, 1.0);
    let stop = gradient.stop.clamp(0.0, 1.0);
    let tr = gradient.color.r as f64;
    let tg = gradient.color.g as f64;
    let tb = gradient.color.b as f64;
    let denom_w = w.saturating_sub(1).max(1) as f64;
    let denom_h = h.saturating_sub(1).max(1) as f64;

    for y in 0..h {
        let y_pos = (y as f64 / denom_h) * vertical;
        for x in 0..w {
            let position = (x as f64 / denom_w) * horizontal + y_pos;
            let factor = if position <= start {
                0.0
            } else if position >= stop {
                1.0
            } else {
                (position - start) / (stop - start).max(0.0001)
            };
            let idx = (y * w + x) * 4;
            let alpha = gradient.opacity * factor;
            let r = data[idx] as f64;
            let g = data[idx + 1] as f64;
            let b = data[idx + 2] as f64;
            data[idx] = clamp_u8(r + (tr - r) * alpha);
            data[idx + 1] = clamp_u8(g + (tg - g) * alpha);
            data[idx + 2] = clamp_u8(b + (tb - b) * alpha);
        }
    }
}

fn apply_bit_depth_in_place(data: &mut [u8], bit_depth: u8) {
    let bits = bit_depth.clamp(1, 7);
    let levels = ((1u32 << bits) - 1) as f64;
    for px in data.chunks_exact_mut(4) {
        px[0] = clamp_u8((js_round((px[0] as f64 / 255.0) * levels) / levels) * 255.0);
        px[1] = clamp_u8((js_round((px[1] as f64 / 255.0) * levels) / levels) * 255.0);
        px[2] = clamp_u8((js_round((px[2] as f64 / 255.0) * levels) / levels) * 255.0);
    }
}

fn apply_flatten_in_place(data: &mut [u8], bg: RgbaColor) {
    let br = bg.r as f64;
    let bg_g = bg.g as f64;
    let bb = bg.b as f64;
    for px in data.chunks_exact_mut(4) {
        let alpha = px[3] as f64 / 255.0;
        let inv = 1.0 - alpha;
        px[0] = clamp_u8(px[0] as f64 * alpha + br * inv);
        px[1] = clamp_u8(px[1] as f64 * alpha + bg_g * inv);
        px[2] = clamp_u8(px[2] as f64 * alpha + bb * inv);
        px[3] = 255;
    }
}

pub fn blend_progressive_blur(
    orig: &[u8],
    blurred: &[u8],
    width: u32,
    height: u32,
    direction: f64,
    start: f64,
    stop: f64,
) -> Result<Vec<u8>, ImageCoreError> {
    validate_rgba_buffer(orig, width, height)?;
    validate_rgba_buffer(blurred, width, height)?;
    let w = width as usize;
    let h = height as usize;
    let mut out = orig.to_vec();
    let normalized_direction = ((js_round(direction) as i64 % 4) + 4) % 4;
    let horizontal = if normalized_direction == 0 || normalized_direction == 1 {
        1.0
    } else {
        0.0
    };
    let vertical = if normalized_direction == 2 || normalized_direction == 3 {
        1.0
    } else {
        0.0
    };
    let reverse_x = normalized_direction == 1;
    let reverse_y = normalized_direction == 3;
    let start_at = start.clamp(0.0, 1.0);
    let stop_at = stop.clamp(0.0, 1.0);
    let span = (stop_at - start_at).max(0.0001);
    let denom_w = w.saturating_sub(1).max(1) as f64;
    let denom_h = h.saturating_sub(1).max(1) as f64;

    for y in 0..h {
        let y_pos = y as f64 / denom_h;
        let y_term = (if reverse_y { 1.0 - y_pos } else { y_pos }) * vertical;
        for x in 0..w {
            let x_pos = x as f64 / denom_w;
            let x_term = (if reverse_x { 1.0 - x_pos } else { x_pos }) * horizontal;
            let factor = ((x_term + y_term - start_at) / span).clamp(0.0, 1.0);
            let idx = (y * w + x) * 4;
            for c in 0..4 {
                let a = orig[idx + c] as f64;
                let b = blurred[idx + c] as f64;
                out[idx + c] = clamp_u8(a + (b - a) * factor);
            }
        }
    }
    Ok(out)
}

pub fn trim_bounds(
    rgba: &[u8],
    width: u32,
    height: u32,
    params: &TrimParams,
) -> Result<CropRect, ImageCoreError> {
    validate_rgba_buffer(rgba, width, height)?;
    if width <= 2 || height <= 2 {
        return Ok(CropRect {
            x: 0,
            y: 0,
            width,
            height,
        });
    }
    let w = width as usize;
    let h = height as usize;

    let pixel_at = |x: usize, y: usize| -> [f64; 4] {
        let idx = (y * w + x) * 4;
        [
            rgba[idx] as f64,
            rgba[idx + 1] as f64,
            rgba[idx + 2] as f64,
            rgba[idx + 3] as f64,
        ]
    };

    let bg = match params.color {
        Some(c) => [c.r as f64, c.g as f64, c.b as f64, c.a as f64],
        None => {
            let c0 = pixel_at(0, 0);
            let c1 = pixel_at(w - 1, 0);
            let c2 = pixel_at(0, h - 1);
            let c3 = pixel_at(w - 1, h - 1);
            [
                js_round((c0[0] + c1[0] + c2[0] + c3[0]) / 4.0),
                js_round((c0[1] + c1[1] + c2[1] + c3[1]) / 4.0),
                js_round((c0[2] + c1[2] + c2[2] + c3[2]) / 4.0),
                js_round((c0[3] + c1[3] + c2[3] + c3[3]) / 4.0),
            ]
        }
    };

    let threshold_sq = params.threshold.max(0.0).powi(2);
    let matches = |x: usize, y: usize| -> bool {
        let px = pixel_at(x, y);
        let dist_sq = (px[0] - bg[0]).powi(2)
            + (px[1] - bg[1]).powi(2)
            + (px[2] - bg[2]).powi(2)
            + (px[3] - bg[3]).powi(2);
        dist_sq <= threshold_sq
    };

    let row_matches = |y: usize| -> bool { (0..w).all(|x| matches(x, y)) };
    let col_matches = |x: usize| -> bool { (0..h).all(|y| matches(x, y)) };

    let mut top = 0usize;
    let mut bottom = h - 1;
    let mut left = 0usize;
    let mut right = w - 1;

    while top < bottom && row_matches(top) {
        top += 1;
    }
    while bottom > top && row_matches(bottom) {
        bottom -= 1;
    }
    while left < right && col_matches(left) {
        left += 1;
    }
    while right > left && col_matches(right) {
        right -= 1;
    }

    if params.equal_horizontal {
        let trim = left.min(w - 1 - right);
        left = trim;
        right = w - 1 - trim;
    }
    if params.equal_vertical {
        let trim = top.min(h - 1 - bottom);
        top = trim;
        bottom = h - 1 - trim;
    }

    Ok(CropRect {
        x: left as u32,
        y: top as u32,
        width: (right - left + 1) as u32,
        height: (bottom - top + 1) as u32,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn pad_or_extend_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    target_width: u32,
    target_height: u32,
    offset_x: i32,
    offset_y: i32,
    bg: RgbaColor,
) -> Result<Vec<u8>, ImageCoreError> {
    validate_rgba_buffer(rgba, width, height)?;
    let out_len = (target_width as usize)
        .checked_mul(target_height as usize)
        .and_then(|p| p.checked_mul(4))
        .ok_or(ImageCoreError::DimensionsTooLarge(
            target_width,
            target_height,
        ))?;

    let mut canvas = vec![0u8; out_len];
    for px in canvas.chunks_exact_mut(4) {
        px[0] = bg.r;
        px[1] = bg.g;
        px[2] = bg.b;
        px[3] = bg.a;
    }

    let sw = width as i32;
    let sh = height as i32;
    let tw = target_width as i32;
    let th = target_height as i32;

    for y in 0..sh {
        let ty = offset_y + y;
        if ty < 0 || ty >= th {
            continue;
        }
        for x in 0..sw {
            let tx = offset_x + x;
            if tx < 0 || tx >= tw {
                continue;
            }
            let src_idx = ((y as usize) * (width as usize) + (x as usize)) * 4;
            let dst_idx = ((ty as usize) * (target_width as usize) + (tx as usize)) * 4;
            canvas[dst_idx..dst_idx + 4].copy_from_slice(&rgba[src_idx..src_idx + 4]);
        }
    }
    Ok(canvas)
}

pub fn smart_crop_rect_rgba(
    small_rgba: &[u8],
    small_width: u32,
    small_height: u32,
    original_width: u32,
    original_height: u32,
    target_width: u32,
    target_height: u32,
) -> Result<CropRect, ImageCoreError> {
    validate_rgba_buffer(small_rgba, small_width, small_height)?;
    if original_width == 0 || original_height == 0 || target_width == 0 || target_height == 0 {
        return Ok(CropRect {
            x: 0,
            y: 0,
            width: original_width.max(1),
            height: original_height.max(1),
        });
    }

    let target_aspect = target_width as f64 / target_height as f64;
    let original_aspect = original_width as f64 / original_height as f64;
    let (mut crop_width, mut crop_height) = if original_aspect > target_aspect {
        (
            js_round(original_height as f64 * target_aspect) as u32,
            original_height,
        )
    } else {
        (
            original_width,
            js_round(original_width as f64 / target_aspect) as u32,
        )
    };

    if crop_width >= original_width && crop_height >= original_height {
        crop_width = crop_width.min(original_width);
        crop_height = crop_height.min(original_height);
        return Ok(CropRect {
            x: (original_width - crop_width) / 2,
            y: (original_height - crop_height) / 2,
            width: crop_width,
            height: crop_height,
        });
    }

    let mw = small_width as usize;
    let mh = small_height as usize;
    if mw == 0 || mh == 0 {
        return Ok(CropRect {
            x: 0,
            y: 0,
            width: crop_width,
            height: crop_height,
        });
    }

    let luma = |px: usize| -> f64 {
        0.299 * small_rgba[px] as f64
            + 0.587 * small_rgba[px + 1] as f64
            + 0.114 * small_rgba[px + 2] as f64
    };
    let skin_score = |px: usize| -> f64 {
        let r = small_rgba[px];
        let g = small_rgba[px + 1];
        let b = small_rgba[px + 2];
        let max = r.max(g).max(b);
        let min = r.min(g).min(b);
        if max < 60 || min > 240 {
            return 0.0;
        }
        if r > 60 && r > g && r > b && (r - g) > 15 && (r - b) > 15 {
            1.0
        } else {
            0.0
        }
    };

    let mut interest = vec![0.0_f64; mw * mh];
    if mw > 2 && mh > 2 {
        for y in 1..(mh - 1) {
            for x in 1..(mw - 1) {
                let idx = (y * mw + x) * 4;
                let left = (y * mw + x - 1) * 4;
                let right = (y * mw + x + 1) * 4;
                let up = ((y - 1) * mw + x) * 4;
                let down = ((y + 1) * mw + x) * 4;
                let dx = luma(right) - luma(left);
                let dy = luma(down) - luma(up);
                let edge = (dx * dx + dy * dy).sqrt();
                let r = small_rgba[idx] as f64;
                let g = small_rgba[idx + 1] as f64;
                let b = small_rgba[idx + 2] as f64;
                let max = r.max(g).max(b);
                let min = r.min(g).min(b);
                let saturation = if max > 0.0 { (max - min) / max } else { 0.0 };
                interest[y * mw + x] = edge * 0.5 + saturation * 24.0 + skin_score(idx) * 48.0;
            }
        }
    }

    let stride = mw + 1;
    let mut integral = vec![0.0_f64; stride * (mh + 1)];
    for y in 0..mh {
        let mut row_sum = 0.0_f64;
        for x in 0..mw {
            row_sum += interest[y * mw + x];
            integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + row_sum;
        }
    }

    let crop_small_w =
        (js_round((crop_width as f64 * mw as f64) / original_width as f64) as usize).clamp(1, mw);
    let crop_small_h =
        (js_round((crop_height as f64 * mh as f64) / original_height as f64) as usize).clamp(1, mh);

    let mut best_x = 0usize;
    let mut best_y = 0usize;
    let mut best_score = f64::NEG_INFINITY;
    for y in 0..=(mh - crop_small_h) {
        for x in 0..=(mw - crop_small_w) {
            let x2 = x + crop_small_w;
            let y2 = y + crop_small_h;
            let sum =
                integral[y2 * stride + x2] - integral[y * stride + x2] - integral[y2 * stride + x]
                    + integral[y * stride + x];
            if sum > best_score {
                best_score = sum;
                best_x = x;
                best_y = y;
            }
        }
    }

    let crop_x = js_round((best_x as f64 * original_width as f64) / mw as f64) as u32;
    let crop_y = js_round((best_y as f64 * original_height as f64) / mh as f64) as u32;
    Ok(CropRect {
        x: crop_x.min(original_width - crop_width),
        y: crop_y.min(original_height - crop_height),
        width: crop_width,
        height: crop_height,
    })
}

pub fn dominant_colors_rgba(rgba: &[u8]) -> DominantColors {
    let mut counts: HashMap<u16, (usize, usize)> = HashMap::new();
    for (order, px) in rgba.chunks_exact(4).enumerate() {
        let r = (px[0] >> 4) as u16;
        let g = (px[1] >> 4) as u16;
        let b = (px[2] >> 4) as u16;
        let key = (r << 8) | (g << 4) | b;
        counts
            .entry(key)
            .and_modify(|entry| entry.0 += 1)
            .or_insert((1, order));
    }

    let mut entries: Vec<(u16, (usize, usize))> = counts.into_iter().collect();
    entries.sort_by(|left, right| {
        right
            .1
             .0
            .cmp(&left.1 .0)
            .then_with(|| left.1 .1.cmp(&right.1 .1))
    });
    entries.truncate(16);

    struct Swatch {
        hex: String,
        saturation: f64,
        lightness: f64,
    }

    let swatches: Vec<Swatch> = entries
        .into_iter()
        .map(|(key, _)| {
            let r = (((key >> 8) & 15) * 17) as u8;
            let g = (((key >> 4) & 15) * 17) as u8;
            let b = ((key & 15) * 17) as u8;
            let rn = r as f64 / 255.0;
            let gn = g as f64 / 255.0;
            let bn = b as f64 / 255.0;
            let max = rn.max(gn).max(bn);
            let min = rn.min(gn).min(bn);
            let lightness = (max + min) / 2.0;
            let saturation = if (max - min).abs() < f64::EPSILON {
                0.0
            } else {
                (max - min) / (1.0 - (2.0 * lightness - 1.0).abs())
            };
            Swatch {
                hex: format!("#{r:02x}{g:02x}{b:02x}"),
                saturation,
                lightness,
            }
        })
        .collect();

    let pick = |pred: fn(&Swatch) -> bool| -> Option<String> {
        swatches.iter().find(|s| pred(s)).map(|s| s.hex.clone())
    };
    let first = swatches.first().map(|s| s.hex.clone());
    let vibrant = pick(|c| c.saturation > 0.35 && c.lightness > 0.25 && c.lightness < 0.75);
    let light_vibrant = pick(|c| c.saturation > 0.3 && c.lightness >= 0.7);
    let dark_vibrant = pick(|c| c.saturation > 0.3 && c.lightness <= 0.3);
    let muted = pick(|c| c.saturation <= 0.35 && c.lightness > 0.25 && c.lightness < 0.8);
    let light_muted = pick(|c| c.saturation <= 0.35 && c.lightness >= 0.75);
    let dark_muted = pick(|c| c.saturation <= 0.35 && c.lightness <= 0.3);

    DominantColors {
        vibrant: vibrant
            .clone()
            .or_else(|| first.clone())
            .unwrap_or_else(|| "#000000".into()),
        light_vibrant: light_vibrant
            .or_else(|| vibrant.clone())
            .or_else(|| first.clone())
            .unwrap_or_else(|| "#ffffff".into()),
        dark_vibrant: dark_vibrant
            .or(vibrant)
            .or_else(|| first.clone())
            .unwrap_or_else(|| "#000000".into()),
        muted: muted.clone().or(first).unwrap_or_else(|| "#808080".into()),
        light_muted: light_muted
            .or_else(|| muted.clone())
            .unwrap_or_else(|| "#ffffff".into()),
        dark_muted: dark_muted.or(muted).unwrap_or_else(|| "#000000".into()),
    }
}

pub fn create_shadow_rgba(rgba: &[u8], opacity: f64) -> Vec<u8> {
    let mut out = vec![0u8; rgba.len()];
    for (src, dst) in rgba.chunks_exact(4).zip(out.chunks_exact_mut(4)) {
        dst[3] = clamp_u8(src[3] as f64 * 0.55 * opacity);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hue_rotate_and_bit_depth_match_js_math() {
        let rgba = [255, 0, 0, 255, 100, 100, 100, 255];
        let rotated = apply_pixel_pipeline(
            &rgba,
            2,
            1,
            &PixelFilterPipeline {
                hue_rotate_deg: Some(120.0),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(rotated, [0, 255, 0, 255, 100, 100, 100, 255]);

        let bit1 = apply_pixel_pipeline(
            &rgba,
            2,
            1,
            &PixelFilterPipeline {
                bit_depth: Some(1),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(bit1, [255, 0, 0, 255, 0, 0, 0, 255]);
    }

    #[test]
    fn trim_and_pad_round_trip() {
        let mut rgba = pad_or_extend_rgba(
            &[255, 0, 0, 255, 0, 255, 0, 255],
            2,
            1,
            6,
            5,
            2,
            2,
            RgbaColor {
                r: 0,
                g: 0,
                b: 0,
                a: 255,
            },
        )
        .unwrap();
        assert_eq!(rgba.len(), 6 * 5 * 4);
        let bounds = trim_bounds(
            &rgba,
            6,
            5,
            &TrimParams {
                threshold: 0.0,
                color: None,
                equal_horizontal: false,
                equal_vertical: false,
            },
        )
        .unwrap();
        assert_eq!(
            bounds,
            CropRect {
                x: 2,
                y: 2,
                width: 2,
                height: 1
            }
        );
        let shadow = create_shadow_rgba(&rgba[..8], 1.0);
        assert_eq!(shadow[0..4], [0, 0, 0, 140]);
        rgba.clear();
    }

    #[test]
    fn dominant_colors_detects_primary_swatch() {
        let mut rgba = Vec::new();
        for _ in 0..16 {
            rgba.extend_from_slice(&[255, 0, 0, 255]);
        }
        let dominant = dominant_colors_rgba(&rgba);
        assert_eq!(dominant.vibrant, "#ff0000");
    }
}
