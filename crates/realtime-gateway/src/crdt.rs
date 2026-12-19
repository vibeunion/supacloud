use crate::server::AppState;
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use parking_lot::RwLock;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use supacloud_realtime_core::crdt::{
    CrdtCompactResult, CrdtLwwOp, CrdtMode, CrdtRoomSnapshot, CrdtRoomState, CrdtRoomSummary,
    CrdtUpdateFrame,
};
use tokio::sync::broadcast;
use tracing::{debug, warn};

const BROADCAST_CAPACITY: usize = 256;

#[derive(Debug)]
struct RoomSlot {
    state: RwLock<CrdtRoomState>,
    tx: broadcast::Sender<CrdtUpdateFrame>,
}

impl RoomSlot {
    fn new(room_id: String, mode: CrdtMode) -> Arc<Self> {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Arc::new(Self {
            state: RwLock::new(CrdtRoomState::new(room_id, mode)),
            tx,
        })
    }
}

#[derive(Debug, Default)]
pub struct CrdtRoomHub {
    rooms: DashMap<(String, String), Arc<RoomSlot>>,
}

impl CrdtRoomHub {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            rooms: DashMap::new(),
        })
    }

    pub fn room_count(&self) -> usize {
        self.rooms.len()
    }

    pub fn list_rooms(&self, tenant_id: &str) -> Vec<CrdtRoomSummary> {
        let mut out: Vec<CrdtRoomSummary> = self
            .rooms
            .iter()
            .filter(|entry| entry.key().0 == tenant_id)
            .map(|entry| entry.value().state.read().summary())
            .collect();
        out.sort_by(|a, b| a.room_id.cmp(&b.room_id));
        out
    }

    pub fn get_room_snapshot(
        &self,
        tenant_id: &str,
        room_id: &str,
        since_seq: u64,
    ) -> CrdtRoomSnapshot {
        if let Some(slot) = self
            .rooms
            .get(&(tenant_id.to_string(), room_id.to_string()))
        {
            slot.state.read().snapshot(since_seq)
        } else {
            CrdtRoomState::new(room_id, CrdtMode::LwwJson).snapshot(since_seq)
        }
    }

    pub fn subscribe(
        &self,
        tenant_id: &str,
        room_id: &str,
        since_seq: u64,
    ) -> (CrdtRoomSnapshot, broadcast::Receiver<CrdtUpdateFrame>) {
        let slot = self
            .rooms
            .entry((tenant_id.to_string(), room_id.to_string()))
            .or_insert_with(|| RoomSlot::new(room_id.to_string(), CrdtMode::LwwJson))
            .value()
            .clone();
        let snapshot = slot.state.read().snapshot(since_seq);
        let rx = slot.tx.subscribe();
        (snapshot, rx)
    }

    pub fn apply_lww_update(
        &self,
        tenant_id: &str,
        room_id: &str,
        client_id: &str,
        clock_ms: i64,
        ops: Vec<CrdtLwwOp>,
    ) -> Result<(CrdtUpdateFrame, CrdtRoomSnapshot, usize), String> {
        let slot = self
            .rooms
            .entry((tenant_id.to_string(), room_id.to_string()))
            .or_insert_with(|| RoomSlot::new(room_id.to_string(), CrdtMode::LwwJson))
            .value()
            .clone();
        let (frame, snapshot) = {
            let mut state = slot.state.write();
            if state.mode != CrdtMode::LwwJson {
                return Err(format!(
                    "CRDT room '{room_id}' is locked to binary_base64 mode"
                ));
            }
            let frame = state.apply_lww_ops(client_id, clock_ms, ops);
            let snapshot = state.snapshot(frame.seq.saturating_sub(1));
            (frame, snapshot)
        };
        let receivers = slot.tx.send(frame.clone()).unwrap_or(0);
        Ok((frame, snapshot, receivers))
    }

    pub fn apply_binary_update(
        &self,
        tenant_id: &str,
        room_id: &str,
        client_id: &str,
        clock_ms: i64,
        update_base64: String,
    ) -> Result<(CrdtUpdateFrame, CrdtRoomSnapshot, usize), String> {
        let slot = self
            .rooms
            .entry((tenant_id.to_string(), room_id.to_string()))
            .or_insert_with(|| RoomSlot::new(room_id.to_string(), CrdtMode::BinaryBase64))
            .value()
            .clone();
        let (frame, snapshot) = {
            let mut state = slot.state.write();
            if state.mode != CrdtMode::BinaryBase64 {
                return Err(format!("CRDT room '{room_id}' is locked to lww_json mode"));
            }
            let frame = state.append_binary_update(client_id, clock_ms, update_base64);
            let snapshot = state.snapshot(frame.seq.saturating_sub(1));
            (frame, snapshot)
        };
        let receivers = slot.tx.send(frame.clone()).unwrap_or(0);
        Ok((frame, snapshot, receivers))
    }

    pub fn compact_room(&self, tenant_id: &str, room_id: &str) -> Option<CrdtCompactResult> {
        let slot = self
            .rooms
            .get(&(tenant_id.to_string(), room_id.to_string()))
            .map(|e| e.value().clone())?;
        let res = slot.state.write().compact();
        Some(res)
    }
}

