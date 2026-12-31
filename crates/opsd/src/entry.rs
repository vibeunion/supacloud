use crate::{
    auto_ops::PlannedDowntimeCutoverEngine,
    mutation_store::{BoxFuture, InMemoryMutationStore, MutationStorePort},
    postrust_gate::{ExpectedSchemaSurface, HostPostrustRuntime, PostrustGateTimings},
    saga_engine::{CanaryObservationMetrics, PlatformAdaptersPort, ReleaseSagaOrchestrator},
    server::OpsdAppState,
};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use supacloud_contracts::{
    DeclaredResourceBinding, DesiredScheduleSpec, ReleaseCanaryPolicy, StagedMigrationPayload,
};
use supacloud_fs_authority::{
    FrontendAuthorityStore, FunctionAuthorityStore, PostrustPointerStore, SnapshotFileStore,
};
use supacloud_runtime_core::{resolve_socket_addr, shutdown_signal};
use tracing::info;

struct LocalHostAdapters {
    edge_runtime_url: String,
    data_gateway_url: String,
    edge_runtime_token: Option<String>,
    gateway_admin_url: String,
    gateway_admin_token: Option<String>,
    http: reqwest::Client,
}

impl LocalHostAdapters {
    fn from_env() -> Self {
        let default_gw = format!("{}://127.0.0.1:2019", "http");
        let default_er = format!("{}://127.0.0.1:9005", "http");
        let default_dg = format!("{}://127.0.0.1:9112", "http");
        Self {
            edge_runtime_url: std::env::var("EDGE_RUNTIME_INTERNAL_URL").unwrap_or(default_er),
            data_gateway_url: std::env::var("DATA_GATEWAY_INTERNAL_URL").unwrap_or(default_dg),
            edge_runtime_token: std::env::var("EDGE_RUNTIME_MASTER_KEY")
                .ok()
                .or_else(|| std::env::var("MASTER_TOKEN").ok())
                .filter(|token| !token.trim().is_empty()),
            gateway_admin_url: std::env::var("SUPACLOUD_GATEWAY_ADMIN_URL")
                .or_else(|_| std::env::var("PINGAP_ADMIN_URL"))
                .unwrap_or(default_gw),
            gateway_admin_token: std::env::var("SUPACLOUD_GATEWAY_ADMIN_TOKEN")
                .or_else(|_| std::env::var("PINGAP_ADMIN_TOKEN"))
                .ok()
                .filter(|t| !t.trim().is_empty()),
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .expect("http client"),
        }
    }
}

