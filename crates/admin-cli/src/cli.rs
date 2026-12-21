//! `supacloud-admin` CLI command router & Model Context Protocol (MCP) JSON-RPC 2.0 stdio server.

use crate::ssh_transport::{execute_ssh_command, validate_ssh_fingerprint};
use crate::stores::{
    authorize_admin_execution, default_supacloud_config_dir, normalize_environment_name,
    AdminAuthStore, AdminHostEntry, AdminHostStore, AdminMutationTier,
};
use reqwest::Client;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::time::Duration;

pub const SUPACLOUD_ADMIN_VERSION: &str = "0.42.0-rust";

#[derive(Debug, Clone, Default)]
pub struct GlobalAdminFlags {
    pub env: Option<String>,
    pub json: bool,
    pub yes: bool,
    pub confirm_target: Option<String>,
    pub host_alias: Option<String>,
}

pub fn extract_global_flags(raw_args: &[String]) -> (GlobalAdminFlags, Vec<String>) {
    let mut flags = GlobalAdminFlags::default();
    let mut rest = Vec::new();
    let mut i = 0;
    while i < raw_args.len() {
        match raw_args[i].as_str() {
            "--json" => flags.json = true,
            "--yes" | "-y" => flags.yes = true,
            "--env" => {
                if let Some(v) = raw_args.get(i + 1) {
                    flags.env = Some(v.clone());
                    i += 2;
                    continue;
                }
            }
            "--confirm-target" => {
                if let Some(v) = raw_args.get(i + 1) {
                    flags.confirm_target = Some(v.clone());
                    i += 2;
                    continue;
                }
            }
            "--host" => {
                if let Some(v) = raw_args.get(i + 1) {
                    flags.host_alias = Some(v.clone());
                    i += 2;
                    continue;
                }
            }
            other => rest.push(other.to_owned()),
        }
        i += 1;
    }
    (flags, rest)
}

pub async fn run_admin_cli(raw_args: &[String]) -> i32 {
    let config_dir = default_supacloud_config_dir();
    run_admin_cli_with_dir(raw_args, &config_dir).await
}

pub async fn run_admin_cli_with_dir(raw_args: &[String], config_dir: &Path) -> i32 {
    if raw_args.iter().any(|a| a == "--version" || a == "-V") {
        println!("supacloud-admin {SUPACLOUD_ADMIN_VERSION}");
        return 0;
    }
    if raw_args.iter().any(|a| a == "--mcp" || a == "mcp") {
        return run_admin_mcp_stdio(config_dir);
    }

    let (flags, args) = extract_global_flags(raw_args);
    let cmd = args.first().map(String::as_str).unwrap_or("help");
    match dispatch_command(cmd, &args[args.len().min(1)..], &flags, config_dir).await {
        Ok(val) => {
            if flags.json {
                println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
            } else if let Some(msg) = val.get("message").and_then(Value::as_str) {
                println!("{msg}");
            } else {
                println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
            }
            0
        }
        Err((code, msg)) => {
            if flags.json {
                eprintln!("{}", json!({ "ok": false, "error": msg }));
            } else {
                eprintln!("supacloud-admin error: {msg}");
            }
            code
        }
    }
}

