//! Multi-tenant RabbitMQ / MQTT broker configuration, scoped credential issuance,
//! and official RabbitMQ `rabbitmq_auth_backend_http` webhook endpoints enforcing
//! strict `tenants/{project_ref}/#` (`tenants.{project_ref}.#`) topic isolation.

use crate::state::{authorize_project_route, json_error, now_utc_iso, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use subtle::ConstantTimeEq;
use supacloud_contracts::is_operational_project_ref;
use supacloud_meta_db::AuditEventRecord;
use supacloud_runtime_core::security::system_time_to_ms;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MqttBrokerRuntimeConfig {
    pub enabled: bool,
    pub provider: String,
    pub broker_url: String,
    pub broker_host: String,
    pub broker_port: u16,
    pub operator_username: Option<String>,
    pub operator_password: Option<String>,
    pub rmqtt_http_api_url: Option<String>,
    pub rmqtt_http_bearer_token: Option<String>,
}

impl MqttBrokerRuntimeConfig {
    pub fn from_env() -> Self {
        let enabled = std::env::var("MQTT_ENABLED").ok().is_some_and(|v| {
            matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
        });
        let rmqtt_http_api_url = std::env::var("RMQTT_HTTP_API_URL")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        let rmqtt_http_bearer_token = std::env::var("RMQTT_HTTP_BEARER_TOKEN")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        let provider = std::env::var("MQTT_PROVIDER")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "rmqtt".to_owned());
        let default_host = if provider == "rabbitmq" {
            "rabbitmq"
        } else {
            "rmqtt"
        };
        let broker_host = std::env::var("MQTT_BROKER_HOST")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| default_host.to_owned());
        let broker_port = std::env::var("MQTT_BROKER_PORT")
            .or_else(|_| std::env::var("RMQTT_MQTT_PORT"))
            .or_else(|_| std::env::var("RABBITMQ_MQTT_PORT"))
            .ok()
            .and_then(|v| v.trim().parse::<u16>().ok())
            .unwrap_or(1883);
        let broker_url = std::env::var("MQTT_BROKER_URL")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| format!("mqtt://{broker_host}:{broker_port}"));
        let operator_username = std::env::var("MQTT_BROKER_USERNAME")
            .or_else(|_| std::env::var("RABBITMQ_DEFAULT_USER"))
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        let operator_password = std::env::var("MQTT_BROKER_PASSWORD")
            .or_else(|_| std::env::var("RABBITMQ_DEFAULT_PASS"))
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());

        Self {
            enabled,
            provider,
            broker_url,
            broker_host,
            broker_port,
            operator_username,
            operator_password,
            rmqtt_http_api_url,
            rmqtt_http_bearer_token,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IssuedMqttCredentialRecord {
    pub id: String,
    pub project_ref: String,
    pub label: String,
    pub username: String,
    pub token_sha256_hex: String,
    pub topic_prefix_mqtt: String,
    pub topic_prefix_amqp: String,
    pub can_publish: bool,
    pub can_subscribe: bool,
    pub expires_at_ms: Option<u64>,
    pub created_at: String,
}

fn sha256_hex(input: &str) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, input.as_bytes());
    hex::encode(digest.as_ref())
}

fn constant_time_str_eq(lhs: &str, rhs: &str) -> bool {
    lhs.as_bytes().ct_eq(rhs.as_bytes()).into()
}

fn plain_text_reply(body: &'static str) -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        body,
    )
        .into_response()
}

