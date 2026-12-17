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
use std::sync::{Arc, Mutex, OnceLock};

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
}

#[derive(Debug, Clone, Copy)]
pub struct ClassifyConfig<'a> {
    pub model_path: &'a str,
    pub input_size: u32,
    pub threads: usize,
    pub normalization: &'a str,
    pub layout: &'a str,
}

fn environment() -> Result<&'static ort::environment::Environment, OnnxError> {
    static ENVIRONMENT: OnceLock<Result<ort::environment::Environment, String>> = OnceLock::new();
    ENVIRONMENT
        .get_or_init(|| {
            ort::init()
                .with_name("supacloud-image-core")
                .with_telemetry(false)
                .build()
                .map_err(|error| error.to_string())
        })
        .as_ref()
        .map_err(|error| OnnxError::Runtime(error.clone()))
}

fn sessions() -> &'static Mutex<HashMap<String, Arc<Mutex<Session>>>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Arc<Mutex<Session>>>>> = OnceLock::new();
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn session(model_path: &str, threads: usize) -> Result<Arc<Mutex<Session>>, OnnxError> {
    let path = Path::new(model_path);
    if !path.is_file() {
        return Err(OnnxError::Model(format!(
            "model file does not exist: {model_path}"
        )));
    }
    let key = format!("{model_path}\0{threads}");
    let mut cached = sessions()
        .lock()
        .map_err(|_| OnnxError::Model("ONNX session cache is poisoned".to_string()))?;
    if let Some(session) = cached.get(&key) {
        return Ok(Arc::clone(session));
    }
    let session = Session::builder(environment()?)
        .map_err(|error| OnnxError::Model(error.to_string()))?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|error| OnnxError::Model(error.to_string()))?
        .with_intra_threads(threads.max(1))
        .map_err(|error| OnnxError::Model(error.to_string()))?
        .commit_from_file(path)
        .map_err(|error| OnnxError::Model(error.to_string()))?;
    let session = Arc::new(Mutex::new(session));
    cached.insert(key, Arc::clone(&session));
    Ok(session)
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
    let v = match mode {
        "half" => value / 255.0,
        "full" => value / 127.5 - 1.0,
        "imagenet" => {
            const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
            const STD: [f32; 3] = [0.229, 0.224, 0.225];
            (value / 255.0 - MEAN[channel]) / STD[channel]
        }
        _ => value,
    };
    v
}

fn image_tensor_with(
    input: &[u8],
    width: u32,
    height: u32,
    swap_rb: bool,
    normalization: &str,
    layout: &str,
) -> Result<(Array4<f32>, u32, u32), OnnxError> {
    let image = decode_rgb(input)?;
    let source_width = image.width();
    let source_height = image.height();
    let resized = image::imageops::resize(&image, width, height, FilterType::Triangle);
    let w = width.max(1) as usize;
    let h = height.max(1) as usize;
    let is_nhwc = layout.eq_ignore_ascii_case("nhwc");
    let mut tensor = if is_nhwc {
        Array4::<f32>::zeros((1, h, w, 3))
    } else {
        Array4::<f32>::zeros((1, 3, h, w))
    };
    for y in 0..h {
        for x in 0..w {
            let pixel = resized.get_pixel(x as u32, y as u32);
            let rgb = [pixel[0], pixel[1], pixel[2]];
            for c in 0..3 {
                let v = normalize_component(
                    f32::from(if swap_rb { rgb[2 - c] } else { rgb[c] }),
                    c,
                    normalization,
                );
                if is_nhwc {
                    tensor[[0, y, x, c]] = v;
                } else {
                    tensor[[0, c, y, x]] = v;
                }
            }
        }
    }
    Ok((tensor, source_width, source_height))
}

type OutputTensor = (Vec<usize>, Vec<f32>);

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
    Ok((shape.iter().map(|&v| v as usize).collect(), values.to_vec()))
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

