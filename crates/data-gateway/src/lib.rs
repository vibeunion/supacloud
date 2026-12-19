pub mod capability;
pub mod gateway;
pub mod locks;
pub mod pgredis;
pub mod server;

#[cfg(test)]
mod tests {
    use crate::gateway::{
        authenticate_credential, enforce_storage_object_quota, is_background_invocation,
        BackgroundQueueItem, BackgroundQueuePort, DataGatewayError, DevSessionRegistry,
        InMemoryBackgroundQueue, RegisterDevSessionInput, SnapshotRegistry, TailTelemetryEvent,
        TelemetryHub,
    };
    use crate::server::DATA_GATEWAY_ROUTES;
    use std::collections::BTreeMap;
    use supacloud_contracts::{
        hash_opaque_api_key, ApiPrincipalRole, DataPlaneSnapshot, OpaqueKeyDigestEntry,
        TenantDataPlaneProjection, TenantServingStatus,
    };
    use supacloud_fs_authority::SnapshotFileStore;
    use tempfile::tempdir;

    #[test]
    fn manifest_routes_cover_every_registered_route() {
        let source = include_str!("server.rs");
        let mut registered = Vec::new();
        for chunk in source.split(".route(").skip(1) {
            let Some(rest) = chunk.trim_start().strip_prefix('"') else {
                continue;
            };
            if let Some(end) = rest.find('"') {
                let raw = &rest[..end];
                if raw.starts_with('/') {
                    let normalized = raw
                        .replace("{ref}", ":ref")
                        .replace("{slug}", ":slug")
                        .replace("{session_id}", ":session_id")
                        .replace("{*rest}", "*rest");
                    registered.push(normalized);
                }
            }
        }
        assert!(!registered.is_empty());
        for path in registered {
            assert!(
                DATA_GATEWAY_ROUTES
                    .iter()
                    .any(|r| r.ends_with(&format!(" {path}"))),
                "missing route {path} in DATA_GATEWAY_ROUTES"
            );
        }
    }