async fn dispatch_command(
    cmd: &str,
    sub_args: &[String],
    flags: &GlobalAdminFlags,
    config_dir: &Path,
) -> Result<Value, (i32, String)> {
    let auth_store = AdminAuthStore::new(config_dir);
    let host_store = AdminHostStore::new(config_dir);

    match cmd {
        "help" | "--help" | "-h" => Ok(json!({
            "message": "supacloud-admin (pure Rust)\n\nCommands:\n  login --api-url <url> --token <token> [--env <env>]\n  logout [--env <env>]\n  whoami [--env <env>]\n  host <add|list|use|remove>\n  project <list|get|pause|restore|health>\n  platform <status|doctor>\n  gateway <status|reload>\n  frontend <releases|rollback>\n  ssh <doctor|exec>\n  --mcp (run JSON-RPC 2.0 MCP stdio tool server)"
        })),
        "login" => {
            let mut api_url: Option<String> = None;
            let mut token: Option<String> = None;
            let mut i = 0;
            while i < sub_args.len() {
                match sub_args[i].as_str() {
                    "--api-url" | "--url" => {
                        api_url = sub_args.get(i + 1).cloned();
                        i += 2;
                        continue;
                    }
                    "--token" => {
                        token = sub_args.get(i + 1).cloned();
                        i += 2;
                        continue;
                    }
                    _ => {}
                }
                i += 1;
            }
            let url = api_url
                .or_else(|| std::env::var("SUPACLOUD_API_URL").ok())
                .ok_or_else(|| (2, "missing --api-url <url>".to_owned()))?;
            let tok = token
                .or_else(|| std::env::var("SUPACLOUD_API_TOKEN").ok())
                .ok_or_else(|| (2, "missing --token <token>".to_owned()))?;
            let env_name = normalize_environment_name(flags.env.as_deref()).map_err(|e| (2, e))?;
            auth_store
                .save_profile(&env_name, &url, &tok)
                .map_err(|e| (1, e))?;
            Ok(json!({
                "ok": true,
                "environment": env_name,
                "api_url": url,
                "message": format!("Saved admin credentials for environment '{env_name}'")
            }))
        }
        "logout" => {
            let env_name = normalize_environment_name(flags.env.as_deref()).map_err(|e| (2, e))?;
            let removed = auth_store.remove_profile(&env_name).map_err(|e| (1, e))?;
            Ok(json!({
                "ok": true,
                "environment": env_name,
                "removed": removed,
                "message": format!("Cleared admin credentials for '{env_name}'")
            }))
        }
        "whoami" => {
            let creds = auth_store
                .resolve_credentials(flags.env.as_deref())
                .map_err(|e| (1, e))?
                .ok_or_else(|| {
                    (
                        1,
                        "not logged in; run `supacloud-admin login --api-url <url> --token <token>`"
                            .to_owned(),
                    )
                })?;
            Ok(json!({
                "ok": true,
                "environment": creds.0,
                "api_url": creds.1.api_url,
                "token_redacted": format!("{}***", &creds.1.api_token.chars().take(4).collect::<String>()),
            }))
        }
        "host" => {
            let action = sub_args.first().map(String::as_str).unwrap_or("list");
            match action {
                "list" => {
                    let data = host_store.load().map_err(|e| (1, e))?;
                    Ok(serde_json::to_value(data).map_err(|e| (1, e.to_string()))?)
                }
                "add" => {
                    let mut alias: Option<String> = None;
                    let mut hostname: Option<String> = None;
                    let mut port: u16 = 22;
                    let mut user = "root".to_owned();
                    let mut fingerprint: Option<String> = None;
                    let mut identity_file: Option<String> = None;
                    let mut i = 1;
                    while i < sub_args.len() {
                        match sub_args[i].as_str() {
                            "--alias" => {
                                alias = sub_args.get(i + 1).cloned();
                                i += 2;
                                continue;
                            }
                            "--hostname" => {
                                hostname = sub_args.get(i + 1).cloned();
                                i += 2;
                                continue;
                            }
                            "--port" => {
                                if let Some(p) = sub_args.get(i + 1) {
                                    port =
                                        p.parse().map_err(|_| (2, "invalid --port".to_owned()))?;
                                    i += 2;
                                    continue;
                                }
                            }
                            "--user" => {
                                if let Some(u) = sub_args.get(i + 1) {
                                    user = u.clone();
                                    i += 2;
                                    continue;
                                }
                            }
                            "--fingerprint" => {
                                fingerprint = sub_args.get(i + 1).cloned();
                                i += 2;
                                continue;
                            }
                            "--identity-file" => {
                                identity_file = sub_args.get(i + 1).cloned();
                                i += 2;
                                continue;
                            }
                            _ => {}
                        }
                        i += 1;
                    }
                    let hostname =
                        hostname.ok_or_else(|| (2, "missing --hostname <host>".to_owned()))?;
                    let alias = alias.unwrap_or_else(|| hostname.clone());
                    let ssh_host_fingerprint = fingerprint
                        .or_else(|| std::env::var("SUPACLOUD_SSH_HOST_FINGERPRINT").ok())
                        .ok_or_else(|| {
                            (2, "missing --fingerprint SHA256:... (pinned host fingerprint required)".to_owned())
                        })?;
                    validate_ssh_fingerprint(&ssh_host_fingerprint).map_err(|e| (2, e))?;
                    let entry = AdminHostEntry {
                        alias: alias.clone(),
                        hostname,
                        port,
                        user,
                        ssh_host_fingerprint,
                        identity_file,
                    };
                    host_store.upsert_host(entry).map_err(|e| (1, e))?;
                    Ok(json!({ "ok": true, "alias": alias }))
                }
                "use" => {
                    let alias = sub_args
                        .get(1)
                        .ok_or_else(|| (2, "usage: supacloud-admin host use <alias>".to_owned()))?;
                    host_store.set_active(alias).map_err(|e| (1, e))?;
                    Ok(json!({ "ok": true, "active_host": alias }))
                }
                "remove" => {
                    let alias = sub_args.get(1).ok_or_else(|| {
                        (2, "usage: supacloud-admin host remove <alias>".to_owned())
                    })?;
                    let removed = host_store.remove_host(alias).map_err(|e| (1, e))?;
                    Ok(json!({ "ok": true, "removed": removed }))
                }
                other => Err((2, format!("unknown host action '{other}'"))),
            }
        }
        "project" | "platform" | "gateway" | "frontend" => {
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

            let action = sub_args.first().map(String::as_str).unwrap_or("status");
            let client = Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .map_err(|e| (1, e.to_string()))?;

            let (method, path, tier, target_id) = match (cmd, action) {
                ("project", "list") => (
                    "GET",
                    "/v1/projects".to_owned(),
                    AdminMutationTier::ReadOnly,
                    None,
                ),
                ("project", "get") => {
                    let r = sub_args
                        .get(1)
                        .ok_or_else(|| (2, "missing <project-ref>".to_owned()))?;
                    (
                        "GET",
                        format!("/v1/projects/{r}"),
                        AdminMutationTier::ReadOnly,
                        None,
                    )
                }
                ("project", "health") => {
                    let r = sub_args
                        .get(1)
                        .ok_or_else(|| (2, "missing <project-ref>".to_owned()))?;
                    (
                        "GET",
                        format!("/v1/projects/{r}/health"),
                        AdminMutationTier::ReadOnly,
                        None,
                    )
                }
                ("project", "pause") => {
                    let r = sub_args
                        .get(1)
                        .ok_or_else(|| (2, "missing <project-ref>".to_owned()))?;
                    (
                        "POST",
                        format!("/v1/projects/{r}/pause"),
                        AdminMutationTier::Destructive,
                        Some(r.as_str()),
                    )
                }
                ("project", "restore") => {
                    let r = sub_args
                        .get(1)
                        .ok_or_else(|| (2, "missing <project-ref>".to_owned()))?;
                    (
                        "POST",
                        format!("/v1/projects/{r}/restore"),
                        AdminMutationTier::Mutating,
                        Some(r.as_str()),
                    )
                }
                ("platform", "status" | "health") => (
                    "GET",
                    "/health".to_owned(),
                    AdminMutationTier::ReadOnly,
                    None,
                ),
                ("platform", "doctor") => (
                    "GET",
                    "/v1/system/doctor".to_owned(),
                    AdminMutationTier::ReadOnly,
                    None,
                ),
                ("gateway", "status") => (
                    "GET",
                    "/v1/system/gateway/status".to_owned(),
                    AdminMutationTier::ReadOnly,
                    None,
                ),
                ("gateway", "reload") => (
                    "POST",
                    "/v1/system/gateway/reload".to_owned(),
                    AdminMutationTier::Mutating,
                    None,
                ),
                ("frontend", "releases") => {
                    let r = sub_args
                        .get(1)
                        .ok_or_else(|| (2, "missing <project-ref>".to_owned()))?;
                    (
                        "GET",
                        format!("/v1/projects/{r}/frontend/releases"),
                        AdminMutationTier::ReadOnly,
                        None,
                    )
                }
                ("frontend", "rollback") => {
                    let r = sub_args
                        .get(1)
                        .ok_or_else(|| (2, "missing <project-ref>".to_owned()))?;
                    (
                        "POST",
                        format!("/v1/projects/{r}/frontend/rollback"),
                        AdminMutationTier::Destructive,
                        Some(r.as_str()),
                    )
                }
                _ => return Err((2, format!("unsupported {cmd} action '{action}'"))),
            };

            authorize_admin_execution(
                &env_name,
                tier,
                target_id,
                flags.yes,
                flags.confirm_target.as_deref(),
            )
            .map_err(|e| (1, e))?;

            let url = format!("{}{}", profile.api_url, path);
            let req = if method == "POST" {
                client.post(&url).json(&json!({}))
            } else {
                client.get(&url)
            };
            let resp = req
                .bearer_auth(&profile.api_token)
                .send()
                .await
                .map_err(|e| (1, format!("control-plane HTTP request failed: {e}")))?;
            let status = resp.status().as_u16();
            let body: Value = resp
                .json()
                .await
                .unwrap_or_else(|_| json!({ "http_status": status }));
            if status >= 400 {
                return Err((1, format!("HTTP {status}: {body}")));
            }
            Ok(body)
        }
        "ssh" => {
            let data = host_store.load().map_err(|e| (1, e))?;
            let alias = flags
                .host_alias
                .as_deref()
                .or(data.active_host.as_deref())
                .ok_or_else(|| {
                    (
                        1,
                        "no active SSH host configured; run `supacloud-admin host add`".to_owned(),
                    )
                })?;
            let host = data
                .hosts
                .get(alias)
                .ok_or_else(|| (1, format!("host '{alias}' not found")))?;
            let action = sub_args.first().map(String::as_str).unwrap_or("doctor");
            let remote_cmd: Vec<String> = match action {
                "doctor" => vec![
                    "supacloudctl".to_owned(),
                    "status".to_owned(),
                    "--json".to_owned(),
                ],
                "exec" => {
                    if sub_args.len() < 2 {
                        return Err((2, "usage: supacloud-admin ssh exec <command...>".to_owned()));
                    }
                    let env_name =
                        normalize_environment_name(flags.env.as_deref()).map_err(|e| (2, e))?;
                    authorize_admin_execution(
                        &env_name,
                        AdminMutationTier::Mutating,
                        Some(alias),
                        flags.yes,
                        flags.confirm_target.as_deref(),
                    )
                    .map_err(|e| (1, e))?;
                    sub_args[1..].to_vec()
                }
                other => return Err((2, format!("unknown ssh action '{other}'"))),
            };
            let (code, stdout, stderr) =
                execute_ssh_command(host, None, &remote_cmd).map_err(|e| (1, e))?;
            if code != 0 {
                return Err((code, format!("SSH exited with {code}: {stderr}")));
            }
            Ok(json!({ "ok": true, "host": alias, "stdout": stdout.trim() }))
        }
        other => Err((2, format!("unknown command '{other}'"))),
    }
}

