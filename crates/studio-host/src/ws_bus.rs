use crate::server::StudioHostState;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use dashmap::DashMap;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use supacloud_meta_db::{
    is_same_origin_studio_request, read_studio_session_token, AuthPrincipal,
    ControlPlaneAuthResolver,
};
use supacloud_runtime_core::security::constant_time_str_eq;
use tokio::sync::broadcast;

pub const MAX_CONNECTIONS_PER_PROJECT: usize = 200;
pub const MAX_BROADCAST_SIZE_BYTES: usize = 1024 * 1024;
const GLOBAL_BUCKET_KEY: &str = "__global__";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskBroadcastEnvelope {
    pub event: String,
    pub project_ref: Option<String>,
    pub task_id: String,
    pub status: String,
    pub payload: serde_json::Value,
}

pub struct TaskBroadcastBus {
    sender: broadcast::Sender<Arc<String>>,
    total_active: AtomicUsize,
    per_project_active: DashMap<String, usize>,
}

impl Default for TaskBroadcastBus {
    fn default() -> Self {
        Self::new()
    }
}

impl TaskBroadcastBus {
    pub fn new() -> Self {
        let (sender, _) = broadcast::channel(512);
        Self {
            sender,
            total_active: AtomicUsize::new(0),
            per_project_active: DashMap::new(),
        }
    }

    pub fn total_connections(&self) -> usize {
        self.total_active.load(Ordering::Relaxed)
    }

    pub fn publish_task_event(&self, envelope: &TaskBroadcastEnvelope) -> Result<usize, String> {
        let serialized = serde_json::to_string(envelope).map_err(|e| e.to_string())?;
        if serialized.len() > MAX_BROADCAST_SIZE_BYTES {
            return Err(format!(
                "task broadcast payload ({} bytes) exceeds 1 MiB cap",
                serialized.len()
            ));
        }
        Ok(self.sender.send(Arc::new(serialized)).unwrap_or(0))
    }

    fn try_acquire(self: &Arc<Self>, bucket: &str) -> Option<ConnectionLease> {
        let mut count = self
            .per_project_active
            .entry(bucket.to_owned())
            .or_insert(0);
        if *count >= MAX_CONNECTIONS_PER_PROJECT {
            return None;
        }
        *count += 1;
        drop(count);
        self.total_active.fetch_add(1, Ordering::Relaxed);
        Some(ConnectionLease {
            bus: Arc::clone(self),
            bucket: bucket.to_owned(),
        })
    }
}

struct ConnectionLease {
    bus: Arc<TaskBroadcastBus>,
    bucket: String,
}

