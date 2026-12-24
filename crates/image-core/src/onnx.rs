use image::imageops::FilterType;
use image::ImageReader;
use ndarray::Array4;
use ort::{
    session::{builder::GraphOptimizationLevel, Session},
    value::Tensor,
};
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

#[derive(Debug, thiserror::Error)]
pub enum OnnxError {
    #[error("ONNX runtime initialization failed: {0}")]
    Runtime(String),
    #[error("ONNX model loading failed: {0}")]
    Model(String),
    #[error("ONNX image decode failed: {0}")]
    Decode(String),
    #[error("ONNX model output is unsupported")]
    Output,
    #[error("ONNX inference failed: {0}")]
    Inference(String),
    #[error("ONNX inference queue is busy: {0}")]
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
    pub input_size: u32,
    pub threads: usize,
    pub normalization: &'a str,
    pub layout: &'a str,
    pub output_type: &'a str,
}

fn environment() -> Result<&'static ort::environment::Environment, OnnxError> {
    static ENVIRONMENT: OnceLock<Result<(), String>> = OnceLock::new();
    ENVIRONMENT
        .get_or_init(|| {
            ort::init()
                .with_name("supacloud-image-core")
                .with_telemetry(false)
                .commit()
                .map(|_| ())
                .map_err(|error| error.to_string())
        })
        .as_ref()
        .map_err(|error| OnnxError::Runtime(error.clone()))?;
    ort::environment::get_environment()
        .map_err(|error| OnnxError::Runtime(error.to_string()))
}

const DEFAULT_MAX_CACHED_SESSIONS: usize = 4;
const DEFAULT_MAX_CONCURRENT_INFERENCE: usize = 2;

struct CachedSession {
    session: Arc<Mutex<Session>>,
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
        std::env::var("IMGPROXY_ONNX_MAX_SESSIONS")
            .ok()
            .and_then(|value| value.trim().parse::<usize>().ok())
            .unwrap_or(DEFAULT_MAX_CACHED_SESSIONS)
            .clamp(1, 32)
    }

    fn get(&mut self, key: &str) -> Option<Arc<Mutex<Session>>> {
        self.tick = self.tick.saturating_add(1);
        let cached = self.entries.get_mut(key)?;
        cached.last_used = self.tick;
        Some(Arc::clone(&cached.session))
    }

    fn insert(&mut self, key: String, session: Arc<Mutex<Session>>) {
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
                session,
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

fn session(model_path: &str, threads: usize) -> Result<Arc<Mutex<Session>>, OnnxError> {
    let path = Path::new(model_path);
    if !path.is_file() {
        return Err(OnnxError::Model(format!(
            "model file does not exist: {model_path}"
        )));
    }
    let metadata = std::fs::metadata(path)
        .map_err(|error| OnnxError::Model(format!("failed to stat model file: {error}")))?;
    let modified_nanos = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let key = format!(
        "{model_path}\0{}\0{}\0{threads}",
        metadata.len(),
        modified_nanos
    );
    {
        let mut cache = sessions()
            .lock()
            .map_err(|_| OnnxError::Model("ONNX session cache is poisoned".to_string()))?;
        if let Some(session) = cache.get(&key) {
            return Ok(session);
        }
    }
    environment()?;
    let session = Session::builder()
        .map_err(|error| OnnxError::Model(error.to_string()))?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|error| OnnxError::Model(error.to_string()))?
        .with_intra_threads(threads.max(1))
        .map_err(|error| OnnxError::Model(error.to_string()))?
        .commit_from_file(path)
        .map_err(|error| OnnxError::Model(error.to_string()))?;
    let session = Arc::new(Mutex::new(session));
    let mut cache = sessions()
        .lock()
        .map_err(|_| OnnxError::Model("ONNX session cache is poisoned".to_string()))?;
    if let Some(existing) = cache.get(&key) {
        return Ok(existing);
    }
    cache.insert(key, Arc::clone(&session));
    Ok(session)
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

fn acquire_inference_slot() -> Result<InferenceSlotGuard, OnnxError> {
    let limit = std::env::var("IMGPROXY_ONNX_MAX_CONCURRENCY")
        .ok()
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(DEFAULT_MAX_CONCURRENT_INFERENCE)
        .clamp(1, 64);
    let timeout_ms = std::env::var("IMGPROXY_ONNX_QUEUE_TIMEOUT_MS")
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
            return Err(OnnxError::Busy(format!(
                "timed out after {timeout_ms}ms waiting for an ONNX inference slot"
            )));
        }
        let remaining = deadline.saturating_duration_since(now);
        let (guard, wait_result) = limiter
            .available
            .wait_timeout(active, remaining)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        active = guard;
        if wait_result.timed_out() && *active >= limit {
            return Err(OnnxError::Busy(format!(
                "timed out after {timeout_ms}ms waiting for an ONNX inference slot"
            )));
        }
    }
    *active += 1;
    Ok(InferenceSlotGuard)
}

