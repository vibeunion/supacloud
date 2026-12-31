//! Pure-Rust Management API HTTP client and project-scoped resource commands for `supacloud-cli`.

use crate::jsonc_context::{
    encode_path_segment, enforce_project_write_policy, find_flag_value, first_positional_after,
    parse_csv_flag, parse_dotenv_file, parse_json_payload_arg, GlobalCliFlags,
    LinkedProjectContext,
};
use reqwest::Client;
use serde_json::{json, Map, Value};
use std::path::Path;
use std::time::Duration;

#[derive(Debug)]
pub struct HttpOutcome {
    pub ok: bool,
    pub status: u16,
    pub data: Value,
    pub transport_error: bool,
    pub error_message: Option<String>,
}

pub struct ControlPlaneHttp {
    client: Client,
    pub base_url: String,
    token: String,
}

impl ControlPlaneHttp {
    pub fn from_explicit(
        base_url: &str,
        token: &str,
        explicit_insecure_tls: bool,
    ) -> Result<Self, (i32, String)> {
        let trimmed_token = token.trim();
        if trimmed_token.is_empty() {
            return Err((
                1,
                "This command requires Management API context. Run `supacloud login` (or set SUPACLOUD_API_URL and SUPACLOUD_API_TOKEN)."
                    .to_owned(),
            ));
        }
        let trimmed_url = base_url.trim().trim_end_matches('/');
        if trimmed_url.is_empty() {
            return Err((1, "Management API URL cannot be empty".to_owned()));
        }
        let client = Client::builder()
            .timeout(Duration::from_secs(30))
            .danger_accept_invalid_certs(explicit_insecure_tls)
            .build()
            .map_err(|e| (1, format!("failed to build HTTP client: {e}")))?;
        Ok(Self {
            client,
            base_url: trimmed_url.to_owned(),
            token: trimmed_token.to_owned(),
        })
    }

    pub fn from_context(ctx: &LinkedProjectContext) -> Result<Self, (i32, String)> {
        let token = ctx.api_token.clone().unwrap_or_default();
        let tls_verify_raw = std::env::var("SUPACLOUD_TLS_VERIFY")
            .ok()
            .or_else(|| ctx.resolved_env_vars.get("SUPACLOUD_TLS_VERIFY").cloned());
        let explicit_insecure_tls = tls_verify_raw
            .as_deref()
            .map(|v| {
                matches!(
                    v.trim().to_ascii_lowercase().as_str(),
                    "0" | "false" | "no" | "off"
                )
            })
            .unwrap_or(false);
        Self::from_explicit(&ctx.api_url, &token, explicit_insecure_tls)
    }

    pub fn deploy_timeout() -> Duration {
        let secs = std::env::var("SUPACLOUD_CLI_DEPLOY_TIMEOUT_SECS")
            .ok()
            .and_then(|raw| raw.trim().parse::<u64>().ok())
            .filter(|v| (10..=3600).contains(v))
            .unwrap_or(300);
        Duration::from_secs(secs)
    }

    pub async fn request(&self, method: &str, path: &str, body: Option<&Value>) -> HttpOutcome {
        self.request_with_timeout(method, path, body, None).await
    }

    pub async fn request_with_timeout(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        timeout: Option<Duration>,
    ) -> HttpOutcome {
        let url = format!("{}{path}", self.base_url);
        let mut req = match method {
            "GET" => self.client.get(&url),
            "POST" => self.client.post(&url),
            "PUT" => self.client.put(&url),
            "PATCH" => self.client.patch(&url),
            "DELETE" => self.client.delete(&url),
            _ => {
                return HttpOutcome {
                    ok: false,
                    status: 0,
                    data: Value::Null,
                    transport_error: true,
                    error_message: Some(format!("unsupported HTTP method '{method}'")),
                };
            }
        };
        if let Some(dur) = timeout {
            req = req.timeout(dur);
        }
        if let Some(payload) = body {
            req = req.json(payload);
        }
        let resp = match req.bearer_auth(&self.token).send().await {
            Ok(r) => r,
            Err(e) => {
                return HttpOutcome {
                    ok: false,
                    status: 0,
                    data: Value::Null,
                    transport_error: true,
                    error_message: Some(e.to_string()),
                };
            }
        };
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let data: Value = serde_json::from_str(&text)
            .unwrap_or_else(|_| json!({ "http_status": status, "raw": text }));
        let ok = (200..300).contains(&status);
        HttpOutcome {
            ok,
            status,
            data,
            transport_error: false,
            error_message: if ok {
                None
            } else {
                Some(format!("HTTP {status}"))
            },
        }
    }

    pub async fn put_bytes(
        &self,
        path: &str,
        bytes: Vec<u8>,
        content_type: &str,
        extra_headers: &[(&str, &str)],
        timeout: Duration,
    ) -> HttpOutcome {
        let url = format!("{}{path}", self.base_url);
        let mut req = self
            .client
            .put(&url)
            .timeout(timeout)
            .header("content-type", content_type)
            .header("content-length", bytes.len().to_string());
        for (hk, hv) in extra_headers {
            req = req.header(*hk, *hv);
        }
        let resp = match req.bearer_auth(&self.token).body(bytes).send().await {
            Ok(r) => r,
            Err(e) => {
                return HttpOutcome {
                    ok: false,
                    status: 0,
                    data: Value::Null,
                    transport_error: true,
                    error_message: Some(e.to_string()),
                };
            }
        };
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let data: Value = serde_json::from_str(&text)
            .unwrap_or_else(|_| json!({ "http_status": status, "raw": text }));
        let ok = (200..300).contains(&status);
        HttpOutcome {
            ok,
            status,
            data,
            transport_error: false,
            error_message: if ok {
                None
            } else {
                Some(format!("HTTP {status}"))
            },
        }
    }

