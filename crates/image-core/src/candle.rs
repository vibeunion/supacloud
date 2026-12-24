use crate::candle_models::{select_device, ClassificationModel, DetectionModel};
use candle_core::Tensor;
use image::imageops::FilterType;
use image::ImageReader;
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

#[derive(Debug, thiserror::Error)]
pub enum CandleError {
    #[error("model loading failed: {0}")]
    Model(String),
    #[error("image decode failed: {0}")]
    Decode(String),
    #[error("model output is unsupported")]
    Output,
    #[error("inference failed: {0}")]
    Inference(String),
    #[error("inference queue is busy: {0}")]
    Busy(String),
}

#[derive(Debug, Clone, Serialize)]
pub struct Detection {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub score: f32,
    pub class_id: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Classification {
    pub class_id: i64,
    pub score: f32,
}

#[derive(Debug, Clone, Copy)]
pub struct DetectConfig<'a> {
    pub model_path: &'a str,
    pub net_type: &'a str,
    pub input_size: u32,
    pub threads: usize,
    pub confidence_threshold: f32,
    pub nms_threshold: f32,
    pub swap_rb: bool,
    pub normalization: &'a str,
    pub layout: &'a str,
    pub letterbox: bool,
    pub output_schema: &'a str,
}

#[derive(Debug, Clone, Copy)]
pub struct ClassifyConfig<'a> {
    pub model_path: &'a str,
    pub net_type: &'a str,
    pub input_size: u32,
    pub threads: usize,
    pub normalization: &'a str,
    pub layout: &'a str,
    pub output_type: &'a str,
}

struct ImageTensor {
    shape: [usize; 4],
    data: Vec<f32>,
}

impl ImageTensor {
    fn zeros_nchw(h: usize, w: usize) -> Self {
        Self {
            shape: [1, 3, h, w],
            data: vec![0.0; 3 * h * w],
        }
    }

    #[inline]
    fn set(&mut self, c: usize, y: usize, x: usize, value: f32) {
        let h = self.shape[2];
        let w = self.shape[3];
        let idx = (c * h + y) * w + x;
        self.data[idx] = value;
    }
}

enum CachedModel {
    Detection(Box<DetectionModel>),
    Classification(ClassificationModel),
}

const DEFAULT_MAX_CACHED_SESSIONS: usize = 4;
const DEFAULT_MAX_CONCURRENT_INFERENCE: usize = 2;
const MAX_MODEL_FILE_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB

struct CachedSession {
    model: Arc<CachedModel>,
    last_used: u64,
}

struct SessionCache {
    entries: HashMap<String, CachedSession>,
    tick: u64,
}

impl SessionCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            tick: 0,
        }
    }

    fn max_sessions() -> usize {
        std::env::var("IMGPROXY_CANDLE_MAX_SESSIONS")
            .ok()
            .and_then(|value| value.trim().parse::<usize>().ok())
            .unwrap_or(DEFAULT_MAX_CACHED_SESSIONS)
            .clamp(1, 32)
    }

    fn get(&mut self, key: &str) -> Option<Arc<CachedModel>> {
        self.tick = self.tick.saturating_add(1);
        let cached = self.entries.get_mut(key)?;
        cached.last_used = self.tick;
        Some(Arc::clone(&cached.model))
    }

    fn insert(&mut self, key: String, model: Arc<CachedModel>) {
        self.tick = self.tick.saturating_add(1);
        let limit = Self::max_sessions();
        while self.entries.len() >= limit && !self.entries.contains_key(&key) {
            let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            self.entries.remove(&oldest_key);
        }
        self.entries.insert(
            key,
            CachedSession {
                model,
                last_used: self.tick,
            },
        );
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }
}

fn sessions() -> &'static Mutex<SessionCache> {
    static SESSIONS: OnceLock<Mutex<SessionCache>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(SessionCache::new()))
}

fn rayon_pool(threads: usize) -> Result<Arc<rayon::ThreadPool>, CandleError> {
    static POOLS: OnceLock<Mutex<HashMap<usize, Arc<rayon::ThreadPool>>>> = OnceLock::new();
    let count = threads.clamp(1, 32);
    let pools = POOLS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = pools.lock().map_err(|_| {
        CandleError::Inference("inference thread pool cache is poisoned".to_string())
    })?;
    if let Some(pool) = guard.get(&count) {
        return Ok(Arc::clone(pool));
    }
    let pool = Arc::new(
        rayon::ThreadPoolBuilder::new()
            .num_threads(count)
            .build()
            .map_err(|error| {
                CandleError::Inference(format!("failed to create thread pool: {error}"))
            })?,
    );
    guard.insert(count, Arc::clone(&pool));
    Ok(pool)
}

