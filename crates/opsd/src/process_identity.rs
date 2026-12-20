//! Safe Linux `/proc` process identity probe and `pidfd` termination helper for Postrust tenants.
//!
//! Replaces `packages/management-api/src/services/{linux-pidfd,postrust-process-identity}.ts`
//! using 100% safe `#![forbid(unsafe_code)]` Rust and `rustix::process::{pidfd_open, pidfd_send_signal}`.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

pub const POSTRUST_PROCESS_IDENTITY_PROBE_FLAG: &str = "--postrust-process-identity-probe-v1";
pub const POSTRUST_PROCESS_IDENTITY_TERMINATE_FLAG: &str =
    "--postrust-process-identity-terminate-v1";
pub const POSTRUST_PROCESS_IDENTITY_STDOUT_LIMIT: usize = 64 * 1024;

const POSTRUST_PROCESS_IDENTITY_STDERR_LIMIT: usize = 4 * 1024;
const POSTRUST_PROCESS_IDENTITY_TIMEOUT_MS: u64 = 5_000;
const POSTRUST_PROCESS_TERMINATION_TIMEOUT_MS: u64 = 1_000;
const MAX_LINUX_PID: i32 = 2_147_483_647;
const MAX_LINUX_ID: u32 = 4_294_967_294;
const MAX_PROC_STATUS_BYTES: usize = 16 * 1024;
const MAX_PROC_STAT_BYTES: usize = 8 * 1024;
const MAX_PROC_COMMAND_LINE_BYTES: usize = 128 * 1024;
const MAX_PROC_ENVIRONMENT_BYTES: usize = 2 * 1024 * 1024;
const MAX_EXECUTABLE_PATH_BYTES: usize = 4 * 1024;
const MAX_COMMAND_LINE_ARGUMENTS: usize = 64;
const MAX_COMMAND_LINE_ARGUMENT_BYTES: usize = 16 * 1024;
const MAX_ENVIRONMENT_NAMES: usize = 1_024;
const MAX_ENVIRONMENT_NAME_BYTES: usize = 256;
const MAX_PROCESS_START_ID_BYTES: usize = 32;
const SETPRIV_PATH: &str = "/usr/bin/setpriv";

