//! Autonomous truth-source reader (PostgreSQL `projects`, `FrontendAuthorityStore`,
//! `ApplicationActiveStorage`, and `manual-certs`) plus serialized hot-reload and
//! durable persistence reconciler with PostgreSQL `LISTEN/NOTIFY` self-healing.

use crate::compiler::compile_world_to_pingap;
use crate::providers::validate_and_apply_config;
use crate::state_store::{
    StagedApplicationState, StoredManualCertMeta, persist_canonical_pingap_toml,
    read_operator_overrides, read_staged_applications, write_operator_overrides,
    write_staged_applications,
};
use crate::world::{
    ApplicationActivationSpec, ApplicationTargetRouteSpec, CustomGatewayRouteSpec,
    DeliveryOptimizationSpec, ExternalAuthSpec, FrontendCacheRuleSpec, FrontendSiteSpec,
    GatewayEnvironmentSpec, GatewayWorldState, ManualCertificateSpec, RateLimitWindowSpec,
    SecurityRateLimitsSpec, StreamingRouteSpec, TenantProjectSpec, normalize_host,
};
use pingap_certificate::validate_servers_tls_for_backend;
use pingap_config::{ConfigManager, PingapConfig, PingapTomlConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use supacloud_fs_authority::FrontendAuthorityStore;
use tokio::sync::Mutex;
use tracing::{debug, info, warn};

pub const GATEWAY_SYNC_PG_CHANNEL: &str = "supacloud_gateway_sync";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApplicationRemoveSpec {
    pub project_ref: String,
    pub application_id: String,
    pub environment_id: String,
    pub activation_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ReconcileRequest {
    pub project_ref: Option<String>,
    pub studio_domain: Option<String>,
    pub studio_port: Option<u16>,
    pub clean: Option<bool>,
    pub application_upsert: Option<Value>,
    pub application_remove: Option<ApplicationRemoveSpec>,
    pub world_override: Option<GatewayWorldState>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReconcileReceipt {
    pub ok: bool,
    pub config_hash: String,
    pub tenants: usize,
    pub frontends: usize,
    pub applications: usize,
    pub certificates: usize,
}

#[derive(Debug, Clone)]
pub struct ReconcileError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

pub struct EdgeReconcileCoordinator {
    lock: Mutex<()>,
    config_manager: Arc<ConfigManager>,
    conf_path: PathBuf,
    state_dir: PathBuf,
    frontends_dir: PathBuf,
    applications_dir: PathBuf,
    tenants_dir: PathBuf,
    database_url: Option<String>,
}

impl EdgeReconcileCoordinator {
    pub fn from_env(config_manager: Arc<ConfigManager>, conf_path: PathBuf) -> Self {
        let state_dir = PathBuf::from(
            std::env::var("SUPACLOUD_GATEWAY_STATE_DIR")
                .unwrap_or_else(|_| "/var/lib/supacloud/pingap".to_owned()),
        );
        let frontends_dir = PathBuf::from(
            std::env::var("SUPACLOUD_FRONTEND_DIR")
                .or_else(|_| std::env::var("FRONTEND_SITES_ROOT"))
                .unwrap_or_else(|_| "/var/supacloud/frontends".to_owned()),
        );
        let applications_dir = PathBuf::from(
            std::env::var("SUPACLOUD_APPLICATION_STATE_DIR")
                .unwrap_or_else(|_| "/var/supacloud/application-state".to_owned()),
        );
        let tenants_dir = PathBuf::from(
            std::env::var("TENANT_CONFIG_DIR")
                .or_else(|_| std::env::var("SUPACLOUD_TENANTS_DIR"))
                .unwrap_or_else(|_| "/etc/supabase/tenants".to_owned()),
        );
        let database_url = std::env::var("DATABASE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty());

        Self {
            lock: Mutex::new(()),
            config_manager,
            conf_path,
            state_dir,
            frontends_dir,
            applications_dir,
            tenants_dir,
            database_url,
        }
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    pub fn conf_path(&self) -> &Path {
        &self.conf_path
    }

    pub fn database_url(&self) -> Option<&str> {
        self.database_url.as_deref()
    }

    pub async fn read_project_config_json(
        &self,
        project_ref: &str,
    ) -> Result<Option<serde_json::Value>, String> {
        let Some(ref dsn) = self.database_url else {
            return Err("DATABASE_URL is not configured on supacloud-edge-gateway".to_owned());
        };
        let (client, connection) = tokio_postgres::connect(dsn, tokio_postgres::NoTls)
            .await
            .map_err(|e| format!("postgres connect failed: {e}"))?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        let row = client
            .query_opt(
                "SELECT COALESCE(config, '{}'::jsonb)::text FROM projects WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref],
            )
            .await
            .map_err(|e| format!("postgres read project config failed: {e}"))?;
        match row {
            None => Ok(None),
            Some(r) => {
                let raw: String = r.get(0);
                let val: serde_json::Value = serde_json::from_str(&raw)
                    .unwrap_or_else(|_| serde_json::Value::Object(serde_json::Map::new()));
                Ok(Some(val))
            }
        }
    }

    pub async fn write_project_config_json(
        &self,
        project_ref: &str,
        config_val: &serde_json::Value,
    ) -> Result<bool, String> {
        let Some(ref dsn) = self.database_url else {
            return Err("DATABASE_URL is not configured on supacloud-edge-gateway".to_owned());
        };
        let serialized = serde_json::to_string(config_val)
            .map_err(|e| format!("serialize project config failed: {e}"))?;
        let (client, connection) = tokio_postgres::connect(dsn, tokio_postgres::NoTls)
            .await
            .map_err(|e| format!("postgres connect failed: {e}"))?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        let updated = client
            .execute(
                "UPDATE projects SET config = $2::text::jsonb, updated_at = NOW() WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref, &serialized],
            )
            .await
            .map_err(|e| format!("postgres write project config failed: {e}"))?;
        Ok(updated > 0)
    }

    pub fn load_durable_running_config(&self) -> Result<PingapConfig, String> {
        let raw = std::fs::read_to_string(&self.conf_path)
            .map_err(|e| format!("failed to read durable '{}': {e}", self.conf_path.display()))?;
        let doc = PingapTomlConfig::from_toml(&raw)
            .map_err(|e| format!("durable Pingap TOML parse failed: {e}"))?;
        doc.to_running_config(pingap_config::MissingReference::Keep)
            .map_err(|e| format!("durable Pingap config invalid: {e}"))
    }

    pub async fn reconcile(
        &self,
        req: ReconcileRequest,
    ) -> Result<ReconcileReceipt, ReconcileError> {
        let _serial = self.lock.lock().await;

        if req.studio_domain.is_some() || req.studio_port.is_some() {
            let mut ov = read_operator_overrides(&self.state_dir);
            if let Some(d) = req.studio_domain {
                ov.studio_domain = Some(d).filter(|s| !s.trim().is_empty());
            }
            if let Some(p) = req.studio_port {
                ov.studio_port = Some(p);
            }
            write_operator_overrides(&self.state_dir, &ov).map_err(|msg| ReconcileError {
                status: 503,
                code: "GATEWAY_DURABILITY_UNKNOWN",
                message: msg,
            })?;
        }

        if req.clean == Some(true) {
            let _ = write_staged_applications(&self.state_dir, &BTreeMap::new());
        }
        if let Some(ref upsert_val) = req.application_upsert {
            let spec = parse_application_active_json(upsert_val)
                .or_else(|| {
                    serde_json::from_value::<ApplicationActivationSpec>(upsert_val.clone()).ok()
                })
                .ok_or_else(|| ReconcileError {
                    status: 400,
                    code: "APPLICATION_PAYLOAD_INVALID",
                    message: "invalid application_upsert payload".to_owned(),
                })?;
            let key = format!(
                "{}/{}/{}",
                spec.project_ref, spec.application_id, spec.environment_id
            );
            let mut staged = read_staged_applications(&self.state_dir);
            staged.insert(key, StagedApplicationState::Routed { spec });
            write_staged_applications(&self.state_dir, &staged).map_err(|msg| ReconcileError {
                status: 503,
                code: "GATEWAY_DURABILITY_UNKNOWN",
                message: msg,
            })?;
        }
        if let Some(rem) = req.application_remove {
            let key = format!(
                "{}/{}/{}",
                rem.project_ref, rem.application_id, rem.environment_id
            );
            let mut staged = read_staged_applications(&self.state_dir);
            staged.insert(
                key,
                StagedApplicationState::Unrouted {
                    activation_id: rem.activation_id,
                },
            );
            write_staged_applications(&self.state_dir, &staged).map_err(|msg| ReconcileError {
                status: 503,
                code: "GATEWAY_DURABILITY_UNKNOWN",
                message: msg,
            })?;
        }

        let world = match req.world_override {
            Some(w) => w,
            None => self.collect_world().await?,
        };

        let tenants = world.projects.len();
        let frontends = world.frontends.len();
        let applications = world.applications.len();
        let certificates = world.certificates.len();

        let compiled = compile_world_to_pingap(&world).map_err(|msg| {
            let is_conflict = msg.contains("CONFLICT");
            ReconcileError {
                status: if is_conflict { 409 } else { 400 },
                code: if is_conflict {
                    "GATEWAY_INVARIANT_CONFLICT"
                } else {
                    "GATEWAY_COMPILE_INVALID"
                },
                message: msg,
            }
        })?;

        validate_servers_tls_for_backend(&compiled.servers).map_err(|e| ReconcileError {
            status: 400,
            code: "GATEWAY_TLS_CONFIG_INVALID",
            message: format!("TLS backend validation failed: {e}"),
        })?;

        let toml_doc =
            PingapTomlConfig::from_pingap_config(&compiled).map_err(|e| ReconcileError {
                status: 500,
                code: "GATEWAY_TOML_SERIALIZE_FAILED",
                message: e.to_string(),
            })?;
        let toml_text = toml_doc.to_toml().map_err(|e| ReconcileError {
            status: 500,
            code: "GATEWAY_TOML_SERIALIZE_FAILED",
            message: e.to_string(),
        })?;

        let _cm_guard = self.config_manager.lock_current_config().await;
        let previous = self.config_manager.get_current_config();
        let config_hash =
            validate_and_apply_config(&self.config_manager, &compiled).map_err(|msg| {
                ReconcileError {
                    status: 400,
                    code: "GATEWAY_APPLY_REJECTED",
                    message: msg,
                }
            })?;

        if let Err(err) = persist_canonical_pingap_toml(&self.conf_path, &toml_text, true) {
            let _ = validate_and_apply_config(&self.config_manager, &previous);
            return Err(ReconcileError {
                status: 503,
                code: "GATEWAY_DURABILITY_UNKNOWN",
                message: err,
            });
        }
        let _ = self.config_manager.save_all(&toml_doc).await;

        Ok(ReconcileReceipt {
            ok: true,
            config_hash,
            tenants,
            frontends,
            applications,
            certificates,
        })
    }

    async fn collect_world(&self) -> Result<GatewayWorldState, ReconcileError> {
        let mut env = load_gateway_environment_from_env();
        let overrides = read_operator_overrides(&self.state_dir);
        if overrides.studio_domain.is_some() {
            env.studio_domain = overrides.studio_domain;
        }
        if overrides.studio_port.is_some() {
            env.studio_port = overrides.studio_port;
        }

        let (mut projects, global_custom_routes) = if let Some(ref dsn) = self.database_url {
            query_active_projects(dsn, &env.base_domain)
                .await
                .map_err(|msg| ReconcileError {
                    status: 503,
                    code: "GATEWAY_TRUTH_DB_UNAVAILABLE",
                    message: msg,
                })?
        } else {
            (Vec::new(), Vec::new())
        };
        apply_tenant_disk_runtime_markers(&self.tenants_dir, &mut projects);

        let project_delivery: BTreeMap<String, DeliveryOptimizationSpec> = projects
            .iter()
            .map(|p| (p.project_ref.clone(), p.delivery_optimization.clone()))
            .collect();

        let frontends =
            scan_frontend_deployments(&self.frontends_dir, &env.base_domain, &project_delivery);
        let applications = resolve_application_activations(&self.applications_dir, &self.state_dir);
        let certificates = scan_manual_certificates(&self.state_dir);

        Ok(GatewayWorldState {
            env,
            projects,
            frontends,
            applications,
            certificates,
            global_custom_routes,
        })
    }
}

pub fn spawn_autonomous_reconcile_loop(
    coordinator: Arc<EdgeReconcileCoordinator>,
    on_hash: Arc<dyn Fn(String) + Send + Sync>,
) {
    let interval_secs = std::env::var("GATEWAY_RECONCILE_INTERVAL_SECS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(60);

    std::thread::Builder::new()
        .name("supacloud-edge-reconciler".to_owned())
        .spawn(move || {
            let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            else {
                return;
            };
            rt.block_on(async move {
                // Initial bootstrap self-reconcile if DATABASE_URL or local state is present
                if coordinator.database_url.is_some()
                    || coordinator.frontends_dir.exists()
                    || coordinator.applications_dir.exists()
                {
                    match coordinator.reconcile(ReconcileRequest::default()).await {
                        Ok(r) => {
                            on_hash(r.config_hash.clone());
                            info!(
                                tenants = r.tenants,
                                frontends = r.frontends,
                                applications = r.applications,
                                hash = %r.config_hash,
                                "Autonomous Pingap startup truth-source reconciliation succeeded"
                            );
                        }
                        Err(err) => {
                            debug!(
                                code = err.code,
                                error = %err.message,
                                "Initial autonomous reconcile deferred until control-plane DB is ready"
                            );
                        }
                    }
                }

                // Optional PG LISTEN/NOTIFY sub-task for sub-millisecond reactive sync
                if let Some(dsn) = coordinator.database_url.clone() {
                    let coord_pg = coordinator.clone();
                    let on_hash_pg = on_hash.clone();
                    tokio::spawn(async move {
                        run_pg_listen_loop(&dsn, coord_pg, on_hash_pg).await;
                    });
                }

                let mut ticker = tokio::time::interval(Duration::from_secs(interval_secs));
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    if coordinator.database_url.is_none()
                        && !coordinator.frontends_dir.exists()
                        && !coordinator.applications_dir.exists()
                    {
                        continue;
                    }
                    if let Ok(r) = coordinator.reconcile(ReconcileRequest::default()).await {
                        on_hash(r.config_hash);
                    }
                }
            });
        })
        .ok();
}

async fn run_pg_listen_loop(
    dsn: &str,
    coordinator: Arc<EdgeReconcileCoordinator>,
    on_hash: Arc<dyn Fn(String) + Send + Sync>,
) {
    loop {
        match tokio_postgres::connect(dsn, tokio_postgres::NoTls).await {
            Ok((client, mut connection)) => {
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                tokio::spawn(async move {
                    let _ = std::future::poll_fn(|cx| {
                        while let std::task::Poll::Ready(Some(res)) = connection.poll_message(cx) {
                            match res {
                                Ok(tokio_postgres::AsyncMessage::Notification(n)) => {
                                    let _ = tx.send(n.payload().to_owned());
                                }
                                Ok(_) => {}
                                Err(_) => return std::task::Poll::Ready(()),
                            }
                        }
                        std::task::Poll::Pending
                    })
                    .await;
                });

                if client
                    .batch_execute(&format!("LISTEN {GATEWAY_SYNC_PG_CHANNEL};"))
                    .await
                    .is_ok()
                {
                    info!(
                        channel = GATEWAY_SYNC_PG_CHANNEL,
                        "Autonomous Pingap edge listening for PostgreSQL gateway notifications"
                    );
                    while rx.recv().await.is_some() {
                        // Coalesce burst notifications within 15ms
                        tokio::time::sleep(Duration::from_millis(15)).await;
                        while rx.try_recv().is_ok() {}
                        if let Ok(r) = coordinator.reconcile(ReconcileRequest::default()).await {
                            on_hash(r.config_hash);
                        }
                    }
                }
            }
            Err(err) => {
                debug!(error = %err, "PG LISTEN connection unavailable; retrying in 5s");
            }
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

fn env_str(keys: &[&str], default: &str) -> String {
    for k in keys {
        if let Ok(v) = std::env::var(k) {
            let t = v.trim();
            if !t.is_empty() {
                return t.to_owned();
            }
        }
    }
    default.to_owned()
}

fn env_u32(key: &str, default: u32) -> u32 {
    std::env::var(key)
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .unwrap_or(default)
}

pub fn load_gateway_environment_from_env() -> GatewayEnvironmentSpec {
    let base_domain = normalize_host(&env_str(&["BASE_DOMAIN"], "supacloud.local"));
    let host_ip = env_str(&["DOCKER_HOST_IP"], "127.0.0.1");
    let management_port = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(9090);
    let management_api_internal = env_str(
        &["MANAGEMENT_API_INTERNAL"],
        &format!("{host_ip}:{management_port}"),
    );
    let rust_data_gateway_enabled = std::env::var("RUST_DATA_GATEWAY_ENABLED")
        .ok()
        .map(|s| !matches!(s.trim().to_ascii_lowercase().as_str(), "false" | "0"))
        .unwrap_or(true);
    let tls_enable_ssl = std::env::var("ENABLE_SSL")
        .ok()
        .map(|s| !matches!(s.trim().to_ascii_lowercase().as_str(), "false" | "0"))
        .unwrap_or(true);
    let raw_issuer = env_str(
        &["SUPACLOUD_GATEWAY_TLS_ISSUER", "SUPACLOUD_CADDY_TLS_ISSUER"],
        "",
    );
    let tls_issuer = match raw_issuer.to_ascii_lowercase().as_str() {
        "acme" => "acme".to_owned(),
        "internal" => "internal".to_owned(),
        _ => {
            if is_private_or_local_domain(&base_domain) {
                "internal".to_owned()
            } else {
                "acme".to_owned()
            }
        }
    };
    let tls_blocked_domains = env_str(&["SUPACLOUD_GATEWAY_TLS_BLOCKED_DOMAINS"], "")
        .split(',')
        .map(normalize_host)
        .filter(|s| !s.is_empty())
        .collect();
    let hosted_auth_enabled = std::env::var("HOSTED_AUTH_PAGE_ENABLED")
        .or_else(|_| std::env::var("SUPAUTH_HOSTED_LOGIN_ENABLED"))
        .ok()
        .is_some_and(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "true" | "1"));

    GatewayEnvironmentSpec {
        base_domain: if base_domain.is_empty() {
            "supacloud.local".to_owned()
        } else {
            base_domain
        },
        host_ip,
        management_port,
        management_api_internal,
        rust_data_gateway_enabled,
        rust_data_gateway_internal: env_str(&["RUST_DATA_GATEWAY_INTERNAL"], "127.0.0.1:9112"),
        edge_runtime_internal: env_str(&["EDGE_RUNTIME_INTERNAL"], "127.0.0.1:9005"),
        storage_data_plane_internal: env_str(&["STORAGE_DATA_PLANE_INTERNAL"], "127.0.0.1:9108"),
        edge_functions_cors_mode: env_str(&["EDGE_FUNCTIONS_CORS_MODE"], "auto"),
        auth_runtime_owner_ref: {
            let owner = env_str(
                &["AUTH_RUNTIME_OWNER_REF", "SUPACLOUD_AUTH_RUNTIME_OWNER_REF"],
                "",
            );
            (!owner.is_empty()).then_some(owner)
        },
        tls_enable_ssl,
        tls_issuer,
        tls_blocked_domains,
        http_listen_addr: env_str(&["SUPACLOUD_GATEWAY_HTTP_ADDR"], "0.0.0.0:80"),
        https_listen_addr: env_str(&["SUPACLOUD_GATEWAY_HTTPS_ADDR"], "0.0.0.0:443"),
        studio_domain: {
            let domain = normalize_host(&env_str(&["STUDIO_DOMAIN", "SUPABASE_STUDIO_DOMAIN"], ""));
            (!domain.is_empty()).then_some(domain)
        },
        studio_port: std::env::var("STUDIO_INTERNAL")
            .ok()
            .and_then(|s| s.rsplit(':').next()?.parse::<u16>().ok()),
        hosted_auth_enabled,
        hosted_auth_host: std::env::var("HOSTED_AUTH_PAGE_HOST")
            .ok()
            .map(|s| normalize_host(&s))
            .filter(|s| !s.is_empty()),
        hosted_auth_root: std::env::var("HOSTED_AUTH_PAGE_ROOT")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty()),
        security_limits: SecurityRateLimitsSpec {
            password_per_min: env_u32("RATE_LIMIT_PASSWORD_PER_MIN", 10),
            signup_per_min: env_u32("RATE_LIMIT_SIGNUP_PER_MIN", 5),
            refresh_per_min: env_u32("RATE_LIMIT_REFRESH_PER_MIN", 120),
            api_per_min: env_u32("RATE_LIMIT_API_PER_MIN", 100),
        },
        rest_proxy_timeout_sec: (env_u32("REST_PROXY_TIMEOUT_MS", 300_000) / 1000).max(1) as u64,
        streaming_proxy_timeout_sec: (env_u32(
            "STREAMING_PROXY_TIMEOUT_MS",
            env_u32("AI_GATEWAY_PROXY_TIMEOUT_MS", 600_000),
        ) / 1000)
            .max(1) as u64,
    }
}

fn is_private_or_local_domain(host: &str) -> bool {
    host.is_empty()
        || host == "localhost"
        || host.ends_with(".local")
        || host.ends_with(".localhost")
        || host.ends_with(".internal")
        || host.parse::<std::net::IpAddr>().is_ok()
}

async fn query_active_projects(
    dsn: &str,
    base_domain: &str,
) -> Result<(Vec<TenantProjectSpec>, Vec<CustomGatewayRouteSpec>), String> {
    let (client, connection) = tokio_postgres::connect(dsn, tokio_postgres::NoTls)
        .await
        .map_err(|e| format!("PostgreSQL connect failed: {e}"))?;
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let rows = client
        .query(
            "SELECT ref, dataplane_port, postrust_port, config, publishable_key
             FROM projects
             WHERE deleted_at IS NULL AND lower(status) IN ('active', 'creating')
             ORDER BY ref",
            &[],
        )
        .await
        .map_err(|e| format!("query projects failed: {e}"))?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let project_ref: String = row.get(0);
        let col_dp_port: Option<i32> = row.try_get(1).ok().flatten();
        let col_pr_port: Option<i32> = row.try_get(2).ok().flatten();
        let cfg: Value = row.try_get(3).unwrap_or(Value::Null);
        let col_pub_key: Option<String> = row.try_get(4).ok().flatten();
        if let Some(spec) = parse_project_row_with_keys(
            &project_ref,
            col_pr_port,
            col_dp_port,
            col_pub_key.as_deref(),
            &cfg,
            base_domain,
        ) {
            out.push(spec);
        }
    }
    Ok((out, Vec::new()))
}

fn json_u16(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<u16> {
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if let Some(n) = v.as_u64().and_then(|n| u16::try_from(n).ok())
                && n > 0
            {
                return Some(n);
            }
            if let Some(s) = v.as_str().and_then(|s| s.trim().parse::<u16>().ok())
                && s > 0
            {
                return Some(s);
            }
        }
    }
    None
}

pub fn parse_project_row(
    project_ref: &str,
    col_postrust_port: Option<i32>,
    col_dataplane_port: Option<i32>,
    raw_cfg: &Value,
    base_domain: &str,
) -> Option<TenantProjectSpec> {
    parse_project_row_with_keys(
        project_ref,
        col_postrust_port,
        col_dataplane_port,
        None,
        raw_cfg,
        base_domain,
    )
}

pub fn parse_project_row_with_keys(
    project_ref: &str,
    col_postrust_port: Option<i32>,
    col_dataplane_port: Option<i32>,
    col_publishable_key: Option<&str>,
    raw_cfg: &Value,
    base_domain: &str,
) -> Option<TenantProjectSpec> {
    let obj = raw_cfg.as_object()?;
    let postrust_port = json_u16(
        obj,
        &["postrust_port", "pgrst_port", "postgrest_port", "rest_port"],
    )
    .or_else(|| {
        col_postrust_port
            .and_then(|n| u16::try_from(n).ok())
            .filter(|&n| n > 0)
    })?;
    let gotrue_port = json_u16(obj, &["gotrue_port"])?;

    let dataplane_port = json_u16(obj, &["dataplane_port"]).or_else(|| {
        col_dataplane_port
            .and_then(|n| u16::try_from(n).ok())
            .filter(|&n| n > 0)
    });
    let active_data_plane = obj
        .get("active_data_plane")
        .and_then(Value::as_str)
        .filter(|&s| s == "dataplane")
        .unwrap_or("postrust")
        .to_owned();

    let custom_base = obj
        .get("custom_domain")
        .and_then(Value::as_str)
        .map(normalize_host)
        .filter(|s| !s.is_empty());
    let explicit_api = obj
        .get("api_domain")
        .and_then(Value::as_str)
        .map(normalize_host)
        .filter(|s| !s.is_empty());
    let explicit_auth = obj
        .get("auth_domain")
        .and_then(Value::as_str)
        .map(normalize_host)
        .filter(|s| !s.is_empty());
    let explicit_studio = obj
        .get("studio_domain")
        .and_then(Value::as_str)
        .map(normalize_host)
        .filter(|s| !s.is_empty());

    let mut api_hosts = vec![
        format!("{project_ref}.api.{base_domain}"),
        format!("{project_ref}.{base_domain}"),
    ];
    if let Some(ref d) = explicit_api {
        api_hosts.push(d.clone());
    } else if let Some(ref base) = custom_base {
        api_hosts.push(format!("api.{base}"));
    }
    for key in ["additional_api_domains", "api_domains"] {
        if let Some(arr) = obj.get(key).and_then(Value::as_array) {
            for item in arr.iter().filter_map(Value::as_str) {
                let nh = normalize_host(item);
                if !nh.is_empty() {
                    api_hosts.push(nh);
                }
            }
        }
    }

    let auth_host = explicit_auth
        .or_else(|| custom_base.as_ref().map(|b| format!("auth.{b}")))
        .unwrap_or_else(|| api_hosts[0].clone());
    let auth_hosts = vec![auth_host];

    let mut studio_hosts = vec![format!("studio-{project_ref}.{base_domain}")];
    if let Some(sd) = explicit_studio {
        studio_hosts.push(sd);
    } else if let Some(ref base) = custom_base {
        studio_hosts.push(format!("studio.{base}"));
    }

    let cors_origins_override = obj.get("cors_origins").and_then(|v| match v {
        Value::String(s) => {
            let parts: Vec<String> = s
                .split(',')
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(str::to_owned)
                .collect();
            Some(parts).filter(|p| !p.is_empty())
        }
        Value::Array(arr) => {
            let parts: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(str::to_owned)
                .collect();
            Some(parts).filter(|p| !p.is_empty())
        }
        _ => None,
    });

    let rate_limit = parse_rate_limit(obj);
    let mut custom_path_rate_limits = BTreeMap::new();
    if let Some(rl_map) = obj.get("rate_limits").and_then(Value::as_object) {
        for (path, val) in rl_map {
            if let Some(v_obj) = val.as_object() {
                let sec = json_u16(v_obj, &["second"]).map(u32::from).unwrap_or(100);
                let min = json_u16(v_obj, &["minute"]).map(u32::from).unwrap_or(2_000);
                let hr = json_u16(v_obj, &["hour"]).map(u32::from).unwrap_or(50_000);
                custom_path_rate_limits.insert(
                    path.clone(),
                    RateLimitWindowSpec {
                        second: sec,
                        minute: min,
                        hour: hr,
                    },
                );
            }
        }
    }

    let custom_gateway_routes = obj
        .get("gateway_routes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(parse_custom_gateway_route)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let external_auth = obj
        .get("auth")
        .and_then(Value::as_object)
        .and_then(|a| a.get("third_party_auth"))
        .and_then(parse_external_auth);

    let delivery_optimization = obj
        .get("delivery_optimization")
        .and_then(Value::as_object)
        .map(|d| DeliveryOptimizationSpec {
            cache_mode: d
                .get("cache_mode")
                .and_then(Value::as_str)
                .unwrap_or("public_versioned")
                .to_owned(),
            cache_ttl_seconds: d
                .get("cache_ttl_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(31_536_000),
        })
        .unwrap_or_default();

    let allowed_ips = parse_allowed_ips(obj);
    let extra_data_dials = parse_read_replica_dials(obj, postrust_port);
    let mut streaming_routes: Vec<StreamingRouteSpec> = obj
        .get("streaming_routes")
        .and_then(|v| serde_json::from_value::<Vec<StreamingRouteSpec>>(v.clone()).ok())
        .unwrap_or_default();

    // Translate AI Gateway project config into generic streaming/SSE routes so
    // the Pingap edge compiler remains agnostic to AI-specific paths or fields.
    let ai_gateway_enabled = obj
        .get("ai_gateway_enabled")
        .and_then(Value::as_bool)
        .or_else(|| {
            obj.get("ai_gateway")
                .and_then(Value::as_object)
                .and_then(|a| a.get("enabled"))
                .and_then(Value::as_bool)
        })
        .unwrap_or(false);
    let mut ai_gateway_hosts = Vec::new();
    if let Some(d) = obj
        .get("ai_gateway_domain")
        .and_then(Value::as_str)
        .map(normalize_host)
        .filter(|s| !s.is_empty())
    {
        ai_gateway_hosts.push(d);
    }
    for arr in [
        obj.get("ai_gateway_hosts").and_then(Value::as_array),
        obj.get("ai_gateway")
            .and_then(Value::as_object)
            .and_then(|a| a.get("hosts"))
            .and_then(Value::as_array),
    ]
    .into_iter()
    .flatten()
    {
        for item in arr.iter().filter_map(Value::as_str) {
            let nh = normalize_host(item);
            if !nh.is_empty() && !ai_gateway_hosts.contains(&nh) {
                ai_gateway_hosts.push(nh);
            }
        }
    }
    if ai_gateway_enabled || !ai_gateway_hosts.is_empty() {
        streaming_routes.push(StreamingRouteSpec {
            id: "ai_gateway".to_owned(),
            hosts: Vec::new(), // defaults to project api_hosts
            paths: vec!["/ai/v1".to_owned()],
            upstream_dial: None,
            read_timeout_sec: None,
            disable_compression: true,
            cors_origins: None,
            preserve_host_header: false,
            weight: Some(33_500),
        });
        if !ai_gateway_hosts.is_empty() {
            streaming_routes.push(StreamingRouteSpec {
                id: "ai_vk".to_owned(),
                hosts: ai_gateway_hosts,
                paths: vec![
                    "/v1/chat/completions".to_owned(),
                    "/v1/responses".to_owned(),
                    "/v1/messages".to_owned(),
                    "/v1/embeddings".to_owned(),
                    "/v1/models".to_owned(),
                ],
                upstream_dial: None,
                read_timeout_sec: None,
                disable_compression: true,
                cors_origins: Some(vec!["*".to_owned()]),
                preserve_host_header: true,
                weight: Some(34_500),
            });
        }
    }

    let publishable_key_sha256 = col_publishable_key
        .or_else(|| obj.get("publishable_key").and_then(Value::as_str))
        .map(str::trim)
        .filter(|k| supacloud_dataplane_core::auth_kernel::is_publishable_key(k))
        .map(|k| {
            use sha2::{Digest, Sha256};
            hex::encode(Sha256::digest(k.as_bytes()))
        });
    let raw_prev_sha = obj
        .get("previous_publishable_key_sha256")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()));
    let raw_prev_exp = obj
        .get("previous_publishable_key_expires_at_ms")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
        })
        .filter(|&exp| exp > 0);
    let (previous_publishable_key_sha256, previous_publishable_key_expires_at_ms) =
        match (raw_prev_sha, raw_prev_exp) {
            (Some(sha), Some(exp)) if publishable_key_sha256.as_deref() != Some(sha.as_str()) => {
                (Some(sha), Some(exp))
            }
            _ => (None, None),
        };
    let legacy_api_keys_enabled = obj.get("legacy_api_keys_enabled").and_then(Value::as_bool);
    let (shared_auth_mode, shared_auth_authority_ref) =
        parse_tenant_shared_auth_config(project_ref, obj);

    Some(TenantProjectSpec {
        project_ref: project_ref.to_owned(),
        postrust_port,
        gotrue_port,
        active_data_plane,
        dataplane_port,
        rust_data_gateway_enabled: obj
            .get("rust_data_gateway_enabled")
            .and_then(Value::as_bool),
        api_hosts,
        auth_hosts,
        studio_hosts,
        cors_origins_override,
        rate_limit,
        custom_path_rate_limits,
        custom_gateway_routes,
        external_auth,
        delivery_optimization,
        allowed_ips,
        extra_data_dials,
        streaming_routes,
        publishable_key_sha256,
        previous_publishable_key_sha256,
        previous_publishable_key_expires_at_ms,
        legacy_api_keys_enabled,
        shared_auth_mode,
        shared_auth_authority_ref,
    })
}

fn parse_tenant_shared_auth_config(
    project_ref: &str,
    obj: &serde_json::Map<String, Value>,
) -> (Option<bool>, Option<String>) {
    let auth_sub = obj.get("auth").and_then(Value::as_object);
    let raw_mode = obj
        .get("auth_runtime_mode")
        .or_else(|| obj.get("auth_mode"))
        .and_then(Value::as_str)
        .or_else(|| {
            auth_sub.and_then(|a| {
                a.get("runtime_mode")
                    .or_else(|| a.get("mode"))
                    .and_then(Value::as_str)
            })
        })
        .map(str::trim);
    let raw_authority = obj
        .get("auth_authority_ref")
        .or_else(|| obj.get("auth_owner_ref"))
        .and_then(Value::as_str)
        .or_else(|| {
            auth_sub.and_then(|a| {
                a.get("authority_ref")
                    .or_else(|| a.get("owner_ref"))
                    .and_then(Value::as_str)
            })
        })
        .map(str::trim)
        .filter(|s| !s.is_empty() && supacloud_contracts::is_operational_project_ref(s));

    let mut mode = match raw_mode {
        Some(m) if m.eq_ignore_ascii_case("shared") => Some(true),
        Some(m) if m.eq_ignore_ascii_case("local") || m.eq_ignore_ascii_case("owner") => {
            Some(false)
        }
        _ => None,
    };
    let authority = raw_authority
        .filter(|owner| *owner != project_ref)
        .map(str::to_owned);
    if authority.is_some() {
        mode = Some(true);
    }
    (mode, authority)
}

/// Overlays per-tenant on-disk runtime markers (`<ref>_gotrue.shared` and `<ref>.env`)
/// onto catalog project specs so tenant-level SupAuth shared mode, legacy key
/// retirement, and grace-window publishable keys remain consistent with `opsd` and
/// `data-gateway` even without global `AUTH_RUNTIME_OWNER_REF`.
pub fn apply_tenant_disk_runtime_markers(tenants_dir: &Path, projects: &mut [TenantProjectSpec]) {
    use sha2::{Digest, Sha256};

    if !tenants_dir.is_dir() {
        return;
    }
    for proj in projects {
        let shared_marker = tenants_dir.join(format!("{}_gotrue.shared", proj.project_ref));
        if shared_marker.try_exists().unwrap_or(false) {
            proj.shared_auth_mode = Some(true);
            if let Ok(raw_owner) = std::fs::read_to_string(&shared_marker) {
                let owner = raw_owner.trim();
                if !owner.is_empty()
                    && owner != proj.project_ref
                    && supacloud_contracts::is_operational_project_ref(owner)
                {
                    proj.shared_auth_authority_ref = Some(owner.to_owned());
                }
            }
        }

        let Ok(env) =
            supacloud_fs_authority::tenant_env::read_tenant_env(tenants_dir, &proj.project_ref)
        else {
            continue;
        };

        if let Some(mode_val) = env.get("SUPACLOUD_AUTH_RUNTIME_MODE").map(|s| s.trim()) {
            if mode_val.eq_ignore_ascii_case("shared") {
                proj.shared_auth_mode = Some(true);
            } else if proj.shared_auth_mode.is_none()
                && (mode_val.eq_ignore_ascii_case("local")
                    || mode_val.eq_ignore_ascii_case("owner"))
            {
                proj.shared_auth_mode = Some(false);
            }
        }
        if let Some(owner) = env
            .get("SUPACLOUD_AUTH_AUTHORITY_REF")
            .map(|s| s.trim())
            .filter(|s| {
                !s.is_empty()
                    && *s != proj.project_ref
                    && supacloud_contracts::is_operational_project_ref(s)
            })
        {
            proj.shared_auth_mode = Some(true);
            proj.shared_auth_authority_ref = Some(owner.to_owned());
        }

        if env.contains_key("SUPACLOUD_LEGACY_API_KEYS_ENABLED") {
            proj.legacy_api_keys_enabled = Some(
                supacloud_fs_authority::tenant_env::legacy_api_keys_enabled(&env),
            );
        }
        if let Some(disk_pub) = env
            .get("SUPABASE_PUBLISHABLE_KEY")
            .map(|s| s.trim())
            .filter(|k| supacloud_dataplane_core::auth_kernel::is_publishable_key(k))
        {
            proj.publishable_key_sha256 = Some(hex::encode(Sha256::digest(disk_pub.as_bytes())));
        }
        if let (Some(prev_sha), Some(prev_exp)) = (
            env.get("SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_SHA256")
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit())),
            env.get("SUPACLOUD_PREVIOUS_PUBLISHABLE_KEY_EXPIRES_AT_MS")
                .and_then(|s| s.trim().parse::<u64>().ok())
                .filter(|&exp| exp > 0),
        ) {
            if proj.publishable_key_sha256.as_deref() != Some(prev_sha.as_str()) {
                proj.previous_publishable_key_sha256 = Some(prev_sha);
                proj.previous_publishable_key_expires_at_ms = Some(prev_exp);
            }
        }
    }
}

