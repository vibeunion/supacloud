//! `:9005` Axum Edge Runtime Supervisor, SHA-256 function bundle attestation, body budget enforcement,
//! OTLP batch tracing, filesystem discovery, and demand-spawned thin Bun worker supervision.

use crate::control_routes;
use crate::egress_policy::EdgeProjectEgressPolicy;
use crate::fs_resolver::{
    default_tenants_dir, is_activation_fenced, load_tenant_env_observation,
    resolve_function_from_disk, ActivationFenceState, EnvObservation,
};
use crate::host_plane::{
    BodyTransferBudget, EdgeInvocationSpan, OtlpHttpBatchBuffer, WorkerPoolScheduler,
};
use crate::jwt_verifier::{
    extract_bearer_or_apikey, verify_edge_token, EdgeJwtVerificationOutcome,
    EdgeProjectAuthSecrets, VERIFIED_JWT_SUB_HEADER,
};
use crate::memory_pressure::{
    read_highest_pressure_snapshot, resolve_cgroup_v2_directories, MemoryAdmissionController,
};
use crate::worker_process::{ThinWorkerDispatchSpec, ThinWorkerSupervisor};
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use parking_lot::Mutex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

pub const EDGE_SUPERVISOR_VERSION: &str = "0.50.0-rust";
const MAX_DIGEST_CACHE_ENTRIES: usize = 2_048;

fn default_edge_compat_epoch() -> u32 {
    supacloud_contracts::CURRENT_EDGE_RUNTIME_COMPAT_EPOCH
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivatedEdgeFunctionSpec {
    pub project_ref: String,
    pub slug: String,
    pub entrypoint_path: PathBuf,
    pub expected_sha256: String,
    pub verify_jwt: bool,
    #[serde(default = "default_edge_compat_epoch")]
    pub compat_epoch: u32,
    pub egress_policy: EdgeProjectEgressPolicy,
    pub auth_secrets: EdgeProjectAuthSecrets,
}

fn now_unix_ms_and_nano() -> (u64, u64) {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    (dur.as_millis() as u64, dur.as_nanos() as u64)
}

/// Attests that an activated function bundle resides inside `functions_root`, is a regular
/// non-symlink file, and matches its pinned SHA-256 digest before dispatch.
pub fn attest_trusted_function_file(
    functions_root: &Path,
    entrypoint_path: &Path,
    expected_sha256: &str,
) -> Result<PathBuf, String> {
    let (canon_entry, actual_sha256, _, _) =
        verify_and_hash_function_file(functions_root, entrypoint_path, None)?;
    if !actual_sha256.eq_ignore_ascii_case(expected_sha256) {
        return Err(format!(
            "function bundle SHA-256 mismatch (expected {expected_sha256}, got {actual_sha256})"
        ));
    }
    Ok(canon_entry)
}

fn verify_and_hash_function_file(
    functions_root: &Path,
    entrypoint_path: &Path,
    cached: Option<&(Option<SystemTime>, u64, String)>,
) -> Result<(PathBuf, String, Option<SystemTime>, u64), String> {
    let canon_root =
        fs::canonicalize(functions_root).map_err(|e| format!("functions root unavailable: {e}"))?;
    let meta = fs::symlink_metadata(entrypoint_path)
        .map_err(|e| format!("function bundle missing: {e}"))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err("function entrypoint must be a regular non-symlink file".to_owned());
    }
    let canon_entry = fs::canonicalize(entrypoint_path)
        .map_err(|e| format!("failed to canonicalize entrypoint: {e}"))?;
    if !canon_entry.starts_with(&canon_root) {
        return Err("function entrypoint escapes trusted functions root".to_owned());
    }
    let canon_meta = fs::symlink_metadata(&canon_entry)
        .map_err(|e| format!("canonical function bundle missing: {e}"))?;
    if canon_meta.file_type().is_symlink() || !canon_meta.file_type().is_file() {
        return Err("canonical function entrypoint must be a regular non-symlink file".to_owned());
    }
    let mtime = canon_meta.modified().ok();
    let len = canon_meta.len();
    if let Some((cached_mtime, cached_len, cached_sha)) = cached {
        if mtime.is_some() && *cached_mtime == mtime && *cached_len == len {
            return Ok((canon_entry, cached_sha.clone(), mtime, len));
        }
    }
    let bytes = fs::read(&canon_entry).map_err(|e| e.to_string())?;
    let actual_sha256 = hex::encode(Sha256::digest(&bytes));
    Ok((canon_entry, actual_sha256, mtime, len))
}

pub type ArtifactDigestCacheEntry = (Option<SystemTime>, u64, String);

pub struct EdgeSupervisorState {
    pub functions_root: PathBuf,
    pub tenants_dir: PathBuf,
    pub worker_upstream_url: Option<String>,
    pub internal_token: Option<String>,
    pub instance_id: String,
    pub module_epoch: AtomicU64,
    pub foreground_generation: AtomicU64,
    pub background_generation: AtomicU64,
    pub registry: Mutex<BTreeMap<(String, String), ActivatedEdgeFunctionSpec>>,
    pub digest_cache: Mutex<BTreeMap<PathBuf, ArtifactDigestCacheEntry>>,
    pub env_cache: Mutex<BTreeMap<String, EnvObservation>>,
    pub activation_fences: Mutex<BTreeMap<(String, String), ActivationFenceState>>,
    pub admission: Mutex<MemoryAdmissionController>,
    pub pool: Mutex<WorkerPoolScheduler>,
    pub otlp: Mutex<OtlpHttpBatchBuffer>,
    pub body_budget: BodyTransferBudget,
    pub compat_window: supacloud_contracts::RuntimeCompatWindow,
    pub cgroup_dirs: Vec<PathBuf>,
    pub http_client: Client,
    pub thin_worker: ThinWorkerSupervisor,
    pub total_dispatches: AtomicU64,
    pub rejected_memory: AtomicU64,
    pub rejected_auth: AtomicU64,
}