static DECIMAL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:0|[1-9]\d*)$").expect("decimal regex"));
static ENV_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]{0,255}$").expect("env name regex"));
static SHA256_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-f0-9]{64}$").expect("sha256 regex"));

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PostrustRuntimeIdentity {
    pub uid: u32,
    pub gid: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostrustAttestedDigests {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launcher_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit_template_sha256: Option<String>,
}

impl PostrustAttestedDigests {
    pub fn is_empty(&self) -> bool {
        self.config_digest.is_none()
            && self.launcher_sha256.is_none()
            && self.unit_template_sha256.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostrustProcessIdentityProbeResult {
    pub version: u8,
    pub start_id: String,
    pub executable: String,
    pub command_line: Vec<String>,
    pub environment_names: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attested_digests: Option<PostrustAttestedDigests>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostrustProcessIdentity {
    pub start_id: String,
    pub executable: String,
    pub command_line: Vec<String>,
    pub environment_names: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attested_digests: Option<PostrustAttestedDigests>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PostrustProcessMetadata {
    pub uid: u32,
    pub gid: u32,
    pub dev: u64,
    pub ino: u64,
    pub is_directory: bool,
}

pub trait PostrustProcessIdentityCollectorOps: Send + Sync {
    fn current_uid(&self) -> Option<u32>;
    fn current_gid(&self) -> Option<u32>;
    fn read_link(&self, path: &str) -> Result<String, String>;
    fn read_file_bounded(&self, path: &str, max_bytes: usize) -> Result<Vec<u8>, String>;
}

pub struct RealCollectorOps;

impl PostrustProcessIdentityCollectorOps for RealCollectorOps {
    fn current_uid(&self) -> Option<u32> {
        #[cfg(unix)]
        {
            Some(rustix::process::getuid().as_raw())
        }
        #[cfg(not(unix))]
        {
            None
        }
    }

    fn current_gid(&self) -> Option<u32> {
        #[cfg(unix)]
        {
            Some(rustix::process::getgid().as_raw())
        }
        #[cfg(not(unix))]
        {
            None
        }
    }

    fn read_link(&self, path: &str) -> Result<String, String> {
        let target = fs::read_link(path).map_err(|e| e.to_string())?;
        target
            .into_os_string()
            .into_string()
            .map_err(|_| "Invalid process executable path".to_owned())
    }

    fn read_file_bounded(&self, path: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
        read_local_file_bounded(path, max_bytes)
    }
}

pub fn read_local_file_bounded(path: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    let limit = (max_bytes as u64).saturating_add(1);
    file.take(limit)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    if buf.len() > max_bytes {
        return Err("Postrust process identity input exceeded limit".to_owned());
    }
    Ok(buf)
}

fn parse_bounded_u64(raw: &str, min: u64, max: u64) -> Option<u64> {
    if !DECIMAL_RE.is_match(raw) {
        return None;
    }
    let val = raw.parse::<u64>().ok()?;
    if val >= min && val <= max {
        Some(val)
    } else {
        None
    }
}

pub fn parse_linux_process_id(raw_pid: &str) -> Result<i32, String> {
    parse_bounded_u64(raw_pid, 1, MAX_LINUX_PID as u64)
        .map(|v| v as i32)
        .ok_or_else(|| "Invalid Linux process id".to_owned())
}

pub fn parse_systemd_main_pid(raw_pid: &str) -> Result<i32, String> {
    parse_bounded_u64(raw_pid, 0, MAX_LINUX_PID as u64)
        .map(|v| v as i32)
        .ok_or_else(|| "Invalid systemd process id".to_owned())
}

pub fn parse_linux_runtime_id(raw_id: &str) -> Result<u32, String> {
    parse_bounded_u64(raw_id, 1, MAX_LINUX_ID as u64)
        .map(|v| v as u32)
        .ok_or_else(|| "Invalid Linux runtime id".to_owned())
}

pub fn parse_process_start_id(raw_start_id: &str) -> Result<String, String> {
    if !DECIMAL_RE.is_match(raw_start_id) || raw_start_id.len() > MAX_PROCESS_START_ID_BYTES {
        return Err("Invalid process start identity".to_owned());
    }
    Ok(raw_start_id.to_owned())
}

fn parse_probe_arguments(args: &[String]) -> Result<(i32, PostrustRuntimeIdentity), String> {
    if args.len() != 3 {
        return Err("Invalid Postrust process identity probe arguments".to_owned());
    }
    let pid = parse_linux_process_id(&args[0])
        .map_err(|_| "Invalid Postrust process identity probe arguments".to_owned())?;
    let uid = parse_linux_runtime_id(&args[1])
        .map_err(|_| "Invalid Postrust process identity probe arguments".to_owned())?;
    let gid = parse_linux_runtime_id(&args[2])
        .map_err(|_| "Invalid Postrust process identity probe arguments".to_owned())?;
    Ok((pid, PostrustRuntimeIdentity { uid, gid }))
}

fn parse_termination_arguments(
    args: &[String],
) -> Result<(i32, PostrustRuntimeIdentity, String), String> {
    if args.len() != 4 {
        return Err("Invalid Postrust process identity termination arguments".to_owned());
    }
    let (pid, identity) = parse_probe_arguments(&args[..3])
        .map_err(|_| "Invalid Postrust process identity termination arguments".to_owned())?;
    let start_id = parse_process_start_id(&args[3])
        .map_err(|_| "Invalid Postrust process identity termination arguments".to_owned())?;
    Ok((pid, identity, start_id))
}

fn decode_utf8(bytes: &[u8]) -> Result<String, String> {
    std::str::from_utf8(bytes)
        .map(str::to_owned)
        .map_err(|_| "Invalid UTF-8 in Postrust process identity".to_owned())
}

fn parse_status_id_quad(status: &str, label: &str) -> Result<[u32; 4], String> {
    let prefix = format!("{label}:");
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix(&prefix) {
            let trimmed = rest.trim();
            let parts: Vec<&str> = trimmed
                .split([' ', '\t'])
                .filter(|s| !s.is_empty())
                .collect();
            if parts.len() != 4 {
                return Err(format!("Invalid process {label} identity"));
            }
            let mut out = [0u32; 4];
            for (idx, part) in parts.iter().enumerate() {
                let parsed = parse_bounded_u64(part, 0, MAX_LINUX_ID as u64)
                    .ok_or_else(|| format!("Invalid process {label} identity"))?;
                out[idx] = parsed as u32;
            }
            return Ok(out);
        }
    }
    Err(format!("Invalid process {label} identity"))
}

fn assert_exact_status_identity(
    status: &str,
    expected: PostrustRuntimeIdentity,
    label: &str,
) -> Result<(), String> {
    let uids = parse_status_id_quad(status, "Uid")?;
    let gids = parse_status_id_quad(status, "Gid")?;
    if uids.iter().any(|&u| u != expected.uid) || gids.iter().any(|&g| g != expected.gid) {
        return Err(format!("{label} has unexpected uid/gid"));
    }
    Ok(())
}

fn assert_cleared_supplementary_groups(status: &str) -> Result<(), String> {
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("Groups:") {
            if rest.trim().is_empty() {
                return Ok(());
            }
            return Err("Probe retained supplementary groups".to_owned());
        }
    }
    Err("Cannot verify probe supplementary groups".to_owned())
}

fn assert_cleared_capabilities(status: &str) -> Result<(), String> {
    for cap in ["CapInh", "CapPrm", "CapEff", "CapAmb"] {
        let prefix = format!("{cap}:");
        let Some(line) = status.lines().find(|l| l.starts_with(&prefix)) else {
            return Err("Probe retained process capabilities".to_owned());
        };
        let raw_hex = line[prefix.len()..].trim();
        if raw_hex.is_empty() || !raw_hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("Probe retained process capabilities".to_owned());
        }
        if raw_hex.chars().any(|c| c != '0') {
            return Err("Probe retained process capabilities".to_owned());
        }
    }
    Ok(())
}

fn assert_sandboxed_runtime(
    label: &str,
    identity: PostrustRuntimeIdentity,
    ops: &dyn PostrustProcessIdentityCollectorOps,
) -> Result<(), String> {
    if ops.current_uid() != Some(identity.uid) || ops.current_gid() != Some(identity.gid) {
        return Err(format!("{label} has unexpected uid/gid"));
    }
    let self_status =
        decode_utf8(&ops.read_file_bounded("/proc/self/status", MAX_PROC_STATUS_BYTES)?)?;
    assert_exact_status_identity(&self_status, identity, label)?;
    assert_cleared_supplementary_groups(&self_status)?;
    assert_cleared_capabilities(&self_status)
}

pub fn parse_proc_start_id(stat_content: &str, expected_pid: i32) -> Result<String, String> {
    let Some(command_start) = stat_content.find(" (") else {
        return Err("Invalid process start identity".to_owned());
    };
    let Some(command_end) = stat_content.rfind(')') else {
        return Err("Invalid process start identity".to_owned());
    };
    if command_start == 0 || command_end <= command_start + 1 {
        return Err("Invalid process start identity".to_owned());
    }
    let observed_pid = parse_linux_process_id(stat_content[..command_start].trim())
        .map_err(|_| "Invalid process start identity".to_owned())?;
    if observed_pid != expected_pid {
        return Err("Process stat has unexpected process id".to_owned());
    }
    let fields: Vec<&str> = stat_content[command_end + 1..].split_whitespace().collect();
    let Some(raw_start_id) = fields.get(19) else {
        return Err("Invalid process start identity".to_owned());
    };
    parse_process_start_id(raw_start_id)
}

fn read_process_start_id(
    pid: i32,
    ops: &dyn PostrustProcessIdentityCollectorOps,
) -> Result<String, String> {
    let stat_text =
        decode_utf8(&ops.read_file_bounded(&format!("/proc/{pid}/stat"), MAX_PROC_STAT_BYTES)?)?;
    parse_proc_start_id(&stat_text, pid)
}

fn nul_delimited_entries<'a>(raw: &'a [u8], label: &str) -> Result<Vec<&'a [u8]>, String> {
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    if raw.last() != Some(&0) {
        return Err(format!("Invalid {label}"));
    }
    let mut out = Vec::new();
    let mut start = 0usize;
    for (idx, &b) in raw.iter().enumerate() {
        if b == 0 {
            out.push(&raw[start..idx]);
            start = idx + 1;
        }
    }
    Ok(out)
}

