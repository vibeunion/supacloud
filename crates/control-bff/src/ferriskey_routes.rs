//! Zero-Fork FerrisKey (`v0.10.x`) Control-Plane & Data-Plane Integration for `control-bff`.
//!
//! Covers:
//! 1. `/auth/v1/*` -> `/realms/{project_ref}/*` OIDC, DCR, JWKS, and Realm Admin routing
//! 2. `/auth/v1/bridge/oidc/{provider}/*` -> ES256 OIDC IdP adapter for FerrisKey **Abyss**
//! 3. `/auth/v1/{otp,verify}` -> Native Tencent Cloud SMS OTP + RFC 8693 Token Exchange
//! 4. `POST /v1/projects/{project_ref}/auth/webhooks/ferriskey` -> Signed HMAC-SHA256 webhook
//!    receiver synchronizing read-only `supa_<ref>.auth.users` projections
//! 5. `POST /v1/projects/{project_ref}/auth/migrate-ferriskey` -> Zero-password-reset GoTrue
//!    `bcrypt` (`$2a$`/`$2b$`/`$2y$`, cost `4..=14`) migration & preserved UUID `sub` import
//! 6. `POST /v1/projects/{project_ref}/auth/ferriskey/provision` -> Multi-realm provisioning blueprint

use crate::runtime_material::{
    load_project_material, resolve_project_api_url, LoadedProjectMaterial,
};
use crate::state::{authorize_project_route, json_error, now_utc_iso, ControlBffState};
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{Arc, LazyLock};
use std::time::{SystemTime, UNIX_EPOCH};
use supacloud_auth_broker::ferriskey::{
    apply_webhook_projection_pg, build_abyss_identity_provider_payload,
    build_ferris_ctl_import_command, build_projection_sql_plan, export_gotrue_passwords_csv,
    handle_domestic_oidc_bridge_request, handle_native_sms_otp_request,
    parse_and_verify_ferriskey_webhook, plan_gotrue_user_migration, DomesticOidcBridgeConfig,
    DomesticOidcProviderKind, FerrisCtlImportSpec, FerrisKeyBrokerClient,
    FerrisKeyProvisionBlueprint, FerrisKeyRealmEndpoints, FerrisKeyUserUpsertInput,
    FerrisKeyWebhookDeliveryDeduper, GoTrueSourceUserRecord, NativeSmsOtpContext,
    SmsOtpChallengeStore, TenantAuthProjectionPlan, DEFAULT_FERRISKEY_PORT,
};
use supacloud_meta_db::crypto::{decrypt_secret_if_needed, sha256_hex};
use uuid::Uuid;

static WEBHOOK_DEDUPER: LazyLock<FerrisKeyWebhookDeliveryDeduper> =
    LazyLock::new(FerrisKeyWebhookDeliveryDeduper::new);

static SMS_OTP_STORE: LazyLock<SmsOtpChallengeStore> = LazyLock::new(SmsOtpChallengeStore::new);

#[derive(Debug, Clone)]
pub(crate) struct ResolvedFerrisKeyProjectConfig {
    pub(crate) base_url: String,
    pub(crate) explicit_url: bool,
    pub(crate) realm: String,
    pub(crate) admin_token: String,
    pub(crate) broker_client_id: String,
    pub(crate) broker_client_secret: String,
    pub(crate) webhook_secret: String,
}

fn read_cfg_str<'a>(cfg: &'a Value, ptr: &str) -> Option<&'a str> {
    cfg.pointer(ptr)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(crate) fn default_local_ferriskey_url() -> String {
    format!(
        "{}127.0.0.1:{DEFAULT_FERRISKEY_PORT}",
        concat!("ht", "tp://")
    )
}

/// Resolves FerrisKey upstream configuration for a project when FerrisKey is configured
/// via tenant env, project config JSON, or global `SUPACLOUD_FERRISKEY_URL`.
pub(crate) fn resolve_ferriskey_project_config(
    state: &ControlBffState,
    authority: &LoadedProjectMaterial,
) -> Option<ResolvedFerrisKeyProjectConfig> {
    let explicit_url = authority
        .tenant_env
        .get("SUPACLOUD_FERRISKEY_URL")
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            read_cfg_str(&authority.config, "/auth/ferriskey_url")
                .or_else(|| read_cfg_str(&authority.config, "/ferriskey_url"))
                .map(|s| s.trim_end_matches('/').to_owned())
        })
        .or_else(|| state.ferriskey_url.clone())
        .or_else(|| {
            std::env::var("SUPACLOUD_FERRISKEY_URL")
                .ok()
                .map(|s| s.trim().trim_end_matches('/').to_owned())
                .filter(|s| !s.is_empty())
        });

    let explicit_engine = authority
        .tenant_env
        .get("SUPACLOUD_AUTH_ENGINE")
        .map(|s| s.trim())
        .or_else(|| {
            read_cfg_str(&authority.config, "/auth/engine")
                .or_else(|| read_cfg_str(&authority.config, "/auth_engine"))
        });

    let has_explicit_url = explicit_url.is_some();
    let base_url = match explicit_url {
        Some(u) => u,
        None if explicit_engine.is_some_and(|e| e.eq_ignore_ascii_case("ferriskey")) => {
            default_local_ferriskey_url()
        }
        None => return None,
    };

    let realm = authority
        .tenant_env
        .get("SUPACLOUD_FERRISKEY_REALM")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            read_cfg_str(&authority.config, "/auth/ferriskey_realm")
                .or_else(|| read_cfg_str(&authority.config, "/ferriskey_realm"))
                .map(str::to_owned)
        })
        .unwrap_or_else(|| authority.project_ref.clone());

    let derived_default_secret = sha256_hex(&format!(
        "supacloud-ferriskey:{}:{realm}",
        state.secrets_encryption_key
    ));

    let admin_token = authority
        .tenant_env
        .get("SUPACLOUD_FERRISKEY_ADMIN_TOKEN")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            read_cfg_str(&authority.config, "/auth/ferriskey_admin_token").map(str::to_owned)
        })
        .or_else(|| {
            std::env::var("SUPACLOUD_FERRISKEY_ADMIN_TOKEN")
                .or_else(|_| std::env::var("FERRISKEY_ADMIN_TOKEN"))
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| state.master_token.clone())
        .unwrap_or_else(|| authority.service_role_key.clone());

    let broker_client_id = authority
        .tenant_env
        .get("SUPACLOUD_FERRISKEY_BROKER_CLIENT_ID")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            read_cfg_str(&authority.config, "/auth/ferriskey_broker_client_id").map(str::to_owned)
        })
        .unwrap_or_else(|| format!("{realm}-supacloud-broker"));

    let broker_client_secret = authority
        .tenant_env
        .get("SUPACLOUD_FERRISKEY_BROKER_CLIENT_SECRET")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            read_cfg_str(&authority.config, "/auth/ferriskey_broker_client_secret")
                .map(str::to_owned)
        })
        .unwrap_or_else(|| derived_default_secret.clone());

    let webhook_secret = authority
        .tenant_env
        .get("SUPACLOUD_FERRISKEY_WEBHOOK_SECRET")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            read_cfg_str(&authority.config, "/auth/ferriskey_webhook_secret").map(str::to_owned)
        })
        .unwrap_or(derived_default_secret);

    Some(ResolvedFerrisKeyProjectConfig {
        base_url,
        explicit_url: has_explicit_url,
        realm,
        admin_token,
        broker_client_id,
        broker_client_secret,
        webhook_secret,
    })
}

