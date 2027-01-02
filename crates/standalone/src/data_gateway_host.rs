//! Direct Mainline `supacloud-data-gateway` + `supacloud-ai-gateway` + S3 SigV4 & PDF Host.
//!
//! Mounts genuine mainline `supacloud_data_gateway::server::DataGatewayState` and
//! `supacloud_ai_gateway::AiGatewayEngine` inside `supacloud-standalone`:
//! - Distributed Fencing Locks (`/v1/projects/{ref}/locks/{acquire,renew,release}` + `/v1/locks/*`)
//! - Durable Idempotency State Machine (`/v1/projects/{ref}/idempotency/{begin,complete,fail}` + `/v1/idempotency/*`)
//! - PostgreSQL-backed `pgredis` KV, Counters & GCRA Rate-Limiting (`/internal/v1/{cache,ratelimit,admin/*}`)
//! - SupaCloud AI Gateway (`/ai/v1/projects/{ref}/*`, `/v1/{chat/completions,responses,messages,embeddings,models}`,
//!   `/internal/v1/projects/{ref}/ai/{config,config/rollback,usage/recent}`)
//! - Unified AWS S3 SigV4 XML/REST & Multipart Object Storage (`/storage/v1/s3/*` & `/v1/storage/{ref}/s3/*`)
//!   sharing the exact same `storage.buckets`, `storage.objects`, and `.supacloud/storage/` directory
//! - Pure-Rust Hayro PDF Inspection & Page Rasterization (`/v1/storage/{ref}/transform/pdf/{meta,page/{page},pages}`)

use crate::gotrue_host::FerrisKeyRuntimeConfig;
use crate::image_transform::{inspect_pdf_document_pages, transform_image_bytes, transform_pdf_page_bytes};
use crate::project_state::{
    extract_raw_token_from_headers_or_query, resolve_standalone_credential,
    ProjectPaths, ProjectSecrets,
};
use crate::rest_plane::{
    attach_causal_lsn_headers, enforce_causal_min_lsn, with_rest_cors,
};
use crate::storage_local::LocalStorageState;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, post};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine as _;
use dashmap::DashMap;
use deadpool_postgres::Pool;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_contracts::{
    ApiPrincipalRole, DataPlaneSnapshot, OpaqueKeyDigestEntry, TenantDataPlaneProjection,
    TenantServingStatus,
};
use supacloud_data_gateway::ai_gateway::{build_ai_http_client, AiGatewayEngine};
use supacloud_data_gateway::auth_admin::AuthAdmin;
use supacloud_data_gateway::frontend_plane::FrontendReleaseServer;
use supacloud_data_gateway::function_auth::FunctionAuthPolicy;
use supacloud_data_gateway::gateway::{
    BackgroundQueuePort, DevSessionRegistry, InMemoryBackgroundQueue, SnapshotRegistry,
    TelemetryHub,
};
use supacloud_data_gateway::locks::TenantPostgresLockStore;
use supacloud_data_gateway::pgredis::{
    CustomBackendFactory, PgredisConfig, TenantBackendPort, TenantCacheRegistry,
    TenantPostgresBackend,
};
use supacloud_data_gateway::server::{build_data_gateway_router, DataGatewayState};
use supacloud_data_gateway::storage_compat::StorageCompatState;
use supacloud_data_gateway::storage_plane::StorageDataPlaneConfig;
use supacloud_data_gateway::storage_security::{
    compute_sigv4_signature, parse_sigv4_authorization, validate_bucket_name, validate_object_key,
};
use supacloud_dataplane_core::auth_kernel::is_opaque_api_key;
use supacloud_dataplane_core::storage_helpers::{
    parse_rfc9110_byte_range, ImageResizeMode, ImageTransformSpec,
};
use supacloud_fs_authority::SnapshotFileStore;
use supacloud_runtime_core::jwt::UnifiedJwtVerifier;
use supacloud_runtime_core::rate_limit::TenantGcraRateLimiter;
use supacloud_runtime_core::security::{
    constant_time_str_eq, mint_pgredis_capability, PgredisCapabilityScope,
};
use uuid::Uuid;

#[derive(Debug, Clone)]
struct S3MultipartSession {
    bucket: String,
    key: String,
    content_type: String,
    parts: BTreeMap<u32, (String, PathBuf)>,
}

