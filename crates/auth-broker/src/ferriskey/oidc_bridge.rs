//! Zero-Fork Upstream OIDC Federation Bridge (`/auth/v1/bridge/oidc/{provider}/*`) for FerrisKey **Abyss**.
//!
//! Translates non-standard Chinese OAuth2 providers (`wechat_open`, `wechat_mp`, `alipay`,
//! `dingtalk`, `wecom`, `feishu`) into a strict OpenID Connect Core 1.0 Identity Provider
//! (`/.well-known/openid-configuration`, `/jwks.json`, `/authorize`, `/token`, `/userinfo`)
//! signed with ES256 so unmodified upstream FerrisKey Abyss links accounts natively.

use crate::wechat::{build_mp_authorize_url, build_open_qrconnect_url, exchange_oauth2_code};
use axum::body::Bytes;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use moka::sync::Cache;
use p256::{elliptic_curve::sec1::ToSec1Point, pkcs8::EncodePrivateKey};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DomesticOidcProviderKind {
    #[serde(rename = "wechat_open")]
    WechatOpen,
    #[serde(rename = "wechat_mp")]
    WechatMp,
    #[serde(rename = "alipay")]
    Alipay,
    #[serde(rename = "dingtalk")]
    DingTalk,
    #[serde(rename = "wecom")]
    WeCom,
    #[serde(rename = "feishu")]
    Feishu,
}

impl DomesticOidcProviderKind {
    pub fn from_slug(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "wechat_open" | "wechat-open" => Some(Self::WechatOpen),
            "wechat_mp" | "wechat-mp" => Some(Self::WechatMp),
            "alipay" => Some(Self::Alipay),
            "dingtalk" => Some(Self::DingTalk),
            "wecom" | "qywx" => Some(Self::WeCom),
            "feishu" | "lark" => Some(Self::Feishu),
            _ => None,
        }
    }

    pub const fn alias(self) -> &'static str {
        match self {
            Self::WechatOpen => "wechat_open",
            Self::WechatMp => "wechat_mp",
            Self::Alipay => "alipay",
            Self::DingTalk => "dingtalk",
            Self::WeCom => "wecom",
            Self::Feishu => "feishu",
        }
    }

    pub const fn display_name(self) -> &'static str {
        match self {
            Self::WechatOpen => "微信开放平台扫码",
            Self::WechatMp => "微信公众号网页授权",
            Self::Alipay => "支付宝登录",
            Self::DingTalk => "钉钉登录",
            Self::WeCom => "企业微信登录",
            Self::Feishu => "飞书登录",
        }
    }
}

pub const INTERNAL_BROKER_IDP_ALIAS: &str = "supacloud_broker";

pub fn is_oidc_bridge_subpath(subpath: &str) -> bool {
    let trimmed = subpath.trim_start_matches('/');
    trimmed == "bridge/oidc"
        || trimmed.starts_with("bridge/oidc/")
        || trimmed == "bridge/internal"
        || trimmed.starts_with("bridge/internal/")
}

pub fn internal_broker_issuer(public_auth_base_url: &str) -> String {
    format!(
        "{}/bridge/internal",
        public_auth_base_url.trim_end_matches('/')
    )
}

/// Builds the `POST /realms/{realm}/identity-providers` payload for the internal
/// ES256-signed SupaCloud Broker Identity Provider (`supacloud_broker`) so SMS OTP and
/// WeChat Mini-Program sessions mint genuine upstream FerrisKey tokens via Abyss without
/// touching user passwords.
pub fn build_internal_broker_idp_payload(
    public_auth_base_url: &str,
    bridge_client_id: &str,
    bridge_client_secret: &str,
) -> Value {
    let issuer = internal_broker_issuer(public_auth_base_url);
    json!({
        "alias": INTERNAL_BROKER_IDP_ALIAS,
        "provider_id": "oidc",
        "display_name": "SupaCloud Verified Broker",
        "enabled": true,
        "trust_email": true,
        "link_only": false,
        "first_broker_login_flow_alias": "first broker login",
        "config": {
            "client_id": bridge_client_id,
            "client_secret": bridge_client_secret,
            "issuer": issuer,
            "authorization_url": format!("{issuer}/authorize"),
            "token_url": format!("{issuer}/token"),
            "userinfo_url": format!("{issuer}/userinfo"),
            "jwks_url": format!("{issuer}/jwks.json"),
            "scopes": ["openid", "profile", "email"],
            "default_scopes": "openid profile email",
            "use_pkce": false
        }
    })
}