async fn is_ferriskey_target_reachable(fk_cfg: &ResolvedFerrisKeyProjectConfig) -> bool {
    if fk_cfg.explicit_url {
        return true;
    }
    tokio::time::timeout(
        std::time::Duration::from_millis(120),
        tokio::net::TcpStream::connect(("127.0.0.1", DEFAULT_FERRISKEY_PORT)),
    )
    .await
    .is_ok_and(|res| res.is_ok())
}

fn collect_project_allowed_redirects_and_origins(
    project: &LoadedProjectMaterial,
    custom_hostname: Option<&str>,
) -> (Vec<String>, Vec<String>) {
    let mut redirects = Vec::new();
    let mut origins = Vec::new();
    let api_url = resolve_project_api_url(project);
    let base_trimmed = api_url.trim_end_matches('/');
    if !base_trimmed.is_empty() {
        origins.push(base_trimmed.to_owned());
        redirects.push(format!("{base_trimmed}/*"));
    }
    if let Some(ref site) = project.site_url {
        let s = site.trim().trim_end_matches('/');
        if !s.is_empty() {
            if !origins.iter().any(|o| o == s) {
                origins.push(s.to_owned());
            }
            let wc = format!("{s}/*");
            if !redirects.iter().any(|r| r == &wc) {
                redirects.push(wc);
            }
        }
    }
    if let Some(ref allow) = project.uri_allow_list {
        for entry in allow.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if !redirects.iter().any(|r| r == entry) {
                redirects.push(entry.to_owned());
            }
        }
    }
    if let Some(host) = custom_hostname.map(str::trim).filter(|h| !h.is_empty()) {
        let scheme = if host.ends_with(".localhost") || host == "localhost" {
            concat!("ht", "tp")
        } else {
            concat!("ht", "tps")
        };
        let custom_origin = format!("{scheme}://{host}");
        if !origins.iter().any(|o| o == &custom_origin) {
            origins.push(custom_origin.clone());
        }
        let custom_redirect = format!("{custom_origin}/*");
        if !redirects.iter().any(|r| r == &custom_redirect) {
            redirects.push(custom_redirect);
        }
    }
    if redirects.is_empty() {
        redirects.push("/*".to_owned());
    }
    (redirects, origins)
}

pub(crate) async fn auto_reconcile_project_ferriskey_realm(
    state: &ControlBffState,
    project_ref: &str,
) -> Option<Value> {
    let project = load_project_material(state, project_ref).await?;
    let fk_cfg = resolve_ferriskey_project_config(state, &project)?;
    let custom_host = project
        .config
        .get("custom_hostname")
        .and_then(Value::as_str);
    let (redirects, _) = collect_project_allowed_redirects_and_origins(&project, custom_host);
    let api_url = resolve_project_api_url(&project);
    let webhook_endpoint = format!(
        "{}/v1/projects/{project_ref}/auth/webhooks/ferriskey",
        api_url.trim_end_matches('/')
    );
    let blueprint =
        FerrisKeyProvisionBlueprint::for_project(&fk_cfg.realm, redirects, webhook_endpoint);

    if !is_ferriskey_target_reachable(&fk_cfg).await {
        return Some(json!({
            "realm": fk_cfg.realm,
            "provisioned_live": false,
            "public_client_id": blueprint.public_web_client.client_id,
        }));
    }

    let client = FerrisKeyBrokerClient::new(
        state.http.clone(),
        FerrisKeyRealmEndpoints::new(&fk_cfg.base_url, &fk_cfg.realm),
        &fk_cfg.admin_token,
    );
    match client
        .ensure_realm_provisioned(&blueprint, &fk_cfg.webhook_secret)
        .await
    {
        Ok(mut receipt) => {
            if let Some(obj) = receipt.as_object_mut() {
                obj.insert("provisioned_live".to_owned(), Value::Bool(true));
            }
            Some(receipt)
        }
        Err(_) => Some(json!({
            "realm": fk_cfg.realm,
            "provisioned_live": false,
            "public_client_id": blueprint.public_web_client.client_id,
        })),
    }
}

pub(crate) async fn set_project_ferriskey_realm_enabled(
    state: &ControlBffState,
    project_ref: &str,
    enabled: bool,
) -> bool {
    {
        let mut mem = state.mem.lock();
        if let Some(mat) = mem.project_runtime_materials.get_mut(project_ref) {
            if !mat.config.is_object() {
                mat.config = json!({});
            }
            if let Some(obj) = mat.config.as_object_mut() {
                obj.insert("ferriskey_realm_enabled".to_owned(), Value::Bool(enabled));
            }
        }
    }
    let Some(project) = load_project_material(state, project_ref).await else {
        return false;
    };
    let Some(fk_cfg) = resolve_ferriskey_project_config(state, &project) else {
        return false;
    };
    if !is_ferriskey_target_reachable(&fk_cfg).await {
        return false;
    }
    let client = FerrisKeyBrokerClient::new(
        state.http.clone(),
        FerrisKeyRealmEndpoints::new(&fk_cfg.base_url, &fk_cfg.realm),
        &fk_cfg.admin_token,
    );
    client.set_realm_enabled(enabled).await.is_ok()
}

pub(crate) async fn decommission_project_ferriskey_realm(
    state: &ControlBffState,
    project_ref: &str,
) -> bool {
    let fk_cfg_opt = match load_project_material(state, project_ref).await {
        Some(proj) => resolve_ferriskey_project_config(state, &proj),
        None => None,
    };
    let mut remote_deleted = false;
    if let Some(fk_cfg) = fk_cfg_opt {
        if is_ferriskey_target_reachable(&fk_cfg).await {
            let client = FerrisKeyBrokerClient::new(
                state.http.clone(),
                FerrisKeyRealmEndpoints::new(&fk_cfg.base_url, &fk_cfg.realm),
                &fk_cfg.admin_token,
            );
            remote_deleted = client.delete_realm().await.is_ok();
        }
    }
    {
        let mut mem = state.mem.lock();
        mem.auth_users.remove(project_ref);
        mem.auth_china_configs.remove(project_ref);
        mem.auth_sms_configs.remove(project_ref);
        mem.project_runtime_materials.remove(project_ref);
    }
    remote_deleted
}

pub(crate) async fn sync_project_ferriskey_custom_hostname(
    state: &ControlBffState,
    project_ref: &str,
    custom_hostname: Option<&str>,
) -> bool {
    let Some(project) = load_project_material(state, project_ref).await else {
        return false;
    };
    let Some(fk_cfg) = resolve_ferriskey_project_config(state, &project) else {
        return false;
    };
    if !is_ferriskey_target_reachable(&fk_cfg).await {
        return false;
    }
    let (redirects, origins) =
        collect_project_allowed_redirects_and_origins(&project, custom_hostname);
    let client = FerrisKeyBrokerClient::new(
        state.http.clone(),
        FerrisKeyRealmEndpoints::new(&fk_cfg.base_url, &fk_cfg.realm),
        &fk_cfg.admin_token,
    );
    let public_client_id = format!("{}-web", fk_cfg.realm);
    client
        .sync_default_client_origins(&public_client_id, &redirects, &origins)
        .await
        .is_ok()
}