fn read_model_bytes(
    model_path: &str,
    kind: &str,
    net_type: &str,
) -> Result<(String, Vec<u8>), CandleError> {
    let path = Path::new(model_path);
    if !path.is_file() {
        return Err(CandleError::Model(format!(
            "model file does not exist: {model_path}"
        )));
    }
    let metadata = std::fs::metadata(path)
        .map_err(|error| CandleError::Model(format!("failed to stat model file: {error}")))?;
    if metadata.len() > MAX_MODEL_FILE_BYTES {
        return Err(CandleError::Model(format!(
            "model file exceeds {MAX_MODEL_FILE_BYTES} byte limit: {model_path}"
        )));
    }
    let modified_nanos = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let normalized = net_type.trim().to_ascii_lowercase();
    let key = format!(
        "{kind}\0{model_path}\0{}\0{}\0{normalized}",
        metadata.len(),
        modified_nanos
    );
    if let Ok(mut cache) = sessions().lock() {
        if cache.get(&key).is_some() {
            return Ok((key, Vec::new()));
        }
    }
    let bytes = std::fs::read(path)
        .map_err(|error| CandleError::Model(format!("failed to read model file: {error}")))?;
    Ok((key, bytes))
}

fn load_model_cached<F>(
    kind: &str,
    model_path: &str,
    net_type: &str,
    build: F,
) -> Result<Arc<CachedModel>, CandleError>
where
    F: FnOnce(Vec<u8>) -> Result<CachedModel, String>,
{
    let (key, bytes) = read_model_bytes(model_path, kind, net_type)?;
    {
        let mut cache = sessions()
            .lock()
            .map_err(|_| CandleError::Model("model cache is poisoned".to_string()))?;
        if let Some(model) = cache.get(&key) {
            return Ok(model);
        }
    }
    let bytes = if bytes.is_empty() {
        std::fs::read(model_path)
            .map_err(|error| CandleError::Model(format!("failed to read model file: {error}")))?
    } else {
        bytes
    };
    let built = Arc::new(build(bytes).map_err(CandleError::Model)?);
    let mut cache = sessions()
        .lock()
        .map_err(|_| CandleError::Model("model cache is poisoned".to_string()))?;
    if let Some(existing) = cache.get(&key) {
        return Ok(existing);
    }
    cache.insert(key, Arc::clone(&built));
    Ok(built)
}

fn load_detection_model(model_path: &str, net_type: &str) -> Result<Arc<CachedModel>, CandleError> {
    load_model_cached("det", model_path, net_type, |bytes| {
        let device = select_device()?;
        DetectionModel::load(bytes, net_type, &device).map(|m| CachedModel::Detection(Box::new(m)))
    })
}

fn load_classification_model(
    model_path: &str,
    net_type: &str,
) -> Result<Arc<CachedModel>, CandleError> {
    load_model_cached("cls", model_path, net_type, |bytes| {
        let device = select_device()?;
        ClassificationModel::load(bytes, net_type, &device).map(CachedModel::Classification)
    })
}

struct InferenceLimiter {
    active: Mutex<usize>,
    available: Condvar,
}

struct InferenceSlotGuard;

static INFERENCE_LIMITER: OnceLock<InferenceLimiter> = OnceLock::new();

fn inference_limiter() -> &'static InferenceLimiter {
    INFERENCE_LIMITER.get_or_init(|| InferenceLimiter {
        active: Mutex::new(0),
        available: Condvar::new(),
    })
}

impl Drop for InferenceSlotGuard {
    fn drop(&mut self) {
        let limiter = inference_limiter();
        let mut active = limiter
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *active = active.saturating_sub(1);
        limiter.available.notify_one();
    }
}

