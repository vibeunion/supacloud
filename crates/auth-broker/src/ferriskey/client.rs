//! Upstream FerrisKey `v0.10.x` Realm/Admin HTTP client, master-realm OIDC admin token
//! exchange & auto-refresh, Aegis protocol mapper & Abyss domestic IdP live provisioning,
//! realm public `JWKS` synchronization, user upsert with preserved UUID `sub` & `bcrypt`
//! credentials, headless Abyss ES256 broker session minting, and RFC 8693 Token Exchange.

use super::FerrisKeyRealmEndpoints;
use axum::http::StatusCode;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;
use uuid::Uuid;

pub const DEFAULT_FERRISKEY_PORT: u16 = 3333;
pub const DEFAULT_FERRISKEY_ADMIN_REALM: &str = "master";
pub const DEFAULT_FERRISKEY_ADMIN_CLIENT_ID: &str = "admin-cli";
pub const RFC8693_TOKEN_EXCHANGE_GRANT: &str = "urn:ietf:params:oauth:grant-type:token-exchange";
pub const RFC8693_ACCESS_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:access_token";
pub const RFC8693_REFRESH_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:refresh_token";
pub(super) const FERRISKEY_HTTP_TIMEOUT: Duration = Duration::from_secs(8);
const ADMIN_TOKEN_REFRESH_MARGIN_SECS: u64 = 30;
const MAX_ADMIN_TOKEN_CACHE_ENTRIES: usize = 128;

#[derive(Debug, Clone)]
struct CachedAdminToken {
    access_token: String,
    expires_at_secs: u64,
}

static ADMIN_TOKEN_CACHE: LazyLock<Mutex<BTreeMap<String, CachedAdminToken>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

pub(super) fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
pub struct FerrisKeyBrokerError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

impl FerrisKeyBrokerError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }
}

/// Authentication material used by control-plane and data-gateway services to talk to
/// upstream Zero-Fork FerrisKey `v0.10.x` administrative REST endpoints.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FerrisKeyAdminCredentials {
    pub static_bearer_token: Option<String>,
    pub admin_realm: String,
    pub client_id: String,
    pub client_secret: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub fallback_bearer_token: Option<String>,
}

impl Default for FerrisKeyAdminCredentials {
    fn default() -> Self {
        Self {
            static_bearer_token: None,
            admin_realm: DEFAULT_FERRISKEY_ADMIN_REALM.to_owned(),
            client_id: DEFAULT_FERRISKEY_ADMIN_CLIENT_ID.to_owned(),
            client_secret: None,
            username: None,
            password: None,
            fallback_bearer_token: None,
        }
    }
}

impl FerrisKeyAdminCredentials {
    pub fn static_token(token: impl Into<String>) -> Self {
        let tok = token.into();
        Self {
            static_bearer_token: (!tok.trim().is_empty()).then(|| tok.trim().to_owned()),
            ..Self::default()
        }
    }

    pub fn from_map_and_env(
        map: Option<&BTreeMap<String, String>>,
        explicit_static_override: Option<&str>,
        fallback_bearer_token: Option<String>,
    ) -> Self {
        let lookup = |keys: &[&str]| -> Option<String> {
            if let Some(m) = map {
                for k in keys {
                    if let Some(v) = m.get(*k).map(String::as_str).map(str::trim) {
                        if !v.is_empty() {
                            return Some(v.to_owned());
                        }
                    }
                }
            }
            for k in keys {
                if let Ok(v) = std::env::var(k) {
                    let trimmed = v.trim();
                    if !trimmed.is_empty() {
                        return Some(trimmed.to_owned());
                    }
                }
            }
            None
        };

        let static_bearer_token = explicit_static_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| lookup(&["SUPACLOUD_FERRISKEY_ADMIN_TOKEN", "FERRISKEY_ADMIN_TOKEN"]));

        let admin_realm = lookup(&["SUPACLOUD_FERRISKEY_ADMIN_REALM", "FERRISKEY_ADMIN_REALM"])
            .unwrap_or_else(|| DEFAULT_FERRISKEY_ADMIN_REALM.to_owned());
        let client_id = lookup(&[
            "SUPACLOUD_FERRISKEY_ADMIN_CLIENT_ID",
            "FERRISKEY_ADMIN_CLIENT_ID",
        ])
        .unwrap_or_else(|| DEFAULT_FERRISKEY_ADMIN_CLIENT_ID.to_owned());
        let client_secret = lookup(&[
            "SUPACLOUD_FERRISKEY_ADMIN_CLIENT_SECRET",
            "FERRISKEY_ADMIN_CLIENT_SECRET",
        ]);
        let password = lookup(&[
            "SUPACLOUD_FERRISKEY_ADMIN_PASSWORD",
            "FERRISKEY_ADMIN_PASSWORD",
            "ADMIN_PASSWORD",
        ]);
        let username = lookup(&[
            "SUPACLOUD_FERRISKEY_ADMIN_USERNAME",
            "FERRISKEY_ADMIN_USERNAME",
            "ADMIN_USERNAME",
        ])
        .or_else(|| password.is_some().then(|| "admin".to_owned()));

        Self {
            static_bearer_token,
            admin_realm,
            client_id,
            client_secret,
            username,
            password,
            fallback_bearer_token: fallback_bearer_token
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
        }
    }

    pub fn uses_dynamic_oidc_grant(&self) -> bool {
        self.static_bearer_token.is_none()
            && (self.client_secret.is_some()
                || (self.username.is_some() && self.password.is_some()))
    }

    fn cache_key(&self, base_url: &str) -> String {
        let mut h = Sha256::new();
        h.update(base_url.trim_end_matches('/').as_bytes());
        h.update(b"\0");
        h.update(self.admin_realm.as_bytes());
        h.update(b"\0");
        h.update(self.client_id.as_bytes());
        h.update(b"\0");
        if let Some(ref sec) = self.client_secret {
            h.update(b"cc:");
            h.update(sec.as_bytes());
        } else {
            h.update(b"pw:");
            h.update(self.username.as_deref().unwrap_or("").as_bytes());
            h.update(b":");
            h.update(self.password.as_deref().unwrap_or("").as_bytes());
        }
        hex::encode(h.finalize())
    }
}

pub fn invalidate_cached_ferriskey_admin_token(base_url: &str, creds: &FerrisKeyAdminCredentials) {
    let key = creds.cache_key(base_url);
    ADMIN_TOKEN_CACHE.lock().remove(&key);
}

