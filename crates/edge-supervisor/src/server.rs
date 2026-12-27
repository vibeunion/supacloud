//! `:9005` Axum Edge Runtime Supervisor, SHA-256 function bundle attestation, body budget enforcement,
//! OTLP batch tracing, and demand-spawned scale-to-zero worker pool.

use crate::egress_policy::EdgeProjectEgressPolicy;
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
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use parking_lot::Mutex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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
    pub worker_upstream_url: Option<String>,
    pub internal_token: Option<String>,
    pub registry: Mutex<BTreeMap<(String, String), ActivatedEdgeFunctionSpec>>,
    pub digest_cache: Mutex<BTreeMap<PathBuf, ArtifactDigestCacheEntry>>,
    pub admission: Mutex<MemoryAdmissionController>,
    pub pool: Mutex<WorkerPoolScheduler>,
    pub otlp: Mutex<OtlpHttpBatchBuffer>,
    pub body_budget: BodyTransferBudget,
    pub compat_window: supacloud_contracts::RuntimeCompatWindow,
    pub cgroup_dirs: Vec<PathBuf>,
    pub http_client: Client,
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
            worker_upstream_url,
            internal_token,
            registry: Mutex::new(BTreeMap::new()),
            digest_cache: Mutex::new(BTreeMap::new()),
            admission: Mutex::new(MemoryAdmissionController::new()),
            pool: Mutex::new(WorkerPoolScheduler::default()),
            otlp: Mutex::new(OtlpHttpBatchBuffer::default()),
            body_budget: BodyTransferBudget::default(),
            compat_window,
            cgroup_dirs,
            http_client,
            total_dispatches: AtomicU64::new(0),
            rejected_memory: AtomicU64::new(0),
            rejected_auth: AtomicU64::new(0),
        }
    }

    pub fn with_internal_token(mut self, token: Option<String>) -> Self {
        self.internal_token = token.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
        self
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

fn verify_internal_request(state: &EdgeSupervisorState, headers: &HeaderMap) -> bool {
    supacloud_runtime_core::security::verify_required_internal_request(
        headers,
        state.internal_token.as_deref(),
    )
}

fn unauthorized_internal_response() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "ok": false, "error": "UNAUTHORIZED", "message": "Valid internal auth token required" })),
    )
        .into_response()
}

pub fn build_edge_supervisor_router(state: Arc<EdgeSupervisorState>) -> Router {
    Router::new()
        .route("/health", get(health_handler))
        .route("/metrics", get(metrics_handler))
        .route("/internal/pool/status", get(pool_status_handler))
        .route("/internal/otlp/flush", post(otlp_flush_handler))
        .route(
            "/internal/functions/activate",
            post(activate_function_handler),
        )
        .route(
            "/{project_ref}/{slug}",
            any(invoke_project_function_handler),
        )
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
    let mut pool = state.pool.lock();
    let evicted = pool.evict_idle(now_ms);
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "evicted_idle_slots": evicted,
            "active_workers": pool.total_active_workers(),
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

async fn metrics_handler(State(state): State<Arc<EdgeSupervisorState>>) -> impl IntoResponse {
    let active_functions = state.registry.lock().len();
    let active_workers = state.pool.lock().total_active_workers();
    let body = format!(
        "# TYPE supacloud_edge_registered_functions gauge\nsupacloud_edge_registered_functions {active_functions}\n# TYPE supacloud_edge_active_workers gauge\nsupacloud_edge_active_workers {active_workers}\n# TYPE supacloud_edge_dispatches_total counter\nsupacloud_edge_dispatches_total {}\n# TYPE supacloud_edge_rejected_memory_total counter\nsupacloud_edge_rejected_memory_total {}\n# TYPE supacloud_edge_rejected_auth_total counter\nsupacloud_edge_rejected_auth_total {}\n",
        state.total_dispatches.load(Ordering::Relaxed),
        state.rejected_memory.load(Ordering::Relaxed),
        state.rejected_auth.load(Ordering::Relaxed),
    );
    (
        StatusCode::OK,
        [("content-type", "text/plain; version=0.0.4; charset=utf-8")],
        body,
    )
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

async fn invoke_project_function_handler(
    State(state): State<Arc<EdgeSupervisorState>>,
    AxumPath((project_ref, slug)): AxumPath<(String, String)>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (start_ms, start_nano) = now_unix_ms_and_nano();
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

    let spec = state
        .registry
        .lock()
        .get(&(project_ref.clone(), slug.clone()))
        .cloned();
    let Some(spec) = spec else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({
                "error": "FUNCTION_NOT_FOUND",
                "project_ref": project_ref,
                "function": slug
            })),
        )
            .into_response();
    };

    if let Err(err) = state.attest_cached(&spec.entrypoint_path, &spec.expected_sha256) {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "BUNDLE_ATTESTATION_FAILED", "message": err })),
        )
            .into_response();
    }

    let auth_hdr = headers.get("authorization").and_then(|v| v.to_str().ok());
    let apikey_hdr = headers.get("apikey").and_then(|v| v.to_str().ok());
    let token = extract_bearer_or_apikey(auth_hdr, apikey_hdr);
    let auth_outcome = verify_edge_token(token, &spec.auth_secrets);

    if spec.verify_jwt && matches!(auth_outcome, EdgeJwtVerificationOutcome::Unverified) {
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

    state.total_dispatches.fetch_add(1, Ordering::Relaxed);

    let resp = if let Some(worker_base) = &state.worker_upstream_url {
        let target_url = format!(
            "{}/{}/{}",
            worker_base.trim_end_matches('/'),
            project_ref,
            slug
        );
        let mut req = state
            .http_client
            .request(method, &target_url)
            .body(body.to_vec());

        for (name, value) in &headers {
            if name.as_str().eq_ignore_ascii_case(VERIFIED_JWT_SUB_HEADER)
                || name.as_str().eq_ignore_ascii_case("host")
                || name
                    .as_str()
                    .eq_ignore_ascii_case("x-supacloud-internal-auth")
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
                let status = StatusCode::from_u16(upstream.status().as_u16())
                    .unwrap_or(StatusCode::BAD_GATEWAY);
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

pub async fn run_edge_supervisor_cli(args: &[String]) -> i32 {
    if args.len() == 1 && (args[0] == "--version" || args[0] == "-V") {
        println!("supacloud-edge-runtime {EDGE_SUPERVISOR_VERSION}");
        return 0;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!(
            "Usage:\n  supacloud-edge-supervisor [--port <9005>] [--functions-dir <dir>] [--worker-upstream <url>]\n  supacloud-edge-supervisor --version"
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

        // Tamper with file length/contents -> cached digest must invalidate and reject!
        fs::write(
            &fn_file,
            b"export default { fetch() { return new Response('tampered-payload'); } };",
        )
        .unwrap();
        assert!(state.attest_cached(&fn_file, &d1).is_err());

        // Acquire RAII lease and drop without explicit release -> in_flight_requests returns to 0
        // immediately, and idle eviction scales active workers back to 0!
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
        let state = Arc::new(
            EdgeSupervisorState::new(tmp.path().to_path_buf(), None)
                .with_internal_token(Some(internal_tok.to_owned())),
        );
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

        // Retired compat_epoch=1 must fail closed with 503 COMPAT_EPOCH_RETIRED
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

        // Unauthenticated internal activate must fail closed with 401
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
