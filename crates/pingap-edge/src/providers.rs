//! Lock-free `ArcSwap` runtime providers (`LocationProvider`, `ServerLocationsProvider`,
//! `UpstreamProvider`, `PluginProvider`, `CertificateProvider`) and atomic in-process
//! hot-reload coordinator for `supacloud-edge-gateway`.

use ahash::AHashMap;
use arc_swap::ArcSwap;
use pingap_certificate::rcgen::generate_simple_self_signed;
use pingap_certificate::{
    CertificatePair, CertificateProvider, DynamicCertificates, TlsCertificate, lookup_certificates,
    update_certificates,
};
use pingap_config::{
    CertificateConf, ConfigManager, Hashable, LocationConf, MissingReference, PingapConfig,
    PingapTomlConfig, PluginConf, ServerConf as ConfigServerConf, UpstreamConf,
};
use pingap_core::{Plugin, PluginProvider, Plugins};
use pingap_location::{Location, LocationProvider, LocationStats, Locations, ServerLocationRoute};
use pingap_plugin::{get_hash_key, get_plugin_factory};
use pingap_proxy::{ServerLocations, ServerLocationsProvider};
use pingap_upstream::{Upstream, UpstreamProvider, Upstreams, new_ahash_upstreams};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, OnceLock};
use tracing::{info, warn};

pub const ADMIN_PLUGIN_NAME: &str = "pingap:admin";
const DEFAULT_FALLBACK_CERT_ID: &str = "supacloud:default-self-signed";

struct EdgeLocationProvider {
    locations: ArcSwap<Locations>,
}

impl EdgeLocationProvider {
    fn store(&self, data: Locations) {
        self.locations.store(Arc::new(data));
    }
}

impl LocationProvider for EdgeLocationProvider {
    fn get(&self, name: &str) -> Option<Arc<Location>> {
        if name.is_empty() {
            return None;
        }
        self.locations.load().get(name).cloned()
    }

    fn stats(&self) -> HashMap<String, LocationStats> {
        let mut stats = HashMap::new();
        for (k, v) in self.locations.load().iter() {
            stats.insert(k.clone(), v.stats());
        }
        stats
    }
}

struct EdgeServerLocationsProvider {
    routes: ArcSwap<ServerLocations>,
}

impl EdgeServerLocationsProvider {
    fn store(&self, data: ServerLocations) {
        self.routes.store(Arc::new(data));
    }
}

impl ServerLocationsProvider for EdgeServerLocationsProvider {
    fn get(&self, name: &str) -> Option<Arc<ServerLocationRoute>> {
        self.routes.load().get(name).cloned()
    }
}

struct EdgeUpstreamProvider {
    upstreams: ArcSwap<Upstreams>,
}

impl EdgeUpstreamProvider {
    fn store(&self, data: Upstreams) {
        self.upstreams.store(Arc::new(data));
    }
}

impl UpstreamProvider for EdgeUpstreamProvider {
    fn get(&self, name: &str) -> Option<Arc<Upstream>> {
        self.upstreams.load().get(name).cloned()
    }

    fn list(&self) -> Vec<(String, Arc<Upstream>)> {
        self.upstreams
            .load()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
}

struct EdgePluginProvider {
    plugins: ArcSwap<Plugins>,
    admin_plugin: OnceLock<Arc<dyn Plugin>>,
    version: AtomicU64,
}

impl EdgePluginProvider {
    fn set_admin_plugin(&self, plugin: Arc<dyn Plugin>) {
        let _ = self.admin_plugin.set(plugin);
    }

    fn store(&self, mut data: Plugins) {
        if let Some(admin) = self.admin_plugin.get() {
            data.insert(ADMIN_PLUGIN_NAME.to_owned(), admin.clone());
        }
        self.plugins.store(Arc::new(data));
        self.version.fetch_add(1, Ordering::Release);
    }
}

impl PluginProvider for EdgePluginProvider {
    fn get(&self, name: &str) -> Option<Arc<dyn Plugin>> {
        if name == ADMIN_PLUGIN_NAME
            && let Some(admin) = self.admin_plugin.get()
        {
            return Some(admin.clone());
        }
        self.plugins.load().get(name).cloned()
    }