pub struct StandaloneDataGatewayBridge {
    pub project_ref: String,
    pub secrets: ProjectSecrets,
    pub storage: Arc<LocalStorageState>,
    pub dg_state: Arc<DataGatewayState>,
    pub dg_router: Router,
    pub internal_token: String,
    pub pgredis_signing_secret: String,
    s3_multiparts: DashMap<String, S3MultipartSession>,
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn now_iso8601() -> String {
    jiff::Timestamp::now().to_string()
}

impl StandaloneDataGatewayBridge {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        paths: &ProjectPaths,
        secrets: &ProjectSecrets,
        pool: Pool,
        storage: Arc<LocalStorageState>,
        http: reqwest::Client,
        postrust_port: Option<u16>,
        ferriskey: Option<&FerrisKeyRuntimeConfig>,
        public_api_url: Option<&str>,
    ) -> Arc<Self> {
        let upgraded = secrets.clone().with_derived_opaque_keys();
        let (anon_jwt, service_jwt) =
            mint_project_keys_safe(&upgraded).unwrap_or_else(|| (String::new(), String::new()));

        let state_root = paths
            .data_dir
            .parent()
            .unwrap_or(&paths.project_dir)
            .to_path_buf();
        let tenants_dir = state_root.join("tenants");
        let _ = fs::create_dir_all(&tenants_dir);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tenants_dir, fs::Permissions::from_mode(0o700));
        }

        let mut aliases = vec![upgraded.project_ref.clone()];
        for alias in ["local", "default"] {
            if !aliases.iter().any(|a| a == alias) {
                aliases.push(alias.to_owned());
            }
        }

        let s3_ak = std::env::var("SUPACLOUD_S3_ACCESS_KEY_ID")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| upgraded.project_ref.clone());
        let s3_sk = std::env::var("SUPACLOUD_S3_SECRET_ACCESS_KEY")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| upgraded.secret_key.clone());

        let mut opaque_keys = vec![
            OpaqueKeyDigestEntry {
                key_id: "publishable".to_owned(),
                digest_sha256: sha256_hex(&upgraded.publishable_key),
                role: ApiPrincipalRole::Anon,
                expires_at_ms: None,
            },
            OpaqueKeyDigestEntry {
                key_id: "secret".to_owned(),
                digest_sha256: sha256_hex(&upgraded.secret_key),
                role: ApiPrincipalRole::ServiceRole,
                expires_at_ms: None,
            },
        ];
        if !anon_jwt.is_empty() {
            opaque_keys.push(OpaqueKeyDigestEntry {
                key_id: "anon_jwt".to_owned(),
                digest_sha256: sha256_hex(&anon_jwt),
                role: ApiPrincipalRole::Anon,
                expires_at_ms: None,
            });
        }
        if !service_jwt.is_empty() {
            opaque_keys.push(OpaqueKeyDigestEntry {
                key_id: "service_jwt".to_owned(),
                digest_sha256: sha256_hex(&service_jwt),
                role: ApiPrincipalRole::ServiceRole,
                expires_at_ms: None,
            });
        }

        let active_postrust_port = postrust_port.unwrap_or(0);
        let mut tenants_map = BTreeMap::new();
        for r in &aliases {
            let pgredis_env_path = tenants_dir.join(format!("{r}_pgredis.env"));
            let dsn_scheme = concat!("post", "gresql://");
            let pgredis_env = format!(
                "PGREDIS_DATABASE_URL={dsn_scheme}role_{r}:standalone@127.0.0.1:5432/supa_{r}\n"
            );
            let _ = fs::write(&pgredis_env_path, pgredis_env);

            let tenant_env_path = tenants_dir.join(format!("{r}.env"));
            let fk_env_block = match ferriskey {
                Some(fk) => format!(
                    "SUPACLOUD_AUTH_ENGINE=ferriskey\nSUPACLOUD_AUTH_RUNTIME_MODE=ferriskey\nSUPACLOUD_FERRISKEY_URL={}\nSUPACLOUD_FERRISKEY_REALM={}\nSUPACLOUD_FERRISKEY_ADMIN_REALM=master\nSUPACLOUD_FERRISKEY_ADMIN_CLIENT_ID=admin-cli\nSUPACLOUD_FERRISKEY_ADMIN_USERNAME={}\nSUPACLOUD_FERRISKEY_ADMIN_PASSWORD={}\n",
                    fk.base_url, fk.realm, fk.admin_username, fk.admin_password
                ),
                None => String::new(),
            };
            let tenant_env = format!(
                "JWT_SECRET={}\nANON_KEY={anon_jwt}\nSERVICE_ROLE_KEY={service_jwt}\nSUPABASE_ANON_KEY={anon_jwt}\nSUPABASE_SERVICE_ROLE_KEY={service_jwt}\nSUPABASE_PUBLISHABLE_KEY={}\nSUPABASE_SECRET_KEY={}\nSUPACLOUD_LEGACY_API_KEYS_ENABLED=true\nS3_ACCESS_KEY_ID={s3_ak}\nS3_SECRET_ACCESS_KEY={s3_sk}\n{fk_env_block}",
                upgraded.jwt_secret, upgraded.publishable_key, upgraded.secret_key
            );
            let _ = fs::write(&tenant_env_path, tenant_env);

            tenants_map.insert(
                r.clone(),
                TenantDataPlaneProjection {
                    project_ref: r.clone(),
                    status: TenantServingStatus::Active,
                    postrust_port: active_postrust_port,
                    rate_limit_rps: 5_000,
                    storage_max_object_bytes: storage.max_object_bytes,
                    opaque_keys: opaque_keys.clone(),
                    jwks_public_keys: Vec::new(),
                    background_routes: BTreeMap::new(),
                    active_function_release_id: None,
                    active_frontend_release_id: None,
                    ai_gateway_config: None,
                    api_hosts: Vec::new(),
                },
            );
        }

        let mut signing_key = upgraded.jwt_secret.as_bytes().to_vec();
        while signing_key.len() < 32 {
            signing_key.extend_from_slice(b"supacloud-standalone-snap-key-pad");
        }
        let mut initial_snapshot =
            DataPlaneSnapshot::unsigned(1, now_iso8601(), false, tenants_map);
        let _ = initial_snapshot.sign(&signing_key);

        let snap_store = SnapshotFileStore::new(&state_root);
        let ai_http = build_ai_http_client();
        let ai_engine = Arc::new(AiGatewayEngine::from_env_with_state_dir(
            Some(state_root.join("ai-gateway")),
            ai_http,
        ));
        let ai_gateway = Arc::clone(&ai_engine.registry);

        let snapshots = Arc::new(
            SnapshotRegistry::new(snap_store, signing_key, initial_snapshot)
                .with_tenants_dir(tenants_dir.clone())
                .with_ai_gateway_registry(Arc::clone(&ai_gateway)),
        );
        snapshots.causal_lsn().set_primary_pool(Some(pool.clone()));

        let internal_token = std::env::var("DATA_GATEWAY_INTERNAL_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("standalone-internal-{}", upgraded.secret_key));

        let mut pgredis_cfg = PgredisConfig::from_env(Some(&internal_token));
        pgredis_cfg.tenants_dir = tenants_dir.clone();
        pgredis_cfg.cross_instance_invalidation = false;
        let pgredis_signing_secret = pgredis_cfg.signing_secret.clone();

        let metrics_holder = Arc::new(
            supacloud_data_gateway::pgredis::PgredisMetricsCollector::default(),
        );
        let pool_for_factory = pool.clone();
        let metrics_for_factory = Arc::clone(&metrics_holder);
        let custom_factory: CustomBackendFactory = Arc::new(move |_ref, _db_cfg, l1_opts| {
            let backend: Arc<dyn TenantBackendPort> = TenantPostgresBackend::from_pool(
                pool_for_factory.clone(),
                l1_opts.clone(),
                Arc::clone(&metrics_for_factory),
            );
            Ok(backend)
        });

        let pgredis = Arc::new(TenantCacheRegistry::new(pgredis_cfg, Some(custom_factory)));
        let locks = Arc::new(TenantPostgresLockStore::new(Arc::clone(&pgredis)));
        let queue: Arc<dyn BackgroundQueuePort> = Arc::new(InMemoryBackgroundQueue::default());

        let mut storage_cfg = StorageDataPlaneConfig::from_env();
        storage_cfg.storage_type = "local".to_owned();
        storage_cfg.mount_point = storage.storage_root.clone();

        let loopback_scheme = concat!("ht", "tp://127.0.0.1");
        let postrust_upstream = postrust_port
            .map(|p| format!("{loopback_scheme}:{p}"))
            .unwrap_or_default();
        let auth_upstream_url = ferriskey
            .map(|fk| fk.base_url.clone())
            .unwrap_or_else(|| format!("{loopback_scheme}:9090"));
        let dg_state = Arc::new(DataGatewayState {
            snapshots,
            queue,
            telemetry: Arc::new(TelemetryHub::new(1024)),
            dev_sessions: Arc::new(DevSessionRegistry::default()),
            pgredis,
            locks,
            rate_limiter: Arc::new(TenantGcraRateLimiter::new()),
            jwt_verifier: Arc::new(UnifiedJwtVerifier::new(Some(upgraded.jwt_secret.clone()))),
            ai_gateway,
            ai_engine,
            frontend_plane: Arc::new(FrontendReleaseServer::from_env(&state_root)),
            worker_supervisor_url: format!("{loopback_scheme}:9114"),
            storage_upstream_url: String::new(),
            storage_cfg,
            auth_upstream_url,
            auth_admin: AuthAdmin::new(tenants_dir),
            rest_upstream_url: postrust_upstream.clone(),
            realtime_upstream_url: public_api_url
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.trim_end_matches('/').to_owned())
                .unwrap_or_else(|| format!("{loopback_scheme}:54321")),
            graphql_upstream_url: postrust_upstream,
            storage_compat: {
                let mut compat = StorageCompatState::new(
                    upgraded.jwt_secret.as_bytes().to_vec(),
                    storage.max_object_bytes,
                );
                compat.tus_spool_dir = storage.tus_spool_dir.clone();
                compat.set_in_process_image_transform(Arc::new(
                    |raw_bytes: &[u8], source_mime: &str, raw_query: Option<&str>| {
                        let spec = ImageTransformSpec::from_query(raw_query).unwrap_or(
                            ImageTransformSpec {
                                width: None,
                                height: None,
                                resize: ImageResizeMode::Cover,
                                quality: Some(80),
                                format: None,
                            },
                        );
                        transform_image_bytes(raw_bytes, source_mime, &spec)
                            .map(|t| (t.bytes, t.content_type))
                    },
                ));
                let now_s = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                compat.hydrate_persisted_uploads_sync(false, now_s);
                Arc::new(compat)
            },
            control_db: Some(pool),
            jwt_secret_fallback: Some(upgraded.jwt_secret.as_bytes().to_vec()),
            internal_token: Some(internal_token.clone()),
            platform_capability_secret: Some(internal_token.clone()),
            function_auth: FunctionAuthPolicy::from_env(),
            http,
            worker_supervisor_http: None,
        });

        let dg_router = build_data_gateway_router(Arc::clone(&dg_state));
        Arc::new(Self {
            project_ref: upgraded.project_ref.clone(),
            secrets: upgraded,
            storage,
            dg_state,
            dg_router,
            internal_token,
            pgredis_signing_secret,
            s3_multiparts: DashMap::new(),
        })
    }

    fn is_service_role_request(&self, headers: &HeaderMap, query: Option<&str>) -> bool {
        let raw = extract_raw_token_from_headers_or_query(headers, query);
        resolve_standalone_credential(raw.as_deref(), &self.secrets)
            .is_ok_and(|c| c.role == "service_role")
    }
}

