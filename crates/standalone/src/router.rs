//! Unified Single-Port (`:54321`) Axum Router combining REST/GraphQL (`data-gateway::sdk_proxy` -> `postrust v6`),
//! Auth (Mainline Zero-Fork FerrisKey `v0.10.2` OIDC `/realms/{realm}/*` + `auth-broker` + `data-gateway::sdk_proxy` `/auth/v1/*`),
//! Full-Parity Storage (RLS + TUS + Signed URLs + Vector Buckets + Pure-Rust Image Transform),
//! Native Rust Realtime Gateway (with live PostgreSQL CDC endpoint & OIDC `jwt_jwks` wiring),
//! Embedded BunJS Edge Worker + Background Tasks/Cron/Outbox, Two-Mode `PublishAot` `--app-bundle` Host,
//! and Authenticated Loopback Control RPC.

use crate::app_bundle::{build_app_bundle_proxy_router, AppProxyState};
use crate::auth_broker_host::{
    build_auth_broker_router, create_or_upsert_ferriskey_project_user, StandaloneAuthBrokerState,
};
use crate::data_gateway_host::{build_standalone_data_gateway_router, StandaloneDataGatewayBridge};
use crate::mqtt_host::{build_mqtt_management_router, StandaloneMqttHost};
use crate::pg_engine::{
    apply_forward_migrations, check_rls_completion_with_options,
    generate_typescript_database_types, parse_pg_dsn_endpoint,
};
use crate::project_state::{
    extract_raw_token_from_headers_or_query, resolve_standalone_credential, ProjectPaths,
    ProjectSecrets,
};
use crate::rest_plane::{reload_rest_catalog, RestPlaneState};
use crate::storage_local::LocalStorageState;
use crate::worker_host::{build_worker_host_router, WorkerHostState};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use deadpool_postgres::Pool;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use supacloud_realtime_gateway::{
    create_router as create_realtime_router, AppState as RealtimeAppState, ChannelHub, CrdtRoomHub,
    PostgresListenerManager, ShapeStreamHub, TenantConfig, TenantRegistry,
};