    fn version(&self) -> u64 {
        self.version.load(Ordering::Acquire)
    }
}

struct EdgeCertificateProvider {
    certificates: ArcSwap<DynamicCertificates>,
}

impl CertificateProvider for EdgeCertificateProvider {
    fn store(&self, data: DynamicCertificates) {
        self.certificates.store(Arc::new(data));
    }

    fn get(&self, sni: &str) -> Option<Arc<TlsCertificate>> {
        self.get_pair(sni).first().cloned()
    }

    fn get_pair(&self, sni: &str) -> CertificatePair {
        lookup_certificates(&self.certificates.load(), sni)
    }

    fn list(&self) -> Arc<DynamicCertificates> {
        self.certificates.load().clone()
    }
}

static LOCATION_PROVIDER: LazyLock<Arc<EdgeLocationProvider>> = LazyLock::new(|| {
    Arc::new(EdgeLocationProvider {
        locations: ArcSwap::from_pointee(AHashMap::new()),
    })
});

static SERVER_LOCATIONS_PROVIDER: LazyLock<Arc<EdgeServerLocationsProvider>> =
    LazyLock::new(|| {
        Arc::new(EdgeServerLocationsProvider {
            routes: ArcSwap::from_pointee(AHashMap::new()),
        })
    });

static UPSTREAM_PROVIDER: LazyLock<Arc<EdgeUpstreamProvider>> = LazyLock::new(|| {
    Arc::new(EdgeUpstreamProvider {
        upstreams: ArcSwap::from_pointee(AHashMap::new()),
    })
});

static PLUGIN_PROVIDER: LazyLock<Arc<EdgePluginProvider>> = LazyLock::new(|| {
    Arc::new(EdgePluginProvider {
        plugins: ArcSwap::from_pointee(AHashMap::new()),
        admin_plugin: OnceLock::new(),
        version: AtomicU64::new(0),
    })
});

static CERTIFICATE_PROVIDER: LazyLock<Arc<EdgeCertificateProvider>> = LazyLock::new(|| {
    Arc::new(EdgeCertificateProvider {
        certificates: ArcSwap::from_pointee(AHashMap::new()),
    })
});

static DEFAULT_FALLBACK_CERT: LazyLock<Option<(String, String)>> = LazyLock::new(|| {
    generate_simple_self_signed(vec![
        "localhost".to_owned(),
        "supacloud.local".to_owned(),
        "127.0.0.1".to_owned(),
    ])
    .ok()
    .map(|certified| (certified.cert.pem(), certified.signing_key.serialize_pem()))
});

pub fn location_provider() -> Arc<dyn LocationProvider> {
    LOCATION_PROVIDER.clone()
}

pub fn server_locations_provider() -> Arc<dyn ServerLocationsProvider> {
    SERVER_LOCATIONS_PROVIDER.clone()
}

pub fn upstream_provider() -> Arc<dyn UpstreamProvider> {
    UPSTREAM_PROVIDER.clone()
}

pub fn plugin_provider() -> Arc<dyn PluginProvider> {
    PLUGIN_PROVIDER.clone()
}

pub fn certificate_provider() -> Arc<dyn CertificateProvider> {
    CERTIFICATE_PROVIDER.clone()
}

pub fn install_admin_plugin(plugin: Arc<dyn Plugin>) {
    PLUGIN_PROVIDER.set_admin_plugin(plugin);
}

fn builtin_plugins() -> Vec<(String, PluginConf)> {
    let mut out = Vec::new();
    for (name, raw) in [
        (
            "pingap:compression",
            "category = \"compression\"\ngzip_level = 6\nbr_level = 6\nzstd_level = 3\n",
        ),
        ("pingap:ping", "category = \"ping\"\npath = \"/ping\"\n"),
        ("pingap:requestId", "category = \"request_id\"\n"),
    ] {
        if let Ok(conf) = toml::from_str::<PluginConf>(raw) {
            out.push((name.to_owned(), conf));
        }
    }
    out
}

pub fn compute_toml_sha256(toml_doc: &PingapTomlConfig) -> String {
    let serialized = toml_doc.to_toml().unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(serialized.as_bytes());
    hex::encode(hasher.finalize())
}

/// Validates and compiles a `PingapConfig` into ready-to-swap instances
/// BEFORE mutating any active `ArcSwap` slot, ensuring fail-closed reloads.
pub fn validate_and_apply_config(
    config_manager: &ConfigManager,
    config: &PingapConfig,
) -> Result<String, String> {
    // 1. Build plugins (reusing unchanged instances by config_key)
    let factory = get_plugin_factory();
    let mut next_plugins: Plugins = AHashMap::new();
    let mut all_plugin_confs: HashMap<String, PluginConf> = builtin_plugins().into_iter().collect();
    for (k, v) in &config.plugins {
        all_plugin_confs.insert(k.clone(), v.clone());
    }
    let current_plugins = PLUGIN_PROVIDER.plugins.load();
    for (name, conf) in &all_plugin_confs {
        let desired_hash = get_hash_key(conf);
        if let Some(existing) = current_plugins.get(name)
            && !desired_hash.is_empty()
            && existing.config_key() == desired_hash
        {
            next_plugins.insert(name.clone(), existing.clone());
            continue;
        }
        let built = factory
            .create(conf)
            .map_err(|e| format!("plugin '{name}' invalid: {e}"))?;
        next_plugins.insert(name.clone(), built);
    }

    // 2. Build upstreams
    let (mut next_upstreams, _) =
        new_ahash_upstreams(&config.upstreams, UPSTREAM_PROVIDER.clone(), None)
            .map_err(|e| format!("upstreams invalid: {e}"))?;

    // 3. Build locations & verify plugin / upstream references
    let current_locations = LOCATION_PROVIDER.locations.load();
    let mut next_locations: Locations = AHashMap::new();
    for (name, loc_conf) in &config.locations {
        if let Some(ref up_name) = loc_conf.upstream
            && !up_name.is_empty()
            && !config.upstreams.contains_key(up_name)
        {
            return Err(format!(
                "location '{name}' references unknown upstream '{up_name}'"
            ));
        }
        if let Some(ref fb_name) = loc_conf.fallback_upstream
            && !fb_name.is_empty()
            && !config.upstreams.contains_key(fb_name)
        {
            return Err(format!(
                "location '{name}' references unknown fallback_upstream '{fb_name}'"
            ));
        }
        if let Some(ref plugin_names) = loc_conf.plugins {
            for p_name in plugin_names {
                if p_name != ADMIN_PLUGIN_NAME && !next_plugins.contains_key(p_name) {
                    return Err(format!(
                        "location '{name}' references unknown plugin '{p_name}'"
                    ));
                }
            }
        }
        if let Some(existing) = current_locations.get(name)
            && existing.key == loc_conf.hash_key()
        {
            next_locations.insert(name.clone(), existing.clone());
            continue;
        }
        let built =
            Location::new(name, loc_conf).map_err(|e| format!("location '{name}' invalid: {e}"))?;
        next_locations.insert(name.clone(), Arc::new(built));
    }

    // 4. Build server -> weighted location routing tables
    let next_server_locations =
        build_server_routes(&config.servers, &config.locations, &next_locations)?;

    // 5. Build certificates (with automatic self-signed default fallback so :443 never lacks a cert)
    let mut cert_confs: HashMap<String, CertificateConf> = config.certificates.clone();
    let has_default = cert_confs.values().any(|c| c.is_default == Some(true));
    if !has_default && let Some((ref cert_pem, ref key_pem)) = *DEFAULT_FALLBACK_CERT {
        cert_confs
            .entry(DEFAULT_FALLBACK_CERT_ID.to_owned())
            .or_insert_with(|| CertificateConf {
                domains: Some("localhost".to_owned()),
                tls_cert: Some(cert_pem.clone()),
                tls_key: Some(key_pem.clone()),
                is_default: Some(true),
                ..Default::default()
            });
    }
    let current_certs = CERTIFICATE_PROVIDER.list();
    let (mut next_certs, cert_errors, _) = update_certificates(&cert_confs, &current_certs);
    // Preserve in-memory ACME-issued certificates that have not yet reloaded from disk
    for (domain, existing_cert) in current_certs.iter() {
        if !next_certs.contains_key(domain)
            && existing_cert
                .name
                .as_deref()
                .is_some_and(|n| cert_confs.contains_key(n))
        {
            next_certs.insert(domain.clone(), existing_cert.clone());
        }
    }
    if !cert_errors.is_empty() {
        let joined = cert_errors
            .into_iter()
            .map(|(n, msg)| format!("{n}: {msg}"))
            .collect::<Vec<_>>()
            .join("; ");
        warn!(errors = %joined, "Non-fatal certificate parse warning during reload");
    }

    // 6. Swap in DAG dependency order: plugins -> upstreams (keep old briefly) -> locations -> server_locations -> trim old upstreams -> certs
    PLUGIN_PROVIDER.store(next_plugins);

    let mut merged_upstreams = next_upstreams.clone();
    for (old_name, old_up) in UPSTREAM_PROVIDER.list() {
        merged_upstreams.entry(old_name).or_insert(old_up);
    }
    UPSTREAM_PROVIDER.store(merged_upstreams);

    LOCATION_PROVIDER.store(next_locations);
    SERVER_LOCATIONS_PROVIDER.store(next_server_locations);
    UPSTREAM_PROVIDER.store(std::mem::take(&mut next_upstreams));
    CERTIFICATE_PROVIDER.store(next_certs);

    config_manager.set_current_config(config.clone());
    let toml_doc = PingapTomlConfig::from_pingap_config(config)
        .map_err(|e| format!("failed to serialize active config: {e}"))?;
    let hash = compute_toml_sha256(&toml_doc);
    info!(
        locations = config.locations.len(),
        upstreams = config.upstreams.len(),
        plugins = config.plugins.len(),
        certificates = config.certificates.len(),
        config_hash = %hash,
        "Applied Pingap edge configuration atomically"
    );
    Ok(hash)
}

fn build_server_routes(
    servers: &HashMap<String, ConfigServerConf>,
    location_confs: &HashMap<String, LocationConf>,
    built_locations: &Locations,
) -> Result<ServerLocations, String> {
    let mut weights: HashMap<String, u32> = HashMap::with_capacity(location_confs.len());
    for (name, conf) in location_confs {
        weights.insert(name.clone(), u32::from(conf.get_weight()));
    }
    let mut out: ServerLocations = AHashMap::new();
    for (server_name, server) in servers {
        if let Some(ref loc_names) = server.locations {
            for loc_name in loc_names {
                if !built_locations.contains_key(loc_name) {
                    return Err(format!(
                        "server '{server_name}' references unknown location '{loc_name}'"
                    ));
                }
            }
            let mut sorted = loc_names.clone();
            sorted.sort_by_key(|item| {
                std::cmp::Reverse(weights.get(item.as_str()).copied().unwrap_or_default())
            });
            let route = ServerLocationRoute::build(sorted, |loc_name| {
                built_locations.get(loc_name).cloned()
            });
            out.insert(server_name.clone(), Arc::new(route));
        }
    }
    Ok(out)
}

pub async fn reload_from_manager(config_manager: &ConfigManager) -> Result<String, String> {
    let _guard = config_manager.lock_current_config().await;
    let toml_cfg = config_manager
        .load_all()
        .await
        .map_err(|e| format!("failed to load config from storage: {e}"))?;
    let running = toml_cfg
        .to_running_config(MissingReference::Keep)
        .map_err(|e| format!("failed to resolve running config: {e}"))?;
    validate_and_apply_config(config_manager, &running)
}

#[allow(dead_code)]
pub fn parse_upstream_map(raw: &HashMap<String, UpstreamConf>) -> usize {
    raw.len()
}
