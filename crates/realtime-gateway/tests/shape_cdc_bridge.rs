//! End-to-end integration tests for the automatic Postgres CDC (`pgoutput` v1)
//! -> `ShapeStreamHub` & `table_invalidated` Broadcast single-slot dual-consumer bridge.
//!
//! Covers:
//! 1. Live PGv3 TCP wire-protocol `replication=database` `CopyBoth` `pgoutput` v1 stream
//!    simultaneously delivering `INSERT` / `UPDATE` / out-of-filter synthetic `DELETE` /
//!    `REPLICA IDENTITY DEFAULT` `DELETE` to BOTH Phoenix `realtime:invalidation:{schema}:{table}`
//!    Broadcast subscribers (row-free `table_invalidated` ticks with `lsn`) and
//!    `/realtime/v1/shapes/{tenant}/{shape}` local-first Shape WebSocket + HTTP `/pull`
//!    consumers with **zero** `/ingest` calls and **zero** idle SQL polling.
//! 2. Scale-to-Zero standby preservation (`sync_if_ready` wakes & drains offline WAL via
//!    `pgoutput` on HTTP `/pull`, and cold-start gateway restart reconstructs `known_keys`
//!    for `DELETE` isolation).
//! 3. Full black-box `PostgreSQL (built-in pgoutput) + pinned 2.150.0 schema` cluster fixture
//!    (auto-discovered via `POSTGRES_BIN` / `pg_config`, matching `tests/cdc.rs`).

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use supacloud_realtime_gateway::{
    create_router, AppState, ChannelHub, CrdtRoomHub, MemoryShapeStreamStore,
    PostgresListenerManager, ShapePersistenceConfig, ShapeRetentionConfig, ShapeStreamHub,
    ShapeStreamStore, TenantRegistry,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;
use tokio_tungstenite::{connect_async, tungstenite::Message as WsMessage};

const CONTROL_TOKEN: &str = "cdc-shape-bridge-control-token";
const TENANT_SECRET: &str = "cdc-shape-bridge-jwt-secret-at-least-32-chars";

const OID_BOOL: i32 = 16;
const OID_INT4: i32 = 23;
const OID_TEXT: i32 = 25;
const OID_JSONB: i32 = 3802;

const PG_EPOCH_OFFSET_MICROS: i64 = 946_684_800_000_000;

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
// Embedded PGv3 Wire-Protocol `pgoutput` Replication Server
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum MockTaskOp {
    Insert {
        id: i32,
        title: &'static str,
        meta: &'static str,
        org_id: &'static str,
        secret: Option<&'static str>,
    },
    Update {
        id: i32,
        title: &'static str,
        meta: Option<&'static str>,
        org_id: &'static str,
        secret: Option<&'static str>,
    },
    Delete {
        id: i32,
    },
}

struct MockPgState {
    wal_queue: Mutex<VecDeque<MockTaskOp>>,
    wal_notify: Notify,
    current_lsn: AtomicU64,
    replication_sync_calls: AtomicUsize,
    sql_poll_calls: AtomicUsize,
    has_persisted_shapes: AtomicBool,
    active_connections: AtomicUsize,
    legacy_slot_lookups: AtomicUsize,
}

impl MockPgState {
    fn new(has_persisted_shapes: bool) -> Arc<Self> {
        Arc::new(Self {
            wal_queue: Mutex::new(VecDeque::new()),
            wal_notify: Notify::new(),
            current_lsn: AtomicU64::new(0x1000),
            replication_sync_calls: AtomicUsize::new(0),
            sql_poll_calls: AtomicUsize::new(0),
            has_persisted_shapes: AtomicBool::new(has_persisted_shapes),
            active_connections: AtomicUsize::new(0),
            legacy_slot_lookups: AtomicUsize::new(0),
        })
    }

    fn push_op(&self, op: MockTaskOp) {
        self.wal_queue.lock().push_back(op);
        self.wal_notify.notify_waiters();
    }
}

fn fmt_lsn(lsn: u64) -> String {
    format!("{:X}/{:X}", lsn >> 32, lsn & 0xFFFF_FFFF)
}

fn now_pg_micros() -> i64 {
    let us = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_micros()).ok())
        .unwrap_or(0);
    us.saturating_sub(PG_EPOCH_OFFSET_MICROS)
}

