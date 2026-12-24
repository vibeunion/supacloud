//! Rust media core used by the optional native acceleration path.
//!
//! The default build deliberately contains only the raster pipeline and pixel
//! operators. Heavy media runtimes are feature-gated so the Bun service
//! remains a single-file deployment by default:
//! `pdf`, `candle`, `c2pa`, `icc`, and `napi`.

use image::codecs::avif::AvifEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageEncoder, ImageFormat, ImageReader};
use serde::Serialize;
use std::io::Cursor;

#[cfg(feature = "c2pa")]
pub mod c2pa;
#[cfg(feature = "candle")]
pub mod candle;
#[cfg(feature = "candle")]
mod candle_models;
#[cfg(feature = "icc")]
pub mod icc;
#[cfg(feature = "pdf")]
pub mod pdf;
pub mod pixels;

pub const MAX_IMAGE_WIDTH: u32 = 10_000;
pub const MAX_IMAGE_HEIGHT: u32 = 10_000;
pub const MAX_IMAGE_PIXELS: u64 = 50_000_000;
pub const MAX_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum ImageCoreError {
    #[error("image payload exceeds {0} bytes")]
    PayloadTooLarge(usize),
    #[error("image decode failed: {0}")]
    Decode(String),
    #[error("image dimensions {0}x{1} exceed the configured limit")]
    DimensionsTooLarge(u32, u32),
    #[error("image encode failed: {0}")]
    Encode(String),
    #[error("unsupported output format: {0}")]
    UnsupportedFormat(String),
}

#[derive(Debug, Clone, Serialize)]
pub struct ImageCoreCapabilities {
    pub raster: bool,
    pub napi: bool,
    pub pdf: bool,
    pub candle: bool,
    pub c2pa: bool,
    pub icc: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct RasterOptions {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub quality: u8,
}

pub fn capabilities() -> ImageCoreCapabilities {
    ImageCoreCapabilities {
        raster: true,
        napi: cfg!(feature = "napi"),
        pdf: cfg!(feature = "pdf"),
        candle: cfg!(feature = "candle"),
        c2pa: cfg!(feature = "c2pa"),
        icc: cfg!(feature = "icc"),
    }
}

pub fn process_raster(
    input: &[u8],
    format: &str,
    options: RasterOptions,
) -> Result<Vec<u8>, ImageCoreError> {
    if input.len() > MAX_PAYLOAD_BYTES {
        return Err(ImageCoreError::PayloadTooLarge(MAX_PAYLOAD_BYTES));
    }
    let reader = ImageReader::new(Cursor::new(input))
        .with_guessed_format()
        .map_err(|error| ImageCoreError::Decode(error.to_string()))?;
    let image = reader
        .decode()
        .map_err(|error| ImageCoreError::Decode(error.to_string()))?;
    validate_dimensions(&image)?;
    let transformed = resize(image, options.width, options.height);
    encode(&transformed, format, options.quality)
}

fn validate_dimensions(image: &DynamicImage) -> Result<(), ImageCoreError> {
    let (width, height) = image.dimensions();
    if width > MAX_IMAGE_WIDTH
        || height > MAX_IMAGE_HEIGHT
        || (width as u64) * (height as u64) > MAX_IMAGE_PIXELS
    {
        return Err(ImageCoreError::DimensionsTooLarge(width, height));
    }
    Ok(())
}

fn resize(image: DynamicImage, width: Option<u32>, height: Option<u32>) -> DynamicImage {
    match (
        width.filter(|value| *value > 0),
        height.filter(|value| *value > 0),
    ) {
        (Some(width), Some(height)) => image.resize_to_fill(width, height, FilterType::Lanczos3),
        (Some(width), None) => image.resize(width, u32::MAX, FilterType::Lanczos3),
        (None, Some(height)) => image.resize(u32::MAX, height, FilterType::Lanczos3),
        (None, None) => image,
    }
}

fn encode(image: &DynamicImage, format: &str, quality: u8) -> Result<Vec<u8>, ImageCoreError> {
    let normalized = format.to_ascii_lowercase();
    let mut output = Cursor::new(Vec::new());
    match normalized.as_str() {
        "jpg" | "jpeg" => JpegEncoder::new_with_quality(&mut output, quality.clamp(1, 100))
            .write_image(
                image.to_rgb8().as_raw(),
                image.width(),
                image.height(),
                image::ExtendedColorType::Rgb8,
            ),
        "avif" => AvifEncoder::new_with_speed_quality(&mut output, 6, quality.clamp(1, 100))
            .write_image(
                image.to_rgba8().as_raw(),
                image.width(),
                image.height(),
                image::ExtendedColorType::Rgba8,
            ),
        "png" => image.write_to(&mut output, ImageFormat::Png),
        "webp" => image.write_to(&mut output, ImageFormat::WebP),
        "bmp" => image.write_to(&mut output, ImageFormat::Bmp),
        "tiff" => image.write_to(&mut output, ImageFormat::Tiff),
        "gif" => image.write_to(&mut output, ImageFormat::Gif),
        "ico" => image.write_to(&mut output, ImageFormat::Ico),
        _ => return Err(ImageCoreError::UnsupportedFormat(format.to_string())),
    }
    .map_err(|error| ImageCoreError::Encode(error.to_string()))?;
    Ok(output.into_inner())
}

#[derive(Debug, Serialize)]
struct OptionalFeatureStatus<'a> {
    name: &'a str,
    enabled: bool,
    owner: &'a str,
}

