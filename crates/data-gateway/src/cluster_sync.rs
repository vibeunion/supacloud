//! Data-Gateway Zero-Middleware Cluster Runtime Coordinator.
//!
//! Connects a stateless `supacloud-data-gateway` replica to:
//! 1. [`PeerMeshNode`] for sub-millisecond `pgredis` `moka` L1 cache invalidations
//!    (`MeshChannel::PgredisInvalidate`) without requiring per-tenant primary `LISTEN`
//!    connections on read-replica nodes.
//! 2. [`LocalCasMaterializer`] for automatic signed `DataPlaneSnapshot` pulls
//!    (`MeshChannel::SnapshotGeneration` / `MeshChannel::GatewayReload`) from PG19
//!    read replicas (with primary fallback on replication lag) + hot `ArcSwap` reload.

use crate::gateway::SnapshotRegistry;
use crate::pgredis::TenantCacheRegistry;
use serde_json::Value;
use std::sync::Arc;
use supacloud_runtime_core::cluster_cas::{LocalCasMaterializer, SNAPSHOT_POINTER_KEY};
use supacloud_runtime_core::cluster_mesh::{MeshChannel, PeerMeshNode};

pub struct DataGatewayClusterHandle {
    pub mesh: Arc<PeerMeshNode>,
    pub cas: Option<Arc<LocalCasMaterializer>>,
    pub ai_gossip: Option<Arc<supacloud_ai_gateway::AiGatewayClusterGossip>>,
}

impl DataGatewayClusterHandle {
    pub fn attach(
        snapshots: Arc<SnapshotRegistry>,
        pgredis: Arc<TenantCacheRegistry>,
        mesh: Arc<PeerMeshNode>,
        cas: Option<Arc<LocalCasMaterializer>>,
    ) -> Arc<Self> {
        Self::attach_with_ai_engine(snapshots, pgredis, None, mesh, cas)
    }

