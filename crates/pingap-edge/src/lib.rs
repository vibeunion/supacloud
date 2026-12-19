#![forbid(unsafe_code)]

//! `supacloud-pingap-edge`: Pingora + Pingap (`tls-rustls`) edge gateway personality
//! for `supacloud-platformd` (`supacloud-edge-gateway`), replacing Caddy.

pub mod admin_plugin;
pub mod cert_migrator;
pub mod compat_plugin;
pub mod providers;
pub mod static_release_plugin;

use crate::admin_plugin::SupacloudAdminPlugin;
use crate::cert_migrator::discover_legacy_caddy_certificates;
use crate::compat_plugin::register_supacloud_compat_plugin;
use crate::providers::{
    certificate_provider, install_admin_plugin, location_provider, plugin_provider,
    server_locations_provider, upstream_provider, validate_and_apply_config,
};
use crate::static_release_plugin::register_supacloud_static_release_plugin;
use clap::Parser;
use pingap_acme::new_lets_encrypt_service;
use pingap_certificate::{
    install_default_crypto_provider, new_certificate_validity_service, new_ocsp_stapling_service,
    new_self_signed_certificate_validity_service, validate_servers_tls_for_backend,
};
use pingap_config::{
    Category, ConfigManager, MissingReference, PingapConfig, PingapTomlConfig, new_config_manager,
};
use pingap_core::BackgroundTaskService;
use pingap_logger::parse_access_log_directive;
use pingap_proxy::{AppContext, Server, ServerConf, parse_from_conf};
use pingap_upstream::new_upstream_health_check_task;
use pingora::server;
use pingora::server::configuration::{Opt, ServerConf as PingoraServerConf};
use pingora::services::background::background_service;
use std::ffi::OsString;
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tracing::{info, warn};

static CUSTOM_PLUGINS_REGISTERED: OnceLock<()> = OnceLock::new();

pub fn ensure_custom_plugins_registered() {
    CUSTOM_PLUGINS_REGISTERED.get_or_init(|| {
        install_default_crypto_provider();
        register_supacloud_compat_plugin();
        register_supacloud_static_release_plugin();
    });
}

const DEFAULT_BOOTSTRAP_TOML: &str = r#"[basic]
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
    about = "SupaCloud Pingap (tls-rustls) Edge Gateway"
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

    /// Optional legacy subcommand compatibility (`version`, `validate`)
    pub subcommand: Option<String>,
}

fn listens_on_port_80(addr: &str) -> bool {
    addr.split(',').any(|part| part.trim().ends_with(":80"))
}

fn ensure_config_bootstrapped(conf_path: &str) -> Result<(), String> {
    let p = Path::new(conf_path);
    if p.exists() {
        return Ok(());
    }
    if conf_path.ends_with(".toml") {
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(p, DEFAULT_BOOTSTRAP_TOML).map_err(|e| e.to_string())?;
    } else {
        std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
        let basic = p.join("basic.toml");
        if !basic.exists() {
            std::fs::write(&basic, DEFAULT_BOOTSTRAP_TOML).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn load_running_config_blocking(
    rt: &tokio::runtime::Runtime,
    cm: &ConfigManager,
    migrate_legacy_certs: bool,
) -> Result<(PingapTomlConfig, PingapConfig), String> {
    rt.block_on(async {
        let _ = cm.migrate_layout().await;
        if migrate_legacy_certs {
            let legacy_dir = std::env::var("SUPACLOUD_LEGACY_CADDY_STATE_DIR")
                .unwrap_or_else(|_| "/var/lib/supacloud/caddy".to_owned());
            let migrated = discover_legacy_caddy_certificates(Path::new(&legacy_dir));
            if !migrated.is_empty()
                && let Ok(existing) = cm.load_all().await {
                    let existing_certs = existing.certificates.unwrap_or_default();
                    for cert in migrated {
                        let domain_covered = existing_certs.values().any(|c| {
                            c.clone()
                                .try_into::<pingap_config::CertificateConf>()
                                .ok()
                                .and_then(|conf| conf.domains)
                                .is_some_and(|d| {
                                    d.split(',').any(|item| item.trim() == cert.domain)
                                })
                        });
                        if !domain_covered && !existing_certs.contains_key(&cert.id)
                            && let Err(err) = cm
                                .update(Category::Certificate, &cert.id, &cert.to_certificate_conf())
                                .await
                            {
                                warn!(error = %err, domain = %cert.domain, "Skipped legacy Caddy certificate import");
                            }
                    }
                }
        }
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
    let (_doc, running) = load_running_config_blocking(&rt, &cm, false)?;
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

    ensure_config_bootstrapped(&conf_path)?;
    let config_manager = Arc::new(
        new_config_manager(&conf_path)
            .map_err(|e| format!("failed to open config '{conf_path}': {e}"))?,
    );

    let init_rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let (_doc, running_config) = load_running_config_blocking(&init_rt, &config_manager, true)?;
    drop(init_rt);

    let admin_token = std::env::var("SUPACLOUD_GATEWAY_ADMIN_TOKEN")
        .ok()
        .or_else(|| std::env::var("PINGAP_ADMIN_TOKEN").ok())
        .filter(|s| !s.trim().is_empty());

    let admin_plugin = Arc::new(SupacloudAdminPlugin::new(
        config_manager.clone(),
        admin_token,
        String::new(),
    ));
    install_admin_plugin(admin_plugin.clone());

    let initial_hash = validate_and_apply_config(&config_manager, &running_config)?;
    admin_plugin.set_active_hash(initial_hash);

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
    use tempfile::tempdir;

    #[test]
    fn validates_bootstrap_and_custom_plugin_toml_cleanly() {
        let dir = tempdir().expect("tempdir");
        let static_dir = dir.path().join("site");
        std::fs::create_dir_all(&static_dir).expect("mkdir site");
        std::fs::write(static_dir.join("index.html"), b"ok").expect("write html");

        let conf_file = dir.path().join("pingap.toml");
        let sample = format!(
            r#"[basic]
name = "supacloud-test"

[upstreams.postrust_demo]
addrs = ["127.0.0.1:3001"]

[upstreams.mgmt_api]
addrs = ["127.0.0.1:8080"]

[plugins.compat_rest]
category = "supacloud_compat"
block_postrust_internal = true
unquote_postrust_columns = true
strip_prefix = "/rest/v1"
management_upstream = "mgmt_api"
route_opaque_keys_to_management = true
route_openapi_root_to_management = true

[plugins.static_site]
category = "supacloud_static_release"
root = "{}"
release_id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

[locations.loc_rest]
host = "demo.api.localhost"
path = "/rest/v1"
weight = 200
upstream = "postrust_demo"
plugins = ["compat_rest"]

[locations.loc_site]
host = "app.localhost"
path = "/"
weight = 100
plugins = ["static_site"]

[servers.http]
addr = "127.0.0.1:18080"
locations = ["loc_rest", "loc_site"]
"#,
            static_dir.display()
        );
        std::fs::write(&conf_file, sample).expect("write toml");

        let hash = validate_config_only(conf_file.to_str().expect("utf8 path"))
            .expect("validate config must succeed");
        assert_eq!(hash.len(), 64);
    }
}
