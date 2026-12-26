//! Application runtime planning, detached `0711`/`0444`/`0600` runtime directory materialization,
//! systemd unit installation/lifecycle/cgroup verification, and HTTP + journalctl readiness probes.

use crate::application_release::{
    is_valid_application_id, is_valid_lower_project_ref, read_delivery_executable_archive,
    ApplicationReleaseRecord, ApplicationReleaseStorage, ComputeResources,
};
use crate::frontend_release::{canonical_json, is_uuid_v4, sha256_hex};
use crate::stage2_derivation::derive_or_load_cached_stage2_binary;
pub use crate::stage2_derivation::{
    is_default_delivery_tier, ApplicationDeliveryTier, Stage2DeriveOptions,
    APPLICATION_DERIVED_CACHE_ROOT,
};
use crate::systemd_broker::install_managed_systemd_unit;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const APPLICATION_RUNTIME_ROOT: &str = "/var/supacloud/application-runtime";
pub const DEFAULT_WORKER_SUPERVISOR_UDS_PATH: &str = "/run/supacloud/worker-supervisor.sock";
pub const APPLICATION_RUNTIME_PROBE_PATH: &str = "/.well-known/supacloud/runtime";

pub const RESERVED_ENV_NAMES: &[&str] = &[
    "NODE_ENV",
    "HOST",
    "PORT",
    "SHUTDOWN_TIMEOUT_MS",
    "SUPACLOUD_DB_POOL_MAX",
    "SUPACLOUD_DB_IDLE_TIMEOUT",
    "SUPACLOUD_DB_MAX_LIFETIME",
    "SUPACLOUD_DB_CONNECTION_TIMEOUT",
    "SUPACLOUD_DB_CLOSE_TIMEOUT",
    "NODE_OPTIONS",
    "BUN_OPTIONS",
    "SUPACLOUD_PROJECT_REF",
    "SUPACLOUD_APPLICATION_ID",
    "SUPACLOUD_RELEASE_ID",
    "SUPACLOUD_ACTIVATION_ID",
    "SUPACLOUD_ENVIRONMENT_ID",
    "SUPACLOUD_TARGET",
    "SUPACLOUD_OBJECT_ID",
    "SUPACLOUD_WORKER_EXECUTION",
    "SUPACLOUD_WORKER_REPLICA",
    "SUPACLOUD_WORKER_SHARD",
    "WORKER_SUPERVISOR_UDS_PATH",
    "PGDATABASE",
    "PGUSER",
    "PGHOST",
    "PGPORT",
    "PGPASSFILE",
    "PGSERVICE",
    "PGSSLMODE",
];

pub fn validate_application_env_var(name: &str, value: &str) -> Result<String, String> {
    render_systemd_env_line(name, value)
}