pub struct StandaloneControlState {
    pub version: &'static str,
    pub paths: ProjectPaths,
    pub secrets: ProjectSecrets,
    pub pg_dsn: String,
    pub pool: Pool,
    pub rest: Arc<RestPlaneState>,
    pub worker: Arc<WorkerHostState>,
    pub auth_broker: Arc<StandaloneAuthBrokerState>,
    pub auth_mode: &'static str,
    pub realtime_hub: Arc<ChannelHub>,
    pub embedded_pg: bool,
    pub has_embedded_bundle: bool,
    pub strict_parity: bool,
    pub app_route_prefix: Option<String>,
    pub app_delivery_tier: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ControlRpcRequest {
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Deserialize)]
struct PublicBroadcastRequest {
    pub messages: Option<Vec<BroadcastMessageItem>>,
    pub topic: Option<String>,
    pub event: Option<String>,
    pub payload: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct BroadcastMessageItem {
    pub topic: String,
    pub event: Option<String>,
    pub payload: Option<Value>,
}

async fn standalone_health(State(ctrl): State<Arc<StandaloneControlState>>) -> impl IntoResponse {
    let tables = ctrl.rest.catalog.read().tables.len();
    Json(json!({
        "ok": true,
        "name": "supacloud-standalone",
        "status": "healthy",
        "version": ctrl.version,
        "project_ref": ctrl.secrets.project_ref,
        "embedded_postgres": ctrl.embedded_pg,
        "embedded_runtime_bundle": ctrl.has_embedded_bundle,
        "strict_parity": ctrl.strict_parity,
        "postrust_active": ctrl.rest.postrust.is_some(),
        "ferriskey_active": true,
        "auth_mode": ctrl.auth_mode,
        "oidc_jwks_active": ctrl
            .secrets
            .runtime_jwks
            .as_ref()
            .and_then(|s| s.snapshot_jwk_set())
            .is_some(),
        "storage_engine": "cap-std-rls-tus-signed-s3sigv4-imagecore",
        "s3_sigv4_storage": true,
        "data_gateway_embedded": true,
        "ai_gateway_embedded": true,
        "auth_broker_embedded": true,
        "image_core_avif_icc_c2pa_pdf": true,
        "mqtt_5_pgmq_bridge": true,
        "background_tasks": ctrl.worker.bg_engine.is_some(),
        "edge_worker_mode": ctrl.worker.worker_mode_label(),
        "verify_zero_eval": ctrl.worker.verify_zero_eval,
        "app_route_prefix": ctrl.app_route_prefix,
        "app_delivery_tier": ctrl.app_delivery_tier,
        "cached_tables": tables,
    }))
}

async fn control_rpc_handler(
    State(ctrl): State<Arc<StandaloneControlState>>,
    headers: HeaderMap,
    Json(req): Json<ControlRpcRequest>,
) -> Response {
    if !supacloud_runtime_core::security::verify_required_bearer_token(
        &headers,
        Some(&ctrl.secrets.control_token),
    ) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "Invalid loopback control token" })),
        )
            .into_response();
    }

    match req.method.as_str() {
        "ping" | "status" => {
            let tables = ctrl.rest.catalog.read().tables.len();
            Json(json!({
                "ok": true,
                "result": {
                    "project_ref": ctrl.secrets.project_ref,
                    "cached_tables": tables,
                    "strict_parity": ctrl.strict_parity,
                    "postrust_active": ctrl.rest.postrust.is_some(),
                    "ferriskey_active": true,
                    "auth_mode": ctrl.auth_mode,
                    "worker_mode": ctrl.worker.worker_mode_label(),
                    "verify_zero_eval": ctrl.worker.verify_zero_eval,
                    "app_route_prefix": ctrl.app_route_prefix,
                    "app_delivery_tier": ctrl.app_delivery_tier,
                }
            }))
            .into_response()
        }
        "migrate" => match apply_forward_migrations(&ctrl.pool, &ctrl.paths.migrations_dir).await {
            Ok(rep) => {
                let _ =
                    reload_rest_catalog(&ctrl.pool, &ctrl.rest.exposed_schemas, &ctrl.rest.catalog)
                        .await;
                Json(json!({ "ok": true, "result": rep })).into_response()
            }
            Err(e) => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": e })),
            )
                .into_response(),
        },
        "complete" | "db_check" => {
            let mod_file = req
                .params
                .get("module_file")
                .and_then(Value::as_str)
                .map(|p| ctrl.paths.project_dir.join(p));
            let require_force_rls = req
                .params
                .get("require_force_rls")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            match check_rls_completion_with_options(
                &ctrl.pool,
                mod_file.as_deref(),
                require_force_rls,
            )
            .await
            {
                Ok(rep) => {
                    let code = if rep.done {
                        StatusCode::OK
                    } else {
                        StatusCode::UNPROCESSABLE_ENTITY
                    };
                    (code, Json(rep)).into_response()
                }
                Err(e) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(
                        json!({ "ok": false, "done": false, "skipped_is_done": false, "error": e }),
                    ),
                )
                    .into_response(),
            }
        }
        "reload_schema" => {
            match reload_rest_catalog(&ctrl.pool, &ctrl.rest.exposed_schemas, &ctrl.rest.catalog)
                .await
            {
                Ok(tables) => Json(json!({ "ok": true, "tables": tables })).into_response(),
                Err(e) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": e })),
                )
                    .into_response(),
            }
        }
        "gen_types" => {
            let schemas: Vec<String> = req
                .params
                .get("schemas")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .filter(|v: &Vec<String>| !v.is_empty())
                .unwrap_or_else(|| vec!["public".to_owned()]);
            match generate_typescript_database_types(&ctrl.pool, &schemas).await {
                Ok(ts) => Json(json!({ "ok": true, "typescript": ts })).into_response(),
                Err(e) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": e })),
                )
                    .into_response(),
            }
        }
        "task_get" => {
            let tid = req
                .params
                .get("task_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let found = match ctrl.worker.bg_engine {
                Some(ref bg) => bg.get_task_json(tid).await,
                None => None,
            };
            match found {
                Some(val) => Json(json!({ "ok": true, "task": val })).into_response(),
                None => (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "ok": false, "error": "Task not found" })),
                )
                    .into_response(),
            }
        }
        "auth_create_user" => {
            let email = req
                .params
                .get("email")
                .and_then(Value::as_str)
                .unwrap_or("");
            let password = req
                .params
                .get("password")
                .and_then(Value::as_str)
                .unwrap_or("supacloud-dev-password");
            let confirm = req
                .params
                .get("email_confirm")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            match create_or_upsert_ferriskey_project_user(
                &ctrl.auth_broker,
                email,
                password,
                confirm,
            )
            .await
            {
                Ok(user) => Json(json!({ "ok": true, "user": user })).into_response(),
                Err(e) => (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "ok": false, "error": e })),
                )
                    .into_response(),
            }
        }
        other => (
            StatusCode::NOT_FOUND,
            Json(json!({ "ok": false, "error": format!("Unknown control RPC method '{other}'") })),
        )
            .into_response(),
    }
}

async fn realtime_http_broadcast(
    State(ctrl): State<Arc<StandaloneControlState>>,
    headers: HeaderMap,
    Json(body): Json<PublicBroadcastRequest>,
) -> Response {
    let raw_tok = extract_raw_token_from_headers_or_query(&headers, None);
    if let Err(msg) = resolve_standalone_credential(raw_tok.as_deref(), &ctrl.secrets) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized", "message": msg })),
        )
            .into_response();
    }
    if let Some(items) = body.messages {
        for item in items {
            let msg = json!({
                "type": "broadcast",
                "event": item.event.unwrap_or_else(|| "message".to_owned()),
                "payload": item.payload.unwrap_or_else(|| json!({})),
            });
            ctrl.realtime_hub
                .broadcast(None, &ctrl.secrets.project_ref, &item.topic, msg);
        }
        return (StatusCode::ACCEPTED, Json(json!({ "ok": true }))).into_response();
    }
    if let Some(topic) = body.topic {
        let msg = json!({
            "type": "broadcast",
            "event": body.event.unwrap_or_else(|| "message".to_owned()),
            "payload": body.payload.unwrap_or_else(|| json!({})),
        });
        ctrl.realtime_hub
            .broadcast(None, &ctrl.secrets.project_ref, &topic, msg);
        return (StatusCode::ACCEPTED, Json(json!({ "ok": true }))).into_response();
    }
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "error": "Expected 'messages' array or 'topic'" })),
    )
        .into_response()
}

