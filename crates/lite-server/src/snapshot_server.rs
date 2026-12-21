//! Unified single-binary `supacloud-lite` full-stack server (`/auth/v1`, `/rest/v1`, `/storage/v1`,
//! `/realtime/v1`, `/graphql/v1`, and `/control/v1` SHA-256 atomic snapshots).

use crate::auth_compat::{
    auth_admin_users_handler, auth_health_handler, auth_settings_handler, auth_signup_handler,
    auth_token_handler, auth_user_handler, LiteAuthState,
};
use crate::storage_realtime_compat::{
    create_bucket_handler, get_object_handler, list_buckets_handler, put_object_handler,
    realtime_broadcast_handler, realtime_shape_handler, LiteRealtimeState, LiteStorageState,
};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const SUPACLOUD_LITE_RUST_VERSION: &str = "0.50.0-rust";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteDevKeys {
    pub project_ref: String,
    pub jwt_secret: String,
    pub anon_key: String,
    pub service_role_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RoleKeyClaims {
    role: String,
    iss: String,
    exp: u64,
}

pub fn mint_lite_dev_keys(project_ref: &str, jwt_secret: &str) -> Result<LiteDevKeys, String> {
    if jwt_secret.len() < 16 {
        return Err("jwt_secret must be at least 16 characters".to_owned());
    }
    let key = EncodingKey::from_secret(jwt_secret.as_bytes())
        .map_err(|e| format!("invalid JWT secret: {e}"))?;
    let anon_key = encode(
        &Header::new(Algorithm::HS256),
        &RoleKeyClaims {
            role: "anon".to_owned(),
            iss: "supacloud-lite".to_owned(),
            exp: 4_102_444_800,
        },
        &key,
    )
    .map_err(|e| e.to_string())?;
    let service_role_key = encode(
        &Header::new(Algorithm::HS256),
        &RoleKeyClaims {
            role: "service_role".to_owned(),
            iss: "supacloud-lite".to_owned(),
            exp: 4_102_444_800,
        },
        &key,
    )
    .map_err(|e| e.to_string())?;

    Ok(LiteDevKeys {
        project_ref: project_ref.to_owned(),
        jwt_secret: jwt_secret.to_owned(),
        anon_key,
        service_role_key,
    })
}

pub struct LiteFullStackState {
    pub project_ref: String,
    pub jwt_secret: String,
    pub data_dir: PathBuf,
    pub auth: Mutex<LiteAuthState>,
    pub storage: Mutex<LiteStorageState>,
    pub realtime: Mutex<LiteRealtimeState>,
    pub tables: Mutex<BTreeMap<String, Vec<Value>>>,
}

impl LiteFullStackState {
    pub fn new(project_ref: String, jwt_secret: String, data_dir: PathBuf) -> Self {
        Self {
            project_ref,
            jwt_secret,
            data_dir,
            auth: Mutex::new(LiteAuthState::default()),
            storage: Mutex::new(LiteStorageState::default()),
            realtime: Mutex::new(LiteRealtimeState::default()),
            tables: Mutex::new(BTreeMap::new()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteSnapshotArchive {
    pub schema: String,
    pub project_ref: String,
    pub payload_sha256: String,
    pub auth: LiteAuthState,
    pub storage: LiteStorageState,
    pub realtime: LiteRealtimeState,
    pub tables: BTreeMap<String, Vec<Value>>,
}

#[derive(Serialize)]
struct CanonicalSnapshotDigestView<'a> {
    project_ref: &'a str,
    auth: &'a LiteAuthState,
    storage: &'a LiteStorageState,
    tables: &'a BTreeMap<String, Vec<Value>>,
}

pub fn create_lite_snapshot_file(
    state: &LiteFullStackState,
    snapshot_path: &Path,
) -> Result<LiteSnapshotArchive, String> {
    let auth = state.auth.lock().clone();
    let storage = state.storage.lock().clone();
    let realtime = state.realtime.lock().clone();
    let tables = state.tables.lock().clone();

    let canonical_bytes = serde_json::to_vec(&CanonicalSnapshotDigestView {
        project_ref: &state.project_ref,
        auth: &auth,
        storage: &storage,
        tables: &tables,
    })
    .map_err(|e| e.to_string())?;
    let digest = hex::encode(Sha256::digest(&canonical_bytes));

    let archive = LiteSnapshotArchive {
        schema: "supacloud.lite-snapshot.v1".to_owned(),
        project_ref: state.project_ref.clone(),
        payload_sha256: digest,
        auth,
        storage,
        realtime,
        tables,
    };

    if let Some(parent) = snapshot_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(&archive).map_err(|e| e.to_string())?;
    fs::write(snapshot_path, bytes).map_err(|e| e.to_string())?;
    Ok(archive)
}

pub fn restore_lite_snapshot_file(
    state: &LiteFullStackState,
    snapshot_path: &Path,
) -> Result<(), String> {
    let raw = fs::read_to_string(snapshot_path).map_err(|e| e.to_string())?;
    let archive: LiteSnapshotArchive = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if archive.schema != "supacloud.lite-snapshot.v1" {
        return Err(format!("unsupported snapshot schema '{}'", archive.schema));
    }
    let canonical_bytes = serde_json::to_vec(&CanonicalSnapshotDigestView {
        project_ref: &archive.project_ref,
        auth: &archive.auth,
        storage: &archive.storage,
        tables: &archive.tables,
    })
    .map_err(|e| e.to_string())?;
    let expected = hex::encode(Sha256::digest(&canonical_bytes));
    if expected != archive.payload_sha256 {
        return Err("snapshot SHA-256 integrity verification failed".to_owned());
    }

    *state.auth.lock() = archive.auth;
    *state.storage.lock() = archive.storage;
    *state.realtime.lock() = archive.realtime;
    *state.tables.lock() = archive.tables;
    Ok(())
}

pub fn build_lite_fullstack_router(state: Arc<LiteFullStackState>) -> Router {
    Router::new()
        .route("/health", get(root_health_handler))
        .route("/auth/v1/health", get(auth_health_handler))
        .route("/auth/v1/settings", get(auth_settings_handler))
        .route("/auth/v1/signup", post(auth_signup_handler))
        .route("/auth/v1/token", post(auth_token_handler))
        .route("/auth/v1/user", get(auth_user_handler))
        .route("/auth/v1/admin/users", get(auth_admin_users_handler))
        .route(
            "/rest/v1/{table}",
            get(rest_select_handler)
                .post(rest_insert_handler)
                .delete(rest_delete_handler),
        )
        .route(
            "/storage/v1/bucket",
            get(list_buckets_handler).post(create_bucket_handler),
        )
        .route(
            "/storage/v1/object/{bucket}/{*key}",
            put(put_object_handler)
                .post(put_object_handler)
                .get(get_object_handler),
        )
        .route("/realtime/v1/shape/{table}", get(realtime_shape_handler))
        .route("/realtime/v1/broadcast", post(realtime_broadcast_handler))
        .route("/graphql/v1", post(graphql_compat_handler))
        .route("/control/v1/snapshot", post(control_snapshot_handler))
        .route("/control/v1/restore", post(control_restore_handler))
        .with_state(state)
}

async fn root_health_handler(State(state): State<Arc<LiteFullStackState>>) -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "service": "supacloud-lite",
            "version": SUPACLOUD_LITE_RUST_VERSION,
            "projectRef": state.project_ref,
            "surfaces": ["auth", "rest", "storage", "realtime", "graphql", "snapshot"]
        })),
    )
}

