mod round2;
mod tests_a;
mod tests_b;
mod tests_c;
mod tests_d;
mod transport_contracts;

use super::*;
use crate::capability::{mint_pgredis_capability, mint_platform_capability};
use crate::locks::InMemoryLockStore;
use crate::pgredis::{PgredisConfig, TenantL1Options};
use axum::http::HeaderValue;
use std::collections::BTreeMap;
use supacloud_contracts::{
    hash_opaque_api_key, DataPlaneSnapshot, JwksRsaOrEcPublicKey, OpaqueKeyDigestEntry,
    TenantDataPlaneProjection, TenantServingStatus,
};
use supacloud_fs_authority::SnapshotFileStore;
use supacloud_opsd::auto_ops::PlannedDowntimeCutoverEngine;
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

const TEST_PGREDIS_SECRET: &str = "pgredis-test-signing-secret-32-chars!!";
const TEST_CAPABILITY_SECRET: &str = "platform-capability-secret-32-chars!!";
const SNAPSHOT_KEY: &[u8] = b"test-signing-key-32-bytes-minimum!";
const PROJECT: &str = "vxmnblbzsxzutzrjntyu";

fn test_gateway_state(tmp: &TempDir, storage_upstream_url: String) -> Arc<DataGatewayState> {
    let key = SNAPSHOT_KEY.to_vec();
    let mut tenants = BTreeMap::new();
    tenants.insert(
        "vxmnblbzsxzutzrjntyu".to_owned(),
        TenantDataPlaneProjection {
            project_ref: "vxmnblbzsxzutzrjntyu".to_owned(),
            status: TenantServingStatus::Active,
            postrust_port: 3101,
            rate_limit_rps: 200,
            storage_max_object_bytes: 1024 * 1024 * 1024,
            opaque_keys: vec![
                OpaqueKeyDigestEntry {
                    key_id: "k1".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_publishable_demo"),
                    role: ApiPrincipalRole::Anon,
                    expires_at_ms: None,
                },
                OpaqueKeyDigestEntry {
                    key_id: "k2".to_owned(),
                    digest_sha256: hash_opaque_api_key("sb_secret_demo_admin"),
                    role: ApiPrincipalRole::ServiceRole,
                    expires_at_ms: None,
                },
            ],
            jwks_public_keys: Vec::new(),
            background_routes: BTreeMap::new(),
            active_function_release_id: None,
            active_frontend_release_id: None,
            ai_gateway_config: None,
            api_hosts: Vec::new(),
        },
    );
    let mut snap = DataPlaneSnapshot::unsigned(1, "2026-12-19T00:00:00Z", false, tenants);
    let store = SnapshotFileStore::new(tmp.path());
    store.publish_signed(&mut snap, &key).unwrap();

    let tenants_dir = tmp.path().join("pgredis-tenants");
    std::fs::create_dir_all(&tenants_dir).unwrap();
    std::fs::write(
            tenants_dir.join("vxmnblbzsxzutzrjntyu_pgredis.env"),
            "PGREDIS_DATABASE_URL=postgresql://role_vxmnblbzsxzutzrjntyu:pass@127.0.0.1:5432/supa_vxmnblbzsxzutzrjntyu\n",
        )
        .unwrap();

    let pgredis_cfg = PgredisConfig {
        tenants_dir,
        signing_secret: TEST_PGREDIS_SECRET.to_owned(),
        admin_token: TEST_PGREDIS_SECRET.to_owned(),
        capability_max_ttl_ms: 600_000,
        max_value_bytes: 1_048_576,
        max_ttl_ms: 86_400_000,
        max_keys_per_request: 100,
        max_tenants: 64,
        connections_per_tenant: 2,
        tenant_idle_ms: 300_000,
        cross_instance_invalidation: true,
        max_total_connections: Some(16),
        l1: TenantL1Options {
            max_entries: 1_000,
            ttl_ms: 30_000,
            negative_ttl_ms: 5_000,
            max_bytes: 8 * 1024 * 1024,
            max_entry_bytes: 256 * 1024,
        },
    };
    let pgredis = Arc::new(TenantCacheRegistry::in_memory_for_test(pgredis_cfg));
    let locks: Arc<dyn DistributedLockPort> = Arc::new(InMemoryLockStore::default());

    let closed_loopback = format!("{}://127.0.0.1:9", "http");
    let ai_engine = Arc::new(AiGatewayEngine::default());
    let ai_gateway = Arc::clone(&ai_engine.registry);
    Arc::new(DataGatewayState {
        snapshots: Arc::new(
            SnapshotRegistry::new(store, key, snap).with_tenants_dir(tmp.path().to_owned()),
        ),
        queue: Arc::new(NoopQueue),
        telemetry: Arc::new(TelemetryHub::new(64)),
        dev_sessions: Arc::new(DevSessionRegistry::default()),
        pgredis,
        locks,
        rate_limiter: Arc::new(TenantGcraRateLimiter::new()),
        jwt_verifier: Arc::new(UnifiedJwtVerifier::default()),
        ai_gateway,
        ai_engine,
        frontend_plane: Arc::new(FrontendReleaseServer::new(
            tmp.path().join("frontend-deployments"),
        )),
        worker_supervisor_url: closed_loopback,
        storage_upstream_url,
        storage_cfg: crate::storage_plane::StorageDataPlaneConfig {
            storage_type: "s3".to_owned(),
            mount_point: tmp.path().join("storage"),
            s3_endpoint: format!("{}://127.0.0.1:9", "http"),
            s3_bucket: None,
            s3_prefix: None,
            compat_bind_port: None,
            compat_bind_host: "127.0.0.1".to_owned(),
            allow_dbless_test_mode: true,
        },
        auth_upstream_url: format!("{}://127.0.0.1:9", "http"),
        auth_broker_url: String::new(),
        auth_admin: crate::auth_admin::AuthAdmin::new(tmp.path().to_owned()),
        rest_upstream_url: format!("{}://127.0.0.1:9", "http"),
        realtime_upstream_url: format!("{}://127.0.0.1:9", "http"),
        graphql_upstream_url: format!("{}://127.0.0.1:9", "http"),
        storage_compat: Arc::new(crate::storage_compat::StorageCompatState::new(
            b"test-storage-secret".to_vec(),
            1024 * 1024,
        )),
        control_db: None,
        jwt_secret_fallback: None,
        internal_token: Some(TEST_PGREDIS_SECRET.to_owned()),
        platform_capability_secret: Some(TEST_CAPABILITY_SECRET.to_owned()),
        function_auth: crate::function_auth::FunctionAuthPolicy::new(tmp.path().join("functions")),
        http: reqwest::Client::new(),
        worker_supervisor_http: None,
    })
}

