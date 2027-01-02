//! Headless Abyss OIDC broker session minting and RFC 8693 Token Exchange for Zero-Fork FerrisKey.

use super::client::{
    now_epoch_secs, FerrisKeyBrokerClient, FerrisKeyBrokerError, FERRISKEY_HTTP_TIMEOUT,
    RFC8693_ACCESS_TOKEN_TYPE, RFC8693_REFRESH_TOKEN_TYPE, RFC8693_TOKEN_EXCHANGE_GRANT,
};
use super::oidc_bridge::mint_internal_broker_assertion_code;
use super::FerrisKeyRealmEndpoints;
use axum::http::StatusCode;
use hmac::{Hmac, Mac};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde_json::{json, Value};
use sha2::Sha256;
use url::Url;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone)]
pub struct FerrisKeyTokenExchangeRequest {
    pub client_id: String,
    pub client_secret: String,
    pub subject_user_id: String,
    pub scope: String,
    pub amr: Vec<String>,
    pub aal: String,
}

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


impl FerrisKeyBrokerClient {
    /// Mints a genuine upstream FerrisKey `ES256` `access_token` + `refresh_token` + `id_token`
    /// via a headless 3-step loopback Abyss SSO exchange without altering user passwords.
    #[allow(clippy::too_many_arguments)]
    pub async fn mint_session_via_internal_abyss_broker(
        &self,
        idp_alias: &str,
        broker_client_id: &str,
        broker_client_secret: &str,
        callback_done_url: &str,
        external_sub: &str,
        email: &str,
        nickname: Option<String>,
        provider_tag: &'static str,
        scope: &str,
    ) -> Result<Value, FerrisKeyBrokerError> {
        let no_redirect = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .build()
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "FERRISKEY_HTTP_INIT_FAILED",
                    e.to_string(),
                )
            })?;

        let eff_scope = if scope.trim().is_empty() {
            "openid profile email"
        } else {
            scope.trim()
        };
        let mut login_url = Url::parse(&format!(
            "{}/realms/{}/broker/{idp_alias}/login",
            self.endpoints.base_url, self.endpoints.realm
        ))
        .map_err(|_| {
            FerrisKeyBrokerError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FERRISKEY_INVALID_URL",
                "Invalid FerrisKey Abyss login URL",
            )
        })?;
        login_url
            .query_pairs_mut()
            .append_pair("client_id", broker_client_id)
            .append_pair("redirect_uri", callback_done_url)
            .append_pair("response_type", "code")
            .append_pair("scope", eff_scope)
            .append_pair("state", "sc_loopback");

        let step1 = no_redirect.get(login_url).send().await.map_err(|e| {
            FerrisKeyBrokerError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "FERRISKEY_ABYSS_LOGIN_UNREACHABLE",
                format!("Failed to initiate FerrisKey Abyss broker login: {e}"),
            )
        })?;
        if !step1.status().is_redirection() {
            let st = step1.status();
            let detail = step1.text().await.unwrap_or_default();
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_ABYSS_LOGIN_FAILED",
                format!("FerrisKey Abyss login returned HTTP {st}: {detail}"),
            ));
        }
        let loc1 = step1
            .headers()
            .get(axum::http::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                FerrisKeyBrokerError::new(
                    StatusCode::BAD_GATEWAY,
                    "FERRISKEY_ABYSS_MISSING_LOCATION",
                    "FerrisKey Abyss login 302 response omitted Location header",
                )
            })?;
        let parsed_loc1 = Url::parse(loc1).map_err(|_| {
            FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_ABYSS_INVALID_LOCATION",
                format!("Invalid Abyss IdP Location URL: {loc1}"),
            )
        })?;
        let mut broker_state = None;
        let mut broker_nonce = None;
        for (k, v) in parsed_loc1.query_pairs() {
            if k == "state" {
                broker_state = Some(v.into_owned());
            } else if k == "nonce" {
                broker_nonce = Some(v.into_owned());
            }
        }
        let Some(broker_state) = broker_state else {
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_ABYSS_MISSING_STATE",
                "FerrisKey Abyss login redirect did not include broker state",
            ));
        };

        let bridge_code = mint_internal_broker_assertion_code(
            external_sub,
            email,
            nickname,
            provider_tag,
            broker_nonce,
        );

        let mut cb_url = Url::parse(&format!(
            "{}/realms/{}/broker/{idp_alias}/endpoint",
            self.endpoints.base_url, self.endpoints.realm
        ))
        .map_err(|_| {
            FerrisKeyBrokerError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "FERRISKEY_INVALID_URL",
                "Invalid FerrisKey Abyss callback endpoint URL",
            )
        })?;
        cb_url
            .query_pairs_mut()
            .append_pair("code", &bridge_code)
            .append_pair("state", &broker_state);

        let mut step2 = no_redirect.get(cb_url.clone()).send().await.map_err(|e| {
            FerrisKeyBrokerError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "FERRISKEY_ABYSS_CALLBACK_UNREACHABLE",
                format!("Failed to reach FerrisKey Abyss callback endpoint: {e}"),
            )
        })?;
        if step2.status() == StatusCode::METHOD_NOT_ALLOWED {
            step2 = no_redirect.post(cb_url).send().await.map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_ABYSS_CALLBACK_UNREACHABLE",
                    format!("Failed to POST FerrisKey Abyss callback endpoint: {e}"),
                )
            })?;
        }
        if !step2.status().is_redirection() {
            let st = step2.status();
            let detail = step2.text().await.unwrap_or_default();
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_ABYSS_CALLBACK_FAILED",
                format!("FerrisKey Abyss callback returned HTTP {st}: {detail}"),
            ));
        }
        let loc2 = step2
            .headers()
            .get(axum::http::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| {
                FerrisKeyBrokerError::new(
                    StatusCode::BAD_GATEWAY,
                    "FERRISKEY_ABYSS_CALLBACK_NO_LOCATION",
                    "FerrisKey Abyss callback omitted client redirect Location",
                )
            })?;
        let parsed_loc2 = Url::parse(loc2).map_err(|_| {
            FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_ABYSS_CALLBACK_INVALID_LOCATION",
                format!("Invalid FerrisKey client redirect URL: {loc2}"),
            )
        })?;
        let fk_authz_code = parsed_loc2
            .query_pairs()
            .find(|(k, _)| k == "code")
            .map(|(_, v)| v.into_owned())
            .ok_or_else(|| {
                FerrisKeyBrokerError::new(
                    StatusCode::BAD_GATEWAY,
                    "FERRISKEY_ABYSS_MISSING_AUTHZ_CODE",
                    format!("FerrisKey client redirect did not contain code: {loc2}"),
                )
            })?;

        let mut token_form = vec![
            ("grant_type", "authorization_code"),
            ("client_id", broker_client_id),
            ("code", fk_authz_code.as_str()),
            ("redirect_uri", callback_done_url),
        ];
        if !broker_client_secret.trim().is_empty() {
            token_form.push(("client_secret", broker_client_secret));
        }

        let step3 = self
            .http
            .post(self.endpoints.token_url())
            .timeout(FERRISKEY_HTTP_TIMEOUT)
            .form(&token_form)
            .send()
            .await
            .map_err(|e| {
                FerrisKeyBrokerError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "FERRISKEY_TOKEN_UNREACHABLE",
                    format!("Failed to exchange FerrisKey authorization_code: {e}"),
                )
            })?;
        if !step3.status().is_success() {
            let st = step3.status();
            let detail = step3.text().await.unwrap_or_default();
            return Err(FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_TOKEN_EXCHANGE_FAILED",
                format!("FerrisKey authorization_code token grant returned HTTP {st}: {detail}"),
            ));
        }
        step3.json::<Value>().await.map_err(|e| {
            FerrisKeyBrokerError::new(
                StatusCode::BAD_GATEWAY,
                "FERRISKEY_INVALID_TOKEN_JSON",
                format!("FerrisKey token endpoint returned invalid JSON: {e}"),
            )
        })
    }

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

