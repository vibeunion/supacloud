//! Canonical `/v1/projects/{project_ref}/storage/*` & `/v1/platform/storage/*` routes
//! plus `410 GONE` retirement tombstones for legacy non-S3 `/v1/storage/*` paths.

use crate::server::DataGatewayState;
use crate::storage_engine::{
    legacy_bucket_item, legacy_create_bucket, legacy_default_buckets, legacy_delete_file,
    legacy_delete_filename, legacy_download_file, legacy_get_migration, legacy_list_buckets,
    legacy_list_files, legacy_preview_file, legacy_public_url, legacy_start_migration,
    legacy_storage_status, legacy_transform_object, legacy_upload_file, legacy_vector_operation,
};
use axum::extract::DefaultBodyLimit;
use axum::http::{HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde_json::json;
use std::sync::Arc;

pub(crate) fn canonical_storage_successor_path(legacy_path: &str) -> String {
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

fn stamp_storage_deprecation_headers(
    resp: &mut Response,
    successor_path: &str,
    warning_message: &str,
) {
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

pub(crate) fn retired_legacy_v1_storage_gateway_response(legacy_path: &str) -> Response {
    let successor = canonical_storage_successor_path(legacy_path);
    metrics::counter!(
        "supacloud_legacy_v1_storage_requests_total",
        "surface" => "data_gateway",
        "outcome" => "retired",
    )
    .increment(1);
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
    stamp_storage_deprecation_headers(&mut resp, &successor, &warning);
    resp
}

pub(crate) async fn retired_legacy_v1_storage_tombstone(uri: Uri) -> Response {
    retired_legacy_v1_storage_gateway_response(uri.path())
}

pub fn legacy_storage_compat_routes(
    router: Router<Arc<DataGatewayState>>,
) -> Router<Arc<DataGatewayState>> {
    let canonical = Router::new()
        .route("/v1/platform/storage/status", get(legacy_storage_status))
        .route(
            "/v1/platform/storage/default/buckets",
            get(legacy_default_buckets),
        )
        .route(
            "/v1/platform/storage/migrate",
            post(legacy_start_migration).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/platform/storage/migrate/{job_id}",
            get(legacy_get_migration),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets",
            get(legacy_list_buckets).post(legacy_create_bucket),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}",
            get(legacy_bucket_item)
                .put(legacy_bucket_item)
                .patch(legacy_bucket_item)
                .delete(legacy_bucket_item),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/files",
            get(legacy_list_files),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/files/content",
            get(legacy_download_file).delete(legacy_delete_file),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/files/public-url",
            get(legacy_public_url),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/files/preview",
            post(legacy_preview_file),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/files/{filename}",
            delete(legacy_delete_filename),
        )
        .route(
            "/v1/projects/{project_ref}/storage/buckets/{bucket}/upload",
            post(legacy_upload_file).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/{operation}/{bucket}/{*key}",
            get(legacy_transform_object),
        )
        .route(
            "/v1/projects/{project_ref}/storage/vector/{operation}",
            post(legacy_vector_operation).layer(DefaultBodyLimit::disable()),
        );

    let legacy_governed = Router::new()
        .route(
            "/v1/storage/status",
            get(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/default/buckets",
            get(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/buckets",
            get(retired_legacy_v1_storage_tombstone).post(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}",
            get(retired_legacy_v1_storage_tombstone)
                .put(retired_legacy_v1_storage_tombstone)
                .patch(retired_legacy_v1_storage_tombstone)
                .delete(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files",
            get(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/content",
            get(retired_legacy_v1_storage_tombstone).delete(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/public-url",
            get(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/preview",
            post(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/{filename}",
            delete(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/upload",
            post(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/render/image/public/{bucket}/{*key}",
            get(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/transform/{operation}/{bucket}/{*key}",
            get(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/migrate",
            post(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/migrate/{job_id}",
            get(retired_legacy_v1_storage_tombstone),
        )
        .route(
            "/v1/storage/{project_ref}/vector/{operation}",
            post(retired_legacy_v1_storage_tombstone),
        );

    router.merge(canonical).merge(legacy_governed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    #[test]
    fn maps_legacy_storage_paths_to_canonical_gateway_routes() {
        assert_eq!(
            canonical_storage_successor_path("/v1/storage/status"),
            "/v1/platform/storage/status"
        );
        assert_eq!(
            canonical_storage_successor_path("/v1/storage/proj1/buckets/assets/files"),
            "/v1/projects/proj1/storage/buckets/assets/files"
        );
        assert_eq!(
            canonical_storage_successor_path("/v1/storage/proj1/transform/video/frame"),
            "/v1/projects/proj1/storage/transform/video/frame"
        );
        assert_eq!(
            canonical_storage_successor_path(
                "/v1/storage/proj1/render/image/public/avatars/user.png"
            ),
            "/storage/v1/render/image/public/avatars/user.png"
        );
    }

    #[tokio::test]
    async fn retired_gateway_middleware_unconditionally_returns_410_with_successor_links() {
        for (legacy_path, expected_successor) in [
            ("/v1/storage/status", "/v1/platform/storage/status"),
            (
                "/v1/storage/proj1/transform/bytes",
                "/v1/projects/proj1/storage/transform/bytes",
            ),
            (
                "/v1/storage/proj1/render/image/public/avatars/user.png",
                "/storage/v1/render/image/public/avatars/user.png",
            ),
        ] {
            let retired = retired_legacy_v1_storage_gateway_response(legacy_path);
            assert_eq!(retired.status(), StatusCode::GONE);
            assert_eq!(
                retired
                    .headers()
                    .get("deprecation")
                    .and_then(|v| v.to_str().ok()),
                Some("true")
            );
            assert_eq!(
                retired.headers().get("link").and_then(|v| v.to_str().ok()),
                Some(format!("<{expected_successor}>; rel=\"successor-version\"").as_str())
            );
            let bytes = to_bytes(retired.into_body(), 64 * 1024).await.unwrap();
            let payload: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(payload["code"], "LEGACY_STORAGE_PREFIX_RETIRED");
            assert_eq!(payload["successor"], expected_successor);
        }
    }
}
