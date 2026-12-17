//! Self-contained structural similarity (SSIM/DSSIM) metric for autoquality.
//!
//! This is a clean-room implementation of the SSIM formula from
//! Wang, Bovik, Sheikh, and Simoncelli, "Image Quality Assessment: From Error
//! Visibility to Structural Similarity" (IEEE TIP 2004,
//! doi:10.1109/TIP.2003.819861), extended with a weighted multi-scale average
//! and a CIE L*a*b* color representation. It does not include or derive code
//! from AGPL-licensed `dssim`/`dssim-core`.
//!
//! Design choices (independent of the data model):
//! - Downsampling uses fractional-overlap area filtering in linear-light RGB
//!   before converting to Lab, including on the comparison pyramid.
//! - Local statistics use an 8x8 box window with clipped/renormalized borders
//!   rather than Gaussian weights or edge replication.
//! - Multi-scale pooling is a weighted arithmetic mean, not canonical MS-SSIM.
//! - DSSIM uses the reciprocal convention `1 / SSIM - 1`: `0` means identical
//!   images and larger values mean more visible degradation.

use std::sync::OnceLock;

use crate::watermark::RgbaBuffer;

/// Default longest-side cap for the comparison pyramid. Autoquality encodes
/// the image repeatedly, so comparing a bounded downscaled copy keeps latency
/// and memory predictable on large originals.
pub(crate) const DEFAULT_MAX_DIMENSION: u32 = 1024;

/// Box window size used for local statistics (8x8 is a common fast SSIM
/// variant; Wang et al. use an 11x11 Gaussian window).
const WINDOW: usize = 8;
const HALF_WINDOW: usize = WINDOW / 2;

/// Standard SSIM stabilization constants for normalized [0, 1] channels.
const K1: f64 = 0.01;
const K2: f64 = 0.03;
const C1: f64 = (K1 * K1) * 1.0;
const C2: f64 = (K2 * K2) * 1.0;
/// L*, a*, b*, alpha. Perceptual calibration is intentionally documented as
/// heuristic rather than claiming imgproxy/dssim-core numeric equivalence.
const CHANNEL_WEIGHTS: [f64; 4] = [0.65, 0.15, 0.10, 0.10];
const SCALE_WEIGHTS: [f64; 3] = [0.50, 0.30, 0.20];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DssimError {
    InvalidImage(String),
    DimensionMismatch {
        expected_width: u32,
        expected_height: u32,
        actual_width: u32,
        actual_height: u32,
    },
}

impl std::fmt::Display for DssimError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidImage(message) => write!(f, "invalid image for DSSIM: {message}"),
            Self::DimensionMismatch {
                expected_width,
                expected_height,
                actual_width,
                actual_height,
            } => write!(
                f,
                "DSSIM image dimensions mismatch: expected {expected_width}x{expected_height}, got {actual_width}x{actual_height}"
            ),
        }
    }
}

impl std::error::Error for DssimError {}

fn srgb_to_linear(v: u8) -> f32 {
    let s = v as f64 / 255.0;
    let linear = if s <= 0.04045 {
        s / 12.92
    } else {
        ((s + 0.055) / 1.055).powf(2.4)
    };
    linear as f32
}

fn linear_lut() -> &'static [f32; 256] {
    static LUT: OnceLock<[f32; 256]> = OnceLock::new();
    LUT.get_or_init(|| {
        let mut table = [0.0_f32; 256];
        for (idx, entry) in table.iter_mut().enumerate() {
            *entry = srgb_to_linear(idx as u8);
        }
        table
    })
}

fn lab_f(t: f64) -> f64 {
    let epsilon = 216.0 / 24389.0;
    let kappa = 24389.0 / 27.0;
    if t > epsilon {
        t.cbrt()
    } else {
        (kappa * t + 16.0) / 116.0
    }
}

