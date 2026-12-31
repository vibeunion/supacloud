use deadpool_postgres::Pool;
use rustls::pki_types::CertificateDer;
use rustls::ServerConfig;
use serde::Serialize;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::BufReader;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use supacloud_runtime_core::lifecycle::DaemonLifecycle;
use supacloud_runtime_core::pg_pool::build_pg_pool;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsAcceptor;
use tracing::{info, warn};

pub const PG_GSSENC_REQUEST_CODE: i32 = 80_877_104;
pub const PG_SSL_REQUEST_CODE: i32 = 80_877_103;
pub const PG_CANCEL_REQUEST_CODE: i32 = 80_877_102;
pub const PG_PROTOCOL_V3_CODE: i32 = 196_608;
pub const MAX_STARTUP_PACKET_BYTES: usize = 16_384;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedPgStartupPacket {
    Incomplete,
    Invalid {
        reason: String,
    },
    GssEncRequest,
    SslRequest,
    CancelRequest {
        packet_length: usize,
        pid: i32,
        secret_key: i32,
    },
    Startup {
        packet_length: usize,
        database: Option<String>,
        user: Option<String>,
        parameters: BTreeMap<String, String>,
    },
}

pub fn parse_pg_startup_packet(buf: &[u8]) -> ParsedPgStartupPacket {
    if buf.len() < 8 {
        return ParsedPgStartupPacket::Incomplete;
    }
    let len_i32 = i32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]);
    if len_i32 < 8 || (len_i32 as usize) > MAX_STARTUP_PACKET_BYTES {
        return ParsedPgStartupPacket::Invalid {
            reason: format!("Invalid PG startup packet length: {len_i32}"),
        };
    }
    let packet_length = len_i32 as usize;
    if buf.len() < packet_length {
        return ParsedPgStartupPacket::Incomplete;
    }
    let code = i32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
    if code == PG_GSSENC_REQUEST_CODE && packet_length == 8 {
        return ParsedPgStartupPacket::GssEncRequest;
    }
    if code == PG_SSL_REQUEST_CODE && packet_length == 8 {
        return ParsedPgStartupPacket::SslRequest;
    }
    if code == PG_CANCEL_REQUEST_CODE && packet_length >= 16 {
        let pid = i32::from_be_bytes([buf[8], buf[9], buf[10], buf[11]]);
        let secret_key = i32::from_be_bytes([buf[12], buf[13], buf[14], buf[15]]);
        return ParsedPgStartupPacket::CancelRequest {
            packet_length,
            pid,
            secret_key,
        };
    }
    if code != PG_PROTOCOL_V3_CODE {
        return ParsedPgStartupPacket::Invalid {
            reason: format!("Unsupported PG protocol code: {code}"),
        };
    }

    let body = &buf[8..packet_length];
    let mut parts = Vec::new();
    let mut start = 0usize;
    for (idx, byte) in body.iter().enumerate() {
        if *byte == 0 {
            parts.push(String::from_utf8_lossy(&body[start..idx]).into_owned());
            start = idx + 1;
        }
    }

    let mut parameters = BTreeMap::new();
    let mut i = 0usize;
    while i + 1 < parts.len() {
        let key = &parts[i];
        if key.is_empty() {
            break;
        }
        let val = parts[i + 1].clone();
        parameters.insert(key.clone(), val);
        i += 2;
    }

    let database = parameters.get("database").cloned();
    let user = parameters.get("user").cloned();
    ParsedPgStartupPacket::Startup {
        packet_length,
        database,
        user,
        parameters,
    }
}

pub fn encode_pg_gssenc_request_packet() -> [u8; 8] {
    let mut out = [0u8; 8];
    out[0..4].copy_from_slice(&8i32.to_be_bytes());
    out[4..8].copy_from_slice(&PG_GSSENC_REQUEST_CODE.to_be_bytes());
    out
}

