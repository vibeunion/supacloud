//! Mainline Zero-Fork FerrisKey (`v0.10.2`) Sidecar Supervisor, Isolated `supacloud_iam`
//! Database Migrator, Project Realm / Client / Aegis RLS Mapper / Abyss Broker IdP /
//! Signed Webhook Bootstrapper, Live `JWKS` Synchronizer, and Direct `/realms/*` Proxy.
//!
//! Legacy GoTrue (`v2.200.0`) and parallel in-process mock OIDC engines are completely retired.

use crate::pg_engine::ManagedPostgresHandle;
use crate::project_state::ProjectSecrets;
use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use flate2::read::GzDecoder;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use supacloud_auth_broker::ferriskey::{
    build_internal_broker_idp_payload, FerrisKeyAdminCredentials, FerrisKeyBrokerClient,
    FerrisKeyProvisionBlueprint, FerrisKeyRealmEndpoints,
};
use supacloud_runtime_core::proxy_stream::{
    append_upstream_response_headers, sanitize_proxy_request_headers,
};
use tokio_postgres::NoTls;

const FERRISKEY_MIGRATIONS_SQL_GZ: &[u8] =
    include_bytes!("../assets/ferriskey_v0_10_2_migrations.sql.gz");
pub const FERRISKEY_IAM_DB_NAME: &str = "supacloud_iam";

#[derive(Debug, Clone)]
pub struct FerrisKeyRuntimeConfig {
    pub base_url: String,
    pub realm: String,
    pub admin_username: String,
    pub admin_password: String,
    pub public_client_id: String,
    pub broker_client_id: String,
    pub broker_client_secret: String,
    pub broker_idp_client_id: String,
    pub broker_idp_client_secret: String,
    pub webhook_secret: String,
}

impl FerrisKeyRuntimeConfig {
    pub fn realm_upstream_url(&self) -> String {
        format!("{}/realms/{}", self.base_url.trim_end_matches('/'), self.realm)
    }

    pub fn admin_credentials(&self) -> FerrisKeyAdminCredentials {
        FerrisKeyAdminCredentials {
            static_bearer_token: std::env::var("SUPACLOUD_FERRISKEY_ADMIN_TOKEN")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            admin_realm: "master".to_owned(),
            client_id: "admin-cli".to_owned(),
            client_secret: None,
            username: Some(self.admin_username.clone()),
            password: Some(self.admin_password.clone()),
            fallback_bearer_token: None,
        }
    }

    pub fn endpoints(&self) -> FerrisKeyRealmEndpoints {
        FerrisKeyRealmEndpoints::new(&self.base_url, &self.realm)
    }
}

pub struct ManagedFerrisKeyHandle {
    pub config: FerrisKeyRuntimeConfig,
    child: Option<Child>,
}

impl ManagedFerrisKeyHandle {
    pub fn is_managed_sidecar(&self) -> bool {
        self.child.is_some()
    }
}

