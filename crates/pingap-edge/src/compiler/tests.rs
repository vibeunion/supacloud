//! Compiler unit tests.

use super::*;
use crate::world::{
    ApplicationActivationSpec, ApplicationTargetRouteSpec, CustomGatewayRouteSpec,
    FrontendSiteSpec, GatewayEnvironmentSpec, StreamingRouteSpec, TenantProjectSpec,
};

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
    let compiled =
        compile_world_to_pingap(&minimal_world_with_custom_route(route)).expect("compile world");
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
fn functions_and_storage_preserve_client_host_in_forwarded_host() {
    let world = minimal_world_with_custom_route(CustomGatewayRouteSpec::default());
    let compiled = compile_world_to_pingap(&world).expect("compile world");
    for location in [
        "loc_route_project_demo_functions",
        "loc_route_project_demo_storage",
        "loc_route_project_demo_storage_resumable",
    ] {
        let loc = compiled
            .locations
            .get(location)
            .unwrap_or_else(|| panic!("missing {location}"));
        let headers = loc.proxy_set_headers.as_ref().expect("proxy_set_headers");
        assert!(
            headers
                .iter()
                .any(|header| header == "X-Forwarded-Host: $host"),
            "{location} must preserve client host in X-Forwarded-Host: {headers:?}"
        );
        assert!(
            headers
                .iter()
                .any(|header| header == "Host: demo.api.supacloud.internal"),
            "{location} keeps canonical upstream Host: {headers:?}"
        );
    }
}

#[test]
fn cross_tenant_host_claims_are_rejected_before_compilation() {
    let mut world = minimal_world_with_custom_route(CustomGatewayRouteSpec::default());
    let mut other = world.projects[0].clone();
    other.project_ref = "other".to_owned();
    other.api_hosts = vec![
        "other.api.supacloud.internal".to_owned(),
        "demo.api.supacloud.internal".to_owned(),
    ];
    other.auth_hosts = vec!["auth.other.supacloud.internal".to_owned()];
    world.projects.push(other);

    let err = compile_world_to_pingap(&world)
        .expect_err("a project must not claim another tenant's API hostname");
    assert!(
        err.contains("GATEWAY_HOST_CONFLICT") && err.contains("demo.api.supacloud.internal"),
        "{err}"
    );
}

#[test]
fn wildcard_route_conflicts_with_another_tenant_literal_api_host() {
    let route = CustomGatewayRouteSpec {
        id: "wildcard".to_owned(),
        hosts: vec!["*.example.org".to_owned()],
        paths: vec!["/*".to_owned()],
        upstream_dial: Some("127.0.0.1:4000".to_owned()),
        enabled: true,
        ..Default::default()
    };
    let mut world = minimal_world_with_custom_route(route);
    let mut other = world.projects[0].clone();
    other.project_ref = "other".to_owned();
    other.api_hosts = vec!["api.example.org".to_owned()];
    other.auth_hosts = vec!["auth.other.supacloud.internal".to_owned()];
    other.custom_gateway_routes = Vec::new();
    world.projects.push(other);

    let err = compile_world_to_pingap(&world)
        .expect_err("a wildcard route must not overlap another tenant's API host");
    assert!(
        err.contains("GATEWAY_HOST_CONFLICT") && err.contains("api.example.org"),
        "{err}"
    );
}

#[test]
fn same_project_frontend_may_share_api_host() {
    let mut world = minimal_world_with_custom_route(CustomGatewayRouteSpec::default());
    world.frontends.push(FrontendSiteSpec {
        project_ref: "demo".to_owned(),
        deployment_id: "web".to_owned(),
        hosts: vec!["demo.api.supacloud.internal".to_owned()],
        mode: "static".to_owned(),
        static_root: None,
        proxy_port: None,
        release_id: None,
        https_redirect: false,
        response_headers: BTreeMap::new(),
        cache_rules: Vec::new(),
        cache_mode: "public_versioned".to_owned(),
        cache_ttl_seconds: 0,
        cache_static_assets: false,
    });
    compile_world_to_pingap(&world).expect("same-project frontend and API host may coexist");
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
        target_extra_dials: BTreeMap::new(),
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
        target_extra_dials: BTreeMap::new(),
    };
    world.applications = vec![green.clone()];
    let compiled_green = compile_world_to_pingap(&world).expect("compile green");
    verify_application_activation(&compiled_green, &green).expect("verify green active");
    verify_application_activation_absent(&compiled_green, &blue)
        .expect("blue port must be completely absent after green rotation");
}

