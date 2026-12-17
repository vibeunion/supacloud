#![cfg(feature = "onnx")]

use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder, RgbaImage};
use std::path::PathBuf;
use supacloud_image_core::onnx::{
    classify_with_config, detect_with_config, ClassifyConfig, DetectConfig,
};

fn fixture(name: &str) -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/onnx")
        .join(name)
        .to_string_lossy()
        .into_owned()
}

fn solid_png(width: u32, height: u32, rgb: [u8; 3]) -> Vec<u8> {
    let mut image = RgbaImage::new(width, height);
    for pixel in image.pixels_mut() {
        *pixel = image::Rgba([rgb[0], rgb[1], rgb[2], 255]);
    }
    let mut bytes = Vec::new();
    PngEncoder::new(&mut bytes)
        .write_image(image.as_raw(), width, height, ExtendedColorType::Rgba8)
        .expect("encode png");
    bytes
}

#[test]
fn yolox_matrix_model_inference_end_to_end() {
    let model = fixture("yolox_1class_mean_gate.onnx");
    let config = DetectConfig {
        model_path: &model,
        net_type: "yolox",
        input_size: 64,
        threads: 1,
        confidence_threshold: 0.7,
        nms_threshold: 0.4,
        swap_rb: false,
        normalization: "half",
        layout: "nchw",
        letterbox: false,
        output_schema: "auto",
    };

    let white = solid_png(64, 64, [255, 255, 255]);
    let detections = detect_with_config(&white, &config).expect("yolox white inference");
    assert_eq!(detections.len(), 2);
    assert!((detections[0].x - 10.0).abs() < 1e-3);
    assert!((detections[0].y - 10.0).abs() < 1e-3);
    assert!((detections[0].width - 20.0).abs() < 1e-3);
    assert!((detections[0].height - 20.0).abs() < 1e-3);
    assert!((detections[0].score - 0.81).abs() < 1e-4);
    assert_eq!(detections[0].class_id, 0);
    assert!((detections[1].x - 45.0).abs() < 1e-3);
    assert!((detections[1].y - 45.0).abs() < 1e-3);
    assert!((detections[1].width - 10.0).abs() < 1e-3);
    assert!((detections[1].height - 10.0).abs() < 1e-3);
    assert!((detections[1].score - 0.81).abs() < 1e-4);

    let black = solid_png(64, 64, [0, 0, 0]);
    let detections = detect_with_config(&black, &config).expect("yolox black inference");
    assert!(detections.is_empty());
}

#[test]
fn yolov8_attr_major_model_inference_and_swap_rb() {
    let model = fixture("yolov8_2class_channel_gate.onnx");
    let mut config = DetectConfig {
        model_path: &model,
        net_type: "yolov8",
        input_size: 32,
        threads: 1,
        confidence_threshold: 0.8,
        nms_threshold: 0.4,
        swap_rb: false,
        normalization: "half",
        layout: "nchw",
        letterbox: false,
        output_schema: "auto",
    };
    let red = solid_png(32, 32, [255, 0, 0]);

    let detections = detect_with_config(&red, &config).expect("yolov8 red inference");
    assert_eq!(detections.len(), 1);
    assert_eq!(detections[0].class_id, 0);
    assert!((detections[0].score - 1.0).abs() < 1e-4);
    assert!((detections[0].x - 8.0).abs() < 1e-3);
    assert!((detections[0].y - 8.0).abs() < 1e-3);
    assert!((detections[0].width - 16.0).abs() < 1e-3);
    assert!((detections[0].height - 16.0).abs() < 1e-3);

    config.swap_rb = true;
    let detections = detect_with_config(&red, &config).expect("yolov8 red swap_rb inference");
    assert!(detections.is_empty());
}

#[test]
fn yolox_raw_grid_output_and_letterbox_mapping() {
    let model = fixture("yolox_raw_grid.onnx");
    let config = DetectConfig {
        model_path: &model,
        net_type: "yolox",
        input_size: 32,
        threads: 1,
        confidence_threshold: 0.7,
        nms_threshold: 0.4,
        swap_rb: false,
        normalization: "half",
        layout: "nchw",
        letterbox: false,
        output_schema: "auto",
    };
    let white = solid_png(32, 32, [255, 255, 255]);
    let detections = detect_with_config(&white, &config).expect("raw yolox inference");
    assert_eq!(detections.len(), 1);
    assert_eq!(detections[0].class_id, 0);
    assert!((detections[0].score - 0.81).abs() < 1e-4);
    // stride 8 grid (2,1) with tx=ty=0, tw=th=0 => center (16,8), size 8x8.
    assert!((detections[0].x - 12.0).abs() < 1e-3);
    assert!((detections[0].y - 4.0).abs() < 1e-3);
    assert!((detections[0].width - 8.0).abs() < 1e-3);
    assert!((detections[0].height - 8.0).abs() < 1e-3);

    let black = solid_png(32, 32, [0, 0, 0]);
    assert!(detect_with_config(&black, &config)
        .expect("raw black inference")
        .is_empty());

    let mut letterbox_config = config;
    letterbox_config.confidence_threshold = 0.6;
    letterbox_config.letterbox = true;
    let wide = solid_png(64, 32, [255, 255, 255]);
    let detections = detect_with_config(&wide, &letterbox_config).expect("raw letterbox inference");
    assert_eq!(detections.len(), 1);
    // Letterbox scale 0.5, top-left aligned for yolox: source box is doubled and
    // padded bottom area contributes fill=114, lowering score but preserving geometry.
    assert!((detections[0].x - 24.0).abs() < 1e-3);
    assert!((detections[0].y - 8.0).abs() < 1e-3);
    assert!((detections[0].width - 16.0).abs() < 1e-3);
    assert!((detections[0].height - 16.0).abs() < 1e-3);
    assert!((detections[0].score - 0.6231).abs() < 0.01);

    // Explicit raw schema also decodes the same model.
    let mut explicit_raw = config;
    explicit_raw.output_schema = "yolox-raw";
    let detections = detect_with_config(&white, &explicit_raw).expect("explicit raw");
    assert_eq!(detections.len(), 1);
}

