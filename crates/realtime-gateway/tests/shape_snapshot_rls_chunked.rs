//! End-to-end tests for PostgreSQL 18+ ShapeStreamHub:
//! 1. Multi-chunk WebSocket snapshot streaming (`?chunk_size=N`) over an exported
//!    point-in-time `REPEATABLE READ` snapshot + `known_keys` seeding across all chunks.
//! 2. HTTP keyset cursor continuation (`/snapshot?limit=N&cursor=...&snapshot_id=...`)
//!    with MVCC isolation against mid-pagination mutations and cross-subscriber hijack defense.
//! 3. Subscriber JWT Row-Level Security (`SnapshotRlsContext`) across WebSocket (`apikey`),
//!    HTTP (`X-Subscriber-Jwt`), and PGv3 wire-protocol verification of
//!    `pg_export_snapshot()`, `SET TRANSACTION SNAPSHOT`, `set_config('role', ...)`,
//!    and composite PK tuple keyset `(t."org_id", t."id") > (...)`.

use base64::Engine as _;
use futures_util::StreamExt;
use hmac::{Hmac, Mac};
use parking_lot::Mutex;
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use supacloud_realtime_gateway::{
    create_router, AppState, ChannelHub, CrdtRoomHub, MemoryShapeSnapshotProvider,
    MemoryShapeStreamStore, PostgresListenerManager, PostgresShapeSnapshotProvider,
    ShapePersistenceConfig, ShapeStreamHub, TenantRegistry,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::connect_async;

const CONTROL_TOKEN: &str = "rls-chunk-control-token";
const TENANT_SECRET: &str = "rls-chunk-jwt-secret-at-least-32-chars-long";

const OID_BOOL: i32 = 16;
const OID_TEXT: i32 = 25;
const OID_INT4: i32 = 23;
const OID_TEXT_ARRAY: i32 = 1009;
const OID_JSONB: i32 = 3802;

fn sign_jwt_with_secret(secret: &str, role: &str, sub: &str, email: &str) -> String {
    let header =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"alg":"HS256","typ":"JWT"}"#);
    let exp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 3600;
    let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
        json!({
            "role": role,
            "sub": sub,
            "email": email,
            "exp": exp,
        })
        .to_string(),
    );
    let input = format!("{header}.{payload}");
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(input.as_bytes());
    let sig = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{input}.{sig}")
}

fn sign_jwt(role: &str, sub: &str) -> String {
    sign_jwt_with_secret(TENANT_SECRET, role, sub, &format!("{sub}@example.com"))
}

