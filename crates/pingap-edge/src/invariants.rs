//! Live & durable invariant verifiers for Frontend immutable releases and
//! Application blue-green activations compiled into `pingap_config::PingapConfig`.

use crate::world::{
    ApplicationActivationSpec, GatewayWorldState, is_valid_application_host, normalize_host,
    sanitize_pingap_key,
};
use pingap_config::PingapConfig;
use std::collections::BTreeSet;
use toml::Value as TomlValue;

pub fn application_target_id(app: &ApplicationActivationSpec, target_name: &str) -> String {
    format!(
        "route-application--{}--{}--{}--{}--{}",
        app.project_ref, app.application_id, app.environment_id, app.activation_id, target_name
    )
}

pub fn validate_application_invariants(world: &GatewayWorldState) -> Result<(), String> {
    let mut claimed_non_app_hosts = BTreeSet::new();

    for h in [
        world.env.host_ip.as_str(),
        world.env.base_domain.as_str(),
        &format!("api.{}", world.env.base_domain),
    ] {
        let nh = normalize_host(h);
        if !nh.is_empty() {
            claimed_non_app_hosts.insert(nh);
        }
    }
    if let Some(ref sd) = world.env.studio_domain {
        let nh = normalize_host(sd);
        if !nh.is_empty() {
            claimed_non_app_hosts.insert(nh);
        }
    }
    if world.env.hosted_auth_enabled
        && let Some(ref ah) = world.env.hosted_auth_host
    {
        let nh = normalize_host(ah);
        if !nh.is_empty() {
            claimed_non_app_hosts.insert(nh);
        }
    }

    for p in &world.projects {
        for h in p
            .api_hosts
            .iter()
            .chain(p.auth_hosts.iter())
            .chain(p.studio_hosts.iter())
        {
            let nh = normalize_host(h);
            if !nh.is_empty() {
                claimed_non_app_hosts.insert(nh);
            }
        }
        for cr in &p.custom_gateway_routes {
            if !cr.enabled {
                continue;
            }
            for h in &cr.hosts {
                let nh = normalize_host(h);
                if !nh.is_empty() {
                    claimed_non_app_hosts.insert(nh);
                }
            }
        }
    }

    for cr in &world.global_custom_routes {
        if !cr.enabled {
            continue;
        }
        for h in &cr.hosts {
            let nh = normalize_host(h);
            if !nh.is_empty() {
                claimed_non_app_hosts.insert(nh);
            }
        }
    }

    for f in &world.frontends {
        for h in &f.hosts {
            let nh = normalize_host(h);
            if !nh.is_empty() {
                claimed_non_app_hosts.insert(nh);
            }
        }
    }

    let mut claimed_app_hosts = BTreeSet::new();
    for app in &world.applications {
        let mut app_ports = BTreeSet::new();
        for target in &app.targets {
            if target.port == 0 {
                return Err(format!(
                    "APPLICATION_GATEWAY_PORT_INVALID: {}:{}",
                    app.application_id, target.target
                ));
            }
            if !app_ports.insert(target.port) {
                return Err(format!(
                    "APPLICATION_GATEWAY_PORT_CONFLICT: duplicate port {} in {}",
                    target.port, app.activation_id
                ));
            }
            if target.hosts.is_empty() {
                return Err(format!(
                    "APPLICATION_GATEWAY_HOSTS_REQUIRED: {}:{}",
                    app.application_id, target.target
                ));
            }
            let mut local_hosts = BTreeSet::new();
            for raw_host in &target.hosts {
                if !is_valid_application_host(raw_host) {
                    return Err(format!("APPLICATION_GATEWAY_HOST_INVALID: {raw_host}"));
                }
                let nh = normalize_host(raw_host);
                if !local_hosts.insert(nh.clone()) {
                    return Err(format!("APPLICATION_GATEWAY_HOST_DUPLICATE: {nh}"));
                }
                if claimed_non_app_hosts.contains(&nh) || !claimed_app_hosts.insert(nh.clone()) {
                    return Err(format!("APPLICATION_GATEWAY_HOST_CONFLICT: {nh}"));
                }
            }
        }
    }
    Ok(())
}

pub fn read_frontend_static_root(
    cfg: &PingapConfig,
    project_ref: &str,
    deployment_id: &str,
) -> Result<Option<String>, String> {
    let route_id = format!("route-frontend-{project_ref}-{deployment_id}");
    let loc_key = sanitize_pingap_key(&format!("loc_{route_id}"));
    let Some(loc) = cfg.locations.get(&loc_key) else {
        return Ok(None);
    };
    let mut roots = BTreeSet::new();
    for plug_name in loc.plugins.as_deref().unwrap_or(&[]) {
        if let Some(plug) = cfg.plugins.get(plug_name)
            && plug.get("category").and_then(TomlValue::as_str) == Some("supacloud_static_release")
            && let Some(root) = plug.get("root").and_then(TomlValue::as_str)
        {
            roots.insert(root.to_owned());
        }
    }
    if roots.len() != 1 {
        return Err("Pingap frontend location does not have one canonical static root".to_owned());
    }
    Ok(roots.into_iter().next())
}