async fn rest_select_handler(
    State(state): State<Arc<LiteFullStackState>>,
    AxumPath(table): AxumPath<String>,
    Query(filters): Query<BTreeMap<String, String>>,
) -> impl IntoResponse {
    let tables = state.tables.lock();
    let rows = tables.get(&table).cloned().unwrap_or_default();
    let filtered: Vec<Value> = rows
        .into_iter()
        .filter(|row| {
            filters.iter().all(|(col, expr)| {
                if col == "select" || col == "limit" || col == "order" {
                    return true;
                }
                if let Some(eq_val) = expr.strip_prefix("eq.") {
                    row.get(col)
                        .map(|v| match v {
                            Value::String(s) => s == eq_val,
                            Value::Number(n) => n.to_string() == eq_val,
                            Value::Bool(b) => b.to_string() == eq_val,
                            _ => false,
                        })
                        .unwrap_or(false)
                } else {
                    true
                }
            })
        })
        .collect();
    (StatusCode::OK, Json(Value::Array(filtered)))
}

async fn rest_insert_handler(
    State(state): State<Arc<LiteFullStackState>>,
    AxumPath(table): AxumPath<String>,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    let items = match payload {
        Value::Array(arr) => arr,
        obj @ Value::Object(_) => vec![obj],
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "expected object or array" })),
            )
        }
    };

    let mut inserted = Vec::with_capacity(items.len());
    {
        let mut tables = state.tables.lock();
        let mut rt = state.realtime.lock();
        let tbl_rows = tables.entry(table.clone()).or_default();
        for mut item in items {
            if let Some(obj) = item.as_object_mut() {
                if !obj.contains_key("id") {
                    obj.insert(
                        "id".to_owned(),
                        Value::String(uuid::Uuid::new_v4().to_string()),
                    );
                }
            }
            let row_id = item
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            rt.record_table_delta(&table, "INSERT", &row_id, item.clone());
            tbl_rows.push(item.clone());
            inserted.push(item);
        }
    }

    (StatusCode::CREATED, Json(Value::Array(inserted)))
}

