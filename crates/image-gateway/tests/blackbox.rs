use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder, ImageReader, Rgba, RgbaImage};
use supacloud_image_gateway::imgproxy::signature::sign_path;

fn pick_unused_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().expect("local_addr").port()
}

fn wait_for_health(addr: SocketAddr) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(200)) {
            let _ = stream.write_all(
                b"GET /healthcheck HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
            );
            let mut buf = String::new();
            let _ = stream.read_to_string(&mut buf);
            if buf.contains("200 OK") {
                return Ok(());
            }
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    Err(format!("timed out waiting for {addr}/healthcheck"))
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn make_sample_png(width: u32, height: u32) -> Vec<u8> {
    let mut img = RgbaImage::new(width, height);
    for (x, y, px) in img.enumerate_pixels_mut() {
        let r = if x < width / 2 { 220 } else { 40 };
        let g = if y < height / 2 { 180 } else { 60 };
        *px = Rgba([r, g, 120, 255]);
    }
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(&img, width, height, ColorType::Rgba8.into())
        .expect("encode png");
    out
}

fn make_minimal_pdf() -> Vec<u8> {
    let objs = [
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 120] >>\nendobj\n",
    ];
    let mut pdf = String::from("%PDF-1.4\n");
    let mut offsets = vec![0usize];
    for obj in objs {
        offsets.push(pdf.len());
        pdf.push_str(obj);
    }
    let xref_offset = pdf.len();
    pdf.push_str(&format!("xref\n0 {}\n0000000000 65535 f \n", offsets.len()));
    for off in offsets.iter().skip(1) {
        pdf.push_str(&format!("{off:010} 00000 n \n"));
    }
    pdf.push_str(&format!(
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
        offsets.len(),
        xref_offset
    ));
    pdf.into_bytes()
}

