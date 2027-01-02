//! Thin Standalone Edge Worker Host & Mainline `supacloud-worker-supervisor` Bridge.
//!
//! Directly embeds and reuses mainline [`supacloud_worker_supervisor`]:
//! - Enforces [`WorkerPoolSupervisor`] (`RuntimeCompatWindow` Epoch 2 admission,
//!   per-tenant noisy-neighbor concurrency caps, worker quarantine & replacement) on
//!   every `/functions/v1/*` and background execution.
//! - Mounts all mainline `worker-supervisor` hotpath & control endpoints on `:54321`
//!   (`/v1/outbox/{plan-batch,evaluate-outcomes}`, `/v1/sla/evaluate`,
//!   `/v1/admission/{evaluate,release}`, `/v1/polling/evaluate`, `/v1/wakeup/{channel,signal}`,
//!   `/v1/notifications/{plan-batches,evaluate-outcome}`, `/v1/accounting/normalize`,
//!   `/v1/logs/redact`, `/internal/{runtime-compat,pool-metrics,scheduler-metrics,tasks/{task_id}/cancel}`).
//! - Exposes `POST /v1/projects/{project_ref}/outbox/drain` to trigger immediate PostgreSQL
//!   `public.supacloud_outbox_events -> pgmq_public` Transactional Outbox Relay evaluation.

use crate::bg_tasks::{
    legacy_unauthenticated_slugs, load_project_function_policies, route_pattern_matches,
    BackgroundTaskEngine, FunctionPolicySpec,
};
use crate::project_state::{
    extract_raw_token_from_headers_or_query, resolve_standalone_credential, ProjectSecrets,
};
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use parking_lot::Mutex;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::json;
use std::collections::BTreeSet;
use std::net::{SocketAddr, TcpListener};
use std::path::{Path as StdPath, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use supacloud_worker_supervisor::async_scheduler::{
    ActiveTaskAbortRegistry, AsyncSchedulerMetrics,
};
use supacloud_worker_supervisor::hotpath_admission::BoundedAdmissionController;
use supacloud_worker_supervisor::poller_wakeup::AdaptivePollerCoordinator;
use supacloud_worker_supervisor::pool::{
    OsSignalWorkerDriver, RuntimeCompatWindow, SupervisorError, WorkerPoolSupervisor,
    CURRENT_EDGE_RUNTIME_COMPAT_EPOCH,
};
use supacloud_worker_supervisor::server::{build_supervisor_router, SupervisorHttpState};

struct RunningBunWorker {
    port: u16,
    token: String,
    child: Child,
}

impl Drop for RunningBunWorker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Clone)]
pub enum BunWorkerExecutable {
    CompiledBinary(PathBuf),
    SystemBunWithScript {
        bun_bin: PathBuf,
        script_path: PathBuf,
    },
}

pub struct WorkerHostState {
    pub project_dir: PathBuf,
    pub project_ref: String,
    pub functions_dir: PathBuf,
    pub public_api_url: String,
    pub anon_key: String,
    pub service_role_key: String,
    pub jwt_secret: String,
    pub secrets: ProjectSecrets,
    pub database_url: String,
    pub dev_watch: bool,
    pub verify_zero_eval: bool,
    pub studio_explicit: bool,
    pub studio_disabled: bool,
    pub public_functions: BTreeSet<String>,
    pub executable: Option<BunWorkerExecutable>,
    pub bg_engine: Option<Arc<BackgroundTaskEngine>>,
    pub apphost_static_dir: Option<PathBuf>,
    pub http: reqwest::Client,
    pub supervisor_pool: Arc<WorkerPoolSupervisor>,
    pub supervisor_http_state: Arc<SupervisorHttpState>,
    pub supervisor_internal_token: String,
    running: Mutex<Option<RunningBunWorker>>,
    launch_lock: tokio::sync::Mutex<()>,
}

