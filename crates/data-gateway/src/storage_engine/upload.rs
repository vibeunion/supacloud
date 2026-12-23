use super::physical::*;
use super::*;

/// Validates bucket constraints (`file_size_limit`, `allowed_mime_types`) and RLS visibility
/// before TUS upload creation or signed URL minting when the tenant DB is reachable.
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
    let Some(pool) = resolve_tenant_pool(state, project_ref).await else {
        return Ok(());
    };
    let Ok(mut conn) = pool.get().await else {
        return Ok(());
    };
    let Ok(tx) = conn.transaction().await else {
        return Ok(());
    };
    let claims = extract_caller_claims(role, headers);

    // Bucket-level size & MIME policy check
    let bucket_row = tx
        .query_opt(
            "SELECT file_size_limit, allowed_mime_types FROM storage.buckets WHERE id = $1 LIMIT 1",
            &[&bucket],
        )
        .await
        .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "DatabaseError", e.to_string()))?;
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
/// under PostgreSQL RLS.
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

    let mut obj_id = Uuid::new_v4().to_string();
    if let Some(pool) = resolve_tenant_pool(state, project_ref).await {
        let mut conn = pool.get().await.map_err(|e| {
            storage_err(
                StatusCode::SERVICE_UNAVAILABLE,
                "DatabaseUnavailable",
                e.to_string(),
            )
        })?;
        let tx = conn.transaction().await.map_err(|e| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "DatabaseError",
                e.to_string(),
            )
        })?;
        let claims = extract_caller_claims(role, headers);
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
            .map_err(|e| {
                let msg = e.to_string();
                if msg.contains("duplicate key") {
                    storage_err(
                        StatusCode::CONFLICT,
                        "Duplicate",
                        "The resource already exists",
                    )
                } else if msg.contains("row-level security") || msg.contains("permission denied") {
                    storage_err(
                        StatusCode::FORBIDDEN,
                        "Unauthorized",
                        "new row violates row-level security policy",
                    )
                } else {
                    storage_err(StatusCode::BAD_REQUEST, "DatabaseError", msg)
                }
            })?;
        obj_id = row.get(0);
        write_physical_from_path(state, project_ref, bucket, &clean_key, spool_path).await?;
        tx.commit().await.map_err(|e| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "DatabaseError",
                e.to_string(),
            )
        })?;
    } else {
        write_physical_from_path(state, project_ref, bucket, &clean_key, spool_path).await?;
    }

    Ok(json!({
        "Id": obj_id,
        "Key": format!("{bucket}/{clean_key}"),
    }))
}

/// Streams an incoming HTTP upload body to a temporary spool file (constant O(1) RAM),
/// strips `multipart/form-data` envelope when sent by `supabase-js` `FormData`, and stores it.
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
    let raw_ct = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let mut cache_control = headers
        .get(axum::http::header::CACHE_CONTROL)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("max-age=").or(Some(s)))
        .unwrap_or("3600")
        .to_owned();

    let spool_dir = std::env::temp_dir().join("supacloud-upload-spool");
    let _ = tokio::fs::create_dir_all(&spool_dir).await;
    let spool_path = spool_dir.join(format!("{}.upload", Uuid::new_v4()));

    let mut file = tokio::fs::File::create(&spool_path).await.map_err(|e| {
        storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SpoolError",
            e.to_string(),
        )
    })?;
    let mut total = 0u64;
    let mut stream = body.into_data_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = match chunk_res {
            Ok(c) => c,
            Err(e) => {
                let _ = tokio::fs::remove_file(&spool_path).await;
                return Err(storage_err(
                    StatusCode::BAD_REQUEST,
                    "StreamReadError",
                    e.to_string(),
                ));
            }
        };
        total = total.saturating_add(chunk.len() as u64);
        if total > max_bytes {
            let _ = tokio::fs::remove_file(&spool_path).await;
            return Err(storage_err(
                StatusCode::PAYLOAD_TOO_LARGE,
                "EntityTooLarge",
                "The object exceeded the maximum allowed size",
            ));
        }
        if let Err(e) = file.write_all(&chunk).await {
            let _ = tokio::fs::remove_file(&spool_path).await;
            return Err(storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "SpoolWriteError",
                e.to_string(),
            ));
        }
    }
    let _ = file.flush().await;
    drop(file);

    let mut effective_ct = raw_ct.clone();
    // Unpack small/medium multipart/form-data uploads sent by supabase-js when uploading File/FormData
    if raw_ct
        .to_ascii_lowercase()
        .starts_with("multipart/form-data")
        && total <= 64 * 1024 * 1024
    {
        if let Some(boundary) = extract_multipart_boundary(&raw_ct) {
            if let Ok(raw_bytes) = tokio::fs::read(&spool_path).await {
                if let Some((extracted_bytes, part_ct, part_cc)) =
                    extract_first_file_from_multipart(&raw_bytes, &boundary)
                {
                    if let Some(ct) = part_ct {
                        effective_ct = ct;
                    }
                    if let Some(cc) = part_cc {
                        cache_control = cc;
                    }
                    let _ = tokio::fs::write(&spool_path, &extracted_bytes).await;
                }
            }
        }
    }

    let res = store_uploaded_file_from_disk(
        state,
        project_ref,
        role,
        headers,
        bucket,
        object_key,
        &spool_path,
        &effective_ct,
        &cache_control,
        upsert,
    )
    .await;
    let _ = tokio::fs::remove_file(&spool_path).await;
    res
}

