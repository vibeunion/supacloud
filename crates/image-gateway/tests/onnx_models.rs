#![cfg(feature = "onnx")]
#![allow(clippy::too_many_arguments)]

use std::path::PathBuf;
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

fn fixture(name: &str) -> String {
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

fn onnx_config() -> ImgproxyConfig {
    let mut config = base_config();
    config.enable_onnx = true;
    config.object_detection_model_path = fixture("yolox_1class_mean_gate.onnx");
    config.object_detection_net_type = "yolox".to_string();
    config.object_detection_net_size = 64;
    config.object_detection_confidence = 0.7;
    config.object_detection_nms_threshold = 0.4;
    config.object_class_names = vec!["person".to_string()];
    config.classification_model_path = fixture("classifier_nchw_imagenet.onnx");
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
async fn onnx_detection_info_and_processing_use_real_model() {
    let config = onnx_config();
    let png = solid_png(64, 64, [255, 255, 255]);
    let src = data_source(&png, "image/png", "png");

    // /info/do:1 runs YOLOX matrix inference and maps class names + relative boxes.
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
    assert_eq!(objects.len(), 2);
    assert_eq!(objects[0]["class_id"], 0);
    assert_eq!(objects[0]["class_name"], "person");
    assert!((objects[0]["confidence"].as_f64().unwrap() - 0.81).abs() < 1e-3);
    assert!((objects[0]["left"].as_f64().unwrap() - 10.0 / 64.0).abs() < 1e-4);
    assert!((objects[0]["top"].as_f64().unwrap() - 10.0 / 64.0).abs() < 1e-4);
    assert!((objects[0]["width"].as_f64().unwrap() - 20.0 / 64.0).abs() < 1e-4);
    assert!((objects[0]["height"].as_f64().unwrap() - 20.0 / 64.0).abs() < 1e-4);

    // Object gravity, object crop, draw/blur detections should all execute the real model.
    let req = sign(&config, &format!("/rs:fill:32:32/g:obj/f:png/{src}"));
    let (status, _, body) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
    assert_eq!(status, StatusCode::OK);
    let decoded = decode_image(&body, None, 0).expect("decode g:obj");
    assert_eq!((decoded.width, decoded.height), (32, 32));

    let req = sign(&config, &format!("/c_obj:1.0/f:png/{src}"));
    let (status, _, body) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
    assert_eq!(status, StatusCode::OK);
    let decoded = decode_image(&body, None, 0).expect("decode c_obj");
    assert_eq!((decoded.width, decoded.height), (45, 45));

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
    assert_eq!((decoded.width, decoded.height), (64, 64));

    // Info crop with object gravity should use the same detection result.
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

    // ONNX remains explicit: model path without enable_onnx is rejected.
    let mut disabled = onnx_config();
    disabled.enable_onnx = false;
    let req = sign(&disabled, &format!("/rs:fill:32:32/g:obj/f:png/{src}"));
    let (status, _, _) = exec(&disabled, Method::GET, &req, HeaderMap::new()).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn onnx_classification_info_uses_real_model_and_class_names() {
    let config = onnx_config();
    let red = solid_png(16, 16, [255, 0, 0]);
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
    let top_score = classes[0]["confidence"].as_f64().expect("confidence");
    assert!(top_score > 0.99, "top score {top_score}");

    // Class filter that does not match the top classes returns an empty list.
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

    // YOLOv8 attr-major fixture also runs through the gateway config.
    let mut v8 = onnx_config();
    v8.object_detection_model_path = fixture("yolov8_2class_channel_gate.onnx");
    v8.object_detection_net_type = "yolov8".to_string();
    v8.object_detection_net_size = 32;
    v8.object_detection_confidence = 0.8;
    v8.object_class_names = vec!["first".to_string(), "second".to_string()];
    let red32 = solid_png(32, 32, [255, 0, 0]);
    let src32 = data_source(&red32, "image/png", "png");
    let path = format!("/do:1/{src32}");
    let sig = sign_path(&path, &v8.keys[0], &v8.salts[0], v8.signature_size);
    let (status, _, body) = exec(
        &v8,
        Method::GET,
        &format!("/info/{sig}{path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&body).expect("v8 info");
    let objects = info["objects"].as_array().expect("v8 objects");
    assert_eq!(objects.len(), 1);
    assert_eq!(objects[0]["class_name"], "first");
    assert!((objects[0]["left"].as_f64().unwrap() - 0.25).abs() < 1e-4);
}

#[tokio::test]
async fn onnx_info_detection_uses_selected_animation_page() {
    let config = onnx_config();
    let gif = animated_gif_black_white(64, 64);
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
    assert_eq!(objects.len(), 2);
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
async fn onnx_gateway_supports_raw_yolox_grid_output() {
    let mut config = onnx_config();
    config.object_detection_model_path = fixture("yolox_raw_grid.onnx");
    config.object_detection_net_size = 32;
    config.object_detection_confidence = 0.7;
    config.object_class_names = vec!["person".to_string()];
    let white = solid_png(32, 32, [255, 255, 255]);
    let src = data_source(&white, "image/png", "png");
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
    let info: serde_json::Value = serde_json::from_slice(&body).expect("raw yolox info");
    let objects = info["objects"].as_array().expect("raw objects");
    assert_eq!(objects.len(), 1);
    assert_eq!(objects[0]["class_name"], "person");
    assert!((objects[0]["confidence"].as_f64().unwrap() - 0.81).abs() < 1e-3);
    assert!((objects[0]["left"].as_f64().unwrap() - 12.0 / 32.0).abs() < 1e-3);
    assert!((objects[0]["top"].as_f64().unwrap() - 4.0 / 32.0).abs() < 1e-3);
}