/// Converts a linear-light RGB pixel, already composited over white, to
/// normalized CIE L*a*b* (D65). a*/b* are mapped heuristically to [0, 1].
fn linear_rgb_to_lab(lr: f64, lg: f64, lb: f64) -> (f32, f32, f32) {
    let x = 0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb;
    let y = 0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb;
    let z = 0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb;

    let fx = lab_f(x / 0.95047);
    let fy = lab_f(y);
    let fz = lab_f(z / 1.08883);

    let l = (116.0 * fy - 16.0) / 100.0;
    let a = (500.0 * (fx - fy) + 128.0) / 255.0;
    let b = (200.0 * (fy - fz) + 128.0) / 255.0;
    (
        l.clamp(0.0, 1.0) as f32,
        a.clamp(0.0, 1.0) as f32,
        b.clamp(0.0, 1.0) as f32,
    )
}

/// One pixel-axis mapping from destination cells to source cells with exact
/// fractional overlap weights. Weights for each destination cell sum to one.
fn axis_weights(src: usize, dst: usize) -> Vec<Vec<(usize, f64)>> {
    debug_assert!(src > 0 && dst > 0);
    let scale = src as f64 / dst as f64;
    let mut out = Vec::with_capacity(dst);
    for d in 0..dst {
        let start = d as f64 * scale;
        let end = (((d + 1) as f64 * scale).min(src as f64)).max(start);
        let x0 = (start.floor() as usize).min(src - 1);
        let x1 = ((end.ceil() as usize).min(src)).max(x0 + 1);
        let mut weights: Vec<(usize, f64)> = Vec::new();
        let mut total = 0.0_f64;
        for s in x0..x1 {
            let lo = start.max(s as f64);
            let hi = end.min((s + 1) as f64);
            if hi > lo {
                let w = hi - lo;
                weights.push((s, w));
                total += w;
            }
        }
        if total > 0.0 {
            for (_, w) in &mut weights {
                *w /= total;
            }
        } else {
            weights.push((x0, 1.0));
        }
        out.push(weights);
    }
    out
}

fn validate_buffer(buffer: &RgbaBuffer) -> Result<usize, DssimError> {
    if buffer.width == 0 || buffer.height == 0 {
        return Err(DssimError::InvalidImage(
            "image width and height must be non-zero".to_string(),
        ));
    }
    let pixels = (buffer.width as usize)
        .checked_mul(buffer.height as usize)
        .ok_or_else(|| DssimError::InvalidImage("image dimensions overflow".to_string()))?;
    let expected = pixels
        .checked_mul(4)
        .ok_or_else(|| DssimError::InvalidImage("RGBA buffer size overflow".to_string()))?;
    if buffer.data.len() != expected {
        return Err(DssimError::InvalidImage(format!(
            "RGBA buffer length {} does not match {}x{}x4 (expected {})",
            buffer.data.len(),
            buffer.width,
            buffer.height,
            expected
        )));
    }
    Ok(pixels)
}

/// Linear-light RGB + alpha planes at comparison resolution.
#[derive(Clone)]
struct LinearImage {
    width: usize,
    height: usize,
    r: Vec<f32>,
    g: Vec<f32>,
    b: Vec<f32>,
    alpha: Vec<f32>,
}

