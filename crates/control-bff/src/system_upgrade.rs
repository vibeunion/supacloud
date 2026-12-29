//! Real `/v1/system/upgrades` dispatch and status projection for the host upgrade transaction.

use crate::state::{authorize_admin, json_error, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path as FsPath, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

const DEFAULT_STAGE_ROOT: &str = "/var/lib/supacloud/upgrade-staging";
const DEFAULT_RUN_ROOT: &str = "/var/lib/supacloud/upgrade-runs";
const DEFAULT_LOG_ROOT: &str = "/var/log/supacloud";
const DEFAULT_BINARY_PATH: &str = "/usr/local/bin/supacloud";
const DEFAULT_LOCK_PATH: &str = "/run/lock/supacloud-upgrade.lock";
const CONTROL_PLANE_SAFETY_PREFIX: &str = "SUPACLOUD_CONTROL_PLANE_UPGRADE_SAFETY=";
const UPGRADE_FAILURE_PREFIX: &str = "SUPACLOUD_UPGRADE_FAILURE=";

#[derive(Debug, Clone)]
struct UpgradePaths {
    transaction_id: String,
    stage_root: PathBuf,
    run_root: PathBuf,
    log_root: PathBuf,
    binary_path: PathBuf,
    lock_path: String,
    edge_runtime_mode: String,
}

impl UpgradePaths {
    fn from_environment(transaction_id: String) -> Self {
        Self {
            transaction_id,
            stage_root: env_path("SUPACLOUD_UPGRADE_STAGE_ROOT", DEFAULT_STAGE_ROOT),
            run_root: env_path("SUPACLOUD_UPGRADE_RUN_ROOT", DEFAULT_RUN_ROOT),
            log_root: env_path("SUPACLOUD_UPGRADE_LOG_ROOT", DEFAULT_LOG_ROOT),
            binary_path: env_path("SUPACLOUD_UPGRADE_BINARY_PATH", DEFAULT_BINARY_PATH),
            lock_path: std::env::var("SUPACLOUD_UPGRADE_LOCK_PATH")
                .ok()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| DEFAULT_LOCK_PATH.to_owned()),
            edge_runtime_mode: resolve_edge_runtime_mode(),
        }
    }

    fn stage_dir(&self) -> PathBuf {
        self.stage_root.join(&self.transaction_id)
    }

    fn status_file(&self) -> PathBuf {
        self.run_root
            .join(format!("{}.status", self.transaction_id))
    }

    fn log_file(&self) -> PathBuf {
        self.log_root
            .join(format!("upgrade-{}.log", self.transaction_id))
    }

    fn unit_name(&self) -> String {
        format!("supacloud-upgrade-{}.service", self.transaction_id)
    }
}

fn env_path(key: &str, default: &str) -> PathBuf {
    std::env::var(key)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(default))
}

fn resolve_edge_runtime_mode() -> String {
    if let Ok(value) = std::env::var("EDGE_RUNTIME_MODE") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    let env_file = std::env::var("SUPACLOUD_MANAGEMENT_ENV_FILE")
        .unwrap_or_else(|_| "/etc/supabase/management-api.env".to_owned());
    let Ok(contents) = fs::read_to_string(env_file) else {
        return String::new();
    };
    for line in contents.lines() {
        let trimmed = line.trim();
        let normalized = trimmed.strip_prefix("export ").unwrap_or(trimmed).trim();
        if let Some(value) = parse_env_value(normalized, "EDGE_RUNTIME_MODE") {
            return value;
        }
    }
    String::new()
}

fn parse_env_value(line: &str, key: &str) -> Option<String> {
    let rest = line.strip_prefix(&format!("{key}="))?;
    let trimmed = rest.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        return Some(trimmed[1..trimmed.len() - 1].to_owned());
    }
    Some(trimmed.to_owned())
}

