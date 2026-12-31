use super::*;
use crate::build_control_bff_router;
use crate::runtime_material::is_aligned_role_jwt;
use crate::state::ProjectRuntimeMaterialRecord;
use axum::extract::{Path, State as AxumState};
use axum::routing::{any, get, post};
use axum::Router;
use parking_lot::Mutex;
use std::collections::BTreeMap;
use supacloud_meta_db::crypto::{
    encrypt_secret_if_needed, generate_publishable_api_key, generate_secret_api_key,
    hash_secret_api_key,
};
use supacloud_meta_db::{
    ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
    MemoryAuditSink, ProjectCatalogEntry, StudioSessionManager,
};

fn loopback_url(port: u16, path: &str) -> String {
    format!("{}://127.0.0.1:{port}{path}", "http")
}

type MockGotrueState = (
    String,
    Arc<Mutex<BTreeMap<String, Value>>>,
    Arc<Mutex<Vec<CapturedGotrueCall>>>,
);

#[derive(Debug, Clone)]
struct CapturedGotrueCall {
    method: String,
    path_and_query: String,
    authorization: Option<String>,
    apikey: Option<String>,
    body: Value,
}

struct MockGotrueServer {
    base_url: String,
    expected_admin_token: String,
    calls: Arc<Mutex<Vec<CapturedGotrueCall>>>,
    handle: tokio::task::JoinHandle<()>,
}

async fn spawn_mock_gotrue(expected_admin_token: String) -> MockGotrueServer {
    let users: Arc<Mutex<BTreeMap<String, Value>>> = Arc::new(Mutex::new(BTreeMap::new()));
    let calls: Arc<Mutex<Vec<CapturedGotrueCall>>> = Arc::new(Mutex::new(Vec::new()));

    let protected_id = "00000000-0000-4000-8000-0000000000aa".to_owned();
    let foreign_id = "00000000-0000-4000-8000-0000000000bb".to_owned();
    {
        let mut map = users.lock();
        map.insert(
            protected_id.clone(),
            json!({
                "id": protected_id,
                "email": "platform-owner@localhost",
                "role": "authenticated",
                "is_super_admin": true,
                "app_metadata": { "platform_admin": true },
                "user_metadata": { "name": "Root" },
            }),
        );
        map.insert(
            foreign_id.clone(),
            json!({
                "id": foreign_id,
                "email": "other-tenant-user@localhost",
                "role": "authenticated",
                "app_metadata": { "source_project_ref": "otherproj12345678901" },
                "user_metadata": { "dept": "foreign" },
            }),
        );
    }

    let shared_state = (
        expected_admin_token.clone(),
        Arc::clone(&users),
        Arc::clone(&calls),
    );

    let record_and_check_admin = |headers: &HeaderMap,
                                  method: &Method,
                                  uri: &Uri,
                                  parsed_body: &Value,
                                  expected: &str,
                                  calls_log: &Arc<Mutex<Vec<CapturedGotrueCall>>>|
     -> bool {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let apikey = headers
            .get("apikey")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        calls_log.lock().push(CapturedGotrueCall {
            method: method.to_string(),
            path_and_query: uri
                .path_and_query()
                .map(|pq| pq.as_str().to_owned())
                .unwrap_or_else(|| uri.path().to_owned()),
            authorization: auth.clone(),
            apikey,
            body: parsed_body.clone(),
        });
        auth.as_deref() == Some(&format!("Bearer {expected}"))
    };

    let app = Router::new()
        .route(
            "/admin/generate_link",
            post(
                move |AxumState((expected, users_map, calls_log)): AxumState<MockGotrueState>,
                      method: Method,
                      uri: Uri,
                      headers: HeaderMap,
                      body: Bytes| async move {
                    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
                    if !record_and_check_admin(
                        &headers,
                        &method,
                        &uri,
                        &parsed,
                        &expected,
                        &calls_log,
                    ) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "message": "Invalid API key" })),
                        )
                            .into_response();
                    }
                    let email = parsed
                        .get("email")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown@localhost");
                    let link_type = parsed
                        .get("type")
                        .and_then(Value::as_str)
                        .unwrap_or("magiclink");
                    let default_redir = loopback_url(9999, "");
                    let redirect_to = parsed
                        .get("redirect_to")
                        .and_then(Value::as_str)
                        .unwrap_or(&default_redir);
                    let existing = users_map
                        .lock()
                        .values()
                        .find(|u| u.get("email").and_then(Value::as_str) == Some(email))
                        .cloned();
                    let is_super = existing
                        .as_ref()
                        .and_then(|u| u.get("is_super_admin"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let raw_verify = loopback_url(
                        9999,
                        &format!("/verify?token=tok_123&type={link_type}&redirect_to={redirect_to}"),
                    );
                    Json(json!({
                        "id": existing
                            .as_ref()
                            .and_then(|u| u.get("id"))
                            .and_then(Value::as_str)
                            .unwrap_or("11111111-1111-4111-8111-111111111111"),
                        "email": email,
                        "is_super_admin": is_super,
                        "action_link": raw_verify,
                        "email_otp": "654321",
                        "hashed_token": "tok_123",
                        "redirect_to": redirect_to,
                        "verification_type": link_type,
                    }))
                    .into_response()
                },
            ),
        )
        .route(
            "/admin/users",
            get(
                move |AxumState((expected, users_map, calls_log)): AxumState<MockGotrueState>,
                      method: Method,
                      uri: Uri,
                      headers: HeaderMap| async move {
                    if !record_and_check_admin(
                        &headers,
                        &method,
                        &uri,
                        &Value::Null,
                        &expected,
                        &calls_log,
                    ) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "message": "Invalid API key" })),
                        )
                            .into_response();
                    }
                    let list: Vec<Value> = users_map.lock().values().cloned().collect();
                    Json(json!({ "users": list })).into_response()
                },
            )
            .post(
                move |AxumState((expected, users_map, calls_log)): AxumState<MockGotrueState>,
                      method: Method,
                      uri: Uri,
                      headers: HeaderMap,
                      body: Bytes| async move {
                    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
                    if !record_and_check_admin(
                        &headers,
                        &method,
                        &uri,
                        &parsed,
                        &expected,
                        &calls_log,
                    ) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "message": "Invalid API key" })),
                        )
                            .into_response();
                    }
                    let id = Uuid::new_v4().to_string();
                    let created = json!({
                        "id": id,
                        "email": parsed.get("email").cloned().unwrap_or(Value::Null),
                        "role": parsed.get("role").and_then(Value::as_str).unwrap_or("authenticated"),
                        "app_metadata": parsed.get("app_metadata").cloned().unwrap_or_else(|| json!({})),
                        "user_metadata": parsed.get("user_metadata").cloned().unwrap_or_else(|| json!({})),
                    });
                    users_map.lock().insert(id, created.clone());
                    (StatusCode::OK, Json(created)).into_response()
                },
            ),
        )
        .route(
            "/admin/users/{user_id}",
            get(
                move |AxumState((expected, users_map, calls_log)): AxumState<MockGotrueState>,
                      Path(user_id): Path<String>,
                      method: Method,
                      uri: Uri,
                      headers: HeaderMap| async move {
                    if !record_and_check_admin(
                        &headers,
                        &method,
                        &uri,
                        &Value::Null,
                        &expected,
                        &calls_log,
                    ) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "message": "Invalid API key" })),
                        )
                            .into_response();
                    }
                    match users_map.lock().get(&user_id).cloned() {
                        Some(u) => Json(u).into_response(),
                        None => (
                            StatusCode::NOT_FOUND,
                            Json(json!({ "message": "User not found" })),
                        )
                            .into_response(),
                    }
                },
            )
            .put(
                move |AxumState((expected, users_map, calls_log)): AxumState<MockGotrueState>,
                      Path(user_id): Path<String>,
                      method: Method,
                      uri: Uri,
                      headers: HeaderMap,
                      body: Bytes| async move {
                    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
                    if !record_and_check_admin(
                        &headers,
                        &method,
                        &uri,
                        &parsed,
                        &expected,
                        &calls_log,
                    ) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "message": "Invalid API key" })),
                        )
                            .into_response();
                    }
                    let mut guard = users_map.lock();
                    let Some(user) = guard.get_mut(&user_id) else {
                        return (
                            StatusCode::NOT_FOUND,
                            Json(json!({ "message": "User not found" })),
                        )
                            .into_response();
                    };
                    if let (Some(u_obj), Some(p_obj)) = (user.as_object_mut(), parsed.as_object()) {
                        for (k, v) in p_obj {
                            u_obj.insert(k.clone(), v.clone());
                        }
                    }
                    Json(user.clone()).into_response()
                },
            )
            .delete(
                move |AxumState((expected, users_map, calls_log)): AxumState<MockGotrueState>,
                      Path(user_id): Path<String>,
                      method: Method,
                      uri: Uri,
                      headers: HeaderMap,
                      body: Bytes| async move {
                    let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
                    if !record_and_check_admin(
                        &headers,
                        &method,
                        &uri,
                        &parsed,
                        &expected,
                        &calls_log,
                    ) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "message": "Invalid API key" })),
                        )
                            .into_response();
                    }
                    users_map.lock().remove(&user_id);
                    Json(json!({})).into_response()
                },
            ),
        )
        .route(
            "/settings",
            any(
                move |AxumState((_, _, calls_log)): AxumState<MockGotrueState>,
                      method: Method,
                      uri: Uri,
                      headers: HeaderMap| async move {
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    let apikey = headers
                        .get("apikey")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    calls_log.lock().push(CapturedGotrueCall {
                        method: method.to_string(),
                        path_and_query: uri.path().to_owned(),
                        authorization: auth,
                        apikey,
                        body: Value::Null,
                    });
                    Json(json!({ "external": { "email": true } })).into_response()
                },
            ),
        )
        .with_state(shared_state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock GoTrue");
    let addr = listener.local_addr().expect("mock GoTrue addr");
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    MockGotrueServer {
        base_url: loopback_url(addr.port(), ""),
        expected_admin_token,
        calls,
        handle,
    }
}

