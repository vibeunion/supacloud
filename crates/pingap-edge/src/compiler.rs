//! Pure Rust compiler translating `GatewayWorldState` directly into typed
//! `pingap_config::PingapConfig` structs, plus live/durable invariant verifiers
//! for Frontend immutable releases and Application blue-green activations.

pub use crate::invariants::{
    application_target_id, read_frontend_static_root, validate_application_invariants,
    verify_application_activation, verify_application_activation_absent,
};
use crate::world::{
    ApplicationActivationSpec, CustomGatewayRouteSpec, DEFAULT_CORS_EXPOSED, DEFAULT_CORS_HEADERS,
    FrontendSiteSpec, GatewayWorldState, ManagedUpstreamTarget, RateLimitWindowSpec,
    TenantProjectSpec, build_tenant_cors_origins, is_tls_blocked_domain, is_valid_gateway_domain,
    normalize_host, parse_managed_upstream, sanitize_pingap_key,
};
use pingap_config::{
    BasicConf, CertificateConf, LocationConf, PingapConfig, PluginConf, ServerConf, UpstreamConf,
};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::Duration;
use toml::Value as TomlValue;

const UNMATCHED_LOCATION_NAME: &str = "loc_system_unmatched_404";
const UNMATCHED_PLUGIN_NAME: &str = "plug_system_unmatched_404";

fn short_sha256(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    let hex_str = hex::encode(h.finalize());
    hex_str[..8].to_owned()
}

/// Legacy Caddy Syntax placeholders that may still be present in persisted
/// custom gateway route headers are normalized to the exact Pingap dynamic
/// header tags (`$host`, `$scheme`). Pingap only substitutes a header value
/// when the whole value is a recognized tag; anything else is forwarded as a
/// literal and rejected by strict upstreams (for example GoTrue's Host check).
fn normalize_custom_route_header_value(raw: &str) -> String {
    match raw.trim() {
        "{http.request.host}" => "$host".to_owned(),
        "{http.request.scheme}" => "$scheme".to_owned(),
        "{http.request.remote_addr}" => "$remote_addr".to_owned(),
        _ => raw.to_owned(),
    }
}

fn convert_path_pattern(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "/*" || trimmed == "*" {
        return "/".to_owned();
    }
    if trimmed.starts_with('~') || trimmed.starts_with('=') {
        return trimmed.to_owned();
    }
    if let Some(prefix) = trimmed.strip_suffix('*') {
        return if prefix.is_empty() {
            "/".to_owned()
        } else {
            prefix.to_owned()
        };
    }
    format!("={trimmed}")
}

fn custom_route_serves_ordinary_api(paths: &[String]) -> bool {
    paths.iter().any(|pattern| {
        if let Some(idx) = pattern.find('*') {
            let prefix = &pattern[..idx];
            prefix.starts_with("/api/v1/") || "/api/v1/".starts_with(prefix)
        } else {
            pattern == "/api/v1" || pattern.starts_with("/api/v1/")
        }
    })
}

fn is_blocked_postrust_rest_custom_path(normalized_path: &str) -> bool {
    if !normalized_path.starts_with("/rest/v1") {
        return false;
    }
    let suffix = normalized_path
        .trim_end_matches('/')
        .strip_prefix("/rest/v1")
        .unwrap_or("");
    matches!(
        suffix,
        "/admin"
            | "/metrics"
            | "/health"
            | "/ready"
            | "/live"
            | "/api/graphql"
            | "/rpc/graphql"
            | "/internal"
            | "/_"
    ) || suffix.starts_with("/admin/")
        || suffix.starts_with("/internal/")
        || suffix.starts_with("/rpc/graphql/")
        || suffix.starts_with("/_/")
}

struct ConfigBuilder {
    upstreams: HashMap<String, UpstreamConf>,
    plugins: HashMap<String, PluginConf>,
    locations: HashMap<String, LocationConf>,
    certificates: HashMap<String, CertificateConf>,
    http_locations: Vec<String>,
    https_locations: Vec<String>,
    all_hosts: BTreeSet<String>,
}

impl ConfigBuilder {
    fn new() -> Self {
        Self {
            upstreams: HashMap::new(),
            plugins: HashMap::new(),
            locations: HashMap::new(),
            certificates: HashMap::new(),
            http_locations: Vec::new(),
            https_locations: Vec::new(),
            all_hosts: BTreeSet::new(),
        }
    }

    fn record_hosts<'a, I>(&mut self, hosts: I) -> Vec<String>
    where
        I: IntoIterator<Item = &'a String>,
    {
        let mut out = Vec::new();
        let mut seen = BTreeSet::new();
        for raw in hosts {
            let nh = normalize_host(raw);
            if !nh.is_empty() && seen.insert(nh.clone()) {
                self.all_hosts.insert(nh.clone());
                out.push(nh);
            }
        }
        out
    }

    fn register_upstream(
        &mut self,
        dial: &str,
        tls: bool,
        insecure_skip_verify: bool,
        sni_override: Option<&str>,
        read_timeout_sec: u64,
    ) -> String {
        let clean = dial
            .trim()
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap_or(dial)
            .trim();
        let read_sec = read_timeout_sec.max(1);
        let sni = if tls {
            Some(
                sni_override
                    .filter(|s| !s.is_empty() && !s.starts_with('$'))
                    .unwrap_or_else(|| clean.split(':').next().unwrap_or("localhost"))
                    .to_owned(),
            )
        } else {
            None
        };
        let verify_cert = if tls {
            Some(!insecure_skip_verify)
        } else {
            None
        };
        let key_mat = format!("{clean}|{sni:?}|{verify_cert:?}|{read_sec}");
        let name = sanitize_pingap_key(&format!(
            "up_{}_{}",
            clean.replace([':', '.'], "_"),
            short_sha256(&key_mat)
        ));
        self.upstreams
            .entry(name.clone())
            .or_insert_with(|| UpstreamConf {
                addrs: vec![clean.to_owned()],
                sni,
                verify_cert,
                connection_timeout: Some(Duration::from_secs(10)),
                read_timeout: Some(Duration::from_secs(read_sec)),
                write_timeout: Some(Duration::from_secs(500)),
                ..Default::default()
            });
        name
    }

    fn ensure_compression_plugin(&mut self, migrations_only: bool) -> String {
        let name = if migrations_only {
            "plug_compress_migrations"
        } else {
            "plug_compress_default"
        };
        if !self.plugins.contains_key(name) {
            let mut tbl = PluginConf::new();
            tbl.insert(
                "category".to_owned(),
                TomlValue::String("compression".to_owned()),
            );
            tbl.insert("zstd_level".to_owned(), TomlValue::Integer(3));
            tbl.insert("gzip_level".to_owned(), TomlValue::Integer(6));
            tbl.insert("min_length".to_owned(), TomlValue::Integer(1024));
            if migrations_only {
                tbl.insert(
                    "skip".to_owned(),
                    TomlValue::String(
                        "^(?!/v1/projects/[^/]+/database/migrations/?(?:\\?|$))".to_owned(),
                    ),
                );
            }
            self.plugins.insert(name.to_owned(), tbl);
        }
        name.to_owned()
    }

    fn ensure_cors_plugin(&mut self, scope_key: &str, origins: &[String]) -> String {
        let wildcard = origins.iter().any(|o| o.trim() == "*");
        let sig = if wildcard {
            "*".to_owned()
        } else {
            origins.join(",")
        };
        let name = sanitize_pingap_key(&format!("plug_cors_{scope_key}_{}", short_sha256(&sig)));
        if !self.plugins.contains_key(&name) {
            let mut tbl = PluginConf::new();
            tbl.insert("category".to_owned(), TomlValue::String("cors".to_owned()));
            if wildcard {
                tbl.insert("allow_origin".to_owned(), TomlValue::String("*".to_owned()));
                tbl.insert("allow_credentials".to_owned(), TomlValue::Boolean(false));
            } else {
                let list: Vec<TomlValue> = if origins.is_empty() {
                    vec![TomlValue::String("http://localhost".to_owned())]
                } else {
                    origins
                        .iter()
                        .map(|s| TomlValue::String(s.clone()))
                        .collect()
                };
                tbl.insert("allow_origins".to_owned(), TomlValue::Array(list));
                tbl.insert("allow_credentials".to_owned(), TomlValue::Boolean(true));
            }
            tbl.insert(
                "allow_methods".to_owned(),
                TomlValue::String("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD".to_owned()),
            );
            tbl.insert(
                "allow_headers".to_owned(),
                TomlValue::String(DEFAULT_CORS_HEADERS.join(", ")),
            );
            tbl.insert(
                "expose_headers".to_owned(),
                TomlValue::String(DEFAULT_CORS_EXPOSED.join(", ")),
            );
            tbl.insert("max_age".to_owned(), TomlValue::String("86400s".to_owned()));
            self.plugins.insert(name.clone(), tbl);
        }
        name
    }

    fn ensure_ip_restriction_plugin(
        &mut self,
        scope_key: &str,
        allowed_ips: &[String],
    ) -> Option<String> {
        let cleaned: Vec<String> = allowed_ips
            .iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect();
        if cleaned.is_empty() {
            return None;
        }
        let sig = cleaned.join(",");
        let name = sanitize_pingap_key(&format!("plug_ip_{scope_key}_{}", short_sha256(&sig)));
        if !self.plugins.contains_key(&name) {
            let mut tbl = PluginConf::new();
            tbl.insert(
                "category".to_owned(),
                TomlValue::String("ip_restriction".to_owned()),
            );
            tbl.insert("type".to_owned(), TomlValue::String("allow".to_owned()));
            tbl.insert(
                "ip_list".to_owned(),
                TomlValue::Array(cleaned.into_iter().map(TomlValue::String).collect()),
            );
            self.plugins.insert(name.clone(), tbl);
        }
        Some(name)
    }

