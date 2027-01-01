//! Pure-Rust native WeChat authentication broker (`wechat_miniprogram`, `wechat_mp`, `wechat_open`).
//!
//! Replaces the legacy TypeScript Edge Function string-generation approach and the in-memory
//! `auth_wechat_configs` stub with:
//! - `enc:v2:` contextual envelope encryption in `public.project_control_secrets` (`scope = "wechat-auth"`),
//!   plus automatic encrypted sync into `public.project_secrets` (`WECHAT_MINIPROGRAM_APP_ID`,
//!   `WECHAT_MINIPROGRAM_APP_SECRET`, `WECHAT_MP_APP_ID`, `WECHAT_MP_APP_SECRET`) for migrated functions.
//! - Native data-plane endpoints `/auth/v1/wechat/miniprogram`, `/auth/v1/wechat/mp`, and
//!   `/auth/v1/wechat/open` that exchange WeChat codes server-side, optionally decrypt or exchange
//!   Mini-Program phone numbers (`phone_code` & AES-128-CBC `encrypted_data` + `iv` with `watermark.appid`
//!   verification, never exposing `session_key`), match migrated legacy pseudo-email users
//!   (`@wechat.com`, `@wechat.local`, or existing `openid` / `unionid` metadata) without creating
//!   duplicate accounts, and mint genuine local GoTrue sessions.

use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::future::Future;
use std::sync::Arc;
use supacloud_meta_db::MetaDbPool;

pub const WECHAT_AUTH_SCOPE: &str = "wechat-auth";
pub const WECHAT_OPEN_SECRET_NAME: &str = "open_client_secret";
pub const WECHAT_MINIPROGRAM_SECRET_NAME: &str = "miniprogram_app_secret";
pub const WECHAT_MP_SECRET_NAME: &str = "mp_app_secret";

pub const DEFAULT_WECHAT_API_BASE: &str = "https://api.weixin.qq.com";
pub const DEFAULT_WECHAT_OPEN_BASE: &str = "https://open.weixin.qq.com";
pub const WECHAT_API_BASE_ENV: &str = "SUPACLOUD_WECHAT_API_BASE";
pub const WECHAT_OPEN_BASE_ENV: &str = "SUPACLOUD_WECHAT_OPEN_BASE";

pub const DEFAULT_PSEUDO_EMAIL_DOMAIN: &str = "wechat.supacloud.local";
pub const DEFAULT_LEGACY_EMAIL_DOMAINS: &[&str] = &["wechat.com", "wechat.local"];
pub const DEFAULT_MP_OAUTH_SCOPE: &str = "snsapi_userinfo";

pub fn json_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    let msg = message.into();
    (
        status,
        Json(json!({
            "error": msg,
            "message": msg,
            "code": code,
        })),
    )
        .into_response()
}

/// Resolved tenant runtime context passed from `control-bff` into the data-plane
/// `/auth/v1/wechat/*` handlers after tenant identification and API key validation.
#[derive(Debug, Clone)]
pub struct WechatTenantAuthContext {
    pub project_ref: String,
    pub authority_project_ref: String,
    pub shared_auth_mode: bool,
    pub gotrue_base_url: String,
    pub gotrue_admin_token: String,
    pub gotrue_anon_token: String,
    pub project_api_url: String,
    pub site_url: Option<String>,
    pub uri_allow_list: Option<String>,
    pub client_ip: String,
    pub forwarded_proto: Option<String>,
    pub ferriskey_realm: Option<String>,
    pub ferriskey_broker_client_id: Option<String>,
    pub ferriskey_broker_client_secret: Option<String>,
}

/// State contract implemented by `supacloud-control-bff` (`ControlBffState`) and
/// deterministic in-memory test harnesses.
pub trait WechatAuthBrokerState: Send + Sync + 'static {
    fn authorize_project_route<'a>(
        &'a self,
        method: &'a Method,
        uri: &'a Uri,
        headers: &'a HeaderMap,
        project_ref: &'a str,
    ) -> impl Future<Output = Result<(), Response>> + Send + 'a;

    fn meta_pool(&self) -> Option<&MetaDbPool>;
    fn secrets_encryption_key(&self) -> &str;
    fn http_client(&self) -> &reqwest::Client;
    fn wechat_api_base(&self) -> &str;
    fn wechat_open_base(&self) -> &str;

    fn load_auth_wechat_memory(&self, project_ref: &str) -> Option<Value>;
    fn persist_auth_wechat_memory(&self, project_ref: &str, wechat: &Value);

    fn read_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
    ) -> Option<String>;
    fn write_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
        value_encrypted: String,
    );
    fn delete_control_secret_ciphertext_memory(&self, project_ref: &str, scope: &str, name: &str);
    fn upsert_project_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        name: &str,
        value_encrypted: String,
    );
}