struct SeededTenantKeys {
    jwt_secret: String,
    anon_key: String,
    service_role_key: String,
    publishable_key: String,
    secret_key: String,
}

#[allow(clippy::too_many_arguments)]
fn seed_project_in_state(
    state: &ControlBffState,
    project_ref: &str,
    jwt_secret: &str,
    override_service_role_key: Option<String>,
    gotrue_url: Option<String>,
    site_url: Option<String>,
    uri_allow_list: Option<String>,
    api_port: u16,
    config: Value,
) -> SeededTenantKeys {
    let pub_key = generate_publishable_api_key().expect("pub key");
    let sec_key = generate_secret_api_key().expect("sec key");
    let anon_key = mint_hs256_project_role_jwt(project_ref, "anon", jwt_secret);
    let service_role_key = override_service_role_key
        .unwrap_or_else(|| mint_hs256_project_role_jwt(project_ref, "service_role", jwt_secret));

    let mut guard = state.mem.lock();
    guard.projects.insert(
        project_ref.to_owned(),
        ProjectCatalogEntry {
            id: Uuid::new_v4().to_string(),
            project_ref: project_ref.to_owned(),
            name: project_ref.to_owned(),
            status: "active".to_owned(),
            region: "local".to_owned(),
            db_name: format!("supa_{project_ref}"),
            db_user: format!("role_{project_ref}"),
            secret_key_hash: Some(hash_secret_api_key(&sec_key)),
            created_at_iso: "2026-12-21T00:00:00.000Z".to_owned(),
            updated_at_iso: None,
        },
    );
    guard
        .project_api_keys
        .insert(project_ref.to_owned(), (pub_key.clone(), sec_key.clone()));
    guard.project_runtime_materials.insert(
        project_ref.to_owned(),
        ProjectRuntimeMaterialRecord {
            jwt_secret: jwt_secret.to_owned(),
            anon_key: anon_key.clone(),
            service_role_key: service_role_key.clone(),
            publishable_key: pub_key.clone(),
            secret_key: sec_key.clone(),
            gotrue_url,
            postrust_port: Some(3272),
            gotrue_port: Some(9999),
            site_url,
            uri_allow_list,
            api_url: Some(loopback_url(api_port, "")),
            config,
        },
    );

    SeededTenantKeys {
        jwt_secret: jwt_secret.to_owned(),
        anon_key,
        service_role_key,
        publishable_key: pub_key,
        secret_key: sec_key,
    }
}

fn build_test_bff_state(owner_ref: Option<&str>) -> Arc<ControlBffState> {
    let sessions = StudioSessionManager::new(
        Arc::new(InMemoryStudioSessionStore::new()),
        "admin",
        "test-password",
    );
    let auth = ControlPlaneAuthResolver::new(
        Some("master-secret-token".to_owned()),
        sessions,
        Arc::new(InMemoryProjectCatalogStore::default()),
    );
    let state = ControlBffState::new(
        auth,
        None,
        Arc::new(MemoryAuditSink::new()),
        "0123456789abcdef0123456789abcdef-enc-key",
        "edge-runtime",
        loopback_url(8080, ""),
        loopback_url(9091, ""),
    )
    .with_auth_runtime_owner_ref(owner_ref.map(str::to_owned))
    .with_master_token(Some("master-secret-token".to_owned()));
    Arc::new(state)
}

async fn spawn_bff_server(state: Arc<ControlBffState>) -> (String, tokio::task::JoinHandle<()>) {
    let router = build_control_bff_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind control-bff");
    let addr = listener.local_addr().expect("control-bff addr");
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (loopback_url(addr.port(), ""), handle)
}

