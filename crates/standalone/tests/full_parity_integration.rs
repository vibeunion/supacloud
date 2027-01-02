#![forbid(unsafe_code)]

use base64::Engine as _;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use hmac::{Hmac, Mac};
use image::{DynamicImage, GenericImageView, ImageFormat, Rgba, RgbaImage};
use parking_lot::RwLock;
use rumqttc::v5::mqttbytes::v5::{Packet, PublishProperties};
use rumqttc::v5::mqttbytes::QoS;
use rumqttc::v5::{AsyncClient, Event, MqttOptions};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Cursor, Write};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use supacloud_realtime_gateway::ChannelHub;
use supacloud_standalone::bg_tasks::BackgroundTaskEngine;
use supacloud_standalone::dataplane_ext::DataplaneExtState;
use supacloud_standalone::dev_auth::{build_dev_auth_router, DevAuthState};
use supacloud_standalone::mqtt_plane::MqttPlaneState;
use supacloud_standalone::pg_engine::{
    apply_forward_migrations, check_rls_completion_with_options, discover_postgres_install_dir,
    generate_typescript_database_types, start_or_connect_postgres,
};
use supacloud_standalone::project_state::{
    ensure_project_secrets, mint_project_keys, resolve_project_paths,
};
use supacloud_standalone::rest_plane::{reload_rest_catalog, RestCatalogCache, RestPlaneState};
use supacloud_standalone::router::{build_unified_standalone_router_full, StandaloneControlState};
use supacloud_standalone::storage_local::LocalStorageState;
use supacloud_standalone::worker_host::WorkerHostState;
use supacloud_standalone::STANDALONE_VERSION;

type HmacSha256 = Hmac<Sha256>;

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac key");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

#[allow(clippy::too_many_arguments)]
fn sign_s3_sigv4(
    access_key: &str,
    secret_key: &str,
    region: &str,
    amz_date: &str,
    method: &str,
    host: &str,
    path: &str,
    canonical_query: &str,
    payload: &[u8],
) -> (String, String) {
    let date = &amz_date[..8];
    let payload_hash = hex::encode(Sha256::digest(payload));
    let canonical_headers =
        format!("host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n");
    let signed_headers = "host;x-amz-content-sha256;x-amz-date";
    let canonical_req = format!(
        "{method}\n{path}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );
    let scope = format!("{date}/{region}/s3/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        hex::encode(Sha256::digest(canonical_req.as_bytes()))
    );
    let k_date = hmac_sha256(format!("AWS4{secret_key}").as_bytes(), date.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));
    let auth_header = format!(
        "AWS4-HMAC-SHA256 Credential={access_key}/{scope}, SignedHeaders={signed_headers}, Signature={signature}"
    );
    (auth_header, payload_hash)
}

fn png_crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

fn build_minimal_display_p3_icc() -> Vec<u8> {
    fn xyz_tag(x: i32, y: i32, z: i32) -> Vec<u8> {
        let mut v = Vec::with_capacity(20);
        v.extend_from_slice(b"XYZ ");
        v.extend_from_slice(&[0u8; 4]);
        v.extend_from_slice(&x.to_be_bytes());
        v.extend_from_slice(&y.to_be_bytes());
        v.extend_from_slice(&z.to_be_bytes());
        v
    }
    fn gamma_curv_tag(gamma_u8_8: u16) -> Vec<u8> {
        let mut v = Vec::with_capacity(16);
        v.extend_from_slice(b"curv");
        v.extend_from_slice(&[0u8; 4]);
        v.extend_from_slice(&1u32.to_be_bytes());
        v.extend_from_slice(&gamma_u8_8.to_be_bytes());
        v.extend_from_slice(&[0u8; 2]);
        v
    }
    let text = b"Display P3\0";
    let mut desc = Vec::new();
    desc.extend_from_slice(b"desc");
    desc.extend_from_slice(&[0u8; 4]);
    desc.extend_from_slice(&(text.len() as u32).to_be_bytes());
    desc.extend_from_slice(text);
    desc.extend_from_slice(&[0u8; 4]); // unicode lang
    desc.extend_from_slice(&0u32.to_be_bytes()); // unicode count
    desc.extend_from_slice(&[0u8; 2]); // scriptcode
    desc.push(0); // mac count
    desc.extend_from_slice(&[0u8; 67]); // mac name padded

    // D50-adapted Display P3 XYZ primaries
    let wtpt = xyz_tag(0x0000_F6D6, 0x0001_0000, 0x0000_D32D);
    let r_xyz = xyz_tag(0x0000_839A, 0x0000_3E6F, 0x0000_0000);
    let g_xyz = xyz_tag(0x0000_4AC9, 0x0000_B0EC, 0x0000_0B34);
    let b_xyz = xyz_tag(0x0000_2872, 0x0000_10A5, 0x0000_C7F9);
    let trc = gamma_curv_tag(0x0233);

    let tags: [(&[u8; 4], Vec<u8>); 8] = [
        (b"desc", desc),
        (b"wtpt", wtpt),
        (b"rXYZ", r_xyz),
        (b"gXYZ", g_xyz),
        (b"bXYZ", b_xyz),
        (b"rTRC", trc.clone()),
        (b"gTRC", trc.clone()),
        (b"bTRC", trc),
    ];

    let table_offset = 128usize;
    let mut offset = table_offset + 4 + tags.len() * 12;
    let mut tag_table = Vec::new();
    tag_table.extend_from_slice(&(tags.len() as u32).to_be_bytes());
    let mut tag_data = Vec::new();
    for (sig, mut bytes) in tags {
        let len = bytes.len();
        let pad = (4 - (len % 4)) % 4;
        bytes.resize(len + pad, 0);
        tag_table.extend_from_slice(sig);
        tag_table.extend_from_slice(&(offset as u32).to_be_bytes());
        tag_table.extend_from_slice(&(len as u32).to_be_bytes());
        offset += bytes.len();
        tag_data.extend_from_slice(&bytes);
    }

    let total_len = offset;
    let mut icc = vec![0u8; 128];
    icc[0..4].copy_from_slice(&(total_len as u32).to_be_bytes());
    icc[8..12].copy_from_slice(&0x0210_0000u32.to_be_bytes()); // v2.1.0
    icc[12..16].copy_from_slice(b"mntr");
    icc[16..20].copy_from_slice(b"RGB ");
    icc[20..24].copy_from_slice(b"XYZ ");
    icc[36..40].copy_from_slice(b"acsp");
    icc[68..72].copy_from_slice(&0x0000_F6D6u32.to_be_bytes());
    icc[72..76].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    icc[76..80].copy_from_slice(&0x0000_D32Du32.to_be_bytes());
    icc.extend_from_slice(&tag_table);
    icc.extend_from_slice(&tag_data);
    icc
}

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

