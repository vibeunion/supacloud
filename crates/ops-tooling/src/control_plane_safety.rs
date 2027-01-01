//! Control-plane upgrade database snapshot backup, receipt verification, and restore safety.
//!
//! Replaces `packages/management-api/src/control-plane-upgrade-safety.ts`
//! using 100% safe `#![forbid(unsafe_code)]` Rust.

use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::LazyLock;
use supacloud_opsd::tokio_postgres::{self, NoTls};
use url::Url;
use uuid::Uuid;

pub const DEFAULT_CONTROL_PLANE_BACKUP_ROOT: &str =
    "/var/lib/supacloud/backups/control-plane-upgrades";
pub const CONTROL_PLANE_SAFETY_SCHEMA: &str = "supacloud.control-plane-upgrade-safety.v1";
const BACKUP_RETENTION_LIMIT: usize = 5;
const MAX_RECEIPT_BYTES: usize = 8 * 1024;

static PG_IDENT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_.-]{0,62}$").expect("pg ident regex"));
static BACKUP_ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^control-plane-\d{8}T\d{6}Z-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        .expect("backup id regex")
});
static SHA256_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").expect("sha256 regex"));
static SNAPSHOT_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[0-9A-F]{8}-[0-9A-F]{8}-\d+$").expect("snapshot regex"));

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlPlaneDatabaseIdentity {
    pub system_identifier: String,
    pub database_oid: String,
    pub database_name: String,
    pub database_owner: String,
}

pub fn control_plane_database_fingerprint(id: &ControlPlaneDatabaseIdentity) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"supacloud.control-plane-database-identity.v1\0");
    hasher.update(
        [
            id.system_identifier.as_str(),
            id.database_oid.as_str(),
            id.database_name.as_str(),
            id.database_owner.as_str(),
        ]
        .join("\0")
        .as_bytes(),
    );
    hex::encode(hasher.finalize())
}

