//! Compatibility routes for auth aliases, JWT settings, OAuth clients, secret
//! item reads, edge function versions/source/bundle, scheduled-function trigger,
//! storage config, and streaming `control-bff -> data-gateway` bridges
//! (`/v1/chat/completions`, `/dev-sessions`, `/cache`).

use crate::state::{
    authorize_admin, authorize_project_route, json_error, now_utc_iso, ControlBffState,
};
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use bytes::Bytes;
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;

const DATAPANE_HOP_HEADER: &str = "x-supacloud-dataplane-hop";
const MAX_DATAPLANE_HOPS: u8 = 4;

fn check_and_increment_hop(headers: &HeaderMap) -> Result<u8, Response> {
    let current = headers
        .get(DATAPANE_HOP_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u8>().ok())
        .unwrap_or(0);
    if current >= MAX_DATAPLANE_HOPS {
        return Err(json_error(
            StatusCode::LOOP_DETECTED,
            "DATAPLANE_LOOP_DETECTED",
            "Proxy loop detected while forwarding request to data-gateway",
        ));
    }
    Ok(current + 1)
}

fn copy_forward_headers(src: &HeaderMap, dst_hop: u8) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (k, v) in src {
        let lower = k.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "connection"
                | "content-length"
                | "host"
                | "keep-alive"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "x-supacloud-dataplane-hop"
        ) {
            continue;
        }
        out.append(k.clone(), v.clone());
    }
    if let Ok(hv) = HeaderValue::from_str(&dst_hop.to_string()) {
        out.insert(HeaderName::from_static(DATAPANE_HOP_HEADER), hv);
    }
    out
}

async fn proxy_data_gateway_streaming(
    state: &ControlBffState,
    method: &Method,
    target_path_and_query: &str,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let next_hop = match check_and_increment_hop(headers) {
        Ok(h) => h,
        Err(resp) => return resp,
    };
    let target = format!(
        "{}{target_path_and_query}",
        state.data_gateway_url.trim_end_matches('/')
    );
    let fwd_headers = copy_forward_headers(headers, next_hop);
    let mut req = state
        .proxy_http
        .request(method.clone(), &target)
        .headers(fwd_headers);
    if !matches!(*method, Method::GET | Method::HEAD) && !body.is_empty() {
        req = req.body(body);
    }
    match req.send().await {
        Ok(upstream) => {
            let status =
                StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut resp_headers = HeaderMap::new();
            for (k, v) in upstream.headers() {
                let lower = k.as_str().to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "connection" | "content-length" | "transfer-encoding" | "keep-alive"
                ) {
                    continue;
                }
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    resp_headers.append(hn, hv);
                }
            }
            let mut resp = Response::new(Body::from_stream(upstream.bytes_stream()));
            *resp.status_mut() = status;
            *resp.headers_mut() = resp_headers;
            resp
        }
        Err(_) => json_error(
            StatusCode::BAD_GATEWAY,
            "DATA_GATEWAY_UNAVAILABLE",
            "SupaCloud data-gateway upstream is unavailable",
        ),
    }
}

fn default_email_templates() -> Value {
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
        },
    })
}

pub async fn get_auth_template_alias(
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
    let templates = state
        .mem
        .lock()
        .auth_templates
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(default_email_templates);
    Json(json!({ "templates": templates })).into_response()
}

pub async fn put_auth_template_alias(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let next = body
        .get("templates")
        .cloned()
        .unwrap_or_else(|| body.clone());
    state
        .mem
        .lock()
        .auth_templates
        .insert(project_ref.clone(), next.clone());
    Json(json!({ "ok": true, "saved": true, "templates": next })).into_response()
}

pub async fn delete_auth_template_alias(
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
    let defaults = default_email_templates();
    state
        .mem
        .lock()
        .auth_templates
        .insert(project_ref.clone(), defaults.clone());
    Json(json!({ "ok": true, "reset": true, "templates": defaults })).into_response()
}

pub async fn get_auth_root_compat(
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
        .auth_configs
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| json!({}));
    Json(json!({ "project_ref": project_ref, "config": cfg })).into_response()
}

