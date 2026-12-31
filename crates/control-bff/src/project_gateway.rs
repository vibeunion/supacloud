//! Admin-authenticated gateway control-plane proxy (`/v1/projects/{project_ref}/gateway/{*rest}`)
//! and internal Pingap Admin loopback RPC barriers (`reconcile`, `applications/verify`,
//! `applications/verify-absent`, `gateway/normalize-routes`) for application cutovers.

use crate::state::{authorize_admin, json_error, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::sync::Arc;

const HOP_AND_AUTH_HEADERS: &[&str] = &[
    "authorization",
    "connection",
    "content-length",
    "cookie",
    "host",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

fn valid_project_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn attach_admin_auth(
    state: &ControlBffState,
    req: reqwest::RequestBuilder,
) -> reqwest::RequestBuilder {
    match state.gateway_admin_token.as_deref() {
        Some(token) if !token.is_empty() => req.bearer_auth(token),
        _ => req,
    }
}

pub async fn proxy_project_gateway(
    State(state): State<Arc<ControlBffState>>,
    Path((project_ref, rest)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    if !valid_project_ref(&project_ref) {
        return json_error(StatusCode::BAD_REQUEST, "400", "Invalid project_ref");
    }

    let base = state.gateway_admin_url.trim_end_matches('/');
    let sub = rest.trim_matches('/');

    if method == Method::POST && sub == "rebuild-all" {
        let clean = uri
            .query()
            .is_some_and(|q| q.split('&').any(|kv| kv == "clean=true" || kv == "clean=1"));
        let target = format!("{base}/api/v1/reconcile");
        let req = attach_admin_auth(
            &state,
            state.http.post(&target).json(&json!({
                "project_ref": project_ref,
                "clean": clean,
            })),
        );
        return match req.send().await {
            Ok(upstream) => {
                let status = StatusCode::from_u16(upstream.status().as_u16())
                    .unwrap_or(StatusCode::BAD_GATEWAY);
                let val: Value = upstream.json().await.unwrap_or_else(|_| json!({}));
                (status, Json(val)).into_response()
            }
            Err(err) => json_error(
                StatusCode::BAD_GATEWAY,
                "GATEWAY_ADMIN_UNAVAILABLE",
                format!("Pingap edge gateway admin is unavailable: {err}"),
            ),
        };
    }

    let query = uri.query().map(|q| format!("?{q}")).unwrap_or_default();
    let target = format!("{base}/api/v1/projects/{project_ref}/gateway/{sub}{query}");
    let mut req = attach_admin_auth(&state, state.http.request(method.clone(), &target));
    for (k, v) in &headers {
        let lower = k.as_str().to_ascii_lowercase();
        if !HOP_AND_AUTH_HEADERS.contains(&lower.as_str()) {
            req = req.header(k, v);
        }
    }
    if !matches!(method, Method::GET | Method::HEAD) && !body.is_empty() {
        req = req.body(body);
    }

    match req.send().await {
        Ok(upstream) => {
            let status =
                StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut resp_headers = HeaderMap::new();
            for (k, v) in upstream.headers() {
                let lower = k.as_str().to_ascii_lowercase();
                if HOP_AND_AUTH_HEADERS.contains(&lower.as_str()) || lower == "content-encoding" {
                    continue;
                }
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    resp_headers.append(hn, hv);
                }
            }
            let bytes = upstream.bytes().await.unwrap_or_default();
            let mut resp = Response::new(axum::body::Body::from(bytes));
            *resp.status_mut() = status;
            *resp.headers_mut() = resp_headers;
            resp
        }
        Err(err) => json_error(
            StatusCode::BAD_GATEWAY,
            "GATEWAY_ADMIN_UNAVAILABLE",
            format!("Pingap edge gateway admin is unavailable: {err}"),
        ),
    }
}

pub(crate) async fn gateway_reconcile(
    state: &ControlBffState,
    project_ref: &str,
) -> Result<Value, (StatusCode, String)> {
    gateway_reconcile_with_project_check(state, project_ref, false).await
}

pub(crate) async fn gateway_reconcile_requiring_project(
    state: &ControlBffState,
    project_ref: &str,
) -> Result<Value, (StatusCode, String)> {
    gateway_reconcile_with_project_check(state, project_ref, true).await
}

async fn gateway_reconcile_with_project_check(
    state: &ControlBffState,
    project_ref: &str,
    require_project: bool,
) -> Result<Value, (StatusCode, String)> {
    let base = state.gateway_admin_url.trim_end_matches('/');
    let url = format!("{base}/api/v1/reconcile");
    let req = attach_admin_auth(
        state,
        state.http.post(&url).json(&json!({
            "project_ref": project_ref,
            "require_project": require_project,
        })),
    );
    let resp = req.send().await.map_err(|err| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            format!("Pingap edge gateway unreachable during reconcile: {err}"),
        )
    })?;
    let status =
        StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    let receipt_ok = body.get("ok").and_then(Value::as_bool) == Some(true);
    let receipt_hash_ok = body
        .get("config_hash")
        .and_then(Value::as_str)
        .is_some_and(|hash| !hash.trim().is_empty());
    if !status.is_success() || !receipt_ok || !receipt_hash_ok {
        let msg = body
            .get("error")
            .or_else(|| body.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("Gateway reconcile receipt invalid")
            .to_owned();
        let effective = if status.is_success() {
            StatusCode::BAD_GATEWAY
        } else {
            status
        };
        return Err((effective, msg));
    }
    Ok(body)
}

pub(crate) async fn gateway_verify_application(
    state: &ControlBffState,
    active_record: &Value,
) -> Result<(), (StatusCode, String)> {
    let base = state.gateway_admin_url.trim_end_matches('/');
    let url = format!("{base}/api/v1/applications/verify");
    let req = attach_admin_auth(state, state.http.post(&url).json(active_record));
    let resp = req.send().await.map_err(|err| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            format!("Pingap application route verification unreachable: {err}"),
        )
    })?;
    let status =
        StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !status.is_success() || body.get("ok").and_then(Value::as_bool) != Some(true) {
        let msg = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Application route verification failed")
            .to_owned();
        return Err((status, msg));
    }
    Ok(())
}

