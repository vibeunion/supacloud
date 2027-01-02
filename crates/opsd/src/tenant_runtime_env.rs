//! Autonomous Rust Tenant Runtime host controller (Postrust + GoTrue + pgredis env).
//!
//! Replaces legacy TypeScript `tenant-runtime.service.ts`.

use crate::dataplane_runtime::{
    resolve_postrust_port, resolve_u16_port, ActiveDataPlane, DataPlaneHostEngine,
};
use crate::systemd_broker::{
    has_canonical_start_limit_directives, install_managed_systemd_unit, parse_postrust_activity,
    run_systemctl_async, run_systemctl_or_throw,
};
use crate::systemd_templates::{
    compute_postrust_systemd_template_sha256, extract_postrust_systemd_template_sha256,
    render_ferriskey_systemd_template, render_gotrue_systemd_template,
    render_postrust_systemd_template, FerrisKeySystemdTemplateOptions,
    GotrueSystemdTemplateOptions, PostrustSystemdTemplateOptions,
};
use crate::tenant_runtime_sql::ThirdPartyJwtPolicy;
use deadpool_postgres::Pool;
use hmac::{Hmac, Mac};
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

const URI_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

static TENANT_REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9-]{1,20}$").expect("tenant ref regex"));

static GOTRUE_VERSION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^v(\d+)\.(\d+)\.(\d+)(?:[-+][A-Za-z0-9._-]+)?$").expect("gotrue version regex")
});

pub const DEFAULT_AUTH_ENGINE: &str = "ferriskey";

/// Returns `true` when Zero-Fork multi-realm FerrisKey is the active auth engine
/// (default across SupaCloud, retiring per-tenant `supacloud-gotrue@<ref>.service` processes).
pub fn is_ferriskey_auth_engine_active(auth_mode: Option<&str>) -> bool {
    if auth_mode.is_some_and(|m| m.trim().eq_ignore_ascii_case("legacy-gotrue")) {
        return false;
    }
    if let Ok(engine) = std::env::var("SUPACLOUD_AUTH_ENGINE") {
        if engine.trim().eq_ignore_ascii_case("gotrue") {
            return false;
        }
    }
    true
}

pub fn assert_safe_config_value(label: &str, value: &str) -> Result<(), String> {
    if value.contains(['\r', '\n', '\0']) {
        return Err(format!("{label} contains an unsupported control character"));
    }
    Ok(())
}

pub fn quote_toml_basic_string(value: &str) -> Result<String, String> {
    assert_safe_config_value("TOML value", value)?;
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => {
                return Err("TOML value contains an unsupported control character".to_owned());
            }
            c => out.push(c),
        }
    }
    out.push('"');
    Ok(out)
}

pub fn quote_systemd_env_value(value: &str) -> Result<String, String> {
    if value.contains(['\r', '\0'])
        || value
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err("EnvironmentFile value contains an unsupported control character".to_owned());
    }
    if value.contains('"') && !value.contains('\'') && !value.contains('\\') {
        return Ok(format!("'{value}'"));
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    Ok(out)
}

pub fn render_systemd_env_line(key: &str, value: &str) -> Result<String, String> {
    assert_safe_config_value(key, value)?;
    Ok(format!("{key}={}", quote_systemd_env_value(value)?))
}

pub fn render_systemd_env_line_double_quoted(key: &str, value: &str) -> Result<String, String> {
    assert_safe_config_value(key, value)?;
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            c => out.push(c),
        }
    }
    out.push('"');
    Ok(format!("{key}={out}"))
}

pub fn build_postgres_uri(
    protocol: &str,
    user: &str,
    password: &str,
    host: &str,
    port: &str,
    database: &str,
) -> Result<String, String> {
    for (label, val) in [
        ("uri user", user),
        ("uri password", password),
        ("uri host", host),
        ("uri port", port),
        ("uri database", database),
    ] {
        assert_safe_config_value(label, val)?;
    }
    let enc_user = utf8_percent_encode(user, URI_ENCODE_SET);
    let enc_pass = utf8_percent_encode(password, URI_ENCODE_SET);
    let enc_db = utf8_percent_encode(database, URI_ENCODE_SET);
    Ok(format!(
        "{protocol}://{enc_user}:{enc_pass}@{host}:{port}/{enc_db}"
    ))
}

pub fn render_postrust_db_schemas(include_pgmq_public: bool, custom: &[String]) -> String {
    let mut items = vec!["public".to_owned(), "storage".to_owned()];
    if include_pgmq_public {
        items.push("pgmq_public".to_owned());
    }
    for s in custom {
        let t = s.trim();
        if !t.is_empty() && !items.iter().any(|existing| existing == t) {
            items.push(t.to_owned());
        }
    }
    items.join(", ")
}

pub const MANAGED_GOTRUE_SMS_ENV_KEYS: &[&str] = &[
    "GOTRUE_EXTERNAL_PHONE_ENABLED",
    "GOTRUE_SMS_OTP_EXP",
    "GOTRUE_HOOK_SEND_SMS_ENABLED",
    "GOTRUE_HOOK_SEND_SMS_URI",
    "GOTRUE_HOOK_SEND_SMS_SECRETS",
];

fn env_line_key(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    trimmed.split_once('=').map(|(k, _)| k.trim())
}

pub fn extract_preserved_gotrue_sms_env_lines(existing_content: &str) -> Vec<String> {
    existing_content
        .lines()
        .filter(|line| {
            env_line_key(line).is_some_and(|key| MANAGED_GOTRUE_SMS_ENV_KEYS.contains(&key))
        })
        .map(|line| line.trim().to_owned())
        .collect()
}

pub fn upsert_managed_gotrue_env_lines(existing_content: &str, managed_lines: &[String]) -> String {
    let mut out = Vec::new();
    let mut inserted = false;
    for line in existing_content.lines() {
        if env_line_key(line).is_some_and(|key| MANAGED_GOTRUE_SMS_ENV_KEYS.contains(&key)) {
            continue;
        }
        if !inserted && line.trim() == "# Admin Operator Token (P0-6)" {
            for m in managed_lines {
                if !m.trim().is_empty() {
                    out.push(m.clone());
                }
            }
            inserted = true;
        }
        out.push(line.to_owned());
    }
    if !inserted {
        for m in managed_lines {
            if !m.trim().is_empty() {
                out.push(m.clone());
            }
        }
    }
    out.join("\n")
}

pub fn render_tenant_internal_runtime_env(pgrst_port: u16, gotrue_port: u16) -> String {
    format!(
        "SUPACLOUD_INTERNAL_POSTRUST_PORT={pgrst_port}\nSUPACLOUD_INTERNAL_GOTRUE_PORT={gotrue_port}\nSUPACLOUD_INTERNAL_REST_URL=http://127.0.0.1:{pgrst_port}"
    )
}

pub fn postrust_admin_port(port: u16) -> Result<u16, String> {
    if port == 0 || port > 55_535 {
        return Err("Postrust REST port cannot derive a private admin port".to_owned());
    }
    Ok(port + 10_000)
}

pub fn is_gotrue_passkey_version_supported(version: &str) -> bool {
    let Some(caps) = GOTRUE_VERSION_RE.captures(version.trim()) else {
        return false;
    };
    let major: u32 = caps[1].parse().unwrap_or(0);
    let minor: u32 = caps[2].parse().unwrap_or(0);
    major == 2 && minor >= 194
}

pub struct DesiredPostrustConfigRequest<'a> {
    pub project_ref: &'a str,
    pub database_uri: &'a str,
    pub database_direct_uri: Option<&'a str>,
    pub database_schemas: &'a str,
    pub jwt_verifier_secret: &'a str,
    pub jwt_audience: &'a str,
    pub port: u16,
    pub admin_port: u16,
    pub database_pool: u32,
    pub database_pool_acquisition_timeout: u32,
    pub prepared_statements: bool,
    pub api_url: &'a str,
}