    fn register_multi_upstream(&mut self, dials: &[String], read_timeout_sec: u64) -> String {
        if dials.len() <= 1 {
            return self.register_upstream(
                dials.first().map_or("127.0.0.1:3000", String::as_str),
                false,
                false,
                None,
                read_timeout_sec,
            );
        }
        let read_sec = read_timeout_sec.max(1);
        let key_mat = format!("{}|{read_sec}", dials.join(","));
        let name = sanitize_pingap_key(&format!(
            "up_pool_{}_{}",
            dials[0].replace([':', '.'], "_"),
            short_sha256(&key_mat)
        ));
        self.upstreams
            .entry(name.clone())
            .or_insert_with(|| UpstreamConf {
                addrs: dials.to_vec(),
                connection_timeout: Some(Duration::from_secs(10)),
                read_timeout: Some(Duration::from_secs(read_sec)),
                write_timeout: Some(Duration::from_secs(500)),
                ..Default::default()
            });
        name
    }

    fn ensure_rate_limit_plugins(
        &mut self,
        scope_key: &str,
        limits: RateLimitWindowSpec,
    ) -> Vec<String> {
        let mut out = Vec::new();
        for (interval, max) in [
            ("1s", limits.second),
            ("1m", limits.minute),
            ("1h", limits.hour),
        ] {
            if max == 0 {
                continue;
            }
            let name = sanitize_pingap_key(&format!("plug_rl_{scope_key}_{interval}_{max}"));
            if !self.plugins.contains_key(&name) {
                let mut tbl = PluginConf::new();
                tbl.insert("category".to_owned(), TomlValue::String("limit".to_owned()));
                tbl.insert("type".to_owned(), TomlValue::String("rate".to_owned()));
                tbl.insert("tag".to_owned(), TomlValue::String("ip".to_owned()));
                tbl.insert("max".to_owned(), TomlValue::Integer(i64::from(max)));
                tbl.insert(
                    "interval".to_owned(),
                    TomlValue::String(interval.to_owned()),
                );
                tbl.insert("status".to_owned(), TomlValue::Integer(429));
                self.plugins.insert(name.clone(), tbl);
            }
            out.push(name);
        }
        out
    }

    fn emit_location(&mut self, name: String, protocol: &str, conf: LocationConf) {
        self.locations.insert(name.clone(), conf);
        match protocol {
            "http" => self.http_locations.push(name),
            "https" => self.https_locations.push(name),
            _ => {
                self.http_locations.push(name.clone());
                self.https_locations.push(name);
            }
        }
    }
}

pub fn compile_world_to_pingap(world: &GatewayWorldState) -> Result<PingapConfig, String> {
    validate_application_invariants(world)?;

    let mut b = ConfigBuilder::new();
    let mgmt_dial = if world.env.management_api_internal.trim().is_empty() {
        format!("{}:{}", world.env.host_ip, world.env.management_port)
    } else {
        world.env.management_api_internal.clone()
    };
    let mgmt_upstream = b.register_upstream(
        &mgmt_dial,
        false,
        false,
        None,
        world.env.rest_proxy_timeout_sec,
    );

    // 1. System Master Routes
    let master_hosts = b.record_hosts(
        [
            world.env.host_ip.clone(),
            world.env.base_domain.clone(),
            format!("api.{}", world.env.base_domain),
        ]
        .iter(),
    );
    if !master_hosts.is_empty() {
        let master_cors_origins =
            build_tenant_cors_origins(&world.env.base_domain, &world.env.host_ip, &master_hosts);
        let cors_plug = b.ensure_cors_plugin("system_master", &master_cors_origins);
        let mig_compress = b.ensure_compression_plugin(true);

        let mut compat_api = PluginConf::new();
        compat_api.insert(
            "category".to_owned(),
            TomlValue::String("supacloud_compat".to_owned()),
        );
        compat_api.insert(
            "strip_prefix".to_owned(),
            TomlValue::String("/api".to_owned()),
        );
        b.plugins
            .insert("plug_compat_system_management_api".to_owned(), compat_api);

        b.emit_location(
            "loc_route_system_management_api".to_owned(),
            "both",
            LocationConf {
                host: Some(master_hosts.join(",")),
                path: Some("/api".to_owned()),
                upstream: Some(mgmt_upstream.clone()),
                proxy_set_headers: Some(vec![
                    "Host: $host".to_owned(),
                    "X-Project-Ref: _management".to_owned(),
                    "X-Forwarded-Host: $host".to_owned(),
                    "X-Forwarded-Proto: $scheme".to_owned(),
                ]),
                enable_reverse_proxy_headers: Some(true),
                plugins: Some(vec![
                    cors_plug.clone(),
                    "plug_compat_system_management_api".to_owned(),
                    mig_compress.clone(),
                ]),
                weight: Some(12_000),
                remark: Some("@id:route-system-management-api".to_owned()),
                ..Default::default()
            },
        );

        b.emit_location(
            "loc_route_system_studio_root".to_owned(),
            "both",
            LocationConf {
                host: Some(master_hosts.join(",")),
                path: Some("/".to_owned()),
                upstream: Some(mgmt_upstream.clone()),
                proxy_set_headers: Some(vec![
                    "Host: $host".to_owned(),
                    "X-Project-Ref: _system".to_owned(),
                    "X-Forwarded-Host: $host".to_owned(),
                    "X-Forwarded-Proto: $scheme".to_owned(),
                ]),
                enable_reverse_proxy_headers: Some(true),
                plugins: Some(vec![cors_plug, mig_compress]),
                weight: Some(10_000),
                remark: Some("@id:route-system-studio-root".to_owned()),
                ..Default::default()
            },
        );
    }

    // 2. Global Studio Domain (`setup-studio-domain`)
    if let (Some(raw_domain), Some(port)) = (&world.env.studio_domain, world.env.studio_port) {
        let host = normalize_host(raw_domain);
        if !host.is_empty() && port > 0 {
            b.all_hosts.insert(host.clone());
            let mut redir_plug = PluginConf::new();
            redir_plug.insert(
                "category".to_owned(),
                TomlValue::String("supacloud_compat".to_owned()),
            );
            redir_plug.insert(
                "redirect_to".to_owned(),
                TomlValue::String(format!("https://{host}{{http.request.uri}}")),
            );
            redir_plug.insert("redirect_status".to_owned(), TomlValue::Integer(308));
            redir_plug.insert(
                "exclude_acme_challenge".to_owned(),
                TomlValue::Boolean(true),
            );
            b.plugins
                .insert("plug_compat_global_studio_redirect".to_owned(), redir_plug);
            b.emit_location(
                "loc_route_global_studio_https_redirect".to_owned(),
                "http",
                LocationConf {
                    host: Some(host.clone()),
                    path: Some("/".to_owned()),
                    plugins: Some(vec!["plug_compat_global_studio_redirect".to_owned()]),
                    weight: Some(18_000),
                    remark: Some(
                        "@id:route-custom-gateway-_global-studio-https-redirect".to_owned(),
                    ),
                    ..Default::default()
                },
            );

            let studio_up =
                b.register_upstream(&format!("127.0.0.1:{port}"), false, false, None, 60);
            let mig_compress = b.ensure_compression_plugin(true);
            b.emit_location(
                "loc_route_frontend_global_studio".to_owned(),
                "both",
                LocationConf {
                    host: Some(host),
                    path: Some("/".to_owned()),
                    upstream: Some(studio_up),
                    proxy_set_headers: Some(vec![
                        "Host: $host".to_owned(),
                        "X-Project-Ref: _global".to_owned(),
                        "X-Forwarded-Host: $host".to_owned(),
                        "X-Forwarded-Proto: $scheme".to_owned(),
                    ]),
                    enable_reverse_proxy_headers: Some(true),
                    plugins: Some(vec![mig_compress]),
                    weight: Some(17_000),
                    remark: Some("@id:route-frontend-_global-studio".to_owned()),
                    ..Default::default()
                },
            );
        }
    }

    // 3. Hosted Auth Static Pages (`HOSTED_AUTH_PAGE_ENABLED`)
    if world.env.hosted_auth_enabled
        && let (Some(raw_host), Some(root)) =
            (&world.env.hosted_auth_host, &world.env.hosted_auth_root)
    {
        let host = normalize_host(raw_host);
        if !host.is_empty() && !root.trim().is_empty() {
            b.all_hosts.insert(host.clone());
            let mut plug = PluginConf::new();
            plug.insert(
                "category".to_owned(),
                TomlValue::String("supacloud_static_release".to_owned()),
            );
            plug.insert("root".to_owned(), TomlValue::String(root.trim().to_owned()));
            plug.insert(
                "rewrite_to".to_owned(),
                TomlValue::String("/authorize.html".to_owned()),
            );
            plug.insert("spa_fallback".to_owned(), TomlValue::Boolean(false));
            b.plugins.insert("plug_static_hosted_auth".to_owned(), plug);

            for (idx, p) in ["=/", "=/login.html", "/oauth/authorize"]
                .iter()
                .enumerate()
            {
                b.emit_location(
                    format!("loc_route_supauth_hosted_{idx}"),
                    "both",
                    LocationConf {
                        host: Some(host.clone()),
                        path: Some((*p).to_owned()),
                        plugins: Some(vec!["plug_static_hosted_auth".to_owned()]),
                        weight: Some(42_000),
                        remark: Some("@id:route-supauth-hosted".to_owned()),
                        ..Default::default()
                    },
                );
            }
        }
    }

    // Index frontend hosts by project (plus shared auth runtime owner propagation)
    let mut frontend_hosts_by_project: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut all_frontend_hosts: Vec<String> = Vec::new();
    for f in &world.frontends {
        for h in &f.hosts {
            let nh = normalize_host(h);
            if !nh.is_empty() {
                frontend_hosts_by_project
                    .entry(f.project_ref.clone())
                    .or_default()
                    .push(nh.clone());
                all_frontend_hosts.push(nh);
            }
        }
    }

    let owner_gotrue_port: Option<u16> =
        world.env.auth_runtime_owner_ref.as_ref().and_then(|owner| {
            world
                .projects
                .iter()
                .find(|p| &p.project_ref == owner)
                .map(|p| p.gotrue_port)
        });

    // 4. Tenant Projects
    for proj in &world.projects {
        compile_tenant_project(
            &mut b,
            world,
            proj,
            &mgmt_upstream,
            owner_gotrue_port,
            frontend_hosts_by_project
                .get(&proj.project_ref)
                .map(Vec::as_slice)
                .unwrap_or(&[]),
            &all_frontend_hosts,
        );
    }

    // Global custom gateway routes (`_global`)
    for custom in &world.global_custom_routes {
        compile_custom_gateway_route(&mut b, world, "_global", custom);
    }

    // 5. Frontend Deployments
    for site in &world.frontends {
        compile_frontend_site(&mut b, site);
    }

    // 6. Application Blue-Green Activations
    for app in &world.applications {
        compile_application_activation(&mut b, app);
    }

    // 7. Terminal Unmatched Host 404 (`weight = 0`)
    let mut unmatched_plug = PluginConf::new();
    unmatched_plug.insert(
        "category".to_owned(),
        TomlValue::String("supacloud_compat".to_owned()),
    );
    unmatched_plug.insert("static_status".to_owned(), TomlValue::Integer(404));
    unmatched_plug.insert(
        "static_body".to_owned(),
        TomlValue::String("{\"message\":\"Not found\"}".to_owned()),
    );
    b.plugins
        .insert(UNMATCHED_PLUGIN_NAME.to_owned(), unmatched_plug);
    b.emit_location(
        UNMATCHED_LOCATION_NAME.to_owned(),
        "both",
        LocationConf {
            path: Some("/".to_owned()),
            plugins: Some(vec![UNMATCHED_PLUGIN_NAME.to_owned()]),
            weight: Some(0),
            remark: Some("@id:route-system-unmatched-host-404".to_owned()),
            ..Default::default()
        },
    );

    // 8. TLS Certificates: Manual/Lego PEMs first, then Let's Encrypt HTTP-01 when issuer == "acme"
    let mut manual_covered = BTreeSet::new();
    for cert in &world.certificates {
        let domains: Vec<String> = cert
            .domains
            .iter()
            .map(|d| normalize_host(d))
            .filter(|d| !d.is_empty())
            .collect();
        for d in &domains {
            manual_covered.insert(d.clone());
        }
        let key = sanitize_pingap_key(&format!("cert_{}", cert.id));
        b.certificates.insert(
            key,
            CertificateConf {
                domains: if domains.is_empty() {
                    None
                } else {
                    Some(domains.join(","))
                },
                tls_cert: Some(cert.cert_pem.clone()),
                tls_key: Some(cert.key_pem.clone()),
                ..Default::default()
            },
        );
    }

    if world.env.tls_enable_ssl && world.env.tls_issuer.eq_ignore_ascii_case("acme") {
        for host in &b.all_hosts {
            if manual_covered.contains(host) {
                continue;
            }
            if !is_valid_gateway_domain(host) {
                continue;
            }
            if host.starts_with("*.") {
                continue;
            }
            if is_tls_blocked_domain(host, &world.env.tls_blocked_domains) {
                continue;
            }
            if host.ends_with(".localhost")
                || host.ends_with(".local")
                || host.ends_with(".internal")
            {
                continue;
            }
            let acme_key = sanitize_pingap_key(&format!("acme_{host}"));
            b.certificates.insert(
                acme_key,
                CertificateConf {
                    acme: Some("lets_encrypt".to_owned()),
                    domains: Some(host.clone()),
                    ..Default::default()
                },
            );
        }
    }

    let mut servers = HashMap::new();
    servers.insert(
        "supacloud_http".to_owned(),
        ServerConf {
            addr: world.env.http_listen_addr.clone(),
            locations: Some(b.http_locations),
            ..Default::default()
        },
    );
    servers.insert(
        "supacloud_https".to_owned(),
        ServerConf {
            addr: world.env.https_listen_addr.clone(),
            global_certificates: Some(true),
            enabled_h2: Some(true),
            locations: Some(b.https_locations),
            ..Default::default()
        },
    );

    Ok(PingapConfig {
        basic: BasicConf {
            name: Some("supacloud-edge-gateway".to_owned()),
            log_level: Some("INFO".to_owned()),
            grace_period: Some(Duration::from_secs(5)),
            graceful_shutdown_timeout: Some(Duration::from_secs(5)),
            ..Default::default()
        },
        upstreams: b.upstreams,
        locations: b.locations,
        servers,
        plugins: b.plugins,
        certificates: b.certificates,
        storages: HashMap::new(),
        referenced: HashSet::new(),
    })
}