impl<T: WechatAuthBrokerState + ?Sized> WechatAuthBrokerState for Arc<T> {
    fn authorize_project_route<'a>(
        &'a self,
        method: &'a Method,
        uri: &'a Uri,
        headers: &'a HeaderMap,
        project_ref: &'a str,
    ) -> impl Future<Output = Result<(), Response>> + Send + 'a {
        (**self).authorize_project_route(method, uri, headers, project_ref)
    }

    fn meta_pool(&self) -> Option<&MetaDbPool> {
        (**self).meta_pool()
    }

    fn secrets_encryption_key(&self) -> &str {
        (**self).secrets_encryption_key()
    }

    fn http_client(&self) -> &reqwest::Client {
        (**self).http_client()
    }

    fn wechat_api_base(&self) -> &str {
        (**self).wechat_api_base()
    }

    fn wechat_open_base(&self) -> &str {
        (**self).wechat_open_base()
    }

    fn load_auth_wechat_memory(&self, project_ref: &str) -> Option<Value> {
        (**self).load_auth_wechat_memory(project_ref)
    }

    fn persist_auth_wechat_memory(&self, project_ref: &str, wechat: &Value) {
        (**self).persist_auth_wechat_memory(project_ref, wechat);
    }

    fn read_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
    ) -> Option<String> {
        (**self).read_control_secret_ciphertext_memory(project_ref, scope, name)
    }

    fn write_control_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        scope: &str,
        name: &str,
        value_encrypted: String,
    ) {
        (**self).write_control_secret_ciphertext_memory(project_ref, scope, name, value_encrypted);
    }

    fn delete_control_secret_ciphertext_memory(&self, project_ref: &str, scope: &str, name: &str) {
        (**self).delete_control_secret_ciphertext_memory(project_ref, scope, name);
    }

    fn upsert_project_secret_ciphertext_memory(
        &self,
        project_ref: &str,
        name: &str,
        value_encrypted: String,
    ) {
        (**self).upsert_project_secret_ciphertext_memory(project_ref, name, value_encrypted);
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct WechatOpenConfig {
    pub enabled: bool,
    pub app_id: String,
    #[serde(default)]
    pub redirect_uri: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WechatMiniProgramConfig {
    pub enabled: bool,
    pub app_id: String,
    pub pseudo_email_domain: String,
    pub legacy_email_domains: Vec<String>,
}

impl Default for WechatMiniProgramConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            app_id: String::new(),
            pseudo_email_domain: DEFAULT_PSEUDO_EMAIL_DOMAIN.to_owned(),
            legacy_email_domains: DEFAULT_LEGACY_EMAIL_DOMAINS
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WechatMpConfig {
    pub enabled: bool,
    pub app_id: String,
    #[serde(default)]
    pub redirect_uri: String,
    pub scope: String,
}

impl Default for WechatMpConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            app_id: String::new(),
            redirect_uri: String::new(),
            scope: DEFAULT_MP_OAUTH_SCOPE.to_owned(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct WechatProjectConfig {
    pub open: WechatOpenConfig,
    pub miniprogram: WechatMiniProgramConfig,
    pub mp: WechatMpConfig,
}

mod login;
mod provider;
mod state;

pub use login::{handle_data_plane_wechat_request, is_wechat_auth_subpath};
pub use provider::{
    build_mp_authorize_url, build_open_qrconnect_url, decrypt_miniprogram_encrypted_phone,
    exchange_miniprogram_code, exchange_miniprogram_phone_code, exchange_oauth2_code,
    normalize_wechat_phone, MiniProgramCodeSession, WechatOAuthExchangeResult, WechatProviderError,
};
pub use state::{
    disable_wechat_studio_provider, get_auth_wechat, is_wechat_provider_key,
    load_wechat_config_status, post_auth_wechat, post_auth_wechat_miniprogram, post_auth_wechat_mp,
    post_auth_wechat_open, read_wechat_studio_provider_entries, upsert_wechat_studio_provider,
};

#[cfg(test)]
mod tests;
