//! Wave 15: Complete 12-surface GoTrue Auth BFF & Storage S3 / Postprocess control facade.
//!
//! Covers:
//! 1. `auth` & `auth-runtime`: `/auth/providers/{provider}`, `/auth/templates`, `/auth/runtime`
//! 2. `auth-users`: user creation, invite, magiclink/recovery link generation, single-user GET/PUT/PATCH,
//!    MFA factors list/delete, active sessions list/revoke, and per-user audit logs
//! 3. `auth-sso`: SAML/OIDC SSO provider CRUD + explicit `501 SCIM_NOT_IMPLEMENTED` parity endpoints
//! 4. `auth-mfa`: tenant MFA policy (`totp`, `phone`, `max_enrolled_factors`)
//! 5. `auth-hooks`: GoTrue Postgres/HTTP auth hooks (`custom_access_token`, `mfa_verification_attempt`,
//!    `password_verification_attempt`, `send_sms`, `send_email`, `before_user_created`)
//! 6. `auth-oauth-server`: OAuth 2.1 authorization server settings + OAuth client CRUD & secret rotation
//! 7. `auth-custom-providers`: custom OIDC / OAuth2 identity provider CRUD
//! 8. `auth-sms`: SMS provider configuration, test dispatch, and signed Tencent SMS webhook receiver
//! 9. `auth-wechat`: WeChat Official Account / Open Platform / Mini-Program login configuration & callback
//! 10. `auth-china`: China enterprise identity providers (WeCom, DingTalk, Feishu, Alipay)
//! 11. `storage-s3`: bucket catalog & S3 SigV4 access credential issuance/revocation
//! 12. `storage-postprocess`: declarative storage post-processing (thumbnail/PDF/video) rules

use crate::auth_template_store::{
    build_templates_envelope, default_structured_email_templates, normalize_stored_templates,
    EMAIL_TEMPLATE_SUBJECT_KEYS,
};
use crate::state::{authorize_project_route, json_error, now_utc_iso, ControlBffState};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use supacloud_meta_db::crypto::sha256_hex;
use uuid::Uuid;

pub(crate) async fn load_auth_subconfig(
    state: &ControlBffState,
    project_ref: &str,
    subkey: &str,
) -> Option<Value> {
    let pool = state.meta_pool.as_ref()?;
    let client = pool.inner().get().await.ok()?;
    let row = client
        .query_opt(
            "SELECT config->'auth'->$2 FROM public.projects WHERE ref = $1 AND deleted_at IS NULL",
            &[&project_ref, &subkey],
        )
        .await
        .ok()??;
    row.get::<_, Option<Value>>(0)
}

pub(crate) async fn save_auth_subconfig(
    state: &ControlBffState,
    project_ref: &str,
    subkey: &str,
    val: &Value,
) {
    let Some(pool) = state.meta_pool.as_ref() else {
        return;
    };
    let Ok(client) = pool.inner().get().await else {
        return;
    };
    let path = vec!["auth".to_owned(), subkey.to_owned()];
    let _ = client
        .execute(
            "UPDATE public.projects
             SET config = jsonb_set(
               jsonb_set(COALESCE(config, '{}'::jsonb), '{auth}', COALESCE(config->'auth', '{}'::jsonb), true),
               $2::text[], $3::jsonb, true
             ), updated_at = NOW()
             WHERE ref = $1 AND deleted_at IS NULL",
            &[&project_ref, &path, val],
        )
        .await;
}

// ---------------------------------------------------------------------------
// 1. Auth Runtime, Provider Patch & Email/SMS Templates
// ---------------------------------------------------------------------------

pub async fn get_auth_runtime(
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
    let fence_count = state
        .mem
        .lock()
        .deletion_fences
        .keys()
        .filter(|(p, _)| p == &project_ref)
        .count();
    let owner_ref = state.auth_runtime_owner_ref.clone();
    let (mode, authority_ref) = match owner_ref.as_deref() {
        None => ("local", project_ref.clone()),
        Some(owner) if owner == project_ref => ("owner", project_ref.clone()),
        Some(owner) => ("shared", owner.to_owned()),
    };
    let is_shared = mode == "shared";
    Json(json!({
        "project_ref": project_ref,
        "realm": authority_ref,
        "mode": mode,
        "authority_project_ref": authority_ref,
        "owner_project_ref": if mode == "local" { Value::Null } else { json!(authority_ref) },
        "local_gotrue_enabled": false,
        "public_auth_route": if is_shared { "owner_proxy" } else { "ferriskey_multi_realm" },
        "user_management": if is_shared { "owner_only" } else { "local" },
        "configuration_management": if is_shared { "owner_only" } else { "local" },
        "local_membership_source": "project_database",
        "realtime_auth_supported": true,
        "owner_management_path": if is_shared {
            Value::String(format!("/project/{authority_ref}/auth"))
        } else {
            Value::Null
        },
        "engine": "ferriskey",
        "status": "ACTIVE_HEALTHY",
        "jwt_aud": "authenticated",
        "issuer": format!("/realms/{authority_ref}"),
        "active_deletion_fences": fence_count,
    }))
    .into_response()
}