pub fn handle_admin_mcp_request(req: &Value, config_dir: &Path) -> Option<Value> {
    let method = req.get("method")?.as_str()?;
    let id = req.get("id").cloned();
    if method.starts_with("notifications/") {
        return None;
    }
    let id_val = id.unwrap_or(Value::Null);
    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2024-11-05",
            "capabilities": { "tools": {} },
            "serverInfo": {
                "name": "supacloud-admin",
                "version": SUPACLOUD_ADMIN_VERSION
            }
        }),
        "ping" => json!({}),
        "tools/list" => json!({
            "tools": [
                {
                    "name": "admin_whoami",
                    "description": "Inspect active SupaCloud admin environment and redacted API credentials",
                    "inputSchema": { "type": "object", "properties": { "env": { "type": "string" } } }
                },
                {
                    "name": "admin_host_list",
                    "description": "List pinned SSH operator hosts in the local admin inventory",
                    "inputSchema": { "type": "object", "properties": {} }
                }
            ]
        }),
        "tools/call" => {
            let name = req
                .pointer("/params/name")
                .and_then(Value::as_str)
                .unwrap_or("");
            match name {
                "admin_whoami" => {
                    let store = AdminAuthStore::new(config_dir);
                    let env_arg = req.pointer("/params/arguments/env").and_then(Value::as_str);
                    match store.resolve_credentials(env_arg) {
                        Ok(Some((env_name, prof))) => json!({
                            "content": [{ "type": "text", "text": json!({ "environment": env_name, "api_url": prof.api_url }).to_string() }]
                        }),
                        Ok(None) => json!({
                            "isError": true,
                            "content": [{ "type": "text", "text": "admin credentials not configured" }]
                        }),
                        Err(e) => json!({
                            "isError": true,
                            "content": [{ "type": "text", "text": e }]
                        }),
                    }
                }
                "admin_host_list" => {
                    let store = AdminHostStore::new(config_dir);
                    match store.load() {
                        Ok(data) => json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&data).unwrap_or_default() }]
                        }),
                        Err(e) => json!({
                            "isError": true,
                            "content": [{ "type": "text", "text": e }]
                        }),
                    }
                }
                other => json!({
                    "isError": true,
                    "content": [{ "type": "text", "text": format!("unknown admin tool '{other}'") }]
                }),
            }
        }
        _ => {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            }));
        }
    };
    Some(json!({
        "jsonrpc": "2.0",
        "id": id_val,
        "result": result
    }))
}