impl EdgeSupervisorState {
    pub fn new(functions_root: PathBuf, worker_upstream_url: Option<String>) -> Self {
        let cg = fs::read_to_string("/proc/self/cgroup").unwrap_or_default();
        let mi = fs::read_to_string("/proc/self/mountinfo").unwrap_or_default();
        let cgroup_dirs = resolve_cgroup_v2_directories(&cg, &mi);
        let http_client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(150))
            .build()
            .expect("edge supervisor HTTP client");
        let internal_token = std::env::var("EDGE_SUPERVISOR_INTERNAL_TOKEN")
            .or_else(|_| std::env::var("EDGE_RUNTIME_MASTER_KEY"))
            .or_else(|_| std::env::var("WORKER_SUPERVISOR_INTERNAL_TOKEN"))
            .or_else(|_| std::env::var("SUPACLOUD_INTERNAL_AUTH_TOKEN"))
            .or_else(|_| std::env::var("MASTER_TOKEN"))
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let compat_window =
            supacloud_contracts::RuntimeCompatWindow::from_env().unwrap_or_default();

        Self {
            functions_root,
            tenants_dir: default_tenants_dir(),
            worker_upstream_url,
            internal_token,
            instance_id: uuid::Uuid::new_v4().to_string(),
            module_epoch: AtomicU64::new(1),
            foreground_generation: AtomicU64::new(1),
            background_generation: AtomicU64::new(1),
            registry: Mutex::new(BTreeMap::new()),
            digest_cache: Mutex::new(BTreeMap::new()),
            env_cache: Mutex::new(BTreeMap::new()),
            activation_fences: Mutex::new(BTreeMap::new()),
            admission: Mutex::new(MemoryAdmissionController::new()),
            pool: Mutex::new(WorkerPoolScheduler::default()),
            otlp: Mutex::new(OtlpHttpBatchBuffer::default()),
            body_budget: BodyTransferBudget::default(),
            compat_window,
            cgroup_dirs,
            http_client,
            thin_worker: ThinWorkerSupervisor::new(),
            total_dispatches: AtomicU64::new(0),
            rejected_memory: AtomicU64::new(0),
            rejected_auth: AtomicU64::new(0),
        }
    }

    pub fn with_internal_token(mut self, token: Option<String>) -> Self {
        self.internal_token = token.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
        self
    }

    pub fn with_tenants_dir(mut self, tenants_dir: PathBuf) -> Self {
        self.tenants_dir = tenants_dir;
        self
    }

    pub fn get_or_load_env(&self, project_ref: &str) -> EnvObservation {
        let current_epoch = self.module_epoch.load(Ordering::Relaxed);
        if let Some(obs) = self.env_cache.lock().get(project_ref).cloned() {
            if obs.module_epoch == current_epoch {
                return obs;
            }
        }
        let obs = load_tenant_env_observation(&self.tenants_dir, project_ref, current_epoch);
        self.env_cache
            .lock()
            .insert(project_ref.to_owned(), obs.clone());
        obs
    }

    pub fn attest_cached(
        &self,
        entrypoint_path: &Path,
        expected_sha256: &str,
    ) -> Result<PathBuf, String> {
        let cached = self.digest_cache.lock().get(entrypoint_path).cloned();
        let (canon_entry, actual_sha256, mtime, len) =
            verify_and_hash_function_file(&self.functions_root, entrypoint_path, cached.as_ref())?;
        if !actual_sha256.eq_ignore_ascii_case(expected_sha256) {
            self.digest_cache.lock().remove(entrypoint_path);
            self.digest_cache.lock().remove(&canon_entry);
            return Err(format!(
                "function bundle SHA-256 mismatch (expected {expected_sha256}, got {actual_sha256})"
            ));
        }
        let mut cache = self.digest_cache.lock();
        if !cache.contains_key(&canon_entry) && cache.len() >= MAX_DIGEST_CACHE_ENTRIES {
            if let Some(oldest_key) = cache.keys().next().cloned() {
                cache.remove(&oldest_key);
            }
        }
        cache.insert(canon_entry.clone(), (mtime, len, actual_sha256));
        Ok(canon_entry)
    }
}

struct WorkerLeaseGuard<'a> {
    state: &'a EdgeSupervisorState,
    project_ref: String,
    slug: String,
    released: bool,
}

impl<'a> WorkerLeaseGuard<'a> {
    fn acquire(
        state: &'a EdgeSupervisorState,
        project_ref: &str,
        slug: &str,
        start_ms: u64,
    ) -> Result<Self, String> {
        state
            .pool
            .lock()
            .acquire_lease(project_ref, slug, start_ms)?;
        Ok(Self {
            state,
            project_ref: project_ref.to_owned(),
            slug: slug.to_owned(),
            released: false,
        })
    }

    fn release(&mut self, end_ms: u64) {
        if !self.released {
            self.released = true;
            self.state
                .pool
                .lock()
                .release_lease(&self.project_ref, &self.slug, end_ms);
        }
    }
}