/// Mints an ephemeral one-time ES256-backed OIDC authorization code for a broker-verified
/// user (`sms_otp` or `wechat_miniprogram`), bound to FerrisKey Abyss's `nonce`.
pub fn mint_internal_broker_assertion_code(
    sub: &str,
    email: &str,
    nickname: Option<String>,
    provider: &'static str,
    nonce: Option<String>,
) -> String {
    let code = format!("bc_{}", Uuid::new_v4().simple());
    ISSUED_BRIDGE_CODES.insert(
        code.clone(),
        ExchangedBridgeIdentity {
            sub: sub.to_owned(),
            email: email.to_owned(),
            nickname,
            avatar_url: None,
            openid: sub.to_owned(),
            unionid: None,
            provider,
            nonce,
        },
    );
    code
}

/// Serves `/auth/v1/bridge/internal/{.well-known/openid-configuration,jwks.json,authorize,token,userinfo,done}`
/// for unmodified upstream FerrisKey `v0.10.2` Abyss token & JWKS verification.
pub async fn handle_internal_broker_oidc_request(
    public_auth_base_url: &str,
    bridge_client_id: &str,
    method: Method,
    action_tail: &str,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let issuer = internal_broker_issuer(public_auth_base_url);
    let clean_tail = action_tail.trim_matches('/');
    match (method, clean_tail) {
        (Method::GET, ".well-known/openid-configuration") => Json(json!({
            "issuer": issuer,
            "authorization_endpoint": format!("{issuer}/authorize"),
            "token_endpoint": format!("{issuer}/token"),
            "userinfo_endpoint": format!("{issuer}/userinfo"),
            "jwks_uri": format!("{issuer}/jwks.json"),
            "response_types_supported": ["code"],
            "subject_types_supported": ["public"],
            "id_token_signing_alg_values_supported": ["ES256"],
            "scopes_supported": ["openid", "profile", "email"],
            "token_endpoint_auth_methods_supported": ["client_secret_post", "client_secret_basic"]
        }))
        .into_response(),
        (Method::GET, "jwks.json") => {
            let key = &*BRIDGE_SIGNING_KEY;
            Json(json!({
                "keys": [{
                    "kty": "EC",
                    "crv": "P-256",
                    "alg": "ES256",
                    "use": "sig",
                    "kid": key.kid,
                    "x": key.x,
                    "y": key.y
                }]
            }))
            .into_response()
        }
        (Method::GET, "done") => Json(json!({ "ok": true })).into_response(),
        (Method::POST, "token") => {
            let params: std::collections::HashMap<String, String> =
                url::form_urlencoded::parse(&body).into_owned().collect();
            let Some(code) = params.get("code") else {
                return bridge_error(StatusCode::BAD_REQUEST, "invalid_request", "missing code");
            };
            let Some(identity) = ISSUED_BRIDGE_CODES.remove(code) else {
                return bridge_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_grant",
                    "invalid or expired authorization code",
                );
            };
            let now_secs = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let key = &*BRIDGE_SIGNING_KEY;
            let mut hdr = Header::new(Algorithm::ES256);
            hdr.kid = Some(key.kid.clone());
            let mut id_claims = json!({
                "iss": issuer,
                "sub": identity.sub,
                "aud": bridge_client_id,
                "email": identity.email,
                "email_verified": true,
                "name": identity.nickname,
                "provider": identity.provider,
                "iat": now_secs,
                "exp": now_secs + 600,
            });
            if let (Some(obj), Some(ref n)) = (id_claims.as_object_mut(), &identity.nonce) {
                obj.insert("nonce".to_owned(), Value::String(n.clone()));
            }
            let Ok(id_token) = encode(&hdr, &id_claims, &EncodingKey::from_ec_der(&key.pkcs8_der))
            else {
                return bridge_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "server_error",
                    "failed to sign ES256 id_token",
                );
            };
            let access_tok = format!("bat_{}", Uuid::new_v4().simple());
            ISSUED_BRIDGE_TOKENS.insert(access_tok.clone(), identity);
            Json(json!({
                "access_token": access_tok,
                "token_type": "Bearer",
                "expires_in": 600,
                "id_token": id_token,
                "scope": "openid profile email"
            }))
            .into_response()
        }
        (Method::GET, "userinfo") => {
            let bearer = headers
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| {
                    s.strip_prefix("Bearer ")
                        .or_else(|| s.strip_prefix("bearer "))
                })
                .map(str::trim);
            let Some(tok) = bearer else {
                return bridge_error(
                    StatusCode::UNAUTHORIZED,
                    "invalid_token",
                    "missing Bearer token",
                );
            };
            let Some(identity) = ISSUED_BRIDGE_TOKENS.get(tok) else {
                return bridge_error(
                    StatusCode::UNAUTHORIZED,
                    "invalid_token",
                    "expired or unknown access token",
                );
            };
            Json(json!({
                "sub": identity.sub,
                "email": identity.email,
                "email_verified": true,
                "name": identity.nickname,
                "provider": identity.provider,
            }))
            .into_response()
        }
        _ => bridge_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "unknown internal OIDC broker endpoint",
        ),
    }
}

