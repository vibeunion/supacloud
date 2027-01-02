use super::physical::*;
use super::*;

/// Validates bucket constraints (`file_size_limit`, `allowed_mime_types`) and RLS visibility
/// before TUS upload creation or signed URL minting. Strictly fails closed (`503`) if the
/// tenant metadata database is unavailable.
#[allow(clippy::too_many_arguments)]
pub async fn authorize_object_operation(
    state: &DataGatewayState,
    project_ref: &str,
    role: ApiPrincipalRole,
    headers: &HeaderMap,
    bucket: &str,
    object_key: &str,
    is_write: bool,
    declared_len: Option<u64>,
    declared_mime: Option<&str>,
) -> Result<(), Response> {
    let clean_key = validate_bucket_and_key(bucket, Some(object_key))?.unwrap_or_default();
    let Some(pool) = checkout_tenant_pool(state, project_ref).await? else {
        return Ok(());
    };
    let mut conn = checkout_tenant_conn(&pool).await?;
    let tx = conn.transaction().await.map_err(|e| {
        storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            pg_error_detail(&e),
        )
    })?;
    let claims = extract_verified_caller_claims(state, project_ref, role, headers);

    // Bucket-level size & MIME policy check
    let bucket_row = tx
        .query_opt(
            "SELECT file_size_limit, allowed_mime_types FROM storage.buckets WHERE id = $1 LIMIT 1",
            &[&bucket],
        )
        .await
        .map_err(|e| {
            storage_err(
                StatusCode::BAD_REQUEST,
                "DatabaseError",
                pg_error_detail(&e),
            )
        })?;
    let Some(b_row) = bucket_row else {
        return Err(storage_err(
            StatusCode::NOT_FOUND,
            "BucketNotFound",
            "Bucket not found",
        ));
    };
    if is_write {
        let size_limit: Option<i64> = b_row.try_get(0).ok().flatten();
        if let (Some(lim), Some(obs)) = (size_limit.filter(|l| *l > 0), declared_len) {
            if obs > lim as u64 {
                return Err(storage_err(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "EntityTooLarge",
                    "The object exceeded the maximum allowed size",
                ));
            }
        }
        let allowed_mimes: Option<Vec<String>> = b_row.try_get(1).ok().flatten();
        if let (Some(ref list), Some(mime)) = (allowed_mimes, declared_mime) {
            if !mime_allowed(mime, list) {
                return Err(storage_err(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "InvalidMimeType",
                    format!("mime type {mime} is not supported"),
                ));
            }
        }
    } else {
        apply_tx_rls(&tx, &claims).await?;
        let obj_row = tx
            .query_opt(
                "SELECT COALESCE((metadata->>'quarantined')::boolean, false)
                 FROM storage.objects
                 WHERE bucket_id = $1 AND name = $2
                 LIMIT 1",
                &[&bucket, &clean_key],
            )
            .await
            .map_err(|_| storage_err(StatusCode::FORBIDDEN, "Unauthorized", "Access denied"))?;
        let Some(o_row) = obj_row else {
            return Err(storage_err(
                StatusCode::NOT_FOUND,
                "NotFound",
                "Object not found",
            ));
        };
        if o_row.try_get::<_, bool>(0).unwrap_or(false) {
            return Err(storage_err(
                StatusCode::LOCKED,
                "Locked",
                "Object is quarantined",
            ));
        }
    }
    Ok(())
}