    pub async fn post_bytes(
        &self,
        path: &str,
        bytes: Vec<u8>,
        content_type: &str,
        extra_headers: &[(&str, &str)],
        timeout: Duration,
    ) -> HttpOutcome {
        let url = format!("{}{path}", self.base_url);
        let mut req = self
            .client
            .post(&url)
            .timeout(timeout)
            .header("content-type", content_type)
            .header("content-length", bytes.len().to_string());
        for (hk, hv) in extra_headers {
            req = req.header(*hk, *hv);
        }
        let resp = match req.bearer_auth(&self.token).body(bytes).send().await {
            Ok(r) => r,
            Err(e) => {
                return HttpOutcome {
                    ok: false,
                    status: 0,
                    data: Value::Null,
                    transport_error: true,
                    error_message: Some(e.to_string()),
                };
            }
        };
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let data: Value = serde_json::from_str(&text)
            .unwrap_or_else(|_| json!({ "http_status": status, "raw": text }));
        let ok = (200..300).contains(&status);
        HttpOutcome {
            ok,
            status,
            data,
            transport_error: false,
            error_message: if ok {
                None
            } else {
                Some(format!("HTTP {status}"))
            },
        }
    }

    pub async fn get_bytes(
        &self,
        path: &str,
        timeout: Duration,
    ) -> Result<(u16, Vec<(String, String)>, Vec<u8>), (i32, String)> {
        let url = format!("{}{path}", self.base_url);
        let resp = self
            .client
            .get(&url)
            .timeout(timeout)
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|e| (1, format!("HTTP GET '{path}' failed: {e}")))?;
        let status = resp.status().as_u16();
        let headers: Vec<(String, String)> = resp
            .headers()
            .iter()
            .filter_map(|(k, v)| {
                v.to_str()
                    .ok()
                    .map(|val| (k.as_str().to_ascii_lowercase(), val.to_owned()))
            })
            .collect();
        let bytes = resp.bytes().await.map_err(|e| {
            (
                1,
                format!("failed reading response body from '{path}': {e}"),
            )
        })?;
        Ok((status, headers, bytes.to_vec()))
    }

    pub async fn get(&self, path: &str) -> HttpOutcome {
        self.request("GET", path, None).await
    }

    pub async fn post(&self, path: &str, body: Option<&Value>) -> HttpOutcome {
        self.request("POST", path, body).await
    }

    pub async fn post_with_timeout(
        &self,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> HttpOutcome {
        self.request_with_timeout("POST", path, body, Some(timeout))
            .await
    }

    pub async fn put(&self, path: &str, body: Option<&Value>) -> HttpOutcome {
        self.request("PUT", path, body).await
    }

    pub async fn patch(&self, path: &str, body: Option<&Value>) -> HttpOutcome {
        self.request("PATCH", path, body).await
    }

    pub async fn delete(&self, path: &str) -> HttpOutcome {
        self.request("DELETE", path, None).await
    }
}

pub fn require_project_ref(
    ctx: &LinkedProjectContext,
    sub_args: &[String],
    pos_index: usize,
) -> Result<String, (i32, String)> {
    find_flag_value(sub_args, &["--ref", "--project-ref"])
        .or_else(|| ctx.project_ref.clone())
        .or_else(|| first_positional_after(sub_args, pos_index))
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            (
                2,
                "missing project ref; pass --ref <ref> or run `supacloud link --project-ref <ref>`"
                    .to_owned(),
            )
        })
}

pub fn outcome_to_result(out: HttpOutcome) -> Result<Value, (i32, String)> {
    if out.ok {
        return Ok(out.data);
    }
    if out.transport_error {
        return Err((
            1,
            format!(
                "HTTP request failed: {}",
                out.error_message
                    .unwrap_or_else(|| "transport error".to_owned())
            ),
        ));
    }
    Err((1, format!("HTTP {}: {}", out.status, out.data)))
}

