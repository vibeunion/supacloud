use crate::server::StudioHostState;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use supacloud_meta_db::{
    is_same_origin_studio_request, read_studio_session_token, AuthPrincipal,
    ControlPlaneAuthResolver,
};
use tokio::sync::broadcast;

pub const MAX_CONNECTIONS_PER_PROJECT: usize = 200;
pub const MAX_BROADCAST_SIZE_BYTES: usize = 1024 * 1024;
const GLOBAL_BUCKET_KEY: &str = "__global__";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskBroadcastEnvelope {
    pub event: String,
    pub project_ref: Option<String>,
    pub task_id: String,
    pub status: String,
    pub payload: serde_json::Value,
}

pub struct TaskBroadcastBus {
    sender: broadcast::Sender<Arc<String>>,
    total_active: AtomicUsize,
    per_project_active: DashMap<String, usize>,
}

impl Default for TaskBroadcastBus {
    fn default() -> Self {
        Self::new()
    }
}

impl TaskBroadcastBus {
    pub fn new() -> Self {
        let (sender, _) = broadcast::channel(512);
        Self {
            sender,
            total_active: AtomicUsize::new(0),
            per_project_active: DashMap::new(),
        }
    }

    pub fn total_connections(&self) -> usize {
        self.total_active.load(Ordering::Relaxed)
    }

    pub fn publish_task_event(&self, envelope: &TaskBroadcastEnvelope) -> Result<usize, String> {
        let serialized = serde_json::to_string(envelope).map_err(|e| e.to_string())?;
        if serialized.len() > MAX_BROADCAST_SIZE_BYTES {
            return Err(format!(
                "task broadcast payload ({} bytes) exceeds 1 MiB cap",
                serialized.len()
            ));
        }
        Ok(self.sender.send(Arc::new(serialized)).unwrap_or(0))
    }

    fn try_acquire(self: &Arc<Self>, bucket: &str) -> Option<ConnectionLease> {
        let mut count = self
            .per_project_active
            .entry(bucket.to_owned())
            .or_insert(0);
        if *count >= MAX_CONNECTIONS_PER_PROJECT {
            return None;
        }
        *count += 1;
        drop(count);
        self.total_active.fetch_add(1, Ordering::Relaxed);
        Some(ConnectionLease {
            bus: Arc::clone(self),
            bucket: bucket.to_owned(),
        })
    }
}

struct ConnectionLease {
    bus: Arc<TaskBroadcastBus>,
    bucket: String,
}

