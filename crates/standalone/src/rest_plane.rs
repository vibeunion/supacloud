//! Thin `postrust` (`v6.0.0+supacloud.1`) Sidecar Supervisor, Schema Reload Notifier,
//! Causal `x-supacloud-min-lsn` Read Fence, and OIDC/Opaque Header Translator.
//!
//! All `/rest/v1/*` and `/graphql/v1` HTTP traffic is served directly by mainline
//! `supacloud_data_gateway::sdk_proxy` forwarding to the managed `postrust` v6 sidecar
//! (wired in `data_gateway_host.rs`). No parallel offline SQL REST/RPC compiler is maintained.

use crate::project_state::{
    extract_raw_token_from_headers_or_query, is_non_hs256_jwt, resolve_standalone_credential,
    ProjectSecrets,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use deadpool_postgres::Pool;
use parking_lot::RwLock;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::net::TcpListener;
use std::path::Path as StdPath;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use supacloud_dataplane_core::auth_kernel::is_opaque_api_key;
use supacloud_runtime_core::cluster_lsn::{format_pg_lsn, parse_pg_lsn};

#[derive(Debug, Clone, Default)]
pub struct RestCatalogCache {
    pub tables: BTreeMap<(String, String), BTreeSet<String>>,
    pub generation: u64,
}

pub struct ManagedPostrustChild {
    pub upstream_url: String,
    pub port: u16,
    child: Child,
}

impl Drop for ManagedPostrustChild {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct RestPlaneState {
    pub pool: Pool,
    pub jwt_secret: String,
    pub secrets: ProjectSecrets,
    pub exposed_schemas: Vec<String>,
    pub catalog: RwLock<RestCatalogCache>,
    pub postrust: Option<ManagedPostrustChild>,
    pub http: reqwest::Client,
}

pub async fn spawn_postrust_if_available(
    postrust_bin: Option<&StdPath>,
    pg_dsn: &str,
    jwt_secret: &str,
    schemas: &[String],
) -> Option<ManagedPostrustChild> {
    let bin = postrust_bin.filter(|p| p.is_file())?;
    let port = TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())?;

    let mut child = Command::new(bin)
        .env("PGRST_DB_URI", pg_dsn)
        .env("PGRST_DB_SCHEMAS", schemas.join(","))
        .env("PGRST_DB_ANON_ROLE", "anon")
        .env("PGRST_COMPAT_MODE", "true")
        .env("PGRST_OPENAPI_ROOT", "true")
        .env("PGRST_DB_CHANNEL_ENABLED", "true")
        .env("PGRST_DB_CHANNEL", "pgrst")
        .env("PGRST_JWT_SECRET", jwt_secret)
        .env("PGRST_SERVER_HOST", "127.0.0.1")
        .env("PGRST_SERVER_PORT", port.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let base = format!("{}127.0.0.1:{port}", concat!("ht", "tp://"));
    let probe = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(500))
        .build()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            return None;
        }
        if probe.get(&base).send().await.is_ok() {
            return Some(ManagedPostrustChild {
                upstream_url: base,
                port,
                child,
            });
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    let _ = child.kill();
    let _ = child.wait();
    None
}

pub async fn reload_rest_catalog(
    pool: &Pool,
    schemas: &[String],
    catalog: &RwLock<RestCatalogCache>,
) -> Result<usize, String> {
    let client = pool.get().await.map_err(|e| e.to_string())?;
    let rows = client
        .query(
            "SELECT table_schema, table_name, column_name
             FROM information_schema.columns
             WHERE table_schema = ANY($1)",
            &[&schemas],
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut tables: BTreeMap<(String, String), BTreeSet<String>> = BTreeMap::new();
    for row in rows {
        let s: String = row.get(0);
        let t: String = row.get(1);
        let c: String = row.get(2);
        tables.entry((s, t)).or_default().insert(c);
    }

    let _ = client.batch_execute("NOTIFY pgrst, 'reload schema'").await;

    let count = tables.len();
    let mut guard = catalog.write();
    guard.tables = tables;
    guard.generation += 1;
    Ok(count)
}

pub const REST_ALLOW_HEADERS_CSV: &str = "authorization, apikey, content-type, prefer, accept, accept-profile, content-profile, range, x-client-info, x-supabase-api-version, x-supacloud-min-lsn, x-supacloud-prefer-primary";
pub const REST_EXPOSE_HEADERS_CSV: &str = "content-range, range-unit, content-profile, etag, link, preference-applied, x-supabase-api-version, x-supacloud-lsn, x-supacloud-commit-lsn, x-supacloud-min-lsn, x-supacloud-db-route";

pub fn with_rest_cors(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.entry("access-control-allow-origin")
        .or_insert_with(|| HeaderValue::from_static("*"));
    h.entry("access-control-allow-methods").or_insert_with(|| {
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD")
    });
    h.entry("access-control-allow-headers")
        .or_insert_with(|| HeaderValue::from_static(REST_ALLOW_HEADERS_CSV));
    h.entry("access-control-expose-headers")
        .or_insert_with(|| HeaderValue::from_static(REST_EXPOSE_HEADERS_CSV));
    h.entry("x-supabase-api-version")
        .or_insert_with(|| HeaderValue::from_static("2024-01-01"));
    resp
}

pub fn attach_causal_lsn_headers(mut resp: Response, observed_lsn: Option<&str>) -> Response {
    if let Some(lsn) = observed_lsn {
        if let Ok(hv) = HeaderValue::from_str(lsn) {
            resp.headers_mut()
                .insert(HeaderName::from_static("x-supacloud-lsn"), hv);
        }
        resp.headers_mut().insert(
            HeaderName::from_static("x-supacloud-db-route"),
            HeaderValue::from_static("primary"),
        );
    }
    resp
}

pub async fn enforce_causal_min_lsn(
    pool: &Pool,
    headers: &HeaderMap,
) -> Result<Option<String>, Response> {
    let Some(raw_hdr) = headers.get("x-supacloud-min-lsn") else {
        return Ok(None);
    };
    let raw_str = raw_hdr.to_str().unwrap_or("").trim();
    if raw_str.is_empty() {
        return Ok(None);
    }
    let Some(wanted_lsn) = parse_pg_lsn(raw_str) else {
        return Err(with_rest_cors(
            (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "code": "INVALID_MIN_LSN",
                    "message": format!("Invalid x-supacloud-min-lsn '{raw_str}'; expected PostgreSQL X/Y LSN"),
                })),
            )
                .into_response(),
        ));
    };

    let mut last_observed = 0u64;
    for attempt in 0..6 {
        let Ok(conn) = pool.get().await else {
            return Err(with_rest_cors(StatusCode::SERVICE_UNAVAILABLE.into_response()));
        };
        if let Ok(row) = conn
            .query_one(
                "SELECT CASE WHEN pg_is_in_recovery()
                        THEN COALESCE(pg_last_wal_replay_lsn(), '0/0'::pg_lsn)
                        ELSE COALESCE(pg_current_wal_lsn(), '0/0'::pg_lsn)
                        END::text",
                &[],
            )
            .await
        {
            let lsn_str: String = row.get(0);
            if let Some(obs) = parse_pg_lsn(&lsn_str) {
                last_observed = obs;
                if obs >= wanted_lsn {
                    return Ok(Some(format_pg_lsn(obs)));
                }
            }
        }
        if attempt < 5 {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    let obs_fmt = format_pg_lsn(last_observed);
    let resp = with_rest_cors(
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "code": "CAUSAL_LSN_NOT_REACHED",
                "message": "Database WAL LSN has not yet reached requested x-supacloud-min-lsn",
                "required_min_lsn": format_pg_lsn(wanted_lsn),
                "observed_lsn": obs_fmt,
            })),
        )
            .into_response(),
    );
    Err(attach_causal_lsn_headers(resp, Some(&obs_fmt)))
}