impl Drop for ConnectionLease {
    fn drop(&mut self) {
        self.bus.total_active.fetch_sub(1, Ordering::Relaxed);
        if let Some(mut entry) = self.bus.per_project_active.get_mut(&self.bucket) {
            *entry = entry.saturating_sub(1);
        }
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct TaskWsQuery {
    pub project_ref: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ClientWsCommand {
    #[serde(rename = "type")]
    cmd_type: String,
    token: Option<String>,
    project_ref: Option<String>,
}

async fn resolve_ws_initial_principal(
    auth: &ControlPlaneAuthResolver,
    headers: &HeaderMap,
    uri: &Uri,
    project_ref: Option<&str>,
) -> Result<AuthPrincipal, (StatusCode, String)> {
    // When authenticated via Studio cookie, enforce same-origin browser WebSocket upgrade
    if !headers.contains_key(axum::http::header::AUTHORIZATION)
        && read_studio_session_token(headers).is_some()
        && headers.contains_key(axum::http::header::ORIGIN)
        && !is_same_origin_studio_request(
            headers,
            uri.scheme_str(),
            uri.authority().map(|a| a.as_str()),
        )
    {
        return Err((
            StatusCode::FORBIDDEN,
            "Cross-origin WebSocket upgrade denied".to_owned(),
        ));
    }

    let synthetic_path = match project_ref {
        Some(r) if !r.trim().is_empty() => format!("/v1/projects/{}", r.trim()),
        _ => "/v1/projects".to_owned(),
    };

    auth.resolve_request(
        &Method::GET,
        &synthetic_path,
        headers,
        uri.scheme_str(),
        uri.authority().map(|a| a.as_str()),
    )
    .await
    .map_err(|f| {
        (
            StatusCode::from_u16(f.status).unwrap_or(StatusCode::UNAUTHORIZED),
            f.error,
        )
    })
}

pub async fn get_ws_tasks(
    State(state): State<Arc<StudioHostState>>,
    uri: Uri,
    headers: HeaderMap,
    Query(query): Query<TaskWsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let requested_ref = query
        .project_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let principal =
        match resolve_ws_initial_principal(&state.auth, &headers, &uri, requested_ref.as_deref())
            .await
        {
            Ok(p) => p,
            Err((status, msg)) => {
                return (
                    status,
                    Json(serde_json::json!({
                        "error": msg,
                        "code": status.as_u16().to_string(),
                    })),
                )
                    .into_response();
            }
        };

    let scoped_bucket = match (&principal, &requested_ref) {
        (
            AuthPrincipal::Project {
                project_ref: tok_ref,
                ..
            },
            _,
        ) => tok_ref.clone(),
        (_, Some(r)) => r.clone(),
        _ => GLOBAL_BUCKET_KEY.to_owned(),
    };

    let Some(lease) = state.ws_bus.try_acquire(&scoped_bucket) else {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(serde_json::json!({
                "error": format!("Project task WebSocket limit ({MAX_CONNECTIONS_PER_PROJECT}) reached"),
                "code": "429",
            })),
        )
            .into_response();
    };

    let bus = Arc::clone(&state.ws_bus);
    let auth = state.auth.clone();
    ws.max_message_size(MAX_BROADCAST_SIZE_BYTES)
        .on_upgrade(move |socket| {
            handle_task_ws_session(socket, bus, auth, principal, requested_ref, lease)
        })
}

async fn handle_task_ws_session(
    socket: WebSocket,
    bus: Arc<TaskBroadcastBus>,
    auth: ControlPlaneAuthResolver,
    initial_principal: AuthPrincipal,
    initial_filter: Option<String>,
    _lease: ConnectionLease,
) {
    let (mut sender, mut receiver) = socket.split();
    let mut rx = bus.sender.subscribe();
    let mut current_principal = initial_principal;
    let mut active_filter = match &current_principal {
        AuthPrincipal::Project { project_ref, .. } => Some(project_ref.clone()),
        _ => initial_filter,
    };

    let welcome = serde_json::json!({
        "type": "connected",
        "role": current_principal.role_str(),
        "project_ref": active_filter,
    });
    if sender
        .send(Message::Text(welcome.to_string().into()))
        .await
        .is_err()
    {
        return;
    }

    loop {
        tokio::select! {
            inbound = receiver.next() => {
                let Some(Ok(msg)) = inbound else {
                    break;
                };
                match msg {
                    Message::Text(text) => {
                        if text.len() > 64 * 1024 {
                            let _ = sender.send(Message::Close(None)).await;
                            break;
                        }
                        if let Ok(cmd) = serde_json::from_str::<ClientWsCommand>(&text) {
                            match cmd.cmd_type.as_str() {
                                "ping" => {
                                    let pong = serde_json::json!({ "type": "pong" });
                                    if sender.send(Message::Text(pong.to_string().into())).await.is_err() {
                                        break;
                                    }
                                }
                                "auth" => {
                                    let Some(raw_tok) = cmd.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
                                        let err = serde_json::json!({ "type": "auth_error", "error": "Missing token" });
                                        let _ = sender.send(Message::Text(err.to_string().into())).await;
                                        let _ = sender.send(Message::Close(None)).await;
                                        break;
                                    };
                                    let mut hdrs = HeaderMap::new();
                                    if let Ok(hv) = axum::http::HeaderValue::from_str(&format!("Bearer {raw_tok}")) {
                                        hdrs.insert(axum::http::header::AUTHORIZATION, hv);
                                    }
                                    let target_ref = cmd.project_ref.as_deref().or(active_filter.as_deref());
                                    let path = match target_ref {
                                        Some(r) => format!("/v1/projects/{r}"),
                                        None => "/v1/projects".to_owned(),
                                    };
                                    match auth.resolve_request(&Method::GET, &path, &hdrs, None, None).await {
                                        Ok(next_principal) => {
                                            current_principal = next_principal;
                                            active_filter = match &current_principal {
                                                AuthPrincipal::Project { project_ref, .. } => Some(project_ref.clone()),
                                                _ => cmd.project_ref.or(active_filter),
                                            };
                                            let ack = serde_json::json!({
                                                "type": "auth_ok",
                                                "role": current_principal.role_str(),
                                                "project_ref": active_filter,
                                            });
                                            if sender.send(Message::Text(ack.to_string().into())).await.is_err() {
                                                break;
                                            }
                                        }
                                        Err(f) => {
                                            let err = serde_json::json!({ "type": "auth_error", "error": f.error });
                                            let _ = sender.send(Message::Text(err.to_string().into())).await;
                                            let _ = sender.send(Message::Close(None)).await;
                                            break;
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    Message::Ping(payload) => {
                        if sender.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            broadcast_item = rx.recv() => {
                match broadcast_item {
                    Ok(raw_json) => {
                        let should_deliver = match (&active_filter, serde_json::from_str::<TaskBroadcastEnvelope>(&raw_json).ok()) {
                            (None, _) => true,
                            (Some(expected), Some(env)) => env.project_ref.as_deref() == Some(expected.as_str()),
                            (Some(_), None) => false,
                        };
                        if should_deliver
                            && sender.send(Message::Text(raw_json.as_str().into())).await.is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        let warn = serde_json::json!({
                            "type": "lagged",
                            "skipped": skipped,
                        });
                        if sender.send(Message::Text(warn.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
struct ResolvedRealtimeKey {
    project_ref: String,
    is_service_role: bool,
    translated_jwt: Option<String>,
}

fn realtime_tenants_dir() -> std::path::PathBuf {
    std::env::var_os("TENANT_CONFIG_DIR")
        .or_else(|| std::env::var_os("SUPACLOUD_TENANTS_DIR"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("/etc/supabase/tenants"))
}

fn parse_tenant_env_keys(
    content: &str,
) -> (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    bool,
) {
    let parsed = supacloud_fs_authority::tenant_env::parse_env_content(content);
    let non_empty = |k: &str| parsed.get(k).filter(|v| !v.is_empty()).cloned();
    let legacy_enabled = supacloud_fs_authority::tenant_env::legacy_api_keys_enabled(&parsed);
    (
        non_empty("SUPABASE_PUBLISHABLE_KEY"),
        non_empty("SUPABASE_SECRET_KEY"),
        non_empty("SUPABASE_ANON_KEY"),
        non_empty("SUPABASE_SERVICE_ROLE_KEY"),
        legacy_enabled,
    )
}

fn match_key_in_tenant_env(
    project_ref: &str,
    content: &str,
    raw_key: &str,
) -> Option<ResolvedRealtimeKey> {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (publishable, secret, anon, service_role, legacy_enabled) = parse_tenant_env_keys(content);
    if publishable
        .as_deref()
        .is_some_and(|expected| constant_time_str_eq(trimmed, expected))
    {
        return Some(ResolvedRealtimeKey {
            project_ref: project_ref.to_owned(),
            is_service_role: false,
            translated_jwt: if legacy_enabled { anon } else { None },
        });
    }
    if secret
        .as_deref()
        .is_some_and(|expected| constant_time_str_eq(trimmed, expected))
    {
        return Some(ResolvedRealtimeKey {
            project_ref: project_ref.to_owned(),
            is_service_role: true,
            translated_jwt: if legacy_enabled { service_role } else { None },
        });
    }
    if !legacy_enabled {
        return None;
    }
    if anon
        .as_deref()
        .is_some_and(|expected| constant_time_str_eq(trimmed, expected))
    {
        supacloud_control_bff::record_legacy_api_key_use(
            project_ref,
            "anon",
            "studio_realtime_bridge",
        );
        return Some(ResolvedRealtimeKey {
            project_ref: project_ref.to_owned(),
            is_service_role: false,
            translated_jwt: Some(trimmed.to_owned()),
        });
    }
    if service_role
        .as_deref()
        .is_some_and(|expected| constant_time_str_eq(trimmed, expected))
    {
        supacloud_control_bff::record_legacy_api_key_use(
            project_ref,
            "service_role",
            "studio_realtime_bridge",
        );
        return Some(ResolvedRealtimeKey {
            project_ref: project_ref.to_owned(),
            is_service_role: true,
            translated_jwt: Some(trimmed.to_owned()),
        });
    }
    None
}

fn resolve_realtime_api_key_owner(
    tenants_dir: &std::path::Path,
    raw_key: &str,
) -> Option<ResolvedRealtimeKey> {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() {
        return None;
    }
    let dir = if tenants_dir.exists() {
        tenants_dir.to_path_buf()
    } else {
        realtime_tenants_dir()
    };
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("env") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if stem.ends_with("_pgredis") || !supacloud_contracts::is_operational_project_ref(stem) {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        if let Some(found) = match_key_in_tenant_env(stem, &content, trimmed) {
            return Some(found);
        }
    }
    None
}

fn normalize_studio_lookup_host(raw: &str) -> Option<String> {
    let first = raw.split(',').next().unwrap_or(raw).trim();
    if first.is_empty() {
        return None;
    }
    let without_scheme = first
        .strip_prefix("https://")
        .or_else(|| first.strip_prefix("http://"))
        .unwrap_or(first);
    let authority = without_scheme
        .split('/')
        .next()
        .unwrap_or(without_scheme)
        .trim();
    let host = authority
        .strip_prefix('[')
        .and_then(|s| s.split_once(']').map(|(ip, _)| ip))
        .unwrap_or_else(|| authority.split(':').next().unwrap_or(authority))
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() || host == "localhost" || host.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    Some(host)
}

fn configured_hosts_from_json_and_env(
    config: &serde_json::Value,
    api_url: Option<&str>,
    tenant_env: Option<&std::collections::BTreeMap<String, String>>,
) -> Vec<String> {
    let mut hosts = Vec::new();
    let mut push = |raw: &str| {
        for item in raw.split(',') {
            if let Some(h) = normalize_studio_lookup_host(item) {
                if !hosts.contains(&h) {
                    hosts.push(h);
                }
            }
        }
    };
    if let Some(u) = api_url {
        push(u);
    }
    for key in [
        "api_url",
        "api_domain",
        "custom_hostname",
        "custom_domain",
        "auth_domain",
    ] {
        if let Some(val) = config.get(key).and_then(serde_json::Value::as_str) {
            if key == "custom_domain" {
                if let Some(base) = normalize_studio_lookup_host(val) {
                    push(&format!("api.{base}"));
                    push(&format!("auth.{base}"));
                    push(&base);
                }
            } else {
                push(val);
            }
        }
    }
    for key in ["api_domains", "additional_api_domains"] {
        if let Some(items) = config.get(key).and_then(serde_json::Value::as_array) {
            for val in items.iter().filter_map(serde_json::Value::as_str) {
                push(val);
            }
        }
    }
    if let Some(env) = tenant_env {
        for key in [
            "SUPABASE_URL",
            "SUPACLOUD_PROJECT_API_HOST",
            "API_EXTERNAL_URL",
            "SUPABASE_PUBLIC_URL",
            "SUPACLOUD_API_DOMAINS",
        ] {
            if let Some(val) = env.get(key) {
                push(val);
            }
        }
    }
    hosts
}

fn resolve_studio_project_ref_by_host(
    state: &StudioHostState,
    headers: &HeaderMap,
    trust_forwarded: bool,
) -> Result<Option<String>, &'static str> {
    let host_headers: &[&str] = if trust_forwarded {
        &["host", "x-forwarded-host"]
    } else {
        &["host"]
    };
    let mut candidates = Vec::new();
    for name in host_headers {
        if let Some(h) = headers
            .get(*name)
            .and_then(|v| v.to_str().ok())
            .and_then(normalize_studio_lookup_host)
        {
            if !candidates.contains(&h) {
                candidates.push(h);
            }
        }
    }
    if candidates.is_empty() {
        return Ok(None);
    }

    let tenants_dir = &state.bff_state.tenants_dir;
    let mem_entries: Vec<(String, serde_json::Value, Option<String>)> = {
        let mem = state.bff_state.mem.lock();
        mem.project_runtime_materials
            .iter()
            .map(|(pref, rec)| (pref.clone(), rec.config.clone(), rec.api_url.clone()))
            .collect()
    };

    for host in &candidates {
        let mut matched: Option<String> = None;
        let mut checked = std::collections::BTreeSet::new();
        for (pref, cfg, api_url) in &mem_entries {
            checked.insert(pref.clone());
            let env = supacloud_fs_authority::tenant_env::read_tenant_env(tenants_dir, pref).ok();
            let configured =
                configured_hosts_from_json_and_env(cfg, api_url.as_deref(), env.as_ref());
            if configured.iter().any(|c| c == host) {
                if matched.as_deref().is_some_and(|m| m != pref) {
                    return Err("AMBIGUOUS_PROJECT_HOST");
                }
                matched = Some(pref.clone());
            }
        }
        if matched.is_none() && tenants_dir.is_dir() {
            if let Ok(entries) = std::fs::read_dir(tenants_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().and_then(|e| e.to_str()) != Some("env") {
                        continue;
                    }
                    let Some(pref) = path.file_stem().and_then(|s| s.to_str()) else {
                        continue;
                    };
                    if checked.contains(pref)
                        || !supacloud_contracts::is_operational_project_ref(pref)
                    {
                        continue;
                    }
                    if let Ok(env) =
                        supacloud_fs_authority::tenant_env::read_tenant_env(tenants_dir, pref)
                    {
                        let configured = configured_hosts_from_json_and_env(
                            &serde_json::Value::Null,
                            None,
                            Some(&env),
                        );
                        if configured.iter().any(|c| c == host) {
                            if matched.as_deref().is_some_and(|m| m != pref) {
                                return Err("AMBIGUOUS_PROJECT_HOST");
                            }
                            matched = Some(pref.to_owned());
                        }
                    }
                }
            }
        }
        if matched.is_some() {
            return Ok(matched);
        }
    }

    for host in &candidates {
        if let Some(pref) = supacloud_contracts::project_ref_from_api_host(host) {
            return Ok(Some(pref));
        }
    }
    Ok(None)
}

fn resolve_realtime_explicit_project_ref(
    state: &StudioHostState,
    headers: &HeaderMap,
    uri: &Uri,
    trust_forwarded: bool,
) -> Result<Option<String>, &'static str> {
    if trust_forwarded {
        if let Some(val) = headers
            .get("x-supacloud-project-ref")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.split(',').next().unwrap_or(s).trim())
            .filter(|s| !s.is_empty() && !s.starts_with('_'))
        {
            return Ok(Some(val.to_owned()));
        }
    }
    if let Some(q) = uri.query() {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            if k == "ref" && !v.trim().is_empty() {
                return Ok(Some(v.trim().to_owned()));
            }
        }
    }
    // Extract tenant segment from /realtime/v1/crdt/{tenant}/{room} or /realtime/v1/shapes/{tenant}/{shape}
    let path = uri.path();
    for prefix in ["/realtime/v1/crdt/", "/realtime/v1/shapes/"] {
        if let Some(rest) = path.strip_prefix(prefix) {
            if let Some((tenant_seg, _)) = rest.split_once('/') {
                if supacloud_contracts::is_operational_project_ref(tenant_seg) {
                    return Ok(Some(tenant_seg.to_owned()));
                }
            }
        }
    }
    resolve_studio_project_ref_by_host(state, headers, trust_forwarded)
}

fn translate_opaque_realtime_key(
    tenants_dir: &std::path::Path,
    project_ref: &str,
    raw_key: &str,
) -> Option<String> {
    let trimmed = raw_key.trim();
    if !trimmed.starts_with("sb_publishable_") && !trimmed.starts_with("sb_secret_") {
        return None;
    }
    let dir = if tenants_dir.exists() {
        tenants_dir.to_path_buf()
    } else {
        realtime_tenants_dir()
    };
    let env_path = dir.join(format!("{project_ref}.env"));
    let content = std::fs::read_to_string(env_path).ok()?;
    match_key_in_tenant_env(project_ref, &content, trimmed).and_then(|r| r.translated_jwt)
}

fn extract_realtime_candidate_apikey(headers: &HeaderMap, query: Option<&str>) -> Option<String> {
    if let Some(hdr) = headers
        .get("apikey")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(hdr.to_owned());
    }
    if let Some(q) = query {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            if k.eq_ignore_ascii_case("apikey") && !v.trim().is_empty() {
                return Some(v.trim().to_owned());
            }
        }
    }
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn rewrite_realtime_query(
    tenants_dir: &std::path::Path,
    query: Option<&str>,
    project_ref: Option<&str>,
) -> String {
    let Some(raw) = query.filter(|q| !q.is_empty()) else {
        return String::new();
    };
    let Some(pref) = project_ref else {
        return format!("?{raw}");
    };
    let mut pairs: Vec<(String, String)> = url::form_urlencoded::parse(raw.as_bytes())
        .into_owned()
        .collect();
    let mut changed = false;
    for (k, v) in &mut pairs {
        if k.eq_ignore_ascii_case("apikey") {
            if let Some(jwt) = translate_opaque_realtime_key(tenants_dir, pref, v) {
                *v = jwt;
                changed = true;
            }
        }
    }
    if !changed {
        return format!("?{raw}");
    }
    let encoded: String = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs)
        .finish();
    format!("?{encoded}")
}

fn build_realtime_ws_upstream_url(base_http: &str, req_path: &str, query: &str) -> String {
    let trimmed = base_http.trim_end_matches('/');
    let ws_base = if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if trimmed.starts_with("ws://") || trimmed.starts_with("wss://") {
        trimmed.to_owned()
    } else {
        format!("ws://{trimmed}")
    };
    let upstream_path = if req_path.starts_with("/realtime/v1/crdt/")
        || req_path.starts_with("/realtime/v1/shapes/")
    {
        req_path.to_owned()
    } else if let Some(rest) = req_path.strip_prefix("/realtime/v1") {
        let suffix = if rest.is_empty() || rest == "/" {
            "/websocket"
        } else {
            rest
        };
        format!("/socket{suffix}")
    } else {
        "/socket/websocket".to_owned()
    };
    format!("{ws_base}{upstream_path}{query}")
}

fn build_realtime_tenant_host(project_ref: &str, base_domain: &str) -> String {
    let is_ci = std::env::var("CI").ok().as_deref() == Some("true")
        || std::env::var("GITHUB_ACTIONS").ok().as_deref() == Some("true");
    if is_ci {
        "realtime-dev.supabase-realtime".to_owned()
    } else {
        let domain = base_domain.trim().trim_start_matches('.');
        let domain = if domain.is_empty() {
            "supacloud.local"
        } else {
            domain
        };
        format!("{project_ref}.api.{domain}")
    }
}

pub async fn get_realtime_v1_bridge(
    State(state): State<Arc<StudioHostState>>,
    uri: Uri,
    headers: HeaderMap,
    extensions: axum::http::Extensions,
    ws: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
) -> Response {
    let Ok(upgrade) = ws else {
        return (
            StatusCode::UPGRADE_REQUIRED,
            Json(serde_json::json!({
                "message": "WebSocket Upgrade required for /realtime/v1",
                "gateway": "supacloud-realtime-gateway",
            })),
        )
            .into_response();
    };

    let Some(candidate_key) = extract_realtime_candidate_apikey(&headers, uri.query()) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "MISSING_APIKEY",
                "message": "Missing apikey",
            })),
        )
            .into_response();
    };

    let tenants_dir = &state.bff_state.tenants_dir;
    let peer_addr = extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|ci| ci.0);
    let trusted_proxy =
        supacloud_runtime_core::proxy_stream::is_trusted_reverse_proxy_peer(peer_addr);
    let explicit_ref =
        match resolve_realtime_explicit_project_ref(&state, &headers, &uri, trusted_proxy) {
            Ok(found) => found,
            Err(_) => {
                return (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({
                        "error": "AMBIGUOUS_TENANT_HOST",
                        "message": "Ambiguous custom domain configuration",
                    })),
                )
                    .into_response();
            }
        };
    let key_owner = resolve_realtime_api_key_owner(tenants_dir, &candidate_key);

    if let (Some(ref exp), Some(ref owner)) = (&explicit_ref, &key_owner) {
        if exp != &owner.project_ref {
            return (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "error": "PROJECT_REF_MISMATCH",
                    "message": "Project reference does not match apikey",
                })),
            )
                .into_response();
        }
    }

    let project_ref = explicit_ref.or_else(|| key_owner.as_ref().map(|o| o.project_ref.clone()));

    if (candidate_key.starts_with("sb_publishable_") || candidate_key.starts_with("sb_secret_"))
        && key_owner.is_none()
        && project_ref
            .as_deref()
            .and_then(|p| translate_opaque_realtime_key(tenants_dir, p, &candidate_key))
            .is_none()
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "INVALID_APIKEY",
                "message": "Invalid apikey",
            })),
        )
            .into_response();
    }

    let query_suffix = rewrite_realtime_query(tenants_dir, uri.query(), project_ref.as_deref());
    let upstream_url = build_realtime_ws_upstream_url(
        &state.config.realtime_upstream_url,
        uri.path(),
        &query_suffix,
    );

    let mut req_builder =
        match tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(
            upstream_url.as_str(),
        ) {
            Ok(r) => r,
            Err(err) => {
                return (
                    StatusCode::BAD_GATEWAY,
                    Json(serde_json::json!({
                        "error": "REALTIME_UPSTREAM_INVALID",
                        "message": format!("Invalid realtime upstream URL: {err}"),
                    })),
                )
                    .into_response();
            }
        };

    if let Some(ref pref) = project_ref {
        if let Ok(hv) = http::HeaderValue::from_str(pref) {
            req_builder
                .headers_mut()
                .insert("x-supacloud-project-ref", hv);
        }
        let tenant_host = build_realtime_tenant_host(pref, &state.config.base_domain);
        if let Ok(hv) = http::HeaderValue::from_str(&tenant_host) {
            req_builder.headers_mut().insert(http::header::HOST, hv);
        }
    }
    if let Some(orig_host) = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(axum::http::header::HOST))
    {
        if let Ok(hv) = http::HeaderValue::from_bytes(orig_host.as_bytes()) {
            req_builder.headers_mut().insert("x-forwarded-host", hv);
        }
    }
    let fwd_for = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("127.0.0.1");
    if let Ok(hv) = http::HeaderValue::from_str(fwd_for) {
        req_builder.headers_mut().insert("x-forwarded-for", hv);
    }
    let fwd_proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .or_else(|| uri.scheme_str())
        .unwrap_or("http");
    if let Ok(hv) = http::HeaderValue::from_str(fwd_proto) {
        req_builder.headers_mut().insert("x-forwarded-proto", hv);
    }
    if let Some(val) = headers.get("sec-websocket-protocol") {
        if let Ok(hv) = http::HeaderValue::from_bytes(val.as_bytes()) {
            req_builder
                .headers_mut()
                .insert("sec-websocket-protocol", hv);
        }
    }
    if let Some(raw_apikey) = headers.get("apikey").and_then(|v| v.to_str().ok()) {
        let effective = project_ref
            .as_deref()
            .and_then(|p| translate_opaque_realtime_key(tenants_dir, p, raw_apikey))
            .or_else(|| key_owner.as_ref().and_then(|o| o.translated_jwt.clone()))
            .unwrap_or_else(|| raw_apikey.to_owned());
        if let Ok(hv) = http::HeaderValue::from_str(&effective) {
            req_builder.headers_mut().insert("apikey", hv);
        }
    }
    if let Some(raw_auth) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let effective = if let Some(bearer) = raw_auth.strip_prefix("Bearer ") {
            project_ref
                .as_deref()
                .and_then(|p| translate_opaque_realtime_key(tenants_dir, p, bearer))
                .or_else(|| key_owner.as_ref().and_then(|o| o.translated_jwt.clone()))
                .map(|jwt| format!("Bearer {jwt}"))
                .unwrap_or_else(|| raw_auth.to_owned())
        } else {
            raw_auth.to_owned()
        };
        if let Ok(hv) = http::HeaderValue::from_str(&effective) {
            req_builder
                .headers_mut()
                .insert(http::header::AUTHORIZATION, hv);
        }
    }

    let (upstream_ws, _) = match tokio_tungstenite::connect_async(req_builder).await {
        Ok(conn) => conn,
        Err(err) => {
            tracing::warn!(error = %err, upstream_url = %upstream_url, "realtime WebSocket upstream connect failed");
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({
                    "error": "REALTIME_UPSTREAM_UNREACHABLE",
                    "message": format!("Failed to connect to realtime gateway: {err}"),
                })),
            )
                .into_response();
        }
    };

    upgrade
        .max_message_size(MAX_BROADCAST_SIZE_BYTES)
        .on_upgrade(move |client_ws| proxy_realtime_ws_bidirectional(client_ws, upstream_ws))
}

