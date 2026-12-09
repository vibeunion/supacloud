use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::to_bytes;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use supacloud_image_gateway::config::ImgproxyConfig;
use supacloud_image_gateway::engine::{decode_image, process_image};
use supacloud_image_gateway::imgproxy::handler::{handle_imgproxy_request, GatewayState};
use supacloud_image_gateway::imgproxy::signature::sign_path;
use supacloud_image_gateway::parser::parse_path;

const TEST_KEY: &str = "736563726574";
const TEST_SALT: &str = "68656C6C6F";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BaselineEntry {
    width: u32,
    height: u32,
    content_type: String,
    #[allow(dead_code)]
    lossless: bool,
    rgba_sha256: Option<String>,
    mean_rgba: [u8; 4],
}

#[derive(Debug, Deserialize)]
struct BaselineManifest {
    cases: BTreeMap<String, BaselineEntry>,
}

#[derive(Clone)]
struct RgbaImageData {
    data: Vec<u8>,
    width: u32,
    height: u32,
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("crates/")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn create_golden_color_card(width: u32, height: u32) -> RgbaImageData {
    let mut data = vec![0u8; (width * height * 4) as usize];
    let half_w = width / 2;
    let half_h = height / 2;

    for y in 0..height {
        for x in 0..width {
            let (mut r, mut g, mut b) = (0u8, 0u8, 0u8);
            if x < half_w && y < half_h {
                if (4..12).contains(&x) && (4..12).contains(&y) {
                    r = 180;
                    g = 20;
                    b = 40;
                } else {
                    r = 255;
                }
            } else if x >= half_w && y < half_h {
                if x >= half_w + 4 && x < width - 4 && (6..18).contains(&y) {
                    let span = (width - 4 - (half_w + 4)).saturating_sub(1).max(1) as f64;
                    let t = (x - (half_w + 4)) as f64 / span;
                    r = (t * 255.0).round() as u8;
                    g = ((1.0 - t) * 255.0).round() as u8;
                    b = ((t * std::f64::consts::PI).sin() * 255.0).round() as u8;
                } else {
                    g = 255;
                }
            } else if x < half_w && y >= half_h {
                if (6..18).contains(&x) && y >= half_h + 6 && y < half_h + 18 {
                    r = 100;
                    g = 100;
                    b = 100;
                } else {
                    b = 255;
                }
            } else if x >= half_w + 8 && x < width - 8 && y >= half_h + 6 && y < height - 6 {
                let black = ((x / 2) + (y / 2)).is_multiple_of(2);
                let val = if black { 0 } else { 255 };
                r = val;
                g = val;
                b = val;
            } else {
                r = 255;
                g = 255;
            }

            let idx = ((y * width + x) * 4) as usize;
            data[idx] = r;
            data[idx + 1] = g;
            data[idx + 2] = b;
            data[idx + 3] = 255;
        }
    }
    RgbaImageData {
        data,
        width,
        height,
    }
}

fn create_golden_alpha_card(width: u32, height: u32) -> RgbaImageData {
    let mut data = vec![0u8; (width * height * 4) as usize];
    let half_w = width / 2;
    let half_h = height / 2;
    for y in 0..height {
        for x in 0..width {
            let (mut r, g, mut b, mut a) = (0u8, 0u8, 0u8, 255u8);
            if x < half_w {
                r = 255;
            } else if y < half_h {
                b = 255;
                a = 128;
            } else {
                a = 0;
            }
            let idx = ((y * width + x) * 4) as usize;
            data[idx] = r;
            data[idx + 1] = g;
            data[idx + 2] = b;
            data[idx + 3] = a;
        }
    }
    RgbaImageData {
        data,
        width,
        height,
    }
}

fn encode_png(img: &RgbaImageData) -> Vec<u8> {
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(&img.data, img.width, img.height, ColorType::Rgba8.into())
        .expect("encode png");
    out
}

fn to_base64_data_src(bytes: &[u8], mime: &str, ext: &str) -> String {
    let url = format!("data:{mime};base64,{}", STANDARD.encode(bytes));
    format!("{}.{ext}", URL_SAFE_NO_PAD.encode(url.as_bytes()))
}

fn pixel_at(img: &RgbaImageData, x: u32, y: u32) -> [u8; 4] {
    let idx = ((y * img.width + x) * 4) as usize;
    [
        img.data[idx],
        img.data[idx + 1],
        img.data[idx + 2],
        img.data[idx + 3],
    ]
}

fn region_mean_rgba(img: &RgbaImageData, x: u32, y: u32, width: u32, height: u32) -> [u8; 4] {
    let mut sum = [0u64; 4];
    let mut count = 0u64;
    let end_x = (x + width).min(img.width);
    let end_y = (y + height).min(img.height);
    for py in y..end_y {
        for px in x..end_x {
            let p = pixel_at(img, px, py);
            for c in 0..4 {
                sum[c] += p[c] as u64;
            }
            count += 1;
        }
    }
    if count == 0 {
        return [0, 0, 0, 0];
    }
    [
        (sum[0] as f64 / count as f64).round() as u8,
        (sum[1] as f64 / count as f64).round() as u8,
        (sum[2] as f64 / count as f64).round() as u8,
        (sum[3] as f64 / count as f64).round() as u8,
    ]
}

fn sha256_rgba(img: &RgbaImageData) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("{}x{}:", img.width, img.height).as_bytes());
    hasher.update(&img.data);
    hex::encode(hasher.finalize())
}