#[tokio::test]
async fn internal_runtime_env_repairs_stale_service_role_key_and_omits_jwt_secret_in_shared_mode() {
    let owner_ref = "supaoauthowner123456";
    let child_ref = "pylvwssudhwghrgmdbyn";
    let state = build_test_bff_state(Some(owner_ref));
    let owner_issuer = loopback_url(8100, "/auth/v1");

    seed_project_in_state(
        &state,
        owner_ref,
        "owner-gotrue-jwt-secret-key-0123456789",
        None,
        None,
        Some(loopback_url(4100, "")),
        None,
        8100,
        json!({
            "auth": {
                "oauth_server": {
                    "issuer": owner_issuer,
                    "jwt_keys": [
                        {
                            "kty": "EC",
                            "crv": "P-256",
                            "alg": "ES256",
                            "use": "sig",
                            "kid": "owner-ec-1",
                            "x": "MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4",
                            "y": "4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM",
                            "d": "870MB6gfuTJ4HtUnUvYMyJpr5eUZNP4Bk43bVdj3eAE"
                        }
                    ]
                }
            }
        }),
    );

    let stale_srk = mint_hs256_project_role_jwt(
        child_ref,
        "service_role",
        "old-rotated-away-jwt-secret-value",
    );
    let child_keys = seed_project_in_state(
        &state,
        child_ref,
        "active-child-jwt-secret-value-999999",
        Some(stale_srk.clone()),
        None,
        Some(loopback_url(5173, "")),
        None,
        8200,
        json!({}),
    );
    let enc_custom =
        encrypt_secret_if_needed("lims-custom-val", &state.secrets_encryption_key).unwrap();
    state
        .mem
        .lock()
        .project_secrets
        .entry(child_ref.to_owned())
        .or_default()
        .insert(
            "NOCR_CUSTOM_SECRET".to_owned(),
            (enc_custom, "2026-12-21T00:00:00.000Z".to_owned()),
        );

    let (base, bff_handle) = spawn_bff_server(Arc::clone(&state)).await;
    let client = reqwest::Client::new();

    let unauth = client
        .get(format!(
            "{base}/v1/projects/{child_ref}/internal/runtime-env"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    let res = client
        .get(format!(
            "{base}/v1/projects/{child_ref}/internal/runtime-env"
        ))
        .header("authorization", "Bearer master-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let revision = res
        .headers()
        .get("x-supacloud-runtime-env-revision")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    assert!(
        revision.starts_with("hmac-sha256:") && revision.len() == "hmac-sha256:".len() + 64,
        "unexpected revision header: {revision}"
    );

    let env: BTreeMap<String, String> = res.json().await.unwrap();
    assert_eq!(
        env.get("SUPACLOUD_AUTH_RUNTIME_MODE").map(String::as_str),
        Some("shared")
    );
    assert_eq!(
        env.get("SUPACLOUD_AUTH_AUTHORITY_REF").map(String::as_str),
        Some(owner_ref)
    );
    assert_eq!(
        env.get("SUPACLOUD_AUTH_ISSUER").map(String::as_str),
        Some(owner_issuer.as_str())
    );
    assert!(!env.contains_key("JWT_SECRET"));
    assert!(!env.contains_key("JWT_KEYS"));
    let jwks_raw = env.get("JWT_JWKS").expect("shared public JWT_JWKS");
    assert!(jwks_raw.contains("owner-ec-1"));
    assert!(!jwks_raw.contains("\"d\""));

    assert_eq!(
        env.get("SUPABASE_PUBLISHABLE_KEY").map(String::as_str),
        Some(child_keys.publishable_key.as_str())
    );
    assert_eq!(
        env.get("SUPABASE_SECRET_KEY").map(String::as_str),
        Some(child_keys.secret_key.as_str())
    );
    assert_eq!(
        env.get("NOCR_CUSTOM_SECRET").map(String::as_str),
        Some("lims-custom-val")
    );

    let repaired_srk = env
        .get("SUPABASE_SERVICE_ROLE_KEY")
        .expect("repaired SUPABASE_SERVICE_ROLE_KEY");
    assert_ne!(repaired_srk, &stale_srk);
    assert!(is_aligned_role_jwt(
        repaired_srk,
        child_ref,
        "service_role",
        &child_keys.jwt_secret
    ));

    bff_handle.abort();
}

#[tokio::test]
async fn shared_gotrue_admin_broker_allows_tenant_scoped_generate_link_and_blocks_cross_tenant_abuse(
) {
    let owner_ref = "supaoauthowner123456";
    let child_ref = "pylvwssudhwghrgmdbyn";
    let owner_jwt_secret = "owner-gotrue-jwt-secret-key-0123456789";
    let owner_expected_srk =
        mint_hs256_project_role_jwt(owner_ref, "service_role", owner_jwt_secret);

    let mock_gotrue = spawn_mock_gotrue(owner_expected_srk.clone()).await;
    let state = build_test_bff_state(Some(owner_ref));

    let owner_keys = seed_project_in_state(
        &state,
        owner_ref,
        owner_jwt_secret,
        Some(owner_expected_srk),
        Some(mock_gotrue.base_url.clone()),
        Some(loopback_url(4100, "")),
        None,
        8100,
        json!({
            "protected_admin_emails": ["platform-owner@localhost"]
        }),
    );

    let child_site = loopback_url(5173, "");
    let child_allow = format!("{}/**", loopback_url(5173, ""));
    let child_callback = loopback_url(5173, "/auth/callback");
    let child_verify_prefix = loopback_url(8200, "/auth/v1/verify?");
    let untrusted_redirect = loopback_url(6666, "/untrusted-callback");

    let child_keys = seed_project_in_state(
        &state,
        child_ref,
        "child-distinct-jwt-secret-9876543210",
        None,
        None,
        Some(child_site),
        Some(child_allow),
        8200,
        json!({}),
    );

    let (base, bff_handle) = spawn_bff_server(Arc::clone(&state)).await;
    let client = reqwest::Client::new();

    for cred in [&child_keys.service_role_key, &child_keys.secret_key] {
        let resp = client
            .post(format!("{base}/auth/v1/admin/generate_link"))
            .header("x-supacloud-project-ref", child_ref)
            .header("apikey", cred)
            .header("authorization", format!("Bearer {cred}"))
            .json(&json!({
                "type": "magiclink",
                "email": "lims-operator@localhost",
                "options": { "redirectTo": child_callback }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["email_otp"], json!("654321"));
        assert_eq!(body["redirect_to"], json!(child_callback));
        let action_link = body["action_link"].as_str().unwrap_or("");
        assert!(
            action_link.starts_with(&child_verify_prefix),
            "expected action_link rewritten to child project origin, got: {action_link}"
        );
    }

    let bad_redirect = client
        .post(format!("{base}/auth/v1/admin/generate_link"))
        .header("x-supacloud-project-ref", child_ref)
        .header("apikey", &child_keys.service_role_key)
        .header(
            "authorization",
            format!("Bearer {}", child_keys.service_role_key),
        )
        .json(&json!({
            "type": "magiclink",
            "email": "lims-operator@localhost",
            "redirect_to": untrusted_redirect
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_redirect.status(), reqwest::StatusCode::FORBIDDEN);
    assert_eq!(
        bad_redirect.json::<Value>().await.unwrap()["code"],
        json!("SHARED_AUTH_ADMIN_REDIRECT_FORBIDDEN")
    );

    let protected_attempt = client
        .post(format!("{base}/auth/v1/admin/generate_link"))
        .header("x-supacloud-project-ref", child_ref)
        .header("apikey", &child_keys.service_role_key)
        .json(&json!({
            "type": "magiclink",
            "email": "platform-owner@localhost"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(protected_attempt.status(), reqwest::StatusCode::FORBIDDEN);
    assert_eq!(
        protected_attempt.json::<Value>().await.unwrap()["code"],
        json!("SHARED_AUTH_ADMIN_PROTECTED_USER")
    );

    let create_res = client
        .post(format!("{base}/auth/v1/admin/users"))
        .header("x-supacloud-project-ref", child_ref)
        .header("apikey", &child_keys.secret_key)
        .json(&json!({
            "email": "lab-analyst@localhost",
            "email_confirm": true,
            "role": "supabase_admin",
            "app_metadata": { "platform_admin": true, "tenant_tag": "lims" },
            "user_metadata": { "display_name": "Analyst A" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_res.status(), reqwest::StatusCode::OK);
    let created_user: Value = create_res.json().await.unwrap();
    let created_id = created_user["id"].as_str().unwrap().to_owned();
    assert_eq!(created_user["role"], json!("authenticated"));
    assert_eq!(
        created_user["app_metadata"]["source_project_ref"],
        json!(child_ref)
    );
    assert!(created_user["app_metadata"].get("platform_admin").is_none());

    let meta_update = client
        .put(format!("{base}/auth/v1/admin/users/{created_id}"))
        .header("x-supacloud-project-ref", child_ref)
        .header("apikey", &child_keys.service_role_key)
        .json(&json!({
            "user_metadata": { "display_name": "Analyst A2" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(meta_update.status(), reqwest::StatusCode::OK);

    let pw_update = client
        .put(format!("{base}/auth/v1/admin/users/{created_id}"))
        .header("x-supacloud-project-ref", child_ref)
        .header("apikey", &child_keys.service_role_key)
        .json(&json!({ "password": "updated-password-123" }))
        .send()
        .await
        .unwrap();
    assert_eq!(pw_update.status(), reqwest::StatusCode::FORBIDDEN);
    assert_eq!(
        pw_update.json::<Value>().await.unwrap()["code"],
        json!("SHARED_AUTH_ADMIN_SCOPE_FORBIDDEN")
    );

    let foreign_update = client
        .put(format!(
            "{base}/auth/v1/admin/users/00000000-0000-4000-8000-0000000000bb"
        ))
        .header("x-supacloud-project-ref", child_ref)
        .header("apikey", &child_keys.service_role_key)
        .json(&json!({ "user_metadata": { "dept": "cross-tenant" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(foreign_update.status(), reqwest::StatusCode::FORBIDDEN);

    let list_res = client
        .get(format!("{base}/auth/v1/admin/users"))
        .header("x-supacloud-project-ref", child_ref)
        .header("apikey", &child_keys.service_role_key)
        .send()
        .await
        .unwrap();
    assert_eq!(list_res.status(), reqwest::StatusCode::FORBIDDEN);

    let del_res = client
        .delete(format!("{base}/auth/v1/admin/users/{created_id}"))
        .header("x-supacloud-project-ref", child_ref)
        .header("apikey", &child_keys.service_role_key)
        .send()
        .await
        .unwrap();
    assert_eq!(del_res.status(), reqwest::StatusCode::FORBIDDEN);

    let anon_admin = client
        .post(format!("{base}/auth/v1/admin/generate_link"))
        .header("x-supacloud-project-ref", child_ref)
        .header("apikey", &child_keys.publishable_key)
        .json(&json!({ "type": "magiclink", "email": "lims-operator@localhost" }))
        .send()
        .await
        .unwrap();
    assert_eq!(anon_admin.status(), reqwest::StatusCode::UNAUTHORIZED);

    let mismatch_key = client
        .post(format!("{base}/auth/v1/admin/generate_link"))
        .header("x-supacloud-project-ref", child_ref)
        .header("apikey", &owner_keys.secret_key)
        .json(&json!({ "type": "magiclink", "email": "lims-operator@localhost" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mismatch_key.status(), reqwest::StatusCode::UNAUTHORIZED);

    mock_gotrue.calls.lock().clear();
    let settings_res = client
        .get(format!("{base}/auth/v1/settings"))
        .header("x-supacloud-project-ref", child_ref)
        .header("apikey", &child_keys.service_role_key)
        .send()
        .await
        .unwrap();
    assert_eq!(settings_res.status(), reqwest::StatusCode::OK);
    {
        let calls = mock_gotrue.calls.lock();
        let last = calls.last().expect("forwarded /settings call");
        assert_eq!(last.method, "GET");
        assert_eq!(last.path_and_query, "/settings");
        assert_eq!(last.apikey.as_deref(), Some(owner_keys.anon_key.as_str()));
        let expected_auth = format!("Bearer {}", owner_keys.anon_key);
        assert_eq!(last.authorization.as_deref(), Some(expected_auth.as_str()));
        assert_eq!(last.body, Value::Null);
        assert_ne!(
            last.apikey.as_deref(),
            Some(mock_gotrue.expected_admin_token.as_str())
        );
    }

    let owner_list = client
        .get(format!("{base}/auth/v1/admin/users"))
        .header("x-supacloud-project-ref", owner_ref)
        .header("apikey", &owner_keys.secret_key)
        .send()
        .await
        .unwrap();
    assert_eq!(owner_list.status(), reqwest::StatusCode::OK);

    let owner_del = client
        .delete(format!(
            "{base}/auth/v1/admin/users/{created_id}?should_soft_delete=true"
        ))
        .header("x-supacloud-project-ref", owner_ref)
        .header("apikey", &owner_keys.secret_key)
        .send()
        .await
        .unwrap();
    assert_eq!(owner_del.status(), reqwest::StatusCode::OK);
    let fence = state
        .mem
        .lock()
        .deletion_fences
        .get(&(owner_ref.to_owned(), created_id))
        .cloned()
        .expect("2-phase deletion fence recorded");
    assert_eq!(fence.status, UserDeletionFenceStatus::Deleted);
    assert!(fence.should_soft_delete);

    mock_gotrue.calls.lock().clear();
    let authority = base.strip_prefix("http://").unwrap_or(&base);
    for bad_path in [
        "/auth/v1/%61dmin/users",
        "/auth/v1/settings/%2e%2e/admin/users",
    ] {
        // Send the raw request target so the HTTP client does not normalize
        // URL dot segments before the server can reject the ambiguous path.
        let mut stream = tokio::net::TcpStream::connect(authority).await.unwrap();
        let request = format!(
            "GET {bad_path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nx-supacloud-project-ref: {owner_ref}\r\napikey: {}\r\n\r\n",
            owner_keys.secret_key
        );
        tokio::io::AsyncWriteExt::write_all(&mut stream, request.as_bytes())
            .await
            .unwrap();
        let mut raw = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(&mut stream, &mut raw)
            .await
            .unwrap();
        let response = String::from_utf8_lossy(&raw);
        let status = response
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .and_then(|code| reqwest::StatusCode::from_u16(code).ok())
            .unwrap_or(reqwest::StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(status, reqwest::StatusCode::BAD_REQUEST, "path {bad_path}");
    }
    let dbl_slash = client
        .get(format!("{base}/auth/v1//admin/users"))
        .header("x-supacloud-project-ref", owner_ref)
        .header("apikey", &owner_keys.secret_key)
        .send()
        .await
        .unwrap();
    assert!(matches!(
        dbl_slash.status(),
        reqwest::StatusCode::BAD_REQUEST | reqwest::StatusCode::NOT_FOUND
    ));
    let mixed_admin = client
        .get(format!("{base}/auth/v1/admin/users"))
        .header("x-supacloud-project-ref", owner_ref)
        .header("apikey", &owner_keys.secret_key)
        .header("authorization", "Bearer end-user-session-token")
        .send()
        .await
        .unwrap();
    assert_eq!(mixed_admin.status(), reqwest::StatusCode::UNAUTHORIZED);
    assert!(mock_gotrue.calls.lock().is_empty());

    bff_handle.abort();
    mock_gotrue.handle.abort();
}

#[test]
fn normalize_auth_subpath_rejects_encoded_and_ambiguous_admin_bypasses() {
    for invalid in [
        "/auth/v1/%61dmin/users",
        "/auth/v1//admin/users",
        "/auth/v1/admin//users",
        "/auth/v1/settings/%2e%2e/admin",
        "/auth/v1/admin\\users",
    ] {
        assert!(
            normalize_auth_subpath(invalid).is_err(),
            "expected {invalid} to be rejected"
        );
    }
    assert!(is_admin_subpath("/admin/users"));
    assert!(is_admin_subpath("/Admin/users"));
    assert!(
        parse_admin_user_id_path("/Admin/Users/11111111-1111-4111-8111-111111111111").is_some()
    );
}

fn test_state_with_tenants_dir(dir: &std::path::Path) -> Arc<ControlBffState> {
    let mut state = build_test_bff_state(None);
    Arc::get_mut(&mut state)
        .expect("unique test state")
        .tenants_dir = dir.to_path_buf();
    state
}

fn mint_role_jwt_with_exp(
    project_ref: &str,
    role: &str,
    jwt_secret: &str,
    exp: Option<i64>,
) -> String {
    let now = (system_time_to_ms(SystemTime::now()) / 1000) as i64;
    let mut claims = json!({
        "iss": "supabase",
        "ref": project_ref,
        "role": role,
        "iat": now,
    });
    if let Some(exp) = exp {
        claims["exp"] = json!(exp);
    }
    jsonwebtoken::encode(
        &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(jwt_secret.as_bytes()).unwrap(),
    )
    .expect("mint test token")
}

#[allow(clippy::too_many_arguments)]
fn write_tenant_auth_env(
    dir: &std::path::Path,
    project_ref: &str,
    legacy_enabled: bool,
    anon_key: Option<&str>,
    service_role_key: Option<&str>,
    jwt_keys: Option<&str>,
    issuer: Option<&str>,
) {
    let mut lines = vec![
        "SUPACLOUD_AUTH_RUNTIME_MODE=local".to_owned(),
        format!("SUPACLOUD_AUTH_AUTHORITY_REF={project_ref}"),
        format!(
            "SUPACLOUD_LEGACY_API_KEYS_ENABLED={}",
            if legacy_enabled { "true" } else { "false" }
        ),
    ];
    if let Some(value) = anon_key {
        lines.push(format!("SUPABASE_ANON_KEY='{value}'"));
    }
    if let Some(value) = service_role_key {
        lines.push(format!("SUPABASE_SERVICE_ROLE_KEY='{value}'"));
    }
    if let Some(value) = jwt_keys {
        lines.push(format!("JWT_KEYS='{value}'"));
    }
    if let Some(value) = issuer {
        lines.push(format!("SUPACLOUD_AUTH_ISSUER='{value}'"));
    }
    std::fs::write(
        dir.join(format!("{project_ref}.env")),
        format!("{}\n", lines.join("\n")),
    )
    .unwrap();
}

#[tokio::test]
async fn legacy_key_classification_requires_active_registration_and_unexpired_metadata() {
    let tmp = tempfile::tempdir().unwrap();
    let state = test_state_with_tenants_dir(tmp.path());
    let project_ref = "legacytestproject001";
    let jwt_secret = "legacy-registration-jwt-secret-0123456789";
    let keys = seed_project_in_state(
        &state,
        project_ref,
        jwt_secret,
        None,
        None,
        None,
        None,
        8100,
        json!({}),
    );
    write_tenant_auth_env(
        tmp.path(),
        project_ref,
        true,
        Some(&keys.anon_key),
        Some(&keys.service_role_key),
        None,
        None,
    );
    let material = load_project_material(&state, project_ref).await.unwrap();
    assert_eq!(
        classify_project_credential(&keys.anon_key, &material),
        Ok(CredentialRole::Anon)
    );
    assert_eq!(
        classify_project_credential(&keys.service_role_key, &material),
        Ok(CredentialRole::ServiceRole)
    );

    // Any signed role JWT that is not the registered project key is rejected.
    let now = (system_time_to_ms(SystemTime::now()) / 1000) as i64;
    let unregistered =
        mint_role_jwt_with_exp(project_ref, "service_role", jwt_secret, Some(now + 600));
    assert!(classify_project_credential(&unregistered, &material).is_err());

    // A registered key must still carry a valid, unexpired HS256 exp claim.
    let expired_ref = "legacyexpiredproject";
    let expired = mint_role_jwt_with_exp(expired_ref, "service_role", jwt_secret, Some(now - 60));
    let expired_keys = seed_project_in_state(
        &state,
        expired_ref,
        jwt_secret,
        Some(expired.clone()),
        None,
        None,
        None,
        8101,
        json!({}),
    );
    write_tenant_auth_env(
        tmp.path(),
        expired_ref,
        true,
        Some(&expired_keys.anon_key),
        Some(&expired),
        None,
        None,
    );
    let expired_material = load_project_material(&state, expired_ref).await.unwrap();
    assert!(classify_project_credential(&expired, &expired_material).is_err());

    let no_exp_ref = "legacynoexpproject01";
    let no_exp = mint_role_jwt_with_exp(no_exp_ref, "service_role", jwt_secret, None);
    let no_exp_keys = seed_project_in_state(
        &state,
        no_exp_ref,
        jwt_secret,
        Some(no_exp.clone()),
        None,
        None,
        None,
        8102,
        json!({}),
    );
    write_tenant_auth_env(
        tmp.path(),
        no_exp_ref,
        true,
        Some(&no_exp_keys.anon_key),
        Some(&no_exp),
        None,
        None,
    );
    let no_exp_material = load_project_material(&state, no_exp_ref).await.unwrap();
    assert!(classify_project_credential(&no_exp, &no_exp_material).is_err());

    // Explicit tenant-env rotation supersedes the stale DB registration.
    let rotated = mint_role_jwt_with_exp(project_ref, "service_role", jwt_secret, Some(now + 900));
    write_tenant_auth_env(
        tmp.path(),
        project_ref,
        true,
        Some(&keys.anon_key),
        Some(&rotated),
        None,
        None,
    );
    let rotated_material = load_project_material(&state, project_ref).await.unwrap();
    assert!(classify_project_credential(&keys.service_role_key, &rotated_material).is_err());
    assert_eq!(
        classify_project_credential(&rotated, &rotated_material),
        Ok(CredentialRole::ServiceRole)
    );

    // Retirement rejects legacy registrations while keeping opaque keys.
    write_tenant_auth_env(
        tmp.path(),
        project_ref,
        false,
        Some(&keys.anon_key),
        Some(&keys.service_role_key),
        None,
        None,
    );
    let retired_material = load_project_material(&state, project_ref).await.unwrap();
    assert!(classify_project_credential(&keys.anon_key, &retired_material).is_err());
    assert!(classify_project_credential(&keys.service_role_key, &retired_material).is_err());
    assert_eq!(
        classify_project_credential(&keys.publishable_key, &retired_material),
        Ok(CredentialRole::Anon)
    );
}

#[tokio::test]
async fn gotrue_admin_exchange_signs_es256_for_local_authority_and_honors_retirement() {
    let tmp = tempfile::tempdir().unwrap();
    let state = test_state_with_tenants_dir(tmp.path());
    let owner_ref = "owneradminproject001";
    let jwt_secret = "owner-admin-exchange-jwt-secret-0123456789";
    let x = "MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4";
    let y = "4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM";
    let d = "870MB6gfuTJ4HtUnUvYMyJpr5eUZNP4Bk43bVdj3eAE";
    let signer = json!({
        "kty": "EC",
        "crv": "P-256",
        "alg": "ES256",
        "use": "sig",
        "key_ops": ["sign"],
        "kid": "admin-ec-1",
        "x": x,
        "y": y,
        "d": d,
    });

    let captured: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let mock_capture = Arc::clone(&captured);
    let mock_gotrue = Router::new().route(
        "/admin/users",
        get(move |headers: HeaderMap| {
            let mock_capture = Arc::clone(&mock_capture);
            async move {
                if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
                    mock_capture.lock().push(auth.to_owned());
                }
                Json(json!({"users": [], "total": 0}))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_gotrue).await;
    });

    let keys = seed_project_in_state(
        &state,
        owner_ref,
        jwt_secret,
        None,
        Some(loopback_url(mock_addr.port(), "")),
        None,
        None,
        8100,
        json!({}),
    );
    let jwt_keys = serde_json::to_string(&vec![signer]).unwrap();
    write_tenant_auth_env(
        tmp.path(),
        owner_ref,
        true,
        Some(&keys.anon_key),
        Some(&keys.service_role_key),
        Some(&jwt_keys),
        Some("https://owner.example/auth/v1/"),
    );

    let (base, bff_handle) = spawn_bff_server(Arc::clone(&state)).await;
    let client = reqwest::Client::new();
    let res = client
        .get(format!("{base}/auth/v1/admin/users"))
        .header("x-supacloud-project-ref", owner_ref)
        .header("apikey", &keys.service_role_key)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let auth = captured.lock().pop().expect("forwarded admin request");
    let token = auth.strip_prefix("Bearer ").expect("bearer admin token");
    let decoded = jsonwebtoken::decode::<Value>(
        token,
        &jsonwebtoken::DecodingKey::from_ec_components(x, y).unwrap(),
        &jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::ES256),
    )
    .unwrap();
    assert_eq!(decoded.header.kid.as_deref(), Some("admin-ec-1"));
    assert_eq!(decoded.claims["role"], json!("service_role"));
    assert_eq!(decoded.claims["ref"], json!(owner_ref));
    assert_eq!(
        decoded.claims["iss"],
        json!("https://owner.example/auth/v1")
    );
    assert_eq!(
        decoded.claims["exp"].as_i64().unwrap() - decoded.claims["iat"].as_i64().unwrap(),
        300
    );

    // Pre-OIDC local Auth with legacy keys retired has no admin exchange token.
    write_tenant_auth_env(tmp.path(), owner_ref, false, None, None, None, None);
    let res = client
        .get(format!("{base}/auth/v1/admin/users"))
        .header("x-supacloud-project-ref", owner_ref)
        .header("apikey", &keys.secret_key)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::SERVICE_UNAVAILABLE);
    let res = client
        .get(format!("{base}/auth/v1/admin/users"))
        .header("x-supacloud-project-ref", owner_ref)
        .header("apikey", &keys.service_role_key)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::UNAUTHORIZED);

    bff_handle.abort();
    mock_handle.abort();
}

#[tokio::test]
async fn oauth_clients_management_routes_proxy_to_live_gotrue_with_es256_admin_token() {
    type CapturedOAuthRequest = (String, String, Option<String>, Option<Value>);
    let client_id = "bb855c77-b8e5-4bb1-acad-b943eeb9f150";
    let captured: Arc<Mutex<Vec<CapturedOAuthRequest>>> = Arc::new(Mutex::new(Vec::new()));
    let cap_clone = Arc::clone(&captured);

    let mock_router = axum::Router::new().fallback(move |req: axum::extract::Request| {
        let cap = Arc::clone(&cap_clone);
        async move {
            let method = req.method().as_str().to_owned();
            let path = req.uri().path().to_owned();
            let auth = req
                .headers()
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let bytes = axum::body::to_bytes(req.into_body(), 64 * 1024)
                .await
                .unwrap_or_default();
            let body_json = if bytes.is_empty() {
                None
            } else {
                serde_json::from_slice::<Value>(&bytes).ok()
            };
            cap.lock()
                .push((method.clone(), path.clone(), auth, body_json.clone()));

            if method == "GET" && path == "/admin/oauth/clients" {
                return (
                    StatusCode::OK,
                    Json(json!({
                        "clients": [{
                            "client_id": client_id,
                            "client_name": "SupAuth Admin Console",
                            "client_type": "public",
                            "redirect_uris": ["https://auth.xai.xigu.team/admin"]
                        }]
                    })),
                )
                    .into_response();
            }
            if method == "GET" && path == format!("/admin/oauth/clients/{client_id}") {
                return (
                    StatusCode::OK,
                    Json(json!({
                        "client_id": client_id,
                        "client_name": "SupAuth Admin Console",
                        "client_type": "public",
                        "redirect_uris": ["https://auth.xai.xigu.team/admin"]
                    })),
                )
                    .into_response();
            }
            if method == "POST" && path == "/admin/oauth/clients" {
                let mut created = body_json.unwrap_or_else(|| json!({}));
                created["client_id"] = json!(client_id);
                return (StatusCode::CREATED, Json(created)).into_response();
            }
            if method == "PUT" && path == format!("/admin/oauth/clients/{client_id}") {
                let mut updated = body_json.unwrap_or_else(|| json!({}));
                updated["client_id"] = json!(client_id);
                return (StatusCode::OK, Json(updated)).into_response();
            }
            if method == "POST"
                && path == format!("/admin/oauth/clients/{client_id}/regenerate_secret")
            {
                return (
                    StatusCode::OK,
                    Json(json!({
                        "client_id": client_id,
                        "client_secret": "sboas_rotated_secret"
                    })),
                )
                    .into_response();
            }
            if method == "DELETE" && path == format!("/admin/oauth/clients/{client_id}") {
                return StatusCode::NO_CONTENT.into_response();
            }
            (StatusCode::NOT_FOUND, Json(json!({ "msg": "not found" }))).into_response()
        }
    });

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_router).await;
    });

    let tmp = tempfile::tempdir().unwrap();
    let state = test_state_with_tenants_dir(tmp.path());
    let owner_ref = "lhevaxecbonjjdbardgi";
    let x = "MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4";
    let y = "4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM";
    let d = "870MB6gfuTJ4HtUnUvYMyJpr5eUZNP4Bk43bVdj3eAE";
    let signer = json!({
        "kty": "EC",
        "crv": "P-256",
        "alg": "ES256",
        "use": "sig",
        "key_ops": ["sign"],
        "kid": "oauth-ec-1",
        "x": x,
        "y": y,
        "d": d,
    });
    let keys = seed_project_in_state(
        &state,
        owner_ref,
        "owner-jwt-secret-oauth-test-9999",
        None,
        Some(loopback_url(mock_addr.port(), "")),
        Some("https://auth.xai.xigu.team".to_owned()),
        None,
        8100,
        json!({}),
    );
    let jwt_keys = serde_json::to_string(&vec![signer]).unwrap();
    write_tenant_auth_env(
        tmp.path(),
        owner_ref,
        true,
        Some(&keys.anon_key),
        Some(&keys.service_role_key),
        Some(&jwt_keys),
        Some("https://auth.xai.xigu.team/auth/v1"),
    );

    let (base, bff_handle) = spawn_bff_server(Arc::clone(&state)).await;
    let client = reqwest::Client::new();

    // 1. List clients
    let res = client
        .get(format!("{base}/v1/projects/{owner_ref}/auth/oauth-clients"))
        .header("authorization", "Bearer master-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let listed: Value = res.json().await.unwrap();
    assert_eq!(listed["clients"][0]["client_id"], json!(client_id));

    // Verify ES256 admin JWT was minted for GoTrue
    let (_, _, auth_header, _) = captured.lock().last().cloned().unwrap();
    let token = auth_header
        .as_deref()
        .and_then(|v| v.strip_prefix("Bearer "))
        .expect("bearer ES256 token");
    let decoded = jsonwebtoken::decode::<Value>(
        token,
        &jsonwebtoken::DecodingKey::from_ec_components(x, y).unwrap(),
        &jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::ES256),
    )
    .unwrap();
    assert_eq!(decoded.claims["role"], json!("service_role"));

    // 2. Get single client
    let res = client
        .get(format!(
            "{base}/v1/projects/{owner_ref}/auth/oauth-clients/{client_id}"
        ))
        .header("authorization", "Bearer master-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let got: Value = res.json().await.unwrap();
    assert_eq!(got["client_name"], json!("SupAuth Admin Console"));

    // 3. Create public client normalizes auth method & empty client_secret
    let res = client
        .post(format!("{base}/v1/projects/{owner_ref}/auth/oauth-clients"))
        .header("authorization", "Bearer master-secret-token")
        .json(&json!({
            "client_name": "New Public App",
            "client_type": "public",
            "redirect_uris": ["https://app.xai.xigu.team/callback"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::CREATED);
    let created: Value = res.json().await.unwrap();
    assert_eq!(created["token_endpoint_auth_method"], json!("none"));
    assert_eq!(created["client_secret"], json!(""));

    // 4. PATCH forwards as PUT to GoTrue
    let res = client
        .patch(format!(
            "{base}/v1/projects/{owner_ref}/auth/oauth-clients/{client_id}"
        ))
        .header("authorization", "Bearer master-secret-token")
        .json(&json!({ "client_name": "Updated Admin Console" }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let (put_method, put_path, _, _) = captured.lock().last().cloned().unwrap();
    assert_eq!(put_method, "PUT");
    assert_eq!(put_path, format!("/admin/oauth/clients/{client_id}"));

    // 5. Regenerate secret forwards to /regenerate_secret
    let res = client
        .post(format!(
            "{base}/v1/projects/{owner_ref}/auth/oauth-clients/{client_id}/regenerate-secret"
        ))
        .header("authorization", "Bearer master-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::OK);
    let regen: Value = res.json().await.unwrap();
    assert_eq!(regen["client_secret"], json!("sboas_rotated_secret"));

    // 6. Delete forwards to DELETE and preserves 204
    let res = client
        .delete(format!(
            "{base}/v1/projects/{owner_ref}/auth/oauth-clients/{client_id}"
        ))
        .header("authorization", "Bearer master-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::NO_CONTENT);

    // 7. Invalid UUID client_id is rejected before hitting GoTrue
    let count_before = captured.lock().len();
    let res = client
        .get(format!(
            "{base}/v1/projects/{owner_ref}/auth/oauth-clients/not-a-uuid"
        ))
        .header("authorization", "Bearer master-secret-token")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), reqwest::StatusCode::BAD_REQUEST);
    assert_eq!(captured.lock().len(), count_before);

    bff_handle.abort();
    mock_handle.abort();
}

#[tokio::test]
async fn proxy_auth_v1_forwards_trusted_client_ip_and_blocks_untrusted_remote_spoofing() {
    type CapturedHeaders = Arc<Mutex<Vec<(String, String, Option<String>)>>>;
    let captured: CapturedHeaders = Arc::new(Mutex::new(Vec::new()));
    let cap_clone = Arc::clone(&captured);
    let mock_gotrue = Router::new().route(
        "/settings",
        get(move |headers: HeaderMap| {
            let cap = Arc::clone(&cap_clone);
            async move {
                let xff = headers
                    .get("x-forwarded-for")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let real_ip = headers
                    .get("x-real-ip")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let proto = headers
                    .get("x-forwarded-proto")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                cap.lock().push((xff, real_ip, proto));
                Json(json!({ "ok": true }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_gotrue).await;
    });

    let state = build_test_bff_state(None);
    let project_ref = "clientiptestproj0001";
    let keys = seed_project_in_state(
        &state,
        project_ref,
        "client-ip-test-jwt-secret-0123456789",
        None,
        Some(loopback_url(mock_addr.port(), "")),
        None,
        None,
        8100,
        json!({}),
    );

    // 1. Loopback trusted reverse proxy (Pingap) -> real client IP & https proto are forwarded to GoTrue
    let mut trusted_req = axum::http::Request::builder()
        .method(Method::GET)
        .uri("/auth/v1/settings")
        .header("x-supacloud-project-ref", project_ref)
        .header("apikey", &keys.publishable_key)
        .header("x-forwarded-for", "203.0.113.77, 127.0.0.1")
        .header("x-real-ip", "203.0.113.77")
        .header("x-forwarded-proto", "https")
        .body(Body::empty())
        .unwrap();
    trusted_req
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(
            "127.0.0.1:51234".parse::<std::net::SocketAddr>().unwrap(),
        ));
    let resp1 = proxy_auth_v1(State(Arc::clone(&state)), trusted_req).await;
    assert_eq!(resp1.status(), StatusCode::OK);
    let (xff1, real1, proto1) = captured.lock().pop().expect("captured trusted call");
    assert_eq!(xff1, "203.0.113.77");
    assert_eq!(real1, "203.0.113.77");
    assert_eq!(proto1.as_deref(), Some("https"));

    // 2. Direct connection from an untrusted non-loopback peer -> spoofed XFF is ignored
    let mut untrusted_req = axum::http::Request::builder()
        .method(Method::GET)
        .uri("/auth/v1/settings")
        .header("x-supacloud-project-ref", project_ref)
        .header("apikey", &keys.publishable_key)
        .header("x-forwarded-for", "203.0.113.77")
        .header("x-real-ip", "203.0.113.77")
        .header("x-forwarded-proto", "https")
        .body(Body::empty())
        .unwrap();
    untrusted_req
        .extensions_mut()
        .insert(axum::extract::ConnectInfo(
            "198.51.100.88:50000"
                .parse::<std::net::SocketAddr>()
                .unwrap(),
        ));
    let resp2 = proxy_auth_v1(State(Arc::clone(&state)), untrusted_req).await;
    assert_eq!(resp2.status(), StatusCode::OK);
    let (xff2, real2, proto2) = captured.lock().pop().expect("captured untrusted call");
    assert_eq!(xff2, "198.51.100.88");
    assert_eq!(real2, "198.51.100.88");
    assert_eq!(proto2, None);

    mock_handle.abort();
}

#[tokio::test]
async fn proxy_auth_v1_accepts_grace_window_publishable_key_and_resolves_per_tenant_shared_marker()
{
    let seen_calls = Arc::new(parking_lot::Mutex::new(0usize));
    let seen_clone = Arc::clone(&seen_calls);
    let mock_gotrue = Router::new().route(
        "/settings",
        get(move || {
            let counter = Arc::clone(&seen_clone);
            async move {
                *counter.lock() += 1;
                Json(json!({ "external": { "email": true } }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mock_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_gotrue).await;
    });

    let tmp = tempfile::tempdir().unwrap();
    let owner_ref = "ownerauth12345678901";
    let sub_ref = "subshared12345678901";
    // Per-tenant shared marker WITHOUT setting global `state.auth_runtime_owner_ref`
    std::fs::write(
        tmp.path().join(format!("{sub_ref}_gotrue.shared")),
        format!("{owner_ref}\n"),
    )
    .unwrap();

    let mut raw_state = build_test_bff_state(None);
    if let Some(inner) = Arc::get_mut(&mut raw_state) {
        inner.tenants_dir = tmp.path().to_path_buf();
    }
    let state = raw_state;
    let _owner_keys = seed_project_in_state(
        &state,
        owner_ref,
        "owner-jwt-secret-0123456789abcdef",
        None,
        Some(loopback_url(addr.port(), "")),
        None,
        None,
        8101,
        json!({}),
    );
    let sub_keys = seed_project_in_state(
        &state,
        sub_ref,
        "sub-jwt-secret-0123456789abcdef01",
        None,
        None,
        None,
        None,
        8102,
        json!({}),
    );
    let old_pub = sub_keys.publishable_key.clone();

    let (mode, resolved_owner) =
        crate::runtime_material::resolve_auth_runtime_mode(&state, sub_ref);
    assert_eq!(mode, crate::runtime_material::AuthRuntimeMode::Shared);
    assert_eq!(resolved_owner, owner_ref);

    // Rotate sub_ref keys with default grace period -> old publishable key still authenticates!
    let mut admin_headers = HeaderMap::new();
    admin_headers.insert(
        axum::http::header::AUTHORIZATION,
        "Bearer master-secret-token".parse().unwrap(),
    );
    let rot_res = crate::orgs_and_projects::rotate_project_api_keys(
        State(Arc::clone(&state)),
        axum::extract::Path(sub_ref.to_owned()),
        Method::POST,
        format!("/v1/projects/{sub_ref}/api-keys/rotate")
            .parse()
            .unwrap(),
        admin_headers.clone(),
        axum::body::Bytes::new(),
    )
    .await;
    assert_eq!(rot_res.status(), StatusCode::OK);

    let grace_req = axum::http::Request::builder()
        .method(Method::GET)
        .uri("/auth/v1/settings")
        .header("apikey", &old_pub)
        .body(Body::empty())
        .unwrap();
    let grace_resp = proxy_auth_v1(State(Arc::clone(&state)), grace_req).await;
    assert_eq!(grace_resp.status(), StatusCode::OK);
    assert_eq!(*seen_calls.lock(), 1);

    // Rotate again with `grace_period_seconds: 0` -> previous key is immediately rejected with 401
    let rot_zero = crate::orgs_and_projects::rotate_project_api_keys(
        State(Arc::clone(&state)),
        axum::extract::Path(sub_ref.to_owned()),
        Method::POST,
        format!("/v1/projects/{sub_ref}/api-keys/rotate")
            .parse()
            .unwrap(),
        admin_headers,
        axum::body::Bytes::from_static(br#"{"grace_period_seconds":0}"#),
    )
    .await;
    assert_eq!(rot_zero.status(), StatusCode::OK);

    let expired_req = axum::http::Request::builder()
        .method(Method::GET)
        .uri("/auth/v1/settings")
        .header("apikey", &old_pub)
        .body(Body::empty())
        .unwrap();
    let expired_resp = proxy_auth_v1(State(Arc::clone(&state)), expired_req).await;
    assert_eq!(expired_resp.status(), StatusCode::UNAUTHORIZED);

    mock_handle.abort();
}

#[tokio::test]
async fn auth_v1_resolves_project_from_configured_custom_hostname_without_project_ref_header() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gotrue_port = listener.local_addr().unwrap().port();
    let mock_gotrue = Router::new().route(
        "/settings",
        get(|| async { Json(json!({ "external": { "email": true } })) }),
    );
    let mock_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_gotrue).await;
    });

    let state = build_test_bff_state(None);
    let project_ref = "dglewlzugrtygzysqrce";
    let keys = seed_project_in_state(
        &state,
        project_ref,
        "custom-domain-jwt-secret-0123456789abcdef",
        None,
        Some(loopback_url(gotrue_port, "")),
        None,
        None,
        8105,
        json!({
            "custom_hostname": "sapi.seagoo.top"
        }),
    );

    let req = axum::http::Request::builder()
        .method(Method::GET)
        .uri("/auth/v1/settings")
        .header("host", "sapi.seagoo.top")
        .header("apikey", &keys.anon_key)
        .body(Body::empty())
        .unwrap();
    let resp = proxy_auth_v1(State(Arc::clone(&state)), req).await;
    assert_eq!(
        resp.status(),
        StatusCode::OK,
        "custom_hostname Host header must resolve /auth/v1 tenant without x-supacloud-project-ref"
    );

    mock_handle.abort();
}

#[tokio::test]
async fn auth_v1_ignores_spoofed_forwarded_host_and_untrusted_project_ref_and_fails_closed_on_ambiguity(
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gotrue_port = listener.local_addr().unwrap().port();
    let mock_gotrue = Router::new().route(
        "/settings",
        get(|headers: HeaderMap| async move {
            let xfh = headers
                .get("x-forwarded-host")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_owned();
            Json(json!({ "xfh": xfh }))
        }),
    );
    let mock_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_gotrue).await;
    });

    let state = build_test_bff_state(None);
    let project_a = "dglewlzugrtygzysqrce";
    let keys_a = seed_project_in_state(
        &state,
        project_a,
        "custom-domain-jwt-secret-a-0123456789abcdef",
        None,
        Some(loopback_url(gotrue_port, "")),
        None,
        None,
        8106,
        json!({ "custom_hostname": "sapi.seagoo.top" }),
    );

    // 1. Forged X-Forwarded-Host and untrusted ConnectInfo x-supacloud-project-ref must NOT hijack Host: sapi.seagoo.top
    let mut req = axum::http::Request::builder()
        .method(Method::GET)
        .uri("/auth/v1/settings")
        .header("host", "sapi.seagoo.top")
        .header("x-forwarded-host", "aaaaaaaaaaaaaaaaaaaa.attacker.test")
        .header("x-supacloud-project-ref", "bbbbbbbbbbbbbbbbbbbb")
        .header("x-supabase-project", "cccccccccccccccccccc")
        .header("apikey", &keys_a.anon_key)
        .body(Body::empty())
        .unwrap();
    req.extensions_mut().insert(axum::extract::ConnectInfo(
        "198.51.100.88:50000"
            .parse::<std::net::SocketAddr>()
            .unwrap(),
    ));
    let resp = proxy_auth_v1(State(Arc::clone(&state)), req).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body: Value = serde_json::from_slice(
        &axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(body["xfh"], "sapi.seagoo.top");

    // 2. Ambiguous custom_hostname across two projects fails closed with 409 CONFLICT
    let project_b = "zzzzzzzzzzzzzzzzzzzz";
    seed_project_in_state(
        &state,
        project_b,
        "custom-domain-jwt-secret-b-0123456789abcdef",
        None,
        Some(loopback_url(gotrue_port, "")),
        None,
        None,
        8107,
        json!({ "custom_hostname": "sapi.seagoo.top" }),
    );
    let req_ambig = axum::http::Request::builder()
        .method(Method::GET)
        .uri("/auth/v1/settings")
        .header("host", "sapi.seagoo.top")
        .header("apikey", &keys_a.anon_key)
        .body(Body::empty())
        .unwrap();
    let resp_ambig = proxy_auth_v1(State(Arc::clone(&state)), req_ambig).await;
    assert_eq!(resp_ambig.status(), StatusCode::CONFLICT);

    mock_handle.abort();
}
