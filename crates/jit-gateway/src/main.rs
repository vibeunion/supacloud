use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use std::sync::Arc;
use supacloud_runtime_core::{
    health_payload, init_tracing, resolve_socket_addr, shutdown_signal, BoundaryManifest,
};
use tower_http::trace::TraceLayer;
use tracing::info;

mod gateway;
mod policy;

use gateway::{
    CreateBindingRequest, CreateBindingResult, DeleteBindingResult, DeleteBindingStatus,
    GatewayManager, GetBindingResult, ListBindingsResponse,
};

fn control_authorized(headers: &HeaderMap) -> bool {
    let expected = std::env::var("JIT_GATEWAY_CONTROL_TOKEN").unwrap_or_default();
    if expected.is_empty() {
        let host = std::env::var("JIT_GATEWAY_CONTROL_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        return host == "127.0.0.1" || host == "::1" || host == "localhost";
    }
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|token| token == expected)
}

/// Refuses a control request before any body extractor runs.
async fn require_control_token(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    if !control_authorized(request.headers()) {
        return unauthorized().into_response();
    }
    next.run(request).await
}

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(CreateBindingResult::Error {
            message: "unauthorized".into(),
        }),
    )
        .into_response()
}

#[tokio::main]
async fn main() {
    init_tracing("info,supacloud_jit_gateway=debug");

    let control_addr = resolve_socket_addr(
        "JIT_GATEWAY_CONTROL_HOST",
        &["JIT_GATEWAY_CONTROL_PORT"],
        "127.0.0.1",
        9012,
    )
    .expect("invalid JIT gateway control bind address");

    let bind_host = std::env::var("JIT_GATEWAY_BIND_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let upstream_host =
        std::env::var("JIT_GATEWAY_UPSTREAM_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let upstream_port = std::env::var("JIT_GATEWAY_UPSTREAM_PORT")
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(5432);

    let manager = GatewayManager::new(bind_host, upstream_host, upstream_port);
    let state = Arc::new(manager);

    // The control routes sit behind one guard so authorization runs before the
    // JSON extractor. Without it an unauthenticated caller reaches
    // `Json<CreateBindingRequest>` first and gets 422 — the expected body shape —
    // instead of 401, which both leaks the schema and answers a different
    // question than "may I call this at all". The handlers keep their own check
    // as the defence in depth they already had.
    let control = Router::new()
        .route("/v1/bindings", post(create_binding).get(list_bindings))
        .route(
            "/v1/bindings/{credential_id}",
            delete(delete_binding).get(get_binding),
        )
        .route_layer(axum::middleware::from_fn(require_control_token));

    let app = Router::new()
        .route("/healthcheck", get(healthcheck))
        .route("/health", get(healthcheck))
        .route("/manifest", get(manifest))
        .merge(control)
        .layer(TraceLayer::new_for_http())
        .with_state(state);

    info!(
        "🚀 SupaCloud JIT Database Gateway (Rust) control listening on http://{}",
        control_addr
    );

    let listener = tokio::net::TcpListener::bind(&control_addr).await.unwrap();
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .unwrap();
}

async fn healthcheck() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(health_payload(
            "supacloud-jit-gateway/rust",
            env!("CARGO_PKG_VERSION"),
        )),
    )
}

/// Every route the control listener registers, in `METHOD /path` form.
///
/// The manifest is the artifact downstream drift checks compare against, so it
/// has to be the same list the router uses; a manifest that omits a live route
/// makes the check pass while the surface is larger than declared.
const JIT_GATEWAY_ROUTES: &[&str] = &[
    "GET /health",
    "GET /healthcheck",
    "GET /manifest",
    "POST /v1/bindings",
    "GET /v1/bindings",
    "GET /v1/bindings/:credential_id",
    "DELETE /v1/bindings/:credential_id",
];

async fn manifest() -> impl IntoResponse {
    let mut manifest =
        BoundaryManifest::new("jit-gateway", env!("CARGO_PKG_VERSION"), "axum-tower");
    manifest.capabilities.push("database-gateway".to_owned());
    manifest
        .routes
        .extend(JIT_GATEWAY_ROUTES.iter().map(|route| (*route).to_owned()));
    Json(manifest)
}