fn compile_tenant_project(
    b: &mut ConfigBuilder,
    world: &GatewayWorldState,
    proj: &TenantProjectSpec,
    mgmt_upstream: &str,
    owner_gotrue_port: Option<u16>,
    project_frontend_hosts: &[String],
    all_frontend_hosts: &[String],
) {
    let ref_id = &proj.project_ref;
    let api_hosts = b.record_hosts(&proj.api_hosts);
    let api_set: BTreeSet<&str> = api_hosts.iter().map(String::as_str).collect();
    let auth_hosts: Vec<String> = b
        .record_hosts(&proj.auth_hosts)
        .into_iter()
        .filter(|h| !api_set.contains(h.as_str()))
        .collect();
    let studio_hosts = b.record_hosts(&proj.studio_hosts);
    if api_hosts.is_empty() {
        return;
    }

    let is_auth_owner = world
        .env
        .auth_runtime_owner_ref
        .as_deref()
        .is_some_and(|owner| owner == ref_id);
    let cors_origins: Vec<String> = if let Some(ref explicit) = proj.cors_origins_override {
        explicit.clone()
    } else {
        let mut extra = Vec::new();
        extra.extend_from_slice(&api_hosts);
        extra.extend_from_slice(&auth_hosts);
        extra.extend_from_slice(&studio_hosts);
        extra.extend_from_slice(project_frontend_hosts);
        if is_auth_owner {
            extra.extend_from_slice(all_frontend_hosts);
        }
        build_tenant_cors_origins(&world.env.base_domain, &world.env.host_ip, &extra)
    };

    let tenant_cors_plug = b.ensure_cors_plugin(&format!("proj_{ref_id}"), &cors_origins);
    let mut tenant_rl_plugs: Vec<String> = b
        .ensure_ip_restriction_plugin(&format!("proj_{ref_id}"), &proj.allowed_ips)
        .into_iter()
        .collect();
    if let Some(rl) = proj.rate_limit {
        tenant_rl_plugs.extend(b.ensure_rate_limit_plugins(&format!("proj_{ref_id}"), rl));
    }
    let default_compress = b.ensure_compression_plugin(false);
    let migration_compress = b.ensure_compression_plugin(true);

    let std_headers = vec![
        "Host: $host".to_owned(),
        format!("X-Project-Ref: {ref_id}"),
        "X-Forwarded-Host: $host".to_owned(),
        "X-Forwarded-Proto: $scheme".to_owned(),
    ];

    let use_dataplane = proj.active_data_plane == "dataplane" && proj.dataplane_port.is_some();
    let data_dial = if let (true, Some(dp_port)) = (use_dataplane, proj.dataplane_port) {
        format!("127.0.0.1:{dp_port}")
    } else {
        format!("127.0.0.1:{}", proj.postrust_port)
    };
    let mut data_dials = vec![data_dial];
    if !use_dataplane {
        for extra in &proj.extra_data_dials {
            if !extra.trim().is_empty() && !data_dials.contains(extra) {
                data_dials.push(extra.clone());
            }
        }
    }
    let data_upstream = b.register_multi_upstream(&data_dials, world.env.rest_proxy_timeout_sec);

    // REST (/rest/v1)
    let mut rest_compat = PluginConf::new();
    rest_compat.insert(
        "category".to_owned(),
        TomlValue::String("supacloud_compat".to_owned()),
    );
    rest_compat.insert(
        "block_postrust_internal".to_owned(),
        TomlValue::Boolean(true),
    );
    rest_compat.insert(
        "management_upstream".to_owned(),
        TomlValue::String(mgmt_upstream.to_owned()),
    );
    rest_compat.insert(
        "route_opaque_keys_to_management".to_owned(),
        TomlValue::Boolean(true),
    );
    rest_compat.insert(
        "route_openapi_root_to_management".to_owned(),
        TomlValue::Boolean(true),
    );
    if !use_dataplane {
        rest_compat.insert(
            "strip_prefix".to_owned(),
            TomlValue::String("/rest/v1".to_owned()),
        );
        rest_compat.insert(
            "unquote_postrust_columns".to_owned(),
            TomlValue::Boolean(true),
        );
    }
    let rest_compat_name = sanitize_pingap_key(&format!("plug_compat_proj_{ref_id}_rest"));
    b.plugins.insert(rest_compat_name.clone(), rest_compat);
    let mut rest_plugs = vec![tenant_cors_plug.clone()];
    rest_plugs.extend(tenant_rl_plugs.clone());
    rest_plugs.push(rest_compat_name.clone());
    rest_plugs.push(default_compress.clone());
    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_rest")),
        "both",
        LocationConf {
            host: Some(api_hosts.join(",")),
            path: Some("/rest/v1".to_owned()),
            upstream: Some(data_upstream.clone()),
            proxy_set_headers: Some(std_headers.clone()),
            enable_reverse_proxy_headers: Some(true),
            plugins: Some(rest_plugs),
            weight: Some(30_000),
            remark: Some(format!("@id:route-project-{ref_id}-rest")),
            ..Default::default()
        },
    );

    // GraphQL (/graphql/v1)
    let mut gql_compat = PluginConf::new();
    gql_compat.insert(
        "category".to_owned(),
        TomlValue::String("supacloud_compat".to_owned()),
    );
    gql_compat.insert(
        "management_upstream".to_owned(),
        TomlValue::String(mgmt_upstream.to_owned()),
    );
    gql_compat.insert(
        "route_opaque_keys_to_management".to_owned(),
        TomlValue::Boolean(true),
    );
    if !use_dataplane {
        gql_compat.insert(
            "rewrite_uri".to_owned(),
            TomlValue::String("/v1/graphql".to_owned()),
        );
    }
    let gql_compat_name = sanitize_pingap_key(&format!("plug_compat_proj_{ref_id}_graphql"));
    b.plugins.insert(gql_compat_name.clone(), gql_compat);
    let mut gql_plugs = vec![tenant_cors_plug.clone()];
    gql_plugs.extend(tenant_rl_plugs.clone());
    gql_plugs.push(gql_compat_name.clone());
    gql_plugs.push(default_compress);
    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_graphql")),
        "both",
        LocationConf {
            host: Some(api_hosts.join(",")),
            path: Some("/graphql/v1".to_owned()),
            upstream: Some(data_upstream.clone()),
            proxy_set_headers: Some(std_headers.clone()),
            enable_reverse_proxy_headers: Some(true),
            plugins: Some(gql_plugs),
            weight: Some(29_000),
            remark: Some(format!("@id:route-project-{ref_id}-graphql")),
            ..Default::default()
        },
    );

    // Auth (/auth/v1) & Well-Known OIDC
    let shared_auth_proxy = world
        .env
        .auth_runtime_owner_ref
        .as_deref()
        .is_some_and(|owner| owner != ref_id)
        && owner_gotrue_port.is_some();

    let (direct_auth_up, auth_up, auth_headers, well_known_headers, has_ext_auth) =
        if let (true, Some(owner_port)) = (shared_auth_proxy, owner_gotrue_port) {
            let owner_ref = world.env.auth_runtime_owner_ref.clone().unwrap_or_default();
            let direct = b.register_upstream(
                &format!("{}:{owner_port}", world.env.host_ip),
                false,
                false,
                None,
                300,
            );
            let wk_hdrs = vec![
                "Host: $host".to_owned(),
                format!("X-Project-Ref: {owner_ref}"),
                "X-Forwarded-Host: $host".to_owned(),
                "X-Forwarded-Proto: $scheme".to_owned(),
            ];
            (
                direct,
                mgmt_upstream.to_owned(),
                std_headers.clone(),
                wk_hdrs,
                false,
            )
        } else if let Some(ref ext) = proj.external_auth {
            let up = b.register_upstream(
                &ext.upstream_dial,
                ext.upstream_tls,
                ext.insecure_skip_verify,
                ext.host_header.as_deref(),
                300,
            );
            let host_hdr = ext.host_header.as_deref().unwrap_or("$host");
            let hdrs = vec![
                format!("Host: {host_hdr}"),
                format!("X-Project-Ref: {ref_id}"),
                format!("X-Forwarded-Host: {host_hdr}"),
                "X-Forwarded-Proto: $scheme".to_owned(),
            ];
            (up.clone(), up, hdrs.clone(), hdrs, true)
        } else {
            let up = b.register_upstream(
                &format!("{}:{}", world.env.host_ip, proj.gotrue_port),
                false,
                false,
                None,
                300,
            );
            (
                up.clone(),
                up,
                std_headers.clone(),
                std_headers.clone(),
                false,
            )
        };

    let mut auth_compat = PluginConf::new();
    auth_compat.insert(
        "category".to_owned(),
        TomlValue::String("supacloud_compat".to_owned()),
    );
    if !shared_auth_proxy {
        auth_compat.insert(
            "strip_prefix".to_owned(),
            TomlValue::String("/auth/v1".to_owned()),
        );
    }
    auth_compat.insert(
        "management_upstream".to_owned(),
        TomlValue::String(mgmt_upstream.to_owned()),
    );
    auth_compat.insert(
        "route_auth_admin_user_delete_to_management".to_owned(),
        TomlValue::Boolean(true),
    );
    if !has_ext_auth || shared_auth_proxy {
        auth_compat.insert(
            "route_opaque_keys_to_management".to_owned(),
            TomlValue::Boolean(true),
        );
        auth_compat.insert(
            "route_auth_admin_to_management".to_owned(),
            TomlValue::Boolean(true),
        );
    }
    auth_compat.insert(
        "security_password_per_min".to_owned(),
        TomlValue::Integer(i64::from(world.env.security_limits.password_per_min)),
    );
    auth_compat.insert(
        "security_signup_per_min".to_owned(),
        TomlValue::Integer(i64::from(world.env.security_limits.signup_per_min)),
    );
    auth_compat.insert(
        "security_refresh_per_min".to_owned(),
        TomlValue::Integer(i64::from(world.env.security_limits.refresh_per_min)),
    );
    let auth_compat_name = sanitize_pingap_key(&format!("plug_compat_proj_{ref_id}_auth"));
    b.plugins.insert(auth_compat_name.clone(), auth_compat);

    let mut wk_compat = PluginConf::new();
    wk_compat.insert(
        "category".to_owned(),
        TomlValue::String("supacloud_compat".to_owned()),
    );
    wk_compat.insert(
        "rewrite_uri".to_owned(),
        TomlValue::String("/.well-known/oauth-authorization-server".to_owned()),
    );
    let wk_compat_name = sanitize_pingap_key(&format!("plug_compat_proj_{ref_id}_gotrue_wk"));
    b.plugins.insert(wk_compat_name.clone(), wk_compat);

    for (suffix, target_hosts) in [("", &api_hosts), ("_domain", &auth_hosts)] {
        if target_hosts.is_empty() {
            continue;
        }
        let mut plugs = vec![tenant_cors_plug.clone()];
        plugs.extend(tenant_rl_plugs.clone());
        plugs.push(auth_compat_name.clone());
        b.emit_location(
            sanitize_pingap_key(&format!("loc_route_project_{ref_id}_auth{suffix}")),
            "both",
            LocationConf {
                host: Some(target_hosts.join(",")),
                path: Some("/auth/v1".to_owned()),
                upstream: Some(auth_up.clone()),
                proxy_set_headers: Some(auth_headers.clone()),
                enable_reverse_proxy_headers: Some(true),
                plugins: Some(plugs),
                weight: Some(28_000),
                remark: Some(format!("@id:route-project-{ref_id}-auth{suffix}")),
                ..Default::default()
            },
        );

        let mut wk_plugs = vec![tenant_cors_plug.clone()];
        wk_plugs.extend(tenant_rl_plugs.clone());
        wk_plugs.push(wk_compat_name.clone());
        b.emit_location(
            sanitize_pingap_key(&format!(
                "loc_route_project_{ref_id}_gotrue_well_known{suffix}"
            )),
            "both",
            LocationConf {
                host: Some(target_hosts.join(",")),
                path: Some("/.well-known/oauth-authorization-server/auth/v1".to_owned()),
                upstream: Some(direct_auth_up.clone()),
                proxy_set_headers: Some(well_known_headers.clone()),
                enable_reverse_proxy_headers: Some(true),
                plugins: Some(wk_plugs),
                weight: Some(35_000),
                remark: Some(format!(
                    "@id:route-project-{ref_id}-gotrue-well-known{suffix}"
                )),
                ..Default::default()
            },
        );
    }

    // Edge Functions (/functions/v1)
    let use_rust_dg = proj
        .rust_data_gateway_enabled
        .unwrap_or(world.env.rust_data_gateway_enabled);
    let canonical_api_host = format!("{ref_id}.api.{}", world.env.base_domain);
    let mut fn_headers = vec![
        format!("Host: {canonical_api_host}"),
        format!("X-Project-Ref: {ref_id}"),
        format!("X-Forwarded-Host: {canonical_api_host}"),
        "X-Forwarded-Proto: $scheme".to_owned(),
    ];
    if use_rust_dg {
        fn_headers.push(format!("x-supacloud-project-ref: {ref_id}"));
    }
    let fn_primary = if use_rust_dg {
        b.register_upstream(
            &world.env.rust_data_gateway_internal,
            false,
            false,
            None,
            500,
        )
    } else {
        mgmt_upstream.to_owned()
    };
    let fn_fallback = if use_rust_dg || world.env.edge_runtime_internal.trim().is_empty() {
        None
    } else {
        Some(b.register_upstream(&world.env.edge_runtime_internal, false, false, None, 500))
    };
    let mut fn_plugs = Vec::new();
    if world.env.edge_functions_cors_mode == "auto" {
        fn_plugs.push(b.ensure_cors_plugin("functions_wildcard", &["*".to_owned()]));
        fn_plugs.extend(tenant_rl_plugs.clone());
    } else {
        fn_plugs.extend(tenant_rl_plugs.clone());
        let mut fn_compat = PluginConf::new();
        fn_compat.insert(
            "category".to_owned(),
            TomlValue::String("supacloud_compat".to_owned()),
        );
        fn_compat.insert("cors_error_fallback".to_owned(), TomlValue::Boolean(true));
        fn_compat.insert(
            "cors_origins".to_owned(),
            TomlValue::Array(
                cors_origins
                    .iter()
                    .map(|s| TomlValue::String(s.clone()))
                    .collect(),
            ),
        );
        let fn_compat_name = sanitize_pingap_key(&format!("plug_compat_proj_{ref_id}_functions"));
        b.plugins.insert(fn_compat_name.clone(), fn_compat);
        fn_plugs.push(fn_compat_name);
    }
    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_functions")),
        "both",
        LocationConf {
            host: Some(api_hosts.join(",")),
            path: Some("/functions/v1".to_owned()),
            upstream: Some(fn_primary.clone()),
            fallback_upstream: fn_fallback.clone(),
            max_retries: fn_fallback.as_ref().map(|_| 1),
            proxy_set_headers: Some(fn_headers.clone()),
            enable_reverse_proxy_headers: Some(true),
            plugins: Some(fn_plugs.clone()),
            weight: Some(27_000),
            remark: Some(format!("@id:route-project-{ref_id}-functions")),
            ..Default::default()
        },
    );

    // Generic streaming / SSE route class (unbuffered, long-lived read_timeout,
    // compression omitted when `disable_compression` is set, configurable CORS & upstream).
    if use_rust_dg {
        for sroute in &proj.streaming_routes {
            if sroute.paths.is_empty() {
                continue;
            }
            let dial = sroute
                .upstream_dial
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&world.env.rust_data_gateway_internal);
            let timeout_sec = sroute
                .read_timeout_sec
                .unwrap_or(world.env.streaming_proxy_timeout_sec);
            let stream_up = b.register_upstream(dial, false, false, None, timeout_sec);

            let host_list = if sroute.hosts.is_empty() {
                api_hosts.join(",")
            } else {
                let recorded = b.record_hosts(&sroute.hosts);
                if recorded.is_empty() {
                    continue;
                }
                recorded.join(",")
            };

            let cors_plug = match sroute.cors_origins {
                Some(ref origins) if !origins.is_empty() => {
                    b.ensure_cors_plugin(&format!("stream_{}_{}", ref_id, sroute.id), origins)
                }
                _ => tenant_cors_plug.clone(),
            };
            let mut plugs = vec![cors_plug];
            plugs.extend(tenant_rl_plugs.clone());
            // Note: compression plugins are intentionally omitted when `disable_compression`
            // is true so SSE / chunked token streams flush immediately.
            let _ = sroute.disable_compression;

            let headers = if sroute.preserve_host_header {
                vec![
                    "Host: $host".to_owned(),
                    "X-Forwarded-Host: $host".to_owned(),
                    "X-Forwarded-Proto: $scheme".to_owned(),
                ]
            } else {
                fn_headers.clone()
            };
            let weight = sroute.weight.unwrap_or(33_500);
            for (idx, path) in sroute.paths.iter().enumerate() {
                let suffix = if sroute.paths.len() > 1 {
                    format!("_{idx}")
                } else {
                    String::new()
                };
                b.emit_location(
                    sanitize_pingap_key(&format!(
                        "loc_route_project_{ref_id}_stream_{}{suffix}",
                        sroute.id
                    )),
                    "both",
                    LocationConf {
                        host: Some(host_list.clone()),
                        path: Some(path.clone()),
                        upstream: Some(stream_up.clone()),
                        proxy_set_headers: Some(headers.clone()),
                        enable_reverse_proxy_headers: Some(true),
                        plugins: Some(plugs.clone()),
                        weight: Some(weight),
                        remark: Some(format!(
                            "@id:route-project-{ref_id}-stream-{}{suffix}",
                            sroute.id
                        )),
                        ..Default::default()
                    },
                );
            }
        }
    }

    // Storage (/storage/v1/upload/resumable & /storage/v1)
    let mut storage_headers = vec![
        format!("Host: {canonical_api_host}"),
        format!("X-Project-Ref: {ref_id}"),
        format!("X-Forwarded-Host: {canonical_api_host}"),
        "X-Forwarded-Proto: $scheme".to_owned(),
    ];
    if use_rust_dg {
        storage_headers.push(format!("x-supacloud-project-ref: {ref_id}"));
    }
    let storage_resumable_up = if use_rust_dg {
        b.register_upstream(
            &world.env.rust_data_gateway_internal,
            false,
            false,
            None,
            900,
        )
    } else {
        b.register_upstream(&mgmt_dial_for(world), false, false, None, 900)
    };
    let storage_primary_up = if use_rust_dg {
        b.register_upstream(
            &world.env.rust_data_gateway_internal,
            false,
            false,
            None,
            500,
        )
    } else {
        mgmt_upstream.to_owned()
    };
    let storage_fb = if world.env.storage_data_plane_internal.trim().is_empty() {
        None
    } else {
        Some(b.register_upstream(
            &world.env.storage_data_plane_internal,
            false,
            false,
            None,
            900,
        ))
    };

    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_storage_resumable")),
        "both",
        LocationConf {
            host: Some(api_hosts.join(",")),
            path: Some("/storage/v1/upload/resumable".to_owned()),
            upstream: Some(storage_resumable_up),
            fallback_upstream: storage_fb.clone(),
            max_retries: storage_fb.as_ref().map(|_| 1),
            proxy_set_headers: Some(storage_headers.clone()),
            enable_reverse_proxy_headers: Some(true),
            plugins: if tenant_rl_plugs.is_empty() {
                None
            } else {
                Some(tenant_rl_plugs.clone())
            },
            weight: Some(34_000),
            remark: Some(format!("@id:route-project-{ref_id}-storage-resumable")),
            ..Default::default()
        },
    );

    let mut storage_plugs = tenant_rl_plugs.clone();
    if let Some(rl) = proj.rate_limit {
        let mut media_compat = PluginConf::new();
        media_compat.insert(
            "category".to_owned(),
            TomlValue::String("supacloud_compat".to_owned()),
        );
        media_compat.insert(
            "media_heavy_second".to_owned(),
            TomlValue::Integer(i64::from(rl.second.min(20))),
        );
        media_compat.insert(
            "media_heavy_minute".to_owned(),
            TomlValue::Integer(i64::from(rl.minute.min(300))),
        );
        media_compat.insert(
            "media_heavy_hour".to_owned(),
            TomlValue::Integer(i64::from(rl.hour.min(5_000))),
        );
        let mc_name = sanitize_pingap_key(&format!("plug_compat_proj_{ref_id}_storage_media"));
        b.plugins.insert(mc_name.clone(), media_compat);
        storage_plugs.push(mc_name);
    }
    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_storage")),
        "both",
        LocationConf {
            host: Some(api_hosts.join(",")),
            path: Some("/storage/v1".to_owned()),
            upstream: Some(storage_primary_up.clone()),
            fallback_upstream: storage_fb.clone(),
            max_retries: storage_fb.as_ref().map(|_| 1),
            proxy_set_headers: Some(storage_headers.clone()),
            enable_reverse_proxy_headers: Some(true),
            plugins: if storage_plugs.is_empty() {
                None
            } else {
                Some(storage_plugs)
            },
            weight: Some(33_000),
            remark: Some(format!("@id:route-project-{ref_id}-storage")),
            ..Default::default()
        },
    );

    // Realtime API & WebSocket
    let rt_ws_up = b.register_upstream(&mgmt_dial_for(world), false, false, None, 86_400);
    let mut rt_plugs = vec![tenant_cors_plug.clone()];
    rt_plugs.extend(tenant_rl_plugs.clone());
    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_realtime_api")),
        "both",
        LocationConf {
            host: Some(api_hosts.join(",")),
            path: Some("/realtime/v1/api".to_owned()),
            upstream: Some(mgmt_upstream.to_owned()),
            proxy_set_headers: Some(std_headers.clone()),
            enable_reverse_proxy_headers: Some(true),
            plugins: Some(rt_plugs.clone()),
            weight: Some(32_000),
            remark: Some(format!("@id:route-project-{ref_id}-realtime-api")),
            ..Default::default()
        },
    );
    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_realtime_crdt")),
        "both",
        LocationConf {
            host: Some(api_hosts.join(",")),
            path: Some("/realtime/v1/crdt".to_owned()),
            upstream: Some(rt_ws_up.clone()),
            proxy_set_headers: Some(std_headers.clone()),
            enable_reverse_proxy_headers: Some(true),
            plugins: Some(rt_plugs.clone()),
            weight: Some(31_500),
            remark: Some(format!("@id:route-project-{ref_id}-realtime-crdt")),
            ..Default::default()
        },
    );
    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_realtime_shapes")),
        "both",
        LocationConf {
            host: Some(api_hosts.join(",")),
            path: Some("/realtime/v1/shapes".to_owned()),
            upstream: Some(rt_ws_up.clone()),
            proxy_set_headers: Some(std_headers.clone()),
            enable_reverse_proxy_headers: Some(true),
            plugins: Some(rt_plugs.clone()),
            weight: Some(31_400),
            remark: Some(format!("@id:route-project-{ref_id}-realtime-shapes")),
            ..Default::default()
        },
    );
    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_realtime")),
        "both",
        LocationConf {
            host: Some(api_hosts.join(",")),
            path: Some("/realtime/v1/websocket".to_owned()),
            upstream: Some(rt_ws_up.clone()),
            proxy_set_headers: Some(std_headers.clone()),
            enable_reverse_proxy_headers: Some(true),
            plugins: Some(rt_plugs),
            weight: Some(31_000),
            remark: Some(format!("@id:route-project-{ref_id}-realtime")),
            ..Default::default()
        },
    );

    // Project Management & App-MCP & ACME & Studio
    let mut mgmt_plugs = vec![tenant_cors_plug.clone()];
    mgmt_plugs.extend(tenant_rl_plugs.clone());
    mgmt_plugs.push(migration_compress.clone());
    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_management")),
        "both",
        LocationConf {
            host: Some(api_hosts.join(",")),
            path: Some(format!("/v1/projects/{ref_id}")),
            upstream: Some(mgmt_upstream.to_owned()),
            proxy_set_headers: Some(std_headers.clone()),
            enable_reverse_proxy_headers: Some(true),
            plugins: Some(mgmt_plugs),
            weight: Some(26_000),
            remark: Some(format!("@id:route-project-{ref_id}-management")),
            ..Default::default()
        },
    );

    let mut mcp_plugs = vec![tenant_cors_plug.clone()];
    mcp_plugs.extend(tenant_rl_plugs);
    for (idx, p) in [
        format!("=/mcp/app/projects/{ref_id}"),
        format!("=/.well-known/oauth-protected-resource/mcp/app/projects/{ref_id}"),
    ]
    .iter()
    .enumerate()
    {
        b.emit_location(
            sanitize_pingap_key(&format!("loc_route_project_{ref_id}_app_mcp_{idx}")),
            "both",
            LocationConf {
                host: Some(api_hosts.join(",")),
                path: Some(p.clone()),
                upstream: Some(mgmt_upstream.to_owned()),
                proxy_set_headers: Some(std_headers.clone()),
                enable_reverse_proxy_headers: Some(true),
                plugins: Some(mcp_plugs.clone()),
                weight: Some(25_000),
                remark: Some(format!("@id:route-project-{ref_id}-app-mcp")),
                ..Default::default()
            },
        );
    }

    let mut acme_hosts = api_hosts.clone();
    for sh in &studio_hosts {
        if !acme_hosts.contains(sh) {
            acme_hosts.push(sh.clone());
        }
    }
    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_acme")),
        "both",
        LocationConf {
            host: Some(acme_hosts.join(",")),
            path: Some("/.well-known/acme-challenge".to_owned()),
            upstream: Some(mgmt_upstream.to_owned()),
            proxy_set_headers: Some(std_headers.clone()),
            enable_reverse_proxy_headers: Some(true),
            plugins: Some(vec![tenant_cors_plug.clone()]),
            weight: Some(36_000),
            remark: Some(format!("@id:route-project-{ref_id}-acme")),
            ..Default::default()
        },
    );

    if !studio_hosts.is_empty() {
        let mut studio_hdrs = std_headers.clone();
        studio_hdrs.push("x-supacloud-ui-host: studio".to_owned());
        b.emit_location(
            sanitize_pingap_key(&format!("loc_route_project_{ref_id}_studio")),
            "both",
            LocationConf {
                host: Some(studio_hosts.join(",")),
                path: Some("/".to_owned()),
                upstream: Some(mgmt_upstream.to_owned()),
                proxy_set_headers: Some(studio_hdrs),
                enable_reverse_proxy_headers: Some(true),
                plugins: Some(vec![tenant_cors_plug.clone(), migration_compress]),
                weight: Some(15_000),
                remark: Some(format!("@id:route-project-{ref_id}-studio")),
                ..Default::default()
            },
        );
    }

    // Per-path custom rate limits (`projects.config.rate_limits`)
    for (raw_path, lim) in &proj.custom_path_rate_limits {
        let normalized_path = if raw_path.starts_with('/') {
            raw_path.clone()
        } else {
            format!("/{raw_path}")
        };
        if is_blocked_postrust_rest_custom_path(&normalized_path) {
            continue;
        }
        let capped = RateLimitWindowSpec {
            second: lim.second.min(100),
            minute: lim.minute.min(2_000),
            hour: lim.hour.min(50_000),
        };
        let rl_plugs = b.ensure_rate_limit_plugins(
            &format!("custom_path_{ref_id}_{}", short_sha256(&normalized_path)),
            capped,
        );
        if rl_plugs.is_empty() {
            continue;
        }
        let (target_up, target_fb, target_hdrs, extra_compat) =
            if normalized_path.starts_with("/rest/v1") {
                (
                    data_upstream.clone(),
                    None,
                    std_headers.clone(),
                    Some(rest_compat_name.clone()),
                )
            } else if normalized_path.starts_with("/graphql/v1") {
                (
                    data_upstream.clone(),
                    None,
                    std_headers.clone(),
                    Some(gql_compat_name.clone()),
                )
            } else if normalized_path.starts_with("/auth/v1") {
                (
                    auth_up.clone(),
                    None,
                    auth_headers.clone(),
                    Some(auth_compat_name.clone()),
                )
            } else if normalized_path.starts_with("/functions/v1") {
                (
                    fn_primary.clone(),
                    fn_fallback.clone(),
                    fn_headers.clone(),
                    None,
                )
            } else if normalized_path.starts_with("/storage/v1") {
                (
                    storage_primary_up.clone(),
                    storage_fb.clone(),
                    storage_headers.clone(),
                    None,
                )
            } else if normalized_path.starts_with("/realtime/v1/api") {
                (mgmt_upstream.to_owned(), None, std_headers.clone(), None)
            } else if normalized_path.starts_with("/realtime/v1") {
                (rt_ws_up.clone(), None, std_headers.clone(), None)
            } else {
                continue;
            };
        let mut plugs = vec![tenant_cors_plug.clone()];
        plugs.extend(rl_plugs);
        if let Some(c) = extra_compat {
            plugs.push(c);
        }
        let loc_name = sanitize_pingap_key(&format!(
            "loc_custom_rl_{ref_id}_{}",
            short_sha256(&normalized_path)
        ));
        b.emit_location(
            loc_name,
            "both",
            LocationConf {
                host: Some(api_hosts.join(",")),
                path: Some(normalized_path.trim_end_matches('*').to_owned()),
                upstream: Some(target_up),
                fallback_upstream: target_fb.clone(),
                max_retries: target_fb.as_ref().map(|_| 1),
                proxy_set_headers: Some(target_hdrs),
                enable_reverse_proxy_headers: Some(true),
                plugins: Some(plugs),
                weight: Some(38_000),
                ..Default::default()
            },
        );
    }

    // Controlled custom gateway routes (`projects.config.gateway_routes`)
    for custom in &proj.custom_gateway_routes {
        compile_custom_gateway_route(b, world, ref_id, custom);
    }
}