impl Drop for WorkerLeaseGuard<'_> {
    fn drop(&mut self) {
        if !self.released {
            self.released = true;
            let (end_ms, _) = now_unix_ms_and_nano();
            self.state
                .pool
                .lock()
                .release_lease(&self.project_ref, &self.slug, end_ms);
        }
    }
}

fn ct_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    ab.len() == bb.len() && bool::from(ab.ct_eq(bb))
}

pub(crate) fn verify_internal_request(state: &EdgeSupervisorState, headers: &HeaderMap) -> bool {
    if supacloud_runtime_core::security::verify_required_internal_request(
        headers,
        state.internal_token.as_deref(),
    ) {
        return true;
    }
    let Some(expected) = state.internal_token.as_deref() else {
        return false;
    };
    if let Some(tok) = headers
        .get("x-supacloud-internal-token")
        .and_then(|v| v.to_str().ok())
    {
        if ct_eq(tok.trim(), expected) {
            return true;
        }
    }
    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        let trimmed = auth.trim();
        if trimmed.len() > 7
            && trimmed[..7].eq_ignore_ascii_case("bearer ")
            && ct_eq(trimmed[7..].trim(), expected)
        {
            return true;
        }
    }
    false
}

pub(crate) fn unauthorized_internal_response() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "ok": false, "error": "UNAUTHORIZED", "message": "Valid internal auth token required" })),
    )
        .into_response()
}

fn cors_preflight_response() -> Response {
    let mut headers = HeaderMap::new();
    headers.insert("access-control-allow-origin", HeaderValue::from_static("*"));
    headers.insert(
        "access-control-allow-methods",
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD"),
    );
    headers.insert(
        "access-control-allow-headers",
        HeaderValue::from_static(
            "authorization, apikey, content-type, prefer, accept, accept-profile, content-profile, range, x-upsert, x-client-info, cache-control, idempotency-key, x-request-id, traceparent, tracestate, baggage",
        ),
    );
    headers.insert("access-control-max-age", HeaderValue::from_static("86400"));
    (StatusCode::NO_CONTENT, headers).into_response()
}

pub fn build_edge_supervisor_router(state: Arc<EdgeSupervisorState>) -> Router {
    Router::new()
        .route("/health", get(health_handler))
        .route("/metrics", get(metrics_handler))
        .route("/internal/pool/status", get(pool_status_handler))
        .route("/internal/otlp/flush", post(otlp_flush_handler))
        .route(
            "/internal/telemetry/compat-drain",
            post(compat_drain_handler),
        )
        .route(
            "/internal/functions/activate",
            post(activate_function_handler),
        )
        .route(
            "/internal/background/cancel/{task_id}",
            post(control_routes::cancel_background_handler),
        )
        .route(
            "/internal/background/{project_ref}/{slug}",
            any(background_invoke_handler),
        )
        .route(
            "/internal/background/{project_ref}/{slug}/{*rest}",
            any(background_invoke_wildcard_handler),
        )
        .route(
            "/internal/runtime-activation-epoch",
            get(control_routes::runtime_activation_epoch_handler),
        )
        .route(
            "/internal/project-release-preheat/{project_ref}",
            post(control_routes::project_release_preheat_handler),
        )
        .route(
            "/internal/function-activation/{project_ref}/{slug}/status",
            get(control_routes::function_activation_status_handler),
        )
        .route(
            "/internal/function-activation/{project_ref}/{slug}/{action}",
            post(control_routes::function_activation_action_handler),
        )
        .route(
            "/internal/runtime-compat",
            get(control_routes::runtime_compat_handler),
        )
        .route(
            "/internal/runtime-env-observation/{project_ref}",
            get(control_routes::runtime_env_observation_handler),
        )
        .route(
            "/preheat/{project_ref}/{slug}",
            post(control_routes::preheat_function_handler),
        )
        .route(
            "/invalidate/{project_ref}/{slug}",
            post(control_routes::invalidate_function_handler),
        )
        .route(
            "/invalidate-env/{project_ref}",
            post(control_routes::invalidate_env_handler),
        )
        .route("/functions/v1/{slug}", any(functions_v1_handler))
        .route(
            "/functions/v1/{slug}/{*rest}",
            any(functions_v1_wildcard_handler),
        )
        .route(
            "/dispatch/{project_ref}/{slug}",
            any(invoke_project_function_handler),
        )
        .route(
            "/dispatch/{project_ref}/{slug}/{*rest}",
            any(invoke_project_function_wildcard_handler),
        )
        .route(
            "/{project_ref}/{slug}",
            any(invoke_project_function_handler),
        )
        .route("/{slug}", any(bare_slug_handler))
        .with_state(state)
}

async fn health_handler(State(state): State<Arc<EdgeSupervisorState>>) -> impl IntoResponse {
    let (now_ms, _) = now_unix_ms_and_nano();
    let snap = read_highest_pressure_snapshot(&state.cgroup_dirs);
    let admission_state = state.admission.lock().observe(snap);
    let active_functions = state.registry.lock().len();
    let resident_workers = {
        let mut pool = state.pool.lock();
        pool.evict_idle(now_ms);
        pool.total_active_workers()
    };
    let status = if admission_state.blocked {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::OK
    };
    (
        status,
        Json(json!({
            "ok": !admission_state.blocked,
            "status": if admission_state.blocked { "degraded" } else { "ok" },
            "instanceId": state.instance_id,
            "packageVersion": EDGE_SUPERVISOR_VERSION,
            "sourceSha256": "rust-edge-supervisor",
            "service": "supacloud-edge-supervisor",
            "version": EDGE_SUPERVISOR_VERSION,
            "registered_functions": active_functions,
            "resident_js_workers": resident_workers,
            "memory_admission": admission_state,
        })),
    )
}

