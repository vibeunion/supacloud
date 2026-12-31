use crate::authorize;
use crate::broadcast::{
    next_connection_id, ChannelHub, PostgresChangeSubscription, TopicSubscriptionConfig,
};
use crate::crdt::{
    api_apply_update, api_compact_room, api_delete_room, api_get_room, api_list_rooms,
    crdt_ws_handler, CrdtRoomHub,
};
use crate::crdt_retention::{api_prune_all_snapshots, api_prune_tenant_snapshots};
use crate::postgres::PostgresListenerManager;
use crate::protocol::PhoenixV2Message;
use crate::shape_retention::{api_prune_all_shapes, api_prune_tenant_shapes};
use crate::shape_snapshot_handlers::api_snapshot_shape;
use crate::shape_stream::{
    api_delete_shape, api_ingest_shape, api_list_shapes, api_pull_shape, api_register_shape,
    shape_ws_handler, ShapeStreamHub,
};
use crate::subscriptions::{self, ChangeSpec};
use crate::tenant::{TenantConfig, TenantRegistry};
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, Query, Request, State,
    },
    http::{HeaderMap, StatusCode},
    middleware::{from_fn_with_state, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

static REALTIME_WS_UPGRADES_TOTAL: AtomicU64 = AtomicU64::new(0);

pub fn record_realtime_ws_upgrade() {
    REALTIME_WS_UPGRADES_TOTAL.fetch_add(1, Ordering::Relaxed);
}

pub fn realtime_ws_upgrades_total() -> u64 {
    REALTIME_WS_UPGRADES_TOTAL.load(Ordering::Relaxed)
}
use tokio::sync::mpsc;
use tower_http::cors::{Any, CorsLayer};
use tower_http::trace::TraceLayer;
use tracing::{debug, info, warn};

#[derive(Clone)]
pub struct AppState {
    pub registry: Arc<TenantRegistry>,
    pub hub: Arc<ChannelHub>,
    pub pg_manager: Arc<PostgresListenerManager>,
    pub crdt_hub: Arc<CrdtRoomHub>,
    pub shape_hub: Arc<ShapeStreamHub>,
    pub control_token: String,
}

#[derive(Debug, Deserialize)]
pub struct WsQuery {
    pub apikey: Option<String>,
    #[serde(default = "default_vsn")]
    pub vsn: String,
    #[serde(rename = "ref")]
    pub ref_: Option<String>,
}

fn default_vsn() -> String {
    "2.0.0".to_string()
}

async fn require_control_token(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    if !supacloud_runtime_core::security::verify_required_bearer_token(
        request.headers(),
        Some(state.control_token.as_str()),
    ) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(next.run(request).await)
}

pub fn create_router(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    let control = Router::new()
        .route("/api/tenants", post(register_tenant).get(list_tenants))
        .route(
            "/api/tenants/{id}",
            get(get_tenant).put(update_tenant).delete(delete_tenant),
        )
        .route(
            "/api/tenants/{id}/domains",
            axum::routing::put(update_tenant_domains),
        )
        .route("/api/tenants/{id}/cdc", post(ingest_cdc))
        .route("/api/tenants/{id}/crdt/rooms", get(api_list_rooms))
        .route(
            "/api/tenants/{id}/crdt/rooms/{room}",
            get(api_get_room).delete(api_delete_room),
        )
        .route(
            "/api/tenants/{id}/crdt/rooms/{room}/updates",
            post(api_apply_update),
        )
        .route(
            "/api/tenants/{id}/crdt/rooms/{room}/compact",
            post(api_compact_room),
        )
        .route(
            "/api/tenants/{id}/crdt/prune",
            post(api_prune_tenant_snapshots),
        )
        .route("/api/crdt/prune", post(api_prune_all_snapshots))
        .route(
            "/api/tenants/{id}/shapes",
            post(api_register_shape).get(api_list_shapes),
        )
        .route(
            "/api/tenants/{id}/shapes/prune",
            post(api_prune_tenant_shapes),
        )
        .route(
            "/api/tenants/{id}/shapes/{shape}",
            axum::routing::delete(api_delete_shape),
        )
        .route(
            "/api/tenants/{id}/shapes/{shape}/ingest",
            post(api_ingest_shape),
        )
        .route("/api/tenants/{id}/shapes/{shape}/pull", get(api_pull_shape))
        .route(
            "/api/tenants/{id}/shapes/{shape}/snapshot",
            get(api_snapshot_shape),
        )
        .route("/api/shapes/prune", post(api_prune_all_shapes))
        .route("/api/broadcast", post(api_broadcast))
        .route_layer(from_fn_with_state(state.clone(), require_control_token));

    Router::new()
        .route("/", get(health_check))
        .route("/healthcheck", get(health_check))
        .route("/realtime/v1/health", get(health_check))
        .route("/api/health", get(health_check))
        .route("/metrics", get(metrics))
        .route("/socket/websocket", get(ws_handler))
        .route("/realtime/v1/websocket", get(ws_handler))
        .route("/realtime/v1/crdt/{tenant}/{room}", get(crdt_ws_handler))
        .route(
            "/realtime/v1/shapes/{tenant}/{shape}",
            get(shape_ws_handler),
        )
        .merge(control)
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn health_check(State(state): State<AppState>) -> impl IntoResponse {
    Json(json!({
        "status": "ok",
        "engine": "supacloud-realtime-gateway/rust",
        "version": env!("CARGO_PKG_VERSION"),
        "connections": state.hub.connection_count(),
        "ws_upgrades_total": realtime_ws_upgrades_total(),
        "topics": state.hub.topic_count(),
        "crdt_rooms": state.crdt_hub.room_count(),
        "crdt_snapshot_days": state.crdt_hub.retention_config().crdt_snapshot_days,
        "crdt_snapshots_swept_total": state.crdt_hub.swept_snapshots_total(),
        "shape_streams": state.shape_hub.stream_count(),
        "shape_stream_days": state.shape_hub.retention_config().shape_stream_days,
        "shape_streams_swept_total": state.shape_hub.swept_streams_total(),
        "shape_cdc_events_total": state.shape_hub.cdc_events_total(),
        "shape_snapshots_total": state.shape_hub.snapshots_total(),
        "cluster_peers": state.hub.cluster_mesh_stats().map(|s| s.active_peers).unwrap_or(0),
    }))
}

async fn metrics(State(state): State<AppState>) -> impl IntoResponse {
    let mut base = format!(
        "# HELP supacloud_realtime_connections Current active WebSocket connections\n\
         # TYPE supacloud_realtime_connections gauge\n\
         supacloud_realtime_connections {}\n\
         # HELP supacloud_realtime_ws_upgrades_total Total accepted WebSocket upgrades served by Rust Realtime (:4000)\n\
         # TYPE supacloud_realtime_ws_upgrades_total counter\n\
         supacloud_realtime_ws_upgrades_total {}\n\
         # HELP supacloud_realtime_topics Current active topics\n\
         # TYPE supacloud_realtime_topics gauge\n\
         supacloud_realtime_topics {}\n\
         # HELP supacloud_realtime_crdt_rooms Current active CRDT rooms\n\
         # TYPE supacloud_realtime_crdt_rooms gauge\n\
         supacloud_realtime_crdt_rooms {}\n\
         # HELP supacloud_realtime_crdt_snapshots_swept_total Expired CRDT snapshots deleted by retention sweeper\n\
         # TYPE supacloud_realtime_crdt_snapshots_swept_total counter\n\
         supacloud_realtime_crdt_snapshots_swept_total {}\n\
         # HELP supacloud_realtime_shape_streams Current active local-first shape streams\n\
         # TYPE supacloud_realtime_shape_streams gauge\n\
         supacloud_realtime_shape_streams {}\n\
         # HELP supacloud_realtime_shape_streams_swept_total Expired shape streams deleted by retention sweeper\n\
         # TYPE supacloud_realtime_shape_streams_swept_total counter\n\
         supacloud_realtime_shape_streams_swept_total {}\n\
         # HELP supacloud_realtime_shape_cdc_events_total Postgres CDC WAL mutations automatically routed into Shape streams\n\
         # TYPE supacloud_realtime_shape_cdc_events_total counter\n\
         supacloud_realtime_shape_cdc_events_total {}\n\
         # HELP supacloud_realtime_shape_snapshots_total Consistent tenant-table initial and must_refetch snapshots served\n\
         # TYPE supacloud_realtime_shape_snapshots_total counter\n\
         supacloud_realtime_shape_snapshots_total {}\n\
         # HELP supacloud_realtime_lagging_drops_total Messages dropped due to slow WebSocket consumers\n\
         # TYPE supacloud_realtime_lagging_drops_total counter\n\
         supacloud_realtime_lagging_drops_total {}\n",
        state.hub.connection_count(),
        realtime_ws_upgrades_total(),
        state.hub.topic_count(),
        state.crdt_hub.room_count(),
        state.crdt_hub.swept_snapshots_total(),
        state.shape_hub.stream_count(),
        state.shape_hub.swept_streams_total(),
        state.shape_hub.cdc_events_total(),
        state.shape_hub.snapshots_total(),
        state.hub.lagging_drops_total()
    );
    base.push_str(&crate::tenant::render_realtime_legacy_api_key_uses_prometheus());
    base
}

async fn register_tenant(State(state): State<AppState>, Json(payload): Json<Value>) -> Response {
    let tenant = match TenantConfig::from_registration(payload) {
        Ok(tenant) => tenant,
        Err(error) => {
            return (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({ "error": error })),
            )
                .into_response();
        }
    };

    info!(id = %tenant.id, "Registering tenant in native Realtime Gateway");
    state.pg_manager.start_listener(tenant.clone());
    state.registry.register(tenant);

    (
        StatusCode::CREATED,
        Json(json!({ "message": "Tenant registered successfully" })),
    )
        .into_response()
}

async fn list_tenants(State(state): State<AppState>, headers: HeaderMap) -> impl IntoResponse {
    let scoped_ref = extract_ws_header_project_ref(&headers).filter(|s| !s.starts_with('_'));
    let redacted: Vec<TenantConfig> = state
        .registry
        .list()
        .into_iter()
        .filter(|tenant| match scoped_ref {
            Some(target) => tenant.id == target || tenant.external_id.as_deref() == Some(target),
            None => true,
        })
        .map(|tenant| tenant.redacted())
        .collect();
    Json(redacted)
}

async fn get_tenant(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<TenantConfig>, StatusCode> {
    state
        .registry
        .get(&id)
        .map(|tenant| Json(tenant.redacted()))
        .ok_or(StatusCode::NOT_FOUND)
}

async fn delete_tenant(State(state): State<AppState>, Path(id): Path<String>) -> impl IntoResponse {
    info!(id = %id, "Removing tenant from Realtime Gateway");
    state.pg_manager.stop_listener(&id);
    authorize::evict_tenant_authz_pool(&id);
    state.crdt_hub.evict_tenant(&id).await;
    state.shape_hub.evict_tenant(&id).await;
    let removed = state.registry.remove(&id);

    if removed.is_some() {
        (
            StatusCode::OK,
            Json(json!({ "message": "Tenant deleted successfully" })),
        )
    } else {
        (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Tenant not found" })),
        )
    }
}

async fn update_tenant(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(payload): Json<Value>,
) -> Response {
    let tenant = match TenantConfig::from_registration(payload) {
        Ok(tenant) => tenant,
        Err(error) => {
            return (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({ "error": error })),
            )
                .into_response();
        }
    };
    if tenant.id != id && tenant.external_id.as_deref() != Some(id.as_str()) {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": "tenant id does not match the URL" })),
        )
            .into_response();
    }
    info!(id = %tenant.id, "Updating tenant in native Realtime Gateway");
    authorize::evict_tenant_authz_pool(&tenant.id);
    state.pg_manager.start_listener(tenant.clone());
    state.registry.register(tenant);
    (
        StatusCode::OK,
        Json(json!({ "message": "Tenant updated successfully" })),
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
struct TenantDomainsUpdateBody {
    domains: Vec<String>,
}

async fn update_tenant_domains(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<TenantDomainsUpdateBody>,
) -> Response {
    let Some(updated) = state.registry.update_domains(&id, body.domains) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Tenant not found" })),
        )
            .into_response();
    };
    (
        StatusCode::OK,
        Json(json!({
            "message": "Tenant domains updated successfully",
            "id": updated.id,
            "domains": updated.domains,
        })),
    )
        .into_response()
}

