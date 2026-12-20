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

pub async fn get_realtime_v1_bridge(
    ws: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
) -> Response {
    if let Ok(upgrade) = ws {
        return upgrade.on_upgrade(|mut socket| async move {
            let notice = serde_json::json!({
                "event": "phx_reply",
                "status": "ok",
                "gateway": "supacloud-realtime-gateway",
            });
            let _ = socket.send(Message::Text(notice.to_string().into())).await;
            let _ = socket.send(Message::Close(None)).await;
        });
    }

    (
        StatusCode::UPGRADE_REQUIRED,
        Json(serde_json::json!({
            "message": "WebSocket Upgrade required for /realtime/v1/websocket",
            "gateway": "supacloud-realtime-gateway",
        })),
    )
        .into_response()
}