pub async fn get_auth_studio_providers(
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
    let saved = state
        .mem
        .lock()
        .auth_providers
        .get(&project_ref)
        .cloned()
        .unwrap_or_default();
    let mut providers = serde_json::Map::new();
    for key in [
        "github", "google", "gitlab", "apple", "azure", "discord", "wechat",
    ] {
        let entry = saved.get(key);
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
        providers.insert(
            key.to_owned(),
            json!({
                "enabled": enabled,
                "client_id": client_id,
                "redirect_uri": redirect_uri,
                "auth_scheme": "oauth2",
            }),
        );
    }
    Json(json!({ "providers": providers })).into_response()
}

pub async fn get_supported_auth_providers(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    Json(json!({
        "providers": [
            "email", "phone", "github", "google", "gitlab", "apple", "azure",
            "discord", "bitbucket", "facebook", "keycloak", "slack", "twitter",
            "wechat_miniprogram", "wechat_open"
        ]
    }))
    .into_response()
}

pub async fn get_auth_provider_item(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, provider)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let entry = state
        .mem
        .lock()
        .auth_providers
        .get(&project_ref)
        .and_then(|m| m.get(&provider))
        .cloned()
        .unwrap_or_else(|| json!({ "provider": provider, "id": provider, "enabled": false }));
    Json(entry).into_response()
}

pub async fn delete_auth_provider_item(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, provider)): Path<(String, String)>,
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
        .auth_providers
        .entry(project_ref.clone())
        .or_default()
        .remove(&provider);
    Json(json!({ "ok": true, "provider": provider, "id": provider, "enabled": false }))
        .into_response()
}

pub async fn get_custom_provider_item(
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
    let found = state
        .mem
        .lock()
        .auth_custom_providers
        .get(&project_ref)
        .and_then(|m| m.get(&identifier))
        .cloned();
    match found {
        Some(item) => Json(item).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "Custom provider not found"),
    }
}

pub async fn get_auth_jwt_settings(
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
    let owner_ref = state
        .auth_runtime_owner_ref
        .as_deref()
        .filter(|r| !r.is_empty() && *r != project_ref);
    let execution_mode = if owner_ref.is_some() {
        "shared"
    } else {
        "local"
    };
    let authority_ref = owner_ref.unwrap_or(&project_ref);
    let base = std::env::var("SUPACLOUD_BASE_DOMAIN")
        .or_else(|_| std::env::var("BASE_DOMAIN"))
        .ok()
        .map(|s| s.trim().trim_start_matches('.').to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "localhost".to_owned());
    let scheme = if base == "localhost" || base.ends_with(".localhost") || base.ends_with(".test") {
        "http"
    } else {
        "https"
    };
    let issuer = format!("{scheme}://{authority_ref}.api.{base}/auth/v1");
    let jwks_url = format!("{issuer}/.well-known/jwks.json");
    Json(json!({
        "project_ref": project_ref,
        "execution_mode": execution_mode,
        "authority_project_ref": authority_ref,
        "policy": {
            "access_expiry": 3600,
            "refresh_rotation": true,
        },
        "signing": {
            "algorithm": "ES256",
            "key_id": format!("supa-{authority_ref}-1"),
            "issuer": issuer,
            "jwks_url": jwks_url,
            "oauth_enabled": false,
            "migration_status": "ready",
        },
    }))
    .into_response()
}

pub async fn put_auth_jwt_settings(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    state
        .mem
        .lock()
        .auth_configs
        .insert(format!("{project_ref}:jwt"), body);
    get_auth_jwt_settings(State(state), Path(project_ref), Method::GET, uri, headers).await
}

pub async fn delete_auth_factor_compat(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, factor_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({ "ok": true, "project_ref": project_ref, "id": factor_id, "deleted": true }))
        .into_response()
}

pub async fn post_auth_generate_link_compat(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    proxy_data_gateway_streaming(
        &state,
        &Method::POST,
        "/auth/v1/admin/generate_link",
        &headers,
        serde_json::to_vec(&body).unwrap_or_default().into(),
    )
    .await
}

pub async fn post_auth_oauth_migrate(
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
    Json(json!({ "ok": true, "project_ref": project_ref, "migrated": true })).into_response()
}

