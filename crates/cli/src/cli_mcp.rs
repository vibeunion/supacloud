//! Native project-scoped `supacloud-cli` command router & MCP (`2024-11-05`) JSON-RPC 2.0 tool server.

use crate::jsonc_context::{
    audit_public_build_env, discover_project_context, load_cli_token, save_cli_token,
};
use crate::model_pull::run_model_subcommand;
use crate::toolchain::{
    build_frontend_release_manifest, build_graduation_plan, run_hosted_compat_preflight,
    scaffold_pgmq_job_slice, scaffold_vertical_slice,
};
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const SUPACLOUD_CLI_VERSION: &str = "0.155.0-rust";

fn default_cli_home() -> PathBuf {
    std::env::var("SUPACLOUD_CLI_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            std::env::var("HOME")
                .map(|h| PathBuf::from(h).join(".supacloud"))
                .unwrap_or_else(|_| PathBuf::from(".supacloud"))
        })
}

pub async fn run_project_cli(args: &[String]) -> i32 {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let home = default_cli_home();
    run_project_cli_in(args, &cwd, &home).await
}

pub async fn run_project_cli_in(args: &[String], cwd: &Path, home_dir: &Path) -> i32 {
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("supacloud-cli {SUPACLOUD_CLI_VERSION}");
        return 0;
    }
    if args.iter().any(|a| a == "--mcp" || a == "mcp") {
        return run_project_mcp_stdio(cwd);
    }

    let sub = args.first().map(String::as_str).unwrap_or("help");
    match sub {
        "help" | "--help" | "-h" => {
            println!(
                "supacloud-cli (pure Rust)\n\nCommands:\n  \
                 status [--json]\n  \
                 login --token <token> [--api-url <url>]\n  \
                 link --project-ref <ref>\n  \
                 projects <list|get|health> [ref]\n  \
                 lite <serve|mint-keys> [args...]\n  \
                 compile [rootDir] [--out-dir .supacloud/generated]\n  \
                 slice <slice-name>\n  \
                 job-slice <job-name>\n  \
                 preflight\n  \
                 graduate [--target-ref <ref>]\n  \
                 frontend <distDir> [--release-id <id>]\n  \
                 db <impact|emit-rls|emit-rebac|emit-ts-contracts|sql-to-zmodel|reconcile|check> [args...]\n  \
                 app <compile|check|graph|openapi-diff|lsp> [args...]\n  \
                 model pull --candidate <file.zmodel> [--schema <csv>]\n  \
                 env-audit [--env-file <.env>]\n  \
                 mcp (start Model Context Protocol stdio tool server)"
            );
            0
        }
        "login" => {
            let mut api_url = "http://127.0.0.1:8080".to_owned();
            let mut token: Option<String> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--api-url" | "--url" => {
                        if let Some(u) = args.get(i + 1) {
                            api_url = u.clone();
                            i += 2;
                            continue;
                        }
                    }
                    "--token" => {
                        token = args.get(i + 1).cloned();
                        i += 2;
                        continue;
                    }
                    _ => {}
                }
                i += 1;
            }
            let Some(tok) = token else {
                eprintln!("Usage: supacloud-cli login --token <token> [--api-url <url>]");
                return 2;
            };
            match save_cli_token(home_dir, &api_url, &tok) {
                Ok(()) => {
                    println!("{}", json!({ "ok": true, "apiUrl": api_url }));
                    0
                }
                Err(e) => {
                    eprintln!("{e}");
                    1
                }
            }
        }
        "link" => {
            let mut project_ref: Option<String> = None;
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--project-ref" || args[i] == "--ref" {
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
            let dot_dir = cwd.join(".supacloud");
            if let Err(e) = fs::create_dir_all(&dot_dir) {
                eprintln!("{e}");
                return 1;
            }
            let payload = json!({ "projectRef": pref });
            if let Err(e) = fs::write(
                dot_dir.join("project.json"),
                serde_json::to_vec_pretty(&payload).unwrap_or_default(),
            ) {
                eprintln!("{e}");
                return 1;
            }
            println!("{payload}");
            0
        }
        "status" => {
            let ctx = discover_project_context(cwd);
            let has_token = load_cli_token(home_dir).is_some();
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "projectRoot": ctx.project_root,
                    "projectRef": ctx.project_ref,
                    "apiUrl": ctx.api_url,
                    "authenticated": has_token,
                }))
                .unwrap_or_default()
            );
            0
        }
        "lite" => supacloud_lite_server::run_lite_server_cli(&args[1..]).await,
        "compile" => {
            let mut forwarded = vec!["compile".to_owned()];
            if args.len() == 1 {
                forwarded.push(cwd.to_string_lossy().into_owned());
            } else {
                forwarded.extend_from_slice(&args[1..]);
            }
            supacloud_app_compiler::run_app_compiler_cli(&forwarded)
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
            let ctx = discover_project_context(cwd);
            let target_ref = args
                .get(2)
                .filter(|_| args.get(1).map(String::as_str) == Some("--target-ref"))
                .cloned()
                .or(ctx.project_ref)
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
            let dist = args
                .get(1)
                .map(|p| cwd.join(p))
                .unwrap_or_else(|| cwd.join("dist"));
            let rel_id = args
                .get(3)
                .filter(|_| args.get(2).map(String::as_str) == Some("--release-id"))
                .cloned()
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
        "db" => {
            let db_sub = args.get(1).map(String::as_str).unwrap_or("check");
            if db_sub == "impact" {
                supacloud_db_governance::run_sql_impact_cli(&args[2..])
            } else {
                supacloud_db_governance::run_supacloud_db_cli(&args[1..])
            }
        }
        "app" => supacloud_app_compiler::run_app_compiler_cli(&args[1..]),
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
        "projects" => {
            let Some((api_url, token)) = load_cli_token(home_dir) else {
                eprintln!("Not authenticated. Run `supacloud-cli login --token <token>`.");
                return 1;
            };
            let action = args.get(1).map(String::as_str).unwrap_or("list");
            let ctx = discover_project_context(cwd);
            let target_ref = args.get(2).cloned().or(ctx.project_ref);
            let path = match action {
                "list" => "/v1/projects".to_owned(),
                "get" => {
                    let Some(r) = target_ref else {
                        eprintln!("Missing project ref");
                        return 2;
                    };
                    format!("/v1/projects/{r}")
                }
                "health" => {
                    let Some(r) = target_ref else {
                        eprintln!("Missing project ref");
                        return 2;
                    };
                    format!("/v1/projects/{r}/health")
                }
                other => {
                    eprintln!("Unknown projects action '{other}'");
                    return 2;
                }
            };
            let Ok(client) = Client::builder().timeout(Duration::from_secs(15)).build() else {
                return 1;
            };
            match client
                .get(format!("{api_url}{path}"))
                .bearer_auth(token)
                .send()
                .await
            {
                Ok(resp) => {
                    let code = resp.status().as_u16();
                    let body: Value = resp
                        .json()
                        .await
                        .unwrap_or_else(|_| json!({ "status": code }));
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&body).unwrap_or_default()
                    );
                    if code >= 400 {
                        1
                    } else {
                        0
                    }
                }
                Err(e) => {
                    eprintln!("HTTP request failed: {e}");
                    1
                }
            }
        }
        "model" => run_model_subcommand(&args[1..], cwd).await,
        other => {
            eprintln!("Unknown command '{other}'");
            2
        }
    }
}