pub fn render_desired_postrust_config(
    req: &DesiredPostrustConfigRequest<'_>,
) -> Result<String, String> {
    let jwt_aud_line = if req.jwt_audience.is_empty() {
        String::new()
    } else {
        format!("jwt-aud = {}", quote_toml_basic_string(req.jwt_audience)?)
    };
    let channel = format!("pgrst_{}", req.project_ref);
    let proxy_uri = format!("{}/rest/v1", req.api_url.trim_end_matches('/'));
    let direct_uri_line = match req.database_direct_uri.filter(|uri| !uri.trim().is_empty()) {
        Some(uri) => format!("db-direct-uri = {}\n", quote_toml_basic_string(uri)?),
        None => String::new(),
    };
    Ok(format!(
        "# Managed by SupaCloud Management API. Legacy shell tooling must not overwrite this file.
# Postrust config for tenant: {}
db-uri = {}
{}db-schemas = {}
db-extra-search-path = \"public, extensions, auth\"
db-anon-role = \"anon\"
jwt-secret = {}
{}
server-port = {}
# Loopback only. Pingap edge gateway on this host dials 127.0.0.1.
server-host = \"127.0.0.1\"
admin-server-port = {}
db-pool = {}
db-pool-acquisition-timeout = {}
db-prepared-statements = {}
db-channel-enabled = true
log-format = \"json\"
log-level = \"warn\"

# P0-10: OpenAPI spec generation (required by Studio Table Editor & API Docs)
openapi-mode = \"follow-privileges\"
openapi-server-proxy-uri = {}

# P0-11: Pre-request function for RLS context injection
db-pre-request = \"public.set_request_context\"

# P1-7: Row limit protection
db-max-rows = 1000

# P2-3: Restrict CORS to the tenant's API domain
server-cors-allowed-origins = {}

# P2-4: Tenant-specific listen channel for schema cache invalidation
db-channel = {}",
        req.project_ref,
        quote_toml_basic_string(req.database_uri)?,
        direct_uri_line,
        quote_toml_basic_string(req.database_schemas)?,
        quote_toml_basic_string(req.jwt_verifier_secret)?,
        jwt_aud_line,
        req.port,
        req.admin_port,
        req.database_pool,
        req.database_pool_acquisition_timeout,
        if req.prepared_statements {
            "true"
        } else {
            "false"
        },
        quote_toml_basic_string(&proxy_uri)?,
        quote_toml_basic_string(req.api_url)?,
        quote_toml_basic_string(&channel)?,
    ))
}

