//! Configuration switcher (`switch.sh`), hardened systemd unit renderer, and transactional component cutover planner.

use crate::install_plan::{
    build_host_install_plan, mint_install_secrets, write_atomic_env_file, HostInstallOptions,
    StorageBackendKind, DEFAULT_PIGSTY_PG_MAJOR,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const SUPACLOUD_INSTALLER_VERSION: &str = "0.42.0-rust";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EdgeRuntimeMode {
    Embedded,
    External,
}

impl EdgeRuntimeMode {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "embedded" => Ok(Self::Embedded),
            "external" => Ok(Self::External),
            other => Err(format!(
                "invalid runtime mode '{other}'; expected embedded|external"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Embedded => "embedded",
            Self::External => "external",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostSwitchCommand {
    Runtime(EdgeRuntimeMode),
    Storage(StorageBackendKind),
    Status,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ComponentKind {
    Postrust,
    Gotrue,
    EdgeRuntime,
    Platformd,
    RealtimeGateway,
    PigstyCompat,
}

impl ComponentKind {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "postrust" | "data-gateway" => Ok(Self::Postrust),
            "gotrue" | "auth" => Ok(Self::Gotrue),
            "edge-runtime" | "edge-supervisor" => Ok(Self::EdgeRuntime),
            "platformd" | "rust-ops" => Ok(Self::Platformd),
            "realtime" | "realtime-gateway" => Ok(Self::RealtimeGateway),
            "pigsty" | "pigsty-compat" => Ok(Self::PigstyCompat),
            other => Err(format!(
                "unsupported component '{other}'; expected postrust|gotrue|edge-runtime|platformd|pigsty-compat"
            )),
        }
    }

    pub fn systemd_unit(self) -> &'static str {
        match self {
            Self::Postrust => "supacloud-data-gateway.service",
            Self::Gotrue => "supacloud-gotrue.service",
            Self::EdgeRuntime => "supacloud-edge-supervisor.service",
            Self::Platformd => "supacloud-opsd.service",
            Self::RealtimeGateway => "supacloud-realtime-gateway.service",
            Self::PigstyCompat => "postgresql.service",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComponentCutoverPlan {
    pub schema: String,
    pub component: ComponentKind,
    pub version: String,
    pub artifact_sha256: String,
    pub staged_release_dir: String,
    pub current_symlink: String,
    pub systemd_unit: String,
}

pub fn parse_env_file(path: &Path) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let Ok(content) = fs::read_to_string(path) else {
        return map;
    };
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let clean_val = v
                .trim()
                .trim_matches('"')
                .trim_matches('\'')
                .replace("\\\"", "\"")
                .replace("\\\\", "\\");
            map.insert(k.trim().to_owned(), clean_val);
        }
    }
    map
}

pub fn apply_host_switch(
    install_env_path: &Path,
    cmd: HostSwitchCommand,
) -> Result<serde_json::Value, String> {
    let mut env_map = parse_env_file(install_env_path);
    match cmd {
        HostSwitchCommand::Runtime(mode) => {
            env_map.insert("EDGE_RUNTIME".to_owned(), mode.as_str().to_owned());
            write_atomic_env_file(install_env_path, &env_map)?;
            Ok(json!({
                "ok": true,
                "action": "switch-runtime",
                "edgeRuntime": mode.as_str(),
                "configFile": install_env_path.to_string_lossy(),
            }))
        }
        HostSwitchCommand::Storage(kind) => {
            env_map.insert("S3_STORAGE_TYPE".to_owned(), kind.as_str().to_owned());
            write_atomic_env_file(install_env_path, &env_map)?;
            Ok(json!({
                "ok": true,
                "action": "switch-storage",
                "storageBackend": kind.as_str(),
                "configFile": install_env_path.to_string_lossy(),
            }))
        }
        HostSwitchCommand::Status => Ok(json!({
            "ok": true,
            "action": "status",
            "edgeRuntime": env_map.get("EDGE_RUNTIME").cloned().unwrap_or_else(|| "external".to_owned()),
            "storageBackend": env_map.get("S3_STORAGE_TYPE").cloned().unwrap_or_else(|| "juicefs".to_owned()),
            "pgVersion": env_map.get("PG_VERSION").cloned().unwrap_or_else(|| DEFAULT_PIGSTY_PG_MAJOR.to_string()),
            "configFile": install_env_path.to_string_lossy(),
        })),
    }
}

pub fn render_systemd_service_units(
    opt_dir: &Path,
    etc_dir: &Path,
    edge_mode: EdgeRuntimeMode,
) -> BTreeMap<String, String> {
    let bin_dir = opt_dir.join("current/core/bin");
    let mut units = BTreeMap::new();

    let services = [
        (
            "supacloud.service",
            "SupaCloud Control & Studio Host BFF",
            "supacloud",
            "management-api.env",
        ),
        (
            "supacloud-opsd.service",
            "SupaCloud Privileged Operations Daemon",
            "supacloud-opsd",
            "management-api.env",
        ),
        (
            "supacloud-data-gateway.service",
            "SupaCloud Multi-Tenant PG18 Data Gateway",
            "supacloud-data-gateway",
            "data-gateway.env",
        ),
        (
            "supacloud-realtime-gateway.service",
            "SupaCloud Native Rust Multi-Tenant Realtime Gateway",
            "supacloud-realtime-gateway",
            "realtime-service.env",
        ),
        (
            "supacloud-worker-supervisor.service",
            "SupaCloud Background Worker Supervisor",
            "supacloud-worker-supervisor",
            "management-api.env",
        ),
    ];

    for (unit_name, desc, bin_name, env_file) in services {
        let extra_env_file = if env_file == "data-gateway.env" {
            format!(
                "EnvironmentFile=-{}\n",
                etc_dir.join("management-api.env").display()
            )
        } else {
            String::new()
        };
        let (extra_service_lines, extra_rw_paths) = if unit_name == "supacloud-data-gateway.service"
        {
            (
                    "Environment=SUPACLOUD_TUS_SPOOL_DIR=/var/lib/supacloud/tus-spool\nCapabilityBoundingSet=CAP_DAC_READ_SEARCH CAP_DAC_OVERRIDE\n",
                    " -/var/supacloud -/data/storage",
                )
        } else {
            ("", "")
        };
        let unit_body = format!(
            "[Unit]\nDescription={desc}\nAfter=network-online.target postgresql.service\nWants=network-online.target\n\n\
             [Service]\nType=simple\n{extra_env_file}EnvironmentFile=-{}\nExecStart={}\nRestart=always\nRestartSec=2s\n\
             NoNewPrivileges=true\nPrivateTmp=true\nProtectSystem=strict\n{extra_service_lines}ReadWritePaths={} /var/lib/supacloud /var/log/supacloud{extra_rw_paths}\n\n\
             [Install]\nWantedBy=multi-user.target\n",
            etc_dir.join(env_file).display(),
            bin_dir.join(bin_name).display(),
            etc_dir.display(),
        );
        units.insert(unit_name.to_owned(), unit_body);
    }

    if edge_mode == EdgeRuntimeMode::External {
        let edge_unit = format!(
            "[Unit]\nDescription=SupaCloud Native Rust Edge Supervisor (:9005)\nAfter=network-online.target\n\n\
             [Service]\nType=simple\nEnvironmentFile=-{}\nExecStart={}\nRestart=always\nRestartSec=2s\n\
             NoNewPrivileges=true\nPrivateTmp=true\nProtectSystem=strict\nReadWritePaths={}\n\n\
             [Install]\nWantedBy=multi-user.target\n",
            etc_dir.join("edge-runtime.env").display(),
            bin_dir.join("supacloud-edge-supervisor").display(),
            opt_dir.join("functions").display(),
        );
        units.insert("supacloud-edge-supervisor.service".to_owned(), edge_unit);
    }

    units
}

pub fn plan_component_cutover(
    component: ComponentKind,
    version: &str,
    artifact_path: &Path,
    opt_dir: &Path,
) -> Result<ComponentCutoverPlan, String> {
    let trimmed_ver = version.trim();
    if trimmed_ver.is_empty()
        || trimmed_ver
            .chars()
            .any(|c| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')))
    {
        return Err(format!("invalid release version '{version}'"));
    }
    let bytes = fs::read(artifact_path).map_err(|e| {
        format!(
            "failed to read component artifact '{}': {e}",
            artifact_path.display()
        )
    })?;
    let digest = hex::encode(Sha256::digest(&bytes));
    let comp_slug = serde_json::to_value(component)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "component".to_owned());

    let staged = opt_dir
        .join("components")
        .join(&comp_slug)
        .join("releases")
        .join(trimmed_ver);
    let current = opt_dir.join("components").join(&comp_slug).join("current");

    Ok(ComponentCutoverPlan {
        schema: "supacloud.component-cutover.v1".to_owned(),
        component,
        version: trimmed_ver.to_owned(),
        artifact_sha256: digest,
        staged_release_dir: staged.to_string_lossy().into_owned(),
        current_symlink: current.to_string_lossy().into_owned(),
        systemd_unit: component.systemd_unit().to_owned(),
    })
}

fn print_installer_help() {
    println!(
        "supacloud-installer {SUPACLOUD_INSTALLER_VERSION}\n\
         Commands:\n  \
           install [--ip <ip>] [--domain <api-domain>] [--studio <studio-domain>] [--s3 <type>] [--password <pw>] [--pg-version <18|19>] [--etc-dir <dir>] [--dry-run]\n  \
           switch <runtime|storage|status> [value] [--config <install.env>]\n  \
           render-units [--opt-dir <dir>] [--etc-dir <dir>] [--edge-mode <embedded|external>]\n  \
           cutover-plan --component <postrust|gotrue|edge-runtime|platformd|pigsty-compat> --version <ver> --artifact <file>\n  \
           pg-tune [--pg-version <18|19>] [--ram-mib <mb>] [--cpus <n>] [--hdd] [--dry-run]\n  \
           container-entrypoint"
    );
}

fn require_arg_value(args: &[String], i: usize, flag: &str) -> Result<String, String> {
    args.get(i + 1)
        .cloned()
        .ok_or_else(|| format!("missing value for {flag}"))
}

pub fn run_installer_cli(args: &[String]) -> Result<i32, String> {
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("supacloud-installer {SUPACLOUD_INSTALLER_VERSION}");
        return Ok(0);
    }
    let sub = args.first().map(String::as_str).unwrap_or("help");
    match sub {
        "help" | "--help" | "-h" => {
            print_installer_help();
            Ok(0)
        }
        "install" | "setup" => {
            if args[1..].iter().any(|a| a == "--help" || a == "-h") {
                print_installer_help();
                return Ok(0);
            }
            let mut opts = HostInstallOptions::default();
            let mut dry_run = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--ip" => {
                        opts.internal_ip = require_arg_value(args, i, "--ip")?;
                        i += 2;
                        continue;
                    }
                    "--domain" => {
                        opts.public_domain = Some(require_arg_value(args, i, "--domain")?);
                        i += 2;
                        continue;
                    }
                    "--studio" => {
                        opts.studio_domain = Some(require_arg_value(args, i, "--studio")?);
                        i += 2;
                        continue;
                    }
                    "--s3" => {
                        opts.storage_backend =
                            StorageBackendKind::parse(&require_arg_value(args, i, "--s3")?)?;
                        i += 2;
                        continue;
                    }
                    "--password" => {
                        opts.unified_password = Some(require_arg_value(args, i, "--password")?);
                        i += 2;
                        continue;
                    }
                    "--pg-version" => {
                        let raw = require_arg_value(args, i, "--pg-version")?;
                        opts.pg_major = raw
                            .parse::<u8>()
                            .map_err(|_| format!("invalid --pg-version '{raw}'"))?;
                        i += 2;
                        continue;
                    }
                    "--etc-dir" => {
                        opts.etc_dir = PathBuf::from(require_arg_value(args, i, "--etc-dir")?);
                        i += 2;
                        continue;
                    }
                    "--opt-dir" => {
                        opts.opt_dir = PathBuf::from(require_arg_value(args, i, "--opt-dir")?);
                        i += 2;
                        continue;
                    }
                    "--migrate-legacy-supabase-compose" => {
                        opts.migrate_legacy_supabase_compose = true;
                    }
                    "--dry-run" => {
                        dry_run = true;
                    }
                    other => {
                        let safe_name = if other.starts_with('-') {
                            other.split('=').next().unwrap_or(other)
                        } else {
                            "<positional>"
                        };
                        return Err(format!("unknown install option '{safe_name}'"));
                    }
                }
                i += 1;
            }
            let secrets = mint_install_secrets(opts.unified_password.as_deref())?;
            let plan = build_host_install_plan(&opts, &secrets)?;
            if !dry_run {
                for (name, map) in &plan.env_files {
                    write_atomic_env_file(&opts.etc_dir.join(name), map)?;
                }
            }
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "ok": true,
                    "dryRun": dry_run,
                    "apiDomain": plan.api_domain,
                    "studioDomain": plan.studio_domain,
                    "pgMajor": plan.pg_major,
                    "storageBackend": plan.storage_backend,
                    "etcDir": opts.etc_dir,
                    "filesRendered": plan.env_files.keys().collect::<Vec<_>>(),
                }))
                .unwrap_or_default()
            );
            Ok(0)
        }
        "switch" => {
            let mut config_path = PathBuf::from(
                std::env::var("SUPACLOUD_INSTALL_CONFIG_FILE")
                    .unwrap_or_else(|_| "/etc/supabase/install.env".to_owned()),
            );
            let mut positional = Vec::new();
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--config" {
                    if let Some(p) = args.get(i + 1) {
                        config_path = PathBuf::from(p);
                        i += 2;
                        continue;
                    }
                }
                positional.push(args[i].as_str());
                i += 1;
            }
            let cmd = match positional.first().copied().unwrap_or("status") {
                "runtime" => HostSwitchCommand::Runtime(EdgeRuntimeMode::parse(
                    positional.get(1).copied().unwrap_or(""),
                )?),
                "storage" => HostSwitchCommand::Storage(StorageBackendKind::parse(
                    positional.get(1).copied().unwrap_or(""),
                )?),
                "status" => HostSwitchCommand::Status,
                other => return Err(format!("unknown switch subcommand '{other}'")),
            };
            let out = apply_host_switch(&config_path, cmd)?;
            println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
            Ok(0)
        }
        "render-units" => {
            let mut opt_dir = PathBuf::from("/opt/supacloud");
            let mut etc_dir = PathBuf::from("/etc/supabase");
            let mut mode = EdgeRuntimeMode::External;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--opt-dir" => {
                        if let Some(v) = args.get(i + 1) {
                            opt_dir = PathBuf::from(v);
                            i += 2;
                            continue;
                        }
                    }
                    "--etc-dir" => {
                        if let Some(v) = args.get(i + 1) {
                            etc_dir = PathBuf::from(v);
                            i += 2;
                            continue;
                        }
                    }
                    "--edge-mode" => {
                        if let Some(v) = args.get(i + 1) {
                            mode = EdgeRuntimeMode::parse(v)?;
                            i += 2;
                            continue;
                        }
                    }
                    _ => {}
                }
                i += 1;
            }
            let units = render_systemd_service_units(&opt_dir, &etc_dir, mode);
            println!(
                "{}",
                serde_json::to_string_pretty(&units).unwrap_or_default()
            );
            Ok(0)
        }
        "cutover-plan" => {
            let mut comp: Option<ComponentKind> = None;
            let mut ver = String::new();
            let mut artifact = PathBuf::new();
            let mut opt_dir = PathBuf::from("/opt/supacloud");
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--component" => {
                        if let Some(v) = args.get(i + 1) {
                            comp = Some(ComponentKind::parse(v)?);
                            i += 2;
                            continue;
                        }
                    }
                    "--version" => {
                        if let Some(v) = args.get(i + 1) {
                            ver = v.clone();
                            i += 2;
                            continue;
                        }
                    }
                    "--artifact" => {
                        if let Some(v) = args.get(i + 1) {
                            artifact = PathBuf::from(v);
                            i += 2;
                            continue;
                        }
                    }
                    "--opt-dir" => {
                        if let Some(v) = args.get(i + 1) {
                            opt_dir = PathBuf::from(v);
                            i += 2;
                            continue;
                        }
                    }
                    _ => {}
                }
                i += 1;
            }
            let component = comp.ok_or_else(|| "missing --component".to_owned())?;
            let plan = plan_component_cutover(component, &ver, &artifact, &opt_dir)?;
            println!(
                "{}",
                serde_json::to_string_pretty(&plan).unwrap_or_default()
            );
            Ok(0)
        }
        "pg-tune" => {
            let mut pg_major = DEFAULT_PIGSTY_PG_MAJOR;
            let mut ram_mib: Option<u64> = None;
            let mut cores = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4);
            let mut ssd = true;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--pg-version" => {
                        if let Some(v) = args.get(i + 1).and_then(|s| s.parse().ok()) {
                            pg_major = v;
                            i += 2;
                            continue;
                        }
                    }
                    "--ram-mib" => {
                        if let Some(v) = args.get(i + 1).and_then(|s| s.parse().ok()) {
                            ram_mib = Some(v);
                            i += 2;
                            continue;
                        }
                    }
                    "--cpus" => {
                        if let Some(v) = args.get(i + 1).and_then(|s| s.parse().ok()) {
                            cores = v;
                            i += 2;
                            continue;
                        }
                    }
                    "--hdd" => ssd = false,
                    "--dry-run" => {}
                    _ => {}
                }
                i += 1;
            }
            let detected_ram = ram_mib.unwrap_or_else(|| {
                fs::read_to_string("/proc/meminfo")
                    .ok()
                    .and_then(|s| {
                        crate::pg_tune_and_entrypoint::detect_host_ram_mib_from_meminfo(&s)
                    })
                    .unwrap_or(4096)
            });
            let plan = crate::pg_tune_and_entrypoint::compute_pg18_autotune_plan(
                detected_ram,
                cores,
                pg_major,
                ssd,
            )?;
            println!(
                "{}",
                serde_json::to_string_pretty(&plan).unwrap_or_default()
            );
            Ok(0)
        }
        "container-entrypoint" => {
            let migration_path = std::env::var("LEGACY_SECRETS_MIGRATION_FILE")
                .unwrap_or_else(|_| "/run/secrets/supacloud-legacy-secrets-migration".to_owned());
            let consumed = crate::pg_tune_and_entrypoint::consume_legacy_secret_migration_file(
                Path::new(&migration_path),
            )?;
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "ok": true,
                    "migrationFile": migration_path,
                    "legacyKeyConsumed": consumed.is_some(),
                }))
                .unwrap_or_default()
            );
            Ok(0)
        }
        other => Err(format!("unknown supacloud-installer subcommand '{other}'")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switches_runtime_and_renders_hardened_systemd_units() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("install.env");
        apply_host_switch(&cfg, HostSwitchCommand::Storage(StorageBackendKind::Garage)).unwrap();
        let status = apply_host_switch(&cfg, HostSwitchCommand::Status).unwrap();
        assert_eq!(status["storageBackend"], "garage");

        let units = render_systemd_service_units(
            Path::new("/opt/supacloud"),
            Path::new("/etc/supabase"),
            EdgeRuntimeMode::External,
        );
        assert!(units.contains_key("supacloud-edge-supervisor.service"));
        assert!(units["supacloud.service"].contains("NoNewPrivileges=true"));
        assert!(units["supacloud-data-gateway.service"]
            .contains("Environment=SUPACLOUD_TUS_SPOOL_DIR=/var/lib/supacloud/tus-spool"));
        assert!(units["supacloud-data-gateway.service"]
            .contains("CapabilityBoundingSet=CAP_DAC_READ_SEARCH CAP_DAC_OVERRIDE"));

        let bin_file = dir.path().join("supacloud-data-gateway");
        fs::write(&bin_file, b"elf-binary-payload").unwrap();
        let cutover = plan_component_cutover(
            ComponentKind::Postrust,
            "0.42.0",
            &bin_file,
            Path::new("/opt/supacloud"),
        )
        .unwrap();
        assert_eq!(cutover.systemd_unit, "supacloud-data-gateway.service");
        assert_eq!(cutover.artifact_sha256.len(), 64);
    }

    #[test]
    fn install_help_and_unknown_options_never_write_config_or_mint_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let etc_dir = dir.path().join("etc");
        let help_args = vec![
            "install".to_owned(),
            "--help".to_owned(),
            "--etc-dir".to_owned(),
            etc_dir.to_string_lossy().into_owned(),
        ];
        assert_eq!(run_installer_cli(&help_args).unwrap(), 0);
        assert!(!etc_dir.exists(), "--help must not create config files");

        let unknown_args = vec![
            "install".to_owned(),
            "--bogus-flag".to_owned(),
            "--etc-dir".to_owned(),
            etc_dir.to_string_lossy().into_owned(),
        ];
        assert!(run_installer_cli(&unknown_args).is_err());
        assert!(
            !etc_dir.exists(),
            "unknown options must not write config files"
        );

        let missing_value = vec!["install".to_owned(), "--ip".to_owned()];
        assert!(run_installer_cli(&missing_value).is_err());

        let secret_option = vec!["install".to_owned(), "--password=supersecret".to_owned()];
        let err = run_installer_cli(&secret_option).unwrap_err();
        assert!(err.contains("--password"));
        assert!(!err.contains("supersecret"));
    }
}
