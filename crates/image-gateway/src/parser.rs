use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;

use crate::types::{
    ColorizeOptions, CropOptions, DuotoneOptions, Gravity, GravityType, MonochromeOptions,
    PaddingOptions, ResizeFilter, ResizeType, TargetFormat, TransformOptions, TrimOptions,
    UnsharpMaskingOptions, WatermarkAnchor,
};

pub fn parse_watermark_anchor(value: Option<&str>, fallback: WatermarkAnchor) -> WatermarkAnchor {
    let normalized = value
        .map(|v| v.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if normalized.is_empty() {
        return fallback;
    }
    match normalized.as_str() {
        "left" | "top" | "start" | "north" | "west" => WatermarkAnchor::Start,
        "center" | "middle" => WatermarkAnchor::Center,
        "right" | "bottom" | "end" | "south" | "east" => WatermarkAnchor::End,
        _ => match normalized.parse::<i32>() {
            Ok(pixels) if pixels >= 0 => WatermarkAnchor::Pixels(pixels),
            _ => fallback,
        },
    }
}

pub fn parse_color_string(value: Option<&str>) -> String {
    let normalized = value
        .map(|v| v.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if normalized.is_empty() {
        return "#ffffff".to_string();
    }
    match normalized.as_str() {
        "white" => return "#ffffff".to_string(),
        "black" => return "#000000".to_string(),
        "red" => return "#ff0000".to_string(),
        "green" => return "#00ff00".to_string(),
        "blue" => return "#0000ff".to_string(),
        "transparent" => return "rgba(0,0,0,0)".to_string(),
        _ => {}
    }
    let hex = normalized.strip_prefix('#').unwrap_or(&normalized);
    if (hex.len() == 6 || hex.len() == 8) && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return format!("#{hex}");
    }
    "#ffffff".to_string()
}

pub fn parse_path(path: &str) -> TransformOptions {
    let mut options = TransformOptions::default();
    let trimmed = path.trim_matches('/');
    if trimmed.is_empty() {
        return options;
    }

    for segment in trimmed.split('/').filter(|s| !s.is_empty()) {
        if segment == "meta" || segment == "info" {
            options.is_meta = true;
            continue;
        }
        if matches!(
            segment,
            "fit-in" | "adaptive-fit-in" | "full-fit-in" | "adaptive-full-fit-in"
        ) {
            options.fit_in = true;
            continue;
        }
        if segment == "stretch" {
            options.stretch = true;
            continue;
        }
        if segment == "smart" {
            options.smart = true;
            continue;
        }
        if let Some(filters) = segment.strip_prefix("filters:") {
            parse_filters(filters, &mut options);
            continue;
        }

        if let Some((width, height, flip_h, flip_v)) = parse_geometry(segment) {
            options.width = width;
            options.height = height;
            options.flip_horizontal = flip_h;
            options.flip_vertical = flip_v;
        }
    }

    options
}

fn parse_geometry(segment: &str) -> Option<(Option<u32>, Option<u32>, bool, bool)> {
    let sep = segment.find('x')?;
    let raw_w = &segment[..sep];
    let raw_h = &segment[sep + 1..];
    let flip_h = raw_w.starts_with('-');
    let flip_v = raw_h.starts_with('-');
    let width = parse_dimension(if flip_h { &raw_w[1..] } else { raw_w });
    let height = parse_dimension(if flip_v { &raw_h[1..] } else { raw_h });
    if width.is_none() && height.is_none() {
        return None;
    }
    Some((width, height, flip_h, flip_v))
}

fn parse_dimension(value: &str) -> Option<u32> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let parsed = value.parse::<u32>().ok()?;
    (parsed > 0).then_some(parsed)
}

fn parse_bool_arg(raw: &str) -> bool {
    let flag = raw.trim().to_ascii_lowercase();
    flag == "1" || flag == "true"
}

fn parse_bool_default_true(raw: &str) -> bool {
    let flag = raw.trim().to_ascii_lowercase();
    flag.is_empty() || flag == "1" || flag == "true"
}

fn decode_b64_url(encoded: &str) -> Option<String> {
    let trimmed = encoded.trim_end_matches('=');
    URL_SAFE_NO_PAD
        .decode(trimmed)
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok())
}