fn parse_command_line(raw: &[u8]) -> Result<Vec<String>, String> {
    let entries = nul_delimited_entries(raw, "process command line")?;
    if entries.is_empty() || entries.len() > MAX_COMMAND_LINE_ARGUMENTS {
        return Err("Invalid process command line".to_owned());
    }
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        if entry.len() > MAX_COMMAND_LINE_ARGUMENT_BYTES {
            return Err("Invalid process command line".to_owned());
        }
        out.push(decode_utf8(entry).map_err(|_| "Invalid process command line".to_owned())?);
    }
    Ok(out)
}

fn parse_process_environment(
    raw: &[u8],
) -> Result<(Vec<String>, Option<PostrustAttestedDigests>), String> {
    let entries = nul_delimited_entries(raw, "process environment")?;
    if entries.len() > MAX_ENVIRONMENT_NAMES {
        return Err("Invalid process environment".to_owned());
    }
    let mut digests = PostrustAttestedDigests::default();
    let mut names = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(sep) = entry.iter().position(|&b| b == b'=') else {
            return Err("Invalid process environment name".to_owned());
        };
        if sep == 0 || sep > MAX_ENVIRONMENT_NAME_BYTES {
            return Err("Invalid process environment name".to_owned());
        }
        let name = decode_utf8(&entry[..sep])
            .map_err(|_| "Invalid process environment name".to_owned())?;
        if !ENV_NAME_RE.is_match(&name) {
            return Err("Invalid process environment name".to_owned());
        }
        match name.as_str() {
            "SUPACLOUD_ATTEST_CONFIG_DIGEST"
            | "SUPACLOUD_ATTEST_LAUNCHER_SHA256"
            | "SUPACLOUD_ATTEST_UNIT_SHA256" => {
                let value = decode_utf8(&entry[sep + 1..])
                    .map_err(|_| "Invalid Postrust process attestation digest".to_owned())?;
                if !SHA256_RE.is_match(&value) {
                    return Err("Invalid Postrust process attestation digest".to_owned());
                }
                match name.as_str() {
                    "SUPACLOUD_ATTEST_CONFIG_DIGEST" => digests.config_digest = Some(value),
                    "SUPACLOUD_ATTEST_LAUNCHER_SHA256" => digests.launcher_sha256 = Some(value),
                    "SUPACLOUD_ATTEST_UNIT_SHA256" => digests.unit_template_sha256 = Some(value),
                    _ => {}
                }
            }
            _ => {}
        }
        names.push(name);
    }
    names.sort();
    for pair in names.windows(2) {
        if pair[0] == pair[1] {
            return Err("Duplicate process environment name".to_owned());
        }
    }
    let opt_digests = if digests.is_empty() {
        None
    } else {
        Some(digests)
    };
    Ok((names, opt_digests))
}

