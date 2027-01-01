//! Native project-scoped `supacloud-cli` command router & MCP (`2024-11-05`) JSON-RPC 2.0 tool server.

use crate::auth_commands::{
    build_mcp_config_json, run_login_command, run_logout_command, run_open_command,
    run_remote_mcp_stdio_proxy, run_whoami_command,
};
use crate::compiler_bridge::{resolve_supacloud_compiler, run_app_subcommand};
use crate::control_plane::run_project_resource_command;
use crate::frontend_deploy::run_project_deploy_command;
use crate::jsonc_context::{
    audit_public_build_env, default_cli_home_dir, discover_project_context_with_flags,
    extract_global_cli_flags, load_cli_token, parse_jsonc_value,
};
use crate::model_pull::run_model_subcommand;
use crate::release_ops::{
    render_cli_completion, run_ai_command, run_deploy_init, run_edge_functions_command,
    run_lite_forwarding, run_release_command, run_remote_dev_command, run_workspace_command,
};
use crate::services_commands::run_services_command;
use crate::toolchain::{
    build_frontend_release_manifest, build_graduation_plan, run_hosted_compat_preflight,
    scaffold_pgmq_job_slice, scaffold_vertical_slice,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

pub const SUPACLOUD_CLI_VERSION: &str = "0.160.1";

fn print_outcome(res: Result<Value, (i32, String)>) -> i32 {
    match res {
        Ok(val) => {
            if let Some(msg) = val.get("message").and_then(Value::as_str) {
                println!("{msg}");
            } else {
                println!("{}", serde_json::to_string_pretty(&val).unwrap_or_default());
            }
            0
        }
        Err((code, msg)) => {
            eprintln!("{msg}");
            code
        }
    }
}

pub async fn run_project_cli(args: &[String]) -> i32 {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let home = default_cli_home_dir();
    run_project_cli_in(args, &cwd, &home).await
}

pub async fn run_project_cli_in(raw_args: &[String], cwd: &Path, home_dir: &Path) -> i32 {
    if raw_args.len() == 1 && matches!(raw_args[0].as_str(), "--version" | "-V" | "-v") {
        println!("{SUPACLOUD_CLI_VERSION}");
        return 0;
    }

    let (flags, args) = extract_global_cli_flags(raw_args);
    let sub = args.first().map(String::as_str).unwrap_or("help");
    let sub_args = if args.len() > 1 { &args[1..] } else { &[] };
    let ctx = discover_project_context_with_flags(cwd, home_dir, &flags);

    if sub == "--mcp" {
        return run_project_mcp_stdio(cwd);
    }
    if sub == "mcp" {
        let mcp_action = sub_args.first().map(String::as_str).unwrap_or("serve");
        return match mcp_action {
            "config" => {
                let cfg = build_mcp_config_json(sub_args, &ctx, cwd);
                println!("{}", serde_json::to_string_pretty(&cfg).unwrap_or_default());
                0
            }
            "serve" => {
                if sub_args.iter().any(|a| a == "--remote") {
                    run_remote_mcp_stdio_proxy(&ctx).await
                } else {
                    run_project_mcp_stdio(cwd)
                }
            }
            other => {
                eprintln!("Unknown mcp action: {other} (expected serve|config)");
                2
            }
        };
    }

    match sub {
        "help" | "--help" | "-h" => {
            println!(
                "supacloud (pure Rust + @supacloud/compiler bridge)\n\nCommands:\n  \
                 status [--json]\n  \
                 login [--token <token> | --token-stdin | --device] [--api-url <url>] [--profile <name>]\n  \
                 logout [--profile <name> | --all]\n  \
                 whoami [--profile <name> | --all]\n  \
                 open [overview|sql|tables|database|auth|storage|functions|logs|hosting|settings|tasks] [--url_only]\n  \
                 link --project-ref <ref> [--env <env>]\n  \
                 project|projects <list|get|endpoints|health|logs|api_keys|settings|pause|restore|tasks|services|runtime_snapshot|service_control|...>\n  \
                 services <list|inspect|control|logs|metrics|postrust_status|postrust_restart|auth_config|update_auth_config|storage_status|gateway_routes>\n  \
                 logs|tail [--log_type <type>] [--follow]\n  \
                 secrets|secret <list|upsert|delete>\n  \
                 gateway <routes|create_route|upsert_route|delete_route|config|custom_hostname|certificate|rebuild>\n  \
                 storage <status|config_get|config_probe|adoption_plan|adopt|buckets|bucket_*|limits_*|files>\n  \
                 edge_functions <list|get_config|config|deploy|deploy_manifest|activate|delete>\n  \
                 scheduled_functions|schedules <list|get|create|update|delete>\n  \
                 frontend <distDir | deployments|get|create|update|delete|releases|rollback|logs|add_domain|remove_domain|set_env|frameworks|records>\n  \
                 release|mutations|ship|deploy|init\n  \
                 remote-dev <start|heartbeat|stop>\n  \
                 database <query|backups|create_backup>\n  \
                 db <impact|emit-rls|emit-rebac|emit-ts-contracts|reconcile|check> [args...]\n  \
                 supabase <migration_new|status>\n  \
                 auth|oauth_clients|queue|branch|task_events\n  \
                 workspace plan [--env <env>]\n  \
                 lite <start|stop|status|keys|migrate|...>\n  \
                 app <compile|check|doctor|explain|context|init|generate|verify|deploy|transfer*|preview-pr|...>\n  \
                 slice <slice-name>\n  \
                 job-slice <job-name>\n  \
                 preflight\n  \
                 graduate [--target-ref <ref>]\n  \
                 model pull --candidate <file.zmodel> [--schema <csv>]\n  \
                 env-audit [--env-file <.env>]\n  \
                 ai <show_skill|install_skill>\n  \
                 completion <bash|zsh|fish>\n  \
                 mcp [serve [--remote] | config]"
            );
            0
        }
        "login" => print_outcome(run_login_command(sub_args, &ctx, &flags, home_dir).await),
        "logout" => print_outcome(run_logout_command(sub_args, &ctx, &flags, home_dir).await),
        "whoami" => print_outcome(run_whoami_command(sub_args, &ctx, &flags, home_dir).await),
        "open" => print_outcome(run_open_command(sub_args, &ctx)),
        "services" => print_outcome(run_services_command(sub_args, &ctx, &flags).await),
        "link" => {
            let mut project_ref: Option<String> = flags.project_ref.clone();
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--project-ref" || args[i] == "--project_ref" || args[i] == "--ref" {
                    project_ref = args.get(i + 1).cloned();
                    i += 2;
                    continue;
                }
                i += 1;
            }
            let Some(pref) = project_ref else {
                eprintln!("Usage: supacloud-cli link --project-ref <ref>");
                return 2;
            };
            let env_name = flags
                .env
                .clone()
                .or_else(|| ctx.environment.clone())
                .unwrap_or_else(|| "default".to_owned());
            let cfg_path = if cwd.join("supacloud.jsonc").is_file() {
                cwd.join("supacloud.jsonc")
            } else {
                cwd.join("supacloud.json")
            };
            let mut cfg_val = fs::read_to_string(&cfg_path)
                .ok()
                .and_then(|raw| parse_jsonc_value(&raw).ok())
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({ "schema": "supacloud.project-config.v1" }));
            if let Some(root_obj) = cfg_val.as_object_mut() {
                let context_val = root_obj
                    .entry("context".to_owned())
                    .or_insert_with(|| json!({}));
                if let Some(ctx_obj) = context_val.as_object_mut() {
                    ctx_obj.insert(
                        "default_environment".to_owned(),
                        Value::String(env_name.clone()),
                    );
                    let envs_val = ctx_obj
                        .entry("environments".to_owned())
                        .or_insert_with(|| json!({}));
                    if let Some(envs_obj) = envs_val.as_object_mut() {
                        envs_obj.insert(
                            env_name.clone(),
                            json!({
                                "api_url": ctx.api_url,
                                "project_ref": pref,
                            }),
                        );
                    }
                }
            }
            if let Err(e) = fs::write(
                &cfg_path,
                serde_json::to_vec_pretty(&cfg_val).unwrap_or_default(),
            ) {
                eprintln!("{e}");
                return 1;
            }
            println!(
                "{}",
                json!({ "ok": true, "projectRef": pref, "environment": env_name, "configPath": cfg_path })
            );
            0
        }
        "status" => {
            let has_token = ctx.api_token.is_some() || load_cli_token(home_dir).is_some();
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "projectRoot": ctx.project_root,
                    "projectRef": ctx.project_ref,
                    "apiUrl": ctx.api_url,
                    "environment": ctx.environment,
                    "readOnly": ctx.read_only,
                    "authenticated": has_token,
                }))
                .unwrap_or_default()
            );
            0
        }
        "slice" => {
            let Some(name) = args.get(1) else {
                eprintln!("Usage: supacloud-cli slice <slice-name>");
                return 2;
            };
            match scaffold_vertical_slice(cwd, name) {
                Ok(files) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({ "ok": true, "files": files }))
                            .unwrap_or_default()
                    );
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "job-slice" => {
            let Some(name) = args.get(1) else {
                eprintln!("Usage: supacloud-cli job-slice <job-name>");
                return 2;
            };
            match scaffold_pgmq_job_slice(cwd, name) {
                Ok(files) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({ "ok": true, "files": files }))
                            .unwrap_or_default()
                    );
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "preflight" => {
            let report = run_hosted_compat_preflight(cwd);
            println!(
                "{}",
                serde_json::to_string_pretty(&report).unwrap_or_default()
            );
            if report.ready {
                0
            } else {
                1
            }
        }
        "graduate" => {
            let target_ref = args
                .get(2)
                .filter(|_| args.get(1).map(String::as_str) == Some("--target-ref"))
                .cloned()
                .or(ctx.project_ref.clone())
                .unwrap_or_else(|| "production".to_owned());
            match build_graduation_plan(cwd, &target_ref) {
                Ok(plan) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&plan).unwrap_or_default()
                    );
                    if plan.ready_to_graduate {
                        0
                    } else {
                        1
                    }
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "frontend" => {
            let first = sub_args
                .first()
                .map(String::as_str)
                .unwrap_or("deployments");
            let is_remote = matches!(
                first,
                "deployments"
                    | "get"
                    | "create"
                    | "update"
                    | "delete"
                    | "releases"
                    | "rollback"
                    | "logs"
                    | "add_domain"
                    | "remove_domain"
                    | "set_env"
                    | "frameworks"
                    | "records"
            );
            if is_remote {
                print_outcome(
                    run_project_resource_command("frontend", sub_args, &ctx, &flags, cwd).await,
                )
            } else {
                let raw_dist = if first == "manifest" {
                    sub_args.get(1).map(String::as_str).unwrap_or("dist")
                } else {
                    first
                };
                let dist = cwd.join(raw_dist);
                let rel_id = crate::jsonc_context::find_flag_value(sub_args, &["--release-id"])
                    .unwrap_or_else(|| "rel-local".to_owned());
                match build_frontend_release_manifest(&dist, &rel_id) {
                    Ok(m) => {
                        println!("{}", serde_json::to_string_pretty(&m).unwrap_or_default());
                        0
                    }
                    Err(e) => {
                        eprintln!("{e}");
                        1
                    }
                }
            }
        }
        "db" => {
            let db_sub = args.get(1).map(String::as_str).unwrap_or("check");
            if db_sub == "impact" {
                supacloud_db_governance::run_sql_impact_cli(&args[2..])
            } else {
                supacloud_db_governance::run_supacloud_db_cli(&args[1..])
            }
        }
        "app" => run_app_subcommand(sub_args, &ctx, &flags, cwd).await,
        "env-audit" => {
            let env_file = args
                .get(2)
                .filter(|_| args.get(1).map(String::as_str) == Some("--env-file"))
                .map(PathBuf::from)
                .unwrap_or_else(|| cwd.join(".env"));
            let mut map = BTreeMap::new();
            if let Ok(raw) = fs::read_to_string(&env_file) {
                for line in raw.lines() {
                    let t = line.trim();
                    if t.is_empty() || t.starts_with('#') {
                        continue;
                    }
                    if let Some((k, v)) = t.split_once('=') {
                        map.insert(
                            k.trim().to_owned(),
                            v.trim().trim_matches('"').trim_matches('\'').to_owned(),
                        );
                    }
                }
            }
            let findings = audit_public_build_env(&map);
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "ok": findings.is_empty(),
                    "findings": findings,
                }))
                .unwrap_or_default()
            );
            if findings.is_empty() {
                0
            } else {
                1
            }
        }
        "project"
        | "projects"
        | "logs"
        | "tail"
        | "secrets"
        | "secret"
        | "gateway"
        | "storage"
        | "scheduled_functions"
        | "schedules"
        | "auth"
        | "oauth_clients"
        | "queue"
        | "branch"
        | "task_events"
        | "database"
        | "supabase" => {
            print_outcome(run_project_resource_command(sub, sub_args, &ctx, &flags, cwd).await)
        }
        "release" | "mutations" | "ship" => {
            print_outcome(run_release_command(sub, sub_args, &ctx, &flags, cwd).await)
        }
        "deploy" => print_outcome(run_project_deploy_command(sub_args, &ctx, &flags, cwd).await),
        "init" => print_outcome(run_deploy_init(sub_args, cwd)),
        "edge_functions" => {
            print_outcome(run_edge_functions_command(sub_args, &ctx, &flags, cwd).await)
        }
        "remote-dev" | "remote_dev" => {
            print_outcome(run_remote_dev_command(sub_args, &ctx, &flags).await)
        }
        "workspace" => print_outcome(run_workspace_command(sub_args, &flags, cwd)),
        "lite" => run_lite_forwarding(sub_args),
        "completion" => {
            let shell = sub_args.first().map(String::as_str).unwrap_or("bash");
            match render_cli_completion(shell) {
                Ok(script) => {
                    println!("{script}");
                    0
                }
                Err((code, msg)) => {
                    eprintln!("{msg}");
                    code
                }
            }
        }
        "ai" => print_outcome(run_ai_command(sub_args, cwd)),
        "model" => run_model_subcommand(&args[1..], cwd).await,
        other => {
            eprintln!("Unknown command: {other}");
            1
        }
    }
}