async fn boot_memory_gateway(
    tenant_id: &str,
    max_buffer: usize,
) -> (
    u16,
    Arc<ShapeStreamHub>,
    Arc<MemoryShapeSnapshotProvider>,
    tokio::task::JoinHandle<()>,
) {
    let registry = TenantRegistry::new(Some(TENANT_SECRET.to_owned()));
    registry.register(
        supacloud_realtime_gateway::TenantConfig::from_registration(json!({
            "id": tenant_id,
            "jwt_secret": TENANT_SECRET,
        }))
        .unwrap(),
    );
    let hub = ChannelHub::new();
    let pg_manager = PostgresListenerManager::new(hub.clone());
    let crdt_hub = CrdtRoomHub::new();
    let store = MemoryShapeStreamStore::new();
    let shape_hub = ShapeStreamHub::with_store(
        store,
        ShapePersistenceConfig {
            debounce: Duration::from_millis(10),
            idle_evict_after: Duration::from_secs(60),
            max_snapshot_rows: 1000,
        },
    );
    let snap = MemoryShapeSnapshotProvider::new();
    shape_hub.set_snapshot_provider(snap.clone());

    let app = create_router(AppState {
        registry,
        hub,
        pg_manager,
        crdt_hub,
        shape_hub: shape_hub.clone(),
        control_token: CONTROL_TOKEN.to_owned(),
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let http = reqwest::Client::new();
    let res = http
        .post(format!(
            "http://127.0.0.1:{port}/api/tenants/{tenant_id}/shapes"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "shape_key": "org1-tasks",
            "schema": "public",
            "table": "tasks",
            "where_eq": { "org_id": "org-1" },
            "columns": ["id", "title", "org_id", "owner_id"],
            "max_buffer": max_buffer
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);

    (port, shape_hub, snap, task)
}

#[tokio::test]
async fn websocket_chunked_streaming_delivers_all_chunks_and_tracks_known_keys_across_chunks() {
    let (port, shape_hub, snap, task) = boot_memory_gateway("t-chunk", 64).await;

    for i in 1..=5 {
        snap.upsert_row(
            "t-chunk",
            "public",
            "tasks",
            &format!("k{i}"),
            json!({
                "id": format!("k{i}"),
                "title": format!("Task {i}"),
                "org_id": "org-1",
                "owner_id": "u-alice",
                "secret": "never-leak"
            }),
        );
    }
    snap.set_current_lsn(Some("0/2000"));

    // Also stage one concurrent post-snapshot WAL event (`0/2050` > `0/2000`)
    shape_hub
        .ingest_wal_change(
            "t-chunk",
            &json!({
                "_lsn": "0/2050",
                "action": "I",
                "schema": "public",
                "table": "tasks",
                "columns": [
                    {"name": "id", "type": "text", "value": "k6"},
                    {"name": "title", "type": "text", "value": "Post-Snapshot 6"},
                    {"name": "org_id", "type": "text", "value": "org-1"},
                    {"name": "owner_id", "type": "text", "value": "u-alice"}
                ],
                "pk": [{"name": "id", "type": "text"}]
            }),
        )
        .await
        .unwrap();

    let jwt = sign_jwt("authenticated", "u-alice");
    let (mut ws, _) = connect_async(format!(
        "ws://127.0.0.1:{port}/realtime/v1/shapes/t-chunk/org1-tasks?apikey={jwt}&offset=0&chunk_size=2"
    ))
    .await
    .unwrap();

    // Expect 3 `shape_snapshot` chunks: [k1, k2], [k3, k4], [k5]
    let mut collected_keys = Vec::new();
    for expected_idx in 0..3 {
        let frame_txt = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        let frame: Value = serde_json::from_str(&frame_txt).unwrap();
        assert_eq!(frame["event"], "shape_snapshot");
        assert_eq!(frame["chunk_index"], expected_idx);
        assert_eq!(frame["offset"], 0);
        assert_eq!(frame["truncated"], false);
        let expected_more = expected_idx < 2;
        assert_eq!(frame["has_more"], expected_more);
        for row in frame["rows"].as_array().unwrap() {
            assert!(row["record"].get("secret").is_none());
            collected_keys.push(row["key"].as_str().unwrap().to_owned());
        }
    }
    assert_eq!(collected_keys, vec!["k1", "k2", "k3", "k4", "k5"]);

    // Followed immediately by post-snapshot delta `k6` (`offset = 1`) and `shape_up_to_date`!
    let delta: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(delta["event"], "shape_change");
    assert_eq!(delta["change"]["key"], "k6");
    assert_eq!(delta["change"]["offset"], 1);

    let up: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(up["event"], "shape_up_to_date");
    assert_eq!(up["offset"], 1);

    // And a REPLICA IDENTITY DEFAULT DELETE on chunk-2 row `k5` is delivered!
    shape_hub
        .ingest_wal_change(
            "t-chunk",
            &json!({
                "_lsn": "0/2100",
                "action": "D",
                "schema": "public",
                "table": "tasks",
                "identity": [{"name": "id", "type": "text", "value": "k5"}],
                "pk": [{"name": "id", "type": "text"}]
            }),
        )
        .await
        .unwrap();

    let del_frame: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(del_frame["event"], "shape_change");
    assert_eq!(del_frame["change"]["op"], "delete");
    assert_eq!(del_frame["change"]["key"], "k5");

    let _ = ws.close(None).await;
    task.abort();
}

#[tokio::test]
async fn rls_jwt_isolates_subscribers_and_http_exported_snapshot_cursor_prevents_hijack_and_skew() {
    let (port, _shape_hub, snap, task) = boot_memory_gateway("t-rls", 64).await;
    snap.set_rls_owner_column("t-rls", "public", "tasks", "owner_id");
    snap.set_current_lsn(Some("0/3000"));

    // Seed 3 Alice rows + 2 Bob rows
    for (k, owner) in [
        ("a1", "u-alice"),
        ("a2", "u-alice"),
        ("a3", "u-alice"),
        ("b1", "u-bob"),
        ("b2", "u-bob"),
    ] {
        snap.upsert_row(
            "t-rls",
            "public",
            "tasks",
            k,
            json!({
                "id": k,
                "title": format!("Row {k}"),
                "org_id": "org-1",
                "owner_id": owner
            }),
        );
    }

    let alice_jwt = sign_jwt("authenticated", "u-alice");
    let bob_jwt = sign_jwt("authenticated", "u-bob");
    let service_jwt = sign_jwt("service_role", "svc");
    let forged_jwt = sign_jwt_with_secret(
        "wrong-secret-wrong-secret-wrong-secret-32",
        "authenticated",
        "u-alice",
        "a@b.c",
    );

    // 1. Forged `X-Subscriber-Jwt` on HTTP `/snapshot` fails closed with 401!
    let http = reqwest::Client::new();
    let bad_res = http
        .get(format!(
            "http://127.0.0.1:{port}/api/tenants/t-rls/shapes/org1-tasks/snapshot?limit=2"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .header("x-subscriber-jwt", &forged_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_res.status(), 401);

    // 2. Alice pulls Page 1 (`limit=2`) under her RLS JWT -> sees only `[a1, a2]` + `has_more = true`
    let p1: Value = http
        .get(format!(
            "http://127.0.0.1:{port}/api/tenants/t-rls/shapes/org1-tasks/snapshot?limit=2"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .header("x-subscriber-jwt", &alice_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(p1["snapshot"]["row_count"], 2);
    assert_eq!(p1["snapshot"]["has_more"], true);
    assert_eq!(p1["snapshot"]["rls_role"], "authenticated");
    assert_eq!(p1["snapshot"]["rows"][0]["key"], "a1");
    assert_eq!(p1["snapshot"]["rows"][1]["key"], "a2");
    let cursor1 = p1["snapshot"]["next_cursor"].as_str().unwrap().to_owned();
    let snap_id = p1["snapshot"]["snapshot_id"].as_str().unwrap().to_owned();

    // 3. Mutate underlying table mid-pagination (`a2_mid` inserted between `a2` and `a3`):
    //    exported MVCC snapshot lease MUST stay frozen at Page 1's point-in-time!
    snap.upsert_row(
        "t-rls",
        "public",
        "tasks",
        "a2_mid",
        json!({"id": "a2_mid", "title": "Mid Insert", "org_id": "org-1", "owner_id": "u-alice"}),
    );

    // 4. Bob tries to hijack Alice's `snapshot_id` lease -> rejected (`400 Bad Request`)!
    let hijack = http
        .get(format!(
            "http://127.0.0.1:{port}/api/tenants/t-rls/shapes/org1-tasks/snapshot?limit=2&cursor={cursor1}&snapshot_id={snap_id}"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .header("x-subscriber-jwt", &bob_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(hijack.status(), 400);

    // 5. Alice pulls Page 2 (`cursor1` + `snap_id`) -> gets strictly `[a3]` (`a2_mid` excluded by MVCC!)
    let p2: Value = http
        .get(format!(
            "http://127.0.0.1:{port}/api/tenants/t-rls/shapes/org1-tasks/snapshot?limit=2&cursor={cursor1}&snapshot_id={snap_id}&chunk_index=1"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .header("x-subscriber-jwt", &alice_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(p2["snapshot"]["chunk_index"], 1);
    assert_eq!(p2["snapshot"]["has_more"], false);
    assert_eq!(p2["snapshot"]["row_count"], 1);
    assert_eq!(p2["snapshot"]["rows"][0]["key"], "a3");

    // 6. WebSocket with Bob's JWT sees strictly `[b1, b2]`, while `service_role` sees all 6 rows!
    let (mut bob_ws, _) = connect_async(format!(
        "ws://127.0.0.1:{port}/realtime/v1/shapes/t-rls/org1-tasks?apikey={bob_jwt}&offset=0"
    ))
    .await
    .unwrap();
    let bob_snap: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(3), bob_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    let bob_keys: Vec<&str> = bob_snap["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["key"].as_str().unwrap())
        .collect();
    assert_eq!(bob_keys, vec!["b1", "b2"]);

    let (mut svc_ws, _) = connect_async(format!(
        "ws://127.0.0.1:{port}/realtime/v1/shapes/t-rls/org1-tasks?apikey={service_jwt}&offset=0"
    ))
    .await
    .unwrap();
    let svc_snap: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(3), svc_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(svc_snap["row_count"], 6);

    let _ = bob_ws.close(None).await;
    let _ = svc_ws.close(None).await;
    task.abort();
}

// ---------------------------------------------------------------------------
// Minimal PGv3 Wire Server Verifying `pg_export_snapshot()`,
// `SET TRANSACTION SNAPSHOT`, `set_config('role', ...)`, and Composite Keyset SQL
// ---------------------------------------------------------------------------

#[derive(Default)]
struct RlsWireState {
    set_snapshot_calls: AtomicUsize,
    last_rls_role: Mutex<String>,
    last_rls_sub: Mutex<String>,
    select_sqls: Mutex<Vec<String>>,
    select_params: Mutex<Vec<Vec<String>>>,
}

fn pg_msg(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + body.len());
    out.push(tag);
    out.extend_from_slice(&((body.len() + 4) as i32).to_be_bytes());
    out.extend_from_slice(body);
    out
}

fn pg_ready(tx_status: u8) -> Vec<u8> {
    pg_msg(b'Z', &[tx_status])
}

fn pg_cmd(tag: &str) -> Vec<u8> {
    let mut b = Vec::with_capacity(tag.len() + 1);
    b.extend_from_slice(tag.as_bytes());
    b.push(0);
    pg_msg(b'C', &b)
}

enum Cell {
    Bool(bool),
    Int4(i32),
    Text(String),
    Jsonb(Value),
    TextArray(Vec<String>),
}

fn row_desc(cols: &[(&str, i32)], fmts: &[i16]) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&(cols.len() as i16).to_be_bytes());
    for (idx, (name, oid)) in cols.iter().enumerate() {
        let fmt = fmts
            .get(idx)
            .copied()
            .or_else(|| fmts.first().copied())
            .unwrap_or(0);
        p.extend_from_slice(name.as_bytes());
        p.push(0);
        p.extend_from_slice(&0_i32.to_be_bytes());
        p.extend_from_slice(&0_i16.to_be_bytes());
        p.extend_from_slice(&oid.to_be_bytes());
        p.extend_from_slice(&(-1_i16).to_be_bytes());
        p.extend_from_slice(&(-1_i32).to_be_bytes());
        p.extend_from_slice(&fmt.to_be_bytes());
    }
    pg_msg(b'T', &p)
}

fn encode_row(cells: &[Cell], fmts: &[i16]) -> Vec<u8> {
    let mut p = Vec::new();
    p.extend_from_slice(&(cells.len() as i16).to_be_bytes());
    for (idx, c) in cells.iter().enumerate() {
        let bin = fmts
            .get(idx)
            .copied()
            .or_else(|| fmts.first().copied())
            .unwrap_or(0)
            == 1;
        let bytes = match c {
            Cell::Bool(v) => {
                if bin {
                    vec![u8::from(*v)]
                } else {
                    vec![if *v { b't' } else { b'f' }]
                }
            }
            Cell::Int4(v) => {
                if bin {
                    v.to_be_bytes().to_vec()
                } else {
                    v.to_string().into_bytes()
                }
            }
            Cell::Text(s) => s.as_bytes().to_vec(),
            Cell::Jsonb(v) => {
                let raw = serde_json::to_vec(v).unwrap();
                if bin {
                    let mut out = Vec::with_capacity(1 + raw.len());
                    out.push(1);
                    out.extend_from_slice(&raw);
                    out
                } else {
                    raw
                }
            }
            Cell::TextArray(items) => {
                if bin {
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
                } else {
                    format!("{{{}}}", items.join(",")).into_bytes()
                }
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
    let out = String::from_utf8_lossy(&buf[start..*pos]).into_owned();
    if *pos < buf.len() {
        *pos += 1;
    }
    out
}

async fn serve_rls_wire_conn(
    mut sock: TcpStream,
    st: Arc<RlsWireState>,
) -> Result<(), std::io::Error> {
    let mut len_buf = [0_u8; 4];
    sock.read_exact(&mut len_buf).await?;
    let startup_len = i32::from_be_bytes(len_buf) as usize;
    let mut startup = vec![0_u8; startup_len - 4];
    sock.read_exact(&mut startup).await?;
    if startup.len() >= 4
        && i32::from_be_bytes([startup[0], startup[1], startup[2], startup[3]]) == 80_877_103
    {
        sock.write_all(b"N").await?;
        sock.read_exact(&mut len_buf).await?;
        let l2 = i32::from_be_bytes(len_buf) as usize;
        let mut s2 = vec![0_u8; l2 - 4];
        sock.read_exact(&mut s2).await?;
    }

    let mut init = Vec::new();
    init.extend_from_slice(&pg_msg(b'R', &0_i32.to_be_bytes()));
    for (k, v) in [
        ("server_version", "18.6"),
        ("client_encoding", "UTF8"),
        ("DateStyle", "ISO, MDY"),
    ] {
        let mut b = Vec::new();
        b.extend_from_slice(k.as_bytes());
        b.push(0);
        b.extend_from_slice(v.as_bytes());
        b.push(0);
        init.extend_from_slice(&pg_msg(b'S', &b));
    }
    init.extend_from_slice(&pg_msg(b'K', &[0, 0, 1, 1, 0, 0, 2, 2]));
    init.extend_from_slice(&pg_ready(b'I'));
    sock.write_all(&init).await?;

    let mut stmts: HashMap<String, String> = HashMap::new();
    let mut portals: HashMap<String, (String, Vec<String>, Vec<i16>)> = HashMap::new();
    let mut in_tx = false;

    loop {
        let mut hdr = [0_u8; 5];
        if sock.read_exact(&mut hdr).await.is_err() {
            return Ok(());
        }
        let tag = hdr[0];
        let blen =
            (i32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize).saturating_sub(4);
        let mut body = vec![0_u8; blen];
        sock.read_exact(&mut body).await?;

        match tag {
            b'X' => return Ok(()),
            b'Q' => {
                let mut p = 0;
                let sql = read_cstr(&body, &mut p);
                if sql.contains("SET TRANSACTION SNAPSHOT '00000003-00000099-1'") {
                    st.set_snapshot_calls.fetch_add(1, Ordering::AcqRel);
                }
                if sql.contains("BEGIN") {
                    in_tx = true;
                }
                if sql.contains("COMMIT") || sql.contains("ROLLBACK") {
                    in_tx = false;
                }
                let mut out = pg_cmd("OK");
                out.extend_from_slice(&pg_ready(if in_tx { b'T' } else { b'I' }));
                sock.write_all(&out).await?;
            }
            b'P' => {
                let mut p = 0;
                let name = read_cstr(&body, &mut p);
                let sql = read_cstr(&body, &mut p);
                stmts.insert(name, sql);
                sock.write_all(&pg_msg(b'1', &[])).await?;
            }
            b'D' => {
                let kind = body[0];
                let mut p = 1;
                let name = read_cstr(&body, &mut p);
                let (sql, fmts): (String, Vec<i16>) = if kind == b'S' {
                    (stmts.get(&name).cloned().unwrap_or_default(), vec![])
                } else {
                    portals
                        .get(&name)
                        .map(|(s, _, f)| (s.clone(), f.clone()))
                        .unwrap_or_default()
                };
                let (oids, cols): (Vec<i32>, Vec<(&str, i32)>) =
                    if sql.contains("pg_export_snapshot()::text") {
                        (
                            vec![OID_TEXT, OID_TEXT, OID_TEXT],
                            vec![
                                ("snapshot_lsn", OID_TEXT),
                                ("exported_snapshot_id", OID_TEXT),
                                ("rls_enabled", OID_BOOL),
                                ("target_role_exists", OID_BOOL),
                                ("attname", OID_TEXT),
                                ("col_type", OID_TEXT),
                                ("pk_ord", OID_INT4),
                                ("att_generated", OID_TEXT),
                            ],
                        )
                    } else if sql.contains("set_config('role'") {
                        (
                            vec![OID_TEXT, OID_TEXT, OID_TEXT, OID_TEXT],
                            vec![
                                ("c1", OID_TEXT),
                                ("c2", OID_TEXT),
                                ("c3", OID_TEXT),
                                ("c4", OID_TEXT),
                                ("c5", OID_TEXT),
                            ],
                        )
                    } else if sql.contains("> (($2::text)::text, ($3::text)::integer)") {
                        (
                            vec![OID_TEXT, OID_TEXT, OID_TEXT],
                            vec![
                                ("row_key", OID_TEXT),
                                ("row_json", OID_JSONB),
                                ("key_tuple", OID_TEXT_ARRAY),
                            ],
                        )
                    } else {
                        (
                            vec![OID_TEXT],
                            vec![
                                ("row_key", OID_TEXT),
                                ("row_json", OID_JSONB),
                                ("key_tuple", OID_TEXT_ARRAY),
                            ],
                        )
                    };
                let mut out = Vec::new();
                if kind == b'S' {
                    let mut pb = Vec::new();
                    pb.extend_from_slice(&(oids.len() as i16).to_be_bytes());
                    for oid in oids {
                        pb.extend_from_slice(&oid.to_be_bytes());
                    }
                    out.extend_from_slice(&pg_msg(b't', &pb));
                }
                out.extend_from_slice(&row_desc(&cols, &fmts));
                sock.write_all(&out).await?;
            }
            b'B' => {
                let mut p = 0;
                let pname = read_cstr(&body, &mut p);
                let sname = read_cstr(&body, &mut p);
                let npf = i16::from_be_bytes([body[p], body[p + 1]]) as usize;
                p += 2 + npf * 2;
                let np = i16::from_be_bytes([body[p], body[p + 1]]) as usize;
                p += 2;
                let mut params = Vec::with_capacity(np);
                for _ in 0..np {
                    let pl = i32::from_be_bytes([body[p], body[p + 1], body[p + 2], body[p + 3]]);
                    p += 4;
                    if pl >= 0 {
                        let ul = pl as usize;
                        params.push(String::from_utf8_lossy(&body[p..p + ul]).into_owned());
                        p += ul;
                    } else {
                        params.push(String::new());
                    }
                }
                let nrf = i16::from_be_bytes([body[p], body[p + 1]]) as usize;
                p += 2;
                let mut fmts = Vec::with_capacity(nrf);
                for _ in 0..nrf {
                    fmts.push(i16::from_be_bytes([body[p], body[p + 1]]));
                    p += 2;
                }
                let sql = stmts.get(&sname).cloned().unwrap_or_default();
                portals.insert(pname, (sql, params, fmts));
                sock.write_all(&pg_msg(b'2', &[])).await?;
            }
            b'E' => {
                let mut p = 0;
                let pname = read_cstr(&body, &mut p);
                let mut out = Vec::new();
                if let Some((sql, params, fmts)) = portals.get(&pname) {
                    if sql.contains("pg_export_snapshot()::text") {
                        for (col, typ, pk_ord) in [
                            ("org_id", "text", 1),
                            ("id", "integer", 2),
                            ("title", "text", 0),
                        ] {
                            out.extend_from_slice(&encode_row(
                                &[
                                    Cell::Text("0/9000".into()),
                                    Cell::Text("00000003-00000099-1".into()),
                                    Cell::Bool(true),
                                    Cell::Bool(true),
                                    Cell::Text(col.into()),
                                    Cell::Text(typ.into()),
                                    Cell::Int4(pk_ord),
                                    Cell::Text(String::new()),
                                ],
                                fmts,
                            ));
                        }
                        out.extend_from_slice(&pg_cmd("SELECT 3"));
                    } else if sql.contains("set_config('role'") {
                        *st.last_rls_role.lock() = params.get(1).cloned().unwrap_or_default();
                        *st.last_rls_sub.lock() = params.get(2).cloned().unwrap_or_default();
                        out.extend_from_slice(&encode_row(
                            &[
                                Cell::Text("ok".into()),
                                Cell::Text("ok".into()),
                                Cell::Text("ok".into()),
                                Cell::Text("ok".into()),
                                Cell::Text("ok".into()),
                            ],
                            fmts,
                        ));
                        out.extend_from_slice(&pg_cmd("SELECT 1"));
                    } else if sql.contains("AS row_key,") {
                        st.select_sqls.lock().push(sql.clone());
                        st.select_params.lock().push(params.clone());
                        if params.len() == 1 {
                            // Page 1 (`limit = 1`, fetch_limit = 2 -> return 2 rows so `has_more = true`)
                            for id in [10, 20] {
                                out.extend_from_slice(&encode_row(
                                    &[
                                        Cell::Text(format!("org-1:{id}")),
                                        Cell::Jsonb(json!({"org_id": "org-1", "id": id, "title": format!("T{id}")})),
                                        Cell::TextArray(vec!["org-1".into(), id.to_string()]),
                                    ],
                                    fmts,
                                ));
                            }
                            out.extend_from_slice(&pg_cmd("SELECT 2"));
                        } else {
                            // Page 2 (`after_key_tuple = ["org-1", "10"]` -> return 1 row so `has_more = false`)
                            out.extend_from_slice(&encode_row(
                                &[
                                    Cell::Text("org-1:20".into()),
                                    Cell::Jsonb(
                                        json!({"org_id": "org-1", "id": 20, "title": "T20"}),
                                    ),
                                    Cell::TextArray(vec!["org-1".into(), "20".into()]),
                                ],
                                fmts,
                            ));
                            out.extend_from_slice(&pg_cmd("SELECT 1"));
                        }
                    }
                }
                sock.write_all(&out).await?;
            }
            b'S' => {
                sock.write_all(&pg_ready(if in_tx { b'T' } else { b'I' }))
                    .await?;
            }
            b'C' => {
                sock.write_all(&pg_msg(b'3', &[])).await?;
            }
            _ => {}
        }
    }
}

#[tokio::test]
async fn pgv3_wire_verifies_pg_export_snapshot_set_transaction_snapshot_rls_role_and_composite_keyset(
) {
    let wire_state = Arc::new(RlsWireState::default());
    let pg_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let pg_port = pg_listener.local_addr().unwrap().port();
    let ws_clone = wire_state.clone();
    let pg_task = tokio::spawn(async move {
        while let Ok((sock, _)) = pg_listener.accept().await {
            let s = ws_clone.clone();
            tokio::spawn(async move {
                let _ = serve_rls_wire_conn(sock, s).await;
            });
        }
    });

    let registry = TenantRegistry::new(Some(TENANT_SECRET.to_owned()));
    registry.register(
        supacloud_realtime_gateway::TenantConfig::from_registration(json!({
            "id": "wire-rls",
            "jwt_secret": TENANT_SECRET,
            "db_host": "127.0.0.1",
            "db_port": pg_port,
            "db_name": "postgres",
            "db_user": "postgres",
            "db_password": ""
        }))
        .unwrap(),
    );
    let provider = PostgresShapeSnapshotProvider::new(registry);

    let mut where_eq = HashMap::new();
    where_eq.insert("org_id".to_owned(), json!("org-1"));
    let def = supacloud_realtime_gateway::ShapeDefinition {
        tenant_id: "wire-rls".into(),
        shape_key: "org1-tasks".into(),
        schema: "public".into(),
        table: "tasks".into(),
        where_eq,
        columns: vec!["org_id".into(), "id".into(), "title".into()],
        max_buffer: 64,
    };
    let rls = supacloud_realtime_gateway::SnapshotRlsContext::from_verified_claims(json!({
        "role": "authenticated",
        "sub": "u-alice",
        "email": "alice@example.com"
    }));

    // Page 1 (`max_rows = 1`) exports snapshot `00000003-00000099-1` and enforces RLS `authenticated` / `u-alice`
    let page1 = supacloud_realtime_gateway::ShapeSnapshotProvider::query_table_snapshot_page(
        provider.as_ref(),
        "wire-rls",
        &def,
        supacloud_realtime_gateway::SnapshotPageRequest {
            max_rows: 1,
            cursor: None,
            snapshot_id: None,
            rls: Some(rls.clone()),
            export_lease_if_truncated: true,
        },
    )
    .await
    .unwrap();
    assert_eq!(page1.rows.len(), 1);
    assert_eq!(page1.rows[0].key, "org-1:10");
    assert!(page1.has_more);
    assert_eq!(page1.rls_role.as_deref(), Some("authenticated"));
    assert_eq!(*wire_state.last_rls_role.lock(), "authenticated");
    assert_eq!(*wire_state.last_rls_sub.lock(), "u-alice");

    // Page 2 imports `SET TRANSACTION SNAPSHOT '00000003-00000099-1'` and runs composite tuple keyset seek!
    let page2 = supacloud_realtime_gateway::ShapeSnapshotProvider::query_table_snapshot_page(
        provider.as_ref(),
        "wire-rls",
        &def,
        supacloud_realtime_gateway::SnapshotPageRequest {
            max_rows: 1,
            cursor: page1.next_cursor,
            snapshot_id: page1.snapshot_id,
            rls: Some(rls),
            export_lease_if_truncated: true,
        },
    )
    .await
    .unwrap();
    assert_eq!(page2.rows.len(), 1);
    assert_eq!(page2.rows[0].key, "org-1:20");
    assert!(!page2.has_more);
    assert!(page2.snapshot_id.is_none());
    assert_eq!(wire_state.set_snapshot_calls.load(Ordering::Acquire), 1);

    let sqls = wire_state.select_sqls.lock().clone();
    assert_eq!(sqls.len(), 2);
    assert!(sqls[1].contains("(t.\"org_id\", t.\"id\") > (($2::text)::text, ($3::text)::integer)"));
    assert_eq!(
        wire_state.select_params.lock()[1],
        vec!["org-1".to_string(), "org-1".to_string(), "10".to_string()]
    );

    pg_task.abort();
}

#[tokio::test]
async fn live_cdc_websocket_and_http_pull_enforce_per_subscriber_rls_and_evict_ownership_transfers()
{
    let (port, shape_hub, snap, task) = boot_memory_gateway("t-live-rls", 64).await;
    snap.set_rls_owner_column("t-live-rls", "public", "tasks", "owner_id");
    snap.set_current_lsn(Some("0/4000"));

    // Pre-seed one Alice row `a1` and one Bob row `b1`
    snap.upsert_row(
        "t-live-rls",
        "public",
        "tasks",
        "a1",
        json!({"id": "a1", "title": "Alice Initial", "org_id": "org-1", "owner_id": "u-alice"}),
    );
    snap.upsert_row(
        "t-live-rls",
        "public",
        "tasks",
        "b1",
        json!({"id": "b1", "title": "Bob Initial", "org_id": "org-1", "owner_id": "u-bob"}),
    );

    let alice_jwt = sign_jwt("authenticated", "u-alice");
    let bob_jwt = sign_jwt("authenticated", "u-bob");

    let (mut alice_ws, _) = connect_async(format!(
        "ws://127.0.0.1:{port}/realtime/v1/shapes/t-live-rls/org1-tasks?apikey={alice_jwt}&offset=0"
    ))
    .await
    .unwrap();
    let (mut bob_ws, _) = connect_async(format!(
        "ws://127.0.0.1:{port}/realtime/v1/shapes/t-live-rls/org1-tasks?apikey={bob_jwt}&offset=0"
    ))
    .await
    .unwrap();

    // Drain initial `shape_snapshot` + `shape_up_to_date` on both connections
    for (ws, expected_key) in [(&mut alice_ws, "a1"), (&mut bob_ws, "b1")] {
        let snap_frame: Value = serde_json::from_str(
            &tokio::time::timeout(Duration::from_secs(3), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(snap_frame["event"], "shape_snapshot");
        assert_eq!(snap_frame["row_count"], 1);
        assert_eq!(snap_frame["rows"][0]["key"], expected_key);

        let up_frame: Value = serde_json::from_str(
            &tokio::time::timeout(Duration::from_secs(3), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(up_frame["event"], "shape_up_to_date");
    }

    // 1. Live INSERT of Bob's row `b2`: Bob receives `upsert`, Alice receives NOTHING!
    snap.upsert_row(
        "t-live-rls",
        "public",
        "tasks",
        "b2",
        json!({"id": "b2", "title": "Bob Secret Live", "org_id": "org-1", "owner_id": "u-bob"}),
    );
    shape_hub
        .ingest_wal_change(
            "t-live-rls",
            &json!({
                "_lsn": "0/4100",
                "action": "I",
                "schema": "public",
                "table": "tasks",
                "columns": [
                    {"name": "id", "type": "text", "value": "b2"},
                    {"name": "title", "type": "text", "value": "Bob Secret Live"},
                    {"name": "org_id", "type": "text", "value": "org-1"},
                    {"name": "owner_id", "type": "text", "value": "u-bob"}
                ],
                "pk": [{"name": "id", "type": "text"}]
            }),
        )
        .await
        .unwrap();

    let bob_insert: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(3), bob_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(bob_insert["event"], "shape_change");
    assert_eq!(bob_insert["change"]["key"], "b2");
    assert!(
        tokio::time::timeout(Duration::from_millis(80), alice_ws.next())
            .await
            .is_err(),
        "Alice must never receive Bob's RLS-restricted live INSERT"
    );

    // 2. Live UPDATE transferring `a1` ownership from `u-alice` -> `u-bob`:
    //    Alice MUST receive a synthetic `op = "delete"` eviction (with empty `record`),
    //    while Bob simultaneously receives `op = "update"`!
    snap.upsert_row(
        "t-live-rls",
        "public",
        "tasks",
        "a1",
        json!({"id": "a1", "title": "Transferred to Bob", "org_id": "org-1", "owner_id": "u-bob"}),
    );
    shape_hub
        .ingest_wal_change(
            "t-live-rls",
            &json!({
                "_lsn": "0/4200",
                "action": "U",
                "schema": "public",
                "table": "tasks",
                "columns": [
                    {"name": "id", "type": "text", "value": "a1"},
                    {"name": "title", "type": "text", "value": "Transferred to Bob"},
                    {"name": "org_id", "type": "text", "value": "org-1"},
                    {"name": "owner_id", "type": "text", "value": "u-bob"}
                ],
                "identity": [{"name": "id", "type": "text", "value": "a1"}],
                "pk": [{"name": "id", "type": "text"}]
            }),
        )
        .await
        .unwrap();

    let alice_evict: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(3), alice_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(alice_evict["event"], "shape_change");
    assert_eq!(alice_evict["change"]["op"], "delete");
    assert_eq!(alice_evict["change"]["key"], "a1");
    assert_eq!(alice_evict["change"]["record"], json!({}));

    let bob_gain: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(3), bob_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(bob_gain["event"], "shape_change");
    assert_eq!(bob_gain["change"]["op"], "update");
    assert_eq!(bob_gain["change"]["key"], "a1");
    assert_eq!(bob_gain["change"]["record"]["title"], "Transferred to Bob");

    // 3. Live DELETE of Bob's `b1` (even under REPLICA IDENTITY FULL carrying `title`):
    //    Bob receives stripped `op = "delete"`, Alice receives NOTHING!
    snap.remove_row("t-live-rls", "public", "tasks", "b1");
    shape_hub
        .ingest_wal_change(
            "t-live-rls",
            &json!({
                "_lsn": "0/4300",
                "action": "D",
                "schema": "public",
                "table": "tasks",
                "identity": [
                    {"name": "id", "type": "text", "value": "b1"},
                    {"name": "title", "type": "text", "value": "Bob Private Title"}
                ],
                "pk": [{"name": "id", "type": "text"}]
            }),
        )
        .await
        .unwrap();

    let bob_del: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(3), bob_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(bob_del["event"], "shape_change");
    assert_eq!(bob_del["change"]["op"], "delete");
    assert_eq!(bob_del["change"]["key"], "b1");
    assert_eq!(bob_del["change"]["record"], json!({}));
    assert!(
        tokio::time::timeout(Duration::from_millis(80), alice_ws.next())
            .await
            .is_err(),
        "Alice must never receive Bob's RLS-isolated DELETE"
    );

    // 4. HTTP incremental `/pull?offset=0&snapshot=never` with Alice's `X-Subscriber-Jwt`
    //    must NEVER leak Bob's live `b2` or `a1` upserts!
    let http = reqwest::Client::new();
    let alice_inc_pull: Value = http
        .get(format!(
            "http://127.0.0.1:{port}/api/tenants/t-live-rls/shapes/org1-tasks/pull?offset=0&snapshot=never"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .header("x-subscriber-jwt", &alice_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    for ch in alice_inc_pull["changes"].as_array().unwrap() {
        assert_eq!(
            ch["op"], "delete",
            "Alice incremental HTTP pull must not expose Bob's upserts: {ch}"
        );
        assert_eq!(ch["record"], json!({}));
    }

    let _ = alice_ws.close(None).await;
    let _ = bob_ws.close(None).await;
    task.abort();
}

// ---------------------------------------------------------------------------
// Real PostgreSQL 18 + wal2json End-to-End Integration Test:
// - `pg_export_snapshot()` + `SET TRANSACTION SNAPSHOT` multi-chunk WS & HTTP
// - Mid-pagination MVCC freeze + LSN-aligned post-snapshot delta cutover
// - Cross-subscriber `snapshot_id` hijack rejection
// - Real PostgreSQL RLS (`SET LOCAL` `authenticated` + `request.jwt.claim.sub`)
// - Live `wal2json` CDC per-subscriber RLS isolation, ownership-transfer
//   synthetic `delete` eviction, and `REPLICA IDENTITY FULL` delete sanitization
// ---------------------------------------------------------------------------

struct RealPg18RlsCluster {
    data_dir: std::path::PathBuf,
    bin_dir: std::path::PathBuf,
    port: u16,
}

impl RealPg18RlsCluster {
    fn start() -> Option<Self> {
        let bin_dir = match std::env::var("POSTGRES_BIN") {
            Ok(v) if !v.trim().is_empty() => std::path::PathBuf::from(v),
            _ => discover_pg18_bin()?,
        };
        for bin in ["initdb", "pg_ctl", "psql"] {
            if !bin_dir.join(bin).is_file() {
                return None;
            }
        }
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());

        let base = if std::path::Path::new("/tmp").is_dir() {
            std::path::PathBuf::from("/tmp")
        } else {
            std::env::temp_dir()
        };
        static SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let data_dir = base.join(format!(
            "sc-rls-pg18-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&data_dir).ok()?;

        if !std::process::Command::new(bin_dir.join("initdb"))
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

        let probe = std::net::TcpListener::bind(("127.0.0.1", 0)).ok()?;
        let port = probe.local_addr().ok()?.port();
        drop(probe);

        if !std::process::Command::new(bin_dir.join("pg_ctl"))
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
                     -c wal_level=logical -c max_replication_slots=8 -c max_wal_senders=8 \
                     -c output_plugin_libraries=pgoutput,test_decoding,wal2json",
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

        let cluster = Self {
            data_dir,
            bin_dir,
            port,
        };
        let ver_num: i32 = cluster
            .try_psql("SHOW server_version_num")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        if ver_num < 180_000 {
            return None;
        }
        if cluster
            .try_psql("SELECT pg_create_logical_replication_slot('rls_chunk_probe', 'wal2json')")
            .is_err()
        {
            return None;
        }
        let _ = cluster.try_psql("SELECT pg_drop_replication_slot('rls_chunk_probe')");
        Some(cluster)
    }

    fn try_psql(&self, sql: &str) -> Result<String, String> {
        let out = std::process::Command::new(self.bin_dir.join("psql"))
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

impl Drop for RealPg18RlsCluster {
    fn drop(&mut self) {
        let _ = std::process::Command::new(self.bin_dir.join("pg_ctl"))
            .args([
                "-D",
                self.data_dir.to_str().unwrap_or_default(),
                "-m",
                "immediate",
                "stop",
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

fn discover_pg18_bin() -> Option<std::path::PathBuf> {
    for candidate in [
        "/opt/homebrew/opt/postgresql@18/bin",
        "/usr/lib/postgresql/18/bin",
    ] {
        let dir = std::path::PathBuf::from(candidate);
        if dir.join("initdb").is_file() {
            return Some(dir);
        }
    }
    if let Ok(output) = std::process::Command::new("pg_config")
        .arg("--bindir")
        .output()
    {
        if output.status.success() {
            let dir = std::path::PathBuf::from(String::from_utf8_lossy(&output.stdout).trim());
            if dir.join("initdb").is_file() {
                return Some(dir);
            }
        }
    }
    None
}

#[tokio::test]
async fn real_postgres_18_wal2json_chunked_exported_snapshot_and_subscriber_rls_isolation_e2e() {
    let Some(pg) = RealPg18RlsCluster::start() else {
        eprintln!(
            "skipping real PostgreSQL 18 RLS + chunked snapshot + wal2json E2E: no local PostgreSQL 18/wal2json"
        );
        return;
    };

    pg.try_psql(
        "CREATE ROLE anon NOLOGIN NOINHERIT;
         CREATE ROLE authenticated NOLOGIN NOINHERIT;
         CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
         GRANT anon, authenticated, service_role TO postgres;
         GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

         CREATE TABLE public.rls_tasks (
           org_id text NOT NULL,
           seq_id integer NOT NULL,
           row_uid uuid NOT NULL DEFAULT uuidv7(),
           title text NOT NULL,
           owner_id text NOT NULL,
           secret text NOT NULL DEFAULT '',
           PRIMARY KEY (org_id, seq_id)
         );
         ALTER TABLE public.rls_tasks REPLICA IDENTITY FULL;
         ALTER TABLE public.rls_tasks ENABLE ROW LEVEL SECURITY;
         GRANT SELECT ON public.rls_tasks TO authenticated, service_role;

         CREATE POLICY rls_tasks_subscriber_owner_select ON public.rls_tasks
           FOR SELECT TO authenticated
           USING (owner_id = current_setting('request.jwt.claim.sub', true));

         INSERT INTO public.rls_tasks (org_id, seq_id, title, owner_id, secret) VALUES
           ('org-1', 10, 'Alice 10', 'u-alice', 'sec-a10'),
           ('org-1', 20, 'Alice 20', 'u-alice', 'sec-a20'),
           ('org-1', 30, 'Alice 30', 'u-alice', 'sec-a30'),
           ('org-1', 40, 'Bob 40',   'u-bob',   'sec-b40'),
           ('org-1', 50, 'Bob 50',   'u-bob',   'sec-b50'),
           ('org-2', 99, 'Other Org', 'u-alice', 'sec-o99');

         CREATE PUBLICATION supabase_realtime FOR TABLE public.rls_tasks;",
    )
    .expect("bootstrap PG18 RLS schema");

    let port_probe = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let gw_port = port_probe.local_addr().unwrap().port();
    drop(port_probe);

    let mut gw = std::process::Command::new(env!("CARGO_BIN_EXE_supacloud-realtime-gateway"))
        .env("REALTIME_BIND_HOST", "127.0.0.1")
        .env("REALTIME_PORT", gw_port.to_string())
        .env("REALTIME_CONTROL_TOKEN", CONTROL_TOKEN)
        .env("RUST_LOG", "error")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn realtime-gateway");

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
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    let tenant_id = "real-pg18-rls";
    let reg_tenant = http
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
            "poll_interval_ms": 35
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_tenant.status(), 201);

    let reg_shape = http
        .post(format!(
            "http://127.0.0.1:{gw_port}/api/tenants/{tenant_id}/shapes"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "shape_key": "org1-tasks",
            "schema": "public",
            "table": "rls_tasks",
            "where_eq": { "org_id": "org-1" },
            "columns": ["org_id", "seq_id", "title", "owner_id"],
            "max_buffer": 64
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_shape.status(), 201);

    let alice_jwt = sign_jwt("authenticated", "u-alice");
    let bob_jwt = sign_jwt("authenticated", "u-bob");
    let svc_jwt = sign_jwt("service_role", "svc-admin");

    // 1. Multi-chunk WebSocket snapshot (`?chunk_size=2`) under real PG18 `pg_export_snapshot()`
    //    + `SET TRANSACTION SNAPSHOT` + `SET LOCAL` `authenticated` RLS role!
    let (mut alice_ws, _) = connect_async(format!(
        "ws://127.0.0.1:{gw_port}/realtime/v1/shapes/{tenant_id}/org1-tasks?apikey={alice_jwt}&offset=0&chunk_size=2"
    ))
    .await
    .unwrap();

    let mut alice_snap_keys = Vec::new();
    for expected_chunk in 0..2 {
        let frame: Value = serde_json::from_str(
            &tokio::time::timeout(Duration::from_secs(5), alice_ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(frame["event"], "shape_snapshot");
        assert_eq!(frame["chunk_index"], expected_chunk);
        assert_eq!(frame["rls_role"], "authenticated");
        assert_eq!(frame["has_more"], expected_chunk == 0);
        assert_eq!(frame["truncated"], false);
        for row in frame["rows"].as_array().unwrap() {
            assert!(row["record"].get("secret").is_none());
            assert!(row["record"].get("virtual_label").is_none());
            alice_snap_keys.push(row["key"].as_str().unwrap().to_owned());
        }
    }
    assert_eq!(
        alice_snap_keys,
        vec!["org-1:10", "org-1:20", "org-1:30"],
        "Alice must receive strictly her 3 org-1 rows across 2 exported-snapshot chunks"
    );
    let alice_up: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(5), alice_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(alice_up["event"], "shape_up_to_date");

    // Bob's WebSocket receives strictly `[org-1:40, org-1:50]` in 1 chunk
    let (mut bob_ws, _) = connect_async(format!(
        "ws://127.0.0.1:{gw_port}/realtime/v1/shapes/{tenant_id}/org1-tasks?apikey={bob_jwt}&offset=0&chunk_size=2"
    ))
    .await
    .unwrap();
    let bob_snap: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(5), bob_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(bob_snap["event"], "shape_snapshot");
    assert_eq!(bob_snap["has_more"], false);
    let bob_keys: Vec<&str> = bob_snap["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["key"].as_str().unwrap())
        .collect();
    assert_eq!(bob_keys, vec!["org-1:40", "org-1:50"]);
    let bob_up: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(5), bob_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(bob_up["event"], "shape_up_to_date");

    // `service_role` bypasses RLS and sees all 5 `org-1` rows
    let svc_http_snap: Value = http
        .get(format!(
            "http://127.0.0.1:{gw_port}/api/tenants/{tenant_id}/shapes/org1-tasks/snapshot"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .header("x-subscriber-jwt", &svc_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(svc_http_snap["snapshot"]["row_count"], 5);

    // 2. HTTP multi-page `pg_export_snapshot()` + `SET TRANSACTION SNAPSHOT` MVCC freeze
    //    with concurrent mid-pagination SQL INSERT + cross-subscriber hijack defense!
    let http_p1: Value = http
        .get(format!(
            "http://127.0.0.1:{gw_port}/api/tenants/{tenant_id}/shapes/org1-tasks/snapshot?limit=2"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .header("x-subscriber-jwt", &alice_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(http_p1["snapshot"]["row_count"], 2);
    assert_eq!(http_p1["snapshot"]["has_more"], true);
    let cursor1 = http_p1["snapshot"]["next_cursor"]
        .as_str()
        .unwrap()
        .to_owned();
    let snap_id = http_p1["snapshot"]["snapshot_id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Commit a new Alice row `(org-1, 25)` right between `(org-1, 20)` and `(org-1, 30)`!
    pg.try_psql(
        "INSERT INTO public.rls_tasks (org_id, seq_id, title, owner_id, secret)
         VALUES ('org-1', 25, 'Alice Mid-Page 25', 'u-alice', 'sec-a25');",
    )
    .unwrap();

    // Wait for `wal2json` CDC to deliver `org-1:25` to Alice's live WebSocket (and NOT Bob's!)
    let alice_live_25: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(5), alice_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(alice_live_25["event"], "shape_change");
    assert_eq!(alice_live_25["change"]["op"], "insert");
    assert_eq!(alice_live_25["change"]["key"], "org-1:25");
    assert!(
        tokio::time::timeout(Duration::from_millis(90), bob_ws.next())
            .await
            .is_err(),
        "Bob must never receive Alice's RLS-restricted wal2json INSERT"
    );

    // Bob attempts to hijack Alice's exported PostgreSQL snapshot lease -> 400 Bad Request
    let hijack = http
        .get(format!(
            "http://127.0.0.1:{gw_port}/api/tenants/{tenant_id}/shapes/org1-tasks/snapshot?limit=2&cursor={cursor1}&snapshot_id={snap_id}"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .header("x-subscriber-jwt", &bob_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(hijack.status(), 400);

    // Alice pulls Page 2 using `SET TRANSACTION SNAPSHOT`:
    // `snapshot.rows` stays frozen at Page 1's MVCC snapshot (`[org-1:30]` only!),
    // while `changes` delivers the post-snapshot WAL delta `org-1:25`!
    let http_p2: Value = http
        .get(format!(
            "http://127.0.0.1:{gw_port}/api/tenants/{tenant_id}/shapes/org1-tasks/snapshot?limit=2&cursor={cursor1}&snapshot_id={snap_id}&chunk_index=1"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .header("x-subscriber-jwt", &alice_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(http_p2["snapshot"]["has_more"], false);
    assert_eq!(http_p2["snapshot"]["row_count"], 1);
    assert_eq!(http_p2["snapshot"]["rows"][0]["key"], "org-1:30");
    assert_eq!(http_p2["changes"].as_array().unwrap().len(), 1);
    assert_eq!(http_p2["changes"][0]["key"], "org-1:25");

    // 3. Live `wal2json` INSERT for Bob (`org-1:60`): Bob receives `insert`, Alice receives NOTHING
    pg.try_psql(
        "INSERT INTO public.rls_tasks (org_id, seq_id, title, owner_id, secret)
         VALUES ('org-1', 60, 'Bob Secret Live 60', 'u-bob', 'sec-b60');",
    )
    .unwrap();
    let bob_live_60: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(5), bob_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(bob_live_60["event"], "shape_change");
    assert_eq!(bob_live_60["change"]["op"], "insert");
    assert_eq!(bob_live_60["change"]["key"], "org-1:60");
    assert!(bob_live_60["change"]["record"].get("secret").is_none());
    assert!(
        tokio::time::timeout(Duration::from_millis(90), alice_ws.next())
            .await
            .is_err(),
        "Alice must never receive Bob's RLS-restricted wal2json INSERT"
    );

    // 4. Live `wal2json` ownership-transfer UPDATE (`org-1:10` transferred `u-alice` -> `u-bob`):
    //    Alice receives synthetic `op = "delete"` (`record: {}`), Bob receives `op = "update"`!
    pg.try_psql(
        "UPDATE public.rls_tasks
            SET owner_id = 'u-bob', title = 'Transferred 10 to Bob'
          WHERE org_id = 'org-1' AND seq_id = 10;",
    )
    .unwrap();

    let alice_evict_10: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(5), alice_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(alice_evict_10["event"], "shape_change");
    assert_eq!(alice_evict_10["change"]["op"], "delete");
    assert_eq!(alice_evict_10["change"]["key"], "org-1:10");
    assert_eq!(alice_evict_10["change"]["record"], json!({}));

    let bob_gain_10: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(5), bob_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(bob_gain_10["event"], "shape_change");
    assert_eq!(bob_gain_10["change"]["op"], "update");
    assert_eq!(bob_gain_10["change"]["key"], "org-1:10");
    assert_eq!(
        bob_gain_10["change"]["record"]["title"],
        "Transferred 10 to Bob"
    );

    // 5. Live `wal2json` REPLICA IDENTITY FULL DELETE of Bob's `org-1:40`:
    //    Bob receives sanitized `op = "delete"` (`record: {}`), Alice receives NOTHING!
    pg.try_psql("DELETE FROM public.rls_tasks WHERE org_id = 'org-1' AND seq_id = 40;")
        .unwrap();

    let bob_del_40: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(5), bob_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(bob_del_40["event"], "shape_change");
    assert_eq!(bob_del_40["change"]["op"], "delete");
    assert_eq!(bob_del_40["change"]["key"], "org-1:40");
    assert_eq!(bob_del_40["change"]["record"], json!({}));
    assert!(
        tokio::time::timeout(Duration::from_millis(90), alice_ws.next())
            .await
            .is_err(),
        "Alice must never receive Bob's RLS-restricted wal2json DELETE"
    );

    // 6. Incremental HTTP `/pull?offset=0&snapshot=never` with Alice's `X-Subscriber-Jwt`
    //    exposes Alice's `org-1:25` insert and sanitized delete tombstones, NEVER Bob's rows!
    let alice_pull: Value = http
        .get(format!(
            "http://127.0.0.1:{gw_port}/api/tenants/{tenant_id}/shapes/org1-tasks/pull?offset=0&snapshot=never"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .header("x-subscriber-jwt", &alice_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let mut saw_alice_25 = false;
    for ch in alice_pull["changes"].as_array().unwrap() {
        if ch["op"] != "delete" {
            assert_eq!(
                ch["key"], "org-1:25",
                "Alice incremental HTTP pull must never leak Bob's upserts: {ch}"
            );
            saw_alice_25 = true;
        } else {
            assert_eq!(ch["record"], json!({}));
        }
    }
    assert!(saw_alice_25);

    let _ = alice_ws.close(None).await;
    let _ = bob_ws.close(None).await;
    let _ = gw.kill();
    let _ = gw.wait();
}