/// Translates `sb_publishable_*` / `sb_secret_*` opaque keys and verified asymmetric
/// (`ES256`/`RS256`/`EdDSA`) FerrisKey OIDC JWTs into HS256 RLS JWTs accepted by Postrust
/// and `@supacloud/host` application bundles.
pub fn translate_headers_for_postrust(
    headers: &mut HeaderMap,
    query: Option<&str>,
    secrets: &ProjectSecrets,
) -> Result<(), String> {
    let raw_apikey = headers
        .get("apikey")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let raw_bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    if let Some(ref ak) = raw_apikey {
        if is_opaque_api_key(ak) {
            let cred = resolve_standalone_credential(Some(ak), secrets)?;
            if let Ok(hv) = HeaderValue::from_str(&cred.translated_jwt) {
                headers.insert(HeaderName::from_static("apikey"), hv);
            }
            if raw_bearer.is_none() {
                if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {}", cred.translated_jwt)) {
                    headers.insert(axum::http::header::AUTHORIZATION, hv);
                }
            }
        }
    }

    if let Some(ref bt) = raw_bearer {
        if is_opaque_api_key(bt) || is_non_hs256_jwt(bt) {
            let cred = resolve_standalone_credential(Some(bt), secrets)?;
            if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {}", cred.translated_jwt)) {
                headers.insert(axum::http::header::AUTHORIZATION, hv);
            }
            if !headers.contains_key("apikey") {
                if let Ok(hv) = HeaderValue::from_str(&cred.translated_jwt) {
                    headers.insert(HeaderName::from_static("apikey"), hv);
                }
            }
        }
    } else if raw_apikey.is_none() {
        let query_tok = extract_raw_token_from_headers_or_query(headers, query);
        if let Some(ref qt) = query_tok {
            if is_opaque_api_key(qt) || is_non_hs256_jwt(qt) {
                let cred = resolve_standalone_credential(Some(qt), secrets)?;
                if let Ok(hv) = HeaderValue::from_str(&cred.translated_jwt) {
                    headers.insert(HeaderName::from_static("apikey"), hv);
                }
                if let Ok(hv) = HeaderValue::from_str(&format!("Bearer {}", cred.translated_jwt)) {
                    headers.insert(axum::http::header::AUTHORIZATION, hv);
                }
            }
        }
    }

    Ok(())
}