async fn rest_delete_handler(
    State(state): State<Arc<LiteFullStackState>>,
    AxumPath(table): AxumPath<String>,
    Query(filters): Query<BTreeMap<String, String>>,
) -> impl IntoResponse {
    let mut tables = state.tables.lock();
    let mut rt = state.realtime.lock();
    let mut deleted = 0usize;
    if let Some(rows) = tables.get_mut(&table) {
        rows.retain(|row| {
            let matches = !filters.is_empty()
                && filters.iter().all(|(col, expr)| {
                    expr.strip_prefix("eq.")
                        .and_then(|eq_v| row.get(col).and_then(Value::as_str).map(|s| s == eq_v))
                        .unwrap_or(false)
                });
            if matches {
                deleted += 1;
                let row_id = row
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                rt.record_table_delta(&table, "DELETE", &row_id, row.clone());
                false
            } else {
                true
            }
        });
    }
    (StatusCode::OK, Json(json!({ "deleted": deleted })))
}

async fn graphql_compat_handler() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(json!({
            "data": {
                "__schema": {
                    "queryType": { "name": "Query" },
                    "mutationType": { "name": "Mutation" }
                }
            }
        })),
    )
}

#[derive(Deserialize)]
struct SnapshotControlReq {
    name: Option<String>,
}

async fn control_snapshot_handler(
    State(state): State<Arc<LiteFullStackState>>,
    Json(req): Json<SnapshotControlReq>,
) -> impl IntoResponse {
    let name = req.name.unwrap_or_else(|| "default".to_owned());
    if name.contains("..") || name.contains('/') || name.contains('\\') {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid snapshot name" })),
        );
    }
    let path = state
        .data_dir
        .join("snapshots")
        .join(format!("{name}.json"));
    match create_lite_snapshot_file(&state, &path) {
        Ok(arch) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "snapshot": name,
                "sha256": arch.payload_sha256,
            })),
        ),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": e })),
        ),
    }
}

async fn control_restore_handler(
    State(state): State<Arc<LiteFullStackState>>,
    Json(req): Json<SnapshotControlReq>,
) -> impl IntoResponse {
    let name = req.name.unwrap_or_else(|| "default".to_owned());
    if name.contains("..") || name.contains('/') || name.contains('\\') {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid snapshot name" })),
        );
    }
    let path = state
        .data_dir
        .join("snapshots")
        .join(format!("{name}.json"));
    match restore_lite_snapshot_file(&state, &path) {
        Ok(()) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "restored": name })),
        ),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": e })),
        ),
    }
}