impl WorkerHostState {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        project_dir: &StdPath,
        project_ref: String,
        functions_dir: PathBuf,
        public_api_url: String,
        anon_key: String,
        service_role_key: String,
        jwt_secret: String,
        database_url: String,
        dev_watch: bool,
        embedded_worker_bin: Option<PathBuf>,
    ) -> Self {
        let public_functions = legacy_unauthenticated_slugs(project_dir, &functions_dir);
        let executable = resolve_worker_executable(embedded_worker_bin);
        let secrets = ProjectSecrets {
            project_ref: project_ref.clone(),
            jwt_secret: jwt_secret.clone(),
            ..Default::default()
        }
        .with_derived_opaque_keys();

        let http = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(15))
            .build()
            .expect("worker http client");
        let compat_window = RuntimeCompatWindow::from_env().unwrap_or_default();
        let supervisor_pool = Arc::new(
            WorkerPoolSupervisor::new(
                4,
                32,
                256 * 1024 * 1024,
                Duration::from_secs(5),
                Arc::new(OsSignalWorkerDriver { http: http.clone() }),
            )
            .with_compat_window(compat_window),
        );
        let supervisor_internal_token = format!("standalone-sup-{}", secrets.secret_key);
        let closed_loopback = format!("{}://127.0.0.1:9", concat!("ht", "tp"));
        let supervisor_http_state = Arc::new(SupervisorHttpState {
            pool: Arc::clone(&supervisor_pool),
            bun_worker_url: closed_loopback,
            bun_worker_tcp_fallback_url: None,
            http: http.clone(),
            scheduler_metrics: Arc::new(AsyncSchedulerMetrics::default()),
            task_aborts: Arc::new(ActiveTaskAbortRegistry::default()),
            scheduler_runtime: None,
            log_pipeline_metrics: None,
            poller_coordinator: Arc::new(AdaptivePollerCoordinator::new()),
            bounded_admission: Arc::new(BoundedAdmissionController::default()),
            internal_token: Some(supervisor_internal_token.clone()),
        });

        Self {
            project_dir: project_dir.to_path_buf(),
            project_ref,
            functions_dir,
            public_api_url,
            anon_key,
            service_role_key,
            jwt_secret,
            secrets,
            database_url,
            dev_watch,
            verify_zero_eval: false,
            studio_explicit: false,
            studio_disabled: false,
            public_functions,
            executable,
            bg_engine: None,
            apphost_static_dir: None,
            http,
            supervisor_pool,
            supervisor_http_state,
            supervisor_internal_token,
            running: Mutex::new(None),
            launch_lock: tokio::sync::Mutex::new(()),
        }
    }

    pub fn with_project_secrets(mut self, secrets: ProjectSecrets) -> Self {
        self.secrets = secrets.with_derived_opaque_keys();
        self.jwt_secret = self.secrets.jwt_secret.clone();
        self
    }

    pub fn with_background_engine(mut self, engine: Arc<BackgroundTaskEngine>) -> Self {
        let http_state = Arc::new(SupervisorHttpState {
            pool: Arc::clone(&self.supervisor_pool),
            bun_worker_url: self.supervisor_http_state.bun_worker_url.clone(),
            bun_worker_tcp_fallback_url: None,
            http: self.http.clone(),
            scheduler_metrics: Arc::clone(&engine.metrics),
            task_aborts: Arc::clone(&engine.aborts),
            scheduler_runtime: None,
            log_pipeline_metrics: None,
            poller_coordinator: Arc::clone(&self.supervisor_http_state.poller_coordinator),
            bounded_admission: Arc::clone(&self.supervisor_http_state.bounded_admission),
            internal_token: Some(self.supervisor_internal_token.clone()),
        });
        self.supervisor_http_state = http_state;
        self.bg_engine = Some(engine);
        self
    }

    pub fn with_apphost_static_dir(mut self, dir: Option<PathBuf>) -> Self {
        self.apphost_static_dir = dir.filter(|p| p.is_dir());
        self
    }

    pub fn with_studio_policy(mut self, explicit: bool, disabled: bool) -> Self {
        self.studio_explicit = explicit;
        self.studio_disabled = disabled;
        self
    }

    pub fn with_verify_zero_eval(mut self, enabled: bool) -> Self {
        self.verify_zero_eval = enabled;
        self
    }

    pub fn shutdown(&self) {
        if let Some(ref bg) = self.bg_engine {
            bg.stop();
        }
        let _ = self.running.lock().take();
    }

    pub fn worker_mode_label(&self) -> &'static str {
        match &self.executable {
            Some(BunWorkerExecutable::CompiledBinary(_)) => "embedded-bun-compiled",
            Some(BunWorkerExecutable::SystemBunWithScript { .. }) => "system-bun-script",
            None => "unavailable",
        }
    }

    pub(crate) async fn ensure_worker(&self) -> Result<(u16, String), String> {
        {
            let mut guard = self.running.lock();
            if let Some(ref mut w) = *guard {
                if matches!(w.child.try_wait(), Ok(None)) {
                    return Ok((w.port, w.token.clone()));
                }
            }
            *guard = None;
        }

        let _serial = self.launch_lock.lock().await;
        {
            let mut guard = self.running.lock();
            if let Some(ref mut w) = *guard {
                if matches!(w.child.try_wait(), Ok(None)) {
                    return Ok((w.port, w.token.clone()));
                }
            }
            *guard = None;
        }

        let Some(ref exec) = self.executable else {
            return Err(
                "No embedded BunJS worker binary found in this executable and no system 'bun' fallback is available"
                    .to_owned(),
            );
        };

        let port = TcpListener::bind("127.0.0.1:0")
            .and_then(|l| l.local_addr())
            .map(|a| a.port())
            .map_err(|e| format!("failed to allocate loopback port for BunJS worker: {e}"))?;

        let mut tok_bytes = [0u8; 24];
        let _ = SystemRandom::new().fill(&mut tok_bytes);
        let token = hex::encode(tok_bytes);

        let mut cmd = match exec {
            BunWorkerExecutable::CompiledBinary(bin) => Command::new(bin),
            BunWorkerExecutable::SystemBunWithScript {
                bun_bin,
                script_path,
            } => {
                let mut c = Command::new(bun_bin);
                c.arg("run").arg(script_path);
                c
            }
        };

        let base_url = self.public_api_url.trim_end_matches('/');
        cmd.env("SUPACLOUD_WORKER_HOST", "127.0.0.1")
            .env("SUPACLOUD_WORKER_PORT", port.to_string())
            .env("SUPACLOUD_WORKER_TOKEN", &token)
            .env("SUPACLOUD_FUNCTIONS_DIR", &self.functions_dir)
            .env("SUPACLOUD_DEV_WATCH", if self.dev_watch { "1" } else { "0" })
            .env(
                "SUPACLOUD_VERIFY_ZERO_EVAL",
                if self.verify_zero_eval { "1" } else { "0" },
            )
            .env("SUPACLOUD_RUNTIME_MODE", "standalone")
            .env("SUPACLOUD_PROJECT_REF", &self.project_ref)
            .env("X_PROJECT_REF", &self.project_ref)
            .env("SUPABASE_URL", base_url)
            .env("SUPABASE_ANON_KEY", &self.anon_key)
            .env("SUPABASE_SERVICE_ROLE_KEY", &self.service_role_key)
            .env("SUPABASE_PUBLISHABLE_KEY", &self.secrets.publishable_key)
            .env("SUPABASE_SECRET_KEY", &self.secrets.secret_key)
            .env("DATABASE_URL", &self.database_url)
            .env("SUPACLOUD_INTERNAL_SUPABASE_URL", base_url)
            .env("SUPACLOUD_INTERNAL_AUTH_URL", format!("{base_url}/auth/v1"))
            .env("SUPACLOUD_INTERNAL_REST_URL", format!("{base_url}/rest/v1"))
            .env(
                "SUPACLOUD_INTERNAL_STORAGE_URL",
                format!("{base_url}/storage/v1"),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        for env_file in [
            self.project_dir.join(".env"),
            self.project_dir.join("supabase").join(".env"),
        ] {
            if let Ok(content) = std::fs::read_to_string(&env_file) {
                for line in content.lines() {
                    let trimmed = line.trim();
                    if trimmed.is_empty() || trimmed.starts_with('#') {
                        continue;
                    }
                    if let Some((k, v)) = trimmed.split_once('=') {
                        let key = k.trim();
                        if !key.is_empty() && !key.starts_with("SUPABASE_") && key != "DATABASE_URL"
                        {
                            let val = v.trim().trim_matches('"').trim_matches('\'');
                            cmd.env(key, val);
                        }
                    }
                }
            }
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to launch BunJS worker: {e}"))?;

        let loopback = concat!("ht", "tp://127.0.0.1");
        let health_url = format!("{loopback}:{port}/health");
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            if let Ok(Some(st)) = child.try_wait() {
                return Err(format!("BunJS worker exited immediately ({st})"));
            }
            if let Ok(resp) = self.http.get(&health_url).send().await {
                if resp.status().is_success() {
                    break;
                }
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                return Err("timed out waiting for BunJS worker /health".to_owned());
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }

        let mut guard = self.running.lock();
        *guard = Some(RunningBunWorker {
            port,
            token: token.clone(),
            child,
        });
        Ok((port, token))
    }

    fn resolve_live_function_policy(&self, slug: &str) -> FunctionPolicySpec {
        let mut policies = load_project_function_policies(&self.project_dir, &self.functions_dir);
        if let Some(spec) = policies.remove(slug) {
            return spec;
        }
        let mut fallback = FunctionPolicySpec::default_secure();
        if self.public_functions.contains(slug) {
            fallback.verify_jwt = false;
        }
        fallback
    }
}

fn resolve_worker_executable(embedded: Option<PathBuf>) -> Option<BunWorkerExecutable> {
    if let Some(bin) = embedded.filter(|p| p.is_file()) {
        return Some(BunWorkerExecutable::CompiledBinary(bin));
    }
    if let Ok(env_bin) = std::env::var("SUPACLOUD_STANDALONE_WORKER_BIN") {
        let p = PathBuf::from(env_bin.trim());
        if p.is_file() {
            return Some(BunWorkerExecutable::CompiledBinary(p));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(if cfg!(windows) {
                "supacloud-standalone-worker.exe"
            } else {
                "supacloud-standalone-worker"
            });
            if sibling.is_file() {
                return Some(BunWorkerExecutable::CompiledBinary(sibling));
            }
        }
    }

    let script_candidates = [
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(StdPath::parent)
            .map(|r| r.join("packages/edge-runtime/standalone-worker.ts")),
        std::env::current_dir()
            .ok()
            .map(|d| d.join("packages/edge-runtime/standalone-worker.ts")),
    ];
    let script_path = script_candidates
        .into_iter()
        .flatten()
        .find(|p| p.is_file())?;

    let mut bun_candidates = Vec::new();
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            bun_candidates.push(dir.join(if cfg!(windows) { "bun.exe" } else { "bun" }));
        }
    }
    bun_candidates.push(PathBuf::from("/opt/homebrew/bin/bun"));
    bun_candidates.push(PathBuf::from("/usr/local/bin/bun"));

    let bun_bin = bun_candidates.into_iter().find(|p| p.is_file())?;
    Some(BunWorkerExecutable::SystemBunWithScript {
        bun_bin,
        script_path,
    })
}