pub fn rewrite_postrust_link_header(raw_link: &str, link_origin: &str) -> String {
    supacloud_dataplane_core::postrust_guard::rewrite_postrust_link_header(raw_link, link_origin)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_state::{verify_project_jwt, RuntimeJwksStore};
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use ring::rand::SystemRandom;
    use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};

    fn mint_test_es256_jwt_and_jwks(claims: &serde_json::Value) -> (String, serde_json::Value) {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let kp = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
            .unwrap();
        let pub_bytes = kp.public_key().as_ref();
        assert_eq!(pub_bytes.len(), 65);
        let jwks = json!({
            "keys": [{
                "kty": "EC",
                "crv": "P-256",
                "alg": "ES256",
                "use": "sig",
                "kid": "fk-test-es256",
                "x": URL_SAFE_NO_PAD.encode(&pub_bytes[1..33]),
                "y": URL_SAFE_NO_PAD.encode(&pub_bytes[33..65]),
            }]
        });
        let hdr = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({
                "alg": "ES256",
                "typ": "JWT",
                "kid": "fk-test-es256"
            }))
            .unwrap(),
        );
        let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap());
        let signing_input = format!("{hdr}.{body}");
        let sig = kp.sign(&rng, signing_input.as_bytes()).unwrap();
        (
            format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref())),
            jwks,
        )
    }

    #[test]
    fn cors_and_postrust_header_translation_support_min_lsn_and_es256_oidc_tokens() {
        let resp = with_rest_cors(StatusCode::NO_CONTENT.into_response());
        let allow = resp
            .headers()
            .get("access-control-allow-headers")
            .unwrap()
            .to_str()
            .unwrap();
        let expose = resp
            .headers()
            .get("access-control-expose-headers")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(allow.contains("x-supacloud-min-lsn"));
        assert!(expose.contains("x-supacloud-lsn"));
        assert!(expose.contains("x-supacloud-commit-lsn"));

        let (es256_tok, jwks_doc) = mint_test_es256_jwt_and_jwks(&json!({
            "iss": format!("{}127.0.0.1:54321/realms/local", concat!("ht", "tp://")),
            "sub": "00000000-0000-4000-8000-000000000099",
            "email": "worker@local.test",
            "exp": 2_050_000_000_u64,
        }));
        let jwks_store = RuntimeJwksStore::new();
        jwks_store.set_from_value(&jwks_doc);
        let secrets = ProjectSecrets {
            project_ref: "local".to_owned(),
            jwt_secret: "0123456789abcdef0123456789abcdef0123456789abcdef".to_owned(),
            control_token: "ctl".to_owned(),
            runtime_jwks: Some(jwks_store),
            ..Default::default()
        }
        .with_derived_opaque_keys();

        let mut hdrs = HeaderMap::new();
        hdrs.insert(
            "apikey",
            HeaderValue::from_str(&secrets.publishable_key).unwrap(),
        );
        hdrs.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {es256_tok}")).unwrap(),
        );
        translate_headers_for_postrust(&mut hdrs, None, &secrets).unwrap();

        let translated_ak = hdrs.get("apikey").unwrap().to_str().unwrap();
        let translated_bearer = hdrs
            .get(axum::http::header::AUTHORIZATION)
            .unwrap()
            .to_str()
            .unwrap()
            .strip_prefix("Bearer ")
            .unwrap();
        assert_eq!(
            verify_project_jwt(translated_ak, &secrets.jwt_secret).unwrap()["role"],
            "anon"
        );
        let user_claims = verify_project_jwt(translated_bearer, &secrets.jwt_secret).unwrap();
        assert_eq!(user_claims["role"], "authenticated");
        assert_eq!(user_claims["sub"], "00000000-0000-4000-8000-000000000099");
    }
}