pub fn optional_feature_status() -> Vec<serde_json::Value> {
    [
        OptionalFeatureStatus {
            name: "pdf",
            enabled: cfg!(feature = "pdf"),
            owner: if cfg!(feature = "pdfium") {
                "hayro + pdfium adapter"
            } else {
                "hayro pure-Rust adapter"
            },
        },
        OptionalFeatureStatus {
            name: "candle",
            enabled: cfg!(feature = "candle"),
            owner: "candle pure-Rust safetensors adapter",
        },
        OptionalFeatureStatus {
            name: "c2pa",
            enabled: cfg!(feature = "c2pa"),
            owner: "c2pa JUMBF adapter",
        },
        OptionalFeatureStatus {
            name: "icc",
            enabled: cfg!(feature = "icc"),
            owner: "moxcms adapter",
        },
    ]
    .into_iter()
    .map(|status| serde_json::to_value(status).expect("feature status is serializable"))
    .collect()
}

#[cfg(feature = "napi")]
#[allow(dead_code)]
mod napi_exports {
    use super::pixels::{
        apply_pixel_pipeline, blend_progressive_blur, create_shadow_rgba, dominant_colors_rgba,
        pad_or_extend_rgba, smart_crop_rect_rgba, trim_bounds, PixelFilterPipeline, RgbaColor,
        TrimParams,
    };
    use super::{capabilities, optional_feature_status, process_raster, RasterOptions};
    use napi::bindgen_prelude::{AsyncTask, Buffer, Env, Error, Result, Task};
    use napi_derive::napi;

    fn map_err(error: impl std::fmt::Display) -> Error {
        Error::from_reason(error.to_string())
    }

    pub struct RasterTask {
        input: Vec<u8>,
        format: String,
        options: RasterOptions,
    }

    impl Task for RasterTask {
        type Output = Vec<u8>;
        type JsValue = Buffer;

        fn compute(&mut self) -> Result<Self::Output> {
            process_raster(&self.input, &self.format, self.options).map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(Buffer::from(output))
        }
    }

    pub struct PixelPipelineTask {
        rgba: Vec<u8>,
        width: u32,
        height: u32,
        pipeline: PixelFilterPipeline,
    }

    impl Task for PixelPipelineTask {
        type Output = Vec<u8>;
        type JsValue = Buffer;

        fn compute(&mut self) -> Result<Self::Output> {
            apply_pixel_pipeline(&self.rgba, self.width, self.height, &self.pipeline)
                .map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(Buffer::from(output))
        }
    }