pub(crate) async fn gateway_verify_application_absent(
    state: &ControlBffState,
    active_record: &Value,
) -> Result<(), (StatusCode, String)> {
    let base = state.gateway_admin_url.trim_end_matches('/');
    let url = format!("{base}/api/v1/applications/verify-absent");
    let req = attach_admin_auth(state, state.http.post(&url).json(active_record));
    let resp = req.send().await.map_err(|err| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            format!("Pingap application route absence verification unreachable: {err}"),
        )
    })?;
    let status =
        StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !status.is_success() || body.get("ok").and_then(Value::as_bool) != Some(true) {
        let msg = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Application route absence verification failed")
            .to_owned();
        return Err((status, msg));
    }
    Ok(())
}

pub(crate) async fn gateway_normalize_routes(
    state: &ControlBffState,
    routes: &Value,
) -> Result<Vec<Value>, (StatusCode, String)> {
    let base = state.gateway_admin_url.trim_end_matches('/');
    let url = format!("{base}/api/v1/gateway/normalize-routes");
    let req = attach_admin_auth(
        state,
        state.http.post(&url).json(&json!({ "routes": routes })),
    );
    let resp = req.send().await.map_err(|err| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            format!("Pingap route normalizer unreachable: {err}"),
        )
    })?;
    let status =
        StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !status.is_success() || body.get("ok").and_then(Value::as_bool) != Some(true) {
        let msg = body
            .get("message")
            .or_else(|| body.get("error"))
            .and_then(Value::as_str)
            .unwrap_or("Invalid custom gateway routes")
            .to_owned();
        return Err((status, msg));
    }
    body.get("routes")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Malformed gateway route normalizer response".to_owned(),
            )
        })
}
