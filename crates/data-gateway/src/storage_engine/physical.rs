use super::*;

/// Fail-closed tenant database pool checkout.
pub(super) async fn checkout_tenant_pool(
    state: &DataGatewayState,
    project_ref: &str,
) -> Result<Option<deadpool_postgres::Pool>, Response> {
    if let Some(pool) = state.pgredis.checkout_raw_tenant_pool(project_ref).await {
        return Ok(Some(pool));
    }
    let tenants_dir = state.auth_admin.tenants_dir();
    let cache_key = format!("{}:{project_ref}", tenants_dir.display());
    let map = FALLBACK_TENANT_POOLS.get_or_init(DashMap::new);
    if let Some(existing) = map.get(&cache_key) {
        return Ok(Some(existing.clone()));
    }
    if let Ok(env_map) =
        supacloud_fs_authority::tenant_env::read_tenant_env(tenants_dir, project_ref)
    {
        if let Some(dsn) = env_map
            .get("DATABASE_URL")
            .or_else(|| env_map.get("DB_URL"))
            .or_else(|| env_map.get("POSTRUST_DB_URI"))
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
        {
            let pool = supacloud_runtime_core::pg_pool::build_pg_pool(&dsn, 4).map_err(|e| {
                storage_err(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "DatabaseUnavailable",
                    format!("Failed to build tenant database pool: {e}"),
                )
            })?;
            map.insert(cache_key, pool.clone());
            return Ok(Some(pool));
        }
    }
    if state.storage_cfg.allow_dbless_test_mode {
        Ok(None)
    } else {
        Err(storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            "Tenant storage metadata database is unavailable",
        ))
    }
}

pub(super) async fn checkout_tenant_conn(
    pool: &deadpool_postgres::Pool,
) -> Result<deadpool_postgres::Client, Response> {
    pool.get().await.map_err(|e| {
        storage_err(
            StatusCode::SERVICE_UNAVAILABLE,
            "DatabaseUnavailable",
            format!("Tenant database connection unavailable: {e}"),
        )
    })
}

pub(super) async fn apply_tx_rls(
    tx: &deadpool_postgres::Transaction<'_>,
    claims: &CallerClaims,
) -> Result<(), Response> {
    if claims.is_service_role {
        return Ok(());
    }
    let sub = claims.sub.as_deref().unwrap_or("");
    tx.query(
        "SELECT set_config('role', $1, true),
                set_config('request.jwt.claims', $2, true),
                set_config('request.jwt.claim.role', $1, true),
                set_config('request.jwt.claim.sub', $3, true)",
        &[&claims.role_str, &claims.claims_json, &sub],
    )
    .await
    .map(|_| ())
    .map_err(|e| storage_err(StatusCode::FORBIDDEN, "Unauthorized", e.to_string()))
}

pub(super) fn mime_allowed(declared: &str, allowed_list: &[String]) -> bool {
    supacloud_dataplane_core::storage_helpers::mime_matches_allowlist(declared, allowed_list)
}