fn parse_secrets_map(sub_args: &[String], cwd: &Path) -> Result<Map<String, Value>, (i32, String)> {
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
        if sub_args[i] == "--set" {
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
        let path = cwd.join(file);
        for (k, v) in parse_dotenv_file(&path) {
            map.insert(k, Value::String(v));
        }
    }
    if let Some(raw) = find_flag_value(sub_args, &["--payload", "--secrets"]) {
        let val: Value =
            serde_json::from_str(&raw).map_err(|e| (2, format!("invalid JSON payload: {e}")))?;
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

pub async fn run_project_resource_command(
    cmd: &str,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
    cwd: &Path,
) -> Result<Value, (i32, String)> {
    let http = ControlPlaneHttp::from_context(ctx)?;
    match cmd {
        "project" | "projects" => handle_project(&http, sub_args, ctx, flags).await,
        "logs" | "tail" => handle_logs(&http, cmd, sub_args, ctx).await,
        "secrets" | "secret" => handle_secrets(&http, sub_args, ctx, flags, cwd).await,
        "gateway" => handle_gateway(&http, sub_args, ctx, flags).await,
        "storage" => handle_storage(&http, sub_args, ctx, flags).await,
        "scheduled_functions" | "schedules" => handle_schedules(&http, sub_args, ctx, flags).await,
        "frontend" => handle_frontend_remote(&http, sub_args, ctx, flags).await,
        "auth" => handle_auth(&http, sub_args, ctx, flags).await,
        "oauth_clients" => handle_oauth_clients(&http, sub_args, ctx, flags).await,
        "queue" => handle_queue(&http, sub_args, ctx, flags).await,
        "branch" => handle_branch(&http, sub_args, ctx, flags).await,
        "task_events" => handle_task_events(&http, sub_args, ctx, flags).await,
        "database" => handle_database(&http, sub_args, ctx, flags).await,
        "supabase" => handle_supabase_local(sub_args, cwd),
        other => Err((2, format!("unknown command '{other}'"))),
    }
}

async fn handle_project(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("get");
    if action == "list" {
        return outcome_to_result(http.get("/v1/projects").await);
    }
    let r = require_project_ref(ctx, sub_args, 1)?;
    let enc_r = encode_path_segment(&r);
    match action {
        "get" => outcome_to_result(http.get(&format!("/v1/projects/{enc_r}")).await),
        "endpoints" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/endpoint/projection"))
                .await,
        ),
        "health" => outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/health")).await),
        "services" => outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/services")).await),
        "runtime_snapshot" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/runtime-snapshot"))
                .await,
        ),
        "service_control" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let svc = find_flag_value(sub_args, &["--service"])
                .ok_or_else(|| (2, "missing --service <name>".to_owned()))?;
            let act = find_flag_value(sub_args, &["--action", "--op"])
                .unwrap_or_else(|| "restart".to_owned());
            outcome_to_result(
                http.post(
                    &format!(
                        "/v1/projects/{enc_r}/services/{}/{}",
                        encode_path_segment(&svc),
                        encode_path_segment(&act)
                    ),
                    Some(&json!({})),
                )
                .await,
            )
        }
        "logs" => {
            let log_type = find_flag_value(
                sub_args,
                &["--log_type", "--log-type", "--type", "--service"],
            )
            .unwrap_or_default();
            let qs = if log_type.is_empty() {
                "?limit=200".to_owned()
            } else {
                format!("?limit=200&service={}", encode_path_segment(&log_type))
            };
            outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/logs{qs}")).await)
        }
        "api_keys" | "api-keys" => {
            outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/api-keys")).await)
        }
        "import_supabase" | "import-supabase" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = if find_flag_value(sub_args, &["--data", "--json", "--payload"]).is_some() {
                parse_json_payload_arg(sub_args).map_err(|e| (2, e))?
            } else {
                let jwt_secret = find_flag_value(sub_args, &["--jwt_secret", "--jwt-secret"])
                    .ok_or_else(|| (2, "missing --jwt-secret <secret>".to_owned()))?;
                let mut m = serde_json::Map::new();
                m.insert("jwt_secret".to_owned(), Value::String(jwt_secret));
                if let Some(anon) = find_flag_value(sub_args, &["--anon_key", "--anon-key"]) {
                    m.insert("anon_key".to_owned(), Value::String(anon));
                }
                if let Some(sr) = find_flag_value(
                    sub_args,
                    &["--service_role_key", "--service-role-key"],
                ) {
                    m.insert("service_role_key".to_owned(), Value::String(sr));
                }
                if let Some(legacy_ref) = find_flag_value(
                    sub_args,
                    &["--legacy_jwt_ref", "--legacy-jwt-ref"],
                ) {
                    m.insert("legacy_jwt_ref".to_owned(), Value::String(legacy_ref));
                }
                Value::Object(m)
            };
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/api-keys/import-supabase"),
                    Some(&body),
                )
                .await,
            )
        }
        "settings" => outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/settings")).await),
        "pause" => {
            enforce_project_write_policy(ctx, true, true, Some(&r), flags).map_err(|e| (1, e))?;
            outcome_to_result(
                http.post(&format!("/v1/projects/{enc_r}/pause"), Some(&json!({})))
                    .await,
            )
        }
        "restore" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            outcome_to_result(
                http.post(&format!("/v1/projects/{enc_r}/restore"), Some(&json!({})))
                    .await,
            )
        }
        "tasks" => outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/tasks")).await),
        "task_detail" => {
            let tid = find_flag_value(sub_args, &["--task_id", "--task-id"])
                .ok_or_else(|| (2, "missing --task_id <id>".to_owned()))?;
            outcome_to_result(
                http.get(&format!(
                    "/v1/projects/{enc_r}/tasks/{}",
                    encode_path_segment(&tid)
                ))
                .await,
            )
        }
        "task_cancel" | "task_retry" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let tid = find_flag_value(sub_args, &["--task_id", "--task-id"])
                .ok_or_else(|| (2, "missing --task_id <id>".to_owned()))?;
            let op = if action == "task_cancel" {
                "cancel"
            } else {
                "retry"
            };
            outcome_to_result(
                http.post(
                    &format!(
                        "/v1/projects/{enc_r}/tasks/{}/{op}",
                        encode_path_segment(&tid)
                    ),
                    Some(&json!({})),
                )
                .await,
            )
        }
        "task_stats" => {
            outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/tasks/stats")).await)
        }
        "dlq" => outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/tasks/dlq")).await),
        "background_settings" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/tasks/settings/background"))
                .await,
        ),
        "update_background_settings" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.patch(
                    &format!("/v1/projects/{enc_r}/tasks/settings/background"),
                    Some(&body),
                )
                .await,
            )
        }
        other => Err((2, format!("unsupported project action '{other}'"))),
    }
}

