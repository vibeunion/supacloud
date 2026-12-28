//! Pure-Rust Air-Gapped Offline Lifecycle CLI (`supacloudctl` / `sc`).
//!
//! Replaces `scripts/supacloudctl.sh` with strongly-typed atomic release switching,
//! Linux + domestic enterprise OS preflight (`Debian/Ubuntu/RHEL/openEuler/Anolis/OpenCloudOS/Kylin`),
//! external/bundled PostgreSQL reachability verification, offline add-on state management,
//! and rollback/retention cleanup.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::net::{TcpStream, ToSocketAddrs};
#[cfg(unix)]
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct SupacloudCtlPaths {
    pub releases_root: PathBuf,
    pub offline_center_root: PathBuf,
    pub config_dir: PathBuf,
    pub systemd_dir: PathBuf,
}

impl SupacloudCtlPaths {
    pub fn from_env() -> Self {
        Self {
            releases_root: PathBuf::from(
                std::env::var("SUPACLOUD_RELEASES_ROOT")
                    .unwrap_or_else(|_| "/opt/supacloud".to_owned()),
            ),
            offline_center_root: PathBuf::from(
                std::env::var("SUPACLOUD_OFFLINE_ROOT")
                    .unwrap_or_else(|_| "/var/lib/supacloud/offline-center".to_owned()),
            ),
            config_dir: PathBuf::from(
                std::env::var("SUPACLOUD_CONFIG_DIR")
                    .unwrap_or_else(|_| "/etc/supabase".to_owned()),
            ),
            systemd_dir: PathBuf::from(
                std::env::var("SUPACLOUD_SYSTEMD_DIR")
                    .unwrap_or_else(|_| "/etc/systemd/system".to_owned()),
            ),
        }
    }

    pub fn current_link(&self) -> PathBuf {
        self.releases_root.join("current")
    }

    pub fn releases_dir(&self) -> PathBuf {
        self.releases_root.join("releases")
    }

    pub fn addons_dir(&self) -> PathBuf {
        self.offline_center_root.join("addons")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OsBaselineProfile {
    pub id: String,
    pub version_id: String,
    pub pretty_name: String,
    pub family: String,
    pub supported_airgap: bool,
    pub arch: String,
}

pub fn parse_os_release(os_release_text: &str, arch: &str) -> OsBaselineProfile {
    let mut kv = BTreeMap::new();
    for line in os_release_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            kv.insert(
                k.trim().to_owned(),
                v.trim().trim_matches('"').trim_matches('\'').to_owned(),
            );
        }
    }
    let id = kv
        .get("ID")
        .cloned()
        .unwrap_or_else(|| std::env::consts::OS.to_owned())
        .to_ascii_lowercase();
    let id_like = kv
        .get("ID_LIKE")
        .cloned()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let version_id = kv.get("VERSION_ID").cloned().unwrap_or_default();
    let pretty_name = kv
        .get("PRETTY_NAME")
        .cloned()
        .unwrap_or_else(|| format!("{id} {version_id}").trim().to_owned());

    let (family, supported_airgap) =
        if matches!(id.as_str(), "ubuntu" | "debian") || id_like.contains("debian") {
            ("debian", true)
        } else if matches!(
            id.as_str(),
            "openeuler" | "anolis" | "opencloudos" | "kylin" | "uos"
        ) {
            ("domestic-enterprise-linux", true)
        } else if matches!(
            id.as_str(),
            "rhel" | "rocky" | "almalinux" | "centos" | "fedora" | "ol"
        ) || id_like.contains("rhel")
            || id_like.contains("fedora")
        {
            ("rhel", true)
        } else if id == "macos" || cfg!(target_os = "macos") {
            ("darwin-dev", true)
        } else {
            ("generic-linux", false)
        };

    OsBaselineProfile {
        id,
        version_id,
        pretty_name,
        family: family.to_owned(),
        supported_airgap,
        arch: arch.to_owned(),
    }
}

