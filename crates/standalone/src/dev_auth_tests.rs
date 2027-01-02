use super::*;
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};

fn make_test_auth_state() -> Arc<DevAuthState> {
    let mut cfg = deadpool_postgres::Config::new();
    cfg.host = Some("127.0.0.1".to_owned());
    cfg.port = Some(1);
    cfg.dbname = Some("unused_test_db".to_owned());
    cfg.user = Some("postgres".to_owned());
    let pool = cfg
        .create_pool(
            Some(deadpool_postgres::Runtime::Tokio1),
            tokio_postgres::NoTls,
        )
        .expect("lazy pool creation succeeds");
    let secrets = ProjectSecrets {
        project_ref: "local".to_owned(),
        jwt_secret: "0123456789abcdef0123456789abcdef0123456789abcdef".to_owned(),
        control_token: "ctrl_test_token".to_owned(),
        publishable_key: String::new(),
        secret_key: String::new(),
        jwks_store: None,
    };
    let mut state = DevAuthState::new(pool, secrets, None, None, reqwest::Client::new());
    state.test_in_memory_users = true;
    Arc::new(state)
}

#[test]
fn password_hashes_use_gotrue_bcrypt_and_verify_argon2_and_legacy_pbkdf2() {
    use argon2::{Argon2, PasswordHasher as _};

    let h = hash_password("correct-horse-battery-staple").unwrap();
    assert!(h.starts_with("$2b$") || h.starts_with("$2a$"));
    assert!(verify_password("correct-horse-battery-staple", &h));
    assert!(!verify_password("wrong-password", &h));

    let argon_hash = Argon2::default()
        .hash_password(b"argon2-pass")
        .unwrap()
        .to_string();
    assert!(verify_password("argon2-pass", &argon_hash));
    assert!(!verify_password("wrong", &argon_hash));

    let mut legacy_out = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        NonZeroU32::new(1000).unwrap(),
        b"0123456789abcdef",
        b"legacy-pass",
        &mut legacy_out,
    );
    let legacy = format!(
        "pbkdf2_sha256$1000${}${}",
        hex::encode(b"0123456789abcdef"),
        hex::encode(legacy_out)
    );
    assert!(verify_password("legacy-pass", &legacy));
    assert!(!verify_password("wrong", &legacy));
}

#[test]
fn otp_cache_has_no_123456_fallback_and_enforces_bounded_retries() {
    let state = make_test_auth_state();
    assert!(!state.verify_and_consume_otp("user@example.test", "123456"));
    state.issue_otp("user@example.test".to_owned(), "918273".to_owned());
    assert!(!state.verify_and_consume_otp("user@example.test", "123456"));
    assert!(state.verify_and_consume_otp("user@example.test", "918273"));
    assert!(!state.verify_and_consume_otp("user@example.test", "918273"));

    state.issue_otp("lockout@example.test".to_owned(), "554433".to_owned());
    for _ in 0..MAX_OTP_VERIFY_ATTEMPTS {
        assert!(!state.verify_and_consume_otp("lockout@example.test", "000000"));
    }
    assert!(!state.verify_and_consume_otp("lockout@example.test", "554433"));
}

