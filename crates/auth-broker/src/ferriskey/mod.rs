//! Zero-Fork FerrisKey (`v0.10.x`) multi-realm integration for SupaCloud.
//!
//! Architectural boundaries:
//! 1. FerrisKey runs unmodified upstream (`ghcr.io/ferriskey/ferriskey-api:0.10.2` or native
//!    `ferriskey-api` binary) against its dedicated `supacloud_iam` PostgreSQL database.
//! 2. Each SupaCloud project maps 1:1 to an isolated FerrisKey Realm (`realm_name == project_ref`).
//! 3. Domestic identity flows that are not standard OIDC (WeChat Mini-Program `code2Session`,
//!    Tencent Cloud SMS OTP, WeChat Open QR, WeChat MP, Alipay, DingTalk, WeCom, Feishu) execute
//!    outside FerrisKey via:
//!    - Abyss Upstream OIDC Federation (`oidc_bridge`) for browser redirect providers, and
//!    - RFC 8693 Token Exchange (`urn:ietf:params:oauth:grant-type:token-exchange`) for native
//!      API flows (`wechat/miniprogram`, `sms_otp`).
//! 4. FerrisKey Signed Webhooks (`x-ferriskey-signature` + `x-ferriskey-timestamp`) synchronize a
//!    read-only `auth.users` projection into each tenant's `supa_<ref>` database so business
//!    foreign keys, triggers, and `auth.uid()` / `auth.jwt()` RLS policies remain intact.

pub mod client;
pub mod migration;
pub mod oidc_bridge;
pub mod session;
pub mod sms_otp;
pub mod webhook;

pub use client::{
    build_broker_subject_assertion, invalidate_cached_ferriskey_admin_token,
    resolve_or_exchange_ferriskey_admin_token, sanitize_ferriskey_public_jwks,
    FerrisKeyAdminCredentials, FerrisKeyAegisMapperSpec, FerrisKeyBrokerClient,
    FerrisKeyBrokerError, FerrisKeyClientSpec, FerrisKeyProvisionBlueprint,
    FerrisKeyRealmSettingsSpec, FerrisKeyTokenExchangeRequest, FerrisKeyUserUpsertInput,
    ProvisionedFerrisKeyRealm, DEFAULT_FERRISKEY_ADMIN_CLIENT_ID, DEFAULT_FERRISKEY_ADMIN_REALM,
    DEFAULT_FERRISKEY_PORT, RFC8693_ACCESS_TOKEN_TYPE, RFC8693_REFRESH_TOKEN_TYPE,
    RFC8693_TOKEN_EXCHANGE_GRANT,
};
pub use migration::{
    build_ferris_ctl_import_command, classify_bcrypt_hash, export_gotrue_passwords_csv,
    plan_gotrue_user_migration, sanitize_ferriskey_role_name, BcryptHashDisposition,
    FerrisCtlImportSpec, GoTrueSourceUserRecord, MigratedFerrisKeyUserPlan, MigrationBatchSummary,
};
pub use oidc_bridge::{
    build_abyss_identity_provider_payload, build_internal_broker_idp_payload,
    handle_domestic_oidc_bridge_request, handle_internal_broker_oidc_request,
    internal_broker_issuer, is_oidc_bridge_subpath, mint_internal_broker_assertion_code,
    DomesticOidcBridgeConfig, DomesticOidcProviderKind, INTERNAL_BROKER_IDP_ALIAS,
};
pub use sms_otp::{
    handle_native_sms_otp_request, is_native_sms_otp_subpath, NativeSmsOtpContext,
    SmsOtpChallengeStore, SmsOtpSendRequest, SmsOtpVerifyRequest,
};
pub use webhook::{
    apply_webhook_projection_pg, build_projection_sql_plan, parse_and_verify_ferriskey_webhook,
    verify_ferriskey_webhook_signature, FerrisKeyWebhookDeliveryDeduper, FerrisKeyWebhookEnvelope,
    FerrisKeyWebhookError, FerrisKeyWebhookEventKind, FerrisKeyWebhookUserPayload,
    TenantAuthProjectionPlan,
};