fn mint_project_keys_safe(secrets: &ProjectSecrets) -> Option<(String, String)> {
    crate::project_state::mint_project_keys(secrets).ok()
}

fn is_rest_or_graphql_surface(path: &str) -> bool {
    path == "/rest/v1"
        || path.starts_with("/rest/v1/")
        || path == "/graphql/v1"
        || path.starts_with("/graphql/v1/")
}

async fn inject_standalone_dg_headers_middleware(
    State(bridge): State<Arc<StandaloneDataGatewayBridge>>,
    mut req: Request,
    next: axum::middleware::Next,
) -> Response {
    let orig_path = req.uri().path().to_owned();
    let is_rest_gql = is_rest_or_graphql_surface(&orig_path);

    if let Ok(hv) = HeaderValue::from_str(&bridge.project_ref) {
        req.headers_mut()
            .insert(HeaderName::from_static("x-supacloud-project-ref"), hv.clone());
        req.headers_mut()
            .insert(HeaderName::from_static("x-project-ref"), hv);
    }

    // Fail-closed credential validation, asymmetric FerrisKey OIDC JWT translation,
    // query `?apikey=` promotion, and `x-supacloud-min-lsn` causal read fencing for
    // `/rest/v1/*` and `/graphql/v1` before forwarding through `data-gateway::sdk_proxy`.
    let mut rest_observed_lsn: Option<String> = None;
    if is_rest_gql && req.method() != Method::OPTIONS {
        let had_apikey_hdr = req.headers().contains_key("apikey");
        let had_auth_hdr = req.headers().contains_key(axum::http::header::AUTHORIZATION);
        if let Some(ak) = req
            .headers()
            .get("apikey")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Err(msg) = resolve_standalone_credential(Some(ak), &bridge.secrets) {
                return with_rest_cors(
                    (
                        StatusCode::UNAUTHORIZED,
                        Json(json!({ "code": "PGRST301", "message": msg })),
                    )
                        .into_response(),
                );
            }
        }

        let q = req.uri().query().map(str::to_owned);
        let raw = extract_raw_token_from_headers_or_query(req.headers(), q.as_deref());
        let cred = match resolve_standalone_credential(raw.as_deref(), &bridge.secrets) {
            Ok(c) => c,
            Err(msg) => {
                return with_rest_cors(
                    (
                        StatusCode::UNAUTHORIZED,
                        Json(json!({ "code": "PGRST301", "message": msg })),
                    )
                        .into_response(),
                );
            }
        };

        if !had_apikey_hdr && !had_auth_hdr {
            if let Some(ref qt) = raw {
                if is_opaque_api_key(qt) {
                    if let Ok(hv) = HeaderValue::from_str(qt) {
                        req.headers_mut()
                            .insert(HeaderName::from_static("apikey"), hv);
                    }
                } else {
                    if let Ok(hv) = HeaderValue::from_str(&cred.translated_jwt) {
                        req.headers_mut()
                            .insert(HeaderName::from_static("apikey"), hv);
                    }
                    if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {}", cred.translated_jwt))
                    {
                        req.headers_mut()
                            .insert(axum::http::header::AUTHORIZATION, hv);
                    }
                }
            }
        } else if cred.apikey_kind == "oidc_jwks" {
            if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {}", cred.translated_jwt)) {
                req.headers_mut()
                    .insert(axum::http::header::AUTHORIZATION, hv);
            }
            if !had_apikey_hdr {
                if let Ok(hv) = HeaderValue::from_str(&cred.translated_jwt) {
                    req.headers_mut()
                        .insert(HeaderName::from_static("apikey"), hv);
                }
            }
        }

        rest_observed_lsn = match enforce_causal_min_lsn(&bridge.storage.pool, req.headers()).await
        {
            Ok(lsn) => lsn,
            Err(resp) => return resp,
        };
    }

    // Standard TUS 1.0.0 clients send credentials on POST /upload/resumable and resume
    // via capability URL PATCH/HEAD /upload/resumable/{upload_id} without repeating headers.
    if let Some(upload_id) = orig_path.strip_prefix("/storage/v1/upload/resumable/") {
        let uid = upload_id.trim_matches('/');
        if !uid.is_empty()
            && !req.headers().contains_key("apikey")
            && !req.headers().contains_key(axum::http::header::AUTHORIZATION)
        {
            let _ = bridge
                .dg_state
                .storage_compat
                .ensure_tus_upload_loaded(uid)
                .await;
            if let Some(meta) = bridge.dg_state.storage_compat.tus_uploads.get(uid) {
                if let Some(ref authz) = meta.authorization {
                    if let Ok(hv) = HeaderValue::from_str(authz) {
                        req.headers_mut()
                            .insert(axum::http::header::AUTHORIZATION, hv);
                    }
                }
                if let Some(ref ak) = meta.apikey {
                    if let Ok(hv) = HeaderValue::from_str(ak) {
                        req.headers_mut()
                            .insert(HeaderName::from_static("apikey"), hv);
                    }
                }
            }
        }
    }

    // Translate verified asymmetric FerrisKey OIDC tokens (ES256/RS256/EdDSA) into
    // project HS256 JWTs so data-gateway storage_engine RLS preserves `auth.uid()`.
    // Leave `/auth/v1/*` tokens untouched so FerrisKey `/userinfo`, `/logout`, and `/introspect`
    // verify genuine ES256 tokens directly.
    let is_auth_v1 = orig_path == "/auth/v1" || orig_path.starts_with("/auth/v1/");
    if !is_rest_gql && !is_auth_v1 {
        let q = req.uri().query().map(str::to_owned);
        let raw = extract_raw_token_from_headers_or_query(req.headers(), q.as_deref());
        if let Ok(cred) = resolve_standalone_credential(raw.as_deref(), &bridge.secrets) {
            if cred.apikey_kind == "oidc_jwks" {
                if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {}", cred.translated_jwt)) {
                    req.headers_mut()
                        .insert(axum::http::header::AUTHORIZATION, hv);
                }
            }
        }
    }

    if let Some(op) = orig_path.strip_prefix("/v1/storage/vector/") {
        let rewritten = match req.uri().query() {
            Some(q) if !q.is_empty() => {
                format!(
                    "/v1/projects/{}/storage/vector/{op}?{q}",
                    bridge.project_ref
                )
            }
            _ => format!("/v1/projects/{}/storage/vector/{op}", bridge.project_ref),
        };
        if let Ok(uri) = rewritten.parse::<Uri>() {
            *req.uri_mut() = uri;
        }
    } else if let Some(rest) = orig_path.strip_prefix("/v1/locks/") {
        let rewritten = match req.uri().query() {
            Some(q) if !q.is_empty() => {
                format!("/v1/projects/{}/locks/{rest}?{q}", bridge.project_ref)
            }
            _ => format!("/v1/projects/{}/locks/{rest}", bridge.project_ref),
        };
        if let Ok(uri) = rewritten.parse::<Uri>() {
            *req.uri_mut() = uri;
        }
    } else if let Some(rest) = orig_path.strip_prefix("/v1/idempotency/") {
        let rewritten = match req.uri().query() {
            Some(q) if !q.is_empty() => {
                format!("/v1/projects/{}/idempotency/{rest}?{q}", bridge.project_ref)
            }
            _ => format!("/v1/projects/{}/idempotency/{rest}", bridge.project_ref),
        };
        if let Ok(uri) = rewritten.parse::<Uri>() {
            *req.uri_mut() = uri;
        }
    }

    let path = req.uri().path().to_owned();
    let query = req.uri().query().map(str::to_owned);
    if bridge.is_service_role_request(req.headers(), query.as_deref()) {
        if (path == "/internal/v1/cache" || path == "/internal/v1/ratelimit")
            && !req.headers().contains_key("x-supacloud-capability")
        {
            let scope = if path.ends_with("/cache") {
                PgredisCapabilityScope::Cache
            } else {
                PgredisCapabilityScope::Ratelimit
            };
            let cap = mint_pgredis_capability(
                &bridge.pgredis_signing_secret,
                &bridge.project_ref,
                "standalone-service-role",
                scope,
                now_epoch_ms(),
                60_000,
            );
            if let Ok(hv) = HeaderValue::from_str(&cap) {
                req.headers_mut()
                    .insert(HeaderName::from_static("x-supacloud-capability"), hv);
            }
            if let Ok(auth_hv) = HeaderValue::from_str(&format!("Bearer {cap}")) {
                req.headers_mut()
                    .insert(axum::http::header::AUTHORIZATION, auth_hv);
            }
        } else if (path.starts_with("/internal/") || path.starts_with("/v1/platform/storage/"))
            && !req.headers().contains_key("x-supacloud-internal-auth")
        {
            if let Ok(hv) = HeaderValue::from_str(&bridge.internal_token) {
                req.headers_mut().insert(
                    HeaderName::from_static("x-supacloud-internal-auth"),
                    hv.clone(),
                );
                req.headers_mut().insert(
                    HeaderName::from_static("x-supacloud-internal-token"),
                    hv.clone(),
                );
                req.headers_mut()
                    .insert(HeaderName::from_static("x-internal-token"), hv);
            }
        }
    }

    // Strip outer Router UrlParams/MatchedPath so the inner DataGateway Router
    // extracts only its own route parameters (e.g. `Path<String>`).
    req.extensions_mut().clear();
    req.extensions_mut().insert(axum::extract::ConnectInfo(
        std::net::SocketAddr::from(([127, 0, 0, 1], 0)),
    ));
    let resp = next.run(req).await;
    if is_rest_gql {
        attach_causal_lsn_headers(with_rest_cors(resp), rest_observed_lsn.as_deref())
    } else {
        resp
    }
}