async fn proxy_realtime_ws_bidirectional(
    client_ws: WebSocket,
    upstream_ws: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) {
    use tokio_tungstenite::tungstenite::Message as TMsg;

    let (mut client_tx, mut client_rx) = client_ws.split();
    let (mut up_tx, mut up_rx) = upstream_ws.split();

    let c2u = async {
        while let Some(Ok(msg)) = client_rx.next().await {
            let mapped = match msg {
                Message::Text(t) => TMsg::Text(t.as_str().into()),
                Message::Binary(b) => TMsg::Binary(b),
                Message::Ping(p) => TMsg::Ping(p),
                Message::Pong(p) => TMsg::Pong(p),
                Message::Close(_) => {
                    let _ = up_tx.send(TMsg::Close(None)).await;
                    break;
                }
            };
            if up_tx.send(mapped).await.is_err() {
                break;
            }
        }
    };

    let u2c = async {
        while let Some(Ok(msg)) = up_rx.next().await {
            let mapped = match msg {
                TMsg::Text(t) => Message::Text(t.as_str().into()),
                TMsg::Binary(b) => Message::Binary(b),
                TMsg::Ping(p) => Message::Ping(p),
                TMsg::Pong(p) => Message::Pong(p),
                TMsg::Close(_) => {
                    let _ = client_tx.send(Message::Close(None)).await;
                    break;
                }
                TMsg::Frame(_) => continue,
            };
            if client_tx.send(mapped).await.is_err() {
                break;
            }
        }
    };

    tokio::select! {
        _ = c2u => {},
        _ = u2c => {},
    }
}

