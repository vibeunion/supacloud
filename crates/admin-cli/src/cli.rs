//! `supacloud-admin` CLI command router & Model Context Protocol (MCP) JSON-RPC 2.0 stdio server.

use crate::control_plane::{
    build_status_report, dispatch_control_plane_command, extract_global_flags,
    render_admin_completion, GlobalAdminFlags,
};
use crate::ops_workflows::{
    build_batch_ssh_diagnostic_plan, build_pg18_logical_backup_plan,
    render_tenant_project_create_env, LogicalBackupMode,
};
use crate::ssh_transport::{execute_ssh_command, redact_sensitive_text, validate_ssh_fingerprint};
use crate::stores::{
    authorize_admin_execution, default_supacloud_config_dir, normalize_environment_name,
    AdminAuthStore, AdminHostEntry, AdminHostStore, AdminMutationTier,
};
use crate::upgrade_bundle::{
    pack_local_upgrade_bundle, plan_resumable_bundle_transfer, verify_local_upgrade_bundle,
    LocalUpgradeBundleManifest, DEFAULT_TRANSFER_CHUNK_BYTES,
};
use serde_json::{json, Value};
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

pub const SUPACLOUD_ADMIN_VERSION: &str = "0.44.5";

pub async fn run_admin_cli(raw_args: &[String]) -> i32 {
    let config_dir = default_supacloud_config_dir();
    run_admin_cli_with_dir(raw_args, &config_dir).await
}