#[derive(Debug, Deserialize)]
pub struct RoomQuery {
    #[serde(default)]
    pub since_seq: u64,
}

#[derive(Debug, Deserialize)]
pub struct CrdtUpdateOpInput {
    pub key: String,
    #[serde(default)]
    pub value: Value,
    pub clock_ms: Option<i64>,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Deserialize)]
pub struct ApplyCrdtUpdateBody {
    pub mode: Option<CrdtMode>,
    pub client_id: String,
    pub clock_ms: Option<i64>,
    pub operations: Option<Vec<CrdtUpdateOpInput>>,
    pub update_base64: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CrdtWsQuery {
    pub apikey: Option<String>,
    #[serde(default)]
    pub since_seq: u64,
}

pub async fn api_list_rooms(
    State(state): State<AppState>,
    Path(tenant_id): Path<String>,
) -> impl IntoResponse {
    let rooms = state.crdt_hub.list_rooms(&tenant_id);
    Json(json!({ "tenant_id": tenant_id, "rooms": rooms }))
}

pub async fn api_get_room(
    State(state): State<AppState>,
    Path((tenant_id, room_id)): Path<(String, String)>,
    Query(query): Query<RoomQuery>,
) -> impl IntoResponse {
    Json(
        state
            .crdt_hub
            .get_room_snapshot(&tenant_id, &room_id, query.since_seq),
    )
}

pub async fn api_apply_update(
    State(state): State<AppState>,
    Path((tenant_id, room_id)): Path<(String, String)>,
    Json(body): Json<ApplyCrdtUpdateBody>,
) -> Response {
    let client_id = body.client_id.trim().to_string();
    if client_id.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "client_id is required" })),
        )
            .into_response();
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let base_clock = body.clock_ms.unwrap_or(now_ms);
    let requested_mode = body.mode.unwrap_or(if body.update_base64.is_some() {
        CrdtMode::BinaryBase64
    } else {
        CrdtMode::LwwJson
    });

    match requested_mode {
        CrdtMode::BinaryBase64 => {
            let Some(chunk) = body.update_base64.filter(|s| !s.trim().is_empty()) else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "update_base64 is required for binary_base64 mode" })),
                )
                    .into_response();
            };
            match state
                .crdt_hub
                .apply_binary_update(&tenant_id, &room_id, &client_id, base_clock, chunk)
            {
                Ok((frame, snapshot, fanout)) => Json(json!({
                    "seq": frame.seq,
                    "fanout_subscribers": fanout,
                    "snapshot": snapshot,
                }))
                .into_response(),
                Err(err) => (StatusCode::CONFLICT, Json(json!({ "error": err }))).into_response(),
            }
        }
        CrdtMode::LwwJson => {
            let ops_input = body.operations.unwrap_or_default();
            if ops_input.is_empty() {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(
                        json!({ "error": "operations array must not be empty for lww_json mode" }),
                    ),
                )
                    .into_response();
            }
            let ops: Vec<CrdtLwwOp> = ops_input
                .into_iter()
                .map(|op| CrdtLwwOp {
                    key: op.key,
                    value: op.value,
                    clock_ms: op.clock_ms.unwrap_or(base_clock),
                    client_id: client_id.clone(),
                    deleted: op.deleted,
                })
                .collect();
            match state
                .crdt_hub
                .apply_lww_update(&tenant_id, &room_id, &client_id, base_clock, ops)
            {
                Ok((frame, snapshot, fanout)) => Json(json!({
                    "seq": frame.seq,
                    "fanout_subscribers": fanout,
                    "snapshot": snapshot,
                }))
                .into_response(),
                Err(err) => (StatusCode::CONFLICT, Json(json!({ "error": err }))).into_response(),
            }
        }
    }
}

pub async fn api_compact_room(
    State(state): State<AppState>,
    Path((tenant_id, room_id)): Path<(String, String)>,
) -> Response {
    match state.crdt_hub.compact_room(&tenant_id, &room_id) {
        Some(result) => Json(result).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "CRDT room not found" })),
        )
            .into_response(),
    }
}