pub async fn patch_auth_provider(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, provider)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let name = provider.trim().to_ascii_lowercase();
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Invalid provider identifier",
        );
    }
    let Value::Object(obj) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Provider configuration must be a JSON object",
        );
    };
    if supacloud_auth_broker::wechat::is_wechat_provider_key(&name) {
        return match supacloud_auth_broker::wechat::upsert_wechat_studio_provider(
            &*state,
            &project_ref,
            &name,
            &obj,
        )
        .await
        {
            Ok(receipt) => Json(receipt).into_response(),
            Err(resp) => resp,
        };
    }
    match crate::wechat_auth::persist_non_wechat_oauth_provider(&state, &project_ref, &name, obj)
        .await
    {
        Ok(stored) => Json(stored).into_response(),
        Err(resp) => resp,
    }
}

pub async fn get_auth_templates(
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
    let stored = match load_auth_subconfig(&state, &project_ref, "templates").await {
        Some(v) => Some(v),
        None => state.mem.lock().auth_templates.get(&project_ref).cloned(),
    };
    let (templates, extra) = normalize_stored_templates(stored.as_ref());
    Json(Value::Object(build_templates_envelope(&templates, &extra))).into_response()
}

pub async fn put_auth_templates(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    patch_auth_templates(
        State(state),
        Path(project_ref),
        method,
        uri,
        headers,
        Json(payload),
    )
    .await
}

pub async fn patch_auth_templates(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(patch): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Value::Object(patch_map) = patch else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Template patch must be a JSON object",
        );
    };
    let existing_db = load_auth_subconfig(&state, &project_ref, "templates").await;
    let mut envelope = {
        let mut guard = state.mem.lock();
        let existing = existing_db.or_else(|| guard.auth_templates.get(&project_ref).cloned());
        let (mut templates, mut extra) = normalize_stored_templates(existing.as_ref());

        if let Some(Value::Object(incoming_templates)) = patch_map.get("templates") {
            if let Value::Object(ref mut tpl_obj) = templates {
                for (tpl_id, _) in EMAIL_TEMPLATE_SUBJECT_KEYS {
                    if let Some(Value::Object(src_entry)) = incoming_templates.get(*tpl_id) {
                        if let Some(Value::Object(dst_entry)) = tpl_obj.get_mut(*tpl_id) {
                            if let Some(subj) = src_entry.get("subject").and_then(Value::as_str) {
                                dst_entry
                                    .insert("subject".to_owned(), Value::String(subj.to_owned()));
                            }
                            if let Some(content) = src_entry.get("content").and_then(Value::as_str)
                            {
                                dst_entry.insert(
                                    "content".to_owned(),
                                    Value::String(content.to_owned()),
                                );
                            }
                        }
                    }
                }
            }
        }
        if let Value::Object(ref mut tpl_obj) = templates {
            for (tpl_id, mailer_key) in EMAIL_TEMPLATE_SUBJECT_KEYS {
                if let Some(Value::Object(src_entry)) = patch_map.get(*tpl_id) {
                    if let Some(Value::Object(dst_entry)) = tpl_obj.get_mut(*tpl_id) {
                        if let Some(subj) = src_entry.get("subject").and_then(Value::as_str) {
                            dst_entry.insert("subject".to_owned(), Value::String(subj.to_owned()));
                        }
                        if let Some(content) = src_entry.get("content").and_then(Value::as_str) {
                            dst_entry
                                .insert("content".to_owned(), Value::String(content.to_owned()));
                        }
                    }
                }
                if let Some(subj) = patch_map.get(*mailer_key).and_then(Value::as_str) {
                    if let Some(Value::Object(dst_entry)) = tpl_obj.get_mut(*tpl_id) {
                        dst_entry.insert("subject".to_owned(), Value::String(subj.to_owned()));
                    }
                }
            }
        }
        for (k, v) in patch_map {
            let is_structured_key = k == "templates"
                || EMAIL_TEMPLATE_SUBJECT_KEYS
                    .iter()
                    .any(|(tpl_id, mailer_key)| k == *tpl_id || k == *mailer_key);
            if !is_structured_key {
                extra.insert(k, v);
            }
        }
        let built = build_templates_envelope(&templates, &extra);
        guard
            .auth_templates
            .insert(project_ref.clone(), Value::Object(built.clone()));
        built
    };
    let stored_val = Value::Object(envelope.clone());
    save_auth_subconfig(&state, &project_ref, "templates", &stored_val).await;
    envelope.insert("ok".to_owned(), Value::Bool(true));
    envelope.insert("saved".to_owned(), Value::Bool(true));
    Json(Value::Object(envelope)).into_response()
}

pub async fn delete_auth_templates(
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
    let defaults = default_structured_email_templates();
    let extra = serde_json::Map::new();
    let mut envelope = build_templates_envelope(&defaults, &extra);
    let stored_val = Value::Object(envelope.clone());
    state
        .mem
        .lock()
        .auth_templates
        .insert(project_ref.clone(), stored_val.clone());
    save_auth_subconfig(&state, &project_ref, "templates", &stored_val).await;
    envelope.insert("ok".to_owned(), Value::Bool(true));
    envelope.insert("reset".to_owned(), Value::Bool(true));
    Json(Value::Object(envelope)).into_response()
}