fn parse_rate_limit(obj: &serde_json::Map<String, Value>) -> Option<RateLimitWindowSpec> {
    if let Some(rl) = obj.get("rate_limit") {
        if let Some(tier) = rl.as_str() {
            return Some(RateLimitWindowSpec::from_tier(tier));
        }
        if let Some(m) = rl.as_object() {
            if m.get("enabled").and_then(Value::as_bool) == Some(false) {
                return None;
            }
            if let Some(tier) = m.get("tier").and_then(Value::as_str)
                && tier != "custom"
                && tier != "none"
            {
                return Some(RateLimitWindowSpec::from_tier(tier));
            }
            let defaults = RateLimitWindowSpec::from_tier("free");
            let second = m
                .get("second")
                .and_then(Value::as_u64)
                .map(|v| v as u32)
                .unwrap_or(defaults.second);
            let minute = m
                .get("minute")
                .and_then(Value::as_u64)
                .map(|v| v as u32)
                .unwrap_or(defaults.minute);
            let hour = m
                .get("hour")
                .and_then(Value::as_u64)
                .map(|v| v as u32)
                .unwrap_or(defaults.hour);
            if second > 0 || minute > 0 || hour > 0 {
                return Some(RateLimitWindowSpec {
                    second,
                    minute,
                    hour,
                });
            }
        }
    }
    if let Some(tier) = obj.get("rate_limit_tier").and_then(Value::as_str) {
        return Some(RateLimitWindowSpec::from_tier(tier));
    }
    None
}