fn parse_filters(content: &str, options: &mut TransformOptions) {
    for filter in split_top_level(content) {
        let Some((name, args)) = split_filter(filter.trim()) else {
            continue;
        };

        match name.as_str() {
            "format" => {
                if let Some(fmt) = TargetFormat::from_str_normalized(args.trim()) {
                    options.format = Some(fmt);
                }
            }
            "quality" => {
                if let Ok(q) = args.trim().parse::<i32>() {
                    options.quality = q.clamp(1, 100) as u8;
                }
            }
            "blur" => {
                if let Some(first) = args.split(',').next() {
                    if let Ok(sigma) = first.trim().parse::<f64>() {
                        if sigma.is_finite() {
                            options.blur_sigma = Some(sigma.max(0.1));
                        }
                    }
                }
            }
            "sharpen" => {
                if let Ok(sigma) = args.trim().parse::<f64>() {
                    if sigma.is_finite() {
                        options.sharpen_sigma = Some(sigma.max(0.1));
                    }
                }
            }
            "contrast" => {
                if let Ok(contrast) = args.trim().parse::<f64>() {
                    if contrast.is_finite() {
                        options.contrast = Some(contrast);
                    }
                }
            }
            "brightness" => {
                if let Ok(brightness) = args.trim().parse::<i32>() {
                    options.brightness = Some(brightness);
                }
            }
            "grayscale" => options.grayscale = true,
            "invert" => options.invert = true,
            "rotate" => {
                if let Ok(deg) = args.trim().parse::<i32>() {
                    options.rotate_deg = Some(deg);
                }
            }
            "text" => {
                let parts: Vec<&str> = args.split(',').collect();
                if let Some(encoded) = parts.first().and_then(|s| s.strip_prefix("b64:")) {
                    if let Some(text) = decode_b64_url(encoded) {
                        options.watermark_text = Some(text);
                    }
                }
                options.watermark_x =
                    parse_watermark_anchor(parts.get(1).copied(), WatermarkAnchor::Center);
                options.watermark_y =
                    parse_watermark_anchor(parts.get(2).copied(), WatermarkAnchor::End);
                if let Some(font_spec) = parts.get(3) {
                    if let Some(size_token) = font_spec.split_whitespace().last() {
                        if let Ok(size) = size_token.parse::<i32>() {
                            options.watermark_font_size = size.clamp(8, 200) as u32;
                        }
                    }
                }
                if let Some(color) = parts.get(4) {
                    options.watermark_color = parse_color_string(Some(color));
                }
                if let Some(opacity_raw) = parts.get(5) {
                    if let Ok(opacity) = opacity_raw.trim().parse::<f64>() {
                        if opacity.is_finite() {
                            options.watermark_opacity = (opacity / 100.0).clamp(0.0, 1.0);
                        }
                    }
                }
            }
            "upscale" | "enlarge" => {
                options.enlarge = Some(parse_bool_default_true(&args));
            }
            "no_upscale" => {
                if parse_bool_default_true(&args) {
                    options.enlarge = Some(false);
                }
            }
            "trim" => {
                let parts: Vec<&str> = args.split(',').collect();
                if let Ok(threshold) = parts.first().unwrap_or(&"").trim().parse::<f64>() {
                    if threshold.is_finite() {
                        let color = parts
                            .get(1)
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        let equal_horizontal = parts.get(2).is_some_and(|s| parse_bool_arg(s));
                        let equal_vertical = parts.get(3).is_some_and(|s| parse_bool_arg(s));
                        options.trim = Some(TrimOptions {
                            threshold,
                            color,
                            equal_horizontal,
                            equal_vertical,
                        });
                    }
                }
            }
            "padding" => {
                let parts: Vec<Option<i32>> = args
                    .split(',')
                    .map(|s| s.trim().parse::<i32>().ok())
                    .collect();
                if let Some(Some(top)) = parts.first().copied() {
                    let right = parts.get(1).copied().flatten().unwrap_or(top);
                    let bottom = parts.get(2).copied().flatten().unwrap_or(top);
                    let left = parts.get(3).copied().flatten().unwrap_or(right);
                    options.padding = Some(PaddingOptions {
                        top: top as f64,
                        right: right as f64,
                        bottom: bottom as f64,
                        left: left as f64,
                    });
                }
            }
            "pixelate" => {
                if let Ok(size) = args.trim().parse::<f64>() {
                    if size.is_finite() && size > 1.0 {
                        options.pixelate_size = Some(size);
                    }
                }
            }
            "saturation" => {
                if let Ok(sat) = args.trim().parse::<f64>() {
                    if sat.is_finite() && sat >= 0.0 {
                        options.saturation = Some(sat);
                    }
                }
            }
            "max_bytes" => {
                if let Ok(max_bytes) = args.trim().parse::<usize>() {
                    if max_bytes > 0 {
                        options.max_bytes = Some(max_bytes);
                    }
                }
            }
            "background" => {
                let mut parts = args.split(',');
                let color = parse_color_string(parts.next());
                options.background = Some(color);
                if let Some(alpha_raw) = parts.next() {
                    if let Ok(alpha) = alpha_raw.trim().parse::<f64>() {
                        if alpha.is_finite() {
                            let norm = if alpha > 1.0 { alpha / 100.0 } else { alpha };
                            options.background_alpha = Some(norm.clamp(0.0, 1.0));
                        }
                    }
                }
            }
            "png_options" => {
                let parts: Vec<String> = args
                    .split(',')
                    .map(|s| s.trim().to_ascii_lowercase())
                    .collect();
                let mut current = options.png_options.unwrap_or_default();
                current.interlaced = parts.first().is_some_and(|s| s == "1" || s == "true");
                current.quantize = parts.get(1).is_some_and(|s| s == "1" || s == "true");
                if let Some(colors_raw) = parts.get(2) {
                    if let Ok(colors) = colors_raw.parse::<u32>() {
                        if colors > 0 {
                            current.quantization_colors = Some(colors);
                        }
                    }
                }
                options.png_options = Some(current);
            }
            "gravity" => {
                let first = args
                    .split(',')
                    .next()
                    .unwrap_or("ce")
                    .trim()
                    .to_ascii_lowercase();
                let ty = if first.is_empty() {
                    "ce"
                } else {
                    first.as_str()
                };
                if matches!(
                    ty,
                    "no" | "so" | "ea" | "we" | "noea" | "nowe" | "soea" | "sowe" | "ce" | "sm"
                ) {
                    if let Some(kind) = GravityType::from_str_code(ty) {
                        options.gravity = Some(Gravity {
                            kind,
                            x: None,
                            y: None,
                            classes: Vec::new(),
                            weights: Vec::new(),
                        });
                    }
                }
            }
            "crop" => {
                let parts: Vec<&str> = args.split(',').collect();
                if let (Ok(w), Ok(h)) = (
                    parts.first().unwrap_or(&"").trim().parse::<f64>(),
                    parts.get(1).unwrap_or(&"").trim().parse::<f64>(),
                ) {
                    if w.is_finite() && w > 0.0 && h.is_finite() && h > 0.0 {
                        options.crop = Some(CropOptions {
                            width: w,
                            height: h,
                            gravity: None,
                        });
                    }
                }
            }
            "dpr" => {
                if let Ok(dpr) = args.trim().parse::<f64>() {
                    if dpr.is_finite() && dpr > 0.0 {
                        options.dpr = Some(dpr);
                    }
                }
            }
            "zoom" => {
                if let Ok(zoom) = args.trim().parse::<f64>() {
                    if zoom.is_finite() && zoom > 0.0 {
                        options.zoom = Some(zoom);
                    }
                }
            }
            "extend" => {
                let first = args.split(',').next().unwrap_or("");
                options.extend = parse_bool_default_true(first);
            }
            "extend_aspect_ratio" => {
                let first = args.split(',').next().unwrap_or("");
                let flag = parse_bool_default_true(first);
                options.extend = flag;
                options.extend_aspect_ratio = flag;
            }
            "resize_filter" | "resizing_algorithm" => {
                options.resize_filter = match args.trim().to_ascii_lowercase().as_str() {
                    "nearest" => Some(ResizeFilter::Nearest),
                    "linear" => Some(ResizeFilter::Linear),
                    "cubic" => Some(ResizeFilter::Cubic),
                    "lanczos2" => Some(ResizeFilter::Lanczos2),
                    "lanczos3" => Some(ResizeFilter::Lanczos3),
                    _ => options.resize_filter,
                };
            }
            "resizing_type" => {
                options.resize_type = match args.trim().to_ascii_lowercase().as_str() {
                    "fit" => Some(ResizeType::Fit),
                    "fill" => Some(ResizeType::Fill),
                    "fill-down" => Some(ResizeType::FillDown),
                    "force" => Some(ResizeType::Force),
                    "auto" => Some(ResizeType::Auto),
                    _ => options.resize_type,
                };
            }
            "min_width" | "min-width" => {
                if let Ok(v) = args.trim().parse::<u32>() {
                    if v > 0 {
                        options.min_width = Some(v);
                    }
                }
            }
            "min_height" | "min-height" => {
                if let Ok(v) = args.trim().parse::<u32>() {
                    if v > 0 {
                        options.min_height = Some(v);
                    }
                }
            }
            "auto_rotate" => {
                let flag = args.trim().to_ascii_lowercase();
                options.auto_rotate = Some(flag != "0" && flag != "false");
            }
            "adjust" => {
                let parts: Vec<&str> = args.split(',').collect();
                if let Ok(br) = parts.first().unwrap_or(&"").trim().parse::<i32>() {
                    options.brightness = Some(br);
                }
                if let Ok(co) = parts.get(1).unwrap_or(&"").trim().parse::<f64>() {
                    if co.is_finite() {
                        options.contrast = Some(co);
                    }
                }
                if let Ok(sa) = parts.get(2).unwrap_or(&"").trim().parse::<f64>() {
                    if sa.is_finite() {
                        options.saturation = Some(sa);
                    }
                }
            }
            "gamma" => {
                if let Ok(g) = args.trim().parse::<f64>() {
                    if g.is_finite() && g > 0.0 {
                        options.gamma = Some(g);
                    }
                }
            }
            "monochrome" => {
                let parts: Vec<&str> = args.split(',').collect();
                if let Ok(intensity) = parts.first().unwrap_or(&"").trim().parse::<f64>() {
                    if intensity.is_finite() {
                        let color = parts
                            .get(1)
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        options.monochrome = Some(MonochromeOptions {
                            intensity: intensity.clamp(0.0, 1.0),
                            color,
                        });
                    }
                }
            }
            "duotone" => {
                let parts: Vec<&str> = args.split(',').collect();
                if let Ok(intensity) = parts.first().unwrap_or(&"").trim().parse::<f64>() {
                    if intensity.is_finite() {
                        let dark = parts
                            .get(1)
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                            .unwrap_or("#000000")
                            .to_string();
                        let light = parts
                            .get(2)
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                            .unwrap_or("#ffffff")
                            .to_string();
                        options.duotone = Some(DuotoneOptions {
                            intensity: intensity.clamp(0.0, 1.0),
                            dark,
                            light,
                        });
                    }
                }
            }
            "colorize" => {
                let parts: Vec<&str> = args.split(',').collect();
                if let Ok(opacity) = parts.first().unwrap_or(&"").trim().parse::<f64>() {
                    if opacity.is_finite() {
                        let color = parts
                            .get(1)
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                            .unwrap_or("#000000")
                            .to_string();
                        let keep_alpha = parts.get(2).is_some_and(|s| parse_bool_arg(s));
                        options.colorize = Some(ColorizeOptions {
                            opacity: opacity.clamp(0.0, 1.0),
                            color,
                            keep_alpha,
                        });
                    }
                }
            }
            "unsharp_masking" => {
                let parts: Vec<&str> = args.split(',').collect();
                let mode = parts
                    .first()
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let weight = parts
                    .get(1)
                    .and_then(|s| s.trim().parse::<f64>().ok())
                    .filter(|v| v.is_finite() && *v != 0.0)
                    .unwrap_or(1.0);
                let divider = parts
                    .get(2)
                    .and_then(|s| s.trim().parse::<f64>().ok())
                    .filter(|v| v.is_finite() && *v != 0.0)
                    .unwrap_or(4.0);
                options.unsharp_masking = Some(UnsharpMaskingOptions {
                    mode,
                    weight,
                    divider,
                });
            }
            "jpeg_options" => {
                let parts: Vec<String> = args
                    .split(',')
                    .map(|s| s.trim().to_ascii_lowercase())
                    .collect();
                let mut current = options.jpeg_options.unwrap_or_default();
                current.progressive = parts.first().is_some_and(|s| s == "1" || s == "true");
                current.no_subsample = parts.get(1).is_some_and(|s| s == "1" || s == "true");
                options.jpeg_options = Some(current);
            }
            "webp_options" => {
                let parts: Vec<&str> = args.split(',').map(str::trim).collect();
                let mut current = options.webp_options.clone().unwrap_or_default();
                let first = parts
                    .first()
                    .copied()
                    .map(str::to_ascii_lowercase)
                    .filter(|s| !s.is_empty());
                match first.as_deref() {
                    Some("lossy" | "near_lossless" | "lossless") => {
                        current.mode = first;
                        current.compression = None;
                    }
                    Some(raw) => {
                        current.mode = None;
                        current.compression = raw.parse::<i32>().ok().map(|v| v.clamp(0, 6));
                    }
                    None => {}
                }
                current.smart_subsample = parts.get(1).is_some_and(|s| parse_bool_arg(s));
                if let Some(preset) = parts
                    .get(2)
                    .map(|s| s.to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                {
                    current.preset = Some(preset);
                }
                options.webp_options = Some(current);
            }
            "avif_options" => {
                options.avif_options = Some(crate::types::AvifOptions {
                    subsample: Some(args.trim().to_string()),
                });
            }
            "hue" => {
                if let Ok(deg) = args.trim().parse::<f64>() {
                    if deg.is_finite() {
                        options.hue_rotate_deg = Some(deg);
                    }
                }
            }
            "modulate" => {
                let parts: Vec<&str> = args.split(',').collect();
                if let Ok(brightness) = parts.first().unwrap_or(&"").trim().parse::<f64>() {
                    if brightness.is_finite() && brightness >= 0.0 {
                        if brightness == 0.0 {
                            options.brightness = Some(-255);
                        } else if (brightness - 1.0).abs() > f64::EPSILON {
                            let scaled = ((brightness - 1.0) * 100.0).round() as i32;
                            options.brightness = Some(scaled.clamp(-255, 255));
                        }
                    }
                }
                if let Ok(sat) = parts.get(1).unwrap_or(&"").trim().parse::<f64>() {
                    if sat.is_finite() && sat >= 0.0 {
                        options.saturation = Some(sat);
                    }
                }
                if let Ok(hue) = parts.get(2).unwrap_or(&"").trim().parse::<f64>() {
                    if hue.is_finite() {
                        options.hue_rotate_deg = Some(hue);
                    }
                }
            }
            "bitdepth" => {
                if let Ok(depth) = args.trim().parse::<u8>() {
                    if (1..=8).contains(&depth) {
                        options.png_bit_depth = Some(depth);
                    }
                }
            }
            "vts" | "video_thumbnail_second" => {
                if let Ok(sec) = args.trim().parse::<f64>() {
                    if sec.is_finite() && sec >= 0.0 {
                        options.video_second = Some(sec);
                    }
                }
            }
            "strip_metadata" | "strip_exif" => {
                options.strip_metadata = Some(parse_bool_default_true(&args));
            }
            "strip_icc" => {
                options.strip_color_profile = Some(parse_bool_default_true(&args));
            }
            "keep_copyright" => {
                options.keep_copyright = parse_bool_default_true(&args);
            }
            "disable_animation" => {
                options.disable_animation = parse_bool_default_true(&args);
            }
            "page" => {
                // Thumbor/imagor `page(n)` is 1-based while TransformOptions.page is 0-based.
                if let Ok(p) = args.trim().parse::<u32>() {
                    options.page = p.saturating_sub(1);
                }
            }
            "dpi" | "pdf_dpi" => {
                if let Ok(dpi) = args.trim().parse::<u32>() {
                    if (36..=600).contains(&dpi) {
                        options.pdf_dpi = Some(dpi);
                    }
                }
            }
            "watermark" => {
                let parts: Vec<&str> = args.split(',').collect();
                options.watermark_x =
                    parse_watermark_anchor(parts.get(1).copied(), WatermarkAnchor::Center);
                options.watermark_y =
                    parse_watermark_anchor(parts.get(2).copied(), WatermarkAnchor::End);
                if let Some(op) = parts.get(3) {
                    if let Ok(opacity) = op.trim().parse::<f64>() {
                        if opacity.is_finite() {
                            options.watermark_opacity = (opacity / 100.0).clamp(0.0, 1.0);
                        }
                    }
                }
                if let Some(w_raw) = parts.get(4) {
                    if let Ok(w) = w_raw.trim().parse::<u32>() {
                        options.watermark_image_width = Some(w);
                    }
                }
                if let Some(h_raw) = parts.get(5) {
                    if let Ok(h) = h_raw.trim().parse::<u32>() {
                        options.watermark_image_height = Some(h);
                    }
                }
            }
            _ => {}
        }
    }
}

fn split_top_level(content: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (idx, ch) in content.char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            ':' if depth == 0 => {
                parts.push(&content[start..idx]);
                start = idx + 1;
            }
            _ => {}
        }
    }
    parts.push(&content[start..]);
    parts
}