/// Retired. Injecting a decoded row here skipped `realtime.apply_rls`.
async fn ingest_cdc() -> impl IntoResponse {
    (
        StatusCode::GONE,
        Json(json!({
            "error": "postgres_changes are read from the tenant replication slot and filtered by realtime.apply_rls"
        })),
    )
}

#[derive(Debug, Deserialize)]
struct BroadcastBody {
    #[serde(alias = "tenant", alias = "ref")]
    tenant_id: String,
    topic: String,
    payload: Value,
}

async fn api_broadcast(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BroadcastBody>,
) -> Response {
    if let Some(scoped_ref) =
        extract_ws_header_project_ref(&headers).filter(|s| !s.starts_with('_'))
    {
        if body.tenant_id != scoped_ref {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": "FORBIDDEN",
                    "message": "Tenant-scoped Realtime credential cannot broadcast to another tenant",
                })),
            )
                .into_response();
        }
    }
    state
        .hub
        .broadcast(None, &body.tenant_id, &body.topic, body.payload);
    Json(json!({ "status": "broadcasted" })).into_response()
}

fn extract_ws_header_project_ref(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-supacloud-project-ref")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('_'))
}

fn resolve_ws_tenant(
    registry: &TenantRegistry,
    query: &WsQuery,
    headers: &HeaderMap,
    apikey: &str,
    trusted_proxy: bool,
) -> Result<Option<TenantConfig>, &'static str> {
    let explicit_query = query
        .ref_
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let explicit_header = if trusted_proxy {
        extract_ws_header_project_ref(headers)
    } else {
        None
    };
    match (explicit_query, explicit_header) {
        (Some(q), Some(h)) if !q.eq_ignore_ascii_case(h) => return Ok(None),
        (Some(q), _) => return Ok(registry.get(q)),
        (None, Some(h)) => return Ok(registry.get(h)),
        (None, None) => {}
    }
    let host_headers: &[&str] = if trusted_proxy {
        &["host", "x-forwarded-host"]
    } else {
        &["host"]
    };
    for header_name in host_headers {
        if let Some(raw_host) = headers.get(*header_name).and_then(|v| v.to_str().ok()) {
            if let Some(tenant) = registry.resolve_tenant_by_host(raw_host)? {
                return Ok(Some(tenant));
            }
            if supacloud_contracts::project_ref_from_api_host(raw_host).is_some() {
                return Ok(None);
            }
        }
    }
    if !apikey.is_empty() {
        if let Some(tenant) = registry.resolve_tenant(apikey) {
            return Ok(Some(tenant));
        }
    }
    Ok(registry.get("default"))
}