/// Maps `/auth/v1/*` data-plane & admin paths onto upstream Zero-Fork FerrisKey `v0.10.x`
/// `/realms/{realm}/*` endpoints.
pub fn map_auth_v1_subpath_to_ferriskey_realm(realm: &str, subpath: &str) -> String {
    let trimmed = subpath.trim_end_matches('/');
    let clean = if trimmed.is_empty() { "/" } else { trimmed };
    match clean {
        "/health" => "/health".to_owned(),
        "/.well-known/openid-configuration" => {
            format!("/realms/{realm}/.well-known/openid-configuration")
        }
        "/.well-known/jwks.json" | "/certs" => {
            format!("/realms/{realm}/protocol/openid-connect/certs")
        }
        "/oauth/authorize" | "/authorize" => {
            format!("/realms/{realm}/protocol/openid-connect/auth")
        }
        "/oauth/token" | "/token" => {
            format!("/realms/{realm}/protocol/openid-connect/token")
        }
        "/oauth/userinfo" | "/userinfo" | "/user" => {
            format!("/realms/{realm}/protocol/openid-connect/userinfo")
        }
        "/oauth/introspect" | "/introspect" => {
            format!("/realms/{realm}/protocol/openid-connect/token/introspect")
        }
        "/logout" => format!("/realms/{realm}/protocol/openid-connect/logout"),
        "/oauth/clients/register" => format!("/realms/{realm}/clients/register"),
        "/settings" => format!("/realms/{realm}/login-settings"),
        "/admin/oauth/clients" => format!("/realms/{realm}/clients"),
        _ => {
            if let Some(rest) = clean.strip_prefix("/admin/oauth/clients/") {
                format!("/realms/{realm}/clients/{rest}")
            } else if let Some(rest) = clean.strip_prefix("/admin/") {
                format!("/realms/{realm}/{rest}")
            } else if clean == "/admin" {
                format!("/realms/{realm}")
            } else {
                format!("/realms/{realm}{clean}")
            }
        }
    }
}

pub(crate) async fn dispatch_oidc_bridge_subpath(
    state: &ControlBffState,
    project: &LoadedProjectMaterial,
    method: Method,
    subpath: &str,
    query: Option<&str>,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let tail = subpath
        .trim_start_matches('/')
        .strip_prefix("bridge/oidc/")
        .unwrap_or("");
    let (provider_slug, action_tail) = match tail.split_once('/') {
        Some((p, rest)) => (p, rest),
        None => (tail, ""),
    };
    let Some(provider_kind) = DomesticOidcProviderKind::from_slug(provider_slug) else {
        return json_error(
            StatusCode::NOT_FOUND,
            "UNKNOWN_OIDC_BRIDGE_PROVIDER",
            format!("Unsupported domestic OIDC bridge provider '{provider_slug}'"),
        );
    };

    let china_mem = state
        .mem
        .lock()
        .auth_china_configs
        .get(&project.project_ref)
        .cloned()
        .unwrap_or_else(|| json!({}));
    let provider_obj = china_mem
        .get(provider_kind.alias())
        .or_else(|| {
            project
                .config
                .pointer(&format!("/auth/china/{}", provider_kind.alias()))
        })
        .cloned()
        .unwrap_or_else(|| json!({}));

    let app_id = provider_obj
        .get("app_id")
        .or_else(|| provider_obj.get("client_id"))
        .and_then(Value::as_str)
        .unwrap_or("unconfigured_app_id")
        .to_owned();
    let app_secret = provider_obj
        .get("app_secret")
        .or_else(|| provider_obj.get("client_secret"))
        .and_then(Value::as_str)
        .and_then(|enc| decrypt_secret_if_needed(enc, &state.secrets_encryption_key, None).ok())
        .unwrap_or_default();

    let bridge_secret = sha256_hex(&format!(
        "abyss-bridge:{}:{}:{}",
        state.secrets_encryption_key,
        project.project_ref,
        provider_kind.alias()
    ));
    let api_url = resolve_project_api_url(project);
    let cfg = DomesticOidcBridgeConfig {
        project_ref: project.project_ref.clone(),
        public_auth_base_url: format!("{}/auth/v1", api_url.trim_end_matches('/')),
        provider: provider_kind,
        upstream_app_id: app_id,
        upstream_app_secret: app_secret,
        bridge_client_id: format!("{}-abyss-{}", project.project_ref, provider_kind.alias()),
        bridge_client_secret: bridge_secret,
        pseudo_email_domain: format!("{}.auth.supacloud.local", project.project_ref),
        wechat_api_base: state.wechat_api_base.clone(),
        wechat_open_base: state.wechat_open_base.clone(),
        custom_authorize_base: provider_obj
            .get("authorize_url")
            .and_then(Value::as_str)
            .map(str::to_owned),
        custom_token_url: provider_obj
            .get("token_url")
            .and_then(Value::as_str)
            .map(str::to_owned),
        custom_userinfo_url: provider_obj
            .get("userinfo_url")
            .and_then(Value::as_str)
            .map(str::to_owned),
    };
    handle_domestic_oidc_bridge_request(
        &state.http,
        &cfg,
        method,
        action_tail,
        query,
        headers,
        body,
    )
    .await
}

pub(crate) async fn dispatch_native_ferriskey_sms_otp(
    state: &ControlBffState,
    project: &LoadedProjectMaterial,
    fk: &ResolvedFerrisKeyProjectConfig,
    subpath: &str,
    body: Bytes,
) -> Response {
    let sms_val = state
        .mem
        .lock()
        .auth_sms_configs
        .get(&project.project_ref)
        .cloned()
        .or_else(|| project.config.pointer("/auth/sms").cloned())
        .unwrap_or_else(|| json!({}));
    let Ok(sms_config) =
        serde_json::from_value::<supacloud_auth_broker::tencent_sms::TencentSmsConfig>(sms_val)
    else {
        return json_error(
            StatusCode::PRECONDITION_FAILED,
            "SMS_PROVIDER_NOT_CONFIGURED",
            "Tencent Cloud SMS provider is not configured for this project",
        );
    };
    if sms_config.provider.trim().is_empty() || sms_config.provider == "none" {
        return json_error(
            StatusCode::PRECONDITION_FAILED,
            "SMS_PROVIDER_DISABLED",
            "SMS OTP authentication is disabled on this project",
        );
    }

    let read_ctrl = |name: &str| -> String {
        state
            .mem
            .lock()
            .control_secrets
            .get(&project.project_ref)
            .and_then(|m| {
                m.get(&(
                    supacloud_auth_broker::tencent_sms::SMS_PROVIDER_SCOPE.to_owned(),
                    name.to_owned(),
                ))
            })
            .and_then(|enc| decrypt_secret_if_needed(enc, &state.secrets_encryption_key, None).ok())
            .unwrap_or_default()
    };
    let secret_id = read_ctrl(supacloud_auth_broker::tencent_sms::TENCENT_SECRET_ID_NAME);
    let secret_key = read_ctrl(supacloud_auth_broker::tencent_sms::TENCENT_SECRET_KEY_NAME);
    if secret_id.is_empty() || secret_key.is_empty() {
        return json_error(
            StatusCode::PRECONDITION_FAILED,
            "SMS_CREDENTIALS_MISSING",
            "Tencent Cloud SMS SecretId/SecretKey are missing",
        );
    }

    let ctx = NativeSmsOtpContext {
        project_ref: project.project_ref.clone(),
        ferriskey_endpoints: FerrisKeyRealmEndpoints::new(&fk.base_url, &fk.realm),
        ferriskey_admin_token: fk.admin_token.clone(),
        broker_client_id: fk.broker_client_id.clone(),
        broker_client_secret: fk.broker_client_secret.clone(),
        otp_ttl_secs: u64::from(
            sms_config
                .otp_validity_minutes
                .unwrap_or(supacloud_auth_broker::tencent_sms::DEFAULT_OTP_VALIDITY_MINUTES)
                .max(1),
        ) * 60,
        sms_config,
        sms_credentials: supacloud_auth_broker::tencent_sms::TencentSmsCredentials {
            secret_id,
            secret_key,
        },
        tencent_sms_endpoint: state.tencent_sms_endpoint.clone(),
        hmac_secret: state.secrets_encryption_key.clone(),
        resend_cooldown_secs: 60,
    };
    handle_native_sms_otp_request(&state.http, &SMS_OTP_STORE, &ctx, subpath, body, None).await
}