fn compute_managed_db_pool_budget(
    kind: &str,
    total_instances: usize,
    shutdown_ms: u64,
) -> (usize, u64, u64, u64, u64) {
    let instances = total_instances.max(1);
    let max = if kind == "worker" {
        (8 / instances).clamp(2, 8)
    } else {
        (12 / instances).clamp(2, 12)
    };
    let idle_timeout = 60;
    let max_lifetime = 1_800;
    let connection_timeout = if kind == "worker" { 10 } else { 5 };
    let close_timeout = if kind == "worker" {
        ((shutdown_ms / 1_000).saturating_sub(1)).clamp(1, 30)
    } else {
        let http_drain_ms = (shutdown_ms / 2).max(1);
        (((shutdown_ms.saturating_sub(http_drain_ms)) / 1_000).saturating_sub(1)).clamp(1, 30)
    };
    (
        max,
        idle_timeout,
        max_lifetime,
        connection_timeout,
        close_timeout,
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationRuntimeInput {
    pub release: ApplicationReleaseRecord,
    pub activation_id: String,
    pub environment_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bun_version: Option<String>,
    pub ports: BTreeMap<String, u16>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub delivery_tiers: BTreeMap<String, ApplicationDeliveryTier>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationRuntimeTarget {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resources: Option<ComputeResources>,
    pub kind: String,
    pub object_id: String,
    pub unit: String,
    pub directory: String,
    pub environment_file: String,
    pub entrypoint: String,
    #[serde(default, skip_serializing_if = "is_default_delivery_tier")]
    pub delivery_tier: ApplicationDeliveryTier,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub derived_binary: Option<String>,
    pub port: Option<u16>,
    pub unit_content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareRuntimeFilesReceipt {
    pub directory: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub derived_digests: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub derived_sources: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub derived_cache_hits: BTreeMap<String, bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationRuntimePlan {
    pub project_ref: String,
    pub application_id: String,
    pub release_id: String,
    pub manifest_sha256: String,
    pub activation_id: String,
    pub environment_id: String,
    pub bun_version: String,
    pub directory: String,
    pub targets: Vec<ApplicationRuntimeTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationProcessObservation {
    pub target: String,
    pub unit: String,
    pub load_state: String,
    pub active_state: String,
    pub sub_state: String,
    pub main_pid: u64,
    pub invocation_id: Option<String>,
    pub result: String,
    pub process_running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resources_verified: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplicationReadinessTarget {
    pub target: String,
    pub kind: String,
    pub unit: String,
    pub pid: u64,
    pub invocation_id: Option<String>,
    pub ready: bool,
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplicationReadinessReport {
    pub project_ref: String,
    pub application_id: String,
    pub environment_id: String,
    pub release_id: String,
    pub activation_id: String,
    pub ready: bool,
    pub targets: Vec<ApplicationReadinessTarget>,
}

fn is_valid_bun_semver(s: &str) -> bool {
    let parts: Vec<&str> = s.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

fn format_base36_two_digits(mut n: usize) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    if n == 0 {
        out.push(b'0');
    } else {
        while n > 0 {
            out.push(DIGITS[n % 36]);
            n /= 36;
        }
        out.reverse();
    }
    let s = String::from_utf8(out).unwrap_or_else(|_| "0".to_owned());
    if s.len() < 2 {
        format!("0{s}")
    } else {
        s
    }
}

pub fn application_runtime_plan_with_root(
    input: &ApplicationRuntimeInput,
    runtime_root: &Path,
) -> Result<ApplicationRuntimePlan, String> {
    let release = &input.release;
    let bun_version = input
        .bun_version
        .clone()
        .unwrap_or_else(|| "1.5.0".to_owned());
    if !is_valid_lower_project_ref(&release.project_ref)
        || !is_uuid_v4(&input.activation_id)
        || !is_valid_application_id(&input.environment_id)
        || !is_valid_bun_semver(&bun_version)
    {
        return Err("Invalid application runtime identity".to_owned());
    }
    let mut http_names: Vec<String> = release
        .targets
        .iter()
        .filter(|t| t.kind == "http")
        .map(|t| t.name.clone())
        .collect();
    http_names.sort();
    let port_keys: Vec<String> = input.ports.keys().cloned().collect();
    let unique_ports: BTreeSet<u16> = input.ports.values().copied().collect();
    if port_keys != http_names
        || unique_ports.len() != http_names.len()
        || input.ports.values().any(|&p| p < 1024)
    {
        return Err("Invalid application runtime ports".to_owned());
    }
    for target_key in input.delivery_tiers.keys() {
        if !release.targets.iter().any(|t| &t.name == target_key) {
            return Err("Invalid application runtime delivery tiers".to_owned());
        }
    }

    let directory = runtime_root
        .join(&release.project_ref)
        .join(&input.activation_id);
    let dir_str = directory.to_string_lossy().into_owned();
    let mut targets = Vec::new();
    let mut seen_names = BTreeSet::new();

    for target in &release.targets {
        let replica_count = target
            .execution
            .as_ref()
            .and_then(|e| e.get("replicas"))
            .and_then(Value::as_u64)
            .unwrap_or(1) as usize;
        let shard_count = target
            .execution
            .as_ref()
            .and_then(|e| e.get("shardCount"))
            .and_then(Value::as_u64)
            .unwrap_or(1) as usize;

        let exec_resources: Option<ComputeResources> = target
            .execution
            .as_ref()
            .and_then(|e| e.get("resources"))
            .and_then(|r| serde_json::from_value(r.clone()).ok());
        let resources = exec_resources.or_else(|| target.compute.clone());

        let shutdown_grace_sec = target
            .execution
            .as_ref()
            .and_then(|e| e.pointer("/lifecycle/shutdownGraceSeconds"))
            .and_then(Value::as_u64);
        let delivery_tier = input
            .delivery_tiers
            .get(&target.name)
            .copied()
            .unwrap_or_default();
        let derived_binary_for_source = if delivery_tier.is_derived_binary() {
            Some(
                directory
                    .join("derived")
                    .join(&target.object_id)
                    .join(&target.name)
                    .to_string_lossy()
                    .into_owned(),
            )
        } else {
            None
        };

        for ordinal in 0..(replica_count * shard_count) {
            let replica = ordinal / shard_count;
            let shard = ordinal % shard_count;
            let name = if target.execution.is_some() {
                if shard_count == 1 {
                    format!("{}-r{}", target.name, replica + 1)
                } else {
                    format!(
                        "{}-r{}-s{}",
                        target.name,
                        replica + 1,
                        format_base36_two_digits(shard)
                    )
                }
            } else {
                target.name.clone()
            };
            if !seen_names.insert(name.clone()) {
                return Err("APPLICATION_RUNTIME_TARGET_CONFLICT".to_owned());
            }

            let unit = format!(
                "supacloud-application-{}-{}-{name}.service",
                release.project_ref, input.activation_id
            );
            let object_directory = directory
                .join("objects")
                .join(&target.object_id)
                .to_string_lossy()
                .into_owned();
            let environment_file = directory
                .join(format!("{name}.env"))
                .to_string_lossy()
                .into_owned();
            let entrypoint = Path::new(&object_directory)
                .join(&target.entrypoint)
                .to_string_lossy()
                .into_owned();
            let exec_start_cmd = match derived_binary_for_source {
                Some(ref derived_aot) => {
                    format!("/opt/supacloud/bun/{bun_version}/bun --aot-program-file {derived_aot}")
                }
                None => format!("/opt/supacloud/bun/{bun_version}/bun --no-env-file {entrypoint}"),
            };
            let port = if target.kind == "http" {
                input.ports.get(&target.name).copied()
            } else {
                None
            };

            let port_line = match port {
                Some(p) => format!("Environment=\"PORT={p}\"\n"),
                None => String::new(),
            };
            let uds_line = if target.kind == "worker" {
                format!("Environment=\"WORKER_SUPERVISOR_UDS_PATH={DEFAULT_WORKER_SUPERVISOR_UDS_PATH}\"\n")
            } else {
                String::new()
            };
            let exec_block = match target.execution {
                Some(ref ex) => {
                    let json_str = serde_json::to_string(ex).unwrap_or_else(|_| "{}".to_owned());
                    let b64 = base64::engine::general_purpose::STANDARD.encode(json_str.as_bytes());
                    format!(
                        "Environment=\"SUPACLOUD_WORKER_EXECUTION={b64}\"\nEnvironment=\"SUPACLOUD_WORKER_REPLICA={}\"\nEnvironment=\"SUPACLOUD_WORKER_SHARD={shard}\"\n",
                        replica + 1
                    )
                }
                None => String::new(),
            };
            let res_block = match resources {
                Some(ref res) => {
                    let cpu_pct = (res.cpu_limit * 100.0).round() as u64;
                    let mem_bytes = res.memory_limit_mib * 1024 * 1024;
                    format!(
                        "CPUAccounting=true\nMemoryAccounting=true\nCPUQuota={cpu_pct}%\nMemoryMax={mem_bytes}\nMemorySwapMax=0\nKillMode=control-group\n"
                    )
                }
                None => String::new(),
            };
            let shutdown_ms = shutdown_grace_sec.map_or(10_000, |s| s * 1_000);
            let timeout_stop = shutdown_grace_sec.map_or(15, |s| s + 5);
            let total_instances = replica_count * shard_count;
            let (
                db_pool_max,
                db_idle_timeout,
                db_max_lifetime,
                db_connection_timeout,
                db_close_timeout,
            ) = compute_managed_db_pool_budget(&target.kind, total_instances, shutdown_ms);
            let syslog_id = unit.strip_suffix(".service").unwrap_or(&unit);

            let unit_content = format!(
                "[Unit]\n\
Description=SupaCloud Application {}: {}\n\
After=network.target\n\
StartLimitIntervalSec=60\n\
StartLimitBurst=5\n\
\n\
[Service]\n\
Type=exec\n\
User=supacloud-{}\n\
Group=supacloud-{}\n\
WorkingDirectory={object_directory}\n\
NoNewPrivileges=true\n\
ProtectHome=true\n\
ProtectSystem=full\n\
EnvironmentFile={environment_file}\n\
Environment=\"NODE_ENV=production\"\n\
Environment=\"HOST=127.0.0.1\"\n\
{port_line}\
Environment=\"SUPACLOUD_PROJECT_REF={}\"\n\
Environment=\"SUPACLOUD_APPLICATION_ID={}\"\n\
Environment=\"SUPACLOUD_RELEASE_ID={}\"\n\
Environment=\"SUPACLOUD_ACTIVATION_ID={}\"\n\
Environment=\"SUPACLOUD_ENVIRONMENT_ID={}\"\n\
Environment=\"SUPACLOUD_TARGET={name}\"\n\
Environment=\"SUPACLOUD_OBJECT_ID={}\"\n\
Environment=\"SHUTDOWN_TIMEOUT_MS={shutdown_ms}\"\n\
Environment=\"SUPACLOUD_DB_POOL_MAX={db_pool_max}\"\n\
Environment=\"SUPACLOUD_DB_IDLE_TIMEOUT={db_idle_timeout}\"\n\
Environment=\"SUPACLOUD_DB_MAX_LIFETIME={db_max_lifetime}\"\n\
Environment=\"SUPACLOUD_DB_CONNECTION_TIMEOUT={db_connection_timeout}\"\n\
Environment=\"SUPACLOUD_DB_CLOSE_TIMEOUT={db_close_timeout}\"\n\
{uds_line}\
{exec_block}\
{res_block}\
ExecStart={exec_start_cmd}\n\
Restart=on-failure\n\
RestartSec=3\n\
TimeoutStopSec={timeout_stop}\n\
LimitNOFILE=65536\n\
SyslogIdentifier={syslog_id}\n\
\n\
[Install]\n\
WantedBy=multi-user.target\n",
                release.application_id,
                target.name,
                release.project_ref,
                release.project_ref,
                release.project_ref,
                release.application_id,
                release.release_id,
                input.activation_id,
                input.environment_id,
                target.object_id,
            );

            targets.push(ApplicationRuntimeTarget {
                name,
                source_target: target.execution.as_ref().map(|_| target.name.clone()),
                execution: target.execution.clone(),
                resources: resources.clone(),
                kind: target.kind.clone(),
                object_id: target.object_id.clone(),
                unit,
                directory: object_directory,
                environment_file,
                entrypoint,
                delivery_tier,
                derived_binary: derived_binary_for_source.clone(),
                port,
                unit_content,
            });
        }
    }

    if targets.len() > 256 {
        return Err("APPLICATION_RUNTIME_TARGET_CONFLICT".to_owned());
    }

    Ok(ApplicationRuntimePlan {
        project_ref: release.project_ref.clone(),
        application_id: release.application_id.clone(),
        release_id: release.release_id.clone(),
        manifest_sha256: release.manifest_sha256.clone(),
        activation_id: input.activation_id.clone(),
        environment_id: input.environment_id.clone(),
        bun_version,
        directory: dir_str,
        targets,
    })
}

pub fn resolved_application_runtime_root() -> PathBuf {
    std::env::var("SUPACLOUD_APPLICATION_RUNTIME_DIR")
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| {
            !v.is_empty()
                && v.starts_with('/')
                && !v.split('/').any(|seg| seg == "..")
        })
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(APPLICATION_RUNTIME_ROOT))
}

pub fn application_runtime_plan(
    input: &ApplicationRuntimeInput,
) -> Result<ApplicationRuntimePlan, String> {
    let root = resolved_application_runtime_root();
    application_runtime_plan_with_root(input, &root)
}

fn render_systemd_env_line(name: &str, value: &str) -> Result<String, String> {
    let bytes = name.as_bytes();
    let valid_key = !bytes.is_empty()
        && bytes[0].is_ascii_uppercase()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_');
    if !valid_key || RESERVED_ENV_NAMES.contains(&name) {
        return Err("APPLICATION_RUNTIME_ENVIRONMENT_INVALID".to_owned());
    }
    if value.bytes().any(|b| b <= 0x1f || b == 0x7f) {
        return Err("APPLICATION_RUNTIME_ENVIRONMENT_INVALID".to_owned());
    }
    let quoted = serde_json::to_string(value)
        .map_err(|_| "APPLICATION_RUNTIME_ENVIRONMENT_INVALID".to_owned())?;
    Ok(format!("{name}={quoted}"))
}

fn sync_dir(path: &Path) {
    if let Ok(f) = File::open(path) {
        let _ = f.sync_all();
    }
}

fn write_durable_file(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|e| e.to_string())?;
    f.write_all(bytes).map_err(|e| e.to_string())?;
    f.set_permissions(fs::Permissions::from_mode(mode))
        .map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())
}

pub fn prepare_application_runtime_files(
    storage: &ApplicationReleaseStorage,
    runtime_root: &Path,
    input: &ApplicationRuntimeInput,
    environment: &BTreeMap<String, BTreeMap<String, String>>,
) -> Result<String, String> {
    prepare_application_runtime_files_with_options(
        storage,
        runtime_root,
        input,
        environment,
        &Stage2DeriveOptions::default(),
    )
    .map(|r| r.directory)
}

pub fn prepare_application_runtime_files_with_options(
    storage: &ApplicationReleaseStorage,
    runtime_root: &Path,
    input: &ApplicationRuntimeInput,
    environment: &BTreeMap<String, BTreeMap<String, String>>,
    stage2_options: &Stage2DeriveOptions,
) -> Result<PrepareRuntimeFilesReceipt, String> {
    let plan = application_runtime_plan_with_root(input, runtime_root)?;
    let expected_sources: BTreeSet<String> = plan
        .targets
        .iter()
        .map(|t| t.source_target.clone().unwrap_or_else(|| t.name.clone()))
        .collect();
    let provided_sources: BTreeSet<String> = environment.keys().cloned().collect();
    if expected_sources != provided_sources {
        return Err("APPLICATION_RUNTIME_ENVIRONMENT_MISMATCH".to_owned());
    }

    let mut rendered_envs = BTreeMap::new();
    for target in &plan.targets {
        let src = target.source_target.as_deref().unwrap_or(&target.name);
        let map = environment
            .get(src)
            .ok_or_else(|| "APPLICATION_RUNTIME_ENVIRONMENT_MISMATCH".to_owned())?;
        let mut lines = Vec::with_capacity(map.len());
        for (k, v) in map {
            lines.push(render_systemd_env_line(k, v)?);
        }
        let content = if lines.is_empty() {
            "\n".to_owned()
        } else {
            format!("{}\n", lines.join("\n"))
        };
        rendered_envs.insert(target.name.clone(), content);
    }

    let (record, archive) = storage
        .read_archive(&plan.project_ref, &plan.application_id, &plan.release_id)
        .map_err(|e| e.code)?;
    let rec_val = serde_json::to_value(&record).map_err(|e| e.to_string())?;
    let in_val = serde_json::to_value(&input.release).map_err(|e| e.to_string())?;
    if canonical_json(&rec_val) != canonical_json(&in_val) {
        return Err("APPLICATION_RUNTIME_RELEASE_MISMATCH".to_owned());
    }

    // Derive or load cached Stage-2 standalone binaries per unique non-default source target
    let mut derived_artifacts = Vec::new();
    let mut derived_digests = BTreeMap::new();
    let mut derived_sources = BTreeMap::new();
    let mut derived_cache_hits = BTreeMap::new();
    for rel_target in &record.targets {
        let tier = input
            .delivery_tiers
            .get(&rel_target.name)
            .copied()
            .unwrap_or_default();
        if !tier.is_derived_binary() {
            continue;
        }
        let obj = archive
            .objects
            .iter()
            .find(|o| o.name == rel_target.name && o.object_id == rel_target.object_id)
            .ok_or_else(|| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned())?;
        let artifact = derive_or_load_cached_stage2_binary(
            obj,
            &rel_target.name,
            tier,
            &plan.bun_version,
            stage2_options,
        )?;
        derived_digests.insert(rel_target.name.clone(), artifact.binary_sha256.clone());
        derived_sources.insert(rel_target.name.clone(), artifact.source_entrypoint.clone());
        derived_cache_hits.insert(rel_target.name.clone(), artifact.cache_hit);
        derived_artifacts.push(artifact);
    }

    let env_digests: BTreeMap<String, String> = rendered_envs
        .iter()
        .map(|(name, text)| (name.clone(), sha256_hex(text.as_bytes())))
        .collect();
    let receipt_val = if derived_digests.is_empty() {
        json!({
            "environmentDigests": env_digests,
            "plan": plan,
        })
    } else {
        json!({
            "derivedDigests": derived_digests,
            "environmentDigests": env_digests,
            "plan": plan,
        })
    };
    let receipt = canonical_json(&receipt_val);

    fs::create_dir_all(runtime_root).map_err(|e| e.to_string())?;
    let root_stat = fs::symlink_metadata(runtime_root).map_err(|e| e.to_string())?;
    if root_stat.file_type().is_symlink() || !root_stat.is_dir() {
        return Err("Invalid runtime root".to_owned());
    }
    fs::set_permissions(runtime_root, fs::Permissions::from_mode(0o711))
        .map_err(|e| e.to_string())?;
    let real_root = fs::canonicalize(runtime_root).map_err(|e| e.to_string())?;
    let project_dir = real_root.join(&plan.project_ref);
    if let Err(e) = fs::create_dir(&project_dir) {
        if e.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(e.to_string());
        }
    }
    let proj_stat = fs::symlink_metadata(&project_dir).map_err(|e| e.to_string())?;
    if proj_stat.file_type().is_symlink() || !proj_stat.is_dir() {
        return Err("Invalid runtime project directory".to_owned());
    }
    fs::set_permissions(&project_dir, fs::Permissions::from_mode(0o711))
        .map_err(|e| e.to_string())?;

    let destination = project_dir.join(&plan.activation_id);
    let staging = tempfile::Builder::new()
        .prefix(".preparing-")
        .tempdir_in(&project_dir)
        .map_err(|e| e.to_string())?;
    let staging_path = staging.path();

    let mut subdirs = BTreeSet::new();
    let manifest_canon = canonical_json(&archive.manifest);
    write_durable_file(
        &staging_path.join("delivery.manifest.json"),
        manifest_canon.as_bytes(),
        0o444,
    )?;
    for obj in &archive.objects {
        for (rel_path, bytes) in &obj.files {
            let full = staging_path
                .join("objects")
                .join(&obj.object_id)
                .join(rel_path);
            if let Some(mut parent) = full.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                while parent != staging_path {
                    subdirs.insert(parent.to_path_buf());
                    if let Some(p) = parent.parent() {
                        parent = p;
                    } else {
                        break;
                    }
                }
            }
            write_durable_file(&full, bytes, 0o444)?;
        }
    }
    for artifact in &derived_artifacts {
        let derived_full = staging_path
            .join("derived")
            .join(&artifact.object_id)
            .join(&artifact.target);
        if let Some(mut parent) = derived_full.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            while parent != staging_path {
                subdirs.insert(parent.to_path_buf());
                if let Some(p) = parent.parent() {
                    parent = p;
                } else {
                    break;
                }
            }
        }
        write_durable_file(&derived_full, &artifact.binary_bytes, 0o555)?;
    }
    for (name, text) in &rendered_envs {
        write_durable_file(
            &staging_path.join(format!("{name}.env")),
            text.as_bytes(),
            0o600,
        )?;
    }
    write_durable_file(
        &staging_path.join("runtime.json"),
        receipt.as_bytes(),
        0o600,
    )?;

    let _ = read_delivery_executable_archive(&staging_path.join("delivery.manifest.json"))
        .map_err(|e| e.code)?;
    fs::set_permissions(staging_path, fs::Permissions::from_mode(0o711))
        .map_err(|e| e.to_string())?;
    let mut sorted_subdirs: Vec<PathBuf> = subdirs.into_iter().collect();
    sorted_subdirs.sort_by_key(|b| std::cmp::Reverse(b.as_os_str().len()));
    for d in &sorted_subdirs {
        fs::set_permissions(d, fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
        sync_dir(d);
    }
    sync_dir(staging_path);

    if let Err(e) = fs::rename(staging_path, &destination) {
        if !matches!(
            e.kind(),
            std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::DirectoryNotEmpty
        ) && !destination.exists()
        {
            return Err(e.to_string());
        }
    }
    sync_dir(&project_dir);

    let dest_stat = fs::symlink_metadata(&destination).map_err(|e| e.to_string())?;
    let stored_receipt = fs::read_to_string(destination.join("runtime.json")).unwrap_or_default();
    if dest_stat.file_type().is_symlink() || !dest_stat.is_dir() {
        return Err("APPLICATION_RUNTIME_CONFIGURATION_CONFLICT".to_owned());
    }
    let mut effective_derived_digests = derived_digests.clone();
    let mut verify_exact_artifact_len = true;
    if stored_receipt != receipt {
        let stored_val: Value = serde_json::from_str(&stored_receipt)
            .map_err(|_| "APPLICATION_RUNTIME_CONFIGURATION_CONFLICT".to_owned())?;
        if stored_val.get("plan") != receipt_val.get("plan")
            || stored_val.get("environmentDigests") != receipt_val.get("environmentDigests")
        {
            return Err("APPLICATION_RUNTIME_CONFIGURATION_CONFLICT".to_owned());
        }
        if derived_digests.is_empty() {
            if stored_val.get("derivedDigests").is_some() {
                return Err("APPLICATION_RUNTIME_CONFIGURATION_CONFLICT".to_owned());
            }
        } else {
            let Some(stored_digests_obj) =
                stored_val.get("derivedDigests").and_then(Value::as_object)
            else {
                return Err("APPLICATION_RUNTIME_CONFIGURATION_CONFLICT".to_owned());
            };
            let stored_keys: BTreeSet<&str> =
                stored_digests_obj.keys().map(String::as_str).collect();
            let expected_keys: BTreeSet<&str> =
                derived_digests.keys().map(String::as_str).collect();
            if stored_keys != expected_keys {
                return Err("APPLICATION_RUNTIME_CONFIGURATION_CONFLICT".to_owned());
            }
            let mut adopted = BTreeMap::new();
            for (k, v) in stored_digests_obj {
                let Some(hex) = v.as_str() else {
                    return Err("APPLICATION_RUNTIME_CONFIGURATION_CONFLICT".to_owned());
                };
                adopted.insert(k.clone(), hex.to_owned());
            }
            effective_derived_digests = adopted;
            verify_exact_artifact_len = false;
        }
    }
    let existing = read_delivery_executable_archive(&destination.join("delivery.manifest.json"))
        .map_err(|_| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned())?;
    if canonical_json(&existing.manifest) != manifest_canon {
        return Err("APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned());
    }
    let mut traversed = BTreeSet::new();
    for object in &existing.objects {
        for rel_path in object.files.keys() {
            let path = destination
                .join("objects")
                .join(&object.object_id)
                .join(rel_path);
            let meta = fs::symlink_metadata(&path)
                .map_err(|_| "APPLICATION_RUNTIME_UNREADABLE".to_owned())?;
            if meta.file_type().is_symlink() || (meta.permissions().mode() & 0o044) != 0o044 {
                return Err("APPLICATION_RUNTIME_UNREADABLE".to_owned());
            }
            let mut parent = path.parent().map(Path::to_path_buf);
            while let Some(current) = parent {
                if current == project_dir {
                    break;
                }
                if traversed.insert(current.clone()) {
                    let parent_meta = fs::symlink_metadata(&current)
                        .map_err(|_| "APPLICATION_RUNTIME_UNREADABLE".to_owned())?;
                    if parent_meta.file_type().is_symlink()
                        || (parent_meta.permissions().mode() & 0o011) != 0o011
                    {
                        return Err("APPLICATION_RUNTIME_UNREADABLE".to_owned());
                    }
                }
                parent = current.parent().map(Path::to_path_buf);
            }
        }
    }
    for artifact in &derived_artifacts {
        let expected_sha = effective_derived_digests
            .get(&artifact.target)
            .ok_or_else(|| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned())?;
        let path = destination
            .join("derived")
            .join(&artifact.object_id)
            .join(&artifact.target);
        let meta = fs::symlink_metadata(&path)
            .map_err(|_| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned())?;
        if meta.file_type().is_symlink()
            || !meta.is_file()
            || (meta.permissions().mode() & 0o777) != 0o555
            || (verify_exact_artifact_len && meta.len() != artifact.bytes_len)
        {
            return Err("APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned());
        }
        let read_bytes =
            fs::read(&path).map_err(|_| "APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned())?;
        if sha256_hex(&read_bytes) != *expected_sha {
            return Err("APPLICATION_RUNTIME_ARTIFACT_MISMATCH".to_owned());
        }
        let mut parent = path.parent().map(Path::to_path_buf);
        while let Some(current) = parent {
            if current == project_dir {
                break;
            }
            if traversed.insert(current.clone()) {
                let parent_meta = fs::symlink_metadata(&current)
                    .map_err(|_| "APPLICATION_RUNTIME_UNREADABLE".to_owned())?;
                if parent_meta.file_type().is_symlink()
                    || (parent_meta.permissions().mode() & 0o011) != 0o011
                {
                    return Err("APPLICATION_RUNTIME_UNREADABLE".to_owned());
                }
            }
            parent = current.parent().map(Path::to_path_buf);
        }
    }
    for (name, text) in &rendered_envs {
        let path = destination.join(format!("{name}.env"));
        let meta = fs::symlink_metadata(&path)
            .map_err(|_| "APPLICATION_RUNTIME_ENVIRONMENT_MISMATCH".to_owned())?;
        if meta.file_type().is_symlink()
            || !meta.is_file()
            || (meta.permissions().mode() & 0o777) != 0o600
            || fs::read_to_string(&path)
                .map_err(|_| "APPLICATION_RUNTIME_ENVIRONMENT_MISMATCH".to_owned())?
                != *text
        {
            return Err("APPLICATION_RUNTIME_ENVIRONMENT_MISMATCH".to_owned());
        }
    }
    Ok(PrepareRuntimeFilesReceipt {
        directory: destination.to_string_lossy().into_owned(),
        derived_digests: effective_derived_digests,
        derived_sources,
        derived_cache_hits,
    })
}

fn parse_systemd_microseconds(raw: Option<&str>) -> Option<u64> {
    let text = raw?.trim();
    if text.is_empty() || text == "infinity" {
        return None;
    }
    let mut total = 0.0f64;
    for part in text.split_whitespace() {
        let split_at = part
            .find(|c: char| !c.is_ascii_digit() && c != '.')
            .unwrap_or(part.len());
        let num: f64 = part[..split_at].parse().ok()?;
        let unit = &part[split_at..];
        let mult = match unit {
            "" | "us" | "usec" => 1.0,
            "ms" | "msec" => 1_000.0,
            "s" | "sec" | "seconds" => 1_000_000.0,
            "m" | "min" | "minutes" => 60_000_000.0,
            "h" | "hr" | "hours" => 3_600_000_000.0,
            _ => return None,
        };
        total += num * mult;
    }
    Some(total.round() as u64)
}

fn verify_cgroup_limits(target: &ApplicationRuntimeTarget, control_group: &str) -> bool {
    let Some(ref res) = target.resources else {
        return true;
    };
    if !control_group.starts_with('/')
        || control_group.split('/').any(|p| p == "." || p == "..")
        || !control_group.ends_with(&format!("/{}", target.unit))
    {
        return false;
    }
    let root = format!("/sys/fs/cgroup{control_group}");
    let (Ok(cpu), Ok(mem), Ok(swap)) = (
        fs::read_to_string(format!("{root}/cpu.max")),
        fs::read_to_string(format!("{root}/memory.max")),
        fs::read_to_string(format!("{root}/memory.swap.max")),
    ) else {
        return false;
    };
    let mut cpu_parts = cpu.split_whitespace();
    let (Some(q_str), Some(p_str)) = (cpu_parts.next(), cpu_parts.next()) else {
        return false;
    };
    let (Ok(quota), Ok(period)) = (q_str.parse::<f64>(), p_str.parse::<f64>()) else {
        return false;
    };
    period > 0.0
        && ((quota / period) - res.cpu_limit).abs() < 0.00001
        && mem.trim() == (res.memory_limit_mib * 1024 * 1024).to_string()
        && swap.trim() == "0"
}

fn parse_systemctl_observation(
    target: &ApplicationRuntimeTarget,
    stdout: &str,
) -> Result<(ApplicationProcessObservation, Option<String>), String> {
    let mut props = BTreeMap::new();
    for line in stdout.trim().lines() {
        let Some(idx) = line.find('=') else {
            return Err("Invalid application process observation".to_owned());
        };
        if idx == 0 {
            return Err("Invalid application process observation".to_owned());
        }
        let k = &line[..idx];
        let v = &line[idx + 1..];
        if props.insert(k.to_owned(), v.to_owned()).is_some() {
            return Err("Invalid application process observation".to_owned());
        }
    }
    for req in [
        "LoadState",
        "ActiveState",
        "SubState",
        "MainPID",
        "InvocationID",
        "Result",
    ] {
        if !props.contains_key(req) {
            return Err("Incomplete application process observation".to_owned());
        }
    }
    let pid_str = &props["MainPID"];
    let main_pid: u64 = pid_str
        .parse()
        .map_err(|_| "Invalid application process identity".to_owned())?;
    let inv = &props["InvocationID"];
    if !inv.is_empty()
        && (inv.len() != 32
            || !inv
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    {
        return Err("Invalid application process identity".to_owned());
    }
    let load_state = props["LoadState"].clone();
    let active_state = props["ActiveState"].clone();
    let sub_state = props["SubState"].clone();
    let result = props["Result"].clone();
    let process_running = load_state == "loaded"
        && active_state == "active"
        && sub_state == "running"
        && main_pid > 0;

    let resources_verified = match target.resources {
        None => Some(true),
        Some(ref res) => {
            let expected_us = (res.cpu_limit * 1_000_000.0).round() as u64;
            let expected_mem = (res.memory_limit_mib * 1024 * 1024).to_string();
            let props_ok =
                parse_systemd_microseconds(props.get("CPUQuotaPerSecUSec").map(String::as_str))
                    == Some(expected_us)
                    && props.get("MemoryMax").map(String::as_str) == Some(expected_mem.as_str())
                    && props.get("MemorySwapMax").map(String::as_str) == Some("0")
                    && props.get("CPUAccounting").map(String::as_str) == Some("yes")
                    && props.get("MemoryAccounting").map(String::as_str) == Some("yes")
                    && props.get("KillMode").map(String::as_str) == Some("control-group");
            Some(props_ok)
        }
    };
    let cg = props.get("ControlGroup").cloned();
    Ok((
        ApplicationProcessObservation {
            target: target.name.clone(),
            unit: target.unit.clone(),
            load_state,
            active_state,
            sub_state,
            main_pid,
            invocation_id: if inv.is_empty() {
                None
            } else {
                Some(inv.clone())
            },
            result,
            process_running,
            resources_verified,
        },
        cg,
    ))
}

async fn run_systemctl(args: &[String]) -> Result<(i32, String), String> {
    let out = tokio::time::timeout(
        Duration::from_secs(30),
        tokio::process::Command::new("systemctl")
            .args(args)
            .output(),
    )
    .await
    .map_err(|_| "systemctl timed out".to_owned())?
    .map_err(|e| e.to_string())?;
    let code = out.status.code().unwrap_or(1);
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    Ok((code, stdout))
}

pub async fn install_application_systemd_units(
    input: &ApplicationRuntimeInput,
) -> Result<ApplicationRuntimePlan, String> {
    let plan = application_runtime_plan(input)?;
    for target in &plan.targets {
        install_managed_systemd_unit(&target.unit, &target.unit_content).await?;
    }
    Ok(plan)
}

pub async fn inspect_application_systemd_units(
    input: &ApplicationRuntimeInput,
) -> Result<Vec<ApplicationProcessObservation>, String> {
    let plan = application_runtime_plan(input)?;
    let mut out = Vec::with_capacity(plan.targets.len());
    for target in &plan.targets {
        let props = if target.resources.is_some() {
            "--property=LoadState,ActiveState,SubState,MainPID,InvocationID,Result,CPUQuotaPerSecUSec,MemoryMax,MemorySwapMax,CPUAccounting,MemoryAccounting,KillMode,ControlGroup"
        } else {
            "--property=LoadState,ActiveState,SubState,MainPID,InvocationID,Result"
        };
        let args = vec![
            "show".to_owned(),
            target.unit.clone(),
            props.to_owned(),
            "--all".to_owned(),
            "--no-pager".to_owned(),
        ];
        let (code, stdout) = run_systemctl(&args).await?;
        if code != 0 {
            return Err("APPLICATION_RUNTIME_OBSERVATION_FAILED".to_owned());
        }
        let (mut obs, cg) = parse_systemctl_observation(target, &stdout)?;
        if target.resources.is_some() && obs.resources_verified == Some(true) {
            obs.resources_verified = Some(
                cg.as_deref()
                    .is_some_and(|group| verify_cgroup_limits(target, group)),
            );
        }
        out.push(obs);
    }
    Ok(out)
}

pub async fn start_application_systemd_units(
    input: &ApplicationRuntimeInput,
) -> Result<Vec<ApplicationProcessObservation>, String> {
    let plan = application_runtime_plan(input)?;
    let mut args = vec!["start".to_owned()];
    args.extend(plan.targets.iter().map(|t| t.unit.clone()));
    let (code, _) = run_systemctl(&args).await?;
    if code != 0 {
        return Err("APPLICATION_RUNTIME_START_FAILED".to_owned());
    }
    inspect_application_systemd_units(input).await
}

pub async fn require_stopped_application_systemd_units(
    input: &ApplicationRuntimeInput,
) -> Result<Vec<ApplicationProcessObservation>, String> {
    let states = inspect_application_systemd_units(input).await?;
    if states
        .iter()
        .any(|s| s.main_pid != 0 || !matches!(s.active_state.as_str(), "inactive" | "failed"))
    {
        return Err("APPLICATION_RUNTIME_STOP_UNCONFIRMED".to_owned());
    }
    Ok(states)
}

pub async fn stop_application_systemd_units(
    input: &ApplicationRuntimeInput,
) -> Result<Vec<ApplicationProcessObservation>, String> {
    let plan = application_runtime_plan(input)?;
    let mut args = vec!["stop".to_owned()];
    args.extend(plan.targets.iter().map(|t| t.unit.clone()));
    let (code, _) = run_systemctl(&args).await?;
    if code != 0 {
        return Err("APPLICATION_RUNTIME_STOP_FAILED".to_owned());
    }
    require_stopped_application_systemd_units(input).await
}

async fn probe_http_target(port: u16) -> Result<Option<Value>, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(2000))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let url = format!(
        "{}://127.0.0.1:{port}{APPLICATION_RUNTIME_PROBE_PATH}",
        "http"
    );
    let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if resp.status().as_u16() != 200 {
        return Ok(None);
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > 8192 {
        return Err("Readiness output exceeded limit".to_owned());
    }
    let val: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    Ok(Some(val))
}

async fn probe_worker_journal(unit: &str, invocation_id: &str) -> Result<String, String> {
    let out = tokio::time::timeout(
        Duration::from_millis(3000),
        tokio::process::Command::new("journalctl")
            .args([
                "--no-pager",
                "--output=json",
                "--output-fields=MESSAGE,_PID,_SYSTEMD_INVOCATION_ID",
                "--lines=16",
                "--grep=delivery-worker-(started|health)",
                &format!("_SYSTEMD_UNIT={unit}"),
                &format!("_SYSTEMD_INVOCATION_ID={invocation_id}"),
            ])
            .output(),
    )
    .await
    .map_err(|_| "Worker readiness journal timed out".to_owned())?
    .map_err(|e| e.to_string())?;
    if !out.status.success() || out.stdout.len() > 65_536 {
        return Err("Worker readiness journal unavailable".to_owned());
    }
    String::from_utf8(out.stdout).map_err(|e| e.to_string())
}

fn check_worker_journal_ready(
    output: &str,
    state: &ApplicationProcessObservation,
    expected_identity_canon: &str,
    grouped: bool,
) -> bool {
    let now_ms = jiff::Timestamp::now().as_millisecond();
    let pid_str = state.main_pid.to_string();
    let inv_str = state.invocation_id.as_deref().unwrap_or("");
    let mut latest: Option<(i64, bool)> = None;

    for line in output.lines() {
        if line.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if entry.get("_PID").and_then(Value::as_str) != Some(pid_str.as_str())
            || entry.get("_SYSTEMD_INVOCATION_ID").and_then(Value::as_str) != Some(inv_str)
        {
            continue;
        }
        let Some(msg_str) = entry.get("MESSAGE").and_then(Value::as_str) else {
            continue;
        };
        let Ok(msg) = serde_json::from_str::<Value>(msg_str) else {
            continue;
        };
        let Some(id_val) = msg.get("identity") else {
            continue;
        };
        if canonical_json(id_val) != expected_identity_canon {
            continue;
        }
        let ev = msg.get("event").and_then(Value::as_str).unwrap_or("");
        if !grouped && ev == "delivery-worker-started" {
            return true;
        }
        if grouped && ev == "delivery-worker-health" {
            if let (Some(obs_str), Some(rdy)) = (
                msg.get("observedAt").and_then(Value::as_str),
                msg.get("ready").and_then(Value::as_bool),
            ) {
                if let Ok(ts) = obs_str.parse::<jiff::Timestamp>() {
                    let at = ts.as_millisecond();
                    if latest.is_none_or(|(prev_at, _)| at >= prev_at) {
                        latest = Some((at, rdy));
                    }
                }
            }
        }
    }
    latest.is_some_and(|(at, rdy)| {
        let age = now_ms - at;
        rdy && (-1_000..=15_000).contains(&age)
    })
}

pub async fn inspect_application_readiness(
    input: &ApplicationRuntimeInput,
) -> Result<ApplicationReadinessReport, String> {
    let plan = application_runtime_plan(input)?;
    let mut report = ApplicationReadinessReport {
        project_ref: plan.project_ref.clone(),
        application_id: plan.application_id.clone(),
        environment_id: plan.environment_id.clone(),
        release_id: plan.release_id.clone(),
        activation_id: plan.activation_id.clone(),
        ready: false,
        targets: plan
            .targets
            .iter()
            .map(|t| ApplicationReadinessTarget {
                target: t.name.clone(),
                kind: t.kind.clone(),
                unit: t.unit.clone(),
                pid: 0,
                invocation_id: None,
                ready: false,
                code: "SUPERVISOR_UNAVAILABLE".to_owned(),
            })
            .collect(),
    };

    let Ok(before_list) = inspect_application_systemd_units(input).await else {
        return Ok(report);
    };
    let before: BTreeMap<String, ApplicationProcessObservation> = before_list
        .into_iter()
        .map(|s| (s.target.clone(), s))
        .collect();

    for (idx, target) in plan.targets.iter().enumerate() {
        let Some(state) = before.get(&target.name) else {
            continue;
        };
        let res = &mut report.targets[idx];
        res.pid = state.main_pid;
        res.invocation_id = state.invocation_id.clone();
        if !state.process_running || state.main_pid < 1 || state.invocation_id.is_none() {
            res.code = "PROCESS_NOT_RUNNING".to_owned();
            continue;
        }
        if target.resources.is_some() && state.resources_verified != Some(true) {
            res.code = if target.kind == "http" {
                "HTTP_NOT_READY".to_owned()
            } else {
                "WORKER_NOT_READY".to_owned()
            };
            continue;
        }
        let expected_id = json!({
            "activation_id": plan.activation_id,
            "application_id": plan.application_id,
            "environment_id": plan.environment_id,
            "kind": target.kind,
            "object_id": target.object_id,
            "pid": state.main_pid,
            "project_ref": plan.project_ref,
            "release_id": plan.release_id,
            "schema": "supacloud.application-runtime.v1",
            "target": target.name,
        });
        let expected_canon = canonical_json(&expected_id);

        if target.kind == "http" {
            match probe_http_target(target.port.unwrap_or(0)).await {
                Ok(Some(val)) => {
                    if val.get("ready").and_then(Value::as_bool) != Some(true) {
                        res.code = "HTTP_NOT_READY".to_owned();
                    } else if val
                        .get("identity")
                        .is_none_or(|id| canonical_json(id) != expected_canon)
                    {
                        res.code = "IDENTITY_MISMATCH".to_owned();
                    } else {
                        res.ready = true;
                        res.code = "READY".to_owned();
                    }
                }
                Ok(None) => res.code = "HTTP_NOT_READY".to_owned(),
                Err(_) => res.code = "PROBE_UNAVAILABLE".to_owned(),
            }
        } else {
            let inv = state.invocation_id.as_deref().unwrap_or("");
            match probe_worker_journal(&target.unit, inv).await {
                Ok(journal_out) => {
                    if check_worker_journal_ready(
                        &journal_out,
                        state,
                        &expected_canon,
                        target.execution.is_some(),
                    ) {
                        res.ready = true;
                        res.code = "READY".to_owned();
                    } else {
                        res.code = "WORKER_NOT_READY".to_owned();
                    }
                }
                Err(_) => res.code = "PROBE_UNAVAILABLE".to_owned(),
            }
        }
    }

    match inspect_application_systemd_units(input).await {
        Ok(after_list) => {
            let after: BTreeMap<String, ApplicationProcessObservation> = after_list
                .into_iter()
                .map(|s| (s.target.clone(), s))
                .collect();
            for (idx, target) in plan.targets.iter().enumerate() {
                let res = &mut report.targets[idx];
                let (Some(prev), Some(cur)) = (before.get(&target.name), after.get(&target.name))
                else {
                    res.ready = false;
                    res.code = "PROCESS_CHANGED".to_owned();
                    continue;
                };
                if !cur.process_running
                    || cur.main_pid != prev.main_pid
                    || cur.invocation_id != prev.invocation_id
                    || (target.resources.is_some()
                        && prev.resources_verified == Some(true)
                        && cur.resources_verified != Some(true))
                {
                    res.ready = false;
                    res.code = "PROCESS_CHANGED".to_owned();
                }
            }
        }
        Err(_) => {
            for res in &mut report.targets {
                res.ready = false;
                res.code = "SUPERVISOR_UNAVAILABLE".to_owned();
            }
        }
    }

    report.ready = report.targets.iter().all(|t| t.ready);
    Ok(report)
}

pub async fn require_application_ready(
    input: &ApplicationRuntimeInput,
    wait_ms: u64,
) -> Result<ApplicationReadinessReport, ApplicationReadinessReport> {
    let deadline = Instant::now() + Duration::from_millis(wait_ms.min(300_000));
    loop {
        let report = inspect_application_readiness(input)
            .await
            .unwrap_or_else(|_| ApplicationReadinessReport {
                project_ref: input.release.project_ref.clone(),
                application_id: input.release.application_id.clone(),
                environment_id: input.environment_id.clone(),
                release_id: input.release.release_id.clone(),
                activation_id: input.activation_id.clone(),
                ready: false,
                targets: Vec::new(),
            });
        if report.ready {
            return Ok(report);
        }
        let now = Instant::now();
        if now >= deadline {
            return Err(report);
        }
        let sleep_dur = (deadline - now).min(Duration::from_millis(250));
        tokio::time::sleep(sleep_dur).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application_release::delivery_object_digest;
    use tempfile::TempDir;

    fn import_runtime_fixture(store_dir: &Path) -> ApplicationReleaseRecord {
        let upload_dir = store_dir.join(".fixture-upload");
        let api_target = json!({
            "compute": { "cpuLimit": 0.5, "memoryLimitMiB": 256 },
            "externalTokens": [],
            "isolation": "process",
            "jobs": [],
            "kind": "api",
            "modules": [{ "importedBy": [], "name": "api", "reason": "owner" }],
            "name": "api",
            "requirements": { "capabilities": [], "durableQueue": false, "processIsolation": true },
            "roots": ["api"],
            "routes": [],
            "runtimeStatus": "declared-compatible",
        });
        let idx_js = "export const ok = 1;\n";
        let idx_aot_ts = "export const ok: number = 1;\n";
        let trust_json = r#"{"summary":{"aotFallbackCount":0},"aotFallbacks":[]}"#;
        let app_manifest = r#"{"executionPlan":{"host":{"adapter":"bun-native"}}}"#;
        let target_json = canonical_json(&json!({
            "deploymentReady": false,
            "entryKind": "bun-http-application",
            "target": api_target,
        }));
        let app_ts = "export function createCompiledModules() { return []; }\nexport async function initializeApplication() {}\n";
        let files = json!([
            {
                "bytes": app_manifest.len(),
                "path": "bundle/app.manifest.json",
                "sha256": sha256_hex(app_manifest.as_bytes()),
            },
            {
                "bytes": idx_js.len(),
                "path": "bundle/index.js",
                "sha256": sha256_hex(idx_js.as_bytes()),
            },
            {
                "bytes": idx_aot_ts.len(),
                "path": "bundle/index.aot.ts",
                "sha256": sha256_hex(idx_aot_ts.as_bytes()),
            },
            {
                "bytes": target_json.len(),
                "path": "bundle/target.json",
                "sha256": sha256_hex(target_json.as_bytes()),
            },
            {
                "bytes": trust_json.len(),
                "path": "bundle/trust-axioms.manifest.json",
                "sha256": sha256_hex(trust_json.as_bytes()),
            },
            {
                "bytes": app_ts.len(),
                "path": "generated/application.ts",
                "sha256": sha256_hex(app_ts.as_bytes()),
            },
        ]);
        let input_digest = sha256_hex(b"idempotent-retry");
        let object_id = delivery_object_digest(&input_digest, "bun-http-application", &files);
        let obj_root = upload_dir.join("objects").join(&object_id);
        let obj_bundle = obj_root.join("bundle");
        let obj_generated = obj_root.join("generated");
        fs::create_dir_all(&obj_bundle).expect("mkdir bundle");
        fs::create_dir_all(&obj_generated).expect("mkdir generated");
        fs::write(obj_bundle.join("app.manifest.json"), app_manifest).expect("write app manifest");
        fs::write(obj_bundle.join("index.js"), idx_js).expect("write index.js");
        fs::write(obj_bundle.join("index.aot.ts"), idx_aot_ts).expect("write index.aot.ts");
        fs::write(obj_bundle.join("target.json"), &target_json).expect("write target.json");
        fs::write(obj_bundle.join("trust-axioms.manifest.json"), trust_json).expect("write trust");
        fs::write(obj_generated.join("application.ts"), app_ts).expect("write application.ts");

        let manifest = json!({
            "deploymentReady": false,
            "jobs": [],
            "objects": [{
                "entryKind": "bun-http-application",
                "entrypoint": "bundle/index.js",
                "files": files,
                "inputDigest": input_digest,
                "name": "api",
                "objectId": object_id,
                "runtimeImports": [],
            }],
            "plan": {
                "deploymentReady": false,
                "digestScope": "topology-only",
                "policyVersion": "module-workload-v1",
                "schemaVersion": 1,
                "targets": [api_target],
                "topologyDigest": sha256_hex(b"idempotent-retry-topo"),
            },
            "producer": "@supacloud/compiler/delivery-build-v1",
            "routes": [],
            "schemaVersion": 1,
        });
        let manifest_path = upload_dir.join("delivery.manifest.json");
        fs::write(&manifest_path, canonical_json(&manifest)).expect("write manifest");
        let expected = BTreeMap::from([("api".to_owned(), object_id)]);
        ApplicationReleaseStorage::new(store_dir)
            .import_release("demo", "retryapp", &manifest_path, &expected)
            .expect("import fixture")
    }

    #[test]
    fn prepare_runtime_accepts_idempotent_retry_with_recompiled_derived_bytes_and_rejects_conflicts(
    ) {
        let tmp = TempDir::new().expect("tempdir");
        let store_dir = tmp.path().join("store");
        let runtime_root = tmp.path().join("runtime");
        let cache_root = tmp.path().join("cache");
        let fake_bun = tmp.path().join("fake-bun");
        let nonce_file = tmp.path().join("nonce");
        fs::write(&nonce_file, "build-1").expect("write nonce");
        fs::write(
            &fake_bun,
            format!(
                r##"#!/bin/sh
set -eu
if [ "${{1:-}}" = "--revision" ]; then
  echo "1.5.0+9749a871a"
  exit 0
fi
outfile=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--outfile" ]; then outfile="$arg"; fi
  prev="$arg"
done
printf "#!/bin/sh\necho %s\n" "$(cat '{}')" > "$outfile"
chmod 755 "$outfile"
"##,
                nonce_file.display()
            ),
        )
        .expect("write fake bun");
        fs::set_permissions(&fake_bun, fs::Permissions::from_mode(0o755)).expect("chmod");

        let release = import_runtime_fixture(&store_dir);
        let storage = ApplicationReleaseStorage::new(&store_dir);
        let input = ApplicationRuntimeInput {
            release,
            activation_id: "51234567-89ab-4def-8123-456789abcdef".to_owned(),
            environment_id: "production".to_owned(),
            bun_version: Some("1.5.0".to_owned()),
            ports: BTreeMap::from([("api".to_owned(), 31210)]),
            delivery_tiers: BTreeMap::from([(
                "api".to_owned(),
                ApplicationDeliveryTier::NativeAot,
            )]),
        };
        let env_map = BTreeMap::from([(
            "api".to_owned(),
            BTreeMap::from([("APP_ENV".to_owned(), "prod".to_owned())]),
        )]);
        let opts = Stage2DeriveOptions {
            derived_cache_root: cache_root.clone(),
            bun_executable_override: Some(fake_bun),
            ..Stage2DeriveOptions::default()
        };

        let first = prepare_application_runtime_files_with_options(
            &storage,
            &runtime_root,
            &input,
            &env_map,
            &opts,
        )
        .expect("first prepare");
        let first_sha = first.derived_digests.get("api").expect("first sha").clone();

        // Simulate cache miss producing non-byte-identical derived binary on idempotent retry
        fs::remove_dir_all(&cache_root).expect("clear cache");
        fs::write(&nonce_file, "build-2-different-bytes").expect("update nonce");
        let second = prepare_application_runtime_files_with_options(
            &storage,
            &runtime_root,
            &input,
            &env_map,
            &opts,
        )
        .expect("idempotent retry succeeds");
        assert_eq!(second.derived_digests.get("api"), Some(&first_sha));

        // Conflicting environment must still fail with APPLICATION_RUNTIME_CONFIGURATION_CONFLICT
        let bad_env = BTreeMap::from([(
            "api".to_owned(),
            BTreeMap::from([("APP_ENV".to_owned(), "staging".to_owned())]),
        )]);
        assert_eq!(
            prepare_application_runtime_files_with_options(
                &storage,
                &runtime_root,
                &input,
                &bad_env,
                &opts,
            )
            .unwrap_err(),
            "APPLICATION_RUNTIME_CONFIGURATION_CONFLICT"
        );

        // Tampered binary on disk must still fail verification
        let bin_path = PathBuf::from(&first.directory)
            .join("derived")
            .join(&input.release.targets[0].object_id)
            .join("api");
        fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o755)).expect("unlock");
        fs::write(&bin_path, b"tampered").expect("tamper");
        fs::set_permissions(&bin_path, fs::Permissions::from_mode(0o555)).expect("relock");
        assert_eq!(
            prepare_application_runtime_files_with_options(
                &storage,
                &runtime_root,
                &input,
                &env_map,
                &opts,
            )
            .unwrap_err(),
            "APPLICATION_RUNTIME_ARTIFACT_MISMATCH"
        );
    }
}
