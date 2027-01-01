//! Privileged systemd unit validation, broker request execution, and unit state helpers.
//!
//! Replaces legacy TypeScript `systemd-unit-broker.ts`.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;
use std::process::Command;
use std::sync::LazyLock;
use uuid::Uuid;

pub const DEFAULT_UNIT_REQUEST_DIR: &str = "/run/supacloud-unit-requests";
pub const MAX_UNIT_BYTES: usize = 16 * 1024;

pub const MANAGED_TENANT_RUNTIME_UNIT_LIST_PATTERNS: &[&str] = &[
    "supacloud-postrust@*",
    "supacloud-pgrst@*",
    "supacloud-gotrue@*",
];

static MANAGED_UNIT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(?:supacloud-ferriskey\.service|supacloud-(?:pgrst|postrust|gotrue)@\.service|supacloud-frontend-[a-z0-9-]{1,64}\.service|supacloud-application-[a-z0-9-]{1,20}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}-[a-z][a-z0-9-]{0,62}\.service)$",
    )
    .expect("managed unit regex")
});

static MANAGED_IDENTITY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^supacloud-(?:%i|[a-z0-9-]{1,20})$").expect("identity regex"));

static APP_ENV_FILE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^/var/supacloud/application-runtime/([a-z0-9-]{1,20})/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})/([a-z][a-z0-9-]{0,62})\.env$",
    )
    .expect("app env regex")
});

static POSTRUST_ENV_FILE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/etc/supabase/[A-Za-z0-9_-]{1,64}/%i\.env$").expect("postrust env regex")
});

static GOTRUE_ENV_FILE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/etc/supabase/[A-Za-z0-9_-]{1,64}/%i_gotrue\.env$").expect("gotrue env regex")
});

static FERRISKEY_ENV_FILE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/etc/supabase/[A-Za-z0-9_/-]{0,64}ferriskey\.env$")
        .expect("ferriskey env regex")
});

static FRONTEND_ENV_FILE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^/var/supacloud/frontends/([a-z0-9-]{1,20})/([a-f0-9]{8})/\.env$")
        .expect("frontend env regex")
});

static DIRECTIVE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([A-Za-z][A-Za-z0-9]*)=(.*)$").expect("directive regex"));

static CPU_QUOTA_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[1-9][0-9]{0,3}%$").expect("cpu quota regex"));

static MANAGED_TENANT_UNIT_NAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^supacloud-(?:gotrue|postrust|pgrst)@([a-z0-9-]{1,64})\.service$")
        .expect("managed tenant unit regex")
});

const UNIT_DIRECTIVES: &[&str] = &[
    "After",
    "Description",
    "Documentation",
    "StartLimitBurst",
    "StartLimitIntervalSec",
    "Wants",
];

const SERVICE_DIRECTIVES: &[&str] = &[
    "CPUWeight",
    "Environment",
    "EnvironmentFile",
    "ExecReload",
    "ExecStart",
    "AmbientCapabilities",
    "CapabilityBoundingSet",
    "Group",
    "LimitNOFILE",
    "LockPersonality",
    "MemoryMax",
    "NoNewPrivileges",
    "PrivateTmp",
    "ProtectHome",
    "ProtectSystem",
    "ReadOnlyPaths",
    "RestrictRealtime",
    "RestrictSUIDSGID",
    "Restart",
    "RestartSec",
    "SyslogIdentifier",
    "TimeoutStopSec",
    "Type",
    "User",
    "WorkingDirectory",
    "CPUQuota",
    "CPUAccounting",
    "MemoryAccounting",
    "MemorySwapMax",
    "KillMode",
];

const INSTALL_DIRECTIVES: &[&str] = &["WantedBy"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemctlOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SystemdActualState {
    Running,
    Starting,
    Stopped,
    Error,
}

impl SystemdActualState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Starting => "starting",
            Self::Stopped => "stopped",
            Self::Error => "error",
        }
    }
}

pub fn map_systemd_unit_state(state: &str) -> SystemdActualState {
    match state.trim() {
        "active" => SystemdActualState::Running,
        "activating" | "reloading" => SystemdActualState::Starting,
        "failed" => SystemdActualState::Error,
        _ => SystemdActualState::Stopped,
    }
}