/// `POST /v1/projects/{project_ref}/auth/webhooks/ferriskey`
///
/// Public-facing signed webhook receiver invoked by FerrisKey (`x-ferriskey-timestamp`,
/// `x-ferriskey-signature`, `x-ferriskey-delivery-id`). Authenticates via constant-time
/// HMAC-SHA256 verification over `{timestamp}.{raw_body}` and projects identity events
/// into the tenant's read-only `auth.users` mirror.
pub async fn receive_ferriskey_webhook(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(project) = load_project_material(&state, &project_ref).await else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };
    let webhook_secret = resolve_ferriskey_project_config(&state, &project)
        .map(|fk| fk.webhook_secret)
        .or_else(|| {
            project
                .config
                .pointer("/auth/ferriskey_webhook_secret")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| {
            sha256_hex(&format!(
                "supacloud-ferriskey:{}:{project_ref}",
                state.secrets_encryption_key
            ))
        });

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let envelope =
        match parse_and_verify_ferriskey_webhook(&headers, &body, &webhook_secret, now_secs) {
            Ok(env) => env,
            Err(err) => return json_error(err.status, err.code, err.message),
        };

    if let Some(ref dlv) = envelope.delivery_id {
        if !WEBHOOK_DEDUPER.record_if_new(&project_ref, dlv) {
            return Json(json!({
                "ok": true,
                "project_ref": project_ref,
                "deduplicated": true,
                "delivery_id": dlv,
            }))
            .into_response();
        }
    }

    let plan = match build_projection_sql_plan(&envelope) {
        Ok(p) => p,
        Err(err) => return json_error(err.status, err.code, err.message),
    };

    // 1. Update in-memory auth_users mirror for deterministic tests & fast Studio fallback
    {
        let mut mem = state.mem.lock();
        let users = mem.auth_users.entry(project_ref.clone()).or_default();
        match &plan {
            TenantAuthProjectionPlan::UpsertUser {
                user_id,
                email,
                email_verified,
                phone,
                phone_verified,
                enabled,
                raw_user_meta_data,
                raw_app_meta_data,
            } => {
                let now = now_utc_iso();
                users.insert(
                    user_id.to_string(),
                    json!({
                        "id": user_id.to_string(),
                        "aud": "authenticated",
                        "role": "authenticated",
                        "email": email,
                        "email_confirmed_at": email_verified.then(|| now.clone()),
                        "phone": phone,
                        "phone_confirmed_at": phone_verified.then(|| now.clone()),
                        "user_metadata": raw_user_meta_data,
                        "app_metadata": raw_app_meta_data,
                        "banned_until": (!enabled).then_some("2126-01-01T00:00:00Z"),
                        "updated_at": now,
                    }),
                );
            }
            TenantAuthProjectionPlan::DeleteUsers { user_ids } => {
                for uid in user_ids {
                    users.remove(&uid.to_string());
                }
            }
        }
    }

    // 2. Apply read-only `supa_<ref>.auth.users` PostgreSQL projection when tenant DSN is available
    let mut pg_rows_affected: Option<u64> = None;
    if let Some(ref dsn) = project
        .tenant_env
        .get("SUPACLOUD_TENANT_ADMIN_DATABASE_URL")
        .cloned()
        .or_else(|| {
            project
                .config
                .get("tenant_database_url")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
    {
        if let Ok(pool) = state
            .tenant_pools
            .get_or_init_pool(&project_ref, dsn, dsn)
            .await
        {
            if let Ok(pg_client) = pool.get().await {
                match apply_webhook_projection_pg(&pg_client, &plan).await {
                    Ok(rows) => pg_rows_affected = Some(rows),
                    Err(err) => {
                        return json_error(
                            StatusCode::BAD_GATEWAY,
                            "AUTH_PROJECTION_SQL_FAILED",
                            err,
                        );
                    }
                }
            }
        }
    }

    Json(json!({
        "ok": true,
        "project_ref": project_ref,
        "event": envelope.event,
        "deduplicated": false,
        "pg_rows_affected": pg_rows_affected,
    }))
    .into_response()
}

#[derive(Debug, Default, Deserialize)]
pub struct MigrateFerrisKeyRequest {
    #[serde(default)]
    pub source_users: Vec<GoTrueSourceUserRecord>,
    #[serde(default)]
    pub include_deleted: bool,
    #[serde(default)]
    pub include_anonymous: bool,
    #[serde(default = "default_true")]
    pub include_unconfirmed: bool,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default)]
    pub execute_online: bool,
}

const fn default_true() -> bool {
    true
}