fn parse_auth_hook_params(uri: &Uri, headers: &HeaderMap, body: &Bytes) -> HashMap<String, String> {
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
    if content_type.contains("application/json") {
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

/// Parses a tenant-scoped MQTT/AMQP username of the form `proj:<project_ref>`
/// or `proj:<project_ref>:<client_slug>`.
pub fn parse_project_mqtt_username(username: &str) -> Option<(&str, Option<&str>)> {
    let rest = username.trim().strip_prefix("proj:")?;
    let (project_ref, client_slug) = match rest.split_once(':') {
        Some((pref, slug)) => (pref, Some(slug)),
        None => (rest, None),
    };
    if !is_operational_project_ref(project_ref) {
        return None;
    }
    if let Some(slug) = client_slug {
        if slug.is_empty()
            || slug.len() > 64
            || !slug
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        {
            return None;
        }
    }
    Some((project_ref, client_slug))
}

/// Verifies that an MQTT topic (`tenants/<project_ref>/...`) or RabbitMQ `amq.topic`
/// routing key (`tenants.<project_ref>....`) stays strictly inside `project_ref`
/// and contains no cross-tenant wildcard prefixes.
pub fn is_topic_authorized_for_project(project_ref: &str, routing_key: &str) -> bool {
    let key = routing_key.trim();
    if key.is_empty() || key.len() > 512 || key.bytes().any(|b| b <= 0x1f || b == 0x7f) {
        return false;
    }
    let dot_exact = format!("tenants.{project_ref}");
    let dot_prefix = format!("tenants.{project_ref}.");
    let slash_exact = format!("tenants/{project_ref}");
    let slash_prefix = format!("tenants/{project_ref}/");

    if key == dot_exact || key == slash_exact {
        return true;
    }
    if let Some(tail) = key.strip_prefix(&dot_prefix) {
        return !tail.is_empty() && !tail.contains("..");
    }
    if let Some(tail) = key.strip_prefix(&slash_prefix) {
        return !tail.is_empty() && !tail.contains("//");
    }
    false
}

fn is_operator_credentials(cfg: &MqttBrokerRuntimeConfig, username: &str, password: &str) -> bool {
    let (Some(exp_user), Some(exp_pass)) = (
        cfg.operator_username.as_deref(),
        cfg.operator_password.as_deref(),
    ) else {
        return false;
    };
    constant_time_str_eq(username, exp_user) && constant_time_str_eq(password, exp_pass)
}

fn lookup_valid_credential(
    state: &ControlBffState,
    project_ref: &str,
    username: &str,
    password: &str,
) -> Option<IssuedMqttCredentialRecord> {
    if password.is_empty() {
        return None;
    }
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let candidate_hash = sha256_hex(password);
    let mem = state.mem.lock();

    if let Some(issued_list) = mem.mqtt_credentials.get(project_ref) {
        for rec in issued_list {
            if rec.username == username
                && rec.expires_at_ms.is_none_or(|exp| exp > now_ms)
                && constant_time_str_eq(&rec.token_sha256_hex, &candidate_hash)
            {
                return Some(rec.clone());
            }
        }
    }

    // Also accept the project's active service secret key when connecting as `proj:<project_ref>`.
    if username == format!("proj:{project_ref}") {
        if let Some(mat) = mem.project_runtime_materials.get(project_ref) {
            if (!mat.secret_key.is_empty() && constant_time_str_eq(&mat.secret_key, password))
                || (!mat.service_role_key.is_empty()
                    && constant_time_str_eq(&mat.service_role_key, password))
            {
                return Some(IssuedMqttCredentialRecord {
                    id: "runtime-secret-key".to_owned(),
                    project_ref: project_ref.to_owned(),
                    label: "project-secret-key".to_owned(),
                    username: username.to_owned(),
                    token_sha256_hex: candidate_hash,
                    topic_prefix_mqtt: format!("tenants/{project_ref}"),
                    topic_prefix_amqp: format!("tenants.{project_ref}"),
                    can_publish: true,
                    can_subscribe: true,
                    expires_at_ms: None,
                    created_at: String::new(),
                });
            }
        }
    }
    None
}

/// Shared login verifier across RabbitMQ `rabbitmq_auth_backend_http` and pure-Rust
/// `RMQTT` `rmqtt-auth-http`. Returns `Some(true)` for cluster operator superuser,
/// `Some(false)` for valid project-scoped credential, or `None` when authentication fails.
pub fn verify_project_mqtt_login(
    state: &ControlBffState,
    username: &str,
    password: &str,
) -> Option<bool> {
    if is_operator_credentials(&state.mqtt_config, username, password) {
        return Some(true);
    }
    let (project_ref, _) = parse_project_mqtt_username(username)?;
    lookup_valid_credential(state, project_ref, username, password).map(|_| false)
}

pub async fn get_project_mqtt_config_handler(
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
    let cfg = &state.mqtt_config;
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let active_credentials: Vec<Value> = state
        .mem
        .lock()
        .mqtt_credentials
        .get(&project_ref)
        .map(|list| {
            list.iter()
                .filter(|c| c.expires_at_ms.is_none_or(|exp| exp > now_ms))
                .map(|c| {
                    json!({
                        "id": c.id,
                        "label": c.label,
                        "username": c.username,
                        "topic_prefix_mqtt": c.topic_prefix_mqtt,
                        "topic_prefix_amqp": c.topic_prefix_amqp,
                        "can_publish": c.can_publish,
                        "can_subscribe": c.can_subscribe,
                        "expires_at_ms": c.expires_at_ms,
                        "created_at": c.created_at,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let mqtt_protocol_version = if cfg.provider == "rabbitmq" {
        "3.1.1"
    } else {
        "5.0"
    };
    Json(json!({
        "project_ref": project_ref,
        "enabled": cfg.enabled,
        "provider": cfg.provider,
        "mqtt_protocol_version": mqtt_protocol_version,
        "broker_url": cfg.broker_url,
        "broker_host": cfg.broker_host,
        "broker_port": cfg.broker_port,
        "isolation_mode": "topic_namespace_acl",
        "vhost": "/",
        "topic_namespace": {
            "mqtt_prefix": format!("tenants/{project_ref}"),
            "mqtt_subscribe_wildcard": format!("tenants/{project_ref}/#"),
            "job_ingress_topic_pattern": format!("tenants/{project_ref}/jobs/{{queue_name}}"),
            "downlink_publish_endpoint": format!("/v1/projects/{project_ref}/mqtt/publish"),
            "amqp_exchange": "amq.topic",
            "amqp_routing_prefix": format!("tenants.{project_ref}."),
        },
        "credentials": active_credentials,
    }))
    .into_response()
}

pub async fn issue_project_mqtt_credential_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (principal, _) =
        match authorize_project_route(&state, &method, &uri, &headers, &project_ref).await {
            Ok(res) => res,
            Err(resp) => return resp,
        };
    if !is_operational_project_ref(&project_ref) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_PROJECT_REF",
            "Invalid project_ref for MQTT credential issuance",
        );
    }

    let parsed: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_JSON",
                    "Invalid JSON payload for MQTT credential issuance",
                )
            }
        }
    };

    let client_slug = parsed
        .get("client_id")
        .or_else(|| parsed.get("device_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let username = match client_slug {
        Some(slug) => format!("proj:{project_ref}:{slug}"),
        None => format!("proj:{project_ref}"),
    };
    if parse_project_mqtt_username(&username).is_none() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "INVALID_MQTT_CLIENT_ID",
            "client_id must contain only ASCII letters, digits, '_', '-', or '.' (max 64 chars)",
        );
    }

    let label = parsed
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default")
        .to_owned();
    let can_publish = parsed
        .get("can_publish")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let can_subscribe = parsed
        .get("can_subscribe")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let expires_at_ms = parsed
        .get("ttl_seconds")
        .and_then(Value::as_u64)
        .map(|secs| now_ms.saturating_add(secs.clamp(60, 31_536_000) * 1_000));

    let rng = SystemRandom::new();
    let mut secret_bytes = [0u8; 24];
    if rng.fill(&mut secret_bytes).is_err() {
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "CSPRNG_FAILURE",
            "Failed generating scoped MQTT token",
        );
    }
    let raw_token = format!("sc_mqtt_{project_ref}_{}", hex::encode(secret_bytes));
    let credential_id = Uuid::new_v4().to_string();
    let created_at = now_utc_iso();
    let record = IssuedMqttCredentialRecord {
        id: credential_id.clone(),
        project_ref: project_ref.clone(),
        label: label.clone(),
        username: username.clone(),
        token_sha256_hex: sha256_hex(&raw_token),
        topic_prefix_mqtt: format!("tenants/{project_ref}"),
        topic_prefix_amqp: format!("tenants.{project_ref}"),
        can_publish,
        can_subscribe,
        expires_at_ms,
        created_at: created_at.clone(),
    };

    state
        .mem
        .lock()
        .mqtt_credentials
        .entry(project_ref.clone())
        .or_default()
        .push(record);

    let actor = match principal {
        supacloud_meta_db::AuthPrincipal::Master => "master".to_owned(),
        supacloud_meta_db::AuthPrincipal::Admin { principal_id, .. } => principal_id,
        supacloud_meta_db::AuthPrincipal::Project {
            project_ref: pr, ..
        } => format!("project:{pr}"),
    };
    state
        .audit
        .record_event(AuditEventRecord {
            project_ref: Some(project_ref.clone()),
            actor,
            actor_type: "control_plane".to_owned(),
            action: "mqtt.credential.issued".to_owned(),
            method: method.as_str().to_owned(),
            path: uri.path().to_owned(),
            status: StatusCode::CREATED.as_u16(),
            ip_address: None,
            user_agent: None,
            request_id: Uuid::new_v4().to_string(),
            metadata: json!({
                "credential_id": credential_id,
                "username": username,
                "can_publish": can_publish,
                "can_subscribe": can_subscribe,
                "expires_at_ms": expires_at_ms,
            }),
        })
        .await;

    (
        StatusCode::CREATED,
        Json(json!({
            "id": credential_id,
            "project_ref": project_ref,
            "label": label,
            "username": username,
            "password": raw_token,
            "broker_url": state.mqtt_config.broker_url,
            "topic_prefix_mqtt": format!("tenants/{project_ref}"),
            "topic_subscribe_pattern": format!("tenants/{project_ref}/#"),
            "can_publish": can_publish,
            "can_subscribe": can_subscribe,
            "expires_at_ms": expires_at_ms,
            "created_at": created_at,
        })),
    )
        .into_response()
}

