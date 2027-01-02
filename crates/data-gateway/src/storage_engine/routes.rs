use super::download::*;
use super::physical::*;
use super::upload::*;
use super::*;

#[derive(Debug, Deserialize)]
pub(super) struct BucketMutateBody {
    pub id: Option<String>,
    pub name: Option<String>,
    #[serde(default)]
    pub public: bool,
    pub file_size_limit: Option<i64>,
    pub allowed_mime_types: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub(super) struct ListObjectsInput {
    #[serde(default)]
    pub prefix: String,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    pub search: Option<String>,
}

#[derive(Debug, Deserialize)]
pub(super) struct MoveCopyInput {
    #[serde(rename = "bucketId")]
    pub bucket_id: String,
    #[serde(rename = "sourceKey")]
    pub source_key: String,
    #[serde(rename = "destinationBucket")]
    pub destination_bucket: Option<String>,
    #[serde(rename = "destinationKey")]
    pub destination_key: String,
}

#[derive(Debug, Deserialize)]
pub(super) struct BatchDeleteInput {
    #[serde(default)]
    pub prefixes: Vec<String>,
}

/// Dispatches `/storage/v1/{rest}` natively inside `supacloud-data-gateway`.
#[allow(clippy::too_many_arguments)]
pub async fn handle_native_storage_request(
    state: &Arc<DataGatewayState>,
    method: Method,
    headers: HeaderMap,
    project_ref: String,
    role: ApiPrincipalRole,
    max_object_bytes: u64,
    trimmed_rest: &str,
    query: Option<&str>,
    body: Body,
) -> Response {
    if trimmed_rest == "constraints" && method == Method::GET {
        return Json(json!({
            "maxObjectSizeBytes": max_object_bytes,
            "tusMaxChunkBytes": 64 * 1024 * 1024,
            "backend": state.storage_cfg.storage_type,
        }))
        .into_response();
    }

    // 1. Bucket management: /storage/v1/bucket & /storage/v1/bucket/{id}[/empty]
    if trimmed_rest == "bucket" || trimmed_rest.starts_with("bucket/") {
        return handle_bucket_routes(
            state,
            method,
            &headers,
            &project_ref,
            role,
            trimmed_rest,
            body,
        )
        .await;
    }

    // 2. Media render transforms: /storage/v1/render/...
    if let Some(render_rest) = trimmed_rest.strip_prefix("render/") {
        return handle_render_routes(
            state,
            &method,
            &headers,
            &project_ref,
            role,
            render_rest,
            query,
        )
        .await;
    }

    // 3. Object list: POST /storage/v1/object/list/{bucket} or /object/list-v2/{bucket}
    if method == Method::POST {
        if let Some(bucket) = trimmed_rest
            .strip_prefix("object/list/")
            .or_else(|| trimmed_rest.strip_prefix("object/list-v2/"))
        {
            return handle_list_objects(state, &headers, &project_ref, role, bucket, body).await;
        }
        if trimmed_rest == "object/move" || trimmed_rest == "object/copy" {
            let is_move = trimmed_rest == "object/move";
            return handle_move_or_copy(state, &headers, &project_ref, role, is_move, body).await;
        }
    }

    // 4. Object metadata info: GET /storage/v1/object/info/public/{bucket}/{*key} or /object/info/{bucket}/{*key}
    if method == Method::GET {
        if let Some(after) = trimmed_rest.strip_prefix("object/info/public/") {
            if let Some((bucket, key)) = after.split_once('/') {
                return handle_object_info(state, &headers, &project_ref, role, bucket, key, true)
                    .await;
            }
        }
        if let Some(after) = trimmed_rest.strip_prefix("object/info/") {
            if let Some((bucket, key)) = after.split_once('/') {
                return handle_object_info(state, &headers, &project_ref, role, bucket, key, false)
                    .await;
            }
        }
    }

    // 5. Public & Authenticated downloads
    if matches!(method, Method::GET | Method::HEAD) {
        if let Some(after) = trimmed_rest.strip_prefix("object/public/") {
            if let Some((bucket, key)) = after.split_once('/') {
                return serve_native_object_download(
                    state,
                    &method,
                    &headers,
                    &project_ref,
                    role,
                    bucket,
                    key,
                    query,
                    true,
                    true,
                )
                .await;
            }
        }
        if let Some(after) = trimmed_rest.strip_prefix("object/authenticated/") {
            if let Some((bucket, key)) = after.split_once('/') {
                return serve_native_object_download(
                    state,
                    &method,
                    &headers,
                    &project_ref,
                    role,
                    bucket,
                    key,
                    query,
                    false,
                    false,
                )
                .await;
            }
        }
    }

    // 6. Batch delete: DELETE /storage/v1/object/{bucket} (no slash after bucket)
    if let Some(after_obj) = trimmed_rest.strip_prefix("object/") {
        if !after_obj.contains('/') && method == Method::DELETE {
            return handle_batch_delete(state, &headers, &project_ref, role, after_obj, body).await;
        }
        if let Some((bucket, key)) = after_obj.split_once('/') {
            return match method {
                Method::POST | Method::PUT => {
                    let upsert = method == Method::PUT
                        || headers
                            .get("x-upsert")
                            .and_then(|v| v.to_str().ok())
                            .is_some_and(|v| v.eq_ignore_ascii_case("true"));
                    match store_uploaded_stream(
                        state,
                        &project_ref,
                        role,
                        &headers,
                        bucket,
                        key,
                        body,
                        max_object_bytes,
                        upsert,
                    )
                    .await
                    {
                        Ok(val) => Json(val).into_response(),
                        Err(resp) => resp,
                    }
                }
                Method::GET | Method::HEAD => {
                    serve_native_object_download(
                        state,
                        &method,
                        &headers,
                        &project_ref,
                        role,
                        bucket,
                        key,
                        query,
                        false,
                        false,
                    )
                    .await
                }
                Method::DELETE => {
                    handle_single_delete(state, &headers, &project_ref, role, bucket, key).await
                }
                _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
            };
        }
    }

    storage_err(StatusCode::NOT_FOUND, "NotFound", "Storage route not found")
}

pub(super) async fn handle_bucket_routes(
    state: &DataGatewayState,
    method: Method,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    trimmed_rest: &str,
    body: Body,
) -> Response {
    let pool = match checkout_tenant_pool(state, project_ref).await {
        Ok(Some(p)) => p,
        Ok(None) => {
            return storage_err(
                StatusCode::SERVICE_UNAVAILABLE,
                "DatabaseUnavailable",
                "Tenant storage metadata database is unavailable",
            )
        }
        Err(resp) => return resp,
    };
    let mut conn = match checkout_tenant_conn(&pool).await {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let Ok(tx) = conn.transaction().await else {
        return storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            "Failed to start tenant database transaction",
        );
    };
    let claims = extract_verified_caller_claims(state, project_ref, role, headers);
    if let Err(resp) = apply_tx_rls(&tx, &claims).await {
        return resp;
    }

    if trimmed_rest == "bucket" {
        return match method {
            Method::GET => {
                let rows = tx
                    .query(
                        "SELECT id, name, public, file_size_limit, allowed_mime_types, created_at::text, updated_at::text
                         FROM storage.buckets ORDER BY name",
                        &[],
                    )
                    .await
                    .unwrap_or_default();
                let _ = tx.commit().await;
                let items: Vec<Value> = rows
                    .into_iter()
                    .map(|r| {
                        json!({
                            "id": r.get::<_, String>(0),
                            "name": r.get::<_, String>(1),
                            "public": r.get::<_, bool>(2),
                            "file_size_limit": r.get::<_, Option<i64>>(3),
                            "allowed_mime_types": r.get::<_, Option<Vec<String>>>(4),
                            "created_at": r.get::<_, String>(5),
                            "updated_at": r.get::<_, String>(6),
                        })
                    })
                    .collect();
                Json(items).into_response()
            }
            Method::POST => {
                let Ok(bytes) = axum::body::to_bytes(body, 256 * 1024).await else {
                    return StatusCode::PAYLOAD_TOO_LARGE.into_response();
                };
                let Ok(input) = serde_json::from_slice::<BucketMutateBody>(&bytes) else {
                    return storage_err(StatusCode::BAD_REQUEST, "InvalidInput", "Invalid JSON");
                };
                let name = input
                    .name
                    .or(input.id.clone())
                    .unwrap_or_default()
                    .trim()
                    .to_owned();
                let id = input.id.unwrap_or_else(|| name.clone());
                if let Err(resp) = validate_bucket_and_key(&id, None) {
                    return resp;
                }
                if let Err(e) = tx
                    .execute(
                        "INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
                         VALUES ($1, $2, $3, $4, $5)",
                        &[
                            &id,
                            &name,
                            &input.public,
                            &input.file_size_limit,
                            &input.allowed_mime_types,
                        ],
                    )
                    .await
                {
                    let code = e.as_db_error().map(|db| db.code().code());
                    let detail = pg_error_detail(&e);
                    return if code == Some("23505") || detail.contains("duplicate key") {
                        storage_err(StatusCode::CONFLICT, "Duplicate", "The resource already exists")
                    } else {
                        storage_err(StatusCode::BAD_REQUEST, "DatabaseError", detail)
                    };
                }
                let _ = tx.commit().await;
                if state.storage_cfg.is_filesystem_backend() {
                    let dir = state.storage_cfg.mount_point.join(tenant_fs_rel_path(
                        project_ref,
                        &id,
                        None,
                    ));
                    let _ = tokio::fs::create_dir_all(dir).await;
                } else {
                    ensure_tenant_s3_bucket(state, project_ref).await;
                }
                Json(json!({ "name": name })).into_response()
            }
            _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
        };
    }

    let sub = trimmed_rest.strip_prefix("bucket/").unwrap_or("");
    if let Some(bucket_id) = sub.strip_suffix("/empty") {
        if method != Method::POST {
            return StatusCode::METHOD_NOT_ALLOWED.into_response();
        }
        if let Err(resp) = validate_bucket_and_key(bucket_id, None) {
            return resp;
        }
        let rows = tx
            .query(
                "DELETE FROM storage.objects WHERE bucket_id = $1 RETURNING name",
                &[&bucket_id],
            )
            .await
            .unwrap_or_default();
        let _ = tx.commit().await;
        for r in rows {
            let name: String = r.get(0);
            delete_physical_object(state, project_ref, bucket_id, &name).await;
        }
        return Json(json!({ "message": "Successfully emptied" })).into_response();
    }

    let bucket_id = sub;
    if let Err(resp) = validate_bucket_and_key(bucket_id, None) {
        return resp;
    }
    match method {
        Method::GET => {
            let Ok(Some(r)) = tx
                .query_opt(
                    "SELECT id, name, public, file_size_limit, allowed_mime_types, created_at::text, updated_at::text
                     FROM storage.buckets WHERE id = $1",
                    &[&bucket_id],
                )
                .await
            else {
                return storage_err(StatusCode::NOT_FOUND, "BucketNotFound", "Bucket not found");
            };
            let _ = tx.commit().await;
            Json(json!({
                "id": r.get::<_, String>(0),
                "name": r.get::<_, String>(1),
                "public": r.get::<_, bool>(2),
                "file_size_limit": r.get::<_, Option<i64>>(3),
                "allowed_mime_types": r.get::<_, Option<Vec<String>>>(4),
                "created_at": r.get::<_, String>(5),
                "updated_at": r.get::<_, String>(6),
            }))
            .into_response()
        }
        Method::PUT => {
            let Ok(bytes) = axum::body::to_bytes(body, 256 * 1024).await else {
                return StatusCode::PAYLOAD_TOO_LARGE.into_response();
            };
            let Ok(input) = serde_json::from_slice::<BucketMutateBody>(&bytes) else {
                return storage_err(StatusCode::BAD_REQUEST, "InvalidInput", "Invalid JSON");
            };
            let n = tx
                .execute(
                    "UPDATE storage.buckets
                     SET public = $2,
                         file_size_limit = $3,
                         allowed_mime_types = $4,
                         updated_at = now()
                     WHERE id = $1",
                    &[
                        &bucket_id,
                        &input.public,
                        &input.file_size_limit,
                        &input.allowed_mime_types,
                    ],
                )
                .await
                .unwrap_or(0);
            if n == 0 {
                return storage_err(StatusCode::NOT_FOUND, "BucketNotFound", "Bucket not found");
            }
            let _ = tx.commit().await;
            Json(json!({ "message": "Successfully updated" })).into_response()
        }
        Method::DELETE => {
            let count_row = tx
                .query_one(
                    "SELECT COUNT(*)::bigint FROM storage.objects WHERE bucket_id = $1",
                    &[&bucket_id],
                )
                .await;
            if count_row.map(|r| r.get::<_, i64>(0)).unwrap_or(0) > 0 {
                return storage_err(
                    StatusCode::BAD_REQUEST,
                    "BucketNotEmpty",
                    "Bucket is not empty",
                );
            }
            let n = tx
                .execute("DELETE FROM storage.buckets WHERE id = $1", &[&bucket_id])
                .await
                .unwrap_or(0);
            if n == 0 {
                return storage_err(StatusCode::NOT_FOUND, "BucketNotFound", "Bucket not found");
            }
            let _ = tx.commit().await;
            Json(json!({ "message": "Successfully deleted" })).into_response()
        }
        _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
}

pub(super) async fn handle_list_objects(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    bucket: &str,
    body: Body,
) -> Response {
    if let Err(resp) = validate_bucket_and_key(bucket, None) {
        return resp;
    }
    let Ok(bytes) = axum::body::to_bytes(body, 256 * 1024).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let input: ListObjectsInput = serde_json::from_slice(&bytes).unwrap_or(ListObjectsInput {
        prefix: String::new(),
        limit: Some(100),
        offset: Some(0),
        search: None,
    });
    let maybe_pool = match checkout_tenant_pool(state, project_ref).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let Some(pool) = maybe_pool else {
        if state.storage_cfg.is_filesystem_backend() {
            let clean_prefix = input.prefix.trim_matches('/');
            let sub = if clean_prefix.is_empty() {
                None
            } else {
                match validate_bucket_and_key(bucket, Some(clean_prefix)) {
                    Ok(k) => k,
                    Err(resp) => return resp,
                }
            };
            let mut seen = std::collections::BTreeSet::new();
            let mut items = Vec::new();
            for tenant_dir in crate::storage_plane::tenant_storage_dir_candidates(project_ref) {
                let mut target_dir = state.storage_cfg.mount_point.join(tenant_dir).join(bucket);
                if let Some(ref s) = sub {
                    target_dir.push(s);
                }
                let Ok(dir_meta) = tokio::fs::symlink_metadata(&target_dir).await else {
                    continue;
                };
                if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
                    continue;
                }
                if let Ok(mut rd) = tokio::fs::read_dir(&target_dir).await {
                    while let Ok(Some(entry)) = rd.next_entry().await {
                        let Ok(ft) = entry.file_type().await else {
                            continue;
                        };
                        if ft.is_symlink() {
                            continue;
                        }
                        if let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) {
                            if name.starts_with(".tmp-") {
                                continue;
                            }
                            if let Some(ref s) = input.search {
                                if !name.contains(s) {
                                    continue;
                                }
                            }
                            if !seen.insert(name.clone()) {
                                continue;
                            }
                            let len = entry.metadata().await.map(|m| m.len()).unwrap_or(0);
                            items.push(json!({
                                "id": Uuid::new_v4().to_string(),
                                "name": name,
                                "metadata": { "size": len },
                            }));
                        }
                    }
                }
            }
            items.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
            return Json(items).into_response();
        }
        return storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            "Tenant database unavailable",
        );
    };
    let mut conn = match checkout_tenant_conn(&pool).await {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let Ok(tx) = conn.transaction().await else {
        return storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            "Failed to start tenant database transaction",
        );
    };
    let claims = extract_verified_caller_claims(state, project_ref, role, headers);
    if let Err(resp) = apply_tx_rls(&tx, &claims).await {
        return resp;
    }
    let clean_prefix = input.prefix.trim_start_matches('/');
    let search_suffix = input.search.as_deref().unwrap_or("");
    let like_pat = format!("{clean_prefix}{search_suffix}%");
    let limit = input.limit.unwrap_or(100).clamp(1, 1000);
    let offset = input.offset.unwrap_or(0).max(0);
    let rows = tx
        .query(
            "SELECT id::text, name, metadata, created_at::text, updated_at::text, last_accessed_at::text
             FROM storage.objects
             WHERE bucket_id = $1 AND name LIKE $2
             ORDER BY name ASC
             LIMIT $3 OFFSET $4",
            &[&bucket, &like_pat, &limit, &offset],
        )
        .await
        .unwrap_or_default();
    let _ = tx.commit().await;
    let out: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.get::<_, String>(0),
                "name": r.get::<_, String>(1),
                "metadata": r.try_get::<_, Value>(2).unwrap_or_else(|_| json!({})),
                "created_at": r.try_get::<_, String>(3).ok(),
                "updated_at": r.try_get::<_, String>(4).ok(),
                "last_accessed_at": r.try_get::<_, Option<String>>(5).ok().flatten(),
            })
        })
        .collect();
    Json(out).into_response()
}

