use md5::Digest;
use md5::Md5;
use sha1::Sha1;
use sha2::{Sha256, Sha512};
use supacloud_image_core::c2pa::inspect_c2pa;
use supacloud_image_core::icc::inspect_icc_profile;
use supacloud_image_core::pixels::dominant_colors_rgba;

use crate::config::ImgproxyConfig;
use crate::engine::decode_image;
use crate::error::GatewayError;
use crate::types::{GravityType, InfoOptions};
use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder};

fn mime_type_for(format: &str) -> String {
    match format {
        "jpeg" | "jpg" => "image/jpeg".to_string(),
        "png" => "image/png".to_string(),
        "webp" => "image/webp".to_string(),
        "avif" => "image/avif".to_string(),
        "gif" => "image/gif".to_string(),
        "bmp" => "image/bmp".to_string(),
        "tiff" => "image/tiff".to_string(),
        "ico" => "image/x-icon".to_string(),
        "svg" => "image/svg+xml".to_string(),
        "jxl" => "image/jxl".to_string(),
        "heic" => "image/heic".to_string(),
        "pdf" => "application/pdf".to_string(),
        other => format!("image/{other}"),
    }
}

fn decode_tiff_page_info(
    bytes: &[u8],
    page: u32,
    max_source_pixels: u64,
) -> Result<crate::engine::DecodedImage, GatewayError> {
    if page == 0 {
        return decode_image(bytes, None, max_source_pixels);
    }
    crate::animation::decode_tiff_page(bytes, page, max_source_pixels)
}

fn decode_animation_page_info(
    bytes: &[u8],
    page: u32,
    format: &str,
    max_source_pixels: u64,
    config: &ImgproxyConfig,
) -> Result<crate::engine::DecodedImage, GatewayError> {
    let mut anim = crate::animation::try_decode_animation(
        bytes,
        config.max_animation_frames,
        config.max_animation_frame_resolution,
        max_source_pixels,
        true,
    )?
    .ok_or_else(|| GatewayError::unsupported_media_type("Failed to decode animation"))?;
    let len = anim.frames.len() as u32;
    if page >= len {
        return Err(GatewayError::unprocessable(format!(
            "Requested page {page} is out of range"
        )));
    }
    let frame = anim.frames.swap_remove(page as usize);
    let has_alpha = frame.rgba.data.chunks_exact(4).any(|px| px[3] < 255);
    Ok(crate::engine::DecodedImage {
        rgba: frame.rgba.data,
        width: frame.rgba.width,
        height: frame.rgba.height,
        format: format.to_string(),
        has_alpha,
        orientation: 1,
        exif: None,
        input: bytes.to_vec(),
        bands: if has_alpha { 4 } else { 3 },
        sample_format: "uchar".to_string(),
    })
}

fn page_count_for(bytes: &[u8], format: &str) -> u32 {
    match format {
        "tiff" => crate::animation::count_tiff_pages(bytes).unwrap_or(1),
        "gif" | "webp" => crate::animation::count_animation_frames(bytes).unwrap_or(1),
        _ => 1,
    }
}

fn average_color(rgba: &[u8], ignore_transparent: bool) -> (u8, u8, u8, u8) {
    let mut sums = [0u64; 4];
    let mut count = 0u64;
    for px in rgba.chunks_exact(4) {
        if ignore_transparent && px[3] == 0 {
            continue;
        }
        sums[0] += px[0] as u64;
        sums[1] += px[1] as u64;
        sums[2] += px[2] as u64;
        sums[3] += px[3] as u64;
        count += 1;
    }
    if count == 0 {
        return (0, 0, 0, 0);
    }
    (
        (sums[0] / count).min(255) as u8,
        (sums[1] / count).min(255) as u8,
        (sums[2] / count).min(255) as u8,
        (sums[3] / count).min(255) as u8,
    )
}