// ─── Pure-Rust PDF Transform Endpoints (`supacloud-image-core` `hayro`) ──────

#[derive(Debug, Default, Deserialize)]
struct PdfRenderQuery {
    #[serde(default)]
    dpi: Option<u32>,
    #[serde(default)]
    width: Option<u32>,
    #[serde(default)]
    height: Option<u32>,
    #[serde(default)]
    format: Option<String>,
    #[serde(default)]
    pages: Option<String>,
}

async fn handle_pdf_meta(
    State(bridge): State<Arc<StandaloneDataGatewayBridge>>,
    headers: HeaderMap,
    raw_pdf: Bytes,
) -> Response {
    let raw_tok = extract_raw_token_from_headers_or_query(&headers, None);
    if resolve_standalone_credential(raw_tok.as_deref(), &bridge.secrets).is_err() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "UNAUTHORIZED" })),
        )
            .into_response();
    }
    match inspect_pdf_document_pages(&raw_pdf) {
        Ok(pages) => (StatusCode::OK, Json(json!({ "pages": pages }))).into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "INVALID_PDF", "message": msg })),
        )
            .into_response(),
    }
}

async fn handle_pdf_single_page(
    State(bridge): State<Arc<StandaloneDataGatewayBridge>>,
    Path((_project_ref, page)): Path<(String, u32)>,
    Query(q): Query<PdfRenderQuery>,
    headers: HeaderMap,
    raw_pdf: Bytes,
) -> Response {
    let raw_tok = extract_raw_token_from_headers_or_query(&headers, None);
    if resolve_standalone_credential(raw_tok.as_deref(), &bridge.secrets).is_err() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "UNAUTHORIZED" })),
        )
            .into_response();
    }
    let spec = ImageTransformSpec {
        width: q.width,
        height: q.height,
        resize: ImageResizeMode::Contain,
        quality: Some(85),
        format: q.format,
    };
    match transform_pdf_page_bytes(&raw_pdf, page, q.dpi.unwrap_or(144), &spec) {
        Ok(rendered) => (
            StatusCode::OK,
            [("content-type", rendered.content_type)],
            rendered.bytes,
        )
            .into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "PDF_RENDER_FAILED", "message": msg })),
        )
            .into_response(),
    }
}

