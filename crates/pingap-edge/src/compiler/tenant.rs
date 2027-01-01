//! Tenant project route compilation.

use crate::compiler::builder::ConfigBuilder;
use crate::compiler::routes::compile_custom_gateway_route;
use crate::compiler::{is_blocked_postrust_rest_custom_path, short_sha256};
use crate::world::{
    GatewayWorldState, RateLimitWindowSpec, TenantProjectSpec, build_tenant_cors_origins,
    sanitize_pingap_key,
};
use pingap_config::{LocationConf, PluginConf};
use std::collections::BTreeSet;
use toml::Value as TomlValue;

pub(super) fn compile_tenant_project(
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
        .is_some_and(|owner| owner == ref_id)
        || world.projects.iter().any(|p| {
            p.shared_auth_authority_ref
                .as_deref()
                .is_some_and(|owner| owner == ref_id)
        });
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

    let std_headers = super::standard_proxy_headers("$host", ref_id, "$host");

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
    let use_rust_dg = proj
        .rust_data_gateway_enabled
        .unwrap_or(world.env.rust_data_gateway_enabled);
    let mut rust_dg_dials = vec![world.env.rust_data_gateway_internal.clone()];
    for extra_dg in &world.env.extra_rust_data_gateway_dials {
        let trimmed = extra_dg.trim();
        if !trimmed.is_empty() && !rust_dg_dials.iter().any(|d| d == trimmed) {
            rust_dg_dials.push(trimmed.to_owned());
        }
    }
    let opaque_data_upstream = if use_rust_dg {
        b.register_multi_upstream(&rust_dg_dials, world.env.rest_proxy_timeout_sec)
    } else {
        mgmt_upstream.to_owned()
    };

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
        TomlValue::String(opaque_data_upstream.clone()),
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
        TomlValue::String(opaque_data_upstream.clone()),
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
    let effective_shared_owner_ref: Option<&str> = if proj.shared_auth_mode == Some(false) {
        None
    } else {
        proj.shared_auth_authority_ref
            .as_deref()
            .filter(|owner| !owner.is_empty() && *owner != ref_id)
            .or_else(|| {
                world
                    .env
                    .auth_runtime_owner_ref
                    .as_deref()
                    .filter(|owner| !owner.is_empty() && *owner != ref_id)
            })
    };
    let effective_owner_gotrue_port: Option<u16> = effective_shared_owner_ref
        .and_then(|owner| {
            world
                .projects
                .iter()
                .find(|p| p.project_ref == owner)
                .map(|p| p.gotrue_port)
        })
        .or_else(|| {
            if effective_shared_owner_ref == world.env.auth_runtime_owner_ref.as_deref() {
                owner_gotrue_port
            } else {
                None
            }
        });
    let shared_auth_proxy = proj.shared_auth_mode == Some(true)
        || (effective_shared_owner_ref.is_some() && effective_owner_gotrue_port.is_some());

    let ferriskey_gateway_auth =
        !shared_auth_proxy && proj.external_auth.is_none() && proj.gotrue_port == 0;
    let (direct_auth_up, auth_up, auth_headers, well_known_headers, has_ext_auth) =
        if ferriskey_gateway_auth {
            (
                opaque_data_upstream.clone(),
                opaque_data_upstream.clone(),
                std_headers.clone(),
                std_headers.clone(),
                false,
            )
        } else if shared_auth_proxy {
            let owner_ref = effective_shared_owner_ref.unwrap_or(ref_id);
            let direct = if let Some(owner_port) = effective_owner_gotrue_port {
                b.register_upstream(
                    &format!("{}:{owner_port}", world.env.host_ip),
                    false,
                    false,
                    None,
                    300,
                )
            } else {
                mgmt_upstream.to_owned()
            };
            let wk_hdrs = super::standard_proxy_headers("$host", owner_ref, "$host");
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
            let hdrs = super::standard_proxy_headers(host_hdr, ref_id, host_hdr);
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
    if !shared_auth_proxy && !ferriskey_gateway_auth {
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
    if !has_ext_auth {
        auth_compat.insert("guard_auth_v1_paths".to_owned(), TomlValue::Boolean(true));
    }
    if !shared_auth_proxy && !has_ext_auth {
        auth_compat.insert(
            "opaque_upstream".to_owned(),
            TomlValue::String(opaque_data_upstream.clone()),
        );
        if let Some(ref pub_sha) = proj.publishable_key_sha256
            && !pub_sha.is_empty()
        {
            auth_compat.insert(
                "publishable_key_sha256".to_owned(),
                TomlValue::String(pub_sha.clone()),
            );
            if let (Some(prev_sha), Some(prev_exp)) = (
                proj.previous_publishable_key_sha256.as_ref(),
                proj.previous_publishable_key_expires_at_ms,
            ) && !prev_sha.is_empty()
                && prev_exp > 0
                && let Ok(exp_i64) = i64::try_from(prev_exp)
            {
                auth_compat.insert(
                    "previous_publishable_key_sha256".to_owned(),
                    TomlValue::String(prev_sha.clone()),
                );
                auth_compat.insert(
                    "previous_publishable_key_expires_at_ms".to_owned(),
                    TomlValue::Integer(exp_i64),
                );
            }
        }
        if proj.legacy_api_keys_enabled == Some(false) {
            auth_compat.insert(
                "reject_legacy_role_jwts".to_owned(),
                TomlValue::Boolean(true),
            );
        }
    }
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
    let canonical_api_host = format!("{ref_id}.api.{}", world.env.base_domain);
    let fn_headers = super::standard_proxy_headers(&canonical_api_host, ref_id, "$host");
    let fn_primary = if use_rust_dg {
        b.register_multi_upstream(&rust_dg_dials, 500)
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
            let timeout_sec = sroute
                .read_timeout_sec
                .unwrap_or(world.env.streaming_proxy_timeout_sec);
            let stream_up = match sroute
                .upstream_dial
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                Some(explicit_dial) => {
                    b.register_upstream(explicit_dial, false, false, None, timeout_sec)
                }
                None => b.register_multi_upstream(&rust_dg_dials, timeout_sec),
            };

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
                super::standard_proxy_headers("$host", ref_id, "$host")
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
    let storage_headers = super::standard_proxy_headers(&canonical_api_host, ref_id, "$host");
    let storage_resumable_up = if use_rust_dg {
        b.register_multi_upstream(&rust_dg_dials, 900)
    } else {
        b.register_upstream(&mgmt_dial_for(world), false, false, None, 900)
    };
    let storage_primary_up = if use_rust_dg {
        b.register_multi_upstream(&rust_dg_dials, 500)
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

    // Realtime API & WebSocket (region-ordered multi-upstream pool when cluster peers exist)
    let mut rt_dials = vec![mgmt_dial_for(world)];
    for extra_rt in &world.env.extra_realtime_gateway_dials {
        let trimmed = extra_rt.trim();
        if !trimmed.is_empty() && !rt_dials.iter().any(|d| d == trimmed) {
            rt_dials.push(trimmed.to_owned());
        }
    }
    let rt_ws_up = b.register_multi_upstream(&rt_dials, 86_400);
    let rt_api_up = if world.env.extra_realtime_gateway_dials.is_empty() {
        mgmt_upstream.to_owned()
    } else {
        b.register_multi_upstream(&rt_dials, world.env.rest_proxy_timeout_sec)
    };
    let mut rt_plugs = vec![tenant_cors_plug.clone()];
    rt_plugs.extend(tenant_rl_plugs.clone());
    b.emit_location(
        sanitize_pingap_key(&format!("loc_route_project_{ref_id}_realtime_api")),
        "both",
        LocationConf {
            host: Some(api_hosts.join(",")),
            path: Some("/realtime/v1/api".to_owned()),
            upstream: Some(rt_api_up.clone()),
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
    let acme_plug_name = "plug_compat_acme_challenge".to_owned();
    if !b.plugins.contains_key(&acme_plug_name) {
        let mut acme_compat = PluginConf::new();
        acme_compat.insert(
            "category".to_owned(),
            TomlValue::String("supacloud_compat".to_owned()),
        );
        acme_compat.insert("serve_acme_challenge".to_owned(), TomlValue::Boolean(true));
        b.plugins.insert(acme_plug_name.clone(), acme_compat);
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
            plugins: Some(vec![tenant_cors_plug.clone(), acme_plug_name]),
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
                (rt_api_up.clone(), None, std_headers.clone(), None)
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
