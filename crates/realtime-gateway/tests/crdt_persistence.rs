//! End-to-end integration tests for `CrdtRoomHub` PostgreSQL snapshot persistence,
//! Scale-to-Zero idle room eviction, cold-start auto-recovery, and `supacloud-lite`
//! raw Yjs v1 `bytea` storage & Phoenix binary frame parity.

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use supacloud_realtime_gateway::{
    create_router, AppState, ChannelHub, CrdtPersistenceConfig, CrdtRoomHub, CrdtSnapshotStore,
    MemoryCrdtSnapshotStore, PostgresCrdtSnapshotStore, PostgresListenerManager, ShapeStreamHub,
    TenantConfig, TenantRegistry,
};
use tokio::net::TcpListener;
use tokio_tungstenite::{connect_async, tungstenite::Message as WsMessage};

const CONTROL_TOKEN: &str = "crdt-e2e-control-token";
const TENANT_ID: &str = "tenant-crdt";
const TENANT_SECRET: &str = "crdt-e2e-tenant-jwt-secret-at-least-32-characters";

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

/// Minimal valid Yjs v1 update inserting `text` into shared `Y.Text("doc")` for `client_id`.
fn build_yjs_v1_insert(client_id: u8, text: &str) -> Vec<u8> {
    let doc_name = b"doc";
    let content = text.as_bytes();
    let mut out = Vec::with_capacity(9 + doc_name.len() + content.len());
    out.push(1);
    out.push(1);
    out.push(client_id & 0x7f);
    out.push(0);
    out.push(4);
    out.push(1);
    out.push(doc_name.len() as u8);
    out.extend_from_slice(doc_name);
    out.push(content.len() as u8);
    out.extend_from_slice(content);
    out.push(0);
    out
}

/// Build a Phoenix binary kind-3 `userBroadcastPush` frame with `encoding = 0` (raw binary).
fn encode_phoenix_raw_binary_push(
    join_ref: &str,
    reference: &str,
    topic: &str,
    event: &str,
    payload: &[u8],
) -> Vec<u8> {
    let mut frame = Vec::with_capacity(
        7 + join_ref.len() + reference.len() + topic.len() + event.len() + payload.len(),
    );
    frame.push(3);
    frame.push(join_ref.len() as u8);
    frame.push(reference.len() as u8);
    frame.push(topic.len() as u8);
    frame.push(event.len() as u8);
    frame.push(0); // meta_len = 0
    frame.push(0); // encoding = 0 (raw binary Yjs v1)
    frame.extend_from_slice(join_ref.as_bytes());
    frame.extend_from_slice(reference.as_bytes());
    frame.extend_from_slice(topic.as_bytes());
    frame.extend_from_slice(event.as_bytes());
    frame.extend_from_slice(payload);
    frame
}

/// Decode a Phoenix binary kind-4 `userBroadcast` frame (`[4, topicLen, eventLen, metaLen, encoding, ...]`).
fn decode_phoenix_binary_broadcast(frame: &[u8]) -> (String, String, u8, Vec<u8>) {
    assert!(frame.len() >= 5, "binary broadcast frame too short");
    assert_eq!(frame[0], 4, "expected kind-4 binary userBroadcast");
    let topic_len = frame[1] as usize;
    let event_len = frame[2] as usize;
    let meta_len = frame[3] as usize;
    let encoding = frame[4];
    let header_end = 5 + topic_len + event_len + meta_len;
    assert!(
        frame.len() >= header_end,
        "truncated binary broadcast header"
    );
    let topic = String::from_utf8(frame[5..5 + topic_len].to_vec()).unwrap();
    let event =
        String::from_utf8(frame[5 + topic_len..5 + topic_len + event_len].to_vec()).unwrap();
    let payload = frame[header_end..].to_vec();
    (topic, event, encoding, payload)
}

