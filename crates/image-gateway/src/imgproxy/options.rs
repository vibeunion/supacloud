use std::collections::HashSet;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;

use crate::config::ImgproxyConfig;
use crate::error::GatewayError;
use crate::types::{
    AutoQualityOptions, AvifOptions, BlurArea, BlurDetectionsOptions, ColorizeOptions,
    CropObjectsOptions, CropOptions, DrawDetectionsOptions, DuotoneOptions, Gravity, GravityType,
    Hashsum, ImgproxyRequest, InfoOptions, JpegOptions, MonochromeOptions, PaddingOptions,
    PngOptions, ProgressiveBlurOptions, ResizeFilter, ResizeType, SourceRef, TargetFormat,
    TransformOptions, TrimOptions, UnsharpMaskingOptions, VideoThumbnailAnimationOptions,
    VideoThumbnailTileOptions, WebpOptions,
};

fn split_option<'a>(segment: &'a str, separator: &str) -> (&'a str, Vec<&'a str>) {
    let mut parts = segment.split(separator);
    let name = parts.next().unwrap_or("");
    let args: Vec<&str> = parts.collect();
    (name, args)
}

fn arg_str<'a>(args: &'a [&'a str], idx: usize) -> Option<&'a str> {
    args.get(idx).copied()
}

fn float_val(value: Option<&str>, fallback: f64) -> f64 {
    let Some(v) = value.filter(|s| !s.is_empty()) else {
        return fallback;
    };
    v.parse::<f64>()
        .ok()
        .filter(|n| n.is_finite())
        .unwrap_or(fallback)
}

fn int_val(value: Option<&str>, fallback: i64) -> i64 {
    let Some(v) = value.filter(|s| !s.is_empty()) else {
        return fallback;
    };
    v.parse::<i64>().unwrap_or(fallback)
}

fn bool_val(value: Option<&str>, fallback: bool) -> bool {
    let Some(v) = value.filter(|s| !s.is_empty()) else {
        return fallback;
    };
    let lower = v.to_ascii_lowercase();
    lower == "1" || lower == "t" || lower == "true"
}

fn decode_base64_url(value: &str) -> Result<String, GatewayError> {
    let trimmed = value.trim_end_matches('=');
    let bytes = URL_SAFE_NO_PAD
        .decode(trimmed)
        .map_err(|_| GatewayError::bad_request("Invalid URL-safe Base64 value"))?;
    String::from_utf8(bytes).map_err(|_| GatewayError::bad_request("Invalid URL-safe Base64 value"))
}

fn require_object_detection(config: &ImgproxyConfig) -> Result<(), GatewayError> {
    if config.object_detection_ready() {
        Ok(())
    } else {
        Err(GatewayError::unprocessable(
            "object detection requires ONNX build (supacloud-image-onnx), IMGPROXY_ENABLE_ONNX=1, and IMGPROXY_OBJECT_DETECTION_NET",
        ))
    }
}

fn validate_gravity(
    gravity: Option<&Gravity>,
    config: &ImgproxyConfig,
) -> Result<(), GatewayError> {
    if gravity.is_some_and(|g| matches!(g.kind, GravityType::Obj | GravityType::Objw)) {
        require_object_detection(config)?;
    }
    Ok(())
}

fn check_allowed_options(
    segments: &[String],
    config: &ImgproxyConfig,
    info: bool,
) -> Result<(), GatewayError> {
    let allowed = if info {
        &config.allowed_info_options
    } else {
        &config.allowed_processing_options
    };
    if allowed.is_empty() {
        return Ok(());
    }
    for segment in segments {
        let (name, _) = split_option(segment, &config.args_separator);
        if name.is_empty() || name == "-" || name == "preset" || name == "pr" {
            continue;
        }
        if !allowed.contains(name) {
            return Err(GatewayError::unprocessable(format!(
                "{} option is not allowed: {name}",
                if info { "Info" } else { "Processing" }
            )));
        }
    }
    Ok(())
}

fn parse_gravity(args: &[&str], start_index: usize) -> Result<Option<Gravity>, GatewayError> {
    let Some(raw_type) = args.get(start_index).copied().filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let Some(kind) = GravityType::from_str_code(raw_type) else {
        return Err(GatewayError::bad_request(format!(
            "Unknown gravity type: {raw_type}"
        )));
    };
    if matches!(kind, GravityType::Re | GravityType::Ch) {
        return Err(GatewayError::bad_request(format!(
            "Unknown gravity type: {raw_type}"
        )));
    }
    if kind == GravityType::Fp {
        return Ok(Some(Gravity {
            kind,
            x: Some(float_val(arg_str(args, start_index + 1), 0.5)),
            y: Some(float_val(arg_str(args, start_index + 2), 0.5)),
            classes: Vec::new(),
            weights: Vec::new(),
        }));
    }
    if kind == GravityType::Obj || kind == GravityType::Objw {
        let values = &args[start_index + 1..];
        let mut classes = Vec::new();
        let mut weights = Vec::new();
        let mut idx = 0usize;
        while idx < values.len() {
            classes.push(values[idx].to_string());
            if kind == GravityType::Objw {
                weights.push(float_val(values.get(idx + 1).copied(), 1.0));
                idx += 2;
            } else {
                weights.push(1.0);
                idx += 1;
            }
        }
        return Ok(Some(Gravity {
            kind,
            x: None,
            y: None,
            classes,
            weights,
        }));
    }
    Ok(Some(Gravity {
        kind,
        x: Some(float_val(arg_str(args, start_index + 1), 0.0)),
        y: Some(float_val(arg_str(args, start_index + 2), 0.0)),
        classes: Vec::new(),
        weights: Vec::new(),
    }))
}

fn parse_background(args: &[&str]) -> Option<String> {
    if args.len() >= 3
        && args[..3]
            .iter()
            .all(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
    {
        let r = int_val(Some(args[0]), 0).clamp(0, 255) as u8;
        let g = int_val(Some(args[1]), 0).clamp(0, 255) as u8;
        let b = int_val(Some(args[2]), 0).clamp(0, 255) as u8;
        return Some(format!("#{r:02x}{g:02x}{b:02x}"));
    }
    args.first()
        .copied()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn parse_padding(args: &[&str]) -> PaddingOptions {
    let values: Vec<f64> = args
        .iter()
        .filter(|v| !v.is_empty())
        .map(|v| float_val(Some(v), 0.0))
        .collect();
    match values.len() {
        0 => PaddingOptions {
            top: 0.0,
            right: 0.0,
            bottom: 0.0,
            left: 0.0,
        },
        1 => PaddingOptions {
            top: values[0],
            right: values[0],
            bottom: values[0],
            left: values[0],
        },
        2 => PaddingOptions {
            top: values[0],
            right: values[1],
            bottom: values[0],
            left: values[1],
        },
        3 => PaddingOptions {
            top: values[0],
            right: values[1],
            bottom: values[2],
            left: values[1],
        },
        _ => PaddingOptions {
            top: values[0],
            right: values[1],
            bottom: values[2],
            left: values[3],
        },
    }
}

fn default_transform(config: &ImgproxyConfig) -> TransformOptions {
    let mut format_quality = std::collections::HashMap::new();
    for (k, v) in &config.format_quality {
        if let Some(fmt) = crate::types::TargetFormat::from_str_normalized(k) {
            format_quality.insert(fmt, *v);
        }
    }
    TransformOptions {
        quality: config.quality,
        format_quality,
        watermark_x: crate::types::WatermarkAnchor::Center,
        watermark_y: crate::types::WatermarkAnchor::End,
        watermark_color: "#000000".to_string(),
        watermark_font_size: 16,
        resize_type: Some(ResizeType::Fit),
        enlarge: Some(false),
        auto_rotate: Some(config.auto_rotate),
        strip_color_profile: Some(config.strip_color_profile),
        strip_metadata: Some(config.strip_metadata),
        max_animation_frames: config.max_animation_frames,
        max_animation_frame_resolution: config.max_animation_frame_resolution,
        keep_c2pa: config.keep_c2pa,
        object_detection_model_path: (!config.object_detection_model_path.is_empty())
            .then(|| config.object_detection_model_path.clone()),
        onnx_threads: Some(config.onnx_threads),
        object_detection_confidence: Some(config.object_detection_confidence),
        watermark_font_path: config.watermark_font_path.clone(),
        watermark_opacity: config.watermark_opacity,
        object_detection_net_type: config.object_detection_net_type.clone(),
        object_detection_net_size: config.object_detection_net_size,
        object_detection_nms_threshold: config.object_detection_nms_threshold,
        object_detection_swap_rb: config.object_detection_swap_rb,
        object_detection_normalization: config.object_detection_normalization.clone(),
        object_detection_layout: config.object_detection_layout.clone(),
        object_detection_letterbox: config.object_detection_letterbox,
        object_detection_output_schema: config.object_detection_output_schema.clone(),
        object_detection_fallback_to_smart_crop: config.object_detection_fallback_to_smart_crop,
        object_class_names: config.object_class_names.clone(),
        object_class_weights: config.object_class_weights.clone(),
        classification_model_path: (!config.classification_model_path.is_empty())
            .then(|| config.classification_model_path.clone()),
        classification_net_size: config.classification_net_size,
        classification_threshold: config.classification_threshold,
        classification_normalization: config.classification_normalization.clone(),
        classification_layout: config.classification_layout.clone(),
        classification_output_type: config.classification_output_type.clone(),
        classification_class_names: config.classification_class_names.clone(),
        unsharp_masking: (config.unsharp_masking_mode == "always").then(|| UnsharpMaskingOptions {
            mode: Some("always".to_string()),
            weight: config.unsharp_masking_weight,
            divider: config.unsharp_masking_divider,
        }),
        auto_quality: (config.autoquality_method != "none").then(|| AutoQualityOptions {
            method: config.autoquality_method.clone(),
            target: config.autoquality_target,
            min: config.autoquality_min,
            max: config.autoquality_max,
            allowed_error: config.autoquality_allowed_error,
        }),
        autoquality_dssim_max_dimension: config.autoquality_dssim_max_dimension,
        jxl_encoder_path: config.jxl_encoder_path.clone(),
        ..TransformOptions::default()
    }
}

fn apply_presets(
    segments: &[String],
    config: &ImgproxyConfig,
    apply_default: bool,
) -> Result<Vec<String>, GatewayError> {
    let mut requested = Vec::new();
    let mut regular = Vec::new();
    for segment in segments {
        let (name, args) = split_option(segment, &config.args_separator);
        if name == "preset" || name == "pr" {
            for arg in args {
                let trimmed = arg.trim();
                if !trimmed.is_empty() {
                    requested.push(trimmed.to_string());
                }
            }
        } else {
            regular.push(segment.clone());
        }
    }

    let mut applied = HashSet::new();
    let mut expanded = Vec::new();
    let mut expand_preset = |name: &str| -> Result<(), GatewayError> {
        if name.is_empty() || applied.contains(name) {
            return Ok(());
        }
        let Some(definition) = config.presets.get(name) else {
            return Err(GatewayError::bad_request(format!("Unknown preset: {name}")));
        };
        applied.insert(name.to_string());
        for option in definition
            .split('/')
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            expanded.push(option.to_string());
        }
        Ok(())
    };

    if apply_default && config.presets.contains_key("default") {
        expand_preset("default")?;
    }
    for name in requested {
        expand_preset(&name)?;
    }

    if config.only_presets && !regular.is_empty() {
        return Err(GatewayError::bad_request(
            "Only preset options are allowed by IMGPROXY_ONLY_PRESETS",
        ));
    }

    expanded.extend(regular);
    Ok(expanded)
}

fn parse_resize_type(value: &str) -> Result<ResizeType, GatewayError> {
    match value {
        "fit" => Ok(ResizeType::Fit),
        "fill" => Ok(ResizeType::Fill),
        "fill-down" => Ok(ResizeType::FillDown),
        "force" => Ok(ResizeType::Force),
        "auto" => Ok(ResizeType::Auto),
        _ => Err(GatewayError::bad_request(format!(
            "Unknown resizing type: {value}"
        ))),
    }
}

pub fn parse_processing_options(
    segments: &[String],
    source: SourceRef,
    config: &ImgproxyConfig,
) -> Result<ImgproxyRequest, GatewayError> {
    check_allowed_options(segments, config, false)?;
    let expanded = apply_presets(segments, config, true)?;
    let mut groups: Vec<Vec<String>> = vec![Vec::new()];
    for segment in expanded {
        if segment.trim() == "-" {
            groups.push(Vec::new());
        } else {
            if let Some(last) = groups.last_mut() {
                last.push(segment);
            }
        }
    }
    if groups.len() > 1 && groups.iter().any(Vec::is_empty) {
        return Err(GatewayError::bad_request(
            "Chained pipeline separator '-' must separate non-empty option groups",
        ));
    }
    const HARD_MAX_CHAINED_PIPELINES: usize = 16;
    let chain_limit = if config.max_chained_pipelines > 0 {
        config.max_chained_pipelines.min(HARD_MAX_CHAINED_PIPELINES)
    } else {
        HARD_MAX_CHAINED_PIPELINES
    };
    if groups.len() > chain_limit {
        return Err(GatewayError::unprocessable(format!(
            "Too many chained pipelines: {} (max {})",
            groups.len(),
            chain_limit
        )));
    }
    let mut requests = Vec::with_capacity(groups.len());
    for group in groups {
        requests.push(parse_processing_segments(group, source.clone(), config)?);
    }
    let mut first = requests.remove(0);
    first.chained_pipelines = requests;
    Ok(first)
}

fn parse_processing_segments(
    segments: Vec<String>,
    source: SourceRef,
    config: &ImgproxyConfig,
) -> Result<ImgproxyRequest, GatewayError> {
    let mut transform = default_transform(config);
    let mut request = ImgproxyRequest {
        transform: transform.clone(),
        chained_pipelines: Vec::new(),
        extension: source.extension.clone(),
        source,
        info: false,
        info_options: InfoOptions::default(),
        best_format: false,
        expires: None,
        filename: None,
        return_attachment: config.return_attachment,
        raw: false,
        skip_processing: Vec::new(),
        hashsum: None,
        max_src_resolution: config.max_src_resolution,
        max_src_file_size: config.max_src_file_size,
        max_result_dimension: config.max_result_dimension,
        max_animation_frames: config.max_animation_frames,
        max_animation_frame_resolution: config.max_animation_frame_resolution,
        fallback_image_url: None,
        watermark_url: None,
        watermark_requested: false,
        cachebuster: None,
        video_thumbnail_second: None,
        video_thumbnail_keyframes: false,
        video_thumbnail_tile: None,
        video_thumbnail_animation: None,
        page: 0,
        pdf_dpi: 150,
        bypass_cache: false,
        cache_tags: Vec::new(),
        cache_key: None,
    };

    for segment in segments {
        let (name, args) = split_option(&segment, &config.args_separator);
        match name {
            "resize" | "rs" => {
                if let Some(rt) = arg_str(&args, 0).filter(|s| !s.is_empty()) {
                    transform.resize_type = Some(parse_resize_type(rt)?);
                }
                if let Some(w_str) = arg_str(&args, 1) {
                    let w = int_val(Some(w_str), 0);
                    transform.width = (w > 0).then_some(w as u32);
                }
                if let Some(h_str) = arg_str(&args, 2) {
                    let h = int_val(Some(h_str), 0);
                    transform.height = (h > 0).then_some(h as u32);
                }
                if let Some(el) = arg_str(&args, 3) {
                    transform.enlarge = Some(bool_val(Some(el), false));
                }
                if let Some(ex) = arg_str(&args, 4) {
                    transform.extend = bool_val(Some(ex), false);
                }
            }
            "size" | "s" => {
                if let Some(w_str) = arg_str(&args, 0) {
                    let w = int_val(Some(w_str), 0);
                    transform.width = (w > 0).then_some(w as u32);
                }
                if let Some(h_str) = arg_str(&args, 1) {
                    let h = int_val(Some(h_str), 0);
                    transform.height = (h > 0).then_some(h as u32);
                }
                if let Some(el) = arg_str(&args, 2) {
                    transform.enlarge = Some(bool_val(Some(el), false));
                }
                if let Some(ex) = arg_str(&args, 3) {
                    transform.extend = bool_val(Some(ex), false);
                }
            }
            "resizing_type" | "rt" => {
                transform.resize_type =
                    Some(parse_resize_type(arg_str(&args, 0).unwrap_or("fit"))?);
            }
            "resizing_algorithm" | "ra" => {
                let alg = arg_str(&args, 0).unwrap_or("lanczos3");
                transform.resize_filter = Some(match alg {
                    "nearest" => ResizeFilter::Nearest,
                    "linear" => ResizeFilter::Linear,
                    "cubic" => ResizeFilter::Cubic,
                    "lanczos2" => ResizeFilter::Lanczos2,
                    "lanczos3" => ResizeFilter::Lanczos3,
                    _ => {
                        return Err(GatewayError::bad_request(format!(
                            "Unknown resizing algorithm: {alg}"
                        )))
                    }
                });
            }
            "width" | "w" => {
                let w = int_val(arg_str(&args, 0), 0);
                transform.width = (w > 0).then_some(w as u32);
            }
            "height" | "h" => {
                let h = int_val(arg_str(&args, 0), 0);
                transform.height = (h > 0).then_some(h as u32);
            }
            "min-width" | "mw" => {
                let mw = int_val(arg_str(&args, 0), 0).max(0);
                transform.min_width = (mw > 0).then_some(mw as u32);
            }
            "min-height" | "mh" => {
                let mh = int_val(arg_str(&args, 0), 0).max(0);
                transform.min_height = (mh > 0).then_some(mh as u32);
            }
            "zoom" | "z" => {
                let zoom_x = float_val(arg_str(&args, 0), 1.0);
                let zoom_y = float_val(arg_str(&args, 1).or(arg_str(&args, 0)), zoom_x);
                if zoom_x <= 0.0 || zoom_y <= 0.0 {
                    return Err(GatewayError::bad_request("zoom must be greater than 0"));
                }
                transform.zoom = Some(zoom_x);
                transform.zoom_y = Some(zoom_y);
            }
            "dpr" => {
                let dpr = float_val(arg_str(&args, 0), 1.0);
                if dpr <= 0.0 {
                    return Err(GatewayError::bad_request("dpr must be greater than 0"));
                }
                transform.dpr = Some(dpr);
            }
            "enlarge" | "el" => {
                transform.enlarge = Some(bool_val(arg_str(&args, 0), false));
            }
            "extend" | "ex" => {
                transform.extend = bool_val(arg_str(&args, 0), false);
                let gravity = parse_gravity(&args, 1)?;
                if gravity.as_ref().is_some_and(|g| {
                    matches!(
                        g.kind,
                        GravityType::Sm | GravityType::Obj | GravityType::Objw
                    )
                }) {
                    return Err(GatewayError::bad_request(
                        "extend gravity does not support sm, obj, or objw",
                    ));
                }
                transform.extend_gravity = gravity;
            }
            "extend_aspect_ratio" | "extend_ar" | "exar" => {
                let flag = bool_val(arg_str(&args, 0), false);
                transform.extend = flag;
                transform.extend_aspect_ratio = flag;
                let gravity = parse_gravity(&args, 1)?;
                if gravity.as_ref().is_some_and(|g| {
                    matches!(
                        g.kind,
                        GravityType::Sm | GravityType::Obj | GravityType::Objw
                    )
                }) {
                    return Err(GatewayError::bad_request(
                        "extend gravity does not support sm, obj, or objw",
                    ));
                }
                transform.extend_gravity = gravity;
            }
            "gravity" | "g" => {
                let gravity = parse_gravity(&args, 0)?;
                validate_gravity(gravity.as_ref(), config)?;
                transform.gravity = gravity;
            }
            "objects_position" | "obj_pos" | "op" => {
                let gravity = parse_gravity(&args, 0)?;
                if gravity.as_ref().is_some_and(|g| {
                    matches!(
                        g.kind,
                        GravityType::Sm | GravityType::Obj | GravityType::Objw
                    )
                }) {
                    return Err(GatewayError::bad_request(
                        "objects_position does not support sm, obj, or objw",
                    ));
                }
                require_object_detection(config)?;
                transform.objects_position = gravity;
            }
            "crop" | "c" => {
                let gravity = parse_gravity(&args, 2)?;
                validate_gravity(gravity.as_ref(), config)?;
                transform.crop = Some(CropOptions {
                    width: float_val(arg_str(&args, 0), 0.0),
                    height: float_val(arg_str(&args, 1), 0.0),
                    gravity,
                });
            }
            "crop_aspect_ratio" | "crop_ar" | "car" => {
                transform.crop_aspect_ratio = Some(float_val(arg_str(&args, 0), 0.0));
                transform.crop_aspect_ratio_enlarge = bool_val(arg_str(&args, 1), false);
            }
            "trim" | "t" => {
                transform.trim = Some(TrimOptions {
                    threshold: float_val(arg_str(&args, 0), 10.0),
                    color: arg_str(&args, 1)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                    equal_horizontal: bool_val(arg_str(&args, 2), false),
                    equal_vertical: bool_val(arg_str(&args, 3), false),
                });
            }
            "padding" | "pd" => {
                transform.padding = Some(parse_padding(&args));
            }
            "auto_rotate" | "ar" => {
                transform.auto_rotate = Some(bool_val(arg_str(&args, 0), true));
            }
            "rotate" | "rot" => {
                transform.rotate_deg = Some(int_val(arg_str(&args, 0), 0) as i32);
            }
            "flip" | "fl" => {
                transform.flip_horizontal = bool_val(arg_str(&args, 0), false);
                transform.flip_vertical = bool_val(arg_str(&args, 1), false);
            }
            "background" | "bg" => {
                transform.background = parse_background(&args);
            }
            "background_alpha" | "bga" => {
                transform.background_alpha =
                    Some(float_val(arg_str(&args, 0), 1.0).clamp(0.0, 1.0));
            }
            "adjust" | "a" => {
                transform.brightness = Some(int_val(arg_str(&args, 0), 0) as i32);
                transform.contrast = Some(float_val(arg_str(&args, 1), 1.0));
                transform.saturation = Some(float_val(arg_str(&args, 2), 1.0));
            }
            "brightness" | "br" => {
                transform.brightness = Some(int_val(arg_str(&args, 0), 0).clamp(-255, 255) as i32);
            }
            "contrast" | "co" => {
                transform.contrast = Some(float_val(arg_str(&args, 0), 1.0));
            }
            "saturation" | "sa" => {
                transform.saturation = Some(float_val(arg_str(&args, 0), 1.0));
            }
            "hue" => {
                transform.hue_rotate_deg = Some(float_val(arg_str(&args, 0), 0.0));
            }
            "modulate" => {
                let brightness = float_val(arg_str(&args, 0), 1.0);
                let saturation = float_val(arg_str(&args, 1), 1.0);
                let hue = float_val(arg_str(&args, 2), 0.0);
                if brightness >= 0.0 {
                    if brightness == 0.0 {
                        transform.brightness = Some(-255);
                    } else if (brightness - 1.0).abs() > f64::EPSILON {
                        let scaled = ((brightness - 1.0) * 100.0).round() as i32;
                        transform.brightness = Some(scaled.clamp(-255, 255));
                    }
                }
                if saturation >= 0.0 {
                    transform.saturation = Some(saturation);
                }
                transform.hue_rotate_deg = Some(hue);
            }
            "bitdepth" | "bit_depth" => {
                let raw_depth = arg_str(&args, 0).unwrap_or("").trim();
                if !raw_depth.is_empty() {
                    let parsed = raw_depth
                        .parse::<u8>()
                        .ok()
                        .filter(|&d| (1..=8).contains(&d));
                    let Some(depth) = parsed else {
                        return Err(GatewayError::bad_request(
                            "bitdepth must be an integer between 1 and 8",
                        ));
                    };
                    transform.png_bit_depth = Some(depth);
                }
            }
            "monochrome" | "mc" => {
                transform.monochrome = Some(MonochromeOptions {
                    intensity: float_val(arg_str(&args, 0), 0.0).clamp(0.0, 1.0),
                    color: arg_str(&args, 1)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string),
                });
            }
            "duotone" | "dt" => {
                transform.duotone = Some(DuotoneOptions {
                    intensity: float_val(arg_str(&args, 0), 0.0).clamp(0.0, 1.0),
                    dark: arg_str(&args, 1).unwrap_or("#000000").to_string(),
                    light: arg_str(&args, 2).unwrap_or("#ffffff").to_string(),
                });
            }
            "blur" | "bl" => {
                let s = float_val(arg_str(&args, 0), 0.0).max(0.0);
                transform.blur_sigma = (s > 0.0).then_some(s);
            }
            "sharpen" | "sh" => {
                let s = float_val(arg_str(&args, 0), 0.0).max(0.0);
                transform.sharpen_sigma = (s > 0.0).then_some(s);
            }
            "pixelate" | "pix" => {
                let p = float_val(arg_str(&args, 0), 0.0).max(0.0);
                transform.pixelate_size = (p > 0.0).then_some(p);
            }
            "unsharp_masking" | "ush" => {
                transform.unsharp_masking = Some(UnsharpMaskingOptions {
                    mode: arg_str(&args, 0)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .or_else(|| Some(config.unsharp_masking_mode.clone())),
                    weight: float_val(arg_str(&args, 1), config.unsharp_masking_weight),
                    divider: float_val(arg_str(&args, 2), config.unsharp_masking_divider),
                });
            }
            "blur_areas" | "ba" => {
                let sigma = float_val(arg_str(&args, 0), 2.0);
                let mut areas = Vec::new();
                let mut idx = 1usize;
                while idx + 3 < args.len() {
                    areas.push(BlurArea {
                        left: float_val(Some(args[idx]), 0.0),
                        top: float_val(Some(args[idx + 1]), 0.0),
                        width: float_val(Some(args[idx + 2]), 0.0),
                        height: float_val(Some(args[idx + 3]), 0.0),
                    });
                    idx += 4;
                }
                if !areas.is_empty() {
                    transform.blur_areas = areas;
                    if transform.blur_sigma.is_none() {
                        transform.blur_sigma = Some(sigma);
                    }
                }
            }
            "progressive_blur" | "pbl" => {
                transform.progressive_blur = Some(ProgressiveBlurOptions {
                    sigma: float_val(arg_str(&args, 0), 0.0),
                    direction: float_val(arg_str(&args, 1), 0.0),
                    start: float_val(arg_str(&args, 2), 0.0),
                    stop: float_val(arg_str(&args, 3), 1.0),
                });
            }
            "blur_detections" | "bd" => {
                let sigma = float_val(arg_str(&args, 0), 2.0).max(0.0);
                let classes: Vec<String> = args
                    .iter()
                    .skip(1)
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect();
                if sigma > 0.0 {
                    require_object_detection(config)?;
                }
                transform.blur_detections =
                    (sigma > 0.0).then_some(BlurDetectionsOptions { sigma, classes });
            }
            "draw_detections" | "dd" => {
                let enabled = bool_val(arg_str(&args, 0), true);
                let classes: Vec<String> = args
                    .iter()
                    .skip(1)
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect();
                if enabled {
                    require_object_detection(config)?;
                    transform.draw_detections = Some(DrawDetectionsOptions {
                        enabled: true,
                        classes,
                    });
                } else {
                    transform.draw_detections = None;
                }
            }
            "crop_objects" | "c_obj" => {
                require_object_detection(config)?;
                let scale_factor = if args.is_empty() {
                    1.0
                } else {
                    float_val(arg_str(&args, 0), 1.0)
                };
                if !scale_factor.is_finite() || scale_factor <= 0.0 {
                    return Err(GatewayError::bad_request(
                        "crop_objects scale_factor must be greater than 0",
                    ));
                }
                let classes: Vec<String> = args
                    .iter()
                    .skip(1)
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect();
                transform.crop_objects = Some(CropObjectsOptions {
                    scale_factor,
                    classes,
                });
            }
            "colorize" | "col" => {
                transform.colorize = Some(ColorizeOptions {
                    opacity: float_val(arg_str(&args, 0), 0.0).clamp(0.0, 1.0),
                    color: arg_str(&args, 1).unwrap_or("#000000").to_string(),
                    keep_alpha: bool_val(arg_str(&args, 2), false),
                });
            }
            "gradient" | "gr" => {
                transform.gradient = Some(crate::types::GradientOptions {
                    opacity: float_val(arg_str(&args, 0), 0.0).clamp(0.0, 1.0),
                    color: arg_str(&args, 1).unwrap_or("#000000").to_string(),
                    direction: float_val(arg_str(&args, 2), 0.0),
                    start: float_val(arg_str(&args, 3), 0.0),
                    stop: float_val(arg_str(&args, 4), 1.0),
                });
            }
            "watermark" | "wm" => {
                request.watermark_requested = true;
                let opacity = float_val(arg_str(&args, 0), 1.0);
                let pos_str = arg_str(&args, 1).unwrap_or("ce");
                transform.watermark_position =
                    Some(GravityType::from_str_code(pos_str).unwrap_or(GravityType::Ce));
                transform.watermark_offset_x = Some(float_val(arg_str(&args, 2), 0.0));
                transform.watermark_offset_y = Some(float_val(arg_str(&args, 3), 0.0));
                let scale = float_val(arg_str(&args, 4), 0.0);
                transform.watermark_scale = (scale != 0.0).then_some(scale);
                transform.watermark_opacity = (config.watermark_opacity * opacity).clamp(0.0, 1.0);
            }
            "watermark_url" | "wmu" => {
                request.watermark_requested = true;
                request.watermark_url = Some(decode_base64_url(arg_str(&args, 0).unwrap_or(""))?);
                if transform.watermark_position.is_none() {
                    transform.watermark_position = Some(GravityType::Ce);
                }
            }
            "watermark_text" | "wmt" => {
                request.watermark_requested = true;
                transform.watermark_text =
                    Some(decode_base64_url(arg_str(&args, 0).unwrap_or(""))?);
                transform.watermark_is_markup = true;
                if transform.watermark_position.is_none() {
                    transform.watermark_position = Some(GravityType::Ce);
                }
                let size =
                    int_val(arg_str(&args, 2), transform.watermark_font_size as i64).max(1) as u32;
                transform.watermark_font_size = size;
                if let Some(color) = arg_str(&args, 3).filter(|s| !s.is_empty()) {
                    transform.watermark_color = color.to_string();
                }
            }
            "watermark_size" | "wms" => {
                let w = int_val(arg_str(&args, 0), 0);
                let h = int_val(arg_str(&args, 1), 0);
                transform.watermark_width = (w > 0).then_some(w as u32);
                transform.watermark_height = (h > 0).then_some(h as u32);
            }
            "watermark_rotate" | "wm_rot" | "wmr" => {
                let r = float_val(arg_str(&args, 0), 0.0);
                transform.watermark_rotate = (r != 0.0).then_some(r);
            }
            "watermark_shadow" | "wmsh" => {
                let s = float_val(arg_str(&args, 0), 0.0);
                transform.watermark_shadow = (s != 0.0).then_some(s);
            }
            "style" | "st" => {
                transform.svg_style = Some(decode_base64_url(arg_str(&args, 0).unwrap_or(""))?);
            }
            "dpi" => {
                let dpi = int_val(arg_str(&args, 0), 0).clamp(0, 1200);
                if dpi > 0 {
                    request.pdf_dpi = dpi.clamp(36, 600) as u32;
                    transform.dpi = Some(dpi as u32);
                } else {
                    transform.dpi = None;
                    request.pdf_dpi = 150;
                }
            }
            "strip_metadata" | "sm" => {
                transform.strip_metadata = Some(bool_val(arg_str(&args, 0), true));
            }
            "keep_copyright" | "kcr" => {
                transform.keep_copyright = bool_val(arg_str(&args, 0), true);
            }
            "preserve_hdr" | "ph" => {
                if bool_val(arg_str(&args, 0), false) {
                    return Err(GatewayError::unprocessable(
                        "preserve_hdr is not supported: HDR 10-bit preservation is unavailable",
                    ));
                }
            }
            "enforce_thumbnail" | "eth" => {
                transform.enforce_thumbnail = bool_val(arg_str(&args, 0), false);
            }
            "strip_color_profile" | "scp" => {
                transform.strip_color_profile = Some(bool_val(arg_str(&args, 0), true));
            }
            "color_profile" | "cp" | "icc" => {
                let profile = arg_str(&args, 0)
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty());
                if let Some(ref name) = profile {
                    let supported = matches!(
                        name.as_str(),
                        "srgb"
                            | "p3"
                            | "display-p3"
                            | "display_p3"
                            | "adobe-rgb"
                            | "adobe_rgb"
                            | "adobergb"
                            | "bt2020"
                            | "bt.2020"
                            | "rec2020"
                    );
                    if !supported {
                        return Err(GatewayError::unprocessable(format!(
                            "Unsupported color profile: {name}"
                        )));
                    }
                }
                transform.color_profile = profile;
            }
            "quality" | "q" => {
                let quality = int_val(arg_str(&args, 0), config.quality as i64);
                transform.quality = if quality <= 0 {
                    transform.quality_explicit = None;
                    config.quality
                } else {
                    let resolved = quality.clamp(1, 100) as u8;
                    transform.quality_explicit = Some(resolved);
                    resolved
                };
            }
            "format_quality" | "fq" => {
                let mut idx = 0usize;
                while idx < args.len() {
                    if let Some((fmt_s, qual_s)) = args[idx].split_once('=') {
                        if let Some(fmt) = TargetFormat::from_str_normalized(fmt_s) {
                            let q =
                                int_val(Some(qual_s), config.quality as i64).clamp(1, 100) as u8;
                            transform.format_quality.insert(fmt, q);
                        }
                        idx += 1;
                    } else {
                        if let Some(fmt) = TargetFormat::from_str_normalized(args[idx]) {
                            let q = int_val(arg_str(&args, idx + 1), config.quality as i64)
                                .clamp(1, 100) as u8;
                            transform.format_quality.insert(fmt, q);
                        }
                        idx += 2;
                    }
                }
            }
            "autoquality" | "aq" => {
                let method = arg_str(&args, 0)
                    .map(str::to_string)
                    .unwrap_or_else(|| config.autoquality_method.clone())
                    .to_ascii_lowercase();
                if !matches!(method.as_str(), "none" | "size" | "dssim" | "ml") {
                    return Err(GatewayError::bad_request(format!(
                        "Unknown autoquality method: {method}"
                    )));
                }
                if method == "ml" && !config.autoquality_ml_fallback {
                    return Err(GatewayError::unprocessable(
                        "autoquality method 'ml' requires a configured ML model; set IMGPROXY_AUTOQUALITY_ML_FALLBACK=true to opt into the DSSIM fallback",
                    ));
                }
                transform.auto_quality = Some(AutoQualityOptions {
                    method,
                    target: float_val(arg_str(&args, 1), config.autoquality_target),
                    min: float_val(arg_str(&args, 2), config.autoquality_min),
                    max: float_val(arg_str(&args, 3), config.autoquality_max),
                    allowed_error: float_val(arg_str(&args, 4), config.autoquality_allowed_error),
                });
            }
            "max_bytes" | "mb" => {
                let mb = int_val(arg_str(&args, 0), 0).max(0) as usize;
                transform.max_bytes = (mb > 0).then_some(mb);
            }
            "jpeg_options" | "jpgo" => {
                transform.jpeg_options = Some(JpegOptions {
                    progressive: bool_val(arg_str(&args, 0), false),
                    no_subsample: bool_val(arg_str(&args, 1), false),
                    trellis_quant: bool_val(arg_str(&args, 2), false),
                    overshoot_deringing: bool_val(arg_str(&args, 3), false),
                    optimize_scans: bool_val(arg_str(&args, 4), false),
                    quant_table: int_val(arg_str(&args, 5), 0) as i32,
                });
            }
            "png_options" | "pngo" => {
                let qc = int_val(arg_str(&args, 2), 0);
                transform.png_options = Some(PngOptions {
                    interlaced: bool_val(arg_str(&args, 0), false),
                    quantize: bool_val(arg_str(&args, 1), true),
                    quantization_colors: (qc > 0).then_some(qc as u32),
                });
            }
            "webp_options" | "webpo" => {
                let first = arg_str(&args, 0)
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty());
                let (mode, compression) = match first.as_deref() {
                    Some("lossy" | "near_lossless" | "lossless") => (first, None),
                    Some(raw) => (None, raw.parse::<i64>().ok().map(|v| v.clamp(0, 6) as i32)),
                    None => (None, None),
                };
                transform.webp_options = Some(WebpOptions {
                    mode,
                    compression,
                    smart_subsample: bool_val(arg_str(&args, 1), false),
                    preset: arg_str(&args, 2)
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| !s.is_empty()),
                });
            }
            "avif_options" | "avifo" => {
                transform.avif_options = Some(AvifOptions {
                    subsample: arg_str(&args, 0).map(str::to_string),
                });
            }
            "format" | "f" | "ext" => {
                let format = arg_str(&args, 0).unwrap_or("");
                if format == "best" {
                    request.best_format = true;
                    transform.best_format = true;
                } else {
                    let Some(norm) = TargetFormat::from_str_normalized(format) else {
                        return Err(GatewayError::unprocessable(format!(
                            "Unsupported image format: {format}"
                        )));
                    };
                    transform.format = Some(norm);
                }
            }
            "page" | "pg" => {
                request.page = int_val(arg_str(&args, 0), 0).max(0) as u32;
            }
            "pages" | "pgs" => {
                let n = int_val(arg_str(&args, 0), 1);
                if n <= 0 {
                    return Err(GatewayError::bad_request(
                        "pages must be a positive integer",
                    ));
                }
                transform.pages = Some(n as u32);
            }
            "disable_animation" | "da" => {
                transform.disable_animation = bool_val(arg_str(&args, 0), true);
            }
            "fallback_image_url" | "fiu" => {
                request.fallback_image_url =
                    Some(decode_base64_url(arg_str(&args, 0).unwrap_or(""))?);
            }
            "skip_processing" | "skp" => {
                request.skip_processing = args
                    .iter()
                    .filter_map(|v| TargetFormat::from_str_normalized(v))
                    .collect();
            }
            "raw" => {
                request.raw = bool_val(arg_str(&args, 0), true);
            }
            "cachebuster" | "cb" => {
                request.cachebuster = arg_str(&args, 0).map(str::to_string);
            }
            "bypass_cache" | "bc" => {
                let bypass = bool_val(arg_str(&args, 0), false);
                if bypass && !config.allow_bypass_cache {
                    return Err(GatewayError::unprocessable(
                        "bypass_cache requires IMGPROXY_ALLOW_BYPASS_CACHE=true",
                    ));
                }
                request.bypass_cache = bypass;
            }
            "cache_tags" | "ct" => {
                request.cache_tags = args
                    .iter()
                    .filter(|tag| !tag.is_empty())
                    .map(|tag| (*tag).to_string())
                    .collect();
            }
            "c2pa" => {
                transform.keep_c2pa = bool_val(arg_str(&args, 0), true);
            }
            "expires" | "exp" => {
                request.expires = Some(int_val(arg_str(&args, 0), 0));
            }
            "filename" | "fn" => {
                let filename = arg_str(&args, 0).unwrap_or("");
                let is_b64 = bool_val(arg_str(&args, 1), false);
                request.filename = Some(if is_b64 {
                    decode_base64_url(filename)?
                } else {
                    filename.to_string()
                });
            }
            "return_attachment" | "att" => {
                request.return_attachment = bool_val(arg_str(&args, 0), false);
            }
            "hashsum" | "hs" => {
                request.hashsum = Some(Hashsum {
                    kind: arg_str(&args, 0).unwrap_or("none").to_ascii_lowercase(),
                    hash: arg_str(&args, 1).unwrap_or("").to_string(),
                });
            }
            "max_src_resolution" | "msr" => {
                if !config.allow_security_options {
                    return Err(GatewayError::unprocessable(
                        "Security options are disabled; set IMGPROXY_ALLOW_SECURITY_OPTIONS=true to allow them",
                    ));
                }
                request.max_src_resolution = float_val(arg_str(&args, 0), 0.0).max(0.0);
            }
            "max_src_file_size" | "msfs" => {
                if !config.allow_security_options {
                    return Err(GatewayError::unprocessable(
                        "Security options are disabled; set IMGPROXY_ALLOW_SECURITY_OPTIONS=true to allow them",
                    ));
                }
                request.max_src_file_size = int_val(arg_str(&args, 0), 0).max(0) as usize;
            }
            "max_animation_frames" | "maf" => {
                if !config.allow_security_options {
                    return Err(GatewayError::unprocessable(
                        "Security options are disabled; set IMGPROXY_ALLOW_SECURITY_OPTIONS=true to allow them",
                    ));
                }
                request.max_animation_frames = int_val(arg_str(&args, 0), 0).max(0) as u32;
            }
            "max_animation_frame_resolution" | "mafr" => {
                if !config.allow_security_options {
                    return Err(GatewayError::unprocessable(
                        "Security options are disabled; set IMGPROXY_ALLOW_SECURITY_OPTIONS=true to allow them",
                    ));
                }
                request.max_animation_frame_resolution = float_val(arg_str(&args, 0), 0.0).max(0.0);
            }
            "max_result_dimension" | "mrd" => {
                if !config.allow_security_options {
                    return Err(GatewayError::unprocessable(
                        "Security options are disabled; set IMGPROXY_ALLOW_SECURITY_OPTIONS=true to allow them",
                    ));
                }
                request.max_result_dimension = int_val(arg_str(&args, 0), 0).max(0) as u32;
            }
            "video_thumbnail_second" | "vts" => {
                let sec = float_val(arg_str(&args, 0), 0.0);
                if sec < 0.0 {
                    return Err(GatewayError::bad_request(
                        "video_thumbnail_second must be non-negative",
                    ));
                }
                request.video_thumbnail_second = Some(sec);
            }
            "video_thumbnail_keyframes" | "vtk" => {
                request.video_thumbnail_keyframes = bool_val(arg_str(&args, 0), true);
            }
            "video_thumbnail_tile" | "vtt" => {
                let step = float_val(arg_str(&args, 0), 1.0);
                if step < 0.0 {
                    return Err(GatewayError::bad_request(
                        "video_thumbnail_tile step must be non-negative",
                    ));
                }
                let columns = int_val(arg_str(&args, 1), 2);
                let rows = int_val(arg_str(&args, 2), 2);
                if columns <= 0 || rows <= 0 || columns * rows > 100 {
                    return Err(GatewayError::bad_request(
                        "video_thumbnail_tile columns and rows must be positive and total <= 100",
                    ));
                }
                request.video_thumbnail_tile = Some(VideoThumbnailTileOptions {
                    step,
                    columns: columns as u32,
                    rows: rows as u32,
                    tile_width: int_val(arg_str(&args, 3), 0).max(0) as u32,
                    tile_height: int_val(arg_str(&args, 4), 0).max(0) as u32,
                    extend_tile: bool_val(arg_str(&args, 5), false),
                    trim: bool_val(arg_str(&args, 6), false),
                });
            }
            "video_thumbnail_animation" | "vta" => {
                let step = float_val(arg_str(&args, 0), 1.0);
                if step < 0.0 {
                    return Err(GatewayError::bad_request(
                        "video_thumbnail_animation step must be non-negative",
                    ));
                }
                let delay_ms = int_val(arg_str(&args, 1), 100).clamp(10, 10_000) as u32;
                let frames = int_val(arg_str(&args, 2), 5);
                if frames <= 0 {
                    return Err(GatewayError::bad_request(
                        "video_thumbnail_animation frames must be positive",
                    ));
                }
                request.video_thumbnail_animation = Some(VideoThumbnailAnimationOptions {
                    step,
                    delay_ms,
                    frames: frames.min(128) as u32,
                    frame_width: int_val(arg_str(&args, 3), 0).max(0) as u32,
                    frame_height: int_val(arg_str(&args, 4), 0).max(0) as u32,
                    extend_frame: bool_val(arg_str(&args, 5), false),
                    trim: bool_val(arg_str(&args, 6), false),
                    fill: bool_val(arg_str(&args, 7), false),
                    focus_x: float_val(arg_str(&args, 8), 0.5).clamp(0.0, 1.0),
                    focus_y: float_val(arg_str(&args, 9), 0.5).clamp(0.0, 1.0),
                });
            }
            _ => {
                return Err(GatewayError::bad_request(format!(
                    "Unknown processing option: {name}"
                )));
            }
        }
    }

    if transform.format.is_none() {
        if let Some(ref ext) = request.extension {
            if let Some(norm) = TargetFormat::from_str_normalized(ext) {
                transform.format = Some(norm);
            }
        }
    }

    if (transform.watermark_text.is_some()
        || request.watermark_url.is_some()
        || transform.watermark_image.is_some())
        && transform.watermark_position.is_none()
    {
        transform.watermark_position = Some(GravityType::Ce);
    }

    if request.max_src_resolution > 0.0 {
        transform.max_source_pixels =
            Some((request.max_src_resolution * 1_000_000.0).round() as u64);
    }
    transform.max_result_dimension =
        (request.max_result_dimension > 0).then_some(request.max_result_dimension);
    transform.page = request.page;
    transform.max_animation_frames = request.max_animation_frames;
    transform.max_animation_frame_resolution = request.max_animation_frame_resolution;
    request.transform = transform;
    Ok(request)
}