pub fn encode_pg_ssl_request_packet() -> [u8; 8] {
    let mut buf = bytes::BytesMut::with_capacity(8);
    postgres_protocol::message::frontend::ssl_request(&mut buf);
    let mut out = [0u8; 8];
    out.copy_from_slice(&buf[..8]);
    out
}

pub fn encode_pg_startup_packet(params: &[(&str, &str)]) -> Vec<u8> {
    let mut buf = bytes::BytesMut::with_capacity(128);
    if postgres_protocol::message::frontend::startup_message(params.iter().copied(), &mut buf)
        .is_ok()
    {
        return buf.to_vec();
    }
    let sanitized: Vec<(String, String)> = params
        .iter()
        .map(|(k, v)| (k.replace('\0', ""), v.replace('\0', "")))
        .collect();
    buf.clear();
    let _ = postgres_protocol::message::frontend::startup_message(
        sanitized.iter().map(|(k, v)| (k.as_str(), v.as_str())),
        &mut buf,
    );
    buf.to_vec()
}

pub fn encode_pg_error_response(sqlstate: &str, message: &str) -> Vec<u8> {
    let valid_state = sqlstate.len() == 5
        && sqlstate
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
    let state = if valid_state { sqlstate } else { "57P03" };
    let clean_msg = message.replace('\0', " ");
    let mut fields = Vec::with_capacity(48 + clean_msg.len());
    fields.extend_from_slice(b"SERROR\0VERROR\0C");
    fields.extend_from_slice(state.as_bytes());
    fields.push(0);
    fields.push(b'M');
    fields.extend_from_slice(clean_msg.as_bytes());
    fields.push(0);
    fields.push(0);

    let len = i32::try_from(4 + fields.len()).unwrap_or(i32::MAX);
    let mut packet = Vec::with_capacity(5 + fields.len());
    packet.push(postgres_protocol::message::backend::ERROR_RESPONSE_TAG);
    packet.extend_from_slice(&len.to_be_bytes());
    packet.extend_from_slice(&fields);
    packet
}

#[derive(Debug, Clone)]
pub struct WakeDecision {
    pub allowed: bool,
    pub woke: bool,
    pub reason: Option<String>,
}

pub type BoxWakeFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

pub trait ProjectWakeResolver: Send + Sync {
    fn resolve_and_wake<'a>(
        &'a self,
        database: Option<&'a str>,
        user: Option<&'a str>,
    ) -> BoxWakeFuture<'a, Result<Option<(String, WakeDecision)>, String>>;
}

pub struct PostgresHttpWakeResolver {
    pool: Option<Pool>,
    http: reqwest::Client,
    management_api_url: String,
    admin_token: Option<String>,
}

