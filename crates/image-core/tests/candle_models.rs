#![cfg(feature = "candle")]

use image::codecs::png::PngEncoder;
use image::{ExtendedColorType, ImageEncoder, RgbaImage};
use std::path::Path;
use supacloud_image_core::candle::{
    classify_with_config, detect_with_config, ClassifyConfig, DetectConfig,
};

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

struct TensorBuilder {
    tensors: Vec<(String, Vec<usize>, Vec<f32>)>,
}

impl TensorBuilder {
    fn new() -> Self {
        Self {
            tensors: Vec::new(),
        }
    }

    fn push(&mut self, name: impl Into<String>, shape: Vec<usize>, values: Vec<f32>) {
        let expected: usize = shape.iter().product();
        assert_eq!(expected, values.len(), "tensor shape mismatch");
        self.tensors.push((name.into(), shape, values));
    }

    fn push_bn(&mut self, prefix: &str, channels: usize, weight_ch0: f32) {
        let mut w = vec![1.0; channels];
        if channels > 0 {
            w[0] = weight_ch0;
        }
        self.push(format!("{prefix}.weight"), vec![channels], w);
        self.push(
            format!("{prefix}.bias"),
            vec![channels],
            vec![0.0; channels],
        );
        self.push(
            format!("{prefix}.running_mean"),
            vec![channels],
            vec![0.0; channels],
        );
        self.push(
            format!("{prefix}.running_var"),
            vec![channels],
            vec![1.0; channels],
        );
    }

    fn push_conv_block(
        &mut self,
        prefix: &str,
        c_in: usize,
        c_out: usize,
        k: usize,
        src_ch: Option<usize>,
    ) {
        let mut weight = vec![0.0; c_out * c_in * k * k];
        if let Some(in_ch) = src_ch {
            let cy = k / 2;
            let cx = k / 2;
            let idx = (in_ch * k + cy) * k + cx;
            weight[idx] = 1.0;
        }
        self.push(
            format!("{prefix}.conv.weight"),
            vec![c_out, c_in, k, k],
            weight,
        );
        // silu(1.279 / sqrt(1.001)) ~= 1.0, silu(0.0) == 0.0
        self.push_bn(&format!("{prefix}.bn"), c_out, 1.279);
    }

    fn push_c2f(
        &mut self,
        prefix: &str,
        c_in: usize,
        c_out: usize,
        n: usize,
        src_ch: Option<usize>,
    ) {
        let c = c_out / 2;
        self.push_conv_block(&format!("{prefix}.cv1"), c_in, 2 * c, 1, src_ch);
        for i in 0..n {
            let bp = format!("{prefix}.bottleneck.{i}");
            self.push_conv_block(&format!("{bp}.cv1"), c, c, 3, None);
            self.push_conv_block(&format!("{bp}.cv2"), c, c, 3, None);
        }
        self.push_conv_block(
            &format!("{prefix}.cv2"),
            (2 + n) * c,
            c_out,
            1,
            src_ch.map(|_| 0),
        );
    }

    fn push_ln(&mut self, prefix: &str, dim: usize) {
        self.push(format!("{prefix}.weight"), vec![dim], vec![1.0; dim]);
        self.push(format!("{prefix}.bias"), vec![dim], vec![0.0; dim]);
    }