pub(super) fn extract_multipart_boundary(content_type: &str) -> Option<String> {
    for seg in content_type.split(';').skip(1) {
        let seg = seg.trim();
        if let Some(val) = seg.strip_prefix("boundary=") {
            let b = val.trim_matches('"').trim();
            if !b.is_empty() {
                return Some(b.to_owned());
            }
        }
    }
    None
}

pub(super) fn extract_first_file_from_multipart(
    raw: &[u8],
    boundary: &str,
) -> Option<(Vec<u8>, Option<String>, Option<String>)> {
    let delim = format!("--{boundary}");
    let delim_bytes = delim.as_bytes();
    let mut cache_control = None;
    let mut file_payload: Option<(Vec<u8>, Option<String>)> = None;

    let mut pos = 0usize;
    while let Some(rel_idx) = find_subslice(&raw[pos..], delim_bytes) {
        let part_start = pos + rel_idx + delim_bytes.len();
        if raw.get(part_start..part_start + 2) == Some(b"--") {
            break;
        }
        let after_crlf = if raw.get(part_start..part_start + 2) == Some(b"\r\n") {
            part_start + 2
        } else if raw.get(part_start..part_start + 1) == Some(b"\n") {
            part_start + 1
        } else {
            part_start
        };
        let Some(hdr_end_rel) = find_subslice(&raw[after_crlf..], b"\r\n\r\n") else {
            break;
        };
        let hdr_str = String::from_utf8_lossy(&raw[after_crlf..after_crlf + hdr_end_rel]);
        let body_start = after_crlf + hdr_end_rel + 4;
        let next_delim_rel = find_subslice(&raw[body_start..], delim_bytes)?;
        let mut body_end = body_start + next_delim_rel;
        if body_end >= 2 && &raw[body_end - 2..body_end] == b"\r\n" {
            body_end -= 2;
        } else if body_end >= 1 && raw[body_end - 1] == b'\n' {
            body_end -= 1;
        }

        let mut is_cache_ctrl = false;
        let mut is_file = false;
        let mut part_ct = None;
        for line in hdr_str.lines() {
            let lower = line.to_ascii_lowercase();
            if lower.starts_with("content-disposition:") {
                if lower.contains("name=\"cachecontrol\"") {
                    is_cache_ctrl = true;
                } else if lower.contains("filename=")
                    || lower.contains("name=\"\"")
                    || lower.contains("name=\"file\"")
                {
                    is_file = true;
                }
            } else if let Some((_, ct_val)) = line.split_once(':') {
                if lower.starts_with("content-type:") {
                    part_ct = Some(ct_val.trim().to_owned());
                }
            }
        }
        if is_cache_ctrl {
            let v = String::from_utf8_lossy(&raw[body_start..body_end])
                .trim()
                .to_owned();
            if !v.is_empty() {
                cache_control = Some(v);
            }
        } else if is_file && file_payload.is_none() {
            file_payload = Some((raw[body_start..body_end].to_vec(), part_ct));
        }
        pos = body_start + next_delim_rel;
    }

    let (bytes, ct) = file_payload?;
    Some((bytes, ct, cache_control))
}

pub(super) fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}