pub fn handle_project_mcp_request(req: &Value, cwd: &Path) -> Option<Value> {
    let method = req.get("method")?.as_str()?;
    if method.starts_with("notifications/") {
        return None;
    }
    let id_val = req.get("id").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2024-11-05",
            "capabilities": { "tools": {} },
            "serverInfo": {
                "name": "supacloud-cli",
                "version": SUPACLOUD_CLI_VERSION
            }
        }),
        "ping" => json!({}),
        "tools/list" => json!({
            "tools": [
                {
                    "name": "project_status",
                    "description": "Discover linked SupaCloud project context and configuration root",
                    "inputSchema": { "type": "object", "properties": {} }
                },
                {
                    "name": "app_graph_check",
                    "description": "Scan @supacloud/app routes, ZModel @@meta directives, and permission syntax",
                    "inputSchema": { "type": "object", "properties": { "root": { "type": "string" } } }
                },
                {
                    "name": "app_compile_aot",
                    "description": "Run the Rust Semantic IR & AOT codegen pipeline (routes, decoders, catalog, OpenAPI 3.1)",
                    "inputSchema": { "type": "object", "properties": { "root": { "type": "string" } } }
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
                    "name": "db_sql_to_zmodel",
                    "description": "Reverse-engineer PostgreSQL 18 CREATE TABLE DDL into idiomatic SupaCloud ZModel",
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
                    "description": "Verify PG18 migrations, build-env secret cleanliness, and AOT diagnostics for hosted graduation",
                    "inputSchema": { "type": "object", "properties": {} }
                },
                {
                    "name": "graduation_plan",
                    "description": "Generate Lite -> Hosted production graduation manifest with migration SHA-256 chain",
                    "inputSchema": {
                        "type": "object",
                        "properties": { "targetProjectRef": { "type": "string" } }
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
                    let ctx = discover_project_context(cwd);
                    json!({
                        "content": [{ "type": "text", "text": serde_json::to_string(&ctx).unwrap_or_default() }]
                    })
                }
                "app_graph_check" => {
                    let root = req
                        .pointer("/params/arguments/root")
                        .and_then(Value::as_str)
                        .map(PathBuf::from)
                        .unwrap_or_else(|| cwd.to_path_buf());
                    let graph = supacloud_app_compiler::scan_project_graph(&root, None);
                    json!({
                        "content": [{ "type": "text", "text": serde_json::to_string(&graph).unwrap_or_default() }]
                    })
                }
                "app_compile_aot" => {
                    let root = req
                        .pointer("/params/arguments/root")
                        .and_then(Value::as_str)
                        .map(PathBuf::from)
                        .unwrap_or_else(|| cwd.to_path_buf());
                    let graph = supacloud_app_compiler::scan_project_graph(&root, None);
                    let ir = supacloud_app_compiler::analyze_semantic_ir(&graph);
                    let bundle = supacloud_app_compiler::emit_aot_bundle(&ir);
                    json!({
                        "content": [{ "type": "text", "text": serde_json::to_string(&bundle).unwrap_or_default() }]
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
                "db_sql_to_zmodel" => {
                    let sql = req
                        .pointer("/params/arguments/sql")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    match supacloud_db_governance::convert_pg_sql_to_zmodel(sql) {
                        Ok(zm) => json!({
                            "content": [{ "type": "text", "text": zm }]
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
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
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
    use crate::jsonc_context::parse_jsonc_value;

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
                &[
                    "link".to_owned(),
                    "--project-ref".to_owned(),
                    "demo-proj-1".to_owned(),
                ],
                tmp.path(),
                tmp.path(),
            )
            .await,
            0
        );

        let tools_list = handle_project_mcp_request(
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
            tmp.path(),
        )
        .unwrap();
        assert_eq!(tools_list["result"]["tools"].as_array().unwrap().len(), 8);

        let zmodel_resp = handle_project_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "db_sql_to_zmodel",
                    "arguments": { "sql": "CREATE TABLE public.items (id uuid PRIMARY KEY);" }
                }
            }),
            tmp.path(),
        )
        .unwrap();
        assert!(zmodel_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("model Items"));
    }
}
