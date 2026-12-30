//! Pure-Rust control-plane HTTP commands, global flag parser, and shell completions for `supacloud-admin`.

use crate::ops_workflows::render_tenant_project_create_env;
use crate::ssh_transport::redact_sensitive_text;
use crate::stores::{
    authorize_admin_execution, is_read_only_env, AdminAuthStore, AdminHostStore, AdminMutationTier,
};
use reqwest::Client;
use serde_json::{json, Map, Value};
use std::fs;
use std::time::Duration;

#[derive(Debug, Clone, Default)]
pub struct GlobalAdminFlags {
    pub env: Option<String>,
    pub json: bool,
    pub yes: bool,
    pub confirm_target: Option<String>,
    pub host_alias: Option<String>,
    pub project_ref: Option<String>,
}

pub fn extract_global_flags(raw_args: &[String]) -> (GlobalAdminFlags, Vec<String>) {
    let mut flags = GlobalAdminFlags::default();
    let mut rest = Vec::new();
    let mut i = 0;
    while i < raw_args.len() {
        let arg = raw_args[i].as_str();
        if arg == "--json" || arg == "--format=json" {
            flags.json = true;
        } else if arg == "--format" {
            if let Some(v) = raw_args.get(i + 1) {
                if v == "json" {
                    flags.json = true;
                }
                i += 2;
                continue;
            }
        } else if arg == "--yes" || arg == "-y" {
            flags.yes = true;
        } else if arg == "--env" || arg == "-e" {
            if let Some(v) = raw_args.get(i + 1) {
                flags.env = Some(v.clone());
                i += 2;
                continue;
            }
        } else if let Some(v) = arg.strip_prefix("--env=") {
            flags.env = Some(v.to_owned());
        } else if arg == "--confirm-target" || arg == "--confirm-production" {
            if let Some(v) = raw_args.get(i + 1) {
                flags.confirm_target = Some(v.clone());
                i += 2;
                continue;
            }
        } else if let Some(v) = arg
            .strip_prefix("--confirm-target=")
            .or_else(|| arg.strip_prefix("--confirm-production="))
        {
            flags.confirm_target = Some(v.to_owned());
        } else if arg == "--host" {
            if let Some(v) = raw_args.get(i + 1) {
                flags.host_alias = Some(v.clone());
                i += 2;
                continue;
            }
        } else if let Some(v) = arg.strip_prefix("--host=") {
            flags.host_alias = Some(v.to_owned());
        } else if arg == "--ref" || arg == "--project-ref" {
            if let Some(v) = raw_args.get(i + 1) {
                flags.project_ref = Some(v.clone());
                i += 2;
                continue;
            }
        } else if let Some(v) = arg
            .strip_prefix("--ref=")
            .or_else(|| arg.strip_prefix("--project-ref="))
        {
            flags.project_ref = Some(v.to_owned());
        } else {
            rest.push(arg.to_owned());
        }
        i += 1;
    }
    (flags, rest)
}

pub fn encode_path_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

fn find_flag_value(args: &[String], names: &[&str]) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        let cur = args[i].as_str();
        for name in names {
            if cur == *name {
                return args.get(i + 1).cloned();
            }
            if let Some(rest) = cur.strip_prefix(&format!("{name}=")) {
                return Some(rest.to_owned());
            }
        }
        i += 1;
    }
    None
}