impl PostgresHttpWakeResolver {
    pub fn from_env() -> Self {
        let pool = std::env::var("DATABASE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .and_then(|dsn| build_pg_pool(&dsn, 4).ok());
        let management_api_url = std::env::var("MANAGEMENT_API_INTERNAL_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:9090".to_owned());
        let admin_token = std::env::var("MASTER_TOKEN")
            .ok()
            .or_else(|| std::env::var("EDGE_RUNTIME_MASTER_KEY").ok())
            .filter(|s| !s.trim().is_empty());
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .expect("wake proxy http client");
        Self {
            pool,
            http,
            management_api_url,
            admin_token,
        }
    }
}

impl ProjectWakeResolver for PostgresHttpWakeResolver {
    fn resolve_and_wake<'a>(
        &'a self,
        database: Option<&'a str>,
        user: Option<&'a str>,
    ) -> BoxWakeFuture<'a, Result<Option<(String, WakeDecision)>, String>> {
        Box::pin(async move {
            let Some(db_name) = database.filter(|s| !s.is_empty()) else {
                return Ok(None);
            };
            let Some(pool) = &self.pool else {
                if let Some(stripped) = db_name.strip_prefix("supa_").filter(|s| !s.is_empty()) {
                    return Ok(Some((
                        stripped.to_owned(),
                        WakeDecision {
                            allowed: true,
                            woke: false,
                            reason: None,
                        },
                    )));
                }
                return Ok(None);
            };

            let client = pool
                .get()
                .await
                .map_err(|e| format!("control database unavailable: {e}"))?;
            let user_str = user.unwrap_or("");
            let direct_ref = db_name.strip_prefix("supa_").unwrap_or("");

            let row = client
                .query_opt(
                    "SELECT ref, COALESCE(config, '{}'::jsonb) AS cfg
                     FROM projects
                     WHERE deleted_at IS NULL
                       AND (($1 <> '' AND ref = $1) OR db_name = $2 OR ($3 <> '' AND db_user = $3))
                     LIMIT 1",
                    &[&direct_ref, &db_name, &user_str],
                )
                .await
                .map_err(|e| format!("failed to query project wake state: {e}"))?;

            let Some(r) = row else {
                return Ok(None);
            };
            let project_ref: String = r.get("ref");
            let cfg: serde_json::Value = r.get("cfg");
            let stz = cfg.get("scale_to_zero");
            let enabled = stz
                .and_then(|v| v.get("enabled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let state = stz
                .and_then(|v| v.get("state"))
                .and_then(|v| v.as_str())
                .unwrap_or("active");
            let wake_on_request = stz
                .and_then(|v| v.get("wake_on_request"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true);

            if !enabled || state == "active" {
                return Ok(Some((
                    project_ref,
                    WakeDecision {
                        allowed: true,
                        woke: false,
                        reason: None,
                    },
                )));
            }
            if !wake_on_request {
                return Ok(Some((
                    project_ref,
                    WakeDecision {
                        allowed: false,
                        woke: false,
                        reason: Some("PROJECT_SLEEPING".to_owned()),
                    },
                )));
            }

            let url = format!(
                "{}/v1/projects/{}/scaling/wake",
                self.management_api_url.trim_end_matches('/'),
                project_ref
            );
            let mut req = self.http.post(url);
            if let Some(tok) = &self.admin_token {
                req = req.header(reqwest::header::AUTHORIZATION, format!("Bearer {tok}"));
            }
            let resp = req
                .send()
                .await
                .map_err(|e| format!("project wake request failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("project wake returned HTTP {}", resp.status()));
            }
            Ok(Some((
                project_ref,
                WakeDecision {
                    allowed: true,
                    woke: true,
                    reason: None,
                },
            )))
        })
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct PgWakeProxyStatus {
    pub enabled: bool,
    pub listen_addr: Option<String>,
    pub upstream_addr: String,
    pub active_connections: u64,
    pub total_connections: u64,
    pub wake_triggers: u64,
    pub rejected_sleeping: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cluster_wake: Option<crate::cluster_wake::JitClusterWakeStats>,
}

#[derive(Default)]
pub struct PgWakeProxyMetrics {
    active_connections: AtomicU64,
    total_connections: AtomicU64,
    wake_triggers: AtomicU64,
    rejected_sleeping: AtomicU64,
}

pub struct PgWakeProxyHandle {
    listen_addr: Option<SocketAddr>,
    upstream_addr: String,
    metrics: Arc<PgWakeProxyMetrics>,
    cluster_wake: Option<Arc<crate::cluster_wake::ClusterSingleflightWakeResolver>>,
    lifecycle: DaemonLifecycle,
}

impl PgWakeProxyHandle {
    pub fn disabled(upstream_host: &str, upstream_port: u16) -> Self {
        Self {
            listen_addr: None,
            upstream_addr: format!("{upstream_host}:{upstream_port}"),
            metrics: Arc::new(PgWakeProxyMetrics::default()),
            cluster_wake: None,
            lifecycle: DaemonLifecycle::new(),
        }
    }

    pub fn bound_port(&self) -> Option<u16> {
        self.listen_addr.map(|a| a.port())
    }

    pub fn status(&self) -> PgWakeProxyStatus {
        PgWakeProxyStatus {
            enabled: self.listen_addr.is_some(),
            listen_addr: self.listen_addr.map(|a| a.to_string()),
            upstream_addr: self.upstream_addr.clone(),
            active_connections: self.metrics.active_connections.load(Ordering::Relaxed),
            total_connections: self.metrics.total_connections.load(Ordering::Relaxed),
            wake_triggers: self.metrics.wake_triggers.load(Ordering::Relaxed),
            rejected_sleeping: self.metrics.rejected_sleeping.load(Ordering::Relaxed),
            cluster_wake: self.cluster_wake.as_ref().map(|c| c.stats()),
        }
    }

    pub async fn shutdown(&self) {
        self.lifecycle
            .shutdown_and_drain(Duration::from_secs(3))
            .await;
    }
}

#[derive(Clone)]
struct PgWakeProxyTls {
    acceptor: TlsAcceptor,
    require_tls: bool,
}

#[allow(deprecated)] // Workspace TLS stack uses rustls ring; the newer PQ provider is not a dependency.
fn load_tls_config_from_env() -> Option<PgWakeProxyTls> {
    let cert_file = std::env::var("PG_WAKE_PROXY_TLS_CERT_FILE")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let key_file = std::env::var("PG_WAKE_PROXY_TLS_KEY_FILE")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let (Some(cert_file), Some(key_file)) = (cert_file, key_file) else {
        return None;
    };
    let mut certs: Vec<CertificateDer<'static>> = Vec::new();
    let cert_reader = File::open(&cert_file).ok()?;
    for cert in rustls_pemfile::certs(&mut BufReader::new(cert_reader)) {
        certs.push(cert.ok()?);
    }
    if let Ok(ca_file) = std::env::var("PG_WAKE_PROXY_TLS_CA_FILE") {
        if !ca_file.trim().is_empty() {
            if let Ok(ca_reader) = File::open(ca_file.trim()) {
                for cert in rustls_pemfile::certs(&mut BufReader::new(ca_reader)).flatten() {
                    certs.push(cert);
                }
            }
        }
    }
    if certs.is_empty() {
        warn!("[PgWakeProxy/Rust] TLS certificate file contains no certificates; disabling TLS");
        return None;
    }
    let key_reader = File::open(&key_file).ok()?;
    let key = rustls_pemfile::private_key(&mut BufReader::new(key_reader)).ok()??;
    let config =
        ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .map_err(|err| warn!("[PgWakeProxy/Rust] Invalid TLS protocol versions: {err}"))
            .ok()?
            .with_no_client_auth()
            .with_single_cert(certs, key)
            .map_err(|err| warn!("[PgWakeProxy/Rust] Invalid TLS certificate/key: {err}"))
            .ok()?;
    let require_tls = std::env::var("PG_WAKE_PROXY_REQUIRE_TLS")
        .map(|v| v == "true" || v == "1")
        .unwrap_or(false);
    Some(PgWakeProxyTls {
        acceptor: TlsAcceptor::from(Arc::new(config)),
        require_tls,
    })
}

pub async fn start_pg_wake_proxy(
    bind_host: &str,
    listen_port: u16,
    upstream_host: String,
    upstream_port: u16,
    resolver: Arc<dyn ProjectWakeResolver>,
) -> Result<PgWakeProxyHandle, String> {
    start_pg_wake_proxy_with_tls(
        bind_host,
        listen_port,
        upstream_host,
        upstream_port,
        resolver,
        None,
    )
    .await
}

async fn start_pg_wake_proxy_with_tls(
    bind_host: &str,
    listen_port: u16,
    upstream_host: String,
    upstream_port: u16,
    resolver: Arc<dyn ProjectWakeResolver>,
    tls: Option<PgWakeProxyTls>,
) -> Result<PgWakeProxyHandle, String> {
    let listener = TcpListener::bind((bind_host, listen_port))
        .await
        .map_err(|e| format!("failed to bind PG wake proxy on {bind_host}:{listen_port}: {e}"))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| format!("failed to inspect local_addr: {e}"))?;
    let upstream_addr = format!("{upstream_host}:{upstream_port}");
    let metrics = Arc::new(PgWakeProxyMetrics::default());
    let lifecycle = DaemonLifecycle::new();

    info!(
        "[PgWakeProxy/Rust] Listening on {} -> {} ({})",
        local_addr,
        upstream_addr,
        if tls.is_some() { "STARTTLS" } else { "TCP" }
    );

    let cancel = lifecycle.token();
    let loop_lifecycle = lifecycle.clone();
    let loop_metrics = Arc::clone(&metrics);
    let up_host = upstream_host.clone();
    let tls = tls.map(Arc::new);
    lifecycle.spawn(async move {
        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                accepted = listener.accept() => {
                    let Ok((stream, _peer)) = accepted else { continue };
                    let conn_metrics = Arc::clone(&loop_metrics);
                    let conn_resolver = Arc::clone(&resolver);
                    let conn_up_host = up_host.clone();
                    let conn_tls = tls.as_ref().map(|cfg| (**cfg).clone());
                    loop_lifecycle.spawn(async move {
                        let _ = stream.set_nodelay(true);
                        conn_metrics.total_connections.fetch_add(1, Ordering::Relaxed);
                        conn_metrics.active_connections.fetch_add(1, Ordering::Relaxed);
                        handle_pg_client(
                            stream,
                            &conn_up_host,
                            upstream_port,
                            conn_resolver,
                            &conn_metrics,
                            conn_tls,
                        )
                        .await;
                        conn_metrics.active_connections.fetch_sub(1, Ordering::Relaxed);
                    });
                }
            }
        }
    });

    Ok(PgWakeProxyHandle {
        listen_addr: Some(local_addr),
        upstream_addr,
        metrics,
        cluster_wake: None,
        lifecycle,
    })
}

pub async fn start_configured_pg_wake_proxy_from_env() -> PgWakeProxyHandle {
    start_configured_pg_wake_proxy_from_env_with_mesh(None).await
}

pub async fn start_configured_pg_wake_proxy_from_env_with_mesh(
    mesh: Option<Arc<supacloud_runtime_core::cluster_mesh::PeerMeshNode>>,
) -> PgWakeProxyHandle {
    let mut upstream_host = std::env::var("PG_WAKE_PROXY_UPSTREAM_HOST")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "127.0.0.1".to_owned());
    let mut upstream_port = std::env::var("PG_WAKE_PROXY_UPSTREAM_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(5432);

    if std::env::var("PG_WAKE_PROXY_UPSTREAM_HOST").is_err() {
        if let Ok(dsn) = std::env::var("DATABASE_URL") {
            if let Ok(parsed) = url::Url::parse(&dsn) {
                if let Some(h) = parsed.host_str() {
                    upstream_host = h.to_owned();
                }
                if let Some(p) = parsed.port() {
                    upstream_port = p;
                }
            }
        }
    }

    let Some(raw_port) = std::env::var("PG_WAKE_PROXY_PORT")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    else {
        return PgWakeProxyHandle::disabled(&upstream_host, upstream_port);
    };
    let Ok(listen_port) = raw_port.parse::<u16>() else {
        warn!("[PgWakeProxy/Rust] Invalid PG_WAKE_PROXY_PORT={raw_port}; skipping startup");
        return PgWakeProxyHandle::disabled(&upstream_host, upstream_port);
    };
    if listen_port == 0 {
        return PgWakeProxyHandle::disabled(&upstream_host, upstream_port);
    }
    let bind_host = std::env::var("PG_WAKE_PROXY_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let base_resolver: Arc<dyn ProjectWakeResolver> =
        Arc::new(PostgresHttpWakeResolver::from_env());
    let sf_resolver =
        crate::cluster_wake::ClusterSingleflightWakeResolver::new(base_resolver, mesh);
    let dyn_resolver: Arc<dyn ProjectWakeResolver> = sf_resolver.clone();
    let tls = load_tls_config_from_env();
    match start_pg_wake_proxy_with_tls(
        &bind_host,
        listen_port,
        upstream_host.clone(),
        upstream_port,
        dyn_resolver,
        tls,
    )
    .await
    {
        Ok(mut handle) => {
            handle.cluster_wake = Some(sf_resolver);
            handle
        }
        Err(err) => {
            warn!("{err}");
            PgWakeProxyHandle::disabled(&upstream_host, upstream_port)
        }
    }
}

async fn evaluate_startup_wake<S>(
    client: &mut S,
    database: Option<&str>,
    user: Option<&str>,
    resolver: &Arc<dyn ProjectWakeResolver>,
    metrics: &PgWakeProxyMetrics,
) -> bool
where
    S: AsyncWrite + Unpin,
{
    match resolver.resolve_and_wake(database, user).await {
        Ok(Some((project_ref, decision))) => {
            if decision.woke {
                metrics.wake_triggers.fetch_add(1, Ordering::Relaxed);
            }
            if !decision.allowed {
                metrics.rejected_sleeping.fetch_add(1, Ordering::Relaxed);
                let reason = decision.reason.as_deref().unwrap_or("sleeping");
                let msg = format!(
                    "Project '{project_ref}' cannot accept direct database connections ({reason})"
                );
                let _ = client
                    .write_all(&encode_pg_error_response("57P03", &msg))
                    .await;
                return false;
            }
        }
        Ok(None) => {}
        Err(err) => {
            let _ = client
                .write_all(&encode_pg_error_response("57P03", &err))
                .await;
            return false;
        }
    }
    true
}

async fn relay_pg_client<S>(
    mut client: S,
    startup_buf: Vec<u8>,
    upstream_host: &str,
    upstream_port: u16,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut upstream = match TcpStream::connect((upstream_host, upstream_port)).await {
        Ok(s) => s,
        Err(err) => {
            let _ = client
                .write_all(&encode_pg_error_response(
                    "57P03",
                    &format!("Database wake proxy upstream unavailable: {err}"),
                ))
                .await;
            return;
        }
    };
    let _ = upstream.set_nodelay(true);
    if !startup_buf.is_empty() && upstream.write_all(&startup_buf).await.is_err() {
        return;
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
}

async fn handle_pg_stream<S>(
    mut client: S,
    upstream_host: &str,
    upstream_port: u16,
    resolver: Arc<dyn ProjectWakeResolver>,
    metrics: &PgWakeProxyMetrics,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut startup_buf = Vec::with_capacity(512);
    let mut scratch = [0u8; 4096];
    loop {
        match parse_pg_startup_packet(&startup_buf) {
            ParsedPgStartupPacket::Incomplete => {
                if startup_buf.len() > MAX_STARTUP_PACKET_BYTES {
                    let _ = client
                        .write_all(&encode_pg_error_response(
                            "08P01",
                            "Startup packet exceeds maximum length",
                        ))
                        .await;
                    return;
                }
                let Ok(n) =
                    tokio::time::timeout(Duration::from_secs(15), client.read(&mut scratch))
                        .await
                        .unwrap_or(Ok(0))
                else {
                    return;
                };
                if n == 0 {
                    return;
                }
                startup_buf.extend_from_slice(&scratch[..n]);
                if startup_buf.len() > MAX_STARTUP_PACKET_BYTES {
                    let _ = client
                        .write_all(&encode_pg_error_response(
                            "08P01",
                            "Startup packet exceeds maximum length",
                        ))
                        .await;
                    return;
                }
            }
            ParsedPgStartupPacket::Invalid { reason } => {
                let _ = client
                    .write_all(&encode_pg_error_response("08P01", &reason))
                    .await;
                return;
            }
            ParsedPgStartupPacket::GssEncRequest | ParsedPgStartupPacket::SslRequest => {
                let _ = client
                    .write_all(&encode_pg_error_response(
                        "08P01",
                        "Unexpected negotiation request after TLS handshake",
                    ))
                    .await;
                return;
            }
            ParsedPgStartupPacket::CancelRequest { .. } => break,
            ParsedPgStartupPacket::Startup { database, user, .. } => {
                if !evaluate_startup_wake(
                    &mut client,
                    database.as_deref(),
                    user.as_deref(),
                    &resolver,
                    metrics,
                )
                .await
                {
                    return;
                }
                break;
            }
        }
    }
    relay_pg_client(client, startup_buf, upstream_host, upstream_port).await;
}

async fn handle_pg_client(
    mut client: TcpStream,
    upstream_host: &str,
    upstream_port: u16,
    resolver: Arc<dyn ProjectWakeResolver>,
    metrics: &PgWakeProxyMetrics,
    tls: Option<PgWakeProxyTls>,
) {
    let mut startup_buf = Vec::with_capacity(512);
    let mut scratch = [0u8; 4096];

    loop {
        match parse_pg_startup_packet(&startup_buf) {
            ParsedPgStartupPacket::Incomplete => {
                if startup_buf.len() > MAX_STARTUP_PACKET_BYTES {
                    let _ = client
                        .write_all(&encode_pg_error_response(
                            "08P01",
                            "Startup packet exceeds maximum length",
                        ))
                        .await;
                    return;
                }
                let Ok(n) =
                    tokio::time::timeout(Duration::from_secs(15), client.read(&mut scratch))
                        .await
                        .unwrap_or(Ok(0))
                else {
                    return;
                };
                if n == 0 {
                    return;
                }
                startup_buf.extend_from_slice(&scratch[..n]);
                if startup_buf.len() > MAX_STARTUP_PACKET_BYTES {
                    let _ = client
                        .write_all(&encode_pg_error_response(
                            "08P01",
                            "Startup packet exceeds maximum length",
                        ))
                        .await;
                    return;
                }
            }
            ParsedPgStartupPacket::Invalid { reason } => {
                let _ = client
                    .write_all(&encode_pg_error_response("08P01", &reason))
                    .await;
                return;
            }
            ParsedPgStartupPacket::GssEncRequest => {
                startup_buf.drain(..8);
                if client.write_all(b"N").await.is_err() {
                    return;
                }
                let _ = client.flush().await;
            }
            ParsedPgStartupPacket::SslRequest => {
                startup_buf.drain(..8);
                if let Some(tls_cfg) = &tls {
                    if !startup_buf.is_empty() {
                        let _ = client
                            .write_all(&encode_pg_error_response(
                                "08P01",
                                "Unexpected pipelined data before TLS handshake",
                            ))
                            .await;
                        return;
                    }
                    if client.write_all(b"S").await.is_err() {
                        return;
                    }
                    let _ = client.flush().await;
                    let Ok(tls_stream) = tls_cfg.acceptor.accept(client).await else {
                        return;
                    };
                    handle_pg_stream(tls_stream, upstream_host, upstream_port, resolver, metrics)
                        .await;
                    return;
                }
                if client.write_all(b"N").await.is_err() {
                    return;
                }
                let _ = client.flush().await;
            }
            ParsedPgStartupPacket::CancelRequest { .. } => {
                break;
            }
            ParsedPgStartupPacket::Startup { database, user, .. } => {
                if tls.as_ref().is_some_and(|cfg| cfg.require_tls) {
                    let _ = client
                        .write_all(&encode_pg_error_response(
                            "08P01",
                            "SSL connection is required",
                        ))
                        .await;
                    return;
                }
                if !evaluate_startup_wake(
                    &mut client,
                    database.as_deref(),
                    user.as_deref(),
                    &resolver,
                    metrics,
                )
                .await
                {
                    return;
                }
                break;
            }
        }
    }

    relay_pg_client(client, startup_buf, upstream_host, upstream_port).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    struct MockResolver {
        wakes: AtomicUsize,
        allow: bool,
    }

    impl ProjectWakeResolver for MockResolver {
        fn resolve_and_wake<'a>(
            &'a self,
            database: Option<&'a str>,
            _user: Option<&'a str>,
        ) -> BoxWakeFuture<'a, Result<Option<(String, WakeDecision)>, String>> {
            Box::pin(async move {
                let Some(db) = database else {
                    return Ok(None);
                };
                let p_ref = db.strip_prefix("supa_").unwrap_or(db).to_owned();
                if self.allow {
                    self.wakes.fetch_add(1, Ordering::SeqCst);
                    Ok(Some((
                        p_ref,
                        WakeDecision {
                            allowed: true,
                            woke: true,
                            reason: None,
                        },
                    )))
                } else {
                    Ok(Some((
                        p_ref,
                        WakeDecision {
                            allowed: false,
                            woke: false,
                            reason: Some("PROJECT_SLEEPING".to_owned()),
                        },
                    )))
                }
            })
        }
    }

    #[tokio::test]
    async fn ssl_request_then_startup_wakes_and_forwards_bidirectional_bytes() {
        let up_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let up_port = up_listener.local_addr().unwrap().port();
        let up_task = tokio::spawn(async move {
            let (mut sock, _) = up_listener.accept().await.unwrap();
            let mut buf = vec![0u8; 256];
            let n = sock.read(&mut buf).await.unwrap();
            let parsed = parse_pg_startup_packet(&buf[..n]);
            assert!(matches!(
                parsed,
                ParsedPgStartupPacket::Startup {
                    database: Some(ref d),
                    user: Some(ref u),
                    ..
                } if d == "supa_vxmnblbzsxzutzrjntyu" && u == "postgres"
            ));
            sock.write_all(b"R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I")
                .await
                .unwrap();
        });

        let resolver = Arc::new(MockResolver {
            wakes: AtomicUsize::new(0),
            allow: true,
        });
        let proxy = start_pg_wake_proxy(
            "127.0.0.1",
            0,
            "127.0.0.1".to_owned(),
            up_port,
            resolver.clone(),
        )
        .await
        .unwrap();
        let port = proxy.bound_port().unwrap();

        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client
            .write_all(&encode_pg_gssenc_request_packet())
            .await
            .unwrap();
        let mut gss_reply = [0u8; 1];
        client.read_exact(&mut gss_reply).await.unwrap();
        assert_eq!(&gss_reply, b"N");

        client
            .write_all(&encode_pg_ssl_request_packet())
            .await
            .unwrap();
        let mut ssl_reply = [0u8; 1];
        client.read_exact(&mut ssl_reply).await.unwrap();
        assert_eq!(&ssl_reply, b"N");

        let startup = encode_pg_startup_packet(&[
            ("user", "postgres"),
            ("database", "supa_vxmnblbzsxzutzrjntyu"),
        ]);
        client.write_all(&startup).await.unwrap();
        let mut auth_ok = [0u8; 15];
        client.read_exact(&mut auth_ok).await.unwrap();
        assert_eq!(auth_ok[0], b'R');
        assert_eq!(resolver.wakes.load(Ordering::SeqCst), 1);
        assert_eq!(proxy.status().wake_triggers, 1);

        up_task.await.unwrap();
        proxy.shutdown().await;
    }

    #[tokio::test]
    async fn sleeping_project_without_wake_returns_57p03_error_packet() {
        let resolver = Arc::new(MockResolver {
            wakes: AtomicUsize::new(0),
            allow: false,
        });
        let proxy = start_pg_wake_proxy("127.0.0.1", 0, "127.0.0.1".to_owned(), 9, resolver)
            .await
            .unwrap();
        let port = proxy.bound_port().unwrap();

        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let startup = encode_pg_startup_packet(&[
            ("user", "postgres"),
            ("database", "supa_vxmnblbzsxzutzrjntyu"),
        ]);
        client.write_all(&startup).await.unwrap();
        let mut resp = Vec::new();
        client.read_to_end(&mut resp).await.unwrap();
        assert_eq!(resp.first().copied(), Some(b'E'));
        let text = String::from_utf8_lossy(&resp);
        assert!(text.contains("C57P03"));
        assert!(text.contains("PROJECT_SLEEPING"));
        assert_eq!(proxy.status().rejected_sleeping, 1);
        proxy.shutdown().await;
    }
}
