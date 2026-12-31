use crate::gateway::{current_epoch_ms, registered_api_key, SnapshotRegistry};
use crate::server::resolve_project_ref_with_snapshots_for_peer;
use axum::http::{header::AUTHORIZATION, HeaderMap, HeaderValue, StatusCode};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use p256::{elliptic_curve::sec1::ToSec1Point, pkcs8::EncodePrivateKey};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf, time::Duration};
use supacloud_contracts::{is_operational_project_ref, ApiPrincipalRole};
use supacloud_dataplane_core::auth_kernel::{
    classify_opaque_key, constant_time_eq_str, is_opaque_api_key, is_secret_key, OpaqueKeyKind,
};
use supacloud_fs_authority::tenant_env::{legacy_api_keys_enabled, read_tenant_env};

pub struct AuthAdmin {
    tenants: PathBuf,
    pub(crate) http: reqwest::Client,
}

impl AuthAdmin {
    pub fn new(tenants: PathBuf) -> Self {
        Self {
            tenants,
            http: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(30))
                .build()
                .expect("local GoTrue client"),
        }
    }

    pub fn tenants_dir(&self) -> &std::path::Path {
        &self.tenants
    }

    /// Only the project's own authority can exchange a registered server key.
    /// Never follow an owner reference or accept a caller-supplied upstream.
    pub(crate) async fn prepare(
        &self,
        snapshots: &SnapshotRegistry,
        headers: &mut HeaderMap,
        peer_addr: Option<std::net::SocketAddr>,
    ) -> Result<u16, StatusCode> {
        let project = resolve_project_ref_with_snapshots_for_peer(snapshots, headers, peer_addr)
            .map_err(|_| StatusCode::UNAUTHORIZED)?;
        let tenant = snapshots
            .resolve_active_tenant(&project)
            .map_err(|_| StatusCode::UNAUTHORIZED)?;
        if !is_operational_project_ref(&project) || tenant.project_ref != project {
            return Err(StatusCode::FORBIDDEN);
        }
        let key = admin_credential(headers)?;
        let now = current_epoch_ms();
        if registered_api_key(&tenant, &key, now).ok().flatten()
            != Some(ApiPrincipalRole::ServiceRole)
        {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let dir = self.tenants.clone();
        let target = project.clone();
        let (port, token) = tokio::task::spawn_blocking(move || {
            if dir
                .join(format!("{target}_gotrue.shared"))
                .try_exists()
                .unwrap_or(true)
            {
                return Err(StatusCode::FORBIDDEN);
            }
            let env =
                read_tenant_env(&dir, &target).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
            if !matches!(
                env.get("SUPACLOUD_AUTH_RUNTIME_MODE").map(String::as_str),
                Some("local" | "owner")
            ) || env
                .get("SUPACLOUD_AUTH_AUTHORITY_REF")
                .is_some_and(|r| r != &target)
            {
                return Err(StatusCode::FORBIDDEN);
            }
            let field = if is_secret_key(&key) {
                "SUPABASE_SECRET_KEY"
            } else if matches!(classify_opaque_key(&key), OpaqueKeyKind::Legacy)
                && legacy_api_keys_enabled(&env)
            {
                "SUPABASE_SERVICE_ROLE_KEY"
            } else {
                return Err(StatusCode::UNAUTHORIZED);
            };
            // Refuse stale registrations during the gap between rotation and reload.
            if env
                .get(field)
                .is_some_and(|current| !constant_time_eq_str(current, &key))
            {
                return Err(StatusCode::UNAUTHORIZED);
            }
            if field == "SUPABASE_SERVICE_ROLE_KEY" {
                metrics::counter!(
                    "supacloud_legacy_api_key_uses_total",
                    "project_ref" => target.clone(),
                    "role" => "service_role",
                    "surface" => "data_gateway_auth_admin"
                )
                .increment(1);
            }
            let port = env
                .get("SUPACLOUD_INTERNAL_GOTRUE_PORT")
                .and_then(|v| v.parse::<u16>().ok())
                .filter(|p| *p != 0)
                .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
            let token = if env.contains_key("JWT_KEYS") {
                sign_role_token(&env, &target, "service_role", now / 1000)
                    .ok_or(StatusCode::SERVICE_UNAVAILABLE)?
            } else {
                // Pre-OIDC local Auth: only forward an already registered service credential.
                if !legacy_api_keys_enabled(&env) {
                    return Err(StatusCode::SERVICE_UNAVAILABLE);
                }
                let service = env
                    .get("SUPABASE_SERVICE_ROLE_KEY")
                    .filter(|value| !is_opaque_api_key(value))
                    .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
                if is_opaque_api_key(&key)
                    && registered_api_key(&tenant, service, now).ok().flatten()
                        != Some(ApiPrincipalRole::ServiceRole)
                {
                    return Err(StatusCode::UNAUTHORIZED);
                }
                service.clone()
            };
            Ok((port, token))
        })
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)??;
        let mut auth = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        auth.set_sensitive(true);
        headers.insert(AUTHORIZATION, auth);
        headers.remove("apikey");
        headers.remove("x-supacloud-role");
        headers.remove("x-project-ref");
        headers.remove("x-supabase-project");
        let project = HeaderValue::from_str(&project).map_err(|_| StatusCode::BAD_REQUEST)?;
        headers.insert("x-supacloud-project-ref", project);
        Ok(port)
    }
}