async fn handle_pdf_multi_pages(
    State(bridge): State<Arc<StandaloneDataGatewayBridge>>,
    Query(q): Query<PdfRenderQuery>,
    headers: HeaderMap,
    raw_pdf: Bytes,
) -> Response {
    let raw_tok = extract_raw_token_from_headers_or_query(&headers, None);
    if resolve_standalone_credential(raw_tok.as_deref(), &bridge.secrets).is_err() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "UNAUTHORIZED" })),
        )
            .into_response();
    }
    let total = match inspect_pdf_document_pages(&raw_pdf) {
        Ok(t) => t,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "INVALID_PDF", "message": msg })),
            )
                .into_response();
        }
    };
    let pages: Vec<u32> = q
        .pages
        .as_deref()
        .map(|csv| {
            csv.split(',')
                .filter_map(|p| p.trim().parse::<u32>().ok())
                .filter(|p| *p >= 1 && *p <= total)
                .take(32)
                .collect()
        })
        .filter(|v: &Vec<u32>| !v.is_empty())
        .unwrap_or_else(|| (1..=total.min(8)).collect());

    let spec = ImageTransformSpec {
        width: q.width,
        height: q.height,
        resize: ImageResizeMode::Contain,
        quality: Some(85),
        format: Some(q.format.unwrap_or_else(|| "png".to_owned())),
    };
    let mut rendered_items = Vec::with_capacity(pages.len());
    for p in pages {
        match transform_pdf_page_bytes(&raw_pdf, p, q.dpi.unwrap_or(144), &spec) {
            Ok(img) => rendered_items.push(json!({
                "page": p,
                "content_type": img.content_type,
                "data_base64": BASE64_STD.encode(&img.bytes),
            })),
            Err(msg) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "PDF_RENDER_FAILED", "message": msg })),
                )
                    .into_response();
            }
        }
    }
    (
        StatusCode::OK,
        Json(json!({ "total_pages": total, "pages": rendered_items })),
    )
        .into_response()
}

// ─── Unified AWS S3 SigV4 XML/REST & Multipart Object Storage Plane ──────────

fn s3_xml_error(status: StatusCode, code: &str, message: &str) -> Response {
    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>{code}</Code><Message>{}</Message></Error>",
        xml_escape(message)
    );
    (status, [("content-type", "application/xml")], xml).into_response()
}

fn xml_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn s3_uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        let unreserved =
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') || (!encode_slash && b == b'/');
        if unreserved {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn canonicalize_sigv4_query(raw_query: Option<&str>) -> String {
    let Some(q) = raw_query.filter(|s| !s.is_empty()) else {
        return String::new();
    };
    let mut pairs: Vec<(String, String)> = url::form_urlencoded::parse(q.as_bytes())
        .map(|(k, v)| (s3_uri_encode(&k, true), s3_uri_encode(&v, true)))
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

fn resolve_s3_secret_for_access_key(
    bridge: &StandaloneDataGatewayBridge,
    access_key_id: &str,
) -> Option<String> {
    if let (Ok(env_ak), Ok(env_sk)) = (
        std::env::var("SUPACLOUD_S3_ACCESS_KEY_ID"),
        std::env::var("SUPACLOUD_S3_SECRET_ACCESS_KEY"),
    ) {
        if !env_ak.trim().is_empty()
            && !env_sk.trim().is_empty()
            && constant_time_str_eq(env_ak.trim(), access_key_id)
        {
            return Some(env_sk.trim().to_owned());
        }
    }
    for candidate_ak in [
        bridge.project_ref.as_str(),
        "local",
        "default",
        bridge.secrets.publishable_key.as_str(),
    ] {
        if constant_time_str_eq(candidate_ak, access_key_id) {
            return Some(bridge.secrets.secret_key.clone());
        }
    }
    None
}

async fn authenticate_s3_request(
    bridge: &StandaloneDataGatewayBridge,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    body_bytes: &[u8],
) -> Result<(), Response> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();

    if auth.starts_with("AWS4-HMAC-SHA256") {
        let parsed = parse_sigv4_authorization(auth).map_err(|e| {
            s3_xml_error(StatusCode::FORBIDDEN, "AccessDenied", &e.message)
        })?;
        if parsed.service != "s3" {
            return Err(s3_xml_error(
                StatusCode::FORBIDDEN,
                "AccessDenied",
                "SigV4 service must be s3",
            ));
        }
        let Some(secret_key) = resolve_s3_secret_for_access_key(bridge, &parsed.access_key_id)
        else {
            return Err(s3_xml_error(
                StatusCode::FORBIDDEN,
                "InvalidAccessKeyId",
                "The AWS Access Key Id you provided does not exist in our records.",
            ));
        };
        let amz_date = headers
            .get("x-amz-date")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|v| v.starts_with(&parsed.date))
            .ok_or_else(|| {
                s3_xml_error(
                    StatusCode::FORBIDDEN,
                    "AccessDenied",
                    "Missing or mismatched x-amz-date header",
                )
            })?;

        let declared_sha = headers
            .get("x-amz-content-sha256")
            .and_then(|v| v.to_str().ok())
            .map(str::trim);
        let payload_hash = if declared_sha == Some("UNSIGNED-PAYLOAD") {
            "UNSIGNED-PAYLOAD".to_owned()
        } else {
            let computed = hex::encode(Sha256::digest(body_bytes));
            if let Some(exp) = declared_sha {
                if !exp.eq_ignore_ascii_case(&computed) {
                    return Err(s3_xml_error(
                        StatusCode::BAD_REQUEST,
                        "XAmzContentSHA256Mismatch",
                        "The provided x-amz-content-sha256 header does not match payload digest.",
                    ));
                }
            }
            computed
        };

        let mut canonical_headers = String::new();
        for hname in &parsed.signed_headers {
            let val = headers
                .get(hname.as_str())
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| {
                    s3_xml_error(
                        StatusCode::FORBIDDEN,
                        "AccessDenied",
                        &format!("Missing signed header {hname}"),
                    )
                })?;
            let collapsed = val.split_whitespace().collect::<Vec<_>>().join(" ");
            canonical_headers.push_str(hname);
            canonical_headers.push(':');
            canonical_headers.push_str(&collapsed);
            canonical_headers.push('\n');
        }
        let signed_headers_line = parsed.signed_headers.join(";");
        let canonical_uri = s3_uri_encode(uri.path(), false);
        let canonical_query = canonicalize_sigv4_query(uri.query());
        let canonical_req = format!(
            "{}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers_line}\n{payload_hash}",
            method.as_str()
        );
        let cr_hash = hex::encode(Sha256::digest(canonical_req.as_bytes()));
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{}/{}/s3/aws4_request\n{cr_hash}",
            parsed.date, parsed.region
        );
        let expected_sig = compute_sigv4_signature(
            &secret_key,
            &parsed.date,
            &parsed.region,
            "s3",
            &string_to_sign,
        );
        if !constant_time_str_eq(&expected_sig, &parsed.signature) {
            return Err(s3_xml_error(
                StatusCode::FORBIDDEN,
                "SignatureDoesNotMatch",
                "The request signature we calculated does not match the signature you provided.",
            ));
        }
        return Ok(());
    }

    let raw_tok = extract_raw_token_from_headers_or_query(headers, uri.query());
    match resolve_standalone_credential(raw_tok.as_deref(), &bridge.secrets) {
        Ok(cred) if cred.role == "service_role" => Ok(()),
        _ => Err(s3_xml_error(
            StatusCode::FORBIDDEN,
            "AccessDenied",
            "S3 endpoint requires AWS4-HMAC-SHA256 signature or service_role credential",
        )),
    }
}

