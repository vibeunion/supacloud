//! End-to-end integration tests for the automatic Postgres CDC (`wal2json` v2)
//! -> `ShapeStreamHub` single-slot dual-consumer bridge.
//!
//! Covers:
//! 1. Live PGv3 TCP wire-protocol single-slot dual-consumer (`DUAL_LIST_CHANGES_SQL`)
//!    simultaneously delivering `INSERT` / `UPDATE` / out-of-filter synthetic `DELETE` /
//!    `REPLICA IDENTITY DEFAULT` `DELETE` to BOTH Phoenix `postgres_changes` WebSocket
//!    subscribers and `/realtime/v1/shapes/{tenant}/{shape}` local-first Shape WebSocket
//!    + HTTP `/pull` consumers with **zero** `/ingest` calls.
//! 2. Scale-to-Zero standby preservation (`DISCARD_SLOT_SQL` never discards WAL when a
//!    tenant has registered shapes, `sync_if_ready` wakes & drains offline WAL on HTTP
//!    `/pull`, and cold-start gateway restart reconstructs `known_keys` for `DELETE`
//!    isolation).
//! 3. Full black-box `PostgreSQL + wal2json + pinned 2.150.0 schema` cluster fixture
//!    (auto-discovered via `POSTGRES_BIN` / `pg_config`, matching `tests/cdc.rs`).

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::{HashMap, VecDeque};
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use supacloud_realtime_gateway::{
    create_router, AppState, ChannelHub, CrdtRoomHub, MemoryShapeStreamStore,
    PostgresListenerManager, ShapePersistenceConfig, ShapeRetentionConfig, ShapeStreamHub,
    ShapeStreamStore, TenantRegistry,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{connect_async, tungstenite::Message as WsMessage};

const CONTROL_TOKEN: &str = "cdc-shape-bridge-control-token";
const TENANT_SECRET: &str = "cdc-shape-bridge-jwt-secret-at-least-32-chars";

const OID_BOOL: i32 = 16;
const OID_NAME: i32 = 19;
const OID_INT8: i32 = 20;
const OID_INT2: i32 = 21;
const OID_INT4: i32 = 23;
const OID_TEXT: i32 = 25;
const OID_FLOAT8: i32 = 701;
const OID_BOOL_ARRAY: i32 = 1000;
const OID_TEXT_ARRAY: i32 = 1009;
const OID_UUID: i32 = 2950;
const OID_JSONB: i32 = 3802;

fn hs256_jwt(role: &str, sub: &str) -> String {
    let exp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock after epoch")
        .as_secs()
        + 600;
    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let payload =
        URL_SAFE_NO_PAD.encode(format!(r#"{{"role":"{role}","sub":"{sub}","exp":{exp}}}"#));
    let signing_input = format!("{header}.{payload}");
    let mut mac = Hmac::<Sha256>::new_from_slice(TENANT_SECRET.as_bytes()).expect("hmac key");
    mac.update(signing_input.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{signing_input}.{sig}")
}

// ---------------------------------------------------------------------------
// Embedded PGv3 Wire-Protocol Replication Slot Server
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct QueuedSlotWal {
    raw_wal: Value,
    applied_rls_wal: Option<Value>,
}

struct MockPgState {
    wal_queue: Mutex<VecDeque<QueuedSlotWal>>,
    subscription_ids: Mutex<Vec<String>>,
    has_persisted_shapes: AtomicBool,
    dual_poll_calls: AtomicUsize,
    single_poll_calls: AtomicUsize,
    discard_calls: AtomicUsize,
    active_connections: AtomicUsize,
}

impl MockPgState {
    fn new(has_persisted_shapes: bool) -> Arc<Self> {
        Arc::new(Self {
            wal_queue: Mutex::new(VecDeque::new()),
            subscription_ids: Mutex::new(Vec::new()),
            has_persisted_shapes: AtomicBool::new(has_persisted_shapes),
            dual_poll_calls: AtomicUsize::new(0),
            single_poll_calls: AtomicUsize::new(0),
            discard_calls: AtomicUsize::new(0),
            active_connections: AtomicUsize::new(0),
        })
    }

    fn push_wal(&self, raw_wal: Value, applied_rls_wal: Option<Value>) {
        self.wal_queue.lock().push_back(QueuedSlotWal {
            raw_wal,
            applied_rls_wal,
        });
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SqlKind {
    SlotLookup,
    HasApplyRls,
    BroadcastCursor,
    BroadcastPoll,
    HasPersistedShapes,
    LoadPublication,
    SingleListChanges,
    DualListChanges,
    DiscardSlot,
    InsertSubscription,
    DeleteSubscription,
    OtherExec,
}

fn classify_sql(sql: &str) -> SqlKind {
    if sql.contains("FROM pg_replication_slots") {
        SqlKind::SlotLookup
    } else if sql.contains("to_regprocedure('realtime.apply_rls") {
        SqlKind::HasApplyRls
    } else if sql.contains("00000000-0000-0000-0000-000000000000") {
        SqlKind::BroadcastCursor
    } else if sql.contains("FROM realtime.messages") {
        SqlKind::BroadcastPoll
    } else if sql.contains("SELECT EXISTS (SELECT 1 FROM realtime.shape_streams)") {
        SqlKind::HasPersistedShapes
    } else if sql.contains("FROM pg_publication p WHERE") {
        SqlKind::LoadPublication
    } else if sql.contains("SELECT row_kind, wal, subscription_ids, errors") {
        SqlKind::DualListChanges
    } else if sql.contains("FROM realtime.list_changes") {
        SqlKind::SingleListChanges
    } else if sql.contains("SELECT count(*) FROM pg_logical_slot_get_changes") {
        SqlKind::DiscardSlot
    } else if sql.contains("INSERT INTO realtime.subscription") {
        SqlKind::InsertSubscription
    } else if sql.contains("DELETE FROM realtime.subscription") {
        SqlKind::DeleteSubscription
    } else {
        SqlKind::OtherExec
    }
}

fn param_oids_for(kind: SqlKind) -> Vec<i32> {
    match kind {
        SqlKind::SlotLookup | SqlKind::LoadPublication => vec![OID_TEXT],
        SqlKind::HasApplyRls | SqlKind::BroadcastCursor | SqlKind::HasPersistedShapes => vec![],
        SqlKind::BroadcastPoll => vec![OID_FLOAT8, OID_UUID, OID_INT8],
        SqlKind::SingleListChanges => vec![OID_NAME, OID_NAME, OID_INT4, OID_INT4],
        SqlKind::DualListChanges => vec![OID_NAME, OID_NAME, OID_INT4, OID_INT4, OID_TEXT_ARRAY],
        SqlKind::DiscardSlot => vec![OID_TEXT, OID_INT4],
        SqlKind::InsertSubscription => vec![
            OID_TEXT,
            OID_TEXT,
            OID_TEXT,
            OID_TEXT,
            OID_JSONB,
            OID_TEXT_ARRAY,
            OID_TEXT_ARRAY,
            OID_TEXT_ARRAY,
            OID_BOOL_ARRAY,
            OID_TEXT,
            OID_TEXT_ARRAY,
        ],
        SqlKind::DeleteSubscription => vec![OID_TEXT_ARRAY],
        SqlKind::OtherExec => vec![],
    }
}

fn result_cols_for(kind: SqlKind) -> Vec<(&'static str, i32)> {
    match kind {
        SqlKind::SlotLookup => vec![("slot_name", OID_TEXT)],
        SqlKind::HasApplyRls | SqlKind::HasPersistedShapes => vec![("ok", OID_BOOL)],
        SqlKind::BroadcastCursor => vec![("ts", OID_FLOAT8), ("id", OID_UUID)],
        SqlKind::BroadcastPoll => vec![
            ("id", OID_UUID),
            ("topic", OID_TEXT),
            ("event", OID_TEXT),
            ("payload", OID_TEXT),
            ("ts", OID_FLOAT8),
        ],
        SqlKind::LoadPublication => vec![
            ("pubinsert", OID_BOOL),
            ("pubupdate", OID_BOOL),
            ("pubdelete", OID_BOOL),
            ("tables", OID_TEXT),
        ],
        SqlKind::SingleListChanges => vec![
            ("wal", OID_JSONB),
            ("subscription_ids", OID_TEXT_ARRAY),
            ("errors", OID_TEXT_ARRAY),
        ],
        SqlKind::DualListChanges => vec![
            ("row_kind", OID_INT2),
            ("wal", OID_JSONB),
            ("subscription_ids", OID_TEXT_ARRAY),
            ("errors", OID_TEXT_ARRAY),
        ],
        SqlKind::DiscardSlot => vec![("count", OID_INT8)],
        SqlKind::InsertSubscription | SqlKind::DeleteSubscription | SqlKind::OtherExec => vec![],
    }
}

async fn spawn_mock_pg_server(state: Arc<MockPgState>) -> (u16, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock pg");
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let st = Arc::clone(&state);
            tokio::spawn(async move {
                st.active_connections.fetch_add(1, Ordering::AcqRel);
                let _ = serve_pg_connection(socket, &st).await;
                st.active_connections.fetch_sub(1, Ordering::AcqRel);
            });
        }
    });
    (port, handle)
}

fn pg_msg(tag: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + 4 + payload.len());
    out.push(tag);
    out.extend_from_slice(&((payload.len() + 4) as i32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

fn pg_cmd_complete(tag_str: &str) -> Vec<u8> {
    let mut p = Vec::with_capacity(tag_str.len() + 1);
    p.extend_from_slice(tag_str.as_bytes());
    p.push(0);
    pg_msg(b'C', &p)
}

fn pg_ready(tx_state: u8) -> Vec<u8> {
    pg_msg(b'Z', &[tx_state])
}

fn pg_param_desc(oids: &[i32]) -> Vec<u8> {
    let mut p = Vec::with_capacity(2 + oids.len() * 4);
    p.extend_from_slice(&(oids.len() as i16).to_be_bytes());
    for oid in oids {
        p.extend_from_slice(&oid.to_be_bytes());
    }
    pg_msg(b't', &p)
}

fn pg_row_desc(cols: &[(&str, i32)], fmt_codes: &[i16]) -> Vec<u8> {
    if cols.is_empty() {
        return pg_msg(b'n', &[]);
    }
    let mut p = Vec::new();
    p.extend_from_slice(&(cols.len() as i16).to_be_bytes());
    for (idx, (name, oid)) in cols.iter().enumerate() {
        p.extend_from_slice(name.as_bytes());
        p.push(0);
        p.extend_from_slice(&0_i32.to_be_bytes()); // table oid
        p.extend_from_slice(&0_i16.to_be_bytes()); // col attr
        p.extend_from_slice(&oid.to_be_bytes());
        p.extend_from_slice(&(-1_i16).to_be_bytes()); // typlen
        p.extend_from_slice(&(-1_i32).to_be_bytes()); // typmod
        let fmt = fmt_codes
            .get(idx)
            .copied()
            .or_else(|| fmt_codes.first().copied())
            .unwrap_or(0);
        p.extend_from_slice(&fmt.to_be_bytes());
    }
    pg_msg(b'T', &p)
}

enum PgCell {
    Bool(bool),
    Int2(i16),
    Int8(i64),
    Float8(f64),
    UuidNil,
    Text(String),
    Jsonb(Value),
    TextArray(Vec<String>),
}

fn encode_data_row(cells: &[PgCell], result_formats: &[i16]) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&(cells.len() as i16).to_be_bytes());
    for (idx, cell) in cells.iter().enumerate() {
        let fmt = if result_formats.len() == 1 {
            result_formats[0]
        } else {
            result_formats.get(idx).copied().unwrap_or(0)
        };
        let bytes: Vec<u8> = if fmt == 1 {
            match cell {
                PgCell::Bool(v) => vec![u8::from(*v)],
                PgCell::Int2(v) => v.to_be_bytes().to_vec(),
                PgCell::Int8(v) => v.to_be_bytes().to_vec(),
                PgCell::Float8(v) => v.to_be_bytes().to_vec(),
                PgCell::UuidNil => vec![0_u8; 16],
                PgCell::Text(s) => s.as_bytes().to_vec(),
                PgCell::Jsonb(val) => {
                    let s = serde_json::to_vec(val).unwrap();
                    let mut b = Vec::with_capacity(1 + s.len());
                    b.push(1_u8);
                    b.extend_from_slice(&s);
                    b
                }
                PgCell::TextArray(items) => {
                    if items.is_empty() {
                        let mut b = Vec::with_capacity(12);
                        b.extend_from_slice(&0_i32.to_be_bytes()); // ndim = 0
                        b.extend_from_slice(&0_i32.to_be_bytes()); // has_null = 0
                        b.extend_from_slice(&OID_TEXT.to_be_bytes());
                        b
                    } else {
                        let mut b = Vec::new();
                        b.extend_from_slice(&1_i32.to_be_bytes()); // ndim = 1
                        b.extend_from_slice(&0_i32.to_be_bytes()); // has_null = 0
                        b.extend_from_slice(&OID_TEXT.to_be_bytes());
                        b.extend_from_slice(&(items.len() as i32).to_be_bytes());
                        b.extend_from_slice(&1_i32.to_be_bytes()); // lower_bound = 1
                        for item in items {
                            let raw = item.as_bytes();
                            b.extend_from_slice(&(raw.len() as i32).to_be_bytes());
                            b.extend_from_slice(raw);
                        }
                        b
                    }
                }
            }
        } else {
            match cell {
                PgCell::Bool(v) => (if *v { "t" } else { "f" }).as_bytes().to_vec(),
                PgCell::Int2(v) => v.to_string().into_bytes(),
                PgCell::Int8(v) => v.to_string().into_bytes(),
                PgCell::Float8(v) => v.to_string().into_bytes(),
                PgCell::UuidNil => b"00000000-0000-0000-0000-000000000000".to_vec(),
                PgCell::Text(s) => s.as_bytes().to_vec(),
                PgCell::Jsonb(val) => serde_json::to_vec(val).unwrap(),
                PgCell::TextArray(items) => format!("{{{}}}", items.join(",")).into_bytes(),
            }
        };
        p.extend_from_slice(&(bytes.len() as i32).to_be_bytes());
        p.extend_from_slice(&bytes);
    }
    pg_msg(b'D', &p)
}

fn read_cstr(buf: &[u8], pos: &mut usize) -> String {
    let start = *pos;
    while *pos < buf.len() && buf[*pos] != 0 {
        *pos += 1;
    }
    let s = String::from_utf8_lossy(&buf[start..*pos]).into_owned();
    if *pos < buf.len() {
        *pos += 1;
    }
    s
}

struct BoundPortal {
    kind: SqlKind,
    params: Vec<Option<Vec<u8>>>,
    result_formats: Vec<i16>,
}

async fn serve_pg_connection(
    mut socket: TcpStream,
    state: &Arc<MockPgState>,
) -> std::io::Result<()> {
    // 1. Startup / optional SSLRequest
    loop {
        let len = socket.read_i32().await? as usize;
        let code = socket.read_i32().await?;
        let rem = len.saturating_sub(8);
        let mut rest = vec![0_u8; rem];
        if rem > 0 {
            socket.read_exact(&mut rest).await?;
        }
        if code == 80_877_103 {
            socket.write_all(b"N").await?;
            continue;
        }
        break;
    }

    let mut hello = Vec::new();
    hello.extend_from_slice(&pg_msg(b'R', &0_i32.to_be_bytes()));
    let mut param_status = Vec::new();
    param_status.extend_from_slice(b"client_encoding\0UTF8\0");
    hello.extend_from_slice(&pg_msg(b'S', &param_status));
    let mut key_data = Vec::new();
    key_data.extend_from_slice(&1_i32.to_be_bytes());
    key_data.extend_from_slice(&2_i32.to_be_bytes());
    hello.extend_from_slice(&pg_msg(b'K', &key_data));
    hello.extend_from_slice(&pg_ready(b'I'));
    socket.write_all(&hello).await?;

    let mut statements: HashMap<String, SqlKind> = HashMap::new();
    let mut portals: HashMap<String, BoundPortal> = HashMap::new();
    let mut in_tx = false;

    loop {
        let mut tag_buf = [0_u8; 1];
        if socket.read_exact(&mut tag_buf).await.is_err() {
            return Ok(());
        }
        let tag = tag_buf[0];
        let len = socket.read_i32().await? as usize;
        let body_len = len.saturating_sub(4);
        let mut body = vec![0_u8; body_len];
        if body_len > 0 {
            socket.read_exact(&mut body).await?;
        }

        match tag {
            b'X' => return Ok(()),
            b'Q' => {
                let mut pos = 0;
                let sql = read_cstr(&body, &mut pos);
                let upper = sql.trim().to_ascii_uppercase();
                if upper.starts_with("BEGIN") {
                    in_tx = true;
                } else if upper.starts_with("COMMIT") || upper.starts_with("ROLLBACK") {
                    in_tx = false;
                }
                let mut resp = pg_cmd_complete("OK");
                resp.extend_from_slice(&pg_ready(if in_tx { b'T' } else { b'I' }));
                socket.write_all(&resp).await?;
            }
            b'P' => {
                let mut pos = 0;
                let stmt_name = read_cstr(&body, &mut pos);
                let sql = read_cstr(&body, &mut pos);
                statements.insert(stmt_name, classify_sql(&sql));
                socket.write_all(&pg_msg(b'1', &[])).await?;
            }
            b'D' => {
                let kind_byte = body.first().copied().unwrap_or(b'S');
                let mut pos = 1;
                let name = read_cstr(&body, &mut pos);
                if kind_byte == b'S' {
                    let kind = statements.get(&name).copied().unwrap_or(SqlKind::OtherExec);
                    let mut resp = pg_param_desc(&param_oids_for(kind));
                    resp.extend_from_slice(&pg_row_desc(&result_cols_for(kind), &[]));
                    socket.write_all(&resp).await?;
                } else if let Some(portal) = portals.get(&name) {
                    let resp = pg_row_desc(&result_cols_for(portal.kind), &portal.result_formats);
                    socket.write_all(&resp).await?;
                } else {
                    socket.write_all(&pg_msg(b'n', &[])).await?;
                }
            }
            b'B' => {
                let mut pos = 0;
                let portal_name = read_cstr(&body, &mut pos);
                let stmt_name = read_cstr(&body, &mut pos);
                let kind = statements
                    .get(&stmt_name)
                    .copied()
                    .unwrap_or(SqlKind::OtherExec);
                let num_param_fmts = i16::from_be_bytes([body[pos], body[pos + 1]]) as usize;
                pos += 2 + num_param_fmts * 2;
                let num_params = i16::from_be_bytes([body[pos], body[pos + 1]]) as usize;
                pos += 2;
                let mut params = Vec::with_capacity(num_params);
                for _ in 0..num_params {
                    let plen = i32::from_be_bytes([
                        body[pos],
                        body[pos + 1],
                        body[pos + 2],
                        body[pos + 3],
                    ]);
                    pos += 4;
                    if plen < 0 {
                        params.push(None);
                    } else {
                        let plen = plen as usize;
                        params.push(Some(body[pos..pos + plen].to_vec()));
                        pos += plen;
                    }
                }
                let num_res_fmts = i16::from_be_bytes([body[pos], body[pos + 1]]) as usize;
                pos += 2;
                let mut result_formats = Vec::with_capacity(num_res_fmts);
                for _ in 0..num_res_fmts {
                    result_formats.push(i16::from_be_bytes([body[pos], body[pos + 1]]));
                    pos += 2;
                }
                portals.insert(
                    portal_name,
                    BoundPortal {
                        kind,
                        params,
                        result_formats,
                    },
                );
                socket.write_all(&pg_msg(b'2', &[])).await?;
            }
            b'E' => {
                let mut pos = 0;
                let portal_name = read_cstr(&body, &mut pos);
                let mut resp = Vec::new();
                if let Some(portal) = portals.get(&portal_name) {
                    let fmts = &portal.result_formats;
                    match portal.kind {
                        SqlKind::SlotLookup => {
                            resp.extend_from_slice(&encode_data_row(
                                &[PgCell::Text("supabase_realtime_mock".into())],
                                fmts,
                            ));
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        SqlKind::HasApplyRls => {
                            resp.extend_from_slice(&encode_data_row(&[PgCell::Bool(true)], fmts));
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        SqlKind::BroadcastCursor => {
                            resp.extend_from_slice(&encode_data_row(
                                &[PgCell::Float8(0.0), PgCell::UuidNil],
                                fmts,
                            ));
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        SqlKind::BroadcastPoll => {
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 0"));
                        }
                        SqlKind::HasPersistedShapes => {
                            let has = state.has_persisted_shapes.load(Ordering::Acquire);
                            resp.extend_from_slice(&encode_data_row(&[PgCell::Bool(has)], fmts));
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        SqlKind::LoadPublication => {
                            resp.extend_from_slice(&encode_data_row(
                                &[
                                    PgCell::Bool(true),
                                    PgCell::Bool(true),
                                    PgCell::Bool(true),
                                    PgCell::Text("public\u{1}tasks".into()),
                                ],
                                fmts,
                            ));
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        SqlKind::InsertSubscription => {
                            if let Some(Some(raw_id)) = portal.params.get(3) {
                                let sub_id = String::from_utf8_lossy(raw_id).into_owned();
                                state.subscription_ids.lock().push(sub_id);
                            }
                            resp.extend_from_slice(&pg_cmd_complete("INSERT 0 1"));
                        }
                        SqlKind::DeleteSubscription => {
                            state.subscription_ids.lock().clear();
                            resp.extend_from_slice(&pg_cmd_complete("DELETE 1"));
                        }
                        SqlKind::DiscardSlot => {
                            state.discard_calls.fetch_add(1, Ordering::AcqRel);
                            let drained = state.wal_queue.lock().len() as i64;
                            state.wal_queue.lock().clear();
                            resp.extend_from_slice(&encode_data_row(
                                &[PgCell::Int8(drained)],
                                fmts,
                            ));
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        SqlKind::SingleListChanges => {
                            state.single_poll_calls.fetch_add(1, Ordering::AcqRel);
                            let subs = state.subscription_ids.lock().clone();
                            let items: Vec<QueuedSlotWal> =
                                state.wal_queue.lock().drain(..).collect();
                            let mut count = 0;
                            for item in items {
                                if !subs.is_empty() {
                                    if let Some(rls_wal) = item.applied_rls_wal {
                                        resp.extend_from_slice(&encode_data_row(
                                            &[
                                                PgCell::Jsonb(rls_wal),
                                                PgCell::TextArray(subs.clone()),
                                                PgCell::TextArray(Vec::new()),
                                            ],
                                            fmts,
                                        ));
                                        count += 1;
                                    }
                                }
                            }
                            resp.extend_from_slice(&pg_cmd_complete(&format!("SELECT {count}")));
                        }
                        SqlKind::DualListChanges => {
                            state.dual_poll_calls.fetch_add(1, Ordering::AcqRel);
                            let subs = state.subscription_ids.lock().clone();
                            let items: Vec<QueuedSlotWal> =
                                state.wal_queue.lock().drain(..).collect();
                            let mut count = 0;
                            for item in items {
                                if !subs.is_empty() {
                                    if let Some(rls_wal) = item.applied_rls_wal {
                                        resp.extend_from_slice(&encode_data_row(
                                            &[
                                                PgCell::Int2(0),
                                                PgCell::Jsonb(rls_wal),
                                                PgCell::TextArray(subs.clone()),
                                                PgCell::TextArray(Vec::new()),
                                            ],
                                            fmts,
                                        ));
                                        count += 1;
                                    }
                                }
                                resp.extend_from_slice(&encode_data_row(
                                    &[
                                        PgCell::Int2(1),
                                        PgCell::Jsonb(item.raw_wal),
                                        PgCell::TextArray(Vec::new()),
                                        PgCell::TextArray(Vec::new()),
                                    ],
                                    fmts,
                                ));
                                count += 1;
                            }
                            resp.extend_from_slice(&pg_cmd_complete(&format!("SELECT {count}")));
                        }
                        SqlKind::OtherExec => {
                            resp.extend_from_slice(&pg_cmd_complete("OK"));
                        }
                    }
                } else {
                    resp.extend_from_slice(&pg_cmd_complete("OK"));
                }
                socket.write_all(&resp).await?;
            }
            b'C' => {
                socket.write_all(&pg_msg(b'3', &[])).await?;
            }
            b'S' => {
                socket
                    .write_all(&pg_ready(if in_tx { b'T' } else { b'I' }))
                    .await?;
            }
            _ => {}
        }
    }
}

async fn spawn_gateway_with_cdc_and_shapes(
    store: Arc<dyn ShapeStreamStore>,
    config: ShapePersistenceConfig,
) -> (
    u16,
    Arc<ShapeStreamHub>,
    Arc<PostgresListenerManager>,
    tokio::task::JoinHandle<()>,
) {
    let registry = TenantRegistry::new(None);
    let hub = ChannelHub::new();
    let crdt_hub = CrdtRoomHub::new();
    let shape_hub =
        ShapeStreamHub::with_store_and_retention(store, config, ShapeRetentionConfig::default());
    let pg_manager = PostgresListenerManager::with_shape_hub(hub.clone(), shape_hub.clone());
    let state = AppState {
        registry,
        hub,
        pg_manager: pg_manager.clone(),
        crdt_hub,
        shape_hub: shape_hub.clone(),
        control_token: CONTROL_TOKEN.to_owned(),
    };
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind gateway");
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, create_router(state)).await;
    });
    (port, shape_hub, pg_manager, handle)
}

#[tokio::test]
async fn pgv3_wire_single_slot_dual_consumer_fans_out_to_phoenix_postgres_changes_and_shape_ws_without_ingest(
) {
    let pg_state = MockPgState::new(false);
    let (pg_port, pg_task) = spawn_mock_pg_server(pg_state.clone()).await;

    let store = MemoryShapeStreamStore::new();
    let (gw_port, shape_hub, pg_manager, gw_task) = spawn_gateway_with_cdc_and_shapes(
        store.clone(),
        ShapePersistenceConfig {
            debounce: Duration::from_millis(15),
            idle_evict_after: Duration::from_secs(30),
            ..ShapePersistenceConfig::default()
        },
    )
    .await;

    let http = reqwest::Client::new();
    let tenant_id = "cdc-dual-tenant";

    // 1. Register tenant pointing at our PGv3 wire server (fast 35ms poll interval)
    let reg_tenant = http
        .post(format!("http://127.0.0.1:{gw_port}/api/tenants"))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "id": tenant_id,
            "jwt_secret": TENANT_SECRET,
            "db_host": "127.0.0.1",
            "db_port": pg_port,
            "db_name": "postgres",
            "db_user": "postgres",
            "db_password": "",
            "publication": "supabase_realtime",
            "poll_interval_ms": 35
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_tenant.status(), 201);

    // 2. Register local-first shape `org1-tasks` (`where_eq: {"org_id": "org-1"}`)
    let reg_shape = http
        .post(format!(
            "http://127.0.0.1:{gw_port}/api/tenants/{tenant_id}/shapes"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "shape_key": "org1-tasks",
            "schema": "public",
            "table": "tasks",
            "where_eq": { "org_id": "org-1" },
            "columns": ["id", "title", "meta", "org_id"],
            "max_buffer": 64
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_shape.status(), 201);
    pg_state.has_persisted_shapes.store(true, Ordering::Release);

    // 3. Connect BOTH:
    //    (a) Phoenix `/socket/websocket` subscribed to `postgres_changes`
    //    (b) Local-first Shape WebSocket `/realtime/v1/shapes/{tenant}/org1-tasks`
    let service_jwt = hs256_jwt("service_role", "svc");
    let phx_url =
        format!("ws://127.0.0.1:{gw_port}/socket/websocket?apikey={service_jwt}&ref={tenant_id}");
    let (mut phx_ws, _) = connect_async(&phx_url).await.expect("phoenix ws connect");
    phx_ws
        .send(WsMessage::Text(
            r#"["1","1","realtime:public:tasks","phx_join",{"config":{"postgres_changes":[{"id":"sub-tasks","event":"*","schema":"public","table":"tasks"}]}}]"#
                .into(),
        ))
        .await
        .unwrap();
    // Wait for `phx_reply` ok (+ initial `presence_state`)
    let mut joined_ok = false;
    for _ in 0..3 {
        let frame = tokio::time::timeout(Duration::from_secs(2), phx_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let parsed: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        if parsed[3] == "phx_reply" {
            assert_eq!(parsed[4]["status"], "ok");
            joined_ok = true;
            break;
        }
    }
    assert!(joined_ok, "Phoenix postgres_changes join must succeed");

    let user_jwt = hs256_jwt("authenticated", "local-first-client");
    let shape_ws_url = format!(
        "ws://127.0.0.1:{gw_port}/realtime/v1/shapes/{tenant_id}/org1-tasks?apikey={user_jwt}&offset=0"
    );
    let (mut shape_ws, _) = connect_async(&shape_ws_url)
        .await
        .expect("shape ws connect");
    let init_frame: Value = serde_json::from_str(
        tokio::time::timeout(Duration::from_secs(2), shape_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(init_frame["event"], "shape_up_to_date");
    assert_eq!(init_frame["offset"], 0);

    // 4. Queue authentic `wal2json` v2 WAL mutations WITHOUT ever calling `/ingest`!
    //    (1) INSERT id=1 (org-1, with jsonb + secret) -> delivered to BOTH Phoenix WS & Shape WS
    pg_state.push_wal(
        json!({
            "action": "I",
            "timestamp": "2026-12-19 15:00:00.100000+00",
            "schema": "public",
            "table": "tasks",
            "columns": [
                {"name": "id", "type": "integer", "typeoid": 23, "value": 1},
                {"name": "title", "type": "text", "typeoid": 25, "value": "Draft Spec"},
                {"name": "meta", "type": "jsonb", "typeoid": 3802, "value": "{\"priority\":\"p0\"}"},
                {"name": "org_id", "type": "text", "typeoid": 25, "value": "org-1"},
                {"name": "secret", "type": "text", "typeoid": 25, "value": "never-expose"}
            ],
            "pk": [{"name": "id", "type": "integer"}]
        }),
        Some(json!({
            "schema": "public",
            "table": "tasks",
            "type": "INSERT",
            "commit_timestamp": "2026-12-19T15:00:00.100Z",
            "columns": [{"name": "id", "type": "int4"}, {"name": "title", "type": "text"}],
            "record": {"id": 1, "title": "Draft Spec"}
        })),
    );
    //    (2) INSERT id=2 (org-2) -> filtered out of `org1-tasks`
    pg_state.push_wal(
        json!({
            "action": "I",
            "schema": "public",
            "table": "tasks",
            "columns": [
                {"name": "id", "type": "integer", "value": 2},
                {"name": "title", "type": "text", "value": "Org2 Private"},
                {"name": "meta", "type": "jsonb", "typeoid": 3802, "value": "{}"},
                {"name": "org_id", "type": "text", "value": "org-2"}
            ],
            "pk": [{"name": "id", "type": "integer"}]
        }),
        None,
    );
    //    (3) UPDATE id=1 in-filter -> `op = "update"`
    pg_state.push_wal(
        json!({
            "action": "U",
            "schema": "public",
            "table": "tasks",
            "columns": [
                {"name": "id", "type": "integer", "value": 1},
                {"name": "title", "type": "text", "value": "Approved Spec"},
                {"name": "meta", "type": "jsonb", "typeoid": 3802, "value": "{\"priority\":\"p1\"}"},
                {"name": "org_id", "type": "text", "value": "org-1"},
                {"name": "secret", "type": "text", "value": "still-hidden"}
            ],
            "identity": [{"name": "id", "type": "integer", "value": 1}],
            "pk": [{"name": "id", "type": "integer"}]
        }),
        None,
    );
    //    (4) UPDATE id=1 moving org_id from org-1 -> org-2 -> synthetic `op = "delete"` eviction!
    pg_state.push_wal(
        json!({
            "action": "U",
            "schema": "public",
            "table": "tasks",
            "columns": [
                {"name": "id", "type": "integer", "value": 1},
                {"name": "title", "type": "text", "value": "Moved Org"},
                {"name": "org_id", "type": "text", "value": "org-2"}
            ],
            "identity": [{"name": "id", "type": "integer", "value": 1}],
            "pk": [{"name": "id", "type": "integer"}]
        }),
        None,
    );
    //    (5) INSERT id=3 (org-1), DELETE id=2 (org-2 REPLICA IDENTITY DEFAULT -> ignored),
    //        DELETE id=3 (org-1 REPLICA IDENTITY DEFAULT -> delivered!)
    pg_state.push_wal(
        json!({
            "action": "I",
            "schema": "public",
            "table": "tasks",
            "columns": [
                {"name": "id", "type": "integer", "value": 3},
                {"name": "title", "type": "text", "value": "Ephemeral"},
                {"name": "meta", "type": "jsonb", "typeoid": 3802, "value": "{\"ok\":true}"},
                {"name": "org_id", "type": "text", "value": "org-1"}
            ],
            "pk": [{"name": "id", "type": "integer"}]
        }),
        None,
    );
    pg_state.push_wal(
        json!({
            "action": "D",
            "schema": "public",
            "table": "tasks",
            "identity": [{"name": "id", "type": "integer", "value": 2}],
            "pk": [{"name": "id", "type": "integer"}]
        }),
        None,
    );
    pg_state.push_wal(
        json!({
            "action": "D",
            "schema": "public",
            "table": "tasks",
            "identity": [{"name": "id", "type": "integer", "value": 3}],
            "pk": [{"name": "id", "type": "integer"}]
        }),
        None,
    );

    // 5. Assert Phoenix `postgres_changes` WebSocket receives its RLS-filtered INSERT frame
    let mut got_phx_cdc = false;
    for _ in 0..4 {
        let frame = tokio::time::timeout(Duration::from_secs(3), phx_ws.next())
            .await
            .expect("phoenix cdc timeout")
            .unwrap()
            .unwrap();
        let parsed: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        if parsed[3] == "postgres_changes" {
            assert_eq!(parsed[4]["data"]["type"], "INSERT");
            assert_eq!(parsed[4]["data"]["record"]["title"], "Draft Spec");
            assert_eq!(parsed[4]["ids"], json!(["sub-tasks"]));
            got_phx_cdc = true;
            break;
        }
    }
    assert!(got_phx_cdc);

    // 6. Assert Shape WebSocket receives the exact 5 projected local-first events in order!
    let mut live_shape_events = Vec::new();
    for _ in 0..5 {
        let frame = tokio::time::timeout(Duration::from_secs(3), shape_ws.next())
            .await
            .expect("shape ws live cdc frame timeout")
            .unwrap()
            .unwrap();
        let parsed: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        assert_eq!(parsed["event"], "shape_change");
        live_shape_events.push(parsed["change"].clone());
    }

    let ops_and_keys: Vec<(u64, &str, &str)> = live_shape_events
        .iter()
        .map(|e| {
            (
                e["offset"].as_u64().unwrap(),
                e["op"].as_str().unwrap(),
                e["key"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        ops_and_keys,
        vec![
            (1, "insert", "1"),
            (2, "update", "1"),
            (3, "delete", "1"),
            (4, "insert", "3"),
            (5, "delete", "3"),
        ]
    );
    assert_eq!(
        live_shape_events[0]["record"]["meta"],
        json!({"priority": "p0"})
    );
    assert!(live_shape_events[0]["record"].get("secret").is_none());
    assert!(live_shape_events[1]["record"].get("secret").is_none());

    // 7. Verify HTTP `/pull` & `/metrics` & `/healthcheck` + persistence
    shape_hub.flush_all().await;
    let pull: Value = http
        .get(format!(
            "http://127.0.0.1:{gw_port}/api/tenants/{tenant_id}/shapes/org1-tasks/pull?offset=0"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pull["next_offset"], 5);
    assert_eq!(pull["changes"].as_array().unwrap().len(), 5);
    assert!(pg_state.dual_poll_calls.load(Ordering::Acquire) >= 1);
    assert_eq!(pg_state.discard_calls.load(Ordering::Acquire), 0);

    let health: Value = http
        .get(format!("http://127.0.0.1:{gw_port}/healthcheck"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["shape_cdc_events_total"], 5);

    let metrics_txt = http
        .get(format!("http://127.0.0.1:{gw_port}/metrics"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(metrics_txt.contains("supacloud_realtime_shape_cdc_events_total 5"));

    let _ = phx_ws.close(None).await;
    let _ = shape_ws.close(None).await;
    pg_manager.stop_listener(tenant_id);
    gw_task.abort();
    pg_task.abort();
}

#[tokio::test]
async fn pgv3_wire_scale_to_zero_never_discards_shape_wal_wakes_on_pull_and_recovers_cold_start_deletes(
) {
    let pg_state = MockPgState::new(false);
    let (pg_port, pg_task) = spawn_mock_pg_server(pg_state.clone()).await;

    let store = MemoryShapeStreamStore::new();
    let fast_cfg = ShapePersistenceConfig {
        debounce: Duration::from_millis(15),
        idle_evict_after: Duration::from_millis(60),
        ..ShapePersistenceConfig::default()
    };
    let (gw_port1, shape_hub1, pg_manager1, gw_task1) =
        spawn_gateway_with_cdc_and_shapes(store.clone(), fast_cfg).await;

    let http = reqwest::Client::new();
    let tenant_id = "cdc-s2z-tenant";

    http.post(format!("http://127.0.0.1:{gw_port1}/api/tenants"))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "id": tenant_id,
            "jwt_secret": TENANT_SECRET,
            "db_host": "127.0.0.1",
            "db_port": pg_port,
            "db_name": "postgres",
            "db_user": "postgres",
            "db_password": "",
            "publication": "supabase_realtime",
            "poll_interval_ms": 40
        }))
        .send()
        .await
        .unwrap();

    http.post(format!(
        "http://127.0.0.1:{gw_port1}/api/tenants/{tenant_id}/shapes"
    ))
    .bearer_auth(CONTROL_TOKEN)
    .json(&json!({
        "shape_key": "org1-tasks",
        "schema": "public",
        "table": "tasks",
        "where_eq": { "org_id": "org-1" },
        "columns": ["id", "title", "org_id"],
        "max_buffer": 64
    }))
    .send()
    .await
    .unwrap();
    pg_state.has_persisted_shapes.store(true, Ordering::Release);

    // Push row 401 while 0 WebSockets are connected, then wait > 2.2s so BOTH:
    // - `ShapeStreamHub` evicts `org1-tasks` from RAM (`stream_count() == 0`), AND
    // - `PostgresListenerManager` parks into `IdleStandby` (`active_connections == 0`)
    //   AFTER draining row 401 into `ShapeStreamHub` (with `discard_calls == 0`!).
    pg_state.push_wal(
        json!({
            "action": "I",
            "schema": "public",
            "table": "tasks",
            "columns": [
                {"name": "id", "type": "integer", "value": 401},
                {"name": "title", "type": "text", "value": "Before Standby"},
                {"name": "org_id", "type": "text", "value": "org-1"}
            ],
            "pk": [{"name": "id", "type": "integer"}]
        }),
        None,
    );

    let standby_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if pg_state.active_connections.load(Ordering::Acquire) == 0
            && shape_hub1.stream_count() == 0
            && pg_state.wal_queue.lock().is_empty()
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < standby_deadline,
            "listener and shape_hub should both reach Scale-to-Zero standby"
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert_eq!(
        pg_state.discard_calls.load(Ordering::Acquire),
        0,
        "DISCARD_SLOT_SQL must never be run when a tenant has registered shapes"
    );

    // Now while completely scaled to zero (`0` PG sockets, `0` RAM shape slots),
    // queue an offline WAL INSERT `id = 402` and immediately call HTTP `/pull?offset=0`!
    pg_state.push_wal(
        json!({
            "action": "I",
            "schema": "public",
            "table": "tasks",
            "columns": [
                {"name": "id", "type": "integer", "value": 402},
                {"name": "title", "type": "text", "value": "Written While Asleep"},
                {"name": "org_id", "type": "text", "value": "org-1"}
            ],
            "pk": [{"name": "id", "type": "integer"}]
        }),
        None,
    );

    let pull1: Value = http
        .get(format!(
            "http://127.0.0.1:{gw_port1}/api/tenants/{tenant_id}/shapes/org1-tasks/pull?offset=0"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        pull1["next_offset"], 2,
        "sync_if_ready must wake IdleStandby poller and drain offline WAL before returning /pull"
    );
    assert_eq!(pull1["changes"][0]["key"], "401");
    assert_eq!(pull1["changes"][1]["key"], "402");

    shape_hub1.flush_all().await;
    pg_manager1.stop_listener(tenant_id);
    gw_task1.abort();
    let shutdown_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while pg_state.active_connections.load(Ordering::Acquire) != 0 {
        assert!(
            tokio::time::Instant::now() < shutdown_deadline,
            "gateway #1 listener should close its mock Postgres connection before restart"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Simulate complete gateway process restart (Gateway #2 starts cold with 0 in-memory shapes)
    let (gw_port2, shape_hub2, pg_manager2, gw_task2) =
        spawn_gateway_with_cdc_and_shapes(store.clone(), fast_cfg).await;
    assert_eq!(shape_hub2.stream_count(), 0);
    let poll_baseline = pg_state.dual_poll_calls.load(Ordering::Acquire)
        + pg_state.single_poll_calls.load(Ordering::Acquire);

    http.post(format!("http://127.0.0.1:{gw_port2}/api/tenants"))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "id": tenant_id,
            "jwt_secret": TENANT_SECRET,
            "db_host": "127.0.0.1",
            "db_port": pg_port,
            "db_name": "postgres",
            "db_user": "postgres",
            "db_password": "",
            "publication": "supabase_realtime",
            "poll_interval_ms": 40
        }))
        .send()
        .await
        .unwrap();

    // Wait for cold-start gateway #2 to connect, adopt the slot, and finish its
    // initial poll cycle so the delete pull below exercises the live wake path.
    let ready_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let poll_calls = pg_state.dual_poll_calls.load(Ordering::Acquire)
            + pg_state.single_poll_calls.load(Ordering::Acquire);
        if pg_state.active_connections.load(Ordering::Acquire) > 0 && poll_calls > poll_baseline {
            break;
        }
        assert!(
            tokio::time::Instant::now() < ready_deadline,
            "gateway #2 listener should connect and complete its first poll cycle"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Queue REPLICA IDENTITY DEFAULT delete of unmatched `id = 999` + matched `id = 402`
    pg_state.push_wal(
        json!({
            "action": "D",
            "schema": "public",
            "table": "tasks",
            "identity": [{"name": "id", "type": "integer", "value": 999}],
            "pk": [{"name": "id", "type": "integer"}]
        }),
        None,
    );
    pg_state.push_wal(
        json!({
            "action": "D",
            "schema": "public",
            "table": "tasks",
            "identity": [{"name": "id", "type": "integer", "value": 402}],
            "pk": [{"name": "id", "type": "integer"}]
        }),
        None,
    );

    let pull2: Value = http
        .get(format!(
            "http://127.0.0.1:{gw_port2}/api/tenants/{tenant_id}/shapes/org1-tasks/pull?offset=2"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pull2["next_offset"], 3);
    assert_eq!(pull2["changes"].as_array().unwrap().len(), 1);
    assert_eq!(pull2["changes"][0]["op"], "delete");
    assert_eq!(pull2["changes"][0]["key"], "402");

    pg_manager2.stop_listener(tenant_id);
    gw_task2.abort();
    pg_task.abort();
}

// ---------------------------------------------------------------------------
// Real PostgreSQL + wal2json + Pinned 2.150.0 Schema Black-Box E2E
// ---------------------------------------------------------------------------

struct RealLogicalPostgres {
    data_dir: PathBuf,
    bin_dir: PathBuf,
    port: u16,
}

impl RealLogicalPostgres {
    fn start() -> Option<Self> {
        let bin_dir = match std::env::var("POSTGRES_BIN") {
            Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
            _ => discover_postgres_bin()?,
        };
        for bin in ["initdb", "pg_ctl", "psql"] {
            if !bin_dir.join(bin).is_file() {
                return None;
            }
        }
        static START_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = START_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        let base = if Path::new("/tmp").is_dir() {
            PathBuf::from("/tmp")
        } else {
            std::env::temp_dir()
        };
        static SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let data_dir = base.join(format!(
            "sc-shape-cdc-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&data_dir).ok()?;

        let init = Command::new(bin_dir.join("initdb"))
            .args([
                "-D",
                data_dir.to_str()?,
                "--username=postgres",
                "--auth=trust",
                "--no-sync",
            ])
            .output()
            .ok()?;
        if !init.status.success() {
            let _ = std::fs::remove_dir_all(&data_dir);
            return None;
        }

        let listener = StdTcpListener::bind(("127.0.0.1", 0)).ok()?;
        let port = listener.local_addr().ok()?.port();
        drop(listener);

        let started = Command::new(bin_dir.join("pg_ctl"))
            .args([
                "-D",
                data_dir.to_str()?,
                "-l",
                data_dir.join("server.log").to_str()?,
                "-w",
                "start",
                "-o",
                &format!(
                    "-k {} -p {port} -c listen_addresses=127.0.0.1 -c timezone=UTC \
                     -c wal_level=logical -c max_replication_slots=8 -c max_wal_senders=8",
                    data_dir.display()
                ),
            ])
            .output()
            .ok()?;
        if !started.status.success() {
            let _ = std::fs::remove_dir_all(&data_dir);
            return None;
        }

        let pg = Self {
            data_dir,
            bin_dir,
            port,
        };
        let _ = pg.try_psql("ALTER SYSTEM SET output_plugin_libraries = 'wal2json'");
        let _ = pg.try_psql("SELECT pg_reload_conf()");
        if pg
            .try_psql("SELECT pg_create_logical_replication_slot('w2j_probe', 'wal2json')")
            .is_err()
        {
            return None;
        }
        pg.psql("SELECT pg_drop_replication_slot('w2j_probe')");
        Some(pg)
    }

    fn try_psql(&self, sql: &str) -> Result<String, String> {
        let out = Command::new(self.bin_dir.join("psql"))
            .args([
                "-h",
                "127.0.0.1",
                "-p",
                &self.port.to_string(),
                "-U",
                "postgres",
                "-d",
                "postgres",
                "-qAt",
                "-v",
                "ON_ERROR_STOP=1",
                "-c",
                sql,
            ])
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_owned());
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
    }

    fn psql(&self, sql: &str) -> String {
        self.try_psql(sql)
            .unwrap_or_else(|err| panic!("psql failed ({sql}): {err}"))
    }

    fn psql_file(&self, path: &Path) {
        let out = Command::new(self.bin_dir.join("psql"))
            .args([
                "-h",
                "127.0.0.1",
                "-p",
                &self.port.to_string(),
                "-U",
                "postgres",
                "-d",
                "postgres",
                "-v",
                "ON_ERROR_STOP=1",
                "-f",
                path.to_str().unwrap(),
            ])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "psql file {} failed: {}",
            path.display(),
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn install_realtime_schema_and_tasks_table(&self) {
        self.psql(
            "DO $$ BEGIN
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN
                 CREATE ROLE supabase_admin NOLOGIN;
               END IF;
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_realtime_admin') THEN
                 CREATE ROLE supabase_realtime_admin NOLOGIN;
               END IF;
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
                 CREATE ROLE anon NOLOGIN NOINHERIT;
               END IF;
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
                 CREATE ROLE authenticated NOLOGIN NOINHERIT;
               END IF;
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
                 CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
               END IF;
             END $$;
             GRANT supabase_realtime_admin TO supabase_admin WITH INHERIT TRUE, SET TRUE;
             GRANT anon, authenticated, service_role TO supabase_admin WITH INHERIT FALSE, SET TRUE;
             GRANT supabase_admin, supabase_realtime_admin, anon, authenticated, service_role TO postgres",
        );
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/management-api/src/db/realtime-tenant-schema/2.150.0");
        let order = std::fs::read_to_string(root.join("order.txt")).unwrap();
        for relative in order.lines().map(str::trim).filter(|l| !l.is_empty()) {
            self.psql_file(&root.join(relative));
        }
        self.psql(
            "CREATE TABLE public.tasks (
               id serial PRIMARY KEY,
               title text NOT NULL,
               org_id text NOT NULL,
               meta jsonb NOT NULL DEFAULT '{}'::jsonb,
               secret text NOT NULL DEFAULT ''
             );
             GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
             GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
             CREATE PUBLICATION supabase_realtime FOR TABLE public.tasks;",
        );
    }
}

impl Drop for RealLogicalPostgres {
    fn drop(&mut self) {
        let _ = Command::new(self.bin_dir.join("pg_ctl"))
            .args([
                "-D",
                self.data_dir.to_str().unwrap_or_default(),
                "-m",
                "immediate",
                "stop",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

fn discover_postgres_bin() -> Option<PathBuf> {
    if let Ok(output) = Command::new("pg_config").arg("--bindir").output() {
        if output.status.success() {
            let dir = PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
            if dir.join("initdb").is_file() {
                return Some(dir);
            }
        }
    }
    for prefix in ["/usr/lib/postgresql", "/opt/homebrew/opt"] {
        let Ok(entries) = std::fs::read_dir(prefix) else {
            continue;
        };
        for entry in entries.flatten() {
            let candidate = entry.path().join("bin");
            if candidate.join("initdb").is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[tokio::test]
async fn real_postgres_wal2json_cdc_automatically_streams_insert_update_and_delete_to_shapes_and_persists(
) {
    let Some(pg) = RealLogicalPostgres::start() else {
        eprintln!(
            "skipping real PostgreSQL + wal2json Shape CDC test: no local PostgreSQL/wal2json"
        );
        return;
    };
    pg.install_realtime_schema_and_tasks_table();

    let gw_listener = StdTcpListener::bind(("127.0.0.1", 0)).unwrap();
    let gw_port = gw_listener.local_addr().unwrap().port();
    drop(gw_listener);

    let mut gw_child = Command::new(env!("CARGO_BIN_EXE_supacloud-realtime-gateway"))
        .env("REALTIME_BIND_HOST", "127.0.0.1")
        .env("REALTIME_PORT", gw_port.to_string())
        .env("REALTIME_CONTROL_TOKEN", CONTROL_TOKEN)
        .env("REALTIME_SHAPE_DEBOUNCE_MS", "15")
        .env("RUST_LOG", "error")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn supacloud-realtime-gateway");

    let http = reqwest::Client::new();
    let ready_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        if let Ok(resp) = http
            .get(format!("http://127.0.0.1:{gw_port}/healthcheck"))
            .send()
            .await
        {
            if resp.status() == 200 {
                break;
            }
        }
        assert!(tokio::time::Instant::now() < ready_deadline);
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    let tenant_id = "real-pg-cdc-shapes";
    let reg = http
        .post(format!("http://127.0.0.1:{gw_port}/api/tenants"))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "id": tenant_id,
            "jwt_secret": TENANT_SECRET,
            "db_host": "127.0.0.1",
            "db_port": pg.port,
            "db_name": "postgres",
            "db_user": "postgres",
            "db_password": "",
            "publication": "supabase_realtime",
            "poll_interval_ms": 40
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg.status(), 201);

    // Wait for the wal2json replication slot to exist
    let slot_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let slot = pg.psql(
            "SELECT coalesce((SELECT slot_name FROM pg_replication_slots WHERE plugin = 'wal2json' LIMIT 1), '')",
        );
        if !slot.is_empty() {
            break;
        }
        assert!(tokio::time::Instant::now() < slot_deadline);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Register local-first shape `org1-tasks`
    let reg_shape = http
        .post(format!(
            "http://127.0.0.1:{gw_port}/api/tenants/{tenant_id}/shapes"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "shape_key": "org1-tasks",
            "schema": "public",
            "table": "tasks",
            "where_eq": { "org_id": "org-1" },
            "columns": ["id", "title", "meta", "org_id"],
            "max_buffer": 64
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_shape.status(), 201);

    let jwt = hs256_jwt("authenticated", "real-pg-user");
    let ws_url = format!(
        "ws://127.0.0.1:{gw_port}/realtime/v1/shapes/{tenant_id}/org1-tasks?apikey={jwt}&offset=0"
    );
    let (mut ws, _) = connect_async(&ws_url).await.unwrap();
    let first: Value = serde_json::from_str(
        tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(first["event"], "shape_up_to_date");

    // Execute real PostgreSQL DML directly (zero `/ingest` calls!)
    pg.psql(
        "INSERT INTO public.tasks (title, org_id, meta, secret) VALUES
           ('Real Task 1', 'org-1', '{\"tag\":\"v1\"}'::jsonb, 'hide-1'),
           ('Other Org', 'org-2', '{}'::jsonb, 'hide-2');",
    );
    pg.psql("UPDATE public.tasks SET title = 'Real Task 1 Updated' WHERE title = 'Real Task 1';");
    pg.psql("DELETE FROM public.tasks WHERE org_id = 'org-2';");
    pg.psql("DELETE FROM public.tasks WHERE org_id = 'org-1';");

    let mut received = Vec::new();
    for _ in 0..3 {
        let frame = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let parsed: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        assert_eq!(parsed["event"], "shape_change");
        received.push(parsed["change"].clone());
    }
    assert_eq!(received[0]["op"], "insert");
    assert_eq!(received[0]["record"]["title"], "Real Task 1");
    assert_eq!(received[0]["record"]["meta"], json!({"tag": "v1"}));
    assert!(received[0]["record"].get("secret").is_none());
    assert_eq!(received[1]["op"], "update");
    assert_eq!(received[1]["record"]["title"], "Real Task 1 Updated");
    assert_eq!(received[2]["op"], "delete");

    tokio::time::sleep(Duration::from_millis(80)).await;
    let persisted_count =
        pg.psql("SELECT count(*) FROM realtime.shape_stream_events WHERE shape_key = 'org1-tasks'");
    assert_eq!(persisted_count, "3");

    let _ = ws.close(None).await;
    let _ = gw_child.kill();
    let _ = gw_child.wait();
}