fn assert_executable_path(executable: &str) -> Result<(), String> {
    if !Path::new(executable).is_absolute()
        || executable.contains('\0')
        || executable.len() > MAX_EXECUTABLE_PATH_BYTES
    {
        return Err("Invalid process executable path".to_owned());
    }
    Ok(())
}

pub fn collect_postrust_process_identity(
    args: &[String],
    ops: &dyn PostrustProcessIdentityCollectorOps,
) -> Result<PostrustProcessIdentityProbeResult, String> {
    let (pid, identity) = parse_probe_arguments(args)?;
    assert_sandboxed_runtime("Probe", identity, ops)?;

    let status_before = decode_utf8(
        &ops.read_file_bounded(&format!("/proc/{pid}/status"), MAX_PROC_STATUS_BYTES)?,
    )?;
    assert_exact_status_identity(&status_before, identity, "Postrust process")?;
    let start_before = read_process_start_id(pid, ops)?;

    let executable = ops.read_link(&format!("/proc/{pid}/exe"))?;
    let cmdline_bytes =
        ops.read_file_bounded(&format!("/proc/{pid}/cmdline"), MAX_PROC_COMMAND_LINE_BYTES)?;
    let environ_bytes =
        ops.read_file_bounded(&format!("/proc/{pid}/environ"), MAX_PROC_ENVIRONMENT_BYTES)?;

    let start_after = read_process_start_id(pid, ops)?;
    let status_after = decode_utf8(
        &ops.read_file_bounded(&format!("/proc/{pid}/status"), MAX_PROC_STATUS_BYTES)?,
    )?;
    assert_exact_status_identity(&status_after, identity, "Postrust process")?;
    if start_before != start_after {
        return Err("Postrust process changed during identity probe".to_owned());
    }
    assert_executable_path(&executable)?;
    let command_line = parse_command_line(&cmdline_bytes)?;
    let (environment_names, attested_digests) = parse_process_environment(&environ_bytes)?;

    Ok(PostrustProcessIdentityProbeResult {
        version: 1,
        start_id: start_after,
        executable,
        command_line,
        environment_names,
        attested_digests,
    })
}

pub trait PidfdOperations: Send + Sync {
    fn kill_verified(
        &self,
        pid: i32,
        verify: &dyn Fn() -> Result<(), String>,
    ) -> Result<(), String>;
}

pub struct RealLinuxPidfdOps;

impl PidfdOperations for RealLinuxPidfdOps {
    fn kill_verified(
        &self,
        pid: i32,
        verify: &dyn Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        #[cfg(target_os = "linux")]
        {
            use rustix::process::{pidfd_open, pidfd_send_signal, Pid, PidfdFlags, Signal};
            let Some(target_pid) = Pid::from_raw(pid) else {
                return Err("Invalid Linux process id".to_owned());
            };
            let pidfd = pidfd_open(target_pid, PidfdFlags::empty())
                .map_err(|_| "Failed to open Postrust identity probe pidfd".to_owned())?;
            verify()?;
            pidfd_send_signal(&pidfd, Signal::KILL)
                .map_err(|_| "Failed to signal Postrust identity probe pidfd".to_owned())?;
            Ok(())
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (pid, verify);
            Err("Linux pidfd is unavailable on this platform".to_owned())
        }
    }
}

