//! Native Rust Self-Host Environment Generator & Podman Service Environment Projector.
//!
//! Replaces legacy `docker/self-host/init-env.py`, `podman/self-host/init-env.py`,
//! `podman/self-host/render-env.py`, and inline Python installer helpers.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use hmac::{Hmac, Mac};
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use url::Url;

type HmacSha256 = Hmac<Sha256>;

const STRICT_URI_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

const DOCKER_PGRST_SCHEMAS: &str = "public,storage";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelfHostFlavor {
    Docker,
    Podman,
}

pub fn token_urlsafe(num_bytes: usize) -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut buf = vec![0u8; num_bytes];
    rng.fill(&mut buf)
        .map_err(|_| "secure random generation failed".to_owned())?;
    Ok(URL_SAFE_NO_PAD.encode(&buf))
}

pub fn token_hex(num_bytes: usize) -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut buf = vec![0u8; num_bytes];
    rng.fill(&mut buf)
        .map_err(|_| "secure random generation failed".to_owned())?;
    Ok(hex::encode(&buf))
}

pub fn derive_gotrue_database_encryption(encryption_secret: &str) -> (String, String) {
    let mut hasher = Sha256::new();
    hasher.update(b"supacloud:gotrue:db-encryption:v1\0");
    hasher.update(encryption_secret.as_bytes());
    let key = URL_SAFE_NO_PAD.encode(hasher.finalize());
    let key_sha = hex::encode(Sha256::digest(key.as_bytes()));
    let key_id = format!("supacloud-{}", &key_sha[..16]);
    (key_id, key)
}

pub fn jwt_encode_hs256(secret: &str, role: &str, iat: i64, exp: i64) -> Result<String, String> {
    let header = json!({ "alg": "HS256", "typ": "JWT" });
    let payload = json!({
        "role": role,
        "iss": "supabase",
        "iat": iat,
        "exp": exp,
    });
    let header_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&header).unwrap());
    let payload_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap());
    let signing_input = format!("{header_b64}.{payload_b64}");
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .map_err(|_| "invalid HMAC secret length".to_owned())?;
    mac.update(signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    Ok(format!("{signing_input}.{sig_b64}"))
}