pub async fn revoke_project_mqtt_credential_handler(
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
        .mqtt_credentials
        .get_mut(&project_ref)
        .is_some_and(|list| {
            let before = list.len();
            list.retain(|item| item.id != credential_id);
            list.len() < before
        });
    if !removed {
        return json_error(
            StatusCode::NOT_FOUND,
            "MQTT_CREDENTIAL_NOT_FOUND",
            format!("MQTT credential '{credential_id}' not found on project '{project_ref}'"),
        );
    }
    Json(json!({
        "ok": true,
        "revoked": true,
        "credential_id": credential_id,
    }))
    .into_response()
}

// ── Official RabbitMQ `rabbitmq_auth_backend_http` Endpoints ─────────────────

pub async fn rabbitmq_http_auth_user_handler(
    State(state): State<Arc<ControlBffState>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let params = parse_auth_hook_params(&uri, &headers, &body);
    let username = params.get("username").map(String::as_str).unwrap_or("");
    let password = params.get("password").map(String::as_str).unwrap_or("");

    if is_operator_credentials(&state.mqtt_config, username, password) {
        return plain_text_reply("allow administrator");
    }
    let Some((project_ref, _)) = parse_project_mqtt_username(username) else {
        return plain_text_reply("deny");
    };
    if lookup_valid_credential(&state, project_ref, username, password).is_some() {
        return plain_text_reply("allow");
    }
    plain_text_reply("deny")
}

