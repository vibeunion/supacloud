use crate::platform_ops::{NoopPlatformOps, PlatformOps};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use supacloud_meta_db::vertical_configs::VerticalResource;
use supacloud_meta_db::{
    resolve_project_route_capability, AuditSink, AuthPrincipal, ControlPlaneAuthResolver,
    MetaDbPool, ProjectCatalogEntry,
};
use supacloud_runtime_core::pg_pool::TenantPgPoolRegistry;
use supacloud_runtime_core::security::{format_iso8601_utc_ms, system_time_to_ms};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationItem {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub plan: String,
    pub owner_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationMemberItem {
    pub id: String,
    pub email: String,
    pub role: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationTeamItem {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub description: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecretMetadataItem {
    pub name: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgeFunctionItem {
    pub slug: String,
    pub version: u32,
    pub verify_jwt: bool,
    pub artifact_sha256: String,
    pub size_bytes: usize,
    pub prebundled: bool,
    pub status: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UserDeletionFenceStatus {
    Requested,
    Deleting,
    Deleted,
    Failed,
}

impl UserDeletionFenceStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Requested => "requested",
            Self::Deleting => "deleting",
            Self::Deleted => "deleted",
            Self::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserDeletionFenceRecord {
    pub project_ref: String,
    pub user_id: String,
    pub status: UserDeletionFenceStatus,
    pub should_soft_delete: bool,
    pub operation_id: String,
    pub operation_expires_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotebookItem {
    pub id: String,
    pub project_ref: String,
    pub owner_principal: String,
    pub name: String,
    pub content: String,
    pub revision: i64,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProjectRuntimeMaterialRecord {
    pub jwt_secret: String,
    pub anon_key: String,
    pub service_role_key: String,
    pub publishable_key: String,
    pub secret_key: String,
    pub gotrue_url: Option<String>,
    pub postrust_port: Option<u16>,
    pub gotrue_port: Option<u16>,
    pub site_url: Option<String>,
    pub uri_allow_list: Option<String>,
    pub api_url: Option<String>,
    pub config: serde_json::Value,
}

#[derive(Default)]
pub struct InMemoryBffStore {
    pub organizations: BTreeMap<String, OrganizationItem>,
    pub org_members: BTreeMap<String, Vec<OrganizationMemberItem>>,
    pub org_teams: BTreeMap<String, Vec<OrganizationTeamItem>>,
    pub projects: BTreeMap<String, ProjectCatalogEntry>,
    pub project_api_keys: BTreeMap<String, (String, String)>,
    pub project_runtime_materials: BTreeMap<String, ProjectRuntimeMaterialRecord>,
    pub project_secrets: BTreeMap<String, BTreeMap<String, (String, String)>>,
    pub control_secrets: BTreeMap<String, BTreeMap<(String, String), String>>,
    pub auth_configs: BTreeMap<String, serde_json::Value>,
    pub auth_providers: BTreeMap<String, BTreeMap<String, serde_json::Value>>,
    pub auth_templates: BTreeMap<String, serde_json::Value>,
    pub auth_users: BTreeMap<String, BTreeMap<String, serde_json::Value>>,
    pub auth_user_factors: BTreeMap<(String, String), Vec<serde_json::Value>>,
    pub auth_user_sessions: BTreeMap<(String, String), Vec<serde_json::Value>>,
    pub auth_sso_providers: BTreeMap<String, BTreeMap<String, serde_json::Value>>,
    pub auth_mfa_configs: BTreeMap<String, serde_json::Value>,
    pub auth_hooks: BTreeMap<String, BTreeMap<String, serde_json::Value>>,
    pub auth_oauth_server_configs: BTreeMap<String, serde_json::Value>,
    pub auth_oauth_clients: BTreeMap<String, BTreeMap<String, serde_json::Value>>,
    pub auth_custom_providers: BTreeMap<String, BTreeMap<String, serde_json::Value>>,
    pub auth_sms_configs: BTreeMap<String, serde_json::Value>,
    pub sms_hook_replays: BTreeMap<(String, String), u64>,
    pub auth_wechat_configs: BTreeMap<String, serde_json::Value>,
    pub auth_china_configs: BTreeMap<String, serde_json::Value>,
    pub storage_buckets: BTreeMap<String, BTreeMap<String, serde_json::Value>>,
    pub storage_s3_credentials: BTreeMap<String, BTreeMap<String, serde_json::Value>>,
    pub storage_postprocess_configs: BTreeMap<String, serde_json::Value>,
    pub deletion_fences: BTreeMap<(String, String), UserDeletionFenceRecord>,
    pub functions: BTreeMap<String, BTreeMap<String, EdgeFunctionItem>>,
    pub notebooks: BTreeMap<String, Vec<NotebookItem>>,
    pub ai_gateway_configs: BTreeMap<String, serde_json::Value>,
    pub ai_gateway_config_history: BTreeMap<String, Vec<serde_json::Value>>,
    pub egress_policies: BTreeMap<String, serde_json::Value>,
    pub capacity_policies: BTreeMap<String, serde_json::Value>,
    pub vertical_configs: BTreeMap<(String, String), BTreeMap<String, VerticalResource>>,
}

pub struct ControlBffState {
    pub auth: ControlPlaneAuthResolver,
    pub meta_pool: Option<MetaDbPool>,
    pub database_url: Option<String>,
    pub tenant_pools: TenantPgPoolRegistry,
    pub audit: Arc<dyn AuditSink>,
    pub secrets_encryption_key: String,
    pub edge_runtime_bin: String,
    pub data_gateway_url: String,
    pub opsd_url: String,
    pub gateway_admin_url: String,
    pub gateway_admin_token: Option<String>,
    pub tencent_sms_endpoint: String,
    pub auth_runtime_owner_ref: Option<String>,
    pub master_token: Option<String>,
    pub tenants_dir: PathBuf,
    pub http: reqwest::Client,
    pub proxy_http: reqwest::Client,
    pub ops: Arc<dyn PlatformOps>,
    pub mem: Mutex<InMemoryBffStore>,
}

impl ControlBffState {
    pub fn new(
        auth: ControlPlaneAuthResolver,
        meta_pool: Option<MetaDbPool>,
        audit: Arc<dyn AuditSink>,
        secrets_encryption_key: impl Into<String>,
        edge_runtime_bin: impl Into<String>,
        data_gateway_url: impl Into<String>,
        opsd_url: impl Into<String>,
    ) -> Self {
        let mut store = InMemoryBffStore::default();
        let now_iso = now_utc_iso();
        store.organizations.insert(
            "supacloud".to_owned(),
            OrganizationItem {
                id: "00000000-0000-4000-8000-000000000001".to_owned(),
                name: "SupaCloud".to_owned(),
                slug: "supacloud".to_owned(),
                plan: "pro".to_owned(),
                owner_id: Some("admin".to_owned()),
                created_at: now_iso,
            },
        );
        let inherited_master = auth.master_token().map(str::to_owned).or_else(|| {
            std::env::var("SUPACLOUD_GOTRUE_OPERATOR_TOKEN")
                .or_else(|_| std::env::var("MASTER_TOKEN"))
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        });
        let auth_runtime_owner_ref = std::env::var("SUPACLOUD_AUTH_RUNTIME_OWNER_REF")
            .or_else(|_| std::env::var("AUTH_RUNTIME_OWNER_REF"))
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let tenants_dir = std::env::var_os("TENANT_CONFIG_DIR")
            .or_else(|| std::env::var_os("SUPACLOUD_TENANTS_DIR"))
            .map_or_else(|| PathBuf::from("/etc/supabase/tenants"), PathBuf::from);
        Self {
            auth,
            meta_pool,
            database_url: None,
            tenant_pools: TenantPgPoolRegistry::new(128, 4, Duration::from_secs(120)),
            audit,
            secrets_encryption_key: secrets_encryption_key.into(),
            edge_runtime_bin: edge_runtime_bin.into(),
            data_gateway_url: data_gateway_url.into(),
            opsd_url: opsd_url.into(),
            gateway_admin_url: std::env::var("SUPACLOUD_GATEWAY_ADMIN_URL")
                .or_else(|_| std::env::var("PINGAP_ADMIN_URL"))
                .or_else(|_| std::env::var("GATEWAY_ADMIN_URL"))
                .ok()
                .map(|v| v.trim().trim_end_matches('/').to_owned())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| format!("{}://127.0.0.1:2019", "http")),
            gateway_admin_token: std::env::var("SUPACLOUD_GATEWAY_ADMIN_TOKEN")
                .or_else(|_| std::env::var("PINGAP_ADMIN_TOKEN"))
                .or_else(|_| std::env::var("GATEWAY_ADMIN_TOKEN"))
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty()),
            tencent_sms_endpoint: std::env::var("SUPACLOUD_TENCENT_SMS_ENDPOINT")
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| "https://sms.tencentcloudapi.com/".to_owned()),
            auth_runtime_owner_ref,
            master_token: inherited_master,
            tenants_dir,
            http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(30))
                .build()
                .expect("control-bff http client"),
            proxy_http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(15))
                .build()
                .expect("control-bff streaming proxy http client"),
            ops: Arc::new(NoopPlatformOps),
            mem: Mutex::new(store),
        }
    }

    pub fn with_platform_ops(mut self, ops: Arc<dyn PlatformOps>) -> Self {
        self.ops = ops;
        self
    }

    pub fn with_database_url(mut self, database_url: Option<String>) -> Self {
        self.database_url = database_url;
        self
    }

    pub fn with_tencent_sms_endpoint(mut self, endpoint: impl Into<String>) -> Self {
        self.tencent_sms_endpoint = endpoint.into();
        self
    }

    pub fn with_auth_runtime_owner_ref(mut self, owner_ref: Option<String>) -> Self {
        self.auth_runtime_owner_ref = owner_ref
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        self
    }

    pub fn with_master_token(mut self, token: Option<String>) -> Self {
        self.master_token = token.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
        self
    }

    pub fn with_tenants_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.tenants_dir = dir.into();
        self
    }

    pub fn with_gateway_admin_url(mut self, url: impl Into<String>) -> Self {
        self.gateway_admin_url = url.into().trim().trim_end_matches('/').to_owned();
        self
    }

    pub fn with_gateway_admin_token(mut self, token: Option<String>) -> Self {
        self.gateway_admin_token = token.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
        self
    }
}

pub fn now_utc_iso() -> String {
    format_iso8601_utc_ms(system_time_to_ms(std::time::SystemTime::now()))
}

pub fn json_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    let msg = message.into();
    (
        status,
        Json(serde_json::json!({
            "error": msg,
            "message": msg,
            "code": code,
        })),
    )
        .into_response()
}