    pub fn attach_with_ai_engine(
        snapshots: Arc<SnapshotRegistry>,
        pgredis: Arc<TenantCacheRegistry>,
        ai_engine: Option<Arc<crate::ai_gateway::AiGatewayEngine>>,
        mesh: Arc<PeerMeshNode>,
        cas: Option<Arc<LocalCasMaterializer>>,
    ) -> Arc<Self> {
        pgredis.attach_cluster_mesh(Arc::clone(&mesh));
        snapshots.causal_lsn().attach_cluster_mesh(&mesh);
        if mesh.region().is_some() {
            snapshots.set_local_region(mesh.region());
        }
        let ai_gossip = ai_engine.map(|engine| engine.attach_cluster_mesh(Arc::clone(&mesh)));

        let cas_for_rx = cas.clone();
        let snaps_for_rx = Arc::clone(&snapshots);
        mesh.on_receive(move |env| {
            if !matches!(
                env.channel,
                MeshChannel::SnapshotGeneration | MeshChannel::GatewayReload
            ) {
                return;
            }
            let min_expected_gen = serde_json::from_slice::<Value>(&env.payload)
                .ok()
                .and_then(|v| v.get("generation").and_then(Value::as_u64));
            let snaps = Arc::clone(&snaps_for_rx);
            let cas_opt = cas_for_rx.clone();
            if let Ok(rt) = tokio::runtime::Handle::try_current() {
                rt.spawn(async move {
                    if let Some(ref materializer) = cas_opt {
                        let target_path = snaps.snapshot_path();
                        if let Err(err) = materializer
                            .materialize_pointer_to_path(
                                SNAPSHOT_POINTER_KEY,
                                &target_path,
                                min_expected_gen,
                            )
                            .await
                        {
                            tracing::warn!(
                                error = %err,
                                "failed to materialize cluster DataPlaneSnapshot from CAS"
                            );
                            return;
                        }
                    }
                    match snaps.reload_from_disk() {
                        Ok(gen) => {
                            tracing::info!(
                                generation = gen,
                                "reloaded signed DataPlaneSnapshot via cluster mesh wakeup"
                            );
                        }
                        Err(err) => {
                            tracing::warn!(
                                error = %err,
                                "cluster mesh DataPlaneSnapshot reload skipped"
                            );
                        }
                    }
                });
            }
        });

        Arc::new(Self {
            mesh,
            cas,
            ai_gossip,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_gateway::AiGatewayEngine;
    use crate::frontend_plane::FrontendReleaseServer;
    use crate::gateway::{
        BackgroundQueueItem, BackgroundQueuePort, DataGatewayError, DevSessionRegistry,
        TelemetryHub,
    };
    use crate::locks::{DistributedLockPort, InMemoryLockStore};
    use crate::pgredis::{
        CustomBackendFactory, InMemoryTenantBackend, PgredisConfig, SharedMemKvStore,
        TenantBackendPort, TenantL1Options,
    };
    use crate::server::DataGatewayState;
    use crate::storage_compat::{tus_create, tus_head, tus_patch, StorageCompatState};
    use crate::tus_cluster_store::InMemoryClusterTusStore;
    use axum::body::Body;
    use axum::extract::{Path, State};
    use axum::http::{HeaderMap, HeaderValue, StatusCode};
    use base64::Engine;
    use bytes::Bytes;
    use serde_json::json;
    use std::collections::BTreeMap;
    use std::time::Duration;
    use supacloud_contracts::{
        hash_opaque_api_key, ApiPrincipalRole, DataPlaneSnapshot, OpaqueKeyDigestEntry,
        TenantDataPlaneProjection, TenantServingStatus,
    };
    use supacloud_fs_authority::SnapshotFileStore;
    use supacloud_runtime_core::cluster_cas::{CasArtifactKind, InMemoryClusterCasStore};
    use supacloud_runtime_core::jwt::UnifiedJwtVerifier;
    use supacloud_runtime_core::rate_limit::TenantGcraRateLimiter;
    use tempfile::TempDir;

    struct NoopQueue;
    impl BackgroundQueuePort for NoopQueue {
        fn enqueue_background_invocation(
            &self,
            item: BackgroundQueueItem,
            _payload: String,
        ) -> crate::gateway::BoxFuture<'_, Result<String, DataGatewayError>> {
            Box::pin(async move { Ok(item.task_id) })
        }
    }

    fn build_test_pgredis_cfg(tenants_dir: std::path::PathBuf) -> PgredisConfig {
        std::fs::create_dir_all(&tenants_dir).unwrap();
        std::fs::write(
            tenants_dir.join("vxmnblbzsxzutzrjntyu_pgredis.env"),
            "PGREDIS_DATABASE_URL=postgresql://role_vxmnblbzsxzutzrjntyu:pass@127.0.0.1:5432/supa_vxmnblbzsxzutzrjntyu\n",
        )
        .unwrap();
        PgredisConfig {
            tenants_dir,
            signing_secret: "pgredis-cluster-test-secret-32-chars!".to_owned(),
            admin_token: "pgredis-cluster-test-secret-32-chars!".to_owned(),
            capability_max_ttl_ms: 600_000,
            max_value_bytes: 1_048_576,
            max_ttl_ms: 86_400_000,
            max_keys_per_request: 100,
            max_tenants: 64,
            connections_per_tenant: 2,
            tenant_idle_ms: 300_000,
            cross_instance_invalidation: false,
            max_total_connections: Some(16),
            l1: TenantL1Options {
                max_entries: 1_000,
                ttl_ms: 60_000,
                negative_ttl_ms: 5_000,
                max_bytes: 8 * 1024 * 1024,
                max_entry_bytes: 256 * 1024,
            },
        }
    }

    #[tokio::test]
    async fn multi_node_pgredis_l1_invalidation_relays_over_peer_mesh_without_pg_listen_notify() {
        let tmp = TempDir::new().unwrap();
        let shared_l2 = SharedMemKvStore::default();

        let shared_a = shared_l2.clone();
        let factory_a: CustomBackendFactory = Arc::new(move |_ref, _cfg, l1_opts| {
            let backend: Arc<dyn TenantBackendPort> =
                InMemoryTenantBackend::with_shared_store(l1_opts.clone(), shared_a.clone());
            Ok(backend)
        });
        let shared_b = shared_l2.clone();
        let factory_b: CustomBackendFactory = Arc::new(move |_ref, _cfg, l1_opts| {
            let backend: Arc<dyn TenantBackendPort> =
                InMemoryTenantBackend::with_shared_store(l1_opts.clone(), shared_b.clone());
            Ok(backend)
        });

        let reg_a = Arc::new(TenantCacheRegistry::new(
            build_test_pgredis_cfg(tmp.path().join("tenants-a")),
            Some(factory_a),
        ));
        let reg_b = Arc::new(TenantCacheRegistry::new(
            build_test_pgredis_cfg(tmp.path().join("tenants-b")),
            Some(factory_b),
        ));

        let secret = b"dg-cluster-mesh-secret-key-32b!!";
        let mesh_a = PeerMeshNode::new("dg-a", "data-gateway", "10.0.0.11:9460", secret);
        let mesh_b = PeerMeshNode::new("dg-b", "data-gateway", "10.0.0.12:9460", secret);
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_b);
        reg_a.attach_cluster_mesh(mesh_a);
        reg_b.attach_cluster_mesh(mesh_b);

        let lease_a = reg_a.acquire("vxmnblbzsxzutzrjntyu").await.unwrap();
        let lease_b = reg_b.acquire("vxmnblbzsxzutzrjntyu").await.unwrap();

        // 1. Node A sets v1 -> Node B warms its local L1 cache
        lease_a
            .kv_set("profile:u1", Bytes::from_static(b"{\"v\":1}"), Some(60_000))
            .await
            .unwrap();
        assert_eq!(
            lease_b.kv_get("profile:u1").await.unwrap(),
            Some(Bytes::from_static(b"{\"v\":1}"))
        );
        // Second read on Node B hits L1 directly
        assert_eq!(
            lease_b.kv_get("profile:u1").await.unwrap(),
            Some(Bytes::from_static(b"{\"v\":1}"))
        );
        assert!(lease_b.l1_stats().hits >= 1);

        // 2. Node A mutates key to v2 -> MeshChannel::PgredisInvalidate evicts Node B's L1 entry
        lease_a
            .kv_set("profile:u1", Bytes::from_static(b"{\"v\":2}"), Some(60_000))
            .await
            .unwrap();

        let mut observed_v2 = false;
        for _ in 0..40 {
            if lease_b.kv_get("profile:u1").await.unwrap() == Some(Bytes::from_static(b"{\"v\":2}"))
            {
                observed_v2 = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(
            observed_v2,
            "Node B must observe v2 immediately after Mesh L1 invalidation"
        );

        // 3. Node A deletes key -> Node B immediately observes None
        assert!(lease_a.kv_delete("profile:u1").await.unwrap());
        let mut observed_deleted = false;
        for _ in 0..40 {
            if lease_b.kv_get("profile:u1").await.unwrap().is_none() {
                observed_deleted = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(observed_deleted, "Node B L1 must evict deleted key");
    }

    #[tokio::test]
    async fn multi_node_snapshot_cas_publish_survives_replica_lag_and_hot_reloads_remote_gateway() {
        let ctrl_dir = TempDir::new().unwrap();
        let gw_dir = TempDir::new().unwrap();
        let signing_key = b"snapshot-cluster-hmac-key-32byte".to_vec();

        // Remote gateway starts empty at generation 0
        let gw_store = SnapshotFileStore::new(gw_dir.path());
        let gw_snapshots = Arc::new(SnapshotRegistry::new(
            gw_store,
            signing_key.clone(),
            DataPlaneSnapshot::unsigned(0, "2026-12-30T00:00:00Z", false, BTreeMap::new()),
        ));
        let gw_pgredis = Arc::new(TenantCacheRegistry::in_memory_for_test(
            build_test_pgredis_cfg(gw_dir.path().join("pgredis")),
        ));

        let cas_store = Arc::new(InMemoryClusterCasStore::new());
        cas_store.set_simulate_replica_lag(true);
        let ctrl_cas = LocalCasMaterializer::new(cas_store.clone());
        let gw_cas = LocalCasMaterializer::new(cas_store.clone());

        let mesh_secret = b"snapshot-mesh-secret-key-32bytes";
        let ctrl_mesh = PeerMeshNode::new("ctrl-1", "control-bff", "10.0.0.1:9470", mesh_secret);
        let gw_mesh = PeerMeshNode::new("dg-1", "data-gateway", "10.0.0.2:9470", mesh_secret);
        PeerMeshNode::connect_duplex_pair(&ctrl_mesh, &gw_mesh);

        let _handle = DataGatewayClusterHandle::attach(
            Arc::clone(&gw_snapshots),
            gw_pgredis,
            gw_mesh,
            Some(gw_cas),
        );
        assert!(gw_snapshots
            .resolve_active_tenant("vxmnblbzsxzutzrjntyu")
            .is_err());

        // Control plane signs generation 2 snapshot and publishes to CAS + Mesh
        let mut tenants = BTreeMap::new();
        tenants.insert(
            "vxmnblbzsxzutzrjntyu".to_owned(),
            TenantDataPlaneProjection {
                project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
                status: TenantServingStatus::Active,
                postrust_port: 3101,
                rate_limit_rps: 500,
                storage_max_object_bytes: 1_073_741_824,
                opaque_keys: vec![OpaqueKeyDigestEntry {
                    key_id: "k1".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_publishable_cluster_v2"),
                    role: ApiPrincipalRole::Anon,
                    expires_at_ms: None,
                }],
                jwks_public_keys: Vec::new(),
                background_routes: BTreeMap::new(),
                active_function_release_id: None,
                active_frontend_release_id: None,
                ai_gateway_config: None,
                api_hosts: Vec::new(),
            },
        );
        let mut next_snap = DataPlaneSnapshot::unsigned(2, "2026-12-30T01:00:00Z", false, tenants);
        let ctrl_snap_store = SnapshotFileStore::new(ctrl_dir.path());
        let signed_path = ctrl_snap_store
            .publish_signed(&mut next_snap, &signing_key)
            .unwrap();
        let signed_bytes = Bytes::from(std::fs::read(&signed_path).unwrap());

        let (_, notified) = ctrl_cas
            .publish_and_broadcast(
                CasArtifactKind::DataPlaneSnapshot,
                None,
                SNAPSHOT_POINTER_KEY,
                2,
                signed_bytes,
                json!({ "source": "control-bff" }),
                Some(&ctrl_mesh),
            )
            .await
            .unwrap();
        assert_eq!(notified, 1);

        for _ in 0..50 {
            if gw_snapshots.current().generation == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(gw_snapshots.current().generation, 2);
        let active = gw_snapshots
            .resolve_active_tenant("vxmnblbzsxzutzrjntyu")
            .expect("remote gateway must serve newly activated tenant");
        assert_eq!(active.rate_limit_rps, 500);
    }

    fn build_stateless_gateway_node(
        node_dir: &TempDir,
        shared_storage_mount: std::path::PathBuf,
        cluster_tus: Arc<InMemoryClusterTusStore>,
    ) -> Arc<DataGatewayState> {
        let key = b"tus-cluster-snapshot-key-32bytes".to_vec();
        let mut tenants = BTreeMap::new();
        tenants.insert(
            "vxmnblbzsxzutzrjntyu".to_owned(),
            TenantDataPlaneProjection {
                project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
                status: TenantServingStatus::Active,
                postrust_port: 3101,
                rate_limit_rps: 200,
                storage_max_object_bytes: 10 * 1024 * 1024,
                opaque_keys: vec![OpaqueKeyDigestEntry {
                    key_id: "k_admin".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_secret_tus_cluster_admin"),
                    role: ApiPrincipalRole::ServiceRole,
                    expires_at_ms: None,
                }],
                jwks_public_keys: Vec::new(),
                background_routes: BTreeMap::new(),
                active_function_release_id: None,
                active_frontend_release_id: None,
                ai_gateway_config: None,
                api_hosts: Vec::new(),
            },
        );
        let mut snap = DataPlaneSnapshot::unsigned(1, "2026-12-30T00:00:00Z", false, tenants);
        let store = SnapshotFileStore::new(node_dir.path());
        store.publish_signed(&mut snap, &key).unwrap();

        let mut compat = StorageCompatState::new(
            b"tus-signing-secret-32-bytes-ok!!".to_vec(),
            10 * 1024 * 1024,
        );
        compat.tus_spool_dir = node_dir.path().join("isolated-local-tus-spool");
        compat.set_cluster_tus_store(cluster_tus);

        let pgredis = Arc::new(TenantCacheRegistry::in_memory_for_test(
            build_test_pgredis_cfg(node_dir.path().join("pgredis")),
        ));
        let locks: Arc<dyn DistributedLockPort> = Arc::new(InMemoryLockStore::default());
        let ai_engine = Arc::new(AiGatewayEngine::default());
        let ai_gateway = Arc::clone(&ai_engine.registry);
        let closed = format!("{}://127.0.0.1:9", "http");

        Arc::new(DataGatewayState {
            snapshots: Arc::new(
                SnapshotRegistry::new(store, key, snap)
                    .with_tenants_dir(node_dir.path().to_owned()),
            ),
            queue: Arc::new(NoopQueue),
            telemetry: Arc::new(TelemetryHub::new(32)),
            dev_sessions: Arc::new(DevSessionRegistry::default()),
            pgredis,
            locks,
            rate_limiter: Arc::new(TenantGcraRateLimiter::new()),
            jwt_verifier: Arc::new(UnifiedJwtVerifier::default()),
            ai_gateway,
            ai_engine,
            frontend_plane: Arc::new(FrontendReleaseServer::new(node_dir.path().join("web"))),
            worker_supervisor_url: closed.clone(),
            storage_upstream_url: String::new(),
            storage_cfg: crate::storage_plane::StorageDataPlaneConfig {
                storage_type: "file".to_owned(),
                mount_point: shared_storage_mount,
                s3_endpoint: closed.clone(),
                s3_bucket: None,
                s3_prefix: None,
                compat_bind_port: None,
                compat_bind_host: "127.0.0.1".to_owned(),
                allow_dbless_test_mode: true,
            },
            auth_upstream_url: closed.clone(),
            auth_broker_url: String::new(),
            auth_admin: crate::auth_admin::AuthAdmin::new(node_dir.path().to_owned()),
            rest_upstream_url: closed.clone(),
            realtime_upstream_url: closed.clone(),
            graphql_upstream_url: closed,
            storage_compat: Arc::new(compat),
            control_db: None,
            jwt_secret_fallback: None,
            internal_token: Some("internal-tok".to_owned()),
            platform_capability_secret: Some("cap-tok".to_owned()),
            function_auth: crate::function_auth::FunctionAuthPolicy::new(
                node_dir.path().join("functions"),
            ),
            http: reqwest::Client::new(),
            worker_supervisor_http: None,
        })
    }

    #[tokio::test]
    async fn multi_node_distributed_tus_resumes_and_finalizes_across_stateless_gateways() {
        let storage_root = TempDir::new().unwrap();
        let node_a_dir = TempDir::new().unwrap();
        let node_b_dir = TempDir::new().unwrap();
        let cluster_tus = InMemoryClusterTusStore::new();

        let state_a = build_stateless_gateway_node(
            &node_a_dir,
            storage_root.path().to_path_buf(),
            cluster_tus.clone(),
        );
        let state_b = build_stateless_gateway_node(
            &node_b_dir,
            storage_root.path().to_path_buf(),
            cluster_tus.clone(),
        );

        let b64 = |s: &str| base64::engine::general_purpose::STANDARD.encode(s.as_bytes());
        let meta_hdr = format!(
            "bucketName {},objectName {},contentType {}",
            b64("docs"),
            b64("wave9/distributed.txt"),
            b64("text/plain")
        );

        let mut base_headers = HeaderMap::new();
        base_headers.insert(
            "x-supacloud-project-ref",
            HeaderValue::from_static("vxmnblbzsxzutzrjntyu"),
        );
        base_headers.insert(
            "apikey",
            HeaderValue::from_static("sb_secret_tus_cluster_admin"),
        );
        base_headers.insert("tus-resumable", HeaderValue::from_static("1.0.0"));
        base_headers.insert("x-upsert", HeaderValue::from_static("true"));

        // 1. TUS CREATE on Node A (11 bytes total: "hello world")
        let mut create_headers = base_headers.clone();
        create_headers.insert("upload-length", HeaderValue::from_static("11"));
        create_headers.insert("upload-metadata", HeaderValue::from_str(&meta_hdr).unwrap());
        let create_resp = tus_create(State(state_a.clone()), create_headers).await;
        assert_eq!(create_resp.status(), StatusCode::CREATED);
        let location = create_resp
            .headers()
            .get("Location")
            .unwrap()
            .to_str()
            .unwrap()
            .to_owned();
        let upload_id = location
            .rsplit('/')
            .next()
            .expect("upload_id in Location")
            .to_owned();

        // 2. TUS HEAD on Node B (which has zero local files in node_b_dir!)
        let head_b = tus_head(
            State(state_b.clone()),
            Path(upload_id.clone()),
            base_headers.clone(),
        )
        .await;
        assert_eq!(head_b.status(), StatusCode::OK);
        assert_eq!(head_b.headers().get("Upload-Offset").unwrap(), "0");
        assert_eq!(head_b.headers().get("Upload-Length").unwrap(), "11");

        // 3. TUS PATCH Chunk 1 ("hello ", 6 bytes) lands on Node B
        let mut patch1_headers = base_headers.clone();
        patch1_headers.insert("upload-offset", HeaderValue::from_static("0"));
        patch1_headers.insert(
            "content-type",
            HeaderValue::from_static("application/offset+octet-stream"),
        );
        let patch1_resp = tus_patch(
            State(state_b.clone()),
            Path(upload_id.clone()),
            patch1_headers,
            Body::from("hello "),
        )
        .await;
        assert_eq!(patch1_resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(patch1_resp.headers().get("Upload-Offset").unwrap(), "6");

        // 4. Stale offset PATCH (offset 0) on Node A must be rejected with 409 Conflict!
        let mut stale_headers = base_headers.clone();
        stale_headers.insert("upload-offset", HeaderValue::from_static("0"));
        let stale_resp = tus_patch(
            State(state_a.clone()),
            Path(upload_id.clone()),
            stale_headers,
            Body::from("dup"),
        )
        .await;
        assert_eq!(stale_resp.status(), StatusCode::CONFLICT);

        // 5. Final TUS PATCH Chunk 2 ("world", 5 bytes) lands back on Node A -> hydrates [0..6]
        //    from ClusterTusStore, appends [6..11], writes final object, and purges chunks!
        let mut patch2_headers = base_headers.clone();
        patch2_headers.insert("upload-offset", HeaderValue::from_static("6"));
        let patch2_resp = tus_patch(
            State(state_a.clone()),
            Path(upload_id.clone()),
            patch2_headers,
            Body::from("world"),
        )
        .await;
        assert_eq!(patch2_resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(patch2_resp.headers().get("Upload-Offset").unwrap(), "11");
        assert_eq!(
            cluster_tus.buffered_chunk_count(&upload_id),
            0,
            "temporary TUS chunks must be purged on finalization"
        );

        let dl_resp = crate::storage_engine::serve_native_object_download(
            &state_b,
            &axum::http::Method::GET,
            &base_headers,
            "vxmnblbzsxzutzrjntyu",
            ApiPrincipalRole::ServiceRole,
            "docs",
            "wave9/distributed.txt",
            None,
            true,
            false,
        )
        .await;
        assert_eq!(dl_resp.status(), StatusCode::OK);
        let final_bytes = axum::body::to_bytes(dl_resp.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(final_bytes.as_ref(), b"hello world");
    }

    #[tokio::test]
    async fn multi_node_causal_lsn_fence_routes_reads_to_primary_on_replica_lag_and_offloads_on_catchup(
    ) {
        use axum::{routing::any, Json, Router};
        use supacloud_runtime_core::cluster_lsn::parse_pg_lsn;

        // Mock Primary Postrust server returning commit LSN 0/16B4000 on POST and `source=primary` on GET
        let primary_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let primary_port = primary_listener.local_addr().unwrap().port();
        let primary_app = Router::new().fallback(any(|method: axum::http::Method| async move {
            if method == axum::http::Method::POST {
                let mut h = HeaderMap::new();
                h.insert(
                    "x-supacloud-commit-lsn",
                    HeaderValue::from_static("0/16B4000"),
                );
                (StatusCode::CREATED, h, Json(json!({"written": true})))
            } else {
                (
                    StatusCode::OK,
                    HeaderMap::new(),
                    Json(json!({"source": "primary"})),
                )
            }
        }));
        let primary_srv = tokio::spawn(async move {
            let _ = axum::serve(primary_listener, primary_app).await;
        });

        // Mock Read-Replica Postrust server returning `source=replica`
        let replica_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let replica_port = replica_listener.local_addr().unwrap().port();
        let replica_app = Router::new().fallback(any(|| async {
            (StatusCode::OK, Json(json!({"source": "replica"})))
        }));
        let replica_srv = tokio::spawn(async move {
            let _ = axum::serve(replica_listener, replica_app).await;
        });

        let storage_root = TempDir::new().unwrap();
        let node_a_dir = TempDir::new().unwrap();
        let node_b_dir = TempDir::new().unwrap();
        let cluster_tus = InMemoryClusterTusStore::new();

        for dir in [&node_a_dir, &node_b_dir] {
            std::fs::write(
                dir.path().join("vxmnblbzsxzutzrjntyu.env"),
                format!(
                    "SUPACLOUD_READ_REPLICAS=http://127.0.0.1:{replica_port}
"
                ),
            )
            .unwrap();
        }

        let state_a = build_stateless_gateway_node(
            &node_a_dir,
            storage_root.path().to_path_buf(),
            cluster_tus.clone(),
        );
        let state_b = build_stateless_gateway_node(
            &node_b_dir,
            storage_root.path().to_path_buf(),
            cluster_tus,
        );

        // Update both nodes' snapshots to point `postrust_port` at our live mock primary_port
        let snap_key = b"tus-cluster-snapshot-key-32bytes".to_vec();
        for (dir, st) in [(&node_a_dir, &state_a), (&node_b_dir, &state_b)] {
            let mut snap = (*st.snapshots.current()).clone();
            snap.generation = 2;
            snap.tenants
                .get_mut("vxmnblbzsxzutzrjntyu")
                .unwrap()
                .postrust_port = primary_port;
            SnapshotFileStore::new(dir.path())
                .publish_signed(&mut snap, &snap_key)
                .unwrap();
            st.snapshots.reload_from_disk().unwrap();
        }

        let mesh_secret = b"dg-causal-lsn-mesh-secret-32b!!!";
        let mesh_a = PeerMeshNode::new("dg-lsn-1", "data-gateway", "10.0.0.1:9441", mesh_secret);
        let mesh_b = PeerMeshNode::new("dg-lsn-2", "data-gateway", "10.0.0.2:9441", mesh_secret);
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_b);
        let _ha = DataGatewayClusterHandle::attach(
            Arc::clone(&state_a.snapshots),
            Arc::clone(&state_a.pgredis),
            mesh_a,
            None,
        );
        let _hb = DataGatewayClusterHandle::attach(
            Arc::clone(&state_b.snapshots),
            Arc::clone(&state_b.pgredis),
            mesh_b,
            None,
        );

        let now_ms = crate::gateway::current_epoch_ms();
        let lag_lsn = parse_pg_lsn("0/16B3000").unwrap();
        state_a
            .snapshots
            .causal_lsn()
            .set_replica_replay_lsn(lag_lsn, now_ms);
        state_b
            .snapshots
            .causal_lsn()
            .set_replica_replay_lsn(lag_lsn, now_ms);

        // 1. Write lands on Gateway A -> returns `x-supacloud-commit-lsn: 0/16B4000` and broadcasts fence to Gateway B
        let write_req = axum::http::Request::builder()
            .method("POST")
            .uri("/rest/v1/orders")
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .header("apikey", "sb_secret_tus_cluster_admin")
            .body(Body::from(r#"{"total":100}"#))
            .unwrap();
        let write_resp = crate::sdk_proxy::proxy_rest_root(State(state_a.clone()), write_req).await;
        assert_eq!(write_resp.status(), StatusCode::CREATED);
        assert_eq!(
            write_resp
                .headers()
                .get("x-supacloud-commit-lsn")
                .unwrap()
                .to_str()
                .unwrap(),
            "0/16B4000"
        );

        let target_lsn = parse_pg_lsn("0/16B4000").unwrap();
        for _ in 0..40 {
            if state_b
                .snapshots
                .causal_lsn()
                .tenant_write_lsn("vxmnblbzsxzutzrjntyu")
                .map(|(l, _)| l)
                == Some(target_lsn)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // 2. Read immediately hits Gateway B while replica lags at 0/16B3000 -> fenced to Primary!
        let read_lag_req = axum::http::Request::builder()
            .method("GET")
            .uri("/rest/v1/orders?select=*")
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .header("apikey", "sb_secret_tus_cluster_admin")
            .body(Body::empty())
            .unwrap();
        let read_lag_resp =
            crate::sdk_proxy::proxy_rest_root(State(state_b.clone()), read_lag_req).await;
        assert_eq!(read_lag_resp.status(), StatusCode::OK);
        assert_eq!(
            read_lag_resp
                .headers()
                .get("x-supacloud-db-route")
                .unwrap()
                .to_str()
                .unwrap(),
            "primary"
        );
        assert_eq!(
            read_lag_resp
                .headers()
                .get("x-supacloud-lsn-fence")
                .unwrap()
                .to_str()
                .unwrap(),
            "fenced"
        );

        // 3. Replica replays 0/16B4000 (within milliseconds, NOT waiting 5s!) -> Gateway B offloads to Replica!
        state_b
            .snapshots
            .causal_lsn()
            .set_replica_replay_lsn(target_lsn, crate::gateway::current_epoch_ms());
        let read_ok_req = axum::http::Request::builder()
            .method("GET")
            .uri("/rest/v1/orders?select=*")
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .header("apikey", "sb_secret_tus_cluster_admin")
            .body(Body::empty())
            .unwrap();
        let read_ok_resp =
            crate::sdk_proxy::proxy_rest_root(State(state_b.clone()), read_ok_req).await;
        assert_eq!(read_ok_resp.status(), StatusCode::OK);
        assert_eq!(
            read_ok_resp
                .headers()
                .get("x-supacloud-db-route")
                .unwrap()
                .to_str()
                .unwrap(),
            "replica"
        );
        assert_eq!(
            read_ok_resp
                .headers()
                .get("x-supacloud-lsn-fence")
                .unwrap()
                .to_str()
                .unwrap(),
            "verified"
        );
        let body_json: Value = serde_json::from_slice(
            &axum::body::to_bytes(read_ok_resp.into_body(), 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(body_json["source"], "replica");

        primary_srv.abort();
        replica_srv.abort();
    }

    #[tokio::test]
    async fn multi_region_gateway_routes_to_local_region_fails_over_to_caught_up_peer_region_and_fences_to_primary(
    ) {
        use axum::{routing::any, Json, Router};
        use supacloud_runtime_core::cluster_lsn::parse_pg_lsn;

        let primary_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let primary_port = primary_listener.local_addr().unwrap().port();
        let primary_app = Router::new().fallback(any(|method: axum::http::Method| async move {
            if method == axum::http::Method::POST {
                let mut h = HeaderMap::new();
                h.insert(
                    "x-supacloud-commit-lsn",
                    HeaderValue::from_static("0/16B9000"),
                );
                (StatusCode::CREATED, h, Json(json!({"written": true})))
            } else {
                (
                    StatusCode::OK,
                    HeaderMap::new(),
                    Json(json!({"source": "primary"})),
                )
            }
        }));
        let primary_srv = tokio::spawn(async move {
            let _ = axum::serve(primary_listener, primary_app).await;
        });

        let tokyo_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let tokyo_port = tokyo_listener.local_addr().unwrap().port();
        let tokyo_srv = tokio::spawn(async move {
            let app = Router::new().fallback(any(|| async {
                (StatusCode::OK, Json(json!({"source": "replica-tokyo"})))
            }));
            let _ = axum::serve(tokyo_listener, app).await;
        });

        let sg_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sg_port = sg_listener.local_addr().unwrap().port();
        let sg_srv = tokio::spawn(async move {
            let app = Router::new().fallback(any(|| async {
                (StatusCode::OK, Json(json!({"source": "replica-sg"})))
            }));
            let _ = axum::serve(sg_listener, app).await;
        });

        let storage_root = TempDir::new().unwrap();
        let tokyo_dir = TempDir::new().unwrap();
        let sg_dir = TempDir::new().unwrap();
        let cluster_tus = InMemoryClusterTusStore::new();

        for dir in [&tokyo_dir, &sg_dir] {
            std::fs::write(
                dir.path().join("vxmnblbzsxzutzrjntyu.env"),
                format!(
                    "SUPACLOUD_READ_REPLICAS=ap-northeast-1=http://127.0.0.1:{tokyo_port},ap-southeast-1=http://127.0.0.1:{sg_port}\n"
                ),
            )
            .unwrap();
        }

        let state_tokyo = build_stateless_gateway_node(
            &tokyo_dir,
            storage_root.path().to_path_buf(),
            cluster_tus.clone(),
        );
        let state_sg =
            build_stateless_gateway_node(&sg_dir, storage_root.path().to_path_buf(), cluster_tus);

        let snap_key = b"tus-cluster-snapshot-key-32bytes".to_vec();
        for (dir, st) in [(&tokyo_dir, &state_tokyo), (&sg_dir, &state_sg)] {
            let mut snap = (*st.snapshots.current()).clone();
            snap.generation = 2;
            snap.tenants
                .get_mut("vxmnblbzsxzutzrjntyu")
                .unwrap()
                .postrust_port = primary_port;
            SnapshotFileStore::new(dir.path())
                .publish_signed(&mut snap, &snap_key)
                .unwrap();
            st.snapshots.reload_from_disk().unwrap();
        }

        let mesh_secret = b"dg-multi-region-lsn-secret-32b!!";
        let mesh_tokyo = PeerMeshNode::new_with_region(
            "dg-tokyo-1",
            "data-gateway",
            "10.1.0.1:9441",
            Some("ap-northeast-1"),
            mesh_secret,
        );
        let mesh_sg = PeerMeshNode::new_with_region(
            "dg-sg-1",
            "data-gateway",
            "10.2.0.1:9441",
            Some("ap-southeast-1"),
            mesh_secret,
        );
        PeerMeshNode::connect_duplex_pair(&mesh_tokyo, &mesh_sg);
        let _ht = DataGatewayClusterHandle::attach(
            Arc::clone(&state_tokyo.snapshots),
            Arc::clone(&state_tokyo.pgredis),
            mesh_tokyo,
            None,
        );
        let _hs = DataGatewayClusterHandle::attach(
            Arc::clone(&state_sg.snapshots),
            Arc::clone(&state_sg.pgredis),
            mesh_sg,
            None,
        );

        let now_ms = crate::gateway::current_epoch_ms();
        let base_lsn = parse_pg_lsn("0/16B8000").unwrap();
        for st in [&state_tokyo, &state_sg] {
            st.snapshots.causal_lsn().set_regional_replica_replay_lsn(
                "ap-northeast-1",
                base_lsn,
                now_ms,
            );
            st.snapshots.causal_lsn().set_regional_replica_replay_lsn(
                "ap-southeast-1",
                base_lsn,
                now_ms,
            );
        }

        // 1. Local region affinity: Tokyo gateway hits Tokyo replica, SG gateway hits SG replica
        let get_tokyo = axum::http::Request::builder()
            .method("GET")
            .uri("/rest/v1/orders?select=*")
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .header("apikey", "sb_secret_tus_cluster_admin")
            .body(Body::empty())
            .unwrap();
        let resp_tokyo =
            crate::sdk_proxy::proxy_rest_root(State(state_tokyo.clone()), get_tokyo).await;
        assert_eq!(
            resp_tokyo.headers().get("x-supacloud-db-route").unwrap(),
            "replica"
        );
        assert_eq!(
            resp_tokyo.headers().get("x-supacloud-db-region").unwrap(),
            "ap-northeast-1"
        );
        let body_tokyo: Value = serde_json::from_slice(
            &axum::body::to_bytes(resp_tokyo.into_body(), 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(body_tokyo["source"], "replica-tokyo");

        let get_sg = axum::http::Request::builder()
            .method("GET")
            .uri("/rest/v1/orders?select=*")
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .header("apikey", "sb_secret_tus_cluster_admin")
            .body(Body::empty())
            .unwrap();
        let resp_sg = crate::sdk_proxy::proxy_rest_root(State(state_sg.clone()), get_sg).await;
        assert_eq!(
            resp_sg.headers().get("x-supacloud-db-region").unwrap(),
            "ap-southeast-1"
        );

        // 2. Write commits at 0/16B9000 on Tokyo gateway; SG replica replays 0/16B9000 first while Tokyo replica lags ->
        //    Tokyo gateway fails over to SG replica (Tier 2 Cross-Region Causal Hit)!
        let write_req = axum::http::Request::builder()
            .method("POST")
            .uri("/rest/v1/orders")
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .header("apikey", "sb_secret_tus_cluster_admin")
            .body(Body::from(r#"{"total":200}"#))
            .unwrap();
        let write_resp =
            crate::sdk_proxy::proxy_rest_root(State(state_tokyo.clone()), write_req).await;
        assert_eq!(write_resp.status(), StatusCode::CREATED);

        let commit_lsn = parse_pg_lsn("0/16B9000").unwrap();
        state_tokyo
            .snapshots
            .causal_lsn()
            .set_regional_replica_replay_lsn(
                "ap-southeast-1",
                commit_lsn,
                crate::gateway::current_epoch_ms(),
            );

        let failover_req = axum::http::Request::builder()
            .method("GET")
            .uri("/rest/v1/orders?select=*")
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .header("apikey", "sb_secret_tus_cluster_admin")
            .body(Body::empty())
            .unwrap();
        let failover_resp =
            crate::sdk_proxy::proxy_rest_root(State(state_tokyo.clone()), failover_req).await;
        assert_eq!(
            failover_resp.headers().get("x-supacloud-db-route").unwrap(),
            "replica"
        );
        assert_eq!(
            failover_resp
                .headers()
                .get("x-supacloud-lsn-fence")
                .unwrap(),
            "verified"
        );
        assert_eq!(
            failover_resp
                .headers()
                .get("x-supacloud-db-region")
                .unwrap(),
            "ap-southeast-1"
        );
        let failover_body: Value = serde_json::from_slice(
            &axum::body::to_bytes(failover_resp.into_body(), 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(failover_body["source"], "replica-sg");

        // 3. Client demands future LSN 0/16B9999 ahead of all regional replicas -> fences to Primary!
        let fence_req = axum::http::Request::builder()
            .method("GET")
            .uri("/rest/v1/orders?select=*")
            .header("x-supacloud-project-ref", "vxmnblbzsxzutzrjntyu")
            .header("apikey", "sb_secret_tus_cluster_admin")
            .header("x-supacloud-min-lsn", "0/16B9999")
            .body(Body::empty())
            .unwrap();
        let fence_resp =
            crate::sdk_proxy::proxy_rest_root(State(state_tokyo.clone()), fence_req).await;
        assert_eq!(
            fence_resp.headers().get("x-supacloud-db-route").unwrap(),
            "primary"
        );
        assert_eq!(
            fence_resp.headers().get("x-supacloud-lsn-fence").unwrap(),
            "fenced"
        );
        assert!(fence_resp.headers().get("x-supacloud-db-region").is_none());

        primary_srv.abort();
        tokyo_srv.abort();
        sg_srv.abort();
    }

    #[tokio::test]
    async fn multi_node_data_gateway_attaches_ai_gossip_and_converges_circuit_breakers_and_tpm() {
        let storage_root = TempDir::new().unwrap();
        let dir_a = TempDir::new().unwrap();
        let dir_b = TempDir::new().unwrap();
        let cluster_tus = InMemoryClusterTusStore::new();

        let state_a = build_stateless_gateway_node(
            &dir_a,
            storage_root.path().to_path_buf(),
            cluster_tus.clone(),
        );
        let state_b =
            build_stateless_gateway_node(&dir_b, storage_root.path().to_path_buf(), cluster_tus);

        let mesh_secret = b"dg-ai-gossip-attach-secret-32b!!";
        let mesh_a = PeerMeshNode::new("dg-ai-1", "data-gateway", "10.9.0.1:9441", mesh_secret);
        let mesh_b = PeerMeshNode::new("dg-ai-2", "data-gateway", "10.9.0.2:9441", mesh_secret);
        PeerMeshNode::connect_duplex_pair(&mesh_a, &mesh_b);

        let ha = DataGatewayClusterHandle::attach_with_ai_engine(
            Arc::clone(&state_a.snapshots),
            Arc::clone(&state_a.pgredis),
            Some(Arc::clone(&state_a.ai_engine)),
            mesh_a,
            None,
        );
        let hb = DataGatewayClusterHandle::attach_with_ai_engine(
            Arc::clone(&state_b.snapshots),
            Arc::clone(&state_b.pgredis),
            Some(Arc::clone(&state_b.ai_engine)),
            mesh_b,
            None,
        );
        assert!(ha.ai_gossip.is_some());
        assert!(hb.ai_gossip.is_some());

        // 1. Node A trips circuit breaker -> Node B observes open circuit via MeshChannel::AiGatewaySync
        state_a.ai_engine.circuits.record_failure(
            "vxmnblbzsxzutzrjntyu",
            "openai_primary",
            supacloud_ai_gateway::FailureClass::QuotaExhausted,
            20_000,
        );
        for _ in 0..40 {
            if state_b
                .ai_engine
                .circuits
                .is_open("vxmnblbzsxzutzrjntyu", "openai_primary")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(state_b
            .ai_engine
            .circuits
            .is_open("vxmnblbzsxzutzrjntyu", "openai_primary"));

        // 2. Node A reserves 800 / 1,000 TPM -> Node B rejects 300-token overflow reservation
        assert!(state_a.ai_engine.tpm.check_and_reserve_tagged(
            "tpm:vxmnblbzsxzutzrjntyu:vk:k1",
            Some("r1"),
            800,
            1_000,
        ));
        ha.ai_gossip.as_ref().unwrap().flush_dirty_usage_now();
        for _ in 0..40 {
            if hb
                .ai_gossip
                .as_ref()
                .unwrap()
                .remote_active_tokens("tpm:vxmnblbzsxzutzrjntyu:vk:k1")
                == 800
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(!state_b.ai_engine.tpm.check_and_reserve_tagged(
            "tpm:vxmnblbzsxzutzrjntyu:vk:k1",
            Some("r2"),
            300,
            1_000,
        ));
    }
}