pub(super) async fn handle_object_info(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    bucket: &str,
    key: &str,
    public_only: bool,
) -> Response {
    let clean_key = match validate_bucket_and_key(bucket, Some(key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid object path"),
    };
    let pool = match checkout_tenant_pool(state, project_ref).await {
        Ok(Some(p)) => p,
        Ok(None) => {
            return storage_err(
                StatusCode::SERVICE_UNAVAILABLE,
                "DatabaseUnavailable",
                "Tenant database unavailable",
            )
        }
        Err(resp) => return resp,
    };
    let mut conn = match checkout_tenant_conn(&pool).await {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let Ok(tx) = conn.transaction().await else {
        return storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            "Failed to start tenant database transaction",
        );
    };
    if !public_only {
        let claims = extract_verified_caller_claims(state, project_ref, role, headers);
        if let Err(resp) = apply_tx_rls(&tx, &claims).await {
            return resp;
        }
    }
    let Ok(Some(r)) = tx
        .query_opt(
            "SELECT b.public, o.id::text, o.name, o.bucket_id, o.metadata, o.created_at::text, o.updated_at::text
             FROM storage.buckets b
             JOIN storage.objects o ON o.bucket_id = b.id AND o.name = $2
             WHERE b.id = $1
             LIMIT 1",
            &[&bucket, &clean_key],
        )
        .await
    else {
        return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
    };
    let _ = tx.commit().await;
    if public_only && !r.get::<_, bool>(0) {
        return storage_err(
            StatusCode::BAD_REQUEST,
            "BucketNotPublic",
            "Bucket is not public",
        );
    }
    let meta: Value = r.try_get(4).unwrap_or_else(|_| json!({}));
    Json(json!({
        "id": r.get::<_, String>(1),
        "name": r.get::<_, String>(2),
        "bucket_id": r.get::<_, String>(3),
        "size": meta.get("size").and_then(Value::as_u64).unwrap_or(0),
        "content_type": meta.get("mimetype").and_then(Value::as_str).unwrap_or("application/octet-stream"),
        "cache_control": meta.get("cacheControl").and_then(Value::as_str).unwrap_or("no-cache"),
        "created_at": r.try_get::<_, String>(5).ok(),
        "updated_at": r.try_get::<_, String>(6).ok(),
        "metadata": meta,
    }))
    .into_response()
}

pub(super) async fn handle_move_or_copy(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    is_move: bool,
    body: Body,
) -> Response {
    let Ok(bytes) = axum::body::to_bytes(body, 256 * 1024).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let Ok(input) = serde_json::from_slice::<MoveCopyInput>(&bytes) else {
        return storage_err(StatusCode::BAD_REQUEST, "InvalidInput", "Invalid JSON");
    };
    let dst_bucket = input
        .destination_bucket
        .as_deref()
        .unwrap_or(&input.bucket_id);
    let src_key = match validate_bucket_and_key(&input.bucket_id, Some(&input.source_key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid sourceKey"),
    };
    let dst_key = match validate_bucket_and_key(dst_bucket, Some(&input.destination_key)) {
        Ok(Some(k)) => k,
        _ => {
            return storage_err(
                StatusCode::BAD_REQUEST,
                "InvalidKey",
                "Invalid destinationKey",
            )
        }
    };

    let maybe_pool = match checkout_tenant_pool(state, project_ref).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    if let Some(pool) = maybe_pool {
        let mut conn = match checkout_tenant_conn(&pool).await {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let Ok(tx) = conn.transaction().await else {
            return storage_err(
                StatusCode::SERVICE_UNAVAILABLE,
                "DatabaseUnavailable",
                "Failed to start tenant database transaction",
            );
        };
        let claims = extract_verified_caller_claims(state, project_ref, role, headers);
        if let Err(resp) = apply_tx_rls(&tx, &claims).await {
            return resp;
        }
        let Ok(Some(src_row)) = tx
            .query_opt(
                "SELECT metadata FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                &[&input.bucket_id, &src_key],
            )
            .await
        else {
            return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
        };
        let meta: Value = src_row.try_get(0).unwrap_or_else(|_| json!({}));
        let owner_uuid = claims.sub.as_deref().and_then(|s| Uuid::parse_str(s).ok());
        if let Err(e) = tx
            .execute(
                "INSERT INTO storage.objects (bucket_id, name, owner, metadata)
                 VALUES ($1, $2, $3, $4::jsonb)",
                &[&dst_bucket, &dst_key, &owner_uuid, &meta],
            )
            .await
        {
            return storage_err(
                StatusCode::BAD_REQUEST,
                "DatabaseError",
                pg_error_detail(&e),
            );
        }
        if is_move {
            let _ = tx
                .execute(
                    "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                    &[&input.bucket_id, &src_key],
                )
                .await;
        }
        if let Err(resp) = copy_physical_object(
            state,
            project_ref,
            &input.bucket_id,
            &src_key,
            dst_bucket,
            &dst_key,
        )
        .await
        {
            return resp;
        }
        if tx.commit().await.is_err() {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        if is_move {
            delete_physical_object(state, project_ref, &input.bucket_id, &src_key).await;
        }
    } else {
        if let Err(resp) = copy_physical_object(
            state,
            project_ref,
            &input.bucket_id,
            &src_key,
            dst_bucket,
            &dst_key,
        )
        .await
        {
            return resp;
        }
        if is_move {
            delete_physical_object(state, project_ref, &input.bucket_id, &src_key).await;
        }
    }

    if is_move {
        Json(json!({ "message": "Successfully moved" })).into_response()
    } else {
        Json(json!({ "Key": format!("{dst_bucket}/{dst_key}") })).into_response()
    }
}

pub(super) async fn handle_single_delete(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    bucket: &str,
    key: &str,
) -> Response {
    let clean_key = match validate_bucket_and_key(bucket, Some(key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid object key"),
    };
    let maybe_pool = match checkout_tenant_pool(state, project_ref).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    if let Some(pool) = maybe_pool {
        let mut conn = match checkout_tenant_conn(&pool).await {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let Ok(tx) = conn.transaction().await else {
            return storage_err(
                StatusCode::SERVICE_UNAVAILABLE,
                "DatabaseUnavailable",
                "Failed to start tenant database transaction",
            );
        };
        let claims = extract_verified_caller_claims(state, project_ref, role, headers);
        if let Err(resp) = apply_tx_rls(&tx, &claims).await {
            return resp;
        }
        let n = tx
            .execute(
                "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                &[&bucket, &clean_key],
            )
            .await
            .unwrap_or(0);
        if n == 0 {
            return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
        }
        let _ = tx.commit().await;
    }
    delete_physical_object(state, project_ref, bucket, &clean_key).await;
    Json(json!({ "message": "Successfully deleted" })).into_response()
}

pub(super) async fn handle_batch_delete(
    state: &DataGatewayState,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    bucket: &str,
    body: Body,
) -> Response {
    if let Err(resp) = validate_bucket_and_key(bucket, None) {
        return resp;
    }
    let Ok(bytes) = axum::body::to_bytes(body, 512 * 1024).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let Ok(input) = serde_json::from_slice::<BatchDeleteInput>(&bytes) else {
        return storage_err(StatusCode::BAD_REQUEST, "InvalidInput", "Invalid JSON");
    };
    let mut clean_keys = Vec::new();
    for p in &input.prefixes {
        if let Ok(Some(k)) = validate_bucket_and_key(bucket, Some(p)) {
            clean_keys.push(k);
        }
    }
    let mut deleted_items = Vec::new();
    let maybe_pool = match checkout_tenant_pool(state, project_ref).await {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    if let Some(pool) = maybe_pool {
        let mut conn = match checkout_tenant_conn(&pool).await {
            Ok(c) => c,
            Err(resp) => return resp,
        };
        let Ok(tx) = conn.transaction().await else {
            return storage_err(
                StatusCode::SERVICE_UNAVAILABLE,
                "DatabaseUnavailable",
                "Failed to start tenant database transaction",
            );
        };
        let claims = extract_verified_caller_claims(state, project_ref, role, headers);
        if let Err(resp) = apply_tx_rls(&tx, &claims).await {
            return resp;
        }
        for k in &clean_keys {
            if let Ok(Some(r)) = tx
                .query_opt(
                    "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2
                     RETURNING id::text, name, bucket_id, metadata",
                    &[&bucket, k],
                )
                .await
            {
                deleted_items.push(json!({
                    "id": r.get::<_, String>(0),
                    "name": r.get::<_, String>(1),
                    "bucket_id": r.get::<_, String>(2),
                    "metadata": r.try_get::<_, Value>(3).unwrap_or_else(|_| json!({})),
                }));
            }
        }
        let _ = tx.commit().await;
    }
    for k in &clean_keys {
        delete_physical_object(state, project_ref, bucket, k).await;
    }
    Json(deleted_items).into_response()
}

pub(super) async fn handle_render_routes(
    state: &Arc<DataGatewayState>,
    method: &Method,
    headers: &HeaderMap,
    project_ref: &str,
    role: ApiPrincipalRole,
    render_rest: &str,
    query: Option<&str>,
) -> Response {
    if !matches!(*method, Method::GET | Method::HEAD) {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }

    // Parse render kind + visibility + bucket + key
    let (kind, expected_scope, after_kind) =
        if let Some(r) = render_rest.strip_prefix("image/info/") {
            ("image_info", "image_info", r)
        } else if let Some(r) = render_rest.strip_prefix("image/") {
            ("image", "render_image", r)
        } else if let Some(r) = render_rest.strip_prefix("pdf/meta/") {
            ("pdf_meta", "pdf", r)
        } else if let Some(r) = render_rest.strip_prefix("pdf/pages/") {
            ("pdf_pages", "pdf", r)
        } else if let Some(r) = render_rest.strip_prefix("pdf/") {
            ("pdf_page", "pdf", r)
        } else if let Some(r) = render_rest.strip_prefix("video/meta/") {
            ("video_meta", "video", r)
        } else if let Some(r) = render_rest.strip_prefix("video/frame/") {
            ("video_frame", "video", r)
        } else {
            return storage_err(StatusCode::NOT_FOUND, "NotFound", "Render route not found");
        };

    let (vis, tail) = if let Some(r) = after_kind.strip_prefix("public/") {
        ("public", r)
    } else if let Some(r) = after_kind.strip_prefix("authenticated/") {
        ("authenticated", r)
    } else if let Some(r) = after_kind.strip_prefix("sign/") {
        ("sign", r)
    } else {
        return storage_err(
            StatusCode::NOT_FOUND,
            "NotFound",
            "Render visibility missing",
        );
    };

    let Some((bucket, raw_key)) = tail.split_once('/') else {
        return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Missing object key");
    };
    let clean_key = match validate_bucket_and_key(bucket, Some(raw_key)) {
        Ok(Some(k)) => k,
        _ => return storage_err(StatusCode::BAD_REQUEST, "InvalidKey", "Invalid object key"),
    };

    if vis == "sign" {
        if let Err(resp) = crate::storage_compat::verify_signed_render_query_with_snapshots(
            &state.storage_compat,
            Some(&state.snapshots),
            headers,
            bucket,
            &clean_key,
            query,
            expected_scope,
        ) {
            return resp;
        }
    } else if vis == "authenticated" {
        if let Err(resp) = authorize_object_operation(
            state,
            project_ref,
            role,
            headers,
            bucket,
            &clean_key,
            false,
            None,
            None,
        )
        .await
        {
            return resp;
        }
    } else {
        let maybe_pool = match checkout_tenant_pool(state, project_ref).await {
            Ok(p) => p,
            Err(resp) => return resp,
        };
        if let Some(pool) = maybe_pool {
            let client = match checkout_tenant_conn(&pool).await {
                Ok(c) => c,
                Err(resp) => return resp,
            };
            let row_res = client
                .query_opt(
                    "SELECT b.public, COALESCE((o.metadata->>'quarantined')::boolean, false)
                     FROM storage.buckets b
                     JOIN storage.objects o ON o.bucket_id = b.id AND o.name = $2
                     WHERE b.id = $1
                     LIMIT 1",
                    &[&bucket, &clean_key],
                )
                .await;
            match row_res {
                Ok(Some(row)) => {
                    if !row.try_get::<_, bool>(0).unwrap_or(false) {
                        return storage_err(
                            StatusCode::BAD_REQUEST,
                            "BucketNotPublic",
                            "Bucket is not public",
                        );
                    }
                    if row.try_get::<_, bool>(1).unwrap_or(false) {
                        return storage_err(StatusCode::LOCKED, "Locked", "Object is quarantined");
                    }
                }
                Ok(None) => {
                    return storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found");
                }
                Err(e) => {
                    return storage_err(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "DatabaseUnavailable",
                        e.to_string(),
                    );
                }
            }
        }
    }

    let sanitize_dpi = |q: Option<&str>| -> u32 {
        query_val(q, "dpi")
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(150)
            .clamp(36, 600)
    };
    let endpoint_path = match kind {
        "image_info" => "/meta/".to_owned(),
        "image" => build_thumbor_transform_path(query, false).unwrap_or_else(|| "/".to_owned()),
        "pdf_meta" => "/media/pdf/meta".to_owned(),
        "pdf_pages" => {
            let raw_pages = query_val(query, "pages").unwrap_or_else(|| "1".to_owned());
            let pages: String = raw_pages
                .chars()
                .filter(|c| c.is_ascii_digit() || *c == ',' || *c == '-')
                .take(64)
                .collect();
            let pages = if pages.is_empty() {
                "1".to_owned()
            } else {
                pages
            };
            let dpi = sanitize_dpi(query);
            format!("/media/pdf/pages?pages={pages}&dpi={dpi}")
        }
        "pdf_page" => {
            let page = query_val(query, "page")
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(1)
                .clamp(1, 10_000);
            let dpi = sanitize_dpi(query);
            format!("/media/pdf/page/{page}?dpi={dpi}")
        }
        "video_meta" => "/media/video/meta".to_owned(),
        "video_frame" => {
            let sec = query_val(query, "second")
                .or_else(|| query_val(query, "vts"))
                .and_then(|s| s.parse::<f64>().ok())
                .filter(|v| v.is_finite())
                .unwrap_or(0.0)
                .clamp(0.0, 86_400.0);
            format!("/media/video/frame?second={sec}")
        }
        _ => "/".to_owned(),
    };
    let mime = match kind {
        "pdf_meta" | "pdf_pages" | "pdf_page" => "application/pdf",
        "video_meta" | "video_frame" => "video/mp4",
        _ => "application/octet-stream",
    };

    invoke_image_gateway_transform(
        state,
        method,
        headers,
        project_ref,
        bucket,
        &clean_key,
        mime,
        &endpoint_path,
        query,
        vis == "public",
    )
    .await
}

pub(super) fn query_val(query: Option<&str>, target_key: &str) -> Option<String> {
    let q = query?;
    url::form_urlencoded::parse(q.as_bytes())
        .find(|(k, _)| k == target_key)
        .map(|(_, v)| v.into_owned())
}
