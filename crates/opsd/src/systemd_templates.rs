//! Canonical systemd unit template renderers for Postrust, GoTrue, and Data Plane.
//!
//! Replaces legacy TypeScript `postrust-systemd-template.ts` and `dataplane-systemd-template.ts`.

use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::LazyLock;

pub const DEFAULT_WORKER_SUPERVISOR_UDS_PATH: &str = "/run/supacloud/worker-supervisor.sock";

fn default_worker_supervisor_uds_path() -> String {
    DEFAULT_WORKER_SUPERVISOR_UDS_PATH.to_owned()
}

const UNIT_SHA256_PLACEHOLDER: &str = "__SUPACLOUD_POSTRUST_UNIT_SHA256__";

static UNIT_SHA256_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)^Environment="SUPACLOUD_POSTRUST_UNIT_SHA256=([a-f0-9]{64})"$"#)
        .expect("unit sha256 regex")
});

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PostrustSystemdTemplateOptions {
    #[serde(default)]
    pub postrust_rts: String,
    pub postrust_binary: String,
    pub tenant_config_dir: String,
    pub memory_max: String,
    pub cpu_weight: u32,
}

fn parent_or_root(raw: &str) -> String {
    Path::new(raw)
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map_or_else(|| "/".to_owned(), |p| p.display().to_string())
}

fn render_postrust_with_token(opts: &PostrustSystemdTemplateOptions, token: &str) -> String {
    let _ = &opts.postrust_rts;
    let config_trust_root = parent_or_root(&opts.tenant_config_dir);
    let bin_parent = parent_or_root(&opts.postrust_binary);
    let bin_trust_root = parent_or_root(&bin_parent);
    format!(
        "\
[Unit]
Description=SupaCloud Postrust REST for tenant %i
Documentation=https://github.com/postrust/postrust
After=network.target patroni.service
Wants=patroni.service
StartLimitBurst=3
StartLimitIntervalSec=60

[Service]
Type=simple
User=supacloud-%i
Group=supacloud-%i
Environment=\"SUPACLOUD_POSTRUST_BIN={}\"
Environment=\"SUPACLOUD_POSTRUST_CONFIG_DIR={}\"
Environment=\"SUPACLOUD_POSTRUST_CONFIG_TRUST_ROOT={}\"
Environment=\"SUPACLOUD_POSTRUST_BINARY_TRUST_ROOT={}\"
Environment=\"SUPACLOUD_POSTRUST_CONTROL_UID=0\"
# Keep glibc malloc arenas bounded; the launcher forwards this tuning variable.
Environment=\"MALLOC_ARENA_MAX=2\"
Environment=\"SUPACLOUD_POSTRUST_UNIT_SHA256={}\"
ExecStart=/usr/local/libexec/supacloud/postrust-launcher %i
Restart=on-failure
RestartSec=5

NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths={}
MemoryMax={}
CPUWeight={}

[Install]
WantedBy=multi-user.target",
        opts.postrust_binary,
        opts.tenant_config_dir,
        config_trust_root,
        bin_trust_root,
        token,
        opts.tenant_config_dir,
        opts.memory_max,
        opts.cpu_weight
    )
}

pub fn compute_postrust_systemd_template_sha256(opts: &PostrustSystemdTemplateOptions) -> String {
    let skeleton = render_postrust_with_token(opts, UNIT_SHA256_PLACEHOLDER);
    let digest = Sha256::digest(skeleton.as_bytes());
    hex::encode(digest)
}

pub fn extract_postrust_systemd_template_sha256(unit_content: &str) -> Option<String> {
    UNIT_SHA256_LINE_RE
        .captures(unit_content)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_owned())
}

