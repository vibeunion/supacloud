//! Pure-Rust Postrust tenant watchdog (`supacloud-postrust-watchdog`).
//!
//! Replaces `scripts/postrust_watchdog.sh` with descriptor-verified regular-file
//! config inspection (`O_NOFOLLOW`, no group/world write bits, single hardlink,
//! bounded 64 KiB UTF-8 without NUL bytes), authoritative generation-pointer
//! resolution, loopback HTTP reachability probing, journal `PGRST002` recovery
//! tracking, and state-deduplicated webhook alerting.

use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const MAX_CONFIG_BYTES: u64 = 65_536;
const MAX_POINTER_BYTES: u64 = 160;

#[derive(Debug, Clone)]
pub struct WatchdogConfig {
    pub state_root: PathBuf,
    pub tenant_dir: PathBuf,
    pub journal_window: String,
    pub hostname: String,
    pub alert_webhook_url: Option<String>,
    pub alert_webhook_timeout: Duration,
}

impl WatchdogConfig {
    pub fn from_env() -> Self {
        let mut env_file_vars = std::collections::BTreeMap::new();
        let mgmt_env = std::env::var("SUPACLOUD_MANAGEMENT_ENV_FILE")
            .unwrap_or_else(|_| "/etc/supabase/management-api.env".to_owned());
        if let Ok(raw) = fs::read_to_string(&mgmt_env) {
            for line in raw.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                if let Some((k, v)) = trimmed.split_once('=') {
                    let val = v.trim().trim_matches('"').trim_matches('\'');
                    env_file_vars.insert(k.trim().to_owned(), val.to_owned());
                }
            }
        }
        let get = |key: &str| -> Option<String> {
            std::env::var(key)
                .ok()
                .or_else(|| env_file_vars.get(key).cloned())
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        };