fn nms(mut detections: Vec<Detection>, threshold: f32) -> Vec<Detection> {
    detections.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut kept: Vec<Detection> = Vec::new();
    for det in detections {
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

fn decode_flat_boxes(
    values: &[f32],
    source_width: u32,
    source_height: u32,
    input_width: u32,
    input_height: u32,
    confidence_threshold: f32,
) -> Option<Vec<Detection>> {
    if values.len() % 6 != 0 || values.len() / 6 > MAX_ONNX_CANDIDATES {
        return None;
    }
    let scale_x = source_width as f32 / input_width.max(1) as f32;
    let scale_y = source_height as f32 / input_height.max(1) as f32;
    Some(
        values
            .chunks_exact(6)
            .filter_map(|value| {
                let score = value[4];
                if !value.iter().all(|v| v.is_finite()) || score < confidence_threshold {
                    return None;
                }
                let left = (value[0] * scale_x).clamp(0.0, source_width as f32);
                let top = (value[1] * scale_y).clamp(0.0, source_height as f32);
                let right = (value[2] * scale_x).clamp(left, source_width as f32);
                let bottom = (value[3] * scale_y).clamp(top, source_height as f32);
                Some(Detection {
                    x: left,
                    y: top,
                    width: right - left,
                    height: bottom - top,
                    score,
                    class_id: value[5].round() as i64,
                })
            })
            .collect(),
    )
}

fn decode_yolo_matrix(
    values: &[f32],
    shape: &[usize],
    source_width: u32,
    source_height: u32,
    input_width: u32,
    input_height: u32,
    confidence_threshold: f32,
    has_objectness: bool,
) -> Option<Vec<Detection>> {
    if values.is_empty() {
        return None;
    }
    // Accepted matrix outputs are [1, attributes, candidates] or [1, candidates, attributes].
    let [batch, dim_a, dim_b] = shape else {
        return None;
    };
    if *batch != 1 || dim_a.saturating_mul(*dim_b) != values.len() || dim_a == dim_b {
        return None;
    }
    let expected_attrs = if has_objectness { 5 } else { 4 };
    let (attrs, candidates, attr_major) = if dim_a < dim_b {
        (*dim_a, *dim_b, true)
    } else {
        (*dim_b, *dim_a, false)
    };
    if attrs <= expected_attrs || candidates == 0 || candidates > MAX_ONNX_CANDIDATES {
        return None;
    }
    let class_count = attrs - expected_attrs;
    let scale_x = source_width as f32 / input_width.max(1) as f32;
    let scale_y = source_height as f32 / input_height.max(1) as f32;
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
        let left = ((cx - w / 2.0) * scale_x).clamp(0.0, source_width as f32);
        let top = ((cy - h / 2.0) * scale_y).clamp(0.0, source_height as f32);
        let right = ((cx + w / 2.0) * scale_x).clamp(left, source_width as f32);
        let bottom = ((cy + h / 2.0) * scale_y).clamp(top, source_height as f32);
        out.push(Detection {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
            score,
            class_id: best_class as i64,
        });
    }
    Some(out)
}

fn decode_flat_shape(shape: &[usize], values_len: usize) -> bool {
    if values_len == 0 || values_len % 6 != 0 {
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

fn decode_detections(
    values: &[f32],
    shape: &[usize],
    source_width: u32,
    source_height: u32,
    input_width: u32,
    input_height: u32,
    net_type: &str,
    confidence_threshold: f32,
) -> Option<Vec<Detection>> {
    let net_type = net_type.trim().to_ascii_lowercase();
    let allows_flat = matches!(net_type.as_str(), "yolox" | "yolo-nas");
    if allows_flat && decode_flat_shape(shape, values.len()) {
        return decode_flat_boxes(
            values,
            source_width,
            source_height,
            input_width,
            input_height,
            confidence_threshold,
        );
    }
    let has_objectness = match net_type.as_str() {
        "yolov4" => true,
        "yolov5" | "yolov6" | "yolov7" | "yolov8" | "yolov9" | "yolov10" | "yolov11"
        | "yolo-nas" => false,
        _ => return None,
    };
    decode_yolo_matrix(
        values,
        shape,
        source_width,
        source_height,
        input_width,
        input_height,
        confidence_threshold,
        has_objectness,
    )
}

fn detect_with_dimensions(
    input: &[u8],
    config: &DetectConfig<'_>,
    input_width: u32,
    input_height: u32,
) -> Result<Vec<Detection>, OnnxError> {
    let input_width = input_width.max(1);
    let input_height = input_height.max(1);
    let (tensor, source_width, source_height) = image_tensor_with(
        input,
        input_width,
        input_height,
        config.swap_rb,
        "half",
        "nchw",
    )?;
    let session = session(config.model_path, config.threads)?;
    let mut session = session
        .lock()
        .map_err(|_| OnnxError::Inference("ONNX session is poisoned".to_string()))?;
    let (shape, values) = first_float_output(&mut session, tensor)?;
    let detections = decode_detections(
        &values,
        &shape,
        source_width,
        source_height,
        input_width,
        input_height,
        config.net_type,
        config.confidence_threshold,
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
    let pair_layout = values.len() > 2 && shape.last() == Some(&2);
    if pair_layout {
        let looks_like_class_pairs = values.len() % 2 == 0
            && values.chunks_exact(2).all(|pair| {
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
    let all_probabilities = values
        .iter()
        .all(|v| v.is_finite() && (0.0..=1.0).contains(v));
    let scores: Vec<f32> = if all_probabilities {
        values.clone()
    } else {
        let max = values
            .iter()
            .copied()
            .filter(|v| v.is_finite())
            .fold(f32::NEG_INFINITY, f32::max);
        let exps: Vec<f32> = values
            .iter()
            .map(|v| if v.is_finite() { (*v - max).exp() } else { 0.0 })
            .collect();
        let total: f32 = exps.iter().sum();
        if total > 0.0 {
            exps.into_iter().map(|v| v / total).collect()
        } else {
            vec![0.0; values.len()]
        }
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
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_yolov8_style_output_and_applies_nms() {
        // shape [1, attrs=6 (4 box + 2 classes), candidates=10], attr-major
        let mut values = vec![0.0f32; 6 * 10];
        // candidate 0: box center (100,100) size 50x50, class 0 score 0.9
        values[0 * 10 + 0] = 100.0;
        values[1 * 10 + 0] = 100.0;
        values[2 * 10 + 0] = 50.0;
        values[3 * 10 + 0] = 50.0;
        values[4 * 10 + 0] = 0.9;
        values[5 * 10 + 0] = 0.1;
        // candidate 1: overlapping same class lower score
        values[0 * 10 + 1] = 102.0;
        values[1 * 10 + 1] = 100.0;
        values[2 * 10 + 1] = 50.0;
        values[3 * 10 + 1] = 50.0;
        values[4 * 10 + 1] = 0.8;
        values[5 * 10 + 1] = 0.1;
        let dets = decode_yolo_matrix(&values, &[1, 6, 10], 100, 50, 200, 200, 0.25, false)
            .expect("yolo output");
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
        let dets = decode_flat_boxes(&values, 100, 100, 100, 100, 0.25).expect("flat output");
        assert_eq!(dets.len(), 1);
        assert_eq!(dets[0].class_id, 2);
        assert_eq!(dets[0].width, 20.0);
        assert_eq!(dets[0].height, 20.0);
    }

    #[test]
    fn normalizes_input_modes() {
        assert_eq!(normalize_component(255.0, 0, "half"), 1.0);
        assert_eq!(normalize_component(127.5, 0, "full"), 0.0);
        assert!(normalize_component(255.0, 0, "none") == 255.0);
        assert!((normalize_component(0.0, 0, "imagenet") - (-2.117904)).abs() < 1e-4);
    }
}
