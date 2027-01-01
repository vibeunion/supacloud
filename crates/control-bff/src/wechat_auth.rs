//! Control-plane WeChat authentication adapters and provider-directory synchronization
//! bridging `ControlBffState` to `supacloud_auth_broker::wechat`.

use crate::state::{authorize_project_route, json_error, now_utc_iso, ControlBffState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Map, Value};
use std::sync::Arc;
use supacloud_auth_broker::wechat;
use supacloud_meta_db::crypto::{
    decrypt_secret_with_context_if_needed, encrypt_secret_with_context_if_needed, EnvelopeContext,
};

pub const OAUTH_PROVIDER_SECRET_SCOPE: &str = "oauth-provider";

pub const STUDIO_PROVIDER_KEYS: &[&str] = &[
    "alipay",
    "apple",
    "azure",
    "bitbucket",
    "discord",
    "dingtalk",
    "douyin",
    "facebook",
    "feishu",
    "figma",
    "github",
    "gitlab",
    "google",
    "kakao",
    "keycloak",
    "linkedin_oidc",
    "notion",
    "qq",
    "slack",
    "slack_oidc",
    "spotify",
    "twitch",
    "twitter",
    "wechat",
    "wechat_miniprogram",
    "wechat_mp",
    "wecom",
    "zoom",
];

fn effective_secrets_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 32 {
        trimmed.to_owned()
    } else {
        supacloud_auth_broker::tencent_sms::sha256_hex(trimmed)
    }
}

fn oauth_secret_ctx(project_ref: &str, provider: &str) -> EnvelopeContext {
    EnvelopeContext {
        project_ref: Some(project_ref.to_owned()),
        scope: Some(OAUTH_PROVIDER_SECRET_SCOPE.to_owned()),
        name: Some(format!("{provider}_client_secret")),
        purpose: None,
    }
}

pub(crate) async fn oauth_provider_secret_configured(
    state: &ControlBffState,
    project_ref: &str,
    provider: &str,
) -> bool {
    let key = effective_secrets_key(&state.secrets_encryption_key);
    let legacy = supacloud_meta_db::crypto::previous_secrets_encryption_key_from_env();
    let secret_name = format!("{provider}_client_secret");
    let ctx = oauth_secret_ctx(project_ref, provider);
    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT value_encrypted FROM public.project_control_secrets
                     WHERE project_ref = $1 AND scope = $2 AND name = $3",
                    &[&project_ref, &OAUTH_PROVIDER_SECRET_SCOPE, &secret_name],
                )
                .await
            {
                let enc: String = row.get(0);
                if decrypt_secret_with_context_if_needed(&enc, &key, legacy.as_deref(), Some(&ctx))
                    .is_ok_and(|p| !p.trim().is_empty())
                {
                    return true;
                }
            }
        }
    }
    state
        .mem
        .lock()
        .control_secrets
        .get(project_ref)
        .and_then(|m| m.get(&(OAUTH_PROVIDER_SECRET_SCOPE.to_owned(), secret_name.clone())))
        .and_then(|enc| {
            decrypt_secret_with_context_if_needed(enc, &key, legacy.as_deref(), Some(&ctx)).ok()
        })
        .is_some_and(|p| !p.trim().is_empty())
}