fn normalize_exact_semver(raw: &str, field: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let without_v = trimmed.strip_prefix('v').unwrap_or(trimmed);
    let stable = regex::Regex::new(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
        .expect("stable semver regex");
    if !stable.is_match(without_v) {
        return Err(format!(
            "{field} must be an exact stable semantic version (e.g. 0.139.3)"
        ));
    }
    Ok(without_v.to_owned())
}

fn normalize_github_proxy(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed
        .chars()
        .any(|ch| " \t\r\n;&|`$<>{ }[]()*!?\\'\"".contains(ch) || ch.is_control())
    {
        return Err("Invalid github_proxy".to_owned());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "direct" || lower == "none" {
        return Ok(Some(lower));
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "Invalid github_proxy URL".to_owned())?;
    if parsed.scheme() != "https" {
        return Err("github_proxy must use HTTPS".to_owned());
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(
            "github_proxy must not contain credentials, query strings, or fragments".to_owned(),
        );
    }
    Ok(Some(parsed.to_string()))
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn build_broker_upgrade_script(
    paths: &UpgradePaths,
    target_version: &str,
    edge_runtime_version: Option<&str>,
    github_proxy: Option<&str>,
) -> String {
    let stage_dir = paths.stage_dir();
    let status_file = paths.status_file();
    let log_file = paths.log_file();
    let runner_path = stage_dir.join("runner");
    let upgrade_args = match edge_runtime_version {
        Some(edge) => format!(
            "upgrade --yes --target-version {} --edge-runtime-version {}",
            shell_quote(target_version),
            shell_quote(edge)
        ),
        None => format!(
            "upgrade --yes --target-version {}",
            shell_quote(target_version)
        ),
    };
    let proxy_env = match github_proxy {
        Some(proxy) if !["direct", "none"].contains(&proxy.to_ascii_lowercase().as_str()) => {
            format!("export SUPACLOUD_GITHUB_PROXY={}", shell_quote(proxy))
        }
        _ => "unset SUPACLOUD_GITHUB_PROXY SUPACLOUD_GITHUB_PROXIES".to_owned(),
    };
    [
        "#!/usr/bin/env bash".to_owned(),
        "set -euo pipefail".to_owned(),
        "umask 077".to_owned(),
        "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".to_owned(),
        "export PATH".to_owned(),
        format!("STAGE={}", shell_quote(&stage_dir.to_string_lossy())),
        format!("STATUS={}", shell_quote(&status_file.to_string_lossy())),
        format!("LOG={}", shell_quote(&log_file.to_string_lossy())),
        format!(
            "SOURCE_BIN={}",
            shell_quote(&paths.binary_path.to_string_lossy())
        ),
        format!("RUNNER={}", shell_quote(&runner_path.to_string_lossy())),
        "write_status() { local next=\"${STATUS}.next\"; printf '%s\\n' \"$1\" > \"$next\"; chmod 600 \"$next\"; mv -f \"$next\" \"$STATUS\"; }".to_owned(),
        "finish() {".to_owned(),
        "  local code=$?".to_owned(),
        "  trap '' HUP INT TERM".to_owned(),
        "  trap - EXIT".to_owned(),
        "  set +e".to_owned(),
        "  rm -rf -- \"$STAGE\" || true".to_owned(),
        "  if [ \"$code\" -eq 0 ]; then write_status SUCCEEDED || true; else write_status \"FAILED:${code}:TRANSACTION\" || true; fi".to_owned(),
        "  exit \"$code\"".to_owned(),
        "}".to_owned(),
        "trap finish EXIT".to_owned(),
        "trap 'exit 129' HUP".to_owned(),
        "trap 'exit 130' INT".to_owned(),
        "trap 'exit 143' TERM".to_owned(),
        "exec >>\"$LOG\" 2>&1".to_owned(),
        "write_status RUNNING".to_owned(),
        proxy_env,
        "install -m 0755 \"$SOURCE_BIN\" \"$RUNNER\"".to_owned(),
        "\"$RUNNER\" --control-plane-upgrade-preflight".to_owned(),
        format!("\"$RUNNER\" {upgrade_args}"),
    ]
    .join("\n")
}

fn write_exclusive(path: &FsPath, contents: &[u8], mode: u32) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(path)
        .map_err(|e| format!("Unable to create {}: {e}", path.display()))?;
    use std::io::Write;
    file.write_all(contents)
        .map_err(|e| format!("Unable to write {}: {e}", path.display()))?;
    file.sync_all().map_err(|e| e.to_string())?;
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|e| e.to_string())
}

fn create_private_dir(path: &FsPath) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
            return Err(format!("{} must be a directory", path.display()));
        }
        return Ok(());
    }
    fs::create_dir_all(path).map_err(|e| format!("Unable to create {}: {e}", path.display()))?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())
}