fn parse_external_auth(tpa: &Value) -> Option<ExternalAuthSpec> {
    let m = tpa.as_object()?;
    if m.get("enabled").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    if m.get("auth_endpoint_mode").and_then(Value::as_str) != Some("external") {
        return None;
    }
    let raw_up = m.get("auth_upstream").and_then(Value::as_str)?.trim();
    if raw_up.is_empty() {
        return None;
    }
    let tls = raw_up.starts_with("https://");
    let dial = raw_up
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()?
        .to_owned();
    Some(ExternalAuthSpec {
        upstream_dial: dial,
        upstream_tls: tls,
        insecure_skip_verify: m
            .get("auth_upstream_tls_insecure_skip_verify")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        host_header: m
            .get("auth_host_header")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    })
}

fn parse_custom_gateway_route(raw: &Value) -> Option<CustomGatewayRouteSpec> {
    let m = raw.as_object()?;
    let id = m.get("id").and_then(Value::as_str)?.trim().to_owned();
    if id.is_empty() {
        return None;
    }
    let hosts: Vec<String> = m
        .get("hosts")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(Value::as_str)
        .map(normalize_host)
        .filter(|s| !s.is_empty())
        .collect();
    if hosts.is_empty() {
        return None;
    }
    let paths: Vec<String> = match m.get("path") {
        Some(Value::String(s)) if !s.trim().is_empty() => vec![s.trim().to_owned()],
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
        _ => vec!["/*".to_owned()],
    };
    let raw_up = m
        .get("upstream")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let upstream_tls = raw_up.is_some_and(|u| u.starts_with("https://"));
    let upstream_dial = raw_up.map(|u| {
        u.trim_start_matches("https://")
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap_or(u)
            .to_owned()
    });
    let mut headers = BTreeMap::new();
    if let Some(hdr_obj) = m.get("headers").and_then(Value::as_object) {
        for (k, v) in hdr_obj {
            if let Some(vs) = v.as_str() {
                headers.insert(k.clone(), vs.to_owned());
            }
        }
    }
    let cors = m.get("cors").and_then(Value::as_array).map(|arr| {
        arr.iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>()
    });

    Some(CustomGatewayRouteSpec {
        id,
        hosts,
        paths,
        upstream_dial,
        upstream_tls,
        upstream_tls_insecure_skip_verify: m
            .get("upstream_tls_insecure_skip_verify")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        managed_upstream: m
            .get("managed_upstream")
            .and_then(Value::as_str)
            .map(str::to_owned),
        static_root: m
            .get("static_root")
            .and_then(Value::as_str)
            .map(str::to_owned),
        spa: m.get("spa").and_then(Value::as_bool).unwrap_or(false),
        protocol: m.get("protocol").and_then(Value::as_str).map(str::to_owned),
        redirect_to: m
            .get("redirect_to")
            .and_then(Value::as_str)
            .map(str::to_owned),
        redirect_status: m
            .get("redirect_status")
            .and_then(Value::as_u64)
            .and_then(|n| u16::try_from(n).ok()),
        rewrite_uri: m
            .get("rewrite_uri")
            .and_then(Value::as_str)
            .map(str::to_owned),
        strip_prefix: m
            .get("strip_prefix")
            .and_then(Value::as_str)
            .map(str::to_owned),
        headers,
        cors,
        priority: m.get("priority").and_then(Value::as_i64).unwrap_or(0) as i32,
        enabled: m.get("enabled").and_then(Value::as_bool).unwrap_or(true),
    })
}