async fn handle_s3_root(
    State(bridge): State<Arc<StandaloneDataGatewayBridge>>,
    req: Request,
) -> Response {
    dispatch_s3_operation(bridge, String::new(), req).await
}

async fn handle_s3_subpath(
    State(bridge): State<Arc<StandaloneDataGatewayBridge>>,
    Path(rest): Path<String>,
    req: Request,
) -> Response {
    dispatch_s3_operation(bridge, rest, req).await
}

async fn handle_project_s3_subpath(
    State(bridge): State<Arc<StandaloneDataGatewayBridge>>,
    Path((_project_ref, rest)): Path<(String, String)>,
    req: Request,
) -> Response {
    if rest.trim() == "credentials" {
        return Json(json!({
            "project_ref": bridge.project_ref,
            "region": "local",
            "storage_type": "local",
            "access_key_id": bridge.project_ref,
        }))
        .into_response();
    }
    dispatch_s3_operation(bridge, rest, req).await
}

fn s3_tenant_bucket_dir(storage_root: &std::path::Path, project_ref: &str, bucket: &str) -> PathBuf {
    storage_root
        .join(format!("supacloud-{}", project_ref.replace('_', "-")))
        .join(bucket)
}

async fn persist_s3_object(
    project_ref: &str,
    storage: &LocalStorageState,
    conn: &tokio_postgres::Client,
    bucket: &str,
    key: &str,
    content_type: &str,
    bytes: &[u8],
) -> Result<String, Response> {
    let bucket_exists = conn
        .query_opt("SELECT 1 FROM storage.buckets WHERE id = $1", &[&bucket])
        .await
        .ok()
        .flatten()
        .is_some();
    if !bucket_exists {
        return Err(s3_xml_error(
            StatusCode::NOT_FOUND,
            "NoSuchBucket",
            "The specified bucket does not exist",
        ));
    }

    let target_file = s3_tenant_bucket_dir(&storage.storage_root, project_ref, bucket).join(key);
    if let Some(parent) = target_file.parent() {
        if fs::create_dir_all(parent).is_err() {
            return Err(s3_xml_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "InternalError",
                "Failed to create bucket directory",
            ));
        }
    }
    if fs::write(&target_file, bytes).is_err() {
        return Err(s3_xml_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "InternalError",
            "Failed to write object bytes",
        ));
    }
    let etag_hex = hex::encode(Sha256::digest(bytes));
    let meta = json!({
        "size": bytes.len(),
        "mimetype": content_type,
        "eTag": format!("\"{etag_hex}\""),
        "cacheControl": "max-age=3600",
    });
    let _ = conn
        .execute(
            "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2",
            &[&bucket, &key],
        )
        .await;
    if let Err(e) = conn
        .execute(
            "INSERT INTO storage.objects (bucket_id, name, metadata, version)
             VALUES ($1, $2, $3, $4)",
            &[&bucket, &key, &meta, &Uuid::new_v4().to_string()],
        )
        .await
    {
        return Err(s3_xml_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "InternalError",
            &e.to_string(),
        ));
    }
    Ok(format!("\"{etag_hex}\""))
}

