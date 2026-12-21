//! Air-gapped host install configuration planner, cryptographic secret minting, and atomic `0600` `.env` generation.
//!
//! Configuration/planning utility only. `install.sh`, `setup.sh`, and
//! `scripts/lib/install_config.sh` remain the authoritative install flow.

use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::IpAddr;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

pub const MIN_SUPPORTED_PG_MAJOR: u8 = 18;
pub const DEFAULT_PIGSTY_PG_MAJOR: u8 = 19;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StorageBackendKind {
    Juicefs,
    Minio,
    Garage,
    Rustfs,
    External,
}

impl StorageBackendKind {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "juicefs" => Ok(Self::Juicefs),
            "minio" => Ok(Self::Minio),
            "garage" => Ok(Self::Garage),
            "rustfs" => Ok(Self::Rustfs),
            "external" => Ok(Self::External),
            other => Err(format!(
                "unsupported S3 storage backend '{other}'; expected juicefs|minio|garage|rustfs|external"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Juicefs => "juicefs",
            Self::Minio => "minio",
            Self::Garage => "garage",
            Self::Rustfs => "rustfs",
            Self::External => "external",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInstallOptions {
    pub internal_ip: String,
    pub public_domain: Option<String>,
    pub studio_domain: Option<String>,
    pub storage_backend: StorageBackendKind,
    pub unified_password: Option<String>,
    pub pg_major: u8,
    pub edge_runtime_mode: String,
    pub migrate_legacy_supabase_compose: bool,
    pub etc_dir: PathBuf,
    pub opt_dir: PathBuf,
}

impl Default for HostInstallOptions {
    fn default() -> Self {
        Self {
            internal_ip: "127.0.0.1".to_owned(),
            public_domain: None,
            studio_domain: None,
            storage_backend: StorageBackendKind::Juicefs,
            unified_password: None,
            pg_major: DEFAULT_PIGSTY_PG_MAJOR,
            edge_runtime_mode: "external".to_owned(),
            migrate_legacy_supabase_compose: false,
            etc_dir: PathBuf::from("/etc/supabase"),
            opt_dir: PathBuf::from("/opt/supacloud"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MintedInstallSecrets {
    pub jwt_secret: String,
    pub anon_key: String,
    pub service_role_key: String,
    pub publishable_key: String,
    pub secret_key: String,
    pub postgres_password: String,
    pub dashboard_password: String,
    pub s3_access_key: String,
    pub s3_secret_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SupabaseRoleJwtClaims {
    role: String,
    iss: String,
    iat: u64,
    exp: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInstallPlan {
    pub internal_ip: String,
    pub api_domain: String,
    pub studio_domain: String,
    pub pg_major: u8,
    pub storage_backend: StorageBackendKind,
    pub edge_runtime_mode: String,
    pub migrate_legacy_supabase_compose: bool,
    pub env_files: BTreeMap<String, BTreeMap<String, String>>,
}

pub fn derive_base_domain(domain: &str) -> &str {
    let trimmed = domain.trim();
    if let Some(rest) = trimmed.strip_prefix("api.") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("studio.") {
        rest
    } else {
        trimmed
    }
}

pub fn derive_studio_domain(api_domain: Option<&str>, internal_ip: &str) -> String {
    match api_domain.map(str::trim).filter(|s| !s.is_empty()) {
        Some(api) => format!("studio.{}", derive_base_domain(api)),
        None => format!("studio.{internal_ip}.nip.io"),
    }
}

pub fn derive_api_domain(api_domain: Option<&str>, internal_ip: &str) -> String {
    match api_domain.map(str::trim).filter(|s| !s.is_empty()) {
        Some(api) => api.to_owned(),
        None => format!("api.{internal_ip}.nip.io"),
    }
}

fn random_hex(rng: &SystemRandom, byte_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; byte_len];
    rng.fill(&mut buf)
        .map_err(|_| "OS CSPRNG entropy failure while minting host secrets".to_owned())?;
    Ok(hex::encode(buf))
}

pub fn mint_install_secrets(
    unified_password: Option<&str>,
) -> Result<MintedInstallSecrets, String> {
    let rng = SystemRandom::new();
    let jwt_secret = random_hex(&rng, 32)?;
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1_766_000_000);
    let ten_years = now_secs.saturating_add(10 * 365 * 86_400);

    let header = Header::new(Algorithm::HS256);
    let key = EncodingKey::from_secret(jwt_secret.as_bytes())
        .map_err(|e| format!("invalid JWT secret: {e}"))?;
    let anon_key = encode(
        &header,
        &SupabaseRoleJwtClaims {
            role: "anon".to_owned(),
            iss: "supabase".to_owned(),
            iat: now_secs,
            exp: ten_years,
        },
        &key,
    )
    .map_err(|e| format!("failed to mint anon JWT: {e}"))?;

    let service_role_key = encode(
        &header,
        &SupabaseRoleJwtClaims {
            role: "service_role".to_owned(),
            iss: "supabase".to_owned(),
            iat: now_secs,
            exp: ten_years,
        },
        &key,
    )
    .map_err(|e| format!("failed to mint service_role JWT: {e}"))?;

    let base_pw = match unified_password.map(str::trim).filter(|s| !s.is_empty()) {
        Some(pw) => {
            validate_env_value("UNIFIED_PASSWORD", pw)?;
            if pw.len() < 12 {
                return Err("password must be at least 12 characters".to_owned());
            }
            pw.to_owned()
        }
        None => random_hex(&rng, 18)?,
    };

    Ok(MintedInstallSecrets {
        jwt_secret,
        anon_key,
        service_role_key,
        publishable_key: format!("sb_publishable_{}", random_hex(&rng, 16)?),
        secret_key: format!("sb_secret_{}", random_hex(&rng, 24)?),
        postgres_password: base_pw.clone(),
        dashboard_password: base_pw,
        s3_access_key: format!("supacloud_{}", random_hex(&rng, 8)?),
        s3_secret_key: random_hex(&rng, 24)?,
    })
}

pub fn validate_env_value(key: &str, value: &str) -> Result<(), String> {
    if value.chars().any(|c| c == '\n' || c == '\r' || c == '\0') {
        return Err(format!(
            "env key '{key}' contains forbidden control/newline characters"
        ));
    }
    Ok(())
}

pub fn build_host_install_plan(
    opts: &HostInstallOptions,
    secrets: &MintedInstallSecrets,
) -> Result<HostInstallPlan, String> {
    if opts.pg_major < MIN_SUPPORTED_PG_MAJOR {
        return Err(format!(
            "PG_VERSION={} is unsupported; SupaCloud requires PostgreSQL >= {}",
            opts.pg_major, MIN_SUPPORTED_PG_MAJOR
        ));
    }
    opts.internal_ip
        .parse::<IpAddr>()
        .map_err(|_| format!("invalid INTERNAL_IP '{}'", opts.internal_ip))?;

    if opts.edge_runtime_mode != "embedded" && opts.edge_runtime_mode != "external" {
        return Err(format!(
            "invalid EDGE_RUNTIME '{}'; expected embedded|external",
            opts.edge_runtime_mode
        ));
    }

    let api_domain = derive_api_domain(opts.public_domain.as_deref(), &opts.internal_ip);
    let studio_domain = opts
        .studio_domain
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| derive_studio_domain(opts.public_domain.as_deref(), &opts.internal_ip));

    validate_env_value("SUPABASE_PUBLIC_DOMAIN", &api_domain)?;
    validate_env_value("SUPABASE_STUDIO_DOMAIN", &studio_domain)?;

    let mut install_env = BTreeMap::new();
    install_env.insert("INTERNAL_IP".to_owned(), opts.internal_ip.clone());
    install_env.insert("SUPABASE_PUBLIC_DOMAIN".to_owned(), api_domain.clone());
    install_env.insert("SUPABASE_STUDIO_DOMAIN".to_owned(), studio_domain.clone());
    install_env.insert("PG_VERSION".to_owned(), opts.pg_major.to_string());
    install_env.insert(
        "S3_STORAGE_TYPE".to_owned(),
        opts.storage_backend.as_str().to_owned(),
    );
    install_env.insert("EDGE_RUNTIME".to_owned(), opts.edge_runtime_mode.clone());
    install_env.insert("DASHBOARD_USERNAME".to_owned(), "supabase".to_owned());
    install_env.insert(
        "DASHBOARD_PASSWORD".to_owned(),
        secrets.dashboard_password.clone(),
    );
    install_env.insert(
        "POSTGRES_PASSWORD".to_owned(),
        secrets.postgres_password.clone(),
    );
    install_env.insert(
        "SUPACLOUD_MIGRATE_LEGACY_SUPABASE_COMPOSE".to_owned(),
        opts.migrate_legacy_supabase_compose.to_string(),
    );

    let mut jwt_env = BTreeMap::new();
    jwt_env.insert("JWT_SECRET".to_owned(), secrets.jwt_secret.clone());
    jwt_env.insert("ANON_KEY".to_owned(), secrets.anon_key.clone());
    jwt_env.insert(
        "SERVICE_ROLE_KEY".to_owned(),
        secrets.service_role_key.clone(),
    );
    jwt_env.insert(
        "SUPABASE_PUBLISHABLE_KEY".to_owned(),
        secrets.publishable_key.clone(),
    );
    jwt_env.insert("SUPABASE_SECRET_KEY".to_owned(), secrets.secret_key.clone());

    let mut mgmt_env = BTreeMap::new();
    mgmt_env.insert(
        "SUPACLOUD_DATABASE_URL".to_owned(),
        format!(
            "postgresql://postgres:{}@{}:5432/supacloud_meta",
            secrets.postgres_password, opts.internal_ip
        ),
    );
    mgmt_env.insert("SUPACLOUD_API_PORT".to_owned(), "8090".to_owned());
    mgmt_env.insert(
        "S3_STORAGE_TYPE".to_owned(),
        opts.storage_backend.as_str().to_owned(),
    );
    mgmt_env.insert("S3_ACCESS_KEY".to_owned(), secrets.s3_access_key.clone());
    mgmt_env.insert("S3_SECRET_KEY".to_owned(), secrets.s3_secret_key.clone());

    let mut edge_env = BTreeMap::new();
    edge_env.insert("EDGE_SUPERVISOR_HOST".to_owned(), "127.0.0.1".to_owned());
    edge_env.insert("EDGE_SUPERVISOR_PORT".to_owned(), "9005".to_owned());
    edge_env.insert(
        "EDGE_FUNCTIONS_DIR".to_owned(),
        opts.opt_dir
            .join("functions")
            .to_string_lossy()
            .into_owned(),
    );
    edge_env.insert("JWT_SECRET".to_owned(), secrets.jwt_secret.clone());

    let mut env_files = BTreeMap::new();
    env_files.insert("install.env".to_owned(), install_env);
    env_files.insert("jwt-keys.env".to_owned(), jwt_env);
    env_files.insert("management-api.env".to_owned(), mgmt_env);
    env_files.insert("edge-runtime.env".to_owned(), edge_env);

    Ok(HostInstallPlan {
        internal_ip: opts.internal_ip.clone(),
        api_domain,
        studio_domain,
        pg_major: opts.pg_major,
        storage_backend: opts.storage_backend,
        edge_runtime_mode: opts.edge_runtime_mode.clone(),
        migrate_legacy_supabase_compose: opts.migrate_legacy_supabase_compose,
        env_files,
    })
}

pub fn render_env_map(entries: &BTreeMap<String, String>) -> Result<String, String> {
    let mut out = String::from("# Generated atomically by supacloud-installer (mode 0600)\n");
    for (k, v) in entries {
        validate_env_value(k, v)?;
        let escaped = v.replace('\\', "\\\\").replace('"', "\\\"");
        out.push_str(&format!("{k}=\"{escaped}\"\n"));
    }
    Ok(out)
}

pub fn write_atomic_env_file(
    path: &Path,
    entries: &BTreeMap<String, String>,
) -> Result<(), String> {
    let rendered = render_env_map(entries)?;
    let parent = path.parent().ok_or_else(|| {
        format!(
            "target env path '{}' has no parent directory",
            path.display()
        )
    })?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("failed to create directory '{}': {e}", parent.display()))?;
    let tmp_path = parent.join(format!(
        ".{}.tmp.{}",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("supacloud.env"),
        uuid::Uuid::new_v4()
    ));

    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        open_opts.mode(0o600);
    }
    let mut file = open_opts.open(&tmp_path).map_err(|e| {
        format!(
            "failed to create temp env file '{}': {e}",
            tmp_path.display()
        )
    })?;
    file.write_all(rendered.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|e| {
            format!(
                "failed to write temp env file '{}': {e}",
                tmp_path.display()
            )
        })?;
    drop(file);

    fs::rename(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!(
            "failed to atomically rename '{}' -> '{}': {e}",
            tmp_path.display(),
            path.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_pg18_minimum_and_mints_verified_env_files() {
        let secrets = mint_install_secrets(Some("StrongPass#2026")).unwrap();
        assert!(secrets.publishable_key.starts_with("sb_publishable_"));
        assert!(secrets.secret_key.starts_with("sb_secret_"));

        let bad_opts = HostInstallOptions {
            pg_major: 17,
            ..HostInstallOptions::default()
        };
        assert!(build_host_install_plan(&bad_opts, &secrets).is_err());

        let opts = HostInstallOptions {
            internal_ip: "10.20.30.40".to_owned(),
            public_domain: Some("api.cloud.example.com".to_owned()),
            storage_backend: StorageBackendKind::Rustfs,
            ..HostInstallOptions::default()
        };
        let plan = build_host_install_plan(&opts, &secrets).unwrap();
        assert_eq!(plan.studio_domain, "studio.cloud.example.com");
        assert_eq!(plan.pg_major, 19);

        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("install.env");
        write_atomic_env_file(&target, &plan.env_files["install.env"]).unwrap();
        let text = fs::read_to_string(&target).unwrap();
        assert!(text.contains("S3_STORAGE_TYPE=\"rustfs\""));
    }
}