pub async fn rabbitmq_http_auth_vhost_handler(
    State(state): State<Arc<ControlBffState>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let params = parse_auth_hook_params(&uri, &headers, &body);
    let username = params.get("username").map(String::as_str).unwrap_or("");
    let vhost = params.get("vhost").map(String::as_str).unwrap_or("");

    if state
        .mqtt_config
        .operator_username
        .as_deref()
        .is_some_and(|op| op == username)
    {
        return plain_text_reply("allow");
    }
    let Some((project_ref, _)) = parse_project_mqtt_username(username) else {
        return plain_text_reply("deny");
    };
    if vhost == "/" || vhost == format!("proj_{project_ref}") {
        return plain_text_reply("allow");
    }
    plain_text_reply("deny")
}

pub async fn rabbitmq_http_auth_resource_handler(
    State(state): State<Arc<ControlBffState>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let params = parse_auth_hook_params(&uri, &headers, &body);
    let username = params.get("username").map(String::as_str).unwrap_or("");
    let resource = params.get("resource").map(String::as_str).unwrap_or("");
    let name = params.get("name").map(String::as_str).unwrap_or("");
    let permission = params.get("permission").map(String::as_str).unwrap_or("");

    if state
        .mqtt_config
        .operator_username
        .as_deref()
        .is_some_and(|op| op == username)
    {
        return plain_text_reply("allow");
    }
    let Some((project_ref, _)) = parse_project_mqtt_username(username) else {
        return plain_text_reply("deny");
    };

    match resource {
        "exchange" => {
            let is_standard_mqtt_exchange =
                name == "amq.topic" || name == "amq.direct" || name.is_empty();
            let is_tenant_exchange = name.starts_with(&format!("scx_{project_ref}_"));
            if is_standard_mqtt_exchange && matches!(permission, "read" | "write") {
                return plain_text_reply("allow");
            }
            if is_tenant_exchange && matches!(permission, "configure" | "read" | "write") {
                return plain_text_reply("allow");
            }
            plain_text_reply("deny")
        }
        "queue" => {
            // `rabbitmq_mqtt` creates per-session `mqtt-subscription-<client>qos<N>` queues.
            let is_mqtt_sub_queue = name.starts_with("mqtt-subscription-");
            let is_tenant_queue = name.starts_with(&format!("scq_{project_ref}_"));
            if (is_mqtt_sub_queue || is_tenant_queue)
                && matches!(permission, "configure" | "read" | "write")
            {
                return plain_text_reply("allow");
            }
            plain_text_reply("deny")
        }
        _ => plain_text_reply("deny"),
    }
}

