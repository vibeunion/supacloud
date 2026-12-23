use super::fetch::*;
use super::http_io::*;
use super::*;

#[test]
fn globset_allowed_sources_matches_cross_segment_and_ipv6_urls() {
    let allowed = vec![
        "https://cdn.supacloud.local/*".to_string(),
        "s3://tenant-*/images/*.png".to_string(),
        "http://[::1]:9000/*".to_string(),
    ];
    assert!(is_source_allowed(
        "https://cdn.supacloud.local/a/b/c.webp",
        &allowed
    ));
    assert!(is_source_allowed(
        "s3://tenant-alpha/images/logo.png",
        &allowed
    ));
    assert!(is_source_allowed("http://[::1]:9000/test.png", &allowed));
    assert!(!is_source_allowed(
        "https://untrusted.invalid/a.png",
        &allowed
    ));
}

#[test]
fn precompiled_allowed_sources_matches_without_rebuilding_globset() {
    let unrestricted = AllowedSources::new(&[]);
    assert!(unrestricted.is_allowed("https://any.example.com/image.png"));

    let allowed = AllowedSources::new(&[
        "https://cdn.supacloud.local/*".to_string(),
        "s3://tenant-*/images/*.png".to_string(),
        "http://[::1]:9000/*".to_string(),
    ]);
    for url in [
        "https://cdn.supacloud.local/a/b/c.webp",
        "s3://tenant-alpha/images/logo.png",
        "http://[::1]:9000/test.png",
    ] {
        assert!(allowed.is_allowed(url), "expected allowed: {url}");
    }
    assert!(!allowed.is_allowed("https://untrusted.invalid/a.png"));
    assert!(!allowed.is_allowed("s3://tenant-alpha/videos/clip.mp4"));
}

#[test]
fn jiff_formats_rfc1123_utc_timestamps() {
    let ts = jiff::Timestamp::from_second(1_700_000_000).unwrap();
    assert_eq!(
        format_rfc1123_timestamp(ts),
        "Tue, 14 Nov 2023 22:13:20 GMT"
    );
}

#[tokio::test]
async fn object_store_raw_stream_returns_streaming_variant() {
    let store = object_store::memory::InMemory::new();
    let obj_path = ObjectPath::from("dir/sample.bin");
    let payload = Bytes::from_static(b"hello-streamed-object");
    store
        .put(&obj_path, payload.clone().into())
        .await
        .expect("put test object");

    let opened = OpenedObjectStore {
        store: Arc::new(store),
        obj_path,
        key: "dir/sample.bin".to_string(),
        not_found_msg: "Object not found",
    };
    let raw = read_object_store_raw_stream(opened, 1024, Duration::from_secs(1))
        .await
        .expect("raw stream");
    match raw {
        RawSourceStream::Stream {
            stream,
            content_type,
            content_length,
            extension,
            ..
        } => {
            assert_eq!(content_length, Some(payload.len() as u64));
            assert_eq!(content_type, None);
            assert_eq!(extension.as_deref(), Some("bin"));
            let mut stream = stream;
            let mut body = Vec::new();
            while let Some(chunk) = stream.next().await {
                body.extend_from_slice(&chunk.expect("stream chunk"));
            }
            assert_eq!(body, payload.as_ref());
        }
        RawSourceStream::Buffered(_) => panic!("expected streamed raw object"),
    }
}

#[tokio::test]
async fn object_store_raw_stream_rejects_oversized_object_metadata() {
    let store = object_store::memory::InMemory::new();
    let obj_path = ObjectPath::from("dir/too-big.bin");
    store
        .put(&obj_path, Bytes::from_static(b"0123456789").into())
        .await
        .expect("put test object");

    let opened = OpenedObjectStore {
        store: Arc::new(store),
        obj_path,
        key: "dir/too-big.bin".to_string(),
        not_found_msg: "Object not found",
    };
    let err = match read_object_store_raw_stream(opened, 4, Duration::from_secs(1)).await {
        Ok(_) => panic!("oversized object should be rejected"),
        Err(err) => err,
    };
    assert!(err.to_string().contains("maximum allowed size"));
}

