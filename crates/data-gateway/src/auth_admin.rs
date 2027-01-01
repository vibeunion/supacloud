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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthAdminUpstream {
    /// Zero-Fork FerrisKey multi-realm management surface (`{base_url}/realms/{realm}`).
    FerrisKeyRealm { base_url: String, realm: String },
    /// Direct loopback auth broker / single-track test fixture (`127.0.0.1:{port}`).
    LoopbackPort(u16),
}

impl AuthAdminUpstream {
    pub fn build_admin_url(&self, canonical_admin_suffix: &str) -> String {
        let trimmed = canonical_admin_suffix.trim_start_matches('/');
        match self {
            Self::FerrisKeyRealm { base_url, realm } => {
                let base = base_url.trim_end_matches('/');
                let rest = trimmed
                    .strip_prefix("admin/")
                    .or_else(|| (trimmed == "admin").then_some(""))
                    .unwrap_or(trimmed);
                let mapped = if let Some(oauth_tail) = rest.strip_prefix("oauth/clients") {
                    format!("clients{oauth_tail}")
                } else {
                    rest.to_owned()
                };
                if mapped.is_empty() {
                    format!("{base}/realms/{realm}")
                } else {
                    format!("{base}/realms/{realm}/{mapped}")
                }
            }
            Self::LoopbackPort(port) => {
                let base = format!("{}://127.0.0.1:{port}", "http");
                if trimmed.is_empty() {
                    base
                } else {
                    format!("{base}/{trimmed}")
                }
            }
        }
    }
}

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
                .expect("local auth admin client"),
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
    ) -> Result<AuthAdminUpstream, StatusCode> {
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
        let (upstream, fallback_token, oidc_grant) = tokio::task::spawn_blocking(move || {
            if dir
                .join(format!("{target}_gotrue.shared"))
                .try_exists()
                .unwrap_or(true)
            {
                return Err(StatusCode::FORBIDDEN);
            }
            let env =
                read_tenant_env(&dir, &target).map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
            let runtime_mode = env
                .get("SUPACLOUD_AUTH_RUNTIME_MODE")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty());
            let engine = env
                .get("SUPACLOUD_AUTH_ENGINE")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty());
            let mode_allowed = matches!(runtime_mode, Some("local" | "owner" | "ferriskey"))
                || (runtime_mode.is_none() && matches!(engine, Some("ferriskey")));
            if !mode_allowed
                || env
                    .get("SUPACLOUD_AUTH_AUTHORITY_REF")
                    .map(|r| r.trim())
                    .filter(|r| !r.is_empty())
                    .is_some_and(|r| r != target)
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
            let upstream = resolve_tenant_auth_admin_upstream(&env, &target)
                .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
            let static_fk_tok = env
                .get("SUPACLOUD_FERRISKEY_ADMIN_TOKEN")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let oidc_grant = match (&upstream, &static_fk_tok) {
                (AuthAdminUpstream::FerrisKeyRealm { base_url, .. }, None) => {
                    extract_ferriskey_oidc_grant(&env, base_url)
                }
                _ => None,
            };
            let fallback_token = if let Some(fk_tok) = static_fk_tok {
                Some(fk_tok)
            } else if oidc_grant.is_some() {
                None
            } else if env.contains_key("JWT_KEYS") {
                Some(
                    sign_role_token(&env, &target, "service_role", now / 1000)
                        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?,
                )
            } else {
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
                Some(service.clone())
            };
            Ok((upstream, fallback_token, oidc_grant))
        })
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)??;
        let token = if let Some(ref grant) = oidc_grant {
            exchange_ferriskey_oidc_admin_token(&self.http, grant, now / 1000).await?
        } else {
            fallback_token.ok_or(StatusCode::SERVICE_UNAVAILABLE)?
        };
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
        Ok(upstream)
    }
}

pub(crate) fn resolve_tenant_ferriskey_realm<'a>(
    env: &'a BTreeMap<String, String>,
    project_ref: &'a str,
) -> &'a str {
    env.get("SUPACLOUD_FERRISKEY_REALM")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(project_ref)
}

pub(crate) fn resolve_tenant_ferriskey_base_url(env: &BTreeMap<String, String>) -> Option<String> {
    for key in ["SUPACLOUD_FERRISKEY_URL", "FERRISKEY_URL"] {
        if let Some(raw) = env
            .get(key)
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(raw.trim_end_matches('/').to_owned());
        }
    }
    if let Some(port) = env
        .get("SUPACLOUD_FERRISKEY_PORT")
        .and_then(|v| v.trim().parse::<u16>().ok())
        .filter(|p| *p != 0)
    {
        return Some(format!("{}://127.0.0.1:{port}", "http"));
    }
    None
}

