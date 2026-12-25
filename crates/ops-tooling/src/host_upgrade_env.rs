//! Host upgrade environment, systemd identity, and post-upgrade health helpers.

use regex::Regex;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

pub const DEFAULT_MANAGEMENT_ENV_FILE: &str = "/etc/supabase/management-api.env";
pub const DEFAULT_EDGE_RUNTIME_ENV_FILE: &str = "/etc/supabase/edge-runtime.env";
pub const DEFAULT_LEGACY_CONFIG_FILE: &str = "/opt/supacloud/config.env";
pub const MANAGEMENT_SERVICE_UNIT: &str = "supacloud.service";
pub const EDGE_RUNTIME_SERVICE_UNIT: &str = "supacloud-edge-runtime.service";
pub const MANAGEMENT_BINARY_PATH: &str = "/usr/local/bin/supacloud";
pub const EDGE_RUNTIME_ALLOWED_TARGETS: &[&str] = &[
    "/usr/local/bin/supacloud-edge-runtime",
    "/opt/supacloud/bin/supacloud-edge-runtime",
];
pub const WEB_CONSOLE_CURRENT_LINK: &str = "/opt/supacloud/web-console/current";
pub const WEB_CONSOLE_RELEASES_DIR: &str = "/opt/supacloud/web-console/releases";

static EXEC_START_PATH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[{;]\s*)path=([^;}\r\n]+)").expect("systemd ExecStart path regex")
});

#[derive(Debug, Clone, Default)]
pub struct UpgradeEnvironment {
    values: BTreeMap<String, String>,
    management_env_path: PathBuf,
    edge_runtime_env_path: PathBuf,
}

impl UpgradeEnvironment {
    pub fn values(&self) -> &BTreeMap<String, String> {
        &self.values
    }

    pub fn get(&self, key: &str) -> Option<&str> {
        self.values.get(key).map(String::as_str)
    }

    pub fn management_env_path(&self) -> &Path {
        &self.management_env_path
    }

    pub fn edge_runtime_env_path(&self) -> &Path {
        &self.edge_runtime_env_path
    }

    pub fn database_url(&self) -> Result<&str, String> {
        self.get("DATABASE_URL")
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "DATABASE_URL is required for control-plane upgrade".to_owned())
    }

    pub fn backup_root(&self) -> &str {
        self.get("SUPACLOUD_CONTROL_PLANE_BACKUP_ROOT")
            .filter(|value| !value.is_empty())
            .unwrap_or(crate::control_plane_safety::DEFAULT_CONTROL_PLANE_BACKUP_ROOT)
    }

    pub fn edge_runtime_mode(&self) -> Result<&str, String> {
        match self.get("EDGE_RUNTIME_MODE").map(str::trim).unwrap_or("") {
            "" | "embedded" => Ok("embedded"),
            "external" => Ok("external"),
            other => Err(format!("Invalid persisted EDGE_RUNTIME_MODE: {other}")),
        }
    }

    pub fn edge_runtime_port(&self) -> Result<u16, String> {
        let runtime_values =
            parse_env_text(&fs::read_to_string(&self.edge_runtime_env_path).unwrap_or_default());
        let persisted = self
            .get("EDGE_RUNTIME_PORT")
            .filter(|value| !value.trim().is_empty())
            .or_else(|| runtime_values.get("EDGE_RUNTIME_PORT").map(String::as_str));
        let port = match persisted {
            Some(raw) => raw
                .trim()
                .parse::<u16>()
                .map_err(|_| format!("Invalid persisted EDGE_RUNTIME_PORT: {raw}"))?,
            None => 9005,
        };
        if port == 0 {
            return Err("Invalid persisted EDGE_RUNTIME_PORT: 0".to_owned());
        }
        Ok(port)
    }

    pub fn management_port(&self) -> u16 {
        self.get("PORT")
            .and_then(|raw| raw.trim().parse::<u16>().ok())
            .filter(|port| *port != 0)
            .unwrap_or(9090)
    }

    pub fn health_attempts(&self, key: &str, default_attempts: u32) -> u32 {
        self.get(key)
            .and_then(|raw| raw.trim().parse::<u32>().ok())
            .filter(|attempts| *attempts > 0)
            .unwrap_or(default_attempts)
    }
}

pub fn parse_env_text(text: &str) -> BTreeMap<String, String> {
    let mut values = BTreeMap::new();
    for raw_line in text.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("export ") {
            line = rest.trim_start();
        }
        let Some((key, raw_value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        let mut value = raw_value.trim().to_owned();
        if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value = value[1..value.len() - 1].to_owned();
        }
        values.insert(key.to_owned(), value);
    }
    values
}

