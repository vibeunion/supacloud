//! Pure-Rust `RMQTT` cluster integration for SupaCloud:
//! 1. `rmqtt-auth-http` authentication & Fail-Closed Topic ACL endpoints (`/internal/v1/rmqtt/{auth,acl}`)
//! 2. Stateless `@Job` Downlink MQTT 5.0 Publish proxy (`POST /v1/projects/{ref}/mqtt/publish`)
//!    forwarding tenant-scoped commands & MQTT 5.0 `user_properties` to `rmqtt-http-api`.
//!
//! Queue ingress runs separately in `supacloud-mqtt-ingress`.

use crate::project_mqtt_auth::{
    is_topic_authorized_for_project, parse_project_mqtt_username, verify_project_mqtt_login,
};
use crate::state::{authorize_project_route, json_error, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use supacloud_runtime_core::security::system_time_to_ms;

fn reserved_receipt_topic(topic: &str) -> bool {
    topic.trim().split('/').nth(2) == Some("receipts")
}

fn rmqtt_plain_reply(body: &'static str, cache_connection: bool) -> Response {
    let mut resp = (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        body,
    )
        .into_response();
    if cache_connection {
        resp.headers_mut()
            .insert("x-cache", HeaderValue::from_static("-1"));
    }
    resp
}

fn parse_rmqtt_params(uri: &Uri, headers: &HeaderMap, body: &Bytes) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(q) = uri.query() {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            map.insert(k.into_owned(), v.into_owned());
        }
    }
    if body.is_empty() {
        return map;
    }
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if content_type.contains("application/json") || body.first() == Some(&b'{') {
        if let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(body) {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    map.insert(k, s.to_owned());
                } else if !v.is_null() {
                    map.insert(k, v.to_string());
                }
            }
            return map;
        }
    }
    for (k, v) in url::form_urlencoded::parse(body.as_ref()) {
        map.insert(k.into_owned(), v.into_owned());
    }
    map
}

/// `POST /internal/v1/rmqtt/auth` — pure-Rust `RMQTT` `rmqtt-auth-http` authentication hook.
/// Returns `"allow"` (with `X-Cache: -1` active-connection caching, or `X-Superuser: true` for operator)
/// or `"deny"` (strict Fail-Closed; never yields `"ignore"`).
pub async fn rmqtt_http_auth_handler(
    State(state): State<Arc<ControlBffState>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let params = parse_rmqtt_params(&uri, &headers, &body);
    let username = params.get("username").map(String::as_str).unwrap_or("");
    let password = params.get("password").map(String::as_str).unwrap_or("");

    match verify_project_mqtt_login(&state, username, password) {
        Some(true) => {
            let mut resp = rmqtt_plain_reply("allow", true);
            resp.headers_mut()
                .insert("x-superuser", HeaderValue::from_static("true"));
            resp
        }
        Some(false)
            if params
                .get("clientid")
                .is_some_and(|id| id.starts_with("sc-ingress-")) =>
        {
            rmqtt_plain_reply("deny", false)
        }
        Some(false) => rmqtt_plain_reply("allow", true),
        None => rmqtt_plain_reply("deny", false),
    }
}

/// `POST /internal/v1/rmqtt/acl` — pure-Rust `RMQTT` `rmqtt-auth-http` Topic ACL hook.
/// `RMQTT` passes `access` as `"1"` / `"subscribe"` (read) or `"2"` / `"publish"` (write)
/// and `topic` (e.g. `tenants/<project_ref>/jobs/<queue>`).
pub async fn rmqtt_http_acl_handler(
    State(state): State<Arc<ControlBffState>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let params = parse_rmqtt_params(&uri, &headers, &body);
    let username = params.get("username").map(String::as_str).unwrap_or("");
    let topic = params.get("topic").map(String::as_str).unwrap_or("");
    let access = params.get("access").map(String::as_str).unwrap_or("");

    if state
        .mqtt_config
        .operator_username
        .as_deref()
        .is_some_and(|op| op == username && !op.starts_with("proj:"))
    {
        return rmqtt_plain_reply("allow", false);
    }
    let Some((project_ref, _)) = parse_project_mqtt_username(username) else {
        return rmqtt_plain_reply("deny", false);
    };
    if !is_topic_authorized_for_project(project_ref, topic) {
        return rmqtt_plain_reply("deny", false);
    }

    let is_write = matches!(
        access.trim().to_ascii_lowercase().as_str(),
        "2" | "publish" | "write" | "pubsub"
    );
    let is_read = matches!(
        access.trim().to_ascii_lowercase().as_str(),
        "1" | "subscribe" | "read" | "pubsub"
    );
    if (!is_write && !is_read) || (is_write && reserved_receipt_topic(topic)) {
        return rmqtt_plain_reply("deny", false);
    }

    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let mem = state.mem.lock();
    if let Some(list) = mem.mqtt_credentials.get(project_ref) {
        let matching: Vec<_> = list
            .iter()
            .filter(|c| c.username == username && c.expires_at_ms.is_none_or(|exp| exp > now_ms))
            .collect();
        if !matching.is_empty() {
            let permitted = matching
                .iter()
                .all(|c| (!is_write || c.can_publish) && (!is_read || c.can_subscribe));
            return if permitted {
                let mut response = rmqtt_plain_reply("allow", false);
                if is_write && !is_read {
                    let ttl = matching
                        .iter()
                        .filter_map(|c| c.expires_at_ms)
                        .fold(5_000, |ttl, expiry| ttl.min(expiry.saturating_sub(now_ms)));
                    response
                        .headers_mut()
                        .insert("x-cache", HeaderValue::from(ttl));
                }
                response
            } else {
                rmqtt_plain_reply("deny", false)
            };
        }
    }

    // Runtime service credentials are authenticated separately from issued device credentials.
    if username == format!("proj:{project_ref}")
        && mem.project_runtime_materials.contains_key(project_ref)
    {
        return rmqtt_plain_reply("allow", false);
    }
    rmqtt_plain_reply("deny", false)
}