fn palette_json(rgba: &[u8], width: u32, height: u32, colors: u32) -> serde_json::Value {
    let pixels: Vec<exoquant::Color> = rgba
        .chunks_exact(4)
        .map(|px| exoquant::Color::new(px[0], px[1], px[2], px[3]))
        .collect();
    let (palette, _) = exoquant::convert_to_indexed(
        &pixels,
        width as usize,
        colors.clamp(2, 256) as usize,
        &exoquant::optimizer::KMeans,
        &exoquant::ditherer::FloydSteinberg::new(),
    );
    let _ = height;
    serde_json::Value::Array(
        palette
            .into_iter()
            .map(|c| {
                serde_json::json!({
                    "R": c.r,
                    "G": c.g,
                    "B": c.b,
                    "A": c.a,
                })
            })
            .collect(),
    )
}

fn encode_perceptual_hash(rgba: &[u8], width: u32, height: u32) -> String {
    if width == 0 || height == 0 {
        return "0000000000000000".to_string();
    }
    // dHash: grayscale 9x8, compare adjacent horizontal pixels.
    let mut gray = [[0f64; 9]; 8];
    for (row, gray_row) in gray.iter_mut().enumerate() {
        for (col, slot) in gray_row.iter_mut().enumerate() {
            let sx = ((col as f64 + 0.5) * width as f64 / 9.0)
                .floor()
                .clamp(0.0, (width - 1) as f64) as usize;
            let sy = ((row as f64 + 0.5) * height as f64 / 8.0)
                .floor()
                .clamp(0.0, (height - 1) as f64) as usize;
            let idx = (sy * width as usize + sx) * 4;
            *slot = 0.299 * rgba[idx] as f64
                + 0.587 * rgba[idx + 1] as f64
                + 0.114 * rgba[idx + 2] as f64;
        }
    }
    let mut bits = 0u64;
    for row in &gray {
        for col in 0..8 {
            bits = (bits << 1) | u64::from(row[col] > row[col + 1]);
        }
    }
    format!("{bits:016x}")
}

fn encode_thumb_hash(rgba: &[u8], width: u32, height: u32) -> String {
    if width == 0 || height == 0 {
        return "0".repeat(50);
    }
    // Compact deterministic 25-byte representation: average RGBA + 7x7
    // perceptual/perceptual-chroma grid, hex-encoded like imgproxy.
    let (r, g, b, a) = average_color(rgba, false);
    let mut bytes = Vec::with_capacity(25);
    bytes.extend_from_slice(&[r, g, b, a]);
    let mut luma = [[0f64; 7]; 7];
    let mut c1 = [[0f64; 7]; 7];
    let mut c2 = [[0f64; 7]; 7];
    for (y, row) in luma.iter_mut().enumerate() {
        for (x, slot) in row.iter_mut().enumerate() {
            let sx = ((x as f64 + 0.5) * width as f64 / 7.0)
                .floor()
                .clamp(0.0, (width - 1) as f64) as usize;
            let sy = ((y as f64 + 0.5) * height as f64 / 7.0)
                .floor()
                .clamp(0.0, (height - 1) as f64) as usize;
            let idx = (sy * width as usize + sx) * 4;
            let rf = rgba[idx] as f64 / 255.0;
            let gf = rgba[idx + 1] as f64 / 255.0;
            let bf = rgba[idx + 2] as f64 / 255.0;
            *slot = 0.299 * rf + 0.587 * gf + 0.114 * bf;
            c1[y][x] = rf - gf;
            c2[y][x] = gf - bf;
        }
    }
    let pack = |rows: &[&[f64]], out: &mut Vec<u8>| {
        for row in rows {
            for &v in *row {
                out.push(
                    (v.clamp(-1.0, 1.0) * 127.0 + 128.0)
                        .round()
                        .clamp(0.0, 255.0) as u8,
                );
            }
        }
    };
    // 4 + 49 = 53 bytes; keep compact 25-byte fingerprint by folding to 7x3.
    let mut raw = Vec::new();
    let mut folded_luma = [[0f64; 7]; 1];
    folded_luma[0] = [
        luma[0][0], luma[0][3], luma[0][6], luma[3][1], luma[3][3], luma[3][5], luma[6][3],
    ];
    pack(&[&folded_luma[0]], &mut raw);
    let mut folded_c1 = [[0f64; 7]; 1];
    folded_c1[0] = [
        c1[0][0], c1[0][3], c1[0][6], c1[3][1], c1[3][3], c1[3][5], c1[6][3],
    ];
    pack(&[&folded_c1[0]], &mut raw);
    let mut folded_c2 = [[0f64; 7]; 2];
    folded_c2[0] = [
        c2[0][0], c2[0][3], c2[0][6], c2[3][1], c2[3][3], c2[3][5], c2[6][3],
    ];
    folded_c2[1] = [
        c2[1][1], c2[1][3], c2[1][5], c2[4][1], c2[4][3], c2[4][5], c2[6][1],
    ];
    pack(&[&folded_c2[0], &folded_c2[1]], &mut raw);
    bytes.extend_from_slice(&raw[..21]);
    bytes.iter().map(|b| format!("{b:02X}")).collect()
}

