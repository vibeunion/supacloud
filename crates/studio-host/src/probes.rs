use crate::config::PLATFORM_VERSION;
use crate::server::StudioHostState;
use axum::extract::{Path as AxumPath, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use supacloud_runtime_core::security::{
    constant_time_str_eq, format_iso8601_utc_ms, system_time_to_ms,
};

pub async fn get_health(State(state): State<Arc<StudioHostState>>) -> Response {
    let draining = state.draining.load(Ordering::Acquire);
    let now_iso = format_iso8601_utc_ms(system_time_to_ms(std::time::SystemTime::now()));
    if draining {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({
                "status": "draining",
                "timestamp": now_iso,
            })),
        )
            .into_response()
    } else {
        (
            StatusCode::OK,
            Json(serde_json::json!({
                "status": "ok",
                "timestamp": now_iso,
            })),
        )
            .into_response()
    }
}

pub async fn get_version() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "name": "supacloud-platformd",
        "personality": "api",
        "version": PLATFORM_VERSION,
        "runtime": "rust-axum",
        "postgres_baseline": "18+",
    }))
}

pub async fn get_metrics(
    State(state): State<Arc<StudioHostState>>,
    headers: HeaderMap,
) -> Response {
    if let Some(ref expected) = state.config.metrics_token {
        let provided = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(str::trim)
            .unwrap_or("");
        if provided.is_empty() || !constant_time_str_eq(provided, expected) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({
                    "error": "Unauthorized metrics scrape",
                    "code": "401"
                })),
            )
                .into_response();
        }
    }

    let body = state.metrics.render_prometheus(
        state.draining.load(Ordering::Acquire),
        state.ws_bus.total_connections(),
    );
    (
        StatusCode::OK,
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain; version=0.0.4; charset=utf-8"),
        )],
        body,
    )
        .into_response()
}

fn is_valid_acme_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 256
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub async fn get_acme_challenge(
    State(state): State<Arc<StudioHostState>>,
    AxumPath(token): AxumPath<String>,
) -> Response {
    if !is_valid_acme_token(&token) {
        return (StatusCode::NOT_FOUND, "Invalid ACME challenge token").into_response();
    }
    let Ok(canonical_root) = state.config.acme_http_webroot.canonicalize() else {
        return (StatusCode::NOT_FOUND, "ACME challenge not found").into_response();
    };
    let candidate = canonical_root
        .join(".well-known")
        .join("acme-challenge")
        .join(&token);
    let direct_candidate = canonical_root.join(&token);

    let resolved = [candidate, direct_candidate].into_iter().find_map(|p| {
        let meta = std::fs::metadata(&p).ok()?;
        if !meta.is_file() || meta.len() == 0 {
            return None;
        }
        let canon = p.canonicalize().ok()?;
        canon.starts_with(&canonical_root).then_some(canon)
    });

    let Some(file_path) = resolved else {
        return (StatusCode::NOT_FOUND, "ACME challenge not found").into_response();
    };
    let Ok(contents) = std::fs::read(&file_path) else {
        return (StatusCode::NOT_FOUND, "ACME challenge unreadable").into_response();
    };
    if contents.is_empty() {
        return (StatusCode::NOT_FOUND, "ACME challenge empty").into_response();
    }

    (
        StatusCode::OK,
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        contents,
    )
        .into_response()
}

pub async fn get_bootstrap_status(
    State(state): State<Arc<StudioHostState>>,
) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "setup_completed": state.config.bootstrap_setup_completed,
        "auth_mode": "studio_session",
        "version": PLATFORM_VERSION,
        "runtime": "rust",
    }))
}
