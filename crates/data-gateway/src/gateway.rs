use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;
use supacloud_contracts::{
    hash_opaque_api_key, is_function_slug, is_operational_project_ref, match_background_route,
    ApiPrincipalRole, DataPlaneSnapshot, TenantDataPlaneProjection, TenantServingStatus,
};
use supacloud_fs_authority::SnapshotFileStore;
use thiserror::Error;
use tokio::sync::broadcast;
use uuid::Uuid;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Error)]
pub enum DataGatewayError {
    #[error("platform is quiesced for planned maintenance cutover")]
    MaintenanceQuiesced,
    #[error("project '{0}' not found or paused")]
    TenantUnavailable(String),
    #[error("authentication failed: {0}")]
    Unauthorized(String),
    #[error("payload size {observed} exceeds maximum {limit} bytes")]
    PayloadTooLarge { observed: u64, limit: u64 },
    #[error("dev session rejected: {0}")]
    DevSessionRejected(String),
    #[error("upstream or queue error: {0}")]
    Upstream(String),
}

pub struct SnapshotRegistry {
    store: SnapshotFileStore,
    signing_key: Vec<u8>,
    active: RwLock<Arc<DataPlaneSnapshot>>,
}

impl SnapshotRegistry {
    pub fn new(store: SnapshotFileStore, signing_key: Vec<u8>, initial: DataPlaneSnapshot) -> Self {
        Self {
            store,
            signing_key,
            active: RwLock::new(Arc::new(initial)),
        }
    }

    pub fn current(&self) -> Arc<DataPlaneSnapshot> {
        Arc::clone(&self.active.read())
    }

    pub fn reload_from_disk(&self) -> Result<u64, String> {
        let loaded = self
            .store
            .load_verified(&self.signing_key)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "signed data-plane-snapshot.json not found on disk".to_owned())?;
        let gen = loaded.generation;
        *self.active.write() = Arc::new(loaded);
        Ok(gen)
    }

    pub fn resolve_active_tenant(
        &self,
        project_ref: &str,
    ) -> Result<TenantDataPlaneProjection, DataGatewayError> {
        let snap = self.current();
        if snap.global_maintenance_quiesced {
            return Err(DataGatewayError::MaintenanceQuiesced);
        }
        let Some(tenant) = snap.tenants.get(project_ref) else {
            return Err(DataGatewayError::TenantUnavailable(project_ref.to_owned()));
        };
        match tenant.status {
            TenantServingStatus::Active => Ok(tenant.clone()),
            TenantServingStatus::MaintenanceQuiesced => Err(DataGatewayError::MaintenanceQuiesced),
            TenantServingStatus::Paused => {
                Err(DataGatewayError::TenantUnavailable(project_ref.to_owned()))
            }
        }
    }
}

/// Authenticates opaque `sb_publishable_*` / `sb_secret_*` keys and project JWTs
/// directly against the signed in-memory snapshot with zero Management API dependency.
pub fn authenticate_credential(
    tenant: &TenantDataPlaneProjection,
    raw_credential: &str,
    jwt_hs256_secret: Option<&[u8]>,
    now_ms: u64,
) -> Result<ApiPrincipalRole, DataGatewayError> {
    let trimmed = raw_credential.trim();
    if trimmed.is_empty() {
        return Err(DataGatewayError::Unauthorized(
            "missing credential".to_owned(),
        ));
    }

    if trimmed.starts_with("sb_") {
        let candidate_digest = hash_opaque_api_key(trimmed);
        for entry in &tenant.opaque_keys {
            if let Some(exp) = entry.expires_at_ms {
                if now_ms >= exp {
                    continue;
                }
            }
            let matches: bool = candidate_digest
                .as_bytes()
                .ct_eq(entry.digest_sha256.as_bytes())
                .into();
            if matches {
                return Ok(entry.role);
            }
        }
        return Err(DataGatewayError::Unauthorized(
            "invalid or expired sb_* opaque API key".to_owned(),
        ));
    }

    if let Some(secret) = jwt_hs256_secret {
        #[derive(Deserialize)]
        struct RoleClaims {
            role: Option<String>,
        }
        let decoding_key = jsonwebtoken::DecodingKey::from_secret(secret)
            .map_err(|e| DataGatewayError::Unauthorized(format!("JWT key invalid: {e}")))?;
        let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256);
        validation.validate_exp = true;
        let decoded = jsonwebtoken::decode::<RoleClaims>(trimmed, &decoding_key, &validation)
            .map_err(|e| DataGatewayError::Unauthorized(format!("JWT invalid: {e}")))?;
        return match decoded.claims.role.as_deref() {
            Some("service_role") => Ok(ApiPrincipalRole::ServiceRole),
            Some("authenticated") => Ok(ApiPrincipalRole::Authenticated),
            Some("anon") => Ok(ApiPrincipalRole::Anon),
            _ => Err(DataGatewayError::Unauthorized(
                "unsupported JWT role claim".to_owned(),
            )),
        };
    }

    Err(DataGatewayError::Unauthorized(
        "unrecognized credential format".to_owned(),
    ))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackgroundQueueItem {
    pub task_id: String,
    pub project_ref: String,
    pub function_slug: String,
    pub method: String,
    pub path: String,
    pub role: String,
    pub enqueued_at_ms: u64,
}