fn acquire_inference_slot() -> Result<InferenceSlotGuard, CandleError> {
    let limit = std::env::var("IMGPROXY_CANDLE_MAX_CONCURRENCY")
        .ok()
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(DEFAULT_MAX_CONCURRENT_INFERENCE)
        .clamp(1, 64);
    let timeout_ms = std::env::var("IMGPROXY_CANDLE_QUEUE_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .unwrap_or(5_000)
        .clamp(100, 60_000);
    let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms);
    let limiter = inference_limiter();
    let mut active = limiter
        .active
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    while *active >= limit {
        let now = std::time::Instant::now();
        if now >= deadline {
            return Err(CandleError::Busy(format!(
                "timed out after {timeout_ms}ms waiting for an inference slot"
            )));
        }
        let remaining = deadline.saturating_duration_since(now);
        let (guard, wait_result) = limiter
            .available
            .wait_timeout(active, remaining)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        active = guard;
        if wait_result.timed_out() && *active >= limit {
            return Err(CandleError::Busy(format!(
                "timed out after {timeout_ms}ms waiting for an inference slot"
            )));
        }
    }
    *active += 1;
    Ok(InferenceSlotGuard)
}

fn decode_rgb(input: &[u8]) -> Result<image::RgbImage, CandleError> {
    ImageReader::new(std::io::Cursor::new(input))
        .with_guessed_format()
        .map_err(|error| CandleError::Decode(error.to_string()))?
        .decode()
        .map_err(|error| CandleError::Decode(error.to_string()))
        .map(|img| img.to_rgb8())
}

fn normalize_component(value: f32, channel: usize, mode: &str) -> f32 {
    match mode {
        "half" => value / 255.0,
        "full" => value / 127.5 - 1.0,
        "imagenet" => {
            const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
            const STD: [f32; 3] = [0.229, 0.224, 0.225];
            (value / 255.0 - MEAN[channel]) / STD[channel]
        }
        _ => value,
    }
}

#[derive(Debug, Clone, Copy)]
struct ImageMapping {
    source_width: u32,
    source_height: u32,
    scale_x: f32,
    scale_y: f32,
    offset_x: f32,
    offset_y: f32,
}

impl ImageMapping {
    fn map_x(&self, model_x: f32) -> f32 {
        if !model_x.is_finite() || self.scale_x <= 0.0 {
            return 0.0;
        }
        ((model_x - self.offset_x) / self.scale_x).clamp(0.0, self.source_width as f32)
    }

    fn map_y(&self, model_y: f32) -> f32 {
        if !model_y.is_finite() || self.scale_y <= 0.0 {
            return 0.0;
        }
        ((model_y - self.offset_y) / self.scale_y).clamp(0.0, self.source_height as f32)
    }
}

fn round_up_32(dim: u32) -> u32 {
    let d = dim.max(32);
    d.div_ceil(32) * 32
}

fn prepare_image_tensor(
    input: &[u8],
    width: u32,
    height: u32,
    swap_rb: bool,
    normalization: &str,
    letterbox: bool,
) -> Result<(ImageTensor, ImageMapping), CandleError> {
    let width = width.max(1);
    let height = height.max(1);
    const MAX_INPUT_ELEMENTS: usize = 16_000_000;
    let input_elements = (width as usize)
        .saturating_mul(height as usize)
        .saturating_mul(3);
    if input_elements > MAX_INPUT_ELEMENTS {
        return Err(CandleError::Inference(format!(
            "input tensor too large: {width}x{height} exceeds {MAX_INPUT_ELEMENTS} elements"
        )));
    }
    let image = decode_rgb(input)?;
    let source_width = image.width();
    let source_height = image.height();
    let (resized_width, resized_height, pad_x, pad_y, scale_x, scale_y) = if letterbox {
        let scale = (width as f32 / source_width.max(1) as f32)
            .min(height as f32 / source_height.max(1) as f32)
            .max(f32::EPSILON);
        let resized_width = ((source_width as f32 * scale).round() as u32).clamp(1, width);
        let resized_height = ((source_height as f32 * scale).round() as u32).clamp(1, height);
        let pad_x = (width - resized_width) / 2;
        let pad_y = (height - resized_height) / 2;
        (resized_width, resized_height, pad_x, pad_y, scale, scale)
    } else {
        (
            width,
            height,
            0,
            0,
            width as f32 / source_width.max(1) as f32,
            height as f32 / source_height.max(1) as f32,
        )
    };
    let resized =
        image::imageops::resize(&image, resized_width, resized_height, FilterType::Triangle);
    let w = width as usize;
    let h = height as usize;
    // Candle vision models expect NCHW [1, 3, h, w] regardless of legacy `layout` config.
    let mut tensor = ImageTensor::zeros_nchw(h, w);
    if letterbox {
        let pad = [
            normalize_component(114.0, 0, normalization),
            normalize_component(114.0, 1, normalization),
            normalize_component(114.0, 2, normalization),
        ];
        for (c, &pad_val) in pad.iter().enumerate() {
            let start = c * h * w;
            tensor.data[start..start + h * w].fill(pad_val);
        }
    }
    let pad_x = pad_x as usize;
    let pad_y = pad_y as usize;
    let rw = resized_width as usize;
    let rh = resized_height as usize;
    for y in 0..rh {
        for x in 0..rw {
            let pixel = resized.get_pixel(x as u32, y as u32);
            let rgb = [pixel[0], pixel[1], pixel[2]];
            for c in 0..3 {
                let v = normalize_component(
                    f32::from(if swap_rb { rgb[2 - c] } else { rgb[c] }),
                    c,
                    normalization,
                );
                tensor.set(c, pad_y + y, pad_x + x, v);
            }
        }
    }
    Ok((
        tensor,
        ImageMapping {
            source_width,
            source_height,
            scale_x,
            scale_y,
            offset_x: pad_x as f32,
            offset_y: pad_y as f32,
        },
    ))
}