async fn handle_logs(
    http: &ControlPlaneHttp,
    cmd: &str,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
) -> Result<Value, (i32, String)> {
    let r = require_project_ref(ctx, sub_args, 0)?;
    let enc_r = encode_path_segment(&r);
    let follow = cmd == "tail" || sub_args.iter().any(|a| a == "--follow" || a == "-f");
    let log_type = find_flag_value(
        sub_args,
        &["--log_type", "--log-type", "--type", "--service"],
    )
    .unwrap_or_default();
    let qs = if log_type.is_empty() {
        "?limit=200".to_owned()
    } else {
        format!("?limit=200&service={}", encode_path_segment(&log_type))
    };
    let path = format!("/v1/projects/{enc_r}/logs{qs}");
    if follow && std::env::var("SUPACLOUD_LOG_POLL_ONCE").as_deref() != Ok("1") {
        let max_polls: usize = find_flag_value(sub_args, &["--max-polls"])
            .and_then(|v| v.parse().ok())
            .unwrap_or(5);
        let mut last = Value::Null;
        for idx in 0..max_polls {
            last = outcome_to_result(http.get(&path).await)?;
            if idx + 1 < max_polls {
                println!("{}", serde_json::to_string(&last).unwrap_or_default());
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
        return Ok(last);
    }
    outcome_to_result(http.get(&path).await)
}

async fn handle_secrets(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
    cwd: &Path,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("list");
    let r = require_project_ref(ctx, sub_args, 1)?;
    let enc_r = encode_path_segment(&r);
    match action {
        "list" => outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/secrets")).await),
        "upsert" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let map = parse_secrets_map(sub_args, cwd)?;
            let body = Value::Object(map);
            outcome_to_result(
                http.post(&format!("/v1/projects/{enc_r}/secrets"), Some(&body))
                    .await,
            )
        }
        "delete" => {
            enforce_project_write_policy(ctx, true, true, Some(&r), flags).map_err(|e| (1, e))?;
            let name = find_flag_value(sub_args, &["--name", "--key"])
                .or_else(|| first_positional_after(sub_args, 1))
                .ok_or_else(|| (2, "missing secret --name <key>".to_owned()))?;
            outcome_to_result(
                http.delete(&format!(
                    "/v1/projects/{enc_r}/secrets/{}",
                    encode_path_segment(&name)
                ))
                .await,
            )
        }
        other => Err((2, format!("unsupported secrets action '{other}'"))),
    }
}

async fn handle_gateway(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("routes");
    let r = require_project_ref(ctx, sub_args, 1)?;
    let enc_r = encode_path_segment(&r);
    match action {
        "routes" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/gateway/routes"))
                .await,
        ),
        "create_route" | "upsert_route" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let mut body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            if let Some(obj) = body.as_object_mut() {
                let hosts = parse_csv_flag(sub_args, &["--hosts"]);
                if !hosts.is_empty() {
                    obj.insert("hosts".to_owned(), json!(hosts));
                }
                let paths = parse_csv_flag(sub_args, &["--paths"]);
                if !paths.is_empty() {
                    obj.insert("paths".to_owned(), json!(paths));
                }
                if let Some(up) = find_flag_value(sub_args, &["--upstream"]) {
                    obj.insert("upstream".to_owned(), Value::String(up));
                }
            }
            if action == "upsert_route" {
                let route_id = find_flag_value(sub_args, &["--route_id", "--route-id"])
                    .ok_or_else(|| (2, "missing --route_id <id>".to_owned()))?;
                outcome_to_result(
                    http.put(
                        &format!(
                            "/v1/projects/{enc_r}/gateway/routes/{}",
                            encode_path_segment(&route_id)
                        ),
                        Some(&body),
                    )
                    .await,
                )
            } else {
                outcome_to_result(
                    http.post(&format!("/v1/projects/{enc_r}/gateway/routes"), Some(&body))
                        .await,
                )
            }
        }
        "delete_route" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let route_id = find_flag_value(sub_args, &["--route_id", "--route-id"])
                .ok_or_else(|| (2, "missing --route_id <id>".to_owned()))?;
            outcome_to_result(
                http.delete(&format!(
                    "/v1/projects/{enc_r}/gateway/routes/{}",
                    encode_path_segment(&route_id)
                ))
                .await,
            )
        }
        "config" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let mut body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            if let Some(tier) =
                find_flag_value(sub_args, &["--rate_limit_tier", "--rate-limit-tier"])
            {
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("rate_limit_tier".to_owned(), Value::String(tier));
                }
            }
            outcome_to_result(
                http.post(&format!("/v1/projects/{enc_r}/gateway/config"), Some(&body))
                    .await,
            )
        }
        "custom_hostname" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let mut body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            if let Some(host) = find_flag_value(
                sub_args,
                &["--custom_hostname", "--custom-hostname", "--hostname"],
            ) {
                if let Some(obj) = body.as_object_mut() {
                    obj.entry("hostname".to_owned())
                        .or_insert_with(|| Value::String(host));
                }
            }
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/custom-hostname"),
                    Some(&body),
                )
                .await,
            )
        }
        "certificate" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/gateway/certificate"))
                .await,
        ),
        "set_certificate" | "issue_certificate" | "deploy_certificate" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            let (method, suffix) = match action {
                "set_certificate" => ("PUT", ""),
                "issue_certificate" => ("POST", "/issue"),
                _ => ("POST", "/deploy"),
            };
            outcome_to_result(
                http.request(
                    method,
                    &format!("/v1/projects/{enc_r}/gateway/certificate{suffix}"),
                    Some(&body),
                )
                .await,
            )
        }
        "rebuild" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let qs = if sub_args.iter().any(|a| a == "--clean") {
                "?clean=true"
            } else {
                ""
            };
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/gateway/rebuild-all{qs}"),
                    Some(&json!({})),
                )
                .await,
            )
        }
        other => Err((2, format!("unsupported gateway action '{other}'"))),
    }
}