#[tokio::test]
async fn oidc_pkce_loopback_flow_verifies_s256_challenge_one_time_code_and_es256_jwks() {
    let state = make_test_auth_state();
    let app = build_dev_auth_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{addr}");
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    // 1. OIDC Discovery & JWKS
    let disc_resp = client
        .get(format!("{base}/auth/v1/.well-known/openid-configuration"))
        .send()
        .await
        .unwrap();
    assert_eq!(disc_resp.status(), StatusCode::OK);
    let disc_json: Value = disc_resp.json().await.unwrap();
    assert_eq!(disc_json["issuer"], format!("{base}/auth/v1"));
    assert_eq!(
        disc_json["authorization_endpoint"],
        format!("{base}/auth/v1/oauth/authorize")
    );

    let jwks_resp = client
        .get(format!("{base}/auth/v1/.well-known/jwks.json"))
        .send()
        .await
        .unwrap();
    assert_eq!(jwks_resp.status(), StatusCode::OK);
    let jwks_json: Value = jwks_resp.json().await.unwrap();
    let jwk = &jwks_json["keys"][0];
    assert_eq!(jwk["alg"], "ES256");

    // 2. Dynamic client registration
    let reg_resp = client
        .post(format!("{base}/auth/v1/oauth/clients/register"))
        .json(&json!({
            "client_id": "fa-web-smoke-client",
            "client_name": "FA Web Built Smoke",
            "redirect_uris": ["http://127.0.0.1:4173/auth/callback"],
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_resp.status(), StatusCode::CREATED);

    // 3. PKCE S256 Authorization Code Request
    let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_supacloud_pkce";
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let authz_url = format!(
        "{base}/auth/v1/oauth/authorize?response_type=code&client_id=fa-web-smoke-client&redirect_uri={}&code_challenge={}&code_challenge_method=S256&state=xyz123&nonce=n_456&login_hint=operator%40xigu.test",
        url::form_urlencoded::byte_serialize(b"http://127.0.0.1:4173/auth/callback").collect::<String>(),
        challenge,
    );
    let authz_resp = client.get(&authz_url).send().await.unwrap();
    assert_eq!(authz_resp.status(), StatusCode::FOUND);
    let loc = authz_resp
        .headers()
        .get(axum::http::header::LOCATION)
        .unwrap()
        .to_str()
        .unwrap();
    let loc_url = url::Url::parse(loc).unwrap();
    let qp: HashMap<String, String> = loc_url.query_pairs().into_owned().collect();
    assert_eq!(qp.get("state").map(String::as_str), Some("xyz123"));
    let code = qp.get("code").expect("authorization code present").clone();

    // 4. Token exchange with valid PKCE verifier
    let form_body = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("grant_type", "authorization_code")
        .append_pair("code", &code)
        .append_pair("client_id", "fa-web-smoke-client")
        .append_pair("redirect_uri", "http://127.0.0.1:4173/auth/callback")
        .append_pair("code_verifier", verifier)
        .finish();
    let token_resp = client
        .post(format!("{base}/auth/v1/oauth/token"))
        .header("content-type", "application/x-www-form-urlencoded")
        .body(form_body.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(token_resp.status(), StatusCode::OK);
    let token_json: Value = token_resp.json().await.unwrap();
    let access_token = token_json["access_token"].as_str().unwrap();
    let id_token = token_json["id_token"].as_str().unwrap();

    // Cryptographically verify ES256 id_token against published JWKS coordinates!
    let parts: Vec<&str> = id_token.split('.').collect();
    assert_eq!(parts.len(), 3);
    let x_bytes = URL_SAFE_NO_PAD.decode(jwk["x"].as_str().unwrap()).unwrap();
    let y_bytes = URL_SAFE_NO_PAD.decode(jwk["y"].as_str().unwrap()).unwrap();
    let mut uncompressed = Vec::with_capacity(65);
    uncompressed.push(0x04);
    uncompressed.extend_from_slice(&x_bytes);
    uncompressed.extend_from_slice(&y_bytes);
    let sig_bytes = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
    let signing_input = format!("{}.{}", parts[0], parts[1]);
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &uncompressed)
        .verify(signing_input.as_bytes(), &sig_bytes)
        .expect("ES256 id_token verifies against JWKS");
    let id_claims: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
    assert_eq!(id_claims["aud"], "fa-web-smoke-client");
    assert_eq!(id_claims["nonce"], "n_456");
    assert_eq!(id_claims["email"], "operator@xigu.test");

    // 5. Replay of consumed code must fail closed with 400 invalid_grant
    let replay_resp = client
        .post(format!("{base}/auth/v1/oauth/token"))
        .header("content-type", "application/x-www-form-urlencoded")
        .body(form_body)
        .send()
        .await
        .unwrap();
    assert_eq!(replay_resp.status(), StatusCode::BAD_REQUEST);

    // 6. UserInfo endpoint succeeds with minted access_token
    let ui_resp = client
        .get(format!("{base}/auth/v1/oauth/userinfo"))
        .header("authorization", format!("Bearer {access_token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(ui_resp.status(), StatusCode::OK);
    let ui_json: Value = ui_resp.json().await.unwrap();
    assert_eq!(ui_json["email"], "operator@xigu.test");

    srv.abort();
}