const MAX_OUTPUT_ELEMENTS: usize = 5_000_000;
const MAX_CANDIDATES: usize = 100_000;
const MAX_NMS_INPUT: usize = 5_000;
const MAX_NMS_OUTPUT: usize = 1_000;

fn iou(a: &Detection, b: &Detection) -> f32 {
    let ax1 = a.x;
    let ay1 = a.y;
    let ax2 = a.x + a.width;
    let ay2 = a.y + a.height;
    let bx1 = b.x;
    let by1 = b.y;
    let bx2 = b.x + b.width;
    let by2 = b.y + b.height;
    let iw = (ax2.min(bx2) - ax1.max(bx1)).max(0.0);
    let ih = (ay2.min(by2) - ay1.max(by1)).max(0.0);
    let inter = iw * ih;
    let union = a.width * a.height + b.width * b.height - inter;
    if union <= 0.0 {
        0.0
    } else {
        inter / union
    }
}

fn nms(mut detections: Vec<Detection>, threshold: f32) -> Vec<Detection> {
    detections.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    detections.truncate(MAX_NMS_INPUT);
    let mut kept: Vec<Detection> = Vec::new();
    for det in detections {
        if kept.len() >= MAX_NMS_OUTPUT {
            break;
        }
        let overlaps = kept.iter().any(|other| {
            other.class_id == det.class_id && iou(other, &det) > threshold.clamp(0.0, 1.0)
        });
        if !overlaps {
            kept.push(det);
        }
    }
    kept
}

fn detection_from_model_corners(
    mapping: &ImageMapping,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    score: f32,
    class_id: i64,
) -> Option<Detection> {
    if !x1.is_finite()
        || !y1.is_finite()
        || !x2.is_finite()
        || !y2.is_finite()
        || !score.is_finite()
    {
        return None;
    }
    let left = mapping.map_x(x1.min(x2));
    let top = mapping.map_y(y1.min(y2));
    let right = mapping.map_x(x1.max(x2)).max(left);
    let bottom = mapping.map_y(y1.max(y2)).max(top);
    Some(Detection {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
        score,
        class_id,
    })
}