async fn spawn_gateway_with_store(
    store: Arc<dyn CrdtSnapshotStore>,
    config: CrdtPersistenceConfig,
) -> (u16, Arc<CrdtRoomHub>, tokio::task::JoinHandle<()>) {
    let registry = TenantRegistry::new(None);
    registry.register(
        TenantConfig::from_registration(json!({
            "id": TENANT_ID,
            "jwt_secret": TENANT_SECRET,
            "db_password": "unused"
        }))
        .expect("valid tenant"),
    );
    let hub = ChannelHub::new();
    let pg_manager = PostgresListenerManager::new(hub.clone());
    let crdt_hub = CrdtRoomHub::with_store(store, config);
    let shape_hub = ShapeStreamHub::new();
    let state = AppState {
        registry,
        hub,
        pg_manager,
        crdt_hub: crdt_hub.clone(),
        shape_hub,
        control_token: CONTROL_TOKEN.to_owned(),
    };
    let app = create_router(state);
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let port = listener.local_addr().expect("local addr").port();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (port, crdt_hub, handle)
}

#[tokio::test]
async fn router_phoenix_binary_crdt_and_rest_scale_to_zero_and_cold_start_recover() {
    let store = MemoryCrdtSnapshotStore::new();
    // Seed an initial raw Yjs v1 row written by supacloud-lite under `realtime:doc-shared`
    store.seed_raw(
        TENANT_ID,
        "realtime:doc-shared",
        build_yjs_v1_insert(1, "SeedLite;"),
        1,
    );

    let fast_cfg = CrdtPersistenceConfig {
        debounce: Duration::from_millis(15),
        idle_evict_after: Duration::from_millis(50),
    };
    let (port1, crdt_hub1, server1) = spawn_gateway_with_store(store.clone(), fast_cfg).await;
    let http = reqwest::Client::new();
    let jwt = hs256_jwt("authenticated", "user-1");

    // Initially scaled to zero in RAM, yet control API lists the persisted room!
    let health0: Value = http
        .get(format!("http://127.0.0.1:{port1}/healthcheck"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health0["crdt_rooms"], 0);

    let rooms0: Value = http
        .get(format!(
            "http://127.0.0.1:{port1}/api/tenants/{TENANT_ID}/crdt/rooms"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rooms0["rooms"].as_array().unwrap().len(), 1);
    assert_eq!(rooms0["rooms"][0]["room_id"], "doc-shared");

    // Connect Peer A & Peer B via Phoenix WebSocket with `crdt: { enabled: true }`
    let ws_url = format!(
        "ws://127.0.0.1:{port1}/realtime/v1/websocket?apikey={jwt}&ref={TENANT_ID}&vsn=2.0.0"
    );
    let (mut peer_a, _) = connect_async(&ws_url).await.expect("peer A connect");
    peer_a
        .send(WsMessage::Text(
            r#"["1","1","realtime:doc-shared","phx_join",{"config":{"broadcast":{"ack":true,"self":false},"presence":{"enabled":false},"crdt":{"enabled":true}}}]"#
                .into(),
        ))
        .await
        .unwrap();

    // Peer A must receive `phx_reply: ok` followed by a binary kind-4 `crdt_state` replay containing `SeedLite;`!
    let mut got_join_ok = false;
    let mut got_seed_replay = false;
    for _ in 0..4 {
        let frame = tokio::time::timeout(Duration::from_secs(2), peer_a.next())
            .await
            .expect("peer A join frame timeout")
            .unwrap()
            .unwrap();
        match frame {
            WsMessage::Text(txt) => {
                let parsed: Value = serde_json::from_str(&txt).unwrap();
                if parsed[3] == "phx_reply" && parsed[4]["status"] == "ok" {
                    got_join_ok = true;
                }
            }
            WsMessage::Binary(bin) => {
                let (topic, event, encoding, payload) = decode_phoenix_binary_broadcast(&bin);
                assert_eq!(topic, "realtime:doc-shared");
                assert_eq!(event, "crdt_state");
                assert_eq!(encoding, 0);
                assert!(String::from_utf8_lossy(&payload).contains("SeedLite;"));
                got_seed_replay = true;
            }
            _ => {}
        }
        if got_join_ok && got_seed_replay {
            break;
        }
    }
    assert!(
        got_join_ok && got_seed_replay,
        "expected phx_reply ok + crdt_state replay"
    );
    assert_eq!(crdt_hub1.room_count(), 1);

    let (mut peer_b, _) = connect_async(&ws_url).await.expect("peer B connect");
    peer_b
        .send(WsMessage::Text(
            r#"["1","1","realtime:doc-shared","phx_join",{"config":{"presence":{"enabled":false},"crdt":{"enabled":true}}}]"#
                .into(),
        ))
        .await
        .unwrap();
    // Drain Peer B's initial join reply + seed replay
    for _ in 0..2 {
        let _ = tokio::time::timeout(Duration::from_secs(2), peer_b.next())
            .await
            .unwrap();
    }

    // Peer A pushes a binary kind-3 (`encoding = 0`) raw Yjs v1 update
    let delta_a = build_yjs_v1_insert(2, "PeerAEdit;");
    let raw_push =
        encode_phoenix_raw_binary_push("1", "9", "realtime:doc-shared", "yjs_update", &delta_a);
    peer_a
        .send(WsMessage::Binary(raw_push.into()))
        .await
        .unwrap();

    // Peer A gets JSON `phx_reply` ack for ref "9"
    let ack_msg = tokio::time::timeout(Duration::from_secs(2), peer_a.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    if let WsMessage::Text(txt) = ack_msg {
        let parsed: Value = serde_json::from_str(&txt).unwrap();
        assert_eq!(parsed[1], "9");
        assert_eq!(parsed[3], "phx_reply");
        assert_eq!(parsed[4]["status"], "ok");
    } else {
        panic!("expected text phx_reply ack, got {ack_msg:?}");
    }

    // Peer B receives binary kind-4 `yjs_update` broadcast frame
    let b_msg = tokio::time::timeout(Duration::from_secs(2), peer_b.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    if let WsMessage::Binary(bin) = b_msg {
        let (topic, event, encoding, payload) = decode_phoenix_binary_broadcast(&bin);
        assert_eq!(topic, "realtime:doc-shared");
        assert_eq!(event, "yjs_update");
        assert_eq!(encoding, 0);
        assert_eq!(payload.as_slice(), delta_a.as_slice());
    } else {
        panic!("expected binary kind-4 yjs_update on peer B, got {b_msg:?}");
    }

    // Also persist an LWW JSON room via HTTP REST to verify dual-mode persistence
    let lww_resp = http
        .post(format!(
            "http://127.0.0.1:{port1}/api/tenants/{TENANT_ID}/crdt/rooms/lww-meta/updates"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "mode": "lww_json",
            "client_id": "rest-1",
            "clock_ms": 500,
            "operations": [
                { "key": "title", "value": "Quarterly Architecture Review" }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(lww_resp.status(), 200);

    // Close both WebSockets -> leases drop -> wait for debounce + Scale-to-Zero eviction
    let _ = peer_a.close(None).await;
    let _ = peer_b.close(None).await;
    drop(peer_a);
    drop(peer_b);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        if crdt_hub1.room_count() == 0 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "rooms did not scale to zero in RAM (remaining: {})",
            crdt_hub1.room_count()
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let health_zero: Value = http
        .get(format!("http://127.0.0.1:{port1}/healthcheck"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health_zero["crdt_rooms"], 0);

    // Shut down Gateway #1 completely and cold-start Gateway #2 attached to the same store
    crdt_hub1.flush_all().await;
    server1.abort();

    let (port2, crdt_hub2, server2) = spawn_gateway_with_store(store.clone(), fast_cfg).await;
    assert_eq!(crdt_hub2.room_count(), 0);

    // Late joiner C connects to cold-started Gateway #2 via `/realtime/v1/crdt/{tenant}/{room}`
    let crdt_ws_url =
        format!("ws://127.0.0.1:{port2}/realtime/v1/crdt/{TENANT_ID}/doc-shared?apikey={jwt}");
    let (mut peer_c, _) = connect_async(&crdt_ws_url).await.expect("peer C CRDT WS");
    let init_c = tokio::time::timeout(Duration::from_secs(2), peer_c.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let WsMessage::Text(init_txt) = init_c else {
        panic!("expected crdt_snapshot text frame");
    };
    let init_json: Value = serde_json::from_str(&init_txt).unwrap();
    assert_eq!(init_json["event"], "crdt_snapshot");
    let recovered_b64 = init_json["snapshot"]["materialized"]["yjs_state_base64"]
        .as_str()
        .expect("yjs_state_base64");
    let recovered_raw = STANDARD.decode(recovered_b64).unwrap();
    let recovered_str = String::from_utf8_lossy(&recovered_raw);
    assert!(recovered_str.contains("SeedLite;"));
    assert!(recovered_str.contains("PeerAEdit;"));
    let _ = peer_c.close(None).await;

    // Verify LWW room also cold-start recovers via REST on Gateway #2
    let lww_snap: Value = http
        .get(format!(
            "http://127.0.0.1:{port2}/api/tenants/{TENANT_ID}/crdt/rooms/lww-meta"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        lww_snap["materialized"]["title"],
        "Quarterly Architecture Review"
    );

    // Delete `doc-shared` via REST DELETE endpoint and verify removal from store + RAM
    let del_resp = http
        .delete(format!(
            "http://127.0.0.1:{port2}/api/tenants/{TENANT_ID}/crdt/rooms/doc-shared"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), 200);
    assert!(store.get_raw(TENANT_ID, "realtime:doc-shared").is_none());

    server2.abort();
}

// ---------------------------------------------------------------------------
// Real PostgreSQL `PostgresCrdtSnapshotStore` end-to-end fixture
// ---------------------------------------------------------------------------

struct EphemeralPostgres {
    data_dir: PathBuf,
    bin_dir: PathBuf,
    port: u16,
}

impl EphemeralPostgres {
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

        let base = if Path::new("/tmp").is_dir() {
            PathBuf::from("/tmp")
        } else {
            std::env::temp_dir()
        };
        static SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let data_dir = base.join(format!(
            "sc-crdt-pg-{}-{}",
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

        let start = Command::new(bin_dir.join("pg_ctl"))
            .args([
                "-D",
                data_dir.to_str()?,
                "-l",
                data_dir.join("pg.log").to_str()?,
                "-w",
                "start",
                "-o",
                &format!(
                    "-k {} -p {port} -c listen_addresses=127.0.0.1 -c timezone=UTC",
                    data_dir.display()
                ),
            ])
            .output()
            .ok()?;
        if !start.status.success() {
            let _ = std::fs::remove_dir_all(&data_dir);
            return None;
        }

        let pg = Self {
            data_dir,
            bin_dir,
            port,
        };
        pg.exec_sql(
            "DO $$ BEGIN
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
                 CREATE ROLE anon NOLOGIN NOINHERIT;
               END IF;
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
                 CREATE ROLE authenticated NOLOGIN NOINHERIT;
               END IF;
               IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
                 CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
               END IF;
             END $$;",
        );
        Some(pg)
    }

    fn exec_sql(&self, sql: &str) {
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
                "-c",
                sql,
            ])
            .output()
            .expect("psql should execute");
        assert!(
            out.status.success(),
            "psql failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}

impl Drop for EphemeralPostgres {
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
async fn postgres_crdt_snapshot_store_persists_rls_protected_bytea_scales_to_zero_and_recovers() {
    let Some(pg) = EphemeralPostgres::start() else {
        eprintln!("skipping real PostgreSQL CRDT persistence test: no local initdb/pg_ctl found");
        return;
    };

    let registry = TenantRegistry::new(None);
    registry.register(
        TenantConfig::from_registration(json!({
            "id": "pg-tenant",
            "jwt_secret": TENANT_SECRET,
            "db_host": "127.0.0.1",
            "db_port": pg.port,
            "db_name": "postgres",
            "db_user": "postgres",
            "db_password": ""
        }))
        .expect("tenant config"),
    );

    let pg_store = PostgresCrdtSnapshotStore::new(registry.clone());
    let hub1 = CrdtRoomHub::with_store(
        pg_store.clone(),
        CrdtPersistenceConfig {
            debounce: Duration::from_millis(15),
            idle_evict_after: Duration::from_millis(50),
        },
    );

    hub1.apply_raw_yjs_update_persisted(
        "pg-tenant",
        "realtime:pg-doc",
        "peer-1",
        100,
        &build_yjs_v1_insert(1, "PostgresAlpha;"),
    )
    .await
    .unwrap();
    hub1.apply_raw_yjs_update_persisted(
        "pg-tenant",
        "pg-doc",
        "peer-2",
        200,
        &build_yjs_v1_insert(2, "PostgresBeta;"),
    )
    .await
    .unwrap();

    // Wait for Scale-to-Zero debounce + idle eviction
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        if hub1.room_count() == 0 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "Postgres-backed CRDT room did not scale to zero"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Inspect real PostgreSQL catalog & persisted row directly via tokio-postgres
    let mut cfg = tokio_postgres::Config::new();
    cfg.host("127.0.0.1")
        .port(pg.port)
        .dbname("postgres")
        .user("postgres");
    let (client, conn) = cfg.connect(tokio_postgres::NoTls).await.unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let security_row = client
        .query_one(
            "SELECT
               (SELECT rowsecurity FROM pg_tables WHERE schemaname = 'realtime' AND tablename = 'crdt_snapshots'),
               has_table_privilege('anon', 'realtime.crdt_snapshots', 'SELECT'),
               has_table_privilege('authenticated', 'realtime.crdt_snapshots', 'SELECT'),
               has_table_privilege('service_role', 'realtime.crdt_snapshots', 'SELECT')",
            &[],
        )
        .await
        .unwrap();
    let rls_enabled: bool = security_row.get(0);
    let anon_can_select: bool = security_row.get(1);
    let auth_can_select: bool = security_row.get(2);
    let service_can_select: bool = security_row.get(3);
    assert!(rls_enabled, "realtime.crdt_snapshots must enable RLS");
    assert!(
        !anon_can_select,
        "anon role must not read realtime.crdt_snapshots"
    );
    assert!(
        !auth_can_select,
        "authenticated role must not read realtime.crdt_snapshots"
    );
    assert!(
        service_can_select,
        "service_role must retain privileges on realtime.crdt_snapshots"
    );

    let persisted_row = client
        .query_one(
            "SELECT topic, snapshot, byte_length, revision FROM realtime.crdt_snapshots WHERE topic = 'realtime:pg-doc'",
            &[],
        )
        .await
        .unwrap();
    let topic: String = persisted_row.get(0);
    let raw_bytes: Vec<u8> = persisted_row.get(1);
    let byte_length: i32 = persisted_row.get(2);
    let revision: i64 = persisted_row.get(3);
    assert_eq!(topic, "realtime:pg-doc");
    assert_eq!(byte_length as usize, raw_bytes.len());
    assert!(revision >= 1);
    let raw_str = String::from_utf8_lossy(&raw_bytes);
    assert!(raw_str.contains("PostgresAlpha;"));
    assert!(raw_str.contains("PostgresBeta;"));

    // Cold-start a brand-new production hub (`CrdtRoomHub::with_tenant_registry`) and verify hydration
    let hub2 = CrdtRoomHub::with_tenant_registry(registry);
    let (replayed, lease) = hub2
        .join_phoenix_crdt_room("pg-tenant", "realtime:pg-doc")
        .await;
    let replayed_bytes = replayed.expect("cold-start recovered Yjs v1 bytes from PostgreSQL");
    let replayed_str = String::from_utf8_lossy(&replayed_bytes);
    assert!(replayed_str.contains("PostgresAlpha;"));
    assert!(replayed_str.contains("PostgresBeta;"));
    drop(lease);

    assert!(hub2
        .delete_room_persisted("pg-tenant", "pg-doc")
        .await
        .unwrap());
    let remaining: i64 = client
        .query_one("SELECT count(*) FROM realtime.crdt_snapshots", &[])
        .await
        .unwrap()
        .get(0);
    assert_eq!(remaining, 0);

    // Verify retention sweep against real PostgreSQL (`crdtSnapshotDays = 0` no-op vs `crdtSnapshotDays = 7` sweep)
    hub2.apply_raw_yjs_update_persisted(
        "pg-tenant",
        "realtime:stale-pg-doc",
        "peer-1",
        300,
        &build_yjs_v1_insert(3, "AgedOutPostgres;"),
    )
    .await
    .unwrap();
    hub2.apply_raw_yjs_update_persisted(
        "pg-tenant",
        "realtime:fresh-pg-doc",
        "peer-2",
        400,
        &build_yjs_v1_insert(4, "FreshPostgres;"),
    )
    .await
    .unwrap();
    hub2.flush_all().await;

    client
        .execute(
            "UPDATE realtime.crdt_snapshots SET updated_at = now() - interval '15 days' WHERE topic = 'realtime:stale-pg-doc'",
            &[],
        )
        .await
        .unwrap();

    // Default `crdt_snapshot_days = 0.0` keeps aged rows forever
    let noop_sweep = hub2.sweep_expired_for_tenant("pg-tenant").await.unwrap();
    assert!(!noop_sweep.enabled);
    assert_eq!(noop_sweep.swept_snapshots, 0);

    // Cold-start a hub configured with `crdt_snapshot_days = 7.0` and verify sweep deletes only `realtime:stale-pg-doc`
    let cold_retention_hub = CrdtRoomHub::with_store_and_retention(
        pg_store,
        CrdtPersistenceConfig::default(),
        supacloud_realtime_gateway::CrdtRetentionConfig {
            crdt_snapshot_days: 7.0,
            sweep_interval: Duration::from_secs(3600),
        },
    );
    let active_sweep = cold_retention_hub
        .sweep_expired_for_tenant("pg-tenant")
        .await
        .unwrap();
    assert!(active_sweep.enabled);
    assert_eq!(active_sweep.swept_snapshots, 1);
    assert_eq!(
        active_sweep.swept_topics,
        vec!["realtime:stale-pg-doc".to_string()]
    );

    let left_topics: Vec<String> = client
        .query(
            "SELECT topic FROM realtime.crdt_snapshots ORDER BY topic ASC",
            &[],
        )
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.get(0))
        .collect();
    assert_eq!(left_topics, vec!["realtime:fresh-pg-doc".to_string()]);
}

#[tokio::test]
async fn router_http_crdt_prune_endpoints_honor_retention_days_protect_live_ws_and_expose_metrics()
{
    let store = MemoryCrdtSnapshotStore::new();
    let now = SystemTime::now();
    let twenty_days_ago = now - Duration::from_secs(20 * 86_400);

    store.seed_raw_at(
        TENANT_ID,
        "realtime:aged-idle",
        build_yjs_v1_insert(1, "AgedIdle;"),
        1,
        twenty_days_ago,
    );
    store.seed_raw_at(
        TENANT_ID,
        "realtime:aged-live-ws",
        build_yjs_v1_insert(2, "AgedButOpenOnWs;"),
        1,
        twenty_days_ago,
    );
    store.seed_raw_at(
        TENANT_ID,
        "realtime:recent-doc",
        build_yjs_v1_insert(3, "RecentDoc;"),
        1,
        now,
    );

    let registry = TenantRegistry::new(None);
    registry.register(
        TenantConfig::from_registration(json!({
            "id": TENANT_ID,
            "jwt_secret": TENANT_SECRET,
            "db_name": "postgres",
            "db_password": "pw"
        }))
        .expect("valid db-backed tenant"),
    );
    let hub = ChannelHub::new();
    let pg_manager = PostgresListenerManager::new(hub.clone());
    let crdt_hub = CrdtRoomHub::with_store_and_retention(
        store.clone(),
        CrdtPersistenceConfig {
            debounce: Duration::from_millis(15),
            idle_evict_after: Duration::from_secs(30),
        },
        supacloud_realtime_gateway::CrdtRetentionConfig::default(), // default 0.0 days (disabled)
    );
    let state = AppState {
        registry,
        hub,
        pg_manager,
        crdt_hub: crdt_hub.clone(),
        shape_hub: ShapeStreamHub::new(),
        control_token: CONTROL_TOKEN.to_owned(),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, create_router(state)).await;
    });

    let http = reqwest::Client::new();
    let jwt = hs256_jwt("authenticated", "retention-user");

    // 1. Open a live Phoenix CRDT WebSocket on `realtime:aged-live-ws` so it holds an active lease!
    let ws_url = format!(
        "ws://127.0.0.1:{port}/realtime/v1/websocket?apikey={jwt}&ref={TENANT_ID}&vsn=2.0.0"
    );
    let (mut live_ws, _) = connect_async(&ws_url).await.expect("connect live ws");
    live_ws
        .send(WsMessage::Text(
            r#"["1","1","realtime:aged-live-ws","phx_join",{"config":{"presence":{"enabled":false},"crdt":{"enabled":true}}}]"#
                .into(),
        ))
        .await
        .unwrap();
    for _ in 0..2 {
        let _ = tokio::time::timeout(Duration::from_secs(2), live_ws.next())
            .await
            .unwrap();
    }

    // 2. Empty-body POST `/api/tenants/{id}/crdt/prune` uses default `crdt_snapshot_days = 0` -> no-op!
    let noop_res: Value = http
        .post(format!(
            "http://127.0.0.1:{port}/api/tenants/{TENANT_ID}/crdt/prune"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(noop_res["enabled"], false);
    assert_eq!(noop_res["swept_snapshots"], 0);
    assert!(store.get_raw(TENANT_ID, "realtime:aged-idle").is_some());

    // 3. Global POST `/api/crdt/prune` with `{"crdtSnapshotDays": 7}` sweeps `realtime:aged-idle`,
    //    preserves `realtime:recent-doc`, AND protects `realtime:aged-live-ws` because of live WS!
    let prune_res: Value = http
        .post(format!("http://127.0.0.1:{port}/api/crdt/prune"))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({ "crdtSnapshotDays": 7 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(prune_res["enabled"], true);
    assert_eq!(prune_res["tenants_scanned"], 1);
    assert_eq!(prune_res["swept_snapshots"], 1);
    assert_eq!(
        prune_res["swept_topics_by_tenant"][TENANT_ID],
        json!(["realtime:aged-idle"])
    );
    assert!(store.get_raw(TENANT_ID, "realtime:aged-idle").is_none());
    assert!(store.get_raw(TENANT_ID, "realtime:aged-live-ws").is_some());
    assert!(store.get_raw(TENANT_ID, "realtime:recent-doc").is_some());

    // 4. Verify `/healthcheck` and `/metrics` expose `supacloud_realtime_crdt_snapshots_swept_total 1`
    let health: Value = http
        .get(format!("http://127.0.0.1:{port}/healthcheck"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health["crdt_snapshots_swept_total"], 1);

    let metrics_txt = http
        .get(format!("http://127.0.0.1:{port}/metrics"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(metrics_txt.contains("supacloud_realtime_crdt_snapshots_swept_total 1"));

    // 5. Negative `crdt_snapshot_days` is rejected with 400 Bad Request
    let bad_res = http
        .post(format!(
            "http://127.0.0.1:{port}/api/tenants/{TENANT_ID}/crdt/prune"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({ "crdt_snapshot_days": -3 }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_res.status(), 400);

    let _ = live_ws.close(None).await;
    server.abort();
}