    fn write_to(&self, path: &Path) {
        let mut data = Vec::new();
        let mut header = serde_json::Map::new();
        for (name, shape, values) in &self.tensors {
            let start = data.len();
            for v in values {
                data.extend_from_slice(&v.to_le_bytes());
            }
            let end = data.len();
            header.insert(
                name.clone(),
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
}

/// Builds a deterministic micro-YOLOv8 checkpoint using exact `lmz/candle-yolo-v8` tensor names.
/// Channel 0 carries input red intensity through P5 -> fpn.n6 -> head.cv3.2 with box size 16x16.
fn write_micro_yolov8(path: &Path) {
    let (c_b1, c_b2, f1, f2, f3) = (4usize, 8, 16, 32, 32);
    let (n_short, n_long, dfl_ch, nc) = (1usize, 2, 4, 2);
    let c1 = f1.max(nc);
    let c2 = (f1 / 4).max(dfl_ch * 4);
    let mut b = TensorBuilder::new();

    // Backbone (pass channel 0 from input through P5)
    b.push_conv_block("net.b1.0", 3, c_b1, 3, Some(0));
    b.push_conv_block("net.b1.1", c_b1, c_b2, 3, Some(0));
    b.push_c2f("net.b2.0", c_b2, c_b2, n_short, Some(0));
    b.push_conv_block("net.b2.1", c_b2, f1, 3, Some(0));
    b.push_c2f("net.b2.2", f1, f1, n_long, Some(0));
    b.push_conv_block("net.b3.0", f1, f2, 3, Some(0));
    b.push_c2f("net.b3.1", f2, f2, n_long, Some(0));
    b.push_conv_block("net.b4.0", f2, f3, 3, Some(0));
    b.push_c2f("net.b4.1", f3, f3, n_short, Some(0));
    // SPPF: cv1 passes ch0; cv2 takes unpooled xs ch0
    b.push_conv_block("net.b5.0.cv1", f3, f3 / 2, 1, Some(0));
    b.push_conv_block("net.b5.0.cv2", (f3 / 2) * 4, f3, 1, Some(0));

    // Neck: fpn.n6 concatenates [n5(head_2), P5], so source channel for P5 ch0 is `f2`
    b.push_c2f("fpn.n1", f3 + f2, f2, n_short, None);
    b.push_c2f("fpn.n2", f2 + f1, f1, n_short, None);
    b.push_conv_block("fpn.n3", f1, f1, 3, None);
    b.push_c2f("fpn.n4", f1 + f2, f2, n_short, None);
    b.push_conv_block("fpn.n5", f2, f2, 3, None);
    b.push_c2f("fpn.n6", f2 + f3, f3, n_short, Some(f2));

    // DFL conv: [0.0, 1.0, 2.0, 3.0]
    b.push(
        "head.dfl.conv.weight",
        vec![1, dfl_ch, 1, 1],
        vec![0.0, 1.0, 2.0, 3.0],
    );

    let filters = [f1, f2, f3];
    for (i, &fi) in filters.iter().enumerate() {
        // Box branch: softmax([ln(3), 0, -20, -20]) = [0.75, 0.25, 0, 0] -> distance 0.25 * 32 = 8px
        b.push_conv_block(&format!("head.cv2.{i}.0"), fi, c2, 3, None);
        b.push_conv_block(&format!("head.cv2.{i}.1"), c2, c2, 3, None);
        b.push(
            format!("head.cv2.{i}.2.weight"),
            vec![4 * dfl_ch, c2, 1, 1],
            vec![0.0; 4 * dfl_ch * c2],
        );
        let mut dfl_bias = vec![0.0; 4 * dfl_ch];
        for side in 0..4 {
            dfl_bias[side * dfl_ch] = 1.098_612_3;
            dfl_bias[side * dfl_ch + 1] = 0.0;
            dfl_bias[side * dfl_ch + 2] = -20.0;
            dfl_bias[side * dfl_ch + 3] = -20.0;
        }
        b.push(format!("head.cv2.{i}.2.bias"), vec![4 * dfl_ch], dfl_bias);

        // Class branch: only head index 2 (stride 32) activates on ch0
        if i == 2 {
            b.push_conv_block(&format!("head.cv3.{i}.0"), fi, c1, 3, Some(0));
            b.push_conv_block(&format!("head.cv3.{i}.1"), c1, c1, 3, Some(0));
            let mut cls_w = vec![0.0; nc * c1];
            cls_w[0] = 20.0;
            b.push(format!("head.cv3.{i}.2.weight"), vec![nc, c1, 1, 1], cls_w);
            b.push(format!("head.cv3.{i}.2.bias"), vec![nc], vec![-10.0, -20.0]);
        } else {
            b.push_conv_block(&format!("head.cv3.{i}.0"), fi, c1, 3, None);
            b.push_conv_block(&format!("head.cv3.{i}.1"), c1, c1, 3, None);
            b.push(
                format!("head.cv3.{i}.2.weight"),
                vec![nc, c1, 1, 1],
                vec![0.0; nc * c1],
            );
            b.push(format!("head.cv3.{i}.2.bias"), vec![nc], vec![-20.0, -20.0]);
        }
    }

    b.write_to(path);
}

fn write_tiny_resnet_rgb(path: &Path, num_classes: usize, bias_override: Option<Vec<f32>>) {
    let mut b = TensorBuilder::new();
    let mut stem = vec![0.0; 4 * 3 * 7 * 7];
    let mut fc_w = vec![0.0; num_classes * 4];
    if bias_override.is_none() {
        for c in 0..3 {
            stem[((c * 3 + c) * 7 + 3) * 7 + 3] = 1.0;
            if c < num_classes {
                fc_w[c * 4 + c] = 5.0;
            }
        }
    }
    b.push("conv1.weight", vec![4, 3, 7, 7], stem);
    b.push_bn("bn1", 4, 1.0);
    for stage in 1..=4 {
        let p = format!("layer{stage}.0");
        let stride_ds = stage > 1;
        b.push(
            format!("{p}.conv1.weight"),
            vec![4, 4, 3, 3],
            vec![0.0; 144],
        );
        b.push_bn(&format!("{p}.bn1"), 4, 1.0);
        b.push(
            format!("{p}.conv2.weight"),
            vec![4, 4, 3, 3],
            vec![0.0; 144],
        );
        b.push_bn(&format!("{p}.bn2"), 4, 1.0);
        if stride_ds {
            let mut dw = vec![0.0; 4 * 4];
            for c in 0..4 {
                dw[c * 4 + c] = 1.0;
            }
            b.push(format!("{p}.downsample.0.weight"), vec![4, 4, 1, 1], dw);
            b.push_bn(&format!("{p}.downsample.1"), 4, 1.0);
        }
    }
    b.push("fc.weight", vec![num_classes, 4], fc_w);
    b.push(
        "fc.bias",
        vec![num_classes],
        bias_override.unwrap_or_else(|| vec![0.0; num_classes]),
    );
    b.write_to(path);
}

fn write_tiny_convnext_rgb(path: &Path, use_conv_mlp: bool) {
    let mut b = TensorBuilder::new();
    let mut stem_w = vec![0.0; 4 * 3 * 4 * 4];
    for c in 0..3 {
        stem_w[(c * 3 + c) * 16] = 1.0;
    }
    b.push("stem.0.weight", vec![4, 3, 4, 4], stem_w);
    b.push("stem.0.bias", vec![4], vec![0.0; 4]);
    b.push_ln("stem.1", 4);

    for stage in 0..4 {
        if stage > 0 {
            let dp = format!("stages.{stage}.downsample");
            b.push_ln(&format!("{dp}.0"), 4);
            let mut dw = vec![0.0; 4 * 4 * 2 * 2];
            for c in 0..4 {
                dw[(c * 4 + c) * 4] = 1.0;
            }
            b.push(format!("{dp}.1.weight"), vec![4, 4, 2, 2], dw);
            b.push(format!("{dp}.1.bias"), vec![4], vec![0.0; 4]);
        }
        let bp = format!("stages.{stage}.blocks.0");
        b.push(
            format!("{bp}.conv_dw.weight"),
            vec![4, 1, 7, 7],
            vec![0.0; 4 * 49],
        );
        b.push(format!("{bp}.conv_dw.bias"), vec![4], vec![0.0; 4]);
        b.push_ln(&format!("{bp}.norm"), 4);
        if use_conv_mlp {
            b.push(
                format!("{bp}.mlp.fc1.weight"),
                vec![16, 4, 1, 1],
                vec![0.0; 64],
            );
            b.push(format!("{bp}.mlp.fc1.bias"), vec![16], vec![0.0; 16]);
            b.push(
                format!("{bp}.mlp.fc2.weight"),
                vec![4, 16, 1, 1],
                vec![0.0; 64],
            );
            b.push(format!("{bp}.mlp.fc2.bias"), vec![4], vec![0.0; 4]);
        } else {
            b.push(format!("{bp}.mlp.fc1.weight"), vec![16, 4], vec![0.0; 64]);
            b.push(format!("{bp}.mlp.fc1.bias"), vec![16], vec![0.0; 16]);
            b.push(format!("{bp}.mlp.fc2.weight"), vec![4, 16], vec![0.0; 64]);
            b.push(format!("{bp}.mlp.fc2.bias"), vec![4], vec![0.0; 4]);
        }
    }

    b.push_ln("head.norm", 4);
    let mut fc_w = vec![0.0; 4 * 4];
    for c in 0..3 {
        fc_w[c * 4 + c] = 5.0;
    }
    b.push("head.fc.weight", vec![4, 4], fc_w);
    b.push("head.fc.bias", vec![4], vec![0.0; 4]);
    b.write_to(path);
}

#[test]
fn yolov8_safetensors_inference_swap_rb_and_letterbox() {
    let dir = tempfile::tempdir().expect("tempdir");
    let model_path = dir.path().join("micro_yolov8.safetensors");
    write_micro_yolov8(&model_path);
    let model = model_path.to_string_lossy().into_owned();

    let mut config = DetectConfig {
        model_path: &model,
        net_type: "yolov8",
        input_size: 32,
        threads: 2,
        confidence_threshold: 0.7,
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
    assert!(detections[0].score > 0.99, "score {}", detections[0].score);
    assert!(
        (detections[0].x - 8.0).abs() < 0.25,
        "x {}",
        detections[0].x
    );
    assert!(
        (detections[0].y - 8.0).abs() < 0.25,
        "y {}",
        detections[0].y
    );
    assert!(
        (detections[0].width - 16.0).abs() < 0.25,
        "w {}",
        detections[0].width
    );
    assert!(
        (detections[0].height - 16.0).abs() < 0.25,
        "h {}",
        detections[0].height
    );

    let black = solid_png(32, 32, [0, 0, 0]);
    assert!(detect_with_config(&black, &config)
        .expect("yolov8 black inference")
        .is_empty());

    config.swap_rb = true;
    assert!(detect_with_config(&red, &config)
        .expect("yolov8 swap_rb inference")
        .is_empty());

    // Letterbox: 128x64 -> 64x64 (scale=0.5, pad_x=0, pad_y=16).
    // Stride-32 grid is 2x2: row y=0 samples padded fill (y=0), row y=1 samples active strip
    // (y=32) at both x=0 and x=32, producing two boxes clamped to source height=64.
    config.swap_rb = false;
    config.letterbox = true;
    config.input_size = 64;
    let wide = solid_png(128, 64, [255, 255, 255]);
    let mut detections = detect_with_config(&wide, &config).expect("yolov8 letterbox inference");
    detections.sort_by(|a, b| a.x.partial_cmp(&b.x).unwrap());
    assert_eq!(detections.len(), 2);
    for (det, expected_x) in detections.iter().zip([16.0f32, 80.0f32]) {
        assert!(det.score > 0.99, "score {}", det.score);
        assert!((det.x - expected_x).abs() < 0.5, "x {}", det.x);
        assert!((det.y - 48.0).abs() < 0.5, "y {}", det.y);
        assert!((det.width - 32.0).abs() < 0.5, "w {}", det.width);
        assert!((det.height - 16.0).abs() < 0.5, "h {}", det.height);
    }
}

#[test]
fn resnet_and_convnext_classification_and_output_modes() {
    let dir = tempfile::tempdir().expect("tempdir");

    let resnet_path = dir.path().join("tiny_resnet.safetensors");
    write_tiny_resnet_rgb(&resnet_path, 4, None);
    let resnet_str = resnet_path.to_string_lossy().into_owned();
    let cfg = ClassifyConfig {
        model_path: &resnet_str,
        net_type: "auto",
        input_size: 16,
        threads: 2,
        normalization: "imagenet",
        layout: "nchw",
        output_type: "auto",
    };

    for (rgb, expected_id) in [([255, 0, 0], 0i64), ([0, 255, 0], 1), ([0, 0, 255], 2)] {
        let img = solid_png(16, 16, rgb);
        let classes = classify_with_config(&img, &cfg).expect("resnet classify");
        let top = classes
            .iter()
            .max_by(|a, b| a.score.partial_cmp(&b.score).unwrap())
            .expect("top class");
        assert_eq!(top.class_id, expected_id);
        assert!(top.score > 0.99, "top score {}", top.score);
        let total: f32 = classes.iter().map(|c| c.score).sum();
        assert!((total - 1.0).abs() < 1e-4);
    }

    // Probabilities vs logits mode
    let bias_path = dir.path().join("tiny_resnet_bias.safetensors");
    write_tiny_resnet_rgb(&bias_path, 3, Some(vec![0.1, 0.2, 0.3]));
    let bias_str = bias_path.to_string_lossy().into_owned();
    let sample = solid_png(16, 16, [120, 120, 120]);
    let mut mode_cfg = ClassifyConfig {
        model_path: &bias_str,
        net_type: "resnet",
        input_size: 16,
        threads: 1,
        normalization: "imagenet",
        layout: "nchw",
        output_type: "probabilities",
    };
    let probs = classify_with_config(&sample, &mode_cfg).expect("probabilities");
    assert!((probs[0].score - 0.1).abs() < 1e-5);
    assert!((probs[1].score - 0.2).abs() < 1e-5);
    assert!((probs[2].score - 0.3).abs() < 1e-5);

    mode_cfg.output_type = "logits";
    let logits = classify_with_config(&sample, &mode_cfg).expect("logits");
    let total: f32 = logits.iter().map(|c| c.score).sum();
    assert!((total - 1.0).abs() < 1e-5);
    assert!(logits[2].score > 0.36 && logits[2].score < 0.37);

    // ConvNeXt (linear MLP and conv MLP)
    for (name, use_conv_mlp) in [
        ("convnext_lin.safetensors", false),
        ("convnext_conv.safetensors", true),
    ] {
        let path = dir.path().join(name);
        write_tiny_convnext_rgb(&path, use_conv_mlp);
        let path_str = path.to_string_lossy().into_owned();
        let cn_cfg = ClassifyConfig {
            model_path: &path_str,
            net_type: "auto",
            input_size: 32,
            threads: 1,
            normalization: "imagenet",
            layout: "nchw",
            output_type: "auto",
        };
        let red = solid_png(32, 32, [255, 0, 0]);
        let classes = classify_with_config(&red, &cn_cfg).expect("convnext red");
        let top = classes
            .iter()
            .max_by(|a, b| a.score.partial_cmp(&b.score).unwrap())
            .expect("top class");
        assert_eq!(top.class_id, 0, "{name}");
        assert!(top.score > 0.99, "{name} top score {}", top.score);
    }
}

#[test]
fn rejects_missing_model_invalid_weights_and_unsupported_arch() {
    let img = solid_png(32, 32, [128, 128, 128]);
    let dir = tempfile::tempdir().expect("tempdir");
    let missing = dir
        .path()
        .join("does-not-exist.safetensors")
        .to_string_lossy()
        .into_owned();
    let det_err = detect_with_config(
        &img,
        &DetectConfig {
            model_path: &missing,
            net_type: "yolov8",
            input_size: 32,
            threads: 1,
            confidence_threshold: 0.5,
            nms_threshold: 0.4,
            swap_rb: false,
            normalization: "half",
            layout: "nchw",
            letterbox: false,
            output_schema: "auto",
        },
    )
    .expect_err("missing model must fail");
    assert!(det_err.to_string().contains("model file does not exist"));

    let invalid_weights = dir.path().join("invalid.bin");
    std::fs::write(&invalid_weights, b"not-a-safetensors-file").expect("write invalid weights");
    let invalid_str = invalid_weights.to_string_lossy().into_owned();
    let invalid_err = classify_with_config(
        &img,
        &ClassifyConfig {
            model_path: &invalid_str,
            net_type: "auto",
            input_size: 32,
            threads: 1,
            normalization: "imagenet",
            layout: "nchw",
            output_type: "auto",
        },
    )
    .expect_err("invalid weights file must be rejected");
    assert!(
        invalid_err.to_string().contains(".safetensors"),
        "unexpected error: {invalid_err}"
    );

    let resnet_path = dir.path().join("tiny_resnet.safetensors");
    write_tiny_resnet_rgb(&resnet_path, 4, None);
    let resnet_str = resnet_path.to_string_lossy().into_owned();
    let arch_err = classify_with_config(
        &img,
        &ClassifyConfig {
            model_path: &resnet_str,
            net_type: "resnet18",
            input_size: 32,
            threads: 1,
            normalization: "imagenet",
            layout: "nchw",
            output_type: "auto",
        },
    )
    .expect_err("mismatched resnet18 preset must fail");
    assert!(arch_err.to_string().contains("resnet18"));
}