pub async fn resolve_or_exchange_ferriskey_admin_token(
    http: &reqwest::Client,
    base_url: &str,
    creds: &FerrisKeyAdminCredentials,
    force_refresh: bool,
) -> Result<String, FerrisKeyBrokerError> {
    if let Some(ref tok) = creds.static_bearer_token {
        return Ok(tok.clone());
    }
    if !creds.uses_dynamic_oidc_grant() {
        return creds.fallback_bearer_token.clone().ok_or_else(|| {
            FerrisKeyBrokerError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "FERRISKEY_ADMIN_CREDENTIALS_MISSING",
                "FerrisKey admin OIDC credentials (FERRISKEY_ADMIN_PASSWORD or SUPACLOUD_FERRISKEY_ADMIN_TOKEN) are not configured",
            )
        });
    }

    let cache_key = creds.cache_key(base_url);
    let now = now_epoch_secs();
    if !force_refresh {
        if let Some(cached) = ADMIN_TOKEN_CACHE.lock().get(&cache_key).cloned() {
            if cached.expires_at_secs > now.saturating_add(ADMIN_TOKEN_REFRESH_MARGIN_SECS) {
                return Ok(cached.access_token);
            }
        }
    }

    let clean_base = base_url.trim().trim_end_matches('/');
    let token_url = format!(
        "{clean_base}/realms/{}/protocol/openid-connect/token",
        creds.admin_realm.trim()
    );
    let mut form: Vec<(&str, &str)> = Vec::with_capacity(5);
    if let Some(ref secret) = creds.client_secret {
        form.push(("grant_type", "client_credentials"));
        form.push(("client_id", creds.client_id.as_str()));
        form.push(("client_secret", secret.as_str()));
    } else {
        form.push(("grant_type", "password"));
        form.push(("client_id", creds.client_id.as_str()));
        form.push(("username", creds.username.as_deref().unwrap_or("admin")));
        form.push(("password", creds.password.as_deref().unwrap_or("")));
        form.push(("scope", "openid"));
    }

    let resp = http
        .post(&token_url)
        .timeout(FERRISKEY_HTTP_TIMEOUT)
        .form(&form)
        .send()
        .await
        .map_err(|e| {
            FerrisKeyBrokerError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "FERRISKEY_ADMIN_TOKEN_UNAVAILABLE",
                format!("Failed to reach FerrisKey master token endpoint: {e}"),
            )
        })?;
    if !resp.status().is_success() {
        let st = resp.status();
        return Err(FerrisKeyBrokerError::new(
            StatusCode::BAD_GATEWAY,
            "FERRISKEY_ADMIN_AUTH_FAILED",
            format!("FerrisKey master OIDC token exchange failed with HTTP {st}"),
        ));
    }
    let body: Value = resp.json().await.map_err(|e| {
        FerrisKeyBrokerError::new(
            StatusCode::BAD_GATEWAY,
            "FERRISKEY_ADMIN_INVALID_TOKEN_JSON",
            format!("FerrisKey master token endpoint returned invalid JSON: {e}"),
        )
    })?;
    let access_token = body
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_ADMIN_TOKEN_MISSING",
                "FerrisKey master token response did not include access_token",
            )
        })?
        .to_owned();
    let expires_in = body
        .get("expires_in")
        .and_then(Value::as_u64)
        .unwrap_or(300)
        .max(45);

    let mut guard = ADMIN_TOKEN_CACHE.lock();
    if guard.len() >= MAX_ADMIN_TOKEN_CACHE_ENTRIES && !guard.contains_key(&cache_key) {
        guard.retain(|_, v| v.expires_at_secs > now);
        if guard.len() >= MAX_ADMIN_TOKEN_CACHE_ENTRIES {
            if let Some(first_key) = guard.keys().next().cloned() {
                guard.remove(&first_key);
            }
        }
    }
    guard.insert(
        cache_key,
        CachedAdminToken {
            access_token: access_token.clone(),
            expires_at_secs: now.saturating_add(expires_in),
        },
    );
    Ok(access_token)
}

pub fn sanitize_ferriskey_public_jwks(raw_jwks: &Value) -> Option<Value> {
    let items = raw_jwks
        .get("keys")
        .and_then(Value::as_array)
        .or_else(|| raw_jwks.as_array())?;
    let mut clean_keys = Vec::new();
    let mut seen_kids = BTreeSet::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(kty) = obj.get("kty").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if !matches!(kty, "EC" | "RSA" | "OKP") {
            continue;
        }
        if obj
            .get("use")
            .and_then(Value::as_str)
            .is_some_and(|u| u.trim().eq_ignore_ascii_case("enc"))
        {
            continue;
        }
        let crv = obj.get("crv").and_then(Value::as_str).map(str::trim);
        let Some(alg) = obj
            .get("alg")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(match (kty, crv) {
                ("EC", Some("P-256") | None) => Some("ES256"),
                ("RSA", _) => Some("RS256"),
                ("OKP", Some("Ed25519") | None) => Some("EdDSA"),
                _ => None,
            })
        else {
            continue;
        };
        if !matches!(alg, "ES256" | "RS256" | "EdDSA") {
            continue;
        }
        let coords_ok = match kty {
            "EC" => {
                obj.get("x")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                    && obj
                        .get("y")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
            }
            "RSA" => {
                obj.get("n")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                    && obj
                        .get("e")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
            }
            "OKP" => obj
                .get("x")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty()),
            _ => false,
        };
        if !coords_ok {
            continue;
        }
        let mut clean = Map::new();
        clean.insert("kty".to_owned(), Value::String(kty.to_owned()));
        clean.insert("alg".to_owned(), Value::String(alg.to_owned()));
        for field in ["crv", "use", "kid", "x", "y", "n", "e", "key_ops"] {
            if let Some(val) = obj.get(field) {
                if !val.is_null() {
                    clean.insert(field.to_owned(), val.clone());
                }
            }
        }
        if !clean.contains_key("kid") {
            let digest = Sha256::digest(
                serde_json::to_vec(&Value::Object(clean.clone()))
                    .unwrap_or_default()
                    .as_slice(),
            );
            clean.insert(
                "kid".to_owned(),
                Value::String(hex::encode(digest)[..16].to_owned()),
            );
        }
        let kid = clean
            .get("kid")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        if seen_kids.insert(kid) {
            clean_keys.push(Value::Object(clean));
        }
    }
    (!clean_keys.is_empty()).then(|| json!({ "keys": clean_keys }))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FerrisKeyRealmSettingsSpec {
    pub user_registration_enabled: bool,
    pub forgot_password_enabled: bool,
    pub remember_me_enabled: bool,
    pub magic_link_enabled: bool,
    pub magic_link_ttl: u32,
    pub passkey_enabled: bool,
    pub require_mfa: bool,
    pub email_verification_enabled: bool,
    pub default_signing_algorithm: String,
    pub access_token_lifetime: u32,
    pub refresh_token_lifetime: u32,
    pub dcr_enabled: bool,
    pub cimd_enabled: bool,
    pub default_locale: String,
    pub supported_locales: Vec<String>,
}