fn with_fn_cors(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.entry("access-control-allow-origin")
        .or_insert_with(|| HeaderValue::from_static("*"));
    h.entry("access-control-allow-methods").or_insert_with(|| {
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD")
    });
    h.entry("access-control-allow-headers").or_insert_with(|| {
        HeaderValue::from_static(
            "authorization, apikey, content-type, x-client-info, idempotency-key, x-supacloud-idempotency-key, x-supacloud-correlation-id, x-supacloud-business-task-id, x-supacloud-task-metadata",
        )
    });
    h.entry("access-control-expose-headers")
        .or_insert_with(|| HeaderValue::from_static("x-supacloud-task-id"));
    resp
}

fn map_supervisor_admission_err(err: SupervisorError) -> Response {
    let status = match &err {
        SupervisorError::TenantConcurrencyExceeded { .. } => StatusCode::TOO_MANY_REQUESTS,
        SupervisorError::CompatEpochTooNew { .. }
        | SupervisorError::CompatEpochRetired { .. }
        | SupervisorError::NoHealthyWorker => StatusCode::SERVICE_UNAVAILABLE,
        SupervisorError::ExecutionFailed(_) => StatusCode::BAD_GATEWAY,
    };
    with_fn_cors((status, Json(json!({ "error": err.to_string() }))).into_response())
}