pub async fn post_auth_wechat_variant(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    state
        .mem
        .lock()
        .auth_wechat_configs
        .insert(project_ref.clone(), body.clone());
    Json(json!({ "ok": true, "project_ref": project_ref, "config": body })).into_response()
}

pub async fn post_internal_captcha_verify(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let token_present = body
        .get("token")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    Json(json!({ "success": token_present, "project_ref": project_ref })).into_response()
}

pub async fn oauth_client_item_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, client_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if method == Method::DELETE {
        state
            .mem
            .lock()
            .auth_oauth_clients
            .entry(project_ref.clone())
            .or_default()
            .remove(&client_id);
        return Json(json!({ "ok": true, "client_id": client_id, "deleted": true }))
            .into_response();
    }
    if matches!(method, Method::PUT | Method::PATCH) {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
        state
            .mem
            .lock()
            .auth_oauth_clients
            .entry(project_ref.clone())
            .or_default()
            .insert(client_id.clone(), parsed.clone());
        return Json(parsed).into_response();
    }
    let found = state
        .mem
        .lock()
        .auth_oauth_clients
        .get(&project_ref)
        .and_then(|m| m.get(&client_id))
        .cloned();
    match found {
        Some(item) => Json(item).into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "OAuth client not found"),
    }
}

pub async fn get_project_secret_item(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, secret_name)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if let Some(pool) = state.meta_pool.as_ref() {
        if let Ok(client) = pool.inner().get().await {
            if let Ok(Some(row)) = client
                .query_opt(
                    "SELECT name, updated_at::text FROM public.project_secrets WHERE project_ref = $1 AND name = $2 LIMIT 1",
                    &[&project_ref, &secret_name],
                )
                .await
            {
                return Json(json!({
                    "name": row.get::<_, String>(0),
                    "value": "********",
                    "masked_value": "********",
                    "updated_at": row.get::<_, String>(1),
                }))
                .into_response();
            }
        }
    }
    let found = state
        .mem
        .lock()
        .project_secrets
        .get(&project_ref)
        .and_then(|m| m.get(&secret_name).cloned());
    match found {
        Some((_, updated_at)) => Json(json!({
            "name": secret_name,
            "value": "********",
            "masked_value": "********",
            "updated_at": updated_at,
        }))
        .into_response(),
        None => json_error(StatusCode::NOT_FOUND, "404", "Secret not found"),
    }
}

pub async fn list_function_versions(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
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
        .functions
        .get(&project_ref)
        .and_then(|m| m.get(&slug).cloned());
    let versions: Vec<Value> = item
        .into_iter()
        .map(|f| {
            json!({
                "version": f.version,
                "active": true,
                "verify_jwt": f.verify_jwt,
                "artifact_sha256": f.artifact_sha256,
                "size_bytes": f.size_bytes,
                "created_at": f.updated_at,
            })
        })
        .collect();
    Json(json!({ "project_ref": project_ref, "slug": slug, "versions": versions })).into_response()
}

pub async fn get_function_version_detail(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug, version)): Path<(String, String, String)>,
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
        "slug": slug,
        "version": version,
        "status": "active",
    }))
    .into_response()
}

pub async fn activate_function_version(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug, version)): Path<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "slug": slug,
        "version": version,
        "active": true,
    }))
    .into_response()
}

pub async fn get_function_source(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let functions_dir = std::env::var("SUPACLOUD_FUNCTIONS_DIR")
        .unwrap_or_else(|_| "/opt/supacloud/functions".to_owned());
    let candidate = std::path::PathBuf::from(functions_dir)
        .join(&project_ref)
        .join(format!("{slug}.ts"));
    let code = std::fs::read_to_string(&candidate).unwrap_or_default();
    Json(json!({
        "project_ref": project_ref,
        "slug": slug,
        "entrypoint": format!("{slug}.ts"),
        "source": code,
    }))
    .into_response()
}

pub async fn post_function_bundle(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, slug)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "slug": slug,
        "entrypoint": body.get("entrypoint").and_then(Value::as_str).unwrap_or("index.ts"),
        "bundled": true,
    }))
    .into_response()
}

pub async fn post_scheduled_function_trigger(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, schedule_id)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "schedule_id": schedule_id,
        "task_id": Uuid::new_v4().to_string(),
        "triggered_at": now_utc_iso(),
    }))
    .into_response()
}