fn mgmt_dial_for(world: &GatewayWorldState) -> String {
    if world.env.management_api_internal.trim().is_empty() {
        format!("{}:{}", world.env.host_ip, world.env.management_port)
    } else {
        world.env.management_api_internal.clone()
    }
}

fn compile_custom_gateway_route(
    b: &mut ConfigBuilder,
    world: &GatewayWorldState,
    project_ref: &str,
    route: &CustomGatewayRouteSpec,
) {
    if !route.enabled {
        return;
    }
    let hosts = b.record_hosts(&route.hosts);
    if hosts.is_empty() {
        return;
    }
    let paths: Vec<String> = if route.paths.is_empty() {
        vec!["/".to_owned()]
    } else {
        route
            .paths
            .iter()
            .map(|p| convert_path_pattern(p))
            .collect()
    };
    let protocol = route.protocol.as_deref().unwrap_or("both");
    let base_weight = (48_000i32
        + route.priority.clamp(-5_000, 10_000)
        + if protocol != "both" { 50 } else { 0 })
    .clamp(1_000, 62_000) as u16;
    let route_key = format!("route-custom-gateway-{project_ref}-{}", route.id);

    // Case A: Redirect
    if let Some(ref redirect_to) = route.redirect_to {
        let plug_name = sanitize_pingap_key(&format!("plug_compat_{route_key}"));
        let mut tbl = PluginConf::new();
        tbl.insert(
            "category".to_owned(),
            TomlValue::String("supacloud_compat".to_owned()),
        );
        tbl.insert(
            "redirect_to".to_owned(),
            TomlValue::String(redirect_to.clone()),
        );
        tbl.insert(
            "redirect_status".to_owned(),
            TomlValue::Integer(i64::from(route.redirect_status.unwrap_or(308))),
        );
        b.plugins.insert(plug_name.clone(), tbl);
        for (idx, p) in paths.iter().enumerate() {
            let suffix = if paths.len() > 1 {
                format!("_{idx}")
            } else {
                String::new()
            };
            b.emit_location(
                sanitize_pingap_key(&format!("loc_{route_key}{suffix}")),
                protocol,
                LocationConf {
                    host: Some(hosts.join(",")),
                    path: Some(p.clone()),
                    plugins: Some(vec![plug_name.clone()]),
                    weight: Some(base_weight),
                    remark: Some(format!("@id:{route_key}")),
                    ..Default::default()
                },
            );
        }
        return;
    }

    // Case B: Static root
    if let Some(ref static_root) = route.static_root {
        let mut plugs = Vec::new();
        if let Some(ref cors) = route.cors
            && !cors.is_empty()
        {
            plugs.push(b.ensure_cors_plugin(&route_key, cors));
        }
        let plug_name = sanitize_pingap_key(&format!("plug_static_{route_key}"));
        let mut tbl = PluginConf::new();
        tbl.insert(
            "category".to_owned(),
            TomlValue::String("supacloud_static_release".to_owned()),
        );
        tbl.insert("root".to_owned(), TomlValue::String(static_root.clone()));
        tbl.insert("spa_fallback".to_owned(), TomlValue::Boolean(route.spa));
        if let Some(ref sp) = route.strip_prefix {
            tbl.insert("strip_prefix".to_owned(), TomlValue::String(sp.clone()));
        }
        if let Some(ref rw) = route.rewrite_uri {
            tbl.insert("rewrite_to".to_owned(), TomlValue::String(rw.clone()));
        }
        if !route.headers.is_empty() {
            let hdrs: Vec<TomlValue> = route
                .headers
                .iter()
                .map(|(k, v)| TomlValue::String(format!("{k}: {v}")))
                .collect();
            tbl.insert("response_headers".to_owned(), TomlValue::Array(hdrs));
        }
        b.plugins.insert(plug_name.clone(), tbl);
        plugs.push(plug_name);
        for (idx, p) in paths.iter().enumerate() {
            let suffix = if paths.len() > 1 {
                format!("_{idx}")
            } else {
                String::new()
            };
            b.emit_location(
                sanitize_pingap_key(&format!("loc_{route_key}{suffix}")),
                protocol,
                LocationConf {
                    host: Some(hosts.join(",")),
                    path: Some(p.clone()),
                    plugins: Some(plugs.clone()),
                    weight: Some(base_weight),
                    remark: Some(format!("@id:{route_key}")),
                    ..Default::default()
                },
            );
        }
        return;
    }

    // Case C: Reverse proxy
    let dial = match route.managed_upstream.as_deref().map(str::trim) {
        None | Some("") => match route.upstream_dial {
            Some(ref d) => d.clone(),
            None => return,
        },
        Some(raw_managed) => match parse_managed_upstream(raw_managed) {
            Ok(ManagedUpstreamTarget::EdgeFunctions) => world.env.edge_runtime_internal.clone(),
            Ok(ManagedUpstreamTarget::Application {
                application_id,
                environment_id,
                target,
            }) => {
                let resolved_port = world
                    .applications
                    .iter()
                    .find(|app| {
                        app.project_ref == project_ref
                            && app.application_id == application_id
                            && app.environment_id == environment_id
                    })
                    .and_then(|app| app.resolve_target_port(&target));
                if let Some(port) = resolved_port {
                    format!("127.0.0.1:{port}")
                } else {
                    let mut plugs = Vec::new();
                    if let Some(ref cors) = route.cors
                        && !cors.is_empty()
                    {
                        plugs.push(b.ensure_cors_plugin(&route_key, cors));
                    }
                    let plug_name = sanitize_pingap_key(&format!("plug_inactive_{route_key}"));
                    let mut compat = PluginConf::new();
                    compat.insert(
                        "category".to_owned(),
                        TomlValue::String("supacloud_compat".to_owned()),
                    );
                    compat.insert("static_status".to_owned(), TomlValue::Integer(503));
                    compat.insert(
                        "static_body".to_owned(),
                        TomlValue::String(
                            "{\"code\":\"APPLICATION_UPSTREAM_INACTIVE\",\"message\":\"Managed application upstream is not active\"}"
                                .to_owned(),
                        ),
                    );
                    b.plugins.insert(plug_name.clone(), compat);
                    plugs.push(plug_name);
                    for (idx, p) in paths.iter().enumerate() {
                        let suffix = if paths.len() > 1 {
                            format!("_{idx}")
                        } else {
                            String::new()
                        };
                        b.emit_location(
                            sanitize_pingap_key(&format!("loc_{route_key}{suffix}")),
                            protocol,
                            LocationConf {
                                host: Some(hosts.join(",")),
                                path: Some(p.clone()),
                                plugins: Some(plugs.clone()),
                                weight: Some(base_weight),
                                remark: Some(format!("@id:{route_key}")),
                                ..Default::default()
                            },
                        );
                    }
                    return;
                }
            }
            Err(_) => return,
        },
    };
    let normalized_headers: BTreeMap<String, String> = route
        .headers
        .iter()
        .map(|(k, v)| (k.clone(), normalize_custom_route_header_value(v)))
        .collect();
    let explicit_host = normalized_headers
        .get("Host")
        .or_else(|| normalized_headers.get("host"));
    let up_name = b.register_upstream(
        &dial,
        route.upstream_tls,
        route.upstream_tls_insecure_skip_verify,
        explicit_host.map(String::as_str),
        300,
    );
    let mut proxy_headers = vec![
        format!("Host: {}", explicit_host.map_or("$host", String::as_str)),
        format!("X-Project-Ref: {project_ref}"),
        "X-Forwarded-Host: $host".to_owned(),
        "X-Forwarded-Proto: $scheme".to_owned(),
    ];
    for (k, v) in &normalized_headers {
        if !k.eq_ignore_ascii_case("host") {
            proxy_headers.push(format!("{k}: {v}"));
        }
    }

    let mut plugs = Vec::new();
    if let Some(ref cors) = route.cors
        && !cors.is_empty()
    {
        plugs.push(b.ensure_cors_plugin(&route_key, cors));
    }
    let serves_api = custom_route_serves_ordinary_api(&route.paths);
    if route.strip_prefix.is_some()
        || route.rewrite_uri.is_some()
        || (serves_api && world.env.security_limits.api_per_min > 0)
    {
        let mut compat = PluginConf::new();
        compat.insert(
            "category".to_owned(),
            TomlValue::String("supacloud_compat".to_owned()),
        );
        if let Some(ref sp) = route.strip_prefix {
            compat.insert("strip_prefix".to_owned(), TomlValue::String(sp.clone()));
        }
        if let Some(ref rw) = route.rewrite_uri {
            compat.insert("rewrite_uri".to_owned(), TomlValue::String(rw.clone()));
        }
        if serves_api && world.env.security_limits.api_per_min > 0 {
            compat.insert(
                "security_api_per_min".to_owned(),
                TomlValue::Integer(i64::from(world.env.security_limits.api_per_min)),
            );
        }
        let cname = sanitize_pingap_key(&format!("plug_compat_{route_key}"));
        b.plugins.insert(cname.clone(), compat);
        plugs.push(cname);
    }

    for (idx, p) in paths.iter().enumerate() {
        let suffix = if paths.len() > 1 {
            format!("_{idx}")
        } else {
            String::new()
        };
        b.emit_location(
            sanitize_pingap_key(&format!("loc_{route_key}{suffix}")),
            protocol,
            LocationConf {
                host: Some(hosts.join(",")),
                path: Some(p.clone()),
                upstream: Some(up_name.clone()),
                proxy_set_headers: Some(proxy_headers.clone()),
                enable_reverse_proxy_headers: Some(true),
                plugins: if plugs.is_empty() {
                    None
                } else {
                    Some(plugs.clone())
                },
                weight: Some(base_weight),
                remark: Some(format!("@id:{route_key}")),
                ..Default::default()
            },
        );
    }
}