fn cleanup_failed_launch(paths: &UpgradePaths) {
    let _ = fs::remove_dir_all(paths.stage_dir());
    let _ = fs::remove_file(paths.status_file());
    let _ = fs::remove_file(paths.status_file().with_extension("status.next"));
    let _ = fs::remove_file(paths.log_file());
}

struct DispatchRequest {
    target_version: String,
    edge_runtime_version: Option<String>,
    github_proxy: Option<String>,
}

fn parse_dispatch_request(body: &[u8]) -> Result<DispatchRequest, String> {
    let parsed: Value =
        serde_json::from_slice(body).map_err(|_| "Invalid JSON request body".to_owned())?;
    let object = parsed
        .as_object()
        .ok_or_else(|| "Upgrade request must be a JSON object".to_owned())?;
    let version = object
        .get("version")
        .and_then(Value::as_str)
        .ok_or_else(|| "version is required".to_owned())?;
    let target_version = normalize_exact_semver(version, "version")?;
    let edge_raw = object
        .get("edge_runtime_version")
        .or_else(|| object.get("edgeRuntimeVersion"))
        .and_then(Value::as_str);
    let edge_runtime_version = match edge_raw.map(str::trim).filter(|raw| !raw.is_empty()) {
        Some(raw) => Some(normalize_exact_semver(raw, "edge_runtime_version")?),
        None => None,
    };
    let proxy_raw = object
        .get("github_proxy")
        .or_else(|| object.get("githubProxy"))
        .and_then(Value::as_str);
    let github_proxy = normalize_github_proxy(proxy_raw)?;
    Ok(DispatchRequest {
        target_version,
        edge_runtime_version,
        github_proxy,
    })
}

fn sanitize_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .filter(|ch| !ch.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

async fn systemctl_output(args: &[&str]) -> Option<String> {
    let mut command = tokio::process::Command::new("systemctl");
    command
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let output = tokio::time::timeout(Duration::from_secs(5), command.output())
        .await
        .ok()?
        .ok()?;
    Some(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

async fn launch_broker(paths: &UpgradePaths, script_path: &FsPath) -> Result<(), String> {
    let unit = paths.unit_name();
    let mut command = tokio::process::Command::new("systemd-run");
    command
        .args([
            "--quiet",
            "--collect",
            &format!("--unit={unit}"),
            "--property=Type=exec",
            "--property=KillMode=control-group",
            "--property=TimeoutStopSec=30s",
            "/bin/bash",
        ])
        .arg(script_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(15), command.output())
        .await
        .map_err(|_| "Timed out launching host upgrade unit".to_owned())?
        .map_err(|error| format!("Failed to launch host upgrade unit: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Failed to launch host upgrade unit (exit {}): {}",
            output.status.code().unwrap_or(1),
            sanitize_text(stderr.trim(), 300)
        ));
    }
    Ok(())
}

fn probe_upgrade_lock(lock_path: &str) -> Result<(), (StatusCode, String, String)> {
    use rustix::fs::{fchmod, flock, fstat, openat, FileType, FlockOperation, Mode, OFlags, CWD};
    use rustix::io::Errno;

    let path = FsPath::new(lock_path);
    let unavailable = || {
        (
            StatusCode::CONFLICT,
            "UPGRADE_LOCK_UNAVAILABLE".to_owned(),
            "SupaCloud upgrade lock must be a regular file".to_owned(),
        )
    };
    let mode_0600 = Mode::RUSR | Mode::WUSR;
    let fd = openat(
        CWD,
        path,
        OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        mode_0600,
    )
    .map_err(|err| {
        if err == Errno::LOOP || err == Errno::ISDIR {
            unavailable()
        } else {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "500".to_owned(),
                format!("Unable to open the SupaCloud upgrade lock: {err}"),
            )
        }
    })?;
    let stat = fstat(&fd).map_err(|err| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "500".to_owned(),
            format!("Unable to inspect the SupaCloud upgrade lock: {err}"),
        )
    })?;
    if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
        return Err(unavailable());
    }
    fchmod(&fd, mode_0600).map_err(|err| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "500".to_owned(),
            format!("Unable to secure the SupaCloud upgrade lock: {err}"),
        )
    })?;
    match flock(&fd, FlockOperation::NonBlockingLockExclusive) {
        Ok(()) => {
            let _ = flock(&fd, FlockOperation::Unlock);
            Ok(())
        }
        Err(err) if err == Errno::WOULDBLOCK || err == Errno::AGAIN => Err((
            StatusCode::CONFLICT,
            "UPGRADE_IN_PROGRESS".to_owned(),
            "Another SupaCloud upgrade transaction is currently running".to_owned(),
        )),
        Err(err) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "500".to_owned(),
            format!("Unable to probe the SupaCloud upgrade lock: {err}"),
        )),
    }
}