pub async fn storage_bucket_item_handler(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, bucket)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if method == Method::DELETE {
        state
            .mem
            .lock()
            .storage_buckets
            .entry(project_ref.clone())
            .or_default()
            .remove(&bucket);
        return Json(json!({ "ok": true, "name": bucket, "deleted": true })).into_response();
    }
    if matches!(method, Method::PUT | Method::PATCH) {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
        state
            .mem
            .lock()
            .storage_buckets
            .entry(project_ref.clone())
            .or_default()
            .insert(bucket.clone(), parsed.clone());
        return Json(json!({ "ok": true, "name": bucket, "bucket": parsed })).into_response();
    }
    let found = state
        .mem
        .lock()
        .storage_buckets
        .get(&project_ref)
        .and_then(|m| m.get(&bucket))
        .cloned()
        .unwrap_or_else(|| json!({ "id": bucket, "name": bucket, "public": false }));
    Json(found).into_response()
}

pub async fn storage_config_compat_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let key = format!("{project_ref}:storage_cfg");
    if matches!(method, Method::PUT | Method::PATCH | Method::POST) {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
        let settings = parsed.get("settings").cloned().unwrap_or(parsed);
        let mut obj = settings.as_object().cloned().unwrap_or_default();
        obj.entry("revision".to_owned()).or_insert_with(|| json!(1));
        obj.entry("backend".to_owned())
            .or_insert_with(|| json!("local"));
        let val = Value::Object(obj);
        state
            .mem
            .lock()
            .storage_postprocess_configs
            .insert(key, val.clone());
        return Json(val).into_response();
    }
    let current = state
        .mem
        .lock()
        .storage_postprocess_configs
        .get(&key)
        .cloned()
        .unwrap_or_else(|| json!({ "backend": "local", "revision": 1, "enabled": false, "fileSizeLimit": 52_428_800 }));
    Json(current).into_response()
}

pub async fn storage_config_action_handler(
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
    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "path": uri.path(),
        "reachable": true,
        "actions": [],
    }))
    .into_response()
}

pub async fn post_chat_completions_bridge(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let pq = uri
        .path_and_query()
        .map(|v| v.as_str())
        .unwrap_or("/v1/chat/completions");
    proxy_data_gateway_streaming(&state, &Method::POST, pq, &headers, body).await
}

pub async fn proxy_dev_sessions_bridge(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let pq = uri
        .path_and_query()
        .map(|v| v.as_str())
        .unwrap_or("/v1/projects");
    proxy_data_gateway_streaming(&state, &method, pq, &headers, body).await
}

pub async fn get_global_cache_status(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let resp = proxy_data_gateway_streaming(
        &state,
        &Method::GET,
        "/internal/v1/admin/status",
        &headers,
        Bytes::new(),
    )
    .await;
    if resp.status() == StatusCode::BAD_GATEWAY {
        return Json(json!({ "ok": true, "l1": true, "activeTenants": 0, "degraded": true }))
            .into_response();
    }
    resp
}

pub async fn proxy_project_cache_bridge(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let target = if method == Method::GET {
        format!("/internal/v1/admin/projects/{project_ref}/status")
    } else if uri.path().ends_with("/purge") {
        format!("/internal/v1/admin/projects/{project_ref}/refresh")
    } else {
        "/internal/v1/admin/cache".to_owned()
    };
    let resp = proxy_data_gateway_streaming(&state, &method, &target, &headers, body).await;
    if resp.status() == StatusCode::BAD_GATEWAY {
        return Json(json!({
            "ok": true,
            "project_ref": project_ref,
            "status": "unavailable",
            "keys": [],
        }))
        .into_response();
    }
    resp
}

pub async fn proxy_project_cache_subpath_bridge(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, _rest)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    proxy_project_cache_bridge(State(state), Path(project_ref), method, uri, headers, body).await
}

pub async fn storage_vector_compat_stub(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    let _ = header::CONTENT_TYPE;
    json_error(
        StatusCode::NOT_IMPLEMENTED,
        "STORAGE_VECTOR_RETIRED",
        "Use /v1/storage/{project_ref}/vector/{operation} instead",
    )
}