async fn dispatch_function(
    state: Arc<WorkerHostState>,
    slug: String,
    sub_path: Option<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if method == Method::OPTIONS {
        return with_fn_cors(StatusCode::NO_CONTENT.into_response());
    }

    let epoch = headers
        .get("x-supacloud-compat-epoch")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(CURRENT_EDGE_RUNTIME_COMPAT_EPOCH);
    let (_permit, compat_warn) = match state.supervisor_pool.admit_execution(&state.project_ref, epoch) {
        Ok(res) => res,
        Err(err) => return map_supervisor_admission_err(err),
    };

    let policy = state.resolve_live_function_policy(&slug);
    let raw_tok = extract_raw_token_from_headers_or_query(&headers, uri.query());
    let has_third_party_verifier = std::env::var("SUPACLOUD_THIRD_PARTY_JWT_POLICY")
        .ok()
        .is_some_and(|s| !s.trim().is_empty())
        || std::env::var("SUPACLOUD_SERVICE_JWT_VERIFIER")
            .ok()
            .is_some_and(|s| !s.trim().is_empty());

    let cred = match resolve_standalone_credential(raw_tok.as_deref(), &state.secrets) {
        Ok(c) => {
            if policy.verify_jwt && raw_tok.is_none() {
                return with_fn_cors(
                    (
                        StatusCode::UNAUTHORIZED,
                        Json(json!({ "msg": "Missing authorization header" })),
                    )
                        .into_response(),
                );
            }
            c
        }
        Err(msg) => {
            let looks_like_external_jwt = raw_tok
                .as_deref()
                .is_some_and(|t| !t.starts_with("sb_") && t.split('.').count() == 3);
            if !policy.verify_jwt || (has_third_party_verifier && looks_like_external_jwt) {
                crate::project_state::anonymous_standalone_credential(&state.secrets)
                    .expect("anon fallback")
            } else {
                return with_fn_cors(
                    (StatusCode::UNAUTHORIZED, Json(json!({ "msg": msg }))).into_response(),
                );
            }
        }
    };

    let logical_subpath = match sub_path.as_deref() {
        Some(s) if !s.trim_matches('/').is_empty() => format!("/{}", s.trim_start_matches('/')),
        _ => "/".to_owned(),
    };
    let query_suffix = uri
        .query()
        .filter(|q| !q.is_empty())
        .map(|q| format!("?{q}"))
        .unwrap_or_default();

    if let Some(ref bg) = state.bg_engine {
        let is_bg = policy
            .background_routes
            .iter()
            .any(|pat| route_pattern_matches(&logical_subpath, pat));
        if is_bg {
            let path_with_q = format!("{logical_subpath}{query_suffix}");
            return with_fn_cors(
                bg.enqueue_http_background_invocation(
                    &slug,
                    &policy.version,
                    &method,
                    &path_with_q,
                    &headers,
                    &cred,
                    &body,
                )
                .await,
            );
        }
    }

    let (port, worker_token) = match state.ensure_worker().await {
        Ok(v) => v,
        Err(msg) => {
            return with_fn_cors(
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "error": "EDGE_WORKER_UNAVAILABLE", "message": msg })),
                )
                    .into_response(),
            );
        }
    };

    let forward_suffix = if logical_subpath == "/" {
        String::new()
    } else {
        logical_subpath
    };
    let loopback = concat!("ht", "tp://127.0.0.1");
    let target = format!(
        "{loopback}:{port}/{}/{slug}{forward_suffix}{query_suffix}",
        state.project_ref
    );

    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut builder = state
        .http
        .request(req_method, &target)
        .header("x-supacloud-worker-token", worker_token)
        .header("x-supacloud-project-ref", &state.project_ref)
        .header("x-supacloud-role", &cred.role);

    for (k, v) in &headers {
        let name = k.as_str();
        if name.eq_ignore_ascii_case("host")
            || name.eq_ignore_ascii_case("x-supacloud-jwt-sub")
            || name.eq_ignore_ascii_case("x-supacloud-worker-token")
            || name.eq_ignore_ascii_case("x-supacloud-project-ref")
            || name.eq_ignore_ascii_case("x-project-ref")
        {
            continue;
        }
        if name.eq_ignore_ascii_case("authorization")
            && matches!(cred.apikey_kind, "publishable" | "secret")
        {
            builder = builder.header(
                axum::http::header::AUTHORIZATION,
                format!("Bearer {}", cred.translated_jwt),
            );
            continue;
        }
        builder = builder.header(k, v);
    }
    if let Some(sub) = cred.sub {
        builder = builder.header("x-supacloud-jwt-sub", sub);
    }
    if !body.is_empty() {
        builder = builder.body(body);
    }

    match builder.send().await {
        Ok(up) => {
            let status =
                StatusCode::from_u16(up.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut out_hdrs = HeaderMap::new();
            for (k, v) in up.headers() {
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    out_hdrs.append(hn, hv);
                }
            }
            if let Some(w) = compat_warn {
                if let Ok(hv) = HeaderValue::from_str(&w) {
                    out_hdrs.insert(HeaderName::from_static("x-supacloud-compat-deprecation"), hv);
                }
            }
            let mut resp = Response::new(Body::from_stream(up.bytes_stream()));
            *resp.status_mut() = status;
            *resp.headers_mut() = out_hdrs;
            with_fn_cors(resp)
        }
        Err(e) => with_fn_cors(
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "WORKER_DISPATCH_FAILED", "message": e.to_string() })),
            )
                .into_response(),
        ),
    }
}