/// `POST /v1/projects/{project_ref}/mqtt/publish` — stateless downlink MQTT 5.0 publish API
/// called by `@Job` workers to push commands/events back to IoT devices via `rmqtt-http-api`
/// (`POST /api/v1/mqtt/publish`), strictly enforcing `tenants/{project_ref}/...` Topic ACL.
pub async fn project_mqtt_downlink_publish_handler(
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
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return json_error(
                StatusCode::BAD_REQUEST,
                "INVALID_JSON",
                "Invalid JSON body for MQTT downlink publish",
            )
        }
    };
    let Some(raw_topic) = parsed.get("topic").and_then(Value::as_str) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "MQTT_TOPIC_REQUIRED",
            "MQTT publish payload requires a string 'topic'",
        );
    };
    let normalized_topic = if raw_topic.starts_with(&format!("tenants/{project_ref}/"))
        || raw_topic == format!("tenants/{project_ref}")
    {
        raw_topic.to_owned()
    } else if !raw_topic.starts_with("tenants/") && !raw_topic.starts_with("tenants.") {
        format!(
            "tenants/{project_ref}/{}",
            raw_topic.trim_start_matches('/')
        )
    } else {
        raw_topic.to_owned()
    };

    if !is_topic_authorized_for_project(&project_ref, &normalized_topic)
        || reserved_receipt_topic(&normalized_topic)
        || normalized_topic.contains(['#', '+', ','])
    {
        return json_error(
            StatusCode::FORBIDDEN,
            "MQTT_TOPIC_CROSS_TENANT_FORBIDDEN",
            format!("Topic '{normalized_topic}' is outside project '{project_ref}' namespace"),
        );
    }

    let qos = parsed
        .get("qos")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .min(2);
    let retain = parsed
        .get("retain")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let encoding = parsed
        .get("encoding")
        .and_then(Value::as_str)
        .unwrap_or("plain");
    let payload_val = parsed.get("payload").cloned().unwrap_or_else(|| json!(""));
    let payload_str = match &payload_val {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let user_props = parsed
        .get("user_properties")
        .or_else(|| parsed.pointer("/properties/user_properties"))
        .cloned()
        .unwrap_or_else(|| json!({}));

    let rmqtt_body = json!({
        "topic": normalized_topic,
        "payload": payload_str,
        "qos": qos,
        "retain": retain,
        "encoding": encoding,
        "properties": {
            "user_properties": user_props,
        },
    });

    let Some(ref http_api_url) = state.mqtt_config.rmqtt_http_api_url else {
        return Json(json!({
            "ok": true,
            "simulated": true,
            "project_ref": project_ref,
            "topic": normalized_topic,
            "qos": qos,
            "retain": retain,
        }))
        .into_response();
    };

    let endpoint = format!("{}/api/v1/mqtt/publish", http_api_url.trim_end_matches('/'));
    let mut req = state.http.post(&endpoint).json(&rmqtt_body);
    if let Some(ref bearer) = state.mqtt_config.rmqtt_http_bearer_token {
        req = req.bearer_auth(bearer);
    }
    match req.send().await {
        Ok(upstream) if upstream.status().is_success() => Json(json!({
            "ok": true,
            "project_ref": project_ref,
            "topic": normalized_topic,
            "qos": qos,
            "retain": retain,
        }))
        .into_response(),
        Ok(upstream) => json_error(
            StatusCode::BAD_GATEWAY,
            "RMQTT_PUBLISH_UPSTREAM_ERROR",
            format!("RMQTT HTTP API returned {}", upstream.status()),
        ),
        Err(err) => json_error(
            StatusCode::BAD_GATEWAY,
            "RMQTT_PUBLISH_UNREACHABLE",
            format!("Failed reaching RMQTT HTTP API: {err}"),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_mqtt_auth::issue_project_mqtt_credential_handler;
    use axum::http::HeaderValue;
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };

    fn test_state() -> Arc<ControlBffState> {
        let auth = ControlPlaneAuthResolver::new(
            Some("master-tok".into()),
            StudioSessionManager::new(Arc::new(InMemoryStudioSessionStore::new()), "admin", "pw"),
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        Arc::new(ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef",
            "supacloud-edge-supervisor",
            format!("{}://localhost:8080", "http"),
            format!("{}://localhost:8081", "http"),
        ))
    }

    #[tokio::test]
    async fn rmqtt_auth_acl_and_downlink_publish_enforce_tenant_boundaries() {
        let state = test_state();
        let mut admin_headers = HeaderMap::new();
        admin_headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer master-tok"),
        );

        // 1. Issue MQTT 5.0 device credential and verify RMQTT HTTP Auth + X-Cache: -1 + Topic ACL
        let issue_resp = issue_project_mqtt_credential_handler(
            State(state.clone()),
            Path("proj-rust".into()),
            Method::POST,
            "/v1/projects/proj-rust/mqtt/credentials".parse().unwrap(),
            admin_headers.clone(),
            Bytes::from(
                json!({
                    "client_id": "gateway-5g",
                    "can_publish": true,
                    "can_subscribe": true
                })
                .to_string(),
            ),
        )
        .await;
        let issued: Value = serde_json::from_slice(
            &axum::body::to_bytes(issue_resp.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        let username = issued["username"].as_str().unwrap();
        let password = issued["password"].as_str().unwrap();

        let auth_resp = rmqtt_http_auth_handler(
            State(state.clone()),
            "/internal/v1/rmqtt/auth".parse().unwrap(),
            HeaderMap::new(),
            Bytes::from(
                json!({
                    "username": username,
                    "password": password,
                    "clientid": "gateway-5g"
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(auth_resp.headers().get("x-cache").unwrap(), "-1");
        let auth_text = axum::body::to_bytes(auth_resp.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(&auth_text[..], b"allow");

        // Cache publish grants for a bounded time only.
        let acl_own = rmqtt_http_acl_handler(
            State(state.clone()),
            "/internal/v1/rmqtt/acl".parse().unwrap(),
            HeaderMap::new(),
            Bytes::from(
                json!({
                    "username": username,
                    "access": "2",
                    "topic": "tenants/proj-rust/jobs/telemetry_ingest"
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(acl_own.headers().get("x-cache").unwrap(), "5000");
        assert_eq!(
            &axum::body::to_bytes(acl_own.into_body(), 1024)
                .await
                .unwrap()[..],
            b"allow"
        );

        let acl_cross = rmqtt_http_acl_handler(
            State(state.clone()),
            "/internal/v1/rmqtt/acl".parse().unwrap(),
            HeaderMap::new(),
            Bytes::from(
                json!({
                    "username": username,
                    "access": "2",
                    "topic": "tenants/proj-other/jobs/telemetry_ingest"
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(
            &axum::body::to_bytes(acl_cross.into_body(), 1024)
                .await
                .unwrap()[..],
            b"deny"
        );

        for access in ["2", "pubsub"] {
            let reply = rmqtt_http_acl_handler(
                State(state.clone()),
                "/internal/v1/rmqtt/acl".parse().unwrap(),
                HeaderMap::new(),
                Bytes::from(
                    json!({
                        "username": username, "access": access,
                        "topic": "tenants/proj-rust/receipts/orders/key"
                    })
                    .to_string(),
                ),
            )
            .await;
            assert_eq!(
                &axum::body::to_bytes(reply.into_body(), 1024).await.unwrap()[..],
                b"deny"
            );
        }

        // Stateless downlink blocks cross-tenant topics and auto-scopes relative topics.
        let bad_downlink = project_mqtt_downlink_publish_handler(
            State(state.clone()),
            Path("proj-rust".into()),
            Method::POST,
            "/v1/projects/proj-rust/mqtt/publish".parse().unwrap(),
            admin_headers.clone(),
            Bytes::from(
                json!({
                    "topic": "tenants/proj-victim/commands/reboot",
                    "payload": { "cmd": "reboot" }
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(bad_downlink.status(), StatusCode::FORBIDDEN);

        let good_downlink = project_mqtt_downlink_publish_handler(
            State(state),
            Path("proj-rust".into()),
            Method::POST,
            "/v1/projects/proj-rust/mqtt/publish".parse().unwrap(),
            admin_headers,
            Bytes::from(
                json!({
                    "topic": "commands/gateway-5g",
                    "qos": 1,
                    "user_properties": { "correlation_id": "job-99" },
                    "payload": { "ack_seq": 31 }
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(good_downlink.status(), StatusCode::OK);
        let good_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(good_downlink.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(good_json["topic"], "tenants/proj-rust/commands/gateway-5g");
    }
}