pub fn terminate_postrust_identity_probe_by_pidfd(
    args: &[String],
    ops: &dyn PostrustProcessIdentityCollectorOps,
    pidfd_ops: &dyn PidfdOperations,
) -> Result<(), String> {
    let (pid, identity, expected_start_id) = parse_termination_arguments(args)?;
    assert_sandboxed_runtime("Termination helper", identity, ops)?;
    pidfd_ops.kill_verified(pid, &|| {
        let start_before = read_process_start_id(pid, ops)?;
        let status = decode_utf8(
            &ops.read_file_bounded(&format!("/proc/{pid}/status"), MAX_PROC_STATUS_BYTES)?,
        )?;
        assert_exact_status_identity(&status, identity, "Postrust identity probe")?;
        let start_after = read_process_start_id(pid, ops)?;
        if start_before != expected_start_id || start_after != expected_start_id {
            return Err("Postrust identity probe process changed before termination".to_owned());
        }
        Ok(())
    })
}

pub fn parse_postrust_process_identity_probe_output(
    output: &[u8],
) -> Result<PostrustProcessIdentity, String> {
    if output.is_empty() || output.len() > POSTRUST_PROCESS_IDENTITY_STDOUT_LIMIT {
        return Err("Invalid Postrust process identity probe output".to_owned());
    }
    let text = std::str::from_utf8(output)
        .map_err(|_| "Invalid Postrust process identity probe output".to_owned())?;
    let Some(json_line) = text.strip_suffix('\n') else {
        return Err("Invalid Postrust process identity probe output".to_owned());
    };
    if json_line.contains('\n') {
        return Err("Invalid Postrust process identity probe output".to_owned());
    }
    let raw_map: BTreeMap<String, serde_json::Value> = serde_json::from_str(json_line)
        .map_err(|_| "Invalid Postrust process identity probe output".to_owned())?;

    let allowed_base: BTreeSet<&str> = BTreeSet::from([
        "commandLine",
        "environmentNames",
        "executable",
        "startId",
        "version",
    ]);
    let mut allowed_with_digests = allowed_base.clone();
    allowed_with_digests.insert("attestedDigests");
    let keys: BTreeSet<&str> = raw_map.keys().map(String::as_str).collect();
    let has_digests = keys == allowed_with_digests;
    if !has_digests && keys != allowed_base {
        return Err("Invalid Postrust process identity probe output".to_owned());
    }

    let parsed: PostrustProcessIdentityProbeResult = serde_json::from_str(json_line)
        .map_err(|_| "Invalid Postrust process identity probe output".to_owned())?;
    if parsed.version != 1 {
        return Err("Invalid Postrust process identity probe output".to_owned());
    }
    parse_process_start_id(&parsed.start_id)
        .map_err(|_| "Invalid Postrust process identity probe output".to_owned())?;
    assert_executable_path(&parsed.executable)
        .map_err(|_| "Invalid Postrust process identity probe output".to_owned())?;
    if parsed.executable.is_empty()
        || parsed.command_line.is_empty()
        || parsed.command_line.len() > MAX_COMMAND_LINE_ARGUMENTS
        || parsed
            .command_line
            .iter()
            .any(|a| a.len() > MAX_COMMAND_LINE_ARGUMENT_BYTES || a.contains('\0'))
    {
        return Err("Invalid Postrust process identity probe output".to_owned());
    }
    if parsed.environment_names.len() > MAX_ENVIRONMENT_NAMES
        || parsed.environment_names.iter().any(|n| {
            n.is_empty() || n.len() > MAX_ENVIRONMENT_NAME_BYTES || !ENV_NAME_RE.is_match(n)
        })
    {
        return Err("Invalid Postrust process identity probe output".to_owned());
    }
    for pair in parsed.environment_names.windows(2) {
        if pair[0] >= pair[1] {
            return Err("Invalid Postrust process identity probe output".to_owned());
        }
    }
    if has_digests {
        let Some(digests_obj) = raw_map.get("attestedDigests").and_then(|v| v.as_object()) else {
            return Err("Invalid Postrust process identity probe output".to_owned());
        };
        if digests_obj.is_empty() {
            return Err("Invalid Postrust process identity probe output".to_owned());
        }
        for (k, v) in digests_obj {
            if !matches!(
                k.as_str(),
                "configDigest" | "launcherSha256" | "unitTemplateSha256"
            ) {
                return Err("Invalid Postrust process identity probe output".to_owned());
            }
            let Some(hex_val) = v.as_str() else {
                return Err("Invalid Postrust process identity probe output".to_owned());
            };
            if !SHA256_RE.is_match(hex_val) {
                return Err("Invalid Postrust process identity probe output".to_owned());
            }
        }
    }

    Ok(PostrustProcessIdentity {
        start_id: parsed.start_id,
        executable: parsed.executable,
        command_line: parsed.command_line,
        environment_names: parsed.environment_names,
        attested_digests: parsed.attested_digests,
    })
}

