//! 旧 Management API `/v1/storage` 兼容路由注册。
//!
//! 职责只做路由适配，具体执行复用 `storage_engine` 原生实现。

use crate::server::DataGatewayState;
use crate::storage_engine::{
    legacy_create_bucket, legacy_default_buckets, legacy_delete_file, legacy_delete_filename,
    legacy_download_file, legacy_get_migration, legacy_list_buckets, legacy_list_files,
    legacy_preview_file, legacy_public_url, legacy_render_public_image, legacy_start_migration,
    legacy_storage_status, legacy_transform_object, legacy_upload_file, legacy_vector_operation,
};
use axum::extract::DefaultBodyLimit;
use axum::routing::{delete, get, post};
use axum::Router;
use std::sync::Arc;

pub fn legacy_storage_compat_routes(
    router: Router<Arc<DataGatewayState>>,
) -> Router<Arc<DataGatewayState>> {
    router
        .route("/v1/storage/status", get(legacy_storage_status))
        .route("/v1/storage/default/buckets", get(legacy_default_buckets))
        .route(
            "/v1/storage/{project_ref}/buckets",
            get(legacy_list_buckets).post(legacy_create_bucket),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files",
            get(legacy_list_files),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/content",
            get(legacy_download_file).delete(legacy_delete_file),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/public-url",
            get(legacy_public_url),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/preview",
            post(legacy_preview_file),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/files/{filename}",
            delete(legacy_delete_filename),
        )
        .route(
            "/v1/storage/{project_ref}/buckets/{bucket}/upload",
            post(legacy_upload_file).layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/v1/storage/{project_ref}/render/image/public/{bucket}/{*key}",
            get(legacy_render_public_image),
        )
        .route(
            "/v1/storage/{project_ref}/transform/{operation}/{bucket}/{*key}",
            get(legacy_transform_object),
        )
        .route(
            "/v1/storage/migrate",
            post(legacy_start_migration).layer(DefaultBodyLimit::disable()),
        )
        .route("/v1/storage/migrate/{job_id}", get(legacy_get_migration))
        .route(
            "/v1/storage/{project_ref}/vector/{operation}",
            post(legacy_vector_operation).layer(DefaultBodyLimit::disable()),
        )
}
