//! CLI & Vibecoding Agent Contract Dispatcher for `supacloud-standalone`.
//!
//! Commands:
//! - `start` / `dev` / `serve` (`--json`, `--project-dir`, `--host`, `--port`, `--db-url`,
//!   `--postgres-dir`, `--postrust-bin`, `--gotrue-bin`, `--full-auth`, `--auth-upstream`,
//!   `--studio`, `--no-studio`, `--apphost`, `--static-dir`)
//! - `handoff` (`--project-dir`, `--module-file`)
//! - `keys` (`--json`, `--service-role` operator-only)
//! - `migrate` / `status`
//! - `complete` / `db check` / `db reset` (`--module-file`)
//! - `gen types` (`--project-dir`, `--output`, `--schema`)
//! - `auth create-user` / `auth dev-tokens`
//! - `checkpoint` (`create`, `list`)
//! - `doctor` (`--json`)
//! - `pack` (`--worker-bin`, `--postrust-bin`, `--gotrue-bin`, `--postgres-dir`, `--bundle-out`, `--base-bin`, `--out`)

use crate::app_bundle::{
    apply_verified_app_migrations, load_verified_application_bundle_with_tier,
    normalize_route_prefix, spawn_verified_app_bundle, AppProxyState, DeliveryTier,
};
use crate::bg_tasks::BackgroundTaskEngine;
use crate::dataplane_ext::DataplaneExtState;
use crate::dev_auth::DevAuthState;
use crate::embedded_runtime::{
    append_bundle_to_binary, build_scr1_bundle, ensure_embedded_runtime, has_embedded_runtime,
    list_postgres_extensions_in_dir, PackRuntimeInput,
};
use crate::gotrue_host::{
    discover_embedded_or_path_gotrue, spawn_ferriskey_if_requested, spawn_gotrue_if_requested,
};
use crate::mqtt_plane::MqttPlaneState;
use crate::pg_engine::{
    apply_forward_migrations, check_rls_completion_with_options, detect_postgres_install_major,
    discover_migrations, discover_postgres_install_dir, generate_typescript_database_types,
    start_or_connect_postgres, MIN_SUPPORTED_POSTGRES_MAJOR,
};
use crate::project_state::{
    build_agent_handoff_with_publishable, ensure_project_secrets, mint_project_keys, mint_user_jwt,
    resolve_project_paths, write_private_json, LoopbackControlState, ProjectPaths,
    DEFAULT_STANDALONE_PORT,
};
use crate::rest_plane::{
    reload_rest_catalog, spawn_postrust_if_available, RestCatalogCache, RestPlaneState,
};
use crate::router::{build_unified_standalone_router_full, StandaloneControlState};
use crate::sidecar_cache::{
    ferriskey_sidecar_spec, inspect_sidecar_without_network, postrust_sidecar_spec,
    resolve_sidecar, EnginePolicy,
};
use crate::storage_local::LocalStorageState;
use crate::worker_host::WorkerHostState;
use parking_lot::RwLock;
use serde_json::{json, Value};
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use supacloud_realtime_gateway::ChannelHub;

pub const STANDALONE_VERSION: &str = "0.70.0-rust-full-parity";

fn flag_val(args: &[String], name: &str) -> Option<String> {
    for (idx, item) in args.iter().enumerate() {
        if item == name {
            return args.get(idx + 1).cloned();
        }
        if let Some(rest) = item.strip_prefix(&format!("{name}=")) {
            return Some(rest.to_owned());
        }
    }
    None
}

fn has_flag(args: &[String], name: &str) -> bool {
    args.iter().any(|a| a == name)
}

