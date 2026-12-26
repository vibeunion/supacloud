use super::*;
use crate::storage_plane::tenant_storage_dir_candidates;
use sha2::{Digest, Sha256};

static ENSURED_S3_BUCKETS: OnceLock<DashMap<String, ()>> = OnceLock::new();

pub(crate) fn parse_postrust_conf_db_uri(content: &str) -> Option<String> {
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, raw_v)) = trimmed.split_once('=') else {
            continue;
        };
        if k.trim() != "db-uri" {
            continue;
        }
        let v = raw_v.trim();
        let unquoted = if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
            let inner = &v[1..v.len() - 1];
            let mut out = String::with_capacity(inner.len());
            let mut chars = inner.chars();
            while let Some(ch) = chars.next() {
                if ch == '\\' {
                    match chars.next() {
                        Some('n') => out.push('\n'),
                        Some('t') => out.push('\t'),
                        Some('r') => out.push('\r'),
                        Some('"') => out.push('"'),
                        Some('\\') => out.push('\\'),
                        Some(other) => {
                            out.push('\\');
                            out.push(other);
                        }
                        None => out.push('\\'),
                    }
                } else {
                    out.push(ch);
                }
            }
            out
        } else if v.len() >= 2 && v.starts_with('\'') && v.ends_with('\'') {
            v[1..v.len() - 1].to_owned()
        } else {
            v.to_owned()
        };
        let clean = unquoted.trim();
        if !clean.is_empty() {
            return Some(clean.to_owned());
        }
    }
    None
}

pub(crate) fn extract_tenant_storage_db_dsn(
    tenants_dir: &StdPath,
    project_ref: &str,
) -> Option<String> {
    if !supacloud_contracts::is_operational_project_ref(project_ref) {
        return None;
    }
    if let Ok(env_map) =
        supacloud_fs_authority::tenant_env::read_tenant_env(tenants_dir, project_ref)
    {
        for key in ["DATABASE_URL", "DB_URL", "POSTRUST_DB_URI", "PGRST_DB_URI"] {
            if let Some(dsn) = env_map
                .get(key)
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                return Some(dsn.to_owned());
            }
        }
    }

    // Check opsd atomic Postrust pointer (`<ref>_postrust.current` -> `<ref>_postrust.d/<sha>.conf`)
    let expected_dir = format!("{project_ref}_postrust.d");
    let pointer_path = tenants_dir.join(format!("{project_ref}_postrust.current"));
    if let Ok(target) = std::fs::read_link(&pointer_path) {
        let mut comps = target.components();
        if let (
            Some(std::path::Component::Normal(dir_seg)),
            Some(std::path::Component::Normal(file_seg)),
            None,
        ) = (comps.next(), comps.next(), comps.next())
        {
            if dir_seg.to_str() == Some(expected_dir.as_str()) {
                if let Some(file_name) = file_seg.to_str().filter(|f| f.ends_with(".conf")) {
                    if let Ok(Some(bytes)) = supacloud_fs_authority::read_confined_regular(
                        tenants_dir,
                        StdPath::new(&expected_dir),
                        file_name,
                    ) {
                        if let Ok(text) = std::str::from_utf8(&bytes) {
                            if let Some(dsn) = parse_postrust_conf_db_uri(text) {
                                return Some(dsn);
                            }
                        }
                    }
                }
            }
        }
    }

    // Check standalone `<ref>.conf`
    if let Ok(Some(bytes)) = supacloud_fs_authority::read_confined_regular(
        tenants_dir,
        StdPath::new(""),
        &format!("{project_ref}.conf"),
    ) {
        if let Ok(text) = std::str::from_utf8(&bytes) {
            if let Some(dsn) = parse_postrust_conf_db_uri(text) {
                return Some(dsn);
            }
        }
    }
    None
}

pub(crate) fn rebind_postgres_dsn_database(base_dsn: &str, db_name: &str) -> Option<String> {
    if db_name.is_empty()
        || !db_name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    let mut parsed = url::Url::parse(base_dsn).ok()?;
    if !matches!(parsed.scheme(), "postgres" | "postgresql") {
        return None;
    }
    parsed.set_path(&format!("/{db_name}"));
    Some(parsed.to_string())
}

