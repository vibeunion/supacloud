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
use futures_util::{SinkExt, StreamExt};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use tokio::sync::broadcast;
use tracing::debug;

const DEFAULT_MAX_BUFFER: usize = 1024;
const BROADCAST_CAPACITY: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShapeDefinition {
    pub tenant_id: String,
    pub shape_key: String,
    pub schema: String,
    pub table: String,
    #[serde(default)]
    pub where_eq: HashMap<String, Value>,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default = "default_max_buffer")]
    pub max_buffer: usize,
}

fn default_max_buffer() -> usize {
    DEFAULT_MAX_BUFFER
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShapeChangeEvent {
    pub offset: u64,
    pub op: String,
    pub key: String,
    pub record: Value,
    pub ts_ms: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ShapeIngestRow {
    pub op: String,
    pub key: String,
    #[serde(default)]
    pub record: Value,
    pub ts_ms: Option<i64>,
}

#[derive(Debug)]
struct ShapeSlot {
    definition: ShapeDefinition,
    next_offset: u64,
    buffer: VecDeque<ShapeChangeEvent>,
    tx: broadcast::Sender<ShapeChangeEvent>,
}

impl ShapeSlot {
    fn new(definition: ShapeDefinition) -> Self {
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            definition,
            next_offset: 0,
            buffer: VecDeque::new(),
            tx,
        }
    }

    fn matches_and_project(&self, record: &Value) -> Option<Value> {
        if !self.definition.where_eq.is_empty() {
            let obj = record.as_object()?;
            for (k, expected) in &self.definition.where_eq {
                if obj.get(k) != Some(expected) {
                    return None;
                }
            }
        }
        if self.definition.columns.is_empty() {
            return Some(record.clone());
        }
        let Some(obj) = record.as_object() else {
            return Some(record.clone());
        };
        let mut projected = Map::new();
        for col in &self.definition.columns {
            if let Some(val) = obj.get(col) {
                projected.insert(col.clone(), val.clone());
            }
        }
        Some(Value::Object(projected))
    }
}

#[derive(Debug, Default)]
pub struct ShapeStreamHub {
    shapes: RwLock<HashMap<(String, String), ShapeSlot>>,
}

impl ShapeStreamHub {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            shapes: RwLock::new(HashMap::new()),
        })
    }

    pub fn stream_count(&self) -> usize {
        self.shapes.read().len()
    }

    pub fn register_shape(&self, mut definition: ShapeDefinition) -> ShapeDefinition {
        if definition.max_buffer == 0 {
            definition.max_buffer = DEFAULT_MAX_BUFFER;
        } else if definition.max_buffer > 10_000 {
            definition.max_buffer = 10_000;
        }
        let mut shapes = self.shapes.write();
        let key = (definition.tenant_id.clone(), definition.shape_key.clone());
        if let Some(slot) = shapes.get_mut(&key) {
            slot.definition = definition.clone();
            while slot.buffer.len() > slot.definition.max_buffer {
                slot.buffer.pop_front();
            }
        } else {
            shapes.insert(key, ShapeSlot::new(definition.clone()));
        }
        definition
    }

    pub fn list_shapes(&self, tenant_id: &str) -> Vec<Value> {
        let shapes = self.shapes.read();
        let mut out: Vec<Value> = shapes
            .iter()
            .filter(|((t, _), _)| t == tenant_id)
            .map(|(_, slot)| {
                json!({
                    "shape_key": slot.definition.shape_key,
                    "schema": slot.definition.schema,
                    "table": slot.definition.table,
                    "where_eq": slot.definition.where_eq,
                    "columns": slot.definition.columns,
                    "next_offset": slot.next_offset,
                    "buffered": slot.buffer.len(),
                })
            })
            .collect();
        out.sort_by(|a, b| a["shape_key"].as_str().cmp(&b["shape_key"].as_str()));
        out
    }

    pub fn ingest(
        &self,
        tenant_id: &str,
        shape_key: &str,
        rows: Vec<ShapeIngestRow>,
    ) -> Result<(usize, u64, usize), String> {
        let mut shapes = self.shapes.write();
        let slot = shapes
            .entry((tenant_id.to_string(), shape_key.to_string()))
            .or_insert_with(|| {
                ShapeSlot::new(ShapeDefinition {
                    tenant_id: tenant_id.to_string(),
                    shape_key: shape_key.to_string(),
                    schema: "public".into(),
                    table: shape_key.to_string(),
                    where_eq: HashMap::new(),
                    columns: Vec::new(),
                    max_buffer: DEFAULT_MAX_BUFFER,
                })
            });

        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);

        let mut accepted = 0usize;
        let mut total_receivers = 0usize;
        for row in rows {
            let projected = if row.op.eq_ignore_ascii_case("delete") {
                row.record
            } else {
                match slot.matches_and_project(&row.record) {
                    Some(v) => v,
                    None => continue,
                }
            };
            slot.next_offset += 1;
            let event = ShapeChangeEvent {
                offset: slot.next_offset,
                op: row.op.to_lowercase(),
                key: row.key,
                record: projected,
                ts_ms: row.ts_ms.unwrap_or(now_ms),
            };
            slot.buffer.push_back(event.clone());
            while slot.buffer.len() > slot.definition.max_buffer {
                slot.buffer.pop_front();
            }
            if let Ok(cnt) = slot.tx.send(event) {
                total_receivers = total_receivers.max(cnt);
            }
            accepted += 1;
        }

        Ok((accepted, slot.next_offset, total_receivers))
    }

    pub fn pull(
        &self,
        tenant_id: &str,
        shape_key: &str,
        since_offset: u64,
        limit: usize,
    ) -> (u64, Vec<ShapeChangeEvent>, bool) {
        let shapes = self.shapes.read();
        let Some(slot) = shapes.get(&(tenant_id.to_string(), shape_key.to_string())) else {
            return (0, Vec::new(), true);
        };
        let bounded = limit.clamp(1, 2000);
        let changes: Vec<ShapeChangeEvent> = slot
            .buffer
            .iter()
            .filter(|ev| ev.offset > since_offset)
            .take(bounded)
            .cloned()
            .collect();
        let last_offset = changes.last().map(|c| c.offset).unwrap_or(since_offset);
        let up_to_date = last_offset >= slot.next_offset;
        (slot.next_offset, changes, up_to_date)
    }

    pub fn subscribe(
        &self,
        tenant_id: &str,
        shape_key: &str,
        since_offset: u64,
    ) -> (
        u64,
        Vec<ShapeChangeEvent>,
        broadcast::Receiver<ShapeChangeEvent>,
    ) {
        let mut shapes = self.shapes.write();
        let slot = shapes
            .entry((tenant_id.to_string(), shape_key.to_string()))
            .or_insert_with(|| {
                ShapeSlot::new(ShapeDefinition {
                    tenant_id: tenant_id.to_string(),
                    shape_key: shape_key.to_string(),
                    schema: "public".into(),
                    table: shape_key.to_string(),
                    where_eq: HashMap::new(),
                    columns: Vec::new(),
                    max_buffer: DEFAULT_MAX_BUFFER,
                })
            });
        let backlog: Vec<ShapeChangeEvent> = slot
            .buffer
            .iter()
            .filter(|ev| ev.offset > since_offset)
            .cloned()
            .collect();
        let rx = slot.tx.subscribe();
        (slot.next_offset, backlog, rx)
    }
}