fn env_flag_truthy(name: &str) -> bool {
    std::env::var(name).ok().is_some_and(|v| {
        matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

fn is_strict_parity_requested(args: &[String]) -> bool {
    has_flag(args, "--strict-parity")
        || has_flag(args, "--require-postrust")
        || env_flag_truthy("SUPACLOUD_STRICT_PARITY")
}

fn resolve_engine_policy(args: &[String]) -> Result<EnginePolicy, String> {
    let explicit_flag =
        flag_val(args, "--engine-policy").or_else(|| std::env::var("SUPACLOUD_ENGINE_POLICY").ok());
    let parsed_explicit = match explicit_flag.as_deref() {
        Some(raw) => Some(EnginePolicy::parse_str(raw)?),
        None => None,
    };
    let strict_flag = is_strict_parity_requested(args);
    let builtin_flag = has_flag(args, "--builtin-engines") || has_flag(args, "--no-postrust");
    if strict_flag && builtin_flag {
        return Err(
            "--strict-parity cannot be combined with --builtin-engines or --no-postrust".to_owned(),
        );
    }
    if let Some(policy) = parsed_explicit {
        if policy == EnginePolicy::BuiltinOnly && strict_flag {
            return Err(
                "--engine-policy=builtin-only cannot be combined with --strict-parity".to_owned(),
            );
        }
        return Ok(policy);
    }
    if strict_flag {
        Ok(EnginePolicy::StrictParity)
    } else if builtin_flag {
        Ok(EnginePolicy::BuiltinOnly)
    } else {
        Ok(EnginePolicy::MainlineFirst)
    }
}

fn is_verify_zero_eval_requested(args: &[String], strict_parity: bool) -> bool {
    strict_parity
        || has_flag(args, "--verify-zero-eval")
        || env_flag_truthy("SUPACLOUD_VERIFY_ZERO_EVAL")
}

fn is_require_force_rls_requested(args: &[String]) -> bool {
    has_flag(args, "--require-force-rls")
        || has_flag(args, "--strict-parity")
        || env_flag_truthy("SUPACLOUD_REQUIRE_FORCE_RLS")
        || env_flag_truthy("SUPACLOUD_STRICT_PARITY")
}

fn loopback_http_url(host: &str, port: u16) -> String {
    let scheme = "http";
    format!("{scheme}://{host}:{port}")
}

async fn try_call_running_control_rpc(
    control_file: &Path,
    method: &str,
    params: Value,
) -> Option<Result<Value, (u16, Value)>> {
    let raw = fs::read_to_string(control_file).ok()?;
    let ctrl: LoopbackControlState = serde_json::from_str(&raw).ok()?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;
    let resp = client
        .post(&ctrl.rpc_url)
        .bearer_auth(&ctrl.control_token)
        .json(&json!({ "method": method, "params": params }))
        .send()
        .await
        .ok()?;
    let code = resp.status().as_u16();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if (200..300).contains(&code) {
        Some(Ok(val))
    } else {
        Some(Err((code, val)))
    }
}

pub async fn run_standalone_cli(args: &[String]) -> i32 {
    if args.is_empty() {
        if let Ok(dsn) =
            std::env::var("DATA_PLANE_DATABASE_URL").or_else(|_| std::env::var("PGRST_DB_URI"))
        {
            let host = std::env::var("DATA_PLANE_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
            let port = std::env::var("DATA_PLANE_PORT")
                .or_else(|_| std::env::var("PGRST_SERVER_PORT"))
                .unwrap_or_else(|_| "3000".to_owned());
            let synth = vec![
                "serve".to_owned(),
                "--db-url".to_owned(),
                dsn,
                "--host".to_owned(),
                host,
                "--port".to_owned(),
                port,
            ];
            return Box::pin(run_standalone_cli(&synth)).await;
        }
        print_usage();
        return 0;
    }
    if has_flag(args, "--help") || has_flag(args, "-h") {
        print_usage();
        return 0;
    }
    if args.len() == 1 && (args[0] == "--version" || args[0] == "-V" || args[0] == "version") {
        println!("supacloud-standalone {STANDALONE_VERSION}");
        return 0;
    }

    let sub = args[0].as_str();
    let rest = &args[1..];

    if sub == "pack" {
        return run_pack_subcommand(rest);
    }

    let project_dir_raw = flag_val(rest, "--project-dir")
        .or_else(|| flag_val(rest, "--dir"))
        .unwrap_or_else(|| ".".to_owned());
    let project_dir = PathBuf::from(&project_dir_raw);
    let state_dir = flag_val(rest, "--state-dir").map(PathBuf::from);
    let data_dir = flag_val(rest, "--data-dir").map(PathBuf::from);
    let storage_dir = flag_val(rest, "--storage-dir").map(PathBuf::from);
    let paths = resolve_project_paths(
        &project_dir,
        state_dir.as_deref(),
        data_dir.as_deref(),
        storage_dir.as_deref(),
    );

    let host = flag_val(rest, "--host").unwrap_or_else(|| "127.0.0.1".to_owned());
    let port: u16 = flag_val(rest, "--port")
        .and_then(|s| s.parse().ok())
        .unwrap_or(DEFAULT_STANDALONE_PORT);
    let api_url = flag_val(rest, "--api-url").unwrap_or_else(|| loopback_http_url(&host, port));
    let json_out = has_flag(rest, "--json");
    let module_file_arg = flag_val(rest, "--module-file");

    match sub {
        "init" => {
            let _ = fs::create_dir_all(&paths.migrations_dir);
            let _ = fs::create_dir_all(&paths.functions_dir);
            let cfg_toml = paths.project_dir.join("supabase").join("config.toml");
            if !cfg_toml.exists() {
                let _ = fs::write(
                    &cfg_toml,
                    "project_id = \"local\"\n\n[api]\nport = 54321\nschemas = [\"public\", \"storage\"]\n",
                );
            }
            let secrets = match ensure_project_secrets(&paths) {
                Ok(sec) => sec,
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            };
            if json_out {
                println!(
                    "{}",
                    serde_json::to_string(&json!({
                        "ok": true,
                        "project_dir": paths.project_dir.display().to_string(),
                        "project_ref": secrets.project_ref,
                    }))
                    .unwrap_or_default()
                );
            } else {
                println!(
                    "Initialized SupaCloud project in {}",
                    paths.project_dir.display()
                );
            }
            0
        }
        "handoff" => {
            if has_flag(rest, "--service-role") {
                eprintln!("Refusing --service-role in agent handoff");
                return 2;
            }
            let secrets = match ensure_project_secrets(&paths) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            };
            let (anon_key, _) = match mint_project_keys(&secrets) {
                Ok(k) => k,
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            };
            let handoff = build_agent_handoff_with_publishable(
                &api_url,
                &anon_key,
                Some(&secrets.publishable_key),
                &project_dir_raw,
                module_file_arg.as_deref(),
            );
            println!("{}", serde_json::to_string(&handoff).unwrap_or_default());
            0
        }
        "keys" => {
            let want_service = has_flag(rest, "--service-role");
            if json_out && want_service {
                eprintln!("keys --json rejects --service-role per Vibecoding Agent Contract");
                return 2;
            }
            let secrets = match ensure_project_secrets(&paths) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            };
            let (anon_key, service_key) = match mint_project_keys(&secrets) {
                Ok(k) => k,
                Err(e) => {
                    eprintln!("{e}");
                    return 1;
                }
            };
            if json_out {
                let handoff = build_agent_handoff_with_publishable(
                    &api_url,
                    &anon_key,
                    Some(&secrets.publishable_key),
                    &project_dir_raw,
                    module_file_arg.as_deref(),
                );
                println!("{}", serde_json::to_string(&handoff).unwrap_or_default());
            } else if want_service {
                println!("API URL         : {api_url}");
                println!("publishable key : {}", secrets.publishable_key);
                println!("anon key        : {anon_key}");
                println!("secret key      : {}", secrets.secret_key);
                println!("service_role key: {service_key}");
            } else {
                println!("API URL         : {api_url}");
                println!("publishable key : {}", secrets.publishable_key);
                println!("anon key        : {anon_key}");
            }
            0
        }
        "doctor" => run_doctor_subcommand(&paths, rest, json_out),
        "migrate" => run_migrate_subcommand(&paths, rest, json_out).await,
        "status" => run_status_subcommand(&paths, json_out),
        "complete" => run_complete_subcommand(&paths, rest, module_file_arg.as_deref()).await,
        "gen" => match rest.first().map(String::as_str).unwrap_or("") {
            "types" => run_gen_types_subcommand(&paths, &rest[1..]).await,
            other => {
                eprintln!("Unsupported gen subcommand '{other}' (supported: types)");
                2
            }
        },
        "db" => match rest.first().map(String::as_str).unwrap_or("") {
            "check" => {
                run_complete_subcommand(&paths, &rest[1..], module_file_arg.as_deref()).await
            }
            "reset" => {
                let _ = fs::remove_dir_all(&paths.data_dir);
                run_migrate_subcommand(&paths, &rest[1..], json_out).await
            }
            other => {
                eprintln!("Unsupported db subcommand '{other}' (supported: check, reset)");
                2
            }
        },
        "auth" => run_auth_subcommand(&paths, rest, json_out).await,
        "checkpoint" => run_checkpoint_subcommand(&paths, rest, json_out),
        "start" | "dev" | "serve" => {
            if json_out && has_flag(rest, "--service-role") {
                eprintln!("start --json rejects --service-role");
                return 2;
            }
            run_server_subcommand(
                sub == "dev",
                &paths,
                &project_dir_raw,
                &host,
                port,
                &api_url,
                module_file_arg.as_deref(),
                rest,
                json_out,
            )
            .await
        }
        other => {
            eprintln!("Unknown supacloud-standalone command '{other}'");
            print_usage();
            2
        }
    }
}

fn run_pack_subcommand(args: &[String]) -> i32 {
    let worker_bin = flag_val(args, "--worker-bin").map(PathBuf::from);
    let postrust_bin = flag_val(args, "--postrust-bin").map(PathBuf::from);
    let ferriskey_bin = flag_val(args, "--ferriskey-bin").map(PathBuf::from);
    let gotrue_bin = flag_val(args, "--gotrue-bin").map(PathBuf::from);
    let postgres_dir = flag_val(args, "--postgres-dir")
        .or_else(|| flag_val(args, "--pg-dir"))
        .map(PathBuf::from);
    let level: i32 = flag_val(args, "--zstd-level")
        .and_then(|s| s.parse().ok())
        .unwrap_or(9);

    let (bundle, manifest) = match build_scr1_bundle(&PackRuntimeInput {
        bun_worker_bin: worker_bin,
        postrust_bin,
        ferriskey_bin,
        gotrue_bin,
        postgres_dir,
        zstd_level: level,
    }) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("pack failed: {e}");
            return 1;
        }
    };

    if let Some(bundle_out) = flag_val(args, "--bundle-out") {
        let p = PathBuf::from(&bundle_out);
        if let Some(parent) = p.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Err(e) = fs::write(&p, &bundle) {
            eprintln!("failed to write {bundle_out}: {e}");
            return 1;
        }
    }

    let mut out_exe_sha = None;
    if let Some(out_bin) = flag_val(args, "--out").or_else(|| flag_val(args, "--output")) {
        let base_bin = flag_val(args, "--base-bin")
            .map(PathBuf::from)
            .or_else(|| std::env::current_exe().ok());
        let Some(base) = base_bin else {
            eprintln!("--base-bin is required");
            return 2;
        };
        match append_bundle_to_binary(&base, &bundle, Path::new(&out_bin)) {
            Ok(sha) => out_exe_sha = Some((out_bin, sha)),
            Err(e) => {
                eprintln!("failed to append runtime trailer: {e}");
                return 1;
            }
        }
    }

    let mut unique_roles: Vec<String> = manifest.files.iter().map(|f| f.role.clone()).collect();
    unique_roles.sort();
    unique_roles.dedup();

    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "ok": true,
            "compressed_bundle_bytes": bundle.len(),
            "embedded_files": manifest.files.len(),
            "roles": unique_roles,
            "output_binary": out_exe_sha.as_ref().map(|(p, _)| p),
            "output_sha256": out_exe_sha.as_ref().map(|(_, s)| s),
        }))
        .unwrap_or_default()
    );
    0
}