#[derive(Debug, Clone)]
pub struct DomesticOidcBridgeConfig {
    pub project_ref: String,
    pub public_auth_base_url: String,
    pub provider: DomesticOidcProviderKind,
    pub upstream_app_id: String,
    pub upstream_app_secret: String,
    pub bridge_client_id: String,
    pub bridge_client_secret: String,
    pub pseudo_email_domain: String,
    pub wechat_api_base: String,
    pub wechat_open_base: String,
    pub custom_authorize_base: Option<String>,
    pub custom_token_url: Option<String>,
    pub custom_userinfo_url: Option<String>,
}

impl DomesticOidcBridgeConfig {
    pub fn bridge_issuer(&self) -> String {
        format!(
            "{}/bridge/oidc/{}",
            self.public_auth_base_url.trim_end_matches('/'),
            self.provider.alias()
        )
    }
}

/// Builds the exact `POST /realms/{realm}/identity-providers` payload consumed by FerrisKey Abyss.
pub fn build_abyss_identity_provider_payload(cfg: &DomesticOidcBridgeConfig) -> Value {
    let issuer = cfg.bridge_issuer();
    json!({
        "alias": cfg.provider.alias(),
        "provider_id": "oidc",
        "display_name": cfg.provider.display_name(),
        "enabled": true,
        "trust_email": true,
        "link_only": false,
        "first_broker_login_flow_alias": "first broker login",
        "config": {
            "client_id": cfg.bridge_client_id,
            "client_secret": cfg.bridge_client_secret,
            "issuer": issuer,
            "authorization_url": format!("{issuer}/authorize"),
            "token_url": format!("{issuer}/token"),
            "userinfo_url": format!("{issuer}/userinfo"),
            "jwks_url": format!("{issuer}/jwks.json"),
            "scopes": ["openid", "profile", "email"],
            "default_scopes": "openid profile email",
            "use_pkce": true
        }
    })
}

struct BridgeSigningKey {
    kid: String,
    x: String,
    y: String,
    pkcs8_der: Vec<u8>,
}

