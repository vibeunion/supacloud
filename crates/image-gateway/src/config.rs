use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;

#[derive(Debug, Clone, thiserror::Error)]
#[error("{0}")]
pub struct ImgproxyConfigError(pub String);

#[derive(Debug, Clone)]
pub struct ImgproxyConfig {
    pub keys: Vec<Vec<u8>>,
    pub salts: Vec<Vec<u8>>,
    pub signature_size: usize,
    pub trusted_signatures: HashSet<String>,
    pub allowed_sources: Vec<String>,
    pub allow_loopback: bool,
    pub allow_link_local: bool,
    pub allow_private: bool,
    pub local_filesystem_root: String,
    pub source_url_encryption_key: Option<Vec<u8>>,
    pub presets: HashMap<String, String>,
    pub only_presets: bool,
    pub base_url: String,
    pub quality: u8,
    pub format_quality: HashMap<String, u8>,
    pub max_src_resolution: f64,
    pub max_src_file_size: usize,
    pub max_result_dimension: u32,
    pub max_animation_frames: u32,
    pub max_animation_frame_resolution: f64,
    pub auto_rotate: bool,
    pub return_attachment: bool,
    pub secret: String,
    pub allow_origin: String,
    pub timeout_ms: u64,
    pub cache_control: String,
    pub args_separator: String,
    pub skip_processing_formats: HashSet<String>,
    pub strip_metadata: bool,
    pub strip_color_profile: bool,
    pub pdf_renderer_path: String,
    pub pdf_info_path: String,
    pub pdfium_library_path: String,
    pub ffmpeg_path: String,
    pub ffprobe_path: String,
    pub media_process_timeout_ms: u64,
    pub media_queue_timeout_ms: u64,
    pub media_max_concurrency: usize,
    pub internal_cache_max_bytes: usize,
    pub internal_cache_max_entry_bytes: usize,
    pub internal_cache_ttl_secs: u64,
    pub allow_bypass_cache: bool,
    pub cache_tags_format: String,
    pub prometheus_enabled: bool,
    pub s3_endpoint: String,
    pub s3_region: String,
    pub s3_access_key_id: String,
    pub s3_secret_access_key: String,
    pub s3_session_token: String,
    pub s3_path_style: bool,
    pub s3_allowed_buckets: Vec<String>,
    pub jxl_encoder_path: String,
    pub gcs_endpoint: String,
    pub gcs_access_token: String,
    pub gcs_allowed_buckets: Vec<String>,
    pub azure_endpoint: String,
    pub azure_account: String,
    pub azure_key: String,
    pub azure_sas_token: String,
    pub azure_allowed_containers: Vec<String>,
    pub swift_endpoint: String,
    pub swift_token: String,
    pub swift_allowed_containers: Vec<String>,
    pub internal_source_max_bytes: usize,
    pub object_detection_model_path: String,
    pub classification_model_path: String,
    pub candle_threads: usize,
    pub object_detection_confidence: f32,
    pub keep_c2pa: bool,
    pub watermark_font_path: Option<String>,
    pub allow_security_options: bool,
    pub allowed_processing_options: HashSet<String>,
    pub allowed_info_options: HashSet<String>,
    pub max_redirects: usize,
    pub preferred_formats: Vec<String>,
    pub auto_webp: bool,
    pub enforce_webp: bool,
    pub auto_avif: bool,
    pub enforce_avif: bool,
    pub preserve_hdr: bool,
    pub enable_candle: bool,
    pub object_detection_net_type: String,
    pub object_detection_net_size: u32,
    pub object_detection_nms_threshold: f32,
    pub object_detection_swap_rb: bool,
    pub object_detection_normalization: String,
    pub object_detection_layout: String,
    pub object_detection_letterbox: bool,
    pub object_detection_output_schema: String,
    pub object_detection_fallback_to_smart_crop: bool,
    pub object_detection_classes_path: String,
    pub object_class_names: Vec<String>,
    pub object_class_weights: Vec<f64>,
    pub classification_net_type: String,
    pub classification_net_size: u32,
    pub classification_threshold: f32,
    pub classification_normalization: String,
    pub classification_layout: String,
    pub classification_output_type: String,
    pub classification_classes_path: String,
    pub classification_class_names: Vec<String>,
    pub watermark_path: String,
    pub watermark_url: String,
    pub watermark_data: Option<Vec<u8>>,
    pub watermark_opacity: f64,
    pub unsharp_masking_mode: String,
    pub unsharp_masking_weight: f64,
    pub unsharp_masking_divider: f64,
    pub autoquality_method: String,
    pub autoquality_target: f64,
    pub autoquality_min: f64,
    pub autoquality_max: f64,
    pub autoquality_allowed_error: f64,
    pub autoquality_ml_fallback: bool,
    pub autoquality_dssim_max_dimension: u32,
    pub max_chained_pipelines: usize,
    pub video_thumbnail_second: f64,
    pub video_thumbnail_keyframes: bool,
    pub legacy_compat_prefix: String,
    pub legacy_compat_source: String,
}

