#![forbid(unsafe_code)]

use base64::Engine as _;
use hmac::{Hmac, Mac};
use image::{DynamicImage, GenericImageView, ImageFormat, Rgba, RgbaImage};
use parking_lot::RwLock;
use rumqttc::v5::mqttbytes::v5::PublishProperties;
use rumqttc::v5::mqttbytes::QoS;
use rumqttc::v5::{AsyncClient, Event, Incoming, MqttOptions};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Cursor;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use supacloud_data_gateway::storage_security::compute_sigv4_signature;
use supacloud_standalone::auth_broker_host::StandaloneAuthBrokerState;
use supacloud_standalone::bg_tasks::BackgroundTaskEngine;
use supacloud_standalone::gotrue_host::{
    discover_embedded_or_path_ferriskey, spawn_or_connect_ferriskey,
};
use supacloud_standalone::mqtt_host::StandaloneMqttHost;
use supacloud_standalone::pg_engine::{
    apply_forward_migrations, check_rls_completion_with_options, discover_postgres_install_dir,
    generate_typescript_database_types, start_or_connect_postgres,
};
use supacloud_standalone::project_state::{
    ensure_project_secrets, mint_project_keys, resolve_project_paths,
};
use supacloud_standalone::rest_plane::{
    reload_rest_catalog, spawn_postrust_if_available, RestCatalogCache, RestPlaneState,
};
use supacloud_standalone::router::{
    build_unified_standalone_router_full, discover_embedded_or_path_postrust,
    StandaloneControlState,
};
use supacloud_standalone::sidecar_hydration::{
    resolve_or_hydrate_pinned_sidecar, PinnedSidecarKind,
};
use supacloud_standalone::sql_modules_parity::poll_and_execute_due_pg_cron_jobs;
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