fn es256_token(mut payload: Value) -> (String, JwksRsaOrEcPublicKey) {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use ring::rand::SystemRandom;
    use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};

    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
    let kp =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap();
    let pub_bytes = kp.public_key().as_ref();
    assert_eq!(pub_bytes[0], 0x04);
    let x_b64 = URL_SAFE_NO_PAD.encode(&pub_bytes[1..33]);
    let y_b64 = URL_SAFE_NO_PAD.encode(&pub_bytes[33..65]);

    let hdr = URL_SAFE_NO_PAD.encode(r#"{"alg":"ES256","typ":"JWT","kid":"ec-k1"}"#);
    payload["exp"] = json!(current_epoch_ms() / 1000 + 600);
    let claims = URL_SAFE_NO_PAD.encode(payload.to_string());
    let signing_input = format!("{hdr}.{claims}");
    let sig = kp.sign(&rng, signing_input.as_bytes()).unwrap();
    let es256_jwt = format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref()));
    let jwk = JwksRsaOrEcPublicKey {
        kid: "ec-k1".to_owned(),
        kty: "EC".to_owned(),
        alg: "ES256".to_owned(),
        crv: Some("P-256".to_owned()),
        x: Some(x_b64),
        y: Some(y_b64),
        n: None,
        e: None,
    };
    (es256_jwt, jwk)
}