impl Default for ImgproxyConfig {
    fn default() -> Self {
        Self {
            keys: Vec::new(),
            salts: Vec::new(),
            signature_size: 32,
            trusted_signatures: HashSet::new(),
            allowed_sources: Vec::new(),
            allow_loopback: false,
            allow_link_local: false,
            allow_private: false,
            local_filesystem_root: String::new(),
            source_url_encryption_key: None,
            presets: HashMap::new(),
            only_presets: false,
            base_url: String::new(),
            quality: 80,
            format_quality: HashMap::new(),
            max_src_resolution: 0.0,
            max_src_file_size: 0,
            max_result_dimension: 0,
            max_animation_frames: 0,
            max_animation_frame_resolution: 0.0,
            auto_rotate: true,
            return_attachment: false,
            secret: String::new(),
            allow_origin: String::new(),
            timeout_ms: 10_000,
            cache_control: "public, max-age=3600, stale-while-revalidate=86400".to_string(),
            args_separator: ":".to_string(),
            skip_processing_formats: HashSet::new(),
            strip_metadata: true,
            strip_color_profile: true,
            pdf_renderer_path: "pdftocairo".to_string(),
            pdf_info_path: "pdfinfo".to_string(),
            pdfium_library_path: String::new(),
            ffmpeg_path: "ffmpeg".to_string(),
            ffprobe_path: "ffprobe".to_string(),
            media_process_timeout_ms: 30_000,
            media_queue_timeout_ms: 5_000,
            media_max_concurrency: 4,
            internal_cache_max_bytes: 64 * 1024 * 1024,
            internal_cache_max_entry_bytes: 16 * 1024 * 1024,
            internal_cache_ttl_secs: 3600,
            allow_bypass_cache: false,
            cache_tags_format: "all".to_string(),
            prometheus_enabled: false,
            s3_endpoint: String::new(),
            s3_region: "us-east-1".to_string(),
            s3_access_key_id: String::new(),
            s3_secret_access_key: String::new(),
            s3_session_token: String::new(),
            s3_path_style: true,
            s3_allowed_buckets: Vec::new(),
            jxl_encoder_path: "cjxl".to_string(),
            gcs_endpoint: "https://storage.googleapis.com".to_string(),
            gcs_access_token: String::new(),
            gcs_allowed_buckets: Vec::new(),
            azure_endpoint: String::new(),
            azure_account: String::new(),
            azure_key: String::new(),
            azure_sas_token: String::new(),
            azure_allowed_containers: Vec::new(),
            swift_endpoint: String::new(),
            swift_token: String::new(),
            swift_allowed_containers: Vec::new(),
            internal_source_max_bytes: 256 * 1024 * 1024,
            object_detection_model_path: String::new(),
            classification_model_path: String::new(),
            candle_threads: 1,
            object_detection_confidence: 0.2,
            keep_c2pa: false,
            watermark_font_path: None,
            allow_security_options: false,
            allowed_processing_options: HashSet::new(),
            allowed_info_options: HashSet::new(),
            max_redirects: 10,
            preferred_formats: vec!["jpeg".to_string(), "png".to_string(), "gif".to_string()],
            auto_webp: false,
            enforce_webp: false,
            auto_avif: false,
            enforce_avif: false,
            preserve_hdr: false,
            enable_candle: false,
            object_detection_net_type: "yolov8".to_string(),
            object_detection_net_size: 416,
            object_detection_nms_threshold: 0.4,
            object_detection_swap_rb: false,
            object_detection_normalization: "half".to_string(),
            object_detection_layout: "nchw".to_string(),
            object_detection_letterbox: false,
            object_detection_output_schema: "auto".to_string(),
            object_detection_fallback_to_smart_crop: true,
            object_detection_classes_path: String::new(),
            object_class_names: Vec::new(),
            object_class_weights: Vec::new(),
            classification_net_type: "auto".to_string(),
            classification_net_size: 224,
            classification_threshold: 0.5,
            classification_normalization: "imagenet".to_string(),
            classification_layout: "nchw".to_string(),
            classification_output_type: "auto".to_string(),
            classification_classes_path: String::new(),
            classification_class_names: Vec::new(),
            watermark_path: String::new(),
            watermark_url: String::new(),
            watermark_data: None,
            watermark_opacity: 1.0,
            unsharp_masking_mode: "auto".to_string(),
            unsharp_masking_weight: 1.0,
            unsharp_masking_divider: 24.0,
            autoquality_method: "none".to_string(),
            autoquality_target: 0.02,
            autoquality_min: 70.0,
            autoquality_max: 80.0,
            autoquality_allowed_error: 0.002,
            autoquality_ml_fallback: false,
            autoquality_dssim_max_dimension: 1024,
            max_chained_pipelines: 0,
            video_thumbnail_second: 0.0,
            video_thumbnail_keyframes: false,
            legacy_compat_prefix: String::new(),
            legacy_compat_source: String::new(),
        }
    }
}

fn media_tools_bundle_dir() -> String {
    env::var("SUPACLOUD_MEDIA_TOOLS_DIR")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "/opt/supacloud/media-tools".to_string())
}

fn resolve_media_tool_path_with_dir(
    explicit: Option<&str>,
    fallback_cmd: &str,
    bundle_dir: &str,
    bundled_rel: &str,
) -> String {
    if let Some(val) = explicit.map(str::trim).filter(|v| !v.is_empty()) {
        return val.to_string();
    }
    let candidate = Path::new(bundle_dir).join(bundled_rel);
    if candidate.is_file() {
        return candidate.to_string_lossy().to_string();
    }
    fallback_cmd.to_string()
}