pub fn handle_project_mcp_request(req: &Value, cwd: &Path) -> Option<Value> {
    let method = req.get("method")?.as_str()?;
    // JSON-RPC 2.0：没有 id 的消息是通知，任何情况下都不得回复（包括未知方法）。
    if method.starts_with("notifications/") || req.get("id").is_none() {
        return None;
    }
    let id_val = req.get("id").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2024-11-05",
            "capabilities": { "tools": {}, "resources": {} },
            "serverInfo": {
                "name": "supacloud-cli",
                "version": SUPACLOUD_CLI_VERSION
            }
        }),
        "ping" => json!({}),
        "resources/list" => json!({
            "resources": [
                {
                    "uri": concat!("supacloud", "://project/ai-digest"),
                    "name": "AI Project Digest",
                    "description": "Compact project context digest from .supacloud/ai-digest.md",
                    "mimeType": "text/markdown"
                },
                {
                    "uri": concat!("supacloud", "://project/aspects-introspection"),
                    "name": "Aspect Introspection Manifest (.mlsym)",
                    "description": "O(1) woven aspect provenance, factoryArgs, executionMode, and reverse aspectUsageIndex",
                    "mimeType": "application/json"
                }
            ]
        }),
        "resources/read" => {
            let uri = req
                .pointer("/params/uri")
                .and_then(Value::as_str)
                .unwrap_or("");
            if uri == concat!("supacloud", "://project/ai-digest") {
                let path = cwd.join(".supacloud").join("ai-digest.md");
                match fs::read_to_string(&path) {
                    Ok(text) => json!({
                        "contents": [{
                            "uri": uri,
                            "mimeType": "text/markdown",
                            "text": text
                        }]
                    }),
                    Err(e) => {
                        return Some(json!({
                            "jsonrpc": "2.0",
                            "id": id_val,
                            "error": { "code": -32002, "message": format!("Resource unavailable: {e}") }
                        }));
                    }
                }
            } else if uri == concat!("supacloud", "://project/aspects-introspection") {
                let cached = cwd.join(".supacloud").join("aspects.introspection.json");
                if let Ok(text) = fs::read_to_string(&cached) {
                    json!({
                        "contents": [{
                            "uri": uri,
                            "mimeType": "application/json",
                            "text": text
                        }]
                    })
                } else {
                    match resolve_supacloud_compiler(cwd).and_then(|compiler| {
                        Command::new(&compiler.program)
                            .args(&compiler.prefix_args)
                            .args(["aspects", ".", "--introspect", "--json"])
                            .current_dir(cwd)
                            .env("SUPACLOUD_FORCE_LEGACY", "true")
                            .env("SUPACLOUD_PREFER_NATIVE_CLI", "false")
                            .output()
                            .map_err(|e| e.to_string())
                    }) {
                        Ok(out) if out.status.success() => json!({
                            "contents": [{
                                "uri": uri,
                                "mimeType": "application/json",
                                "text": String::from_utf8_lossy(&out.stdout).into_owned()
                            }]
                        }),
                        Ok(out) => {
                            return Some(json!({
                                "jsonrpc": "2.0",
                                "id": id_val,
                                "error": {
                                    "code": -32002,
                                    "message": format!("Resource unavailable: {}", String::from_utf8_lossy(&out.stderr).trim())
                                }
                            }));
                        }
                        Err(e) => {
                            return Some(json!({
                                "jsonrpc": "2.0",
                                "id": id_val,
                                "error": { "code": -32002, "message": format!("Resource unavailable: {e}") }
                            }));
                        }
                    }
                }
            } else {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "error": { "code": -32002, "message": format!("Unknown resource URI: {uri}") }
                }));
            }
        }
        "tools/list" => json!({
            "tools": [
                {
                    "name": "project_status",
                    "description": "Discover linked SupaCloud project context and configuration root",
                    "inputSchema": { "type": "object", "properties": {} }
                },
                {
                    "name": "db_sql_analyze",
                    "description": "Analyze PostgreSQL 18 SQL DDL/DML impact (defines, touches, references, review)",
                    "inputSchema": {
                        "type": "object",
                        "required": ["sql"],
                        "properties": { "sql": { "type": "string" } }
                    }
                },
                {
                    "name": "slice_scaffold",
                    "description": "Scaffold a strict-vertical-slices feature slice (controller.ts, service.ts, index.ts)",
                    "inputSchema": {
                        "type": "object",
                        "required": ["sliceName"],
                        "properties": { "sliceName": { "type": "string" } }
                    }
                },
                {
                    "name": "hosted_compat_preflight",
                    "description": "Verify PG18 migrations and build-env secret cleanliness for hosted graduation",
                    "inputSchema": { "type": "object", "properties": {} }
                },
                {
                    "name": "graduation_plan",
                    "description": "Generate Lite -> Hosted production graduation manifest with migration SHA-256 chain",
                    "inputSchema": {
                        "type": "object",
                        "properties": { "targetProjectRef": { "type": "string" } }
                    }
                },
                {
                    "name": "app_compiler_check",
                    "description": "Run project-local @supacloud/compiler check --json against the workspace",
                    "inputSchema": { "type": "object", "properties": {} }
                },
                {
                    "name": "app_aspect_introspect",
                    "description": "Query .mlsym build-time aspect provenance, merged factoryArgs, AOT direct/pipeline executionMode, and O(1) reverse aspectUsageIndex (single app or multi-app workspace)",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "target": { "type": "string" },
                            "module": { "type": "string" },
                            "aspect": { "type": "string" },
                            "kind": { "type": "string", "enum": ["route", "command", "job"] },
                            "workspace": { "type": "boolean" }
                        }
                    }
                },
                {
                    "name": "app_aspect_preview_diff",
                    "description": "Preview Authored vs Woven aspect pipeline transformations without mutating files or running a full build (metalama preview parity)",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "target": { "type": "string" },
                            "adeMarkdown": { "type": "boolean" }
                        }
                    }
                },
                {
                    "name": "app_syntax_pattern_search",
                    "description": "Search governed project TypeScript ASTs using $(var) metavariable syntax patterns and optional regex capture filters",
                    "inputSchema": {
                        "type": "object",
                        "required": ["pattern"],
                        "properties": {
                            "pattern": { "type": "string" },
                            "where": { "type": "object", "additionalProperties": { "type": "string" } }
                        }
                    }
                },
                {
                    "name": "app_compiler_diagnostics_sarif",
                    "description": "Run read-only SupaCloud compiler & Roslyn semantic checks and emit OASIS SARIF 2.1.0 JSON with dry-run QuickFix patches",
                    "inputSchema": { "type": "object", "properties": {} }
                },
                {
                    "name": "app_diagnostic_explain",
                    "description": "Resolve a SupaCloud diagnostic code or slug (e.g. SC4258 or internal-only-implement-violation) and return canonical SCxxxx metadata, HelpLinkUri, and bundled offline Markdown remediation guide",
                    "inputSchema": {
                        "type": "object",
                        "required": ["code"],
                        "properties": { "code": { "type": "string" } }
                    }
                },
                {
                    "name": "app_code_metrics",
                    "description": "Compute deterministic AST code metrics (effective LOC, statements, cyclomatic complexity, parameter counts, constructor DI fan-in) across governed modules, classes, routes, commands, and jobs",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "module": { "type": "string" },
                            "kind": { "type": "string", "enum": ["route", "command", "job"] },
                            "minCyclomaticComplexity": { "type": "number" }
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
                "project_status" => {
                    let ctx = crate::jsonc_context::discover_project_context(cwd);
                    json!({
                        "content": [{ "type": "text", "text": serde_json::to_string(&ctx).unwrap_or_default() }]
                    })
                }
                "db_sql_analyze" => {
                    let sql = req
                        .pointer("/params/arguments/sql")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    match supacloud_db_governance::analyze_sql(sql) {
                        Ok(a) => json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&a).unwrap_or_default() }]
                        }),
                        Err(e) => json!({
                            "isError": true,
                            "content": [{ "type": "text", "text": e }]
                        }),
                    }
                }
                "slice_scaffold" => {
                    let slice = req
                        .pointer("/params/arguments/sliceName")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    match scaffold_vertical_slice(cwd, slice) {
                        Ok(files) => json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&files).unwrap_or_default() }]
                        }),
                        Err(e) => json!({
                            "isError": true,
                            "content": [{ "type": "text", "text": e }]
                        }),
                    }
                }
                "hosted_compat_preflight" => {
                    let report = run_hosted_compat_preflight(cwd);
                    json!({
                        "content": [{ "type": "text", "text": serde_json::to_string(&report).unwrap_or_default() }]
                    })
                }
                "graduation_plan" => {
                    let target = req
                        .pointer("/params/arguments/targetProjectRef")
                        .and_then(Value::as_str)
                        .unwrap_or("production");
                    match build_graduation_plan(cwd, target) {
                        Ok(plan) => json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&plan).unwrap_or_default() }]
                        }),
                        Err(e) => json!({
                            "isError": true,
                            "content": [{ "type": "text", "text": e }]
                        }),
                    }
                }
                "app_compiler_check" => match resolve_supacloud_compiler(cwd) {
                    Ok(compiler) => match Command::new(&compiler.program)
                        .args(&compiler.prefix_args)
                        .args(["check", ".", "--json"])
                        .current_dir(cwd)
                        .env("SUPACLOUD_FORCE_LEGACY", "true")
                        .env("SUPACLOUD_PREFER_NATIVE_CLI", "false")
                        .output()
                    {
                        Ok(out) => {
                            let text = if out.stdout.is_empty() {
                                String::from_utf8_lossy(&out.stderr).into_owned()
                            } else {
                                String::from_utf8_lossy(&out.stdout).into_owned()
                            };
                            json!({
                                "isError": !out.status.success(),
                                "content": [{ "type": "text", "text": text }]
                            })
                        }
                        Err(e) => json!({
                            "isError": true,
                            "content": [{ "type": "text", "text": e.to_string() }]
                        }),
                    },
                    Err(e) => json!({
                        "isError": true,
                        "content": [{ "type": "text", "text": e }]
                    }),
                },
                "app_aspect_introspect"
                | "app_aspect_preview_diff"
                | "app_syntax_pattern_search"
                | "app_compiler_diagnostics_sarif"
                | "app_diagnostic_explain"
                | "app_code_metrics" => {
                    let args_obj = req
                        .pointer("/params/arguments")
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    let args_str =
                        serde_json::to_string(&args_obj).unwrap_or_else(|_| "{}".to_owned());
                    match resolve_supacloud_compiler(cwd) {
                        Ok(compiler) => match Command::new(&compiler.program)
                            .args(&compiler.prefix_args)
                            .args(["mcp-tool", name, "--args", &args_str])
                            .current_dir(cwd)
                            .env("SUPACLOUD_FORCE_LEGACY", "true")
                            .env("SUPACLOUD_PREFER_NATIVE_CLI", "false")
                            .output()
                        {
                            Ok(out) => {
                                let stdout_str = String::from_utf8_lossy(&out.stdout).into_owned();
                                if let Ok(envelope) =
                                    serde_json::from_str::<Value>(stdout_str.trim())
                                {
                                    let is_err = envelope
                                        .get("isError")
                                        .and_then(Value::as_bool)
                                        .unwrap_or(!out.status.success());
                                    let payload_text = envelope
                                        .get("payload")
                                        .map(|p| serde_json::to_string(p).unwrap_or_default())
                                        .unwrap_or(stdout_str);
                                    json!({
                                        "isError": is_err,
                                        "content": [{ "type": "text", "text": payload_text }]
                                    })
                                } else {
                                    let text = if stdout_str.trim().is_empty() {
                                        String::from_utf8_lossy(&out.stderr).into_owned()
                                    } else {
                                        stdout_str
                                    };
                                    json!({
                                        "isError": !out.status.success(),
                                        "content": [{ "type": "text", "text": text }]
                                    })
                                }
                            }
                            Err(e) => json!({
                                "isError": true,
                                "content": [{ "type": "text", "text": e.to_string() }]
                            }),
                        },
                        Err(e) => json!({
                            "isError": true,
                            "content": [{ "type": "text", "text": e }]
                        }),
                    }
                }
                other => json!({
                    "isError": true,
                    "content": [{ "type": "text", "text": format!("unknown tool '{other}'") }]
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

fn run_project_mcp_stdio(cwd: &Path) -> i32 {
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
        if let Some(resp) = handle_project_mcp_request(&req, cwd) {
            let _ = writeln!(stdout, "{resp}");
            let _ = stdout.flush();
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jsonc_context::{parse_jsonc_value, save_cli_token};

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[tokio::test]
    async fn parses_jsonc_scaffolds_slices_and_serves_expanded_in_process_mcp_tools() {
        let val = parse_jsonc_value(
            r#"{
                // project config comment
                "projectRef": "demo-proj-1",
                /* block comment */
                "features": ["rls", "rebac",],
            }"#,
        )
        .unwrap();
        assert_eq!(val["projectRef"], "demo-proj-1");

        let mut env_vars = BTreeMap::new();
        env_vars.insert(
            "VITE_SERVICE_ROLE_KEY".to_owned(),
            "sb_secret_leaked".to_owned(),
        );
        assert!(!audit_public_build_env(&env_vars).is_empty());

        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(
            run_project_cli_in(
                &args(&["link", "--project-ref", "demo-proj-1"]),
                tmp.path(),
                tmp.path()
            )
            .await,
            0
        );
        assert_eq!(
            run_project_cli_in(&args(&["--version"]), tmp.path(), tmp.path()).await,
            0
        );

        fs::create_dir_all(tmp.path().join(".supacloud")).unwrap();
        fs::write(
            tmp.path().join(".supacloud/ai-digest.md"),
            "# Digest\nDemo project context",
        )
        .unwrap();
        fs::write(
            tmp.path().join(".supacloud/aspects.introspection.json"),
            "{\"schema\":\"supacloud.aspects.introspection.v2\",\"targets\":[]}",
        )
        .unwrap();

        let tools_list = handle_project_mcp_request(
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
            tmp.path(),
        )
        .unwrap();
        assert_eq!(tools_list["result"]["tools"].as_array().unwrap().len(), 12);

        let res_list = handle_project_mcp_request(
            &json!({ "jsonrpc": "2.0", "id": 11, "method": "resources/list" }),
            tmp.path(),
        )
        .unwrap();
        assert_eq!(res_list["result"]["resources"].as_array().unwrap().len(), 2);

        let digest_resp = handle_project_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "resources/read",
                "params": { "uri": concat!("supacloud", "://project/ai-digest") }
            }),
            tmp.path(),
        )
        .unwrap();
        assert!(digest_resp["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Demo project context"));

        let aspects_resp = handle_project_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "resources/read",
                "params": { "uri": concat!("supacloud", "://project/aspects-introspection") }
            }),
            tmp.path(),
        )
        .unwrap();
        assert!(aspects_resp["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .contains("supacloud.aspects.introspection.v2"));
    }

    #[tokio::test]
    async fn exercises_control_plane_release_saga_outcome_unknown_and_remote_dev_guard() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mutation_id = "11111111-1111-4111-8111-111111111111";
        let server = tokio::spawn(async move {
            let mut seen = Vec::new();
            for _ in 0..8 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 16384];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("").to_owned();
                seen.push(first_line.clone());

                // Simulate dropped connection for POST /releases to trigger OUTCOME_UNKNOWN readback
                if first_line.starts_with("POST /v1/projects/vxmnblbzsxzutzrjntyu/releases ") {
                    drop(stream);
                    continue;
                }
                let body = if first_line
                    .starts_with(&format!("GET /v1/projects/vxmnblbzsxzutzrjntyu/releases/{mutation_id}"))
                {
                    json!({ "ok": true, "mutation": { "mutation_id": mutation_id, "status": "succeeded" } })
                } else {
                    json!({ "ok": true, "echo": first_line })
                }
                .to_string();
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
        save_cli_token(dir, &api_url, "tok_test_123").unwrap();
        assert_eq!(
            run_project_cli_in(
                &args(&["link", "--project-ref", "vxmnblbzsxzutzrjntyu"]),
                dir,
                dir
            )
            .await,
            0
        );

        assert_eq!(
            run_project_cli_in(&args(&["project", "endpoints"]), dir, dir).await,
            0
        );
        assert_eq!(
            run_project_cli_in(
                &args(&["secrets", "upsert", "--set", "DEMO_SECRET=hello"]),
                dir,
                dir
            )
            .await,
            0
        );
        assert_eq!(
            run_project_cli_in(
                &args(&[
                    "gateway",
                    "upsert_route",
                    "--route_id",
                    "api",
                    "--hosts",
                    "api.example.com",
                    "--paths",
                    "/*",
                    "--upstream",
                    "127.0.0.1:9112"
                ]),
                dir,
                dir
            )
            .await,
            0
        );
        assert_eq!(
            run_project_cli_in(&args(&["storage", "buckets"]), dir, dir).await,
            0
        );
        assert_eq!(
            run_project_cli_in(&args(&["scheduled_functions", "list"]), dir, dir).await,
            0
        );
        assert_eq!(
            run_project_cli_in(
                &args(&[
                    "scheduled_functions",
                    "create",
                    "--payload",
                    r#"{"name":"nightly"}"#
                ]),
                dir,
                dir
            )
            .await,
            0
        );

        let apply_file = dir.join("supacloud.release-apply.json");
        fs::write(
            &apply_file,
            serde_json::to_vec(&json!({
                "schema": "supacloud.project-release-apply.v1",
                "mutationId": mutation_id,
                "scope": {
                    "schema": "supacloud.release-control.v2",
                    "releaseId": "rel-2026-12-26",
                    "sourceCommit": "0123456789abcdef0123456789abcdef01234567",
                    "targetProjectRef": "vxmnblbzsxzutzrjntyu",
                    "targetEnvironmentId": "staging",
                    "components": [
                        { "kind": "function", "slug": "orders", "artifactSha256": "a".repeat(64) }
                    ]
                },
                "expectedFunctionReleaseId": null,
                "stagedFunctions": [
                    {
                        "slug": "orders",
                        "version": "1",
                        "artifactSha256": "a".repeat(64),
                        "expectedActivationId": "absent"
                    }
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        // Transport drop triggers OUTCOME_UNKNOWN with readback GET -> exits 1
        assert_eq!(
            run_project_cli_in(
                &args(&[
                    "--env",
                    "staging",
                    "release",
                    "contract_apply",
                    "--payload_file",
                    apply_file.to_str().unwrap()
                ]),
                dir,
                dir
            )
            .await,
            1
        );

        // Production guard must block remote-dev immediately
        assert_eq!(
            run_project_cli_in(
                &args(&[
                    "--env",
                    "production",
                    "remote-dev",
                    "start",
                    "--upstream_origin",
                    "http://127.0.0.1:8787"
                ]),
                dir,
                dir
            )
            .await,
            1
        );

        // Workspace plan validates schema v1
        fs::write(
            dir.join("supacloud.workspace.json"),
            serde_json::to_vec(&json!({
                "schema": "supacloud.workspace.v1",
                "applications": [
                    { "id": "orders-api", "path": "apps/orders-api", "environments": { "staging": { "project_ref": "ord_stg" } } }
                ],
                "shared_paths": ["packages/*"]
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            run_project_cli_in(&args(&["--env", "staging", "workspace", "plan"]), dir, dir).await,
            0
        );

        let seen = server.await.unwrap();
        assert!(seen
            .iter()
            .any(|l| l.starts_with("GET /v1/projects/vxmnblbzsxzutzrjntyu/endpoint/projection ")));
        assert!(seen
            .iter()
            .any(|l| l.starts_with("POST /v1/projects/vxmnblbzsxzutzrjntyu/secrets ")));
        assert!(seen
            .iter()
            .any(|l| l.starts_with("PUT /v1/projects/vxmnblbzsxzutzrjntyu/gateway/routes/api ")));
        assert!(seen
            .iter()
            .any(|l| l.starts_with("GET /v1/projects/vxmnblbzsxzutzrjntyu/storage/buckets ")));
        assert!(seen
            .iter()
            .any(|l| l.starts_with("GET /v1/projects/vxmnblbzsxzutzrjntyu/scheduled-functions ")));
        assert!(seen
            .iter()
            .any(|l| l.starts_with("POST /v1/projects/vxmnblbzsxzutzrjntyu/scheduled-functions ")));
        assert!(seen
            .iter()
            .any(|l| l.starts_with("POST /v1/projects/vxmnblbzsxzutzrjntyu/releases ")));
        assert!(seen.iter().any(|l| l.starts_with(&format!(
            "GET /v1/projects/vxmnblbzsxzutzrjntyu/releases/{mutation_id} "
        ))));
    }

    #[tokio::test]
    async fn mcp_config_does_not_read_stdin_and_flag_value_mcp_does_not_hijack() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        assert_eq!(
            run_project_cli_in(
                &args(&[
                    "mcp",
                    "config",
                    "--local",
                    "--project_dir",
                    dir.to_str().unwrap()
                ]),
                dir,
                dir
            )
            .await,
            0
        );
        // Flag value "mcp" must not hijack stdin into MCP stdio server; secrets upsert fails cleanly on missing auth instead.
        assert_eq!(
            run_project_cli_in(&args(&["secrets", "upsert", "--set", "mcp"]), dir, dir).await,
            1
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn delegates_app_commands_and_edge_bundling_to_local_compiler_with_native_init_fallback()
    {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().unwrap();
        let proj = tmp.path().join("demo-app");
        let bin_dir = proj.join("node_modules/.bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let log_file = tmp.path().join("compiler-calls.log");
        let mock_compiler = bin_dir.join("supacloud-compiler");
        let script = format!(
            "#!/usr/bin/env sh\necho \"$*\" >> \"{}\"\nif [ \"$1\" = \"bundle-edge\" ]; then\n  out=\"\"\n  while [ $# -gt 0 ]; do\n    if [ \"$1\" = \"--out\" ]; then out=\"$2\"; shift 2; else shift; fi\n  done\n  echo 'export default {{ fetch: () => new Response(\"ok\") }};' > \"$out\"\n  echo '{{\"ok\":true,\"zeroEval\":true}}'\n  exit 0\nfi\necho '{{\"ok\":true}}'\n",
            log_file.display()
        );
        fs::write(&mock_compiler, script).unwrap();
        let mut perms = fs::metadata(&mock_compiler).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&mock_compiler, perms).unwrap();

        assert_eq!(
            run_project_cli_in(
                &args(&[
                    "app",
                    "check",
                    "--root",
                    proj.to_str().unwrap(),
                    "--format",
                    "json"
                ]),
                &proj,
                tmp.path()
            )
            .await,
            0
        );
        assert_eq!(
            run_project_cli_in(
                &args(&["app", "explain", "--target", "OrderModule"]),
                &proj,
                tmp.path()
            )
            .await,
            0
        );

        let calls = fs::read_to_string(&log_file).unwrap();
        assert!(calls.contains("check --root"));
        assert!(calls.contains("--json"));
        assert!(calls.contains("explain OrderModule"));

        // Verify bundle-edge helper invokes mock compiler with --verify-zero-eval
        let fn_entry = proj.join("supabase/functions/orders/index.ts");
        fs::create_dir_all(fn_entry.parent().unwrap()).unwrap();
        fs::write(&fn_entry, "export default () => new Response('hi');").unwrap();
        let bundle_out = tmp.path().join("bundled.js");
        let bundle_res = crate::compiler_bridge::bundle_edge_function_via_compiler(
            &proj,
            &fn_entry,
            &bundle_out,
        )
        .unwrap();
        assert_eq!(bundle_res["ok"], true);
        assert!(bundle_out.is_file());
        let calls_after = fs::read_to_string(&log_file).unwrap();
        assert!(calls_after.contains("bundle-edge"));
        assert!(calls_after.contains("--verify-zero-eval"));

        // Verify Metalama.Mcp 2027.0 compiler MCP tool delegation (mcp-tool <name> --args <json>)
        let mcp_call = handle_project_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 42,
                "method": "tools/call",
                "params": {
                    "name": "app_aspect_introspect",
                    "arguments": { "workspace": true }
                }
            }),
            &proj,
        )
        .unwrap();
        assert_eq!(mcp_call["result"]["isError"], false);
        let mcp_diag = handle_project_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 43,
                "method": "tools/call",
                "params": {
                    "name": "app_diagnostic_explain",
                    "arguments": { "code": "SC4258" }
                }
            }),
            &proj,
        )
        .unwrap();
        assert_eq!(mcp_diag["result"]["isError"], false);
        let mcp_metrics = handle_project_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 44,
                "method": "tools/call",
                "params": {
                    "name": "app_code_metrics",
                    "arguments": { "module": "orders" }
                }
            }),
            &proj,
        )
        .unwrap();
        assert_eq!(mcp_metrics["result"]["isError"], false);
        let calls_mcp = fs::read_to_string(&log_file).unwrap();
        assert!(calls_mcp.contains("mcp-tool app_aspect_introspect --args"));
        assert!(calls_mcp.contains("mcp-tool app_diagnostic_explain --args"));
        assert!(calls_mcp.contains("mcp-tool app_code_metrics --args"));

        // Zero-Node native minimal app init fallback
        let fresh_dir = tmp.path().join("fresh-app");
        let init_res =
            crate::compiler_bridge::scaffold_minimal_app_native(&fresh_dir, "fresh-app").unwrap();
        assert_eq!(init_res["ok"], true);
        assert!(fresh_dir.join("package.json").is_file());
        assert!(fresh_dir.join("src/application.ts").is_file());
        assert!(fresh_dir.join(".supacloud/ai-digest.md").is_file());
    }
}