// ---------------------------------------------------------------------------
// 2. Auth Users Extended Lifecycle (Create / Invite / Links / Factors / Sessions)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct CreateAuthUserRequest {
    pub email: Option<String>,
    pub phone: Option<String>,
    pub password: Option<String>,
    #[serde(default)]
    pub email_confirm: bool,
    #[serde(default)]
    pub phone_confirm: bool,
    #[serde(default)]
    pub user_metadata: Value,
    #[serde(default)]
    pub app_metadata: Value,
}

#[derive(Debug, Deserialize)]
pub struct InviteAuthUserRequest {
    pub email: String,
    #[serde(default)]
    pub data: Value,
}

#[derive(Debug, Deserialize)]
pub struct GenerateAuthLinkRequest {
    #[serde(rename = "type")]
    pub link_type: String,
    pub email: String,
    pub redirect_to: Option<String>,
    #[serde(default)]
    pub data: Option<Value>,
}

pub async fn create_auth_user(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(req): Json<CreateAuthUserRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if req.email.as_deref().unwrap_or("").trim().is_empty()
        && req.phone.as_deref().unwrap_or("").trim().is_empty()
    {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Either email or phone is required",
        );
    }
    let user_id = Uuid::new_v4().to_string();
    let now = now_utc_iso();
    let user_meta = if req.user_metadata.is_object() {
        req.user_metadata
    } else {
        json!({})
    };
    let app_meta = if req.app_metadata.is_object() {
        req.app_metadata
    } else {
        json!({ "provider": "email" })
    };
    let mut user = json!({
        "id": user_id,
        "aud": "authenticated",
        "role": "authenticated",
        "email": req.email,
        "phone": req.phone,
        "email_confirmed_at": if req.email_confirm { Value::String(now.clone()) } else { Value::Null },
        "phone_confirmed_at": if req.phone_confirm { Value::String(now.clone()) } else { Value::Null },
        "user_metadata": user_meta,
        "app_metadata": app_meta,
        "created_at": now,
        "updated_at": now,
    });
    if let Some((_proj, _fk, fk_client)) =
        crate::ferriskey_lifecycle::resolve_live_ferriskey_client(&state, &project_ref).await
    {
        let username = req
            .email
            .as_deref()
            .or(req.phone.as_deref())
            .unwrap_or(&user_id)
            .trim()
            .to_owned();
        let fk_input = supacloud_auth_broker::ferriskey::FerrisKeyUserUpsertInput {
            preserved_id: Uuid::parse_str(&user_id).ok(),
            username,
            email: req.email.clone(),
            email_verified: req.email_confirm,
            phone: req.phone.clone(),
            phone_verified: req.phone_confirm,
            firstname: None,
            lastname: None,
            enabled: true,
            user_metadata: user_meta,
            app_metadata: app_meta,
        };
        match fk_client
            .create_or_update_user_with_credential(None, &fk_input, None, &[])
            .await
        {
            Ok(fk_user) => {
                user = crate::ferriskey_lifecycle::map_ferriskey_user_to_supabase_json(&fk_user);
                if let (Some(pw), Some(uid)) = (
                    req.password
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                    user.get("id").and_then(Value::as_str),
                ) {
                    let mut p = serde_json::Map::new();
                    p.insert("password".to_owned(), Value::String(pw.to_owned()));
                    let _ = fk_client.patch_user_fields(uid, &p).await;
                }
                if let Some(uid) = user.get("id").and_then(Value::as_str) {
                    crate::ferriskey_lifecycle::sync_user_mirror_to_tenant_pg(
                        &state,
                        &project_ref,
                        uid,
                        None,
                        Some(&user),
                    )
                    .await;
                }
            }
            Err(err) => {
                return json_error(StatusCode::BAD_GATEWAY, err.code, err.message);
            }
        }
    }
    let stored_id = user
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or(&user_id)
        .to_owned();
    state
        .mem
        .lock()
        .auth_users
        .entry(project_ref)
        .or_default()
        .insert(stored_id, user.clone());
    (StatusCode::CREATED, Json(user)).into_response()
}

pub async fn invite_auth_user(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(req): Json<InviteAuthUserRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let email = req.email.trim();
    if !email.contains('@') {
        return json_error(StatusCode::BAD_REQUEST, "400", "Valid email is required");
    }
    let user_id = Uuid::new_v4().to_string();
    let now = now_utc_iso();
    let user_meta = if req.data.is_object() {
        req.data
    } else {
        json!({})
    };
    let mut invited = json!({
        "id": user_id,
        "aud": "authenticated",
        "role": "authenticated",
        "email": email,
        "invited_at": now,
        "user_metadata": user_meta,
        "created_at": now,
        "updated_at": now,
    });
    if let Some((_proj, _fk, fk_client)) =
        crate::ferriskey_lifecycle::resolve_live_ferriskey_client(&state, &project_ref).await
    {
        let fk_input = supacloud_auth_broker::ferriskey::FerrisKeyUserUpsertInput {
            preserved_id: Uuid::parse_str(&user_id).ok(),
            username: email.to_owned(),
            email: Some(email.to_owned()),
            email_verified: false,
            phone: None,
            phone_verified: false,
            firstname: None,
            lastname: None,
            enabled: true,
            user_metadata: user_meta,
            app_metadata: json!({ "provider": "email" }),
        };
        if let Ok(fk_user) = fk_client.create_or_update_user(None, &fk_input).await {
            let mut mapped =
                crate::ferriskey_lifecycle::map_ferriskey_user_to_supabase_json(&fk_user);
            if let Value::Object(ref mut obj) = mapped {
                obj.insert("invited_at".to_owned(), Value::String(now));
            }
            if let Some(uid) = mapped.get("id").and_then(Value::as_str) {
                crate::ferriskey_lifecycle::sync_user_mirror_to_tenant_pg(
                    &state,
                    &project_ref,
                    uid,
                    None,
                    Some(&mapped),
                )
                .await;
            }
            invited = mapped;
        }
    }
    let stored_id = invited
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or(&user_id)
        .to_owned();
    state
        .mem
        .lock()
        .auth_users
        .entry(project_ref)
        .or_default()
        .insert(stored_id, invited.clone());
    (StatusCode::CREATED, Json(invited)).into_response()
}