/// Persists a staged disk file into physical storage and upserts/inserts `storage.objects`
/// under PostgreSQL RLS. Fails closed (`503`) if the tenant database is unreachable.
#[allow(clippy::too_many_arguments)]
pub async fn store_uploaded_file_from_disk(
    state: &DataGatewayState,
    project_ref: &str,
    role: ApiPrincipalRole,
    headers: &HeaderMap,
    bucket: &str,
    object_key: &str,
    spool_path: &StdPath,
    content_type: &str,
    cache_control: &str,
    upsert: bool,
) -> Result<Value, Response> {
    let clean_key = validate_bucket_and_key(bucket, Some(object_key))?.unwrap_or_default();
    let file_len = tokio::fs::metadata(spool_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);

    authorize_object_operation(
        state,
        project_ref,
        role,
        headers,
        bucket,
        &clean_key,
        true,
        Some(file_len),
        Some(content_type),
    )
    .await?;

    if let Some(ref control_pool) = state.control_db {
        if let Some(budget) =
            crate::gateway::load_project_capacity_budget(control_pool, project_ref).await
        {
            if budget.get("pressure").and_then(Value::as_str) == Some("exhausted") {
                return Err(storage_err(
                    StatusCode::TOO_MANY_REQUESTS,
                    "CapacityExhausted",
                    "Project capacity budget is exhausted",
                ));
            }
            if let Some(max_storage) = budget.get("max_storage_bytes").and_then(Value::as_u64) {
                let used = crate::gateway::query_usage_dimension_total(
                    control_pool,
                    project_ref,
                    "storage",
                )
                .await
                .max(0) as u64;
                if used.saturating_add(file_len) > max_storage {
                    return Err(storage_err(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "EntityTooLarge",
                        "Project storage capacity budget exceeded",
                    ));
                }
            }
        }
    }

    let mut obj_id = Uuid::new_v4().to_string();
    if let Some(pool) = checkout_tenant_pool(state, project_ref).await? {
        let mut conn = checkout_tenant_conn(&pool).await?;
        let tx = conn.transaction().await.map_err(|e| {
            storage_err(
                StatusCode::SERVICE_UNAVAILABLE,
                "DatabaseUnavailable",
                pg_error_detail(&e),
            )
        })?;
        let claims = extract_verified_caller_claims(state, project_ref, role, headers);
        apply_tx_rls(&tx, &claims).await?;
        let owner_uuid = claims.sub.as_deref().and_then(|s| Uuid::parse_str(s).ok());
        let meta = json!({
            "size": file_len,
            "mimetype": content_type,
            "cacheControl": cache_control,
        });
        let sql = if upsert {
            "INSERT INTO storage.objects (bucket_id, name, owner, metadata)
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT (bucket_id, name) DO UPDATE
               SET metadata = EXCLUDED.metadata,
                   owner = COALESCE(EXCLUDED.owner, storage.objects.owner),
                   updated_at = now()
             RETURNING id::text"
        } else {
            "INSERT INTO storage.objects (bucket_id, name, owner, metadata)
             VALUES ($1, $2, $3, $4::jsonb)
             RETURNING id::text"
        };
        let row = tx
            .query_one(sql, &[&bucket, &clean_key, &owner_uuid, &meta])
            .await
            .map_err(|e| map_storage_insert_error(&e))?;
        obj_id = row.get(0);
        write_physical_from_path(state, project_ref, bucket, &clean_key, spool_path).await?;
        if let Err(e) = tx.commit().await {
            if !upsert {
                delete_physical_object(state, project_ref, bucket, &clean_key).await;
            }
            return Err(storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "DatabaseError",
                pg_error_detail(&e),
            ));
        }
    } else {
        write_physical_from_path(state, project_ref, bucket, &clean_key, spool_path).await?;
    }

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if file_len > 0 {
        if let Some(ref control_pool) = state.control_db {
            let obs_id = format!("storage:{obj_id}:{now_ms}");
            let qty = i64::try_from(file_len).unwrap_or(i64::MAX);
            crate::gateway::record_project_usage_receipt(
                control_pool,
                project_ref,
                "storage",
                "storage_bytes",
                qty,
                &obs_id,
                Some(bucket),
            )
            .await;
        }
    }

    let postprocess_cfg: Option<Value> = supacloud_fs_authority::tenant_env::read_tenant_env(
        state.auth_admin.tenants_dir(),
        project_ref,
    )
    .ok()
    .and_then(|env| env.get("SUPACLOUD_STORAGE_POSTPROCESS_CONFIG").cloned())
    .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    let postprocess_cfg = match postprocess_cfg {
        Some(cfg) => Some(cfg),
        None => {
            if let Some(ref control_pool) = state.control_db {
                if let Ok(client) = control_pool.get().await {
                    client
                        .query_opt(
                            "SELECT COALESCE(config->'storage'->'postprocess', config->'storage_postprocess')
                             FROM public.projects WHERE ref = $1 AND deleted_at IS NULL LIMIT 1",
                            &[&project_ref],
                        )
                        .await
                        .ok()
                        .flatten()
                        .and_then(|r| r.get::<_, Option<Value>>(0))
                } else {
                    None
                }
            } else {
                None
            }
        }
    };
    if let Some(cfg) = postprocess_cfg {
        if cfg.get("enabled").and_then(Value::as_bool).unwrap_or(false) {
            let bucket_ok = cfg
                .get("buckets")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.is_empty() || arr.iter().filter_map(Value::as_str).any(|b| b == bucket)
                })
                .unwrap_or(true);
            let mut matched_rule_fn: Option<String> = None;
            let rule_ok = match cfg.get("rules").and_then(Value::as_array) {
                Some(rules) if !rules.is_empty() => {
                    let mut hit = false;
                    for rule in rules {
                        let rb_ok = rule
                            .get("bucket")
                            .and_then(Value::as_str)
                            .is_none_or(|b| b.is_empty() || b == bucket);
                        let rp_ok = rule
                            .get("prefix")
                            .and_then(Value::as_str)
                            .is_none_or(|p| p.is_empty() || clean_key.starts_with(p));
                        let rm_ok =
                            rule.get("mime_types")
                                .and_then(Value::as_array)
                                .is_none_or(|mimes| {
                                    mimes.is_empty()
                                        || mimes
                                            .iter()
                                            .filter_map(Value::as_str)
                                            .any(|m| mime_allowed(content_type, &[m.to_owned()]))
                                });
                        if rb_ok && rp_ok && rm_ok {
                            hit = true;
                            matched_rule_fn = rule
                                .get("function_slug")
                                .and_then(Value::as_str)
                                .filter(|s| !s.trim().is_empty())
                                .map(str::to_owned);
                            break;
                        }
                    }
                    hit
                }
                _ => true,
            };
            if bucket_ok && rule_ok {
                if let Some(ref control_pool) = state.control_db {
                    if let Ok(client) = control_pool.get().await {
                        let size_i64 = i64::try_from(file_len).unwrap_or(i64::MAX);
                        let _ = client
                            .execute(
                                "INSERT INTO public.storage_postprocess_jobs
                                   (project_ref, bucket_id, object_path, status, security_status, declared_mime, size_bytes)
                                 VALUES ($1, $2, $3, 'pending', 'pending', $4, $5)",
                                &[&project_ref, &bucket, &clean_key, &content_type, &size_i64],
                            )
                            .await;
                    }
                }
                if matched_rule_fn.is_some() || state.control_db.is_none() {
                    let payload = json!({
                        "bucket": bucket,
                        "key": clean_key,
                        "content_type": content_type,
                        "size": file_len,
                        "object_id": obj_id,
                    });
                    let _ = state
                        .queue
                        .enqueue_background_invocation(
                            crate::gateway::BackgroundQueueItem {
                                task_id: Uuid::new_v4().to_string(),
                                project_ref: project_ref.to_owned(),
                                function_slug: matched_rule_fn
                                    .unwrap_or_else(|| "storage-postprocess".to_owned()),
                                method: "POST".to_owned(),
                                path: "/storage/postprocess".to_owned(),
                                role: role.as_claim_str().to_owned(),
                                enqueued_at_ms: now_ms,
                                preferred_region: state.snapshots.local_region(),
                            },
                            payload.to_string(),
                        )
                        .await;
                }
            }
        }
    }

    Ok(json!({
        "Id": obj_id,
        "Key": format!("{bucket}/{clean_key}"),
    }))
}