pub fn build_unified_standalone_router(
    ctrl: Arc<StandaloneControlState>,
    auth_broker: Arc<StandaloneAuthBrokerState>,
    storage: Arc<LocalStorageState>,
) -> Router {
    build_unified_standalone_router_with_app(ctrl, auth_broker, storage, None)
}

pub fn build_unified_standalone_router_with_app(
    ctrl: Arc<StandaloneControlState>,
    auth_broker: Arc<StandaloneAuthBrokerState>,
    storage: Arc<LocalStorageState>,
    app_proxy: Option<Arc<AppProxyState>>,
) -> Router {
    build_unified_standalone_router_full(ctrl, auth_broker, storage, app_proxy, None)
}

pub fn build_unified_standalone_router_full(
    ctrl: Arc<StandaloneControlState>,
    auth_broker: Arc<StandaloneAuthBrokerState>,
    storage: Arc<LocalStorageState>,
    app_proxy: Option<Arc<AppProxyState>>,
    mqtt_host: Option<Arc<StandaloneMqttHost>>,
) -> Router {
    let hub = ctrl.realtime_hub.clone();
    let registry = TenantRegistry::new(Some(ctrl.secrets.jwt_secret.clone()));
    let pg_ep = parse_pg_dsn_endpoint(&ctrl.pg_dsn);

    let active_jwks = ctrl
        .secrets
        .runtime_jwks
        .as_ref()
        .and_then(|s| s.snapshot_json());

    for alias in [
        ctrl.secrets.project_ref.as_str(),
        "default",
        "local",
        "localhost",
        "127",
    ] {
        let mut reg = json!({
            "id": alias,
            "jwt_secret": ctrl.secrets.jwt_secret,
            "db_host": pg_ep.host,
            "db_port": pg_ep.port,
            "db_name": pg_ep.dbname,
            "db_user": pg_ep.user,
            "db_password": pg_ep.password,
        });
        if let Some(ref jwks_doc) = active_jwks {
            reg["jwt_jwks"] = jwks_doc.clone();
        }
        if let Ok(t) = TenantConfig::from_registration(reg) {
            registry.register(t);
        }
    }

    let crdt_hub = CrdtRoomHub::with_tenant_registry(registry.clone());
    let shape_hub = ShapeStreamHub::with_tenant_registry(registry.clone());
    let pg_manager = PostgresListenerManager::with_shape_hub(hub.clone(), shape_hub.clone());
    let rt_state = RealtimeAppState {
        registry,
        hub,
        pg_manager,
        crdt_hub,
        shape_hub,
        control_token: ctrl.secrets.control_token.clone(),
    };

    let dg_bridge = StandaloneDataGatewayBridge::new(
        &ctrl.paths,
        &ctrl.secrets,
        ctrl.pool.clone(),
        storage,
        ctrl.rest.http.clone(),
        ctrl.rest.postrust.as_ref().map(|p| p.port),
        Some(&auth_broker.ferriskey),
    );
    let mqtt = mqtt_host
        .unwrap_or_else(|| StandaloneMqttHost::new(ctrl.pool.clone(), ctrl.secrets.clone()));

    let control_routes = Router::new()
        .route("/health", get(standalone_health))
        .route("/_supacloud/control/rpc", post(control_rpc_handler))
        .route("/realtime/v1/api/broadcast", post(realtime_http_broadcast))
        .with_state(ctrl.clone());

    let mut router = Router::new()
        .merge(control_routes)
        .merge(build_auth_broker_router(auth_broker))
        .merge(build_standalone_data_gateway_router(dg_bridge))
        .merge(build_mqtt_management_router(mqtt))
        .merge(create_realtime_router(rt_state));
    if let Some(app_state) = app_proxy {
        router = router.merge(build_app_bundle_proxy_router(app_state));
    }
    router.merge(build_worker_host_router(ctrl.worker.clone()))
}

pub fn discover_embedded_or_path_postrust(
    embedded_postrust: Option<PathBuf>,
    explicit_postrust: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(p) = explicit_postrust.filter(|p| p.is_file()) {
        return Some(p);
    }
    if let Ok(env_p) = std::env::var("SUPACLOUD_POSTRUST_BIN") {
        let p = PathBuf::from(env_p.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(p) = embedded_postrust.filter(|p| p.is_file()) {
        return Some(p);
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let cand = dir.join(if cfg!(windows) {
                "postrust.exe"
            } else {
                "postrust"
            });
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}