fn decode_rgb(input: &[u8]) -> Result<image::RgbImage, OnnxError> {
    ImageReader::new(std::io::Cursor::new(input))
        .with_guessed_format()
        .map_err(|error| OnnxError::Decode(error.to_string()))?
        .decode()
        .map_err(|error| OnnxError::Decode(error.to_string()))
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
    input_width: u32,
    input_height: u32,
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

fn prepare_image_tensor(
    input: &[u8],
    width: u32,
    height: u32,
    swap_rb: bool,
    normalization: &str,
    layout: &str,
    letterbox: Option<bool>,
) -> Result<(Array4<f32>, ImageMapping), OnnxError> {
    let width = width.max(1);
    let height = height.max(1);
    const MAX_ONNX_INPUT_ELEMENTS: usize = 16_000_000;
    let input_elements = (width as usize)
        .saturating_mul(height as usize)
        .saturating_mul(3);
    if input_elements > MAX_ONNX_INPUT_ELEMENTS {
        return Err(OnnxError::Inference(format!(
            "ONNX input tensor too large: {width}x{height} exceeds {MAX_ONNX_INPUT_ELEMENTS} elements"
        )));
    }
    let image = decode_rgb(input)?;
    let source_width = image.width();
    let source_height = image.height();
    let (resized_width, resized_height, pad_x, pad_y, scale_x, scale_y) = if letterbox.is_some() {
        let scale = (width as f32 / source_width as f32)
            .min(height as f32 / source_height as f32)
            .max(f32::EPSILON);
        let resized_width = ((source_width as f32 * scale).round() as u32).clamp(1, width);
        let resized_height = ((source_height as f32 * scale).round() as u32).clamp(1, height);
        let letterbox_top_left = letterbox.unwrap_or(false);
        let pad_x = if letterbox_top_left {
            0
        } else {
            (width - resized_width) / 2
        };
        let pad_y = if letterbox_top_left {
            0
        } else {
            (height - resized_height) / 2
        };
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
    let is_nhwc = layout.eq_ignore_ascii_case("nhwc");
    let mut tensor = if is_nhwc {
        Array4::<f32>::zeros((1, h, w, 3))
    } else {
        Array4::<f32>::zeros((1, 3, h, w))
    };
    if letterbox.is_some() {
        let pad = [
            normalize_component(114.0, 0, normalization),
            normalize_component(114.0, 1, normalization),
            normalize_component(114.0, 2, normalization),
        ];
        for y in 0..h {
            for x in 0..w {
                for c in 0..3 {
                    if is_nhwc {
                        tensor[[0, y, x, c]] = pad[c];
                    } else {
                        tensor[[0, c, y, x]] = pad[c];
                    }
                }
            }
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
                if is_nhwc {
                    tensor[[0, pad_y + y, pad_x + x, c]] = v;
                } else {
                    tensor[[0, c, pad_y + y, pad_x + x]] = v;
                }
            }
        }
    }
    Ok((
        tensor,
        ImageMapping {
            source_width,
            source_height,
            input_width: width,
            input_height: height,
            scale_x,
            scale_y,
            offset_x: pad_x as f32,
            offset_y: pad_y as f32,
        },
    ))
}

fn image_tensor_with(
    input: &[u8],
    width: u32,
    height: u32,
    swap_rb: bool,
    normalization: &str,
    layout: &str,
) -> Result<(Array4<f32>, u32, u32), OnnxError> {
    let (tensor, mapping) =
        prepare_image_tensor(input, width, height, swap_rb, normalization, layout, None)?;
    Ok((tensor, mapping.source_width, mapping.source_height))
}

type OutputTensor = (Vec<usize>, Vec<f32>);

const MAX_ONNX_OUTPUT_ELEMENTS: usize = 5_000_000;

fn first_float_output(
    session: &mut Session,
    tensor: Array4<f32>,
) -> Result<OutputTensor, OnnxError> {
    let input =
        Tensor::from_array(tensor).map_err(|error| OnnxError::Inference(error.to_string()))?;
    let outputs = session
        .run(ort::inputs![input])
        .map_err(|error| OnnxError::Inference(error.to_string()))?;
    if outputs.len() == 0 {
        return Err(OnnxError::Output);
    }
    let output = &outputs[0];
    let (shape, values) = output
        .try_extract_tensor::<f32>()
        .map_err(|_| OnnxError::Output)?;
    let shape: Vec<usize> = shape.iter().map(|&v| v as usize).collect();
    let elements = shape
        .iter()
        .try_fold(1usize, |acc, &dim| acc.checked_mul(dim))
        .ok_or(OnnxError::Output)?;
    if elements == 0 || elements > MAX_ONNX_OUTPUT_ELEMENTS || elements != values.len() {
        return Err(OnnxError::Output);
    }
    Ok((shape, values.to_vec()))
}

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

const MAX_NMS_INPUT: usize = 5_000;
const MAX_NMS_OUTPUT: usize = 1_000;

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

const MAX_ONNX_CANDIDATES: usize = 100_000;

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

fn decode_flat_boxes(
    values: &[f32],
    mapping: &ImageMapping,
    confidence_threshold: f32,
) -> Option<Vec<Detection>> {
    if !values.len().is_multiple_of(6) || values.len() / 6 > MAX_ONNX_CANDIDATES {
        return None;
    }
    Some(
        values
            .chunks_exact(6)
            .filter_map(|value| {
                let score = value[4];
                if !value.iter().all(|v| v.is_finite()) || score < confidence_threshold {
                    return None;
                }
                detection_from_model_corners(
                    mapping,
                    value[0],
                    value[1],
                    value[2],
                    value[3],
                    score,
                    value[5].round() as i64,
                )
            })
            .collect(),
    )
}

fn matrix_dims(shape: &[usize], values_len: usize) -> Option<(usize, usize, bool)> {
    let [batch, dim_a, dim_b] = shape else {
        return None;
    };
    if *batch != 1 || dim_a.saturating_mul(*dim_b) != values_len || dim_a == dim_b {
        return None;
    }
    if dim_a < dim_b {
        Some((*dim_a, *dim_b, true))
    } else {
        Some((*dim_b, *dim_a, false))
    }
}

fn decode_yolo_matrix(
    values: &[f32],
    shape: &[usize],
    mapping: &ImageMapping,
    confidence_threshold: f32,
    has_objectness: bool,
) -> Option<Vec<Detection>> {
    if values.is_empty() {
        return None;
    }
    let (attrs, candidates, attr_major) = matrix_dims(shape, values.len())?;
    let expected_attrs = if has_objectness { 5 } else { 4 };
    if attrs <= expected_attrs || candidates == 0 || candidates > MAX_ONNX_CANDIDATES {
        return None;
    }
    let class_count = attrs - expected_attrs;
    let get = |candidate: usize, attr: usize| -> f32 {
        if attr_major {
            values[attr * candidates + candidate]
        } else {
            values[candidate * attrs + attr]
        }
    };
    let mut out = Vec::new();
    for cand in 0..candidates {
        let (cx, cy, w, h, obj, class_offset) = if has_objectness {
            (
                get(cand, 0),
                get(cand, 1),
                get(cand, 2),
                get(cand, 3),
                get(cand, 4),
                expected_attrs,
            )
        } else {
            (
                get(cand, 0),
                get(cand, 1),
                get(cand, 2),
                get(cand, 3),
                1.0,
                expected_attrs,
            )
        };
        let mut best_score = f32::NEG_INFINITY;
        let mut best_class = 0usize;
        for class_idx in 0..class_count {
            let s = get(cand, class_offset + class_idx);
            if s > best_score {
                best_score = s;
                best_class = class_idx;
            }
        }
        let score = if has_objectness {
            obj * best_score
        } else {
            best_score
        };
        if !score.is_finite() || score < confidence_threshold {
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
            score,
            best_class as i64,
        ) {
            out.push(detection);
        }
    }
    Some(out)
}

fn decode_flat_shape(shape: &[usize], values_len: usize) -> bool {
    if values_len == 0 || !values_len.is_multiple_of(6) {
        return false;
    }
    if shape.len() == 2 {
        shape[1] == 6 && shape[0].saturating_mul(6) == values_len
    } else if shape.len() == 3 {
        shape[0] == 1 && shape[2] == 6 && shape[1].saturating_mul(6) == values_len
    } else {
        false
    }
}

fn flat_values_look_like_decoded_boxes(values: &[f32]) -> bool {
    if values.is_empty() || !values.len().is_multiple_of(6) {
        return false;
    }
    values.chunks_exact(6).all(|row| {
        row.iter().all(|value| value.is_finite())
            && (row[5] - row[5].round()).abs() < 1e-2
            && row[2] + 1e-3 >= row[0]
            && row[3] + 1e-3 >= row[1]
    })
}

fn yolox_raw_grid_candidates(width: u32, height: u32) -> usize {
    [8u32, 16, 32]
        .iter()
        .map(|&stride| ((width / stride) as usize) * ((height / stride) as usize))
        .sum()
}

fn decode_yolox_raw(
    values: &[f32],
    shape: &[usize],
    mapping: &ImageMapping,
    confidence_threshold: f32,
) -> Option<Vec<Detection>> {
    let (attrs, candidates, attr_major) = matrix_dims(shape, values.len())?;
    if attrs < 6 || candidates == 0 || candidates > MAX_ONNX_CANDIDATES {
        return None;
    }
    if candidates != yolox_raw_grid_candidates(mapping.input_width, mapping.input_height) {
        return None;
    }
    let class_count = attrs - 5;
    let get = |candidate: usize, attr: usize| -> f32 {
        if attr_major {
            values[attr * candidates + candidate]
        } else {
            values[candidate * attrs + attr]
        }
    };
    let mut out = Vec::new();
    let mut candidate = 0usize;
    for stride in [8u32, 16, 32] {
        let grid_w = (mapping.input_width / stride) as usize;
        let grid_h = (mapping.input_height / stride) as usize;
        let stride_f = stride as f32;
        for gy in 0..grid_h {
            for gx in 0..grid_w {
                let tx = get(candidate, 0);
                let ty = get(candidate, 1);
                let tw = get(candidate, 2);
                let th = get(candidate, 3);
                let obj = get(candidate, 4);
                if tx.is_finite()
                    && ty.is_finite()
                    && tw.is_finite()
                    && th.is_finite()
                    && obj.is_finite()
                {
                    let mut best_score = f32::NEG_INFINITY;
                    let mut best_class = 0usize;
                    for class_idx in 0..class_count {
                        let score = get(candidate, 5 + class_idx);
                        if score > best_score {
                            best_score = score;
                            best_class = class_idx;
                        }
                    }
                    let score = obj * best_score;
                    if score.is_finite() && score >= confidence_threshold {
                        let cx = (tx + gx as f32) * stride_f;
                        let cy = (ty + gy as f32) * stride_f;
                        let w = tw.clamp(-50.0, 50.0).exp() * stride_f;
                        let h = th.clamp(-50.0, 50.0).exp() * stride_f;
                        if let Some(detection) = detection_from_model_corners(
                            mapping,
                            cx - w / 2.0,
                            cy - h / 2.0,
                            cx + w / 2.0,
                            cy + h / 2.0,
                            score,
                            best_class as i64,
                        ) {
                            out.push(detection);
                        }
                    }
                }
                candidate += 1;
            }
        }
    }
    Some(out)
}

fn decode_detections(
    values: &[f32],
    shape: &[usize],
    mapping: &ImageMapping,
    net_type: &str,
    confidence_threshold: f32,
    output_schema: &str,
) -> Option<Vec<Detection>> {
    let net_type = net_type.trim().to_ascii_lowercase();
    let output_schema = output_schema.trim().to_ascii_lowercase();
    let allows_flat = matches!(net_type.as_str(), "yolox" | "yolo-nas");
    if matches!(output_schema.as_str(), "flat")
        || (output_schema == "auto"
            && allows_flat
            && decode_flat_shape(shape, values.len())
            && flat_values_look_like_decoded_boxes(values))
    {
        if !decode_flat_shape(shape, values.len()) {
            return None;
        }
        return decode_flat_boxes(values, mapping, confidence_threshold);
    }
    if output_schema == "yolox-raw"
        || (output_schema == "auto"
            && net_type == "yolox"
            && matrix_dims(shape, values.len()).is_some_and(|(attrs, candidates, _)| {
                attrs >= 6
                    && candidates
                        == yolox_raw_grid_candidates(mapping.input_width, mapping.input_height)
            }))
    {
        return decode_yolox_raw(values, shape, mapping, confidence_threshold);
    }
    if matches!(output_schema.as_str(), "yolox-raw") {
        return None;
    }
    let has_objectness = match net_type.as_str() {
        "yolox" | "yolov4" => true,
        "yolov5" | "yolov6" | "yolov7" | "yolov8" | "yolov9" | "yolov10" | "yolov11"
        | "yolo-nas" => false,
        _ => return None,
    };
    decode_yolo_matrix(values, shape, mapping, confidence_threshold, has_objectness)
}

fn detect_with_dimensions(
    input: &[u8],
    config: &DetectConfig<'_>,
    input_width: u32,
    input_height: u32,
) -> Result<Vec<Detection>, OnnxError> {
    let input_width = input_width.max(1);
    let input_height = input_height.max(1);
    let _slot = acquire_inference_slot()?;
    let letterbox_top_left = config.net_type.trim().eq_ignore_ascii_case("yolox");
    let (tensor, mapping) = prepare_image_tensor(
        input,
        input_width,
        input_height,
        config.swap_rb,
        config.normalization,
        config.layout,
        config.letterbox.then_some(letterbox_top_left),
    )?;
    let session = session(config.model_path, config.threads)?;
    let mut session = session
        .lock()
        .map_err(|_| OnnxError::Inference("ONNX session is poisoned".to_string()))?;
    let (shape, values) = first_float_output(&mut session, tensor)?;
    let detections = decode_detections(
        &values,
        &shape,
        &mapping,
        config.net_type,
        config.confidence_threshold,
        config.output_schema,
    )
    .ok_or(OnnxError::Output)?;
    Ok(nms(detections, config.nms_threshold))
}

pub fn detect_with_config(
    input: &[u8],
    config: &DetectConfig<'_>,
) -> Result<Vec<Detection>, OnnxError> {
    let input_size = config.input_size.max(1);
    detect_with_dimensions(input, config, input_size, input_size)
}

pub fn classify_with_config(
    input: &[u8],
    config: &ClassifyConfig<'_>,
) -> Result<Vec<Classification>, OnnxError> {
    let input_size = config.input_size.max(1);
    let _slot = acquire_inference_slot()?;
    let (tensor, _, _) = image_tensor_with(
        input,
        input_size,
        input_size,
        false,
        config.normalization,
        config.layout,
    )?;
    let session = session(config.model_path, config.threads)?;
    let mut session = session
        .lock()
        .map_err(|_| OnnxError::Inference("ONNX session is poisoned".to_string()))?;
    let (shape, values) = first_float_output(&mut session, tensor)?;
    if values.is_empty() {
        return Err(OnnxError::Output);
    }
    let output_type = config.output_type.trim().to_ascii_lowercase();
    let pair_layout = values.len() > 2 && shape.last() == Some(&2);
    let pair_mode = match output_type.as_str() {
        "pairs" => true,
        "logits" | "probabilities" => false,
        "auto" => pair_layout,
        _ => return Err(OnnxError::Output),
    };
    if pair_mode {
        if !pair_layout || !values.len().is_multiple_of(2) {
            return Err(OnnxError::Output);
        }
        let looks_like_class_pairs = values.chunks_exact(2).all(|pair| {
            pair[0].is_finite()
                && (pair[0] - pair[0].round()).abs() < 1e-3
                && pair[1].is_finite()
                && (0.0..=1.0).contains(&pair[1])
        });
        if !looks_like_class_pairs {
            return Err(OnnxError::Output);
        }
        return Ok(values
            .chunks_exact(2)
            .map(|value| Classification {
                class_id: value[0].round() as i64,
                score: value[1],
            })
            .collect());
    }
    if values.iter().any(|value| !value.is_finite()) {
        return Err(OnnxError::Output);
    }
    let all_probabilities = values.iter().all(|v| (0.0..=1.0).contains(v));
    let use_softmax = match output_type.as_str() {
        "logits" => true,
        "probabilities" => false,
        _ => !all_probabilities,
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
) -> Result<Vec<Detection>, OnnxError> {
    detect_with_dimensions(
        input,
        &DetectConfig {
            model_path,
            net_type: "yolox",
            input_size: input_width.max(input_height).max(1),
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
) -> Result<Vec<Classification>, OnnxError> {
    let _ = (input_width, input_height);
    classify_with_config(
        input,
        &ClassifyConfig {
            model_path,
            input_size: input_width.max(input_height).max(1),
            threads,
            normalization: "half",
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
            input_width,
            input_height,
            scale_x: input_width as f32 / source_width.max(1) as f32,
            scale_y: input_height as f32 / source_height.max(1) as f32,
            offset_x: 0.0,
            offset_y: 0.0,
        }
    }

    #[test]
    fn decodes_yolov8_style_output_and_applies_nms() {
        // shape [1, attrs=6 (4 box + 2 classes), candidates=10], attr-major
        let mut values = vec![0.0f32; 6 * 10];
        // candidate 0: box center (100,100) size 50x50, class 0 score 0.9
        values[0] = 100.0;
        values[10] = 100.0;
        values[20] = 50.0;
        values[30] = 50.0;
        values[40] = 0.9;
        values[50] = 0.1;
        // candidate 1: overlapping same class lower score
        values[1] = 102.0;
        values[11] = 100.0;
        values[21] = 50.0;
        values[31] = 50.0;
        values[41] = 0.8;
        values[51] = 0.1;
        let mapping = stretch_mapping(100, 50, 200, 200);
        let dets =
            decode_yolo_matrix(&values, &[1, 6, 10], &mapping, 0.25, false).expect("yolo output");
        assert_eq!(dets.len(), 2);
        let kept = nms(dets, 0.4);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].class_id, 0);
        assert!((kept[0].score - 0.9).abs() < 1e-6);
        // coordinates scale by source/input_size per axis (0.5x and 0.25x)
        assert!((kept[0].x - 37.5).abs() < 1e-4);
        assert!((kept[0].y - 18.75).abs() < 1e-4);
        assert!((kept[0].width - 25.0).abs() < 1e-4);
        assert!((kept[0].height - 12.5).abs() < 1e-4);
    }

    #[test]
    fn decodes_flat_detection_boxes_and_filters_confidence() {
        let values = vec![
            10.0, 20.0, 30.0, 40.0, 0.75, 2.0, // kept
            10.0, 20.0, 30.0, 40.0, 0.10, 2.0, // below threshold
        ];
        let mapping = stretch_mapping(100, 100, 100, 100);
        let dets = decode_flat_boxes(&values, &mapping, 0.25).expect("flat output");
        assert_eq!(dets.len(), 1);
        assert_eq!(dets[0].class_id, 2);
        assert_eq!(dets[0].width, 20.0);
        assert_eq!(dets[0].height, 20.0);
    }

    #[test]
    fn keeps_yolox_flat_boxes_and_matrix_outputs_distinct() {
        let flat = vec![
            10.0, 20.0, 30.0, 40.0, 0.75, 2.0, 5.0, 6.0, 15.0, 16.0, 0.5, 1.0,
        ];
        let mapping = stretch_mapping(100, 100, 100, 100);
        let dets = decode_detections(&flat, &[1, 2, 6], &mapping, "yolox", 0.25, "flat")
            .expect("flat yolox");
        assert_eq!(dets.len(), 2);
        assert_eq!(dets[0].class_id, 2);
        assert_eq!(dets[0].width, 20.0);

        // Matrix rows with continuous scores must not be mistaken for flat boxes.
        let mut matrix = vec![0.0f32; 10 * 6];
        matrix[0..6].copy_from_slice(&[20.0, 20.0, 20.0, 20.0, 0.9, 0.9]);
        matrix[6..12].copy_from_slice(&[21.0, 20.0, 20.0, 20.0, 0.9, 0.85]);
        let dets = decode_detections(&matrix, &[1, 10, 6], &mapping, "yolox", 0.25, "matrix")
            .expect("matrix yolox");
        assert_eq!(dets.len(), 2);
        assert_eq!(dets[0].class_id, 0);
        assert_eq!(dets[0].width, 20.0);
    }

    #[test]
    fn evicts_least_recently_used_sessions() {
        let path = format!(
            "{}/tests/fixtures/onnx/classifier_pairs.onnx",
            env!("CARGO_MANIFEST_DIR")
        );
        std::env::set_var("IMGPROXY_ONNX_MAX_SESSIONS", "2");
        {
            let mut cache = sessions().lock().expect("session cache");
            cache.entries.clear();
        }
        let _ = session(&path, 1).expect("session 1");
        let _ = session(&path, 2).expect("session 2");
        let _ = session(&path, 1).expect("touch session 1");
        let _ = session(&path, 3).expect("session 3 evicts lru");
        {
            let cache = sessions().lock().expect("session cache");
            assert_eq!(cache.len(), 2);
            assert!(cache.entries.keys().any(|key| key.ends_with("\u{0}3")));
            assert!(!cache.entries.keys().any(|key| key.ends_with("\u{0}2")));
        }
        std::env::remove_var("IMGPROXY_ONNX_MAX_SESSIONS");
    }

    #[test]
    fn normalizes_input_modes() {
        assert_eq!(normalize_component(255.0, 0, "half"), 1.0);
        assert_eq!(normalize_component(127.5, 0, "full"), 0.0);
        assert!(normalize_component(255.0, 0, "none") == 255.0);
        assert!((normalize_component(0.0, 0, "imagenet") - (-2.117904)).abs() < 1e-4);
    }
}
