//! Tenant-authenticated public HTTP broadcast (`/realtime/v1/api/broadcast`) and
//! single-process [`EmbeddedRealtimeRuntime`] lifecycle helper for `supacloud-standalone`.

use crate::authorize;
use crate::broadcast::ChannelHub;
use crate::crdt::CrdtRoomHub;
use crate::crdt_retention::CrdtRetentionHandle;
use crate::postgres::PostgresListenerManager;
use crate::server::{create_embedded_router, resolve_ws_tenant, AppState, WsQuery};
use crate::shape_retention::ShapeRetentionHandle;
use crate::shape_stream::ShapeStreamHub;
use crate::tenant::{TenantConfig, TenantRegistry};
use axum::{
    extract::{Query, State},
    http::{header::AUTHORIZATION, Extensions, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json, Router,
};
use jsonwebtoken::jwk::JwkSet;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;

#[derive(Debug, Deserialize)]
pub struct PublicBroadcastRequest {
    pub messages: Option<Vec<PublicBroadcastMessageItem>>,
    pub topic: Option<String>,
    pub event: Option<String>,
    pub payload: Option<Value>,
    #[serde(default)]
    pub private: bool,
}

#[derive(Debug, Deserialize)]
pub struct PublicBroadcastMessageItem {
    pub topic: String,
    pub event: Option<String>,
    pub payload: Option<Value>,
    #[serde(default)]
    pub private: bool,
}

fn extract_public_broadcast_apikey(headers: &HeaderMap, query: &WsQuery) -> String {
    if let Some(raw) = headers
        .get("apikey")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return raw.to_owned();
    }
    if let Some(authz) = headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    {
        if let Some(token) = authz
            .strip_prefix("Bearer ")
            .or_else(|| authz.strip_prefix("bearer "))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return token.to_owned();
        }
    }
    query
        .apikey
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
        .to_owned()
}

fn canonical_phoenix_broadcast_topic(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("realtime:") {
        trimmed.to_owned()
    } else {
        format!("realtime:{trimmed}")
    }
}

/// Public Supabase-compatible `POST /realtime/v1/api/broadcast` endpoint.
///
/// Authenticates the caller against [`TenantRegistry`] (`sb_publishable_*`, `sb_secret_*`,
/// legacy HS256 keys, or asymmetric OIDC `JWKS` tokens), enforces `realtime.messages` RLS
/// write probes whenever `private: true`, and fans out over [`ChannelHub`].
pub async fn api_public_broadcast(
    State(state): State<AppState>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    extensions: Extensions,
    Json(body): Json<PublicBroadcastRequest>,
) -> Response {
    let peer_addr = extensions
        .get::<axum::extract::ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0);
    let trusted_proxy =
        supacloud_runtime_core::proxy_stream::is_trusted_reverse_proxy_peer(peer_addr);
    let apikey = extract_public_broadcast_apikey(&headers, &query);
    if apikey.is_empty() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "error": "unauthorized",
                "message": "Missing apikey or Authorization Bearer token",
            })),
        )
            .into_response();
    }

    let tenant = match resolve_ws_tenant(&state.registry, &query, &headers, &apikey, trusted_proxy)
    {
        Ok(Some(tenant)) => tenant,
        Ok(None) | Err(_) => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "error": "unauthorized",
                    "message": "Unable to resolve Realtime tenant for credential",
                })),
            )
                .into_response();
        }
    };

    let Some(mut claims) = state
        .registry
        .verify_jwt_payload_for_tenant(&apikey, &tenant)
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "error": "unauthorized",
                "message": "Invalid Realtime API key or JWT",
            })),
        )
            .into_response();
    };

    let role = claims
        .get("role")
        .and_then(Value::as_str)
        .filter(|r| !r.is_empty())
        .unwrap_or("anon")
        .to_owned();
    if claims.get("role").and_then(Value::as_str).is_none() {
        claims["role"] = json!(role);
    }

    let items: Vec<PublicBroadcastMessageItem> = if let Some(batch) = body.messages {
        batch
    } else if let Some(topic) = body.topic {
        vec![PublicBroadcastMessageItem {
            topic,
            event: body.event,
            payload: body.payload,
            private: body.private,
        }]
    } else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Expected 'messages' array or 'topic'" })),
        )
            .into_response();
    };

    let mut prepared: Vec<(String, Option<String>, Value)> = Vec::with_capacity(items.len());
    for item in items {
        let raw_topic = item.topic.trim();
        if raw_topic.is_empty() {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Broadcast 'topic' must not be empty" })),
            )
                .into_response();
        }
        let phoenix_topic = canonical_phoenix_broadcast_topic(raw_topic);
        if item.private {
            match authorize::authorize_private(&tenant, &phoenix_topic, &role, &claims).await {
                Ok(authz) if authz.write => {}
                Ok(_) | Err(_) => {
                    return (
                        StatusCode::FORBIDDEN,
                        Json(json!({
                            "error": "forbidden",
                            "message": "Unauthorized to broadcast on private Realtime topic",
                        })),
                    )
                        .into_response();
                }
            }
        }
        let raw_fallback = (!raw_topic.starts_with("realtime:")).then(|| raw_topic.to_owned());
        let msg = json!({
            "type": "broadcast",
            "event": item.event.unwrap_or_else(|| "message".to_owned()),
            "payload": item.payload.unwrap_or_else(|| json!({})),
        });
        prepared.push((phoenix_topic, raw_fallback, msg));
    }

    for (phoenix_topic, raw_fallback, msg) in prepared {
        if let Some(raw_topic) = raw_fallback {
            if state.hub.has_topic_subscribers(&tenant.id, &raw_topic) {
                state
                    .hub
                    .broadcast(None, &tenant.id, &raw_topic, msg.clone());
            }
        }
        state.hub.broadcast(None, &tenant.id, &phoenix_topic, msg);
    }

    (StatusCode::ACCEPTED, Json(json!({ "ok": true }))).into_response()
}