    pub struct ProgressiveBlurTask {
        orig: Vec<u8>,
        blurred: Vec<u8>,
        width: u32,
        height: u32,
        direction: f64,
        start: f64,
        stop: f64,
    }

    impl Task for ProgressiveBlurTask {
        type Output = Vec<u8>;
        type JsValue = Buffer;

        fn compute(&mut self) -> Result<Self::Output> {
            blend_progressive_blur(
                &self.orig,
                &self.blurred,
                self.width,
                self.height,
                self.direction,
                self.start,
                self.stop,
            )
            .map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(Buffer::from(output))
        }
    }

    pub struct TrimBoundsTask {
        rgba: Vec<u8>,
        width: u32,
        height: u32,
        params: TrimParams,
    }

    impl Task for TrimBoundsTask {
        type Output = String;
        type JsValue = String;

        fn compute(&mut self) -> Result<Self::Output> {
            let rect =
                trim_bounds(&self.rgba, self.width, self.height, &self.params).map_err(map_err)?;
            serde_json::to_string(&rect).map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(output)
        }
    }

    pub struct PadOrExtendTask {
        rgba: Vec<u8>,
        width: u32,
        height: u32,
        target_width: u32,
        target_height: u32,
        offset_x: i32,
        offset_y: i32,
        bg: RgbaColor,
    }

    impl Task for PadOrExtendTask {
        type Output = Vec<u8>;
        type JsValue = Buffer;

        fn compute(&mut self) -> Result<Self::Output> {
            pad_or_extend_rgba(
                &self.rgba,
                self.width,
                self.height,
                self.target_width,
                self.target_height,
                self.offset_x,
                self.offset_y,
                self.bg,
            )
            .map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(Buffer::from(output))
        }
    }

    pub struct SmartCropTask {
        small_rgba: Vec<u8>,
        small_width: u32,
        small_height: u32,
        original_width: u32,
        original_height: u32,
        target_width: u32,
        target_height: u32,
    }

    impl Task for SmartCropTask {
        type Output = String;
        type JsValue = String;

        fn compute(&mut self) -> Result<Self::Output> {
            let rect = smart_crop_rect_rgba(
                &self.small_rgba,
                self.small_width,
                self.small_height,
                self.original_width,
                self.original_height,
                self.target_width,
                self.target_height,
            )
            .map_err(map_err)?;
            serde_json::to_string(&rect).map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(output)
        }
    }

    pub struct DominantColorsTask {
        rgba: Vec<u8>,
    }

    impl Task for DominantColorsTask {
        type Output = String;
        type JsValue = String;

        fn compute(&mut self) -> Result<Self::Output> {
            let colors = dominant_colors_rgba(&self.rgba);
            serde_json::to_string(&colors).map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(output)
        }
    }

    pub struct ShadowRgbaTask {
        rgba: Vec<u8>,
        opacity: f64,
    }

    impl Task for ShadowRgbaTask {
        type Output = Vec<u8>;
        type JsValue = Buffer;

        fn compute(&mut self) -> Result<Self::Output> {
            Ok(create_shadow_rgba(&self.rgba, self.opacity))
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(Buffer::from(output))
        }
    }

    #[napi]
    pub fn capability_report() -> Result<String> {
        serde_json::to_string(&serde_json::json!({
            "capabilities": capabilities(),
            "optional_features": optional_feature_status(),
        }))
        .map_err(map_err)
    }

    #[napi]
    pub fn process_raster_buffer(
        input: Buffer,
        format: String,
        width: Option<u32>,
        height: Option<u32>,
        quality: Option<u8>,
    ) -> Result<Buffer> {
        process_raster(
            input.as_ref(),
            &format,
            RasterOptions {
                width,
                height,
                quality: quality.unwrap_or(80),
            },
        )
        .map(Buffer::from)
        .map_err(map_err)
    }