pub trait BackgroundQueuePort: Send + Sync {
    fn enqueue_background_invocation(
        &self,
        item: BackgroundQueueItem,
        payload_utf8: String,
    ) -> BoxFuture<'_, Result<String, DataGatewayError>>;
}

#[derive(Default)]
pub struct InMemoryBackgroundQueue {
    items: RwLock<Vec<(BackgroundQueueItem, String)>>,
}

impl InMemoryBackgroundQueue {
    pub fn len(&self) -> usize {
        self.items.read().len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.read().is_empty()
    }
}

impl BackgroundQueuePort for InMemoryBackgroundQueue {
    fn enqueue_background_invocation(
        &self,
        item: BackgroundQueueItem,
        payload_utf8: String,
    ) -> BoxFuture<'_, Result<String, DataGatewayError>> {
        Box::pin(async move {
            let id = item.task_id.clone();
            self.items.write().push((item, payload_utf8));
            Ok(id)
        })
    }
}

pub struct PostgresPgmqQueue {
    client: Arc<tokio::sync::Mutex<tokio_postgres::Client>>,
}

impl PostgresPgmqQueue {
    pub fn new(client: tokio_postgres::Client) -> Self {
        Self {
            client: Arc::new(tokio::sync::Mutex::new(client)),
        }
    }
}