async fn pool_status_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    let (now_ms, _) = now_unix_ms_and_nano();
    let thin_running = state.thin_worker.is_running().await;
    let mut pool = state.pool.lock();
    let evicted = pool.evict_idle(now_ms);
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "evicted_idle_slots": evicted,
            "active_workers": pool.total_active_workers(),
            "thin_worker_running": thin_running,
            "slots": pool.snapshot(),
        })),
    )
        .into_response()
}

async fn otlp_flush_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    let payload = state.otlp.lock().drain_otlp_json();
    (StatusCode::OK, Json(payload)).into_response()
}

async fn compat_drain_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    headers: HeaderMap,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    let deltas = supacloud_contracts::drain_deprecated_contract_signal_deltas();
    (
        StatusCode::OK,
        Json(json!({
            "plane": "edge-supervisor",
            "deltas": deltas,
        })),
    )
        .into_response()
}

async fn metrics_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    headers: HeaderMap,
) -> Response {
    if state.internal_token.is_some() && !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    let active_functions = state.registry.lock().len();
    let active_workers = state.pool.lock().total_active_workers();
    let mut body = format!(
        "# TYPE supacloud_edge_registered_functions gauge\nsupacloud_edge_registered_functions {active_functions}\n# TYPE supacloud_edge_active_workers gauge\nsupacloud_edge_active_workers {active_workers}\n# TYPE supacloud_edge_dispatches_total counter\nsupacloud_edge_dispatches_total {}\n# TYPE supacloud_edge_rejected_memory_total counter\nsupacloud_edge_rejected_memory_total {}\n# TYPE supacloud_edge_rejected_auth_total counter\nsupacloud_edge_rejected_auth_total {}\n",
        state.total_dispatches.load(Ordering::Relaxed),
        state.rejected_memory.load(Ordering::Relaxed),
        state.rejected_auth.load(Ordering::Relaxed),
    );
    let compat_prom = supacloud_contracts::render_compat_telemetry_prometheus();
    if !compat_prom.is_empty() {
        body.push_str(&compat_prom);
    }
    (
        StatusCode::OK,
        [("content-type", "text/plain; version=0.0.4; charset=utf-8")],
        body,
    )
        .into_response()
}

async fn activate_function_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    headers: HeaderMap,
    Json(spec): Json<ActivatedEdgeFunctionSpec>,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    if let Err(err) = state.compat_window.evaluate_epoch(spec.compat_epoch) {
        let code = match err {
            supacloud_contracts::CompatEpochError::Retired { .. } => "COMPAT_EPOCH_RETIRED",
            supacloud_contracts::CompatEpochError::TooNew { .. } => "COMPAT_EPOCH_TOO_NEW",
        };
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "ok": false,
                "error": code,
                "message": err.to_string(),
            })),
        )
            .into_response();
    }
    match state.attest_cached(&spec.entrypoint_path, &spec.expected_sha256) {
        Ok(canon) => {
            let mut verified = spec;
            verified.entrypoint_path = canon;
            let key = (verified.project_ref.clone(), verified.slug.clone());
            state.registry.lock().insert(key, verified);
            (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
        }
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": err })),
        )
            .into_response(),
    }
}

async fn bare_slug_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath(slug): AxumPath<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(project_ref) = headers
        .get("x-supacloud-project-ref")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
    else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "NOT_FOUND" }))).into_response();
    };
    dispatch_function(state, project_ref, slug, method, uri, headers, body, false).await
}

async fn functions_v1_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath(slug): AxumPath<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if method == Method::OPTIONS
        && std::env::var("EDGE_FUNCTIONS_CORS_MODE").as_deref() != Ok("function")
    {
        return cors_preflight_response();
    }
    let Some(project_ref) = headers
        .get("x-supacloud-project-ref")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
    else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "MISSING_PROJECT_REF", "message": "x-supacloud-project-ref header is required" })),
        )
            .into_response();
    };
    dispatch_function(state, project_ref, slug, method, uri, headers, body, false).await
}

async fn functions_v1_wildcard_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath((slug, _rest)): AxumPath<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    functions_v1_handler(State(state), AxumPath(slug), method, uri, headers, body).await
}

async fn invoke_project_function_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath((project_ref, slug)): AxumPath<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    dispatch_function(state, project_ref, slug, method, uri, headers, body, false).await
}

async fn invoke_project_function_wildcard_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath((project_ref, slug, _rest)): AxumPath<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    dispatch_function(state, project_ref, slug, method, uri, headers, body, false).await
}

async fn background_invoke_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath((project_ref, slug)): AxumPath<(String, String)>,
    method: Method,
    uri: Uri,
    mut headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !verify_internal_request(&state, &headers) {
        return unauthorized_internal_response();
    }
    if let Some(v) = headers.remove("x-supacloud-auth-authorization") {
        headers.insert("authorization", v);
    }
    if let Some(v) = headers.remove("x-supacloud-auth-apikey") {
        headers.insert("apikey", v);
    }
    dispatch_function(state, project_ref, slug, method, uri, headers, body, true).await
}

