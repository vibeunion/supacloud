#![forbid(unsafe_code)]

use base64::Engine as _;
use image::{DynamicImage, GenericImageView, ImageFormat, Rgba, RgbaImage};
use parking_lot::RwLock;
use serde_json::{json, Value};
use std::fs;
use std::io::Cursor;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use supacloud_realtime_gateway::ChannelHub;
use supacloud_standalone::bg_tasks::BackgroundTaskEngine;
use supacloud_standalone::dev_auth::DevAuthState;
use supacloud_standalone::pg_engine::{
    apply_forward_migrations, check_rls_completion_with_options, discover_postgres_install_dir,
    generate_typescript_database_types, start_or_connect_postgres,
};
use supacloud_standalone::project_state::{
    ensure_project_secrets, mint_project_keys, resolve_project_paths,
};
use supacloud_standalone::rest_plane::{reload_rest_catalog, RestCatalogCache, RestPlaneState};
use supacloud_standalone::router::{build_unified_standalone_router, StandaloneControlState};
use supacloud_standalone::storage_local::LocalStorageState;
use supacloud_standalone::worker_host::WorkerHostState;
use supacloud_standalone::STANDALONE_VERSION;

fn make_test_png(width: u32, height: u32) -> Vec<u8> {
    let mut img = RgbaImage::new(width, height);
    for (x, y, px) in img.enumerate_pixels_mut() {
        *px = Rgba([(x * 5) as u8, (y * 8) as u8, 200, 255]);
    }
    let mut out = Vec::new();
    DynamicImage::ImageRgba8(img)
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .expect("encode test png");
    out
}