async fn handle_storage(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("status");
    if action == "status" {
        return outcome_to_result(http.get("/v1/platform/storage/status").await);
    }
    let r = require_project_ref(ctx, sub_args, 1)?;
    let enc_r = encode_path_segment(&r);
    match action {
        "config_get" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/storage/config"))
                .await,
        ),
        "config_probe" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/storage/config/probe"),
                    Some(&json!({})),
                )
                .await,
            )
        }
        "adoption_plan" | "config_adoption_plan" => outcome_to_result(
            http.get(&format!(
                "/v1/projects/{enc_r}/storage/config/adoption-plan"
            ))
            .await,
        ),
        "adopt" => {
            enforce_project_write_policy(ctx, true, true, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/storage/config/adopt"),
                    Some(&body),
                )
                .await,
            )
        }
        "buckets" | "list" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/storage/buckets"))
                .await,
        ),
        "bucket_get" | "get_bucket" => {
            let bucket = find_flag_value(sub_args, &["--bucket"])
                .ok_or_else(|| (2, "missing --bucket <name>".to_owned()))?;
            outcome_to_result(
                http.get(&format!(
                    "/v1/projects/{enc_r}/storage/buckets/{}",
                    encode_path_segment(&bucket)
                ))
                .await,
            )
        }
        "bucket_create" | "create_bucket" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/storage/buckets"),
                    Some(&body),
                )
                .await,
            )
        }
        "bucket_update" | "update_bucket" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let bucket = find_flag_value(sub_args, &["--bucket"])
                .ok_or_else(|| (2, "missing --bucket <name>".to_owned()))?;
            let mut body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            if let Some(rev) =
                find_flag_value(sub_args, &["--expected_revision", "--expected-revision"])
            {
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("expected_revision".to_owned(), Value::String(rev));
                }
            }
            outcome_to_result(
                http.patch(
                    &format!(
                        "/v1/projects/{enc_r}/storage/buckets/{}",
                        encode_path_segment(&bucket)
                    ),
                    Some(&body),
                )
                .await,
            )
        }
        "bucket_delete" | "delete_bucket" => {
            enforce_project_write_policy(ctx, true, true, Some(&r), flags).map_err(|e| (1, e))?;
            let bucket = find_flag_value(sub_args, &["--bucket"])
                .ok_or_else(|| (2, "missing --bucket <name>".to_owned()))?;
            let mut params = Vec::new();
            if let Some(rev) =
                find_flag_value(sub_args, &["--expected_revision", "--expected-revision"])
            {
                params.push(format!("expected_revision={}", encode_path_segment(&rev)));
            }
            if sub_args
                .iter()
                .any(|a| a == "--require_empty" || a == "--require-empty")
            {
                params.push("require_empty=true".to_owned());
            }
            let qs = if params.is_empty() {
                String::new()
            } else {
                format!("?{}", params.join("&"))
            };
            outcome_to_result(
                http.delete(&format!(
                    "/v1/projects/{enc_r}/storage/buckets/{}{qs}",
                    encode_path_segment(&bucket)
                ))
                .await,
            )
        }
        "limits_get" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/storage/config"))
                .await,
        ),
        "limits_set" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let limit = find_flag_value(sub_args, &["--file-size-limit", "--file_size_limit"])
                .ok_or_else(|| (2, "missing --file-size-limit <bytes>".to_owned()))?;
            let parsed_limit = limit
                .parse::<u64>()
                .map_err(|_| (2, "invalid --file-size-limit integer".to_owned()))?;
            outcome_to_result(
                http.patch(
                    &format!("/v1/projects/{enc_r}/storage/config"),
                    Some(&json!({ "fileSizeLimit": parsed_limit })),
                )
                .await,
            )
        }
        "files" => {
            let bucket = find_flag_value(sub_args, &["--bucket"])
                .ok_or_else(|| (2, "missing --bucket <name>".to_owned()))?;
            outcome_to_result(
                http.get(&format!(
                    "/v1/projects/{enc_r}/storage/buckets/{}/files",
                    encode_path_segment(&bucket)
                ))
                .await,
            )
        }
        "delete_file" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let bucket = find_flag_value(sub_args, &["--bucket"])
                .ok_or_else(|| (2, "missing --bucket <name>".to_owned()))?;
            let file = find_flag_value(sub_args, &["--file", "--name"])
                .ok_or_else(|| (2, "missing --file <filename>".to_owned()))?;
            outcome_to_result(
                http.delete(&format!(
                    "/v1/projects/{enc_r}/storage/buckets/{}/files/{}",
                    encode_path_segment(&bucket),
                    encode_path_segment(&file)
                ))
                .await,
            )
        }
        other => Err((2, format!("unsupported storage action '{other}'"))),
    }
}

async fn handle_schedules(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("list");
    let r = require_project_ref(ctx, sub_args, 1)?;
    let root = format!(
        "/v1/projects/{}/scheduled-functions",
        encode_path_segment(&r)
    );
    match action {
        "list" => outcome_to_result(http.get(&root).await),
        "get" => {
            let id = find_flag_value(sub_args, &["--id", "--schedule_id", "--schedule-id"])
                .ok_or_else(|| (2, "missing --id <schedule-id>".to_owned()))?;
            outcome_to_result(
                http.get(&format!("{root}/{}", encode_path_segment(&id)))
                    .await,
            )
        }
        "create" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(http.post(&root, Some(&body)).await)
        }
        "update" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let id = find_flag_value(sub_args, &["--id", "--schedule_id", "--schedule-id"])
                .ok_or_else(|| (2, "missing --id <schedule-id>".to_owned()))?;
            let mut body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            if let Some(ts) = find_flag_value(
                sub_args,
                &["--expected_updated_at", "--expected-updated-at"],
            ) {
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("expected_updated_at".to_owned(), Value::String(ts));
                }
            }
            outcome_to_result(
                http.patch(&format!("{root}/{}", encode_path_segment(&id)), Some(&body))
                    .await,
            )
        }
        "delete" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let id = find_flag_value(sub_args, &["--id", "--schedule_id", "--schedule-id"])
                .ok_or_else(|| (2, "missing --id <schedule-id>".to_owned()))?;
            let qs = find_flag_value(
                sub_args,
                &["--expected_updated_at", "--expected-updated-at"],
            )
            .map(|ts| format!("?expected_updated_at={}", encode_path_segment(&ts)))
            .unwrap_or_default();
            outcome_to_result(
                http.delete(&format!("{root}/{}{qs}", encode_path_segment(&id)))
                    .await,
            )
        }
        other => Err((
            2,
            format!("unsupported scheduled_functions action '{other}'"),
        )),
    }
}

