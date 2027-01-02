//! Compatibility routes for auth aliases, JWT settings, OAuth clients, secret
//! item reads, edge function versions/source/bundle, scheduled-function trigger,
//! storage config, and streaming `control-bff -> data-gateway` bridges
//! (`/v1/chat/completions`, `/dev-sessions`, `/cache`).

use crate::state::{
    authorize_admin, authorize_project_route, json_error, now_utc_iso, ControlBffState,
};
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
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
                | "x-project-ref"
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

pub(crate) async fn proxy_data_gateway_streaming(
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

pub async fn get_auth_studio_providers(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    crate::wechat_auth::build_studio_providers_response(
        State(state),
        Path(project_ref),
        method,
        uri,
        headers,
    )
    .await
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
            "wechat", "wechat_miniprogram", "wechat_mp", "wechat_open"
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
    let key = provider.trim().to_ascii_lowercase();
    let map = crate::wechat_auth::load_external_providers_map(&state, &project_ref).await;
    let lookup_key = if key == "wechat_open" {
        "wechat"
    } else if key == "wechat_mini" {
        "wechat_miniprogram"
    } else {
        key.as_str()
    };
    if let Some(mut entry) = map.get(lookup_key).cloned() {
        if let Some(obj) = entry.as_object_mut() {
            obj.insert("provider".to_owned(), Value::String(provider.clone()));
            obj.insert("id".to_owned(), Value::String(provider));
        }
        return Json(entry).into_response();
    }
    Json(json!({ "provider": provider, "id": provider, "enabled": false })).into_response()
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
    if supacloud_auth_broker::wechat::is_wechat_provider_key(&provider) {
        return match supacloud_auth_broker::wechat::disable_wechat_studio_provider(
            &*state,
            &project_ref,
            &provider,
        )
        .await
        {
            Ok(receipt) => Json(receipt).into_response(),
            Err(resp) => resp,
        };
    }
    let key = provider.trim().to_ascii_lowercase();
    state
        .mem
        .lock()
        .auth_providers
        .entry(project_ref.clone())
        .or_default()
        .remove(&key);
    if let Some(map) = state.mem.lock().control_secrets.get_mut(&project_ref) {
        map.remove(&(
            crate::wechat_auth::OAUTH_PROVIDER_SECRET_SCOPE.to_owned(),
            format!("{key}_client_secret"),
        ));
    }
    if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            let secret_name = format!("{key}_client_secret");
            let _ = client
                .execute(
                    "DELETE FROM public.project_control_secrets
                     WHERE project_ref = $1 AND scope = $2 AND name = $3",
                    &[
                        &project_ref,
                        &crate::wechat_auth::OAUTH_PROVIDER_SECRET_SCOPE,
                        &secret_name,
                    ],
                )
                .await;
            let patch = json!({ key: { "enabled": false, "client_id": "", "redirect_uri": "" } });
            let _ = client
                .execute(
                    "UPDATE public.projects
                     SET config = jsonb_set(
                         COALESCE(config, '{}'::jsonb),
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

pub async fn post_auth_oauth_migrate(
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
    let parsed: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice::<Value>(&body) {
            Ok(v) if v.is_object() => v,
            Ok(_) | Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "400",
                    "OAuth migrate payload must be a JSON object",
                );
            }
        }
    };
    let requested_dcr = parsed
        .get("allow_dynamic_registration")
        .and_then(Value::as_bool);
    {
        let mut guard = state.mem.lock();
        let entry = guard
            .auth_oauth_server_configs
            .entry(project_ref.clone())
            .or_insert_with(|| json!({}));
        if let Value::Object(ref mut cur) = entry {
            cur.insert("enabled".to_owned(), Value::Bool(true));
            if let Some(allow) = requested_dcr {
                cur.insert("allow_dynamic_registration".to_owned(), Value::Bool(allow));
            }
        }
    }
    if let Some(allow) = requested_dcr {
        if let Some(project) =
            crate::runtime_material::load_project_material(&state, &project_ref).await
        {
            if let Some(fk) =
                crate::ferriskey_routes::resolve_ferriskey_project_config(&state, &project)
            {
                fk.put_realm_settings_json(
                    &state.http,
                    json!({
                        "default_signing_algorithm": "ES256",
                        "dcr_enabled": allow,
                        "cimd_enabled": true,
                    }),
                )
                .await;
            }
        }
    }
    Json(crate::auth_surfaces::build_oauth_server_status_json(&state, &project_ref).await)
        .into_response()
}

pub async fn post_auth_wechat_variant(
    state: State<Arc<ControlBffState>>,
    project_ref: Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Json<Value>,
) -> Response {
    let path = uri.path();
    if path.ends_with("/miniprogram") {
        crate::wechat_auth::post_auth_wechat_miniprogram_handler(
            state,
            project_ref,
            method,
            uri,
            headers,
            body,
        )
        .await
    } else if path.ends_with("/mp") {
        crate::wechat_auth::post_auth_wechat_mp_handler(
            state,
            project_ref,
            method,
            uri,
            headers,
            body,
        )
        .await
    } else {
        crate::wechat_auth::post_auth_wechat_open_handler(
            state,
            project_ref,
            method,
            uri,
            headers,
            body,
        )
        .await
    }
}

pub async fn post_internal_captcha_verify(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let is_internal = uri.path().contains("/internal/");
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        if is_internal {
            return resp;
        }
        // Public /captcha/verify also accepts a matching project publishable/anon API key.
        let api_key = headers
            .get("apikey")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .unwrap_or("");
        if api_key.is_empty() {
            return resp;
        }
        let Some(project) =
            crate::runtime_material::load_project_material(&state, &project_ref).await
        else {
            return resp;
        };
        let key_ok = [
            project.anon_key.as_str(),
            project.service_role_key.as_str(),
            project.publishable_key.as_str(),
            project.secret_key.as_str(),
        ]
        .iter()
        .any(|cand| {
            !cand.is_empty()
                && subtle::ConstantTimeEq::ct_eq(api_key.as_bytes(), cand.as_bytes()).unwrap_u8()
                    == 1
        });
        if !key_ok {
            return resp;
        }
    }

    let auth_cfg = if let Some(ref pool) = state.meta_pool {
        if let Ok(client) = pool.inner().get().await {
            client
                .query_opt(
                    "SELECT COALESCE(config->'auth', '{}'::jsonb) FROM public.projects WHERE ref = $1 AND deleted_at IS NULL",
                    &[&project_ref],
                )
                .await
                .ok()
                .flatten()
                .map(|r| r.get::<_, Value>(0))
                .unwrap_or_else(|| json!({}))
        } else {
            json!({})
        }
    } else {
        state
            .mem
            .lock()
            .auth_configs
            .get(&project_ref)
            .cloned()
            .unwrap_or_else(|| json!({}))
    };

    let enabled = auth_cfg
        .get("security_captcha_enabled")
        .and_then(Value::as_bool);
    let provider = body
        .get("provider")
        .and_then(Value::as_str)
        .or_else(|| {
            auth_cfg
                .get("security_captcha_provider")
                .and_then(Value::as_str)
        })
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "hcaptcha".to_owned());

    let token = body
        .get("token")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let remote_ip = body
        .get("remote_ip")
        .or_else(|| body.get("remoteip"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let expected_action = body
        .get("expected_action")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let is_geetest = provider == "geetest";
    let geetest_lot = body
        .get("lot_number")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let geetest_out = body
        .get("captcha_output")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let geetest_pass = body
        .get("pass_token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let geetest_gen = body
        .get("gen_time")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let missing_input = if is_geetest {
        geetest_lot.is_empty()
            || geetest_out.is_empty()
            || geetest_pass.is_empty()
            || geetest_gen.is_empty()
    } else {
        token.is_empty()
    };
    if missing_input {
        return Json(json!({
            "verified": false,
            "success": false,
            "provider": provider,
            "project_ref": project_ref,
            "score": Value::Null,
            "action": Value::Null,
            "hostname": Value::Null,
            "challenge_ts": Value::Null,
            "error_codes": ["missing-input-response"],
        }))
        .into_response();
    }

    let secret_candidates = [
        format!("{provider}_secret_key"),
        "secret_key".to_owned(),
        "security_captcha_secret".to_owned(),
    ];
    let mut secret_opt = None;
    for name in &secret_candidates {
        if let Some(val) = supacloud_auth_broker::tencent_sms::read_control_secret_plain(
            &*state,
            &project_ref,
            "captcha",
            name,
        )
        .await
        {
            if !val.trim().is_empty() {
                secret_opt = Some(val);
                break;
            }
        }
    }

    if provider == "local"
        || (enabled != Some(true)
            && secret_opt.is_none()
            && state.captcha_verify_url_override.is_none())
    {
        return Json(json!({
            "verified": true,
            "success": true,
            "provider": provider,
            "project_ref": project_ref,
            "score": Value::Null,
            "action": Value::Null,
            "hostname": Value::Null,
            "challenge_ts": Value::Null,
            "error_codes": [],
        }))
        .into_response();
    }

    let Some(secret) = secret_opt else {
        return json_error(
            StatusCode::PRECONDITION_FAILED,
            "CAPTCHA_SECRET_NOT_CONFIGURED",
            format!("CAPTCHA provider '{provider}' is enabled but no secret key is configured"),
        );
    };

    let endpoint = if let Some(ref ov) = state.captcha_verify_url_override {
        ov.clone()
    } else {
        match provider.as_str() {
            "turnstile" => "https://challenges.cloudflare.com/turnstile/v0/siteverify".to_owned(),
            "hcaptcha" => "https://api.hcaptcha.com/siteverify".to_owned(),
            "recaptcha" => "https://www.google.com/recaptcha/api/siteverify".to_owned(),
            "geetest" => {
                let captcha_id = body
                    .get("captcha_id")
                    .or_else(|| auth_cfg.get("security_captcha_site_key"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                format!(
                    "https://gcaptcha4.geetest.com/validate?captcha_id={}",
                    percent_encoding::utf8_percent_encode(
                        captcha_id,
                        percent_encoding::NON_ALPHANUMERIC
                    )
                )
            }
            other => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "UNSUPPORTED_CAPTCHA_PROVIDER",
                    format!("Unsupported CAPTCHA provider '{other}'"),
                );
            }
        }
    };

    let mut form_fields: Vec<(&str, String)> = Vec::new();
    if is_geetest {
        use hmac::{Hmac, Mac};
        use sha2::Sha256;
        let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "CAPTCHA_SIGN_ERROR",
                "Failed to initialize Geetest HMAC signer",
            );
        };
        mac.update(geetest_lot.as_bytes());
        let sign_token = hex::encode(mac.finalize().into_bytes());
        form_fields.push(("lot_number", geetest_lot.to_owned()));
        form_fields.push(("captcha_output", geetest_out.to_owned()));
        form_fields.push(("pass_token", geetest_pass.to_owned()));
        form_fields.push(("gen_time", geetest_gen.to_owned()));
        form_fields.push(("sign_token", sign_token));
    } else {
        form_fields.push(("secret", secret));
        form_fields.push(("response", token.to_owned()));
        if let Some(ip) = remote_ip {
            form_fields.push(("remoteip", ip.to_owned()));
        }
    }

    let resp = match state
        .http
        .post(&endpoint)
        .timeout(std::time::Duration::from_secs(5))
        .form(&form_fields)
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return json_error(
                StatusCode::BAD_GATEWAY,
                "CAPTCHA_UPSTREAM_UNAVAILABLE",
                format!("CAPTCHA verification upstream request failed: {err}"),
            );
        }
    };
    let status = resp.status();
    let payload: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !status.is_success() {
        return json_error(
            StatusCode::BAD_GATEWAY,
            "CAPTCHA_UPSTREAM_ERROR",
            format!(
                "CAPTCHA verification upstream returned HTTP {}",
                status.as_u16()
            ),
        );
    }

    let mut verified = if is_geetest {
        payload.get("result").and_then(Value::as_str) == Some("success")
    } else {
        payload.get("success").and_then(Value::as_bool) == Some(true)
    };
    let action = payload
        .get("action")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut error_codes: Vec<String> = payload
        .get("error-codes")
        .or_else(|| payload.get("error_codes"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if verified {
        if let Some(expected) = expected_action {
            if action.as_deref() != Some(expected) {
                verified = false;
                error_codes.push("action-mismatch".to_owned());
            }
        }
    }

    Json(json!({
        "verified": verified,
        "success": verified,
        "provider": provider,
        "project_ref": project_ref,
        "score": payload.get("score").cloned().unwrap_or(Value::Null),
        "action": action,
        "hostname": payload.get("hostname").cloned().unwrap_or(Value::Null),
        "challenge_ts": payload.get("challenge_ts").cloned().unwrap_or(Value::Null),
        "error_codes": error_codes,
    }))
    .into_response()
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
        if let Some(resp) = crate::auth_gateway_broker::proxy_gotrue_oauth_clients_request(
            &state,
            &project_ref,
            Method::DELETE,
            Some(&client_id),
            None,
            None,
        )
        .await
        {
            return resp;
        }
        state
            .mem
            .lock()
            .auth_oauth_clients
            .entry(project_ref.clone())
            .or_default()
            .remove(&client_id);
        return StatusCode::NO_CONTENT.into_response();
    }
    if matches!(method, Method::PUT | Method::PATCH) {
        let parsed: Value = match serde_json::from_slice::<Value>(&body) {
            Ok(v) if v.is_object() => v,
            Ok(_) | Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "400",
                    "OAuth client update payload must be a JSON object",
                );
            }
        };
        if let Some(resp) = crate::auth_gateway_broker::proxy_gotrue_oauth_clients_request(
            &state,
            &project_ref,
            Method::PUT,
            Some(&client_id),
            None,
            Some(parsed.clone()),
        )
        .await
        {
            return resp;
        }
        let updated = {
            let mut guard = state.mem.lock();
            let map = guard
                .auth_oauth_clients
                .entry(project_ref.clone())
                .or_default();
            let entry = map.entry(client_id.clone()).or_insert_with(|| {
                json!({
                    "client_id": client_id,
                    "client_type": "confidential",
                    "registration_type": "manual",
                })
            });
            if let (Some(dst), Some(src)) = (entry.as_object_mut(), parsed.as_object()) {
                for (k, v) in src {
                    if k != "client_id" && k != "client_secret_hash" {
                        dst.insert(k.clone(), v.clone());
                    }
                }
                dst.insert("updated_at".to_owned(), Value::String(now_utc_iso()));
            }
            crate::auth_surfaces::strip_internal_oauth_client_fields(entry, false)
        };
        return Json(updated).into_response();
    }
    if let Some(resp) = crate::auth_gateway_broker::proxy_gotrue_oauth_clients_request(
        &state,
        &project_ref,
        Method::GET,
        Some(&client_id),
        None,
        None,
    )
    .await
    {
        return resp;
    }
    let found = state
        .mem
        .lock()
        .auth_oauth_clients
        .get(&project_ref)
        .and_then(|m| m.get(&client_id))
        .map(|v| crate::auth_surfaces::strip_internal_oauth_client_fields(v, false));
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
    let upstream = crate::auth_and_functions::forward_storage_management_to_gateway(
        &state,
        method.clone(),
        &uri,
        &headers,
        Body::from(body.clone()),
        Some(project_ref.clone()),
    )
    .await;
    if upstream.status() != StatusCode::BAD_GATEWAY {
        return upstream;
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
    mut headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    if let Ok(hv) = HeaderValue::from_str(&project_ref) {
        headers.insert(HeaderName::from_static("x-supacloud-project-ref"), hv);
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