pub async fn run_admin_cli_with_dir(raw_args: &[String], config_dir: &Path) -> i32 {
    if raw_args.len() == 1 && matches!(raw_args[0].as_str(), "--version" | "-V" | "-v") {
        println!("{SUPACLOUD_ADMIN_VERSION}");
        return 0;
    }

    let (flags, args) = extract_global_flags(raw_args);
    let cmd = args.first().map(String::as_str).unwrap_or("help");
    let sub_args = &args[args.len().min(1)..];

    if cmd == "--mcp" {
        return run_admin_mcp_stdio(config_dir);
    }
    if cmd == "mcp" {
        let action = sub_args.first().map(String::as_str).unwrap_or("serve");
        return match action {
            "config" => {
                let cfg = json!({
                    "mcpServers": {
                        "supacloud-admin": {
                            "command": "supacloud-admin",
                            "args": ["mcp", "serve"]
                        }
                    }
                });
                println!("{}", serde_json::to_string_pretty(&cfg).unwrap_or_default());
                0
            }
            "serve" => run_admin_mcp_stdio(config_dir),
            other => {
                eprintln!(
                    "supacloud-admin error: unknown mcp action '{other}' (expected serve|config)"
                );
                2
            }
        };
    }

    match dispatch_command(cmd, sub_args, &flags, config_dir).await {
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
            let safe_msg = redact_sensitive_text(&msg);
            if flags.json {
                eprintln!("{}", json!({ "ok": false, "error": safe_msg }));
            } else {
                eprintln!("supacloud-admin error: {safe_msg}");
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
            "message": "supacloud-admin (pure Rust)\n\nCommands:\n  status [--env <env>]\n  login [--api-url <url>] [--token <token> | --token-stdin | --device] [--env <env>]\n  logout [--env <env> | --all]\n  whoami [--env <env> | --all]\n  host <add|list|use|remove>\n  bundle <pack|verify|plan-resume>\n  backup <plan-dump|plan-restore>\n  project <list|endpoints|get|project_endpoints|health|logs|api_keys|settings|update_settings|tasks|task_retry|services|service_status|service_action|network_restrictions|set_network_restrictions|create|bootstrap|pause|restore|restart|delete|render-env>\n  platform <status|health|doctor|system|settings|get_setting|effective_settings|set_settings|logs|service_control|runtimes_reconcile|gc|gc_run|upgrade_trigger|upgrade_status|backups|create_backup|switchover|reload_node|replicas|organizations|organization>\n  gateway <status|reload|routes|create_route|upsert_route|delete_route|config|custom_hostname|certificate|set_certificate|issue_certificate|deploy_certificate|rebuild>\n  frontend <releases|deployments|get|create|delete|logs|add_domain|remove_domain|frameworks|rollback>\n  secrets <list|upsert|delete>\n  ssh <ping|versions|doctor|diagnose-plan|exec>\n  completion <bash|zsh|fish>\n  mcp [serve|config]"
        })),
        "status" => build_status_report(&auth_store, &host_store, flags),
        "completion" => {
            let shell = sub_args.first().map(String::as_str).unwrap_or("bash");
            let script = render_admin_completion(shell)?;
            Ok(json!({ "ok": true, "shell": shell, "message": script }))
        }
        "login" => {
            let mut api_url: Option<String> = None;
            let mut token: Option<String> = None;
            let use_stdin = sub_args
                .iter()
                .any(|a| a == "--token-stdin" || a == "--token_stdin");
            let use_device = sub_args.iter().any(|a| a == "--device");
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
                .ok_or_else(|| (2, "missing --api-url <url>".to_owned()))?
                .trim_end_matches('/')
                .to_owned();
            let tok = if use_device {
                let client = reqwest::Client::builder()
                    .timeout(std::time::Duration::from_secs(30))
                    .build()
                    .map_err(|e| (1, e.to_string()))?;
                let start: Value = client
                    .post(format!("{url}/auth/cli/device"))
                    .json(&json!({ "client": "supacloud-admin", "scope": "admin" }))
                    .send()
                    .await
                    .map_err(|e| (1, format!("device login failed: {e}")))?
                    .json()
                    .await
                    .map_err(|e| (1, e.to_string()))?;
                let device_code = start
                    .get("device_code")
                    .or_else(|| start.get("deviceCode"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| (1, format!("invalid device login response: {start}")))?
                    .to_owned();
                let user_code = start
                    .get("user_code")
                    .or_else(|| start.get("userCode"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let verify_url = start
                    .get("verification_uri_complete")
                    .or_else(|| start.get("verification_uri"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                eprintln!("Open {verify_url} and enter code: {user_code}");
                let interval = start
                    .get("interval")
                    .and_then(Value::as_u64)
                    .unwrap_or(2)
                    .clamp(1, 10);
                let mut found: Option<String> = None;
                for _ in 0..60 {
                    tokio::time::sleep(std::time::Duration::from_secs(interval)).await;
                    let resp = client
                        .post(format!("{url}/auth/cli/device/poll"))
                        .json(&json!({ "device_code": device_code }))
                        .send()
                        .await
                        .map_err(|e| (1, e.to_string()))?;
                    let st = resp.status().as_u16();
                    let body: Value = resp.json().await.unwrap_or_default();
                    if let Some(t) = body
                        .get("token")
                        .or_else(|| body.get("access_token"))
                        .or_else(|| body.get("apiToken"))
                        .and_then(Value::as_str)
                    {
                        found = Some(t.to_owned());
                        break;
                    }
                    if st >= 400 && st != 428 {
                        return Err((1, format!("device login failed (HTTP {st}): {body}")));
                    }
                }
                found.ok_or_else(|| (1, "device login timed out".to_owned()))?
            } else if use_stdin {
                use std::io::Read;
                let mut buf = String::new();
                io::stdin()
                    .read_to_string(&mut buf)
                    .map_err(|e| (2, format!("failed reading token from stdin: {e}")))?;
                let trimmed = buf.trim().to_owned();
                if trimmed.is_empty() {
                    return Err((2, "empty token received from stdin".to_owned()));
                }
                trimmed
            } else {
                token
                    .or_else(|| std::env::var("SUPACLOUD_API_TOKEN").ok())
                    .ok_or_else(|| {
                        (
                            2,
                            "missing --token <token> (or --token-stdin / --device)".to_owned(),
                        )
                    })?
            };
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
            let all = sub_args.iter().any(|a| a == "--all");
            if let Ok(Some((_, prof))) = auth_store.resolve_credentials(flags.env.as_deref()) {
                if let Ok(client) = reqwest::Client::builder()
                    .timeout(std::time::Duration::from_secs(10))
                    .build()
                {
                    let _ = client
                        .post(format!("{}/auth/cli/logout", prof.api_url))
                        .bearer_auth(&prof.api_token)
                        .json(&json!({}))
                        .send()
                        .await;
                }
            }
            if all {
                let removed = auth_store.clear_all().map_err(|e| (1, e))?;
                return Ok(json!({
                    "ok": true,
                    "all": true,
                    "removed": removed,
                    "message": "Cleared all admin credentials"
                }));
            }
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
            if sub_args.iter().any(|a| a == "--all") {
                let data = auth_store.load().map_err(|e| (1, e))?;
                let profiles: Vec<Value> = data
                    .profiles
                    .iter()
                    .map(|(env, p)| {
                        let preview: String = p.api_token.chars().take(4).collect();
                        json!({
                            "environment": env,
                            "active": data.active_env.as_deref() == Some(env.as_str()),
                            "api_url": p.api_url,
                            "token_redacted": format!("{preview}***"),
                            "updated_at": p.updated_at,
                        })
                    })
                    .collect();
                return Ok(json!({ "ok": true, "profiles": profiles }));
            }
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
        "bundle" => {
            let action = sub_args.first().map(String::as_str).unwrap_or("help");
            match action {
                "pack" => {
                    let mut source_dir = PathBuf::new();
                    let mut version = String::new();
                    let mut out_payload = PathBuf::new();
                    let mut out_manifest: Option<PathBuf> = None;
                    let mut chunk_bytes = DEFAULT_TRANSFER_CHUNK_BYTES;
                    let mut i = 1;
                    while i < sub_args.len() {
                        match sub_args[i].as_str() {
                            "--source" => {
                                source_dir =
                                    PathBuf::from(sub_args.get(i + 1).cloned().unwrap_or_default());
                                i += 2;
                                continue;
                            }
                            "--version" => {
                                version = sub_args.get(i + 1).cloned().unwrap_or_default();
                                i += 2;
                                continue;
                            }
                            "--output" => {
                                out_payload =
                                    PathBuf::from(sub_args.get(i + 1).cloned().unwrap_or_default());
                                i += 2;
                                continue;
                            }
                            "--manifest" => {
                                out_manifest = sub_args.get(i + 1).map(PathBuf::from);
                                i += 2;
                                continue;
                            }
                            "--chunk-bytes" => {
                                chunk_bytes = sub_args
                                    .get(i + 1)
                                    .and_then(|v| v.parse().ok())
                                    .unwrap_or(DEFAULT_TRANSFER_CHUNK_BYTES);
                                i += 2;
                                continue;
                            }
                            _ => {}
                        }
                        i += 1;
                    }
                    let manifest =
                        pack_local_upgrade_bundle(&source_dir, &version, &out_payload, chunk_bytes)
                            .map_err(|e| (1, e))?;
                    if let Some(mp) = out_manifest {
                        let json_bytes =
                            serde_json::to_vec_pretty(&manifest).map_err(|e| (1, e.to_string()))?;
                        fs::write(&mp, json_bytes).map_err(|e| (1, e.to_string()))?;
                    }
                    serde_json::to_value(manifest).map_err(|e| (1, e.to_string()))
                }
                "verify" => {
                    let manifest_path = sub_args
                        .get(1)
                        .ok_or_else(|| (2, "missing <manifest.json>".to_owned()))?;
                    let payload_path = sub_args
                        .get(2)
                        .ok_or_else(|| (2, "missing <bundle.gz>".to_owned()))?;
                    let raw = fs::read_to_string(manifest_path).map_err(|e| (1, e.to_string()))?;
                    let manifest: LocalUpgradeBundleManifest =
                        serde_json::from_str(&raw).map_err(|e| (1, e.to_string()))?;
                    verify_local_upgrade_bundle(&manifest, Path::new(payload_path))
                        .map_err(|e| (1, e))?;
                    Ok(json!({
                        "ok": true,
                        "releaseVersion": manifest.release_version,
                        "filesVerified": manifest.files.len(),
                        "chunksVerified": manifest.chunks.len(),
                    }))
                }
                "plan-resume" => {
                    let manifest_path = sub_args
                        .get(1)
                        .ok_or_else(|| (2, "missing <manifest.json>".to_owned()))?;
                    let have_csv = sub_args.get(2).cloned().unwrap_or_default();
                    let raw = fs::read_to_string(manifest_path).map_err(|e| (1, e.to_string()))?;
                    let manifest: LocalUpgradeBundleManifest =
                        serde_json::from_str(&raw).map_err(|e| (1, e.to_string()))?;
                    let have: Vec<String> = have_csv
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .collect();
                    let plan = plan_resumable_bundle_transfer(
                        &manifest,
                        &have,
                        "/var/lib/supacloud/offline-center/staging",
                    );
                    serde_json::to_value(plan).map_err(|e| (1, e.to_string()))
                }
                other => Err((2, format!("unknown bundle action '{other}'"))),
            }
        }
        "backup" => {
            let action = sub_args.first().map(String::as_str).unwrap_or("plan-dump");
            let mode = match action {
                "plan-dump" => LogicalBackupMode::Dump,
                "plan-restore" => LogicalBackupMode::Restore,
                other => return Err((2, format!("unknown backup action '{other}'"))),
            };
            let project_ref = sub_args
                .get(1)
                .ok_or_else(|| (2, "missing <project-ref>".to_owned()))?;
            let db_uri = sub_args
                .get(2)
                .ok_or_else(|| (2, "missing <db-uri>".to_owned()))?;
            let archive_path = sub_args
                .get(3)
                .ok_or_else(|| (2, "missing <archive.dump>".to_owned()))?;
            let plan = build_pg18_logical_backup_plan(
                mode,
                project_ref,
                db_uri,
                archive_path,
                &["public".to_owned(), "storage".to_owned()],
            )
            .map_err(|e| (1, e))?;
            serde_json::to_value(plan).map_err(|e| (1, e.to_string()))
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
                            "--alias" | "--name" => {
                                alias = sub_args.get(i + 1).cloned();
                                i += 2;
                                continue;
                            }
                            "--hostname" | "--host" => {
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
                            "--identity-file" | "--key" => {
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
                            (
                                2,
                                "missing --fingerprint SHA256:... (pinned host fingerprint required)"
                                    .to_owned(),
                            )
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
        "project" | "platform" | "gateway" | "frontend" | "secrets" | "secret" => {
            dispatch_control_plane_command(cmd, sub_args, flags, &auth_store).await
        }
        "ssh" => {
            let action = sub_args.first().map(String::as_str).unwrap_or("doctor");
            if action == "diagnose-plan" {
                let probes = build_batch_ssh_diagnostic_plan();
                return Ok(json!({ "ok": true, "probes": probes }));
            }
            let host = host_store
                .resolve_active_or_env(flags.host_alias.as_deref())
                .map_err(|e| (1, e))?;
            let alias = host.alias.clone();
            let remote_cmd: Vec<String> = match action {
                "ping" => vec!["true".to_owned()],
                "versions" => vec!["supacloud-platformd".to_owned(), "--version".to_owned()],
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
                        Some(&alias),
                        flags.yes,
                        flags.confirm_target.as_deref(),
                    )
                    .map_err(|e| (1, e))?;
                    sub_args[1..].to_vec()
                }
                other => return Err((2, format!("unknown ssh action '{other}'"))),
            };
            let (code, stdout, stderr) =
                execute_ssh_command(&host, None, &remote_cmd).map_err(|e| (1, e))?;
            if code != 0 {
                return Err((
                    code,
                    format!("SSH exited with {code}: {}", redact_sensitive_text(&stderr)),
                ));
            }
            Ok(json!({
                "ok": true,
                "host": alias,
                "stdout": redact_sensitive_text(stdout.trim())
            }))
        }
        other => Err((2, format!("unknown command '{other}'"))),
    }
}

pub fn handle_admin_mcp_request(req: &Value, config_dir: &Path) -> Option<Value> {
    let method = req.get("method")?.as_str()?;
    let id = req.get("id").cloned();
    // JSON-RPC 2.0：没有 id 的消息是通知，任何情况下都不得回复（包括未知方法）。
    if method.starts_with("notifications/") || id.is_none() {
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
                },
                {
                    "name": "admin_ssh_diagnose_plan",
                    "description": "Build the PG18, systemd, and :9005 Edge Supervisor batch SSH diagnostic probe matrix",
                    "inputSchema": { "type": "object", "properties": {} }
                },
                {
                    "name": "admin_project_render_env",
                    "description": "Mint isolated PG18 tenant credentials, loopback port, and Postrust env bundle",
                    "inputSchema": {
                        "type": "object",
                        "required": ["projectRef"],
                        "properties": {
                            "projectRef": { "type": "string" },
                            "pgHost": { "type": "string" }
                        }
                    }
                },
                {
                    "name": "admin_logical_backup_plan",
                    "description": "Build zero-shell-interpolation PG18 pg_dump / pg_restore argument plan",
                    "inputSchema": {
                        "type": "object",
                        "required": ["mode", "projectRef", "dbUri", "archivePath"],
                        "properties": {
                            "mode": { "type": "string", "enum": ["dump", "restore"] },
                            "projectRef": { "type": "string" },
                            "dbUri": { "type": "string" },
                            "archivePath": { "type": "string" }
                        }
                    }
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
                "admin_ssh_diagnose_plan" => json!({
                    "content": [{ "type": "text", "text": serde_json::to_string(&build_batch_ssh_diagnostic_plan()).unwrap_or_default() }]
                }),
                "admin_project_render_env" => {
                    let proj = req
                        .pointer("/params/arguments/projectRef")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let host = req
                        .pointer("/params/arguments/pgHost")
                        .and_then(Value::as_str)
                        .unwrap_or("127.0.0.1");
                    match render_tenant_project_create_env(proj, host, 5432) {
                        Ok(bundle) => json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&bundle).unwrap_or_default() }]
                        }),
                        Err(e) => json!({
                            "isError": true,
                            "content": [{ "type": "text", "text": e }]
                        }),
                    }
                }
                "admin_logical_backup_plan" => {
                    let mode_raw = req
                        .pointer("/params/arguments/mode")
                        .and_then(Value::as_str)
                        .unwrap_or("dump");
                    let mode = if mode_raw == "restore" {
                        LogicalBackupMode::Restore
                    } else {
                        LogicalBackupMode::Dump
                    };
                    let proj = req
                        .pointer("/params/arguments/projectRef")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let uri = req
                        .pointer("/params/arguments/dbUri")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let archive = req
                        .pointer("/params/arguments/archivePath")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    match build_pg18_logical_backup_plan(
                        mode,
                        proj,
                        uri,
                        archive,
                        &["public".to_owned(), "storage".to_owned()],
                    ) {
                        Ok(plan) => json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&plan).unwrap_or_default() }]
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
        let req = match serde_json::from_str::<Value>(trimmed) {
            Ok(req) => req,
            Err(error) => {
                // JSON-RPC 2.0：解析失败必须回复 -32700（id 为 null），而不是静默丢弃。
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {error}") }
                });
                let _ = writeln!(stdout, "{resp}");
                let _ = stdout.flush();
                continue;
            }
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
    async fn stores_0600_credentials_packs_resumable_bundles_and_serves_mcp() {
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

        // Test air-gapped bundle pack + verify + resumable transfer plan
        let release_src = dir.join("release-src");
        fs::create_dir_all(&release_src).unwrap();
        fs::write(release_src.join("supacloud-platformd"), vec![0x7f; 90_000]).unwrap();
        let bundle_gz = dir.join("bundle.gz");
        let manifest =
            pack_local_upgrade_bundle(&release_src, "0.42.0", &bundle_gz, 65_536).unwrap();
        verify_local_upgrade_bundle(&manifest, &bundle_gz).unwrap();
        let resume =
            plan_resumable_bundle_transfer(&manifest, &[], "/var/lib/supacloud/offline-center");
        assert_eq!(resume.missing_chunk_indices.len(), manifest.chunks.len());

        // Test tenant project env & PG18 logical backup planner
        let tenant_env = render_tenant_project_create_env("acme_prod", "127.0.0.1", 5432).unwrap();
        assert_eq!(tenant_env.db_name, "supacloud_acme_prod");
        let backup = build_pg18_logical_backup_plan(
            LogicalBackupMode::Dump,
            "acme_prod",
            "postgresql://postgres@127.0.0.1:5432/supacloud_acme_prod",
            "/var/backups/acme_prod.dump",
            &["public".to_owned()],
        )
        .unwrap();
        assert_eq!(backup.binary, "pg_dump");

        let mcp_resp = handle_admin_mcp_request(
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
            dir,
        )
        .unwrap();
        assert_eq!(mcp_resp["result"]["tools"].as_array().unwrap().len(), 5);
    }

    #[tokio::test]
    async fn exercises_control_plane_http_routes_guards_and_redaction() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut seen = Vec::new();
            for _ in 0..5 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("").to_owned();
                seen.push(first_line.clone());
                let body = json!({ "ok": true, "echo": first_line }).to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
            seen
        });

        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let api_url = format!("http://{addr}");
        let args = |xs: &[&str]| xs.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();

        assert_eq!(
            run_admin_cli_with_dir(
                &args(&[
                    "login",
                    "--api-url",
                    &api_url,
                    "--token",
                    "sbp_test_token_123",
                    "--env",
                    "staging",
                    "--json"
                ]),
                dir
            )
            .await,
            0
        );
        assert_eq!(run_admin_cli_with_dir(&args(&["--version"]), dir).await, 0);
        assert_eq!(
            run_admin_cli_with_dir(&args(&["status", "--json"]), dir).await,
            0
        );
        assert_eq!(
            run_admin_cli_with_dir(&args(&["completion", "bash"]), dir).await,
            0
        );
        assert_eq!(
            run_admin_cli_with_dir(&args(&["project", "list", "--json"]), dir).await,
            0
        );
        assert_eq!(
            run_admin_cli_with_dir(
                &args(&[
                    "project",
                    "set_network_restrictions",
                    "--ref",
                    "acme_stg",
                    "--allowed-cidrs",
                    "10.0.0.0/8,192.168.1.0/24",
                    "--json"
                ]),
                dir
            )
            .await,
            0
        );
        assert_eq!(
            run_admin_cli_with_dir(&args(&["platform", "effective_settings", "--json"]), dir).await,
            0
        );
        assert_eq!(
            run_admin_cli_with_dir(
                &args(&[
                    "platform",
                    "upgrade_trigger",
                    "--version",
                    "0.172.3",
                    "--json"
                ]),
                dir
            )
            .await,
            0
        );
        assert_eq!(
            run_admin_cli_with_dir(
                &args(&[
                    "gateway",
                    "upsert_route",
                    "--ref",
                    "acme_stg",
                    "--route_id",
                    "api",
                    "--hosts",
                    "api.example.com",
                    "--paths",
                    "/*",
                    "--upstream",
                    "127.0.0.1:9112",
                    "--json"
                ]),
                dir
            )
            .await,
            0
        );

        let seen = server.await.unwrap();
        assert!(seen.iter().any(|l| l.starts_with("GET /v1/projects ")));
        assert!(seen
            .iter()
            .any(|l| l.starts_with("PUT /v1/projects/acme_stg/network-restrictions ")));
        assert!(seen
            .iter()
            .any(|l| l.starts_with("GET /v1/platform/settings/runtime/effective ")));
        assert!(seen
            .iter()
            .any(|l| l.starts_with("POST /v1/system/upgrades ")));
        assert!(seen
            .iter()
            .any(|l| l.starts_with("PUT /v1/projects/acme_stg/gateway/routes/api ")));

        let ro_err = crate::stores::authorize_admin_execution_with_read_only(
            "staging",
            AdminMutationTier::Mutating,
            Some("acme_stg"),
            true,
            None,
            true,
        );
        assert!(ro_err.is_err());

        let redacted = redact_sensitive_text(
            "failed SUPACLOUD_API_TOKEN=secret123 DATABASE_URL=postgresql://admin:pw@db/app",
        );
        assert!(!redacted.contains("secret123"));
        assert!(!redacted.contains("admin:pw"));
        assert!(redacted.contains("[REDACTED]"));
    }
}
