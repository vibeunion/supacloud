//! Layer-3 zero-usage retirement governance for legacy control-plane & storage compatibility endpoints.
//!
//! Enforces Prometheus usage accounting, RFC-compliant HTTP deprecation headers
//! (`Deprecation`, `Link`, `Warning`), and explicit operator kill switches
//! (`SUPACLOUD_LEGACY_V1_STORAGE_ENABLED`, `SUPACLOUD_LEGACY_DATABASE_SQL_ENABLED`,
//! and `SUPACLOUD_LEGACY_DATABASE_SQL_IMPLICIT_WRITE_ENABLED`).

use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

pub const ENV_LEGACY_V1_STORAGE_ENABLED: &str = "SUPACLOUD_LEGACY_V1_STORAGE_ENABLED";
pub const ENV_LEGACY_DATABASE_SQL_ENABLED: &str = "SUPACLOUD_LEGACY_DATABASE_SQL_ENABLED";
pub const ENV_LEGACY_DATABASE_SQL_IMPLICIT_WRITE_ENABLED: &str =
    "SUPACLOUD_LEGACY_DATABASE_SQL_IMPLICIT_WRITE_ENABLED";

pub fn parse_operator_toggle(raw: Option<&str>, default_enabled: bool) -> bool {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return default_enabled;
    };
    match trimmed.to_ascii_lowercase().as_str() {
        "false" | "0" | "off" | "no" | "disabled" => false,
        "true" | "1" | "on" | "yes" | "enabled" => true,
        _ => default_enabled,
    }
}

pub fn is_legacy_v1_storage_enabled() -> bool {
    let raw = std::env::var(ENV_LEGACY_V1_STORAGE_ENABLED).ok();
    parse_operator_toggle(raw.as_deref(), true)
}

pub fn is_legacy_database_sql_enabled() -> bool {
    let raw = std::env::var(ENV_LEGACY_DATABASE_SQL_ENABLED).ok();
    parse_operator_toggle(raw.as_deref(), true)
}

pub fn is_legacy_database_sql_implicit_write_enabled() -> bool {
    let raw = std::env::var(ENV_LEGACY_DATABASE_SQL_IMPLICIT_WRITE_ENABLED).ok();
    parse_operator_toggle(raw.as_deref(), true)
}

/// Maps a legacy `/v1/storage/*` path to its canonical `/v1/projects/{ref}/storage/*`,
/// `/v1/platform/storage/*`, or `/storage/v1/*` successor path.
pub fn canonical_storage_successor_path(legacy_path: &str) -> String {
    match legacy_path {
        "/v1/storage/status" => return "/v1/platform/storage/status".to_owned(),
        "/v1/storage/default/buckets" => return "/v1/platform/storage/default/buckets".to_owned(),
        "/v1/storage/migrate" => return "/v1/platform/storage/migrate".to_owned(),
        "/v1/storage/image-transform/health" => {
            return "/v1/platform/storage/image-transform/health".to_owned()
        }
        _ => {}
    }
    if let Some(job_id) = legacy_path.strip_prefix("/v1/storage/migrate/") {
        return format!("/v1/platform/storage/migrate/{job_id}");
    }
    if let Some(op) = legacy_path.strip_prefix("/v1/storage/vector/") {
        return format!("/v1/projects/{{project_ref}}/storage/vector/{op}");
    }
    if let Some(rest) = legacy_path.strip_prefix("/v1/storage/") {
        if let Some((project_ref, tail)) = rest.split_once('/') {
            let pref = project_ref.trim();
            if !pref.is_empty() {
                if let Some(render_tail) = tail.strip_prefix("render/image/public/") {
                    return format!("/storage/v1/render/image/public/{render_tail}");
                }
                if tail == "buckets"
                    || tail.starts_with("buckets/")
                    || tail.starts_with("transform/")
                    || tail.starts_with("vector/")
                {
                    return format!("/v1/projects/{pref}/storage/{tail}");
                }
            }
        }
    }
    "/storage/v1".to_owned()
}

pub fn stamp_deprecation_headers(resp: &mut Response, successor_path: &str, warning_message: &str) {
    let headers = resp.headers_mut();
    headers.insert("deprecation", HeaderValue::from_static("true"));
    if let Ok(link_val) =
        HeaderValue::from_str(&format!("<{successor_path}>; rel=\"successor-version\""))
    {
        headers.insert("link", link_val);
    }
    let sanitized_warning = warning_message.replace('"', "'");
    if let Ok(warn_val) = HeaderValue::from_str(&format!("299 - \"{sanitized_warning}\"")) {
        headers.insert("warning", warn_val);
    }
}

pub fn record_legacy_v1_storage_request(surface: &'static str, outcome: &'static str) {
    metrics::counter!(
        "supacloud_legacy_v1_storage_requests_total",
        "surface" => surface,
        "outcome" => outcome,
    )
    .increment(1);
}

pub fn retired_legacy_v1_storage_response(legacy_path: &str, surface: &'static str) -> Response {
    record_legacy_v1_storage_request(surface, "retired");
    let successor = canonical_storage_successor_path(legacy_path);
    let warning = format!("Legacy /v1/storage/* endpoint has been retired; migrate to {successor}");
    let mut resp = (
        StatusCode::GONE,
        Json(json!({
            "code": "LEGACY_STORAGE_PREFIX_RETIRED",
            "message": warning,
            "successor": successor,
            "status": 410,
        })),
    )
        .into_response();
    stamp_deprecation_headers(&mut resp, &successor, &warning);
    resp
}