/// Streams an incoming HTTP upload body to a `0o600` temporary spool file (constant O(1) RAM)
/// guarded by [`supacloud_runtime_core::proxy_stream::TempSpoolFile`], streaming
/// `multipart/form-data` fields directly through [`multer::Multipart`] for any upload size
/// up to `max_bytes` (eliminating the >64 MiB raw boundary corruption bug).
pub(super) async fn spool_uploaded_body_to_path(
    headers: &HeaderMap,
    body: Body,
    max_bytes: u64,
    spool_path: &StdPath,
) -> Result<(String, String), Response> {
    let raw_ct = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let mut cache_control = headers
        .get(axum::http::header::CACHE_CONTROL)
        .and_then(|v| v.to_str().ok())
        .and_then(supacloud_dataplane_core::storage_helpers::parse_cache_control_seconds_or_raw)
        .unwrap_or_else(|| "3600".to_owned());

    let mut effective_ct = raw_ct.clone();
    if raw_ct
        .trim()
        .to_ascii_lowercase()
        .starts_with("multipart/form-data")
    {
        let boundary =
            supacloud_dataplane_core::storage_helpers::extract_multipart_boundary(&raw_ct)
                .ok_or_else(|| {
                    storage_err(
                        StatusCode::BAD_REQUEST,
                        "InvalidMultipart",
                        "Invalid multipart/form-data boundary",
                    )
                })?;

        let wire_limit = max_bytes.saturating_add(1024 * 1024);
        let wire_seen = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let wire_exceeded = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let wire_seen_stream = Arc::clone(&wire_seen);
        let wire_exceeded_stream = Arc::clone(&wire_exceeded);

        let guarded_stream = body.into_data_stream().map(move |item| match item {
            Ok(chunk) => {
                let prev = wire_seen_stream
                    .fetch_add(chunk.len() as u64, std::sync::atomic::Ordering::Relaxed);
                if prev.saturating_add(chunk.len() as u64) > wire_limit {
                    wire_exceeded_stream.store(true, std::sync::atomic::Ordering::Relaxed);
                    Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "The object exceeded the maximum allowed size",
                    ))
                } else {
                    Ok(chunk)
                }
            }
            Err(e) => Err(std::io::Error::other(e.to_string())),
        });

        let mut multipart = multer::Multipart::new(guarded_stream, boundary);
        let mut wrote_file = false;

        while let Some(mut field) = multipart.next_field().await.map_err(|e| {
            if wire_exceeded.load(std::sync::atomic::Ordering::Relaxed) {
                storage_err(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "EntityTooLarge",
                    "The object exceeded the maximum allowed size",
                )
            } else {
                storage_err(StatusCode::BAD_REQUEST, "InvalidMultipart", e.to_string())
            }
        })? {
            let field_name = field.name().unwrap_or("").to_owned();
            let has_filename = field.file_name().is_some();
            let part_ct = field.content_type().map(|m| m.to_string());

            if field_name == "cacheControl" {
                let mut cc_buf = Vec::new();
                while let Some(chunk) = field.chunk().await.map_err(|e| {
                    storage_err(StatusCode::BAD_REQUEST, "InvalidMultipart", e.to_string())
                })? {
                    if cc_buf.len().saturating_add(chunk.len()) <= 4096 {
                        cc_buf.extend_from_slice(&chunk);
                    }
                }
                let val = String::from_utf8_lossy(&cc_buf).trim().to_owned();
                if !val.is_empty() {
                    cache_control =
                        supacloud_dataplane_core::storage_helpers::parse_cache_control_seconds_or_raw(&val)
                            .unwrap_or(val);
                }
            } else if (has_filename || field_name.is_empty() || field_name == "file")
                && (!wrote_file || has_filename)
            {
                let mut file = tokio::fs::File::create(spool_path).await.map_err(|e| {
                    storage_err(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "SpoolError",
                        e.to_string(),
                    )
                })?;
                let mut file_bytes = 0u64;
                while let Some(chunk) = field.chunk().await.map_err(|e| {
                    if wire_exceeded.load(std::sync::atomic::Ordering::Relaxed) {
                        storage_err(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "EntityTooLarge",
                            "The object exceeded the maximum allowed size",
                        )
                    } else {
                        storage_err(StatusCode::BAD_REQUEST, "StreamReadError", e.to_string())
                    }
                })? {
                    file_bytes = file_bytes.saturating_add(chunk.len() as u64);
                    if file_bytes > max_bytes {
                        return Err(storage_err(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "EntityTooLarge",
                            "The object exceeded the maximum allowed size",
                        ));
                    }
                    file.write_all(&chunk).await.map_err(|e| {
                        storage_err(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "SpoolWriteError",
                            e.to_string(),
                        )
                    })?;
                }
                file.flush().await.map_err(|e| {
                    storage_err(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "SpoolWriteError",
                        e.to_string(),
                    )
                })?;
                drop(file);
                effective_ct = part_ct.unwrap_or_else(|| "application/octet-stream".to_owned());
                wrote_file = true;
            }
        }

        if !wrote_file {
            return Err(storage_err(
                StatusCode::BAD_REQUEST,
                "InvalidMultipart",
                "Multipart upload does not contain a file payload",
            ));
        }
    } else {
        let mut file = tokio::fs::File::create(spool_path).await.map_err(|e| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolError",
                e.to_string(),
            )
        })?;
        let mut total = 0u64;
        let mut stream = body.into_data_stream();
        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res.map_err(|e| {
                storage_err(StatusCode::BAD_REQUEST, "StreamReadError", e.to_string())
            })?;
            total = total.saturating_add(chunk.len() as u64);
            if total > max_bytes {
                return Err(storage_err(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "EntityTooLarge",
                    "The object exceeded the maximum allowed size",
                ));
            }
            file.write_all(&chunk).await.map_err(|e| {
                storage_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "SpoolWriteError",
                    e.to_string(),
                )
            })?;
        }
        file.flush().await.map_err(|e| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolWriteError",
                e.to_string(),
            )
        })?;
        drop(file);
    }

    Ok((effective_ct, cache_control))
}