pub fn parse_postrust_activity(output: &str, exit_code: i32) -> Result<bool, String> {
    let activity = output.trim();
    if exit_code == 0 && activity == "active" {
        return Ok(true);
    }
    if exit_code == 3 && matches!(activity, "inactive" | "failed" | "unknown") {
        return Ok(false);
    }
    Err("Unable to determine Postrust systemd activity".to_owned())
}

pub fn parse_managed_tenant_runtime_unit_refs(unit_output: &str) -> Vec<String> {
    let mut refs = BTreeSet::new();
    for raw_line in unit_output.lines() {
        let col = raw_line.split_whitespace().next().unwrap_or("");
        if let Some(m) = MANAGED_TENANT_UNIT_NAME_RE
            .captures(col)
            .and_then(|caps| caps.get(1))
        {
            refs.insert(m.as_str().to_owned());
        }
    }
    refs.into_iter().collect()
}

pub fn assert_managed_unit_name(unit_name: &str) -> Result<(), String> {
    if !MANAGED_UNIT_RE.is_match(unit_name) {
        return Err(format!(
            "Systemd unit {unit_name} is outside the SupaCloud allow-list"
        ));
    }
    Ok(())
}

fn allowed_directives(section: &str) -> Option<&'static [&'static str]> {
    match section {
        "Unit" => Some(UNIT_DIRECTIVES),
        "Service" => Some(SERVICE_DIRECTIVES),
        "Install" => Some(INSTALL_DIRECTIVES),
        _ => None,
    }
}

fn has_directive_in_section(content: &str, target_section: &str, target_directive: &str) -> bool {
    let mut section = "";
    let prefix = format!("{target_directive}=");
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if let Some(inner) = line
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .filter(|inner| !inner.is_empty() && inner.chars().all(|c| c.is_ascii_alphabetic()))
        {
            section = inner;
            continue;
        }
        if section == target_section && line.starts_with(&prefix) {
            return true;
        }
    }
    false
}

pub fn has_canonical_start_limit_directives(content: &str) -> bool {
    has_directive_in_section(content, "Unit", "StartLimitBurst")
        && has_directive_in_section(content, "Unit", "StartLimitIntervalSec")
        && !has_directive_in_section(content, "Service", "StartLimitBurst")
        && !has_directive_in_section(content, "Service", "StartLimitIntervalSec")
}

fn is_allowed_environment_file(unit_name: &str, value: &str) -> bool {
    if unit_name.starts_with("supacloud-application-") {
        if let Some(caps) = APP_ENV_FILE_RE.captures(value) {
            let expected = format!(
                "supacloud-application-{}-{}-{}.service",
                &caps[1], &caps[2], &caps[3]
            );
            return unit_name == expected;
        }
        let configured_root = crate::application_runtime::resolved_application_runtime_root();
        let root_prefix = format!(
            "{}/",
            configured_root.to_string_lossy().trim_end_matches('/')
        );
        if let Some(rel) = value.strip_prefix(&root_prefix) {
            let normalized = format!("/var/supacloud/application-runtime/{rel}");
            if let Some(caps) = APP_ENV_FILE_RE.captures(&normalized) {
                let expected = format!(
                    "supacloud-application-{}-{}-{}.service",
                    &caps[1], &caps[2], &caps[3]
                );
                return unit_name == expected;
            }
        }
        return false;
    }
    if unit_name == "supacloud-postrust@.service" {
        return POSTRUST_ENV_FILE_RE.is_match(value);
    }
    if unit_name == "supacloud-gotrue@.service" {
        return GOTRUE_ENV_FILE_RE.is_match(value);
    }
    if unit_name == "supacloud-ferriskey.service" {
        return FERRISKEY_ENV_FILE_RE.is_match(value);
    }
    if let Some(caps) = FRONTEND_ENV_FILE_RE.captures(value) {
        let expected = format!("supacloud-frontend-{}-{}.service", &caps[1], &caps[2]);
        return unit_name == expected;
    }
    false
}