pub fn create_info_request(source: SourceRef, config: &ImgproxyConfig) -> ImgproxyRequest {
    let mut transform = default_transform(config);
    if config.max_src_resolution > 0.0 {
        transform.max_source_pixels =
            Some((config.max_src_resolution * 1_000_000.0).round() as u64);
    }
    ImgproxyRequest {
        transform,
        chained_pipelines: Vec::new(),
        extension: source.extension.clone(),
        source,
        info: true,
        info_options: InfoOptions::default(),
        best_format: false,
        expires: None,
        filename: None,
        return_attachment: config.return_attachment,
        raw: false,
        skip_processing: Vec::new(),
        hashsum: None,
        max_src_resolution: config.max_src_resolution,
        max_src_file_size: config.max_src_file_size,
        max_result_dimension: config.max_result_dimension,
        max_animation_frames: config.max_animation_frames,
        max_animation_frame_resolution: config.max_animation_frame_resolution,
        fallback_image_url: None,
        watermark_url: None,
        watermark_requested: false,
        cachebuster: None,
        video_thumbnail_second: None,
        video_thumbnail_keyframes: false,
        video_thumbnail_tile: None,
        video_thumbnail_animation: None,
        page: 0,
        pdf_dpi: 150,
        bypass_cache: false,
        cache_tags: Vec::new(),
        cache_key: None,
    }
}