pub(crate) async fn persist_non_wechat_oauth_provider(
    state: &ControlBffState,
    project_ref: &str,
    provider: &str,
    mut obj: Map<String, Value>,
) -> Result<Value, Response> {
    let client_id = obj
        .get("client_id")
        .or_else(|| obj.get("app_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let redirect_uri = obj
        .get("redirect_uri")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let raw_secret = obj
        .remove("client_secret")
        .or_else(|| obj.remove("app_secret"))
        .or_else(|| obj.remove("secret"));
    if let Some(sec_str) = raw_secret
        .as_ref()
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let key = effective_secrets_key(&state.secrets_encryption_key);
        let secret_name = format!("{provider}_client_secret");
        let ctx = oauth_secret_ctx(project_ref, provider);
        let encrypted = encrypt_secret_with_context_if_needed(sec_str, &key, Some(&ctx))
            .map_err(|e| json_error(StatusCode::INTERNAL_SERVER_ERROR, "500", e.to_string()))?;
        state
            .mem
            .lock()
            .control_secrets
            .entry(project_ref.to_owned())
            .or_default()
            .insert(
                (OAUTH_PROVIDER_SECRET_SCOPE.to_owned(), secret_name.clone()),
                encrypted.clone(),
            );
        if let Some(ref pool) = state.meta_pool {
            if let Ok(client) = pool.inner().get().await {
                let _ = client
                    .execute(
                        "INSERT INTO public.project_control_secrets
                            (project_ref, scope, name, value_encrypted, updated_at)
                         VALUES ($1, $2, $3, $4, NOW())
                         ON CONFLICT (project_ref, scope, name)
                         DO UPDATE SET value_encrypted = EXCLUDED.value_encrypted, updated_at = NOW()",
                        &[
                            &project_ref,
                            &OAUTH_PROVIDER_SECRET_SCOPE,
                            &secret_name,
                            &encrypted,
                        ],
                    )
                    .await;
            }
        }
    }

    let has_secret = oauth_provider_secret_configured(state, project_ref, provider).await;
    let enabled = obj
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(!client_id.is_empty() && has_secret);
    let updated_at = now_utc_iso();

    let stored = json!({
        "id": provider,
        "provider": provider,
        "name": provider,
        "enabled": enabled,
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "auth_scheme": "oauth2",
        "secret_configured": has_secret,
        "updated_at": updated_at,
    });

    state
        .mem
        .lock()
        .auth_providers
        .entry(project_ref.to_owned())
        .or_default()
        .insert(provider.to_owned(), stored.clone());

    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            let patch = json!({
                provider: {
                    "enabled": enabled,
                    "client_id": client_id,
                    "redirect_uri": redirect_uri,
                    "auth_scheme": "oauth2",
                }
            });
            let _ = client
                .execute(
                    "UPDATE public.projects
                     SET config = jsonb_set(
                         jsonb_set(
                             COALESCE(config, '{}'::jsonb),
                             '{auth}',
                             COALESCE(config->'auth', '{}'::jsonb),
                             true
                         ),
                         '{auth,external}',
                         COALESCE(config->'auth'->'external', '{}'::jsonb) || $2::jsonb,
                         true
                     ),
                     updated_at = NOW()
                     WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref, &patch],
                )
                .await;
        }
    }

    let _ = crate::ferriskey_lifecycle::sync_project_ferriskey_abyss_providers(state, project_ref)
        .await;
    Ok(stored)
}

pub(crate) async fn load_external_providers_map(
    state: &ControlBffState,
    project_ref: &str,
) -> Map<String, Value> {
    let mut merged = Map::new();
    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT config->'auth'->'external' FROM public.projects WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref],
                )
                .await
            {
                if let Some(Value::Object(ext)) = row.get::<_, Option<Value>>(0) {
                    merged.extend(ext);
                }
            }
        }
    }
    if let Some(mem_map) = state.mem.lock().auth_providers.get(project_ref).cloned() {
        for (k, v) in mem_map {
            merged.insert(k, v);
        }
    }
    for (wx_k, wx_v) in wechat::read_wechat_studio_provider_entries(state, project_ref).await {
        merged.insert(wx_k, wx_v);
    }
    merged
}

pub async fn get_auth_wechat_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    wechat::get_auth_wechat(state, project_ref, method, uri, headers).await
}

pub async fn post_auth_wechat_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    let st_clone = Arc::clone(&state);
    let pref_clone = project_ref.clone();
    let resp = wechat::post_auth_wechat(state, project_ref, method, uri, headers, payload).await;
    if resp.status().is_success() {
        let _ = crate::ferriskey_lifecycle::sync_project_ferriskey_abyss_providers(
            &st_clone,
            &pref_clone,
        )
        .await;
    }
    resp
}

pub async fn post_auth_wechat_miniprogram_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    wechat::post_auth_wechat_miniprogram(state, project_ref, method, uri, headers, payload).await
}

pub async fn post_auth_wechat_open_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    let st_clone = Arc::clone(&state);
    let pref_clone = project_ref.clone();
    let resp =
        wechat::post_auth_wechat_open(state, project_ref, method, uri, headers, payload).await;
    if resp.status().is_success() {
        let _ = crate::ferriskey_lifecycle::sync_project_ferriskey_abyss_providers(
            &st_clone,
            &pref_clone,
        )
        .await;
    }
    resp
}