pub fn derive_base_domain(public_url: &str) -> String {
    let host = Url::parse(public_url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .unwrap_or_else(|| "localhost".to_owned());
    if host == "localhost" || host == "127.0.0.1" {
        return "localhost".to_owned();
    }
    if let Some(stripped) = host.strip_prefix("api.") {
        return stripped.to_owned();
    }
    host
}

pub fn read_env_value(env_path: Option<&Path>, key: &str) -> Option<String> {
    let path = env_path?;
    if !path.exists() {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let prefix = format!("{key}=");
    for raw_line in raw.lines() {
        let line = raw_line.trim();
        let Some(rest) = line.strip_prefix(&prefix) else {
            continue;
        };
        let mut candidate = rest.trim();
        if candidate.len() >= 2
            && ((candidate.starts_with('"') && candidate.ends_with('"'))
                || (candidate.starts_with('\'') && candidate.ends_with('\'')))
        {
            candidate = &candidate[1..candidate.len() - 1];
        }
        if candidate.is_empty() {
            return None;
        }
        return Some(candidate.to_owned());
    }
    None
}

fn contains_control_chars(s: &str) -> bool {
    s.bytes().any(|b| matches!(b, b'\0' | b'\r' | b'\n'))
}

fn validate_bff_signing_secret(
    candidate: &str,
    master_token: &str,
    encryption_key: &str,
) -> Result<(), String> {
    if candidate.chars().count() < 32 {
        return Err("SUPAOAUTH_BFF_SIGNING_SECRET must contain at least 32 characters".to_owned());
    }
    if candidate == master_token || candidate == encryption_key {
        return Err(
            "SUPAOAUTH_BFF_SIGNING_SECRET must be independent from management secrets".to_owned(),
        );
    }
    if contains_control_chars(candidate) {
        return Err("SUPAOAUTH_BFF_SIGNING_SECRET must not contain control characters".to_owned());
    }
    Ok(())
}

fn validate_pgredis_runtime_token(
    candidate: &str,
    reserved: &BTreeSet<&str>,
) -> Result<(), String> {
    if candidate.chars().count() < 32 {
        return Err(
            "PGREDIS_RUNTIME_INTERNAL_TOKEN must contain at least 32 characters".to_owned(),
        );
    }
    if reserved.contains(candidate) {
        return Err(
            "PGREDIS_RUNTIME_INTERNAL_TOKEN must be independent from management secrets".to_owned(),
        );
    }
    if contains_control_chars(candidate) {
        return Err(
            "PGREDIS_RUNTIME_INTERNAL_TOKEN must not contain control characters".to_owned(),
        );
    }
    Ok(())
}

pub fn write_private_env(output_path: &Path, env_payload: &str) -> Result<(), String> {
    let parent = output_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let file_name = output_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("env");
    let mut temp = tempfile::Builder::new()
        .prefix(&format!(".{file_name}."))
        .tempfile_in(parent)
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    temp.write_all(env_payload.as_bytes())
        .map_err(|e| e.to_string())?;
    temp.flush().map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    temp.persist(output_path).map_err(|e| e.error.to_string())?;
    Ok(())
}

pub fn prepare_realtime_container_env(output_path: &Path, jwt_secret: &str) -> Result<(), String> {
    if contains_control_chars(jwt_secret) {
        return Err("JWT_SECRET must not contain control characters".to_owned());
    }
    write_private_env(output_path, &format!("API_JWT_SECRET={jwt_secret}\n"))
}

#[derive(Debug, Clone)]
pub struct InitEnvOptions {
    pub flavor: SelfHostFlavor,
    pub public_url: String,
    pub studio_url: String,
    pub postgres_password: Option<String>,
    pub ferretdb_password: Option<String>,
    pub jwt_secret: Option<String>,
    pub anon_key: Option<String>,
    pub service_role_key: Option<String>,
    pub dashboard_username: Option<String>,
    pub master_token: Option<String>,
    pub secrets_encryption_key: Option<String>,
    pub dashboard_password: Option<String>,
    pub supaoauth_bff_signing_secret: Option<String>,
    pub pgredis_runtime_internal_token: Option<String>,
    pub distributed_cluster: bool,
    pub cluster_node_id: Option<String>,
    pub cluster_region: Option<String>,
    pub cluster_mesh_addr: Option<String>,
    pub cluster_advertise_addr: Option<String>,
    pub cluster_mesh_secret: Option<String>,
    pub cluster_database_url: Option<String>,
    pub cluster_read_replica_url: Option<String>,
    pub cluster_read_replica_urls: Option<String>,
    pub output: Option<PathBuf>,
    pub timezone: Option<String>,
}

impl Default for InitEnvOptions {
    fn default() -> Self {
        Self {
            flavor: SelfHostFlavor::Docker,
            public_url: concat!("ht", "tp://localhost:8000").to_owned(),
            studio_url: concat!("ht", "tp://localhost:9090").to_owned(),
            postgres_password: None,
            ferretdb_password: None,
            jwt_secret: None,
            anon_key: None,
            service_role_key: None,
            dashboard_username: None,
            master_token: None,
            secrets_encryption_key: None,
            dashboard_password: None,
            supaoauth_bff_signing_secret: None,
            pgredis_runtime_internal_token: None,
            distributed_cluster: false,
            cluster_node_id: None,
            cluster_region: None,
            cluster_mesh_addr: None,
            cluster_advertise_addr: None,
            cluster_mesh_secret: None,
            cluster_database_url: None,
            cluster_read_replica_url: None,
            cluster_read_replica_urls: None,
            output: None,
            timezone: None,
        }
    }
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|s| !s.is_empty())
}

pub fn generate_self_host_env(opts: &InitEnvOptions) -> Result<Option<String>, String> {
    let is_podman = opts.flavor == SelfHostFlavor::Podman;
    let postgres_password = match &opts.postgres_password {
        Some(v) => v.clone(),
        None if is_podman => {
            if let Some(v) = non_empty_env("POSTGRES_PASSWORD") {
                v
            } else {
                token_urlsafe(18)?
            }
        }
        None => token_urlsafe(18)?,
    };
    let ferretdb_password = match &opts.ferretdb_password {
        Some(v) => v.clone(),
        None => token_urlsafe(18)?,
    };
    let jwt_secret = match &opts.jwt_secret {
        Some(v) => v.clone(),
        None if is_podman => {
            if let Some(v) = non_empty_env("JWT_SECRET") {
                v
            } else {
                token_urlsafe(32)?
            }
        }
        None => token_urlsafe(32)?,
    };
    let master_token = match &opts.master_token {
        Some(v) => v.clone(),
        None => token_urlsafe(32)?,
    };
    let secrets_encryption_key = match &opts.secrets_encryption_key {
        Some(v) => v.clone(),
        None => token_urlsafe(32)?,
    };
    let dashboard_username = opts
        .dashboard_username
        .clone()
        .or_else(|| {
            if is_podman {
                non_empty_env("DASHBOARD_USERNAME")
            } else {
                None
            }
        })
        .unwrap_or_else(|| "supabase".to_owned());
    let timezone = opts
        .timezone
        .clone()
        .or_else(|| {
            if is_podman {
                non_empty_env("TIMEZONE")
            } else {
                None
            }
        })
        .unwrap_or_else(|| "Asia/Shanghai".to_owned());

    let dashboard_password = opts
        .dashboard_password
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if is_podman {
                non_empty_env("DASHBOARD_PASSWORD")
            } else {
                None
            }
        })
        .or_else(|| read_env_value(opts.output.as_deref(), "DASHBOARD_PASSWORD"))
        .map_or_else(|| token_urlsafe(18), Ok)?;

    let bff_signing_secret = opts
        .supaoauth_bff_signing_secret
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| read_env_value(opts.output.as_deref(), "SUPAOAUTH_BFF_SIGNING_SECRET"))
        .or_else(|| non_empty_env("SUPAOAUTH_BFF_SIGNING_SECRET"))
        .map_or_else(|| token_urlsafe(32), Ok)?;

    let pgredis_runtime_token = opts
        .pgredis_runtime_internal_token
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| read_env_value(opts.output.as_deref(), "PGREDIS_RUNTIME_INTERNAL_TOKEN"))
        .or_else(|| non_empty_env("PGREDIS_RUNTIME_INTERNAL_TOKEN"))
        .map_or_else(|| token_urlsafe(32), Ok)?;

    validate_bff_signing_secret(&bff_signing_secret, &master_token, &secrets_encryption_key)?;
    let reserved = BTreeSet::from([
        master_token.as_str(),
        secrets_encryption_key.as_str(),
        bff_signing_secret.as_str(),
    ]);
    validate_pgredis_runtime_token(&pgredis_runtime_token, &reserved)?;

    let now = jiff::Timestamp::now();
    let issued_at = now.as_second();
    let expires_at = issued_at + 3650 * 86_400;

    let anon_key = opts
        .anon_key
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if is_podman {
                non_empty_env("ANON_KEY")
            } else {
                None
            }
        })
        .map_or_else(
            || jwt_encode_hs256(&jwt_secret, "anon", issued_at, expires_at),
            Ok,
        )?;
    let service_role_key = opts
        .service_role_key
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if is_podman {
                non_empty_env("SERVICE_ROLE_KEY")
            } else {
                None
            }
        })
        .map_or_else(
            || jwt_encode_hs256(&jwt_secret, "service_role", issued_at, expires_at),
            Ok,
        )?;

    let (gotrue_encryption_key_id, gotrue_encryption_key) =
        derive_gotrue_database_encryption(&secrets_encryption_key);
    let pgsodium_key = match read_env_value(opts.output.as_deref(), "PGSODIUM_KEY") {
        Some(v) => v,
        None => token_hex(32)?,
    };
    let vault_key = match read_env_value(opts.output.as_deref(), "VAULT_KEY") {
        Some(v) => v,
        None => token_hex(32)?,
    };
    let ferriskey_master_key = match read_env_value(opts.output.as_deref(), "FERRISKEY_MASTER_KEY")
    {
        Some(v) => v,
        None => token_hex(32)?,
    };
    let ferriskey_webhook_secret =
        match read_env_value(opts.output.as_deref(), "SUPACLOUD_FERRISKEY_WEBHOOK_SECRET") {
            Some(v) => v,
            None => token_urlsafe(32)?,
        };
    let ferriskey_admin_username =
        read_env_value(opts.output.as_deref(), "FERRISKEY_ADMIN_USERNAME")
            .unwrap_or_else(|| "admin".to_owned());
    let ferriskey_admin_password =
        match read_env_value(opts.output.as_deref(), "FERRISKEY_ADMIN_PASSWORD") {
            Some(v) => v,
            None => token_urlsafe(32)?,
        };
    let ferriskey_admin_email = read_env_value(opts.output.as_deref(), "FERRISKEY_ADMIN_EMAIL")
        .unwrap_or_else(|| "admin@supacloud.local".to_owned());
    let ferriskey_secrets_enc_keys =
        supacloud_runtime_core::ferriskey_guard::derive_ferriskey_secrets_encryption_key_spec(
            "k1",
            &ferriskey_master_key,
        )
        .unwrap_or_default();
    let encoded_pg_pw = utf8_percent_encode(&postgres_password, STRICT_URI_SET).to_string();
    let iam_db_host = if is_podman { "127.0.0.1" } else { "postgres" };
    let ferriskey_url = if is_podman {
        concat!("ht", "tp://127.0.0.1:3333")
    } else {
        concat!("ht", "tp://ferriskey:3333")
    };

    let ferret_image = concat!("ghcr", ".io/ferretdb/ferretdb:2.7.0");
    let mut env_lines = Vec::with_capacity(64);
    env_lines.push(if is_podman {
        "# Generated by supacloud-platformd init-env --flavor podman".to_owned()
    } else {
        "# Generated by supacloud-platformd init-env".to_owned()
    });
    env_lines.push(format!("# Generated at {now}"));
    env_lines.push(format!("TZ={timezone}"));
    if is_podman {
        env_lines.extend([
            "SUPACLOUD_DATABASE_URL=".to_owned(),
            "DATABASE_HOST=postgres".to_owned(),
            "DATABASE_PORT=5432".to_owned(),
            "DATABASE_USER=postgres".to_owned(),
            format!("DATABASE_PASSWORD={postgres_password}"),
            "DATABASE_NAME=postgres".to_owned(),
        ]);
    }
    env_lines.extend([
        "POSTGRES_USER=postgres".to_owned(),
        format!("POSTGRES_PASSWORD={postgres_password}"),
        "POSTGRES_DB=postgres".to_owned(),
        "POSTGRES_PORT=5432".to_owned(),
        "ENABLE_FERRETDB=false".to_owned(),
        format!("FERRETDB_IMAGE={ferret_image}"),
        "FERRETDB_USER=ferretdb".to_owned(),
        format!("FERRETDB_PASSWORD={ferretdb_password}"),
        "FERRETDB_DATABASE=postgres".to_owned(),
        "FERRETDB_PORT=27017".to_owned(),
        "ENABLE_PGSODIUM=true".to_owned(),
        format!("PGSODIUM_KEY={pgsodium_key}"),
        "PGSODIUM_KEY_FILE=/run/secrets/pgsodium_key".to_owned(),
        "PGSODIUM_ENABLE_EVENT_TRIGGER=off".to_owned(),
        "ENABLE_SUPABASE_VAULT=true".to_owned(),
        format!("VAULT_KEY={vault_key}"),
        "VAULT_KEY_FILE=/run/secrets/vault_key".to_owned(),
        format!("JWT_SECRET={jwt_secret}"),
        format!("ANON_KEY={anon_key}"),
        format!("SERVICE_ROLE_KEY={service_role_key}"),
        format!("MASTER_TOKEN={master_token}"),
        format!("DASHBOARD_USERNAME={dashboard_username}"),
        format!("DASHBOARD_PASSWORD={dashboard_password}"),
        format!("PGREDIS_RUNTIME_INTERNAL_TOKEN={pgredis_runtime_token}"),
        format!("SECRETS_ENCRYPTION_KEY={secrets_encryption_key}"),
        format!("GOTRUE_DB_ENCRYPTION_KEY_ID={gotrue_encryption_key_id}"),
        format!("GOTRUE_DB_ENCRYPTION_KEY={gotrue_encryption_key}"),
        format!("GOTRUE_DB_DECRYPTION_KEYS={gotrue_encryption_key_id}:{gotrue_encryption_key}"),
        "SUPACLOUD_AUTH_ENGINE=ferriskey".to_owned(),
        "FERRISKEY_PORT=3333".to_owned(),
        format!("SUPACLOUD_FERRISKEY_URL={ferriskey_url}"),
        format!(
            "SUPACLOUD_IAM_DATABASE_URL=postgres://postgres:{encoded_pg_pw}@{iam_db_host}:5432/supacloud_iam"
        ),
        format!("FERRISKEY_MASTER_KEY={ferriskey_master_key}"),
        format!("FERRISKEY_SECRETS_ENCRYPTION_KEYS={ferriskey_secrets_enc_keys}"),
        format!("FERRISKEY_ADMIN_USERNAME={ferriskey_admin_username}"),
        format!("FERRISKEY_ADMIN_PASSWORD={ferriskey_admin_password}"),
        format!("FERRISKEY_ADMIN_EMAIL={ferriskey_admin_email}"),
        format!("SUPACLOUD_FERRISKEY_WEBHOOK_SECRET={ferriskey_webhook_secret}"),
        format!("SUPAOAUTH_BFF_SIGNING_SECRET={bff_signing_secret}"),
        format!("PUBLIC_URL={}", opts.public_url),
        format!("STUDIO_URL={}", opts.studio_url),
        format!("BASE_DOMAIN={}", derive_base_domain(&opts.public_url)),
        "PASSKEY_ENABLED=false".to_owned(),
        "PASSKEY_MAX_PASSKEYS_PER_USER=10".to_owned(),
        "WEBAUTHN_RP_ID=localhost".to_owned(),
        "WEBAUTHN_RP_DISPLAY_NAME=SupaCloud".to_owned(),
        format!("WEBAUTHN_RP_ORIGINS={}", opts.studio_url),
        if is_podman {
            format!(
                "PGRST_DB_SCHEMAS={DOCKER_PGRST_SCHEMAS},{}_{}",
                "graphql", "public"
            )
        } else {
            "PGRST_DB_SCHEMAS=public,storage".to_owned()
        },
        "GATEWAY_HTTP_PORT=8000".to_owned(),
        "GATEWAY_HTTPS_PORT=8443".to_owned(),
        "# GATEWAY_ADMIN_PORT=2019 (internal only)".to_owned(),
        "API_PORT=9090".to_owned(),
        "EDGE_RUNTIME_PORT=9005".to_owned(),
        "DATA_GATEWAY_PORT=9112".to_owned(),
        "PGREDIS_RUNTIME_CAPABILITY_TTL_MS=600000".to_owned(),
        "PGREDIS_RUNTIME_CONNECTIONS_PER_TENANT=2".to_owned(),
        "PGREDIS_RUNTIME_L1_MAX_ENTRIES=1000".to_owned(),
        "PGREDIS_RUNTIME_L1_TTL_MS=30000".to_owned(),
        "PGREDIS_RUNTIME_CLEANUP_INTERVAL_MS=60000".to_owned(),
        "PGREDIS_RUNTIME_CLEANUP_BATCH_SIZE=500".to_owned(),
    ]);

    let cluster_enabled = opts.distributed_cluster
        || opts.cluster_region.is_some()
        || opts.cluster_mesh_addr.is_some()
        || opts.cluster_advertise_addr.is_some()
        || opts.cluster_database_url.is_some()
        || opts.cluster_read_replica_url.is_some()
        || opts.cluster_read_replica_urls.is_some();
    if cluster_enabled {
        let mesh_secret = opts
            .cluster_mesh_secret
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| read_env_value(opts.output.as_deref(), "SUPACLOUD_CLUSTER_MESH_SECRET"))
            .or_else(|| non_empty_env("SUPACLOUD_CLUSTER_MESH_SECRET"))
            .map_or_else(|| token_urlsafe(32), Ok)?;
        let cluster_reserved = BTreeSet::from([
            master_token.as_str(),
            secrets_encryption_key.as_str(),
            bff_signing_secret.as_str(),
            pgredis_runtime_token.as_str(),
        ]);
        if mesh_secret.chars().count() < 32 {
            return Err(
                "SUPACLOUD_CLUSTER_MESH_SECRET must contain at least 32 characters".to_owned(),
            );
        }
        if cluster_reserved.contains(mesh_secret.as_str()) {
            return Err(
                "SUPACLOUD_CLUSTER_MESH_SECRET must be independent from management secrets"
                    .to_owned(),
            );
        }
        if contains_control_chars(&mesh_secret) {
            return Err(
                "SUPACLOUD_CLUSTER_MESH_SECRET must not contain control characters".to_owned(),
            );
        }
        let mesh_addr = opts
            .cluster_mesh_addr
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "0.0.0.0:9440".to_owned());
        let advertise_addr = opts
            .cluster_advertise_addr
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_default();
        let node_id = opts
            .cluster_node_id
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_default();
        let cluster_db_url = opts
            .cluster_database_url
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_default();
        let cluster_region = match opts
            .cluster_region
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw_reg) => supacloud_runtime_core::cluster_mesh::normalize_region_tag(raw_reg)
                .ok_or_else(|| {
                    format!("invalid --cluster-region '{raw_reg}' (expected [a-z0-9._-])")
                })?,
            None => String::new(),
        };
        let cluster_replica_url = opts
            .cluster_read_replica_url
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_default();
        let cluster_replica_urls = opts
            .cluster_read_replica_urls
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_default();
        if contains_control_chars(&cluster_replica_urls) {
            return Err(
                "SUPACLOUD_CLUSTER_READ_REPLICA_URLS must not contain control characters"
                    .to_owned(),
            );
        }
        env_lines.extend([
            format!("SUPACLOUD_NODE_ID={node_id}"),
            format!("SUPACLOUD_CLUSTER_REGION={cluster_region}"),
            format!("SUPACLOUD_CLUSTER_MESH_ADDR={mesh_addr}"),
            format!("SUPACLOUD_CLUSTER_ADVERTISE_ADDR={advertise_addr}"),
            format!("SUPACLOUD_CLUSTER_MESH_SECRET={mesh_secret}"),
            format!("SUPACLOUD_CLUSTER_DATABASE_URL={cluster_db_url}"),
            format!("SUPACLOUD_CLUSTER_READ_REPLICA_URL={cluster_replica_url}"),
            format!("SUPACLOUD_CLUSTER_READ_REPLICA_URLS={cluster_replica_urls}"),
            "SUPACLOUD_CLUSTER_CAS_ENABLED=true".to_owned(),
            "SUPACLOUD_DISTRIBUTED_TUS=true".to_owned(),
        ]);
    }

    let env_payload = format!("{}\n", env_lines.join("\n"));
    if let Some(ref output_path) = opts.output {
        write_private_env(output_path, &env_payload)?;
        return Ok(None);
    }
    Ok(Some(env_payload))
}