/// Decodes an attr-major `[1, 4 + num_classes, candidates]` YOLOv8 prediction tensor.
fn decode_yolov8_output(
    values: &[f32],
    shape: &[usize],
    num_classes: usize,
    mapping: &ImageMapping,
    confidence_threshold: f32,
) -> Option<Vec<Detection>> {
    let &[batch, attrs, candidates] = shape else {
        return None;
    };
    if batch != 1
        || num_classes == 0
        || attrs != 4 + num_classes
        || candidates == 0
        || candidates > MAX_CANDIDATES
    {
        return None;
    }
    let expected = attrs.checked_mul(candidates)?;
    if expected != values.len() || expected > MAX_OUTPUT_ELEMENTS {
        return None;
    }
    let mut out = Vec::new();
    for cand in 0..candidates {
        let cx = values[cand];
        let cy = values[candidates + cand];
        let w = values[2 * candidates + cand];
        let h = values[3 * candidates + cand];
        let mut best_score = f32::NEG_INFINITY;
        let mut best_class = 0usize;
        for class_idx in 0..num_classes {
            let s = values[(4 + class_idx) * candidates + cand];
            if s > best_score {
                best_score = s;
                best_class = class_idx;
            }
        }
        if !best_score.is_finite() || best_score < confidence_threshold {
            continue;
        }
        if !cx.is_finite() || !cy.is_finite() || !w.is_finite() || !h.is_finite() {
            continue;
        }
        if let Some(detection) = detection_from_model_corners(
            mapping,
            cx - w / 2.0,
            cy - h / 2.0,
            cx + w / 2.0,
            cy + h / 2.0,
            best_score,
            best_class as i64,
        ) {
            out.push(detection);
        }
    }
    Some(out)
}

fn detect_with_dimensions(
    input: &[u8],
    config: &DetectConfig<'_>,
    input_width: u32,
    input_height: u32,
) -> Result<Vec<Detection>, CandleError> {
    let _slot = acquire_inference_slot()?;
    let model = load_detection_model(config.model_path, config.net_type)?;
    let det_model = match model.as_ref() {
        CachedModel::Detection(m) => m,
        CachedModel::Classification(_) => {
            return Err(CandleError::Model(
                "cached model entry is not a detection model".to_string(),
            ));
        }
    };
    let width = round_up_32(input_width);
    let height = round_up_32(input_height);
    let (img_tensor, mapping) = prepare_image_tensor(
        input,
        width,
        height,
        config.swap_rb,
        config.normalization,
        config.letterbox,
    )?;
    let device = select_device().map_err(CandleError::Inference)?;
    let tensor = Tensor::from_vec(img_tensor.data, img_tensor.shape.as_slice(), &device)
        .map_err(|error| CandleError::Inference(error.to_string()))?;
    let pool = rayon_pool(config.threads)?;
    let (num_classes, shape, values) = pool
        .install(|| det_model.forward(&tensor))
        .map_err(CandleError::Inference)?;
    let detections = decode_yolov8_output(
        &values,
        &shape,
        num_classes,
        &mapping,
        config.confidence_threshold,
    )
    .ok_or(CandleError::Output)?;
    Ok(nms(detections, config.nms_threshold))
}

pub fn detect_with_config(
    input: &[u8],
    config: &DetectConfig<'_>,
) -> Result<Vec<Detection>, CandleError> {
    let input_size = config.input_size.max(32);
    detect_with_dimensions(input, config, input_size, input_size)
}

pub fn classify_with_config(
    input: &[u8],
    config: &ClassifyConfig<'_>,
) -> Result<Vec<Classification>, CandleError> {
    let _slot = acquire_inference_slot()?;
    let model = load_classification_model(config.model_path, config.net_type)?;
    let cls_model = match model.as_ref() {
        CachedModel::Classification(m) => m,
        CachedModel::Detection(_) => {
            return Err(CandleError::Model(
                "cached model entry is not a classification model".to_string(),
            ));
        }
    };
    let size = config.input_size.max(cls_model.min_input_size());
    let (img_tensor, _) =
        prepare_image_tensor(input, size, size, false, config.normalization, false)?;
    let device = select_device().map_err(CandleError::Inference)?;
    let tensor = Tensor::from_vec(img_tensor.data, img_tensor.shape.as_slice(), &device)
        .map_err(|error| CandleError::Inference(error.to_string()))?;
    let pool = rayon_pool(config.threads)?;
    let (shape, values) = pool
        .install(|| cls_model.forward(&tensor))
        .map_err(CandleError::Inference)?;
    let elements = shape
        .iter()
        .try_fold(1usize, |acc, &dim| acc.checked_mul(dim))
        .ok_or(CandleError::Output)?;
    if elements == 0 || elements > MAX_OUTPUT_ELEMENTS || elements != values.len() {
        return Err(CandleError::Output);
    }
    if values.iter().any(|value| !value.is_finite()) {
        return Err(CandleError::Output);
    }
    let output_type = config.output_type.trim().to_ascii_lowercase();
    let all_probabilities = values.iter().all(|v| (0.0..=1.0).contains(v));
    let use_softmax = match output_type.as_str() {
        "logits" => true,
        "probabilities" => false,
        "auto" => !all_probabilities,
        _ => return Err(CandleError::Output),
    };
    let scores: Vec<f32> = if use_softmax {
        let max = values.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        let exps: Vec<f32> = values.iter().map(|v| (*v - max).exp()).collect();
        let total: f32 = exps.iter().sum();
        if total > 0.0 {
            exps.into_iter().map(|v| v / total).collect()
        } else {
            vec![0.0; values.len()]
        }
    } else {
        values
    };
    Ok(scores
        .into_iter()
        .enumerate()
        .map(|(class_id, score)| Classification {
            class_id: class_id as i64,
            score,
        })
        .collect())
}

