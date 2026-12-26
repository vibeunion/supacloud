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
    let shared = mode == "shared";
    Json(json!({
        "project_ref": project_ref,
        "mode": mode,
        "authority_project_ref": authority_ref,
        "owner_project_ref": owner_ref,
        "local_gotrue_enabled": !shared,
        "public_auth_route": if shared { "owner_proxy" } else { "local_gotrue" },
        "engine": "gotrue",
        "status": "ACTIVE_HEALTHY",
        "jwt_aud": "authenticated",
        "issuer": "/auth/v1",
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
    let Value::Object(mut obj) = payload else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Provider configuration must be a JSON object",
        );
    };
    obj.insert("name".to_owned(), Value::String(name.clone()));
    obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    let stored = Value::Object(obj);
    state
        .mem
        .lock()
        .auth_providers
        .entry(project_ref)
        .or_default()
        .insert(name, stored.clone());
    Json(stored).into_response()
}

const EMAIL_TEMPLATE_SUBJECT_KEYS: &[(&str, &str)] = &[
    ("confirmation", "MAILER_SUBJECTS_CONFIRMATION"),
    ("invite", "MAILER_SUBJECTS_INVITE"),
    ("magic_link", "MAILER_SUBJECTS_MAGIC_LINK"),
    ("recovery", "MAILER_SUBJECTS_RECOVERY"),
    ("email_change", "MAILER_SUBJECTS_EMAIL_CHANGE"),
    ("reauthentication", "MAILER_SUBJECTS_REAUTHENTICATION"),
];

fn default_structured_email_templates() -> Value {
    json!({
        "confirmation": {
            "subject": "Confirm Your Email",
            "content": "<h2>Confirm your signup</h2><p>Follow this link to confirm your email: <a href=\"{{ .ConfirmationURL }}\">Confirm</a></p>"
        },
        "invite": {
            "subject": "You have been invited",
            "content": "<h2>You have been invited</h2><p>Follow this link to accept: <a href=\"{{ .ConfirmationURL }}\">Accept invite</a></p>"
        },
        "magic_link": {
            "subject": "Your Magic Link",
            "content": "<h2>Magic Link</h2><p>Follow this link to sign in: <a href=\"{{ .ConfirmationURL }}\">Log in</a></p>"
        },
        "recovery": {
            "subject": "Reset Your Password",
            "content": "<h2>Reset Password</h2><p>Follow this link to reset your password: <a href=\"{{ .ConfirmationURL }}\">Reset Password</a></p>"
        },
        "email_change": {
            "subject": "Confirm Email Change",
            "content": "<h2>Confirm Email Change</h2><p>Follow this link to confirm your new email: <a href=\"{{ .ConfirmationURL }}\">Confirm</a></p>"
        },
        "reauthentication": {
            "subject": "Confirm Reauthentication",
            "content": "<h2>Confirm Reauthentication</h2><p>Enter the code: {{ .Token }}</p>"
        }
    })
}