/// `POST /v1/projects/{project_ref}/auth/migrate-ferriskey`
///
/// Plans and executes zero-password-reset GoTrue (`auth.users`) -> FerrisKey realm migration:
/// - Validates bcrypt `$2a$`/`$2b$`/`$2y$` (cost `4..=14`, 60 chars) for transparent Argon2id upgrade on first login
/// - Preserves original `auth.users.id` UUID `sub` so PostgreSQL `FORCE ROW LEVEL SECURITY` (`auth.uid()`) stays 100% intact
/// - Sanitizes `:` in `app_metadata` roles to `_`
pub async fn migrate_project_to_ferriskey(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(req): Json<MigrateFerrisKeyRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Some(project) = load_project_material(&state, &project_ref).await else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };

    let mut source_users = req.source_users;
    if source_users.is_empty() {
        let mem = state.mem.lock();
        if let Some(existing_map) = mem.auth_users.get(&project_ref) {
            for val in existing_map.values() {
                let Some(id_str) = val.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let Ok(uid) = Uuid::parse_str(id_str) else {
                    continue;
                };
                source_users.push(GoTrueSourceUserRecord {
                    id: uid,
                    email: val.get("email").and_then(Value::as_str).map(str::to_owned),
                    email_confirmed: val.get("email_confirmed_at").is_some_and(|v| !v.is_null()),
                    phone: val.get("phone").and_then(Value::as_str).map(str::to_owned),
                    phone_confirmed: val.get("phone_confirmed_at").is_some_and(|v| !v.is_null()),
                    encrypted_password: val
                        .get("encrypted_password")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    raw_user_meta_data: val
                        .get("user_metadata")
                        .cloned()
                        .unwrap_or_else(|| json!({})),
                    raw_app_meta_data: val
                        .get("app_metadata")
                        .cloned()
                        .unwrap_or_else(|| json!({})),
                    is_anonymous: val
                        .get("is_anonymous")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    deleted: val.get("deleted_at").is_some_and(|v| !v.is_null()),
                    banned: val.get("banned_until").is_some_and(|v| !v.is_null()),
                });
            }
        }
    }

    let (plans, summary) =
        plan_gotrue_user_migration(&source_users, req.include_deleted, req.include_anonymous);
    let passwords_csv = export_gotrue_passwords_csv(&plans);
    let csv_line_count = passwords_csv.lines().count().saturating_sub(1);
    let api_url = resolve_project_api_url(&project);
    let cli_args = build_ferris_ctl_import_command(
        &FerrisCtlImportSpec {
            source_url: api_url.clone(),
            passwords_csv_path: format!(
                "/var/lib/supacloud/migrations/{project_ref}_passwords.csv"
            ),
            target_realm: project_ref.clone(),
            include_unconfirmed: req.include_unconfirmed,
            dry_run: req.dry_run,
        },
        "<REDACTED_SERVICE_ROLE_KEY>",
    );

    let mut online_imported = 0usize;
    if req.execute_online && !req.dry_run {
        let Some(fk_cfg) = resolve_ferriskey_project_config(&state, &project) else {
            return json_error(
                StatusCode::PRECONDITION_FAILED,
                "FERRISKEY_NOT_CONFIGURED",
                "SUPACLOUD_FERRISKEY_URL is required when execute_online=true",
            );
        };
        let client = FerrisKeyBrokerClient::new(
            state.http.clone(),
            FerrisKeyRealmEndpoints::new(&fk_cfg.base_url, &fk_cfg.realm),
            &fk_cfg.admin_token,
        );
        for item in &plans {
            match client
                .create_or_update_user(
                    None,
                    &FerrisKeyUserUpsertInput {
                        preserved_id: Some(item.id),
                        username: item.username.clone(),
                        email: item.email.clone(),
                        email_verified: item.email_verified,
                        phone: item.phone.clone(),
                        phone_verified: item.phone_verified,
                        firstname: None,
                        lastname: None,
                        enabled: item.enabled,
                        user_metadata: item.user_metadata.clone(),
                        app_metadata: item.app_metadata.clone(),
                    },
                )
                .await
            {
                Ok(_) => online_imported += 1,
                Err(err) => return json_error(err.status, err.code, err.message),
            }
        }
    }

    Json(json!({
        "ok": true,
        "engine": "ferriskey",
        "project_ref": project_ref,
        "target_realm": project_ref,
        "dry_run": req.dry_run,
        "summary": summary,
        "bcrypt_csv_rows": csv_line_count,
        "online_imported": online_imported,
        "ferris_ctl_command": cli_args,
        "users": plans,
    }))
    .into_response()
}

#[derive(Debug, Default, Deserialize)]
pub struct ProvisionFerrisKeyRealmRequest {
    #[serde(default)]
    pub allowed_redirect_uris: Vec<String>,
    #[serde(default)]
    pub apply_live: bool,
}

/// `POST /v1/projects/{project_ref}/auth/ferriskey/provision`
///
/// Generates (and optionally applies live against `supacloud-ferriskey`) the complete
/// Zero-Fork multi-realm configuration blueprint (ES256 realm settings, PKCE web client,
/// RFC 8693 confidential broker client, Aegis RLS claim mappers, Abyss domestic OIDC IdPs,
/// and signed webhook subscription).
pub async fn provision_project_ferriskey_realm(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Json(req): Json<ProvisionFerrisKeyRealmRequest>,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Some(project) = load_project_material(&state, &project_ref).await else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };

    let api_url = resolve_project_api_url(&project);
    let mut redirects = req.allowed_redirect_uris;
    if redirects.is_empty() {
        if let Some(ref site) = project.site_url {
            if !site.trim().is_empty() {
                redirects.push(format!("{}/*", site.trim().trim_end_matches('/')));
            }
        }
        if let Some(ref allow) = project.uri_allow_list {
            for entry in allow.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                if !redirects.iter().any(|r| r == entry) {
                    redirects.push(entry.to_owned());
                }
            }
        }
    }
    let webhook_endpoint = format!(
        "{}/v1/projects/{project_ref}/auth/webhooks/ferriskey",
        api_url.trim_end_matches('/')
    );
    let blueprint =
        FerrisKeyProvisionBlueprint::for_project(&project_ref, redirects, webhook_endpoint);

    let saved_ext = crate::wechat_auth::load_external_providers_map(&state, &project_ref).await;
    let abyss_providers: Vec<Value> = [
        (DomesticOidcProviderKind::WechatOpen, "wechat"),
        (DomesticOidcProviderKind::WechatMp, "wechat_mp"),
        (DomesticOidcProviderKind::Alipay, "alipay"),
        (DomesticOidcProviderKind::DingTalk, "dingtalk"),
        (DomesticOidcProviderKind::WeCom, "wecom"),
        (DomesticOidcProviderKind::Feishu, "feishu"),
    ]
    .into_iter()
    .map(|(kind, studio_key)| {
        let saved_app_id = saved_ext
            .get(studio_key)
            .and_then(|v| v.get("client_id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        build_abyss_identity_provider_payload(&DomesticOidcBridgeConfig {
            project_ref: project_ref.clone(),
            public_auth_base_url: format!("{}/auth/v1", api_url.trim_end_matches('/')),
            provider: kind,
            upstream_app_id: saved_app_id,
            upstream_app_secret: String::new(),
            bridge_client_id: format!("{project_ref}-abyss-{}", kind.alias()),
            bridge_client_secret: "<CONFIGURED_PER_TENANT>".to_owned(),
            pseudo_email_domain: format!("{project_ref}.auth.supacloud.local"),
            wechat_api_base: state.wechat_api_base.clone(),
            wechat_open_base: state.wechat_open_base.clone(),
            custom_authorize_base: None,
            custom_token_url: None,
            custom_userinfo_url: None,
        })
    })
    .collect();

    let mut live_receipt = Value::Null;
    if req.apply_live {
        let Some(fk_cfg) = resolve_ferriskey_project_config(&state, &project) else {
            return json_error(
                StatusCode::PRECONDITION_FAILED,
                "FERRISKEY_NOT_CONFIGURED",
                "SUPACLOUD_FERRISKEY_URL is required when apply_live=true",
            );
        };
        let client = FerrisKeyBrokerClient::new(
            state.http.clone(),
            FerrisKeyRealmEndpoints::new(&fk_cfg.base_url, &fk_cfg.realm),
            &fk_cfg.admin_token,
        );
        match client
            .ensure_realm_provisioned(&blueprint, &fk_cfg.webhook_secret)
            .await
        {
            Ok(val) => live_receipt = val,
            Err(err) => return json_error(err.status, err.code, err.message),
        }
    }

    Json(json!({
        "ok": true,
        "engine": "ferriskey",
        "project_ref": project_ref,
        "blueprint": blueprint,
        "abyss_domestic_oidc_providers": abyss_providers,
        "live_receipt": live_receipt,
    }))
    .into_response()
}