fn hashsum_hex(bytes: &[u8], kind: &str) -> Option<String> {
    match kind {
        "md5" => Some(format!("{:x}", Md5::digest(bytes))),
        "sha1" => Some(format!("{:x}", Sha1::digest(bytes))),
        "sha256" => Some(format!("{:x}", Sha256::digest(bytes))),
        "sha512" => Some(format!("{:x}", Sha512::digest(bytes))),
        _ => None,
    }
}

fn relative_dimension(value: f64, full: u32) -> u32 {
    if value <= 0.0 {
        return full;
    }
    if value < 1.0 {
        return ((full as f64 * value).round() as u32).max(1);
    }
    (value.round() as u32).clamp(1, full)
}

#[cfg(feature = "onnx")]
fn classes_filter_matches(class_id: i64, filter: &[String], name: &str) -> bool {
    if filter.is_empty() {
        return true;
    }
    let id_str = class_id.to_string();
    filter.iter().any(|entry| {
        let trimmed = entry.trim();
        !trimmed.is_empty()
            && (trimmed == id_str
                || trimmed.eq_ignore_ascii_case("all")
                || trimmed.eq_ignore_ascii_case(name))
    })
}

#[cfg(feature = "onnx")]
fn object_name(config: &ImgproxyConfig, class_id: i64) -> String {
    usize::try_from(class_id)
        .ok()
        .and_then(|idx| config.object_class_names.get(idx))
        .cloned()
        .or_else(|| crate::detections::class_name_for(class_id, &config.object_class_names))
        .unwrap_or_else(|| format!("#{class_id}"))
}

#[cfg(feature = "onnx")]
fn classification_name(config: &ImgproxyConfig, class_id: i64) -> String {
    usize::try_from(class_id)
        .ok()
        .and_then(|idx| config.classification_class_names.get(idx))
        .cloned()
        .unwrap_or_else(|| format!("#{class_id}"))
}