pub async fn trigger_system_upgrade(input: Value) -> Result<Value, (StatusCode, String, String)> {
    let raw_body = serde_json::to_vec(&input).map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            "400".to_owned(),
            "Invalid JSON request body".to_owned(),
        )
    })?;
    let request = parse_dispatch_request(&raw_body)
        .map_err(|message| (StatusCode::BAD_REQUEST, "400".to_owned(), message))?;
    let transaction_id = Uuid::new_v4().to_string().to_lowercase();
    let paths = UpgradePaths::from_environment(transaction_id.clone());
    if request.edge_runtime_version.is_some() && paths.edge_runtime_mode != "external" {
        return Err((
            StatusCode::CONFLICT,
            "EXTERNAL_EDGE_MODE_REQUIRED".to_owned(),
            "Edge Runtime component upgrade requires persisted EDGE_RUNTIME_MODE=external"
                .to_owned(),
        ));
    }
    probe_upgrade_lock(&paths.lock_path)?;

    let stage_dir = paths.stage_dir();
    create_private_dir(&paths.stage_root).map_err(launch_error)?;
    create_private_dir(&paths.run_root).map_err(launch_error)?;
    create_private_dir(&paths.log_root).map_err(launch_error)?;
    fs::create_dir(&stage_dir)
        .map_err(|e| format!("Unable to create upgrade staging directory: {e}"))
        .map_err(launch_error)?;
    fs::set_permissions(&stage_dir, fs::Permissions::from_mode(0o700))
        .map_err(|error| launch_error(error.to_string()))?;

    let script_path = stage_dir.join("run.sh");
    let script = build_broker_upgrade_script(
        &paths,
        &request.target_version,
        request.edge_runtime_version.as_deref(),
        request.github_proxy.as_deref(),
    );
    let preparation = (|| -> Result<(), String> {
        write_exclusive(&paths.log_file(), b"", 0o600)?;
        let next_status = paths.status_file().with_extension("status.next");
        write_exclusive(&next_status, b"PREPARED\n", 0o600)?;
        fs::rename(&next_status, paths.status_file()).map_err(|e| e.to_string())?;
        write_exclusive(&script_path, format!("{script}\n").as_bytes(), 0o700)?;
        Ok(())
    })();
    if let Err(error) = preparation {
        cleanup_failed_launch(&paths);
        return Err((StatusCode::INTERNAL_SERVER_ERROR, "500".to_owned(), error));
    }
    if let Err(error) = launch_broker(&paths, &script_path).await {
        cleanup_failed_launch(&paths);
        return Err((StatusCode::INTERNAL_SERVER_ERROR, "500".to_owned(), error));
    }
    Ok(json!({
        "schema": "supacloud.system.upgrade-dispatch.v1",
        "transaction_id": transaction_id,
        "target_version": request.target_version,
        "edge_runtime_version": request.edge_runtime_version,
        "unit": paths.unit_name(),
        "status": "PREPARED",
    }))
}

fn launch_error(message: String) -> (StatusCode, String, String) {
    (StatusCode::INTERNAL_SERVER_ERROR, "500".to_owned(), message)
}