fn split_filter(filter: &str) -> Option<(String, String)> {
    let open = filter.find('(')?;
    let close = filter.rfind(')')?;
    if close <= open {
        return None;
    }
    Some((
        filter[..open].to_string(),
        percent_decode(&filter[open + 1..close]),
    ))
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(byte) = u8::from_str_radix(hex_str, 16) {
                    out.push(byte);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_fit_in_geometry_and_filters() {
        let options = parse_path("/fit-in/400x300/filters:format(webp):quality(85)/");
        assert_eq!(options.width, Some(400));
        assert_eq!(options.height, Some(300));
        assert!(options.fit_in);
        assert_eq!(options.format, Some(TargetFormat::Webp));
        assert_eq!(options.quality, 85);
    }

    #[test]
    fn parses_smartcrop_and_effects() {
        let options = parse_path(
            "/300x0/smart/filters:format(jpeg):quality(90):blur(2.5):grayscale():rotate(90)/",
        );
        assert_eq!(options.width, Some(300));
        assert_eq!(options.height, None);
        assert!(options.smart);
        assert_eq!(options.format, Some(TargetFormat::Jpeg));
        assert_eq!(options.blur_sigma, Some(2.5));
        assert!(options.grayscale);
        assert_eq!(options.rotate_deg, Some(90));
    }

    #[test]
    fn parses_percent_encoded_base64url_text_watermark() {
        let encoded = URL_SAFE_NO_PAD.encode("ACME");
        let options = parse_path(&format!(
            "/filters:format(png):text(b64%3A{encoded},center,bottom,sans%20bold%2020,white,100,,0,low,false,word)/"
        ));
        assert_eq!(options.watermark_text.as_deref(), Some("ACME"));
        assert_eq!(options.watermark_opacity, 1.0);
        assert_eq!(options.watermark_font_size, 20);
        assert_eq!(options.watermark_color, "#ffffff");
    }

    #[test]
    fn parses_image_watermark() {
        let options = parse_path(
            "/filters:format(png):watermark(b64%3AaHR0cDovL2V4YW1wbGUuY29tL3dtLnBuZw,center,center,50,120,80)/",
        );
        assert_eq!(options.watermark_opacity, 0.5);
        assert_eq!(options.watermark_image_width, Some(120));
        assert_eq!(options.watermark_image_height, Some(80));
    }

    #[test]
    fn parses_metadata_mode() {
        assert!(parse_path("/meta/").is_meta);
    }

    #[test]
    fn parses_pdf_page_and_dpi_filters() {
        let options = parse_path("/fit-in/800x0/filters:format(webp):page(2):dpi(180)/");
        assert_eq!(options.width, Some(800));
        assert_eq!(options.height, None);
        assert!(options.fit_in);
        assert_eq!(options.format, Some(TargetFormat::Webp));
        assert_eq!(options.page, 1);
        assert_eq!(options.pdf_dpi, Some(180));
    }

    #[test]
    fn parses_gif_output_format() {
        let options = parse_path("/filters:format(gif)/");
        assert_eq!(options.format, Some(TargetFormat::Gif));
    }
}