#[allow(clippy::too_many_arguments)]
pub async fn store_uploaded_stream(
    state: &DataGatewayState,
    project_ref: &str,
    role: ApiPrincipalRole,
    headers: &HeaderMap,
    bucket: &str,
    object_key: &str,
    body: Body,
    max_bytes: u64,
    upsert: bool,
) -> Result<Value, Response> {
    let _ = validate_bucket_and_key(bucket, Some(object_key))?;
    let spool_dir = std::env::temp_dir().join("supacloud-upload-spool");
    let spool_guard =
        supacloud_runtime_core::proxy_stream::TempSpoolFile::create_async(&spool_dir, "upload")
            .await
            .map_err(|e| {
                storage_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "SpoolError",
                    e.to_string(),
                )
            })?;

    let (effective_ct, cache_control) =
        spool_uploaded_body_to_path(headers, body, max_bytes, spool_guard.path()).await?;

    store_uploaded_file_from_disk(
        state,
        project_ref,
        role,
        headers,
        bucket,
        object_key,
        spool_guard.path(),
        &effective_ct,
        &cache_control,
        upsert,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn streams_over_64mib_multipart_upload_to_0600_spool_without_boundary_corruption() {
        let tmp = tempfile::tempdir().unwrap();
        let spool =
            supacloud_runtime_core::proxy_stream::TempSpoolFile::create_async(tmp.path(), "upload")
                .await
                .unwrap();

        let total_payload_bytes: usize = 65 * 1024 * 1024; // 65 MiB (> 64 MiB threshold)
        let chunk_size: usize = 1024 * 1024; // 1 MiB chunks
        let chunk_count = total_payload_bytes / chunk_size;
        let payload_chunk = Bytes::from(vec![b'Z'; chunk_size]);

        let prefix = Bytes::from_static(
            b"--supabound\r\nContent-Disposition: form-data; name=\"cacheControl\"\r\n\r\npublic, max-age=7200\r\n--supabound\r\nContent-Disposition: form-data; name=\"file\"; filename=\"large.bin\"\r\nContent-Type: application/x-large-bin\r\n\r\n",
        );
        let suffix = Bytes::from_static(b"\r\n--supabound--\r\n");

        let mut chunks: Vec<Result<Bytes, std::io::Error>> = Vec::with_capacity(chunk_count + 2);
        chunks.push(Ok(prefix));
        for _ in 0..chunk_count {
            chunks.push(Ok(payload_chunk.clone()));
        }
        chunks.push(Ok(suffix));

        let body = Body::from_stream(futures_util::stream::iter(chunks));
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::CONTENT_TYPE,
            HeaderValue::from_static("multipart/form-data; boundary=supabound"),
        );

        let (ct, cc) = spool_uploaded_body_to_path(&headers, body, 80 * 1024 * 1024, spool.path())
            .await
            .expect("65 MiB streaming multipart must succeed");

        assert_eq!(ct, "application/x-large-bin");
        assert_eq!(cc, "7200");
        let meta = tokio::fs::metadata(spool.path()).await.unwrap();
        assert_eq!(meta.len(), total_payload_bytes as u64);

        let mut f = tokio::fs::File::open(spool.path()).await.unwrap();
        let mut head = [0u8; 16];
        f.read_exact(&mut head).await.unwrap();
        assert_eq!(
            &head, &[b'Z'; 16],
            "raw --boundary header must not leak into stored file"
        );
    }
}