fn scan_frontend_deployments(
    frontends_dir: &Path,
    base_domain: &str,
    project_delivery: &BTreeMap<String, DeliveryOptimizationSpec>,
) -> Vec<FrontendSiteSpec> {
    let Ok(meta) = std::fs::symlink_metadata(frontends_dir) else {
        return Vec::new();
    };
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Vec::new();
    }
    let authority = FrontendAuthorityStore::new(frontends_dir);
    let mut sites = Vec::new();

    let Ok(proj_entries) = std::fs::read_dir(frontends_dir) else {
        return Vec::new();
    };
    for proj_entry in proj_entries.flatten() {
        if proj_entry
            .file_type()
            .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
        {
            continue;
        }
        let Some(project_ref) = proj_entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Ok(dep_entries) = std::fs::read_dir(proj_entry.path()) else {
            continue;
        };
        for dep_entry in dep_entries.flatten() {
            if dep_entry
                .file_type()
                .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
            {
                continue;
            }
            let Some(deployment_id) = dep_entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let dep_json_path = dep_entry.path().join("deployment.json");
            let Ok(dep_meta) = std::fs::symlink_metadata(&dep_json_path) else {
                continue;
            };
            if !dep_meta.file_type().is_file() || dep_meta.file_type().is_symlink() {
                continue;
            }
            let Ok(raw_bytes) = std::fs::read(&dep_json_path) else {
                continue;
            };
            let Ok(dep_val) = serde_json::from_slice::<Value>(&raw_bytes) else {
                continue;
            };
            let Some(dep_obj) = dep_val.as_object() else {
                continue;
            };

            let active_auth = authority
                .read_active(&project_ref, &deployment_id)
                .ok()
                .flatten();
            let status = dep_obj.get("status").and_then(Value::as_str).unwrap_or("");
            if active_auth.is_none() && status != "success" {
                continue;
            }

            let primary_domain = dep_obj
                .get("domain")
                .and_then(Value::as_str)
                .map(normalize_host)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("{deployment_id}.{project_ref}.{base_domain}"));
            let mut hosts = vec![primary_domain];
            if let Some(arr) = dep_obj.get("custom_domains").and_then(Value::as_array) {
                for item in arr.iter().filter_map(Value::as_str) {
                    let nh = normalize_host(item);
                    if !nh.is_empty() && !hosts.contains(&nh) {
                        hosts.push(nh);
                    }
                }
            }

            let framework = dep_obj
                .get("framework")
                .and_then(Value::as_str)
                .unwrap_or("static");
            let is_ssr = matches!(
                framework,
                "sveltekit" | "nextjs" | "nuxt" | "remix" | "astro-ssr" | "node"
            );

            let (mode, static_root, proxy_port, release_id) = if let Some(active) = active_auth {
                let rel_build = dep_entry
                    .path()
                    .join("releases")
                    .join(&active.release_id)
                    .join("build");
                if !rel_build.is_dir() {
                    continue;
                }
                (
                    "static".to_owned(),
                    Some(rel_build.display().to_string()),
                    None,
                    Some(active.release_id),
                )
            } else if is_ssr {
                let hash_num = u32::from_str_radix(&deployment_id, 16).unwrap_or(0);
                let port = (30_000 + (hash_num % 10_000)) as u16;
                ("proxy".to_owned(), None, Some(port), None)
            } else {
                let legacy_build = dep_entry.path().join("build");
                if !legacy_build.is_dir() {
                    continue;
                }
                (
                    "static".to_owned(),
                    Some(legacy_build.display().to_string()),
                    None,
                    None,
                )
            };

            let mut response_headers = BTreeMap::new();
            if let Some(rh) = dep_obj.get("response_headers").and_then(Value::as_object) {
                for (k, v) in rh {
                    if let Some(vs) = v.as_str() {
                        response_headers.insert(k.clone(), vs.to_owned());
                    }
                }
            }
            let mut cache_rules = Vec::new();
            if let Some(cr) = dep_obj.get("cache_rules").and_then(Value::as_array) {
                for item in cr {
                    if let Some(ro) = item.as_object()
                        && let (Some(p), Some(cc)) = (
                            ro.get("path").and_then(Value::as_str),
                            ro.get("cache_control")
                                .or_else(|| ro.get("cacheControl"))
                                .and_then(Value::as_str),
                        )
                    {
                        cache_rules.push(FrontendCacheRuleSpec {
                            path: p.to_owned(),
                            cache_control: cc.to_owned(),
                        });
                    }
                }
            }

            let deliv = project_delivery
                .get(&project_ref)
                .cloned()
                .unwrap_or_default();
            let https_redirect = dep_obj
                .get("https_redirect")
                .and_then(Value::as_bool)
                .unwrap_or(true);

            sites.push(FrontendSiteSpec {
                project_ref: project_ref.clone(),
                deployment_id,
                hosts,
                mode,
                static_root,
                proxy_port,
                release_id,
                https_redirect,
                response_headers,
                cache_rules,
                cache_mode: deliv.cache_mode.clone(),
                cache_ttl_seconds: deliv.cache_ttl_seconds,
                cache_static_assets: !is_ssr && deliv.cache_mode != "disabled",
            });
        }
    }
    sites.sort_by(|a, b| {
        (&a.project_ref, &a.deployment_id).cmp(&(&b.project_ref, &b.deployment_id))
    });
    sites
}