pub async fn post_auth_wechat_mp_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    let st_clone = Arc::clone(&state);
    let pref_clone = project_ref.clone();
    let resp = wechat::post_auth_wechat_mp(state, project_ref, method, uri, headers, payload).await;
    if resp.status().is_success() {
        let _ = crate::ferriskey_lifecycle::sync_project_ferriskey_abyss_providers(
            &st_clone,
            &pref_clone,
        )
        .await;
    }
    resp
}

pub async fn build_studio_providers_response(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let saved = load_external_providers_map(&state, &project_ref).await;
    let mut providers = Map::new();
    for key in STUDIO_PROVIDER_KEYS {
        let entry = saved.get(*key);
        let enabled = entry
            .and_then(|v| v.get("enabled"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let client_id = entry
            .and_then(|v| v.get("client_id"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let redirect_uri = entry
            .and_then(|v| v.get("redirect_uri"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let auth_scheme = entry
            .and_then(|v| v.get("auth_scheme"))
            .and_then(Value::as_str)
            .unwrap_or("oauth2");
        providers.insert(
            (*key).to_owned(),
            json!({
                "enabled": enabled,
                "client_id": client_id,
                "redirect_uri": redirect_uri,
                "auth_scheme": auth_scheme,
            }),
        );
    }
    Json(json!({ "providers": providers })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth_gateway_broker::mint_hs256_project_role_jwt;
    use crate::build_control_bff_router;
    use crate::state::ProjectRuntimeMaterialRecord;
    use axum::extract::Query;
    use axum::routing::{get, post};
    use axum::Router;
    use parking_lot::Mutex;
    use std::collections::BTreeMap;
    use supacloud_meta_db::crypto::{
        generate_publishable_api_key, generate_secret_api_key, hash_secret_api_key,
    };
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, ProjectCatalogEntry, StudioSessionManager,
    };
    use tempfile::TempDir;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn full_router_closed_loop_imported_supabase_anon_key_and_native_wechat_miniprogram_login(
    ) {
        let mock_users = Arc::new(Mutex::new(vec![json!({
            "id": "880e8400-e29b-41d4-a716-446655440099",
            "email": "o_seagoo_card_user_01@wechat.com",
            "user_metadata": {},
            "app_metadata": { "provider": "email", "providers": ["email"] }
        })]));

        let upstream = Router::new()
            .route(
                "/sns/jscode2session",
                get(|Query(q): Query<BTreeMap<String, String>>| async move {
                    assert_eq!(q.get("appid").map(String::as_str), Some("wx_seagoo_live"));
                    Json(json!({
                        "openid": "o_Seagoo_Card_User_01",
                        "unionid": "u_seagoo_01",
                        "session_key": "MDEyMzQ1Njc4OWFiY2RlZg=="
                    }))
                }),
            )
            .route(
                "/admin/users",
                get({
                    let users = Arc::clone(&mock_users);
                    move || {
                        let users = Arc::clone(&users);
                        async move { Json(json!({ "users": users.lock().clone() })) }
                    }
                }),
            )
            .route(
                "/admin/users/{id}",
                axum::routing::put(|| async { Json(json!({})) }),
            )
            .route(
                "/admin/generate_link",
                post(|Json(b): Json<Value>| async move {
                    Json(json!({
                        "email": b["email"],
                        "properties": { "hashed_token": "th_880e8400" }
                    }))
                }),
            )
            .route(
                "/verify",
                post({
                    let users = Arc::clone(&mock_users);
                    move || {
                        let users = Arc::clone(&users);
                        async move {
                            let u = users.lock()[0].clone();
                            Json(json!({
                                "access_token": "gotrue_hs256_session_jwt",
                                "refresh_token": "gotrue_refresh_tok",
                                "token_type": "bearer",
                                "expires_in": 3600,
                                "user": u
                            }))
                        }
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, upstream).await;
        });
        let mock_url = format!("http://{addr}");

        let tmp = TempDir::new().unwrap();
        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-tok".to_owned()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let pub_key = generate_publishable_api_key().unwrap();
        let sec_key = generate_secret_api_key().unwrap();
        let bff = ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef-bff-enc",
            "edge-runtime",
            "http://127.0.0.1:18080",
            "http://127.0.0.1:19091",
        )
        .with_master_token(Some("master-tok".to_owned()))
        .with_tenants_dir(tmp.path())
        .with_wechat_api_base(mock_url.clone());

        {
            let mut guard = bff.mem.lock();
            guard.projects.insert(
                "seagoo".to_owned(),
                ProjectCatalogEntry {
                    id: "1".to_owned(),
                    project_ref: "seagoo".to_owned(),
                    name: "Seagoo".to_owned(),
                    status: "active".to_owned(),
                    region: "local".to_owned(),
                    db_name: "supa_seagoo".to_owned(),
                    db_user: "role_seagoo".to_owned(),
                    secret_key_hash: Some(hash_secret_api_key(&sec_key)),
                    created_at_iso: "2026-12-30T00:00:00.000Z".to_owned(),
                    updated_at_iso: None,
                },
            );
            guard
                .project_api_keys
                .insert("seagoo".to_owned(), (pub_key.clone(), sec_key.clone()));
            guard.project_runtime_materials.insert(
                "seagoo".to_owned(),
                ProjectRuntimeMaterialRecord {
                    jwt_secret: "initial-secret-1234567890".to_owned(),
                    publishable_key: pub_key.clone(),
                    secret_key: sec_key,
                    gotrue_url: Some(mock_url),
                    config: json!({}),
                    ..Default::default()
                },
            );
        }

        let router = build_control_bff_router(Arc::new(bff));
        let bff_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bff_addr = bff_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(bff_listener, router).await;
        });
        let bff_base = format!("http://{bff_addr}");
        let client = reqwest::Client::new();

        // Step A: Import legacy Supabase Cloud JWT_SECRET & foreign-ref ANON_KEY into `seagoo`
        let cloud_secret = "migrated-supabase-cloud-jwt-secret-value-2026";
        let cloud_anon = mint_hs256_project_role_jwt("dglewlzugrtygzysqrce", "anon", cloud_secret);
        let import_resp = client
            .post(format!(
                "{bff_base}/v1/projects/seagoo/auth/import-supabase"
            ))
            .bearer_auth("master-tok")
            .json(&json!({
                "jwt_secret": cloud_secret,
                "anon_key": cloud_anon,
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(import_resp.status().as_u16(), 200);

        // Step B: Configure native WeChat Mini-Program via Web Console provider endpoint (`/auth/providers/wechat_miniprogram`)
        let save_wx_resp = client
            .post(format!(
                "{bff_base}/v1/projects/seagoo/auth/providers/wechat_miniprogram"
            ))
            .bearer_auth("master-tok")
            .json(&json!({
                "client_id": "wx_seagoo_live",
                "client_secret": "wx_secret_1234567890"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(save_wx_resp.status().as_u16(), 200);
        let receipt: Value = save_wx_resp.json().await.unwrap();
        assert_eq!(receipt["id"], "wechat_miniprogram");
        assert_eq!(receipt["provider"], "wechat_miniprogram");
        assert_eq!(receipt["enabled"], true);

        // Step B2: Verify `/auth/studio/providers` reflects the saved `wechat_miniprogram` state
        let studio_resp = client
            .get(format!(
                "{bff_base}/v1/projects/seagoo/auth/studio/providers"
            ))
            .bearer_auth("master-tok")
            .send()
            .await
            .unwrap();
        assert_eq!(studio_resp.status().as_u16(), 200);
        let studio_json: Value = studio_resp.json().await.unwrap();
        assert_eq!(
            studio_json["providers"]["wechat_miniprogram"]["enabled"],
            true
        );
        assert_eq!(
            studio_json["providers"]["wechat_miniprogram"]["client_id"],
            "wx_seagoo_live"
        );

        // Step C: Call `/auth/v1/wechat/miniprogram` authenticating ONLY with the imported foreign-ref Supabase Cloud `anon_key`!
        let login_resp = client
            .post(format!("{bff_base}/auth/v1/wechat/miniprogram"))
            .header("apikey", &cloud_anon)
            .json(&json!({ "code": "wx_js_code_live" }))
            .send()
            .await
            .unwrap();
        assert_eq!(login_resp.status().as_u16(), 200);
        let session: Value = login_resp.json().await.unwrap();
        assert_eq!(session["access_token"], "gotrue_hs256_session_jwt");
        assert_eq!(
            session["user"]["id"],
            "880e8400-e29b-41d4-a716-446655440099"
        );
        assert_eq!(session["wechat"]["legacy_user_matched"], true);
    }
}