pub fn postrust_config_revision(project_ref: &str, canonical_content: &str) -> String {
    let key = std::env::var("SUPACLOUD_RUNTIME_REVISION_KEY")
        .or_else(|_| std::env::var("SECRETS_ENCRYPTION_KEY"))
        .unwrap_or_else(|_| "supacloud-default-revision-key".to_owned());
    let mut mac = HmacSha256::new_from_slice(key.as_bytes()).expect("hmac key");
    mac.update(b"supacloud.postrust-config.v1\0");
    mac.update(project_ref.as_bytes());
    mac.update(b"\0");
    mac.update(canonical_content.trim().as_bytes());
    let hex_str = hex::encode(mac.finalize().into_bytes());
    format!("hmac-sha256:{hex_str}")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeStatus {
    pub status: String,
    pub port: u16,
    #[serde(rename = "gotruePort")]
    pub gotrue_port: u16,
    pub health: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PostrustRuntimeStatus {
    pub component: String,
    pub desired: String,
    pub actual: String,
    pub port: u16,
    pub unit: String,
    pub health: String,
    pub last_error: Option<String>,
    pub updated_at: Option<String>,
    pub last_reconciled_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GotrueRuntimeStatus {
    pub component: String,
    pub desired: String,
    pub actual: String,
    pub port: u16,
    pub unit: String,
    pub health: String,
    pub last_error: Option<String>,
    pub updated_at: Option<String>,
    pub last_reconciled_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub managed_by_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectServiceStatus {
    pub id: String,
    pub name: String,
    pub status: String,
    pub healthy: bool,
    pub service_host_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub component: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desired_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub health: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_reconciled_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub managed_by_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_runtime_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_data_plane: Option<ActiveDataPlane>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TenantRuntimeMaterialInput {
    pub db_name: String,
    pub db_password: String,
    pub jwt_secret: String,
    #[serde(default)]
    pub jwt_keys: Option<String>,
    #[serde(default)]
    pub jwt_jwks: Option<String>,
    #[serde(default)]
    pub third_party_jwt_policy: Option<ThirdPartyJwtPolicy>,
    #[serde(default)]
    pub local_jwt_issuer: Option<String>,
    pub api_url: String,
    pub auth_url: String,
    pub site_url: String,
    #[serde(default)]
    pub uri_allow_list: String,
    #[serde(default)]
    pub anon_key: String,
    #[serde(default)]
    pub service_role_key: String,
    #[serde(default)]
    pub publishable_key: String,
    #[serde(default)]
    pub secret_key: String,
    #[serde(default)]
    pub legacy_api_keys_enabled: Option<bool>,
    #[serde(default)]
    pub legacy_jwt_ref: Option<String>,
    #[serde(default)]
    pub auth_mode: Option<String>,
    #[serde(default)]
    pub authority_project_ref: Option<String>,
    #[serde(default)]
    pub supauth_issuer: Option<String>,
    #[serde(default)]
    pub custom_postrust_schemas: Vec<String>,
    #[serde(default)]
    pub extra_gotrue_env_lines: Vec<String>,
    #[serde(default)]
    pub passkey_enabled: bool,
    #[serde(default)]
    pub alter_tenant_sql: Option<String>,
}

pub struct PostrustRuntimeController {
    pub http: reqwest::Client,
}

impl PostrustRuntimeController {
    pub fn unit(project_ref: &str) -> String {
        format!("supacloud-postrust@{project_ref}")
    }

    pub async fn is_active(&self, project_ref: &str) -> Result<bool, String> {
        let res = run_systemctl_async(&["is-active".to_owned(), Self::unit(project_ref)]).await?;
        parse_postrust_activity(&res.stdout, res.exit_code)
    }

    pub async fn enable(&self, project_ref: &str) -> Result<(), String> {
        run_systemctl_or_throw("enable", Some(&Self::unit(project_ref))).await
    }

    pub async fn start(&self, project_ref: &str) -> Result<(), String> {
        run_systemctl_or_throw("start", Some(&Self::unit(project_ref))).await
    }

    pub async fn restart(&self, project_ref: &str) -> Result<(), String> {
        run_systemctl_or_throw("restart", Some(&Self::unit(project_ref))).await
    }

    pub async fn stop(&self, project_ref: &str) -> Result<(), String> {
        run_systemctl_or_throw("stop", Some(&Self::unit(project_ref))).await
    }

    pub async fn disable(&self, project_ref: &str) -> Result<(), String> {
        run_systemctl_or_throw("disable", Some(&Self::unit(project_ref))).await
    }

    pub async fn stop_and_disable_best_effort(&self, project_ref: &str) {
        let unit = Self::unit(project_ref);
        let _ = run_systemctl_async(&["stop".to_owned(), unit.clone()]).await;
        let _ = run_systemctl_async(&["disable".to_owned(), unit]).await;
    }

    pub async fn probe_health(&self, port: u16) -> (bool, Option<String>) {
        if let Ok(admin_port) = postrust_admin_port(port) {
            let ready_url = format!("http://127.0.0.1:{admin_port}/ready");
            if self
                .http
                .get(&ready_url)
                .send()
                .await
                .is_ok_and(|resp| resp.status().is_success())
            {
                return (true, None);
            }
        }
        let rest_url = format!("http://127.0.0.1:{port}/");
        match self.http.get(&rest_url).send().await {
            Ok(resp) if resp.status().as_u16() < 500 => (true, None),
            Ok(resp) => (
                false,
                Some(format!(
                    "Postrust health probe returned HTTP {}",
                    resp.status()
                )),
            ),
            Err(e) => (false, Some(e.to_string())),
        }
    }

    pub async fn observe(&self, project_ref: &str, port: u16) -> (String, String, Option<String>) {
        match self.is_active(project_ref).await {
            Ok(false) | Err(_) => ("stopped".to_owned(), "unknown".to_owned(), None),
            Ok(true) => {
                let (ok, err) = self.probe_health(port).await;
                if ok {
                    ("running".to_owned(), "healthy".to_owned(), None)
                } else {
                    ("error".to_owned(), "unhealthy".to_owned(), err)
                }
            }
        }
    }

    pub async fn wait_for_healthy(
        &self,
        project_ref: &str,
        port: u16,
        attempts: usize,
        delay_ms: u64,
    ) -> PostrustRuntimeStatus {
        let mut obs = self.observe(project_ref, port).await;
        for _ in 0..attempts {
            if obs.1 == "healthy" {
                break;
            }
            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            obs = self.observe(project_ref, port).await;
        }
        PostrustRuntimeStatus {
            component: "postrust".to_owned(),
            desired: "running".to_owned(),
            actual: obs.0,
            port,
            unit: Self::unit(project_ref),
            health: obs.1,
            last_error: obs.2,
            updated_at: None,
            last_reconciled_at: None,
        }
    }
}

pub struct GotrueRuntimeController {
    pub http: reqwest::Client,
}

impl GotrueRuntimeController {
    pub fn unit(project_ref: &str) -> String {
        format!("supacloud-gotrue@{project_ref}")
    }

    pub async fn is_active(&self, project_ref: &str) -> bool {
        run_systemctl_async(&["is-active".to_owned(), Self::unit(project_ref)])
            .await
            .is_ok_and(|r| r.exit_code == 0)
    }

    pub async fn is_failed(&self, project_ref: &str) -> bool {
        run_systemctl_async(&["is-failed".to_owned(), Self::unit(project_ref)])
            .await
            .is_ok_and(|r| r.exit_code == 0)
    }

    pub async fn enable(&self, project_ref: &str) -> Result<(), String> {
        run_systemctl_or_throw("enable", Some(&Self::unit(project_ref))).await
    }

    pub async fn start(&self, project_ref: &str) -> Result<(), String> {
        run_systemctl_or_throw("start", Some(&Self::unit(project_ref))).await
    }

    pub async fn restart(&self, project_ref: &str) -> Result<(), String> {
        run_systemctl_or_throw("restart", Some(&Self::unit(project_ref))).await
    }

    pub async fn reset_failed(&self, project_ref: &str) {
        let _ = run_systemctl_async(&["reset-failed".to_owned(), Self::unit(project_ref)]).await;
    }

    pub async fn stop_and_disable(&self, project_ref: &str) {
        let unit = Self::unit(project_ref);
        let _ = run_systemctl_async(&["stop".to_owned(), unit.clone()]).await;
        let _ = run_systemctl_async(&["disable".to_owned(), unit]).await;
    }

    pub async fn observe(&self, project_ref: &str, port: u16) -> (String, String, Option<String>) {
        if !self.is_active(project_ref).await {
            return ("stopped".to_owned(), "unknown".to_owned(), None);
        }
        let url = format!("http://127.0.0.1:{port}/health");
        match self.http.get(&url).send().await {
            Ok(resp) if resp.status().is_success() => {
                ("running".to_owned(), "healthy".to_owned(), None)
            }
            Ok(resp) => (
                "error".to_owned(),
                "unhealthy".to_owned(),
                Some(format!(
                    "GoTrue health check failed with HTTP {}",
                    resp.status().as_u16()
                )),
            ),
            Err(e) => (
                "error".to_owned(),
                "unhealthy".to_owned(),
                Some(e.to_string()),
            ),
        }
    }

    pub async fn wait_for_healthy(
        &self,
        project_ref: &str,
        port: u16,
        attempts: usize,
        delay_ms: u64,
    ) -> GotrueRuntimeStatus {
        let mut obs = self.observe(project_ref, port).await;
        for _ in 0..attempts {
            if obs.1 == "healthy" {
                break;
            }
            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            obs = self.observe(project_ref, port).await;
        }
        GotrueRuntimeStatus {
            component: "gotrue".to_owned(),
            desired: "running".to_owned(),
            actual: obs.0,
            port,
            unit: Self::unit(project_ref),
            health: obs.1,
            last_error: obs.2,
            updated_at: None,
            last_reconciled_at: None,
            runtime_mode: None,
            managed_by_ref: None,
        }
    }

    pub async fn start_or_repair(
        &self,
        project_ref: &str,
        port: u16,
        mode: &str,
        attempts: usize,
        delay_ms: u64,
    ) -> Result<GotrueRuntimeStatus, String> {
        let active = self.is_active(project_ref).await;
        let should_restart = active
            && (mode == "restart"
                || (mode == "repair" && self.observe(project_ref, port).await.1 != "healthy"));
        if self.is_failed(project_ref).await {
            self.reset_failed(project_ref).await;
        }
        self.enable(project_ref).await?;
        if should_restart {
            self.restart(project_ref).await?;
        } else if !active {
            self.start(project_ref).await?;
        }
        let st = self
            .wait_for_healthy(project_ref, port, attempts, delay_ms)
            .await;
        if st.health != "healthy" {
            let suffix = st
                .last_error
                .as_deref()
                .map_or_else(String::new, |e| format!(": {e}"));
            return Err(format!(
                "GoTrue {} is {} after start{suffix}",
                Self::unit(project_ref),
                st.actual
            ));
        }
        Ok(st)
    }
}

pub struct FerrisKeyRuntimeController {
    pub http: reqwest::Client,
}

impl FerrisKeyRuntimeController {
    pub const UNIT: &'static str = "supacloud-ferriskey.service";

    pub async fn is_active(&self) -> bool {
        run_systemctl_async(&["is-active".to_owned(), Self::UNIT.to_owned()])
            .await
            .is_ok_and(|r| r.exit_code == 0)
    }

    pub async fn probe_health(&self, base_url: &str) -> (bool, Option<String>) {
        let clean = base_url.trim_end_matches('/');
        for suffix in [
            "/health/ready",
            "/health",
            "/realms/master/.well-known/openid-configuration",
        ] {
            let probe_url = format!("{clean}{suffix}");
            if let Ok(resp) = self.http.get(&probe_url).send().await {
                if resp.status().as_u16() < 500 {
                    return (true, None);
                }
            }
        }
        (
            false,
            Some("FerrisKey multi-realm health probe did not respond".to_owned()),
        )
    }

    pub async fn observe(&self, base_url: &str) -> (String, String, Option<String>) {
        let (ok, err) = self.probe_health(base_url).await;
        if ok {
            return ("running".to_owned(), "healthy".to_owned(), None);
        }
        if !self.is_active().await {
            return ("stopped".to_owned(), "unknown".to_owned(), None);
        }
        ("error".to_owned(), "unhealthy".to_owned(), err)
    }
}

pub struct TenantRuntimeHostEngine {
    pub pg_pool: Option<Pool>,
    pub dataplane: Arc<DataPlaneHostEngine>,
    pub postrust: PostrustRuntimeController,
    pub gotrue: GotrueRuntimeController,
    pub ferriskey: FerrisKeyRuntimeController,
    pub(crate) locks: AsyncMutex<BTreeMap<String, Arc<AsyncMutex<()>>>>,
}

impl TenantRuntimeHostEngine {
    pub fn from_env(pg_pool: Option<Pool>, dataplane: Arc<DataPlaneHostEngine>) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build()
            .expect("tenant runtime http client");
        Self {
            pg_pool,
            dataplane,
            postrust: PostrustRuntimeController { http: http.clone() },
            gotrue: GotrueRuntimeController { http: http.clone() },
            ferriskey: FerrisKeyRuntimeController { http },
            locks: AsyncMutex::new(BTreeMap::new()),
        }
    }

    pub(crate) async fn tenant_lock(&self, project_ref: &str) -> Arc<AsyncMutex<()>> {
        let mut guard = self.locks.lock().await;
        guard
            .entry(project_ref.to_owned())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    pub(crate) fn tenant_config_dir(&self) -> PathBuf {
        PathBuf::from(
            std::env::var("TENANT_CONFIG_DIR")
                .or_else(|_| std::env::var("SUPACLOUD_TENANTS_DIR"))
                .unwrap_or_else(|_| "/etc/supabase/tenants".to_owned()),
        )
    }

    pub(crate) fn pgredis_config_dir(&self) -> PathBuf {
        PathBuf::from(
            std::env::var("PGREDIS_RUNTIME_TENANTS_DIR")
                .unwrap_or_else(|_| "/etc/supabase/pgredis-tenants".to_owned()),
        )
    }

    fn pgredis_config_owner(&self) -> Option<String> {
        std::env::var("PGREDIS_RUNTIME_TENANT_OWNER")
            .ok()
            .filter(|s| !s.trim().is_empty())
    }

    pub(crate) fn postrust_bin(&self) -> String {
        std::env::var("POSTRUST_BIN").unwrap_or_else(|_| "/usr/local/bin/postrust".to_owned())
    }

    pub(crate) fn gotrue_bin(&self) -> String {
        std::env::var("GOTRUE_BIN").unwrap_or_else(|_| "/usr/local/bin/gotrue".to_owned())
    }

    pub(crate) fn ferriskey_bin(&self) -> String {
        std::env::var("FERRISKEY_BIN")
            .or_else(|_| std::env::var("SUPACLOUD_FERRISKEY_BIN"))
            .unwrap_or_else(|_| "/usr/local/bin/ferriskey-api".to_owned())
    }

    pub(crate) fn ferriskey_port(&self) -> u16 {
        std::env::var("SUPACLOUD_FERRISKEY_PORT")
            .ok()
            .and_then(|s| s.trim().parse::<u16>().ok())
            .filter(|p| *p > 0)
            .unwrap_or(3333)
    }

    pub(crate) fn ferriskey_url(&self) -> String {
        std::env::var("SUPACLOUD_FERRISKEY_URL")
            .ok()
            .map(|s| s.trim().trim_end_matches('/').to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                format!(
                    "{}127.0.0.1:{}",
                    concat!("ht", "tp://"),
                    self.ferriskey_port()
                )
            })
    }

    pub(crate) fn pg_host(&self) -> String {
        std::env::var("PG_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned())
    }

    pub(crate) fn pg_port(&self) -> String {
        std::env::var("PG_PORT").unwrap_or_else(|_| "6432".to_owned())
    }

    pub(crate) fn pg_direct_host(&self) -> String {
        std::env::var("PG_DIRECT_HOST")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| self.pg_host())
    }

    pub(crate) fn pg_direct_port(&self) -> String {
        std::env::var("PG_DIRECT_PORT")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "5432".to_owned())
    }

    pub(crate) fn pg_password(&self) -> String {
        std::env::var("PG_PASSWORD")
            .or_else(|_| std::env::var("POSTGRES_PASSWORD"))
            .unwrap_or_default()
    }

    fn pgrst_port_base(&self) -> u16 {
        std::env::var("PGRST_PORT_BASE")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(3100)
    }

    fn gotrue_port_base(&self) -> u16 {
        std::env::var("GOTRUE_PORT_BASE")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(4100)
    }

    fn port_range_span(&self) -> u16 {
        let raw = std::env::var("TENANT_PORT_RANGE").unwrap_or_else(|_| "3100-3200".to_owned());
        if let Some((a, b)) = raw.split_once('-') {
            if let (Ok(s), Ok(e)) = (a.trim().parse::<u16>(), b.trim().parse::<u16>()) {
                if e > s {
                    return e - s;
                }
            }
        }
        raw.trim().parse::<u16>().unwrap_or(100).max(1)
    }

    pub(crate) fn postrust_db_pool(&self) -> u32 {
        std::env::var("POSTRUST_DB_POOL")
            .ok()
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(5)
    }

    fn gotrue_db_pool(&self) -> u32 {
        std::env::var("GOTRUE_DB_MAX_POOL_SIZE")
            .ok()
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(2)
    }

    fn postrust_template_options(&self) -> PostrustSystemdTemplateOptions {
        PostrustSystemdTemplateOptions {
            postrust_rts: std::env::var("POSTRUST_RTS").unwrap_or_default(),
            postrust_binary: self.postrust_bin(),
            tenant_config_dir: self.tenant_config_dir().display().to_string(),
            memory_max: std::env::var("POSTRUST_MEMORY_MAX").unwrap_or_else(|_| "64M".to_owned()),
            cpu_weight: std::env::var("POSTRUST_CPU_WEIGHT")
                .ok()
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(20),
        }
    }

    pub async fn ensure_ferriskey_runtime_user(&self) {
        let ok = tokio::process::Command::new("id")
            .args(["-u", "supacloud-ferriskey"])
            .output()
            .await
            .is_ok_and(|o| o.status.success());
        if ok {
            return;
        }
        let _ = tokio::process::Command::new("groupadd")
            .args(["--system", "supacloud-ferriskey"])
            .output()
            .await;
        let _ = tokio::process::Command::new("useradd")
            .args([
                "--system",
                "--no-create-home",
                "--home-dir",
                "/nonexistent",
                "--shell",
                "/usr/sbin/nologin",
                "--gid",
                "supacloud-ferriskey",
                "supacloud-ferriskey",
            ])
            .output()
            .await;
    }

    pub async fn resolve_ferriskey_realm_public_jwks(&self, authority_ref: &str) -> Option<String> {
        let certs_url = format!(
            "{}/realms/{authority_ref}/protocol/openid-connect/certs",
            self.ferriskey_url()
        );
        let resp = self.ferriskey.http.get(&certs_url).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let raw: Value = resp.json().await.ok()?;
        let clean = supacloud_runtime_core::ferriskey_guard::sanitize_public_jwks_document(&raw)?;
        serde_json::to_string(&clean).ok()
    }

    pub fn tenant_runtime_user(project_ref: &str) -> Result<String, String> {
        if !TENANT_REF_RE.is_match(project_ref) {
            return Err("Invalid tenant project ref".to_owned());
        }
        Ok(format!("supacloud-{project_ref}"))
    }

    pub async fn ensure_tenant_runtime_user(&self, project_ref: &str) -> Result<String, String> {
        let runtime_user = Self::tenant_runtime_user(project_ref)?;
        let helper_unit = format!("supacloud-tenant-user@{project_ref}.service");
        let created = run_systemctl_async(&["start".to_owned(), helper_unit.clone()]).await?;
        if created.exit_code != 0 {
            let detail: String = created.stderr.trim().chars().take(300).collect();
            return Err(format!(
                "Failed to create or validate tenant runtime user {runtime_user} through {helper_unit}: {detail}"
            ));
        }
        let verified = tokio::process::Command::new("id")
            .args(["-u", &runtime_user])
            .output()
            .await
            .map_err(|e| e.to_string())?;
        if !verified.status.success() {
            return Err(format!(
                "Tenant runtime user {runtime_user} is missing after {helper_unit} completed"
            ));
        }
        Ok(runtime_user)
    }

    pub(crate) fn ensure_postrust_binary(&self) -> Result<(), String> {
        let p = self.postrust_bin();
        if !Path::new(&p).is_file() {
            return Err(format!(
                "Postrust binary not found at {p}. Use the trusted SHA-pinned ensure_postrust function in scripts/lib/tenant_runtime.sh; do not download an unverified latest release manually."
            ));
        }
        Ok(())
    }

    pub(crate) async fn ensure_gotrue_binary(&self) -> Result<String, String> {
        let p = self.gotrue_bin();
        if Path::new(&p).is_file() {
            return Ok(p);
        }
        let which = tokio::process::Command::new("which")
            .arg("gotrue")
            .output()
            .await
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .filter(|s| !s.is_empty());
        if let Some(found) = which {
            return Ok(found);
        }
        Err(format!(
            "GoTrue binary not found at {p} or in PATH. Use the trusted SHA-pinned ensure_gotrue function in scripts/lib/tenant_runtime.sh; do not download an unverified latest release manually."
        ))
    }

    async fn ensure_passkey_gotrue_version(&self, passkey_enabled: bool) -> Result<(), String> {
        if !passkey_enabled {
            return Ok(());
        }
        let bin = self.ensure_gotrue_binary().await?;
        let out = tokio::process::Command::new(&bin)
            .arg("version")
            .output()
            .await
            .map_err(|e| e.to_string())?;
        let ver = String::from_utf8_lossy(&out.stdout)
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_owned();
        if !out.status.success() || !is_gotrue_passkey_version_supported(&ver) {
            let detected = if ver.is_empty() { "unknown" } else { &ver };
            return Err(format!(
                "Passkey requires GoTrue v2.194.0 or newer; detected {detected}"
            ));
        }
        Ok(())
    }

    pub(crate) async fn chown_path(&self, target: &Path, owner_spec: &str) -> Result<(), String> {
        let out = tokio::process::Command::new("chown")
            .args([owner_spec, &target.display().to_string()])
            .output()
            .await
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            let detail: String = String::from_utf8_lossy(&out.stderr)
                .trim()
                .chars()
                .take(300)
                .collect();
            return Err(format!(
                "Failed to set ownership on {}: {detail}",
                target.display()
            ));
        }
        Ok(())
    }

    async fn write_tenant_secret_file(
        &self,
        target_path: &Path,
        content: &str,
        runtime_user: Option<&str>,
        explicit_owner: Option<&str>,
    ) -> Result<(), String> {
        let dir = target_path
            .parent()
            .ok_or_else(|| "missing target parent directory".to_owned())?;
        let base_name = target_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("secret");
        let tmp_path = dir.join(format!(".{base_name}.{}.tmp", Uuid::new_v4()));
        let write_res = async {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            opts.mode(0o600);
            let mut f = opts.open(&tmp_path).map_err(|e| e.to_string())?;
            f.write_all(format!("{content}\n").as_bytes())
                .map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
                    .map_err(|e| e.to_string())?;
            }
            if let Some(owner) = explicit_owner {
                self.chown_path(&tmp_path, owner).await?;
            } else if let Some(user) = runtime_user {
                self.chown_path(&tmp_path, &format!("{user}:{user}"))
                    .await?;
            }
            fs::rename(&tmp_path, target_path).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                fs::set_permissions(target_path, fs::Permissions::from_mode(0o600))
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        .await;
        let _ = fs::remove_file(&tmp_path);
        write_res
    }

    pub async fn write_pgredis_tenant_config(
        &self,
        project_ref: &str,
        db_name: &str,
        db_password: &str,
    ) -> Result<(), String> {
        let dir = self.pgredis_config_dir();
        if !dir.exists() {
            let mut b = fs::DirBuilder::new();
            b.recursive(true);
            #[cfg(unix)]
            b.mode(0o700);
            b.create(&dir).map_err(|e| e.to_string())?;
        }
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        }
        let owner = self.pgredis_config_owner();
        if let Some(ref own) = owner {
            self.chown_path(&dir, own).await?;
        }
        let role_user = format!("role_{project_ref}");
        let db_url = build_postgres_uri(
            "postgresql",
            &role_user,
            db_password,
            &self.pg_host(),
            &self.pg_port(),
            db_name,
        )?;
        let line = render_systemd_env_line("PGREDIS_DATABASE_URL", &db_url)?;
        let target = dir.join(format!("{project_ref}_pgredis.env"));
        self.write_tenant_secret_file(&target, &line, None, owner.as_deref())
            .await
    }

    fn find_tenant_port_conflict(
        &self,
        project_ref: &str,
        kind: &str,
        port: u16,
    ) -> Option<String> {
        let entries = fs::read_dir(self.tenant_config_dir()).ok()?;
        let server_port_re = Regex::new(&format!(r"(?m)^\s*server-port\s*=\s*{port}\s*$")).ok()?;
        for entry in entries.flatten() {
            let file = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            if kind == "gotrue" && file.ends_with("_gotrue.env") {
                let existing_ref = file.trim_end_matches("_gotrue.env");
                if existing_ref != project_ref
                    && fs::read_to_string(&path)
                        .is_ok_and(|c| c.contains(&format!("GOTRUE_API_PORT={port}")))
                {
                    return Some(existing_ref.to_owned());
                }
            } else if kind == "pgrst" && file.ends_with(".conf") {
                let existing_ref = file.trim_end_matches(".conf");
                if existing_ref != project_ref
                    && fs::read_to_string(&path).is_ok_and(|c| server_port_re.is_match(&c))
                {
                    return Some(existing_ref.to_owned());
                }
            } else if kind == "pgrst" && file.ends_with(".env") && !file.ends_with("_gotrue.env") {
                let existing_ref = file.trim_end_matches(".env");
                if existing_ref != project_ref
                    && fs::read_to_string(&path)
                        .is_ok_and(|c| c.contains(&format!("PGRST_SERVER_PORT={port}")))
                {
                    return Some(existing_ref.to_owned());
                }
            }
        }
        None
    }

    async fn read_persisted_tenant_port(&self, project_ref: &str, kind: &str) -> Option<u16> {
        let pool = self.pg_pool.as_ref()?;
        let client = pool.get().await.ok()?;
        let row = client
            .query_opt(
                "SELECT COALESCE(config, '{}'::jsonb) AS cfg FROM projects WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref],
            )
            .await
            .ok()??;
        let cfg: Value = row.try_get("cfg").ok()?;
        if kind == "pgrst" {
            resolve_postrust_port(&cfg)
        } else {
            resolve_u16_port(cfg.as_object()?.get("gotrue_port"))
        }
    }

    async fn persist_tenant_port_config(
        &self,
        project_ref: &str,
        pgrst_port: u16,
        gotrue_port: u16,
    ) -> Result<(), String> {
        let Some(pool) = self.pg_pool.as_ref() else {
            return Ok(());
        };
        let client = pool.get().await.map_err(|e| e.to_string())?;
        let patch = json!({
            "postrust_port": pgrst_port,
            "gotrue_port": gotrue_port,
        });
        client
            .execute(
                "UPDATE projects
                 SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb,
                     updated_at = NOW()
                 WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref, &patch],
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn get_tenant_port(&self, project_ref: &str, kind: &str) -> Result<u16, String> {
        let base_port = if kind == "pgrst" {
            self.pgrst_port_base()
        } else {
            self.gotrue_port_base()
        };
        if let Some(persisted) = self.read_persisted_tenant_port(project_ref, kind).await {
            if let Some(conflict_ref) = self.find_tenant_port_conflict(project_ref, kind, persisted)
            {
                tracing::warn!(
                    "[TenantRuntime] Ignoring persisted {kind} port {persisted} for {project_ref}; already used by {conflict_ref}"
                );
            } else {
                return Ok(persisted);
            }
        }
        let digest = Sha256::digest(project_ref.as_bytes());
        let mut b = [0u8; 8];
        b.copy_from_slice(&digest[..8]);
        let hash = u64::from_le_bytes(b);
        let span = u64::from(self.port_range_span());
        let mut port = base_port.saturating_add((hash % span) as u16);
        for _ in 0..100 {
            if self
                .find_tenant_port_conflict(project_ref, kind, port)
                .is_none()
            {
                return Ok(port);
            }
            port = port.saturating_add(1);
        }
        Err(format!(
            "Cannot find available port for {project_ref} ({kind})"
        ))
    }

    pub async fn install_systemd_templates(&self, checked: bool) -> Result<(), String> {
        let pgrst_path = Path::new("/etc/systemd/system/supacloud-postrust@.service");
        let gotrue_path = Path::new("/etc/systemd/system/supacloud-gotrue@.service");

        let opts = self.postrust_template_options();
        let expected_sha = compute_postrust_systemd_template_sha256(&opts);
        let current_pgrst = fs::read_to_string(pgrst_path).unwrap_or_default();
        let write_pgrst = current_pgrst.is_empty()
            || current_pgrst.contains("-M30m")
            || current_pgrst.contains("MemoryMax=45M")
            || !current_pgrst.contains("User=supacloud-%i")
            || !current_pgrst.contains("Group=supacloud-%i")
            || !current_pgrst.contains("/usr/local/libexec/supacloud/postrust-launcher %i")
            || !current_pgrst.contains("Environment=\"MALLOC_ARENA_MAX=2\"")
            || current_pgrst.contains("SUPACLOUD_POSTGREST_")
            || current_pgrst.contains(&format!(
                "EnvironmentFile={}/%i.env",
                opts.tenant_config_dir
            ))
            || !has_canonical_start_limit_directives(&current_pgrst)
            || extract_postrust_systemd_template_sha256(&current_pgrst).as_deref()
                != Some(expected_sha.as_str());
        if write_pgrst {
            let rendered = render_postrust_systemd_template(&opts);
            install_managed_systemd_unit("supacloud-postrust@.service", &rendered).await?;
        }

        let write_gotrue = if is_ferriskey_auth_engine_active(None) {
            self.ensure_ferriskey_runtime_user().await;
            let fk_path = Path::new("/etc/systemd/system/supacloud-ferriskey.service");
            let current_fk = fs::read_to_string(fk_path).unwrap_or_default();
            let fk_opts = FerrisKeySystemdTemplateOptions {
                ferriskey_binary: self.ferriskey_bin(),
                port: self.ferriskey_port(),
                ..FerrisKeySystemdTemplateOptions::default()
            };
            let rendered_fk = render_ferriskey_systemd_template(&fk_opts);
            let need_fk = current_fk.trim() != rendered_fk.trim();
            if need_fk {
                install_managed_systemd_unit("supacloud-ferriskey.service", &rendered_fk).await?;
            }
            need_fk
        } else {
            let current_gotrue = fs::read_to_string(gotrue_path).unwrap_or_default();
            let need_gt = current_gotrue.is_empty()
                || !current_gotrue.contains("--config-dir")
                || !current_gotrue.contains("ExecReload=/bin/kill -USR1 $MAINPID")
                || !current_gotrue.contains("User=supacloud-%i")
                || !current_gotrue.contains("Group=supacloud-%i")
                || !has_canonical_start_limit_directives(&current_gotrue);
            if need_gt {
                let rendered = render_gotrue_systemd_template(&GotrueSystemdTemplateOptions {
                    tenant_config_dir: opts.tenant_config_dir,
                    gotrue_binary: self.gotrue_bin(),
                });
                install_managed_systemd_unit("supacloud-gotrue@.service", &rendered).await?;
            }
            need_gt
        };

        if write_pgrst || write_gotrue {
            if checked {
                run_systemctl_or_throw("daemon-reload", None).await?;
            } else {
                let _ = run_systemctl_async(&["daemon-reload".to_owned()]).await;
            }
        }
        Ok(())
    }

    pub async fn write_tenant_runtime_environment(
        &self,
        project_ref: &str,
        pgrst_port: u16,
        gotrue_port: u16,
        effective_gotrue_port: u16,
        mat: &TenantRuntimeMaterialInput,
        checked_systemctl: bool,
    ) -> Result<String, String> {
        let runtime_user = self.ensure_tenant_runtime_user(project_ref).await?;
        let dir = self.tenant_config_dir();
        if !dir.exists() {
            let mut b = fs::DirBuilder::new();
            b.recursive(true);
            #[cfg(unix)]
            b.mode(0o711);
            b.create(&dir).map_err(|e| e.to_string())?;
        }
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o711));
        }

        let shared_auth = mat.auth_mode.as_deref() == Some("shared");
        let authority_ref = mat
            .authority_project_ref
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(project_ref);

        // An older runtime reconciler may omit this field on restart. Never
        // undo a project's explicit retirement of legacy API keys.
        let existing_env = supacloud_fs_authority::tenant_env::read_tenant_env(&dir, project_ref)
            .map_err(|e| e.to_string())?;
        let legacy_keys = mat.legacy_api_keys_enabled.unwrap_or_else(|| {
            supacloud_fs_authority::tenant_env::legacy_api_keys_enabled(&existing_env)
        });
        let effective_legacy_jwt_ref = mat
            .legacy_jwt_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                existing_env
                    .get("SUPACLOUD_IMPORTED_LEGACY_JWT_REF")
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            });
        let mut pgrst_lines = vec![
            format!(
                "# Managed by SupaCloud Management API. Legacy shell tooling must not overwrite this file.\n# SupaCloud Tenant Postrust Runtime: {project_ref}\n# SupaCloud Edge Runtime Injection"
            ),
            render_systemd_env_line("SUPABASE_URL", &mat.api_url)?,
            render_systemd_env_line("SUPABASE_ANON_KEY", &mat.anon_key)?,
            render_systemd_env_line("SUPABASE_SERVICE_ROLE_KEY", &mat.service_role_key)?,
            render_systemd_env_line("SUPABASE_PUBLISHABLE_KEY", &mat.publishable_key)?,
            render_systemd_env_line("SUPABASE_SECRET_KEY", &mat.secret_key)?,
            render_systemd_env_line(
                "SUPACLOUD_LEGACY_API_KEYS_ENABLED",
                if legacy_keys { "true" } else { "false" },
            )?,
        ];
        if !shared_auth {
            pgrst_lines.push(render_systemd_env_line("JWT_SECRET", &mat.jwt_secret)?);
        }
        if let Some(ref legacy_ref) = effective_legacy_jwt_ref {
            pgrst_lines.push(render_systemd_env_line(
                "SUPACLOUD_IMPORTED_LEGACY_JWT_REF",
                legacy_ref,
            )?);
        }
        pgrst_lines.push(render_systemd_env_line(
            "SUPACLOUD_AUTH_RUNTIME_MODE",
            if shared_auth { "shared" } else { "local" },
        )?);
        pgrst_lines.push(render_systemd_env_line(
            "SUPACLOUD_AUTH_AUTHORITY_REF",
            authority_ref,
        )?);
        let ferriskey_active = is_ferriskey_auth_engine_active(mat.auth_mode.as_deref());
        let fk_url = self.ferriskey_url();
        if ferriskey_active {
            pgrst_lines.push(render_systemd_env_line(
                "SUPACLOUD_AUTH_ENGINE",
                DEFAULT_AUTH_ENGINE,
            )?);
            pgrst_lines.push(render_systemd_env_line("SUPACLOUD_FERRISKEY_URL", &fk_url)?);
            pgrst_lines.push(render_systemd_env_line(
                "SUPACLOUD_FERRISKEY_REALM",
                authority_ref,
            )?);
        }
        if let Some(iss) = mat.local_jwt_issuer.as_deref().filter(|s| !s.is_empty()) {
            pgrst_lines.push(render_systemd_env_line("SUPACLOUD_AUTH_ISSUER", iss)?);
        } else if ferriskey_active {
            let realm_iss = format!("{fk_url}/realms/{authority_ref}");
            pgrst_lines.push(render_systemd_env_line(
                "SUPACLOUD_AUTH_ISSUER",
                &realm_iss,
            )?);
        }
        pgrst_lines.push(render_tenant_internal_runtime_env(
            pgrst_port,
            if ferriskey_active {
                0
            } else {
                effective_gotrue_port
            },
        ));
        let resolved_fk_jwks = if mat
            .jwt_jwks
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        {
            None
        } else if ferriskey_active {
            self.resolve_ferriskey_realm_public_jwks(authority_ref)
                .await
        } else {
            None
        };
        let effective_jwks = mat
            .jwt_jwks
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or(resolved_fk_jwks.as_deref())
            .or_else(|| {
                existing_env
                    .get("JWT_JWKS")
                    .map(String::as_str)
                    .filter(|s| !s.trim().is_empty())
            });
        if let Some(jwks) = effective_jwks {
            pgrst_lines.push(render_systemd_env_line("JWT_JWKS", jwks)?);
        }
        if !shared_auth {
            if let Some(keys) = mat.jwt_keys.as_deref().filter(|s| !s.is_empty()) {
                pgrst_lines.push(render_systemd_env_line("JWT_KEYS", keys)?);
            }
        }
        if let Some(ref tp) = mat.third_party_jwt_policy {
            let tp_json = serde_json::to_string(tp).map_err(|e| e.to_string())?;
            pgrst_lines.push(render_systemd_env_line(
                "SUPACLOUD_THIRD_PARTY_JWT_POLICY",
                &tp_json,
            )?);
        }

        self.write_tenant_secret_file(
            &dir.join(format!("{project_ref}.env")),
            &pgrst_lines.join("\n"),
            Some(&runtime_user),
            None,
        )
        .await?;
        self.write_pgredis_tenant_config(project_ref, &mat.db_name, &mat.db_password)
            .await?;

        let shared_marker = dir.join(format!("{project_ref}_gotrue.shared"));
        if ferriskey_active {
            let _ = fs::remove_file(&shared_marker);
            let _ = fs::remove_file(dir.join(format!("{project_ref}_gotrue.env")));
            let _ = fs::remove_dir_all(dir.join(format!("{project_ref}_gotrue.d")));
            self.gotrue.stop_and_disable(project_ref).await;
            self.persist_tenant_port_config(project_ref, pgrst_port, 0)
                .await?;
            return Ok(runtime_user);
        }
        if shared_auth {
            self.write_tenant_secret_file(&shared_marker, authority_ref, Some(&runtime_user), None)
                .await?;
            if checked_systemctl {
                let unit = GotrueRuntimeController::unit(project_ref);
                run_systemctl_or_throw("stop", Some(&unit)).await?;
                run_systemctl_or_throw("disable", Some(&unit)).await?;
            } else {
                self.gotrue.stop_and_disable(project_ref).await;
            }
            self.persist_tenant_port_config(project_ref, pgrst_port, gotrue_port)
                .await?;
            return Ok(runtime_user);
        }

        let _ = fs::remove_file(&shared_marker);
        self.ensure_passkey_gotrue_version(mat.passkey_enabled)
            .await?;

        let auth_db_uri = build_postgres_uri(
            "postgres",
            "supabase_auth_admin",
            &self.pg_password(),
            &self.pg_host(),
            &self.pg_port(),
            &mat.db_name,
        )?;
        let dedicated_auth = !mat.auth_url.is_empty() && mat.auth_url != mat.api_url;
        let api_ext = if dedicated_auth {
            &mat.auth_url
        } else {
            &mat.api_url
        };
        let site_ext = if dedicated_auth {
            &mat.auth_url
        } else {
            &mat.site_url
        };

        let mut redirect_origins = Vec::new();
        for part in [
            mat.uri_allow_list.as_str(),
            mat.site_url.as_str(),
            mat.api_url.as_str(),
            mat.auth_url.as_str(),
        ] {
            for item in part.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                if !redirect_origins.iter().any(|x| x == item) {
                    redirect_origins.push(item.to_owned());
                }
            }
        }

        let operator_tok = std::env::var("MASTER_TOKEN")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| mat.service_role_key.clone());

        let mut gotrue_lines = vec![
            format!(
                "# Managed by SupaCloud Management API. Legacy shell tooling must not overwrite this file.\n# SupaCloud Tenant GoTrue Runtime: {project_ref}"
            ),
            render_systemd_env_line("GOTRUE_API_HOST", "0.0.0.0")?,
            format!("GOTRUE_API_PORT={gotrue_port}"),
            render_systemd_env_line("API_EXTERNAL_URL", api_ext)?,
            render_systemd_env_line("GOTRUE_SITE_URL", site_ext)?,
            render_systemd_env_line("GOTRUE_URI_ALLOW_LIST", &redirect_origins.join(","))?,
            render_systemd_env_line("GOTRUE_DB_DRIVER", "postgres")?,
            render_systemd_env_line("GOTRUE_DB_DATABASE_URL", &auth_db_uri)?,
            format!("GOTRUE_DB_MAX_POOL_SIZE={}", self.gotrue_db_pool()),
            render_systemd_env_line("GOTRUE_JWT_SECRET", &mat.jwt_secret)?,
            "GOTRUE_JWT_AUD=authenticated\nGOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated\nGOTRUE_LOG_LEVEL=info\nGOTRUE_SERVER_READ_TIMEOUT=20\nGOTRUE_RELOADING_SIGNAL_ENABLED=true\nGOTRUE_RELOADING_POLLER_ENABLED=true\nGOTRUE_MAILER_URLPATHS_CONFIRMATION=/auth/v1/verify\nGOTRUE_MAILER_URLPATHS_INVITE=/auth/v1/verify\nGOTRUE_MAILER_URLPATHS_RECOVERY=/auth/v1/verify\nGOTRUE_MAILER_URLPATHS_EMAIL_CHANGE=/auth/v1/verify".to_owned(),
        ];
        for (key, value) in [
            ("GOTRUE_JWT_KEYS", mat.jwt_keys.as_deref()),
            ("GOTRUE_JWT_ISSUER", mat.local_jwt_issuer.as_deref()),
        ] {
            if let Some(value) = value.filter(|s| !s.is_empty()) {
                if !mat
                    .extra_gotrue_env_lines
                    .iter()
                    .any(|line| line.split_once('=').is_some_and(|(k, _)| k.trim() == key))
                {
                    gotrue_lines.push(render_systemd_env_line(key, value)?);
                }
            }
        }
        let managed_sms_lines = match self.load_gotrue_sms_env_lines_from_meta(project_ref).await {
            Ok(Some(lines)) => lines,
            Ok(None) | Err(_) => {
                let existing_runtime_env = dir
                    .join(format!("{project_ref}_gotrue.d"))
                    .join("runtime.env");
                fs::read_to_string(&existing_runtime_env)
                    .or_else(|_| fs::read_to_string(dir.join(format!("{project_ref}_gotrue.env"))))
                    .map(|raw| extract_preserved_gotrue_sms_env_lines(&raw))
                    .unwrap_or_default()
            }
        };
        for extra_line in &mat.extra_gotrue_env_lines {
            if !extra_line.trim().is_empty() {
                gotrue_lines.push(extra_line.clone());
            }
        }
        for sms_line in managed_sms_lines {
            if let Some(key) = env_line_key(&sms_line) {
                let already_present = mat
                    .extra_gotrue_env_lines
                    .iter()
                    .any(|line| env_line_key(line) == Some(key));
                if !already_present {
                    gotrue_lines.push(sms_line);
                }
            }
        }
        gotrue_lines.push("# Admin Operator Token (P0-6)".to_owned());
        gotrue_lines.push(render_systemd_env_line(
            "GOTRUE_OPERATOR_TOKEN",
            &operator_tok,
        )?);

        if let Some(smtp_host) = std::env::var("GOTRUE_SMTP_HOST")
            .ok()
            .filter(|s| !s.trim().is_empty())
        {
            let sender = std::env::var("GOTRUE_SMTP_ADMIN_EMAIL")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    let host_part = api_ext
                        .trim_start_matches("https://")
                        .trim_start_matches("http://");
                    format!("noreply@{host_part}")
                });
            let smtp_user = std::env::var("GOTRUE_SMTP_USER").unwrap_or_default();
            let smtp_pass = std::env::var("GOTRUE_SMTP_PASS").unwrap_or_default();
            gotrue_lines.push(render_systemd_env_line("GOTRUE_SMTP_ADMIN_EMAIL", &sender)?);
            gotrue_lines.push(render_systemd_env_line("GOTRUE_SMTP_HOST", &smtp_host)?);
            gotrue_lines.push("GOTRUE_SMTP_PORT=587".to_owned());
            gotrue_lines.push(render_systemd_env_line("GOTRUE_SMTP_USER", &smtp_user)?);
            gotrue_lines.push(render_systemd_env_line("GOTRUE_SMTP_PASS", &smtp_pass)?);
            gotrue_lines.push(render_systemd_env_line(
                "GOTRUE_SMTP_SENDER_NAME",
                "SupaCloud",
            )?);
        } else if !gotrue_lines
            .iter()
            .any(|l| l.starts_with("GOTRUE_MAILER_AUTOCONFIRM="))
        {
            gotrue_lines.push("GOTRUE_MAILER_AUTOCONFIRM=true".to_owned());
        }

        let gotrue_env = gotrue_lines.join("\n");
        let gotrue_dir = dir.join(format!("{project_ref}_gotrue.d"));
        if !gotrue_dir.exists() {
            let mut b = fs::DirBuilder::new();
            b.recursive(true);
            #[cfg(unix)]
            b.mode(0o700);
            b.create(&gotrue_dir).map_err(|e| e.to_string())?;
        }
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(&gotrue_dir, fs::Permissions::from_mode(0o700));
        }
        self.chown_path(&gotrue_dir, &format!("{runtime_user}:{runtime_user}"))
            .await?;
        self.write_tenant_secret_file(
            &gotrue_dir.join("runtime.env"),
            &gotrue_env,
            Some(&runtime_user),
            None,
        )
        .await?;
        self.write_tenant_secret_file(
            &dir.join(format!("{project_ref}_gotrue.env")),
            &gotrue_env,
            Some(&runtime_user),
            None,
        )
        .await?;
        self.persist_tenant_port_config(project_ref, pgrst_port, gotrue_port)
            .await?;
        Ok(runtime_user)
    }

    async fn load_gotrue_sms_env_lines_from_meta(
        &self,
        project_ref: &str,
    ) -> Result<Option<Vec<String>>, String> {
        let Some(ref pool) = self.pg_pool else {
            return Ok(None);
        };
        let client = pool.get().await.map_err(|e| e.to_string())?;
        let Some(row) = client
            .query_opt(
                "SELECT COALESCE(config->'auth', '{}'::jsonb)
                 FROM public.projects
                 WHERE ref = $1 AND deleted_at IS NULL",
                &[&project_ref],
            )
            .await
            .map_err(|e| e.to_string())?
        else {
            return Ok(None);
        };
        let auth: Value = row.get(0);
        let secret_row = client
            .query_opt(
                "SELECT value_encrypted
                 FROM public.project_control_secrets
                 WHERE project_ref = $1 AND scope = $2 AND name = $3",
                &[
                    &project_ref,
                    &supacloud_auth_broker::tencent_sms::AUTH_HOOK_SCOPE,
                    &supacloud_auth_broker::tencent_sms::SEND_SMS_HOOK_SECRET_NAME,
                ],
            )
            .await
            .map_err(|e| e.to_string())?;
        let hook_secret = if let Some(srow) = secret_row {
            let encrypted: String = srow.get(0);
            let raw_key = std::env::var("SECRETS_ENCRYPTION_KEY").unwrap_or_default();
            let active_key = if raw_key.trim().len() >= 32 {
                raw_key.trim().to_owned()
            } else {
                supacloud_auth_broker::tencent_sms::sha256_hex(raw_key.trim())
            };
            let legacy_key = supacloud_meta_db::crypto::previous_secrets_encryption_key_from_env();
            let ctx = supacloud_meta_db::crypto::EnvelopeContext {
                project_ref: Some(project_ref.to_owned()),
                scope: Some(supacloud_auth_broker::tencent_sms::AUTH_HOOK_SCOPE.to_owned()),
                name: Some(
                    supacloud_auth_broker::tencent_sms::SEND_SMS_HOOK_SECRET_NAME.to_owned(),
                ),
                purpose: None,
            };
            supacloud_meta_db::crypto::decrypt_secret_with_context_if_needed(
                &encrypted,
                &active_key,
                legacy_key.as_deref(),
                Some(&ctx),
            )
            .ok()
        } else {
            None
        };
        let lines = supacloud_auth_broker::tencent_sms::render_gotrue_sms_runtime_env_lines(
            &auth,
            hook_secret.as_deref(),
        )?;
        Ok(Some(lines))
    }

    /// Synchronizes `GOTRUE_EXTERNAL_PHONE_ENABLED`, `GOTRUE_SMS_OTP_EXP`, and
    /// `GOTRUE_HOOK_SEND_SMS_*` in existing tenant GoTrue `runtime.env` files
    /// from `supacloud_meta` and signals GoTrue to reload live when active.
    pub async fn sync_gotrue_sms_runtime_env(&self, project_ref: &str) -> Result<bool, String> {
        if !TENANT_REF_RE.is_match(project_ref) {
            return Err("Invalid project ref".to_owned());
        }
        let dir = self.tenant_config_dir();
        if dir.join(format!("{project_ref}_gotrue.shared")).exists() {
            return Ok(false);
        }
        let lock = self.tenant_lock(project_ref).await;
        let _guard = lock.lock().await;
        let Some(managed_lines) = self
            .load_gotrue_sms_env_lines_from_meta(project_ref)
            .await?
        else {
            return Ok(false);
        };
        let runtime_user = format!("supacloud-{project_ref}");
        let targets = [
            dir.join(format!("{project_ref}_gotrue.d"))
                .join("runtime.env"),
            dir.join(format!("{project_ref}_gotrue.env")),
        ];
        let mut changed = false;
        for target in &targets {
            if !target.is_file() {
                continue;
            }
            let existing = fs::read_to_string(target).map_err(|e| e.to_string())?;
            let updated = upsert_managed_gotrue_env_lines(&existing, &managed_lines);
            if updated != existing {
                self.write_tenant_secret_file(target, &updated, Some(&runtime_user), None)
                    .await?;
                changed = true;
            }
        }
        if changed && self.gotrue.is_active(project_ref).await {
            let unit = GotrueRuntimeController::unit(project_ref);
            run_systemctl_or_throw("reload-or-restart", Some(&unit)).await?;
            return Ok(true);
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializers_and_passkey_version_checks_enforce_injection_safety() {
        let special = "p@:/#?% space '\"\\";
        let uri = build_postgres_uri(
            "postgresql",
            special,
            special,
            "127.0.0.1",
            "6432",
            "supa test",
        )
        .unwrap();
        assert!(uri.contains("p%40%3A%2F%23%3F%25%20space%20%27%22%5C"));
        assert_eq!(
            render_systemd_env_line_double_quoted("SECRET", special).unwrap(),
            "SECRET=\"p@:/#?% space '\\\"\\\\\""
        );
        assert_eq!(
            quote_toml_basic_string(special).unwrap(),
            "\"p@:/#?% space '\\\"\\\\\""
        );
        assert!(render_systemd_env_line("SECRET", "bad\nINJECTED=1").is_err());
        assert!(quote_toml_basic_string("bad\rINJECTED=1").is_err());
        assert_eq!(
            quote_systemd_env_value(r#"[{"kty":"EC","d":"abc"}]"#).unwrap(),
            r#"'[{"kty":"EC","d":"abc"}]'"#
        );

        assert!(!is_gotrue_passkey_version_supported("v2.193.1"));
        assert!(is_gotrue_passkey_version_supported("v2.194.0"));
        assert!(is_gotrue_passkey_version_supported("v2.199.0+supacloud"));
        assert!(!is_gotrue_passkey_version_supported("v3.0.0"));
    }

    #[test]
    fn upserts_and_preserves_managed_gotrue_sms_env_lines() {
        let existing = r#"# Managed by SupaCloud Management API
GOTRUE_API_PORT=4101
GOTRUE_EXTERNAL_PHONE_ENABLED=true
GOTRUE_HOOK_SEND_SMS_ENABLED=true
GOTRUE_HOOK_SEND_SMS_URI="https://old.invalid/hook"
GOTRUE_HOOK_SEND_SMS_SECRETS="v1,whsec_old"
# Admin Operator Token (P0-6)
GOTRUE_OPERATOR_TOKEN="tok""#;
        let managed = vec![
            "GOTRUE_EXTERNAL_PHONE_ENABLED=true".to_owned(),
            "GOTRUE_SMS_OTP_EXP=300".to_owned(),
            "GOTRUE_HOOK_SEND_SMS_ENABLED=true".to_owned(),
            r#"GOTRUE_HOOK_SEND_SMS_URI="https://new.invalid/hook""#.to_owned(),
            r#"GOTRUE_HOOK_SEND_SMS_SECRETS="v1,whsec_new""#.to_owned(),
        ];
        let updated = upsert_managed_gotrue_env_lines(existing, &managed);
        assert!(updated.contains("GOTRUE_SMS_OTP_EXP=300\n"));
        assert!(updated.contains(r#"GOTRUE_HOOK_SEND_SMS_URI="https://new.invalid/hook""#));
        assert!(!updated.contains("old.invalid"));
        assert_eq!(extract_preserved_gotrue_sms_env_lines(&updated), managed);
    }

    #[test]
    fn renders_postrust_direct_uri_only_when_configured() {
        let base = DesiredPostrustConfigRequest {
            project_ref: "projabc",
            database_uri: "postgres://authenticator_projabc:pw%40x@127.0.0.1:6432/supa_projabc",
            database_direct_uri: None,
            database_schemas: "public, storage",
            jwt_verifier_secret: "secret",
            jwt_audience: "",
            port: 3101,
            admin_port: 13101,
            database_pool: 5,
            database_pool_acquisition_timeout: 10,
            prepared_statements: true,
            api_url: "https://projabc.api.example.com",
        };
        let without_direct = render_desired_postrust_config(&base).unwrap();
        assert!(!without_direct.contains("db-direct-uri"));

        let with_direct = render_desired_postrust_config(&DesiredPostrustConfigRequest {
            database_direct_uri: Some(
                "postgres://authenticator_projabc:pw%40x@127.0.0.1:5432/supa_projabc",
            ),
            ..base
        })
        .unwrap();
        assert!(with_direct.contains(
            "db-direct-uri = \"postgres://authenticator_projabc:pw%40x@127.0.0.1:5432/supa_projabc\"\n"
        ));
        assert!(with_direct.contains(
            "db-uri = \"postgres://authenticator_projabc:pw%40x@127.0.0.1:6432/supa_projabc\"\n"
        ));
    }

    #[test]
    fn ferriskey_auth_engine_is_default_and_honors_legacy_escape_hatch() {
        assert!(is_ferriskey_auth_engine_active(None));
        assert!(is_ferriskey_auth_engine_active(Some("local")));
        assert!(is_ferriskey_auth_engine_active(Some("shared")));
        assert!(!is_ferriskey_auth_engine_active(Some("legacy-gotrue")));
    }
}
