use std::sync::Arc;

use std::time::Duration;

use crate::common::*;
use axum::body::{to_bytes, Body, Bytes};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use futures_util::StreamExt;
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder, Rgba, RgbaImage};
use supacloud_image_gateway::engine::decode_image;
use supacloud_image_gateway::imgproxy::handler::{handle_imgproxy_request, GatewayState};
use tokio::net::TcpListener;
use tokio::sync::Notify;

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