        let timeout_secs = get("SUPACLOUD_WATCHDOG_WEBHOOK_TIMEOUT")
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(5);
        let hostname = get("HOSTNAME")
            .or_else(|| {
                Command::new("hostname")
                    .output()
                    .ok()
                    .and_then(|o| String::from_utf8(o.stdout).ok())
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_else(|| "localhost".to_owned());

        Self {
            state_root: PathBuf::from(
                get("SUPACLOUD_WATCHDOG_STATE_DIR")
                    .unwrap_or_else(|| "/var/lib/supacloud/postrust-watchdog".to_owned()),
            ),
            tenant_dir: PathBuf::from(
                get("SUPACLOUD_TENANT_CONFIG_DIR")
                    .unwrap_or_else(|| "/etc/supabase/tenants".to_owned()),
            ),
            journal_window: get("SUPACLOUD_WATCHDOG_JOURNAL_WINDOW")
                .unwrap_or_else(|| "5 minutes ago".to_owned()),
            hostname,
            alert_webhook_url: get("SUPACLOUD_ALERT_WEBHOOK_URL"),
            alert_webhook_timeout: Duration::from_secs(timeout_secs),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrustedPortResolution {
    Port(u16),
    MissingPort,
    Untrusted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedTenantConfig {
    pub tenant_ref: String,
    pub config_path: Option<PathBuf>,
    pub port: TrustedPortResolution,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WatchdogAlertPayload {
    pub severity: String,
    pub tenant: String,
    pub host: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TenantHealthIssue {
    Healthy,
    Fault { code: String, detail: String },
}

pub fn is_valid_tenant_ref(tenant_ref: &str) -> bool {
    !tenant_ref.is_empty()
        && tenant_ref.len() <= 64
        && tenant_ref
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(unix)]
fn current_euid() -> u32 {
    fs::metadata("/proc/self")
        .map(|m| m.uid())
        .unwrap_or_else(|_| {
            Command::new("id")
                .arg("-u")
                .output()
                .ok()
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .and_then(|s| s.trim().parse::<u32>().ok())
                .unwrap_or(0)
        })
}

#[cfg(unix)]
fn lookup_tenant_uid(tenant_ref: &str) -> Option<u32> {
    let user = format!("supacloud-{tenant_ref}");
    if let Ok(passwd) = fs::read_to_string("/etc/passwd") {
        for line in passwd.lines() {
            let mut parts = line.split(':');
            if parts.next() == Some(user.as_str()) {
                let _pw = parts.next();
                if let Some(uid_str) = parts.next() {
                    if let Ok(uid) = uid_str.parse::<u32>() {
                        return Some(uid);
                    }
                }
            }
        }
    }
    None
}

/// Opens and reads `server-port = <port>` from a tenant config using an `O_NOFOLLOW`
/// descriptor, rejecting symlinks, hardlinks (`nlink != 1`), group/other-writable
/// permissions (`mode & 0o022 != 0`), untrusted owners, oversized files (`> 64 KiB`),
/// mid-read inode/mtime mutations, and embedded NUL bytes.
pub fn read_trusted_config_port(conf_path: &Path, tenant_ref: &str) -> TrustedPortResolution {
    let Ok(path_meta) = fs::symlink_metadata(conf_path) else {
        return TrustedPortResolution::MissingPort;
    };
    if path_meta.file_type().is_symlink() || !path_meta.file_type().is_file() {
        return TrustedPortResolution::MissingPort;
    }

    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    opts.custom_flags(libc::O_NOFOLLOW);

    let Ok(mut file) = opts.open(conf_path) else {
        return TrustedPortResolution::MissingPort;
    };
    let Ok(before) = file.metadata() else {
        return TrustedPortResolution::MissingPort;
    };
    if !before.is_file() {
        return TrustedPortResolution::MissingPort;
    }

    #[cfg(unix)]
    {
        if (before.dev(), before.ino()) != (path_meta.dev(), path_meta.ino()) {
            return TrustedPortResolution::MissingPort;
        }
        if before.nlink() != 1 || (before.mode() & 0o022) != 0 {
            return TrustedPortResolution::Untrusted;
        }
        let owner = before.uid();
        let euid = current_euid();
        let tenant_uid = lookup_tenant_uid(tenant_ref);
        if owner != 0 && owner != euid && Some(owner) != tenant_uid {
            return TrustedPortResolution::Untrusted;
        }
    }

    if before.len() > MAX_CONFIG_BYTES {
        return TrustedPortResolution::MissingPort;
    }

    let mut buf = Vec::with_capacity((before.len() as usize) + 1);
    if file
        .by_ref()
        .take(MAX_CONFIG_BYTES + 1)
        .read_to_end(&mut buf)
        .is_err()
    {
        return TrustedPortResolution::MissingPort;
    }
    if (buf.len() as u64) > MAX_CONFIG_BYTES || buf.contains(&0) {
        return TrustedPortResolution::MissingPort;
    }

    let Ok(after) = file.metadata() else {
        return TrustedPortResolution::MissingPort;
    };
    #[cfg(unix)]
    {
        if (
            before.dev(),
            before.ino(),
            before.size(),
            before.mtime(),
            before.ctime(),
        ) != (
            after.dev(),
            after.ino(),
            after.size(),
            after.mtime(),
            after.ctime(),
        ) {
            return TrustedPortResolution::MissingPort;
        }
    }
    #[cfg(not(unix))]
    {
        if before.len() != after.len() {
            return TrustedPortResolution::MissingPort;
        }
    }

    let Ok(content) = String::from_utf8(buf) else {
        return TrustedPortResolution::MissingPort;
    };

    for line in content.lines() {
        if let Some(raw_port) = line.strip_prefix("server-port = ") {
            if !raw_port.is_empty() && raw_port.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(port) = raw_port.parse::<u16>() {
                    if port > 0 {
                        return TrustedPortResolution::Port(port);
                    }
                }
            }
        }
    }
    TrustedPortResolution::MissingPort
}

/// Resolves active tenant configurations in `tenant_dir`.
/// An existing `<ref>_postrust.current` generation pointer is authoritative even if malformed:
/// we never silently fall back to a stale legacy `<ref>.conf` when the pointer entry exists.
pub fn resolve_tenant_configs(tenant_dir: &Path) -> Vec<ResolvedTenantConfig> {
    let Ok(entries) = fs::read_dir(tenant_dir) else {
        return Vec::new();
    };
    let mut file_names = Vec::new();
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            file_names.push(name.to_owned());
        }
    }
    file_names.sort();

    let mut seen_pointers = BTreeSet::new();
    let mut out = Vec::new();

    for name in &file_names {
        let Some(tenant_ref) = name.strip_suffix("_postrust.current") else {
            continue;
        };
        if !is_valid_tenant_ref(tenant_ref) {
            continue;
        }
        seen_pointers.insert(tenant_ref.to_owned());
        let pointer_path = tenant_dir.join(name);
        let resolved_target = validate_generation_pointer(tenant_dir, &pointer_path, tenant_ref);
        match resolved_target {
            Some(target_path) => {
                let port = read_trusted_config_port(&target_path, tenant_ref);
                out.push(ResolvedTenantConfig {
                    tenant_ref: tenant_ref.to_owned(),
                    config_path: Some(target_path),
                    port,
                });
            }
            None => {
                out.push(ResolvedTenantConfig {
                    tenant_ref: tenant_ref.to_owned(),
                    config_path: None,
                    port: TrustedPortResolution::MissingPort,
                });
            }
        }
    }

    for name in &file_names {
        let Some(tenant_ref) = name.strip_suffix(".conf") else {
            continue;
        };
        if !is_valid_tenant_ref(tenant_ref) || seen_pointers.contains(tenant_ref) {
            continue;
        }
        let pointer_candidate = tenant_dir.join(format!("{tenant_ref}_postrust.current"));
        if fs::symlink_metadata(&pointer_candidate).is_ok() {
            continue;
        }
        let legacy_path = tenant_dir.join(name);
        let port = read_trusted_config_port(&legacy_path, tenant_ref);
        out.push(ResolvedTenantConfig {
            tenant_ref: tenant_ref.to_owned(),
            config_path: Some(legacy_path),
            port,
        });
    }

    out
}

fn validate_generation_pointer(
    tenant_dir: &Path,
    pointer_path: &Path,
    tenant_ref: &str,
) -> Option<PathBuf> {
    let meta = fs::symlink_metadata(pointer_path).ok()?;
    if meta.file_type().is_symlink()
        || !meta.file_type().is_file()
        || meta.len() > MAX_POINTER_BYTES
    {
        return None;
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    opts.custom_flags(libc::O_NOFOLLOW);
    let mut f = opts.open(pointer_path).ok()?;
    let mut raw = Vec::new();
    f.by_ref()
        .take(MAX_POINTER_BYTES + 1)
        .read_to_end(&mut raw)
        .ok()?;
    if (raw.len() as u64) > MAX_POINTER_BYTES || !raw.ends_with(b"\n") {
        return None;
    }
    let text = std::str::from_utf8(&raw[..raw.len() - 1]).ok()?;
    if text.contains('\n') || text.contains('\r') {
        return None;
    }
    let expected_prefix = format!("{tenant_ref}_postrust.d/");
    let rest = text.strip_prefix(&expected_prefix)?;
    let digest = rest.strip_suffix(".conf")?;
    if !is_hex64(digest) {
        return None;
    }

    let gen_dir = tenant_dir.join(format!("{tenant_ref}_postrust.d"));
    let gen_meta = fs::symlink_metadata(&gen_dir).ok()?;
    if gen_meta.file_type().is_symlink() || !gen_meta.file_type().is_dir() {
        return None;
    }
    let target_path = tenant_dir.join(text);
    let target_meta = fs::symlink_metadata(&target_path).ok()?;
    if target_meta.file_type().is_symlink() || !target_meta.file_type().is_file() {
        return None;
    }
    Some(target_path)
}

/// Evaluates ordered `journalctl` lines for unrecovered Postrust schema-cache failures.
/// A completed `Schema cache loaded in <N> milliseconds` line clears prior errors,
/// while any error appearing after the last successful cache load is reported.
pub fn evaluate_journal_lines<'a, I>(lines: I) -> Option<String>
where
    I: IntoIterator<Item = &'a str>,
{
    let mut last_error: Option<String> = None;
    for line in lines {
        if is_schema_cache_loaded_line(line) {
            last_error = None;
            continue;
        }
        if line.contains("PGRST002")
            || line.contains("Failed to load the schema cache")
            || line.contains("schema \"pgmq_public\" does not exist")
        {
            last_error = Some(line.to_owned());
        }
    }
    last_error
}

fn is_schema_cache_loaded_line(line: &str) -> bool {
    let payload = match line.find("Schema cache loaded in ") {
        Some(0) => line,
        Some(idx) => {
            let prefix = &line[..idx];
            if !prefix.ends_with(": ") {
                return false;
            }
            &line[idx..]
        }
        None => return false,
    };
    let Some(rest) = payload.strip_prefix("Schema cache loaded in ") else {
        return false;
    };
    let Some(num_str) = rest.strip_suffix(" milliseconds") else {
        return false;
    };
    !num_str.is_empty()
        && num_str.parse::<f64>().is_ok()
        && num_str.bytes().all(|b| b.is_ascii_digit() || b == b'.')
}

pub fn reconcile_alert_transition(
    previous_state: Option<&str>,
    issue: &TenantHealthIssue,
    tenant_ref: &str,
    hostname: &str,
) -> (String, Option<WatchdogAlertPayload>) {
    match issue {
        TenantHealthIssue::Healthy => {
            let alert = match previous_state {
                Some(prev) if !prev.is_empty() && prev != "ok" => Some(WatchdogAlertPayload {
                    severity: "recovered".to_owned(),
                    tenant: tenant_ref.to_owned(),
                    host: hostname.to_owned(),
                    message: "Postrust recovered: healthy".to_owned(),
                }),
                _ => None,
            };
            ("ok".to_owned(), alert)
        }
        TenantHealthIssue::Fault { code, detail } => {
            let fingerprint = format!("{code}|{detail}");
            let alert = if previous_state != Some(fingerprint.as_str()) {
                Some(WatchdogAlertPayload {
                    severity: "critical".to_owned(),
                    tenant: tenant_ref.to_owned(),
                    host: hostname.to_owned(),
                    message: detail.clone(),
                })
            } else {
                None
            };
            (fingerprint, alert)
        }
    }
}

async fn check_single_tenant(
    http_client: &Client,
    cfg: &WatchdogConfig,
    resolved: &ResolvedTenantConfig,
) -> TenantHealthIssue {
    let Some(conf_path) = &resolved.config_path else {
        return TenantHealthIssue::Fault {
            code: "missing-config".to_owned(),
            detail: format!(
                "Tenant {} has no resolvable Postrust configuration",
                resolved.tenant_ref
            ),
        };
    };
    let port = match resolved.port {
        TrustedPortResolution::Untrusted => {
            return TenantHealthIssue::Fault {
                code: "untrusted-config".to_owned(),
                detail: format!(
                    "Tenant config {} failed the trusted-file checks",
                    conf_path.display()
                ),
            };
        }
        TrustedPortResolution::MissingPort => {
            return TenantHealthIssue::Fault {
                code: "missing-port".to_owned(),
                detail: format!(
                    "Tenant config {} is missing server-port",
                    conf_path.display()
                ),
            };
        }
        TrustedPortResolution::Port(p) => p,
    };

    let probe_url = format!("http://127.0.0.1:{port}/");
    match http_client.get(&probe_url).send().await {
        Ok(resp) if (200..500).contains(&resp.status().as_u16()) => {}
        Ok(resp) => {
            let code = resp.status().as_u16();
            return TenantHealthIssue::Fault {
                code: format!("http-{code}"),
                detail: format!("Local Postrust probe on 127.0.0.1:{port} returned HTTP {code}"),
            };
        }
        Err(err) => {
            return TenantHealthIssue::Fault {
                code: "http-000".to_owned(),
                detail: format!("Local Postrust probe on 127.0.0.1:{port} failed ({err})"),
            };
        }
    }

    if let Ok(output) = Command::new("journalctl")
        .args([
            "-u",
            &format!("supacloud-postrust@{}", resolved.tenant_ref),
            "--since",
            &cfg.journal_window,
            "--no-pager",
            "-o",
            "cat",
        ])
        .output()
    {
        if let Ok(stdout) = String::from_utf8(output.stdout) {
            if let Some(journal_err) = evaluate_journal_lines(stdout.lines()) {
                return TenantHealthIssue::Fault {
                    code: "journal-error".to_owned(),
                    detail: journal_err,
                };
            }
        }
    }

    TenantHealthIssue::Healthy
}

pub async fn run_postrust_watchdog_once(cfg: &WatchdogConfig) -> Result<bool, String> {
    fs::create_dir_all(&cfg.state_root).map_err(|e| e.to_string())?;
    let tenants = resolve_tenant_configs(&cfg.tenant_dir);
    if tenants.is_empty() {
        tracing::info!(
            tenant_dir = %cfg.tenant_dir.display(),
            "no tenant config files found"
        );
        return Ok(true);
    }

    let probe_client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|e| e.to_string())?;
    let webhook_client = Client::builder()
        .timeout(cfg.alert_webhook_timeout)
        .build()
        .map_err(|e| e.to_string())?;

    let mut all_healthy = true;
    for tenant in &tenants {
        let issue = check_single_tenant(&probe_client, cfg, tenant).await;
        if !matches!(issue, TenantHealthIssue::Healthy) {
            all_healthy = false;
        }
        let state_file = cfg.state_root.join(format!("{}.state", tenant.tenant_ref));
        let prev = fs::read_to_string(&state_file).ok();
        let (next_state, maybe_alert) =
            reconcile_alert_transition(prev.as_deref(), &issue, &tenant.tenant_ref, &cfg.hostname);
        if let Some(alert) = maybe_alert {
            tracing::warn!(
                severity = %alert.severity,
                tenant = %alert.tenant,
                message = %alert.message,
                "postrust watchdog state transition"
            );
            if let Some(webhook_url) = &cfg.alert_webhook_url {
                if let Err(err) = webhook_client.post(webhook_url).json(&alert).send().await {
                    tracing::warn!(
                        tenant = %alert.tenant,
                        error = %err,
                        "webhook delivery failed"
                    );
                }
            }
        }
        let _ = fs::write(&state_file, next_state);
    }

    Ok(all_healthy)
}

pub async fn run_postrust_watchdog_cli(args: &[String]) -> Result<(), (i32, String)> {
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("Usage: supacloud-platformd postrust-watchdog [--once]");
        return Ok(());
    }
    let cfg = WatchdogConfig::from_env();
    match run_postrust_watchdog_once(&cfg).await {
        Ok(true) => Ok(()),
        Ok(false) => Err((
            1,
            "one or more tenant Postrust instances reported faults".to_owned(),
        )),
        Err(err) => Err((1, err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn authoritative_generation_pointer_blocks_stale_legacy_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let digest = "a".repeat(64);
        let gen_dir = dir.join("proj1_postrust.d");
        fs::create_dir_all(&gen_dir).unwrap();
        let gen_conf = gen_dir.join(format!("{digest}.conf"));
        fs::write(&gen_conf, "server-port = 4123\n").unwrap();
        #[cfg(unix)]
        fs::set_permissions(&gen_conf, fs::Permissions::from_mode(0o640)).unwrap();

        fs::write(
            dir.join("proj1_postrust.current"),
            format!("proj1_postrust.d/{digest}.conf\n"),
        )
        .unwrap();
        // Even if a stale legacy conf exists on a different port, pointer wins.
        fs::write(dir.join("proj1.conf"), "server-port = 9999\n").unwrap();

        let resolved = resolve_tenant_configs(dir);
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0].tenant_ref, "proj1");
        assert_eq!(resolved[0].port, TrustedPortResolution::Port(4123));

        // Corrupt the pointer: must fail closed (config_path = None), never falling back to proj1.conf!
        fs::write(dir.join("proj1_postrust.current"), "malformed-target\n").unwrap();
        let malformed = resolve_tenant_configs(dir);
        assert_eq!(malformed.len(), 1);
        assert_eq!(malformed[0].config_path, None);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_group_writable_and_nul_byte_configs() {
        let tmp = tempfile::tempdir().unwrap();
        let conf = tmp.path().join("demo.conf");
        fs::write(&conf, "server-port = 3157\n").unwrap();
        fs::set_permissions(&conf, fs::Permissions::from_mode(0o664)).unwrap();
        assert_eq!(
            read_trusted_config_port(&conf, "demo"),
            TrustedPortResolution::Untrusted
        );

        fs::set_permissions(&conf, fs::Permissions::from_mode(0o640)).unwrap();
        assert_eq!(
            read_trusted_config_port(&conf, "demo"),
            TrustedPortResolution::Port(3157)
        );

        fs::write(&conf, b"server-port = 3157\n\0hidden").unwrap();
        fs::set_permissions(&conf, fs::Permissions::from_mode(0o640)).unwrap();
        assert_eq!(
            read_trusted_config_port(&conf, "demo"),
            TrustedPortResolution::MissingPort
        );
    }

    #[test]
    fn journal_evaluator_clears_prior_pgrst002_on_cache_reload_and_dedups_state() {
        let recovered_log = [
            "19/Dec/2026:10:00:01 +0000: PGRST002: Could not query the database for the schema cache",
            "19/Dec/2026:10:00:04 +0000: Schema cache loaded in 12.4 milliseconds",
        ];
        assert_eq!(evaluate_journal_lines(recovered_log), None);

        let regressed_log = [
            "Schema cache loaded in 8.1 milliseconds",
            "Failed to load the schema cache",
        ];
        assert_eq!(
            evaluate_journal_lines(regressed_log).as_deref(),
            Some("Failed to load the schema cache")
        );

        let fault = TenantHealthIssue::Fault {
            code: "http-503".to_owned(),
            detail: "HTTP 503".to_owned(),
        };
        let (s1, a1) = reconcile_alert_transition(None, &fault, "t1", "node1");
        assert_eq!(a1.unwrap().severity, "critical");
        let (s2, a2) = reconcile_alert_transition(Some(&s1), &fault, "t1", "node1");
        assert!(a2.is_none());
        let (s3, a3) =
            reconcile_alert_transition(Some(&s2), &TenantHealthIssue::Healthy, "t1", "node1");
        assert_eq!(s3, "ok");
        assert_eq!(a3.unwrap().severity, "recovered");
    }
}