pub async fn inspect_control_plane_database_identity_pg(
    client: &tokio_postgres::Client,
) -> Result<ControlPlaneDatabaseIdentity, String> {
    let row = client
        .query_one(
            "SELECT (pg_control_system()).system_identifier::text AS system_identifier,
                    database.oid::text AS database_oid,
                    database.datname::text AS database_name,
                    pg_get_userbyid(database.datdba)::text AS database_owner
             FROM pg_database AS database
             WHERE database.datname = current_database()",
            &[],
        )
        .await
        .map_err(|e| format!("Control-plane physical database identity is unavailable: {e}"))?;

    let sys_id: String = row.get("system_identifier");
    let db_oid: String = row.get("database_oid");
    let db_name: String = row.get("database_name");
    let db_owner: String = row.get("database_owner");

    if sys_id.is_empty()
        || !sys_id.chars().all(|c| c.is_ascii_digit())
        || db_oid.is_empty()
        || !db_oid.chars().all(|c| c.is_ascii_digit())
        || db_name.is_empty()
        || db_name.len() > 63
        || db_owner.is_empty()
        || db_owner.len() > 63
    {
        return Err("Control-plane physical database identity is invalid".to_owned());
    }

    Ok(ControlPlaneDatabaseIdentity {
        system_identifier: sys_id,
        database_oid: db_oid,
        database_name: db_name,
        database_owner: db_owner,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DatabaseTarget {
    pub database: String,
    pub hostname: String,
    pub password: String,
    pub port: u16,
    pub username: String,
}

pub fn parse_database_target(database_url: &str) -> Result<DatabaseTarget, String> {
    let parsed = Url::parse(database_url)
        .map_err(|_| "Control-plane backup requires a PostgreSQL DATABASE_URL".to_owned())?;
    if !matches!(parsed.scheme(), "postgres" | "postgresql") {
        return Err("Control-plane backup requires a PostgreSQL DATABASE_URL".to_owned());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Control-plane backup DATABASE_URL is incomplete".to_owned());
    }
    let Some(hostname) = parsed.host_str().filter(|h| !h.is_empty()) else {
        return Err("Control-plane backup DATABASE_URL is incomplete".to_owned());
    };
    let port = parsed.port().unwrap_or(5432);
    let database = percent_encoding::percent_decode_str(parsed.path().trim_start_matches('/'))
        .decode_utf8()
        .map_err(|_| "Control-plane backup DATABASE_URL is incomplete".to_owned())?
        .into_owned();
    let username = percent_encoding::percent_decode_str(parsed.username())
        .decode_utf8()
        .map_err(|_| "Control-plane backup DATABASE_URL is incomplete".to_owned())?
        .into_owned();
    let password = percent_encoding::percent_decode_str(parsed.password().unwrap_or(""))
        .decode_utf8()
        .map_err(|_| "Control-plane backup DATABASE_URL is incomplete".to_owned())?
        .into_owned();

    if !PG_IDENT_RE.is_match(&database) || !PG_IDENT_RE.is_match(&username) || port == 0 {
        return Err("Control-plane backup DATABASE_URL is incomplete".to_owned());
    }

    Ok(DatabaseTarget {
        database,
        hostname: hostname.to_owned(),
        password,
        port,
        username,
    })
}

pub fn database_target_fingerprint(target: &DatabaseTarget) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("{}\0{}\0{}", target.hostname, target.port, target.database).as_bytes());
    hex::encode(hasher.finalize())
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlPlaneMigrationCandidates {
    pub deprecated_webhook_secrets: i64,
    pub legacy_deployment_history_rows: i64,
    pub legacy_project_config_rows: i64,
    pub opaque_key_backfill_projects: i64,
    pub stored_secret_values: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlPlaneUpgradeSafetyEvidence {
    pub schema: String,
    pub backup_id: String,
    pub backup_directory: String,
    pub bytes: u64,
    pub candidate_counts: ControlPlaneMigrationCandidates,
    pub completed_at: String,
    pub current_key_checkpoint_present: bool,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iam_backup_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iam_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iam_sha256: Option<String>,
}

pub fn validate_safety_receipt_json(
    raw: &str,
) -> Result<ControlPlaneUpgradeSafetyEvidence, String> {
    if raw.is_empty() || raw.len() > MAX_RECEIPT_BYTES {
        return Err("Control-plane safety receipt exceeds size bounds".to_owned());
    }
    let receipt: ControlPlaneUpgradeSafetyEvidence = serde_json::from_str(raw)
        .map_err(|e| format!("Invalid control-plane safety receipt JSON: {e}"))?;
    if receipt.schema != CONTROL_PLANE_SAFETY_SCHEMA {
        return Err("Control-plane safety receipt schema mismatch".to_owned());
    }
    if !BACKUP_ID_RE.is_match(&receipt.backup_id) {
        return Err("Control-plane safety receipt backup_id is invalid".to_owned());
    }
    if !Path::new(&receipt.backup_directory).is_absolute()
        || receipt.bytes == 0
        || !SHA256_RE.is_match(&receipt.sha256)
    {
        return Err("Control-plane safety receipt contains invalid fields".to_owned());
    }
    if receipt.iam_backup_file.is_some()
        || receipt.iam_bytes.is_some()
        || receipt.iam_sha256.is_some()
    {
        let valid_iam = receipt.iam_backup_file.as_deref() == Some("iam-plane.pgdump")
            && receipt.iam_bytes.is_some_and(|b| b > 0)
            && receipt
                .iam_sha256
                .as_deref()
                .is_some_and(|h| SHA256_RE.is_match(h));
        if !valid_iam {
            return Err(
                "Control-plane safety receipt contains invalid IAM backup fields".to_owned(),
            );
        }
    }
    Ok(receipt)
}

fn sha256_file(path: &Path) -> Result<(u64, String), String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        total += n as u64;
        hasher.update(&buf[..n]);
    }
    Ok((total, hex::encode(hasher.finalize())))
}

pub fn prune_old_backups(backup_root: &Path, keep: usize) -> Result<Vec<String>, String> {
    if !backup_root.exists() {
        return Ok(Vec::new());
    }
    let mut dirs: Vec<String> = fs::read_dir(backup_root)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| BACKUP_ID_RE.is_match(name))
        .collect();
    dirs.sort();
    let mut removed = Vec::new();
    if dirs.len() > keep {
        let remove_count = dirs.len() - keep;
        for old in dirs.into_iter().take(remove_count) {
            let p = backup_root.join(&old);
            fs::remove_dir_all(&p).map_err(|e| e.to_string())?;
            removed.push(old);
        }
    }
    Ok(removed)
}