fn is_allowed_tenant_realtime_api_route(method: &Method, suffix: &str, tenant_ref: &str) -> bool {
    if *method == Method::GET && suffix == "tenants" {
        return true;
    }
    if *method == Method::POST && suffix == "broadcast" {
        return true;
    }
    if let Some(rest) = suffix.strip_prefix("tenants/") {
        if rest == tenant_ref {
            return *method == Method::GET;
        }
        if let Some((target_id, sub)) = rest.split_once('/') {
            return target_id == tenant_ref && !sub.is_empty();
        }
    }
    false
}

pub async fn proxy_realtime_v1_api(
    State(state): State<Arc<StudioHostState>>,
    req: axum::http::Request<axum::body::Body>,
) -> Response {
    let (parts, body) = req.into_parts();
    let path = parts.uri.path();
    let suffix = path
        .strip_prefix("/realtime/v1/api")
        .unwrap_or("")
        .trim_start_matches('/');

    let tenants_dir = &state.bff_state.tenants_dir;
    let peer_addr = parts
        .extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|ci| ci.0);
    let trusted_proxy =
        supacloud_runtime_core::proxy_stream::is_trusted_reverse_proxy_peer(peer_addr);
    let explicit_ref = match resolve_realtime_explicit_project_ref(
        &state,
        &parts.headers,
        &parts.uri,
        trusted_proxy,
    ) {
        Ok(found) => found,
        Err(_) => {
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": "AMBIGUOUS_TENANT_HOST",
                    "message": "Ambiguous custom domain configuration",
                })),
            )
                .into_response();
        }
    };
    let candidate_key = extract_realtime_candidate_apikey(&parts.headers, parts.uri.query());
    let key_owner = candidate_key
        .as_deref()
        .and_then(|k| resolve_realtime_api_key_owner(tenants_dir, k));

    // Authorize caller and determine whether access is platform-wide or tenant-scoped:
    // 1. Direct REALTIME_CONTROL_TOKEN bearer/header -> platform-wide
    // 2. Control-plane Master/Admin session or token -> platform-wide
    // 3. Control-plane Project principal or tenant service_role / sb_secret_* key -> strictly tenant-scoped
    let has_direct_control_tok = match (
        state.config.realtime_control_token.as_deref(),
        candidate_key.as_deref(),
    ) {
        (Some(expected), Some(actual)) => constant_time_str_eq(actual, expected),
        _ => false,
    };
    let has_tenant_service_role = key_owner.as_ref().is_some_and(|owner| {
        owner.is_service_role
            && explicit_ref
                .as_deref()
                .map(|exp| exp == owner.project_ref)
                .unwrap_or(true)
    });

    let mut is_platform_caller = has_direct_control_tok;
    let mut scoped_tenant_ref: Option<String> = None;

    if !is_platform_caller {
        match state
            .auth
            .resolve_request(
                &parts.method,
                "/v1/projects",
                &parts.headers,
                parts.uri.scheme_str(),
                parts.uri.authority().map(|a| a.as_str()),
            )
            .await
        {
            Ok(AuthPrincipal::Master | AuthPrincipal::Admin { .. }) => {
                is_platform_caller = true;
            }
            Ok(AuthPrincipal::Project { project_ref, .. }) => {
                if explicit_ref
                    .as_deref()
                    .is_some_and(|exp| exp != project_ref)
                {
                    return (
                        StatusCode::FORBIDDEN,
                        Json(serde_json::json!({
                            "error": "FORBIDDEN",
                            "message": "Project credential does not match target Realtime project_ref",
                        })),
                    )
                        .into_response();
                }
                scoped_tenant_ref = Some(project_ref);
            }
            Err(_) => {
                if let Some(ref owner) = key_owner {
                    if has_tenant_service_role {
                        scoped_tenant_ref = Some(owner.project_ref.clone());
                    }
                }
            }
        }
    }

    if !is_platform_caller && scoped_tenant_ref.is_none() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "UNAUTHORIZED",
                "message": "Realtime admin API requires service_role or control-plane authentication",
            })),
        )
            .into_response();
    }

    let mut buffered_override_body: Option<bytes::Bytes> = None;
    let mut body_opt = Some(body);

    if let Some(ref tenant_scope) = scoped_tenant_ref {
        if !is_allowed_tenant_realtime_api_route(&parts.method, suffix, tenant_scope) {
            return (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "error": "FORBIDDEN",
                    "message": "Tenant-scoped Realtime credential cannot access platform-wide or cross-tenant control routes",
                })),
            )
                .into_response();
        }
        if parts.method == Method::POST && suffix == "broadcast" {
            let incoming_body = body_opt.take().expect("request body");
            let raw_bytes =
                match axum::body::to_bytes(incoming_body, MAX_BROADCAST_SIZE_BYTES).await {
                    Ok(b) => b,
                    Err(_) => {
                        return (
                            StatusCode::PAYLOAD_TOO_LARGE,
                            Json(serde_json::json!({
                                "error": "PAYLOAD_TOO_LARGE",
                                "message": "Realtime broadcast payload exceeds maximum size",
                            })),
                        )
                            .into_response();
                    }
                };
            let mut payload_json: serde_json::Value = match serde_json::from_slice(&raw_bytes) {
                Ok(v) => v,
                Err(_) => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(serde_json::json!({
                            "error": "BAD_REQUEST",
                            "message": "Realtime broadcast body must be valid JSON",
                        })),
                    )
                        .into_response();
                }
            };
            let Some(obj) = payload_json.as_object_mut() else {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "error": "BAD_REQUEST",
                        "message": "Realtime broadcast body must be a JSON object",
                    })),
                )
                    .into_response();
            };
            for field in ["tenant_id", "tenant", "ref"] {
                if let Some(val) = obj.get(field).and_then(serde_json::Value::as_str) {
                    if val != tenant_scope {
                        return (
                            StatusCode::FORBIDDEN,
                            Json(serde_json::json!({
                                "error": "FORBIDDEN",
                                "message": "Tenant-scoped Realtime credential cannot broadcast to another tenant",
                            })),
                        )
                            .into_response();
                    }
                }
            }
            if !obj.contains_key("tenant_id")
                && !obj.contains_key("tenant")
                && !obj.contains_key("ref")
            {
                obj.insert(
                    "tenant_id".to_owned(),
                    serde_json::Value::String(tenant_scope.clone()),
                );
                buffered_override_body = serde_json::to_vec(&payload_json)
                    .ok()
                    .map(bytes::Bytes::from);
            } else {
                buffered_override_body = Some(raw_bytes);
            }
        }
    }

    let project_ref = scoped_tenant_ref
        .or(explicit_ref)
        .or_else(|| key_owner.as_ref().map(|o| o.project_ref.clone()));
    let base = state.config.realtime_upstream_url.trim_end_matches('/');
    let mut target = if suffix.is_empty() {
        format!("{base}/api")
    } else {
        format!("{base}/api/{suffix}")
    };
    if let Some(q) = parts.uri.query().filter(|q| !q.is_empty()) {
        target.push('?');
        target.push_str(q);
    }

    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut outbound = state.bff_state.proxy_http.request(method, &target);
    for (k, v) in &parts.headers {
        let lower = k.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host"
                | "content-length"
                | "connection"
                | "keep-alive"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "x-project-ref"
                | "x-supacloud-project-ref"
                | "x-supabase-project"
                | "x-realtime-control-token"
        ) {
            continue;
        }
        if lower == "apikey" {
            if let Ok(raw) = v.to_str() {
                let effective = project_ref
                    .as_deref()
                    .and_then(|p| translate_opaque_realtime_key(tenants_dir, p, raw))
                    .or_else(|| key_owner.as_ref().and_then(|o| o.translated_jwt.clone()))
                    .unwrap_or_else(|| raw.to_owned());
                outbound = outbound.header("apikey", effective);
                continue;
            }
        }
        if lower == "authorization" {
            if state.config.realtime_control_token.is_some() {
                continue;
            }
            if let Ok(raw) = v.to_str() {
                if let Some(bearer) = raw.strip_prefix("Bearer ") {
                    if let Some(jwt) = project_ref
                        .as_deref()
                        .and_then(|p| translate_opaque_realtime_key(tenants_dir, p, bearer))
                        .or_else(|| key_owner.as_ref().and_then(|o| o.translated_jwt.clone()))
                    {
                        outbound = outbound.header("authorization", format!("Bearer {jwt}"));
                        continue;
                    }
                }
            }
        }
        outbound = outbound.header(k, v);
    }
    if let Some(ref pref) = project_ref {
        outbound = outbound.header("x-supacloud-project-ref", pref);
    }
    if let Some(ref ctrl_tok) = state.config.realtime_control_token {
        outbound = outbound
            .header("authorization", format!("Bearer {ctrl_tok}"))
            .header("x-realtime-control-token", ctrl_tok);
    }
    if let Some(buf) = buffered_override_body {
        outbound = outbound.body(buf);
    } else if let Some(stream_body) = body_opt {
        outbound = outbound.body(reqwest::Body::wrap_stream(stream_body.into_data_stream()));
    }

    match outbound.send().await {
        Ok(resp) => {
            let status =
                StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let resp_headers = resp.headers().clone();
            let mut out = Response::new(axum::body::Body::from_stream(resp.bytes_stream()));
            *out.status_mut() = status;
            for (k, v) in &resp_headers {
                let lower = k.as_str().to_ascii_lowercase();
                if matches!(
                    lower.as_str(),
                    "connection"
                        | "keep-alive"
                        | "proxy-authenticate"
                        | "proxy-authorization"
                        | "te"
                        | "trailer"
                        | "transfer-encoding"
                        | "upgrade"
                        | "content-length"
                ) {
                    continue;
                }
                if let (Ok(hn), Ok(hv)) = (
                    axum::http::HeaderName::from_bytes(k.as_str().as_bytes()),
                    axum::http::HeaderValue::from_bytes(v.as_bytes()),
                ) {
                    out.headers_mut().append(hn, hv);
                }
            }
            out
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "error": "REALTIME_API_UNREACHABLE",
                "message": format!("Failed to reach realtime API upstream: {err}"),
            })),
        )
            .into_response(),
    }
}
