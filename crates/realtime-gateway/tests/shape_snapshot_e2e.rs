//! End-to-end integration tests for `ShapeStreamHub` consistent initial &
//! `must_refetch` tenant-table snapshots aligned with PostgreSQL WAL LSNs and
//! monotonic Shape offsets.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use futures_util::StreamExt;
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::{HashMap, VecDeque};
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use supacloud_realtime_gateway::{
    create_router, AppState, ChannelHub, CrdtRoomHub, MemoryShapeSnapshotProvider,
    MemoryShapeStreamStore, PostgresListenerManager, ShapeDefinition, ShapePersistenceConfig,
    ShapeRetentionConfig, ShapeStreamHub, TenantRegistry,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::connect_async;

const CONTROL_TOKEN: &str = "shape-snapshot-e2e-control-token";
const TENANT_SECRET: &str = "shape-snapshot-e2e-jwt-secret-at-least-32-chars";

const OID_BOOL: i32 = 16;
const OID_INT8: i32 = 20;
const OID_INT4: i32 = 23;
const OID_TEXT: i32 = 25;
const OID_TEXT_ARRAY: i32 = 1009;
const OID_JSONB: i32 = 3802;
const OID_TIMESTAMPTZ: i32 = 1184;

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

async fn spawn_memory_snapshot_gateway(
    max_buffer: usize,
) -> (
    u16,
    Arc<ShapeStreamHub>,
    Arc<MemoryShapeSnapshotProvider>,
    tokio::task::JoinHandle<()>,
) {
    let registry = TenantRegistry::new(None);
    registry.register(
        supacloud_realtime_gateway::TenantConfig::from_registration(json!({
            "id": "snap-tenant",
            "jwt_secret": TENANT_SECRET,
            "db_name": "postgres",
            "db_password": ""
        }))
        .unwrap(),
    );

    let store = MemoryShapeStreamStore::new();
    let snap_provider = MemoryShapeSnapshotProvider::new();
    let hub = ChannelHub::new();
    let crdt_hub = CrdtRoomHub::new();
    let shape_hub = ShapeStreamHub::with_store_and_retention(
        store,
        ShapePersistenceConfig {
            debounce: Duration::from_millis(10),
            idle_evict_after: Duration::from_secs(30),
            max_snapshot_rows: 1000,
        },
        ShapeRetentionConfig::default(),
    );
    shape_hub.set_snapshot_provider(snap_provider.clone());
    let pg_manager = PostgresListenerManager::with_shape_hub(hub.clone(), shape_hub.clone());

    let mut where_eq = HashMap::new();
    where_eq.insert("org_id".into(), json!("org-1"));
    shape_hub
        .register_shape_persisted(ShapeDefinition {
            tenant_id: "snap-tenant".into(),
            shape_key: "org1-tasks".into(),
            schema: "public".into(),
            table: "tasks".into(),
            where_eq,
            columns: vec!["id".into(), "title".into(), "org_id".into()],
            max_buffer,
        })
        .await;

    let state = AppState {
        registry,
        hub,
        pg_manager,
        crdt_hub,
        shape_hub: shape_hub.clone(),
        control_token: CONTROL_TOKEN.to_owned(),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, create_router(state)).await;
    });
    (port, shape_hub, snap_provider, handle)
}

