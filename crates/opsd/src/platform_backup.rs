//! 平台自动备份与智能保留。
//!
//! 每次备份生成一个带清单的目录快照，包含：控制面数据库逻辑转储（pg_dump custom）、
//! 函数元数据及当前活跃版本的不可变制品、租户/运行时配置文件。快照按期滚动保留
//! （最近 N 份 + 小时/日/周/月桶），旧快照和失败临时目录自动清理。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::str::FromStr;
use std::time::SystemTime;

pub const PLATFORM_BACKUP_SCHEMA: &str = "supacloud.platform-backup.v1";
pub const PLATFORM_BACKUP_DIR_ENV: &str = "SUPACLOUD_AUTOBACKUP_DIR";
pub const DEFAULT_PLATFORM_BACKUP_DIR: &str = "/var/lib/supacloud/backups/platform";
pub const DEFAULT_BACKUP_INTERVAL_SECS: u64 = 21_600;
pub const DEFAULT_BACKUP_POLL_SECS: u64 = 300;
pub const DEFAULT_DB_TIMEOUT_SECS: u64 = 900;
pub const DEFAULT_MIN_FREE_BYTES: u64 = 512 * 1024 * 1024;
pub const SNAPSHOT_ID_PREFIX: &str = "platform-";
const TEMP_DIR_PREFIX: &str = ".tmp-";
const MAX_CONFIG_FILE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BackupRetentionPolicy {
    pub keep_recent: usize,
    pub hourly_hours: u64,
    pub daily_days: u64,
    pub weekly_weeks: u64,
    pub monthly_months: u64,
}

impl Default for BackupRetentionPolicy {
    fn default() -> Self {
        Self {
            keep_recent: 4,
            hourly_hours: 48,
            daily_days: 14,
            weekly_weeks: 8,
            monthly_months: 6,
        }
    }
}

impl BackupRetentionPolicy {
    pub fn from_env() -> Self {
        let mut policy = Self::default();
        if let Some(v) = env_u64("SUPACLOUD_AUTOBACKUP_KEEP_RECENT") {
            policy.keep_recent = usize::try_from(v.max(1)).unwrap_or(4);
        }
        if let Some(v) = env_u64("SUPACLOUD_AUTOBACKUP_HOURLY_HOURS") {
            policy.hourly_hours = v;
        }
        if let Some(v) = env_u64("SUPACLOUD_AUTOBACKUP_DAILY_DAYS") {
            policy.daily_days = v;
        }
        if let Some(v) = env_u64("SUPACLOUD_AUTOBACKUP_WEEKLY_WEEKS") {
            policy.weekly_weeks = v;
        }
        if let Some(v) = env_u64("SUPACLOUD_AUTOBACKUP_MONTHLY_MONTHS") {
            policy.monthly_months = v;
        }
        policy
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PgBackRestConfig {
    pub enabled: bool,
    pub manager_script: PathBuf,
    pub config_path: Option<PathBuf>,
    pub stanza: String,
    pub user: String,
    pub bin: String,
}

impl PgBackRestConfig {
    pub fn from_env() -> Self {
        let enabled = env_bool("SUPACLOUD_AUTOBACKUP_PGBACKREST_ENABLED", true);
        let manager_script = std::env::var("SUPACLOUD_BACKUP_MANAGER")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(default_backup_manager_script);
        let config_path = std::env::var("SUPACLOUD_PGBACKREST_CONFIG")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                let default = PathBuf::from("/etc/supabase/pgbackrest.conf");
                default.exists().then_some(default)
            });
        Self {
            enabled,
            manager_script,
            config_path,
            stanza: std::env::var("SUPACLOUD_PGBACKREST_STANZA")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .unwrap_or_else(|| "db-main".to_owned()),
            user: std::env::var("SUPACLOUD_PGBACKREST_USER")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .unwrap_or_else(|| "postgres".to_owned()),
            bin: std::env::var("SUPACLOUD_PGBACKREST_BIN")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .unwrap_or_else(|| "pgbackrest".to_owned()),
        }
    }

    pub fn is_available(&self) -> bool {
        self.enabled
            && self.manager_script.is_file()
            && self.config_path.as_ref().is_some_and(|p| p.is_file())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlatformBackupConfig {
    pub enabled: bool,
    pub backup_root: PathBuf,
    pub functions_root: PathBuf,
    pub snapshot_dir: PathBuf,
    pub tenants_dir: PathBuf,
    pub config_paths: Vec<PathBuf>,
    pub database_url: Option<String>,
    #[serde(default)]
    pub iam_database_url: Option<String>,
    pub interval_secs: u64,
    pub poll_secs: u64,
    pub db_timeout_secs: u64,
    pub min_free_bytes: u64,
    pub pg_dump_bin: Option<String>,
    pub pg_restore_bin: Option<String>,
    #[serde(default)]
    pub storage_root: Option<PathBuf>,
    #[serde(default)]
    pub frontends_root: Option<PathBuf>,
    pub retention: BackupRetentionPolicy,
    pub pgbackrest: PgBackRestConfig,
}

impl PlatformBackupConfig {
    pub fn from_env(functions_root: PathBuf, snapshot_dir: PathBuf) -> Self {
        let tenants_dir = std::env::var("TENANT_CONFIG_DIR")
            .or_else(|_| std::env::var("SUPACLOUD_TENANTS_DIR"))
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/etc/supabase/tenants"));
        let mut config_paths = Vec::new();
        if let Ok(raw) = std::env::var("SUPACLOUD_AUTOBACKUP_CONFIG_PATHS") {
            for entry in raw.split(',').map(str::trim).filter(|v| !v.is_empty()) {
                config_paths.push(PathBuf::from(entry));
            }
        } else {
            config_paths.push(PathBuf::from("/etc/supabase"));
            config_paths.push(snapshot_dir.clone());
            if !tenants_dir.starts_with("/etc/supabase") {
                config_paths.push(tenants_dir.clone());
            }
            config_paths.push(PathBuf::from("/opt/supacloud/config.env"));
        }
        let storage_root = std::env::var("STORAGE_MOUNT_POINT")
            .or_else(|_| std::env::var("SUPACLOUD_STORAGE_DIR"))
            .ok()
            .map(|v| PathBuf::from(v.trim()))
            .filter(|p| p.is_dir())
            .or_else(|| {
                let d = PathBuf::from("/data/storage");
                d.is_dir().then_some(d)
            });
        let frontends_root = std::env::var("SUPACLOUD_FRONTENDS_DIR")
            .ok()
            .map(|v| PathBuf::from(v.trim()))
            .filter(|p| p.is_dir())
            .or_else(|| {
                let d = PathBuf::from("/var/supacloud/frontends");
                d.is_dir().then_some(d)
            });
        Self {
            enabled: env_bool("SUPACLOUD_AUTOBACKUP_ENABLED", true),
            backup_root: std::env::var(PLATFORM_BACKUP_DIR_ENV)
                .ok()
                .filter(|v| !v.trim().is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(DEFAULT_PLATFORM_BACKUP_DIR)),
            functions_root,
            snapshot_dir,
            tenants_dir,
            config_paths,
            database_url: std::env::var("DATABASE_URL")
                .ok()
                .filter(|v| !v.trim().is_empty()),
            iam_database_url: std::env::var("SUPACLOUD_IAM_DATABASE_URL")
                .ok()
                .filter(|v| !v.trim().is_empty()),
            interval_secs: env_u64("SUPACLOUD_AUTOBACKUP_INTERVAL_SECS")
                .unwrap_or(DEFAULT_BACKUP_INTERVAL_SECS)
                .max(60),
            poll_secs: env_u64("SUPACLOUD_AUTOBACKUP_POLL_SECS")
                .unwrap_or(DEFAULT_BACKUP_POLL_SECS)
                .max(30),
            db_timeout_secs: env_u64("SUPACLOUD_AUTOBACKUP_DB_TIMEOUT_SECS")
                .unwrap_or(DEFAULT_DB_TIMEOUT_SECS)
                .max(30),
            min_free_bytes: env_u64("SUPACLOUD_AUTOBACKUP_MIN_FREE_BYTES")
                .unwrap_or(DEFAULT_MIN_FREE_BYTES),
            pg_dump_bin: std::env::var("SUPACLOUD_PG_DUMP_BIN")
                .ok()
                .filter(|v| !v.trim().is_empty()),
            pg_restore_bin: std::env::var("SUPACLOUD_PG_RESTORE_BIN")
                .ok()
                .filter(|v| !v.trim().is_empty()),
            storage_root,
            frontends_root,
            retention: BackupRetentionPolicy::from_env(),
            pgbackrest: PgBackRestConfig::from_env(),
        }
    }
}

fn env_u64(name: &str) -> Option<u64> {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
}

fn env_bool(name: &str, default: bool) -> bool {
    match std::env::var(name) {
        Ok(v) => !matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        ),
        Err(_) => default,
    }
}

fn default_backup_manager_script() -> PathBuf {
    for candidate in [
        "/opt/supacloud/scripts/lib/backup_manager.sh",
        "/usr/local/libexec/supacloud/backup_manager.sh",
        "./scripts/lib/backup_manager.sh",
    ] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return path;
        }
    }
    PathBuf::from("/opt/supacloud/scripts/lib/backup_manager.sh")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotRef {
    pub id: String,
    pub timestamp_ms: i64,
}

