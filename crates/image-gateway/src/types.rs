use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TargetFormat {
    Avif,
    Webp,
    Jpeg,
    Png,
    Gif,
    Bmp,
    Tiff,
    Ico,
    Heic,
    Jxl,
}

impl TargetFormat {
    pub fn supports_lossy_quality(self) -> bool {
        matches!(
            self,
            Self::Jpeg | Self::Webp | Self::Avif | Self::Heic | Self::Jxl
        )
    }

    pub fn from_str_normalized(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "avif" => Some(Self::Avif),
            "webp" => Some(Self::Webp),
            "jpeg" | "jpg" => Some(Self::Jpeg),
            "png" => Some(Self::Png),
            "gif" => Some(Self::Gif),
            "bmp" => Some(Self::Bmp),
            "tiff" | "tif" => Some(Self::Tiff),
            "ico" => Some(Self::Ico),
            "heic" | "heif" => Some(Self::Heic),
            "jxl" => Some(Self::Jxl),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Avif => "avif",
            Self::Webp => "webp",
            Self::Jpeg => "jpeg",
            Self::Png => "png",
            Self::Gif => "gif",
            Self::Bmp => "bmp",
            Self::Tiff => "tiff",
            Self::Ico => "ico",
            Self::Heic => "heic",
            Self::Jxl => "jxl",
        }
    }

    pub fn content_type(self) -> &'static str {
        match self {
            Self::Avif => "image/avif",
            Self::Webp => "image/webp",
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Gif => "image/gif",
            Self::Bmp => "image/bmp",
            Self::Tiff => "image/tiff",
            Self::Ico => "image/x-icon",
            Self::Heic => "image/heic",
            Self::Jxl => "image/jxl",
        }
    }

    pub fn supports_alpha(self) -> bool {
        matches!(
            self,
            Self::Png | Self::Webp | Self::Avif | Self::Gif | Self::Tiff | Self::Ico | Self::Heic
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ResizeType {
    Fit,
    Fill,
    FillDown,
    Force,
    Auto,
    Smart,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResizeFilter {
    Nearest,
    Linear,
    Cubic,
    Lanczos2,
    Lanczos3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GravityType {
    No,
    So,
    Ea,
    We,
    Noea,
    Nowe,
    Soea,
    Sowe,
    Ce,
    Sm,
    Fp,
    Obj,
    Objw,
    Re,
    Ch,
}

impl GravityType {
    pub fn from_str_code(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "no" => Some(Self::No),
            "so" => Some(Self::So),
            "ea" => Some(Self::Ea),
            "we" => Some(Self::We),
            "noea" => Some(Self::Noea),
            "nowe" => Some(Self::Nowe),
            "soea" => Some(Self::Soea),
            "sowe" => Some(Self::Sowe),
            "ce" => Some(Self::Ce),
            "sm" => Some(Self::Sm),
            "fp" => Some(Self::Fp),
            "obj" => Some(Self::Obj),
            "objw" => Some(Self::Objw),
            "re" => Some(Self::Re),
            "ch" => Some(Self::Ch),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Gravity {
    pub kind: GravityType,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub classes: Vec<String>,
    pub weights: Vec<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CropOptions {
    pub width: f64,
    pub height: f64,
    pub gravity: Option<Gravity>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TrimOptions {
    pub threshold: f64,
    pub color: Option<String>,
    pub equal_horizontal: bool,
    pub equal_vertical: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PaddingOptions {
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
    pub left: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MonochromeOptions {
    pub intensity: f64,
    pub color: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DuotoneOptions {
    pub intensity: f64,
    pub dark: String,
    pub light: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ColorizeOptions {
    pub opacity: f64,
    pub color: String,
    pub keep_alpha: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GradientOptions {
    pub opacity: f64,
    pub color: String,
    pub direction: f64,
    pub start: f64,
    pub stop: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BlurArea {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ProgressiveBlurOptions {
    pub sigma: f64,
    pub direction: f64,
    pub start: f64,
    pub stop: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct UnsharpMaskingOptions {
    pub mode: Option<String>,
    pub weight: f64,
    pub divider: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AutoQualityOptions {
    pub method: String,
    pub target: f64,
    pub min: f64,
    pub max: f64,
    pub allowed_error: f64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct JpegOptions {
    pub progressive: bool,
    pub no_subsample: bool,
    pub trellis_quant: bool,
    pub overshoot_deringing: bool,
    pub optimize_scans: bool,
    pub quant_table: i32,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PngOptions {
    pub interlaced: bool,
    pub quantize: bool,
    pub quantization_colors: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WebpOptions {
    pub mode: Option<String>,
    pub compression: Option<i32>,
    pub smart_subsample: bool,
    pub preset: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AvifOptions {
    pub subsample: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BlurDetectionsOptions {
    pub sigma: f64,
    pub classes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DrawDetectionsOptions {
    pub enabled: bool,
    pub classes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CropObjectsOptions {
    pub scale_factor: f64,
    pub classes: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VideoThumbnailTileOptions {
    pub step: f64,
    pub columns: u32,
    pub rows: u32,
    pub tile_width: u32,
    pub tile_height: u32,
    pub extend_tile: bool,
    pub trim: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VideoThumbnailAnimationOptions {
    pub step: f64,
    pub delay_ms: u32,
    pub frames: u32,
    pub frame_width: u32,
    pub frame_height: u32,
    pub extend_frame: bool,
    pub trim: bool,
    pub fill: bool,
    pub focus_x: f64,
    pub focus_y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatermarkAnchor {
    Start,
    Center,
    End,
    Pixels(i32),
}

#[derive(Debug, Clone)]
pub struct TransformOptions {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fit_in: bool,
    pub stretch: bool,
    pub smart: bool,
    pub flip_horizontal: bool,
    pub flip_vertical: bool,
    pub format: Option<TargetFormat>,
    pub quality: u8,
    pub quality_explicit: Option<u8>,
    pub blur_sigma: Option<f64>,
    pub sharpen_sigma: Option<f64>,
    pub contrast: Option<f64>,
    pub brightness: Option<i32>,
    pub grayscale: bool,
    pub invert: bool,
    pub rotate_deg: Option<i32>,
    pub is_meta: bool,
    pub watermark_text: Option<String>,
    pub watermark_x: WatermarkAnchor,
    pub watermark_y: WatermarkAnchor,
    pub watermark_opacity: f64,
    pub watermark_color: String,
    pub watermark_font_size: u32,
    pub watermark_image_width: Option<u32>,
    pub watermark_image_height: Option<u32>,
    pub resize_type: Option<ResizeType>,
    pub resize_filter: Option<ResizeFilter>,
    pub enlarge: Option<bool>,
    pub extend: bool,
    pub extend_aspect_ratio: bool,
    pub extend_gravity: Option<Gravity>,
    pub gravity: Option<Gravity>,
    pub crop: Option<CropOptions>,
    pub crop_aspect_ratio: Option<f64>,
    pub objects_position: Option<Gravity>,
    pub trim: Option<TrimOptions>,
    pub padding: Option<PaddingOptions>,
    pub background: Option<String>,
    pub background_alpha: Option<f64>,
    pub min_width: Option<u32>,
    pub min_height: Option<u32>,
    pub zoom: Option<f64>,
    pub dpr: Option<f64>,
    pub saturation: Option<f64>,
    pub gamma: Option<f64>,
    pub hue_rotate_deg: Option<f64>,
    pub png_bit_depth: Option<u8>,
    pub video_second: Option<f64>,
    pub pixelate_size: Option<f64>,
    pub monochrome: Option<MonochromeOptions>,
    pub duotone: Option<DuotoneOptions>,
    pub colorize: Option<ColorizeOptions>,
    pub gradient: Option<GradientOptions>,
    pub blur_areas: Vec<BlurArea>,
    pub progressive_blur: Option<ProgressiveBlurOptions>,
    pub unsharp_masking: Option<UnsharpMaskingOptions>,
    pub watermark_image: Option<Vec<u8>>,
    pub watermark_position: Option<GravityType>,
    pub watermark_offset_x: Option<f64>,
    pub watermark_offset_y: Option<f64>,
    pub watermark_scale: Option<f64>,
    pub watermark_rotate: Option<f64>,
    pub watermark_shadow: Option<f64>,
    pub watermark_width: Option<u32>,
    pub watermark_height: Option<u32>,
    pub auto_rotate: Option<bool>,
    pub auto_quality: Option<AutoQualityOptions>,
    pub autoquality_dssim_max_dimension: u32,
    pub max_bytes: Option<usize>,
    pub format_quality: HashMap<TargetFormat, u8>,
    pub jpeg_options: Option<JpegOptions>,
    pub png_options: Option<PngOptions>,
    pub webp_options: Option<WebpOptions>,
    pub avif_options: Option<AvifOptions>,
    pub svg_style: Option<String>,
    pub skip_processing: bool,
    pub best_format: bool,
    pub max_source_pixels: Option<u64>,
    pub max_result_dimension: Option<u32>,
    pub strip_color_profile: Option<bool>,
    pub color_profile: Option<String>,
    pub strip_metadata: Option<bool>,
    pub keep_copyright: bool,
    pub page: u32,
    pub pages: Option<u32>,
    pub pdf_dpi: Option<u32>,
    pub disable_animation: bool,
    pub max_animation_frames: u32,
    pub max_animation_frame_resolution: f64,
    pub keep_c2pa: bool,
    pub object_detection_model_path: Option<String>,
    pub candle_threads: Option<usize>,
    pub object_detection_confidence: Option<f32>,
    pub watermark_font_path: Option<String>,
    pub watermark_is_markup: bool,
    pub blur_detections: Option<BlurDetectionsOptions>,
    pub draw_detections: Option<DrawDetectionsOptions>,
    pub zoom_y: Option<f64>,
    pub crop_aspect_ratio_enlarge: bool,
    pub crop_objects: Option<CropObjectsOptions>,
    pub enforce_thumbnail: bool,
    pub preserve_hdr: bool,
    pub dpi: Option<u32>,
    pub object_detection_net_type: String,
    pub object_detection_net_size: u32,
    pub object_detection_nms_threshold: f32,
    pub object_detection_swap_rb: bool,
    pub object_detection_normalization: String,
    pub object_detection_layout: String,
    pub object_detection_letterbox: bool,
    pub object_detection_output_schema: String,
    pub object_detection_fallback_to_smart_crop: bool,
    pub object_class_names: Vec<String>,
    pub object_class_weights: Vec<f64>,
    pub classification_model_path: Option<String>,
    pub classification_net_type: String,
    pub classification_net_size: u32,
    pub classification_threshold: f32,
    pub classification_normalization: String,
    pub classification_layout: String,
    pub classification_output_type: String,
    pub classification_class_names: Vec<String>,
    pub jxl_encoder_path: String,
}

impl Default for TransformOptions {
    fn default() -> Self {
        Self {
            width: None,
            height: None,
            fit_in: false,
            stretch: false,
            smart: false,
            flip_horizontal: false,
            flip_vertical: false,
            format: None,
            quality: 80,
            quality_explicit: None,
            blur_sigma: None,
            sharpen_sigma: None,
            contrast: None,
            brightness: None,
            grayscale: false,
            invert: false,
            rotate_deg: None,
            is_meta: false,
            watermark_text: None,
            watermark_x: WatermarkAnchor::Center,
            watermark_y: WatermarkAnchor::End,
            watermark_opacity: 0.3,
            watermark_color: "#ffffff".to_string(),
            watermark_font_size: 14,
            watermark_image_width: None,
            watermark_image_height: None,
            resize_type: None,
            resize_filter: None,
            enlarge: None,
            extend: false,
            extend_aspect_ratio: false,
            extend_gravity: None,
            gravity: None,
            crop: None,
            crop_aspect_ratio: None,
            objects_position: None,
            trim: None,
            padding: None,
            background: None,
            background_alpha: None,
            min_width: None,
            min_height: None,
            zoom: None,
            dpr: None,
            saturation: None,
            gamma: None,
            hue_rotate_deg: None,
            png_bit_depth: None,
            video_second: None,
            pixelate_size: None,
            monochrome: None,
            duotone: None,
            colorize: None,
            gradient: None,
            blur_areas: Vec::new(),
            progressive_blur: None,
            unsharp_masking: None,
            watermark_image: None,
            watermark_position: None,
            watermark_offset_x: None,
            watermark_offset_y: None,
            watermark_scale: None,
            watermark_rotate: None,
            watermark_shadow: None,
            watermark_width: None,
            watermark_height: None,
            auto_rotate: None,
            auto_quality: None,
            autoquality_dssim_max_dimension: crate::dssim::DEFAULT_MAX_DIMENSION,
            max_bytes: None,
            format_quality: HashMap::new(),
            jpeg_options: None,
            png_options: None,
            webp_options: None,
            avif_options: None,
            svg_style: None,
            skip_processing: false,
            best_format: false,
            max_source_pixels: None,
            max_result_dimension: None,
            strip_color_profile: None,
            color_profile: None,
            strip_metadata: None,
            keep_copyright: false,
            page: 0,
            pages: None,
            pdf_dpi: None,
            disable_animation: false,
            max_animation_frames: 0,
            max_animation_frame_resolution: 0.0,
            keep_c2pa: false,
            object_detection_model_path: None,
            candle_threads: None,
            object_detection_confidence: None,
            watermark_font_path: None,
            watermark_is_markup: false,
            blur_detections: None,
            draw_detections: None,
            zoom_y: None,
            crop_aspect_ratio_enlarge: false,
            crop_objects: None,
            enforce_thumbnail: false,
            preserve_hdr: false,
            dpi: None,
            object_detection_net_type: "yolov8".to_string(),
            object_detection_net_size: 416,
            object_detection_nms_threshold: 0.4,
            object_detection_swap_rb: false,
            object_detection_normalization: "half".to_string(),
            object_detection_layout: "nchw".to_string(),
            object_detection_letterbox: false,
            object_detection_output_schema: "auto".to_string(),
            object_detection_fallback_to_smart_crop: true,
            object_class_names: Vec::new(),
            object_class_weights: Vec::new(),
            classification_model_path: None,
            classification_net_type: "auto".to_string(),
            classification_net_size: 224,
            classification_threshold: 0.5,
            classification_normalization: "imagenet".to_string(),
            classification_layout: "nchw".to_string(),
            classification_output_type: "auto".to_string(),
            classification_class_names: Vec::new(),
            jxl_encoder_path: "cjxl".to_string(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ProcessedImage {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceKind {
    Plain,
    Base64,
    Enc,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceRef {
    pub kind: SourceKind,
    pub value: String,
    pub extension: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct InfoOptions {
    pub size: bool,
    pub format: bool,
    pub dimensions: bool,
    pub exif: bool,
    pub exif_canonical_names: bool,
    pub iptc: bool,
    pub xmp: bool,
    pub video_meta: bool,
    pub detect_objects: bool,
    pub classify: bool,
    pub classify_top_k: u32,
    pub classify_classes: Vec<String>,
    pub colorspace: bool,
    pub bands: bool,
    pub sample_format: bool,
    pub pages_number: bool,
    pub alpha: bool,
    pub alpha_check_transparency: bool,
    pub crop: Option<CropOptions>,
    pub objects_position: Option<Gravity>,
    pub palette: Option<u32>,
    pub average: bool,
    pub average_ignore_transparent: bool,
    pub dominant_colors: bool,
    pub dominant_build_missed: bool,
    pub blurhash: Option<(u32, u32)>,
    pub thumb_hash: bool,
    pub perceptual_hash: bool,
    pub calc_hashsums: Vec<String>,
    pub page: u32,
    pub video_thumbnail_second: Option<f64>,
    pub video_thumbnail_keyframes: Option<bool>,
    pub cachebuster: Option<String>,
    pub expires: Option<i64>,
    pub hashsum: Option<Hashsum>,
    pub max_src_resolution: Option<f64>,
    pub max_src_file_size: Option<usize>,
}

impl Default for InfoOptions {
    fn default() -> Self {
        Self {
            size: true,
            format: true,
            dimensions: true,
            exif: true,
            exif_canonical_names: false,
            iptc: false,
            xmp: false,
            video_meta: false,
            detect_objects: false,
            classify: false,
            classify_top_k: 0,
            classify_classes: Vec::new(),
            colorspace: true,
            bands: false,
            sample_format: false,
            pages_number: false,
            alpha: false,
            alpha_check_transparency: false,
            crop: None,
            objects_position: None,
            palette: None,
            average: false,
            average_ignore_transparent: true,
            dominant_colors: false,
            dominant_build_missed: false,
            blurhash: None,
            thumb_hash: false,
            perceptual_hash: false,
            calc_hashsums: Vec::new(),
            page: 0,
            video_thumbnail_second: None,
            video_thumbnail_keyframes: None,
            cachebuster: None,
            expires: None,
            hashsum: None,
            max_src_resolution: None,
            max_src_file_size: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hashsum {
    pub kind: String,
    pub hash: String,
}

#[derive(Debug, Clone)]
pub struct ImgproxyRequest {
    pub transform: TransformOptions,
    pub chained_pipelines: Vec<ImgproxyRequest>,
    pub source: SourceRef,
    pub extension: Option<String>,
    pub info: bool,
    pub info_options: InfoOptions,
    pub best_format: bool,
    pub expires: Option<i64>,
    pub filename: Option<String>,
    pub return_attachment: bool,
    pub raw: bool,
    pub skip_processing: Vec<TargetFormat>,
    pub hashsum: Option<Hashsum>,
    pub max_src_resolution: f64,
    pub max_src_file_size: usize,
    pub max_result_dimension: u32,
    pub max_animation_frames: u32,
    pub max_animation_frame_resolution: f64,
    pub fallback_image_url: Option<String>,
    pub watermark_url: Option<String>,
    pub watermark_requested: bool,
    pub cachebuster: Option<String>,
    pub video_thumbnail_second: Option<f64>,
    pub video_thumbnail_keyframes: bool,
    pub video_thumbnail_tile: Option<VideoThumbnailTileOptions>,
    pub video_thumbnail_animation: Option<VideoThumbnailAnimationOptions>,
    pub page: u32,
    pub pdf_dpi: u32,
    pub bypass_cache: bool,
    pub cache_tags: Vec<String>,
    pub cache_key: Option<String>,
}
