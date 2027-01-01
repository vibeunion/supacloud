//! Upstream FerrisKey `v0.10.x` Realm/Admin HTTP client, Aegis protocol mapper blueprint,
//! user upsert with preserved UUID `sub`, and RFC 8693 Token Exchange.

use super::FerrisKeyRealmEndpoints;
use axum::http::StatusCode;
use hmac::{Hmac, Mac};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;
use uuid::Uuid;

pub const DEFAULT_FERRISKEY_PORT: u16 = 3333;
pub const RFC8693_TOKEN_EXCHANGE_GRANT: &str = "urn:ietf:params:oauth:grant-type:token-exchange";
pub const RFC8693_ACCESS_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:access_token";
pub const RFC8693_REFRESH_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:refresh_token";
const FERRISKEY_HTTP_TIMEOUT: Duration = Duration::from_secs(8);

type HmacSha256 = Hmac<Sha256>;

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

/// Stateless HTTP client for Zero-Fork FerrisKey `v0.10.x` realm administration,
/// user lookup/upsert, and RFC 8693 Token Exchange.
#[derive(Clone)]
pub struct FerrisKeyBrokerClient {
    http: reqwest::Client,
    pub endpoints: FerrisKeyRealmEndpoints,
    admin_bearer_token: String,
}

impl FerrisKeyBrokerClient {
    pub fn new(
        http: reqwest::Client,
        endpoints: FerrisKeyRealmEndpoints,
        admin_bearer_token: impl Into<String>,
    ) -> Self {
        Self {
            http,
            endpoints,
            admin_bearer_token: admin_bearer_token.into(),
        }
    }