fn crop_info_json(
    bytes: &[u8],
    decoded: &crate::engine::DecodedImage,
    options: &InfoOptions,
    config: &ImgproxyConfig,
) -> Result<Option<serde_json::Value>, GatewayError> {
    let _ = config;
    let Some(ref crop) = options.crop else {
        return Ok(None);
    };
    if crop.width <= 0.0 || crop.height <= 0.0 {
        return Ok(None);
    }
    let cw = relative_dimension(crop.width, decoded.width);
    let ch = relative_dimension(crop.height, decoded.height);
    let gravity = crop.gravity.as_ref().or(None);
    let kind = gravity.map(|g| g.kind).unwrap_or(GravityType::Ce);
    let rect = if matches!(kind, GravityType::Obj | GravityType::Objw) {
        #[cfg(feature = "onnx")]
        {
            let detections = supacloud_image_core::onnx::detect_with_config(
                bytes,
                &supacloud_image_core::onnx::DetectConfig {
                    model_path: &config.object_detection_model_path,
                    net_type: &config.object_detection_net_type,
                    input_size: config.object_detection_net_size,
                    threads: config.onnx_threads,
                    confidence_threshold: config.object_detection_confidence,
                    nms_threshold: config.object_detection_nms_threshold,
                    swap_rb: config.object_detection_swap_rb,
                },
            )
            .map_err(|err| {
                GatewayError::unprocessable(format!("Object detection failed: {err}"))
            })?;
            let classes = gravity.map(|g| g.classes.as_slice()).unwrap_or(&[]);
            let weights = gravity.map(|g| g.weights.as_slice()).unwrap_or(&[]);
            let mut wx = 0.0;
            let mut wy = 0.0;
            let mut total = 0.0;
            for det in detections {
                let Some(class_w) = crate::detections::class_weight_for_gravity_with(
                    det.class_id,
                    classes,
                    weights,
                    &config.object_class_names,
                    &config.object_class_weights,
                ) else {
                    continue;
                };
                let w = (det.score as f64).max(0.01) * class_w;
                wx += (det.x + det.width / 2.0) as f64 * w;
                wy += (det.y + det.height / 2.0) as f64 * w;
                total += w;
            }
            let fallback = crate::engine::gravity_rect(decoded.width, decoded.height, cw, ch, None);
            if total <= 0.0 {
                fallback
            } else {
                let cx = wx / total;
                let cy = wy / total;
                let (anchor_x, anchor_y) = match options
                    .objects_position
                    .as_ref()
                    .map(|g| g.kind)
                    .unwrap_or(GravityType::Ce)
                {
                    GravityType::Fp => (
                        options
                            .objects_position
                            .as_ref()
                            .and_then(|g| g.x)
                            .unwrap_or(0.5),
                        options
                            .objects_position
                            .as_ref()
                            .and_then(|g| g.y)
                            .unwrap_or(0.5),
                    ),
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
                let x = (cx - anchor_x * cw as f64)
                    .round()
                    .clamp(0.0, decoded.width.saturating_sub(cw) as f64)
                    as u32;
                let y = (cy - anchor_y * ch as f64)
                    .round()
                    .clamp(0.0, decoded.height.saturating_sub(ch) as f64)
                    as u32;
                supacloud_image_core::pixels::CropRect {
                    x,
                    y,
                    width: cw,
                    height: ch,
                }
            }
        }
        #[cfg(not(feature = "onnx"))]
        {
            let _ = bytes;
            crate::engine::gravity_rect(decoded.width, decoded.height, cw, ch, None)
        }
    } else {
        crate::engine::gravity_rect(decoded.width, decoded.height, cw, ch, gravity)
    };
    Ok(Some(serde_json::json!({
        "left": rect.x as f64 / decoded.width.max(1) as f64,
        "top": rect.y as f64 / decoded.height.max(1) as f64,
        "width": rect.width as f64 / decoded.width.max(1) as f64,
        "height": rect.height as f64 / decoded.height.max(1) as f64,
    })))
}

fn encode_rgba_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, GatewayError> {
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(rgba, width, height, ExtendedColorType::Rgba8)
        .map_err(|err| GatewayError::internal(format!("Failed to encode selected page: {err}")))?;
    Ok(png)
}

pub fn build_info_json(
    bytes: &[u8],
    size: Option<usize>,
    options: &InfoOptions,
    max_source_pixels: u64,
    config: &ImgproxyConfig,
) -> Result<String, GatewayError> {
    let probe = decode_image(bytes, None, max_source_pixels)?;
    let detected_format = probe.format.clone();
    let supports_pages = matches!(detected_format.as_str(), "tiff" | "gif" | "webp");
    if options.page > 0 && !supports_pages {
        return Err(GatewayError::unprocessable(format!(
            "Requested page {} is out of range for {}",
            options.page, detected_format
        )));
    }
    let decoded = if options.page > 0 && detected_format == "tiff" {
        decode_tiff_page_info(bytes, options.page, max_source_pixels)?
    } else if options.page > 0 && matches!(detected_format.as_str(), "gif" | "webp") {
        decode_animation_page_info(
            bytes,
            options.page,
            &detected_format,
            max_source_pixels,
            config,
        )?
    } else {
        probe
    };
    let inference_bytes = if options.page > 0 {
        encode_rgba_png(&decoded.rgba, decoded.width, decoded.height)?
    } else {
        bytes.to_vec()
    };
    let mut result = serde_json::Map::new();

    if options.size {
        result.insert(
            "size".to_string(),
            serde_json::json!(size.unwrap_or(bytes.len())),
        );
    }
    if options.format {
        result.insert("format".to_string(), serde_json::json!(decoded.format));
        result.insert(
            "mime_type".to_string(),
            serde_json::json!(mime_type_for(&decoded.format)),
        );
    }
    if options.dimensions {
        let (width, height) = match decoded.orientation {
            5..=8 => (decoded.height, decoded.width),
            _ => (decoded.width, decoded.height),
        };
        result.insert("width".to_string(), serde_json::json!(width));
        result.insert("height".to_string(), serde_json::json!(height));
        result.insert(
            "orientation".to_string(),
            serde_json::json!(decoded.orientation),
        );
    }
    if options.exif {
        let exif = if options.exif_canonical_names {
            crate::engine::extract_exif_metadata_with(bytes, true).1
        } else {
            decoded.exif.clone()
        };
        result.insert(
            "exif".to_string(),
            exif.unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new())),
        );
    }
    if options.iptc {
        result.insert(
            "iptc".to_string(),
            crate::info_meta::extract_iptc_json(bytes)
                .unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new())),
        );
    }
    if options.xmp {
        result.insert(
            "xmp".to_string(),
            crate::info_meta::extract_xmp_json(bytes)
                .unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new())),
        );
    }
    if options.colorspace {
        let cs = inspect_icc_profile(bytes)
            .map(|info| info.colorspace)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "srgb".to_string());
        result.insert("colorspace".to_string(), serde_json::json!(cs));
    }
    if options.bands {
        result.insert("bands".to_string(), serde_json::json!(decoded.bands));
    }
    if options.sample_format {
        result.insert(
            "sample_format".to_string(),
            serde_json::json!(decoded.sample_format),
        );
    }
    if options.pages_number {
        result.insert(
            "pages_number".to_string(),
            serde_json::json!(page_count_for(bytes, &decoded.format)),
        );
    }
    if options.alpha {
        result.insert("alpha".to_string(), serde_json::json!(decoded.has_alpha));
        if options.alpha_check_transparency {
            let transparent = decoded.rgba.chunks_exact(4).any(|px| px[3] < 255);
            result.insert(
                "has_transparency".to_string(),
                serde_json::json!(transparent),
            );
        }
    }
    if let Some(crop) = crop_info_json(&inference_bytes, &decoded, options, config)? {
        result.insert("crop".to_string(), crop);
    }
    if let Some(colors) = options.palette {
        result.insert(
            "palette".to_string(),
            palette_json(&decoded.rgba, decoded.width, decoded.height, colors),
        );
    }
    if options.average {
        let (r, g, b, a) = average_color(&decoded.rgba, options.average_ignore_transparent);
        result.insert(
            "average".to_string(),
            serde_json::json!({ "R": r, "G": g, "B": b, "A": a }),
        );
    }
    if options.dominant_colors {
        let dominant = dominant_colors_rgba(&decoded.rgba);
        result.insert("dominant_colors".to_string(), serde_json::json!(dominant));
    }
    if let Some((cx, cy)) = options.blurhash {
        let hash =
            crate::info_meta::encode_blurhash(&decoded.rgba, decoded.width, decoded.height, cx, cy);
        result.insert("blurhash".to_string(), serde_json::json!(hash));
    }
    if options.thumb_hash {
        result.insert(
            "thumb_hash".to_string(),
            serde_json::json!(encode_thumb_hash(
                &decoded.rgba,
                decoded.width,
                decoded.height
            )),
        );
    }
    if options.perceptual_hash {
        result.insert(
            "perceptual_hash".to_string(),
            serde_json::json!(encode_perceptual_hash(
                &decoded.rgba,
                decoded.width,
                decoded.height
            )),
        );
    }
    if !options.calc_hashsums.is_empty() {
        let mut map = serde_json::Map::new();
        for kind in &options.calc_hashsums {
            if let Some(hex) = hashsum_hex(bytes, kind) {
                map.insert(kind.clone(), serde_json::json!(hex));
            }
        }
        result.insert("hashsums".to_string(), serde_json::Value::Object(map));
    }
    if let Some(c2pa) = inspect_c2pa(bytes) {
        result.insert("c2pa".to_string(), serde_json::json!(c2pa));
    }
    let pages = page_count_for(bytes, &decoded.format);
    if decoded.format == "tiff" {
        if pages > 1 {
            result.insert("pages".to_string(), serde_json::json!(pages));
        }
    } else if decoded.format == "gif" || decoded.format == "webp" {
        if pages > 1 {
            result.insert("pages".to_string(), serde_json::json!(pages));
            result.insert("animated".to_string(), serde_json::json!(true));
        }
    }

    if options.detect_objects {
        if !config.object_detection_ready() {
            return Err(GatewayError::unprocessable(
                "detect_objects requires ONNX build (supacloud-image-onnx), IMGPROXY_ENABLE_ONNX=1, and IMGPROXY_OBJECT_DETECTION_NET",
            ));
        }
        #[cfg(feature = "onnx")]
        {
            let detections = supacloud_image_core::onnx::detect_with_config(
                bytes,
                &supacloud_image_core::onnx::DetectConfig {
                    model_path: &config.object_detection_model_path,
                    net_type: &config.object_detection_net_type,
                    input_size: config.object_detection_net_size,
                    threads: config.onnx_threads,
                    confidence_threshold: config.object_detection_confidence,
                    nms_threshold: config.object_detection_nms_threshold,
                    swap_rb: config.object_detection_swap_rb,
                },
            )
            .map_err(|err| {
                GatewayError::unprocessable(format!("Object detection failed: {err}"))
            })?;
            let wf = decoded.width.max(1) as f32;
            let hf = decoded.height.max(1) as f32;
            let objects: Vec<serde_json::Value> = detections
                .into_iter()
                .map(|d| {
                    serde_json::json!({
                        "class_id": d.class_id,
                        "class_name": object_name(config, d.class_id),
                        "confidence": d.score,
                        "left": d.x / wf,
                        "top": d.y / hf,
                        "width": d.width / wf,
                        "height": d.height / hf,
                    })
                })
                .collect();
            result.insert("objects".to_string(), serde_json::json!(objects));
        }
    }

    if options.classify && options.classify_top_k > 0 {
        if !config.classification_ready() {
            return Err(GatewayError::unprocessable(
                "classify requires ONNX build (supacloud-image-onnx), IMGPROXY_ENABLE_ONNX=1, and IMGPROXY_CLASSIFICATION_NET",
            ));
        }
        #[cfg(feature = "onnx")]
        {
            let classes = supacloud_image_core::onnx::classify_with_config(
                &inference_bytes,
                &supacloud_image_core::onnx::ClassifyConfig {
                    model_path: &config.classification_model_path,
                    input_size: config.classification_net_size,
                    threads: config.onnx_threads,
                    normalization: &config.classification_normalization,
                    layout: &config.classification_layout,
                },
            )
            .map_err(|err| GatewayError::unprocessable(format!("Classification failed: {err}")))?;
            let mut filtered: Vec<(String, serde_json::Value)> = classes
                .into_iter()
                .filter(|c| c.score >= config.classification_threshold)
                .filter_map(|c| {
                    let name = classification_name(config, c.class_id);
                    classes_filter_matches(c.class_id, &options.classify_classes, &name).then(
                        || {
                            (
                                format!("{:020.8}", 1.0 - c.score as f64),
                                serde_json::json!({
                                    "class_id": c.class_id,
                                    "name": name,
                                    "confidence": c.score,
                                }),
                            )
                        },
                    )
                })
                .collect();
            filtered.sort_by(|a, b| a.0.cmp(&b.0));
            let items: Vec<serde_json::Value> = filtered
                .into_iter()
                .take(options.classify_top_k as usize)
                .map(|(_, v)| v)
                .collect();
            result.insert("classes".to_string(), serde_json::json!(items));
        }
    }
    let _ = config;

    serde_json::to_string_pretty(&serde_json::Value::Object(result))
        .map_err(|err| GatewayError::internal(err.to_string()))
}