#[tokio::test]
async fn full_parity_standalone_end_to_end_rest_storage_tus_image_auth_and_bg_queue() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let paths = resolve_project_paths(tmp.path(), None, None, None);

    // Skip cleanly only if running on a container host with zero PostgreSQL installation.
    if discover_postgres_install_dir(None, None, &paths.cache_dir).is_none()
        && std::env::var("DATABASE_URL").is_err()
    {
        return;
    }

    fs::create_dir_all(&paths.migrations_dir).unwrap();
    fs::create_dir_all(&paths.functions_dir).unwrap();
    fs::create_dir_all(&paths.storage_dir).unwrap();

    fs::write(
        paths.migrations_dir.join("001_schema.sql"),
        r#"
        CREATE TYPE public.order_status AS ENUM ('open', 'active', 'paid', 'cancelled');

        CREATE TABLE public.orders (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            customer TEXT NOT NULL,
            status public.order_status NOT NULL DEFAULT 'open',
            tags JSONB NOT NULL DEFAULT '[]'::jsonb
        );
        ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
        CREATE POLICY orders_all ON public.orders FOR ALL USING (true) WITH CHECK (true);
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.orders TO anon, authenticated, service_role;

        CREATE TABLE public.order_items (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
            sku TEXT NOT NULL,
            qty INTEGER NOT NULL
        );
        ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
        CREATE POLICY items_all ON public.order_items FOR ALL USING (true) WITH CHECK (true);
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.order_items TO anon, authenticated, service_role;

        CREATE VIEW public.order_summary AS
            SELECT o.id AS order_id, o.customer, o.status, COALESCE(SUM(i.qty), 0)::bigint AS total_qty
            FROM public.orders o
            LEFT JOIN public.order_items i ON i.order_id = o.id
            GROUP BY o.id, o.customer, o.status;
        GRANT SELECT ON public.order_summary TO anon, authenticated, service_role;

        CREATE OR REPLACE FUNCTION public.test_pgmq_roundtrip(q_name TEXT, payload JSONB)
        RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER AS $$
        DECLARE mid BIGINT; rec RECORD;
        BEGIN
            PERFORM pgmq.create(q_name);
            mid := pgmq.send(q_name, payload, 0);
            SELECT * INTO rec FROM pgmq.read(q_name, 30, 1) LIMIT 1;
            PERFORM pgmq.delete(q_name, mid);
            RETURN jsonb_build_object('msg_id', mid, 'message', rec.message);
        END $$;
        GRANT EXECUTE ON FUNCTION public.test_pgmq_roundtrip(TEXT, JSONB) TO anon, authenticated, service_role;
        "#,
    )
    .unwrap();

    fs::write(
        paths.project_dir.join("supabase").join("config.toml"),
        r#"
[functions.async-echo]
verify_jwt = true
background_routes = ["/jobs/*"]
"#,
    )
    .unwrap();

    let secrets = ensure_project_secrets(&paths).unwrap();
    let (anon_key, service_role_key) = mint_project_keys(&secrets).unwrap();

    let mut pg = start_or_connect_postgres(None, &paths.data_dir, None, None, &paths.cache_dir)
        .await
        .expect("boot embedded UDS PostgreSQL");

    let mig_rep = apply_forward_migrations(&pg.pool, &paths.migrations_dir)
        .await
        .expect("apply migrations");
    assert_eq!(mig_rep.total_applied, 1);

    let soft_rls = check_rls_completion_with_options(&pg.pool, None, false)
        .await
        .expect("soft rls check");
    assert!(soft_rls.done);
    assert_eq!(
        soft_rls.unforced_tables,
        vec!["public.order_items".to_owned()]
    );

    let strict_rls_before = check_rls_completion_with_options(&pg.pool, None, true)
        .await
        .expect("strict force rls check");
    assert!(!strict_rls_before.done);
    assert_eq!(
        strict_rls_before.unforced_tables,
        vec!["public.order_items".to_owned()]
    );

    pg.pool
        .get()
        .await
        .unwrap()
        .batch_execute("ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;")
        .await
        .unwrap();
    let strict_rls_after = check_rls_completion_with_options(&pg.pool, None, true)
        .await
        .expect("strict force rls after");
    assert!(strict_rls_after.done);
    assert!(strict_rls_after.unforced_tables.is_empty());

    let ts_types = generate_typescript_database_types(&pg.pool, &["public".to_owned()])
        .await
        .expect("generate ts types");
    assert!(ts_types.contains("orders:"));
    assert!(ts_types.contains("order_items:"));
    assert!(
        ts_types.contains("order_summary:"),
        "ts_types missing view: {ts_types}"
    );
    assert!(
        ts_types.contains("order_status: \"open\" | \"active\" | \"paid\" | \"cancelled\";"),
        "ts_types missing enum union: {ts_types}"
    );
    assert!(
        ts_types.contains("Database[\"public\"][\"Enums\"][\"order_status\"]"),
        "ts_types missing enum column reference: {ts_types}"
    );
    assert!(
        ts_types.contains("test_pgmq_roundtrip:"),
        "ts_types missing user RPC function: {ts_types}"
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let scheme = "http";
    let base_url = format!("{scheme}://127.0.0.1:{port}");

    let schemas = vec!["public".to_owned(), "storage".to_owned()];
    let catalog = RwLock::new(RestCatalogCache::default());
    reload_rest_catalog(&pg.pool, &schemas, &catalog)
        .await
        .unwrap();

    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap();

    let rest_state = Arc::new(RestPlaneState {
        pool: pg.pool.clone(),
        jwt_secret: secrets.jwt_secret.clone(),
        secrets: secrets.clone(),
        exposed_schemas: schemas,
        catalog,
        postrust: None,
        http: http.clone(),
    });
    let auth_state = Arc::new(DevAuthState::new(
        pg.pool.clone(),
        secrets.clone(),
        None,
        None,
        http.clone(),
    ));
    let storage_state = Arc::new(LocalStorageState::new(
        pg.pool.clone(),
        secrets.clone(),
        paths.storage_dir.clone(),
    ));
    let bg_engine = BackgroundTaskEngine::new(
        pg.pool.clone(),
        paths.project_dir.clone(),
        paths.functions_dir.clone(),
        secrets.project_ref.clone(),
    );
    let worker_state = Arc::new(
        WorkerHostState::new(
            &paths.project_dir,
            secrets.project_ref.clone(),
            paths.functions_dir.clone(),
            base_url.clone(),
            anon_key,
            service_role_key,
            secrets.jwt_secret.clone(),
            pg.dsn.clone(),
            false,
            None,
        )
        .with_project_secrets(secrets.clone())
        .with_background_engine(bg_engine),
    );
    let ctrl_state = Arc::new(StandaloneControlState {
        version: STANDALONE_VERSION,
        paths: paths.clone(),
        secrets: secrets.clone(),
        pg_dsn: pg.dsn.clone(),
        pool: pg.pool.clone(),
        rest: rest_state,
        worker: worker_state.clone(),
        auth_mode: auth_state.auth_mode_label(),
        realtime_hub: ChannelHub::new(),
        embedded_pg: pg.is_embedded,
        has_embedded_bundle: false,
        strict_parity: false,
        app_route_prefix: None,
    });

    let app = build_unified_standalone_router(ctrl_state, auth_state, storage_state);
    let srv = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    // 1. Auth OTP + User update + sb_secret_* Admin list
    let otp_res = http
        .post(format!("{base_url}/auth/v1/otp"))
        .json(&json!({ "phone": "+8613800138000" }))
        .send()
        .await
        .unwrap();
    assert_eq!(otp_res.status(), 200);

    let verify_res: Value = http
        .post(format!("{base_url}/auth/v1/verify"))
        .json(&json!({ "phone": "+8613800138000", "token": "123456" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let user_jwt = verify_res["access_token"]
        .as_str()
        .expect("otp access_token");

    let put_user = http
        .put(format!("{base_url}/auth/v1/user"))
        .bearer_auth(user_jwt)
        .json(&json!({ "data": { "dept": "FA" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_user.status(), 200);
    let put_user_val: Value = put_user.json().await.unwrap();
    assert_eq!(put_user_val["user_metadata"]["dept"], "FA");

    let admin_users = http
        .get(format!("{base_url}/auth/v1/admin/users"))
        .header("apikey", &secrets.secret_key)
        .send()
        .await
        .unwrap();
    assert_eq!(admin_users.status(), 200);

    // 2. REST with sb_publishable_* opaque key, FK embedding, count=exact, .single(), and pgmq RPC
    let created_order: Value = http
        .post(format!("{base_url}/rest/v1/orders"))
        .header("apikey", &secrets.publishable_key)
        .header("accept", "application/vnd.pgrst.object+json")
        .json(&json!({ "customer": "Seagoo", "status": "active", "tags": ["mil", "tantalum"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let order_id = created_order["id"].as_str().expect("order id");

    let item_ins = http
        .post(format!("{base_url}/rest/v1/order_items"))
        .header("apikey", &secrets.publishable_key)
        .json(&json!([
            { "order_id": order_id, "sku": "CAK45A", "qty": 10 },
            { "order_id": order_id, "sku": "CAK55H", "qty": 5 }
        ]))
        .send()
        .await
        .unwrap();
    assert_eq!(item_ins.status(), 201);

    let gt_items: Value = http
        .get(format!(
            "{base_url}/rest/v1/order_items?select=sku,qty&qty=gt.9"
        ))
        .header("apikey", &secrets.publishable_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let gt_arr = gt_items.as_array().expect("gt.9 array");
    assert_eq!(gt_arr.len(), 1);
    assert_eq!(gt_arr[0]["sku"], "CAK45A");
    assert_eq!(gt_arr[0]["qty"], 10);

    let lt_items: Value = http
        .get(format!(
            "{base_url}/rest/v1/order_items?select=sku,qty&qty=lt.9"
        ))
        .header("apikey", &secrets.publishable_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let lt_arr = lt_items.as_array().expect("lt.9 array");
    assert_eq!(lt_arr.len(), 1);
    assert_eq!(lt_arr[0]["sku"], "CAK55H");
    assert_eq!(lt_arr[0]["qty"], 5);

    let embedded_res = http
        .get(format!(
            "{base_url}/rest/v1/orders?select=id,customer,order_items(sku,qty)&tags=cs.[\"tantalum\"]"
        ))
        .header("apikey", &secrets.publishable_key)
        .header("prefer", "count=exact")
        .send()
        .await
        .unwrap();
    assert_eq!(embedded_res.status(), 200);
    assert_eq!(
        embedded_res
            .headers()
            .get("content-range")
            .unwrap()
            .to_str()
            .unwrap(),
        "0-0/1"
    );
    let embedded_json: Value = embedded_res.json().await.unwrap();
    assert_eq!(embedded_json[0]["order_items"].as_array().unwrap().len(), 2);

    let pgmq_rpc: Value = http
        .post(format!("{base_url}/rest/v1/rpc/test_pgmq_roundtrip"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "q_name": "ocr_jobs", "payload": { "doc": "GJB-9001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pgmq_rpc["message"]["doc"], "GJB-9001");

    // 3. Storage Bucket + TUS 1.0.0 Multi-Chunk Resumable Upload + Pure-Rust WebP Image Transform + Batch Signed URLs
    let create_bkt = http
        .post(format!("{base_url}/storage/v1/bucket"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "id": "posters", "name": "posters", "public": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_bkt.status(), 200);

    let png_bytes = make_test_png(48, 24);
    let b64 = base64::engine::general_purpose::STANDARD;
    let tus_meta = format!(
        "bucketName {}, objectName {}, contentType {}",
        b64.encode("posters"),
        b64.encode("gallery/hero.png"),
        b64.encode("image/png")
    );
    let tus_init = http
        .post(format!("{base_url}/storage/v1/upload/resumable"))
        .header("apikey", &secrets.publishable_key)
        .header("tus-resumable", "1.0.0")
        .header("upload-length", png_bytes.len().to_string())
        .header("upload-metadata", tus_meta)
        .send()
        .await
        .unwrap();
    assert_eq!(tus_init.status(), 201);
    let loc = tus_init
        .headers()
        .get("location")
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    let tus_url = if loc.starts_with("http") {
        loc
    } else {
        format!("{base_url}{loc}")
    };

    let mid = png_bytes.len() / 2;
    let p1 = http
        .patch(&tus_url)
        .header("tus-resumable", "1.0.0")
        .header("upload-offset", "0")
        .header("content-type", "application/offset+octet-stream")
        .body(png_bytes[..mid].to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(p1.status(), 204);

    let p2 = http
        .patch(&tus_url)
        .header("tus-resumable", "1.0.0")
        .header("upload-offset", mid.to_string())
        .header("content-type", "application/offset+octet-stream")
        .body(png_bytes[mid..].to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(p2.status(), 204);

    // Range download check
    let range_dl = http
        .get(format!(
            "{base_url}/storage/v1/object/public/posters/gallery/hero.png"
        ))
        .header("range", "bytes=0-7")
        .send()
        .await
        .unwrap();
    assert_eq!(range_dl.status(), 206);
    assert_eq!(range_dl.bytes().await.unwrap().as_ref(), &png_bytes[0..8]);

    // Pure-Rust in-process image transform check (48x24 PNG -> 16x16 contain WebP => 16x8 WebP)
    let render_res = http
        .get(format!(
            "{base_url}/storage/v1/render/image/public/posters/gallery/hero.png?width=16&height=16&resize=contain&format=webp"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(render_res.status(), 200);
    assert_eq!(
        render_res
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "image/webp"
    );
    let webp_bytes = render_res.bytes().await.unwrap();
    let decoded_webp = image::load_from_memory(&webp_bytes).unwrap();
    assert_eq!(decoded_webp.dimensions(), (16, 8));

    // Batch signed URL + signed transform download
    let batch_sign: Value = http
        .post(format!("{base_url}/storage/v1/object/sign/posters"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({
            "expiresIn": 300,
            "paths": ["gallery/hero.png"],
            "transform": { "width": 10, "height": 10, "resize": "cover", "format": "jpeg" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rel_signed = batch_sign[0]["signedURL"].as_str().expect("signedURL");
    assert!(rel_signed.starts_with("/render/image/sign/posters/gallery/hero.png"));

    let signed_img_res = http
        .get(format!("{base_url}/storage/v1{rel_signed}"))
        .send()
        .await
        .unwrap();
    assert_eq!(signed_img_res.status(), 200);
    assert_eq!(
        signed_img_res
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "image/jpeg"
    );

    // 4. Async Background Function Queue (`202 Accepted` + Idempotency-Key deduplication)
    let bg1 = http
        .post(format!("{base_url}/functions/v1/async-echo/jobs/import"))
        .header("apikey", &secrets.secret_key)
        .header("idempotency-key", "idem-job-001")
        .json(&json!({ "batch": 99 }))
        .send()
        .await
        .unwrap();
    assert_eq!(bg1.status(), 202);
    let tid1 = bg1
        .headers()
        .get("x-supacloud-task-id")
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();

    let bg2: Value = http
        .post(format!("{base_url}/functions/v1/async-echo/jobs/import"))
        .header("apikey", &secrets.secret_key)
        .header("idempotency-key", "idem-job-001")
        .json(&json!({ "batch": 99 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bg2["task_id"].as_str().unwrap(), tid1);

    let task_view: Value = http
        .get(format!("{base_url}/_supacloud/tasks/{tid1}"))
        .header("apikey", &secrets.secret_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(task_view["function_slug"], "async-echo");
    assert_eq!(task_view["idempotency_key"], "idem-job-001");

    srv.abort();
    worker_state.shutdown();
    pg.shutdown();
}