fn push_cstr(buf: &mut Vec<u8>, s: &str) {
    buf.extend_from_slice(s.as_bytes());
    buf.push(0);
}

fn encode_tuple_text(cells: &[Option<&str>]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(cells.len() as u16).to_be_bytes());
    for cell in cells {
        match cell {
            None => out.push(b'n'),
            Some(text) => {
                out.push(b't');
                out.extend_from_slice(&(text.len() as u32).to_be_bytes());
                out.extend_from_slice(text.as_bytes());
            }
        }
    }
    out
}

fn encode_xlog_data(lsn: u64, pg_us: i64, pgoutput_msg: &[u8]) -> Vec<u8> {
    let mut payload = Vec::with_capacity(25 + pgoutput_msg.len());
    payload.push(b'w');
    payload.extend_from_slice(&lsn.to_be_bytes());
    payload.extend_from_slice(&lsn.to_be_bytes());
    payload.extend_from_slice(&pg_us.to_be_bytes());
    payload.extend_from_slice(pgoutput_msg);
    pg_msg(b'd', &payload)
}

fn encode_keepalive(wal_end: u64, pg_us: i64, reply_requested: bool) -> Vec<u8> {
    let mut payload = Vec::with_capacity(18);
    payload.push(b'k');
    payload.extend_from_slice(&wal_end.to_be_bytes());
    payload.extend_from_slice(&pg_us.to_be_bytes());
    payload.push(u8::from(reply_requested));
    pg_msg(b'd', &payload)
}

fn encode_tasks_relation(rel_id: u32) -> Vec<u8> {
    let mut out = Vec::new();
    out.push(b'R');
    out.extend_from_slice(&rel_id.to_be_bytes());
    push_cstr(&mut out, "public");
    push_cstr(&mut out, "tasks");
    out.push(b'd'); // REPLICA IDENTITY DEFAULT
    let cols: &[(&str, u32, u8)] = &[
        ("id", OID_INT4 as u32, 1),
        ("title", OID_TEXT as u32, 0),
        ("meta", OID_JSONB as u32, 0),
        ("org_id", OID_TEXT as u32, 0),
        ("secret", OID_TEXT as u32, 0),
    ];
    out.extend_from_slice(&(cols.len() as u16).to_be_bytes());
    for (name, oid, flags) in cols {
        out.push(*flags);
        push_cstr(&mut out, name);
        out.extend_from_slice(&oid.to_be_bytes());
        out.extend_from_slice(&(-1_i32).to_be_bytes());
    }
    out
}

