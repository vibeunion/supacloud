#![forbid(unsafe_code)]

pub mod cluster_bundle;
pub mod cluster_cas;
pub mod cluster_lease;
pub mod cluster_lsn;
pub mod cluster_mesh;
pub mod edge_guard;
pub mod ferriskey_guard;
pub mod jwt;
pub mod lifecycle;
pub mod observability;
pub mod pg_pool;
pub mod process;
pub mod proxy_stream;
pub mod rate_limit;
pub mod security;
pub mod ssrf;
pub mod uds;

use std::env;
use std::io;
use std::net::SocketAddr;

use serde::{Deserialize, Serialize};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BoundaryManifest {
    pub schema: String,
    pub service: String,
    pub version: String,
    pub engine: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub routes: Vec<String>,
    #[serde(default)]
    pub resources: Vec<String>,
}

impl BoundaryManifest {
    pub fn new(
        service: impl Into<String>,
        version: impl Into<String>,
        engine: impl Into<String>,
    ) -> Self {
        Self {
            schema: "supacloud.rust-boundary.v1".to_owned(),
            service: service.into(),
            version: version.into(),
            engine: engine.into(),
            capabilities: Vec::new(),
            routes: Vec::new(),
            resources: Vec::new(),
        }
    }

    pub fn json(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string_pretty(self)
    }
}

pub fn init_tracing(default_filter: &str) {
    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(default_filter));

    let _ = tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer())
        .try_init();
}

pub fn resolve_socket_addr(
    host_var: &str,
    port_vars: &[&str],
    default_host: &str,
    default_port: u16,
) -> Result<SocketAddr, io::Error> {
    let host = env::var(host_var).unwrap_or_else(|_| default_host.to_owned());
    let port = port_vars
        .iter()
        .find_map(|name| env::var(name).ok().and_then(|value| value.parse().ok()))
        .unwrap_or(default_port);

    format!("{host}:{port}").parse().map_err(|error| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid {host_var} bind address: {error}"),
        )
    })
}

pub fn health_payload(engine: &str, version: &str) -> serde_json::Value {
    serde_json::json!({
        "status": "healthy",
        "engine": engine,
        "version": version,
    })
}

pub async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install signal handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_payload_is_stable() {
        assert_eq!(
            health_payload("example/rust", "1.2.3"),
            serde_json::json!({
                "status": "healthy",
                "engine": "example/rust",
                "version": "1.2.3",
            })
        );
    }

    #[test]
    fn invalid_host_is_reported_as_an_input_error() {
        let error = resolve_socket_addr(
            "SUPACLOUD_TEST_HOST",
            &["SUPACLOUD_TEST_PORT"],
            "not a host",
            4000,
        )
        .expect_err("invalid host should fail");

        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
    }

    #[test]
    fn boundary_manifest_is_stable_and_versioned() {
        let mut manifest = BoundaryManifest::new("jit-gateway", "0.1.0", "axum-tower");
        manifest.capabilities.push("database-gateway".to_owned());
        manifest.routes.push("GET /health".to_owned());
        let json = manifest.json().expect("manifest should serialize");
        assert!(json.contains("\"schema\": \"supacloud.rust-boundary.v1\""));
        assert_eq!(
            serde_json::from_str::<BoundaryManifest>(&json).expect("manifest should parse"),
            manifest
        );
    }

    #[test]
    fn unified_jwt_verifier_and_governor_gcra_work_without_locks() {
        use crate::jwt::{StructuralJwk, UnifiedJwtVerifier};
        use crate::rate_limit::TenantGcraRateLimiter;

        let verifier = UnifiedJwtVerifier::new(Some("global-secret-key-for-runtime-core".into()));
        let jwk = StructuralJwk {
            kid: "es256-test-kid".into(),
            kty: "EC".into(),
            alg: "ES256".into(),
            crv: Some("P-256".into()),
            x: Some("hwhsUGLzMz1lbe9D90SCNUGlxhmxbt3s9qLk_qjfesU".into()),
            y: Some("XB4LWdVUEUQe5c0SFP6gRC7gqpCo7mQ0gHUHeYJ4xHk".into()),
            n: None,
            e: None,
        };
        let es256_token = "eyJhbGciOiJFUzI1NiIsImtpZCI6ImVzMjU2LXRlc3Qta2lkIiwidHlwIjoiSldUIn0.eyJyb2xlIjoiYXV0aGVudGljYXRlZCIsInN1YiI6InVzZXItMSIsImV4cCI6NDEwMjQ0NDgwMH0.NJsYOSvcCwhJZP2z2XlU4SN215gutX6T9EG5k5j3Z5GiZpc_cQ7HqOBCsshgHn1i3ezvTmn-wJ8LyGoa4qcacQ";
        let claims = verifier
            .verify_structural_jwks(es256_token, std::slice::from_ref(&jwk))
            .expect("ES256 structural JWK must verify");
        assert_eq!(claims.role.as_deref(), Some("authenticated"));
        // Second call hits moka DecodingKey cache
        assert!(verifier
            .verify_structural_jwks(es256_token, &[jwk])
            .is_some());

        let limiter = TenantGcraRateLimiter::new();
        assert!(limiter.check_rps("vxmnblbzsxzutzrjntyu", 2));
        assert!(limiter.check_rps("vxmnblbzsxzutzrjntyu", 2));
        assert!(!limiter.check_rps("vxmnblbzsxzutzrjntyu", 2));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn axum_serves_cleanly_over_unix_domain_socket() {
        use axum::{routing::get, Json, Router};
        use tokio_util::sync::CancellationToken;

        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("supacloud-test.sock");
        let cancel = CancellationToken::new();
        let cancel_srv = cancel.clone();
        let sock_srv = sock.clone();
        let app = Router::new().route(
            "/health",
            get(|| async { Json(serde_json::json!({"transport": "uds"})) }),
        );
        let handle = tokio::spawn(async move {
            crate::uds::serve_axum_over_uds(sock_srv, app, cancel_srv)
                .await
                .unwrap();
        });
        for _ in 0..50 {
            if sock.exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let (status, body) = crate::uds::uds_http1_exchange(&sock, "GET", "/health", &[], &[])
            .await
            .unwrap();
        assert_eq!(status, 200);
        let val: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(val["transport"], "uds");
        cancel.cancel();
        let _ = handle.await;
        assert!(!sock.exists(), "UDS socket must be unlinked on shutdown");
    }
}
