use super::*;
use aes::Aes128;
use axum::body::{to_bytes, Bytes};
use axum::extract::Query;
use axum::routing::{get, post, put};
use axum::Router;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use cbc::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyIvInit};
use parking_lot::Mutex;
use std::collections::BTreeMap;
use tokio::net::TcpListener;

type Aes128CbcEnc = cbc::Encryptor<Aes128>;

#[derive(Default)]
struct MemoryWechatStore {
    wechat_cfg: BTreeMap<String, Value>,
    control_secrets: BTreeMap<(String, String, String), String>,
    project_secrets: BTreeMap<(String, String), String>,
}

struct TestWechatBrokerState {
    enc_key: String,
    http: reqwest::Client,
    wechat_api_base: String,
    wechat_open_base: String,
    mem: Mutex<MemoryWechatStore>,
}

impl TestWechatBrokerState {
    fn new(wechat_api_base: String) -> Arc<Self> {
        Arc::new(Self {
            enc_key: "0123456789abcdef0123456789abcdef-wechat-key".to_owned(),
            http: reqwest::Client::new(),
            wechat_api_base,
            wechat_open_base: "https://open.weixin.qq.com".to_owned(),
            mem: Mutex::new(MemoryWechatStore::default()),
        })
    }
}

impl WechatAuthBrokerState for TestWechatBrokerState {
    async fn authorize_project_route(
        &self,
        _method: &Method,
        _uri: &Uri,
        _headers: &HeaderMap,
        _project_ref: &str,
    ) -> Result<(), Response> {
        Ok(())
    }

    fn meta_pool(&self) -> Option<&MetaDbPool> {
        None
    }

    fn secrets_encryption_key(&self) -> &str {
        &self.enc_key
    }

    fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    fn wechat_api_base(&self) -> &str {
        &self.wechat_api_base
    }

    fn wechat_open_base(&self) -> &str {
        &self.wechat_open_base
    }

    fn load_auth_wechat_memory(&self, project_ref: &str) -> Option<Value> {
        self.mem.lock().wechat_cfg.get(project_ref).cloned()
    }

    fn persist_auth_wechat_memory(&self, project_ref: &str, wechat: &Value) {
        self.mem
            .lock()
            .wechat_cfg
            .insert(project_ref.to_owned(), wechat.clone());
    }

    fn read_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
    ) -> Option<String> {
        self.mem
            .lock()
            .control_secrets
            .get(&(project_ref.to_owned(), scope.to_owned(), name.to_owned()))
            .cloned()
    }

    fn write_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
        value_encrypted: String,
    ) {
        self.mem.lock().control_secrets.insert(
            (project_ref.to_owned(), scope.to_owned(), name.to_owned()),
            value_encrypted,
        );
    }

    fn delete_control_secret_ciphertext_memory(&self, project_ref: &str, scope: &str, name: &str) {
        self.mem.lock().control_secrets.remove(&(
            project_ref.to_owned(),
            scope.to_owned(),
            name.to_owned(),
        ));
    }

    fn upsert_project_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        name: &str,
        value_encrypted: String,
    ) {
        self.mem
            .lock()
            .project_secrets
            .insert((project_ref.to_owned(), name.to_owned()), value_encrypted);
    }
}

fn encrypt_wechat_phone_payload(key: &[u8; 16], iv: &[u8; 16], payload: &Value) -> String {
    let raw = serde_json::to_vec(payload).expect("json vec");
    let cipher = Aes128CbcEnc::new_from_slices(key, iv)
        .expect("aes128 init")
        .encrypt_padded_vec_mut::<Pkcs7>(&raw);
    BASE64_STANDARD.encode(cipher)
}