fn resolve_media_tool_path(env_name: &str, fallback_cmd: &str, bundled_rel: &str) -> String {
    let explicit = env::var(env_name).ok();
    let bundle_dir = media_tools_bundle_dir();
    resolve_media_tool_path_with_dir(explicit.as_deref(), fallback_cmd, &bundle_dir, bundled_rel)
}

fn env_str(name: &str, fallback: &str) -> String {
    env::var(name).unwrap_or_else(|_| fallback.to_string())
}

fn bool_env(name: &str, fallback: bool) -> bool {
    let val = env::var(name).unwrap_or_default();
    let trimmed = val.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return fallback;
    }
    matches!(trimmed.as_str(), "1" | "t" | "true" | "yes" | "on")
}

fn env_str_any(names: &[&str], fallback: &str) -> String {
    for name in names {
        if let Ok(val) = env::var(name) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    fallback.to_string()
}

fn list_env(name: &str) -> HashSet<String> {
    env_str(name, "")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

fn bool_env_opt(name: &str) -> Option<bool> {
    let val = env::var(name).ok()?;
    let trimmed = val.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return None;
    }
    Some(matches!(
        trimmed.as_str(),
        "1" | "t" | "true" | "yes" | "on"
    ))
}

fn load_class_file(
    name: &str,
    path: &str,
    with_weights: bool,
) -> Result<(Vec<String>, Vec<f64>), ImgproxyConfigError> {
    if path.trim().is_empty() {
        return Ok((Vec::new(), Vec::new()));
    }
    let content = fs::read_to_string(path)
        .map_err(|err| ImgproxyConfigError(format!("Failed to read {name} ({path}): {err}")))?;
    let mut names = Vec::new();
    let mut weights = Vec::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if with_weights {
            if let Some((label, weight)) = trimmed.rsplit_once('=') {
                let parsed = weight.trim().parse::<f64>().ok();
                if let Some(w) = parsed.filter(|v| v.is_finite() && *v > 0.0) {
                    names.push(label.trim().to_string());
                    weights.push(w);
                    continue;
                }
            }
            names.push(trimmed.to_string());
            weights.push(1.0);
        } else {
            names.push(trimmed.to_string());
        }
    }
    Ok((names, weights))
}

fn int_env(name: &str, fallback: i64) -> i64 {
    env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(fallback)
}

fn float_env(name: &str, fallback: f64) -> f64 {
    env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .unwrap_or(fallback)
}

fn parse_hex(name: &str, value: &str) -> Result<Option<Vec<u8>>, ImgproxyConfigError> {
    let normalized = value.trim();
    if normalized.is_empty() {
        return Ok(None);
    }
    if !normalized.len().is_multiple_of(2) || !normalized.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ImgproxyConfigError(format!("{name} must be hex-encoded")));
    }
    let decoded = hex::decode(normalized)
        .map_err(|_| ImgproxyConfigError(format!("{name} must be hex-encoded")))?;
    Ok(Some(decoded))
}

fn parse_hex_list(name: &str, value: &str) -> Result<Vec<Vec<u8>>, ImgproxyConfigError> {
    let mut out = Vec::new();
    for entry in value.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let Some(bytes) = parse_hex(name, entry)? else {
            return Err(ImgproxyConfigError(format!(
                "{name} contains an empty value"
            )));
        };
        out.push(bytes);
    }
    Ok(out)
}

fn parse_presets(presets: &mut HashMap<String, String>) -> Result<(), ImgproxyConfigError> {
    let separator = env_str("IMGPROXY_PRESETS_SEPARATOR", ",");
    let inline = env_str("IMGPROXY_PRESETS", "");
    let path = env_str("IMGPROXY_PRESETS_PATH", "");
    let mut definitions = Vec::new();

    if !inline.is_empty() {
        if separator.is_empty() {
            definitions.push(inline.trim().to_string());
        } else {
            definitions.extend(
                inline
                    .split(&separator)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
            );
        }
    }

    if !path.is_empty() {
        let content = fs::read_to_string(PathBuf::from(&path)).map_err(|err| {
            ImgproxyConfigError(format!(
                "Failed to read IMGPROXY_PRESETS_PATH {path}: {err}"
            ))
        })?;
        for line in content.lines() {
            let trimmed = line.trim();
            if !trimmed.is_empty() && !trimmed.starts_with('#') {
                definitions.push(trimmed.to_string());
            }
        }
    }

    for def in definitions {
        if let Some(sep_idx) = def.find('=') {
            if sep_idx > 0 {
                let name = def[..sep_idx].trim();
                let options = def[sep_idx + 1..].trim();
                if !name.is_empty() {
                    presets.insert(name.to_string(), options.to_string());
                }
            }
        }
    }
    Ok(())
}

fn parse_format_quality(value: &str) -> HashMap<String, u8> {
    let mut result = HashMap::new();
    for entry in value.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if let Some((fmt, qual)) = entry.split_once('=') {
            let format = fmt.trim().to_ascii_lowercase();
            if let Ok(parsed) = qual.trim().parse::<i64>() {
                if !format.is_empty() {
                    result.insert(format, parsed.clamp(1, 100) as u8);
                }
            }
        }
    }
    result
}