fn make_display_p3_png(width: u32, height: u32) -> Vec<u8> {
    let base_png = make_test_png(width, height);
    let icc_bytes = build_minimal_display_p3_icc();
    let mut iccp_payload = b"Display P3\0\0".to_vec();
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
    enc.write_all(&icc_bytes).unwrap();
    iccp_payload.extend_from_slice(&enc.finish().unwrap());

    let mut chunk_with_type = Vec::with_capacity(4 + iccp_payload.len());
    chunk_with_type.extend_from_slice(b"iCCP");
    chunk_with_type.extend_from_slice(&iccp_payload);
    let crc = png_crc32(&chunk_with_type);

    // Insert iCCP immediately after PNG signature (8) + IHDR chunk (4+4+13+4 = 25) = offset 33.
    let mut out = Vec::with_capacity(base_png.len() + 12 + iccp_payload.len());
    out.extend_from_slice(&base_png[..33]);
    out.extend_from_slice(&(iccp_payload.len() as u32).to_be_bytes());
    out.extend_from_slice(&chunk_with_type);
    out.extend_from_slice(&crc.to_be_bytes());
    out.extend_from_slice(&base_png[33..]);
    out
}

fn minimal_one_page_pdf() -> &'static [u8] {
    b"%PDF-1.4\n\
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n\
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n\
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] /Contents 4 0 R >> endobj\n\
4 0 obj << /Length 26 >> stream\n0.9 0.1 0.1 rg 0 0 72 72 re f\nendstream endobj\n\
xref\n0 5\n\
0000000000 65535 f \n\
0000000009 00000 n \n\
0000000058 00000 n \n\
0000000115 00000 n \n\
0000000196 00000 n \n\
trailer << /Size 5 /Root 1 0 R >>\n\
startxref\n271\n%%EOF\n"
}

fn build_pkce_s256_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

