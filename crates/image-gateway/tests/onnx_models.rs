#![cfg(feature = "onnx")]
#![allow(clippy::too_many_arguments)]

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::to_bytes;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder, RgbaImage};
use supacloud_image_gateway::config::ImgproxyConfig;
use supacloud_image_gateway::engine::decode_image;
use supacloud_image_gateway::imgproxy::handler::{handle_imgproxy_request, GatewayState};
use supacloud_image_gateway::imgproxy::signature::sign_path;

const KEY_HEX: &str = "736563726574";
const SALT_HEX: &str = "68656C6C6F";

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
        assert_eq!(expected, values.len());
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

fn write_micro_yolov8(path: &Path) {
    let (c_b1, c_b2, f1, f2, f3) = (4usize, 8, 16, 32, 32);
    let (n_short, n_long, dfl_ch, nc) = (1usize, 2, 4, 2);
    let c1 = f1.max(nc);
    let c2 = (f1 / 4).max(dfl_ch * 4);
    let mut b = TensorBuilder::new();

    b.push_conv_block("net.b1.0", 3, c_b1, 3, Some(0));
    b.push_conv_block("net.b1.1", c_b1, c_b2, 3, Some(0));
    b.push_c2f("net.b2.0", c_b2, c_b2, n_short, Some(0));
    b.push_conv_block("net.b2.1", c_b2, f1, 3, Some(0));
    b.push_c2f("net.b2.2", f1, f1, n_long, Some(0));
    b.push_conv_block("net.b3.0", f1, f2, 3, Some(0));
    b.push_c2f("net.b3.1", f2, f2, n_long, Some(0));
    b.push_conv_block("net.b4.0", f2, f3, 3, Some(0));
    b.push_c2f("net.b4.1", f3, f3, n_short, Some(0));
    b.push_conv_block("net.b5.0.cv1", f3, f3 / 2, 1, Some(0));
    b.push_conv_block("net.b5.0.cv2", (f3 / 2) * 4, f3, 1, Some(0));

    b.push_c2f("fpn.n1", f3 + f2, f2, n_short, None);
    b.push_c2f("fpn.n2", f2 + f1, f1, n_short, None);
    b.push_conv_block("fpn.n3", f1, f1, 3, None);
    b.push_c2f("fpn.n4", f1 + f2, f2, n_short, None);
    b.push_conv_block("fpn.n5", f2, f2, 3, None);
    b.push_c2f("fpn.n6", f2 + f3, f3, n_short, Some(f2));

    b.push(
        "head.dfl.conv.weight",
        vec![1, dfl_ch, 1, 1],
        vec![0.0, 1.0, 2.0, 3.0],
    );

    let filters = [f1, f2, f3];
    for (i, &fi) in filters.iter().enumerate() {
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

fn write_tiny_resnet_rgb(path: &Path) {
    let mut b = TensorBuilder::new();
    let mut stem = vec![0.0; 4 * 3 * 7 * 7];
    let mut fc_w = vec![0.0; 4 * 4];
    for c in 0..3 {
        stem[((c * 3 + c) * 7 + 3) * 7 + 3] = 1.0;
        fc_w[c * 4 + c] = 5.0;
    }
    b.push("conv1.weight", vec![4, 3, 7, 7], stem);
    b.push_bn("bn1", 4, 1.0);
    for stage in 1..=4 {
        let p = format!("layer{stage}.0");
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
        if stage > 1 {
            let mut dw = vec![0.0; 4 * 4];
            for c in 0..4 {
                dw[c * 4 + c] = 1.0;
            }
            b.push(format!("{p}.downsample.0.weight"), vec![4, 4, 1, 1], dw);
            b.push_bn(&format!("{p}.downsample.1"), 4, 1.0);
        }
    }
    b.push("fc.weight", vec![4, 4], fc_w);
    b.push("fc.bias", vec![4], vec![0.0; 4]);
    b.write_to(path);
}

fn write_tiny_convnext_rgb(path: &Path) {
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
        b.push(format!("{bp}.mlp.fc1.weight"), vec![16, 4], vec![0.0; 64]);
        b.push(format!("{bp}.mlp.fc1.bias"), vec![16], vec![0.0; 16]);
        b.push(format!("{bp}.mlp.fc2.weight"), vec![4, 16], vec![0.0; 64]);
        b.push(format!("{bp}.mlp.fc2.bias"), vec![4], vec![0.0; 4]);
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

fn legacy_onnx_fixture(name: &str) -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../image-core/tests/fixtures/onnx")
        .join(name)
        .to_string_lossy()
        .into_owned()
}

fn base_config() -> ImgproxyConfig {
    ImgproxyConfig {
        keys: vec![hex::decode(KEY_HEX).expect("key")],
        salts: vec![hex::decode(SALT_HEX).expect("salt")],
        signature_size: 32,
        ..ImgproxyConfig::default()
    }
}

fn candle_config(dir: &Path) -> ImgproxyConfig {
    let det = dir.join("micro_yolov8.safetensors");
    let cls = dir.join("tiny_resnet.safetensors");
    write_micro_yolov8(&det);
    write_tiny_resnet_rgb(&cls);

    let mut config = base_config();
    config.enable_onnx = true;
    config.object_detection_model_path = det.to_string_lossy().into_owned();
    config.object_detection_net_type = "yolov8".to_string();
    config.object_detection_net_size = 32;
    config.object_detection_confidence = 0.7;
    config.object_detection_nms_threshold = 0.4;
    config.object_class_names = vec!["person".to_string(), "other".to_string()];
    config.classification_model_path = cls.to_string_lossy().into_owned();
    config.classification_net_type = "auto".to_string();
    config.classification_net_size = 16;
    config.classification_threshold = 0.0;
    config.classification_normalization = "imagenet".to_string();
    config.classification_layout = "nchw".to_string();
    config.classification_class_names = vec![
        "red".to_string(),
        "green".to_string(),
        "blue".to_string(),
        "other".to_string(),
    ];
    config
}

fn solid_png(width: u32, height: u32, rgb: [u8; 3]) -> Vec<u8> {
    let mut img = RgbaImage::new(width, height);
    for pixel in img.pixels_mut() {
        *pixel = image::Rgba([rgb[0], rgb[1], rgb[2], 255]);
    }
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(img.as_raw(), width, height, ColorType::Rgba8.into())
        .expect("encode png");
    out
}

fn animated_gif_black_white(width: u32, height: u32) -> Vec<u8> {
    use supacloud_image_gateway::animation::{encode_animated_gif, AnimationFrame};
    use supacloud_image_gateway::watermark::RgbaBuffer;

    let frames = [0u8, 255u8]
        .into_iter()
        .map(|value| AnimationFrame {
            rgba: RgbaBuffer {
                data: vec![value; (width * height * 4) as usize],
                width,
                height,
            },
            delay_ms: 60,
        })
        .collect::<Vec<_>>();
    encode_animated_gif(&frames).expect("encode black/white gif")
}

fn data_source(bytes: &[u8], mime: &str, ext: &str) -> String {
    let data = format!("data:{mime};base64,{}", STANDARD.encode(bytes));
    format!("{}.{ext}", URL_SAFE_NO_PAD.encode(data.as_bytes()))
}

fn sign(config: &ImgproxyConfig, path: &str) -> String {
    let sig = sign_path(
        path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    format!("/{sig}{path}")
}

async fn exec(
    config: &ImgproxyConfig,
    method: Method,
    path: &str,
    headers: HeaderMap,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let state = Arc::new(GatewayState::from_config(config.clone()).expect("gateway state"));
    let uri: Uri = path.parse().expect("valid uri");
    let resp = handle_imgproxy_request(state, method, uri, headers).await;
    let status = resp.status();
    let resp_headers = resp.headers().clone();
    let body = to_bytes(resp.into_body(), 16 * 1024 * 1024)
        .await
        .expect("read body")
        .to_vec();
    (status, resp_headers, body)
}

#[tokio::test]
async fn candle_detection_info_and_processing_use_real_yolov8_model() {
    let dir = tempfile::tempdir().expect("tempdir");
    let config = candle_config(dir.path());
    let png = solid_png(32, 32, [255, 0, 0]);
    let src = data_source(&png, "image/png", "png");

    let path = format!("/do:1/{src}");
    let sig = sign_path(
        &path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (status, _, body) = exec(
        &config,
        Method::GET,
        &format!("/info/{sig}{path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&body).expect("info json");
    let objects = info["objects"].as_array().expect("objects array");
    assert_eq!(objects.len(), 1);
    assert_eq!(objects[0]["class_id"], 0);
    assert_eq!(objects[0]["class_name"], "person");
    assert!(objects[0]["confidence"].as_f64().unwrap() > 0.99);
    assert!((objects[0]["left"].as_f64().unwrap() - 0.25).abs() < 1e-2);
    assert!((objects[0]["top"].as_f64().unwrap() - 0.25).abs() < 1e-2);
    assert!((objects[0]["width"].as_f64().unwrap() - 0.5).abs() < 1e-2);
    assert!((objects[0]["height"].as_f64().unwrap() - 0.5).abs() < 1e-2);

    // Object gravity, object crop, draw/blur detections should all execute the real model.
    let req = sign(&config, &format!("/rs:fill:16:16/g:obj/f:png/{src}"));
    let (status, _, body) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
    assert_eq!(status, StatusCode::OK);
    let decoded = decode_image(&body, None, 0).expect("decode g:obj");
    assert_eq!((decoded.width, decoded.height), (16, 16));

    let req = sign(&config, &format!("/c_obj:1.0/f:png/{src}"));
    let (status, _, body) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
    assert_eq!(status, StatusCode::OK);
    let decoded = decode_image(&body, None, 0).expect("decode c_obj");
    assert_eq!((decoded.width, decoded.height), (16, 16));

    let plain = sign(&config, &format!("/f:png/{src}"));
    let (status, _, plain_body) = exec(&config, Method::GET, &plain, HeaderMap::new()).await;
    assert_eq!(status, StatusCode::OK);
    let draw = sign(&config, &format!("/dd:1/f:png/{src}"));
    let (status, _, draw_body) = exec(&config, Method::GET, &draw, HeaderMap::new()).await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(plain_body, draw_body, "draw_detections must modify pixels");

    let blur = sign(&config, &format!("/bd:5/f:png/{src}"));
    let (status, _, body) = exec(&config, Method::GET, &blur, HeaderMap::new()).await;
    assert_eq!(status, StatusCode::OK);
    let decoded = decode_image(&body, None, 0).expect("decode bd");
    assert_eq!((decoded.width, decoded.height), (32, 32));

    let path = format!("/c:0.5:0.5:obj/{src}");
    let sig = sign_path(
        &path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (status, _, body) = exec(
        &config,
        Method::GET,
        &format!("/info/{sig}{path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&body).expect("crop info json");
    assert!(info["crop"]["width"].as_f64().is_some());
    assert!(info["crop"]["height"].as_f64().is_some());

    // Feature remains explicit: model path without enable_onnx is rejected.
    let mut disabled = config.clone();
    disabled.enable_onnx = false;
    let req = sign(&disabled, &format!("/rs:fill:16:16/g:obj/f:png/{src}"));
    let (status, _, _) = exec(&disabled, Method::GET, &req, HeaderMap::new()).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn candle_classification_supports_resnet_and_convnext() {
    let dir = tempfile::tempdir().expect("tempdir");
    let config = candle_config(dir.path());
    let red = solid_png(32, 32, [255, 0, 0]);
    let src = data_source(&red, "image/png", "png");

    let path = format!("/cl:2/{src}");
    let sig = sign_path(
        &path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (status, _, body) = exec(
        &config,
        Method::GET,
        &format!("/info/{sig}{path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&body).expect("classification info");
    let classes = info["classes"].as_array().expect("classes array");
    assert_eq!(classes.len(), 2);
    assert_eq!(classes[0]["class_id"], 0);
    assert_eq!(classes[0]["name"], "red");
    assert!(classes[0]["confidence"].as_f64().unwrap() > 0.99);

    let path = format!("/cl:2:unknown-class/{src}");
    let sig = sign_path(
        &path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (status, _, body) = exec(
        &config,
        Method::GET,
        &format!("/info/{sig}{path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&body).expect("filtered info");
    assert_eq!(info["classes"].as_array().expect("classes").len(), 0);

    // ConvNeXt via gateway auto-detection
    let cn_path = dir.path().join("tiny_convnext.safetensors");
    write_tiny_convnext_rgb(&cn_path);
    let mut cn_cfg = config.clone();
    cn_cfg.classification_model_path = cn_path.to_string_lossy().into_owned();
    cn_cfg.classification_net_size = 32;
    let path = format!("/cl:2/{src}");
    let sig = sign_path(
        &path,
        &cn_cfg.keys[0],
        &cn_cfg.salts[0],
        cn_cfg.signature_size,
    );
    let (status, _, body) = exec(
        &cn_cfg,
        Method::GET,
        &format!("/info/{sig}{path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&body).expect("convnext info");
    let classes = info["classes"].as_array().expect("classes array");
    assert_eq!(classes[0]["name"], "red");
    assert!(classes[0]["confidence"].as_f64().unwrap() > 0.99);
}

#[tokio::test]
async fn candle_info_detection_uses_selected_animation_page() {
    let dir = tempfile::tempdir().expect("tempdir");
    let config = candle_config(dir.path());
    let gif = animated_gif_black_white(32, 32);
    let src = data_source(&gif, "image/gif", "gif");

    let path = format!("/do:1/{src}");
    let sig = sign_path(
        &path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (status, _, body) = exec(
        &config,
        Method::GET,
        &format!("/info/{sig}{path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&body).expect("page0 info");
    assert_eq!(info["objects"].as_array().expect("page0 objects").len(), 0);

    let path = format!("/pg:1/do:1/{src}");
    let sig = sign_path(
        &path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (status, _, body) = exec(
        &config,
        Method::GET,
        &format!("/info/{sig}{path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&body).expect("page1 info");
    let objects = info["objects"].as_array().expect("page1 objects");
    assert_eq!(objects.len(), 1);
    assert_eq!(objects[0]["class_id"], 0);

    let path = format!("/pg:99/do:1/{src}");
    let sig = sign_path(
        &path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (status, _, _) = exec(
        &config,
        Method::GET,
        &format!("/info/{sig}{path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn candle_gateway_rejects_legacy_onnx_file_with_422() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mut config = candle_config(dir.path());
    config.classification_model_path = legacy_onnx_fixture("classifier_pairs.onnx");
    let red = solid_png(32, 32, [255, 0, 0]);
    let src = data_source(&red, "image/png", "png");
    let path = format!("/cl:1/{src}");
    let sig = sign_path(
        &path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (status, _, body) = exec(
        &config,
        Method::GET,
        &format!("/info/{sig}{path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let text = String::from_utf8_lossy(&body);
    assert!(
        text.contains(".safetensors"),
        "expected safetensors guidance in 422 response, got: {text}"
    );
}