fn encode_task_tx_frames(
    op: &MockTaskOp,
    lsn: u64,
    xid: u32,
    sent_relations: &mut HashSet<u32>,
) -> Vec<u8> {
    const TASKS_REL_ID: u32 = 16_384;
    let pg_us = now_pg_micros();
    let mut out = Vec::new();

    let mut begin = Vec::with_capacity(21);
    begin.push(b'B');
    begin.extend_from_slice(&lsn.to_be_bytes());
    begin.extend_from_slice(&pg_us.to_be_bytes());
    begin.extend_from_slice(&xid.to_be_bytes());
    out.extend_from_slice(&encode_xlog_data(lsn, pg_us, &begin));

    if sent_relations.insert(TASKS_REL_ID) {
        let rel = encode_tasks_relation(TASKS_REL_ID);
        out.extend_from_slice(&encode_xlog_data(lsn, pg_us, &rel));
    }

    match op {
        MockTaskOp::Insert {
            id,
            title,
            meta,
            org_id,
            secret,
        } => {
            let id_str = id.to_string();
            let mut ins = Vec::new();
            ins.push(b'I');
            ins.extend_from_slice(&TASKS_REL_ID.to_be_bytes());
            ins.push(b'N');
            ins.extend_from_slice(&encode_tuple_text(&[
                Some(id_str.as_str()),
                Some(title),
                Some(meta),
                Some(org_id),
                *secret,
            ]));
            out.extend_from_slice(&encode_xlog_data(lsn, pg_us, &ins));
        }
        MockTaskOp::Update {
            id,
            title,
            meta,
            org_id,
            secret,
        } => {
            let id_str = id.to_string();
            let mut upd = Vec::new();
            upd.push(b'U');
            upd.extend_from_slice(&TASKS_REL_ID.to_be_bytes());
            upd.push(b'K');
            upd.extend_from_slice(&encode_tuple_text(&[
                Some(id_str.as_str()),
                None,
                None,
                None,
                None,
            ]));
            upd.push(b'N');
            upd.extend_from_slice(&encode_tuple_text(&[
                Some(id_str.as_str()),
                Some(title),
                *meta,
                Some(org_id),
                *secret,
            ]));
            out.extend_from_slice(&encode_xlog_data(lsn, pg_us, &upd));
        }
        MockTaskOp::Delete { id } => {
            let id_str = id.to_string();
            let mut del = Vec::new();
            del.push(b'D');
            del.extend_from_slice(&TASKS_REL_ID.to_be_bytes());
            del.push(b'K');
            del.extend_from_slice(&encode_tuple_text(&[
                Some(id_str.as_str()),
                None,
                None,
                None,
                None,
            ]));
            out.extend_from_slice(&encode_xlog_data(lsn, pg_us, &del));
        }
    }

    let mut commit = Vec::with_capacity(26);
    commit.push(b'C');
    commit.push(0); // flags
    commit.extend_from_slice(&lsn.to_be_bytes()); // commit_lsn
    commit.extend_from_slice(&lsn.to_be_bytes()); // end_lsn
    commit.extend_from_slice(&pg_us.to_be_bytes());
    out.extend_from_slice(&encode_xlog_data(lsn, pg_us, &commit));
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SqlKind {
    PgOutputSlotLookup,
    LegacyWal2JsonSlotLookup,
    DropSlot,
    CreatePgOutputSlot,
    LegacyListChangesPoll,
    HasPersistedShapes,
    OtherExec,
}

fn classify_sql(sql: &str) -> SqlKind {
    if sql.contains("FROM pg_replication_slots") && sql.contains("plugin = 'pgoutput'") {
        SqlKind::PgOutputSlotLookup
    } else if sql.contains("FROM pg_replication_slots") && sql.contains("plugin = 'wal2json'") {
        SqlKind::LegacyWal2JsonSlotLookup
    } else if sql.contains("pg_drop_replication_slot") {
        SqlKind::DropSlot
    } else if sql.contains("pg_create_logical_replication_slot") {
        SqlKind::CreatePgOutputSlot
    } else if sql.contains("realtime.list_changes") || sql.contains("FROM realtime.messages") {
        SqlKind::LegacyListChangesPoll
    } else if sql.contains("SELECT EXISTS (SELECT 1 FROM realtime.shape_streams)") {
        SqlKind::HasPersistedShapes
    } else {
        SqlKind::OtherExec
    }
}

fn param_oids_for(kind: SqlKind) -> Vec<i32> {
    match kind {
        SqlKind::PgOutputSlotLookup
        | SqlKind::LegacyWal2JsonSlotLookup
        | SqlKind::DropSlot
        | SqlKind::CreatePgOutputSlot => vec![OID_TEXT],
        SqlKind::HasPersistedShapes | SqlKind::LegacyListChangesPoll | SqlKind::OtherExec => vec![],
    }
}

fn result_cols_for(kind: SqlKind) -> Vec<(&'static str, i32)> {
    match kind {
        SqlKind::PgOutputSlotLookup | SqlKind::LegacyWal2JsonSlotLookup => {
            vec![("slot_name", OID_TEXT)]
        }
        SqlKind::HasPersistedShapes => vec![("ok", OID_BOOL)],
        SqlKind::DropSlot
        | SqlKind::CreatePgOutputSlot
        | SqlKind::LegacyListChangesPoll
        | SqlKind::OtherExec => vec![],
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
    Text(String),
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
                PgCell::Text(s) => s.as_bytes().to_vec(),
            }
        } else {
            match cell {
                PgCell::Bool(v) => (if *v { "t" } else { "f" }).as_bytes().to_vec(),
                PgCell::Text(s) => s.as_bytes().to_vec(),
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

async fn drain_mock_wal_to_stream(
    socket: &mut TcpStream,
    state: &Arc<MockPgState>,
    xid: &mut u32,
    sent_relations: &mut HashSet<u32>,
) -> std::io::Result<()> {
    let ops: Vec<MockTaskOp> = state.wal_queue.lock().drain(..).collect();
    if ops.is_empty() {
        return Ok(());
    }
    let mut bytes = Vec::new();
    for op in ops {
        let lsn = state.current_lsn.fetch_add(0x10, Ordering::AcqRel) + 0x10;
        *xid = xid.wrapping_add(1);
        bytes.extend_from_slice(&encode_task_tx_frames(&op, lsn, *xid, sent_relations));
    }
    socket.write_all(&bytes).await?;
    socket.flush().await
}

async fn serve_replication_session(
    socket: &mut TcpStream,
    state: &Arc<MockPgState>,
) -> std::io::Result<()> {
    let mut sent_relations = HashSet::new();
    let mut xid: u32 = 100;
    loop {
        let mut tag_buf = [0_u8; 1];
        if socket.read_exact(&mut tag_buf).await.is_err() {
            return Ok(());
        }
        let len = socket.read_i32().await? as usize;
        let body_len = len.saturating_sub(4);
        let mut body = vec![0_u8; body_len];
        if body_len > 0 {
            socket.read_exact(&mut body).await?;
        }
        match tag_buf[0] {
            b'X' => return Ok(()),
            b'Q' => {
                let mut pos = 0;
                let sql = read_cstr(&body, &mut pos);
                let upper = sql.trim().to_ascii_uppercase();
                if upper.starts_with("IDENTIFY_SYSTEM") {
                    let head = state.current_lsn.load(Ordering::Acquire);
                    let mut resp = pg_row_desc(
                        &[
                            ("systemid", OID_TEXT),
                            ("timeline", OID_INT4),
                            ("xlogpos", OID_TEXT),
                            ("dbname", OID_TEXT),
                        ],
                        &[0, 0, 0, 0],
                    );
                    resp.extend_from_slice(&encode_data_row(
                        &[
                            PgCell::Text("1234567890".into()),
                            PgCell::Text("1".into()),
                            PgCell::Text(fmt_lsn(head)),
                            PgCell::Text("postgres".into()),
                        ],
                        &[0, 0, 0, 0],
                    ));
                    resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                    resp.extend_from_slice(&pg_ready(b'I'));
                    socket.write_all(&resp).await?;
                    socket.flush().await?;
                } else if upper.starts_with("START_REPLICATION") {
                    socket.write_all(&pg_msg(b'W', &[0, 0, 0])).await?;
                    socket.flush().await?;
                    drain_mock_wal_to_stream(socket, state, &mut xid, &mut sent_relations).await?;
                    loop {
                        let mut ctag = [0_u8; 1];
                        tokio::select! {
                            _ = state.wal_notify.notified() => {
                                drain_mock_wal_to_stream(socket, state, &mut xid, &mut sent_relations).await?;
                            }
                            read_res = socket.read_exact(&mut ctag) => {
                                if read_res.is_err() {
                                    return Ok(());
                                }
                                let clen = socket.read_i32().await? as usize;
                                let cbody_len = clen.saturating_sub(4);
                                let mut cbody = vec![0_u8; cbody_len];
                                if cbody_len > 0 {
                                    socket.read_exact(&mut cbody).await?;
                                }
                                match ctag[0] {
                                    b'd' if cbody.first() == Some(&b'r') => {
                                        drain_mock_wal_to_stream(socket, state, &mut xid, &mut sent_relations).await?;
                                        let reply_requested = cbody.get(33).copied().unwrap_or(0) != 0;
                                        if reply_requested {
                                            state.replication_sync_calls.fetch_add(1, Ordering::AcqRel);
                                            let wal_end = state.current_lsn.load(Ordering::Acquire);
                                            socket
                                                .write_all(&encode_keepalive(wal_end, now_pg_micros(), false))
                                                .await?;
                                            socket.flush().await?;
                                        }
                                    }
                                    b'c' => {
                                        let mut done = pg_msg(b'c', &[]);
                                        done.extend_from_slice(&pg_cmd_complete("COPY 0"));
                                        done.extend_from_slice(&pg_ready(b'I'));
                                        socket.write_all(&done).await?;
                                        socket.flush().await?;
                                        break;
                                    }
                                    b'X' => return Ok(()),
                                    _ => {}
                                }
                            }
                        }
                    }
                } else {
                    let mut resp = pg_cmd_complete("OK");
                    resp.extend_from_slice(&pg_ready(b'I'));
                    socket.write_all(&resp).await?;
                }
            }
            _ => {}
        }
    }
}

async fn serve_pg_connection(
    mut socket: TcpStream,
    state: &Arc<MockPgState>,
) -> std::io::Result<()> {
    // 1. Startup / optional SSLRequest
    let mut is_replication = false;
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
        let mut pos = 0;
        while pos < rest.len() && rest[pos] != 0 {
            let k = read_cstr(&rest, &mut pos);
            let v = read_cstr(&rest, &mut pos);
            if k == "replication" && (v == "database" || v == "true") {
                is_replication = true;
            }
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

    if is_replication {
        return serve_replication_session(&mut socket, state).await;
    }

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
                        SqlKind::PgOutputSlotLookup => {
                            resp.extend_from_slice(&encode_data_row(
                                &[PgCell::Text("supabase_realtime_mock".into())],
                                fmts,
                            ));
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        SqlKind::LegacyWal2JsonSlotLookup => {
                            state.legacy_slot_lookups.fetch_add(1, Ordering::AcqRel);
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 0"));
                        }
                        SqlKind::DropSlot | SqlKind::CreatePgOutputSlot => {
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        SqlKind::LegacyListChangesPoll => {
                            state.sql_poll_calls.fetch_add(1, Ordering::AcqRel);
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 0"));
                        }
                        SqlKind::HasPersistedShapes => {
                            let has = state.has_persisted_shapes.load(Ordering::Acquire);
                            resp.extend_from_slice(&encode_data_row(&[PgCell::Bool(has)], fmts));
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        SqlKind::OtherExec => {
                            let _ = &portal.params;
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
async fn pgv3_wire_single_slot_dual_consumer_fans_out_to_phoenix_invalidation_and_shape_ws_without_ingest(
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

    // 1. Register tenant pointing at our PGv3 `pgoutput` wire server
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
    //    (a) Phoenix `/socket/websocket` subscribed to `realtime:invalidation:public:tasks`
    //    (b) Local-first Shape WebSocket `/realtime/v1/shapes/{tenant}/org1-tasks`
    let service_jwt = hs256_jwt("service_role", "svc");
    let phx_url =
        format!("ws://127.0.0.1:{gw_port}/socket/websocket?apikey={service_jwt}&ref={tenant_id}");
    let (mut phx_ws, _) = connect_async(&phx_url).await.expect("phoenix ws connect");
    phx_ws
        .send(WsMessage::Text(
            r#"["1","1","realtime:invalidation:public:tasks","phx_join",{"config":{"broadcast":{"self":true}}}]"#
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
    assert!(joined_ok, "Phoenix invalidation join must succeed");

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

    // 4. Push authentic binary `pgoutput` v1 WAL mutations WITHOUT ever calling `/ingest`!
    pg_state.push_op(MockTaskOp::Insert {
        id: 1,
        title: "Draft Spec",
        meta: r#"{"priority":"p0"}"#,
        org_id: "org-1",
        secret: Some("never-expose"),
    });
    pg_state.push_op(MockTaskOp::Insert {
        id: 2,
        title: "Org2 Private",
        meta: "{}",
        org_id: "org-2",
        secret: None,
    });
    pg_state.push_op(MockTaskOp::Update {
        id: 1,
        title: "Approved Spec",
        meta: Some(r#"{"priority":"p1"}"#),
        org_id: "org-1",
        secret: Some("still-hidden"),
    });
    pg_state.push_op(MockTaskOp::Update {
        id: 1,
        title: "Moved Org",
        meta: None,
        org_id: "org-2",
        secret: None,
    });
    pg_state.push_op(MockTaskOp::Insert {
        id: 3,
        title: "Ephemeral",
        meta: r#"{"ok":true}"#,
        org_id: "org-1",
        secret: None,
    });
    pg_state.push_op(MockTaskOp::Delete { id: 2 });
    pg_state.push_op(MockTaskOp::Delete { id: 3 });

    // 5. Assert Phoenix invalidation topic receives row-free `table_invalidated` broadcast ticks
    let mut got_invalidation_tick = false;
    for _ in 0..8 {
        let frame = tokio::time::timeout(Duration::from_secs(3), phx_ws.next())
            .await
            .expect("phoenix invalidation timeout")
            .unwrap()
            .unwrap();
        let parsed: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        if parsed[3] == "broadcast" && parsed[4]["event"] == "table_invalidated" {
            let tick = &parsed[4]["payload"];
            assert_eq!(tick["schema"], "public");
            assert_eq!(tick["table"], "tasks");
            assert!(
                tick["lsn"].as_str().is_some_and(|s| s.contains('/')),
                "table_invalidated tick must carry WAL LSN: {tick}"
            );
            assert!(
                tick.get("record").is_none()
                    && tick.get("new").is_none()
                    && tick.get("old").is_none(),
                "table_invalidated tick must be row-free: {tick}"
            );
            got_invalidation_tick = true;
            break;
        }
    }
    assert!(got_invalidation_tick);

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

    // 7. Verify HTTP `/pull` & `/metrics` & `/healthcheck` + ZERO idle SQL polling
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
    assert_eq!(pg_state.sql_poll_calls.load(Ordering::Acquire), 0);
    assert!(pg_state.replication_sync_calls.load(Ordering::Acquire) >= 1);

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

    // Push row 401 while 0 WebSockets are connected, then wait so BOTH:
    // - `ShapeStreamHub` evicts `org1-tasks` from RAM (`stream_count() == 0`), AND
    // - `PostgresListenerManager` parks into `IdleStandby` (`active_connections == 0`)
    //   AFTER draining row 401 into `ShapeStreamHub`.
    pg_state.push_op(MockTaskOp::Insert {
        id: 401,
        title: "Before Standby",
        meta: "{}",
        org_id: "org-1",
        secret: None,
    });

    let standby_deadline = tokio::time::Instant::now() + Duration::from_secs(6);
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

    // Now while completely scaled to zero (`0` PG sockets, `0` RAM shape slots),
    // queue an offline WAL INSERT `id = 402` and immediately call HTTP `/pull?offset=0`!
    pg_state.push_op(MockTaskOp::Insert {
        id: 402,
        title: "Written While Asleep",
        meta: "{}",
        org_id: "org-1",
        secret: None,
    });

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
        "sync_if_ready must wake IdleStandby stream and drain offline WAL before returning /pull"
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
    let sync_baseline = pg_state.replication_sync_calls.load(Ordering::Acquire);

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
    // initial keepalive sync before queueing delete operations.
    let ready_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let sync_calls = pg_state.replication_sync_calls.load(Ordering::Acquire);
        if pg_state.active_connections.load(Ordering::Acquire) > 0 && sync_calls > sync_baseline {
            break;
        }
        assert!(
            tokio::time::Instant::now() < ready_deadline,
            "gateway #2 listener should connect and complete its initial pgoutput sync"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Queue REPLICA IDENTITY DEFAULT delete of unmatched `id = 999` + matched `id = 402`
    pg_state.push_op(MockTaskOp::Delete { id: 999 });
    pg_state.push_op(MockTaskOp::Delete { id: 402 });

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
    assert_eq!(pg_state.sql_poll_calls.load(Ordering::Acquire), 0);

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
        if pg
            .try_psql("SELECT pg_create_logical_replication_slot('pgout_probe', 'pgoutput')")
            .is_err()
        {
            return None;
        }
        pg.psql("SELECT pg_drop_replication_slot('pgout_probe')");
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
            .join("../meta-db/sql/realtime-tenant-schema/2.150.0");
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
async fn real_postgres_pgoutput_cdc_automatically_streams_insert_update_and_delete_to_shapes_and_persists(
) {
    let Some(pg) = RealLogicalPostgres::start() else {
        eprintln!("skipping real PostgreSQL + pgoutput Shape CDC test: no local PostgreSQL");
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

    // Wait for the native pgoutput replication slot to exist
    let slot_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let slot = pg.psql(
            "SELECT coalesce((SELECT slot_name FROM pg_replication_slots WHERE plugin = 'pgoutput' LIMIT 1), '')",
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