fn read_log_tail(path: &FsPath) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.file_type().is_symlink() {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    let len = meta.len();
    if len > 8192 {
        file.seek(SeekFrom::End(-8192)).ok()?;
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn extract_summary(log: &str) -> Option<String> {
    for line in log.lines().rev() {
        if let Some(raw) = line.strip_prefix(UPGRADE_FAILURE_PREFIX) {
            if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
                if let Some(summary) = parsed.get("summary").and_then(Value::as_str) {
                    let clean = sanitize_text(summary, 300);
                    if !clean.is_empty() {
                        return Some(clean);
                    }
                }
            }
            // A malformed failure receipt must not hide a later safety receipt;
            // older lines were already emitted before the failure.
        } else if line.starts_with(CONTROL_PLANE_SAFETY_PREFIX) {
            return Some("Verified control-plane upgrade transaction committed".to_owned());
        }
    }
    None
}

fn validate_transaction_id(raw: &str) -> Result<String, String> {
    let uuid =
        Uuid::parse_str(raw).map_err(|_| "transaction_id must be a valid UUID v4".to_owned())?;
    if uuid.get_version_num() != 4 {
        return Err("transaction_id must be a valid UUID v4".to_owned());
    }
    Ok(uuid.to_string().to_lowercase())
}

pub async fn inspect_system_upgrade(
    transaction_id_raw: &str,
) -> Result<Value, (StatusCode, String, String)> {
    let transaction_id = validate_transaction_id(transaction_id_raw)
        .map_err(|message| (StatusCode::BAD_REQUEST, "400".to_owned(), message))?;
    let paths = UpgradePaths::from_environment(transaction_id.clone());
    let status_path = paths.status_file();
    let status_meta = fs::symlink_metadata(&status_path).map_err(|_| {
        (
            StatusCode::NOT_FOUND,
            "UPGRADE_TRANSACTION_NOT_FOUND".to_owned(),
            format!("Upgrade transaction {transaction_id} not found"),
        )
    })?;
    if !status_meta.file_type().is_file() || status_meta.file_type().is_symlink() {
        return Err((
            StatusCode::NOT_FOUND,
            "UPGRADE_TRANSACTION_NOT_FOUND".to_owned(),
            format!("Upgrade transaction {transaction_id} not found"),
        ));
    }
    let raw_status = fs::read_to_string(&status_path)
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "500".to_owned(),
                e.to_string(),
            )
        })?
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_owned();
    let raw_status = if raw_status.is_empty() {
        "UNKNOWN".to_owned()
    } else {
        raw_status
    };
    let unit = paths.unit_name();
    let service_state = systemctl_output(&["is-active", &unit])
        .await
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "unknown".to_owned());
    let unit_load_state = systemctl_output(&["show", "--property=LoadState", "--value", &unit])
        .await
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "not-found".to_owned());
    let lifecycle = if raw_status == "SUCCEEDED" {
        "succeeded"
    } else if raw_status.starts_with("FAILED:") {
        "failed"
    } else {
        "running"
    };
    let summary = read_log_tail(&paths.log_file()).and_then(|log| extract_summary(&log));
    let mut response = json!({
        "schema": "supacloud.system.upgrade-status.v1",
        "transaction_id": transaction_id,
        "lifecycle": lifecycle,
        "status": raw_status,
        "service_state": service_state,
        "unit_load_state": unit_load_state,
    });
    if let Some(summary) = summary {
        response["summary"] = Value::String(summary);
    }
    Ok(response)
}

pub async fn trigger_system_upgrade_handler(
    State(state): State<Arc<ControlBffState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    if method != Method::POST {
        return json_error(StatusCode::METHOD_NOT_ALLOWED, "405", "Method not allowed");
    }
    let parsed: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "400", "Invalid JSON request body"),
    };
    match trigger_system_upgrade(parsed).await {
        Ok(receipt) => Json(receipt).into_response(),
        Err((status, code, message)) => json_error(status, &code, message),
    }
}