    #[tokio::test]
    async fn opaque_sb_keys_background_pgmq_dev_sessions_and_storage_quota_work_offline() {
        let dir = tempdir().expect("tempdir");
        let snap_store = SnapshotFileStore::new(dir.path());
        let signing_key = b"data-gateway-hmac-secret-2026-key".to_vec();

        let mut bg = BTreeMap::new();
        bg.insert(
            "api".to_owned(),
            vec!["/kick".to_owned(), "/jobs/*".to_owned()],
        );
        let tenant = TenantDataPlaneProjection {
            project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
            status: TenantServingStatus::Active,
            postrust_port: 3101,
            rate_limit_rps: 200,
            storage_max_object_bytes: 1_073_741_824, // 1 GiB SSOT
            opaque_keys: vec![
                OpaqueKeyDigestEntry {
                    key_id: "k1".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_publishable_live_key_1"),
                    role: ApiPrincipalRole::Anon,
                    expires_at_ms: Some(2_000_000),
                },
                OpaqueKeyDigestEntry {
                    key_id: "k2".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_secret_live_key_2"),
                    role: ApiPrincipalRole::ServiceRole,
                    expires_at_ms: None,
                },
            ],
            jwks_public_keys: Vec::new(),
            background_routes: bg,
            active_function_release_id: None,
            active_frontend_release_id: None,
        };

        let mut tenants = BTreeMap::new();
        tenants.insert(tenant.project_ref.clone(), tenant);
        let mut snap = DataPlaneSnapshot::unsigned(1, "2026-12-19T04:00:00.000Z", false, tenants);
        snap_store
            .publish_signed(&mut snap, &signing_key)
            .expect("publish snapshot");

        let registry = SnapshotRegistry::new(
            snap_store,
            signing_key,
            DataPlaneSnapshot::unsigned(0, "2026-12-19T00:00:00.000Z", true, BTreeMap::new()),
        );
        // Before reload, initial snapshot is quiesced -> rejects traffic with MaintenanceQuiesced
        assert!(matches!(
            registry.resolve_active_tenant("vxmnblbzsxzutzrjntyu"),
            Err(DataGatewayError::MaintenanceQuiesced)
        ));

        // Reload signed snapshot from disk -> zero Management API needed!
        assert_eq!(registry.reload_from_disk().unwrap(), 1);
        let live_tenant = registry
            .resolve_active_tenant("vxmnblbzsxzutzrjntyu")
            .expect("active tenant");

        // Constant-time opaque key auth + expiry enforcement
        assert_eq!(
            authenticate_credential(&live_tenant, "sb_publishable_live_key_1", None, 1_500_000)
                .unwrap(),
            ApiPrincipalRole::Anon
        );
        assert!(
            authenticate_credential(&live_tenant, "sb_publishable_live_key_1", None, 2_500_000)
                .is_err(),
            "expired opaque key must fail"
        );
        assert_eq!(
            authenticate_credential(&live_tenant, "sb_secret_live_key_2", None, 9_999_999).unwrap(),
            ApiPrincipalRole::ServiceRole
        );

        // Background route matching & queue admission
        assert!(is_background_invocation(&live_tenant, "api", "/kick"));
        assert!(is_background_invocation(
            &live_tenant,
            "api",
            "/jobs/export"
        ));
        assert!(!is_background_invocation(&live_tenant, "api", "/healthz"));

        let queue = InMemoryBackgroundQueue::default();
        queue
            .enqueue_background_invocation(
                BackgroundQueueItem {
                    task_id: "t-1".to_owned(),
                    project_ref: live_tenant.project_ref.clone(),
                    function_slug: "api".to_owned(),
                    method: "POST".to_owned(),
                    path: "/kick".to_owned(),
                    role: "anon".to_owned(),
                    enqueued_at_ms: 1_500_000,
                },
                r#"{"job":"sync"}"#.to_owned(),
            )
            .await
            .expect("enqueue");
        assert_eq!(queue.len(), 1);

        // 1 GiB Storage quota check (413 PAYLOAD_TOO_LARGE)
        assert!(enforce_storage_object_quota(&live_tenant, Some(1_073_741_824)).is_ok());
        assert!(matches!(
            enforce_storage_object_quota(&live_tenant, Some(1_073_741_825)),
            Err(DataGatewayError::PayloadTooLarge { .. })
        ));

        // SSH-free dev --remote session forbids production and honors TTL
        let dev_reg = DevSessionRegistry::default();
        assert!(dev_reg
            .register(
                "vxmnblbzsxzutzrjntyu",
                RegisterDevSessionInput {
                    environment_id: "production".to_owned(),
                    function_slug: Some("api".to_owned()),
                    upstream_origin: "https://dev-tunnel.example.com".to_owned(),
                    ttl_seconds: Some(300),
                },
                1_000
            )
            .is_err());

        let sess = dev_reg
            .register(
                "vxmnblbzsxzutzrjntyu",
                RegisterDevSessionInput {
                    environment_id: "staging".to_owned(),
                    function_slug: Some("api".to_owned()),
                    upstream_origin: "https://dev-tunnel.example.com".to_owned(),
                    ttl_seconds: Some(60),
                },
                1_000,
            )
            .expect("staging dev session");
        assert!(dev_reg
            .register(
                "vxmnblbzsxzutzrjntyu",
                RegisterDevSessionInput {
                    environment_id: "staging".to_owned(),
                    function_slug: Some("api".to_owned()),
                    upstream_origin: "http://169.254.169.254".to_owned(),
                    ttl_seconds: Some(60),
                },
                1_000,
            )
            .is_err());
        assert!(dev_reg
            .resolve_session("vxmnblbzsxzutzrjntyu", &sess.session_id, "api", 30_000)
            .is_some());
        assert!(dev_reg
            .resolve_session("vxmnblbzsxzutzrjntyu", &sess.session_id, "api", 70_000)
            .is_none());

        // Tail telemetry & Canary SLO counters
        let hub = TelemetryHub::new(32);
        hub.record(
            TailTelemetryEvent {
                request_id: "req-1".to_owned(),
                project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
                function_slug: "api".to_owned(),
                method: "GET".to_owned(),
                path: "/orders".to_owned(),
                status: 502,
                duration_ms: 12,
                background_queued: false,
                dev_session_routed: false,
                timestamp_ms: 1_500_000,
            },
            true,
        );
        let slo = hub.slo_snapshot("vxmnblbzsxzutzrjntyu");
        assert_eq!(slo.total_requests, 1);
        assert_eq!(slo.server_error_5xx, 1);
        assert_eq!(slo.worker_crashes, 1);
    }