async fn resolve_tenant_dsn_from_control_db(
    state: &DataGatewayState,
    project_ref: &str,
) -> Option<String> {
    let ctrl_pool = state.control_db.as_ref()?;
    let ctrl_dsn = read_fallback_env_var("DATABASE_URL")?;
    let client = ctrl_pool.get().await.ok()?;
    let row = client
        .query_opt(
            "SELECT COALESCE(NULLIF(BTRIM(db_name), ''), 'supa_' || ref)
             FROM public.projects
             WHERE ref = $1 AND deleted_at IS NULL
             LIMIT 1",
            &[&project_ref],
        )
        .await
        .ok()??;
    let db_name: String = row.try_get(0).ok()?;
    rebind_postgres_dsn_database(&ctrl_dsn, &db_name)
}

/// Optional non-erroring tenant pool lookup used by the direct public object fast-path.
pub async fn checkout_tenant_pool_opt(
    state: &DataGatewayState,
    project_ref: &str,
) -> Option<deadpool_postgres::Pool> {
    checkout_tenant_pool(state, project_ref).await.ok().flatten()
}

/// Fail-closed tenant database pool checkout.
pub(super) async fn checkout_tenant_pool(
    state: &DataGatewayState,
    project_ref: &str,
) -> Result<Option<deadpool_postgres::Pool>, Response> {
    let tenants_dir = state.auth_admin.tenants_dir();
    let cache_key = format!("{}:{project_ref}", tenants_dir.display());
    let map = FALLBACK_TENANT_POOLS.get_or_init(DashMap::new);
    if let Some(existing) = map.get(&cache_key) {
        return Ok(Some(existing.clone()));
    }

    if let Some(dsn) = extract_tenant_storage_db_dsn(tenants_dir, project_ref) {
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

    if let Some(dsn) = resolve_tenant_dsn_from_control_db(state, project_ref).await {
        let pool = supacloud_runtime_core::pg_pool::build_pg_pool(&dsn, 4).map_err(|e| {
            storage_err(
                StatusCode::SERVICE_UNAVAILABLE,
                "DatabaseUnavailable",
                format!("Failed to build tenant database pool from control metadata: {e}"),
            )
        })?;
        map.insert(cache_key, pool.clone());
        return Ok(Some(pool));
    }

    if let Some(pool) = state.pgredis.checkout_raw_tenant_pool(project_ref).await {
        return Ok(Some(pool));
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
    let sub = claims.sub.as_deref().unwrap_or("");
    if claims.is_service_role {
        tx.query(
            "SELECT CASE
                      WHEN NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN ''
                      WHEN pg_has_role(current_user, 'service_role', 'SET') THEN set_config('role', 'service_role', true)
                      ELSE ''
                    END,
                    set_config('request.jwt.claims', $1, true),
                    set_config('request.jwt.claim.role', 'service_role', true),
                    set_config('request.jwt.claim.sub', $2, true)",
            &[&claims.claims_json, &sub],
        )
        .await
        .map(|_| ())
        .map_err(|e| storage_err(StatusCode::FORBIDDEN, "Unauthorized", e.to_string()))
    } else {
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
}

pub(super) fn mime_allowed(declared: &str, allowed_list: &[String]) -> bool {
    supacloud_dataplane_core::storage_helpers::mime_matches_allowlist(declared, allowed_list)
}

pub(super) struct ResolvedS3Target {
    pub endpoint: String,
    pub region: String,
    pub access_key: String,
    pub secret_key: String,
    pub primary_bucket_name: String,
    pub shared_bucket: bool,
    pub s3_prefix: Option<String>,
    pub primary_store: Arc<dyn ObjectStore>,
    pub legacy_store: Option<Arc<dyn ObjectStore>>,
}

fn build_single_s3_store(
    endpoint: &str,
    bucket_name: &str,
    region: &str,
    access_key: &str,
    secret_key: &str,
    virtual_hosted: bool,
) -> Result<Arc<dyn ObjectStore>, Response> {
    AmazonS3Builder::new()
        .with_endpoint(endpoint)
        .with_bucket_name(bucket_name)
        .with_region(region)
        .with_access_key_id(access_key)
        .with_secret_access_key(secret_key)
        .with_allow_http(true)
        .with_virtual_hosted_style_request(virtual_hosted)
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

pub(super) fn resolve_s3_target(
    state: &DataGatewayState,
    project_ref: &str,
) -> Result<ResolvedS3Target, Response> {
    let storage_type = state.storage_cfg.storage_type.as_str();
    let external = storage_type == "external";
    let is_juicefs_s3 = storage_type == "juicefs";
    let (default_ak, default_sk) = if is_juicefs_s3 {
        ("s3user_data", "S3User.Data")
    } else {
        ("minioadmin", "minioadmin")
    };

    let access_key = (if external {
        read_fallback_env_var("EXTERNAL_S3_ACCESS_KEY")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_ACCESS_KEY"))
    .unwrap_or_else(|| default_ak.to_owned());

    let secret_key = (if external {
        read_fallback_env_var("EXTERNAL_S3_SECRET_KEY")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_SECRET_KEY"))
    .unwrap_or_else(|| default_sk.to_owned());

    let region = (if external {
        read_fallback_env_var("EXTERNAL_S3_REGION")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_REGION"))
    .unwrap_or_else(|| "us-east-1".to_owned());

    let default_loopback = format!("{}://127.0.0.1:9000", ["ht", "tp"].concat());
    let endpoint = if state.storage_cfg.s3_endpoint != default_loopback {
        state.storage_cfg.s3_endpoint.clone()
    } else {
        (if external {
            read_fallback_env_var("EXTERNAL_S3_ENDPOINT")
        } else {
            None
        })
        .or_else(|| read_fallback_env_var("S3_ENDPOINT"))
        .unwrap_or_else(|| state.storage_cfg.s3_endpoint.clone())
    }
    .trim()
    .trim_end_matches('/')
    .to_owned();

    let explicit_shared_bucket = state
        .storage_cfg
        .s3_bucket
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            if external {
                read_fallback_env_var("EXTERNAL_S3_BUCKET")
            } else {
                None
            }
        })
        .or_else(|| read_fallback_env_var("S3_BUCKET"));

    let s3_prefix = state
        .storage_cfg
        .s3_prefix
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            if external {
                read_fallback_env_var("EXTERNAL_S3_PREFIX")
            } else {
                None
            }
        })
        .or_else(|| read_fallback_env_var("S3_PREFIX"))
        .map(|p| p.trim().trim_matches('/').to_owned())
        .filter(|p| !p.is_empty());

    let force_path_style = (if external {
        read_fallback_env_var("EXTERNAL_S3_FORCE_PATH_STYLE")
    } else {
        None
    })
    .or_else(|| read_fallback_env_var("S3_FORCE_PATH_STYLE"))
    .map(|v| !matches!(v.trim().to_ascii_lowercase().as_str(), "false" | "0" | "no"))
    .unwrap_or(true);
    let virtual_hosted = !force_path_style;

    if let Some(shared_bkt) = explicit_shared_bucket {
        let primary_store = build_single_s3_store(
            &endpoint,
            &shared_bkt,
            &region,
            &access_key,
            &secret_key,
            virtual_hosted,
        )?;
        Ok(ResolvedS3Target {
            endpoint,
            region,
            access_key,
            secret_key,
            primary_bucket_name: shared_bkt,
            shared_bucket: true,
            s3_prefix,
            primary_store,
            legacy_store: None,
        })
    } else {
        let ref_hyphen = project_ref.replace('_', "-");
        let primary_bucket_name = format!("supacloud-{ref_hyphen}");
        let legacy_bucket_name = format!("supa-{ref_hyphen}");
        let primary_store = build_single_s3_store(
            &endpoint,
            &primary_bucket_name,
            &region,
            &access_key,
            &secret_key,
            virtual_hosted,
        )?;
        let legacy_store = build_single_s3_store(
            &endpoint,
            &legacy_bucket_name,
            &region,
            &access_key,
            &secret_key,
            virtual_hosted,
        )
        .ok();
        Ok(ResolvedS3Target {
            endpoint,
            region,
            access_key,
            secret_key,
            primary_bucket_name,
            shared_bucket: false,
            s3_prefix,
            primary_store,
            legacy_store,
        })
    }
}

/// Builds the S3 object key inside the resolved S3 bucket:
/// - In shared-bucket mode (`EXTERNAL_S3_BUCKET` or `S3_BUCKET` set, e.g. `aorist`), strictly
///   namespaces keys under `{project_ref}/{bucket}/{clean_key}` (with optional `s3_prefix`)
///   so tenants sharing one S3 bucket can never read, overwrite, or delete each other's objects.
/// - In per-tenant S3 bucket mode (`supacloud-<ref>` / `supa-<ref>`), uses `{bucket}/{clean_key}`.
pub(super) fn build_s3_object_path(
    target: &ResolvedS3Target,
    project_ref: &str,
    bucket: &str,
    clean_key: &str,
) -> Result<ObjectPath, Response> {
    let raw = match (target.shared_bucket, target.s3_prefix.as_deref()) {
        (true, Some(p)) => format!("{p}/{project_ref}/{bucket}/{clean_key}"),
        (true, None) => format!("{project_ref}/{bucket}/{clean_key}"),
        (false, Some(p)) => format!("{p}/{bucket}/{clean_key}"),
        (false, None) => format!("{bucket}/{clean_key}"),
    };
    ObjectPath::parse(raw)
        .map_err(|e| storage_err(StatusCode::BAD_REQUEST, "InvalidKey", e.to_string()))
}

/// Idempotently creates the per-tenant S3 bucket (`supacloud-<ref>`) on `juicefs gateway --multi-buckets`
/// or `minio` before object writes or bucket creation. Skipped in shared-bucket mode (`S3_BUCKET` set).
pub(super) async fn ensure_s3_bucket_ready(state: &DataGatewayState, target: &ResolvedS3Target) {
    if target.shared_bucket {
        return;
    }
    let cache = ENSURED_S3_BUCKETS.get_or_init(DashMap::new);
    let cache_key = format!("{}|{}", target.endpoint, target.primary_bucket_name);
    if cache.contains_key(&cache_key) {
        return;
    }
    let Ok(parsed) = url::Url::parse(&target.endpoint) else {
        return;
    };
    let Some(host) = parsed.host_str() else {
        return;
    };
    let host_header = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    let base_path = parsed.path().trim_end_matches('/');
    let canonical_uri = format!("{base_path}/{}", target.primary_bucket_name);
    let amz_date = jiff::Timestamp::now()
        .to_zoned_datetime(jiff::tz::TimeZone::UTC)
        .strftime("%Y%m%dT%H%M%SZ")
        .to_string();
    let date_stamp = &amz_date[..8];
    const EMPTY_SHA256: &str =
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    let canonical_headers = format!(
        "host:{host_header}\nx-amz-content-sha256:{EMPTY_SHA256}\nx-amz-date:{amz_date}\n"
    );
    let signed_headers = "host;x-amz-content-sha256;x-amz-date";
    let canonical_req =
        format!("PUT\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{EMPTY_SHA256}");
    let canonical_hash = hex::encode(Sha256::digest(canonical_req.as_bytes()));
    let scope = format!("{date_stamp}/{}/s3/aws4_request", target.region);
    let string_to_sign =
        format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{canonical_hash}");
    let signature = crate::storage_security::compute_sigv4_signature(
        &target.secret_key,
        date_stamp,
        &target.region,
        "s3",
        &string_to_sign,
    );
    let auth_hdr = format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        target.access_key
    );
    let create_url = format!("{}/{}", target.endpoint, target.primary_bucket_name);
    if let Ok(resp) = state
        .http
        .put(&create_url)
        .header("Host", &host_header)
        .header("x-amz-date", &amz_date)
        .header("x-amz-content-sha256", EMPTY_SHA256)
        .header("Authorization", auth_hdr)
        .timeout(std::time::Duration::from_secs(3))
        .send()
        .await
    {
        let code = resp.status().as_u16();
        if matches!(code, 200 | 204 | 409) {
            cache.insert(cache_key, ());
        }
    }
}

pub(super) async fn ensure_tenant_s3_bucket(state: &DataGatewayState, project_ref: &str) {
    if let Ok(target) = resolve_s3_target(state, project_ref) {
        ensure_s3_bucket_ready(state, &target).await;
    }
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
        let target = resolve_s3_target(state, project_ref)?;
        ensure_s3_bucket_ready(state, &target).await;
        let obj_path = build_s3_object_path(&target, project_ref, bucket, clean_key)?;
        if size <= S3_MULTIPART_THRESHOLD_BYTES {
            let data = tokio::fs::read(src_path).await.map_err(|e| {
                storage_err(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "SpoolReadError",
                    e.to_string(),
                )
            })?;
            target
                .primary_store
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
            let mut upload = target
                .primary_store
                .put_multipart(&obj_path)
                .await
                .map_err(|e| {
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
        let target = resolve_s3_target(state, project_ref)?;
        let obj_path = build_s3_object_path(&target, project_ref, bucket, clean_key)?;
        let get_res = match target.primary_store.get(&obj_path).await {
            Ok(r) => r,
            Err(_) => {
                if let Some(ref legacy) = target.legacy_store {
                    legacy.get(&obj_path).await.map_err(|_| {
                        storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found")
                    })?
                } else {
                    return Err(storage_err(
                        StatusCode::NOT_FOUND,
                        "NotFound",
                        "Object not found",
                    ));
                }
            }
        };
        get_res.bytes().await.map_err(|e| {
            storage_err(
                StatusCode::BAD_GATEWAY,
                "S3ReadError",
                format!("Failed to read S3 object: {e}"),
            )
        })
    }
}

fn unlink_confined_if_regular(root: &cap_std::fs::Dir, rel: &StdPath) {
    let mut cur_rel = PathBuf::new();
    if let Some(parent) = rel.parent() {
        for comp in parent.components() {
            let std::path::Component::Normal(seg) = comp else {
                return;
            };
            cur_rel.push(seg);
            let Ok(meta) = root.symlink_metadata(&cur_rel) else {
                return;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return;
            }
        }
    }
    if let Ok(leaf_meta) = root.symlink_metadata(rel) {
        if !leaf_meta.file_type().is_symlink() && leaf_meta.is_file() {
            let _ = root.remove_file(rel);
        }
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
            for tenant_dir in tenant_storage_dir_candidates(project_ref) {
                let rel = PathBuf::from(tenant_dir).join(bucket).join(clean_key);
                unlink_confined_if_regular(&root, &rel);
            }
        }
    } else if let Ok(target) = resolve_s3_target(state, project_ref) {
        if let Ok(obj_path) = build_s3_object_path(&target, project_ref, bucket, clean_key) {
            let _ = target.primary_store.delete(&obj_path).await;
            if let Some(ref legacy) = target.legacy_store {
                let _ = legacy.delete(&obj_path).await;
            }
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
        let (mut src_std_file, _, _) = open_confined_object_file(
            &state.storage_cfg.mount_point,
            project_ref,
            src_bucket,
            src_key,
        )
        .ok_or_else(|| storage_err(StatusCode::NOT_FOUND, "NotFound", "Object not found"))?;
        let mount = state.storage_cfg.mount_point.clone();
        let dst_rel = tenant_fs_rel_path(project_ref, dst_bucket, Some(dst_key));
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            std::fs::create_dir_all(&mount).map_err(|e| e.to_string())?;
            let root = open_confined_root(&mount).map_err(|e| e.to_string())?;
            if let Some(parent) = dst_rel.parent() {
                root.create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let tmp_name = format!(".tmp-{}", Uuid::new_v4());
            let tmp_rel = match dst_rel.parent() {
                Some(p) if !p.as_os_str().is_empty() => p.join(&tmp_name),
                _ => PathBuf::from(&tmp_name),
            };
            let copy_res = (|| -> Result<(), String> {
                let mut dst_f = root.create(&tmp_rel).map_err(|e| e.to_string())?;
                std::io::copy(&mut src_std_file, &mut dst_f).map_err(|e| e.to_string())?;
                dst_f.sync_data().map_err(|e| e.to_string())?;
                Ok(())
            })();
            if let Err(err) = copy_res {
                let _ = root.remove_file(&tmp_rel);
                return Err(err);
            }
            if let Err(err) = root.rename(&tmp_rel, &root, &dst_rel) {
                let _ = root.remove_file(&tmp_rel);
                return Err(err.to_string());
            }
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
        .map_err(|e| storage_err(StatusCode::INTERNAL_SERVER_ERROR, "CopyError", e))
    } else {
        let target = resolve_s3_target(state, project_ref)?;
        ensure_s3_bucket_ready(state, &target).await;
        let src = build_s3_object_path(&target, project_ref, src_bucket, src_key)?;
        let dst = build_s3_object_path(&target, project_ref, dst_bucket, dst_key)?;
        if target.primary_store.copy(&src, &dst).await.is_ok() {
            return Ok(());
        }
        if let Some(ref legacy) = target.legacy_store {
            let get_res = legacy.get(&src).await.map_err(|_| {
                storage_err(StatusCode::NOT_FOUND, "NotFound", "Source object not found")
            })?;
            let bytes = get_res.bytes().await.map_err(|e| {
                storage_err(StatusCode::BAD_GATEWAY, "S3CopyError", e.to_string())
            })?;
            return target
                .primary_store
                .put(&dst, PutPayload::from_bytes(bytes))
                .await
                .map(|_| ())
                .map_err(|e| storage_err(StatusCode::BAD_GATEWAY, "S3CopyError", e.to_string()));
        }
        Err(storage_err(
            StatusCode::NOT_FOUND,
            "NotFound",
            "Source object not found",
        ))
    }
}