async fn ws_handler(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    extensions: axum::http::Extensions,
    ws: WebSocketUpgrade,
) -> Response {
    let peer_addr = extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|ci| ci.0);
    let trusted_proxy =
        supacloud_runtime_core::proxy_stream::is_trusted_reverse_proxy_peer(peer_addr);
    let apikey = query.apikey.clone().unwrap_or_default();
    let tenant = match resolve_ws_tenant(&state.registry, &query, &headers, &apikey, trusted_proxy)
    {
        Ok(Some(tenant)) => tenant,
        Ok(None) | Err(_) => return StatusCode::UNAUTHORIZED.into_response(),
    };
    if apikey.is_empty() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(mut claims) = state
        .registry
        .verify_jwt_payload_for_tenant(&apikey, &tenant)
    else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let role = claims
        .get("role")
        .and_then(Value::as_str)
        .filter(|role| !role.is_empty())
        .unwrap_or("anon")
        .to_owned();
    if claims.get("role").and_then(Value::as_str).is_none() {
        claims["role"] = json!(role);
    }
    let tenant_id = tenant.id;
    let client_vsn = query.vsn;

    record_realtime_ws_upgrade();
    ws.on_upgrade(move |socket| handle_socket(socket, state, tenant_id, role, claims, client_vsn))
}

async fn handle_socket(
    socket: WebSocket,
    state: AppState,
    tenant_id: String,
    role: String,
    claims: Value,
    client_vsn: String,
) {
    let conn_id = next_connection_id();
    let (mut ws_sender, mut ws_receiver) = socket.split();
    let (tx, mut rx) = mpsc::channel::<PhoenixV2Message>(crate::broadcast::CONN_OUTBOX_CAPACITY);

    let lagged_notify =
        state
            .hub
            .add_connection(conn_id.clone(), tenant_id.clone(), role.clone(), tx);
    state.hub.update_connection_auth(&conn_id, role, claims);
    info!(conn_id = %conn_id, tenant = %tenant_id, vsn = %client_vsn, "WebSocket client connected");

    // Task to send messages from bounded channel to WebSocket client with slow-consumer eviction
    let conn_id_clone = conn_id.clone();
    let lagged_for_send = Arc::clone(&lagged_notify);
    let send_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = lagged_for_send.notified() => {
                    warn!(conn_id = %conn_id_clone, "Evicting slow Realtime WebSocket consumer (outbox full)");
                    let _ = ws_sender.send(Message::Close(None)).await;
                    break;
                }
                maybe_msg = rx.recv() => {
                    let Some(msg) = maybe_msg else { break; };
                    if let Some(raw_bytes) = msg.raw_binary {
                        if let Err(e) = ws_sender.send(Message::Binary(raw_bytes.into())).await {
                            debug!(conn_id = %conn_id_clone, error = %e, "Failed to send binary WS message");
                            break;
                        }
                    } else {
                        match msg.encode_for_client(&client_vsn) {
                            Ok(text) => {
                                if let Err(e) = ws_sender.send(Message::Text(text.into())).await {
                                    debug!(conn_id = %conn_id_clone, error = %e, "Failed to send WS message");
                                    break;
                                }
                            }
                            Err(e) => {
                                warn!(conn_id = %conn_id_clone, error = %e, "Failed to encode message");
                            }
                        }
                    }
                }
            }
        }
    });

    // Loop to read incoming WebSocket messages from client
    let hub = state.hub.clone();
    let conn_id_recv = conn_id.clone();
    while let Some(Ok(msg)) = ws_receiver.next().await {
        match msg {
            Message::Text(text) => {
                let text_str = text.as_str();
                match PhoenixV2Message::decode_client_frame(text_str) {
                    Ok(parsed) => {
                        handle_client_message(&state, &tenant_id, &conn_id_recv, parsed).await;
                    }
                    Err(e) => {
                        warn!(conn_id = %conn_id_recv, error = %e, "Malformed Phoenix frame received");
                    }
                }
            }
            Message::Binary(bytes) => {
                // encoding == 0 carries raw binary payloads (Yjs v1 CRDT updates or raw bytes);
                // encoding == 1 carries JSON userBroadcastPush payloads.
                if bytes.get(6) == Some(&0) {
                    match PhoenixV2Message::decode_raw_binary_broadcast_push(bytes.as_ref()) {
                        Ok(raw_push) => {
                            handle_raw_binary_broadcast(
                                &state,
                                &tenant_id,
                                &conn_id_recv,
                                raw_push,
                            )
                            .await;
                        }
                        Err(e) => {
                            warn!(
                                conn_id = %conn_id_recv,
                                error = %e,
                                "Malformed raw binary Realtime broadcast frame"
                            );
                        }
                    }
                } else {
                    match PhoenixV2Message::decode_user_broadcast_push(bytes.as_ref()) {
                        Ok(parsed) => {
                            handle_client_message(&state, &tenant_id, &conn_id_recv, parsed).await;
                        }
                        Err(e) => {
                            warn!(
                                conn_id = %conn_id_recv,
                                error = %e,
                                kind = bytes.first().copied(),
                                "Unparseable or unknown-kind binary Realtime frame"
                            );
                        }
                    }
                }
            }
            Message::Ping(_) => {}
            Message::Pong(_) => {}
            Message::Close(_) => break,
        }
    }

    // Client disconnected. Drop the subscription rows first so a later poll
    // cannot hand this socket a change it has already left.
    send_task.abort();
    let subscription_ids = hub.subscription_db_ids(&conn_id);
    if let Some(tenant) = state.registry.get(&tenant_id) {
        if let Err(error) = subscriptions::delete_subscriptions(&tenant, &subscription_ids).await {
            warn!(conn_id = %conn_id, error = %error, "Failed to delete realtime.subscription rows");
        }
    }
    let presence_diffs = hub.remove_connection(&conn_id);
    for (topic, diff) in presence_diffs {
        let diff_msg =
            PhoenixV2Message::presence_diff(&topic, json!(diff.joins), json!(diff.leaves));
        hub.send_to_topic(&tenant_id, &topic, None, diff_msg);
    }
    info!(conn_id = %conn_id, "WebSocket client disconnected");
}

