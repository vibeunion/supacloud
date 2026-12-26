//! Pure Rust compiler translating `GatewayWorldState` directly into typed
//! `pingap_config::PingapConfig` structs, plus live/durable invariant verifiers
//! for Frontend immutable releases and Application blue-green activations.

pub use crate::invariants::{
    application_target_id, read_frontend_static_root, validate_application_invariants,
    verify_application_activation, verify_application_activation_absent,
};

mod builder;
mod routes;
mod tenant;
#[cfg(test)]
mod tests;

use crate::world::{
    GatewayWorldState, build_tenant_cors_origins, is_tls_blocked_domain, is_valid_gateway_domain,
    normalize_host, sanitize_pingap_key,
};
use builder::ConfigBuilder;
use pingap_config::{
    BasicConf, CertificateConf, LocationConf, PingapConfig, PluginConf, ServerConf,
};
use routes::{compile_application_activation, compile_custom_gateway_route, compile_frontend_site};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::Duration;
use tenant::compile_tenant_project;
use toml::Value as TomlValue;

const UNMATCHED_LOCATION_NAME: &str = "loc_system_unmatched_404";
const UNMATCHED_PLUGIN_NAME: &str = "plug_system_unmatched_404";

pub(super) fn short_sha256(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    let hex_str = hex::encode(h.finalize());
    hex_str[..8].to_owned()
}

pub(super) fn standard_proxy_headers(
    host_header: &str,
    project_ref: &str,
    forwarded_host: &str,
    emit_legacy_x_project_ref: bool,
) -> Vec<String> {
    let mut headers = Vec::with_capacity(if emit_legacy_x_project_ref { 5 } else { 4 });
    headers.push(format!("Host: {host_header}"));
    headers.push(format!("x-supacloud-project-ref: {project_ref}"));
    if emit_legacy_x_project_ref {
        headers.push(format!("X-Project-Ref: {project_ref}"));
    }
    headers.push(format!("X-Forwarded-Host: {forwarded_host}"));
    headers.push("X-Forwarded-Proto: $scheme".to_owned());
    headers
}

/// Legacy Caddy Syntax placeholders that may still be present in persisted
/// custom gateway route headers are normalized to the exact Pingap dynamic
/// header tags (`$host`, `$scheme`). Pingap only substitutes a header value
/// when the whole value is a recognized tag; anything else is forwarded as a
/// literal and rejected by strict upstreams (for example GoTrue's Host check).
pub(super) fn normalize_custom_route_header_value(raw: &str) -> String {
    match raw.trim() {
        "{http.request.host}" => "$host".to_owned(),
        "{http.request.scheme}" => "$scheme".to_owned(),
        "{http.request.remote_addr}" => "$remote_addr".to_owned(),
        _ => raw.to_owned(),
    }
}

pub(super) fn convert_path_pattern(raw: &str) -> String {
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

pub(super) fn custom_route_serves_ordinary_api(paths: &[String]) -> bool {
    paths.iter().any(|pattern| {
        if let Some(idx) = pattern.find('*') {
            let prefix = &pattern[..idx];
            prefix.starts_with("/api/v1/") || "/api/v1/".starts_with(prefix)
        } else {
            pattern == "/api/v1" || pattern.starts_with("/api/v1/")
        }
    })
}

pub(super) fn is_blocked_postrust_rest_custom_path(normalized_path: &str) -> bool {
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
                proxy_set_headers: Some(standard_proxy_headers(
                    "$host",
                    "_management",
                    "$host",
                    world.env.legacy_x_project_ref_enabled,
                )),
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
                proxy_set_headers: Some(standard_proxy_headers(
                    "$host",
                    "_system",
                    "$host",
                    world.env.legacy_x_project_ref_enabled,
                )),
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
                    proxy_set_headers: Some(standard_proxy_headers(
                        "$host",
                        "_global",
                        "$host",
                        world.env.legacy_x_project_ref_enabled,
                    )),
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
        compile_frontend_site(&mut b, site, world.env.legacy_x_project_ref_enabled);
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