pub fn verify_application_activation(
    cfg: &PingapConfig,
    app: &ApplicationActivationSpec,
) -> Result<(), String> {
    let scope_prefix = format!(
        "@id:route-application--{}--{}--{}--",
        app.project_ref, app.application_id, app.environment_id
    );
    let expected_ids: BTreeSet<String> = app
        .targets
        .iter()
        .map(|t| format!("@id:{}", application_target_id(app, &t.target)))
        .collect();

    for loc in cfg.locations.values() {
        if let Some(ref remark) = loc.remark
            && remark.starts_with(&scope_prefix)
            && !expected_ids.contains(remark)
        {
            return Err(format!("APPLICATION_GATEWAY_STALE_TARGET: {remark}"));
        }
    }

    for target in &app.targets {
        let child_id = application_target_id(app, &target.target);
        let loc_key = sanitize_pingap_key(&format!("loc_{child_id}"));
        let loc = cfg
            .locations
            .get(&loc_key)
            .ok_or_else(|| format!("APPLICATION_GATEWAY_TARGET_MISSING: {child_id}"))?;
        let expected_hosts: Vec<String> = target.hosts.iter().map(|h| normalize_host(h)).collect();
        let actual_hosts: Vec<String> = loc
            .host
            .as_deref()
            .unwrap_or("")
            .split(',')
            .map(normalize_host)
            .filter(|s| !s.is_empty())
            .collect();
        if actual_hosts != expected_hosts {
            return Err(format!("APPLICATION_GATEWAY_HOSTS_MISMATCH: {child_id}"));
        }
        let up_name = loc
            .upstream
            .as_deref()
            .ok_or_else(|| format!("APPLICATION_GATEWAY_UPSTREAM_MISSING: {child_id}"))?;
        let up = cfg
            .upstreams
            .get(up_name)
            .ok_or_else(|| format!("APPLICATION_GATEWAY_UPSTREAM_NOT_FOUND: {up_name}"))?;
        let expected_dial = format!("127.0.0.1:{}", target.port);
        if up.addrs != vec![expected_dial] {
            return Err(format!("APPLICATION_GATEWAY_DIAL_MISMATCH: {child_id}"));
        }
        for srv_name in ["supacloud_http", "supacloud_https"] {
            let attached = cfg
                .servers
                .get(srv_name)
                .and_then(|s| s.locations.as_ref())
                .is_some_and(|list| list.contains(&loc_key));
            if !attached {
                return Err(format!(
                    "APPLICATION_GATEWAY_SERVER_ATTACHMENT_MISSING: {srv_name}:{loc_key}"
                ));
            }
        }
    }
    Ok(())
}

pub fn verify_application_activation_absent(
    cfg: &PingapConfig,
    app: &ApplicationActivationSpec,
) -> Result<(), String> {
    let act_prefix = format!(
        "@id:route-application--{}--{}--{}--{}--",
        app.project_ref, app.application_id, app.environment_id, app.activation_id
    );
    let target_hosts: BTreeSet<String> = app
        .targets
        .iter()
        .flat_map(|t| t.hosts.iter().map(|h| normalize_host(h)))
        .filter(|h| !h.is_empty())
        .collect();
    let mut target_dials: BTreeSet<String> = app
        .targets
        .iter()
        .map(|t| format!("127.0.0.1:{}", t.port))
        .collect();
    for &port in app.target_ports.values() {
        if port > 0 {
            target_dials.insert(format!("127.0.0.1:{port}"));
        }
    }

    for loc in cfg.locations.values() {
        if loc
            .remark
            .as_deref()
            .is_some_and(|r| r.starts_with(&act_prefix))
        {
            return Err("APPLICATION_GATEWAY_ROUTE_PRESENT".to_owned());
        }
        let loc_hosts: Vec<String> = loc
            .host
            .as_deref()
            .unwrap_or("")
            .split(',')
            .map(normalize_host)
            .filter(|h| !h.is_empty())
            .collect();
        if loc_hosts.iter().any(|h| target_hosts.contains(h)) {
            return Err("APPLICATION_GATEWAY_HOST_STILL_ROUTED".to_owned());
        }
        if let Some(ref up_name) = loc.upstream
            && let Some(up) = cfg.upstreams.get(up_name)
            && up.addrs.iter().any(|a| target_dials.contains(a))
        {
            return Err("APPLICATION_GATEWAY_PORT_STILL_ROUTED".to_owned());
        }
    }
    Ok(())
}
