#![forbid(unsafe_code)]

//! `supacloud-pingap-edge`: Autonomous Pingora + Pingap (`tls-rustls`) edge gateway
//! personality for `supacloud-platformd` (`supacloud-edge-gateway`).

pub mod acme_native;
pub mod acme_renew;
pub mod admin_plugin;
pub mod cluster_sync;
pub mod compat_plugin;
pub mod compiler;
pub mod control_plane;
pub mod invariants;
pub mod providers;
pub mod state_store;
pub mod static_release_plugin;
pub mod truth_source;
pub mod world;

use crate::admin_plugin::SupacloudAdminPlugin;
use crate::compat_plugin::register_supacloud_compat_plugin;
use crate::providers::{
    certificate_provider, install_admin_plugin, location_provider, plugin_provider,
    server_locations_provider, upstream_provider, validate_and_apply_config,
};
use crate::state_store::enforce_boot_durability_guard;
use crate::static_release_plugin::register_supacloud_static_release_plugin;
use crate::truth_source::{EdgeReconcileCoordinator, spawn_autonomous_reconcile_loop};
use clap::Parser;
use pingap_acme::new_lets_encrypt_service;
use pingap_certificate::{
    install_default_crypto_provider, new_certificate_validity_service, new_ocsp_stapling_service,
    new_self_signed_certificate_validity_service, validate_servers_tls_for_backend,
};
use pingap_config::{
    ConfigManager, MissingReference, PingapConfig, PingapTomlConfig, new_config_manager,
};
use pingap_core::BackgroundTaskService;
use pingap_logger::parse_access_log_directive;
use pingap_proxy::{AppContext, Server, ServerConf, parse_from_conf};
use pingap_upstream::new_upstream_health_check_task;
use pingora::server;
use pingora::server::configuration::{Opt, ServerConf as PingoraServerConf};
use pingora::services::background::background_service;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tracing::info;

static CUSTOM_PLUGINS_REGISTERED: OnceLock<()> = OnceLock::new();

pub fn ensure_custom_plugins_registered() {
    CUSTOM_PLUGINS_REGISTERED.get_or_init(|| {
        install_default_crypto_provider();
        register_supacloud_compat_plugin();
        register_supacloud_static_release_plugin();
    });
}

pub const DEFAULT_BOOTSTRAP_TOML: &str = r#"[basic]
name = "supacloud-edge-gateway"
log_level = "INFO"

[locations.supacloud_bootstrap_unmatched]
path = "/"
weight = 0
plugins = ["supacloud_bootstrap_404"]

[plugins.supacloud_bootstrap_404]
category = "supacloud_compat"
static_status = 404
static_body = "{\"message\":\"Not found\"}"

[servers.supacloud_http]
addr = "0.0.0.0:80"
locations = ["supacloud_bootstrap_unmatched"]

[servers.supacloud_https]
addr = "0.0.0.0:443"
global_certificates = true
enabled_h2 = true
locations = ["supacloud_bootstrap_unmatched"]
"#;

#[derive(Parser, Debug, Clone, Default)]
#[command(
    name = "supacloud-edge-gateway",
    version,
    about = "SupaCloud Autonomous Pingap (tls-rustls) Edge Gateway"
)]
pub struct EdgeGatewayArgs {
    /// Configuration TOML file or directory path
    #[arg(short, long)]
    pub conf: Option<String>,

    /// Validate configuration file/directory and exit
    #[arg(short, long)]
    pub test: bool,

    /// Loopback Admin REST API listen address (e.g. 127.0.0.1:2019)
    #[arg(long)]
    pub admin: Option<String>,

    /// Optional subcommand (`version`, `validate`)
    pub subcommand: Option<String>,
}

fn listens_on_port_80(addr: &str) -> bool {
    addr.split(',').any(|part| part.trim().ends_with(":80"))
}

fn load_running_config_blocking(
    rt: &tokio::runtime::Runtime,
    cm: &ConfigManager,
) -> Result<(PingapTomlConfig, PingapConfig), String> {
    rt.block_on(async {
        let _ = cm.migrate_layout().await;
        let doc = cm
            .load_all()
            .await
            .map_err(|e| format!("failed to parse Pingap config: {e}"))?;
        let running = doc
            .to_running_config(MissingReference::Keep)
            .map_err(|e| format!("failed to resolve running Pingap config: {e}"))?;
        validate_servers_tls_for_backend(&running.servers)
            .map_err(|e| format!("TLS backend config validation failed: {e}"))?;
        Ok((doc, running))
    })
}