    #[napi]
    pub fn process_raster_buffer_async(
        input: Buffer,
        format: String,
        width: Option<u32>,
        height: Option<u32>,
        quality: Option<u8>,
    ) -> AsyncTask<RasterTask> {
        AsyncTask::new(RasterTask {
            input: input.to_vec(),
            format,
            options: RasterOptions {
                width,
                height,
                quality: quality.unwrap_or(80),
            },
        })
    }

    #[napi]
    pub fn apply_pixel_pipeline_sync(
        rgba: Buffer,
        width: u32,
        height: u32,
        pipeline_json: String,
    ) -> Result<Buffer> {
        let pipeline: PixelFilterPipeline =
            serde_json::from_str(&pipeline_json).map_err(map_err)?;
        apply_pixel_pipeline(rgba.as_ref(), width, height, &pipeline)
            .map(Buffer::from)
            .map_err(map_err)
    }

    #[napi]
    pub fn apply_pixel_pipeline_async(
        rgba: Buffer,
        width: u32,
        height: u32,
        pipeline_json: String,
    ) -> Result<AsyncTask<PixelPipelineTask>> {
        let pipeline: PixelFilterPipeline =
            serde_json::from_str(&pipeline_json).map_err(map_err)?;
        Ok(AsyncTask::new(PixelPipelineTask {
            rgba: rgba.to_vec(),
            width,
            height,
            pipeline,
        }))
    }

    #[napi]
    pub fn blend_progressive_blur_async(
        orig: Buffer,
        blurred: Buffer,
        width: u32,
        height: u32,
        direction: f64,
        start: f64,
        stop: f64,
    ) -> AsyncTask<ProgressiveBlurTask> {
        AsyncTask::new(ProgressiveBlurTask {
            orig: orig.to_vec(),
            blurred: blurred.to_vec(),
            width,
            height,
            direction,
            start,
            stop,
        })
    }

    #[napi]
    pub fn trim_bounds_async(
        rgba: Buffer,
        width: u32,
        height: u32,
        params_json: String,
    ) -> Result<AsyncTask<TrimBoundsTask>> {
        let params: TrimParams = serde_json::from_str(&params_json).map_err(map_err)?;
        Ok(AsyncTask::new(TrimBoundsTask {
            rgba: rgba.to_vec(),
            width,
            height,
            params,
        }))
    }

    #[napi]
    pub fn pad_or_extend_rgba_async(
        rgba: Buffer,
        width: u32,
        height: u32,
        target_width: u32,
        target_height: u32,
        offset_x: i32,
        offset_y: i32,
        bg_json: String,
    ) -> Result<AsyncTask<PadOrExtendTask>> {
        let bg: RgbaColor = serde_json::from_str(&bg_json).map_err(map_err)?;
        Ok(AsyncTask::new(PadOrExtendTask {
            rgba: rgba.to_vec(),
            width,
            height,
            target_width,
            target_height,
            offset_x,
            offset_y,
            bg,
        }))
    }

    #[napi]
    pub fn smart_crop_rect_async(
        small_rgba: Buffer,
        small_width: u32,
        small_height: u32,
        original_width: u32,
        original_height: u32,
        target_width: u32,
        target_height: u32,
    ) -> AsyncTask<SmartCropTask> {
        AsyncTask::new(SmartCropTask {
            small_rgba: small_rgba.to_vec(),
            small_width,
            small_height,
            original_width,
            original_height,
            target_width,
            target_height,
        })
    }

    #[napi]
    pub fn dominant_colors_async(rgba: Buffer) -> AsyncTask<DominantColorsTask> {
        AsyncTask::new(DominantColorsTask {
            rgba: rgba.to_vec(),
        })
    }

    #[napi]
    pub fn create_shadow_rgba_async(rgba: Buffer, opacity: f64) -> AsyncTask<ShadowRgbaTask> {
        AsyncTask::new(ShadowRgbaTask {
            rgba: rgba.to_vec(),
            opacity,
        })
    }