impl LinearImage {
    fn from_rgba(
        buffer: &RgbaBuffer,
        target_w: usize,
        target_h: usize,
    ) -> Result<Self, DssimError> {
        validate_buffer(buffer)?;
        if target_w == 0
            || target_h == 0
            || target_w > buffer.width as usize
            || target_h > buffer.height as usize
        {
            return Err(DssimError::InvalidImage(
                "comparison target dimensions are invalid".to_string(),
            ));
        }
        let src_w = buffer.width as usize;
        let src_h = buffer.height as usize;
        let lut = linear_lut();
        let mut out = Self {
            width: target_w,
            height: target_h,
            r: vec![0.0; target_w * target_h],
            g: vec![0.0; target_w * target_h],
            b: vec![0.0; target_w * target_h],
            alpha: vec![0.0; target_w * target_h],
        };

        if target_w == src_w && target_h == src_h {
            for (dst, px) in buffer.data.chunks_exact(4).enumerate() {
                let alpha = px[3] as f64 / 255.0;
                let lr = lut[px[0] as usize] as f64;
                let lg = lut[px[1] as usize] as f64;
                let lb = lut[px[2] as usize] as f64;
                out.r[dst] = (lr * alpha + (1.0 - alpha)) as f32;
                out.g[dst] = (lg * alpha + (1.0 - alpha)) as f32;
                out.b[dst] = (lb * alpha + (1.0 - alpha)) as f32;
                out.alpha[dst] = alpha as f32;
            }
            return Ok(out);
        }

        let x_weights = axis_weights(src_w, target_w);
        let y_weights = axis_weights(src_h, target_h);
        for (ty, y_w) in y_weights.iter().enumerate() {
            for (tx, x_w) in x_weights.iter().enumerate() {
                let mut sr = 0.0_f64;
                let mut sg = 0.0_f64;
                let mut sb = 0.0_f64;
                let mut sa = 0.0_f64;
                for &(sy, wy) in y_w {
                    for &(sx, wx) in x_w {
                        let weight = wy * wx;
                        let idx = (sy * src_w + sx) * 4;
                        let px = &buffer.data[idx..idx + 4];
                        let alpha = px[3] as f64 / 255.0;
                        let lr = lut[px[0] as usize] as f64;
                        let lg = lut[px[1] as usize] as f64;
                        let lb = lut[px[2] as usize] as f64;
                        sr += (lr * alpha + (1.0 - alpha)) * weight;
                        sg += (lg * alpha + (1.0 - alpha)) * weight;
                        sb += (lb * alpha + (1.0 - alpha)) * weight;
                        sa += alpha * weight;
                    }
                }
                let dst = ty * target_w + tx;
                out.r[dst] = sr as f32;
                out.g[dst] = sg as f32;
                out.b[dst] = sb as f32;
                out.alpha[dst] = sa as f32;
            }
        }
        Ok(out)
    }

    fn resize_area(&self, target_w: usize, target_h: usize) -> Self {
        let x_weights = axis_weights(self.width, target_w);
        let y_weights = axis_weights(self.height, target_h);
        let mut out = Self {
            width: target_w,
            height: target_h,
            r: vec![0.0; target_w * target_h],
            g: vec![0.0; target_w * target_h],
            b: vec![0.0; target_w * target_h],
            alpha: vec![0.0; target_w * target_h],
        };
        for (ty, y_w) in y_weights.iter().enumerate() {
            for (tx, x_w) in x_weights.iter().enumerate() {
                let mut r = 0.0_f64;
                let mut g = 0.0_f64;
                let mut b = 0.0_f64;
                let mut a = 0.0_f64;
                for &(sy, wy) in y_w {
                    for &(sx, wx) in x_w {
                        let weight = wy * wx;
                        let idx = sy * self.width + sx;
                        r += self.r[idx] as f64 * weight;
                        g += self.g[idx] as f64 * weight;
                        b += self.b[idx] as f64 * weight;
                        a += self.alpha[idx] as f64 * weight;
                    }
                }
                let dst = ty * target_w + tx;
                out.r[dst] = r as f32;
                out.g[dst] = g as f32;
                out.b[dst] = b as f32;
                out.alpha[dst] = a as f32;
            }
        }
        out
    }

    /// Downscales by two along each axis with fractional overlap, so odd
    /// trailing rows/columns are included rather than discarded.
    fn downsample(&self) -> Option<Self> {
        let width = self.width.div_ceil(2);
        let height = self.height.div_ceil(2);
        if width < WINDOW || height < WINDOW {
            return None;
        }
        Some(self.resize_area(width, height))
    }

    fn to_lab(&self) -> LabImage {
        let len = self.width * self.height;
        let mut out = LabImage {
            width: self.width,
            height: self.height,
            l: vec![0.0; len],
            a: vec![0.0; len],
            b: vec![0.0; len],
            alpha: vec![0.0; len],
        };
        for idx in 0..len {
            let (l, a, b) =
                linear_rgb_to_lab(self.r[idx] as f64, self.g[idx] as f64, self.b[idx] as f64);
            out.l[idx] = l;
            out.a[idx] = a;
            out.b[idx] = b;
            out.alpha[idx] = self.alpha[idx];
        }
        out
    }
}

#[derive(Clone)]
struct LabImage {
    width: usize,
    height: usize,
    l: Vec<f32>,
    a: Vec<f32>,
    b: Vec<f32>,
    alpha: Vec<f32>,
}