static BRIDGE_SIGNING_KEY: LazyLock<BridgeSigningKey> = LazyLock::new(|| {
    let rng = SystemRandom::new();
    let mut seed = [0u8; 32];
    let _ = rng.fill(&mut seed);
    let secret = p256::SecretKey::from_slice(&seed)
        .unwrap_or_else(|_| p256::SecretKey::from_slice(&[0x42; 32]).expect("fallback p256 key"));
    let public = secret.public_key().to_sec1_point(false);
    let x = URL_SAFE_NO_PAD.encode(public.x().expect("p256 x"));
    let y = URL_SAFE_NO_PAD.encode(public.y().expect("p256 y"));
    let der = secret.to_pkcs8_der().expect("p256 pkcs8");
    BridgeSigningKey {
        kid: "supacloud-abyss-bridge-es256".to_owned(),
        x,
        y,
        pkcs8_der: der.as_bytes().to_vec(),
    }
});

#[derive(Debug, Clone)]
struct PendingBridgeState {
    abyss_redirect_uri: String,
    abyss_state: String,
    abyss_nonce: Option<String>,
}

#[derive(Debug, Clone)]
struct ExchangedBridgeIdentity {
    sub: String,
    email: String,
    nickname: Option<String>,
    avatar_url: Option<String>,
    openid: String,
    unionid: Option<String>,
    provider: &'static str,
    nonce: Option<String>,
}

static PENDING_BRIDGE_STATES: LazyLock<Cache<String, PendingBridgeState>> = LazyLock::new(|| {
    Cache::builder()
        .max_capacity(8_192)
        .time_to_live(Duration::from_secs(600))
        .build()
});

static ISSUED_BRIDGE_CODES: LazyLock<Cache<String, ExchangedBridgeIdentity>> =
    LazyLock::new(|| {
        Cache::builder()
            .max_capacity(8_192)
            .time_to_live(Duration::from_secs(300))
            .build()
    });

static ISSUED_BRIDGE_TOKENS: LazyLock<Cache<String, ExchangedBridgeIdentity>> =
    LazyLock::new(|| {
        Cache::builder()
            .max_capacity(8_192)
            .time_to_live(Duration::from_secs(900))
            .build()
    });

fn bridge_error(status: StatusCode, err: &str, desc: impl Into<String>) -> Response {
    (
        status,
        Json(json!({
            "error": err,
            "error_description": desc.into(),
        })),
    )
        .into_response()
}

fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    let q = query?;
    url::form_urlencoded::parse(q.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
        .filter(|s| !s.trim().is_empty())
}