fn normalize_stored_templates(stored: Option<&Value>) -> (Value, serde_json::Map<String, Value>) {
    let mut templates = default_structured_email_templates();
    let mut extra = serde_json::Map::new();
    if let Some(Value::Object(map)) = stored {
        let structured_source = map
            .get("templates")
            .and_then(Value::as_object)
            .unwrap_or(map);
        if let Value::Object(ref mut tpl_obj) = templates {
            for (tpl_id, mailer_key) in EMAIL_TEMPLATE_SUBJECT_KEYS {
                if let Some(Value::Object(src_entry)) = structured_source.get(*tpl_id) {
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
                if let Some(subj) = map.get(*mailer_key).and_then(Value::as_str) {
                    if let Some(Value::Object(dst_entry)) = tpl_obj.get_mut(*tpl_id) {
                        dst_entry.insert("subject".to_owned(), Value::String(subj.to_owned()));
                    }
                }
            }
        }
        for (k, v) in map {
            let is_structured_key = k == "templates"
                || EMAIL_TEMPLATE_SUBJECT_KEYS
                    .iter()
                    .any(|(tpl_id, mailer_key)| k == tpl_id || k == mailer_key);
            if !is_structured_key {
                extra.insert(k.clone(), v.clone());
            }
        }
    }
    (templates, extra)
}

fn build_templates_envelope(
    templates: &Value,
    extra: &serde_json::Map<String, Value>,
) -> serde_json::Map<String, Value> {
    let mut out = extra.clone();
    out.insert("templates".to_owned(), templates.clone());
    if let Some(tpl_obj) = templates.as_object() {
        for (tpl_id, mailer_key) in EMAIL_TEMPLATE_SUBJECT_KEYS {
            if let Some(subj) = tpl_obj
                .get(*tpl_id)
                .and_then(Value::as_object)
                .and_then(|e| e.get("subject"))
                .and_then(Value::as_str)
            {
                out.insert((*mailer_key).to_owned(), Value::String(subj.to_owned()));
            }
        }
    }
    out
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
    let stored = state.mem.lock().auth_templates.get(&project_ref).cloned();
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
    let mut guard = state.mem.lock();
    let existing = guard.auth_templates.get(&project_ref).cloned();
    let (mut templates, mut extra) = normalize_stored_templates(existing.as_ref());

    if let Some(Value::Object(incoming_templates)) = patch_map.get("templates") {
        if let Value::Object(ref mut tpl_obj) = templates {
            for (tpl_id, _) in EMAIL_TEMPLATE_SUBJECT_KEYS {
                if let Some(Value::Object(src_entry)) = incoming_templates.get(*tpl_id) {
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
                        dst_entry.insert("content".to_owned(), Value::String(content.to_owned()));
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
    let mut envelope = build_templates_envelope(&templates, &extra);
    guard
        .auth_templates
        .insert(project_ref, Value::Object(envelope.clone()));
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
    state
        .mem
        .lock()
        .auth_templates
        .insert(project_ref, Value::Object(envelope.clone()));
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
    #[serde(default)]
    pub email_confirm: bool,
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
    let user = json!({
        "id": user_id,
        "aud": "authenticated",
        "role": "authenticated",
        "email": req.email,
        "phone": req.phone,
        "email_confirmed_at": if req.email_confirm { Value::String(now.clone()) } else { Value::Null },
        "user_metadata": if req.user_metadata.is_object() { req.user_metadata } else { json!({}) },
        "app_metadata": if req.app_metadata.is_object() { req.app_metadata } else { json!({ "provider": "email" }) },
        "created_at": now,
        "updated_at": now,
    });
    state
        .mem
        .lock()
        .auth_users
        .entry(project_ref)
        .or_default()
        .insert(user_id, user.clone());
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
    let invited = json!({
        "id": user_id,
        "aud": "authenticated",
        "role": "authenticated",
        "email": email,
        "invited_at": now,
        "user_metadata": if req.data.is_object() { req.data } else { json!({}) },
        "created_at": now,
        "updated_at": now,
    });
    state
        .mem
        .lock()
        .auth_users
        .entry(project_ref)
        .or_default()
        .insert(user_id, invited.clone());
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
        forward_headers.insert("x-supacloud-project-ref", hv.clone());
        forward_headers.insert("x-project-ref", hv);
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
    state
        .mem
        .lock()
        .auth_sso_providers
        .entry(project_ref)
        .or_default()
        .insert(id, record.clone());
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
    state
        .mem
        .lock()
        .auth_sso_providers
        .entry(project_ref)
        .or_default()
        .insert(provider_id, record.clone());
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
    let existed = state
        .mem
        .lock()
        .auth_sso_providers
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&provider_id))
        .is_some();
    if !existed {
        return json_error(StatusCode::NOT_FOUND, "404", "SSO provider not found");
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
    let cfg = state
        .mem
        .lock()
        .auth_mfa_configs
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "totp": { "enroll_enabled": true, "verify_enabled": true },
                "phone": { "enroll_enabled": false, "verify_enabled": false },
                "max_enrolled_factors": 10
            })
        });
    Json(cfg).into_response()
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
    if !patch.is_object() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "MFA config must be a JSON object",
        );
    }
    state
        .mem
        .lock()
        .auth_mfa_configs
        .insert(project_ref, patch.clone());
    Json(patch).into_response()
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
    state
        .mem
        .lock()
        .auth_hooks
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&hook_type));
    Json(json!({ "deleted": true, "hook_type": hook_type })).into_response()
}

// ---------------------------------------------------------------------------
// 6. Auth OAuth 2.1 Server & Clients + 7. Auth Custom OIDC Providers
// ---------------------------------------------------------------------------

pub async fn get_oauth_server_config(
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
    let cfg = state
        .mem
        .lock()
        .auth_oauth_server_configs
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "enabled": false,
                "dynamic_registration_enabled": false,
                "authorization_path": "/oauth/consent"
            })
        });
    Json(cfg).into_response()
}

pub async fn patch_oauth_server_config(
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
    if !patch.is_object() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "OAuth server config must be an object",
        );
    }
    state
        .mem
        .lock()
        .auth_oauth_server_configs
        .insert(project_ref, patch.clone());
    Json(patch).into_response()
}

pub async fn list_oauth_clients(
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
    let clients: Vec<Value> = state
        .mem
        .lock()
        .auth_oauth_clients
        .get(&project_ref)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(json!({ "clients": clients })).into_response()
}