fn compare_stats(actual: &RgbaImageData, expected: &RgbaImageData) -> (u8, f64, f64) {
    assert_eq!(
        (actual.width, actual.height),
        (expected.width, expected.height)
    );
    let mut max_diff = 0u8;
    let mut sq_sum = 0f64;
    let n = actual.data.len() as f64;
    for (a, e) in actual.data.iter().zip(expected.data.iter()) {
        let d = a.abs_diff(*e);
        max_diff = max_diff.max(d);
        sq_sum += (d as f64) * (d as f64);
    }
    let mse = sq_sum / n;
    let psnr = if mse == 0.0 {
        f64::INFINITY
    } else {
        10.0 * ((255.0 * 255.0) / mse).log10()
    };

    let luma = |buf: &[u8]| -> Vec<f64> {
        buf.chunks_exact(4)
            .map(|px| 0.299 * px[0] as f64 + 0.587 * px[1] as f64 + 0.114 * px[2] as f64)
            .collect()
    };
    let la = luma(&actual.data);
    let le = luma(&expected.data);
    let mean_a = la.iter().sum::<f64>() / la.len() as f64;
    let mean_e = le.iter().sum::<f64>() / le.len() as f64;
    let mut var_a = 0f64;
    let mut var_e = 0f64;
    let mut cov = 0f64;
    for (va, ve) in la.iter().zip(le.iter()) {
        let da = va - mean_a;
        let de = ve - mean_e;
        var_a += da * da;
        var_e += de * de;
        cov += da * de;
    }
    let denom = (la.len().saturating_sub(1)).max(1) as f64;
    var_a /= denom;
    var_e /= denom;
    cov /= denom;
    let c1 = (0.01f64 * 255.0).powi(2);
    let c2 = (0.03f64 * 255.0).powi(2);
    let ssim = ((2.0 * mean_a * mean_e + c1) * (2.0 * cov + c2))
        / ((mean_a * mean_a + mean_e * mean_e + c1) * (var_a + var_e + c2));
    (max_diff, psnr, ssim)
}

fn ref_crop(src: &RgbaImageData, x: u32, y: u32, w: u32, h: u32) -> RgbaImageData {
    let mut out = vec![0u8; (w * h * 4) as usize];
    for row in 0..h {
        let src_start = (((y + row) * src.width + x) * 4) as usize;
        let dst_start = ((row * w) * 4) as usize;
        let row_bytes = (w * 4) as usize;
        out[dst_start..dst_start + row_bytes]
            .copy_from_slice(&src.data[src_start..src_start + row_bytes]);
    }
    RgbaImageData {
        data: out,
        width: w,
        height: h,
    }
}

fn ref_rotate(src: &RgbaImageData, deg: u32) -> RgbaImageData {
    let (w, h) = match deg {
        90 | 270 => (src.height, src.width),
        _ => (src.width, src.height),
    };
    let mut out = vec![0u8; (w * h * 4) as usize];
    for sy in 0..src.height {
        for sx in 0..src.width {
            let (dx, dy) = match deg {
                90 => (src.height - 1 - sy, sx),
                180 => (src.width - 1 - sx, src.height - 1 - sy),
                270 => (sy, src.width - 1 - sx),
                _ => (sx, sy),
            };
            let s_idx = ((sy * src.width + sx) * 4) as usize;
            let d_idx = ((dy * w + dx) * 4) as usize;
            out[d_idx..d_idx + 4].copy_from_slice(&src.data[s_idx..s_idx + 4]);
        }
    }
    RgbaImageData {
        data: out,
        width: w,
        height: h,
    }
}

