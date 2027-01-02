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
    collaborator_has_capability, resolve_project_route_capability, AuditSink, AuthPrincipal,
    CollaboratorRole, ControlPlaneAuthResolver, MetaDbPool, ProjectCatalogEntry,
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
    pub project_collaborators: BTreeMap<(String, String), ProjectCollaboratorGrant>,
    pub jit_issued_credentials:
        BTreeMap<String, Vec<crate::project_jit_credentials::IssuedJitCredentialRecord>>,
    pub pgmq_queues: BTreeMap<(String, String), crate::project_pgmq_queues::InMemoryPgmqQueue>,
    pub mqtt_credentials:
        BTreeMap<String, Vec<crate::project_mqtt_auth::IssuedMqttCredentialRecord>>,
}

pub type ProjectCollaboratorGrant = (CollaboratorRole, bool, Option<Vec<String>>);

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
    pub ferriskey_url: Option<String>,
    pub gateway_admin_url: String,
    pub gateway_admin_token: Option<String>,
    pub tencent_sms_endpoint: String,
    pub captcha_verify_url_override: Option<String>,
    pub wechat_api_base: String,
    pub wechat_open_base: String,
    pub auth_runtime_owner_ref: Option<String>,
    pub master_token: Option<String>,
    pub tenants_dir: PathBuf,
    pub http: reqwest::Client,
    pub proxy_http: reqwest::Client,
    pub jit_public_host: String,
    pub jit_backend: Arc<dyn crate::project_jit_credentials::JitBindingBackend>,
    pub mqtt_config: crate::project_mqtt_auth::MqttBrokerRuntimeConfig,
    pub ops: Arc<dyn PlatformOps>,
    pub cluster_mesh: Option<Arc<supacloud_runtime_core::cluster_mesh::PeerMeshNode>>,
    pub cluster_cas: Option<Arc<supacloud_runtime_core::cluster_cas::LocalCasMaterializer>>,
    pub cluster_leases:
        Option<Arc<dyn supacloud_runtime_core::cluster_lease::ClusterSingletonLeaseStore>>,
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
            ferriskey_url: std::env::var("SUPACLOUD_FERRISKEY_URL")
                .ok()
                .map(|v| v.trim().trim_end_matches('/').to_owned())
                .filter(|v| !v.is_empty()),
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
            captcha_verify_url_override: std::env::var("SUPACLOUD_CAPTCHA_VERIFY_URL_OVERRIDE")
                .ok()
                .map(|v| v.trim().trim_end_matches('/').to_owned())
                .filter(|v| !v.is_empty()),
            wechat_api_base: std::env::var(supacloud_auth_broker::wechat::WECHAT_API_BASE_ENV)
                .ok()
                .map(|v| v.trim().trim_end_matches('/').to_owned())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| {
                    supacloud_auth_broker::wechat::DEFAULT_WECHAT_API_BASE.to_owned()
                }),
            wechat_open_base: std::env::var(supacloud_auth_broker::wechat::WECHAT_OPEN_BASE_ENV)
                .ok()
                .map(|v| v.trim().trim_end_matches('/').to_owned())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| {
                    supacloud_auth_broker::wechat::DEFAULT_WECHAT_OPEN_BASE.to_owned()
                }),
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
            jit_public_host: std::env::var("SUPACLOUD_JIT_PUBLIC_HOST")
                .or_else(|_| std::env::var("JIT_GATEWAY_BIND_HOST"))
                .ok()
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| "127.0.0.1".to_owned()),
            jit_backend: {
                let bind_host = std::env::var("JIT_GATEWAY_BIND_HOST")
                    .unwrap_or_else(|_| "127.0.0.1".to_owned());
                let upstream_host = std::env::var("JIT_GATEWAY_UPSTREAM_HOST")
                    .unwrap_or_else(|_| "127.0.0.1".to_owned());
                let upstream_port = std::env::var("JIT_GATEWAY_UPSTREAM_PORT")
                    .ok()
                    .and_then(|p| p.parse::<u16>().ok())
                    .unwrap_or(5432);
                let manager = Arc::new(supacloud_jit_gateway::GatewayManager::new(
                    bind_host,
                    upstream_host,
                    upstream_port,
                ));
                let control_url = std::env::var("SUPACLOUD_JIT_GATEWAY_CONTROL_URL").ok();
                let control_token = std::env::var("JIT_GATEWAY_CONTROL_TOKEN").ok();
                let jit_http = reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(Duration::from_secs(10))
                    .build()
                    .expect("control-bff jit client");
                Arc::new(crate::project_jit_credentials::LiveJitGatewayBackend::new(
                    manager,
                    control_url,
                    control_token,
                    jit_http,
                ))
            },
            mqtt_config: crate::project_mqtt_auth::MqttBrokerRuntimeConfig::from_env(),
            ops: Arc::new(NoopPlatformOps),
            cluster_mesh: None,
            cluster_cas: None,
            cluster_leases: None,
            mem: Mutex::new(store),
        }
    }

    pub fn with_cluster_mesh(
        mut self,
        mesh: Option<Arc<supacloud_runtime_core::cluster_mesh::PeerMeshNode>>,
    ) -> Self {
        self.cluster_mesh = mesh;
        self
    }

    pub fn with_cluster_cas(
        mut self,
        cas: Option<Arc<supacloud_runtime_core::cluster_cas::LocalCasMaterializer>>,
    ) -> Self {
        self.cluster_cas = cas;
        self
    }

    pub fn with_cluster_leases(
        mut self,
        leases: Option<Arc<dyn supacloud_runtime_core::cluster_lease::ClusterSingletonLeaseStore>>,
    ) -> Self {
        self.cluster_leases = leases;
        self
    }

    /// Publishes a signed `DataPlaneSnapshot` into PostgreSQL CAS (if attached) and
    /// wakes all remote `data-gateway` peers via [`PeerMeshNode`] in sub-millisecond time.
    pub async fn publish_snapshot_to_cluster(
        &self,
        generation: u64,
        signed_snapshot_bytes: bytes::Bytes,
    ) -> Result<usize, String> {
        if let Some(ref cas) = self.cluster_cas {
            let (_, notified) = cas
                .publish_and_broadcast(
                    supacloud_runtime_core::cluster_cas::CasArtifactKind::DataPlaneSnapshot,
                    None,
                    supacloud_runtime_core::cluster_cas::SNAPSHOT_POINTER_KEY,
                    generation,
                    signed_snapshot_bytes,
                    serde_json::json!({ "source": "control-bff" }),
                    self.cluster_mesh.as_deref(),
                )
                .await
                .map_err(|e| e.to_string())?;
            return Ok(notified);
        }
        if let Some(ref mesh) = self.cluster_mesh {
            mesh.set_local_generation(generation);
            let wake = serde_json::to_vec(&serde_json::json!({
                "pointer_key": supacloud_runtime_core::cluster_cas::SNAPSHOT_POINTER_KEY,
                "generation": generation,
            }))
            .unwrap_or_default();
            return Ok(mesh.broadcast(
                supacloud_runtime_core::cluster_mesh::MeshChannel::SnapshotGeneration,
                None,
                supacloud_runtime_core::cluster_cas::SNAPSHOT_POINTER_KEY,
                bytes::Bytes::from(wake),
            ));
        }
        Ok(0)
    }

    /// Broadcasts an administrative gateway config reload signal across attached cluster peers.
    pub fn broadcast_gateway_reload(&self, reason: &str) -> usize {
        let Some(ref mesh) = self.cluster_mesh else {
            return 0;
        };
        let payload =
            serde_json::to_vec(&serde_json::json!({ "reason": reason })).unwrap_or_default();
        mesh.broadcast(
            supacloud_runtime_core::cluster_mesh::MeshChannel::GatewayReload,
            None,
            "gateway:reload",
            bytes::Bytes::from(payload),
        )
    }

    /// Publishes an Edge Function slug bundle (`<slug>.config.json`, `.project-release.json`,
    /// and `.versions/<slug>/<version>/**`) into PostgreSQL CAS (`fn:<project_ref>:<slug>`)
    /// and wakes remote `worker-supervisor` peers in 1-hop via [`PeerMeshNode`].
    /// No-op (`0ns`) when running in single-node mode (`cluster_cas == None`).
    pub async fn publish_function_slug_to_cluster(
        &self,
        functions_root: &std::path::Path,
        project_ref: &str,
        slug: &str,
        active_version: Option<&str>,
        generation: u64,
    ) -> usize {
        let Some(ref cas) = self.cluster_cas else {
            return 0;
        };
        match cas
            .publish_function_slug_bundle(
                functions_root,
                project_ref,
                slug,
                active_version,
                generation,
                self.cluster_mesh.as_deref(),
            )
            .await
        {
            Ok(notified) => notified,
            Err(err) => {
                tracing::warn!(
                    project_ref,
                    slug,
                    %err,
                    "failed to publish Edge Function slug bundle to cluster CAS"
                );
                0
            }
        }
    }

    /// Publishes an atomic multi-function project release archive (`fn_release:<project_ref>`)
    /// into PostgreSQL CAS and wakes remote `worker-supervisor` peers via [`PeerMeshNode`].
    /// No-op (`0ns`) when running in single-node mode (`cluster_cas == None`).
    pub async fn publish_function_release_to_cluster(
        &self,
        functions_root: &std::path::Path,
        project_ref: &str,
        active_members: Vec<(String, String)>,
        generation: u64,
    ) -> usize {
        let Some(ref cas) = self.cluster_cas else {
            return 0;
        };
        match cas
            .publish_project_release_bundle(
                functions_root,
                project_ref,
                active_members,
                generation,
                self.cluster_mesh.as_deref(),
            )
            .await
        {
            Ok(notified) => notified,
            Err(err) => {
                tracing::warn!(
                    project_ref,
                    %err,
                    "failed to publish project Edge Function release archive to cluster CAS"
                );
                0
            }
        }
    }

    pub fn with_mqtt_config(
        mut self,
        mqtt_config: crate::project_mqtt_auth::MqttBrokerRuntimeConfig,
    ) -> Self {
        self.mqtt_config = mqtt_config;
        self
    }

    pub fn with_jit_binding_backend(
        mut self,
        backend: Arc<dyn crate::project_jit_credentials::JitBindingBackend>,
    ) -> Self {
        self.jit_backend = backend;
        self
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

    pub fn with_wechat_api_base(mut self, base: impl Into<String>) -> Self {
        self.wechat_api_base = base.into();
        self
    }

    pub fn with_wechat_open_base(mut self, base: impl Into<String>) -> Self {
        self.wechat_open_base = base.into();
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

    pub fn with_ferriskey_url(mut self, url: Option<String>) -> Self {
        self.ferriskey_url = url
            .map(|s| s.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty());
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
        AuthPrincipal::Master => Ok((principal, capability)),
        AuthPrincipal::Admin { principal_id, .. } => {
            if check_admin_or_collaborator_project_access(
                state,
                principal_id,
                project_ref,
                capability,
            )
            .await?
            {
                Ok((principal, capability))
            } else {
                Err(json_error(
                    StatusCode::FORBIDDEN,
                    "403",
                    format!(
                        "Principal '{principal_id}' lacks required capability '{capability}' on project '{project_ref}'"
                    ),
                ))
            }
        }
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

async fn check_admin_or_collaborator_project_access(
    state: &ControlBffState,
    principal_id: &str,
    project_ref: &str,
    capability: &str,
) -> Result<bool, Response> {
    let actor = principal_id
        .strip_prefix("cli:")
        .unwrap_or(principal_id)
        .trim();
    let root_admin = state.auth.sessions().expected_username().trim();
    if !root_admin.is_empty() && actor.eq_ignore_ascii_case(root_admin) {
        return Ok(true);
    }

    if let Some(pool) = state.meta_pool.as_ref() {
        let client = pool.inner().get().await.map_err(|_| {
            json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "503",
                "Control-plane collaborator authorization database unavailable",
            )
        })?;
        let row = client
            .query_opt(
                "SELECT role, status, capability_allowlist
                 FROM project_collaborators
                 WHERE project_ref = $1
                   AND (lower(principal_id) = lower($2) OR lower(COALESCE(email, '')) = lower($2))
                 LIMIT 1",
                &[&project_ref, &actor],
            )
            .await
            .map_err(|_| {
                json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "503",
                    "Failed to query project collaborator permissions",
                )
            })?;
        if let Some(row) = row {
            let role_raw: String = row.get(0);
            let status_raw: String = row.get(1);
            let allowlist: Option<Vec<String>> = row.get(2);
            if !status_raw.trim().eq_ignore_ascii_case("active") {
                return Ok(false);
            }
            let Some(role) = CollaboratorRole::parse(&role_raw) else {
                return Ok(false);
            };
            return Ok(collaborator_has_capability(
                role,
                allowlist.as_deref(),
                capability,
            ));
        }

        let team_row = client
            .query_opt(
                "SELECT g.role, g.capability_allowlist
                 FROM organization_team_project_grants g
                 JOIN organization_team_members tm ON tm.team_id = g.team_id
                 JOIN organization_members om ON om.id = tm.member_id
                 WHERE g.project_ref = $1
                   AND (lower(om.email) = lower($2) OR lower(COALESCE(om.user_id, '')) = lower($2))
                 LIMIT 1",
                &[&project_ref, &actor],
            )
            .await
            .map_err(|_| {
                json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "503",
                    "Failed to query team project grant permissions",
                )
            })?;
        if let Some(team_row) = team_row {
            let role_raw: String = team_row.get(0);
            let allowlist: Option<Vec<String>> = team_row.get(1);
            let Some(role) = CollaboratorRole::parse(&role_raw) else {
                return Ok(false);
            };
            return Ok(collaborator_has_capability(
                role,
                allowlist.as_deref(),
                capability,
            ));
        }

        return Ok(false);
    }

    let key = (project_ref.to_owned(), actor.to_ascii_lowercase());
    let mem_record = state.mem.lock().project_collaborators.get(&key).cloned();
    if let Some((role, active, allowlist)) = mem_record {
        if !active {
            return Ok(false);
        }
        return Ok(collaborator_has_capability(
            role,
            allowlist.as_deref(),
            capability,
        ));
    }

    Ok(false)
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

impl supacloud_auth_broker::wechat::WechatAuthBrokerState for ControlBffState {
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

    fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    fn wechat_api_base(&self) -> &str {
        self.wechat_api_base.as_str()
    }

    fn wechat_open_base(&self) -> &str {
        self.wechat_open_base.as_str()
    }

    fn load_auth_wechat_memory(&self, project_ref: &str) -> Option<serde_json::Value> {
        self.mem
            .lock()
            .auth_wechat_configs
            .get(project_ref)
            .cloned()
    }

    fn persist_auth_wechat_memory(&self, project_ref: &str, wechat: &serde_json::Value) {
        self.mem
            .lock()
            .auth_wechat_configs
            .insert(project_ref.to_owned(), wechat.clone());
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

    fn delete_control_secret_ciphertext_memory(&self, project_ref: &str, scope: &str, name: &str) {
        if let Some(map) = self.mem.lock().control_secrets.get_mut(project_ref) {
            map.remove(&(scope.to_owned(), name.to_owned()));
        }
    }

    fn upsert_project_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        name: &str,
        value_encrypted: String,
    ) {
        let now = now_utc_iso();
        self.mem
            .lock()
            .project_secrets
            .entry(project_ref.to_owned())
            .or_default()
            .insert(name.to_owned(), (value_encrypted, now));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use supacloud_meta_db::{
        CliSessionRecord, CliSessionScope, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, StudioSessionManager,
    };

    #[tokio::test]
    async fn authorize_project_route_enforces_collaborator_rbac_and_preserves_root_admin() {
        let sessions_store = Arc::new(InMemoryStudioSessionStore::new());
        let root_tok = "sc_cli_root_admin_session_token_123456";
        let viewer_tok = "sc_cli_viewer_collab_session_tok_123456";
        let exp = system_time_to_ms(std::time::SystemTime::now()) + 600_000;
        sessions_store.insert_cli_session_for_test(
            root_tok,
            CliSessionRecord {
                id: "s1".into(),
                username: "admin".into(),
                scope: CliSessionScope::Admin,
                project_ref: None,
                label: "root".into(),
                expires_at_ms: exp,
            },
        );
        sessions_store.insert_cli_session_for_test(
            viewer_tok,
            CliSessionRecord {
                id: "s2".into(),
                username: "alice@example.com".into(),
                scope: CliSessionScope::Admin,
                project_ref: None,
                label: "collab".into(),
                expires_at_ms: exp,
            },
        );

        let sessions = StudioSessionManager::new(sessions_store, "admin", "secret-pw");
        let projects = Arc::new(InMemoryProjectCatalogStore::default());
        let auth = ControlPlaneAuthResolver::new(Some("master-tok".into()), sessions, projects);
        let state = ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::default()),
            "0123456789abcdef0123456789abcdef",
            "supacloud-edge-supervisor",
            format!("{}://127.0.0.1:8080", "http"),
            format!("{}://127.0.0.1:8081", "http"),
        );
        state.mem.lock().project_collaborators.insert(
            ("proj_a".into(), "alice@example.com".into()),
            (CollaboratorRole::Viewer, true, None),
        );

        let mut root_headers = HeaderMap::new();
        root_headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {root_tok}")).unwrap(),
        );
        let mut viewer_headers = HeaderMap::new();
        viewer_headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {viewer_tok}")).unwrap(),
        );

        let uri_proj_a_secrets: Uri = "/v1/projects/proj_a/secrets".parse().unwrap();
        let uri_proj_b_secrets: Uri = "/v1/projects/proj_b/secrets".parse().unwrap();

        assert!(authorize_project_route(
            &state,
            &Method::POST,
            &uri_proj_a_secrets,
            &root_headers,
            "proj_a"
        )
        .await
        .is_ok());

        assert!(authorize_project_route(
            &state,
            &Method::GET,
            &uri_proj_a_secrets,
            &viewer_headers,
            "proj_a"
        )
        .await
        .is_ok());

        let denied_manage = authorize_project_route(
            &state,
            &Method::POST,
            &uri_proj_a_secrets,
            &viewer_headers,
            "proj_a",
        )
        .await
        .unwrap_err();
        assert_eq!(denied_manage.status(), StatusCode::FORBIDDEN);

        let denied_other_proj = authorize_project_route(
            &state,
            &Method::GET,
            &uri_proj_b_secrets,
            &viewer_headers,
            "proj_b",
        )
        .await
        .unwrap_err();
        assert_eq!(denied_other_proj.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn control_bff_publishes_snapshot_to_cluster_cas_and_wakes_peer_mesh() {
        use supacloud_runtime_core::cluster_cas::{
            InMemoryClusterCasStore, LocalCasMaterializer, SNAPSHOT_POINTER_KEY,
        };
        use supacloud_runtime_core::cluster_mesh::{MeshChannel, PeerMeshNode};

        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "secret-pw",
        );
        let auth = ControlPlaneAuthResolver::new(
            Some("master-tok".into()),
            sessions,
            Arc::new(InMemoryProjectCatalogStore::default()),
        );
        let secret = b"control-bff-mesh-secret-key-32b!";
        let bff_mesh = PeerMeshNode::new("bff-1", "control-bff", "10.0.0.1:9480", secret);
        let gw_mesh = PeerMeshNode::new("dg-1", "data-gateway", "10.0.0.2:9480", secret);
        PeerMeshNode::connect_duplex_pair(&bff_mesh, &gw_mesh);
        let mut gw_rx = gw_mesh.subscribe();

        let cas_store = Arc::new(InMemoryClusterCasStore::new());
        let cas = LocalCasMaterializer::new(cas_store.clone());

        let state = ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::default()),
            "0123456789abcdef0123456789abcdef",
            "supacloud-edge-supervisor",
            format!("{}://127.0.0.1:8080", "http"),
            format!("{}://127.0.0.1:8081", "http"),
        )
        .with_cluster_mesh(Some(bff_mesh))
        .with_cluster_cas(Some(cas.clone()));

        let snap_bytes = bytes::Bytes::from_static(br#"{"generation":9,"tenants":{}}"#);
        let notified = state
            .publish_snapshot_to_cluster(9, snap_bytes.clone())
            .await
            .unwrap();
        assert_eq!(notified, 1);

        let env = tokio::time::timeout(Duration::from_secs(1), gw_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(env.channel, MeshChannel::SnapshotGeneration);

        let tmp = tempfile::tempdir().unwrap();
        let out_path = tmp.path().join("data-plane-snapshot.json");
        cas.materialize_pointer_to_path(SNAPSHOT_POINTER_KEY, &out_path, Some(9))
            .await
            .unwrap();
        assert_eq!(std::fs::read(&out_path).unwrap(), snap_bytes.as_ref());
    }
}