fn compile_frontend_site(b: &mut ConfigBuilder, site: &FrontendSiteSpec) {
    let hosts = b.record_hosts(&site.hosts);
    if hosts.is_empty() {
        return;
    }
    let route_id = format!("route-frontend-{}-{}", site.project_ref, site.deployment_id);

    if site.https_redirect {
        let redir_id = format!("{route_id}-https-redirect");
        let plug_name = sanitize_pingap_key(&format!("plug_compat_{redir_id}"));
        let mut tbl = PluginConf::new();
        tbl.insert(
            "category".to_owned(),
            TomlValue::String("supacloud_compat".to_owned()),
        );
        tbl.insert(
            "redirect_to".to_owned(),
            TomlValue::String("https://{http.request.host}{http.request.uri}".to_owned()),
        );
        tbl.insert("redirect_status".to_owned(), TomlValue::Integer(308));
        tbl.insert(
            "exclude_acme_challenge".to_owned(),
            TomlValue::Boolean(true),
        );
        b.plugins.insert(plug_name.clone(), tbl);
        b.emit_location(
            sanitize_pingap_key(&format!("loc_{redir_id}")),
            "http",
            LocationConf {
                host: Some(hosts.join(",")),
                path: Some("/".to_owned()),
                plugins: Some(vec![plug_name]),
                weight: Some(22_000),
                remark: Some(format!("@id:{redir_id}")),
                ..Default::default()
            },
        );
    }

    if site.mode == "proxy" {
        let Some(port) = site.proxy_port else {
            return;
        };
        let up_name = b.register_upstream(&format!("127.0.0.1:{port}"), false, false, None, 60);
        b.emit_location(
            sanitize_pingap_key(&format!("loc_{route_id}")),
            "both",
            LocationConf {
                host: Some(hosts.join(",")),
                path: Some("/".to_owned()),
                upstream: Some(up_name),
                proxy_set_headers: Some(vec![
                    "Host: $host".to_owned(),
                    format!("X-Project-Ref: {}", site.project_ref),
                    "X-Forwarded-Host: $host".to_owned(),
                    "X-Forwarded-Proto: $scheme".to_owned(),
                ]),
                enable_reverse_proxy_headers: Some(true),
                weight: Some(20_000),
                remark: Some(format!("@id:{route_id}")),
                ..Default::default()
            },
        );
        return;
    }

    let Some(ref root) = site.static_root else {
        return;
    };
    let plug_name = sanitize_pingap_key(&format!("plug_static_{route_id}"));
    let cache_enabled = site.cache_static_assets && site.cache_mode != "disabled";
    let asset_cc = if !cache_enabled {
        "no-cache".to_owned()
    } else if site.cache_mode == "public" {
        format!("public, max-age={}", site.cache_ttl_seconds)
    } else {
        format!("public, max-age={}, immutable", site.cache_ttl_seconds)
    };

    let mut tbl = PluginConf::new();
    tbl.insert(
        "category".to_owned(),
        TomlValue::String("supacloud_static_release".to_owned()),
    );
    tbl.insert("root".to_owned(), TomlValue::String(root.clone()));
    tbl.insert(
        "project_ref".to_owned(),
        TomlValue::String(site.project_ref.clone()),
    );
    tbl.insert(
        "deployment_id".to_owned(),
        TomlValue::String(site.deployment_id.clone()),
    );
    if let Some(ref rel_id) = site.release_id {
        tbl.insert("release_id".to_owned(), TomlValue::String(rel_id.clone()));
    }
    tbl.insert(
        "cache_mode".to_owned(),
        TomlValue::String(site.cache_mode.clone()),
    );
    tbl.insert(
        "asset_cache_control".to_owned(),
        TomlValue::String(asset_cc),
    );
    tbl.insert(
        "default_cache_control".to_owned(),
        TomlValue::String("public, max-age=3600".to_owned()),
    );
    tbl.insert("spa_fallback".to_owned(), TomlValue::Boolean(true));
    if !site.response_headers.is_empty() {
        let hdrs: Vec<TomlValue> = site
            .response_headers
            .iter()
            .map(|(k, v)| TomlValue::String(format!("{k}: {v}")))
            .collect();
        tbl.insert("response_headers".to_owned(), TomlValue::Array(hdrs));
    }
    if !site.cache_rules.is_empty() {
        let rules: Vec<TomlValue> = site
            .cache_rules
            .iter()
            .map(|r| TomlValue::String(format!("{}|{}", r.path, r.cache_control)))
            .collect();
        tbl.insert("cache_rules".to_owned(), TomlValue::Array(rules));
    }
    b.plugins.insert(plug_name.clone(), tbl);

    b.emit_location(
        sanitize_pingap_key(&format!("loc_{route_id}")),
        "both",
        LocationConf {
            host: Some(hosts.join(",")),
            path: Some("/".to_owned()),
            plugins: Some(vec![plug_name]),
            weight: Some(20_000),
            remark: Some(format!("@id:{route_id}")),
            ..Default::default()
        },
    );
}