fn extract_token(query_apikey: Option<&str>, headers: &HeaderMap) -> String {
    if let Some(key) = query_apikey.filter(|s| !s.trim().is_empty()) {
        return key.trim().to_string();
    }
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(|v| v.trim().to_string())
        .unwrap_or_default()
}

pub async fn crdt_ws_handler(
    State(state): State<AppState>,
    Path((tenant_id, room_id)): Path<(String, String)>,
    Query(query): Query<CrdtWsQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let token = extract_token(query.apikey.as_deref(), &headers);
    if token.is_empty() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(tenant) = state.registry.resolve_tenant(&tenant_id) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if state
        .registry
        .verify_jwt_payload_for_tenant(&token, &tenant)
        .is_none()
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }

    let since_seq = query.since_seq;
    ws.on_upgrade(move |socket| handle_crdt_socket(socket, state, tenant.id, room_id, since_seq))
}

#[derive(Debug, Deserialize)]
struct CrdtWsPushMessage {
    event: String,
    #[serde(default)]
    client_id: String,
    clock_ms: Option<i64>,
    operations: Option<Vec<CrdtUpdateOpInput>>,
    update_base64: Option<String>,
}

async fn handle_crdt_socket(
    socket: WebSocket,
    state: AppState,
    tenant_id: String,
    room_id: String,
    since_seq: u64,
) {
    let (snapshot, mut rx) = state.crdt_hub.subscribe(&tenant_id, &room_id, since_seq);
    let (mut ws_sender, mut ws_receiver) = socket.split();

    let init_payload = json!({
        "event": "crdt_snapshot",
        "snapshot": snapshot,
    });
    if ws_sender
        .send(Message::Text(init_payload.to_string().into()))
        .await
        .is_err()
    {
        return;
    }

    let send_task = tokio::spawn(async move {
        while let Ok(frame) = rx.recv().await {
            let text = json!({
                "event": "crdt_delta",
                "delta": frame,
            })
            .to_string();
            if ws_sender.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = ws_receiver.next().await {
        match msg {
            Message::Text(text) => {
                if let Ok(parsed) = serde_json::from_str::<CrdtWsPushMessage>(&text) {
                    if parsed.event == "crdt_push" {
                        let client_id = if parsed.client_id.trim().is_empty() {
                            "ws-client".to_string()
                        } else {
                            parsed.client_id.trim().to_string()
                        };
                        let now_ms = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_millis() as i64)
                            .unwrap_or(0);
                        let clock = parsed.clock_ms.unwrap_or(now_ms);
                        if let Some(chunk) = parsed.update_base64 {
                            if let Err(err) = state
                                .crdt_hub
                                .apply_binary_update(&tenant_id, &room_id, &client_id, clock, chunk)
                            {
                                warn!(room = %room_id, error = %err, "Failed CRDT binary WS push");
                            }
                        } else if let Some(ops) = parsed.operations {
                            let converted: Vec<CrdtLwwOp> = ops
                                .into_iter()
                                .map(|op| CrdtLwwOp {
                                    key: op.key,
                                    value: op.value,
                                    clock_ms: op.clock_ms.unwrap_or(clock),
                                    client_id: client_id.clone(),
                                    deleted: op.deleted,
                                })
                                .collect();
                            if let Err(err) = state.crdt_hub.apply_lww_update(
                                &tenant_id, &room_id, &client_id, clock, converted,
                            ) {
                                warn!(room = %room_id, error = %err, "Failed CRDT LWW WS push");
                            }
                        }
                    }
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    send_task.abort();
    debug!(tenant = %tenant_id, room = %room_id, "CRDT WebSocket closed");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hub_applies_lww_updates_fans_out_and_compacts() {
        let hub = CrdtRoomHub::new();
        let (_snap, mut rx) = hub.subscribe("proj-1", "doc-a", 0);

        let ops = vec![CrdtLwwOp {
            key: "cursor".into(),
            value: json!({ "x": 10 }),
            clock_ms: 100,
            client_id: "u1".into(),
            deleted: false,
        }];
        let (frame, snap, receivers) = hub
            .apply_lww_update("proj-1", "doc-a", "u1", 100, ops)
            .unwrap();
        assert_eq!(frame.seq, 1);
        assert_eq!(receivers, 1);
        assert_eq!(snap.materialized["cursor"]["x"], 10);

        let delivered = rx.try_recv().unwrap();
        assert_eq!(delivered.seq, 1);
        assert_eq!(hub.list_rooms("proj-1").len(), 1);

        let compact = hub.compact_room("proj-1", "doc-a").unwrap();
        assert_eq!(compact.snapshot_seq, 1);
        assert_eq!(compact.pruned_updates, 1);
    }
}