pub fn build_postrust_process_identity_probe_command(
    executable: &str,
    pid: i32,
    identity: PostrustRuntimeIdentity,
) -> Result<Vec<String>, String> {
    parse_probe_arguments(&[
        pid.to_string(),
        identity.uid.to_string(),
        identity.gid.to_string(),
    ])?;
    if !Path::new(executable).is_absolute() {
        return Err("Invalid Postrust process identity probe executable".to_owned());
    }
    Ok(vec![
        SETPRIV_PATH.to_owned(),
        "--reuid".to_owned(),
        identity.uid.to_string(),
        "--regid".to_owned(),
        identity.gid.to_string(),
        "--clear-groups".to_owned(),
        "--".to_owned(),
        executable.to_owned(),
        POSTRUST_PROCESS_IDENTITY_PROBE_FLAG.to_owned(),
        pid.to_string(),
        identity.uid.to_string(),
        identity.gid.to_string(),
    ])
}

pub fn build_postrust_process_identity_termination_command(
    executable: &str,
    child_pid: i32,
    child_start_id: &str,
    identity: PostrustRuntimeIdentity,
) -> Result<Vec<String>, String> {
    parse_termination_arguments(&[
        child_pid.to_string(),
        identity.uid.to_string(),
        identity.gid.to_string(),
        child_start_id.to_owned(),
    ])?;
    if !Path::new(executable).is_absolute() {
        return Err("Invalid Postrust process identity termination executable".to_owned());
    }
    Ok(vec![
        SETPRIV_PATH.to_owned(),
        "--reuid".to_owned(),
        identity.uid.to_string(),
        "--regid".to_owned(),
        identity.gid.to_string(),
        "--clear-groups".to_owned(),
        "--".to_owned(),
        executable.to_owned(),
        POSTRUST_PROCESS_IDENTITY_TERMINATE_FLAG.to_owned(),
        child_pid.to_string(),
        identity.uid.to_string(),
        identity.gid.to_string(),
        child_start_id.to_owned(),
    ])
}

fn read_proc_dir_metadata(pid: i32) -> Result<PostrustProcessMetadata, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(format!("/proc/{pid}")).map_err(|e| e.to_string())?;
        Ok(PostrustProcessMetadata {
            uid: meta.uid(),
            gid: meta.gid(),
            dev: meta.dev(),
            ino: meta.ino(),
            is_directory: meta.is_dir(),
        })
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        Err("Linux /proc metadata is unavailable on this platform".to_owned())
    }
}

fn assert_process_owner(
    meta: PostrustProcessMetadata,
    identity: PostrustRuntimeIdentity,
) -> Result<(), String> {
    if !meta.is_directory || meta.uid != identity.uid || meta.gid != identity.gid {
        return Err("Postrust process has unexpected owner".to_owned());
    }
    Ok(())
}

pub async fn probe_postrust_process_identity_live(
    pid: i32,
    identity: PostrustRuntimeIdentity,
) -> Result<PostrustProcessIdentity, String> {
    parse_probe_arguments(&[
        pid.to_string(),
        identity.uid.to_string(),
        identity.gid.to_string(),
    ])?;
    let before = read_proc_dir_metadata(pid)?;
    assert_process_owner(before, identity)?;

    let current_exe = std::env::current_exe()
        .and_then(fs::canonicalize)
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .into_owned();
    let cmd = build_postrust_process_identity_probe_command(&current_exe, pid, identity)?;
    let mut child = Command::new(&cmd[0])
        .args(&cmd[1..])
        .current_dir("/")
        .env_clear()
        .env("LANG", "C")
        .env("LC_ALL", "C")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;

    let child_pid = child
        .id()
        .and_then(|id| i32::try_from(id).ok())
        .ok_or_else(|| "Postrust process identity probe exited without pid".to_owned())?;
    let child_start_id =
        read_local_file_bounded(&format!("/proc/{child_pid}/stat"), MAX_PROC_STAT_BYTES)
            .ok()
            .and_then(|b| decode_utf8(&b).ok())
            .and_then(|s| parse_proc_start_id(&s, child_pid).ok())
            .unwrap_or_else(|| "0".to_owned());

    let mut stdout_pipe = child.stdout.take().expect("piped stdout");
    let mut stderr_pipe = child.stderr.take().expect("piped stderr");

    let wait_future = async {
        let mut out_buf = Vec::new();
        let mut err_buf = Vec::new();
        let mut out_take =
            (&mut stdout_pipe).take((POSTRUST_PROCESS_IDENTITY_STDOUT_LIMIT + 1) as u64);
        let mut err_take =
            (&mut stderr_pipe).take((POSTRUST_PROCESS_IDENTITY_STDERR_LIMIT + 1) as u64);
        let (r_out, r_err, status) = tokio::join!(
            out_take.read_to_end(&mut out_buf),
            err_take.read_to_end(&mut err_buf),
            child.wait()
        );
        r_out.map_err(|e| e.to_string())?;
        r_err.map_err(|e| e.to_string())?;
        if out_buf.len() > POSTRUST_PROCESS_IDENTITY_STDOUT_LIMIT {
            return Err("Postrust process identity probe stdout output exceeded limit".to_owned());
        }
        if err_buf.len() > POSTRUST_PROCESS_IDENTITY_STDERR_LIMIT {
            return Err("Postrust process identity probe stderr output exceeded limit".to_owned());
        }
        let status = status.map_err(|e| e.to_string())?;
        if !status.success() || !err_buf.is_empty() {
            return Err("Postrust process identity probe failed".to_owned());
        }
        Ok(out_buf)
    };

    let stdout_bytes = match tokio::time::timeout(
        Duration::from_millis(POSTRUST_PROCESS_IDENTITY_TIMEOUT_MS),
        wait_future,
    )
    .await
    {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(err)) => {
            terminate_child_probe(
                &mut child,
                child_pid,
                &child_start_id,
                identity,
                &current_exe,
            )
            .await;
            return Err(err);
        }
        Err(_) => {
            terminate_child_probe(
                &mut child,
                child_pid,
                &child_start_id,
                identity,
                &current_exe,
            )
            .await;
            return Err("Postrust process identity probe timed out".to_owned());
        }
    };

    let probe_identity = parse_postrust_process_identity_probe_output(&stdout_bytes)?;
    let after = read_proc_dir_metadata(pid)?;
    assert_process_owner(after, identity)?;
    if before != after {
        return Err("Postrust process changed during identity probe".to_owned());
    }
    Ok(probe_identity)
}