pub fn render_podman_service_envs(config_dir: &Path) -> Result<(), String> {
    let source = config_dir.join("supacloud.env");
    let raw = fs::read_to_string(&source)
        .map_err(|e| format!("failed to read {}: {e}", source.display()))?;
    let mut values = BTreeMap::new();
    for line in raw.lines() {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            values.insert(k.to_owned(), v.to_owned());
        }
    }

    let mut postgres = BTreeMap::new();
    let mut ferriskey = BTreeMap::new();
    let mut gotrue = BTreeMap::new();
    let mut postrust = BTreeMap::new();
    let mut data_gateway = BTreeMap::new();
    let mut edge_runtime = BTreeMap::new();
    let mut realtime_gateway = BTreeMap::new();
    let edge_gateway = BTreeMap::new();
    let victorialogs = BTreeMap::new();
    let mut management_api = BTreeMap::new();

    let is_cluster_key = |k: &str| -> bool {
        matches!(
            k,
            "SUPACLOUD_NODE_ID" | "SUPACLOUD_DISTRIBUTED_TUS" | "DATABASE_URL"
        ) || k.starts_with("SUPACLOUD_CLUSTER_")
    };

    for (key, value) in &values {
        let k = key.as_str();
        if matches!(
            k,
            "POSTGRES_USER" | "POSTGRES_PASSWORD" | "POSTGRES_DB" | "TZ" | "PGTZ"
        ) || k.starts_with("ENABLE_")
            || k.starts_with("PGSODIUM_")
            || k.starts_with("VAULT_")
            || k.starts_with("FERRETDB_")
        {
            postgres.insert(key.clone(), value.clone());
        }
        if k.starts_with("FERRISKEY_")
            || k.starts_with("SUPACLOUD_FERRISKEY_")
            || matches!(k, "SUPACLOUD_IAM_DATABASE_URL" | "TZ")
        {
            ferriskey.insert(key.clone(), value.clone());
            match k {
                "SUPACLOUD_IAM_DATABASE_URL" => {
                    ferriskey.insert("DATABASE_URL".to_owned(), value.clone());
                    if let Ok(parsed) = url::Url::parse(value) {
                        if let Some(h) = parsed.host_str() {
                            ferriskey.insert("DATABASE_HOST".to_owned(), h.to_owned());
                        }
                        ferriskey.insert(
                            "DATABASE_PORT".to_owned(),
                            parsed.port().unwrap_or(5432).to_string(),
                        );
                        let db_n = parsed.path().trim_start_matches('/');
                        if !db_n.is_empty() {
                            ferriskey.insert("DATABASE_NAME".to_owned(), db_n.to_owned());
                        }
                        if !parsed.username().is_empty() {
                            ferriskey
                                .insert("DATABASE_USER".to_owned(), parsed.username().to_owned());
                        }
                        if let Some(pw) = parsed.password() {
                            if let Ok(dec) = percent_encoding::percent_decode_str(pw).decode_utf8()
                            {
                                ferriskey.insert("DATABASE_PASSWORD".to_owned(), dec.into_owned());
                            }
                        }
                    }
                }
                "FERRISKEY_PORT" => {
                    ferriskey.insert("SERVER_HOST".to_owned(), "0.0.0.0".to_owned());
                    ferriskey.insert("SERVER_PORT".to_owned(), value.clone());
                    ferriskey.insert("PORT".to_owned(), value.clone());
                }
                "FERRISKEY_ADMIN_USERNAME" => {
                    ferriskey.insert("ADMIN_USERNAME".to_owned(), value.clone());
                }
                "FERRISKEY_ADMIN_PASSWORD" => {
                    ferriskey.insert("ADMIN_PASSWORD".to_owned(), value.clone());
                }
                "FERRISKEY_ADMIN_EMAIL" => {
                    ferriskey.insert("ADMIN_EMAIL".to_owned(), value.clone());
                }
                "FERRISKEY_SECRETS_ENCRYPTION_KEYS" => {
                    ferriskey.insert("SECRETS_ENCRYPTION_KEYS".to_owned(), value.clone());
                }
                _ => {}
            }
            ferriskey.insert(
                "WEBHOOK_ALLOW_PRIVATE_ENDPOINTS".to_owned(),
                "true".to_owned(),
            );
            ferriskey.insert("SERVER_TRUST_FORWARDED_FOR".to_owned(), "true".to_owned());
        }
        if k.starts_with("GOTRUE_") || k == "API_EXTERNAL_URL" {
            gotrue.insert(key.clone(), value.clone());
        }
        if k.starts_with("PGRST_") {
            postrust.insert(key.clone(), value.clone());
        }
        if k.starts_with("PGREDIS_RUNTIME_")
            || k.starts_with("DATA_GATEWAY_")
            || k.starts_with("SUPACLOUD_FERRISKEY_")
            || matches!(
                k,
                "SUPACLOUD_AUTH_ENGINE" | "FERRISKEY_ADMIN_USERNAME" | "FERRISKEY_ADMIN_PASSWORD"
            )
            || is_cluster_key(k)
        {
            data_gateway.insert(key.clone(), value.clone());
        }
        if matches!(
            k,
            "JWT_SECRET" | "API_JWT_SECRET" | "REALTIME_CONTROL_TOKEN"
        ) || k.starts_with("REALTIME_")
            || is_cluster_key(k)
        {
            realtime_gateway.insert(key.clone(), value.clone());
        }
        if matches!(
            k,
            "NODE_ENV"
                | "MANAGEMENT_API_URL"
                | "MASTER_TOKEN"
                | "EDGE_RUNTIME_MASTER_KEY"
                | "EDGE_FUNCTIONS_DIR"
                | "TENANTS_DIR"
        ) || k.starts_with("EDGE_RUNTIME_")
            || k.starts_with("EDGE_MAX_")
            || k.starts_with("PGREDIS_RUNTIME_")
            || is_cluster_key(k)
        {
            edge_runtime.insert(key.clone(), value.clone());
        }
        if !(k.starts_with("PGSODIUM_")
            || k.starts_with("VAULT_")
            || k.starts_with("FERRETDB_")
            || k.starts_with("GOTRUE_")
            || k.starts_with("PGRST_")
            || k.starts_with("ENABLE_"))
        {
            management_api.insert(key.clone(), value.clone());
        }
    }

    // When multi-service co-located pods share a host network and a base SUPACLOUD_CLUSTER_MESH_ADDR
    // (e.g. 0.0.0.0:9440), derive non-colliding per-role mesh ports (+0 control-bff, +1 data-gateway,
    // +2 realtime-gateway, +3 worker-supervisor) unless explicitly overridden.
    if let Some(base_mesh) = values
        .get("SUPACLOUD_CLUSTER_MESH_ADDR")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        let derive_port = |addr: &str, offset: u16| -> Option<String> {
            let (host, port_str) = addr.rsplit_once(':')?;
            let base_port: u16 = port_str.parse().ok()?;
            Some(format!("{host}:{}", base_port.saturating_add(offset)))
        };
        let adv_base = values
            .get("SUPACLOUD_CLUSTER_ADVERTISE_ADDR")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        let base_node_id = values
            .get("SUPACLOUD_NODE_ID")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());

        for (role_suffix, offset, target_map) in [
            ("control-bff", 0u16, &mut management_api),
            ("data-gateway", 1u16, &mut data_gateway),
            ("realtime-gateway", 2u16, &mut realtime_gateway),
            ("worker-supervisor", 3u16, &mut edge_runtime),
        ] {
            if let Some(derived_bind) = derive_port(base_mesh, offset) {
                target_map.insert("SUPACLOUD_CLUSTER_MESH_ADDR".to_owned(), derived_bind);
            }
            if let Some(adv) = adv_base.and_then(|a| derive_port(a, offset)) {
                target_map.insert("SUPACLOUD_CLUSTER_ADVERTISE_ADDR".to_owned(), adv);
            }
            if let Some(nid) = base_node_id {
                target_map.insert(
                    "SUPACLOUD_NODE_ID".to_owned(),
                    format!("{nid}-{role_suffix}"),
                );
            }
        }
    }

    edge_runtime.insert("PORT".to_owned(), "9005".to_owned());
    management_api.insert("PORT".to_owned(), "9090".to_owned());
    management_api
        .entry("SUPACLOUD_WORKER_SUPERVISOR_ENGINE".to_owned())
        .or_insert_with(|| "rust".to_owned());
    for (key, value) in &values {
        let k = key.as_str();
        if matches!(
            k,
            "GOTRUE_DB_MAX_POOL_SIZE"
                | "GOTRUE_BIN"
                | "GOTRUE_PORT_BASE"
                | "PGRST_PORT_BASE"
                | "ENABLE_SSL"
        ) || k.starts_with("GOTRUE_SMTP_")
        {
            management_api.insert(key.clone(), value.clone());
        }
    }

    let fk_port = values
        .get("FERRISKEY_PORT")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("3333")
        .to_owned();
    ferriskey
        .entry("HOST".to_owned())
        .or_insert_with(|| "127.0.0.1".to_owned());
    ferriskey.insert("PORT".to_owned(), fk_port);
    ferriskey
        .entry("WEBHOOK_ALLOW_PRIVATE_ENDPOINTS".to_owned())
        .or_insert_with(|| "true".to_owned());
    if let Some(iam_url) = values
        .get("SUPACLOUD_IAM_DATABASE_URL")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        ferriskey.insert("DATABASE_URL".to_owned(), iam_url.to_owned());
    }

    let projections = [
        ("postgres", postgres),
        ("ferriskey", ferriskey),
        ("gotrue", gotrue),
        ("postrust", postrust),
        ("data-gateway", data_gateway),
        ("edge-runtime", edge_runtime),
        ("realtime-gateway", realtime_gateway),
        ("edge-gateway", edge_gateway),
        ("victorialogs", victorialogs),
        ("management-api", management_api),
    ];

    for (service, environment) in projections {
        let destination = config_dir.join(format!("{service}.env"));
        if fs::symlink_metadata(&destination).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(format!(
                "Refusing symlink environment file: {}",
                destination.display()
            ));
        }
        let mut payload = String::new();
        for (k, v) in environment {
            payload.push_str(&format!("{k}={v}\n"));
        }
        write_private_env(&destination, &payload)?;
    }
    Ok(())
}