fn scan_application_activations(applications_dir: &Path) -> Vec<ApplicationActivationSpec> {
    let Ok(meta) = std::fs::symlink_metadata(applications_dir) else {
        return Vec::new();
    };
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let Ok(projects) = std::fs::read_dir(applications_dir) else {
        return Vec::new();
    };
    for p_ent in projects.flatten() {
        if p_ent
            .file_type()
            .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
        {
            continue;
        }
        let Ok(apps) = std::fs::read_dir(p_ent.path()) else {
            continue;
        };
        for a_ent in apps.flatten() {
            if a_ent
                .file_type()
                .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
            {
                continue;
            }
            let Ok(envs) = std::fs::read_dir(a_ent.path()) else {
                continue;
            };
            for e_ent in envs.flatten() {
                if e_ent
                    .file_type()
                    .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
                {
                    continue;
                }
                let active_file = e_ent.path().join("active.json");
                let Ok(f_meta) = std::fs::symlink_metadata(&active_file) else {
                    continue;
                };
                if !f_meta.file_type().is_file() || f_meta.file_type().is_symlink() {
                    continue;
                }
                let Ok(bytes) = std::fs::read(&active_file) else {
                    continue;
                };
                if let Ok(val) = serde_json::from_slice::<Value>(&bytes)
                    && let Some(spec) = parse_application_active_json(&val)
                {
                    out.push(spec);
                }
            }
        }
    }
    out.sort_by(|a, b| {
        (
            &a.project_ref,
            &a.application_id,
            &a.environment_id,
            &a.activation_id,
        )
            .cmp(&(
                &b.project_ref,
                &b.application_id,
                &b.environment_id,
                &b.activation_id,
            ))
    });
    out
}

