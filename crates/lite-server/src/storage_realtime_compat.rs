//! Path-traversal-safe `/storage/v1/*` local object engine & `/realtime/v1/*` Shape CDC / Broadcast log.
//!
//! Replaces `packages/supacloud-lite/src/runtime/{storage,realtime}/*`.

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path};
use std::sync::Arc;

use crate::snapshot_server::LiteFullStackState;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteBucketMeta {
    pub id: String,
    pub name: String,
    pub public: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteObjectMeta {
    pub bucket: String,
    pub key: String,
    pub content_type: String,
    pub size_bytes: u64,
    pub etag_sha256: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteStorageState {
    pub buckets: BTreeMap<String, LiteBucketMeta>,
    pub objects: BTreeMap<String, LiteObjectMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShapeDeltaEvent {
    pub offset: u64,
    pub table: String,
    pub operation: String,
    pub row_key: String,
    pub value: Value,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteRealtimeState {
    pub next_offset: u64,
    pub shape_log: Vec<ShapeDeltaEvent>,
    pub broadcasts: BTreeMap<String, Vec<Value>>,
}

impl LiteRealtimeState {
    pub fn record_table_delta(
        &mut self,
        table: &str,
        operation: &str,
        row_key: &str,
        value: Value,
    ) {
        self.next_offset += 1;
        self.shape_log.push(ShapeDeltaEvent {
            offset: self.next_offset,
            table: table.to_owned(),
            operation: operation.to_owned(),
            row_key: row_key.to_owned(),
            value,
        });
    }
}

pub fn validate_storage_segment(seg: &str) -> Result<(), String> {
    if seg.trim().is_empty() || seg.starts_with('/') || seg.contains('\\') || seg.contains('\0') {
        return Err(format!("invalid storage key '{seg}'"));
    }
    for comp in Path::new(seg).components() {
        if !matches!(comp, Component::Normal(_)) {
            return Err(format!("path traversal rejected in storage key '{seg}'"));
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct CreateBucketReq {
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub public: bool,
}

pub async fn list_buckets_handler(
    State(state): State<Arc<LiteFullStackState>>,
) -> impl IntoResponse {
    let st = state.storage.lock();
    let list: Vec<&LiteBucketMeta> = st.buckets.values().collect();
    (StatusCode::OK, Json(json!(list)))
}

pub async fn create_bucket_handler(
    State(state): State<Arc<LiteFullStackState>>,
    Json(req): Json<CreateBucketReq>,
) -> impl IntoResponse {
    let id = req.id.unwrap_or_else(|| req.name.clone());
    if let Err(e) = validate_storage_segment(&id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "InvalidBucket", "message": e })),
        );
    }
    let meta = LiteBucketMeta {
        id: id.clone(),
        name: req.name,
        public: req.public,
    };
    state.storage.lock().buckets.insert(id.clone(), meta);
    (StatusCode::OK, Json(json!({ "name": id })))
}

pub async fn put_object_handler(
    State(state): State<Arc<LiteFullStackState>>,
    AxumPath((bucket, key)): AxumPath<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    if let Err(e) = validate_storage_segment(&bucket).and_then(|_| validate_storage_segment(&key)) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "InvalidKey", "message": e })),
        );
    }
    {
        let st = state.storage.lock();
        if !st.buckets.contains_key(&bucket) {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "BucketNotFound", "bucket": bucket })),
            );
        }
    }

    let disk_path = state.data_dir.join("storage").join(&bucket).join(&key);
    if let Some(parent) = disk_path.parent() {
        if let Err(e) = fs::create_dir_all(parent) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "StorageIoError", "message": e.to_string() })),
            );
        }
    }
    if let Err(e) = fs::write(&disk_path, &body) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "StorageIoError", "message": e.to_string() })),
        );
    }

    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let etag = hex::encode(Sha256::digest(&body));
    let meta = LiteObjectMeta {
        bucket: bucket.clone(),
        key: key.clone(),
        content_type,
        size_bytes: body.len() as u64,
        etag_sha256: etag.clone(),
    };
    state
        .storage
        .lock()
        .objects
        .insert(format!("{bucket}/{key}"), meta);

    (
        StatusCode::OK,
        Json(json!({
            "Key": format!("{bucket}/{key}"),
            "ETag": etag,
        })),
    )
}

pub async fn get_object_handler(
    State(state): State<Arc<LiteFullStackState>>,
    AxumPath((bucket, key)): AxumPath<(String, String)>,
) -> Response {
    if validate_storage_segment(&bucket).is_err() || validate_storage_segment(&key).is_err() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "InvalidKey" })),
        )
            .into_response();
    }
    let meta = state
        .storage
        .lock()
        .objects
        .get(&format!("{bucket}/{key}"))
        .cloned();
    let Some(meta) = meta else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "ObjectNotFound" })),
        )
            .into_response();
    };
    let disk_path = state.data_dir.join("storage").join(&bucket).join(&key);
    match fs::read(&disk_path) {
        Ok(bytes) => (
            StatusCode::OK,
            [
                ("content-type", meta.content_type),
                ("etag", meta.etag_sha256),
            ],
            bytes,
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
pub struct ShapeQuery {
    #[serde(default)]
    pub offset: u64,
}

pub async fn realtime_shape_handler(
    State(state): State<Arc<LiteFullStackState>>,
    AxumPath(table): AxumPath<String>,
    Query(q): Query<ShapeQuery>,
) -> impl IntoResponse {
    let rt = state.realtime.lock();
    let entries: Vec<&ShapeDeltaEvent> = rt
        .shape_log
        .iter()
        .filter(|ev| ev.table == table && ev.offset > q.offset)
        .collect();
    (
        StatusCode::OK,
        Json(json!({
            "table": table,
            "upToOffset": rt.next_offset,
            "entries": entries,
        })),
    )
}

#[derive(Deserialize)]
pub struct BroadcastReq {
    pub channel: String,
    pub event: String,
    pub payload: Value,
}

pub async fn realtime_broadcast_handler(
    State(state): State<Arc<LiteFullStackState>>,
    Json(req): Json<BroadcastReq>,
) -> impl IntoResponse {
    let mut rt = state.realtime.lock();
    let list = rt.broadcasts.entry(req.channel.clone()).or_default();
    list.push(json!({ "event": req.event, "payload": req.payload }));
    (
        StatusCode::ACCEPTED,
        Json(json!({ "ok": true, "channel": req.channel, "queued": list.len() })),
    )
}
