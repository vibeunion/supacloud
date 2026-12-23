//! Shared helpers and fixtures for imgproxy compatibility integration tests.

use std::sync::Arc;

use axum::body::to_bytes;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder, Rgba, RgbaImage};
use supacloud_image_gateway::config::ImgproxyConfig;
use supacloud_image_gateway::imgproxy::handler::{handle_imgproxy_request, GatewayState};
use supacloud_image_gateway::imgproxy::signature::sign_path;

const KEY_HEX: &str = "736563726574";
const SALT_HEX: &str = "68656C6C6F";

pub fn base_config() -> ImgproxyConfig {
    ImgproxyConfig {
        keys: vec![hex::decode(KEY_HEX).expect("key")],
        salts: vec![hex::decode(SALT_HEX).expect("salt")],
        signature_size: 32,
        ..ImgproxyConfig::default()
    }
}

pub fn make_png(width: u32, height: u32) -> Vec<u8> {
    let mut img = RgbaImage::new(width, height);
    for (x, y, px) in img.enumerate_pixels_mut() {
        let r = if x < width / 2 { 240 } else { 20 };
        let g = if y < height / 2 { 190 } else { 50 };
        *px = Rgba([r, g, 90, 255]);
    }
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(&img, width, height, ColorType::Rgba8.into())
        .expect("encode png");
    out
}

pub fn data_source(bytes: &[u8], mime: &str, ext: &str) -> String {
    let data = format!("data:{mime};base64,{}", STANDARD.encode(bytes));
    format!("{}.{ext}", URL_SAFE_NO_PAD.encode(data.as_bytes()))
}

pub fn sign(config: &ImgproxyConfig, path: &str) -> String {
    let sig = sign_path(
        path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    format!("/{sig}{path}")
}

pub async fn exec(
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

pub async fn exec_with_state(
    state: Arc<GatewayState>,
    method: Method,
    path: &str,
    headers: HeaderMap,
) -> (StatusCode, HeaderMap, Vec<u8>) {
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

pub fn solid_rgba(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
    let mut out = Vec::with_capacity((width as usize) * (height as usize) * 4);
    for _ in 0..(width as usize) * (height as usize) {
        out.extend_from_slice(&rgba);
    }
    out
}

pub fn make_animated_gif_3frames(width: u32, height: u32) -> Vec<u8> {
    use supacloud_image_gateway::animation::{encode_animated_gif, AnimationFrame};
    use supacloud_image_gateway::watermark::RgbaBuffer;

    let frames = vec![
        AnimationFrame {
            rgba: RgbaBuffer {
                data: solid_rgba(width, height, [255, 0, 0, 255]),
                width,
                height,
            },
            delay_ms: 60,
        },
        AnimationFrame {
            rgba: RgbaBuffer {
                data: solid_rgba(width, height, [0, 255, 0, 255]),
                width,
                height,
            },
            delay_ms: 80,
        },
        AnimationFrame {
            rgba: RgbaBuffer {
                data: solid_rgba(width, height, [0, 0, 255, 255]),
                width,
                height,
            },
            delay_ms: 100,
        },
    ];
    encode_animated_gif(&frames).expect("encode 3-frame animated gif")
}

pub fn make_multipage_tiff_2pages(width: u32, height: u32) -> Vec<u8> {
    use std::io::Cursor;
    use tiff::encoder::colortype::RGBA8;
    use tiff::encoder::TiffEncoder;

    let mut out = Vec::new();
    let mut enc = TiffEncoder::new(Cursor::new(&mut out)).expect("tiff encoder");
    enc.write_image::<RGBA8>(
        width,
        height,
        &solid_rgba(width, height, [240, 20, 20, 255]),
    )
    .expect("write page 0");
    enc.write_image::<RGBA8>(
        width,
        height,
        &solid_rgba(width, height, [20, 40, 240, 255]),
    )
    .expect("write page 1");
    out
}

pub fn build_rich_exif_le() -> Vec<u8> {
    // Tags strictly ascending: Make (0x010F), Orientation (0x0112), Artist (0x013B), Copyright (0x8298)
    let make = b"Canon\0";
    let artist = b"Jane\0";
    let copyright = b"ACME 2026\0";

    let entry_count = 4u16;
    let ifd_start = 8usize;
    let data_start = ifd_start + 2 + (entry_count as usize) * 12 + 4;

    let make_off = data_start as u32;
    let artist_off = make_off + make.len() as u32;
    let copyright_off = artist_off + artist.len() as u32;

    let mut out = Vec::new();
    out.extend_from_slice(b"II\x2A\x00");
    out.extend_from_slice(&(ifd_start as u32).to_le_bytes());
    out.extend_from_slice(&entry_count.to_le_bytes());

    // Make (0x010F, ASCII=2)
    out.extend_from_slice(&0x010Fu16.to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&(make.len() as u32).to_le_bytes());
    out.extend_from_slice(&make_off.to_le_bytes());

    // Orientation = 6 (0x0112, SHORT=3)
    out.extend_from_slice(&0x0112u16.to_le_bytes());
    out.extend_from_slice(&3u16.to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&6u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());

    // Artist (0x013B, ASCII=2)
    out.extend_from_slice(&0x013Bu16.to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&(artist.len() as u32).to_le_bytes());
    out.extend_from_slice(&artist_off.to_le_bytes());

    // Copyright (0x8298, ASCII=2)
    out.extend_from_slice(&0x8298u16.to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&(copyright.len() as u32).to_le_bytes());
    out.extend_from_slice(&copyright_off.to_le_bytes());

    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(make);
    out.extend_from_slice(artist);
    out.extend_from_slice(copyright);
    out
}