pub(super) fn build_s3_store(
    state: &DataGatewayState,
    project_ref: &str,
) -> Result<Arc<dyn ObjectStore>, Response> {
    let external = state.storage_cfg.storage_type == "external";
    let access_key = (if external {
        read_fallback_env_var("EXTERNAL_S3_ACCESS_KEY")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_ACCESS_KEY"))
    .unwrap_or_else(|| "minioadmin".to_owned());

    let secret_key = (if external {
        read_fallback_env_var("EXTERNAL_S3_SECRET_KEY")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_SECRET_KEY"))
    .unwrap_or_else(|| "minioadmin".to_owned());

    let region = (if external {
        read_fallback_env_var("EXTERNAL_S3_REGION")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_REGION"))
    .unwrap_or_else(|| "us-east-1".to_owned());

    let s3_bucket = (if external {
        read_fallback_env_var("EXTERNAL_S3_BUCKET")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_BUCKET"))
    .unwrap_or_else(|| format!("supacloud-{}", project_ref.replace('_', "-")));

    let endpoint = (if external {
        read_fallback_env_var("EXTERNAL_S3_ENDPOINT")
    } else {
        None
    })
    .unwrap_or_else(|| state.storage_cfg.s3_endpoint.clone());

    AmazonS3Builder::new()
        .with_endpoint(endpoint)
        .with_bucket_name(s3_bucket)
        .with_region(region)
        .with_access_key_id(access_key)
        .with_secret_access_key(secret_key)
        .with_allow_http(true)
        .with_virtual_hosted_style_request(false)
        .build()
        .map(|s| Arc::new(s) as Arc<dyn ObjectStore>)
        .map_err(|e| {
            storage_err(
                StatusCode::BAD_GATEWAY,
                "S3ConfigError",
                format!("Failed to initialize S3 client: {e}"),
            )
        })
}

pub(super) fn tenant_fs_rel_path(
    project_ref: &str,
    bucket: &str,
    clean_key: Option<&str>,
) -> PathBuf {
    let mut p = PathBuf::from(format!("supacloud-{}", project_ref.replace('_', "-"))).join(bucket);
    if let Some(k) = clean_key {
        p.push(k);
    }
    p
}

pub(super) async fn write_physical_from_path(
    state: &DataGatewayState,
    project_ref: &str,
    bucket: &str,
    clean_key: &str,
    src_path: &StdPath,
) -> Result<u64, Response> {
    let meta = tokio::fs::metadata(src_path).await.map_err(|e| {
        storage_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "SpoolReadError",
            format!("Failed to stat staged upload: {e}"),
        )
    })?;
    let size = meta.len();

    if state.storage_cfg.is_filesystem_backend() {
        let mount = state.storage_cfg.mount_point.clone();
        let rel = tenant_fs_rel_path(project_ref, bucket, Some(clean_key));
        let src = src_path.to_path_buf();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            std::fs::create_dir_all(&mount).map_err(|e| e.to_string())?;
            let root = open_confined_root(&mount).map_err(|e| e.to_string())?;
            if let Some(parent) = rel.parent() {
                root.create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let tmp_name = format!(".tmp-{}", Uuid::new_v4());
            let tmp_rel = match rel.parent() {
                Some(p) if !p.as_os_str().is_empty() => p.join(&tmp_name),
                _ => PathBuf::from(&tmp_name),
            };
            let mut src_file = std::fs::File::open(&src).map_err(|e| e.to_string())?;
            let copy_res = (|| -> Result<(), String> {
                let mut dst_file = root.create(&tmp_rel).map_err(|e| e.to_string())?;
                std::io::copy(&mut src_file, &mut dst_file).map_err(|e| e.to_string())?;
                dst_file.sync_data().map_err(|e| e.to_string())?;
                Ok(())
            })();
            if let Err(err) = copy_res {
                let _ = root.remove_file(&tmp_rel);
                return Err(err);
            }
            if let Err(err) = root.rename(&tmp_rel, &root, &rel) {
                let _ = root.remove_file(&tmp_rel);
                return Err(err.to_string());
            }
            Ok(())
        })
        .await
        .map_err(|_| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "InternalError",
                "Storage write task panicked",
            )
        })?
        .map_err(|e| storage_err(StatusCode::INTERNAL_SERVER_ERROR, "StorageWriteError", e))?;
        Ok(size)
    } else {
        const S3_MULTIPART_THRESHOLD_BYTES: u64 = 8 * 1024 * 1024;
        let store = build_s3_store(state, project_ref)?;
        let obj_path = ObjectPath::parse(format!("{bucket}/{clean_key}"))
            .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "InvalidKey", e.to_string()))?;
        if size <= S3_MULTIPART_THRESHOLD_BYTES {
            let data = tokio::fs::read(src_path).await.map_err(|e| {
                storage_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "SpoolReadError",
                    e.to_string(),
                )
            })?;
            store
                .put(&obj_path, PutPayload::from_bytes(Bytes::from(data)))
                .await
                .map_err(|e| {
                    storage_err(
                        StatusCode::BAD_GATEWAY,
                        "S3UploadError",
                        format!("Object storage write failed: {e}"),
                    )
                })?;
        } else {
            let mut file = tokio::fs::File::open(src_path).await.map_err(|e| {
                storage_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "SpoolReadError",
                    e.to_string(),
                )
            })?;
            let mut upload = store.put_multipart(&obj_path).await.map_err(|e| {
                storage_err(
                    StatusCode::BAD_GATEWAY,
                    "S3UploadError",
                    format!("Failed to initiate S3 multipart upload: {e}"),
                )
            })?;
            let mut chunk = vec![0u8; S3_MULTIPART_THRESHOLD_BYTES as usize];
            loop {
                let mut filled = 0usize;
                while filled < chunk.len() {
                    match file.read(&mut chunk[filled..]).await {
                        Ok(0) => break,
                        Ok(n) => filled += n,
                        Err(e) => {
                            let _ = upload.abort().await;
                            return Err(storage_err(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                "SpoolReadError",
                                e.to_string(),
                            ));
                        }
                    }
                }
                if filled == 0 {
                    break;
                }
                let part_bytes = Bytes::copy_from_slice(&chunk[..filled]);
                if let Err(e) = upload.put_part(PutPayload::from_bytes(part_bytes)).await {
                    let _ = upload.abort().await;
                    return Err(storage_err(
                        StatusCode::BAD_GATEWAY,
                        "S3UploadError",
                        format!("Failed to upload S3 multipart chunk: {e}"),
                    ));
                }
            }
            upload.complete().await.map_err(|e| {
                storage_err(
                    StatusCode::BAD_GATEWAY,
                    "S3UploadError",
                    format!("Failed to finalize S3 multipart upload: {e}"),
                )
            })?;
        }
        Ok(size)
    }
}