pub fn detect_host_os_profile() -> OsBaselineProfile {
    let raw = fs::read_to_string("/etc/os-release").unwrap_or_default();
    parse_os_release(&raw, std::env::consts::ARCH)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SupacloudCtlStatus {
    pub active_release: Option<String>,
    pub systemd_unit_installed: bool,
    pub retained_releases: Vec<String>,
    pub database_mode: String,
    pub os: OsBaselineProfile,
    pub addons: Vec<AddonRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddonRecord {
    pub addon_id: String,
    pub version: String,
    pub enabled: bool,
}

pub fn list_retained_releases(releases_dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(releases_dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|e| {
            let ft = e.file_type().ok()?;
            if !ft.is_dir() {
                return None;
            }
            e.file_name().to_str().map(str::to_owned)
        })
        .collect();
    names.sort();
    names
}

pub fn read_active_release_id(paths: &SupacloudCtlPaths) -> Option<String> {
    let target = fs::read_link(paths.current_link()).ok()?;
    target
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::to_owned)
}

/// Atomically switches `<releases_root>/current` symlink to `<releases_root>/releases/<release_id>`
/// by staging a temporary symlink in the same directory and renaming over `current`.
pub fn atomic_switch_release(
    paths: &SupacloudCtlPaths,
    release_id: &str,
) -> Result<PathBuf, String> {
    if release_id.is_empty()
        || release_id.contains('/')
        || release_id.contains("..")
        || release_id.contains('\\')
    {
        return Err(format!("invalid release identifier: '{release_id}'"));
    }
    let release_dir = paths.releases_dir().join(release_id);
    if !release_dir.is_dir() {
        return Err(format!(
            "target release directory does not exist: {}",
            release_dir.display()
        ));
    }
    fs::create_dir_all(&paths.releases_root).map_err(|e| e.to_string())?;
    let stage_link = paths
        .releases_root
        .join(format!(".current.tmp-{}", Uuid::new_v4()));
    let _ = fs::remove_file(&stage_link);

    #[cfg(unix)]
    symlink(&release_dir, &stage_link).map_err(|e| e.to_string())?;
    #[cfg(not(unix))]
    return Err("atomic symlink release switching requires a Unix filesystem".to_owned());

    let current = paths.current_link();
    if let Err(err) = fs::rename(&stage_link, &current) {
        let _ = fs::remove_file(&stage_link);
        return Err(format!("failed to switch current release symlink: {err}"));
    }
    Ok(release_dir)
}

/// Prunes old retained releases while keeping the currently active release plus
/// up to `keep_rollback_targets` most recent non-active releases.
pub fn cleanup_retained_releases(
    paths: &SupacloudCtlPaths,
    keep_rollback_targets: usize,
    dry_run: bool,
) -> Result<Vec<String>, String> {
    let active = read_active_release_id(paths);
    let all = list_retained_releases(&paths.releases_dir());
    let non_active: Vec<String> = all
        .into_iter()
        .filter(|r| Some(r.as_str()) != active.as_deref())
        .collect();

    if non_active.len() <= keep_rollback_targets {
        return Ok(Vec::new());
    }
    let prune_count = non_active.len() - keep_rollback_targets;
    let to_prune = non_active[..prune_count].to_vec();
    if !dry_run {
        for rel in &to_prune {
            let dir = paths.releases_dir().join(rel);
            fs::remove_dir_all(&dir)
                .map_err(|e| format!("failed to remove pruned release {}: {e}", dir.display()))?;
        }
    }
    Ok(to_prune)
}

pub fn load_addons(paths: &SupacloudCtlPaths) -> Vec<AddonRecord> {
    let Ok(entries) = fs::read_dir(paths.addons_dir()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(rec) = serde_json::from_str::<AddonRecord>(&raw) {
                out.push(rec);
            }
        }
    }
    out.sort_by(|a, b| a.addon_id.cmp(&b.addon_id));
    out
}