/// Canonical upstream FerrisKey `v0.10.x` wire endpoints for a specific project realm.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FerrisKeyRealmEndpoints {
    pub base_url: String,
    pub realm: String,
}

impl FerrisKeyRealmEndpoints {
    pub fn new(base_url: impl Into<String>, realm: impl Into<String>) -> Self {
        let clean_base = base_url.into().trim().trim_end_matches('/').to_owned();
        let clean_realm = realm.into().trim().to_owned();
        Self {
            base_url: clean_base,
            realm: clean_realm,
        }
    }

    pub fn default_local(realm: impl Into<String>) -> Self {
        Self::new(
            format!("{}://127.0.0.1:{DEFAULT_FERRISKEY_PORT}", "http"),
            realm,
        )
    }

    pub fn issuer(&self) -> String {
        format!("{}/realms/{}", self.base_url, self.realm)
    }

    pub fn openid_configuration_url(&self) -> String {
        format!(
            "{}/realms/{}/.well-known/openid-configuration",
            self.base_url, self.realm
        )
    }

    pub fn oauth_authorization_server_url(&self) -> String {
        format!(
            "{}/.well-known/oauth-authorization-server/realms/{}",
            self.base_url, self.realm
        )
    }

    pub fn authorize_url(&self) -> String {
        format!(
            "{}/realms/{}/protocol/openid-connect/auth",
            self.base_url, self.realm
        )
    }

    pub fn token_url(&self) -> String {
        format!(
            "{}/realms/{}/protocol/openid-connect/token",
            self.base_url, self.realm
        )
    }

    pub fn certs_jwks_url(&self) -> String {
        format!(
            "{}/realms/{}/protocol/openid-connect/certs",
            self.base_url, self.realm
        )
    }

    pub fn userinfo_url(&self) -> String {
        format!(
            "{}/realms/{}/protocol/openid-connect/userinfo",
            self.base_url, self.realm
        )
    }

    pub fn introspect_url(&self) -> String {
        format!(
            "{}/realms/{}/protocol/openid-connect/token/introspect",
            self.base_url, self.realm
        )
    }

    pub fn logout_url(&self) -> String {
        format!(
            "{}/realms/{}/protocol/openid-connect/logout",
            self.base_url, self.realm
        )
    }

    pub fn dynamic_client_registration_url(&self) -> String {
        format!("{}/realms/{}/clients/register", self.base_url, self.realm)
    }

    pub fn realm_url(&self) -> String {
        format!("{}/realms/{}", self.base_url, self.realm)
    }

    pub fn realm_settings_url(&self) -> String {
        format!("{}/realms/{}/settings", self.base_url, self.realm)
    }

    pub fn login_settings_url(&self) -> String {
        format!("{}/realms/{}/login-settings", self.base_url, self.realm)
    }

    pub fn users_url(&self) -> String {
        format!("{}/realms/{}/users", self.base_url, self.realm)
    }

    pub fn user_by_id_url(&self, user_id: &str) -> String {
        format!("{}/realms/{}/users/{}", self.base_url, self.realm, user_id)
    }

    pub fn clients_url(&self) -> String {
        format!("{}/realms/{}/clients", self.base_url, self.realm)
    }

    pub fn identity_providers_url(&self) -> String {
        format!("{}/realms/{}/identity-providers", self.base_url, self.realm)
    }

    pub fn webhooks_url(&self) -> String {
        format!("{}/realms/{}/webhooks", self.base_url, self.realm)
    }

    pub fn client_scope_mappers_url(&self, scope_id: &str) -> String {
        format!(
            "{}/realms/{}/client-scopes/{}/protocol-mappers",
            self.base_url, self.realm, scope_id
        )
    }
}