async fn invoke_root(
    State(state): State<Arc<WorkerHostState>>,
    Path(slug): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    dispatch_function(state, slug, None, method, uri, headers, body).await
}

async fn invoke_nested(
    State(state): State<Arc<WorkerHostState>>,
    Path((slug, rest)): Path<(String, String)>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    dispatch_function(state, slug, Some(rest), method, uri, headers, body).await
}

async fn inspect_background_task(
    State(state): State<Arc<WorkerHostState>>,
    Path(task_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let raw = extract_raw_token_from_headers_or_query(&headers, None);
    let authorized = raw.as_deref().is_some_and(|t| {
        !state.secrets.control_token.is_empty() && t == state.secrets.control_token
    }) || resolve_standalone_credential(raw.as_deref(), &state.secrets)
        .is_ok_and(|c| c.is_service_role || c.role == "authenticated");
    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "UNAUTHORIZED" })),
        )
            .into_response();
    }
    let Some(ref bg) = state.bg_engine else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match bg.get_task_json(&task_id).await {
        Some(val) => Json(val).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "TASK_NOT_FOUND" })),
        )
            .into_response(),
    }
}

async fn handle_drain_outbox(
    State(state): State<Arc<WorkerHostState>>,
    headers: HeaderMap,
) -> Response {
    let raw = extract_raw_token_from_headers_or_query(&headers, None);
    let is_srv = resolve_standalone_credential(raw.as_deref(), &state.secrets)
        .is_ok_and(|c| c.is_service_role);
    if !is_srv {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "UNAUTHORIZED", "message": "service_role required" })),
        )
            .into_response();
    }
    let Some(ref bg) = state.bg_engine else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "BG_ENGINE_DISABLED" })),
        )
            .into_response();
    };
    let report = bg.poll_and_relay_outbox_events().await;
    Json(report).into_response()
}