fn run_doctor_subcommand(paths: &ProjectPaths, args: &[String], json_out: bool) -> i32 {
    let engine_policy = match resolve_engine_policy(args) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let runtime_cache = paths.cache_dir.join("standalone-runtime");
    let extracted = ensure_embedded_runtime(&runtime_cache).ok().flatten();
    let embedded_pg_dir = extracted.as_ref().and_then(|e| e.postgres_dir.clone());
    let explicit_pg = flag_val(args, "--postgres-dir")
        .or_else(|| flag_val(args, "--pg-dir"))
        .map(PathBuf::from);
    let pg_dir = discover_postgres_install_dir(
        embedded_pg_dir.as_deref(),
        explicit_pg.as_deref(),
        &paths.cache_dir,
    );
    let pg_major = pg_dir.as_deref().and_then(detect_postgres_install_major);
    let pg_extensions = pg_dir
        .as_deref()
        .map(list_postgres_extensions_in_dir)
        .unwrap_or_default();
    let postrust_resolved = inspect_sidecar_without_network(
        engine_policy,
        &postrust_sidecar_spec(),
        extracted.as_ref().and_then(|e| e.postrust_bin.clone()),
        flag_val(args, "--postrust-bin").map(PathBuf::from),
        &paths.cache_dir,
    );
    let ferriskey_resolved = inspect_sidecar_without_network(
        engine_policy,
        &ferriskey_sidecar_spec(),
        extracted.as_ref().and_then(|e| e.ferriskey_bin.clone()),
        flag_val(args, "--ferriskey-bin").map(PathBuf::from),
        &paths.cache_dir,
    );
    let gotrue_bin = discover_embedded_or_path_gotrue(
        extracted.as_ref().and_then(|e| e.gotrue_bin.clone()),
        flag_val(args, "--gotrue-bin").map(PathBuf::from),
    );
    let worker_host = WorkerHostState::new(
        &paths.project_dir,
        "local".to_owned(),
        paths.functions_dir.clone(),
        loopback_http_url("127.0.0.1", DEFAULT_STANDALONE_PORT),
        String::new(),
        String::new(),
        String::new(),
        String::new(),
        false,
        extracted.as_ref().and_then(|e| e.bun_worker_bin.clone()),
    );

    let strict_parity = engine_policy == EnginePolicy::StrictParity;
    let want_full_auth = has_flag(args, "--full-auth")
        || flag_val(args, "--ferriskey-bin").is_some()
        || flag_val(args, "--gotrue-bin").is_some();
    let pg_ready = pg_dir.is_some() || flag_val(args, "--db-url").is_some();
    let postrust_available = postrust_resolved.path.is_some();
    let ferriskey_available = ferriskey_resolved.path.is_some();
    let strict_parity_ready = pg_ready
        && postrust_available
        && worker_host.executable.is_some()
        && (!want_full_auth || ferriskey_available || gotrue_bin.is_some());
    let image_core_caps = supacloud_image_core::capabilities();

    let report = json!({
        "ok": if strict_parity { strict_parity_ready } else { pg_ready },
        "version": STANDALONE_VERSION,
        "engine_policy": engine_policy.as_str(),
        "embedded_bundle_present": has_embedded_runtime(),
        "embedded_postgres_bundled": embedded_pg_dir.is_some(),
        "postgres_available": pg_dir.is_some(),
        "postgres_major": pg_major,
        "min_postgres_major": MIN_SUPPORTED_POSTGRES_MAJOR,
        "postgres_dir": pg_dir.map(|p| p.display().to_string()),
        "bundled_pg_extensions": pg_extensions,
        "postrust_available": postrust_available,
        "postrust_source": postrust_resolved.source.as_str(),
        "postrust_fallback_reason": postrust_resolved.fallback_reason,
        "ferriskey_available": ferriskey_available,
        "ferriskey_source": ferriskey_resolved.source.as_str(),
        "ferriskey_fallback_reason": ferriskey_resolved.fallback_reason,
        "gotrue_available": gotrue_bin.is_some(),
        "edge_functions_worker": worker_host.worker_mode_label(),
        "strict_parity_ready": strict_parity_ready,
        "storage_engine": "cap-std-rls-tus-signed-imagetransform",
        "image_transform": "builtin-pure-rust",
        "image_core": image_core_caps,
        "s3_protocol": true,
        "mqtt_ingress": true,
        "ai_gateway": true,
        "pgredis_locks": true,
        "background_tasks": "builtin-pg-worker-cron",
        "control_plane": {
            "web_console": "unsupported",
            "management_api": "unsupported",
            "studio": "builtin-bun-ssr"
        }
    });

    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&report).unwrap_or_default()
        );
    } else {
        println!("SupaCloud Standalone Doctor ({STANDALONE_VERSION})");
        println!("  Engine Policy           : {}", engine_policy.as_str());
        println!("  Embedded Runtime Bundle : {}", has_embedded_runtime());
        println!(
            "  Embedded Portable PG    : {}",
            report["embedded_postgres_bundled"]
        );
        println!(
            "  PostgreSQL Available    : {} (major={}, min={})",
            report["postgres_available"],
            pg_major
                .map(|m| m.to_string())
                .unwrap_or_else(|| "none".to_owned()),
            MIN_SUPPORTED_POSTGRES_MAJOR
        );
        println!(
            "  Postrust Sidecar        : {} ({})",
            postrust_available,
            postrust_resolved.source.as_str()
        );
        println!(
            "  FerrisKey OIDC Sidecar  : {} ({})",
            ferriskey_available,
            ferriskey_resolved.source.as_str()
        );
        println!("  GoTrue Legacy Sidecar   : {}", report["gotrue_available"]);
        println!(
            "  Edge Functions Runtime  : {}",
            worker_host.worker_mode_label()
        );
        println!("  Strict Parity Ready     : {strict_parity_ready}");
        println!("  Storage + S3 + Image    : cap-std-rls-tus-signed-imagetransform");
        println!("  MQTT / AI / pgredis     : builtin-enabled");
        println!("  Background Queue + Cron : builtin-pg-worker-cron");
        println!("  Studio UI               : builtin-bun-ssr (/_studio, passwordless)");
    }
    if strict_parity && !strict_parity_ready {
        1
    } else {
        0
    }
}