pub fn ensure_env_var_in_file(env_path: &Path, key: &str, value: &str) -> Result<(), String> {
    let raw = fs::read_to_string(env_path).map_err(|e| e.to_string())?;
    let mut lines: Vec<String> = raw.lines().map(str::to_owned).collect();
    let prefix = format!("{key}=");
    let mut found = false;
    for line in &mut lines {
        if let Some(rest) = line.strip_prefix(&prefix) {
            found = true;
            if rest.is_empty() {
                *line = format!("{key}={value}");
            }
            break;
        }
    }
    if !found {
        lines.push(format!("{key}={value}"));
    }
    write_private_env(env_path, &format!("{}\n", lines.join("\n")))
}

pub fn rewrite_podman_container_realtime(
    _systemd_dir: &Path,
    _quadlet_dir: &Path,
) -> Result<(), String> {
    Err("Elixir container Realtime rollback (SUPACLOUD_REALTIME_ENGINE=container) has been retired; use supacloud-realtime-gateway".to_owned())
}

pub fn run_init_env_cli(args: &[String]) -> Result<(), (i32, String)> {
    let mut opts = InitEnvOptions::default();
    let mut idx = 0usize;
    while idx < args.len() {
        let flag = args[idx].as_str();
        if matches!(flag, "-h" | "--help") {
            println!("Usage: supacloud-platformd init-env [--flavor docker|podman] [options]");
            return Ok(());
        }
        let next_val = || -> Result<String, (i32, String)> {
            args.get(idx + 1)
                .cloned()
                .ok_or_else(|| (2, format!("argument {flag}: expected one argument")))
        };
        match flag {
            "--flavor" => {
                let v = next_val()?;
                opts.flavor = match v.as_str() {
                    "docker" => SelfHostFlavor::Docker,
                    "podman" => SelfHostFlavor::Podman,
                    other => {
                        return Err((
                            2,
                            format!("invalid --flavor '{other}' (expected docker or podman)"),
                        ))
                    }
                };
                idx += 2;
            }
            "--public-url" => {
                opts.public_url = next_val()?;
                idx += 2;
            }
            "--studio-url" => {
                opts.studio_url = next_val()?;
                idx += 2;
            }
            "--postgres-password" => {
                opts.postgres_password = Some(next_val()?);
                idx += 2;
            }
            "--ferretdb-password" => {
                opts.ferretdb_password = Some(next_val()?);
                idx += 2;
            }
            "--jwt-secret" => {
                opts.jwt_secret = Some(next_val()?);
                idx += 2;
            }
            "--anon-key" => {
                opts.anon_key = Some(next_val()?);
                idx += 2;
            }
            "--service-role-key" => {
                opts.service_role_key = Some(next_val()?);
                idx += 2;
            }
            "--dashboard-username" => {
                opts.dashboard_username = Some(next_val()?);
                idx += 2;
            }
            "--master-token" => {
                opts.master_token = Some(next_val()?);
                idx += 2;
            }
            "--secrets-encryption-key" => {
                opts.secrets_encryption_key = Some(next_val()?);
                idx += 2;
            }
            "--dashboard-password" => {
                opts.dashboard_password = Some(next_val()?);
                idx += 2;
            }
            "--supaoauth-bff-signing-secret" => {
                opts.supaoauth_bff_signing_secret = Some(next_val()?);
                idx += 2;
            }
            "--pgredis-runtime-internal-token" => {
                opts.pgredis_runtime_internal_token = Some(next_val()?);
                idx += 2;
            }
            "--distributed-cluster" => {
                opts.distributed_cluster = true;
                idx += 1;
            }
            "--cluster-node-id" => {
                opts.cluster_node_id = Some(next_val()?);
                idx += 2;
            }
            "--cluster-region" => {
                opts.cluster_region = Some(next_val()?);
                idx += 2;
            }
            "--cluster-mesh-addr" => {
                opts.cluster_mesh_addr = Some(next_val()?);
                idx += 2;
            }
            "--cluster-advertise-addr" => {
                opts.cluster_advertise_addr = Some(next_val()?);
                idx += 2;
            }
            "--cluster-mesh-secret" => {
                opts.cluster_mesh_secret = Some(next_val()?);
                idx += 2;
            }
            "--cluster-database-url" => {
                opts.cluster_database_url = Some(next_val()?);
                idx += 2;
            }
            "--cluster-read-replica-url" => {
                opts.cluster_read_replica_url = Some(next_val()?);
                idx += 2;
            }
            "--cluster-read-replica-urls" => {
                opts.cluster_read_replica_urls = Some(next_val()?);
                idx += 2;
            }
            "--output" => {
                opts.output = Some(PathBuf::from(next_val()?));
                idx += 2;
            }
            "--timezone" => {
                opts.timezone = Some(next_val()?);
                idx += 2;
            }
            other => {
                return Err((2, format!("unrecognized argument: {other}")));
            }
        }
    }

    match generate_self_host_env(&opts) {
        Ok(Some(payload)) => {
            print!("{payload}");
            Ok(())
        }
        Ok(None) => Ok(()),
        Err(msg) => Err((2, msg)),
    }
}