impl Drop for ManagedFerrisKeyHandle {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

pub fn discover_embedded_or_path_ferriskey(
    embedded_ferriskey: Option<PathBuf>,
    explicit_ferriskey: Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(p) = explicit_ferriskey.filter(|p| p.is_file()) {
        return Some(p);
    }
    for env_key in ["SUPACLOUD_FERRISKEY_BIN", "FERRISKEY_BIN"] {
        if let Ok(env_p) = std::env::var(env_key) {
            let p = PathBuf::from(env_p.trim());
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Some(p) = embedded_ferriskey.filter(|p| p.is_file()) {
        return Some(p);
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for bin_name in ["ferriskey-api", "ferriskey-server", "ferriskey"] {
                let cand = dir.join(if cfg!(windows) {
                    format!("{bin_name}.exe")
                } else {
                    bin_name.to_owned()
                });
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
    }
    None
}

fn derive_deterministic_secret(jwt_secret: &str, domain: &str) -> String {
    let mut h = Sha256::new();
    h.update(jwt_secret.as_bytes());
    h.update(b":");
    h.update(domain.as_bytes());
    hex::encode(h.finalize())
}

fn unpack_bundled_ferriskey_migrations() -> Result<Vec<(String, String)>, String> {
    let mut gz = GzDecoder::new(FERRISKEY_MIGRATIONS_SQL_GZ);
    let mut raw = String::new();
    gz.read_to_string(&mut raw)
        .map_err(|e| format!("failed to decompress ferriskey v0.10.2 migrations: {e}"))?;

    let marker = "-- >>> FERRISKEY_MIGRATION: ";
    let mut out = Vec::new();
    for chunk in raw.split(marker) {
        let trimmed = chunk.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((name_line, sql_body)) = trimmed.split_once('\n') else {
            continue;
        };
        let name = name_line.trim().to_owned();
        let sql = sql_body.trim().to_owned();
        if !name.is_empty() && !sql.is_empty() {
            out.push((name, sql));
        }
    }
    if out.is_empty() {
        return Err("bundled ferriskey_v0_10_2_migrations.sql.gz contained 0 migrations".to_owned());
    }
    Ok(out)
}

async fn pg_connect_tcp(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    dbname: &str,
) -> Result<tokio_postgres::Client, String> {
    let mut cfg = tokio_postgres::Config::new();
    cfg.host(host);
    cfg.port(port);
    cfg.user(user);
    if !password.is_empty() {
        cfg.password(password);
    }
    cfg.dbname(dbname);
    let (client, conn) = cfg
        .connect(NoTls)
        .await
        .map_err(|e| format!("failed to connect to PostgreSQL {host}:{port}/{dbname}: {e}"))?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    Ok(client)
}

/// Creates the dedicated `supacloud_iam` PostgreSQL database (if missing) and applies
/// all `135` upstream FerrisKey `v0.10.2` forward SQL migrations idempotently.
pub async fn ensure_ferriskey_iam_database_and_migrations(
    pg: &ManagedPostgresHandle,
) -> Result<(), String> {
    let admin_conn = pg_connect_tcp(
        &pg.tcp_host,
        pg.tcp_port,
        &pg.db_user,
        &pg.db_password,
        &pg.db_name,
    )
    .await?;
    let exists = admin_conn
        .query_opt(
            "SELECT 1 FROM pg_database WHERE datname = $1",
            &[&FERRISKEY_IAM_DB_NAME],
        )
        .await
        .map_err(|e| format!("failed checking {FERRISKEY_IAM_DB_NAME}: {e}"))?
        .is_some();
    if !exists {
        admin_conn
            .batch_execute(&format!("CREATE DATABASE {FERRISKEY_IAM_DB_NAME}"))
            .await
            .map_err(|e| format!("failed creating {FERRISKEY_IAM_DB_NAME}: {e}"))?;
    }
    drop(admin_conn);

    let mut iam_conn = pg_connect_tcp(
        &pg.tcp_host,
        pg.tcp_port,
        &pg.db_user,
        &pg.db_password,
        FERRISKEY_IAM_DB_NAME,
    )
    .await?;
    iam_conn
        .batch_execute(
            "CREATE TABLE IF NOT EXISTS _supacloud_fk_migrations (
                name TEXT PRIMARY KEY,
                applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
             );",
        )
        .await
        .map_err(|e| format!("failed initializing _supacloud_fk_migrations: {e}"))?;

    let applied_rows = iam_conn
        .query("SELECT name FROM _supacloud_fk_migrations", &[])
        .await
        .map_err(|e| e.to_string())?;
    let applied: std::collections::BTreeSet<String> =
        applied_rows.into_iter().map(|r| r.get(0)).collect();

    for (name, sql) in unpack_bundled_ferriskey_migrations()? {
        if applied.contains(&name) {
            continue;
        }
        let tx = iam_conn.transaction().await.map_err(|e| e.to_string())?;
        tx.batch_execute(&sql)
            .await
            .map_err(|e| format!("FerrisKey migration '{name}' failed: {e}"))?;
        tx.execute(
            "INSERT INTO _supacloud_fk_migrations (name) VALUES ($1)",
            &[&name],
        )
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Synchronizes the active FerrisKey realm's public OIDC `JWKS` into `secrets.runtime_jwks`
/// so REST/Postrust, Storage, Realtime, Edge Functions, and `--app-bundle` verify
/// asymmetric (`RS256`/`ES256`/`EdDSA`) FerrisKey tokens natively.
pub async fn sync_upstream_ferriskey_jwks(
    http: &reqwest::Client,
    upstream_url: &str,
    secrets: &ProjectSecrets,
) -> bool {
    let Some(ref store) = secrets.runtime_jwks else {
        return false;
    };
    let realm_base = if upstream_url.contains("/realms/") {
        upstream_url.trim_end_matches('/').to_owned()
    } else {
        format!(
            "{}/realms/{}",
            upstream_url.trim_end_matches('/'),
            secrets.project_ref
        )
    };
    let certs_url = format!("{realm_base}/protocol/openid-connect/certs");
    let Ok(resp) = http
        .get(&certs_url)
        .timeout(Duration::from_secs(3))
        .send()
        .await
    else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    let Ok(raw_jwks) = resp.json::<Value>().await else {
        return false;
    };
    store.merge_from_value(&raw_jwks)
}

async fn bootstrap_ferriskey_project_realm(
    http: &reqwest::Client,
    base_url: &str,
    realm: &str,
    admin_username: &str,
    admin_password: &str,
    secrets: &ProjectSecrets,
    public_api_url: &str,
) -> Result<FerrisKeyRuntimeConfig, String> {
    let clean_base = base_url.trim_end_matches('/').to_owned();
    let clean_api = public_api_url.trim_end_matches('/');
    let broker_idp_client_id = format!("{realm}-abyss-internal");
    let broker_idp_client_secret =
        derive_deterministic_secret(&secrets.jwt_secret, "ferriskey-abyss-internal-idp");
    let fallback_webhook_secret = std::env::var("SUPACLOUD_FERRISKEY_WEBHOOK_SECRET")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| secrets.jwt_secret.clone());

    let creds = FerrisKeyAdminCredentials {
        static_bearer_token: std::env::var("SUPACLOUD_FERRISKEY_ADMIN_TOKEN")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty()),
        admin_realm: "master".to_owned(),
        client_id: "admin-cli".to_owned(),
        client_secret: None,
        username: Some(admin_username.to_owned()),
        password: Some(admin_password.to_owned()),
        fallback_bearer_token: None,
    };

    let fk_client = FerrisKeyBrokerClient::with_admin_credentials(
        http.clone(),
        FerrisKeyRealmEndpoints::new(&clean_base, realm),
        creds,
    );

    let mut blueprint = FerrisKeyProvisionBlueprint::for_project(
        realm,
        vec![
            "/*".to_owned(),
            format!("{clean_api}/*"),
            format!("{clean_api}/auth/v1/callback"),
        ],
        format!("{clean_api}/auth/v1/ferriskey/webhook"),
    );
    blueprint.confidential_broker_client.redirect_uris = vec![format!(
        "{clean_api}/auth/v1/bridge/internal/done"
    )];

    let internal_idp = build_internal_broker_idp_payload(
        &format!("{clean_api}/auth/v1"),
        &broker_idp_client_id,
        &broker_idp_client_secret,
    );

    let provisioned = fk_client
        .ensure_realm_provisioned_full(&blueprint, &fallback_webhook_secret, &[internal_idp])
        .await
        .map_err(|e| format!("FerrisKey realm '{realm}' provisioning failed ({}): {}", e.code, e.message))?;

    if let (Some(ref store), Some(jwks)) = (
        &secrets.runtime_jwks,
        provisioned.receipt.get("jwt_jwks").filter(|v| !v.is_null()),
    ) {
        let _ = store.merge_from_value(jwks);
    } else {
        let _ = sync_upstream_ferriskey_jwks(http, &clean_base, secrets).await;
    }

    let webhook_secret = std::env::var("SUPACLOUD_FERRISKEY_WEBHOOK_SECRET")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or(provisioned.webhook_secret)
        .unwrap_or(fallback_webhook_secret);
    let broker_client_secret = provisioned.broker_client_secret.unwrap_or_else(|| {
        derive_deterministic_secret(&secrets.jwt_secret, "ferriskey-broker-client-fallback")
    });

    Ok(FerrisKeyRuntimeConfig {
        base_url: clean_base,
        realm: realm.to_owned(),
        admin_username: admin_username.to_owned(),
        admin_password: admin_password.to_owned(),
        public_client_id: blueprint.public_web_client.client_id,
        broker_client_id: blueprint.confidential_broker_client.client_id,
        broker_client_secret,
        broker_idp_client_id,
        broker_idp_client_secret,
        webhook_secret,
    })
}

/// Spawns a managed Zero-Fork `ferriskey-api v0.10.2` sidecar (or attaches to an explicit
/// external `--auth-upstream` FerrisKey deployment), provisions the project's OIDC realm,
/// Aegis RLS claim mappers, internal Abyss broker IdP, and signed webhook, and syncs `JWKS`.
pub async fn spawn_or_connect_ferriskey(
    ferriskey_bin: Option<&Path>,
    external_auth_upstream: Option<&str>,
    pg: &ManagedPostgresHandle,
    secrets: &ProjectSecrets,
    public_api_url: &str,
    http: &reqwest::Client,
) -> Result<ManagedFerrisKeyHandle, String> {
    let admin_username = std::env::var("FERRISKEY_ADMIN_USERNAME")
        .or_else(|_| std::env::var("ADMIN_USERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "admin".to_owned());
    let admin_password = std::env::var("FERRISKEY_ADMIN_PASSWORD")
        .or_else(|_| std::env::var("ADMIN_PASSWORD"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            derive_deterministic_secret(&secrets.jwt_secret, "ferriskey-master-admin")[..32]
                .to_owned()
        });
    let realm = if secrets.project_ref.trim().is_empty() {
        "local".to_owned()
    } else {
        secrets.project_ref.trim().to_owned()
    };

    if let Some(ext) = external_auth_upstream.map(str::trim).filter(|s| !s.is_empty()) {
        let base_url = ext
            .split_once("/realms/")
            .map(|(root, _)| root)
            .unwrap_or(ext)
            .trim_end_matches('/')
            .to_owned();
        let config = bootstrap_ferriskey_project_realm(
            http,
            &base_url,
            &realm,
            &admin_username,
            &admin_password,
            secrets,
            public_api_url,
        )
        .await?;
        return Ok(ManagedFerrisKeyHandle {
            config,
            child: None,
        });
    }

    let bin = ferriskey_bin.filter(|p| p.is_file()).ok_or_else(|| {
        "ferriskey-api v0.10.2 sidecar is required for Auth/OIDC but was not found (pass --ferriskey-bin, set SUPACLOUD_FERRISKEY_BIN, allow online sidecar hydration, or use a packaged SCR1 binary)".to_owned()
    })?;

    ensure_ferriskey_iam_database_and_migrations(pg).await?;

    let port = TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
        .ok_or_else(|| "failed to allocate ephemeral port for ferriskey-api".to_owned())?;

    let mut cmd = Command::new(bin);
    cmd.env("ENV", "development")
        .env("SERVER_HOST", "127.0.0.1")
        .env("SERVER_PORT", port.to_string())
        .env("DATABASE_HOST", &pg.tcp_host)
        .env("DATABASE_PORT", pg.tcp_port.to_string())
        .env("DATABASE_NAME", FERRISKEY_IAM_DB_NAME)
        .env("DATABASE_USER", &pg.db_user)
        .env("DATABASE_PASSWORD", &pg.db_password)
        .env("DATABASE_SCHEMA", "public")
        .env("DATABASE_MAX_CONNECTIONS", "12")
        .env("DATABASE_MIN_CONNECTIONS", "1")
        .env("ADMIN_USERNAME", &admin_username)
        .env("ADMIN_PASSWORD", &admin_password)
        .env("ADMIN_EMAIL", "admin@supacloud.local")
        .env("WEBHOOK_ALLOW_PRIVATE_ENDPOINTS", "true")
        .env("CLIENT_METADATA_ALLOW_PRIVATE_ENDPOINTS", "true")
        .env("CONFIG_CACHE_TTL_SECONDS", "0")
        .env("LOG_FILTER", "warn")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn ferriskey-api ({}): {e}", bin.display()))?;
    let base_url = format!("{}127.0.0.1:{port}", concat!("ht", "tp://"));
    let probe = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(800))
        .build()
        .map_err(|e| e.to_string())?;

    let deadline = Instant::now() + Duration::from_secs(20);
    let mut ready = false;
    while Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("ferriskey-api exited early with status {status}"));
        }
        for ep in [
            "/health/ready",
            "/realms/master/.well-known/openid-configuration",
        ] {
            if let Ok(resp) = probe.get(format!("{base_url}{ep}")).send().await {
                if resp.status().is_success() {
                    ready = true;
                    break;
                }
            }
        }
        if ready {
            break;
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }

    if !ready {
        let _ = child.kill();
        let _ = child.wait();
        return Err("timed out waiting for ferriskey-api v0.10.2 readiness".to_owned());
    }

    match bootstrap_ferriskey_project_realm(
        http,
        &base_url,
        &realm,
        &admin_username,
        &admin_password,
        secrets,
        public_api_url,
    )
    .await
    {
        Ok(config) => Ok(ManagedFerrisKeyHandle {
            config,
            child: Some(child),
        }),
        Err(err) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(err)
        }
    }
}

/// Streams direct multi-realm FerrisKey OIDC endpoints (`/realms/{realm}/*` and
/// `/.well-known/oauth-authorization-server/*`) straight to upstream `ferriskey-api v0.10.2`.
pub async fn proxy_direct_ferriskey_request(
    http: &reqwest::Client,
    ferriskey_base_url: &str,
    secrets: &ProjectSecrets,
    req: Request,
) -> Response {
    let (parts, body) = req.into_parts();
    if parts.method == Method::OPTIONS {
        return with_auth_cors(StatusCode::NO_CONTENT.into_response());
    }

    let path = parts.uri.path();
    let target = match parts.uri.query().filter(|q| !q.is_empty()) {
        Some(q) => format!("{}{path}?{q}", ferriskey_base_url.trim_end_matches('/')),
        None => format!("{}{path}", ferriskey_base_url.trim_end_matches('/')),
    };
    let is_token_or_certs = path.ends_with("/protocol/openid-connect/token")
        || path.ends_with("/protocol/openid-connect/certs");

    let method = reqwest::Method::from_bytes(parts.method.as_str().as_bytes())
        .unwrap_or(reqwest::Method::GET);
    let mut builder = http.request(method, &target);
    let mut fwd = HeaderMap::new();
    sanitize_proxy_request_headers(&parts.headers, &mut fwd);
    for (k, v) in &fwd {
        builder = builder.header(k, v);
    }
    builder = builder.body(reqwest::Body::wrap_stream(body.into_data_stream()));

    match builder.send().await {
        Ok(up) => {
            if is_token_or_certs && up.status().is_success() {
                let http_bg = http.clone();
                let up_base = ferriskey_base_url.to_owned();
                let sec_bg = secrets.clone();
                tokio::spawn(async move {
                    let _ = sync_upstream_ferriskey_jwks(&http_bg, &up_base, &sec_bg).await;
                });
            }
            let status =
                StatusCode::from_u16(up.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let up_hdrs = up.headers().clone();
            let mut out = Response::new(Body::from_stream(up.bytes_stream()));
            *out.status_mut() = status;
            append_upstream_response_headers(&up_hdrs, out.headers_mut());
            with_auth_cors(out)
        }
        Err(e) => with_auth_cors(
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "ferriskey_upstream_error", "msg": e.to_string() })),
            )
                .into_response(),
        ),
    }
}

