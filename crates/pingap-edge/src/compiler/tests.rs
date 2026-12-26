//! Compiler unit tests.

use super::*;
use crate::world::{
    ApplicationActivationSpec, CustomGatewayRouteSpec, GatewayEnvironmentSpec, StreamingRouteSpec,
    TenantProjectSpec,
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

#[test]
fn canonical_x_supacloud_project_ref_is_emitted_everywhere_and_legacy_header_honors_toggle() {
    let mut world = minimal_world_with_custom_route(CustomGatewayRouteSpec {
        id: "custom-api".to_owned(),
        hosts: vec!["demo.api.supacloud.internal".to_owned()],
        paths: vec!["/custom/*".to_owned()],
        upstream_dial: Some("127.0.0.1:19001".to_owned()),
        enabled: true,
        ..Default::default()
    });
    let compiled_dual = compile_world_to_pingap(&world).expect("compile dual headers");
    for (loc_name, loc) in &compiled_dual.locations {
        let Some(ref hdrs) = loc.proxy_set_headers else {
            continue;
        };
        if hdrs
            .iter()
            .any(|h| h.to_ascii_lowercase().starts_with("x-project-ref:"))
        {
            assert!(
                hdrs.iter()
                    .any(|h| h.starts_with("x-supacloud-project-ref: ")),
                "location {loc_name} emitted legacy X-Project-Ref without canonical x-supacloud-project-ref: {hdrs:?}"
            );
        }
    }

    world.env.legacy_x_project_ref_enabled = false;
    let compiled_canonical_only =
        compile_world_to_pingap(&world).expect("compile canonical-only headers");
    let mut saw_canonical = false;
    for (loc_name, loc) in &compiled_canonical_only.locations {
        let Some(ref hdrs) = loc.proxy_set_headers else {
            continue;
        };
        if hdrs
            .iter()
            .any(|h| h.starts_with("x-supacloud-project-ref: "))
        {
            saw_canonical = true;
        }
        assert!(
            !hdrs
                .iter()
                .any(|h| h.to_ascii_lowercase().starts_with("x-project-ref:")),
            "location {loc_name} still emitted legacy X-Project-Ref when legacy_x_project_ref_enabled=false: {hdrs:?}"
        );
    }
    assert!(
        saw_canonical,
        "expected canonical x-supacloud-project-ref headers"
    );
}
