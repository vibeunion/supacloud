//! Batch SSH diagnostics, tenant `project-create-env` provisioning, and PG18 logical backup/restore planners.
//!
//! Ports `packages/admin/src/shared/tools/{ssh-tools,project-create-env,project-cli-tools,logical-backup-control}.ts`.
//! The TypeScript tools remain authoritative until remote parity tests exist.

use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogicalBackupMode {
    Dump,
    Restore,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogicalBackupPlan {
    pub schema: String,
    pub mode: LogicalBackupMode,
    pub project_ref: String,
    pub pg_major_min: u8,
    pub binary: String,
    pub argv: Vec<String>,
    pub archive_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TenantProjectEnvBundle {
    pub project_ref: String,
    pub db_name: String,
    pub db_authenticator_role: String,
    pub postrust_port: u16,
    pub env_entries: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshDiagnosticProbe {
    pub id: String,
    pub description: String,
    pub argv: Vec<String>,
}

pub fn validate_project_ref(project_ref: &str) -> Result<(), String> {
    let trimmed = project_ref.trim();
    if trimmed.len() < 3 || trimmed.len() > 32 {
        return Err(format!(
            "invalid project_ref '{project_ref}': length must be between 3 and 32"
        ));
    }
    let mut chars = trimmed.chars();
    let first = chars.next().unwrap_or('_');
    if !first.is_ascii_lowercase() {
        return Err(format!(
            "invalid project_ref '{project_ref}': must start with lowercase ASCII letter"
        ));
    }
    if !chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-') {
        return Err(format!(
            "invalid project_ref '{project_ref}': only [a-z0-9_-] allowed"
        ));
    }
    Ok(())
}

pub fn deterministic_tenant_port(project_ref: &str) -> u16 {
    let digest = Sha256::digest(project_ref.as_bytes());
    let raw = u16::from_be_bytes([digest[0], digest[1]]);
    // Allocate in dedicated loopback range 15000..=24999
    15_000 + (raw % 10_000)
}

pub fn render_tenant_project_create_env(
    project_ref: &str,
    pg_host: &str,
    pg_port: u16,
) -> Result<TenantProjectEnvBundle, String> {
    validate_project_ref(project_ref)?;
    if pg_host.trim().is_empty() || pg_host.chars().any(|c| c.is_control() || c == ' ') {
        return Err(format!("invalid PostgreSQL host '{pg_host}'"));
    }

    let rng = SystemRandom::new();
    let mut secret_buf = [0u8; 32];
    rng.fill(&mut secret_buf)
        .map_err(|_| "CSPRNG failure minting tenant secret".to_owned())?;
    let jwt_secret = hex::encode(secret_buf);

    let mut pw_buf = [0u8; 18];
    rng.fill(&mut pw_buf)
        .map_err(|_| "CSPRNG failure minting tenant DB password".to_owned())?;
    let db_password = hex::encode(pw_buf);

    let safe_slug = project_ref.replace('-', "_");
    let db_name = format!("supacloud_{safe_slug}");
    let auth_role = format!("authenticator_{safe_slug}");
    let port = deterministic_tenant_port(project_ref);

    let mut env_entries = BTreeMap::new();
    env_entries.insert("PROJECT_REF".to_owned(), project_ref.to_owned());
    env_entries.insert(
        "PGRST_DB_URI".to_owned(),
        format!("postgresql://{auth_role}:{db_password}@{pg_host}:{pg_port}/{db_name}"),
    );
    env_entries.insert("PGRST_DB_SCHEMAS".to_owned(), "public,storage".to_owned());
    env_entries.insert("PGRST_DB_ANON_ROLE".to_owned(), "anon".to_owned());
    env_entries.insert("PGRST_JWT_SECRET".to_owned(), jwt_secret);
    env_entries.insert("PGRST_SERVER_HOST".to_owned(), "127.0.0.1".to_owned());
    env_entries.insert("PGRST_SERVER_PORT".to_owned(), port.to_string());

    Ok(TenantProjectEnvBundle {
        project_ref: project_ref.to_owned(),
        db_name,
        db_authenticator_role: auth_role,
        postrust_port: port,
        env_entries,
    })
}

pub fn build_pg18_logical_backup_plan(
    mode: LogicalBackupMode,
    project_ref: &str,
    db_uri: &str,
    archive_path: &str,
    schemas: &[String],
) -> Result<LogicalBackupPlan, String> {
    validate_project_ref(project_ref)?;
    if db_uri.trim().is_empty() || db_uri.chars().any(char::is_control) {
        return Err("invalid database URI".to_owned());
    }
    if archive_path.trim().is_empty()
        || archive_path.contains("..")
        || archive_path.chars().any(char::is_control)
    {
        return Err(format!("unsafe archive_path '{archive_path}'"));
    }

    let (binary, mut argv) = match mode {
        LogicalBackupMode::Dump => (
            "pg_dump".to_owned(),
            vec![
                "--format=custom".to_owned(),
                "--compress=zstd:3".to_owned(),
                "--no-owner".to_owned(),
                "--no-privileges".to_owned(),
                format!("--file={archive_path}"),
            ],
        ),
        LogicalBackupMode::Restore => (
            "pg_restore".to_owned(),
            vec![
                "--clean".to_owned(),
                "--if-exists".to_owned(),
                "--no-owner".to_owned(),
                "--no-privileges".to_owned(),
                "--single-transaction".to_owned(),
                format!("--dbname={db_uri}"),
            ],
        ),
    };

    for schema in schemas {
        let s = schema.trim();
        if s.is_empty() || !s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(format!("invalid PostgreSQL schema identifier '{schema}'"));
        }
        argv.push(format!("--schema={s}"));
    }

    match mode {
        LogicalBackupMode::Dump => argv.push(db_uri.to_owned()),
        LogicalBackupMode::Restore => argv.push(archive_path.to_owned()),
    }

    Ok(LogicalBackupPlan {
        schema: "supacloud.pg18-logical-backup.v1".to_owned(),
        mode,
        project_ref: project_ref.to_owned(),
        pg_major_min: 18,
        binary,
        argv,
        archive_path: archive_path.to_owned(),
    })
}

pub fn build_batch_ssh_diagnostic_plan() -> Vec<SshDiagnosticProbe> {
    vec![
        SshDiagnosticProbe {
            id: "supacloud_status".to_owned(),
            description: "Inspect active SupaCloud release generation and systemd health"
                .to_owned(),
            argv: vec![
                "supacloudctl".to_owned(),
                "status".to_owned(),
                "--json".to_owned(),
            ],
        },
        SshDiagnosticProbe {
            id: "pg18_isready".to_owned(),
            description: "Verify local PostgreSQL 18+ socket readiness".to_owned(),
            argv: vec![
                "pg_isready".to_owned(),
                "-h".to_owned(),
                "127.0.0.1".to_owned(),
                "-p".to_owned(),
                "5432".to_owned(),
            ],
        },
        SshDiagnosticProbe {
            id: "disk_watermarks".to_owned(),
            description: "Inspect /opt/supacloud and PG data filesystem capacity".to_owned(),
            argv: vec![
                "df".to_owned(),
                "-Pk".to_owned(),
                "/opt/supacloud".to_owned(),
                "/var/lib".to_owned(),
            ],
        },
        SshDiagnosticProbe {
            id: "edge_supervisor_health".to_owned(),
            description: "Verify local :9005 Rust Edge Supervisor loopback readiness".to_owned(),
            argv: vec![
                "curl".to_owned(),
                "-fsS".to_owned(),
                "--max-time".to_owned(),
                "3".to_owned(),
                "http://127.0.0.1:9005/health".to_owned(),
            ],
        },
    ]
}