pub fn snapshot_id_for_ms(ts_ms: i64) -> Result<String, String> {
    let ts = jiff::Timestamp::from_millisecond(ts_ms).map_err(|e| e.to_string())?;
    Ok(format!(
        "{SNAPSHOT_ID_PREFIX}{}",
        ts.strftime("%Y%m%dT%H%M%SZ")
    ))
}

pub fn snapshot_ms_from_id(id: &str) -> Option<i64> {
    let body = id.strip_prefix(SNAPSHOT_ID_PREFIX)?;
    if body.len() != 16 || !body.ends_with('Z') {
        return None;
    }
    let bytes = body.as_bytes();
    if bytes[8] != b'T' {
        return None;
    }
    let digits_ok = bytes
        .iter()
        .enumerate()
        .all(|(idx, b)| idx == 8 || idx == 15 || b.is_ascii_digit());
    if !digits_ok {
        return None;
    }
    let normalized = format!(
        "{}-{}-{}T{}:{}:{}Z",
        &body[0..4],
        &body[4..6],
        &body[6..8],
        &body[9..11],
        &body[11..13],
        &body[13..15]
    );
    jiff::Timestamp::from_str(&normalized)
        .ok()
        .map(|t| t.as_millisecond())
}

pub fn list_platform_snapshots(root: &Path) -> Vec<SnapshotRef> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut snapshots = Vec::new();
    for entry in entries.flatten() {
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !meta.file_type().is_dir() {
            continue;
        }
        let id = entry.file_name().to_string_lossy().into_owned();
        if let Some(timestamp_ms) = snapshot_ms_from_id(&id) {
            snapshots.push(SnapshotRef { id, timestamp_ms });
        }
    }
    snapshots.sort_by_key(|b| std::cmp::Reverse(b.timestamp_ms));
    snapshots
}

/// 计算应删除的快照：始终保留最新 `keep_recent` 份，并在窗口内保留每
/// 小时/日/周/月桶中最新的一份（GFS 智能保留）。
pub fn select_snapshots_to_delete(
    snapshots: &[SnapshotRef],
    policy: &BackupRetentionPolicy,
    now_ms: i64,
) -> Vec<String> {
    let mut sorted = snapshots.to_vec();
    sorted.sort_by_key(|b| std::cmp::Reverse(b.timestamp_ms));
    let mut keep = BTreeSet::new();
    let keep_recent = policy.keep_recent.max(1);
    for snapshot in sorted.iter().take(keep_recent) {
        keep.insert(snapshot.id.clone());
    }
    let mut seen_buckets: BTreeSet<String> = BTreeSet::new();
    let hour_ms: i64 = 3_600_000;
    let day_ms: i64 = 86_400_000;
    for snapshot in &sorted {
        let age_ms = now_ms.saturating_sub(snapshot.timestamp_ms).max(0);
        let mut buckets = Vec::new();
        if policy.hourly_hours > 0 && age_ms <= policy.hourly_hours as i64 * hour_ms {
            buckets.push(format!("h:{}", snapshot.timestamp_ms / hour_ms));
        }
        if policy.daily_days > 0 && age_ms <= policy.daily_days as i64 * day_ms {
            buckets.push(format!("d:{}", snapshot.timestamp_ms / day_ms));
        }
        if policy.weekly_weeks > 0 && age_ms <= policy.weekly_weeks as i64 * 7 * day_ms {
            buckets.push(format!("w:{}", snapshot.timestamp_ms / (7 * day_ms)));
        }
        if policy.monthly_months > 0 && age_ms <= policy.monthly_months as i64 * 31 * day_ms {
            let month = snapshot
                .id
                .strip_prefix(SNAPSHOT_ID_PREFIX)
                .map(|body| body.chars().take(6).collect::<String>())
                .unwrap_or_default();
            buckets.push(format!("m:{month}"));
        }
        for bucket in buckets {
            if seen_buckets.insert(bucket) {
                keep.insert(snapshot.id.clone());
            }
        }
    }
    sorted
        .into_iter()
        .filter(|snapshot| !keep.contains(&snapshot.id))
        .map(|snapshot| snapshot.id)
        .collect()
}

pub fn prune_platform_snapshots(
    root: &Path,
    policy: &BackupRetentionPolicy,
    now_ms: i64,
) -> Result<Vec<String>, String> {
    let snapshots = list_platform_snapshots(root);
    let to_delete = select_snapshots_to_delete(&snapshots, policy, now_ms);
    let mut removed = Vec::new();
    for id in to_delete {
        let path = root.join(&id);
        fs::remove_dir_all(&path)
            .map_err(|e| format!("remove obsolete backup snapshot {id} failed: {e}"))?;
        removed.push(id);
    }
    cleanup_stale_temp_dirs(root, now_ms)?;
    Ok(removed)
}

