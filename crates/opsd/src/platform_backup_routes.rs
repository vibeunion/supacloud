//! Extended backup helpers (tenant DBs, storage/frontends trees, per-project
//! logical backups) and opsd HTTP routes for platform and project backups.

use crate::platform_backup::{
    backup_named_database, copy_tree, list_platform_snapshots, restore_named_database,
    restore_platform_backup, ConfigBackupEntry, CopyStats, DatabaseBackupEvidence,
    PlatformBackupConfig, PlatformBackupManifest,
};
use crate::server::{authorized, OpsdAppState};
use axum::{
    extract::{Path as AxumPath, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_ASSET_FILE_BYTES: u64 = 512 * 1024 * 1024;
const PROJECT_BACKUPS_SUBDIR: &str = "projects";

pub fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn default_backup_config(state: &OpsdAppState) -> PlatformBackupConfig {
    let snapshot_dir = std::env::var("SUPACLOUD_STATE_DIR")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/var/lib/supacloud"));
    PlatformBackupConfig::from_env(state.functions_root.clone(), snapshot_dir)
}

fn project_backups_root(config: &PlatformBackupConfig) -> PathBuf {
    std::env::var("SUPACLOUD_PROJECT_BACKUPS_DIR")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| config.backup_root.join(PROJECT_BACKUPS_SUBDIR))
}

fn is_safe_ref(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 64
        && !raw.starts_with('.')
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn resolve_tenant_database_url(config: &PlatformBackupConfig, project_ref: &str) -> Option<String> {
    if let Ok(env) =
        supacloud_fs_authority::tenant_env::read_tenant_env(&config.tenants_dir, project_ref)
    {
        for key in ["SUPACLOUD_TENANT_ADMIN_DATABASE_URL", "DATABASE_URL"] {
            if let Some(val) = env
                .get(key)
                .map(String::as_str)
                .filter(|v| !v.trim().is_empty())
            {
                return Some(val.trim().to_owned());
            }
        }
    }
    let base = config.database_url.as_deref()?;
    let mut parsed = url::Url::parse(base).ok()?;
    parsed.set_path(&format!("/supa_{project_ref}"));
    Some(parsed.to_string())
}

pub(crate) fn backup_tenant_databases(
    snapshot_dir: &Path,
    config: &PlatformBackupConfig,
) -> (Vec<DatabaseBackupEvidence>, Vec<String>) {
    let mut out = Vec::new();
    let mut warnings = Vec::new();
    let Ok(entries) = fs::read_dir(&config.tenants_dir) else {
        return (out, warnings);
    };
    let mut refs: Vec<String> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let pref = name.strip_suffix(".env")?;
            is_safe_ref(pref).then(|| pref.to_owned())
        })
        .collect();
    refs.sort();
    for pref in refs {
        let Some(dsn) = resolve_tenant_database_url(config, &pref) else {
            continue;
        };
        let filename = format!("tenants/{pref}.pgdump");
        match backup_named_database(snapshot_dir, config, &dsn, &filename) {
            Ok(ev) => out.push(ev),
            Err(err) => warnings.push(format!("tenant backup skipped for {pref}: {err}")),
        }
    }
    (out, warnings)
}

pub(crate) fn restore_tenant_databases(
    snapshot_dir: &Path,
    entries: &[DatabaseBackupEvidence],
    config: &PlatformBackupConfig,
) -> Result<Vec<String>, String> {
    let mut restored = Vec::new();
    for ev in entries {
        let pref = ev
            .file
            .strip_prefix("database/tenants/")
            .and_then(|s| s.strip_suffix(".pgdump"))
            .unwrap_or_default();
        if !is_safe_ref(pref) {
            return Err(format!("invalid tenant backup file path '{}'", ev.file));
        }
        let dsn = resolve_tenant_database_url(config, pref)
            .ok_or_else(|| format!("no database URL available to restore tenant '{pref}'"))?;
        restored.push(restore_named_database(snapshot_dir, ev, &dsn, config)?);
    }
    Ok(restored)
}

pub(crate) fn backup_optional_tree(
    src_opt: Option<&Path>,
    snapshot_dir: &Path,
    target_name: &str,
) -> Result<(Option<ConfigBackupEntry>, Vec<String>), String> {
    let Some(src) = src_opt.filter(|p| p.is_dir()) else {
        return Ok((None, Vec::new()));
    };
    let dst = snapshot_dir.join(target_name);
    let mut stats = CopyStats::default();
    copy_tree(src, &dst, false, MAX_ASSET_FILE_BYTES, &mut stats)?;
    Ok((
        Some(ConfigBackupEntry {
            source: src.display().to_string(),
            target: target_name.to_owned(),
            files: stats.files,
            bytes: stats.bytes,
        }),
        stats.warnings,
    ))
}