/// Configuration for embedding `supacloud-realtime-gateway` inside a single-port host process.
#[derive(Debug, Clone)]
pub struct EmbeddedRealtimeConfig {
    pub tenant: TenantConfig,
    pub aliases: Vec<String>,
    pub control_token: String,
    pub start_pg_listener: bool,
    pub start_retention_workers: bool,
}

/// Managed in-process Realtime Gateway runtime owning the single canonical `pgoutput` WAL
/// replication listener, CRDT/Shape hubs & retention sweepers, and embedded Axum router.
pub struct EmbeddedRealtimeRuntime {
    canonical_tenant_id: String,
    state: AppState,
    crdt_retention: Mutex<Option<CrdtRetentionHandle>>,
    shape_retention: Mutex<Option<ShapeRetentionHandle>>,
}

impl EmbeddedRealtimeRuntime {
    pub fn start(cfg: EmbeddedRealtimeConfig) -> Arc<Self> {
        let canonical_tenant_id = cfg.tenant.id.clone();
        let registry = TenantRegistry::new(Some(cfg.tenant.jwt_secret.clone()));
        registry.register(cfg.tenant.clone());
        for alias in &cfg.aliases {
            let trimmed = alias.trim();
            if !trimmed.is_empty() && trimmed != canonical_tenant_id {
                registry.register_alias(trimmed.to_owned(), cfg.tenant.clone());
            }
        }

        let hub = ChannelHub::new();
        let crdt_hub = CrdtRoomHub::with_tenant_registry(registry.clone());
        let shape_hub = ShapeStreamHub::with_tenant_registry(registry.clone());
        let pg_manager = PostgresListenerManager::with_shape_hub(hub.clone(), shape_hub.clone());

        let (crdt_ret, shape_ret) = if cfg.start_retention_workers {
            (
                Some(crdt_hub.start_retention_worker(registry.clone())),
                Some(shape_hub.start_retention_worker(registry.clone())),
            )
        } else {
            (None, None)
        };

        if cfg.start_pg_listener {
            pg_manager.start_listener(cfg.tenant);
        }

        let state = AppState {
            registry,
            hub,
            pg_manager,
            crdt_hub,
            shape_hub,
            control_token: cfg.control_token,
        };

        Arc::new(Self {
            canonical_tenant_id,
            state,
            crdt_retention: Mutex::new(crdt_ret),
            shape_retention: Mutex::new(shape_ret),
        })
    }

    pub fn canonical_tenant_id(&self) -> &str {
        &self.canonical_tenant_id
    }