async fn count_if_table_exists(
    client: &tokio_postgres::Client,
    table: &str,
    count_sql: &str,
) -> Result<i64, String> {
    let reg = client
        .query_one(
            "SELECT to_regclass($1) IS NOT NULL AS present",
            &[&format!("public.{table}")],
        )
        .await
        .map_err(|e| e.to_string())?;
    let present: bool = reg.get("present");
    if !present {
        return Ok(0);
    }
    let row = client
        .query_one(count_sql, &[])
        .await
        .map_err(|e| e.to_string())?;
    Ok(row.get::<_, i64>(0))
}

pub async fn execute_control_plane_upgrade_preflight_and_backup(
    database_url: &str,
    backup_root: &Path,
) -> Result<(String, String, ControlPlaneUpgradeSafetyEvidence), String> {
    let iam_dsn = std::env::var("SUPACLOUD_IAM_DATABASE_URL")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    execute_control_plane_and_iam_upgrade_preflight_and_backup(
        database_url,
        iam_dsn.as_deref(),
        backup_root,
    )
    .await
}

pub async fn execute_control_plane_and_iam_upgrade_preflight_and_backup(
    database_url: &str,
    iam_database_url: Option<&str>,
    backup_root: &Path,
) -> Result<(String, String, ControlPlaneUpgradeSafetyEvidence), String> {
    let target = parse_database_target(database_url)?;
    let _target_fp = database_target_fingerprint(&target);

    let (client, connection) = tokio_postgres::connect(database_url, NoTls)
        .await
        .map_err(|e| format!("Failed to connect to control-plane DATABASE_URL: {e}"))?;
    tokio::spawn(async move {
        let _ = connection.await;
    });

    client
        .batch_execute("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .await
        .map_err(|e| e.to_string())?;

    let snap_row = client
        .query_one("SELECT pg_export_snapshot()::text AS snapshot_id", &[])
        .await
        .map_err(|e| e.to_string())?;
    let snapshot_id: String = snap_row.get("snapshot_id");
    if !SNAPSHOT_ID_RE.is_match(&snapshot_id) {
        return Err("Exported PostgreSQL snapshot identifier is invalid".to_owned());
    }

    let db_identity = inspect_control_plane_database_identity_pg(&client).await?;
    let db_fingerprint = control_plane_database_fingerprint(&db_identity);

    let candidates = ControlPlaneMigrationCandidates {
        deprecated_webhook_secrets: count_if_table_exists(
            &client,
            "project_webhooks",
            "SELECT count(*)::bigint FROM public.project_webhooks",
        )
        .await
        .unwrap_or(0),
        legacy_deployment_history_rows: count_if_table_exists(
            &client,
            "deployment_history",
            "SELECT count(*)::bigint FROM public.deployment_history",
        )
        .await
        .unwrap_or(0),
        legacy_project_config_rows: count_if_table_exists(
            &client,
            "projects",
            "SELECT count(*)::bigint FROM public.projects WHERE config IS NOT NULL",
        )
        .await
        .unwrap_or(0),
        opaque_key_backfill_projects: count_if_table_exists(
            &client,
            "projects",
            "SELECT count(*)::bigint FROM public.projects WHERE deleted_at IS NULL",
        )
        .await
        .unwrap_or(0),
        stored_secret_values: count_if_table_exists(
            &client,
            "project_secrets",
            "SELECT count(*)::bigint FROM public.project_secrets",
        )
        .await
        .unwrap_or(0),
    };

    let checkpoint_present = count_if_table_exists(
        &client,
        "platform_settings",
        "SELECT count(*)::bigint FROM public.platform_settings WHERE key = 'secrets_encryption_key_checkpoint'",
    )
    .await
    .unwrap_or(0)
        > 0;

    fs::create_dir_all(backup_root).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    let _ = fs::set_permissions(backup_root, fs::Permissions::from_mode(0o700));

    let now_ts = jiff::Timestamp::now();
    let compact_utc = now_ts.strftime("%Y%m%dT%H%M%SZ").to_string();
    let backup_id = format!("control-plane-{compact_utc}-{}", Uuid::new_v4());
    let backup_dir = backup_root.join(&backup_id);
    fs::create_dir(&backup_dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    fs::set_permissions(&backup_dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| e.to_string())?;

    let dump_path = backup_dir.join("control-plane.pgdump");
    let pg_dump_bin = ["/usr/bin/pg_dump", "/usr/local/bin/pg_dump"]
        .into_iter()
        .find(|p| Path::new(p).exists())
        .unwrap_or("pg_dump");

    let dump_out = Command::new(pg_dump_bin)
        .args([
            "--format=custom",
            "--no-owner",
            "--no-privileges",
            &format!("--snapshot={snapshot_id}"),
            "-h",
            &target.hostname,
            "-p",
            &target.port.to_string(),
            "-U",
            &target.username,
            "-d",
            &target.database,
            "-f",
            &dump_path.to_string_lossy(),
        ])
        .env("PGPASSWORD", &target.password)
        .output()
        .map_err(|e| {
            let _ = fs::remove_dir_all(&backup_dir);
            format!("Failed to invoke pg_dump: {e}")
        })?;

    let _ = client.batch_execute("COMMIT").await;

    if !dump_out.status.success() {
        let _ = fs::remove_dir_all(&backup_dir);
        return Err("Control-plane pg_dump failed".to_owned());
    }
    #[cfg(unix)]
    let _ = fs::set_permissions(&dump_path, fs::Permissions::from_mode(0o600));

    let (bytes, sha256) = sha256_file(&dump_path)?;
    if bytes == 0 {
        let _ = fs::remove_dir_all(&backup_dir);
        return Err("Control-plane pg_dump produced an empty archive".to_owned());
    }

    let mut iam_backup_file = None;
    let mut iam_bytes = None;
    let mut iam_sha256 = None;
    if let Some(iam_dsn) = iam_database_url.map(str::trim).filter(|s| !s.is_empty()) {
        let iam_target = parse_database_target(iam_dsn)?;
        let iam_dump_path = backup_dir.join("iam-plane.pgdump");
        let iam_out = Command::new(pg_dump_bin)
            .args([
                "--format=custom",
                "--no-owner",
                "--no-privileges",
                "-h",
                &iam_target.hostname,
                "-p",
                &iam_target.port.to_string(),
                "-U",
                &iam_target.username,
                "-d",
                &iam_target.database,
                "-f",
                &iam_dump_path.to_string_lossy(),
            ])
            .env("PGPASSWORD", &iam_target.password)
            .output()
            .map_err(|e| {
                let _ = fs::remove_dir_all(&backup_dir);
                format!("Failed to invoke pg_dump for supacloud_iam: {e}")
            })?;
        if !iam_out.status.success() {
            let _ = fs::remove_dir_all(&backup_dir);
            return Err("Control-plane supacloud_iam pg_dump failed".to_owned());
        }
        #[cfg(unix)]
        let _ = fs::set_permissions(&iam_dump_path, fs::Permissions::from_mode(0o600));
        let (ibytes, isha) = sha256_file(&iam_dump_path)?;
        if ibytes == 0 {
            let _ = fs::remove_dir_all(&backup_dir);
            return Err("Control-plane supacloud_iam pg_dump produced an empty archive".to_owned());
        }
        iam_backup_file = Some("iam-plane.pgdump".to_owned());
        iam_bytes = Some(ibytes);
        iam_sha256 = Some(isha);
    }

    let evidence = ControlPlaneUpgradeSafetyEvidence {
        schema: CONTROL_PLANE_SAFETY_SCHEMA.to_owned(),
        backup_id,
        backup_directory: backup_dir.to_string_lossy().into_owned(),
        bytes,
        candidate_counts: candidates,
        completed_at: now_ts.to_string(),
        current_key_checkpoint_present: checkpoint_present,
        sha256,
        iam_backup_file,
        iam_bytes,
        iam_sha256,
    };

    let receipt_path = backup_dir.join("receipt.json");
    fs::write(
        &receipt_path,
        serde_json::to_vec_pretty(&evidence).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    let _ = fs::set_permissions(&receipt_path, fs::Permissions::from_mode(0o600));

    let _ = prune_old_backups(backup_root, BACKUP_RETENTION_LIMIT);
    Ok((db_fingerprint, snapshot_id, evidence))
}

pub async fn run_control_plane_safety_cli(args: &[String]) -> Result<(), String> {
    match args.first().map(String::as_str).unwrap_or("") {
        "preflight" => {
            let dsn = std::env::var("DATABASE_URL")
                .map_err(|_| "DATABASE_URL is required for control-plane-safety preflight".to_owned())?;
            let root = args
                .get(1)
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(DEFAULT_CONTROL_PLANE_BACKUP_ROOT));
            let (fingerprint, snapshot_id, evidence) =
                execute_control_plane_upgrade_preflight_and_backup(&dsn, &root).await?;
            let out = serde_json::json!({
                "databaseFingerprint": fingerprint,
                "snapshotId": snapshot_id,
                "evidence": evidence,
            });
            println!("{}", serde_json::to_string(&out).unwrap());
            Ok(())
        }
        "validate-receipt" => {
            let Some(receipt_file) = args.get(1) else {
                return Err(
                    "usage: supacloud-platformd control-plane-safety validate-receipt <receipt.json>"
                        .to_owned(),
                );
            };
            let raw = fs::read_to_string(receipt_file).map_err(|e| e.to_string())?;
            let receipt = validate_safety_receipt_json(&raw)?;
            println!("{}", serde_json::to_string(&receipt).unwrap());
            Ok(())
        }
        other => Err(format!(
            "usage: supacloud-platformd control-plane-safety <preflight|validate-receipt> (got '{other}')"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn validates_dsn_fingerprints_receipts_and_prunes_old_backups() {
        let target =
            parse_database_target("postgresql://supa_admin:s3cr3t@127.0.0.1:5432/supacloud")
                .expect("valid DSN should parse");
        assert_eq!(target.database, "supacloud");
        assert_eq!(database_target_fingerprint(&target).len(), 64);

        assert!(parse_database_target(
            "postgresql://supa_admin:pw@127.0.0.1:5432/supacloud?sslmode=disable"
        )
        .is_err());

        let id = ControlPlaneDatabaseIdentity {
            system_identifier: "7382910293847182930".to_owned(),
            database_oid: "16384".to_owned(),
            database_name: "supacloud".to_owned(),
            database_owner: "postgres".to_owned(),
        };
        assert_eq!(control_plane_database_fingerprint(&id).len(), 64);

        let backup_id = format!("control-plane-20261220T060000Z-{}", Uuid::new_v4());
        let evidence = ControlPlaneUpgradeSafetyEvidence {
            schema: CONTROL_PLANE_SAFETY_SCHEMA.to_owned(),
            backup_id: backup_id.clone(),
            backup_directory: format!("/var/lib/supacloud/backups/{backup_id}"),
            bytes: 4096,
            candidate_counts: ControlPlaneMigrationCandidates::default(),
            completed_at: "2026-12-20T06:00:00Z".to_owned(),
            current_key_checkpoint_present: true,
            sha256: "a".repeat(64),
            iam_backup_file: Some("iam-plane.pgdump".to_owned()),
            iam_bytes: Some(2048),
            iam_sha256: Some("b".repeat(64)),
        };
        let raw = serde_json::to_string(&evidence).unwrap();
        let validated = validate_safety_receipt_json(&raw).expect("receipt must validate");
        assert_eq!(validated.backup_id, backup_id);

        let dir = tempdir().unwrap();
        for idx in 1..=7 {
            let name = format!("control-plane-20261220T06000{idx}Z-{}", Uuid::new_v4());
            fs::create_dir(dir.path().join(name)).unwrap();
        }
        let pruned = prune_old_backups(dir.path(), 5).unwrap();
        assert_eq!(pruned.len(), 2);
    }
}
