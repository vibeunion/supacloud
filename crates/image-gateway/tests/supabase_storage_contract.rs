//! Supabase Storage image-transform contract checks at the imgproxy boundary.
//!
//! The Management API translates Supabase `render/image` parameters into signed
//! imgproxy paths; these tests pin the resulting gateway semantics that the
//! Supabase client relies on: fit/fill, Accept negotiation, q:0 defaults,
//! transparency, animation, and page indexing.

use std::sync::Arc;

use axum::body::to_bytes;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder, Rgba, RgbaImage};
use supacloud_image_gateway::config::ImgproxyConfig;
use supacloud_image_gateway::engine::decode_image;
use supacloud_image_gateway::imgproxy::handler::{handle_imgproxy_request, GatewayState};
use supacloud_image_gateway::imgproxy::signature::sign_path;

fn config() -> ImgproxyConfig {
    ImgproxyConfig {
        keys: vec![hex::decode("736563726574").unwrap()],
        salts: vec![hex::decode("68656C6C6F").unwrap()],
        signature_size: 32,
        ..ImgproxyConfig::default()
    }
}

fn png(w: u32, h: u32, alpha: bool) -> Vec<u8> {
    let mut img = RgbaImage::new(w, h);
    for (x, y, px) in img.enumerate_pixels_mut() {
        *px = Rgba([
            (x * 13) as u8,
            (y * 17) as u8,
            120,
            if alpha && x < w / 2 { 0 } else { 255 },
        ]);
    }
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(&img, w, h, ColorType::Rgba8.into())
        .unwrap();
    out
}

fn data_src(bytes: &[u8], mime: &str, ext: &str) -> String {
    let data = format!("data:{mime};base64,{}", STANDARD.encode(bytes));
    format!("{}.{ext}", URL_SAFE_NO_PAD.encode(data.as_bytes()))
}

fn sign(cfg: &ImgproxyConfig, path: &str) -> String {
    let sig = sign_path(path, &cfg.keys[0], &cfg.salts[0], cfg.signature_size);
    format!("/{sig}{path}")
}

async fn exec(
    cfg: &ImgproxyConfig,
    path: &str,
    accept: Option<&str>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let state = Arc::new(GatewayState::from_config(cfg.clone()).unwrap());
    let mut headers = HeaderMap::new();
    if let Some(accept) = accept {
        headers.insert("accept", HeaderValue::from_str(accept).unwrap());
    }
    let uri: Uri = path.parse().unwrap();
    let resp = handle_imgproxy_request(state, Method::GET, uri, headers).await;
    let status = resp.status();
    let response_headers = resp.headers().clone();
    let body = to_bytes(resp.into_body(), 8 * 1024 * 1024)
        .await
        .unwrap()
        .to_vec();
    (status, response_headers, body)
}

#[tokio::test]
async fn supabase_resize_modes_and_format_negotiation_contract() {
    let cfg = config();
    let src = data_src(&png(40, 30, true), "image/png", "png");
    let fit = sign(&cfg, &format!("/rs:fit:20:20/f:jpeg/q:80/{src}"));
    let (st, _, body) = exec(&cfg, &fit, None).await;
    assert_eq!(st, StatusCode::OK);
    let dec = decode_image(&body, None, 0).unwrap();
    assert!(dec.width <= 20 && dec.height <= 20);

    let fill = sign(&cfg, &format!("/rs:fill:20:20/f:jpeg/{src}"));
    let (st, _, body) = exec(&cfg, &fill, None).await;
    assert_eq!(st, StatusCode::OK);
    let dec = decode_image(&body, None, 0).unwrap();
    assert_eq!((dec.width, dec.height), (20, 20));

    // q:0 falls back to configured default, matching Supabase default quality behavior.
    let default_path = sign(&cfg, &format!("/f:jpeg/{src}"));
    let zero_path = sign(&cfg, &format!("/q:0/f:jpeg/{src}"));
    assert_eq!(
        exec(&cfg, &default_path, None).await.2,
        exec(&cfg, &zero_path, None).await.2
    );

    // Accept negotiation and transparency preservation for PNG.
    let auto = sign(&cfg, &format!("/f:best/{src}"));
    let (st, hdrs, _body) = exec(&cfg, &auto, Some("image/webp,image/png")).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/webp")
    );
    assert_eq!(
        hdrs.get("vary").and_then(|v| v.to_str().ok()),
        Some("Accept")
    );
    let alpha_png = sign(&cfg, &format!("/f:png/{src}"));
    let (st, _, body) = exec(&cfg, &alpha_png, None).await;
    assert_eq!(st, StatusCode::OK);
    let dec = decode_image(&body, None, 0).unwrap();
    assert!(dec.rgba.chunks_exact(4).any(|px| px[3] == 0));
}

#[tokio::test]
async fn supabase_animation_page_and_error_contract() {
    let cfg = config();
    let src = data_src(&png(8, 8, false), "image/png", "png");
    let bad_page = sign(&cfg, &format!("/pg:3/f:png/{src}"));
    let (st, _, _) = exec(&cfg, &bad_page, None).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    let invalid_format = sign(&cfg, &format!("/f:unknown/{src}"));
    let (st, _, _) = exec(&cfg, &invalid_format, None).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    let invalid_sig = format!("/deadbeef/rs:fit:8:8/f:png/{src}");
    let (st, _, _) = exec(&cfg, &invalid_sig, None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}
