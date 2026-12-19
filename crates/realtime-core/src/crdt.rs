use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use yrs::updates::decoder::Decode;
use yrs::{Doc, ReadTxn, StateVector, Transact, Update};

const PERSISTED_ENVELOPE_MAGIC_PREFIX: &[u8] = b"{\"_sc_crdt_v1\":";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedCrdtEnvelope {
    _sc_crdt_v1: u8,
    mode: CrdtMode,
    #[serde(default)]
    latest_seq: u64,
    #[serde(default)]
    snapshot_seq: u64,
    #[serde(default)]
    lww_state: BTreeMap<String, LwwEntry>,
    #[serde(default)]
    binary_chunks: Vec<String>,
}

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

fn lww_wins(candidate_clock: i64, candidate_client: &str, existing: &LwwEntry) -> bool {
    candidate_clock > existing.clock_ms
        || (candidate_clock == existing.clock_ms && candidate_client >= existing.client_id.as_str())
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

    /// True when no LWW entries, binary chunks, Yjs state, or sequence numbers exist yet.
    pub fn is_empty(&self) -> bool {
        self.latest_seq == 0
            && self.lww_state.is_empty()
            && !self.has_yjs_state
            && self.binary_chunks.is_empty()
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

    /// Inspect persisted `realtime.crdt_snapshots.snapshot` bytes to build a
    /// lightweight room summary without keeping a full `CrdtRoomState` in RAM.
    pub fn summarize_persisted_bytes(
        room_id: impl Into<String>,
        disk_bytes: &[u8],
        revision: u64,
    ) -> CrdtRoomSummary {
        let room_id = room_id.into();
        if disk_bytes.starts_with(PERSISTED_ENVELOPE_MAGIC_PREFIX) {
            if let Ok(env) = serde_json::from_slice::<PersistedCrdtEnvelope>(disk_bytes) {
                let latest = env.latest_seq.max(revision);
                return CrdtRoomSummary {
                    room_id,
                    mode: env.mode,
                    latest_seq: latest,
                    snapshot_seq: env.snapshot_seq.max(revision.min(latest)),
                    uncompacted_count: 0,
                };
            }
        }
        CrdtRoomSummary {
            room_id,
            mode: CrdtMode::BinaryBase64,
            latest_seq: revision,
            snapshot_seq: revision,
            uncompacted_count: 0,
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
                Some(existing) => lww_wins(op.clock_ms, &op.client_id, existing),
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

    /// Applies raw Yjs v1 update bytes directly (zero Base64 input), used by
    /// Phoenix binary `userBroadcastPush` (`encoding = 0`) frames.
    pub fn apply_raw_yjs_bytes(
        &mut self,
        client_id: impl Into<String>,
        clock_ms: i64,
        raw_bytes: &[u8],
    ) -> Result<CrdtUpdateFrame, String> {
        let update =
            Update::decode_v1(raw_bytes).map_err(|e| format!("invalid Yjs v1 update: {e}"))?;
        self.yjs_doc
            .transact_mut()
            .apply_update(update)
            .map_err(|e| format!("failed to apply Yjs v1 update: {e}"))?;
        self.has_yjs_state = true;
        let encoded_b64 = STANDARD.encode(raw_bytes);
        self.binary_chunks.push(encoded_b64.clone());
        self.latest_seq += 1;
        let frame = CrdtUpdateFrame {
            seq: self.latest_seq,
            client_id: client_id.into(),
            clock_ms,
            payload: serde_json::json!({ "update_base64": encoded_b64 }),
        };
        self.log.push(frame.clone());
        Ok(frame)
    }

    /// Encodes the merged `yrs::Doc` state as raw Yjs v1 update bytes, matching
    /// `supacloud-lite`'s `realtime.crdt_snapshots.snapshot` (`bytea`) format.
    pub fn encode_yjs_state_bytes(&self) -> Option<Vec<u8>> {
        if !self.has_yjs_state {
            return None;
        }
        Some(
            self.yjs_doc
                .transact()
                .encode_state_as_update_v1(&StateVector::default()),
        )
    }

    /// Encodes the merged `yrs::Doc` state as a single base64 Yjs v1 update when Yjs updates were applied.
    pub fn encode_yjs_state_base64(&self) -> Option<String> {
        self.encode_yjs_state_bytes()
            .map(|bytes| STANDARD.encode(bytes))
    }

    /// Serialize the room into `realtime.crdt_snapshots.snapshot` (`bytea`) bytes:
    /// - Yjs rooms emit **raw compacted Yjs v1 bytes** (100% byte-identical to `supacloud-lite`).
    /// - LWW JSON or opaque non-Yjs binary chunk rooms emit a tagged `_sc_crdt_v1` JSON envelope.
    pub fn encode_persisted_bytes(&self) -> Option<Vec<u8>> {
        match self.mode {
            CrdtMode::BinaryBase64 => {
                if let Some(yjs_bytes) = self.encode_yjs_state_bytes() {
                    return Some(yjs_bytes);
                }
                if self.binary_chunks.is_empty() {
                    return None;
                }
                let env = PersistedCrdtEnvelope {
                    _sc_crdt_v1: 1,
                    mode: CrdtMode::BinaryBase64,
                    latest_seq: self.latest_seq,
                    snapshot_seq: self.snapshot_seq,
                    lww_state: BTreeMap::new(),
                    binary_chunks: self.binary_chunks.clone(),
                };
                serde_json::to_vec(&env).ok()
            }
            CrdtMode::LwwJson => {
                if self.lww_state.is_empty() && self.latest_seq == 0 {
                    return None;
                }
                let env = PersistedCrdtEnvelope {
                    _sc_crdt_v1: 1,
                    mode: CrdtMode::LwwJson,
                    latest_seq: self.latest_seq,
                    snapshot_seq: self.snapshot_seq,
                    lww_state: self.lww_state.clone(),
                    binary_chunks: Vec::new(),
                };
                serde_json::to_vec(&env).ok()
            }
        }
    }

    /// Conflict-free merge of persisted `realtime.crdt_snapshots.snapshot` bytes
    /// into this room (supports both cold-start hydration onto an empty room and
    /// concurrent merge when live updates arrived before disk hydration completed).
    pub fn merge_persisted_bytes(
        &mut self,
        disk_bytes: &[u8],
        revision: u64,
    ) -> Result<(), String> {
        if disk_bytes.is_empty() {
            return Ok(());
        }
        if disk_bytes.starts_with(PERSISTED_ENVELOPE_MAGIC_PREFIX) {
            let env: PersistedCrdtEnvelope = serde_json::from_slice(disk_bytes)
                .map_err(|e| format!("invalid persisted CRDT envelope: {e}"))?;
            if self.is_empty() {
                self.mode = env.mode;
            }
            for (key, disk_entry) in env.lww_state {
                let take_disk = match self.lww_state.get(&key) {
                    None => true,
                    Some(current) => lww_wins(disk_entry.clock_ms, &disk_entry.client_id, current),
                };
                if take_disk {
                    self.lww_state.insert(key, disk_entry);
                }
            }
            if !env.binary_chunks.is_empty() {
                let mut combined =
                    Vec::with_capacity(env.binary_chunks.len() + self.binary_chunks.len());
                for chunk in env.binary_chunks {
                    if let Some(raw) = decode_base64_flexible(&chunk) {
                        if let Ok(update) = Update::decode_v1(&raw) {
                            if self.yjs_doc.transact_mut().apply_update(update).is_ok() {
                                self.has_yjs_state = true;
                            }
                        }
                    }
                    if !combined.contains(&chunk) {
                        combined.push(chunk);
                    }
                }
                for live in &self.binary_chunks {
                    if !combined.contains(live) {
                        combined.push(live.clone());
                    }
                }
                self.binary_chunks = combined;
            }
            let base_seq = env.latest_seq.max(revision);
            self.latest_seq = self.latest_seq.max(base_seq);
            self.snapshot_seq = self
                .snapshot_seq
                .max(env.snapshot_seq.max(revision.min(self.latest_seq)));
            return Ok(());
        }

        // Raw Yjs v1 update bytes (shared wire contract with `supacloud-lite`).
        let update = Update::decode_v1(disk_bytes)
            .map_err(|e| format!("invalid persisted Yjs v1 snapshot: {e}"))?;
        if self.is_empty() {
            self.mode = CrdtMode::BinaryBase64;
        }
        self.yjs_doc
            .transact_mut()
            .apply_update(update)
            .map_err(|e| format!("failed to merge persisted Yjs v1 snapshot: {e}"))?;
        self.has_yjs_state = true;
        if let Some(compacted_b64) = self.encode_yjs_state_base64() {
            if self.log.is_empty() {
                self.binary_chunks = vec![compacted_b64];
            } else {
                let disk_b64 = STANDARD.encode(disk_bytes);
                if !self.binary_chunks.contains(&disk_b64) {
                    self.binary_chunks.insert(0, disk_b64);
                }
            }
        }
        self.latest_seq = self.latest_seq.max(revision);
        self.snapshot_seq = self.snapshot_seq.max(revision.min(self.latest_seq));
        Ok(())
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

    #[test]
    fn persisted_raw_yjs_bytes_roundtrip_and_merge_conflict_free_with_supacloud_lite_format() {
        // Simulate raw Yjs v1 bytea persisted by supacloud-lite into realtime.crdt_snapshots
        let lite_doc = Doc::with_client_id(11);
        let lite_bytes = {
            let txt = lite_doc.get_or_insert_text("doc");
            let mut txn = lite_doc.transact_mut();
            txt.insert(&mut txn, 0, "LiteSeed;");
            txn.encode_state_as_update_v1(&StateVector::default())
        };

        // Cold gateway room receives a live edit BEFORE disk hydration completes
        let mut gateway_room = CrdtRoomState::new("doc-collab", CrdtMode::BinaryBase64);
        let gw_doc = Doc::with_client_id(22);
        let gw_delta = {
            let txt = gw_doc.get_or_insert_text("doc");
            let mut txn = gw_doc.transact_mut();
            txt.insert(&mut txn, 0, "GatewayDelta;");
            txn.encode_update_v1()
        };
        gateway_room
            .apply_raw_yjs_bytes("gw-peer", 200, &gw_delta)
            .unwrap();

        // Hydrate / merge supacloud-lite's raw Yjs v1 bytea
        gateway_room.merge_persisted_bytes(&lite_bytes, 3).unwrap();
        assert_eq!(gateway_room.latest_seq, 3);

        // Encoded persisted bytes stay raw Yjs v1 (zero JSON wrapper!)
        let out_bytes = gateway_room.encode_persisted_bytes().unwrap();
        assert!(!out_bytes.starts_with(PERSISTED_ENVELOPE_MAGIC_PREFIX));

        let verify_doc = Doc::new();
        let verify_txt = verify_doc.get_or_insert_text("doc");
        verify_doc
            .transact_mut()
            .apply_update(Update::decode_v1(&out_bytes).unwrap())
            .unwrap();
        let combined = verify_txt.get_string(&verify_doc.transact());
        assert!(combined.contains("LiteSeed;"));
        assert!(combined.contains("GatewayDelta;"));
    }

    #[test]
    fn persisted_lww_envelope_roundtrips_and_merges_conflict_free() {
        let mut disk_room = CrdtRoomState::new("lww-room", CrdtMode::LwwJson);
        disk_room.apply_lww_ops(
            "c1",
            100,
            vec![
                CrdtLwwOp {
                    key: "k1".into(),
                    value: Value::String("old".into()),
                    clock_ms: 100,
                    client_id: "c1".into(),
                    deleted: false,
                },
                CrdtLwwOp {
                    key: "k2".into(),
                    value: Value::String("from-disk".into()),
                    clock_ms: 300,
                    client_id: "c1".into(),
                    deleted: false,
                },
            ],
        );
        let bytes = disk_room.encode_persisted_bytes().unwrap();
        assert!(bytes.starts_with(PERSISTED_ENVELOPE_MAGIC_PREFIX));

        let mut cold_room = CrdtRoomState::new("lww-room", CrdtMode::LwwJson);
        cold_room.apply_lww_ops(
            "c2",
            200,
            vec![CrdtLwwOp {
                key: "k1".into(),
                value: Value::String("newer-in-ram".into()),
                clock_ms: 200,
                client_id: "c2".into(),
                deleted: false,
            }],
        );
        cold_room.merge_persisted_bytes(&bytes, 4).unwrap();
        let mat = cold_room.materialize_lww();
        assert_eq!(mat.get("k1"), Some(&Value::String("newer-in-ram".into())));
        assert_eq!(mat.get("k2"), Some(&Value::String("from-disk".into())));
        assert_eq!(cold_room.latest_seq, 4);
    }
}
