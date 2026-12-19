//! End-to-end integration tests for `ShapeStreamHub` tenant PostgreSQL persistence,
//! Scale-to-Zero idle RAM eviction, cold-start filter/projection/offset auto-recovery,
//! WebSocket `shape_offset_expired` gap detection, and configurable `shape_stream_days`
//! retention sweeps.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use futures_util::StreamExt;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::HashMap;
use std::net::TcpListener as StdTcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use supacloud_realtime_gateway::{
    create_router, AppState, ChannelHub, CrdtRoomHub, MemoryShapeStreamStore,
    PostgresListenerManager, PostgresShapeStreamStore, ShapeChangeEvent, ShapeDefinition,
    ShapeIngestRow, ShapePersistenceConfig, ShapeRetentionConfig, ShapeStreamHub, ShapeStreamStore,
    TenantConfig, TenantRegistry,
};
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;

const CONTROL_TOKEN: &str = "shape-e2e-control-token";
const TENANT_ID: &str = "tenant-shapes";
const TENANT_SECRET: &str = "shape-e2e-tenant-jwt-secret-at-least-32-characters";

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

async fn spawn_gateway_with_shape_store(
    store: Arc<dyn ShapeStreamStore>,
    config: ShapePersistenceConfig,
    retention: ShapeRetentionConfig,
) -> (u16, Arc<ShapeStreamHub>, tokio::task::JoinHandle<()>) {
    let registry = TenantRegistry::new(None);
    registry.register(
        TenantConfig::from_registration(json!({
            "id": TENANT_ID,
            "jwt_secret": TENANT_SECRET,
            "db_name": "postgres",
            "db_password": "pw"
        }))
        .expect("valid tenant"),
    );
    let hub = ChannelHub::new();
    let pg_manager = PostgresListenerManager::new(hub.clone());
    let crdt_hub = CrdtRoomHub::new();
    let shape_hub = ShapeStreamHub::with_store_and_retention(store, config, retention);
    let state = AppState {
        registry,
        hub,
        pg_manager,
        crdt_hub,
        shape_hub: shape_hub.clone(),
        control_token: CONTROL_TOKEN.to_owned(),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, create_router(state)).await;
    });
    (port, shape_hub, handle)
}