#[tokio::test]
async fn full_parity_standalone_end_to_end_ultimate_stack() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let paths = resolve_project_paths(tmp.path(), None, None, None);

    if discover_postgres_install_dir(None, None, &paths.cache_dir).is_none()
        && std::env::var("DATABASE_URL").is_err()
    {
        assert!(
            std::env::var("SUPACLOUD_REQUIRE_PG_PARITY_TEST").is_err(),
            "PostgreSQL 18/19+ must be installed when SUPACLOUD_REQUIRE_PG_PARITY_TEST is set"
        );
        eprintln!(
            "skipping full_parity_integration: PostgreSQL 18/19+ not installed and DATABASE_URL unset"
        );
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
            id UUID PRIMARY KEY DEFAULT uuidv7(),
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

        CREATE TABLE public.cron_hits (
            id BIGSERIAL PRIMARY KEY,
            hit_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        ALTER TABLE public.cron_hits ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.cron_hits FORCE ROW LEVEL SECURITY;
        CREATE POLICY cron_hits_all ON public.cron_hits FOR ALL USING (true) WITH CHECK (true);
        GRANT ALL ON public.cron_hits TO service_role;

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

    let base_secrets = ensure_project_secrets(&paths).unwrap();
    let (anon_key, service_role_key) = mint_project_keys(&base_secrets).unwrap();

    let mut pg = start_or_connect_postgres(None, &paths.data_dir, None, None, &paths.cache_dir)
        .await
        .expect("boot embedded UDS PostgreSQL");

    let pg_ver_num: i32 = pg
        .pool
        .get()
        .await
        .unwrap()
        .query_one("SELECT current_setting('server_version_num')::int", &[])
        .await
        .unwrap()
        .get(0);
    assert!(
        pg_ver_num >= 180_000,
        "expected PostgreSQL 18/19+, got server_version_num={pg_ver_num}"
    );
    let vector_avail: bool = pg
        .pool
        .get()
        .await
        .unwrap()
        .query_one(
            "SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector')",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    let has_vector: bool = pg
        .pool
        .get()
        .await
        .unwrap()
        .query_one(
            "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    if vector_avail || std::env::var("SUPACLOUD_REQUIRE_PG_PARITY_TEST").is_ok() {
        assert!(
            has_vector,
            "expected pgvector extension to be enabled when available on PG 18/19+"
        );
    }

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

    let ts_types = generate_typescript_database_types(&pg.pool, &["public".to_owned()])
        .await
        .expect("generate ts types");
    assert!(ts_types.contains("orders:"));
    assert!(ts_types.contains("order_summary:"));
    assert!(ts_types.contains("order_status: \"open\" | \"active\" | \"paid\" | \"cancelled\";"));
    assert!(ts_types.contains("test_pgmq_roundtrip:"));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let host_header = format!("127.0.0.1:{port}");
    let base_url = format!("http://{host_header}");

    let schemas = vec![
        "public".to_owned(),
        "storage".to_owned(),
        "pgmq_public".to_owned(),
    ];
    let catalog = RwLock::new(RestCatalogCache::default());
    reload_rest_catalog(&pg.pool, &schemas, &catalog)
        .await
        .unwrap();

    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap();

    let auth_state = Arc::new(DevAuthState::new(
        pg.pool.clone(),
        base_secrets.clone(),
        None,
        None,
        http.clone(),
    ));
    let secrets = base_secrets
        .clone()
        .with_jwks_store(auth_state.jwks_store.clone());

    let rest_state = Arc::new(RestPlaneState {
        pool: pg.pool.clone(),
        jwt_secret: secrets.jwt_secret.clone(),
        secrets: secrets.clone(),
        exposed_schemas: schemas,
        catalog,
        postrust: None,
        jwks_store: Some(auth_state.jwks_store.clone()),
        http: http.clone(),
    });
    let storage_state = Arc::new(
        LocalStorageState::new(pg.pool.clone(), secrets.clone(), paths.storage_dir.clone())
            .with_jwks_store(auth_state.jwks_store.clone()),
    );
    let dataplane_ext = Arc::new(
        DataplaneExtState::initialize(secrets.clone(), &paths.state_dir, storage_state.clone())
            .await
            .expect("init dataplane ext"),
    );
    let mqtt_state = Arc::new(MqttPlaneState::new(
        pg.pool.clone(),
        secrets.clone(),
        http.clone(),
    ));
    let mqtt_port = mqtt_state
        .start_builtin_broker("127.0.0.1", 0)
        .await
        .expect("start builtin MQTT 5.0 broker");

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
        .with_jwks_store(auth_state.jwks_store.clone())
        .with_background_engine(bg_engine.clone()),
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
        engine_policy: "mainline-first",
        postrust_source: "builtin-fallback",
        ferriskey_source: "builtin-fallback",
        app_delivery_tier: None,
        mqtt_port: Some(mqtt_port),
        mqtt_mode: mqtt_state.mode_label(),
    });

    let app = build_unified_standalone_router_full(
        ctrl_state,
        auth_state.clone(),
        storage_state,
        None,
        Some(dataplane_ext),
        Some(mqtt_state),
    );
    let srv = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    // -----------------------------------------------------------------------
    // 1. Legacy OTP + User update + sb_secret_* Admin list
    // -----------------------------------------------------------------------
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
    let put_user: Value = http
        .put(format!("{base_url}/auth/v1/user"))
        .bearer_auth(user_jwt)
        .json(&json!({ "data": { "dept": "FA" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(put_user["user_metadata"]["dept"], "FA");
    assert_eq!(
        http.get(format!("{base_url}/auth/v1/admin/users"))
            .header("apikey", &secrets.secret_key)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    // -----------------------------------------------------------------------
    // 2. Multi-Realm OIDC Discovery + PKCE S256 + ES256/Refresh/Realm Guards + WeChat
    // -----------------------------------------------------------------------
    let realm = &secrets.project_ref;
    let disc: Value = http
        .get(format!(
            "{base_url}/realms/{realm}/.well-known/openid-configuration"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(disc["token_endpoint"]
        .as_str()
        .unwrap()
        .ends_with(&format!("/realms/{realm}/protocol/openid-connect/token")));

    let verifier = "pkce-verifier-0123456789abcdef0123456789abcdef";
    let challenge = build_pkce_s256_challenge(verifier);
    let auth_resp = http
        .get(format!(
            "{base_url}/realms/{realm}/protocol/openid-connect/auth?response_type=code&client_id=supacloud-lite&redirect_uri=http%3A%2F%2F127.0.0.1%2Fcb&code_challenge={challenge}&code_challenge_method=S256&login_hint=oidc%40example.invalid"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(auth_resp.status(), 302);
    let loc = auth_resp
        .headers()
        .get("location")
        .unwrap()
        .to_str()
        .unwrap();
    let parsed_loc = url::Url::parse(loc).unwrap();
    let code = parsed_loc
        .query_pairs()
        .find(|(k, _)| k == "code")
        .map(|(_, v)| v.into_owned())
        .expect("pkce code");

    let tok_res: Value = http
        .post(format!(
            "{base_url}/realms/{realm}/protocol/openid-connect/token"
        ))
        .form(&[
            ("grant_type", "authorization_code"),
            ("client_id", "supacloud-lite"),
            ("redirect_uri", "http://127.0.0.1/cb"),
            ("code", &code),
            ("code_verifier", verifier),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let es256_access = tok_res["access_token"]
        .as_str()
        .expect("es256 access_token");
    let es256_refresh = tok_res["refresh_token"]
        .as_str()
        .expect("es256 refresh_token");
    assert!(tok_res["id_token"].as_str().is_some());

    let userinfo: Value = http
        .get(format!(
            "{base_url}/realms/{realm}/protocol/openid-connect/userinfo"
        ))
        .bearer_auth(es256_access)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(userinfo["sub"].as_str().is_some());

    // ES256 access token accepted on REST & Storage; refresh token rejected (401); cross-realm rejected (401)
    assert_eq!(
        http.get(format!("{base_url}/rest/v1/orders"))
            .bearer_auth(es256_access)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        http.get(format!("{base_url}/storage/v1/bucket"))
            .bearer_auth(es256_access)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        http.get(format!("{base_url}/rest/v1/orders"))
            .bearer_auth(es256_refresh)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let wrong_realm_jwt = auth_state
        .oidc_signer
        .sign_es256_token(&json!({
            "iss": format!("{base_url}/realms/other-tenant"),
            "sub": uuid::Uuid::new_v4().to_string(),
            "role": "authenticated",
            "typ": "Bearer",
            "iat": now,
            "exp": now + 600,
        }))
        .unwrap();
    assert_eq!(
        http.get(format!("{base_url}/rest/v1/orders"))
            .bearer_auth(&wrong_realm_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );

    // WeChat miniprogram login returns ES256 session
    let wx_res: Value = http
        .post(format!("{base_url}/auth/v1/wechat/miniprogram"))
        .json(&json!({ "code": "wx-demo-code-123", "nickname": "MiniUser" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(wx_res["access_token"].as_str().is_some());

    // --strict-oidc returns 410 UPGRADE_TO_OIDC_PKCE on /auth/v1/signup
    let strict_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let strict_addr = strict_listener.local_addr().unwrap();
    let strict_auth_state = Arc::new(
        DevAuthState::new(
            pg.pool.clone(),
            base_secrets.clone(),
            None,
            None,
            http.clone(),
        )
        .with_strict_oidc(true),
    );
    let strict_app = build_dev_auth_router(strict_auth_state);
    let strict_srv = tokio::spawn(async move {
        let _ = axum::serve(strict_listener, strict_app).await;
    });
    let strict_signup = http
        .post(format!("http://{strict_addr}/auth/v1/signup"))
        .json(&json!({ "email": "old@example.invalid", "password": "pw" }))
        .send()
        .await
        .unwrap();
    assert_eq!(strict_signup.status(), 410);
    let strict_body: Value = strict_signup.json().await.unwrap();
    assert_eq!(strict_body["code"], "UPGRADE_TO_OIDC_PKCE");
    strict_srv.abort();

    // -----------------------------------------------------------------------
    // 3. REST CRUD, Causal WAL LSN Fence & CORS
    // -----------------------------------------------------------------------
    let preflight = http
        .request(
            reqwest::Method::OPTIONS,
            format!("{base_url}/rest/v1/orders"),
        )
        .header("origin", "http://localhost:3000")
        .header("access-control-request-method", "GET")
        .header("access-control-request-headers", "x-supacloud-min-lsn")
        .send()
        .await
        .unwrap();
    let allow_hdrs = preflight
        .headers()
        .get("access-control-allow-headers")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    assert!(
        allow_hdrs.contains("x-supacloud-min-lsn"),
        "missing x-supacloud-min-lsn in CORS allow headers: {allow_hdrs}"
    );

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

    assert_eq!(
        http.post(format!("{base_url}/rest/v1/order_items"))
            .header("apikey", &secrets.publishable_key)
            .json(&json!([
                { "order_id": order_id, "sku": "CAK45A", "qty": 10 },
                { "order_id": order_id, "sku": "CAK55H", "qty": 5 }
            ]))
            .send()
            .await
            .unwrap()
            .status(),
        201
    );

    let causal_ok = http
        .get(format!("{base_url}/rest/v1/orders?select=id,customer,order_items(sku,qty)&tags=cs.[\"tantalum\"]"))
        .header("apikey", &secrets.publishable_key)
        .header("origin", "http://localhost:3000")
        .header("prefer", "count=exact")
        .header("x-supacloud-min-lsn", "0/0")
        .send()
        .await
        .unwrap();
    assert_eq!(causal_ok.status(), 200);
    let expose_hdrs = causal_ok
        .headers()
        .get("access-control-expose-headers")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    assert!(
        expose_hdrs.contains("x-supacloud-min-lsn")
            && expose_hdrs.contains("x-supacloud-lsn")
            && expose_hdrs.contains("x-supacloud-db-route"),
        "missing causal headers in CORS expose headers: {expose_hdrs}"
    );
    assert_eq!(
        causal_ok.headers().get("x-supacloud-db-route").unwrap(),
        "primary"
    );
    assert!(causal_ok.headers().get("x-supacloud-lsn").is_some());
    assert_eq!(causal_ok.headers().get("content-range").unwrap(), "0-0/1");
    let embedded_json: Value = causal_ok.json().await.unwrap();
    assert_eq!(embedded_json[0]["order_items"].as_array().unwrap().len(), 2);

    let causal_bad = http
        .get(format!("{base_url}/rest/v1/orders"))
        .header("apikey", &secrets.publishable_key)
        .header("x-supacloud-min-lsn", "bogus")
        .send()
        .await
        .unwrap();
    assert_eq!(causal_bad.status(), 400);
    let causal_bad_json: Value = causal_bad.json().await.unwrap();
    assert_eq!(causal_bad_json["code"], "INVALID_MIN_LSN");

    // -----------------------------------------------------------------------
    // 4. pgmq_public Full Lifecycle + cron.schedule Compat
    // -----------------------------------------------------------------------
    let pgmq_legacy: Value = http
        .post(format!("{base_url}/rest/v1/rpc/test_pgmq_roundtrip"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "q_name": "ocr_jobs", "payload": { "doc": "GJB-9001" } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pgmq_legacy["message"]["doc"], "GJB-9001");

    let cq = http
        .post(format!("{base_url}/rest/v1/rpc/create_queue"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "parity_q" }))
        .send()
        .await
        .unwrap();
    assert_eq!(cq.status(), 200);

    let sb: Value = http
        .post(format!("{base_url}/rest/v1/rpc/send_batch"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({
            "queue_name": "parity_q",
            "messages": [{ "k": 1 }, { "k": 2 }],
            "sleep_seconds": 0
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sb.as_array().unwrap().len(), 2);

    let idem1: Value = http
        .post(format!("{base_url}/rest/v1/rpc/send_idempotent"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({
            "queue_name": "parity_q",
            "message": { "job": "dedupe" },
            "p_job_key": "job-dedupe-1",
            "sleep_seconds": 0
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let idem2: Value = http
        .post(format!("{base_url}/rest/v1/rpc/send_idempotent"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({
            "queue_name": "parity_q",
            "message": { "job": "dedupe" },
            "p_job_key": "job-dedupe-1",
            "sleep_seconds": 0
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(idem1[0]["created"], true);
    assert_eq!(idem2[0]["created"], false);
    assert_eq!(idem1[0]["msg_id"], idem2[0]["msg_id"]);

    let read_msgs: Value = http
        .post(format!("{base_url}/rest/v1/rpc/read"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "parity_q", "sleep_seconds": 30, "n": 5 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(read_msgs.as_array().unwrap().len(), 3);
    let first_id: i64 = read_msgs[0]["msg_id"].as_str().unwrap().parse().unwrap();

    let vt_res: Value = http
        .post(format!("{base_url}/rest/v1/rpc/set_vt"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "parity_q", "message_id": first_id, "vt": 0 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(vt_res.as_array().unwrap().len(), 1);

    let pop_res: Value = http
        .post(format!("{base_url}/rest/v1/rpc/pop"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "parity_q" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pop_res.as_array().unwrap().len(), 1);

    let metrics_res: Value = http
        .post(format!("{base_url}/rest/v1/rpc/metrics"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "parity_q" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(metrics_res[0]["queue_name"], "parity_q");

    let purge_res: Value = http
        .post(format!("{base_url}/rest/v1/rpc/purge_queue"))
        .header("apikey", &secrets.secret_key)
        .header("content-profile", "pgmq_public")
        .json(&json!({ "queue_name": "parity_q" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(purge_res.as_i64().unwrap(), 2);

    // pg_cron compat schedule + execution via evaluate_pg_cron_jobs
    pg.pool
        .get()
        .await
        .unwrap()
        .batch_execute(
            "SELECT cron.schedule('hit_every_min', '* * * * *', 'INSERT INTO public.cron_hits DEFAULT VALUES');",
        )
        .await
        .unwrap();
    let cron_ran = bg_engine.evaluate_pg_cron_jobs(1_767_312_000_000).await;
    assert_eq!(cron_ran, 1);
    let cron_row = pg
        .pool
        .get()
        .await
        .unwrap()
        .query_one(
            "SELECT status FROM cron.job_run_details ORDER BY runid DESC LIMIT 1",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(cron_row.get::<_, String>(0), "succeeded");

    // -----------------------------------------------------------------------
    // 5. Storage Bucket + TUS + image-core (WebP/JPEG/AVIF/ICC Display-P3/PDF) + Signed URL
    // -----------------------------------------------------------------------
    assert_eq!(
        http.post(format!("{base_url}/storage/v1/bucket"))
            .header("apikey", &secrets.secret_key)
            .json(&json!({ "id": "posters", "name": "posters", "public": true }))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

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
    let tus_loc = tus_init
        .headers()
        .get("location")
        .unwrap()
        .to_str()
        .unwrap();
    let tus_url = if tus_loc.starts_with("http") {
        tus_loc.to_owned()
    } else {
        format!("{base_url}{tus_loc}")
    };
    let mid = png_bytes.len() / 2;
    assert_eq!(
        http.patch(&tus_url)
            .header("tus-resumable", "1.0.0")
            .header("upload-offset", "0")
            .header("content-type", "application/offset+octet-stream")
            .body(png_bytes[..mid].to_vec())
            .send()
            .await
            .unwrap()
            .status(),
        204
    );
    assert_eq!(
        http.patch(&tus_url)
            .header("tus-resumable", "1.0.0")
            .header("upload-offset", mid.to_string())
            .header("content-type", "application/offset+octet-stream")
            .body(png_bytes[mid..].to_vec())
            .send()
            .await
            .unwrap()
            .status(),
        204
    );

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

    let webp_res = http
        .get(format!(
            "{base_url}/storage/v1/render/image/public/posters/gallery/hero.png?width=16&height=16&resize=contain&format=webp"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(webp_res.status(), 200);
    assert_eq!(
        webp_res.headers().get("content-type").unwrap(),
        "image/webp"
    );
    let decoded_webp = image::load_from_memory(&webp_res.bytes().await.unwrap()).unwrap();
    assert_eq!(decoded_webp.dimensions(), (16, 8));

    // Upload Display-P3 PNG and minimal PDF -> verify AVIF + ICC header + PDF preview
    let p3_png = make_display_p3_png(24, 16);
    assert_eq!(
        http.post(format!(
            "{base_url}/storage/v1/object/posters/gallery/p3.png"
        ))
        .header("apikey", &secrets.secret_key)
        .header("content-type", "image/png")
        .body(p3_png)
        .send()
        .await
        .unwrap()
        .status(),
        200
    );
    let avif_res = http
        .get(format!(
            "{base_url}/storage/v1/render/image/public/posters/gallery/p3.png?width=16&height=16&format=avif"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(avif_res.status(), 200);
    assert_eq!(
        avif_res.headers().get("content-type").unwrap(),
        "image/avif"
    );
    assert_eq!(
        avif_res
            .headers()
            .get("x-supacloud-source-colorspace")
            .and_then(|v| v.to_str().ok()),
        Some("display-p3")
    );
    let avif_bytes = avif_res.bytes().await.unwrap();
    assert!(
        avif_bytes.len() >= 12 && &avif_bytes[4..12] == b"ftypavif",
        "expected ISOBMFF ftypavif magic header"
    );

    assert_eq!(
        http.post(format!("{base_url}/storage/v1/object/posters/docs/one.pdf"))
            .header("apikey", &secrets.secret_key)
            .header("content-type", "application/pdf")
            .body(minimal_one_page_pdf().to_vec())
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let pdf_res = http
        .get(format!(
            "{base_url}/storage/v1/render/pdf/public/posters/docs/one.pdf?page=1&dpi=72&width=32&height=32&format=webp"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(pdf_res.status(), 200);
    assert_eq!(pdf_res.headers().get("content-type").unwrap(), "image/webp");
    assert_eq!(
        pdf_res
            .headers()
            .get("x-supacloud-pdf-pages")
            .and_then(|v| v.to_str().ok()),
        Some("1")
    );

    // -----------------------------------------------------------------------
    // 6. AWS S3 SigV4 Roundtrip (PutObject -> ListObjectsV2 -> GetObject + Range)
    // -----------------------------------------------------------------------
    let s3_ak = format!("s3_{}", secrets.project_ref);
    let s3_sk = secrets.secret_key.as_str();
    let s3_payload = b"hello-sigv4-object".to_vec();
    let s3_path = "/storage/v1/s3/posters/s3/hello.txt";
    let amz_date = "20270102T010000Z";
    let (put_auth, put_hash) = sign_s3_sigv4(
        &s3_ak,
        s3_sk,
        "local",
        amz_date,
        "PUT",
        &host_header,
        s3_path,
        "",
        &s3_payload,
    );
    assert_eq!(
        http.put(format!("{base_url}{s3_path}"))
            .header("authorization", put_auth)
            .header("x-amz-date", amz_date)
            .header("x-amz-content-sha256", put_hash)
            .header("content-type", "text/plain")
            .body(s3_payload.clone())
            .send()
            .await
            .unwrap()
            .status(),
        200
    );

    let (list_auth, list_hash) = sign_s3_sigv4(
        &s3_ak,
        s3_sk,
        "local",
        amz_date,
        "GET",
        &host_header,
        "/storage/v1/s3/posters",
        "list-type=2&prefix=s3%2F",
        &[],
    );
    let list_xml = http
        .get(format!(
            "{base_url}/storage/v1/s3/posters?list-type=2&prefix=s3%2F"
        ))
        .header("authorization", list_auth)
        .header("x-amz-date", amz_date)
        .header("x-amz-content-sha256", list_hash)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(
        list_xml.contains("<Key>s3/hello.txt</Key>"),
        "list_xml={list_xml}"
    );

    let (get_auth, get_hash) = sign_s3_sigv4(
        &s3_ak,
        s3_sk,
        "local",
        amz_date,
        "GET",
        &host_header,
        s3_path,
        "",
        &[],
    );
    let get_resp = http
        .get(format!("{base_url}{s3_path}"))
        .header("authorization", get_auth.clone())
        .header("x-amz-date", amz_date)
        .header("x-amz-content-sha256", get_hash.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(get_resp.status(), 200);
    assert_eq!(
        get_resp.bytes().await.unwrap().as_ref(),
        s3_payload.as_slice()
    );

    let s3_range = http
        .get(format!("{base_url}{s3_path}"))
        .header("authorization", get_auth)
        .header("x-amz-date", amz_date)
        .header("x-amz-content-sha256", get_hash)
        .header("range", "bytes=0-4")
        .send()
        .await
        .unwrap();
    assert_eq!(s3_range.status(), 206);
    assert_eq!(s3_range.bytes().await.unwrap().as_ref(), b"hello");

    // -----------------------------------------------------------------------
    // 7. pgredis Distributed Fencing Locks + Rate Limit + AI Gateway
    // -----------------------------------------------------------------------
    let lock1: Value = http
        .post(format!("{base_url}/v1/projects/{realm}/locks/acquire"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "key": "job-lock-1", "owner": "worker-a", "ttl_ms": 5000 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(lock1["acquired"], true);
    let tok1 = lock1["fencing_token"].as_u64().expect("fencing_token 1");

    let renew: Value = http
        .post(format!("{base_url}/v1/projects/{realm}/locks/renew"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "key": "job-lock-1", "owner": "worker-a", "ttl_ms": 5000 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(renew["acquired"], true);
    assert_eq!(renew["fencing_token"].as_u64(), Some(tok1));

    assert_eq!(
        http.post(format!("{base_url}/v1/projects/{realm}/locks/release"))
            .header("apikey", &secrets.secret_key)
            .json(&json!({ "key": "job-lock-1", "owner": "worker-a" }))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let lock2: Value = http
        .post(format!("{base_url}/v1/projects/{realm}/locks/acquire"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "key": "job-lock-1", "owner": "worker-b", "ttl_ms": 5000 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(lock2["acquired"], true);
    let tok2 = lock2["fencing_token"].as_u64().expect("fencing_token 2");
    assert!(
        tok2 > tok1,
        "fencing_token must be monotonic: {tok2} > {tok1}"
    );

    let rl: Value = http
        .post(format!("{base_url}/v1/projects/{realm}/ratelimit"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "op": "fixed_window_hit", "key": "rl:u1", "limit": 5, "windowMs": 60000 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rl["allowed"], true);

    let ai_upsert = http
        .post(format!("{base_url}/internal/v1/projects/{realm}/ai/config"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({
            "enabled": true,
            "rate_limit_rpm": 120,
            "upstreams": [{
                "id": "demo-openai",
                "provider": "openai",
                "base_url": "https://api.openai.example/v1",
                "api_key": "sk-dummy-test-key"
            }],
            "routes": [{
                "id": "r1",
                "pattern": "gpt-4o-mini",
                "upstream_ids": ["demo-openai"]
            }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ai_upsert.status(), 200);
    let ai_view: Value = http
        .get(format!("{base_url}/internal/v1/projects/{realm}/ai/config"))
        .header("apikey", &secrets.secret_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ai_view["routeCount"], 1);
    assert_eq!(ai_view["upstreamCount"], 1);
    assert!(!ai_view.to_string().contains("sk-dummy-test-key"));
    let ai_models: Value = http
        .get(format!("{base_url}/ai/v1/projects/{realm}/models"))
        .header("apikey", &secrets.secret_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ai_models["data"][0]["id"], "gpt-4o-mini");

    // -----------------------------------------------------------------------
    // 8. IoT MQTT 5.0 Live TCP Loop (Uplink -> PGMQ -> Receipt + Downlink)
    // -----------------------------------------------------------------------
    let mut mqtt_opts = MqttOptions::new("iot-device-1", "127.0.0.1", mqtt_port);
    mqtt_opts.set_credentials(format!("proj:{realm}"), &secrets.publishable_key);
    mqtt_opts.set_keep_alive(Duration::from_secs(10));
    let (mqtt_client, mut eventloop) = AsyncClient::new(mqtt_opts, 16);

    let (receipt_tx, receipt_rx) = tokio::sync::oneshot::channel::<Value>();
    let (cmd_tx, cmd_rx) = tokio::sync::oneshot::channel::<String>();
    let receipt_topic_prefix = format!("tenants/{realm}/receipts/iot_events/iot-ev-1");
    let cmd_topic = format!("tenants/{realm}/commands/dev-1");
    let receipt_match = receipt_topic_prefix.clone();
    let cmd_match = cmd_topic.clone();

    let ev_task = tokio::spawn(async move {
        let mut r_tx = Some(receipt_tx);
        let mut c_tx = Some(cmd_tx);
        loop {
            match eventloop.poll().await {
                Ok(Event::Incoming(Packet::Publish(p))) => {
                    let topic = String::from_utf8_lossy(&p.topic).into_owned();
                    let body = String::from_utf8_lossy(&p.payload).into_owned();
                    if topic == receipt_match {
                        if let Some(tx) = r_tx.take() {
                            let val: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                            let _ = tx.send(val);
                        }
                    } else if topic == cmd_match {
                        if let Some(tx) = c_tx.take() {
                            let _ = tx.send(body);
                        }
                    }
                    if r_tx.is_none() && c_tx.is_none() {
                        break;
                    }
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
    });

    mqtt_client
        .subscribe(format!("tenants/{realm}/receipts/#"), QoS::AtLeastOnce)
        .await
        .unwrap();
    mqtt_client
        .subscribe(format!("tenants/{realm}/commands/#"), QoS::AtLeastOnce)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;

    let props = PublishProperties {
        user_properties: vec![("job_key".to_owned(), "iot-ev-1".to_owned())],
        ..Default::default()
    };
    mqtt_client
        .publish_with_properties(
            format!("tenants/{realm}/queues/iot_events"),
            QoS::AtLeastOnce,
            false,
            r#"{"temp_c":42.5}"#.as_bytes().to_vec(),
            props,
        )
        .await
        .unwrap();

    let receipt = tokio::time::timeout(Duration::from_secs(5), receipt_rx)
        .await
        .expect("mqtt receipt timeout")
        .expect("mqtt receipt recv");
    assert_eq!(receipt["queued"], true);
    assert_eq!(receipt["job_key"], "iot-ev-1");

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
    assert_eq!(iot_msgs[0]["message"]["data"]["temp_c"], 42.5);

    let dl_res = http
        .post(format!("{base_url}/v1/projects/{realm}/mqtt/publish"))
        .header("apikey", &secrets.secret_key)
        .json(&json!({ "topic": cmd_topic, "payload": "reboot" }))
        .send()
        .await
        .unwrap();
    assert_eq!(dl_res.status(), 200);
    let cmd_payload = tokio::time::timeout(Duration::from_secs(5), cmd_rx)
        .await
        .expect("mqtt downlink timeout")
        .expect("mqtt downlink recv");
    assert_eq!(cmd_payload, "reboot");
    let _ = mqtt_client.disconnect().await;
    ev_task.abort();

    // -----------------------------------------------------------------------
    // 9. Async Background Function Queue (`202 Accepted` + Idempotency-Key)
    // -----------------------------------------------------------------------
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

    srv.abort();
    worker_state.shutdown();
    pg.shutdown();
}
