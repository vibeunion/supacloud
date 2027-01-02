//! Upstream FerrisKey `v0.10.x` Realm/Admin HTTP client, master-realm OIDC admin token
//! exchange & auto-refresh, Aegis protocol mapper & Abyss domestic IdP live provisioning,
//! realm public `JWKS` synchronization, user upsert with preserved UUID `sub` & `bcrypt`
//! credentials, and RFC 8693 Token Exchange.

use super::FerrisKeyRealmEndpoints;
use axum::http::StatusCode;
use hmac::{Hmac, Mac};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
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
const FERRISKEY_HTTP_TIMEOUT: Duration = Duration::from_secs(8);
const ADMIN_TOKEN_REFRESH_MARGIN_SECS: u64 = 30;
const MAX_ADMIN_TOKEN_CACHE_ENTRIES: usize = 128;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone)]
struct CachedAdminToken {
    access_token: String,
    expires_at_secs: u64,
}

static ADMIN_TOKEN_CACHE: LazyLock<Mutex<BTreeMap<String, CachedAdminToken>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

fn now_epoch_secs() -> u64 {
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
    /// Explicit pre-minted static bearer token (`SUPACLOUD_FERRISKEY_ADMIN_TOKEN`).
    pub static_bearer_token: Option<String>,
    /// Realm issuing admin OIDC tokens (defaults to `"master"`).
    pub admin_realm: String,
    /// OAuth2 client ID on `admin_realm` (`FERRISKEY_ADMIN_CLIENT_ID`, defaults to `"admin-cli"`).
    pub client_id: String,
    /// Optional confidential client secret for steady-state `client_credentials` grant.
    pub client_secret: Option<String>,
    /// Bootstrap admin username (`FERRISKEY_ADMIN_USERNAME` / `ADMIN_USERNAME`).
    pub username: Option<String>,
    /// Bootstrap admin password (`FERRISKEY_ADMIN_PASSWORD` / `ADMIN_PASSWORD`).
    pub password: Option<String>,
    /// Fallback static token used only when neither `static_bearer_token` nor OIDC
    /// `client_secret`/`password` credentials are configured (deterministic unit-test mocks).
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

    /// Resolves FerrisKey admin credentials from an optional tenant/service env map,
    /// process environment variables, and an optional fallback token.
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

/// Invalidates any cached master-realm OIDC admin token matching `creds` at `base_url`.
pub fn invalidate_cached_ferriskey_admin_token(base_url: &str, creds: &FerrisKeyAdminCredentials) {
    let key = creds.cache_key(base_url);
    ADMIN_TOKEN_CACHE.lock().remove(&key);
}

/// Resolves or exchanges an administrative OIDC Bearer token for upstream FerrisKey:
/// 1. Explicit `static_bearer_token` (`SUPACLOUD_FERRISKEY_ADMIN_TOKEN`)
/// 2. OAuth2 `client_credentials` or bootstrap `password` grant against
///    `POST {base_url}/realms/{admin_realm}/protocol/openid-connect/token` (cached with
///    30s pre-expiry refresh)
/// 3. `fallback_bearer_token` when no OIDC credentials are configured.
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

/// Sanitizes an upstream FerrisKey `/protocol/openid-connect/certs` `JWKS` response into a
/// public asymmetric keyset (`EC`/`ES256`, `RSA`/`RS256`, `OKP`/`EdDSA`), stripping private
/// fields and inferring missing `alg` attributes.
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FerrisKeyClientSpec {
    pub client_id: String,
    pub name: String,
    pub public_client: bool,
    pub direct_access_grants_enabled: bool,
    pub service_accounts_enabled: bool,
    pub token_exchange_enabled: bool,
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
                public_client: true,
                direct_access_grants_enabled: false,
                service_accounts_enabled: false,
                token_exchange_enabled: false,
                redirect_uris: redirects,
            },
            confidential_broker_client: FerrisKeyClientSpec {
                client_id: format!("{realm}-supacloud-broker"),
                name: format!("SupaCloud {realm} Auth Broker"),
                public_client: false,
                direct_access_grants_enabled: false,
                service_accounts_enabled: true,
                token_exchange_enabled: true,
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

#[derive(Debug, Clone)]
pub struct FerrisKeyTokenExchangeRequest {
    pub client_id: String,
    pub client_secret: String,
    pub subject_user_id: String,
    pub scope: String,
    pub amr: Vec<String>,
    pub aal: String,
}

/// Mints a short-lived (`60s`) HS256 signed broker subject assertion bound to the
/// confidential broker client secret so RFC 8693 Token Exchange carries cryptographic
/// proof of the verified domestic identity (`sub`, `amr`, `aal`, `realm`).
pub fn build_broker_subject_assertion(
    endpoints: &FerrisKeyRealmEndpoints,
    req: &FerrisKeyTokenExchangeRequest,
    now_secs: u64,
) -> Result<String, FerrisKeyBrokerError> {
    if req.client_secret.trim().is_empty() {
        return Err(FerrisKeyBrokerError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "FERRISKEY_BROKER_SECRET_MISSING",
            "FerrisKey confidential broker client_secret is not configured",
        ));
    }
    let mut mac = HmacSha256::new_from_slice(req.client_secret.as_bytes()).map_err(|_| {
        FerrisKeyBrokerError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FERRISKEY_ASSERTION_KEY_INVALID",
            "Invalid broker client secret material",
        )
    })?;
    mac.update(b"supacloud-ferriskey-rfc8693-assertion:v1:");
    mac.update(endpoints.realm.as_bytes());
    let derived_key = mac.finalize().into_bytes();

    let claims = json!({
        "iss": format!("{}/broker", endpoints.issuer()),
        "sub": req.subject_user_id,
        "aud": endpoints.issuer(),
        "azp": req.client_id,
        "realm": endpoints.realm,
        "ref": endpoints.realm,
        "role": "authenticated",
        "aal": req.aal,
        "amr": req.amr,
        "iat": now_secs,
        "exp": now_secs + 60,
        "jti": Uuid::new_v4().to_string(),
    });
    let encoding_key = EncodingKey::from_secret(&derived_key).map_err(|e| {
        FerrisKeyBrokerError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FERRISKEY_ASSERTION_SIGN_FAILED",
            format!("Failed to initialize RFC 8693 encoding key: {e}"),
        )
    })?;
    encode(&Header::new(Algorithm::HS256), &claims, &encoding_key).map_err(|e| {
        FerrisKeyBrokerError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "FERRISKEY_ASSERTION_SIGN_FAILED",
            format!("Failed to sign RFC 8693 subject assertion: {e}"),
        )
    })
}