fn phoenix_crdt_room_id(topic: &str, is_private: bool) -> String {
    let base = topic.strip_prefix("realtime:").unwrap_or(topic).trim();
    if is_private {
        format!("private:{base}")
    } else {
        base.to_owned()
    }
}

async fn handle_raw_binary_broadcast(
    state: &AppState,
    tenant_id: &str,
    conn_id: &str,
    push: crate::protocol::RawBinaryBroadcastPush,
) {
    let hub = &state.hub;
    if !hub.can_broadcast(conn_id, &push.topic) {
        if hub.broadcast_ack_enabled(conn_id, &push.topic) && push.reference.is_some() {
            let reply = PhoenixV2Message::reply(
                push.join_ref,
                push.reference,
                &push.topic,
                "error",
                json!({ "reason": "unauthorized" }),
            );
            hub.send_to_connection(conn_id, reply);
        }
        return;
    }

    if hub.is_crdt_enabled(conn_id, &push.topic) {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| i64::try_from(d.as_millis()).unwrap_or(0))
            .unwrap_or(0);
        let crdt_room_id =
            phoenix_crdt_room_id(&push.topic, hub.subscription_private(conn_id, &push.topic));
        if let Err(err) = state
            .crdt_hub
            .apply_raw_yjs_update_persisted(
                tenant_id,
                &crdt_room_id,
                conn_id,
                now_ms,
                &push.payload,
            )
            .await
        {
            debug!(
                conn_id = %conn_id,
                topic = %push.topic,
                error = %err,
                "Non-Yjs raw binary payload on CRDT-enabled Phoenix channel; relaying raw frame"
            );
        }
    }

    hub.broadcast_binary(
        Some(conn_id),
        tenant_id,
        &push.topic,
        &push.event,
        &push.payload,
    );

    if hub.broadcast_ack_enabled(conn_id, &push.topic) {
        if let Some(reference) = push.reference {
            let reply = PhoenixV2Message::reply(
                push.join_ref,
                Some(reference),
                &push.topic,
                "ok",
                json!({}),
            );
            hub.send_to_connection(conn_id, reply);
        }
    }
}