async fn handle_frontend_remote(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args
        .first()
        .map(String::as_str)
        .unwrap_or("deployments");
    if action == "frameworks" {
        return outcome_to_result(http.get("/v1/projects/_/frontend/frameworks").await);
    }
    let r = require_project_ref(ctx, sub_args, 1)?;
    let enc_r = encode_path_segment(&r);
    let dep_id = find_flag_value(sub_args, &["--id", "--deployment-id", "--deployment_id"]);
    match action {
        "deployments" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/frontend/deployments"))
                .await,
        ),
        "get" | "logs" | "records" => {
            let id = dep_id.ok_or_else(|| (2, "missing --id <deployment-id>".to_owned()))?;
            let suffix = match action {
                "logs" => "/logs",
                "records" => "/records",
                _ => "",
            };
            outcome_to_result(
                http.get(&format!(
                    "/v1/projects/{enc_r}/frontend/deployments/{}{suffix}",
                    encode_path_segment(&id)
                ))
                .await,
            )
        }
        "create" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/frontend/deployments"),
                    Some(&body),
                )
                .await,
            )
        }
        "update" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let id = dep_id.ok_or_else(|| (2, "missing --id <deployment-id>".to_owned()))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.patch(
                    &format!(
                        "/v1/projects/{enc_r}/frontend/deployments/{}",
                        encode_path_segment(&id)
                    ),
                    Some(&body),
                )
                .await,
            )
        }
        "delete" => {
            enforce_project_write_policy(ctx, true, true, Some(&r), flags).map_err(|e| (1, e))?;
            let id = dep_id.ok_or_else(|| (2, "missing --id <deployment-id>".to_owned()))?;
            outcome_to_result(
                http.delete(&format!(
                    "/v1/projects/{enc_r}/frontend/deployments/{}",
                    encode_path_segment(&id)
                ))
                .await,
            )
        }
        "releases" => {
            let path = if let Some(id) = dep_id {
                format!(
                    "/v1/projects/{enc_r}/frontend/deployments/{}/releases",
                    encode_path_segment(&id)
                )
            } else {
                format!("/v1/projects/{enc_r}/frontend/releases")
            };
            outcome_to_result(http.get(&path).await)
        }
        "rollback" => {
            enforce_project_write_policy(ctx, true, true, Some(&r), flags).map_err(|e| (1, e))?;
            let id = dep_id.unwrap_or_else(|| "web".to_owned());
            let enc_id = encode_path_segment(&id);
            let mut body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            let explicit_rel = find_flag_value(sub_args, &["--release_id", "--release-id"])
                .or_else(|| {
                    body.get("release_id")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                });
            let rel_id = if let Some(rel) = explicit_rel {
                rel
            } else {
                let snap = outcome_to_result(
                    http.get(&format!(
                        "/v1/projects/{enc_r}/frontend/deployments/{enc_id}/rollback-release"
                    ))
                    .await,
                )?;
                let prev_id = snap
                    .pointer("/previous_release/release_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        (
                            1,
                            "no previous release found in rollback-release snapshot".to_owned(),
                        )
                    })?
                    .to_owned();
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
                prev_id
            };
            outcome_to_result(
                http.post(
                    &format!(
                        "/v1/projects/{enc_r}/frontend/deployments/{enc_id}/releases/{}/activate",
                        encode_path_segment(&rel_id)
                    ),
                    Some(&body),
                )
                .await,
            )
        }
        "add_domain" | "remove_domain" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let id = dep_id.ok_or_else(|| (2, "missing --id <deployment-id>".to_owned()))?;
            let domain = find_flag_value(sub_args, &["--domain"])
                .ok_or_else(|| (2, "missing --domain <domain>".to_owned()))?;
            if action == "add_domain" {
                outcome_to_result(
                    http.post(
                        &format!(
                            "/v1/projects/{enc_r}/frontend/deployments/{}/domains",
                            encode_path_segment(&id)
                        ),
                        Some(&json!({ "domain": domain })),
                    )
                    .await,
                )
            } else {
                outcome_to_result(
                    http.delete(&format!(
                        "/v1/projects/{enc_r}/frontend/deployments/{}/domains/{}",
                        encode_path_segment(&id),
                        encode_path_segment(&domain)
                    ))
                    .await,
                )
            }
        }
        "set_env" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let id = dep_id.ok_or_else(|| (2, "missing --id <deployment-id>".to_owned()))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.put(
                    &format!(
                        "/v1/projects/{enc_r}/frontend/deployments/{}/env",
                        encode_path_segment(&id)
                    ),
                    Some(&json!({ "env_vars": body })),
                )
                .await,
            )
        }
        other => Err((2, format!("unsupported frontend action '{other}'"))),
    }
}

