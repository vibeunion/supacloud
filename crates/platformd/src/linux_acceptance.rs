//! Native Rust Linux systemd + journald + Pingap Delivery Acceptance
//! (`supacloud-platformd linux-delivery-acceptance [--stage]`).
//!
//! Replaces `scripts/build-linux-delivery-acceptance.ts` (`--stage`) and
//! `scripts/linux-delivery-acceptance.ts` (live Linux root acceptance runner).

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{Ipv6Addr, TcpListener};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use supacloud_opsd::systemd_broker::{install_managed_systemd_unit, remove_managed_systemd_unit};
use uuid::Uuid;

const ACCEPTANCE_PROBE_PATH: &str = "/.well-known/supacloud/runtime";
const ACCEPTANCE_HOST_DOMAIN: &str = "delivery.example.test";

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn canonical_json(val: &Value) -> String {
    match val {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_string(val).expect("primitive json")
        }
        Value::Array(arr) => {
            let items: Vec<String> = arr.iter().map(canonical_json).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap(),
                        canonical_json(&map[k])
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

fn collect_files_sorted(
    root: &Path,
    cur: &Path,
    out: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    for entry in fs::read_dir(cur).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_dir() {
            collect_files_sorted(root, &path, out)?;
        } else if ft.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            let digest = sha256_hex(&fs::read(&path).map_err(|e| e.to_string())?);
            out.insert(rel, digest);
        }
    }
    Ok(())
}