async fn background_invoke_wildcard_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath((project_ref, slug, _rest)): AxumPath<(String, String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    background_invoke_handler(
        State(state),
        AxumPath((project_ref, slug)),
        method,
        uri,
        headers,
        body,
    )
    .await
}

struct ResolvedTarget {
    entrypoint_path: PathBuf,
    project_root: PathBuf,
    expected_sha256: String,
    version: Option<String>,
    verify_jwt: bool,
    egress_policy: EdgeProjectEgressPolicy,
    auth_secrets: EdgeProjectAuthSecrets,
    from_disk: bool,
    env: BTreeMap<String, String>,
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_function(
    state: Arc<EdgeSupervisorState>,
    project_ref: String,
    slug: String,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
    is_background: bool,
) -> Response {
    let (start_ms, start_nano) = now_unix_ms_and_nano();
    if headers.contains_key("x-project-ref") && !headers.contains_key("x-supacloud-project-ref") {
        supacloud_contracts::record_deprecated_contract_signal(
            &project_ref,
            supacloud_contracts::DeprecatedContractSignal::LoopbackXProjectRefOnly,
        );
    }
    if let Err(err) = state.body_budget.check_request_len(body.len()) {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({ "error": "PAYLOAD_TOO_LARGE", "message": err })),
        )
            .into_response();
    }

    let snap = read_highest_pressure_snapshot(&state.cgroup_dirs);
    if state.admission.lock().observe(snap).blocked {
        state.rejected_memory.fetch_add(1, Ordering::Relaxed);
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "error": "EDGE_MEMORY_PRESSURE",
                "message": "Edge supervisor temporarily shedding load due to cgroup memory pressure"
            })),
        )
            .into_response();
    }

    let in_mem_fence = state
        .activation_fences
        .lock()
        .get(&(project_ref.clone(), slug.clone()))
        .cloned();
    if is_activation_fenced(
        &state.functions_root,
        &project_ref,
        &slug,
        in_mem_fence.as_ref(),
    ) {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "error": "Function activation in progress",
                "code": "FUNCTION_ACTIVATION_FENCED"
            })),
        )
            .into_response();
    }

    let requested_version = headers
        .get("x-supacloud-function-version")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let target = if let Some(spec) = state
        .registry
        .lock()
        .get(&(project_ref.clone(), slug.clone()))
        .cloned()
    {
        ResolvedTarget {
            entrypoint_path: spec.entrypoint_path,
            project_root: state.functions_root.join(&project_ref),
            expected_sha256: spec.expected_sha256,
            version: None,
            verify_jwt: spec.verify_jwt,
            egress_policy: spec.egress_policy,
            auth_secrets: spec.auth_secrets,
            from_disk: false,
            env: BTreeMap::new(),
        }
    } else {
        let env_obs = state.get_or_load_env(&project_ref);
        match resolve_function_from_disk(
            &state.functions_root,
            &project_ref,
            &slug,
            requested_version,
            &env_obs.env,
        ) {
            Ok(Some(f)) => ResolvedTarget {
                entrypoint_path: f.entrypoint_path,
                project_root: f.project_root,
                expected_sha256: f.expected_sha256,
                version: f.version,
                verify_jwt: f.verify_jwt,
                egress_policy: f.egress_policy,
                auth_secrets: f.auth_secrets,
                from_disk: true,
                env: env_obs.env,
            },
            Ok(None) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(json!({
                        "error": "FUNCTION_NOT_FOUND",
                        "project_ref": project_ref,
                        "function": slug
                    })),
                )
                    .into_response();
            }
            Err(err) => {
                return (
                    StatusCode::CONFLICT,
                    Json(json!({ "error": "BUNDLE_ATTESTATION_FAILED", "message": err })),
                )
                    .into_response();
            }
        }
    };

    if let Err(err) = state.attest_cached(&target.entrypoint_path, &target.expected_sha256) {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "BUNDLE_ATTESTATION_FAILED", "message": err })),
        )
            .into_response();
    }

    let auth_hdr = headers.get("authorization").and_then(|v| v.to_str().ok());
    let apikey_hdr = headers.get("apikey").and_then(|v| v.to_str().ok());
    let token = extract_bearer_or_apikey(auth_hdr, apikey_hdr);
    let auth_outcome = verify_edge_token(token, &target.auth_secrets);

    if !is_background
        && target.verify_jwt
        && matches!(auth_outcome, EdgeJwtVerificationOutcome::Unverified)
    {
        state.rejected_auth.fetch_add(1, Ordering::Relaxed);
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "UNAUTHORIZED", "message": "Missing or invalid JWT" })),
        )
            .into_response();
    }

    let mut lease_guard = match WorkerLeaseGuard::acquire(&state, &project_ref, &slug, start_ms) {
        Ok(guard) => guard,
        Err(err) => {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({ "error": "WORKER_POOL_SATURATED", "message": err })),
            )
                .into_response();
        }
    };

    let verified_sub = match &auth_outcome {
        EdgeJwtVerificationOutcome::VerifiedJwt {
            subject: Some(sub), ..
        } => Some(sub.clone()),
        _ => None,
    };
    let task_id = headers
        .get("x-supacloud-task-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let execution_id = uuid::Uuid::new_v4().to_string();

    state.total_dispatches.fetch_add(1, Ordering::Relaxed);

    let force_spawn = matches!(
        std::env::var("SUPACLOUD_EDGE_SPAWN_BUN").as_deref(),
        Ok("1") | Ok("true")
    );
    let should_use_thin_worker = state.worker_upstream_url.is_none()
        && (target.from_disk || force_spawn)
        && ThinWorkerSupervisor::can_spawn();

    let mut resp = if let Some(worker_base) = &state.worker_upstream_url {
        forward_to_upstream(
            &state,
            worker_base,
            &project_ref,
            &slug,
            method,
            &headers,
            body,
            verified_sub.as_deref(),
        )
        .await
    } else if should_use_thin_worker {
        forward_to_thin_worker(
            &state,
            &project_ref,
            &slug,
            &target,
            method,
            &uri,
            &headers,
            body,
            verified_sub.as_deref(),
            is_background,
            task_id,
        )
        .await
    } else if is_background {
        let payload = json!({
            "ok": true,
            "project_ref": project_ref,
            "function": slug,
            "supervisor": "rust-zero-idle"
        });
        let mut h = HeaderMap::new();
        h.insert(
            "x-supacloud-background-envelope",
            HeaderValue::from_static("true"),
        );
        h.insert(
            "x-supacloud-background-pool",
            HeaderValue::from_static("true"),
        );
        (
            StatusCode::OK,
            h,
            Json(json!({
                "status": 200,
                "headers": { "content-type": "application/json" },
                "bodyText": payload.to_string(),
                "logs": [],
            })),
        )
            .into_response()
    } else {
        (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "project_ref": project_ref,
                "function": slug,
                "verified_jwt_sub": verified_sub,
                "supervisor": "rust-zero-idle"
            })),
        )
            .into_response()
    };

    if let Ok(hv) = HeaderValue::from_str(&execution_id) {
        resp.headers_mut().insert("x-sb-execution-id", hv);
    }
    if let Some(ref ver) = target.version {
        if let Ok(hv) = HeaderValue::from_str(ver) {
            resp.headers_mut()
                .insert("x-supacloud-function-version", hv);
        }
    }

    let (end_ms, end_nano) = now_unix_ms_and_nano();
    lease_guard.release(end_ms);
    let trace_hex = uuid::Uuid::new_v4().simple().to_string();
    state.otlp.lock().record(EdgeInvocationSpan {
        trace_id: trace_hex.clone(),
        span_id: trace_hex[..16].to_owned(),
        project_ref,
        function_slug: slug,
        http_status: resp.status().as_u16(),
        start_unix_nano: start_nano,
        end_unix_nano: end_nano,
    });

    resp
}