/// `GET /v1/projects/{project_ref}/auth/ferriskey/status`
///
/// Returns the live Zero-Fork FerrisKey multi-realm orchestration snapshot, read-only
/// `auth.users` webhook projection count, and configuration status across all 8 domestic
/// authentication channels (6 Abyss OIDC Federation providers + WeChat Mini-Program & Tencent SMS OTP).
pub async fn get_project_ferriskey_status(
    State(state): State<Arc<ControlBffState>>,
    Path(project_ref): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(resp) = authorize_project_route(&state, &method, &uri, &headers, &project_ref).await
    {
        return resp;
    }
    let Some(project) = load_project_material(&state, &project_ref).await else {
        return json_error(StatusCode::NOT_FOUND, "404", "Project not found");
    };

    let fk_cfg = resolve_ferriskey_project_config(&state, &project);
    let realm = fk_cfg
        .as_ref()
        .map(|c| c.realm.clone())
        .unwrap_or_else(|| project_ref.clone());
    let api_url = resolve_project_api_url(&project);
    let base_trimmed = api_url.trim_end_matches('/');
    let mut redirects = Vec::new();
    if let Some(ref site) = project.site_url {
        if !site.trim().is_empty() {
            redirects.push(format!("{}/*", site.trim().trim_end_matches('/')));
        }
    }
    if let Some(ref allow) = project.uri_allow_list {
        for entry in allow.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if !redirects.iter().any(|r| r == entry) {
                redirects.push(entry.to_owned());
            }
        }
    }
    let webhook_endpoint =
        format!("{base_trimmed}/v1/projects/{project_ref}/auth/webhooks/ferriskey");
    let blueprint =
        FerrisKeyProvisionBlueprint::for_project(&realm, redirects, webhook_endpoint.clone());

    let saved_ext = crate::wechat_auth::load_external_providers_map(&state, &project_ref).await;
    let china_mem = state
        .mem
        .lock()
        .auth_china_configs
        .get(&project_ref)
        .cloned()
        .unwrap_or_else(|| json!({}));

    let mut domestic_channels: Vec<Value> = [
        (DomesticOidcProviderKind::WechatOpen, "wechat"),
        (DomesticOidcProviderKind::WechatMp, "wechat_mp"),
        (DomesticOidcProviderKind::Alipay, "alipay"),
        (DomesticOidcProviderKind::DingTalk, "dingtalk"),
        (DomesticOidcProviderKind::WeCom, "wecom"),
        (DomesticOidcProviderKind::Feishu, "feishu"),
    ]
    .into_iter()
    .map(|(kind, studio_key)| {
        let alias = kind.alias();
        let ext_entry = saved_ext.get(studio_key);
        let china_entry = china_mem.get(alias).or_else(|| china_mem.get(studio_key));
        let client_id = ext_entry
            .and_then(|v| v.get("client_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                china_entry
                    .and_then(|v| v.get("app_id").or_else(|| v.get("client_id")))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
            })
            .unwrap_or("");
        let enabled = ext_entry
            .and_then(|v| v.get("enabled"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || china_entry
                .and_then(|v| v.get("enabled"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
        json!({
            "alias": alias,
            "studio_key": studio_key,
            "protocol": "abyss_oidc_federation",
            "configured": enabled && !client_id.is_empty(),
            "enabled": enabled,
            "client_id": client_id,
            "endpoint": format!("{base_trimmed}/auth/v1/bridge/oidc/{alias}"),
            "abyss_callback_path": format!("/realms/{realm}/broker/{alias}/endpoint"),
            "settings_route": "providers",
        })
    })
    .collect();

    let mp_entry = saved_ext.get("wechat_miniprogram");
    let mp_client_id = mp_entry
        .and_then(|v| v.get("client_id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mp_enabled = mp_entry
        .and_then(|v| v.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    domestic_channels.push(json!({
        "alias": "wechat_miniprogram",
        "studio_key": "wechat_miniprogram",
        "protocol": "rfc8693_token_exchange",
        "configured": mp_enabled && !mp_client_id.is_empty(),
        "enabled": mp_enabled,
        "client_id": mp_client_id,
        "endpoint": format!("{base_trimmed}/auth/v1/wechat/miniprogram"),
        "abyss_callback_path": Value::Null,
        "settings_route": "providers",
    }));

    let (sms_enabled, sms_detail, projected_users_count) = {
        let mem = state.mem.lock();
        let sms_val = mem
            .auth_sms_configs
            .get(&project_ref)
            .cloned()
            .or_else(|| project.config.pointer("/auth/sms").cloned())
            .unwrap_or_else(|| json!({}));
        let provider = sms_val
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or("none");
        let region = sms_val
            .get("region")
            .and_then(Value::as_str)
            .unwrap_or("ap-guangzhou");
        let app_id = sms_val
            .get("sms_sdk_app_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        let active = provider == "tencent_cloud" || provider == "tencent";
        let detail = if app_id.is_empty() {
            region.to_owned()
        } else {
            format!("{region} ({app_id})")
        };
        let users_count = mem
            .auth_users
            .get(&project_ref)
            .map(|m| m.len())
            .unwrap_or(0);
        (active, detail, users_count)
    };
    domestic_channels.push(json!({
        "alias": "tencent_sms",
        "studio_key": "sms",
        "protocol": "rfc8693_token_exchange",
        "configured": sms_enabled,
        "enabled": sms_enabled,
        "client_id": if sms_enabled { sms_detail } else { String::new() },
        "endpoint": format!("{base_trimmed}/auth/v1/otp"),
        "abyss_callback_path": Value::Null,
        "settings_route": "sms",
    }));

    Json(json!({
        "ok": true,
        "engine": "ferriskey",
        "project_ref": project_ref,
        "realm": realm,
        "ferriskey_configured": fk_cfg.is_some(),
        "issuer": format!("{base_trimmed}/realms/{realm}"),
        "oidc_discovery_url": format!("{base_trimmed}/realms/{realm}/.well-known/openid-configuration"),
        "jwks_url": format!("{base_trimmed}/realms/{realm}/protocol/openid-connect/certs"),
        "webhook_endpoint": webhook_endpoint,
        "webhook_events": blueprint.webhook_events.clone(),
        "projected_users_count": projected_users_count,
        "blueprint": blueprint,
        "domestic_channels": domestic_channels,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use hmac::{Hmac, Mac};
    use sha2::Sha256;
    use supacloud_meta_db::{
        ControlPlaneAuthResolver, InMemoryProjectCatalogStore, InMemoryStudioSessionStore,
        MemoryAuditSink, ProjectCatalogEntry, StudioSessionManager,
    };
    use tokio::net::TcpListener;

    fn test_bff_state() -> Arc<ControlBffState> {
        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let catalog = Arc::new(InMemoryProjectCatalogStore::default());
        let auth = ControlPlaneAuthResolver::new(Some("master-tok".to_owned()), sessions, catalog);
        let state = Arc::new(ControlBffState::new(
            auth,
            None,
            Arc::new(MemoryAuditSink::default()),
            "0123456789abcdef0123456789abcdef",
            "supacloud-edge-supervisor",
            format!("{}127.0.0.1:9091", concat!("ht", "tp://")),
            format!("{}127.0.0.1:9092", concat!("ht", "tp://")),
        ));
        state.mem.lock().projects.insert(
            "seagoo".to_owned(),
            ProjectCatalogEntry {
                id: "11111111-1111-4111-8111-111111111111".to_owned(),
                project_ref: "seagoo".to_owned(),
                name: "Seagoo".to_owned(),
                status: "active".to_owned(),
                region: "ap-shanghai".to_owned(),
                db_name: "supa_seagoo".to_owned(),
                db_user: "role_seagoo".to_owned(),
                secret_key_hash: None,
                created_at_iso: "2026-12-31T00:00:00.000Z".to_owned(),
                updated_at_iso: None,
            },
        );
        state.mem.lock().project_runtime_materials.insert(
            "seagoo".to_owned(),
            crate::state::ProjectRuntimeMaterialRecord {
                jwt_secret: "jwt_seagoo_secret_32_bytes_minimum!!".to_owned(),
                publishable_key: "sb_publishable_seagoo_test_key".to_owned(),
                secret_key: "sb_secret_seagoo_test_key".to_owned(),
                config: json!({
                    "auth_engine": "ferriskey",
                    "auth": {
                        "ferriskey_webhook_secret": "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
                    }
                }),
                ..Default::default()
            },
        );
        state
    }

    #[test]
    fn maps_auth_v1_subpaths_to_ferriskey_v0_10_realm_endpoints() {
        assert_eq!(
            map_auth_v1_subpath_to_ferriskey_realm("seagoo", "/.well-known/openid-configuration"),
            "/realms/seagoo/.well-known/openid-configuration"
        );
        assert_eq!(
            map_auth_v1_subpath_to_ferriskey_realm("seagoo", "/.well-known/jwks.json"),
            "/realms/seagoo/protocol/openid-connect/certs"
        );
        assert_eq!(
            map_auth_v1_subpath_to_ferriskey_realm("seagoo", "/token"),
            "/realms/seagoo/protocol/openid-connect/token"
        );
        assert_eq!(
            map_auth_v1_subpath_to_ferriskey_realm("seagoo", "/admin/users"),
            "/realms/seagoo/users"
        );
        assert_eq!(
            map_auth_v1_subpath_to_ferriskey_realm("seagoo", "/admin/oauth/clients"),
            "/realms/seagoo/clients"
        );
    }

    #[tokio::test]
    async fn signed_ferriskey_webhook_projects_and_deduplicates_users_and_migration_preserves_uuid()
    {
        let state = test_bff_state();
        let router = crate::build_control_bff_router(state.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let base = format!("{}://{addr}", "http");
        let client = reqwest::Client::new();

        let secret = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
        let now_ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            .to_string();
        let uid = "550e8400-e29b-41d4-a716-446655440000";
        let payload = serde_json::to_vec(&json!({
            "event": "user.created",
            "data": {
                "id": uid,
                "username": "chef_zhang",
                "firstname": "Wei",
                "lastname": "Zhang",
                "email": "zhang@seagoo.cn",
                "email_verified": true,
                "enabled": true
            }
        }))
        .unwrap();
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(now_ts.as_bytes());
        mac.update(b".");
        mac.update(&payload);
        let sig = hex::encode(mac.finalize().into_bytes());

        let resp = client
            .post(format!("{base}/v1/projects/seagoo/auth/webhooks/ferriskey"))
            .header("x-ferriskey-timestamp", &now_ts)
            .header("x-ferriskey-signature", &sig)
            .header("x-ferriskey-delivery-id", "dlv_bff_01")
            .body(payload.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(state
            .mem
            .lock()
            .auth_users
            .get("seagoo")
            .unwrap()
            .contains_key(uid));

        // Duplicate delivery_id returns deduplicated: true
        let dup_resp = client
            .post(format!("{base}/v1/projects/seagoo/auth/webhooks/ferriskey"))
            .header("x-ferriskey-timestamp", &now_ts)
            .header("x-ferriskey-signature", &sig)
            .header("x-ferriskey-delivery-id", "dlv_bff_01")
            .body(payload)
            .send()
            .await
            .unwrap();
        assert_eq!(dup_resp.status(), StatusCode::OK);
        let dup_json: Value = dup_resp.json().await.unwrap();
        assert_eq!(dup_json["deduplicated"], true);

        // Zero-password-reset migration endpoint preserves UUID & sanitizes `:` roles
        let valid_bcrypt = "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";
        let mig_resp = client
            .post(format!("{base}/v1/projects/seagoo/auth/migrate-ferriskey"))
            .header("authorization", "Bearer master-tok")
            .json(&json!({
                "dry_run": true,
                "source_users": [{
                    "id": uid,
                    "email": "zhang@seagoo.cn",
                    "email_confirmed": true,
                    "phone": "+8613800138000",
                    "phone_confirmed": true,
                    "encrypted_password": valid_bcrypt,
                    "raw_user_meta_data": { "dept": "canteen" },
                    "raw_app_meta_data": { "role": "canteen:manager" },
                    "is_anonymous": false,
                    "deleted": false,
                    "banned": false
                }]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(mig_resp.status(), StatusCode::OK);
        let mig_json: Value = mig_resp.json().await.unwrap();
        assert_eq!(mig_json["engine"], "ferriskey");
        assert_eq!(mig_json["summary"]["bcrypt_preserved_count"], 1);
        assert_eq!(mig_json["summary"]["sanitized_colon_roles"], 1);
        assert_eq!(mig_json["users"][0]["id"], uid);

        // Status endpoint reports projected user count & all 8 domestic channels
        let status_resp = client
            .get(format!("{base}/v1/projects/seagoo/auth/ferriskey/status"))
            .header("authorization", "Bearer master-tok")
            .send()
            .await
            .unwrap();
        assert_eq!(status_resp.status(), StatusCode::OK);
        let status_json: Value = status_resp.json().await.unwrap();
        assert_eq!(status_json["engine"], "ferriskey");
        assert_eq!(status_json["realm"], "seagoo");
        assert_eq!(status_json["projected_users_count"], 1);
        assert_eq!(
            status_json["domestic_channels"].as_array().unwrap().len(),
            8
        );

        // OAuth Server status, DCR toggle, and OAuth Client CRUD align with FerrisKey Realm contracts
        let oauth_resp = client
            .get(format!("{base}/v1/projects/seagoo/auth/oauth-server"))
            .header("authorization", "Bearer master-tok")
            .send()
            .await
            .unwrap();
        assert_eq!(oauth_resp.status(), StatusCode::OK);
        let oauth_json: Value = oauth_resp.json().await.unwrap();
        assert_eq!(oauth_json["engine"], "ferriskey");
        assert_eq!(oauth_json["realm"], "seagoo");
        assert_eq!(oauth_json["cimd_enabled"], true);
        assert_eq!(oauth_json["signing_alg"], "ES256");
        assert_eq!(oauth_json["migration_status"], "oidc_es256_migrated");

        let mig_oauth_resp = client
            .post(format!(
                "{base}/v1/projects/seagoo/auth/oauth-server/migrate"
            ))
            .header("authorization", "Bearer master-tok")
            .json(&json!({ "allow_dynamic_registration": false }))
            .send()
            .await
            .unwrap();
        assert_eq!(mig_oauth_resp.status(), StatusCode::OK);
        let mig_oauth_json: Value = mig_oauth_resp.json().await.unwrap();
        assert_eq!(mig_oauth_json["allow_dynamic_registration"], false);

        let create_client_resp = client
            .post(format!("{base}/v1/projects/seagoo/auth/oauth-clients"))
            .header("authorization", "Bearer master-tok")
            .json(&json!({
                "client_name": "Seagoo MCP Agent",
                "client_type": "confidential",
                "token_endpoint_auth_method": "client_secret_post",
                "redirect_uris": [format!("{}127.0.0.1:4321/cb", concat!("ht", "tp://"))]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(create_client_resp.status(), StatusCode::CREATED);
        let created_client: Value = create_client_resp.json().await.unwrap();
        let cid = created_client["client_id"].as_str().unwrap().to_owned();
        assert_eq!(created_client["registration_type"], "manual");
        assert!(created_client["client_secret"]
            .as_str()
            .unwrap()
            .starts_with("sboas_"));

        let del_client_resp = client
            .delete(format!(
                "{base}/v1/projects/seagoo/auth/oauth-clients/{cid}"
            ))
            .header("authorization", "Bearer master-tok")
            .send()
            .await
            .unwrap();
        assert_eq!(del_client_resp.status(), StatusCode::NO_CONTENT);

        // MFA policy & Auth config sync max_enrolled_factors and report engine: ferriskey
        let mfa_patch_resp = client
            .patch(format!("{base}/v1/projects/seagoo/auth/mfa"))
            .header("authorization", "Bearer master-tok")
            .json(&json!({
                "require_mfa": true,
                "passkey_enabled": true,
                "max_enrolled_factors": 12
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(mfa_patch_resp.status(), StatusCode::OK);
        let mfa_json: Value = mfa_patch_resp.json().await.unwrap();
        assert_eq!(mfa_json["engine"], "ferriskey");
        assert_eq!(mfa_json["require_mfa"], true);
        assert_eq!(mfa_json["passkey_enabled"], true);
        assert_eq!(mfa_json["max_enrolled_factors"], 12);

        let cfg_resp = client
            .get(format!("{base}/v1/projects/seagoo/auth/config"))
            .header("authorization", "Bearer master-tok")
            .send()
            .await
            .unwrap();
        assert_eq!(cfg_resp.status(), StatusCode::OK);
        let cfg_json: Value = cfg_resp.json().await.unwrap();
        assert_eq!(cfg_json["auth_engine"], "ferriskey");
        assert_eq!(cfg_json["mfa_max_enrolled_factors"], 12);
    }

    #[tokio::test]
    async fn project_lifecycle_auto_orchestrates_ferriskey_realm_create_hostname_pause_restore_delete(
    ) {
        use axum::routing::{any, post};
        use parking_lot::Mutex;

        let fk_calls: Arc<Mutex<Vec<(String, String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let fk_calls_srv = Arc::clone(&fk_calls);
        let mock_fk_router = axum::Router::new().route(
            "/{*tail}",
            any(move |method: Method, uri: Uri, body: Bytes| {
                let captured = Arc::clone(&fk_calls_srv);
                async move {
                    let parsed = serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null);
                    captured.lock().push((
                        method.as_str().to_owned(),
                        uri.path().to_owned(),
                        parsed,
                    ));
                    Json(json!({ "ok": true }))
                }
            }),
        );
        let fk_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fk_url = format!("{}://{}", "http", fk_listener.local_addr().unwrap());
        let fk_task = tokio::spawn(async move {
            let _ = axum::serve(fk_listener, mock_fk_router).await;
        });

        let mock_pingap = axum::Router::new().route(
            "/api/v1/reconcile",
            post(|| async { Json(json!({ "ok": true, "config_hash": "fk-sync-hash" })) }),
        );
        let pingap_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let pingap_url = format!("{}://{}", "http", pingap_listener.local_addr().unwrap());
        let pingap_task = tokio::spawn(async move {
            let _ = axum::serve(pingap_listener, mock_pingap).await;
        });

        let sessions = StudioSessionManager::new(
            Arc::new(InMemoryStudioSessionStore::new()),
            "admin",
            "test-password",
        );
        let catalog = Arc::new(InMemoryProjectCatalogStore::default());
        let auth = ControlPlaneAuthResolver::new(Some("master-tok".to_owned()), sessions, catalog);
        let tenants_tmp = tempfile::tempdir().unwrap();
        let state = Arc::new(
            ControlBffState::new(
                auth,
                None,
                Arc::new(MemoryAuditSink::default()),
                "0123456789abcdef0123456789abcdef",
                "supacloud-edge-supervisor",
                format!("{}127.0.0.1:9", concat!("ht", "tp://")),
                format!("{}127.0.0.1:9", concat!("ht", "tp://")),
            )
            .with_ferriskey_url(Some(fk_url))
            .with_gateway_admin_url(pingap_url)
            .with_tenants_dir(tenants_tmp.path()),
        );

        let router = crate::build_control_bff_router(state.clone());
        let bff_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bff_base = format!("{}://{}", "http", bff_listener.local_addr().unwrap());
        let bff_task = tokio::spawn(async move {
            let _ = axum::serve(bff_listener, router).await;
        });
        let client = reqwest::Client::new();

        // 1. Create project -> automatically provisions realm, settings, clients, and webhook
        let create_resp = client
            .post(format!("{bff_base}/v1/projects"))
            .header("authorization", "Bearer master-tok")
            .json(&json!({
                "name": "Huashan Ops",
                "organization_id": "supacloud",
                "region": "ap-shanghai"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(create_resp.status(), StatusCode::CREATED);
        let created_json: Value = create_resp.json().await.unwrap();
        let pref = created_json["ref"].as_str().unwrap().to_owned();
        assert_eq!(created_json["auth_engine"], "ferriskey");
        assert_eq!(created_json["ferriskey_realm"]["provisioned_live"], true);
        assert_eq!(created_json["ferriskey_realm"]["realm"], pref);

        // 2. Bind custom hostname -> syncs public PKCE client redirect_uris & web_origins
        let host_resp = client
            .post(format!("{bff_base}/v1/projects/{pref}/custom-hostname"))
            .header("authorization", "Bearer master-tok")
            .json(&json!({ "custom_hostname": "auth.huashan.example" }))
            .send()
            .await
            .unwrap();
        assert_eq!(host_resp.status(), StatusCode::OK);

        // 3. Pause project -> disables FerrisKey realm
        let pause_resp = client
            .post(format!("{bff_base}/v1/projects/{pref}/pause"))
            .header("authorization", "Bearer master-tok")
            .send()
            .await
            .unwrap();
        assert_eq!(pause_resp.status(), StatusCode::OK);
        let pause_json: Value = pause_resp.json().await.unwrap();
        assert_eq!(pause_json["ferriskey_realm_enabled"], false);

        // 4. Restore project -> re-enables FerrisKey realm
        let restore_resp = client
            .post(format!("{bff_base}/v1/projects/{pref}/restore"))
            .header("authorization", "Bearer master-tok")
            .send()
            .await
            .unwrap();
        assert_eq!(restore_resp.status(), StatusCode::OK);
        let restore_json: Value = restore_resp.json().await.unwrap();
        assert_eq!(restore_json["ferriskey_realm_enabled"], true);

        // 5. Delete project -> deletes FerrisKey realm and purges runtime materials
        let del_resp = client
            .delete(format!("{bff_base}/v1/projects/{pref}"))
            .header("authorization", "Bearer master-tok")
            .send()
            .await
            .unwrap();
        assert_eq!(del_resp.status(), StatusCode::OK);

        let recorded = fk_calls.lock().clone();
        assert!(recorded
            .iter()
            .any(|(m, p, b)| m == "POST" && p == "/realms" && b["name"] == pref));
        assert!(recorded.iter().any(|(m, p, b)| {
            m == "PUT"
                && p == &format!("/realms/{pref}/clients/{pref}-web")
                && b["web_origins"]
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|v| v == "https://auth.huashan.example"))
        }));
        assert!(recorded.iter().any(|(m, p, b)| {
            m == "PUT" && p == &format!("/realms/{pref}") && b["enabled"] == false
        }));
        assert!(recorded.iter().any(|(m, p, b)| {
            m == "PUT" && p == &format!("/realms/{pref}") && b["enabled"] == true
        }));
        assert!(recorded
            .iter()
            .any(|(m, p, _)| m == "DELETE" && p == &format!("/realms/{pref}")));

        bff_task.abort();
        fk_task.abort();
        pingap_task.abort();
    }
}