#[derive(Default)]
struct UnitPolicyState {
    section: String,
    sections: BTreeSet<String>,
    user: String,
    group: String,
    no_new_privileges: bool,
    environment_file: String,
}

fn contains_disallowed_control_char(content: &str) -> bool {
    content
        .bytes()
        .any(|b| matches!(b, 0x00..=0x09 | 0x0b..=0x1f | 0x7f))
}

pub fn assert_managed_systemd_unit_content(unit_name: &str, content: &str) -> Result<(), String> {
    assert_managed_unit_name(unit_name)?;
    if content.is_empty()
        || content.len() > MAX_UNIT_BYTES
        || contains_disallowed_control_char(content)
    {
        return Err(format!("Systemd unit {unit_name} has invalid content"));
    }

    let mut state = UnitPolicyState::default();
    for line in content.split('\n') {
        if line.is_empty() || line.trim_start().starts_with(['#', ';']) {
            continue;
        }
        if line.ends_with('\\') {
            return Err(format!("Systemd unit {unit_name} uses a line continuation"));
        }
        if matches!(line, "[Unit]" | "[Service]" | "[Install]") {
            let sec = &line[1..line.len() - 1];
            if !state.sections.insert(sec.to_owned()) {
                return Err(format!("Systemd unit {unit_name} repeats [{sec}]"));
            }
            state.section = sec.to_owned();
            continue;
        }

        let Some(caps) = DIRECTIVE_RE.captures(line) else {
            return Err(format!(
                "Systemd unit {unit_name} contains an unsupported directive"
            ));
        };
        let key = &caps[1];
        let value = &caps[2];
        let Some(allowed) = allowed_directives(&state.section) else {
            return Err(format!(
                "Systemd unit {unit_name} contains an unsupported directive"
            ));
        };
        if !allowed.contains(&key) {
            return Err(format!(
                "Systemd unit {unit_name} contains an unsupported directive"
            ));
        }

        let invalid_resource = (key == "CPUQuota"
            && (!CPU_QUOTA_RE.is_match(value)
                || value[..value.len() - 1]
                    .parse::<u32>()
                    .map_or(true, |pct| pct > 6400)))
            || (matches!(key, "CPUAccounting" | "MemoryAccounting") && value != "true")
            || (key == "MemorySwapMax" && value != "0")
            || (key == "KillMode" && value != "control-group");
        if invalid_resource {
            return Err(format!(
                "Systemd unit {unit_name} has invalid resource controls"
            ));
        }

        if matches!(key, "ExecStart" | "ExecReload")
            && value.starts_with(['-', '+', '!', ':', '@', '|'])
        {
            return Err(format!(
                "Systemd unit {unit_name} uses a privileged execution prefix"
            ));
        }

        if key == "NoNewPrivileges" {
            if state.no_new_privileges || value != "true" {
                return Err(format!(
                    "Systemd unit {unit_name} must enforce NoNewPrivileges"
                ));
            }
            state.no_new_privileges = true;
        }

        if matches!(key, "User" | "Group") {
            let existing = if key == "User" {
                &state.user
            } else {
                &state.group
            };
            if !existing.is_empty() || !MANAGED_IDENTITY_RE.is_match(value) {
                return Err(format!("Systemd unit {unit_name} has an invalid {key}"));
            }
            if key == "User" {
                state.user = value.to_owned();
            } else {
                state.group = value.to_owned();
            }
        }

        if key == "EnvironmentFile" {
            if !state.environment_file.is_empty() || !is_allowed_environment_file(unit_name, value)
            {
                return Err(format!(
                    "Systemd unit {unit_name} has an invalid EnvironmentFile"
                ));
            }
            state.environment_file = value.to_owned();
        }
    }

    let requires_env_file = unit_name != "supacloud-postrust@.service";
    let all_sections = ["Unit", "Service", "Install"]
        .iter()
        .all(|req| state.sections.contains(*req));
    if !all_sections
        || state.user.is_empty()
        || state.user != state.group
        || !state.no_new_privileges
        || (requires_env_file && state.environment_file.is_empty())
    {
        return Err(format!(
            "Systemd unit {unit_name} is missing its non-root runtime identity"
        ));
    }

    if unit_name.contains('@') && state.user != "supacloud-%i" {
        return Err(format!(
            "Systemd template {unit_name} must use the tenant instance identity"
        ));
    }
    if unit_name == "supacloud-ferriskey.service" && state.user != "supacloud-ferriskey" {
        return Err(format!(
            "Systemd unit {unit_name} must run under dedicated supacloud-ferriskey identity"
        ));
    }

    let tenant_suffix = state.user.strip_prefix("supacloud-").unwrap_or("");
    if unit_name.starts_with("supacloud-frontend-")
        && !unit_name.starts_with(&format!("supacloud-frontend-{tenant_suffix}-"))
    {
        return Err(format!(
            "Systemd unit {unit_name} does not match its tenant identity"
        ));
    }
    if unit_name.starts_with("supacloud-application-") {
        let configured_root = crate::application_runtime::resolved_application_runtime_root();
        let configured_prefix = format!(
            "{}/{tenant_suffix}/",
            configured_root.to_string_lossy().trim_end_matches('/')
        );
        let default_prefix = format!("/var/supacloud/application-runtime/{tenant_suffix}/");
        if !state.environment_file.starts_with(&default_prefix)
            && !state.environment_file.starts_with(&configured_prefix)
        {
            return Err(format!(
                "Systemd unit {unit_name} does not match its tenant identity"
            ));
        }
    }

    Ok(())
}