#[tokio::test]
async fn object_store_cache_reuses_s3_clients_per_configuration_and_streaming_mode() {
    let config = ImgproxyConfig {
        allow_loopback: true,
        s3_endpoint: "http://127.0.0.1:9000".to_string(),
        s3_access_key_id: "access".to_string(),
        s3_secret_access_key: "secret".to_string(),
        s3_path_style: true,
        ..ImgproxyConfig::default()
    };
    let client = build_http_client(&config).expect("client");
    let cache = ObjectStoreCache::default();

    let first = open_s3_store("s3://bucket/images/a.png", &config, &client, &cache, false)
        .await
        .expect("open first object");
    let second = open_s3_store("s3://bucket/images/b.png", &config, &client, &cache, false)
        .await
        .expect("open second object");
    assert!(Arc::ptr_eq(&first.store, &second.store));
    assert_eq!(cache.len(), 1);

    let streamed = open_s3_store("s3://bucket/images/a.png", &config, &client, &cache, true)
        .await
        .expect("open streaming object");
    assert!(!Arc::ptr_eq(&first.store, &streamed.store));
    assert_eq!(cache.len(), 2);

    let other_bucket = open_s3_store("s3://other/images/a.png", &config, &client, &cache, false)
        .await
        .expect("open other bucket");
    assert!(!Arc::ptr_eq(&first.store, &other_bucket.store));
    assert_eq!(cache.len(), 3);
}

#[test]
fn object_store_cache_caps_entries() {
    let cache = ObjectStoreCache::default();
    let config = ImgproxyConfig::default();
    for index in 0..MAX_OBJECT_STORE_CACHE_ENTRIES + 8 {
        let key = s3_cache_key(&format!("bucket-{index}"), &config, false);
        cache.insert(key, Arc::new(object_store::memory::InMemory::new()));
    }
    assert_eq!(cache.len(), MAX_OBJECT_STORE_CACHE_ENTRIES);

    let existing = s3_cache_key("bucket-0", &config, false);
    let replacement: Arc<dyn ObjectStore> = Arc::new(object_store::memory::InMemory::new());
    cache.insert(existing.clone(), replacement.clone());
    assert!(Arc::ptr_eq(
        &cache.get(&existing).expect("existing entry"),
        &replacement
    ));
    assert_eq!(cache.len(), MAX_OBJECT_STORE_CACHE_ENTRIES);
}

#[tokio::test]
async fn bounded_stream_excludes_downstream_backpressure_from_total_budget() {
    let upstream = futures_util::stream::once(async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        Ok::<Bytes, std::io::Error>(Bytes::from_static(b"late"))
    });
    let mut stream = bounded_stream(
        upstream,
        1024,
        Duration::from_millis(100),
        Duration::from_millis(150),
        "test",
    );
    // Pause longer than the total upstream budget before polling. This
    // models downstream backpressure and must not consume the budget.
    tokio::time::sleep(Duration::from_millis(250)).await;
    let chunk = stream.next().await.expect("chunk").expect("chunk ok");
    assert_eq!(chunk.as_ref(), b"late");
}

#[tokio::test]
async fn bounded_stream_bounds_cumulative_upstream_wait() {
    let upstream = futures_util::stream::unfold(0u8, |i| async move {
        tokio::time::sleep(Duration::from_millis(60)).await;
        if i < 10 {
            Some((Ok::<Bytes, std::io::Error>(Bytes::from_static(b"x")), i + 1))
        } else {
            None
        }
    });
    let mut stream = bounded_stream(
        upstream,
        1024,
        Duration::from_millis(100),
        Duration::from_millis(150),
        "test",
    );
    let mut saw_timeout = false;
    for _ in 0..10 {
        match stream.next().await {
            Some(Ok(_)) => continue,
            Some(Err(err)) => {
                saw_timeout = err.kind() == std::io::ErrorKind::TimedOut;
                break;
            }
            None => break,
        }
    }
    assert!(
        saw_timeout,
        "trickling upstream must exhaust cumulative total wait budget"
    );
}