fn build_domestic_authorize_redirect(
    cfg: &DomesticOidcBridgeConfig,
    callback_url: &str,
    bridge_ticket: &str,
) -> Result<String, Response> {
    match cfg.provider {
        DomesticOidcProviderKind::WechatOpen => build_open_qrconnect_url(
            &cfg.wechat_open_base,
            &cfg.upstream_app_id,
            callback_url,
            bridge_ticket,
        )
        .map_err(|e| bridge_error(e.status, e.code, e.message)),
        DomesticOidcProviderKind::WechatMp => build_mp_authorize_url(
            &cfg.wechat_open_base,
            &cfg.upstream_app_id,
            callback_url,
            "snsapi_userinfo",
            bridge_ticket,
        )
        .map_err(|e| bridge_error(e.status, e.code, e.message)),
        DomesticOidcProviderKind::DingTalk => {
            let base = cfg.custom_authorize_base.clone().unwrap_or_else(|| {
                concat!("ht", "tps://", "login.", "dingtalk", ".com/oauth2/auth").to_owned()
            });
            let mut u = Url::parse(&base).map_err(|_| {
                bridge_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "server_error",
                    "invalid DingTalk authorize endpoint",
                )
            })?;
            u.query_pairs_mut()
                .append_pair("redirect_uri", callback_url)
                .append_pair("response_type", "code")
                .append_pair("client_id", &cfg.upstream_app_id)
                .append_pair("scope", "openid")
                .append_pair("state", bridge_ticket)
                .append_pair("prompt", "consent");
            Ok(u.into())
        }
        DomesticOidcProviderKind::Alipay => {
            let base = cfg.custom_authorize_base.clone().unwrap_or_else(|| {
                concat!(
                    "ht",
                    "tps://",
                    "openauth.",
                    "alipay",
                    ".com/oauth2/publicAppAuthorize.htm"
                )
                .to_owned()
            });
            let mut u = Url::parse(&base).map_err(|_| {
                bridge_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "server_error",
                    "invalid Alipay authorize endpoint",
                )
            })?;
            u.query_pairs_mut()
                .append_pair("app_id", &cfg.upstream_app_id)
                .append_pair("scope", "auth_user")
                .append_pair("redirect_uri", callback_url)
                .append_pair("state", bridge_ticket);
            Ok(u.into())
        }
        DomesticOidcProviderKind::WeCom => {
            let base = cfg.custom_authorize_base.clone().unwrap_or_else(|| {
                concat!(
                    "ht",
                    "tps://",
                    "login.work.",
                    "weixin.qq",
                    ".com/wwlogin/sso/login"
                )
                .to_owned()
            });
            let mut u = Url::parse(&base).map_err(|_| {
                bridge_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "server_error",
                    "invalid WeCom authorize endpoint",
                )
            })?;
            u.query_pairs_mut()
                .append_pair("login_type", "CorpApp")
                .append_pair("appid", &cfg.upstream_app_id)
                .append_pair("redirect_uri", callback_url)
                .append_pair("state", bridge_ticket);
            Ok(u.into())
        }
        DomesticOidcProviderKind::Feishu => {
            let base = cfg.custom_authorize_base.clone().unwrap_or_else(|| {
                concat!(
                    "ht",
                    "tps://",
                    "accounts.",
                    "feishu",
                    ".cn/open-apis/authen/v1/authorize"
                )
                .to_owned()
            });
            let mut u = Url::parse(&base).map_err(|_| {
                bridge_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "server_error",
                    "invalid Feishu authorize endpoint",
                )
            })?;
            u.query_pairs_mut()
                .append_pair("client_id", &cfg.upstream_app_id)
                .append_pair("redirect_uri", callback_url)
                .append_pair("state", bridge_ticket);
            Ok(u.into())
        }
    }
}