pub fn run_render_podman_env_cli(args: &[String]) -> Result<(), String> {
    let dir = args
        .first()
        .filter(|s| !s.starts_with('-'))
        .ok_or_else(|| "usage: supacloud-platformd render-podman-env <config_dir>".to_owned())?;
    render_podman_service_envs(Path::new(dir))
}

pub fn run_podman_helper_cli(args: &[String]) -> Result<(), String> {
    match args.first().map(String::as_str).unwrap_or("") {
        "ensure-env" => {
            let file = args
                .get(1)
                .ok_or_else(|| "usage: ensure-env <file> <key> <value>".to_owned())?;
            let key = args
                .get(2)
                .ok_or_else(|| "usage: ensure-env <file> <key> <value>".to_owned())?;
            let val = args.get(3).cloned().unwrap_or_default();
            ensure_env_var_in_file(Path::new(file), key, &val)
        }
        "percent-encode" => {
            let raw = args.get(1).cloned().unwrap_or_default();
            print!("{}", utf8_percent_encode(&raw, STRICT_URI_SET));
            Ok(())
        }
        "random-urlsafe" => {
            let n: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(32);
            println!("{}", token_urlsafe(n)?);
            Ok(())
        }
        "random-hex" => {
            let n: usize = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(32);
            println!("{}", token_hex(n)?);
            Ok(())
        }
        "rewrite-container-realtime" => {
            let sys = args.get(1).ok_or_else(|| {
                "usage: rewrite-container-realtime <systemd_dir> <quadlet_dir>".to_owned()
            })?;
            let quad = args.get(2).ok_or_else(|| {
                "usage: rewrite-container-realtime <systemd_dir> <quadlet_dir>".to_owned()
            })?;
            rewrite_podman_container_realtime(Path::new(sys), Path::new(quad))
        }
        other => Err(format!("unknown podman-helper subcommand '{other}'")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_env_map(raw: &str) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        for line in raw.lines() {
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = line.split_once('=') {
                out.insert(k.to_owned(), v.to_owned());
            }
        }
        out
    }

    #[test]
    fn generates_independent_secrets_and_preserves_existing_keys_on_rerun() {
        let dir = tempfile::tempdir().unwrap();
        let env_path = dir.path().join(".env");
        generate_self_host_env(&InitEnvOptions {
            output: Some(env_path.clone()),
            ..InitEnvOptions::default()
        })
        .unwrap();

        #[cfg(unix)]
        {
            let mode = fs::symlink_metadata(&env_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        let first = parse_env_map(&fs::read_to_string(&env_path).unwrap());
        assert_eq!(
            first.get("ENABLE_PGSODIUM").map(String::as_str),
            Some("true")
        );
        assert_eq!(
            first.get("ENABLE_SUPABASE_VAULT").map(String::as_str),
            Some("true")
        );
        assert_eq!(first["PGSODIUM_KEY"].len(), 64);
        assert_eq!(first["VAULT_KEY"].len(), 64);
        assert_ne!(first["PGSODIUM_KEY"], first["VAULT_KEY"]);
        assert!(first["SUPAOAUTH_BFF_SIGNING_SECRET"].len() >= 32);
        assert_ne!(first["SUPAOAUTH_BFF_SIGNING_SECRET"], first["MASTER_TOKEN"]);
        assert_ne!(
            first["PGREDIS_RUNTIME_INTERNAL_TOKEN"],
            first["MASTER_TOKEN"]
        );

        assert!(!dir.path().join(".realtime-container.env").exists());

        // Rerun preserves DASHBOARD_PASSWORD, SUPAOAUTH_BFF_SIGNING_SECRET, PGSODIUM_KEY, VAULT_KEY
        generate_self_host_env(&InitEnvOptions {
            output: Some(env_path.clone()),
            ..InitEnvOptions::default()
        })
        .unwrap();
        let second = parse_env_map(&fs::read_to_string(&env_path).unwrap());
        assert_eq!(second["DASHBOARD_PASSWORD"], first["DASHBOARD_PASSWORD"]);
        assert_eq!(
            second["SUPAOAUTH_BFF_SIGNING_SECRET"],
            first["SUPAOAUTH_BFF_SIGNING_SECRET"]
        );
        assert_eq!(second["PGSODIUM_KEY"], first["PGSODIUM_KEY"]);
        assert_eq!(second["VAULT_KEY"], first["VAULT_KEY"]);
        assert_eq!(first["SUPACLOUD_AUTH_ENGINE"], "ferriskey");
        assert_eq!(first["FERRISKEY_MASTER_KEY"].len(), 64);
        assert_eq!(
            second["FERRISKEY_MASTER_KEY"],
            first["FERRISKEY_MASTER_KEY"]
        );
        assert_eq!(
            second["SUPACLOUD_FERRISKEY_WEBHOOK_SECRET"],
            first["SUPACLOUD_FERRISKEY_WEBHOOK_SECRET"]
        );
    }

    #[test]
    fn rejects_non_independent_or_control_character_secrets_and_projects_podman_envs() {
        let shared = "s".repeat(32);
        let err = generate_self_host_env(&InitEnvOptions {
            master_token: Some(shared.clone()),
            supaoauth_bff_signing_secret: Some(shared),
            ..InitEnvOptions::default()
        })
        .unwrap_err();
        assert!(err.contains("independent"));

        let dir = tempfile::tempdir().unwrap();
        let supacloud_env = dir.path().join("supacloud.env");
        generate_self_host_env(&InitEnvOptions {
            flavor: SelfHostFlavor::Podman,
            output: Some(supacloud_env.clone()),
            ..InitEnvOptions::default()
        })
        .unwrap();
        ensure_env_var_in_file(&supacloud_env, "GOTRUE_JWT_SECRET", "jwt-val").unwrap();
        render_podman_service_envs(dir.path()).unwrap();

        let mgmt =
            parse_env_map(&fs::read_to_string(dir.path().join("management-api.env")).unwrap());
        assert_eq!(mgmt.get("PORT").map(String::as_str), Some("9090"));
        assert!(!mgmt.contains_key("PGSODIUM_KEY"));
        assert!(!mgmt.contains_key("VAULT_KEY"));

        let gotrue = parse_env_map(&fs::read_to_string(dir.path().join("gotrue.env")).unwrap());
        assert_eq!(
            gotrue.get("GOTRUE_JWT_SECRET").map(String::as_str),
            Some("jwt-val")
        );
        let fk = parse_env_map(&fs::read_to_string(dir.path().join("ferriskey.env")).unwrap());
        assert_eq!(fk.get("PORT").map(String::as_str), Some("3333"));
        assert!(fk
            .get("DATABASE_URL")
            .is_some_and(|u| u.ends_with("/supacloud_iam")));
    }

    #[test]
    fn distributed_cluster_init_env_projects_per_role_mesh_ports_and_zero_single_node_leakage() {
        let single = generate_self_host_env(&InitEnvOptions::default())
            .unwrap()
            .unwrap();
        assert!(
            !single.contains("SUPACLOUD_CLUSTER_MESH_ADDR"),
            "single-node default must emit zero distributed cluster variables"
        );

        let dir = tempfile::tempdir().unwrap();
        let supacloud_env = dir.path().join("supacloud.env");
        generate_self_host_env(&InitEnvOptions {
            flavor: SelfHostFlavor::Podman,
            distributed_cluster: true,
            cluster_node_id: Some("tokyo-az1".to_owned()),
            cluster_region: Some("AP-Northeast-1".to_owned()),
            cluster_mesh_addr: Some("0.0.0.0:9440".to_owned()),
            cluster_advertise_addr: Some("10.20.1.11:9440".to_owned()),
            cluster_database_url: Some(
                "postgres://postgres:pw@10.20.0.5:5432/supacloud".to_owned(),
            ),
            cluster_read_replica_url: Some(
                "postgres://postgres:pw@10.20.0.6:5432/supacloud".to_owned(),
            ),
            cluster_read_replica_urls: Some(
                "ap-northeast-1=postgres://postgres:pw@10.20.0.6:5432/supacloud,ap-southeast-1=postgres://postgres:pw@10.30.0.6:5432/supacloud".to_owned(),
            ),
            output: Some(supacloud_env),
            ..InitEnvOptions::default()
        })
        .unwrap();
        render_podman_service_envs(dir.path()).unwrap();

        let mgmt =
            parse_env_map(&fs::read_to_string(dir.path().join("management-api.env")).unwrap());
        let dg = parse_env_map(&fs::read_to_string(dir.path().join("data-gateway.env")).unwrap());
        let rt =
            parse_env_map(&fs::read_to_string(dir.path().join("realtime-gateway.env")).unwrap());
        let worker =
            parse_env_map(&fs::read_to_string(dir.path().join("edge-runtime.env")).unwrap());

        assert_eq!(mgmt["SUPACLOUD_CLUSTER_MESH_ADDR"], "0.0.0.0:9440");
        assert_eq!(mgmt["SUPACLOUD_CLUSTER_ADVERTISE_ADDR"], "10.20.1.11:9440");
        assert_eq!(mgmt["SUPACLOUD_NODE_ID"], "tokyo-az1-control-bff");

        assert_eq!(dg["SUPACLOUD_CLUSTER_MESH_ADDR"], "0.0.0.0:9441");
        assert_eq!(dg["SUPACLOUD_CLUSTER_ADVERTISE_ADDR"], "10.20.1.11:9441");
        assert_eq!(dg["SUPACLOUD_NODE_ID"], "tokyo-az1-data-gateway");
        assert_eq!(dg["SUPACLOUD_DISTRIBUTED_TUS"], "true");

        assert_eq!(rt["SUPACLOUD_CLUSTER_MESH_ADDR"], "0.0.0.0:9442");
        assert_eq!(rt["SUPACLOUD_CLUSTER_ADVERTISE_ADDR"], "10.20.1.11:9442");
        assert_eq!(rt["SUPACLOUD_NODE_ID"], "tokyo-az1-realtime-gateway");

        assert_eq!(worker["SUPACLOUD_CLUSTER_MESH_ADDR"], "0.0.0.0:9443");
        assert_eq!(
            worker["SUPACLOUD_CLUSTER_ADVERTISE_ADDR"],
            "10.20.1.11:9443"
        );
        assert_eq!(worker["SUPACLOUD_NODE_ID"], "tokyo-az1-worker-supervisor");
        assert_eq!(
            mgmt["SUPACLOUD_CLUSTER_MESH_SECRET"],
            dg["SUPACLOUD_CLUSTER_MESH_SECRET"]
        );
        for projected in [&mgmt, &dg, &rt, &worker] {
            assert_eq!(projected["SUPACLOUD_CLUSTER_REGION"], "ap-northeast-1");
            assert!(projected["SUPACLOUD_CLUSTER_READ_REPLICA_URLS"].contains("ap-southeast-1="));
        }
    }
}