pub fn run_systemctl_sync(args: &[&str]) -> Result<SystemctlOutput, String> {
    let out = Command::new("systemctl")
        .args(args)
        .output()
        .map_err(|e| format!("failed to spawn systemctl: {e}"))?;
    Ok(SystemctlOutput {
        exit_code: out.status.code().unwrap_or(1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

pub async fn run_systemctl_async(args: &[String]) -> Result<SystemctlOutput, String> {
    let out = tokio::process::Command::new("systemctl")
        .args(args)
        .output()
        .await
        .map_err(|e| format!("failed to spawn systemctl: {e}"))?;
    Ok(SystemctlOutput {
        exit_code: out.status.code().unwrap_or(1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

pub async fn run_systemctl_args_or_throw(action: &str, args: &[String]) -> Result<(), String> {
    let res = run_systemctl_async(args).await?;
    if res.exit_code == 0 {
        return Ok(());
    }
    let detail = if !res.stderr.trim().is_empty() {
        res.stderr.trim().to_owned()
    } else if !res.stdout.trim().is_empty() {
        res.stdout.trim().to_owned()
    } else {
        format!("exit code {}", res.exit_code)
    };
    let truncated: String = detail.chars().take(300).collect();
    let target = args.get(1).map(String::as_str);
    match target {
        Some(u) if args.first().is_some_and(|value| value != "daemon-reload") => {
            Err(format!("systemctl {action} {u} failed: {truncated}"))
        }
        _ => Err(format!("systemctl {action} failed: {truncated}")),
    }
}

/// Runs a systemctl action through the pluggable `SystemdProcessSupervisor`.
pub async fn run_systemctl_or_throw(action: &str, unit: Option<&str>) -> Result<(), String> {
    crate::process_supervisor::SystemdProcessSupervisor::new()
        .run_action(action, unit)
        .await
}

/// Returns the production process supervisor (systemd-backed).
pub fn default_process_supervisor(
) -> std::sync::Arc<dyn crate::process_supervisor::ProcessSupervisor> {
    std::sync::Arc::new(crate::process_supervisor::SystemdProcessSupervisor::new())
}

pub async fn supervise_start_unit(
    supervisor: &dyn crate::process_supervisor::ProcessSupervisor,
    unit: &str,
) -> Result<(), String> {
    supervisor.start_unit(unit).await
}

pub async fn supervise_stop_unit(
    supervisor: &dyn crate::process_supervisor::ProcessSupervisor,
    unit: &str,
) -> Result<(), String> {
    supervisor.stop_unit(unit).await
}

pub async fn supervise_restart_unit(
    supervisor: &dyn crate::process_supervisor::ProcessSupervisor,
    unit: &str,
) -> Result<(), String> {
    supervisor.restart_unit(unit).await
}

pub async fn supervise_signal_unit(
    supervisor: &dyn crate::process_supervisor::ProcessSupervisor,
    unit: &str,
    signal: &str,
) -> Result<(), String> {
    supervisor.signal_unit(unit, signal).await
}

pub async fn supervise_is_unit_active(
    supervisor: &dyn crate::process_supervisor::ProcessSupervisor,
    unit: &str,
) -> Result<bool, String> {
    supervisor.is_unit_active(unit).await
}

pub async fn supervise_daemon_reload(
    supervisor: &dyn crate::process_supervisor::ProcessSupervisor,
) -> Result<(), String> {
    supervisor.daemon_reload().await
}

fn write_exclusive_0600(path: &Path, content: &str) -> Result<(), String> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut file = opts
        .open(path)
        .map_err(|e| format!("failed to create {}: {e}", path.display()))?;
    file.write_all(content.as_bytes())
        .map_err(|e| format!("failed to write {}: {e}", path.display()))
}

fn ensure_request_dir(dir: &Path) -> Result<(), String> {
    if dir.exists() {
        return Ok(());
    }
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    builder.mode(0o700);
    builder
        .create(dir)
        .map_err(|e| format!("failed to create {}: {e}", dir.display()))
}

fn request_dir() -> String {
    std::env::var("SUPACLOUD_UNIT_REQUEST_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_UNIT_REQUEST_DIR.to_owned())
}

async fn execute_broker_request(
    operation: &str,
    unit_name: &str,
    content: Option<&str>,
) -> Result<(), String> {
    assert_managed_unit_name(unit_name)?;
    let dir_str = request_dir();
    let dir = Path::new(&dir_str);
    ensure_request_dir(dir)?;
    let token = Uuid::new_v4().to_string();
    let request_path = dir.join(format!("{token}.request"));
    let source_path = dir.join(format!("{token}.unit"));

    let outcome = async {
        if let Some(unit_body) = content {
            assert_managed_systemd_unit_content(unit_name, unit_body)?;
            write_exclusive_0600(&source_path, unit_body)?;
        }
        let req_body = format!("operation={operation}\nunit_name={unit_name}\n");
        write_exclusive_0600(&request_path, &req_body)?;
        let args = vec![
            "--wait".to_owned(),
            "start".to_owned(),
            format!("supacloud-systemd-unit@{token}.service"),
        ];
        let res = run_systemctl_async(&args).await?;
        if res.exit_code != 0 {
            let detail: String = res.stderr.trim().chars().take(300).collect();
            return Err(format!(
                "Systemd unit broker failed for {unit_name}: {detail}"
            ));
        }
        Ok(())
    }
    .await;

    let _ = fs::remove_file(&request_path);
    let _ = fs::remove_file(&source_path);
    outcome
}

pub async fn install_managed_systemd_unit(unit_name: &str, content: &str) -> Result<(), String> {
    execute_broker_request("install", unit_name, Some(content)).await
}

pub async fn remove_managed_systemd_unit(unit_name: &str) -> Result<(), String> {
    execute_broker_request("remove", unit_name, None).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::systemd_templates::{
        render_postrust_systemd_template, PostrustSystemdTemplateOptions,
    };

    fn frontend_unit(user: &str, extra: &str) -> String {
        format!(
            "[Unit]\nDescription=test\n[Service]\nType=simple\nUser={user}\nGroup={user}\nNoNewPrivileges=true\nEnvironmentFile=/var/supacloud/frontends/demo/abc123ff/.env\n{extra}ExecStart=/bin/true\n[Install]\nWantedBy=multi-user.target\n"
        )
    }

    fn postrust_unit(extra: &str) -> String {
        format!(
            "[Unit]\nDescription=test\n[Service]\nType=simple\nUser=supacloud-%i\nGroup=supacloud-%i\nNoNewPrivileges=true\n{extra}ExecStart=/usr/local/libexec/supacloud/postrust-launcher %i\n[Install]\nWantedBy=multi-user.target\n"
        )
    }

    fn canonical_postrust_unit() -> String {
        render_postrust_systemd_template(&PostrustSystemdTemplateOptions {
            postrust_rts: "-N2 -A8m".to_owned(),
            postrust_binary: "/opt/supacloud/postrust-v16.5/bin/postrust".to_owned(),
            tenant_config_dir: "/etc/supabase/tenants".to_owned(),
            memory_max: "64M".to_owned(),
            cpu_weight: 20,
        })
    }

    #[test]
    fn accepts_launcher_postrust_unit_and_enforces_start_limits_under_unit() {
        let unit = canonical_postrust_unit();
        assert_managed_systemd_unit_content("supacloud-postrust@.service", &unit)
            .expect("canonical postrust unit valid");
        assert!(unit.contains("Environment=\"MALLOC_ARENA_MAX=2\""));
        assert!(has_canonical_start_limit_directives(&unit));

        let misplaced = unit
            .replace(
                "StartLimitBurst=3\nStartLimitIntervalSec=60\n\n[Service]",
                "[Service]",
            )
            .replace(
                "RestartSec=5\n",
                "RestartSec=5\nStartLimitBurst=3\nStartLimitIntervalSec=60\n",
            );
        assert!(!has_canonical_start_limit_directives(&misplaced));
        let err = assert_managed_systemd_unit_content("supacloud-postrust@.service", &misplaced)
            .expect_err("misplaced start limit must fail");
        assert!(err.contains("unsupported directive"));
    }

    #[test]
    fn enforces_environment_file_and_non_root_identity_policies() {
        assert!(assert_managed_systemd_unit_content(
            "supacloud-postrust@.service",
            &postrust_unit("EnvironmentFile=/etc/supabase/tenants/%i.env\n")
        )
        .is_ok());
        assert!(assert_managed_systemd_unit_content(
            "supacloud-postrust@.service",
            &postrust_unit("EnvironmentFile=-/etc/supabase/management-api.env\n")
        )
        .unwrap_err()
        .contains("invalid EnvironmentFile"));
        assert!(assert_managed_systemd_unit_content(
            "supacloud-frontend-demo-abc123ff.service",
            &frontend_unit("supacloud-demo", "")
        )
        .is_ok());
        assert!(assert_managed_systemd_unit_content(
            "supacloud-frontend-demo-abc123ff.service",
            &frontend_unit("root", "")
        )
        .unwrap_err()
        .contains("invalid User"));
        assert!(assert_managed_systemd_unit_content(
            "supacloud-frontend-demo-abc123ff.service",
            &frontend_unit("supacloud-demo", "ExecStartPre=/bin/sh\n")
        )
        .unwrap_err()
        .contains("unsupported directive"));
        assert!(assert_managed_systemd_unit_content(
            "supacloud-frontend-demo-abc123ff.service",
            &frontend_unit("supacloud-demo", "")
                .replace("ExecStart=/bin/true", "ExecStart=+/bin/true")
        )
        .unwrap_err()
        .contains("privileged execution prefix"));
        assert!(assert_managed_systemd_unit_content(
            "supacloud-gotrue@.service",
            &postrust_unit("").replace(
                "ExecStart=/usr/local/libexec/supacloud/postrust-launcher %i",
                "ExecStart=/usr/local/bin/gotrue"
            )
        )
        .unwrap_err()
        .contains("missing its non-root runtime identity"));
    }

    #[test]
    fn maps_systemd_states_and_postrust_activity() {
        assert_eq!(
            map_systemd_unit_state("failed\n"),
            SystemdActualState::Error
        );
        assert_eq!(
            map_systemd_unit_state("active"),
            SystemdActualState::Running
        );
        assert_eq!(
            map_systemd_unit_state("activating"),
            SystemdActualState::Starting
        );
        assert_eq!(
            map_systemd_unit_state("inactive"),
            SystemdActualState::Stopped
        );
        assert_eq!(parse_postrust_activity("active\n", 0), Ok(true));
        assert_eq!(parse_postrust_activity("unknown\n", 3), Ok(false));
        assert!(parse_postrust_activity("weird\n", 2).is_err());
    }
}