#[tokio::test]
async fn ws_and_http_initial_subscribe_deliver_projected_snapshot_and_evict_preexisting_deletes() {
    let (port, shape_hub, snap_provider, server_task) = spawn_memory_snapshot_gateway(64).await;

    // Seed pre-existing rows in the tenant table BEFORE any WAL events or subscriptions!
    snap_provider.set_current_lsn(Some("0/2000"));
    snap_provider.upsert_row(
        "snap-tenant",
        "public",
        "tasks",
        "1",
        json!({"id": 1, "title": "Legacy Row 1", "org_id": "org-1", "secret": "s1"}),
    );
    snap_provider.upsert_row(
        "snap-tenant",
        "public",
        "tasks",
        "2",
        json!({"id": 2, "title": "Legacy Row 2", "org_id": "org-1", "secret": "s2"}),
    );
    snap_provider.upsert_row(
        "snap-tenant",
        "public",
        "tasks",
        "9",
        json!({"id": 9, "title": "Other Org Row", "org_id": "org-2", "secret": "s9"}),
    );

    let jwt = hs256_jwt("authenticated", "first-time-client");
    let ws_url = format!(
        "ws://127.0.0.1:{port}/realtime/v1/shapes/snap-tenant/org1-tasks?apikey={jwt}&offset=0"
    );
    let (mut ws, _) = connect_async(&ws_url).await.expect("shape ws connect");

    // 1. First WebSocket frame on `offset=0` is automatically `shape_snapshot`!
    let snap_frame: Value = serde_json::from_str(
        tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(snap_frame["event"], "shape_snapshot");
    assert_eq!(snap_frame["mode"], "initial");
    assert_eq!(snap_frame["offset"], 0);
    assert_eq!(snap_frame["lsn"], "0/2000");
    assert_eq!(snap_frame["row_count"], 2);
    assert_eq!(snap_frame["truncated"], false);
    assert_eq!(snap_frame["rows"][0]["key"], "1");
    assert_eq!(snap_frame["rows"][1]["key"], "2");
    assert!(snap_frame["rows"][0]["record"].get("secret").is_none());

    // 2. Followed by `shape_up_to_date`
    let up_frame: Value = serde_json::from_str(
        tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(up_frame["event"], "shape_up_to_date");
    assert_eq!(up_frame["offset"], 0);
    assert_eq!(up_frame["must_refetch"], false);

    // 3. Now emit `REPLICA IDENTITY DEFAULT` DELETEs on pre-existing row `9` (org-2) and `1` (org-1)!
    //    Because `known_keys` was seeded by the initial snapshot, `9` is ignored while `1` is evicted!
    shape_hub
        .ingest_wal_change(
            "snap-tenant",
            &json!({
                "_lsn": "0/2050",
                "action": "D",
                "schema": "public",
                "table": "tasks",
                "identity": [{"name": "id", "type": "integer", "value": 9}],
                "pk": [{"name": "id", "type": "integer"}]
            }),
        )
        .await
        .unwrap();
    shape_hub
        .ingest_wal_change(
            "snap-tenant",
            &json!({
                "_lsn": "0/2080",
                "action": "D",
                "schema": "public",
                "table": "tasks",
                "identity": [{"name": "id", "type": "integer", "value": 1}],
                "pk": [{"name": "id", "type": "integer"}]
            }),
        )
        .await
        .unwrap();
    snap_provider.remove_row("snap-tenant", "public", "tasks", "1");

    let live_del: Value = serde_json::from_str(
        tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(live_del["event"], "shape_change");
    assert_eq!(live_del["change"]["offset"], 1);
    assert_eq!(live_del["change"]["op"], "delete");
    assert_eq!(live_del["change"]["key"], "1");

    // 4. Verify dedicated `GET /api/tenants/{id}/shapes/{shape}/snapshot?limit=1` pagination/truncation
    snap_provider.upsert_row(
        "snap-tenant",
        "public",
        "tasks",
        "3",
        json!({"id": 3, "title": "Row 3", "org_id": "org-1"}),
    );
    let http = reqwest::Client::new();
    let snap_http: Value = http
        .get(format!(
            "http://127.0.0.1:{port}/api/tenants/snap-tenant/shapes/org1-tasks/snapshot?limit=1"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(snap_http["snapshot"]["row_count"], 1);
    assert_eq!(snap_http["snapshot"]["truncated"], true);

    let _ = ws.close(None).await;
    server_task.abort();
}

#[tokio::test]
async fn ws_and_http_must_refetch_automatically_recover_via_lsn_aligned_snapshot_without_manual_table_query(
) {
    // `max_buffer = 2` so offsets 1..=3 age out once offset 5 arrives (`min_retained_offset = 4`)
    let (port, shape_hub, snap_provider, server_task) = spawn_memory_snapshot_gateway(2).await;

    for idx in 1..=5_u64 {
        let lsn = format!("0/{:X}", 0x3000 + idx * 0x10);
        snap_provider.upsert_row(
            "snap-tenant",
            "public",
            "tasks",
            &idx.to_string(),
            json!({"id": idx, "title": format!("Task {idx}"), "org_id": "org-1", "secret": "x"}),
        );
        shape_hub
            .ingest_wal_change(
                "snap-tenant",
                &json!({
                    "_lsn": lsn,
                    "action": "I",
                    "schema": "public",
                    "table": "tasks",
                    "columns": [
                        {"name": "id", "type": "integer", "value": idx},
                        {"name": "title", "type": "text", "value": format!("Task {idx}")},
                        {"name": "org_id", "type": "text", "value": "org-1"},
                        {"name": "secret", "type": "text", "value": "x"}
                    ],
                    "pk": [{"name": "id", "type": "integer"}]
                }),
            )
            .await
            .unwrap();
    }

    // Snapshot frozen at LSN `0/3055` (reflects tasks 1..=5 at `offset = 5`),
    // while task 6 committed AFTER snapshot at LSN `0/3090` (`offset = 6`, NOT in snapshot rows!).
    snap_provider.set_current_lsn(Some("0/3055"));
    shape_hub
        .ingest_wal_change(
            "snap-tenant",
            &json!({
                "_lsn": "0/3090",
                "action": "I",
                "schema": "public",
                "table": "tasks",
                "columns": [
                    {"name": "id", "type": "integer", "value": 6},
                    {"name": "title", "type": "text", "value": "Post-Snapshot Task 6"},
                    {"name": "org_id", "type": "text", "value": "org-1"}
                ],
                "pk": [{"name": "id", "type": "integer"}]
            }),
        )
        .await
        .unwrap();

    // 1. Offline WebSocket client reconnects with expired `offset = 1` (`min_retained_offset = 5`)
    let jwt = hs256_jwt("authenticated", "stale-client");
    let ws_url = format!(
        "ws://127.0.0.1:{port}/realtime/v1/shapes/snap-tenant/org1-tasks?apikey={jwt}&offset=1"
    );
    let (mut ws, _) = connect_async(&ws_url).await.unwrap();

    // Frame 1: `shape_snapshot` with `mode = "refetch"`, `offset = 5`, `rows` = tasks 1..=5
    let f1: Value = serde_json::from_str(
        tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(f1["event"], "shape_snapshot");
    assert_eq!(f1["mode"], "refetch");
    assert_eq!(f1["must_refetch"], true);
    assert_eq!(f1["requested_offset"], 1);
    assert_eq!(f1["offset"], 5);
    assert_eq!(f1["lsn"], "0/3055");
    assert_eq!(f1["row_count"], 5);

    // Frame 2: ONLY the post-snapshot delta `offset = 6` (`0/3090` > `0/3055`), zero duplicate of offset 5!
    let f2: Value = serde_json::from_str(
        tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(f2["event"], "shape_change");
    assert_eq!(f2["change"]["offset"], 6);
    assert_eq!(f2["change"]["key"], "6");

    // Frame 3: `shape_up_to_date` at `offset = 6` with `must_refetch = false, recovered_via_snapshot = true`
    let f3: Value = serde_json::from_str(
        tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(f3["event"], "shape_up_to_date");
    assert_eq!(f3["offset"], 6);
    assert_eq!(f3["must_refetch"], false);
    assert_eq!(f3["recovered_via_snapshot"], true);

    // 2. HTTP `GET .../pull?offset=1` also recovers automatically in a single response!
    let http = reqwest::Client::new();
    let pull_resp: Value = http
        .get(format!(
            "http://127.0.0.1:{port}/api/tenants/snap-tenant/shapes/org1-tasks/pull?offset=1"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pull_resp["must_refetch"], true);
    assert_eq!(pull_resp["next_offset"], 6);
    assert_eq!(pull_resp["snapshot"]["mode"], "refetch");
    assert_eq!(pull_resp["snapshot"]["offset"], 5);
    assert_eq!(pull_resp["snapshot"]["row_count"], 5);
    assert_eq!(pull_resp["changes"].as_array().unwrap().len(), 1);
    assert_eq!(pull_resp["changes"][0]["offset"], 6);

    let metrics_txt = http
        .get(format!("http://127.0.0.1:{port}/metrics"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(metrics_txt.contains("supacloud_realtime_shape_snapshots_total 2"));

    let _ = ws.close(None).await;
    server_task.abort();
}

// ---------------------------------------------------------------------------
// PGv3 Wire-Protocol E2E Test for `PostgresShapeSnapshotProvider` + CDC LSN Cutover
// ---------------------------------------------------------------------------

struct SnapshotPgWireState {
    current_lsn: Mutex<String>,
    wal_queue: Mutex<VecDeque<(u64, i32, &'static str, &'static str)>>,
    wal_notify: tokio::sync::Notify,
    repeatable_read_txs: AtomicUsize,
    last_snapshot_sql: Mutex<String>,
    last_snapshot_params: Mutex<Vec<String>>,
}

impl SnapshotPgWireState {
    fn new(lsn: &str) -> Arc<Self> {
        Arc::new(Self {
            current_lsn: Mutex::new(lsn.to_owned()),
            wal_queue: Mutex::new(VecDeque::new()),
            wal_notify: tokio::sync::Notify::new(),
            repeatable_read_txs: AtomicUsize::new(0),
            last_snapshot_sql: Mutex::new(String::new()),
            last_snapshot_params: Mutex::new(Vec::new()),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WireSql {
    CurrentWalLsn,
    IntrospectTable,
    SnapshotSelect,
    PgOutputSlotLookup,
    LegacyWal2JsonSlotLookup,
    HasPersistedShapes,
    UpsertStreamMeta,
    LoadStreamMeta,
    LoadStreamEvents,
    ListStreamSummaries,
    OtherExec,
}

fn classify_wire_sql(sql: &str) -> WireSql {
    if sql.contains("format_type(a.atttypid, a.atttypmod)") {
        WireSql::IntrospectTable
    } else if sql.contains("pg_current_wal_lsn()::text") {
        WireSql::CurrentWalLsn
    } else if sql.contains("AS row_key,") && sql.contains("AS row_json") {
        WireSql::SnapshotSelect
    } else if sql.contains("FROM pg_replication_slots") && sql.contains("plugin = 'pgoutput'") {
        WireSql::PgOutputSlotLookup
    } else if sql.contains("FROM pg_replication_slots") && sql.contains("plugin = 'wal2json'") {
        WireSql::LegacyWal2JsonSlotLookup
    } else if sql.contains("SELECT EXISTS (SELECT 1 FROM realtime.shape_streams)") {
        WireSql::HasPersistedShapes
    } else if sql.contains("INSERT INTO realtime.shape_streams") {
        WireSql::UpsertStreamMeta
    } else if sql.contains("FROM realtime.shape_streams\nWHERE shape_key = $1") {
        WireSql::LoadStreamMeta
    } else if sql.contains("FROM realtime.shape_stream_events\nWHERE shape_key = $1") {
        WireSql::LoadStreamEvents
    } else if sql.contains("FROM realtime.shape_streams s\nORDER BY s.shape_key ASC") {
        WireSql::ListStreamSummaries
    } else {
        WireSql::OtherExec
    }
}

fn wire_param_oids(kind: WireSql) -> Vec<i32> {
    match kind {
        WireSql::CurrentWalLsn | WireSql::HasPersistedShapes | WireSql::ListStreamSummaries => {
            vec![]
        }
        WireSql::IntrospectTable => vec![OID_TEXT, OID_TEXT, OID_TEXT],
        WireSql::SnapshotSelect => vec![OID_TEXT],
        WireSql::PgOutputSlotLookup
        | WireSql::LegacyWal2JsonSlotLookup
        | WireSql::LoadStreamMeta
        | WireSql::LoadStreamEvents => vec![OID_TEXT],
        WireSql::UpsertStreamMeta => vec![
            OID_TEXT, OID_TEXT, OID_TEXT, OID_TEXT, OID_TEXT, OID_INT4, OID_INT8,
        ],
        WireSql::OtherExec => vec![],
    }
}

fn wire_result_cols(kind: WireSql) -> Vec<(&'static str, i32)> {
    match kind {
        WireSql::CurrentWalLsn => vec![("lsn", OID_TEXT)],
        WireSql::IntrospectTable => vec![
            ("snapshot_lsn", OID_TEXT),
            ("exported_snapshot_id", OID_TEXT),
            ("rls_enabled", OID_BOOL),
            ("target_role_exists", OID_BOOL),
            ("attname", OID_TEXT),
            ("col_type", OID_TEXT),
            ("pk_ord", OID_INT4),
            ("att_generated", OID_TEXT),
        ],
        WireSql::SnapshotSelect => vec![
            ("row_key", OID_TEXT),
            ("row_json", OID_JSONB),
            ("key_tuple", OID_TEXT_ARRAY),
        ],
        WireSql::PgOutputSlotLookup | WireSql::LegacyWal2JsonSlotLookup => {
            vec![("slot_name", OID_TEXT)]
        }
        WireSql::HasPersistedShapes => vec![("ok", OID_BOOL)],
        WireSql::UpsertStreamMeta => vec![("revision", OID_INT8)],
        WireSql::LoadStreamMeta => vec![
            ("shape_key", OID_TEXT),
            ("schema_name", OID_TEXT),
            ("table_name", OID_TEXT),
            ("where_eq", OID_TEXT),
            ("columns", OID_TEXT),
            ("max_buffer", OID_INT4),
            ("next_offset", OID_INT8),
            ("revision", OID_INT8),
            ("updated_at", OID_TIMESTAMPTZ),
        ],
        WireSql::LoadStreamEvents => vec![
            ("event_offset", OID_INT8),
            ("op", OID_TEXT),
            ("row_key", OID_TEXT),
            ("record", OID_TEXT),
            ("ts_ms", OID_INT8),
        ],
        WireSql::ListStreamSummaries => vec![
            ("shape_key", OID_TEXT),
            ("schema_name", OID_TEXT),
            ("table_name", OID_TEXT),
            ("where_eq", OID_TEXT),
            ("columns", OID_TEXT),
            ("max_buffer", OID_INT4),
            ("next_offset", OID_INT8),
            ("revision", OID_INT8),
            ("updated_at", OID_TIMESTAMPTZ),
            ("cnt", OID_INT8),
        ],
        WireSql::OtherExec => vec![],
    }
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
        p.extend_from_slice(&0_i32.to_be_bytes());
        p.extend_from_slice(&0_i16.to_be_bytes());
        p.extend_from_slice(&oid.to_be_bytes());
        p.extend_from_slice(&(-1_i16).to_be_bytes());
        p.extend_from_slice(&(-1_i32).to_be_bytes());
        let fmt = fmt_codes
            .get(idx)
            .copied()
            .or_else(|| fmt_codes.first().copied())
            .unwrap_or(0);
        p.extend_from_slice(&fmt.to_be_bytes());
    }
    pg_msg(b'T', &p)
}

enum WireCell {
    Bool(bool),
    Int4(i32),
    Int8(i64),
    Text(String),
    Jsonb(Value),
    TextArray(Vec<String>),
}

fn encode_wire_row(cells: &[WireCell], result_formats: &[i16]) -> Vec<u8> {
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
                WireCell::Bool(v) => vec![u8::from(*v)],
                WireCell::Int4(v) => v.to_be_bytes().to_vec(),
                WireCell::Int8(v) => v.to_be_bytes().to_vec(),
                WireCell::Text(s) => s.as_bytes().to_vec(),
                WireCell::Jsonb(val) => {
                    let s = serde_json::to_vec(val).unwrap();
                    let mut b = Vec::with_capacity(1 + s.len());
                    b.push(1_u8);
                    b.extend_from_slice(&s);
                    b
                }
                WireCell::TextArray(items) => {
                    if items.is_empty() {
                        let mut b = Vec::with_capacity(12);
                        b.extend_from_slice(&0_i32.to_be_bytes());
                        b.extend_from_slice(&0_i32.to_be_bytes());
                        b.extend_from_slice(&OID_TEXT.to_be_bytes());
                        b
                    } else {
                        let mut b = Vec::new();
                        b.extend_from_slice(&1_i32.to_be_bytes());
                        b.extend_from_slice(&0_i32.to_be_bytes());
                        b.extend_from_slice(&OID_TEXT.to_be_bytes());
                        b.extend_from_slice(&(items.len() as i32).to_be_bytes());
                        b.extend_from_slice(&1_i32.to_be_bytes());
                        for item in items {
                            b.extend_from_slice(&(item.len() as i32).to_be_bytes());
                            b.extend_from_slice(item.as_bytes());
                        }
                        b
                    }
                }
            }
        } else {
            match cell {
                WireCell::Bool(v) => (if *v { "t" } else { "f" }).as_bytes().to_vec(),
                WireCell::Int4(v) => v.to_string().into_bytes(),
                WireCell::Int8(v) => v.to_string().into_bytes(),
                WireCell::Text(s) => s.as_bytes().to_vec(),
                WireCell::Jsonb(val) => serde_json::to_vec(val).unwrap(),
                WireCell::TextArray(items) => format!("{{{}}}", items.join(",")).into_bytes(),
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

struct WirePortal {
    kind: WireSql,
    sql: String,
    params: Vec<Option<Vec<u8>>>,
    result_formats: Vec<i16>,
}

fn snap_encode_xlog(lsn: u64, msg: &[u8]) -> Vec<u8> {
    let mut payload = Vec::with_capacity(25 + msg.len());
    payload.push(b'w');
    payload.extend_from_slice(&lsn.to_be_bytes());
    payload.extend_from_slice(&lsn.to_be_bytes());
    payload.extend_from_slice(&0_i64.to_be_bytes());
    payload.extend_from_slice(msg);
    pg_msg(b'd', &payload)
}

fn snap_encode_insert_tx(
    lsn: u64,
    id: i32,
    title: &str,
    org_id: &str,
    sent_rel: &mut bool,
) -> Vec<u8> {
    let mut out = Vec::new();
    let mut begin = Vec::with_capacity(21);
    begin.push(b'B');
    begin.extend_from_slice(&lsn.to_be_bytes());
    begin.extend_from_slice(&0_i64.to_be_bytes());
    begin.extend_from_slice(&1_u32.to_be_bytes());
    out.extend_from_slice(&snap_encode_xlog(lsn, &begin));

    const REL_ID: u32 = 16_385;
    if !*sent_rel {
        *sent_rel = true;
        let mut rel = Vec::new();
        rel.push(b'R');
        rel.extend_from_slice(&REL_ID.to_be_bytes());
        rel.extend_from_slice(b"public\0tasks\0d");
        rel.extend_from_slice(&3_u16.to_be_bytes());
        for (flags, name, oid) in [
            (1_u8, "id", OID_INT4 as u32),
            (0_u8, "title", OID_TEXT as u32),
            (0_u8, "org_id", OID_TEXT as u32),
        ] {
            rel.push(flags);
            rel.extend_from_slice(name.as_bytes());
            rel.push(0);
            rel.extend_from_slice(&oid.to_be_bytes());
            rel.extend_from_slice(&(-1_i32).to_be_bytes());
        }
        out.extend_from_slice(&snap_encode_xlog(lsn, &rel));
    }

    let id_str = id.to_string();
    let mut ins = Vec::new();
    ins.push(b'I');
    ins.extend_from_slice(&REL_ID.to_be_bytes());
    ins.push(b'N');
    ins.extend_from_slice(&3_u16.to_be_bytes());
    for val in [id_str.as_str(), title, org_id] {
        ins.push(b't');
        ins.extend_from_slice(&(val.len() as u32).to_be_bytes());
        ins.extend_from_slice(val.as_bytes());
    }
    out.extend_from_slice(&snap_encode_xlog(lsn, &ins));

    let mut commit = Vec::with_capacity(26);
    commit.push(b'C');
    commit.push(0);
    commit.extend_from_slice(&lsn.to_be_bytes());
    commit.extend_from_slice(&lsn.to_be_bytes());
    commit.extend_from_slice(&0_i64.to_be_bytes());
    out.extend_from_slice(&snap_encode_xlog(lsn, &commit));
    out
}

fn snap_encode_keepalive(wal_end: u64) -> Vec<u8> {
    let mut payload = Vec::with_capacity(18);
    payload.push(b'k');
    payload.extend_from_slice(&wal_end.to_be_bytes());
    payload.extend_from_slice(&0_i64.to_be_bytes());
    payload.push(0);
    pg_msg(b'd', &payload)
}

async fn drain_snap_wal(
    socket: &mut TcpStream,
    st: &Arc<SnapshotPgWireState>,
    sent_rel: &mut bool,
    last_lsn: &mut u64,
) -> std::io::Result<()> {
    let items: Vec<(u64, i32, &'static str, &'static str)> =
        st.wal_queue.lock().drain(..).collect();
    if items.is_empty() {
        return Ok(());
    }
    let mut bytes = Vec::new();
    for (lsn, id, title, org_id) in items {
        *last_lsn = (*last_lsn).max(lsn);
        *st.current_lsn.lock() = format!("{:X}/{:X}", lsn >> 32, lsn & 0xFFFF_FFFF);
        bytes.extend_from_slice(&snap_encode_insert_tx(lsn, id, title, org_id, sent_rel));
    }
    socket.write_all(&bytes).await?;
    socket.flush().await
}

async fn serve_snapshot_replication_session(
    socket: &mut TcpStream,
    st: &Arc<SnapshotPgWireState>,
) -> std::io::Result<()> {
    let mut sent_rel = false;
    let mut last_lsn: u64 = 0x5000;
    loop {
        let mut tag_buf = [0_u8; 1];
        if socket.read_exact(&mut tag_buf).await.is_err() {
            return Ok(());
        }
        let len = socket.read_i32().await? as usize;
        let blen = len.saturating_sub(4);
        let mut body = vec![0_u8; blen];
        if blen > 0 {
            socket.read_exact(&mut body).await?;
        }
        match tag_buf[0] {
            b'X' => return Ok(()),
            b'Q' => {
                let mut pos = 0;
                let sql = read_cstr(&body, &mut pos);
                let upper = sql.trim().to_ascii_uppercase();
                if upper.starts_with("IDENTIFY_SYSTEM") {
                    let lsn = st.current_lsn.lock().clone();
                    let mut resp = pg_row_desc(
                        &[
                            ("systemid", OID_TEXT),
                            ("timeline", OID_INT4),
                            ("xlogpos", OID_TEXT),
                            ("dbname", OID_TEXT),
                        ],
                        &[0, 0, 0, 0],
                    );
                    resp.extend_from_slice(&encode_wire_row(
                        &[
                            WireCell::Text("1234567890".into()),
                            WireCell::Text("1".into()),
                            WireCell::Text(lsn),
                            WireCell::Text("postgres".into()),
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
                    drain_snap_wal(socket, st, &mut sent_rel, &mut last_lsn).await?;
                    loop {
                        let mut ctag = [0_u8; 1];
                        tokio::select! {
                            _ = st.wal_notify.notified() => {
                                drain_snap_wal(socket, st, &mut sent_rel, &mut last_lsn).await?;
                            }
                            read_res = socket.read_exact(&mut ctag) => {
                                if read_res.is_err() {
                                    return Ok(());
                                }
                                let clen = socket.read_i32().await? as usize;
                                let cblen = clen.saturating_sub(4);
                                let mut cbody = vec![0_u8; cblen];
                                if cblen > 0 {
                                    socket.read_exact(&mut cbody).await?;
                                }
                                match ctag[0] {
                                    b'd' if cbody.first() == Some(&b'r') => {
                                        drain_snap_wal(socket, st, &mut sent_rel, &mut last_lsn).await?;
                                        if cbody.get(33).copied().unwrap_or(0) != 0 {
                                            socket
                                                .write_all(&snap_encode_keepalive(last_lsn))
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

async fn serve_snapshot_pg_wire(
    mut socket: TcpStream,
    st: &Arc<SnapshotPgWireState>,
) -> std::io::Result<()> {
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
    hello.extend_from_slice(&pg_msg(b'S', b"client_encoding\0UTF8\0"));
    let mut kd = Vec::new();
    kd.extend_from_slice(&1_i32.to_be_bytes());
    kd.extend_from_slice(&2_i32.to_be_bytes());
    hello.extend_from_slice(&pg_msg(b'K', &kd));
    hello.extend_from_slice(&pg_ready(b'I'));
    socket.write_all(&hello).await?;

    if is_replication {
        return serve_snapshot_replication_session(&mut socket, st).await;
    }

    let mut stmts: HashMap<String, (WireSql, String)> = HashMap::new();
    let mut portals: HashMap<String, WirePortal> = HashMap::new();
    let mut in_tx = false;

    loop {
        let mut tag_buf = [0_u8; 1];
        if socket.read_exact(&mut tag_buf).await.is_err() {
            return Ok(());
        }
        let tag = tag_buf[0];
        let len = socket.read_i32().await? as usize;
        let blen = len.saturating_sub(4);
        let mut body = vec![0_u8; blen];
        if blen > 0 {
            socket.read_exact(&mut body).await?;
        }

        match tag {
            b'X' => return Ok(()),
            b'Q' => {
                let mut pos = 0;
                let sql = read_cstr(&body, &mut pos);
                let upper = sql.trim().to_ascii_uppercase();
                if upper.contains("REPEATABLE READ READ ONLY") {
                    st.repeatable_read_txs.fetch_add(1, Ordering::AcqRel);
                    in_tx = true;
                } else if upper.starts_with("BEGIN") {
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
                let name = read_cstr(&body, &mut pos);
                let sql = read_cstr(&body, &mut pos);
                stmts.insert(name, (classify_wire_sql(&sql), sql));
                socket.write_all(&pg_msg(b'1', &[])).await?;
            }
            b'D' => {
                let kbyte = body.first().copied().unwrap_or(b'S');
                let mut pos = 1;
                let name = read_cstr(&body, &mut pos);
                if kbyte == b'S' {
                    let kind = stmts
                        .get(&name)
                        .map(|(k, _)| *k)
                        .unwrap_or(WireSql::OtherExec);
                    let mut resp = pg_param_desc(&wire_param_oids(kind));
                    resp.extend_from_slice(&pg_row_desc(&wire_result_cols(kind), &[]));
                    socket.write_all(&resp).await?;
                } else if let Some(p) = portals.get(&name) {
                    socket
                        .write_all(&pg_row_desc(&wire_result_cols(p.kind), &p.result_formats))
                        .await?;
                } else {
                    socket.write_all(&pg_msg(b'n', &[])).await?;
                }
            }
            b'B' => {
                let mut pos = 0;
                let pname = read_cstr(&body, &mut pos);
                let sname = read_cstr(&body, &mut pos);
                let (kind, sql) = stmts
                    .get(&sname)
                    .cloned()
                    .unwrap_or((WireSql::OtherExec, String::new()));
                let npf = i16::from_be_bytes([body[pos], body[pos + 1]]) as usize;
                pos += 2 + npf * 2;
                let np = i16::from_be_bytes([body[pos], body[pos + 1]]) as usize;
                pos += 2;
                let mut params = Vec::with_capacity(np);
                for _ in 0..np {
                    let pl = i32::from_be_bytes([
                        body[pos],
                        body[pos + 1],
                        body[pos + 2],
                        body[pos + 3],
                    ]);
                    pos += 4;
                    if pl < 0 {
                        params.push(None);
                    } else {
                        let pl = pl as usize;
                        params.push(Some(body[pos..pos + pl].to_vec()));
                        pos += pl;
                    }
                }
                let nrf = i16::from_be_bytes([body[pos], body[pos + 1]]) as usize;
                pos += 2;
                let mut result_formats = Vec::with_capacity(nrf);
                for _ in 0..nrf {
                    result_formats.push(i16::from_be_bytes([body[pos], body[pos + 1]]));
                    pos += 2;
                }
                portals.insert(
                    pname,
                    WirePortal {
                        kind,
                        sql,
                        params,
                        result_formats,
                    },
                );
                socket.write_all(&pg_msg(b'2', &[])).await?;
            }
            b'E' => {
                let mut pos = 0;
                let pname = read_cstr(&body, &mut pos);
                let mut resp = Vec::new();
                if let Some(p) = portals.get(&pname) {
                    let fmts = &p.result_formats;
                    match p.kind {
                        WireSql::CurrentWalLsn => {
                            let lsn = st.current_lsn.lock().clone();
                            resp.extend_from_slice(&encode_wire_row(&[WireCell::Text(lsn)], fmts));
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        WireSql::IntrospectTable => {
                            let lsn = st.current_lsn.lock().clone();
                            for (col, typ, pk_ord, att_gen) in [
                                ("id", "integer", 1, ""),
                                ("title", "text", 0, ""),
                                ("org_id", "text", 0, ""),
                                ("virtual_badge", "text", 0, "v"),
                                ("secret", "text", 0, ""),
                            ] {
                                resp.extend_from_slice(&encode_wire_row(
                                    &[
                                        WireCell::Text(lsn.clone()),
                                        WireCell::Text("00000000-00000005-1".into()),
                                        WireCell::Bool(true),
                                        WireCell::Bool(true),
                                        WireCell::Text(col.into()),
                                        WireCell::Text(typ.into()),
                                        WireCell::Int4(pk_ord),
                                        WireCell::Text(att_gen.into()),
                                    ],
                                    fmts,
                                ));
                            }
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 5"));
                        }
                        WireSql::SnapshotSelect => {
                            *st.last_snapshot_sql.lock() = p.sql.clone();
                            *st.last_snapshot_params.lock() = p
                                .params
                                .iter()
                                .flatten()
                                .map(|b| String::from_utf8_lossy(b).into_owned())
                                .collect();
                            resp.extend_from_slice(&encode_wire_row(
                                &[
                                    WireCell::Text("101".into()),
                                    WireCell::Jsonb(json!({
                                        "id": 101,
                                        "title": "PGv3 Snapshot Row",
                                        "org_id": "org-1"
                                    })),
                                    WireCell::TextArray(vec!["101".into()]),
                                ],
                                fmts,
                            ));
                            // Simulate a concurrent post-snapshot WAL commit (`0/5050` > `0/5000`)
                            // arriving right while the snapshot SELECT executes!
                            st.wal_queue.lock().push_back((
                                0x5050,
                                102,
                                "Concurrent Post-Snapshot Row",
                                "org-1",
                            ));
                            st.wal_notify.notify_waiters();
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        WireSql::PgOutputSlotLookup => {
                            resp.extend_from_slice(&encode_wire_row(
                                &[WireCell::Text("supabase_realtime_wire".into())],
                                fmts,
                            ));
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        WireSql::LegacyWal2JsonSlotLookup => {
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 0"));
                        }
                        WireSql::HasPersistedShapes => {
                            resp.extend_from_slice(&encode_wire_row(&[WireCell::Bool(true)], fmts));
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 1"));
                        }
                        WireSql::LoadStreamMeta
                        | WireSql::LoadStreamEvents
                        | WireSql::ListStreamSummaries => {
                            resp.extend_from_slice(&pg_cmd_complete("SELECT 0"));
                        }
                        WireSql::UpsertStreamMeta => {
                            resp.extend_from_slice(&encode_wire_row(&[WireCell::Int8(1)], fmts));
                            resp.extend_from_slice(&pg_cmd_complete("INSERT 0 1"));
                        }
                        WireSql::OtherExec => {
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

#[tokio::test]
async fn pgv3_wire_postgres_snapshot_provider_executes_repeatable_read_catalog_introspection_and_lsn_cutover(
) {
    let wire_state = SnapshotPgWireState::new("0/5000");
    let pg_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let pg_port = pg_listener.local_addr().unwrap().port();
    let st_for_srv = wire_state.clone();
    let pg_task = tokio::spawn(async move {
        while let Ok((sock, _)) = pg_listener.accept().await {
            let s = st_for_srv.clone();
            tokio::spawn(async move {
                let _ = serve_snapshot_pg_wire(sock, &s).await;
            });
        }
    });

    // Use the real production constructor `ShapeStreamHub::with_tenant_registry`
    // (which wires `PostgresShapeSnapshotProvider` + `PostgresShapeStreamStore`)!
    let registry = TenantRegistry::new(None);
    let hub = ChannelHub::new();
    let crdt_hub = CrdtRoomHub::new();
    let shape_hub = ShapeStreamHub::with_tenant_registry(registry.clone());
    let pg_manager = PostgresListenerManager::with_shape_hub(hub.clone(), shape_hub.clone());

    let app_state = AppState {
        registry,
        hub,
        pg_manager: pg_manager.clone(),
        crdt_hub,
        shape_hub,
        control_token: CONTROL_TOKEN.to_owned(),
    };
    let gw_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_port = gw_listener.local_addr().unwrap().port();
    let gw_task = tokio::spawn(async move {
        let _ = axum::serve(gw_listener, create_router(app_state)).await;
    });

    let http = reqwest::Client::new();
    let tenant_id = "pgv3-snap-tenant";
    let reg = http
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
    assert_eq!(reg.status(), 201);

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
            "columns": ["id", "title", "org_id"],
            "max_buffer": 64
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_shape.status(), 201);

    // Client performs initial `GET .../pull?offset=0` — `PostgresShapeSnapshotProvider`
    // opens `REPEATABLE READ READ ONLY`, reads `0/5000`, introspects `pg_catalog`,
    // executes projected `SELECT`, AND concurrently `SnapshotSelect` injects WAL row `102`
    // at LSN `0/5050` (> `0/5000`), which the post-snapshot `sync_if_ready` drains!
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

    assert!(wire_state.repeatable_read_txs.load(Ordering::Acquire) >= 1);
    let generated_sql = wire_state.last_snapshot_sql.lock().clone();
    assert!(
        generated_sql.contains(
            "JSON_OBJECT('id': t.\"id\", 'title': t.\"title\", 'org_id': t.\"org_id\" RETURNING jsonb)"
        ),
        "must emit PostgreSQL 18 native JSON_OBJECT(... RETURNING jsonb): {generated_sql}"
    );
    assert!(
        !generated_sql.contains("\"secret\"") && !generated_sql.contains("\"virtual_badge\""),
        "unprojected & non-WAL PG18 virtual columns must be excluded in SQL: {generated_sql}"
    );
    assert_eq!(
        *wire_state.last_snapshot_params.lock(),
        vec!["org-1".to_string()]
    );

    assert_eq!(pull["snapshot"]["mode"], "initial");
    assert_eq!(pull["snapshot"]["lsn"], "0/5000");
    assert_eq!(pull["snapshot"]["offset"], 0);
    assert_eq!(pull["snapshot"]["rows"][0]["key"], "101");
    // Concurrent post-snapshot WAL row `102` (`0/5050` > `0/5000`) is seamlessly
    // delivered in `changes` at `offset = 1`!
    assert_eq!(pull["next_offset"], 1);
    assert_eq!(pull["changes"].as_array().unwrap().len(), 1);
    assert_eq!(pull["changes"][0]["offset"], 1);
    assert_eq!(pull["changes"][0]["key"], "102");

    pg_manager.stop_listener(tenant_id);
    gw_task.abort();
    pg_task.abort();
}

// ---------------------------------------------------------------------------
// Real PostgreSQL + pgoutput Black-Box Initial Snapshot & must_refetch E2E
// ---------------------------------------------------------------------------

struct RealPostgresCluster {
    data_dir: PathBuf,
    bin_dir: PathBuf,
    port: u16,
}

impl RealPostgresCluster {
    fn start() -> Option<Self> {
        let bin_dir = match std::env::var("POSTGRES_BIN") {
            Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
            _ => discover_pg_bin()?,
        };
        for bin in ["initdb", "pg_ctl", "psql"] {
            if !bin_dir.join(bin).is_file() {
                return None;
            }
        }
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());

        let base = if Path::new("/tmp").is_dir() {
            PathBuf::from("/tmp")
        } else {
            std::env::temp_dir()
        };
        static SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let data_dir = base.join(format!(
            "sc-snap-pg-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&data_dir).ok()?;

        if !Command::new(bin_dir.join("initdb"))
            .args([
                "-D",
                data_dir.to_str()?,
                "--username=postgres",
                "--auth=trust",
                "--no-sync",
            ])
            .output()
            .ok()?
            .status
            .success()
        {
            let _ = std::fs::remove_dir_all(&data_dir);
            return None;
        }
        let listener = StdTcpListener::bind(("127.0.0.1", 0)).ok()?;
        let port = listener.local_addr().ok()?.port();
        drop(listener);

        if !Command::new(bin_dir.join("pg_ctl"))
            .args([
                "-D",
                data_dir.to_str()?,
                "-l",
                data_dir.join("pg.log").to_str()?,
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
            .ok()?
            .status
            .success()
        {
            let _ = std::fs::remove_dir_all(&data_dir);
            return None;
        }

        let pg = Self {
            data_dir,
            bin_dir,
            port,
        };
        let ver_num: i32 = pg
            .try_psql("SHOW server_version_num")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        if ver_num < 180_000 {
            return None;
        }
        if pg
            .try_psql("SELECT pg_create_logical_replication_slot('snap_probe', 'pgoutput')")
            .is_err()
        {
            return None;
        }
        let _ = pg.try_psql("SELECT pg_drop_replication_slot('snap_probe')");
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
}

impl Drop for RealPostgresCluster {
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

fn discover_pg_bin() -> Option<PathBuf> {
    for pg18 in [
        "/opt/homebrew/opt/postgresql@18/bin",
        "/usr/lib/postgresql/18/bin",
    ] {
        let dir = PathBuf::from(pg18);
        if dir.join("initdb").is_file() {
            return Some(dir);
        }
    }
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
            let c = entry.path().join("bin");
            if c.join("initdb").is_file() {
                return Some(c);
            }
        }
    }
    None
}

#[tokio::test]
async fn real_postgres_pgoutput_initial_snapshot_and_must_refetch_e2e() {
    let Some(pg) = RealPostgresCluster::start() else {
        eprintln!("skipping real PostgreSQL initial snapshot E2E: no local PostgreSQL");
        return;
    };
    pg.try_psql(
        "CREATE TABLE public.tasks (
           id uuid DEFAULT uuidv7() PRIMARY KEY,
           title text NOT NULL,
           org_id text NOT NULL,
           virtual_summary text GENERATED ALWAYS AS (org_id || ':' || title) VIRTUAL,
           secret text NOT NULL DEFAULT ''
         );
         INSERT INTO public.tasks (title, org_id, secret) VALUES
           ('Pre-existing 1', 'org-1', 'hide-1'),
           ('Pre-existing Other', 'org-2', 'hide-2');
         CREATE PUBLICATION supabase_realtime FOR TABLE public.tasks;",
    )
    .unwrap();

    let l = StdTcpListener::bind(("127.0.0.1", 0)).unwrap();
    let gw_port = l.local_addr().unwrap().port();
    drop(l);

    let mut gw = Command::new(env!("CARGO_BIN_EXE_supacloud-realtime-gateway"))
        .env("REALTIME_BIND_HOST", "127.0.0.1")
        .env("REALTIME_PORT", gw_port.to_string())
        .env("REALTIME_CONTROL_TOKEN", CONTROL_TOKEN)
        .env("RUST_LOG", "error")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let http = reqwest::Client::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        if let Ok(r) = http
            .get(format!("http://127.0.0.1:{gw_port}/healthcheck"))
            .send()
            .await
        {
            if r.status() == 200 {
                break;
            }
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    http.post(format!("http://127.0.0.1:{gw_port}/api/tenants"))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "id": "real-snap",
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

    http.post(format!(
        "http://127.0.0.1:{gw_port}/api/tenants/real-snap/shapes"
    ))
    .bearer_auth(CONTROL_TOKEN)
    .json(&json!({
        "shape_key": "org1-tasks",
        "schema": "public",
        "table": "tasks",
        "where_eq": { "org_id": "org-1" },
        "columns": ["id", "title", "org_id"],
        "max_buffer": 2
    }))
    .send()
    .await
    .unwrap();

    let jwt = hs256_jwt("authenticated", "u1");
    let (mut ws, _) = connect_async(format!(
        "ws://127.0.0.1:{gw_port}/realtime/v1/shapes/real-snap/org1-tasks?apikey={jwt}&offset=0"
    ))
    .await
    .unwrap();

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
    assert_eq!(first["event"], "shape_snapshot");
    assert_eq!(first["row_count"], 1);
    assert_eq!(first["rows"][0]["record"]["title"], "Pre-existing 1");
    assert!(first["rows"][0]["record"].get("secret").is_none());

    let _ = ws.close(None).await;
    let _ = gw.kill();
    let _ = gw.wait();
}