async fn terminate_child_probe(
    child: &mut tokio::process::Child,
    child_pid: i32,
    child_start_id: &str,
    identity: PostrustRuntimeIdentity,
    executable: &str,
) {
    if child.start_kill().is_err() {
        if let Ok(term_cmd) = build_postrust_process_identity_termination_command(
            executable,
            child_pid,
            child_start_id,
            identity,
        ) {
            let _ = tokio::time::timeout(
                Duration::from_millis(POSTRUST_PROCESS_TERMINATION_TIMEOUT_MS),
                Command::new(&term_cmd[0])
                    .args(&term_cmd[1..])
                    .current_dir("/")
                    .env_clear()
                    .env("LANG", "C")
                    .env("LC_ALL", "C")
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status(),
            )
            .await;
        }
    }
    let _ = tokio::time::timeout(
        Duration::from_millis(POSTRUST_PROCESS_TERMINATION_TIMEOUT_MS),
        child.wait(),
    )
    .await;
}

pub fn run_postrust_process_identity_probe_cli(args: &[String]) -> i32 {
    match collect_postrust_process_identity(args, &RealCollectorOps)
        .and_then(|res| serde_json::to_string(&res).map_err(|e| e.to_string()))
    {
        Ok(json_line) => {
            let out = format!("{json_line}\n");
            if out.len() > POSTRUST_PROCESS_IDENTITY_STDOUT_LIMIT {
                eprintln!("Postrust process identity probe failed");
                return 1;
            }
            print!("{out}");
            0
        }
        Err(_) => {
            eprintln!("Postrust process identity probe failed");
            1
        }
    }
}

