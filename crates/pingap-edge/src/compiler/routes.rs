//! Custom gateway routes, frontend sites and application activation routes.

use crate::compiler::builder::ConfigBuilder;
use crate::compiler::{
    convert_path_pattern, custom_route_serves_ordinary_api, normalize_custom_route_header_value,
};
use crate::invariants::application_target_id;
use crate::world::{
    ApplicationActivationSpec, CustomGatewayRouteSpec, FrontendSiteSpec, GatewayWorldState,
    ManagedUpstreamTarget, parse_managed_upstream, sanitize_pingap_key,
};
use pingap_config::{LocationConf, PluginConf};
use std::collections::BTreeMap;
use toml::Value as TomlValue;

pub(super) fn compile_custom_gateway_route(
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
    let dials: Vec<String> = match route.managed_upstream.as_deref().map(str::trim) {
        None | Some("") => match route.upstream_dial {
            Some(ref d) => vec![d.clone()],
            None => return,
        },
        Some(raw_managed) => match parse_managed_upstream(raw_managed) {
            Ok(ManagedUpstreamTarget::EdgeFunctions) => {
                vec![world.env.edge_runtime_internal.clone()]
            }
            Ok(ManagedUpstreamTarget::Application {
                application_id,
                environment_id,
                target,
            }) => {
                let resolved_dials = world
                    .applications
                    .iter()
                    .find(|app| {
                        app.project_ref == project_ref
                            && app.application_id == application_id
                            && app.environment_id == environment_id
                    })
                    .map(|app| app.resolve_target_dials(&target))
                    .unwrap_or_default();
                if !resolved_dials.is_empty() {
                    resolved_dials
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
    let up_name = if dials.len() > 1 && !route.upstream_tls && explicit_host.is_none() {
        b.register_multi_upstream(&dials, 300)
    } else {
        b.register_upstream(
            &dials[0],
            route.upstream_tls,
            route.upstream_tls_insecure_skip_verify,
            explicit_host.map(String::as_str),
            300,
        )
    };
    let mut proxy_headers = super::standard_proxy_headers(
        explicit_host.map_or("$host", String::as_str),
        project_ref,
        "$host",
    );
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

pub(super) fn compile_frontend_site(b: &mut ConfigBuilder, site: &FrontendSiteSpec) {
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
                proxy_set_headers: Some(super::standard_proxy_headers(
                    "$host",
                    &site.project_ref,
                    "$host",
                )),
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

pub(super) fn compile_application_activation(
    b: &mut ConfigBuilder,
    app: &ApplicationActivationSpec,
) {
    for target in &app.targets {
        let hosts = b.record_hosts(&target.hosts);
        if hosts.is_empty() {
            continue;
        }
        let dials = app.resolve_target_dials(&target.target);
        if dials.is_empty() {
            continue;
        }
        let child_id = application_target_id(app, &target.target);
        let up_name = b.register_multi_upstream(&dials, 60);
        b.emit_location(
            sanitize_pingap_key(&format!("loc_{child_id}")),
            "both",
            LocationConf {
                host: Some(hosts.join(",")),
                path: Some("/".to_owned()),
                upstream: Some(up_name),
                proxy_set_headers: Some(super::standard_proxy_headers(
                    "$host",
                    &app.project_ref,
                    "$host",
                )),
                enable_reverse_proxy_headers: Some(true),
                weight: Some(55_000),
                remark: Some(format!("@id:{child_id}")),
                ..Default::default()
            },
        );
    }
}