fn rect_sum(integral: &[f64], stride: usize, x0: usize, y0: usize, x1: usize, y1: usize) -> f64 {
    integral[y1 * stride + x1] - integral[y0 * stride + x1] - integral[y1 * stride + x0]
        + integral[y0 * stride + x0]
}

/// Computes the mean SSIM map for one normalized [0,1] channel using an 8x8
/// box window with clipped/renormalized borders (not edge replication).
fn channel_ssim(x: &[f32], y: &[f32], width: usize, height: usize) -> f64 {
    if width == 0 || height == 0 {
        return 1.0;
    }
    let stride = width + 1;
    let integral_len = stride * (height + 1);
    let mut ix = vec![0.0_f64; integral_len];
    let mut iy = vec![0.0_f64; integral_len];
    let mut ixx = vec![0.0_f64; integral_len];
    let mut iyy = vec![0.0_f64; integral_len];
    let mut ixy = vec![0.0_f64; integral_len];

    for row in 0..height {
        let mut sx = 0.0_f64;
        let mut sy = 0.0_f64;
        let mut sxx = 0.0_f64;
        let mut syy = 0.0_f64;
        let mut sxy = 0.0_f64;
        let row_prev = row * stride;
        let row_curr = (row + 1) * stride;
        for col in 0..width {
            let idx = row * width + col;
            let vx = x[idx] as f64;
            let vy = y[idx] as f64;
            sx += vx;
            sy += vy;
            sxx += vx * vx;
            syy += vy * vy;
            sxy += vx * vy;
            let dst = row_curr + col + 1;
            ix[dst] = ix[row_prev + col + 1] + sx;
            iy[dst] = iy[row_prev + col + 1] + sy;
            ixx[dst] = ixx[row_prev + col + 1] + sxx;
            iyy[dst] = iyy[row_prev + col + 1] + syy;
            ixy[dst] = ixy[row_prev + col + 1] + sxy;
        }
    }

    let mut total = 0.0_f64;
    for row in 0..height {
        let y0 = row.saturating_sub(HALF_WINDOW);
        let y1 = (row + HALF_WINDOW).min(height);
        for col in 0..width {
            let x0 = col.saturating_sub(HALF_WINDOW);
            let x1 = (col + HALF_WINDOW).min(width);
            let count = ((x1 - x0) * (y1 - y0)) as f64;
            let sx = rect_sum(&ix, stride, x0, y0, x1, y1);
            let sy = rect_sum(&iy, stride, x0, y0, x1, y1);
            let sxx = rect_sum(&ixx, stride, x0, y0, x1, y1);
            let syy = rect_sum(&iyy, stride, x0, y0, x1, y1);
            let sxy = rect_sum(&ixy, stride, x0, y0, x1, y1);
            let mu_x = sx / count;
            let mu_y = sy / count;
            let var_x = (sxx / count - mu_x * mu_x).max(0.0);
            let var_y = (syy / count - mu_y * mu_y).max(0.0);
            let max_cov = (var_x * var_y).sqrt();
            let cov = (sxy / count - mu_x * mu_y).clamp(-max_cov, max_cov);
            let numerator = (2.0 * mu_x * mu_y + C1) * (2.0 * cov + C2);
            let denominator = (mu_x * mu_x + mu_y * mu_y + C1) * (var_x + var_y + C2);
            total += if denominator > 0.0 {
                numerator / denominator
            } else {
                1.0
            };
        }
    }
    total / (width * height) as f64
}

fn scale_ssim(a: &LabImage, b: &LabImage) -> f64 {
    let l = channel_ssim(&a.l, &b.l, a.width, a.height);
    let ca = channel_ssim(&a.a, &b.a, a.width, a.height);
    let cb = channel_ssim(&a.b, &b.b, a.width, a.height);
    let alpha = channel_ssim(&a.alpha, &b.alpha, a.width, a.height);
    (l * CHANNEL_WEIGHTS[0]
        + ca * CHANNEL_WEIGHTS[1]
        + cb * CHANNEL_WEIGHTS[2]
        + alpha * CHANNEL_WEIGHTS[3])
        .clamp(-1.0, 1.0)
}

/// Prepared reference image for repeated comparison during autoquality search.
/// The original image is downscaled and converted to Lab once per request.
pub(crate) struct DssimReference {
    original_width: u32,
    original_height: u32,
    #[cfg_attr(not(test), allow(dead_code))]
    max_dimension: u32,
    scales: Vec<LabImage>,
}