async fn handle_auth(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("providers");
    if action == "supported_providers" {
        return outcome_to_result(http.get("/v1/projects/_/auth/supported-providers").await);
    }
    let r = require_project_ref(ctx, sub_args, 1)?;
    let enc_r = encode_path_segment(&r);
    match action {
        "providers" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/auth/providers"))
                .await,
        ),
        "provider_get" => {
            let prov = find_flag_value(sub_args, &["--provider"])
                .ok_or_else(|| (2, "missing --provider <name>".to_owned()))?;
            outcome_to_result(
                http.get(&format!(
                    "/v1/projects/{enc_r}/auth/providers/{}",
                    encode_path_segment(&prov)
                ))
                .await,
            )
        }
        "provider_enable" | "provider_update" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let prov = find_flag_value(sub_args, &["--provider"])
                .ok_or_else(|| (2, "missing --provider <name>".to_owned()))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            let method = if action == "provider_enable" {
                "POST"
            } else {
                "PATCH"
            };
            outcome_to_result(
                http.request(
                    method,
                    &format!(
                        "/v1/projects/{enc_r}/auth/providers/{}",
                        encode_path_segment(&prov)
                    ),
                    Some(&body),
                )
                .await,
            )
        }
        "provider_disable" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let prov = find_flag_value(sub_args, &["--provider"])
                .ok_or_else(|| (2, "missing --provider <name>".to_owned()))?;
            outcome_to_result(
                http.delete(&format!(
                    "/v1/projects/{enc_r}/auth/providers/{}",
                    encode_path_segment(&prov)
                ))
                .await,
            )
        }
        "config_get" | "get_config" | "settings" => {
            outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/auth/config")).await)
        }
        "config_update" | "update_config" | "update_settings" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.patch(&format!("/v1/projects/{enc_r}/auth/config"), Some(&body))
                    .await,
            )
        }
        "wechat_mini" | "wechat_miniprogram" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/auth/wechat/miniprogram"),
                    Some(&body),
                )
                .await,
            )
        }
        "wechat_open" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/auth/wechat/open"),
                    Some(&body),
                )
                .await,
            )
        }
        "wechat_mp" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(&format!("/v1/projects/{enc_r}/auth/wechat/mp"), Some(&body))
                    .await,
            )
        }
        "wechat_status" | "wechat_get" | "get_wechat" => {
            outcome_to_result(http.get(&format!("/v1/projects/{enc_r}/auth/wechat")).await)
        }
        "import_supabase" | "import-supabase" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = if find_flag_value(sub_args, &["--data", "--json", "--payload"]).is_some() {
                parse_json_payload_arg(sub_args).map_err(|e| (2, e))?
            } else {
                let jwt_secret = find_flag_value(sub_args, &["--jwt_secret", "--jwt-secret"])
                    .ok_or_else(|| (2, "missing --jwt-secret <secret>".to_owned()))?;
                let mut m = serde_json::Map::new();
                m.insert("jwt_secret".to_owned(), Value::String(jwt_secret));
                if let Some(anon) = find_flag_value(sub_args, &["--anon_key", "--anon-key"]) {
                    m.insert("anon_key".to_owned(), Value::String(anon));
                }
                if let Some(sr) = find_flag_value(
                    sub_args,
                    &["--service_role_key", "--service-role-key"],
                ) {
                    m.insert("service_role_key".to_owned(), Value::String(sr));
                }
                if let Some(legacy_ref) = find_flag_value(
                    sub_args,
                    &["--legacy_jwt_ref", "--legacy-jwt-ref"],
                ) {
                    m.insert("legacy_jwt_ref".to_owned(), Value::String(legacy_ref));
                }
                Value::Object(m)
            };
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/auth/import-supabase"),
                    Some(&body),
                )
                .await,
            )
        }
        other => Err((2, format!("unsupported auth action '{other}'"))),
    }
}

async fn handle_oauth_clients(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("list");
    let r = require_project_ref(ctx, sub_args, 1)?;
    let root = format!(
        "/v1/projects/{}/auth/oauth-clients",
        encode_path_segment(&r)
    );
    match action {
        "list" => outcome_to_result(http.get(&root).await),
        "get" => {
            let id = find_flag_value(sub_args, &["--client_id", "--client-id", "--id"])
                .ok_or_else(|| (2, "missing --id <client-id>".to_owned()))?;
            outcome_to_result(
                http.get(&format!("{root}/{}", encode_path_segment(&id)))
                    .await,
            )
        }
        "create" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(http.post(&root, Some(&body)).await)
        }
        "update" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let id = find_flag_value(sub_args, &["--client_id", "--client-id", "--id"])
                .ok_or_else(|| (2, "missing --id <client-id>".to_owned()))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.patch(&format!("{root}/{}", encode_path_segment(&id)), Some(&body))
                    .await,
            )
        }
        "delete" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let id = find_flag_value(sub_args, &["--client_id", "--client-id", "--id"])
                .ok_or_else(|| (2, "missing --id <client-id>".to_owned()))?;
            outcome_to_result(
                http.delete(&format!("{root}/{}", encode_path_segment(&id)))
                    .await,
            )
        }
        other => Err((2, format!("unsupported oauth_clients action '{other}'"))),
    }
}

async fn handle_queue(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("list");
    let r = require_project_ref(ctx, sub_args, 1)?;
    let root = format!("/v1/projects/{}/tasks/queues", encode_path_segment(&r));
    let queue_name = find_flag_value(sub_args, &["--queue", "--name"]);
    match action {
        "list" => outcome_to_result(http.get(&root).await),
        "create" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(http.post(&root, Some(&body)).await)
        }
        "send" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let q = queue_name.ok_or_else(|| (2, "missing --queue <name>".to_owned()))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(
                    &format!("{root}/{}/messages", encode_path_segment(&q)),
                    Some(&body),
                )
                .await,
            )
        }
        "read" | "pop" | "archive" | "purge" => {
            enforce_project_write_policy(ctx, true, action == "purge", Some(&r), flags)
                .map_err(|e| (1, e))?;
            let q = queue_name.ok_or_else(|| (2, "missing --queue <name>".to_owned()))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(
                http.post(
                    &format!("{root}/{}/{action}", encode_path_segment(&q)),
                    Some(&body),
                )
                .await,
            )
        }
        "delete_msg" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let q = queue_name.ok_or_else(|| (2, "missing --queue <name>".to_owned()))?;
            let msg_id = find_flag_value(sub_args, &["--msg_id", "--msg-id", "--id"])
                .ok_or_else(|| (2, "missing --msg_id <id>".to_owned()))?;
            outcome_to_result(
                http.delete(&format!(
                    "{root}/{}/messages/{}",
                    encode_path_segment(&q),
                    encode_path_segment(&msg_id)
                ))
                .await,
            )
        }
        "delete" => {
            enforce_project_write_policy(ctx, true, true, Some(&r), flags).map_err(|e| (1, e))?;
            let q = queue_name.ok_or_else(|| (2, "missing --queue <name>".to_owned()))?;
            outcome_to_result(
                http.delete(&format!("{root}/{}", encode_path_segment(&q)))
                    .await,
            )
        }
        "dlq" => {
            let q = queue_name.ok_or_else(|| (2, "missing --queue <name>".to_owned()))?;
            outcome_to_result(
                http.get(&format!("{root}/{}/dlq", encode_path_segment(&q)))
                    .await,
            )
        }
        other => Err((2, format!("unsupported queue action '{other}'"))),
    }
}