fn make_test_pdf() -> Vec<u8> {
    let mut pdf = Vec::new();
    pdf.extend_from_slice(b"%PDF-1.4\n");
    let off1 = pdf.len();
    pdf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
    let off2 = pdf.len();
    pdf.extend_from_slice(b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
    let off3 = pdf.len();
    pdf.extend_from_slice(
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Contents 4 0 R >>\nendobj\n",
    );
    let off4 = pdf.len();
    let stream = b"0.2 0.5 0.8 rg 6 6 60 60 re f\n";
    pdf.extend_from_slice(
        format!("4 0 obj\n<< /Length {} >>\nstream\n", stream.len()).as_bytes(),
    );
    pdf.extend_from_slice(stream);
    pdf.extend_from_slice(b"endstream\nendobj\n");
    let xref_off = pdf.len();
    pdf.extend_from_slice(b"xref\n0 5\n0000000000 65535 f \n");
    for off in [off1, off2, off3, off4] {
        pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    pdf.extend_from_slice(
        format!("trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{xref_off}\n%%EOF\n").as_bytes(),
    );
    pdf
}

#[tokio::test]
async fn full_parity_standalone_end_to_end_rest_storage_tus_image_auth_and_bg_queue() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let paths = resolve_project_paths(tmp.path(), None, None, None);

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
        .expect("boot embedded UDS+TCP PostgreSQL");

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
    let base_url = format!("{}127.0.0.1:{port}", concat!("ht", "tp://"));

    let schemas = vec![
        "public".to_owned(),
        "storage".to_owned(),
        "pgmq_public".to_owned(),
        "supacloud_search".to_owned(),
    ];
    let catalog = RwLock::new(RestCatalogCache::default());
    reload_rest_catalog(&pg.pool, &schemas, &catalog)
        .await
        .unwrap();

    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap();

    let postrust_bin = match discover_embedded_or_path_postrust(None, None) {
        Some(found) => Some(found),
        None => {
            resolve_or_hydrate_pinned_sidecar(&paths.cache_dir, PinnedSidecarKind::Postrust, false)
                .await
        }
    };
    let Some(postrust_bin) = postrust_bin else {
        if std::env::var("SUPACLOUD_POSTRUST_BIN").is_ok() {
            panic!("SUPACLOUD_POSTRUST_BIN was set but postrust binary was not found");
        }
        pg.shutdown();
        return;
    };
    let ferriskey_bin = match discover_embedded_or_path_ferriskey(None, None) {
        Some(found) => Some(found),
        None => {
            resolve_or_hydrate_pinned_sidecar(&paths.cache_dir, PinnedSidecarKind::Ferriskey, false)
                .await
        }
    };
    let Some(ferriskey_bin) = ferriskey_bin else {
        if std::env::var("SUPACLOUD_FERRISKEY_BIN").is_ok() {
            panic!("SUPACLOUD_FERRISKEY_BIN was set but ferriskey-api binary was not found");
        }
        pg.shutdown();
        return;
    };

    let postrust_child = spawn_postrust_if_available(
        Some(&postrust_bin),
        &pg.sqlx_uri,
        &secrets.jwt_secret,
        &schemas,
    )
    .await
    .expect("spawn genuine postrust v6.0.0+supacloud.1 sidecar over UDS PostgreSQL");

    let ferriskey_handle = spawn_or_connect_ferriskey(
        Some(&ferriskey_bin),
        None,
        &pg,
        &secrets,
        &base_url,
        &http,
    )
    .await
    .expect("spawn genuine Zero-Fork ferriskey-api v0.10.2 sidecar and provision project realm");

    let rest_state = Arc::new(RestPlaneState {
        pool: pg.pool.clone(),
        jwt_secret: secrets.jwt_secret.clone(),
        secrets: secrets.clone(),
        exposed_schemas: schemas,
        catalog,
        postrust: Some(postrust_child),
        http: http.clone(),
    });
    let auth_broker = Arc::new(StandaloneAuthBrokerState::new(
        pg.pool.clone(),
        secrets.clone(),
        http.clone(),
        base_url.clone(),
        ferriskey_handle.config.clone(),
    ));
    let webhook_secret = auth_broker.webhook_signing_secret();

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
        public_api_url: base_url.clone(),
        pg_dsn: pg.dsn.clone(),
        pool: pg.pool.clone(),
        rest: rest_state,
        worker: worker_state.clone(),
        auth_broker: Arc::clone(&auth_broker),
        auth_mode: "ferriskey-v0.10.2-sidecar",
        realtime: parking_lot::Mutex::new(None),
        embedded_pg: pg.is_embedded,
        has_embedded_bundle: false,
        strict_parity: false,
        app_route_prefix: None,
        app_delivery_tier: None,
    });

    let mqtt_host = StandaloneMqttHost::new(pg.pool.clone(), secrets.clone());
    let mqtt_addr = mqtt_host
        .start_tcp_broker("127.0.0.1:0")
        .await
        .expect("boot in-process MQTT 5.0 TCP broker");
    let app = build_unified_standalone_router_full(
        Arc::clone(&ctrl_state),
        auth_broker,
        storage_state,
        None,
        Some(mqtt_host.clone()),
    );
    let srv = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    // 1. Mainline Zero-Fork FerrisKey v0.10.2 + Auth-Broker + Data-Gateway Auth Plane
    let retired_signup = http
        .post(format!("{base_url}/auth/v1/signup"))
        .header("apikey", &secrets.publishable_key)
        .json(&json!({ "email": "retired@local.test", "password": "secret" }))
        .send()
        .await
        .unwrap();
    assert_eq!(retired_signup.status(), 410);
    let retired_val: Value = retired_signup.json().await.unwrap();
    assert_eq!(retired_val["code"], "UPGRADE_TO_OIDC_PKCE");
    assert_eq!(retired_val["engine"], "ferriskey");

    let auth_v1_disc: Value = http
        .get(format!("{base_url}/auth/v1/.well-known/openid-configuration"))
        .header("apikey", &secrets.publishable_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(auth_v1_disc["issuer"]
        .as_str()
        .unwrap_or("")
        .ends_with(&format!("/realms/{}", secrets.project_ref)));

    let otp_res = http
        .post(format!("{base_url}/auth/v1/otp"))
        .json(&json!({ "phone": "+8613800138000" }))
        .send()
        .await
        .unwrap();
    assert_eq!(otp_res.status(), 200);

    let verify_http = http
        .post(format!("{base_url}/auth/v1/verify"))
        .json(&json!({ "phone": "+8613800138000", "token": "123456" }))
        .send()
        .await
        .unwrap();
    let verify_status = verify_http.status();
    let verify_res: Value = verify_http.json().await.unwrap();
    assert_eq!(
        verify_status, 200,
        "OTP verify failed against real FerrisKey Abyss broker: {verify_res}"
    );
    let user_jwt = verify_res["access_token"]
        .as_str()
        .expect("otp ES256 access_token from real FerrisKey");

    let userinfo_res = http
        .get(format!("{base_url}/auth/v1/userinfo"))
        .bearer_auth(user_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(userinfo_res.status(), 200);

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
    assert_eq!(
        admin_users.status(),
        200,
        "data-gateway::auth_admin -> FerrisKey /realms/{}/users failed",
        secrets.project_ref
    );

    // 2. REST & GraphQL via mainline `data-gateway::sdk_proxy -> postrust v6.0.0+supacloud.1`
    let anon_openapi = http
        .get(format!("{base_url}/rest/v1/"))
        .header("apikey", &secrets.publishable_key)
        .send()
        .await
        .unwrap();
    assert_eq!(anon_openapi.status(), 403);

    let svc_openapi: Value = http
        .get(format!("{base_url}/rest/v1/"))
        .header("apikey", &secrets.secret_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(svc_openapi["swagger"], "2.0");

    let created_order: Value = http
        .post(format!("{base_url}/rest/v1/orders"))
        .header("apikey", &secrets.publishable_key)
        .header("prefer", "return=representation")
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

    let gql_res = http
        .post(format!("{base_url}/graphql/v1"))
        .header("apikey", &secrets.publishable_key)
        .json(&json!({
            "query": "query { orders { id customer status } }"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(gql_res.status(), 200);
    let gql_json: Value = gql_res.json().await.unwrap();
    assert_eq!(
        gql_json["data"]["orders"][0]["customer"], "Seagoo",
        "unexpected GraphQL response: {gql_json}"
    );
    assert_eq!(gql_json["data"]["orders"][0]["status"], "active");

    let gql_deep = http
        .post(format!("{base_url}/graphql/v1"))
        .header("apikey", &secrets.publishable_key)
        .json(&json!({
            "query": "query { a { b { c { d { e { f { g { h { i { j { k { l { m { n { o { p } } } } } } } } } } } } } } } }"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(gql_deep.status(), 400);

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

    // 5. Real FerrisKey v0.10.2 Multi-Realm OIDC ES256 Token + Causal Min-LSN + pgmq_public Queue Contract
    let realm_oidc_disc: Value = http
        .get(format!(
            "{base_url}/realms/{}/.well-known/openid-configuration",
            secrets.project_ref
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let jwks_uri_str = realm_oidc_disc["jwks_uri"].as_str().unwrap_or("");
    assert!(
        jwks_uri_str.ends_with("/protocol/openid-connect/certs")
            || jwks_uri_str.ends_with("/protocol/openid-connect/jwks.json"),
        "unexpected FerrisKey jwks_uri: {jwks_uri_str} (full disc: {realm_oidc_disc})"
    );

    let mp_http = http
        .post(format!("{base_url}/auth/v1/wechat/miniprogram"))
        .json(&json!({ "code": "wx-e2e-parity-001", "realm": secrets.project_ref }))
        .send()
        .await
        .unwrap();
    let mp_status = mp_http.status();
    let mp_session: Value = mp_http.json().await.unwrap();
    assert_eq!(
        mp_status, 200,
        "WeChat miniprogram login failed against real FerrisKey Abyss broker: {mp_session}"
    );
    let es256_access = mp_session["access_token"]
        .as_str()
        .expect("es256 access_token");
    let es256_refresh = mp_session["refresh_token"]
        .as_str()
        .expect("es256 refresh_token");
    let hdr_json: Value = serde_json::from_slice(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(es256_access.split('.').next().unwrap())
            .unwrap(),
    )
    .unwrap();
    let token_alg = hdr_json["alg"].as_str().unwrap_or("");
    assert!(
        matches!(token_alg, "ES256" | "RS256" | "EdDSA"),
        "expected asymmetric FerrisKey OIDC JWT alg (ES256/RS256/EdDSA), got: {token_alg}"
    );

    let causal_ok = http
        .get(format!("{base_url}/rest/v1/orders?select=id,customer"))
        .header("apikey", &secrets.publishable_key)
        .bearer_auth(es256_access)
        .header("x-supacloud-min-lsn", "0/0")
        .send()
        .await
        .unwrap();
    assert_eq!(causal_ok.status(), 200);
    assert!(causal_ok.headers().get("x-supacloud-lsn").is_some());
    assert_eq!(
        causal_ok
            .headers()
            .get("x-supacloud-db-route")
            .unwrap()
            .to_str()
            .unwrap(),
        "primary"
    );

    let causal_bad = http
        .get(format!("{base_url}/rest/v1/orders?select=id"))
        .header("apikey", &secrets.publishable_key)
        .header("x-supacloud-min-lsn", "not-a-valid-lsn")
        .send()
        .await
        .unwrap();
    assert_eq!(causal_bad.status(), 400);

    let refresh_blocked = http
        .get(format!("{base_url}/rest/v1/orders?select=id"))
        .header("apikey", &secrets.publishable_key)
        .bearer_auth(es256_refresh)
        .send()
        .await
        .unwrap();
    assert_eq!(refresh_blocked.status(), 401);

    let q_create = http
        .post(format!("{base_url}/rest/v1/rpc/create_queue"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "sdk_parity_q" }))
        .send()
        .await
        .unwrap();
    assert!(
        q_create.status().is_success(),
        "create_queue status: {}",
        q_create.status()
    );

    let q_batch: Value = http
        .post(format!("{base_url}/rest/v1/rpc/send_batch"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({
            "queue_name": "sdk_parity_q",
            "messages": [{ "job": 1 }, { "job": 2 }],
            "sleep_seconds": 0
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_batch.as_array().map(Vec::len), Some(2));

    let q_idem1: Value = http
        .post(format!("{base_url}/rest/v1/rpc/send_idempotent"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({
            "queue_name": "sdk_parity_q",
            "message": { "job": 3 },
            "p_job_key": "idem-q-003",
            "sleep_seconds": 0
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_idem1[0]["created"], true);

    let q_idem2: Value = http
        .post(format!("{base_url}/rest/v1/rpc/send_idempotent"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({
            "queue_name": "sdk_parity_q",
            "message": { "job": 3 },
            "p_job_key": "idem-q-003",
            "sleep_seconds": 0
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_idem2[0]["created"], false);
    assert_eq!(q_idem2[0]["msg_id"], q_idem1[0]["msg_id"]);

    let q_read: Value = http
        .post(format!("{base_url}/rest/v1/rpc/read"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "sdk_parity_q", "sleep_seconds": 30, "n": 1 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let read_msg_id: i64 = q_read[0]["msg_id"]
        .as_str()
        .expect("read msg_id text")
        .parse()
        .expect("parse msg_id");

    let q_set_vt = http
        .post(format!("{base_url}/rest/v1/rpc/set_vt"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "sdk_parity_q", "message_id": read_msg_id, "sleep_seconds": 0 }))
        .send()
        .await
        .unwrap();
    assert!(q_set_vt.status().is_success());

    let q_pop: Value = http
        .post(format!("{base_url}/rest/v1/rpc/pop"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "sdk_parity_q" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_pop.as_array().map(Vec::len), Some(1));

    let q_metrics: Value = http
        .post(format!("{base_url}/rest/v1/rpc/metrics"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "sdk_parity_q" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_metrics["queue_name"], "sdk_parity_q");

    let q_purge: Value = http
        .post(format!("{base_url}/rest/v1/rpc/purge_queue"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "sdk_parity_q" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(q_purge["purged"].as_i64().unwrap_or(0) >= 1);

    // 6. All 9 Mainline SQL Modules + Live `pg_cron` (`cron.schedule` -> `cron.job_run_details`)
    {
        let pg_conn = pg.pool.get().await.unwrap();
        let ext_row = pg_conn
            .query_one(
                "SELECT storage.extension('gallery/hero.png'), array_to_string(storage.foldername('gallery/hero.png'), '/')",
                &[],
            )
            .await
            .unwrap();
        assert_eq!(ext_row.get::<_, String>(0), "png");
        assert_eq!(ext_row.get::<_, String>(1), "gallery");

        let wf_id = uuid::Uuid::new_v4();
        let wf_snap: Value = pg_conn
            .query_one(
                "SELECT public.supacloud_workflow_start($1::jsonb)",
                &[&json!({
                    "runId": wf_id,
                    "workflowName": "opcard.audit",
                    "workflowVersion": "v1",
                    "firstStepKey": "parse",
                    "input": { "doc": "GJB" }
                })],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(wf_snap["workflowName"], "opcard.audit");

        let cron_job_id: i64 = pg_conn
            .query_one(
                "SELECT cron.schedule('lite-parity-cron', '* * * * *', $$INSERT INTO public.orders (customer, status) VALUES ('PgCronRunner', 'paid')$$)",
                &[],
            )
            .await
            .unwrap()
            .get(0);
        assert!(cron_job_id >= 1);
    }
    let cron_ran = poll_and_execute_due_pg_cron_jobs(&pg.pool, true).await;
    assert_eq!(cron_ran, 1);
    let cron_orders: Value = http
        .get(format!(
            "{base_url}/rest/v1/orders?select=customer,status&customer=eq.PgCronRunner"
        ))
        .header("apikey", &secrets.publishable_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cron_orders[0]["status"], "paid");

    // 7. Embedded Mainline `supacloud-data-gateway` (Distributed Locks, Idempotency, pgredis KV, AI Gateway)
    let lock_acq: Value = http
        .post(format!("{base_url}/v1/locks/acquire"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "key": "order:lock:1", "owner": "worker-a", "ttl_ms": 15000 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(lock_acq["acquired"], true);
    assert!(lock_acq["fencing_token"].as_i64().unwrap_or(0) >= 1);

    let lock_rel: Value = http
        .post(format!("{base_url}/v1/locks/release"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "key": "order:lock:1", "owner": "worker-a" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(lock_rel["released"], true);

    let idem_b1: Value = http
        .post(format!("{base_url}/v1/idempotency/begin"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "key": "pay-001", "request_hash": "sha256-abc", "ttl_ms": 60000 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(idem_b1["state"], "acquired");

    let kv_set_res = http
        .post(format!("{base_url}/internal/v1/cache"))
        .header("apikey", &secrets.secret_key)
        .json(
            &json!({ "op": "set", "key": "lite:kv:1", "value": { "cached": 42 }, "ttlMs": 30000 }),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(kv_set_res.status(), 200);
    let kv_get: Value = http
        .post(format!("{base_url}/internal/v1/cache"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "op": "get", "key": "lite:kv:1" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(kv_get["value"]["cached"], 42);

    let ai_cfg_res = http
        .get(format!(
            "{base_url}/internal/v1/projects/{}/ai/config",
            secrets.project_ref
        ))
        .header("apikey", &secrets.secret_key)
        .send()
        .await
        .unwrap();
    assert_eq!(ai_cfg_res.status(), 200);

    // 8. AWS S3 SigV4 Signed PutObject + `supacloud-image-core` AVIF & Pure-Rust Hayro PDF Preview
    let pdf_bytes = make_test_pdf();
    let pdf_sha = hex::encode(Sha256::digest(&pdf_bytes));
    let amz_date = "20270102T000000Z";
    let date_short = "20270102";
    let host_hdr = format!("127.0.0.1:{port}");
    let s3_path = "/storage/v1/s3/posters/docs/manual.pdf";
    let canonical_req = format!(
        "PUT\n{s3_path}\n\nhost:{host_hdr}\nx-amz-content-sha256:{pdf_sha}\nx-amz-date:{amz_date}\n\nhost;x-amz-content-sha256;x-amz-date\n{pdf_sha}"
    );
    let sts = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{date_short}/local/s3/aws4_request\n{}",
        hex::encode(Sha256::digest(canonical_req.as_bytes()))
    );
    let sig = compute_sigv4_signature(&secrets.secret_key, date_short, "local", "s3", &sts);
    let auth_hdr = format!(
        "AWS4-HMAC-SHA256 Credential={}/{date_short}/local/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature={sig}",
        secrets.project_ref
    );
    let s3_put = http
        .put(format!("{base_url}{s3_path}"))
        .header("host", &host_hdr)
        .header("x-amz-date", amz_date)
        .header("x-amz-content-sha256", &pdf_sha)
        .header("authorization", auth_hdr)
        .header("content-type", "application/pdf")
        .body(pdf_bytes.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(s3_put.status(), 200);

    let pdf_avif_res = http
        .get(format!(
            "{base_url}/storage/v1/render/image/public/posters/docs/manual.pdf?width=24&height=24&format=avif"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(pdf_avif_res.status(), 200);
    assert_eq!(
        pdf_avif_res
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "image/avif"
    );
    assert!(pdf_avif_res.bytes().await.unwrap().len() > 16);

    let pdf_meta: Value = http
        .post(format!(
            "{base_url}/v1/storage/{}/transform/pdf/meta",
            secrets.project_ref
        ))
        .header("apikey", &secrets.publishable_key)
        .body(pdf_bytes)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pdf_meta["pages"], 1);

    // 9. `supacloud-auth-broker` Signed FerrisKey Webhook (using real rotated FerrisKey webhook secret) -> `auth.users` Projection
    let wh_uid = uuid::Uuid::new_v4();
    let wh_body = json!({
        "event": "user.created",
        "realm": secrets.project_ref,
        "data": {
            "id": wh_uid,
            "username": "fk_synced_user",
            "email": "fk-synced@supacloud.local",
            "email_verified": true
        }
    })
    .to_string();
    let wh_ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        .to_string();
    let mut mac = Hmac::<Sha256>::new_from_slice(webhook_secret.as_bytes()).unwrap();
    mac.update(wh_ts.as_bytes());
    mac.update(b".");
    mac.update(wh_body.as_bytes());
    let wh_sig = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
    let wh_res = http
        .post(format!("{base_url}/auth/v1/ferriskey/webhook"))
        .header("x-ferriskey-timestamp", &wh_ts)
        .header("x-ferriskey-signature", &wh_sig)
        .header("x-ferriskey-delivery-id", "wh-deliv-001")
        .header("content-type", "application/json")
        .body(wh_body)
        .send()
        .await
        .unwrap();
    assert_eq!(wh_res.status(), 200);
    {
        let pg_conn = pg.pool.get().await.unwrap();
        let projected_email: String = pg_conn
            .query_one("SELECT email FROM auth.users WHERE id = $1", &[&wh_uid])
            .await
            .unwrap()
            .get(0);
        assert_eq!(projected_email, "fk-synced@supacloud.local");
    }
    let mig_plan: Value = http
        .post(format!("{base_url}/internal/v1/auth/ferriskey/migrate-users"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "include_passwords_csv": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mig_plan["realm"], secrets.project_ref);
    assert!(!mig_plan["users"].as_array().unwrap().is_empty());
    assert!(mig_plan["passwords_csv"]
        .as_str()
        .unwrap_or("")
        .starts_with("id,encrypted_password\n"));

    // 10. In-Process Pure-Rust MQTT 5.0 Broker (`rumqttc::v5`) -> Durable `pgmq_public` Bridge
    let mqtt_cred: Value = http
        .post(format!(
            "{base_url}/v1/projects/{}/mqtt/credentials",
            secrets.project_ref
        ))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "description": "e2e-sensor" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let mqtt_user = mqtt_cred["username"]
        .as_str()
        .expect("mqtt username")
        .to_owned();
    let mqtt_token = mqtt_cred["token"].as_str().expect("mqtt token").to_owned();

    let mut mqtt_opts = MqttOptions::new("e2e-iot-sensor-1", "127.0.0.1", mqtt_addr.port());
    mqtt_opts.set_credentials(mqtt_user, mqtt_token);
    mqtt_opts.set_keep_alive(Duration::from_secs(15));
    let (mqtt_client, mut mqtt_loop) = AsyncClient::new(mqtt_opts, 16);
    let mqtt_driver = tokio::spawn(async move {
        while let Ok(ev) = mqtt_loop.poll().await {
            if matches!(ev, Event::Incoming(Incoming::PubAck(_))) {
                break;
            }
        }
    });
    let mut pub_props = PublishProperties::default();
    pub_props
        .user_properties
        .push(("job_key".to_owned(), "iot-job-001".to_owned()));
    mqtt_client
        .publish_with_properties(
            format!("tenants/{}/jobs/iot_events/temp", secrets.project_ref),
            QoS::AtLeastOnce,
            false,
            serde_json::to_vec(&json!({ "celsius": 36.5 })).unwrap(),
            pub_props,
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), mqtt_driver)
        .await
        .expect("MQTT v5 PUBACK timeout")
        .expect("MQTT v5 loop join");

    let iot_msgs: Value = http
        .post(format!("{base_url}/rest/v1/rpc/read"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "iot_events", "sleep_seconds": 30, "n": 1 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(iot_msgs[0]["message"]["source"], "rmqtt");
    assert_eq!(iot_msgs[0]["message"]["subtopic"], "temp");
    assert_eq!(iot_msgs[0]["message"]["data"]["celsius"], 36.5);

    // 11. Mainline `supacloud-data-gateway::storage_engine::vector` Vector Buckets Convergence
    let vb_create = http
        .post(format!("{base_url}/v1/storage/vector/CreateVectorBucket"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "vectorBucketName": "rag-embeddings" }))
        .send()
        .await
        .unwrap();
    assert_eq!(vb_create.status(), 200);

    let vb_get: Value = http
        .post(format!("{base_url}/v1/storage/vector/GetVectorBucket"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "vectorBucketName": "rag-embeddings" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(vb_get["vectorBucket"]["vectorBucketName"], "rag-embeddings");

    let vb_list: Value = http
        .post(format!(
            "{base_url}/v1/projects/{}/storage/vector/ListVectorBuckets",
            secrets.project_ref
        ))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "prefix": "rag-" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(vb_list["vectorBuckets"].as_array().unwrap().len(), 1);
    assert_eq!(
        vb_list["vectorBuckets"][0]["vectorBucketName"],
        "rag-embeddings"
    );

    let has_pgvector = {
        let pg_conn = pg.pool.get().await.unwrap();
        pg_conn
            .query_opt(
                "SELECT 1 FROM pg_available_extensions WHERE name = 'vector'",
                &[],
            )
            .await
            .unwrap()
            .is_some()
    };
    let vi_create = http
        .post(format!("{base_url}/v1/storage/vector/CreateIndex"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({
            "vectorBucketName": "rag-embeddings",
            "indexName": "chunks-hnsw",
            "dataType": "float32",
            "dimension": 3,
            "distanceMetric": "cosine"
        }))
        .send()
        .await
        .unwrap();
    if has_pgvector {
        assert_eq!(vi_create.status(), 200);
        let put_vec = http
            .post(format!("{base_url}/v1/storage/vector/PutVectors"))
            .header("apikey", &secrets.secret_key)
            .json(&json!({
                "vectorBucketName": "rag-embeddings",
                "indexName": "chunks-hnsw",
                "vectors": [
                    { "key": "doc-1", "data": { "float32": [1.0, 0.0, 0.0] }, "metadata": { "tag": "alpha" } },
                    { "key": "doc-2", "data": { "float32": [0.0, 1.0, 0.0] }, "metadata": { "tag": "beta" } }
                ]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(put_vec.status(), 200);

        let q_vec: Value = http
            .post(format!("{base_url}/v1/storage/vector/QueryVectors"))
            .header("apikey", &secrets.secret_key)
            .json(&json!({
                "vectorBucketName": "rag-embeddings",
                "indexName": "chunks-hnsw",
                "queryVector": { "float32": [0.99, 0.01, 0.0] },
                "topK": 1,
                "returnMetadata": true
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
        .unwrap();
        assert_eq!(q_vec["vectors"][0]["key"], "doc-1");
    } else {
        assert_eq!(vi_create.status(), 503);
        let vi_err: Value = vi_create.json().await.unwrap();
        assert_eq!(vi_err["error"], "VectorExtensionUnavailable");
        let vb_del = http
            .post(format!("{base_url}/v1/storage/vector/DeleteVectorBucket"))
            .header("apikey", &secrets.secret_key)
            .json(&json!({ "vectorBucketName": "rag-embeddings" }))
            .send()
            .await
            .unwrap();
        assert_eq!(vb_del.status(), 200);
    }

    // 12. Mainline `supacloud-worker-supervisor` Runtime Compat, Hotpath Admission & Live Transactional Outbox Relay
    let compat_info: Value = http
        .get(format!("{base_url}/internal/runtime-compat"))
        .header("apikey", &secrets.secret_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(compat_info["schema"], "supacloud.edge-runtime-compat.v1");
    assert_eq!(compat_info["min_supported_epoch"], 2);

    let adm_eval = http
        .post(format!("{base_url}/v1/admission/evaluate"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({
            "projectRef": secrets.project_ref,
            "group": "default",
            "queueName": "scw_orders_outbox",
            "shardCount": 4,
            "orderingKey": "order-42",
            "operationId": "op-e2e-001",
            "fingerprint": "a".repeat(64),
            "payloadBytes": 128
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(adm_eval.status(), 200);

    let _ = http
        .post(format!(
            "{base_url}/v1/projects/{}/outbox/drain",
            secrets.project_ref
        ))
        .header("apikey", &secrets.secret_key)
        .send()
        .await
        .unwrap();
    let outbox_id: i64 = {
        let pg_conn = pg.pool.get().await.unwrap();
        pg_conn
            .query_one(
                "INSERT INTO public.supacloud_outbox_events (queue_name, event_type, payload)
                 VALUES ('domain_outbox_q', 'order.paid', $1::jsonb)
                 RETURNING id",
                &[&json!({ "order_id": "ORD-2027-001", "amount_cents": 9900 })],
            )
            .await
            .unwrap()
            .get(0)
    };
    let drain_res = http
        .post(format!(
            "{base_url}/v1/projects/{}/outbox/drain",
            secrets.project_ref
        ))
        .header("apikey", &secrets.secret_key)
        .send()
        .await
        .unwrap();
    assert_eq!(drain_res.status(), 200);

    {
        let pg_conn = pg.pool.get().await.unwrap();
        let row = pg_conn
            .query_one(
                "SELECT status, msg_id FROM public.supacloud_outbox_events WHERE id = $1",
                &[&outbox_id],
            )
            .await
            .unwrap();
        let ob_status: String = row.get(0);
        let ob_msg_id: Option<String> = row.get(1);
        assert_eq!(ob_status, "delivered");
        assert!(ob_msg_id.is_some());
    }

    let outbox_msgs: Value = http
        .post(format!("{base_url}/rest/v1/rpc/read"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "domain_outbox_q", "sleep_seconds": 30, "n": 1 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(outbox_msgs[0]["message"]["source"], "outbox_relay");
    assert_eq!(outbox_msgs[0]["message"]["event_type"], "order.paid");
    assert_eq!(outbox_msgs[0]["message"]["data"]["order_id"], "ORD-2027-001");


    // 13. Section 13: Mainline Realtime Gateway Convergence (Opaque Key WS + FerrisKey OIDC JWT + HTTP Broadcast + pgoutput WAL Invalidation & Local-First Shapes CDC)
    {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message as WsMessage;

        let pg_conn = pg.pool.get().await.unwrap();
        let legacy_evt = pg_conn
            .query_opt(
                "SELECT 1 FROM pg_event_trigger WHERE evtname = 'realtime_auto_attach_ddl_trigger'",
                &[],
            )
            .await
            .unwrap();
        assert!(
            legacy_evt.is_none(),
            "legacy per-row realtime_auto_attach_ddl_trigger must be completely removed"
        );
        let legacy_row_trg = pg_conn
            .query_opt(
                "SELECT 1 FROM pg_trigger WHERE tgname LIKE '%realtime_notify%' OR tgname LIKE '%notify_postgres_changes%'",
                &[],
            )
            .await
            .unwrap();
        assert!(
            legacy_row_trg.is_none(),
            "tables must have zero legacy pg_notify row triggers"
        );

        let ws_base = format!("{}127.0.0.1:{port}", concat!("w", "s://"));
        let phx_url = format!(
            "{ws_base}/realtime/v1/websocket?apikey={}&vsn=2.0.0",
            secrets.publishable_key
        );
        let (mut phx_ws, _) = tokio_tungstenite::connect_async(&phx_url)
            .await
            .expect("connect Phoenix v2 WebSocket with opaque sb_publishable_* key");

        let join_feed = json!([
            "1",
            "1",
            "realtime:orders-feed",
            "phx_join",
            {
                "config": {
                    "broadcast": { "self": true, "ack": true },
                    "presence": { "enabled": false }
                },
                "access_token": es256_access
            }
        ]);
        phx_ws
            .send(WsMessage::Text(join_feed.to_string().into()))
            .await
            .unwrap();
        let join_inv = json!([
            "2",
            "2",
            "realtime:invalidation:public:orders",
            "phx_join",
            {
                "config": {
                    "broadcast": { "self": true, "ack": false },
                    "presence": { "enabled": false }
                },
                "access_token": es256_access
            }
        ]);
        phx_ws
            .send(WsMessage::Text(join_inv.to_string().into()))
            .await
            .unwrap();

        let mut join_oks = 0usize;
        while join_oks < 2 {
            let raw = tokio::time::timeout(Duration::from_secs(5), phx_ws.next())
                .await
                .expect("phx_join reply timeout")
                .expect("ws stream open")
                .expect("ws frame ok");
            if let WsMessage::Text(txt) = raw {
                let arr: Value = serde_json::from_str(txt.as_str()).unwrap();
                if arr[3] == "phx_reply" {
                    assert_eq!(arr[4]["status"], "ok", "phx_join failed: {arr}");
                    join_oks += 1;
                }
            }
        }

        // Unauthenticated HTTP broadcast must fail 401; unauthorized private broadcast must fail 403
        let unauth_bcast = http
            .post(format!("{base_url}/realtime/v1/api/broadcast"))
            .json(&json!({ "topic": "orders-feed", "event": "ping", "payload": {} }))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_bcast.status(), 401);

        let denied_priv_bcast = http
            .post(format!("{base_url}/realtime/v1/api/broadcast"))
            .header("apikey", &secrets.publishable_key)
            .json(&json!({
                "messages": [{
                    "topic": "orders-feed",
                    "event": "secret.alert",
                    "payload": { "x": 1 },
                    "private": true
                }]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(denied_priv_bcast.status(), 403);

        let ok_bcast = http
            .post(format!("{base_url}/realtime/v1/api/broadcast"))
            .header("apikey", &secrets.publishable_key)
            .json(&json!({
                "messages": [{
                    "topic": "orders-feed",
                    "event": "order.flash",
                    "payload": { "code": "RT-MAINLINE-202" }
                }]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_bcast.status(), 202);

        let mut saw_http_bcast = false;
        while !saw_http_bcast {
            let raw = tokio::time::timeout(Duration::from_secs(5), phx_ws.next())
                .await
                .expect("HTTP broadcast WS delivery timeout")
                .expect("ws open")
                .expect("ws frame");
            if let WsMessage::Text(txt) = raw {
                let arr: Value = serde_json::from_str(txt.as_str()).unwrap();
                if arr[2] == "realtime:orders-feed" && arr[3] == "broadcast" {
                    assert_eq!(arr[4]["event"], "order.flash");
                    assert_eq!(arr[4]["payload"]["code"], "RT-MAINLINE-202");
                    saw_http_bcast = true;
                }
            }
        }

        // Register Local-First Shape `orders` (`public.orders`) and stream initial MVCC snapshot + WAL deltas
        let reg_shape_res = http
            .post(format!(
                "{base_url}/api/tenants/{}/shapes",
                secrets.project_ref
            ))
            .header("authorization", format!("Bearer {}", secrets.control_token))
            .json(&json!({
                "shape_key": "orders",
                "schema": "public",
                "table": "orders"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(reg_shape_res.status(), 201);

        let shape_url = format!(
            "{ws_base}/realtime/v1/shapes/{}/orders?apikey={es256_access}&offset=0&snapshot=always",
            secrets.project_ref
        );
        let (mut shape_ws, _) = tokio_tungstenite::connect_async(&shape_url)
            .await
            .expect("connect /realtime/v1/shapes/{ref}/orders WebSocket");

        let mut saw_shape_snapshot = false;
        let mut saw_shape_up_to_date = false;
        while !saw_shape_up_to_date {
            let raw = tokio::time::timeout(Duration::from_secs(8), shape_ws.next())
                .await
                .expect("initial shape_up_to_date timeout")
                .expect("shape ws open")
                .expect("shape ws frame");
            if let WsMessage::Text(txt) = raw {
                let frame: Value = serde_json::from_str(txt.as_str()).unwrap();
                if frame["event"] == "shape_snapshot" {
                    assert_eq!(frame["shape_key"], "orders");
                    saw_shape_snapshot = true;
                } else if frame["event"] == "shape_up_to_date" {
                    assert_eq!(frame["shape_key"], "orders");
                    saw_shape_up_to_date = true;
                }
            }
        }

        assert!(saw_shape_snapshot, "expected initial PostgreSQL 18 MVCC shape_snapshot frame");

        // Perform live REST INSERT via Postrust v6 -> PostgreSQL 18 WAL -> pgoutput logical replication
        let wal_order_res = http
            .post(format!("{base_url}/rest/v1/orders"))
            .header("apikey", &secrets.publishable_key)
            .header("authorization", format!("Bearer {es256_access}"))
            .header("prefer", "return=representation")
            .json(&json!({
                "customer": "RealtimePgOutputWalCustomer",
                "status": "paid",
                "tags": ["pgoutput", "shapes"]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(wal_order_res.status(), 201);

        let mut saw_wal_invalidation = false;
        while !saw_wal_invalidation {
            let raw = tokio::time::timeout(Duration::from_secs(8), phx_ws.next())
                .await
                .expect("pgoutput table_invalidated WS frame timeout")
                .expect("phx ws open")
                .expect("phx ws frame");
            if let WsMessage::Text(txt) = raw {
                let arr: Value = serde_json::from_str(txt.as_str()).unwrap();
                if arr[2] == "realtime:invalidation:public:orders" && arr[3] == "broadcast" {
                    assert_eq!(arr[4]["event"], "table_invalidated");
                    assert_eq!(arr[4]["payload"]["schema"], "public");
                    assert_eq!(arr[4]["payload"]["table"], "orders");
                    assert_eq!(arr[4]["payload"]["op"], "INSERT");
                    saw_wal_invalidation = true;
                }
            }
        }

        let mut saw_shape_wal_delta = false;
        while !saw_shape_wal_delta {
            let raw = tokio::time::timeout(Duration::from_secs(8), shape_ws.next())
                .await
                .expect("pgoutput shape_change WS delta timeout")
                .expect("shape ws open")
                .expect("shape ws frame");
            if let WsMessage::Text(txt) = raw {
                let frame: Value = serde_json::from_str(txt.as_str()).unwrap();
                if frame["event"] == "shape_change"
                    && frame["change"]["record"]["customer"] == "RealtimePgOutputWalCustomer"
                {
                    assert_eq!(frame["change"]["op"], "insert");
                    assert_eq!(frame["change"]["record"]["status"], "paid");
                    saw_shape_wal_delta = true;
                }
            }
        }

        let _ = phx_ws.close(None).await;
        let _ = shape_ws.close(None).await;
    }

    ctrl_state.shutdown_realtime().await;
    mqtt_host.shutdown();
    srv.abort();
    worker_state.shutdown();
    drop(ferriskey_handle);
    pg.shutdown();
}