impl ImgproxyConfig {
    pub fn from_env() -> Result<Self, ImgproxyConfigError> {
        let keys = parse_hex_list("IMGPROXY_KEY", &env_str("IMGPROXY_KEY", ""))?;
        let salts = parse_hex_list("IMGPROXY_SALT", &env_str("IMGPROXY_SALT", ""))?;
        if keys.len() != salts.len() {
            return Err(ImgproxyConfigError(
                "IMGPROXY_KEY and IMGPROXY_SALT must contain the same number of values".to_string(),
            ));
        }
        if !keys.is_empty() && keys.iter().any(Vec::is_empty) {
            return Err(ImgproxyConfigError(
                "IMGPROXY_KEY contains an empty value".to_string(),
            ));
        }

        let encryption_key = parse_hex(
            "IMGPROXY_SOURCE_URL_ENCRYPTION_KEY",
            &env_str("IMGPROXY_SOURCE_URL_ENCRYPTION_KEY", ""),
        )?;
        if let Some(ref key) = encryption_key {
            if !matches!(key.len(), 16 | 24 | 32) {
                return Err(ImgproxyConfigError(
                    "IMGPROXY_SOURCE_URL_ENCRYPTION_KEY must be 16, 24, or 32 bytes".to_string(),
                ));
            }
        }

        let mut presets = HashMap::new();
        parse_presets(&mut presets)?;

        let bundle_dir = media_tools_bundle_dir();
        let watermark_font_path = env::var("IMAGE_WATERMARK_FONT_PATH")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .or_else(|| {
                let candidate = Path::new(&bundle_dir).join("fonts/NotoSansCJKsc-Regular.otf");
                candidate
                    .is_file()
                    .then(|| candidate.to_string_lossy().to_string())
            });

        let detection_net = env_str_any(
            &[
                "IMGPROXY_OBJECT_DETECTION_NET",
                "IMGPROXY_OBJECT_DETECTION_MODEL",
            ],
            "",
        );
        let classification_net = env_str_any(
            &[
                "IMGPROXY_CLASSIFICATION_NET",
                "IMGPROXY_CLASSIFICATION_MODEL",
            ],
            "",
        );
        let enable_candle = bool_env_opt("IMGPROXY_ENABLE_CANDLE").unwrap_or(false);
        let object_detection_classes_path = env_str("IMGPROXY_OBJECT_DETECTION_CLASSES", "");
        let (object_class_names, object_class_weights) = if enable_candle {
            load_class_file(
                "IMGPROXY_OBJECT_DETECTION_CLASSES",
                &object_detection_classes_path,
                true,
            )?
        } else {
            (Vec::new(), Vec::new())
        };
        let classification_classes_path = env_str("IMGPROXY_CLASSIFICATION_CLASSES", "");
        let (classification_class_names, _) = if enable_candle {
            load_class_file(
                "IMGPROXY_CLASSIFICATION_CLASSES",
                &classification_classes_path,
                false,
            )?
        } else {
            (Vec::new(), Vec::new())
        };
        let watermark_data = {
            let raw = env_str("IMGPROXY_WATERMARK_DATA", "");
            if raw.trim().is_empty() {
                None
            } else {
                Some(BASE64_STANDARD.decode(raw.trim()).map_err(|_| {
                    ImgproxyConfigError(
                        "IMGPROXY_WATERMARK_DATA must be Base64-encoded".to_string(),
                    )
                })?)
            }
        };

        let config = Self {
            keys,
            salts,
            signature_size: int_env("IMGPROXY_SIGNATURE_SIZE", 32).clamp(1, 32) as usize,
            trusted_signatures: env_str("IMGPROXY_TRUSTED_SIGNATURES", "")
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect(),
            allowed_sources: env_str("IMGPROXY_ALLOWED_SOURCES", "")
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect(),
            allow_loopback: bool_env("IMGPROXY_ALLOW_LOOPBACK_SOURCE_ADDRESSES", false),
            allow_link_local: bool_env("IMGPROXY_ALLOW_LINK_LOCAL_SOURCE_ADDRESSES", false),
            allow_private: bool_env("IMGPROXY_ALLOW_PRIVATE_SOURCE_ADDRESSES", false),
            local_filesystem_root: env_str("IMGPROXY_LOCAL_FILESYSTEM_ROOT", "")
                .trim_end_matches('/')
                .to_string(),
            source_url_encryption_key: encryption_key,
            presets,
            only_presets: bool_env("IMGPROXY_ONLY_PRESETS", false),
            base_url: env_str("IMGPROXY_BASE_URL", "")
                .trim_end_matches('/')
                .to_string(),
            quality: int_env("IMGPROXY_QUALITY", 80).clamp(1, 100) as u8,
            format_quality: parse_format_quality(&env_str("IMGPROXY_FORMAT_QUALITY", "")),
            max_src_resolution: float_env("IMGPROXY_MAX_SRC_RESOLUTION", 0.0).max(0.0),
            max_src_file_size: int_env("IMGPROXY_MAX_SRC_FILE_SIZE", 0).max(0) as usize,
            max_result_dimension: int_env("IMGPROXY_MAX_RESULT_DIMENSION", 0).max(0) as u32,
            max_animation_frames: int_env("IMGPROXY_MAX_ANIMATION_FRAMES", 0).max(0) as u32,
            max_animation_frame_resolution: float_env(
                "IMGPROXY_MAX_ANIMATION_FRAME_RESOLUTION",
                0.0,
            )
            .max(0.0),
            auto_rotate: bool_env("IMGPROXY_AUTO_ROTATE", true),
            return_attachment: bool_env("IMGPROXY_RETURN_ATTACHMENT", false),
            secret: env_str("IMGPROXY_SECRET", ""),
            allow_origin: env_str("IMGPROXY_ALLOW_ORIGIN", ""),
            timeout_ms: (int_env("IMGPROXY_TIMEOUT", 10).max(1) as u64) * 1000,
            cache_control: env_str(
                "IMGPROXY_CACHE_CONTROL",
                "public, max-age=3600, stale-while-revalidate=86400",
            ),
            args_separator: {
                let s = env_str("IMGPROXY_ARGUMENTS_SEPARATOR", ":");
                if s.is_empty() {
                    ":".to_string()
                } else {
                    s
                }
            },
            skip_processing_formats: env_str("IMGPROXY_SKIP_PROCESSING_FORMATS", "")
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_ascii_lowercase())
                .collect(),
            strip_metadata: bool_env("IMGPROXY_STRIP_METADATA", true),
            strip_color_profile: bool_env("IMGPROXY_STRIP_COLOR_PROFILE", true),
            pdf_renderer_path: env_str("IMGPROXY_PDF_RENDERER_PATH", "pdftocairo"),
            pdf_info_path: env_str("IMGPROXY_PDF_INFO_PATH", "pdfinfo"),
            pdfium_library_path: env_str("IMGPROXY_PDFIUM_LIBRARY_PATH", ""),
            ffmpeg_path: resolve_media_tool_path("IMGPROXY_FFMPEG_PATH", "ffmpeg", "bin/ffmpeg"),
            ffprobe_path: resolve_media_tool_path(
                "IMGPROXY_FFPROBE_PATH",
                "ffprobe",
                "bin/ffprobe",
            ),
            media_process_timeout_ms: (int_env("IMGPROXY_MEDIA_PROCESS_TIMEOUT", 30).max(1) as u64)
                * 1000,
            media_queue_timeout_ms: (int_env("IMGPROXY_MEDIA_QUEUE_TIMEOUT_MS", 5_000).max(100)
                as u64),
            media_max_concurrency: int_env("IMGPROXY_MEDIA_MAX_CONCURRENCY", 4).max(1) as usize,
            internal_cache_max_bytes: int_env("IMGPROXY_INTERNAL_CACHE_MAX_BYTES", 64 * 1024 * 1024)
                .max(0) as usize,
            internal_cache_max_entry_bytes: int_env(
                "IMGPROXY_INTERNAL_CACHE_MAX_ENTRY_BYTES",
                16 * 1024 * 1024,
            )
            .max(0) as usize,
            internal_cache_ttl_secs: int_env("IMGPROXY_INTERNAL_CACHE_TTL_SECONDS", 3600).max(1)
                as u64,
            allow_bypass_cache: bool_env("IMGPROXY_ALLOW_BYPASS_CACHE", false),
            cache_tags_format: env_str("IMGPROXY_CACHE_TAGS_FORMAT", "all").to_ascii_lowercase(),
            prometheus_enabled: bool_env("IMGPROXY_PROMETHEUS_ENABLED", false),
            s3_endpoint: env_str("IMGPROXY_S3_ENDPOINT", ""),
            s3_region: env_str("IMGPROXY_S3_REGION", "us-east-1"),
            s3_access_key_id: env_str("IMGPROXY_S3_ACCESS_KEY_ID", ""),
            s3_secret_access_key: env_str("IMGPROXY_S3_SECRET_ACCESS_KEY", ""),
            s3_session_token: env_str("IMGPROXY_S3_SESSION_TOKEN", ""),
            s3_path_style: bool_env("IMGPROXY_S3_PATH_STYLE", true),
            s3_allowed_buckets: list_env("IMGPROXY_S3_ALLOWED_BUCKETS")
                .into_iter()
                .collect(),
            jxl_encoder_path: env_str("IMGPROXY_JXL_ENCODER_PATH", "cjxl"),
            gcs_endpoint: env_str("IMGPROXY_GCS_ENDPOINT", "https://storage.googleapis.com"),
            gcs_access_token: env_str("IMGPROXY_GCS_ACCESS_TOKEN", ""),
            gcs_allowed_buckets: list_env("IMGPROXY_GCS_ALLOWED_BUCKETS")
                .into_iter()
                .collect(),
            azure_endpoint: env_str("IMGPROXY_AZURE_ENDPOINT", ""),
            azure_account: env_str("IMGPROXY_AZURE_ACCOUNT", ""),
            azure_key: env_str("IMGPROXY_AZURE_KEY", ""),
            azure_sas_token: env_str("IMGPROXY_AZURE_SAS_TOKEN", ""),
            azure_allowed_containers: list_env("IMGPROXY_AZURE_ALLOWED_CONTAINERS")
                .into_iter()
                .collect(),
            swift_endpoint: env_str("IMGPROXY_SWIFT_ENDPOINT", ""),
            swift_token: env_str("IMGPROXY_SWIFT_TOKEN", ""),
            swift_allowed_containers: list_env("IMGPROXY_SWIFT_ALLOWED_CONTAINERS")
                .into_iter()
                .collect(),
            internal_source_max_bytes: {
                let configured = int_env("IMGPROXY_INTERNAL_SOURCE_MAX_BYTES", 256 * 1024 * 1024)
                    .max(1024 * 1024) as usize;
                let max_src = int_env("IMGPROXY_MAX_SRC_FILE_SIZE", 0).max(0) as usize;
                configured.max(max_src)
            },
            object_detection_model_path: detection_net,
            classification_model_path: classification_net,
            candle_threads: int_env("IMGPROXY_CANDLE_THREADS", 1).max(1) as usize,
            object_detection_confidence: (float_env(
                "IMGPROXY_OBJECT_DETECTION_CONFIDENCE_THRESHOLD",
                float_env("IMGPROXY_OBJECT_DETECTION_CONFIDENCE", 0.2),
            ) as f32)
                .clamp(0.01, 1.0),
            keep_c2pa: bool_env("IMGPROXY_KEEP_C2PA", false),
            watermark_font_path,
            allow_security_options: bool_env("IMGPROXY_ALLOW_SECURITY_OPTIONS", false),
            allowed_processing_options: list_env("IMGPROXY_ALLOWED_PROCESSING_OPTIONS"),
            allowed_info_options: list_env("IMGPROXY_ALLOWED_INFO_OPTIONS"),
            max_redirects: int_env("IMGPROXY_MAX_REDIRECTS", 10).clamp(0, 50) as usize,
            preferred_formats: env_str("IMGPROXY_PREFERRED_FORMATS", "jpeg,png,gif")
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_ascii_lowercase())
                .collect(),
            auto_webp: bool_env("IMGPROXY_AUTO_WEBP", false)
                || bool_env("IMGPROXY_ENABLE_WEBP_DETECTION", false),
            enforce_webp: bool_env("IMGPROXY_ENFORCE_WEBP", false),
            auto_avif: bool_env("IMGPROXY_AUTO_AVIF", false)
                || bool_env("IMGPROXY_ENABLE_AVIF_DETECTION", false),
            enforce_avif: bool_env("IMGPROXY_ENFORCE_AVIF", false),
            preserve_hdr: bool_env("IMGPROXY_PRESERVE_HDR", false),
            enable_candle,
            object_detection_net_type: env_str("IMGPROXY_OBJECT_DETECTION_NET_TYPE", "yolov8")
                .to_ascii_lowercase(),
            object_detection_net_size: int_env(
                "IMGPROXY_OBJECT_DETECTION_NET_SIZE",
                int_env("IMGPROXY_OBJECT_DETECTION_INPUT_SIZE", 416),
            )
            .clamp(32, 4096) as u32,
            object_detection_nms_threshold: (float_env(
                "IMGPROXY_OBJECT_DETECTION_NMS_THRESHOLD",
                0.4,
            ) as f32)
                .clamp(0.01, 1.0),
            object_detection_swap_rb: bool_env("IMGPROXY_OBJECT_DETECTION_SWAP_RB", false),
            object_detection_normalization: env_str(
                "IMGPROXY_OBJECT_DETECTION_NORMALIZATION",
                "half",
            )
            .to_ascii_lowercase(),
            object_detection_layout: env_str("IMGPROXY_OBJECT_DETECTION_LAYOUT", "nchw")
                .to_ascii_lowercase(),
            object_detection_letterbox: bool_env("IMGPROXY_OBJECT_DETECTION_LETTERBOX", false),
            object_detection_output_schema: env_str(
                "IMGPROXY_OBJECT_DETECTION_OUTPUT_SCHEMA",
                "auto",
            )
            .to_ascii_lowercase(),
            object_detection_fallback_to_smart_crop: bool_env(
                "IMGPROXY_OBJECT_DETECTION_FALLBACK_TO_SMART_CROP",
                true,
            ),
            object_detection_classes_path,
            object_class_names,
            object_class_weights,
            classification_net_type: env_str("IMGPROXY_CLASSIFICATION_NET_TYPE", "auto")
                .to_ascii_lowercase(),
            classification_net_size: int_env("IMGPROXY_CLASSIFICATION_NET_SIZE", 224)
                .clamp(16, 4096) as u32,
            classification_threshold: (float_env("IMGPROXY_CLASSIFICATION_THRESHOLD", 0.5) as f32)
                .clamp(0.0, 1.0),
            classification_normalization: env_str(
                "IMGPROXY_CLASSIFICATION_NORMALIZATION",
                "imagenet",
            )
            .to_ascii_lowercase(),
            classification_layout: env_str("IMGPROXY_CLASSIFICATION_LAYOUT", "nchw")
                .to_ascii_lowercase(),
            classification_output_type: env_str("IMGPROXY_CLASSIFICATION_OUTPUT_TYPE", "auto")
                .to_ascii_lowercase(),
            classification_classes_path,
            classification_class_names,
            watermark_path: env_str("IMGPROXY_WATERMARK_PATH", ""),
            watermark_url: env_str("IMGPROXY_WATERMARK_URL", ""),
            watermark_data,
            watermark_opacity: float_env("IMGPROXY_WATERMARK_OPACITY", 1.0).clamp(0.0, 1.0),
            unsharp_masking_mode: env_str("IMGPROXY_UNSHARP_MASKING_MODE", "auto")
                .to_ascii_lowercase(),
            unsharp_masking_weight: float_env("IMGPROXY_UNSHARP_MASKING_WEIGHT", 1.0).max(0.01),
            unsharp_masking_divider: float_env("IMGPROXY_UNSHARP_MASKING_DIVIDER", 24.0).max(0.01),
            autoquality_method: env_str("IMGPROXY_AUTOQUALITY_METHOD", "none").to_ascii_lowercase(),
            autoquality_target: float_env("IMGPROXY_AUTOQUALITY_TARGET", 0.02).max(0.0),
            autoquality_min: float_env("IMGPROXY_AUTOQUALITY_MIN", 70.0).clamp(1.0, 100.0),
            autoquality_max: float_env("IMGPROXY_AUTOQUALITY_MAX", 80.0).clamp(1.0, 100.0),
            autoquality_allowed_error: float_env("IMGPROXY_AUTOQUALITY_ALLOWED_ERROR", 0.002)
                .max(0.0),
            autoquality_ml_fallback: bool_env("IMGPROXY_AUTOQUALITY_ML_FALLBACK", false),
            autoquality_dssim_max_dimension: int_env(
                "IMGPROXY_AUTOQUALITY_DSSIM_MAX_DIMENSION",
                1024,
            )
            .clamp(64, 4096) as u32,
            max_chained_pipelines: int_env("IMGPROXY_MAX_CHAINED_PIPELINES", 0).max(0) as usize,
            video_thumbnail_second: float_env("IMGPROXY_VIDEO_THUMBNAIL_SECOND", 0.0).max(0.0),
            video_thumbnail_keyframes: bool_env("IMGPROXY_VIDEO_THUMBNAIL_KEYFRAMES", false),
            legacy_compat_prefix: env_str("IMGPROXY_LEGACY_COMPAT_PREFIX", "")
                .trim()
                .trim_end_matches('/')
                .to_string(),
            legacy_compat_source: env_str("IMGPROXY_LEGACY_COMPAT_SOURCE", "")
                .trim()
                .trim_end_matches('/')
                .to_string(),
        };
        if config.legacy_compat_prefix.is_empty() != config.legacy_compat_source.is_empty() {
            return Err(ImgproxyConfigError(
                "IMGPROXY_LEGACY_COMPAT_PREFIX and IMGPROXY_LEGACY_COMPAT_SOURCE must be set together".to_string(),
            ));
        }
        if !config.legacy_compat_prefix.is_empty() {
            let prefix = config.legacy_compat_prefix.as_str();
            if !prefix.starts_with('/')
                || prefix.contains("//")
                || prefix.contains('{')
                || prefix.contains('}')
                || prefix.contains('*')
                || prefix.chars().any(char::is_whitespace)
            {
                return Err(ImgproxyConfigError(format!(
                    "Invalid IMGPROXY_LEGACY_COMPAT_PREFIX: {prefix} (expected a path like /media)"
                )));
            }
            if prefix == "/health"
                || prefix == "/healthcheck"
                || prefix == "/metrics"
                || prefix == "/media"
                || prefix.starts_with("/media/")
            {
                return Err(ImgproxyConfigError(format!(
                    "IMGPROXY_LEGACY_COMPAT_PREFIX cannot use reserved prefix: {prefix}"
                )));
            }
            if !config.legacy_compat_source.contains("://")
                || config.legacy_compat_source.contains('?')
                || config.legacy_compat_source.contains('#')
                || config.legacy_compat_source.chars().any(char::is_whitespace)
            {
                return Err(ImgproxyConfigError(
                    "IMGPROXY_LEGACY_COMPAT_SOURCE must be an absolute source URL without query or fragment".to_string(),
                ));
            }
        }
        if !matches!(
            config.cache_tags_format.as_str(),
            "all" | "cloudfront" | "cloudflare" | "none"
        ) {
            return Err(ImgproxyConfigError(format!(
                "Unsupported IMGPROXY_CACHE_TAGS_FORMAT: {} (expected all, cloudfront, cloudflare, or none)",
                config.cache_tags_format
            )));
        }
        if config.autoquality_method == "ml" && !config.autoquality_ml_fallback {
            return Err(ImgproxyConfigError(
                "IMGPROXY_AUTOQUALITY_METHOD=ml requires a configured ML model; set IMGPROXY_AUTOQUALITY_ML_FALLBACK=true to opt into the DSSIM fallback".to_string(),
            ));
        }
        if !matches!(
            config.object_detection_net_type.as_str(),
            "auto" | "yolov8" | "yolov8n" | "yolov8s" | "yolov8m" | "yolov8l" | "yolov8x"
        ) {
            return Err(ImgproxyConfigError(format!(
                "Unsupported IMGPROXY_OBJECT_DETECTION_NET_TYPE: {} (expected auto, yolov8, yolov8n, yolov8s, yolov8m, yolov8l, or yolov8x)",
                config.object_detection_net_type
            )));
        }
        if !matches!(
            config.classification_net_type.as_str(),
            "auto"
                | "resnet"
                | "resnet18"
                | "resnet34"
                | "resnet50"
                | "resnet101"
                | "resnet152"
                | "convnext"
                | "convnext-atto"
                | "convnext-femto"
                | "convnext-pico"
                | "convnext-nano"
                | "convnext-tiny"
                | "convnext-small"
                | "convnext-base"
                | "convnext-large"
                | "convnext-xlarge"
                | "convnext-huge"
        ) {
            return Err(ImgproxyConfigError(format!(
                "Unsupported IMGPROXY_CLASSIFICATION_NET_TYPE: {}",
                config.classification_net_type
            )));
        }
        if !matches!(
            config.object_detection_normalization.as_str(),
            "none" | "half" | "full" | "imagenet"
        ) {
            return Err(ImgproxyConfigError(format!(
                "Unsupported IMGPROXY_OBJECT_DETECTION_NORMALIZATION: {}",
                config.object_detection_normalization
            )));
        }
        if !matches!(config.object_detection_layout.as_str(), "nhwc" | "nchw") {
            return Err(ImgproxyConfigError(format!(
                "Unsupported IMGPROXY_OBJECT_DETECTION_LAYOUT: {}",
                config.object_detection_layout
            )));
        }
        if !matches!(
            config.object_detection_output_schema.as_str(),
            "auto" | "flat" | "matrix" | "yolox-raw"
        ) {
            return Err(ImgproxyConfigError(format!(
                "Unsupported IMGPROXY_OBJECT_DETECTION_OUTPUT_SCHEMA: {}",
                config.object_detection_output_schema
            )));
        }
        if !matches!(
            config.classification_output_type.as_str(),
            "auto" | "logits" | "probabilities" | "pairs"
        ) {
            return Err(ImgproxyConfigError(format!(
                "Unsupported IMGPROXY_CLASSIFICATION_OUTPUT_TYPE: {}",
                config.classification_output_type
            )));
        }
        if !matches!(
            config.classification_normalization.as_str(),
            "none" | "half" | "full" | "imagenet"
        ) {
            return Err(ImgproxyConfigError(format!(
                "Unsupported IMGPROXY_CLASSIFICATION_NORMALIZATION: {}",
                config.classification_normalization
            )));
        }
        if !matches!(config.classification_layout.as_str(), "nhwc" | "nchw") {
            return Err(ImgproxyConfigError(format!(
                "Unsupported IMGPROXY_CLASSIFICATION_LAYOUT: {}",
                config.classification_layout
            )));
        }
        Ok(config)
    }
}