fn resolve_tenant_auth_admin_upstream(
    env: &BTreeMap<String, String>,
    project_ref: &str,
) -> Option<AuthAdminUpstream> {
    if let Some(base_url) = resolve_tenant_ferriskey_base_url(env) {
        let realm = resolve_tenant_ferriskey_realm(env, project_ref).to_owned();
        return Some(AuthAdminUpstream::FerrisKeyRealm { base_url, realm });
    }
    for key in [
        "SUPACLOUD_INTERNAL_AUTH_PORT",
        "SUPACLOUD_INTERNAL_GOTRUE_PORT",
    ] {
        if let Some(port) = env
            .get(key)
            .and_then(|v| v.trim().parse::<u16>().ok())
            .filter(|p| *p != 0)
        {
            return Some(AuthAdminUpstream::LoopbackPort(port));
        }
    }
    None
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
    let fk_base = resolve_tenant_ferriskey_base_url(env);
    let realm = resolve_tenant_ferriskey_realm(env, project);
    let issuer = env
        .get("SUPACLOUD_FERRISKEY_ISSUER")
        .or_else(|| env.get("SUPACLOUD_AUTH_ISSUER"))
        .or_else(|| env.get("GOTRUE_JWT_ISS"))
        .filter(|s| !s.is_empty())
        .cloned()
        .or_else(|| {
            fk_base
                .as_ref()
                .map(|base| format!("{base}/realms/{realm}"))
        })
        .unwrap_or_else(|| format!("supacloud-{project}"));
    let claims = if fk_base.is_some() {
        json!({
            "role": role,
            "ref": project,
            "realm": realm,
            "aud": format!("{realm}-realm"),
            "iss": issuer.trim_end_matches('/'),
            "iat": now,
            "exp": now + 300
        })
    } else {
        json!({
            "role": role,
            "ref": project,
            "iss": issuer.trim_end_matches('/'),
            "iat": now,
            "exp": now + 300
        })
    };
    let der = secret.to_pkcs8_der().ok()?;
    encode(&header, &claims, &EncodingKey::from_ec_der(der.as_bytes())).ok()
}

#[derive(Debug, Clone)]
struct PendingFerrisKeyOidcAdminGrant {
    base_url: String,
    admin_realm: String,
    client_id: String,
    client_secret: Option<String>,
    username: String,
    password: Option<String>,
}

static DG_FERRISKEY_ADMIN_CACHE: std::sync::LazyLock<
    std::sync::Mutex<BTreeMap<String, (String, u64)>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(BTreeMap::new()));

fn extract_ferriskey_oidc_grant(
    env: &BTreeMap<String, String>,
    base_url: &str,
) -> Option<PendingFerrisKeyOidcAdminGrant> {
    let lookup = |keys: &[&str]| -> Option<String> {
        for k in keys {
            if let Some(v) = env.get(*k).map(String::as_str).map(str::trim) {
                if !v.is_empty() {
                    return Some(v.to_owned());
                }
            }
        }
        for k in keys {
            if let Ok(v) = std::env::var(k) {
                let t = v.trim();
                if !t.is_empty() {
                    return Some(t.to_owned());
                }
            }
        }
        None
    };
    let client_secret = lookup(&[
        "SUPACLOUD_FERRISKEY_ADMIN_CLIENT_SECRET",
        "FERRISKEY_ADMIN_CLIENT_SECRET",
    ]);
    let password = lookup(&[
        "SUPACLOUD_FERRISKEY_ADMIN_PASSWORD",
        "FERRISKEY_ADMIN_PASSWORD",
        "ADMIN_PASSWORD",
    ]);
    if client_secret.is_none() && password.is_none() {
        return None;
    }
    Some(PendingFerrisKeyOidcAdminGrant {
        base_url: base_url.trim_end_matches('/').to_owned(),
        admin_realm: lookup(&["SUPACLOUD_FERRISKEY_ADMIN_REALM", "FERRISKEY_ADMIN_REALM"])
            .unwrap_or_else(|| "master".to_owned()),
        client_id: lookup(&[
            "SUPACLOUD_FERRISKEY_ADMIN_CLIENT_ID",
            "FERRISKEY_ADMIN_CLIENT_ID",
        ])
        .unwrap_or_else(|| "admin-cli".to_owned()),
        client_secret,
        username: lookup(&[
            "SUPACLOUD_FERRISKEY_ADMIN_USERNAME",
            "FERRISKEY_ADMIN_USERNAME",
            "ADMIN_USERNAME",
        ])
        .unwrap_or_else(|| "admin".to_owned()),
        password,
    })
}

async fn exchange_ferriskey_oidc_admin_token(
    http: &reqwest::Client,
    grant: &PendingFerrisKeyOidcAdminGrant,
    now_secs: u64,
) -> Result<String, StatusCode> {
    let cache_key = format!(
        "{}|{}|{}|{}",
        grant.base_url, grant.admin_realm, grant.client_id, grant.username
    );
    if let Ok(guard) = DG_FERRISKEY_ADMIN_CACHE.lock() {
        if let Some((tok, exp)) = guard.get(&cache_key) {
            if *exp > now_secs.saturating_add(30) {
                return Ok(tok.clone());
            }
        }
    }
    let url = format!(
        "{}/realms/{}/protocol/openid-connect/token",
        grant.base_url, grant.admin_realm
    );
    let mut form: Vec<(&str, &str)> = Vec::with_capacity(5);
    if let Some(ref sec) = grant.client_secret {
        form.push(("grant_type", "client_credentials"));
        form.push(("client_id", grant.client_id.as_str()));
        form.push(("client_secret", sec.as_str()));
    } else {
        form.push(("grant_type", "password"));
        form.push(("client_id", grant.client_id.as_str()));
        form.push(("username", grant.username.as_str()));
        form.push(("password", grant.password.as_deref().unwrap_or("")));
        form.push(("scope", "openid"));
    }
    let resp = http
        .post(&url)
        .timeout(Duration::from_secs(6))
        .form(&form)
        .send()
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if !resp.status().is_success() {
        return Err(StatusCode::BAD_GATEWAY);
    }
    let body: Value = resp.json().await.map_err(|_| StatusCode::BAD_GATEWAY)?;
    let tok = body
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or(StatusCode::BAD_GATEWAY)?
        .to_owned();
    let ttl = body
        .get("expires_in")
        .and_then(Value::as_u64)
        .unwrap_or(300)
        .max(45);
    if let Ok(mut guard) = DG_FERRISKEY_ADMIN_CACHE.lock() {
        if guard.len() >= 128 {
            guard.clear();
        }
        guard.insert(cache_key, (tok.clone(), now_secs.saturating_add(ttl)));
    }
    Ok(tok)
}