pub async fn rabbitmq_http_auth_topic_handler(
    State(state): State<Arc<ControlBffState>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let params = parse_auth_hook_params(&uri, &headers, &body);
    let username = params.get("username").map(String::as_str).unwrap_or("");
    let routing_key = params.get("routing_key").map(String::as_str).unwrap_or("");
    let permission = params.get("permission").map(String::as_str).unwrap_or("");

    if state
        .mqtt_config
        .operator_username
        .as_deref()
        .is_some_and(|op| op == username)
    {
        return plain_text_reply("allow");
    }
    let Some((project_ref, _)) = parse_project_mqtt_username(username) else {
        return plain_text_reply("deny");
    };
    if !is_topic_authorized_for_project(project_ref, routing_key) {
        return plain_text_reply("deny");
    }

    // Enforce publish (`write`) vs subscribe (`read`) flags across active credentials for `username`.
    let now_ms = system_time_to_ms(std::time::SystemTime::now());
    let mem = state.mem.lock();
    if let Some(list) = mem.mqtt_credentials.get(project_ref) {
        let matching: Vec<&IssuedMqttCredentialRecord> = list
            .iter()
            .filter(|c| c.username == username && c.expires_at_ms.is_none_or(|exp| exp > now_ms))
            .collect();
        if !matching.is_empty() {
            let permitted = match permission {
                "write" => matching.iter().any(|c| c.can_publish),
                "read" => matching.iter().any(|c| c.can_subscribe),
                _ => false,
            };
            return if permitted {
                plain_text_reply("allow")
            } else {
                plain_text_reply("deny")
            };
        }
    }

    if matches!(permission, "read" | "write") {
        return plain_text_reply("allow");
    }
    plain_text_reply("deny")
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };

    async fn body_str(resp: Response) -> String {
        let bytes = axum::body::to_bytes(resp.into_body(), 65536).await.unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    #[tokio::test]
    async fn issues_scoped_mqtt_credentials_and_enforces_cross_tenant_topic_isolation() {
        let auth = ControlPlaneAuthResolver::new(
            Some("master-tok".into()),
            StudioSessionManager::new(Arc::new(InMemoryStudioSessionStore::new()), "admin", "pw"),
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let state = Arc::new(ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::new()),
            "0123456789abcdef0123456789abcdef",
            "supacloud-edge-supervisor",
            format!("{}://localhost:8080", "http"),
            format!("{}://localhost:8081", "http"),
        ));

        let mut admin_headers = HeaderMap::new();
        admin_headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer master-tok"),
        );

        let issue_resp = issue_project_mqtt_credential_handler(
            State(state.clone()),
            Path("proj-alpha".into()),
            Method::POST,
            "/v1/projects/proj-alpha/mqtt/credentials".parse().unwrap(),
            admin_headers.clone(),
            Bytes::from(
                json!({
                    "client_id": "sensor-01",
                    "label": "Factory gateway",
                    "can_publish": true,
                    "can_subscribe": false
                })
                .to_string(),
            ),
        )
        .await;
        assert_eq!(issue_resp.status(), StatusCode::CREATED);
        let issued: Value = serde_json::from_slice(
            &axum::body::to_bytes(issue_resp.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        let username = issued["username"].as_str().unwrap().to_owned();
        let password = issued["password"].as_str().unwrap().to_owned();
        let cred_id = issued["id"].as_str().unwrap().to_owned();
        assert_eq!(username, "proj:proj-alpha:sensor-01");

        // 1. Valid password -> allow; wrong password -> deny
        let mut form_headers = HeaderMap::new();
        form_headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/x-www-form-urlencoded"),
        );
        let auth_ok = rabbitmq_http_auth_user_handler(
            State(state.clone()),
            "/internal/v1/mqtt/auth/user".parse().unwrap(),
            form_headers.clone(),
            Bytes::from(format!(
                "username={}&password={}",
                url::form_urlencoded::byte_serialize(username.as_bytes()).collect::<String>(),
                url::form_urlencoded::byte_serialize(password.as_bytes()).collect::<String>()
            )),
        )
        .await;
        assert_eq!(body_str(auth_ok).await, "allow");

        let auth_bad = rabbitmq_http_auth_user_handler(
            State(state.clone()),
            "/internal/v1/mqtt/auth/user".parse().unwrap(),
            form_headers.clone(),
            Bytes::from(format!("username={username}&password=wrong")),
        )
        .await;
        assert_eq!(body_str(auth_bad).await, "deny");

        // 2. Topic ACL allows publish (`write`) under `tenants.proj-alpha.*`
        let topic_own_write = rabbitmq_http_auth_topic_handler(
            State(state.clone()),
            "/internal/v1/mqtt/auth/topic".parse().unwrap(),
            form_headers.clone(),
            Bytes::from(format!(
                "username={username}&vhost=%2F&resource=topic&name=amq.topic&permission=write&routing_key=tenants.proj-alpha.telemetry.temp"
            )),
        )
        .await;
        assert_eq!(body_str(topic_own_write).await, "allow");

        // 3. Topic ACL blocks subscribe (`read`) because `can_subscribe: false`
        let topic_own_read = rabbitmq_http_auth_topic_handler(
            State(state.clone()),
            "/internal/v1/mqtt/auth/topic".parse().unwrap(),
            form_headers.clone(),
            Bytes::from(format!(
                "username={username}&vhost=%2F&resource=topic&name=amq.topic&permission=read&routing_key=tenants.proj-alpha.#"
            )),
        )
        .await;
        assert_eq!(body_str(topic_own_read).await, "deny");

        // 4. Topic ACL blocks cross-tenant `tenants.proj-beta.*` and global `#` wildcard
        for forbidden_key in ["tenants.proj-beta.telemetry", "#", "tenants.#", "tenants.*"] {
            let cross = rabbitmq_http_auth_topic_handler(
                State(state.clone()),
                "/internal/v1/mqtt/auth/topic".parse().unwrap(),
                form_headers.clone(),
                Bytes::from(format!(
                    "username={username}&vhost=%2F&resource=topic&name=amq.topic&permission=write&routing_key={forbidden_key}"
                )),
            )
            .await;
            assert_eq!(body_str(cross).await, "deny");
        }

        // 5. Revoking credential immediately blocks subsequent broker logins
        let revoke_resp = revoke_project_mqtt_credential_handler(
            State(state.clone()),
            Path(("proj-alpha".into(), cred_id.clone())),
            Method::DELETE,
            format!("/v1/projects/proj-alpha/mqtt/credentials/{cred_id}")
                .parse()
                .unwrap(),
            admin_headers,
        )
        .await;
        assert_eq!(revoke_resp.status(), StatusCode::OK);

        let after_revoke = rabbitmq_http_auth_user_handler(
            State(state),
            "/internal/v1/mqtt/auth/user".parse().unwrap(),
            form_headers,
            Bytes::from(format!("username={username}&password={password}")),
        )
        .await;
        assert_eq!(body_str(after_revoke).await, "deny");
    }
}