impl ImgproxyConfig {
    pub fn object_detection_ready(&self) -> bool {
        cfg!(feature = "candle")
            && self.enable_candle
            && !self.object_detection_model_path.is_empty()
    }

    pub fn classification_ready(&self) -> bool {
        cfg!(feature = "candle") && self.enable_candle && !self.classification_model_path.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::{resolve_media_tool_path_with_dir, ImgproxyConfig};

    #[test]
    fn resolves_bundled_media_tool_unless_explicit_override_is_set() {
        let dir = tempfile::tempdir().expect("create temp dir");
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).expect("create bin dir");
        let bundled_ffmpeg = bin_dir.join("ffmpeg");
        std::fs::write(&bundled_ffmpeg, b"stub").expect("write stub ffmpeg");

        let bundle_str = dir.path().to_string_lossy().to_string();
        assert_eq!(
            resolve_media_tool_path_with_dir(None, "ffmpeg", &bundle_str, "bin/ffmpeg"),
            bundled_ffmpeg.to_string_lossy()
        );
        assert_eq!(
            resolve_media_tool_path_with_dir(
                Some("/custom/bin/ffmpeg"),
                "ffmpeg",
                &bundle_str,
                "bin/ffmpeg"
            ),
            "/custom/bin/ffmpeg"
        );
        assert_eq!(
            resolve_media_tool_path_with_dir(None, "ffprobe", &bundle_str, "bin/ffprobe"),
            "ffprobe"
        );
    }
    #[test]
    fn default_candle_preprocess_and_confidence_match_env_defaults() {
        let default = ImgproxyConfig::default();
        assert_eq!(default.object_detection_net_type, "yolov8");
        assert_eq!(default.object_detection_confidence, 0.2);
        assert_eq!(default.object_detection_normalization, "half");
        assert_eq!(default.object_detection_layout, "nchw");
        assert!(!default.object_detection_letterbox);
        assert_eq!(default.object_detection_output_schema, "auto");
        assert_eq!(default.classification_net_type, "auto");
        assert_eq!(default.classification_normalization, "imagenet");
        assert_eq!(default.classification_layout, "nchw");
        assert_eq!(default.classification_output_type, "auto");
        assert_eq!(default.autoquality_dssim_max_dimension, 1024);
    }