/// HTTP client for Zero-Fork FerrisKey `v0.10.x` realm administration, master-realm OIDC
/// admin token auto-refresh, realm `JWKS` discovery, Aegis mapper & Abyss IdP provisioning,
/// user lookup/upsert, and RFC 8693 Token Exchange.
#[derive(Clone)]
pub struct FerrisKeyBrokerClient {
    http: reqwest::Client,
    pub endpoints: FerrisKeyRealmEndpoints,
    admin_creds: FerrisKeyAdminCredentials,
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

    /// Fetches and sanitizes the public `JWKS` (`{"keys": [...]}`) for this project's
    /// FerrisKey realm from `GET /realms/{realm}/protocol/openid-connect/certs`.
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

    /// Provisions Aegis RLS protocol mappers (`role=authenticated`, `ref`, `user_metadata`,
    /// `app_metadata`) onto the realm's default client scope (`profile` or `supacloud-rls`).
    pub async fn sync_aegis_protocol_mappers(
        &self,
        mappers: &[FerrisKeyAegisMapperSpec],
    ) -> Result<usize, FerrisKeyBrokerError> {
        if mappers.is_empty() {
            return Ok(0);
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
        if scopes_resp.status().is_success() {
            if let Ok(body) = scopes_resp.json::<Value>().await {
                let list = body
                    .as_array()
                    .or_else(|| body.get("data").and_then(Value::as_array))
                    .cloned()
                    .unwrap_or_default();
                scope_id = list
                    .iter()
                    .find(|s| {
                        matches!(
                            s.get("name").and_then(Value::as_str),
                            Some("profile" | "supacloud-rls")
                        )
                    })
                    .or_else(|| list.first())
                    .and_then(|s| {
                        s.get("id")
                            .or_else(|| s.get("name"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|v| !v.is_empty())
                            .map(str::to_owned)
                    });
            }
        }
        if scope_id.is_none() {
            let create_scope = self
                .send_admin("Failed to create FerrisKey client scope", |http, tok| {
                    http.post(&scopes_url).bearer_auth(tok).json(&json!({
                        "name": "supacloud-rls",
                        "description": "SupaCloud PostgreSQL RLS JWT claims scope",
                        "protocol": "openid-connect",
                        "default_scope": true,
                    }))
                })
                .await?;
            if create_scope.status().is_success() {
                if let Ok(created) = create_scope.json::<Value>().await {
                    scope_id = created
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .map(str::to_owned);
                }
            }
        }
        let target_scope = scope_id.unwrap_or_else(|| "profile".to_owned());
        let mappers_url = self.endpoints.client_scope_mappers_url(&target_scope);
        let mut synced = 0usize;
        for mapper in mappers {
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
        Ok(synced)
    }

    /// Synchronizes configured Abyss domestic OIDC Federation identity providers
    /// (`wechat_open`, `wechat_mp`, `alipay`, `dingtalk`, `wecom`, `feishu`) into
    /// `/realms/{realm}/identity-providers` (idempotent `POST` with `409 -> PUT`).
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
        for client_spec in [
            &blueprint.public_web_client,
            &blueprint.confidential_broker_client,
        ] {
            let post_client = self
                .send_admin("Failed to register FerrisKey OIDC client", |http, tok| {
                    http.post(&clients_url).bearer_auth(tok).json(client_spec)
                })
                .await?;
            if post_client.status().as_u16() == 409 {
                let put_client_url = format!("{clients_url}/{}", client_spec.client_id);
                let put_client = self
                    .send_admin("Failed to update FerrisKey OIDC client", |http, tok| {
                        http.put(&put_client_url).bearer_auth(tok).json(client_spec)
                    })
                    .await?;
                if !put_client.status().is_success() && put_client.status() != StatusCode::NOT_FOUND
                {
                    return Err(FerrisKeyBrokerError::new(
                        StatusCode::BAD_GATEWAY,
                        "FERRISKEY_CLIENT_PROVISION_FAILED",
                        format!(
                            "FerrisKey client '{}' PUT returned HTTP {}",
                            client_spec.client_id,
                            put_client.status()
                        ),
                    ));
                }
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
            }
        }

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
        }

        let mappers_synced = self
            .sync_aegis_protocol_mappers(&blueprint.aegis_protocol_mappers)
            .await?;
        let abyss_synced = self.sync_abyss_identity_providers(abyss_providers).await?;
        let realm_jwks = self.fetch_realm_public_jwks().await.ok();

        Ok(json!({
            "realm": blueprint.realm,
            "issuer": self.endpoints.issuer(),
            "jwks_uri": self.endpoints.certs_jwks_url(),
            "jwt_jwks": realm_jwks,
            "public_client_id": blueprint.public_web_client.client_id,
            "broker_client_id": blueprint.confidential_broker_client.client_id,
            "mappers_synced": mappers_synced,
            "abyss_providers_synced": abyss_synced,
        }))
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
            "public_client": true,
            "direct_access_grants_enabled": false,
            "service_accounts_enabled": false,
            "token_exchange_enabled": false,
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
                .append_pair("search", search_term.trim())
                .append_pair("filter", search_term.trim());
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
        let mut payload = Map::new();
        if let Some(uid) = input.preserved_id {
            payload.insert("id".to_owned(), Value::String(uid.to_string()));
        }
        payload.insert(
            "username".to_owned(),
            Value::String(input.username.trim().to_owned()),
        );
        if let Some(ref email) = input.email {
            payload.insert("email".to_owned(), Value::String(email.trim().to_owned()));
        }
        payload.insert(
            "email_verified".to_owned(),
            Value::Bool(input.email_verified),
        );
        if let Some(ref phone) = input.phone {
            payload.insert("phone".to_owned(), Value::String(phone.trim().to_owned()));
            payload.insert(
                "phone_verified".to_owned(),
                Value::Bool(input.phone_verified),
            );
        }
        payload.insert(
            "firstname".to_owned(),
            Value::String(input.firstname.clone().unwrap_or_default()),
        );
        payload.insert(
            "lastname".to_owned(),
            Value::String(input.lastname.clone().unwrap_or_default()),
        );
        payload.insert("enabled".to_owned(), Value::Bool(input.enabled));
        payload.insert("user_metadata".to_owned(), input.user_metadata.clone());
        payload.insert("app_metadata".to_owned(), input.app_metadata.clone());
        if !roles.is_empty() {
            payload.insert("roles".to_owned(), json!(roles));
        }
        let clean_bcrypt = bcrypt_password_hash
            .map(str::trim)
            .filter(|s| !s.is_empty());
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
        payload.insert(
            "attributes".to_owned(),
            json!({
                "phone": input.phone,
                "phone_verified": input.phone_verified,
                "user_metadata": input.user_metadata,
                "app_metadata": input.app_metadata,
            }),
        );

        let body_val = Value::Object(payload);
        let realm = self.endpoints.realm.clone();
        let target_existing = existing_id.map(str::trim).filter(|s| !s.is_empty());
        let users_url = self.endpoints.users_url();
        let put_url_opt = target_existing.map(|uid| self.endpoints.user_by_id_url(uid));

        let resp = self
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

        let final_body = if resp.status().as_u16() == 409 && put_url_opt.is_none() {
            if let Some(uid) = input.preserved_id {
                let fallback_put_url = self.endpoints.user_by_id_url(&uid.to_string());
                let put_resp = self
                    .send_admin("FerrisKey user idempotent PUT failed", |http, tok| {
                        http.put(&fallback_put_url)
                            .bearer_auth(tok)
                            .header("x-supacloud-project-ref", &realm)
                            .json(&body_val)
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

        // Best-effort credential import sub-endpoint for existing FerrisKey accounts that were
        // updated via PUT without inline credential replacement.
        if let Some(hash) = clean_bcrypt {
            let resolved_uid = final_body
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| target_existing.map(str::to_owned))
                .or_else(|| input.preserved_id.map(|u| u.to_string()));
            if let Some(uid) = resolved_uid {
                let cred_url = format!(
                    "{}/credentials/password",
                    self.endpoints.user_by_id_url(&uid)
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
        Ok(final_body)
    }

    pub async fn get_user_by_id(
        &self,
        user_id: &str,
    ) -> Result<Option<Value>, FerrisKeyBrokerError> {
        let url = self.endpoints.user_by_id_url(user_id);
        let realm = self.endpoints.realm.clone();
        let resp = self
            .send_admin("FerrisKey get user failed", |http, tok| {
                http.get(&url)
                    .bearer_auth(tok)
                    .header("x-supacloud-project-ref", &realm)
            })
            .await?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_USER_GET_FAILED",
                format!("FerrisKey get user returned HTTP {}", resp.status()),
            ));
        }
        let body: Value = resp.json().await.map_err(|_| {
            FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_USER_GET_INVALID_JSON",
                "FerrisKey get user returned invalid JSON",
            )
        })?;
        Ok(Some(body))
    }

    pub async fn delete_user_by_id(&self, user_id: &str) -> Result<bool, FerrisKeyBrokerError> {
        let url = self.endpoints.user_by_id_url(user_id);
        let realm = self.endpoints.realm.clone();
        let resp = self
            .send_admin("FerrisKey delete user failed", |http, tok| {
                http.delete(&url)
                    .bearer_auth(tok)
                    .header("x-supacloud-project-ref", &realm)
            })
            .await?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(false);
        }
        if !resp.status().is_success() {
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_USER_DELETE_FAILED",
                format!("FerrisKey delete user returned HTTP {}", resp.status()),
            ));
        }
        Ok(true)
    }