fn compile_application_activation(b: &mut ConfigBuilder, app: &ApplicationActivationSpec) {
    for target in &app.targets {
        let hosts = b.record_hosts(&target.hosts);
        if hosts.is_empty() {
            continue;
        }
        let child_id = application_target_id(app, &target.target);
        let up_name = b.register_upstream(
            &format!("127.0.0.1:{}", target.port),
            false,
            false,
            None,
            60,
        );
        b.emit_location(
            sanitize_pingap_key(&format!("loc_{child_id}")),
            "both",
            LocationConf {
                host: Some(hosts.join(",")),
                path: Some("/".to_owned()),
                upstream: Some(up_name),
                enable_reverse_proxy_headers: Some(true),
                weight: Some(55_000),
                remark: Some(format!("@id:{child_id}")),
                ..Default::default()
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::world::StreamingRouteSpec;
    use crate::world::{GatewayEnvironmentSpec, TenantProjectSpec};

    fn minimal_world_with_custom_route(route: CustomGatewayRouteSpec) -> GatewayWorldState {
        GatewayWorldState {
            env: GatewayEnvironmentSpec {
                base_domain: "supacloud.internal".to_owned(),
                ..Default::default()
            },
            projects: vec![TenantProjectSpec {
                project_ref: "demo".to_owned(),
                postrust_port: 3001,
                gotrue_port: 3002,
                active_data_plane: "postrust".to_owned(),
                dataplane_port: None,
                rust_data_gateway_enabled: None,
                api_hosts: vec!["demo.api.supacloud.internal".to_owned()],
                auth_hosts: vec!["auth.demo.supacloud.internal".to_owned()],
                studio_hosts: Vec::new(),
                cors_origins_override: None,
                rate_limit: None,
                custom_path_rate_limits: BTreeMap::new(),
                custom_gateway_routes: vec![route],
                external_auth: None,
                delivery_optimization: Default::default(),
                allowed_ips: Vec::new(),
                extra_data_dials: Vec::new(),
                streaming_routes: Vec::new(),
            }],
            frontends: Vec::new(),
            applications: Vec::new(),
            certificates: Vec::new(),
            global_custom_routes: Vec::new(),
        }
    }

    #[test]
    fn custom_route_headers_normalize_legacy_caddy_placeholders() {
        let mut headers = BTreeMap::new();
        headers.insert("Host".to_owned(), "{http.request.host}".to_owned());
        headers.insert(
            "X-Forwarded-Host".to_owned(),
            "{http.request.host}".to_owned(),
        );
        headers.insert(
            "X-Forwarded-Proto".to_owned(),
            "{http.request.scheme}".to_owned(),
        );
        let route = CustomGatewayRouteSpec {
            id: "supauth-gotrue".to_owned(),
            hosts: vec!["auth.example.test".to_owned()],
            paths: vec!["/auth/v1*".to_owned()],
            upstream_dial: Some("127.0.0.1:3367".to_owned()),
            headers,
            enabled: true,
            ..Default::default()
        };
        let compiled = compile_world_to_pingap(&minimal_world_with_custom_route(route))
            .expect("compile world");
        let location = compiled
            .locations
            .iter()
            .find(|(name, _)| name.contains("route-custom-gateway-demo-supauth-gotrue"))
            .map(|(_, loc)| loc)
            .expect("custom route location");
        let proxy_headers = location
            .proxy_set_headers
            .as_ref()
            .expect("proxy_set_headers");
        assert!(
            proxy_headers.iter().any(|h| h == "Host: $host"),
            "expected normalized Host header in {proxy_headers:?}"
        );
        assert!(
            proxy_headers
                .iter()
                .any(|h| h == "X-Forwarded-Proto: $scheme"),
            "expected normalized proto header in {proxy_headers:?}"
        );
        assert!(
            !proxy_headers.iter().any(|h| h.contains("{http.request.")),
            "legacy Caddy placeholder leaked into {proxy_headers:?}"
        );
    }

    #[test]
    fn streaming_sse_routes_compile_with_600s_timeout_and_no_compression() {
        let mut world = minimal_world_with_custom_route(CustomGatewayRouteSpec::default());
        world.projects[0].streaming_routes = vec![
            StreamingRouteSpec {
                id: "ai_gateway".to_owned(),
                hosts: Vec::new(),
                paths: vec!["/ai/v1".to_owned()],
                upstream_dial: None,
                read_timeout_sec: None,
                disable_compression: true,
                cors_origins: None,
                preserve_host_header: false,
                weight: Some(33_500),
            },
            StreamingRouteSpec {
                id: "ai_vk".to_owned(),
                hosts: vec!["ai.example.test".to_owned()],
                paths: vec![
                    "/v1/chat/completions".to_owned(),
                    "/v1/responses".to_owned(),
                ],
                upstream_dial: None,
                read_timeout_sec: None,
                disable_compression: true,
                cors_origins: Some(vec!["*".to_owned()]),
                preserve_host_header: true,
                weight: Some(34_500),
            },
        ];
        let compiled = compile_world_to_pingap(&world).expect("compile world");

        let ai_loc = compiled
            .locations
            .get("loc_route_project_demo_stream_ai_gateway")
            .expect("project streaming gateway location");
        assert_eq!(ai_loc.path.as_deref(), Some("/ai/v1"));
        let up_name = ai_loc.upstream.as_deref().expect("streaming upstream");
        let up = compiled.upstreams.get(up_name).expect("upstream conf");
        assert_eq!(up.read_timeout, Some(Duration::from_secs(600)));
        let plugs = ai_loc.plugins.as_deref().unwrap_or(&[]);
        assert!(
            !plugs.iter().any(|p| p.contains("compress")),
            "SSE route must not attach compression plugins: {plugs:?}"
        );

        let vk_chat = compiled
            .locations
            .get("loc_route_project_demo_stream_ai_vk_0")
            .expect("streaming host route 0");
        assert_eq!(vk_chat.host.as_deref(), Some("ai.example.test"));
        assert_eq!(vk_chat.path.as_deref(), Some("/v1/chat/completions"));
    }

    #[test]
    fn managed_application_upstream_resolves_blue_green_ports_and_fails_closed_when_inactive() {
        let route = CustomGatewayRouteSpec {
            id: "nocr-fn".to_owned(),
            hosts: vec!["nocr.example.test".to_owned()],
            paths: vec!["/functions/v1/*".to_owned()],
            managed_upstream: Some("application:nocr:staging:api".to_owned()),
            cors: Some(vec!["*".to_owned()]),
            priority: 20,
            enabled: true,
            ..Default::default()
        };
        let mut world = minimal_world_with_custom_route(route);

        // 1. Inactive application -> fail-closed 503 static plugin preserving CORS, zero upstream dial
        let compiled_inactive = compile_world_to_pingap(&world).expect("compile inactive");
        let loc_inactive = compiled_inactive
            .locations
            .get("loc_route-custom-gateway-demo-nocr-fn")
            .expect("custom location");
        assert!(loc_inactive.upstream.is_none());
        let inactive_plugs = loc_inactive.plugins.as_deref().expect("plugins");
        assert!(
            inactive_plugs.iter().any(|p| p.starts_with("plug_cors_")),
            "CORS plugin must remain attached when inactive: {inactive_plugs:?}"
        );
        let static_plug_name = inactive_plugs
            .iter()
            .find(|p| p.starts_with("plug_inactive_"))
            .expect("inactive 503 plugin");
        let static_plug = compiled_inactive
            .plugins
            .get(static_plug_name)
            .expect("plugin conf");
        assert_eq!(
            static_plug
                .get("static_status")
                .and_then(TomlValue::as_integer),
            Some(503)
        );
        assert!(
            static_plug
                .get("static_body")
                .and_then(TomlValue::as_str)
                .is_some_and(|b| b.contains("APPLICATION_UPSTREAM_INACTIVE"))
        );

        // 2. Blue activation (port 23488) -> resolves 127.0.0.1:23488
        let blue = ApplicationActivationSpec {
            project_ref: "demo".to_owned(),
            application_id: "nocr".to_owned(),
            environment_id: "staging".to_owned(),
            release_id: "a".repeat(64),
            activation_id: "11111111-1111-4111-8111-111111111111".to_owned(),
            targets: Vec::new(),
            target_ports: BTreeMap::from([("api".to_owned(), 23488)]),
        };
        world.applications = vec![blue.clone()];
        let compiled_blue = compile_world_to_pingap(&world).expect("compile blue");
        verify_application_activation(&compiled_blue, &blue).expect("verify blue active");
        let blue_err = verify_application_activation_absent(&compiled_blue, &blue)
            .expect_err("blue port is still dialed by custom route");
        assert_eq!(blue_err, "APPLICATION_GATEWAY_PORT_STILL_ROUTED");
        let loc_blue = compiled_blue
            .locations
            .get("loc_route-custom-gateway-demo-nocr-fn")
            .expect("blue custom location");
        let up_blue = compiled_blue
            .upstreams
            .get(loc_blue.upstream.as_deref().expect("blue upstream"))
            .expect("blue upstream conf");
        assert_eq!(up_blue.addrs, vec!["127.0.0.1:23488".to_owned()]);

        // 3. Green rotation (port 24199) -> atomically rotates custom route to 24199 and frees 23488
        let green = ApplicationActivationSpec {
            project_ref: "demo".to_owned(),
            application_id: "nocr".to_owned(),
            environment_id: "staging".to_owned(),
            release_id: "b".repeat(64),
            activation_id: "22222222-2222-4222-8222-222222222222".to_owned(),
            targets: Vec::new(),
            target_ports: BTreeMap::from([("api".to_owned(), 24199)]),
        };
        world.applications = vec![green.clone()];
        let compiled_green = compile_world_to_pingap(&world).expect("compile green");
        verify_application_activation(&compiled_green, &green).expect("verify green active");
        verify_application_activation_absent(&compiled_green, &blue)
            .expect("blue port must be completely absent after green rotation");
    }
}