fn first_positional_after(args: &[String], start: usize) -> Option<String> {
    let mut i = start;
    while i < args.len() {
        let cur = args[i].as_str();
        if cur.starts_with('-') {
            if !cur.contains('=') && i + 1 < args.len() {
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        return Some(cur.to_owned());
    }
    None
}

fn resolve_project_ref<'a>(
    sub_args: &'a [String],
    flags: &'a GlobalAdminFlags,
    pos_index: usize,
) -> Result<String, (i32, String)> {
    if let Some(r) = flags
        .project_ref
        .clone()
        .or_else(|| find_flag_value(sub_args, &["--ref", "--project-ref"]))
        .or_else(|| first_positional_after(sub_args, pos_index))
        .or_else(|| std::env::var("SUPACLOUD_PROJECT_REF").ok())
        .or_else(|| std::env::var("X_PROJECT_REF").ok())
    {
        if !r.trim().is_empty() {
            return Ok(r.trim().to_owned());
        }
    }
    Err((2, "missing <project-ref> (or pass --ref <ref>)".to_owned()))
}

fn parse_csv_flag(args: &[String], names: &[&str]) -> Vec<String> {
    find_flag_value(args, names)
        .map(|s| {
            s.split(',')
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_json_payload_arg(args: &[String]) -> Result<Value, (i32, String)> {
    if let Some(raw) = find_flag_value(args, &["--payload", "--body", "--json-body"]) {
        return serde_json::from_str(&raw).map_err(|e| (2, format!("invalid JSON payload: {e}")));
    }
    if let Some(file) = find_flag_value(args, &["--file"]) {
        let raw =
            fs::read_to_string(&file).map_err(|e| (1, format!("failed to read '{file}': {e}")))?;
        return serde_json::from_str(&raw)
            .map_err(|e| (2, format!("invalid JSON in '{file}': {e}")));
    }
    Ok(json!({}))
}

fn parse_secrets_map(sub_args: &[String]) -> Result<Map<String, Value>, (i32, String)> {
    let mut map = Map::new();
    if let Some(csv) = find_flag_value(sub_args, &["--from-env"]) {
        for key in csv.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let val = std::env::var(key)
                .map_err(|_| (2, format!("environment variable '{key}' is not set")))?;
            map.insert(key.to_owned(), Value::String(val));
        }
    }
    let mut i = 1;
    while i < sub_args.len() {
        let cur = sub_args[i].as_str();
        if cur == "--set" {
            if let Some(pair) = sub_args.get(i + 1) {
                let (k, v) = pair
                    .split_once('=')
                    .ok_or_else(|| (2, format!("expected KEY=VALUE for --set, got '{pair}'")))?;
                map.insert(k.trim().to_owned(), Value::String(v.to_owned()));
                i += 2;
                continue;
            }
        }
        i += 1;
    }
    if let Some(file) = find_flag_value(sub_args, &["--env-file"]) {
        let raw =
            fs::read_to_string(&file).map_err(|e| (1, format!("failed to read '{file}': {e}")))?;
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = trimmed.split_once('=') {
                map.insert(
                    k.trim().to_owned(),
                    Value::String(v.trim().trim_matches('"').trim_matches('\'').to_owned()),
                );
            }
        }
    }
    if let Some(payload) = find_flag_value(sub_args, &["--payload"]) {
        let val: Value = serde_json::from_str(&payload)
            .map_err(|e| (2, format!("invalid JSON payload: {e}")))?;
        if let Some(obj) = val.as_object() {
            for (k, v) in obj {
                map.insert(k.clone(), v.clone());
            }
        }
    }
    if map.is_empty() {
        return Err((
            2,
            "no secrets supplied; use --from-env K1,K2, --set K=V, --env-file <path>, or --payload <json>"
                .to_owned(),
        ));
    }
    Ok(map)
}

pub fn build_status_report(
    auth_store: &AdminAuthStore,
    host_store: &AdminHostStore,
    flags: &GlobalAdminFlags,
) -> Result<Value, (i32, String)> {
    let creds = auth_store
        .resolve_credentials(flags.env.as_deref())
        .map_err(|e| (1, e))?;
    let host_data = host_store.load().map_err(|e| (1, e))?;
    let env_host = std::env::var("SUPACLOUD_HOST")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let env_fp = std::env::var("SUPACLOUD_SSH_HOST_FINGERPRINT")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let active_host = flags
        .host_alias
        .as_deref()
        .or(host_data.active_host.as_deref())
        .and_then(|alias| host_data.hosts.get(alias));
    let environment = creds
        .as_ref()
        .map(|(e, _)| e.clone())
        .or_else(|| flags.env.clone());
    let production = environment.as_deref() == Some("production");
    Ok(json!({
        "mode": "admin",
        "host": active_host.map(|h| h.hostname.clone()).or(env_host),
        "apiUrl": creds.as_ref().map(|(_, p)| p.api_url.clone()),
        "hasApiToken": creds.is_some(),
        "hasSshKey": active_host.and_then(|h| h.identity_file.as_ref()).is_some()
            || std::env::var("SUPACLOUD_SSH_KEY").ok().filter(|s| !s.trim().is_empty()).is_some(),
        "hasSshHostFingerprint": active_host.map(|_| true).unwrap_or(env_fp.is_some()),
        "environment": environment,
        "production": production,
        "readOnly": is_read_only_env(),
    }))
}

pub fn render_admin_completion(shell: &str) -> Result<String, (i32, String)> {
    match shell {
        "bash" => Ok(
            "_supacloud_admin() {\n  local cur=\"${COMP_WORDS[COMP_CWORD]}\"\n  if [[ ${COMP_CWORD} -eq 1 ]]; then\n    COMPREPLY=( $(compgen -W \"status whoami login logout host bundle backup project platform gateway frontend secrets ssh completion mcp\" -- \"${cur}\") )\n  fi\n}\ncomplete -F _supacloud_admin supacloud-admin\n"
                .to_owned(),
        ),
        "zsh" => Ok(
            "#compdef supacloud-admin\n_arguments '1:command:(status whoami login logout host bundle backup project platform gateway frontend secrets ssh completion mcp)'\n"
                .to_owned(),
        ),
        "fish" => Ok(
            "complete -c supacloud-admin -f -a \"status whoami login logout host bundle backup project platform gateway frontend secrets ssh completion mcp\"\n"
                .to_owned(),
        ),
        other => Err((2, format!("unsupported shell '{other}'; expected bash, zsh, or fish"))),
    }
}

struct RequestSpec {
    method: &'static str,
    path: String,
    body: Option<Value>,
    tier: AdminMutationTier,
    target_id: Option<String>,
}

fn build_project_request(
    sub_args: &[String],
    flags: &GlobalAdminFlags,
) -> Result<RequestSpec, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("list");
    match action {
        "list" => Ok(RequestSpec {
            method: "GET",
            path: "/v1/projects".to_owned(),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "endpoints" => {
            if flags.project_ref.is_some()
                || find_flag_value(sub_args, &["--ref", "--project-ref"]).is_some()
                || first_positional_after(sub_args, 1).is_some()
            {
                let r = resolve_project_ref(sub_args, flags, 1)?;
                Ok(RequestSpec {
                    method: "GET",
                    path: format!(
                        "/v1/projects/{}/endpoint/projection",
                        encode_path_segment(&r)
                    ),
                    body: None,
                    tier: AdminMutationTier::ReadOnly,
                    target_id: None,
                })
            } else {
                Ok(RequestSpec {
                    method: "GET",
                    path: "/v1/projects".to_owned(),
                    body: None,
                    tier: AdminMutationTier::ReadOnly,
                    target_id: None,
                })
            }
        }
        "get" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/projects/{}", encode_path_segment(&r)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "project_endpoints" | "endpoints-get" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "GET",
                path: format!(
                    "/v1/projects/{}/endpoint/projection",
                    encode_path_segment(&r)
                ),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "health" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/projects/{}/health", encode_path_segment(&r)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "logs" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let log_type = find_flag_value(sub_args, &["--log_type", "--log-type", "--type"])
                .unwrap_or_default();
            let qs = if log_type.is_empty() {
                String::new()
            } else {
                format!("?type={}", encode_path_segment(&log_type))
            };
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/projects/{}/logs{qs}", encode_path_segment(&r)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "api_keys" | "api-keys" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/projects/{}/api-keys", encode_path_segment(&r)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "settings" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/projects/{}/settings", encode_path_segment(&r)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "update_settings" | "settings-set" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let body = parse_json_payload_arg(sub_args)?;
            Ok(RequestSpec {
                method: "PUT",
                path: format!("/v1/projects/{}/settings", encode_path_segment(&r)),
                body: Some(body),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "tasks" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/projects/{}/tasks", encode_path_segment(&r)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "task_retry" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let task_id = find_flag_value(sub_args, &["--task_id", "--task-id"])
                .or_else(|| first_positional_after(sub_args, 2))
                .ok_or_else(|| (2, "missing --task-id <id>".to_owned()))?;
            Ok(RequestSpec {
                method: "POST",
                path: format!(
                    "/v1/projects/{}/tasks/{}/retry",
                    encode_path_segment(&r),
                    encode_path_segment(&task_id)
                ),
                body: Some(json!({})),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "services" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/projects/{}/services", encode_path_segment(&r)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "service_status" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let svc = find_flag_value(sub_args, &["--service"])
                .or_else(|| first_positional_after(sub_args, 2))
                .ok_or_else(|| (2, "missing --service <name>".to_owned()))?;
            Ok(RequestSpec {
                method: "GET",
                path: format!(
                    "/v1/projects/{}/services/{}",
                    encode_path_segment(&r),
                    encode_path_segment(&svc)
                ),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "service_action" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let svc = find_flag_value(sub_args, &["--service"])
                .ok_or_else(|| (2, "missing --service <name>".to_owned()))?;
            let op = find_flag_value(sub_args, &["--op", "--service-action"])
                .unwrap_or_else(|| "restart".to_owned());
            Ok(RequestSpec {
                method: "POST",
                path: format!(
                    "/v1/projects/{}/services/{}/{}",
                    encode_path_segment(&r),
                    encode_path_segment(&svc),
                    encode_path_segment(&op)
                ),
                body: Some(json!({})),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "network_restrictions" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "GET",
                path: format!(
                    "/v1/projects/{}/network-restrictions",
                    encode_path_segment(&r)
                ),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "set_network_restrictions" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let cidrs = parse_csv_flag(sub_args, &["--allowed-cidrs", "--allowed_cidrs"]);
            Ok(RequestSpec {
                method: "PUT",
                path: format!(
                    "/v1/projects/{}/network-restrictions",
                    encode_path_segment(&r)
                ),
                body: Some(json!({ "allowedCidrs": cidrs })),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "create" | "bootstrap" => {
            let mut body = parse_json_payload_arg(sub_args)?;
            if let Some(obj) = body.as_object_mut() {
                if let Some(name) = find_flag_value(sub_args, &["--name"]) {
                    obj.entry("name").or_insert_with(|| Value::String(name));
                }
                if let Some(pref) = flags
                    .project_ref
                    .clone()
                    .or_else(|| find_flag_value(sub_args, &["--ref", "--project-ref"]))
                {
                    obj.entry("project_ref")
                        .or_insert_with(|| Value::String(pref));
                }
            }
            let target = body
                .get("project_ref")
                .or_else(|| body.get("name"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            Ok(RequestSpec {
                method: "POST",
                path: "/v1/projects".to_owned(),
                body: Some(body),
                tier: AdminMutationTier::Mutating,
                target_id: target,
            })
        }
        "pause" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "POST",
                path: format!("/v1/projects/{}/pause", encode_path_segment(&r)),
                body: Some(json!({})),
                tier: AdminMutationTier::Destructive,
                target_id: Some(r),
            })
        }
        "restore" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "POST",
                path: format!("/v1/projects/{}/restore", encode_path_segment(&r)),
                body: Some(json!({})),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "restart" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "POST",
                path: format!("/v1/projects/{}/restart", encode_path_segment(&r)),
                body: Some(json!({})),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "delete" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "DELETE",
                path: format!("/v1/projects/{}", encode_path_segment(&r)),
                body: None,
                tier: AdminMutationTier::Destructive,
                target_id: Some(r),
            })
        }
        other => Err((2, format!("unsupported project action '{other}'"))),
    }
}

fn build_platform_request(
    sub_args: &[String],
    flags: &GlobalAdminFlags,
) -> Result<RequestSpec, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("status");
    match action {
        "status" | "health" => Ok(RequestSpec {
            method: "GET",
            path: "/health".to_owned(),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "doctor" => Ok(RequestSpec {
            method: "GET",
            path: "/v1/system/doctor".to_owned(),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "system" => Ok(RequestSpec {
            method: "GET",
            path: "/v1/monitor/system".to_owned(),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "settings" => Ok(RequestSpec {
            method: "GET",
            path: "/v1/platform/settings".to_owned(),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "get_setting" => {
            let key = find_flag_value(sub_args, &["--key", "--setting-key", "--setting_key"])
                .or_else(|| first_positional_after(sub_args, 1))
                .ok_or_else(|| (2, "missing setting key".to_owned()))?;
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/platform/settings/{}", encode_path_segment(&key)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "effective_settings" => Ok(RequestSpec {
            method: "GET",
            path: "/v1/platform/settings/runtime/effective".to_owned(),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "set_settings" => {
            let body = parse_json_payload_arg(sub_args)?;
            let wrapped = if body.get("items").is_some() {
                body
            } else {
                json!({ "items": body })
            };
            Ok(RequestSpec {
                method: "PUT",
                path: "/v1/platform/settings".to_owned(),
                body: Some(wrapped),
                tier: AdminMutationTier::Mutating,
                target_id: Some("platform-settings".to_owned()),
            })
        }
        "logs" => {
            let mut params = Vec::new();
            if let Some(svc) = find_flag_value(sub_args, &["--service"]) {
                params.push(format!("service={}", encode_path_segment(&svc)));
            }
            if let Some(lines) = find_flag_value(sub_args, &["--lines"]) {
                params.push(format!("lines={}", encode_path_segment(&lines)));
            }
            let qs = if params.is_empty() {
                String::new()
            } else {
                format!("?{}", params.join("&"))
            };
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/system/logs{qs}"),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "service_control" => {
            let svc = find_flag_value(sub_args, &["--service"])
                .ok_or_else(|| (2, "missing --service <name>".to_owned()))?;
            let act = find_flag_value(sub_args, &["--action", "--op"])
                .unwrap_or_else(|| "restart".to_owned());
            Ok(RequestSpec {
                method: "POST",
                path: format!(
                    "/v1/system/services/{}/{}",
                    encode_path_segment(&svc),
                    encode_path_segment(&act)
                ),
                body: Some(json!({})),
                tier: AdminMutationTier::Mutating,
                target_id: Some(svc),
            })
        }
        "runtimes_reconcile" | "runtime_reconcile" => Ok(RequestSpec {
            method: "POST",
            path: "/v1/system/runtimes/reconcile".to_owned(),
            body: Some(parse_json_payload_arg(sub_args)?),
            tier: AdminMutationTier::Mutating,
            target_id: Some("runtimes".to_owned()),
        }),
        "gc" | "gc_plan" => Ok(RequestSpec {
            method: "GET",
            path: "/v1/system/gc".to_owned(),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "gc_run" | "gc_apply" => Ok(RequestSpec {
            method: "POST",
            path: "/v1/system/gc".to_owned(),
            body: Some(parse_json_payload_arg(sub_args)?),
            tier: AdminMutationTier::Mutating,
            target_id: Some("system-gc".to_owned()),
        }),
        "upgrade_trigger" => {
            let mut body = parse_json_payload_arg(sub_args)?;
            if let Some(ver) = find_flag_value(sub_args, &["--version"]) {
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("version".to_owned(), Value::String(ver));
                }
            }
            Ok(RequestSpec {
                method: "POST",
                path: "/v1/system/upgrades".to_owned(),
                body: Some(body),
                tier: AdminMutationTier::Mutating,
                target_id: Some("platform-upgrade".to_owned()),
            })
        }
        "upgrade_status" | "upgrade_inspect" => {
            let tx = find_flag_value(sub_args, &["--transaction-id", "--transaction_id", "--id"])
                .or_else(|| first_positional_after(sub_args, 1))
                .ok_or_else(|| (2, "missing --transaction-id <id>".to_owned()))?;
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/system/upgrades/{}", encode_path_segment(&tx)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "backups" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/projects/{}/database/backups", encode_path_segment(&r)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "create_backup" => {
            if let Some(r) = flags
                .project_ref
                .clone()
                .or_else(|| find_flag_value(sub_args, &["--ref", "--project-ref"]))
            {
                Ok(RequestSpec {
                    method: "POST",
                    path: format!("/v1/projects/{}/database/backups", encode_path_segment(&r)),
                    body: Some(json!({})),
                    tier: AdminMutationTier::Mutating,
                    target_id: Some(r),
                })
            } else {
                Ok(RequestSpec {
                    method: "POST",
                    path: "/v1/system/backups".to_owned(),
                    body: Some(parse_json_payload_arg(sub_args)?),
                    tier: AdminMutationTier::Mutating,
                    target_id: Some("system-backup".to_owned()),
                })
            }
        }
        "switchover" | "db_switchover" => {
            let body = parse_json_payload_arg(sub_args)?;
            let target = body
                .get("candidate")
                .and_then(Value::as_str)
                .unwrap_or("cluster")
                .to_owned();
            Ok(RequestSpec {
                method: "POST",
                path: "/v1/maintenance/switchover".to_owned(),
                body: Some(body),
                tier: AdminMutationTier::Destructive,
                target_id: Some(target),
            })
        }
        "reload_node" | "db_reload" => {
            let ip = find_flag_value(sub_args, &["--ip", "--node-ip"])
                .ok_or_else(|| (2, "missing --ip <node-ip>".to_owned()))?;
            Ok(RequestSpec {
                method: "POST",
                path: "/v1/maintenance/reload".to_owned(),
                body: Some(json!({ "ip": ip })),
                tier: AdminMutationTier::Mutating,
                target_id: Some(ip),
            })
        }
        "replicas" | "db_add_replica" => {
            let ip = find_flag_value(sub_args, &["--ip", "--node-ip"])
                .ok_or_else(|| (2, "missing --ip <node-ip>".to_owned()))?;
            Ok(RequestSpec {
                method: "POST",
                path: "/v1/maintenance/replicas".to_owned(),
                body: Some(json!({ "ip": ip })),
                tier: AdminMutationTier::Mutating,
                target_id: Some(ip),
            })
        }
        "organizations" => Ok(RequestSpec {
            method: "GET",
            path: "/v1/organizations".to_owned(),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "organization" => {
            let slug = find_flag_value(sub_args, &["--slug"])
                .or_else(|| first_positional_after(sub_args, 1))
                .ok_or_else(|| (2, "missing organization slug".to_owned()))?;
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/organizations/{}", encode_path_segment(&slug)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "cutover_plan" | "cutover-plan" => {
            let mut params = Vec::new();
            if let Some(ver) = find_flag_value(
                sub_args,
                &["--target-version", "--target_version", "--version"],
            ) {
                params.push(format!("target_version={}", encode_path_segment(&ver)));
            }
            if let Some(win) =
                find_flag_value(sub_args, &["--window-hours", "--window_hours", "--window"])
            {
                params.push(format!("window_hours={}", encode_path_segment(&win)));
            }
            if let Some(pref) = flags
                .project_ref
                .clone()
                .or_else(|| find_flag_value(sub_args, &["--ref", "--project-ref"]))
            {
                params.push(format!("project_ref={}", encode_path_segment(&pref)));
            }
            let qs = if params.is_empty() {
                String::new()
            } else {
                format!("?{}", params.join("&"))
            };
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/platform/cutover-plan{qs}"),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "cutover" | "cutover_apply" | "cutover-apply" => {
            let mut body = parse_json_payload_arg(sub_args)?;
            let obj = body
                .as_object_mut()
                .ok_or_else(|| (2, "cutover payload must be a JSON object".to_owned()))?;
            if let Some(ver) = find_flag_value(
                sub_args,
                &["--target-version", "--target_version", "--version"],
            ) {
                obj.insert("targetVersion".to_owned(), Value::String(ver));
            }
            if let Some(sha) = find_flag_value(
                sub_args,
                &[
                    "--expected-plan-sha256",
                    "--expected_plan_sha256",
                    "--plan-sha256",
                ],
            ) {
                obj.insert("expectedPlanSha256".to_owned(), Value::String(sha));
            }
            if let Some(win) = find_flag_value(sub_args, &["--window-hours", "--window_hours"]) {
                let parsed = win
                    .parse::<u32>()
                    .map_err(|_| (2, format!("invalid --window-hours '{win}'")))?;
                obj.insert("windowHours".to_owned(), json!(parsed));
            }
            if sub_args
                .iter()
                .any(|a| a == "--auto-reactivate-compat" || a == "--auto_reactivate_compat")
            {
                obj.insert("autoReactivateCompat".to_owned(), Value::Bool(true));
            }
            if sub_args
                .iter()
                .any(|a| a == "--retire-legacy-keys" || a == "--retire_legacy_keys")
            {
                obj.insert("retireLegacyKeys".to_owned(), Value::Bool(true));
            }
            if sub_args.iter().any(|a| a == "--force") {
                obj.insert("force".to_owned(), Value::Bool(true));
            }
            if obj
                .get("expectedPlanSha256")
                .and_then(Value::as_str)
                .is_none()
            {
                return Err((
                    2,
                    "missing --expected-plan-sha256 <64-hex> (run `supacloud-admin platform cutover-plan` first)"
                        .to_owned(),
                ));
            }
            if obj.get("targetVersion").and_then(Value::as_str).is_none() {
                return Err((2, "missing --target-version <version>".to_owned()));
            }
            Ok(RequestSpec {
                method: "POST",
                path: "/v1/platform/cutover".to_owned(),
                body: Some(body),
                tier: AdminMutationTier::Destructive,
                target_id: Some("platform-cutover".to_owned()),
            })
        }
        "retire_legacy_keys" | "retire-legacy-keys" => {
            let mut body = parse_json_payload_arg(sub_args)?;
            let obj = body.as_object_mut().ok_or_else(|| {
                (
                    2,
                    "retire-legacy-keys payload must be a JSON object".to_owned(),
                )
            })?;
            let pref = flags
                .project_ref
                .clone()
                .or_else(|| find_flag_value(sub_args, &["--ref", "--project-ref"]));
            if let Some(ref r) = pref {
                obj.insert("projectRef".to_owned(), Value::String(r.clone()));
            }
            if let Some(win) = find_flag_value(sub_args, &["--window-hours", "--window_hours"]) {
                let parsed = win
                    .parse::<u32>()
                    .map_err(|_| (2, format!("invalid --window-hours '{win}'")))?;
                obj.insert("windowHours".to_owned(), json!(parsed));
            }
            let dry_run = sub_args
                .iter()
                .any(|a| a == "--dry-run" || a == "--dry_run");
            if dry_run {
                obj.insert("dryRun".to_owned(), Value::Bool(true));
            }
            if sub_args.iter().any(|a| a == "--force") {
                obj.insert("force".to_owned(), Value::Bool(true));
            }
            let tier = if dry_run {
                AdminMutationTier::ReadOnly
            } else {
                AdminMutationTier::Destructive
            };
            Ok(RequestSpec {
                method: "POST",
                path: "/v1/platform/api-keys/retire-legacy".to_owned(),
                body: Some(body),
                tier,
                target_id: pref.or_else(|| Some("platform-legacy-keys".to_owned())),
            })
        }
        other => Err((2, format!("unsupported platform action '{other}'"))),
    }
}

fn build_gateway_request(
    sub_args: &[String],
    flags: &GlobalAdminFlags,
) -> Result<RequestSpec, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("status");
    match action {
        "status" => Ok(RequestSpec {
            method: "GET",
            path: "/v1/system/gateway/status".to_owned(),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "reload" => Ok(RequestSpec {
            method: "POST",
            path: "/v1/system/gateway/reload".to_owned(),
            body: Some(json!({})),
            tier: AdminMutationTier::Mutating,
            target_id: None,
        }),
        "routes" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "GET",
                path: format!("/v1/projects/{}/gateway/routes", encode_path_segment(&r)),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "create_route" | "upsert_route" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let mut body = parse_json_payload_arg(sub_args)?;
            let obj = body
                .as_object_mut()
                .ok_or_else(|| (2, "route payload must be a JSON object".to_owned()))?;
            let hosts = parse_csv_flag(sub_args, &["--hosts"]);
            if !hosts.is_empty() {
                obj.insert("hosts".to_owned(), json!(hosts));
            }
            let paths = parse_csv_flag(sub_args, &["--paths"]);
            if !paths.is_empty() {
                obj.insert("paths".to_owned(), json!(paths));
            }
            if let Some(upstream) = find_flag_value(sub_args, &["--upstream"]) {
                obj.insert("upstream".to_owned(), Value::String(upstream));
            }
            if action == "upsert_route" {
                let route_id = find_flag_value(sub_args, &["--route_id", "--route-id"])
                    .ok_or_else(|| (2, "missing --route_id <id>".to_owned()))?;
                Ok(RequestSpec {
                    method: "PUT",
                    path: format!(
                        "/v1/projects/{}/gateway/routes/{}",
                        encode_path_segment(&r),
                        encode_path_segment(&route_id)
                    ),
                    body: Some(body),
                    tier: AdminMutationTier::Mutating,
                    target_id: Some(r),
                })
            } else {
                Ok(RequestSpec {
                    method: "POST",
                    path: format!("/v1/projects/{}/gateway/routes", encode_path_segment(&r)),
                    body: Some(body),
                    tier: AdminMutationTier::Mutating,
                    target_id: Some(r),
                })
            }
        }
        "delete_route" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let route_id = find_flag_value(sub_args, &["--route_id", "--route-id"])
                .ok_or_else(|| (2, "missing --route_id <id>".to_owned()))?;
            Ok(RequestSpec {
                method: "DELETE",
                path: format!(
                    "/v1/projects/{}/gateway/routes/{}",
                    encode_path_segment(&r),
                    encode_path_segment(&route_id)
                ),
                body: None,
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "config" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let mut body = parse_json_payload_arg(sub_args)?;
            if let Some(tier) =
                find_flag_value(sub_args, &["--rate_limit_tier", "--rate-limit-tier"])
            {
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("rate_limit_tier".to_owned(), Value::String(tier));
                }
            }
            Ok(RequestSpec {
                method: "POST",
                path: format!("/v1/projects/{}/gateway/config", encode_path_segment(&r)),
                body: Some(body),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "custom_hostname" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let mut body = parse_json_payload_arg(sub_args)?;
            if let Some(host) = find_flag_value(
                sub_args,
                &["--custom_hostname", "--custom-hostname", "--hostname"],
            ) {
                if let Some(obj) = body.as_object_mut() {
                    obj.entry("hostname".to_owned())
                        .or_insert_with(|| Value::String(host));
                }
            }
            Ok(RequestSpec {
                method: "POST",
                path: format!("/v1/projects/{}/custom-hostname", encode_path_segment(&r)),
                body: Some(body),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "certificate" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            Ok(RequestSpec {
                method: "GET",
                path: format!(
                    "/v1/projects/{}/gateway/certificate",
                    encode_path_segment(&r)
                ),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "set_certificate" | "issue_certificate" | "deploy_certificate" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let (method, suffix) = match action {
                "set_certificate" => ("PUT", ""),
                "issue_certificate" => ("POST", "/issue"),
                _ => ("POST", "/deploy"),
            };
            Ok(RequestSpec {
                method,
                path: format!(
                    "/v1/projects/{}/gateway/certificate{suffix}",
                    encode_path_segment(&r)
                ),
                body: Some(parse_json_payload_arg(sub_args)?),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "rebuild" => {
            let r = resolve_project_ref(sub_args, flags, 1)?;
            let clean = sub_args.iter().any(|a| a == "--clean");
            let qs = if clean { "?clean=true" } else { "" };
            Ok(RequestSpec {
                method: "POST",
                path: format!(
                    "/v1/projects/{}/gateway/rebuild-all{qs}",
                    encode_path_segment(&r)
                ),
                body: Some(json!({})),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        other => Err((2, format!("unsupported gateway action '{other}'"))),
    }
}

fn build_frontend_request(
    sub_args: &[String],
    flags: &GlobalAdminFlags,
) -> Result<RequestSpec, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("releases");
    if action == "frameworks" {
        return Ok(RequestSpec {
            method: "GET",
            path: "/v1/projects/_/frontend/frameworks".to_owned(),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        });
    }
    let r = resolve_project_ref(sub_args, flags, 1)?;
    let enc_r = encode_path_segment(&r);
    match action {
        "releases" => Ok(RequestSpec {
            method: "GET",
            path: format!("/v1/projects/{enc_r}/frontend/releases"),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "deployments" => Ok(RequestSpec {
            method: "GET",
            path: format!("/v1/projects/{enc_r}/frontend/deployments"),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "get" => {
            let id = find_flag_value(sub_args, &["--id", "--deployment-id"])
                .ok_or_else(|| (2, "missing --id <deployment-id>".to_owned()))?;
            Ok(RequestSpec {
                method: "GET",
                path: format!(
                    "/v1/projects/{enc_r}/frontend/deployments/{}",
                    encode_path_segment(&id)
                ),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "create" => Ok(RequestSpec {
            method: "POST",
            path: format!("/v1/projects/{enc_r}/frontend/deployments"),
            body: Some(parse_json_payload_arg(sub_args)?),
            tier: AdminMutationTier::Mutating,
            target_id: Some(r),
        }),
        "delete" => {
            let id = find_flag_value(sub_args, &["--id", "--deployment-id"])
                .ok_or_else(|| (2, "missing --id <deployment-id>".to_owned()))?;
            Ok(RequestSpec {
                method: "DELETE",
                path: format!(
                    "/v1/projects/{enc_r}/frontend/deployments/{}",
                    encode_path_segment(&id)
                ),
                body: None,
                tier: AdminMutationTier::Destructive,
                target_id: Some(r),
            })
        }
        "logs" => {
            let id = find_flag_value(sub_args, &["--id", "--deployment-id"])
                .ok_or_else(|| (2, "missing --id <deployment-id>".to_owned()))?;
            Ok(RequestSpec {
                method: "GET",
                path: format!(
                    "/v1/projects/{enc_r}/frontend/deployments/{}/logs",
                    encode_path_segment(&id)
                ),
                body: None,
                tier: AdminMutationTier::ReadOnly,
                target_id: None,
            })
        }
        "add_domain" => {
            let id = find_flag_value(sub_args, &["--id", "--deployment-id"])
                .ok_or_else(|| (2, "missing --id <deployment-id>".to_owned()))?;
            let domain = find_flag_value(sub_args, &["--domain"])
                .ok_or_else(|| (2, "missing --domain <domain>".to_owned()))?;
            Ok(RequestSpec {
                method: "POST",
                path: format!(
                    "/v1/projects/{enc_r}/frontend/deployments/{}/domains",
                    encode_path_segment(&id)
                ),
                body: Some(json!({ "domain": domain })),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "remove_domain" => {
            let id = find_flag_value(sub_args, &["--id", "--deployment-id"])
                .ok_or_else(|| (2, "missing --id <deployment-id>".to_owned()))?;
            let domain = find_flag_value(sub_args, &["--domain"])
                .ok_or_else(|| (2, "missing --domain <domain>".to_owned()))?;
            Ok(RequestSpec {
                method: "DELETE",
                path: format!(
                    "/v1/projects/{enc_r}/frontend/deployments/{}/domains/{}",
                    encode_path_segment(&id),
                    encode_path_segment(&domain)
                ),
                body: None,
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "rollback" => {
            let id = find_flag_value(sub_args, &["--id", "--deployment-id"])
                .unwrap_or_else(|| "web".to_owned());
            let rel_id = find_flag_value(sub_args, &["--release_id", "--release-id"])
                .ok_or_else(|| (2, "missing --release_id".to_owned()))?;
            Ok(RequestSpec {
                method: "POST",
                path: format!(
                    "/v1/projects/{enc_r}/frontend/deployments/{}/releases/{}/activate",
                    encode_path_segment(&id),
                    encode_path_segment(&rel_id)
                ),
                body: Some(parse_json_payload_arg(sub_args)?),
                tier: AdminMutationTier::Destructive,
                target_id: Some(r),
            })
        }
        other => Err((2, format!("unsupported frontend action '{other}'"))),
    }
}

fn build_secrets_request(
    sub_args: &[String],
    flags: &GlobalAdminFlags,
) -> Result<RequestSpec, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("list");
    let r = resolve_project_ref(sub_args, flags, 1)?;
    let enc_r = encode_path_segment(&r);
    match action {
        "list" => Ok(RequestSpec {
            method: "GET",
            path: format!("/v1/projects/{enc_r}/secrets"),
            body: None,
            tier: AdminMutationTier::ReadOnly,
            target_id: None,
        }),
        "upsert" => {
            let map = parse_secrets_map(sub_args)?;
            Ok(RequestSpec {
                method: "POST",
                path: format!("/v1/projects/{enc_r}/secrets"),
                body: Some(Value::Object(map)),
                tier: AdminMutationTier::Mutating,
                target_id: Some(r),
            })
        }
        "delete" => {
            let name = find_flag_value(sub_args, &["--name", "--key"])
                .or_else(|| first_positional_after(sub_args, 2))
                .ok_or_else(|| (2, "missing --name <secret-key>".to_owned()))?;
            Ok(RequestSpec {
                method: "DELETE",
                path: format!(
                    "/v1/projects/{enc_r}/secrets/{}",
                    encode_path_segment(&name)
                ),
                body: None,
                tier: AdminMutationTier::Destructive,
                target_id: Some(r),
            })
        }
        other => Err((2, format!("unsupported secrets action '{other}'"))),
    }
}

pub async fn dispatch_control_plane_command(
    cmd: &str,
    sub_args: &[String],
    flags: &GlobalAdminFlags,
    auth_store: &AdminAuthStore,
) -> Result<Value, (i32, String)> {
    if cmd == "project" && sub_args.first().map(String::as_str) == Some("render-env") {
        let project_ref = sub_args
            .get(1)
            .ok_or_else(|| (2, "missing <project-ref>".to_owned()))?;
        let pg_host = sub_args.get(2).map(String::as_str).unwrap_or("127.0.0.1");
        let bundle =
            render_tenant_project_create_env(project_ref, pg_host, 5432).map_err(|e| (1, e))?;
        return serde_json::to_value(bundle).map_err(|e| (1, e.to_string()));
    }

    let (env_name, profile) = auth_store
        .resolve_credentials(flags.env.as_deref())
        .map_err(|e| (1, e))?
        .ok_or_else(|| {
            (
                1,
                format!(
                    "{cmd} commands require admin login. Run `supacloud-admin login` (or set SUPACLOUD_API_URL and SUPACLOUD_API_TOKEN)."
                ),
            )
        })?;

    let client = Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| (1, e.to_string()))?;

    if cmd == "platform" && sub_args.first().map(String::as_str) == Some("doctor") {
        let health_resp = client
            .get(format!("{}/health", profile.api_url))
            .bearer_auth(&profile.api_token)
            .send()
            .await
            .map_err(|e| (1, redact_sensitive_text(&e.to_string())))?;
        let health_ok = health_resp.status().is_success();
        let health: Value = health_resp.json().await.unwrap_or(Value::Null);
        let proj_resp = client
            .get(format!("{}/v1/projects", profile.api_url))
            .bearer_auth(&profile.api_token)
            .send()
            .await
            .map_err(|e| (1, redact_sensitive_text(&e.to_string())))?;
        let proj_ok = proj_resp.status().is_success();
        let projects: Value = proj_resp.json().await.unwrap_or(Value::Null);
        return Ok(json!({
            "ok": health_ok && proj_ok,
            "health": health,
            "projects": projects,
        }));
    }

    if cmd == "frontend"
        && sub_args.first().map(String::as_str) == Some("rollback")
        && find_flag_value(sub_args, &["--release_id", "--release-id"]).is_none()
    {
        let r = resolve_project_ref(sub_args, flags, 1)?;
        authorize_admin_execution(
            &env_name,
            AdminMutationTier::Destructive,
            Some(&r),
            flags.yes,
            flags.confirm_target.as_deref(),
        )
        .map_err(|e| (1, e))?;
        let dep_id = find_flag_value(sub_args, &["--id", "--deployment-id"])
            .unwrap_or_else(|| "web".to_owned());
        let enc_r = encode_path_segment(&r);
        let enc_id = encode_path_segment(&dep_id);
        let snap_resp = client
            .get(format!(
                "{}/v1/projects/{enc_r}/frontend/deployments/{enc_id}/rollback-release",
                profile.api_url
            ))
            .bearer_auth(&profile.api_token)
            .send()
            .await
            .map_err(|e| (1, redact_sensitive_text(&e.to_string())))?;
        let snap: Value = snap_resp.json().await.unwrap_or(Value::Null);
        let prev_id = snap
            .pointer("/previous_release/release_id")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                (
                    1,
                    "no previous release found in rollback-release".to_owned(),
                )
            })?
            .to_owned();
        let mut body = parse_json_payload_arg(sub_args)?;
        if let Some(obj) = body.as_object_mut() {
            if let Some(exp) = snap.get("active_activation_id").cloned() {
                obj.entry("expected_activation_id").or_insert(exp);
            }
            if let Some(exp_rel) = snap
                .pointer("/active_release/release_id")
                .or_else(|| snap.get("active_release_id"))
                .cloned()
            {
                obj.entry("expected_active_release_id").or_insert(exp_rel);
            }
        }
        let act_resp = client
            .post(format!(
                "{}/v1/projects/{enc_r}/frontend/deployments/{enc_id}/releases/{}/activate",
                profile.api_url,
                encode_path_segment(&prev_id)
            ))
            .bearer_auth(&profile.api_token)
            .json(&body)
            .send()
            .await
            .map_err(|e| (1, redact_sensitive_text(&e.to_string())))?;
        let status = act_resp.status().as_u16();
        let text = act_resp.text().await.unwrap_or_default();
        let resp_val: Value = serde_json::from_str(&text).unwrap_or_else(
            |_| json!({ "http_status": status, "raw": redact_sensitive_text(&text) }),
        );
        if status >= 400 {
            return Err((
                1,
                format!(
                    "HTTP {status}: {}",
                    redact_sensitive_text(&resp_val.to_string())
                ),
            ));
        }
        return Ok(resp_val);
    }

    let spec = match cmd {
        "project" => build_project_request(sub_args, flags)?,
        "platform" => build_platform_request(sub_args, flags)?,
        "gateway" => build_gateway_request(sub_args, flags)?,
        "frontend" => build_frontend_request(sub_args, flags)?,
        "secrets" | "secret" => build_secrets_request(sub_args, flags)?,
        other => return Err((2, format!("unknown command '{other}'"))),
    };

    authorize_admin_execution(
        &env_name,
        spec.tier,
        spec.target_id.as_deref(),
        flags.yes,
        flags.confirm_target.as_deref(),
    )
    .map_err(|e| (1, e))?;

    let url = format!("{}{}", profile.api_url, spec.path);
    let mut req = match spec.method {
        "GET" => client.get(&url),
        "POST" => client.post(&url),
        "PUT" => client.put(&url),
        "DELETE" => client.delete(&url),
        _ => return Err((2, format!("unsupported HTTP method {}", spec.method))),
    };
    if let Some(body) = spec.body {
        req = req.json(&body);
    }

    let resp = req
        .bearer_auth(&profile.api_token)
        .send()
        .await
        .map_err(|e| {
            (
                1,
                format!(
                    "control-plane HTTP request failed: {}",
                    redact_sensitive_text(&e.to_string())
                ),
            )
        })?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let body: Value = serde_json::from_str(&text)
        .unwrap_or_else(|_| json!({ "http_status": status, "raw": redact_sensitive_text(&text) }));
    if status >= 400 {
        return Err((
            1,
            format!(
                "HTTP {status}: {}",
                redact_sensitive_text(&body.to_string())
            ),
        ));
    }
    Ok(body)
}