pub fn load_upgrade_environment() -> UpgradeEnvironment {
    let management_env_path = std::env::var("SUPACLOUD_MANAGEMENT_ENV_FILE")
        .ok()
        .filter(|path| !path.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(DEFAULT_MANAGEMENT_ENV_FILE));
    let edge_runtime_env_path = std::env::var("SUPACLOUD_EDGE_RUNTIME_ENV_FILE")
        .ok()
        .filter(|path| !path.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(DEFAULT_EDGE_RUNTIME_ENV_FILE));

    let mut merged = BTreeMap::new();
    let management_values =
        parse_env_text(&fs::read_to_string(&management_env_path).unwrap_or_default());
    let load_legacy = std::env::var("SUPACLOUD_LOAD_LEGACY_CONFIG_ENV")
        .ok()
        .as_deref()
        == Some("true")
        || management_values
            .get("SUPACLOUD_LOAD_LEGACY_CONFIG_ENV")
            .map(|value| value.trim() == "true")
            .unwrap_or(false);
    if load_legacy {
        merged.extend(parse_env_text(
            &fs::read_to_string(DEFAULT_LEGACY_CONFIG_FILE).unwrap_or_default(),
        ));
    }
    merged.extend(management_values);
    // Explicit process environment wins over the persisted runtime file.
    for (key, value) in std::env::vars() {
        if matches!(
            key.as_str(),
            "DATABASE_URL"
                | "PORT"
                | "EDGE_RUNTIME_MODE"
                | "EDGE_RUNTIME_PORT"
                | "WEB_CONSOLE_DIR"
                | "SUPACLOUD_CONTROL_PLANE_BACKUP_ROOT"
                | "SUPACLOUD_UPGRADE_LOCK_FILE"
                | "SUPACLOUD_UPGRADE_HEALTH_ATTEMPTS"
                | "SUPACLOUD_UPGRADE_EDGE_HEALTH_ATTEMPTS"
                | "SUPACLOUD_GITHUB_PROXY"
                | "GH_PROXY"
                | "SUPACLOUD_ALLOW_UNVERIFIED_RELEASE"
                | "SUPACLOUD_UPGRADE_TAG"
                | "SUPACLOUD_UPGRADE_VERSION"
                | "SUPACLOUD_EDGE_RUNTIME_UPGRADE_TAG"
        ) {
            merged.insert(key, value);
        }
    }
    UpgradeEnvironment {
        values: merged,
        management_env_path,
        edge_runtime_env_path,
    }
}

pub fn require_root() -> Result<(), String> {
    if rustix::process::geteuid().as_raw() != 0 {
        return Err("Please run the upgrade with root privileges (sudo).".to_owned());
    }
    Ok(())
}

pub fn parse_systemd_exec_start_path(value: &str) -> Result<String, String> {
    let matches: Vec<&str> = EXEC_START_PATH_RE
        .captures_iter(value)
        .filter_map(|capture| capture.get(1).map(|m| m.as_str().trim()))
        .collect();
    if matches.len() != 1 {
        return Err("ExecStart must contain exactly one executable path".to_owned());
    }
    let executable_path = matches[0];
    if executable_path.is_empty()
        || !executable_path.starts_with('/')
        || executable_path.chars().any(char::is_whitespace)
    {
        return Err("ExecStart executable path must be an unambiguous absolute path".to_owned());
    }
    Ok(executable_path.to_owned())
}

pub fn parse_systemd_main_pid(value: &str) -> Result<u32, String> {
    let raw = value.trim();
    if raw.is_empty() || !raw.chars().all(|ch| ch.is_ascii_digit()) {
        return Err("MainPID must be a decimal integer".to_owned());
    }
    let pid = raw
        .parse::<u32>()
        .map_err(|_| "MainPID must be a decimal integer".to_owned())?;
    if pid <= 1 {
        return Err("MainPID must identify a running service process".to_owned());
    }
    Ok(pid)
}

pub fn parse_systemd_enabled_state(value: &str, exit_code: i32) -> Result<String, String> {
    let state = value.trim();
    if (exit_code == 0 || exit_code == 1) && (state == "enabled" || state == "disabled") {
        return Ok(state.to_owned());
    }
    Err(format!(
        "Unsupported systemd enabled state: {}",
        if state.is_empty() {
            format!("exit {exit_code}")
        } else {
            state.to_owned()
        }
    ))
}