impl PlatformAdaptersPort for LocalHostAdapters {
    fn reconcile_resource_bindings(
        &self,
        _project_ref: String,
        bindings: Vec<DeclaredResourceBinding>,
    ) -> BoxFuture<'_, Result<Vec<String>, String>> {
        Box::pin(async move { Ok(bindings.into_iter().map(|b| b.logical_name).collect()) })
    }

    fn apply_migrations(
        &self,
        project_ref: String,
        migrations: Vec<StagedMigrationPayload>,
    ) -> BoxFuture<'_, Result<(Vec<String>, ExpectedSchemaSurface), String>> {
        Box::pin(async move {
            if !migrations.is_empty() {
                return Err(format!(
                    "migration execution for project {project_ref} requires the Management API migration bridge; refusing to record {} migration(s) as applied without executing SQL",
                    migrations.len()
                ));
            }
            Ok((Vec::new(), ExpectedSchemaSurface::default()))
        })
    }

    fn read_max_migration_version(
        &self,
        _project_ref: String,
    ) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async { Ok(None) })
    }

    fn preheat_functions(
        &self,
        project_ref: String,
        members: Vec<(String, String, String)>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let mut auth = Vec::new();
            if let Some(token) = &self.edge_runtime_token {
                auth.push(("x-supacloud-internal-auth", format!("Bearer {token}")));
            }
            let epoch_resp = self
                .http
                .get(format!(
                    "{}/internal/runtime-activation-epoch",
                    self.edge_runtime_url.trim_end_matches('/')
                ))
                .headers(reqwest::header::HeaderMap::from_iter(
                    auth.iter().filter_map(|(k, v)| {
                        Some((
                            reqwest::header::HeaderName::from_bytes(k.as_bytes()).ok()?,
                            reqwest::header::HeaderValue::from_str(v).ok()?,
                        ))
                    }),
                ))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !epoch_resp.status().is_success() {
                return Err(format!(
                    "edge runtime activation epoch returned HTTP {}",
                    epoch_resp.status()
                ));
            }
            let epoch: serde_json::Value = epoch_resp.json().await.map_err(|e| e.to_string())?;
            let payload = serde_json::json!({
                "runtime_instance_id": epoch.get("runtime_instance_id").cloned().unwrap_or(serde_json::Value::Null),
                "foreground_generation": epoch.get("foreground_generation").cloned().unwrap_or(serde_json::json!(0)),
                "background_generation": epoch.get("background_generation").cloned().unwrap_or(serde_json::json!(0)),
                "functions": members.iter().map(|(slug, version, _sha256)| {
                    serde_json::json!({ "slug": slug, "version": version })
                }).collect::<Vec<_>>()
            });
            let resp = self
                .http
                .post(format!(
                    "{}/internal/project-release-preheat/{}",
                    self.edge_runtime_url.trim_end_matches('/'),
                    project_ref
                ))
                .headers(reqwest::header::HeaderMap::from_iter(
                    auth.iter().filter_map(|(k, v)| {
                        Some((
                            reqwest::header::HeaderName::from_bytes(k.as_bytes()).ok()?,
                            reqwest::header::HeaderValue::from_str(v).ok()?,
                        ))
                    }),
                ))
                .json(&payload)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(format!(
                    "edge project-release-preheat returned HTTP {}",
                    resp.status()
                ));
            }
            let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
            if body.get("schema").and_then(|v| v.as_str())
                != Some("supacloud.project-release-preheat.v1")
            {
                return Err("edge project-release-preheat returned an unexpected schema".to_owned());
            }
            Ok(())
        })
    }

    fn configure_frontend_gateway_route(
        &self,
        project_ref: String,
        _deployment_id: String,
        _release_id: Option<String>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let mut req = self
                .http
                .post(format!(
                    "{}/api/v1/reconcile",
                    self.gateway_admin_url.trim_end_matches('/')
                ))
                .json(&serde_json::json!({ "project_ref": project_ref }));
            if let Some(ref tok) = self.gateway_admin_token {
                req = req.bearer_auth(tok);
            }
            let resp = req.send().await.map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(format!("edge gateway reconcile failed: {text}"));
            }
            Ok(())
        })
    }

    fn read_frontend_gateway_route(
        &self,
        project_ref: String,
        deployment_id: String,
    ) -> BoxFuture<'_, Result<Option<String>, String>> {
        Box::pin(async move {
            let mut req = self.http.get(format!(
                "{}/api/v1/frontends/{}/{}",
                self.gateway_admin_url.trim_end_matches('/'),
                project_ref,
                deployment_id
            ));
            if let Some(ref tok) = self.gateway_admin_token {
                req = req.bearer_auth(tok);
            }
            let resp = req.send().await.map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(format!("edge gateway frontend readback failed: {text}"));
            }
            let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
            Ok(body
                .get("static_root")
                .and_then(|v| v.as_str())
                .map(str::to_owned))
        })
    }

    fn read_schedules(
        &self,
        _project_ref: String,
    ) -> BoxFuture<'_, Result<Vec<DesiredScheduleSpec>, String>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn converge_schedules(
        &self,
        _project_ref: String,
        _desired: Vec<DesiredScheduleSpec>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn verify_canary(
        &self,
        project_ref: String,
        policy: ReleaseCanaryPolicy,
    ) -> BoxFuture<'_, Result<CanaryObservationMetrics, String>> {
        Box::pin(async move {
            for smoke in &policy.smoke_paths {
                let url = format!(
                    "{}/dispatch/{}/{}{}",
                    self.edge_runtime_url, project_ref, smoke.slug, smoke.path
                );
                let resp = self
                    .http
                    .get(&url)
                    .header("x-supacloud-canary", "1")
                    .send()
                    .await
                    .map_err(|e| e.to_string())?;
                if resp.status().as_u16() != smoke.expected_status {
                    return Err(format!(
                        "smoke probe {}{} expected {}, got {}",
                        smoke.slug,
                        smoke.path,
                        smoke.expected_status,
                        resp.status()
                    ));
                }
            }
            let slo_url = format!(
                "{}/internal/projects/{}/slo-window",
                self.data_gateway_url.trim_end_matches('/'),
                project_ref
            );
            let slo_resp = self
                .http
                .get(slo_url)
                .send()
                .await
                .map_err(|e| format!("failed to read data-gateway canary metrics: {e}"))?;
            if !slo_resp.status().is_success() {
                return Err(format!(
                    "data-gateway canary metrics returned HTTP {}",
                    slo_resp.status()
                ));
            }
            let slo: serde_json::Value = slo_resp
                .json()
                .await
                .map_err(|e| format!("invalid data-gateway canary metrics: {e}"))?;
            let metric =
                |key: &str| -> u32 { slo.get(key).and_then(|v| v.as_u64()).unwrap_or(0) as u32 };
            Ok(CanaryObservationMetrics {
                total_requests: metric("total_requests"),
                server_error_5xx: metric("server_error_5xx"),
                worker_crashes: metric("worker_crashes"),
            })
        })
    }
}