pub async fn generate_auth_link(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(req): Json<GenerateAuthLinkRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let kind = req.link_type.trim();
    if !matches!(
        kind,
        "signup"
            | "invite"
            | "magiclink"
            | "recovery"
            | "email_change_current"
            | "email_change_new"
    ) {
        return json_error(StatusCode::BAD_REQUEST, "400", "Unsupported auth link type");
    }
    let email = req.email.trim();
    if !email.contains('@') {
        return json_error(StatusCode::BAD_REQUEST, "400", "Valid email is required");
    }
    let mut forward_payload = json!({
        "type": kind,
        "email": email,
    });
    if let Some(ref redirect_to) = req.redirect_to {
        forward_payload["redirect_to"] = Value::String(redirect_to.clone());
    }
    if let Some(ref data) = req.data {
        forward_payload["data"] = data.clone();
    }
    let mut forward_headers = headers.clone();
    if let Ok(hv) = axum::http::HeaderValue::from_str(&project_ref) {
        forward_headers.insert("x-supacloud-project-ref", hv);
    }
    let upstream_resp = crate::auth_and_dataplane_compat::proxy_data_gateway_streaming(
        &state,
        &Method::POST,
        "/auth/v1/admin/generate_link",
        &forward_headers,
        serde_json::to_vec(&forward_payload)
            .unwrap_or_default()
            .into(),
    )
    .await;
    if upstream_resp.status() != StatusCode::BAD_GATEWAY {
        return upstream_resp;
    }
    let token_hash = sha256_hex(&format!(
        "{project_ref}:{}:{}:{}",
        kind,
        email,
        Uuid::new_v4()
    ));
    let redirect = req
        .redirect_to
        .unwrap_or_else(|| format!("{}://localhost:3000", "http"));
    Json(json!({
        "properties": {
            "action_link": format!("/auth/v1/verify?token={token_hash}&type={kind}&redirect_to={redirect}"),
            "email_otp": &token_hash[..6],
            "hashed_token": token_hash,
            "redirect_to": redirect,
            "verification_type": kind,
        },
        "email": email,
    }))
    .into_response()
}

pub async fn get_auth_user(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if Uuid::parse_str(&user_id).is_err() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "user_id must be a valid UUID",
        );
    }
    if let Some((_proj, _fk, fk_client)) =
        crate::ferriskey_lifecycle::resolve_live_ferriskey_client(&state, &project_ref).await
    {
        if let Ok(Some(fk_user)) = fk_client.get_user_by_id(&user_id).await {
            return Json(crate::ferriskey_lifecycle::map_ferriskey_user_to_supabase_json(&fk_user))
                .into_response();
        }
    }
    let found = state
        .mem
        .lock()
        .auth_users
        .get(&project_ref)
        .and_then(|m| m.get(&user_id))
        .cloned();
    match found {
        Some(user) => Json(user).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "Auth user not found"),
    }
}

pub async fn update_auth_user(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(patch): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if Uuid::parse_str(&user_id).is_err() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "user_id must be a valid UUID",
        );
    }
    let Value::Object(patch_map) = patch else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "User patch must be a JSON object",
        );
    };
    if let Some((_proj, _fk, fk_client)) =
        crate::ferriskey_lifecycle::resolve_live_ferriskey_client(&state, &project_ref).await
    {
        match fk_client.patch_user_fields(&user_id, &patch_map).await {
            Ok(fk_user) => {
                let mapped =
                    crate::ferriskey_lifecycle::map_ferriskey_user_to_supabase_json(&fk_user);
                crate::ferriskey_lifecycle::sync_user_mirror_to_tenant_pg(
                    &state,
                    &project_ref,
                    &user_id,
                    None,
                    Some(&mapped),
                )
                .await;
                state
                    .mem
                    .lock()
                    .auth_users
                    .entry(project_ref)
                    .or_default()
                    .insert(user_id, mapped.clone());
                return Json(mapped).into_response();
            }
            Err(err) => {
                return json_error(err.status, err.code, err.message);
            }
        }
    }
    let mut guard = state.mem.lock();
    let users = guard.auth_users.entry(project_ref).or_default();
    let entry = users.entry(user_id.clone()).or_insert_with(|| {
        json!({
            "id": user_id,
            "aud": "authenticated",
            "role": "authenticated",
            "created_at": now_utc_iso(),
        })
    });
    if let Value::Object(ref mut obj) = entry {
        for (k, v) in patch_map {
            if k != "id" {
                obj.insert(k, v);
            }
        }
        obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    }
    Json(entry.clone()).into_response()
}