#[tokio::test]
async fn router_shape_ws_scale_to_zero_cold_start_recovery_gap_frame_and_http_retention_prune() {
    let store = MemoryShapeStreamStore::new();
    let fast_cfg = ShapePersistenceConfig {
        debounce: Duration::from_millis(15),
        idle_evict_after: Duration::from_millis(50),
        ..ShapePersistenceConfig::default()
    };
    let (port1, shape_hub1, server1) =
        spawn_gateway_with_shape_store(store.clone(), fast_cfg, ShapeRetentionConfig::default())
            .await;

    let http = reqwest::Client::new();
    let jwt = hs256_jwt("authenticated", "sync-client-1");

    // 1. Register `org-tasks` with `where_eq` + projected `columns` + `max_buffer = 3`
    let reg_res = http
        .post(format!(
            "http://127.0.0.1:{port1}/api/tenants/{TENANT_ID}/shapes"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "shape_key": "org-tasks",
            "schema": "public",
            "table": "tasks",
            "where_eq": { "org_id": "org-alpha" },
            "columns": ["id", "title", "org_id"],
            "max_buffer": 3
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_res.status(), 201);

    // 2. Connect WebSocket subscriber -> holds RAII lease preventing Scale-to-Zero eviction
    let ws_url1 = format!(
        "ws://127.0.0.1:{port1}/realtime/v1/shapes/{TENANT_ID}/org-tasks?apikey={jwt}&offset=0"
    );
    let (mut ws1, _) = connect_async(&ws_url1).await.expect("shape ws connect");
    let up_to_date_msg = tokio::time::timeout(Duration::from_secs(2), ws1.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let up_json: Value = serde_json::from_str(up_to_date_msg.to_text().unwrap()).unwrap();
    assert_eq!(up_json["event"], "shape_up_to_date");
    assert_eq!(up_json["offset"], 0);

    // Ingest 2 matching rows + 1 non-matching org row
    let ing1: Value = http
        .post(format!(
            "http://127.0.0.1:{port1}/api/tenants/{TENANT_ID}/shapes/org-tasks/ingest"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "changes": [
                { "op": "insert", "key": "t1", "record": { "id": "t1", "title": "Task 1", "org_id": "org-alpha", "secret": "s1" } },
                { "op": "insert", "key": "t-other", "record": { "id": "t-other", "title": "Skip", "org_id": "org-beta", "secret": "s2" } },
                { "op": "insert", "key": "t2", "record": { "id": "t2", "title": "Task 2", "org_id": "org-alpha", "secret": "s3" } }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ing1["accepted"], 2);
    assert_eq!(ing1["next_offset"], 2);

    // WebSocket receives the 2 projected live changes
    for expected_key in ["t1", "t2"] {
        let m = tokio::time::timeout(Duration::from_secs(2), ws1.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let parsed: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
        assert_eq!(parsed["event"], "shape_change");
        assert_eq!(parsed["change"]["key"], expected_key);
        assert!(parsed["change"]["record"].get("secret").is_none());
    }

    // Disconnect WS -> wait for Scale-to-Zero eviction (`shape_streams == 0`)
    let _ = ws1.close(None).await;
    drop(ws1);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        if shape_hub1.stream_count() == 0 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "shape stream did not scale to zero"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    shape_hub1.flush_all().await;
    server1.abort();

    // 3. Cold-start Gateway #2 attached to the same store (`shape_streams == 0`)
    let (port2, shape_hub2, server2) =
        spawn_gateway_with_shape_store(store.clone(), fast_cfg, ShapeRetentionConfig::default())
            .await;
    assert_eq!(shape_hub2.stream_count(), 0);

    // Cold-start `ingest` WITHOUT re-registering MUST hydrate `where_eq` + `columns` + `max_buffer=3` + `next_offset=2`!
    let ing2: Value = http
        .post(format!(
            "http://127.0.0.1:{port2}/api/tenants/{TENANT_ID}/shapes/org-tasks/ingest"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({
            "changes": [
                { "op": "insert", "key": "t-leak", "record": { "id": "t-leak", "title": "Wrong Org", "org_id": "org-beta", "secret": "leak" } },
                { "op": "insert", "key": "t3", "record": { "id": "t3", "title": "Task 3", "org_id": "org-alpha", "secret": "s3" } },
                { "op": "insert", "key": "t4", "record": { "id": "t4", "title": "Task 4", "org_id": "org-alpha", "secret": "s4" } },
                { "op": "update", "key": "t5", "record": { "id": "t5", "title": "Task 5", "org_id": "org-alpha", "secret": "s5" } }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ing2["accepted"], 3);
    assert_eq!(ing2["next_offset"], 5);
    shape_hub2.flush_all().await;

    // Ring buffer `max_buffer = 3` now holds offsets [3, 4, 5].
    // Reconnecting WS client at stale `offset = 1` receives `shape_offset_expired` followed by [3, 4, 5] and `shape_up_to_date`!
    let ws_url2 = format!(
        "ws://127.0.0.1:{port2}/realtime/v1/shapes/{TENANT_ID}/org-tasks?apikey={jwt}&offset=1"
    );
    let (mut ws2, _) = connect_async(&ws_url2).await.expect("cold-start shape ws");
    let first_frame = tokio::time::timeout(Duration::from_secs(2), ws2.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let gap_json: Value = serde_json::from_str(first_frame.to_text().unwrap()).unwrap();
    assert_eq!(gap_json["event"], "shape_offset_expired");
    assert_eq!(gap_json["requested_offset"], 1);
    assert_eq!(gap_json["next_offset"], 5);

    // Drain 3 backlog frames + shape_up_to_date while keeping `ws2` open!
    for _ in 0..4 {
        let _ = tokio::time::timeout(Duration::from_secs(2), ws2.next())
            .await
            .unwrap();
    }

    // 4. Test retention prune endpoints: seed an aged idle stream `stale-archive` (20 days old)
    //    AND backdate `org-tasks` (20 days old), while `ws2` is still actively connected to `org-tasks`!
    let twenty_days_ago = SystemTime::now() - Duration::from_secs(20 * 86_400);
    store.seed_stream_at(
        ShapeDefinition {
            tenant_id: TENANT_ID.into(),
            shape_key: "stale-archive".into(),
            schema: "public".into(),
            table: "archives".into(),
            where_eq: HashMap::new(),
            columns: Vec::new(),
            max_buffer: 64,
        },
        1,
        Vec::new(),
        1,
        twenty_days_ago,
    );
    store.set_updated_at(TENANT_ID, "org-tasks", twenty_days_ago);

    // Default `shape_stream_days = 0` -> empty-body POST `/api/tenants/{id}/shapes/prune` is disabled no-op
    let noop_prune: Value = http
        .post(format!(
            "http://127.0.0.1:{port2}/api/tenants/{TENANT_ID}/shapes/prune"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(noop_prune["enabled"], false);
    assert_eq!(noop_prune["swept_streams"], 0);

    // Global POST `/api/shapes/prune` with `{"shapeStreamDays": 7}` sweeps `stale-archive`
    // while PROTECTING `org-tasks` because `ws2` is actively subscribed!
    let active_prune: Value = http
        .post(format!("http://127.0.0.1:{port2}/api/shapes/prune"))
        .bearer_auth(CONTROL_TOKEN)
        .json(&json!({ "shapeStreamDays": 7 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(active_prune["enabled"], true);
    assert_eq!(active_prune["swept_streams"], 1);
    assert_eq!(
        active_prune["swept_shapes_by_tenant"][TENANT_ID],
        json!(["stale-archive"])
    );
    assert!(store.get_raw(TENANT_ID, "stale-archive").is_none());
    assert!(store.get_raw(TENANT_ID, "org-tasks").is_some());

    let metrics_txt = http
        .get(format!("http://127.0.0.1:{port2}/metrics"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(metrics_txt.contains("supacloud_realtime_shape_streams_swept_total 1"));

    let _ = ws2.close(None).await;

    // 5. Explicit `DELETE /api/tenants/{id}/shapes/org-tasks` removes stream cleanly
    let del_res = http
        .delete(format!(
            "http://127.0.0.1:{port2}/api/tenants/{TENANT_ID}/shapes/org-tasks"
        ))
        .bearer_auth(CONTROL_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(del_res.status(), 200);
    assert!(store.get_raw(TENANT_ID, "org-tasks").is_none());

    server2.abort();
}

// ---------------------------------------------------------------------------
// Real PostgreSQL `PostgresShapeStreamStore` end-to-end fixture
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
            "sc-shape-pg-{}-{}",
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
async fn postgres_shape_stream_store_persists_rls_protected_deltas_scales_to_zero_recovers_and_cascades_retention(
) {
    let Some(pg) = EphemeralPostgres::start() else {
        eprintln!("skipping real PostgreSQL ShapeStream persistence test: no local initdb/pg_ctl");
        return;
    };

    let registry = TenantRegistry::new(None);
    registry.register(
        TenantConfig::from_registration(json!({
            "id": "pg-shape-tenant",
            "jwt_secret": TENANT_SECRET,
            "db_host": "127.0.0.1",
            "db_port": pg.port,
            "db_name": "postgres",
            "db_user": "postgres",
            "db_password": ""
        }))
        .unwrap(),
    );

    let pg_store = PostgresShapeStreamStore::new(registry.clone());
    let hub1 = ShapeStreamHub::with_store(
        pg_store.clone(),
        ShapePersistenceConfig {
            debounce: Duration::from_millis(15),
            idle_evict_after: Duration::from_millis(50),
            ..ShapePersistenceConfig::default()
        },
    );

    let mut where_eq = HashMap::new();
    where_eq.insert("team".into(), Value::String("core".into()));

    hub1.register_shape_persisted(ShapeDefinition {
        tenant_id: "pg-shape-tenant".into(),
        shape_key: "team-issues".into(),
        schema: "public".into(),
        table: "issues".into(),
        where_eq,
        columns: vec!["id".into(), "title".into(), "team".into()],
        max_buffer: 2,
    })
    .await;

    hub1.ingest_persisted(
        "pg-shape-tenant",
        "team-issues",
        vec![
            ShapeIngestRow {
                op: "insert".into(),
                key: "i1".into(),
                record: json!({"id": "i1", "title": "First", "team": "core", "internal": "x"}),
                ts_ms: Some(10),
            },
            ShapeIngestRow {
                op: "insert".into(),
                key: "i2".into(),
                record: json!({"id": "i2", "title": "Second", "team": "core", "internal": "y"}),
                ts_ms: Some(20),
            },
            ShapeIngestRow {
                op: "insert".into(),
                key: "i3".into(),
                record: json!({"id": "i3", "title": "Third", "team": "core", "internal": "z"}),
                ts_ms: Some(30),
            },
        ],
    )
    .await
    .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        if hub1.stream_count() == 0 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "Postgres-backed shape stream did not scale to zero"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Verify RLS & ring trim directly in PostgreSQL
    let mut cfg = tokio_postgres::Config::new();
    cfg.host("127.0.0.1")
        .port(pg.port)
        .dbname("postgres")
        .user("postgres");
    let (client, conn) = cfg.connect(tokio_postgres::NoTls).await.unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let sec = client
        .query_one(
            "SELECT
               (SELECT rowsecurity FROM pg_tables WHERE schemaname = 'realtime' AND tablename = 'shape_streams'),
               (SELECT rowsecurity FROM pg_tables WHERE schemaname = 'realtime' AND tablename = 'shape_stream_events'),
               has_table_privilege('anon', 'realtime.shape_streams', 'SELECT'),
               has_table_privilege('authenticated', 'realtime.shape_stream_events', 'SELECT'),
               has_table_privilege('service_role', 'realtime.shape_streams', 'SELECT')",
            &[],
        )
        .await
        .unwrap();
    assert!(sec.get::<_, bool>(0));
    assert!(sec.get::<_, bool>(1));
    assert!(!sec.get::<_, bool>(2));
    assert!(!sec.get::<_, bool>(3));
    assert!(sec.get::<_, bool>(4));

    let event_count: i64 = client
        .query_one(
            "SELECT count(*) FROM realtime.shape_stream_events WHERE shape_key = 'team-issues'",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(
        event_count, 2,
        "max_buffer=2 must trim offset 1 in PostgreSQL"
    );

    // Cold-start hub2 and verify pull recovers [i2, i3] at next_offset=3
    let hub2 = ShapeStreamHub::with_store_and_retention(
        pg_store,
        ShapePersistenceConfig::default(),
        ShapeRetentionConfig {
            shape_stream_days: 7.0,
            sweep_interval: Duration::from_secs(3600),
        },
    );
    let recovered = hub2
        .pull_persisted("pg-shape-tenant", "team-issues", 0, 50)
        .await;
    assert_eq!(recovered.next_offset, 3);
    assert_eq!(
        recovered
            .changes
            .iter()
            .map(|c: &ShapeChangeEvent| c.key.as_str())
            .collect::<Vec<_>>(),
        vec!["i2", "i3"]
    );

    // Backdate `team-issues` 15 days and verify retention sweep cascades to `realtime.shape_stream_events`!
    client
        .execute(
            "UPDATE realtime.shape_streams SET updated_at = now() - interval '15 days' WHERE shape_key = 'team-issues'",
            &[],
        )
        .await
        .unwrap();

    let cold_sweeper = ShapeStreamHub::with_tenant_registry_and_config(
        registry,
        ShapePersistenceConfig::default(),
        ShapeRetentionConfig {
            shape_stream_days: 7.0,
            sweep_interval: Duration::from_secs(3600),
        },
    );
    let swept = cold_sweeper
        .sweep_expired_for_tenant("pg-shape-tenant")
        .await
        .unwrap();
    assert_eq!(swept.swept_streams, 1);

    let cascaded_events: i64 = client
        .query_one("SELECT count(*) FROM realtime.shape_stream_events", &[])
        .await
        .unwrap()
        .get(0);
    assert_eq!(
        cascaded_events, 0,
        "ON DELETE CASCADE must purge realtime.shape_stream_events"
    );
}