pub async fn run_opsd_with_args(raw_args_slice: &[String]) {
    let base_dir = PathBuf::from(
        std::env::var("SUPACLOUD_STATE_DIR").unwrap_or_else(|_| "/var/lib/supacloud".to_owned()),
    );
    let mut functions_root = PathBuf::from(
        std::env::var("SUPACLOUD_FUNCTIONS_DIR")
            .or_else(|_| std::env::var("FUNCTIONS_ROOT"))
            .unwrap_or_else(|_| base_dir.join("functions").display().to_string()),
    );
    let mut frontend_root = PathBuf::from(
        std::env::var("SUPACLOUD_FRONTEND_DIR")
            .or_else(|_| std::env::var("FRONTEND_SITES_ROOT"))
            .unwrap_or_else(|_| base_dir.join("frontend").display().to_string()),
    );
    let mut snapshot_dir = PathBuf::from(
        std::env::var("SUPACLOUD_SNAPSHOT_DIR")
            .or_else(|_| std::env::var("SNAPSHOT_DIR"))
            .unwrap_or_else(|_| base_dir.display().to_string()),
    );
    let raw_args: Vec<String> = raw_args_slice.to_vec();
    if raw_args.len() == 1 && raw_args[0] == "--systemd-unit-helper-sha256" {
        println!(
            "SupaCloud systemd-unit helper SHA-256: {}",
            crate::privileged_helpers::embedded_systemd_unit_broker_sha256()
        );
        return;
    }
    if raw_args.len() == 1 && raw_args[0] == "--postrust-launcher-sha256" {
        println!(
            "SupaCloud Postrust launcher SHA-256: {}",
            crate::privileged_helpers::embedded_postrust_launcher_sha256()
        );
        return;
    }
    if raw_args.len() == 4
        && raw_args[0] == crate::process_identity::POSTRUST_PROCESS_IDENTITY_PROBE_FLAG
    {
        let code = crate::process_identity::run_postrust_process_identity_probe_cli(&raw_args[1..]);
        if code != 0 {
            std::process::exit(code);
        }
        return;
    }
    if raw_args.len() == 5
        && raw_args[0] == crate::process_identity::POSTRUST_PROCESS_IDENTITY_TERMINATE_FLAG
    {
        let code =
            crate::process_identity::run_postrust_process_identity_terminate_cli(&raw_args[1..]);
        if code != 0 {
            std::process::exit(code);
        }
        return;
    }
    if raw_args.first().map(String::as_str) == Some("privileged-helper") {
        match raw_args.get(1).map(String::as_str).unwrap_or("") {
            "ensure-systemd-broker" => {
                let target = raw_args.get(2).map(String::as_str);
                match crate::privileged_helpers::ensure_systemd_unit_broker_for_startup(
                    target,
                    crate::privileged_helpers::PrivilegedHelperOwner::default(),
                    None,
                ) {
                    Ok(res) => {
                        println!(
                            "{}",
                            serde_json::to_string(&res).unwrap_or_else(|_| "{}".to_owned())
                        );
                        return;
                    }
                    Err(err) => {
                        eprintln!("{err}");
                        std::process::exit(1);
                    }
                }
            }
            "cleanup-failed-units" => {
                match crate::privileged_helpers::cleanup_failed_systemd_unit_broker_jobs().await {
                    Ok(units) => {
                        println!(
                            "{}",
                            serde_json::to_string(&serde_json::json!({ "units": units })).unwrap()
                        );
                        return;
                    }
                    Err(err) => {
                        eprintln!("{err}");
                        std::process::exit(1);
                    }
                }
            }
            other => {
                eprintln!("unknown privileged-helper subcommand '{other}'");
                std::process::exit(2);
            }
        }
    }
    if raw_args.first().map(String::as_str) == Some("postrust-generation") {
        match raw_args.get(1).map(String::as_str).unwrap_or("") {
            "activate" => {
                let (Some(tenant_dir), Some(project_ref), Some(content_file)) =
                    (raw_args.get(2), raw_args.get(3), raw_args.get(4))
                else {
                    eprintln!("usage: supacloud-opsd postrust-generation activate <tenant_dir> <project_ref> <content_file> [uid] [gid]");
                    std::process::exit(2);
                };
                let uid: u32 = raw_args
                    .get(5)
                    .and_then(|s| s.parse().ok())
                    .unwrap_or_else(|| rustix::process::getuid().as_raw());
                let gid: u32 = raw_args
                    .get(6)
                    .and_then(|s| s.parse().ok())
                    .unwrap_or_else(|| rustix::process::getgid().as_raw());
                let content = std::fs::read_to_string(content_file).unwrap_or_else(|e| {
                    eprintln!("failed to read {content_file}: {e}");
                    std::process::exit(1);
                });
                let key = crate::postrust_attestation::resolve_secrets_encryption_key_from_env();
                match crate::postrust_attestation::activate_postrust_generation(
                    &key,
                    tenant_dir,
                    project_ref,
                    &content,
                    None,
                    crate::postrust_attestation::PostrustControlOwnership {
                        control_owner_uid: uid,
                        runtime_group_gid: gid,
                    },
                ) {
                    Ok(act) => {
                        println!("{}", serde_json::to_string(&act).unwrap());
                        return;
                    }
                    Err(err) => {
                        eprintln!("{err}");
                        std::process::exit(1);
                    }
                }
            }
            "binary-sha256" => {
                let Some(bin_path) = raw_args.get(2) else {
                    eprintln!(
                        "usage: supacloud-opsd postrust-generation binary-sha256 <binary_path>"
                    );
                    std::process::exit(2);
                };
                match crate::postrust_attestation::compute_postrust_binary_sha256(bin_path) {
                    Ok(sha) => {
                        println!("{sha}");
                        return;
                    }
                    Err(err) => {
                        eprintln!("{err}");
                        std::process::exit(1);
                    }
                }
            }
            "attest" => {
                let Some(json_file) = raw_args.get(2) else {
                    eprintln!(
                        "usage: supacloud-opsd postrust-generation attest <request_json_file>"
                    );
                    std::process::exit(2);
                };
                let raw = std::fs::read_to_string(json_file).unwrap_or_else(|e| {
                    eprintln!("failed to read {json_file}: {e}");
                    std::process::exit(1);
                });
                let req: crate::postrust_attestation::PostrustAttestationRequest =
                    serde_json::from_str(&raw).unwrap_or_else(|e| {
                        eprintln!("invalid attest request JSON: {e}");
                        std::process::exit(2);
                    });
                let key = crate::postrust_attestation::resolve_secrets_encryption_key_from_env();
                let att = crate::postrust_attestation::attest_postrust_runtime(
                    &key,
                    &req,
                    &crate::postrust_attestation::LiveHostPostrustAttestationOps,
                )
                .await;
                println!("{}", serde_json::to_string(&att).unwrap());
                return;
            }
            other => {
                eprintln!("unknown postrust-generation subcommand '{other}'");
                std::process::exit(2);
            }
        }
    }
    if raw_args.first().map(String::as_str) == Some("frontend-archive-cutover") {
        if let Err(err) =
            crate::frontend_archive_cutover::run_frontend_archive_cutover_cli(&raw_args[1..])
        {
            eprintln!("{err}");
            std::process::exit(1);
        }
        return;
    }
    if raw_args.first().map(String::as_str) == Some("systemd") {
        match raw_args.get(1).map(String::as_str).unwrap_or("") {
            "validate-unit" => {
                let Some(unit_name) = raw_args.get(2) else {
                    eprintln!(
                        "usage: supacloud-opsd systemd validate-unit <unit_name> <unit_file>"
                    );
                    std::process::exit(2);
                };
                let Some(file_path) = raw_args.get(3) else {
                    eprintln!(
                        "usage: supacloud-opsd systemd validate-unit <unit_name> <unit_file>"
                    );
                    std::process::exit(2);
                };
                let content = std::fs::read_to_string(file_path).unwrap_or_else(|e| {
                    eprintln!("failed to read {file_path}: {e}");
                    std::process::exit(1);
                });
                if let Err(err) =
                    crate::systemd_broker::assert_managed_systemd_unit_content(unit_name, &content)
                {
                    eprintln!("{err}");
                    std::process::exit(1);
                }
                return;
            }
            "render-postrust-template" => {
                let bin = raw_args
                    .get(2)
                    .cloned()
                    .unwrap_or_else(|| "/opt/supacloud/postrust-v16.5/bin/postrust".to_owned());
                let cfg_dir = raw_args
                    .get(3)
                    .cloned()
                    .unwrap_or_else(|| "/etc/supabase/tenants".to_owned());
                let mem = raw_args.get(4).cloned().unwrap_or_else(|| "64M".to_owned());
                let cpu: u32 = raw_args.get(5).and_then(|s| s.parse().ok()).unwrap_or(20);
                let rts = raw_args.get(6).cloned().unwrap_or_default();
                let rendered = crate::systemd_templates::render_postrust_systemd_template(
                    &crate::systemd_templates::PostrustSystemdTemplateOptions {
                        postrust_rts: rts,
                        postrust_binary: bin,
                        tenant_config_dir: cfg_dir,
                        memory_max: mem,
                        cpu_weight: cpu,
                    },
                );
                print!("{rendered}");
                return;
            }
            "render-worker-supervisor-template" => {
                let env_disable = std::env::var("WORKER_SUPERVISOR_DISABLE_TCP").ok();
                let opts = match crate::systemd_templates::parse_render_worker_supervisor_cli_args(
                    &raw_args[2..],
                    env_disable.as_deref(),
                ) {
                    Ok(parsed) => parsed,
                    Err(err) => {
                        eprintln!("{err}");
                        std::process::exit(2);
                    }
                };
                let rendered =
                    crate::systemd_templates::render_worker_supervisor_systemd_template(&opts);
                println!("{rendered}");
                return;
            }
            "remove-unit" => {
                let Some(unit_name) = raw_args.get(2) else {
                    eprintln!("usage: supacloud-opsd systemd remove-unit <unit_name>");
                    std::process::exit(2);
                };
                if let Err(err) =
                    crate::systemd_broker::remove_managed_systemd_unit(unit_name).await
                {
                    eprintln!("{err}");
                    std::process::exit(1);
                }
                return;
            }
            other => {
                eprintln!("unknown systemd subcommand '{other}'");
                std::process::exit(2);
            }
        }
    }
    if raw_args.first().map(String::as_str) == Some("host-rpc") {
        let Some(action) = raw_args.get(1) else {
            eprintln!("usage: supacloud-opsd host-rpc <action> [json-file]");
            std::process::exit(2);
        };
        let raw_payload = if let Some(file_path) = raw_args.get(2) {
            match std::fs::read_to_string(file_path) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("failed to read host-rpc payload file: {e}");
                    std::process::exit(2);
                }
            }
        } else {
            use std::io::Read;
            let mut s = String::new();
            let _ = std::io::stdin().read_to_string(&mut s);
            s
        };
        let payload: serde_json::Value = if raw_payload.trim().is_empty() {
            serde_json::json!({})
        } else {
            match serde_json::from_str(&raw_payload) {
                Ok(v) => v,
                Err(e) => {
                    eprintln!("invalid host-rpc JSON payload: {e}");
                    std::process::exit(2);
                }
            }
        };
        let needs_pg = action.starts_with("frontend.");
        let mutations: Arc<dyn MutationStorePort> = if needs_pg {
            if let Ok(dsn) = std::env::var("DATABASE_URL") {
                match supacloud_runtime_core::pg_pool::build_pg_pool(&dsn, 2) {
                    Ok(pool) => Arc::new(crate::mutation_store::PostgresMutationStore::new(pool)),
                    Err(_) => Arc::new(InMemoryMutationStore::new()),
                }
            } else {
                Arc::new(InMemoryMutationStore::new())
            }
        } else {
            Arc::new(InMemoryMutationStore::new())
        };
        let fe_engine = crate::frontend_activation::FrontendReleaseHostEngine::new(
            crate::frontend_release::FrontendReleaseStorage::new(&frontend_root),
            mutations,
            Arc::new(crate::frontend_activation::PingapFrontendGatewayAdapter::from_env()),
        );
        let (status_code, body) =
            crate::release_routes::dispatch_release_rpc(&fe_engine, action, payload).await;
        let envelope = serde_json::json!({
            "status": status_code,
            "body": body,
        });
        println!(
            "{}",
            serde_json::to_string(&envelope).unwrap_or_else(|_| "{}".to_owned())
        );
        return;
    }
    if raw_args.first().map(String::as_str) == Some("cutover") {
        let mut idx = 2usize;
        while idx < raw_args.len() {
            match raw_args[idx].as_str() {
                "--functions-root" => {
                    let value = raw_args
                        .get(idx + 1)
                        .ok_or_else(|| "missing value for --functions-root".to_owned());
                    match value {
                        Ok(v) => functions_root = PathBuf::from(v),
                        Err(err) => {
                            eprintln!("{err}");
                            std::process::exit(2);
                        }
                    }
                    idx += 2;
                }
                "--snapshot-dir" => {
                    let value = raw_args
                        .get(idx + 1)
                        .ok_or_else(|| "missing value for --snapshot-dir".to_owned());
                    match value {
                        Ok(v) => snapshot_dir = PathBuf::from(v),
                        Err(err) => {
                            eprintln!("{err}");
                            std::process::exit(2);
                        }
                    }
                    idx += 2;
                }
                "--frontend-root" => {
                    let value = raw_args
                        .get(idx + 1)
                        .ok_or_else(|| "missing value for --frontend-root".to_owned());
                    match value {
                        Ok(v) => frontend_root = PathBuf::from(v),
                        Err(err) => {
                            eprintln!("{err}");
                            std::process::exit(2);
                        }
                    }
                    idx += 2;
                }
                other => {
                    eprintln!("unknown cutover argument '{other}'");
                    std::process::exit(2);
                }
            }
        }
    }
    let tenants_root = PathBuf::from(
        std::env::var("TENANT_CONFIG_DIR")
            .or_else(|_| std::env::var("SUPACLOUD_TENANTS_DIR"))
            .unwrap_or_else(|_| "/etc/supabase/tenants".to_owned()),
    );
    let signing_key = std::env::var("SUPACLOUD_SNAPSHOT_SIGNING_KEY")
        .unwrap_or_else(|_| "supacloud-default-local-snapshot-key".to_owned())
        .into_bytes();

    let pg_pool = if let Ok(dsn) = std::env::var("DATABASE_URL") {
        match supacloud_runtime_core::pg_pool::build_pg_pool(&dsn, 8) {
            Ok(pool) => Some(pool),
            Err(err) => {
                eprintln!("failed to build DATABASE_URL pool: {err}");
                std::process::exit(1);
            }
        }
    } else {
        None
    };
    let mutations: Arc<dyn MutationStorePort> = if let Some(ref pool) = pg_pool {
        Arc::new(crate::mutation_store::PostgresMutationStore::new(
            pool.clone(),
        ))
    } else {
        Arc::new(InMemoryMutationStore::new())
    };

    let cutover = PlannedDowntimeCutoverEngine {
        mutations: Arc::clone(&mutations),
        functions_fs: FunctionAuthorityStore::new(&functions_root),
        frontend_fs: FrontendAuthorityStore::new(&frontend_root),
        postrust_fs: PostrustPointerStore::new(&tenants_root),
        snapshot_fs: SnapshotFileStore::new(&snapshot_dir),
        snapshot_signing_key: signing_key,
        tenants_root,
    };

    // CLI subcommands for planned-downtime cutover: `supacloud-opsd cutover preflight | migrate`
    if raw_args.first().map(String::as_str) == Some("cutover") {
        match raw_args.get(1).map(String::as_str).unwrap_or("preflight") {
            "preflight" => match cutover.preflight(&functions_root) {
                Ok(report) => {
                    println!("{}", serde_json::to_string_pretty(&report).unwrap());
                    return;
                }
                Err(err) => {
                    eprintln!("cutover preflight failed: {err}");
                    std::process::exit(1);
                }
            },
            "migrate" => match cutover
                .execute_downtime_cutover(&functions_root, 3101)
                .await
            {
                Ok(receipt) => {
                    if let Ok(ctrl_dsn) = std::env::var("DATABASE_URL") {
                        let pgredis_dir = PathBuf::from(
                            std::env::var("PGREDIS_RUNTIME_TENANTS_DIR")
                                .unwrap_or_else(|_| "/etc/supabase/pgredis-tenants".to_owned()),
                        );
                        if let Err(err) = crate::auto_ops::migrate_unexpired_idempotency_keys(
                            &ctrl_dsn,
                            &pgredis_dir,
                            &receipt.migrated_projects,
                        )
                        .await
                        {
                            eprintln!("cutover idempotency migration failed: {err}");
                            std::process::exit(1);
                        }
                    }
                    println!("{}", serde_json::to_string_pretty(&receipt).unwrap());
                    return;
                }
                Err(err) => {
                    eprintln!("cutover migrate failed: {err}");
                    std::process::exit(1);
                }
            },
            other => {
                eprintln!("unknown cutover subcommand '{other}' (expected preflight | migrate)");
                std::process::exit(2);
            }
        }
    }

    if raw_args.first().map(String::as_str) == Some("maintenance") {
        let config = crate::platform_backup::PlatformBackupConfig::from_env(
            functions_root.clone(),
            snapshot_dir.clone(),
        );
        let policy = supacloud_fs_authority::FunctionRetentionPolicy::from_env();
        let force_backup = raw_args
            .iter()
            .skip(1)
            .any(|arg| arg == "--backup" || arg == "--force");
        let report = crate::platform_maintenance::run_maintenance_once(
            &config,
            &policy,
            std::time::SystemTime::now(),
            force_backup,
        );
        println!(
            "{}",
            serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_owned())
        );
        let failed = report.backup_error.is_some()
            || report
                .pgbackrest
                .as_ref()
                .is_some_and(|pg| pg.status == "error");
        if failed {
            std::process::exit(1);
        }
        return;
    }

    let postrust_runtime = Arc::new(HostPostrustRuntime::new(Arc::new(|_ref| {
        Some((3101, "local-jwt-secret".to_owned()))
    })));
    let frontend_release_mutations = Arc::clone(&mutations);
    let orchestrator = Arc::new(ReleaseSagaOrchestrator {
        mutations,
        functions_fs: FunctionAuthorityStore::new(&functions_root),
        frontend_fs: FrontendAuthorityStore::new(&frontend_root),
        postrust: postrust_runtime,
        adapters: Arc::new(LocalHostAdapters::from_env()),
        gate_timings: PostrustGateTimings::default(),
        lease_seconds: 300,
        heartbeat_interval: Duration::from_secs(30),
    });

    let addr = resolve_socket_addr("OPSD_BIND_HOST", &["OPSD_PORT"], "127.0.0.1", 9110)
        .expect("invalid OPSD bind address");

    let dataplane = Arc::new(crate::dataplane_runtime::DataPlaneHostEngine::from_env(
        pg_pool.clone(),
    ));
    let tenant_runtime = Arc::new(crate::tenant_runtime::TenantRuntimeHostEngine::from_env(
        pg_pool.clone(),
        Arc::clone(&dataplane),
    ));
    let maintenance_config = crate::platform_backup::PlatformBackupConfig::from_env(
        functions_root.clone(),
        snapshot_dir.clone(),
    );
    let uds_cancel = tokio_util::sync::CancellationToken::new();
    let maybe_mesh_pair =
        supacloud_runtime_core::cluster_mesh::PeerMeshNode::from_env_optional("opsd");
    let cas_explicit = std::env::var("SUPACLOUD_CLUSTER_CAS_ENABLED")
        .ok()
        .is_some_and(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        });
    let cluster_publisher = if maybe_mesh_pair.is_some() || cas_explicit {
        let cluster_write_pool = std::env::var("SUPACLOUD_CLUSTER_DATABASE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(&u, 2).ok())
            .or_else(|| pg_pool.clone());
        let cluster_read_pool = std::env::var("SUPACLOUD_CLUSTER_READ_REPLICA_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .and_then(|u| supacloud_runtime_core::pg_pool::build_pg_pool(&u, 2).ok());
        let (mesh_opt, bind_opt) = match maybe_mesh_pair {
            Some((m, b)) => (Some(m), Some(b)),
            None => (None, None),
        };
        if let (Some(ref mesh), Some(ref mesh_bind)) = (&mesh_opt, &bind_opt) {
            if let Ok(mesh_listener) = tokio::net::TcpListener::bind(mesh_bind).await {
                info!(
                    node_id = %mesh.node_id(),
                    bind = %mesh_bind,
                    advertise = %mesh.advertise_addr(),
                    "supacloud-opsd cluster peer mesh active"
                );
                tokio::spawn(
                    Arc::clone(mesh).serve_tcp_listener(mesh_listener, uds_cancel.clone()),
                );
                if let Some(ref wp) = cluster_write_pool {
                    let discovery = Arc::new(
                        supacloud_runtime_core::cluster_mesh::PostgresClusterDiscovery::new(
                            wp.clone(),
                            cluster_read_pool.clone(),
                            15_000,
                        ),
                    );
                    mesh.spawn_discovery_loop(
                        discovery,
                        Duration::from_secs(3),
                        uds_cancel.clone(),
                    );
                }
            }
        }
        cluster_write_pool.map(|wp| {
            let node_id = mesh_opt
                .as_ref()
                .map(|m| m.node_id().to_owned())
                .or_else(|| std::env::var("SUPACLOUD_NODE_ID").ok())
                .unwrap_or_else(|| "opsd".to_owned());
            let region = mesh_opt
                .as_ref()
                .and_then(|m| m.region().map(str::to_owned))
                .or_else(supacloud_runtime_core::cluster_mesh::resolve_local_region_from_env);
            let lease_manager =
                supacloud_runtime_core::cluster_lease::ClusterSingletonLeaseManager::new(
                    node_id,
                    "opsd",
                    region.as_deref(),
                    Arc::new(
                        supacloud_runtime_core::cluster_lease::PostgresSingletonLeaseStore::new(
                            wp.clone(),
                            cluster_read_pool.clone(),
                        ),
                    ),
                    mesh_opt.clone(),
                );
            crate::server::OpsdClusterSnapshotPublisher {
                mesh: mesh_opt,
                cas: supacloud_runtime_core::cluster_cas::LocalCasMaterializer::new(Arc::new(
                    supacloud_runtime_core::cluster_cas::PostgresClusterCasStore::new(
                        wp,
                        cluster_read_pool,
                    ),
                )),
                lease_manager,
            }
        })
    } else {
        None
    };
    let opsd_lease_manager = cluster_publisher
        .as_ref()
        .map(|cp| Arc::clone(&cp.lease_manager))
        .unwrap_or_else(|| {
            supacloud_runtime_core::cluster_lease::ClusterSingletonLeaseManager::disabled("opsd")
        });

    let frontend_release = Arc::new(
        crate::frontend_activation::FrontendReleaseHostEngine::new(
            crate::frontend_release::FrontendReleaseStorage::new(&frontend_root),
            frontend_release_mutations,
            Arc::new(crate::frontend_activation::PingapFrontendGatewayAdapter::from_env()),
        )
        .with_cluster_publisher(cluster_publisher.clone()),
    );

    let app = crate::server::build_opsd_router_with_cluster_publisher(
        Arc::new(OpsdAppState {
            orchestrator,
            cutover,
            dataplane,
            tenant_runtime,
            frontend_release,
            functions_root,
            control_token: std::env::var("OPSD_CONTROL_TOKEN").ok(),
        }),
        cluster_publisher,
    );

    let _reconciler_telemetry = crate::control_reconcilers::spawn_control_reconcilers_with_lease(
        pg_pool,
        Duration::from_secs(30),
        Arc::clone(&opsd_lease_manager),
        uds_cancel.clone(),
    );
    crate::platform_maintenance::spawn_platform_maintenance_with_lease(
        maintenance_config,
        Arc::clone(&opsd_lease_manager),
        uds_cancel.clone(),
    );
    #[cfg(unix)]
    let uds_task = std::env::var("OPSD_UDS_PATH")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|p| {
            let sock = PathBuf::from(p.trim());
            info!("supacloud-opsd UDS listener bound at {}", sock.display());
            let app_uds = app.clone();
            let tok = uds_cancel.clone();
            tokio::spawn(async move {
                let _ = supacloud_runtime_core::uds::serve_axum_over_uds(sock, app_uds, tok).await;
            })
        });

    info!("SupaCloud Autonomous Rust Control-Plane (supacloud-opsd) listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .unwrap();
    let _ = opsd_lease_manager.drain_and_handoff_all().await;
    uds_cancel.cancel();
    #[cfg(unix)]
    if let Some(t) = uds_task {
        let _ = t.await;
    }
}