    pub async fn patch_user_fields(
        &self,
        user_id: &str,
        patch: &Map<String, Value>,
    ) -> Result<Value, FerrisKeyBrokerError> {
        let existing = self.get_user_by_id(user_id).await?.ok_or_else(|| {
            FerrisKeyBrokerError::new(
                StatusCode::NOT_FOUND,
                "USER_NOT_FOUND",
                format!("FerrisKey user '{user_id}' not found"),
            )
        })?;
        let mut merged = existing.as_object().cloned().unwrap_or_default();
        if let Some(email) = patch.get("email").and_then(Value::as_str) {
            merged.insert("email".to_owned(), Value::String(email.trim().to_owned()));
        }
        if let Some(ev) = patch
            .get("email_confirm")
            .or_else(|| patch.get("email_verified"))
            .and_then(Value::as_bool)
        {
            merged.insert("email_verified".to_owned(), Value::Bool(ev));
        }
        if let Some(enabled) = patch.get("enabled").and_then(Value::as_bool) {
            merged.insert("enabled".to_owned(), Value::Bool(enabled));
        } else if let Some(ban_dur) = patch.get("ban_duration").and_then(Value::as_str) {
            let trimmed = ban_dur.trim().to_ascii_lowercase();
            let banned =
                !trimmed.is_empty() && trimmed != "none" && trimmed != "0" && trimmed != "0s";
            merged.insert("enabled".to_owned(), Value::Bool(!banned));
        } else if let Some(banned_until) = patch.get("banned_until") {
            let banned = banned_until.as_str().is_some_and(|s| !s.trim().is_empty());
            merged.insert("enabled".to_owned(), Value::Bool(!banned));
        }
        let mut attrs = merged
            .get("attributes")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if let Some(phone) = patch.get("phone").and_then(Value::as_str) {
            attrs.insert("phone".to_owned(), Value::String(phone.trim().to_owned()));
            merged.insert("phone".to_owned(), Value::String(phone.trim().to_owned()));
        }
        if let Some(um) = patch.get("user_metadata") {
            merged.insert("user_metadata".to_owned(), um.clone());
            attrs.insert("user_metadata".to_owned(), um.clone());
        }
        if let Some(am) = patch.get("app_metadata") {
            merged.insert("app_metadata".to_owned(), am.clone());
            attrs.insert("app_metadata".to_owned(), am.clone());
        }
        if !attrs.is_empty() {
            merged.insert("attributes".to_owned(), Value::Object(attrs));
        }

        let url = self.endpoints.user_by_id_url(user_id);
        let realm = self.endpoints.realm.clone();
        let body_val = Value::Object(merged.clone());
        let resp = self
            .send_admin("FerrisKey update user failed", |http, tok| {
                http.put(&url)
                    .bearer_auth(tok)
                    .header("x-supacloud-project-ref", &realm)
                    .json(&body_val)
            })
            .await?;
        if !resp.status().is_success() {
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_USER_UPDATE_FAILED",
                format!("FerrisKey update user returned HTTP {}", resp.status()),
            ));
        }
        let updated: Value = resp.json().await.unwrap_or(body_val);

        if let Some(pw) = patch
            .get("password")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let cred_url = format!("{url}/credentials/password");
            let cred_payload = json!({
                "type": "password",
                "value": pw,
                "temporary": false,
            });
            let _ = self
                .send_admin("FerrisKey password update", |http, tok| {
                    http.put(&cred_url)
                        .bearer_auth(tok)
                        .header("x-supacloud-project-ref", &realm)
                        .json(&cred_payload)
                })
                .await;
        }
        Ok(updated)
    }

    pub async fn delete_identity_provider(&self, alias: &str) -> Result<(), FerrisKeyBrokerError> {
        let base = self.endpoints.identity_providers_url();
        let url = match url::Url::parse(base.trim_end_matches('/')) {
            Ok(mut parsed) => {
                if let Ok(mut segs) = parsed.path_segments_mut() {
                    segs.push(alias);
                }
                parsed.to_string()
            }
            Err(_) => format!("{}/{}", base.trim_end_matches('/'), alias),
        };
        let realm = self.endpoints.realm.clone();
        let resp = self
            .send_admin("FerrisKey delete identity provider failed", |http, tok| {
                http.delete(&url)
                    .bearer_auth(tok)
                    .header("x-supacloud-project-ref", &realm)
            })
            .await?;
        if resp.status() == StatusCode::NOT_FOUND || resp.status().is_success() {
            return Ok(());
        }
        Err(FerrisKeyBrokerError::new(
            StatusCode::BAD_GATEWAY,
            "FERRISKEY_IDP_DELETE_FAILED",
            format!(
                "FerrisKey delete IdP '{alias}' returned HTTP {}",
                resp.status()
            ),
        ))
    }

    /// Executes an RFC 8693 Token Exchange (`urn:ietf:params:oauth:grant-type:token-exchange`)
    /// against `POST /realms/{realm}/protocol/openid-connect/token` to mint a genuine
    /// FerrisKey OIDC session (`access_token`, `refresh_token`, `expires_in`) for a
    /// broker-verified domestic user (`wechat_miniprogram`, `sms_otp`, etc.).
    pub async fn exchange_token_rfc8693(
        &self,
        req: &FerrisKeyTokenExchangeRequest,
    ) -> Result<Value, FerrisKeyBrokerError> {
        let now_secs = now_epoch_secs();
        let subject_token = build_broker_subject_assertion(&self.endpoints, req, now_secs)?;
        let scope = if req.scope.trim().is_empty() {
            "openid profile email offline_access"
        } else {
            req.scope.trim()
        };

        let form_params = [
            ("grant_type", RFC8693_TOKEN_EXCHANGE_GRANT),
            ("client_id", req.client_id.as_str()),
            ("client_secret", req.client_secret.as_str()),
            ("subject_token", subject_token.as_str()),
            ("subject_token_type", RFC8693_ACCESS_TOKEN_TYPE),
            ("requested_token_type", RFC8693_REFRESH_TOKEN_TYPE),
            ("requested_subject", req.subject_user_id.as_str()),
            ("scope", scope),
        ];

        let resp = self
            .http
            .post(self.endpoints.token_url())
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .header("x-supacloud-project-ref", &self.endpoints.realm)
            .form(&form_params)
            .send()
            .await
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_TOKEN_EXCHANGE_UNAVAILABLE",
                    format!("Failed to contact FerrisKey OIDC token endpoint: {e}"),
                )
            })?;
        if !resp.status().is_success() {
            let status = resp.status();
            let detail = resp.text().await.unwrap_or_default();
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_TOKEN_EXCHANGE_FAILED",
                format!("FerrisKey RFC 8693 token exchange returned HTTP {status}: {detail}"),
            ));
        }
        resp.json::<Value>().await.map_err(|e| {
            FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_INVALID_TOKEN_JSON",
                format!("FerrisKey OIDC token endpoint returned invalid JSON: {e}"),
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use axum::extract::State;
    use axum::http::{HeaderMap, Method, Uri};
    use axum::response::IntoResponse;
    use axum::routing::{any, get, post};
    use axum::{Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::net::TcpListener;

    #[test]
    fn ferriskey_endpoints_and_blueprint_match_v0_10_wire_contract() {
        let ep = FerrisKeyRealmEndpoints::default_local("seagoo");
        assert!(ep.issuer().ends_with("/realms/seagoo"));
        assert!(ep
            .openid_configuration_url()
            .ends_with("/realms/seagoo/.well-known/openid-configuration"));
        assert!(ep
            .oauth_authorization_server_url()
            .ends_with("/.well-known/oauth-authorization-server/realms/seagoo"));
        assert!(ep
            .token_url()
            .ends_with("/realms/seagoo/protocol/openid-connect/token"));
        assert!(ep
            .certs_jwks_url()
            .ends_with("/realms/seagoo/protocol/openid-connect/certs"));
        assert!(ep
            .dynamic_client_registration_url()
            .ends_with("/realms/seagoo/clients/register"));

        let bp = FerrisKeyProvisionBlueprint::for_project(
            "seagoo",
            vec!["/callback".to_owned()],
            "/v1/projects/seagoo/auth/webhooks/ferriskey",
        );
        assert!(bp.confidential_broker_client.token_exchange_enabled);
        assert!(bp.public_web_client.public_client);
        assert_eq!(bp.settings.default_signing_algorithm, "ES256");
        assert_eq!(bp.webhook_events.len(), 5);
    }

    #[test]
    fn broker_subject_assertion_binds_realm_and_amr() {
        let ep = FerrisKeyRealmEndpoints::default_local("proj_demo");
        let tok = build_broker_subject_assertion(
            &ep,
            &FerrisKeyTokenExchangeRequest {
                client_id: "proj_demo-supacloud-broker".to_owned(),
                client_secret: "broker_secret_32_bytes_minimum!!".to_owned(),
                subject_user_id: "550e8400-e29b-41d4-a716-446655440000".to_owned(),
                scope: "openid profile email".to_owned(),
                amr: vec!["sms".to_owned()],
                aal: "aal1".to_owned(),
            },
            1_735_600_000,
        )
        .expect("signed assertion");
        assert_eq!(tok.split('.').count(), 3);
    }

    #[tokio::test]
    async fn exchanges_master_admin_oidc_token_re_exchanges_on_401_and_provisions_mappers_abyss_and_jwks(
    ) {
        struct MockFkState {
            token_gen: AtomicUsize,
            rejected_once: AtomicUsize,
            calls: Mutex<Vec<(String, String, Value)>>,
        }
        let mock_state = Arc::new(MockFkState {
            token_gen: AtomicUsize::new(0),
            rejected_once: AtomicUsize::new(0),
            calls: Mutex::new(Vec::new()),
        });

        let app = Router::new()
            .route(
                "/realms/master/protocol/openid-connect/token",
                post({
                    let st = Arc::clone(&mock_state);
                    move |body: Bytes| {
                        let st = Arc::clone(&st);
                        async move {
                            let form_str = String::from_utf8_lossy(&body);
                            assert!(form_str.contains("grant_type=password"));
                            assert!(form_str.contains("username=admin"));
                            assert!(form_str.contains("password=fk-bootstrap-secret"));
                            let n = st.token_gen.fetch_add(1, Ordering::SeqCst) + 1;
                            Json(json!({
                                "access_token": format!("fk-master-jwt-v{n}"),
                                "expires_in": 300,
                                "token_type": "Bearer"
                            }))
                        }
                    }
                }),
            )
            .route(
                "/realms/seagoo/protocol/openid-connect/certs",
                get(|| async {
                    Json(json!({
                        "keys": [{
                            "kty": "EC",
                            "crv": "P-256",
                            "kid": "seagoo-es256-k1",
                            "x": "hwhsUGLzMz1lbe9D90SCNUGlxhmxbt3s9qLk_qjfesU",
                            "y": "XB4LWdVUEUQe5c0SFP6gRC7gqpCo7mQ0gHUHeYJ4xHk",
                            "d": "PRIVATE_MUST_NOT_LEAK"
                        }]
                    }))
                }),
            )
            .route(
                "/realms/seagoo/client-scopes",
                get(|| async { Json(json!([{ "id": "scope-profile-01", "name": "profile" }])) }),
            )
            .route(
                "/{*tail}",
                any({
                    let st = Arc::clone(&mock_state);
                    move |State(()): State<()>,
                          method: Method,
                          uri: Uri,
                          headers: HeaderMap,
                          body: Bytes| {
                        let st = Arc::clone(&st);
                        async move {
                            let auth = headers
                                .get("authorization")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("");
                            // Simulate token revocation/rotation on first call to /settings
                            if uri.path().ends_with("/settings")
                                && auth == "Bearer fk-master-jwt-v1"
                                && st.rejected_once.fetch_add(1, Ordering::SeqCst) == 0
                            {
                                return StatusCode::UNAUTHORIZED.into_response();
                            }
                            let expected_gen = st.token_gen.load(Ordering::SeqCst);
                            assert_eq!(auth, format!("Bearer fk-master-jwt-v{expected_gen}"));
                            let parsed =
                                serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null);
                            st.calls.lock().push((
                                method.as_str().to_owned(),
                                uri.path().to_owned(),
                                parsed,
                            ));
                            Json(
                                json!({ "id": "550e8400-e29b-41d4-a716-446655440000", "ok": true }),
                            )
                            .into_response()
                        }
                    }
                }),
            )
            .with_state(());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("{}://{}", "http", listener.local_addr().unwrap());
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let creds = FerrisKeyAdminCredentials {
            static_bearer_token: None,
            admin_realm: "master".to_owned(),
            client_id: "admin-cli".to_owned(),
            client_secret: None,
            username: Some("admin".to_owned()),
            password: Some("fk-bootstrap-secret".to_owned()),
            fallback_bearer_token: None,
        };
        let client = FerrisKeyBrokerClient::with_admin_credentials(
            reqwest::Client::new(),
            FerrisKeyRealmEndpoints::new(&base_url, "seagoo"),
            creds,
        );
        let bp = FerrisKeyProvisionBlueprint::for_project(
            "seagoo",
            vec!["https://seagoo.example/*".to_owned()],
            "https://seagoo.example/v1/projects/seagoo/auth/webhooks/ferriskey",
        );
        let abyss = vec![json!({
            "alias": "wechat_open",
            "provider_id": "oidc",
            "enabled": true,
            "config": { "client_id": "seagoo-abyss-wechat_open", "upstream_app_id": "wx_123" }
        })];

        let receipt = client
            .ensure_realm_provisioned_with_providers(&bp, "whsec_test", &abyss)
            .await
            .expect("full realm provisioning must succeed with 401 token refresh");
        assert_eq!(mock_state.token_gen.load(Ordering::SeqCst), 2);
        assert_eq!(receipt["mappers_synced"], 4);
        assert_eq!(receipt["abyss_providers_synced"], 1);
        assert_eq!(receipt["jwt_jwks"]["keys"][0]["kid"], "seagoo-es256-k1");
        assert_eq!(receipt["jwt_jwks"]["keys"][0]["alg"], "ES256");
        assert!(receipt["jwt_jwks"]["keys"][0].get("d").is_none());

        // Online user upsert with bcrypt hash & roles
        let valid_bcrypt = "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";
        client
            .create_or_update_user_with_credential(
                None,
                &FerrisKeyUserUpsertInput {
                    preserved_id: Some(
                        Uuid::parse_str("550e8400-e29b-41d4-a716-446655440000").unwrap(),
                    ),
                    username: "founder@seagoo.cn".to_owned(),
                    email: Some("founder@seagoo.cn".to_owned()),
                    email_verified: true,
                    phone: None,
                    phone_verified: false,
                    firstname: None,
                    lastname: None,
                    enabled: true,
                    user_metadata: json!({}),
                    app_metadata: json!({}),
                },
                Some(valid_bcrypt),
                &["tenant_owner".to_owned()],
            )
            .await
            .expect("user upsert with bcrypt credential");

        let recorded = mock_state.calls.lock().clone();
        assert_eq!(
            recorded
                .iter()
                .filter(|(m, p, _)| {
                    m == "POST"
                        && p == "/realms/seagoo/client-scopes/scope-profile-01/protocol-mappers"
                })
                .count(),
            4
        );
        assert!(recorded.iter().any(|(m, p, b)| {
            m == "POST" && p == "/realms/seagoo/identity-providers" && b["alias"] == "wechat_open"
        }));
        assert!(recorded.iter().any(|(m, p, b)| {
            m == "POST"
                && p == "/realms/seagoo/users"
                && b["credentials"][0]["algorithm"] == "bcrypt"
                && b["roles"][0] == "tenant_owner"
        }));

        srv.abort();
    }
}
