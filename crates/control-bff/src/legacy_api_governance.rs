//! Direct retirement tombstones and RFC deprecation headers for retired legacy
//! control-plane & storage compatibility endpoints (`/v1/storage/*` non-S3 routes
//! and `POST /v1/projects/{ref}/database/sql`).

use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

/// Maps a retired `/v1/storage/*` path to its canonical `/v1/projects/{ref}/storage/*`,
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

fn extract_legacy_storage_project_ref(legacy_path: &str) -> &str {
    if let Some(rest) = legacy_path.strip_prefix("/v1/storage/") {
        if let Some((candidate, _)) = rest.split_once('/') {
            let trimmed = candidate.trim();
            if !matches!(
                trimmed,
                "" | "status" | "default" | "migrate" | "image-transform"
            ) {
                return trimmed;
            }
        }
    }
    "_unscoped_"
}

pub fn retired_legacy_v1_storage_response(legacy_path: &str, surface: &'static str) -> Response {
    record_legacy_v1_storage_request(surface, "retired");
    supacloud_contracts::record_deprecated_contract_signal(
        extract_legacy_storage_project_ref(legacy_path),
        supacloud_contracts::DeprecatedContractSignal::LegacyMgmtUnscopedStorage,
    );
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
    supacloud_contracts::record_deprecated_contract_signal(
        project_ref,
        supacloud_contracts::DeprecatedContractSignal::LegacyMgmtDatabaseSql,
    );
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

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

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

    #[tokio::test]
    async fn retired_responses_emit_410_gone_and_rfc_successor_headers() {
        let storage_resp =
            retired_legacy_v1_storage_response("/v1/storage/status", "control_bff_management");
        assert_eq!(storage_resp.status(), StatusCode::GONE);
        assert_eq!(
            storage_resp
                .headers()
                .get("deprecation")
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );
        assert_eq!(
            storage_resp
                .headers()
                .get("link")
                .and_then(|v| v.to_str().ok()),
            Some("</v1/platform/storage/status>; rel=\"successor-version\"")
        );
        let storage_json: serde_json::Value =
            serde_json::from_slice(&to_bytes(storage_resp.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(storage_json["code"], "LEGACY_STORAGE_PREFIX_RETIRED");

        let sql_resp = retired_legacy_database_sql_response("proj_demo", Some("q_1"));
        assert_eq!(sql_resp.status(), StatusCode::GONE);
        assert_eq!(
            sql_resp.headers().get("link").and_then(|v| v.to_str().ok()),
            Some("</v1/projects/proj_demo/database/query/q_1/cancel>; rel=\"successor-version\"")
        );
        let sql_json: serde_json::Value =
            serde_json::from_slice(&to_bytes(sql_resp.into_body(), 64 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(sql_json["code"], "LEGACY_DATABASE_SQL_RETIRED");
    }
}