async fn handle_client_message(
    state: &AppState,
    tenant_id: &str,
    conn_id: &str,
    msg: PhoenixV2Message,
) {
    let hub = &state.hub;
    let topic = &msg.topic;
    let event = &msg.event;
    let join_ref = msg.join_ref.clone();
    let reference = msg.reference.clone();

    // 1. Heartbeat on topic "phoenix"
    if topic == "phoenix" && event == "heartbeat" {
        let reply = PhoenixV2Message::reply(None, reference, "phoenix", "ok", json!({}));
        hub.send_to_connection(conn_id, reply);
        return;
    }

    // 2. phx_join
    if event == "phx_join" {
        if let Some(token) = msg.payload.get("access_token").and_then(Value::as_str) {
            if !token.is_empty() {
                match verify_join_access_token(state, tenant_id, token) {
                    Ok((role, claims)) => {
                        hub.update_connection_auth(conn_id, role.clone(), claims.clone());
                        reauthorize_private_channels(state, tenant_id, conn_id, &role, &claims)
                            .await;
                    }
                    Err(reason) => {
                        let reply = PhoenixV2Message::reply(
                            join_ref,
                            reference,
                            topic,
                            "error",
                            json!({ "reason": reason }),
                        );
                        hub.send_to_connection(conn_id, reply);
                        return;
                    }
                }
            }
        }
        let Some(claims) = hub.connection_claims(conn_id) else {
            return;
        };
        let config = msg.payload.get("config").cloned().unwrap_or(json!({}));
        let broadcast_self = config
            .get("broadcast")
            .and_then(|b| b.get("self"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let broadcast_ack = config
            .get("broadcast")
            .and_then(|b| b.get("ack"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let presence_enabled = config
            .get("presence")
            .and_then(|p| p.get("enabled"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        let presence_key = config
            .get("presence")
            .and_then(|p| p.get("key"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        let crdt_enabled = config
            .get("crdt")
            .and_then(|c| c.get("enabled"))
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let is_private = config
            .get("private")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let can_broadcast = if is_private {
            let Some(tenant) = state.registry.get(tenant_id) else {
                let reply = PhoenixV2Message::reply(
                    join_ref,
                    reference,
                    topic,
                    "error",
                    json!({ "reason": "private channel authorization requires a registered tenant" }),
                );
                hub.send_to_connection(conn_id, reply);
                return;
            };
            let role = hub
                .connection_role(conn_id)
                .unwrap_or_else(|| "anon".to_string());
            match authorize::authorize_private(&tenant, topic, &role, &claims).await {
                Ok(authorization) if authorization.read => authorization.write,
                Ok(_) => {
                    let reply = PhoenixV2Message::reply(
                        join_ref,
                        reference,
                        topic,
                        "error",
                        json!({ "reason": "Unauthorized" }),
                    );
                    hub.send_to_connection(conn_id, reply);
                    return;
                }
                Err(reason) => {
                    warn!(conn_id = %conn_id, topic = %topic, %reason, "private channel authorization failed closed");
                    let reply = PhoenixV2Message::reply(
                        join_ref,
                        reference,
                        topic,
                        "error",
                        json!({ "reason": reason }),
                    );
                    hub.send_to_connection(conn_id, reply);
                    return;
                }
            }
        } else {
            true
        };

        let mut specs: Vec<ChangeSpec> = Vec::new();
        if let Some(changes_val) = config.get("postgres_changes").and_then(Value::as_array) {
            for (idx, item) in changes_val.iter().enumerate() {
                let Some(obj) = item.as_object() else {
                    continue;
                };
                match subscriptions::change_spec_from_config(obj, idx) {
                    Ok(spec) => specs.push(spec),
                    Err(reason) => {
                        let reply = PhoenixV2Message::reply(
                            join_ref,
                            reference,
                            topic,
                            "error",
                            json!({ "reason": reason }),
                        );
                        hub.send_to_connection(conn_id, reply);
                        return;
                    }
                }
            }
        }

        let stored = if specs.is_empty() {
            Vec::new()
        } else {
            let Some(tenant) = state.registry.get(tenant_id) else {
                let reply = PhoenixV2Message::reply(
                    join_ref,
                    reference,
                    topic,
                    "error",
                    json!({
                        "reason": "postgres_changes subscription was not stored: tenant is not registered"
                    }),
                );
                hub.send_to_connection(conn_id, reply);
                return;
            };
            match subscriptions::store_subscriptions(&tenant, &claims, &specs).await {
                Ok(stored) => stored,
                Err(reason) => {
                    let reply = PhoenixV2Message::reply(
                        join_ref,
                        reference,
                        topic,
                        "error",
                        json!({ "reason": reason }),
                    );
                    hub.send_to_connection(conn_id, reply);
                    return;
                }
            }
        };

        let mut change_subs = Vec::new();
        for (spec, row) in specs.iter().zip(stored.iter()) {
            change_subs.push(PostgresChangeSubscription {
                id: Some(spec.client_id.clone()),
                db_id: Some(row.db_id.clone()),
                event: spec.action_filter.clone(),
                schema: spec.schema.clone(),
                table: Some(spec.table.clone()),
            });
        }

        let (replayed_crdt_bytes, crdt_lease) = if crdt_enabled {
            let crdt_room_id = phoenix_crdt_room_id(topic, is_private);
            let (bytes, lease) = state
                .crdt_hub
                .join_phoenix_crdt_room(tenant_id, &crdt_room_id)
                .await;
            (bytes, Some(Arc::new(lease)))
        } else {
            (None, None)
        };

        let sub_config = TopicSubscriptionConfig {
            join_ref: join_ref.clone(),
            broadcast_self,
            broadcast_ack,
            presence_enabled,
            presence_key,
            crdt_enabled,
            crdt_lease,
            private: is_private,
            can_broadcast,
            postgres_changes: change_subs,
        };

        hub.subscribe(conn_id, tenant_id, topic, sub_config);

        // Send phx_reply: ok directly to connecting client
        let reply = PhoenixV2Message::reply(
            join_ref,
            reference,
            topic,
            "ok",
            json!({
                "postgres_changes": postgres_changes_reply(&specs)
            }),
        );
        hub.send_to_connection(conn_id, reply);

        if presence_enabled {
            // Phoenix clients buffer presence diffs until they receive the
            // initial state, so an empty room still needs this frame. Without
            // it a client's own first track() never appears in presenceState().
            let pres_state = hub.get_presence_state(tenant_id, topic);
            let state_msg = PhoenixV2Message::presence_state(topic, pres_state);
            hub.send_to_connection(conn_id, state_msg);
        }

        if let Some(yjs_bytes) = replayed_crdt_bytes.filter(|b| !b.is_empty()) {
            hub.send_to_connection(
                conn_id,
                PhoenixV2Message::binary_user_broadcast(topic, "crdt_state", &yjs_bytes),
            );
        }
        return;
    }

    // 3. phx_leave
    if event == "phx_leave" {
        let subscription_ids = hub.subscription_db_ids_for_topic(conn_id, Some(topic));
        if let Some(tenant) = state.registry.get(tenant_id) {
            if let Err(error) =
                subscriptions::delete_subscriptions(&tenant, &subscription_ids).await
            {
                warn!(conn_id = %conn_id, error = %error, "Failed to delete realtime.subscription rows");
            }
        }
        let diff = hub.unsubscribe(conn_id, tenant_id, topic);
        if let Some(diff) = diff {
            let diff_msg =
                PhoenixV2Message::presence_diff(topic, json!(diff.joins), json!(diff.leaves));
            hub.send_to_topic(tenant_id, topic, None, diff_msg);
        }

        let reply = PhoenixV2Message::reply(join_ref, reference, topic, "ok", json!({}));
        hub.send_to_connection(conn_id, reply);
        return;
    }

    // 4. broadcast
    if event == "broadcast" {
        if !hub.can_broadcast(conn_id, topic) {
            let reply = PhoenixV2Message::reply(
                join_ref,
                reference,
                topic,
                "error",
                json!({ "reason": "Unauthorized" }),
            );
            hub.send_to_connection(conn_id, reply);
            return;
        }
        let bcast_payload = msg.payload.clone();
        hub.broadcast(Some(conn_id), tenant_id, topic, bcast_payload);

        // Send ack if requested
        if let Some(ref r) = reference {
            let reply = PhoenixV2Message::reply(join_ref, Some(r.clone()), topic, "ok", json!({}));
            hub.send_to_connection(conn_id, reply);
        }
        return;
    }

    // 5. presence
    if event == "presence" {
        if !hub.presence_enabled(conn_id, topic) {
            if let Some(reference) = reference {
                let reply =
                    PhoenixV2Message::reply(join_ref, Some(reference), topic, "ok", json!({}));
                hub.send_to_connection(conn_id, reply);
            }
            return;
        }
        if !hub.can_broadcast(conn_id, topic) {
            let reply = PhoenixV2Message::reply(
                join_ref,
                reference,
                topic,
                "error",
                json!({ "reason": "Unauthorized" }),
            );
            hub.send_to_connection(conn_id, reply);
            return;
        }
        let pres_type = msg.payload.get("event").and_then(|v| v.as_str());
        if pres_type == Some("track") {
            let payload = msg.payload.get("payload").cloned().unwrap_or(json!({}));
            let key = hub.presence_key(conn_id, topic);
            let diff = hub.track_presence(conn_id, tenant_id, topic, key, payload);
            let diff_msg =
                PhoenixV2Message::presence_diff(topic, json!(diff.joins), json!(diff.leaves));
            hub.send_to_topic(tenant_id, topic, None, diff_msg);

            if let Some(ref r) = reference {
                let reply =
                    PhoenixV2Message::reply(join_ref, Some(r.clone()), topic, "ok", json!({}));
                hub.send_to_connection(conn_id, reply);
            }
        } else if pres_type == Some("untrack") {
            let diff = hub.untrack_presence(conn_id, tenant_id, topic);
            if let Some(diff) = diff {
                let diff_msg =
                    PhoenixV2Message::presence_diff(topic, json!(diff.joins), json!(diff.leaves));
                hub.send_to_topic(tenant_id, topic, None, diff_msg);
            }

            if let Some(ref r) = reference {
                let reply =
                    PhoenixV2Message::reply(join_ref, Some(r.clone()), topic, "ok", json!({}));
                hub.send_to_connection(conn_id, reply);
            }
        }
        return;
    }

    // 6. access_token update
    if event == "access_token" {
        let token = msg
            .payload
            .get("access_token")
            .and_then(|value| value.as_str())
            .unwrap_or_default();
        let verified = (!token.is_empty())
            .then(|| state.registry.get(tenant_id))
            .flatten()
            .and_then(|tenant| {
                state
                    .registry
                    .verify_jwt_payload_for_tenant(token, &tenant)
                    .map(|claims| (tenant, claims))
            });
        let valid = match verified {
            Some((tenant, claims)) => {
                let role = claims
                    .get("role")
                    .and_then(Value::as_str)
                    .filter(|role| !role.is_empty())
                    .unwrap_or("anon")
                    .to_owned();
                hub.update_connection_auth(conn_id, role.clone(), claims.clone());
                let subscription_ids = hub.subscription_db_ids(conn_id);
                if let Err(error) =
                    subscriptions::update_claims(&tenant, &subscription_ids, &claims).await
                {
                    warn!(conn_id = %conn_id, error = %error, "Failed to update realtime.subscription claims");
                }
                reauthorize_private_channels(state, tenant_id, conn_id, &role, &claims).await;
                true
            }
            None => false,
        };
        if let Some(ref r) = reference {
            let reply = if valid {
                PhoenixV2Message::reply(join_ref, Some(r.clone()), topic, "ok", json!({}))
            } else {
                PhoenixV2Message::reply(
                    join_ref,
                    Some(r.clone()),
                    topic,
                    "error",
                    json!({ "reason": "invalid access_token" }),
                )
            };
            hub.send_to_connection(conn_id, reply);
        }
        return;
    }

    // Default: reply ok for unknown messages
    if let Some(ref r) = reference {
        let reply = PhoenixV2Message::reply(join_ref, Some(r.clone()), topic, "ok", json!({}));
        hub.send_to_connection(conn_id, reply);
    }
}

/// Re-run the `realtime.messages` probe for every private topic after a token
/// refresh. A read revocation leaves the channel; a write revocation keeps the
/// subscription but refuses later broadcasts.
async fn reauthorize_private_channels(
    state: &AppState,
    tenant_id: &str,
    conn_id: &str,
    role: &str,
    claims: &Value,
) {
    let topics = state.hub.private_topics(conn_id);
    if topics.is_empty() {
        return;
    }
    let Some(tenant) = state.registry.get(tenant_id) else {
        for topic in topics {
            state.hub.set_can_broadcast(conn_id, &topic, false);
        }
        return;
    };
    for topic in topics {
        match authorize::authorize_private(&tenant, &topic, role, claims).await {
            Ok(authorization) if authorization.read => {
                state
                    .hub
                    .set_can_broadcast(conn_id, &topic, authorization.write);
            }
            Ok(_) | Err(_) => {
                state.hub.set_can_broadcast(conn_id, &topic, false);
                let reply = PhoenixV2Message::error_reply(
                    None,
                    None,
                    &topic,
                    "Unauthorized after access_token refresh",
                );
                state.hub.send_to_connection(conn_id, reply);
            }
        }
    }
}

fn verify_join_access_token(
    state: &AppState,
    tenant_id: &str,
    token: &str,
) -> Result<(String, Value), String> {
    let tenant = state
        .registry
        .get(tenant_id)
        .ok_or_else(|| "tenant is not registered".to_string())?;
    let claims = state
        .registry
        .verify_jwt_payload_for_tenant(token, &tenant)
        .ok_or_else(|| "invalid access_token".to_string())?;
    let role = claims
        .get("role")
        .and_then(Value::as_str)
        .filter(|role| !role.is_empty())
        .unwrap_or("anon")
        .to_owned();
    Ok((role, claims))
}

fn postgres_changes_reply(specs: &[ChangeSpec]) -> Value {
    Value::Array(
        specs
            .iter()
            .map(|spec| {
                json!({
                    "id": spec.client_id,
                    "event": spec.client_event,
                    "schema": spec.client_schema,
                    "table": spec.client_table,
                    "filter": spec.filter,
                })
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broadcast::TopicSubscriptionConfig;
    use crate::postgres::PostgresListenerManager;
    use crate::tenant::TenantRegistry;
    fn hs256_token(secret: &str, role: &str, subject: &str) -> String {
        let exp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 600;
        let claims = serde_json::json!({
            "role": role,
            "sub": subject,
            "exp": exp,
        });
        jsonwebtoken::encode(
            &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256),
            &claims,
            &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()).unwrap(),
        )
        .expect("encode test HS256 JWT")
    }

    fn user_broadcast_push(
        join_ref: &str,
        reference: &str,
        topic: &str,
        event: &str,
        payload: &[u8],
    ) -> Vec<u8> {
        let mut frame = vec![
            3,
            join_ref.len() as u8,
            reference.len() as u8,
            topic.len() as u8,
            event.len() as u8,
            0,
            1,
        ];
        frame.extend_from_slice(join_ref.as_bytes());
        frame.extend_from_slice(reference.as_bytes());
        frame.extend_from_slice(topic.as_bytes());
        frame.extend_from_slice(event.as_bytes());
        frame.extend_from_slice(payload);
        frame
    }

    async fn deliver(frame: &[u8]) -> Vec<PhoenixV2Message> {
        let parsed = PhoenixV2Message::decode_user_broadcast_push(frame).unwrap();
        let topic = parsed.topic.clone();
        let hub = ChannelHub::new();
        let (tx, mut rx) = mpsc::channel(crate::broadcast::CONN_OUTBOX_CAPACITY);
        hub.add_connection("conn".into(), "tenant".into(), "anon".into(), tx);
        hub.subscribe(
            "conn",
            "tenant",
            &topic,
            TopicSubscriptionConfig {
                join_ref: parsed.join_ref.clone(),
                broadcast_self: true,
                broadcast_ack: true,
                presence_key: None,
                presence_enabled: true,
                crdt_enabled: false,
                crdt_lease: None,
                private: false,
                can_broadcast: true,
                postgres_changes: Vec::new(),
            },
        );
        let state = AppState {
            registry: TenantRegistry::new(None),
            hub: hub.clone(),
            pg_manager: PostgresListenerManager::new(hub),
            crdt_hub: CrdtRoomHub::new(),
            shape_hub: ShapeStreamHub::new(),
            control_token: "control".into(),
        };
        handle_client_message(&state, "tenant", "conn", parsed).await;
        let mut messages = Vec::new();
        while let Ok(message) = rx.try_recv() {
            messages.push(message);
        }
        messages
    }

    #[test]
    fn postgres_changes_reply_echoes_the_client_binding() {
        let reply = postgres_changes_reply(&[ChangeSpec {
            client_id: "client-1".into(),
            client_event: "insert".into(),
            client_schema: None,
            client_table: Some("cards".into()),
            action_filter: "INSERT".into(),
            schema: "public".into(),
            table: "cards".into(),
            filter: Some("id=eq.42".into()),
            filters: Vec::new(),
            selected_columns: None,
        }]);
        assert_eq!(reply[0]["id"], "client-1");
        assert_eq!(reply[0]["event"], "insert");
        assert_eq!(reply[0]["schema"], Value::Null);
        assert_eq!(reply[0]["table"], "cards");
        assert_eq!(reply[0]["filter"], "id=eq.42");
    }

    #[test]
    fn phoenix_crdt_room_id_separates_private_and_public_topics() {
        assert_eq!(phoenix_crdt_room_id("realtime:room", false), "room");
        assert_eq!(phoenix_crdt_room_id("room", false), "room");
        assert_eq!(phoenix_crdt_room_id("realtime:room", true), "private:room");
        assert_eq!(phoenix_crdt_room_id("room", true), "private:room");
        assert_ne!(
            phoenix_crdt_room_id("realtime:room", true),
            phoenix_crdt_room_id("realtime:room", false)
        );
    }

    #[test]
    fn join_access_token_is_verified_against_the_tenant() {
        let secret = "join-access-token-test-secret-at-least-32-characters";
        let registry = TenantRegistry::new(None);
        registry.register(
            TenantConfig::from_registration(json!({
                "id": "tenant",
                "jwt_secret": secret,
            }))
            .unwrap(),
        );
        let hub = ChannelHub::new();
        let state = AppState {
            registry,
            hub: hub.clone(),
            pg_manager: PostgresListenerManager::new(hub),
            crdt_hub: CrdtRoomHub::new(),
            shape_hub: ShapeStreamHub::new(),
            control_token: "control".into(),
        };

        let (role, claims) = verify_join_access_token(
            &state,
            "tenant",
            &hs256_token(secret, "authenticated", "u1"),
        )
        .unwrap();
        assert_eq!(role, "authenticated");
        assert_eq!(claims["sub"], "u1");
        assert!(verify_join_access_token(&state, "tenant", "not-a-jwt").is_err());
    }

    #[tokio::test]
    async fn binary_broadcast_with_a_ref_produces_a_json_phx_reply_ack() {
        let frame = user_broadcast_push(
            "1",
            "4",
            "realtime:room",
            "test-event",
            br#"{"message":"test"}"#,
        );
        let messages = deliver(&frame).await;
        let ack = messages
            .iter()
            .find(|message| message.event == "phx_reply")
            .expect("a broadcast with a ref must be acknowledged");
        assert_eq!(ack.join_ref.as_deref(), Some("1"));
        assert_eq!(ack.reference.as_deref(), Some("4"));
        assert_eq!(ack.payload["status"], "ok");
        let encoded = ack.encode_for_client("2.0.0").unwrap();
        assert!(
            encoded.starts_with('['),
            "the v2 acknowledgement stays a Phoenix JSON text array"
        );
        let decoded = PhoenixV2Message::decode_client_frame(&encoded).unwrap();
        assert_eq!(decoded.event, "phx_reply");
        assert_eq!(decoded.reference.as_deref(), Some("4"));
    }

    #[tokio::test]
    async fn binary_broadcast_without_a_ref_is_not_acknowledged() {
        let frame = user_broadcast_push(
            "1",
            "",
            "realtime:room",
            "test-event",
            br#"{"message":"test"}"#,
        );
        let messages = deliver(&frame).await;
        assert!(messages.iter().all(|message| message.event != "phx_reply"));
    }

    #[tokio::test]
    async fn access_token_refresh_reauthorizes_private_channels_fail_closed() {
        let secret = "refresh-access-token-test-secret-at-least-32-chars";
        let registry = TenantRegistry::new(None);
        registry.register(
            TenantConfig::from_registration(json!({
                "id": "tenant",
                "jwt_secret": secret,
                "db_host": "127.0.0.1",
                "db_port": 9,
                "db_name": "unreachable_db"
            }))
            .unwrap(),
        );
        let hub = ChannelHub::new();
        let (tx, mut rx) = mpsc::channel(crate::broadcast::CONN_OUTBOX_CAPACITY);
        hub.add_connection("conn".into(), "tenant".into(), "authenticated".into(), tx);
        hub.subscribe(
            "conn",
            "tenant",
            "realtime:private-room",
            TopicSubscriptionConfig {
                join_ref: Some("1".into()),
                broadcast_self: false,
                broadcast_ack: false,
                presence_key: None,
                presence_enabled: false,
                crdt_enabled: false,
                crdt_lease: None,
                private: true,
                can_broadcast: true,
                postgres_changes: Vec::new(),
            },
        );
        assert!(hub.can_broadcast("conn", "realtime:private-room"));

        let state = AppState {
            registry,
            hub: hub.clone(),
            pg_manager: PostgresListenerManager::new(hub.clone()),
            crdt_hub: CrdtRoomHub::new(),
            shape_hub: ShapeStreamHub::new(),
            control_token: "control".into(),
        };

        let token = hs256_token(secret, "authenticated", "u2");
        let refresh_msg = PhoenixV2Message {
            join_ref: Some("1".into()),
            reference: Some("2".into()),
            topic: "realtime:private-room".into(),
            event: "access_token".into(),
            payload: json!({ "access_token": token }),
            raw_binary: None,
        };
        handle_client_message(&state, "tenant", "conn", refresh_msg).await;

        assert!(
            !hub.can_broadcast("conn", "realtime:private-room"),
            "private channel must revoke broadcast permission when reauthorization fails closed"
        );
        let mut saw_revocation_err = false;
        while let Ok(msg) = rx.try_recv() {
            if msg.event == "phx_reply"
                && msg.payload["status"] == "error"
                && msg.payload["response"]["reason"]
                    .as_str()
                    .is_some_and(|r| r.contains("Unauthorized after access_token refresh"))
            {
                saw_revocation_err = true;
            }
        }
        assert!(saw_revocation_err);
    }

    #[test]
    fn ws_tenant_resolution_falls_back_from_custom_host_to_api_key() {
        let secret = "ws-custom-host-fallback-secret-32bytes";
        let registry = TenantRegistry::new(None);
        registry.register(
            TenantConfig::from_registration(json!({
                "id": "sapi",
                "jwt_secret": secret,
            }))
            .unwrap(),
        );
        registry.register(
            TenantConfig::from_registration(json!({
                "id": "demo",
                "jwt_secret": secret,
                "publishable_key": "sb_publishable_demo",
            }))
            .unwrap(),
        );

        let resolve = |qref: Option<&str>, href: Option<&str>, host: &str| {
            let query = WsQuery {
                apikey: None,
                vsn: "2.0.0".to_owned(),
                ref_: qref.map(str::to_owned),
            };
            let mut headers = HeaderMap::new();
            headers.insert("host", host.parse().unwrap());
            if let Some(h) = href {
                headers.insert("x-supacloud-project-ref", h.parse().unwrap());
            }
            resolve_ws_tenant(&registry, &query, &headers, "sb_publishable_demo", true)
                .expect("no ambiguity")
        };

        let tenant = resolve(None, None, "sapi.seagoo.top")
            .expect("custom host must fall back to the API key tenant");
        assert_eq!(tenant.id, "demo");

        let tenant =
            resolve(None, None, "demo.api.seagoo.top").expect("platform api host still resolves");
        assert_eq!(tenant.id, "demo");

        assert!(
            resolve(Some("unknown-tenant"), None, "sapi.seagoo.top").is_none(),
            "an unresolved explicit query ref must not fall back to a valid API key"
        );
        assert!(
            resolve(None, Some("unknown-tenant"), "demo.api.seagoo.top").is_none(),
            "an unresolved explicit project header must not fall back to a valid API key"
        );
        assert!(
            resolve(Some("unknown-tenant"), Some("demo"), "demo.api.seagoo.top").is_none(),
            "an unresolved query ref must not fall through to a valid project header"
        );
        assert!(
            resolve(Some("demo"), Some("sapi"), "demo.api.seagoo.top").is_none(),
            "contradictory explicit refs must be rejected"
        );
        assert!(
            resolve(None, None, "ghost.api.seagoo.top").is_none(),
            "an unknown platform project host must not fall back to a valid API key"
        );
    }

    #[test]
    fn ws_header_project_ref_prefers_canonical_x_supacloud_project_ref() {
        let mut headers = HeaderMap::new();
        headers.insert("x-supabase-project", "legacy-sb".parse().unwrap());
        assert_eq!(extract_ws_header_project_ref(&headers), None);

        headers.insert("x-project-ref", "legacy-proj".parse().unwrap());
        assert_eq!(extract_ws_header_project_ref(&headers), None);

        headers.insert("x-supacloud-project-ref", "canonical-proj".parse().unwrap());
        assert_eq!(
            extract_ws_header_project_ref(&headers),
            Some("canonical-proj")
        );
    }

    #[test]
    fn ws_tenant_resolution_supports_custom_domains_and_falls_back_to_apikey() {
        let registry = TenantRegistry::new(None);
        let tenant = TenantConfig::from_registration(json!({
            "id": "dglewlzugrtygzysqrce",
            "jwt_secret": "0123456789abcdef0123456789abcdef",
            "publishable_key": "sb_publishable_seagoo_ws",
            "domains": ["sapi.seagoo.top"],
        }))
        .unwrap();
        registry.register(tenant);

        // 1. Registered custom domain resolves directly (and ignores untrusted project-ref header)
        let mut custom_headers = HeaderMap::new();
        custom_headers.insert("host", "sapi.seagoo.top:443".parse().unwrap());
        custom_headers.insert("x-supacloud-project-ref", "spoofed_tenant".parse().unwrap());
        let empty_query = WsQuery {
            apikey: None,
            vsn: "2.0.0".to_owned(),
            ref_: None,
        };
        let resolved = resolve_ws_tenant(&registry, &empty_query, &custom_headers, "", false)
            .expect("no ambiguity")
            .expect("registered custom domain must resolve");
        assert_eq!(resolved.id, "dglewlzugrtygzysqrce");

        // 2. Explicit query.ref takes precedence per strict explicit-ref contract
        let explicit_query = WsQuery {
            apikey: None,
            vsn: "2.0.0".to_owned(),
            ref_: Some("other_tenant".to_owned()),
        };
        registry.register(
            TenantConfig::from_registration(json!({
                "id": "other_tenant",
                "jwt_secret": "0123456789abcdef0123456789abcdef",
            }))
            .unwrap(),
        );
        let query_wins = resolve_ws_tenant(&registry, &explicit_query, &custom_headers, "", false)
            .expect("no ambiguity")
            .expect("explicit query.ref must resolve its tenant");
        assert_eq!(query_wins.id, "other_tenant");

        // 3. Unregistered custom Host does not short-circuit opaque publishable apikey fallback
        let mut unreg_headers = HeaderMap::new();
        unreg_headers.insert("host", "other.seagoo.top".parse().unwrap());
        let fallback = resolve_ws_tenant(
            &registry,
            &empty_query,
            &unreg_headers,
            "sb_publishable_seagoo_ws",
            false,
        )
        .expect("no ambiguity")
        .expect("unmatched custom Host must fall back to apikey resolution");
        assert_eq!(fallback.id, "dglewlzugrtygzysqrce");

        // 4. Ambiguous custom domain across two tenants fails closed even with valid apikey or default tenant
        registry.register(
            TenantConfig::from_registration(json!({
                "id": "default",
                "jwt_secret": "0123456789abcdef0123456789abcdef",
            }))
            .unwrap(),
        );
        registry.register(
            TenantConfig::from_registration(json!({
                "id": "conflict_tenant",
                "jwt_secret": "0123456789abcdef0123456789abcdef",
                "domains": ["sapi.seagoo.top"],
            }))
            .unwrap(),
        );
        assert!(
            resolve_ws_tenant(
                &registry,
                &empty_query,
                &custom_headers,
                "sb_publishable_seagoo_ws",
                false,
            )
            .is_err(),
            "ambiguous custom domain must fail closed instead of falling back to apikey or default"
        );

        // 5. In-place domain update updates routing without clearing jwt_secret
        let updated = registry
            .update_domains(
                "conflict_tenant",
                vec!["https://Conflict.Seagoo.Top/".to_owned()],
            )
            .expect("tenant exists");
        assert_eq!(updated.jwt_secret, "0123456789abcdef0123456789abcdef");
        assert_eq!(updated.domains, vec!["conflict.seagoo.top"]);
        let resolved_after = resolve_ws_tenant(&registry, &empty_query, &custom_headers, "", false)
            .expect("ambiguity cleared")
            .expect("tenant resolves");
        assert_eq!(resolved_after.id, "dglewlzugrtygzysqrce");
    }
}