pub fn parse_application_active_json(val: &Value) -> Option<ApplicationActivationSpec> {
    let root = val.as_object()?;
    let runtime = root.get("runtime")?.as_object()?;
    let release = runtime.get("release")?.as_object()?;
    let project_ref = release.get("project_ref")?.as_str()?.to_owned();
    let application_id = release.get("application_id")?.as_str()?.to_owned();
    let release_id = release.get("release_id")?.as_str()?.to_owned();
    let environment_id = runtime.get("environmentId")?.as_str()?.to_owned();
    let activation_id = runtime.get("activationId")?.as_str()?.to_owned();
    let ports = runtime.get("ports")?.as_object()?;
    let hosts_map = root.get("hosts")?.as_object()?;
    let targets_arr = release.get("targets")?.as_array()?;

    let mut targets = Vec::new();
    let mut target_ports = BTreeMap::new();
    for t in targets_arr {
        let tobj = t.as_object()?;
        let kind = tobj.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind != "http" {
            continue;
        }
        let name = tobj.get("name")?.as_str()?;
        let port = ports
            .get(name)?
            .as_u64()
            .and_then(|p| u16::try_from(p).ok())?;
        target_ports.insert(name.to_owned(), port);
        let Some(host_arr) = hosts_map.get(name).and_then(Value::as_array) else {
            continue;
        };
        if host_arr.is_empty() {
            continue;
        }
        let hosts: Vec<String> = host_arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        targets.push(ApplicationTargetRouteSpec {
            target: name.to_owned(),
            hosts,
            port,
        });
    }

    Some(ApplicationActivationSpec {
        project_ref,
        application_id,
        environment_id,
        release_id,
        activation_id,
        targets,
        target_ports,
    })
}