pub(crate) fn restore_optional_tree(
    snapshot_dir: &Path,
    entry_opt: Option<&ConfigBackupEntry>,
    dst_opt: Option<&Path>,
) -> Result<bool, String> {
    let Some(entry) = entry_opt else {
        return Ok(false);
    };
    let Some(dst) = dst_opt else {
        return Ok(false);
    };
    let rel = entry.target.trim_start_matches('/');
    if rel.is_empty() || rel.contains("..") {
        return Err(format!("invalid backup asset target '{}'", entry.target));
    }
    let src = snapshot_dir.join(rel);
    if !src.is_dir() {
        return Err(format!("backup asset dir '{}' missing", src.display()));
    }
    let mut stats = CopyStats::default();
    copy_tree(&src, dst, false, MAX_ASSET_FILE_BYTES, &mut stats)?;
    Ok(true)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogicalBackupRecord {
    pub id: String,
    pub project_ref: String,
    pub status: String,
    pub file: String,
    pub bytes: u64,
    pub sha256: String,
    pub verified: bool,
    pub database: String,
    pub created_at: String,
}

pub fn create_project_logical_backup(
    config: &PlatformBackupConfig,
    project_ref: &str,
    now_ms: i64,
) -> Result<LogicalBackupRecord, String> {
    if !is_safe_ref(project_ref) {
        return Err("invalid project_ref".to_owned());
    }
    let dsn = resolve_tenant_database_url(config, project_ref)
        .ok_or_else(|| format!("database URL unavailable for project '{project_ref}'"))?;
    let root = project_backups_root(config).join(project_ref);
    fs::create_dir_all(&root).map_err(|e| format!("create project backup dir failed: {e}"))?;
    let id = format!("logical-{project_ref}-{now_ms}");
    let dump_name = format!("{id}.pgdump");
    let staging = root.join(format!(".tmp-{id}"));
    let ev = backup_named_database(&staging, config, &dsn, &dump_name)?;
    let src_file = staging.join("database").join(&dump_name);
    let dst_file = root.join(&dump_name);
    fs::rename(&src_file, &dst_file).map_err(|e| format!("move logical dump failed: {e}"))?;
    let _ = fs::remove_dir_all(&staging);
    let created_at = jiff::Timestamp::from_millisecond(now_ms)
        .map(|t| t.to_string())
        .unwrap_or_else(|_| now_ms.to_string());
    let record = LogicalBackupRecord {
        id: id.clone(),
        project_ref: project_ref.to_owned(),
        status: "completed".to_owned(),
        file: dump_name,
        bytes: ev.bytes,
        sha256: ev.sha256,
        verified: ev.verified,
        database: ev.database,
        created_at,
    };
    let meta_bytes = serde_json::to_vec_pretty(&record).map_err(|e| e.to_string())?;
    fs::write(root.join(format!("{id}.json")), meta_bytes)
        .map_err(|e| format!("write logical backup metadata failed: {e}"))?;
    Ok(record)
}

pub fn list_project_logical_backups(
    config: &PlatformBackupConfig,
    project_ref: &str,
) -> Vec<LogicalBackupRecord> {
    if !is_safe_ref(project_ref) {
        return Vec::new();
    }
    let root = project_backups_root(config).join(project_ref);
    let Ok(entries) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".json") {
            continue;
        }
        if let Ok(raw) = fs::read(&entry.path()) {
            if let Ok(rec) = serde_json::from_slice::<LogicalBackupRecord>(&raw) {
                items.push(rec);
            }
        }
    }
    items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    items
}

pub fn get_project_logical_backup(
    config: &PlatformBackupConfig,
    project_ref: &str,
    backup_id: &str,
) -> Option<LogicalBackupRecord> {
    if !is_safe_ref(project_ref) || !is_safe_ref(backup_id) {
        return None;
    }
    let path = project_backups_root(config)
        .join(project_ref)
        .join(format!("{backup_id}.json"));
    let raw = fs::read(path).ok()?;
    serde_json::from_slice(&raw).ok()
}

pub fn restore_project_logical_backup(
    config: &PlatformBackupConfig,
    project_ref: &str,
    backup_id: &str,
) -> Result<String, String> {
    let record = get_project_logical_backup(config, project_ref, backup_id)
        .ok_or_else(|| format!("logical backup '{backup_id}' not found"))?;
    let dsn = resolve_tenant_database_url(config, project_ref)
        .ok_or_else(|| format!("database URL unavailable for project '{project_ref}'"))?;
    let root = project_backups_root(config).join(project_ref);
    let ev = DatabaseBackupEvidence {
        provider: "pg_dump".to_owned(),
        file: record.file,
        bytes: record.bytes,
        sha256: record.sha256,
        verified: record.verified,
        database: record.database,
        host: String::new(),
        port: 5432,
    };
    restore_named_database(&root, &ev, &dsn, config)
}

fn err_resp(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    (
        status,
        Json(json!({ "error": code, "message": message.into() })),
    )
        .into_response()
}