#[derive(Debug, Deserialize)]
pub struct RegisterShapeBody {
    pub shape_key: String,
    #[serde(default = "default_public_schema")]
    pub schema: String,
    pub table: String,
    #[serde(default)]
    pub where_eq: HashMap<String, Value>,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default = "default_max_buffer")]
    pub max_buffer: usize,
}

fn default_public_schema() -> String {
    "public".to_string()
}

#[derive(Debug, Deserialize)]
pub struct IngestShapeBody {
    pub changes: Vec<ShapeIngestRow>,
}

#[derive(Debug, Deserialize)]
pub struct PullShapeQuery {
    #[serde(default)]
    pub offset: u64,
    #[serde(default = "default_pull_limit")]
    pub limit: usize,
}

fn default_pull_limit() -> usize {
    200
}

#[derive(Debug, Deserialize)]
pub struct ShapeWsQuery {
    pub apikey: Option<String>,
    #[serde(default)]
    pub offset: u64,
}

pub async fn api_register_shape(
    State(state): State<AppState>,
    Path(tenant_id): Path<String>,
    Json(body): Json<RegisterShapeBody>,
) -> Response {
    if body.shape_key.trim().is_empty() || body.table.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "shape_key and table are required" })),
        )
            .into_response();
    }
    let def = state.shape_hub.register_shape(ShapeDefinition {
        tenant_id,
        shape_key: body.shape_key.trim().to_string(),
        schema: body.schema.trim().to_string(),
        table: body.table.trim().to_string(),
        where_eq: body.where_eq,
        columns: body.columns,
        max_buffer: body.max_buffer,
    });
    (StatusCode::CREATED, Json(def)).into_response()
}

pub async fn api_list_shapes(
    State(state): State<AppState>,
    Path(tenant_id): Path<String>,
) -> impl IntoResponse {
    Json(json!({
        "tenant_id": tenant_id,
        "shapes": state.shape_hub.list_shapes(&tenant_id),
    }))
}

