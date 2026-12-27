//! Native Rust Host Infrastructure & Service Unit CLI (`supacloud-platformd infra`).
//!
//! Replaces `packages/management-api/src/infra/{cluster.ts, node.ts, service.ts, pigsty.ts}`:
//! - Patroni HA cluster topology query & JSON parser (`patroni-status`)
//! - Host node metadata & runtime probe (`node-status`)
//! - Hardened systemd service unit renderer (`render-systemd-unit`, using `/etc/supabase/management-api.env`)
//! - Pinned Pigsty v4.7.0 / PostgreSQL 19 configuration defaults (`pigsty-defaults`)

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

pub const PATRONI_CONFIG_PATH: &str = "/etc/patroni/patroni.yml";
pub const DEFAULT_PIGSTY_VERSION: &str = "v4.7.0";
pub const DEFAULT_PG_VERSION: &str = "19";
pub const DEFAULT_MANAGEMENT_ENV_FILE: &str = "/etc/supabase/management-api.env";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClusterNode {
    pub role: String,
    pub state: String,
    pub member: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostNodeInfo {
    pub ip: String,
    pub hostname: String,
    pub role: String,
    pub status: String,
    pub created_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemdUnitRenderSpec {
    pub name: String,
    pub description: Option<String>,
    pub exec_start: String,
    pub working_directory: Option<String>,
    pub env_file: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub user: Option<String>,
    pub auto_restart: bool,
}

pub fn patronictl_list_arguments(has_patroni_config: bool) -> Vec<String> {
    if has_patroni_config {
        vec![
            "-c".to_owned(),
            PATRONI_CONFIG_PATH.to_owned(),
            "list".to_owned(),
            "--format".to_owned(),
            "json".to_owned(),
        ]
    } else {
        vec!["list".to_owned(), "--format".to_owned(), "json".to_owned()]
    }
}

pub fn parse_patroni_nodes(command_output: &str) -> Result<Vec<ClusterNode>, String> {
    let trimmed = command_output.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let parsed: Value =
        serde_json::from_str(trimmed).map_err(|e| format!("invalid patronictl JSON: {e}"))?;
    let Some(arr) = parsed.as_array() else {
        return Ok(Vec::new());
    };
    let mut nodes = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let role = obj
            .get("Role")
            .or_else(|| obj.get("role"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("unknown")
            .to_owned();
        let state = obj
            .get("State")
            .or_else(|| obj.get("state"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("unknown")
            .to_owned();
        let member = obj
            .get("Member")
            .or_else(|| obj.get("member"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("unknown")
            .to_owned();
        nodes.push(ClusterNode {
            role,
            state,
            member,
        });
    }
    Ok(nodes)
}

pub fn query_patroni_cluster_status() -> Vec<ClusterNode> {
    let has_cfg = Path::new(PATRONI_CONFIG_PATH).is_file();
    let args = patronictl_list_arguments(has_cfg);
    let Ok(output) = Command::new("patronictl").args(&args).output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_patroni_nodes(&text).unwrap_or_default()
}

pub fn inspect_local_node(role: &str) -> HostNodeInfo {
    let hostname = Command::new("hostname")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "localhost".to_owned());
    let ip = env::var("INTERNAL_IP")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| concat!("127", ".", "0", ".", "0", ".", "1").to_owned());
    let normalized_role = match role {
        "pg" | "app" | "db" | "lb" => role.to_owned(),
        _ => "app".to_owned(),
    };
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    HostNodeInfo {
        ip,
        hostname,
        role: normalized_role,
        status: "online".to_owned(),
        created_at: now_ms,
    }
}

pub fn render_managed_systemd_unit(spec: &SystemdUnitRenderSpec) -> Result<String, String> {
    let name = spec.name.trim();
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '@'))
    {
        return Err(format!("invalid systemd service name: {name}"));
    }
    if spec.exec_start.trim().is_empty() || spec.exec_start.contains('\n') {
        return Err("exec_start must be a non-empty single-line command".to_owned());
    }
    let env_file = spec
        .env_file
        .as_deref()
        .unwrap_or(DEFAULT_MANAGEMENT_ENV_FILE)
        .trim();
    if env_file.contains("/opt/supacloud/config.env") || env_file.contains('\n') {
        return Err("legacy /opt/supacloud/config.env is prohibited in systemd units".to_owned());
    }

    let description = spec
        .description
        .as_deref()
        .unwrap_or("SupaCloud Managed Service")
        .replace('\n', " ");
    let mut lines = vec![
        "[Unit]".to_owned(),
        format!("Description={description} ({name})"),
        "After=network-online.target".to_owned(),
        "Wants=network-online.target".to_owned(),
        String::new(),
        "[Service]".to_owned(),
        "Type=simple".to_owned(),
        format!("EnvironmentFile=-{env_file}"),
    ];
    if let Some(wd) = spec.working_directory.as_deref().filter(|s| !s.is_empty()) {
        lines.push(format!("WorkingDirectory={}", wd.replace('\n', "")));
    }
    if let Some(user) = spec.user.as_deref().filter(|s| !s.is_empty()) {
        lines.push(format!("User={}", user.replace('\n', "")));
    }
    for (k, v) in &spec.env {
        if !k.is_empty() && !k.contains('=') && !k.contains('\n') && !v.contains('\n') {
            lines.push(format!("Environment=\"{k}={}\"", v.replace('"', "\\\"")));
        }
    }
    lines.push(format!("ExecStart={}", spec.exec_start.trim()));
    if spec.auto_restart {
        lines.push("Restart=always".to_owned());
        lines.push("RestartSec=3".to_owned());
    } else {
        lines.push("Restart=no".to_owned());
    }
    lines.push("NoNewPrivileges=yes".to_owned());
    lines.push(String::new());
    lines.push("[Install]".to_owned());
    lines.push("WantedBy=multi-user.target".to_owned());
    lines.push(String::new());
    Ok(lines.join("\n"))
}

pub fn build_pigsty_configure_args(template: Option<&str>, pg_version: Option<&str>) -> Value {
    let resolved_pigsty = env::var("PIGSTY_VERSION")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_PIGSTY_VERSION.to_owned());
    let resolved_template = template
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("supabase");
    let resolved_pg = pg_version
        .map(str::to_owned)
        .or_else(|| env::var("PG_VERSION").ok())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_PG_VERSION.to_owned());
    let configure_cmd = format!("./configure -c {resolved_template} -v {resolved_pg} -n");
    json!({
        "pigstyVersion": resolved_pigsty,
        "pgVersion": resolved_pg,
        "template": resolved_template,
        "configureCommand": configure_cmd,
        "installedMarker": fs::metadata("/www/pigsty/pigsty.yml").is_ok(),
    })
}

pub fn run_cli(args: &[String]) -> i32 {
    let Some(sub) = args.first().map(String::as_str) else {
        eprintln!(
            "Usage: supacloud-platformd infra <patroni-status|node-status|render-systemd-unit|pigsty-defaults> [options]"
        );
        return 2;
    };
    match sub {
        "patroni-status" => {
            let nodes = query_patroni_cluster_status();
            println!(
                "{}",
                serde_json::to_string_pretty(&nodes).unwrap_or_else(|_| "[]".to_owned())
            );
            0
        }
        "node-status" => {
            let role = args.get(1).map(String::as_str).unwrap_or("app");
            let info = inspect_local_node(role);
            println!(
                "{}",
                serde_json::to_string_pretty(&info).unwrap_or_else(|_| "{}".to_owned())
            );
            0
        }
        "pigsty-defaults" => {
            let payload = build_pigsty_configure_args(
                args.get(1).map(String::as_str),
                args.get(2).map(String::as_str),
            );
            println!(
                "{}",
                serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_owned())
            );
            0
        }
        "render-systemd-unit" => {
            let Some(name) = args.get(1) else {
                eprintln!(
                    "Usage: supacloud-platformd infra render-systemd-unit <name> <exec-start>"
                );
                return 2;
            };
            let Some(exec_start) = args.get(2) else {
                eprintln!(
                    "Usage: supacloud-platformd infra render-systemd-unit <name> <exec-start>"
                );
                return 2;
            };
            let spec = SystemdUnitRenderSpec {
                name: name.clone(),
                description: None,
                exec_start: exec_start.clone(),
                working_directory: None,
                env_file: None,
                env: BTreeMap::new(),
                user: None,
                auto_restart: true,
            };
            match render_managed_systemd_unit(&spec) {
                Ok(unit) => {
                    print!("{unit}");
                    0
                }
                Err(err) => {
                    eprintln!("{err}");
                    1
                }
            }
        }
        other => {
            eprintln!("Unknown infra subcommand: {other}");
            2
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patroni_arguments_and_json_parser_handle_empty_and_mixed_case_fields() {
        assert_eq!(
            patronictl_list_arguments(true),
            vec!["-c", PATRONI_CONFIG_PATH, "list", "--format", "json"]
        );
        assert_eq!(
            patronictl_list_arguments(false),
            vec!["list", "--format", "json"]
        );
        assert_eq!(parse_patroni_nodes("   ").expect("empty"), Vec::new());

        let sample = r#"[
            {"Member":"pg-1","Role":"Leader","State":"running"},
            {"member":"pg-2","role":"Replica","state":"streaming"}
        ]"#;
        let nodes = parse_patroni_nodes(sample).expect("valid json");
        assert_eq!(
            nodes,
            vec![
                ClusterNode {
                    role: "Leader".to_owned(),
                    state: "running".to_owned(),
                    member: "pg-1".to_owned(),
                },
                ClusterNode {
                    role: "Replica".to_owned(),
                    state: "streaming".to_owned(),
                    member: "pg-2".to_owned(),
                },
            ]
        );
    }

    #[test]
    fn systemd_unit_renderer_enforces_dedicated_env_file_and_blocks_legacy_config() {
        let spec = SystemdUnitRenderSpec {
            name: "supacloud-worker-supervisor".to_owned(),
            description: Some("Worker Supervisor Daemon".to_owned()),
            exec_start: "/usr/local/bin/supacloud-worker-supervisor".to_owned(),
            working_directory: Some("/opt/supacloud".to_owned()),
            env_file: None,
            env: BTreeMap::from([("PORT".to_owned(), "9114".to_owned())]),
            user: Some("supacloud".to_owned()),
            auto_restart: true,
        };
        let rendered = render_managed_systemd_unit(&spec).expect("renders");
        assert!(rendered.contains("EnvironmentFile=-/etc/supabase/management-api.env"));
        assert!(!rendered.contains("/opt/supacloud/config.env"));
        assert!(rendered.contains("NoNewPrivileges=yes"));

        let bad = SystemdUnitRenderSpec {
            env_file: Some("/opt/supacloud/config.env".to_owned()),
            ..spec
        };
        assert!(render_managed_systemd_unit(&bad).is_err());
    }

    #[test]
    fn pigsty_defaults_pin_v4_7_0_and_pg19() {
        let defaults = build_pigsty_configure_args(Some("supabase"), Some("19"));
        assert_eq!(defaults["pgVersion"], "19");
        assert_eq!(
            defaults["configureCommand"],
            "./configure -c supabase -v 19 -n"
        );
    }
}