async fn dispatch_s3_operation(
    bridge: Arc<StandaloneDataGatewayBridge>,
    rest: String,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    let max_cap = (bridge.storage.max_object_bytes.min(128 * 1024 * 1024)) as usize;
    let Ok(body_bytes) = axum::body::to_bytes(body, max_cap).await else {
        return s3_xml_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "EntityTooLarge",
            "Your proposed upload exceeds the maximum allowed size",
        );
    };

    if let Err(resp) = authenticate_s3_request(
        &bridge,
        &parts.method,
        &parts.uri,
        &parts.headers,
        &body_bytes,
    )
    .await
    {
        return resp;
    }

    let query_map: HashMap<String, String> = parts
        .uri
        .query()
        .map(|q| url::form_urlencoded::parse(q.as_bytes()).into_owned().collect())
        .unwrap_or_default();

    let Ok(conn) = bridge.storage.pool.get().await else {
        return s3_xml_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "ServiceUnavailable",
            "Database unavailable",
        );
    };

    let trimmed = rest.trim_matches('/');
    if trimmed.is_empty() {
        if parts.method == Method::GET {
            let rows = conn
                .query(
                    "SELECT id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')
                     FROM storage.buckets ORDER BY id ASC",
                    &[],
                )
                .await
                .unwrap_or_default();
            let mut buckets_xml = String::new();
            for row in rows {
                let id: String = row.get(0);
                let created: String = row.get(1);
                buckets_xml.push_str(&format!(
                    "<Bucket><Name>{}</Name><CreationDate>{created}</CreationDate></Bucket>",
                    xml_escape(&id)
                ));
            }
            let xml = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListAllMyBucketsResult><Buckets>{buckets_xml}</Buckets></ListAllMyBucketsResult>"
            );
            return (StatusCode::OK, [("content-type", "application/xml")], xml).into_response();
        }
        return s3_xml_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "MethodNotAllowed",
            "Unsupported root S3 method",
        );
    }

    let (bucket, key_opt) = match trimmed.split_once('/') {
        Some((b, k)) if !k.is_empty() => (b, Some(k)),
        Some((b, _)) => (b, None),
        None => (trimmed, None),
    };
    if let Err(e) = validate_bucket_name(bucket) {
        return s3_xml_error(StatusCode::BAD_REQUEST, "InvalidBucketName", &e.message);
    }

    // Bucket-level operations
    let Some(object_key) = key_opt else {
        return match parts.method {
            Method::PUT => {
                let _ = fs::create_dir_all(s3_tenant_bucket_dir(&bridge.storage.storage_root, &bridge.project_ref, bucket));
                let _ = conn
                    .execute(
                        "INSERT INTO storage.buckets (id, name, public) VALUES ($1, $1, false) ON CONFLICT (id) DO NOTHING",
                        &[&bucket],
                    )
                    .await;
                (StatusCode::OK, [("location", format!("/{bucket}"))], Bytes::new()).into_response()
            }
            Method::HEAD => {
                let exists = conn
                    .query_opt("SELECT 1 FROM storage.buckets WHERE id = $1", &[&bucket])
                    .await
                    .ok()
                    .flatten()
                    .is_some();
                if exists {
                    StatusCode::OK.into_response()
                } else {
                    s3_xml_error(StatusCode::NOT_FOUND, "NoSuchBucket", "Bucket not found")
                }
            }
            Method::DELETE => {
                let _ = conn
                    .execute("DELETE FROM storage.buckets WHERE id = $1", &[&bucket])
                    .await;
                StatusCode::NO_CONTENT.into_response()
            }
            Method::GET => {
                let prefix = query_map.get("prefix").cloned().unwrap_or_default();
                let like_pat = format!("{prefix}%");
                let rows = conn
                    .query(
                        "SELECT name,
                                COALESCE((metadata->>'size')::bigint, 0),
                                COALESCE(metadata->>'eTag', '\"\"'),
                                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')
                         FROM storage.objects
                         WHERE bucket_id = $1 AND name LIKE $2
                         ORDER BY name ASC
                         LIMIT 1000",
                        &[&bucket, &like_pat],
                    )
                    .await
                    .unwrap_or_default();
                let mut contents = String::new();
                for r in &rows {
                    let k: String = r.get(0);
                    let sz: i64 = r.get(1);
                    let etag: String = r.get(2);
                    let mtime: String = r.get(3);
                    contents.push_str(&format!(
                        "<Contents><Key>{}</Key><LastModified>{mtime}</LastModified><ETag>{}</ETag><Size>{sz}</Size><StorageClass>STANDARD</StorageClass></Contents>",
                        xml_escape(&k),
                        xml_escape(&etag)
                    ));
                }
                let xml = format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListBucketResult><Name>{}</Name><Prefix>{}</Prefix><KeyCount>{}</KeyCount><IsTruncated>false</IsTruncated>{contents}</ListBucketResult>",
                    xml_escape(bucket),
                    xml_escape(&prefix),
                    rows.len()
                );
                (StatusCode::OK, [("content-type", "application/xml")], xml).into_response()
            }
            _ => s3_xml_error(
                StatusCode::METHOD_NOT_ALLOWED,
                "MethodNotAllowed",
                "Unsupported bucket method",
            ),
        };
    };

    if let Err(e) = validate_object_key(object_key) {
        return s3_xml_error(StatusCode::BAD_REQUEST, "InvalidKey", &e.message);
    }

    // S3 Multipart Upload initiation (`POST /{bucket}/{key}?uploads`)
    if parts.method == Method::POST && query_map.contains_key("uploads") {
        let upload_id = Uuid::new_v4().simple().to_string();
        let ct = parts
            .headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_owned();
        bridge.s3_multiparts.insert(
            upload_id.clone(),
            S3MultipartSession {
                bucket: bucket.to_owned(),
                key: object_key.to_owned(),
                content_type: ct,
                parts: BTreeMap::new(),
            },
        );
        let xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><InitiateMultipartUploadResult><Bucket>{}</Bucket><Key>{}</Key><UploadId>{upload_id}</UploadId></InitiateMultipartUploadResult>",
            xml_escape(bucket),
            xml_escape(object_key)
        );
        return (StatusCode::OK, [("content-type", "application/xml")], xml).into_response();
    }

    // S3 Multipart `UploadPart` (`PUT /{bucket}/{key}?partNumber=N&uploadId=ID`)
    if parts.method == Method::PUT {
        if let (Some(uid), Some(pn_str)) =
            (query_map.get("uploadId"), query_map.get("partNumber"))
        {
            let Ok(part_num) = pn_str.parse::<u32>() else {
                return s3_xml_error(StatusCode::BAD_REQUEST, "InvalidArgument", "Invalid partNumber");
            };
            let Some(mut sess) = bridge.s3_multiparts.get_mut(uid) else {
                return s3_xml_error(StatusCode::NOT_FOUND, "NoSuchUpload", "Multipart upload not found");
            };
            let spool_dir = bridge.storage.tus_spool_dir.join("s3-mp").join(uid);
            let _ = fs::create_dir_all(&spool_dir);
            let part_path = spool_dir.join(format!("part-{part_num:05}.bin"));
            if fs::write(&part_path, &body_bytes).is_err() {
                return s3_xml_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "InternalError",
                    "Failed to spool multipart chunk",
                );
            }
            let etag = format!("\"{}\"", hex::encode(Sha256::digest(&body_bytes)));
            sess.parts.insert(part_num, (etag.clone(), part_path));
            return (StatusCode::OK, [("etag", etag)], Bytes::new()).into_response();
        }
    }

    // S3 Multipart `CompleteMultipartUpload` (`POST /{bucket}/{key}?uploadId=ID`)
    if parts.method == Method::POST {
        if let Some(uid) = query_map.get("uploadId") {
            let Some((_, sess)) = bridge.s3_multiparts.remove(uid) else {
                return s3_xml_error(StatusCode::NOT_FOUND, "NoSuchUpload", "Multipart upload not found");
            };
            let mut combined = Vec::new();
            for (_etag, ppath) in sess.parts.values() {
                if let Ok(chunk) = fs::read(ppath) {
                    combined.extend_from_slice(&chunk);
                }
            }
            let _ = fs::remove_dir_all(bridge.storage.tus_spool_dir.join("s3-mp").join(uid));
            let etag = match persist_s3_object(
                &bridge.project_ref,
                &bridge.storage,
                &conn,
                &sess.bucket,
                &sess.key,
                &sess.content_type,
                &combined,
            )
            .await
            {
                Ok(e) => e,
                Err(resp) => return resp,
            };
            let xml = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?><CompleteMultipartUploadResult><Bucket>{}</Bucket><Key>{}</Key><ETag>{}</ETag></CompleteMultipartUploadResult>",
                xml_escape(&sess.bucket),
                xml_escape(&sess.key),
                xml_escape(&etag)
            );
            return (StatusCode::OK, [("content-type", "application/xml")], xml).into_response();
        }
    }

    // S3 Multipart `AbortMultipartUpload` (`DELETE /{bucket}/{key}?uploadId=ID`)
    if parts.method == Method::DELETE {
        if let Some(uid) = query_map.get("uploadId") {
            bridge.s3_multiparts.remove(uid);
            let _ = fs::remove_dir_all(bridge.storage.tus_spool_dir.join("s3-mp").join(uid));
            return StatusCode::NO_CONTENT.into_response();
        }
    }

    match parts.method {
        Method::PUT => {
            let ct = parts
                .headers
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream");
            match persist_s3_object(&bridge.project_ref, &bridge.storage, &conn, bucket, object_key, ct, &body_bytes)
                .await
            {
                Ok(etag) => (StatusCode::OK, [("etag", etag)], Bytes::new()).into_response(),
                Err(resp) => resp,
            }
        }
        Method::GET | Method::HEAD => {
            let row = conn
                .query_opt(
                    "SELECT COALESCE(metadata->>'mimetype', 'application/octet-stream'),
                            COALESCE(metadata->>'eTag', '')
                     FROM storage.objects
                     WHERE bucket_id = $1 AND name = $2",
                    &[&bucket, &object_key],
                )
                .await
                .ok()
                .flatten();
            let Some(row) = row else {
                return s3_xml_error(StatusCode::NOT_FOUND, "NoSuchKey", "The specified key does not exist.");
            };
            let mime: String = row.get(0);
            let etag: String = row.get(1);
            let file_path = s3_tenant_bucket_dir(&bridge.storage.storage_root, &bridge.project_ref, bucket).join(object_key);
            let Ok(bytes) = fs::read(&file_path) else {
                return s3_xml_error(StatusCode::NOT_FOUND, "NoSuchKey", "Physical object missing.");
            };
            let total = bytes.len() as u64;
            if parts.method == Method::HEAD {
                return (
                    StatusCode::OK,
                    [
                        ("content-type", mime),
                        ("content-length", total.to_string()),
                        ("etag", etag),
                        ("accept-ranges", "bytes".to_owned()),
                    ],
                    Bytes::new(),
                )
                    .into_response();
            }
            if let Some(range_hdr) = parts.headers.get("range").and_then(|v| v.to_str().ok()) {
                if let Some((start, end)) = parse_rfc9110_byte_range(range_hdr, total) {
                    let slice = bytes[start as usize..=end as usize].to_vec();
                    return (
                        StatusCode::PARTIAL_CONTENT,
                        [
                            ("content-type", mime),
                            ("content-length", slice.len().to_string()),
                            ("content-range", format!("bytes {start}-{end}/{total}")),
                            ("etag", etag),
                        ],
                        slice,
                    )
                        .into_response();
                }
            }
            (
                StatusCode::OK,
                [
                    ("content-type", mime),
                    ("content-length", total.to_string()),
                    ("etag", etag),
                    ("accept-ranges", "bytes".to_owned()),
                ],
                bytes,
            )
                .into_response()
        }
        Method::DELETE => {
            let _ = conn
                .execute(
                    "DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2",
                    &[&bucket, &object_key],
                )
                .await;
            let _ = fs::remove_file(s3_tenant_bucket_dir(&bridge.storage.storage_root, &bridge.project_ref, bucket).join(object_key));
            StatusCode::NO_CONTENT.into_response()
        }
        _ => s3_xml_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "MethodNotAllowed",
            "Unsupported S3 object method",
        ),
    }
}