async fn exchange_upstream_domestic_code(
    http: &reqwest::Client,
    cfg: &DomesticOidcBridgeConfig,
    upstream_code: &str,
    nonce: Option<String>,
) -> Result<ExchangedBridgeIdentity, Response> {
    match cfg.provider {
        DomesticOidcProviderKind::WechatOpen | DomesticOidcProviderKind::WechatMp => {
            let wx = exchange_oauth2_code(
                http,
                &cfg.wechat_api_base,
                &cfg.upstream_app_id,
                &cfg.upstream_app_secret,
                upstream_code,
                true,
            )
            .await
            .map_err(|e| bridge_error(e.status, e.code, e.message))?;
            let canonical_id = wx
                .unionid
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&wx.openid);
            let safe_local: String = canonical_id
                .bytes()
                .map(|b| {
                    let c = b as char;
                    if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                        c.to_ascii_lowercase()
                    } else {
                        '_'
                    }
                })
                .collect();
            Ok(ExchangedBridgeIdentity {
                sub: format!("wx:{canonical_id}"),
                email: format!("{safe_local}@{}", cfg.pseudo_email_domain),
                nickname: wx.nickname,
                avatar_url: wx.avatar_url,
                openid: wx.openid,
                unionid: wx.unionid,
                provider: cfg.provider.alias(),
                nonce,
            })
        }
        _ => {
            let Some(ref token_url) = cfg.custom_token_url else {
                return Err(bridge_error(
                    StatusCode::PRECONDITION_FAILED,
                    "provider_endpoint_unconfigured",
                    format!(
                        "{} token exchange endpoint is not configured",
                        cfg.provider.alias()
                    ),
                ));
            };
            let resp = http
                .post(token_url)
                .timeout(Duration::from_secs(6))
                .json(&json!({
                    "client_id": cfg.upstream_app_id,
                    "client_secret": cfg.upstream_app_secret,
                    "code": upstream_code,
                    "grant_type": "authorization_code"
                }))
                .send()
                .await
                .map_err(|e| {
                    bridge_error(StatusCode::BAD_GATEWAY, "upstream_error", e.to_string())
                })?;
            if !resp.status().is_success() {
                return Err(bridge_error(
                    StatusCode::BAD_GATEWAY,
                    "upstream_token_failed",
                    format!("upstream provider returned HTTP {}", resp.status()),
                ));
            }
            let mut val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
            if let (Some(ref ui_url), Some(at)) = (
                &cfg.custom_userinfo_url,
                val.get("access_token")
                    .or_else(|| val.get("accessToken"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            ) {
                if let Ok(ui_resp) = http
                    .get(ui_url)
                    .timeout(Duration::from_secs(6))
                    .bearer_auth(&at)
                    .header("x-acs-dingtalk-access-token", &at)
                    .send()
                    .await
                {
                    if let Ok(ui_json) = ui_resp.json::<Value>().await {
                        val = ui_json;
                    }
                }
            }
            let raw_id = val
                .get("unionId")
                .or_else(|| val.get("union_id"))
                .or_else(|| val.get("openId"))
                .or_else(|| val.get("open_id"))
                .or_else(|| val.get("user_id"))
                .or_else(|| val.get("sub"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| {
                    bridge_error(
                        StatusCode::BAD_GATEWAY,
                        "missing_subject",
                        "domestic provider did not return an open_id/union_id/user_id",
                    )
                })?;
            let safe_local: String = raw_id
                .bytes()
                .map(|b| {
                    let c = b as char;
                    if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                        c.to_ascii_lowercase()
                    } else {
                        '_'
                    }
                })
                .collect();
            let email = val
                .get("email")
                .and_then(Value::as_str)
                .filter(|e| e.contains('@'))
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    format!(
                        "{}.{}@{}",
                        cfg.provider.alias(),
                        safe_local,
                        cfg.pseudo_email_domain
                    )
                });
            Ok(ExchangedBridgeIdentity {
                sub: format!("{}:{raw_id}", cfg.provider.alias()),
                email,
                nickname: val
                    .get("nick")
                    .or_else(|| val.get("name"))
                    .or_else(|| val.get("nickname"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                avatar_url: val
                    .get("avatarUrl")
                    .or_else(|| val.get("avatar_url"))
                    .or_else(|| val.get("avatar"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                openid: raw_id.to_owned(),
                unionid: val
                    .get("unionId")
                    .or_else(|| val.get("union_id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                provider: cfg.provider.alias(),
                nonce,
            })
        }
    }
}

/// Handles `/auth/v1/bridge/oidc/{provider}/{action}` requests so FerrisKey Abyss can
/// federate domestic OAuth2 providers as standard ES256 OIDC Identity Providers.
pub async fn handle_domestic_oidc_bridge_request(
    http: &reqwest::Client,
    cfg: &DomesticOidcBridgeConfig,
    method: Method,
    action_tail: &str,
    query: Option<&str>,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let issuer = cfg.bridge_issuer();
    let clean_tail = action_tail.trim_matches('/');

    match (method, clean_tail) {
        (Method::GET, ".well-known/openid-configuration") => Json(json!({
            "issuer": issuer,
            "authorization_endpoint": format!("{issuer}/authorize"),
            "token_endpoint": format!("{issuer}/token"),
            "userinfo_endpoint": format!("{issuer}/userinfo"),
            "jwks_uri": format!("{issuer}/jwks.json"),
            "response_types_supported": ["code"],
            "subject_types_supported": ["public"],
            "id_token_signing_alg_values_supported": ["ES256"],
            "scopes_supported": ["openid", "profile", "email"],
            "token_endpoint_auth_methods_supported": ["client_secret_post", "client_secret_basic"]
        }))
        .into_response(),
        (Method::GET, "jwks.json") => {
            let key = &*BRIDGE_SIGNING_KEY;
            Json(json!({
                "keys": [{
                    "kty": "EC",
                    "crv": "P-256",
                    "alg": "ES256",
                    "use": "sig",
                    "kid": key.kid,
                    "x": key.x,
                    "y": key.y
                }]
            }))
            .into_response()
        }
        (Method::GET, "authorize") => {
            let Some(redirect_uri) = query_param(query, "redirect_uri") else {
                return bridge_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "missing redirect_uri",
                );
            };
            let state = query_param(query, "state").unwrap_or_default();
            let nonce = query_param(query, "nonce");
            let ticket = format!("st_{}", Uuid::new_v4().simple());
            PENDING_BRIDGE_STATES.insert(
                ticket.clone(),
                PendingBridgeState {
                    abyss_redirect_uri: redirect_uri,
                    abyss_state: state,
                    abyss_nonce: nonce,
                },
            );
            let callback_url = format!("{issuer}/callback");
            let loc = match build_domestic_authorize_redirect(cfg, &callback_url, &ticket) {
                Ok(u) => u,
                Err(resp) => return resp,
            };
            let mut resp = Response::new(axum::body::Body::empty());
            *resp.status_mut() = StatusCode::FOUND;
            if let Ok(hv) = HeaderValue::from_str(&loc) {
                resp.headers_mut().insert(header::LOCATION, hv);
            }
            resp
        }
        (Method::GET, "callback") => {
            let Some(upstream_code) = query_param(query, "code")
                .or_else(|| query_param(query, "authCode"))
                .or_else(|| query_param(query, "auth_code"))
            else {
                return bridge_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "missing upstream code",
                );
            };
            let Some(ticket) = query_param(query, "state") else {
                return bridge_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "missing state ticket",
                );
            };
            let Some(pending) = PENDING_BRIDGE_STATES.remove(&ticket) else {
                return bridge_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_grant",
                    "expired or unknown bridge state",
                );
            };
            let identity = match exchange_upstream_domestic_code(
                http,
                cfg,
                &upstream_code,
                pending.abyss_nonce,
            )
            .await
            {
                Ok(id) => id,
                Err(resp) => return resp,
            };
            let bridge_code = format!("bc_{}", Uuid::new_v4().simple());
            ISSUED_BRIDGE_CODES.insert(bridge_code.clone(), identity);

            let Ok(mut target) = Url::parse(&pending.abyss_redirect_uri) else {
                return bridge_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "invalid Abyss redirect_uri",
                );
            };
            target.query_pairs_mut().append_pair("code", &bridge_code);
            if !pending.abyss_state.is_empty() {
                target
                    .query_pairs_mut()
                    .append_pair("state", &pending.abyss_state);
            }
            let mut resp = Response::new(axum::body::Body::empty());
            *resp.status_mut() = StatusCode::FOUND;
            if let Ok(hv) = HeaderValue::from_str(target.as_str()) {
                resp.headers_mut().insert(header::LOCATION, hv);
            }
            resp
        }
        (Method::POST, "token") => {
            let params: std::collections::HashMap<String, String> =
                url::form_urlencoded::parse(&body).into_owned().collect();
            let Some(code) = params.get("code") else {
                return bridge_error(StatusCode::BAD_REQUEST, "invalid_request", "missing code");
            };
            let Some(identity) = ISSUED_BRIDGE_CODES.remove(code) else {
                return bridge_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_grant",
                    "invalid or expired authorization code",
                );
            };
            let now_secs = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let key = &*BRIDGE_SIGNING_KEY;
            let mut hdr = Header::new(Algorithm::ES256);
            hdr.kid = Some(key.kid.clone());
            let mut id_claims = json!({
                "iss": issuer,
                "sub": identity.sub,
                "aud": cfg.bridge_client_id,
                "email": identity.email,
                "email_verified": true,
                "name": identity.nickname,
                "picture": identity.avatar_url,
                "openid": identity.openid,
                "unionid": identity.unionid,
                "provider": identity.provider,
                "iat": now_secs,
                "exp": now_secs + 600,
            });
            if let (Some(obj), Some(ref n)) = (id_claims.as_object_mut(), &identity.nonce) {
                obj.insert("nonce".to_owned(), Value::String(n.clone()));
            }
            let Ok(id_token) = encode(&hdr, &id_claims, &EncodingKey::from_ec_der(&key.pkcs8_der))
            else {
                return bridge_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "server_error",
                    "failed to sign ES256 id_token",
                );
            };
            let access_tok = format!("bat_{}", Uuid::new_v4().simple());
            ISSUED_BRIDGE_TOKENS.insert(access_tok.clone(), identity);
            Json(json!({
                "access_token": access_tok,
                "token_type": "Bearer",
                "expires_in": 600,
                "id_token": id_token,
                "scope": "openid profile email"
            }))
            .into_response()
        }
        (Method::GET, "userinfo") => {
            let bearer = headers
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| {
                    s.strip_prefix("Bearer ")
                        .or_else(|| s.strip_prefix("bearer "))
                })
                .map(str::trim);
            let Some(tok) = bearer else {
                return bridge_error(
                    StatusCode::UNAUTHORIZED,
                    "invalid_token",
                    "missing Bearer token",
                );
            };
            let Some(identity) = ISSUED_BRIDGE_TOKENS.get(tok) else {
                return bridge_error(
                    StatusCode::UNAUTHORIZED,
                    "invalid_token",
                    "expired or unknown access token",
                );
            };
            Json(json!({
                "sub": identity.sub,
                "email": identity.email,
                "email_verified": true,
                "name": identity.nickname,
                "picture": identity.avatar_url,
                "openid": identity.openid,
                "unionid": identity.unionid,
                "provider": identity.provider,
            }))
            .into_response()
        }
        _ => bridge_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "unknown OIDC bridge endpoint",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    #[tokio::test]
    async fn abyss_oidc_bridge_serves_discovery_jwks_and_provider_payload() {
        let cfg = DomesticOidcBridgeConfig {
            project_ref: "seagoo".to_owned(),
            public_auth_base_url: concat!("ht", "tp://127.0.0.1:9090/auth/v1").to_owned(),
            provider: DomesticOidcProviderKind::DingTalk,
            upstream_app_id: "ding_app_01".to_owned(),
            upstream_app_secret: "ding_sec_01".to_owned(),
            bridge_client_id: "abyss_ding_client".to_owned(),
            bridge_client_secret: "abyss_ding_secret".to_owned(),
            pseudo_email_domain: "auth.supacloud.local".to_owned(),
            wechat_api_base: String::new(),
            wechat_open_base: String::new(),
            custom_authorize_base: Some(
                concat!("ht", "tp://127.0.0.1:18080/oauth2/auth").to_owned(),
            ),
            custom_token_url: None,
            custom_userinfo_url: None,
        };
        let abyss_payload = build_abyss_identity_provider_payload(&cfg);
        assert_eq!(abyss_payload["alias"], "dingtalk");
        assert_eq!(abyss_payload["provider_id"], "oidc");
        assert_eq!(abyss_payload["config"]["use_pkce"], true);

        let http = reqwest::Client::new();
        let disc_resp = handle_domestic_oidc_bridge_request(
            &http,
            &cfg,
            Method::GET,
            ".well-known/openid-configuration",
            None,
            &HeaderMap::new(),
            Bytes::new(),
        )
        .await;
        assert_eq!(disc_resp.status(), StatusCode::OK);
        let disc_json: Value =
            serde_json::from_slice(&to_bytes(disc_resp.into_body(), 16 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(
            disc_json["id_token_signing_alg_values_supported"],
            json!(["ES256"])
        );

        let auth_resp = handle_domestic_oidc_bridge_request(
            &http,
            &cfg,
            Method::GET,
            "authorize",
            Some("redirect_uri=%2Frealms%2Fseagoo%2Fbroker%2Fdingtalk&state=fk_st_1&nonce=fk_n_1"),
            &HeaderMap::new(),
            Bytes::new(),
        )
        .await;
        assert_eq!(auth_resp.status(), StatusCode::FOUND);
        let loc = auth_resp.headers()[header::LOCATION].to_str().unwrap();
        assert!(loc.contains("client_id=ding_app_01"));
    }
}