async fn handle_branch(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("list");
    let r = require_project_ref(ctx, sub_args, 1)?;
    let root = format!("/v1/projects/{}/branches", encode_path_segment(&r));
    match action {
        "list" => outcome_to_result(http.get(&root).await),
        "create" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(http.post(&root, Some(&body)).await)
        }
        "delete" => {
            enforce_project_write_policy(ctx, true, true, Some(&r), flags).map_err(|e| (1, e))?;
            let br = find_flag_value(sub_args, &["--branch", "--branch_ref", "--branch-ref"])
                .ok_or_else(|| (2, "missing --branch <branch-ref>".to_owned()))?;
            outcome_to_result(
                http.delete(&format!("{root}/{}", encode_path_segment(&br)))
                    .await,
            )
        }
        "promotion_plan" | "promote_plan" => {
            let br = find_flag_value(sub_args, &["--branch", "--branch_ref", "--branch-ref"])
                .ok_or_else(|| (2, "missing --branch <branch-ref>".to_owned()))?;
            outcome_to_result(
                http.get(&format!("{root}/{}/promote/plan", encode_path_segment(&br)))
                    .await,
            )
        }
        "promote" => {
            enforce_project_write_policy(ctx, true, true, Some(&r), flags).map_err(|e| (1, e))?;
            let br = find_flag_value(sub_args, &["--branch", "--branch_ref", "--branch-ref"])
                .ok_or_else(|| (2, "missing --branch <branch-ref>".to_owned()))?;
            outcome_to_result(
                http.post(
                    &format!("{root}/{}/promote", encode_path_segment(&br)),
                    Some(&json!({})),
                )
                .await,
            )
        }
        other => Err((2, format!("unsupported branch action '{other}'"))),
    }
}

async fn handle_task_events(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args
        .first()
        .map(String::as_str)
        .unwrap_or("webhook_get");
    let r = require_project_ref(ctx, sub_args, 1)?;
    let path = format!(
        "/v1/projects/{}/task-events/webhook",
        encode_path_segment(&r)
    );
    match action {
        "webhook_get" => outcome_to_result(http.get(&path).await),
        "webhook_set" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            let body = parse_json_payload_arg(sub_args).map_err(|e| (2, e))?;
            outcome_to_result(http.post(&path, Some(&body)).await)
        }
        "webhook_delete" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            outcome_to_result(http.delete(&path).await)
        }
        other => Err((2, format!("unsupported task_events action '{other}'"))),
    }
}

async fn handle_database(
    http: &ControlPlaneHttp,
    sub_args: &[String],
    ctx: &LinkedProjectContext,
    flags: &GlobalCliFlags,
) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("backups");
    let r = require_project_ref(ctx, sub_args, 1)?;
    let enc_r = encode_path_segment(&r);
    match action {
        "query" => {
            let sql = find_flag_value(sub_args, &["--sql", "--query"])
                .ok_or_else(|| (2, "missing --sql <statement>".to_owned()))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/database/query"),
                    Some(&json!({ "query": sql, "readOnly": true })),
                )
                .await,
            )
        }
        "backups" => outcome_to_result(
            http.get(&format!("/v1/projects/{enc_r}/database/backups"))
                .await,
        ),
        "create_backup" => {
            enforce_project_write_policy(ctx, true, false, Some(&r), flags).map_err(|e| (1, e))?;
            outcome_to_result(
                http.post(
                    &format!("/v1/projects/{enc_r}/database/backups"),
                    Some(&json!({})),
                )
                .await,
            )
        }
        other => Err((2, format!("unsupported database action '{other}'"))),
    }
}

fn handle_supabase_local(sub_args: &[String], cwd: &Path) -> Result<Value, (i32, String)> {
    let action = sub_args.first().map(String::as_str).unwrap_or("status");
    match action {
        "migration_new" => {
            let name = find_flag_value(sub_args, &["--name"])
                .or_else(|| first_positional_after(sub_args, 1))
                .ok_or_else(|| (2, "missing migration name".to_owned()))?;
            let slug: String = name
                .trim()
                .to_ascii_lowercase()
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
                .collect();
            let dir = cwd.join("supabase").join("migrations");
            std::fs::create_dir_all(&dir).map_err(|e| (1, e.to_string()))?;
            let ts = jiff::Timestamp::now().strftime("%Y%m%d%H%M%S").to_string();
            let path = dir.join(format!("{ts}_{slug}.sql"));
            std::fs::write(&path, "-- Write forward-compatible SQL migration here.\n")
                .map_err(|e| (1, e.to_string()))?;
            Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
        }
        "status" => {
            let dir = cwd.join("supabase").join("migrations");
            let mut files = Vec::new();
            if let Ok(entries) = std::fs::read_dir(&dir) {
                for entry in entries.flatten() {
                    if let Some(name) = entry.file_name().to_str() {
                        if name.ends_with(".sql") {
                            files.push(name.to_owned());
                        }
                    }
                }
            }
            files.sort();
            Ok(json!({
                "ok": true,
                "migrationsDir": dir.to_string_lossy(),
                "migrations": files
            }))
        }
        other => Err((2, format!("unsupported supabase action '{other}'"))),
    }
}
