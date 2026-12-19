use crate::mutation_store::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::time::Duration;
use thiserror::Error;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PostrustReloadTier {
    Notify,
    SigUsr1,
    UnitRestart,
}

impl PostrustReloadTier {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Notify => "notify",
            Self::SigUsr1 => "sigusr1",
            Self::UnitRestart => "unit_restart",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExpectedSchemaSurface {
    /// `table_or_view_name -> set of exposed column names`
    pub tables: BTreeMap<String, BTreeSet<String>>,
    /// `exposed rpc routine names`
    pub rpcs: BTreeSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SchemaSurfaceDiff {
    pub missing_tables: Vec<String>,
    pub missing_columns: Vec<String>,
    pub missing_rpcs: Vec<String>,
}

impl SchemaSurfaceDiff {
    pub fn is_converged(&self) -> bool {
        self.missing_tables.is_empty()
            && self.missing_columns.is_empty()
            && self.missing_rpcs.is_empty()
    }
}

/// Parses Postrust/PostgREST OpenAPI v2 root document and checks whether all
/// expected tables, columns, and RPC functions are present in the live `SchemaCache`.
pub fn diff_openapi_against_expected(
    openapi: &Value,
    expected: &ExpectedSchemaSurface,
) -> SchemaSurfaceDiff {
    let paths = openapi.get("paths").and_then(Value::as_object);
    let definitions = openapi
        .get("definitions")
        .and_then(Value::as_object)
        .or_else(|| {
            openapi
                .get("components")
                .and_then(|c| c.get("schemas"))
                .and_then(Value::as_object)
        });

    let mut missing_tables = Vec::new();
    let mut missing_columns = Vec::new();
    let mut missing_rpcs = Vec::new();

    for (table, expected_cols) in &expected.tables {
        let route_key = format!("/{table}");
        let has_route = paths.is_some_and(|p| p.contains_key(&route_key));
        if !has_route {
            missing_tables.push(table.clone());
            continue;
        }
        let props = definitions
            .and_then(|defs| defs.get(table))
            .and_then(|schema| schema.get("properties"))
            .and_then(Value::as_object);
        for col in expected_cols {
            if !props.is_some_and(|p| p.contains_key(col)) {
                missing_columns.push(format!("{table}.{col}"));
            }
        }
    }

    for rpc in &expected.rpcs {
        let rpc_key = format!("/rpc/{rpc}");
        if !paths.is_some_and(|p| p.contains_key(&rpc_key)) {
            missing_rpcs.push(rpc.clone());
        }
    }

    SchemaSurfaceDiff {
        missing_tables,
        missing_columns,
        missing_rpcs,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcProcessIdentity {
    pub pid: u32,
    pub starttime_ticks: u64,
    pub attested_config_digest: Option<String>,
}

/// Parses Linux `/proc/<pid>/stat` safely by locating the final `)` of `comm`
/// so process names containing spaces or parentheses never shift field offsets.
pub fn parse_proc_stat_starttime(stat_content: &str) -> Option<u64> {
    let close_paren = stat_content.rfind(')')?;
    let after = stat_content.get(close_paren + 2..)?;
    // Field 3 is state (index 0 in `after`), field 22 is `starttime` (index 19 in `after`).
    after.split_whitespace().nth(19)?.parse::<u64>().ok()
}

pub fn inspect_linux_proc_identity(pid: u32) -> Option<ProcProcessIdentity> {
    let proc_dir = format!("/proc/{pid}");
    let stat_raw = fs::read_to_string(Path::new(&proc_dir).join("stat")).ok()?;
    let starttime_ticks = parse_proc_stat_starttime(&stat_raw)?;
    let attested_config_digest = fs::read(Path::new(&proc_dir).join("environ"))
        .ok()
        .and_then(|bytes| {
            bytes
                .split(|&b| b == 0)
                .filter_map(|entry| std::str::from_utf8(entry).ok())
                .find_map(|kv| kv.strip_prefix("SUPACLOUD_ATTEST_CONFIG_DIGEST="))
                .map(str::to_owned)
        });
    Some(ProcProcessIdentity {
        pid,
        starttime_ticks,
        attested_config_digest,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PostrustConvergenceReceipt {
    pub tier_used: PostrustReloadTier,
    pub attempts: u32,
    pub verified_tables: usize,
    pub verified_rpcs: usize,
}

#[derive(Debug, Error)]
pub enum PostrustGateError {
    #[error(
        "postrust schema cache failed to converge within budget for '{project_ref}': {detail}"
    )]
    ConvergenceTimeout { project_ref: String, detail: String },
    #[error("postrust control error for '{project_ref}': {detail}")]
    Control { project_ref: String, detail: String },
}

pub trait PostrustRuntimePort: Send + Sync {
    fn emit_pg_notify(&self, project_ref: String) -> BoxFuture<'_, Result<(), String>>;
    fn probe_ready(&self, project_ref: String) -> BoxFuture<'_, Result<bool, String>>;
    fn fetch_openapi(&self, project_ref: String) -> BoxFuture<'_, Result<Value, String>>;
    fn send_sigusr1(&self, project_ref: String) -> BoxFuture<'_, Result<(), String>>;
    fn restart_unit(&self, project_ref: String) -> BoxFuture<'_, Result<(), String>>;
}

#[derive(Debug, Clone)]
pub struct PostrustGateTimings {
    pub poll_delays: Vec<Duration>,
    pub sigusr1_polls: usize,
    pub restart_polls: usize,
    pub post_action_delay: Duration,
}

impl Default for PostrustGateTimings {
    fn default() -> Self {
        Self {
            poll_delays: vec![
                Duration::from_millis(100),
                Duration::from_millis(200),
                Duration::from_millis(400),
                Duration::from_millis(800),
                Duration::from_millis(1500),
            ],
            sigusr1_polls: 4,
            restart_polls: 6,
            post_action_delay: Duration::from_millis(500),
        }
    }
}

/// Executes the deterministic 3-tier Postrust Schema Reload Gate:
/// Tier 1 (`pg_notify` + poll) -> Tier 2 (`SIGUSR1` direct wakeup) -> Tier 3 (single-unit `supacloud-postrust@<ref>` restart).
pub async fn await_postrust_schema_convergence(
    project_ref: &str,
    expected: &ExpectedSchemaSurface,
    runtime: &dyn PostrustRuntimePort,
    timings: &PostrustGateTimings,
) -> Result<PostrustConvergenceReceipt, PostrustGateError> {
    let mut attempts = 0u32;
    let mut last_failure = String::from("not yet probed");

    let _ = runtime.emit_pg_notify(project_ref.to_owned()).await;
    let mut pool_wedged = false;

    for delay in &timings.poll_delays {
        attempts += 1;
        match runtime.probe_ready(project_ref.to_owned()).await {
            Ok(true) => match runtime.fetch_openapi(project_ref.to_owned()).await {
                Ok(doc) => {
                    let diff = diff_openapi_against_expected(&doc, expected);
                    if diff.is_converged() {
                        return Ok(PostrustConvergenceReceipt {
                            tier_used: PostrustReloadTier::Notify,
                            attempts,
                            verified_tables: expected.tables.len(),
                            verified_rpcs: expected.rpcs.len(),
                        });
                    }
                    last_failure = format!("schema lag: {diff:?}");
                }
                Err(err) => last_failure = format!("openapi fetch failed: {err}"),
            },
            Ok(false) => {
                pool_wedged = true;
                last_failure = "/_/ready reported unhealthy (pool wedged or starting)".to_owned();
                break;
            }
            Err(err) => {
                pool_wedged = true;
                last_failure = format!("/_/ready probe transport error: {err}");
                break;
            }
        }
        tokio::time::sleep(*delay).await;
    }

    if !pool_wedged && runtime.send_sigusr1(project_ref.to_owned()).await.is_ok() {
        for _ in 0..timings.sigusr1_polls {
            tokio::time::sleep(timings.post_action_delay).await;
            attempts += 1;
            if let Ok(true) = runtime.probe_ready(project_ref.to_owned()).await {
                if let Ok(doc) = runtime.fetch_openapi(project_ref.to_owned()).await {
                    let diff = diff_openapi_against_expected(&doc, expected);
                    if diff.is_converged() {
                        return Ok(PostrustConvergenceReceipt {
                            tier_used: PostrustReloadTier::SigUsr1,
                            attempts,
                            verified_tables: expected.tables.len(),
                            verified_rpcs: expected.rpcs.len(),
                        });
                    }
                    last_failure = format!("post-SIGUSR1 schema lag: {diff:?}");
                }
            } else {
                break;
            }
        }
    }

    runtime
        .restart_unit(project_ref.to_owned())
        .await
        .map_err(|detail| PostrustGateError::Control {
            project_ref: project_ref.to_owned(),
            detail,
        })?;

    for _ in 0..timings.restart_polls {
        tokio::time::sleep(timings.post_action_delay).await;
        attempts += 1;
        if let Ok(true) = runtime.probe_ready(project_ref.to_owned()).await {
            if let Ok(doc) = runtime.fetch_openapi(project_ref.to_owned()).await {
                let diff = diff_openapi_against_expected(&doc, expected);
                if diff.is_converged() {
                    return Ok(PostrustConvergenceReceipt {
                        tier_used: PostrustReloadTier::UnitRestart,
                        attempts,
                        verified_tables: expected.tables.len(),
                        verified_rpcs: expected.rpcs.len(),
                    });
                }
                last_failure = format!("post-restart schema lag: {diff:?}");
            }
        }
    }

    Err(PostrustGateError::ConvergenceTimeout {
        project_ref: project_ref.to_owned(),
        detail: last_failure,
    })
}

pub struct HostPostrustRuntime {
    http: reqwest::Client,
    port_resolver: ArcPortResolver,
}

pub type ArcPortResolver = std::sync::Arc<dyn Fn(&str) -> Option<(u16, String)> + Send + Sync>;

impl HostPostrustRuntime {
    pub fn new(port_resolver: ArcPortResolver) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .expect("reqwest client");
        Self {
            http,
            port_resolver,
        }
    }

    fn mint_ephemeral_service_jwt(project_ref: &str, jwt_secret: &str) -> Result<String, String> {
        #[derive(Serialize)]
        struct Claims<'a> {
            role: &'a str,
            iss: &'a str,
            ref_id: &'a str,
            exp: usize,
        }
        let exp = (std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
            + 30) as usize;
        let encoding_key = jsonwebtoken::EncodingKey::from_secret(jwt_secret.as_bytes())
            .map_err(|e| e.to_string())?;
        jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &Claims {
                role: "service_role",
                iss: "supacloud-opsd",
                ref_id: project_ref,
                exp,
            },
            &encoding_key,
        )
        .map_err(|e| e.to_string())
    }
}

impl PostrustRuntimePort for HostPostrustRuntime {
    fn emit_pg_notify(&self, _project_ref: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn probe_ready(&self, project_ref: String) -> BoxFuture<'_, Result<bool, String>> {
        Box::pin(async move {
            let Some((port, _)) = (self.port_resolver)(&project_ref) else {
                return Err(format!("unknown postrust port for {project_ref}"));
            };
            let url = format!("http://127.0.0.1:{port}/_/ready");
            let resp = self
                .http
                .get(&url)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if resp.status().as_u16() == 404 {
                let root = self
                    .http
                    .get(format!("http://127.0.0.1:{port}/"))
                    .send()
                    .await
                    .map_err(|e| e.to_string())?;
                return Ok(!root.status().is_server_error());
            }
            Ok(!resp.status().is_server_error())
        })
    }

    fn fetch_openapi(&self, project_ref: String) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async move {
            let Some((port, secret)) = (self.port_resolver)(&project_ref) else {
                return Err(format!("unknown postrust port for {project_ref}"));
            };
            let jwt = Self::mint_ephemeral_service_jwt(&project_ref, &secret)?;
            let resp = self
                .http
                .get(format!("http://127.0.0.1:{port}/"))
                .header("Accept", "application/openapi+json")
                .header("Authorization", format!("Bearer {jwt}"))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status()));
            }
            resp.json::<Value>().await.map_err(|e| e.to_string())
        })
    }

    fn send_sigusr1(&self, project_ref: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let unit = format!("supacloud-postrust@{project_ref}.service");
            let out = tokio::process::Command::new("systemctl")
                .args(["show", &unit, "--property=MainPID", "--value"])
                .output()
                .await
                .map_err(|e| e.to_string())?;
            if !out.status.success() {
                return Err("systemctl show MainPID failed".to_owned());
            }
            let pid = String::from_utf8_lossy(&out.stdout)
                .trim()
                .parse::<u32>()
                .ok()
                .filter(|p| *p > 1)
                .ok_or_else(|| "inactive MainPID".to_owned())?;
            let before = inspect_linux_proc_identity(pid);
            let after = inspect_linux_proc_identity(pid);
            if before.is_some() && before != after {
                return Err("MainPID starttime changed before SIGUSR1".to_owned());
            }
            #[cfg(unix)]
            {
                let rc = unsafe { libc::kill(pid as libc::pid_t, libc::SIGUSR1) };
                if rc != 0 {
                    return Err(std::io::Error::last_os_error().to_string());
                }
            }
            Ok(())
        })
    }

    fn restart_unit(&self, project_ref: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let unit = format!("supacloud-postrust@{project_ref}.service");
            let status = tokio::process::Command::new("systemctl")
                .args(["restart", &unit])
                .status()
                .await
                .map_err(|e| e.to_string())?;
            if status.success() {
                Ok(())
            } else {
                Err(format!("systemctl restart {unit} exited with {status}"))
            }
        })
    }
}