fn scan_manual_certificates(state_dir: &Path) -> Vec<ManualCertificateSpec> {
    let certs_root = state_dir.join("manual-certs");
    let Ok(meta) = std::fs::symlink_metadata(&certs_root) else {
        return Vec::new();
    };
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let Ok(projects) = std::fs::read_dir(&certs_root) else {
        return Vec::new();
    };
    for p_ent in projects.flatten() {
        if p_ent
            .file_type()
            .map_or(true, |ft| !ft.is_dir() || ft.is_symlink())
        {
            continue;
        }
        let Some(project_ref) = p_ent.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Ok(files) = std::fs::read_dir(p_ent.path()) else {
            continue;
        };
        for f_ent in files.flatten() {
            if f_ent
                .file_type()
                .map_or(true, |ft| !ft.is_file() || ft.is_symlink())
            {
                continue;
            }
            let path = f_ent.path();
            if path.extension().and_then(|s| s.to_str()) != Some("crt") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let key_path = path.with_extension("key");
            let meta_path = path.with_extension("json");
            let Ok(cert_pem) = std::fs::read_to_string(&path) else {
                continue;
            };
            let Ok(key_pem) = std::fs::read_to_string(&key_path) else {
                continue;
            };
            let domains = std::fs::read(&meta_path)
                .ok()
                .and_then(|b| serde_json::from_slice::<StoredManualCertMeta>(&b).ok())
                .map(|m| m.domains)
                .unwrap_or_else(|| {
                    pingap_certificate::parse_leaf_chain_certificates(&cert_pem, &key_pem)
                        .map(|(info, _)| info.domains)
                        .unwrap_or_default()
                });
            if pingap_certificate::parse_leaf_chain_certificates(&cert_pem, &key_pem).is_err() {
                warn!(cert = %path.display(), "Skipping invalid manual TLS certificate");
                continue;
            }
            out.push(ManualCertificateSpec {
                id: stem.to_owned(),
                project_ref: project_ref.clone(),
                domains,
                cert_pem,
                key_pem,
            });
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

fn parse_allowed_ips(obj: &serde_json::Map<String, Value>) -> Vec<String> {
    if let Some(arr) = obj.get("allowed_ips").and_then(Value::as_array) {
        let vals: Vec<String> = arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        if !vals.is_empty() {
            return vals;
        }
    }
    if let Some(nr) = obj.get("network_restrictions").and_then(Value::as_object) {
        for key in ["allowed_address_ranges", "dbAllowedCidrs"] {
            if let Some(arr) = nr.get(key).and_then(Value::as_array) {
                let vals: Vec<String> = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect();
                if !vals.is_empty() {
                    return vals;
                }
            }
        }
        if let Some(cfg) = nr.get("config").and_then(Value::as_object)
            && let Some(arr) = cfg.get("dbAllowedCidrs").and_then(Value::as_array)
        {
            return arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
        }
    }
    Vec::new()
}

fn parse_read_replica_dials(
    obj: &serde_json::Map<String, Value>,
    postrust_port: u16,
) -> Vec<String> {
    let Some(arr) = obj.get("read_replicas").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut dials = Vec::new();
    for item in arr {
        let Some(m) = item.as_object() else {
            continue;
        };
        if m.get("status").and_then(Value::as_str) != Some("active") {
            continue;
        }
        let Some(ip) = m.get("ip").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if ip.is_empty() {
            continue;
        }
        let dial = if ip.contains(':') {
            ip.to_owned()
        } else {
            format!("{ip}:{postrust_port}")
        };
        if !dials.contains(&dial) {
            dials.push(dial);
        }
    }
    dials
}

fn resolve_application_activations(
    applications_dir: &Path,
    state_dir: &Path,
) -> Vec<ApplicationActivationSpec> {
    let disk_specs = scan_application_activations(applications_dir);
    let mut staged = read_staged_applications(state_dir);
    if staged.is_empty() {
        return disk_specs;
    }

    let mut by_scope: BTreeMap<String, ApplicationActivationSpec> = disk_specs
        .into_iter()
        .map(|s| {
            (
                format!(
                    "{}/{}/{}",
                    s.project_ref, s.application_id, s.environment_id
                ),
                s,
            )
        })
        .collect();

    let mut pruned = false;
    let keys: Vec<String> = staged.keys().cloned().collect();
    for key in keys {
        let Some(entry) = staged.get(&key).cloned() else {
            continue;
        };
        match entry {
            StagedApplicationState::Routed { spec } => {
                if by_scope
                    .get(&key)
                    .is_some_and(|disk| disk.activation_id == spec.activation_id)
                {
                    staged.remove(&key);
                    pruned = true;
                } else {
                    by_scope.insert(key, spec);
                }
            }
            StagedApplicationState::Unrouted { activation_id } => match by_scope.get(&key) {
                None => {
                    staged.remove(&key);
                    pruned = true;
                }
                Some(disk) if disk.activation_id == activation_id => {
                    by_scope.remove(&key);
                }
                Some(_) => {
                    staged.remove(&key);
                    pruned = true;
                }
            },
        }
    }

    if pruned {
        let _ = write_staged_applications(state_dir, &staged);
    }

    by_scope.into_values().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_http_application_targets_from_active_record() {
        let release_id = "a".repeat(64);
        let value = json!({
            "runtime": {
                "environmentId": "prod",
                "activationId": "11111111-1111-4111-8111-111111111111",
                "ports": { "api": 39123 },
                "release": {
                    "project_ref": "demo",
                    "application_id": "portal",
                    "release_id": release_id,
                    "targets": [
                        { "name": "api", "kind": "http" },
                        { "name": "jobs", "kind": "worker" }
                    ]
                }
            },
            "hosts": { "api": ["app.example.test"] }
        });
        let spec = parse_application_active_json(&value).expect("active record");
        assert_eq!(spec.targets.len(), 1);
        assert_eq!(spec.targets[0].target, "api");
        assert_eq!(spec.targets[0].port, 39123);
        assert_eq!(spec.targets[0].hosts, vec!["app.example.test".to_owned()]);
    }

    #[test]
    fn parses_grace_publishable_hash_and_tenant_level_shared_auth_from_config_and_disk() {
        let prev_sha = "b".repeat(64);
        let cfg = json!({
            "postrust_port": 3101,
            "gotrue_port": 4101,
            "previous_publishable_key_sha256": prev_sha,
            "previous_publishable_key_expires_at_ms": 1_900_000_000_000_u64,
            "auth_runtime_mode": "shared",
            "auth_authority_ref": "ownerproj12345678901"
        });
        let mut spec = parse_project_row_with_keys(
            "subtenant12345678901",
            Some(3101),
            None,
            Some("sb_publishable_active_key_1"),
            &cfg,
            "supacloud.local",
        )
        .expect("tenant spec");
        assert_eq!(spec.shared_auth_mode, Some(true));
        assert_eq!(
            spec.shared_auth_authority_ref.as_deref(),
            Some("ownerproj12345678901")
        );
        assert_eq!(
            spec.previous_publishable_key_sha256.as_deref(),
            Some(prev_sha.as_str())
        );
        assert_eq!(
            spec.previous_publishable_key_expires_at_ms,
            Some(1_900_000_000_000_u64)
        );

        // Disk marker & `.env` overlay also promote a local DB spec into tenant-level shared mode
        spec.shared_auth_mode = None;
        spec.shared_auth_authority_ref = None;
        let tmp = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            tmp.path().join("subtenant12345678901_gotrue.shared"),
            "ownerproj12345678901\n",
        )
        .unwrap();
        std::fs::write(
            tmp.path().join("subtenant12345678901.env"),
            "SUPACLOUD_LEGACY_API_KEYS_ENABLED=false\n",
        )
        .unwrap();
        let mut list = vec![spec];
        apply_tenant_disk_runtime_markers(tmp.path(), &mut list);
        assert_eq!(list[0].shared_auth_mode, Some(true));
        assert_eq!(
            list[0].shared_auth_authority_ref.as_deref(),
            Some("ownerproj12345678901")
        );
        assert_eq!(list[0].legacy_api_keys_enabled, Some(false));
    }
}