    #[cfg(feature = "icc")]
    pub struct ConvertIccToSrgbTask {
        rgba: Vec<u8>,
        width: u32,
        height: u32,
        icc_bytes: Vec<u8>,
    }

    #[cfg(feature = "icc")]
    impl Task for ConvertIccToSrgbTask {
        type Output = Vec<u8>;
        type JsValue = Buffer;

        fn compute(&mut self) -> Result<Self::Output> {
            crate::icc::convert_rgba_to_srgb(&self.rgba, self.width, self.height, &self.icc_bytes)
                .map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(Buffer::from(output))
        }
    }

    #[cfg(feature = "icc")]
    pub struct ConvertSrgbToProfileTask {
        rgba: Vec<u8>,
        width: u32,
        height: u32,
        target: String,
    }

    #[cfg(feature = "icc")]
    impl Task for ConvertSrgbToProfileTask {
        type Output = Vec<u8>;
        type JsValue = Buffer;

        fn compute(&mut self) -> Result<Self::Output> {
            crate::icc::convert_srgb_to_named_profile(
                &self.rgba,
                self.width,
                self.height,
                &self.target,
            )
            .map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(Buffer::from(output))
        }
    }

    #[cfg(feature = "icc")]
    #[napi]
    pub fn inspect_icc_profile(input: Buffer) -> Result<Option<String>> {
        match crate::icc::inspect_icc_profile(input.as_ref()) {
            Some(info) => Ok(Some(serde_json::to_string(&info).map_err(map_err)?)),
            None => Ok(None),
        }
    }

    #[cfg(feature = "icc")]
    #[napi]
    pub fn convert_icc_to_srgb_async(
        rgba: Buffer,
        width: u32,
        height: u32,
        source_bytes: Buffer,
    ) -> Result<AsyncTask<ConvertIccToSrgbTask>> {
        let icc_bytes = crate::icc::extract_icc_profile(source_bytes.as_ref())
            .ok_or_else(|| Error::from_reason("source image does not contain an ICC profile"))?;
        Ok(AsyncTask::new(ConvertIccToSrgbTask {
            rgba: rgba.to_vec(),
            width,
            height,
            icc_bytes,
        }))
    }

    #[cfg(feature = "icc")]
    #[napi]
    pub fn convert_srgb_to_profile_async(
        rgba: Buffer,
        width: u32,
        height: u32,
        target_profile: String,
    ) -> AsyncTask<ConvertSrgbToProfileTask> {
        AsyncTask::new(ConvertSrgbToProfileTask {
            rgba: rgba.to_vec(),
            width,
            height,
            target: target_profile,
        })
    }

    #[cfg(feature = "pdf")]
    pub struct InspectPdfTask {
        input: Vec<u8>,
        library_path: Option<String>,
    }

    #[cfg(feature = "pdf")]
    impl Task for InspectPdfTask {
        type Output = String;
        type JsValue = String;

        fn compute(&mut self) -> Result<Self::Output> {
            let meta = crate::pdf::inspect_pdf(&self.input, self.library_path.as_deref())
                .map_err(map_err)?;
            serde_json::to_string(&meta).map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(output)
        }
    }

    #[cfg(feature = "pdf")]
    pub struct RenderPdfPageTask {
        input: Vec<u8>,
        page: u32,
        dpi: u32,
        library_path: Option<String>,
    }

    #[cfg(feature = "pdf")]
    impl Task for RenderPdfPageTask {
        type Output = Vec<u8>;
        type JsValue = Buffer;

        fn compute(&mut self) -> Result<Self::Output> {
            crate::pdf::render_pdf_page_png(
                &self.input,
                self.page,
                self.dpi,
                self.library_path.as_deref(),
            )
            .map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(Buffer::from(output))
        }
    }

    #[cfg(feature = "pdf")]
    #[napi]
    pub fn pdf_native_available(library_path: Option<String>) -> bool {
        crate::pdf::is_pdfium_available(library_path.as_deref())
    }