pub async fn api_ingest_shape(
    State(state): State<AppState>,
    Path((tenant_id, shape_key)): Path<(String, String)>,
    Json(body): Json<IngestShapeBody>,
) -> Response {
    match state.shape_hub.ingest(&tenant_id, &shape_key, body.changes) {
        Ok((accepted, next_offset, subscribers)) => Json(json!({
            "accepted": accepted,
            "next_offset": next_offset,
            "fanout_subscribers": subscribers,
        }))
        .into_response(),
        Err(err) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err }))).into_response(),
    }
}

pub async fn api_pull_shape(
    State(state): State<AppState>,
    Path((tenant_id, shape_key)): Path<(String, String)>,
    Query(query): Query<PullShapeQuery>,
) -> impl IntoResponse {
    let (next_offset, changes, up_to_date) =
        state
            .shape_hub
            .pull(&tenant_id, &shape_key, query.offset, query.limit);
    Json(json!({
        "shape_key": shape_key,
        "next_offset": next_offset,
        "up_to_date": up_to_date,
        "changes": changes,
    }))
}

fn extract_ws_token(query_apikey: Option<&str>, headers: &HeaderMap) -> String {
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

pub async fn shape_ws_handler(
    State(state): State<AppState>,
    Path((tenant_id, shape_key)): Path<(String, String)>,
    Query(query): Query<ShapeWsQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let token = extract_ws_token(query.apikey.as_deref(), &headers);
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

    let offset = query.offset;
    ws.on_upgrade(move |socket| handle_shape_socket(socket, state, tenant.id, shape_key, offset))
}

async fn handle_shape_socket(
    socket: WebSocket,
    state: AppState,
    tenant_id: String,
    shape_key: String,
    since_offset: u64,
) {
    let (next_offset, backlog, mut rx) =
        state
            .shape_hub
            .subscribe(&tenant_id, &shape_key, since_offset);
    let (mut ws_sender, mut ws_receiver) = socket.split();

    for ev in backlog {
        let frame = json!({
            "event": "shape_change",
            "change": ev,
        })
        .to_string();
        if ws_sender.send(Message::Text(frame.into())).await.is_err() {
            return;
        }
    }

    let up_to_date_frame = json!({
        "event": "shape_up_to_date",
        "shape_key": shape_key,
        "offset": next_offset,
    })
    .to_string();
    if ws_sender
        .send(Message::Text(up_to_date_frame.into()))
        .await
        .is_err()
    {
        return;
    }

    let send_task = tokio::spawn(async move {
        while let Ok(ev) = rx.recv().await {
            if ev.offset <= next_offset {
                continue;
            }
            let text = json!({
                "event": "shape_change",
                "change": ev,
            })
            .to_string();
            if ws_sender.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = ws_receiver.next().await {
        if matches!(msg, Message::Close(_)) {
            break;
        }
    }

    send_task.abort();
    debug!(tenant = %tenant_id, shape = %shape_key, "Shape stream WebSocket closed");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shape_hub_filters_projects_and_streams_offsets() {
        let hub = ShapeStreamHub::new();
        let mut where_eq = HashMap::new();
        where_eq.insert("org_id".into(), Value::String("org-1".into()));

        hub.register_shape(ShapeDefinition {
            tenant_id: "proj-1".into(),
            shape_key: "org-tasks".into(),
            schema: "public".into(),
            table: "tasks".into(),
            where_eq,
            columns: vec!["id".into(), "title".into(), "org_id".into()],
            max_buffer: 100,
        });

        let (_offset, _backlog, mut rx) = hub.subscribe("proj-1", "org-tasks", 0);

        let (accepted, next_offset, subscribers) = hub
            .ingest(
                "proj-1",
                "org-tasks",
                vec![
                    ShapeIngestRow {
                        op: "insert".into(),
                        key: "t1".into(),
                        record: json!({
                            "id": "t1",
                            "title": "Mine",
                            "org_id": "org-1",
                            "secret": "drop-me"
                        }),
                        ts_ms: Some(1000),
                    },
                    ShapeIngestRow {
                        op: "insert".into(),
                        key: "t2".into(),
                        record: json!({
                            "id": "t2",
                            "title": "Other Org",
                            "org_id": "org-2",
                            "secret": "drop-me"
                        }),
                        ts_ms: Some(1001),
                    },
                ],
            )
            .unwrap();

        assert_eq!(accepted, 1);
        assert_eq!(next_offset, 1);
        assert_eq!(subscribers, 1);

        let live_ev = rx.try_recv().unwrap();
        assert_eq!(live_ev.key, "t1");
        assert!(live_ev.record.get("secret").is_none());

        let (pull_next, changes, up_to_date) = hub.pull("proj-1", "org-tasks", 0, 50);
        assert_eq!(pull_next, 1);
        assert_eq!(changes.len(), 1);
        assert!(up_to_date);
    }
}