#[test]
fn canonical_x_supacloud_project_ref_is_emitted_everywhere_and_legacy_x_project_ref_is_retired() {
    let mut world = minimal_world_with_custom_route(CustomGatewayRouteSpec {
        id: "custom-api".to_owned(),
        hosts: vec!["demo.api.supacloud.internal".to_owned()],
        paths: vec!["/custom/*".to_owned()],
        upstream_dial: Some("127.0.0.1:19001".to_owned()),
        enabled: true,
        ..Default::default()
    });
    world.projects[0].streaming_routes = vec![StreamingRouteSpec {
        id: "custom-host-stream".to_owned(),
        hosts: vec!["stream.demo.supacloud.internal".to_owned()],
        paths: vec!["/v1/chat/completions".to_owned()],
        preserve_host_header: true,
        disable_compression: true,
        ..Default::default()
    }];
    world.applications = vec![ApplicationActivationSpec {
        project_ref: "demo".to_owned(),
        application_id: "web-app".to_owned(),
        environment_id: "prod".to_owned(),
        release_id: "c".repeat(64),
        activation_id: "33333333-3333-4333-8333-333333333333".to_owned(),
        targets: vec![ApplicationTargetRouteSpec {
            target: "web".to_owned(),
            hosts: vec!["app.demo.supacloud.internal".to_owned()],
            port: 24501,
        }],
        target_ports: BTreeMap::new(),
        target_extra_dials: BTreeMap::new(),
    }];

    let compiled = compile_world_to_pingap(&world).expect("compile canonical-only headers");
    let mut upstream_locations_checked = 0usize;
    for (loc_name, loc) in &compiled.locations {
        if loc.upstream.is_some() {
            let hdrs = loc.proxy_set_headers.as_ref().unwrap_or_else(|| {
                panic!("upstream location {loc_name} must set proxy_set_headers to prevent x-supacloud-project-ref spoofing")
            });
            assert!(
                hdrs.iter()
                    .any(|h| h.starts_with("x-supacloud-project-ref: ")),
                "upstream location {loc_name} must stamp canonical x-supacloud-project-ref: {hdrs:?}"
            );
            upstream_locations_checked += 1;
        }
        if let Some(ref hdrs) = loc.proxy_set_headers {
            assert!(
                !hdrs
                    .iter()
                    .any(|h| h.to_ascii_lowercase().starts_with("x-project-ref:")),
                "location {loc_name} must not emit retired legacy X-Project-Ref: {hdrs:?}"
            );
        }
    }
    assert!(
        upstream_locations_checked > 0,
        "expected upstream locations emitting canonical x-supacloud-project-ref headers"
    );
}