fn run_status_subcommand(paths: &ProjectPaths, json_out: bool) -> i32 {
    let migs = discover_migrations(&paths.migrations_dir).unwrap_or_default();
    let running = paths.control_file.is_file();
    let out = json!({
        "state_dir": paths.state_dir.display().to_string(),
        "running_control_file": running,
        "discovered_migrations": migs.iter().map(|m| format!("{}_{}", m.version, m.name)).collect::<Vec<_>>(),
    });
    if json_out {
        println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
    } else {
        println!("State Dir : {}", paths.state_dir.display());
        println!("Migrations: {} discovered", migs.len());
    }
    0
}

async fn run_gen_types_subcommand(paths: &ProjectPaths, args: &[String]) -> i32 {
    let schemas: Vec<String> = flag_val(args, "--schema")
        .unwrap_or_else(|| "public".to_owned())
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    let output_file = flag_val(args, "--output").or_else(|| flag_val(args, "--out"));

    let ts_result = if let Some(Ok(val)) = try_call_running_control_rpc(
        &paths.control_file,
        "gen_types",
        json!({ "schemas": schemas }),
    )
    .await
    {
        val.get("typescript")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| "missing typescript payload".to_owned())
    } else {
        let extracted = ensure_embedded_runtime(&paths.cache_dir.join("standalone-runtime"))
            .ok()
            .flatten();
        let db_url = flag_val(args, "--db-url").or_else(|| std::env::var("DATABASE_URL").ok());
        let pg_dir = flag_val(args, "--postgres-dir")
            .or_else(|| flag_val(args, "--pg-dir"))
            .map(PathBuf::from);
        let mut pg = match start_or_connect_postgres(
            db_url.as_deref(),
            &paths.data_dir,
            extracted.as_ref().and_then(|e| e.postgres_dir.as_deref()),
            pg_dir.as_deref(),
            &paths.cache_dir,
        )
        .await
        {
            Ok(h) => h,
            Err(e) => {
                eprintln!("{e}");
                return 1;
            }
        };
        if paths.migrations_dir.is_dir() {
            let _ = apply_forward_migrations(&pg.pool, &paths.migrations_dir).await;
        }
        let generated = generate_typescript_database_types(&pg.pool, &schemas).await;
        pg.shutdown();
        generated
    };

    match ts_result {
        Ok(ts) => {
            if let Some(out) = output_file {
                let target = if Path::new(&out).is_absolute() {
                    PathBuf::from(&out)
                } else {
                    paths.project_dir.join(&out)
                };
                if let Some(parent) = target.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if let Err(e) = fs::write(&target, &ts) {
                    eprintln!("failed to write {}: {e}", target.display());
                    return 1;
                }
            } else {
                print!("{ts}");
            }
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

async fn run_migrate_subcommand(paths: &ProjectPaths, args: &[String], json_out: bool) -> i32 {
    if let Some(res) = try_call_running_control_rpc(&paths.control_file, "migrate", json!({})).await
    {
        return match res {
            Ok(val) => {
                if json_out {
                    println!(
                        "{}",
                        serde_json::to_string(&val["result"]).unwrap_or_default()
                    );
                } else {
                    println!("Applied migrations over running server: {}", val["result"]);
                }
                0
            }
            Err((_, err)) => {
                eprintln!("Migration failed: {err}");
                1
            }
        };
    }

    let extracted = ensure_embedded_runtime(&paths.cache_dir.join("standalone-runtime"))
        .ok()
        .flatten();
    let db_url = flag_val(args, "--db-url").or_else(|| std::env::var("DATABASE_URL").ok());
    let pg_dir = flag_val(args, "--postgres-dir")
        .or_else(|| flag_val(args, "--pg-dir"))
        .map(PathBuf::from);
    let mut pg = match start_or_connect_postgres(
        db_url.as_deref(),
        &paths.data_dir,
        extracted.as_ref().and_then(|e| e.postgres_dir.as_deref()),
        pg_dir.as_deref(),
        &paths.cache_dir,
    )
    .await
    {
        Ok(h) => h,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };

    let res = apply_forward_migrations(&pg.pool, &paths.migrations_dir).await;
    pg.shutdown();
    match res {
        Ok(rep) => {
            if json_out {
                println!("{}", serde_json::to_string(&rep).unwrap_or_default());
            } else {
                println!(
                    "Migrations complete ({} newly applied, {} total)",
                    rep.applied_now.len(),
                    rep.total_applied
                );
            }
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

async fn run_complete_subcommand(
    paths: &ProjectPaths,
    args: &[String],
    module_file_arg: Option<&str>,
) -> i32 {
    let require_force_rls = is_require_force_rls_requested(args);
    if let Some(res) = try_call_running_control_rpc(
        &paths.control_file,
        "complete",
        json!({
            "module_file": module_file_arg,
            "require_force_rls": require_force_rls,
        }),
    )
    .await
    {
        return match res {
            Ok(val) => {
                println!("{}", serde_json::to_string(&val).unwrap_or_default());
                0
            }
            Err((_, val)) => {
                println!("{}", serde_json::to_string(&val).unwrap_or_default());
                1
            }
        };
    }

    let mod_path = module_file_arg.map(|m| paths.project_dir.join(m));
    let extracted = ensure_embedded_runtime(&paths.cache_dir.join("standalone-runtime"))
        .ok()
        .flatten();
    let db_url = flag_val(args, "--db-url").or_else(|| std::env::var("DATABASE_URL").ok());
    let pg_dir = flag_val(args, "--postgres-dir")
        .or_else(|| flag_val(args, "--pg-dir"))
        .map(PathBuf::from);
    let mut pg = match start_or_connect_postgres(
        db_url.as_deref(),
        &paths.data_dir,
        extracted.as_ref().and_then(|e| e.postgres_dir.as_deref()),
        pg_dir.as_deref(),
        &paths.cache_dir,
    )
    .await
    {
        Ok(h) => h,
        Err(e) => {
            println!(
                "{}",
                serde_json::to_string(&json!({
                    "ok": false,
                    "done": false,
                    "skipped_is_done": false,
                    "rls_checks": "skipped",
                    "force_rls_required": require_force_rls,
                    "error": e,
                }))
                .unwrap_or_default()
            );
            return 1;
        }
    };

    let rep =
        check_rls_completion_with_options(&pg.pool, mod_path.as_deref(), require_force_rls).await;
    pg.shutdown();
    match rep {
        Ok(r) => {
            println!("{}", serde_json::to_string(&r).unwrap_or_default());
            if r.done {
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

async fn run_auth_subcommand(paths: &ProjectPaths, args: &[String], json_out: bool) -> i32 {
    let action = args.first().map(String::as_str).unwrap_or("");
    let rest = if args.is_empty() { args } else { &args[1..] };
    let Ok(secrets) = ensure_project_secrets(paths) else {
        eprintln!("failed to initialize project secrets");
        return 1;
    };

    match action {
        "dev-tokens" => {
            let labels =
                flag_val(rest, "--users").unwrap_or_else(|| "userA,userB,admin".to_owned());
            let mut tokens = serde_json::Map::new();
            for label in labels.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                let uid = uuid::Uuid::new_v4().to_string();
                let email = format!("{label}@example.invalid");
                if let Ok(jwt) = mint_user_jwt(
                    &secrets.jwt_secret,
                    &uid,
                    &email,
                    2_050_000_000,
                    json!({ "persona": label }),
                    json!({}),
                ) {
                    tokens.insert(
                        label.to_owned(),
                        json!({ "sub": uid, "email": email, "access_token": jwt }),
                    );
                }
            }
            println!(
                "{}",
                if json_out {
                    serde_json::to_string(&tokens).unwrap_or_default()
                } else {
                    serde_json::to_string_pretty(&tokens).unwrap_or_default()
                }
            );
            0
        }
        "create-user" => {
            let email = flag_val(rest, "--email").unwrap_or_default();
            let password =
                flag_val(rest, "--password").unwrap_or_else(|| "supacloud-local-pass".to_owned());
            if let Some(Ok(val)) = try_call_running_control_rpc(
                &paths.control_file,
                "auth_create_user",
                json!({ "email": email, "password": password, "email_confirm": true }),
            )
            .await
            {
                println!(
                    "{}",
                    serde_json::to_string(&val["user"]).unwrap_or_default()
                );
                return 0;
            }
            eprintln!(
                "Start supacloud-standalone first or pass --email against a running instance"
            );
            1
        }
        other => {
            eprintln!("Unknown auth subcommand '{other}'");
            2
        }
    }
}

fn run_checkpoint_subcommand(paths: &ProjectPaths, args: &[String], json_out: bool) -> i32 {
    let action = args.first().map(String::as_str).unwrap_or("list");
    let _ = fs::create_dir_all(&paths.checkpoints_dir);
    let index_file = paths.checkpoints_dir.join("index.json");
    let mut items: Vec<Value> = fs::read_to_string(&index_file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    match action {
        "create" => {
            let id = format!("cp-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
            let entry = json!({
                "id": id,
                "created_at": jiff::Timestamp::now().to_string(),
            });
            items.push(entry.clone());
            let _ = write_private_json(&index_file, &items);
            println!("{}", serde_json::to_string(&entry).unwrap_or_default());
            0
        }
        "list" => {
            if json_out {
                println!("{}", serde_json::to_string(&items).unwrap_or_default());
            } else {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&items).unwrap_or_default()
                );
            }
            0
        }
        other => {
            eprintln!("Unsupported checkpoint subcommand '{other}'");
            2
        }
    }
}

fn resolve_apphost_static_dir(project_dir: &Path, args: &[String]) -> Option<PathBuf> {
    if let Some(explicit) = flag_val(args, "--static-dir") {
        let p = PathBuf::from(&explicit);
        let resolved = if p.is_absolute() {
            p
        } else {
            project_dir.join(p)
        };
        if resolved.is_dir() {
            return Some(resolved);
        }
    }
    if !has_flag(args, "--apphost") && flag_val(args, "--apphost").is_none() {
        return None;
    }
    if let Ok(raw) = fs::read_to_string(project_dir.join("supacloud.json")) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            if let Some(fe) = val.get("frontend") {
                let root = fe.get("root").and_then(Value::as_str).unwrap_or(".");
                let out = fe
                    .get("outputDirectory")
                    .and_then(Value::as_str)
                    .unwrap_or("dist");
                let cand = project_dir.join(root).join(out);
                if cand.is_dir() {
                    return Some(cand);
                }
            }
        }
    }
    for rel in ["app/web/build", "app/web/dist", "build", "dist"] {
        let cand = project_dir.join(rel);
        if cand.join("index.html").is_file() {
            return Some(cand);
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
async fn run_server_subcommand(
    dev_watch: bool,
    paths: &ProjectPaths,
    project_dir_raw: &str,
    host: &str,
    port: u16,
    api_url: &str,
    module_file_arg: Option<&str>,
    args: &[String],
    json_out: bool,
) -> i32 {
    if !json_out {
        supacloud_runtime_core::init_tracing("info,supacloud_standalone=info");
    }

    let engine_policy = match resolve_engine_policy(args) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let strict_parity = engine_policy == EnginePolicy::StrictParity;
    let verify_zero_eval = is_verify_zero_eval_requested(args, strict_parity);

    let delivery_tier_flag = flag_val(args, "--app-delivery-tier")
        .or_else(|| std::env::var("SUPACLOUD_APP_DELIVERY_TIER").ok())
        .unwrap_or_else(|| "auto".to_owned());
    let delivery_tier = match DeliveryTier::parse_flag(&delivery_tier_flag) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };

    let app_route_prefix_raw =
        flag_val(args, "--app-route-prefix").unwrap_or_else(|| "/api".to_owned());
    let strip_app_prefix = has_flag(args, "--strip-app-prefix");
    let apply_app_migrations = has_flag(args, "--apply-app-migrations");
    let preverified_app_bundle = if let Some(raw_bundle) = flag_val(args, "--app-bundle") {
        let clean_prefix = match normalize_route_prefix(&app_route_prefix_raw) {
            Ok(p) => p,
            Err(e) => {
                eprintln!("invalid --app-route-prefix: {e}");
                return 2;
            }
        };
        let bp = PathBuf::from(&raw_bundle);
        let resolved_bp = if bp.is_absolute() {
            bp
        } else {
            paths.project_dir.join(bp)
        };
        let target_hint = flag_val(args, "--app-target");
        match load_verified_application_bundle_with_tier(
            &resolved_bp,
            target_hint.as_deref(),
            &paths.cache_dir.join("app-bundles"),
            delivery_tier,
        ) {
            Ok(b) => Some((b, clean_prefix)),
            Err(e) => {
                eprintln!("application bundle verification failed: {e}");
                return 1;
            }
        }
    } else {
        None
    };

    let base_secrets = match ensure_project_secrets(paths) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    let (anon_key, service_role_key) = match mint_project_keys(&base_secrets) {
        Ok(k) => k,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };

    let extracted = match ensure_embedded_runtime(&paths.cache_dir.join("standalone-runtime")) {
        Ok(e) => e,
        Err(e) => {
            eprintln!("embedded runtime verification failed: {e}");
            return 1;
        }
    };

    let db_url = flag_val(args, "--db-url").or_else(|| std::env::var("DATABASE_URL").ok());
    let pg_dir = flag_val(args, "--postgres-dir")
        .or_else(|| flag_val(args, "--pg-dir"))
        .map(PathBuf::from);
    let mut pg = match start_or_connect_postgres(
        db_url.as_deref(),
        &paths.data_dir,
        extracted.as_ref().and_then(|e| e.postgres_dir.as_deref()),
        pg_dir.as_deref(),
        &paths.cache_dir,
    )
    .await
    {
        Ok(h) => h,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };

    if paths.migrations_dir.is_dir() {
        if let Err(e) = apply_forward_migrations(&pg.pool, &paths.migrations_dir).await {
            eprintln!("Startup migration check failed: {e}");
            pg.shutdown();
            return 1;
        }
    }
    if apply_app_migrations {
        if let Some((ref bundle, _)) = preverified_app_bundle {
            if !bundle.project_migrations.is_empty() {
                if let Err(e) =
                    apply_verified_app_migrations(&pg.pool, &bundle.project_migrations).await
                {
                    eprintln!("Application bundle migration failed: {e}");
                    pg.shutdown();
                    return 1;
                }
            }
        }
    }

    let addr: SocketAddr = match format!("{host}:{port}").parse() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("Invalid bind address {host}:{port}: {e}");
            pg.shutdown();
            return 2;
        }
    };
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("Failed to bind {addr}: {e}");
            pg.shutdown();
            return 1;
        }
    };
    let bound_port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    let effective_url = if port == 0 {
        loopback_http_url(host, bound_port)
    } else {
        api_url.to_owned()
    };

    let schemas = vec![
        "public".to_owned(),
        "storage".to_owned(),
        "pgmq_public".to_owned(),
    ];
    let postrust_resolved = resolve_sidecar(
        engine_policy,
        &postrust_sidecar_spec(),
        extracted.as_ref().and_then(|e| e.postrust_bin.clone()),
        flag_val(args, "--postrust-bin").map(PathBuf::from),
        &paths.cache_dir,
    )
    .await;
    let postrust_child = spawn_postrust_if_available(
        postrust_resolved.path.as_deref(),
        &pg.sqlx_uri,
        &base_secrets.jwt_secret,
        &schemas,
    )
    .await;
    let postrust_source = if postrust_child.is_some() {
        postrust_resolved.source.as_str()
    } else {
        if strict_parity {
            let reason = postrust_resolved
                .fallback_reason
                .as_deref()
                .unwrap_or("binary failed to start");
            eprintln!("strict-parity check failed: postrust sidecar unavailable ({reason})");
            pg.shutdown();
            return 1;
        }
        "builtin-fallback"
    };

    let auth_upstream = flag_val(args, "--auth-upstream")
        .or_else(|| std::env::var("SUPACLOUD_AUTH_UPSTREAM_URL").ok());
    let explicit_ferriskey = flag_val(args, "--ferriskey-bin").map(PathBuf::from);
    let auth_mode_env = std::env::var("SUPACLOUD_AUTH_MODE")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let disable_ferriskey = has_flag(args, "--no-ferriskey")
        || has_flag(args, "--builtin-auth")
        || has_flag(args, "--legacy-gotrue")
        || flag_val(args, "--gotrue-bin").is_some()
        || matches!(auth_mode_env.as_str(), "builtin" | "gotrue");
    let want_gotrue = has_flag(args, "--full-auth")
        || flag_val(args, "--gotrue-bin").is_some()
        || has_flag(args, "--legacy-gotrue")
        || auth_mode_env == "gotrue";

    let mut ferriskey_source = "builtin-fallback";
    let mut ferriskey_child_url: Option<String> = None;
    let gotrue_child = if !disable_ferriskey && engine_policy != EnginePolicy::BuiltinOnly {
        let fk_resolved = resolve_sidecar(
            engine_policy,
            &ferriskey_sidecar_spec(),
            extracted.as_ref().and_then(|e| e.ferriskey_bin.clone()),
            explicit_ferriskey,
            &paths.cache_dir,
        )
        .await;
        if let Some(fk_child) = spawn_ferriskey_if_requested(
            fk_resolved.path.as_deref(),
            &pg.sqlx_uri,
            &base_secrets.project_ref,
        )
        .await
        {
            ferriskey_source = fk_resolved.source.as_str();
            ferriskey_child_url = Some(fk_child.upstream_url.clone());
            if let Some(ref jwks) = fk_child.jwks_json {
                std::env::set_var("JWT_JWKS", jwks);
            }
            Some(fk_child)
        } else if want_gotrue {
            let gotrue_bin = discover_embedded_or_path_gotrue(
                extracted.as_ref().and_then(|e| e.gotrue_bin.clone()),
                flag_val(args, "--gotrue-bin").map(PathBuf::from),
            );
            spawn_gotrue_if_requested(
                gotrue_bin.as_deref(),
                &pg.sqlx_uri,
                &effective_url,
                &base_secrets.jwt_secret,
                &paths.project_dir,
            )
            .await
        } else {
            None
        }
    } else if want_gotrue {
        let gotrue_bin = discover_embedded_or_path_gotrue(
            extracted.as_ref().and_then(|e| e.gotrue_bin.clone()),
            flag_val(args, "--gotrue-bin").map(PathBuf::from),
        );
        spawn_gotrue_if_requested(
            gotrue_bin.as_deref(),
            &pg.sqlx_uri,
            &effective_url,
            &base_secrets.jwt_secret,
            &paths.project_dir,
        )
        .await
    } else {
        None
    };

    if strict_parity
        && (has_flag(args, "--full-auth") || want_gotrue)
        && gotrue_child.is_none()
        && auth_upstream.is_none()
    {
        eprintln!(
            "strict-parity check failed: --full-auth requested but FerrisKey/GoTrue sidecar is missing or failed to start"
        );
        pg.shutdown();
        return 1;
    }

    let catalog = RwLock::new(RestCatalogCache::default());
    let _ = reload_rest_catalog(&pg.pool, &schemas, &catalog).await;

    let http = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(15))
        .build()
        .expect("http client");

    let ferriskey_active = ferriskey_child_url.is_some();
    let strict_oidc = has_flag(args, "--strict-oidc")
        || (!has_flag(args, "--legacy-gotrue")
            && (ferriskey_active || strict_parity || env_flag_truthy("SUPACLOUD_STRICT_OIDC")));

    let auth_state = Arc::new(
        DevAuthState::new(
            pg.pool.clone(),
            base_secrets.clone(),
            auth_upstream,
            gotrue_child,
            http.clone(),
        )
        .with_strict_oidc(strict_oidc),
    );
    let auth_mode_label = auth_state.auth_mode_label();
    if let Some(ref fk_url) = ferriskey_child_url {
        let admin_pw = std::env::var("FERRISKEY_ADMIN_PASSWORD")
            .or_else(|_| std::env::var("ADMIN_PASSWORD"))
            .unwrap_or_else(|_| "supacloud-dev-ferriskey-admin".to_owned());
        if let Err(err) = crate::oidc_bridge::bootstrap_ferriskey_realm_and_pkce_client(
            &http,
            fk_url,
            &base_secrets.project_ref,
            "admin",
            &admin_pw,
            &auth_state.jwks_store,
        )
        .await
        {
            if !json_out {
                eprintln!("warning: ferriskey bootstrap incomplete: {err}");
            }
        }
    }

    let secrets = base_secrets.with_jwks_store(auth_state.jwks_store.clone());

    let rest_state = Arc::new(RestPlaneState {
        pool: pg.pool.clone(),
        jwt_secret: secrets.jwt_secret.clone(),
        secrets: secrets.clone(),
        exposed_schemas: schemas,
        catalog,
        postrust: postrust_child,
        jwks_store: Some(auth_state.jwks_store.clone()),
        http: http.clone(),
    });

    let _ = fs::create_dir_all(&paths.storage_dir);
    let storage_state = Arc::new(
        LocalStorageState::new(pg.pool.clone(), secrets.clone(), paths.storage_dir.clone())
            .with_jwks_store(auth_state.jwks_store.clone()),
    );

    let dataplane_ext = match DataplaneExtState::initialize(
        secrets.clone(),
        &paths.state_dir,
        storage_state.clone(),
    )
    .await
    {
        Ok(ext) => Some(Arc::new(ext)),
        Err(err) => {
            if strict_parity {
                eprintln!("strict-parity check failed: dataplane extension init failed: {err}");
                pg.shutdown();
                return 1;
            }
            if !json_out {
                eprintln!("warning: dataplane extension unavailable: {err}");
            }
            None
        }
    };

    let mqtt_state = Arc::new(MqttPlaneState::new(
        pg.pool.clone(),
        secrets.clone(),
        http.clone(),
    ));
    let mut bound_mqtt_port: Option<u16> = None;
    let mqtt_broker_url = flag_val(args, "--mqtt-broker-url")
        .or_else(|| std::env::var("SUPACLOUD_RMQTT_BROKER_URL").ok())
        .filter(|s| !s.trim().is_empty());
    if let Some(ref broker_url) = mqtt_broker_url {
        if let Err(err) = mqtt_state.start_external_rmqtt_ingress(broker_url) {
            eprintln!("failed to start external RMQTT ingress: {err}");
            pg.shutdown();
            return 1;
        }
    } else if has_flag(args, "--mqtt") || flag_val(args, "--mqtt-port").is_some() {
        let req_mqtt_port = flag_val(args, "--mqtt-port")
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(1883);
        match mqtt_state.start_builtin_broker(host, req_mqtt_port).await {
            Ok(p) => bound_mqtt_port = Some(p),
            Err(err) => {
                eprintln!(
                    "failed to start built-in MQTT 5.0 broker on {host}:{req_mqtt_port}: {err}"
                );
                pg.shutdown();
                return 1;
            }
        }
    }
    let mqtt_mode = mqtt_state.mode_label();

    let studio_explicit = has_flag(args, "--studio");
    let studio_disabled = has_flag(args, "--no-studio");
    let static_dir = resolve_apphost_static_dir(&paths.project_dir, args);
    let bg_engine = BackgroundTaskEngine::new(
        pg.pool.clone(),
        paths.project_dir.clone(),
        paths.functions_dir.clone(),
        secrets.project_ref.clone(),
    );

    let worker_state = Arc::new(
        WorkerHostState::new(
            &paths.project_dir,
            secrets.project_ref.clone(),
            paths.functions_dir.clone(),
            effective_url.clone(),
            anon_key.clone(),
            service_role_key.clone(),
            secrets.jwt_secret.clone(),
            pg.dsn.clone(),
            dev_watch,
            extracted.as_ref().and_then(|e| e.bun_worker_bin.clone()),
        )
        .with_project_secrets(secrets.clone())
        .with_jwks_store(auth_state.jwks_store.clone())
        .with_background_engine(bg_engine.clone())
        .with_apphost_static_dir(static_dir.clone())
        .with_studio_policy(studio_explicit, studio_disabled)
        .with_verify_zero_eval(verify_zero_eval),
    );
    if strict_parity && worker_state.executable.is_none() && paths.functions_dir.is_dir() {
        eprintln!(
            "strict-parity check failed: functions directory exists at {} but no Bun worker runtime is available",
            paths.functions_dir.display()
        );
        worker_state.shutdown();
        pg.shutdown();
        return 1;
    }
    bg_engine.start_loops(worker_state.clone());

    let (managed_app_child, app_proxy_state, app_prefix_meta, app_delivery_tier) =
        if let Some((bundle, clean_prefix)) = preverified_app_bundle {
            match spawn_verified_app_bundle(
                bundle,
                worker_state.executable.as_ref(),
                &pg.dsn,
                &pg.sqlx_uri,
                &effective_url,
                &secrets.project_ref,
                &anon_key,
                &service_role_key,
                &secrets,
                &paths.project_dir,
                &clean_prefix,
                strip_app_prefix,
            )
            .await
            {
                Ok(child) => {
                    let proxy = Arc::new(AppProxyState {
                        upstream_url: child.upstream_url.clone(),
                        route_prefix: child.route_prefix.clone(),
                        strip_prefix: child.strip_prefix,
                        secrets: secrets.clone(),
                        jwks_store: Some(auth_state.jwks_store.clone()),
                        http,
                    });
                    let pfx = child.route_prefix.clone();
                    let tier = child.delivery_tier;
                    (Some(child), Some(proxy), Some(pfx), Some(tier))
                }
                Err(e) => {
                    eprintln!("failed to launch verified --app-bundle host: {e}");
                    worker_state.shutdown();
                    pg.shutdown();
                    return 1;
                }
            }
        } else {
            (None, None, None, None)
        };

    let ctrl_state = Arc::new(StandaloneControlState {
        version: STANDALONE_VERSION,
        paths: paths.clone(),
        secrets: secrets.clone(),
        pg_dsn: pg.dsn.clone(),
        pool: pg.pool.clone(),
        rest: rest_state.clone(),
        worker: worker_state.clone(),
        auth_mode: auth_mode_label,
        realtime_hub: ChannelHub::new(),
        embedded_pg: pg.is_embedded,
        has_embedded_bundle: extracted.is_some(),
        strict_parity,
        app_route_prefix: app_prefix_meta.clone(),
        engine_policy: engine_policy.as_str(),
        postrust_source,
        ferriskey_source,
        app_delivery_tier,
        mqtt_port: bound_mqtt_port,
        mqtt_mode,
    });

    let _ = write_private_json(
        &paths.control_file,
        &LoopbackControlState {
            pid: std::process::id(),
            url: effective_url.clone(),
            rpc_url: format!("{effective_url}/_supacloud/control/rpc"),
            control_token: secrets.control_token.clone(),
            database_url: pg.dsn.clone(),
            project_ref: secrets.project_ref.clone(),
        },
    );
    let _ = write_private_json(
        &paths.runtime_file,
        &json!({
            "apiUrl": effective_url,
            "databaseUrl": pg.dsn,
            "pid": std::process::id(),
        }),
    );

    if json_out {
        let handoff = build_agent_handoff_with_publishable(
            &effective_url,
            &anon_key,
            Some(&secrets.publishable_key),
            project_dir_raw,
            module_file_arg,
        );
        println!("{}", serde_json::to_string(&handoff).unwrap_or_default());
    } else {
        println!("SupaCloud Standalone ({STANDALONE_VERSION}) listening on {effective_url}");
        println!("  Engine Policy   : {}", engine_policy.as_str());
        println!(
            "  REST API        : {effective_url}/rest/v1 ({}, source={postrust_source})",
            if rest_state.postrust.is_some() {
                "postrust"
            } else {
                "builtin-rls-sql"
            }
        );
        println!(
            "  Auth API        : {effective_url}/auth/v1 ({auth_mode_label}, ferriskey={ferriskey_source}, strict_oidc={strict_oidc})"
        );
        println!("  Storage/S3/PDF  : {effective_url}/storage/v1 (image-core AVIF/ICC/PDF/C2PA)");
        if let Some(mp) = bound_mqtt_port {
            println!("  IoT MQTT 5.0    : mqtt://{host}:{mp} ({mqtt_mode})");
        } else if mqtt_broker_url.is_some() {
            println!("  IoT MQTT 5.0    : external RMQTT ingress ({mqtt_mode})");
        }
        println!(
            "  Realtime + CDC  : {}/realtime/v1/websocket",
            effective_url.replacen("http:", "ws:", 1)
        );
        println!(
            "  Edge + BG Queue : {effective_url}/functions/v1 ({})",
            worker_state.worker_mode_label()
        );
        if let Some(ref child) = managed_app_child {
            println!(
                "  App Bundle Host : {effective_url}{} -> {} (target={}, tier={})",
                child.route_prefix, child.upstream_url, child.target_name, child.delivery_tier
            );
        }
        if !studio_disabled {
            println!("  Studio UI       : {effective_url}/_studio (passwordless)");
        }
        if let Some(ref sd) = static_dir {
            println!("  Static AppHost  : {}", sd.display());
        }
        println!("  publishable key : {}", secrets.publishable_key);
        println!("  anon key        : {anon_key}");
    }

    let app = build_unified_standalone_router_full(
        ctrl_state,
        auth_state,
        storage_state,
        app_proxy_state,
        dataplane_ext,
        Some(mqtt_state),
    );
    let serve_res = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(supacloud_runtime_core::shutdown_signal())
    .await;

    let _ = fs::remove_file(&paths.control_file);
    let _ = fs::remove_file(&paths.runtime_file);
    drop(managed_app_child);
    worker_state.shutdown();
    pg.shutdown();

    if let Err(e) = serve_res {
        eprintln!("server error: {e}");
        return 1;
    }
    0
}

fn print_usage() {
    println!(
        "SupaCloud Standalone Full-Parity Single-File Runtime ({STANDALONE_VERSION})\n\
         Usage:\n  \
           supacloud-standalone <start|dev|serve> [--project-dir .] [--port 54321] [--host 127.0.0.1] [--engine-policy mainline-first|builtin-only|strict-parity] [--strict-parity] [--builtin-engines] [--verify-zero-eval] [--strict-oidc] [--legacy-gotrue] [--full-auth] [--ferriskey-bin <bin>] [--no-ferriskey] [--auth-upstream <url>] [--mqtt] [--mqtt-port <port>] [--mqtt-broker-url <url>] [--app-bundle <tar.zst|manifest|dir>] [--app-target <name>] [--app-delivery-tier auto|js-bundle|native-aot] [--app-route-prefix /api] [--strip-app-prefix] [--apply-app-migrations] [--studio|--no-studio] [--apphost] [--static-dir <dir>] [--json] [--db-url <dsn>]\n  \
           supacloud-standalone handoff [--project-dir .] [--module-file supabase/db/modules.ts]\n  \
           supacloud-standalone keys [--project-dir .] [--json | --service-role]\n  \
           supacloud-standalone migrate [--project-dir .]\n  \
           supacloud-standalone complete [--project-dir .] [--module-file supabase/db/modules.ts] [--require-force-rls]\n  \
           supacloud-standalone gen types [--project-dir .] [--output src/lib/database.types.ts] [--schema public]\n  \
           supacloud-standalone doctor [--project-dir .] [--engine-policy mainline-first|builtin-only|strict-parity] [--strict-parity] [--json]\n  \
           supacloud-standalone pack --worker-bin <compiled-bun-worker> [--postrust-bin <bin>] [--ferriskey-bin <bin>] [--gotrue-bin <bin>] [--postgres-dir <dir>] [--bundle-out <scr1>] [--out <single-file>]"
    );
}