#[allow(clippy::too_many_arguments)]
async fn forward_to_upstream(
    state: &EdgeSupervisorState,
    worker_base: &str,
    project_ref: &str,
    slug: &str,
    method: Method,
    headers: &HeaderMap,
    body: Bytes,
    verified_sub: Option<&str>,
) -> Response {
    let target_url = format!("{}/{project_ref}/{slug}", worker_base.trim_end_matches('/'));
    let mut req = state
        .http_client
        .request(method, &target_url)
        .body(body.to_vec());
    for (name, value) in headers {
        if name.as_str().eq_ignore_ascii_case(VERIFIED_JWT_SUB_HEADER)
            || name.as_str().eq_ignore_ascii_case("host")
            || name
                .as_str()
                .eq_ignore_ascii_case("x-supacloud-internal-auth")
            || name
                .as_str()
                .eq_ignore_ascii_case("x-supacloud-internal-token")
        {
            continue;
        }
        req = req.header(name, value);
    }
    if let Some(sub) = verified_sub {
        req = req.header(VERIFIED_JWT_SUB_HEADER, sub);
    }
    match req.send().await {
        Ok(upstream) => {
            let status =
                StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let bytes = upstream.bytes().await.unwrap_or_default();
            if let Err(err) = state.body_budget.check_response_len(bytes.len()) {
                (
                    StatusCode::BAD_GATEWAY,
                    Json(json!({ "error": "WORKER_RESPONSE_TOO_LARGE", "message": err })),
                )
                    .into_response()
            } else {
                (status, bytes).into_response()
            }
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "WORKER_DISPATCH_FAILED", "message": err.to_string() })),
        )
            .into_response(),
    }
}