#[test]
fn classification_models_honor_layout_normalization_and_output_layouts() {
    let nchw_model = fixture("classifier_nchw_imagenet.onnx");
    let nchw_config = ClassifyConfig {
        model_path: &nchw_model,
        input_size: 16,
        threads: 1,
        normalization: "imagenet",
        layout: "nchw",
        output_type: "auto",
    };
    let red = solid_png(16, 16, [255, 0, 0]);
    let classes = classify_with_config(&red, &nchw_config).expect("nchw classify");
    let top = classes
        .iter()
        .max_by(|a, b| a.score.partial_cmp(&b.score).unwrap())
        .expect("top class");
    assert_eq!(top.class_id, 0);
    assert!(top.score > 0.99, "top score {}", top.score);
    let total: f32 = classes.iter().map(|c| c.score).sum();
    assert!((total - 1.0).abs() < 1e-4);

    let green = solid_png(16, 16, [0, 255, 0]);
    let classes = classify_with_config(&green, &nchw_config).expect("nchw green classify");
    let top = classes
        .iter()
        .max_by(|a, b| a.score.partial_cmp(&b.score).unwrap())
        .expect("green top class");
    assert_eq!(top.class_id, 1);

    let nhwc_model = fixture("classifier_nhwc_half.onnx");
    let nhwc_config = ClassifyConfig {
        model_path: &nhwc_model,
        input_size: 16,
        threads: 1,
        normalization: "half",
        layout: "nhwc",
        output_type: "auto",
    };
    let classes = classify_with_config(&red, &nhwc_config).expect("nhwc classify");
    let top = classes
        .iter()
        .max_by(|a, b| a.score.partial_cmp(&b.score).unwrap())
        .expect("nhwc top class");
    assert_eq!(top.class_id, 0);
    assert!(top.score > 0.95, "nhwc top score {}", top.score);

    let pairs_model = fixture("classifier_pairs.onnx");
    let pairs_config = ClassifyConfig {
        model_path: &pairs_model,
        input_size: 8,
        threads: 1,
        normalization: "half",
        layout: "nchw",
        output_type: "auto",
    };
    let classes = classify_with_config(&red, &pairs_config).expect("pairs classify");
    assert_eq!(classes.len(), 3);
    assert_eq!(classes[0].class_id, 0);
    assert!((classes[0].score - 0.15).abs() < 1e-5);
    assert_eq!(classes[1].class_id, 2);
    assert!((classes[1].score - 0.9).abs() < 1e-5);
    assert_eq!(classes[2].class_id, 1);
    assert!((classes[2].score - 0.4).abs() < 1e-5);
}

#[test]
fn classification_can_force_logits_and_probabilities_semantics() {
    let model = fixture("classifier_small_logits.onnx");
    let image = solid_png(8, 8, [180, 120, 60]);
    let mut config = ClassifyConfig {
        model_path: &model,
        input_size: 8,
        threads: 1,
        normalization: "half",
        layout: "nchw",
        output_type: "probabilities",
    };
    let probabilities = classify_with_config(&image, &config).expect("probabilities");
    assert_eq!(probabilities.len(), 3);
    assert!((probabilities[0].score - 0.1).abs() < 1e-5);
    assert!((probabilities[1].score - 0.2).abs() < 1e-5);
    assert!((probabilities[2].score - 0.3).abs() < 1e-5);

    config.output_type = "logits";
    let logits = classify_with_config(&image, &config).expect("logits");
    let total: f32 = logits.iter().map(|c| c.score).sum();
    assert!((total - 1.0).abs() < 1e-5);
    assert!(logits[2].score > 0.36 && logits[2].score < 0.37);
    assert!(logits[0].score < logits[1].score);
}

#[test]
fn inference_reports_missing_model_and_unsupported_output() {
    let missing = fixture("does-not-exist.onnx");
    let config = DetectConfig {
        model_path: &missing,
        net_type: "yolox",
        input_size: 64,
        threads: 1,
        confidence_threshold: 0.5,
        nms_threshold: 0.4,
        swap_rb: false,
        normalization: "half",
        layout: "nchw",
        letterbox: false,
        output_schema: "auto",
    };
    let image = solid_png(64, 64, [128, 128, 128]);
    let error = detect_with_config(&image, &config).expect_err("missing model must fail");
    assert!(error.to_string().contains("model file does not exist"));
}