pub(super) async fn read_physical_bytes(
    state: &DataGatewayState,
    project_ref: &str,
    bucket: &str,
    clean_key: &str,
) -> Result<Bytes, Response> {
    if state.storage_cfg.is_filesystem_backend() {
        let (mut std_file, len, _) = open_confined_object_file(
            &state.storage_cfg.mount_point,
            project_ref,
            bucket,
            clean_key,
        )
        .ok_or_else(|| storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found"))?;
        let buf = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
            use std::io::Read;
            let mut v = Vec::with_capacity(len as usize);
            std_file.read_to_end(&mut v).map_err(|e| e.to_string())?;
            Ok(v)
        })
        .await
        .map_err(|_| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "ReadError",
                "Read panicked",
            )
        })?
        .map_err(|e| storage_err(StatusCode::INTERNAL_SERVER_ERROR, "ReadError", e))?;
        Ok(Bytes::from(buf))
    } else {
        let store = build_s3_store(state, project_ref)?;
        let obj_path = ObjectPath::parse(format!("{bucket}/{clean_key}"))
            .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "InvalidKey", e.to_string()))?;
        let res = store
            .get(&obj_path)
            .await
            .map_err(|_| storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found"))?;
        res.bytes().await.map_err(|e| {
            storage_err(
                StatusCode::BAD_GATEWAY,
                "S3ReadError",
                format!("Failed to read S3 object: {e}"),
            )
        })
    }
}

pub(super) async fn delete_physical_object(
    state: &DataGatewayState,
    project_ref: &str,
    bucket: &str,
    clean_key: &str,
) {
    if state.storage_cfg.is_filesystem_backend() {
        if let Ok(root) = open_confined_root(&state.storage_cfg.mount_point) {
            let rel = tenant_fs_rel_path(project_ref, bucket, Some(clean_key));
            let _ = root.remove_file(&rel);
        }
    } else if let Ok(store) = build_s3_store(state, project_ref) {
        if let Ok(obj_path) = ObjectPath::parse(format!("{bucket}/{clean_key}")) {
            let _ = store.delete(&obj_path).await;
        }
    }
}

pub(super) async fn copy_physical_object(
    state: &DataGatewayState,
    project_ref: &str,
    src_bucket: &str,
    src_key: &str,
    dst_bucket: &str,
    dst_key: &str,
) -> Result<(), Response> {
    if state.storage_cfg.is_filesystem_backend() {
        let mount = state.storage_cfg.mount_point.clone();
        let src_rel = tenant_fs_rel_path(project_ref, src_bucket, Some(src_key));
        let dst_rel = tenant_fs_rel_path(project_ref, dst_bucket, Some(dst_key));
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let root = open_confined_root(&mount).map_err(|e| e.to_string())?;
            if let Some(parent) = dst_rel.parent() {
                root.create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut src_f = root.open(&src_rel).map_err(|e| e.to_string())?;
            let mut dst_f = root.create(&dst_rel).map_err(|e| e.to_string())?;
            std::io::copy(&mut src_f, &mut dst_f).map_err(|e| e.to_string())?;
            Ok(())
        })
        .await
        .map_err(|_| {
            storage_err(
                StatusCode::INTERNAL_SERVER_ERROR,
                "CopyError",
                "Copy panicked",
            )
        })?
        .map_err(|e| storage_err(StatusCode::NOT_FOUND, "NotFound", e))
    } else {
        let store = build_s3_store(state, project_ref)?;
        let src = ObjectPath::parse(format!("{src_bucket}/{src_key}"))
            .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "InvalidKey", e.to_string()))?;
        let dst = ObjectPath::parse(format!("{dst_bucket}/{dst_key}"))
            .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "InvalidKey", e.to_string()))?;
        store
            .copy(&src, &dst)
            .await
            .map_err(|e| storage_err(StatusCode::BAD_GATEWAY, "S3CopyError", e.to_string()))
    }
}