pub fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(hex::encode(Sha256::digest(&bytes)))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveSystemdBinary {
    pub unit: String,
    pub exec_start_path: String,
    pub pid: u32,
    pub executable_path: String,
    pub sha256: String,
}

async fn command_output_with_timeout(
    program: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<std::process::Output, String> {
    let mut command = tokio::process::Command::new(program);
    command.args(args);
    let output = tokio::time::timeout(timeout, command.output())
        .await
        .map_err(|_| format!("{program} timed out after {}s", timeout.as_secs()))?
        .map_err(|e| format!("failed to execute {program}: {e}"))?;
    Ok(output)
}

pub async fn read_systemd_property(unit: &str, property: &str) -> Result<String, String> {
    let output = command_output_with_timeout(
        "systemctl",
        &["show", unit, &format!("--property={property}"), "--value"],
        Duration::from_secs(10),
    )
    .await?;
    if !output.status.success() {
        return Err(format!(
            "Failed to inspect {unit} {property}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub async fn read_systemd_enabled_state(unit: &str) -> Result<String, String> {
    let output =
        command_output_with_timeout("systemctl", &["is-enabled", unit], Duration::from_secs(10))
            .await?;
    parse_systemd_enabled_state(
        &String::from_utf8_lossy(&output.stdout),
        output.status.code().unwrap_or(1),
    )
    .map_err(|error| format!("Cannot verify {unit} enabled state: {error}"))
}

pub async fn inspect_active_systemd_binary(unit: &str) -> Result<ActiveSystemdBinary, String> {
    let exec_start_raw = read_systemd_property(unit, "ExecStart").await?;
    let exec_start_path = parse_systemd_exec_start_path(&exec_start_raw)
        .map_err(|error| format!("Cannot verify {unit} ExecStart: {error}"))?;
    let pid_raw = read_systemd_property(unit, "MainPID").await?;
    let pid = parse_systemd_main_pid(&pid_raw)
        .map_err(|error| format!("Cannot verify {unit} MainPID: {error}"))?;
    let proc_exe = format!("/proc/{pid}/exe");
    let executable_path = fs::read_link(&proc_exe)
        .map_err(|error| format!("Cannot resolve {unit} active executable at {proc_exe}: {error}"))?
        .to_string_lossy()
        .into_owned();
    let sha256 = sha256_file_hex(Path::new(&proc_exe))
        .map_err(|error| format!("Cannot hash {unit} active executable: {error}"))?;
    let stable_pid_raw = read_systemd_property(unit, "MainPID").await?;
    let stable_pid = parse_systemd_main_pid(&stable_pid_raw)
        .map_err(|error| format!("Cannot verify {unit} active MainPID: {error}"))?;
    if stable_pid != pid {
        return Err(format!(
            "Cannot verify {unit} active executable: MainPID changed from {pid} to {stable_pid}"
        ));
    }
    Ok(ActiveSystemdBinary {
        unit: unit.to_owned(),
        exec_start_path,
        pid,
        executable_path,
        sha256,
    })
}

pub async fn service_is_active(unit: &str) -> bool {
    let Ok(output) = command_output_with_timeout(
        "systemctl",
        &["is-active", "--quiet", unit],
        Duration::from_secs(10),
    )
    .await
    else {
        return false;
    };
    output.status.success()
}

pub async fn edge_runtime_service_installed() -> bool {
    let Ok(output) = command_output_with_timeout(
        "systemctl",
        &["list-unit-files", EDGE_RUNTIME_SERVICE_UNIT, "--no-legend"],
        Duration::from_secs(10),
    )
    .await
    else {
        return false;
    };
    output.status.success()
        && String::from_utf8_lossy(&output.stdout).contains(EDGE_RUNTIME_SERVICE_UNIT)
}

pub async fn reload_systemd_units() -> Result<(), String> {
    let output =
        command_output_with_timeout("systemctl", &["daemon-reload"], Duration::from_secs(30))
            .await?;
    if !output.status.success() {
        return Err(format!(
            "Failed to reload systemd units: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

pub async fn restart_service(unit: &str) -> Result<(), String> {
    let output =
        command_output_with_timeout("systemctl", &["restart", unit], Duration::from_secs(90))
            .await?;
    if !output.status.success() {
        return Err(format!(
            "Failed to restart {unit}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(())
}

async fn wait_for_http_status(
    client: &reqwest::Client,
    url: &str,
    attempts: u32,
    require_html: bool,
) -> Result<(), String> {
    let mut last_error = "timeout".to_owned();
    for _ in 0..attempts {
        match client.get(url).send().await {
            Ok(response) if response.status().is_success() => {
                if !require_html {
                    return Ok(());
                }
                let content_type = response
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                let body = response
                    .text()
                    .await
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if content_type.contains("text/html")
                    || body.contains("<!doctype html")
                    || body.contains("<html")
                {
                    return Ok(());
                }
                last_error = "response does not contain HTML".to_owned();
            }
            Ok(response) => {
                last_error = format!("health endpoint returned HTTP {}", response.status());
            }
            Err(error) => {
                last_error = error.to_string();
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    Err(last_error)
}

pub async fn wait_for_upgrade_health(
    env: &UpgradeEnvironment,
    expect_edge_runtime: bool,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| e.to_string())?;
    let management_port = env.management_port();
    let attempts = env.health_attempts("SUPACLOUD_UPGRADE_HEALTH_ATTEMPTS", 30);
    wait_for_http_status(
        &client,
        &format!("http://127.0.0.1:{management_port}/health"),
        attempts,
        false,
    )
    .await
    .map_err(|error| format!("SupaCloud failed the post-upgrade health check: {error}"))?;
    wait_for_http_status(
        &client,
        &format!("http://127.0.0.1:{management_port}/"),
        attempts,
        true,
    )
    .await
    .map_err(|error| format!("SupaCloud failed the post-upgrade Web Console check: {error}"))?;
    if expect_edge_runtime {
        let port = env.edge_runtime_port()?;
        let edge_attempts = env.health_attempts("SUPACLOUD_UPGRADE_EDGE_HEALTH_ATTEMPTS", 30);
        wait_for_http_status(
            &client,
            &format!("http://127.0.0.1:{port}/health"),
            edge_attempts,
            false,
        )
        .await
        .map_err(|error| format!("Edge Runtime failed the post-upgrade health check: {error}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_environment_file_values_and_quotes() {
        let parsed = parse_env_text(
            "# comment\nA=1\nexport B=\"two words\"\nC='single'\nD=external=embedded\nEMPTY=\n",
        );
        assert_eq!(parsed.get("A").map(String::as_str), Some("1"));
        assert_eq!(parsed.get("B").map(String::as_str), Some("two words"));
        assert_eq!(parsed.get("C").map(String::as_str), Some("single"));
        assert_eq!(
            parsed.get("D").map(String::as_str),
            Some("external=embedded")
        );
        assert_eq!(parsed.get("EMPTY").map(String::as_str), Some(""));
    }

    #[test]
    fn parses_systemd_exec_start_and_enabled_states() {
        assert_eq!(
            parse_systemd_exec_start_path(
                "{ path=/usr/local/bin/supacloud-edge-runtime ; argv[]=/usr/local/bin/supacloud-edge-runtime ; ignore_errors=no ; }"
            )
            .unwrap(),
            "/usr/local/bin/supacloud-edge-runtime"
        );
        assert!(parse_systemd_exec_start_path("relative/path").is_err());
        assert!(parse_systemd_exec_start_path("{ path=/a ; argv[]=/a ; } { path=/b ; }").is_err());
        assert_eq!(parse_systemd_main_pid("1234").unwrap(), 1234);
        assert!(parse_systemd_main_pid("0").is_err());
        assert!(parse_systemd_main_pid("12a").is_err());
        assert_eq!(
            parse_systemd_enabled_state("enabled\n", 0).unwrap(),
            "enabled"
        );
        assert_eq!(
            parse_systemd_enabled_state("disabled\n", 1).unwrap(),
            "disabled"
        );
        assert!(parse_systemd_enabled_state("masked", 1).is_err());
    }

    #[test]
    fn resolves_env_merge_priority_and_empty_quotes() {
        let env = UpgradeEnvironment {
            values: parse_env_text(
                "DATABASE_URL=postgresql://u:p@127.0.0.1/db\nEDGE_RUNTIME_MODE=\"external\"\nEDGE_RUNTIME_PORT='9111'\nPORT=9191\n",
            ),
            management_env_path: PathBuf::from("/tmp/management.env"),
            edge_runtime_env_path: PathBuf::from("/tmp/edge-runtime.env"),
        };
        assert_eq!(env.database_url().unwrap(), "postgresql://u:p@127.0.0.1/db");
        assert_eq!(env.edge_runtime_mode().unwrap(), "external");
        assert_eq!(env.edge_runtime_port().unwrap(), 9111);
        assert_eq!(env.management_port(), 9191);
        assert_eq!(env.health_attempts("MISSING", 5), 5);
    }
}