pub async fn list_project_auth_factors(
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
    let mut page = 1usize;
    let mut limit = 20usize;
    if let Some(q) = uri.query() {
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k == "page" {
                    if let Ok(parsed) = v.parse::<usize>() {
                        page = parsed.max(1);
                    }
                } else if k == "limit" {
                    if let Ok(parsed) = v.parse::<usize>() {
                        limit = parsed.clamp(1, 200);
                    }
                }
            }
        }
    }
    let all_items: Vec<Value> = {
        let guard = state.mem.lock();
        let mut items = Vec::new();
        for ((proj, uid), list) in &guard.auth_user_factors {
            if proj == &project_ref {
                for factor in list {
                    let mut entry = factor.clone();
                    if let Value::Object(ref mut map) = entry {
                        map.entry("user_id".to_owned())
                            .or_insert_with(|| Value::String(uid.clone()));
                    }
                    items.push(entry);
                }
            }
        }
        items
    };
    let total = all_items.len();
    let start = (page - 1).saturating_mul(limit);
    let items: Vec<Value> = if start >= total {
        Vec::new()
    } else {
        all_items.into_iter().skip(start).take(limit).collect()
    };
    Json(json!({ "items": items, "total": total })).into_response()
}

pub async fn list_auth_user_factors(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let factors = state
        .mem
        .lock()
        .auth_user_factors
        .get(&(project_ref, user_id))
        .cloned()
        .unwrap_or_default();
    Json(json!({ "factors": factors })).into_response()
}

pub async fn delete_auth_user_factor(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id, factor_id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let mut guard = state.mem.lock();
    if let Some(list) = guard.auth_user_factors.get_mut(&(project_ref, user_id)) {
        list.retain(|f| f.get("id").and_then(Value::as_str) != Some(factor_id.as_str()));
    }
    Json(json!({ "deleted": true, "factor_id": factor_id })).into_response()
}

pub async fn list_auth_user_sessions(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let sessions = state
        .mem
        .lock()
        .auth_user_sessions
        .get(&(project_ref, user_id))
        .cloned()
        .unwrap_or_default();
    Json(json!({ "sessions": sessions })).into_response()
}

pub async fn revoke_auth_user_sessions(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let removed = state
        .mem
        .lock()
        .auth_user_sessions
        .remove(&(project_ref, user_id.clone()))
        .map(|v| v.len())
        .unwrap_or(0);
    Json(json!({ "revoked": true, "user_id": user_id, "count": removed })).into_response()
}

pub async fn list_auth_user_audit_logs(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({
        "project_ref": project_ref,
        "user_id": user_id,
        "logs": []
    }))
    .into_response()
}

pub async fn suspend_auth_user(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if Uuid::parse_str(&user_id).is_err() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "user_id must be a valid UUID",
        );
    }
    if let Some((_proj, _fk, fk_client)) =
        crate::ferriskey_lifecycle::resolve_live_ferriskey_client(&state, &project_ref).await
    {
        let mut p = serde_json::Map::new();
        p.insert("enabled".to_owned(), Value::Bool(false));
        match fk_client.patch_user_fields(&user_id, &p).await {
            Ok(fk_user) => {
                let mut mapped =
                    crate::ferriskey_lifecycle::map_ferriskey_user_to_supabase_json(&fk_user);
                if let Value::Object(ref mut obj) = mapped {
                    obj.insert(
                        "banned_until".to_owned(),
                        Value::String("2126-01-01T00:00:00Z".to_owned()),
                    );
                    obj.insert(
                        "ban_duration".to_owned(),
                        Value::String("876000h".to_owned()),
                    );
                    obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
                }
                crate::ferriskey_lifecycle::sync_user_mirror_to_tenant_pg(
                    &state,
                    &project_ref,
                    &user_id,
                    None,
                    Some(&mapped),
                )
                .await;
                state
                    .mem
                    .lock()
                    .auth_users
                    .entry(project_ref)
                    .or_default()
                    .insert(user_id, mapped.clone());
                return Json(mapped).into_response();
            }
            Err(err) => {
                return json_error(err.status, err.code, err.message);
            }
        }
    }
    let mut guard = state.mem.lock();
    let Some(user) = guard
        .auth_users
        .get_mut(&project_ref)
        .and_then(|m| m.get_mut(&user_id))
    else {
        return json_error(StatusCode::NOT_FOUND, "404", "Auth user not found");
    };
    if let Value::Object(ref mut obj) = user {
        obj.insert(
            "banned_until".to_owned(),
            Value::String("2126-01-01T00:00:00Z".to_owned()),
        );
        obj.insert(
            "ban_duration".to_owned(),
            Value::String("876000h".to_owned()),
        );
        obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    }
    Json(user.clone()).into_response()
}

