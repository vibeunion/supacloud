//! Unified auth (`login`, `logout`, `whoami`), Studio `open`, `mcp config`, and `mcp serve --remote`
//! stdio-to-HTTP/SSE JSON-RPC 2.0 proxy for `supacloud-cli`.

use crate::jsonc_context::{
    find_flag_value, list_cli_profiles, load_cli_token_for_env, remove_cli_profile,
    save_cli_profile, GlobalCliFlags, LinkedProjectContext,
};
use reqwest::Client;
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::path::Path;
use std::time::Duration;

fn redact_token(raw: &str, token: &str) -> String {
    if token.is_empty() {
        return raw.to_owned();
    }
    raw.replace(token, "[REDACTED]")
}

fn read_token_from_stdin() -> Result<String, String> {
    let mut buf = String::new();
    io::stdin()
        .read_to_string(&mut buf)
        .map_err(|e| format!("failed to read token from stdin: {e}"))?;
    let trimmed = buf.trim().to_owned();
    if trimmed.is_empty() {
        return Err("empty token received from stdin".to_owned());
    }
    Ok(trimmed)
}

fn http_client() -> Result<Client, (i32, String)> {
    Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| (1, format!("failed to build HTTP client: {e}")))
}

pub async fn run_login_command(
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
    home_dir: &Path,
) -> Result<Value, (i32, String)> {
    let api_url = find_flag_value(sub_args, &["--api-url", "--url"])
        .unwrap_or_else(|| ctx.api_url.clone())
        .trim_end_matches('/')
        .to_owned();
    let profile_name = find_flag_value(sub_args, &["--profile"])
        .or_else(|| flags.env.clone())
        .unwrap_or_else(|| "default".to_owned());
    let project_ref = find_flag_value(sub_args, &["--project-ref", "--project_ref", "--ref"])
        .or_else(|| flags.project_ref.clone())
        .or_else(|| ctx.project_ref.clone());
    let use_device = sub_args.iter().any(|a| a == "--device");
    let use_stdin = sub_args
        .iter()
        .any(|a| a == "--token-stdin" || a == "--token_stdin");
    let verify = sub_args.iter().any(|a| a == "--verify");

    let (token, auth_kind, mut username): (String, &str, Option<String>) = if use_device {
        let client = http_client()?;
        let start_resp = client
            .post(format!("{api_url}/auth/cli/device"))
            .json(&json!({ "client": "supacloud-cli", "scope": "project" }))
            .send()
            .await
            .map_err(|e| (1, format!("device login initiation failed: {e}")))?;
        let start_json: Value = start_resp.json().await.map_err(|e| (1, e.to_string()))?;
        let device_code = start_json
            .get("device_code")
            .or_else(|| start_json.get("deviceCode"))
            .and_then(Value::as_str)
            .ok_or_else(|| (1, format!("invalid device login response: {start_json}")))?
            .to_owned();
        let user_code = start_json
            .get("user_code")
            .or_else(|| start_json.get("userCode"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let verify_url = start_json
            .get("verification_uri_complete")
            .or_else(|| start_json.get("verification_uri"))
            .or_else(|| start_json.get("verificationUrl"))
            .and_then(Value::as_str)
            .unwrap_or("");
        eprintln!("Open {verify_url} and enter code: {user_code}");
        let interval_secs = start_json
            .get("interval")
            .and_then(Value::as_u64)
            .unwrap_or(2)
            .clamp(1, 10);
        let mut polled_token: Option<String> = None;
        for _ in 0..60 {
            tokio::time::sleep(Duration::from_secs(interval_secs)).await;
            let poll_resp = client
                .post(format!("{api_url}/auth/cli/device/poll"))
                .json(&json!({ "device_code": device_code }))
                .send()
                .await
                .map_err(|e| (1, format!("device poll failed: {e}")))?;
            let status = poll_resp.status().as_u16();
            let poll_json: Value = poll_resp.json().await.unwrap_or_default();
            if let Some(tok) = poll_json
                .get("token")
                .or_else(|| poll_json.get("access_token"))
                .or_else(|| poll_json.get("apiToken"))
                .and_then(Value::as_str)
            {
                polled_token = Some(tok.to_owned());
                break;
            }
            if status >= 400 && status != 428 {
                return Err((
                    1,
                    format!("device login failed (HTTP {status}): {poll_json}"),
                ));
            }
        }
        let tok = polled_token
            .ok_or_else(|| (1, "device login timed out waiting for approval".to_owned()))?;
        (tok, "browser", None)
    } else if use_stdin {
        (read_token_from_stdin().map_err(|e| (2, e))?, "token", None)
    } else if let Some(tok) = find_flag_value(sub_args, &["--token"]) {
        (tok, "token", None)
    } else {
        return Err((
            2,
            "Usage: supacloud-cli login [--token <token> | --token-stdin | --device] [--api-url <url>] [--profile <name>] [--project-ref <ref>]".to_owned(),
        ));
    };

    if use_device || verify {
        let client = http_client()?;
        let session_resp = client
            .get(format!("{api_url}/auth/cli/session"))
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|e| {
                (
                    1,
                    format!(
                        "session verification failed: {}",
                        redact_token(&e.to_string(), &token)
                    ),
                )
            })?;
        if session_resp.status().as_u16() >= 400 {
            return Err((
                1,
                format!(
                    "credential verification rejected (HTTP {})",
                    session_resp.status().as_u16()
                ),
            ));
        }
        if let Ok(sess) = session_resp.json::<Value>().await {
            username = sess
                .pointer("/user/username")
                .or_else(|| sess.pointer("/user/email"))
                .or_else(|| sess.get("username"))
                .and_then(Value::as_str)
                .map(str::to_owned);
        }
    }

    save_cli_profile(
        home_dir,
        &profile_name,
        &api_url,
        &token,
        project_ref.as_deref(),
        username.as_deref(),
        auth_kind,
    )
    .map_err(|e| (1, e))?;

    Ok(json!({
        "ok": true,
        "profile": profile_name,
        "apiUrl": api_url,
        "projectRef": project_ref,
        "username": username,
        "authKind": auth_kind,
    }))
}

pub async fn run_logout_command(
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
    home_dir: &Path,
) -> Result<Value, (i32, String)> {
    let all = sub_args.iter().any(|a| a == "--all");
    let profile = find_flag_value(sub_args, &["--profile"]).or_else(|| flags.env.clone());

    if let Some((url, tok)) = load_cli_token_for_env(home_dir, profile.as_deref()) {
        if let Ok(client) = http_client() {
            let _ = client
                .post(format!("{url}/auth/cli/logout"))
                .bearer_auth(&tok)
                .json(&json!({}))
                .send()
                .await;
        }
    } else if let Some(ref tok) = ctx.api_token {
        if let Ok(client) = http_client() {
            let _ = client
                .post(format!("{}/auth/cli/logout", ctx.api_url))
                .bearer_auth(tok)
                .json(&json!({}))
                .send()
                .await;
        }
    }

    let removed = remove_cli_profile(home_dir, profile.as_deref(), all).map_err(|e| (1, e))?;
    Ok(json!({ "ok": true, "removed": removed, "all": all }))
}

pub async fn run_whoami_command(
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
    home_dir: &Path,
) -> Result<Value, (i32, String)> {
    if sub_args.iter().any(|a| a == "--all") {
        let profiles = list_cli_profiles(home_dir);
        return Ok(json!({ "ok": true, "profiles": profiles }));
    }
    let profile = find_flag_value(sub_args, &["--profile"]).or_else(|| flags.env.clone());
    let Some((api_url, token)) = load_cli_token_for_env(home_dir, profile.as_deref())
        .or_else(|| ctx.api_token.clone().map(|t| (ctx.api_url.clone(), t)))
    else {
        return Err((1, "not logged in; run `supacloud-cli login`".to_owned()));
    };

    let mut session_info = Value::Null;
    if let Ok(client) = http_client() {
        if let Ok(resp) = client
            .get(format!("{api_url}/auth/cli/session"))
            .bearer_auth(&token)
            .send()
            .await
        {
            if resp.status().is_success() {
                session_info = resp.json().await.unwrap_or(Value::Null);
            }
        }
    }
    let preview: String = token.chars().take(4).collect();
    Ok(json!({
        "ok": true,
        "apiUrl": api_url,
        "projectRef": ctx.project_ref,
        "environment": ctx.environment,
        "tokenRedacted": format!("{preview}***"),
        "session": session_info,
    }))
}

pub fn run_open_command(
    sub_args: &[String],
    ctx: &LinkedProjectContext,
) -> Result<Value, (i32, String)> {
    let target = sub_args
        .iter()
        .find(|a| !a.starts_with('-'))
        .map(String::as_str)
        .unwrap_or("overview");
    let suffix = match target {
        "overview" => "",
        "sql" => "/sql",
        "tables" => "/editor",
        "database" => "/database/tables",
        "auth" => "/auth/users",
        "storage" => "/storage/buckets",
        "functions" => "/functions",
        "logs" => "/logs/explorer",
        "hosting" => "/hosting",
        "settings" => "/settings/general",
        "tasks" => "/tasks",
        other => {
            return Err((
                2,
                format!("unknown open target '{other}' (overview|sql|tables|database|auth|storage|functions|logs|hosting|settings|tasks)"),
            ));
        }
    };
    let project_ref = ctx.project_ref.as_deref().ok_or_else(|| {
        (
            2,
            "no linked project ref; pass --ref <ref> or run `supacloud-cli link`".to_owned(),
        )
    })?;
    let base = ctx.api_url.trim_end_matches('/');
    let url = format!("{base}/project/{project_ref}{suffix}");
    let url_only = sub_args
        .iter()
        .any(|a| a == "--url_only" || a == "--url-only");
    if url_only {
        println!("{url}");
        return Ok(json!({ "message": url }));
    }
    Ok(json!({
        "ok": true,
        "target": target,
        "projectRef": project_ref,
        "url": url,
    }))
}

pub fn build_mcp_config_json(sub_args: &[String], ctx: &LinkedProjectContext, cwd: &Path) -> Value {
    let project_ref = ctx.project_ref.as_deref().unwrap_or("default");
    let project_dir = find_flag_value(sub_args, &["--project_dir", "--project-dir"])
        .unwrap_or_else(|| cwd.to_string_lossy().into_owned());
    let local = sub_args.iter().any(|a| a == "--local");
    let stdio = sub_args.iter().any(|a| a == "--stdio");
    let lite_url = find_flag_value(sub_args, &["--lite_url", "--lite-url"]);
    let server_key = format!("supacloud-{project_ref}");

    let stdio_config = json!({
        "mcpServers": {
            server_key.clone(): {
                "command": "supacloud",
                "args": if local {
                    vec!["mcp", "serve", "--project_dir", project_dir.as_str()]
                } else {
                    vec!["mcp", "serve", "--remote", "--project_dir", project_dir.as_str()]
                }
            }
        }
    });

    if local || stdio {
        return json!({
            "mode": if local { "local" } else { "stdio" },
            "config": stdio_config,
            "liteUrl": lite_url,
            "safety": {
                "project_binding": project_ref,
                "cross_project_requests": "rejected",
                "secrets_in_output": false
            }
        });
    }

    let endpoint = format!(
        "{}/mcp/projects/{project_ref}",
        ctx.api_url.trim_end_matches('/')
    );
    json!({
        "endpoint": endpoint,
        "http_config": {
            "mcpServers": {
                server_key: {
                    "url": endpoint,
                    "headers": {
                        "Authorization": "Bearer ${SUPACLOUD_API_TOKEN}"
                    }
                }
            }
        },
        "stdio_client_config": stdio_config,
        "safety": {
            "project_binding": project_ref,
            "cross_project_requests": "rejected",
            "secrets_in_output": false
        }
    })
}

pub async fn run_remote_mcp_stdio_proxy(ctx: &LinkedProjectContext) -> i32 {
    let Some(project_ref) = ctx.project_ref.as_deref() else {
        eprintln!("mcp serve --remote requires a linked project ref (use --ref <ref> or `supacloud-cli link`)");
        return 2;
    };
    let Some(token) = ctx.api_token.as_deref().filter(|t| !t.trim().is_empty()) else {
        eprintln!("mcp serve --remote requires login (run `supacloud-cli login` or set SUPACLOUD_API_TOKEN)");
        return 1;
    };
    let Ok(client) = http_client() else {
        eprintln!("failed to initialize HTTP client for remote MCP proxy");
        return 1;
    };
    let endpoint = format!(
        "{}/mcp/projects/{project_ref}",
        ctx.api_url.trim_end_matches('/')
    );
    let mut session_id: Option<String> = None;

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut req = client
            .post(&endpoint)
            .bearer_auth(token)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .body(trimmed.to_owned());
        if let Some(ref sid) = session_id {
            req = req.header("mcp-session-id", sid);
        }
        match req.send().await {
            Ok(resp) => {
                if let Some(sid) = resp
                    .headers()
                    .get("mcp-session-id")
                    .and_then(|v| v.to_str().ok())
                {
                    session_id = Some(sid.to_owned());
                }
                let content_type = resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                let status = resp.status().as_u16();
                let body = resp.text().await.unwrap_or_default();
                if status >= 400 {
                    let safe = redact_token(&body, token);
                    let err_msg = json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": { "code": -32000, "message": format!("HTTP {status}: {safe}") }
                    });
                    let _ = writeln!(out, "{err_msg}");
                    let _ = out.flush();
                    continue;
                }
                if content_type.contains("text/event-stream") {
                    for ev_line in body.lines() {
                        if let Some(data) = ev_line.strip_prefix("data:") {
                            let d = data.trim();
                            if !d.is_empty() {
                                let _ = writeln!(out, "{d}");
                            }
                        }
                    }
                    let _ = out.flush();
                } else if !body.trim().is_empty() {
                    let _ = writeln!(out, "{}", body.trim());
                    let _ = out.flush();
                }
            }
            Err(err) => {
                let safe = redact_token(&err.to_string(), token);
                let err_msg = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32000, "message": safe }
                });
                let _ = writeln!(out, "{err_msg}");
                let _ = out.flush();
            }
        }
    }
    0
}