pub async fn ops_list_backups(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return err_resp(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "Invalid token");
    }
    let cfg = default_backup_config(&state);
    let snapshots = list_platform_snapshots(&cfg.backup_root);
    let items: Vec<Value> = snapshots
        .into_iter()
        .map(|s| {
            let manifest_path = cfg.backup_root.join(&s.id).join("manifest.json");
            let manifest = fs::read(&manifest_path)
                .ok()
                .and_then(|raw| serde_json::from_slice::<PlatformBackupManifest>(&raw).ok());
            json!({
                "id": s.id,
                "snapshot_id": s.id,
                "timestamp_ms": s.timestamp_ms,
                "manifest": manifest,
            })
        })
        .collect();
    Json(json!({ "backups": items, "total": items.len() })).into_response()
}

pub async fn ops_create_backup(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return err_resp(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "Invalid token");
    }
    let cfg = default_backup_config(&state);
    let now_ms = now_epoch_ms();
    match tokio::task::spawn_blocking(move || {
        crate::platform_backup::create_platform_backup(&cfg, now_ms)
    })
    .await
    {
        Ok(Ok(report)) => (StatusCode::CREATED, Json(report)).into_response(),
        Ok(Err(err)) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "BACKUP_FAILED", err),
        Err(err) => err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            "BACKUP_TASK_FAILED",
            err.to_string(),
        ),
    }
}

#[derive(Debug, Deserialize)]
pub struct RestoreBackupBody {
    pub snapshot_id: Option<String>,
    pub backup_id: Option<String>,
}

pub async fn ops_restore_backup(
    State(state): State<Arc<OpsdAppState>>,
    headers: HeaderMap,
    Json(body): Json<RestoreBackupBody>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return err_resp(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "Invalid token");
    }
    let id = body
        .snapshot_id
        .or(body.backup_id)
        .unwrap_or_default()
        .trim()
        .to_owned();
    if !is_safe_ref(&id) {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "INVALID_SNAPSHOT_ID",
            "Invalid snapshot_id",
        );
    }
    let cfg = default_backup_config(&state);
    let dir = cfg.backup_root.join(&id);
    match tokio::task::spawn_blocking(move || restore_platform_backup(&dir, &cfg)).await {
        Ok(Ok(report)) => Json(report).into_response(),
        Ok(Err(err)) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "RESTORE_FAILED", err),
        Err(err) => err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            "RESTORE_TASK_FAILED",
            err.to_string(),
        ),
    }
}

pub async fn project_list_logical_backups(
    State(state): State<Arc<OpsdAppState>>,
    AxumPath(project_ref): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return err_resp(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "Invalid token");
    }
    let cfg = default_backup_config(&state);
    let items = list_project_logical_backups(&cfg, &project_ref);
    Json(json!({ "project_ref": project_ref, "backups": items })).into_response()
}

pub async fn project_create_logical_backup(
    State(state): State<Arc<OpsdAppState>>,
    AxumPath(project_ref): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return err_resp(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "Invalid token");
    }
    let cfg = default_backup_config(&state);
    let now_ms = now_epoch_ms();
    match tokio::task::spawn_blocking(move || {
        create_project_logical_backup(&cfg, &project_ref, now_ms)
    })
    .await
    {
        Ok(Ok(rec)) => (StatusCode::CREATED, Json(rec)).into_response(),
        Ok(Err(err)) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "BACKUP_FAILED", err),
        Err(err) => err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            "BACKUP_TASK_FAILED",
            err.to_string(),
        ),
    }
}

pub async fn project_get_logical_backup(
    State(state): State<Arc<OpsdAppState>>,
    AxumPath((project_ref, backup_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return err_resp(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "Invalid token");
    }
    let cfg = default_backup_config(&state);
    match get_project_logical_backup(&cfg, &project_ref, &backup_id) {
        Some(rec) => Json(rec).into_response(),
        None => err_resp(
            StatusCode::NOT_FOUND,
            "BACKUP_NOT_FOUND",
            format!("Logical backup '{backup_id}' not found"),
        ),
    }
}

pub async fn project_restore_logical_backup(
    State(state): State<Arc<OpsdAppState>>,
    AxumPath(project_ref): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<RestoreBackupBody>,
) -> Response {
    if !authorized(&headers, state.control_token.as_deref()) {
        return err_resp(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "Invalid token");
    }
    let id = body
        .backup_id
        .or(body.snapshot_id)
        .unwrap_or_default()
        .trim()
        .to_owned();
    if !is_safe_ref(&id) {
        return err_resp(
            StatusCode::BAD_REQUEST,
            "INVALID_BACKUP_ID",
            "Invalid backup_id",
        );
    }
    let cfg = default_backup_config(&state);
    match tokio::task::spawn_blocking(move || {
        restore_project_logical_backup(&cfg, &project_ref, &id)
    })
    .await
    {
        Ok(Ok(db)) => Json(json!({ "ok": true, "database": db })).into_response(),
        Ok(Err(err)) => err_resp(StatusCode::INTERNAL_SERVER_ERROR, "RESTORE_FAILED", err),
        Err(err) => err_resp(
            StatusCode::INTERNAL_SERVER_ERROR,
            "RESTORE_TASK_FAILED",
            err.to_string(),
        ),
    }
}