async fn serve_test_router(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{addr}")
}

const LEGACY_SECRET: &[u8] = b"fixture-only-legacy-signing-key-32-bytes";

fn legacy_key(role: &str, exp: u64) -> String {
    jsonwebtoken::encode(
        &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::HS256),
        &json!({"iss": "supabase", "role": role, "exp": exp}),
        &jsonwebtoken::EncodingKey::from_secret(LEGACY_SECRET).unwrap(),
    )
    .unwrap()
}

#[test]
fn tenant_compat_legacy_digest_cannot_bypass_expiry_or_revocation() {
    let tmp = TempDir::new().unwrap();
    let state = test_gateway_state(&tmp, String::new());
    let mut tenant = (*state.snapshots.resolve_active_tenant(PROJECT).unwrap()).clone();
    let now = current_epoch_ms();
    let key = legacy_key("service_role", now / 1000 + 60);
    let auth = |t: &TenantDataPlaneProjection, token: &str, at| {
        crate::gateway::authenticate_credential(t, token, Some(LEGACY_SECRET), at)
    };
    let mut other = tenant.clone();
    other.project_ref = "other".into();
    tenant.opaque_keys = vec![OpaqueKeyDigestEntry {
        key_id: "service_role".into(),
        digest_sha256: hash_opaque_api_key(&key),
        role: ApiPrincipalRole::ServiceRole,
        expires_at_ms: None,
    }];
    assert_eq!(
        auth(&tenant, &key, now).unwrap(),
        ApiPrincipalRole::ServiceRole
    );
    assert!(auth(&other, &key, now).is_err());
    assert!(auth(&tenant, &legacy_key("service_role", now / 1000 + 90), now).is_err());
    assert!(auth(&tenant, &key, now + 60_000).is_err());
    tenant.opaque_keys[0].key_id = "secret".into();
    assert!(auth(&tenant, &key, now).is_err());
    tenant.opaque_keys[0].key_id = "service_role".into();
    tenant.opaque_keys[0].expires_at_ms = Some(now);
    assert!(auth(&tenant, &key, now).is_err());
    tenant.opaque_keys.clear();
    assert!(auth(&tenant, &key, now).is_err());
    let (owner_key, shared_jwk) = es256_token(json!({"role":"service_role", "ref":PROJECT}));
    tenant.jwks_public_keys.push(shared_jwk.clone());
    other.jwks_public_keys.push(shared_jwk);
    assert_eq!(
        auth(&tenant, &owner_key, now).unwrap(),
        ApiPrincipalRole::ServiceRole
    );
    assert!(auth(&other, &owner_key, now).is_err());
}

async fn apply_tenant_env(
    tmp: &TempDir,
    state: &DataGatewayState,
    env: &str,
) -> PlannedDowntimeCutoverEngine {
    use supacloud_fs_authority::{
        FrontendAuthorityStore, FunctionAuthorityStore, PostrustPointerStore,
    };
    use supacloud_opsd::mutation_store::InMemoryMutationStore;

    let functions = tmp.path().join("functions");
    std::fs::create_dir_all(functions.join(PROJECT)).unwrap();
    std::fs::write(tmp.path().join(format!("{PROJECT}.env")), env).unwrap();
    let cutover = PlannedDowntimeCutoverEngine {
        mutations: Arc::new(InMemoryMutationStore::new()),
        functions_fs: FunctionAuthorityStore::new(&functions),
        frontend_fs: FrontendAuthorityStore::new(tmp.path().join("web")),
        postrust_fs: PostrustPointerStore::new(tmp.path()),
        snapshot_fs: SnapshotFileStore::new(tmp.path()),
        snapshot_signing_key: SNAPSHOT_KEY.to_vec(),
        tenants_root: tmp.path().to_owned(),
    };
    cutover
        .execute_downtime_cutover(&functions, 3101)
        .await
        .unwrap();
    state.snapshots.reload_from_disk().unwrap();
    cutover
}