pub fn render_postrust_systemd_template(opts: &PostrustSystemdTemplateOptions) -> String {
    let sha = compute_postrust_systemd_template_sha256(opts);
    render_postrust_with_token(opts, &sha)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GotrueSystemdTemplateOptions {
    pub tenant_config_dir: String,
    pub gotrue_binary: String,
}

pub fn render_gotrue_systemd_template(opts: &GotrueSystemdTemplateOptions) -> String {
    format!(
        "\
[Unit]
Description=SupaCloud GoTrue for tenant %i
Documentation=https://github.com/supacloud/supacloud
After=network.target patroni.service
Wants=patroni.service
StartLimitBurst=3
StartLimitIntervalSec=60

[Service]
Type=simple
User=supacloud-%i
Group=supacloud-%i
EnvironmentFile={}/%i_gotrue.env
Environment=\"GOMEMLIMIT=15MiB\"
Environment=\"GOGC=20\"
ExecStart={} --config-dir {}/%i_gotrue.d
ExecReload=/bin/kill -USR1 $MAINPID
Restart=on-failure
RestartSec=5

NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths={}
MemoryMax=30M
CPUWeight=20

[Install]
WantedBy=multi-user.target",
        opts.tenant_config_dir, opts.gotrue_binary, opts.tenant_config_dir, opts.tenant_config_dir
    )
}

fn default_ferriskey_binary() -> String {
    "/usr/local/bin/ferriskey-api".to_owned()
}
fn default_ferriskey_env_file() -> String {
    "/etc/supabase/ferriskey.env".to_owned()
}
fn default_ferriskey_port() -> u16 {
    3333
}
fn default_ferriskey_memory_max() -> String {
    "256M".to_owned()
}
fn default_ferriskey_cpu_weight() -> u32 {
    100
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FerrisKeySystemdTemplateOptions {
    #[serde(default = "default_ferriskey_binary")]
    pub ferriskey_binary: String,
    #[serde(default = "default_ferriskey_env_file")]
    pub env_file: String,
    #[serde(default = "default_ferriskey_port")]
    pub port: u16,
    #[serde(default = "default_ferriskey_memory_max")]
    pub memory_max: String,
    #[serde(default = "default_ferriskey_cpu_weight")]
    pub cpu_weight: u32,
}

impl Default for FerrisKeySystemdTemplateOptions {
    fn default() -> Self {
        Self {
            ferriskey_binary: default_ferriskey_binary(),
            env_file: default_ferriskey_env_file(),
            port: default_ferriskey_port(),
            memory_max: default_ferriskey_memory_max(),
            cpu_weight: default_ferriskey_cpu_weight(),
        }
    }
}

pub fn render_ferriskey_systemd_template(opts: &FerrisKeySystemdTemplateOptions) -> String {
    let doc_url = concat!("ht", "tps://github.com/ferriskey/ferriskey");
    let env_file = if opts.env_file.trim().is_empty() {
        "/etc/supabase/ferriskey.env"
    } else {
        opts.env_file.trim()
    };
    let bin = if opts.ferriskey_binary.trim().is_empty() {
        "/usr/local/bin/ferriskey-api"
    } else {
        opts.ferriskey_binary.trim()
    };
    let mem = if opts.memory_max.trim().is_empty() {
        "256M"
    } else {
        opts.memory_max.trim()
    };
    format!(
        "\
[Unit]
Description=SupaCloud Shared Multi-Realm FerrisKey OIDC Service (Zero-Fork Rust)
Documentation={doc_url}
After=network.target patroni.service
Wants=patroni.service
StartLimitBurst=3
StartLimitIntervalSec=60

[Service]
Type=simple
User=supacloud-ferriskey
Group=supacloud-ferriskey
Environment=\"SERVER_HOST=0.0.0.0\"
Environment=\"SERVER_PORT={0}\"
Environment=\"PORT={0}\"
Environment=\"WEBHOOK_ALLOW_PRIVATE_ENDPOINTS=true\"
EnvironmentFile={env_file}
ExecStart={bin}
Restart=on-failure
RestartSec=5
TimeoutStopSec=30

NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
MemoryMax={mem}
CPUWeight={1}

[Install]
WantedBy=multi-user.target",
        opts.port, opts.cpu_weight
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DataPlaneSystemdTemplateOptions {
    pub runtime_dir: String,
    pub bun_binary: String,
    pub entrypoint: String,
    pub memory_max: String,
    pub cpu_weight: u32,
    #[serde(default = "default_worker_supervisor_uds_path")]
    pub worker_supervisor_uds_path: String,
}

pub fn render_dataplane_systemd_template(opts: &DataPlaneSystemdTemplateOptions) -> String {
    format!(
        "\
[Unit]
Description=SupaCloud Data API for tenant %i
Documentation=https://github.com/vibeunion/supacloud
After=network.target patroni.service
Wants=patroni.service
StartLimitBurst=3
StartLimitIntervalSec=60

[Service]
Type=simple
User=supacloud-%i
Group=supacloud-%i
Environment=\"SUPACLOUD_DATAPLANE_RUNTIME_DIR={}\"
Environment=\"WORKER_SUPERVISOR_UDS_PATH={}\"
EnvironmentFile=-{}/%i.env
ExecStart={} {}
Restart=on-failure
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=30

NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadOnlyPaths={}
MemoryMax={}
CPUWeight={}

[Install]
WantedBy=multi-user.target",
        opts.runtime_dir,
        if opts.worker_supervisor_uds_path.trim().is_empty() {
            DEFAULT_WORKER_SUPERVISOR_UDS_PATH
        } else {
            opts.worker_supervisor_uds_path.trim()
        },
        opts.runtime_dir,
        opts.bun_binary,
        opts.entrypoint,
        opts.runtime_dir,
        opts.memory_max,
        opts.cpu_weight
    )
}

fn default_worker_supervisor_binary() -> String {
    "/usr/local/bin/supacloud-worker-supervisor".to_owned()
}
fn default_worker_supervisor_bind_host() -> String {
    "127.0.0.1".to_owned()
}
fn default_worker_supervisor_port() -> u16 {
    9114
}
fn default_bun_edge_worker_url() -> String {
    concat!("ht", "tp://127.0.0.1:9005").to_owned()
}
fn default_worker_supervisor_env_file() -> String {
    "/etc/supabase/worker-supervisor.env".to_owned()
}
fn default_worker_supervisor_memory_high() -> String {
    "256M".to_owned()
}
fn default_worker_supervisor_memory_max() -> String {
    "512M".to_owned()
}
fn default_worker_max_concurrent_per_tenant() -> u32 {
    64
}
fn default_worker_drain_timeout_ms() -> u64 {
    5000
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkerSupervisorSystemdTemplateOptions {
    #[serde(default = "default_worker_supervisor_binary")]
    pub supervisor_binary: String,
    #[serde(default = "default_worker_supervisor_bind_host")]
    pub bind_host: String,
    #[serde(default = "default_worker_supervisor_port")]
    pub port: u16,
    #[serde(default = "default_worker_supervisor_uds_path")]
    pub uds_path: String,
    #[serde(default = "default_bun_edge_worker_url")]
    pub bun_edge_worker_url: String,
    #[serde(default = "default_worker_supervisor_env_file")]
    pub env_file: String,
    #[serde(default = "default_worker_supervisor_memory_high")]
    pub memory_high: String,
    #[serde(default = "default_worker_supervisor_memory_max")]
    pub memory_max: String,
    #[serde(default = "default_worker_max_concurrent_per_tenant")]
    pub max_concurrent_per_tenant: u32,
    #[serde(default = "default_worker_drain_timeout_ms")]
    pub drain_timeout_ms: u64,
    #[serde(default)]
    pub disable_tcp: bool,
    /// Single-node hardened UDS-only preset (`WORKER_SUPERVISOR_DISABLE_TCP=1`).
    #[serde(default, alias = "udsOnly")]
    pub single_node_uds_only: bool,
}

impl WorkerSupervisorSystemdTemplateOptions {
    pub fn single_node_uds_only() -> Self {
        Self {
            disable_tcp: true,
            single_node_uds_only: true,
            ..Self::default()
        }
    }

    pub fn is_tcp_disabled(&self) -> bool {
        self.disable_tcp || self.single_node_uds_only
    }
}

impl Default for WorkerSupervisorSystemdTemplateOptions {
    fn default() -> Self {
        Self {
            supervisor_binary: default_worker_supervisor_binary(),
            bind_host: default_worker_supervisor_bind_host(),
            port: default_worker_supervisor_port(),
            uds_path: default_worker_supervisor_uds_path(),
            bun_edge_worker_url: default_bun_edge_worker_url(),
            env_file: default_worker_supervisor_env_file(),
            memory_high: default_worker_supervisor_memory_high(),
            memory_max: default_worker_supervisor_memory_max(),
            max_concurrent_per_tenant: default_worker_max_concurrent_per_tenant(),
            drain_timeout_ms: default_worker_drain_timeout_ms(),
            disable_tcp: false,
            single_node_uds_only: false,
        }
    }
}

pub fn parse_render_worker_supervisor_cli_args(
    args: &[String],
    env_disable_tcp: Option<&str>,
) -> Result<WorkerSupervisorSystemdTemplateOptions, String> {
    let mut opts = WorkerSupervisorSystemdTemplateOptions::default();
    if env_disable_tcp
        .map(str::trim)
        .is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
    {
        opts.disable_tcp = true;
        opts.single_node_uds_only = true;
    }
    let mut positionals: Vec<&str> = Vec::new();
    let mut idx = 0usize;
    while idx < args.len() {
        match args[idx].as_str() {
            "--disable-tcp" | "--uds-only" | "--single-node" => {
                opts.disable_tcp = true;
                opts.single_node_uds_only = true;
                idx += 1;
            }
            "--enable-tcp" => {
                opts.disable_tcp = false;
                opts.single_node_uds_only = false;
                idx += 1;
            }
            "--binary" => {
                let val = args
                    .get(idx + 1)
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| "missing value for --binary".to_owned())?;
                opts.supervisor_binary = val.clone();
                idx += 2;
            }
            "--uds-path" => {
                let val = args
                    .get(idx + 1)
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| "missing value for --uds-path".to_owned())?;
                opts.uds_path = val.clone();
                idx += 2;
            }
            "--env-file" => {
                let val = args
                    .get(idx + 1)
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| "missing value for --env-file".to_owned())?;
                opts.env_file = val.clone();
                idx += 2;
            }
            flag if flag.starts_with("--") => {
                return Err(format!(
                    "unknown render-worker-supervisor-template flag '{flag}'"
                ));
            }
            pos => {
                positionals.push(pos);
                idx += 1;
            }
        }
    }
    if let Some(bin) = positionals
        .first()
        .copied()
        .filter(|s| !s.trim().is_empty())
    {
        opts.supervisor_binary = bin.to_owned();
    }
    if let Some(uds) = positionals.get(1).copied().filter(|s| !s.trim().is_empty()) {
        opts.uds_path = uds.to_owned();
    }
    if let Some(env_file) = positionals.get(2).copied().filter(|s| !s.trim().is_empty()) {
        opts.env_file = env_file.to_owned();
    }
    if let Some(raw_disable) = positionals.get(3).copied() {
        let disabled = matches!(
            raw_disable.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        );
        opts.disable_tcp = disabled;
        opts.single_node_uds_only = disabled;
    }
    Ok(opts)
}

pub fn render_worker_supervisor_systemd_template(
    opts: &WorkerSupervisorSystemdTemplateOptions,
) -> String {
    let doc_url = concat!("ht", "tps://github.com/vibeunion/supacloud");
    let uds_path = if opts.uds_path.trim().is_empty() {
        DEFAULT_WORKER_SUPERVISOR_UDS_PATH
    } else {
        opts.uds_path.trim()
    };
    let disable_tcp_flag = if opts.is_tcp_disabled() { "1" } else { "0" };
    format!(
        "\
[Unit]
Description=SupaCloud Edge Worker Pool Supervisor & OS Quarantine Broker (Rust)
Documentation={doc_url}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
RuntimeDirectory=supacloud
RuntimeDirectoryMode=0755
Environment=WORKER_SUPERVISOR_BINARY={}
Environment=WORKER_SUPERVISOR_BIND_HOST={}
Environment=WORKER_SUPERVISOR_PORT={}
Environment=WORKER_SUPERVISOR_UDS_PATH={uds_path}
# Single-node zero-TCP hardening toggle (overridable via EnvironmentFile or --disable-tcp)
Environment=WORKER_SUPERVISOR_DISABLE_TCP={disable_tcp_flag}
Environment=BUN_EDGE_WORKER_INTERNAL_URL={}
Environment=EDGE_RUNTIME_MIN_COMPAT_EPOCH=2
Environment=EDGE_RUNTIME_MAX_COMPAT_EPOCH=2
Environment=WORKER_MAX_CONCURRENT_PER_TENANT={}
Environment=WORKER_DRAIN_TIMEOUT_MS={}
EnvironmentFile=-{}
ExecStartPre=/bin/sh -ec 'test -x \"$${{WORKER_SUPERVISOR_BINARY}}\"'
ExecStart=/bin/sh -ec 'exec \"$${{WORKER_SUPERVISOR_BINARY}}\"'
Restart=on-failure
RestartSec=2
StandardOutput=journal
StandardError=journal
SyslogIdentifier=supacloud-worker-supervisor
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true
CapabilityBoundingSet=
MemoryHigh={}
MemoryMax={}

[Install]
WantedBy=multi-user.target",
        opts.supervisor_binary,
        opts.bind_host,
        opts.port,
        opts.bun_edge_worker_url,
        opts.max_concurrent_per_tenant,
        opts.drain_timeout_ms,
        opts.env_file,
        opts.memory_high,
        opts.memory_max,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn postrust_template_sha256_roundtrips_and_changes_on_binary_change() {
        let base = PostrustSystemdTemplateOptions {
            postrust_rts: String::new(),
            postrust_binary: "/usr/local/bin/postrust".to_owned(),
            tenant_config_dir: "/etc/supacloud/tenants".to_owned(),
            memory_max: "256M".to_owned(),
            cpu_weight: 100,
        };
        let rendered = render_postrust_systemd_template(&base);
        let sha = compute_postrust_systemd_template_sha256(&base);
        assert_eq!(sha.len(), 64);
        assert_eq!(
            extract_postrust_systemd_template_sha256(&rendered),
            Some(sha.clone())
        );
        assert!(rendered.contains("ExecStart=/usr/local/libexec/supacloud/postrust-launcher %i"));

        let custom = PostrustSystemdTemplateOptions {
            postrust_binary: "/opt/supacloud/bin/postrust".to_owned(),
            ..base
        };
        assert_ne!(compute_postrust_systemd_template_sha256(&custom), sha);
        assert_eq!(
            extract_postrust_systemd_template_sha256("[Unit]\nDescription=Legacy\n"),
            None
        );
    }

    #[test]
    fn dataplane_template_preserves_graceful_stop_and_avoids_postrust_coupling() {
        let rendered = render_dataplane_systemd_template(&DataPlaneSystemdTemplateOptions {
            runtime_dir: "/etc/supacloud/dataplane".to_owned(),
            bun_binary: "/usr/local/bin/bun".to_owned(),
            entrypoint: "/usr/local/libexec/supacloud/dataplane-main.js".to_owned(),
            memory_max: "512M".to_owned(),
            cpu_weight: 40,
            worker_supervisor_uds_path: DEFAULT_WORKER_SUPERVISOR_UDS_PATH.to_owned(),
        });
        assert!(rendered.contains("Description=SupaCloud Data API for tenant %i"));
        assert!(rendered.contains("User=supacloud-%i"));
        assert!(rendered.contains(
            "Environment=\"WORKER_SUPERVISOR_UDS_PATH=/run/supacloud/worker-supervisor.sock\""
        ));
        assert!(rendered.contains("KillSignal=SIGTERM"));
        assert!(rendered.contains("TimeoutStopSec=30"));
        assert!(rendered.contains(
            "ExecStart=/usr/local/bin/bun /usr/local/libexec/supacloud/dataplane-main.js"
        ));
        assert!(!rendered.to_ascii_lowercase().contains("postrust"));
    }

    #[test]
    fn worker_supervisor_template_configures_runtime_dir_and_default_uds_path() {
        let rendered = render_worker_supervisor_systemd_template(
            &WorkerSupervisorSystemdTemplateOptions::default(),
        );
        assert!(rendered.contains("RuntimeDirectory=supacloud"));
        assert!(rendered.contains("RuntimeDirectoryMode=0755"));
        assert!(rendered.contains(
            "Environment=WORKER_SUPERVISOR_UDS_PATH=/run/supacloud/worker-supervisor.sock"
        ));
        assert!(rendered.contains("Environment=WORKER_SUPERVISOR_DISABLE_TCP=0"));
        assert!(!rendered.contains("WORKER_SUPERVISOR_DISABLE_TCP=1"));

        let uds_only = render_worker_supervisor_systemd_template(
            &WorkerSupervisorSystemdTemplateOptions::single_node_uds_only(),
        );
        assert!(uds_only.contains("Environment=WORKER_SUPERVISOR_DISABLE_TCP=1"));

        let from_alias: WorkerSupervisorSystemdTemplateOptions =
            serde_json::from_str(r#"{"singleNodeUdsOnly":true}"#).expect("deserialize alias");
        assert!(from_alias.is_tcp_disabled());
        let from_uds_alias: WorkerSupervisorSystemdTemplateOptions =
            serde_json::from_str(r#"{"udsOnly":true}"#).expect("deserialize udsOnly");
        assert!(from_uds_alias.is_tcp_disabled());

        let cli_opts = parse_render_worker_supervisor_cli_args(
            &[
                "--single-node".to_owned(),
                "--uds-path".to_owned(),
                "/run/supacloud/custom.sock".to_owned(),
            ],
            None,
        )
        .expect("cli args");
        assert!(cli_opts.is_tcp_disabled());
        assert_eq!(cli_opts.uds_path, "/run/supacloud/custom.sock");

        let env_opts =
            parse_render_worker_supervisor_cli_args(&[], Some("1")).expect("env disable tcp");
        assert!(env_opts.is_tcp_disabled());
    }

    #[test]
    fn ferriskey_template_renders_hardened_shared_multi_realm_unit() {
        let rendered =
            render_ferriskey_systemd_template(&FerrisKeySystemdTemplateOptions::default());
        assert!(rendered.contains("User=supacloud-ferriskey"));
        assert!(rendered.contains("Group=supacloud-ferriskey"));
        assert!(rendered.contains("Environment=\"PORT=3333\""));
        assert!(rendered.contains("EnvironmentFile=/etc/supabase/ferriskey.env"));
        assert!(rendered.contains("ExecStart=/usr/local/bin/ferriskey-api"));
        assert!(rendered.contains("MemoryMax=256M"));
        crate::systemd_broker::assert_managed_systemd_unit_content(
            "supacloud-ferriskey.service",
            &rendered,
        )
        .expect("ferriskey unit passes systemd broker allowlist");
    }
}