pub async fn authorize_admin(
    state: &ControlBffState,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
) -> Result<AuthPrincipal, Response> {
    let principal = state
        .auth
        .resolve_request(
            method,
            uri.path(),
            headers,
            uri.scheme_str(),
            uri.authority().map(|a| a.as_str()),
        )
        .await
        .map_err(|f| {
            let status = StatusCode::from_u16(f.status).unwrap_or(StatusCode::UNAUTHORIZED);
            json_error(status, &f.status.to_string(), f.error)
        })?;

    match principal {
        AuthPrincipal::Master | AuthPrincipal::Admin { .. } => Ok(principal),
        AuthPrincipal::Project { .. } => Err(json_error(
            StatusCode::FORBIDDEN,
            "403",
            "Admin privileges required",
        )),
    }
}

pub async fn authorize_project_route(
    state: &ControlBffState,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    project_ref: &str,
) -> Result<(AuthPrincipal, &'static str), Response> {
    let principal = state
        .auth
        .resolve_request(
            method,
            uri.path(),
            headers,
            uri.scheme_str(),
            uri.authority().map(|a| a.as_str()),
        )
        .await
        .map_err(|f| {
            let status = StatusCode::from_u16(f.status).unwrap_or(StatusCode::UNAUTHORIZED);
            json_error(status, &f.status.to_string(), f.error)
        })?;

    let capability = resolve_project_route_capability(method, uri.path(), uri.query(), project_ref)
        .unwrap_or(if matches!(*method, Method::GET | Method::HEAD) {
            "project.read"
        } else {
            "project.manage"
        });

    match &principal {
        AuthPrincipal::Master | AuthPrincipal::Admin { .. } => Ok((principal, capability)),
        AuthPrincipal::Project {
            project_ref: tok_ref,
            ..
        } if tok_ref == project_ref => Ok((principal, capability)),
        AuthPrincipal::Project { .. } => Err(json_error(
            StatusCode::FORBIDDEN,
            "403",
            "Project service role or admin privileges required",
        )),
    }
}