#[allow(clippy::too_many_arguments)]
async fn forward_to_thin_worker(
    state: &EdgeSupervisorState,
    project_ref: &str,
    slug: &str,
    target: &ResolvedTarget,
    method: Method,
    uri: &Uri,
    headers: &HeaderMap,
    body: Bytes,
    verified_sub: Option<&str>,
    is_background: bool,
    task_id: Option<String>,
) -> Response {
    let (base_url, worker_token) = match state.thin_worker.ensure_started().await {
        Ok(v) => v,
        Err(err) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "THIN_WORKER_UNAVAILABLE", "message": err })),
            )
                .into_response();
        }
    };
    let spec = ThinWorkerDispatchSpec {
        project_ref: project_ref.to_owned(),
        slug: slug.to_owned(),
        function_path: target.entrypoint_path.to_string_lossy().into_owned(),
        project_root: target.project_root.to_string_lossy().into_owned(),
        artifact_sha256: Some(target.expected_sha256.clone()),
        function_version: target.version.clone(),
        is_background,
        task_id,
        timeout_ms: None,
        egress_policy: Some(target.egress_policy.clone()),
        env: target.env.clone(),
    };
    let encoded_spec = match ThinWorkerSupervisor::encode_spec_header(&spec).await {
        Ok(s) => s,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "SPEC_ENCODE_FAILED", "message": err })),
            )
                .into_response();
        }
    };
    let original_path = uri
        .path_and_query()
        .map(|pq| pq.as_str().to_owned())
        .unwrap_or_else(|| format!("/functions/v1/{slug}"));
    let mut req = state
        .http_client
        .request(method, format!("{base_url}/_worker/dispatch"))
        .header("x-supacloud-worker-token", worker_token)
        .header("x-supacloud-worker-spec", encoded_spec)
        .header("x-supacloud-original-path", original_path)
        .body(body.to_vec());

    for (name, value) in headers {
        if name.as_str().eq_ignore_ascii_case(VERIFIED_JWT_SUB_HEADER)
            || name.as_str().eq_ignore_ascii_case("host")
            || name
                .as_str()
                .eq_ignore_ascii_case("x-supacloud-internal-auth")
            || name
                .as_str()
                .eq_ignore_ascii_case("x-supacloud-internal-token")
            || name
                .as_str()
                .eq_ignore_ascii_case("x-supacloud-worker-token")
            || name
                .as_str()
                .eq_ignore_ascii_case("x-supacloud-worker-spec")
        {
            continue;
        }
        req = req.header(name, value);
    }
    if let Some(sub) = verified_sub {
        req = req.header(VERIFIED_JWT_SUB_HEADER, sub);
    }

    match req.send().await {
        Ok(upstream) => {
            let status =
                StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut out_headers = HeaderMap::new();
            for (k, v) in upstream.headers() {
                if !matches!(
                    k.as_str(),
                    "transfer-encoding" | "connection" | "content-length"
                ) {
                    out_headers.insert(k.clone(), v.clone());
                }
            }
            let bytes = upstream.bytes().await.unwrap_or_default();
            if let Err(err) = state.body_budget.check_response_len(bytes.len()) {
                return (
                    StatusCode::BAD_GATEWAY,
                    Json(json!({ "error": "WORKER_RESPONSE_TOO_LARGE", "message": err })),
                )
                    .into_response();
            }
            if is_background && !out_headers.contains_key("x-supacloud-background-envelope") {
                out_headers.insert(
                    "x-supacloud-background-envelope",
                    HeaderValue::from_static("true"),
                );
                out_headers.insert(
                    "x-supacloud-background-pool",
                    HeaderValue::from_static("true"),
                );
            }
            let _ = Value::Null;
            (status, out_headers, bytes).into_response()
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "THIN_WORKER_DISPATCH_FAILED", "message": err.to_string() })),
        )
            .into_response(),
    }
}