fn ref_flip(src: &RgbaImageData, flip_h: bool, flip_v: bool) -> RgbaImageData {
    let mut out = vec![0u8; src.data.len()];
    for y in 0..src.height {
        for x in 0..src.width {
            let dx = if flip_h { src.width - 1 - x } else { x };
            let dy = if flip_v { src.height - 1 - y } else { y };
            let s_idx = ((y * src.width + x) * 4) as usize;
            let d_idx = ((dy * src.width + dx) * 4) as usize;
            out[d_idx..d_idx + 4].copy_from_slice(&src.data[s_idx..s_idx + 4]);
        }
    }
    RgbaImageData {
        data: out,
        width: src.width,
        height: src.height,
    }
}

fn ref_pad(
    src: &RgbaImageData,
    top: u32,
    right: u32,
    bottom: u32,
    left: u32,
    bg: [u8; 4],
) -> RgbaImageData {
    let w = src.width + left + right;
    let h = src.height + top + bottom;
    let mut out = vec![0u8; (w * h * 4) as usize];
    for px in out.chunks_exact_mut(4) {
        px.copy_from_slice(&bg);
    }
    for y in 0..src.height {
        let s_start = (y * src.width * 4) as usize;
        let d_start = (((y + top) * w + left) * 4) as usize;
        out[d_start..d_start + (src.width * 4) as usize]
            .copy_from_slice(&src.data[s_start..s_start + (src.width * 4) as usize]);
    }
    RgbaImageData {
        data: out,
        width: w,
        height: h,
    }
}

fn ref_flatten(src: &RgbaImageData, bg: [u8; 3]) -> RgbaImageData {
    let mut out = Vec::with_capacity(src.data.len());
    for px in src.data.chunks_exact(4) {
        let a = px[3] as f64 / 255.0;
        let inv = 1.0 - a;
        out.push((px[0] as f64 * a + bg[0] as f64 * inv).round() as u8);
        out.push((px[1] as f64 * a + bg[1] as f64 * inv).round() as u8);
        out.push((px[2] as f64 * a + bg[2] as f64 * inv).round() as u8);
        out.push(255);
    }
    RgbaImageData {
        data: out,
        width: src.width,
        height: src.height,
    }
}

fn ref_bitdepth(src: &RgbaImageData, bits: u8) -> RgbaImageData {
    let levels = ((1u32 << bits) - 1) as f64;
    let mut out = src.data.clone();
    for px in out.chunks_exact_mut(4) {
        for ch in px.iter_mut().take(3) {
            let q = ((*ch as f64 / 255.0) * levels).round() / levels;
            *ch = (q * 255.0).round() as u8;
        }
    }
    RgbaImageData {
        data: out,
        width: src.width,
        height: src.height,
    }
}

async fn run_imgproxy(
    state: &Arc<GatewayState>,
    key: &[u8],
    salt: &[u8],
    path: &str,
) -> (String, Vec<u8>, RgbaImageData) {
    let sig = sign_path(path, key, salt, 32);
    let full = format!("/{sig}{path}");
    let uri: Uri = full.parse().expect("valid uri");
    let resp = handle_imgproxy_request(state.clone(), Method::GET, uri, HeaderMap::new()).await;
    assert_eq!(resp.status(), StatusCode::OK, "failed request for {path}");
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = to_bytes(resp.into_body(), 16 * 1024 * 1024)
        .await
        .expect("read body")
        .to_vec();
    let decoded = decode_image(&bytes, None, 0).expect("decode output");
    (
        content_type,
        bytes,
        RgbaImageData {
            data: decoded.rgba,
            width: decoded.width,
            height: decoded.height,
        },
    )
}