fn run_admin_mcp_stdio(config_dir: &Path) -> i32 {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    for line in stdin.lock().lines() {
        let Ok(raw) = line else { break };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(resp) = handle_admin_mcp_request(&req, config_dir) {
            let _ = writeln!(stdout, "{resp}");
            let _ = stdout.flush();
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh_transport::build_openssh_command_args;

    #[tokio::test]
    async fn stores_0600_credentials_enforces_prod_guard_and_serves_mcp() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();

        let code = run_admin_cli_with_dir(
            &[
                "login".to_owned(),
                "--api-url".to_owned(),
                "https://cloud.example.com".to_owned(),
                "--token".to_owned(),
                "sbp_secret_123456".to_owned(),
                "--env".to_owned(),
                "production".to_owned(),
                "--json".to_owned(),
            ],
            dir,
        )
        .await;
        assert_eq!(code, 0);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join("admin-auth.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Destructive production pause without --yes / --confirm-target must fail closed!
        let fail_code = run_admin_cli_with_dir(
            &[
                "project".to_owned(),
                "pause".to_owned(),
                "proj-prod-1".to_owned(),
            ],
            dir,
        )
        .await;
        assert_ne!(fail_code, 0);

        // Validate SSH fingerprint & OpenSSH argument builder
        let fp = "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU";
        let entry = AdminHostEntry {
            alias: "edge-1".to_owned(),
            hostname: "10.20.30.40".to_owned(),
            port: 2222,
            user: "ops".to_owned(),
            ssh_host_fingerprint: fp.to_owned(),
            identity_file: None,
        };
        let ssh_argv = build_openssh_command_args(
            &entry,
            None,
            &["supacloudctl".to_owned(), "status".to_owned()],
        )
        .unwrap();
        assert!(ssh_argv.contains(&"BatchMode=yes".to_owned()));
        assert!(ssh_argv.contains(&"StrictHostKeyChecking=yes".to_owned()));

        // MCP tools/list check
        let mcp_resp = handle_admin_mcp_request(
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
            dir,
        )
        .unwrap();
        assert_eq!(mcp_resp["result"]["tools"].as_array().unwrap().len(), 2);
    }
}