    #[tokio::test]
    async fn pgredis_l1_pause_on_disconnect_notify_coherency_and_tenant_config_security_guards_work(
    ) {
        use crate::pgredis::{
            load_tenant_database_config, DatabaseBudget, L1Lookup, PgredisError, TenantL1Cache,
            TenantL1Options, PGREDIS_NAMESPACE,
        };
        use bytes::Bytes;

        let l1 = TenantL1Cache::new(
            TenantL1Options {
                max_entries: 16,
                ttl_ms: 10_000,
                negative_ttl_ms: 5_000,
                max_bytes: 65_536,
                max_entry_bytes: 4_096,
            },
            false,
        );
        l1.put("k1", Bytes::from_static(b"{\"ok\":1}"), None, 1_000, None);
        assert!(matches!(l1.get("k1", 1_500), L1Lookup::Hit(Some(_))));

        // Own instance notification is ignored
        let self_payload = serde_json::json!({
            "v": 1,
            "namespace": PGREDIS_NAMESPACE,
            "senderId": l1.instance_id(),
            "op": "delete",
            "key": "k1",
        })
        .to_string();
        assert!(!l1.handle_notification(&self_payload));
        assert!(matches!(l1.get("k1", 1_500), L1Lookup::Hit(Some(_))));

        // Remote instance notification invalidates key
        let remote_payload = serde_json::json!({
            "v": 1,
            "namespace": PGREDIS_NAMESPACE,
            "senderId": "remote-node-2",
            "op": "delete",
            "key": "k1",
        })
        .to_string();
        assert!(l1.handle_notification(&remote_payload));
        assert!(matches!(l1.get("k1", 1_500), L1Lookup::Miss { .. }));

        // Pause-on-disconnect clears and suppresses L1 until resume()
        l1.put("k2", Bytes::from_static(b"42"), None, 2_000, None);
        l1.pause();
        assert!(l1.stats(2_100).paused);
        assert!(matches!(l1.get("k2", 2_100), L1Lookup::Miss { .. }));
        l1.resume();
        assert!(!l1.stats(2_200).paused);
        assert!(matches!(l1.get("k2", 2_200), L1Lookup::Miss { .. }));

        // Tenant config security guards: role mismatch & symlink rejection
        let dir = tempdir().expect("tempdir");
        std::fs::write(
            dir.path().join("vxmnblbzsxzutzrjntyu_pgredis.env"),
            "PGREDIS_DATABASE_URL=postgresql://postgres:secret@127.0.0.1:5432/supa_vxmnblbzsxzutzrjntyu\n",
        )
        .unwrap();
        assert!(matches!(
            load_tenant_database_config(dir.path(), "vxmnblbzsxzutzrjntyu"),
            Err(PgredisError::Unavailable(_))
        ));

        #[cfg(unix)]
        {
            let target = dir.path().join("real.env");
            std::fs::write(
                &target,
                "PGREDIS_DATABASE_URL=postgresql://role_symref:secret@127.0.0.1:5432/supa_symref\n",
            )
            .unwrap();
            std::os::unix::fs::symlink(&target, dir.path().join("symref_pgredis.env")).unwrap();
            assert!(matches!(
                load_tenant_database_config(dir.path(), "symref"),
                Err(PgredisError::Unavailable(_))
            ));
        }

        // DatabaseBudget concurrency guard
        let budget = DatabaseBudget::new(1);
        let permit = budget.acquire().await.expect("first permit");
        assert_eq!(budget.in_flight(), 1);
        drop(permit);
        assert_eq!(budget.in_flight(), 0);
    }
}