    #[cfg(feature = "pdf")]
    #[napi]
    pub fn inspect_pdf_async(
        input: Buffer,
        library_path: Option<String>,
    ) -> AsyncTask<InspectPdfTask> {
        AsyncTask::new(InspectPdfTask {
            input: input.to_vec(),
            library_path,
        })
    }

    #[cfg(feature = "pdf")]
    #[napi]
    pub fn render_pdf_page_async(
        input: Buffer,
        page: u32,
        dpi: Option<u32>,
        library_path: Option<String>,
    ) -> AsyncTask<RenderPdfPageTask> {
        AsyncTask::new(RenderPdfPageTask {
            input: input.to_vec(),
            page,
            dpi: dpi.unwrap_or(150),
            library_path,
        })
    }

    #[cfg(feature = "c2pa")]
    #[napi(js_name = "inspectC2pa")]
    pub fn inspect_c2pa(input: Buffer) -> Result<Option<String>> {
        match crate::c2pa::inspect_c2pa(input.as_ref()) {
            Some(summary) => Ok(Some(serde_json::to_string(&summary).map_err(map_err)?)),
            None => Ok(None),
        }
    }

    #[cfg(feature = "c2pa")]
    #[napi(js_name = "extractC2paPayload")]
    pub fn extract_c2pa_payload(input: Buffer) -> Option<Buffer> {
        crate::c2pa::extract_c2pa_payload(input.as_ref()).map(|(_, data)| Buffer::from(data))
    }

    #[cfg(feature = "c2pa")]
    #[napi(js_name = "embedC2paPayload")]
    pub fn embed_c2pa_payload(output: Buffer, format: String, payload: Buffer) -> Result<Buffer> {
        crate::c2pa::embed_c2pa_payload(output.as_ref(), &format, payload.as_ref())
            .map(Buffer::from)
            .map_err(map_err)
    }

    #[cfg(feature = "candle")]
    pub struct CandleDetectTask {
        input: Vec<u8>,
        model_path: String,
        input_width: u32,
        input_height: u32,
        threads: usize,
        confidence_threshold: f32,
    }

    #[cfg(feature = "candle")]
    impl Task for CandleDetectTask {
        type Output = String;
        type JsValue = String;

        fn compute(&mut self) -> Result<Self::Output> {
            let detections = crate::candle::detect(
                &self.input,
                &self.model_path,
                self.input_width,
                self.input_height,
                self.threads,
                self.confidence_threshold,
            )
            .map_err(map_err)?;
            serde_json::to_string(&detections).map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(output)
        }
    }

    #[cfg(feature = "candle")]
    pub struct CandleClassifyTask {
        input: Vec<u8>,
        model_path: String,
        input_width: u32,
        input_height: u32,
        threads: usize,
    }

    #[cfg(feature = "candle")]
    impl Task for CandleClassifyTask {
        type Output = String;
        type JsValue = String;

        fn compute(&mut self) -> Result<Self::Output> {
            let classes = crate::candle::classify(
                &self.input,
                &self.model_path,
                self.input_width,
                self.input_height,
                self.threads,
            )
            .map_err(map_err)?;
            serde_json::to_string(&classes).map_err(map_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
            Ok(output)
        }
    }

    #[cfg(feature = "candle")]
    #[napi]
    pub fn candle_detect_buffer(
        input: Buffer,
        model_path: String,
        input_width: Option<u32>,
        input_height: Option<u32>,
        threads: Option<u32>,
        confidence_threshold: Option<f64>,
    ) -> Result<String> {
        let detections = crate::candle::detect(
            input.as_ref(),
            &model_path,
            input_width.unwrap_or(640),
            input_height.unwrap_or(640),
            threads.unwrap_or(1) as usize,
            confidence_threshold.unwrap_or(0.25) as f32,
        )
        .map_err(map_err)?;
        serde_json::to_string(&detections).map_err(map_err)
    }