    #[test]
    fn candle_requires_explicit_enable_even_with_model_paths() {
        let keys = [
            "IMGPROXY_OBJECT_DETECTION_NET",
            "IMGPROXY_CLASSIFICATION_NET",
            "IMGPROXY_ENABLE_CANDLE",
        ];
        for key in keys {
            std::env::remove_var(key);
        }
        std::env::set_var("IMGPROXY_OBJECT_DETECTION_NET", "/tmp/model.safetensors");
        std::env::set_var("IMGPROXY_CLASSIFICATION_NET", "/tmp/classifier.safetensors");
        let disabled = ImgproxyConfig::from_env().expect("config");
        assert!(!disabled.enable_candle);
        assert!(!disabled.object_detection_ready());
        assert!(!disabled.classification_ready());

        std::env::set_var("IMGPROXY_ENABLE_CANDLE", "1");
        let enabled = ImgproxyConfig::from_env().expect("config");
        assert!(enabled.enable_candle);
        assert!(enabled.object_detection_ready() == cfg!(feature = "candle"));
        assert!(enabled.classification_ready() == cfg!(feature = "candle"));

        std::env::set_var("IMGPROXY_ENABLE_CANDLE", "0");
        let overridden = ImgproxyConfig::from_env().expect("config");
        assert!(!overridden.enable_candle);

        for key in keys {
            std::env::remove_var(key);
        }
    }
}