fn cleanup_stale_temp_dirs(root: &Path, now_ms: i64) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(root) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(TEMP_DIR_PREFIX) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !meta.file_type().is_dir() {
            continue;
        }
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if now_ms.saturating_sub(modified_ms) > 86_400_000 {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DatabaseBackupEvidence {
    pub provider: String,
    pub file: String,
    pub bytes: u64,
    pub sha256: String,
    pub verified: bool,
    pub database: String,
    pub host: String,
    pub port: u16,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct FunctionsBackupSummary {
    pub project_count: usize,
    pub function_count: usize,
    pub active_version_count: usize,
    pub files: usize,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConfigBackupEntry {
    pub source: String,
    pub target: String,
    pub files: usize,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlatformBackupManifest {
    pub schema: String,
    pub snapshot_id: String,
    pub created_at: String,
    pub hostname: String,
    pub database: DatabaseBackupEvidence,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iam_database: Option<DatabaseBackupEvidence>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tenant_databases: Vec<DatabaseBackupEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage: Option<ConfigBackupEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frontends: Option<ConfigBackupEntry>,
    pub functions: FunctionsBackupSummary,
    pub configs: Vec<ConfigBackupEntry>,
    pub total_files: usize,
    pub total_source_bytes: u64,
    pub retention: BackupRetentionPolicy,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlatformBackupReport {
    pub snapshot_id: String,
    pub path: PathBuf,
    pub manifest: PlatformBackupManifest,
    pub removed_snapshots: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DatabaseTarget {
    host: String,
    port: u16,
    user: String,
    password: String,
    database: String,
    /// 来自 `?sslmode=` 的 libpq 取值，经白名单校验后通过 `PGSSLMODE` 环境变量传给 pg_dump。
    sslmode: Option<String>,
}

fn parse_database_target(raw: &str) -> Result<DatabaseTarget, String> {
    let parsed = url::Url::parse(raw)
        .map_err(|_| "DATABASE_URL is not a valid PostgreSQL URL".to_owned())?;
    if !matches!(parsed.scheme(), "postgres" | "postgresql") {
        return Err("DATABASE_URL must use postgres:// or postgresql://".to_owned());
    }
    if parsed.fragment().is_some() {
        return Err("DATABASE_URL fragment is not supported for backup".to_owned());
    }
    // 托管 PG 的 DSN 普遍带 `?sslmode=require`；仅放行该参数（白名单取值），其余查询参数仍拒绝。
    let mut sslmode: Option<String> = None;
    for (key, value) in parsed.query_pairs() {
        if key == "sslmode"
            && matches!(
                value.as_ref(),
                "disable" | "allow" | "prefer" | "require" | "verify-ca" | "verify-full"
            )
            && sslmode.is_none()
        {
            sslmode = Some(value.into_owned());
        } else {
            return Err(format!(
                "DATABASE_URL query parameter '{key}' is not supported for backup (only sslmode is allowed)"
            ));
        }
    }
    let host = parsed
        .host_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "DATABASE_URL is missing a host".to_owned())?
        .to_owned();
    let port = parsed.port().unwrap_or(5432);
    let database = percent_encoding::percent_decode_str(parsed.path().trim_start_matches('/'))
        .decode_utf8()
        .map_err(|_| "DATABASE_URL has an invalid database name".to_owned())?
        .into_owned();
    let user = percent_encoding::percent_decode_str(parsed.username())
        .decode_utf8()
        .map_err(|_| "DATABASE_URL has an invalid user".to_owned())?
        .into_owned();
    let password = percent_encoding::percent_decode_str(parsed.password().unwrap_or(""))
        .decode_utf8()
        .map_err(|_| "DATABASE_URL has an invalid password".to_owned())?
        .into_owned();
    if host.is_empty() || user.is_empty() || database.is_empty() {
        return Err("DATABASE_URL is incomplete".to_owned());
    }
    Ok(DatabaseTarget {
        host,
        port,
        user,
        password,
        database,
        sslmode,
    })
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> Result<(), String> {
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
        .map_err(|e| format!("chmod {} failed: {e}", path.display()))
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) -> Result<(), String> {
    Ok(())
}

fn ensure_private_dir(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|e| format!("create {} failed: {e}", path.display()))?;
    set_mode(path, 0o700)
}

fn sha256_file(path: &Path) -> Result<(u64, String), String> {
    let mut file = File::open(path).map_err(|e| format!("open {} failed: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("read {} failed: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        hasher.update(&buf[..n]);
    }
    Ok((total, hex::encode(hasher.finalize())))
}

fn resolve_pg_binary(override_bin: Option<&str>, candidates: &[&str], fallback: &str) -> String {
    if let Some(bin) = override_bin.filter(|v| !v.trim().is_empty()) {
        return bin.trim().to_owned();
    }
    for candidate in candidates {
        if Path::new(candidate).is_file() {
            return (*candidate).to_owned();
        }
    }
    fallback.to_owned()
}

pub(crate) fn run_bounded_command(
    program: &str,
    args: &[String],
    envs: &[(&str, String)],
    timeout_secs: u64,
) -> Result<Output, String> {
    // 超时是备份/恢复的安全边界：找不到 `timeout` 时必须失败，而不是静默无超时地运行 pg_dump/pg_restore。
    let timeout_bin = ["/usr/bin/timeout", "/bin/timeout"]
        .into_iter()
        .find(|candidate| Path::new(candidate).is_file())
        .ok_or_else(|| {
            "coreutils `timeout` not found (/usr/bin/timeout, /bin/timeout); refusing to run {program} without a time bound"
                .replace("{program}", program)
        })?;
    let mut command = {
        let mut cmd = Command::new(timeout_bin);
        cmd.arg("-k")
            .arg("10s")
            .arg(timeout_secs.to_string())
            .arg(program);
        cmd
    };
    command.args(args);
    for (key, value) in envs {
        command.env(key, value);
    }
    command
        .output()
        .map_err(|e| format!("spawn {program} failed: {e}"))
}

fn stderr_snippet(output: &Output) -> String {
    let raw = String::from_utf8_lossy(&output.stderr);
    raw.trim().chars().take(400).collect()
}

pub(crate) fn backup_named_database(
    snapshot_dir: &Path,
    config: &PlatformBackupConfig,
    database_url: &str,
    dump_filename: &str,
) -> Result<DatabaseBackupEvidence, String> {
    let target = parse_database_target(database_url)?;
    let db_dir = snapshot_dir.join("database");
    ensure_private_dir(&db_dir)?;
    let file_path = db_dir.join(dump_filename);
    let pg_dump = resolve_pg_binary(
        config.pg_dump_bin.as_deref(),
        &["/usr/bin/pg_dump", "/usr/local/bin/pg_dump"],
        "pg_dump",
    );
    let args = vec![
        "--format=custom".to_owned(),
        "--no-owner".to_owned(),
        "--no-privileges".to_owned(),
        format!("--file={}", file_path.display()),
        "-h".to_owned(),
        target.host.clone(),
        "-p".to_owned(),
        target.port.to_string(),
        "-U".to_owned(),
        target.user.clone(),
        "-d".to_owned(),
        target.database.clone(),
    ];
    let mut envs = Vec::new();
    if !target.password.is_empty() {
        envs.push(("PGPASSWORD", target.password.clone()));
    }
    if let Some(mode) = &target.sslmode {
        envs.push(("PGSSLMODE", mode.clone()));
    }
    let output = run_bounded_command(&pg_dump, &args, &envs, config.db_timeout_secs)?;
    if !output.status.success() {
        let _ = fs::remove_file(&file_path);
        let snippet = stderr_snippet(&output);
        return Err(format!(
            "pg_dump failed (status {}): {}",
            output.status,
            if snippet.is_empty() {
                "no stderr output"
            } else {
                snippet.as_str()
            }
        ));
    }
    let (bytes, sha256) = sha256_file(&file_path)?;
    if bytes == 0 {
        let _ = fs::remove_file(&file_path);
        return Err("pg_dump produced an empty archive".to_owned());
    }
    set_mode(&file_path, 0o600)?;

    let pg_restore = resolve_pg_binary(
        config.pg_restore_bin.as_deref(),
        &["/usr/bin/pg_restore", "/usr/local/bin/pg_restore"],
        "",
    );
    let mut verified = false;
    if !pg_restore.is_empty()
        && (Path::new(&pg_restore).is_file() || config.pg_restore_bin.is_some())
    {
        let restore_args = vec![
            "--list".to_owned(),
            file_path.to_string_lossy().into_owned(),
        ];
        let restored =
            run_bounded_command(&pg_restore, &restore_args, &[], config.db_timeout_secs)?;
        if !restored.status.success() {
            let _ = fs::remove_file(&file_path);
            return Err(format!(
                "pg_restore --list verification failed: {}",
                stderr_snippet(&restored)
            ));
        }
        verified = true;
    }
    Ok(DatabaseBackupEvidence {
        provider: "pg_dump".to_owned(),
        file: format!("database/{dump_filename}"),
        bytes,
        sha256,
        verified,
        database: target.database,
        host: target.host,
        port: target.port,
    })
}

fn backup_control_database(
    snapshot_dir: &Path,
    config: &PlatformBackupConfig,
) -> Result<DatabaseBackupEvidence, String> {
    let database_url = config
        .database_url
        .as_deref()
        .ok_or_else(|| "DATABASE_URL is required for platform auto backup".to_owned())?;
    backup_named_database(snapshot_dir, config, database_url, "control-plane.pgdump")
}

fn backup_iam_database(
    snapshot_dir: &Path,
    config: &PlatformBackupConfig,
) -> Result<Option<DatabaseBackupEvidence>, String> {
    let Some(iam_url) = config
        .iam_database_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    backup_named_database(snapshot_dir, config, iam_url, "iam-plane.pgdump").map(Some)
}

#[derive(Default)]
pub(crate) struct CopyStats {
    pub(crate) files: usize,
    pub(crate) bytes: u64,
    pub(crate) warnings: Vec<String>,
}

fn copy_regular_file(
    src: &Path,
    dst: &Path,
    hardlink: bool,
    stats: &mut CopyStats,
) -> Result<(), String> {
    let meta =
        fs::symlink_metadata(src).map_err(|e| format!("stat {} failed: {e}", src.display()))?;
    if !meta.file_type().is_file() {
        return Ok(());
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("create {} failed: {e}", parent.display()))?;
    }
    let copied = if hardlink && fs::hard_link(src, dst).is_ok() {
        false
    } else {
        fs::copy(src, dst)
            .map_err(|e| format!("copy {} -> {} failed: {e}", src.display(), dst.display()))?;
        true
    };
    if copied {
        let _ = set_mode(dst, 0o600);
    }
    stats.files += 1;
    stats.bytes = stats.bytes.saturating_add(meta.len());
    Ok(())
}

pub(crate) fn copy_tree(
    src: &Path,
    dst: &Path,
    hardlink: bool,
    max_file_bytes: u64,
    stats: &mut CopyStats,
) -> Result<(), String> {
    let Ok(meta) = fs::symlink_metadata(src) else {
        return Ok(());
    };
    if meta.file_type().is_symlink() {
        stats
            .warnings
            .push(format!("skipped symlink {}", src.display()));
        return Ok(());
    }
    if meta.file_type().is_file() {
        if meta.len() > max_file_bytes {
            stats.warnings.push(format!(
                "skipped oversized file {} ({} bytes)",
                src.display(),
                meta.len()
            ));
            return Ok(());
        }
        return copy_regular_file(src, dst, hardlink, stats);
    }
    if !meta.file_type().is_dir() {
        return Ok(());
    }
    ensure_private_dir(dst)?;
    let entries =
        fs::read_dir(src).map_err(|e| format!("read_dir {} failed: {e}", src.display()))?;
    let mut names: Vec<_> = entries.flatten().map(|entry| entry.file_name()).collect();
    names.sort();
    for name in names {
        let child_src = src.join(&name);
        let child_dst = dst.join(&name);
        copy_tree(&child_src, &child_dst, hardlink, max_file_bytes, stats)?;
    }
    Ok(())
}

fn valid_project_ref(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_positive_version(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 19
        && value.bytes().all(|b| b.is_ascii_digit())
        && !value.starts_with('0')
        && value.parse::<u64>().is_ok()
}

fn version_text(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(s) if valid_positive_version(s) => Some(s.clone()),
        serde_json::Value::Number(n) => {
            let s = n.to_string();
            valid_positive_version(&s).then_some(s)
        }
        _ => None,
    }
}

fn active_versions_for_project(project_dir: &Path) -> BTreeMap<String, String> {
    let mut active = BTreeMap::new();
    if let Ok(raw) = fs::read_to_string(project_dir.join(".project-release.json")) {
        if let Ok(release) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(members) = release.get("members").and_then(|v| v.as_object()) {
                for (slug, member) in members {
                    if !valid_slug(slug) {
                        continue;
                    }
                    let state = member
                        .get("authority")
                        .and_then(|a| a.get("target_state"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("active");
                    if state == "absent" {
                        continue;
                    }
                    let version = member.get("version").and_then(version_text).or_else(|| {
                        member
                            .get("config")
                            .and_then(|c| c.get("version"))
                            .and_then(version_text)
                    });
                    if let Some(version) = version {
                        active.insert(slug.clone(), version);
                    }
                }
            }
        }
    }
    if let Ok(entries) = fs::read_dir(project_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(slug) = name.strip_suffix(".config.json") else {
                continue;
            };
            if !valid_slug(slug) || active.contains_key(slug) {
                continue;
            }
            let Ok(raw) = fs::read_to_string(entry.path()) else {
                continue;
            };
            let Ok(config) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            let state = config
                .get("_supacloud_activation")
                .and_then(|a| a.get("target_state"))
                .and_then(|v| v.as_str())
                .unwrap_or("active");
            if state == "absent" {
                continue;
            }
            if let Some(version) = config.get("version").and_then(version_text) {
                active.insert(slug.to_owned(), version);
            }
        }
    }
    active
}

fn backup_functions(
    functions_root: &Path,
    snapshot_dir: &Path,
) -> Result<(FunctionsBackupSummary, Vec<String>), String> {
    let mut summary = FunctionsBackupSummary::default();
    let mut warnings = Vec::new();
    let Ok(entries) = fs::read_dir(functions_root) else {
        return Ok((summary, warnings));
    };
    let mut projects: Vec<String> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_dir = fs::symlink_metadata(entry.path())
                .map(|m| m.file_type().is_dir())
                .unwrap_or(false);
            (valid_project_ref(&name) && is_dir).then_some(name)
        })
        .collect();
    projects.sort();
    let dst_root = snapshot_dir.join("functions");
    for project_ref in projects {
        let src_project = functions_root.join(&project_ref);
        let dst_project = dst_root.join(&project_ref);
        ensure_private_dir(&dst_project)?;
        summary.project_count += 1;

        let metadata_name = ".project-release.json";
        let src = src_project.join(metadata_name);
        if fs::symlink_metadata(&src)
            .map(|m| m.file_type().is_file())
            .unwrap_or(false)
        {
            let mut stats = CopyStats::default();
            copy_regular_file(&src, &dst_project.join(metadata_name), false, &mut stats)?;
            summary.files += stats.files;
            summary.bytes = summary.bytes.saturating_add(stats.bytes);
            warnings.extend(stats.warnings);
        }
        if let Ok(entries) = fs::read_dir(&src_project) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let path = entry.path();
                let is_file = fs::symlink_metadata(&path)
                    .map(|m| m.file_type().is_file())
                    .unwrap_or(false);
                if !is_file {
                    continue;
                }
                let include = name.ends_with(".config.json")
                    || name.ends_with(".js")
                    || name.ends_with(".ts");
                if include {
                    let mut stats = CopyStats::default();
                    copy_regular_file(&path, &dst_project.join(&name), false, &mut stats)?;
                    summary.files += stats.files;
                    summary.bytes = summary.bytes.saturating_add(stats.bytes);
                    warnings.extend(stats.warnings);
                }
            }
        }
        for metadata_dir in [".activation-generations", ".generations"] {
            let src = src_project.join(metadata_dir);
            if fs::symlink_metadata(&src)
                .map(|m| m.file_type().is_dir())
                .unwrap_or(false)
            {
                let mut stats = CopyStats::default();
                copy_tree(
                    &src,
                    &dst_project.join(metadata_dir),
                    false,
                    16 * 1024 * 1024,
                    &mut stats,
                )?;
                summary.files += stats.files;
                summary.bytes = summary.bytes.saturating_add(stats.bytes);
                warnings.extend(stats.warnings);
            }
        }

        let active = active_versions_for_project(&src_project);
        summary.function_count += active.len();
        for (slug, version) in active {
            let src = src_project.join(".versions").join(&slug).join(&version);
            let is_dir = fs::symlink_metadata(&src)
                .map(|m| m.file_type().is_dir())
                .unwrap_or(false);
            if !is_dir {
                warnings.push(format!(
                    "active function version missing: {project_ref}/{slug}@{version}"
                ));
                continue;
            }
            let dst = dst_project.join(".versions").join(&slug).join(&version);
            let mut stats = CopyStats::default();
            // 活跃版本制品不可变，优先硬链接以复用空间并在源目录清理后仍保留备份。
            copy_tree(&src, &dst, true, 256 * 1024 * 1024, &mut stats)?;
            summary.active_version_count += 1;
            summary.files += stats.files;
            summary.bytes = summary.bytes.saturating_add(stats.bytes);
            warnings.extend(stats.warnings);
        }
    }
    Ok((summary, warnings))
}

fn sanitize_label(raw: &str) -> String {
    let label: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = label.trim_matches('-').to_owned();
    if trimmed.is_empty() {
        "config".to_owned()
    } else {
        trimmed
    }
}

fn config_label(path: &Path, config: &PlatformBackupConfig) -> String {
    if path == Path::new("/etc/supabase") {
        return "etc-supabase".to_owned();
    }
    if path == config.snapshot_dir {
        return "runtime".to_owned();
    }
    if path == config.tenants_dir {
        return "tenants".to_owned();
    }
    let name = path
        .file_name()
        .map(|v| v.to_string_lossy().into_owned())
        .unwrap_or_else(|| "config".to_owned());
    sanitize_label(&name)
}

fn backup_config_paths(
    config: &PlatformBackupConfig,
    snapshot_dir: &Path,
) -> Result<(Vec<ConfigBackupEntry>, CopyStats), String> {
    let mut entries = Vec::new();
    let mut total = CopyStats::default();
    let mut used_labels: BTreeSet<String> = BTreeSet::new();
    let dst_root = snapshot_dir.join("config");
    for source in &config.config_paths {
        if !source.exists() {
            continue;
        }
        if source == &config.backup_root
            || source.starts_with(&config.backup_root)
            || config.backup_root.starts_with(source)
        {
            total.warnings.push(format!(
                "skipped config path overlapping backup root: {}",
                source.display()
            ));
            continue;
        }
        let base_label = config_label(source, config);
        let mut label = base_label.clone();
        let mut suffix = 2usize;
        while !used_labels.insert(label.clone()) {
            label = format!("{base_label}-{suffix}");
            suffix += 1;
        }
        let dst = dst_root.join(&label);
        let mut stats = CopyStats::default();
        let meta = fs::symlink_metadata(source)
            .map_err(|e| format!("stat {} failed: {e}", source.display()))?;
        if meta.file_type().is_file() {
            copy_regular_file(source, &dst, false, &mut stats)?;
        } else if meta.file_type().is_dir() {
            copy_tree(source, &dst, false, MAX_CONFIG_FILE_BYTES, &mut stats)?;
        } else {
            total
                .warnings
                .push(format!("skipped non-regular config {}", source.display()));
            continue;
        }
        entries.push(ConfigBackupEntry {
            source: source.display().to_string(),
            target: format!("config/{label}"),
            files: stats.files,
            bytes: stats.bytes,
        });
        total.files += stats.files;
        total.bytes = total.bytes.saturating_add(stats.bytes);
        total.warnings.extend(stats.warnings);
    }
    Ok((entries, total))
}

fn hostname() -> String {
    fs::read_to_string("/etc/hostname")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::env::var("HOSTNAME")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or_else(|| "unknown".to_owned())
}

#[cfg(unix)]
fn available_bytes(path: &Path) -> Option<u64> {
    let stat = rustix::fs::statvfs(path).ok()?;
    let block_size = stat.f_frsize.max(stat.f_bsize);
    Some(stat.f_bavail.saturating_mul(block_size))
}

#[cfg(not(unix))]
fn available_bytes(_path: &Path) -> Option<u64> {
    None
}

pub fn create_platform_backup(
    config: &PlatformBackupConfig,
    now_ms: i64,
) -> Result<PlatformBackupReport, String> {
    ensure_private_dir(&config.backup_root)?;
    if let (Some(available), min_free) =
        (available_bytes(&config.backup_root), config.min_free_bytes)
    {
        if available < min_free {
            return Err(format!(
                "insufficient free space for platform backup: available={}MiB required={}MiB",
                available / (1024 * 1024),
                min_free / (1024 * 1024)
            ));
        }
    }
    let snapshot_id = snapshot_id_for_ms(now_ms)?;
    let final_dir = config.backup_root.join(&snapshot_id);
    if final_dir.exists() {
        return Err(format!("backup snapshot {snapshot_id} already exists"));
    }
    let temp_dir = config
        .backup_root
        .join(format!("{TEMP_DIR_PREFIX}{}", uuid::Uuid::new_v4()));
    ensure_private_dir(&temp_dir)?;
    let build_result = (|| -> Result<PlatformBackupManifest, String> {
        let database = backup_control_database(&temp_dir, config)?;
        let iam_database = backup_iam_database(&temp_dir, config)?;
        let (tenant_databases, tenant_warnings) =
            crate::platform_backup_routes::backup_tenant_databases(&temp_dir, config);
        let (storage, storage_warnings) = crate::platform_backup_routes::backup_optional_tree(
            config.storage_root.as_deref(),
            &temp_dir,
            "storage",
        )?;
        let (frontends, frontend_warnings) = crate::platform_backup_routes::backup_optional_tree(
            config.frontends_root.as_deref(),
            &temp_dir,
            "frontends",
        )?;
        let (functions, function_warnings) = backup_functions(&config.functions_root, &temp_dir)?;
        let (configs, config_stats) = backup_config_paths(config, &temp_dir)?;
        let mut warnings = function_warnings;
        warnings.extend(config_stats.warnings);
        warnings.extend(tenant_warnings);
        warnings.extend(storage_warnings);
        warnings.extend(frontend_warnings);
        let iam_file_count = usize::from(iam_database.is_some());
        let iam_bytes = iam_database.as_ref().map_or(0, |d| d.bytes);
        let tenant_files = tenant_databases.len();
        let tenant_bytes: u64 = tenant_databases.iter().map(|d| d.bytes).sum();
        let storage_files = storage.as_ref().map_or(0, |s| s.files);
        let storage_bytes = storage.as_ref().map_or(0, |s| s.bytes);
        let frontend_files = frontends.as_ref().map_or(0, |f| f.files);
        let frontend_bytes = frontends.as_ref().map_or(0, |f| f.bytes);
        let total_files = 1usize
            .saturating_add(iam_file_count)
            .saturating_add(tenant_files)
            .saturating_add(storage_files)
            .saturating_add(frontend_files)
            .saturating_add(functions.files)
            .saturating_add(config_stats.files);
        let total_source_bytes = database
            .bytes
            .saturating_add(iam_bytes)
            .saturating_add(tenant_bytes)
            .saturating_add(storage_bytes)
            .saturating_add(frontend_bytes)
            .saturating_add(functions.bytes)
            .saturating_add(config_stats.bytes);
        let created_at = jiff::Timestamp::from_millisecond(now_ms)
            .map_err(|e| e.to_string())?
            .to_string();
        let manifest = PlatformBackupManifest {
            schema: PLATFORM_BACKUP_SCHEMA.to_owned(),
            snapshot_id: snapshot_id.clone(),
            created_at,
            hostname: hostname(),
            database,
            iam_database,
            tenant_databases,
            storage,
            frontends,
            functions,
            configs,
            total_files,
            total_source_bytes,
            retention: config.retention.clone(),
            warnings,
        };
        let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
        let manifest_path = temp_dir.join("manifest.json");
        fs::write(&manifest_path, manifest_bytes)
            .map_err(|e| format!("write manifest failed: {e}"))?;
        set_mode(&manifest_path, 0o600)?;
        Ok(manifest)
    })();
    let manifest = match build_result {
        Ok(manifest) => manifest,
        Err(err) => {
            let _ = fs::remove_dir_all(&temp_dir);
            return Err(err);
        }
    };
    if let Err(err) = fs::rename(&temp_dir, &final_dir) {
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(format!("publish backup snapshot failed: {err}"));
    }
    set_mode(&final_dir, 0o700)?;
    let mut warnings = manifest.warnings.clone();
    let removed_snapshots =
        match prune_platform_snapshots(&config.backup_root, &config.retention, now_ms) {
            Ok(removed) => removed,
            Err(err) => {
                warnings.push(err);
                Vec::new()
            }
        };
    Ok(PlatformBackupReport {
        snapshot_id,
        path: final_dir,
        manifest,
        removed_snapshots,
        warnings,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlatformRestoreReport {
    pub snapshot_id: String,
    pub control_database_restored: String,
    pub iam_database_restored: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tenant_databases_restored: Vec<String>,
    #[serde(default)]
    pub storage_restored: bool,
    #[serde(default)]
    pub frontends_restored: bool,
}

pub(crate) fn restore_named_database(
    snapshot_dir: &Path,
    evidence: &DatabaseBackupEvidence,
    database_url: &str,
    config: &PlatformBackupConfig,
) -> Result<String, String> {
    let rel = evidence.file.trim_start_matches('/');
    if rel.is_empty() || rel.contains("..") {
        return Err(format!("invalid backup archive path '{}'", evidence.file));
    }
    let archive_path = snapshot_dir.join(rel);
    if !archive_path.is_file() {
        return Err(format!(
            "backup archive {} is missing from snapshot",
            archive_path.display()
        ));
    }
    let (actual_bytes, actual_sha256) = sha256_file(&archive_path)?;
    if actual_bytes == 0
        || actual_bytes != evidence.bytes
        || !actual_sha256.eq_ignore_ascii_case(&evidence.sha256)
    {
        return Err(format!(
            "backup archive integrity check failed for {} (expected sha256={}, observed={})",
            evidence.file, evidence.sha256, actual_sha256
        ));
    }
    let target = parse_database_target(database_url)?;
    let pg_restore = resolve_pg_binary(
        config.pg_restore_bin.as_deref(),
        &["/usr/bin/pg_restore", "/usr/local/bin/pg_restore"],
        "pg_restore",
    );
    let args = vec![
        "--clean".to_owned(),
        "--if-exists".to_owned(),
        "--no-owner".to_owned(),
        "--no-privileges".to_owned(),
        "-h".to_owned(),
        target.host.clone(),
        "-p".to_owned(),
        target.port.to_string(),
        "-U".to_owned(),
        target.user.clone(),
        "-d".to_owned(),
        target.database.clone(),
        archive_path.to_string_lossy().into_owned(),
    ];
    let mut envs = Vec::new();
    if !target.password.is_empty() {
        envs.push(("PGPASSWORD", target.password.clone()));
    }
    if let Some(ref mode) = target.sslmode {
        envs.push(("PGSSLMODE", mode.clone()));
    }
    let output = run_bounded_command(&pg_restore, &args, &envs, config.db_timeout_secs)?;
    if !output.status.success() {
        return Err(format!(
            "pg_restore failed for {} (status {}): {}",
            target.database,
            output.status,
            stderr_snippet(&output)
        ));
    }
    Ok(target.database)
}

/// Symmetrically restores a verified platform backup snapshot (`control-plane.pgdump`
/// and `iam-plane.pgdump` when `iam_database` is recorded in `manifest.json`), failing
/// closed on SHA-256 mismatch or missing `SUPACLOUD_IAM_DATABASE_URL`.
pub fn restore_platform_backup(
    snapshot_dir: &Path,
    config: &PlatformBackupConfig,
) -> Result<PlatformRestoreReport, String> {
    let manifest_path = snapshot_dir.join("manifest.json");
    let raw = fs::read(&manifest_path).map_err(|e| {
        format!(
            "read backup manifest {} failed: {e}",
            manifest_path.display()
        )
    })?;
    let manifest: PlatformBackupManifest =
        serde_json::from_slice(&raw).map_err(|e| format!("invalid backup manifest JSON: {e}"))?;
    if manifest.schema != PLATFORM_BACKUP_SCHEMA {
        return Err(format!(
            "unsupported platform backup schema '{}'",
            manifest.schema
        ));
    }
    let control_url = config
        .database_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "DATABASE_URL is required for platform backup restore".to_owned())?;

    if manifest.iam_database.is_some()
        && config
            .iam_database_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
    {
        return Err(
            "SUPACLOUD_IAM_DATABASE_URL is required to restore snapshot containing iam-plane.pgdump"
                .to_owned(),
        );
    }

    let control_db = restore_named_database(snapshot_dir, &manifest.database, control_url, config)?;
    let iam_db = if let Some(ref iam_ev) = manifest.iam_database {
        let iam_url = config.iam_database_url.as_deref().unwrap();
        Some(restore_named_database(
            snapshot_dir,
            iam_ev,
            iam_url,
            config,
        )?)
    } else {
        None
    };
    let tenant_databases_restored = crate::platform_backup_routes::restore_tenant_databases(
        snapshot_dir,
        &manifest.tenant_databases,
        config,
    )?;
    let storage_restored = crate::platform_backup_routes::restore_optional_tree(
        snapshot_dir,
        manifest.storage.as_ref(),
        config.storage_root.as_deref(),
    )?;
    let frontends_restored = crate::platform_backup_routes::restore_optional_tree(
        snapshot_dir,
        manifest.frontends.as_ref(),
        config.frontends_root.as_deref(),
    )?;

    Ok(PlatformRestoreReport {
        snapshot_id: manifest.snapshot_id,
        control_database_restored: control_db,
        iam_database_restored: iam_db,
        tenant_databases_restored,
        storage_restored,
        frontends_restored,
    })
}

pub fn latest_backup_age_ms(backup_root: &Path, now_ms: i64) -> Option<i64> {
    let latest = list_platform_snapshots(backup_root).into_iter().next()?;
    Some(now_ms.saturating_sub(latest.timestamp_ms).max(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    fn ms(iso: &str) -> i64 {
        jiff::Timestamp::from_str(iso).unwrap().as_millisecond()
    }

    fn snap(now_ms: i64, offset_ms: i64) -> SnapshotRef {
        let ts = now_ms - offset_ms;
        SnapshotRef {
            id: snapshot_id_for_ms(ts).unwrap(),
            timestamp_ms: ts,
        }
    }

    #[test]
    fn snapshot_id_roundtrips_and_rejects_invalid_names() {
        let ts = ms("2026-12-24T12:34:56Z");
        let id = snapshot_id_for_ms(ts).unwrap();
        assert_eq!(id, "platform-20261224T123456Z");
        assert_eq!(snapshot_ms_from_id(&id), Some(ts));
        assert_eq!(snapshot_ms_from_id("platform-20261224T123456"), None);
        assert_eq!(snapshot_ms_from_id("control-plane-20261224T123456Z"), None);
        assert_eq!(snapshot_ms_from_id("platform-2026-12-24"), None);
    }

    #[test]
    fn retention_keeps_recent_hourly_daily_weekly_monthly_buckets() {
        let now = ms("2026-12-24T12:00:00Z");
        let policy = BackupRetentionPolicy {
            keep_recent: 2,
            hourly_hours: 24,
            daily_days: 3,
            weekly_weeks: 2,
            monthly_months: 2,
        };
        let snapshots = vec![
            snap(now, 0),
            snap(now, 6 * 3_600_000),
            snap(now, 10 * 3_600_000 + 10 * 60_000),
            snap(now, 10 * 3_600_000 + 40 * 60_000), // 同小时桶较旧 -> 删除
            snap(now, 50 * 3_600_000),
            snap(now, 50 * 3_600_000 + 60_000), // 同日桶较旧 -> 删除
            snap(now, 10 * 86_400_000),
            snap(now, 10 * 86_400_000 + 3_600_000), // 同周桶较旧 -> 删除
            snap(now, 400 * 86_400_000),            // 超出所有窗口 -> 删除
        ];
        let sorted = {
            let mut s = snapshots.clone();
            s.sort_by_key(|b| std::cmp::Reverse(b.timestamp_ms));
            s
        };
        let to_delete = select_snapshots_to_delete(&sorted, &policy, now);
        assert_eq!(to_delete.len(), 4, "deleted={to_delete:?}");
        assert!(to_delete.contains(&snap(now, 10 * 3_600_000 + 40 * 60_000).id));
        assert!(to_delete.contains(&snap(now, 50 * 3_600_000 + 60_000).id));
        assert!(to_delete.contains(&snap(now, 10 * 86_400_000 + 3_600_000).id));
        assert!(to_delete.contains(&snap(now, 400 * 86_400_000).id));
        assert!(!to_delete.contains(&snap(now, 0).id));
        assert!(!to_delete.contains(&snap(now, 10 * 86_400_000).id));
    }

    #[cfg(unix)]
    fn write_executable(path: &Path, content: &str) {
        fs::write(path, content).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn write_version(root: &Path, project: &str, slug: &str, version: &str, sha: &str) {
        let dir = root
            .join(project)
            .join(".versions")
            .join(slug)
            .join(version);
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("index.js"), format!("// v{version}")).unwrap();
        fs::write(
            dir.join(".supacloud-version.json"),
            serde_json::to_vec(&json!({"version": version, "artifact_sha256": sha})).unwrap(),
        )
        .unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn creates_snapshot_with_database_functions_config_and_prunes_old() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let functions_root = root.join("functions");
        let runtime_dir = root.join("runtime");
        let config_dir = root.join("etc-supabase");
        let backup_root = root.join("backups");
        let fake_dump = root.join("fake-pg-dump");
        let fake_restore = root.join("fake-pg-restore");
        write_executable(
            &fake_dump,
            "#!/bin/sh\nout=''\nfor a in \"$@\"; do\n  case \"$a\" in --file=*) out=\"${a#--file=}\" ;; esac\ndone\n[ -n \"$out\" ] || exit 2\nprintf 'PGDUMP-PAYLOAD\\n' > \"$out\"\n",
        );
        write_executable(
            &fake_restore,
            "#!/bin/sh\n[ -f \"$2\" ] || exit 3\nexit 0\n",
        );
        let sha = "a".repeat(64);
        for v in ["1", "2"] {
            write_version(&functions_root, "projbackup01", "api", v, &sha);
        }
        fs::write(
            functions_root.join("projbackup01/.project-release.json"),
            serde_json::to_vec_pretty(&json!({
                "schema": "supacloud.project-function-release.v1",
                "project_ref": "projbackup01",
                "members": {
                    "api": {
                        "config": {"version": "2"},
                        "authority": {"target_state": "active"},
                        "version": "2",
                        "artifact_sha256": sha
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::create_dir_all(&config_dir).unwrap();
        fs::write(config_dir.join("install.env"), "SECRET=not-printed\n").unwrap();
        fs::create_dir_all(&runtime_dir).unwrap();
        fs::write(runtime_dir.join("data-plane-snapshot.json"), "{}").unwrap();

        let config = PlatformBackupConfig {
            enabled: true,
            backup_root: backup_root.clone(),
            functions_root: functions_root.clone(),
            snapshot_dir: runtime_dir.clone(),
            tenants_dir: root.join("tenants"),
            storage_root: None,
            frontends_root: None,
            config_paths: vec![config_dir.clone(), runtime_dir.clone()],
            database_url: Some("postgresql://user:pass@127.0.0.1:5432/supacloud_meta".to_owned()),
            iam_database_url: Some(
                "postgresql://user:pass@127.0.0.1:5432/supacloud_iam".to_owned(),
            ),
            interval_secs: 21_600,
            poll_secs: 300,
            db_timeout_secs: 30,
            min_free_bytes: 0,
            pg_dump_bin: Some(fake_dump.display().to_string()),
            pg_restore_bin: Some(fake_restore.display().to_string()),
            retention: BackupRetentionPolicy {
                keep_recent: 1,
                hourly_hours: 0,
                daily_days: 0,
                weekly_weeks: 0,
                monthly_months: 0,
            },
            pgbackrest: PgBackRestConfig {
                enabled: false,
                manager_script: root.join("missing-manager.sh"),
                config_path: None,
                stanza: "db-main".to_owned(),
                user: "postgres".to_owned(),
                bin: "pgbackrest".to_owned(),
            },
        };
        let now = ms("2026-12-24T12:00:00Z");
        let report = create_platform_backup(&config, now).unwrap();
        assert_eq!(report.snapshot_id, "platform-20261224T120000Z");
        assert_eq!(report.manifest.schema, PLATFORM_BACKUP_SCHEMA);
        assert_eq!(report.manifest.database.bytes, 15);
        assert!(report.manifest.database.verified);
        assert_eq!(report.manifest.database.sha256.len(), 64);
        assert_eq!(report.manifest.functions.project_count, 1);
        assert_eq!(report.manifest.functions.function_count, 1);
        assert_eq!(report.manifest.functions.active_version_count, 1);
        assert!(report.path.join("database/control-plane.pgdump").is_file());
        assert!(report.path.join("database/iam-plane.pgdump").is_file());
        let iam_ev = report
            .manifest
            .iam_database
            .as_ref()
            .expect("iam_database evidence");
        assert_eq!(iam_ev.file, "database/iam-plane.pgdump");
        assert_eq!(iam_ev.database, "supacloud_iam");
        assert!(iam_ev.verified);
        assert!(report
            .path
            .join("functions/projbackup01/.versions/api/2/index.js")
            .is_file());
        // 旧版本不在活跃清单内，不进入备份。
        assert!(!report
            .path
            .join("functions/projbackup01/.versions/api/1")
            .exists());
        assert!(report
            .path
            .join("config/etc-supabase/install.env")
            .is_file());
        assert!(report
            .path
            .join("config/runtime/data-plane-snapshot.json")
            .is_file());
        assert!(report.path.join("manifest.json").is_file());
        let manifest_on_disk: PlatformBackupManifest =
            serde_json::from_slice(&fs::read(report.path.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest_on_disk.snapshot_id, report.snapshot_id);
        let mode = |path: &Path| fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&backup_root), 0o700);
        assert_eq!(mode(&report.path), 0o700);
        assert_eq!(mode(&report.path.join("manifest.json")), 0o600);
        assert_eq!(
            mode(&report.path.join("database/control-plane.pgdump")),
            0o600
        );
        assert_eq!(
            mode(&report.path.join("config/etc-supabase/install.env")),
            0o600
        );

        // 下一份快照按 keep_recent=1 删除旧快照。
        let report2 = create_platform_backup(&config, now + 86_400_000).unwrap();
        assert_eq!(
            report2.removed_snapshots,
            vec!["platform-20261224T120000Z".to_owned()]
        );
        assert!(!backup_root.join("platform-20261224T120000Z").exists());
        assert!(report2.path.is_dir());
    }

    #[test]
    fn create_requires_database_url_and_leaves_no_partial_snapshot() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let config = PlatformBackupConfig {
            enabled: true,
            backup_root: root.join("backups"),
            functions_root: root.join("functions"),
            snapshot_dir: root.join("runtime"),
            tenants_dir: root.join("tenants"),
            storage_root: None,
            frontends_root: None,
            config_paths: Vec::new(),
            database_url: None,
            iam_database_url: None,
            interval_secs: 21_600,
            poll_secs: 300,
            db_timeout_secs: 30,
            min_free_bytes: 0,
            pg_dump_bin: None,
            pg_restore_bin: None,
            retention: BackupRetentionPolicy::default(),
            pgbackrest: PgBackRestConfig {
                enabled: false,
                manager_script: root.join("missing.sh"),
                config_path: None,
                stanza: "db-main".to_owned(),
                user: "postgres".to_owned(),
                bin: "pgbackrest".to_owned(),
            },
        };
        let err = create_platform_backup(&config, ms("2026-12-24T12:00:00Z")).unwrap_err();
        assert!(err.contains("DATABASE_URL"));
        assert_eq!(list_platform_snapshots(&config.backup_root).len(), 0);
    }

    #[test]
    fn database_target_accepts_sslmode_only() {
        let t = parse_database_target("postgres://u:p%40ss@db.example:6432/ctl?sslmode=require")
            .unwrap();
        assert_eq!(t.sslmode.as_deref(), Some("require"));
        assert_eq!(t.password, "p@ss");
        assert!(parse_database_target("postgres://u@h/db?sslmode=bogus").is_err());
        assert!(parse_database_target("postgres://u@h/db?options=-c%20x").is_err());
        assert_eq!(
            parse_database_target("postgres://u@h/db").unwrap().sslmode,
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn restores_dual_plane_control_and_iam_databases_and_rejects_tampered_archives() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let fake_dump = root.join("fake-pg-dump");
        let fake_restore = root.join("fake-pg-restore");
        let restore_log = root.join("restore.log");
        write_executable(
            &fake_dump,
            r##"#!/bin/sh
out=''
for a in "$@"; do
  case "$a" in --file=*) out="${a#--file=}" ;; esac
done
printf 'PGDUMP-RESTORE-TEST
' > "$out"
"##,
        );
        write_executable(
            &fake_restore,
            &format!(
                r##"#!/bin/sh
if [ "$1" = "--list" ]; then
  [ -f "$2" ] || exit 3
  exit 0
fi
printf '%s
' "$*" >> "{}"
exit 0
"##,
                restore_log.display()
            ),
        );
        let mut config = PlatformBackupConfig {
            enabled: true,
            backup_root: root.join("backups"),
            functions_root: root.join("functions"),
            snapshot_dir: root.join("runtime"),
            tenants_dir: root.join("tenants"),
            storage_root: None,
            frontends_root: None,
            config_paths: Vec::new(),
            database_url: Some("postgresql://user:pass@127.0.0.1:5432/supacloud_meta".to_owned()),
            iam_database_url: Some(
                "postgresql://user:pass@127.0.0.1:5432/supacloud_iam".to_owned(),
            ),
            interval_secs: 21_600,
            poll_secs: 300,
            db_timeout_secs: 30,
            min_free_bytes: 0,
            pg_dump_bin: Some(fake_dump.display().to_string()),
            pg_restore_bin: Some(fake_restore.display().to_string()),
            retention: BackupRetentionPolicy::default(),
            pgbackrest: PgBackRestConfig {
                enabled: false,
                manager_script: root.join("missing.sh"),
                config_path: None,
                stanza: "db-main".to_owned(),
                user: "postgres".to_owned(),
                bin: "pgbackrest".to_owned(),
            },
        };
        let report = create_platform_backup(&config, ms("2026-12-25T00:00:00Z")).unwrap();

        // Missing iam_database_url must fail closed when snapshot includes iam-plane.pgdump
        let mut missing_iam = config.clone();
        missing_iam.iam_database_url = None;
        assert!(restore_platform_backup(&report.path, &missing_iam).is_err());

        // Valid dual-plane restore restores both supacloud_meta and supacloud_iam
        let restored = restore_platform_backup(&report.path, &config).unwrap();
        assert_eq!(restored.control_database_restored, "supacloud_meta");
        assert_eq!(
            restored.iam_database_restored.as_deref(),
            Some("supacloud_iam")
        );
        let log_text = fs::read_to_string(&restore_log).unwrap();
        assert!(log_text.contains("-d supacloud_meta"));
        assert!(log_text.contains("-d supacloud_iam"));

        // Tampering with iam-plane.pgdump fails closed on SHA-256 verification
        fs::write(report.path.join("database/iam-plane.pgdump"), b"TAMPERED").unwrap();
        config.database_url =
            Some("postgresql://user:pass@127.0.0.1:5432/supacloud_meta".to_owned());
        let err = restore_platform_backup(&report.path, &config).unwrap_err();
        assert!(err.contains("integrity check failed"));
    }
}