impl Default for FerrisKeyRealmSettingsSpec {
    fn default() -> Self {
        Self {
            user_registration_enabled: true,
            forgot_password_enabled: true,
            remember_me_enabled: true,
            magic_link_enabled: true,
            magic_link_ttl: 900,
            passkey_enabled: true,
            require_mfa: false,
            email_verification_enabled: false,
            default_signing_algorithm: "ES256".to_owned(),
            access_token_lifetime: 3600,
            refresh_token_lifetime: 2_592_000,
            dcr_enabled: true,
            cimd_enabled: true,
            default_locale: "zh-CN".to_owned(),
            supported_locales: vec!["zh-CN".to_owned(), "en".to_owned()],
        }
    }
}

fn default_protocol_oidc() -> String {
    "openid-connect".to_owned()
}

fn default_true_bool() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FerrisKeyClientSpec {
    pub client_id: String,
    pub name: String,
    pub client_type: String,
    pub public_client: bool,
    #[serde(default = "default_true_bool")]
    pub enabled: bool,
    #[serde(default = "default_protocol_oidc")]
    pub protocol: String,
    pub direct_access_grants_enabled: bool,
    pub service_account_enabled: bool,
    pub service_accounts_enabled: bool,
    pub token_exchange_enabled: bool,
    pub require_pkce: bool,
    pub consent_required: bool,
    pub redirect_uris: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FerrisKeyAegisMapperSpec {
    pub name: String,
    pub mapper_type: String,
    pub config: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FerrisKeyProvisionBlueprint {
    pub realm: String,
    pub settings: FerrisKeyRealmSettingsSpec,
    pub public_web_client: FerrisKeyClientSpec,
    pub confidential_broker_client: FerrisKeyClientSpec,
    pub aegis_protocol_mappers: Vec<FerrisKeyAegisMapperSpec>,
    pub webhook_endpoint: String,
    pub webhook_events: Vec<String>,
}

impl FerrisKeyProvisionBlueprint {
    pub fn for_project(
        project_ref: &str,
        allowed_redirect_uris: Vec<String>,
        webhook_endpoint: impl Into<String>,
    ) -> Self {
        let realm = project_ref.trim().to_owned();
        let redirects = if allowed_redirect_uris.is_empty() {
            vec!["/*".to_owned()]
        } else {
            allowed_redirect_uris
        };
        Self {
            public_web_client: FerrisKeyClientSpec {
                client_id: format!("{realm}-web"),
                name: format!("SupaCloud {realm} Public PKCE Client"),
                client_type: "public".to_owned(),
                public_client: true,
                enabled: true,
                protocol: "openid-connect".to_owned(),
                direct_access_grants_enabled: false,
                service_account_enabled: false,
                service_accounts_enabled: false,
                token_exchange_enabled: false,
                require_pkce: true,
                consent_required: false,
                redirect_uris: redirects,
            },
            confidential_broker_client: FerrisKeyClientSpec {
                client_id: format!("{realm}-supacloud-broker"),
                name: format!("SupaCloud {realm} Auth Broker"),
                client_type: "confidential".to_owned(),
                public_client: false,
                enabled: true,
                protocol: "openid-connect".to_owned(),
                direct_access_grants_enabled: false,
                service_account_enabled: true,
                service_accounts_enabled: true,
                token_exchange_enabled: true,
                require_pkce: false,
                consent_required: false,
                redirect_uris: Vec::new(),
            },
            aegis_protocol_mappers: vec![
                FerrisKeyAegisMapperSpec {
                    name: "supacloud-rls-role".to_owned(),
                    mapper_type: "oidc-hardcoded-claim-mapper".to_owned(),
                    config: json!({
                        "claim.name": "role",
                        "claim.value": "authenticated",
                        "jsonType.label": "String",
                        "access.token.claim": "true",
                        "id.token.claim": "true"
                    }),
                },
                FerrisKeyAegisMapperSpec {
                    name: "supacloud-rls-project-ref".to_owned(),
                    mapper_type: "oidc-hardcoded-claim-mapper".to_owned(),
                    config: json!({
                        "claim.name": "ref",
                        "claim.value": realm,
                        "jsonType.label": "String",
                        "access.token.claim": "true",
                        "id.token.claim": "true"
                    }),
                },
                FerrisKeyAegisMapperSpec {
                    name: "supacloud-rls-user-metadata".to_owned(),
                    mapper_type: "oidc-usermodel-attribute-mapper".to_owned(),
                    config: json!({
                        "user.attribute": "user_metadata",
                        "claim.name": "user_metadata",
                        "jsonType.label": "JSON",
                        "access.token.claim": "true",
                        "id.token.claim": "true"
                    }),
                },
                FerrisKeyAegisMapperSpec {
                    name: "supacloud-rls-app-metadata".to_owned(),
                    mapper_type: "oidc-usermodel-attribute-mapper".to_owned(),
                    config: json!({
                        "user.attribute": "app_metadata",
                        "claim.name": "app_metadata",
                        "jsonType.label": "JSON",
                        "access.token.claim": "true",
                        "id.token.claim": "true"
                    }),
                },
            ],
            webhook_endpoint: webhook_endpoint.into(),
            webhook_events: vec![
                "user.created".to_owned(),
                "user.updated".to_owned(),
                "user.deleted".to_owned(),
                "user.email_verified".to_owned(),
                "user.bulk_deleted".to_owned(),
            ],
            realm,
            settings: FerrisKeyRealmSettingsSpec::default(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ProvisionedFerrisKeyRealm {
    pub receipt: Value,
    pub public_client_uuid: Option<String>,
    pub broker_client_uuid: Option<String>,
    pub broker_client_secret: Option<String>,
    pub webhook_secret: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FerrisKeyUserUpsertInput {
    pub preserved_id: Option<Uuid>,
    pub username: String,
    pub email: Option<String>,
    pub email_verified: bool,
    pub phone: Option<String>,
    pub phone_verified: bool,
    pub firstname: Option<String>,
    pub lastname: Option<String>,
    pub enabled: bool,
    pub user_metadata: Value,
    pub app_metadata: Value,
}

fn unwrap_data_envelope(val: Value) -> Value {
    match val {
        Value::Object(mut map) => {
            if let Some(inner @ Value::Object(_)) = map.remove("data") {
                inner
            } else {
                Value::Object(map)
            }
        }
        other => other,
    }
}

#[derive(Clone)]
pub struct FerrisKeyBrokerClient {
    pub(super) http: reqwest::Client,
    pub endpoints: FerrisKeyRealmEndpoints,
    pub(super) admin_creds: FerrisKeyAdminCredentials,
}

impl FerrisKeyBrokerClient {
    pub fn new(
        http: reqwest::Client,
        endpoints: FerrisKeyRealmEndpoints,
        admin_bearer_token: impl Into<String>,
    ) -> Self {
        Self::with_admin_credentials(
            http,
            endpoints,
            FerrisKeyAdminCredentials::static_token(admin_bearer_token),
        )
    }

    pub fn with_admin_credentials(
        http: reqwest::Client,
        endpoints: FerrisKeyRealmEndpoints,
        admin_creds: FerrisKeyAdminCredentials,
    ) -> Self {
        Self {
            http,
            endpoints,
            admin_creds,
        }
    }

    async fn send_admin<F>(
        &self,
        unavailable_msg: &'static str,
        build: F,
    ) -> Result<reqwest::Response, FerrisKeyBrokerError>
    where
        F: Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder,
    {
        let tok = resolve_or_exchange_ferriskey_admin_token(
            &self.http,
            &self.endpoints.base_url,
            &self.admin_creds,
            false,
        )
        .await?;
        let resp = build(&self.http, &tok)
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .send()
            .await
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_UNAVAILABLE",
                    format!("{unavailable_msg}: {e}"),
                )
            })?;
        if resp.status() == StatusCode::UNAUTHORIZED && self.admin_creds.uses_dynamic_oidc_grant() {
            invalidate_cached_ferriskey_admin_token(&self.endpoints.base_url, &self.admin_creds);
            let fresh = resolve_or_exchange_ferriskey_admin_token(
                &self.http,
                &self.endpoints.base_url,
                &self.admin_creds,
                true,
            )
            .await?;
            return build(&self.http, &fresh)
                .timeout(FERRISKEY_HTTP_TIMEOUT)
                .send()
                .await
                .map_err(|e| {
                    FerrisKeyBrokerError::new(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "FERRISKEY_UNAVAILABLE",
                        format!("{unavailable_msg}: {e}"),
                    )
                });
        }
        Ok(resp)
    }

    pub async fn fetch_realm_public_jwks(&self) -> Result<Value, FerrisKeyBrokerError> {
        let resp = self
            .http
            .get(self.endpoints.certs_jwks_url())
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .send()
            .await
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_JWKS_UNAVAILABLE",
                    format!("Failed to fetch FerrisKey realm JWKS: {e}"),
                )
            })?;
        if !resp.status().is_success() {
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_JWKS_FETCH_FAILED",
                format!(
                    "FerrisKey realm certs endpoint returned HTTP {}",
                    resp.status()
                ),
            ));
        }
        let raw: Value = resp.json().await.map_err(|e| {
            FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_JWKS_INVALID_JSON",
                format!("FerrisKey realm certs returned invalid JSON: {e}"),
            )
        })?;
        sanitize_ferriskey_public_jwks(&raw).ok_or_else(|| {
            FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_JWKS_EMPTY",
                "FerrisKey realm certs contained no usable asymmetric public verification keys",
            )
        })
    }

    pub async fn sync_aegis_protocol_mappers(
        &self,
        mappers: &[FerrisKeyAegisMapperSpec],
    ) -> Result<usize, FerrisKeyBrokerError> {
        let (count, _) = self
            .sync_aegis_protocol_mappers_returning_scope(mappers)
            .await?;
        Ok(count)
    }

    async fn sync_aegis_protocol_mappers_returning_scope(
        &self,
        mappers: &[FerrisKeyAegisMapperSpec],
    ) -> Result<(usize, Option<String>), FerrisKeyBrokerError> {
        if mappers.is_empty() {
            return Ok((0, None));
        }
        let scopes_url = format!(
            "{}/realms/{}/client-scopes",
            self.endpoints.base_url, self.endpoints.realm
        );
        let scopes_resp = self
            .send_admin("Failed to list FerrisKey client scopes", |http, tok| {
                http.get(&scopes_url).bearer_auth(tok)
            })
            .await?;

        let mut scope_id: Option<String> = None;
        let mut existing_mapper_names = BTreeSet::new();
        if scopes_resp.status().is_success() {
            if let Ok(body) = scopes_resp.json::<Value>().await {
                let list = body
                    .as_array()
                    .or_else(|| body.get("data").and_then(Value::as_array))
                    .cloned()
                    .unwrap_or_default();
                if let Some(found) = list
                    .iter()
                    .find(|s| {
                        matches!(
                            s.get("name").and_then(Value::as_str),
                            Some("profile" | "supacloud-rls")
                        )
                    })
                    .or_else(|| list.first())
                {
                    scope_id = found
                        .get("id")
                        .or_else(|| found.get("name"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .map(str::to_owned);
                    if let Some(arr) = found
                        .get("protocol_mappers")
                        .or_else(|| found.get("protocolMappers"))
                        .and_then(Value::as_array)
                    {
                        for m in arr {
                            if let Some(n) = m.get("name").and_then(Value::as_str) {
                                existing_mapper_names.insert(n.to_owned());
                            }
                        }
                    }
                }
            }
        }
        if scope_id.is_none() {
            let create_scope = self
                .send_admin("Failed to create FerrisKey client scope", |http, tok| {
                    http.post(&scopes_url).bearer_auth(tok).json(&json!({
                        "name": "supacloud-rls",
                        "description": "SupaCloud PostgreSQL RLS JWT claims scope",
                        "protocol": "openid-connect",
                        "is_default": true,
                        "default_scope": true,
                    }))
                })
                .await?;
            if create_scope.status().is_success() {
                if let Ok(created) = create_scope.json::<Value>().await {
                    let unwrapped = unwrap_data_envelope(created);
                    scope_id = unwrapped
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .map(str::to_owned);
                }
            }
        }
        let target_scope = scope_id.clone().unwrap_or_else(|| "profile".to_owned());
        let mappers_url = self.endpoints.client_scope_mappers_url(&target_scope);
        let mut synced = 0usize;
        for mapper in mappers {
            if existing_mapper_names.contains(&mapper.name) {
                synced += 1;
                continue;
            }
            let resp = self
                .send_admin(
                    "Failed to provision FerrisKey Aegis protocol mapper",
                    |http, tok| http.post(&mappers_url).bearer_auth(tok).json(mapper),
                )
                .await?;
            let code = resp.status().as_u16();
            if !resp.status().is_success() && code != 409 {
                return Err(FerrisKeyBrokerError::new(
                    StatusCode::BAD_GATEWAY,
                    "FERRISKEY_PROTOCOL_MAPPER_SYNC_FAILED",
                    format!(
                        "FerrisKey protocol mapper '{}' POST returned HTTP {}",
                        mapper.name,
                        resp.status()
                    ),
                ));
            }
            synced += 1;
        }
        Ok((synced, Some(target_scope)))
    }

    pub async fn sync_abyss_identity_providers(
        &self,
        providers: &[Value],
    ) -> Result<usize, FerrisKeyBrokerError> {
        let base_idp_url = self.endpoints.identity_providers_url();
        let mut synced = 0usize;
        for provider in providers {
            let Some(alias) = provider
                .get("alias")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let enabled = provider
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let has_upstream_client = provider
                .pointer("/config/upstream_app_id")
                .or_else(|| provider.pointer("/config/client_id"))
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty());
            if !enabled && !has_upstream_client {
                continue;
            }
            let post_resp = self
                .send_admin(
                    "Failed to register FerrisKey Abyss identity provider",
                    |http, tok| http.post(&base_idp_url).bearer_auth(tok).json(provider),
                )
                .await?;
            if post_resp.status().as_u16() == 409 {
                let put_url = format!("{base_idp_url}/{alias}");
                let put_resp = self
                    .send_admin(
                        "Failed to update FerrisKey Abyss identity provider",
                        |http, tok| http.put(&put_url).bearer_auth(tok).json(provider),
                    )
                    .await?;
                if !put_resp.status().is_success() {
                    return Err(FerrisKeyBrokerError::new(
                        StatusCode::BAD_GATEWAY,
                        "FERRISKEY_ABYSS_IDP_SYNC_FAILED",
                        format!(
                            "FerrisKey identity provider '{alias}' PUT returned HTTP {}",
                            put_resp.status()
                        ),
                    ));
                }
            } else if !post_resp.status().is_success() {
                return Err(FerrisKeyBrokerError::new(
                    StatusCode::BAD_GATEWAY,
                    "FERRISKEY_ABYSS_IDP_SYNC_FAILED",
                    format!(
                        "FerrisKey identity provider '{alias}' POST returned HTTP {}",
                        post_resp.status()
                    ),
                ));
            }
            synced += 1;
        }
        Ok(synced)
    }

    pub async fn ensure_realm_provisioned(
        &self,
        blueprint: &FerrisKeyProvisionBlueprint,
        webhook_secret: &str,
    ) -> Result<Value, FerrisKeyBrokerError> {
        self.ensure_realm_provisioned_with_providers(blueprint, webhook_secret, &[])
            .await
    }

    pub async fn ensure_realm_provisioned_with_providers(
        &self,
        blueprint: &FerrisKeyProvisionBlueprint,
        webhook_secret: &str,
        abyss_providers: &[Value],
    ) -> Result<Value, FerrisKeyBrokerError> {
        let full = self
            .ensure_realm_provisioned_full(blueprint, webhook_secret, abyss_providers)
            .await?;
        Ok(full.receipt)
    }

    async fn resolve_existing_client_uuid_and_secret(
        &self,
        wanted_client_id: &str,
        fetch_secret: bool,
    ) -> (Option<String>, Option<String>) {
        let clients_url = self.endpoints.clients_url();
        let Ok(list_resp) = self
            .send_admin("Failed to list FerrisKey clients", |http, tok| {
                http.get(&clients_url).bearer_auth(tok)
            })
            .await
        else {
            return (None, None);
        };
        if !list_resp.status().is_success() {
            return (None, None);
        }
        let Ok(body) = list_resp.json::<Value>().await else {
            return (None, None);
        };
        let arr = body
            .as_array()
            .or_else(|| body.get("data").and_then(Value::as_array))
            .cloned()
            .unwrap_or_default();
        let Some(found) = arr
            .into_iter()
            .find(|c| c.get("client_id").and_then(Value::as_str) == Some(wanted_client_id))
        else {
            return (None, None);
        };
        let uuid_opt = found
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| Uuid::parse_str(s).is_ok())
            .map(str::to_owned);
        let inline_secret = found
            .get("client_secret")
            .or_else(|| found.get("secret"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if inline_secret.is_some() || !fetch_secret {
            return (uuid_opt, inline_secret);
        }
        if let Some(ref cuuid) = uuid_opt {
            let sec_url = format!("{clients_url}/{cuuid}/client-secret");
            if let Ok(sec_resp) = self
                .send_admin("Failed to fetch FerrisKey client secret", |http, tok| {
                    http.get(&sec_url).bearer_auth(tok)
                })
                .await
            {
                if sec_resp.status().is_success() {
                    if let Ok(sec_val) = sec_resp.json::<Value>().await {
                        let unwrapped = unwrap_data_envelope(sec_val);
                        let sec = unwrapped
                            .get("secret")
                            .or_else(|| unwrapped.get("client_secret"))
                            .or_else(|| unwrapped.get("value"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                        return (uuid_opt, sec);
                    }
                }
            }
        }
        (uuid_opt, None)
    }

    pub async fn ensure_realm_provisioned_full(
        &self,
        blueprint: &FerrisKeyProvisionBlueprint,
        webhook_secret: &str,
        abyss_providers: &[Value],
    ) -> Result<ProvisionedFerrisKeyRealm, FerrisKeyBrokerError> {
        let master_realms_url = format!("{}/realms", self.endpoints.base_url);
        let create_payload = json!({
            "name": blueprint.realm,
            "display_name": format!("SupaCloud Project {}", blueprint.realm),
        });
        let create_resp = self
            .send_admin("Failed to reach FerrisKey /realms", |http, tok| {
                http.post(&master_realms_url)
                    .bearer_auth(tok)
                    .json(&create_payload)
            })
            .await?;
        if !create_resp.status().is_success() && create_resp.status().as_u16() != 409 {
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_REALM_CREATE_FAILED",
                format!(
                    "FerrisKey realm creation failed with HTTP {}",
                    create_resp.status()
                ),
            ));
        }

        let settings_url = self.endpoints.realm_settings_url();
        let settings_resp = self
            .send_admin(
                "Failed to configure FerrisKey realm settings",
                |http, tok| {
                    http.put(&settings_url)
                        .bearer_auth(tok)
                        .json(&blueprint.settings)
                },
            )
            .await?;
        if !settings_resp.status().is_success() {
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_REALM_SETTINGS_FAILED",
                format!(
                    "FerrisKey realm settings PUT returned HTTP {}",
                    settings_resp.status()
                ),
            ));
        }

        let clients_url = self.endpoints.clients_url();
        let mut public_client_uuid: Option<String> = None;
        let mut broker_client_uuid: Option<String> = None;
        let mut broker_client_secret: Option<String> = None;

        for (idx, client_spec) in [
            &blueprint.public_web_client,
            &blueprint.confidential_broker_client,
        ]
        .into_iter()
        .enumerate()
        {
            let is_broker = idx == 1;
            let post_client = self
                .send_admin("Failed to register FerrisKey OIDC client", |http, tok| {
                    http.post(&clients_url).bearer_auth(tok).json(client_spec)
                })
                .await?;
            let (resolved_uuid, resolved_secret) = if post_client.status().as_u16() == 409 {
                let (existing_uuid, existing_sec) = self
                    .resolve_existing_client_uuid_and_secret(&client_spec.client_id, is_broker)
                    .await;
                if existing_uuid.is_none() {
                    let put_client_url = format!("{clients_url}/{}", client_spec.client_id);
                    let _ = self
                        .send_admin("Failed to update FerrisKey OIDC client", |http, tok| {
                            http.put(&put_client_url).bearer_auth(tok).json(client_spec)
                        })
                        .await;
                }
                (existing_uuid, existing_sec)
            } else if !post_client.status().is_success() {
                return Err(FerrisKeyBrokerError::new(
                    StatusCode::BAD_GATEWAY,
                    "FERRISKEY_CLIENT_PROVISION_FAILED",
                    format!(
                        "FerrisKey client '{}' POST returned HTTP {}",
                        client_spec.client_id,
                        post_client.status()
                    ),
                ));
            } else {
                let created_json = post_client
                    .json::<Value>()
                    .await
                    .unwrap_or_else(|_| json!({}));
                let unwrapped = unwrap_data_envelope(created_json);
                let cuuid = unwrapped
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| Uuid::parse_str(s).is_ok())
                    .map(str::to_owned);
                let csec = unwrapped
                    .get("client_secret")
                    .or_else(|| unwrapped.get("secret"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                (cuuid, csec)
            };

            if let Some(ref cuuid) = resolved_uuid {
                let redirects_url = format!("{clients_url}/{cuuid}/redirects");
                for uri in &client_spec.redirect_uris {
                    if uri.trim().is_empty() {
                        continue;
                    }
                    let _ = self
                        .send_admin("Failed to register FerrisKey redirect URI", |http, tok| {
                            http.post(&redirects_url).bearer_auth(tok).json(&json!({
                                "value": uri,
                                "enabled": true,
                            }))
                        })
                        .await;
                }
            }

            if is_broker {
                broker_client_uuid = resolved_uuid;
                broker_client_secret = resolved_secret;
            } else {
                public_client_uuid = resolved_uuid;
            }
        }

        let mut rotated_webhook_secret: Option<String> = None;
        if !blueprint.webhook_endpoint.trim().is_empty() {
            let webhooks_url = self.endpoints.webhooks_url();
            let wh_payload = json!({
                "name": format!("supacloud-auth-projection-{}", blueprint.realm),
                "endpoint": blueprint.webhook_endpoint,
                "subscribers": blueprint.webhook_events,
                "secret": webhook_secret,
                "enabled": true
            });
            let wh_resp = self
                .send_admin(
                    "Failed to register FerrisKey signed webhook",
                    |http, tok| http.post(&webhooks_url).bearer_auth(tok).json(&wh_payload),
                )
                .await?;
            if !wh_resp.status().is_success() && wh_resp.status().as_u16() != 409 {
                return Err(FerrisKeyBrokerError::new(
                    StatusCode::BAD_GATEWAY,
                    "FERRISKEY_WEBHOOK_PROVISION_FAILED",
                    format!("FerrisKey webhook POST returned HTTP {}", wh_resp.status()),
                ));
            }
            if wh_resp.status().is_success() {
                if let Ok(wh_json) = wh_resp.json::<Value>().await {
                    let unwrapped = unwrap_data_envelope(wh_json);
                    if let Some(wh_id) = unwrapped
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| Uuid::parse_str(s).is_ok())
                    {
                        let rotate_url = format!("{webhooks_url}/{wh_id}/secret/rotate");
                        if let Ok(rot_resp) = self
                            .send_admin("Failed to rotate FerrisKey webhook secret", |http, tok| {
                                http.post(&rotate_url).bearer_auth(tok)
                            })
                            .await
                        {
                            if rot_resp.status().is_success() {
                                if let Ok(rot_json) = rot_resp.json::<Value>().await {
                                    let rot_unwrapped = unwrap_data_envelope(rot_json);
                                    rotated_webhook_secret = rot_unwrapped
                                        .get("secret")
                                        .and_then(Value::as_str)
                                        .filter(|s| !s.is_empty())
                                        .map(str::to_owned);
                                }
                            }
                        }
                    }
                }
            }
        }

        let (mappers_synced, scope_id_opt) = self
            .sync_aegis_protocol_mappers_returning_scope(&blueprint.aegis_protocol_mappers)
            .await?;
        if let Some(ref scope_id) = scope_id_opt {
            if Uuid::parse_str(scope_id).is_ok() {
                for cuuid in [&public_client_uuid, &broker_client_uuid]
                    .into_iter()
                    .flatten()
                {
                    let assign_url =
                        format!("{clients_url}/{cuuid}/default-client-scopes/{scope_id}");
                    let _ = self
                        .send_admin(
                            "Failed to assign FerrisKey default client scope",
                            |http, tok| http.put(&assign_url).bearer_auth(tok),
                        )
                        .await;
                }
            }
        }

        let abyss_synced = self.sync_abyss_identity_providers(abyss_providers).await?;
        let realm_jwks = self.fetch_realm_public_jwks().await.ok();

        let receipt = json!({
            "realm": blueprint.realm,
            "issuer": self.endpoints.issuer(),
            "jwks_uri": self.endpoints.certs_jwks_url(),
            "jwt_jwks": realm_jwks,
            "public_client_id": blueprint.public_web_client.client_id,
            "broker_client_id": blueprint.confidential_broker_client.client_id,
            "mappers_synced": mappers_synced,
            "abyss_providers_synced": abyss_synced,
        });
        Ok(ProvisionedFerrisKeyRealm {
            receipt,
            public_client_uuid,
            broker_client_uuid,
            broker_client_secret,
            webhook_secret: rotated_webhook_secret,
        })
    }

    pub async fn set_realm_enabled(&self, enabled: bool) -> Result<Value, FerrisKeyBrokerError> {
        let realm_url = self.endpoints.realm_url();
        let payload = json!({
            "name": self.endpoints.realm,
            "enabled": enabled,
        });
        let resp = self
            .send_admin("Failed to update FerrisKey realm state", |http, tok| {
                http.put(&realm_url).bearer_auth(tok).json(&payload)
            })
            .await?;
        if !resp.status().is_success() {
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_REALM_STATE_UPDATE_FAILED",
                format!("FerrisKey realm state PUT returned HTTP {}", resp.status()),
            ));
        }
        Ok(json!({
            "realm": self.endpoints.realm,
            "enabled": enabled,
        }))
    }

    pub async fn delete_realm(&self) -> Result<(), FerrisKeyBrokerError> {
        let realm_url = self.endpoints.realm_url();
        let resp = self
            .send_admin("Failed to delete FerrisKey realm", |http, tok| {
                http.delete(&realm_url).bearer_auth(tok)
            })
            .await?;
        if !resp.status().is_success() && resp.status() != StatusCode::NOT_FOUND {
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_REALM_DELETE_FAILED",
                format!("FerrisKey realm DELETE returned HTTP {}", resp.status()),
            ));
        }
        Ok(())
    }

    pub async fn sync_default_client_origins(
        &self,
        client_id: &str,
        redirect_uris: &[String],
        web_origins: &[String],
    ) -> Result<Value, FerrisKeyBrokerError> {
        let client_url = format!("{}/{client_id}", self.endpoints.clients_url());
        let clients_url = self.endpoints.clients_url();
        let payload = json!({
            "client_id": client_id,
            "name": format!("SupaCloud {} Public PKCE Client", self.endpoints.realm),
            "client_type": "public",
            "public_client": true,
            "enabled": true,
            "protocol": "openid-connect",
            "direct_access_grants_enabled": false,
            "service_account_enabled": false,
            "service_accounts_enabled": false,
            "token_exchange_enabled": false,
            "require_pkce": true,
            "consent_required": false,
            "redirect_uris": redirect_uris,
            "web_origins": web_origins,
        });
        let resp = self
            .send_admin("Failed to sync FerrisKey client origins", |http, tok| {
                http.put(&client_url).bearer_auth(tok).json(&payload)
            })
            .await?;
        if resp.status() == StatusCode::NOT_FOUND {
            let create_resp = self
                .send_admin(
                    "Failed to create FerrisKey client during origin sync",
                    |http, tok| http.post(&clients_url).bearer_auth(tok).json(&payload),
                )
                .await?;
            if !create_resp.status().is_success() {
                return Err(FerrisKeyBrokerError::new(
                    StatusCode::BAD_GATEWAY,
                    "FERRISKEY_CLIENT_ORIGIN_SYNC_FAILED",
                    format!(
                        "FerrisKey client POST returned HTTP {}",
                        create_resp.status()
                    ),
                ));
            }
        } else if !resp.status().is_success() {
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_CLIENT_ORIGIN_SYNC_FAILED",
                format!("FerrisKey client PUT returned HTTP {}", resp.status()),
            ));
        }
        Ok(json!({
            "realm": self.endpoints.realm,
            "client_id": client_id,
            "redirect_uris": redirect_uris,
            "web_origins": web_origins,
        }))
    }

    pub async fn list_users_filtered(
        &self,
        search_term: &str,
    ) -> Result<Vec<Value>, FerrisKeyBrokerError> {
        let mut url = Url::parse(&self.endpoints.users_url()).map_err(|_| {
            FerrisKeyBrokerError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FERRISKEY_INVALID_URL",
                "Invalid FerrisKey realm users URL",
            )
        })?;
        if !search_term.trim().is_empty() {
            url.query_pairs_mut()
                .append_pair("search", search_term.trim());
        }
        let realm = self.endpoints.realm.clone();
        let resp = self
            .send_admin("FerrisKey realm users query failed", |http, tok| {
                http.get(url.clone())
                    .bearer_auth(tok)
                    .header("x-supacloud-project-ref", &realm)
            })
            .await?;
        if !resp.status().is_success() {
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_USERS_LIST_FAILED",
                format!("FerrisKey users endpoint returned HTTP {}", resp.status()),
            ));
        }
        let body: Value = resp.json().await.unwrap_or_else(|_| json!([]));
        if let Some(arr) = body.as_array() {
            return Ok(arr.clone());
        }
        if let Some(arr) = body
            .get("data")
            .or_else(|| body.get("users"))
            .and_then(Value::as_array)
        {
            return Ok(arr.clone());
        }
        Ok(Vec::new())
    }

    pub async fn set_user_password(
        &self,
        user_id: &str,
        raw_password: &str,
    ) -> Result<(), FerrisKeyBrokerError> {
        let url = format!("{}/reset-password", self.endpoints.user_by_id_url(user_id));
        let payload = json!({
            "value": raw_password,
            "temporary": false,
            "credential_type": "password",
        });
        let resp = self
            .send_admin("FerrisKey user reset-password failed", |http, tok| {
                http.put(&url).bearer_auth(tok).json(&payload)
            })
            .await?;
        if !resp.status().is_success() {
            let st = resp.status();
            let detail = resp.text().await.unwrap_or_default();
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_PASSWORD_SET_FAILED",
                format!("FerrisKey reset-password returned HTTP {st}: {detail}"),
            ));
        }
        Ok(())
    }

    pub async fn set_user_attributes(
        &self,
        user_id: &str,
        attributes: &BTreeMap<String, String>,
    ) -> Result<(), FerrisKeyBrokerError> {
        if attributes.is_empty() {
            return Ok(());
        }
        let url = format!("{}/attributes", self.endpoints.user_by_id_url(user_id));
        let payload = json!({ "attributes": attributes });
        let resp = self
            .send_admin("FerrisKey user attributes sync failed", |http, tok| {
                http.put(&url).bearer_auth(tok).json(&payload)
            })
            .await?;
        if !resp.status().is_success() && resp.status() != StatusCode::NOT_FOUND {
            let st = resp.status();
            let detail = resp.text().await.unwrap_or_default();
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_ATTRIBUTES_SET_FAILED",
                format!("FerrisKey user attributes PUT returned HTTP {st}: {detail}"),
            ));
        }
        Ok(())
    }

    pub async fn create_or_update_user(
        &self,
        existing_id: Option<&str>,
        input: &FerrisKeyUserUpsertInput,
    ) -> Result<Value, FerrisKeyBrokerError> {
        self.create_or_update_user_with_credential(existing_id, input, None, &[])
            .await
    }

    pub async fn create_or_update_user_with_credential(
        &self,
        existing_id: Option<&str>,
        input: &FerrisKeyUserUpsertInput,
        bcrypt_password_hash: Option<&str>,
        roles: &[String],
    ) -> Result<Value, FerrisKeyBrokerError> {
        let clean_bcrypt = bcrypt_password_hash
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let target_existing = existing_id.map(str::trim).filter(|s| !s.is_empty());
        let realm = self.endpoints.realm.clone();
        let users_url = self.endpoints.users_url();
        let put_url_opt = target_existing.map(|uid| self.endpoints.user_by_id_url(uid));

        let build_strict_create_body = || -> Value {
            let mut m = Map::new();
            if let Some(uid) = input.preserved_id {
                m.insert("id".to_owned(), Value::String(uid.to_string()));
            }
            m.insert(
                "username".to_owned(),
                Value::String(input.username.trim().to_owned()),
            );
            m.insert(
                "firstname".to_owned(),
                Value::String(
                    input
                        .firstname
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| input.username.trim().to_owned()),
                ),
            );
            m.insert(
                "lastname".to_owned(),
                Value::String(input.lastname.clone().unwrap_or_default()),
            );
            if let Some(ref email) = input.email {
                if !email.trim().is_empty() {
                    m.insert("email".to_owned(), Value::String(email.trim().to_owned()));
                }
            }
            m.insert(
                "email_verified".to_owned(),
                Value::Bool(input.email_verified),
            );
            Value::Object(m)
        };

        let build_strict_update_body = || -> Value {
            let mut m = Map::new();
            m.insert(
                "firstname".to_owned(),
                Value::String(
                    input
                        .firstname
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| input.username.trim().to_owned()),
                ),
            );
            m.insert(
                "lastname".to_owned(),
                Value::String(input.lastname.clone().unwrap_or_default()),
            );
            if let Some(ref email) = input.email {
                if !email.trim().is_empty() {
                    m.insert("email".to_owned(), Value::String(email.trim().to_owned()));
                }
            }
            m.insert(
                "email_verified".to_owned(),
                Value::Bool(input.email_verified),
            );
            m.insert("enabled".to_owned(), Value::Bool(input.enabled));
            Value::Object(m)
        };

        let body_val = if clean_bcrypt.is_none() && roles.is_empty() {
            if put_url_opt.is_some() {
                build_strict_update_body()
            } else {
                build_strict_create_body()
            }
        } else {
            let mut payload = match build_strict_create_body() {
                Value::Object(m) => m,
                _ => Map::new(),
            };
            payload.insert("enabled".to_owned(), Value::Bool(input.enabled));
            payload.insert("user_metadata".to_owned(), input.user_metadata.clone());
            payload.insert("app_metadata".to_owned(), input.app_metadata.clone());
            if !roles.is_empty() {
                payload.insert("roles".to_owned(), json!(roles));
            }
            if let Some(hash) = clean_bcrypt {
                payload.insert(
                    "credentials".to_owned(),
                    json!([{
                        "type": "password",
                        "algorithm": "bcrypt",
                        "value": hash,
                        "secret_data": hash,
                        "temporary": false,
                    }]),
                );
            }
            Value::Object(payload)
        };

        let mut resp = self
            .send_admin("FerrisKey user upsert failed", |http, tok| {
                let req = match put_url_opt {
                    Some(ref u) => http.put(u),
                    None => http.post(&users_url),
                };
                req.bearer_auth(tok)
                    .header("x-supacloud-project-ref", &realm)
                    .json(&body_val)
            })
            .await?;

        // Fallback to strict CreateUserValidator/UpdateUserValidator if upstream rejects extended fields
        if matches!(resp.status().as_u16(), 400 | 422)
            && (clean_bcrypt.is_some() || !roles.is_empty())
        {
            let strict_val = if put_url_opt.is_some() {
                build_strict_update_body()
            } else {
                build_strict_create_body()
            };
            resp = self
                .send_admin("FerrisKey strict user upsert failed", |http, tok| {
                    let req = match put_url_opt {
                        Some(ref u) => http.put(u),
                        None => http.post(&users_url),
                    };
                    req.bearer_auth(tok)
                        .header("x-supacloud-project-ref", &realm)
                        .json(&strict_val)
                })
                .await?;
        }

        let raw_final_body = if resp.status().as_u16() == 409 && put_url_opt.is_none() {
            let resolved_conflict_id = if let Some(uid) = input.preserved_id {
                Some(uid.to_string())
            } else {
                let search = input
                    .email
                    .as_deref()
                    .unwrap_or(input.username.as_str())
                    .trim();
                self.list_users_filtered(search)
                    .await
                    .ok()
                    .and_then(|list| {
                        list.into_iter().find_map(|u| {
                            let matches_email = input.email.as_deref().is_some_and(|em| {
                                u.get("email")
                                    .and_then(Value::as_str)
                                    .is_some_and(|ue| ue.eq_ignore_ascii_case(em.trim()))
                            });
                            let matches_username = u
                                .get("username")
                                .and_then(Value::as_str)
                                .is_some_and(|un| un.eq_ignore_ascii_case(input.username.trim()));
                            if matches_email || matches_username {
                                u.get("id").and_then(Value::as_str).map(str::to_owned)
                            } else {
                                None
                            }
                        })
                    })
            };
            if let Some(uid) = resolved_conflict_id {
                let fallback_put_url = self.endpoints.user_by_id_url(&uid);
                let strict_upd = build_strict_update_body();
                let put_resp = self
                    .send_admin("FerrisKey user idempotent PUT failed", |http, tok| {
                        http.put(&fallback_put_url)
                            .bearer_auth(tok)
                            .header("x-supacloud-project-ref", &realm)
                            .json(&strict_upd)
                    })
                    .await?;
                if !put_resp.status().is_success() {
                    let st = put_resp.status();
                    let detail = put_resp.text().await.unwrap_or_default();
                    return Err(FerrisKeyBrokerError::new(
                        StatusCode::BAD_GATEWAY,
                        "FERRISKEY_USER_UPSERT_FAILED",
                        format!("FerrisKey user PUT returned HTTP {st}: {detail}"),
                    ));
                }
                put_resp.json::<Value>().await.unwrap_or_else(|_| json!({}))
            } else {
                return Err(FerrisKeyBrokerError::new(
                    StatusCode::CONFLICT,
                    "FERRISKEY_USER_CONFLICT",
                    "FerrisKey user already exists",
                ));
            }
        } else if !resp.status().is_success() {
            let status = resp.status();
            let detail = resp.text().await.unwrap_or_default();
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_USER_UPSERT_FAILED",
                format!("FerrisKey user upsert returned HTTP {status}: {detail}"),
            ));
        } else {
            resp.json::<Value>().await.unwrap_or_else(|_| json!({}))
        };

        let mut final_body = unwrap_data_envelope(raw_final_body);
        let resolved_uid = final_body
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| target_existing.map(str::to_owned))
            .or_else(|| input.preserved_id.map(|u| u.to_string()));

        if let Some(ref uid) = resolved_uid {
            let mut attrs = BTreeMap::new();
            if let Some(ref phone) = input.phone {
                if !phone.trim().is_empty() {
                    attrs.insert("phone".to_owned(), phone.trim().to_owned());
                    attrs.insert(
                        "phone_verified".to_owned(),
                        input.phone_verified.to_string(),
                    );
                }
            }
            attrs.insert(
                "user_metadata".to_owned(),
                serde_json::to_string(&input.user_metadata).unwrap_or_else(|_| "{}".to_owned()),
            );
            attrs.insert(
                "app_metadata".to_owned(),
                serde_json::to_string(&input.app_metadata).unwrap_or_else(|_| "{}".to_owned()),
            );
            let _ = self.set_user_attributes(uid, &attrs).await;

            if let Some(hash) = clean_bcrypt {
                let cred_url = format!(
                    "{}/credentials/password",
                    self.endpoints.user_by_id_url(uid)
                );
                let cred_payload = json!({
                    "type": "password",
                    "algorithm": "bcrypt",
                    "value": hash,
                    "secret_data": hash,
                    "temporary": false,
                });
                let _ = self
                    .send_admin("FerrisKey password hash sync", |http, tok| {
                        http.put(&cred_url)
                            .bearer_auth(tok)
                            .header("x-supacloud-project-ref", &realm)
                            .json(&cred_payload)
                    })
                    .await;
            }
        }

        if let Some(obj) = final_body.as_object_mut() {
            if let Some(uid) = resolved_uid {
                obj.entry("id".to_owned()).or_insert(Value::String(uid));
            }
            if let Some(ref phone) = input.phone {
                obj.insert("phone".to_owned(), Value::String(phone.clone()));
            }
            obj.insert("user_metadata".to_owned(), input.user_metadata.clone());
            obj.insert("app_metadata".to_owned(), input.app_metadata.clone());
        }
        Ok(final_body)
    }

}

pub use super::session::{build_broker_subject_assertion, FerrisKeyTokenExchangeRequest};

#[cfg(test)]
#[path = "client_tests.rs"]
mod tests;