impl Drop for ConnectionLease {
    fn drop(&mut self) {
        self.bus.total_active.fetch_sub(1, Ordering::Relaxed);
        if let Some(mut entry) = self.bus.per_project_active.get_mut(&self.bucket) {
            *entry = entry.saturating_sub(1);
        }
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct TaskWsQuery {
    pub project_ref: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ClientWsCommand {
    #[serde(rename = "type")]
    cmd_type: String,
    token: Option<String>,
    project_ref: Option<String>,
}

async fn resolve_ws_initial_principal(
    auth: &ControlPlaneAuthResolver,
    headers: &HeaderMap,
    uri: &Uri,
    project_ref: Option<&str>,
) -> Result<AuthPrincipal, (StatusCode, String)> {
    // When authenticated via Studio cookie, enforce same-origin browser WebSocket upgrade
    if !headers.contains_key(axum::http::header::AUTHORIZATION)
        && read_studio_session_token(headers).is_some()
        && headers.contains_key(axum::http::header::ORIGIN)
        && !is_same_origin_studio_request(
            headers,
            uri.scheme_str(),
            uri.authority().map(|a| a.as_str()),
        )
    {
        return Err((
            StatusCode::FORBIDDEN,
            "Cross-origin WebSocket upgrade denied".to_owned(),
        ));
    }

    let synthetic_path = match project_ref {
        Some(r) if !r.trim().is_empty() => format!("/v1/projects/{}", r.trim()),
        _ => "/v1/projects".to_owned(),
    };

    auth.resolve_request(
        &Method::GET,
        &synthetic_path,
        headers,
        uri.scheme_str(),
        uri.authority().map(|a| a.as_str()),
    )
    .await
    .map_err(|f| {
        (
            StatusCode::from_u16(f.status).unwrap_or(StatusCode::UNAUTHORIZED),
            f.error,
        )
    })
}

pub async fn get_ws_tasks(
    State(state): State<Arc<StudioHostState>>,
    uri: Uri,
    headers: HeaderMap,
    Query(query): Query<TaskWsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let requested_ref = query
        .project_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let principal =
        match resolve_ws_initial_principal(&state.auth, &headers, &uri, requested_ref.as_deref())
            .await
        {
            Ok(p) => p,
            Err((status, msg)) => {
                return (
                    status,
                    Json(serde_json::json!({
                        "error": msg,
                        "code": status.as_u16().to_string(),
                    })),
                )
                    .into_response();
            }
        };

    let scoped_bucket = match (&principal, &requested_ref) {
        (
            AuthPrincipal::Project {
                project_ref: tok_ref,
                ..
            },
            _,
        ) => tok_ref.clone(),
        (_, Some(r)) => r.clone(),
        _ => GLOBAL_BUCKET_KEY.to_owned(),
    };

    let Some(lease) = state.ws_bus.try_acquire(&scoped_bucket) else {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(serde_json::json!({
                "error": format!("Project task WebSocket limit ({MAX_CONNECTIONS_PER_PROJECT}) reached"),
                "code": "429",
            })),
        )
            .into_response();
    };

    let bus = Arc::clone(&state.ws_bus);
    let auth = state.auth.clone();
    ws.max_message_size(MAX_BROADCAST_SIZE_BYTES)
        .on_upgrade(move |socket| {
            handle_task_ws_session(socket, bus, auth, principal, requested_ref, lease)
        })
}

async fn handle_task_ws_session(
    socket: WebSocket,
    bus: Arc<TaskBroadcastBus>,
    auth: ControlPlaneAuthResolver,
    initial_principal: AuthPrincipal,
    initial_filter: Option<String>,
    _lease: ConnectionLease,
) {
    let (mut sender, mut receiver) = socket.split();
    let mut rx = bus.sender.subscribe();
    let mut current_principal = initial_principal;
    let mut active_filter = match &current_principal {
        AuthPrincipal::Project { project_ref, .. } => Some(project_ref.clone()),
        _ => initial_filter,
    };

    let welcome = serde_json::json!({
        "type": "connected",
        "role": current_principal.role_str(),
        "project_ref": active_filter,
    });
    if sender
        .send(Message::Text(welcome.to_string().into()))
        .await
        .is_err()
    {
        return;
    }

    loop {
        tokio::select! {
            inbound = receiver.next() => {
                let Some(Ok(msg)) = inbound else {
                    break;
                };
                match msg {
                    Message::Text(text) => {
                        if text.len() > 64 * 1024 {
                            let _ = sender.send(Message::Close(None)).await;
                            break;
                        }
                        if let Ok(cmd) = serde_json::from_str::<ClientWsCommand>(&text) {
                            match cmd.cmd_type.as_str() {
                                "ping" => {
                                    let pong = serde_json::json!({ "type": "pong" });
                                    if sender.send(Message::Text(pong.to_string().into())).await.is_err() {
                                        break;
                                    }
                                }
                                "auth" => {
                                    let Some(raw_tok) = cmd.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
                                        let err = serde_json::json!({ "type": "auth_error", "error": "Missing token" });
                                        let _ = sender.send(Message::Text(err.to_string().into())).await;
                                        let _ = sender.send(Message::Close(None)).await;
                                        break;
                                    };
                                    let mut hdrs = HeaderMap::new();
                                    if let Ok(hv) = axum::http::HeaderValue::from_str(&format!("Bearer {raw_tok}")) {
                                        hdrs.insert(axum::http::header::AUTHORIZATION, hv);
                                    }
                                    let target_ref = cmd.project_ref.as_deref().or(active_filter.as_deref());
                                    let path = match target_ref {
                                        Some(r) => format!("/v1/projects/{r}"),
                                        None => "/v1/projects".to_owned(),
                                    };
                                    match auth.resolve_request(&Method::GET, &path, &hdrs, None, None).await {
                                        Ok(next_principal) => {
                                            current_principal = next_principal;
                                            active_filter = match &current_principal {
                                                AuthPrincipal::Project { project_ref, .. } => Some(project_ref.clone()),
                                                _ => cmd.project_ref.or(active_filter),
                                            };
                                            let ack = serde_json::json!({
                                                "type": "auth_ok",
                                                "role": current_principal.role_str(),
                                                "project_ref": active_filter,
                                            });
                                            if sender.send(Message::Text(ack.to_string().into())).await.is_err() {
                                                break;
                                            }
                                        }
                                        Err(f) => {
                                            let err = serde_json::json!({ "type": "auth_error", "error": f.error });
                                            let _ = sender.send(Message::Text(err.to_string().into())).await;
                                            let _ = sender.send(Message::Close(None)).await;
                                            break;
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    Message::Ping(payload) => {
                        if sender.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            broadcast_item = rx.recv() => {
                match broadcast_item {
                    Ok(raw_json) => {
                        let should_deliver = match (&active_filter, serde_json::from_str::<TaskBroadcastEnvelope>(&raw_json).ok()) {
                            (None, _) => true,
                            (Some(expected), Some(env)) => env.project_ref.as_deref() == Some(expected.as_str()),
                            (Some(_), None) => false,
                        };
                        if should_deliver
                            && sender.send(Message::Text(raw_json.as_str().into())).await.is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        let warn = serde_json::json!({
                            "type": "lagged",
                            "skipped": skipped,
                        });
                        if sender.send(Message::Text(warn.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

fn resolve_realtime_project_ref(headers: &HeaderMap) -> Option<String> {
    for name in [
        "x-project-ref",
        "x-supacloud-project-ref",
        "x-supabase-project",
    ] {
        if let Some(val) = headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('_'))
        {
            return Some(val.to_owned());
        }
    }
    if let Some(host) = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
    {
        if let Some((sub, _)) = host.split_once('.') {
            if supacloud_contracts::is_operational_project_ref(sub) {
                return Some(sub.to_owned());
            }
        }
    }
    None
}

fn translate_opaque_realtime_key(project_ref: &str, raw_key: &str) -> Option<String> {
    let trimmed = raw_key.trim();
    if !trimmed.starts_with("sb_publishable_") && !trimmed.starts_with("sb_secret_") {
        return None;
    }
    let tenants_dir = std::env::var_os("TENANT_CONFIG_DIR")
        .or_else(|| std::env::var_os("SUPACLOUD_TENANTS_DIR"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("/etc/supabase/tenants"));
    let env_path = tenants_dir.join(format!("{project_ref}.env"));
    let content = std::fs::read_to_string(env_path).ok()?;
    let mut publishable = None;
    let mut secret = None;
    let mut anon = None;
    let mut service_role = None;
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let v = v.trim().trim_matches('"').trim_matches('\'').to_owned();
        match k.trim() {
            "SUPABASE_PUBLISHABLE_KEY" => publishable = Some(v),
            "SUPABASE_SECRET_KEY" => secret = Some(v),
            "SUPABASE_ANON_KEY" => anon = Some(v),
            "SUPABASE_SERVICE_ROLE_KEY" => service_role = Some(v),
            _ => {}
        }
    }
    if publishable.as_deref() == Some(trimmed) {
        return anon.filter(|s| !s.is_empty());
    }
    if secret.as_deref() == Some(trimmed) {
        return service_role.filter(|s| !s.is_empty());
    }
    None
}

fn rewrite_realtime_query(query: Option<&str>, project_ref: Option<&str>) -> String {
    let Some(raw) = query.filter(|q| !q.is_empty()) else {
        return String::new();
    };
    let Some(pref) = project_ref else {
        return format!("?{raw}");
    };
    let mut pairs: Vec<(String, String)> = url::form_urlencoded::parse(raw.as_bytes())
        .into_owned()
        .collect();
    let mut changed = false;
    for (k, v) in &mut pairs {
        if k.eq_ignore_ascii_case("apikey") {
            if let Some(jwt) = translate_opaque_realtime_key(pref, v) {
                *v = jwt;
                changed = true;
            }
        }
    }
    if !changed {
        return format!("?{raw}");
    }
    let encoded: String = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs)
        .finish();
    format!("?{encoded}")
}

fn build_realtime_ws_upstream_url(base_http: &str, query: &str) -> String {
    let trimmed = base_http.trim_end_matches('/');
    let ws_base = if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if trimmed.starts_with("ws://") || trimmed.starts_with("wss://") {
        trimmed.to_owned()
    } else {
        format!("ws://{trimmed}")
    };
    format!("{ws_base}/socket/websocket{query}")
}

pub async fn get_realtime_v1_bridge(
    State(state): State<Arc<StudioHostState>>,
    uri: Uri,
    headers: HeaderMap,
    ws: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
) -> Response {
    let Ok(upgrade) = ws else {
        return (
            StatusCode::UPGRADE_REQUIRED,
            Json(serde_json::json!({
                "message": "WebSocket Upgrade required for /realtime/v1/websocket",
                "gateway": "supacloud-realtime-gateway",
            })),
        )
            .into_response();
    };

    let project_ref = resolve_realtime_project_ref(&headers);
    let query_suffix = rewrite_realtime_query(uri.query(), project_ref.as_deref());
    let upstream_url =
        build_realtime_ws_upstream_url(&state.config.realtime_upstream_url, &query_suffix);

    let mut req_builder =
        match tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(
            upstream_url.as_str(),
        ) {
            Ok(r) => r,
            Err(err) => {
                return (
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({
                        "error": "REALTIME_UPSTREAM_INVALID",
                        "message": format!("Invalid realtime upstream URL: {err}"),
                    })),
                )
                    .into_response();
            }
        };

    if let Some(ref pref) = project_ref {
        if let Ok(hv) = http::HeaderValue::from_str(pref) {
            req_builder.headers_mut().insert("x-project-ref", hv);
        }
    }
    for fwd_name in [
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "sec-websocket-protocol",
    ] {
        if let Some(val) = headers.get(fwd_name) {
            if let (Ok(hn), Ok(hv)) = (
                http::HeaderName::from_bytes(fwd_name.as_bytes()),
                http::HeaderValue::from_bytes(val.as_bytes()),
            ) {
                req_builder.headers_mut().insert(hn, hv);
            }
        }
    }
    if let Some(raw_apikey) = headers.get("apikey").and_then(|v| v.to_str().ok()) {
        let effective = project_ref
            .as_deref()
            .and_then(|p| translate_opaque_realtime_key(p, raw_apikey))
            .unwrap_or_else(|| raw_apikey.to_owned());
        if let Ok(hv) = http::HeaderValue::from_str(&effective) {
            req_builder.headers_mut().insert("apikey", hv);
        }
    }
    if let Some(raw_auth) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let effective = if let Some(bearer) = raw_auth.strip_prefix("Bearer ") {
            project_ref
                .as_deref()
                .and_then(|p| translate_opaque_realtime_key(p, bearer))
                .map(|jwt| format!("Bearer {jwt}"))
                .unwrap_or_else(|| raw_auth.to_owned())
        } else {
            raw_auth.to_owned()
        };
        if let Ok(hv) = http::HeaderValue::from_str(&effective) {
            req_builder
                .headers_mut()
                .insert(http::header::AUTHORIZATION, hv);
        }
    }

    let (upstream_ws, _) = match tokio_tungstenite::connect_async(req_builder).await {
        Ok(conn) => conn,
        Err(err) => {
            tracing::warn!(error = %err, upstream_url = %upstream_url, "realtime WebSocket upstream connect failed");
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({
                    "error": "REALTIME_UPSTREAM_UNREACHABLE",
                    "message": format!("Failed to connect to realtime gateway: {err}"),
                })),
            )
                .into_response();
        }
    };

    upgrade
        .max_message_size(MAX_BROADCAST_SIZE_BYTES)
        .on_upgrade(move |client_ws| proxy_realtime_ws_bidirectional(client_ws, upstream_ws))
}

async fn proxy_realtime_ws_bidirectional(
    client_ws: WebSocket,
    upstream_ws: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) {
    use tokio_tungstenite::tungstenite::Message as TMsg;

    let (mut client_tx, mut client_rx) = client_ws.split();
    let (mut up_tx, mut up_rx) = upstream_ws.split();

    let c2u = async {
        while let Some(Ok(msg)) = client_rx.next().await {
            let mapped = match msg {
                Message::Text(t) => TMsg::Text(t.as_str().into()),
                Message::Binary(b) => TMsg::Binary(b),
                Message::Ping(p) => TMsg::Ping(p),
                Message::Pong(p) => TMsg::Pong(p),
                Message::Close(_) => {
                    let _ = up_tx.send(TMsg::Close(None)).await;
                    break;
                }
            };
            if up_tx.send(mapped).await.is_err() {
                break;
            }
        }
    };

    let u2c = async {
        while let Some(Ok(msg)) = up_rx.next().await {
            let mapped = match msg {
                TMsg::Text(t) => Message::Text(t.as_str().into()),
                TMsg::Binary(b) => Message::Binary(b),
                TMsg::Ping(p) => Message::Ping(p),
                TMsg::Pong(p) => Message::Pong(p),
                TMsg::Close(_) => {
                    let _ = client_tx.send(Message::Close(None)).await;
                    break;
                }
                TMsg::Frame(_) => continue,
            };
            if client_tx.send(mapped).await.is_err() {
                break;
            }
        }
    };

    tokio::select! {
        _ = c2u => {},
        _ = u2c => {},
    }
}

pub async fn proxy_realtime_v1_api(
    State(state): State<Arc<StudioHostState>>,
    req: axum::http::Request<axum::body::Body>,
) -> Response {
    let (parts, body) = req.into_parts();
    let path = parts.uri.path();
    let suffix = path
        .strip_prefix("/realtime/v1/api")
        .unwrap_or("")
        .trim_start_matches('/');
    let base = state.config.realtime_upstream_url.trim_end_matches('/');
    let mut target = if suffix.is_empty() {
        format!("{base}/api")
    } else {
        format!("{base}/api/{suffix}")
    };
    if let Some(q) = parts.uri.query().filter(|q| !q.is_empty()) {
        target.push('?');
        target.push_str(q);
    }

    let project_ref = resolve_realtime_project_ref(&parts.headers);
    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut outbound = state.http.request(method, &target);
    for (k, v) in &parts.headers {
        let lower = k.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host"
                | "content-length"
                | "connection"
                | "keep-alive"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
        ) {
            continue;
        }
        if lower == "apikey" {
            if let Ok(raw) = v.to_str() {
                let effective = project_ref
                    .as_deref()
                    .and_then(|p| translate_opaque_realtime_key(p, raw))
                    .unwrap_or_else(|| raw.to_owned());
                outbound = outbound.header("apikey", effective);
                continue;
            }
        }
        if lower == "authorization" {
            if let Ok(raw) = v.to_str() {
                if let Some(bearer) = raw.strip_prefix("Bearer ") {
                    if let Some(jwt) = project_ref
                        .as_deref()
                        .and_then(|p| translate_opaque_realtime_key(p, bearer))
                    {
                        outbound = outbound.header("authorization", format!("Bearer {jwt}"));
                        continue;
                    }
                }
            }
        }
        outbound = outbound.header(k, v);
    }
    outbound = outbound.body(reqwest::Body::wrap_stream(body.into_data_stream()));

    match outbound.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let mut out = Response::new(axum::body::Body::from_stream(resp.bytes_stream()));
            *out.status_mut() = status;
            for (k, v) in &resp_headers {
                let lower = k.as_str().to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "connection"
                        | "keep-alive"
                        | "proxy-authenticate"
                        | "proxy-authorization"
                        | "te"
                        | "trailer"
                        | "transfer-encoding"
                        | "upgrade"
                        | "content-length"
                ) {
                    continue;
                }
                if let (Ok(hn), Ok(hv)) = (
                    axum::http::HeaderName::from_bytes(k.as_str().as_bytes()),
                    axum::http::HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    out.headers_mut().append(hn, hv);
                }
            }
            out
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "error": "REALTIME_API_UNREACHABLE",
                "message": format!("Failed to reach realtime API upstream: {err}"),
            })),
        )
            .into_response(),
    }
}