#[test]
fn decrypts_aes_128_cbc_wechat_phone_and_enforces_appid_watermark() {
    let key = *b"0123456789abcdef";
    let iv = *b"fedcba9876543210";
    let key_b64 = BASE64_STANDARD.encode(key);
    let iv_b64 = BASE64_STANDARD.encode(iv);

    let payload = json!({
        "phoneNumber": "13800138000",
        "purePhoneNumber": "13800138000",
        "countryCode": "86",
        "watermark": {
            "timestamp": 1735500000,
            "appid": "wx_seagoo_mini_01"
        }
    });
    let encrypted_b64 = encrypt_wechat_phone_payload(&key, &iv, &payload);

    let phone =
        decrypt_miniprogram_encrypted_phone(&key_b64, &encrypted_b64, &iv_b64, "wx_seagoo_mini_01")
            .expect("valid decryption");
    assert_eq!(phone, "+8613800138000");

    let mismatch = decrypt_miniprogram_encrypted_phone(
        &key_b64,
        &encrypted_b64,
        &iv_b64,
        "wx_other_attacker_app",
    )
    .expect_err("cross-appid watermark must fail");
    assert_eq!(mismatch.code, "WECHAT_WATERMARK_MISMATCH");
    assert_eq!(mismatch.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn persists_wechat_secrets_as_enc_v2_and_never_exposes_plaintext() {
    let state = TestWechatBrokerState::new("http://127.0.0.1:9".to_owned());
    let uri: Uri = "/v1/projects/seagoo/auth/wechat/miniprogram"
        .parse()
        .expect("uri");

    let post_resp = post_auth_wechat_miniprogram(
        Arc::clone(&state),
        "seagoo".to_owned(),
        Method::POST,
        uri.clone(),
        HeaderMap::new(),
        json!({
            "app_id": "wx_seagoo_app",
            "app_secret": "super_secret_wechat_key_998877",
            "pseudo_email_domain": "wechat.com",
        }),
    )
    .await;
    assert_eq!(post_resp.status(), StatusCode::OK);

    let raw_cipher = state
        .read_control_secret_ciphertext_memory(
            "seagoo",
            WECHAT_AUTH_SCOPE,
            WECHAT_MINIPROGRAM_SECRET_NAME,
        )
        .expect("stored ciphertext");
    assert!(
        raw_cipher.starts_with("enc:v2:"),
        "expected enc:v2: envelope, got {raw_cipher}"
    );
    assert!(!raw_cipher.contains("super_secret_wechat_key_998877"));

    let edge_compat_secret = state
        .mem
        .lock()
        .project_secrets
        .get(&(
            "seagoo".to_owned(),
            "WECHAT_MINIPROGRAM_APP_SECRET".to_owned(),
        ))
        .cloned()
        .expect("synced project secret");
    assert!(edge_compat_secret.starts_with("enc:v2:"));

    let get_resp = get_auth_wechat(
        Arc::clone(&state),
        "seagoo".to_owned(),
        Method::GET,
        "/v1/projects/seagoo/auth/wechat".parse().unwrap(),
        HeaderMap::new(),
    )
    .await;
    assert_eq!(get_resp.status(), StatusCode::OK);
    let text = String::from_utf8(
        to_bytes(get_resp.into_body(), 64 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(!text.contains("super_secret_wechat_key_998877"));
    let status_val: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(status_val["miniapp_enabled"], true);
    assert_eq!(status_val["miniprogram"]["secret_configured"], true);
    assert_eq!(status_val["pseudo_email_domain"], "wechat.com");
}

#[derive(Default)]
struct MockUpstreamState {
    users: Vec<Value>,
    create_calls: usize,
}

#[tokio::test]
async fn miniprogram_and_mp_logins_match_migrated_legacy_pseudo_email_users_and_unify_by_unionid() {
    let mock_state = Arc::new(Mutex::new(MockUpstreamState {
        // Pre-seed a legacy user migrated from Supabase `wechat_login` Edge Function:
        // mixed-case WeChat openid `o6_bmjrPTlm6_2sgVt7hMZOPfL2M` was stored lowercase by GoTrue!
        users: vec![json!({
            "id": "550e8400-e29b-41d4-a716-446655440000",
            "email": "o6_bmjrptlm6_2sgvt7hmzopfl2m@wechat.com",
            "user_metadata": {
                "migrated_from": "supabase_edge_wechat_login"
            },
            "app_metadata": {
                "provider": "email",
                "providers": ["email"]
            }
        })],
        create_calls: 0,
    }));

    let session_key_b64 = BASE64_STANDARD.encode(b"0123456789abcdef");

    let app = Router::new()
        .route(
            "/sns/jscode2session",
            get({
                let sk = session_key_b64.clone();
                move |Query(q): Query<BTreeMap<String, String>>| {
                    let sk = sk.clone();
                    async move {
                        let code = q.get("js_code").map(String::as_str).unwrap_or("");
                        if code == "legacy_wx_code" {
                            Json(json!({
                                "openid": "o6_bmjrPTlm6_2sgVt7hMZOPfL2M",
                                "unionid": "u_seagoo_shared_union_001",
                                "session_key": sk,
                            }))
                        } else {
                            Json(json!({
                                "openid": "oBrandNewMiniUser999",
                                "session_key": sk,
                            }))
                        }
                    }
                }
            }),
        )
        .route(
            "/cgi-bin/token",
            get(|| async {
                Json(json!({
                    "access_token": "wx_cgi_tok_123",
                    "expires_in": 7200,
                }))
            }),
        )
        .route(
            "/wxa/business/getuserphonenumber",
            post(|Json(body): Json<Value>| async move {
                assert_eq!(body["code"], "wx_phone_code_01");
                Json(json!({
                    "errcode": 0,
                    "errmsg": "ok",
                    "phone_info": {
                        "phoneNumber": "13912345678",
                        "purePhoneNumber": "13912345678",
                        "countryCode": "86"
                    }
                }))
            }),
        )
        .route(
            "/sns/oauth2/access_token",
            get(|Query(q): Query<BTreeMap<String, String>>| async move {
                assert_eq!(q.get("code").map(String::as_str), Some("mp_oauth_code_01"));
                Json(json!({
                    "access_token": "mp_oauth_tok",
                    "openid": "oDifferentMpOpenId_888",
                    "unionid": "u_seagoo_shared_union_001",
                    "scope": "snsapi_userinfo"
                }))
            }),
        )
        .route(
            "/sns/userinfo",
            get(|| async {
                Json(json!({
                    "openid": "oDifferentMpOpenId_888",
                    "unionid": "u_seagoo_shared_union_001",
                    "nickname": "西谷老客户",
                    "headimgurl": "https://thirdwx.qlogo.cn/mmopen/vi_32/demo/132"
                }))
            }),
        )
        .route(
            "/admin/users",
            get({
                let st = Arc::clone(&mock_state);
                move |Query(q): Query<BTreeMap<String, String>>| {
                    let st = Arc::clone(&st);
                    async move {
                        let filter = q
                            .get("filter")
                            .map(|s| s.to_ascii_lowercase())
                            .unwrap_or_default();
                        let users: Vec<Value> = st
                            .lock()
                            .users
                            .iter()
                            .filter(|u| {
                                filter.is_empty()
                                    || u.get("email")
                                        .and_then(Value::as_str)
                                        .is_some_and(|e| e.to_ascii_lowercase().contains(&filter))
                                    || u.get("phone")
                                        .and_then(Value::as_str)
                                        .is_some_and(|p| p.contains(&filter))
                            })
                            .cloned()
                            .collect();
                        Json(json!({ "users": users }))
                    }
                }
            })
            .post({
                let st = Arc::clone(&mock_state);
                move |Json(body): Json<Value>| {
                    let st = Arc::clone(&st);
                    async move {
                        let mut guard = st.lock();
                        guard.create_calls += 1;
                        let id = format!("00000000-0000-4000-8000-{:012}", guard.create_calls);
                        let created = json!({
                            "id": id,
                            "email": body["email"],
                            "phone": body.get("phone").cloned().unwrap_or(Value::Null),
                            "user_metadata": body["user_metadata"],
                            "app_metadata": body["app_metadata"],
                        });
                        guard.users.push(created.clone());
                        Json(created)
                    }
                }
            }),
        )
        .route(
            "/admin/users/{id}",
            put({
                let st = Arc::clone(&mock_state);
                move |axum::extract::Path(id): axum::extract::Path<String>,
                      Json(patch): Json<Value>| {
                    let st = Arc::clone(&st);
                    async move {
                        let mut guard = st.lock();
                        if let Some(u) = guard
                            .users
                            .iter_mut()
                            .find(|u| u.get("id").and_then(Value::as_str) == Some(id.as_str()))
                        {
                            if let Some(obj) = u.as_object_mut() {
                                if let Some(p) = patch.get("phone") {
                                    obj.insert("phone".to_owned(), p.clone());
                                }
                                if let Some(um) = patch.get("user_metadata") {
                                    obj.insert("user_metadata".to_owned(), um.clone());
                                }
                                if let Some(am) = patch.get("app_metadata") {
                                    obj.insert("app_metadata".to_owned(), am.clone());
                                }
                            }
                            return Json(u.clone());
                        }
                        Json(json!({}))
                    }
                }
            }),
        )
        .route(
            "/admin/generate_link",
            post({
                let st = Arc::clone(&mock_state);
                move |Json(body): Json<Value>| {
                    let st = Arc::clone(&st);
                    async move {
                        let email = body["email"].as_str().unwrap_or("").to_owned();
                        let guard = st.lock();
                        let user = guard
                            .users
                            .iter()
                            .find(|u| u["email"].as_str() == Some(email.as_str()))
                            .cloned()
                            .expect("existing user for generate_link");
                        Json(json!({
                            "id": user["id"],
                            "email": email,
                            "properties": {
                                "hashed_token": format!("th_{}", user["id"].as_str().unwrap()),
                            }
                        }))
                    }
                }
            }),
        )
        .route(
            "/verify",
            post({
                let st = Arc::clone(&mock_state);
                move |Json(body): Json<Value>| {
                    let st = Arc::clone(&st);
                    async move {
                        let th = body["token_hash"].as_str().unwrap_or("");
                        let uid = th.strip_prefix("th_").unwrap_or("");
                        let user = st
                            .lock()
                            .users
                            .iter()
                            .find(|u| u["id"].as_str() == Some(uid))
                            .cloned()
                            .expect("verified user");
                        Json(json!({
                            "access_token": format!("at_jwt_for_{uid}"),
                            "refresh_token": format!("rt_tok_for_{uid}"),
                            "token_type": "bearer",
                            "expires_in": 3600,
                            "expires_at": 1900000000,
                            "user": user,
                        }))
                    }
                }
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let base_url = format!("http://{addr}");

    let state = TestWechatBrokerState::new(base_url.clone());
    let _ = post_auth_wechat(
        Arc::clone(&state),
        "seagoo".to_owned(),
        Method::POST,
        "/v1/projects/seagoo/auth/wechat".parse().unwrap(),
        HeaderMap::new(),
        json!({
            "miniprogram": {
                "app_id": "wx_mini_seagoo",
                "app_secret": "mini_secret_12345678",
                "pseudo_email_domain": "wechat.supacloud.local"
            },
            "mp": {
                "app_id": "wx_mp_seagoo",
                "app_secret": "mp_secret_12345678",
                "scope": "snsapi_userinfo"
            }
        }),
    )
    .await;

    let ctx = WechatTenantAuthContext {
        project_ref: "seagoo".to_owned(),
        authority_project_ref: "seagoo".to_owned(),
        shared_auth_mode: false,
        gotrue_base_url: base_url,
        gotrue_admin_token: "srv_tok".to_owned(),
        gotrue_anon_token: "anon_tok".to_owned(),
        project_api_url: "https://api.seagoo.cn".to_owned(),
        site_url: Some("https://app.seagoo.cn".to_owned()),
        uri_allow_list: None,
        client_ip: "203.0.113.9".to_owned(),
        forwarded_proto: Some("https".to_owned()),
        ferriskey_realm: None,
        ferriskey_broker_client_id: None,
        ferriskey_broker_client_secret: None,
    };

    // 1. Legacy migrated user logs in via native `/auth/v1/wechat/miniprogram`:
    // Must match existing `@wechat.com` user UUID `550e8400-...`, zero create_calls, never leak session_key!
    let resp = handle_data_plane_wechat_request(
        &*state,
        &ctx,
        Method::POST,
        "/wechat/miniprogram",
        None,
        &HeaderMap::new(),
        Bytes::from(
            serde_json::to_vec(&json!({
                "code": "legacy_wx_code",
                "phone_code": "wx_phone_code_01",
            }))
            .unwrap(),
        ),
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);
    let raw_text = String::from_utf8(
        to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(
        !raw_text.contains(&session_key_b64) && !raw_text.contains("session_key"),
        "session_key must never leak in response: {raw_text}"
    );
    let login_val: Value = serde_json::from_str(&raw_text).unwrap();
    assert_eq!(
        login_val["user"]["id"],
        "550e8400-e29b-41d4-a716-446655440000"
    );
    assert_eq!(login_val["user"]["phone"], "+8613912345678");
    assert_eq!(login_val["wechat"]["legacy_user_matched"], true);
    assert_eq!(login_val["wechat"]["phone_bound"], true);
    assert_eq!(mock_state.lock().create_calls, 0);

    // 2. Same user later logs in via Official Account `/auth/v1/wechat/mp` (different openid, same unionid):
    // Must unify onto the exact same UUID `550e8400-...` with zero duplicate user creation!
    let mp_resp = handle_data_plane_wechat_request(
        &*state,
        &ctx,
        Method::POST,
        "/wechat/mp",
        None,
        &HeaderMap::new(),
        Bytes::from(serde_json::to_vec(&json!({ "code": "mp_oauth_code_01" })).unwrap()),
    )
    .await;
    assert_eq!(mp_resp.status(), StatusCode::OK);
    let mp_val: Value =
        serde_json::from_slice(&to_bytes(mp_resp.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(mp_val["user"]["id"], "550e8400-e29b-41d4-a716-446655440000");
    assert_eq!(mp_val["user"]["user_metadata"]["nickname"], "西谷老客户");
    assert_eq!(mock_state.lock().create_calls, 0);

    // 3. Brand-new Mini-Program user creates a single clean user under `@wechat.supacloud.local`
    let new_resp = handle_data_plane_wechat_request(
        &*state,
        &ctx,
        Method::POST,
        "/wechat/miniprogram",
        None,
        &HeaderMap::new(),
        Bytes::from(serde_json::to_vec(&json!({ "code": "new_user_code", "nickname": "小程序新用户", "avatar_url": "/avatars/a.png" })).unwrap()),
    )
    .await;
    assert_eq!(new_resp.status(), StatusCode::OK);
    let new_val: Value =
        serde_json::from_slice(&to_bytes(new_resp.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(
        new_val["user"]["email"],
        "obrandnewminiuser999@wechat.supacloud.local"
    );
    assert_eq!(new_val["wechat"]["legacy_user_matched"], false);
    assert_eq!(new_val["user"]["user_metadata"]["nickname"], "小程序新用户");
    assert_eq!(
        new_val["user"]["user_metadata"]["avatar_url"],
        "/avatars/a.png"
    );
    assert_eq!(mock_state.lock().create_calls, 1);
}

#[tokio::test]
async fn ferriskey_realm_miniprogram_login_preserves_legacy_uuid_via_rfc8693_token_exchange() {
    let mock_state = Arc::new(Mutex::new(MockUpstreamState {
        users: vec![json!({
            "id": "550e8400-e29b-41d4-a716-446655440000",
            "username": "o6_bmjrptlm6_2sgvt7hmzopfl2m@wechat.com",
            "email": "o6_bmjrptlm6_2sgvt7hmzopfl2m@wechat.com",
            "user_metadata": {},
            "app_metadata": {}
        })],
        create_calls: 0,
    }));
    let session_key_b64 = BASE64_STANDARD.encode(b"0123456789abcdef");

    let app = Router::new()
        .route(
            "/sns/jscode2session",
            get({
                let sk = session_key_b64.clone();
                move || {
                    let sk = sk.clone();
                    async move {
                        Json(json!({
                            "openid": "o6_bmjrPTlm6_2sgVt7hMZOPfL2M",
                            "unionid": "u_fk_seagoo_001",
                            "session_key": sk,
                        }))
                    }
                }
            }),
        )
        .route(
            "/realms/{realm}/users",
            get({
                let st = Arc::clone(&mock_state);
                move |axum::extract::Path(realm): axum::extract::Path<String>| {
                    let st = Arc::clone(&st);
                    async move {
                        assert_eq!(realm, "seagoo");
                        Json(json!({ "data": st.lock().users }))
                    }
                }
            }),
        )
        .route(
            "/realms/{realm}/users/{id}",
            put({
                let st = Arc::clone(&mock_state);
                move |axum::extract::Path((realm, id)): axum::extract::Path<(String, String)>,
                      Json(patch): Json<Value>| {
                    let st = Arc::clone(&st);
                    async move {
                        assert_eq!(realm, "seagoo");
                        let mut guard = st.lock();
                        let u = guard
                            .users
                            .iter_mut()
                            .find(|u| u["id"].as_str() == Some(id.as_str()))
                            .unwrap();
                        u["user_metadata"] = patch["user_metadata"].clone();
                        Json(u.clone())
                    }
                }
            }),
        )
        .route(
            "/realms/{realm}/protocol/openid-connect/token",
            post(
                |axum::extract::Path(realm): axum::extract::Path<String>,
                 raw_body: axum::body::Bytes| async move {
                    let form: BTreeMap<String, String> = url::form_urlencoded::parse(&raw_body)
                        .into_owned()
                        .collect();
                    assert_eq!(realm, "seagoo");
                    assert_eq!(
                        form.get("grant_type").map(String::as_str),
                        Some("urn:ietf:params:oauth:grant-type:token-exchange")
                    );
                    assert_eq!(
                        form.get("requested_subject").map(String::as_str),
                        Some("550e8400-e29b-41d4-a716-446655440000")
                    );
                    Json(json!({
                        "access_token": "fk_oidc_access_token",
                        "refresh_token": "fk_oidc_refresh_token",
                        "expires_in": 3600,
                        "token_type": "Bearer"
                    }))
                },
            ),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let base_url = format!("{}://{addr}", "http");

    let state = TestWechatBrokerState::new(base_url.clone());
    let _ = post_auth_wechat_miniprogram(
        Arc::clone(&state),
        "seagoo".to_owned(),
        Method::POST,
        "/v1/projects/seagoo/auth/wechat/miniprogram"
            .parse()
            .unwrap(),
        HeaderMap::new(),
        json!({
            "app_id": "wx_fk_app",
            "app_secret": "wx_fk_secret_123456",
        }),
    )
    .await;

    let ctx = WechatTenantAuthContext {
        project_ref: "seagoo".to_owned(),
        authority_project_ref: "seagoo".to_owned(),
        shared_auth_mode: false,
        gotrue_base_url: base_url.clone(),
        gotrue_admin_token: "fk_admin_tok".to_owned(),
        gotrue_anon_token: String::new(),
        project_api_url: base_url,
        site_url: None,
        uri_allow_list: None,
        client_ip: "203.0.113.10".to_owned(),
        forwarded_proto: None,
        ferriskey_realm: Some("seagoo".to_owned()),
        ferriskey_broker_client_id: Some("seagoo-supacloud-broker".to_owned()),
        ferriskey_broker_client_secret: Some("broker_secret_32_bytes_minimum!!".to_owned()),
    };

    let resp = handle_data_plane_wechat_request(
        &*state,
        &ctx,
        Method::POST,
        "/wechat/miniprogram",
        None,
        &HeaderMap::new(),
        Bytes::from(serde_json::to_vec(&json!({ "code": "wx_code_fk" })).unwrap()),
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);
    let val: Value =
        serde_json::from_slice(&to_bytes(resp.into_body(), 64 * 1024).await.unwrap()).unwrap();
    assert_eq!(val["access_token"], "fk_oidc_access_token");
    assert_eq!(val["user"]["id"], "550e8400-e29b-41d4-a716-446655440000");
    assert_eq!(val["wechat"]["engine"], "ferriskey");
    assert_eq!(val["wechat"]["legacy_user_matched"], true);
}