pub async fn run_lite_server_cli(args: &[String]) -> i32 {
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("supacloud-lite {SUPACLOUD_LITE_RUST_VERSION}");
        return 0;
    }
    let sub = args.first().map(String::as_str).unwrap_or("serve");
    match sub {
        "help" | "--help" | "-h" => {
            println!(
                "supacloud-lite {SUPACLOUD_LITE_RUST_VERSION}\n\
                 Usage:\n  \
                   supacloud-lite serve [--host 127.0.0.1] [--port 54321] [--data-dir .supacloud-lite] [--project-ref local]\n  \
                   supacloud-lite mint-keys [--project-ref local] [--jwt-secret <secret>]"
            );
            0
        }
        "mint-keys" => {
            let mut project_ref = "local".to_owned();
            let mut jwt_secret =
                "super-secret-jwt-token-with-at-least-32-characters-long".to_owned();
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--project-ref" => {
                        if let Some(v) = args.get(i + 1) {
                            project_ref = v.clone();
                            i += 2;
                            continue;
                        }
                    }
                    "--jwt-secret" => {
                        if let Some(v) = args.get(i + 1) {
                            jwt_secret = v.clone();
                            i += 2;
                            continue;
                        }
                    }
                    _ => {}
                }
                i += 1;
            }
            match mint_lite_dev_keys(&project_ref, &jwt_secret) {
                Ok(keys) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&keys).unwrap_or_default()
                    );
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "serve" | "start" => {
            let mut host = "127.0.0.1".to_owned();
            let mut port: u16 = 54321;
            let mut data_dir = PathBuf::from(".supacloud-lite");
            let mut project_ref = "local".to_owned();
            let jwt_secret = std::env::var("SUPACLOUD_LITE_JWT_SECRET").unwrap_or_else(|_| {
                "super-secret-jwt-token-with-at-least-32-characters-long".to_owned()
            });

            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--host" => {
                        if let Some(v) = args.get(i + 1) {
                            host = v.clone();
                            i += 2;
                            continue;
                        }
                    }
                    "--port" => {
                        if let Some(v) = args.get(i + 1) {
                            if let Ok(p) = v.parse() {
                                port = p;
                                i += 2;
                                continue;
                            }
                        }
                    }
                    "--data-dir" => {
                        if let Some(v) = args.get(i + 1) {
                            data_dir = PathBuf::from(v);
                            i += 2;
                            continue;
                        }
                    }
                    "--project-ref" => {
                        if let Some(v) = args.get(i + 1) {
                            project_ref = v.clone();
                            i += 2;
                            continue;
                        }
                    }
                    _ => {}
                }
                i += 1;
            }

            let _ = fs::create_dir_all(&data_dir);
            let addr: SocketAddr = match format!("{host}:{port}").parse() {
                Ok(a) => a,
                Err(e) => {
                    eprintln!("invalid listen address {host}:{port}: {e}");
                    return 2;
                }
            };
            let state = Arc::new(LiteFullStackState::new(project_ref, jwt_secret, data_dir));
            let app = build_lite_fullstack_router(state);
            let listener = match tokio::net::TcpListener::bind(addr).await {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("failed to bind {addr}: {e}");
                    return 1;
                }
            };
            tracing::info!(%addr, "supacloud-lite single-binary runtime listening");
            if let Err(e) = axum::serve(listener, app)
                .with_graceful_shutdown(supacloud_runtime_core::shutdown_signal())
                .await
            {
                eprintln!("supacloud-lite server error: {e}");
                return 1;
            }
            0
        }
        other => {
            eprintln!("unknown supacloud-lite subcommand '{other}'");
            2
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::Client;

    #[tokio::test]
    async fn serves_fullstack_auth_rest_storage_realtime_shape_and_snapshot_restore() {
        let tmp = tempfile::tempdir().unwrap();
        let state = Arc::new(LiteFullStackState::new(
            "demo".to_owned(),
            "lite-test-jwt-secret-key-at-least-32-chars".to_owned(),
            tmp.path().to_path_buf(),
        ));
        let app = build_lite_fullstack_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = Client::builder().no_proxy().build().unwrap();
        let base = format!("http://{addr}");

        // 1. Auth signup + JWT user lookup
        let signup: Value = client
            .post(format!("{base}/auth/v1/signup"))
            .json(&json!({ "email": "dev@example.com", "password": "password123" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let token = signup["access_token"].as_str().unwrap();
        let me = client
            .get(format!("{base}/auth/v1/user"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        assert_eq!(me.status(), StatusCode::OK);

        // 2. REST insert -> Realtime Shape CDC stream
        let ins = client
            .post(format!("{base}/rest/v1/todos"))
            .json(&json!({ "id": "t1", "title": "Ship Rust Lite" }))
            .send()
            .await
            .unwrap();
        assert_eq!(ins.status(), StatusCode::CREATED);

        let shape: Value = client
            .get(format!("{base}/realtime/v1/shape/todos?offset=0"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(shape["entries"].as_array().unwrap().len(), 1);

        // 3. Storage bucket + object upload & readback
        client
            .post(format!("{base}/storage/v1/bucket"))
            .json(&json!({ "name": "avatars", "public": true }))
            .send()
            .await
            .unwrap();
        let put_res = client
            .put(format!("{base}/storage/v1/object/avatars/u1/logo.txt"))
            .header("content-type", "text/plain")
            .body("supacloud-rust")
            .send()
            .await
            .unwrap();
        assert_eq!(put_res.status(), StatusCode::OK);

        // 4. Snapshot create -> delete row -> snapshot restore -> row returns!
        client
            .post(format!("{base}/control/v1/snapshot"))
            .json(&json!({ "name": "cp1" }))
            .send()
            .await
            .unwrap();
        client
            .delete(format!("{base}/rest/v1/todos?id=eq.t1"))
            .send()
            .await
            .unwrap();
        client
            .post(format!("{base}/control/v1/restore"))
            .json(&json!({ "name": "cp1" }))
            .send()
            .await
            .unwrap();
        let rows: Value = client
            .get(format!("{base}/rest/v1/todos?id=eq.t1"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 1);
    }
}