fn assert_baseline(
    manifest: &BaselineManifest,
    case_id: &str,
    content_type: &str,
    rgba: &RgbaImageData,
    lossless: bool,
) {
    let expected = manifest
        .cases
        .get(case_id)
        .unwrap_or_else(|| panic!("missing baseline case {case_id}"));
    assert_eq!(rgba.width, expected.width, "{case_id} width");
    assert_eq!(rgba.height, expected.height, "{case_id} height");
    assert_eq!(
        content_type, expected.content_type,
        "{case_id} content_type"
    );

    let mean = region_mean_rgba(rgba, 0, 0, rgba.width, rgba.height);
    if lossless {
        if let Some(ref expected_hash) = expected.rgba_sha256 {
            assert_eq!(
                &sha256_rgba(rgba),
                expected_hash,
                "{case_id} lossless rgbaSha256 mismatch (mean={mean:?}, expected_mean={:?})",
                expected.mean_rgba
            );
        }
    } else {
        for ch in 0..4 {
            let diff = mean[ch].abs_diff(expected.mean_rgba[ch]);
            assert!(
                diff <= 2,
                "{case_id} channel {ch} mean diff {diff} > 2 (got {mean:?}, expected {:?})",
                expected.mean_rgba
            );
        }
    }
}

#[tokio::test]
async fn imgproxy_golden_pixel_parity_suite() {
    let root = repo_root();
    let baseline_json = std::fs::read_to_string(
        root.join("packages/management-api/tests/fixtures/imgproxy-golden-baseline.json"),
    )
    .expect("read golden baseline json");
    let manifest: BaselineManifest =
        serde_json::from_str(&baseline_json).expect("parse baseline json");

    let key = hex::decode(TEST_KEY).expect("key");
    let salt = hex::decode(TEST_SALT).expect("salt");
    let config = ImgproxyConfig {
        keys: vec![key.clone()],
        salts: vec![salt.clone()],
        signature_size: 32,
        local_filesystem_root: root
            .join("packages/web-console/static/images")
            .to_string_lossy()
            .into_owned(),
        ..ImgproxyConfig::default()
    };
    let state = Arc::new(GatewayState::from_config(config).expect("gateway state"));

    let color_card = create_golden_color_card(64, 48);
    let color_card_png = encode_png(&color_card);
    let alpha_card = create_golden_alpha_card(32, 32);
    let alpha_card_png = encode_png(&alpha_card);

    let color_src = to_base64_data_src(&color_card_png, "image/png", "png");
    let alpha_src = to_base64_data_src(&alpha_card_png, "image/png", "png");
    let photo_src = format!(
        "{}.jpg",
        URL_SAFE_NO_PAD.encode(b"local:///cabin-cedar.jpg")
    );

    // 1. Resize & extend geometry
    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:32:32/f:png/{color_src}"),
    )
    .await;
    assert_eq!(pixel_at(&rgba, 12, 2), [255, 0, 0, 255]);
    assert_eq!(pixel_at(&rgba, 30, 1), [0, 255, 0, 255]);
    assert_eq!(pixel_at(&rgba, 1, 22), [0, 0, 255, 255]);
    assert_eq!(pixel_at(&rgba, 30, 22), [255, 255, 0, 255]);
    assert_baseline(&manifest, "resize.fit.32x32", &ct, &rgba, true);

    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fill:32:32/g:ce/f:png/{color_src}"),
    )
    .await;
    assert_baseline(&manifest, "resize.fill.32x32.ce", &ct, &rgba, true);

    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:force:32:48/f:png/{color_src}"),
    )
    .await;
    assert_baseline(&manifest, "resize.force.32x48", &ct, &rgba, true);

    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:auto:32:24/f:png/{color_src}"),
    )
    .await;
    assert_baseline(&manifest, "resize.auto.same_orientation", &ct, &rgba, true);

    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:auto:24:48/f:png/{color_src}"),
    )
    .await;
    assert_baseline(
        &manifest,
        "resize.auto.opposite_orientation",
        &ct,
        &rgba,
        true,
    );

    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:128:96:0/f:png/{color_src}"),
    )
    .await;
    assert_eq!(compare_stats(&rgba, &color_card).0, 0);
    assert_baseline(&manifest, "resize.fit.no_enlarge", &ct, &rgba, true);

    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:128:96:1/f:png/{color_src}"),
    )
    .await;
    assert_baseline(&manifest, "resize.fit.enlarge", &ct, &rgba, true);

    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:32:24/dpr:2/f:png/{color_src}"),
    )
    .await;
    assert_eq!(compare_stats(&rgba, &color_card).0, 0);
    assert_baseline(&manifest, "resize.fit.dpr2", &ct, &rgba, true);

    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:32:32/ex:1/bg:000000/f:png/{color_src}"),
    )
    .await;
    assert_eq!(region_mean_rgba(&rgba, 0, 0, 32, 4), [0, 0, 0, 255]);
    assert_eq!(region_mean_rgba(&rgba, 0, 28, 32, 4), [0, 0, 0, 255]);
    assert_baseline(&manifest, "resize.fit.extend.bg_black", &ct, &rgba, true);

    for algo in ["nearest", "linear", "cubic", "lanczos3"] {
        let (ct, _, rgba) = run_imgproxy(
            &state,
            &key,
            &salt,
            &format!("/rs:fit:32:24/ra:{algo}/f:png/{color_src}"),
        )
        .await;
        assert_baseline(&manifest, &format!("resize.algo.{algo}"), &ct, &rgba, true);
    }

    // 2. Crop & gravity (lossless pixel exact)
    let crop_cases = [
        (
            "crop.nowe",
            format!("/c:32:24:nowe/f:png/{color_src}"),
            0,
            0,
            32,
            24,
        ),
        (
            "crop.noea",
            format!("/c:32:24:noea/f:png/{color_src}"),
            32,
            0,
            32,
            24,
        ),
        (
            "crop.sowe",
            format!("/c:32:24:sowe/f:png/{color_src}"),
            0,
            24,
            32,
            24,
        ),
        (
            "crop.soea",
            format!("/c:32:24:soea/f:png/{color_src}"),
            32,
            24,
            32,
            24,
        ),
        (
            "crop.ce",
            format!("/c:32:24:ce/f:png/{color_src}"),
            16,
            12,
            32,
            24,
        ),
        (
            "crop.no",
            format!("/c:32:24:no/f:png/{color_src}"),
            16,
            0,
            32,
            24,
        ),
        (
            "crop.so",
            format!("/c:32:24:so/f:png/{color_src}"),
            16,
            24,
            32,
            24,
        ),
        (
            "crop.we",
            format!("/c:32:24:we/f:png/{color_src}"),
            0,
            12,
            32,
            24,
        ),
        (
            "crop.ea",
            format!("/c:32:24:ea/f:png/{color_src}"),
            32,
            12,
            32,
            24,
        ),
        (
            "crop.fp_025_025",
            format!("/c:32:24:fp:0.25:0.25/f:png/{color_src}"),
            0,
            0,
            32,
            24,
        ),
        (
            "fill.gravity.we",
            format!("/rs:fill:32:48/g:we/f:png/{color_src}"),
            0,
            0,
            32,
            48,
        ),
        (
            "fill.gravity.ea",
            format!("/rs:fill:32:48/g:ea/f:png/{color_src}"),
            32,
            0,
            32,
            48,
        ),
    ];
    for (id, path, x, y, w, h) in crop_cases {
        let (ct, _, rgba) = run_imgproxy(&state, &key, &salt, &path).await;
        let expected = ref_crop(&color_card, x, y, w, h);
        assert_eq!(compare_stats(&rgba, &expected).0, 0, "{id}");
        assert_baseline(&manifest, id, &ct, &rgba, true);
    }

    // 3. Rotate, Flip & Padding
    for deg in [90u32, 180, 270] {
        let (ct, _, rgba) = run_imgproxy(
            &state,
            &key,
            &salt,
            &format!("/rot:{deg}/f:png/{color_src}"),
        )
        .await;
        assert_eq!(compare_stats(&rgba, &ref_rotate(&color_card, deg)).0, 0);
        assert_baseline(&manifest, &format!("rotate.{deg}"), &ct, &rgba, true);
    }
    for (id, arg, h, v) in [
        ("flip.h", "fl:1:0", true, false),
        ("flip.v", "fl:0:1", false, true),
        ("flip.hv", "fl:1:1", true, true),
    ] {
        let (ct, _, rgba) =
            run_imgproxy(&state, &key, &salt, &format!("/{arg}/f:png/{color_src}")).await;
        assert_eq!(compare_stats(&rgba, &ref_flip(&color_card, h, v)).0, 0);
        assert_baseline(&manifest, id, &ct, &rgba, true);
    }
    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/pd:4:6:8:2/bg:112233/f:png/{color_src}"),
    )
    .await;
    assert_eq!(
        compare_stats(
            &rgba,
            &ref_pad(&color_card, 4, 6, 8, 2, [0x11, 0x22, 0x33, 255])
        )
        .0,
        0
    );
    assert_baseline(&manifest, "pad.4_6_8_2", &ct, &rgba, true);

    // 4. Format conversion & alpha flattening
    for fmt in ["png", "bmp", "tiff"] {
        let (ct, _, rgba) =
            run_imgproxy(&state, &key, &salt, &format!("/f:{fmt}/{color_src}")).await;
        assert_eq!(compare_stats(&rgba, &color_card).0, 0);
        assert_baseline(&manifest, &format!("format.{fmt}"), &ct, &rgba, true);
    }
    let (ct, _, rgba) =
        run_imgproxy(&state, &key, &salt, &format!("/f:jpeg/q:95/{color_src}")).await;
    let (_, psnr, ssim) = compare_stats(&rgba, &color_card);
    assert!(psnr >= 24.0 && ssim >= 0.85);
    assert_baseline(&manifest, "format.jpeg.q95", &ct, &rgba, false);

    let (ct, _, rgba) =
        run_imgproxy(&state, &key, &salt, &format!("/f:webp/q:90/{color_src}")).await;
    let (_, psnr, ssim) = compare_stats(&rgba, &color_card);
    assert!(psnr >= 23.0 && ssim >= 0.85);
    assert_baseline(&manifest, "format.webp.q90", &ct, &rgba, false);

    let (ct, _, rgba) =
        run_imgproxy(&state, &key, &salt, &format!("/f:avif/q:85/{color_src}")).await;
    let (_, psnr, ssim) = compare_stats(&rgba, &color_card);
    assert!(psnr >= 24.0 && ssim >= 0.85);
    assert_baseline(&manifest, "format.avif.q85", &ct, &rgba, false);

    let (ct, _, rgba) = run_imgproxy(&state, &key, &salt, &format!("/f:gif/{color_src}")).await;
    let (_, psnr, ssim) = compare_stats(&rgba, &color_card);
    assert!(psnr >= 25.0 && ssim >= 0.88);
    assert_baseline(&manifest, "format.gif", &ct, &rgba, false);

    let (ct, _, rgba) = run_imgproxy(&state, &key, &salt, &format!("/f:png/{alpha_src}")).await;
    assert_eq!(compare_stats(&rgba, &alpha_card).0, 0);
    assert_baseline(&manifest, "alpha.png", &ct, &rgba, true);

    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/f:bmp/bg:ffffff/{alpha_src}"),
    )
    .await;
    assert!(compare_stats(&rgba, &ref_flatten(&alpha_card, [255, 255, 255])).0 <= 1);
    assert_baseline(&manifest, "alpha.bmp.flatten_white", &ct, &rgba, true);

    let (ct, _, rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/f:jpeg/q:95/bg:ffffff/{alpha_src}"),
    )
    .await;
    assert_baseline(&manifest, "alpha.jpeg.flatten_white", &ct, &rgba, false);

    // 5. Quality scaling & color/bitdepth pixel precision
    let (_, _, ref_photo) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:320:480/f:png/{photo_src}"),
    )
    .await;
    let (ct95, j95_bytes, j95_rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:320:480/f:jpeg/q:95/{photo_src}"),
    )
    .await;
    let (_, j60_bytes, j60_rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:320:480/f:jpeg/q:60/{photo_src}"),
    )
    .await;
    let (ct20, j20_bytes, j20_rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:320:480/f:jpeg/q:20/{photo_src}"),
    )
    .await;
    assert!(j95_bytes.len() > j60_bytes.len() && j60_bytes.len() > j20_bytes.len());
    assert!(compare_stats(&j95_rgba, &ref_photo).1 > compare_stats(&j60_rgba, &ref_photo).1);
    assert!(compare_stats(&j60_rgba, &ref_photo).1 > compare_stats(&j20_rgba, &ref_photo).1);
    assert_baseline(&manifest, "photo.jpeg.q95", &ct95, &j95_rgba, false);
    assert_baseline(&manifest, "photo.jpeg.q20", &ct20, &j20_rgba, false);

    let (ctw95, w95_bytes, w95_rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:320:480/f:webp/q:95/{photo_src}"),
    )
    .await;
    let (_, w60_bytes, w60_rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:320:480/f:webp/q:60/{photo_src}"),
    )
    .await;
    let (_, w20_bytes, w20_rgba) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:320:480/f:webp/q:20/{photo_src}"),
    )
    .await;
    assert!(w95_bytes.len() > w60_bytes.len() && w60_bytes.len() > w20_bytes.len());
    assert!(compare_stats(&w95_rgba, &ref_photo).1 > compare_stats(&w60_rgba, &ref_photo).1);
    assert!(compare_stats(&w60_rgba, &ref_photo).1 > compare_stats(&w20_rgba, &ref_photo).1);
    assert_baseline(&manifest, "photo.webp.q95", &ctw95, &w95_rgba, false);

    let (_, bounded_bytes, _) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/rs:fit:320:480/f:jpeg/q:95/mb:12000/{photo_src}"),
    )
    .await;
    assert!(bounded_bytes.len() <= 12000);

    let (ct, _, h120) =
        run_imgproxy(&state, &key, &salt, &format!("/hue:120/f:png/{color_src}")).await;
    assert_eq!(pixel_at(&h120, 20, 4), [0, 255, 0, 255]);
    assert_baseline(&manifest, "filter.hue.120", &ct, &h120, true);

    let (ct, _, h240) =
        run_imgproxy(&state, &key, &salt, &format!("/hue:240/f:png/{color_src}")).await;
    assert_eq!(pixel_at(&h240, 20, 4), [0, 0, 255, 255]);
    assert_baseline(&manifest, "filter.hue.240", &ct, &h240, true);

    let (_, _, h360) =
        run_imgproxy(&state, &key, &salt, &format!("/hue:360/f:png/{color_src}")).await;
    assert_eq!(compare_stats(&h360, &color_card).0, 0);

    let engine_hue = process_image(
        &color_card_png,
        &parse_path("/filters:format(png):hue(120)/"),
        None,
    )
    .expect("thumbor hue");
    let dec_hue = decode_image(&engine_hue.bytes, None, 0).expect("decode thumbor hue");
    assert_eq!(
        compare_stats(
            &RgbaImageData {
                data: dec_hue.rgba,
                width: dec_hue.width,
                height: dec_hue.height
            },
            &h120
        )
        .0,
        0
    );

    let (ct, _, desat) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/modulate:1:0:0/f:png/{color_src}"),
    )
    .await;
    assert_eq!(pixel_at(&desat, 20, 4), [76, 76, 76, 255]);
    assert_baseline(&manifest, "filter.modulate.desaturate", &ct, &desat, true);

    let (ct, _, dark) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/modulate:0:1:0/f:png/{color_src}"),
    )
    .await;
    assert_eq!(pixel_at(&dark, 20, 4), [0, 0, 0, 255]);
    assert_baseline(&manifest, "filter.modulate.blackout", &ct, &dark, true);

    let (ct, _, combo) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/modulate:1.2:0.5:120/f:png/{color_src}"),
    )
    .await;
    assert_baseline(&manifest, "filter.modulate.combo", &ct, &combo, true);

    let (ct, _, bd1) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/bitdepth:1/f:png/{color_src}"),
    )
    .await;
    assert_eq!(compare_stats(&bd1, &ref_bitdepth(&color_card, 1)).0, 0);
    assert_baseline(&manifest, "filter.bitdepth.1", &ct, &bd1, true);

    let (ct, _, bd4) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/bitdepth:4/f:png/{color_src}"),
    )
    .await;
    assert_eq!(compare_stats(&bd4, &ref_bitdepth(&color_card, 4)).0, 0);
    assert_baseline(&manifest, "filter.bitdepth.4", &ct, &bd4, true);

    let (ct, _, blur_bd1) = run_imgproxy(
        &state,
        &key,
        &salt,
        &format!("/bl:2/bitdepth:1/f:png/{color_src}"),
    )
    .await;
    for px in blur_bd1.data.chunks_exact(4) {
        assert!(matches!(px[0], 0 | 255));
        assert!(matches!(px[1], 0 | 255));
        assert!(matches!(px[2], 0 | 255));
    }
    assert_baseline(
        &manifest,
        "filter.blur_then_bitdepth_1",
        &ct,
        &blur_bd1,
        true,
    );
}