#[test]
fn local_auth_and_rest_opaque_keys_route_to_data_gateway_while_user_delete_and_shared_auth_keep_control_bff()
 {
    let mut world = minimal_world_with_custom_route(CustomGatewayRouteSpec::default());
    world.env.rust_data_gateway_enabled = true;
    world.env.rust_data_gateway_internal = "127.0.0.1:9112".to_owned();
    world.env.management_api_internal = "127.0.0.1:9090".to_owned();
    world.projects[0].publishable_key_sha256 = Some("a".repeat(64));
    world.projects[0].previous_publishable_key_sha256 = Some("b".repeat(64));
    world.projects[0].previous_publishable_key_expires_at_ms = Some(1_950_000_000_000);
    world.projects[0].legacy_api_keys_enabled = Some(false);

    let compiled = compile_world_to_pingap(&world).expect("compile data-plane decoupled world");

    let rest_plug = compiled
        .plugins
        .get("plug_compat_proj_demo_rest")
        .expect("rest compat plugin");
    let rest_mgmt_up_name = rest_plug
        .get("management_upstream")
        .and_then(TomlValue::as_str)
        .expect("rest management_upstream");
    let rest_mgmt_up = compiled
        .upstreams
        .get(rest_mgmt_up_name)
        .expect("rest opaque upstream");
    assert_eq!(rest_mgmt_up.addrs, vec!["127.0.0.1:9112".to_owned()]);

    let auth_plug = compiled
        .plugins
        .get("plug_compat_proj_demo_auth")
        .expect("auth compat plugin");
    assert_eq!(
        auth_plug
            .get("publishable_key_sha256")
            .and_then(TomlValue::as_str),
        Some("a".repeat(64).as_str())
    );
    assert_eq!(
        auth_plug
            .get("previous_publishable_key_sha256")
            .and_then(TomlValue::as_str),
        Some("b".repeat(64).as_str())
    );
    assert_eq!(
        auth_plug
            .get("previous_publishable_key_expires_at_ms")
            .and_then(TomlValue::as_integer),
        Some(1_950_000_000_000_i64)
    );
    assert_eq!(
        auth_plug
            .get("reject_legacy_role_jwts")
            .and_then(TomlValue::as_bool),
        Some(true)
    );
    assert_eq!(
        auth_plug
            .get("guard_auth_v1_paths")
            .and_then(TomlValue::as_bool),
        Some(true)
    );

    let auth_opaque_up_name = auth_plug
        .get("opaque_upstream")
        .and_then(TomlValue::as_str)
        .expect("auth opaque_upstream");
    assert_eq!(
        compiled.upstreams.get(auth_opaque_up_name).unwrap().addrs,
        vec!["127.0.0.1:9112".to_owned()]
    );

    let auth_delete_up_name = auth_plug
        .get("management_upstream")
        .and_then(TomlValue::as_str)
        .expect("auth management_upstream for 2-phase delete fence");
    assert_eq!(
        compiled.upstreams.get(auth_delete_up_name).unwrap().addrs,
        vec!["127.0.0.1:9090".to_owned()]
    );

    // Tenant-level `shared_auth_mode = Some(true)` (without global AUTH_RUNTIME_OWNER_REF)
    // must disable direct edge GoTrue bypass and route `/auth/v1` strictly to control-bff (:9090).
    world.projects[0].shared_auth_mode = Some(true);
    world.projects[0].shared_auth_authority_ref = Some("ownerproj12345678901".to_owned());
    let shared_compiled =
        compile_world_to_pingap(&world).expect("compile tenant-level shared auth");
    let shared_auth_plug = shared_compiled
        .plugins
        .get("plug_compat_proj_demo_auth")
        .expect("shared auth compat plugin");
    assert!(shared_auth_plug.get("publishable_key_sha256").is_none());
    assert!(
        shared_auth_plug
            .get("previous_publishable_key_sha256")
            .is_none()
    );
    assert!(shared_auth_plug.get("opaque_upstream").is_none());
    assert!(shared_auth_plug.get("strip_prefix").is_none());
    let shared_loc = shared_compiled
        .locations
        .get("loc_route_project_demo_auth")
        .expect("shared auth location");
    let shared_loc_up = shared_loc
        .upstream
        .as_deref()
        .expect("shared auth upstream");
    assert_eq!(
        shared_compiled.upstreams.get(shared_loc_up).unwrap().addrs,
        vec!["127.0.0.1:9090".to_owned()]
    );
}

#[test]
fn regional_data_gateway_dials_compile_into_ordered_multi_upstream_pool_with_acme_plugin() {
    let mut world = minimal_world_with_custom_route(CustomGatewayRouteSpec::default());
    world.env.rust_data_gateway_enabled = true;
    world.env.rust_data_gateway_internal = "127.0.0.1:9112".to_owned();
    world.env.extra_rust_data_gateway_dials =
        vec!["10.10.0.5:9112".to_owned(), "10.20.0.5:9112".to_owned()];
    world.projects[0].streaming_routes = vec![StreamingRouteSpec {
        id: "ai_gateway".to_owned(),
        hosts: Vec::new(),
        paths: vec!["/ai/v1".to_owned()],
        upstream_dial: None,
        read_timeout_sec: None,
        disable_compression: true,
        cors_origins: None,
        preserve_host_header: false,
        weight: Some(33_500),
    }];

    let compiled = compile_world_to_pingap(&world).expect("compile cluster regional pool");
    let fn_loc = compiled
        .locations
        .get("loc_route_project_demo_functions")
        .expect("functions location");
    let fn_up = compiled
        .upstreams
        .get(fn_loc.upstream.as_deref().unwrap())
        .expect("functions upstream pool");
    assert_eq!(
        fn_up.addrs,
        vec![
            "127.0.0.1:9112".to_owned(),
            "10.10.0.5:9112".to_owned(),
            "10.20.0.5:9112".to_owned(),
        ]
    );

    let ai_loc = compiled
        .locations
        .get("loc_route_project_demo_stream_ai_gateway")
        .expect("ai stream location");
    let ai_up = compiled
        .upstreams
        .get(ai_loc.upstream.as_deref().unwrap())
        .expect("ai stream upstream pool");
    assert_eq!(ai_up.addrs, fn_up.addrs);

    let acme_loc = compiled
        .locations
        .get("loc_route_project_demo_acme")
        .expect("acme location");
    let acme_plugs = acme_loc.plugins.as_deref().unwrap_or(&[]);
    assert!(
        acme_plugs.iter().any(|p| p == "plug_compat_acme_challenge"),
        "ACME challenge location must attach plug_compat_acme_challenge: {acme_plugs:?}"
    );
}

