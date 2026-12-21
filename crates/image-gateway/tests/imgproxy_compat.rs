use std::sync::Arc;

use std::time::Duration;

use axum::body::{to_bytes, Body, Bytes};
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use futures_util::StreamExt;
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder, Rgba, RgbaImage};
use supacloud_image_gateway::config::ImgproxyConfig;
use supacloud_image_gateway::engine::{decode_image, process_image};
use supacloud_image_gateway::imgproxy::handler::{handle_imgproxy_request, GatewayState};
use supacloud_image_gateway::imgproxy::signature::sign_path;
use supacloud_image_gateway::legacy_query::legacy_query_handler;
use supacloud_image_gateway::server::build_router;
use supacloud_image_gateway::types::{TargetFormat, TransformOptions};
use tokio::net::TcpListener;
use tokio::sync::Notify;

const KEY_HEX: &str = "736563726574";
const SALT_HEX: &str = "68656C6C6F";

fn base_config() -> ImgproxyConfig {
    ImgproxyConfig {
        keys: vec![hex::decode(KEY_HEX).expect("key")],
        salts: vec![hex::decode(SALT_HEX).expect("salt")],
        signature_size: 32,
        ..ImgproxyConfig::default()
    }
}

fn make_png(width: u32, height: u32) -> Vec<u8> {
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

async fn exec_with_state(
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

#[tokio::test]
async fn imgproxy_signature_auth_cors_and_expiration() {
    let mut config = base_config();
    config.secret = "top-secret-token".to_string();
    config.allow_origin = "https://app.example.com".to_string();
    config.trusted_signatures.insert("trusted-dev".to_string());

    let png = make_png(32, 32);
    let src = data_source(&png, "image/png", "png");
    let signed = sign(&config, &format!("/rs:fit:16:16/f:png/{src}"));

    // OPTIONS preflight succeeds BEFORE Bearer auth
    let mut preflight_headers = HeaderMap::new();
    preflight_headers.insert(
        "origin",
        HeaderValue::from_static("https://app.example.com"),
    );
    let (st, hdrs, _) = exec(&config, Method::OPTIONS, &signed, preflight_headers).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert_eq!(
        hdrs.get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some("https://app.example.com")
    );

    // Missing Bearer token -> 401
    let (st, _, _) = exec(&config, Method::GET, &signed, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Valid Bearer + invalid signature -> 403
    let mut auth = HeaderMap::new();
    auth.insert(
        "authorization",
        HeaderValue::from_static("Bearer top-secret-token"),
    );
    let bad_sig = format!("/wrong_sig/rs:fit:16:16/f:png/{src}");
    let (st, _, _) = exec(&config, Method::GET, &bad_sig, auth.clone()).await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Trusted signature bypasses HMAC check
    let trusted_path = format!("/trusted-dev/rs:fit:16:16/f:png/{src}");
    let (st, hdrs, body) = exec(&config, Method::GET, &trusted_path, auth.clone()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("x-image-engine").and_then(|v| v.to_str().ok()),
        Some("supacloud-image/rust")
    );
    assert!(!body.is_empty());

    // Expired URL -> 404
    let expired = sign(&config, &format!("/exp:1000/rs:fit:16:16/f:png/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &expired, auth).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn imgproxy_ssrf_blocks_loopback_by_default_and_allows_when_enabled() {
    let app = Router::new().route(
        "/test.png",
        get({
            let png = make_png(24, 24);
            move || {
                let bytes = png.clone();
                async move { ([("content-type", "image/png")], bytes) }
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let remote_url = format!("http://{addr}/test.png");
    let src_b64 = format!("{}.png", URL_SAFE_NO_PAD.encode(remote_url.as_bytes()));

    let config_blocked = base_config();
    let path = sign(&config_blocked, &format!("/rs:fit:12:12/f:png/{src_b64}"));
    let (st, _, _) = exec(&config_blocked, Method::GET, &path, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let mut config_allowed = base_config();
    config_allowed.allow_loopback = true;
    let (st, hdrs, body) = exec(&config_allowed, Method::GET, &path, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    let decoded = decode_image(&body, None, 0).expect("decode output");
    assert_eq!((decoded.width, decoded.height), (12, 12));
}

#[tokio::test]
async fn legacy_query_compat_route_translates_query_params_and_streams_raw() {
    let png = make_png(40, 30);
    let expected_png = png.clone();
    let seen_paths = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let seen_paths_handler = seen_paths.clone();
    let app = Router::new().fallback(get(move |uri: Uri| {
        let png = png.clone();
        let seen_paths = seen_paths_handler.clone();
        async move {
            seen_paths
                .lock()
                .expect("seen paths")
                .push(uri.path().to_string());
            ([("content-type", "image/png")], png)
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    config.legacy_compat_prefix = "/legacy".to_string();
    config.legacy_compat_source = format!("http://{addr}/assets");
    assert!(build_router(config.clone()).is_ok());
    let state = Arc::new(GatewayState::from_config(config).expect("gateway state"));

    let uri: Uri =
        "/legacy/dir/img.png?image/auto-orient,1/interlace,1/resize,m_fill,w_20,h_10/quality,q_70"
            .parse()
            .expect("legacy uri");
    let resp = legacy_query_handler(State(state.clone()), Method::GET, uri, HeaderMap::new()).await;
    let status = resp.status();
    let body = to_bytes(resp.into_body(), 16 * 1024 * 1024)
        .await
        .expect("read body")
        .to_vec();
    assert_eq!(status, StatusCode::OK);
    let decoded = decode_image(&body, None, 0).expect("decode legacy output");
    assert_eq!((decoded.width, decoded.height), (20, 10));

    let uri: Uri = "/legacy/dir/img.png?x-oss-process=image/resize,w_12/quality,q_70"
        .parse()
        .expect("oss query uri");
    let resp = legacy_query_handler(State(state.clone()), Method::GET, uri, HeaderMap::new()).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body = to_bytes(resp.into_body(), 16 * 1024 * 1024)
        .await
        .expect("read body")
        .to_vec();
    let decoded = decode_image(&body, None, 0).expect("decode oss output");
    assert_eq!(decoded.width, 12);

    let uri: Uri = "/legacy/dir/img.png?v=123".parse().expect("raw uri");
    let resp = legacy_query_handler(State(state.clone()), Method::GET, uri, HeaderMap::new()).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert_eq!(
        resp.headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<usize>().ok()),
        Some(expected_png.len())
    );
    let body = to_bytes(resp.into_body(), 16 * 1024 * 1024)
        .await
        .expect("read raw body")
        .to_vec();
    assert_eq!(body, expected_png);

    let uri: Uri = "/legacy/%2e%2e/secret".parse().expect("traversal uri");
    let resp = legacy_query_handler(State(state), Method::GET, uri, HeaderMap::new()).await;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    let seen = seen_paths.lock().expect("seen paths");
    assert!(seen.iter().all(|path| path == "/assets/dir/img.png"));
}

#[tokio::test]
async fn imgproxy_local_filesystem_boundary_svg_hashsum_and_disposition() {
    let dir = tempfile::tempdir().expect("tempdir");
    let svg_path = dir.path().join("badge.svg");
    std::fs::write(
        &svg_path,
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="red"/></svg>"#,
    )
    .expect("write svg");

    let mut config = base_config();
    config.local_filesystem_root = dir.path().to_string_lossy().into_owned();

    // Traversal outside root -> 403
    let escape = format!("{}.svg", URL_SAFE_NO_PAD.encode(b"local:///../etc/passwd"));
    let escape_req = sign(&config, &format!("/rs:fit:20:20/f:png/{escape}"));
    let (st, _, _) = exec(&config, Method::GET, &escape_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Valid local:// SVG + Content-Disposition + raw/hashsum verification
    let local_src = format!("{}.png", URL_SAFE_NO_PAD.encode(b"local:///badge.svg"));
    let render_req = sign(
        &config,
        &format!("/rs:fit:20:20/fn:icon.png:0/att:1/f:png/{local_src}"),
    );
    let (st, hdrs, body) = exec(&config, Method::GET, &render_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-disposition")
            .and_then(|v| v.to_str().ok()),
        Some("attachment; filename=\"icon.png\"; filename*=UTF-8''icon.png")
    );
    let decoded = decode_image(&body, None, 0).expect("decode rendered svg");
    assert_eq!((decoded.width, decoded.height), (20, 20));
    assert!(!body.windows(4).any(|w| w == b"PLTE"));

    // Quantized PNG adds PLTE when requested
    let quant_req = sign(
        &config,
        &format!("/rs:fit:20:20/pngo:0:1:16/f:png/{local_src}"),
    );
    let (st, _, quant_body) = exec(&config, Method::GET, &quant_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert!(quant_body.windows(4).any(|w| w == b"PLTE"));

    // Hashsum mismatch -> 422
    let bad_hash = sign(
        &config,
        &format!("/hs:sha256:0000000000000000/raw:1/{local_src}"),
    );
    let (st, _, _) = exec(&config, Method::GET, &bad_hash, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn imgproxy_info_icc_c2pa_and_onnx_feature_gate() {
    let config = base_config();
    let png = make_png(48, 36);
    let c2pa_png =
        supacloud_image_core::c2pa::embed_c2pa_payload(&png, "png", b"c2pa-jumb-test-payload")
            .expect("embed c2pa");
    let src = data_source(&c2pa_png, "image/png", "png");

    let info_sig = sign_path(
        &format!("/s:1/f:1/d:1/cs:1/dc:1/{src}"),
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let info_path = format!("/info/{info_sig}/s:1/f:1/d:1/cs:1/dc:1/{src}");
    let (st, _, body) = exec(&config, Method::GET, &info_path, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&body).expect("info json");
    assert_eq!(info["format"], "png");
    assert_eq!(info["width"], 48);
    assert_eq!(info["height"], 36);
    assert_eq!(info["colorspace"], "srgb");
    assert!(info["dominant_colors"].is_object());
    assert!(info["dominant_colors"]["vibrant"].is_string());
    assert!(info["c2pa"].is_object());

    // ICC profile pixel conversion (sRGB -> Display P3) + keep C2PA in processed output
    let orig_decoded = decode_image(&c2pa_png, None, 0).expect("decode orig");
    let processed = process_image(
        &c2pa_png,
        &TransformOptions {
            format: Some(TargetFormat::Png),
            color_profile: Some("display-p3".to_string()),
            strip_color_profile: Some(false),
            keep_c2pa: true,
            ..TransformOptions::default()
        },
        None,
    )
    .expect("process with icc + c2pa");
    let p3_decoded = decode_image(&processed.bytes, None, 0).expect("decode p3");
    assert_ne!(p3_decoded.rgba, orig_decoded.rgba);
    assert!(supacloud_image_core::c2pa::extract_c2pa_payload(&processed.bytes).is_some());

    // ONNX object-detection /info option returns 422 when feature is disabled
    #[cfg(not(feature = "onnx"))]
    {
        let do_sig = sign_path(
            &format!("/do:1/{src}"),
            &config.keys[0],
            &config.salts[0],
            config.signature_size,
        );
        let obj_req = format!("/info/{do_sig}/do:1/{src}");
        let (st, _, _) = exec(&config, Method::GET, &obj_req, HeaderMap::new()).await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    }
}

#[tokio::test]
async fn imgproxy_info_handles_skip_processing_and_head() {
    let mut config = base_config();
    config.skip_processing_formats.insert("png".to_string());
    let png = make_png(16, 16);
    let src = data_source(&png, "image/png", "png");

    // Without transform options, PNG passes through untouched
    let skip_req = sign(&config, &format!("/{src}"));
    let (st, _, body) = exec(&config, Method::GET, &skip_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body, png);

    let (st_head, hdrs_head, body_head) =
        exec(&config, Method::HEAD, &skip_req, HeaderMap::new()).await;
    assert_eq!(st_head, StatusCode::OK);
    assert!(body_head.is_empty());
    assert_eq!(
        hdrs_head
            .get("content-length")
            .and_then(|v| v.to_str().ok()),
        Some(png.len().to_string().as_str())
    );

    // With resize transform options, processing still runs despite skip_processing
    let resized_req = sign(&config, &format!("/rs:fit:8:8/f:png/{src}"));
    let (st_rs, _, rs_body) = exec(&config, Method::GET, &resized_req, HeaderMap::new()).await;
    assert_eq!(st_rs, StatusCode::OK);
    let decoded = decode_image(&rs_body, None, 0).expect("decode resized");
    assert_eq!((decoded.width, decoded.height), (8, 8));
}

fn solid_rgba(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
    let mut out = Vec::with_capacity((width as usize) * (height as usize) * 4);
    for _ in 0..(width as usize) * (height as usize) {
        out.extend_from_slice(&rgba);
    }
    out
}

fn make_animated_gif_3frames(width: u32, height: u32) -> Vec<u8> {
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

fn make_multipage_tiff_2pages(width: u32, height: u32) -> Vec<u8> {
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

fn build_rich_exif_le() -> Vec<u8> {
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

#[tokio::test]
async fn imgproxy_multiframe_gif_and_animated_webp() {
    use supacloud_image_gateway::animation::{count_animation_frames, try_decode_animation};

    let config = base_config();
    let gif = make_animated_gif_3frames(32, 32);
    let src = data_source(&gif, "image/gif", "gif");

    // 1. /info reports animated + pages: 3
    let info_sig = sign_path(
        &format!("/s:1/f:1/d:1/{src}"),
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let info_path = format!("/info/{info_sig}/s:1/f:1/d:1/{src}");
    let (st, _, info_body) = exec(&config, Method::GET, &info_path, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&info_body).expect("info json");
    assert_eq!(info["pages"], 3);
    assert_eq!(info["animated"], true);

    // 2. Animated GIF resize preserves all 3 frames & resized dimensions
    let gif_req = sign(&config, &format!("/rs:fit:16:16/{src}"));
    let (st, hdrs, gif_out) = exec(&config, Method::GET, &gif_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/gif")
    );
    assert_eq!(count_animation_frames(&gif_out), Some(3));
    let decoded_gif = try_decode_animation(&gif_out, 0, 0.0, 0, false)
        .expect("decode gif anim")
        .expect("is anim gif");
    assert_eq!(decoded_gif.frames.len(), 3);
    assert_eq!(
        (
            decoded_gif.frames[0].rgba.width,
            decoded_gif.frames[0].rgba.height
        ),
        (16, 16)
    );
    assert!(decoded_gif.frames[0].rgba.data[0] > 200); // red frame
    assert!(decoded_gif.frames[1].rgba.data[1] > 200); // green frame
    assert!(decoded_gif.frames[2].rgba.data[2] > 200); // blue frame

    // 3. GIF -> Animated WebP preserves all 3 frames
    let webp_req = sign(&config, &format!("/rs:fit:16:16/f:webp/{src}"));
    let (st, hdrs, webp_out) = exec(&config, Method::GET, &webp_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/webp")
    );
    assert_eq!(count_animation_frames(&webp_out), Some(3));

    // 4. Animated WebP input -> resize -> animated GIF & WebP
    let webp_src = data_source(&webp_out, "image/webp", "webp");
    let webp_info_sig = sign_path(
        &format!("/s:1/f:1/{webp_src}"),
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (st, _, wi_body) = exec(
        &config,
        Method::GET,
        &format!("/info/{webp_info_sig}/s:1/f:1/{webp_src}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let wi: serde_json::Value = serde_json::from_slice(&wi_body).expect("webp info json");
    assert_eq!(wi["pages"], 3);
    assert_eq!(wi["animated"], true);

    let webp_to_gif = sign(&config, &format!("/rs:fit:8:8/f:gif/{webp_src}"));
    let (st, _, wg_out) = exec(&config, Method::GET, &webp_to_gif, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(count_animation_frames(&wg_out), Some(3));

    // 5. disable_animation (da:1), pages (pgs:2), page selection (pg:1), out-of-range page (422)
    let da_req = sign(&config, &format!("/da:1/rs:fit:12:12/{src}"));
    let (st, _, da_out) = exec(&config, Method::GET, &da_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(count_animation_frames(&da_out), Some(1));

    let pgs_req = sign(&config, &format!("/pgs:2/rs:fit:12:12/{src}"));
    let (st, _, pgs_out) = exec(&config, Method::GET, &pgs_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(count_animation_frames(&pgs_out), Some(2));

    let pg1_req = sign(&config, &format!("/pg:1/rs:fit:8:8/f:png/{src}"));
    let (st, _, pg1_out) = exec(&config, Method::GET, &pg1_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let pg1_dec = decode_image(&pg1_out, None, 0).expect("decode pg1");
    assert!(pg1_dec.rgba[1] > 200 && pg1_dec.rgba[0] < 30);

    let pg5_req = sign(&config, &format!("/pg:5/f:png/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &pg5_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // 6. maf & mafr enforcement -> 422
    let maf_req = sign(&config, &format!("/maf:2/rs:fit:16:16/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &maf_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let mafr_req = sign(&config, &format!("/mafr:0.0001/rs:fit:16:16/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &mafr_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn imgproxy_multipage_tiff_selection_and_info() {
    let config = base_config();
    let tiff = make_multipage_tiff_2pages(16, 16);
    let src = data_source(&tiff, "image/tiff", "tiff");

    let info_sig = sign_path(
        &format!("/s:1/f:1/d:1/{src}"),
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (st, _, info_body) = exec(
        &config,
        Method::GET,
        &format!("/info/{info_sig}/s:1/f:1/d:1/{src}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&info_body).expect("tiff info json");
    assert_eq!(info["format"], "tiff");
    assert_eq!(info["pages"], 2);

    let pg0_req = sign(&config, &format!("/pg:0/f:png/{src}"));
    let (st, _, pg0_out) = exec(&config, Method::GET, &pg0_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let p0 = decode_image(&pg0_out, None, 0).expect("decode tiff pg0");
    assert!(p0.rgba[0] > 200 && p0.rgba[2] < 40);

    let pg1_req = sign(&config, &format!("/pg:1/f:png/{src}"));
    let (st, _, pg1_out) = exec(&config, Method::GET, &pg1_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let p1 = decode_image(&pg1_out, None, 0).expect("decode tiff pg1");
    assert!(p1.rgba[2] > 200 && p1.rgba[0] < 40);

    let pg2_req = sign(&config, &format!("/pg:2/f:png/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &pg2_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn imgproxy_fine_grained_encoder_options() {
    let config = base_config();
    let png = make_png(32, 24);
    let src = data_source(&png, "image/png", "png");

    // 1. JPEG progressive + 4:4:4 no_subsample + trellis/optimize_scans + quant_table
    let jpg_req = sign(&config, &format!("/jpgo:1:1:1:0:1:2/f:jpeg/{src}"));
    let (st, _, jpg_out) = exec(&config, Method::GET, &jpg_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let sof2_pos = jpg_out
        .windows(2)
        .position(|w| w == [0xFF, 0xC2])
        .expect("progressive JPEG must contain SOF2 (0xFF 0xC2)");
    // In SOF2 segment: marker (2), length (2), precision (1), height (2), width (2), ncomp (1), comp1_id (1), sampling (1)
    assert_eq!(jpg_out[sof2_pos + 11], 0x11, "expected 4:4:4 sampling");
    let dec_jpg = decode_image(&jpg_out, None, 0).expect("decode custom jpeg");
    assert_eq!((dec_jpg.width, dec_jpg.height), (32, 24));

    // 2. PNG Adam7 interlaced RGBA8 (non-quantized)
    let png_req = sign(&config, &format!("/pngo:1:0/f:png/{src}"));
    let (st, _, png_out) = exec(&config, Method::GET, &png_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    // PNG IHDR starts at byte 8: len(4) + "IHDR"(4) + w(4) + h(4) + depth(1) + color(1) + comp(1) + filt(1) + interlace(1) -> index 28
    assert_eq!(png_out[28], 1, "expected Adam7 interlace_method = 1");
    assert!(!png_out.windows(4).any(|w| w == b"PLTE"));
    let dec_orig = decode_image(&png, None, 0).expect("decode orig png");
    let dec_interlaced = decode_image(&png_out, None, 0).expect("decode interlaced png");
    assert_eq!(dec_interlaced.rgba, dec_orig.rgba);

    // 3. PNG Adam7 interlaced + quantized
    let png_q_req = sign(&config, &format!("/pngo:1:1:16/f:png/{src}"));
    let (st, _, png_q_out) = exec(&config, Method::GET, &png_q_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(png_q_out[28], 1, "expected Adam7 interlace_method = 1");
    assert!(png_q_out.windows(4).any(|w| w == b"PLTE"));
    let dec_q = decode_image(&png_q_out, None, 0).expect("decode quantized interlaced png");
    assert_eq!((dec_q.width, dec_q.height), (32, 24));

    // 4. WebP lossless + smart_subsample + icon preset -> VP8L pixel-exact
    let webp_req = sign(&config, &format!("/webpo:lossless:1:icon/f:webp/{src}"));
    let (st, _, webp_out) = exec(&config, Method::GET, &webp_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert!(webp_out.windows(4).any(|w| w == b"VP8L"));
    let dec_webp = decode_image(&webp_out, None, 0).expect("decode lossless webp");
    assert_eq!(dec_webp.rgba, dec_orig.rgba);
}

#[tokio::test]
async fn imgproxy_metadata_keep_copyright_and_icc_writeback() {
    use supacloud_image_core::icc::inspect_icc_profile;
    use supacloud_image_gateway::metadata::{
        encode_named_icc_profile, inject_png_metadata, OutputMetadata,
    };

    let config = base_config();
    let base_png = make_png(24, 16);
    let p3_icc = encode_named_icc_profile("display-p3").expect("display-p3 profile");
    let rich_exif = build_rich_exif_le();
    let rich_png = inject_png_metadata(
        &base_png,
        &OutputMetadata {
            icc: Some(p3_icc),
            exif: Some(rich_exif),
            copyright_text: Some("ACME 2026".to_string()),
            artist_text: Some("Jane".to_string()),
            dpi: None,
            xmp: None,
            iptc: None,
        },
    );
    let src = data_source(&rich_png, "image/png", "png");

    // 1. Default strips metadata and ICC
    for fmt in ["png", "jpeg", "webp"] {
        let req = sign(&config, &format!("/rs:fit:16:16/f:{fmt}/{src}"));
        let (st, _, out) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
        assert_eq!(st, StatusCode::OK);
        assert!(inspect_icc_profile(&out).is_none());
        let dec = decode_image(&out, None, 0).expect("decode default stripped");
        assert!(dec.exif.is_none());
    }

    // 2. sm:0 preserves full EXIF (Make, Copyright, Artist) & normalizes Orientation to 1 across formats
    for fmt in ["png", "jpeg", "webp"] {
        let req = sign(&config, &format!("/sm:0/f:{fmt}/{src}"));
        let (st, _, out) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
        assert_eq!(st, StatusCode::OK);
        let dec = decode_image(&out, None, 0).expect("decode sm:0");
        assert_eq!(
            dec.orientation, 1,
            "orientation must be normalized after auto-rotate"
        );
        let exif_obj = dec.exif.expect("sm:0 must preserve exif");
        assert!(exif_obj.get("Make").is_some(), "expected Make in {fmt}");
        assert!(
            exif_obj.get("Copyright").is_some(),
            "expected Copyright in {fmt}"
        );
        assert!(exif_obj.get("Artist").is_some(), "expected Artist in {fmt}");
    }

    // 3. kcr:1 (with default sm:1) strips Make but keeps Copyright & Artist
    for fmt in ["png", "jpeg", "webp"] {
        let req = sign(&config, &format!("/kcr:1/f:{fmt}/{src}"));
        let (st, _, out) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
        assert_eq!(st, StatusCode::OK);
        let dec = decode_image(&out, None, 0).expect("decode kcr:1");
        let exif_obj = dec.exif.expect("kcr:1 must emit copyright exif");
        assert!(
            exif_obj.get("Make").is_none(),
            "Make must be stripped in {fmt}"
        );
        assert!(
            exif_obj.get("Copyright").is_some(),
            "Copyright must remain in {fmt}"
        );
        assert!(
            exif_obj.get("Artist").is_some(),
            "Artist must remain in {fmt}"
        );
    }

    // 4. scp:0 preserves source Display P3 ICC profile across formats
    for fmt in ["png", "jpeg", "webp"] {
        let req = sign(&config, &format!("/scp:0/f:{fmt}/{src}"));
        let (st, _, out) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
        assert_eq!(st, StatusCode::OK);
        let icc_info = inspect_icc_profile(&out).expect("scp:0 must embed ICC");
        assert_eq!(icc_info.colorspace, "display-p3");
    }

    // 5. cp:display-p3 embeds named ICC profile from an sRGB source
    let srgb_src = data_source(&base_png, "image/png", "png");
    for fmt in ["png", "jpeg", "webp"] {
        let req = sign(&config, &format!("/cp:display-p3/f:{fmt}/{srgb_src}"));
        let (st, _, out) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
        assert_eq!(st, StatusCode::OK);
        let icc_info = inspect_icc_profile(&out).expect("cp:display-p3 must embed ICC");
        assert_eq!(icc_info.colorspace, "display-p3");
    }
}

#[tokio::test]
async fn imgproxy_info_blurhash_iptc_and_xmp_metadata() {
    let config = base_config();
    let base_png = make_png(24, 16);

    // 1. BlurHash in /info
    let png_src = data_source(&base_png, "image/png", "png");
    let bh_sig = sign_path(
        &format!("/bh:4:3/{png_src}"),
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (st, _, bh_body) = exec(
        &config,
        Method::GET,
        &format!("/info/{bh_sig}/bh:4:3/{png_src}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let bh_json: serde_json::Value = serde_json::from_slice(&bh_body).expect("bh json");
    let hash = bh_json["blurhash"].as_str().expect("blurhash string");
    assert_eq!(hash.len(), 28);

    // bh:1 -> default 4x3 (28 chars); bh:0 -> omitted; bh:12:3 -> 400
    let bh1_sig = sign_path(
        &format!("/bh:1/{png_src}"),
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (st, _, bh1_body) = exec(
        &config,
        Method::GET,
        &format!("/info/{bh1_sig}/bh:1/{png_src}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let bh1_json: serde_json::Value = serde_json::from_slice(&bh1_body).expect("bh1 json");
    assert_eq!(bh1_json["blurhash"].as_str().map(str::len), Some(28));

    let bh0_sig = sign_path(
        &format!("/bh:0/{png_src}"),
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (st, _, bh0_body) = exec(
        &config,
        Method::GET,
        &format!("/info/{bh0_sig}/bh:0/{png_src}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let bh0_json: serde_json::Value = serde_json::from_slice(&bh0_body).expect("bh0 json");
    assert!(bh0_json.get("blurhash").is_none());

    let bh_bad_sig = sign_path(
        &format!("/bh:12:3/{png_src}"),
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (st, _, _) = exec(
        &config,
        Method::GET,
        &format!("/info/{bh_bad_sig}/bh:12:3/{png_src}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // 2. XMP + IPTC extraction from JPEG with APP1 XMP + APP13 8BIM IPTC
    let base_jpg = process_image(
        &base_png,
        &TransformOptions {
            format: Some(TargetFormat::Jpeg),
            ..TransformOptions::default()
        },
        None,
    )
    .expect("encode base jpg")
    .bytes;

    let xmp_xml = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/"><rdf:Description xmp:CreatorTool="SupaCloudTest"><dc:title><rdf:Alt><rdf:li xml:lang="x-default">Sunset</rdf:li></rdf:Alt></dc:title><dc:subject><rdf:Bag><rdf:li>sun</rdf:li><rdf:li>sea</rdf:li></rdf:Bag></dc:subject></rdf:Description></rdf:RDF></x:xmpmeta>"#;
    let mut xmp_payload = b"http://ns.adobe.com/xap/1.0/\0".to_vec();
    xmp_payload.extend_from_slice(xmp_xml.as_bytes());

    let mut iim = Vec::new();
    for (tag, val) in [(105u8, "Gate Headline"), (80, "Alice"), (25, "alpha")] {
        iim.push(0x1C);
        iim.push(2);
        iim.push(tag);
        iim.extend_from_slice(&(val.len() as u16).to_be_bytes());
        iim.extend_from_slice(val.as_bytes());
    }
    let mut app13_payload = b"Photoshop 3.0\0".to_vec();
    app13_payload.extend_from_slice(b"8BIM");
    app13_payload.extend_from_slice(&0x0404u16.to_be_bytes());
    app13_payload.extend_from_slice(&[0, 0]);
    app13_payload.extend_from_slice(&(iim.len() as u32).to_be_bytes());
    app13_payload.extend_from_slice(&iim);
    if !iim.len().is_multiple_of(2) {
        app13_payload.push(0);
    }

    let mut rich_jpg = vec![0xFF, 0xD8];
    rich_jpg.extend_from_slice(&[0xFF, 0xE1]);
    rich_jpg.extend_from_slice(&((xmp_payload.len() + 2) as u16).to_be_bytes());
    rich_jpg.extend_from_slice(&xmp_payload);
    rich_jpg.extend_from_slice(&[0xFF, 0xED]);
    rich_jpg.extend_from_slice(&((app13_payload.len() + 2) as u16).to_be_bytes());
    rich_jpg.extend_from_slice(&app13_payload);
    rich_jpg.extend_from_slice(&base_jpg[2..]);

    let jpg_src = data_source(&rich_jpg, "image/jpeg", "jpg");
    let meta_sig = sign_path(
        &format!("/xmp:1/iptc:1/{jpg_src}"),
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let (st, _, meta_body) = exec(
        &config,
        Method::GET,
        &format!("/info/{meta_sig}/xmp:1/iptc:1/{jpg_src}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let meta_json: serde_json::Value = serde_json::from_slice(&meta_body).expect("xmp/iptc json");
    assert_eq!(meta_json["xmp"]["dc:title"], "Sunset");
    assert_eq!(meta_json["xmp"]["xmp:CreatorTool"], "SupaCloudTest");
    assert_eq!(
        meta_json["xmp"]["dc:subject"],
        serde_json::json!(["sun", "sea"])
    );
    assert_eq!(meta_json["iptc"]["Headline"], "Gate Headline");
    assert_eq!(meta_json["iptc"]["Byline"], "Alice");
    assert_eq!(meta_json["iptc"]["Keywords"], serde_json::json!(["alpha"]));
}

#[tokio::test]
async fn imgproxy_pango_rich_text_watermark_and_detections_gate() {
    let config = base_config();
    let white_png = {
        let img = RgbaImage::from_pixel(160, 80, Rgba([255, 255, 255, 255]));
        let mut out = Vec::new();
        PngEncoder::new(&mut out)
            .write_image(&img, 160, 80, ColorType::Rgba8.into())
            .expect("white png");
        out
    };
    let src = data_source(&white_png, "image/png", "png");

    let markup = r##"<span foreground="#ff0000" background="#00ff00"><b>SALE</b></span>"##;
    let b64_text = URL_SAFE_NO_PAD.encode(markup.as_bytes());
    let wm_req = sign(
        &config,
        &format!("/wmt:{b64_text}:ce:28:000000/f:png/{src}"),
    );
    let (st, _, out) = exec(&config, Method::GET, &wm_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let dec = decode_image(&out, None, 0).expect("decode rich wm");
    let has_red = dec
        .rgba
        .chunks_exact(4)
        .any(|p| p[0] > 180 && p[1] < 80 && p[2] < 80);
    assert!(has_red, "Pango rich-text watermark must render red pixels");

    // draw_detections returns 422 without ONNX model configured
    let dd_req = sign(&config, &format!("/dd:1/f:png/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &dd_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // vta/vtt/vtk rejected cleanly on raster images with 422
    for opt in ["vta:1", "vtt:1:2:2", "vtk:1"] {
        let req = sign(&config, &format!("/{opt}/f:png/{src}"));
        let (st, _, _) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for {opt} on PNG"
        );
    }
}

#[tokio::test]
async fn imgproxy_video_tile_animation_and_keyframes() {
    use supacloud_image_gateway::animation::count_animation_frames;

    if std::process::Command::new("ffmpeg")
        .arg("-version")
        .output()
        .is_err()
    {
        return;
    }

    let ff_out = std::process::Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=red:s=32x24:d=0.6:r=10",
            "-f",
            "lavfi",
            "-i",
            "color=c=green:s=32x24:d=0.6:r=10",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=32x24:d=0.6:r=10",
            "-filter_complex",
            "[0:v][1:v][2:v]concat=n=3:v=1:a=0",
            "-pix_fmt",
            "yuv420p",
            "-f",
            "mp4",
            "-movflags",
            "frag_keyframe+empty_moov",
            "pipe:1",
        ])
        .output()
        .expect("run ffmpeg");
    assert!(ff_out.status.success(), "ffmpeg video fixture failed");

    let config = base_config();
    let src = data_source(&ff_out.stdout, "video/mp4", "webp");

    // 1. vtt sprite sheet (2x2 grid of 32x24 tiles => 64x48)
    let vtt_req = sign(&config, &format!("/vtt:0.6:2:2:32:24/f:png/{src}"));
    let (st, _, vtt_out) = exec(&config, Method::GET, &vtt_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let vtt_dec = decode_image(&vtt_out, None, 0).expect("decode vtt sprite");
    assert_eq!((vtt_dec.width, vtt_dec.height), (64, 48));

    // 2. vta animated WebP
    let vta_webp_req = sign(&config, &format!("/vta:0.6:80:3:32:24/f:webp/{src}"));
    let (st, hdrs, vta_webp_out) =
        exec(&config, Method::GET, &vta_webp_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/webp")
    );
    assert_eq!(count_animation_frames(&vta_webp_out), Some(3));

    // 3. vta animated GIF
    let vta_gif_req = sign(&config, &format!("/vta:0.6:80:3:16:12/f:gif/{src}"));
    let (st, hdrs, vta_gif_out) = exec(&config, Method::GET, &vta_gif_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/gif")
    );
    assert_eq!(count_animation_frames(&vta_gif_out), Some(3));

    // 4. vtk keyframe extraction
    let vtk_req = sign(&config, &format!("/vtk:1/f:png/{src}"));
    let (st, _, vtk_out) = exec(&config, Method::GET, &vtk_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let vtk_dec = decode_image(&vtk_out, None, 0).expect("decode vtk keyframe");
    assert_eq!((vtk_dec.width, vtk_dec.height), (32, 24));
}

#[tokio::test]
async fn imgproxy_info_extended_fields_pages_and_crop() {
    let config = base_config();
    let png = make_png(48, 36);
    let src = data_source(&png, "image/png", "png");
    let options =
        "s:1/f:1/d:1/b:1/sf:1/pn:1/a:1:1/avg:1:0/p:4/th:1/phash:1/chs:md5:sha256/c:0.5:0.5";
    let path = format!("/{options}/{src}");
    let sig = sign_path(
        &path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let info_path = format!("/info/{sig}{path}");
    let (st, _, body) = exec(&config, Method::GET, &info_path, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let info: serde_json::Value = serde_json::from_slice(&body).expect("info json");
    assert_eq!(info["bands"], 4);
    assert_eq!(info["sample_format"], "uchar");
    assert_eq!(info["pages_number"], 1);
    assert_eq!(info["alpha"], true);
    assert_eq!(info["has_transparency"], false);
    assert!(info["average"]["R"].is_number());
    assert!(info["palette"].as_array().is_some_and(|p| !p.is_empty()));
    let thumb = info["thumb_hash"].as_str().expect("thumb_hash");
    assert!(
        (42..=50).contains(&thumb.len()) && thumb.len().is_multiple_of(2),
        "unexpected standard ThumbHash hex length: {} ({thumb})",
        thumb.len()
    );
    assert!(thumb.chars().all(|ch| ch.is_ascii_hexdigit()));
    assert!(thumb.bytes().all(|b| b.is_ascii_hexdigit()));
    let phash = info["perceptual_hash"].as_str().expect("perceptual_hash");
    assert_eq!(phash.len(), 16);
    assert!(phash.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_eq!(info["hashsums"]["md5"].as_str().map(str::len), Some(32));
    assert_eq!(info["hashsums"]["sha256"].as_str().map(str::len), Some(64));
    assert!((info["crop"]["width"].as_f64().unwrap() - 0.5).abs() < 1e-6);
    assert!((info["crop"]["height"].as_f64().unwrap() - 0.5).abs() < 1e-6);
    assert!((info["crop"]["left"].as_f64().unwrap() - 0.25).abs() < 1e-6);
    assert!((info["crop"]["top"].as_f64().unwrap() - 0.25).abs() < 1e-6);

    // Transparent PNG reports alpha channel and transparency flags.
    let mut transparent = RgbaImage::new(4, 4);
    for (x, y, px) in transparent.enumerate_pixels_mut() {
        *px = if x == 0 && y == 0 {
            Rgba([255, 0, 0, 0])
        } else {
            Rgba([10, 20, 30, 255])
        };
    }
    let mut transparent_png = Vec::new();
    PngEncoder::new(&mut transparent_png)
        .write_image(&transparent, 4, 4, ColorType::Rgba8.into())
        .expect("encode transparent png");
    let tsrc = data_source(&transparent_png, "image/png", "png");
    let tpath = format!("/a:1:1/{tsrc}");
    let tsig = sign_path(
        &tpath,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let treq = format!("/info/{tsig}{tpath}");
    let (st, _, tbody) = exec(&config, Method::GET, &treq, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let tinfo: serde_json::Value = serde_json::from_slice(&tbody).expect("transparent info");
    assert_eq!(tinfo["alpha"], true);
    assert_eq!(tinfo["has_transparency"], true);

    // Multi-page GIF info page option selects the requested frame.
    let gif = make_animated_gif_3frames(8, 8);
    let gsrc = data_source(&gif, "image/gif", "gif");
    let gpath = format!("/d:1/pg:1/{gsrc}");
    let gsig = sign_path(
        &gpath,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let greq = format!("/info/{gsig}{gpath}");
    let (st, _, gbody) = exec(&config, Method::GET, &greq, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let ginfo: serde_json::Value = serde_json::from_slice(&gbody).expect("gif info");
    assert_eq!(ginfo["width"], 8);
    assert_eq!(ginfo["height"], 8);
}

#[tokio::test]
async fn imgproxy_onnx_dependent_options_require_explicit_onnx_enable() {
    let mut config = base_config();
    // Even when a model path is configured, ONNX is disabled unless explicitly enabled.
    config.object_detection_model_path = "/tmp/nonexistent-model.onnx".to_string();
    config.classification_model_path = "/tmp/nonexistent-classifier.onnx".to_string();
    config.enable_onnx = false;
    let png = make_png(24, 24);
    let src = data_source(&png, "image/png", "png");

    for options in ["g:obj", "g:objw:person:2", "c_obj:1.2", "bd:5", "dd:1"] {
        let req = sign(&config, &format!("/{options}/f:png/{src}"));
        let (st, _, _) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for {options}"
        );
    }
    for options in ["do:1", "cl:3"] {
        let path = format!("/{options}/{src}");
        let sig = sign_path(
            &path,
            &config.keys[0],
            &config.salts[0],
            config.signature_size,
        );
        let req = format!("/info/{sig}{path}");
        let (st, _, _) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for {options}"
        );
    }
    // Disabling an ONNX option explicitly remains accepted.
    let req = sign(&config, &format!("/dd:0/f:png/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
}

#[tokio::test]
async fn imgproxy_security_options_and_allow_lists() {
    let png = make_png(40, 20);
    let src = data_source(&png, "image/png", "png");

    let config = base_config();
    let req = sign(&config, &format!("/mrd:10/f:png/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    let path = format!("/msfs:100/{src}");
    let sig = sign_path(
        &path,
        &config.keys[0],
        &config.salts[0],
        config.signature_size,
    );
    let info_req = format!("/info/{sig}{path}");
    let (st, _, _) = exec(&config, Method::GET, &info_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    let mut allowed_security = base_config();
    allowed_security.allow_security_options = true;
    let (st, _, body) = exec(&allowed_security, Method::GET, &req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let decoded = decode_image(&body, None, 0).expect("decode mrd");
    assert_eq!(decoded.width, 10);
    assert_eq!(decoded.height, 5);

    let mut restricted = base_config();
    restricted.allowed_processing_options = ["rs", "f"].into_iter().map(str::to_string).collect();
    let (st, _, _) = exec(
        &restricted,
        Method::GET,
        &sign(&restricted, &format!("/hue:90/f:png/{src}")),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    let (st, _, _) = exec(
        &restricted,
        Method::GET,
        &sign(&restricted, &format!("/rs:fit:8:8/f:png/{src}")),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let mut info_restricted = base_config();
    info_restricted.allowed_info_options = ["s"].into_iter().map(str::to_string).collect();
    let ok_path = format!("/s:1/{src}");
    let ok_sig = sign_path(
        &ok_path,
        &info_restricted.keys[0],
        &info_restricted.salts[0],
        info_restricted.signature_size,
    );
    let (st, _, _) = exec(
        &info_restricted,
        Method::GET,
        &format!("/info/{ok_sig}{ok_path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let bad_path = format!("/d:1/{src}");
    let bad_sig = sign_path(
        &bad_path,
        &info_restricted.keys[0],
        &info_restricted.salts[0],
        info_restricted.signature_size,
    );
    let (st, _, _) = exec(
        &info_restricted,
        Method::GET,
        &format!("/info/{bad_sig}{bad_path}"),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn imgproxy_zoom_bipolar_crop_aspect_preferred_formats_and_chained_pipelines() {
    let config = base_config();
    let png = make_png(40, 20);
    let src = data_source(&png, "image/png", "png");

    // zoom:x:y affects width and height independently.
    let base = sign(&config, &format!("/rs:force:10:10/f:png/{src}"));
    let (_, _, base_body) = exec(&config, Method::GET, &base, HeaderMap::new()).await;
    let base_dec = decode_image(&base_body, None, 0).expect("base");
    assert_eq!((base_dec.width, base_dec.height), (10, 10));
    let zoomed = sign(&config, &format!("/rs:force:10:10/z:2:4/f:png/{src}"));
    let (st, _, zbody) = exec(&config, Method::GET, &zoomed, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let zdec = decode_image(&zbody, None, 0).expect("zoom");
    assert_eq!((zdec.width, zdec.height), (20, 40));
    let zoom_only = sign(&config, &format!("/z:2:1.5/f:png/{src}"));
    let (st, _, zonly_body) = exec(&config, Method::GET, &zoom_only, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let zonly = decode_image(&zonly_body, None, 0).expect("zoom only");
    assert_eq!((zonly.width, zonly.height), (80, 30));

    // crop_aspect_ratio enlarge expands the smaller dimension.
    let square = make_png(40, 40);
    let ssrc = data_source(&square, "image/png", "png");
    let small = sign(&config, &format!("/c:20:10/car:1:0/f:png/{ssrc}"));
    let (_, _, small_body) = exec(&config, Method::GET, &small, HeaderMap::new()).await;
    let small_dec = decode_image(&small_body, None, 0).expect("small crop");
    assert_eq!((small_dec.width, small_dec.height), (10, 10));
    let enlarged = sign(&config, &format!("/c:20:10/car:1:1/f:png/{ssrc}"));
    let (_, _, large_body) = exec(&config, Method::GET, &enlarged, HeaderMap::new()).await;
    let large_dec = decode_image(&large_body, None, 0).expect("enlarged crop");
    assert_eq!((large_dec.width, large_dec.height), (20, 20));

    // Chained pipelines apply sequentially.
    let chain = sign(&config, &format!("/rs:fit:20:20/f:png/-/w:10/f:png/{src}"));
    let (st, hdrs, chain_body) = exec(&config, Method::GET, &chain, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    let chain_dec = decode_image(&chain_body, None, 0).expect("chained");
    assert_eq!((chain_dec.width, chain_dec.height), (10, 5));

    let mut limited = base_config();
    limited.max_chained_pipelines = 1;
    let chain_limited = sign(&limited, &format!("/rs:fit:20:20/f:png/-/w:10/f:png/{src}"));
    let (st, _, _) = exec(&limited, Method::GET, &chain_limited, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Preferred formats choose webp for PNG sources when PNG is not preferred.
    let raw_data = format!("data:image/png;base64,{}", STANDARD.encode(&png));
    let no_ext_src = URL_SAFE_NO_PAD.encode(raw_data.as_bytes());
    let mut preferred = base_config();
    preferred.preferred_formats = vec!["webp".to_string(), "jpeg".to_string()];
    let pref_req = sign(&preferred, &format!("/w:10/{no_ext_src}"));
    let (st, hdrs, _) = exec(&preferred, Method::GET, &pref_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/webp")
    );

    // Auto WebP detection requires omitted extension/format.
    let mut auto = base_config();
    auto.auto_webp = true;
    let mut headers = HeaderMap::new();
    headers.insert("accept", HeaderValue::from_static("image/webp,image/png"));
    let auto_req = sign(&auto, &format!("/w:10/{no_ext_src}"));
    let (st, hdrs, _) = exec(&auto, Method::GET, &auto_req, headers.clone()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/webp")
    );
    assert_eq!(
        hdrs.get("vary").and_then(|v| v.to_str().ok()),
        Some("Accept")
    );

    // Enforce WebP overrides an explicit output format.
    let mut enforce = base_config();
    enforce.enforce_webp = true;
    let en_req = sign(&enforce, &format!("/w:10/f:png/{src}"));
    let (st, hdrs, _) = exec(&enforce, Method::GET, &en_req, headers).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/webp")
    );
}

#[tokio::test]
async fn imgproxy_quality_zero_dpi_autoquality_watermark_config_and_explicit_gaps() {
    let mut config = base_config();
    config.quality = 55;
    let png = make_png(32, 24);
    let src = data_source(&png, "image/png", "png");

    let default_jpg = sign(&config, &format!("/f:jpeg/{src}"));
    let zero_q = sign(&config, &format!("/q:0/f:jpeg/{src}"));
    let (_, _, a) = exec(&config, Method::GET, &default_jpg, HeaderMap::new()).await;
    let (_, _, b) = exec(&config, Method::GET, &zero_q, HeaderMap::new()).await;
    assert_eq!(a, b);

    // DPI writes pHYs for PNG and JFIF density for JPEG.
    let dpi_png_req = sign(&config, &format!("/dpi:300/f:png/{src}"));
    let (st, _, dpi_png) = exec(&config, Method::GET, &dpi_png_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert!(dpi_png.windows(4).any(|w| w == b"pHYs"));
    let dpi_jpg_req = sign(&config, &format!("/dpi:300/f:jpeg/{src}"));
    let (st, _, dpi_jpg) = exec(&config, Method::GET, &dpi_jpg_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert!(dpi_jpg
        .windows(5)
        .any(|w| w == [0x01, 0x01, 0x2c, 0x01, 0x2c]));

    // Autoquality dssim succeeds; ml requires an explicit fallback opt-in.
    let aq_req = sign(&config, &format!("/aq:dssim:0.5:10:90:0.1/f:jpeg/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &aq_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK, "autoquality dssim");
    let ml_req = sign(&config, &format!("/aq:ml:0.5:10:90:0.1/f:jpeg/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &ml_req, HeaderMap::new()).await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "autoquality ml without fallback"
    );
    let mut ml_config = base_config();
    ml_config.autoquality_ml_fallback = true;
    let ml_req = sign(&ml_config, &format!("/aq:ml:0.5:10:90:0.1/f:jpeg/{src}"));
    let (st, _, _) = exec(&ml_config, Method::GET, &ml_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK, "autoquality ml with fallback opt-in");
    let bad_aq = sign(&config, &format!("/aq:unknown/f:jpeg/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &bad_aq, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Configured watermark image is applied when wm is requested.
    let mut red = RgbaImage::new(8, 8);
    for px in red.pixels_mut() {
        *px = Rgba([255, 0, 0, 255]);
    }
    let mut red_png = Vec::new();
    PngEncoder::new(&mut red_png)
        .write_image(&red, 8, 8, ColorType::Rgba8.into())
        .expect("red png");
    let mut wm_config = base_config();
    wm_config.watermark_data = Some(red_png);
    wm_config.watermark_opacity = 0.5;
    let wm_req = sign(&wm_config, &format!("/wm:1:ce/f:png/{src}"));
    let (st, _, wm_out) = exec(&wm_config, Method::GET, &wm_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    let wm_dec = decode_image(&wm_out, None, 0).expect("watermark decode");
    let center = ((wm_dec.height / 2) * wm_dec.width + wm_dec.width / 2) as usize * 4;
    assert!(wm_dec.rgba[center] > wm_dec.rgba[center + 1] + 30);

    // Unsupported explicit options fail loudly instead of silently ignoring.
    for options in ["cp:unknown-profile"] {
        let req = sign(&config, &format!("/{options}/f:png/{src}"));
        let (st, _, _) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for {options}"
        );
    }
}

#[tokio::test]
async fn imgproxy_autoquality_dssim_trades_quality_against_real_ssim_metric() {
    let config = base_config();
    let width = 40_u32;
    let height = 40_u32;
    let mut img = RgbaImage::new(width, height);
    let mut state = 0x1234_5678_u32;
    for (x, y, px) in img.enumerate_pixels_mut() {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let r = (state >> 24) as u8;
        let g = (state >> 16) as u8;
        let b = (state >> 8) as u8;
        // Mix sharp structure with noise so quality changes are measurable.
        let checker = if ((state & 8) == 0) ^ (((x / 4) + (y / 4)) % 2 == 0) {
            255
        } else {
            0
        };
        *px = Rgba([
            r / 2 + checker / 2,
            g / 2 + checker / 2,
            b / 2 + checker / 2,
            255,
        ]);
    }
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(&img, width, height, ColorType::Rgba8.into())
        .expect("encode noisy png");
    let src = data_source(&png, "image/png", "png");

    let high_req = sign(
        &config,
        &format!("/aq:dssim:0.005:10:95:0.005/f:jpeg/{src}"),
    );
    let low_req = sign(&config, &format!("/aq:dssim:0.35:10:95:0.02/f:jpeg/{src}"));
    let (st_high, _, high) = exec(&config, Method::GET, &high_req, HeaderMap::new()).await;
    let (st_low, _, low) = exec(&config, Method::GET, &low_req, HeaderMap::new()).await;
    assert_eq!(st_high, StatusCode::OK);
    assert_eq!(st_low, StatusCode::OK);
    assert!(
        high.len() > low.len(),
        "strict DSSIM target should keep more detail than loose target (high={} low={})",
        high.len(),
        low.len()
    );

    // Minimum quality is respected even when the target is already met.
    let min_req = sign(&config, &format!("/aq:dssim:5.0:70:80:0.01/f:jpeg/{src}"));
    let (st_min, _, min_body) = exec(&config, Method::GET, &min_req, HeaderMap::new()).await;
    assert_eq!(st_min, StatusCode::OK);
    let plain_req = sign(&config, &format!("/q:70/f:jpeg/{src}"));
    let (_, _, plain) = exec(&config, Method::GET, &plain_req, HeaderMap::new()).await;
    assert_eq!(
        min_body, plain,
        "min quality should match exact q=70 output"
    );

    // aq:dssim owns quality selection: explicit q is ignored, and q:max is
    // respected exactly even when the target is unreachable and max is not
    // aligned to the legacy five-point stepping.
    let high_with_q = sign(
        &config,
        &format!("/q:10/aq:dssim:0.005:10:95:0.005/f:jpeg/{src}"),
    );
    let (st_q, _, with_q) = exec(&config, Method::GET, &high_with_q, HeaderMap::new()).await;
    assert_eq!(st_q, StatusCode::OK);
    assert_eq!(with_q, high, "autoquality should override explicit q");

    let unreachable_req = sign(
        &config,
        &format!("/aq:dssim:0.0000001:10:73:0/f:jpeg/{src}"),
    );
    let (st_unreach, _, unreach) =
        exec(&config, Method::GET, &unreachable_req, HeaderMap::new()).await;
    assert_eq!(st_unreach, StatusCode::OK);
    let q73_req = sign(&config, &format!("/q:73/f:jpeg/{src}"));
    let (_, _, q73) = exec(&config, Method::GET, &q73_req, HeaderMap::new()).await;
    assert_eq!(unreach, q73, "unreachable target should return exact q=max");

    // Conflicting or unsupported combinations must fail explicitly rather
    // than silently ignoring a budget/format/animation option.
    for path in [
        format!("/aq:dssim:0.1:10:90:0.01/mb:1000/f:jpeg/{src}"),
        format!("/aq:dssim:0.1:10:90:0.01/f:png/{src}"),
        format!("/aq:ml:0.1:10:90:0.01/f:png/{src}"),
    ] {
        let req = sign(&config, &path);
        let (st, _, _) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
        assert_eq!(
            st,
            StatusCode::UNPROCESSABLE_ENTITY,
            "expected 422 for {path}"
        );
    }

    let gif_src = data_source(&make_animated_gif_3frames(8, 8), "image/gif", "gif");
    let animated_req = sign(
        &config,
        &format!("/aq:dssim:0.1:10:90:0.01/f:webp/{gif_src}"),
    );
    let (st_anim, _, _) = exec(&config, Method::GET, &animated_req, HeaderMap::new()).await;
    assert_eq!(st_anim, StatusCode::UNPROCESSABLE_ENTITY);
    let single_req = sign(
        &config,
        &format!("/pg:1/aq:dssim:0.1:10:90:0.01/f:webp/{gif_src}"),
    );
    let (st_single, _, single) = exec(&config, Method::GET, &single_req, HeaderMap::new()).await;
    assert_eq!(st_single, StatusCode::OK);
    assert!(single.starts_with(b"RIFF"));
}

#[tokio::test]
async fn imgproxy_result_cache_etag_vary_cache_tags_and_bypass() {
    let mut config = base_config();
    config.allow_bypass_cache = true;
    config.cache_tags_format = "all".to_string();
    let png = make_png(24, 24);
    let src = data_source(&png, "image/png", "png");
    let state = Arc::new(GatewayState::from_config(config.clone()).expect("state"));

    // bypass_cache must be denied by default.
    let mut denied_config = base_config();
    denied_config.allow_bypass_cache = false;
    let denied_state = Arc::new(GatewayState::from_config(denied_config.clone()).expect("state"));
    let denied_req = sign(&denied_config, &format!("/bc:1/f:jpeg/{src}"));
    let (st, _, _) =
        exec_with_state(denied_state, Method::GET, &denied_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // Processed image result is cached; ETag supports conditional GET and HEAD.
    let path = format!("/ct:alpha:beta/f:best/{src}");
    let signed = sign(&config, &path);
    let mut accept = HeaderMap::new();
    accept.insert("accept", HeaderValue::from_static("image/webp"));
    let (st, headers, body) =
        exec_with_state(state.clone(), Method::GET, &signed, accept.clone()).await;
    assert_eq!(st, StatusCode::OK);
    let etag = headers
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .expect("etag")
        .to_string();
    assert!(etag.starts_with('"') && etag.ends_with('"'));
    assert_eq!(
        headers.get("vary").and_then(|v| v.to_str().ok()),
        Some("Accept")
    );
    assert_eq!(
        headers
            .get("x-amz-meta-cache-tag")
            .and_then(|v| v.to_str().ok()),
        Some("alpha,beta")
    );
    assert_eq!(
        headers.get("cache-tag").and_then(|v| v.to_str().ok()),
        Some("alpha,beta")
    );

    let (st2, headers2, body2) =
        exec_with_state(state.clone(), Method::GET, &signed, accept.clone()).await;
    assert_eq!(st2, StatusCode::OK);
    assert_eq!(body2, body);
    assert_eq!(
        headers2.get("etag").and_then(|v| v.to_str().ok()),
        Some(etag.as_str())
    );
    assert_eq!(
        headers2
            .get("x-amz-meta-cache-tag")
            .and_then(|v| v.to_str().ok()),
        Some("alpha,beta")
    );

    let mut conditional = accept.clone();
    conditional.insert(
        "if-none-match",
        HeaderValue::from_str(&etag).expect("etag header"),
    );
    let (st304, headers304, body304) =
        exec_with_state(state.clone(), Method::GET, &signed, conditional.clone()).await;
    assert_eq!(st304, StatusCode::NOT_MODIFIED);
    assert!(body304.is_empty());
    assert_eq!(
        headers304.get("etag").and_then(|v| v.to_str().ok()),
        Some(etag.as_str())
    );

    let (st_head, _, body_head) =
        exec_with_state(state.clone(), Method::HEAD, &signed, accept).await;
    assert_eq!(st_head, StatusCode::OK);
    assert!(body_head.is_empty());

    // Bypass cache still returns a fresh response and skips cache insertion.
    let bypass_path = format!("/bc:1/f:jpeg/{src}");
    let bypass_signed = sign(&config, &bypass_path);
    let (st_bypass, _, _) =
        exec_with_state(state.clone(), Method::GET, &bypass_signed, HeaderMap::new()).await;
    assert_eq!(st_bypass, StatusCode::OK);

    let metrics = supacloud_image_gateway::metrics::render();
    assert!(metrics.contains("supacloud_image_cache_hits_total"));
    assert!(metrics.contains("supacloud_image_cache_misses_total"));
    assert!(metrics.contains("supacloud_image_requests_total"));
}

#[tokio::test]
async fn imgproxy_s3_native_source_signs_requests_and_enforces_bucket_allowlist() {
    let png = make_png(16, 16);
    let expected_png = png.clone();
    let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let seen_handler = seen.clone();
    let app = Router::new().fallback(get(move |uri: Uri, headers: HeaderMap| {
        let png = png.clone();
        let seen = seen_handler.clone();
        async move {
            let path = uri.path().to_string();
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            seen.lock().expect("seen").push(format!("{path}|{auth}"));
            if auth.starts_with("AWS4-HMAC-SHA256 Credential=AKIA_TEST_S3/") {
                (StatusCode::OK, [("content-type", "image/png")], png)
            } else {
                (
                    StatusCode::FORBIDDEN,
                    [("content-type", "text/plain")],
                    Vec::new(),
                )
            }
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock s3");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    config.s3_endpoint = format!("http://{addr}");
    config.s3_region = "us-east-1".to_string();
    config.s3_access_key_id = "AKIA_TEST_S3".to_string();
    config.s3_secret_access_key = "test-secret".to_string();
    config.s3_path_style = true;
    config.s3_allowed_buckets = vec!["test-bucket".to_string()];

    let source = format!(
        "{}.png",
        URL_SAFE_NO_PAD.encode(b"s3://test-bucket/dir/img.png")
    );
    let signed = sign(&config, &format!("/rs:fit:12:12/f:png/{source}"));
    let (st, hdrs, body) = exec(&config, Method::GET, &signed, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK, "s3 fetch should succeed");
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert!(body.starts_with(b"\x89PNG"));
    let seen_entries = seen.lock().expect("seen").clone();
    assert_eq!(seen_entries.len(), 1);
    assert!(seen_entries[0]
        .starts_with("/test-bucket/dir/img.png|AWS4-HMAC-SHA256 Credential=AKIA_TEST_S3/"));
    assert!(seen_entries[0].contains("/us-east-1/s3/aws4_request"));
    assert!(seen_entries[0].contains("SignedHeaders=host;x-amz-content-sha256;x-amz-date"));

    // raw:1 streams the S3 object without image decoding/re-encoding.
    let raw_signed = sign(&config, &format!("/raw:1/{source}"));
    let (st, hdrs, body) = exec(&config, Method::GET, &raw_signed, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK, "s3 raw fetch should succeed");
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert_eq!(
        hdrs.get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<usize>().ok()),
        Some(expected_png.len())
    );
    assert_eq!(body, expected_png);

    // Disallowed bucket and missing endpoint fail explicitly.
    let disallowed_source = format!(
        "{}.png",
        URL_SAFE_NO_PAD.encode(b"s3://other-bucket/img.png")
    );
    let disabled = sign(&config, &format!("/rs:fit:12:12/f:png/{disallowed_source}"));
    let (st, _, _) = exec(&config, Method::GET, &disabled, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let mut missing_endpoint = config.clone();
    missing_endpoint.s3_endpoint.clear();
    let signed_missing = sign(&missing_endpoint, &format!("/rs:fit:12:12/f:png/{source}"));
    let (st, _, _) = exec(
        &missing_endpoint,
        Method::GET,
        &signed_missing,
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn imgproxy_gcs_native_raw_source_streams_without_buffering() {
    let png = make_png(16, 16);
    let expected_png = png.clone();
    let seen_auth = Arc::new(std::sync::Mutex::new(String::new()));
    let seen_auth_handler = seen_auth.clone();
    let app = Router::new().fallback(get(move |uri: Uri, headers: HeaderMap| {
        let png = png.clone();
        let seen_auth = seen_auth_handler.clone();
        async move {
            let path = uri.path().to_string();
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            *seen_auth.lock().expect("auth") = auth.clone();
            if path == "/test-bucket/dir/img.png" && auth == "Bearer test-token" {
                (StatusCode::OK, [("content-type", "image/png")], png)
            } else {
                (
                    StatusCode::FORBIDDEN,
                    [("content-type", "text/plain")],
                    Vec::new(),
                )
            }
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock gcs");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    config.gcs_endpoint = format!("http://{addr}");
    config.gcs_access_token = "test-token".to_string();
    config.gcs_allowed_buckets = vec!["test-bucket".to_string()];

    let source = format!(
        "{}.png",
        URL_SAFE_NO_PAD.encode(b"gs://test-bucket/dir/img.png")
    );
    let signed = sign(&config, &format!("/raw:1/{source}"));
    let (st, hdrs, body) = exec(&config, Method::GET, &signed, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK, "gcs raw fetch should succeed");
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert_eq!(
        hdrs.get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<usize>().ok()),
        Some(expected_png.len())
    );
    assert_eq!(body, expected_png);
    assert_eq!(
        seen_auth.lock().expect("auth").as_str(),
        "Bearer test-token"
    );
}

#[tokio::test]
async fn imgproxy_gcs_raw_stream_detects_mime_and_head_length_without_content_length() {
    let png = make_png(16, 16);
    let png_for_mime = png.clone();
    let png_for_stream = png.clone();
    let app = Router::new().fallback(get(move |uri: Uri| {
        let png_for_mime = png_for_mime.clone();
        let png_for_stream = png_for_stream.clone();
        async move {
            match uri.path() {
                "/test-bucket/dir/img" => Response::builder()
                    .status(StatusCode::OK)
                    .body(Body::from(png_for_mime))
                    .expect("mime response"),
                "/test-bucket/dir/chunked" => {
                    let stream = futures_util::stream::iter(vec![Ok::<Bytes, std::io::Error>(
                        Bytes::from(png_for_stream),
                    )]);
                    Response::builder()
                        .status(StatusCode::OK)
                        .body(Body::from_stream(stream))
                        .expect("chunked response")
                }
                "/test-bucket/dir/oversized" => {
                    let stream = futures_util::stream::iter(vec![Ok::<Bytes, std::io::Error>(
                        Bytes::from(vec![0u8; 64]),
                    )]);
                    Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "image/png")
                        .body(Body::from_stream(stream))
                        .expect("oversized response")
                }
                _ => Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(Body::empty())
                    .expect("not found"),
            }
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock gcs");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    config.gcs_endpoint = format!("http://{addr}");
    config.gcs_access_token = "test-token".to_string();
    config.gcs_allowed_buckets = vec!["test-bucket".to_string()];

    let mime_source = URL_SAFE_NO_PAD.encode(b"gs://test-bucket/dir/img");
    let mime_req = sign(&config, &format!("/raw:1/{mime_source}"));
    let (st, hdrs, body) = exec(&config, Method::GET, &mime_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK, "mime-less raw fetch should succeed");
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png"),
        "missing Content-Type must fall back to magic detection"
    );
    assert_eq!(body, png);

    let chunked_source = URL_SAFE_NO_PAD.encode(b"gs://test-bucket/dir/chunked");
    let head_req = sign(&config, &format!("/raw:1/{chunked_source}"));
    let (st, hdrs, body) = exec(&config, Method::HEAD, &head_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK, "chunked raw HEAD should succeed");
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png"),
        "HEAD should still detect MIME from the prefix"
    );
    assert_eq!(
        hdrs.get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<usize>().ok()),
        Some(png.len()),
        "HEAD must report the actual object size when upstream omits Content-Length"
    );
    assert!(body.is_empty());

    config.allow_security_options = true;
    let oversized_source = URL_SAFE_NO_PAD.encode(b"gs://test-bucket/dir/oversized");
    let oversized_req = sign(&config, &format!("/raw:1/msfs:32/{oversized_source}"));
    let (st, _, _) = exec(&config, Method::GET, &oversized_req, HeaderMap::new()).await;
    assert_eq!(
        st,
        StatusCode::PAYLOAD_TOO_LARGE,
        "unknown-length flat object larger than msfs must fail with 413 before streaming"
    );
}

#[tokio::test]
async fn imgproxy_raw_stream_starts_before_upstream_completes() {
    let release_second = Arc::new(Notify::new());
    let release_second_handler = release_second.clone();
    let app = Router::new().fallback(get(move |_uri: Uri| {
        let release_second = release_second_handler.clone();
        async move {
            let body = futures_util::stream::once(async {
                Ok::<Bytes, std::io::Error>(Bytes::from_static(b"first-chunk"))
            })
            .chain(futures_util::stream::once(async move {
                release_second.notified().await;
                Ok::<Bytes, std::io::Error>(Bytes::from_static(b"second-chunk"))
            }));
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "image/png")
                .body(Body::from_stream(body))
                .expect("streaming response")
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock stream");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    config.timeout_ms = 150;
    let source = URL_SAFE_NO_PAD.encode(format!("http://{addr}/stream.png").as_bytes());
    let signed = sign(&config, &format!("/raw:1/{source}"));
    let state = Arc::new(GatewayState::from_config(config).expect("gateway state"));
    let uri: Uri = signed.parse().expect("valid uri");
    let response = tokio::time::timeout(
        Duration::from_secs(2),
        handle_imgproxy_request(state, Method::GET, uri, HeaderMap::new()),
    )
    .await
    .expect("response headers must arrive before upstream body completes");
    assert_eq!(response.status(), StatusCode::OK);

    let mut body_stream = response.into_body().into_data_stream();
    let first = tokio::time::timeout(Duration::from_secs(2), body_stream.next())
        .await
        .expect("first chunk timeout")
        .expect("first chunk missing")
        .expect("first chunk");
    assert_eq!(first.as_ref(), b"first-chunk");

    // Pause downstream longer than the configured request timeout. Streaming
    // sources must not expire a healthy transfer because the client is slow.
    tokio::time::sleep(Duration::from_millis(350)).await;
    release_second.notify_one();
    let mut rest = Vec::new();
    while let Some(chunk) = tokio::time::timeout(Duration::from_secs(2), body_stream.next())
        .await
        .expect("remaining body timeout")
    {
        rest.extend_from_slice(&chunk.expect("second chunk"));
    }
    assert_eq!(rest, b"second-chunk");
}

#[tokio::test]
async fn imgproxy_raw_body_failure_uses_buffered_fallback() {
    let fallback_png = make_png(8, 8);
    let fallback_body = fallback_png.clone();
    let app = Router::new().fallback(get(move |uri: Uri| {
        let fallback_body = fallback_body.clone();
        async move {
            match uri.path() {
                "/broken.png" => {
                    let stream = futures_util::stream::once(async {
                        Ok::<Bytes, std::io::Error>(Bytes::from_static(b"partial"))
                    })
                    .chain(futures_util::stream::once(async {
                        // Give hyper time to flush the 200 headers and the first
                        // chunk before the body fails, ensuring the fallback path
                        // is exercised after response commitment.
                        tokio::time::sleep(Duration::from_millis(120)).await;
                        Err(std::io::Error::other("truncated upstream body"))
                    }));
                    Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "image/png")
                        .body(Body::from_stream(stream))
                        .expect("broken response")
                }
                "/fallback.png" => Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "image/png")
                    .body(Body::from(fallback_body))
                    .expect("fallback response"),
                _ => Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(Body::empty())
                    .expect("not found"),
            }
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind fallback mock");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    let fallback_url = format!("http://{addr}/fallback.png");
    let fallback_opt = URL_SAFE_NO_PAD.encode(fallback_url.as_bytes());
    let source = format!(
        "{}.png",
        URL_SAFE_NO_PAD.encode(format!("http://{addr}/broken.png").as_bytes())
    );
    let signed = sign(&config, &format!("/raw:1/fiu:{fallback_opt}/{source}"));
    let (st, hdrs, body) = exec(&config, Method::GET, &signed, HeaderMap::new()).await;
    assert_eq!(
        st,
        StatusCode::OK,
        "fallback should replace broken raw body"
    );
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    assert_eq!(body, fallback_png);
}

#[tokio::test]
async fn imgproxy_native_object_raw_sources_stream_before_upstream_completes() {
    let release_s3 = Arc::new(Notify::new());
    let release_gcs = Arc::new(Notify::new());
    let release_s3_handler = release_s3.clone();
    let release_gcs_handler = release_gcs.clone();
    let app = Router::new().fallback(get(move |uri: Uri, _headers: HeaderMap| {
        let release_s3 = release_s3_handler.clone();
        let release_gcs = release_gcs_handler.clone();
        async move {
            let (first, second, release) = match uri.path() {
                "/s3-bucket/dir/s3-stream.png" => (
                    Bytes::from_static(b"first-s3-chunk"),
                    Bytes::from_static(b"second-s3-chunk"),
                    release_s3,
                ),
                "/gcs-bucket/dir/gcs-stream.png" => (
                    Bytes::from_static(b"first-gcs-chunk"),
                    Bytes::from_static(b"second-gcs-chunk"),
                    release_gcs,
                ),
                _ => {
                    return Response::builder()
                        .status(StatusCode::NOT_FOUND)
                        .body(Body::empty())
                        .expect("not found");
                }
            };
            let total_len = (first.len() + second.len()).to_string();
            let stream =
                futures_util::stream::once(async move { Ok::<Bytes, std::io::Error>(first) })
                    .chain(futures_util::stream::once(async move {
                        release.notified().await;
                        Ok::<Bytes, std::io::Error>(second)
                    }));
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "image/png")
                .header("content-length", total_len)
                .body(Body::from_stream(stream))
                .expect("native streaming response")
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind native streaming mock");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    config.timeout_ms = 150;
    config.s3_endpoint = format!("http://{addr}");
    config.s3_region = "us-east-1".to_string();
    config.s3_access_key_id = "AKIA_TEST_S3".to_string();
    config.s3_secret_access_key = "test-secret".to_string();
    config.s3_path_style = true;
    config.s3_allowed_buckets = vec!["s3-bucket".to_string()];
    config.gcs_endpoint = format!("http://{addr}");
    config.gcs_access_token = "test-token".to_string();
    config.gcs_allowed_buckets = vec!["gcs-bucket".to_string()];
    let state = Arc::new(GatewayState::from_config(config.clone()).expect("gateway state"));

    let cases = [
        (
            URL_SAFE_NO_PAD.encode(b"s3://s3-bucket/dir/s3-stream.png"),
            b"first-s3-chunk".as_slice(),
            b"second-s3-chunk".as_slice(),
            release_s3,
        ),
        (
            URL_SAFE_NO_PAD.encode(b"gs://gcs-bucket/dir/gcs-stream.png"),
            b"first-gcs-chunk".as_slice(),
            b"second-gcs-chunk".as_slice(),
            release_gcs,
        ),
    ];
    for (source, first_expected, second_expected, release) in cases {
        let signed = sign(&config, &format!("/raw:1/{source}"));
        let uri: Uri = signed.parse().expect("valid uri");
        let response = tokio::time::timeout(
            Duration::from_secs(2),
            handle_imgproxy_request(state.clone(), Method::GET, uri, HeaderMap::new()),
        )
        .await
        .expect("native object response headers must arrive before upstream completes");
        assert_eq!(response.status(), StatusCode::OK);

        let mut body_stream = response.into_body().into_data_stream();
        let first = tokio::time::timeout(Duration::from_secs(2), body_stream.next())
            .await
            .expect("first native chunk timeout")
            .expect("first native chunk missing")
            .expect("first native chunk");
        assert_eq!(first.as_ref(), first_expected);

        // Also verify downstream backpressure does not expire native streams.
        tokio::time::sleep(Duration::from_millis(350)).await;
        release.notify_one();
        let mut rest = Vec::new();
        while let Some(chunk) = tokio::time::timeout(Duration::from_secs(2), body_stream.next())
            .await
            .expect("remaining native body timeout")
        {
            rest.extend_from_slice(&chunk.expect("second native chunk"));
        }
        assert_eq!(rest, second_expected);
    }
}

#[tokio::test]
async fn imgproxy_raw_http_untyped_svg_is_not_promoted_inline() {
    let svg = Bytes::from_static(
        br#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#,
    );
    let fallback_png = make_png(8, 8);
    let app = Router::new().fallback(get(move |uri: Uri| {
        let svg = svg.clone();
        let fallback_png = fallback_png.clone();
        async move {
            match uri.path() {
                "/payload.png" | "/untyped" => Response::builder()
                    .status(StatusCode::OK)
                    .body(Body::from(svg))
                    .expect("svg response"),
                "/fallback.png" => Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "image/png")
                    .body(Body::from(fallback_png))
                    .expect("fallback response"),
                _ => Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(Body::empty())
                    .expect("not found"),
            }
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind untyped http mock");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    let png_url = format!("http://{addr}/payload.png");
    let source_png = format!("{}.png", URL_SAFE_NO_PAD.encode(png_url.as_bytes()));
    let signed_png = sign(&config, &format!("/raw:1/{source_png}"));
    let (st, hdrs, body) = exec(&config, Method::GET, &signed_png, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png"),
        "untyped HTTP raw response must keep extension MIME, not probe to SVG"
    );
    assert!(body.starts_with(b"<svg"));

    let untyped_url = format!("http://{addr}/untyped");
    let source_untyped = URL_SAFE_NO_PAD.encode(untyped_url.as_bytes());
    let signed_untyped = sign(&config, &format!("/raw:1/{source_untyped}"));
    let (st, hdrs, body) = exec(&config, Method::GET, &signed_untyped, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("application/octet-stream"),
        "untyped HTTP raw response must not be promoted to inline SVG"
    );
    assert!(body.starts_with(b"<svg"));

    // Configuring a fallback forces bounded staging internally, but must keep
    // the same HTTP MIME policy for successful responses.
    let fallback_url = format!("http://{addr}/fallback.png");
    let fallback_opt = URL_SAFE_NO_PAD.encode(fallback_url.as_bytes());
    let signed_png_fallback = sign(&config, &format!("/raw:1/fiu:{fallback_opt}/{source_png}"));
    let (st, hdrs, body) = exec(&config, Method::GET, &signed_png_fallback, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png"),
        "fallback-enabled HTTP raw response must keep extension MIME"
    );
    assert!(body.starts_with(b"<svg"));

    let signed_untyped_fallback = sign(
        &config,
        &format!("/raw:1/fiu:{fallback_opt}/{source_untyped}"),
    );
    let (st, hdrs, body) = exec(
        &config,
        Method::GET,
        &signed_untyped_fallback,
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("application/octet-stream"),
        "fallback-enabled untyped HTTP raw response must not be promoted to SVG"
    );
    assert!(body.starts_with(b"<svg"));

    let upper_url = format!("HTTP://{addr}/untyped");
    let source_upper = URL_SAFE_NO_PAD.encode(upper_url.as_bytes());
    let signed_upper_fallback = sign(
        &config,
        &format!("/raw:1/fiu:{fallback_opt}/{source_upper}"),
    );
    let (st, hdrs, body) = exec(
        &config,
        Method::GET,
        &signed_upper_fallback,
        HeaderMap::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("application/octet-stream"),
        "mixed-case HTTP scheme must keep the HTTP MIME policy"
    );
    assert!(body.starts_with(b"<svg"));
}

#[tokio::test]
async fn imgproxy_gcs_mime_probe_stops_after_conclusive_signature() {
    let png = make_png(16, 16);
    let total_len = png.len().to_string();
    let first = Bytes::copy_from_slice(&png[..8]);
    let second = Bytes::copy_from_slice(&png[8..]);
    let release = Arc::new(Notify::new());
    let release_handler = release.clone();
    let app = Router::new().fallback(get(move |uri: Uri| {
        let first = first.clone();
        let second = second.clone();
        let total_len = total_len.clone();
        let release = release_handler.clone();
        async move {
            if uri.path() != "/test-bucket/dir/gated-mime.png" {
                return Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(Body::empty())
                    .expect("not found");
            }
            let stream =
                futures_util::stream::once(async move { Ok::<Bytes, std::io::Error>(first) })
                    .chain(futures_util::stream::once(async move {
                        release.notified().await;
                        Ok::<Bytes, std::io::Error>(second)
                    }));
            Response::builder()
                .status(StatusCode::OK)
                .header("content-length", total_len)
                .body(Body::from_stream(stream))
                .expect("gated mime response")
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind gcs mime mock");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    config.gcs_endpoint = format!("http://{addr}");
    config.gcs_access_token = "test-token".to_string();
    config.gcs_allowed_buckets = vec!["test-bucket".to_string()];
    let source = URL_SAFE_NO_PAD.encode(b"gs://test-bucket/dir/gated-mime.png");
    let signed = sign(&config, &format!("/raw:1/{source}"));
    let state = Arc::new(GatewayState::from_config(config).expect("gateway state"));
    let uri: Uri = signed.parse().expect("valid uri");
    let response = tokio::time::timeout(
        Duration::from_secs(2),
        handle_imgproxy_request(state, Method::GET, uri, HeaderMap::new()),
    )
    .await
    .expect("conclusive PNG signature must stop prefix probing before second chunk");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("image/png")
    );

    release.notify_one();
    let body = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("collect gated mime body");
    assert_eq!(body.as_ref(), png.as_slice());
}

#[tokio::test]
async fn imgproxy_flat_object_headers_and_body_share_upstream_budget() {
    let png = make_png(16, 16);
    let total_len = png.len().to_string();
    let app = Router::new().fallback(get(move |uri: Uri| {
        let png = png.clone();
        let total_len = total_len.clone();
        async move {
            if uri.path() != "/test-bucket/dir/slow-budget.png" {
                return Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(Body::empty())
                    .expect("not found");
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
            let stream = futures_util::stream::once(async move {
                tokio::time::sleep(Duration::from_millis(80)).await;
                Ok::<Bytes, std::io::Error>(Bytes::from(png))
            });
            Response::builder()
                .status(StatusCode::OK)
                .header("content-length", total_len)
                .body(Body::from_stream(stream))
                .expect("slow budget response")
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind slow budget mock");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    config.timeout_ms = 150;
    config.gcs_endpoint = format!("http://{addr}");
    config.gcs_access_token = "test-token".to_string();
    config.gcs_allowed_buckets = vec!["test-bucket".to_string()];
    let source = URL_SAFE_NO_PAD.encode(b"gs://test-bucket/dir/slow-budget.png");
    let signed = sign(&config, &format!("/raw:1/{source}"));
    let (st, _, body) = exec(&config, Method::GET, &signed, HeaderMap::new()).await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "header fetch and first body/MIME read must share one upstream timeout budget"
    );
    assert!(!body.starts_with(b"\x89PNG"));
}

#[tokio::test]
async fn imgproxy_raw_http_redirect_chain_shares_upstream_budget() {
    let png = make_png(8, 8);
    let app = Router::new().fallback(get(move |uri: Uri| {
        let png = png.clone();
        async move {
            match uri.path() {
                "/redir1" => {
                    tokio::time::sleep(Duration::from_millis(70)).await;
                    Response::builder()
                        .status(StatusCode::FOUND)
                        .header("location", "/redir2")
                        .body(Body::empty())
                        .expect("redirect 1")
                }
                "/redir2" => {
                    tokio::time::sleep(Duration::from_millis(70)).await;
                    Response::builder()
                        .status(StatusCode::FOUND)
                        .header("location", "/final.png")
                        .body(Body::empty())
                        .expect("redirect 2")
                }
                "/final.png" => Response::builder()
                    .status(StatusCode::OK)
                    .header("content-type", "image/png")
                    .body(Body::from(png))
                    .expect("final response"),
                _ => Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(Body::empty())
                    .expect("not found"),
            }
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind redirect mock");
    let addr = listener.local_addr().expect("mock addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    config.timeout_ms = 100;
    let source = format!(
        "{}.png",
        URL_SAFE_NO_PAD.encode(format!("http://{addr}/redir1").as_bytes())
    );
    let signed = sign(&config, &format!("/raw:1/{source}"));
    let (st, _, _) = exec(&config, Method::GET, &signed, HeaderMap::new()).await;
    assert_eq!(
        st,
        StatusCode::UNPROCESSABLE_ENTITY,
        "raw HTTP redirect chain must share one upstream timeout budget"
    );
}

#[tokio::test]
async fn imgproxy_heic_and_jxl_encoding_contracts() {
    let mut config = base_config();
    let src = data_source(&make_png(16, 16), "image/png", "png");

    // Native HEIC encoder (heifer encoder feature).
    let heic_req = sign(&config, &format!("/f:heic/{src}"));
    let (st, hdrs, body) = exec(&config, Method::GET, &heic_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK, "heic encode");
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/heic")
    );
    assert!(body.len() > 16 && &body[4..8] == b"ftyp");
    let decoded = decode_image(&body, None, 0).expect("decode heic output");
    assert_eq!((decoded.width, decoded.height), (16, 16));

    // Missing cjxl fails explicitly.
    config.jxl_encoder_path = "/definitely/not/cjxl".to_string();
    let jxl_req = sign(&config, &format!("/f:jxl/{src}"));
    let (st, _, _) = exec(&config, Method::GET, &jxl_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // External cjxl contract via a deterministic stub.
    let dir = tempfile::tempdir().expect("tempdir");
    let stub = dir.path().join("mock-cjxl");
    std::fs::write(
        &stub,
        "#!/bin/sh\nprintf 'JXL' > \"$2\"\n\"$2\" >/dev/null\nprintf 'JXL' > \"$2\"\n",
    )
    .expect("write stub");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    }
    config.jxl_encoder_path = stub.to_string_lossy().to_string();
    let jxl_req = sign(&config, &format!("/f:jxl/{src}"));
    let (st, hdrs, body) = exec(&config, Method::GET, &jxl_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK, "jxl encode via cjxl contract");
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/jxl")
    );
    assert!(body.starts_with(b"JXL"));
}

#[tokio::test]
async fn imgproxy_gcs_azure_and_swift_native_sources() {
    let png = make_png(16, 16);
    let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let seen_handler = seen.clone();
    let app = Router::new().fallback(get(move |uri: Uri, headers: HeaderMap| {
        let png = png.clone();
        let seen = seen_handler.clone();
        async move {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let token = headers
                .get("x-auth-token")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            seen.lock()
                .expect("seen")
                .push(format!("{}|{auth}|{token}", uri.path()));
            (StatusCode::OK, [("content-type", "image/png")], png)
        }
    }));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut config = base_config();
    config.allow_loopback = true;
    config.gcs_endpoint = format!("http://{addr}");
    config.gcs_access_token = "gcs-token".to_string();
    config.gcs_allowed_buckets = vec!["gcs-bucket".to_string()];
    config.azure_endpoint = format!("http://{addr}");
    config.azure_account = "acct".to_string();
    config.azure_key = base64::engine::general_purpose::STANDARD.encode(b"azure-secret-key");
    config.azure_allowed_containers = vec!["az-container".to_string()];
    config.swift_endpoint = format!("http://{addr}");
    config.swift_token = "swift-token".to_string();
    config.swift_allowed_containers = vec!["swift-container".to_string()];

    for (source, expected_path) in [
        ("gs://gcs-bucket/img.png", "/gcs-bucket/img.png"),
        ("az://az-container/img.png", "/az-container/img.png"),
        (
            "swift://swift-container/img.png",
            "/swift-container/img.png",
        ),
    ] {
        let src = format!("{}.png", URL_SAFE_NO_PAD.encode(source.as_bytes()));
        let req = sign(&config, &format!("/rs:fit:12:12/f:png/{src}"));
        let (st, _, body) = exec(&config, Method::GET, &req, HeaderMap::new()).await;
        assert_eq!(st, StatusCode::OK, "source {source}");
        assert!(body.starts_with(b"\x89PNG"));
        let entries = seen.lock().expect("seen").clone();
        let last = entries.last().expect("entry");
        assert!(last.starts_with(expected_path), "last={last}");
    }
    let entries = seen.lock().expect("seen").clone();
    assert!(entries[0].contains("Bearer gcs-token"));
    assert!(entries[1].contains("SharedKey acct:"));
    assert!(entries[2].contains("swift-token"));
}

#[tokio::test]
async fn imgproxy_cmyk_jpeg_profile_and_hdr_preserve_paths() {
    use std::io::Cursor;
    let config = base_config();

    // ---- CMYK JPEG output with embedded CMYK ICC profile ----
    let mut red = RgbaImage::new(8, 8);
    for px in red.pixels_mut() {
        *px = Rgba([220, 30, 40, 255]);
    }
    let mut red_png = Vec::new();
    PngEncoder::new(&mut red_png)
        .write_image(&red, 8, 8, ColorType::Rgba8.into())
        .unwrap();
    let red_src = data_source(&red_png, "image/png", "png");
    let cmyk_req = sign(&config, &format!("/cp:cmyk/f:jpeg/{red_src}"));
    let (st, hdrs, cmyk_body) = exec(&config, Method::GET, &cmyk_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK, "cmyk jpeg");
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/jpeg")
    );
    let _icc = supacloud_image_core::icc::extract_icc_profile(&cmyk_body).expect("cmyk icc");
    let info = supacloud_image_core::icc::inspect_icc_profile(&cmyk_body).expect("inspect cmyk");
    assert_eq!(info.colorspace, "cmyk");
    let decoded = decode_image(&cmyk_body, None, 0).expect("decode cmyk jpeg");
    assert!(
        decoded.rgba[0] > decoded.rgba[1] + 40,
        "red should survive cmyk"
    );
    let cmyk_png_req = sign(&config, &format!("/cp:cmyk/f:png/{red_src}"));
    let (st, _, _) = exec(&config, Method::GET, &cmyk_png_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // ---- 16-bit PNG HDR path preserves 16-bit output ----
    let width = 4_u32;
    let height = 4_u32;
    let mut raw16 = Vec::with_capacity((width * height * 8) as usize);
    for y in 0..height {
        for x in 0..width {
            let r: u16 = ((x * 7777 + y * 1234) % 65536) as u16;
            let g: u16 = ((x * 2345 + y * 9999) % 65536) as u16;
            let b: u16 = ((x * 5555 + y * 3333) % 65536) as u16;
            raw16.extend_from_slice(&r.to_be_bytes());
            raw16.extend_from_slice(&g.to_be_bytes());
            raw16.extend_from_slice(&b.to_be_bytes());
            raw16.extend_from_slice(&65535u16.to_be_bytes());
        }
    }
    let mut png16 = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut png16, width, height);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Sixteen);
        let mut writer = enc.write_header().unwrap();
        writer.write_image_data(&raw16).unwrap();
    }
    let src16 = data_source(&png16, "image/png", "png");
    let hdr_req = sign(&config, &format!("/ph:1/rs:fit:2:2/f:png/{src16}"));
    let (st, hdrs, hdr_out) = exec(&config, Method::GET, &hdr_req, HeaderMap::new()).await;
    assert_eq!(
        st,
        StatusCode::OK,
        "hdr png16: {}",
        String::from_utf8_lossy(&hdr_out)
    );
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/png")
    );
    let decoder = png::Decoder::new(Cursor::new(&hdr_out));
    let reader = decoder.read_info().expect("png16 output info");
    assert_eq!(reader.info().bit_depth, png::BitDepth::Sixteen);
    assert_eq!(reader.info().width, 2);
    assert_eq!(reader.info().height, 2);

    // preserve_hdr with JPEG output fails explicitly.
    let bad_hdr = sign(&config, &format!("/ph:1/f:jpeg/{src16}"));
    let (st, _, _) = exec(&config, Method::GET, &bad_hdr, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);

    // ---- AVIF HDR gain-map roundtrip keeps headroom ----
    let base = heifer::Image::new(
        width,
        height,
        8,
        false,
        vec![128u16; (width * height * 4) as usize],
    );
    let hdr = heifer::HdrImage::new(
        width,
        height,
        4.0,
        vec![0.5_f32, 0.25, 0.125]
            .into_iter()
            .cycle()
            .take((width * height * 3) as usize)
            .collect(),
    );
    let hdr_avif = heifer::encode_hdr(
        &base,
        &hdr,
        &heifer::EncodeOptions::new()
            .with_quality(70)
            .with_codec(heifer::EncodeCodec::Av1),
    )
    .expect("encode hdr avif fixture");
    let hdr_src = data_source(&hdr_avif, "image/avif", "avif");
    let hdr_avif_req = sign(&config, &format!("/ph:1/f:avif/{hdr_src}"));
    let (st, hdrs, hdr_avif_out) =
        exec(&config, Method::GET, &hdr_avif_req, HeaderMap::new()).await;
    assert_eq!(st, StatusCode::OK, "hdr avif");
    assert_eq!(
        hdrs.get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/avif")
    );
    let decoded_hdr = heifer::decode_hdr(&hdr_avif_out).expect("decode hdr avif output");
    assert!(
        decoded_hdr.headroom > 1.5,
        "headroom={}",
        decoded_hdr.headroom
    );
}