pub fn finalize_legacy_v1_storage_response(
    mut resp: Response,
    legacy_path: &str,
    surface: &'static str,
) -> Response {
    record_legacy_v1_storage_request(surface, "served");
    let successor = canonical_storage_successor_path(legacy_path);
    let warning =
        format!("Deprecated /v1/storage/* compatibility endpoint; migrate to {successor}");
    stamp_deprecation_headers(&mut resp, &successor, &warning);
    resp
}

pub fn canonical_database_query_path(project_ref: &str, cancel_query_id: Option<&str>) -> String {
    match cancel_query_id {
        Some(qid) => format!("/v1/projects/{project_ref}/database/query/{qid}/cancel"),
        None => format!("/v1/projects/{project_ref}/database/query"),
    }
}

pub fn record_legacy_database_sql_request(
    mode: &'static str,
    implicit_write: bool,
    outcome: &'static str,
) {
    let implicit_label: &'static str = if implicit_write { "true" } else { "false" };
    metrics::counter!(
        "supacloud_legacy_database_sql_requests_total",
        "mode" => mode,
        "implicit_write" => implicit_label,
        "outcome" => outcome,
    )
    .increment(1);
}

pub fn retired_legacy_database_sql_response(
    project_ref: &str,
    cancel_query_id: Option<&str>,
) -> Response {
    record_legacy_database_sql_request(
        if cancel_query_id.is_some() {
            "cancel"
        } else {
            "retired"
        },
        false,
        "retired",
    );
    let successor = canonical_database_query_path(project_ref, cancel_query_id);
    let warning = format!(
        "POST /v1/projects/{project_ref}/database/sql has been retired; migrate to {successor} with an explicit mode"
    );
    let mut resp = (
        StatusCode::GONE,
        Json(json!({
            "code": "LEGACY_DATABASE_SQL_RETIRED",
            "message": warning,
            "successor": successor,
            "durationMs": 0,
            "status": 410,
        })),
    )
        .into_response();
    stamp_deprecation_headers(&mut resp, &successor, &warning);
    resp
}

pub fn rejected_implicit_write_database_sql_response(
    project_ref: &str,
    mode: &'static str,
) -> Response {
    record_legacy_database_sql_request(mode, true, "implicit_write_blocked");
    let successor = canonical_database_query_path(project_ref, None);
    let message = format!(
        "Implicit write mode inference on POST /v1/projects/{project_ref}/database/sql is disabled; pass an explicit mode or migrate to {successor}"
    );
    let mut resp = (
        StatusCode::FORBIDDEN,
        Json(json!({
            "code": "LEGACY_SQL_IMPLICIT_WRITE_DISABLED",
            "message": message,
            "successor": successor,
            "durationMs": 0,
            "status": 403,
        })),
    )
        .into_response();
    stamp_deprecation_headers(&mut resp, &successor, &message);
    resp
}

pub fn finalize_legacy_database_sql_response(
    mut resp: Response,
    project_ref: &str,
    cancel_query_id: Option<&str>,
    mode: &'static str,
    implicit_write: bool,
) -> Response {
    record_legacy_database_sql_request(mode, implicit_write, "served");
    let successor = canonical_database_query_path(project_ref, cancel_query_id);
    let warning = format!(
        "Deprecated endpoint: migrate to {successor} with an explicit mode (read | migration | admin)"
    );
    stamp_deprecation_headers(&mut resp, &successor, &warning);
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_operator_toggles_deterministically() {
        assert!(parse_operator_toggle(None, true));
        assert!(!parse_operator_toggle(None, false));
        for disabled in ["false", "FALSE", "0", "off", "no", "disabled", " false "] {
            assert!(!parse_operator_toggle(Some(disabled), true));
        }
        for enabled in ["true", "TRUE", "1", "on", "yes", "enabled"] {
            assert!(parse_operator_toggle(Some(enabled), false));
        }
    }

    #[test]
    fn maps_legacy_storage_paths_to_canonical_successors() {
        assert_eq!(
            canonical_storage_successor_path("/v1/storage/status"),
            "/v1/platform/storage/status"
        );
        assert_eq!(
            canonical_storage_successor_path("/v1/storage/default/buckets"),
            "/v1/platform/storage/default/buckets"
        );
        assert_eq!(
            canonical_storage_successor_path("/v1/storage/migrate/job-42"),
            "/v1/platform/storage/migrate/job-42"
        );
        assert_eq!(
            canonical_storage_successor_path("/v1/storage/image-transform/health"),
            "/v1/platform/storage/image-transform/health"
        );
        assert_eq!(
            canonical_storage_successor_path("/v1/storage/proj123/buckets/reports/upload"),
            "/v1/projects/proj123/storage/buckets/reports/upload"
        );
        assert_eq!(
            canonical_storage_successor_path("/v1/storage/proj123/transform/pdf/meta"),
            "/v1/projects/proj123/storage/transform/pdf/meta"
        );
        assert_eq!(
            canonical_storage_successor_path(
                "/v1/storage/proj123/render/image/public/avatars/logo.png"
            ),
            "/storage/v1/render/image/public/avatars/logo.png"
        );
        assert_eq!(
            canonical_storage_successor_path("/v1/storage/proj123/vector/query"),
            "/v1/projects/proj123/storage/vector/query"
        );
    }
}