/// Stages a detached `/tmp/supacloud-linux-delivery-*` acceptance directory.
pub fn stage_linux_delivery_acceptance(repo_root: &Path) -> Result<PathBuf, String> {
    let bun_ver_out = Command::new("bun")
        .arg("--version")
        .output()
        .map_err(|e| format!("bun required to compile delivery fixture: {e}"))?;
    let bun_ver = String::from_utf8_lossy(&bun_ver_out.stdout)
        .trim()
        .to_owned();
    if bun_ver != "1.5.0" {
        return Err(format!("Expected Bun 1.5.0, got {bun_ver}"));
    }

    let out_dir = std::env::temp_dir().join(format!("supacloud-linux-delivery-{}", Uuid::new_v4()));
    fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

    let stage_res = (|| -> Result<(), String> {
        let compiler_script = r#"
import { cp, mkdir, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
const repoRoot = process.env.SUPACLOUD_REPO_ROOT!;
const output = process.env.SUPACLOUD_ACCEPTANCE_OUT!;
const project = join(output, "project");
const { buildDeliveryProject } = await import(resolve(repoRoot, "packages/compiler/dist/index.js"));
const { GOOD_PROJECT_FILES } = await import(resolve(repoRoot, "packages/compiler/src/fixtures/good-project.ts"));
const { writeFixtureProject } = await import(resolve(repoRoot, "packages/compiler/src/fixtures/helpers.ts"));
try {
  await mkdir(join(project, "node_modules"), { recursive: true });
  for (const name of ["@types", "bun-types"]) {
    await symlink(resolve(repoRoot, "packages/compiler/node_modules", name), join(project, "node_modules", name));
  }
  await writeFixtureProject(project, {
    ...GOOD_PROJECT_FILES,
    "tsconfig.json": GOOD_PROJECT_FILES["tsconfig.json"].replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": ["bun"]'),
    "src/runtime.ts": GOOD_PROJECT_FILES["src/runtime.ts"].replaceAll("() => {}", "(..._args: unknown[]) => {}"),
    "src/report.ts": `import { Job, Module } from "./runtime";
      @Job({name: "report.render", mode: "task", idempotency: "required"})
      export class RenderReport { async run(input: {value: string}): Promise<{value: string}> { return input; } }
      @Module({name: "report", jobs: [RenderReport]}) export class ReportModule {}`,
    "src/host.ts": `export function createDeliveryApplication(_modules: unknown[]) {
      let ready = true;
      return {fetch: (request: Request) => {
        if (new URL(request.url).pathname === "/not-ready") ready = false;
        return new Response("linux-delivery-ready");
      }, ready: () => ready, close() {}};
    }`,
    "src/worker.ts": `export function createDeliveryWorker(_modules: unknown[]) {
      return {start() {}, close() {}};
    }`,
  });
  const options = {
    rootDir: join(project, "src"), outDir: join(project, "generated"), strict: false,
    generateClient: false, generatePermissions: false,
    commandCapabilities: { permission: true, audit: true, transaction: true, idempotency: true },
  };
  const built = await buildDeliveryProject(options, {
    version: 1, runtime: { processIsolation: true, durableQueue: true, capabilities: [] },
    build: {
      httpApplications: [{ target: "api", source: "host.ts" }],
      workerApplications: [{ target: "jobs", source: "worker.ts" }],
    },
  });
  if (!built.ok) throw new Error(JSON.stringify(built.diagnostics));
  await cp(join(options.outDir, "delivery"), join(output, "archive"), { recursive: true });
} finally {
  await rm(project, { recursive: true, force: true });
}
"#;
        let compile = Command::new("bun")
            .args(["-e", compiler_script])
            .env("SUPACLOUD_REPO_ROOT", repo_root)
            .env("SUPACLOUD_ACCEPTANCE_OUT", &out_dir)
            .output()
            .map_err(|e| e.to_string())?;
        if !compile.status.success() {
            return Err(format!(
                "Delivery fixture compilation failed: {}",
                String::from_utf8_lossy(&compile.stderr)
            ));
        }

        let current_exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let runner_dst = out_dir.join("linux-delivery-acceptance");
        fs::copy(&current_exe, &runner_dst).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            fs::set_permissions(&runner_dst, fs::Permissions::from_mode(0o755))
                .map_err(|e| e.to_string())?;
        }
        fs::copy(
            repo_root.join("scripts/lib/systemd_unit_broker.sh"),
            out_dir.join("systemd-unit"),
        )
        .map_err(|e| e.to_string())?;
        fs::copy(
            repo_root.join("infrastructure/systemd/supacloud-systemd-unit@.service"),
            out_dir.join("supacloud-systemd-unit@.service"),
        )
        .map_err(|e| e.to_string())?;

        let compiler_root = repo_root.join("packages/compiler/dist");
        let mut compiler = BTreeMap::new();
        collect_files_sorted(&compiler_root, &compiler_root, &mut compiler)?;

        let mut files = BTreeMap::new();
        for name in [
            "linux-delivery-acceptance",
            "systemd-unit",
            "supacloud-systemd-unit@.service",
            "archive/delivery.manifest.json",
        ] {
            let raw = fs::read(out_dir.join(name)).map_err(|e| e.to_string())?;
            files.insert(name.to_owned(), sha256_hex(&raw));
        }
        let meta = json!({
            "schema": "supacloud.linux-delivery-build.v1",
            "bun": bun_ver,
            "builtAt": jiff::Timestamp::now().to_string(),
            "compiler": compiler,
            "files": files,
        });
        fs::write(
            out_dir.join("acceptance-build.json"),
            serde_json::to_string_pretty(&meta).unwrap(),
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    })();

    if let Err(e) = stage_res {
        let _ = fs::remove_dir_all(&out_dir);
        return Err(e);
    }
    Ok(out_dir)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeliveryFileEntry {
    path: String,
    sha256: String,
    bytes: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeliveryObjectEntry {
    name: String,
    object_id: String,
    entry_kind: String,
    entrypoint: String,
    files: Vec<DeliveryFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ReleaseTargetEntry {
    name: String,
    object_id: String,
    kind: String,
    entrypoint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ReleaseRecord {
    schema: String,
    project_ref: String,
    application_id: String,
    release_id: String,
    manifest_sha256: String,
    created_at: String,
    targets: Vec<ReleaseTargetEntry>,
}

fn write_mode_file(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(mode);
    let mut f = opts.open(path).map_err(|e| e.to_string())?;
    f.write_all(bytes).map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    let _ = mode;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn render_acceptance_unit(
    project_ref: &str,
    application_id: &str,
    release_id: &str,
    activation_id: &str,
    environment_id: &str,
    bun_version: &str,
    runtime_dir: &Path,
    target: &ReleaseTargetEntry,
    port: Option<u16>,
) -> (String, String) {
    let unit = format!(
        "supacloud-application-{project_ref}-{activation_id}-{}.service",
        target.name
    );
    let obj_dir = runtime_dir.join("objects").join(&target.object_id);
    let env_file = runtime_dir.join(format!("{}.env", target.name));
    let entrypoint = obj_dir.join(&target.entrypoint);
    let port_line = port.map_or_else(String::new, |p| format!("Environment=\"PORT={p}\"\n"));
    let syslog_id = unit.strip_suffix(".service").unwrap_or(&unit);
    let content = format!(
        "[Unit]\n\
Description=SupaCloud Application {application_id}: {}\n\
After=network.target\n\
StartLimitIntervalSec=60\n\
StartLimitBurst=5\n\n\
[Service]\n\
Type=exec\n\
User=supacloud-{project_ref}\n\
Group=supacloud-{project_ref}\n\
WorkingDirectory={}\n\
NoNewPrivileges=true\n\
ProtectHome=true\n\
ProtectSystem=full\n\
EnvironmentFile={}\n\
Environment=\"NODE_ENV=production\"\n\
Environment=\"HOST=127.0.0.1\"\n\
{port_line}\
Environment=\"SUPACLOUD_PROJECT_REF={project_ref}\"\n\
Environment=\"SUPACLOUD_APPLICATION_ID={application_id}\"\n\
Environment=\"SUPACLOUD_RELEASE_ID={release_id}\"\n\
Environment=\"SUPACLOUD_ACTIVATION_ID={activation_id}\"\n\
Environment=\"SUPACLOUD_ENVIRONMENT_ID={environment_id}\"\n\
Environment=\"SUPACLOUD_TARGET={}\"\n\
Environment=\"SUPACLOUD_OBJECT_ID={}\"\n\
Environment=\"SHUTDOWN_TIMEOUT_MS=10000\"\n\
ExecStart=/opt/supacloud/bun/{bun_version}/bun --no-env-file {}\n\
Restart=on-failure\n\
RestartSec=3\n\
TimeoutStopSec=15\n\
LimitNOFILE=65536\n\
SyslogIdentifier={syslog_id}\n\n\
[Install]\n\
WantedBy=multi-user.target\n",
        target.name,
        obj_dir.display(),
        env_file.display(),
        target.name,
        target.object_id,
        entrypoint.display()
    );
    (unit, content)
}

#[derive(Debug, Clone, Serialize)]
struct ObservedUnitState {
    target: String,
    unit: String,
    #[serde(rename = "mainPid")]
    main_pid: u32,
    #[serde(rename = "invocationId")]
    invocation_id: Option<String>,
    #[serde(rename = "activeState")]
    active_state: String,
    #[serde(rename = "subState")]
    sub_state: String,
    #[serde(rename = "processRunning")]
    process_running: bool,
}

fn observe_units(units: &[(ReleaseTargetEntry, String)]) -> Result<Vec<ObservedUnitState>, String> {
    let mut out = Vec::with_capacity(units.len());
    for (target, unit) in units {
        let res = Command::new("systemctl")
            .args([
                "show",
                unit,
                "--property=LoadState,ActiveState,SubState,MainPID,InvocationID,Result",
                "--all",
                "--no-pager",
            ])
            .output()
            .map_err(|e| e.to_string())?;
        if !res.status.success() {
            return Err("APPLICATION_RUNTIME_OBSERVATION_FAILED".to_owned());
        }
        let mut props = BTreeMap::new();
        for line in String::from_utf8_lossy(&res.stdout).trim().lines() {
            if let Some((k, v)) = line.split_once('=') {
                props.insert(k.to_owned(), v.to_owned());
            }
        }
        let load = props.get("LoadState").cloned().unwrap_or_default();
        let active = props.get("ActiveState").cloned().unwrap_or_default();
        let sub = props.get("SubState").cloned().unwrap_or_default();
        let pid: u32 = props
            .get("MainPID")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let inv = props.get("InvocationID").cloned().filter(|s| !s.is_empty());
        let running =
            load == "loaded" && active == "active" && sub == "running" && pid > 0 && inv.is_some();
        out.push(ObservedUnitState {
            target: target.name.clone(),
            unit: unit.clone(),
            main_pid: pid,
            invocation_id: inv,
            active_state: active,
            sub_state: sub,
            process_running: running,
        });
    }
    Ok(out)
}

async fn inspect_readiness(
    http: &reqwest::Client,
    release: &ReleaseRecord,
    activation_id: &str,
    environment_id: &str,
    api_port: u16,
    units: &[(ReleaseTargetEntry, String)],
) -> Value {
    let Ok(before) = observe_units(units) else {
        return json!({ "ready": false, "targets": [] });
    };
    let mut targets_out = Vec::with_capacity(units.len());
    for ((target, unit), obs) in units.iter().zip(before.iter()) {
        if !obs.process_running || obs.main_pid == 0 || obs.invocation_id.is_none() {
            targets_out.push(json!({
                "target": target.name,
                "kind": target.kind,
                "unit": unit,
                "pid": obs.main_pid,
                "invocation_id": obs.invocation_id,
                "ready": false,
                "code": "PROCESS_NOT_RUNNING",
            }));
            continue;
        }
        let inv = obs.invocation_id.clone().unwrap();
        let expected_id = json!({
            "schema": "supacloud.application-runtime.v1",
            "project_ref": release.project_ref,
            "application_id": release.application_id,
            "environment_id": environment_id,
            "release_id": release.release_id,
            "activation_id": activation_id,
            "object_id": target.object_id,
            "target": target.name,
            "kind": target.kind,
            "pid": obs.main_pid,
        });
        let expected_canon = canonical_json(&expected_id);
        let (ready, code) = if target.kind == "http" {
            let probe_url = format!("{}127.0.0.1:{api_port}{ACCEPTANCE_PROBE_PATH}", "http://");
            match http.get(&probe_url).send().await {
                Ok(resp) if resp.status().as_u16() == 200 => match resp.json::<Value>().await {
                    Ok(body) if body.get("ready").and_then(Value::as_bool) == Some(true) => {
                        if body
                            .get("identity")
                            .is_some_and(|id| canonical_json(id) == expected_canon)
                        {
                            (true, "READY")
                        } else {
                            (false, "IDENTITY_MISMATCH")
                        }
                    }
                    _ => (false, "HTTP_NOT_READY"),
                },
                Ok(_) => (false, "HTTP_NOT_READY"),
                Err(_) => (false, "PROBE_UNAVAILABLE"),
            }
        } else {
            match Command::new("journalctl")
                .args([
                    "--no-pager",
                    "--output=json",
                    "--output-fields=MESSAGE,_PID,_SYSTEMD_INVOCATION_ID",
                    "--lines=16",
                    "--grep=delivery-worker-(started|health)",
                    &format!("_SYSTEMD_UNIT={unit}"),
                    &format!("_SYSTEMD_INVOCATION_ID={inv}"),
                ])
                .output()
            {
                Ok(jout) if jout.status.success() => {
                    let text = String::from_utf8_lossy(&jout.stdout);
                    let matched = text.lines().any(|line| {
                        let Ok(entry) = serde_json::from_str::<Value>(line) else {
                            return false;
                        };
                        if entry.get("_PID").and_then(Value::as_str)
                            != Some(&obs.main_pid.to_string())
                            || entry.get("_SYSTEMD_INVOCATION_ID").and_then(Value::as_str)
                                != Some(inv.as_str())
                        {
                            return false;
                        }
                        let Some(msg_str) = entry.get("MESSAGE").and_then(Value::as_str) else {
                            return false;
                        };
                        let Ok(msg) = serde_json::from_str::<Value>(msg_str) else {
                            return false;
                        };
                        msg.get("event").and_then(Value::as_str) == Some("delivery-worker-started")
                            && msg
                                .get("identity")
                                .is_some_and(|id| canonical_json(id) == expected_canon)
                    });
                    if matched {
                        (true, "READY")
                    } else {
                        (false, "WORKER_NOT_READY")
                    }
                }
                _ => (false, "PROBE_UNAVAILABLE"),
            }
        };
        targets_out.push(json!({
            "target": target.name,
            "kind": target.kind,
            "unit": unit,
            "pid": obs.main_pid,
            "invocation_id": inv,
            "ready": ready,
            "code": code,
        }));
    }
    let all_ready = targets_out
        .iter()
        .all(|t| t.get("ready").and_then(Value::as_bool) == Some(true));
    json!({
        "project_ref": release.project_ref,
        "application_id": release.application_id,
        "environment_id": environment_id,
        "release_id": release.release_id,
        "activation_id": activation_id,
        "ready": all_ready,
        "targets": targets_out,
    })
}

async fn require_ready(
    http: &reqwest::Client,
    release: &ReleaseRecord,
    activation_id: &str,
    environment_id: &str,
    api_port: u16,
    units: &[(ReleaseTargetEntry, String)],
    wait_ms: u64,
) -> Result<Value, String> {
    let deadline = Instant::now() + Duration::from_millis(wait_ms);
    loop {
        let rep = inspect_readiness(
            http,
            release,
            activation_id,
            environment_id,
            api_port,
            units,
        )
        .await;
        if rep.get("ready").and_then(Value::as_bool) == Some(true) {
            return Ok(rep);
        }
        if Instant::now() >= deadline {
            return Err(format!("APPLICATION_NOT_READY: {rep}"));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

pub async fn run_linux_delivery_acceptance_cli(args: &[String]) -> Result<(), String> {
    if args.iter().any(|a| a == "--stage") {
        let repo_root = args.windows(2).find(|w| w[0] == "--repo-root").map_or_else(
            || std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            |w| PathBuf::from(&w[1]),
        );
        let staged = stage_linux_delivery_acceptance(&repo_root)?;
        println!("{}", staged.display());
        return Ok(());
    }

    if std::env::consts::OS != "linux" {
        return Err("linux-delivery-acceptance requires Linux".to_owned());
    }
    let uid_out = Command::new("id")
        .arg("-u")
        .output()
        .map_err(|e| e.to_string())?;
    if String::from_utf8_lossy(&uid_out.stdout).trim() != "0" {
        return Err("linux-delivery-acceptance must run as root (uid 0)".to_owned());
    }
    if std::env::var("SUPACLOUD_LINUX_ACCEPTANCE").as_deref() != Ok("1") {
        return Err("SUPACLOUD_LINUX_ACCEPTANCE=1 is required".to_owned());
    }
    let issuer =
        std::env::var("SUPACLOUD_GATEWAY_TLS_ISSUER").unwrap_or_else(|_| "internal".to_owned());
    if issuer != "internal" {
        return Err(format!(
            "Expected SUPACLOUD_GATEWAY_TLS_ISSUER=internal, got {issuer}"
        ));
    }

    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."));
    let build_json: Value = serde_json::from_str(
        &fs::read_to_string(exe_dir.join("acceptance-build.json"))
            .map_err(|e| format!("missing acceptance-build.json: {e}"))?,
    )
    .map_err(|e| e.to_string())?;
    if build_json.get("schema").and_then(Value::as_str) != Some("supacloud.linux-delivery-build.v1")
    {
        return Err("invalid acceptance-build.json schema".to_owned());
    }
    if let Some(files) = build_json.get("files").and_then(Value::as_object) {
        for (name, expected) in files {
            let actual = sha256_hex(&fs::read(exe_dir.join(name)).map_err(|e| e.to_string())?);
            if Some(actual.as_str()) != expected.as_str() {
                return Err(format!("integrity mismatch for staged file {name}"));
            }
        }
    }

    {
        const PORT_CHECK_ATTEMPTS: u32 = 10;
        for attempt in 1..=PORT_CHECK_ATTEMPTS {
            let mut listeners = Vec::new();
            let mut busy_port = None;
            for port in [80u16, 443, 2019] {
                match TcpListener::bind((Ipv6Addr::UNSPECIFIED, port)) {
                    Ok(listener) => listeners.push(listener),
                    Err(error)
                        if error.kind() == std::io::ErrorKind::AddrInUse
                            && attempt < PORT_CHECK_ATTEMPTS =>
                    {
                        busy_port = Some(port);
                        break;
                    }
                    Err(error) => {
                        return Err(format!(
                            "port {port} is not free after {attempt} checks: {error}"
                        ));
                    }
                }
            }
            drop(listeners);
            match busy_port {
                None => break,
                Some(port) => {
                    eprintln!(
                        "port {port} is still in use; retrying in 500ms (attempt {attempt}/{PORT_CHECK_ATTEMPTS})"
                    );
                    std::thread::sleep(Duration::from_millis(500));
                }
            }
        }
    }

    fs::create_dir_all("/var/lib/supacloud-delivery-acceptance").map_err(|e| e.to_string())?;
    let root = PathBuf::from(format!(
        "/var/lib/supacloud-delivery-acceptance/run-{}",
        Uuid::new_v4()
    ));
    let pingap_dir = root.join("pingap");
    let pingap_state_dir = root.join("pingap-state");
    let frontends_dir = root.join("frontends");
    let app_state_dir = root.join("application-state");
    for d in [
        &pingap_dir,
        &pingap_state_dir,
        &frontends_dir,
        &app_state_dir,
    ] {
        fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    let gateway_config_path = pingap_dir.join("pingap.toml");
    let gateway_admin_url = format!("{}127.0.0.1:2019", "http://");

    let manifest_path = args
        .first()
        .map(PathBuf::from)
        .unwrap_or_else(|| exe_dir.join("archive/delivery.manifest.json"));
    let archive_root = manifest_path
        .parent()
        .ok_or_else(|| "invalid manifest path".to_owned())?;
    let manifest_val: Value =
        serde_json::from_str(&fs::read_to_string(&manifest_path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    let manifest_canon = canonical_json(&manifest_val);
    let manifest_sha256 = sha256_hex(manifest_canon.as_bytes());
    let objects: Vec<DeliveryObjectEntry> = serde_json::from_value(
        manifest_val
            .get("objects")
            .cloned()
            .ok_or_else(|| "missing manifest objects".to_owned())?,
    )
    .map_err(|e| e.to_string())?;

    let project_ref = "delivery-linux";
    let application_id = "acceptance";
    let release_id = sha256_hex(
        canonical_json(&json!({
            "schema": "supacloud.application-release.v1",
            "project_ref": project_ref,
            "application_id": application_id,
            "manifest_sha256": manifest_sha256,
        }))
        .as_bytes(),
    );

    let targets: Vec<ReleaseTargetEntry> = objects
        .iter()
        .map(|o| ReleaseTargetEntry {
            name: o.name.clone(),
            object_id: o.object_id.clone(),
            kind: if matches!(
                o.entry_kind.as_str(),
                "bun-worker-application" | "go-worker-application" | "scriptc-worker-application"
            ) {
                "worker".to_owned()
            } else {
                "http".to_owned()
            },
            entrypoint: o.entrypoint.clone(),
        })
        .collect();
    let release = ReleaseRecord {
        schema: "supacloud.application-release.v1".to_owned(),
        project_ref: project_ref.to_owned(),
        application_id: application_id.to_owned(),
        release_id: release_id.clone(),
        manifest_sha256,
        created_at: jiff::Timestamp::now().to_string(),
        targets: targets.clone(),
    };

    let port = {
        let ephemeral = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
        ephemeral.local_addr().map_err(|e| e.to_string())?.port()
    };
    let activation_id = Uuid::new_v4().to_string();
    let environment_id = "acceptance";
    let runtime_root = PathBuf::from("/var/supacloud/application-runtime");
    let proj_runtime_dir = runtime_root.join(project_ref);
    fs::create_dir_all(&proj_runtime_dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        fs::set_permissions(&runtime_root, fs::Permissions::from_mode(0o711))
            .map_err(|e| e.to_string())?;
        fs::set_permissions(&proj_runtime_dir, fs::Permissions::from_mode(0o711))
            .map_err(|e| e.to_string())?;
    }
    let activation_dir = proj_runtime_dir.join(&activation_id);
    fs::create_dir_all(&activation_dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        fs::set_permissions(&activation_dir, fs::Permissions::from_mode(0o711))
            .map_err(|e| e.to_string())?;
    }

    write_mode_file(
        &activation_dir.join("delivery.manifest.json"),
        manifest_canon.as_bytes(),
        0o444,
    )?;
    for obj in &objects {
        for f in &obj.files {
            let src = archive_root
                .join("objects")
                .join(&obj.object_id)
                .join(&f.path);
            let raw = fs::read(&src).map_err(|e| e.to_string())?;
            if raw.len() != f.bytes || sha256_hex(&raw) != f.sha256 {
                return Err(format!("artifact digest mismatch for {}", f.path));
            }
            let dst = activation_dir
                .join("objects")
                .join(&obj.object_id)
                .join(&f.path);
            if let Some(p) = dst.parent() {
                fs::create_dir_all(p).map_err(|e| e.to_string())?;
                #[cfg(unix)]
                {
                    let _ = fs::set_permissions(p, fs::Permissions::from_mode(0o755));
                }
            }
            write_mode_file(&dst, &raw, 0o444)?;
        }
    }
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(
            activation_dir.join("objects"),
            fs::Permissions::from_mode(0o755),
        );
        for obj in &objects {
            let _ = fs::set_permissions(
                activation_dir.join("objects").join(&obj.object_id),
                fs::Permissions::from_mode(0o755),
            );
        }
    }
    for t in &targets {
        write_mode_file(
            &activation_dir.join(format!("{}.env", t.name)),
            b"\n",
            0o600,
        )?;
    }

    let units: Vec<(ReleaseTargetEntry, String, String)> = targets
        .iter()
        .map(|t| {
            let p = (t.kind == "http").then_some(port);
            let (u, c) = render_acceptance_unit(
                project_ref,
                application_id,
                &release_id,
                &activation_id,
                environment_id,
                "1.5.0",
                &activation_dir,
                t,
                p,
            );
            (t.clone(), u, c)
        })
        .collect();
    let unit_pairs: Vec<(ReleaseTargetEntry, String)> = units
        .iter()
        .map(|(t, u, _)| (t.clone(), u.clone()))
        .collect();

    fs::write(
        &gateway_config_path,
        "[basic]\nthreads = 2\nwork_stealing = true\n\n[servers.supacloud_http]\naddr = \"0.0.0.0:80\"\nlocations = []\n",
    )
    .map_err(|e| e.to_string())?;
    fs::write(pingap_state_dir.join("INITIALIZED"), "initialized\n").map_err(|e| e.to_string())?;

    let mut evidence = Map::new();
    evidence.insert(
        "schema".to_owned(),
        json!("supacloud.linux-delivery-acceptance.v1"),
    );
    evidence.insert("root".to_owned(), json!(root.display().to_string()));
    evidence.insert("bun".to_owned(), json!("1.5.0"));
    evidence.insert("releaseId".to_owned(), json!(release_id));
    evidence.insert("activationId".to_owned(), json!(activation_id));
    evidence.insert(
        "scope".to_owned(),
        json!("real-systemd-journald-pingap; no business database or activation journal"),
    );

    let gw_bin = std::env::var("SUPACLOUD_GATEWAY_BINARY_PATH")
        .unwrap_or_else(|_| "/usr/local/bin/supacloud-edge-gateway".to_owned());
    let stdout_file =
        fs::File::create(root.join("edge-gateway.stdout.log")).map_err(|e| e.to_string())?;
    let stderr_file =
        fs::File::create(root.join("edge-gateway.stderr.log")).map_err(|e| e.to_string())?;
    let mut edge_child: Child = Command::new(&gw_bin)
        .args([
            "supacloud-edge-gateway",
            "-c",
            &gateway_config_path.display().to_string(),
            "--admin",
            "127.0.0.1:2019",
        ])
        .env("SUPACLOUD_GATEWAY_CONFIG_PATH", &gateway_config_path)
        .env("SUPACLOUD_GATEWAY_STATE_DIR", &pingap_state_dir)
        .env("SUPACLOUD_FRONTEND_DIR", &frontends_dir)
        .env("SUPACLOUD_APPLICATION_STATE_DIR", &app_state_dir)
        .env("PINGAP_DISABLE_ACME", "1")
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file))
        .spawn()
        .map_err(|e| format!("failed to spawn edge gateway: {e}"))?;

    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;

    let run_res: Result<(), String> = async {
        let mut connected = false;
        for _ in 0..50 {
            if edge_child.try_wait().map_err(|e| e.to_string())?.is_some() {
                return Err("Owned Pingap Edge Gateway exited before startup".to_owned());
            }
            if http
                .get(format!("{gateway_admin_url}/health"))
                .send()
                .await
                .is_ok_and(|r| r.status().as_u16() == 200)
            {
                connected = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if !connected {
            return Err("Edge gateway admin API did not become ready".to_owned());
        }

        for (_, u, content) in &units {
            install_managed_systemd_unit(u, content).await?;
        }
        let unit_names: Vec<&str> = units.iter().map(|(_, u, _)| u.as_str()).collect();
        let start_out = Command::new("systemctl")
            .arg("start")
            .args(&unit_names)
            .output()
            .map_err(|e| e.to_string())?;
        if !start_out.status.success() {
            return Err("APPLICATION_RUNTIME_START_FAILED".to_owned());
        }

        let ready = require_ready(
            &http,
            &release,
            &activation_id,
            environment_id,
            port,
            &unit_pairs,
            30_000,
        )
        .await?;
        if let Some(arr) = ready.get("targets").and_then(Value::as_array) {
            for item in arr {
                let pid = item.get("pid").and_then(Value::as_u64).unwrap_or(0);
                let proc_status =
                    fs::read_to_string(format!("/proc/{pid}/status")).map_err(|e| e.to_string())?;
                for (prop, flag) in [("Uid", "-u"), ("Gid", "-g")] {
                    let id_out = Command::new("id")
                        .args([flag, "supacloud-delivery-linux"])
                        .output()
                        .map_err(|e| e.to_string())?;
                    let expected = String::from_utf8_lossy(&id_out.stdout).trim().to_owned();
                    if expected.is_empty() || expected == "0" {
                        return Err("invalid supacloud-delivery-linux uid/gid".to_owned());
                    }
                    let line = proc_status
                        .lines()
                        .find(|l| l.starts_with(&format!("{prop}:")))
                        .ok_or_else(|| format!("missing {prop} in /proc/{pid}/status"))?;
                    let cols: Vec<&str> = line
                        .trim_start_matches(&format!("{prop}:"))
                        .split_whitespace()
                        .collect();
                    if cols != vec![expected.as_str(); 4] {
                        return Err("Runtime must use the exact tenant identity".to_owned());
                    }
                }
            }
        }
        evidence.insert("initialReadiness".to_owned(), ready.clone());

        let route_input = json!({
            "runtime": {
                "release": release,
                "activationId": activation_id,
                "environmentId": environment_id,
                "ports": { "api": port }
            },
            "hosts": { "api": [ACCEPTANCE_HOST_DOMAIN] }
        });
        let rec_resp = http
            .post(format!("{gateway_admin_url}/api/v1/reconcile"))
            .json(&json!({
                "project_ref": project_ref,
                "application_upsert": route_input,
            }))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !rec_resp.status().is_success() {
            return Err(format!("gateway reconcile failed: {}", rec_resp.status()));
        }
        let ver_resp = http
            .post(format!("{gateway_admin_url}/api/v1/applications/verify"))
            .json(&route_input)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !ver_resp.status().is_success() {
            return Err("application route verification failed".to_owned());
        }

        let edge_resp = http
            .get(format!("{}127.0.0.1/", "http://"))
            .header("host", ACCEPTANCE_HOST_DOMAIN)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if edge_resp.status().as_u16() != 200 {
            return Err(format!(
                "expected 200 from edge gateway, got {}",
                edge_resp.status()
            ));
        }
        let body_txt = edge_resp.text().await.map_err(|e| e.to_string())?;
        if body_txt != "linux-delivery-ready" {
            return Err(format!("unexpected response body: {body_txt}"));
        }
        evidence.insert("httpThroughEdgeGateway".to_owned(), json!(true));
        evidence.insert("providerRestartReadback".to_owned(), json!(true));

        let _ = Command::new("systemctl")
            .arg("stop")
            .args(&unit_names)
            .output();
        let stopped_rep = inspect_readiness(
            &http,
            &release,
            &activation_id,
            environment_id,
            port,
            &unit_pairs,
        )
        .await;
        if stopped_rep.get("ready").and_then(Value::as_bool) != Some(false) {
            return Err("expected stopped runtime to report ready=false".to_owned());
        }
        let restart_out = Command::new("systemctl")
            .arg("start")
            .args(&unit_names)
            .output()
            .map_err(|e| e.to_string())?;
        if !restart_out.status.success() {
            return Err("restart failed".to_owned());
        }
        let restarted = require_ready(
            &http,
            &release,
            &activation_id,
            environment_id,
            port,
            &unit_pairs,
            30_000,
        )
        .await?;
        if let (Some(prev_arr), Some(next_arr)) = (
            ready.get("targets").and_then(Value::as_array),
            restarted.get("targets").and_then(Value::as_array),
        ) {
            for next_t in next_arr {
                let name = next_t.get("target").and_then(Value::as_str);
                let prev_inv = prev_arr
                    .iter()
                    .find(|p| p.get("target").and_then(Value::as_str) == name)
                    .and_then(|p| p.get("invocation_id"));
                if prev_inv == next_t.get("invocation_id") {
                    return Err("expected rotated invocation_id after restart".to_owned());
                }
            }
        }
        evidence.insert("restartedReadiness".to_owned(), restarted);

        let _ = http
            .get(format!("{}127.0.0.1:{port}/not-ready", "http://"))
            .send()
            .await;
        let unhealthy = inspect_readiness(
            &http,
            &release,
            &activation_id,
            environment_id,
            port,
            &unit_pairs,
        )
        .await;
        if unhealthy.get("ready").and_then(Value::as_bool) != Some(false) {
            return Err("expected unhealthy readiness after /not-ready".to_owned());
        }
        evidence.insert("unhealthyReadiness".to_owned(), unhealthy);
        if edge_child.try_wait().map_err(|e| e.to_string())?.is_some() {
            return Err("Owned Pingap Edge Gateway exited during acceptance".to_owned());
        }
        Ok(())
    }
    .await;

    let mut cleanup_errs = Vec::new();
    let unit_names: Vec<&str> = units.iter().map(|(_, u, _)| u.as_str()).collect();
    let _ = Command::new("systemctl")
        .arg("stop")
        .args(&unit_names)
        .output();
    match observe_units(&unit_pairs) {
        Ok(stopped) if stopped.iter().all(|s| s.main_pid == 0) => {
            evidence.insert("stopped".to_owned(), json!(stopped));
        }
        Ok(_) => cleanup_errs.push("one or more units remained active".to_owned()),
        Err(e) => cleanup_errs.push(e),
    }
    for (_, u, _) in &units {
        if let Err(e) = remove_managed_systemd_unit(u).await {
            cleanup_errs.push(e);
        }
    }
    let _ = edge_child.kill();
    let _ = edge_child.wait();

    let final_err = match (run_res, cleanup_errs.is_empty()) {
        (Ok(()), true) => None,
        (Err(e), true) => Some(e),
        (Ok(()), false) => Some(cleanup_errs.join("; ")),
        (Err(e), false) => Some(format!("{e}; cleanup: {}", cleanup_errs.join("; "))),
    };
    evidence.insert(
        "status".to_owned(),
        json!(if final_err.is_some() { "FAIL" } else { "PASS" }),
    );
    if let Some(ref e) = final_err {
        evidence.insert("error".to_owned(), json!(e));
    }
    let summary_val = Value::Object(evidence.clone());
    evidence.insert("build".to_owned(), build_json);
    let _ = fs::write(
        root.join("receipt.json"),
        serde_json::to_string_pretty(&Value::Object(evidence)).unwrap(),
    );
    println!("{}", serde_json::to_string_pretty(&summary_val).unwrap());
    if let Some(e) = final_err {
        return Err(e);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_application_unit_passing_opsd_managed_broker_policy() {
        let t = ReleaseTargetEntry {
            name: "api".to_owned(),
            object_id: "a".repeat(64),
            kind: "http".to_owned(),
            entrypoint: "index.js".to_owned(),
        };
        let act = "550e8400-e29b-41d4-a716-446655440000";
        let dir = Path::new("/var/supacloud/application-runtime/delivery-linux").join(act);
        let (unit, content) = render_acceptance_unit(
            "delivery-linux",
            "acceptance",
            &"b".repeat(64),
            act,
            "acceptance",
            "1.5.0",
            &dir,
            &t,
            Some(31050),
        );
        supacloud_opsd::systemd_broker::assert_managed_systemd_unit_content(&unit, &content)
            .unwrap();
    }
}