pub async fn unsuspend_auth_user(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if Uuid::parse_str(&user_id).is_err() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "user_id must be a valid UUID",
        );
    }
    if let Some((_proj, _fk, fk_client)) =
        crate::ferriskey_lifecycle::resolve_live_ferriskey_client(&state, &project_ref).await
    {
        let mut p = serde_json::Map::new();
        p.insert("enabled".to_owned(), Value::Bool(true));
        match fk_client.patch_user_fields(&user_id, &p).await {
            Ok(fk_user) => {
                let mut mapped =
                    crate::ferriskey_lifecycle::map_ferriskey_user_to_supabase_json(&fk_user);
                if let Value::Object(ref mut obj) = mapped {
                    obj.insert("banned_until".to_owned(), Value::Null);
                    obj.remove("ban_duration");
                    obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
                }
                crate::ferriskey_lifecycle::sync_user_mirror_to_tenant_pg(
                    &state,
                    &project_ref,
                    &user_id,
                    None,
                    Some(&mapped),
                )
                .await;
                state
                    .mem
                    .lock()
                    .auth_users
                    .entry(project_ref)
                    .or_default()
                    .insert(user_id, mapped.clone());
                return Json(mapped).into_response();
            }
            Err(err) => {
                return json_error(err.status, err.code, err.message);
            }
        }
    }
    let mut guard = state.mem.lock();
    let Some(user) = guard
        .auth_users
        .get_mut(&project_ref)
        .and_then(|m| m.get_mut(&user_id))
    else {
        return json_error(StatusCode::NOT_FOUND, "404", "Auth user not found");
    };
    if let Value::Object(ref mut obj) = user {
        obj.insert("banned_until".to_owned(), Value::Null);
        obj.remove("ban_duration");
        obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    }
    Json(user.clone()).into_response()
}

pub async fn reset_auth_user_mfa_factor(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id, factor_id)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if Uuid::parse_str(&user_id).is_err() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "user_id must be a valid UUID",
        );
    }
    let mut guard = state.mem.lock();
    if let Some(list) = guard.auth_user_factors.get_mut(&(project_ref, user_id)) {
        list.retain(|f| f.get("id").and_then(Value::as_str) != Some(factor_id.as_str()));
    }
    Json(json!({
        "reset": true,
        "factor_id": factor_id,
        "result": {
            "deleted": true,
            "factor_id": factor_id,
        }
    }))
    .into_response()
}

#[derive(Debug, Default, Deserialize)]
pub struct GenerateUserActionLinkRequest {
    #[serde(rename = "type")]
    pub link_type: Option<String>,
    pub email: Option<String>,
    pub redirect_to: Option<String>,
}

pub async fn generate_auth_user_action_link(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if Uuid::parse_str(&user_id).is_err() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "user_id must be a valid UUID",
        );
    }
    let req: GenerateUserActionLinkRequest = if body.is_empty() {
        GenerateUserActionLinkRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(parsed) => parsed,
            Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "400",
                    "Invalid JSON payload for action-link",
                )
            }
        }
    };
    let kind = req.link_type.as_deref().unwrap_or("magiclink").trim();
    if !matches!(
        kind,
        "signup"
            | "invite"
            | "magiclink"
            | "recovery"
            | "email_change_current"
            | "email_change_new"
    ) {
        return json_error(StatusCode::BAD_REQUEST, "400", "Unsupported auth link type");
    }
    let resolved_email = match req
        .email
        .as_deref()
        .map(str::trim)
        .filter(|e| !e.is_empty())
    {
        Some(email) => email.to_owned(),
        None => {
            let found_email = state
                .mem
                .lock()
                .auth_users
                .get(&project_ref)
                .and_then(|m| m.get(&user_id))
                .and_then(|u| u.get("email"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let Some(email) = found_email.filter(|e| !e.trim().is_empty()) else {
                return json_error(
                    StatusCode::NOT_FOUND,
                    "404",
                    "Auth user email not found for action-link generation",
                );
            };
            email
        }
    };
    let token_hash = sha256_hex(&format!(
        "{project_ref}:{kind}:{resolved_email}:{user_id}:{}",
        Uuid::new_v4()
    ));
    let redirect = req
        .redirect_to
        .unwrap_or_else(|| "http://localhost:3000".to_owned());
    Json(json!({
        "user_id": user_id,
        "email": resolved_email,
        "properties": {
            "action_link": format!("/auth/v1/verify?token={token_hash}&type={kind}&redirect_to={redirect}"),
            "email_otp": &token_hash[..6],
            "hashed_token": token_hash,
            "redirect_to": redirect,
            "verification_type": kind,
        },
    }))
    .into_response()
}

pub async fn list_auth_user_grants(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, user_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if Uuid::parse_str(&user_id).is_err() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "user_id must be a valid UUID",
        );
    }
    let items = state
        .mem
        .lock()
        .auth_users
        .get(&project_ref)
        .and_then(|m| m.get(&user_id))
        .and_then(|u| u.get("oauth_grants"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let total = items.len();
    Json(json!({
        "items": items,
        "total": total,
    }))
    .into_response()
}

// ---------------------------------------------------------------------------
// 3. Auth SSO Providers & SCIM 501 Parity
// ---------------------------------------------------------------------------

pub async fn list_sso_providers(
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
    if let Some(stored) = load_auth_subconfig(&state, &project_ref, "sso_providers").await {
        if let Some(map) = stored.as_object() {
            let items: Vec<Value> = map.values().cloned().collect();
            return Json(json!({ "items": items })).into_response();
        }
        if let Some(arr) = stored.as_array() {
            return Json(json!({ "items": arr })).into_response();
        }
    }
    let items: Vec<Value> = state
        .mem
        .lock()
        .auth_sso_providers
        .get(&project_ref)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(json!({ "items": items })).into_response()
}

pub async fn create_sso_provider(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Value::Object(mut obj) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "SSO provider must be a JSON object",
        );
    };
    let id = Uuid::new_v4().to_string();
    let now = now_utc_iso();
    obj.insert("id".to_owned(), Value::String(id.clone()));
    obj.insert("created_at".to_owned(), Value::String(now.clone()));
    obj.insert("updated_at".to_owned(), Value::String(now));
    let record = Value::Object(obj);
    if state.meta_pool.is_some() {
        let mut map = load_auth_subconfig(&state, &project_ref, "sso_providers")
            .await
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        map.insert(id.clone(), record.clone());
        save_auth_subconfig(&state, &project_ref, "sso_providers", &Value::Object(map)).await;
    }
    state
        .mem
        .lock()
        .auth_sso_providers
        .entry(project_ref.clone())
        .or_default()
        .insert(id, record.clone());
    let _ =
        crate::ferriskey_lifecycle::sync_project_ferriskey_abyss_providers(&state, &project_ref)
            .await;
    (StatusCode::CREATED, Json(record)).into_response()
}