async fn create_binding(
    State(manager): State<Arc<GatewayManager>>,
    headers: HeaderMap,
    Json(payload): Json<CreateBindingRequest>,
) -> Response {
    if !control_authorized(&headers) {
        return unauthorized();
    }
    let credential_id = payload.credential_id.clone();
    match manager.bind(payload).await {
        Ok(actual_port) => (
            StatusCode::OK,
            Json(CreateBindingResult::Ok {
                credential_id,
                bound_port: actual_port,
            }),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(CreateBindingResult::Error { message: err }),
        )
            .into_response(),
    }
}

async fn list_bindings(State(manager): State<Arc<GatewayManager>>, headers: HeaderMap) -> Response {
    if !control_authorized(&headers) {
        return unauthorized();
    }
    let bindings = manager.list_bindings();
    (StatusCode::OK, Json(ListBindingsResponse { bindings })).into_response()
}

async fn get_binding(
    State(manager): State<Arc<GatewayManager>>,
    headers: HeaderMap,
    Path(credential_id): Path<String>,
) -> Response {
    if !control_authorized(&headers) {
        return unauthorized();
    }
    if let Some(port) = manager.bound_port(&credential_id) {
        (
            StatusCode::OK,
            Json(GetBindingResult::Ok {
                credential_id,
                bound_port: port,
            }),
        )
            .into_response()
    } else {
        (
            StatusCode::NOT_FOUND,
            Json(GetBindingResult::NotFound {
                message: "Binding not found".into(),
            }),
        )
            .into_response()
    }
}

async fn delete_binding(
    State(manager): State<Arc<GatewayManager>>,
    headers: HeaderMap,
    Path(credential_id): Path<String>,
) -> Response {
    if !control_authorized(&headers) {
        return unauthorized();
    }
    let released = manager.release(&credential_id);
    (
        StatusCode::OK,
        Json(DeleteBindingResult {
            status: DeleteBindingStatus::Ok,
            released,
            credential_id,
        }),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::JIT_GATEWAY_ROUTES;

    /// Axum spells path parameters as `{name}`; the manifest uses `:name`.
    fn normalize(path: &str) -> String {
        let mut out = String::with_capacity(path.len());
        let mut chars = path.chars();
        while let Some(ch) = chars.next() {
            match ch {
                '{' => {
                    out.push(':');
                    for inner in chars.by_ref() {
                        if inner == '}' {
                            break;
                        }
                        out.push(inner);
                    }
                }
                other => out.push(other),
            }
        }
        out
    }

    #[test]
    fn manifest_routes_cover_every_registered_route() {
        // The manifest is what downstream drift checks compare against, so it
        // must not silently omit a route the router actually registers.
        let source = include_str!("main.rs");
        let mut registered = Vec::new();
        for chunk in source.split(".route(").skip(1) {
            let Some(rest) = chunk.trim_start().strip_prefix('"') else {
                continue;
            };
            if let Some(end) = rest.find('"') {
                let path = &rest[..end];
                // Only real route paths start with '/'; this also keeps the
                // scan from matching string literals in this test itself.
                if path.starts_with('/') {
                    registered.push(normalize(path));
                }
            }
        }
        assert!(!registered.is_empty(), "no routes were detected in main.rs");
        for path in registered {
            assert!(
                JIT_GATEWAY_ROUTES
                    .iter()
                    .any(|route| route.ends_with(&format!(" {path}"))),
                "route {path} is registered but missing from JIT_GATEWAY_ROUTES"
            );
        }
    }

    #[test]
    fn manifest_entries_are_method_and_path_pairs() {
        for route in JIT_GATEWAY_ROUTES {
            let (method, path) = route
                .split_once(' ')
                .unwrap_or_else(|| panic!("manifest route must be 'METHOD /path': {route}"));
            assert!(
                ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(&method),
                "unsupported method in manifest: {route}"
            );
            assert!(path.starts_with('/'), "path must be absolute: {route}");
        }
    }
}