pub async fn create_oauth_client(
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
            "OAuth client payload must be an object",
        );
    };
    let client_id = Uuid::new_v4().to_string();
    let raw_secret = format!(
        "sboas_{}",
        sha256_hex(&format!("{client_id}:{}", Uuid::new_v4()))
    );
    obj.insert("client_id".to_owned(), Value::String(client_id.clone()));
    obj.insert(
        "client_secret_hash".to_owned(),
        Value::String(sha256_hex(&raw_secret)),
    );
    obj.insert("created_at".to_owned(), Value::String(now_utc_iso()));
    let stored = Value::Object(obj.clone());
    state
        .mem
        .lock()
        .auth_oauth_clients
        .entry(project_ref)
        .or_default()
        .insert(client_id, stored);
    obj.insert("client_secret".to_owned(), Value::String(raw_secret));
    (StatusCode::CREATED, Json(Value::Object(obj))).into_response()
}

pub async fn rotate_oauth_client_secret(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, client_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let mut guard = state.mem.lock();
    let Some(client) = guard
        .auth_oauth_clients
        .get_mut(&project_ref)
        .and_then(|m| m.get_mut(&client_id))
    else {
        return json_error(StatusCode::NOT_FOUND, "404", "OAuth client not found");
    };
    let raw_secret = format!(
        "sboas_{}",
        sha256_hex(&format!("{client_id}:{}", Uuid::new_v4()))
    );
    if let Value::Object(ref mut obj) = client {
        obj.insert(
            "client_secret_hash".to_owned(),
            Value::String(sha256_hex(&raw_secret)),
        );
        obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    }
    Json(json!({
        "client_id": client_id,
        "client_secret": raw_secret,
    }))
    .into_response()
}

pub async fn delete_oauth_client(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, client_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let existed = state
        .mem
        .lock()
        .auth_oauth_clients
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&client_id))
        .is_some();
    if !existed {
        return json_error(StatusCode::NOT_FOUND, "404", "OAuth client not found");
    }
    Json(json!({ "deleted": true, "client_id": client_id })).into_response()
}

pub async fn list_custom_providers(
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
    let items: Vec<Value> = state
        .mem
        .lock()
        .auth_custom_providers
        .get(&project_ref)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(json!({ "providers": items })).into_response()
}

pub async fn upsert_custom_provider(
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
    let Some(identifier) = payload
        .get("identifier")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Custom provider identifier is required",
        );
    };
    let id_key = identifier.to_owned();
    let mut stored = payload;
    if let Value::Object(ref mut obj) = stored {
        obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    }
    state
        .mem
        .lock()
        .auth_custom_providers
        .entry(project_ref)
        .or_default()
        .insert(id_key, stored.clone());
    (StatusCode::CREATED, Json(stored)).into_response()
}

pub async fn put_custom_provider_by_id(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, identifier)): Path<(String, String)>,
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
            "Provider body must be a JSON object",
        );
    };
    obj.insert("identifier".to_owned(), Value::String(identifier.clone()));
    obj.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
    state
        .mem
        .lock()
        .auth_custom_providers
        .entry(project_ref)
        .or_default()
        .insert(identifier, payload.clone());
    Json(payload).into_response()
}

pub async fn delete_custom_provider_by_id(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, identifier)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    state
        .mem
        .lock()
        .auth_custom_providers
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&identifier));
    Json(json!({ "deleted": true, "identifier": identifier })).into_response()
}

// ---------------------------------------------------------------------------
// 8. Auth SMS, 9. Auth WeChat & 10. Auth China Enterprise Providers
// ---------------------------------------------------------------------------

pub async fn get_auth_sms(
    state: State<Arc<ControlBffState>>,
    project_ref: Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    crate::tencent_sms::get_auth_sms(state, project_ref, method, uri, headers).await
}

pub async fn put_auth_sms(
    state: State<Arc<ControlBffState>>,
    project_ref: Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    payload: Json<Value>,
) -> Response {
    crate::tencent_sms::put_auth_sms(state, project_ref, method, uri, headers, payload).await
}

pub async fn post_auth_sms_test(
    state: State<Arc<ControlBffState>>,
    project_ref: Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    payload: Json<Value>,
) -> Response {
    crate::tencent_sms::post_auth_sms_test(state, project_ref, method, uri, headers, payload).await
}

pub async fn post_auth_sms_tencent_hook(
    state: State<Arc<ControlBffState>>,
    project_ref: Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    crate::tencent_sms::post_auth_sms_tencent_hook(state, project_ref, headers, body).await
}

pub async fn get_auth_wechat(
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
    let cfg = state
        .mem
        .lock()
        .auth_wechat_configs
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| json!({ "enabled": false, "miniapp_enabled": false }));
    Json(cfg).into_response()
}

pub async fn post_auth_wechat(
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
    if !payload.is_object() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "WeChat config must be a JSON object",
        );
    }
    state
        .mem
        .lock()
        .auth_wechat_configs
        .insert(project_ref, payload.clone());
    Json(payload).into_response()
}