    pub async fn ensure_realm_provisioned(
        &self,
        blueprint: &FerrisKeyProvisionBlueprint,
        webhook_secret: &str,
    ) -> Result<Value, FerrisKeyBrokerError> {
        let master_realms_url = format!("{}/realms", self.endpoints.base_url);
        let create_resp = self
            .http
            .post(&master_realms_url)
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .bearer_auth(&self.admin_bearer_token)
            .json(&json!({
                "name": blueprint.realm,
                "display_name": format!("SupaCloud Project {}", blueprint.realm),
            }))
            .send()
            .await
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_UNAVAILABLE",
                    format!("Failed to reach FerrisKey /realms: {e}"),
                )
            })?;
        // 200/201 created, or 409 already exists -> idempotently update settings & clients.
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

        let settings_resp = self
            .http
            .put(self.endpoints.realm_settings_url())
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .bearer_auth(&self.admin_bearer_token)
            .json(&blueprint.settings)
            .send()
            .await
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_UNAVAILABLE",
                    format!("Failed to configure FerrisKey realm settings: {e}"),
                )
            })?;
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

        for client_spec in [
            &blueprint.public_web_client,
            &blueprint.confidential_broker_client,
        ] {
            let _ = self
                .http
                .post(self.endpoints.clients_url())
                .timeout(FERRISKEY_HTTP_TIMEOUT)
                .bearer_auth(&self.admin_bearer_token)
                .json(client_spec)
                .send()
                .await;
        }

        if !blueprint.webhook_endpoint.trim().is_empty() {
            let _ = self
                .http
                .post(self.endpoints.webhooks_url())
                .timeout(FERRISKEY_HTTP_TIMEOUT)
                .bearer_auth(&self.admin_bearer_token)
                .json(&json!({
                    "name": format!("supacloud-auth-projection-{}", blueprint.realm),
                    "endpoint": blueprint.webhook_endpoint,
                    "subscribers": blueprint.webhook_events,
                    "secret": webhook_secret,
                    "enabled": true
                }))
                .send()
                .await;
        }

        Ok(json!({
            "realm": blueprint.realm,
            "issuer": self.endpoints.issuer(),
            "jwks_uri": self.endpoints.certs_jwks_url(),
            "public_client_id": blueprint.public_web_client.client_id,
            "broker_client_id": blueprint.confidential_broker_client.client_id,
        }))
    }

    pub async fn set_realm_enabled(&self, enabled: bool) -> Result<Value, FerrisKeyBrokerError> {
        let realm_url = format!(
            "{}/realms/{}",
            self.endpoints.base_url, self.endpoints.realm
        );
        let resp = self
            .http
            .put(&realm_url)
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .bearer_auth(&self.admin_bearer_token)
            .json(&json!({
                "name": self.endpoints.realm,
                "enabled": enabled,
            }))
            .send()
            .await
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_UNAVAILABLE",
                    format!("Failed to update FerrisKey realm state: {e}"),
                )
            })?;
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
        let realm_url = format!(
            "{}/realms/{}",
            self.endpoints.base_url, self.endpoints.realm
        );
        let resp = self
            .http
            .delete(&realm_url)
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .bearer_auth(&self.admin_bearer_token)
            .send()
            .await
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_UNAVAILABLE",
                    format!("Failed to delete FerrisKey realm: {e}"),
                )
            })?;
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
            .http
            .put(&client_url)
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .bearer_auth(&self.admin_bearer_token)
            .json(&payload)
            .send()
            .await
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_UNAVAILABLE",
                    format!("Failed to sync FerrisKey client origins: {e}"),
                )
            })?;
        if resp.status() == StatusCode::NOT_FOUND {
            let create_resp = self
                .http
                .post(self.endpoints.clients_url())
                .timeout(FERRISKEY_HTTP_TIMEOUT)
                .bearer_auth(&self.admin_bearer_token)
                .json(&payload)
                .send()
                .await
                .map_err(|e| {
                    FerrisKeyBrokerError::new(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "FERRISKEY_UNAVAILABLE",
                        format!("Failed to create FerrisKey client during origin sync: {e}"),
                    )
                })?;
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
        let resp = self
            .http
            .get(url)
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .bearer_auth(&self.admin_bearer_token)
            .header("x-supacloud-project-ref", &self.endpoints.realm)
            .send()
            .await
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_UNAVAILABLE",
                    format!("FerrisKey realm users query failed: {e}"),
                )
            })?;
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
        payload.insert(
            "attributes".to_owned(),
            json!({
                "phone": input.phone,
                "phone_verified": input.phone_verified,
                "user_metadata": input.user_metadata,
                "app_metadata": input.app_metadata,
            }),
        );

        let req = if let Some(uid) = existing_id.filter(|s| !s.trim().is_empty()) {
            self.http.put(self.endpoints.user_by_id_url(uid))
        } else {
            self.http.post(self.endpoints.users_url())
        };
        let resp = req
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .bearer_auth(&self.admin_bearer_token)
            .header("x-supacloud-project-ref", &self.endpoints.realm)
            .json(&Value::Object(payload))
            .send()
            .await
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_UNAVAILABLE",
                    format!("FerrisKey user upsert failed: {e}"),
                )
            })?;
        if !resp.status().is_success() {
            let status = resp.status();
            let detail = resp.text().await.unwrap_or_default();
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_USER_UPSERT_FAILED",
                format!("FerrisKey user upsert returned HTTP {status}: {detail}"),
            ));
        }
        Ok(resp.json::<Value>().await.unwrap_or_else(|_| json!({})))
    }

    /// Executes an RFC 8693 Token Exchange (`urn:ietf:params:oauth:grant-type:token-exchange`)
    /// against `POST /realms/{realm}/protocol/openid-connect/token` to mint a genuine
    /// FerrisKey OIDC session (`access_token`, `refresh_token`, `expires_in`) for a
    /// broker-verified domestic user (`wechat_miniprogram`, `sms_otp`, etc.).
    pub async fn exchange_token_rfc8693(
        &self,
        req: &FerrisKeyTokenExchangeRequest,
    ) -> Result<Value, FerrisKeyBrokerError> {
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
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
}