impl supacloud_auth_broker::tencent_sms::AuthBrokerState for ControlBffState {
    async fn authorize_project_route(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        project_ref: &str,
    ) -> Result<(), Response> {
        match authorize_project_route(self, method, uri, headers, project_ref).await {
            Ok(_) => Ok(()),
            Err(resp) => Err(resp),
        }
    }

    fn meta_pool(&self) -> Option<&MetaDbPool> {
        self.meta_pool.as_ref()
    }

    fn secrets_encryption_key(&self) -> &str {
        self.secrets_encryption_key.as_str()
    }

    fn tencent_sms_endpoint(&self) -> &str {
        self.tencent_sms_endpoint.as_str()
    }

    fn load_auth_sms_memory(
        &self,
        project_ref: &str,
    ) -> (
        Option<serde_json::Value>,
        Option<serde_json::Map<String, serde_json::Value>>,
    ) {
        let mem = self.mem.lock();
        let sms = mem.auth_sms_configs.get(project_ref).cloned();
        let hooks = mem.auth_hooks.get(project_ref).map(|hooks| {
            hooks
                .iter()
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect::<serde_json::Map<String, serde_json::Value>>()
        });
        (sms, hooks)
    }

    fn persist_auth_sms_memory(
        &self,
        project_ref: &str,
        sms: &serde_json::Value,
        hook: &serde_json::Value,
    ) {
        let mut mem = self.mem.lock();
        mem.auth_sms_configs
            .insert(project_ref.to_owned(), sms.clone());
        mem.auth_hooks
            .entry(project_ref.to_owned())
            .or_default()
            .insert("send_sms_hook".to_owned(), hook.clone());
    }

    fn read_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
    ) -> Option<String> {
        self.mem
            .lock()
            .control_secrets
            .get(project_ref)
            .and_then(|secrets| secrets.get(&(scope.to_owned(), name.to_owned())))
            .cloned()
    }

    fn write_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
        value_encrypted: String,
    ) {
        self.mem
            .lock()
            .control_secrets
            .entry(project_ref.to_owned())
            .or_default()
            .insert((scope.to_owned(), name.to_owned()), value_encrypted);
    }

    fn with_sms_hook_replays<R>(
        &self,
        f: impl FnOnce(&mut BTreeMap<(String, String), u64>) -> R,
    ) -> R {
        let mut mem = self.mem.lock();
        f(&mut mem.sms_hook_replays)
    }
}