    #[cfg(feature = "candle")]
    #[napi]
    pub fn candle_detect_buffer_async(
        input: Buffer,
        model_path: String,
        input_width: Option<u32>,
        input_height: Option<u32>,
        threads: Option<u32>,
        confidence_threshold: Option<f64>,
    ) -> AsyncTask<CandleDetectTask> {
        AsyncTask::new(CandleDetectTask {
            input: input.to_vec(),
            model_path,
            input_width: input_width.unwrap_or(640),
            input_height: input_height.unwrap_or(640),
            threads: threads.unwrap_or(1) as usize,
            confidence_threshold: confidence_threshold.unwrap_or(0.25) as f32,
        })
    }

    #[cfg(feature = "candle")]
    #[napi]
    pub fn candle_classify_buffer(
        input: Buffer,
        model_path: String,
        input_width: Option<u32>,
        input_height: Option<u32>,
        threads: Option<u32>,
    ) -> Result<String> {
        let classes = crate::candle::classify(
            input.as_ref(),
            &model_path,
            input_width.unwrap_or(224),
            input_height.unwrap_or(224),
            threads.unwrap_or(1) as usize,
        )
        .map_err(map_err)?;
        serde_json::to_string(&classes).map_err(map_err)
    }

    #[cfg(feature = "candle")]
    #[napi]
    pub fn candle_classify_buffer_async(
        input: Buffer,
        model_path: String,
        input_width: Option<u32>,
        input_height: Option<u32>,
        threads: Option<u32>,
    ) -> AsyncTask<CandleClassifyTask> {
        AsyncTask::new(CandleClassifyTask {
            input: input.to_vec(),
            model_path,
            input_width: input_width.unwrap_or(224),
            input_height: input_height.unwrap_or(224),
            threads: threads.unwrap_or(1) as usize,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};

    #[test]
    fn reports_default_capability_boundary() {
        let report = capabilities();
        assert!(report.raster);
        assert_eq!(report.napi, cfg!(feature = "napi"));
        assert_eq!(report.pdf, cfg!(feature = "pdf"));
        assert_eq!(report.candle, cfg!(feature = "candle"));
        assert_eq!(report.c2pa, cfg!(feature = "c2pa"));
        assert_eq!(report.icc, cfg!(feature = "icc"));
    }

    #[test]
    fn resizes_and_encodes_a_png() {
        let source = ImageBuffer::<Rgba<u8>, _>::from_pixel(4, 2, Rgba([255, 0, 0, 255]));
        let mut bytes = Vec::new();
        DynamicImage::ImageRgba8(source)
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
            .unwrap();

        let output = process_raster(
            &bytes,
            "webp",
            RasterOptions {
                width: Some(2),
                height: Some(1),
                quality: 80,
            },
        )
        .unwrap();
        let decoded = image::load_from_memory(&output).unwrap();
        assert_eq!(decoded.dimensions(), (2, 1));
    }

    #[test]
    fn transcodes_bmp_and_tiff_inputs_to_supported_outputs() {
        for input_format in [ImageFormat::Bmp, ImageFormat::Tiff] {
            let source = ImageBuffer::<Rgba<u8>, _>::from_pixel(6, 4, Rgba([20, 140, 220, 255]));
            let mut input = Vec::new();
            DynamicImage::ImageRgba8(source)
                .write_to(&mut Cursor::new(&mut input), input_format)
                .unwrap();
            for output_format in ["jpeg", "png", "webp", "avif", "gif", "bmp", "tiff", "ico"] {
                let output = process_raster(
                    &input,
                    output_format,
                    RasterOptions {
                        width: Some(3),
                        height: Some(2),
                        quality: 80,
                    },
                )
                .unwrap_or_else(|error| {
                    panic!("{input_format:?} -> {output_format} failed: {error}")
                });
                assert!(
                    !output.is_empty(),
                    "{input_format:?} -> {output_format} empty"
                );
                if output_format != "avif" {
                    let decoded = image::load_from_memory(&output).unwrap();
                    assert_eq!(
                        decoded.dimensions(),
                        (3, 2),
                        "{input_format:?} -> {output_format} dimensions",
                    );
                }
            }
        }
    }
}