pub fn run_postrust_process_identity_terminate_cli(args: &[String]) -> i32 {
    match terminate_postrust_identity_probe_by_pidfd(args, &RealCollectorOps, &RealLinuxPidfdOps) {
        Ok(()) => 0,
        Err(_) => {
            eprintln!("Postrust process identity termination failed");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct FakeProcOps {
        uid: u32,
        gid: u32,
        exe: String,
        files: BTreeMap<String, Vec<u8>>,
        mutate_start_id_on_second_read: AtomicBool,
        stat_reads: std::sync::Mutex<usize>,
    }

    impl FakeProcOps {
        fn healthy(pid: i32, uid: u32, gid: u32) -> Self {
            let status = format!(
                "Name:\tpostrust\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\nGid:\t{gid}\t{gid}\t{gid}\t{gid}\nGroups:\t\nCapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapAmb:\t0000000000000000\n"
            );
            let stat = format!(
                "{pid} (postrust (worker)) S 1 {pid} {pid} 0 -1 4194304 10 0 0 0 5 2 0 0 20 0 4 0 987654321 12345 100\n"
            );
            let cfg_sha = "a".repeat(64);
            let launcher_sha = "b".repeat(64);
            let unit_sha = "c".repeat(64);
            let env_raw = format!(
                "PGRST_COMPAT_MODE=true\0SUPACLOUD_ATTEST_CONFIG_DIGEST={cfg_sha}\0SUPACLOUD_ATTEST_LAUNCHER_SHA256={launcher_sha}\0SUPACLOUD_ATTEST_UNIT_SHA256={unit_sha}\0"
            );
            let mut files = BTreeMap::new();
            files.insert("/proc/self/status".to_owned(), status.as_bytes().to_vec());
            files.insert(format!("/proc/{pid}/status"), status.as_bytes().to_vec());
            files.insert(format!("/proc/{pid}/stat"), stat.into_bytes());
            files.insert(
                format!("/proc/{pid}/cmdline"),
                b"/opt/supacloud/bin/postrust\0".to_vec(),
            );
            files.insert(format!("/proc/{pid}/environ"), env_raw.into_bytes());
            Self {
                uid,
                gid,
                exe: "/opt/supacloud/bin/postrust".to_owned(),
                files,
                mutate_start_id_on_second_read: AtomicBool::new(false),
                stat_reads: std::sync::Mutex::new(0),
            }
        }
    }

    impl PostrustProcessIdentityCollectorOps for FakeProcOps {
        fn current_uid(&self) -> Option<u32> {
            Some(self.uid)
        }
        fn current_gid(&self) -> Option<u32> {
            Some(self.gid)
        }
        fn read_link(&self, _path: &str) -> Result<String, String> {
            Ok(self.exe.clone())
        }
        fn read_file_bounded(&self, path: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
            if path.ends_with("/stat") && self.mutate_start_id_on_second_read.load(Ordering::SeqCst)
            {
                let mut guard = self.stat_reads.lock().unwrap();
                *guard += 1;
                if *guard >= 2 {
                    let mutated =
                        "4172 (postrust) S 1 4172 4172 0 -1 4194304 10 0 0 0 5 2 0 0 20 0 4 0 999999999 12345 100\n";
                    return Ok(mutated.as_bytes().to_vec());
                }
            }
            let data = self
                .files
                .get(path)
                .ok_or_else(|| format!("missing {path}"))?
                .clone();
            if data.len() > max_bytes {
                return Err("Postrust process identity input exceeded limit".to_owned());
            }
            Ok(data)
        }
    }

    struct MockPidfd {
        signaled: AtomicBool,
    }

    impl PidfdOperations for MockPidfd {
        fn kill_verified(
            &self,
            _pid: i32,
            verify: &dyn Fn() -> Result<(), String>,
        ) -> Result<(), String> {
            verify()?;
            self.signaled.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    #[test]
    fn collects_and_strictly_parses_4d_attested_process_identity() {
        let ops = FakeProcOps::healthy(4172, 981, 981);
        let probe = collect_postrust_process_identity(
            &["4172".to_owned(), "981".to_owned(), "981".to_owned()],
            &ops,
        )
        .expect("probe should succeed");
        assert_eq!(probe.start_id, "987654321");
        assert_eq!(probe.executable, "/opt/supacloud/bin/postrust");
        let wire = format!("{}\n", serde_json::to_string(&probe).unwrap());
        let parsed = parse_postrust_process_identity_probe_output(wire.as_bytes())
            .expect("wire format should parse");
        assert_eq!(parsed.start_id, "987654321");
        assert_eq!(
            parsed
                .attested_digests
                .as_ref()
                .and_then(|d| d.config_digest.as_deref()),
            Some("a".repeat(64).as_str())
        );
    }

    #[test]
    fn rejects_pid_reuse_retained_capabilities_and_verifies_pidfd_termination() {
        let ops = FakeProcOps::healthy(4172, 981, 981);
        ops.mutate_start_id_on_second_read
            .store(true, Ordering::SeqCst);
        let err = collect_postrust_process_identity(
            &["4172".to_owned(), "981".to_owned(), "981".to_owned()],
            &ops,
        )
        .expect_err("must detect PID start_id race");
        assert!(err.contains("changed during identity probe"));

        let healthy = FakeProcOps::healthy(4172, 981, 981);
        let pidfd = MockPidfd {
            signaled: AtomicBool::new(false),
        };
        terminate_postrust_identity_probe_by_pidfd(
            &[
                "4172".to_owned(),
                "981".to_owned(),
                "981".to_owned(),
                "987654321".to_owned(),
            ],
            &healthy,
            &pidfd,
        )
        .expect("pidfd kill should pass");
        assert!(pidfd.signaled.load(Ordering::SeqCst));

        let mut bad_caps = FakeProcOps::healthy(4172, 981, 981);
        bad_caps.files.insert(
            "/proc/self/status".to_owned(),
            b"Uid:\t981\t981\t981\t981\nGid:\t981\t981\t981\t981\nGroups:\t\nCapInh:\t0000000000000000\nCapPrm:\t0000000000000001\nCapEff:\t0000000000000000\nCapAmb:\t0000000000000000\n".to_vec(),
        );
        let cap_err = collect_postrust_process_identity(
            &["4172".to_owned(), "981".to_owned(), "981".to_owned()],
            &bad_caps,
        )
        .expect_err("retained capabilities must fail closed");
        assert!(cap_err.contains("capabilities"));
    }
}