impl DssimReference {
    #[cfg(test)]
    pub(crate) fn prepare(original: &RgbaBuffer) -> Result<Self, DssimError> {
        Self::prepare_with_max_dimension(original, DEFAULT_MAX_DIMENSION)
    }

    pub(crate) fn prepare_with_max_dimension(
        original: &RgbaBuffer,
        max_dimension: u32,
    ) -> Result<Self, DssimError> {
        validate_buffer(original)?;
        let max_dimension = max_dimension.max(1);
        let src_w = original.width as usize;
        let src_h = original.height as usize;
        let max_src = src_w.max(src_h);
        let (target_w, target_h) = if max_src > max_dimension as usize {
            let scale = max_dimension as f64 / max_src as f64;
            let w = ((src_w as f64 * scale).round().max(1.0) as usize).min(src_w);
            let h = ((src_h as f64 * scale).round().max(1.0) as usize).min(src_h);
            (w, h)
        } else {
            (src_w, src_h)
        };

        let mut linear = LinearImage::from_rgba(original, target_w, target_h)?;
        let mut scales = Vec::with_capacity(SCALE_WEIGHTS.len());
        for idx in 0..SCALE_WEIGHTS.len() {
            scales.push(linear.to_lab());
            if idx + 1 == SCALE_WEIGHTS.len() {
                break;
            }
            match linear.downsample() {
                Some(next) => linear = next,
                None => break,
            }
        }
        Ok(Self {
            original_width: original.width,
            original_height: original.height,
            max_dimension,
            scales,
        })
    }

    pub(crate) fn compare(&self, decoded: &RgbaBuffer) -> Result<f64, DssimError> {
        validate_buffer(decoded)?;
        if decoded.width != self.original_width || decoded.height != self.original_height {
            return Err(DssimError::DimensionMismatch {
                expected_width: self.original_width,
                expected_height: self.original_height,
                actual_width: decoded.width,
                actual_height: decoded.height,
            });
        }
        let first = &self.scales[0];
        let mut linear = LinearImage::from_rgba(decoded, first.width, first.height)?;
        let mut weighted = 0.0_f64;
        let mut weight_sum = 0.0_f64;
        for (idx, reference_scale) in self.scales.iter().enumerate() {
            let lab = linear.to_lab();
            let score = scale_ssim(reference_scale, &lab);
            let weight = SCALE_WEIGHTS[idx.min(SCALE_WEIGHTS.len() - 1)];
            weighted += weight * score;
            weight_sum += weight;
            if idx + 1 < self.scales.len() {
                linear = linear.downsample().ok_or_else(|| {
                    DssimError::InvalidImage(
                        "decoded image pyramid does not match reference scales".to_string(),
                    )
                })?;
            }
        }
        let ssim = (weighted / weight_sum).max(1e-6);
        if ssim >= 1.0 {
            Ok(0.0)
        } else {
            Ok((1.0 / ssim - 1.0).max(0.0))
        }
    }
}