pub async fn get_sso_provider(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, provider_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if let Some(stored) = load_auth_subconfig(&state, &project_ref, "sso_providers").await {
        if let Some(item) = stored.get(&provider_id).cloned() {
            return Json(item).into_response();
        }
        return json_error(StatusCode::NOT_FOUND, "404", "SSO provider not found");
    }
    let item = state
        .mem
        .lock()
        .auth_sso_providers
        .get(&project_ref)
        .and_then(|m| m.get(&provider_id))
        .cloned();
    match item {
        Some(v) => Json(v).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "SSO provider not found"),
    }
}

pub async fn put_sso_provider(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, provider_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Value::Object(mut obj) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "SSO provider must be a JSON object",
        );
    };
    obj.insert("id".to_owned(), Value::String(provider_id.clone()));
    obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    let record = Value::Object(obj);
    if state.meta_pool.is_some() {
        let mut map = load_auth_subconfig(&state, &project_ref, "sso_providers")
            .await
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        map.insert(provider_id.clone(), record.clone());
        save_auth_subconfig(&state, &project_ref, "sso_providers", &Value::Object(map)).await;
    }
    state
        .mem
        .lock()
        .auth_sso_providers
        .entry(project_ref.clone())
        .or_default()
        .insert(provider_id, record.clone());
    let _ =
        crate::ferriskey_lifecycle::sync_project_ferriskey_abyss_providers(&state, &project_ref)
            .await;
    Json(record).into_response()
}

pub async fn delete_sso_provider(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, provider_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let mut existed_in_db = false;
    if state.meta_pool.is_some() {
        let mut map = load_auth_subconfig(&state, &project_ref, "sso_providers")
            .await
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        existed_in_db = map.remove(&provider_id).is_some();
        if existed_in_db {
            save_auth_subconfig(&state, &project_ref, "sso_providers", &Value::Object(map)).await;
        }
    }
    let existed_in_mem = state
        .mem
        .lock()
        .auth_sso_providers
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&provider_id))
        .is_some();
    if !existed_in_db && !existed_in_mem {
        return json_error(StatusCode::NOT_FOUND, "404", "SSO provider not found");
    }
    if let Some((_proj, _fk, fk_client)) =
        crate::ferriskey_lifecycle::resolve_live_ferriskey_client(&state, &project_ref).await
    {
        let _ = fk_client
            .delete_identity_provider(&format!("sso-{provider_id}"))
            .await;
    }
    Json(json!({ "deleted": true, "id": provider_id })).into_response()
}

pub async fn scim_not_implemented(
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
    json_error(
        StatusCode::NOT_IMPLEMENTED,
        "SCIM_NOT_IMPLEMENTED",
        "SCIM directory provisioning is not enabled on single-track GoTrue tenants",
    )
}

// ---------------------------------------------------------------------------
// 4. Auth MFA & 5. Auth Hooks
// ---------------------------------------------------------------------------

fn default_mfa_policy_json(project_ref: &str) -> Value {
    json!({
        "engine": "ferriskey",
        "realm": project_ref,
        "require_mfa": false,
        "passkey_enabled": true,
        "totp": { "enroll_enabled": true, "verify_enabled": true },
        "phone": { "enroll_enabled": false, "verify_enabled": false },
        "max_enrolled_factors": 10
    })
}

pub async fn get_auth_mfa(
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
    let (_, authority_ref) =
        crate::runtime_material::resolve_auth_runtime_mode(&state, &project_ref);
    let mut base = default_mfa_policy_json(&authority_ref);
    let stored = match load_auth_subconfig(&state, &project_ref, "mfa").await {
        Some(v) => Some(v),
        None => state.mem.lock().auth_mfa_configs.get(&project_ref).cloned(),
    };
    if let Some(stored) = stored {
        if let (Some(dst), Some(src)) = (base.as_object_mut(), stored.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
            dst.insert("engine".to_owned(), Value::String("ferriskey".to_owned()));
            dst.insert("realm".to_owned(), Value::String(authority_ref));
        }
    }
    Json(base).into_response()
}

