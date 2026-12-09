use supacloud_image_core::c2pa::inspect_c2pa;
use supacloud_image_core::icc::inspect_icc_profile;
use supacloud_image_core::pixels::dominant_colors_rgba;

use crate::config::ImgproxyConfig;
use crate::engine::decode_image;
use crate::error::GatewayError;
use crate::types::InfoOptions;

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
        other => format!("image/{other}"),
    }
}

pub fn build_info_json(
    bytes: &[u8],
    size: Option<usize>,
    options: &InfoOptions,
    max_source_pixels: u64,
    config: &ImgproxyConfig,
) -> Result<String, GatewayError> {
    let decoded = decode_image(bytes, None, max_source_pixels)?;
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
        result.insert("width".to_string(), serde_json::json!(decoded.width));
        result.insert("height".to_string(), serde_json::json!(decoded.height));
        result.insert(
            "orientation".to_string(),
            serde_json::json!(decoded.orientation),
        );
    }
    if options.exif {
        result.insert(
            "exif".to_string(),
            decoded
                .exif
                .unwrap_or_else(|| serde_json::Value::Object(serde_json::Map::new())),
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
    if options.dominant_colors {
        let dominant = dominant_colors_rgba(&decoded.rgba);
        result.insert("dominant_colors".to_string(), serde_json::json!(dominant));
    }
    if let Some((cx, cy)) = options.blurhash {
        let hash =
            crate::info_meta::encode_blurhash(&decoded.rgba, decoded.width, decoded.height, cx, cy);
        result.insert("blurhash".to_string(), serde_json::json!(hash));
    }
    if let Some(c2pa) = inspect_c2pa(bytes) {
        result.insert("c2pa".to_string(), serde_json::json!(c2pa));
    }
    if decoded.format == "tiff" {
        if let Some(pages) = crate::animation::count_tiff_pages(bytes).filter(|&p| p > 1) {
            result.insert("pages".to_string(), serde_json::json!(pages));
        }
    } else if decoded.format == "gif" || decoded.format == "webp" {
        if let Some(frames) = crate::animation::count_animation_frames(bytes).filter(|&f| f > 1) {
            result.insert("pages".to_string(), serde_json::json!(frames));
            result.insert("animated".to_string(), serde_json::json!(true));
        }
    }

    #[cfg(feature = "onnx")]
    {
        if options.detect_objects && !config.object_detection_model_path.is_empty() {
            if let Ok(objects) = supacloud_image_core::onnx::detect(
                bytes,
                &config.object_detection_model_path,
                640,
                640,
                config.onnx_threads,
                config.object_detection_confidence,
            ) {
                result.insert("objects".to_string(), serde_json::json!(objects));
            }
        }
        if options.classify && !config.classification_model_path.is_empty() {
            if let Ok(classes) = supacloud_image_core::onnx::classify(
                bytes,
                &config.classification_model_path,
                224,
                224,
                config.onnx_threads,
            ) {
                result.insert("classes".to_string(), serde_json::json!(classes));
            }
        }
    }
    #[cfg(not(feature = "onnx"))]
    let _ = config;

    serde_json::to_string_pretty(&serde_json::Value::Object(result))
        .map_err(|err| GatewayError::internal(err.to_string()))
}