pub fn validate_config_only(conf_path: &str) -> Result<String, String> {
    ensure_custom_plugins_registered();
    let cm = Arc::new(
        new_config_manager(conf_path)
            .map_err(|e| format!("failed to initialize config manager for '{conf_path}': {e}"))?,
    );
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let (_doc, running) = load_running_config_blocking(&rt, &cm)?;
    validate_and_apply_config(&cm, &running)
}

pub fn run_edge_gateway_cli() -> Result<(), String> {
    run_edge_gateway_from_iter(std::env::args_os())
}

pub fn run_edge_gateway_from_iter<I, T>(args_iter: I) -> Result<(), String>
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    ensure_custom_plugins_registered();
    let raw_vec: Vec<OsString> = args_iter.into_iter().map(Into::into).collect();
    if raw_vec
        .get(1)
        .and_then(|s| s.to_str())
        .is_some_and(|s| s == "version" || s == "--version" || s == "-V")
    {
        println!(
            "supacloud-edge-gateway {} (pingap=0.16.1, tls={})",
            env!("CARGO_PKG_VERSION"),
            pingap_certificate::TLS_BACKEND
        );
        return Ok(());
    }

    let args = EdgeGatewayArgs::try_parse_from(raw_vec).map_err(|e| e.to_string())?;
    let conf_path = args
        .conf
        .or_else(|| std::env::var("SUPACLOUD_GATEWAY_CONFIG_PATH").ok())
        .or_else(|| std::env::var("PINGAP_CONF").ok())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "/etc/supacloud/pingap/pingap.toml".to_owned());

    if args.test || args.subcommand.as_deref() == Some("validate") {
        let hash = validate_config_only(&conf_path)?;
        println!("configuration {conf_path} test is successful (sha256={hash})");
        return Ok(());
    }

    let _ = pingap_logger::logger_try_init(pingap_logger::LoggerParams {
        log: std::env::var("PINGAP_LOG").unwrap_or_default(),
        level: std::env::var("RUST_LOG").unwrap_or_else(|_| "INFO".to_owned()),
        capacity: 4096,
        json: true,
    });

    enforce_boot_durability_guard(Path::new(&conf_path), DEFAULT_BOOTSTRAP_TOML)?;

    let config_manager = Arc::new(
        new_config_manager(&conf_path)
            .map_err(|e| format!("failed to open config '{conf_path}': {e}"))?,
    );

    let init_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let (_doc, running_config) = load_running_config_blocking(&init_rt, &config_manager)?;
    drop(init_rt);

    let admin_token = std::env::var("SUPACLOUD_GATEWAY_ADMIN_TOKEN")
        .ok()
        .or_else(|| std::env::var("PINGAP_ADMIN_TOKEN").ok())
        .filter(|s| !s.trim().is_empty());

    let reconciler = Arc::new(EdgeReconcileCoordinator::from_env(
        config_manager.clone(),
        PathBuf::from(&conf_path),
    ));
    crate::cluster_sync::install_global_edge_cluster_sync(reconciler.cluster_sync().clone());

    let admin_plugin = Arc::new(SupacloudAdminPlugin::new(
        config_manager.clone(),
        reconciler.clone(),
        admin_token,
        String::new(),
    ));
    install_admin_plugin(admin_plugin.clone());

    let initial_hash = validate_and_apply_config(&config_manager, &running_config)?;
    admin_plugin.set_active_hash(initial_hash);

    let autonomous_disabled = std::env::var("PINGAP_DISABLE_AUTONOMOUS_RECONCILE")
        .ok()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    if !autonomous_disabled {
        let admin_for_hook = admin_plugin.clone();
        spawn_autonomous_reconcile_loop(
            reconciler.clone(),
            Arc::new(move |hash| admin_for_hook.set_active_hash(hash)),
        );
        let admin_for_renew = admin_plugin.clone();
        crate::acme_renew::spawn_acme_auto_renew_loop(
            reconciler,
            Arc::new(move |hash| admin_for_renew.set_active_hash(hash)),
        );
    }

    let admin_addr = args
        .admin
        .or_else(|| std::env::var("SUPACLOUD_GATEWAY_ADMIN_ADDR").ok())
        .or_else(|| std::env::var("PINGAP_ADMIN_ADDR").ok())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "127.0.0.1:2019".to_owned());

    let mut server_confs: Vec<ServerConf> = parse_from_conf(running_config.clone());
    if let Some(existing) = server_confs.iter_mut().find(|s| s.addr == admin_addr) {
        existing.admin = true;
    } else {
        server_confs.push(ServerConf {
            admin: true,
            name: "supacloud_admin".to_owned(),
            addr: admin_addr.clone(),
            ..Default::default()
        });
    }

    let mut pingora_conf = PingoraServerConf::default();
    if let Some(threads) = running_config.basic.threads.filter(|&t| t > 0) {
        pingora_conf.threads = threads;
    }
    if let Some(grace) = running_config.basic.grace_period {
        pingora_conf.grace_period_seconds = Some(grace.as_secs());
    } else {
        pingora_conf.grace_period_seconds = Some(5);
    }
    if let Some(shutdown_to) = running_config.basic.graceful_shutdown_timeout {
        pingora_conf.graceful_shutdown_timeout_seconds = Some(shutdown_to.as_secs());
    } else {
        pingora_conf.graceful_shutdown_timeout_seconds = Some(5);
    }

    let mut my_server = server::Server::new_with_opt_and_conf(Some(Opt::default()), pingora_conf);
    let bootstrap_handle = my_server.bootstrap_as_a_service();

    let cert_prov = certificate_provider();
    let mut bg_service = BackgroundTaskService::new(
        "supacloud_edge_bg",
        Duration::from_secs(60),
        vec![
            (
                "validity_checker".to_owned(),
                new_certificate_validity_service(cert_prov.clone(), None),
            ),
            (
                "self_signed_certificate_stale".to_owned(),
                new_self_signed_certificate_validity_service(),
            ),
            (
                "ocsp_stapling".to_owned(),
                new_ocsp_stapling_service(cert_prov.clone()),
            ),
        ],
    );
    bg_service.set_immediately(true);
    bg_service.set_initial_delay(Some(Duration::from_secs(3)));

    let acme_disabled = std::env::var("PINGAP_DISABLE_ACME")
        .ok()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    if !acme_disabled {
        bg_service.add_task(
            "lets_encrypt",
            new_lets_encrypt_service(config_manager.clone(), cert_prov.clone(), None),
        );
    }

    for sc in server_confs {
        let is_port_80 = listens_on_port_80(&sc.addr);
        let (log_fmt, _) = parse_access_log_directive(sc.access_log.as_ref());
        let access_logger = if log_fmt.is_some() {
            let (tx, task) = pingap_logger::new_application_logger();
            my_server.add_service(background_service("access_logger", task));
            Some(tx)
        } else {
            None
        };
        let ctx = AppContext {
            server_locations_provider: server_locations_provider(),
            location_provider: location_provider(),
            upstream_provider: upstream_provider(),
            plugin_provider: plugin_provider(),
            certificate_provider: cert_prov.clone(),
            config_manager: config_manager.clone(),
            logger: access_logger,
        };
        let mut proxy_server = Server::new(&sc, ctx)
            .map_err(|e| format!("failed to build server '{}': {e}", sc.name))?;
        if is_port_80 {
            proxy_server.enable_lets_encrypt();
        }
        let services = proxy_server
            .run(my_server.configuration.clone())
            .map_err(|e| format!("failed to bind server '{}' ({}): {e}", sc.name, sc.addr))?;
        my_server
            .add_boxed_service(services.lb)
            .add_dependency(&bootstrap_handle);
    }

    let bg_name = bg_service.name().to_owned();
    my_server.add_service(background_service(&bg_name, bg_service));

    let hc_task =
        new_upstream_health_check_task(upstream_provider(), Duration::from_secs(10), None);
    let hc_name = hc_task.name().to_owned();
    my_server.add_service(background_service(&hc_name, hc_task));

    info!(
        conf = %conf_path,
        admin_addr = %admin_addr,
        tls_backend = pingap_certificate::TLS_BACKEND,
        "supacloud-edge-gateway is running"
    );

    my_server.run(server::RunArgs::default());
    pingap_logger::flush_application_log();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compiler::{
        compile_world_to_pingap, read_frontend_static_root, verify_application_activation,
        verify_application_activation_absent,
    };
    use crate::state_store::{
        BootConfigDisposition, INITIALIZED_MARKER_BODY, INITIALIZED_MARKER_FILE,
        persist_canonical_pingap_toml,
    };
    use crate::world::{
        ApplicationActivationSpec, ApplicationTargetRouteSpec, FrontendSiteSpec,
        GatewayEnvironmentSpec, GatewayWorldState, RateLimitWindowSpec, TenantProjectSpec,
    };
    use std::collections::BTreeMap;
    use tempfile::tempdir;

    #[test]
    fn enforces_fail_closed_boot_guard_when_initialized_marker_outlives_config() {
        let dir = tempdir().expect("tempdir");
        let conf_path = dir.path().join("pingap.toml");

        let disp =
            enforce_boot_durability_guard(&conf_path, DEFAULT_BOOTSTRAP_TOML).expect("fresh boot");
        assert_eq!(disp, BootConfigDisposition::FreshBootstrap);
        assert!(conf_path.is_file());

        persist_canonical_pingap_toml(&conf_path, DEFAULT_BOOTSTRAP_TOML, true)
            .expect("persist canonical");
        assert_eq!(
            std::fs::read_to_string(dir.path().join(INITIALIZED_MARKER_FILE)).unwrap(),
            INITIALIZED_MARKER_BODY
        );

        std::fs::remove_file(&conf_path).expect("simulate lost config");
        let err = enforce_boot_durability_guard(&conf_path, DEFAULT_BOOTSTRAP_TOML)
            .expect_err("must fail closed");
        assert!(err.contains("refusing bootstrap after initialized Pingap config was lost"));
    }

    #[test]
    fn compiles_autonomous_world_state_and_verifies_frontend_and_application_invariants() {
        ensure_custom_plugins_registered();
        let dir = tempdir().expect("tempdir");
        let static_dir = dir.path().join("frontend-release-a");
        std::fs::create_dir_all(&static_dir).expect("mkdir");
        std::fs::write(static_dir.join("index.html"), b"<h1>ok</h1>").expect("write");

        let rel_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let app_spec = ApplicationActivationSpec {
            project_ref: "demo".to_owned(),
            application_id: "portal".to_owned(),
            environment_id: "prod".to_owned(),
            release_id: rel_id.to_owned(),
            activation_id: "11111111-1111-4111-8111-111111111111".to_owned(),
            targets: vec![ApplicationTargetRouteSpec {
                target: "web".to_owned(),
                hosts: vec!["portal.supacloud.internal".to_owned()],
                port: 39123,
            }],
            target_ports: BTreeMap::from([("web".to_owned(), 39123)]),
            target_extra_dials: BTreeMap::new(),
        };

        let world = GatewayWorldState {
            env: GatewayEnvironmentSpec {
                base_domain: "supacloud.internal".to_owned(),
                tls_issuer: "internal".to_owned(),
                ..Default::default()
            },
            projects: vec![TenantProjectSpec {
                project_ref: "demo".to_owned(),
                postrust_port: 3001,
                gotrue_port: 9999,
                active_data_plane: "postrust".to_owned(),
                dataplane_port: None,
                rust_data_gateway_enabled: Some(true),
                api_hosts: vec!["demo.api.supacloud.internal".to_owned()],
                auth_hosts: vec!["auth.demo.supacloud.internal".to_owned()],
                studio_hosts: vec!["studio-demo.supacloud.internal".to_owned()],
                cors_origins_override: None,
                rate_limit: Some(RateLimitWindowSpec::from_tier("pro")),
                custom_path_rate_limits: BTreeMap::new(),
                custom_gateway_routes: Vec::new(),
                external_auth: None,
                delivery_optimization: Default::default(),
                allowed_ips: Vec::new(),
                extra_data_dials: Vec::new(),
                streaming_routes: Vec::new(),
                publishable_key_sha256: None,
                previous_publishable_key_sha256: None,
                previous_publishable_key_expires_at_ms: None,
                legacy_api_keys_enabled: None,
                shared_auth_mode: None,
                shared_auth_authority_ref: None,
            }],
            frontends: vec![FrontendSiteSpec {
                project_ref: "demo".to_owned(),
                deployment_id: "web01".to_owned(),
                hosts: vec!["app.supacloud.internal".to_owned()],
                mode: "static".to_owned(),
                static_root: Some(static_dir.display().to_string()),
                proxy_port: None,
                release_id: Some(rel_id.to_owned()),
                https_redirect: true,
                response_headers: BTreeMap::new(),
                cache_rules: Vec::new(),
                cache_mode: "public_versioned".to_owned(),
                cache_ttl_seconds: 31_536_000,
                cache_static_assets: true,
            }],
            applications: vec![app_spec.clone()],
            certificates: Vec::new(),
            global_custom_routes: Vec::new(),
        };

        let compiled = compile_world_to_pingap(&world).expect("compile world");
        let cm =
            Arc::new(new_config_manager(dir.path().join("pingap.toml").to_str().unwrap()).unwrap());
        let hash = validate_and_apply_config(&cm, &compiled).expect("apply compiled");
        assert_eq!(hash.len(), 64);

        assert_eq!(
            read_frontend_static_root(&compiled, "demo", "web01")
                .unwrap()
                .as_deref(),
            Some(static_dir.display().to_string().as_str())
        );
        verify_application_activation(&compiled, &app_spec).expect("app active verified");

        let mut without_app = world;
        without_app.applications.clear();
        let compiled_absent = compile_world_to_pingap(&without_app).expect("compile absent");
        verify_application_activation_absent(&compiled_absent, &app_spec)
            .expect("app absence verified");
    }

    #[test]
    fn custom_functions_rate_limit_preserves_rust_data_gateway_project_ref_header() {
        let mut custom_rl = BTreeMap::new();
        custom_rl.insert(
            "/functions/v1/nocr-lims-auth/*".to_owned(),
            RateLimitWindowSpec {
                second: 20,
                minute: 200,
                hour: 2_000,
            },
        );
        let world = GatewayWorldState {
            env: GatewayEnvironmentSpec {
                base_domain: "supacloud.internal".to_owned(),
                tls_issuer: "internal".to_owned(),
                rust_data_gateway_enabled: true,
                ..Default::default()
            },
            projects: vec![TenantProjectSpec {
                project_ref: "demo".to_owned(),
                postrust_port: 3001,
                gotrue_port: 9999,
                active_data_plane: "postrust".to_owned(),
                dataplane_port: None,
                rust_data_gateway_enabled: Some(true),
                api_hosts: vec![
                    "demo.api.supacloud.internal".to_owned(),
                    "nocr.ai.xigu.team".to_owned(),
                ],
                auth_hosts: vec!["auth.demo.supacloud.internal".to_owned()],
                studio_hosts: Vec::new(),
                cors_origins_override: None,
                rate_limit: None,
                custom_path_rate_limits: custom_rl,
                custom_gateway_routes: Vec::new(),
                external_auth: None,
                delivery_optimization: Default::default(),
                allowed_ips: Vec::new(),
                extra_data_dials: Vec::new(),
                streaming_routes: Vec::new(),
                publishable_key_sha256: None,
                previous_publishable_key_sha256: None,
                previous_publishable_key_expires_at_ms: None,
                legacy_api_keys_enabled: None,
                shared_auth_mode: None,
                shared_auth_authority_ref: None,
            }],
            frontends: Vec::new(),
            applications: Vec::new(),
            certificates: Vec::new(),
            global_custom_routes: Vec::new(),
        };

        let compiled = compile_world_to_pingap(&world).expect("compile world");
        let custom_loc = compiled
            .locations
            .iter()
            .find(|(name, _)| name.starts_with("loc_custom_rl_demo_"))
            .map(|(_, loc)| loc)
            .expect("custom rate-limit location");
        let headers = custom_loc
            .proxy_set_headers
            .as_ref()
            .expect("proxy_set_headers");
        assert!(
            headers.iter().any(|h| h == "x-supacloud-project-ref: demo"),
            "expected x-supacloud-project-ref header in {headers:?}"
        );
    }
}