fn command_available(bin: &str) -> bool {
    Command::new("which")
        .arg(bin)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[tokio::test]
async fn blackbox_binary_endpoints_and_signals() {
    let bin = env!("CARGO_BIN_EXE_supacloud-image");

    let version_out = Command::new(bin)
        .arg("--version")
        .output()
        .expect("run --version");
    assert!(version_out.status.success());
    let stdout = String::from_utf8_lossy(&version_out.stdout);
    assert_eq!(stdout.trim(), supacloud_image_gateway::VERSION_BANNER);

    let port = pick_unused_port();
    let addr: SocketAddr = format!("127.0.0.1:{port}").parse().expect("parse addr");
    let key_hex = "736563726574";
    let salt_hex = "68656C6C6F";
    let key = hex::decode(key_hex).expect("key hex");
    let salt = hex::decode(salt_hex).expect("salt hex");

    let child = Command::new(bin)
        .env("IMAGE_SERVICE_HOST", "127.0.0.1")
        .env("IMAGE_SERVICE_PORT", port.to_string())
        .env("IMGPROXY_KEY", key_hex)
        .env("IMGPROXY_SALT", salt_hex)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn supacloud-image");
    let mut guard = ChildGuard(child);
    wait_for_health(addr).expect("healthcheck ready");

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // 1. /healthcheck & /health
    let health = client
        .get(format!("{base}/healthcheck"))
        .send()
        .await
        .expect("GET /healthcheck");
    assert_eq!(health.status(), 200);
    assert_eq!(
        health
            .headers()
            .get("x-image-engine")
            .and_then(|v| v.to_str().ok()),
        Some("supacloud-image/rust")
    );
    let health_bytes = health.bytes().await.expect("health bytes");
    let health_json: serde_json::Value =
        serde_json::from_slice(&health_bytes).expect("parse health json");
    assert_eq!(health_json["status"], "healthy");
    assert_eq!(health_json["engine"], "supacloud-image/rust");
    assert_eq!(health_json["imgproxy"], true);

    let health_alias = client
        .get(format!("{base}/health"))
        .send()
        .await
        .expect("GET /health");
    assert_eq!(health_alias.status(), 200);

    // 2. Thumbor POST transform PNG -> WebP & /meta/ & empty payload 400
    let sample_png = make_sample_png(80, 60);
    let webp_res = client
        .post(format!(
            "{base}/fit-in/40x40/filters:format(webp):quality(82)"
        ))
        .body(sample_png.clone())
        .send()
        .await
        .expect("POST thumbor webp");
    assert_eq!(webp_res.status(), 200);
    assert_eq!(
        webp_res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("image/webp")
    );
    assert_eq!(
        webp_res
            .headers()
            .get("x-image-engine")
            .and_then(|v| v.to_str().ok()),
        Some("supacloud-image/rust")
    );
    let webp_bytes = webp_res.bytes().await.expect("webp bytes");
    assert_eq!(&webp_bytes[..4], b"RIFF");
    let decoded_webp = ImageReader::new(std::io::Cursor::new(&webp_bytes))
        .with_guessed_format()
        .expect("guess webp")
        .decode()
        .expect("decode webp");
    assert!(decoded_webp.width() <= 40 && decoded_webp.height() <= 40);

    let meta_res = client
        .post(format!("{base}/meta/"))
        .body(sample_png.clone())
        .send()
        .await
        .expect("POST /meta/");
    assert_eq!(meta_res.status(), 200);
    let meta_bytes = meta_res.bytes().await.expect("meta bytes");
    let meta_json: serde_json::Value = serde_json::from_slice(&meta_bytes).expect("meta json");
    assert_eq!(meta_json["width"], 80);
    assert_eq!(meta_json["height"], 60);
    assert_eq!(meta_json["format"], "png");

    let empty_res = client
        .post(format!("{base}/"))
        .body(Vec::<u8>::new())
        .send()
        .await
        .expect("POST empty");
    assert_eq!(empty_res.status(), 400);

    // 3. Smartcrop + text watermark via Thumbor
    let wm_b64 = URL_SAFE_NO_PAD.encode("SUPA");
    let smart_wm = client
        .post(format!(
            "{base}/40x30/smart/filters:format(png):watermark_text({wm_b64},center,center,0.6,ffffff,14)"
        ))
        .body(sample_png.clone())
        .send()
        .await
        .expect("POST smartcrop + watermark");
    assert_eq!(smart_wm.status(), 200);
    let smart_bytes = smart_wm.bytes().await.expect("smart bytes");
    let decoded_smart = ImageReader::new(std::io::Cursor::new(&smart_bytes))
        .with_guessed_format()
        .expect("guess smart")
        .decode()
        .expect("decode smart");
    assert_eq!(decoded_smart.width(), 40);
    assert_eq!(decoded_smart.height(), 30);

    // 4. Imgproxy f:best negotiation + Vary: Accept + explicit AVIF roundtrip
    let data_url = format!("data:image/png;base64,{}", STANDARD.encode(&sample_png));
    let src_b64 = format!("{}.png", URL_SAFE_NO_PAD.encode(data_url.as_bytes()));
    let best_path = format!("/rs:fit:40:40/f:best/{src_b64}");
    let best_sig = sign_path(&best_path, &key, &salt, 32);
    let best_res = client
        .get(format!("{base}/{best_sig}{best_path}"))
        .header("Accept", "image/avif,image/webp,*/*")
        .send()
        .await
        .expect("GET imgproxy f:best");
    assert_eq!(best_res.status(), 200);
    let best_ct = best_res
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    assert!(
        matches!(best_ct.as_deref(), Some("image/avif") | Some("image/webp")),
        "unexpected f:best content-type: {best_ct:?}"
    );
    assert_eq!(
        best_res.headers().get("vary").and_then(|v| v.to_str().ok()),
        Some("Accept")
    );

    let avif_path = format!("/rs:fit:40:40/f:avif/{src_b64}");
    let avif_sig = sign_path(&avif_path, &key, &salt, 32);
    let avif_res = client
        .get(format!("{base}/{avif_sig}{avif_path}"))
        .send()
        .await
        .expect("GET imgproxy f:avif");
    assert_eq!(avif_res.status(), 200);
    assert_eq!(
        avif_res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("image/avif")
    );
    let avif_bytes = avif_res.bytes().await.expect("avif bytes");
    assert!(avif_bytes.len() > 16);

    // Use generated AVIF as input -> convert to PNG
    let avif_data_url = format!("data:image/avif;base64,{}", STANDARD.encode(&avif_bytes));
    let avif_src_b64 = format!("{}.avif", URL_SAFE_NO_PAD.encode(avif_data_url.as_bytes()));
    let avif_to_png_path = format!("/rs:fit:32:24/f:png/{avif_src_b64}");
    let avif_to_png_sig = sign_path(&avif_to_png_path, &key, &salt, 32);
    let avif_to_png = client
        .get(format!("{base}/{avif_to_png_sig}{avif_to_png_path}"))
        .send()
        .await
        .expect("GET avif->png");
    assert_eq!(avif_to_png.status(), 200);
    assert_eq!(
        avif_to_png
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("image/png")
    );

    // 5. /media/pdf/* when pdfinfo + pdftocairo are available
    if command_available("pdfinfo") && command_available("pdftocairo") {
        let pdf_bytes = make_minimal_pdf();
        let pdf_meta = client
            .post(format!("{base}/media/pdf/meta"))
            .body(pdf_bytes.clone())
            .send()
            .await
            .expect("POST /media/pdf/meta");
        assert_eq!(pdf_meta.status(), 200);
        let pdf_meta_bytes = pdf_meta.bytes().await.expect("pdf meta bytes");
        let pdf_json: serde_json::Value =
            serde_json::from_slice(&pdf_meta_bytes).expect("pdf meta json");
        assert_eq!(pdf_json["pages"], 1);

        let pdf_page = client
            .post(format!("{base}/media/pdf/page/1?dpi=72"))
            .body(pdf_bytes)
            .send()
            .await
            .expect("POST /media/pdf/page/1");
        assert_eq!(pdf_page.status(), 200);
        assert_eq!(
            pdf_page
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("image/png")
        );
    }

    // 6. Graceful shutdown via SIGTERM
    let pid = guard.0.id().to_string();
    let kill_status = Command::new("kill")
        .args(["-TERM", &pid])
        .status()
        .expect("send SIGTERM");
    assert!(kill_status.success());

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(status) = guard.0.try_wait().expect("try_wait child") {
            assert!(
                status.success(),
                "expected clean SIGTERM exit, got {status:?}"
            );
            break;
        }
        assert!(Instant::now() < deadline, "binary did not exit on SIGTERM");
        std::thread::sleep(Duration::from_millis(50));
    }
}