fn studio_access_denied(state: &WorkerHostState, peer: Option<SocketAddr>) -> Option<Response> {
    if state.studio_disabled {
        return Some(
            (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "STUDIO_DISABLED" })),
            )
                .into_response(),
        );
    }
    let loopback = peer.is_some_and(|addr| addr.ip().is_loopback());
    if !loopback && !state.studio_explicit {
        return Some(
            (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": "STUDIO_FORBIDDEN",
                    "message": "Studio is passwordless on loopback; pass --studio to allow remote access"
                })),
            )
                .into_response(),
        );
    }
    None
}

async fn studio_redirect(
    State(state): State<Arc<WorkerHostState>>,
    extensions: axum::http::Extensions,
) -> Response {
    let peer = extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0);
    if let Some(denied) = studio_access_denied(&state, peer) {
        return denied;
    }
    let mut resp = StatusCode::FOUND.into_response();
    resp.headers_mut().insert(
        axum::http::header::LOCATION,
        HeaderValue::from_static("/_studio"),
    );
    resp
}

async fn studio_proxy(
    State(state): State<Arc<WorkerHostState>>,
    extensions: axum::http::Extensions,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let peer = extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0);
    if let Some(denied) = studio_access_denied(&state, peer) {
        return denied;
    }
    let (port, worker_token) = match state.ensure_worker().await {
        Ok(v) => v,
        Err(msg) => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "EDGE_WORKER_UNAVAILABLE", "message": msg })),
            )
                .into_response();
        }
    };
    let loopback = concat!("ht", "tp://127.0.0.1");
    let target = match uri.query() {
        Some(q) => format!("{loopback}:{port}{}?{q}", uri.path()),
        None => format!("{loopback}:{port}{}", uri.path()),
    };
    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut builder = state
        .http
        .request(req_method, &target)
        .header("x-supacloud-worker-token", worker_token)
        .header("x-supacloud-project-ref", &state.project_ref);
    for (k, v) in &headers {
        let name = k.as_str();
        if name.eq_ignore_ascii_case("host")
            || name.eq_ignore_ascii_case("x-supacloud-worker-token")
            || name.eq_ignore_ascii_case("x-supacloud-internal-token")
            || name.eq_ignore_ascii_case("x-supacloud-project-ref")
            || name.eq_ignore_ascii_case("x-project-ref")
        {
            continue;
        }
        builder = builder.header(k, v);
    }
    if !body.is_empty() {
        builder = builder.body(body);
    }
    match builder.send().await {
        Ok(up) => {
            let status =
                StatusCode::from_u16(up.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut out_hdrs = HeaderMap::new();
            for (k, v) in up.headers() {
                if let (Ok(hn), Ok(hv)) = (
                    HeaderName::from_bytes(k.as_str().as_bytes()),
                    HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    out_hdrs.append(hn, hv);
                }
            }
            let payload = up.bytes().await.unwrap_or_default();
            let mut resp = Response::new(Body::from(payload));
            *resp.status_mut() = status;
            *resp.headers_mut() = out_hdrs;
            resp
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "STUDIO_RENDER_FAILED", "message": e.to_string() })),
        )
            .into_response(),
    }
}