fn admin_credential(headers: &HeaderMap) -> Result<String, StatusCode> {
    if headers.get_all("apikey").iter().count() > 1
        || headers.get_all(AUTHORIZATION).iter().count() > 1
    {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let api = headers
        .get("apikey")
        .map(|v| v.to_str())
        .transpose()
        .map_err(|_| StatusCode::UNAUTHORIZED)?;
    let bearer = headers.get(AUTHORIZATION).map(|v| {
        let (kind, value) = v.to_str().ok()?.split_once(' ')?;
        kind.eq_ignore_ascii_case("Bearer").then(|| value.trim())
    });
    match (api, bearer) {
        (Some(key), None) | (None, Some(Some(key))) => Ok(key.to_owned()),
        (Some(key), Some(Some(other))) if key == other => Ok(key.to_owned()),
        _ => Err(StatusCode::UNAUTHORIZED),
    }
}

pub(crate) fn sign_role_token(
    env: &BTreeMap<String, String>,
    project: &str,
    role: &str,
    now: u64,
) -> Option<String> {
    let keys = serde_json::from_str::<Vec<Value>>(env.get("JWT_KEYS")?).ok()?;
    let jwk = keys.iter().find(|j| {
        j["kty"] == "EC"
            && j["alg"] == "ES256"
            && j["crv"] == "P-256"
            && j["d"].is_string()
            && j.get("use").is_none_or(|v| v == "sig")
            && j.get("key_ops").is_none_or(|ops| {
                ops.as_array()
                    .is_some_and(|a| a.iter().any(|op| op == "sign"))
            })
    })?;
    let mut header = Header::new(Algorithm::ES256);
    header.kid = Some(jwk["kid"].as_str().filter(|s| !s.is_empty())?.to_owned());
    let secret =
        p256::SecretKey::from_slice(&URL_SAFE_NO_PAD.decode(jwk["d"].as_str()?).ok()?).ok()?;
    let point = secret.public_key().to_sec1_point(false);
    if jwk["x"] != URL_SAFE_NO_PAD.encode(point.x()?)
        || jwk["y"] != URL_SAFE_NO_PAD.encode(point.y()?)
    {
        return None;
    }
    let issuer = env
        .get("SUPACLOUD_AUTH_ISSUER")
        .filter(|s| !s.is_empty())
        .cloned()
        .unwrap_or_else(|| format!("supacloud-{project}"));
    let claims = json!({"role":role, "ref":project, "iss":issuer.trim_end_matches('/'), "iat":now, "exp":now+300});
    let der = secret.to_pkcs8_der().ok()?;
    encode(&header, &claims, &EncodingKey::from_ec_der(der.as_bytes())).ok()
}