pub async fn run_edge_supervisor_cli(args: &[String]) -> i32 {
    if args.first().map(String::as_str) == Some("bundle-function") {
        return control_routes::run_bundle_function_cli(&args[1..]);
    }
    if args.len() == 1 && (args[0] == "--version" || args[0] == "-V") {
        println!("supacloud-edge-runtime {EDGE_SUPERVISOR_VERSION}");
        return 0;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!(
            "Usage:\n  supacloud-edge-supervisor [--port <9005>] [--functions-dir <dir>] [--worker-upstream <url>]\n  supacloud-edge-supervisor bundle-function --source-dir <dir> --entrypoint <file> --output <file>\n  supacloud-edge-supervisor --version"
        );
        return 0;
    }

    let mut host = std::env::var("EDGE_RUNTIME_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let mut port: u16 = std::env::var("EDGE_RUNTIME_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(9005);
    let mut functions_dir = PathBuf::from(
        std::env::var("SUPACLOUD_FUNCTIONS_DIR")
            .or_else(|_| std::env::var("EDGE_FUNCTIONS_DIR"))
            .unwrap_or_else(|_| "/var/lib/supacloud/functions".to_owned()),
    );
    let mut worker_upstream = std::env::var("SUPACLOUD_EDGE_JS_WORKER_URL").ok();

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--host" => {
                if let Some(v) = args.get(i + 1) {
                    host = v.clone();
                    i += 2;
                    continue;
                }
            }
            "--port" => {
                if let Some(v) = args.get(i + 1) {
                    if let Ok(p) = v.parse() {
                        port = p;
                        i += 2;
                        continue;
                    }
                }
            }
            "--functions-dir" => {
                if let Some(v) = args.get(i + 1) {
                    functions_dir = PathBuf::from(v);
                    i += 2;
                    continue;
                }
            }
            "--worker-upstream" => {
                if let Some(v) = args.get(i + 1) {
                    worker_upstream = Some(v.clone());
                    i += 2;
                    continue;
                }
            }
            _ => {}
        }
        i += 1;
    }

    let _ = fs::create_dir_all(&functions_dir);
    let addr: SocketAddr = match format!("{host}:{port}").parse() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("invalid listen address {host}:{port}: {e}");
            return 2;
        }
    };
    let secret_bytes = supacloud_runtime_core::security::resolve_required_or_ephemeral_secret(
        "EDGE_SUPERVISOR_INTERNAL_TOKEN",
        &[
            "EDGE_RUNTIME_MASTER_KEY",
            "WORKER_SUPERVISOR_INTERNAL_TOKEN",
            "SUPACLOUD_INTERNAL_AUTH_TOKEN",
            "MASTER_TOKEN",
        ],
    );
    let internal_token = Some(String::from_utf8_lossy(&secret_bytes).into_owned());
    let state = Arc::new(
        EdgeSupervisorState::new(functions_dir, worker_upstream)
            .with_internal_token(internal_token),
    );
    let app = build_edge_supervisor_router(state);
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("failed to bind {addr}: {e}");
            return 1;
        }
    };
    tracing::info!(%addr, "supacloud-edge-supervisor listening");
    if let Err(e) = axum::serve(listener, app)
        .with_graceful_shutdown(supacloud_runtime_core::shutdown_signal())
        .await
    {
        eprintln!("edge-supervisor server error: {e}");
        return 1;
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};

    #[test]
    fn worker_lease_guard_releases_slot_on_drop_and_digest_cache_invalidates_on_tamper() {
        let tmp = tempfile::tempdir().unwrap();
        let fn_file = tmp.path().join("fn.js");
        let v1 = b"export default { fetch() { return new Response('v1'); } };";
        fs::write(&fn_file, v1).unwrap();
        let d1 = hex::encode(Sha256::digest(v1));

        let state = EdgeSupervisorState::new(tmp.path().to_path_buf(), None)
            .with_internal_token(Some("tok".into()));
        assert!(state.attest_cached(&fn_file, &d1).is_ok());
        assert_eq!(state.digest_cache.lock().len(), 1);

        fs::write(
            &fn_file,
            b"export default { fetch() { return new Response('tampered-payload'); } };",
        )
        .unwrap();
        assert!(state.attest_cached(&fn_file, &d1).is_err());

        {
            let _guard = WorkerLeaseGuard::acquire(&state, "p1", "fn", 1_000).unwrap();
            assert_eq!(state.pool.lock().snapshot()["p1/fn"].in_flight_requests, 1);
            assert_eq!(state.pool.lock().total_active_workers(), 1);
        }
        assert_eq!(state.pool.lock().snapshot()["p1/fn"].in_flight_requests, 0);
        assert_eq!(state.pool.lock().evict_idle(u64::MAX), 1);
        assert_eq!(state.pool.lock().total_active_workers(), 0);
    }

    #[tokio::test]
    async fn attests_bundle_digest_enforces_internal_auth_and_jwt_tracks_otlp_and_reports_zero_idle_workers(
    ) {
        let tmp = tempfile::tempdir().unwrap();
        let fn_file = tmp.path().join("hello.js");
        let code_bytes = b"export default { fetch() { return new Response('ok'); } };";
        fs::write(&fn_file, code_bytes).unwrap();
        let digest = hex::encode(Sha256::digest(code_bytes));

        let internal_tok = "edge-internal-secret-token-32bytes";
        let mut state = EdgeSupervisorState::new(tmp.path().to_path_buf(), None)
            .with_internal_token(Some(internal_tok.to_owned()));
        state.cgroup_dirs.clear();
        let state = Arc::new(state);
        let app = build_edge_supervisor_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = Client::builder().no_proxy().build().unwrap();
        let base = format!("{}://{addr}", "http");

        let health_resp = client.get(format!("{base}/health")).send().await.unwrap();
        assert_eq!(health_resp.status(), StatusCode::OK);

        let jwt_secret = "edge-jwt-secret-key-at-least-32-chars-long";
        let spec = ActivatedEdgeFunctionSpec {
            project_ref: "p1".to_owned(),
            slug: "hello".to_owned(),
            entrypoint_path: fn_file,
            expected_sha256: digest,
            verify_jwt: true,
            compat_epoch: supacloud_contracts::CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
            egress_policy: EdgeProjectEgressPolicy::default(),
            auth_secrets: EdgeProjectAuthSecrets {
                project_ref: "p1".to_owned(),
                anon_key: None,
                service_role_key: None,
                jwt_secret: Some(jwt_secret.to_owned()),
                required_issuer: None,
            },
        };

        let mut retired_spec = spec.clone();
        retired_spec.compat_epoch = 1;
        let retired_act = client
            .post(format!("{base}/internal/functions/activate"))
            .header("x-supacloud-internal-auth", internal_tok)
            .json(&retired_spec)
            .send()
            .await
            .unwrap();
        assert_eq!(retired_act.status(), StatusCode::SERVICE_UNAVAILABLE);

        let unauth_act = client
            .post(format!("{base}/internal/functions/activate"))
            .json(&spec)
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_act.status(), StatusCode::UNAUTHORIZED);

        let act_resp = client
            .post(format!("{base}/internal/functions/activate"))
            .header("x-supacloud-internal-auth", internal_tok)
            .json(&spec)
            .send()
            .await
            .unwrap();
        assert_eq!(act_resp.status(), StatusCode::OK);

        let unauth_resp = client
            .post(format!("{base}/p1/hello"))
            .header(VERIFIED_JWT_SUB_HEADER, "spoofed-admin")
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_resp.status(), StatusCode::UNAUTHORIZED);

        let tok = encode(
            &Header::new(Algorithm::HS256),
            &json!({ "sub": "real-user-7", "exp": 4_102_444_800_u64 }),
            &EncodingKey::from_secret(jwt_secret.as_bytes()).unwrap(),
        )
        .unwrap();
        let ok_resp = client
            .post(format!("{base}/p1/hello"))
            .bearer_auth(tok)
            .send()
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), StatusCode::OK);

        let flush_resp: serde_json::Value = client
            .post(format!("{base}/internal/otlp/flush"))
            .header("x-supacloud-internal-auth", internal_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            flush_resp["resourceSpans"][0]["scopeSpans"][0]["spans"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
}