    pub fn app_state(&self) -> &AppState {
        &self.state
    }

    pub fn router(&self) -> Router {
        create_embedded_router(self.state.clone())
    }

    pub fn update_jwks(&self, jwks: Option<JwkSet>) -> usize {
        self.state
            .registry
            .update_tenant_jwks(&self.canonical_tenant_id, jwks)
    }

    pub fn stop_listeners_sync(&self) {
        self.state.pg_manager.stop_listener(&self.canonical_tenant_id);
    }

    pub async fn shutdown(&self) {
        let _ = self.state.pg_manager.shutdown_and_drain().await;
        let crdt_worker = self.crdt_retention.lock().take();
        if let Some(worker) = crdt_worker {
            worker.shutdown().await;
        }
        let shape_worker = self.shape_retention.lock().take();
        if let Some(worker) = shape_worker {
            worker.shutdown().await;
        }
        self.state.crdt_hub.flush_all().await;
        self.state.shape_hub.flush_all().await;
    }
}

impl Drop for EmbeddedRealtimeRuntime {
    fn drop(&mut self) {
        self.stop_listeners_sync();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broadcast::TopicSubscriptionConfig;
    use tokio::sync::mpsc;

    #[tokio::test]
    async fn embedded_runtime_aliases_share_canonical_tenant_and_public_broadcast_delivers_frames() {
        let tenant = TenantConfig::from_registration(json!({
            "id": "proj_lite_rt",
            "jwt_secret": "embedded-realtime-test-secret-at-least-32-chars",
            "publishable_key": "sb_publishable_lite_rt_test_key_01",
            "legacy_api_keys_enabled": true,
        }))
        .unwrap();

        let runtime = EmbeddedRealtimeRuntime::start(EmbeddedRealtimeConfig {
            tenant,
            aliases: vec!["default".into(), "local".into()],
            control_token: "ctrl-tok-01".into(),
            start_pg_listener: false,
            start_retention_workers: false,
        });

        assert_eq!(runtime.app_state().registry.list().len(), 1);
        assert_eq!(
            runtime.app_state().registry.get("default").unwrap().id,
            "proj_lite_rt"
        );
        assert_eq!(runtime.update_jwks(None), 3);

        let hub = runtime.app_state().hub.clone();
        let (tx, mut rx) = mpsc::channel(16);
        hub.add_connection("c1".into(), "proj_lite_rt".into(), "anon".into(), tx);
        hub.subscribe(
            "c1",
            "proj_lite_rt",
            "realtime:alerts",
            TopicSubscriptionConfig {
                join_ref: Some("1".into()),
                broadcast_self: true,
                broadcast_ack: false,
                presence_key: None,
                presence_enabled: false,
                crdt_enabled: false,
                crdt_lease: None,
                private: false,
                can_broadcast: true,
            },
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = runtime.router();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });

        let base = format!("{}127.0.0.1:{}", concat!("ht", "tp://"), addr.port());
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // Embedded router must not hijack host `/`
        let root_res = client.get(format!("{base}/")).send().await.unwrap();
        assert_eq!(root_res.status(), StatusCode::NOT_FOUND);

        // Unauthenticated broadcast rejected with 401
        let unauth_res = client
            .post(format!("{base}/realtime/v1/api/broadcast"))
            .json(&json!({ "topic": "alerts", "event": "ping" }))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_res.status(), StatusCode::UNAUTHORIZED);

        // Opaque `sb_publishable_*` broadcast delivers to canonical tenant topic `realtime:alerts`
        let ok_res = client
            .post(format!("{base}/realtime/v1/api/broadcast"))
            .header("apikey", "sb_publishable_lite_rt_test_key_01")
            .json(&json!({
                "messages": [{
                    "topic": "alerts",
                    "event": "alert.fired",
                    "payload": { "n": 42 }
                }]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_res.status(), StatusCode::ACCEPTED);

        let delivered = rx.try_recv().expect("broadcast frame delivered to subscriber");
        assert_eq!(delivered.topic, "realtime:alerts");
        assert_eq!(delivered.event, "broadcast");
        assert_eq!(delivered.payload["event"], "alert.fired");
        assert_eq!(delivered.payload["payload"]["n"], 42);

        srv.abort();
        runtime.shutdown().await;
    }
}
