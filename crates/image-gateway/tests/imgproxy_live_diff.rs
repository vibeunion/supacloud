//! Optional live differential test against an upstream imgproxy instance.
//!
//! Enable with:
//!   IMGPROXY_LIVE_GATEWAY_URL=http://127.0.0.1:8080 \
//!   IMGPROXY_LIVE_UPSTREAM_URL=http://127.0.0.1:8081 \
//!   IMGPROXY_LIVE_KEY_HEX=<hex> IMGPROXY_LIVE_SALT_HEX=<hex> \
//!   cargo test -p supacloud-image-gateway --test imgproxy_live_diff -- --nocapture
//!
//! Without those variables the test is a deliberate no-op so normal CI stays offline.

use std::time::Duration;

fn env_hex(name: &str) -> Option<Vec<u8>> {
    std::env::var(name)
        .ok()
        .and_then(|v| hex::decode(v.trim()).ok())
}

#[tokio::test]
async fn live_gateway_matches_upstream_on_core_paths() {
    let Ok(gateway_base) = std::env::var("IMGPROXY_LIVE_GATEWAY_URL") else {
        return;
    };
    let Ok(upstream_base) = std::env::var("IMGPROXY_LIVE_UPSTREAM_URL") else {
        eprintln!("IMGPROXY_LIVE_UPSTREAM_URL not set; skipping live differential test");
        return;
    };
    let (Some(key), Some(salt)) = (
        env_hex("IMGPROXY_LIVE_KEY_HEX"),
        env_hex("IMGPROXY_LIVE_SALT_HEX"),
    ) else {
        eprintln!("live signing keys not set; skipping live differential test");
        return;
    };
    let source = std::env::var("IMGPROXY_LIVE_SOURCE").unwrap_or_else(|_| {
        "https://upload.wikimedia.org/wikipedia/commons/3/3f/Fronalpstock_big.jpg".to_string()
    });
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .expect("client");
    let paths = [
        format!("/rs:fit:160:120/f:jpeg/q:80/{source}"),
        format!("/rs:fill:160:120/f:webp/q:75/{source}"),
        format!("/rs:fit:160:120/f:png/{source}"),
    ];
    for options_path in paths {
        let sig =
            supacloud_image_gateway::imgproxy::signature::sign_path(&options_path, &key, &salt, 32);
        let signed = format!("/{sig}{options_path}");
        let gw = client
            .get(format!("{}{signed}", gateway_base.trim_end_matches('/')))
            .send()
            .await
            .expect("gateway request");
        let up = client
            .get(format!("{}{signed}", upstream_base.trim_end_matches('/')))
            .send()
            .await
            .expect("upstream request");
        assert_eq!(
            gw.status().as_u16(),
            up.status().as_u16(),
            "status mismatch for {options_path}"
        );
        if gw.status().is_success() {
            assert_eq!(
                gw.headers().get("content-type"),
                up.headers().get("content-type"),
                "content-type mismatch for {options_path}"
            );
            let gw_len = gw.bytes().await.expect("gateway body").len();
            let up_len = up.bytes().await.expect("upstream body").len();
            let tolerance = (up_len as f64 * 0.25).max(1024.0);
            assert!(
                (gw_len as f64 - up_len as f64).abs() <= tolerance,
                "size drift for {options_path}: gateway={gw_len} upstream={up_len}"
            );
        }
    }
}