pub fn parse_info_options(
    segments: &[String],
    config: &ImgproxyConfig,
) -> Result<InfoOptions, GatewayError> {
    check_allowed_options(segments, config, true)?;
    let mut options = InfoOptions::default();
    for segment in apply_presets(segments, config, false)? {
        let (name, args) = split_option(&segment, &config.args_separator);
        let enabled = bool_val(arg_str(&args, 0), true);
        match name {
            "size" | "s" => options.size = enabled,
            "format" | "f" => options.format = enabled,
            "dimensions" | "d" => options.dimensions = enabled,
            "exif" => {
                options.exif = enabled;
                options.exif_canonical_names = bool_val(arg_str(&args, 1), false);
            }
            "iptc" => options.iptc = enabled,
            "xmp" => options.xmp = enabled,
            "video_meta" | "vm" => options.video_meta = enabled,
            "detect_objects" | "do" => {
                if enabled {
                    require_object_detection(config)?;
                    options.detect_objects = true;
                } else {
                    options.detect_objects = false;
                }
            }
            "classify" | "cl" => {
                let raw = arg_str(&args, 0).unwrap_or("").trim();
                let top_k = if raw.is_empty() {
                    1
                } else if let Ok(n) = raw.parse::<i64>() {
                    if n < 0 {
                        return Err(GatewayError::bad_request(
                            "classify top_k must be a non-negative integer",
                        ));
                    }
                    n as u32
                } else if matches!(raw.to_ascii_lowercase().as_str(), "t" | "true") {
                    1
                } else if matches!(raw.to_ascii_lowercase().as_str(), "f" | "false") {
                    0
                } else {
                    return Err(GatewayError::bad_request(
                        "classify top_k must be a non-negative integer",
                    ));
                };
                if top_k > 0 {
                    if !config.classification_ready() {
                        return Err(GatewayError::unprocessable(
                            "classify requires ONNX build (supacloud-image-onnx), IMGPROXY_ENABLE_ONNX=1, and IMGPROXY_CLASSIFICATION_NET",
                        ));
                    }
                    options.classify = true;
                    options.classify_top_k = top_k;
                    options.classify_classes = args
                        .iter()
                        .skip(1)
                        .map(|s| s.trim())
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect();
                } else {
                    options.classify = false;
                    options.classify_top_k = 0;
                    options.classify_classes.clear();
                }
            }
            "colorspace" | "cs" => options.colorspace = enabled,
            "bands" | "b" => options.bands = enabled,
            "sample_format" | "sf" => options.sample_format = enabled,
            "pages_number" | "pn" => options.pages_number = enabled,
            "alpha" | "a" => {
                options.alpha = enabled;
                options.alpha_check_transparency = bool_val(arg_str(&args, 1), false);
            }
            "crop" | "c" => {
                let gravity = parse_gravity(&args, 2)?;
                validate_gravity(gravity.as_ref(), config)?;
                options.crop = Some(CropOptions {
                    width: float_val(arg_str(&args, 0), 0.0),
                    height: float_val(arg_str(&args, 1), 0.0),
                    gravity,
                });
            }
            "objects_position" | "obj_pos" | "op" => {
                let gravity = parse_gravity(&args, 0)?;
                if gravity.as_ref().is_some_and(|g| {
                    matches!(
                        g.kind,
                        GravityType::Sm | GravityType::Obj | GravityType::Objw
                    )
                }) {
                    return Err(GatewayError::bad_request(
                        "objects_position does not support sm, obj, or objw",
                    ));
                }
                require_object_detection(config)?;
                options.objects_position = gravity;
            }
            "palette" | "p" => {
                let colors = int_val(arg_str(&args, 0), 0);
                if colors > 0 {
                    if !(2..=256).contains(&colors) {
                        return Err(GatewayError::bad_request(
                            "palette colors must be between 2 and 256",
                        ));
                    }
                    options.palette = Some(colors as u32);
                } else {
                    options.palette = None;
                }
            }
            "average" | "avg" => {
                options.average = bool_val(arg_str(&args, 0), true);
                options.average_ignore_transparent = bool_val(arg_str(&args, 1), true);
            }
            "dominant_colors" | "dc" => {
                options.dominant_colors = bool_val(arg_str(&args, 0), true);
                options.dominant_build_missed = bool_val(arg_str(&args, 1), false);
            }
            "blurhash" | "bh" => {
                if args.is_empty() {
                    options.blurhash = Some((4, 3));
                } else if args.len() >= 2 {
                    let cx = int_val(Some(args[0]), 0);
                    let cy = int_val(Some(args[1]), 0);
                    if !(1..=9).contains(&cx) || !(1..=9).contains(&cy) {
                        return Err(GatewayError::bad_request(
                            "blurhash components must be between 1 and 9",
                        ));
                    }
                    options.blurhash = Some((cx as u32, cy as u32));
                } else {
                    let arg = args[0].trim().to_ascii_lowercase();
                    match arg.as_str() {
                        "0" | "f" | "false" => options.blurhash = None,
                        "1" | "t" | "true" | "" => options.blurhash = Some((4, 3)),
                        _ => {
                            let n = arg.parse::<i64>().unwrap_or(0);
                            if !(2..=9).contains(&n) {
                                return Err(GatewayError::bad_request(
                                    "blurhash components must be between 1 and 9",
                                ));
                            }
                            options.blurhash = Some((n as u32, 3));
                        }
                    }
                }
            }
            "thumb_hash" | "th" => options.thumb_hash = enabled,
            "perceptual_hash" | "phash" | "ph" => options.perceptual_hash = enabled,
            "calc_hashsums" | "chs" => {
                let mut kinds = Vec::new();
                for kind in args.iter().map(|s| s.trim().to_ascii_lowercase()) {
                    if kind.is_empty() {
                        continue;
                    }
                    if !matches!(kind.as_str(), "md5" | "sha1" | "sha256" | "sha512") {
                        return Err(GatewayError::bad_request(format!(
                            "Unsupported hashsum type: {kind}"
                        )));
                    }
                    kinds.push(kind);
                }
                options.calc_hashsums = kinds;
            }
            "page" | "pg" => {
                let page = int_val(arg_str(&args, 0), 0);
                if page < 0 {
                    return Err(GatewayError::bad_request(
                        "page must be a non-negative integer",
                    ));
                }
                options.page = page as u32;
            }
            "video_thumbnail_second" | "vts" => {
                let sec = float_val(arg_str(&args, 0), 0.0);
                if sec < 0.0 {
                    return Err(GatewayError::bad_request(
                        "video_thumbnail_second must be non-negative",
                    ));
                }
                options.video_thumbnail_second = Some(sec);
            }
            "video_thumbnail_keyframes" | "vtk" => {
                options.video_thumbnail_keyframes = Some(bool_val(arg_str(&args, 0), true));
            }
            "cachebuster" | "cb" => {
                options.cachebuster = arg_str(&args, 0).map(str::to_string);
            }
            "expires" | "exp" => {
                options.expires = Some(int_val(arg_str(&args, 0), 0));
            }
            "hashsum" | "hs" => {
                options.hashsum = Some(Hashsum {
                    kind: arg_str(&args, 0).unwrap_or("none").to_ascii_lowercase(),
                    hash: arg_str(&args, 1).unwrap_or("").to_string(),
                });
            }
            "max_src_resolution" | "msr" => {
                if !config.allow_security_options {
                    return Err(GatewayError::unprocessable(
                        "Security options are disabled; set IMGPROXY_ALLOW_SECURITY_OPTIONS=true to allow them",
                    ));
                }
                options.max_src_resolution = Some(float_val(arg_str(&args, 0), 0.0).max(0.0));
            }
            "max_src_file_size" | "msfs" => {
                if !config.allow_security_options {
                    return Err(GatewayError::unprocessable(
                        "Security options are disabled; set IMGPROXY_ALLOW_SECURITY_OPTIONS=true to allow them",
                    ));
                }
                options.max_src_file_size = Some(int_val(arg_str(&args, 0), 0).max(0) as usize);
            }
            "preset" | "pr" => {}
            _ => {
                return Err(GatewayError::bad_request(format!(
                    "Unknown info option: {name}"
                )));
            }
        }
    }
    Ok(options)
}