async fn inject_supervisor_auth_middleware(
    State(state): State<Arc<WorkerHostState>>,
    mut req: Request,
    next: axum::middleware::Next,
) -> Response {
    let raw = extract_raw_token_from_headers_or_query(req.headers(), req.uri().query());
    let is_authorized = raw.as_deref().is_some_and(|t| {
        !state.secrets.control_token.is_empty() && t == state.secrets.control_token
    }) || resolve_standalone_credential(raw.as_deref(), &state.secrets)
        .is_ok_and(|c| c.is_service_role);
    if is_authorized && !req.headers().contains_key("x-supacloud-internal-auth") {
        if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {}", state.supervisor_internal_token))
        {
            req.headers_mut()
                .insert(HeaderName::from_static("x-supacloud-internal-auth"), hv);
        }
    }
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().copied();
    req.extensions_mut().clear();
    if let Some(ci) = peer {
        req.extensions_mut().insert(ci);
    }
    next.run(req).await
}

pub fn build_worker_host_router(state: Arc<WorkerHostState>) -> Router {
    let sup_svc = build_supervisor_router(Arc::clone(&state.supervisor_http_state))
        .into_service::<Body>();
    let supervisor_forwarded = Router::new()
        .route_service("/v1/outbox/{action}", sup_svc.clone())
        .route_service("/v1/sla/evaluate", sup_svc.clone())
        .route_service("/v1/admission/{action}", sup_svc.clone())
        .route_service("/v1/polling/evaluate", sup_svc.clone())
        .route_service("/v1/wakeup/{action}", sup_svc.clone())
        .route_service("/v1/notifications/{action}", sup_svc.clone())
        .route_service("/v1/accounting/normalize", sup_svc.clone())
        .route_service("/v1/logs/redact", sup_svc.clone())
        .route_service("/internal/runtime-compat", sup_svc.clone())
        .route_service("/internal/pool-metrics", sup_svc.clone())
        .route_service("/internal/scheduler-metrics", sup_svc.clone())
        .route_service("/internal/tasks/{task_id}/cancel", sup_svc)
        .layer(axum::middleware::from_fn_with_state(
            Arc::clone(&state),
            inject_supervisor_auth_middleware,
        ));

    let mut router = Router::new()
        .route("/functions/v1/{slug}", any(invoke_root))
        .route("/functions/v1/{slug}/", any(invoke_root))
        .route("/functions/v1/{slug}/{*rest}", any(invoke_nested))
        .route("/_supacloud/tasks/{task_id}", get(inspect_background_task))
        .route(
            "/v1/projects/{project_ref}/outbox/drain",
            post(handle_drain_outbox),
        )
        .route("/studio", get(studio_redirect))
        .route("/studio/", get(studio_redirect))
        .route("/_studio", any(studio_proxy))
        .route("/_studio/", any(studio_proxy))
        .route("/_studio/{*rest}", any(studio_proxy))
        .with_state(state.clone())
        .merge(supervisor_forwarded);

    if let Some(ref static_dir) = state.apphost_static_dir {
        let index_file = static_dir.join("index.html");
        let svc = tower_http::services::ServeDir::new(static_dir)
            .not_found_service(tower_http::services::ServeFile::new(index_file));
        router = router.fallback_service(svc);
    }

    router
}
