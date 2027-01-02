use super::*;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::IntoResponse;
use axum::routing::{any, get, post};
use axum::{Json, Router};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::net::TcpListener;

#[test]
fn ferriskey_endpoints_and_blueprint_match_v0_10_wire_contract() {
    let ep = FerrisKeyRealmEndpoints::default_local("seagoo");
    assert!(ep.issuer().ends_with("/realms/seagoo"));
    assert!(ep
        .openid_configuration_url()
        .ends_with("/realms/seagoo/.well-known/openid-configuration"));
    assert!(ep
        .oauth_authorization_server_url()
        .ends_with("/.well-known/oauth-authorization-server/realms/seagoo"));
    assert!(ep
        .token_url()
        .ends_with("/realms/seagoo/protocol/openid-connect/token"));
    assert!(ep
        .certs_jwks_url()
        .ends_with("/realms/seagoo/protocol/openid-connect/certs"));
    assert!(ep
        .dynamic_client_registration_url()
        .ends_with("/realms/seagoo/clients/register"));

    let bp = FerrisKeyProvisionBlueprint::for_project(
        "seagoo",
        vec!["/callback".to_owned()],
        "/v1/projects/seagoo/auth/webhooks/ferriskey",
    );
    assert!(bp.confidential_broker_client.token_exchange_enabled);
    assert_eq!(bp.confidential_broker_client.client_type, "confidential");
    assert!(bp.public_web_client.public_client);
    assert_eq!(bp.public_web_client.client_type, "public");
    assert_eq!(bp.settings.default_signing_algorithm, "ES256");
    assert_eq!(bp.webhook_events.len(), 5);
}

#[test]
fn broker_subject_assertion_binds_realm_and_amr() {
    let ep = FerrisKeyRealmEndpoints::default_local("proj_demo");
    let tok = build_broker_subject_assertion(
        &ep,
        &FerrisKeyTokenExchangeRequest {
            client_id: "proj_demo-supacloud-broker".to_owned(),
            client_secret: "broker_secret_32_bytes_minimum!!".to_owned(),
            subject_user_id: "550e8400-e29b-41d4-a716-446655440000".to_owned(),
            scope: "openid profile email".to_owned(),
            amr: vec!["sms".to_owned()],
            aal: "aal1".to_owned(),
        },
        1_735_600_000,
    )
    .expect("signed assertion");
    assert_eq!(tok.split('.').count(), 3);
}

