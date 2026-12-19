use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use yrs::updates::decoder::Decode;
use yrs::{Doc, ReadTxn, StateVector, Transact, Update};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CrdtMode {
    #[default]
    LwwJson,
    BinaryBase64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LwwEntry {
    pub value: Value,
    pub clock_ms: i64,
    pub client_id: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CrdtLwwOp {
    pub key: String,
    #[serde(default)]
    pub value: Value,
    pub clock_ms: i64,
    pub client_id: String,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CrdtUpdateFrame {
    pub seq: u64,
    pub client_id: String,
    pub clock_ms: i64,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CrdtCompactResult {
    pub room_id: String,
    pub snapshot_seq: u64,
    pub pruned_updates: usize,
    pub snapshot_payload: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CrdtRoomSummary {
    pub room_id: String,
    pub mode: CrdtMode,
    pub latest_seq: u64,
    pub snapshot_seq: u64,
    pub uncompacted_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CrdtRoomSnapshot {
    pub room_id: String,
    pub mode: CrdtMode,
    pub latest_seq: u64,
    pub snapshot_seq: u64,
    pub materialized: Value,
    pub deltas: Vec<CrdtUpdateFrame>,
}

#[derive(Debug)]
pub struct CrdtRoomState {
    pub room_id: String,
    pub mode: CrdtMode,
    pub latest_seq: u64,
    pub snapshot_seq: u64,
    pub lww_state: BTreeMap<String, LwwEntry>,
    pub binary_chunks: Vec<String>,
    yjs_doc: Doc,
    has_yjs_state: bool,
    log: Vec<CrdtUpdateFrame>,
}

impl Clone for CrdtRoomState {
    fn clone(&self) -> Self {
        let cloned_doc = Doc::new();
        if self.has_yjs_state {
            let state_bytes = self
                .yjs_doc
                .transact()
                .encode_state_as_update_v1(&StateVector::default());
            if let Ok(update) = Update::decode_v1(&state_bytes) {
                let _ = cloned_doc.transact_mut().apply_update(update);
            }
        }
        Self {
            room_id: self.room_id.clone(),
            mode: self.mode,
            latest_seq: self.latest_seq,
            snapshot_seq: self.snapshot_seq,
            lww_state: self.lww_state.clone(),
            binary_chunks: self.binary_chunks.clone(),
            yjs_doc: cloned_doc,
            has_yjs_state: self.has_yjs_state,
            log: self.log.clone(),
        }
    }
}

fn decode_base64_flexible(input: &str) -> Option<Vec<u8>> {
    STANDARD
        .decode(input.trim())
        .or_else(|_| URL_SAFE_NO_PAD.decode(input.trim()))
        .ok()
}

impl CrdtRoomState {
    pub fn new(room_id: impl Into<String>, mode: CrdtMode) -> Self {
        Self {
            room_id: room_id.into(),
            mode,
            latest_seq: 0,
            snapshot_seq: 0,
            lww_state: BTreeMap::new(),
            binary_chunks: Vec::new(),
            yjs_doc: Doc::new(),
            has_yjs_state: false,
            log: Vec::new(),
        }
    }

    pub fn summary(&self) -> CrdtRoomSummary {
        CrdtRoomSummary {
            room_id: self.room_id.clone(),
            mode: self.mode,
            latest_seq: self.latest_seq,
            snapshot_seq: self.snapshot_seq,
            uncompacted_count: self.log.len(),
        }
    }

    /// Merge incoming LWW operations into room state using deterministic `(clock_ms, client_id)` ordering.
    pub fn apply_lww_ops(
        &mut self,
        client_id: impl Into<String>,
        clock_ms: i64,
        ops: Vec<CrdtLwwOp>,
    ) -> CrdtUpdateFrame {
        let client_id = client_id.into();
        for op in &ops {
            let incoming_wins = match self.lww_state.get(&op.key) {
                None => true,
                Some(existing) => {
                    op.clock_ms > existing.clock_ms
                        || (op.clock_ms == existing.clock_ms && op.client_id >= existing.client_id)
                }
            };
            if incoming_wins {
                self.lww_state.insert(
                    op.key.clone(),
                    LwwEntry {
                        value: if op.deleted {
                            Value::Null
                        } else {
                            op.value.clone()
                        },
                        clock_ms: op.clock_ms,
                        client_id: op.client_id.clone(),
                        deleted: op.deleted,
                    },
                );
            }
        }
        self.latest_seq += 1;
        let frame = CrdtUpdateFrame {
            seq: self.latest_seq,
            client_id,
            clock_ms,
            payload: serde_json::json!({ "ops": ops }),
        };
        self.log.push(frame.clone());
        frame
    }

    /// Applies a binary CRDT update. When the payload is a valid Yjs v1 update,
    /// `yrs::Doc` merges it conflict-free into the authoritative Yjs document state
    /// while retaining raw chunk compatibility for opaque binary streams.
    pub fn append_binary_update(
        &mut self,
        client_id: impl Into<String>,
        clock_ms: i64,
        payload_base64: impl Into<String>,
    ) -> CrdtUpdateFrame {
        let payload_base64 = payload_base64.into();
        if let Some(raw_bytes) = decode_base64_flexible(&payload_base64) {
            if let Ok(update) = Update::decode_v1(&raw_bytes) {
                if self.yjs_doc.transact_mut().apply_update(update).is_ok() {
                    self.has_yjs_state = true;
                }
            }
        }
        self.binary_chunks.push(payload_base64.clone());
        self.latest_seq += 1;
        let frame = CrdtUpdateFrame {
            seq: self.latest_seq,
            client_id: client_id.into(),
            clock_ms,
            payload: serde_json::json!({ "update_base64": payload_base64 }),
        };
        self.log.push(frame.clone());
        frame
    }

    /// Encodes the merged `yrs::Doc` state as a single base64 Yjs v1 update when Yjs updates were applied.
    pub fn encode_yjs_state_base64(&self) -> Option<String> {
        if !self.has_yjs_state {
            return None;
        }
        let state_bytes = self
            .yjs_doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        Some(STANDARD.encode(state_bytes))
    }

    pub fn deltas_since(&self, since_seq: u64) -> Vec<CrdtUpdateFrame> {
        self.log
            .iter()
            .filter(|frame| frame.seq > since_seq)
            .cloned()
            .collect()
    }

    pub fn materialize_lww(&self) -> Map<String, Value> {
        let mut out = Map::new();
        for (key, entry) in &self.lww_state {
            if !entry.deleted {
                out.insert(key.clone(), entry.value.clone());
            }
        }
        out
    }

    pub fn snapshot(&self, since_seq: u64) -> CrdtRoomSnapshot {
        let materialized = match self.mode {
            CrdtMode::LwwJson => Value::Object(self.materialize_lww()),
            CrdtMode::BinaryBase64 => {
                if let Some(yjs_state) = self.encode_yjs_state_base64() {
                    serde_json::json!({
                        "chunks": self.binary_chunks,
                        "yjs_state_base64": yjs_state,
                    })
                } else {
                    serde_json::json!({
                        "chunks": self.binary_chunks,
                    })
                }
            }
        };
        CrdtRoomSnapshot {
            room_id: self.room_id.clone(),
            mode: self.mode,
            latest_seq: self.latest_seq,
            snapshot_seq: self.snapshot_seq,
            materialized,
            deltas: self.deltas_since(since_seq),
        }
    }

    pub fn compact(&mut self) -> CrdtCompactResult {
        let pruned_updates = self.log.len();
        self.snapshot_seq = self.latest_seq;
        self.log.clear();
        if self.mode == CrdtMode::BinaryBase64 {
            if let Some(merged_yjs) = self.encode_yjs_state_base64() {
                self.binary_chunks = vec![merged_yjs];
            }
        }
        let snapshot_payload = match self.mode {
            CrdtMode::LwwJson => serde_json::json!(self.lww_state),
            CrdtMode::BinaryBase64 => {
                if let Some(yjs_state) = self.encode_yjs_state_base64() {
                    serde_json::json!({
                        "chunks": self.binary_chunks,
                        "yjs_state_base64": yjs_state,
                    })
                } else {
                    serde_json::json!({ "chunks": self.binary_chunks })
                }
            }
        };
        CrdtCompactResult {
            room_id: self.room_id.clone(),
            snapshot_seq: self.snapshot_seq,
            pruned_updates,
            snapshot_payload,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{GetString, Text};

    #[test]
    fn lww_merge_is_deterministic_on_clock_and_client_id() {
        let mut room_a = CrdtRoomState::new("doc-1", CrdtMode::LwwJson);
        let mut room_b = CrdtRoomState::new("doc-1", CrdtMode::LwwJson);

        let op_alpha = CrdtLwwOp {
            key: "title".into(),
            value: Value::String("From Alpha".into()),
            clock_ms: 1_000,
            client_id: "client-a".into(),
            deleted: false,
        };
        let op_beta = CrdtLwwOp {
            key: "title".into(),
            value: Value::String("From Beta".into()),
            clock_ms: 1_000,
            client_id: "client-b".into(),
            deleted: false,
        };

        room_a.apply_lww_ops("client-a", 1_000, vec![op_alpha.clone()]);
        room_a.apply_lww_ops("client-b", 1_000, vec![op_beta.clone()]);

        room_b.apply_lww_ops("client-b", 1_000, vec![op_beta]);
        room_b.apply_lww_ops("client-a", 1_000, vec![op_alpha]);

        assert_eq!(room_a.materialize_lww(), room_b.materialize_lww());
        assert_eq!(
            room_a.materialize_lww().get("title"),
            Some(&Value::String("From Beta".into()))
        );
    }

    #[test]
    fn tombstones_and_deltas_and_compaction_work() {
        let mut room = CrdtRoomState::new("board-1", CrdtMode::LwwJson);
        room.apply_lww_ops(
            "c1",
            100,
            vec![
                CrdtLwwOp {
                    key: "a".into(),
                    value: Value::from(1),
                    clock_ms: 100,
                    client_id: "c1".into(),
                    deleted: false,
                },
                CrdtLwwOp {
                    key: "b".into(),
                    value: Value::from(2),
                    clock_ms: 100,
                    client_id: "c1".into(),
                    deleted: false,
                },
            ],
        );
        room.apply_lww_ops(
            "c2",
            200,
            vec![CrdtLwwOp {
                key: "b".into(),
                value: Value::Null,
                clock_ms: 200,
                client_id: "c2".into(),
                deleted: true,
            }],
        );

        assert_eq!(room.deltas_since(1).len(), 1);
        let materialized = room.materialize_lww();
        assert_eq!(materialized.get("a"), Some(&Value::from(1)));
        assert!(!materialized.contains_key("b"));

        let compacted = room.compact();
        assert_eq!(compacted.snapshot_seq, 2);
        assert_eq!(compacted.pruned_updates, 2);
        assert!(room.deltas_since(0).is_empty());
        assert_eq!(room.materialize_lww().get("a"), Some(&Value::from(1)));
    }

    #[test]
    fn binary_updates_preserve_chunks() {
        let mut room = CrdtRoomState::new("ydoc-1", CrdtMode::BinaryBase64);
        let frame = room.append_binary_update("c1", 500, "AQID");
        assert_eq!(frame.seq, 1);
        assert_eq!(room.binary_chunks, vec!["AQID".to_string()]);
    }

    #[test]
    fn yrs_merges_concurrent_yjs_updates_and_compacts_state_vector() {
        let peer_a = Doc::with_client_id(1);
        let text_a = peer_a.get_or_insert_text("editor");
        let update_a = {
            let mut txn = peer_a.transact_mut();
            text_a.insert(&mut txn, 0, "Hello ");
            STANDARD.encode(txn.encode_update_v1())
        };

        let peer_b = Doc::with_client_id(2);
        let text_b = peer_b.get_or_insert_text("editor");
        let update_b = {
            let mut txn = peer_b.transact_mut();
            text_b.insert(&mut txn, 0, "SupaCloud");
            STANDARD.encode(txn.encode_update_v1())
        };

        let mut room = CrdtRoomState::new("yjs-room", CrdtMode::BinaryBase64);
        room.append_binary_update("peer-b", 101, update_b);
        room.append_binary_update("peer-a", 100, update_a);
        assert_eq!(room.binary_chunks.len(), 2);

        let compacted = room.compact();
        assert_eq!(compacted.pruned_updates, 2);
        assert_eq!(room.binary_chunks.len(), 1);

        let merged_b64 = room.encode_yjs_state_base64().expect("yjs state present");
        let reader_doc = Doc::new();
        let reader_text = reader_doc.get_or_insert_text("editor");
        let raw = STANDARD.decode(merged_b64).unwrap();
        reader_doc
            .transact_mut()
            .apply_update(Update::decode_v1(&raw).unwrap())
            .unwrap();
        let final_str = reader_text.get_string(&reader_doc.transact());
        assert!(final_str.contains("Hello "));
        assert!(final_str.contains("SupaCloud"));
    }
}