pub async fn get_auth_china(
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
    let cfg = state
        .mem
        .lock()
        .auth_china_configs
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "wecom": { "enabled": false },
                "dingtalk": { "enabled": false },
                "feishu": { "enabled": false },
                "alipay": { "enabled": false }
            })
        });
    Json(cfg).into_response()
}

pub async fn post_auth_china(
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
    if !payload.is_object() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "China auth config must be an object",
        );
    }
    state
        .mem
        .lock()
        .auth_china_configs
        .insert(project_ref, payload.clone());
    Json(payload).into_response()
}

// ---------------------------------------------------------------------------
// 11. Storage Buckets & S3 SigV4 Credentials + 12. Storage Postprocess Policy
// ---------------------------------------------------------------------------

pub async fn list_project_storage_buckets(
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
    let upstream = crate::auth_and_functions::forward_storage_management_to_gateway(
        &state,
        Method::GET,
        &uri,
        &headers,
        axum::body::Body::empty(),
        Some(project_ref.clone()),
    )
    .await;
    if upstream.status() != StatusCode::BAD_GATEWAY {
        return upstream;
    }
    let buckets: Vec<Value> = state
        .mem
        .lock()
        .storage_buckets
        .get(&project_ref)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(buckets).into_response()
}

pub async fn create_project_storage_bucket(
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
    let Some(name) = payload
        .get("name")
        .or_else(|| payload.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return json_error(StatusCode::BAD_REQUEST, "400", "Bucket name is required");
    };
    let serialized = serde_json::to_vec(&payload).unwrap_or_default();
    let upstream = crate::auth_and_functions::forward_storage_management_to_gateway(
        &state,
        Method::POST,
        &uri,
        &headers,
        axum::body::Body::from(serialized),
        Some(project_ref.clone()),
    )
    .await;
    if upstream.status() != StatusCode::BAD_GATEWAY {
        return upstream;
    }
    let is_public = payload
        .get("public")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let now = now_utc_iso();
    let bucket = json!({
        "id": name,
        "name": name,
        "public": is_public,
        "file_size_limit": payload.get("file_size_limit").cloned().unwrap_or(Value::Null),
        "allowed_mime_types": payload.get("allowed_mime_types").cloned().unwrap_or(Value::Null),
        "revision": now,
        "created_at": now,
        "updated_at": now,
    });
    state
        .mem
        .lock()
        .storage_buckets
        .entry(project_ref)
        .or_default()
        .insert(name.to_owned(), bucket.clone());
    (StatusCode::CREATED, Json(bucket)).into_response()
}

pub async fn list_storage_s3_credentials(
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
    let creds: Vec<Value> = state
        .mem
        .lock()
        .storage_s3_credentials
        .get(&project_ref)
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    Json(json!({ "credentials": creds })).into_response()
}

pub async fn create_storage_s3_credential(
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
    let description = payload
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("default-s3-key");
    let cred_id = Uuid::new_v4().to_string();
    let access_key_id = format!("SCS3{}", sha256_hex(&cred_id)[..20].to_ascii_uppercase());
    let secret_access_key = sha256_hex(&format!("{project_ref}:{cred_id}:{}", Uuid::new_v4()));
    let now = now_utc_iso();
    let stored = json!({
        "id": cred_id,
        "description": description,
        "access_key_id": access_key_id,
        "created_at": now,
    });
    state
        .mem
        .lock()
        .storage_s3_credentials
        .entry(project_ref)
        .or_default()
        .insert(cred_id.clone(), stored);
    (
        StatusCode::CREATED,
        Json(json!({
            "id": cred_id,
            "description": description,
            "access_key_id": access_key_id,
            "secret_access_key": secret_access_key,
            "created_at": now,
        })),
    )
        .into_response()
}

pub async fn delete_storage_s3_credential(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, credential_id)): Path<(String, String)>,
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
        .storage_s3_credentials
        .get_mut(&project_ref)
        .and_then(|m| m.remove(&credential_id))
        .is_some();
    if !removed {
        return json_error(StatusCode::NOT_FOUND, "404", "S3 credential not found");
    }
    Json(json!({ "deleted": true, "id": credential_id })).into_response()
}

pub async fn get_storage_postprocess_config(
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
    let cfg = state
        .mem
        .lock()
        .storage_postprocess_configs
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "enabled": true,
                "engine": "supacloud-worker-supervisor",
                "rules": []
            })
        });
    Json(cfg).into_response()
}

pub async fn put_storage_postprocess_config(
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
    if !payload.is_object() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "400",
            "Storage postprocess policy must be a JSON object",
        );
    }
    state
        .mem
        .lock()
        .storage_postprocess_configs
        .insert(project_ref, payload.clone());
    Json(payload).into_response()
}