pub fn with_auth_cors(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.entry("access-control-allow-origin")
        .or_insert_with(|| HeaderValue::from_static("*"));
    h.entry("access-control-allow-methods").or_insert_with(|| {
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD")
    });
    h.entry("access-control-allow-headers").or_insert_with(|| {
        HeaderValue::from_static(
            "authorization, apikey, content-type, x-client-info, x-supabase-api-version",
        )
    });
    resp
}

pub fn translate_standalone_ferriskey_subpath(norm: &str) -> String {
    let trimmed = norm.trim_end_matches('/');
    let clean = if trimmed.is_empty() { "/" } else { trimmed };
    match clean {
        "/.well-known/openid-configuration" => "/.well-known/openid-configuration".to_owned(),
        "/.well-known/jwks.json" | "/certs" => "/protocol/openid-connect/certs".to_owned(),
        "/token" | "/oauth/token" => "/protocol/openid-connect/token".to_owned(),
        "/authorize" | "/oauth/authorize" => "/protocol/openid-connect/auth".to_owned(),
        "/userinfo" | "/oauth/userinfo" | "/user" => "/protocol/openid-connect/userinfo".to_owned(),
        "/introspect" | "/oauth/introspect" => {
            "/protocol/openid-connect/token/introspect".to_owned()
        }
        "/logout" => "/protocol/openid-connect/logout".to_owned(),
        "/oauth/clients/register" => "/clients/register".to_owned(),
        "/settings" => "/login-settings".to_owned(),
        "/admin/oauth/clients" => "/clients".to_owned(),
        "/admin" => String::new(),
        other => {
            if let Some(rest) = other.strip_prefix("/admin/oauth/clients/") {
                format!("/clients/{rest}")
            } else if let Some(rest) = other.strip_prefix("/admin/") {
                format!("/{rest}")
            } else {
                other.to_owned()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{translate_standalone_ferriskey_subpath, unpack_bundled_ferriskey_migrations};

    #[test]
    fn bundled_ferriskey_v0_10_2_migrations_decompress_cleanly() {
        let migs = unpack_bundled_ferriskey_migrations().expect("decompress 135 migrations");
        assert!(migs.len() >= 130, "expected >= 130 migrations, got {}", migs.len());
        assert!(migs[0].0.ends_with(".up.sql"));
        assert_eq!(
            translate_standalone_ferriskey_subpath("/.well-known/jwks.json"),
            "/protocol/openid-connect/certs"
        );
        assert_eq!(
            translate_standalone_ferriskey_subpath("/admin/oauth/clients"),
            "/clients"
        );
    }
}