pub fn detect(
    input: &[u8],
    model_path: &str,
    input_width: u32,
    input_height: u32,
    threads: usize,
    confidence_threshold: f32,
) -> Result<Vec<Detection>, CandleError> {
    detect_with_dimensions(
        input,
        &DetectConfig {
            model_path,
            net_type: "yolov8",
            input_size: input_width.max(input_height).max(32),
            threads,
            confidence_threshold,
            nms_threshold: 0.4,
            swap_rb: false,
            normalization: "half",
            layout: "nchw",
            letterbox: false,
            output_schema: "auto",
        },
        input_width,
        input_height,
    )
}

pub fn classify(
    input: &[u8],
    model_path: &str,
    input_width: u32,
    input_height: u32,
    threads: usize,
) -> Result<Vec<Classification>, CandleError> {
    classify_with_config(
        input,
        &ClassifyConfig {
            model_path,
            net_type: "auto",
            input_size: input_width.max(input_height).max(16),
            threads,
            normalization: "imagenet",
            layout: "nchw",
            output_type: "auto",
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stretch_mapping(
        source_width: u32,
        source_height: u32,
        input_width: u32,
        input_height: u32,
    ) -> ImageMapping {
        ImageMapping {
            source_width,
            source_height,
            scale_x: input_width as f32 / source_width.max(1) as f32,
            scale_y: input_height as f32 / source_height.max(1) as f32,
            offset_x: 0.0,
            offset_y: 0.0,
        }
    }

    fn write_safetensors(path: &Path, tensors: &[(&str, Vec<usize>, Vec<f32>)]) {
        let mut data = Vec::new();
        let mut header = serde_json::Map::new();
        for (name, shape, values) in tensors {
            let start = data.len();
            for v in values {
                data.extend_from_slice(&v.to_le_bytes());
            }
            let end = data.len();
            header.insert(
                (*name).to_string(),
                serde_json::json!({
                    "dtype": "F32",
                    "shape": shape,
                    "data_offsets": [start, end],
                }),
            );
        }
        let header_bytes = serde_json::to_vec(&header).expect("serialize header");
        let mut file_bytes = Vec::with_capacity(8 + header_bytes.len() + data.len());
        file_bytes.extend_from_slice(&(header_bytes.len() as u64).to_le_bytes());
        file_bytes.extend_from_slice(&header_bytes);
        file_bytes.extend_from_slice(&data);
        std::fs::write(path, file_bytes).expect("write safetensors");
    }

    fn write_tiny_resnet(path: &Path, bias: f32) {
        let mut t: Vec<(String, Vec<usize>, Vec<f32>)> = Vec::new();
        let add_bn = |t: &mut Vec<(String, Vec<usize>, Vec<f32>)>, prefix: &str, c: usize| {
            t.push((format!("{prefix}.weight"), vec![c], vec![1.0; c]));
            t.push((format!("{prefix}.bias"), vec![c], vec![0.0; c]));
            t.push((format!("{prefix}.running_mean"), vec![c], vec![0.0; c]));
            t.push((format!("{prefix}.running_var"), vec![c], vec![1.0; c]));
        };
        t.push((
            "conv1.weight".to_string(),
            vec![4, 3, 7, 7],
            vec![0.0; 4 * 3 * 49],
        ));
        add_bn(&mut t, "bn1", 4);
        for stage in 1..=4 {
            let p = format!("layer{stage}.0");
            t.push((
                format!("{p}.conv1.weight"),
                vec![4, 4, 3, 3],
                vec![0.0; 144],
            ));
            add_bn(&mut t, &format!("{p}.bn1"), 4);
            t.push((
                format!("{p}.conv2.weight"),
                vec![4, 4, 3, 3],
                vec![0.0; 144],
            ));
            add_bn(&mut t, &format!("{p}.bn2"), 4);
        }
        t.push(("fc.weight".to_string(), vec![3, 4], vec![0.0; 12]));
        t.push(("fc.bias".to_string(), vec![3], vec![bias, 0.0, 0.0]));
        let refs: Vec<(&str, Vec<usize>, Vec<f32>)> = t
            .iter()
            .map(|(n, s, v)| (n.as_str(), s.clone(), v.clone()))
            .collect();
        write_safetensors(path, &refs);
    }

    #[test]
    fn decodes_yolov8_style_output_and_applies_nms() {
        // shape [1, attrs=6 (4 box + 2 classes), candidates=10], attr-major
        let mut values = vec![0.0f32; 6 * 10];
        values[0] = 100.0;
        values[10] = 100.0;
        values[20] = 50.0;
        values[30] = 50.0;
        values[40] = 0.9;
        values[50] = 0.1;
        values[1] = 102.0;
        values[11] = 100.0;
        values[21] = 50.0;
        values[31] = 50.0;
        values[41] = 0.8;
        values[51] = 0.1;
        let mapping = stretch_mapping(100, 50, 200, 200);
        let dets =
            decode_yolov8_output(&values, &[1, 6, 10], 2, &mapping, 0.25).expect("yolo output");
        assert_eq!(dets.len(), 2);
        let kept = nms(dets, 0.4);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].class_id, 0);
        assert!((kept[0].score - 0.9).abs() < 1e-6);
        assert!((kept[0].x - 37.5).abs() < 1e-4);
        assert!((kept[0].y - 18.75).abs() < 1e-4);
        assert!((kept[0].width - 25.0).abs() < 1e-4);
        assert!((kept[0].height - 12.5).abs() < 1e-4);
    }

    #[test]
    fn evicts_least_recently_used_sessions() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p1 = dir.path().join("m1.safetensors");
        let p2 = dir.path().join("m2.safetensors");
        let p3 = dir.path().join("m3.safetensors");
        write_tiny_resnet(&p1, 0.1);
        write_tiny_resnet(&p2, 0.2);
        write_tiny_resnet(&p3, 0.3);
        let path1 = p1.to_string_lossy().into_owned();
        let path2 = p2.to_string_lossy().into_owned();
        let path3 = p3.to_string_lossy().into_owned();

        std::env::set_var("IMGPROXY_CANDLE_MAX_SESSIONS", "2");
        {
            let mut cache = sessions().lock().expect("session cache");
            cache.entries.clear();
        }
        // `threads` does not split the model cache (Rayon pool is selected per inference).
        let m1_a = load_classification_model(&path1, "auto").expect("load m1");
        let m1_b = load_classification_model(&path1, "auto").expect("reload m1");
        assert!(Arc::ptr_eq(&m1_a, &m1_b));
        let _ = rayon_pool(1).expect("pool 1");
        let _ = rayon_pool(4).expect("pool 4");
        let _ = load_classification_model(&path2, "auto").expect("load m2");
        let _ = load_classification_model(&path1, "auto").expect("touch m1");
        let _ = load_classification_model(&path3, "auto").expect("load m3 evicts m2");
        {
            let cache = sessions().lock().expect("session cache");
            assert_eq!(cache.len(), 2);
            assert!(cache.entries.keys().any(|key| key.contains(&path1)));
            assert!(cache.entries.keys().any(|key| key.contains(&path3)));
            assert!(!cache.entries.keys().any(|key| key.contains(&path2)));
        }
        std::env::remove_var("IMGPROXY_CANDLE_MAX_SESSIONS");
    }

    #[test]
    fn normalizes_input_modes() {
        assert_eq!(normalize_component(255.0, 0, "half"), 1.0);
        assert_eq!(normalize_component(127.5, 0, "full"), 0.0);
        assert!(normalize_component(255.0, 0, "none") == 255.0);
        assert!((normalize_component(0.0, 0, "imagenet") - (-2.117904)).abs() < 1e-4);
    }
}
