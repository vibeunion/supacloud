//! Demand-spawned BunJS Edge Function Worker supervisor for `/functions/v1/*`.
//!
//! Prioritizes the embedded compiled BunJS worker (`supacloud-standalone-worker` extracted
//! from the single binary's `SCR1` payload — zero external `bun` installation required!),
//! falling back to `SUPACLOUD_STANDALONE_WORKER_BIN` or local `bun` in repository dev mode.

use crate::project_state::verify_project_jwt;
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use parking_lot::Mutex;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::json;
use std::collections::BTreeSet;
use std::fs;
use std::net::{SocketAddr, TcpListener};
use std::path::{Path as StdPath, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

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
    pub project_ref: String,
    pub functions_dir: PathBuf,
    pub public_api_url: String,
    pub anon_key: String,
    pub service_role_key: String,
    pub jwt_secret: String,
    pub database_url: String,
    pub dev_watch: bool,
    pub studio_explicit: bool,
    pub studio_disabled: bool,
    pub public_functions: BTreeSet<String>,
    pub executable: Option<BunWorkerExecutable>,
    pub http: reqwest::Client,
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
        let public_functions = parse_unauthenticated_functions(project_dir);
        let executable = resolve_worker_executable(embedded_worker_bin);
        Self {
            project_ref,
            functions_dir,
            public_api_url,
            anon_key,
            service_role_key,
            jwt_secret,
            database_url,
            dev_watch,
            studio_explicit: false,
            studio_disabled: false,
            public_functions,
            executable,
            http: reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(90))
                .build()
                .expect("worker http client"),
            running: Mutex::new(None),
            launch_lock: tokio::sync::Mutex::new(()),
        }
    }

    pub fn with_studio_policy(mut self, explicit: bool, disabled: bool) -> Self {
        self.studio_explicit = explicit;
        self.studio_disabled = disabled;
        self
    }

    pub fn shutdown(&self) {
        let _ = self.running.lock().take();
    }

    pub fn worker_mode_label(&self) -> &'static str {
        match &self.executable {
            Some(BunWorkerExecutable::CompiledBinary(_)) => "embedded-bun-compiled",
            Some(BunWorkerExecutable::SystemBunWithScript { .. }) => "system-bun-script",
            None => "unavailable",
        }
    }

    async fn ensure_worker(&self) -> Result<(u16, String), String> {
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

        let rng = SystemRandom::new();
        let mut tok_bytes = [0u8; 24];
        let _ = rng.fill(&mut tok_bytes);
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
            .env(
                "SUPACLOUD_DEV_WATCH",
                if self.dev_watch { "1" } else { "0" },
            )
            .env("SUPACLOUD_RUNTIME_MODE", "standalone")
            .env("SUPACLOUD_PROJECT_REF", &self.project_ref)
            .env("X_PROJECT_REF", &self.project_ref)
            .env("SUPABASE_URL", base_url)
            .env("SUPABASE_ANON_KEY", &self.anon_key)
            .env("SUPABASE_SERVICE_ROLE_KEY", &self.service_role_key)
            .env("DATABASE_URL", &self.database_url)
            .env("SUPACLOUD_INTERNAL_SUPABASE_URL", base_url)
            .env("SUPACLOUD_INTERNAL_AUTH_URL", format!("{base_url}/auth/v1"))
            .env("SUPACLOUD_INTERNAL_REST_URL", format!("{base_url}/rest/v1"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to launch BunJS worker: {e}"))?;

        let health_url = format!("http://127.0.0.1:{port}/health");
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

    // Repo development fallback if system bun + packages/edge-runtime/standalone-worker.ts exist.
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

/// Parses `[functions.<slug>] verify_jwt = false` declarations from `supabase/config.toml`.
fn parse_unauthenticated_functions(project_dir: &StdPath) -> BTreeSet<String> {
    let mut public_set = BTreeSet::new();
    let cfg_path = project_dir.join("supabase").join("config.toml");
    let Ok(raw) = fs::read_to_string(cfg_path) else {
        return public_set;
    };
    let mut current_fn: Option<String> = None;
    for line in raw.lines() {
        let trimmed = line.split('#').next().unwrap_or("").trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            let section = &trimmed[1..trimmed.len() - 1].trim();
            current_fn = section
                .strip_prefix("functions.")
                .map(|s| s.trim().trim_matches('"').to_owned());
            continue;
        }
        if let Some(ref slug) = current_fn {
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim() == "verify_jwt" && v.trim() == "false" {
                    public_set.insert(slug.clone());
                }
            }
        }
    }
    public_set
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
        return StatusCode::NO_CONTENT.into_response();
    }

    let verify_jwt = !state.public_functions.contains(&slug);
    let raw_tok = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .map(str::trim)
        .or_else(|| {
            headers
                .get("apikey")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
        })
        .filter(|s| !s.is_empty());

    let mut verified_sub: Option<String> = None;
    if verify_jwt {
        let Some(tok) = raw_tok else {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "msg": "Missing authorization header" })),
            )
                .into_response();
        };
        match verify_project_jwt(tok, &state.jwt_secret) {
            Ok(claims) => {
                verified_sub = claims
                    .get("sub")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned);
            }
            Err(msg) => {
                return (StatusCode::UNAUTHORIZED, Json(json!({ "msg": msg }))).into_response();
            }
        }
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

    let suffix = sub_path
        .map(|s| format!("/{}", s.trim_start_matches('/')))
        .unwrap_or_default();
    let target = match uri.query() {
        Some(q) => format!(
            "http://127.0.0.1:{port}/{}/{slug}{suffix}?{q}",
            state.project_ref
        ),
        None => format!(
            "http://127.0.0.1:{port}/{}/{slug}{suffix}",
            state.project_ref
        ),
    };

    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut builder = state
        .http
        .request(req_method, &target)
        .header("x-supacloud-worker-token", worker_token)
        .header("x-project-ref", &state.project_ref);

    for (k, v) in &headers {
        let name = k.as_str();
        if name.eq_ignore_ascii_case("host")
            || name.eq_ignore_ascii_case("x-supacloud-jwt-sub")
            || name.eq_ignore_ascii_case("x-supacloud-worker-token")
        {
            continue;
        }
        builder = builder.header(k, v);
    }
    if let Some(sub) = verified_sub {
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
            let payload = up.bytes().await.unwrap_or_default();
            let mut resp = Response::new(Body::from(payload));
            *resp.status_mut() = status;
            *resp.headers_mut() = out_hdrs;
            resp
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "WORKER_DISPATCH_FAILED", "message": e.to_string() })),
        )
            .into_response(),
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
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
) -> Response {
    if let Some(denied) = studio_access_denied(&state, Some(peer)) {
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
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(denied) = studio_access_denied(&state, Some(peer)) {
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
    let target = match uri.query() {
        Some(q) => format!("http://127.0.0.1:{port}{}?{q}", uri.path()),
        None => format!("http://127.0.0.1:{port}{}", uri.path()),
    };
    let req_method =
        reqwest::Method::from_bytes(method.as_str().as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut builder = state
        .http
        .request(req_method, &target)
        .header("x-supacloud-worker-token", worker_token)
        .header("x-project-ref", &state.project_ref);
    for (k, v) in &headers {
        let name = k.as_str();
        if name.eq_ignore_ascii_case("host")
            || name.eq_ignore_ascii_case("x-supacloud-worker-token")
            || name.eq_ignore_ascii_case("x-supacloud-internal-token")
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
            Json(json!({ "error": "WORKER_DISPATCH_FAILED", "message": e.to_string() })),
        )
            .into_response(),
    }
}

pub fn build_worker_host_router(state: Arc<WorkerHostState>) -> Router {
    Router::new()
        .route("/functions/v1/{slug}", any(invoke_root))
        .route("/functions/v1/{slug}/{*rest}", any(invoke_nested))
        .route("/studio", get(studio_redirect))
        .route("/_studio", any(studio_proxy))
        .route("/_studio/{*rest}", any(studio_proxy))
        .with_state(state)
}