#[test]
fn regional_realtime_and_cluster_ssr_application_dials_compile_multi_upstreams() {
    let mut world = minimal_world_with_custom_route(CustomGatewayRouteSpec {
        id: "ssr-api".to_owned(),
        hosts: vec!["demo.api.supacloud.internal".to_owned()],
        paths: vec!["/ssr/*".to_owned()],
        managed_upstream: Some("application:portal:prod:web".to_owned()),
        enabled: true,
        ..Default::default()
    });
    world.env.extra_realtime_gateway_dials =
        vec!["10.10.0.8:4000".to_owned(), "10.20.0.8:4000".to_owned()];
    world.applications = vec![ApplicationActivationSpec {
        project_ref: "demo".to_owned(),
        application_id: "portal".to_owned(),
        environment_id: "prod".to_owned(),
        release_id: "d".repeat(64),
        activation_id: "44444444-4444-4444-8444-444444444444".to_owned(),
        targets: vec![ApplicationTargetRouteSpec {
            target: "web".to_owned(),
            hosts: vec!["portal.demo.supacloud.internal".to_owned()],
            port: 39100,
        }],
        target_ports: BTreeMap::from([("web".to_owned(), 39100)]),
        target_extra_dials: BTreeMap::from([(
            "web".to_owned(),
            vec!["10.10.0.9:39100".to_owned(), "10.20.0.9:39100".to_owned()],
        )]),
    }];

    let compiled = compile_world_to_pingap(&world).expect("compile wave17 multi-upstreams");
    verify_application_activation(&compiled, &world.applications[0])
        .expect("multi-node SSR application activation invariant must pass");

    for loc_key in [
        "loc_route_project_demo_realtime",
        "loc_route_project_demo_realtime_shapes",
        "loc_route_project_demo_realtime_crdt",
        "loc_route_project_demo_realtime_api",
    ] {
        let loc = compiled.locations.get(loc_key).expect(loc_key);
        let up = compiled
            .upstreams
            .get(loc.upstream.as_deref().expect("rt upstream"))
            .expect("rt upstream conf");
        assert_eq!(
            up.addrs,
            vec![
                "127.0.0.1:9090".to_owned(),
                "10.10.0.8:4000".to_owned(),
                "10.20.0.8:4000".to_owned(),
            ],
            "location {loc_key} must compile ordered regional realtime multi-upstream pool"
        );
    }

    let ssr_loc = compiled
        .locations
        .get("loc_route-custom-gateway-demo-ssr-api")
        .expect("ssr custom location");
    let ssr_up = compiled
        .upstreams
        .get(ssr_loc.upstream.as_deref().expect("ssr upstream"))
        .expect("ssr upstream conf");
    assert_eq!(
        ssr_up.addrs,
        vec![
            "127.0.0.1:39100".to_owned(),
            "10.10.0.9:39100".to_owned(),
            "10.20.0.9:39100".to_owned(),
        ]
    );
}

#[test]
fn ferriskey_tenant_with_zero_gotrue_port_routes_auth_v1_through_rust_data_gateway_without_per_tenant_daemon()
 {
    let mut world = minimal_world_with_custom_route(CustomGatewayRouteSpec::default());
    world.env.rust_data_gateway_enabled = true;
    world.env.rust_data_gateway_internal = "127.0.0.1:9112".to_owned();
    world.projects[0].gotrue_port = 0;

    let compiled =
        compile_world_to_pingap(&world).expect("compile zero-gotrue-port FerrisKey world");
    let auth_loc = compiled
        .locations
        .get("loc_route_project_demo_auth")
        .expect("demo auth location");
    let auth_up_name = auth_loc.upstream.as_deref().expect("demo auth upstream");
    let auth_up = compiled.upstreams.get(auth_up_name).expect("upstream conf");
    assert_eq!(auth_up.addrs, vec!["127.0.0.1:9112".to_owned()]);

    let auth_plug = compiled
        .plugins
        .get("plug_compat_proj_demo_auth")
        .expect("auth compat plugin");
    assert!(
        auth_plug.get("strip_prefix").is_none(),
        "FerrisKey data-gateway routing must preserve /auth/v1 prefix for realm mapping"
    );
}