pub fn build_standalone_data_gateway_router(
    bridge: Arc<StandaloneDataGatewayBridge>,
) -> Router {
    let dg_svc = bridge
        .dg_router
        .clone()
        .into_service::<axum::body::Body>();

    let dg_forwarded = Router::new()
        .route_service("/auth/v1", dg_svc.clone())
        .route_service("/auth/v1/", dg_svc.clone())
        .route_service("/auth/v1/{*rest}", dg_svc.clone())
        .route_service("/rest/v1", dg_svc.clone())
        .route_service("/rest/v1/", dg_svc.clone())
        .route_service("/rest/v1/{*rest}", dg_svc.clone())
        .route_service("/graphql/v1", dg_svc.clone())
        .route_service("/graphql/v1/", dg_svc.clone())
        .route_service("/graphql/v1/{*rest}", dg_svc.clone())
        .route_service("/v1/locks/{action}", dg_svc.clone())
        .route_service("/v1/idempotency/{action}", dg_svc.clone())
        .route_service("/v1/projects/{project_ref}/locks/{action}", dg_svc.clone())
        .route_service("/v1/projects/{project_ref}/idempotency/{action}", dg_svc.clone())
        .route_service("/internal/v1/cache", dg_svc.clone())
        .route_service("/internal/v1/ratelimit", dg_svc.clone())
        .route_service("/internal/v1/admin/{*rest}", dg_svc.clone())
        .route_service("/internal/v1/projects/{project_ref}/ai/{*rest}", dg_svc.clone())
        .route_service("/ai/v1/projects/{project_ref}/{*rest}", dg_svc.clone())
        .route_service("/v1/chat/completions", dg_svc.clone())
        .route_service("/v1/responses", dg_svc.clone())
        .route_service("/v1/messages", dg_svc.clone())
        .route_service("/v1/embeddings", dg_svc.clone())
        .route_service("/v1/models", dg_svc.clone())
        .route_service("/storage/v1", dg_svc.clone())
        .route_service("/storage/v1/", dg_svc.clone())
        .route_service("/storage/v1/{*rest}", dg_svc.clone())
        .route_service("/v1/projects/{project_ref}/storage/{*rest}", dg_svc.clone())
        .route_service("/v1/storage/{project_ref}/vector/{operation}", dg_svc.clone())
        .route_service("/v1/storage/vector/{operation}", dg_svc.clone())
        .route_service("/v1/platform/storage/{*rest}", dg_svc.clone())
        .route_service("/internal/v1/storage/security/{*rest}", dg_svc.clone())
        .route_service("/internal/v1/tabular/{*rest}", dg_svc)
        .layer(axum::middleware::from_fn_with_state(
            Arc::clone(&bridge),
            inject_standalone_dg_headers_middleware,
        ));

    Router::new()
        .route(
            "/v1/storage/{project_ref}/transform/pdf/meta",
            post(handle_pdf_meta).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route(
            "/v1/storage/{project_ref}/transform/pdf/page/{page}",
            post(handle_pdf_single_page).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route(
            "/v1/storage/{project_ref}/transform/pdf/pages",
            post(handle_pdf_multi_pages).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/pdf/meta",
            post(handle_pdf_meta).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/pdf/page/{page}",
            post(handle_pdf_single_page).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route(
            "/v1/projects/{project_ref}/storage/transform/pdf/pages",
            post(handle_pdf_multi_pages).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route(
            "/storage/v1/s3",
            any(handle_s3_root).layer(DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route(
            "/storage/v1/s3/",
            any(handle_s3_root).layer(DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route(
            "/storage/v1/s3/{*rest}",
            any(handle_s3_subpath).layer(DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route(
            "/v1/storage/{project_ref}/s3/{*rest}",
            any(handle_project_s3_subpath).layer(DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .with_state(Arc::clone(&bridge))
        .merge(dg_forwarded)
}