pub async fn inspect_system_upgrade_handler(
    State(state): State<Arc<ControlBffState>>,
    Path(transaction_id): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_admin(&state, &method, &uri, &headers).await {
        return resp;
    }
    match inspect_system_upgrade(&transaction_id).await {
        Ok(status) => Json(status).into_response(),
        Err((status, code, message)) => json_error(status, &code, message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_upgrade_versions_and_proxy() {
        let request = parse_dispatch_request(
            br#"{"version":"v0.172.1","edge_runtime_version":"0.53.0","github_proxy":"https://proxy.example.com/"}"#,
        )
        .unwrap();
        assert_eq!(request.target_version, "0.172.1");
        assert_eq!(request.edge_runtime_version.as_deref(), Some("0.53.0"));
        assert_eq!(
            request.github_proxy.as_deref(),
            Some("https://proxy.example.com/")
        );
        assert!(parse_dispatch_request(br#"{"version":"0.172.1-rc.1"}"#).is_err());
        assert!(parse_dispatch_request(br#"{"version":"1.2"}"#).is_err());
        assert!(parse_dispatch_request(
            br#"{"version":"0.172.1","github_proxy":"http://proxy.example.com"}"#
        )
        .is_err());
        assert!(parse_dispatch_request(
            br#"{"version":"0.172.1","github_proxy":"https://user:pass@proxy.example.com"}"#
        )
        .is_err());
        assert!(
            parse_dispatch_request(br#"{"version":"0.172.1","github_proxy":"direct"}"#)
                .unwrap()
                .github_proxy
                .as_deref()
                .is_some_and(|value| value == "direct")
        );
    }

    #[test]
    fn validates_transaction_ids_as_uuid_v4() {
        assert_eq!(
            validate_transaction_id("11111111-2222-4333-8444-555555555555").unwrap(),
            "11111111-2222-4333-8444-555555555555"
        );
        assert!(validate_transaction_id("../escape").is_err());
        assert!(validate_transaction_id("11111111-2222-1333-8444-555555555555").is_err());
    }

    #[test]
    fn builds_broker_script_with_exact_version_and_proxy() {
        let paths = UpgradePaths {
            transaction_id: "11111111-2222-4333-8444-555555555555".to_owned(),
            stage_root: PathBuf::from("/tmp/stage"),
            run_root: PathBuf::from("/tmp/run"),
            log_root: PathBuf::from("/tmp/log"),
            binary_path: PathBuf::from("/usr/local/bin/supacloud"),
            lock_path: "/tmp/lock".to_owned(),
            edge_runtime_mode: "external".to_owned(),
        };
        let script = build_broker_upgrade_script(
            &paths,
            "0.172.1",
            Some("0.53.0"),
            Some("https://proxy.example.com"),
        );
        assert!(script.contains("export SUPACLOUD_GITHUB_PROXY='https://proxy.example.com'"));
        assert!(script.contains("--target-version '0.172.1' --edge-runtime-version '0.53.0'"));
        assert!(script.contains("--control-plane-upgrade-preflight"));
        assert!(script.contains("/tmp/run/11111111-2222-4333-8444-555555555555.status"));
        assert!(script.contains("/tmp/log/upgrade-11111111-2222-4333-8444-555555555555.log"));
    }

    #[test]
    fn extracts_sanitized_upgrade_summary() {
        let log = format!("old\n{UPGRADE_FAILURE_PREFIX}{{\"summary\":\"boom\\u0007\"}}\n");
        assert_eq!(extract_summary(&log).as_deref(), Some("boom"));
        assert_eq!(
            extract_summary("SUPACLOUD_CONTROL_PLANE_UPGRADE_SAFETY={}\n").as_deref(),
            Some("Verified control-plane upgrade transaction committed")
        );
        assert_eq!(extract_summary("no receipt"), None);
    }

    #[test]
    fn probe_upgrade_lock_detects_contention_and_rejects_symlinks() {
        use rustix::fs::{flock, openat, FlockOperation, Mode, OFlags, CWD};

        let dir = tempfile::tempdir().unwrap();
        let lock_file = dir.path().join("supacloud-upgrade.lock");
        let lock_str = lock_file.to_str().unwrap();

        probe_upgrade_lock(lock_str).expect("unlocked file should succeed");

        let held_fd = openat(
            CWD,
            &lock_file,
            OFlags::RDWR | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )
        .unwrap();
        flock(&held_fd, FlockOperation::NonBlockingLockExclusive).unwrap();
        let err = probe_upgrade_lock(lock_str).expect_err("held lock should return 409");
        assert_eq!(err.0, StatusCode::CONFLICT);
        assert_eq!(err.1, "UPGRADE_IN_PROGRESS");
        drop(held_fd);

        probe_upgrade_lock(lock_str).expect("released lock should succeed");

        let symlink_path = dir.path().join("symlink.lock");
        std::os::unix::fs::symlink(&lock_file, &symlink_path).unwrap();
        let sym_err = probe_upgrade_lock(symlink_path.to_str().unwrap())
            .expect_err("symlink lock must be rejected via O_NOFOLLOW");
        assert_eq!(sym_err.0, StatusCode::CONFLICT);
        assert_eq!(sym_err.1, "UPGRADE_LOCK_UNAVAILABLE");
    }
}