pub fn set_addon_enabled(
    paths: &SupacloudCtlPaths,
    addon_id: &str,
    enabled: bool,
) -> Result<AddonRecord, String> {
    if addon_id.is_empty()
        || !addon_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(format!("invalid addon id: '{addon_id}'"));
    }
    fs::create_dir_all(paths.addons_dir()).map_err(|e| e.to_string())?;
    let file = paths.addons_dir().join(format!("{addon_id}.json"));
    let mut record = if file.is_file() {
        let raw = fs::read_to_string(&file).map_err(|e| e.to_string())?;
        serde_json::from_str::<AddonRecord>(&raw).map_err(|e| e.to_string())?
    } else {
        return Err(format!("addon '{addon_id}' is not installed"));
    };
    record.enabled = enabled;
    let serialized = serde_json::to_string_pretty(&record).map_err(|e| e.to_string())?;
    fs::write(&file, serialized).map_err(|e| e.to_string())?;
    Ok(record)
}

pub fn detect_database_mode(config_dir: &Path) -> String {
    let install_env_path = config_dir.join("install.env");
    if let Ok(raw) = fs::read_to_string(install_env_path) {
        for line in raw.lines() {
            if let Some(val) = line.trim().strip_prefix("SUPACLOUD_DEPLOYMENT_PROFILE=") {
                let cleaned = val.trim().trim_matches('"').trim_matches('\'');
                if cleaned == "external" {
                    return "external".to_owned();
                }
            }
            if let Some(val) = line.trim().strip_prefix("SUPACLOUD_DB_MODE=") {
                let cleaned = val.trim().trim_matches('"').trim_matches('\'');
                if !cleaned.is_empty() {
                    return cleaned.to_owned();
                }
            }
        }
    }
    let env_path = config_dir.join("management-api.env");
    if let Ok(raw) = fs::read_to_string(env_path) {
        for line in raw.lines() {
            if let Some(val) = line.trim().strip_prefix("SUPACLOUD_DB_MODE=") {
                let cleaned = val.trim().trim_matches('"').trim_matches('\'');
                if !cleaned.is_empty() {
                    return cleaned.to_owned();
                }
            }
            if let Some(url) = line.trim().strip_prefix("DATABASE_URL=") {
                let cleaned = url.trim().trim_matches('"').trim_matches('\'');
                if !cleaned.contains("127.0.0.1") && !cleaned.contains("localhost") {
                    return "external".to_owned();
                }
            }
        }
    }
    "bundled".to_owned()
}

fn find_supacloudctl_shell_script(paths: &SupacloudCtlPaths) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(explicit) = std::env::var("SUPACLOUD_CTL_SH") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("supacloudctl.sh"));
            candidates.push(parent.join("../share/supacloud/supacloudctl.sh"));
            candidates.push(parent.join("../../../scripts/supacloudctl.sh"));
        }
    }
    candidates.push(paths.releases_root.join("current/bin/supacloudctl"));
    candidates.push(PathBuf::from("/usr/local/bin/supacloudctl"));
    candidates.push(PathBuf::from("scripts/supacloudctl.sh"));
    candidates.into_iter().find(|p| p.is_file())
}

fn delegate_to_supacloudctl_sh(
    paths: &SupacloudCtlPaths,
    args: &[String],
) -> Result<(), (i32, String)> {
    let Some(script) = find_supacloudctl_shell_script(paths) else {
        return Err((
            1,
            format!(
                "subcommand '{}' requires scripts/supacloudctl.sh (set SUPACLOUD_CTL_SH to override)",
                args.first().map(String::as_str).unwrap_or("unknown")
            ),
        ));
    };
    let status = std::process::Command::new("bash")
        .arg(&script)
        .args(args)
        .env("SUPACLOUD_FROM_RUST_CTL", "1")
        .status()
        .map_err(|e| (1, format!("failed to execute {}: {e}", script.display())))?;
    if status.success() {
        Ok(())
    } else {
        Err((
            status.code().unwrap_or(1),
            format!("{} exited with status {}", script.display(), status),
        ))
    }
}