#[tokio::test]
async fn exchanges_master_admin_oidc_token_re_exchanges_on_401_and_provisions_mappers_abyss_and_jwks(
) {
    struct MockFkState {
        token_gen: AtomicUsize,
        rejected_once: AtomicUsize,
        calls: Mutex<Vec<(String, String, Value)>>,
    }
    let mock_state = Arc::new(MockFkState {
        token_gen: AtomicUsize::new(0),
        rejected_once: AtomicUsize::new(0),
        calls: Mutex::new(Vec::new()),
    });

    let app = Router::new()
        .route(
            "/realms/master/protocol/openid-connect/token",
            post({
                let st = Arc::clone(&mock_state);
                move |body: Bytes| {
                    let st = Arc::clone(&st);
                    async move {
                        let form_str = String::from_utf8_lossy(&body);
                        assert!(form_str.contains("grant_type=password"));
                        assert!(form_str.contains("username=admin"));
                        assert!(form_str.contains("password=fk-bootstrap-secret"));
                        let n = st.token_gen.fetch_add(1, Ordering::SeqCst) + 1;
                        Json(json!({
                            "access_token": format!("fk-master-jwt-v{n}"),
                            "expires_in": 300,
                            "token_type": "Bearer"
                        }))
                    }
                }
            }),
        )
        .route(
            "/realms/seagoo/protocol/openid-connect/certs",
            get(|| async {
                Json(json!({
                    "keys": [{
                        "kty": "EC",
                        "crv": "P-256",
                        "kid": "seagoo-es256-k1",
                        "x": "hwhsUGLzMz1lbe9D90SCNUGlxhmxbt3s9qLk_qjfesU",
                        "y": "XB4LWdVUEUQe5c0SFP6gRC7gqpCo7mQ0gHUHeYJ4xHk",
                        "d": "PRIVATE_MUST_NOT_LEAK"
                    }]
                }))
            }),
        )
        .route(
            "/realms/seagoo/client-scopes",
            get(|| async { Json(json!([{ "id": "scope-profile-01", "name": "profile" }])) }),
        )
        .route(
            "/{*tail}",
            any({
                let st = Arc::clone(&mock_state);
                move |State(()): State<()>,
                      method: Method,
                      uri: Uri,
                      headers: HeaderMap,
                      body: Bytes| {
                    let st = Arc::clone(&st);
                    async move {
                        let auth = headers
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        if uri.path().ends_with("/settings")
                            && auth == "Bearer fk-master-jwt-v1"
                            && st.rejected_once.fetch_add(1, Ordering::SeqCst) == 0
                        {
                            return StatusCode::UNAUTHORIZED.into_response();
                        }
                        let expected_gen = st.token_gen.load(Ordering::SeqCst);
                        assert_eq!(auth, format!("Bearer fk-master-jwt-v{expected_gen}"));
                        let parsed =
                            serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null);
                        st.calls.lock().push((
                            method.as_str().to_owned(),
                            uri.path().to_owned(),
                            parsed,
                        ));
                        Json(
                            json!({ "id": "550e8400-e29b-41d4-a716-446655440000", "ok": true }),
                        )
                        .into_response()
                    }
                }
            }),
        )
        .with_state(());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("{}://{}", "http", listener.local_addr().unwrap());
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let creds = FerrisKeyAdminCredentials {
        static_bearer_token: None,
        admin_realm: "master".to_owned(),
        client_id: "admin-cli".to_owned(),
        client_secret: None,
        username: Some("admin".to_owned()),
        password: Some("fk-bootstrap-secret".to_owned()),
        fallback_bearer_token: None,
    };
    let client = FerrisKeyBrokerClient::with_admin_credentials(
        reqwest::Client::new(),
        FerrisKeyRealmEndpoints::new(&base_url, "seagoo"),
        creds,
    );
    let bp = FerrisKeyProvisionBlueprint::for_project(
        "seagoo",
        vec![format!("{}://seagoo.example/*", "https")],
        format!(
            "{}://seagoo.example/v1/projects/seagoo/auth/webhooks/ferriskey",
            "https"
        ),
    );
    let abyss = vec![json!({
        "alias": "wechat_open",
        "provider_id": "oidc",
        "enabled": true,
        "config": { "client_id": "seagoo-abyss-wechat_open", "upstream_app_id": "wx_123" }
    })];

    let receipt = client
        .ensure_realm_provisioned_with_providers(&bp, "whsec_test", &abyss)
        .await
        .expect("full realm provisioning must succeed with 401 token refresh");
    assert_eq!(mock_state.token_gen.load(Ordering::SeqCst), 2);
    assert_eq!(receipt["mappers_synced"], 4);
    assert_eq!(receipt["abyss_providers_synced"], 1);
    assert_eq!(receipt["jwt_jwks"]["keys"][0]["kid"], "seagoo-es256-k1");
    assert_eq!(receipt["jwt_jwks"]["keys"][0]["alg"], "ES256");
    assert!(receipt["jwt_jwks"]["keys"][0].get("d").is_none());

    let valid_bcrypt = "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";
    client
        .create_or_update_user_with_credential(
            None,
            &FerrisKeyUserUpsertInput {
                preserved_id: Some(
                    Uuid::parse_str("550e8400-e29b-41d4-a716-446655440000").unwrap(),
                ),
                username: "founder@seagoo.cn".to_owned(),
                email: Some("founder@seagoo.cn".to_owned()),
                email_verified: true,
                phone: None,
                phone_verified: false,
                firstname: None,
                lastname: None,
                enabled: true,
                user_metadata: json!({}),
                app_metadata: json!({}),
            },
            Some(valid_bcrypt),
            &["tenant_owner".to_owned()],
        )
        .await
        .expect("user upsert with bcrypt credential");

    let recorded = mock_state.calls.lock().clone();
    assert_eq!(
        recorded
            .iter()
            .filter(|(m, p, _)| {
                m == "POST"
                    && p == "/realms/seagoo/client-scopes/scope-profile-01/protocol-mappers"
            })
            .count(),
        4
    );
    assert!(recorded.iter().any(|(m, p, b)| {
        m == "POST" && p == "/realms/seagoo/identity-providers" && b["alias"] == "wechat_open"
    }));
    assert!(recorded.iter().any(|(m, p, b)| {
        m == "POST"
            && p == "/realms/seagoo/users"
            && b["credentials"][0]["algorithm"] == "bcrypt"
            && b["roles"][0] == "tenant_owner"
    }));

    srv.abort();
}