/// Compares two equally sized RGBA images and returns a DSSIM score.
#[cfg(test)]
pub(crate) fn compare_rgba(original: &RgbaBuffer, decoded: &RgbaBuffer) -> Result<f64, DssimError> {
    validate_buffer(original)?;
    validate_buffer(decoded)?;
    if original.width != decoded.width || original.height != decoded.height {
        return Err(DssimError::DimensionMismatch {
            expected_width: original.width,
            expected_height: original.height,
            actual_width: decoded.width,
            actual_height: decoded.height,
        });
    }
    if original.data == decoded.data {
        return Ok(0.0);
    }
    DssimReference::prepare(original)?.compare(decoded)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rgba(width: u32, height: u32, f: impl Fn(u32, u32) -> [u8; 4]) -> RgbaBuffer {
        let mut data = Vec::with_capacity((width * height * 4) as usize);
        for y in 0..height {
            for x in 0..width {
                data.extend_from_slice(&f(x, y));
            }
        }
        RgbaBuffer {
            data,
            width,
            height,
        }
    }

    fn brute_channel_ssim(x: &[f32], y: &[f32], width: usize, height: usize) -> f64 {
        let mut total = 0.0_f64;
        for row in 0..height {
            let y0 = row.saturating_sub(HALF_WINDOW);
            let y1 = (row + HALF_WINDOW).min(height);
            for col in 0..width {
                let x0 = col.saturating_sub(HALF_WINDOW);
                let x1 = (col + HALF_WINDOW).min(width);
                let count = ((x1 - x0) * (y1 - y0)) as f64;
                let mut sx = 0.0;
                let mut sy = 0.0;
                let mut sxx = 0.0;
                let mut syy = 0.0;
                let mut sxy = 0.0;
                for yy in y0..y1 {
                    for xx in x0..x1 {
                        let idx = yy * width + xx;
                        let vx = x[idx] as f64;
                        let vy = y[idx] as f64;
                        sx += vx;
                        sy += vy;
                        sxx += vx * vx;
                        syy += vy * vy;
                        sxy += vx * vy;
                    }
                }
                let mu_x = sx / count;
                let mu_y = sy / count;
                let var_x = (sxx / count - mu_x * mu_x).max(0.0);
                let var_y = (syy / count - mu_y * mu_y).max(0.0);
                let max_cov = (var_x * var_y).sqrt();
                let cov = (sxy / count - mu_x * mu_y).clamp(-max_cov, max_cov);
                let numerator = (2.0 * mu_x * mu_y + C1) * (2.0 * cov + C2);
                let denominator = (mu_x * mu_x + mu_y * mu_y + C1) * (var_x + var_y + C2);
                total += numerator / denominator;
            }
        }
        total / (width * height) as f64
    }

    #[test]
    fn box_window_matches_brute_force_reference() {
        let width = 19;
        let height = 13;
        let mut x = Vec::with_capacity(width * height);
        let mut y = Vec::with_capacity(width * height);
        for row in 0..height {
            for col in 0..width {
                x.push(((row * width + col) % 17) as f32 / 17.0);
                y.push(((row * 3 + col * 5) % 19) as f32 / 19.0);
            }
        }
        let fast = channel_ssim(&x, &y, width, height);
        let brute = brute_channel_ssim(&x, &y, width, height);
        assert!((fast - brute).abs() < 1e-12, "fast={fast} brute={brute}");
    }

    #[test]
    fn constant_channel_matches_analytical_ssim() {
        let x = vec![0.2_f32; 16 * 16];
        let y = vec![0.7_f32; 16 * 16];
        let expected = (2.0 * 0.2 * 0.7 + C1) / (0.2 * 0.2 + 0.7 * 0.7 + C1);
        let actual = channel_ssim(&x, &y, 16, 16);
        assert!(
            (actual - expected).abs() < 1e-6,
            "actual={actual} expected={expected}"
        );
    }

    #[test]
    fn inverted_structure_produces_negative_covariance_score() {
        let width = 32;
        let height = 32;
        let mut x = Vec::new();
        let mut y = Vec::new();
        for row in 0..height {
            for col in 0..width {
                let v = if (row / 4 + col / 4) % 2 == 0 {
                    1.0
                } else {
                    0.0
                };
                x.push(v);
                y.push(1.0 - v);
            }
        }
        let score = channel_ssim(&x, &y, width, height);
        assert!(score < 0.05, "inverted score should be low: {score}");
    }

    #[test]
    fn fractional_downsampling_preserves_opposite_1025_stripes() {
        let width = 1025;
        let height = 8;
        let a = rgba(width, height, |x, _y| {
            let v = if x % 2 == 0 { 255 } else { 0 };
            [v, v, v, 255]
        });
        let b = rgba(width, height, |x, _y| {
            let v = if x % 2 == 0 { 0 } else { 255 };
            [v, v, v, 255]
        });
        let d = compare_rgba(&a, &b).expect("compare");
        assert!(
            d > 0.1,
            "opposite 1025->1024 stripes should be distinct, dssim={d}"
        );
        assert_eq!(compare_rgba(&a, &a).expect("identity"), 0.0);
    }

    #[test]
    fn identical_images_have_zero_dssim() {
        let img = rgba(64, 48, |x, y| {
            [
                ((x * 4) % 256) as u8,
                ((y * 5) % 256) as u8,
                ((x + y) * 3) as u8,
                255,
            ]
        });
        assert!(compare_rgba(&img, &img).expect("compare").abs() < 1e-9);
        let reference = DssimReference::prepare(&img).expect("prepare");
        assert!(reference.compare(&img).expect("compare").abs() < 1e-12);
    }

    #[test]
    fn degradation_increases_dssim() {
        let base = rgba(64, 64, |x, y| {
            let v = if (x / 4 + y / 4) % 2 == 0 { 200 } else { 40 };
            [v, v, v, 255]
        });
        let slight = rgba(64, 64, |x, y| {
            let v = if (x / 4 + y / 4) % 2 == 0 { 195 } else { 45 };
            [v, v, v, 255]
        });
        let heavy = rgba(64, 64, |x, y| {
            let v = if (x / 4 + y / 4) % 2 == 0 { 120 } else { 110 };
            [v, v, v, 255]
        });
        let d_slight = compare_rgba(&base, &slight).expect("slight");
        let d_heavy = compare_rgba(&base, &heavy).expect("heavy");
        assert!(d_slight > 0.0);
        assert!(d_heavy > d_slight);
    }

    #[test]
    fn dimension_mismatch_and_malformed_buffers_are_rejected() {
        let a = rgba(8, 8, |_, _| [10, 20, 30, 255]);
        let b = rgba(8, 9, |_, _| [10, 20, 30, 255]);
        assert!(matches!(
            compare_rgba(&a, &b),
            Err(DssimError::DimensionMismatch { .. })
        ));
        let truncated = RgbaBuffer {
            data: vec![0; 10],
            width: 2,
            height: 2,
        };
        assert!(matches!(
            compare_rgba(&a, &truncated),
            Err(DssimError::InvalidImage(_))
        ));
        let empty = RgbaBuffer {
            data: Vec::new(),
            width: 0,
            height: 0,
        };
        assert!(matches!(
            compare_rgba(&empty, &empty),
            Err(DssimError::InvalidImage(_))
        ));
    }

    #[test]
    fn alpha_difference_is_compared() {
        let transparent_white = rgba(16, 16, |_, _| [255, 255, 255, 0]);
        let opaque_white = rgba(16, 16, |_, _| [255, 255, 255, 255]);
        let d = compare_rgba(&transparent_white, &opaque_white).expect("compare");
        assert!(d > 0.0, "alpha-only difference must be visible, dssim={d}");
    }

    #[test]
    fn max_dimension_downscales_large_images_without_panicking() {
        let a = rgba(1100, 64, |x, y| [((x + y) % 256) as u8, 80, 120, 255]);
        let b = rgba(1100, 64, |x, y| [((x + y) % 256) as u8, 80, 120, 255]);
        assert_eq!(compare_rgba(&a, &b).expect("compare"), 0.0);
        let reference =
            DssimReference::prepare_with_max_dimension(&a, 64).expect("prepare bounded");
        assert_eq!(reference.max_dimension, 64);
        assert_eq!(reference.compare(&b).expect("compare bounded"), 0.0);
    }

    #[test]
    fn tiny_and_odd_dimensions_are_safe() {
        let one_a = rgba(1, 1, |_, _| [0, 0, 0, 255]);
        let one_b = rgba(1, 1, |_, _| [255, 255, 255, 255]);
        assert_eq!(compare_rgba(&one_a, &one_a).expect("same 1x1"), 0.0);
        assert!(compare_rgba(&one_a, &one_b).expect("diff 1x1") > 0.0);
        let odd_a = rgba(3, 5, |x, y| [x as u8 * 40, y as u8 * 30, 60, 255]);
        let odd_b = rgba(3, 5, |x, y| [x as u8 * 40, y as u8 * 30, 60, 255]);
        assert_eq!(compare_rgba(&odd_a, &odd_b).expect("odd 3x5"), 0.0);
    }

    #[test]
    fn numerically_identical_constant_images_have_zero_drift() {
        let img = rgba(1024, 1024, |_, _| [0, 0, 0, 255]);
        let reference = DssimReference::prepare(&img).expect("prepare");
        let d = reference.compare(&img).expect("compare");
        assert!(d < 1e-12, "constant identical drift: {d}");
    }
}