impl BackgroundQueuePort for PostgresPgmqQueue {
    fn enqueue_background_invocation(
        &self,
        item: BackgroundQueueItem,
        payload_utf8: String,
    ) -> BoxFuture<'_, Result<String, DataGatewayError>> {
        Box::pin(async move {
            let task_id = item.task_id.clone();
            let envelope = json!({
                "task_id": item.task_id,
                "project_ref": item.project_ref,
                "function_slug": item.function_slug,
                "method": item.method,
                "path": item.path,
                "role": item.role,
                "enqueued_at_ms": item.enqueued_at_ms,
                "payload": payload_utf8,
            });
            let db = self.client.lock().await;
            db.execute(
                "SELECT pgmq.send('edge_background_tasks', $1::jsonb)",
                &[&envelope],
            )
            .await
            .map_err(|e| DataGatewayError::Upstream(format!("PGMQ enqueue failed: {e}")))?;
            Ok(task_id)
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TailTelemetryEvent {
    pub request_id: String,
    pub project_ref: String,
    pub function_slug: String,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub duration_ms: u64,
    pub background_queued: bool,
    pub dev_session_routed: bool,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct TenantSloCounters {
    pub total_requests: u32,
    pub server_error_5xx: u32,
    pub worker_crashes: u32,
}

pub struct TelemetryHub {
    ring: RwLock<VecDeque<TailTelemetryEvent>>,
    slo: RwLock<HashMap<String, TenantSloCounters>>,
    tx: broadcast::Sender<TailTelemetryEvent>,
    capacity: usize,
}

impl TelemetryHub {
    pub fn new(capacity: usize) -> Self {
        let (tx, _) = broadcast::channel(1024);
        Self {
            ring: RwLock::new(VecDeque::with_capacity(capacity)),
            slo: RwLock::new(HashMap::new()),
            tx,
            capacity,
        }
    }

    pub fn record(&self, event: TailTelemetryEvent, worker_crash: bool) {
        {
            let mut counters = self.slo.write();
            let entry = counters.entry(event.project_ref.clone()).or_default();
            entry.total_requests = entry.total_requests.saturating_add(1);
            if event.status >= 500 {
                entry.server_error_5xx = entry.server_error_5xx.saturating_add(1);
            }
            if worker_crash {
                entry.worker_crashes = entry.worker_crashes.saturating_add(1);
            }
        }
        {
            let mut ring = self.ring.write();
            if ring.len() >= self.capacity {
                ring.pop_front();
            }
            ring.push_back(event.clone());
        }
        let _ = self.tx.send(event);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<TailTelemetryEvent> {
        self.tx.subscribe()
    }

    pub fn recent_for_project(
        &self,
        project_ref: &str,
        slug_filter: Option<&str>,
        min_status: Option<u16>,
    ) -> Vec<TailTelemetryEvent> {
        self.ring
            .read()
            .iter()
            .filter(|ev| {
                ev.project_ref == project_ref
                    && slug_filter.is_none_or(|s| ev.function_slug == s)
                    && min_status.is_none_or(|code| ev.status >= code)
            })
            .cloned()
            .collect()
    }

    pub fn slo_snapshot(&self, project_ref: &str) -> TenantSloCounters {
        self.slo
            .read()
            .get(project_ref)
            .cloned()
            .unwrap_or_default()
    }
}

/// SSH-free `dev --remote` ephemeral session registry with strict non-production
/// guard and automatic TTL expiration.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EphemeralDevSession {
    pub session_id: String,
    pub project_ref: String,
    pub environment_id: String,
    pub function_slug: Option<String>,
    pub upstream_origin: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegisterDevSessionInput {
    pub environment_id: String,
    pub function_slug: Option<String>,
    pub upstream_origin: String,
    pub ttl_seconds: Option<u32>,
}

#[derive(Default)]
pub struct DevSessionRegistry {
    sessions: RwLock<BTreeMap<String, EphemeralDevSession>>,
}

const BLOCKED_DEV_SESSION_HOSTS: &[&str] = &[
    "localhost",
    "metadata.google.internal",
    "metadata.azure.internal",
    "instance-data",
];

fn is_private_or_local_ipv4(ip: std::net::Ipv4Addr) -> bool {
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.octets()[0] == 100 && (64..=127).contains(&ip.octets()[1])
}

fn is_private_or_local_ipv6(ip: std::net::Ipv6Addr) -> bool {
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_unique_local()
        || ip.is_unicast_link_local()
        || ip.is_multicast()
        || ip.to_ipv4_mapped().is_some_and(is_private_or_local_ipv4)
}

pub fn validate_dev_session_origin(raw: &str) -> Result<String, DataGatewayError> {
    let trimmed = raw.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err(DataGatewayError::DevSessionRejected(
            "upstream_origin must be http:// or https://".to_owned(),
        ));
    }
    let rest = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.contains('@') {
        return Err(DataGatewayError::DevSessionRejected(
            "upstream_origin must not contain credentials".to_owned(),
        ));
    }
    let host = if let Some(stripped) = authority.strip_prefix('[') {
        stripped
            .split_once(']')
            .map(|(host, _)| host)
            .unwrap_or(authority)
    } else {
        authority.split(':').next().unwrap_or(authority)
    };
    let host_lower = host.trim_end_matches('.').to_ascii_lowercase();
    if host_lower.is_empty()
        || BLOCKED_DEV_SESSION_HOSTS.contains(&host_lower.as_str())
        || host_lower.ends_with(".localhost")
        || host_lower.ends_with(".local")
        || host_lower.ends_with(".internal")
    {
        return Err(DataGatewayError::DevSessionRejected(
            "upstream_origin host is not permitted for dev sessions".to_owned(),
        ));
    }
    if let Ok(ip) = host_lower.parse::<std::net::Ipv4Addr>() {
        if is_private_or_local_ipv4(ip) {
            return Err(DataGatewayError::DevSessionRejected(
                "upstream_origin must not target loopback, private, link-local, or metadata addresses"
                    .to_owned(),
            ));
        }
    }
    if let Ok(ip) = host_lower.parse::<std::net::Ipv6Addr>() {
        if is_private_or_local_ipv6(ip) {
            return Err(DataGatewayError::DevSessionRejected(
                "upstream_origin must not target loopback, private, link-local, or metadata addresses"
                    .to_owned(),
            ));
        }
    }
    Ok(trimmed.trim_end_matches('/').to_owned())
}

impl DevSessionRegistry {
    pub fn register(
        &self,
        project_ref: &str,
        input: RegisterDevSessionInput,
        now_ms: u64,
    ) -> Result<EphemeralDevSession, DataGatewayError> {
        if !is_operational_project_ref(project_ref) {
            return Err(DataGatewayError::DevSessionRejected(
                "invalid project_ref".to_owned(),
            ));
        }
        let env_lower = input.environment_id.trim().to_ascii_lowercase();
        if env_lower.is_empty()
            || env_lower == "prod"
            || env_lower == "production"
            || env_lower.starts_with("prod-")
            || env_lower.starts_with("production-")
        {
            return Err(DataGatewayError::DevSessionRejected(
                "dev --remote ephemeral sessions are forbidden for production environments"
                    .to_owned(),
            ));
        }
        if let Some(slug) = &input.function_slug {
            if !is_function_slug(slug) {
                return Err(DataGatewayError::DevSessionRejected(
                    "invalid function_slug".to_owned(),
                ));
            }
        }
        let upstream_origin = validate_dev_session_origin(&input.upstream_origin)?;
        let ttl_secs = input.ttl_seconds.unwrap_or(900).clamp(30, 3600);
        let session = EphemeralDevSession {
            session_id: Uuid::new_v4().to_string(),
            project_ref: project_ref.to_owned(),
            environment_id: input.environment_id,
            function_slug: input.function_slug,
            upstream_origin,
            expires_at_ms: now_ms + u64::from(ttl_secs) * 1_000,
        };
        let mut guard = self.sessions.write();
        guard.retain(|_, s| s.expires_at_ms > now_ms);
        guard.insert(session.session_id.clone(), session.clone());
        Ok(session)
    }

    pub fn heartbeat(
        &self,
        project_ref: &str,
        session_id: &str,
        ttl_seconds: u32,
        now_ms: u64,
    ) -> Option<EphemeralDevSession> {
        let mut guard = self.sessions.write();
        let entry = guard.get_mut(session_id)?;
        if entry.project_ref != project_ref || entry.expires_at_ms <= now_ms {
            guard.remove(session_id);
            return None;
        }
        entry.expires_at_ms = now_ms + u64::from(ttl_seconds.clamp(30, 3600)) * 1_000;
        Some(entry.clone())
    }

    pub fn revoke(&self, project_ref: &str, session_id: &str) -> bool {
        let mut guard = self.sessions.write();
        if guard
            .get(session_id)
            .is_some_and(|s| s.project_ref == project_ref)
        {
            guard.remove(session_id);
            true
        } else {
            false
        }
    }

    pub fn resolve_session(
        &self,
        project_ref: &str,
        session_id: &str,
        slug: &str,
        now_ms: u64,
    ) -> Option<EphemeralDevSession> {
        let guard = self.sessions.read();
        let s = guard.get(session_id)?;
        if s.project_ref != project_ref || s.expires_at_ms <= now_ms {
            return None;
        }
        if s.function_slug
            .as_deref()
            .is_some_and(|target| target != slug)
        {
            return None;
        }
        Some(s.clone())
    }
}

pub fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn is_background_invocation(
    tenant: &TenantDataPlaneProjection,
    slug: &str,
    subpath: &str,
) -> bool {
    tenant
        .background_routes
        .get(slug)
        .is_some_and(|patterns| match_background_route(patterns, subpath))
}

pub fn enforce_storage_object_quota(
    tenant: &TenantDataPlaneProjection,
    content_length: Option<u64>,
) -> Result<(), DataGatewayError> {
    if let Some(len) = content_length {
        if len > tenant.storage_max_object_bytes {
            return Err(DataGatewayError::PayloadTooLarge {
                observed: len,
                limit: tenant.storage_max_object_bytes,
            });
        }
    }
    Ok(())
}

pub fn format_sse_tail_frame(event: &TailTelemetryEvent) -> String {
    let data = serde_json::to_string(event).unwrap_or_else(|_| Value::Null.to_string());
    format!(
        "event: invocation\nid: {}\ndata: {data}\n\n",
        event.request_id
    )
}
