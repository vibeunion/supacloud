//! Autonomous Rust Data Plane runtime control surface (`supacloud-dataplane@<ref>`).
//!
//! Replaces legacy TypeScript `dataplane-runtime.service.ts`.

use crate::systemd_broker::{map_systemd_unit_state, run_systemctl_async, SystemdActualState};
use crate::systemd_templates::{
    render_dataplane_systemd_template, DataPlaneSystemdTemplateOptions,
};
use deadpool_postgres::Pool;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;
use uuid::Uuid;

static VALID_PROJECT_REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_-]{1,64}$").expect("dataplane project ref regex"));

const RESERVED_PLATFORM_PORTS: &[u16] = &[
    4000, 5432, 6543, 9005, 9010, 9011, 9012, 9090, 9108, 9110, 9112, 9114, 9428,
];
const DATA_PLANE_PORT_RANGE_SIZE: u16 = 200;
const SYSTEMD_TEMPLATE_PATH: &str = "/etc/systemd/system/supacloud-dataplane@.service";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DataPlaneDesiredState {
    Running,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DataPlaneHealth {
    Healthy,
    Unhealthy,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActiveDataPlane {
    Postrust,
    Dataplane,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DataPlaneUnavailableCode {
    #[serde(rename = "DATA_PLANE_DISABLED")]
    Disabled,
    #[serde(rename = "DATA_PLANE_NOT_PROVISIONED")]
    NotProvisioned,
    #[serde(rename = "DATA_PLANE_UNHEALTHY")]
    Unhealthy,
    #[serde(rename = "DATA_PLANE_ACTIVE_TRAFFIC")]
    ActiveTraffic,
}

#[derive(Debug, Clone)]
pub enum DataPlaneError {
    Unavailable {
        code: DataPlaneUnavailableCode,
        message: String,
    },
    NotFound(String),
    Internal(String),
}

impl DataPlaneError {
    pub fn disabled() -> Self {
        Self::Unavailable {
            code: DataPlaneUnavailableCode::Disabled,
            message: "Data plane is disabled (DATA_PLANE_ENABLED=false); Postrust remains the project REST data plane".to_owned(),
        }
    }

    pub fn not_provisioned(verb: &str) -> Self {
        Self::Unavailable {
            code: DataPlaneUnavailableCode::NotProvisioned,
            message: format!(
                "Data plane {verb} is not provisioned yet: configuration generation and port persistence must run before {verb}ing"
            ),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DataPlaneRuntimeStatus {
    pub component: String,
    pub desired: DataPlaneDesiredState,
    pub actual: SystemdActualState,
    pub health: DataPlaneHealth,
    pub port: Option<u16>,
    pub unit: String,
    pub last_error: Option<String>,
    pub updated_at: Option<String>,
    pub enabled: bool,
    pub provisioned: bool,
    pub active_data_plane: ActiveDataPlane,
    pub config_revision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DataPlaneProvisionResult {
    pub component: String,
    pub project_ref: String,
    pub port: u16,
    pub env_path: String,
    pub unit: String,
    pub revision: String,
    pub schemas: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DataPlaneCutoverResult {
    pub operation_id: String,
    pub project_ref: String,
    pub active_data_plane: String,
    pub dataplane_port: u16,
    pub postrust_port: u16,
    pub rollback_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DataPlaneRollbackResult {
    pub operation_id: String,
    pub project_ref: String,
    pub active_data_plane: String,
    pub postrust_port: u16,
    pub dataplane_stopped: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ProjectDataPlaneRow {
    pub status: Option<String>,
    pub dataplane_desired: Option<String>,
    pub dataplane_actual: Option<String>,
    pub dataplane_health: Option<String>,
    pub dataplane_port: Option<u16>,
    pub dataplane_last_error: Option<String>,
    pub dataplane_updated_at: Option<String>,
    pub config: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataPlaneProvisionInput {
    pub db_name: String,
    pub db_password: String,
    pub jwt_secret: String,
    pub jwt_jwks: Option<String>,
    #[serde(default)]
    pub custom_schemas: Vec<String>,
    #[serde(default)]
    pub include_pgmq_public: Option<bool>,
    #[serde(default)]
    pub graphql_allowlist_mode: Option<String>,
    #[serde(default)]
    pub graphql_allowed_operations: Vec<Value>,
}

#[derive(Debug, Clone)]
pub struct DataPlaneEnvInput {
    pub project_ref: String,
    pub port: u16,
    pub database_uri: String,
    pub jwt_secret: String,
    pub jwt_jwks: Option<String>,
    pub schemas: Vec<String>,
    pub max_rows: u32,
    pub db_pool_max: u32,
    pub graphql_enabled: bool,
    pub graphql_allowlist_mode: String,
    pub graphql_allowed_operations: Vec<Value>,
}

pub fn data_plane_unit(project_ref: &str) -> String {
    format!("supacloud-dataplane@{project_ref}")
}

pub fn data_plane_env_path(project_ref: &str, runtime_dir: &Path) -> Result<PathBuf, String> {
    if !VALID_PROJECT_REF_RE.is_match(project_ref) {
        return Err(format!(
            "Invalid project reference for data plane env path: {project_ref}"
        ));
    }
    Ok(runtime_dir.join(format!("{project_ref}.env")))
}

fn deterministic_hash_u64(s: &str) -> u64 {
    let digest = Sha256::digest(s.as_bytes());
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&digest[..8]);
    u64::from_le_bytes(bytes)
}

pub fn allocate_data_plane_port(
    project_ref: &str,
    occupied_ports: &[u16],
    base_port: u16,
    range_size: u16,
) -> Result<u16, String> {
    let mut occupied: BTreeSet<u16> = RESERVED_PLATFORM_PORTS.iter().copied().collect();
    for p in occupied_ports {
        if *p > 0 {
            occupied.insert(*p);
        }
    }
    let span = u64::from(range_size.max(1));
    let start_offset = (deterministic_hash_u64(project_ref) % span) as u16;
    for i in 0..range_size {
        let offset = ((u32::from(start_offset) + u32::from(i)) % u32::from(range_size)) as u16;
        let Some(candidate) = base_port.checked_add(offset) else {
            continue;
        };
        if !occupied.contains(&candidate) {
            return Ok(candidate);
        }
    }
    Err(format!(
        "No available data plane port for {project_ref} in range {base_port}-{}",
        base_port.saturating_add(range_size.saturating_sub(1))
    ))
}

pub fn render_data_plane_env(input: &DataPlaneEnvInput) -> Result<String, String> {
    let schemas = if input.schemas.is_empty() {
        vec!["public".to_owned(), "storage".to_owned()]
    } else {
        input.schemas.clone()
    };
    let pgrst_chan = format!("pgrst_{}", input.project_ref);
    let mut reload_channels = vec![pgrst_chan];
    for ch in ["pgrst", "supacloud_schema_reload"] {
        if !reload_channels.iter().any(|c| c == ch) {
            reload_channels.push(ch.to_owned());
        }
    }

    let mut lines = vec![
        "# Managed by SupaCloud Management API. Do not edit manually.".to_owned(),
        crate::tenant_runtime::render_systemd_env_line_double_quoted(
            "DATA_PLANE_PROJECT_REF",
            &input.project_ref,
        )?,
        crate::tenant_runtime::render_systemd_env_line_double_quoted(
            "DATA_PLANE_HOST",
            "127.0.0.1",
        )?,
        format!("DATA_PLANE_PORT={}", input.port),
        crate::tenant_runtime::render_systemd_env_line_double_quoted(
            "DATA_PLANE_DATABASE_URL",
            &input.database_uri,
        )?,
        crate::tenant_runtime::render_systemd_env_line_double_quoted(
            "DATA_PLANE_JWT_SECRET",
            &input.jwt_secret,
        )?,
    ];
    if let Some(jwks) = input.jwt_jwks.as_deref().filter(|s| !s.is_empty()) {
        lines.push(
            crate::tenant_runtime::render_systemd_env_line_double_quoted(
                "DATA_PLANE_JWT_JWKS",
                jwks,
            )?,
        );
    }
    lines.push(
        crate::tenant_runtime::render_systemd_env_line_double_quoted(
            "DATA_PLANE_SCHEMAS",
            &schemas.join(","),
        )?,
    );
    lines.push(format!("DATA_PLANE_MAX_ROWS={}", input.max_rows));
    lines.push(format!("DATA_PLANE_DB_POOL={}", input.db_pool_max));
    lines.push(
        crate::tenant_runtime::render_systemd_env_line_double_quoted(
            "DATA_PLANE_SCHEMA_RELOAD_CHANNELS",
            &reload_channels.join(","),
        )?,
    );
    lines.push(format!(
        "DATA_PLANE_GRAPHQL_ENABLED={}",
        if input.graphql_enabled {
            "true"
        } else {
            "false"
        }
    ));
    lines.push(
        crate::tenant_runtime::render_systemd_env_line_double_quoted(
            "DATA_PLANE_GRAPHQL_ALLOWLIST_MODE",
            &input.graphql_allowlist_mode,
        )?,
    );
    if !input.graphql_allowed_operations.is_empty() {
        let serialized =
            serde_json::to_string(&input.graphql_allowed_operations).map_err(|e| e.to_string())?;
        lines.push(
            crate::tenant_runtime::render_systemd_env_line_double_quoted(
                "DATA_PLANE_GRAPHQL_ALLOWED_OPERATIONS",
                &serialized,
            )?,
        );
    }

    Ok(format!("{}\n", lines.join("\n")))
}

pub fn data_plane_config_revision(project_ref: &str, env_content: &str) -> String {
    let digest = Sha256::digest(format!("{project_ref}\n{env_content}").as_bytes());
    hex::encode(digest)
}

pub fn data_plane_desired_state(row: Option<&ProjectDataPlaneRow>) -> DataPlaneDesiredState {
    match row.and_then(|r| r.dataplane_desired.as_deref()) {
        Some("running") => DataPlaneDesiredState::Running,
        _ => DataPlaneDesiredState::Stopped,
    }
}

pub fn resolve_active_data_plane(cfg: &Value) -> ActiveDataPlane {
    match cfg
        .as_object()
        .and_then(|o| o.get("active_data_plane"))
        .and_then(Value::as_str)
    {
        Some("dataplane") => ActiveDataPlane::Dataplane,
        _ => ActiveDataPlane::Postrust,
    }
}

pub fn resolve_u16_port(val: Option<&Value>) -> Option<u16> {
    match val? {
        Value::Number(n) => n
            .as_u64()
            .and_then(|v| u16::try_from(v).ok())
            .filter(|p| *p > 0),
        Value::String(s) => s.trim().parse::<u16>().ok().filter(|p| *p > 0),
        _ => None,
    }
}

pub fn resolve_postrust_port(cfg: &Value) -> Option<u16> {
    let obj = cfg.as_object()?;
    resolve_u16_port(obj.get("postrust_port"))
        .or_else(|| resolve_u16_port(obj.get("postgrest_port")))
}

pub fn resolve_data_plane_port(cfg: &Value) -> Option<u16> {
    resolve_u16_port(cfg.as_object()?.get("dataplane_port"))
}

pub fn compose_data_plane_runtime_status(
    project_ref: &str,
    row: Option<&ProjectDataPlaneRow>,
    actual: SystemdActualState,
    health: DataPlaneHealth,
    enabled: bool,
    provisioned_override: Option<bool>,
) -> DataPlaneRuntimeStatus {
    let last_error = if let Some(err) = row
        .and_then(|r| r.dataplane_last_error.as_deref())
        .filter(|s| !s.is_empty())
    {
        Some(err.to_owned())
    } else if actual == SystemdActualState::Running && health == DataPlaneHealth::Unhealthy {
        Some("Data plane unit is active but /health did not report healthy".to_owned())
    } else {
        None
    };

    let cfg = row.map(|r| &r.config).unwrap_or(&Value::Null);
    let port = row
        .and_then(|r| r.dataplane_port)
        .or_else(|| resolve_data_plane_port(cfg));
    let config_revision = cfg
        .as_object()
        .and_then(|o| o.get("dataplane_config_revision"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let provisioned = provisioned_override.unwrap_or(port.is_some());

    DataPlaneRuntimeStatus {
        component: "dataplane".to_owned(),
        desired: data_plane_desired_state(row),
        actual,
        health,
        port,
        unit: data_plane_unit(project_ref),
        last_error,
        updated_at: row.and_then(|r| r.dataplane_updated_at.clone()),
        enabled,
        provisioned,
        active_data_plane: resolve_active_data_plane(cfg),
        config_revision,
    }
}

pub struct DataPlaneHostEngine {
    pub pg_pool: Option<Pool>,
    pub http: reqwest::Client,
    pub gateway_admin_url: String,
    pub gateway_admin_token: Option<String>,
}

impl DataPlaneHostEngine {
    pub fn from_env(pg_pool: Option<Pool>) -> Self {
        let default_gw = format!("{}127.0.0.1:2019", "http://");
        Self {
            pg_pool,
            http: reqwest::Client::builder()
                .timeout(Duration::from_millis(2500))
                .build()
                .expect("dataplane http client"),
            gateway_admin_url: std::env::var("SUPACLOUD_GATEWAY_ADMIN_URL")
                .or_else(|_| std::env::var("PINGAP_ADMIN_URL"))
                .unwrap_or(default_gw),
            gateway_admin_token: std::env::var("SUPACLOUD_GATEWAY_ADMIN_TOKEN")
                .or_else(|_| std::env::var("PINGAP_ADMIN_TOKEN"))
                .ok()
                .filter(|s| !s.trim().is_empty()),
        }
    }

    pub fn is_enabled(&self) -> bool {
        std::env::var("DATA_PLANE_ENABLED")
            .ok()
            .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
    }

    fn runtime_dir(&self) -> PathBuf {
        PathBuf::from(
            std::env::var("SUPACLOUD_DATAPLANE_RUNTIME_DIR")
                .or_else(|_| std::env::var("DATA_PLANE_RUNTIME_DIR"))
                .unwrap_or_else(|_| "/etc/supacloud/dataplane".to_owned()),
        )
    }

    fn port_base(&self) -> u16 {
        std::env::var("DATA_PLANE_PORT_BASE")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(3400)
    }

    fn db_pool_max(&self) -> u32 {
        std::env::var("DATA_PLANE_DB_POOL")
            .ok()
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(4)
    }

    fn template_options(&self) -> DataPlaneSystemdTemplateOptions {
        DataPlaneSystemdTemplateOptions {
            runtime_dir: self.runtime_dir().display().to_string(),
            bun_binary: std::env::var("DATA_PLANE_BUN_BIN")
                .unwrap_or_else(|_| "/usr/local/bin/bun".to_owned()),
            entrypoint: std::env::var("DATA_PLANE_ENTRYPOINT")
                .unwrap_or_else(|_| "/usr/local/libexec/supacloud/dataplane-main.js".to_owned()),
            memory_max: std::env::var("DATA_PLANE_MEMORY_MAX")
                .unwrap_or_else(|_| "512M".to_owned()),
            cpu_weight: std::env::var("DATA_PLANE_CPU_WEIGHT")
                .ok()
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(40),
            worker_supervisor_uds_path: std::env::var("WORKER_SUPERVISOR_UDS_PATH")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    crate::systemd_templates::DEFAULT_WORKER_SUPERVISOR_UDS_PATH.to_owned()
                }),
        }
    }

    async fn pool(&self) -> Result<&Pool, DataPlaneError> {
        self.pg_pool
            .as_ref()
            .ok_or_else(|| DataPlaneError::Internal("DATABASE_URL pool not configured".to_owned()))
    }

    async fn read_row(
        &self,
        project_ref: &str,
    ) -> Result<Option<ProjectDataPlaneRow>, DataPlaneError> {
        let client = self
            .pool()
            .await?
            .get()
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        let row_opt = client
            .query_opt(
                "SELECT status,
                        dataplane_desired,
                        dataplane_actual,
                        dataplane_health,
                        dataplane_port,
                        dataplane_last_error,
                        to_char(dataplane_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_iso,
                        COALESCE(config, '{}'::jsonb) AS cfg
                 FROM projects
                 WHERE ref = $1 AND deleted_at IS NULL
                 LIMIT 1",
                &[&project_ref],
            )
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        let Some(r) = row_opt else {
            return Ok(None);
        };
        let port_i32: Option<i32> = r.try_get("dataplane_port").ok().flatten();
        Ok(Some(ProjectDataPlaneRow {
            status: r.try_get("status").ok().flatten(),
            dataplane_desired: r.try_get("dataplane_desired").ok().flatten(),
            dataplane_actual: r.try_get("dataplane_actual").ok().flatten(),
            dataplane_health: r.try_get("dataplane_health").ok().flatten(),
            dataplane_port: port_i32
                .and_then(|p| u16::try_from(p).ok())
                .filter(|p| *p > 0),
            dataplane_last_error: r.try_get("dataplane_last_error").ok().flatten(),
            dataplane_updated_at: r.try_get("updated_iso").ok().flatten(),
            config: r.try_get("cfg").unwrap_or_else(|_| json!({})),
        }))
    }

    async fn list_occupied_ports(&self, exclude_ref: &str) -> Result<Vec<u16>, DataPlaneError> {
        let client = self
            .pool()
            .await?
            .get()
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        let rows = client
            .query(
                "SELECT ref, dataplane_port, postrust_port, COALESCE(config, '{}'::jsonb) AS cfg
                 FROM projects
                 WHERE deleted_at IS NULL",
                &[],
            )
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        let mut ports = Vec::new();
        for r in rows {
            let row_ref: String = r.get("ref");
            let dp_col: Option<i32> = r.try_get("dataplane_port").ok().flatten();
            let pr_col: Option<i32> = r.try_get("postrust_port").ok().flatten();
            let cfg: Value = r.try_get("cfg").unwrap_or_else(|_| json!({}));
            if let Some(p) = pr_col
                .and_then(|v| u16::try_from(v).ok())
                .filter(|p| *p > 0)
            {
                ports.push(p);
            }
            if let Some(obj) = cfg.as_object() {
                for key in ["postrust_port", "postgrest_port", "gotrue_port"] {
                    if let Some(p) = resolve_u16_port(obj.get(key)) {
                        ports.push(p);
                    }
                }
                if row_ref != exclude_ref {
                    if let Some(p) = dp_col
                        .and_then(|v| u16::try_from(v).ok())
                        .filter(|p| *p > 0)
                    {
                        ports.push(p);
                    }
                    if let Some(p) = resolve_u16_port(obj.get("dataplane_port")) {
                        ports.push(p);
                    }
                }
            }
        }
        Ok(ports)
    }

    async fn observe_unit(&self, unit: &str) -> SystemdActualState {
        match run_systemctl_async(&["is-active".to_owned(), unit.to_owned()]).await {
            Ok(res) => map_systemd_unit_state(&res.stdout),
            Err(_) => SystemdActualState::Stopped,
        }
    }

    async fn probe_health(&self, port: Option<u16>) -> DataPlaneHealth {
        let Some(p) = port else {
            return DataPlaneHealth::Unknown;
        };
        let url = format!("{}127.0.0.1:{p}/health", "http://");
        match self.http.get(url).send().await {
            Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                Ok(v) if v.get("status").and_then(Value::as_str) == Some("healthy") => {
                    DataPlaneHealth::Healthy
                }
                _ => DataPlaneHealth::Unhealthy,
            },
            _ => DataPlaneHealth::Unhealthy,
        }
    }

    async fn persist_observation(
        &self,
        project_ref: &str,
        actual: SystemdActualState,
        health: DataPlaneHealth,
        last_error: Option<&str>,
    ) -> Result<(), DataPlaneError> {
        let client = self
            .pool()
            .await?
            .get()
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        let health_str = match health {
            DataPlaneHealth::Healthy => "healthy",
            DataPlaneHealth::Unhealthy => "unhealthy",
            DataPlaneHealth::Unknown => "unknown",
        };
        client
            .execute(
                "UPDATE projects
                 SET dataplane_actual = $2,
                     dataplane_health = $3,
                     dataplane_last_error = $4,
                     dataplane_updated_at = NOW()
                 WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref, &actual.as_str(), &health_str, &last_error],
            )
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        Ok(())
    }

    async fn set_desired_state(
        &self,
        project_ref: &str,
        desired: DataPlaneDesiredState,
        clear_error: bool,
    ) -> Result<(), DataPlaneError> {
        let client = self
            .pool()
            .await?
            .get()
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        let desired_str = match desired {
            DataPlaneDesiredState::Running => "running",
            DataPlaneDesiredState::Stopped => "stopped",
        };
        let sql = if clear_error {
            "UPDATE projects
             SET dataplane_desired = $2,
                 dataplane_last_error = NULL,
                 dataplane_updated_at = NOW()
             WHERE ref = $1 AND deleted_at IS NULL"
        } else {
            "UPDATE projects
             SET dataplane_desired = $2,
                 dataplane_updated_at = NOW()
             WHERE ref = $1 AND deleted_at IS NULL"
        };
        client
            .execute(sql, &[&project_ref, &desired_str])
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        Ok(())
    }

    async fn persist_active_data_plane(
        &self,
        project_ref: &str,
        active: ActiveDataPlane,
        extra: Map<String, Value>,
    ) -> Result<Value, DataPlaneError> {
        let client = self
            .pool()
            .await?
            .get()
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        let mut patch = extra;
        patch.insert(
            "active_data_plane".to_owned(),
            Value::String(match active {
                ActiveDataPlane::Dataplane => "dataplane".to_owned(),
                ActiveDataPlane::Postrust => "postrust".to_owned(),
            }),
        );
        let patch_val = Value::Object(patch);
        let sql = if active == ActiveDataPlane::Postrust {
            "UPDATE projects
             SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb,
                 postrust_desired = 'running',
                 dataplane_updated_at = NOW()
             WHERE ref = $1 AND deleted_at IS NULL
             RETURNING config"
        } else {
            "UPDATE projects
             SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb,
                 dataplane_updated_at = NOW()
             WHERE ref = $1 AND deleted_at IS NULL
             RETURNING config"
        };
        let row = client
            .query_opt(sql, &[&project_ref, &patch_val])
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        Ok(row
            .and_then(|r| r.try_get("config").ok())
            .unwrap_or_else(|| json!({})))
    }

    async fn reconcile_gateway(&self, project_ref: &str) -> Result<(), String> {
        let url = format!(
            "{}/api/v1/reconcile",
            self.gateway_admin_url.trim_end_matches('/')
        );
        let mut req = self
            .http
            .post(url)
            .json(&json!({ "project_ref": project_ref }));
        if let Some(ref tok) = self.gateway_admin_token {
            req = req.bearer_auth(tok);
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(format!("Edge gateway reconcile failed: {body}"));
        }
        Ok(())
    }

    fn write_env_file(&self, project_ref: &str, content: &str) -> Result<PathBuf, DataPlaneError> {
        let target = data_plane_env_path(project_ref, &self.runtime_dir())
            .map_err(DataPlaneError::Internal)?;
        if let Some(dir) = target.parent() {
            fs::create_dir_all(dir).map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        }
        let tmp = target.with_extension(format!("env.tmp-{}", Uuid::new_v4()));
        fs::write(&tmp, content.as_bytes()).map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp, &target).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            DataPlaneError::Internal(e.to_string())
        })?;
        Ok(target)
    }

    async fn install_systemd_template(&self) -> Result<(), DataPlaneError> {
        let rendered = render_dataplane_systemd_template(&self.template_options());
        let target = Path::new(SYSTEMD_TEMPLATE_PATH);
        let current = fs::read_to_string(target).unwrap_or_default();
        if current.trim() == rendered.trim() {
            return Ok(());
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        }
        let tmp = target.with_extension(format!("service.tmp-{}", Uuid::new_v4()));
        fs::write(&tmp, format!("{rendered}\n"))
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o644));
        }
        fs::rename(&tmp, target).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            DataPlaneError::Internal(e.to_string())
        })?;
        let _ = run_systemctl_async(&["daemon-reload".to_owned()]).await;
        Ok(())
    }

    async fn wait_for_health(
        &self,
        project_ref: &str,
        port: u16,
    ) -> (SystemdActualState, DataPlaneHealth) {
        let unit = data_plane_unit(project_ref);
        let mut actual = self.observe_unit(&unit).await;
        let mut health = self.probe_health(Some(port)).await;
        for _ in 1..15 {
            if actual == SystemdActualState::Running && health == DataPlaneHealth::Healthy {
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
            actual = self.observe_unit(&unit).await;
            health = self.probe_health(Some(port)).await;
        }
        (actual, health)
    }

    pub async fn status(
        &self,
        project_ref: &str,
        persist: bool,
    ) -> Result<DataPlaneRuntimeStatus, DataPlaneError> {
        let row = self
            .read_row(project_ref)
            .await?
            .ok_or_else(|| DataPlaneError::NotFound(format!("Project {project_ref} not found")))?;
        let port = row
            .dataplane_port
            .or_else(|| resolve_data_plane_port(&row.config));
        let actual = self.observe_unit(&data_plane_unit(project_ref)).await;
        let health = self.probe_health(port).await;
        let has_env =
            data_plane_env_path(project_ref, &self.runtime_dir()).is_ok_and(|p| p.is_file());
        let provisioned = port.is_some() && has_env;
        let status = compose_data_plane_runtime_status(
            project_ref,
            Some(&row),
            actual,
            health,
            self.is_enabled(),
            Some(provisioned),
        );
        if persist {
            self.persist_observation(project_ref, actual, health, status.last_error.as_deref())
                .await?;
        }
        Ok(status)
    }

    pub async fn provision(
        &self,
        project_ref: &str,
        input: DataPlaneProvisionInput,
    ) -> Result<DataPlaneProvisionResult, DataPlaneError> {
        if !self.is_enabled() {
            return Err(DataPlaneError::disabled());
        }
        let row = self
            .read_row(project_ref)
            .await?
            .ok_or_else(|| DataPlaneError::NotFound(format!("Project {project_ref} not found")))?;
        let occupied = self.list_occupied_ports(project_ref).await?;
        let existing_port = row
            .dataplane_port
            .or_else(|| resolve_data_plane_port(&row.config));
        let port = match existing_port {
            Some(p) if !occupied.contains(&p) => p,
            _ => allocate_data_plane_port(
                project_ref,
                &occupied,
                self.port_base(),
                DATA_PLANE_PORT_RANGE_SIZE,
            )
            .map_err(DataPlaneError::Internal)?,
        };

        let pg_host = std::env::var("PG_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
        let pg_port = std::env::var("PG_PORT").unwrap_or_else(|_| "6432".to_owned());
        let auth_role = format!("authenticator_{project_ref}");
        let include_pgmq = match input.include_pgmq_public {
            Some(b) => b,
            None => crate::tenant_runtime_sql::probe_pgmq_public_schema(
                &pg_host,
                &pg_port,
                &auth_role,
                &input.db_password,
                &input.db_name,
            )
            .await
            .unwrap_or(false),
        };

        let mut schemas = vec!["public".to_owned(), "storage".to_owned()];
        if include_pgmq {
            schemas.push("pgmq_public".to_owned());
        }
        for cs in &input.custom_schemas {
            if !cs.trim().is_empty() && !schemas.contains(cs) {
                schemas.push(cs.clone());
            }
        }

        let db_uri = crate::tenant_runtime::build_postgres_uri(
            "postgres",
            &auth_role,
            &input.db_password,
            &pg_host,
            &pg_port,
            &input.db_name,
        )
        .map_err(DataPlaneError::Internal)?;

        let env_content = render_data_plane_env(&DataPlaneEnvInput {
            project_ref: project_ref.to_owned(),
            port,
            database_uri: db_uri,
            jwt_secret: input.jwt_secret,
            jwt_jwks: input.jwt_jwks,
            schemas: schemas.clone(),
            max_rows: 1000,
            db_pool_max: self.db_pool_max(),
            graphql_enabled: true,
            graphql_allowlist_mode: input
                .graphql_allowlist_mode
                .unwrap_or_else(|| "off".to_owned()),
            graphql_allowed_operations: input.graphql_allowed_operations,
        })
        .map_err(DataPlaneError::Internal)?;
        let revision = data_plane_config_revision(project_ref, &env_content);
        let env_path = self.write_env_file(project_ref, &env_content)?;
        self.install_systemd_template().await?;

        let client = self
            .pool()
            .await?
            .get()
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;
        let patch = json!({
            "dataplane_port": port,
            "dataplane_config_revision": revision,
        });
        let port_i32 = i32::from(port);
        client
            .execute(
                "UPDATE projects
                 SET dataplane_port = $2,
                     config = COALESCE(config, '{}'::jsonb) || $3::jsonb,
                     dataplane_updated_at = NOW()
                 WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref, &port_i32, &patch],
            )
            .await
            .map_err(|e| DataPlaneError::Internal(e.to_string()))?;

        Ok(DataPlaneProvisionResult {
            component: "dataplane".to_owned(),
            project_ref: project_ref.to_owned(),
            port,
            env_path: env_path.display().to_string(),
            unit: data_plane_unit(project_ref),
            revision,
            schemas,
        })
    }

    pub async fn start(&self, project_ref: &str) -> Result<DataPlaneRuntimeStatus, DataPlaneError> {
        if !self.is_enabled() {
            return Err(DataPlaneError::disabled());
        }
        let has_env =
            data_plane_env_path(project_ref, &self.runtime_dir()).is_ok_and(|p| p.is_file());
        if !has_env {
            return Err(DataPlaneError::not_provisioned("start"));
        }
        let row = self.read_row(project_ref).await?;
        let port = row.as_ref().and_then(|r| {
            r.dataplane_port
                .or_else(|| resolve_data_plane_port(&r.config))
        });
        let Some(port) = port else {
            return Err(DataPlaneError::not_provisioned("start"));
        };

        let unit = data_plane_unit(project_ref);
        self.set_desired_state(project_ref, DataPlaneDesiredState::Running, true)
            .await?;
        let _ = run_systemctl_async(&["reset-failed".to_owned(), unit.clone()]).await;
        let _ = run_systemctl_async(&["enable".to_owned(), unit.clone()]).await;
        let start_res = run_systemctl_async(&["start".to_owned(), unit.clone()])
            .await
            .map_err(DataPlaneError::Internal)?;

        let (actual, health) = self.wait_for_health(project_ref, port).await;
        let last_err = if start_res.exit_code != 0 && actual != SystemdActualState::Running {
            Some(if start_res.stderr.trim().is_empty() {
                format!("systemctl start {unit} exited with {}", start_res.exit_code)
            } else {
                start_res.stderr.trim().to_owned()
            })
        } else if actual == SystemdActualState::Running && health != DataPlaneHealth::Healthy {
            Some("Data plane unit is active but /health did not report healthy".to_owned())
        } else {
            None
        };
        self.persist_observation(project_ref, actual, health, last_err.as_deref())
            .await?;
        if actual != SystemdActualState::Running || health != DataPlaneHealth::Healthy {
            return Err(DataPlaneError::Unavailable {
                code: DataPlaneUnavailableCode::Unhealthy,
                message: last_err
                    .unwrap_or_else(|| format!("Data plane {unit} did not become healthy")),
            });
        }
        self.status(project_ref, false).await
    }

    pub async fn restart(
        &self,
        project_ref: &str,
        provision_input: Option<DataPlaneProvisionInput>,
    ) -> Result<DataPlaneRuntimeStatus, DataPlaneError> {
        if !self.is_enabled() {
            return Err(DataPlaneError::disabled());
        }
        let has_env =
            data_plane_env_path(project_ref, &self.runtime_dir()).is_ok_and(|p| p.is_file());
        if !has_env {
            return Err(DataPlaneError::not_provisioned("restart"));
        }
        let row = self.read_row(project_ref).await?;
        let existing_port = row.as_ref().and_then(|r| {
            r.dataplane_port
                .or_else(|| resolve_data_plane_port(&r.config))
        });
        let Some(mut port) = existing_port else {
            return Err(DataPlaneError::not_provisioned("restart"));
        };
        if let Some(inp) = provision_input {
            let provisioned = self.provision(project_ref, inp).await?;
            port = provisioned.port;
        }
        let unit = data_plane_unit(project_ref);
        self.set_desired_state(project_ref, DataPlaneDesiredState::Running, true)
            .await?;
        let restart_res = run_systemctl_async(&["restart".to_owned(), unit.clone()])
            .await
            .map_err(DataPlaneError::Internal)?;
        let (actual, health) = self.wait_for_health(project_ref, port).await;
        let last_err = if restart_res.exit_code != 0 && actual != SystemdActualState::Running {
            Some(if restart_res.stderr.trim().is_empty() {
                format!(
                    "systemctl restart {unit} exited with {}",
                    restart_res.exit_code
                )
            } else {
                restart_res.stderr.trim().to_owned()
            })
        } else if actual == SystemdActualState::Running && health != DataPlaneHealth::Healthy {
            Some("Data plane unit is active but /health did not report healthy".to_owned())
        } else {
            None
        };
        self.persist_observation(project_ref, actual, health, last_err.as_deref())
            .await?;
        if actual != SystemdActualState::Running || health != DataPlaneHealth::Healthy {
            return Err(DataPlaneError::Unavailable {
                code: DataPlaneUnavailableCode::Unhealthy,
                message: last_err.unwrap_or_else(|| {
                    format!("Data plane {unit} did not become healthy after restart")
                }),
            });
        }
        self.status(project_ref, false).await
    }

    pub async fn stop(
        &self,
        project_ref: &str,
        force: bool,
    ) -> Result<DataPlaneRuntimeStatus, DataPlaneError> {
        let row = self.read_row(project_ref).await?;
        if !force
            && row
                .as_ref()
                .is_some_and(|r| resolve_active_data_plane(&r.config) == ActiveDataPlane::Dataplane)
        {
            return Err(DataPlaneError::Unavailable {
                code: DataPlaneUnavailableCode::ActiveTraffic,
                message:
                    "Cannot stop data plane while live traffic is routed to it; run rollback first"
                        .to_owned(),
            });
        }
        let unit = data_plane_unit(project_ref);
        self.set_desired_state(project_ref, DataPlaneDesiredState::Stopped, false)
            .await?;
        let stop_res = run_systemctl_async(&["stop".to_owned(), unit.clone()])
            .await
            .map_err(DataPlaneError::Internal)?;
        let _ = run_systemctl_async(&["disable".to_owned(), unit.clone()]).await;
        let status = self.status(project_ref, true).await?;
        if stop_res.exit_code != 0 && status.actual == SystemdActualState::Running {
            return Err(DataPlaneError::Internal(format!(
                "Data plane unit {unit} did not stop"
            )));
        }
        Ok(status)
    }

    pub async fn cutover(
        &self,
        project_ref: &str,
    ) -> Result<DataPlaneCutoverResult, DataPlaneError> {
        if !self.is_enabled() {
            return Err(DataPlaneError::disabled());
        }
        let has_env =
            data_plane_env_path(project_ref, &self.runtime_dir()).is_ok_and(|p| p.is_file());
        if !has_env {
            return Err(DataPlaneError::Unavailable {
                code: DataPlaneUnavailableCode::NotProvisioned,
                message: "Data plane cutover requires provisioning configuration generation and port persistence first".to_owned(),
            });
        }
        let row = self
            .read_row(project_ref)
            .await?
            .ok_or_else(|| DataPlaneError::NotFound(format!("Project {project_ref} not found")))?;
        let dp_port = row
            .dataplane_port
            .or_else(|| resolve_data_plane_port(&row.config))
            .ok_or_else(|| DataPlaneError::Unavailable {
                code: DataPlaneUnavailableCode::NotProvisioned,
                message: "Data plane cutover requires provisioning configuration generation and port persistence first".to_owned(),
            })?;
        let actual = self.observe_unit(&data_plane_unit(project_ref)).await;
        let health = self.probe_health(Some(dp_port)).await;
        if actual != SystemdActualState::Running || health != DataPlaneHealth::Healthy {
            return Err(DataPlaneError::Unavailable {
                code: DataPlaneUnavailableCode::Unhealthy,
                message: format!(
                    "Data plane must be running and healthy before cutover (actual={}, health={:?})",
                    actual.as_str(),
                    health
                ),
            });
        }
        let pgrst_port = resolve_postrust_port(&row.config).ok_or_else(|| {
            DataPlaneError::Internal(format!(
                "Project {project_ref} is missing authoritative Postrust/GoTrue ports for gateway cutover"
            ))
        })?;
        let _gotrue_port = resolve_u16_port(row.config.as_object().and_then(|o| o.get("gotrue_port")))
            .ok_or_else(|| {
                DataPlaneError::Internal(format!(
                    "Project {project_ref} is missing authoritative Postrust/GoTrue ports for gateway cutover"
                ))
            })?;

        let op_id = Uuid::new_v4().to_string();
        let now_iso = iso_now();
        let mut meta = Map::new();
        meta.insert("dataplane_port".to_owned(), json!(dp_port));
        meta.insert("dataplane_cutover_at".to_owned(), json!(now_iso));
        meta.insert("dataplane_operation_id".to_owned(), json!(op_id));
        self.persist_active_data_plane(project_ref, ActiveDataPlane::Dataplane, meta)
            .await?;

        if let Err(gw_err) = self.reconcile_gateway(project_ref).await {
            let mut revert_meta = Map::new();
            revert_meta.insert("dataplane_cutover_reverted_at".to_owned(), json!(iso_now()));
            let _ = self
                .persist_active_data_plane(project_ref, ActiveDataPlane::Postrust, revert_meta)
                .await;
            return Err(DataPlaneError::Internal(format!(
                "Gateway cutover to data plane failed; reverted active_data_plane to postrust: {gw_err}"
            )));
        }

        Ok(DataPlaneCutoverResult {
            operation_id: op_id,
            project_ref: project_ref.to_owned(),
            active_data_plane: "dataplane".to_owned(),
            dataplane_port: dp_port,
            postrust_port: pgrst_port,
            rollback_available: true,
        })
    }

    pub async fn rollback(
        &self,
        project_ref: &str,
        stop_data_plane: bool,
    ) -> Result<DataPlaneRollbackResult, DataPlaneError> {
        let row = self
            .read_row(project_ref)
            .await?
            .ok_or_else(|| DataPlaneError::NotFound(format!("Project {project_ref} not found")))?;
        let pgrst_port = resolve_postrust_port(&row.config).ok_or_else(|| {
            DataPlaneError::Internal(format!(
                "Project {project_ref} is missing authoritative Postrust/GoTrue ports for rollback"
            ))
        })?;
        let _gotrue_port =
            resolve_u16_port(row.config.as_object().and_then(|o| o.get("gotrue_port")))
                .ok_or_else(|| {
                    DataPlaneError::Internal(format!(
                "Project {project_ref} is missing authoritative Postrust/GoTrue ports for rollback"
            ))
                })?;

        let op_id = Uuid::new_v4().to_string();
        let mut meta = Map::new();
        meta.insert("dataplane_rolled_back_at".to_owned(), json!(iso_now()));
        meta.insert("dataplane_operation_id".to_owned(), json!(op_id));
        self.persist_active_data_plane(project_ref, ActiveDataPlane::Postrust, meta)
            .await?;

        self.reconcile_gateway(project_ref).await.map_err(|e| {
            DataPlaneError::Internal(format!("Gateway rollback to Postrust failed: {e}"))
        })?;

        let mut stopped = false;
        if stop_data_plane {
            self.stop(project_ref, true).await?;
            stopped = true;
        }

        Ok(DataPlaneRollbackResult {
            operation_id: op_id,
            project_ref: project_ref.to_owned(),
            active_data_plane: "postrust".to_owned(),
            postrust_port: pgrst_port,
            dataplane_stopped: stopped,
        })
    }

    pub async fn sync_config_if_provisioned(
        &self,
        project_ref: &str,
        provision_input: DataPlaneProvisionInput,
    ) -> Result<(bool, bool), DataPlaneError> {
        if !self.is_enabled() {
            return Ok((false, false));
        }
        let Some(row) = self.read_row(project_ref).await? else {
            return Ok((false, false));
        };
        let port = row
            .dataplane_port
            .or_else(|| resolve_data_plane_port(&row.config));
        if port.is_none() {
            return Ok((false, false));
        }
        self.provision(project_ref, provision_input).await?;
        if data_plane_desired_state(Some(&row)) == DataPlaneDesiredState::Running {
            self.restart(project_ref, None).await?;
            return Ok((true, true));
        }
        Ok((true, false))
    }
}

fn iso_now() -> String {
    jiff::Timestamp::now().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dataplane_port_allocation_env_and_status_composition_match_contracts() {
        assert_eq!(
            data_plane_desired_state(None),
            DataPlaneDesiredState::Stopped
        );
        let first = allocate_data_plane_port("proj_alpha", &[], 3400, 200).unwrap();
        assert!((3400..3600).contains(&first));
        assert_eq!(
            allocate_data_plane_port("proj_alpha", &[], 3400, 200).unwrap(),
            first
        );
        let collided = allocate_data_plane_port("proj_alpha", &[first], 3400, 200).unwrap();
        assert_ne!(collided, first);
        let avoid_reserved = allocate_data_plane_port("proj_res", &[4001], 4000, 5).unwrap();
        assert_ne!(avoid_reserved, 4000);

        let db_uri = "postgres://authenticator_proj_env:pw@127.0.0.1:5432/supa_proj_env".to_owned();
        let env = render_data_plane_env(&DataPlaneEnvInput {
            project_ref: "proj_env".to_owned(),
            port: 3412,
            database_uri: db_uri,
            jwt_secret: "super-secret".to_owned(),
            jwt_jwks: Some(r#"{"keys":[{"kty":"EC","crv":"P-256"}]}"#.to_owned()),
            schemas: vec![
                "public".to_owned(),
                "storage".to_owned(),
                "pgmq_public".to_owned(),
            ],
            max_rows: 1000,
            db_pool_max: 4,
            graphql_enabled: true,
            graphql_allowlist_mode: "enforce".to_owned(),
            graphql_allowed_operations: vec![
                json!({"name": "GetOrders", "sha256": "a".repeat(64)}),
            ],
        })
        .unwrap();
        assert!(env.contains("DATA_PLANE_PROJECT_REF=\"proj_env\""));
        assert!(env.contains("DATA_PLANE_PORT=3412"));
        assert!(env.contains("authenticator_proj_env"));
        assert!(env.contains("DATA_PLANE_DB_POOL=4"));
        assert!(env.contains(
            "DATA_PLANE_SCHEMA_RELOAD_CHANNELS=\"pgrst_proj_env,pgrst,supacloud_schema_reload\""
        ));

        assert!(data_plane_env_path("../etc/passwd", Path::new("/tmp")).is_err());

        let row = ProjectDataPlaneRow {
            status: Some("active".to_owned()),
            dataplane_desired: Some("running".to_owned()),
            dataplane_port: Some(3110),
            dataplane_updated_at: Some("2026-11-24T00:00:00.000Z".to_owned()),
            config: json!({}),
            ..Default::default()
        };
        let st = compose_data_plane_runtime_status(
            "proj_abc",
            Some(&row),
            SystemdActualState::Running,
            DataPlaneHealth::Unhealthy,
            true,
            None,
        );
        assert_eq!(st.unit, "supacloud-dataplane@proj_abc");
        assert_eq!(
            st.last_error.as_deref(),
            Some("Data plane unit is active but /health did not report healthy")
        );
    }
}