pub fn probe_postgres_tcp_reachability(
    host: &str,
    port: u16,
    timeout: Duration,
) -> Result<(), String> {
    let addr_spec = format!("{host}:{port}");
    let mut addrs = addr_spec
        .to_socket_addrs()
        .map_err(|e| format!("DNS/socket resolution failed for {addr_spec}: {e}"))?;
    let Some(first) = addrs.next() else {
        return Err(format!("no socket addresses resolved for {addr_spec}"));
    };
    TcpStream::connect_timeout(&first, timeout)
        .map(|_| ())
        .map_err(|e| format!("PostgreSQL endpoint {first} unreachable: {e}"))
}

pub fn collect_status(paths: &SupacloudCtlPaths) -> SupacloudCtlStatus {
    SupacloudCtlStatus {
        active_release: read_active_release_id(paths),
        systemd_unit_installed: paths.systemd_dir.join("supacloud.service").is_file(),
        retained_releases: list_retained_releases(&paths.releases_dir()),
        database_mode: detect_database_mode(&paths.config_dir),
        os: detect_host_os_profile(),
        addons: load_addons(paths),
    }
}

pub fn run_supacloudctl_cli(args: &[String]) -> Result<(), (i32, String)> {
    let paths = SupacloudCtlPaths::from_env();
    let sub = args.first().map(String::as_str).unwrap_or("help");
    match sub {
        "help" | "--help" | "-h" => {
            println!(
                "SupaCloud Air-Gapped Offline Lifecycle CLI (supacloudctl / sc)\n\nCommands:\n  status [--json]\n  preflight [--db-mode <bundled|external>] [--json]\n  doctor [--json]\n  install [options] (delegated to supacloudctl.sh)\n  upgrade [options] (delegated to supacloudctl.sh)\n  test-db [--database-url <url> | --db-host <host> --db-port <port>]\n  addon <list|install|enable|disable> [addon-id|archive]\n  switch [--to] <release-id>\n  rollback [--to <release-id>]\n  cleanup [--keep <N>] [--dry-run]"
            );
            Ok(())
        }
        "status" => {
            let st = collect_status(&paths);
            if args.iter().any(|a| a == "--json") {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&st).map_err(|e| (1, e.to_string()))?
                );
            } else {
                println!(
                    "active_release: {}\nretained_releases: {}\ndatabase_mode: {}\nos: {} ({}, arch={})\naddons_installed: {}",
                    st.active_release.as_deref().unwrap_or("none"),
                    st.retained_releases.len(),
                    st.database_mode,
                    st.os.pretty_name,
                    st.os.family,
                    st.os.arch,
                    st.addons.len()
                );
            }
            Ok(())
        }
        "doctor" => {
            let st = collect_status(&paths);
            let ok = st.os.supported_airgap;
            let report = serde_json::json!({
                "ok": ok,
                "active_release": st.active_release,
                "systemd_unit_installed": st.systemd_unit_installed,
                "retained_releases": st.retained_releases.len(),
                "database_mode": st.database_mode,
                "os": st.os,
                "addons_installed": st.addons.len(),
            });
            println!(
                "{}",
                serde_json::to_string_pretty(&report).map_err(|e| (1, e.to_string()))?
            );
            if ok {
                Ok(())
            } else {
                Err((
                    1,
                    "host OS failed air-gapped baseline doctor check".to_owned(),
                ))
            }
        }
        "install" | "upgrade" => delegate_to_supacloudctl_sh(&paths, args),
        "preflight" => {
            let os = detect_host_os_profile();
            let mut db_mode = "bundled".to_owned();
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--db-mode" {
                    if let Some(val) = args.get(i + 1) {
                        db_mode = val.clone();
                        i += 2;
                        continue;
                    }
                }
                i += 1;
            }
            if !matches!(db_mode.as_str(), "bundled" | "external") {
                return Err((
                    2,
                    format!("invalid --db-mode '{db_mode}' (expected bundled or external)"),
                ));
            }
            let report = serde_json::json!({
                "ok": os.supported_airgap,
                "db_mode": db_mode,
                "os": os,
                "zero_repo_mutation": true,
            });
            println!(
                "{}",
                serde_json::to_string_pretty(&report).map_err(|e| (1, e.to_string()))?
            );
            if os.supported_airgap {
                Ok(())
            } else {
                Err((1, "host OS failed air-gapped baseline preflight".to_owned()))
            }
        }
        "test-db" => {
            let mut host = "127.0.0.1".to_owned();
            let mut port: u16 = 5432;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--database-url" => {
                        if let Some(raw_url) = args.get(i + 1) {
                            let parsed = url::Url::parse(raw_url)
                                .map_err(|e| (2, format!("invalid --database-url: {e}")))?;
                            if !matches!(parsed.scheme(), "postgres" | "postgresql") {
                                return Err((
                                    2,
                                    "database URL must use postgres:// or postgresql://".to_owned(),
                                ));
                            }
                            host = parsed.host_str().unwrap_or("127.0.0.1").to_owned();
                            port = parsed.port().unwrap_or(5432);
                            i += 2;
                            continue;
                        }
                    }
                    "--db-host" => {
                        if let Some(v) = args.get(i + 1) {
                            host = v.clone();
                            i += 2;
                            continue;
                        }
                    }
                    "--db-port" => {
                        if let Some(v) = args.get(i + 1) {
                            port = v
                                .parse::<u16>()
                                .map_err(|_| (2, "invalid --db-port".to_owned()))?;
                            i += 2;
                            continue;
                        }
                    }
                    _ => {}
                }
                i += 1;
            }
            probe_postgres_tcp_reachability(&host, port, Duration::from_secs(3))
                .map_err(|e| (1, e))?;
            println!("{{\"ok\":true,\"host\":\"{host}\",\"port\":{port}}}");
            Ok(())
        }
        "switch" => {
            let mut target: Option<String> = None;
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--to" {
                    target = args.get(i + 1).cloned();
                    i += 2;
                    continue;
                } else if !args[i].starts_with('-') && target.is_none() {
                    target = Some(args[i].clone());
                }
                i += 1;
            }
            let Some(target_rel) = target else {
                return Err((
                    2,
                    "usage: supacloudctl switch [--to] <release-id>".to_owned(),
                ));
            };
            let switched = atomic_switch_release(&paths, &target_rel).map_err(|e| (1, e))?;
            println!(
                "{{\"ok\":true,\"switched_to\":\"{target_rel}\",\"path\":\"{}\"}}",
                switched.display()
            );
            Ok(())
        }
        "rollback" => {
            let mut target: Option<String> = None;
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--to" {
                    target = args.get(i + 1).cloned();
                    i += 2;
                    continue;
                }
                i += 1;
            }
            let target_rel = match target {
                Some(t) => t,
                None => {
                    let active = read_active_release_id(&paths);
                    let retained = list_retained_releases(&paths.releases_dir());
                    retained
                        .into_iter()
                        .rev()
                        .find(|r| Some(r.as_str()) != active.as_deref())
                        .ok_or_else(|| {
                            (
                                1,
                                "no previous retained release available for rollback".to_owned(),
                            )
                        })?
                }
            };
            let switched = atomic_switch_release(&paths, &target_rel).map_err(|e| (1, e))?;
            println!(
                "{{\"ok\":true,\"rolled_back_to\":\"{target_rel}\",\"path\":\"{}\"}}",
                switched.display()
            );
            Ok(())
        }
        "cleanup" => {
            let mut keep: usize = 2;
            let mut dry_run = false;
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--keep" {
                    if let Some(v) = args.get(i + 1) {
                        keep = v
                            .parse::<usize>()
                            .map_err(|_| (2, "invalid --keep count".to_owned()))?;
                        i += 2;
                        continue;
                    }
                } else if args[i] == "--dry-run" {
                    dry_run = true;
                }
                i += 1;
            }
            let pruned = cleanup_retained_releases(&paths, keep, dry_run).map_err(|e| (1, e))?;
            println!(
                "{}",
                serde_json::json!({
                    "ok": true,
                    "dry_run": dry_run,
                    "kept_rollback_targets": keep,
                    "pruned": pruned,
                })
            );
            Ok(())
        }
        "addon" => {
            let action = args.get(1).map(String::as_str).unwrap_or("list");
            match action {
                "list" => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&load_addons(&paths))
                            .map_err(|e| (1, e.to_string()))?
                    );
                    Ok(())
                }
                "install" => delegate_to_supacloudctl_sh(&paths, args),
                "enable" | "disable" => {
                    let Some(addon_id) = args.get(2) else {
                        return Err((2, format!("usage: supacloudctl addon {action} <addon-id>")));
                    };
                    let rec = set_addon_enabled(&paths, addon_id, action == "enable")
                        .map_err(|e| (1, e))?;
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&rec).map_err(|e| (1, e.to_string()))?
                    );
                    Ok(())
                }
                other => Err((2, format!("unknown addon subcommand '{other}'"))),
            }
        }
        other => Err((2, format!("unknown supacloudctl subcommand '{other}'"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_debian_rhel_and_domestic_linux_distros() {
        let openeuler = parse_os_release(
            "ID=\"openEuler\"\nVERSION_ID=\"24.03\"\nPRETTY_NAME=\"openEuler 24.03 LTS\"\n",
            "aarch64",
        );
        assert_eq!(openeuler.family, "domestic-enterprise-linux");
        assert!(openeuler.supported_airgap);

        let anolis = parse_os_release(
            "ID=\"anolis\"\nVERSION_ID=\"23\"\nPRETTY_NAME=\"Anolis OS 23\"\n",
            "x86_64",
        );
        assert_eq!(anolis.family, "domestic-enterprise-linux");
        assert!(anolis.supported_airgap);

        let ubuntu = parse_os_release(
            "ID=ubuntu\nID_LIKE=debian\nVERSION_ID=\"24.04\"\n",
            "x86_64",
        );
        assert_eq!(ubuntu.family, "debian");
        assert!(ubuntu.supported_airgap);
    }

    #[cfg(unix)]
    #[test]
    fn atomic_release_switch_rollback_and_cleanup_protect_active_target() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = SupacloudCtlPaths {
            releases_root: tmp.path().join("supacloud"),
            offline_center_root: tmp.path().join("offline"),
            config_dir: tmp.path().join("etc"),
            systemd_dir: tmp.path().join("systemd"),
        };
        for ver in ["0.168.0", "0.169.0", "0.170.0", "0.171.0"] {
            fs::create_dir_all(paths.releases_dir().join(ver)).unwrap();
        }
        atomic_switch_release(&paths, "0.171.0").unwrap();
        assert_eq!(read_active_release_id(&paths).as_deref(), Some("0.171.0"));

        // Rollback to 0.170.0 and prune keeping 1 rollback target:
        // active = 0.170.0, non-active sorted = [0.168.0, 0.169.0, 0.171.0] -> keeps 0.171.0, prunes 0.168.0 & 0.169.0.
        atomic_switch_release(&paths, "0.170.0").unwrap();
        let pruned = cleanup_retained_releases(&paths, 1, false).unwrap();
        assert_eq!(pruned, vec!["0.168.0".to_owned(), "0.169.0".to_owned()]);
        assert_eq!(
            list_retained_releases(&paths.releases_dir()),
            vec!["0.170.0".to_owned(), "0.171.0".to_owned()]
        );
    }

    #[test]
    fn detects_external_database_mode_from_install_env() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(detect_database_mode(tmp.path()), "bundled");
        fs::write(
            tmp.path().join("install.env"),
            "SUPACLOUD_DEPLOYMENT_PROFILE=\"external\"\n",
        )
        .unwrap();
        assert_eq!(detect_database_mode(tmp.path()), "external");
    }
}