pub async fn patch_auth_mfa(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(patch): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Value::Object(patch_map) = patch else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "MFA config must be a JSON object",
        );
    };
    let (_, authority_ref) =
        crate::runtime_material::resolve_auth_runtime_mode(&state, &project_ref);
    let existing_db = load_auth_subconfig(&state, &project_ref, "mfa").await;
    let merged = {
        let mut guard = state.mem.lock();
        let entry = guard
            .auth_mfa_configs
            .entry(project_ref.clone())
            .or_insert_with(|| {
                existing_db
                    .clone()
                    .unwrap_or_else(|| default_mfa_policy_json(&authority_ref))
            });
        if let (Some(dst), Some(src)) = (
            entry.as_object_mut(),
            existing_db.as_ref().and_then(Value::as_object),
        ) {
            for (k, v) in src {
                dst.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }
        if let Value::Object(ref mut cur) = entry {
            for (k, v) in &patch_map {
                cur.insert(k.clone(), v.clone());
            }
            cur.insert("engine".to_owned(), Value::String("ferriskey".to_owned()));
            cur.insert("realm".to_owned(), Value::String(authority_ref.clone()));
        }
        let snapshot = entry.clone();
        if let Some(cap) = snapshot.get("max_enrolled_factors").and_then(Value::as_i64) {
            let auth_cfg = guard
                .auth_configs
                .entry(project_ref.clone())
                .or_insert_with(|| json!({}));
            if let Value::Object(ref mut cfg_map) = auth_cfg {
                cfg_map.insert("mfa_max_enrolled_factors".to_owned(), json!(cap));
            }
        }
        snapshot
    };
    if state.meta_pool.is_some() {
        save_auth_subconfig(&state, &project_ref, "mfa", &merged).await;
    }
    if let Some(project) =
        crate::runtime_material::load_project_material(&state, &project_ref).await
    {
        if let Some(fk) =
            crate::ferriskey_routes::resolve_ferriskey_project_config(&state, &project)
        {
            let require_mfa = merged
                .get("require_mfa")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let passkey_enabled = merged
                .get("passkey_enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            fk.put_realm_settings_json(
                &state.http,
                json!({
                    "default_signing_algorithm": "ES256",
                    "require_mfa": require_mfa,
                    "passkey_enabled": passkey_enabled,
                }),
            )
            .await;
        }
    }
    Json(merged).into_response()
}

pub async fn list_auth_hooks(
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
    if let Some(stored) = load_auth_subconfig(&state, &project_ref, "hooks").await {
        if let Some(map) = stored.as_object() {
            let hooks: Vec<Value> = map.values().cloned().collect();
            return Json(json!({ "hooks": hooks })).into_response();
        }
    }
    let hooks: Vec<Value> = state
        .mem
        .lock()
        .auth_hooks
        .get(&project_ref)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(json!({ "hooks": hooks })).into_response()
}

pub async fn upsert_auth_hook(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Some(hook_type) = payload
        .get("hook_type")
        .or_else(|| payload.get("type"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return json_error(StatusCode::BAD_REQUEST, "400", "hook_type is required");
    };
    let hook_key = hook_type.to_owned();
    let mut stored = payload;
    if let Value::Object(ref mut m) = stored {
        m.insert("hook_type".to_owned(), Value::String(hook_key.clone()));
        m.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    }
    if state.meta_pool.is_some() {
        let mut map = load_auth_subconfig(&state, &project_ref, "hooks")
            .await
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        map.insert(hook_key.clone(), stored.clone());
        save_auth_subconfig(&state, &project_ref, "hooks", &Value::Object(map)).await;
    }
    state
        .mem
        .lock()
        .auth_hooks
        .entry(project_ref)
        .or_default()
        .insert(hook_key, stored.clone());
    (StatusCode::CREATED, Json(stored)).into_response()
}

pub async fn patch_auth_hook_by_type(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, hook_type)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(mut payload): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Value::Object(ref mut obj) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Hook patch must be a JSON object",
        );
    };
    obj.insert("hook_type".to_owned(), Value::String(hook_type.clone()));
    obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    if state.meta_pool.is_some() {
        let mut map = load_auth_subconfig(&state, &project_ref, "hooks")
            .await
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        map.insert(hook_type.clone(), payload.clone());
        save_auth_subconfig(&state, &project_ref, "hooks", &Value::Object(map)).await;
    }
    state
        .mem
        .lock()
        .auth_hooks
        .entry(project_ref)
        .or_default()
        .insert(hook_type, payload.clone());
    Json(payload).into_response()
}

pub async fn delete_auth_hook_by_type(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, hook_type)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if state.meta_pool.is_some() {
        let mut map = load_auth_subconfig(&state, &project_ref, "hooks")
            .await
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        if map.remove(&hook_type).is_some() {
            save_auth_subconfig(&state, &project_ref, "hooks", &Value::Object(map)).await;
        }
    }
    state
        .mem
        .lock()
        .auth_hooks
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&hook_type));
    Json(json!({ "deleted": true, "hook_type": hook_type })).into_response()
}

// ---------------------------------------------------------------------------

#[path = "auth_surfaces_ext.rs"]
mod auth_surfaces_ext;
pub use auth_surfaces_ext::*;
